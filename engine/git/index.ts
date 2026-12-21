import { realpath, rmdir } from 'node:fs/promises'
import { dirname, normalize, resolve } from 'node:path'
import type { Change, Commit, GitState, Incoming, Tree } from '../types.ts'
import { hasPrivateKey, remove, reserve, sensitive, statIfPresent, validate } from './files.ts'
import { fields, git, github, origin, root, text, transfer, type Author } from './process.ts'
import { privatePath } from './safety.ts'

export { listFiles, readFile, searchFiles } from './files.ts'
export { snapshot, restore, type Snapshot } from './handoff.ts'
export type { Author } from './process.ts'

async function trees(cwd: string) {
  const result: Tree[] = []
  let tree: Tree | undefined
  for (const line of fields(await git(cwd, ['worktree', 'list', '--porcelain', '-z']))) {
    if (line.startsWith('worktree ')) {
      tree = { path: normalize(line.slice(9)), branch: '', head: '' }
      result.push(tree)
    } else if (tree) {
      if (line.startsWith('HEAD ')) tree.head = line.slice(5).replace(/^0+$/, '')
      if (line.startsWith('branch ')) tree.branch = line.slice(7).replace(/^refs\/heads\//, '')
      if (line === 'detached') {
        tree.detached = true
        tree.branch = 'HEAD'
      }
      if (line === 'locked' || line.startsWith('locked ')) tree.locked = true
    }
  }
  return result
}

// Files omitted from a first private push must not sneak into the next
// automatic commit or a bulk stage simply because the folder now has Git.
function protectedPath(path: string) {
  return sensitive(path) || privatePath(path)
}

async function changes(cwd: string) {
  const rows = fields(await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']))
  const result: Change[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const change: Change = { path: row.slice(3), index: row[0], work: row[1] }
    if (/[RC]/.test(row.slice(0, 2))) change.from = rows[++i]
    if (protectedPath(change.path)) change.protected = true
    result.push(change)
  }
  return result
}

// '' on a detached HEAD.
export function current(cwd: string) {
  return text(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'], { allow: [1] })
}

// Unlike tip(), this does not enumerate untracked files in the checkout.
export function headCommit(cwd: string) {
  return text(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], { allow: [1] })
}

/** The commit a checkout is on, '' before its first, and whether anything a
 * handoff would carry is uncommitted. */
export async function tip(cwd: string) {
  const top = await root(cwd)
  const [head, status] = await Promise.all([headCommit(top), changes(top)])
  return { head, dirty: status.some((change) => !change.protected) }
}

/** Whether this repository has a commit. Only a full object name reaches Git. */
export async function hasCommit(cwd: string, commit: string) {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return false
  return !!(await text(cwd, ['rev-parse', '--verify', '-q', `${commit}^{commit}`], { allow: [1, 128] }))
}

export async function state(cwd: string): Promise<GitState> {
  const top = await root(cwd)
  const [branch, head, remote, worktrees, status] = await Promise.all([
    current(top),
    headCommit(top),
    origin(top),
    trees(top),
    changes(top),
  ])
  return { root: top, branch: branch || 'HEAD', head, remote: github(remote), trees: worktrees, changes: status }
}

// Compare with the local base branch, else with its copy of origin. Only an
// exact, existing ref name ever reaches the revision parser.
async function baseRef(cwd: string, base: string) {
  for (const ref of [`refs/heads/${base}`, `refs/remotes/origin/${base}`]) {
    const found = await git(cwd, ['show-ref', '--verify', '--hash', '--', ref], { allow: [1, 128] })
    if (found.length) return { tip: found.toString().trim(), local: ref.startsWith('refs/heads/') }
  }
}

// The newest commits of a checkout that has at least one, and how far it is
// from the branch a merge or pull request would target.
export async function history(cwd: string, base: string) {
  const target = base ? await baseRef(cwd, base) : undefined
  const ref = target?.tip
  const [log, counts, unmerged] = await Promise.all([
    text(cwd, ['log', '-n', '50', '--no-show-signature', '--format=%H%x1f%an%x1f%at%x1f%s', 'HEAD', '--']),
    ref ? text(cwd, ['rev-list', '--left-right', '--count', `${ref}...HEAD`, '--']) : '',
    ref ? text(cwd, ['rev-list', '-n', '50', `${ref}..HEAD`, '--']) : '',
  ])
  const [behind = 0, ahead = 0] = counts ? counts.split('\t').map(Number) : []
  const fresh = new Set(unmerged.split('\n'))
  const commits: Commit[] = []
  for (const line of log ? log.split('\n') : []) {
    const [id, author, at, ...subject] = line.split('\x1f')
    commits.push({ id, subject: subject.join('\x1f'), author, at: Number(at) * 1000, ahead: fresh.has(id) })
  }
  return { ahead, behind, commits, localTip: behind && target?.local ? target.tip : '' }
}

export async function checkout(repo: string, destination: string, token?: string): Promise<string> {
  const url = `https://github.com/${repo}.git`
  if (!repo || github(url) !== repo) throw new Error('Expected a GitHub owner/repository name.')
  const path = resolve(destination)
  const existing = await statIfPresent(path)
  if (existing) {
    if (existing.isDirectory() && (await statIfPresent(resolve(path, '.git')))) {
      const top = await realpath(path)
      if ((await realpath(await root(top))) === top && github(await origin(top))?.toLowerCase() === repo.toLowerCase())
        return top
    }
    throw new Error('Checkout destination already exists and is not a matching repository.')
  }
  const target = await reserve(process.cwd(), path)
  try {
    await git(dirname(target), ['clone', '--no-recurse-submodules', '--', url, target], { token, isolated: true })
    return target
  } catch (error) {
    // Only remove an empty reservation; never delete someone else's files.
    await rmdir(target).catch(() => {})
    throw error
  }
}

async function checkBranch(cwd: string, branch: string) {
  if (!branch || branch.startsWith('-') || branch === 'HEAD') throw new Error('Invalid branch name.')
  await git(cwd, ['check-ref-format', `refs/heads/${branch}`])
}

export async function attachBranch(cwd: string, branch: string) {
  await checkBranch(cwd, branch)
  if (await text(cwd, ['symbolic-ref', '--quiet', 'HEAD'], { allow: [1] }))
    throw Error('This worktree already has a branch.')
  // Create at the current commit, without resetting an existing branch or changing trees.
  await git(cwd, ['switch', '--no-track', '-c', branch], { isolated: true })
}

export async function createTree(cwd: string, branch: string, destination: string, base?: string): Promise<string> {
  await checkBranch(cwd, branch)
  const existing = await text(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`], { allow: [1] })
  if (existing && base) throw new Error('A branch with this name already exists. Omit the base to check it out.')
  const start = existing
    ? branch
    : await text(cwd, ['rev-parse', '--verify', '--end-of-options', `${base || 'HEAD'}^{commit}`])
  const target = await reserve(cwd, destination)
  try {
    await git(cwd, ['worktree', 'add', ...(existing ? [] : ['-b', branch]), '--', target, start])
    return target
  } catch (error) {
    await rmdir(target).catch(() => {})
    throw error
  }
}

export async function removeTree(cwd: string, path: string): Promise<void> {
  const target = await realpath(resolve(cwd, path))
  const linked = (await trees(cwd)).slice(1).find((tree) => resolve(tree.path) === target)
  if (!linked || linked.locked) throw new Error('Only an unlocked linked worktree can be removed.')
  await git(cwd, ['worktree', 'remove', '--', target])
}

export async function diff(cwd: string, path?: string): Promise<string> {
  const top = await root(cwd)
  if (path) validate(path)
  const paths = new Set<string>()
  for (const change of await changes(top)) {
    if (path && change.path !== path && change.from !== path && !change.path.startsWith(`${path}/`)) continue
    if (change.index === '?') continue
    paths.add(change.path)
    if (change.from) paths.add(change.from)
  }
  const safe = [...paths].filter((file) => !protectedPath(file))
  if (!safe.length) return ''
  const args = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--', ...safe]
  const [index, work] = await Promise.all([
    git(top, ['diff', '--cached', ...args], { literal: true }),
    git(top, ['diff', ...args], { literal: true }),
  ])
  if (hasPrivateKey(index) || hasPrivateKey(work)) throw new Error('Private keys cannot be previewed.')
  return index.toString() + work.toString()
}

// One commit against its first parent, with the same exclusions as `diff`.
export async function show(cwd: string, commit: string, path?: string): Promise<{ title: string; diff: string }> {
  if (!/^[a-f\d]{7,64}$/.test(commit)) throw new Error('Choose a commit of this checkout.')
  if (path) validate(path)
  const top = await root(cwd)
  const id = await text(top, ['rev-parse', '--verify', '-q', '--end-of-options', `${commit}^{commit}`], {
    allow: [1],
  })
  if (!id) throw new Error('Choose a commit of this checkout.')
  const scope = ['--no-show-signature', '--no-renames', '--diff-merges=first-parent', '--format=']
  const [title, names] = await Promise.all([
    text(top, ['show', '-s', '--no-show-signature', '--format=%s', id, '--']),
    git(top, ['show', ...scope, '--name-only', '-z', id, '--']),
  ])
  const touched = fields(names).filter(Boolean)
  const safe = touched.filter((file) => !protectedPath(file) && (!path || file === path || file.startsWith(`${path}/`)))
  if (!safe.length) return { title, diff: '' }
  // Name the files only when some are withheld: a large commit would not fit in argv.
  const only = safe.length < touched.length ? safe : []
  const patch = await git(top, ['show', ...scope, '--no-ext-diff', '--no-textconv', '--no-color', id, '--', ...only], {
    literal: true,
  })
  if (hasPrivateKey(patch)) throw new Error('Private keys cannot be previewed.')
  return { title, diff: patch.toString() }
}

// What `git add` may take without a review: never secrets, nested repositories
// or names that could address Git metadata.
async function pending(top: string) {
  const paths: string[] = []
  for (const change of await changes(top)) {
    if (change.work === ' ' || change.protected || change.path.endsWith('/')) continue
    try {
      validate(change.path)
    } catch {
      continue
    }
    if (!(await statIfPresent(resolve(top, change.path)))?.isDirectory()) paths.push(change.path)
  }
  return paths
}

export async function stageAll(cwd: string, staged: boolean): Promise<void> {
  const top = await root(cwd)
  if (!staged) {
    await git(top, ['reset', '-q'])
    return
  }
  const paths = await pending(top)
  if (paths.length)
    await git(top, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
      literal: true,
      input: paths.join('\0') + '\0',
    })
}

// Tracked files return to HEAD in both layers; an untracked file is deleted.
export async function discard(cwd: string, path: string): Promise<void> {
  validate(path)
  const top = await root(cwd)
  const change = (await changes(top)).find((c) => c.path === path)
  if (!change) throw new Error('This file has no pending changes.')
  if (change.protected || (change.from && protectedPath(change.from)))
    throw new Error('Sensitive files must be managed separately.')
  if (change.index === '?') return remove(top, path)
  const head = await text(top, ['rev-parse', '--verify', '-q', 'HEAD'], { allow: [1] })
  await git(
    top,
    [
      ...(head ? ['restore', '--source=HEAD', '--staged', '--worktree'] : ['rm', '-q', '-f']),
      '--pathspec-from-file=-',
      '--pathspec-file-nul',
    ],
    { literal: true, input: [path, ...(change.from ? [change.from] : [])].join('\0') + '\0' }
  )
}

export async function stage(cwd: string, paths: string[], staged: boolean): Promise<void> {
  if (!paths.length) return
  const top = await root(cwd)
  const selected = new Set(paths)
  for (const file of selected) {
    validate(file)
    if (staged && protectedPath(file)) throw new Error('Sensitive files must be managed separately.')
    if (staged && (await statIfPresent(resolve(top, file)))?.isDirectory())
      throw new Error('Select individual files to stage.')
  }
  if (!staged) {
    for (const change of await changes(top)) {
      if (change.from && change.index === 'R' && selected.has(change.path)) selected.add(change.from)
    }
  }
  const args = staged ? ['add', '-A'] : ['reset', '-q']
  await git(top, [...args, '--pathspec-from-file=-', '--pathspec-file-nul'], {
    literal: true,
    input: [...selected].join('\0') + '\0',
  })
}

// Sign with the supplied identity only when Git has none configured: never
// override the author a user chose for this repository.
async function signature(cwd: string, author?: Author) {
  return author && !(await text(cwd, ['config', '--get', 'user.email'], { allow: [1] })) ? author : undefined
}

export async function commit(cwd: string, message: string, author?: Author): Promise<string> {
  if (!message.trim()) throw new Error('Enter a commit message.')
  const staged = fields(
    await git(cwd, ['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=ACMRT', '-z'])
  )
  if (staged.some(protectedPath)) throw new Error('Unstage private files before committing.')
  await git(cwd, ['commit', '-F', '-'], { input: message, author: await signature(cwd, author) })
  return text(cwd, ['rev-parse', 'HEAD'])
}

// Commit what is staged, staging every pending change first when `everything`
// is set or the index is empty. Nothing to commit is not an error here.
export async function commitAll(cwd: string, message: string, author?: Author, everything = true) {
  const top = await root(cwd)
  const count = async () => fields(await git(top, ['diff', '--cached', '--name-only', '--no-renames', '-z'])).length
  let files = everything ? 0 : await count()
  if (!files) {
    await stageAll(top, true)
    files = await count()
  }
  if (files) return { id: await commit(top, message, author), files }
}

// Runs in the checkout that has the target branch checked out. A conflict
// leaves that checkout exactly as it was.
export async function merge(cwd: string, branch: string, author?: Author): Promise<void> {
  await checkBranch(cwd, branch)
  try {
    await git(cwd, ['merge', '--no-edit', `refs/heads/${branch}`], { author: await signature(cwd, author) })
  } catch (error) {
    if (!(await text(cwd, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], { allow: [1] }))) throw error
    await git(cwd, ['merge', '--abort'])
    throw new Error(`${branch} conflicts with the project folder, so nothing was merged.`)
  }
}

// Unlike landing a conversation, updating it must not stage anything, switch
// branches or resolve a moving ref after the user has reviewed its commits.
export async function mergeIncoming(cwd: string, branch: string, head: string, update: Incoming, author: Author) {
  const dir = await text(cwd, ['rev-parse', '--absolute-git-dir'])
  for (const marker of ['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_LOG']) {
    if (await statIfPresent(resolve(dir, marker))) throw Error('Finish the Git operation in this checkout before updating.')
  }
  const { source, tip } = update
  if (!(await hasCommit(cwd, tip)) || !/^[a-f0-9]{40,64}$/.test(head) ||
      !(await text(cwd, ['merge-base', head, tip], { allow: [1] })))
    throw Error('These branches have no common history. No changes were made.')
  const identity = await signature(cwd, author)
  const status = await state(cwd)
  if (status.branch !== branch || branch === 'HEAD' || status.head !== head)
    throw Error('The checkout changed. Review the latest commits before updating.')
  if (status.changes.some(change => change.index !== '?' || !change.protected))
    throw Error('Commit or stash your changes before updating this checkout.')
  try {
    await git(cwd, ['merge', '--no-edit', '--no-autostash', '--no-overwrite-ignore', '--no-squash', '--commit',
      update.ahead ? '--ff' : '--ff-only', '-m', `Merge ${source} into ${branch}`, '--', tip],
      { isolated: true, author: identity })
  } catch (error) {
    const pending = await text(cwd, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], { allow: [1] })
    if (pending !== tip) throw error
    const conflicts = await text(cwd, ['diff', '--name-only', '--diff-filter=U', '--'])
    await git(cwd, ['merge', '--abort'], { isolated: true })
    if (!conflicts) throw error
    throw Error(`${source} conflicts with ${branch}. The update was cancelled; your worktree is unchanged.`)
  }
}

export async function push(cwd: string, token?: string): Promise<void> {
  await transfer(cwd, 'push', token)
}
