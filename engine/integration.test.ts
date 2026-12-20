import { afterEach, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agents, mention, type Runner } from './agents.ts'
import { Boards } from './boards.ts'
import { Connection } from './hub/client.ts'
import { Ledger } from './hub/ledger.ts'
import { service, type Directory } from './hub/service.ts'
import { Mesh } from './mesh.ts'
import { Outputs } from './output.ts'
import type { Profile } from './profile.ts'
import { id, text, type Hardware, type Identity } from './protocol.ts'
import { Store } from './storage.ts'
import type { GitView, HarnessRequest, Repo } from './types.ts'
import { Worktrees } from './worktrees.ts'
import * as vault from './vault/index.ts'

const project = 'gh-31'
const repo: Repo = { id: 31, fullName: 'north/clock', role: 'owner', defaultBranch: 'main', private: true }
const users: Record<string, Identity> = {
  north: { id: 5, login: 'north' },
  east: { id: 7, login: 'east' },
  west: { id: 9, login: 'west' },
}
const directory: Directory = {
  async identity(t) {
    if (!users[t]) throw Error('No identity')
    return users[t]
  },
  async repos(t) {
    return t === 'north' ? [repo] : t === 'east' ? [{ ...repo, role: 'editor' }] : []
  },
  async collaborators() {
    return [{ ...users.east, role: 'editor' }]
  },
  async repository() {
    return repo
  },
  async account(login) {
    return users[login]
  },
}
const cleanup: Array<() => Promise<unknown> | void> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})
function hub() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'torque-integration-')))
  const store = new Store(join(root, 'hub.sqlite'), randomBytes(32))
  const api = service(new Ledger(store), directory, new Set())
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: api.fetch, development: false })
  cleanup.push(async () => {
    await server.stop(true)
    api.close()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, store, url: server.url.href }
}
function device(name: string, accepting = true): Hardware {
  return {
    id: id(),
    name,
    os: 'macOS',
    arch: 'arm64',
    gpu: 'Integrated',
    cpu: 'Apple',
    memoryGB: 16,
    cores: 8,
    providers: ['codex', 'omp'],
    accepting,
  }
}
async function account(url: string, token: string, machine: Hardware) {
  const c = new Connection(url, token, machine, users[token].id)
  cleanup.push(() => c.close())
  await c.connect()
  return c
}
const updates = new EventTarget()
const changed = () => updates.dispatchEvent(new Event('change'))
function until(ok: () => boolean, description: string) {
  if (ok()) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const check = () => {
      if (ok()) {
        updates.removeEventListener('change', check)
        resolve()
      }
    }
    updates.addEventListener('change', check)
    cleanup.push(() => {
      updates.removeEventListener('change', check)
      if (!ok()) reject(Error(`Did not receive ${description}`))
    })
  })
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'user.name=QA',
      '-c',
      'user.email=qa@example.invalid',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'core.autocrlf=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim()
function clones(root: string) {
  const left = join(root, 'book')
  const right = join(root, 'desk')
  mkdirSync(left)
  git(left, 'init', '-q', '-b', 'main')
  writeFileSync(join(left, 'note'), 'base\n')
  writeFileSync(join(left, '.gitignore'), '.env\n')
  git(left, 'add', '.')
  git(left, 'commit', '-qm', 'base')
  git(root, 'clone', '-q', left, right)
  // Torque commits finished turns itself: never depend on this machine's Git settings.
  for (const cwd of [left, right]) {
    git(cwd, 'config', 'user.name', 'QA')
    git(cwd, 'config', 'user.email', 'qa@example.invalid')
    git(cwd, 'config', 'commit.gpgSign', 'false')
  }
  return { left, right }
}
async function session(root: string, url: string, name: string, runner?: Runner, login = 'north') {
  const hardware = device(name)
  const key = randomBytes(32)
  const path = join(root, name)
  const profile: Profile = {
    directory: path,
    key,
    hardware,
    store: new Store(join(path, 'private.sqlite'), key),
    settings: {
      identity: users[login],
      credential: login,
      hub: url,
      deviceId: hardware.id,
      name,
      accepting: true,
      provider: 'omp',
      model: 'default',
      clientId: '',
      apiKeys: {},
    },
  }
  const errors: string[] = []
  const events: Array<[string, Record<string, unknown>]> = []
  const send = (event: string, body: Record<string, unknown>) => {
    events.push([event, body])
    if (event === 'error') errors.push(String(body.message))
    if (event === 'approval') queueMicrotask(() => agents.approve(String(body.id), true))
    changed()
  }
  let agents: Agents
  const mesh = new Mesh(profile, {
    state: changed,
    change: changed,
    request: (...a) => agents.request(...a),
    frame: (f) => output.received(f),
    error: (e) => errors.push(e),
  })
  const trees = new Worktrees(mesh, send)
  const output = new Outputs(mesh, send)
  agents = new Agents(mesh, trees, output, send, runner)
  cleanup.push(async () => {
    await agents.stop()
    await output.close()
    await mesh.close()
    profile.store.close()
  })
  await mesh.refresh()
  const room = (await mesh.open(project))!
  mesh.start()
  return { hardware, agents, mesh, room, trees, output, errors, events, send }
}
async function tool(req: HarnessRequest, name: string, args: object) {
  const { TORQUE_TOOL_URL, TORQUE_TOOL_TOKEN } = req.mcp.env
  const response = await fetch(TORQUE_TOOL_URL, {
    method: 'POST',
    body: JSON.stringify({ name, args }),
    headers: { Authorization: `Bearer ${TORQUE_TOOL_TOKEN}` },
  })
  const body = (await response.json()) as { text: string; error?: string }
  if (!response.ok) throw Error(body.error)
  return body.text
}

