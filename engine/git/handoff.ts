import { mkdtemp, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { local, reserve, sensitive, statIfPresent, validate, workingFile } from './files.ts'
import { fields, git, GitError, MiB, root, text, tooLarge, transfer } from './process.ts'
import { hasCredentials, privatePath } from './safety.ts'

// A path can occur in both layers. Null deletes it in that layer only. Index
// bytes are canonical Git blobs; working bytes are the literal on-disk content.
type Edit = { path: string; data: string | null; executable?: boolean }
export type Snapshot = { base: string; bundle?: string; index: Edit[]; work: Edit[] }

const sha = /^(?:[a-f\d]{40}|[a-f\d]{64})$/
const isolated = { isolated: true }
const limit = 48 * MiB
const blocked =
  'Unpushed history contains an environment file, credential or private key. Remove it from local history before handing off.'

class Budget {
  // Reserve room for the JSON object, SHA and array delimiters. Base64 never
  // needs escaping, so we don't need a second serialization of the payload.
  remaining = limit - 256
  get raw() {
    return Math.floor(this.remaining / 4) * 3
  }
  spend(length: number) {
    this.remaining -= length
    if (this.remaining < 0) throw new Error(tooLarge)
  }
  edit({ path, data }: Edit) {
    this.spend(Buffer.byteLength(JSON.stringify(path)) + 48 + (data?.length ?? 0))
  }
}

async function head(cwd: string) {
  const id = await text(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], { ...isolated, allow: [1] })
  if (!id) throw new Error('Make an initial commit before handing off this workspace.')
  return id
}

// Freeze exclusions for both the security scan and the actual bundle. A new
// fetch on the sender must not change what gets packed after the scan.
async function history(cwd: string, base: string, budget: Budget) {
  const remotes = await text(cwd, ['for-each-ref', '--format=%(objectname)', 'refs/remotes/origin/'], isolated)
  const exclude = [...new Set(remotes.split('\n').filter(Boolean))].map((ref) => `^${ref}\n`).join('')
  const revisions = { ...isolated, input: exclude }
  const objects = await git(cwd, ['rev-list', '--objects', '--no-object-names', base, '--stdin'], revisions)
  if (!objects.length) return
  const paths = fields(
    await git(
      cwd,
      ['log', '--format=', '-m', '--root', '--name-only', '--no-renames', '-z', base, '--stdin'],
      revisions
    )
  )
  if (paths.some((path) => sensitive(path) || privatePath(path))) throw new Error(blocked)
  // Examine historical blobs too: checking only the current tree would leak
  // keys deleted or renamed in a later local commit.
  const raw = await git(cwd, ['cat-file', '--batch', '--buffer'], {
    ...isolated,
    input: objects,
    limit: 96 * MiB,
    limitError: 'Unpushed history exceeds the 96 MiB safety scan. Push it before handing off.',
  })
  if (hasCredentials(raw.toString('latin1'))) throw new Error(blocked)
  const bundle = await git(cwd, ['bundle', 'create', '-q', '-', 'HEAD', '--stdin'], { ...revisions, limit: budget.raw })
  const end = bundle.indexOf('\n\n')
  if (end < 0 || !bundle.toString('utf8', 0, end).endsWith(`\n${base} HEAD`))
    throw new Error('HEAD changed during handoff. Try again.')
  const encoded = bundle.toString('base64')
  budget.spend(encoded.length)
  return encoded
}

type Delta = { path: string; mode: string; id: string }
async function deltas(cwd: string, base?: string) {
  const output = await git(
    cwd,
    [
      'diff',
      '--raw',
      '-z',
      '--no-renames',
      '--no-abbrev',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      ...(base ? ['--cached', base] : []),
      '--',
    ],
    isolated
  )
  const rows = fields(output)
  const result: Delta[] = []
  for (let i = 0; i < rows.length; i += 2) {
    const [, mode, , id, status] = rows[i].split(' ')
    const path = rows[i + 1]
    if (status === 'U') throw new Error('Resolve merge conflicts before handing off.')
    if (sensitive(path)) continue
    validate(path)
    if (!['100644', '100755', '000000'].includes(mode))
      throw new Error(`Cannot transfer modified symlinks or submodules: ${path}`)
    result.push({ path, mode, id })
  }
  return result
}

