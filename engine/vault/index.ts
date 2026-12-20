import { constants, type BigIntStats } from 'node:fs'
import { link, lstat, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { VaultVersion } from '../types.ts'
import { merge } from './merge.ts'
import { keyName, literal, parse, privateNames } from './dotenv.ts'
import { windowsAcl } from './windows.ts'

export { compare, keys, parse, version } from './dotenv.ts'
export { merge }

const windows = process.platform === 'win32'
const safeOpen = windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK
const writing = new Set<string>()
export const fileName = /^\.env(?:\.[\p{L}\p{N}_-][\p{L}\p{M}\p{N}_-]*)*$/u

function checkFile(stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Require a regular .env file without symlinks or hardlinks.')
  const mode = stat.mode & 0o7777n
  if (!windows && (stat.uid !== BigInt(process.getuid!()) || (mode !== 0o600n && mode !== 0o400n))) {
    throw new Error('Insecure .env permissions: require your own file with mode 0600 or 0400.')
  }
}

function unchanged(expected: BigIntStats, actual: BigIntStats | undefined) {
  if (
    !actual ||
    expected.dev !== actual.dev ||
    expected.ino !== actual.ino ||
    expected.size !== actual.size ||
    expected.mtimeNs !== actual.mtimeNs ||
    expected.ctimeNs !== actual.ctimeNs
  ) {
    throw new Error('.env sync conflict: the file changed during access. Reload and try again.')
  }
  checkFile(actual)
}

async function inspect(path: string) {
  try {
    const stat = await lstat(path, { bigint: true })
    checkFile(stat)
    return stat
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

// Editors and `cp .env.example .env` leave group or world bits behind. Narrow
// them through the opened descriptor, so a path swapped for a link after the
// check can never redirect the chmod. Links and foreign files stay rejected.
async function heal(path: string) {
  if (windows) return false
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | safeOpen)
  } catch {
    return false
  }
  try {
    const stat = await handle.stat({ bigint: true })
    const mode = stat.mode & 0o7777n
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid!())) return false
    if (mode === 0o600n || mode === 0o400n) return false
    await handle.chmod(0o600)
    return true
  } finally {
    await handle.close()
  }
}

async function locate(cwd: string, file: string) {
  if (typeof file !== 'string' || !fileName.test(file)) {
    throw new Error('Expected .env or a single .env.* filename, not a path.')
  }
  const root = resolve(cwd)
  if (!(await lstat(root)).isDirectory()) throw new Error('Require a project directory, not a symlink.')
  return join(await realpath(root), file)
}

async function load(path: string) {
  const stat = await inspect(path)
  if (!stat) return { content: '', stat }
  if (windows) await windowsAcl(path, false)
  const handle = await open(path, constants.O_RDONLY | safeOpen)
  try {
    unchanged(stat, await handle.stat({ bigint: true }))
    const bytes = await handle.readFile()
    unchanged(stat, await inspect(path))
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    if (content.includes('\0')) throw new Error('Expected a text .env file.')
    return { content, stat }
  } finally {
    await handle.close()
  }
}

async function store(path: string, content: string, previous?: BigIntStats) {
  if (previous && !windows && !(previous.mode & 0o200n)) throw new Error('Cannot update a read-only .env file.')
  const temp = join(dirname(path), `.torque-${crypto.randomUUID()}.tmp`)
  let created = false
  try {
    if (windows) {
      await windowsAcl(temp, true)
      created = true
    }
    const flags = constants.O_WRONLY | safeOpen | (windows ? 0 : constants.O_CREAT | constants.O_EXCL)
    const handle = await open(temp, flags, 0o600)
    created = true
    try {
      checkFile(await handle.stat({ bigint: true }))
      await handle.writeFile(content, 'utf8')
      await handle.sync()
      // Windows can finalize the last-write time on close.
      unchanged(await handle.stat({ bigint: true }), await inspect(temp))
    } finally {
      await handle.close()
    }
    if (previous) {
      unchanged(previous, await inspect(path))
      await rename(temp, path)
      created = false
    } else {
      // Unlike rename, link cannot replace a file created since load().
      await link(temp, path)
    }
  } finally {
    if (created) await unlink(temp)
  }
}

