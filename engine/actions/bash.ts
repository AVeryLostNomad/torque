import { flatten, type Command, type Expr, type Pipeline, type Redirect, type Statement, type Word } from './parser.ts'

// Written for bash 3.2, which macOS still ships as /bin/bash.
const helpers = {
  // A program cut short because its reader left (git log | head) has not failed.
  pipe: `__torque_pipe() { local s r=0 n=$#; for s; do n=$((n - 1)); if [ "$s" -ne 0 ] && { [ "$n" -eq 0 ] || [ "$s" -ne 141 ]; }; then r=$s; fi; done; return $r; }`,
  echo: `__torque_echo() { local f=$1 IFS=' '; shift; printf "$f" "$*"; }`,
  ls: `__torque_ls() { LC_ALL=C command ls -1p "$@" || return 1; }`,
  // Bash reports an arithmetic error and carries on with the next line, even under set -e.
  int: `__torque_int() { local n; for n; do [[ \${!n:-0} =~ ^-?(0|[1-9][0-9]*)$ ]] || { printf 'torque: %s is not an integer\\n' "$n" >&2; return 1; }; done; }`,
  need: `__torque_need() { [ "$1" -ne 0 ] || { printf 'torque: %s\\n' "$2" >&2; return 1; }; }`,
}

export function bash(statements: Statement[]): string {
  const lines: string[] = []
  const used = new Set<keyof typeof helpers>()
  let sequence = 0
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`

  function math(expr: Expr, names: Set<string>, steps: string[]): string {
    if ('n' in expr) return expr.n
    if ('v' in expr) {
      names.add(expr.v)
      return `\${${expr.v}:-0}`
    }
    const a = math(expr.a, names, steps)
    if (!expr.b) return `(0 - ${a})`
    const b = math(expr.b, names, steps)
    const check =
      'n' in expr.b && expr.b.n !== '0'
        ? ''
        : expr.op === '/' || expr.op === '%'
          ? `__torque_need "$(( ${b} != 0 ))" 'division by zero'`
          : expr.op === '**'
            ? `__torque_need "$(( ${b} >= 0 ))" 'exponent less than 0'`
            : ''
    if (check) {
      used.add('need')
      steps.push(check)
    }
    return `(${a} ${expr.op} ${b})`
  }

  /** `steps` collects what must succeed first: a bare `program "$(failing command)"`
   * hides the failure behind program's status. */
  function word(parts: Word, steps: string[]): string {
    return flatten(parts, '/')
      .map((part) => {
        if (typeof part === 'string') return quote(part)
        if ('variable' in part) return `"\${${part.variable}}"`
        if ('glob' in part) return part.glob
        if ('math' in part) {
          const names = new Set<string>()
          const checks: string[] = []
          const text = math(part.math, names, checks)
          if (names.size) {
            used.add('int')
            steps.push(`__torque_int ${[...names].join(' ')}`)
          }
          steps.push(...checks)
          return `"$(( ${text} ))"`
        }
        if ('capture' in part) {
          const temp = `__TORQUE_${sequence++}`
          const code = pipeline(part.capture, steps)
          steps.push(`${temp}=$(${code})`)
          return `"$${temp}"`
        }
        throw new Error('Unresolved path separator')
      })
      .join('')
  }

  function target(redirect: Redirect, steps: string[], fd = '') {
    const [name] = redirect.file
    const file = redirect.file.length === 1 && typeof name === 'string' && /^nul$/i.test(name) ? ['/dev/null'] : redirect.file
    return ` ${fd}${redirect.append ? '>>' : '>'} ${word(file, steps)}`
  }

  function stage(command: Command, steps: string[]): string {
    const { op, key, flags } = command
    const words = command.args.map((arg) => word(arg, steps))
    const [a, b] = words
    const all = words.join(' ')
    switch (op) {
      case 'assign':
        return `export ${command.env!.map(([name, value]) => `${name}=${word(value, steps)}`).join(' ')}`
      case 'unset':
        return `unset ${key}`
      case 'exit':
        return `exit ${key}`
      case 'exec': {
        const env = (command.env ?? []).map(([name, value]) => `${name}=${word(value, steps)} `).join('')
        return `${env}command -- ${all}`
      }
      case 'cd':
        return `cd -- ${a}`
      case 'echo': {
        const format = flags ? `'%s'` : `'%s\\n'`
        if (!command.args.some((arg) => arg.some((part) => typeof part === 'object' && 'glob' in part)))
          return `printf ${format} ${words.join("' '") || "''"}`
        used.add('echo')
        return `__torque_echo ${format} ${all}`
      }
      case 'write':
      case 'append':
        return `printf '%s\\n' ${b} ${op === 'write' ? '>' : '>>'} ${a}`
      case 'ls':
        used.add('ls')
        return `__torque_ls${flags ? ' -A' : ''} -- ${all}`.trimEnd()
      case 'which':
        return `type -P -- ${a}`
      case 'test':
        return `test ${flags ? '! ' : ''}${words.length === 2 ? `${a} ${key} ${b}` : `${key} ${a}`}`
      case 'cat':
        return words.length ? `cat -- ${all}` : 'cat'
      case 'mkdir':
      case 'rm':
      case 'cp':
      case 'touch':
      case 'mv':
      case 'rmdir':
        return `${op}${flags ? ` -${flags.replace('r', 'R')}` : ''} -- ${all}`
      case 'sleep':
        return `sleep ${a}`
      case 'noop':
        return ':'
      case 'pwd':
      case 'env':
      case 'true':
      case 'false':
        return op
      default:
        throw new Error(`Unknown action ${op}`)
    }
  }

  function pipeline({ stages, in: input, out }: Pipeline, steps: string[]): string {
    const codes = stages.map((command, i) => {
      let code = stage(command, steps)
      if (!i && input) code += ` < ${word(input, steps)}`
      if (i === stages.length - 1 && out) code += target(out, steps)
      if (command.err) code += target(command.err, steps, '2')
      return command.merge ? code + ' 2>&1' : code
    })
    if (codes.length === 1) return codes[0]
    used.add('pipe')
    // Bash 3.2 under set -e reports a failing `command` inside a pipeline as 1
    // unless it is grouped, which would hide the real status and SIGPIPE.
    return `{ ${codes.map((code) => `{ ${code}; }`).join(' | ')} || __torque_pipe "\${PIPESTATUS[@]}"; }`
  }

  function block(part: Pipeline) {
    const steps: string[] = []
    const code = pipeline(part, steps)
    // set -e is off on the left of ||, so every step is chained explicitly.
    return `{ ${[...steps, code].join(' && ')}; } || __TORQUE_S=$?`
  }

  for (const { first, rest } of statements) {
    if (!rest.length) {
      const steps: string[] = []
      const code = pipeline(first, steps)
      lines.push(...steps, code)
      continue
    }
    lines.push('__TORQUE_S=0', block(first))
    for (const link of rest)
      lines.push(
        link.or
          ? `if [ $__TORQUE_S -ne 0 ]; then __TORQUE_S=0; ${block(link.pipeline)}; fi`
          : `if [ $__TORQUE_S -eq 0 ]; then ${block(link.pipeline)}; fi`
      )
    lines.push('[ $__TORQUE_S -eq 0 ] || exit $__TORQUE_S')
  }
  const prelude = [...used].map((name) => helpers[name])
  return ['#!/usr/bin/env bash', 'set -euo pipefail', ...prelude, ...lines].join('\n') + '\n'
}
