import type { Command, Word } from './parser.ts'

export function bash(commands: Command[]): string {
  const lines = ['#!/usr/bin/env bash', 'set -euo pipefail']
  let sequence = 0

  function word(parts: Word): string {
    return parts
      .map((part) => {
        if (typeof part === 'string') return `'${part.replaceAll("'", "'\\''")}'`
        if ('variable' in part) return `"\${${part.variable}}"`
        // A bare `program "$(failing command)"` hides failure behind program's status.
        const temp = `__TORQUE_${sequence++}`
        lines.push(`${temp}=$(${statement(part.capture)})`)
        return `"$${temp}"`
      })
      .join('')
  }
  function statement({ op, key, args, flags }: Command): string {
    const words = args.map(word)
    const [a, b] = words
    const all = words.join(' ')
    switch (op) {
      case 'assign':
        return `export ${key}=${a}`
      case 'unset':
        return `unset ${key}`
      case 'exit':
        return `exit ${key}`
      case 'exec':
        return `command -- ${all}`
      case 'cd':
        return `cd -- ${a}`
      case 'pwd':
        return 'pwd'
      case 'echo':
        return `printf '%s\\n' ${words.join("' '") || "''"}`
      case 'write':
      case 'append':
        return `printf '%s\\n' ${b} ${op === 'write' ? '>' : '>>'} ${a}`
      case 'mkdir':
      case 'rm':
      case 'cp':
      case 'touch':
      case 'cat':
      case 'mv':
        return `${op}${flags ? ` -${flags.replace('r', 'R')}` : ''} -- ${all}`
      default:
        throw new Error(`Unknown action ${op}`)
    }
  }
  for (const command of commands) lines.push(statement(command))
  return lines.join('\n') + '\n'
}
