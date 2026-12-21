import { extname } from 'node:path'
import { family, languageOf } from '../agent/runtime/languages.ts'
import type { Member, MemberQuery } from './types.ts'

function language(path: string) {
  const known = languageOf(path)
  return known ? family(known) : extname(path).toLowerCase()
}
type Token = { value: string; name: boolean; end: number; line: number; indent: number; close: number }
type Add = (label: string, kind: Member['kind'], detail?: string) => void

// Retain literal boundaries (so tokens either side never join), not their contents.
function scan(text: string, lang: string) {
  const tokens: Token[] = [], stack: number[] = []
  const hash = ['python', 'ruby', 'shellscript', 'php', 'elixir'].includes(lang)
  const js = lang === 'typescript'
  const part = /([$_\p{ID_Start}][$_\p{ID_Continue}]*)|\d[\w]*|\s+|\?\.|\.{2,3}|::|->|:=|[^]/uy
  let line = 0, indent = 0
  for (let i = 0; i < text.length;) {
    part.lastIndex = i
    const match = part.exec(text)!
    let value = match[0], end = part.lastIndex
    const space = /^\s/.test(value)
    const lineComment = (hash && value === '#') || (lang === 'lua' ? text.startsWith('--', i)
      : (!hash || lang === 'php') && text.startsWith('//', i))
    if (lineComment) {
      const newline = text.indexOf('\n', end)
      i = newline < 0 ? text.length : newline
      continue
    }
    const block = (!hash || lang === 'php') && text.startsWith('/*', i)
    if (block) {
      const stop = text.indexOf('*/', i + 2)
      end = stop < 0 ? text.length : stop + 2
    } else if (value === '"' || value === '`' || (value === "'" && !(lang === 'rust' && /\w/.test(text[end] ?? '') && text[end + 1] !== "'"))
      || (js && value === '/' && ['', '=', '(', '[', ',', ':', 'return', '!'].includes(tokens.at(-1)?.value ?? ''))) {
      const quote = (lang === 'python' || lang === 'java' || lang === 'csharp') && text.startsWith(value.repeat(3), i) ? value.repeat(3) : value
      const multiline = quote.length > 1 || quote === '`' || lang === 'rust'
      end = i + quote.length
      while (end < text.length && (multiline || text[end] !== '\n')) {
        if (text.startsWith(quote, end)) { end += quote.length; break }
        end += text[end] === '\\' ? 2 : 1
      }
      value = ''
    }
    if (!space && !block) {
      if (value === '(' || value === '[' || value === '{') stack.push(tokens.length)
      else if (value === ')' || value === ']' || value === '}') {
        const open = stack.pop()
        if (open !== undefined) tokens[open].close = tokens.length
      }
      tokens.push({ value: value === '?.' ? '.' : value, name: !!match[1], end, line, indent, close: 0 })
    }
    for (; i < end; i++) {
      if (text[i] === '\n') { line = i + 1; indent = 0 }
      else if (i === line + indent && (text[i] === ' ' || text[i] === '\t')) indent++
    }
  }
  return tokens
}

// Compare the entire dotted path, not just the last identifier of another object.
function receiver(t: Token[], dot: number) {
  let i = dot - 1
  while (t[i]?.name && t[i - 1]?.value === '.' && t[i - 1].line === t[i].line) {
    if (dot - i > 32) return -1
    i -= 2
  }
  return t[i]?.name && !['::', '->'].includes(t[i - 1]?.value) ? i : -1
}

function declaredType(t: Token[], before: number, name: string, lang: string) {
  for (let i = before - 1; i >= 0; i--) {
    if (t[i].value !== name || t[i - 1]?.value === '.') continue
    let j = i + 1
    if (t[j]?.value === ':') {
      j++
      while (['&', 'mut', '*'].includes(t[j]?.value)) j++
      if (t[j]?.name) return t[j].value
    }
    if (['=', ':='].includes(t[j]?.value)) {
      j++
      if (['new', '&'].includes(t[j]?.value)) j++
      if (t[j]?.name && ['(', '{', '::'].includes(t[j + 1]?.value)) return t[j].value
    }
    if (lang === 'go') {
      j = i + 1 + Number(t[i + 1]?.value === '*')
      if (t[j]?.name && t[j].line === t[i].line) return t[j].value
    }
    if (t[i - 1]?.name && t[i - 1].line === t[i].line && !['return', 'let', 'var', 'const', 'mut'].includes(t[i - 1].value)) return t[i - 1].value
  }
}

// A self/this observation belongs to its enclosing type, not every class
// in the buffer. Use indentation for Python and paired braces elsewhere.
function enclosingClass(t: Token[], dot: number, lang: string) {
  let indent = t[dot].indent
  for (let i = dot - 1; i >= 0; i--) {
    if (lang === 'python') {
      if (t[i].line === t[i - 1]?.line || t[i].indent >= indent) continue
      indent = t[i].indent
      if (t[i].value === 'class') {
        let end = dot + 1
        while (end < t.length && t[end].indent > indent) end++
        return { start: i, end }
      }
    } else if (t[i].value === '{' && (!t[i].close || t[i].close > dot)) {
      for (let j = i - 1; j >= 0 && j > i - 48 && ![';', '{', '}'].includes(t[j].value); j--) {
        if (['class', 'struct', 'impl'].includes(t[j].value)) return { start: j, end: t[i].close || t.length }
      }
    }
  }
}

