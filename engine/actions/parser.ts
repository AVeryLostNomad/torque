/** Torque Script: the portable subset. Everything outside it throws SyntaxError
 * so the caller can hand the unchanged source to a native interpreter. */

export type Expr = { n: string } | { v: string } | { op: string; a: Expr; b?: Expr }
/** `glob` is an unquoted wildcard (`*`, `?`, `[a-z]`); `sep` a path separator typed as `\`;
 * `root` is `%ROOT%`. A capture with `lines` is one `for` item per line of output. */
export type Part =
  | string
  | { variable: string }
  | { capture: Pipeline; lines?: true }
  | { math: Expr }
  | { glob: string }
  | { sep: true }
  | { root: true }
export type Word = Part[]
export type Redirect = { file: Word; append: boolean }
export type Arm = { test: Statement[]; body: Statement[] }
export type Command = {
  op: string
  args: Word[]
  flags: string
  key: string
  /** `assign`: the variables to export. `exec`: environment for this program only. */
  env?: [string, Word][]
  err?: Redirect
  /** `2>&1` */
  merge?: boolean
  /** `if`: one arm per `if`/`elif`. `while`: its only arm; `flags` is `u` for `until`. */
  arms?: Arm[]
  /** `if`: the `else` branch. `for` (`key` in `args`) and `count`: the loop body. */
  body?: Statement[]
  /** `count` is `for ((init; test; step))`, with init and step as NAME = value. */
  count?: { init?: [string, Expr]; test?: Expr; step?: [string, Expr] }
  /** `cond` is `[[ … ]]`: any group whose tests all hold. */
  any?: Command[][]
}
/** Stages after the first are always programs. `not` is a leading `!`. */
export type Pipeline = { stages: Command[]; in?: Word; out?: Redirect; not?: boolean }
/** `rest` is only present when the line uses `||`; plain `&&` lists are split into statements. */
export type Statement = { first: Pipeline; rest: { or: boolean; pipeline: Pipeline }[] }

type Piece =
  | { text: string; quoted: boolean }
  | { variable: string }
  | { capture: Pipeline }
  | { math: Expr }
  | { root: true }
type Mode = 'glob' | 'text' | 'strict'

/** Commands that hold other commands. */
export const compound = /^(?:if|while|for|count)$/
/** Words that open, divide or close a compound command where a command may start. */
const structure = /^(?:if|then|elif|else|fi|while|until|do|done|for)(?=[\s;&|()<>]|$)/

/** min/max arguments, accepted single-letter flags, and whether arguments expand wildcards. */
const builtins: Record<string, { min: number; max: number; flags?: string; glob?: boolean }> = {
  cd: { min: 0, max: 1, flags: '' },
  pwd: { min: 0, max: 0, flags: '' },
  mkdir: { min: 1, max: Infinity, flags: 'p', glob: true },
  touch: { min: 1, max: Infinity, flags: '', glob: true },
  cat: { min: 0, max: Infinity, flags: '', glob: true },
  cp: { min: 2, max: Infinity, flags: 'rRf', glob: true },
  mv: { min: 2, max: Infinity, flags: 'f', glob: true },
  rm: { min: 1, max: Infinity, flags: 'rRf', glob: true },
  rmdir: { min: 1, max: Infinity, flags: '', glob: true },
  ls: { min: 0, max: Infinity, flags: 'aA1', glob: true },
  echo: { min: 0, max: Infinity, glob: true },
  write: { min: 2, max: 2 },
  append: { min: 2, max: 2 },
  unset: { min: 1, max: 1 },
  exit: { min: 0, max: 1 },
  which: { min: 1, max: 1, flags: '' },
  sleep: { min: 1, max: 1, flags: '' },
  true: { min: 0, max: Infinity },
  false: { min: 0, max: Infinity },
  env: { min: 0, max: 0 },
  test: { min: 1, max: 3 },
}
/** Builtins whose output can feed a pipe, a redirect or a `$(...)`. */
export const textual = new Set(['echo', 'cat', 'pwd', 'ls', 'which', 'env'])

const keywords: Record<string, string> = {
  foreach: 'uses a foreach loop',
  case: 'uses a case statement',
  switch: 'uses a switch statement',
  function: 'defines a function',
  select: 'uses a select loop',
  '{': 'uses a { } block',
  '}': 'uses a { } block',
}
/** Words that only mean something to one shell: its syntax, or state inside that shell. */
const native =
  /^(?:esac|in|time|coproc|try|catch|finally|param|source|\.|eval|exec|command|builtin|hash|alias|unalias|shopt|read|mapfile|readarray|local|declare|typeset|readonly|trap|wait|pushd|popd|dirs|return|shift|let|getopts|ulimit|umask|bg|fg|jobs|disown|history|set|goto|call|rem|setlocal|endlocal|pause|start)$/
