import { constants } from 'node:fs'
import { copyFile, mkdtemp, realpath, rename, rm, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse } from 'node:path'
import { z } from 'zod'
import { statIfPresent } from '../git/files.ts'
import { fields } from '../git/process.ts'
import type { DirectRequest, Toolbox } from './contracts.ts'
import { checkout, ordered, overview, plan, review, selection, type Change, type Git, type Group } from './commit/review.ts'
import { executable } from './workspace/process.ts'
import { Workspace } from './workspace/safe.ts'

// The workspace Git launcher deliberately ignores user config. Import only
// identity keys, never helpers, signing programs, hooks, aliases or filters.
async function identity(git: Git) {
  const keys = new Map<string, string>()
  async function load(args: string[]) {
    const rows = await git(['config', ...args, '-z', '--get-regexp', '^(user|author|committer)\\.(name|email)$'], undefined, true)
    for (const row of fields(rows)) {
      const split = row.indexOf('\n')
      if (split > 0) keys.set(row.slice(0, split), row.slice(split + 1))
    }
  }
  await load([])
  if (!keys.has('user.name') || !keys.has('user.email')) {
    const local = new Map(keys)
    const config = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
    for (const file of [join(config, 'git', 'config'), join(homedir(), '.gitconfig')]) {
      if (isAbsolute(file) && (await statIfPresent(file))?.isFile()) await load(['--file', file, '--includes'])
    }
    for (const [key, value] of local) keys.set(key, value)
  }
  const args: string[] = []
  const names: string[] = []
  for (const role of ['author', 'committer']) {
    const name = keys.get(`${role}.name`) ?? keys.get('user.name')
    const email = keys.get(`${role}.email`) ?? keys.get('user.email')
    if (!name?.trim() || !email?.trim() || /[<>\x00-\x1f\x7f]/.test(name + email))
      throw Error('Configure your real Git user.name and user.email before committing.')
    args.push('-c', `${role}.name=${name}`, '-c', `${role}.email=${email}`)
    names.push(`${role}: ${name} <${email}>`)
  }
  return { args, detail: names.join('\n') }
}

function record({ path, next }: Change, zero: string) {
  return `${next ? `${next.mode} ${next.oid}` : `0 ${zero}`}\t${path}\0`
}

async function commit(ws: Workspace, groups: Group[]) {
  const reviewed = await review(ws, groups)
  const who = await identity(reviewed.repo.git)
  const detail = `${who.detail}\n${reviewed.detail}`
  if (detail.length > 32_768) throw Error('Commit plan too large to review.')
  await ws.approve(`Create ${groups.length} local Git commit${groups.length === 1 ? '' : 's'}?`, detail)

  const repo = await checkout(ws)
  if (repo.state !== reviewed.repo.state) throw Error('Stale Git checkout or index. Review again.')
  const { git, head, index, ref } = repo
  const zero = '0'.repeat(repo.format === 'sha1' ? 40 : 64)
  const temp = await mkdtemp(join(repo.dir, 'torque-commit-'))
  const lock = index + '.lock'
  let locked = false
  try {
    // Build one unreachable chain from HEAD, never from the user's index.
    // Only immutable, reviewed bytes go into the object store, even on a race.
    const isolated = await executable(ws, 'git', join(temp, 'tree'))
    await isolated(['read-tree', head || '--empty'])
    let parent = head
    let records = ''
    const commits: string[] = []
    for (const group of groups) {
      let input = ''
      for (const path of group.paths) {
        const change = reviewed.changes.get(path)!
        if (change.text !== undefined) {
          const result = await git(['hash-object', '-w', '--no-filters', '--stdin'], change.text)
          if (result.toString().trim() !== change.next?.oid) throw Error('Reviewed blob changed.')
        }
        input += record(change, zero)
      }
      records += input
      await isolated(['-c', 'core.ignoreCase=false', 'update-index', '-z', '--index-info'], input)
      const tree = (await isolated(['write-tree'])).toString().trim()
      // A staged file-to-directory conversion can already have removed the
      // ancestor from the index, but not from the parent commit. Check the
      // actual tree delta before it can become reachable.
      if (parent) {
        const delta = fields(await git([
          'diff-tree', '-r', '-z', '--name-only', '--no-renames', '--no-ext-diff', '--no-textconv',
          '--ignore-submodules=none', parent, tree,
        ]))
        const requested = new Set(group.paths)
        if (delta.length !== requested.size || delta.some((path) => !requested.has(path)))
          throw Error('Commit would change files outside the reviewed group.')
      }
      const result = await git([
        ...who.args, '-c', 'commit.gpgSign=false', '-c', 'i18n.commitEncoding=UTF-8',
        'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-F', '-',
      ], group.message + '\n')
      parent = result.toString().trim()
      commits.push(`${group.id}: ${parent}`)
    }

    // Git's index.lock excludes other cooperating writers. Merge only the
    // selected records into a copy, retaining every unrelated staged entry.
    if (repo.stat) await copyFile(index, lock, constants.COPYFILE_EXCL)
    else {
      const empty = join(temp, 'empty')
      await (await executable(ws, 'git', empty))(['read-tree', '--empty'])
      await copyFile(empty, lock, constants.COPYFILE_EXCL)
    }
    locked = true
    const pending = await executable(ws, 'git', lock)
    await pending(['-c', 'core.ignoreCase=false', 'update-index', '-z', '--index-info'], records)
    const current = await review(ws, groups)
    if (current.fingerprint !== reviewed.fingerprint || (await identity(git)).detail !== who.detail)
      throw Error('Stale commit: checkout, index, files or author changed during approval.')

    // Once publication begins cancellation must not interrupt between the ref
    // CAS and the index rename. A failed rename rolls the ref back by CAS too.
    const publish = await executable(new Workspace(ws.root, { ...ws.req, signal: new AbortController().signal }), 'git')
    ws.signal.throwIfAborted()
    await publish([...who.args, 'update-ref', '--no-deref', '-m', 'Torque: commit', ref, parent, head || zero])
    try {
      await rename(lock, index)
      locked = false
    } catch (error) {
      await publish([...who.args, 'update-ref', '--no-deref', ref, head || zero, parent])
      throw error
    }
    return { text: `Created local commits:\n${commits.join('\n')}` }
  } finally {
    if (locked) await unlink(lock)
    await rm(temp, { recursive: true, force: true })
  }
}

export async function commitTools(req: DirectRequest): Promise<Toolbox> {
  req.signal.throwIfAborted()
  if (!isAbsolute(req.cwd)) throw Error('Expected an absolute checkout path.')
  const root = await realpath(req.cwd)
  if (root === parse(root).root || !(await stat(root)).isDirectory()) throw Error('Select a checkout directory.')
  const ws = new Workspace(root, req)
  return {
    tools: [
      ws.tool('git_commit_overview', 'List public, non-ignored changes available for local commits.', z.strictObject({}), () => overview(ws)),
      ws.tool('git_commit_diff', 'Preview exact changes from HEAD for these files, including untracked files. Source defaults to worktree; index selects staged edits only.', selection, async (input) => {
        const { detail } = await review(ws, [{ id: 'preview', message: 'Preview', ...input }])
        return { text: detail }
      }),
      ws.tool('git_commit', 'Request user approval for exact local commits. Give each group a unique id, message and distinct file paths. dependsOn lists prerequisite group ids. Source defaults to worktree; use index for partially staged files. Never pushes.', plan, ({ groups }) => commit(ws, ordered(groups)), false),
    ],
  }
}