function pythonClass(t: Token[], start: number, queryDot: number, add: Add) {
  const owner = t[start + 1].value
  let depth: number | undefined
  for (let i = start + 2; i < t.length; i++) {
    const token = t[i]
    if (token.line === t[start].line) continue
    if (token.indent <= t[start].indent) return i - 1
    depth ??= token.indent
    if (token.indent === depth && token.value === 'def' && t[i + 1]?.name) {
      add(t[i + 1].value, t[i - 1].value === 'property' ? 'property' : 'method', owner)
    } else if (token.indent === depth && token.line !== t[i - 1].line && token.name && ['=', ':'].includes(t[i + 1]?.value)) {
      add(token.value, 'field', owner)
    } else if (token.value === 'self' && t[i + 1]?.value === '.' && i + 1 !== queryDot && t[i + 2]?.name && t[i + 2].line === token.line && t[i - 1].value !== '.') {
      add(t[i + 2].value, t[i + 3]?.value === '(' ? 'method' : 'field', owner)
    }
  }
  return t.length
}

// Inspect only the outer declaration level. Skip parameter lists, initializers
// and bodies rather than collecting local names as fields.
function braceClass(t: Token[], start: number, lang: string, owner: string, add: Add) {
  let open = start + 2
  while (open < t.length && open < start + 48 && !['{', ';'].includes(t[open].value)) open++
  if (t[open]?.value !== '{') return start
  const end = t[open].close || t.length
  let first = open + 1, initialized = false
  for (let i = first; i < end; i++) {
    const token = t[i], next = t[i + 1]?.value
    if (lang === 'go' && token.line !== t[i - 1].line) first = i
    if (token.value === '=') initialized = true
    if (token.name && !initialized && token.value !== owner && t[i - 1].value !== '.') {
      if (lang === 'go') {
        if ((i === first || t[i - 1].value === ',') && t[i + 1]?.line === token.line && ![';', '}'].includes(next)) add(token.value, 'field', owner)
      } else if (lang === 'rust') {
        if (t[i - 1].value === 'fn' && next === '(') {
          for (let j = i + 2; j < t[i + 1].close && t[j].value !== ','; j++) {
            if (t[j].value === 'self') { add(token.value, 'method', owner); break }
          }
        } else if (next === ':') add(token.value, 'field', owner)
      } else if (next === '(') add(token.value, 'method', owner)
      else if (next === '{' && lang === 'csharp') add(token.value, 'property', owner)
      else if ([';', '=', ',', ':'].includes(next) && (i > first || lang === 'typescript')) add(token.value, 'field', owner)
    }
    if (token.close) i = token.close
    if (token.value === ';' || token.value === '{') { first = i + 1; initialized = false }
  }
  return end
}

export function sourceMembers(query: MemberQuery): Member[] {
  const lang = language(query.path)
  if (!lang || query.text[query.offset - 1] !== '.' || query.text[query.offset] === '.') return []
  const current = scan(query.text, lang)
  const dot = current.findIndex(token => token.end === query.offset && token.value === '.')
  const start = receiver(current, dot)
  if (start < 0) return []
  const root = current[start].value, simple = dot === start + 1
  const local = root === 'self' || root === 'this'
  const scope = local ? enclosingClass(current, dot, lang) : undefined
  const owner = !simple ? undefined : scope ? current[scope.start + 1].value : declaredType(current, start, root, lang)
  const found = new Map<string, Member>()
  const add: Add = (label, kind, detail) => {
    const old = found.get(label)
    if (found.size >= 2048) return
    if (!old || (old.kind !== 'method' && (kind === 'method' || old.kind === 'property' && detail))) {
      found.set(label, { label, kind, detail })
    }
  }
  function collect(t: Token[], queryDot: number) {
    const end = scope?.end ?? t.length
    for (let i = scope?.start ?? 0; i < end && found.size < 2048; i++) {
      const token = t[i]
      if (token.value === '.' && i !== queryDot && t[i + 1]?.name && t[i + 1].line === token.line) {
        const from = receiver(t, i)
        if (from < 0 || i - from !== dot - start) continue
        let j = from
        while (j < i && t[j].value === current[start + j - from].value) j++
        if (j === i) add(t[i + 1].value, t[i + 2]?.value === '(' ? 'method' : 'property')
      }
    }
    if (!owner) return
    for (let i = 0; i < t.length && found.size < 2048; i++) {
      const token = t[i]
      if (lang === 'go' && token.value === 'func' && t[i + 1]?.value === '(') {
        const close = t[i + 1].close
        if (t[close - 1]?.value === owner && t[close + 1]?.name) add(t[close + 1].value, 'method', owner)
      }
      if (t[i + 1]?.value !== owner || !['class', 'struct', 'impl', 'interface', 'type'].includes(token.value)) continue
      i = lang === 'python' ? pythonClass(t, i, queryDot, add) : braceClass(t, i, lang, owner, add)
    }
  }
  collect(current, dot)
  if (!local) for (const other of query.others) {
    if (found.size >= 2048) break
    if (other.path !== query.path && language(other.path) === lang) collect(scan(other.text, lang), -1)
  }
  return [...found.values()]
}
