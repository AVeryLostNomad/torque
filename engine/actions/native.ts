import { verbs } from './parser.ts'

const windows = process.platform === 'win32'
const powershellFlags = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']

export type Runner = { interpreter: string; file: string; argv: (file: string) => string[] }

/** How to start an interpreter on a private script file. `stem` names the file. */
export function runner(name: string, stem: string, extra: string[] = []): Runner {
  switch (name) {
    case 'bash':
      return { interpreter: name, file: `${stem}.bash`, argv: (file) => ['bash', '--noprofile', '--norc', ...extra, file] }
    case 'pwsh':
    case 'powershell': {
      // Windows PowerShell ships with Windows; PowerShell 7 is the only one elsewhere.
      const exe = windows && (name === 'powershell' || !Bun.which('pwsh')) ? 'powershell.exe' : 'pwsh'
      return {
        interpreter: exe === 'pwsh' ? 'pwsh' : 'powershell',
        file: `${stem}.ps1`,
        argv: (file) => [exe, ...powershellFlags, ...extra, '-File', file],
      }
    }
    case 'cmd':
      // The path stays out of the command line, where cmd would expand % and ^ in it.
      return {
        interpreter: name,
        file: `${stem}.cmd`,
        argv: () => ['cmd.exe', '/d', '/v:off', '/s', '/c', '""%__TORQUE_FILE%""'],
      }
    case 'python':
    case 'python3': {
      const exe = Bun.which('python3') ? 'python3' : 'python'
      return { interpreter: exe, file: `${stem}.py`, argv: (file) => [exe, ...extra, file] }
    }
    case 'node':
      return { interpreter: name, file: `${stem}.js`, argv: (file) => [name, ...extra, file] }
    case 'bun':
      return { interpreter: name, file: `${stem}.ts`, argv: (file) => [name, ...extra, file] }
    default:
      return { interpreter: name, file: stem, argv: (file) => [name, ...extra, file] }
  }
}

/** The interpreter a `#!` line asks for, or undefined when it names Torque itself. */
export function shebang(source: string): Runner | undefined {
  const line = /^#![ \t]*(\S[^\n]*)/.exec(source)?.[1]
  if (!line) return
  const words = line.trim().split(/\s+/)
  const base = () => (words.shift() ?? '').split(/[\\/]/).pop()!.replace(/\.exe$/i, '')
  let name = base()
  if (name === 'env') {
    while (/^-|=/.test(words[0] ?? '')) words.shift()
    name = base()
  }
  if (!name || /^(?:torque(?:-engine|-script)?|trs)$/i.test(name)) return
  return runner(/^(?:bash|sh|zsh|pwsh|powershell|cmd|python3?|node|bun)$/i.test(name) ? name.toLowerCase() : name, 'script', words)
}

