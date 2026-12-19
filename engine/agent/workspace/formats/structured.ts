import type { Workspace } from '../safe.ts'
import { columns, indices, options, page, privateField } from './selection.ts'

function parse(text: string) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
  } catch (e) {
    if (e instanceof SyntaxError) throw new Error('Invalid JSON data.')
    throw e
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function notebook(ws: Workspace, text: string, selector: string) {
  const notebook = parse(text)
  if (!record(notebook) || !Array.isArray(notebook.cells)) throw new Error('Invalid Jupyter notebook.')
  const result = [`Notebook · ${notebook.cells.length} cells · source only`]
  let size = 0
  for (const n of indices(selector, notebook.cells.length)) {
    if (size >= 64_000 || result.length > 200) {
      result.push(`[truncated before cell ${n}; select :N-M]`)
      break
    }
    const cell = notebook.cells[n - 1]
    if (!record(cell) || typeof cell.cell_type !== 'string') throw new Error('Invalid notebook cell.')
    const source = cell.source
    const content = Array.isArray(source) && source.every((line) => typeof line === 'string') ? source.join('') : source
    if (typeof content !== 'string') throw new Error('Invalid notebook cell source.')
    ws.checkContent(content)
    size += content.length
    result.push(`Cell ${n} [${cell.cell_type}]\n${content}`)
  }
  return result.join('\n')
}

// A small data-only jq-style path grammar. No expressions, calls, evaluation,
// prototype lookup or recursive descent. [] streams values in document order.
type Step = string | number | null
function pathSteps(filter: string) {
  if (filter === '.') return []
  const pattern = /\.([A-Za-z_][\w-]*)|\.?\[(\d*|"(?:[^"\\]|\\.)*")\]/y
  const steps: Step[] = []
  for (let i = 0; i < filter.length;) {
    pattern.lastIndex = i
    const part = pattern.exec(filter)
    if (!part || steps.length >= 32) throw new Error('Use a JSON path like .items[0].name or .items[].name.')
    const step = part[1] ?? (part[2] === '' ? null : part[2][0] === '"' ? JSON.parse(part[2]) : Number(part[2]))
    if (typeof step === 'string' && privateField(step)) throw new Error('Cannot select a private field.')
    steps.push(step)
    i = pattern.lastIndex
  }
  return steps
}

function* project(value: unknown, steps: Step[], index = 0): Generator<unknown> {
  if (index === steps.length) {
    if (Array.isArray(value) && steps.at(-1) !== null) yield* value
    else yield value
    return
  }
  const key = steps[index]
  if (key === null) {
    if (Array.isArray(value)) {
      for (const item of value) yield* project(item, steps, index + 1)
    } else if (record(value)) {
      for (const name in value) {
        if (Object.hasOwn(value, name) && !privateField(name)) yield* project(value[name], steps, index + 1)
      }
    }
  } else if (typeof key === 'number' && Array.isArray(value) && key < value.length) {
    yield* project(value[key], steps, index + 1)
  } else if (typeof key === 'string' && record(value) && Object.hasOwn(value, key)) {
    yield* project(value[key], steps, index + 1)
  }
}

function* documents(text: string, lines: boolean, selector: string) {
  if (!lines) {
    if (selector) throw new Error('Use JSON options without a line range.')
    yield parse(text)
    return
  }
  const records = text.trimEnd().split('\n')
  let scanned = 0
  for (const n of indices(selector, records.length)) {
    const line = records[n - 1]
    scanned += line.length + 1
    if (scanned > 16 * 1024 * 1024) throw new Error('Narrow overlapping JSONL ranges.')
    if (line.trim()) yield parse(line)
  }
}

export function json(ws: Workspace, text: string, lines: boolean, selector: string, params: URLSearchParams) {
  options(params, 'q', 'offset', 'limit', 'raw', 'compact')
  const { offset, limit } = page(params)
  const steps = pathSteps(params.get('q') ?? '.')
  const output: string[] = []
  let seen = 0, size = 0
  for (const root of documents(text, lines, selector)) {
    for (const value of project(root, steps)) {
      if (seen++ < offset) continue
      if (output.length >= limit || size >= 23_000) {
        output.push(`[more results: offset=${offset + output.length}]`)
        return output.join('\n')
      }
      // Avoid pretty-print amplification for large/deep values. Check after
      // decoding too, so JSON escapes cannot conceal a credential.
      const encoded = JSON.stringify(value, (key, item) => privateField(key) ? '[private]' : item)
      ws.checkContent(encoded)
      const result = params.get('raw') === 'true' && typeof value === 'string' ? value
        : params.get('compact') === 'true' || encoded.length > 4096 ? encoded : JSON.stringify(JSON.parse(encoded), null, 2)
      output.push(result)
      size += result.length
    }
  }
  return output.length ? output.join('\n') : '(no matches)'
}

function* records(text: string, delimiter: string) {
  // Match one field at the cursor, including doubled quotes and embedded
  // newlines. Never resynchronize inside a malformed quoted field.
  const pattern = new RegExp(`(?:"((?:[^"]|"")*)"|([^"${delimiter}\\r\\n]*))(${delimiter}|\\r\\n?|\\n|$)`, 'y')
  let row: string[] = []
  if (text.startsWith('\uFEFF')) pattern.lastIndex++
  while (pattern.lastIndex < text.length) {
    const match = pattern.exec(text)
    if (!match || row.length >= 1024) throw new Error('Malformed or excessively wide CSV record.')
    row.push(match[1] === undefined ? match[2] : match[1].replaceAll('""', '"'))
    if (match[3] !== delimiter) {
      yield row
      row = []
    }
  }
  if (row.length) yield [...row, '']
}

export function csv(ws: Workspace, text: string, delimiter: string, params: URLSearchParams, asText: boolean) {
  const rows = records(text, delimiter)
  const header = rows.next().value
  if (asText) {
    if (header && header.some(privateField)) throw new Error('Table has private columns. Use ?columns= to read public fields.')
    return
  }
  options(params, 'columns', 'offset', 'limit')
  const { offset, limit } = page(params)
  if (!header) return '(empty table)'
  if (new Set(header).size !== header.length) throw new Error('Duplicate CSV headers. Use :raw to inspect as text.')
  const fields = columns(params, header)
  const positions = fields.map((key) => header.indexOf(key))
  const result = [`Columns: ${fields.join(', ')} · offset ${offset}`]
  let seen = 0, size = 0
  for (const row of rows) {
    if (seen++ < offset) continue
    if (result.length > limit || size >= 23_000) {
      result.push(`[more rows: offset=${seen - 1}]`)
      break
    }
    const line = JSON.stringify(Object.fromEntries(fields.map((key, i) => [key, row[positions[i]] ?? null])))
    ws.checkContent(line)
    result.push(line)
    size += line.length
  }
  return result.join('\n')
}
