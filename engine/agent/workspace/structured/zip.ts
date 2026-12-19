import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'
import { z } from 'zod'
import { privateField } from '../formats/selection.ts'
import { checkPath, pathInput, textOf, type Workspace } from '../safe.ts'
import { display, fileLimit, reviewable, snapshot } from './replace.ts'

const invalid = 'Invalid or unsupported ZIP. Use one ordinary ZIP32 archive with stored or deflated regular files.'
const textLimit = 16 * 1024

function requireZip(ok: unknown): asserts ok {
  if (!ok) throw new Error(invalid)
}

// Extra fields may override names, turn regular files into links, or carry
// ZIP64 offsets. Preserve only known timestamps and Unix uid/gid metadata.
function extras(data: Buffer, cursor: number, end: number) {
  while (cursor < end) {
    requireZip(cursor + 4 <= end)
    const id = data.readUInt16LE(cursor)
    requireZip(id === 0x5455 || id === 0x000a || id === 0x7875)
    cursor += 4 + data.readUInt16LE(cursor + 2)
  }
  requireZip(cursor === end)
}

function publicPath(name: string) {
  checkPath(name)
  if (name.split('/').some(privateField)) throw new Error('Private ZIP path or member.')
}

function layout(data: Buffer, member: string) {
  let end = data.length - 22
  while (end >= 0 && data.length - end <= 65557 && data.readUInt32LE(end) !== 0x06054b50) end--
  requireZip(end >= 0 && data.length - end <= 65557 && end + 22 + data.readUInt16LE(end + 20) === data.length)
  const count = data.readUInt16LE(end + 10)
  const start = data.readUInt32LE(end + 16)
  requireZip(!data.readUInt32LE(end + 4) && count === data.readUInt16LE(end + 8) && count <= 4096 &&
    start + data.readUInt32LE(end + 12) === end)

  const paths = new Map<string, boolean>()
  const entries = []
  let cursor = start, total = 0
  for (let i = 0; i < count; i++) {
    const central = cursor
    requireZip(central + 46 <= end && data.readUInt32LE(central) === 0x02014b50)
    const flags = data.readUInt16LE(central + 8), method = data.readUInt16LE(central + 10)
    const crc = data.readUInt32LE(central + 16), packed = data.readUInt32LE(central + 20)
    const size = data.readUInt32LE(central + 24), length = data.readUInt16LE(central + 28)
    const extra = data.readUInt16LE(central + 30), local = data.readUInt32LE(central + 42)
    const attr = data.readUInt16LE(central + 38), mode = data.readUInt16LE(central + 40)
    cursor += 46 + length + extra + data.readUInt16LE(central + 32)
    total += size
    requireZip(cursor <= end && length > 0 && length <= 4096 && size <= fileLimit && total <= 2 * fileLimit &&
      !data.readUInt16LE(central + 34) && data.readUInt16LE(central + 6) <= 20 &&
      (method === 8 || (method === 0 && size === packed)) && !(flags & ~(method === 8 ? 0x80e : 0x808)))
    const raw = data.subarray(central + 46, central + 46 + length)
    const name = textOf(raw)
    requireZip(name && ((flags & 0x800) || !/[^\x00-\x7f]/.test(name)))
    const directory = name.endsWith('/')
    const kind = mode & 0xf000
    requireZip(!(mode & 0o7000) && !(attr & 0x448) && (!kind || kind === (directory ? 0x4000 : 0x8000)) &&
      (directory ? !size && !crc : !(attr & 0x10)))
    const path = directory ? name.slice(0, -1) : name
    publicPath(path)
    const key = path.normalize('NFKC').toLowerCase()
    if (paths.has(key)) throw new Error('Ambiguous ZIP member names.')
    paths.set(key, directory)
    extras(data, central + 46 + length, central + 46 + length + extra)

    requireZip(local + 30 <= start && data.readUInt32LE(local) === 0x04034b50 &&
      data.subarray(local + 4, local + 14).equals(data.subarray(central + 6, central + 16)) &&
      data.readUInt16LE(local + 26) === length && raw.equals(data.subarray(local + 30, local + 30 + length)))
    const offset = local + 30 + length + data.readUInt16LE(local + 28)
    let finish = offset + packed, descriptor = 0
    requireZip(finish <= start)
    extras(data, local + 30 + length, offset)
    const sizes = data.subarray(central + 16, central + 28)
    if (flags & 8) {
      requireZip(!data.subarray(local + 14, local + 26).some(Boolean) && finish + 12 <= start)
      descriptor = finish + (data.readUInt32LE(finish) === 0x08074b50 ? 4 : 0)
      finish = descriptor + 12
      requireZip(finish <= start && data.subarray(descriptor, finish).equals(sizes))
    } else requireZip(data.subarray(local + 14, local + 26).equals(sizes))
    entries.push({ name, central, local, offset, finish, descriptor, packed, size, method, crc })
  }
  requireZip(cursor === end)
  // Refuse file/directory collisions, overlapping or aliased local records,
  // unlisted content, executable prefixes and trailing gaps.
  for (const key of paths.keys()) {
    let depth = 0
    for (let at = key.indexOf('/'); at >= 0; at = key.indexOf('/', at + 1)) {
      requireZip(++depth <= 64 && paths.get(key.slice(0, at)) !== false)
    }
  }
  cursor = 0
  for (const entry of entries.sort((a, b) => a.local - b.local)) {
    requireZip(entry.local === cursor)
    cursor = entry.finish
  }
  requireZip(cursor === start)
  const entry = entries.find((item) => item.name === member)
  if (!entry) throw new Error('Expected one existing regular ZIP member.')
  return { start, end, entries, entry, total }
}

