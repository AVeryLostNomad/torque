import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { chmod, link, mkdtemp, readFile as read, readdir, rm, stat, symlink, writeFile as seed } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile, writeFile } from './git/files.ts'
import { OpenFiles } from './openfiles.ts'

let cwd: string
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'torque-files-'))
  execFileSync('git', ['init', '-q', cwd])
})
afterEach(() => rm(cwd, { recursive: true, force: true }))

test('save replaces the directory entry atomically and preserves BOM, CRLF and permissions', async () => {
  const path = join(cwd, 'source')
  const original = '\ufefffirst\r\nsecond\r\n'
  await seed(path, original)
  await chmod(path, 0o751)
  const mode = (await stat(path)).mode
  await link(path, join(cwd, 'previous'))
  const file = await readFile(cwd, 'source')
  expect(file.text).toBe('first\nsecond\n')
  const saved = await writeFile(cwd, 'source', 'new\nlast', file.version)
  expect(await read(path, 'utf8')).toBe('\ufeffnew\r\nlast')
  expect((await stat(path)).mode).toBe(mode)
  expect(await read(join(cwd, 'previous'), 'utf8')).toBe(original)
  expect((await readdir(cwd)).sort()).toEqual(['.git', 'previous', 'source'])
  expect(saved.version).toBe((await readFile(cwd, 'source')).version!)
})

test('save checks bytes, including same-size changes and deletion, until explicit overwrite', async () => {
  const path = join(cwd, 'a')
  await seed(path, 'old\n')
  const { version } = await readFile(cwd, 'a')
  await seed(path, 'new\n')
  expect((await writeFile(cwd, 'a', 'mine', version)).conflict).toBe(true)
  expect(await read(path, 'utf8')).toBe('new\n')
  await rm(path)
  expect((await writeFile(cwd, 'a', 'mine', version)).conflict).toBe(true)
  expect((await writeFile(cwd, 'a', 'mine\r\n')).conflict).toBe(false)
  expect(await read(path, 'utf8')).toBe('mine\n')
})

test('even overwrite cannot escape, write private paths or replace a symlink', async () => {
  const elsewhere = await mkdtemp(join(tmpdir(), 'torque-other-'))
  try {
    await seed(join(elsewhere, 'a'), 'safe')
    await symlink(elsewhere, join(cwd, 'dir'), 'junction')
    const paths = ['dir/a', '../escape', '.git/config', '.env', '/root', '..\\escape']
    if (process.platform !== 'win32') {
      await symlink(join(elsewhere, 'a'), join(cwd, 'alias'))
      paths.push('alias')
    }
    for (const path of paths) await expect(writeFile(cwd, path, 'bad')).rejects.toThrow()
    expect(await read(join(elsewhere, 'a'), 'utf8')).toBe('safe')
  } finally {
    await rm(elsewhere, { recursive: true, force: true })
  }
})

test('private excerpts never reach the model, cancelled replies are dropped and whitespace survives', async () => {
  const prompts: string[] = []
  const replies: unknown[] = []
  const deferred = Promise.withResolvers<string>()
  const files = new OpenFiles({ ask: async ({ prompt }) => {
    prompts.push(prompt)
    return prompts.length === 1 ? deferred.promise : JSON.stringify({ text: ' answer\n' })
  } }, (_, value) => replies.push(value))
  const q = { op: 'completeFile', path: 'index.ts', id: '1', before: 'const x =' }
  await files.suggest({ ...q, path: 'secrets.json' })
  await files.suggest({ ...q, op: 'askFile', selection: 'password = "hidden"' })
  expect(prompts).toEqual([])
  const first = files.suggest(q)
  await files.suggest({ ...q, id: '2', before: 'x'.repeat(30_000), after: 'y'.repeat(30_000) })
  deferred.resolve('{"text":"old"}')
  await first
  expect(replies.slice(2)).toEqual([{ id: '2', text: ' answer\n', error: '' }])
  expect(prompts[1].length).toBeLessThan(8000)
})