// Never forward filesystem messages (paths, syscall arguments) to peers.
function ioError(error: unknown): never {
  if (error instanceof Error && 'code' in error) {
    if (error.code === 'EEXIST') throw new Error('.env sync conflict: file created during sync.')
    throw new Error('Unable to access the .env file. Check the project directory and file permissions.')
  }
  throw error
}

export async function readEnv(cwd: string, file = '.env'): Promise<string> {
  return (await inspectEnv(cwd, file)).content
}

// Only a read the user asked for may repair permissions: background sync
// keeps refusing a file that became readable by others.
export async function inspectEnv(cwd: string, file: string, repair = false) {
  try {
    const path = await locate(cwd, file)
    const healed = repair && (await heal(path))
    const { content, stat } = await load(path)
    return { content, exists: !!stat, healed }
  } catch (error) {
    ioError(error)
  }
}

async function update(
  cwd: string,
  file: string,
  edit: (content: string, exists: boolean) => string,
  create = true
): Promise<string> {
  try {
    const path = await locate(cwd, file)
    const lock = windows || process.platform === 'darwin' ? path.toLowerCase() : path
    if (writing.has(lock)) throw new Error('.env sync conflict: a write is already in progress.')
    writing.add(lock)
    try {
      const { content, stat } = await load(path)
      const next = edit(content, !!stat)
      if (stat ? content !== next : create) await store(path, next, stat)
      return next
    } finally {
      writing.delete(lock)
    }
  } catch (error) {
    ioError(error)
  }
}

// A new worktree holds committed files only. Bring the project's ignored
// environment files along so commands behave as they do in the project
// folder. A file the worktree already has (a tracked example, a synced
// version) is never replaced, and one that cannot be read safely stays behind.
export async function seedEnv(from: string, to: string): Promise<string[]> {
  const copied: string[] = []
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (!fileName.test(entry.name) || !entry.isFile()) continue
    try {
      const target = await locate(to, entry.name)
      if (await lstat(target).catch(() => undefined)) continue
      const source = await locate(from, entry.name)
      await heal(source)
      const { content, stat } = await load(source)
      if (!stat) continue
      await store(target, content)
      copied.push(entry.name)
    } catch {
      continue
    }
  }
  return copied
}

export function machineRows(text: string, privateKeys: string[]): string {
  const hidden = privateNames(privateKeys)
  return parse(text)
    .rows.filter((row) => hidden.has(row.key))
    .map((row) => row.key + '=' + row.value + '\n')
    .join('')
}

export function apply(
  cwd: string,
  file: string,
  remote: VaultVersion,
  previous?: VaultVersion,
  forceRemote = false,
  initial = ''
) {
  return update(cwd, file, (content, exists) =>
    merge(!exists && initial ? machineRows(initial, remote.privateKeys) : content, remote, previous, forceRemote)
  )
}

// The editor accepts one literal dotenv token, never a second assignment or
// an unquoted comment. Preserve local comments, duplicate keys and line endings.
export async function setValue(cwd: string, file: string, key: string, value: string) {
  if (!keyName.test(key)) throw Error('Enter a .env key made of letters, digits, _, . or -.')
  if (/[\r\n\0]/.test(value) || parse(`${key}=${value}`).rows[0]?.value !== value) {
    throw Error('Enter a single .env value. Quote values containing # or surrounding spaces.')
  }
  return update(cwd, file, (content) => {
    const doc = parse(content)
    const rows = doc.groups.get(key)
    if (!rows) {
      const eol = doc.eol || '\n'
      return content + (content && !/[\r\n]$/.test(content) ? eol : '') + `${key}=${value}${eol}`
    }
    for (const row of rows) row.value = value
    return doc.bom + doc.rows.map((row) => literal(row) + row.eol).join('') + doc.tail
  })
}

// Drop every assignment of the key with its inline note. Comment lines above
// it stay: they cannot be told apart from a section heading for later rows.
export function removeValue(cwd: string, file: string, key: string) {
  return update(
    cwd,
    file,
    (content) => {
      const doc = parse(content)
      if (!doc.groups.has(key)) return content
      return doc.bom + doc.rows.map((row) => (row.key === key ? row.notes : literal(row) + row.eol)).join('') + doc.tail
    },
    false
  )
}
