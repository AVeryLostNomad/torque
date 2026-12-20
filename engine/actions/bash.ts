import {
  compound,
  flatten,
  type Command,
  type Expr,
  type Pipeline,
  type Redirect,
  type Statement,
  type Word,
} from './parser.ts'

// Written for bash 3.2, which macOS still ships as /bin/bash.
const helpers = {
  // A program cut short because its reader left (git log | head) has not failed.
  pipe: `__torque_pipe() { local s r=0 n=$#; for s; do n=$((n - 1)); if [ "$s" -ne 0 ] && { [ "$n" -eq 0 ] || [ "$s" -ne 141 ]; }; then r=$s; fi; done; return $r; }`,
  echo: `__torque_echo() { local f=$1 IFS=' '; shift; printf "$f" "$*"; }`,
  ls: `__torque_ls() { LC_ALL=C command ls -1p "$@" || return 1; }`,
  // Bash reports an arithmetic error and carries on with the next line, even under set -e.
  // The local must not share a name with a script variable it looks up.
  int: `__torque_int() { local __torque_n; for __torque_n; do [[ \${!__torque_n:-0} =~ ^-?(0|[1-9][0-9]*)$ ]] || { printf 'torque: %s is not an integer\\n' "$__torque_n" >&2; return 1; }; done; }`,
  need: `__torque_need() { [ "$1" -ne 0 ] || { printf 'torque: %s\\n' "$2" >&2; return 1; }; }`,
  // One `for` item per line of a command's output; variables are never split into words.
  lines: `__torque_lines() { local l; while IFS= read -r l || [ -n "$l" ]; do l=\${l%$'\\r'}; [ -z "$l" ] || __TORQUE_LIST+=("$l"); done <<< "$1"; }`,
  status: `__torque_status() { return "$1"; }`,
}

