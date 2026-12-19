import { deflateSync, inflateSync } from 'node:zlib'
import type { Interaction, Picture } from '../types.ts'

export const frameLimit = 750 * 1024
export type Region = Extract<Interaction, { kind: 'crop' }>

export function bounds(region: Region, width: number, height: number) {
  const x = Math.min(width - 1, Math.floor(region.x * width))
  const y = Math.min(height - 1, Math.floor(region.y * height))
  return {
    x,
    y,
    width: Math.min(width - x, Math.max(1, Math.round(region.width * width))),
    height: Math.min(height - y, Math.max(1, Math.round(region.height * height))),
  }
}

export async function picture(data: Uint8Array, preserveAlpha = false): Promise<Picture> {
  const image = new Bun.Image(data, { maxPixels: 40_000_000 })
  image.resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
  if (preserveAlpha) {
    const png = await image.png().buffer()
    if (png.length <= frameLimit) return { mime: 'image/png', base64: png.toString('base64') }
  }
  const jpg = await image.jpeg({ quality: 85, maxBytes: frameLimit }).buffer()
  if (jpg.length > frameLimit) throw new Error('Preview frame exceeds the image size limit')
  return { mime: 'image/jpeg', base64: jpg.toString('base64') }
}

// Bun.Image has no region operation. Only parse our own non-interlaced 8-bit PNG
// encoding of the bounded frame, never an untrusted input file or its metadata.
export async function crop(frame: Picture, region: Region): Promise<Picture> {
  const png = await new Bun.Image(Buffer.from(frame.base64, 'base64'), { maxPixels: 1600 * 1600 })
    .png({ compressionLevel: 0 })
    .buffer()
  const width = png.readUInt32BE(16),
    height = png.readUInt32BE(20)
  const channels = [1, 0, 3, 0, 2, 0, 4][png[25]]
  if (png[24] !== 8 || !channels || png[28]) throw new Error('Unsupported screenshot pixel format')
  const area = bounds(region, width, height)
  const blocks: Buffer[] = []
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset)
    if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT')
      blocks.push(png.subarray(offset + 8, offset + 8 + length))
    offset += 12 + length
  }
  const stride = width * channels + 1
  const rows = inflateSync(blocks.length === 1 ? blocks[0] : Buffer.concat(blocks), {
    maxOutputLength: height * stride,
  })
  const rowBytes = area.width * channels + 1
  const result = Buffer.alloc(rowBytes * area.height)
  for (let y = 0; y < area.y + area.height; y++) {
    const row = y * stride,
      filter = rows[row]
    if (filter > 4) throw new Error('Invalid screenshot filter')
    if (filter)
      for (let i = row + 1; i <= row + (area.x + area.width) * channels; i++) {
        const left = i > row + channels ? rows[i - channels] : 0
        const up = y ? rows[i - stride] : 0
        if (filter === 1) rows[i] += left
        else if (filter === 2) rows[i] += up
        else if (filter === 3) rows[i] += (left + up) >> 1
        else {
          const corner = y && i > row + channels ? rows[i - stride - channels] : 0
          const a = Math.abs(up - corner),
            b = Math.abs(left - corner),
            c = Math.abs(left + up - 2 * corner)
          rows[i] += a <= b && a <= c ? left : b <= c ? up : corner
        }
      }
    if (y < area.y) continue
    const start = row + 1 + area.x * channels
    rows.copy(result, (y - area.y) * rowBytes + 1, start, start + rowBytes - 1)
  }
  const payload = deflateSync(result, { level: 3 })
  const out = Buffer.allocUnsafe(33 + 12 + payload.length + 12)
  png.copy(out, 0, 0, 33)
  out.writeUInt32BE(area.width, 16)
  out.writeUInt32BE(area.height, 20)
  out.writeUInt32BE(Bun.hash.crc32(out.subarray(12, 29)), 29)
  out.writeUInt32BE(payload.length, 33)
  out.write('IDAT', 37)
  payload.copy(out, 41)
  out.writeUInt32BE(Bun.hash.crc32(out.subarray(37, 41 + payload.length)), 41 + payload.length)
  png.copy(out, 45 + payload.length, png.length - 12)
  return out.length <= frameLimit ? { mime: 'image/png', base64: out.toString('base64') } : picture(out)
}
