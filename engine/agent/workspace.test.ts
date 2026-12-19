import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DirectRequest } from './contracts.ts'
import { workspaceTools } from './workspace.ts'

let temp: string, cwd: string, req: DirectRequest, abort: AbortController
let approvals: string[]
function git(...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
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
  temp = await realpath(await mkdtemp(join(tmpdir(), 'torque tools ')))
  cwd = join(temp, 'project')
  await mkdir(cwd)
  approvals = []
  abort = new AbortController()
  req = {
    cwd,
    provider: 'omp',
    model: 'test',
    prompt: '',
    system: '',
    images: [],
    signal: abort.signal,
    emit() {},
    mcp: { command: '', args: [], env: {} },
    async approve(_title, detail) {
      approvals.push(detail)
      return true
    },
  }
})

afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

async function session() {
  const { tools, instructions } = await workspaceTools(req)
  return {
    instructions,
    run(name: string, input: unknown = {}) {
      const tool = tools.find((item) => item.name === name)
      if (!tool) throw new Error(`Missing ${name}`)
      return tool.run(input)
    },
  }
}

test('atomic disjoint edits preserve CRLF and reject stale interior range changes', async () => {
  const path = 'sample.txt'
  const full = join(cwd, path)
  await writeFile(full, 'one\r\ntwo\r\nthree\r\nfour')
  const { run } = await session()
  const selection = (await run('read', { path: `${path}:1,3` })).text
  const [start, end] = selection.match(/\d+#[a-f0-9]+/g)!
  const input = {
    path,
    edits: [
      { start, end, text: 'A\nB' },
      { oldText: 'four', newText: 'last' },
    ],
  }
  await writeFile(full, 'one\r\nchanged\r\nthree\r\nfour')
  await expect(run('edit', input)).rejects.toThrow('Stale anchor')
  expect(approvals).toHaveLength(0)
  await writeFile(full, 'one\r\ntwo\r\nthree\r\nfour')
  await run('edit', input)
  expect(await readFile(full, 'utf8')).toBe('A\r\nB\r\nlast')
  expect(approvals[0]).toContain('@@')
  expect(approvals[0]).toContain('-two')
  expect(approvals[0]).toContain('+last')
  await expect(run('edit', input)).rejects.toThrow('Stale anchor')
  await run('edit', { path, edits: [{ oldText: 'A\nB', newText: 'one\nlast' }] })
  await expect(run('edit', { path, edits: [{ oldText: 'last', newText: 'x' }] })).rejects.toThrow('Ambiguous')
  expect(await readFile(full, 'utf8')).toBe('one\r\nlast\r\nlast')
})

test('creation, denial, cancellation and concurrent approval changes never clobber another writer', async () => {
  const { run } = await session()
  const path = 'nested/file.txt'
  const full = join(cwd, path)
  req.approve = async () => false
  await expect(run('write', { path, content: 'denied' })).rejects.toThrow('Permission denied')
  await expect(stat(join(cwd, 'nested'))).rejects.toMatchObject({ code: 'ENOENT' })
  req.approve = async () => true
  await run('write', { path, content: 'start' })
  req.approve = async () => {
    await writeFile(full, 'user')
    return true
  }
  await expect(run('write', { path, content: 'later' })).rejects.toThrow('Stale')
  req.approve = async () => {
    abort.abort()
    return true
  }
  await expect(run('write', { path, content: 'later' })).rejects.toThrow()
  expect(await readFile(full, 'utf8')).toBe('user')
})

test('path validation, private names, hard links and symlink substitution stop escapes', async () => {
  const outside = join(temp, 'other')
  await mkdir(outside)
  await mkdir(join(cwd, 'safe'))
  await writeFile(join(outside, 'text'), 'outside')
  await link(join(outside, 'text'), join(cwd, 'alias'))
  await writeFile(join(cwd, '.env.local'), 'private')
  const { run } = await session()
  for (const path of [
    '../other/text',
    '/tmp/file',
    'C:\\Windows',
    '.env.local',
    '.git/config',
    'alias',
    'credentials.json',
  ]) {
    await expect(run('read', { path })).rejects.toThrow(/private|Unsafe|hard link/)
    await expect(run('write', { path, content: 'overwrite' })).rejects.toThrow(/private|Unsafe|hard link/)
  }
  expect(approvals).toHaveLength(0)
  req.approve = async () => {
    await rename(join(cwd, 'safe'), join(cwd, 'old'))
    await symlink(outside, join(cwd, 'safe'), 'junction')
    return true
  }
  await expect(run('write', { path: 'safe/text', content: 'overwrite' })).rejects.toThrow('symlink')
  await expect(run('read', { path: 'safe/text' })).rejects.toThrow('symlink')
  expect(await readFile(join(outside, 'text'), 'utf8')).toBe('outside')
})

test('selectors, image bytes and searches exclude ignored, generated and private sources', async () => {
  await mkdir(join(cwd, 'src'))
  await mkdir(join(cwd, 'target'))
  await writeFile(join(cwd, '.gitignore'), 'ignored.ts\n')
  for (const path of ['src/index.ts', 'target/output.ts', 'ignored.ts', '.env.local']) {
    await writeFile(join(cwd, path), 'first\nfunction locateThing() {}\nthird\n')
  }
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )
  await writeFile(join(cwd, 'dot.png'), png)
  const { run } = await session()
  expect((await run('read', { path: 'src/index.ts:-2:raw' })).text).toBe('function locateThing() {}\nthird')
  expect((await run('read', { path: 'dot.png' })).image?.base64).toBe(png.toString('base64'))
  expect((await run('glob', { pattern: '**/*.ts' })).text).toBe('src/index.ts')
  expect((await run('grep', { pattern: 'locate[Tt]hing' })).text).toBe('src/index.ts:2: function locateThing() {}')
  expect((await run('find', { query: 'locate thing' })).text).toContain('src/index.ts:2:')
})