function replacement(data: Buffer, member: string, oldText: string, next: Buffer) {
  const { start, end, entries, entry, total } = layout(data, member)
  const { offset, packed, size, method } = entry
  if (size > textLimit || packed > 64 * 1024 || next.length > textLimit || total - size + next.length > 2 * fileLimit)
    throw new Error('ZIP edits require a UTF-8 member up to 16 KiB, 16 MiB total uncompressed.')
  const body = data.subarray(offset, offset + packed)
  const plain = method === 0 ? body : inflateRawSync(body, { maxOutputLength: Math.max(size, 1) })
  requireZip(plain.length === size && crc32(plain) === entry.crc)
  const current = textOf(plain)
  if (current === undefined) throw new Error('ZIP member is not UTF-8 text.')
  if (current !== oldText) throw new Error('Stale ZIP member. Supply the full original text including final newlines.')
  const encoded = method === 0 ? next : deflateRawSync(next)
  const delta = encoded.length - packed
  if (data.length + delta > fileLimit) throw new Error('Result exceeds 8 MiB.')
  // Splice only the selected payload. Copy the other local records verbatim,
  // preserving directory order, attributes, comments, and compression bytes.
  const out = Buffer.allocUnsafe(data.length + delta)
  data.copy(out, 0, 0, offset)
  encoded.copy(out, offset)
  data.copy(out, offset + encoded.length, offset + packed)
  const info = entry.central + delta + 16
  out.writeUInt32LE(crc32(next), info)
  out.writeUInt32LE(encoded.length, info + 4)
  out.writeUInt32LE(next.length, info + 8)
  out.copy(out, entry.descriptor ? entry.descriptor + delta : entry.local + 14, info, info + 12)
  for (const other of entries) {
    if (other.local > entry.local) out.writeUInt32LE(other.local + delta, other.central + delta + 42)
  }
  out.writeUInt32LE(start + delta, end + delta + 16)
  return out
}

export function zipTool(ws: Workspace) {
  return ws.tool(
    'zip_edit',
    'Replace one existing UTF-8 .zip member after exact review. Give the entire oldText and newText including line endings. Ordinary stored/deflated ZIP32 only (8 MiB file, 16 KiB member, 18 KB review); no links, private paths, additions or extraction.',
    z.strictObject({ path: pathInput, member: pathInput, oldText: z.string().max(textLimit), newText: z.string().max(textLimit) }),
    async ({ path, member, oldText, newText }) => {
      if (!/\.zip$/i.test(path)) throw new Error('Only .zip archives can be edited.')
      publicPath(path.slice(0, -4))
      publicPath(member)
      reviewable(ws, member)
      reviewable(ws, oldText)
      reviewable(ws, newText)
      if (oldText === newText) throw new Error('No change to apply.')
      const { bytes, replace } = await snapshot(ws, path, 'ZIP')
      const next = replacement(bytes, member, oldText, Buffer.from(newText))
      return replace(next, 'Replace ZIP member?',
        `Member: ${display(member)}\nEntire UTF-8 text (JSON strings):\n- ${display(oldText)}\n+ ${display(newText)}`)
    },
    false
  )
}
