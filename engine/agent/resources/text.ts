import { RE2JS } from 're2js'
import { z } from 'zod'
import { extract, indices } from '../workspace/formats/selection.ts'
import { pathInput } from '../workspace/safe.ts'

export const readInput = z.strictObject({ path: pathInput, summary: z.boolean().optional() })
export const grepInput = z.strictObject({
  path: pathInput,
  pattern: z.string().min(1).max(1000),
  literal: z.boolean().optional(),
  ignoreCase: z.boolean().optional(),
  glob: pathInput.optional(),
  context: z.int().min(0).max(10).optional(),
  limit: z.int().min(1).max(500).optional(),
})

// Keep URL queries intact. For a web link with a query use #L10-L20;
// only recognize colon ranges after a slash so a port is never discarded.
export function selector(path: string, web: boolean) {
  const fragment = web && /#L(\d+)(?:-L?(\d+))?$/.exec(path)
  if (fragment) return {
    source: path.slice(0, fragment.index),
    lines: fragment[1] + (fragment[2] ? '-' + fragment[2] : ''),
    summary: false,
  }
  const plain = { source: path, lines: '', summary: false }
  let offset = 0
  if (web) {
    offset = path.indexOf('/', path.indexOf('://') + 3)
    if (offset < 0 || /[?#]/.test(path)) return plain
  } else if (/^git:\/\/show\//i.test(path) && !/[?&]path=/.test(path)) {
    // Preserve the first colon even if the file name is numeric or "raw".
    offset = path.indexOf(':', 'git://show/'.length)
    if (offset < 0) return plain
  }
  const suffix = /(?=:)(?::raw)?(?::([\d,+-]+))?(?::raw)?(:summary)?(?=\?|$)/g
  suffix.lastIndex = offset + 1
  const match = suffix.exec(path)
  if (!match) return plain
  const lines = match[1] ?? ''
  if (lines && lines.split(',').some((part) => !/^(?:[1-9]\d*(?:-\d*|\+[1-9]\d*)?|-[1-9]\d*)$/.test(part)))
    throw Error('Expected :N, :N-M, :N-, :N+count, :-count or comma-separated ranges.')
  const source = path.slice(0, match.index) + path.slice(match.index + match[0].length)
  return { source, lines, summary: !!match[2] }
}

function linesOf(text: string) {
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

export function select(text: string, selection: string, summary: boolean) {
  if (selection) {
    const lines = linesOf(text)
    const out: string[] = []
    let size = 0
    for (const n of indices(selection, lines.length)) {
      if ((size += lines[n - 1].length + 1) > 24_000) {
        if (!out.length) out.push(lines[n - 1].slice(0, 23_900))
        out.push(`[truncated at line ${n}; narrow the selection]`)
        break
      }
      out.push(lines[n - 1])
    }
    text = out.join('\n')
  }
  return summary ? extract(text) : text
}

export function search(input: z.infer<typeof grepInput>, source: string, selection: string) {
  const { pattern, ignoreCase, literal, limit = 60, context = 0 } = input
  const regex = literal ? undefined : RE2JS.compile(pattern, ignoreCase ? RE2JS.CASE_INSENSITIVE : 0)
  const needle = ignoreCase ? pattern.toLowerCase() : pattern
  return (text: string) => {
    const lines = linesOf(text)
    const out: string[] = []
    let hits = 0, shown = 0, size = 0, previous = 0
    for (const n of indices(selection, lines.length)) {
      if (n <= previous) throw Error('Use ascending non-overlapping grep ranges.')
      previous = n
      const line = lines[n - 1]
      let offset = 0
      if (regex) {
        if (!regex.test(line)) continue
        if (line.length > 400) {
          const match = regex.matcher(line)
          if (match.find()) offset = match.start()
        }
      } else {
        offset = (ignoreCase ? line.toLowerCase() : line).indexOf(needle)
        if (offset < 0) continue
      }
      if (++hits > limit) {
        out.push('[result limit reached; narrow the search]')
        break
      }
      for (let i = Math.max(shown + 1, n - context); i <= Math.min(lines.length, n + context); i++) {
        const value = lines[i - 1]
        const start = i === n && value.length > 400 ? Math.max(0, offset - 80) : 0
        const snippet = (start ? '…' : '') + value.slice(start, start + 400) + (value.length > start + 400 ? '…' : '')
        const result = `${source}:${i}: ${snippet}`
        if ((size += result.length + 1) > 23_800) {
          out.push('[truncated; narrow the search]')
          return out.join('\n')
        }
        out.push(result)
        shown = i
      }
    }
    if (!hits) out.push('No matches.')
    if (/\[(?:Output truncated|truncated; narrow the selection)\]$/.test(text)) out.push('[source truncated]')
    return out.join('\n')
  }
}
