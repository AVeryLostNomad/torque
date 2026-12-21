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
import { Updates } from './updates.ts'
import {
  attachBranch,
  checkout,
  commit,
  commitAll,
  createTree,
  diff,
  discard,
  history,
  listFiles,
  merge,
  push,
  readFile,
  removeTree,
  restore,
  searchFiles,
  show,
  snapshot,
  stage,
  stageAll,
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

test('handoff cannot silently include files skipped by private project setup', async () => {
  await seed()
  await writeFile(join(sender, 'credentials.toml'), 'private')
  await writeFile(join(sender, 'note.md'), 'work in progress')
  expect((await snapshot(sender)).work.map(({ path }) => path)).toEqual(['note.md'])
  await stageAll(sender, true)
  expect(run(sender, 'diff', '--cached', '--name-only')).toBe('note.md')
  await expect(stage(sender, ['credentials.toml'], true)).rejects.toThrow('Sensitive')
  await stageAll(sender, false)
  await writeFile(join(sender, 'note.md'), `api_key = "${'x'.repeat(25)}"`)
  await expect(snapshot(sender)).rejects.toThrow(/credential/)
  run(sender, 'add', 'note.md')
  await expect(snapshot(sender)).rejects.toThrow(/credential/)
  run(sender, 'commit', '-qm', 'do not send')
  run(sender, 'rm', '-q', 'note.md')
  run(sender, 'commit', '-qm', 'delete')
  await expect(snapshot(sender)).rejects.toThrow(/history/)
})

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

test('flat search matches every token anywhere in a path and never lists ignored or sensitive files', async () => {
  await seed()
  await mkdir(join(sender, 'src', 'Deep'), { recursive: true })
  await writeFile(join(sender, 'src', 'main.rs'), '')
  await writeFile(join(sender, 'src', 'Deep', 'Main View.ts'), '')
  await writeFile(join(sender, 'src', 'Deep', 'id_rsa'), '')
  for (const name of ['ignored', '.env.local']) await writeFile(join(sender, name), '')
  expect((await searchFiles(sender, ' MAIN  src ')).map((file) => file.path)).toEqual([
    'src/main.rs',
    'src/Deep/Main View.ts',
  ])
  expect(await searchFiles(sender, 'view deep')).toEqual([
    { name: 'src/Deep/Main View.ts', path: 'src/Deep/Main View.ts', type: 'file' },
  ])
  // A match in the file name outranks one in a directory name; tracked and new files both count.
  expect((await searchFiles(sender, 'de')).map((file) => file.path)).toEqual(['delete', 'src/Deep/Main View.ts'])
  expect((await searchFiles(sender, 's', 2)).length).toBe(2)
  for (const query of ['ignored', 'env', 'id_rsa', 'main absent', '   '])
    expect(await searchFiles(sender, query)).toEqual([])
})

test('stage-all, commit-all and discard never touch protected files; a commit diff withholds them', async () => {
  await seed()
  const status = async () => (await state(sender)).changes.map((c) => `${c.index}${c.work} ${c.path}`).sort()
  await writeFile(join(sender, 'two layers.txt'), 'edited\n')
  await writeFile(join(sender, 'new.txt'), 'new\n')
  await writeFile(join(sender, '.env.local'), 'TOKEN=device-only')
  await unlink(join(sender, 'delete'))
  await stageAll(sender, true)
  expect(await status()).toEqual(['?? .env.local', 'A  new.txt', 'D  delete', 'M  two layers.txt'])
  await stageAll(sender, false)
  expect(run(sender, 'diff', '--cached', '--name-only')).toBe('')
  await stage(sender, ['two layers.txt'], true)
  await writeFile(join(sender, 'two layers.txt'), 'edited twice\n')
  await discard(sender, 'two layers.txt')
  expect(await read(join(sender, 'two layers.txt'), 'utf8')).toBe('base\n')
  await discard(sender, 'delete')
  expect(await read(join(sender, 'delete'), 'utf8')).toBe('remove me')
  await discard(sender, 'new.txt')
  await expect(discard(sender, '.env.local')).rejects.toThrow('Sensitive')
  await expect(discard(sender, 'old')).rejects.toThrow('no pending changes')
  await expect(discard(sender, '../outside')).rejects.toThrow('Unsafe')
  expect(await status()).toEqual(['?? .env.local'])
  run(sender, 'mv', 'old', 'renamed')
  await discard(sender, 'renamed')
  expect(await status()).toEqual(['?? .env.local'])
  expect(await read(join(sender, 'old'), 'utf8')).toBe('rename me')

  await createTree(sender, 'topic/work', target)
  expect(await commitAll(target, 'nothing yet')).toBeUndefined()
  await writeFile(join(target, 'two layers.txt'), 'topic\n')
  await writeFile(join(target, 'added.txt'), 'added\n')
  await writeFile(join(target, '.env.production'), 'TOKEN=device-only')
  const first = await commitAll(target, 'Change two files')
  expect(first?.files).toBe(2)
  expect(run(target, 'status', '--porcelain')).toBe('?? .env.production')
  // An explicit commit takes what is staged and only falls back to everything.
  await writeFile(join(target, 'added.txt'), 'staged\n')
  await stage(target, ['added.txt'], true)
  await writeFile(join(target, 'binary'), 'unstaged')
  expect((await commitAll(target, 'Staged only', undefined, false))?.files).toBe(1)
  expect(run(target, 'status', '--porcelain')).toBe(' M binary\n?? .env.production')
  await discard(target, 'binary')
  expect(await history(target, 'main')).toMatchObject({
    ahead: 2,
    behind: 0,
    commits: [
      { subject: 'Staged only', author: 'Test', ahead: true },
      { id: first!.id, subject: 'Change two files', ahead: true },
      { subject: 'base', ahead: false },
    ],
  })
  expect((await history(target, 'no-such-branch')).commits.map((c) => c.ahead)).toEqual([false, false, false])

  const shown = await show(target, first!.id)
  expect(shown.title).toBe('Change two files')
  expect(shown.diff).toContain('+topic')
  expect(shown.diff).toContain('+added')
  expect((await show(target, first!.id.slice(0, 12), 'added.txt')).diff).not.toContain('+topic')
  run(target, 'add', '-f', '.env.production')
  await writeFile(join(target, 'added.txt'), 'beside a secret\n')
  run(target, 'commit', '-qam', 'Leak')
  const leak = await show(target, run(target, 'rev-parse', 'HEAD'))
  expect(leak.diff).toContain('+beside a secret')
  expect(leak.diff).not.toContain('device-only')
  for (const revision of ['HEAD', '--output=x', 'topic/work', 'deadbeefdeadbeef'])
    await expect(show(target, revision)).rejects.toThrow('Choose a commit')
})

test('tracking compares the current branch to its published tip, including equality and local-only commits', async () => {
  await seed()
  const updates = new Updates(sender, 'main', '')
  const access = { offline: true }
  await updates.check(access, true)
  expect(await updates.incoming(run(sender, 'rev-parse', 'HEAD'), '')).toEqual({
    incoming: [], tracking: { source: 'origin/main', ahead: 0, behind: 0 },
  })
  run(sender, 'commit', '-qm', 'Local only', '--allow-empty')
  const local = run(sender, 'rev-parse', 'HEAD')
  expect(await updates.incoming(local, '')).toEqual({
    incoming: [], tracking: { source: 'origin/main', ahead: 1, behind: 0 },
  })
  run(receiver, 'commit', '-qm', 'Remote only', '--allow-empty')
  run(receiver, 'push', '-q', 'origin', 'main')
  await updates.check(access, true)
  expect((await updates.incoming(local, '')).tracking).toEqual({ source: 'origin/main', ahead: 1, behind: 1 })
  run(sender, 'remote', 'set-url', 'origin', 'https://example.invalid/repo')
  await updates.check(access, true)
  expect((await updates.incoming(local, '')).tracking).toBeUndefined()
  updates.close()
})

test('tracking follows a differently named upstream and never substitutes the base for a deleted branch', async () => {
  await seed()
  run(receiver, 'checkout', '-qb', 'review')
  run(receiver, 'commit', '-qm', 'Review commit', '--allow-empty')
  run(receiver, 'push', '-q', 'origin', 'review')
  run(sender, 'remote', 'add', 'team', run(sender, 'remote', 'get-url', 'origin'))
  run(sender, 'fetch', '-q', 'team')
  run(sender, 'checkout', '-qb', 'work')
  run(sender, 'branch', '--set-upstream-to=team/review', 'work')
  const updates = new Updates(sender, 'work', 'main')
  const head = run(sender, 'rev-parse', 'HEAD')
  const access = { offline: true }
  await updates.check(access, true)
  expect((await updates.incoming(head, '')).tracking).toEqual({ source: 'team/review', ahead: 0, behind: 1 })
  run(receiver, 'push', '-q', 'origin', '--delete', 'review')
  await updates.check(access, true)
  expect((await updates.incoming(head, '')).tracking).toBeUndefined()
  updates.close()
})

test('incoming checks coalesce, ignore configured fetch destinations and keep independent local base commits', async () => {
  await seed()
  const initial = run(receiver, 'rev-parse', 'HEAD')
  await createTree(receiver, 'topic/work', target)
  await writeFile(join(receiver, 'only-local'), 'mine')
  const local = (await commitAll(receiver, 'Local base'))!.id
  await writeFile(join(sender, 'only-remote'), 'theirs')
  const remote = (await commitAll(sender, 'Remote base'))!.id
  await push(sender)
  run(receiver, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*')
  const updates = new Updates(target, 'topic/work', 'main')
  const access = { offline: true }
  const first = updates.check(access, false)
  expect(updates.check(access, true)).toBe(first)
  await first
  expect(updates.error).toBe('')
  expect(updates.check(access, false)).toBeUndefined()
  expect(run(receiver, 'rev-parse', 'main')).toBe(local)
  expect(run(receiver, 'rev-parse', 'origin/main')).toBe(remote)
  expect(run(target, 'rev-parse', 'HEAD')).toBe(initial)
  const { incoming, tracking } = await updates.incoming(initial, local)
  expect(tracking).toBeUndefined()
  expect(incoming.map(update => [update.source, update.tip])).toEqual([['origin/main', remote], ['main', local]])
  expect((await updates.incoming(initial, remote)).incoming.map(update => update.tip)).toEqual([remote])
  updates.close()
})

test('merge brings a conversation branch into the checked-out base and leaves it untouched on conflict', async () => {
  await seed()
  await createTree(sender, 'topic/clean', target)
  await writeFile(join(target, 'feature'), 'done\n')
  const made = await commitAll(target, 'Feature')
  await merge(sender, 'topic/clean')
  expect(run(sender, 'rev-parse', 'HEAD')).toBe(made!.id)
  expect(await history(target, 'main')).toMatchObject({ ahead: 0, behind: 0 })
  await writeFile(join(target, 'two layers.txt'), 'theirs\n')
  await commitAll(target, 'Theirs')
  await writeFile(join(sender, 'two layers.txt'), 'ours\n')
  const ours = await commitAll(sender, 'Ours')
  expect(await history(target, 'main')).toMatchObject({ ahead: 1, behind: 1 })
  await expect(merge(sender, 'topic/clean')).rejects.toThrow('conflicts')
  expect(run(sender, 'rev-parse', 'HEAD')).toBe(ours!.id)
  expect(run(sender, 'status', '--porcelain')).toBe('')
  expect(await read(join(sender, 'two layers.txt'), 'utf8')).toBe('ours\n')
  await expect(merge(sender, '--abort')).rejects.toThrow('Invalid branch')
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
