import { expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DirectRequest, Toolbox } from './contracts.ts'
import { cloudTools } from './extensions/cloud.ts'
import { githubTools } from './extensions/github.ts'
import { nativeTools } from './loop/native.ts'
import { bindResources } from './resources.ts'
import { gitTools } from './workspace/git.ts'
import { Workspace } from './workspace/safe.ts'
import { searchTools } from './workspace/search.ts'
import { textTools } from './workspace/text.ts'

async function fixture() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'torque-resources-')))
  const controller = new AbortController()
  const approvals: string[] = []
  const req: DirectRequest = {
    cwd,
    provider: 'omp',
    model: 'fixture',
    system: '',
    prompt: '',
    images: [],
    signal: controller.signal,
    env: { FIRECRAWL_API_KEY: 'fixture-credential' },
    emit() {},
    async approve(_, detail) {
      approvals.push(detail)
      return false
    },
  }
  const ws = new Workspace(cwd, req)
  const box = {
    tools: [
      ...textTools(
        ws,
        (path) => path,
        async () => ''
      ),
      ...searchTools(ws),
      ...gitTools(ws),
    ],
  }
  return {
    req,
    cwd,
    box,
    controller,
    approvals,
    git(...args: string[]) {
      execFileSync('git', ['-c', 'user.name=Torque', '-c', 'user.email=torque@example.invalid', ...args], {
        cwd,
        windowsHide: true,
        stdio: 'pipe',
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_GLOBAL: join(cwd, 'no-config'),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_ALLOW_PROTOCOL: '',
        },
      })
    },
    bind(online = false) {
      const boxes: Toolbox[] = [nativeTools(req), box]
      if (online) boxes.push({ tools: [...githubTools(req), ...cloudTools(req)] })
      bindResources(req, boxes)
      const read = box.tools.find((t) => t.name === 'read')!
      const grep = box.tools.find((t) => t.name === 'grep')!
      return {
        read: async (path: string) => (await read.run({ path })).text,
        grep: async (path: string, pattern: string, options = {}) =>
          (await grep.run({ path, pattern, ...options })).text,
      }
    },
    async [Symbol.asyncDispose]() {
      await rm(cwd, { recursive: true, force: true })
    },
  }
}

test('local files still use the original readers and shared tool arrays never capture a request', async () => {
  await using f = await fixture()
  await writeFile(join(f.cwd, 'source'), 'before\nafter')
  const original = f.box.tools.find((t) => t.name === 'read')!
  const { read, grep } = f.bind()
  expect(await read('source:-1:raw')).toBe('after')
  expect(await grep('source', 'before')).toBe('source:1: before')
  await expect(original.run({ path: 'history://' })).rejects.toThrow()
  await expect(read('https://example.com/')).rejects.toThrow('unavailable')
  await expect(read('proc://unknown')).rejects.toThrow('unavailable')
  await expect(read('agent://task-2')).rejects.toThrow('unavailable')
  await expect(grep('pr://sample/test/42', 'something')).rejects.toThrow('unavailable')
  expect(f.approvals).toEqual([])
})

test('read and grep resolve branch paths and history without exposing private blobs or requests for Git options', async () => {
  await using f = await fixture()
  f.git('init', '-q')
  await mkdir(join(f.cwd, 'src'))
  const file = join(f.cwd, 'src', 'hello world.txt')
  await writeFile(file, 'one\nSecond\nthree\n')
  await writeFile(join(f.cwd, '.env'), 'private-content')
  f.git('add', '-f', '.')
  f.git('commit', '-qm', 'first revision')
  f.git('branch', 'topic/one')
  await writeFile(file, 'added\n')
  await writeFile(join(f.cwd, '.env'), 'changed-private')
  f.git('commit', '-qam', 'second revision')
  await writeFile(file, 'worktree\n')
  const { read, grep } = f.bind()
  const path = 'git://show/topic/one:src/hello%20world.txt'
  expect(await read(path + ':2-3:raw')).toBe('Second\nthree')
  expect(await read('git://show/HEAD~1:src')).toBe('hello world.txt')
  expect(await read('git://show/HEAD')).toBe('src/')
  expect(await grep(path + ':2-3', 'sec.nd', { ignoreCase: true })).toBe(`${path}:2: Second`)
  expect(await read('git://status')).toContain('src/hello world.txt')
  expect(await read('git://log/topic/one?limit=1')).toContain('first revision')
  expect(await read('git://log?limit=1')).not.toContain('first revision')
  expect(await read('git://diff/unstaged?path=src')).toContain('+worktree')
  const patch = await read('git://diff/topic/one..HEAD')
  expect(patch).toContain('+added')
  expect(patch).not.toContain('private')
  for (const bad of [
    'show/HEAD:.env',
    'show/HEAD:%2e%2e/file',
    'show/HEAD:.git/config',
    'show/HEAD:src/../file',
    'show/HEAD:src%5cfile',
    'log/--output=other',
    'log/HEAD@{1}',
    'log?limit=0',
    'diff?path=../',
    'diff?path=.env',
    'diff/HEAD..--ext-diff',
    'status?path=src&path=other',
    'reset/HEAD',
  ])
    await expect(read('git://' + bad)).rejects.toThrow()
})

