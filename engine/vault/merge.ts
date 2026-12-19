import type { VaultVersion } from '../types.ts'
import { literal, parse, privateNames, type Document, type Row } from './dotenv.ts'

function conflict(key: string): never {
  throw new Error(
    `.env sync conflict for ${key}: local and shared edits differ. Resolve locally or explicitly accept the shared version.`
  )
}

function choose(key: string, base: string, local: string, incoming: string): string {
  if (local === base) return incoming
  if (incoming === base || incoming === local) return local
  return conflict(key)
}

function same(a: Row[], b: Row[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (row, i) =>
        row.value === b[i].value && row.notes === b[i].notes && row.prefix === b[i].prefix && row.suffix === b[i].suffix
    )
  )
}

function combine(key: string, base: Row[], local: Row[], incoming: Row[], force: boolean): Row[] {
  // Rows never tracked by either snapshot aren't ours to delete, even on force.
  if (!base.length && !incoming.length) return local
  if (force) return incoming
  if (same(incoming, base) || same(incoming, local)) return local
  if (same(local, base)) return incoming
  if (!base.length && incoming.length === local.length && local.every((r, i) => r.value === incoming[i].value)) {
    return local
  }
  // Insertion/deletion among duplicates makes the occurrence mapping ambiguous.
  if (base.length !== local.length || local.length !== incoming.length) return conflict(key)
  return local.map((row, i) => {
    const pick = (field: 'notes' | 'prefix' | 'value' | 'suffix') =>
      choose(key, base[i][field], row[field], incoming[i][field])
    return { ...row, notes: pick('notes'), prefix: pick('prefix'), value: pick('value'), suffix: pick('suffix') }
  })
}

// Only relative order can conflict. A new row between existing ones does not
// authorize rearranging local assignments, whose expansion may depend on order.
function reordered(base: Document, next: Document) {
  let last = -1
  for (const row of next.rows) {
    const original = base.groups.get(row.key)?.[row.occurrence]
    if (!original) continue
    if (original.position < last) return true
    last = original.position
  }
  return false
}

// Preserve interleaved duplicate assignments. Insert extra rows from the other
// document before their next surviving neighbour, without sorting either file.
function ordered(primary: Document, other: Document, groups: Map<string, Row[]>): Row[] {
  const anchors = new Set<Row>()
  for (const row of primary.rows) {
    const value = groups.get(row.key)?.[row.occurrence]
    if (value) anchors.add(value)
  }
  const before = new Map<Row, Row[]>()
  let pending: Row[] = []
  for (const row of other.rows) {
    const value = groups.get(row.key)?.[row.occurrence]
    if (!value) continue
    if (!anchors.has(value)) pending.push(value)
    else if (pending.length) {
      before.set(value, pending)
      pending = []
    }
  }
  const result = []
  for (const row of anchors) {
    const extras = before.get(row)
    if (extras) for (const extra of extras) result.push(extra)
    result.push(row)
  }
  for (const extra of pending) result.push(extra)
  return result
}

export function merge(local: string, remote: VaultVersion, previous?: VaultVersion, forceRemote = false): string {
  const ours = parse(local),
    theirs = parse(remote.content),
    base = parse(previous?.content ?? '')
  const hidden = privateNames(remote.privateKeys),
    wasHidden = privateNames(previous?.privateKeys ?? [])
  const groups = new Map<string, Row[]>()
  for (const key of new Set([...ours.groups.keys(), ...theirs.groups.keys(), ...base.groups.keys()])) {
    const here = ours.groups.get(key) ?? []
    // Never install a peer's private assignment (including a redaction token),
    // or destroy a local secret when someone changes the sharing policy.
    if (hidden.has(key) || (wasHidden.has(key) && here.length)) groups.set(key, here)
    else
      groups.set(
        key,
        combine(
          key,
          wasHidden.has(key) ? [] : (base.groups.get(key) ?? []),
          here,
          theirs.groups.get(key) ?? [],
          forceRemote
        )
      )
  }
  const remoteOrder = forceRemote || reordered(base, theirs)
  if (!forceRemote && remoteOrder && reordered(base, ours) && reordered(ours, theirs))
    return conflict('assignment order')
  const rows = remoteOrder ? ordered(theirs, ours, groups) : ordered(ours, theirs, groups)
  const tail = forceRemote ? theirs.tail : choose('trailing comments', base.tail, ours.tail, theirs.tail)
  let result = local ? ours.bom : theirs.bom
  for (const [i, row] of rows.entries()) {
    result += literal(row)
    if (row.eol || i + 1 < rows.length || tail) {
      const here = ours.groups.get(row.key)?.[row.occurrence]
      result += here?.eol || ours.eol || row.eol || theirs.eol || '\n'
    }
  }
  return result + tail
}
