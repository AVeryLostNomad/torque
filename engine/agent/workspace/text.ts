import { z } from 'zod'
import { statIfPresent } from '../../git/files.ts'
import { checkRevision, pathInput, revision, type Workspace } from './safe.ts'
import { readSource } from './formats.ts'
import { indices } from './formats/selection.ts'

// The line number disambiguates repeated lines. Binding to the whole revision
// also catches stale edits inside a range whose two boundary lines still match.
function anchor(id: string, line: number) {
  return `${line}#${revision(`${id}:${line}`).slice(0, 12)}`
}

function linesOf(text: string) {
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

function selected(text: string, selector: string) {
  const raw = selector.split(':').includes('raw')
  const selection = selector.replace(/:raw\b/g, '').slice(1)
  const lines = linesOf(text)
  const id = raw ? '' : revision(text)
  const out = raw ? [] : [`revision ${id} · ${lines.length} lines`]
  let size = 0
  for (const i of indices(selection, lines.length)) {
    const line = lines[i - 1]
    const value = raw ? line : `${anchor(id, i)}|${line}`
    if (out.length >= 1000 || size + value.length > 23_000) {
      if (!size) out.push(value.slice(0, 23_000), '[line truncated]')
      out.push(`[truncated at line ${i} of ${lines.length}]`)
      return out.join('\n')
    }
    size += value.length + 1
    out.push(value)
  }
  return out.join('\n')
}

export function lineEndings(input: string, source: string) {
  const eol = source.match(/\r?\n/)?.[0]
  return eol ? input.replace(/\r?\n/g, eol) : input
}

const tag = z.string().regex(/^[1-9]\d*#[0-9a-f]{12}$/)
const edit = z.union([
  z.strictObject({ oldText: z.string().min(1), newText: z.string() }),
  z.strictObject({
    start: tag,
    end: tag.optional(),
    op: z.enum(['replace', 'before', 'after', 'delete']).optional(),
    text: z.string().optional(),
  }),
])

export type Replacement = { start: number; end: number; text: string }

export function replace(text: string, changes: Replacement[]) {
  let result = ''
  let cursor = 0
  changes.sort((a, b) => a.start - b.start || a.end - b.end)
  for (const change of changes) {
    if (change.start < cursor || change.start > change.end || change.end > text.length)
      throw new Error('Invalid or overlapping edits. Apply disjoint ranges against the original file.')
    result += text.slice(cursor, change.start) + change.text
    cursor = change.end
  }
  return result + text.slice(cursor)
}

function apply(source: string, edits: z.infer<typeof edit>[]) {
  const id = revision(source)
  const eol = source.match(/\r?\n/)?.[0] ?? '\n'
  const starts = [source.startsWith('\uFEFF') ? 1 : 0]
  function line(value: string) {
    const n = Number(value.split('#')[0])
    if (anchor(id, n) !== value) throw new Error(`Stale anchor ${value}. Read the file again.`)
    while (starts.length < n) {
      const nl = source.indexOf('\n', starts.at(-1)!)
      if (nl < 0 || nl + 1 === source.length) throw new Error('Anchor is outside the file.')
      starts.push(nl + 1)
    }
    return starts[n - 1]
  }
  return replace(
    source,
    edits.map((change) => {
      if ('oldText' in change) {
        const old = lineEndings(change.oldText, source)
        const start = source.indexOf(old)
        if (start < 0) throw new Error('Exact text not found. Read the file again.')
        if (source.indexOf(old, start + 1) >= 0)
          throw new Error('Ambiguous exact text. Include more context or use anchors.')
        return { start, end: start + old.length, text: lineEndings(change.newText, source) }
      }
      const { op = 'replace', text } = change
      const start = line(change.start)
      const last = change.end ? line(change.end) : start
      if (last < start || (change.end && (op === 'before' || op === 'after'))) throw new Error('Invalid anchor range.')
      const nl = source.indexOf('\n', last)
      const end = nl < 0 ? source.length : nl + 1
      if (op === 'delete') {
        if (text !== undefined) throw new Error('Omit text for a deletion.')
        return { start, end, text: '' }
      }
      if (text === undefined) throw new Error('Provide text for the line edit.')
      const body = lineEndings(text, source)
      const block = body.endsWith('\n') ? body : body + eol
      if (op === 'before') return { start, end: start, text: block }
      if (op === 'after') return { start: end, end, text: nl < 0 ? eol + body : block }
      return { start, end, text: nl < 0 ? body : block }
    })
  )
}

const ifMatch = z
  .string()
  .regex(/^[0-9a-f]{16}$/)
  .optional()

export function textTools(
  ws: Workspace,
  resolveSkill: (path: string) => string,
  guidance: (path: string) => Promise<string>
) {
  return [
    ws.tool(
      'read',
      'Read checkout files, directories, PNG/JPEG/GIF/WebP or skill://name[/file]. Append :N, :N-M, :N-, :N+count, :-count or comma ranges (lines, PDF pages or notebook cells). :raw omits anchors or shows original CSV/notebook text. ZIP/TAR/TGZ: append :member/path then optional selectors. SQLite .db/.sqlite[3] (approval): list tables or append :table[:primary-key], never SQL. CSV/TSV and SQLite: ?columns=a,b&offset=0&limit=50. JSON/JSONL: ?q=.items[].name&offset=0&limit=50&raw=true (paths only). summary=true extracts key lines from the selection.',
      z.strictObject({ path: pathInput, summary: z.boolean().optional() }),
      ({ path, summary }) => readSource(ws, resolveSkill(path), summary ?? false, selected, guidance)
    ),
    ws.tool(
      'write',
      'Create or replace one UTF-8 file after diff approval. Use ifMatch with a read revision to guard replacement.',
      z.strictObject({ path: pathInput, content: z.string(), ifMatch }),
      async ({ path, content, ifMatch }) => {
        const exists = await statIfPresent(await ws.locate(path))
        if (!exists && ifMatch) throw new Error('Stale revision: file does not exist.')
        const old = exists ? await ws.text(path) : undefined
        if (old !== undefined) checkRevision(old, ifMatch)
        return ws.change(path, old, old === undefined ? content : lineEndings(content, old))
      },
      false
    ),
    ws.tool(
      'edit',
      'Edit one file with diff approval. Supply disjoint edits against original: unique {oldText,newText} OR {start:"N#hash",end?:"M#hash",op?:replace|before|after|delete,text}. Ranges inclusive. Omit text only for delete. Re-read after changes.',
      z.strictObject({ path: pathInput, edits: z.array(edit).min(1).max(100), ifMatch }),
      async ({ path, edits, ifMatch }) => {
        const old = await ws.text(path)
        checkRevision(old, ifMatch)
        return ws.change(path, old, apply(old, edits))
      },
      false
    ),
  ]
}
