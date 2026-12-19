import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile as read,
  realpath,
  rm,
  symlink,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  attachBranch,
  checkout,
  commit,
  createTree,
  diff,
  listFiles,
  push,
  readFile,
  removeTree,
  restore,
  snapshot,
  stage,
  state,
} from './index.ts'

let temp: string, sender: string, receiver: string, target: string
function run(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(temp, 'empty-config'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'file',
    },
  }).trimEnd()
}
function identify(path: string) {
  run(path, 'config', 'user.email', 'test@example.invalid')
  run(path, 'config', 'user.name', 'Test')
  run(path, 'config', 'commit.gpgSign', 'false')
  run(path, 'config', 'core.hooksPath', join(temp, 'empty-hooks'))
}

beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'torque git ')))
  sender = join(temp, 'sender')
  receiver = join(temp, 'receiver')
  target = join(temp, '新 tree')
  run(temp, 'init', '-q', '-b', 'main', sender)
  identify(sender)
})
afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

async function seed() {
  await writeFile(join(sender, 'two layers.txt'), 'base\n')
  await writeFile(join(sender, 'delete'), 'remove me')
  await writeFile(join(sender, 'old'), 'rename me')
  await writeFile(join(sender, 'binary'), Buffer.from([0, 1]))
  await writeFile(join(sender, '.gitignore'), 'ignored\n')
  run(sender, 'add', '.')
  run(sender, 'commit', '-qm', 'base')
  const origin = join(temp, 'remote.git')
  run(temp, 'clone', '--bare', '-q', sender, origin)
  run(sender, 'remote', 'add', 'origin', origin)
  run(sender, 'fetch', '-q', 'origin')
  run(temp, 'clone', '-q', origin, receiver)
  identify(receiver)
}

test('JSON handoff reproduces two independent layers over unpushed commits without changing either checkout', async () => {
  await seed()
  const original = run(receiver, 'rev-parse', 'HEAD')
  await writeFile(join(sender, 'local'), 'unpushed')
  await stage(sender, ['local'], true)
  const tip = await commit(sender, 'local commit')
  run(sender, 'mv', 'old', '新 name')
  await writeFile(join(sender, 'two layers.txt'), 'staged\n')
  await writeFile(join(sender, 'binary'), Buffer.from([0, 3, 111]))
  await writeFile(join(sender, 'empty'), '')
  await writeFile(join(sender, 'script'), 'echo hello')
  await chmod(join(sender, 'script'), 0o755)
  await stage(sender, ['two layers.txt', 'binary', 'empty', 'script'], true)
  await writeFile(join(sender, 'two layers.txt'), 'working\n')
  await writeFile(join(sender, 'binary'), Buffer.from([0, 255, 0]))
  await unlink(join(sender, 'delete'))
  await mkdir(join(sender, 'more'))
  await writeFile(join(sender, 'more', 'new.bin'), Buffer.from([1, 0, 255]))
  for (const name of ['ignored', '.env', '.env.local', 'id_rsa', 'key.pem'])
    await writeFile(join(sender, name), 'not for transfer')
  const before = await read(join(sender, '.git', 'index'))
  const data = JSON.parse(JSON.stringify(await snapshot(sender)))
  expect(data.base).toBe(tip)
  expect(data.bundle).toBeTruthy()
  expect(await read(join(sender, '.git', 'index'))).toEqual(before)
  await writeFile(join(receiver, 'local'), 'receiver only')
  expect(await restore(receiver, target, data)).toBe(target)
  expect(await read(join(receiver, 'local'), 'utf8')).toBe('receiver only')
  expect(run(receiver, 'rev-parse', 'HEAD')).toBe(original)
  expect(run(sender, 'rev-parse', 'HEAD')).toBe(tip)
  expect(run(target, 'rev-parse', 'HEAD')).toBe(tip)
  expect(run(target, 'branch', '--show-current')).toBe('')
  expect(run(target, 'write-tree')).toBe(run(sender, 'write-tree'))
  expect(run(target, 'diff', '--binary')).toBe(run(sender, 'diff', '--binary'))
  expect(run(target, 'ls-files', '--others')).toBe('more/new.bin')
  expect(await read(join(target, 'more', 'new.bin'))).toEqual(Buffer.from([1, 0, 255]))
  expect((await state(target)).changes).toContainEqual({ path: '新 name', from: 'old', index: 'R', work: ' ' })
  await expect(removeTree(receiver, target)).rejects.toThrow()
  await expect(restore(receiver, target, data)).rejects.toThrow()
  expect(await read(join(target, 'two layers.txt'), 'utf8')).toBe('working\n')
})

test('a restored worktree can publish a new branch in place without losing either layer', async () => {
  await seed()
  await writeFile(join(sender, 'two layers.txt'), 'staged\n')
  await stage(sender, ['two layers.txt'], true)
  await writeFile(join(sender, 'two layers.txt'), 'working\n')
  await writeFile(join(sender, 'extra'), 'local')
  const path = await restore(receiver, target, await snapshot(sender))
  const before = await state(path)
  expect(before.root).toBe(path)
  expect(before.trees.find((tree) => tree.path === path)?.detached).toBe(true)
  await expect(attachBranch(path, 'main')).rejects.toThrow()
  await expect(attachBranch(path, '-C')).rejects.toThrow('Invalid branch')
  await attachBranch(path, 'review/device')
  await expect(attachBranch(path, 'another')).rejects.toThrow('already has a branch')
  expect((await state(path)).branch).toBe('review/device')
  expect(run(path, 'rev-parse', 'HEAD')).toBe(before.head)
  await commit(path, 'publish staged edits only')
  await push(path)
  expect(run(receiver, 'show', 'origin/review/device:two layers.txt')).toBe('staged')
  expect(run(receiver, 'show', 'main:two layers.txt')).toBe('base')
  expect(await read(join(path, 'two layers.txt'), 'utf8')).toBe('working\n')
  expect(await read(join(path, 'extra'), 'utf8')).toBe('local')
})

