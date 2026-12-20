import { lstat } from 'node:fs/promises'
import { hasPrivateKey, local, sensitive, workingFile } from './git/files.ts'
import { MiB } from './git/process.ts'

const imageName = /\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i
const thumbnailLimit = 96 * 1024

// The window has already replaced checkout roots, removed line numbers and
// converted platform separators. Never accept a different root from output.
async function kind(cwd: string, path: unknown) {
  if (typeof path !== 'string' || path.length > 1024 || path.split('/').length > 64 || sensitive(path)) return
  try {
    // The Files panel's validation checks every component, including junctions.
    const info = await lstat(await local(cwd, path))
    if (info.isDirectory()) return 'dir'
    if (info.isFile()) return imageName.test(path) ? 'image' : 'file'
  } catch {
    // Missing, unreadable and unsafe names in a log are simply not links.
  }
}

export async function resolveLinks(cwd: string, paths: unknown) {
  if (!cwd || !Array.isArray(paths) || paths.length > 128) return []
  const hits: { path: string; kind: string }[] = []
  for (let i = 0; i < paths.length; i += 8) {
    const group = paths.slice(i, i + 8)
    const kinds = await Promise.all(group.map((path) => kind(cwd, path)))
    kinds.forEach((kind, j) => {
      if (kind) hits.push({ path: group[j], kind })
    })
  }
  return hits
}

/** Hover never falls back to the original bytes, even for a tiny image. */
export async function thumbnail(cwd: string, path: string) {
  if (!cwd || !imageName.test(path) || sensitive(path)) return
  try {
    const { buffer } = await workingFile(cwd, path, 8 * MiB)
    if (hasPrivateKey(buffer)) return
    const image = new Bun.Image(buffer, { maxPixels: 40_000_000 })
    image.resize(480, 320, { fit: 'inside', withoutEnlargement: true })
    const png = await image.png().buffer()
    if (png.length <= thumbnailLimit) return { mime: 'image/png', base64: png.toString('base64') }
    const jpg = await image.jpeg({ quality: 80, maxBytes: thumbnailLimit }).buffer()
    if (jpg.length <= thumbnailLimit) return { mime: 'image/jpeg', base64: jpg.toString('base64') }
  } catch {
    // A malformed, oversized or since-deleted image still has an ordinary path card.
  }
}