/** Approved PowerShell verbs: `Content-Type` and `User-Agent` are not cmdlets. */
export const verbs =
  'Get|Set|New|Remove|Write|Read|Out|Select|Where|ForEach|Invoke|Start|Stop|Test|Copy|Move|Rename|Add|Clear|Import|Export|ConvertTo|ConvertFrom|Join|Split|Sort|Measure|Format|Resolve|Push|Pop|Enable|Disable|Install|Uninstall|Update|Wait|Compare|Group|Expand|Compress|Restart|Register|Unregister|Find|Show|Use|Enter|Exit|Send|Receive|Tee'
const cmdlet = new RegExp(`^(?:${verbs})-[A-Z][A-Za-z]+$`)

const identifier = /^[a-zA-Z_][a-zA-Z_0-9]*/
const reserved = /^(?:__TORQUE_.*|HOME|PWD|CD|ERRORLEVEL|COMSPEC)$/i
const assignment = /^([a-zA-Z_][a-zA-Z_0-9]*)=/
const wildcard = /\*+|\?|\[[!^]?(?:\][^\]/]*|[^\]/]+)\]/g

/** Parse all input up front so a malformed script never runs partially. */
export function parse(source: string): Statement[] {
  source = source.replaceAll('\r\n', '\n')
  let pos = 0
  const here = () => source[pos] ?? ''
  const ahead = (text: string) => source.startsWith(text, pos)
  function error(reason: string, at = pos): never {
    const lines = source.slice(0, at).split('\n')
    throw new SyntaxError(`Script ${lines.length}:${lines.at(-1)!.length + 1}: ${reason}`)
  }
  const bad = source.search(/[\0\r\x1a]/)
  if (bad >= 0) error('invalid control character', bad)

  function space() {
    for (;;) {
      if (here() === ' ' || here() === '\t') pos++
      else if (ahead('\\\n')) pos += 2
      else break
    }
    if (here() === '#') while (here() && here() !== '\n') pos++
  }
  function lines() {
    space()
    while (here() === '\n') {
      pos++
      space()
    }
  }

  function skip() {
    while (/\s/.test(here())) pos++
  }
  /** An arithmetic expression, up to whatever ends it. */
  function expression(): Expr {
    const binary = (next: () => Expr, ops: string[], refuse: string[] = []) => {
      let a = next()
      for (;;) {
        skip()
        const no = refuse.find(ahead)
        if (no) error(`unsupported arithmetic operator ${no}`)
        const op = ops.find(ahead)
        if (!op) return a
        pos += op.length
        a = { op, a, b: next() }
      }
    }
    function primary(): Expr {
      skip()
      if (here() === '(') {
        pos++
        const inner = equality()
        skip()
        if (here() !== ')') error('expected ) in arithmetic')
        pos++
        return inner
      }
      const rest = source.slice(pos, pos + 80)
      const number = /^\d+/.exec(rest)?.[0]
      if (number) {
        // Bash reads a leading zero as octal and 0x as hex.
        if (/^0\d/.test(number) || /[\w.#]/.test(rest[number.length] ?? '') || BigInt(number) >= 2n ** 63n)
          error('unsupported number in arithmetic')
        pos += number.length
        return { n: number }
      }
      const name = /^\$?\{?(?:([a-zA-Z_][a-zA-Z_0-9]*)|([1-9]))\}?/.exec(rest)
      if (!name || name[0].includes('{') !== name[0].includes('}') || /^__TORQUE_/i.test(name[1] ?? ''))
        error('unsupported arithmetic')
      pos += name[0].length
      skip()
      if (here() === '[' || ahead('++') || ahead('--') || (here() === '=' && source[pos + 1] !== '='))
        error('unsupported arithmetic assignment')
      return { v: name[1] ?? `ARG${name[2]}` }
    }
    function unary(): Expr {
      skip()
      if (ahead('++') || ahead('--') || here() === '!' || here() === '~') error('unsupported arithmetic operator')
      if (here() === '-') {
        pos++
        return { op: 'neg', a: unary() }
      }
      if (here() === '+') {
        pos++
        return unary()
      }
      return primary()
    }
    function power(): Expr {
      const a = unary()
      skip()
      if (!ahead('**')) return a
      pos += 2
      return { op: '**', a, b: power() }
    }
    const product = () => binary(power, ['*', '/', '%'])
    const sum = () => binary(product, ['+', '-'])
    const relation = () => binary(sum, ['<=', '>=', '<', '>'], ['<<', '>>'])
    function equality() {
      return binary(relation, ['==', '!='])
    }
    return equality()
  }
  function math(): Expr {
    const result = expression()
    skip()
    if (!ahead('))')) error(here() ? `unsupported arithmetic operator ${here()}` : 'expected )) after arithmetic')
    pos += 2
    return result
  }

  function raw(depth: number): Piece[] {
    const result: Piece[] = []
    const begin = pos
    let quote = -1
    const add = (text: string, quoted: boolean) => {
      const last = result.at(-1)
      if (last && 'text' in last && last.quoted === quoted) last.text += text
      else result.push({ text, quoted })
    }
    while (here()) {
      const c = here()
      const quoted = quote >= 0
      if (!quoted && /[ \t\n&)|;<>]/.test(c)) break
      pos++
      if (c === '"') {
        quote = quoted ? -1 : pos - 1
        add('', true)
      } else if (!quoted && c === "'") {
        const end = source.indexOf("'", pos)
        if (end < 0) error('unterminated single quote', pos - 1)
        add(source.slice(pos, end), true)
        pos = end + 1
      } else if (c === '\\' && !quoted && here() === '\n') pos++
      else if (
        c === '\\' &&
        (quoted ? /["$`]/ : pos - 1 === begin ? /[ \t'"$#;&|<>()`*?[~]/ : /[ \t'"$#;&|<>()`]/).test(here())
      ) {
        add(here(), true)
        pos++
      } else if (c === '$') {
        if (ahead('((')) {
          pos += 2
          result.push({ math: math() })
        } else if (here() === '(') {
          if (depth >= 16) error('command substitution nested too deeply')
          pos++
          const capture = pipeline(depth + 1)
          if (here() !== ')') error('expected ) after one pipeline')
          pos++
          result.push({ capture })
        } else {
          const rest = source.slice(pos, pos + 256)
          const env = /^env:([a-zA-Z_][a-zA-Z_0-9]*)/i.exec(rest)
          const brace = here() === '{'
          const name = env?.[1] ?? identifier.exec(brace ? rest.slice(1) : rest)?.[0]
          const digit = /^\{?([1-9])/.exec(rest)?.[1]
          if (/^['"]/.test(rest) && !quoted) error('uses $ quoting')
          if (/^[?@*#!$0-]/.test(rest)) error(`uses the shell variable $${rest[0]}`, pos - 1)
          if ((!name && !digit) || /^__TORQUE_/i.test(name ?? ''))
            error('expected a variable name after $; quote literal dollars with single quotes')
          pos += env ? env[0].length : (name ?? digit!).length + (brace ? 1 : 0)
          if (brace && source[pos++] !== '}') error('unsupported ${...} expansion')
          result.push({ variable: name ?? `ARG${digit}` })
        }
      } else if (c === '`') error('uses backtick command substitution', pos - 1)
      else if (!quoted && c === '(')
        error(here() === ')' ? 'defines a function' : 'unsupported operator (', pos - 1)
      else if (c === '%' && ahead('ROOT%')) {
        pos += 5
        result.push({ root: true })
      } else add(c, quoted)
    }
    if (quote >= 0) error('unterminated double quote', quote)
    return result.length ? result : [{ text: '', quoted: true }]
  }

  function literal(word?: Piece[]) {
    let text = ''
    for (const piece of word ?? []) {
      if (!('text' in piece)) return undefined
      text += piece.text
    }
    return word && text
  }
  const bare = (word?: Piece[]) =>
    word?.length === 1 && 'text' in word[0] && !word[0].quoted ? word[0].text : undefined

  /** `{a,b}` and `{1..3}` are textual, so they expand here rather than in each shell. */
  function braces(word: Piece[], at: number): Piece[][] {
    const flat = word.map((piece) => ('text' in piece && !piece.quoted ? piece.text : '\0')).join('')
    for (let open = flat.indexOf('{'); open >= 0; open = flat.indexOf('{', open + 1)) {
      let depth = 0
      let close = open
      for (; close < flat.length; close++) {
        if (flat[close] === '{') depth++
        else if (flat[close] === '}' && !--depth) break
      }
      const inner = flat.slice(open + 1, close)
      // Nested groups and groups holding quotes or expansions need a real shell.
      if (close < flat.length && /[{\0]/.test(inner) && /,|\.\./.test(inner)) error('unsupported brace expansion', at)
    }
    for (let i = 0; i < word.length; i++) {
      const piece = word[i]
      if (!('text' in piece) || piece.quoted) continue
      for (const group of piece.text.matchAll(/\{([^{}]*)\}/g)) {
        const range = /^(-?\d+)\.\.(-?\d+)$/.exec(group[1])
        let items: string[]
        if (range) {
          const [from, to] = [Number(range[1]), Number(range[2])]
          if (Math.abs(to - from) > 1000) error('brace range too large', at)
          items = Array.from({ length: Math.abs(to - from) + 1 }, (_, n) => String(from + (to < from ? -n : n)))
        } else if (group[1].includes(',')) items = group[1].split(',')
        else continue
        const [before, after] = [piece.text.slice(0, group.index), piece.text.slice(group.index + group[0].length)]
        return items.flatMap((item) =>
          braces([...word.slice(0, i), { text: before + item + after, quoted: false }, ...word.slice(i + 1)], at)
        )
      }
    }
    return [word]
  }

  function wild(text: string, mode: Mode, at: number): Part[] {
    // One letter between percent signs is a date format (`date +%H%M`), not a variable.
    if (/%[a-zA-Z_][a-zA-Z_0-9]+%|%~[a-zA-Z0-9]|%%[a-zA-Z]/.test(text)) error('uses batch %VAR% expansion', at)
    if (mode === 'text') return [text]
    const parts: Part[] = []
    let from = 0
    for (const match of text.matchAll(wildcard)) {
      if (mode === 'strict') error('wildcards are not expanded here', at)
      if (/\[[:=.]/.test(match[0])) error('unsupported character class', at)
      if (match.index > from) parts.push(text.slice(from, match.index))
      parts.push({ glob: match[0] })
      from = match.index + match[0].length
    }
    if (from < text.length) parts.push(text.slice(from))
    return parts
  }

  /** Backslashes in a piece of a path, as separators. */
  function separated(piece: Piece | { sep: true }): (Piece | { sep: true })[] {
    if (!('text' in piece) || !piece.text.includes('\\')) return [piece]
    return piece.text
      .split(/\\+/)
      .flatMap((text, i) => [...(i ? [{ sep: true } as const] : []), ...(text ? [{ text, quoted: piece.quoted }] : [])])
  }

  function finish(word: Piece[], mode: Mode, at: number): Word {
    const pieces: (Piece | { sep: true })[] = [...word]
    const head = pieces[0]
    if ('text' in head && !head.quoted && (pieces.length === 1 ? /^~(?:$|[\\/])/ : /^~[\\/]/).test(head.text))
      pieces.splice(0, 1, { variable: 'HOME' }, { text: head.text.slice(1), quoted: false })
    // A whole unquoted word such as .\scripts\build or src\app\main.rs is a path
    // typed with Windows separators. Drive paths, UNC paths and escapes are not.
    // Doubled separators are the same path, escaped once more than needed.
    const tail = pieces.at(-1)!
    const home = pieces.length === 2 && pieces[0] !== head
    if ((pieces.length === 1 || home) && 'text' in tail && !tail.quoted && tail.text.includes('\\')) {
      const segments = tail.text.split(/\\+/)
      if (segments.at(-1) === '') segments.pop()
      if (
        !tail.text.includes(':') &&
        segments.every((segment, i) => (segment ? i === 0 || segment[0] !== '/' : home && i === 0))
      )
        pieces.splice(-1, 1, ...separated(tail))
    }
    // What follows %ROOT% in a word is a path, quoted or not.
    const rooted = pieces.findIndex((piece) => 'root' in piece)
    if (rooted >= 0) pieces.splice(rooted + 1, Infinity, ...pieces.slice(rooted + 1).flatMap(separated))
    const result: Word = []
    for (const piece of pieces) {
      const parts = 'text' in piece ? (piece.quoted ? [piece.text] : wild(piece.text, mode, at)) : [piece]
      for (const part of parts) {
        if (typeof part === 'string' && typeof result.at(-1) === 'string') result[result.length - 1] += part
        else if (part !== '') result.push(part)
      }
    }
    return result.length ? result : ['']
  }

  type Parsed = { command: Command; in?: Word; out?: Redirect }
  /** How many loops enclose the command being parsed, for `break` and `continue`. */
  let loops = 0
  const keyword = () => structure.exec(source.slice(pos, pos + 6))?.[0]

  /** The operands of `test`, `[ … ]` or one term of `[[ … ]]`. */
  function test(args: Piece[][], at: number): Pick<Command, 'op' | 'args' | 'flags' | 'key'> {
    const negated = bare(args[0]) === '!'
    if (negated) args = args.slice(1)
    const unary = args.length === 2 && /^-[efdsnz]$/.exec(bare(args[0]) ?? '')?.[0]
    const compare = args.length === 3 && /^(?:==?|!=|-eq|-ne|-lt|-le|-gt|-ge)$/.exec(bare(args[1]) ?? '')?.[0]
    if (!unary && !compare && args.length !== 1) error('unsupported test expression', at)
    const operands = unary ? args.slice(1) : compare ? [args[0], args[2]] : args
    return {
      op: 'test',
      flags: negated ? '!' : '',
      key: unary || (compare ? compare.replace('==', '=') : '-n'),
      args: operands.map((arg) => finish(arg, 'strict', at)),
    }
  }

  /** `[[ a && b || c ]]`, after its opening brackets. `&&` binds tighter than `||` here. */
  function double(depth: number, at: number): Command {
    const any: Command[][] = [[]]
    let term: Piece[][] = []
    const close = () => {
      if (!term.length) error('expected a test inside [[ ]]', at)
      any.at(-1)!.push(test(term, at))
      term = []
    }
    for (;;) {
      space()
      if (ahead(']]') && /^(?:[\s;&|)]|$)/.test(source[pos + 2] ?? '')) break
      if (ahead('&&') || ahead('||')) {
        close()
        if (here() === '|') any.push([])
        pos += 2
      } else if (!here() || /[\n;&|<>()]/.test(here())) error('unsupported [[ ]] expression', at)
      else term.push(raw(depth))
    }
    pos += 2
    close()
    return any.length === 1 && any[0].length === 1 ? any[0][0] : { op: 'cond', args: [], flags: '', key: '', any }
  }

  function block(until: RegExp, opener: string, condition = false): Statement[] {
    const body = list(until, condition)
    if (!body.length) error(`expected a command after ${opener}`)
    return body
  }
  function expect(word: string) {
    lines()
    if (keyword() !== word) error(`expected ${word}`)
    pos += word.length
  }

  /** `if`, `while`, `until` and `for`, from their first word to `fi` or `done`. */
  function structured(word: string, depth: number, start: number): Parsed {
    if (depth) error('unsupported compound command in a substitution', start)
    pos += word.length
    const made: Command = { op: word, args: [], flags: '', key: '' }
    const loop = () => {
      expect('do')
      loops++
      const body = block(/^done$/, 'do')
      loops--
      expect('done')
      return body
    }
    if (word === 'if') {
      made.arms = []
      for (;;) {
        const condition = block(/^then$/, made.arms.length ? 'elif' : 'if', true)
        expect('then')
        made.arms.push({ test: condition, body: block(/^(?:elif|else|fi)$/, 'then') })
        if (keyword() !== 'elif') break
        pos += 4
      }
      if (keyword() === 'else') {
        pos += 4
        made.body = block(/^fi$/, 'else')
      }
      expect('fi')
    } else if (word === 'while' || word === 'until') {
      made.op = 'while'
      if (word === 'until') made.flags = 'u'
      const condition = block(/^do$/, word, true)
      made.arms = [{ test: condition, body: loop() }]
    } else if (word === 'for') {
      space()
      const name = (key: string) => {
        if (reserved.test(key)) error('invalid or reserved variable name', start)
        return key
      }
      if (ahead('((')) {
        pos += 2
        // NAME = value, NAME += value, NAME++ and their relatives, all as NAME = value.
        const assign = (): [string, Expr] | undefined => {
          skip()
          const match = /^(\+\+|--)?([a-zA-Z_][a-zA-Z_0-9]*)\s*(\+\+|--|[-+*/%]?=(?!=))?/.exec(source.slice(pos, pos + 300))
          const op = match?.[1] ?? match?.[3]
          if (!match || !op) {
            if (here() === ';' || ahead('))')) return
            error('unsupported for (( )) header', start)
          }
          pos += match[0].length
          const variable = { v: name(match[2]) }
          if (op === '++' || op === '--') return [variable.v, { op: op[0], a: variable, b: { n: '1' } }]
          const value = expression()
          return [variable.v, op === '=' ? value : { op: op[0], a: variable, b: value }]
        }
        const semicolon = () => {
          skip()
          if (here() !== ';') error('unsupported for (( )) header', start)
          pos++
          skip()
        }
        const init = assign()
        semicolon()
        const bound = here() === ';' ? undefined : expression()
        semicolon()
        const step = assign()
        skip()
        if (!ahead('))')) error('unsupported for (( )) header', start)
        pos += 2
        made.op = 'count'
        made.count = { init, test: bound, step }
      } else {
        const key = identifier.exec(source.slice(pos, pos + 256))?.[0]
        if (!key) error('unsupported for loop', start)
        pos += key.length
        made.key = name(key)
        space()
        if (!/^in(?:[\s;]|$)/.test(source.slice(pos, pos + 3))) error('for needs a list: for NAME in WORDS', start)
        pos += 2
        const words: Piece[][] = []
        for (space(); here() && !/[\n;]/.test(here()); space()) {
          if (/[&)|<>]/.test(here())) error('unsupported for list', start)
          words.push(raw(depth))
        }
        made.args = words
          .flatMap((item) => braces(item, start))
          .map((item) => {
            // An unquoted $(command) alone gives one item per line of its output.
            const [only] = item
            return item.length === 1 && 'capture' in only
              ? [{ capture: only.capture, lines: true as const }]
              : finish(item, 'glob', start)
          })
      }
      space()
      if (here() === ';') pos++
      made.body = loop()
    } else error(`unexpected ${word}`, start)
    // Only the output of a whole compound command can be sent to a file.
    space()
    const redirect = /^(?:&>|\d*[<>])/.test(source.slice(pos, pos + 8)) && /^1?(>>?)(?![&|(>])/.exec(source.slice(pos, pos + 8))
    if (redirect === null) error('unsupported redirection of a compound command')
    if (!redirect) return { command: made }
    pos += redirect[0].length
    space()
    if (!here() || /[\n&)|;<>]/.test(here())) error('expected a file name after the redirection')
    return { command: made, out: { file: finish(raw(depth), 'text', start), append: redirect[1] === '>>' } }
  }

  function command(depth: number): Parsed {
    space()
    const start = pos
    // A declaration, so that TypeScript narrows after a call that never returns.
    function invalid(why: string): never {
      error(why, start)
    }
    const checkKey = (key: string, scoped = false) => {
      if (/^__TORQUE_/i.test(key) || (!scoped && reserved.test(key))) invalid('invalid or reserved variable name')
    }
    if (here() === '(') invalid(ahead('((') ? 'uses (( )) arithmetic' : 'uses a subshell')
    const opener = keyword()
    if (opener) return structured(opener, depth, start)
    const result: Parsed = { command: { op: 'exec', args: [], flags: '', key: '' } }
    const made = result.command

    // PowerShell spelling of an exported variable.
    const ps = /^\$env:([a-zA-Z_][a-zA-Z_0-9]*)[ \t]*=(?!=)[ \t]*/i.exec(source.slice(pos, pos + 300))
    if (ps) {
      pos += ps[0].length
      const value = /[\n&)|;<>]/.test(here()) || !here() ? [''] : finish(raw(depth), 'text', start)
      space()
      if (here() && !/[\n&;)|]/.test(here())) invalid('uses a PowerShell expression')
      if (depth) invalid('set NAME=value on its own line')
      checkKey(ps[1])
      return { command: { ...made, op: 'assign', env: [[ps[1], value]] } }
    }

    /** Syntax that belongs to one shell, named before anything after it can confuse the reason. */
    const foreign = (first?: string) => {
      if (first === undefined) return
      if (Object.hasOwn(keywords, first.toLowerCase())) invalid(keywords[first.toLowerCase()])
      // Lower case is Torque Script; IF EXIST and ForEach belong to batch and PowerShell.
      if (structure.test(first.toLowerCase())) invalid(`uses the ${first} keyword`)
      if (cmdlet.test(first)) invalid(`uses the PowerShell cmdlet ${first}`)
      if (/^[@:]./.test(first)) invalid('uses batch syntax')
    }
    let words: Piece[][] = []
    let redirected = false
    for (;;) {
      space()
      const at = pos
      const redirect = /^(?:&>>?|(\d*)(>>?|<{1,3})(&[\d-]?|\||\()?)/.exec(source.slice(pos, pos + 16))
      if (redirect) {
        const [text, fd, op, extra] = redirect
        if (op?.startsWith('<<')) error(`unsupported operator ${op}`)
        if (extra === '(') error('uses process substitution')
        pos += text.length
        const target = () => {
          space()
          if (!here() || /[\n&)|;<>]/.test(here())) error('expected a file name after the redirection')
          return finish(raw(depth), 'text', at)
        }
        const once = (taken: unknown) => {
          if (taken) error(`repeated redirection ${text}`, at)
        }
        if (text === '2>&1') {
          once(made.merge)
          made.merge = true
        } else if (extra) error(`unsupported operator ${text}`, at)
        else if (text.startsWith('&>') || ((fd === '' || fd === '1') && op[0] === '>')) {
          once(result.out)
          // Bash applies redirections in order: `2>&1 > file` leaves stderr on the old stdout.
          if (made.merge) error('unsupported redirection order', at)
          result.out = { file: target(), append: text.endsWith('>>') }
          if (text[0] === '&') made.merge = true
        } else if (fd === '2' && op[0] === '>') {
          once(made.err)
          made.err = { file: target(), append: op === '>>' }
        } else if ((fd === '' || fd === '0') && op === '<') {
          once(result.in)
          result.in = target()
        } else error(`unsupported redirection ${text}`, at)
        redirected = true
        continue
      }
      if (!here() || /[\n&)|;]/.test(here())) break
      words.push(raw(depth))
      if (words.length === 1) foreign(bare(words[0]))
      if (words.length === 1 && bare(words[0]) === '[[' && !redirected) return { command: double(depth, start) }
    }
    if (made.err && made.merge) invalid('unsupported redirection of stderr twice')
    if (!words.length) error('expected a command', start)

    const exporting = bare(words[0]) === 'export'
    if (exporting) words.shift()
    const pairs: [string, Word][] = []
    const assignments = () => {
      for (;;) {
        const head = words[0]?.[0]
        const match = head && 'text' in head && !head.quoted && assignment.exec(head.text)
        if (!match) return
        const value: Piece[] = [{ text: head.text.slice(match[0].length), quoted: false }, ...words[0].slice(1)]
        pairs.push([match[1], finish(value, 'text', start)])
        words.shift()
      }
    }
    assignments()
    if (/^[a-zA-Z_][a-zA-Z_0-9]*\+=/.test(bare(words[0]) ?? '')) invalid('uses +=')
    if (exporting) {
      // Every variable is already exported, so `export NAME` has nothing to do.
      if (!words.every((word) => identifier.exec(bare(word) ?? '')?.[0] === bare(word)))
        invalid('expected export NAME=value')
      words = []
    }
    if (bare(words[0]) === 'env' && words.length > 1) {
      words.shift()
      assignments()
      if (!words.length || /^-/.test(literal(words[0]) ?? '')) invalid('unsupported env arguments')
    }
    if (!words.length) {
      if (depth) invalid('set NAME=value on its own line')
      if (redirected) invalid('cannot redirect an assignment')
      for (const [key] of pairs) checkKey(key)
      return { command: { ...made, op: pairs.length ? 'assign' : 'noop', env: pairs } }
    }

    const first = bare(words[0])
    foreign(first)
    if (words[0].length === 1 && 'variable' in words[0][0] && /^[-+*/]?=$/.test(bare(words[1]) ?? ''))
      invalid('uses a PowerShell assignment')
    words = words.flatMap((word) => braces(word, start))

    let name = literal(words[0]) ?? ''
    let args = words.slice(1)
    let flags = ''
    /** Remove cmd.exe style switches; anything outside `allowed` is not ours to guess. */
    const switches = (allowed: string) => {
      let seen = ''
      args = args.filter((arg) => {
        const flag = /^\/([a-zA-Z?])$/.exec(bare(arg) ?? '')?.[1].toLowerCase()
        if (!flag) return true
        if (!allowed.includes(flag)) invalid(`unsupported ${name} flag /${flag}`)
        seen += flag
        return false
      })
      if (args.some((arg) => /^-/.test(literal(arg) ?? ''))) invalid(`unsupported ${name} flag`)
      return seen
    }
    if (first !== undefined) {
      const alias = first.toLowerCase()
      const rename = (to: string, allowed = '') => {
        name = alias
        const seen = switches(allowed)
        name = to
        return seen
      }
      if (alias === 'dir') rename('ls')
      else if (alias === 'type') {
        // Bash's `type git` describes a command; only file-looking arguments are cmd's `type`.
        if (!args.length || args.some((arg) => !/[.\\/]/.test(literal(arg) ?? '.')))
          invalid('uses the shell builtin type')
        rename('cat')
      } else if (alias === 'copy') rename('cp', 'y')
      else if (alias === 'move' || alias === 'ren') rename('mv', 'y')
      else if (alias === 'del' || alias === 'erase') flags = rename('rm', 'qf').replace('q', '')
      else if (alias === 'md') {
        rename('mkdir')
        flags = 'p'
      } else if (alias === 'rd' || first === 'rmdir') {
        const kept = args.filter((arg) => !/^-(?:r|R|rf|fr)$/.test(bare(arg) ?? ''))
        const recursive = kept.length < args.length
        args = kept
        if (rename('rmdir', 'sq').includes('s') || recursive) {
          name = 'rm'
          flags = 'r'
        }
      } else if (alias === 'cls' || first === 'clear') {
        if (args.length || pairs.length) invalid(`unsupported ${first} arguments`)
        return { ...result, command: { ...made, op: 'noop' } }
      } else if (alias === 'where') rename('which')
      else if (first === 'command' && args.length === 2 && bare(args[0]) === '-v') {
        args.shift()
        name = 'which'
      } else if (first === ':') name = 'true'
      else if (alias === 'set') {
        const head = args.length === 1 ? args[0][0] : undefined
        const match = head && 'text' in head ? assignment.exec(head.text) : null
        if (!head || !('text' in head) || !match) invalid('uses the shell builtin set')
        if (depth) invalid('set NAME=value on its own line')
        if (redirected || pairs.length) invalid('cannot redirect an assignment')
        checkKey(match[1])
        const value: Piece[] = [{ ...head, text: head.text.slice(match[0].length) }, ...args[0].slice(1)]
        return { command: { ...made, op: 'assign', env: [[match[1], finish(value, 'text', start)]] } }
      } else if (first === '[') {
        if (bare(args.at(-1)) !== ']') invalid('expected ] to close [')
        args.pop()
        name = 'test'
      } else if (first === 'break' || first === 'continue') {
        if (args.length || pairs.length || redirected) invalid(`unsupported ${first} arguments`)
        if (!loops || depth) invalid(`${first} outside a loop`)
        return { command: { ...made, op: first } }
      } else if (native.test(alias)) invalid(`uses the shell builtin ${first}`)
      if (first === 'cd' && bare(args[0])?.toLowerCase() === '/d') args.shift()
    }

    const spec = Object.hasOwn(builtins, name) && literal(words[0]) !== undefined ? builtins[name] : undefined
    if (!spec) {
      if (!name && literal(words[0]) === '') invalid('empty program name')
      for (const [key] of pairs) checkKey(key, true)
      made.args = [finish(words[0], 'strict', start), ...args.map((arg) => finish(arg, 'glob', start))]
      if (pairs.length) made.env = pairs
      return result
    }
    if (pairs.length) invalid(`cannot set variables for the built-in ${name}`)
    if (depth && name === 'cd') invalid('cd cannot change the working directory in a substitution')
    made.op = name

    if (spec.flags !== undefined) {
      let open = true
      while (open && args.length) {
        const flag = literal(args[0]) ?? ''
        if (flag === '--') open = false
        else if (!/^-[a-zA-Z0-9]+$/.test(flag)) break
        else if ([...flag.slice(1)].some((letter) => !spec.flags!.includes(letter)))
          invalid(`unsupported ${name} flag ${flag}`)
        else flags += flag.slice(1)
        args.shift()
      }
      // GNU tools accept `rm dist -rf`; passing that through as a path would be wrong.
      const late = open && args.find((arg) => /^-/.test(literal(arg) ?? ''))
      if (late) invalid(`unsupported ${name} flag ${literal(late)}`)
      const letters = flags.toLowerCase()
      made.flags = ['p', 'r', 'f', 'a'].filter((f) => letters.includes(f) && (f !== 'f' || name === 'rm')).join('')
    } else if (name === 'echo') {
      const flag = bare(args[0]) ?? ''
      if (flag === '-n') {
        made.flags = 'n'
        args.shift()
      } else if (/^-[neE]+$/.test(flag)) invalid(`unsupported echo flag ${flag}`)
    } else if (name === 'test') {
      Object.assign(made, test(args, start))
      return result
    }

    if (args.length < spec.min || args.length > spec.max)
      invalid(`${name} expects ${spec.min === spec.max ? spec.min : `${spec.min} or more`} argument(s)`)
    if (name === 'exit' || name === 'unset') {
      if (depth) invalid(`cannot use ${name} in command substitution`)
      if (redirected) invalid(`cannot redirect ${name}`)
      made.key = args.length ? (literal(args[0]) ?? '') : '0'
      if (name === 'unset') {
        if (identifier.exec(made.key)?.[0] !== made.key) invalid('invalid or reserved variable name')
        checkKey(made.key)
      } else if (!/^(0|[1-9]\d{0,2})$/.test(made.key) || Number(made.key) > 255)
        invalid('exit expects an integer from 0 to 255')
    }
    if (name === 'sleep' && !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(literal(args[0]) ?? '0')) invalid('sleep expects seconds')
    if (name === 'cd' && !args.length) args.push([{ variable: 'HOME' }])
    const mode: Mode = spec.glob ? 'glob' : name === 'write' || name === 'append' ? 'text' : 'strict'
    made.args = args.map((arg) => finish(arg, mode, start))
    return result
  }

  function pipeline(depth: number): Pipeline {
    space()
    const start = pos
    let not = false
    while (here() === '!' && /^(?:\s|$)/.test(source[pos + 1] ?? '')) {
      if (depth) error('unsupported ! in a substitution')
      not = !not
      pos++
      space()
    }
    const parsed = [command(depth)]
    while (here() === '|' && source[pos + 1] !== '|') {
      pos++
      if (here() === '&') error('unsupported operator |&', pos - 1)
      lines()
      parsed.push(command(depth))
    }
    const result: Pipeline = { stages: [], in: parsed[0].in, out: parsed.at(-1)!.out }
    if (not) result.not = true
    parsed.forEach(({ command: stage, in: input, out }, i) => {
      if (input && i) error('unsupported input redirection inside a pipeline', start)
      if (out && i < parsed.length - 1) error('unsupported output redirection inside a pipeline', start)
      // `cat` with nothing to read but the pipe copies it through unchanged.
      if (i && stage.op === 'cat' && !stage.args.length) return
      if (i && stage.op !== 'exec') error(`cannot pipe into ${stage.op}`, start)
      result.stages.push(stage)
    })
    const [first] = result.stages
    const text = first.op === 'exec' || textual.has(first.op)
    if ((result.stages.length > 1 || depth) && !text) error(`cannot read the output of ${first.op}`, start)
    if (result.in && first.op === 'cat' && !first.args.length) {
      first.args = [result.in]
      result.in = undefined
    }
    if (result.in && first.op !== 'exec') error(`${first.op} does not read input`, start)
    return result
  }

  /** `a && b` without `||`: a failure anywhere ends the script, exactly like
   * separate lines. A question is not a failure, though: `[ -f x ] && command`
   * and `! command && other` only guard what follows them, as `if` would. */
  function sequence([first, ...rest]: Pipeline[]): Statement[] {
    if (!first) return []
    const asks = first.not || (first.stages.length === 1 && /^(?:test|cond|which)$/.test(first.stages[0].op))
    if (!asks || !rest.length) return [{ first, rest: [] }, ...sequence(rest)]
    const guard: Command = {
      op: 'if',
      args: [],
      flags: '',
      key: '',
      arms: [{ test: [{ first, rest: [] }], body: sequence(rest) }],
    }
    return [{ first: { stages: [guard] }, rest: [] }]
  }

  /** Statements up to the end of the script or a closing word such as `fi`.
   * In a `condition` the status of `a && b` matters, so it stays one statement. */
  function list(until?: RegExp, condition = false): Statement[] {
    const statements: Statement[] = []
    lines()
    while (here() && here() !== ')') {
      const word = keyword()
      if (word && until?.test(word)) break
      const first = pipeline(0)
      const rest: Statement['rest'] = []
      for (;;) {
        space()
        const op = ahead('&&') ? '&&' : ahead('||') ? '||' : ''
        if (!op) break
        pos += 2
        lines()
        if (!here()) error(`expected a command after ${op}`)
        rest.push({ or: op === '||', pipeline: pipeline(0) })
      }
      if (condition || rest.some((link) => link.or)) statements.push({ first, rest })
      else statements.push(...sequence([first, ...rest.map((link) => link.pipeline)]))
      if (here() === ';') {
        if (source[pos + 1] === ';') error('unsupported operator ;;')
        pos++
      } else if (here() === '&') error('runs a background job with &')
      else if (here() && here() !== '\n' && here() !== ')') error('expected && or a newline')
      lines()
    }
    return statements
  }

  const statements = list()
  if (here()) error('unexpected )')
  if (!statements.length) error('empty script')
  return statements
}

/** Resolve typed-as-`\` separators and merge the literal text around them. */
export function flatten(word: Word, separator: string): Word {
  const result: Word = []
  for (const part of word) {
    const value = typeof part === 'object' && 'sep' in part ? separator : part
    if (typeof value === 'string' && typeof result.at(-1) === 'string') result[result.length - 1] += value
    else result.push(value)
  }
  return result
}
