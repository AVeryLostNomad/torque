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
  const count = (patterns: RegExp[]) => patterns.filter((pattern) => pattern.test(source)).length
  const [powershell, batch, posix] = [count(marks.powershell), count(marks.batch), count(marks.posix)]
  if (powershell > posix && powershell >= batch) return 'powershell'
  if (batch > posix) return 'batch'
  return 'posix'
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
