import { realpath, rmdir } from 'node:fs/promises'
import { dirname, normalize, resolve } from 'node:path'
import type { Change, GitState, Tree } from '../types.ts'
import { hasPrivateKey, reserve, sensitive, statIfPresent, validate } from './files.ts'
import { fields, git, github, origin, root, text, transfer } from './process.ts'

export { listFiles, readFile } from './files.ts'
export { snapshot, restore, type Snapshot } from './handoff.ts'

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

async function changes(cwd: string) {
  const rows = fields(await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']))
  const result: Change[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const change: Change = { path: row.slice(3), index: row[0], work: row[1] }
    if (/[RC]/.test(row.slice(0, 2))) change.from = rows[++i]
    if (sensitive(change.path)) change.protected = true
    result.push(change)
  }
  return result
}

export async function state(cwd: string): Promise<GitState> {
  const top = await root(cwd)
  const [branch, head, remote, worktrees, status] = await Promise.all([
    text(top, ['symbolic-ref', '--short', '-q', 'HEAD'], { allow: [1] }),
    text(top, ['rev-parse', '--verify', '-q', 'HEAD'], { allow: [1] }),
    origin(top),
    trees(top),
    changes(top),
  ])
  return { root: top, branch: branch || 'HEAD', head, remote: github(remote), trees: worktrees, changes: status }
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
  const safe = [...paths].filter((file) => !sensitive(file))
  if (!safe.length) return ''
  const args = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--', ...safe]
  const [index, work] = await Promise.all([
    git(top, ['diff', '--cached', ...args], { literal: true }),
    git(top, ['diff', ...args], { literal: true }),
  ])
  if (hasPrivateKey(index) || hasPrivateKey(work)) throw new Error('Private keys cannot be previewed.')
  return index.toString() + work.toString()
}

export async function stage(cwd: string, paths: string[], staged: boolean): Promise<void> {
  if (!paths.length) return
  const top = await root(cwd)
  const selected = new Set(paths)
  for (const file of selected) {
    validate(file)
    if (staged && sensitive(file)) throw new Error('Sensitive files must be managed separately.')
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

export async function commit(cwd: string, message: string): Promise<string> {
  if (!message.trim()) throw new Error('Enter a commit message.')
  const staged = fields(
    await git(cwd, ['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=ACMRT', '-z'])
  )
  if (staged.some(sensitive)) throw new Error('Unstage environment files or private keys before committing.')
  await git(cwd, ['commit', '-F', '-'], { input: message })
  return text(cwd, ['rev-parse', 'HEAD'])
}

export async function push(cwd: string, token?: string): Promise<void> {
  await transfer(cwd, 'push', token)
}