const cmdlets = new RegExp(`(?:^|[\\s|;({=])(?:${verbs})-[A-Z][A-Za-z]+\\b`)
const marks = {
  powershell: [
    cmdlets,
    /\$env:/i,
    /\$_\b|\$PSItem\b|\$args\b|\$(?:true|false|null)\b/i,
    /\s-(?:eq|ne|gt|lt|ge|le|like|notlike|match|notmatch|contains|replace|not|and|or)\s/i,
    /\[[\w.]+\]::/,
    /^\s*\$\w+\s*[-+]?=[^=]/m,
    /\b(?:foreach|param|if|while|switch)\s*\(.*\)\s*\{|\}\s*else(?:if)?\s*[({]/i,
    /\|\s*(?:[%?]|foreach|where|select|sort)\b/i,
  ],
  batch: [
    /%[a-z_]\w+%|%~[a-z0-9]|%%[a-z]/i,
    /^\s*@?echo\s+(?:off|on)\s*$/im,
    /^\s*goto\b|\bgoto\s+:?\w+\s*$/im,
    /^\s*:[a-z_]\w*\s*$/im,
    /\bif\s+(?:not\s+)?(?:exist|defined|errorlevel)\b/i,
    /^\s*(?:rem|setlocal|endlocal|pause)\b/im,
    /^\s*for\s+(?:\/[fldr]\s+)?%/im,
    /^\s*(?:set\s+\/[ap]|call\s+:)/im,
  ],
  posix: [
    /\b(?:fi|done|esac)\b/,
    /(?:;|^)\s*(?:then|do)\b/m,
    /\$\(|\$\{|`/,
    /<<-?\s*['"]?\w/,
    /\[\[|\]\]/,
    /\b(?:if|while|until|elif)\s+!?\s*\[\s/,
    /\bfor\s+\w+\s+in\b|\bcase\s+.+\s+in\b/,
    /^\s*(?:function\s+\w+|\w+\s*\(\))\s*\{/m,
    /\$[?@#*!]|\$\d/,
    /^\s*(?:export|source|local|set\s+-[a-z])\b/m,
    /[^&]&\s*$/m,
  ],
}

/** Cheap guess at which shell a script that is not portable was written for. */
export function dialect(source: string): keyof typeof marks {
  // %ROOT% is Torque Script's own, not a batch variable.
  source = source.replaceAll('%ROOT%', '')
  const count = (patterns: RegExp[]) => patterns.filter((pattern) => pattern.test(source)).length
  const [powershell, batch, posix] = [count(marks.powershell), count(marks.batch), count(marks.posix)]
  if (powershell > posix && powershell >= batch) return 'powershell'
  if (batch > posix) return 'batch'
  return 'posix'
}

/** POSIX shells: a quoted variable where words are split, a bare one inside
 * double quotes and unquoted here-documents, nothing inside single quotes. */
function posix(source: string): string {
  let out = ''
  // What encloses the current position: " ( { ` or `a` for arithmetic.
  const stack: string[] = []
  const pending: { tag: string; literal: boolean; tabs: boolean }[] = []
  let i = 0
  const at = (text: string) => source.startsWith(text, i)
  const take = (length: number) => {
    out += source.slice(i, i + length)
    i += length
  }
  while (i < source.length) {
    const c = source[i]
    const inside = stack.at(-1)
    const quoted = inside === '"'
    if (at('%ROOT%') && inside !== '{') {
      out += quoted ? '${TORQUE_ROOT}' : '"${TORQUE_ROOT}"'
      i += 6
    } else if (c === '\\') take(2)
    else if (at('$((')) {
      stack.push('a')
      take(3)
    } else if (at('$(') || at('${')) {
      stack.push(source[i + 1])
      take(2)
    } else if (c === '`') {
      if (inside === '`') stack.pop()
      else stack.push('`')
      take(1)
    } else if (quoted) {
      if (c === '"') stack.pop()
      take(1)
    } else if (c === "'") {
      const end = source.indexOf("'", i + 1)
      take(end < 0 ? source.length : end + 1 - i)
    } else if (at("$'")) {
      const end = /^\$'(?:[^'\\]|\\[\s\S])*'?/.exec(source.slice(i))
      take(end ? end[0].length : 2)
    } else if (c === '#' && inside !== '{' && (i === 0 || /[\s;&|(]/.test(source[i - 1]))) {
      const end = source.indexOf('\n', i)
      take(end < 0 ? source.length : end - i)
    } else if (at('))') && inside === 'a') {
      stack.pop()
      take(2)
    } else if (at('((') && inside !== 'a') {
      stack.push('a')
      take(2)
    } else if ((c === ')' && inside === '(') || (c === '}' && inside === '{')) {
      stack.pop()
      take(1)
    } else if (at('<<') && !at('<<<') && inside !== 'a') {
      const start = /^<<(-?)[ \t]*(\\|(['"]?))([\w.-]+)\3/.exec(source.slice(i, i + 200))
      if (start) pending.push({ tag: start[4], literal: !!start[2], tabs: !!start[1] })
      take(start ? start[0].length : 2)
    } else if (c === '\n' && pending.length) {
      take(1)
      for (const { tag, literal, tabs } of pending.splice(0)) {
        while (i < source.length) {
          const end = source.indexOf('\n', i)
          const line = source.slice(i, end < 0 ? source.length : end + 1)
          i += line.length
          const done = (tabs ? line.replace(/^\t+/, '') : line).trimEnd() === tag
          out += done || literal ? line : line.replaceAll('%ROOT%', '${TORQUE_ROOT}')
          if (done) break
        }
      }
    } else {
      if (c === '"' || c === '(') stack.push(c)
      take(1)
    }
  }
  return out
}

/** PowerShell: a braced variable works bare and inside double quotes alike;
 * single-quoted strings and here-strings stay literal. */
function powershell(source: string): string {
  let out = ''
  let i = 0
  // '' for code, " for a string, @ for an expandable here-string.
  let inside = ''
  const at = (text: string) => source.startsWith(text, i)
  const take = (length: number) => {
    out += source.slice(i, i + length)
    i += length
  }
  const until = (end: string, from = i + 1) => {
    const found = source.indexOf(end, from)
    take(found < 0 ? source.length - i : found + end.length - i)
  }
  while (i < source.length) {
    const c = source[i]
    if (at('%ROOT%')) {
      out += '${env:TORQUE_ROOT}'
      i += 6
    } else if (inside === '@') {
      if (at('\n"@')) inside = ''
      take(inside ? 1 : 3)
    } else if (c === '`') take(2)
    else if (inside === '"') {
      if (at('""')) take(2)
      else {
        if (c === '"') inside = ''
        take(1)
      }
    } else if (at("@'")) until("\n'@")
    else if (at('@"')) {
      inside = '@'
      take(2)
    } else if (c === "'") until("'")
    else if (at('<#')) until('#>')
    else if (c === '#' && (i === 0 || /[\s;({]/.test(source[i - 1]))) until('\n', i)
    else {
      if (c === '"') inside = '"'
      take(1)
    }
  }
  return out
}

/** Make `%ROOT%` mean the TORQUE_ROOT environment variable in a script that an
 * interpreter of its own will run. Languages without a shell's quoting get the
 * path itself, escaped for a string literal. */
export function anchor(interpreter: string, source: string, root: string): string {
  if (!source.includes('%ROOT%')) return source
  if (interpreter === 'cmd') return source.replaceAll('%ROOT%', '%TORQUE_ROOT%')
  if (interpreter === 'pwsh' || interpreter === 'powershell') return powershell(source)
  if (/^(?:bash|sh|zsh|dash|ksh)$/.test(interpreter)) return posix(source)
  return source.replaceAll('%ROOT%', root.replace(/[\\'"]/g, '\\$&'))
}

/** The best installed interpreter for a dialect on this host. */
export function pick(kind: keyof typeof marks): string {
  if (windows) {
    if (kind === 'batch') return 'cmd'
    // System32\bash.exe starts WSL, which cannot read a Windows temp path.
    const bash = kind === 'posix' && Bun.which('bash')
    return bash && !/\\system32\\/i.test(bash) ? 'bash' : 'powershell'
  }
  if (kind === 'powershell' && Bun.which('pwsh')) return 'pwsh'
  return Bun.which('bash') ? 'bash' : 'sh'
}
