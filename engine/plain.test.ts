import { afterEach, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile as read, realpath, rm, symlink, writeFile as seed } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agents } from './agents.ts'
import { listFiles, readFile, searchFiles, writeFile } from './git/files.ts'
import { git } from './git/process.ts'
import { Finder } from './mentions.ts'
import { Mesh } from './mesh.ts'
import { Outputs } from './output.ts'
import { id, type Message } from './protocol.ts'
import { Store } from './storage.ts'
import { Worktrees } from './worktrees.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

async function workspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'torque-plain-')))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const key = randomBytes(32)
  const store = new Store(':memory:', key)
  const device = id()
  const done = Promise.withResolvers<Message>()
  const mesh = new Mesh({
    directory: join(root, 'profile'), key, store,
    hardware: {
      id: device, name: 'Desk', os: 'macOS', arch: 'arm64', cpu: 'Apple', gpu: 'Integrated',
      memoryGB: 16, cores: 8, providers: ['codex'], accepting: false,
    },
    settings: {
      deviceId: device, name: 'Desk', hub: '', clientId: '', accepting: false,
      model: 'default', provider: 'codex', apiKeys: {},
    },
  }, {
    state() {}, frame() {}, request: async () => undefined,
    error: (message) => done.reject(Error(message)),
    change(room) {
      const message = room.messages.get(room.thread?.head || '')
      if (message?.role === 'assistant' && message.state !== 'running') done.resolve(message)
    },
  })
  const states: unknown[] = []
  const trees = new Worktrees(mesh, (event, body) => {
    if (event === 'git') states.push(body.state)
  })
  cleanup.push(async () => {
    await mesh.close()
    store.close()
  })
  const parent = join(root, 'projects')
  await mkdir(parent)
  return { parent, mesh, trees, states, device, done }
}

test('project creation reserves one new folder and never reuses or removes an existing entry', async () => {
  const { parent, trees, mesh } = await workspace()
  for (const name of ['', '  ', '.', '..', '../other', 'a/b', 'a\\b', '.GiT', 'git~1', 'ｃｏｎ.txt', 'a:', 'a?', 'a\nb', 'a.'])
    await expect(trees.createProject(name, parent)).rejects.toThrow()
  await expect(trees.createProject('new', 'relative')).rejects.toThrow(/absolute/)
  await expect(trees.createProject('new', join(parent, 'missing'))).rejects.toThrow(/not found/)
  expect(await readdir(parent)).toEqual([])
  const name = '新しい 作業'
  const project = await trees.createProject(name, parent)
  expect(project).toMatchObject({ name, local: true, role: 'owner' })
  const cwd = mesh.room(project.id).root
  expect(cwd).toBe(join(parent, name))
  expect(await readdir(cwd)).toEqual([])
  await expect(trees.createProject(name, parent)).rejects.toThrow(/already exists/)
  await seed(join(cwd, 'keep'), 'original')
  await expect(trees.createProject(name, parent)).rejects.toThrow(/already exists/)
  expect(await read(join(cwd, 'keep'), 'utf8')).toBe('original')
  await expect(trees.add(join(cwd, 'keep'))).rejects.toThrow()
  await expect(writeFile('', 'keep', 'wrong')).rejects.toThrow(/absolute/)
})

test('a first local turn, terminal and editor stay in the chosen folder inside a committed parent repo', async () => {
  const { parent, trees, mesh, device, states, done } = await workspace()
  await git(parent, ['init', '-q', '-b', 'parent'])
  await seed(join(parent, 'note'), 'parent')
  await git(parent, ['add', 'note'])
  await git(parent, ['-c', 'commit.gpgSign=false', 'commit', '-qm', 'base'], {
    isolated: true, author: { name: 'QA', email: 'qa@example.invalid' },
  })
  const project = await trees.createProject('Child project', parent)
  const room = (await mesh.open(project.id))!
  const cwd = join(parent, 'Child project')
  expect((await trees.add(cwd)).id).toBe(project.id)
  expect(room.root).toBe(cwd)
  expect(trees.plain(room)).toBe(true)
  await trees.refresh(room)
  expect(states).toEqual([null])
  await expect(trees.commit(room, 'wrong checkout')).rejects.toThrow(/Git/)
  expect(await listFiles(cwd)).toEqual([])
  await expect(readFile(cwd, 'note')).rejects.toThrow()
  const thread = await room.create()
  room.select(thread.id)
  const output = new Outputs(mesh, () => {})
  const agents = new Agents(mesh, trees, output, () => {}, async (req) => {
    await seed(join(req.cwd, 'note'), 'agent')
    req.emit({ kind: 'text', text: 'Done' })
  })
  cleanup.push(async () => {
    await agents.stop()
    await output.close()
  })
  const turn = { prompt: 'write note', provider: 'codex' as const, model: 'default', images: [], device }
  await agents.submit(room, thread, turn)
  const message = await done.promise
  expect(message.state).toBe('done')
  expect(message.tree).toBeUndefined()
  expect(room.bound(thread.id)).toBe('')
  const file = await readFile(cwd, 'note')
  expect(file.text).toBe('agent')
  await writeFile(cwd, 'note', 'edited', file.version)
  expect(await read(join(cwd, 'note'), 'utf8')).toBe('edited')
  expect(await read(join(parent, 'note'), 'utf8')).toBe('parent')
  expect((await output.script(room, thread.id, cwd, 'echo "%ROOT%"')).output.trim()).toBe(cwd)
  expect(await readdir(cwd)).toEqual(['note'])
  await expect(agents.submit(room, room.thread!, { ...turn, isolate: true })).rejects.toThrow(/Git/)

  await git(cwd, ['init', '-q', '-b', 'child'])
  await trees.refresh(room)
  expect(states.at(-1)).toMatchObject({ root: cwd, branch: 'child', head: '' })
  expect(trees.plain(room)).toBe(false)
  expect((await trees.add(cwd)).id).toBe(project.id)
  expect((await trees.add(parent)).id).not.toBe(project.id)
})

test('plain @ and search skip private, generated, ignored and linked paths and switch to the Git index after init', async () => {
  const { parent, trees, mesh } = await workspace()
  const cwd = join(parent, 'existing')
  await mkdir(cwd)
  await seed(join(parent, 'external-note'), 'outside')
  await symlink(parent, join(cwd, 'alias'), 'junction')
  await seed(join(cwd, '.gitignore'), 'ignored/\n')
  for (const dir of ['src', 'ignored', 'vendor', 'node_modules', 'build', '.ssh', '.hg', 'nested/.git']) {
    await mkdir(join(cwd, dir), { recursive: true })
    await seed(join(cwd, dir, 'note.ts'), '')
  }
  await seed(join(cwd, 'src', '.env.note'), '')
  await seed(join(cwd, 'src', 'note.pem'), '')
  const project = await trees.add(cwd)
  expect(mesh.room(project.id).root).toBe(cwd)
  const finder = new Finder()
  expect((await finder.find(cwd, 'note')).map((item) => item.path)).toEqual(['src/note.ts'])
  expect((await searchFiles(cwd, 'note')).map((item) => item.path)).toEqual(['src/note.ts'])
  await expect(readFile(cwd, 'alias/external-note')).rejects.toThrow()
  await git(cwd, ['init', '-q'])
  await git(cwd, ['add', '-f', 'ignored/note.ts'])
  expect((await finder.find(cwd, 'ignored/note', true))[0]?.path).toBe('ignored/note.ts')
  expect((await searchFiles(cwd, 'ignored/note'))[0]?.path).toBe('ignored/note.ts')
})
