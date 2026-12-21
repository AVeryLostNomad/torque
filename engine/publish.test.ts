import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as processGit from './git/process.ts'
import { initializeGit, planPublish, publish, revalidatePublish, type PendingPublish } from './publish.ts'

const clean = { clean: true, isolated: true, author: { name: 'Sample', email: 'sample@example.org' } }
const run = processGit.git
const owner = { login: 'sample', id: 45 }
const token = 'synthetic-test-only'
const url = 'https://github.com/sample/clock.git'
const cleanup: Array<() => unknown> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

async function folder() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'torque-publish-test-')))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function git(dir: string, ...args: string[]) {
  return (await run(dir, args, clean)).toString().trimEnd()
}

// GitHub REST terminates in-process. The only transport is a local bare
// repository, with no authentication or URL rewrite rules installed in Git.
async function service() {
  const bare = await folder()
  await git(bare, 'init', '--bare', '--template=', '-b', 'main')
  const state = {
    bare, pending: undefined as PendingPublish | undefined,
    row: { id: 123, owner, full_name: 'sample/clock', private: true, visibility: 'private', default_branch: 'main' },
    status: 201, creates: 0, pushes: 0, fail: '',
    remember(pending: PendingPublish) { state.pending = pending },
  }
  let guarded = false
  const transport = spyOn(processGit, 'git').mockImplementation(async (cwd, args, options) => {
    guarded = true
    if (!options?.token) return run(cwd, args, options)
    expect(options).toMatchObject({ token, clean: true, isolated: true })
    expect(args).toContain(url)
    expect(args.join(' ')).not.toContain(token)
    expect(['ls-remote', 'push']).toContain(args[0])
    if (args[0] === 'push') {
      state.pushes++
      expect(args.at(-1)).toMatch(/^[a-f0-9]{40}:refs\/heads\//)
      expect(args.some((arg) => arg.startsWith('--force'))).toBe(false)
      if (state.fail === 'before') throw new Error('Offline')
    }
    const result = await run(cwd, args.map((arg) => arg === url ? bare : arg), { ...options, token: undefined })
    if (args[0] === 'push' && state.fail === 'after') throw new Error('Lost response')
    return result
  })
  cleanup.push(() => transport.mockRestore())
  const host: { fetch: typeof fetch } = globalThis
  const api = spyOn(host, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!guarded) throw new Error('Offline transport unavailable')
    const request = new Request(input, init)
    expect(request.headers.get('authorization')).toBe(`Bearer ${token}`)
    if (request.method === 'POST') {
      state.creates++
      expect(request.url).toBe('https://api.github.com/user/repos')
      expect(await request.json()).toEqual({ name: 'clock', auto_init: false, private: true })
      return Response.json(state.status === 201 ? state.row : { sensitive: token }, { status: state.status })
    }
    expect(request.url).toBe('https://api.github.com/repos/sample/clock')
    return Response.json(state.row)
  }) as typeof fetch)
  cleanup.push(() => api.mockRestore())
  return state
}

test('a nested plain folder reviews and publishes only safe files, without adopting its parent or editing ignores', async () => {
  const parent = await folder()
  await git(parent, 'init', '--template=', '-b', 'parent')
  await git(parent, 'commit', '--allow-empty', '-m', 'parent')
  const top = join(parent, 'clock')
  await mkdir(top)
  await mkdir(join(top, 'node_modules'))
  await mkdir(join(top, 'dist'))
  await mkdir(join(top, 'nested'))
  await git(join(top, 'nested'), 'init', '--template=', '-b', 'nested')
  const contents = {
    '.gitignore': 'custom.private\n', 'custom.private': 'ignored', 'main.ts': 'hello',
    'nested/private': 'hidden', 'node_modules/a': 'dependency', 'dist/out': 'generated',
    '.env.local': 'PRIVATE=1', 'notes': '-----BEGIN OPENSSH PRIVATE KEY-----',
    'settings.txt': 'api_key="1234567890abcdef"', 'credentials.json': '{}',
  }
  for (const [name, data] of Object.entries(contents)) await writeFile(join(top, name), data)
  if (process.platform !== 'win32') await symlink('main.ts', join(top, 'link'))
  const plan = await planPublish(top)
  expect(plan).toMatchObject({ branch: 'main', head: '', files: ['.gitignore', 'main.ts'] })
  expect(plan.excluded).toEqual(expect.arrayContaining([
    'custom.private', 'dist/', 'node_modules/', '.env.local', 'notes', 'settings.txt', 'credentials.json', 'nested/',
  ]))
  expect(await git(top, 'ls-files', '--cached')).toBe('')
  expect(await git(top, 'check-ignore', 'dist/out', '.env.local', 'node_modules/a')).toBe('dist/out\n.env.local\nnode_modules/a')
  const remote = await service()
  const repo = await publish(top, 'clock', owner, token, plan, remote)
  expect(repo).toMatchObject({ id: 123, fullName: 'sample/clock', private: true, role: 'owner' })
  expect(await git(remote.bare, 'ls-tree', '-r', '--name-only', 'main')).toBe('.gitignore\nmain.ts')
  expect(await git(remote.bare, 'show', 'main:main.ts')).toBe('hello')
  expect(await git(top, 'log', '-1', '--format=%ae')).toBe('45+sample@users.noreply.github.com')
  expect(await git(top, 'diff', '--cached', '--name-only')).toBe('')
  expect(await readFile(join(top, '.gitignore'), 'utf8')).toBe(contents['.gitignore'])
  expect(await git(top, 'remote', 'get-url', '--push', 'origin')).toBe(url)
  expect((await readFile(join(top, '.git/config'), 'utf8'))).not.toContain(token)
  expect(await git(parent, 'remote')).toBe('')
  expect(await git(parent, 'log', '-1', '--format=%s')).toBe('parent')
})

