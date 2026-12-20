import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, unlink } from 'node:fs/promises'
import { basename, dirname, join, parse, resolve } from 'node:path'
import type { FileContent, FileEntry } from '../types.ts'
import { fields, git, MiB, root, tooLarge } from './process.ts'

const privateName =
  /^(?:\.env(?:$|[._-]|rc$|ironment)|\.ssh$|\.gnupg$|\.netrc$|\.npmrc$|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$|.*\.(?:pem|key|p12|pfx|ppk|keystore)$)/i
const metadata = /^(?:\.git|git~\d+|\.git~\d+)$/i
const device = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i

export function sensitive(path: string) {
  return path.split('/').some((part) => privateName.test(part.normalize('NFKC')))
}

export function hasPrivateKey(bytes: Buffer) {
  if (bytes.includes('PuTTY-User-Key-File-2:') || bytes.includes('PuTTY-User-Key-File-3:')) return true
  for (let start = bytes.indexOf('-----BEGIN '); start >= 0; start = bytes.indexOf('-----BEGIN ', start + 11)) {
    if (/^-----BEGIN [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----/.test(bytes.toString('ascii', start, start + 96)))
      return true
  }
  return false
}

export function validate(path: string) {
  if (!path || typeof path !== 'string') throw new Error('A relative file path is required.')
  for (const part of path.split('/')) {
    const name = part.normalize('NFKC')
    if (
      !name ||
      /[\\/:\0\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]|[. ]$/.test(name) ||
      metadata.test(name) ||
      device.test(name)
    ) {
      throw new Error('Unsafe workspace path. Use relative paths without traversal or Git metadata.')
    }
  }
}

export async function statIfPresent(path: string) {
  try {
    return await lstat(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}

// Reserve the final component exclusively. Never let Git reuse an existing
// (even empty) directory for a handoff or a newly created worktree.
export async function reserve(cwd: string, path: string) {
  const absolute = resolve(cwd, path)
  const volume = parse(absolute).root
  const parts = absolute.slice(volume.length).split(/[\\/]/)
  let parent = volume
  for (const part of parts.slice(0, -1)) {
    if (metadata.test(part)) throw new Error('Cannot create a checkout inside Git metadata.')
    parent = join(parent, part)
    const stat = await statIfPresent(parent)
    if (!stat) await mkdir(parent, { recursive: true })
    else if (!stat.isDirectory()) {
      // macOS aliases these system roots to /private, including its temp dir.
      if (process.platform !== 'darwin' || !['/tmp', '/var', '/etc'].includes(parent))
        throw new Error('Checkout parent must be a directory, not a symlink.')
      parent = await realpath(parent)
    }
  }
  const leaf = basename(absolute)
  validate(leaf)
  const destination = join(parent, leaf)
  await mkdir(destination)
  return destination
}

async function ancestors(root: string, path: string, createParents: boolean) {
  validate(path)
  let parent = root
  for (const part of path.split('/').slice(0, -1)) {
    parent = join(parent, part)
    const stat = await statIfPresent(parent)
    if (!stat && createParents) await mkdir(parent)
    else if (!stat?.isDirectory()) throw new Error(`Not a regular workspace directory: ${path}`)
  }
  return join(parent, basename(path))
}

// Check every ancestor, including junctions. The final open also refuses to
// follow a substituted symlink on platforms with O_NOFOLLOW.
export async function local(root: string, path: string, createParents = false) {
  const target = await ancestors(root, path, createParents)
  if ((await statIfPresent(target))?.isSymbolicLink()) throw new Error(`Cannot follow workspace symlink: ${path}`)
  return target
}

// Unlinking never follows the final component: only its ancestors can redirect
// the deletion outside the checkout.
export async function remove(root: string, path: string) {
  await unlink(await ancestors(root, path, false))
}

async function bytes(root: string, path: string, preview: boolean, limit: number) {
  const target = await local(root, path)
  if (!(await lstat(target)).isFile()) throw new Error(`Expected a regular file: ${path}`)
  const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const { size, mode } = await file.stat()
    if (!preview && size > limit) throw new Error(tooLarge)
    const buffer = Buffer.allocUnsafe(Math.min(size, limit))
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) throw new Error(`File changed during read: ${path}`)
      offset += bytesRead
    }
    return { buffer, size, executable: !!(mode & 0o100) }
  } finally {
    await file.close()
  }
}

export async function workingFile(root: string, path: string, limit: number) {
  return bytes(root, path, false, limit)
}

export async function listFiles(cwd: string, path = ''): Promise<FileEntry[]> {
  const top = await root(cwd)
  const prefix = path && path !== '.' ? path : ''
  if (sensitive(prefix)) throw new Error('Sensitive files are managed separately.')
  const dir = prefix ? await local(top, prefix) : top
  const items: FileEntry[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (metadata.test(entry.name) || sensitive(entry.name)) continue
    items.push({
      name: entry.name,
      path: prefix ? `${prefix}/${entry.name}` : entry.name,
      type: entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other',
    })
  }
  return items.sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name))
}

// A flat finder over tracked and unignored files. Every whitespace-separated
// token must occur in the path; names matching the last token come first.
export async function searchFiles(cwd: string, query: string, limit = 200): Promise<FileEntry[]> {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!tokens.length) return []
  const top = await root(cwd)
  const listed = fields(await git(top, ['ls-files', '-co', '--exclude-standard', '-z'], { isolated: true }))
  const last = tokens.at(-1)!
  const matches: { path: string; rank: number }[] = []
  for (const path of new Set(listed)) {
    const lower = path.toLowerCase()
    if (path.endsWith('/') || sensitive(path) || !tokens.every((token) => lower.includes(token))) continue
    matches.push({ path, rank: lower.slice(lower.lastIndexOf('/') + 1).includes(last) ? 0 : 1 })
  }
  return matches
    .sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, limit)
    .map(({ path }) => ({ name: path, path, type: 'file' }))
}

function imageType(b: Buffer) {
  if (b.length >= 8 && b.readBigUInt64BE(0) === 0x89504e470d0a1a0an) return 'image/png'
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (/^GIF8[79]a/.test(b.toString('ascii', 0, 6))) return 'image/gif'
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
}

export async function readFile(cwd: string, path: string): Promise<FileContent> {
  if (sensitive(path)) throw new Error('Sensitive files are managed separately.')
  const { buffer, size } = await bytes(await root(cwd), path, true, 8 * MiB)
  if (hasPrivateKey(buffer)) throw new Error('Private keys cannot be previewed.')
  const mime = imageType(buffer)
  if (mime)
    return size > buffer.length
      ? { path, binary: true, truncated: true }
      : { path, image: { mime, name: basename(path), base64: buffer.toString('base64') } }
  const sample = buffer.subarray(0, MiB)
  const truncated = size > sample.length
  if (!sample.includes(0)) {
    try {
      const text = new TextDecoder('utf8', { fatal: true }).decode(sample, { stream: truncated })
      return { path, text, truncated }
    } catch (e) {
      if (!(e instanceof TypeError)) throw e
    }
  }
  return { path, binary: true }
}