test('membership follows GitHub with personal layouts, revocation, invitation and device isolation', async () => {
  const { url } = hub()
  const other = device('Other')
  const asleep = device('Private', false)
  const owner = await account(url, 'north', device('Laptop'))
  const editor = await account(url, 'east', other)
  const visitor = await account(url, 'west', device('Visitor'))
  await account(url, 'north', asleep)
  const list = async (c: Connection) => (await c.call({ op: 'list' })).catalog!
  expect((await list(editor))[0]).toMatchObject({ id: project, role: 'editor' })
  expect(await list(visitor)).toEqual([])
  await owner.call({ op: 'layout', project, group: 'Studio', hidden: true })
  expect((await list(owner))[0]).toMatchObject({ group: 'Studio', hidden: true })
  expect((await list(editor))[0].hidden).toBeUndefined()
  await expect(editor.call({ op: 'grant', project, login: 'west', role: 'editor' })).rejects.toThrow('Only an owner')
  await owner.call({ op: 'grant', project, login: 'west', role: 'viewer' })
  expect((await list(visitor))[0].role).toBe('viewer')
  await expect(visitor.call({ op: 'thread', id: id(), title: 'x', project, head: '' })).rejects.toThrow('read-only')
  await owner.call({ op: 'grant', project, login: 'east', role: 'none' })
  await owner.sync(project, repo.fullName)
  await expect(editor.call({ op: 'pull', project, after: 0 })).rejects.toThrow('No access')
  await owner.call({ op: 'grant', project, login: 'east', role: 'github' })
  expect((await list(editor))[0].role).toBe('editor')
  const mail = { op: 'mail' as const, kind: 'run', project, id: id(), body: {} }
  await expect(owner.call({ ...mail, to: other.id })).rejects.toThrow('offline')
  for (const kind of ['run', 'steer', 'models', 'snapshot', 'interact'])
    await expect(owner.call({ ...mail, kind, to: asleep.id })).rejects.toThrow('Enable remote')
  expect(() => mention('Delegate to @Studio', [{ ...asleep, name: 'Studio', login: 'north', online: false }])).toThrow(
    'offline'
  )
  const blocked = await fetch(url + 'v1/call', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://example.org' },
    body: '{}',
  })
  expect(blocked.status).toBe(400)
})

