import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, mkdtemp, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, parse, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { entryStat, sensitive, statIfPresent, validate, workingFile } from './files.ts'
import { fields, git, github, GitError, MiB, text, type Author } from './process.ts'
import { generated, generatedDirectories, hasCredentials, privatePath } from './safety.ts'

const isolated = { isolated: true }
const clean = { ...isolated, clean: true }
const local = '--git-dir=.git'
const stale = 'The project changed since review. Review the files and branch again before publishing.'
const limit = 96 * MiB
const limitError = 'This project exceeds the 96 MiB safety scan. Reduce it or publish it manually with Git.'
const ignores = [
  ...generatedDirectories.map((dir) => `${dir}/`),
  '.DS_Store', 'Thumbs.db', '*.log', '*.pyc', '.svn/', '.hg/', '.pnpm-store/', '.pytest_cache/',
  '.env', '.env.*', '.env-*', '.envrc', '*.env', '.dev.vars*', '.npmrc', '.netrc', '.git-credentials',
  '.aws/', '.azure/', '.kube/', '.ssh/', '.gnupg/', '.docker/', '.vault/', '*.pem', '*.key', '*.p12', '*.pfx',
  'id_rsa', 'id_ed25519', 'credentials.json', 'secrets.json', '*.db', '*.sqlite', '*.sqlite3', '*.tfstate',
]
const excludes = ignores.map((pattern) => `--exclude=${pattern}`)

export type PublishPlan = { branch: string; head: string; files: string[]; excluded: string[]; fingerprint: string }
type Checkout = { top: string; dir: string; branch: string; head: string; dev: number; ino: number }