test('project instructions, skills and slash commands resolve markdown without executing substitutions', async () => {
  await mkdir(join(cwd, '.agents/skills/deploy'), { recursive: true })
  await mkdir(join(cwd, '.claude/commands'), { recursive: true })
  await mkdir(join(cwd, '.torque/prompts'), { recursive: true })
  await mkdir(join(cwd, '.codex/skills/triage'), { recursive: true })
  await mkdir(join(cwd, '.opencode/command'), { recursive: true })
  await writeFile(join(cwd, '.codex/skills/triage/SKILL.md'), 'List regressions in $1.')
  await writeFile(join(cwd, '.opencode/command/check.md'), 'Check $ARGUMENTS')
  await writeFile(
    join(cwd, '.agents/skills/deploy/SKILL.md'),
    '---\ndescription: verify staging\n---\nReview $ARGUMENTS'
  )
  await writeFile(join(cwd, '.agents/skills/deploy/example'), 'read me')
  await writeFile(join(cwd, '.claude/commands/inspect.md'), 'Inspect $1. !`touch bad`')
  await writeFile(join(cwd, '.torque/prompts/ship.md'), 'Prepare $ARGUMENTS')
  await writeFile(join(cwd, 'AGENTS.md'), 'Use bun')
  await writeFile(join(cwd, 'CLAUDE.md'), 'No secrets')
  req.prompt = '/inspect package'
  const { run, instructions } = await session()
  expect(instructions).toContain('Use bun')
  expect(instructions).toContain('No secrets')
  expect(instructions).toContain('Inspect package. !`touch bad`')
  expect((await run('skill', { name: 'deploy', arguments: 'staging' })).text).toContain('Review staging')
  expect((await run('command', { name: 'ship', arguments: 'tag' })).text).toContain('Prepare tag')
  expect((await run('skill', { name: 'triage', arguments: 'api' })).text).toContain('List regressions in api.')
  expect((await run('command', { name: 'check', arguments: 'parser' })).text).toContain('Check parser')
  expect((await run('read', { path: 'skill://deploy/example:1:raw' })).text).toBe('read me')
  await expect(run('read', { path: 'skill://deploy/../../../AGENTS.md' })).rejects.toThrow('Unsafe')
  await expect(stat(join(cwd, 'bad'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test.skipIf(!Bun.which('ast-grep'))(
  'installed AST tool uses UTF-8 offsets, not repo configuration or direct writes',
  async () => {
    const path = 'example.ts'
    const full = join(cwd, path)
    await writeFile(join(cwd, 'sgconfig.yml'), 'invalid: [')
    await writeFile(full, 'const label = "日本語";\r\nconsole.log(label);\r\n')
    const { run } = await session()
    const query = { path, language: 'ts', pattern: 'console.log($A)' }
    const view = await run('ast_grep', query)
    expect(view.text).toContain('example.ts:2:1: console.log(label)')
    const input = { ...query, rewrite: 'report($A)' }
    req.approve = async () => false
    await expect(run('ast_edit', input)).rejects.toThrow('Permission denied')
    expect(await readFile(full, 'utf8')).toContain('console.log(label)')
    req.approve = async (_title, diff) => diff.includes('+report(label);')
    await run('ast_edit', input)
    expect(await readFile(full, 'utf8')).toBe('const label = "日本語";\r\nreport(label);\r\n')
  }
)

test('local Git views omit private diffs; real merge resolution preserves surrounding work and stages explicitly', async () => {
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'merge.conflictStyle', 'diff3')
  const path = 'file.txt'
  const full = join(cwd, path)
  await writeFile(full, 'header\nbase\nfooter\n')
  git('add', path)
  git('commit', '-qm', 'base commit')
  git('switch', '-qc', 'other')
  await writeFile(full, 'header\ntheirs\nfooter\n')
  git('commit', '-qam', 'other change')
  git('switch', '-q', 'main')
  await writeFile(full, 'header\nours\nfooter\n')
  await writeFile(join(cwd, '.env.local'), 'private sentinel')
  git('add', '.env.local')
  const { run } = await session()
  expect((await run('git_history')).text).toContain('base commit')
  expect((await run('git_status')).text).not.toContain('.env.local')
  const diff = (await run('git_diff')).text
  expect(diff).toContain('+ours')
  expect(diff).not.toContain('private sentinel')
  git('commit', '-qam', 'our change')
  expect(() => git('merge', 'other')).toThrow()
  expect((await run('git_conflicts')).text).toBe(path)
  const view = (await run('git_conflicts', { path })).text
  expect(view).toContain('1 conflicts')
  expect(view).toContain('base')
  await run('git_resolve', { path, choice: 'theirs', stage: true })
  expect(await readFile(full, 'utf8')).toBe('header\ntheirs\nfooter\n')
  expect(git('ls-files', '-u')).toBe('')
  expect(git('show', `:${path}`)).toBe('header\ntheirs\nfooter')
  expect(approvals).toHaveLength(2)
  git('config', 'filter.unsafe.clean', 'touch unexpected')
  await expect(run('git_status')).rejects.toThrow('filters')
})