test('two executors stream turns, change harness, preserve Git layers both ways, fork and rewind without destroying history', async () => {
  const { root, url } = hub()
  const { left, right } = clones(root)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const files: string[] = []
  const commands: string[] = []
  const contexts: string[] = []
  const a = await session(root, url, 'Book', async (req) => {
    contexts.push(req.prompt)
    files.push(req.cwd)
    req.emit({ kind: 'text', text: `${req.provider} on Book` })
  })
  const b = await session(root, url, 'Desk Pro', async (req) => {
    files.push(req.cwd)
    contexts.push(req.prompt)
    req.emit({ kind: 'text', text: 'Analysing' })
    entered.resolve()
    await release.promise
    commands.push(await tool(req, 'torque_action', { source: 'write result.md "from desktop"' }))
    req.emit({ kind: 'text', text: ` with ${req.model}` })
  })
  a.room.setPath(left, '')
  b.room.setPath(right, '')
  const thread = await a.room.create()
  a.room.select(thread.id)
  await b.room.pull()
  b.room.select(thread.id)
  await until(() => a.mesh.devices.length === 2, 'both devices')
  expect(mention('Do this on @desk pro.', a.mesh.devices)?.id).toBe(b.hardware.id)
  const first = await a.agents.submit(a.room, thread, {
    prompt: 'first request',
    images: [],
    provider: 'omp',
    model: 'local',
    device: a.hardware.id,
  })
  await until(() => a.room.messages.get(first)?.state === 'done', 'first output')
  // The first turn that may edit moved the conversation into its own worktree.
  const own = a.room.bound(thread.id)
  expect(files[0]).toBe(own)
  expect(own).not.toBe(left)
  expect(git(own, 'branch', '--show-current')).toStartWith('torque/first-request-')
  writeFileSync(join(own, 'pushed-later'), 'secretless')
  git(own, 'add', 'pushed-later')
  git(own, 'commit', '-qm', 'not yet pushed')
  writeFileSync(join(own, 'note'), 'index\n')
  git(own, 'add', 'note')
  writeFileSync(join(own, 'note'), 'working\n')
  writeFileSync(join(own, 'untracked'), 'new')
  const second = await a.agents.submit(a.room, a.room.thread!, {
    prompt: '@Desk Pro finish',
    images: [],
    provider: 'codex',
    model: 'other',
    device: b.hardware.id,
  })
  await entered.promise
  await until(() => a.room.messages.get(second)?.parts.some((p) => p.text === 'Analysing') === true, 'streamed prefix')
  expect(a.room.messages.get(second)?.state).toBe('running')
  await expect(
    a.room.write({
      op: 'begin',
      thread: thread.id,
      project,
      expected: first,
      prompt: 'stale',
      device: a.hardware.id,
      provider: 'omp',
      images: [],
      model: 'default',
    })
  ).rejects.toThrow('Another device')
  release.resolve()
  await until(
    () => a.room.messages.get(second)?.state === 'done' || a.room.messages.get(second)?.state === 'failed',
    'desktop finish'
  )
  expect(text(a.room.messages.get(second)!)).toBe('Analysing with other')
  expect(commands[0]).toContain('Exit 0')
  expect(contexts[1]).toContain('first request')
  expect(a.events.some(([op]) => op === 'approval')).toBe(true)
  const remoteFork = await a.room.create('From desktop', second, thread.id)
  await b.room.pull()
  expect(b.room.path(remoteFork.id)).toBe(files[1])
  const third = await a.agents.submit(a.room, a.room.thread!, {
    prompt: 'back',
    images: [],
    provider: 'omp',
    model: 'local',
    device: a.hardware.id,
  })
  await until(() => a.room.messages.get(third)?.state === 'done', 'return handoff')
  for (const cwd of files.slice(1)) {
    expect(git(cwd, 'show', ':note')).toBe('index')
    expect(readFileSync(join(cwd, 'note'), 'utf8')).toBe('working\n')
    expect(readFileSync(join(cwd, 'untracked'), 'utf8')).toBe('new')
    expect(readFileSync(join(cwd, 'result.md'), 'utf8').trim()).toBe('from desktop')
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(git(own, 'rev-parse', 'HEAD'))
  }
  expect(git(right, 'status', '--porcelain')).toBe('')
  expect(readFileSync(join(left, 'note'), 'utf8')).toBe('base\n')
  expect(files[2]).not.toBe(own)
  const fork = await a.room.create('Parallel', first, thread.id)
  await a.room.write({ op: 'rewind', project, thread: thread.id, head: second, expected: third })
  await b.room.pull()
  expect(b.room.conversation.at(-1)?.id).toBe(second)
  const archive = b.room.sorted.find((t) => t.head === third)!
  b.room.select(archive.id)
  expect(b.room.conversation.map(text)).toContain('back')
  b.room.select(fork.id)
  expect(b.room.conversation.map(text)).toEqual(['first request', 'omp on Book'])
  expect([...a.errors, ...b.errors]).toEqual([])
}, 25_000)

test('invalid branches do not publish conversations; a failed handoff leaves the previous device in charge', async () => {
  const { root, url } = hub()
  const { left } = clones(root)
  const a = await session(root, url, 'Source', async (req) => req.emit({ kind: 'text', text: req.cwd }))
  a.room.setPath(left, '')
  await expect(a.trees.create(a.room, 'bad branch')).rejects.toThrow()
  expect(a.room.sorted).toEqual([])
  const b = await session(root, url, 'Rejected', async () => {
    throw Error('No checkout expected')
  })
  const thread = await a.room.create()
  a.room.select(thread.id)
  const failed = await a.room.write({
    op: 'begin',
    project,
    thread: thread.id,
    expected: '',
    prompt: 'handoff',
    images: [],
    provider: 'omp',
    model: 'default',
    device: b.hardware.id,
  })
  await b.room.write({
    op: 'output',
    project,
    id: failed.message!.id,
    acquired: false,
    state: 'failed',
    parts: [{ kind: 'error', text: 'checkout unavailable' }],
  })
  await a.room.pull()
  const mid = await a.agents.submit(a.room, a.room.thread!, {
    prompt: 'continue here',
    provider: 'omp',
    model: 'default',
    images: [],
    device: a.hardware.id,
  })
  await until(() => a.room.messages.get(mid)?.state === 'done', 'local recovery')
  // It ran here, from this device's checkout, without asking the device that failed.
  expect(a.room.bound(thread.id)).not.toBe('')
  expect(text(a.room.messages.get(mid)!)).toBe(a.room.bound(thread.id))
  expect(git(a.room.bound(thread.id), 'rev-parse', 'HEAD')).toBe(git(left, 'rev-parse', 'HEAD'))
}, 10000)