test('initialization is offline, idempotent and never replaces existing excludes or an unborn index', async () => {
  const top = await folder()
  await initializeGit(top)
  expect(await readdir(top)).toEqual(['.git'])
  expect(await git(top, 'branch', '--list')).toBe('')
  const exclude = join(top, '.git/info/exclude')
  await writeFile(exclude, 'mine\n')
  await initializeGit(top)
  expect(await readFile(exclude, 'utf8')).toBe('mine\n')
  await writeFile(join(top, 'data'), 'staged')
  await git(top, 'add', 'data')
  await writeFile(join(top, 'data'), 'changed')
  await expect(planPublish(top)).rejects.toThrow('unstage')
  expect(await git(top, 'show', ':data')).toBe('staged')
})

test('an empty folder gets one empty commit, and no stray files', async () => {
  const top = await folder()
  const remote = await service()
  await publish(top, 'clock', owner, token, await planPublish(top), remote)
  expect(await git(remote.bare, 'rev-list', '--count', 'main')).toBe('1')
  expect(await git(remote.bare, 'ls-tree', '-r', 'main')).toBe('')
  expect(await readdir(top)).toEqual(['.git'])
})

test('existing history sends only the reviewed branch, never staged files, dirty files, other branches or tags', async () => {
  const top = await folder()
  const remote = await service()
  await git(top, 'init', '--template=', '-b', 'work/topic')
  await git(top, 'commit', '--allow-empty', '-m', 'start')
  await git(top, 'tag', '-a', 'local-only', '-m', 'local')
  await git(top, 'branch', 'other')
  await writeFile(join(top, 'data'), 'committed')
  await git(top, 'add', 'data')
  await git(top, 'commit', '-m', 'work')
  await writeFile(join(top, 'data'), 'staged')
  await git(top, 'add', 'data')
  await writeFile(join(top, 'data'), 'dirty')
  await writeFile(join(top, 'other'), 'untracked')
  const index = await readFile(join(top, '.git/index'))
  const plan = await planPublish(top)
  expect(plan.files).toEqual(['data'])
  expect(plan.head).toBe(await git(top, 'rev-parse', 'HEAD'))
  const repo = await publish(top, 'clock', owner, token, plan, remote)
  expect(repo.defaultBranch).toBe('work/topic')
  expect(await git(remote.bare, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/work/topic')
  expect(await git(remote.bare, 'show', 'work/topic:data')).toBe('committed')
  expect(await git(remote.bare, 'rev-list', '--count', 'work/topic')).toBe('2')
  expect(await readFile(join(top, '.git/index'))).toEqual(index)
  expect(await git(top, 'show', ':data')).toBe('staged')
  expect(await readFile(join(top, 'data'), 'utf8')).toBe('dirty')
})

test('a deleted credential in committed history is still blocked', async () => {
  const top = await folder()
  await git(top, 'init', '--template=', '-b', 'main')
  await writeFile(join(top, 'data'), '-----BEGIN OPENSSH PRIVATE KEY-----')
  await git(top, 'add', 'data')
  await git(top, 'commit', '-m', 'bad')
  await git(top, 'rm', 'data')
  await git(top, 'commit', '-m', 'deleted')
  await expect(planPublish(top)).rejects.toThrow('Credentials detected')
})

test('nested private history, submodules and detached checkouts are not publication candidates', async () => {
  const top = await folder()
  await git(top, 'init', '--template=', '-b', 'main')
  await git(top, 'commit', '--allow-empty', '-m', 'base')
  const base = await git(top, 'rev-parse', 'HEAD')
  await git(top, 'update-index', '--add', '--cacheinfo', `160000,${base},lib/nested`)
  await git(top, 'commit', '-m', 'gitlink')
  await expect(planPublish(top)).rejects.toThrow('submodules')
  await git(top, 'switch', '--detach', base)
  await expect(planPublish(top)).rejects.toThrow('named local branch')
  await git(top, 'switch', '-c', 'private')
  await mkdir(join(top, 'config'))
  await writeFile(join(top, 'config/.env'), 'example')
  await git(top, 'add', '-f', 'config/.env')
  await git(top, 'commit', '-m', 'private')
  await expect(planPublish(top)).rejects.toThrow('private paths')
})

test('stale consent, an existing origin or a URL rewrite cannot create a remote', async () => {
  const top = await folder()
  const remote = await service()
  await writeFile(join(top, 'data'), 'first')
  const plan = await planPublish(top)
  await writeFile(join(top, 'data'), 'other')
  await expect(publish(top, 'clock', owner, token, plan, remote)).rejects.toThrow('changed since review')
  await writeFile(join(top, 'data'), 'first')
  await git(top, 'config', 'url.https://elsewhere.invalid/.pushInsteadOf', 'https://github.com/')
  await expect(publish(top, 'clock', owner, token, plan, remote)).rejects.toThrow('rewrites')
  await git(top, 'remote', 'add', 'origin', 'https://existing.invalid/repo')
  await expect(publish(top, 'clock', owner, token, plan, remote)).rejects.toThrow('already has an origin')
  expect(remote.creates).toBe(0)
  expect(await git(top, 'remote', 'get-url', 'origin')).toBe('https://existing.invalid/repo')
})

test('a name collision is never adopted, and a file change during creation is never uploaded', async () => {
  const top = await folder()
  const remote = await service()
  await writeFile(join(top, 'data'), 'first')
  const plan = await planPublish(top)
  remote.status = 422
  await expect(publish(top, 'clock', owner, token, plan, remote)).rejects.toThrow('different name')
  expect(remote.pending).toBeUndefined()
  remote.status = 201
  await expect(publish(top, 'clock', owner, token, plan, {
    remember: async (pending) => {
      remote.remember(pending)
      await writeFile(join(top, 'data'), 'second')
    },
  })).rejects.toThrow('changed since review')
  expect(remote.pending?.id).toBe(123)
  expect(remote.pushes).toBe(0)
  expect(await git(top, 'remote')).toBe('')
  expect(await git(top, 'branch', '--list')).toBe('')
})

test('recovery pins owner, visibility and ID, and recovers a lost push response without overwriting a ref', async () => {
  const top = await folder()
  const remote = await service()
  await writeFile(join(top, 'data'), 'initial')
  remote.fail = 'before'
  await expect(publish(top, 'clock', owner, token, await planPublish(top), remote)).rejects.toThrow('Offline')
  const plan = await planPublish(top)
  expect(plan.head).toBeTruthy()
  expect(await git(top, 'remote')).toBe('')
  remote.row.id++
  await expect(publish(top, 'clock', owner, token, plan, remote)).rejects.toThrow('same private repository')
  remote.row.id--
  remote.row.visibility = 'public'
  await expect(publish(top, 'clock', owner, token, plan, remote)).rejects.toThrow('same private repository')
  remote.row.visibility = 'private'
  remote.row.owner = { ...owner, id: 46 }
  await expect(publish(top, 'clock', owner, token, plan, remote)).rejects.toThrow('same private repository')
  remote.row.owner = owner
  remote.fail = 'after'
  await expect(publish(top, 'clock', owner, token, plan, remote)).rejects.toThrow('Lost response')
  expect(await git(top, 'remote')).toBe('')
  expect(await git(remote.bare, 'rev-parse', 'main')).toBe(plan.head)
  await git(remote.bare, 'branch', 'unrelated', 'main')
  await expect(publish(top, 'clock', owner, token, plan, remote)).rejects.toThrow('already contains other work')
  await git(remote.bare, 'branch', '-D', 'unrelated')
  const published = await publish(top, 'clock', owner, token, plan, remote)
  expect(await revalidatePublish(owner, token, remote.pending!)).toEqual(published)
  expect(remote.creates).toBe(1)
  expect(remote.pushes).toBe(2)
  expect(await git(top, 'rev-parse', 'origin/main')).toBe(plan.head)
  expect(await git(top, 'remote', 'get-url', 'origin')).toBe(url)
})