/** `root` pins %ROOT%; otherwise the script finds it when it starts. */
export function bash(statements: Statement[], root?: string): string {
  const used = new Set<keyof typeof helpers>()
  let sequence = 0
  let rooted = false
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
  /** The text of an expression; `steps` receives the checks that make it safe to evaluate. */
  function arithmetic(expr: Expr, steps: string[]) {
    const names = new Set<string>()
    const checks: string[] = []
    const text = math(expr, names, checks)
    if (names.size) {
      used.add('int')
      steps.push(`__torque_int ${[...names].join(' ')}`)
    }
    steps.push(...checks)
    return text
  }

  /** `steps` collects what must succeed first: a bare `program "$(failing command)"`
   * hides the failure behind program's status. */
  function word(parts: Word, steps: string[]): string {
    return flatten(parts, '/')
      .map((part) => {
        if (typeof part === 'string') return quote(part)
        if ('variable' in part) return `"\${${part.variable}}"`
        if ('glob' in part) return part.glob
        if ('math' in part) return `"$(( ${arithmetic(part.math, steps)} ))"`
        if ('root' in part) {
          rooted = true
          return '"${__TORQUE_ROOT}"'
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
      case 'cond': {
        // [[ ]] gives && the tighter grip; a shell list would not.
        const groups = command.any!.map((group) => `{ ${group.map((term) => stage(term, steps)).join(' && ')}; }`)
        return groups.length === 1 ? groups[0] : `{ ${groups.join(' || ')}; }`
      }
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
      case 'break':
      case 'continue':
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

  // Bash ignores set -e in conditions, after `!` and left of && and ||, and in
  // every command nested inside those. So there are two ways to write a list:
  // `plain`, which leaves stopping to set -e, and `guarded`, which records the
  // first failure in a variable and skips what follows it.

  /** One pipeline as a single command with a truthful status, whatever set -e is doing. */
  function unit(part: Pipeline, indent: string): string {
    let code: string
    if (compound.test(part.stages[0].op)) {
      const status = `__TORQUE_S${sequence++}`
      used.add('status')
      code = [`{ ${status}=0`, ...guarded([{ first: { ...part, not: false }, rest: [] }], status, indent + '  '), `${indent}  __torque_status $${status}; }`].join('\n')
    } else {
      const steps: string[] = []
      const last = pipeline(part, steps)
      code = steps.length ? `{ ${[...steps, last].join(' && ')}; }` : last
    }
    return part.not ? `! ${code}` : code
  }
  function inline({ first, rest }: Statement, indent: string): string {
    if (!rest.length) return unit(first, indent)
    return `{ ${unit(first, indent)}${rest.map((link) => ` ${link.or ? '||' : '&&'} ${unit(link.pipeline, indent)}`).join('')}; }`
  }
  /** A compound command standing alone keeps its shape; anything else is one command. */
  const lone = ({ first, rest }: Statement) => !rest.length && !first.not && compound.test(first.stages[0].op)

  function plain(statements: Statement[], indent: string): string[] {
    const lines: string[] = []
    for (const statement of statements) {
      const { first, rest } = statement
      const steps: string[] = []
      if (lone(statement)) {
        const body = block(first, undefined, indent, steps)
        for (const line of steps) lines.push(indent + line)
        lines.push(...body)
      } else if (rest.length || first.not) lines.push(`${indent}${inline(statement, indent)} || exit $?`)
      else {
        const code = pipeline(first, steps)
        for (const line of [...steps, code]) lines.push(indent + line)
      }
    }
    return lines
  }

  function guarded(statements: Statement[], status: string, indent: string): string[] {
    const lines: string[] = []
    statements.forEach((statement, i) => {
      // Nothing has failed yet when a block starts.
      const skip = i ? `[ $${status} -ne 0 ] || ` : ''
      if (!lone(statement)) {
        lines.push(`${indent}${skip}${inline(statement, indent)} || ${status}=$?`)
        return
      }
      const steps: string[] = []
      const body = block(statement.first, status, indent + '  ', steps)
      if (steps.length) lines.push(`${indent}${skip}{ ${steps.join(' && ')}; } || ${status}=$?`)
      lines.push(`${indent}if [ $${status} -eq 0 ]; then`, ...body, `${indent}fi`)
    })
    return lines
  }

  /** The lines of a compound command. With `status`, a failure in a body is
   * recorded there rather than left to set -e. `steps` must run first. */
  function block(part: Pipeline, status: string | undefined, indent: string, steps: string[]): string[] {
    const command = part.stages[0]
    const inner = indent + '  '
    const body = (statements: Statement[]) =>
      status ? guarded(statements, status, inner) : plain(statements, inner)
    // Only the last command of a condition decides, as in any shell.
    const test = (statements: Statement[]) => {
      const tests = statements.map((statement) => inline(statement, inner))
      return tests.length === 1 ? tests[0] : `{ ${tests.join('; ')}; }`
    }
    const lines: string[] = []
    switch (command.op) {
      case 'if':
        command.arms!.forEach((arm, i) =>
          lines.push(`${indent}${i ? 'elif' : 'if'} ${test(arm.test)}; then`, ...body(arm.body))
        )
        if (command.body) lines.push(`${indent}else`, ...body(command.body))
        lines.push(`${indent}fi`)
        break
      case 'while': {
        const [arm] = command.arms!
        const until = command.flags === 'u'
        const guard = !status ? '' : until ? `[ $${status} -ne 0 ] || ` : `[ $${status} -eq 0 ] && `
        lines.push(`${indent}${until ? 'until' : 'while'} ${guard}${test(arm.test)}; do`, ...body(arm.body), `${indent}done`)
        break
      }
      case 'for': {
        const lined = ([only]: Word) => typeof only === 'object' && 'capture' in only && !!only.lines
        let items: string
        if (!command.args.some(lined)) items = command.args.map((arg) => word(arg, steps)).join(' ')
        else {
          // Collect the words in order; those from a command arrive one per line.
          used.add('lines')
          steps.push('__TORQUE_LIST=()')
          let run: string[] = []
          const flush = () => {
            if (run.length) steps.push(`__TORQUE_LIST+=(${run.join(' ')})`)
            run = []
          }
          for (const arg of command.args) {
            const text = word(arg, steps)
            if (!lined(arg)) run.push(text)
            else {
              flush()
              steps.push(`__torque_lines ${text}`)
            }
          }
          flush()
          // Bash 3.2 calls an empty array unset.
          items = '${__TORQUE_LIST[@]+"${__TORQUE_LIST[@]}"}'
        }
        lines.push(`${indent}for ${command.key} in ${items}; do`)
        if (status) lines.push(`${inner}[ $${status} -eq 0 ] || break`)
        lines.push(`${inner}export ${command.key}`, ...body(command.body!), `${indent}done`)
        break
      }
      case 'count': {
        // A while loop that steps at the top of every pass but the first, so
        // `continue` still steps and every arithmetic check runs each time.
        const { init, test: bound, step } = command.count!
        const fail = status ? `{ ${status}=1; false; }` : 'exit 1'
        const assign = ([name, expr]: [string, Expr], checks: string[]) =>
          `export ${name}="$(( ${arithmetic(expr, checks)} ))"`
        const checked = (checks: string[], code: string) =>
          checks.length ? `{ ${checks.join(' && ')} || ${fail}; } && ${code}` : code
        if (init) steps.push(assign(init, steps))
        const parts: string[] = []
        if (step) {
          const first = `__TORQUE_F${sequence++}`
          const checks: string[] = []
          const code = assign(step, checks)
          steps.push(`${first}=0`)
          parts.push(`{ [ $${first} -eq 0 ] || { ${checked(checks, code)}; }; }`, `${first}=1`)
        }
        if (bound) {
          const checks: string[] = []
          const text = arithmetic(bound, checks)
          parts.push(checked(checks, `[ "$(( ${text} ))" -ne 0 ]`))
        }
        if (status) parts.unshift(`[ $${status} -eq 0 ]`)
        lines.push(`${indent}while ${parts.join(' && ') || 'true'}; do`, ...body(command.body!), `${indent}done`)
        break
      }
      default:
        throw new Error(`Unknown action ${command.op}`)
    }
    if (part.out) lines[lines.length - 1] += target(part.out, steps)
    return lines
  }

  const lines = plain(statements, '')
  const prelude = [...used].map((name) => helpers[name])
  if (rooted)
    prelude.push(
      root === undefined
        ? '__TORQUE_ROOT=${TORQUE_ROOT:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}'
        : `__TORQUE_ROOT=${quote(root)}`
    )
  return ['#!/usr/bin/env bash', 'set -euo pipefail', ...prelude, ...lines].join('\n') + '\n'
}