function record(layer: Edit[], budget: Budget, path: string, bytes?: Buffer, executable?: boolean) {
  // Still report detected credentials, even in a file whose name alone
  // would have kept it out of the handoff.
  if (bytes && hasCredentials(bytes.toString('latin1')))
    throw new Error(`Private key or credential detected in ${path}. Move it to secure storage before handing off.`)
  if (privatePath(path)) return
  const edit = { path, data: bytes ? bytes.toString('base64') : null, executable }
  budget.edit(edit)
  layer.push(edit)
}

async function staged(cwd: string, changes: Delta[], budget: Budget) {
  const layer: Edit[] = []
  const ids = changes
    .filter((change) => change.mode !== '000000')
    .map((change) => `${change.id}\n`)
    .join('')
  const batch = ids
    ? await git(cwd, ['cat-file', '--batch', '--buffer'], {
        ...isolated,
        input: ids,
        limit: budget.raw + ids.length * 2,
      })
    : Buffer.alloc(0)
  let offset = 0
  for (const { path, mode, id } of changes) {
    if (mode === '000000') {
      record(layer, budget, path)
      continue
    }
    const end = batch.indexOf(10, offset)
    const [hash, type, size] = batch.toString('ascii', offset, end).split(' ')
    if (id !== hash || type !== 'blob') throw new Error(`Unable to read staged blob: ${path}`)
    offset = end + 1 + Number(size)
    record(layer, budget, path, batch.subarray(end + 1, offset), mode === '100755')
    offset++
  }
  return layer
}

export async function snapshot(cwd: string): Promise<Snapshot> {
  const top = await root(cwd)
  const base = await head(top)
  const budget = new Budget()
  const bundle = await history(top, base, budget)
  const index = await staged(top, await deltas(top, base), budget)
  const work: Edit[] = []
  const pending = await deltas(top)
  const untracked = fields(await git(top, ['ls-files', '--others', '--exclude-standard', '-z'], isolated))
  for (const path of untracked) {
    if (!sensitive(path)) pending.push({ path, mode: '', id: '' })
  }
  for (const { path, mode } of pending) {
    if (mode === '000000') {
      record(work, budget, path)
      continue
    }
    const file = await workingFile(top, path, budget.raw)
    record(work, budget, path, file.buffer, mode ? mode === '100755' : file.executable)
  }
  if ((await head(top)) !== base) throw new Error('HEAD changed during handoff. Try again.')
  return { base, bundle, index, work }
}

function check(data: Snapshot) {
  if (typeof data.base !== 'string' || !sha.test(data.base) || !Array.isArray(data.index) || !Array.isArray(data.work))
    throw new Error('Invalid handoff.')
  const budget = new Budget()
  if (data.bundle !== undefined) {
    if (typeof data.bundle !== 'string') throw new Error('Invalid handoff bundle.')
    budget.spend(data.bundle.length)
  }
  for (const layer of [data.index, data.work]) {
    const paths = new Set<string>()
    for (const edit of layer) {
      validate(edit.path)
      const key = edit.path.normalize('NFC').toLowerCase()
      if (paths.has(key) || sensitive(edit.path) || privatePath(edit.path)) throw new Error('Duplicate or sensitive handoff path.')
      paths.add(key)
      if (
        (edit.data !== null && typeof edit.data !== 'string') ||
        (edit.executable !== undefined && typeof edit.executable !== 'boolean')
      ) {
        throw new Error('Invalid handoff contents.')
      }
      budget.edit(edit)
    }
  }
}

function decode(encoded: string) {
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.toString('base64') !== encoded) throw new Error('Corrupted handoff data.')
  return bytes
}

