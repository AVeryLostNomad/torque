import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commitTools } from './commit.ts'
import type { DirectRequest, Tool } from './contracts.ts'

let temp: string, cwd: string, req: DirectRequest, controller: AbortController, tools: Tool[]
let approvals: string[]
function git(...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    windowsHide: true,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_GLOBAL: join(temp, 'no-config'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: '',
    },
  }).trimEnd()
}

beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'torque commit ')))
  cwd = join(temp, 'working tree')
  await mkdir(cwd)
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'User Name')
  git('config', 'user.email', 'user@example.invalid')
  approvals = []
  controller = new AbortController()
  req = {
    cwd, provider: 'omp', model: 'test', prompt: '', system: '', images: [],
    signal: controller.signal, emit() {}, mcp: { command: '', args: [], env: {} },
    async approve(_title, detail) {
      approvals.push(detail)
      return true
    },
  }
  tools = (await commitTools(req)).tools
})
afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

function run(name: string, input: unknown) {
  return tools.find((item) => item.name === name)!.run(input)
}
const single = (paths: string[], source?: string) => ({ groups: [{ id: 'change', message: 'Selected files only', paths, source }] })

async function baseline() {
  for (const path of ['chosen', 'other', 'remove']) await writeFile(join(cwd, path), 'base\n')
  git('add', 'chosen', 'other', 'remove')
  git('commit', '-qm', 'Original')
  await writeFile(join(cwd, 'chosen'), 'chosen change\n')
}