test('GitHub origin shorthand, explicit repos and web links all require the installed reader’s approval', async () => {
  await using f = await fixture()
  f.git('init', '-q')
  f.git('remote', 'add', 'origin', 'git@github.com:team/project.git')
  const { read, grep } = f.bind(true)
  await expect(read('pr://24/diff')).rejects.toThrow('Permission denied')
  await expect(grep('issue://another/repo/7/comments?page=2', 'test')).rejects.toThrow('Permission denied')
  await expect(read('https://example.com/page?t=1#L2-L3')).rejects.toThrow('Permission denied')
  expect(f.approvals[0]).toContain('https://api.github.com/repos/team/project/pulls/24 (diff)')
  expect(f.approvals[1]).toContain('https://api.github.com/repos/another/repo/issues/7/comments?per_page=20&page=2')
  expect(f.approvals[2]).toContain('"url":"https://example.com/page?t=1"')
  f.git('remote', 'set-url', 'origin', 'https://user:pass@github.com/team/repo.git')
  for (const path of [
    'pr://24',
    'pr://24/close',
    'issue://team/repo/42/diff',
    'issue://team/../7',
    'pr://team/project/1?action=merge',
    'https://example.com/?%74oken=abc',
    'https://user:pass@example.com',
    'https://127.0.0.1/',
    'https://example.com:8000',
  ])
    await expect(read(path)).rejects.toThrow()
  await expect(grep('https://example.com', '[')).rejects.toThrow()
  expect(f.approvals).toHaveLength(3)
})

test('approved web and GitHub reads use bounded selections and search sanitized text', async () => {
  await using f = await fixture()
  f.req.approve = async () => true
  const host: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } = globalThis
  const hook = spyOn(host, 'fetch').mockImplementation(async (input) => {
    if (String(input).startsWith('https://api.github.com/'))
      return Response.json({ title: 'Issue heading', body: 'fixture-credential' })
    if (String(input) === 'https://api.firecrawl.dev/v2/scrape')
      return Response.json({ success: true, data: { markdown: 'First\nSecond\nfixture-credential\nFinal' } })
    throw Error('Unexpected outbound request')
  })
  try {
    const { read, grep } = f.bind(true)
    expect(await read('https://example.com/page#L2-L4')).toBe('First\nSecond\n[redacted]')
    expect(await grep('issue://org/repo/1', 'fixture-credential')).toBe('No matches.')
    expect(await grep('issue://org/repo/1', 'heading', { context: 1 })).toContain('"body": "[redacted]"')
    f.controller.abort(Error('Stopped'))
    await expect(read('https://example.com/')).rejects.toThrow('Stopped')
    expect(hook).toHaveBeenCalledTimes(3)
  } finally {
    hook.mockRestore()
  }
})

test('history is visible conversation only; memory is read through the current project and never edited', async () => {
  await using f = await fixture()
  f.req.history = [
    { role: 'user', text: 'old' },
    { role: 'user', text: 'new' },
    {
      role: 'assistant',
      text: '<think>hidden</think>Answer',
      reasoning: 'hidden',
      calls: [{ name: 'test', id: '1', args: 'hidden' }],
    },
    { role: 'tool', id: '1', name: 'test', text: 'hidden' },
  ]
  f.req.memory = {
    list: () => [{ id: 'alpha', text: 'a.b\nfixture-credential\na.b' }],
    save() {
      throw Error('Unexpected save')
    },
    remove() {
      throw Error('Unexpected deletion')
    },
  }
  const { read, grep } = f.bind()
  expect(await read('history://?turns=-1')).toBe('Turn 2\nuser: new\nassistant: Answer')
  expect(await read('history://?turns=-1:2')).toBe('user: new')
  expect(await grep('history://', 'hidden')).toBe('No matches.')
  expect(await read('memory://alpha:2')).toBe('[redacted]')
  expect(await grep('memory://alpha', 'a.b', { literal: true, limit: 1 })).toBe(
    'memory://alpha:1: alpha: a.b\n[result limit reached; narrow the search]'
  )
  await expect(read('memory://../project')).rejects.toThrow()
  await expect(read('history://?role=tool')).rejects.toThrow()
})