test('new GitHub cards create exactly one worktree with the selected model and card context, without stealing focus', async () => {
  const { root, url } = hub()
  const { left } = clones(root)
  const jobs: HarnessRequest[] = []
  const a = await session(root, url, 'Automation', async (req) => {
    jobs.push(req)
    req.emit({ kind: 'text', text: 'Reviewed' })
  })
  a.room.setPath(left, '')
  const main = await a.room.create()
  a.room.select(main.id)
  const board = new Boards(a.mesh, a.trees, a.agents, a.send)
  const items = [
    { id: 'card-old', content: { number: 1, title: 'Old card', repository: { nameWithOwner: repo.fullName } } },
  ]
  const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } })
  const projects = [
    {
      id: 'planning',
      number: 7,
      title: 'Planning',
      url: 'https://github.com/orgs/north/projects/7',
      field: { id: 'status', options: [{ id: 'ready', name: 'Ready' }] },
      items: page(items),
    },
  ]
  const original = globalThis.fetch
  const host: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } = globalThis
  const api = spyOn(host, 'fetch').mockImplementation(async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input)
    if (target.hostname !== 'api.github.com') return original(input, init)
    return target.pathname === '/graphql'
      ? Response.json({ data: { repository: { projectsV2: page(projects) } } })
      : Response.json([])
  })
  try {
    await board.refresh(a.room)
    await board.configure(a.room, 'planning', 'Review this issue', 'omp', 'reviewer')
    await board.poll()
    expect(jobs).toEqual([])
    items.push({
      id: 'card-new',
      content: { number: 2, title: 'New task', repository: { nameWithOwner: repo.fullName } },
    })
    await board.poll()
    await until(() => jobs.length === 1, 'workflow')
    await board.poll()
    expect(jobs).toHaveLength(1)
    expect(jobs[0].prompt).toContain('New task')
    expect(jobs[0].prompt).toContain('Review this issue')
    expect(jobs[0].model).toBe('reviewer')
    expect(git(jobs[0].cwd, 'branch', '--show-current')).toStartWith('torque/card-2-')
    expect(a.room.selected).toBe(main.id)
    const branch = await board.branch(a.room, 'card-new')
    expect(branch.origin).toBe(main.id)
    expect(board.references(a.room, '@north/clock#2')).toContain('New task')
    await board.configure(a.room, 'planning', '', 'omp', 'reviewer')
    items.push({
      id: 'card-late',
      content: { number: 3, title: 'Not automated', repository: { nameWithOwner: repo.fullName } },
    })
    await board.poll()
    expect(jobs).toHaveLength(1)
    expect(a.errors).toEqual([])
  } finally {
    api.mockRestore()
  }
}, 10000)

test('model delegation uses actual capability tools, isolates a remote child and returns its result', async () => {
  const { root, url } = hub()
  const { left, right } = clones(root)
  const a = await session(root, url, 'Laptop', async (req) => {
    // Uncommitted work of the delegating turn travels with the delegation.
    writeFileSync(join(req.cwd, 'task.txt'), 'Result from Studio')
    const devices = JSON.parse(await tool(req, 'torque_devices', {})) as Hardware[]
    const target = devices.find((d) => d.name === 'Studio')!
    req.emit({
      kind: 'text',
      text: await tool(req, 'torque_delegate', { device: target.id, prompt: 'Read the workspace', provider: 'omp' }),
    })
  })
  const b = await session(root, url, 'Studio', async (req) =>
    req.emit({ kind: 'text', text: readFileSync(join(req.cwd, 'task.txt'), 'utf8') })
  )
  a.room.setPath(left, '')
  b.room.setPath(right, '')
  const thread = await a.room.create()
  a.room.select(thread.id)
  await until(() => a.mesh.devices.length === 2, 'remote capabilities')
  const parent = await a.agents.submit(a.room, thread, {
    prompt: 'Choose the workstation',
    images: [],
    provider: 'codex',
    model: 'default',
    device: a.hardware.id,
  })
  await until(() => a.room.messages.get(parent)?.state !== 'running', 'delegation')
  expect(a.room.messages.get(parent)?.parts).toContainEqual({
    kind: 'text',
    text: 'Subagent done on Studio: Result from Studio',
  })
  expect(a.room.sorted.find((t) => t.origin === thread.id)?.title).toContain('Subagent · Studio')
  expect([...a.errors, ...b.errors]).toEqual([])
}, 18_000)

