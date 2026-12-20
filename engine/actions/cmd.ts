import { flatten, type Statement, type Word } from './parser.ts'
import { PowerShell } from './powershell.ts'

/** A .cmd file, not a line to paste into an interactive prompt. Keep expansion
 * off in the parent, including when a child batch file (npm.cmd etc.) runs.
 * Complex statements (pipes, redirections, wildcards, arithmetic, control
 * flow, %ROOT%, file operations) use Windows' built-in PowerShell. Read those
 * instructions from the batch file itself, never from interpolated /c text. */
export function cmd(statements: Statement[], root?: string): string {
  const lines = ['@echo off', 'setlocal EnableExtensions DisableDelayedExpansion', 'set "ERRORLEVEL="']
  const check = 'if not "%errorlevel%"=="0" exit /b %errorlevel%'
  const ps = new PowerShell(root)
  const helper = `powershell.exe -NoLogo -NoProfile -NonInteractive -Command "$t=[IO.File]::ReadAllText($env:__TORQUE_SCRIPT); & ([ScriptBlock]::Create(($t -split '(?m)^:__TORQUE_POWERSHELL\\r?$',2)[1]))"`
  function literal(word: Word) {
    // A hidden process has no console to switch code pages on. Keep all
    // non-ASCII bytes in the UTF-8 payload, out of the batch parser.
    const parts = flatten(word, '\\')
    const [text] = parts
    if (parts.length !== 1 || typeof text !== 'string' || /["^\x00-\x1f\x7f-\uffff]/.test(text)) return null
    return text.replaceAll('%', '%%')
  }
  let index = 0
  for (; index < statements.length; index++) {
    const { first, rest } = statements[index]
    const [command] = first.stages
    // Batch only takes the plainest lines: one command, nothing redirected.
    if (rest.length || first.not || first.stages.length > 1 || first.in || first.out || command.err || command.merge)
      break
    const { op, args, key } = command
    const words = args.map(literal)
    if (op === 'exit') {
      lines.push(`exit /b ${key}`)
      continue
    }
    if (op === 'unset') {
      lines.push(`set "${key}="`)
      continue
    }
    if (op === 'assign') {
      const values = command.env!.map(([, value]) => literal(value))
      if (values.some((value) => value === null)) break
      command.env!.forEach(([name], i) => lines.push(`set "${name}=${values[i]}"`, check))
      continue
    }
    if (op === 'cd' && words[0] !== null) {
      if (!words[0]) throw new SyntaxError('cd requires a nonempty directory')
      lines.push(`cd /d "${words[0]}"`, check)
      continue
    }
    if (op === 'echo' && !command.flags && words.every((w) => w !== null && !/[&|^<>()]/.test(w))) {
      lines.push('echo(' + words.join(' '))
      continue
    }
    if (op === 'exec' && !command.env && words.every((w) => w !== null && !/[&|^<>()%!]/.test(w))) {
      // Another cmd, not CALL: .cmd launchers must return to this script,
      // without CALL's extra expansion pass. Double trailing CRT backslashes.
      // cmd reads / in a program name as the start of a switch.
      const argv = words.map((w, i) => '"' + (i ? w!.replace(/(\\+)$/, '$1$1') : w!.replaceAll('/', '\\')) + '"')
      lines.push(`"%ComSpec%" /d /v:off /s /c "${argv.join(' ')}"`, check)
      continue
    }
    break
  }
  if (index < statements.length) {
    // Keep the rest in one interpreter. FOR /F discards empty values and
    // status codes and re-parses command output as batch syntax.
    lines.push('set "__TORQUE_SCRIPT=%~f0"', helper, 'exit /b %errorlevel%')
  } else lines.push('exit /b 0')
  if (lines.some((line) => line.length > 8191)) throw new SyntaxError('Command too long for cmd.exe (8191 characters)')
  if (index < statements.length) {
    const body = statements
      .slice(index)
      .map((statement) => ps.statement(statement))
      .join('\n')
    lines.push(':__TORQUE_POWERSHELL', ps.script(body))
  }
  return lines.join('\n').replaceAll('\n', '\r\n') + '\r\n'
}