test('unborn staging, literal names, linked tree lifecycle, local push and matching GitHub checkout', async () => {
  expect(await state(sender)).toMatchObject({ branch: 'main', head: '', changes: [] })
  await writeFile(join(sender, '[a]'), 'literal')
  await writeFile(join(sender, 'a'), 'other')
  await stage(sender, ['[a]'], true)
  expect(run(sender, 'ls-files')).toBe('[a]')
  await stage(sender, ['[a]'], false)
  expect(run(sender, 'ls-files')).toBe('')
  await seed()
  await createTree(sender, 'topic/test', target, 'HEAD')
  expect((await state(target)).branch).toBe('topic/test')
  await push(target)
  expect(run(sender, 'rev-parse', 'origin/topic/test')).toBe(run(sender, 'rev-parse', 'HEAD'))
  await removeTree(sender, target)
  run(sender, 'remote', 'set-url', 'origin', 'git@github.com:Owner/Example.git')
  expect(await checkout('owner/example', sender)).toBe(sender)
  await expect(checkout('owner/other', sender)).rejects.toThrow()
  await expect(push(sender, 'not-a-github-token')).rejects.toThrow('matching HTTPS GitHub')
})

test('an externally staged environment file must be unstaged before committing in Torque', async () => {
  await seed()
  await writeFile(join(sender, '.env.local'), 'ACCOUNT=device-only')
  run(sender, 'add', '.env.local')
  expect((await state(sender)).changes[0]).toMatchObject({ path: '.env.local', protected: true })
  await expect(commit(sender, 'unexpected disclosure')).rejects.toThrow('Unstage')
  await stage(sender, ['.env.local'], false)
  expect(run(sender, 'ls-files', '.env.local')).toBe('')
  expect(await read(join(sender, '.env.local'), 'utf8')).toBe('ACCOUNT=device-only')
})

test('diff shows both layers and files reject traversal, symlinks and private material', async () => {
  await seed()
  await writeFile(join(sender, 'two layers.txt'), 'index')
  await stage(sender, ['two layers.txt'], true)
  await writeFile(join(sender, 'two layers.txt'), 'work')
  const patch = await diff(sender, 'two layers.txt')
  expect(patch).toContain('+index')
  expect(patch).toContain('+work')
  await writeFile(join(sender, 'secret'), '-----BEGIN OPENSSH PRIVATE KEY-----')
  await writeFile(join(sender, '.env'), 'token')
  await writeFile(join(sender, 'image'), Buffer.from('89504e470d0a1a0a', 'hex'))
  expect((await readFile(sender, 'image')).image?.mime).toBe('image/png')
  expect((await listFiles(sender)).map((file) => file.name)).not.toContain('.env')
  for (const file of ['.env', 'secret', '../anything', '.GIT/config', 'git~1/config', '..\\secret', '/etc/passwd']) {
    await expect(readFile(sender, file)).rejects.toThrow()
  }
  await expect(snapshot(sender)).rejects.toThrow('Private key')
  await unlink(join(sender, 'secret'))
  const data = await snapshot(sender)
  expect(data.bundle).toBeUndefined()
  for (const path of ['../outside', '.git/config', 'C:/absolute', '.env']) {
    await expect(restore(receiver, target, { ...data, work: [{ path, data: '' }] })).rejects.toThrow()
  }
  await symlink(receiver, join(sender, 'escape'), 'junction')
  await expect(readFile(sender, 'escape/binary')).rejects.toThrow()
  await expect(snapshot(sender)).rejects.toThrow()
  await expect(restore(receiver, join(sender, 'escape', 'nested'), data)).rejects.toThrow()
})

test('handoff keeps staged removal separate from recreation and supports directory-to-file replacement', async () => {
  await seed()
  run(sender, 'rm', '-q', 'old')
  await writeFile(join(sender, 'old'), 'recreated')
  await mkdir(join(sender, 'folder', 'nested'), { recursive: true })
  await writeFile(join(sender, 'folder', 'nested', 'inside'), 'index')
  await stage(sender, ['folder/nested/inside'], true)
  await rm(join(sender, 'folder'), { recursive: true })
  await writeFile(join(sender, 'folder'), 'work')
  await restore(receiver, target, await snapshot(sender))
  expect(run(target, 'write-tree')).toBe(run(sender, 'write-tree'))
  expect(await read(join(target, 'old'), 'utf8')).toBe('recreated')
  expect(await read(join(target, 'folder'), 'utf8')).toBe('work')
})

test('oversized untracked file fails with remediation before reading its contents', async () => {
  await seed()
  const large = join(sender, 'large.bin')
  await writeFile(large, '')
  await truncate(large, 37 * 1024 * 1024)
  await expect(snapshot(sender)).rejects.toThrow('48 MiB')
})

test('a secret removed in a later unpushed commit is still blocked', async () => {
  await seed()
  await writeFile(join(sender, '.env.production'), 'token')
  run(sender, 'add', '.env.production')
  run(sender, 'commit', '-qm', 'oops')
  run(sender, 'rm', '-q', '.env.production')
  run(sender, 'commit', '-qm', 'delete')
  await expect(snapshot(sender)).rejects.toThrow('Unpushed history')
})
