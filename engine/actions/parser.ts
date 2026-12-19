export const guide = `Use Torque actions for portable commands. Write one command per line or join with &&; stop on first failure. # starts a comment between words. Examples:
DIR="build output"
mkdir -p "$DIR" && cd "$DIR"
write version.txt "revision $(git rev-parse --short HEAD)"
Run programs directly (bun install, npm run dev, git status). Use / in paths. Quote spaces; 'single quotes' are literal, double quotes or bare words expand $NAME, \${NAME}, $HOME, $PWD and $(one command) without splitting or globbing. Escape a space, dollar or quote with backslash. Set exported variables with NAME=value or export NAME=value on their own line; unset NAME. Portable commands: cd dir, pwd, mkdir [-p] dir, touch file, cat file, cp [-r] src dst, mv src dst, rm [-rf] path, echo words..., write|append file text (adds LF), exit 0..255. Use an explicit interpreter for platform-only shell syntax (e.g. bash -c '...'); no pipelines, redirects or background syntax in actions.`

export type Word = (string | { variable: string } | { capture: Command })[]
export type Command = { op: string; args: Word[]; flags: string; key: string }

const arity = new Map(
  Object.entries({
    cd: 1,
    pwd: 0,
    mkdir: 1,
    touch: 1,
    cat: 1,
    cp: 2,
    mv: 2,
    rm: 1,
    write: 2,
    append: 2,
    unset: 1,
    exit: 1,
  })
)
const identifier = /^[a-zA-Z_][a-zA-Z_0-9]*/
const reserved = /^(?:__TORQUE_.*|HOME|PWD|CD|ERRORLEVEL|COMSPEC)$/i

/** Parse all input up front so malformed actions never run a partial script. */
export function parse(source: string): Command[] {
  source = source.replaceAll('\r\n', '\n')
  let pos = 0
  const here = () => source[pos] ?? ''
  function error(reason: string, at = pos): never {
    const lines = source.slice(0, at).split('\n')
    throw new SyntaxError(`Action ${lines.length}:${lines.at(-1)!.length + 1}: ${reason}`)
  }
  const bad = source.search(/[\0\r\x1a]/)
  if (bad >= 0) error('invalid control character', bad)

  function space() {
    while (here() === ' ' || here() === '\t') pos++
    if (here() === '#') while (here() && here() !== '\n') pos++
  }
  function lines() {
    space()
    while (here() === '\n') {
      pos++
      space()
    }
  }
  function word(depth: number): Word {
    const result: Word = []
    let quoted = false
    let text = ''
    const flush = () => {
      if (text) result.push(text)
      text = ''
    }
    while (here()) {
      const c = here()
      if (c === '\n' || (!quoted && /[ \t&)]/.test(c))) break
      pos++
      if (c === '"') quoted = !quoted
      else if (!quoted && c === "'") {
        const end = source.indexOf("'", pos)
        if (end < 0 || source.slice(pos, end).includes('\n')) error('unterminated single quote')
        text += source.slice(pos, end)
        pos = end + 1
      } else if (c === '\\' && (quoted ? /["$]/ : /[ \t'"$#;&|<>()`]/).test(here())) {
        text += here()
        pos++
      } else if (c === '$') {
        flush()
        if (here() === '(') {
          if (depth >= 16) error('command substitution nested too deeply')
          pos++
          const capture = command(depth + 1)
          if (here() !== ')') error('expected ) after one command')
          pos++
          result.push({ capture })
        } else {
          const brace = here() === '{'
          if (brace) pos++
          const name = identifier.exec(source.slice(pos))?.[0]
          if (!name || /^__TORQUE_/i.test(name))
            error('expected a variable name after $; quote literal dollars with single quotes')
          pos += name.length
          if (brace && source[pos++] !== '}') error('expected } after variable name')
          result.push({ variable: name })
        }
      } else if (!quoted && /[;|<>(`]/.test(c))
        error(`unsupported operator ${c}; quote it or use an explicit interpreter`, pos - 1)
      else text += c
    }
    if (quoted) error('unterminated double quote')
    flush()
    return result.length ? result : ['']
  }

  function command(depth: number): Command {
    space()
    const start = pos
    const words: Word[] = []
    while (here() && !/[\n&)]/.test(here())) {
      words.push(word(depth))
      space()
    }
    if (!words.length) error('expected a command', start)
    const literal = (value?: Word) => (value?.length === 1 && typeof value[0] === 'string' ? value[0] : '')
    const invalid = (why: string): never => error(why, start)
    const checkKey = (key: string) => {
      if (!key || identifier.exec(key)?.[0] !== key || reserved.test(key)) invalid('invalid or reserved variable name')
    }
    const exporting = literal(words[0]) === 'export'
    if (exporting) words.shift()
    const first = words[0]?.[0]
    const assignment = typeof first === 'string' && /^([a-zA-Z_]\w*)=(.*)$/.exec(first)
    if (assignment) {
      if (depth || words.length !== 1) invalid('set NAME=value on its own line')
      checkKey(assignment[1])
      words[0][0] = assignment[2]
      return { op: 'assign', key: assignment[1], flags: '', args: words }
    }
    if (exporting) invalid('expected export NAME=value')
    const op = literal(words[0])
    if (!op && words[0].length === 1 && first === '') invalid('empty program name')
    if (op !== 'echo' && !arity.has(op)) return { op: 'exec', args: words, key: '', flags: '' }
    if (depth && op === 'cd') invalid('cd cannot change the working directory in a substitution')
    const args = words.slice(1)
    let flags = '',
      key = ''
    if (op === 'mkdir' || op === 'cp' || op === 'rm') {
      const flag = literal(args[0])
      if (flag.startsWith('-') && flag !== '--') {
        if (!(op === 'mkdir' ? /^-p$/ : op === 'cp' ? /^-[rR]$/ : /^-(?:[rR]f?|f[rR]?)$/).test(flag))
          invalid(`unsupported ${op} flags`)
        flags = flag.slice(1).toLowerCase()
        args.shift()
      }
      if (literal(args[0]) === '--') args.shift()
    }
    if (op !== 'echo' && args.length !== arity.get(op)) invalid(`${op} expects ${arity.get(op)} argument(s)`)
    if (op === 'exit' || op === 'unset') {
      if (depth) invalid(`cannot use ${op} in command substitution`)
      key = literal(args[0])
      if (op === 'unset') checkKey(key)
      else if (!/^(0|[1-9]\d{0,2})$/.test(key) || Number(key) > 255) invalid('exit expects an integer from 0 to 255')
    }
    return { op, args, flags, key }
  }

  const commands: Command[] = []
  lines()
  while (here()) {
    commands.push(command(0))
    if (source.startsWith('&&', pos)) {
      pos += 2
      lines()
      if (!here()) error('expected a command after &&')
    } else if (here() && here() !== '\n') error('expected && or a newline')
    else lines()
  }
  if (!commands.length) error('empty action')
  return commands
}