test('remote model discovery and live steering use the target computer and never expose its key', async () => {
  const { root, url } = hub()
  const { left, right } = clones(root)
  const a = await session(root, url, 'Laptop')
  const b = await session(root, url, 'Studio')
  a.room.setPath(left, '')
  b.room.setPath(right, '')
  const original = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const key = 'only-on-studio'
  let guided = false
  const endpoint = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.headers.get('authorization') !== `Bearer ${key}`) return new Response(null, { status: 401 })
      if (new URL(req.url).pathname === '/models') return Response.json({ data: [{ id: 'studio-model' }] })
      guided = (await req.text()).includes('Check the parser instead.')
      if (!guided) {
        original.resolve()
        await release.promise
      }
      return Response.json({
        choices: [{ message: { content: guided ? 'Parser checked.' : 'Not guided.' }, finish_reason: 'stop' }],
      })
    },
  })
  cleanup.push(async () => {
    release.resolve()
    await endpoint.stop(true)
  })
  b.mesh.profile.settings.apiKeys = { OPENAI_BASE_URL: endpoint.url.origin, OPENAI_API_KEY: key }
  const t = await a.room.create()
  a.room.select(t.id)
  await until(() => a.mesh.devices.length === 2, 'target machine')
  const models = await a.mesh.ask<string[]>(a.room, b.hardware.id, 'models', 'omp')
  expect(models).toContain('openai/studio-model')
  expect(models.join(' ')).not.toContain(key)
  const mid = await a.agents.submit(a.room, t, {
    prompt: 'Check the UI.',
    images: [],
    provider: 'omp',
    model: 'openai/studio-model',
    device: b.hardware.id,
  })
  await original.promise
  await a.agents.steer(a.room, mid, 'Check the parser instead.')
  await until(() => a.room.messages.get(mid)?.state !== 'running', 'guided reply')
  release.resolve()
  const message = a.room.messages.get(mid)!
  expect(message.state).toBe('done')
  expect(text(message)).toBe('Parser checked.')
  expect(message.parts.find((p) => p.title === 'Guidance')?.text).toContain('Check the parser instead.')
  expect(JSON.stringify(message)).not.toContain(key)
  expect([...a.errors, ...b.errors]).toEqual([])
}, 20_000)