test('one approval covers ordered messages and exact diffs; unrelated staged and working changes survive', async () => {
  await baseline()
  await writeFile(join(cwd, 'other'), 'only staged\n')
  await writeFile(join(cwd, '.env.local'), 'not for review')
  git('add', 'other', '.env.local')
  await writeFile(join(cwd, 'other'), 'unstaged on top\n')
  await rm(join(cwd, 'remove'))
  await writeFile(join(cwd, 'new file'), 'added\n')
  const unselected = git('diff', '--cached')
  const preview = await run('git_commit_diff', { paths: ['chosen', 'remove', 'new file'] })
  expect(preview.text).toContain('+added')
  expect(preview.text).toContain('-base')
  expect(approvals).toEqual([])
  await run('git_commit', { groups: [
    { id: 'second', dependsOn: ['first'], paths: ['remove', 'new file'], message: 'Next\n\nBody' },
    { id: 'first', paths: ['chosen'], message: 'First' },
  ] })
  expect(approvals).toHaveLength(1)
  expect(approvals[0]).toContain('+chosen change')
  expect(approvals[0]).toContain('Next\\n\\nBody')
  expect(approvals[0]).toContain('new file')
  expect(approvals[0]).not.toContain('other')
  expect(approvals[0]).not.toContain('not for review')
  expect(git('log', '-2', '--format=%s')).toBe('Next\nFirst')
  expect(git('log', '-1', '--format=%B')).toBe('Next\n\nBody')
  expect(git('log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe('User Name <user@example.invalid> / User Name <user@example.invalid>')
  expect(git('diff', '--name-only', 'HEAD~2', 'HEAD~1')).toBe('chosen')
  expect(git('diff', '--name-only', 'HEAD~1', 'HEAD')).toBe('new file\nremove')
  expect(git('diff', '--cached')).toBe(unselected)
  expect(git('diff', '--name-only')).toBe('other')
  expect(git('show', ':other')).toBe('only staged')
  expect(await readFile(join(cwd, 'other'), 'utf8')).toBe('unstaged on top\n')
})

test('initial commit uses literal paths and bypasses hooks, signing and external diff', async () => {
  const path = '-shell ; file'
  await writeFile(join(cwd, path), 'hello\n')
  const hook = join(cwd, '.git', 'hooks', 'reference-transaction')
  await writeFile(hook, '#!/bin/sh\necho ran > unexpected\nexit 1\n')
  await chmod(hook, 0o755)
  git('config', 'commit.gpgSign', 'true')
  git('config', 'diff.external', 'touch unexpected')
  await run('git_commit', single([path]))
  expect(git('show', `HEAD:${path}`)).toBe('hello')
  expect(git('diff', '--cached', '--name-only')).toBe('')
  await expect(stat(join(cwd, 'unexpected'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('linked worktree commits staged content without consuming later unstaged edits', async () => {
  await baseline()
  const linked = join(temp, 'linked')
  git('worktree', 'add', '-qb', 'topic', linked)
  cwd = linked
  tools = (await commitTools({ ...req, cwd })).tools
  await writeFile(join(cwd, 'chosen'), 'staged\n')
  git('add', 'chosen')
  await writeFile(join(cwd, 'chosen'), 'later\n')
  await expect(run('git_commit', single(['chosen']))).rejects.toThrow('Partially staged')
  await run('git_commit', single(['chosen'], 'index'))
  expect(git('show', 'HEAD:chosen')).toBe('staged')
  expect(git('show', 'main:chosen')).toBe('base')
  expect(git('diff', '--cached', '--name-only')).toBe('')
  expect(git('diff')).toContain('+later')
  expect(approvals[0]).not.toContain('later')
})

test('unsafe names, secrets, ignored tracked and untracked files, filters and symlinks stay private', async () => {
  await baseline()
  await writeFile(join(cwd, '.gitignore'), 'chosen\nignored\n')
  await writeFile(join(cwd, 'ignored'), 'ignored body')
  await writeFile(join(cwd, '.env'), 'sentinel')
  await writeFile(join(cwd, 'visible'), 'password=privatecredential123')
  await writeFile(join(cwd, 'binary'), Buffer.from([0, 1]))
  const { text } = await run('git_commit_overview', {})
  expect(text).not.toContain('ignored')
  expect(text).not.toContain('chosen')
  expect(text).not.toContain('.env')
  for (const path of ['.env', '.env.production', 'private.pem', '.git/config', '../escape', 'chosen', 'ignored', 'visible', 'binary'])
    await expect(run('git_commit', single([path]))).rejects.toThrow()
  if (process.platform !== 'win32') {
    await symlink(join(cwd, '.env'), join(cwd, 'link'))
    await expect(run('git_commit', single(['link']))).rejects.toThrow('symlink')
  }
  git('config', 'filter.bad.clean', 'touch unexpected')
  await writeFile(join(cwd, '.gitattributes'), '* filter=bad\n')
  await expect(run('git_commit', single(['.gitignore']))).rejects.toThrow('filters')
  await expect(run('git_commit_overview', {})).rejects.toThrow('filters')
  await expect(stat(join(cwd, 'unexpected'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(approvals).toEqual([])
})

test('a child path cannot silently delete its parent file from the index or HEAD', async () => {
  await baseline()
  await rm(join(cwd, 'chosen'))
  await mkdir(join(cwd, 'chosen'))
  await writeFile(join(cwd, 'chosen', 'child'), 'nested')
  const input = single(['chosen/child'])
  await expect(run('git_commit', input)).rejects.toThrow('replace')
  expect(git('show', ':chosen')).toBe('base')
  git('add', '-A', 'chosen')
  await expect(run('git_commit', input)).rejects.toThrow('outside')
  expect(git('show', 'HEAD:chosen')).toBe('base')
  expect(git('show', ':chosen/child')).toBe('nested')
})

test('cycles, missing dependencies and duplicate paths fail before approval', async () => {
  const first = { id: 'a', paths: ['x'], message: 'first', dependsOn: ['b'] }
  const second = { id: 'b', paths: ['y'], message: 'second', dependsOn: ['a'] }
  await expect(run('git_commit', { groups: [first, second] })).rejects.toThrow('Cycle')
  await expect(run('git_commit', { groups: [first] })).rejects.toThrow('Unknown')
  await expect(run('git_commit', single(['x', 'x']))).rejects.toThrow('once')
  expect(approvals).toEqual([])
})

test('denial, cancelled approval, changed files, index and branch never publish stale commits', async () => {
  await baseline()
  const original = git('rev-parse', 'HEAD')
  const input = single(['chosen'])
  req.approve = async () => false
  await expect(run('git_commit', input)).rejects.toThrow('denied')
  req.approve = async () => {
    await writeFile(join(cwd, 'chosen'), 'concurrent edit\n')
    return true
  }
  await expect(run('git_commit', input)).rejects.toThrow('Stale')
  expect(git('show', ':chosen')).toBe('base')
  req.approve = async () => {
    await writeFile(join(cwd, 'other'), 'concurrent stage\n')
    git('add', 'other')
    return true
  }
  await expect(run('git_commit', input)).rejects.toThrow('Stale')
  expect(git('show', ':other')).toBe('concurrent stage')
  req.approve = async () => {
    git('switch', '-qc', 'other-branch')
    return true
  }
  await expect(run('git_commit', input)).rejects.toThrow('Stale')
  req.approve = async () => {
    controller.abort()
    return true
  }
  await expect(run('git_commit', input)).rejects.toThrow()
  expect(git('rev-parse', 'HEAD')).toBe(original)
  expect(git('rev-parse', 'main')).toBe(original)
  await expect(stat(join(cwd, '.git/index.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('a busy index or failed final ref update leaves all groups unpublished and the index intact', async () => {
  await baseline()
  await rm(join(cwd, 'remove'))
  const input = { groups: [{ id: 'first', message: 'one', paths: ['chosen'] }, { id: 'last', message: 'two', paths: ['remove'] }] }
  const old = git('rev-parse', 'HEAD')
  const path = join(cwd, '.git/index')
  const before = await readFile(path)
  await writeFile(path + '.lock', 'busy')
  await expect(run('git_commit', input)).rejects.toThrow()
  expect(await readFile(path + '.lock', 'utf8')).toBe('busy')
  await rm(path + '.lock')
  await writeFile(join(cwd, '.git/refs/heads/main.lock'), 'busy')
  await expect(run('git_commit', input)).rejects.toThrow()
  expect(git('rev-parse', 'HEAD')).toBe(old)
  expect(await readFile(path)).toEqual(before)
  await expect(stat(path + '.lock')).rejects.toMatchObject({ code: 'ENOENT' })
})
