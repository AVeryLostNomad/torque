import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveLinks, thumbnail } from './links.ts'

test('only real files and folders of this checkout are link targets', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'links-'))
  const root = join(parent, 'repo')
  try {
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'file.rs'), '')
    await writeFile(join(root, '.env'), '')
    await writeFile(join(parent, 'outside.png'), '')
    const paths = [
      'src', 'src/file.rs', 'fake.png', '../outside.png', 'src/../../outside.png', join(parent, 'outside.png'),
      'src/../src/file.rs', '.env', '//server/share/file.rs', 'C:\\share\\file.rs', 'https://example.com/file.rs',
    ]
    if (process.platform !== 'win32') {
      await symlink(parent, join(root, 'escape'))
      await symlink(join(parent, 'outside.png'), join(root, 'linked.png'))
      paths.push('escape/outside.png', 'linked.png')
    }
    expect(await resolveLinks(root, paths)).toEqual([{ path: 'src', kind: 'dir' }, { path: 'src/file.rs', kind: 'file' }])
    expect(await resolveLinks('', paths)).toEqual([])
    expect(await resolveLinks(root, Array(129).fill('src'))).toEqual([])
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test('hover sends a resized, byte-capped thumbnail, never original bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'links-'))
  try {
    // Deterministic noise forces the fallback from a lossless PNG to bounded JPEG.
    const bytes = Buffer.alloc(54 + 800 * 600 * 3)
    bytes.write('BM')
    bytes.writeUInt32LE(bytes.length, 2)
    bytes.writeUInt32LE(54, 10)
    bytes.writeUInt32LE(40, 14)
    bytes.writeUInt32LE(800, 18)
    bytes.writeUInt32LE(600, 22)
    bytes.writeUInt16LE(1, 26)
    bytes.writeUInt16LE(24, 28)
    let seed = 17
    for (let i = 54; i < bytes.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      bytes[i] = seed >>> 24
    }
    const source = await new Bun.Image(bytes).png().buffer()
    await writeFile(join(root, 'picture.png'), source)
    const result = await thumbnail(root, 'picture.png')
    const small = Buffer.from(result!.base64, 'base64')
    const { width, height } = await new Bun.Image(small).metadata()
    expect(width).toBeLessThanOrEqual(480)
    expect(height).toBeLessThanOrEqual(320)
    expect(small.length).toBeLessThanOrEqual(96 * 1024)
    await writeFile(join(root, 'broken.png'), 'not a picture')
    expect(await thumbnail(root, 'broken.png')).toBeUndefined()
    expect(await thumbnail(root, '../picture.png')).toBeUndefined()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
