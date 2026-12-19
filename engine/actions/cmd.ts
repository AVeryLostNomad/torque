import type { Command, Word } from './parser.ts'
import { PowerShell } from './powershell.ts'

/** A .cmd file, not a line to paste into an interactive prompt. Keep expansion
 * off in the parent, including when a child batch file (npm.cmd etc.) runs.
 * Complex filesystem operations use Windows' built-in PowerShell. Read those
 * instructions from the batch file itself, never from interpolated /c text. */
export function cmd(commands: Command[]): string {
  const lines = ['@echo off', 'setlocal EnableExtensions DisableDelayedExpansion', 'set "ERRORLEVEL="']
  const check = 'if not "%errorlevel%"=="0" exit /b %errorlevel%'
  const ps = new PowerShell()
  const helper = `powershell.exe -NoLogo -NoProfile -NonInteractive -Command "$t=[IO.File]::ReadAllText($env:__TORQUE_SCRIPT); & ([ScriptBlock]::Create(($t -split '(?m)^:__TORQUE_POWERSHELL\\r?$',2)[1]))"`
  function literal(word: Word) {
    // A hidden process has no console to switch code pages on. Keep all
    // non-ASCII bytes in the UTF-8 payload, out of the batch parser.
    if (word.length !== 1 || typeof word[0] !== 'string' || /["^\x00-\x1f\x7f-\uffff]/.test(word[0])) return null
    return word[0].replaceAll('%', '%%')
  }
  let index = 0
  for (; index < commands.length; index++) {
    const command = commands[index]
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
    if (op === 'assign' || op === 'cd') {
      const value = words[0]
      if (value !== null) {
        if (op === 'assign') lines.push(`set "${key}=${value}"`, check)
        else if (value) lines.push(`cd /d "${value}"`, check)
        else throw new SyntaxError('cd requires a nonempty directory')
        continue
      }
    }
    if (op === 'echo' && words.every((w) => w !== null && !/[&|^<>()]/.test(w))) {
      lines.push('echo(' + words.join(' '))
      continue
    }
    if (op === 'exec' && words.every((w) => w !== null && !/[&|^<>()%!]/.test(w))) {
      // Another cmd, not CALL: .cmd launchers must return to this script,
      // without CALL's extra expansion pass. Double trailing CRT backslashes.
      const argv = words.map((w, i) => '"' + (i ? w!.replace(/(\\+)$/, '$1$1') : w) + '"')
      lines.push(`"%ComSpec%" /d /v:off /s /c "${argv.join(' ')}"`, check)
      continue
    }
    break
  }
  if (index < commands.length) {
    // Keep the rest in one interpreter. FOR /F discards empty values and
    // status codes and re-parses command output as batch syntax.
    lines.push('set "__TORQUE_SCRIPT=%~f0"', helper, 'exit /b %errorlevel%')
  } else lines.push('exit /b 0')
  if (lines.some((line) => line.length > 8191)) throw new SyntaxError('Command too long for cmd.exe (8191 characters)')
  if (index < commands.length) {
    const body = commands
      .slice(index)
      .map((command) => ps.statement(command))
      .join('\n')
    lines.push(':__TORQUE_POWERSHELL', ps.script(body))
  }
  return lines.join('\n').replaceAll('\n', '\r\n') + '\r\n'
}
