import { constants as sqlite, Database } from 'bun:sqlite'
import { constants, lstatSync, realpathSync, renameSync, unlinkSync, type Stats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { local } from '../../../git/files.ts'
import { MiB } from '../../../git/process.ts'
import type { Workspace } from '../safe.ts'

export const fileLimit = 8 * MiB
const stale = 'Stale file: changed during review. Read it again.'

// Check unescaped values as well as the rendered review: JSON quoting can
// otherwise hide a credential from the workspace redactor.
export function reviewable(ws: Workspace, value: string) {
  if (value.includes('\0') || !value.isWellFormed()) throw new Error('Expected valid UTF-8 text without NUL.')
  ws.checkContent(value)
  if (ws.clean(value) !== value) throw new Error('Cannot approve sensitive content.')
}

export function display(value: unknown) {
  return JSON.stringify(value).replace(/[\x7f-\x9f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

function offline(target: string) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(target + suffix, { throwIfNoEntry: false }))
      throw new Error('SQLite sidecar present. Close all connections and checkpoint the database first.')
  }
}

// An active rollback-mode transaction need not have a journal yet. Only
// after consent, byte comparison and schema validation, probe SQLite's own
// locks. No data statements, commits or schema evaluation on the real file.
function lockDatabase(target: string) {
  offline(target)
  const db = new Database(target, sqlite.SQLITE_OPEN_READWRITE | sqlite.SQLITE_OPEN_NOFOLLOW | sqlite.SQLITE_OPEN_PRIVATECACHE)
  try {
    db.run('PRAGMA busy_timeout = 0')
    db.run('PRAGMA trusted_schema = OFF')
    offline(target)
    db.run('BEGIN EXCLUSIVE')
    return db
  } catch (error) {
    db.close()
    if (error instanceof Error && error.name === 'SQLiteError')
      throw new Error('Could not lock SQLite file. Close all connections before editing.')
    throw error
  }
}

function sameIdentity(a: Stats, b: Stats) {
  return b.isFile() && b.nlink === 1 && a.dev === b.dev && a.ino === b.ino
}

function sameFile(a: Stats, b: Stats) {
  return sameIdentity(a, b) && a.mode === b.mode && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs && a.size === b.size
}

async function unchanged(ws: Workspace, target: string, stat: Stats, bytes: Buffer) {
  const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!sameFile(stat, await file.stat())) throw new Error(stale)
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, bytes.length))
    for (let offset = 0; offset < bytes.length;) {
      ws.signal.throwIfAborted()
      const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, bytes.length - offset), offset)
      if (!bytesRead || !chunk.subarray(0, bytesRead).equals(bytes.subarray(offset, offset + bytesRead)))
        throw new Error(stale)
      offset += bytesRead
    }
  } finally {
    await file.close()
  }
}

// The workspace reader owns the path/credential policy and the separate
// inspection consent for databases. Prepare the entire change in memory.
export async function snapshot(ws: Workspace, path: string, kind: 'ZIP' | 'SQLite') {
  reviewable(ws, path)
  const database = kind === 'SQLite'
  const bytes = database ? await ws.databaseBytes(path) : await ws.bytes(path)
  const target = join(ws.root, path)
  async function checkTarget() {
    ws.signal.throwIfAborted()
    // local rechecks every ancestor without granting the normal text tools
    // an exception to their ban on SQLite paths.
    if (await local(ws.root, path) !== target || relative(target, await realpath(target))) throw new Error(stale)
    if (database) offline(target)
    return lstat(target)
  }
  const stat = await checkTarget()
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes.length) throw new Error(stale)
  if ((stat.mode & 0o7000) || !(stat.mode & 0o200)) throw new Error('Cannot replace a privileged or read-only file.')

  async function replace(next: Buffer, title: string, change: string) {
    if (next.length > fileLimit) throw new Error('Result exceeds 8 MiB.')
    const detail = `${kind} file: ${display(path)}\n${change}`
    // The desktop approval dialog shortens longer details. Never request
    // consent for a partial preview, even from a less restrictive host.
    if (Buffer.byteLength(detail) > 18_000) throw new Error('Change exceeds the full 18 KB approval preview.')
    await ws.approve(title, detail)
    if (!sameFile(stat, await checkTarget())) throw new Error(stale)
    await unchanged(ws, target, stat, bytes)
    if (!sameFile(stat, await checkTarget())) throw new Error(stale)

    const temp = join(dirname(target), `.torque-${crypto.randomUUID()}.tmp`)
    const file = await open(temp, 'wx', 0o600)
    let moved = false, created: Stats | undefined
    try {
      let written: Stats
      try {
        created = await file.stat()
        if (relative(temp, realpathSync(temp)) || !sameIdentity(created, lstatSync(temp))) throw new Error(stale)
        if (created.uid !== stat.uid || created.gid !== stat.gid) throw new Error('Cannot preserve file ownership.')
        await file.writeFile(next, { signal: ws.signal })
        if ((created.mode & 0o777) !== (stat.mode & 0o777)) await file.chmod(stat.mode & 0o777)
        await file.sync()
        written = await file.stat()
      } finally {
        await file.close()
      }
      // NTFS can defer the last-write timestamp until the writer closes.
      if (process.platform === 'win32') {
        const closed = await lstat(temp)
        if (!sameIdentity(written, closed) || closed.size !== next.length) throw new Error(stale)
        if (!sameFile(written, closed)) await unchanged(ws, temp, closed, next)
        written = closed
      }
      if (!sameFile(stat, await checkTarget())) throw new Error(stale)
      ws.signal.throwIfAborted()
      // Keep the final identity checks and publication in one event-loop turn.
      // Windows requires releasing SQLite's file handle before rename.
      const lock = database ? lockDatabase(target) : undefined
      try {
        if (process.platform === 'win32') lock?.close()
        if (database) offline(target)
        if (!sameFile(written, lstatSync(temp)) || !sameFile(stat, lstatSync(target))) throw new Error(stale)
        renameSync(temp, target)
        moved = true
      } finally {
        if (process.platform !== 'win32') lock?.close()
      }
    } finally {
      if (!moved && created) {
        const current = lstatSync(temp, { throwIfNoEntry: false })
        if (current && sameIdentity(created, current) && !relative(temp, realpathSync(temp))) unlinkSync(temp)
      }
    }
    return { text: `${kind} change saved to ${path}.` }
  }

  return { bytes, replace }
}
