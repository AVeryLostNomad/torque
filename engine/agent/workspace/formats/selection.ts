export function* indices(selection: string, count: number) {
  for (const part of selection.split(',')) {
    if (!selection) {
      for (let i = 1; i <= count; i++) yield i
      return
    }
    const match = /^(?:(\d+)(?:([-+])(\d*))?|-(\d+))$/.exec(part)
    if (!match) throw new Error('Expected :N, :N-M, :N-, :N+count or :-count.')
    const [, first, op, tail, last] = match
    const start = last ? Math.max(1, count - Number(last) + 1) : Number(first)
    const end = last ? count : op === '+' ? start + Number(tail) - 1 : op ? Number(tail || count) : start
    if (start < 1 || start > count || end < start) throw new Error(`Invalid range ${part} (${count} items).`)
    for (let i = start; i <= Math.min(end, count); i++) yield i
  }
}

export function options(params: URLSearchParams, ...allowed: string[]) {
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) throw new Error('Unsupported or repeated read option.')
  }
}

export function page(params: URLSearchParams) {
  const offset = params.get('offset') ?? '0'
  const limit = params.get('limit') ?? '50'
  if (!/^\d{1,7}$/.test(offset) || !/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 200)
    throw new Error('Use offset=0..9999999 and limit=1..200.')
  return { offset: Number(offset), limit: Number(limit) }
}

export function privateField(name: string) {
  return /password|passwd|passphrase|secret|credential|token|privatekey|apikey|authorization|cookie|session|^auth$|^salt$|^hash$/i.test(
    name.normalize('NFKC').replace(/[^a-z0-9]/gi, '')
  )
}

export function columns(params: URLSearchParams, names: string[]) {
  const fields = params.get('columns')?.split(',') ?? names.filter((name) => !privateField(name))
  if (!fields.length || fields.length > 128 || new Set(fields).size !== fields.length ||
      fields.some((field) => field.length > 512 || !names.includes(field) || privateField(field)))
    throw new Error('Unknown, private or excessive columns. Select up to 128 public columns.')
  return fields
}

// Two passes keep the sample evenly distributed without retaining a line
// index for a potentially newline-dense 8 MiB file.
export function extract(text: string) {
  const heading = /^\s*(?:#{1,6} |(?:export (?:default )?|pub )?(?:async )?(?:function|class|interface|struct|def|fn|type|enum) )/
  let count = 0, headings = 0
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    if (!line.trim()) continue
    count++
    if (heading.test(line)) headings++
  }
  if (!count) return '(empty selection)'
  const sample = (size: number, slots: number) => {
    const positions = new Set<number>()
    for (let i = 0; i < Math.min(slots, size); i++)
      positions.add(size <= slots ? i : Math.round(i * (size - 1) / Math.max(1, slots - 1)))
    return positions
  }
  const outline = sample(headings, 10)
  const lines = sample(count, 16 - outline.size)
  const selected: string[] = []
  let index = 0, section = 0
  for (const [value] of text.matchAll(/[^\r\n]+/g)) {
    const line = value.trim()
    if (!line) continue
    const include = heading.test(value) && outline.has(section++)
    if (lines.has(index++) || include) selected.push(line.length > 240 ? line.slice(0, 240) + '…' : line)
  }
  return `Summary · ${count} nonempty lines in selection\n${selected.join('\n')}`
}