async function importHistory(cwd: string, { base, bundle }: Snapshot, token?: string) {
  const hasCommit = async () =>
    (await text(cwd, ['rev-parse', '-q', '--verify', `${base}^{commit}`], { ...isolated, allow: [1] })) === base
  if (await hasCommit()) return
  if (!bundle) {
    await transfer(cwd, 'fetch', token, base)
  } else {
    const directory = await mkdtemp(join(tmpdir(), 'torque-git-'))
    try {
      const file = join(directory, 'handoff.bundle')
      await writeFile(file, decode(bundle), { mode: 0o600, flag: 'wx' })
      try {
        await git(cwd, ['bundle', 'verify', file], isolated)
      } catch (e) {
        if (!(e instanceof GitError) || !e.message.includes('lacks these prerequisite commits')) throw e
        await transfer(cwd, 'fetch', token)
      }
      // Unbundle imports objects, never branches, tags or remote tracking refs.
      await git(cwd, ['bundle', 'unbundle', file], isolated)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
  if (!(await hasCommit())) throw new Error('Handoff did not contain the requested commit.')
}

async function installIndex(target: string, { base, index }: Snapshot) {
  await git(target, ['read-tree', base], isolated)
  const deletions: string[] = []
  const additions: string[] = []
  for (const { path, data, executable } of index) {
    if (data === null) deletions.push(`0 ${'0'.repeat(base.length)}\t${path}\0`)
    else {
      const id = await text(target, ['hash-object', '-w', '--stdin'], { ...isolated, input: decode(data) })
      additions.push(`${executable ? '100755' : '100644'} ${id}\t${path}\0`)
    }
  }
  if (index.length)
    await git(target, ['update-index', '-z', '--index-info'], {
      ...isolated,
      input: deletions.join('') + additions.join(''),
    })
  // Validate the resulting tree, including symlinks introduced by local
  // commits. Never follow a link when installing the working layer below.
  for (const row of fields(await git(target, ['ls-files', '--stage', '-z'], isolated))) {
    const path = row.slice(row.indexOf('\t') + 1)
    validate(path)
    if (row.startsWith('120000 ')) {
      const link = await git(target, ['cat-file', 'blob', row.split(' ')[1]], isolated)
      validate(new TextDecoder('utf8', { fatal: true }).decode(link))
    }
  }
  await git(target, ['checkout-index', '--all', '-u'], isolated)
}

async function installWork(target: string, edits: Edit[]) {
  // Remove before adding so file-to-directory transitions work in both directions.
  for (const { path, data } of edits) {
    if (data !== null) continue
    const file = await local(target, path)
    if (!(await statIfPresent(file))?.isFile()) throw new Error(`Invalid handoff deletion: ${path}`)
    await unlink(file)
    for (let parent = dirname(file); parent !== target; parent = dirname(parent)) {
      try {
        await rmdir(parent)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOTEMPTY') break
        throw e
      }
    }
  }
  for (const { path, data, executable } of edits) {
    if (data === null) continue
    const file = await local(target, path, true)
    const stat = await statIfPresent(file)
    if (stat?.isDirectory()) await rmdir(file)
    else if (stat?.isFile()) await unlink(file)
    await writeFile(file, decode(data), { flag: 'wx', mode: executable ? 0o755 : 0o644 })
  }
}

export async function restore(cwd: string, destination: string, data: Snapshot, token?: string): Promise<string> {
  check(data)
  const top = await root(cwd)
  const target = await reserve(top, destination)
  let added = false
  try {
    await importHistory(top, data, token)
    await git(top, ['worktree', 'add', '--detach', '--no-checkout', '--', target, data.base], isolated)
    added = true
    await installIndex(target, data)
    await installWork(target, data.work)
    return target
  } catch (error) {
    if (!added) await rmdir(target).catch(() => {})
    else {
      // Never force removal of a tree after another process could have edited it.
      try {
        await git(top, ['worktree', 'remove', '--', target], isolated)
      } catch {
        throw new Error(
          `Incomplete handoff at ${target}; inspect it before removing. ${error instanceof Error ? error.message : ''}`
        )
      }
    }
    throw error
  }
}
