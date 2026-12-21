import { createHash, randomBytes } from 'node:crypto'
import { constants, existsSync, lstatSync } from 'node:fs'
import { lstat, mkdir, open, opendir, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path'
import ignore from 'ignore'
import type { FileContent, FileEntry } from '../types.ts'
import { fields, git, MiB, tooLarge } from './process.ts'
import { generated, privatePath } from './safety.ts'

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

// Project commands always have an explicit directory. In particular, an empty
// path must not resolve to the engine, nor a nested project to its parent's Git.
export async function projectRoot(cwd: string) {
  if (!isAbsolute(cwd)) throw Error('Choose an absolute folder path.')
  const stat = await statIfPresent(cwd)
  if (!stat) throw Error(`Folder not found: ${cwd}`)
  if (!stat.isDirectory()) throw Error('Choose a directory, not a file or symbolic link.')
  const top = await realpath(cwd)
  if (top.split(sep).some((part) => metadata.test(part.normalize('NFKC'))))
    throw Error('Choose a project folder outside Git metadata.')
  return top
}

// A linked worktree has a .git file, not a directory. Check on each use so
// initializing Git in an open local project takes effect without reopening.
export function hasGit(cwd: string) {
  if (!isAbsolute(cwd)) return false
  const path = join(cwd, '.git')
  const marker = lstatSync(path, { throwIfNoEntry: false })
  if (!marker || !marker.isDirectory()) return !!marker?.isFile()
  // An empty or partially created .git directory doesn't stop Git discovery.
  return existsSync(join(path, 'HEAD')) && existsSync(join(path, 'objects')) && existsSync(join(path, 'refs'))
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

// Inspect the entry without following a symlink at any component.
export async function entryStat(root: string, path: string) {
  return statIfPresent(await ancestors(root, path, false))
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
    return { buffer, size, executable: !!(mode & 0o100), mode }
  } finally {
    await file.close()
  }
}

export async function workingFile(root: string, path: string, limit: number) {
  return bytes(root, path, false, limit)
}

export async function listFiles(cwd: string, path = ''): Promise<FileEntry[]> {
  const top = await projectRoot(cwd)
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

// The file picker and @ menu share a single policy. Git supplies its index
// and ignores; without Git, bound even a tree of empty or excluded directories.
export async function indexedFiles(cwd: string, folders?: Set<string>) {
  const top = await projectRoot(cwd)
  const files = new Set<string>()
  if (hasGit(top)) {
    const listed = fields(await git(top, ['--git-dir=.git', 'ls-files', '-co', '--exclude-standard', '-z'], { isolated: true }))
    for (const path of listed) {
      if (path.endsWith('/') || sensitive(path)) continue
      files.add(path)
      if (!folders) continue
      for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
        const folder = path.slice(0, at)
        if (folders.has(folder)) break
        folders.add(folder)
      }
    }
    return files
  }

  const rules = ignore()
  const config = await statIfPresent(join(top, '.gitignore'))
  if (config?.isFile() && config.size <= 256 * 1024)
    rules.add((await workingFile(top, '.gitignore', 256 * 1024)).buffer.toString())
  let remaining = 25_000
  let directories = 1_000
  let budget = 8 * MiB
  async function walk(dir: string, depth: number) {
    if (depth > 32 || --directories < 0) return
    const entries = await opendir(dir ? await local(top, dir) : top)
    for await (const entry of entries) {
      if (--remaining < 0 || budget <= 0) return
      const name = entry.name
      const directory = entry.isDirectory()
      if ((!directory && !entry.isFile()) || sensitive(name) || privatePath(name)) continue
      if (directory && (generated.test(name) || /^(?:\.svn|\.hg|\.bzr|Pods|bower_components)$/i.test(name))) continue
      try {
        validate(name)
      } catch {
        continue
      }
      const path = dir ? `${dir}/${name}` : name
      if (rules.ignores(directory ? `${path}/` : path)) continue
      budget -= path.length
      if (!directory) files.add(path)
      else {
        folders?.add(path)
        try {
          await walk(path, depth + 1)
        } catch (e) {
          if (!['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
        }
      }
    }
  }
  await walk('', 0)
  return files
}

// Every whitespace-separated token must occur in the path; names matching
// the last token come first.
export async function searchFiles(cwd: string, query: string, limit = 200): Promise<FileEntry[]> {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!tokens.length) return []
  const last = tokens.at(-1)!
  const matches: { path: string; rank: number }[] = []
  for (const path of await indexedFiles(cwd)) {
    const lower = path.toLowerCase()
    if (!tokens.every((token) => lower.includes(token))) continue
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
  if (b.length >= 14 && b[0] === 0x42 && b[1] === 0x4d && b.readUInt32LE(6) === 0) return 'image/bmp'
  if (b.length >= 8 && (b.readUInt32BE() === 0x49492a00 || b.readUInt32BE() === 0x4d4d002a)) return 'image/tiff'
}

const byteOrderMark = Buffer.from([0xef, 0xbb, 0xbf])

/** Names what a file holds: two reads with the same version saw the same bytes. */
function fileVersion(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('base64url').slice(0, 22)
}

// A file whose every line ends in CR LF is edited with plain line feeds and
// gets its own endings back when it is saved.
function windowsEndings(bytes: Buffer) {
  let lines = 0
  for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) {
    if (bytes[at - 1] !== 13) return false
    lines++
  }
  return lines > 0
}

/** A checkout file as the editor opens it. Text comes whole or not at all: a
 * file cut short could not be saved back. */
export async function readFile(cwd: string, path: string): Promise<FileContent> {
  if (sensitive(path)) throw new Error('Sensitive files are managed separately.')
  const { buffer, size } = await bytes(await projectRoot(cwd), path, true, 8 * MiB)
  if (hasPrivateKey(buffer)) throw new Error('Private keys cannot be previewed.')
  const mime = imageType(buffer)
  if (mime)
    return size > buffer.length
      ? { path, binary: true, truncated: true, size }
      : { path, size, image: { mime, name: basename(path), base64: buffer.toString('base64') } }
  if (size > MiB) return { path, truncated: true, size }
  if (!buffer.includes(0)) {
    try {
      const text = new TextDecoder('utf8', { fatal: true }).decode(buffer)
      const crlf = windowsEndings(buffer)
      return {
        path,
        size,
        text: crlf ? text.replaceAll('\r\n', '\n') : text,
        eol: crlf ? 'crlf' : 'lf',
        version: fileVersion(buffer),
      }
    } catch (e) {
      if (!(e instanceof TypeError)) throw e
    }
  }
  return { path, binary: true, size }
}

/** Replaces a checkout file with the editor's text. `base` is the version the
 * editor read: when the file on disk is no longer that, nothing is written and
 * the answer is a conflict naming what is there now ('' for a file that is
 * gone). Without `base` the file is overwritten whatever it holds.
 *
 * The file keeps what is its own: its line endings, its byte order mark and
 * its mode. The new bytes land under a temporary name beside it and are
 * renamed over it, so a reader sees the old file or the new one, never half. */
export async function writeFile(cwd: string, path: string, text: string, base?: string) {
  if (sensitive(path)) throw new Error('Sensitive files are managed separately.')
  const top = await projectRoot(cwd)
  const target = await local(top, path, base === undefined)
  const current = (await statIfPresent(target)) ? await bytes(top, path, true, 8 * MiB) : undefined
  const found = current ? fileVersion(current.buffer) : ''
  if (base !== undefined && (!current || found !== base)) return { conflict: true, version: found }
  if (current && current.size > current.buffer.length) throw new Error('The file on disk is too large to replace.')
  if (current && hasPrivateKey(current.buffer)) throw new Error('Private keys cannot be replaced from the editor.')
  const marked = !!current && current.buffer.subarray(0, 3).equals(byteOrderMark)
  // Normalize pasted text too. Leave existing mixed endings alone.
  if (current && windowsEndings(current.buffer)) text = text.replace(/\r?\n/g, '\r\n')
  else if (!current?.buffer.includes('\r\n')) text = text.replaceAll('\r\n', '\n')
  const body = Buffer.from(marked ? '\ufeff' + text : text)
  if (body.length > MiB) throw new Error('Files over 1 MiB cannot be saved from the editor.')
  if (hasPrivateKey(body)) throw new Error('Private keys cannot be written from the editor.')
  const temporary = join(dirname(target), `.torque-${randomBytes(12).toString('hex')}.tmp`)
  const file = await open(temporary, 'wx', 0o600)
  let replaced = false
  try {
    try {
      await file.writeFile(body)
      if (current) await file.chmod(current.mode & 0o777)
      await file.sync()
    } finally {
      await file.close()
    }
    // An agent may have saved while the temporary file was being flushed.
    await local(top, path)
    if (base !== undefined) {
      const latest = await versionAt(top, path)
      if (latest !== base) return { conflict: true, version: latest }
    }
    await rename(temporary, target)
    replaced = true
    return { conflict: false, version: fileVersion(body) }
  } finally {
    if (!replaced) await unlink(temporary).catch(() => {})
  }
}

/** The version of a checkout file as it is on disk now, '' when it is gone or
 * can no longer be read as a file. */
export async function versionAt(top: string, path: string) {
  try {
    const { buffer, size } = await bytes(top, path, true, 8 * MiB)
    return size > buffer.length ? `large:${size}` : fileVersion(buffer)
  } catch {
    return ''
  }
}