test('an explicitly targeted local worker isolates inherited changes and can request a prior attachment', async () => {
  const { root, url } = hub()
  const { left } = clones(root)
  const image = { mime: 'image/png', base64: 'iVBORw0KGgo=' }
  let childDir = ''
  let inherited = ''
  let earlier = ''
  const a = await session(root, url, 'Laptop', async (req) => {
    if (req.prompt.includes('inspect photo')) {
      childDir = req.cwd
      inherited = readFileSync(join(req.cwd, 'note'), 'utf8')
      const mid = /torque_history_image · message ([a-f0-9-]+)/.exec(req.prompt)![1]
      const res = await fetch(req.mcp.env.TORQUE_TOOL_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${req.mcp.env.TORQUE_TOOL_TOKEN}` },
        body: JSON.stringify({ name: 'torque_history_image', args: { message: mid, index: 1 } }),
      })
      const data = (await res.json()) as { image: { base64: string } }
      earlier = data.image.base64
      writeFileSync(join(req.cwd, 'note'), 'child changes')
    }
    req.emit({ kind: 'text', text: 'Done.' })
  })
  a.room.setPath(left, '')
  const t = await a.room.create()
  a.room.select(t.id)
  const turn = {
    prompt: 'Attached photo',
    images: [image],
    provider: 'codex' as const,
    model: 'default',
    device: a.hardware.id,
  }
  const first = await a.agents.submit(a.room, t, turn)
  await until(() => a.room.messages.get(first)?.state !== 'running', 'photo')
  const own = a.room.bound(t.id)
  writeFileSync(join(own, 'note'), 'parent changes')
  const child = await a.room.create('Child', first, t.id)
  const mid = await a.agents.submit(a.room, child, { ...turn, prompt: 'inspect photo', images: [], isolate: true })
  await until(() => a.room.messages.get(mid)?.state !== 'running', 'isolated reply')
  expect(a.room.messages.get(mid)?.state).toBe('done')
  expect(earlier).toBe(image.base64)
  expect(childDir).not.toBe(own)
  expect(inherited).toBe('parent changes')
  expect(readFileSync(join(own, 'note'), 'utf8')).toBe('parent changes')
  expect(readFileSync(join(left, 'note'), 'utf8')).toBe('base\n')
  expect(
    a.events.some(([event, fields]) => event === 'approval' && String(fields.title).includes('earlier image'))
  ).toBe(true)
}, 12_000)

test('a watching device receives the live frame and can attach a remote region', async () => {
  const { root, url } = hub()
  const { left, right } = clones(root)
  const idle = async () => {
    throw Error('No agent expected')
  }
  const a = await session(root, url, 'Source', idle)
  const b = await session(root, url, 'Viewer', idle)
  const peer = await session(root, url, 'Other member', idle, 'east')
  a.room.setPath(left, '')
  b.room.setPath(right, '')
  const thread = await a.room.create()
  a.room.select(thread.id)
  await b.room.pull()
  b.room.select(thread.id)
  b.output.watch(true)
  await peer.room.pull()
  peer.room.select(thread.id)
  peer.output.watch(true)
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII='
  writeFileSync(join(left, 'output.png'), Buffer.from(image, 'base64'))
  await a.output.start(a.room, thread.id, { kind: 'image', value: 'output.png' }, left)
  await until(() => b.events.some(([event, f]) => event === 'frame' && !!f.image), 'remote display')
  const { image: region } = await b.output.interact(b.room, thread.id, {
    kind: 'crop',
    x: 0.5,
    y: 0,
    width: 0.5,
    height: 1,
  })
  expect(await new Bun.Image(Buffer.from(region!.base64, 'base64')).metadata()).toMatchObject({ width: 1, height: 1 })
  await until(() => peer.events.some(([event, f]) => event === 'frame' && !!f.image), 'other member display')
  const shot = await peer.output.interact(peer.room, thread.id, { kind: 'crop', x: 0, y: 0, width: 0.5, height: 1 })
  expect(await new Bun.Image(Buffer.from(shot.image!.base64, 'base64')).metadata()).toMatchObject({
    width: 1,
    height: 1,
  })
  await expect(peer.output.interact(peer.room, thread.id, { kind: 'click', x: 0, y: 0 })).rejects.toThrow('offline')
  await b.output.stop(thread.id)
  expect(a.events.some(([e, f]) => e === 'frame' && !f.image)).toBe(true)
  expect([...a.errors, ...b.errors]).toEqual([])
}, 12_000)

test('automatic environment sync preserves device rows, requires new-key review and encrypts history', async () => {
  const { root, url, store } = hub()
  const { left, right } = clones(root)
  const a = await session(root, url, 'A', async () => {
    throw Error('No agent expected')
  })
  const b = await session(
    root,
    url,
    'B',
    async () => {
      throw Error('No agent expected')
    },
    'east'
  )
  a.room.setPath(left, '')
  b.room.setPath(right, '')
  const name = '.env'
  const start = 'SHARED=first-value\nACCOUNT=north-id\n'
  await vault.apply(left, name, vault.version(start, [], 'north'), undefined)
  await a.trees.env.publish(a.room, name, ['ACCOUNT'], '')
  await b.room.pull()
  const version = b.room.history(name)[0]
  expect(version.content).not.toContain('north-id')
  await b.trees.env.sync(b.room, right)
  expect(await vault.readEnv(right, name)).toContain('first-value')
  await expect(b.trees.env.edit(b.room, name, 'ACCOUNT', 'one\nLEAK=two')).rejects.toThrow('single')
  writeFileSync(join(right, '.env.local'), 'ONLY_HERE=1\n', { mode: 0o600 })
  await b.trees.env.edit(b.room, name, 'ACCOUNT', 'east-id')
  expect(await vault.readEnv(right, name)).toContain('ACCOUNT=east-id')
  // The editor lists every local file and its literal rows; a row that is
  // private in the shared history shows this machine's value only here.
  expect(b.events.findLast(([event]) => event === 'environment')![1]).toMatchObject({
    file: name,
    files: ['.env', '.env.local'],
    exists: true,
    rows: [
      { key: 'SHARED', value: 'first-value' },
      { key: 'ACCOUNT', value: 'east-id' },
    ],
    privateKeys: ['ACCOUNT'],
  })
  const branch = await b.trees.create(b.room, 'env-test')
  expect(await vault.readEnv(b.room.path(branch.id), name)).toContain('ACCOUNT=east-id')
  writeFileSync(join(right, name), 'SHARED=second-value\nACCOUNT=east-id\n')
  await b.trees.env.sync(b.room, right)
  await a.room.pull()
  await a.trees.env.sync(a.room, left)
  expect(await vault.readEnv(left, name)).toBe('SHARED=second-value\nACCOUNT=north-id\n')
  expect(a.room.history(name).map((v) => v.author)).toEqual(['east', 'north'])
  writeFileSync(join(right, name), 'SHARED=second-value\nACCOUNT=east-id\nNEW=cannot-auto-share\n')
  await b.trees.env.sync(b.room, right)
  await a.room.pull()
  expect(a.room.history(name)[0].content).not.toContain('cannot-auto-share')
  await expect(
    a.room.write({ op: 'env', project, file: name, previous: version.id, content: '', privateKeys: [], changed: [] })
  ).rejects.toThrow('changed elsewhere')
  await a.room.write({
    op: 'action',
    project,
    id: id(),
    title: 'Build',
    source: 'echo sync-this-action',
    deleted: false,
  })
  await b.room.pull()
  expect([...b.room.actions.values()][0].source).toBe('echo sync-this-action')
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const bytes = readFileSync(join(root, 'hub.sqlite'))
  for (const s of ['second-value', 'first-value', 'sync-this-action', 'north-id', 'east-id'])
    expect(bytes.includes(s)).toBe(false)
  expect(JSON.stringify(a.room.history(name))).not.toContain('east-id')
  expect([...a.errors, ...b.errors]).toEqual([])
}, 12_000)

test('a conversation continues on this device while the device holding its checkout is offline', async () => {
  const { root, url } = hub()
  const { left, right } = clones(root)
  const used: string[] = []
  const a = await session(root, url, 'Book', async (req) => req.emit({ kind: 'text', text: 'from Book' }))
  const b = await session(root, url, 'Desk', async (req) => {
    used.push(req.cwd)
    req.emit({ kind: 'text', text: 'from Desk' })
  })
  a.room.setPath(left, '')
  b.room.setPath(right, '')
  const thread = await a.room.create()
  a.room.select(thread.id)
  const turn = { images: [], provider: 'omp' as const, model: 'default' }
  const first = await a.agents.submit(a.room, thread, { ...turn, prompt: 'start on the laptop', device: a.hardware.id })
  await until(() => a.room.messages.get(first)?.state === 'done', 'first turn')
  expect(a.room.messages.get(first)?.checkoutDevice).toBe(a.hardware.id)
  await a.mesh.close()
  await b.room.pull()
  b.room.select(thread.id)
  await until(() => !b.mesh.devices.some((d) => d.id === a.hardware.id && d.online), 'the laptop going offline')
  const second = await b.agents.submit(b.room, b.room.thread!, { ...turn, prompt: 'carry on', device: b.hardware.id })
  await until(() => b.room.messages.get(second)?.state !== 'running', 'the continued turn')
  const reply = b.room.messages.get(second)!
  expect(reply.state).toBe('done')
  expect(reply.parts[0]).toEqual({
    kind: 'status',
    text: 'Book is offline, so its uncommitted changes were not carried over.',
  })
  expect(text(reply)).toBe('from Desk')
  expect(reply.checkoutDevice).toBe(b.hardware.id)
  expect(used).toEqual([b.room.bound(thread.id)])
  expect(git(used[0], 'rev-parse', 'HEAD')).toBe(git(right, 'rev-parse', 'HEAD'))
  // Handing a turn to a device that is gone is still refused, and nothing is left running.
  await expect(
    b.agents.submit(b.room, b.room.thread!, { ...turn, prompt: 'send it back', device: a.hardware.id })
  ).rejects.toThrow('offline')
  expect(b.room.messages.get(b.room.thread!.head)?.state).toBe('done')
  expect(b.errors).toEqual([])
}, 15_000)

test('a discarded conversation leaves the lists on every device and can never be continued', async () => {
  const { root, url } = hub()
  const { left } = clones(root)
  const release = Promise.withResolvers<void>()
  const a = await session(root, url, 'Laptop', async (req) => {
    await release.promise
    req.emit({ kind: 'text', text: 'Hello.' })
  })
  const b = await session(root, url, 'Desk')
  cleanup.push(() => release.resolve())
  a.room.setPath(left, '')
  const kept = await a.room.create('Kept')
  const thread = await a.room.create()
  a.room.select(thread.id)
  const turn = { images: [], provider: 'omp' as const, model: 'default', device: a.hardware.id }
  const mid = await a.agents.submit(a.room, thread, { ...turn, prompt: '/chat hello' })
  const discard = { op: 'discard' as const, project, thread: thread.id }
  await expect(a.room.write({ ...discard, expected: mid })).rejects.toThrow('Stop the running turn first.')
  release.resolve()
  await until(() => a.room.messages.get(mid)?.state === 'done', 'the reply')
  // A chat turn only reads: the conversation never needed a worktree.
  expect(a.room.bound(thread.id)).toBe('')
  await expect(a.room.write({ ...discard, expected: '' })).rejects.toThrow('Another device')
  await a.room.write({ ...discard, expected: mid })
  expect(a.room.sorted.map((t) => t.id)).toEqual([kept.id])
  expect(a.room.thread).toBeUndefined()
  expect(() => a.room.select(thread.id)).toThrow('no longer available')
  await a.room.pull()
  await b.room.pull()
  for (const room of [a.room, b.room]) expect(room.sorted.map((t) => t.id)).toEqual([kept.id])
  await expect(b.room.write({ ...discard, expected: mid })).rejects.toThrow('Conversation not found.')
  await expect(b.room.create('Fork', mid, thread.id)).rejects.toThrow('Conversation not found.')
  await expect(
    b.room.write({ op: 'begin', project, thread: thread.id, expected: mid, prompt: 'again', ...turn })
  ).rejects.toThrow('Conversation not found.')
  await b.room.pull()
  expect(b.room.sorted.map((t) => t.id)).toEqual([kept.id])
  expect([...a.errors, ...b.errors]).toEqual([])
}, 10_000)

test('only an editing turn gets a worktree; its changes are committed, merged into the project folder and released', async () => {
  const { root, url } = hub()
  const { left } = clones(root)
  const used: string[] = []
  const a = await session(root, url, 'Laptop', async (req) => {
    if (used.push(req.cwd) === 2) {
      writeFileSync(join(req.cwd, 'feature.txt'), 'made by the agent\n')
      writeFileSync(join(req.cwd, 'note'), 'changed\n')
      writeFileSync(join(req.cwd, '.env.local'), 'TOKEN=device-only\n')
    }
    req.emit({ kind: 'text', text: 'Done.' })
  })
  a.room.setPath(left, '')
  const thread = await a.room.create()
  a.room.select(thread.id)
  const turn = { images: [], provider: 'omp' as const, model: 'default', device: a.hardware.id }
  const plan = await a.agents.submit(a.room, thread, { ...turn, prompt: '/plan Outline the feature' })
  await until(() => a.room.messages.get(plan)?.state === 'done', 'the plan')
  expect(used).toEqual([left])
  expect(a.room.bound(thread.id)).toBe('')
  expect(git(left, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
  const edit = await a.agents.submit(a.room, a.room.thread!, { ...turn, prompt: 'Add the feature\nand its notes' })
  await until(() => a.room.messages.get(edit)?.state === 'done', 'the edit')
  const own = a.room.bound(thread.id)
  expect(used[1]).toBe(own)
  expect(own.startsWith(join(root, 'Laptop', 'trees', project))).toBe(true)
  expect(git(own, 'branch', '--show-current')).toMatch(/^torque\/plan-outline-the-feature-[0-9a-f]{6}$/)
  expect(git(own, 'log', '-1', '--format=%s')).toBe('Add the feature')
  expect(git(own, 'show', '--format=', '--name-only', 'HEAD').split('\n').sort()).toEqual(['feature.txt', 'note'])
  expect(git(own, 'status', '--porcelain')).toBe('?? .env.local')
  const head = git(own, 'rev-parse', 'HEAD')
  expect(a.room.messages.get(edit)?.parts.at(-1)).toEqual({
    kind: 'status',
    text: `Committed ${head.slice(0, 7)} · 2 files`,
  })
  expect(git(left, 'status', '--porcelain')).toBe('')
  expect(readFileSync(join(left, 'note'), 'utf8')).toBe('base\n')
  const view = async () => {
    await a.trees.refresh(a.room)
    return a.events.findLast(([event]) => event === 'git')![1].state as GitView
  }
  expect(await view()).toMatchObject({ own: true, base: 'main', ahead: 1, behind: 0, pr: '', head })
  expect((await view()).commits.map((c) => [c.subject, c.ahead])).toEqual([
    ['Add the feature', true],
    ['base', false],
  ])
  await a.trees.merge(a.room)
  expect(git(left, 'branch', '--show-current')).toBe('main')
  expect(git(left, 'rev-parse', 'HEAD')).toBe(head)
  expect(readFileSync(join(left, 'feature.txt'), 'utf8')).toBe('made by the agent\n')
  expect(existsSync(join(left, '.env.local'))).toBe(false)
  expect(await view()).toMatchObject({ ahead: 0, behind: 0 })
  // Deleting the conversation keeps a worktree Git will not remove cleanly, and always the branch.
  await a.room.write({ op: 'discard', project, thread: thread.id, expected: edit })
  await a.trees.release(a.room, thread.id)
  expect(existsSync(own)).toBe(true)
  expect(a.events.some(([event, f]) => event === 'notice' && String(f.message).includes(own))).toBe(true)
  rmSync(join(own, '.env.local'))
  await a.trees.release(a.room, thread.id)
  expect(existsSync(own)).toBe(false)
  expect(a.room.bound(thread.id)).toBe('')
  expect(git(left, 'branch', '--list', 'torque/*')).toContain('torque/plan-outline-the-feature-')
  expect(a.errors).toEqual([])
}, 15_000)
