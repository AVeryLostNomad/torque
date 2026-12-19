import { crc32, gunzipSync, inflateRawSync } from 'node:zlib'
import { allowed, textOf } from '../safe.ts'

const maxMember = 8 * 1024 * 1024
const maxEntries = 4096
const invalid = 'Invalid or unsupported archive.'
type Member = { name: string; size: number; read(): Buffer }

function utf8(bytes: Buffer) {
  const text = textOf(bytes)
  if (text === undefined) throw new Error(invalid)
  return text
}

// Read the central directory only. Do not inflate unselected entries or trust
// a declared size as the decompression limit without also enforcing our own.
function* zip(data: Buffer): Generator<Member> {
  let end = data.length - 22
  while (end >= 0 && data.length - end <= 65557 && data.readUInt32LE(end) !== 0x06054b50) end--
  if (end < 0 || data.length - end > 65557 || end + 22 + data.readUInt16LE(end + 20) !== data.length || data.readUInt32LE(end + 4))
    throw new Error(invalid)
  const count = data.readUInt16LE(end + 10)
  const start = data.readUInt32LE(end + 16)
  if (count > maxEntries || start + data.readUInt32LE(end + 12) !== end) throw new Error(invalid)
  let cursor = start
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || data.readUInt32LE(cursor) !== 0x02014b50) throw new Error(invalid)
    const flags = data.readUInt16LE(cursor + 8)
    const method = data.readUInt16LE(cursor + 10)
    const crc = data.readUInt32LE(cursor + 16)
    const packed = data.readUInt32LE(cursor + 20)
    const size = data.readUInt32LE(cursor + 24)
    const length = data.readUInt16LE(cursor + 28)
    const kind = data.readUInt16LE(cursor + 40) & 0xf000
    const local = data.readUInt32LE(cursor + 42)
    const filename = data.subarray(cursor + 46, cursor + 46 + length)
    cursor += 46 + length + data.readUInt16LE(cursor + 30) + data.readUInt16LE(cursor + 32)
    if (cursor > end) throw new Error(invalid)
    if ((kind && kind !== 0x8000) || (flags & 1) || length > 4096 || (method !== 0 && method !== 8)) continue
    const name = utf8(filename)
    yield { name, size, read() {
      if (local + 30 > start || data.readUInt32LE(local) !== 0x04034b50 ||
          data.readUInt16LE(local + 6) !== flags || data.readUInt16LE(local + 8) !== method ||
          data.readUInt16LE(local + 26) !== length || !filename.equals(data.subarray(local + 30, local + 30 + length)))
        throw new Error(invalid)
      const offset = local + 30 + length + data.readUInt16LE(local + 28)
      if (offset + packed > start) throw new Error(invalid)
      const bytes = data.subarray(offset, offset + packed)
      const result = method === 0 ? bytes : inflateRawSync(bytes, { maxOutputLength: Math.max(size, 1) })
      if (result.length !== size || crc32(result) !== crc) throw new Error(invalid)
      return result
    } }
  }
  if (cursor !== end) throw new Error(invalid)
}

function field(header: Buffer, start: number, length: number) {
  const bytes = header.subarray(start, start + length)
  const zero = bytes.indexOf(0)
  return utf8(zero < 0 ? bytes : bytes.subarray(0, zero))
}

function octal(header: Buffer, start: number, length: number) {
  const value = field(header, start, length).trim()
  if (!/^[0-7]+$/.test(value)) throw new Error(invalid)
  return parseInt(value, 8)
}

function paxPath(bytes: Buffer) {
  let path: string | undefined
  for (let i = 0; i < bytes.length;) {
    const space = bytes.indexOf(32, i)
    if (space <= i || space - i > 8) throw new Error(invalid)
    const n = Number(utf8(bytes.subarray(i, space)))
    if (!Number.isInteger(n) || n <= space - i + 1 || i + n > bytes.length || bytes[i + n - 1] !== 10) throw new Error(invalid)
    const entry = utf8(bytes.subarray(space + 1, i + n - 1))
    if (entry.startsWith('path=')) path = entry.slice(5)
    if (/^(?:size|linkpath|GNU\.sparse\.[^=]+)=/.test(entry)) throw new Error(invalid)
    i += n
  }
  return path
}

function* tar(data: Buffer): Generator<Member> {
  let cursor = 0, path: string | undefined
  for (let count = 0; count <= maxEntries; count++) {
    const header = data.subarray(cursor, cursor + 512)
    if (header.length < 512) throw new Error(invalid)
    if (!header.some(Boolean)) return
    let sum = 0
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i]
    if (sum !== octal(header, 148, 8)) throw new Error(invalid)
    const size = octal(header, 124, 12)
    const bytes = data.subarray(cursor + 512, cursor + 512 + size)
    if (bytes.length !== size) throw new Error(invalid)
    cursor += 512 + Math.ceil(size / 512) * 512
    const type = header[156]
    if (type === 120 || type === 76) {
      if (size > 65536 || path !== undefined) throw new Error(invalid)
      path = type === 120 ? paxPath(bytes) : field(bytes, 0, size)
      continue
    }
    if (type === 0 || type === 48) {
      const prefix = field(header, 345, 155)
      const name = path ?? (prefix ? prefix + '/' : '') + field(header, 0, 100)
      yield { name, size, read: () => bytes }
    }
    path = undefined // skip links, devices, directories and other non-files
  }
  throw new Error(invalid)
}

export function archive(file: string, data: Buffer, member: string) {
  const isZip = /\.(?:zip|jar|apk|whl)$/i.test(file)
  const isTar = /\.(?:tar(?:\.gz)?|tgz)$/i.test(file)
  if (!isZip && !isTar) return
  if (member && !allowed(member)) throw new Error('Unsafe or private archive member.')
  const entries = isZip ? zip(data) : tar(/\.tar$/i.test(file) ? data : gunzipSync(data, { maxOutputLength: 2 * maxMember }))
  const listing = []
  let selected: Member | undefined
  for (const entry of entries) {
    const name = entry.name.replace(/^(?:\.\/)+/, '')
    if (name.length > 4096 || !allowed(name)) continue
    if (!member) listing.push(`${name}\t${entry.size} bytes`)
    else if (name === member) {
      if (selected) throw new Error('Ambiguous archive member.')
      selected = entry
    }
  }
  if (!member) return { listing: listing.join('\n') || '(no readable files)' }
  if (!selected) throw new Error('Unknown or unsupported archive member.')
  if (selected.size > maxMember) throw new Error('Archive member exceeds 8 MiB.')
  return { bytes: selected.read() }
}