// Always address this directory's .git explicitly. A checkout in a parent
// folder is neither a reason to skip initialization nor a source of history.
async function project(cwd: string, initialize: boolean) {
  if (!isAbsolute(cwd)) throw new Error('Choose a project folder with an absolute path.')
  const top = await realpath(cwd)
  if (top === parse(top).root || top === homedir() || /(^|[\\/])\.git([\\/]|$)/i.test(top))
    throw new Error('Choose a project folder, not a home directory, volume or Git metadata.')
  const dir = join(top, '.git')
  const metadata = await statIfPresent(dir)
  if (!metadata && initialize) {
    if (await statIfPresent(join(top, 'HEAD')) && await statIfPresent(join(top, 'objects')))
      throw new Error('Select a working folder, not a bare Git repository.')
    // Prepare privately and install the complete .git at once. Never follow a
    // project-provided info/exclude link or append to an existing checkout.
    const temp = await mkdtemp(join(top, '.torque-init-'))
    try {
      await git(temp, ['init', '--quiet', '--template=', '--initial-branch=main'], clean)
      const source = join(temp, '.git')
      const info = join(source, 'info')
      if (!(await statIfPresent(info))) await mkdir(info)
      if (!(await statIfPresent(info))?.isDirectory()) throw new Error('Unsafe Git exclude directory.')
      await writeFile(join(info, 'exclude'), ignores.join('\n') + '\n', { flag: 'wx' })
      await rename(source, dir)
    } catch (error) {
      if (error instanceof GitError && error.message.includes('ENOENT')) throw new Error('Install Git to set up sync.')
      throw error
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  } else if (!metadata?.isDirectory()) {
    throw new Error('Select the main Git checkout, not a linked worktree or redirected .git folder.')
  }
  const [root, common, format] = (await text(top, [
    local, 'rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir', '--show-object-format',
  ], isolated)).split('\n')
  if (!root || !common || relative(top, root) || relative(dir, common) || format !== 'sha1')
    throw new Error('Use a standalone GitHub-compatible checkout rooted in this project folder.')
  return top
}

export async function initializeGit(cwd: string): Promise<void> {
  await project(cwd, true)
}

async function checkOrigin(top: string, url?: string) {
  const [origin, tracking, config] = await Promise.all([
    git(top, [local, 'remote', 'get-url', '--all', 'origin'], { ...isolated, allow: [2] }),
    git(top, [local, 'for-each-ref', '--count=1', 'refs/remotes/origin/'], isolated),
    git(top, [local, 'config', '-z', '--get-regexp', '^(remote\\.origin\\.|url\\..*\\.(push)?insteadof$)'], {
      ...isolated, allow: [1],
    }),
  ])
  const settings = fields(config)
  if (origin.length || tracking.length || settings.some((row) => row.startsWith('remote.origin.')))
    throw new Error('This project already has an origin. Connect it instead of publishing a new repository.')
  // Before an origin exists there is no remote on which to run get-url --push.
  // Refuse matching rewrite prefixes from any config scope, even for future pushes.
  if (url && settings.some((row) => url.startsWith(row.slice(row.indexOf('\n') + 1))))
    throw new Error('Remove Git URL rewrites or custom origin settings before publishing to GitHub.')
}

async function checkout(cwd: string, init: boolean, url?: string): Promise<Checkout> {
  const top = await project(cwd, init)
  const dir = join(top, '.git')
  const [metadata, objects, ref, head] = await Promise.all([
    statIfPresent(dir), statIfPresent(join(dir, 'objects')),
    text(top, [local, 'symbolic-ref', '--quiet', 'HEAD'], { ...isolated, allow: [1] }),
    text(top, [local, 'rev-parse', '--verify', '--quiet', 'HEAD'], { ...isolated, allow: [1] }),
    checkOrigin(top, url),
  ])
  if (!metadata?.isDirectory() || !objects?.isDirectory()) throw new Error('Unsafe Git metadata or object directory.')
  if (!/^refs\/heads\/[^-]/.test(ref) || hasCredentials(ref))
    throw new Error('Switch to a named local branch before publishing.')
  if (!head) {
    const index = await statIfPresent(join(dir, 'index'))
    if (index && (!index.isFile() || index.nlink !== 1)) throw new Error('Unsafe Git index.')
    if ((await git(top, [local, 'ls-files', '--cached', '-z'], isolated)).length)
      throw new Error('Commit or unstage your staged files before publishing an initial commit.')
  }
  return { top, dir, branch: ref.slice('refs/heads/'.length), head, dev: metadata.dev, ino: metadata.ino }
}

// No credentials ever enter a process configured by this checkout. Even a
// malicious receivepack, proxy, credential helper, hook or URL rewrite cannot
// run in this private repository. Only immutable Git objects are shared.
async function scratch<T>(state: Checkout, run: (dir: string, options: typeof clean & { objects: string }) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'torque-publish-'))
  try {
    await git(dir, ['init', '--quiet', '--template=', '--initial-branch=main'], clean)
    return await run(dir, { ...clean, objects: join(state.dir, 'objects') })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function blocked(path: string) {
  return sensitive(path) || privatePath(path) || /(^|\/)\.gitmodules$/i.test(path)
}

async function history(state: Checkout) {
  return scratch(state, async (dir, options) => {
    // Inspect every reachable revision, not just HEAD. In particular, removing
    // a key in a later commit does not remove it from the upload.
    const { head } = state
    const changes = fields(await git(dir, [
      'log', '--format=', '--root', '-m', '-r', '--raw', '--no-renames', '-z', head, '--',
    ], options))
    for (let i = 0; i < changes.length; i += 2) {
      const path = changes[i + 1]
      if (!path || !/^:(?:000000|100644|100755) (?:000000|100644|100755) /.test(changes[i]) || blocked(path))
        throw new Error('Remove private paths, symlinks or submodules from the branch history before publishing.')
      validate(path)
    }
    const input = await git(dir, ['rev-list', '--objects', '--no-object-names', head, '--'], options)
    const data = await git(dir, ['cat-file', '--batch', '--buffer'], { ...options, input, limit, limitError })
    if (hasCredentials(data.toString('latin1')))
      throw new Error('Credentials detected in committed history. Remove them from history before publishing.')
    return fields(await git(dir, ['ls-tree', '-rz', '--name-only', head], options))
  })
}

type Capture = (path: string, bytes: Buffer, executable: boolean) => Promise<void>

async function review(state: Checkout, capture?: Capture): Promise<PublishPlan> {
  const { top, branch, head } = state
  const hash = createHash('sha256').update(JSON.stringify(state))
  const files: string[] = []
  const excluded: string[] = []
  if (head) return { branch, head, files: await history(state), excluded, fingerprint: hash.digest('hex') }

  // Also apply our defaults when importing an existing unborn repository.
  // Honor nested .gitignores, local excludes and global ignores; never edit them.
  const args = [local, 'ls-files', '--others', '--exclude-standard', '-z', ...excludes]
  const [listed, ignored] = await Promise.all([
    git(top, args, isolated), git(top, [...args, '--ignored', '--directory'], isolated),
  ])
  const omitted = new Set(fields(ignored))
  const directories = new Map<string, boolean>()
  let remaining = limit
  for (const path of fields(listed)) {
    if (path.endsWith('/') || blocked(path)) {
      omitted.add(path)
      continue
    }
    validate(path)
    const parts = path.split('/')
    let parent = ''
    let skip = false
    for (const part of parts.slice(0, -1)) {
      parent += `${part}/`
      if (!directories.has(parent))
        directories.set(parent, generated.test(part) || !!(await statIfPresent(join(top, parent, '.git'))))
      if (directories.get(parent)) {
        omitted.add(parent)
        skip = true
        break
      }
    }
    if (skip) continue
    const stat = await entryStat(top, path)
    if (!stat?.isFile() || stat.nlink !== 1) {
      omitted.add(path)
      continue
    }
    if (stat.size > remaining) throw new Error(limitError)
    const { buffer, executable } = await workingFile(top, path, remaining)
    if (hasCredentials(buffer.toString('latin1'))) {
      omitted.add(path)
      continue
    }
    remaining -= buffer.length
    hash.update(JSON.stringify([path, executable, buffer.length])).update(buffer)
    files.push(path)
    if (capture) await capture(path, buffer, executable)
  }
  for (const path of omitted) excluded.push(path)
  if (files.some(hasCredentials) || excluded.some(hasCredentials))
    throw new Error('Rename files containing credentials in their names before reviewing this project.')
  return { branch, head, files, excluded, fingerprint: hash.digest('hex') }
}

export async function planPublish(cwd: string): Promise<PublishPlan> {
  return review(await checkout(cwd, true))
}

async function initialCommit(state: Checkout, plan: PublishPlan, dir: string, author: Author, url: string) {
  const options = { ...clean, objects: join(state.dir, 'objects'), author }
  const records: string[] = []
  // The bytes checked for secrets and fingerprinted are the exact bytes passed
  // to Git. No add, clean filters, attributes or mutable pathspecs intervene.
  const current = await review(state, async (path, input, executable) => {
    const oid = await text(dir, ['hash-object', '-w', '--no-filters', '--stdin'], { ...options, input })
    records.push(`${executable ? '100755' : '100644'} ${oid}\t${path}\0`)
  })
  if (!isDeepStrictEqual(current, plan)) throw new Error(stale)
  await git(dir, ['read-tree', '--empty'], options)
  if (records.length) await git(dir, ['update-index', '-z', '--index-info'], { ...options, input: records.join('') })
  const tree = await text(dir, ['write-tree'], options)
  const head = await text(dir, ['commit-tree', tree, '-m', 'Initial commit'], options)
  const index = join(state.dir, 'index')
  const lock = index + '.lock'
  const ref = `refs/heads/${state.branch}`
  await copyFile(join(dir, '.git', 'index'), lock, constants.COPYFILE_EXCL)
  let locked = true
  try {
    if (!isDeepStrictEqual(await checkout(state.top, false, url), state)) throw new Error(stale)
    await git(state.top, [local, 'update-ref', '--no-deref', ref, head, '0'.repeat(40)], { ...isolated, author })
    try {
      await rename(lock, index)
      locked = false
    } catch (error) {
      await git(state.top, [local, 'update-ref', '--no-deref', '-d', ref, head], isolated)
      throw error
    }
  } finally {
    if (locked) await unlink(lock)
  }
  return head
}

export async function publishBranch<Reservation, Result>(
  cwd: string,
  plan: PublishPlan,
  fullName: string,
  token: string,
  author: Author,
  reserve: () => Promise<Reservation>,
  verify: (reservation: Reservation) => Promise<Result>
): Promise<Result> {
  const url = `https://github.com/${fullName}.git`
  if (github(url) !== fullName) throw new Error('Expected a credential-free HTTPS GitHub repository.')
  const state = await checkout(cwd, false, url)
  if (!isDeepStrictEqual(await review(state), plan)) throw new Error(stale)
  const reservation = await reserve()
  return scratch(state, async (dir, options) => {
    const ref = `refs/heads/${state.branch}`
    const head = state.head || await initialCommit(state, plan, dir, author, url)
    // Initial import can take time. Revalidate the private repository by ID
    // immediately before authenticated transport, not just at creation time.
    const repo = await verify(reservation)
    const refs = (await git(dir, ['ls-remote', '--refs', url], { ...options, token })).toString().trimEnd()
    if (refs && (!state.head || refs !== `${head}\t${ref}`))
      throw new Error('The GitHub repository already contains other work. Nothing was pushed; connect it manually.')
    const committed = { ...state, head }
    if (!isDeepStrictEqual(await checkout(state.top, false, url), committed)) throw new Error(stale)
    // Push a pinned object, never a ref that could advance during the upload.
    // On a retry after a lost response, an exact match needs no second push.
    if (!refs) await git(dir, [
      'push', '--no-follow-tags', '--no-recurse-submodules', url, `${head}:${ref}`,
    ], { ...options, token })
    if (!isDeepStrictEqual(await checkout(state.top, false, url), committed)) throw new Error(stale)
    await git(state.top, [local, 'remote', 'add', 'origin', url], isolated)
    await git(state.top, [local, 'update-ref', '--no-deref', `refs/remotes/origin/${state.branch}`, head, '0'.repeat(40)], {
      ...isolated, author,
    })
    return repo
  })
}
