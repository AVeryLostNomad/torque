import type { VaultVersion } from '../types.ts'

// Keep literal tokens: interpolating, unescaping or evaluating a value here could
// copy secrets from this machine into a shared variable or change how it loads.
export type Row = {
  key: string
  occurrence: number
  position: number
  notes: string
  prefix: string
  value: string
  suffix: string
  eol: string
}
export type Document = {
  rows: Row[]
  groups: Map<string, Row[]>
  bom: string
  tail: string
  eol: string
}

export const keyName = /^[\w.-]+$/

export function privateNames(list: string[]): Set<string> {
  if (!Array.isArray(list) || list.some((key) => typeof key !== 'string' || !keyName.test(key))) {
    throw new Error('Invalid private .env key.')
  }
  return new Set(list)
}

function quotedEnd(text: string, start: number): number {
  const delimiter = text[start]
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === delimiter) return i + 1
  }
  throw new Error('Unterminated quoted .env value.')
}

export function parse(text: string): Document {
  if (typeof text !== 'string' || text.includes('\0')) throw new Error('Expected a text .env file.')
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const groups = new Map<string, Row[]>()
  const rows: Row[] = []
  const trivia = /[^\S\r\n]*(?:#[^\r\n]*)?(?:\r\n?|\n|$)/y
  const assignment = /[^\S\r\n]*(?:export[^\S\r\n]+)?([\w.-]+)[^\S\r\n]*(?:=|:(?=[^\S\r\n]))[^\S\r\n]*/y
  const end = /[^\S\r\n]*(?:#[^\r\n]*)?(\r\n?|\n|$)/y
  const unquoted = /[^#\r\n]*/y
  let start = bom.length,
    cursor = start,
    eol = ''
  while (cursor < text.length) {
    trivia.lastIndex = cursor
    if (trivia.test(text)) {
      cursor = trivia.lastIndex
      continue
    }
    assignment.lastIndex = cursor
    const match = assignment.exec(text)
    // Reject unknown syntax rather than treating a potential credential as trivia.
    if (!match) throw new Error('Invalid .env assignment; expected KEY=value or a # comment.')
    const key = match[1],
      valueStart = assignment.lastIndex
    let value: string
    if (text[valueStart] === '"' || text[valueStart] === "'" || text[valueStart] === '`') {
      value = text.slice(valueStart, quotedEnd(text, valueStart))
    } else {
      unquoted.lastIndex = valueStart
      value = unquoted.exec(text)![0].trimEnd()
    }
    const valueEnd = valueStart + value.length
    end.lastIndex = valueEnd
    const ending = end.exec(text)
    if (!ending) throw new Error('Unexpected text after a quoted .env value.')
    const group = groups.get(key) ?? []
    const row = {
      key,
      occurrence: group.length,
      position: rows.length,
      notes: text.slice(start, cursor),
      prefix: text.slice(cursor, valueStart),
      value,
      suffix: text.slice(valueEnd, end.lastIndex - ending[1].length),
      eol: ending[1],
    }
    if (!group.length) groups.set(key, group)
    group.push(row)
    rows.push(row)
    eol ||= row.eol
    start = cursor = end.lastIndex
  }
  return { rows, groups, bom, tail: text.slice(start), eol }
}

export function keys(content: string): string[] {
  return [...parse(content).groups.keys()]
}

export function literal(row: Row): string {
  return row.notes + row.prefix + row.value + row.suffix
}

export function version(content: string, privateKeys: string[], author: string, previous?: VaultVersion): VaultVersion {
  const excluded = privateNames(privateKeys)
  const doc = parse(content)
  if (excluded.size) {
    let safe = doc.bom
    for (const row of doc.rows) {
      // Remove the entire assignment, including inline notes and every duplicate.
      safe += (excluded.has(row.key) ? row.notes + row.key + '=' : literal(row)) + row.eol
    }
    content = safe + doc.tail
  }
  return {
    id: crypto.randomUUID(),
    author,
    at: Date.now(),
    content,
    privateKeys: [...excluded],
    changed: differences(previous, doc, excluded).map((change) => change.key),
  }
}

function historyValue(rows: Row[] | undefined, hidden: boolean) {
  if (hidden) return '[private]'
  if (!rows || rows.length === 1) return rows?.[0].value
  return rows.map((row) => row.value).join('\n')
}

function differences(a: VaultVersion | undefined, to: Document, hidden: Set<string>) {
  const from = a && parse(a.content)
  const wasHidden = privateNames(a?.privateKeys ?? [])
  const names = new Set([...to.groups.keys(), ...hidden, ...(from?.groups.keys() ?? []), ...wasHidden])
  const changes = []
  for (const key of names) {
    const before = historyValue(from?.groups.get(key), wasHidden.has(key))
    const after = historyValue(to.groups.get(key), hidden.has(key))
    if (before !== after || wasHidden.has(key) !== hidden.has(key)) changes.push({ key, before, after })
  }
  return changes
}

export function compare(
  a: VaultVersion | undefined,
  b: VaultVersion
): { key: string; before?: string; after?: string }[] {
  return differences(a, parse(b.content), privateNames(b.privateKeys))
}
