import { afterEach, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Desktop, rootSpellings } from './desktop.ts'
import { Guard } from './guard.ts'
import { Assist } from './assist.ts'
import type { Outlets } from './notify.ts'
import { Ledger } from './hub/ledger.ts'
import { service, type Directory } from './hub/service.ts'
import type { Profile, Settings } from './profile.ts'
import { id, type Identity, type Message } from './protocol.ts'
import { Store } from './storage.ts'
import type { GitView, Repo } from './types.ts'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})
// A signed-out device with nothing installed that it would ask about itself.
async function desktop(
  apiKeys: Record<string, string> = {},
  signedIn: Partial<Settings> = {},
  assist?: Assist,
  outlets?: Outlets
) {
  const directory = mkdtempSync(join(tmpdir(), 'torque-desktop-'))
  const key = randomBytes(32)
  const store = new Store(join(directory, 'desktop.sqlite'), key)
  const deviceId = id()
  const settings: Settings = {
    deviceId,
    name: 'Bench',
    accepting: false,
    provider: 'omp',
    model: 'default',
    hub: '',
    apiKeys,
    clientId: '',
    ...signedIn,
  }
  const hardware = {
    id: deviceId,
    name: 'Bench',
    accepting: false,
    os: 'macOS',
    arch: 'arm64',
    cpu: 'Test',
    cores: 1,
    memoryGB: 1,
    gpu: 'None',
    providers: ['omp' as const],
  }
  const profile: Profile = { directory, key, store, settings, hardware }
  const states: Record<string, unknown>[] = []
  const errors: unknown[] = []
  const events: Array<[string, Record<string, unknown>]> = []
  const sources = {
    openRouter: async () => [{ id: 'deepseek/deepseek-v4-flash', price: 1 }],
    standard: async () => '',
  }
  const guard = new Guard(
    () => profile.settings.apiKeys,
    async () => '',
    sources
  )
  const launch = (connected?: () => void) => new Desktop(
    profile,
    (event, fields) => {
      events.push([event, fields])
      if (event === 'state') {
        states.push(fields)
        if (fields.connected) connected?.()
      }
      if (event === 'error') errors.push(fields.message)
    },
    { guard, assist, offline: true, outlets }
  )
  let app = launch()
  const restart = async (connected?: () => void) => {
    await app.close()
    events.length = states.length = 0
    profile.store = new Store(join(directory, 'desktop.sqlite'), key)
    app = launch(connected)
    await app.start()
    return app
  }
  cleanup.push(async () => {
    await app.close()
    rmSync(directory, { recursive: true, force: true })
  })
  await app.start()
  const settled = async (ok: (state: Record<string, unknown>) => boolean) => {
    for (let turn = 0; turn < 50 && !ok(states.at(-1)!); turn++) await Promise.resolve()
    return states.at(-1)!
  }
  return { app, states, errors, events, profile, settled, directory, restart }
}
function repository() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'torque-folder-')))
  cleanup.push(() => rmSync(path, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', '-b', 'main', path])
  return path
}

// GitHub and a hub, as far as signing in needs them: a token is its account's login.
const users: Record<string, Identity> = { north: { id: 5, login: 'north' }, east: { id: 7, login: 'east' } }
const shared: Repo = { id: 31, fullName: 'north/clock', role: 'owner', defaultBranch: 'main', private: true }
function github() {
  const real = globalThis.fetch
  const host: { fetch: typeof fetch } = globalThis
  const mock = spyOn(host, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== 'https://api.github.com') return real(input, init)
    const user = users[request.headers.get('authorization')?.split(' ').at(-1) ?? '']
    if (!user) return new Response(null, { status: 401 })
    if (url.pathname === '/user') return Response.json(user)
    if (url.pathname === '/repos/north/clock' && user.id === users.north.id)
      return Response.json({ id: shared.id, full_name: shared.fullName, default_branch: shared.defaultBranch,
        private: true, permissions: { admin: true } })
    return Response.json([])
  }) as typeof fetch)
  cleanup.push(() => mock.mockRestore())
}
function hub(repos?: Directory['repos'], prepare?: (ledger: Ledger) => void) {
  const root = mkdtempSync(join(tmpdir(), 'torque-hub-'))
  const store = new Store(join(root, 'hub.sqlite'), randomBytes(32))
  const directory: Directory = {
    identity: async (token) => users[token] ?? Promise.reject(Error('No identity')),
    repos: repos ?? (async (token) => (token === 'north' ? [shared] : [])),
    collaborators: async () => [],
    repository: async () => shared,
    account: async (login) => users[login],
  }
  const ledger = new Ledger(store)
  prepare?.(ledger)
  const api = service(ledger, directory, new Set())
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: api.fetch, development: false })
  cleanup.push(async () => {
    await server.stop(true)
    api.close()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  return server.url.href.replace(/\/$/, '')
}
const accounts = (state: Record<string, unknown>) => state.accounts as { id: string; login: string; active: boolean }[]
const assistant = (state: Record<string, unknown>) => state.assist as { provider: string; model: string }

test('approvals are automatic until turned off, and the choice is saved', async () => {
  const { app, states, profile, errors } = await desktop()
  expect(states.at(-1)).toMatchObject({ approvals: 'auto', guardModel: '' })
  await app.execute({ op: 'approvals', mode: 'ask' })
  expect(states.at(-1)?.approvals).toBe('ask')
  expect(profile.store.get<Settings>('desktop', 'settings')?.approvals).toBe('ask')
  await app.execute({ op: 'approvals', mode: 'auto' })
  expect(states.at(-1)?.approvals).toBe('auto')
  await expect(app.execute({ op: 'approvals', mode: 'never' })).rejects.toThrow()
  expect(profile.settings.approvals).toBe('auto')
  expect(errors).toEqual([])
})

test('a level the chosen model does not list is refused before a turn starts', async () => {
  const { app, events } = await desktop()
  await app.execute({ op: 'add', path: repository() })
  await app.execute({ op: 'models', provider: 'omp' })
  const listed = events.findLast(([event]) => event === 'models')![1].models as Record<string, unknown>[]
  expect(listed[0]).toEqual({ id: 'default', name: 'Default', detail: '', efforts: [], effort: '' })
  const send = { op: 'send', prompt: 'hello', provider: 'omp', model: 'default' }
  await expect(app.execute({ ...send, effort: 'high' })).rejects.toThrow('Default does not accept high effort.')
  // Codex's ways of working are levels of no other harness.
  await expect(app.execute({ ...send, effort: 'ultra' })).rejects.toThrow('Default does not accept ultra effort.')
  await expect(app.execute({ ...send, effort: 'Ultra!' })).rejects.toThrow()
  await expect(app.execute({ ...send, fast: 'priority' })).rejects.toThrow('Default has no fast mode.')
  expect(events.some(([event]) => event === 'sent')).toBe(false)
})

test('the open conversation names every spelling of its root, longest first', async () => {
  const { app, states } = await desktop()
  expect(states.at(-1)?.roots).toEqual([])
  const path = repository()
  await app.execute({ op: 'add', path })
  const roots = states.at(-1)!.roots as string[]
  expect(roots).toContain(path)
  expect(roots).toEqual([...roots].sort((a, b) => b.length - a.length))
  // The temporary folder of macOS is reached with and without /private.
  if (process.platform === 'darwin') expect(roots).toEqual([path, path.replace(/^\/private/, '')])

  const link = join(path, 'link')
  symlinkSync(path, link)
  expect(rootSpellings(link + '/')).toContain(link)
  expect(rootSpellings(link + '/')).toContain(path)
  expect(rootSpellings(link + '/').every((spelling) => !/[\\/]$/.test(spelling))).toBe(true)
  // A folder that is gone keeps the name it was stored under.
  expect(rootSpellings(join(path, 'missing'))[0]).toBe(join(path, 'missing'))
  expect(rootSpellings('')).toEqual([])
})

test('a local project needs neither Git nor a login; requests to work elsewhere stop before dispatch', async () => {
  const { app, states, events, directory } = await desktop()
  const parent = realpathSync(directory)
  const path = join(parent, 'First project')
  await app.execute({ op: 'createProject', name: basename(path), parent })
  const project = states.at(-1)!.project as string
  expect(project.startsWith('local-')).toBe(true)
  expect(states.at(-1)).toMatchObject({ thread: '', root: path, cwd: path })
  expect(readdirSync(path)).toEqual([])
  await expect(app.execute({ op: 'createProject', name: basename(path), parent })).rejects.toThrow('already exists')
  for (const op of ['diff', 'discard', 'stage', 'push'])
    await expect(app.execute({ op, path: 'file' })).rejects.toThrow('Git')
  const remote = id()
  await app.execute({ op: 'send', prompt: 'Build it', provider: 'codex', device: remote })
  await app.execute({ op: 'run', source: 'echo remote', device: remote })
  expect(events.filter(([kind]) => kind === 'syncNeeded').map(([, e]) => e)).toEqual([
    { project, device: remote }, { project, device: remote, source: 'echo remote' },
  ])
  expect(events.some(([kind]) => kind === 'sent' || kind === 'job')).toBe(false)
  expect(states.at(-1)!.thread).toBe('')
  await expect(app.execute({ op: 'reviewSync', id: project })).rejects.toThrow('GitHub')
  expect(readdirSync(path)).toEqual([])
  await app.execute({ op: 'initGit', id: project })
  expect(readdirSync(path)).toEqual(['.git'])
  expect(events.findLast(([kind]) => kind === 'git')![1]).toMatchObject({ state: { head: '', branch: 'main' } })
  expect(execFileSync('git', ['remote'], { cwd: path, encoding: 'utf8' })).toBe('')
})

test('sync requires a fresh review, then links the folder without sharing its local history or settings', async () => {
  github()
  const options = { hub: hub(), identity: users.north, credential: 'north' }
  const { app, states, events, directory } = await desktop({}, options)
  const project = () => states.at(-1)!.project as string
  const parent = realpathSync(directory)
  await app.execute({ op: 'createProject', name: 'clock', parent })
  const folder = join(parent, 'clock')
  const local = project()
  await app.execute({ op: 'action', source: 'echo local-only' })
  await app.execute({ op: 'look', id: local, icon: 'cloud', color: 'blue' })
  await app.execute({ op: 'layout', id: local, group: 'personal' })
  writeFileSync(join(folder, 'app.ts'), 'let clock = 1')
  writeFileSync(join(folder, '.env'), 'not shared')
  const review = async () => {
    await app.execute({ op: 'reviewSync', id: local })
    return events.findLast(([kind]) => kind === 'syncReview')![1]
  }
  const confirm = (key: unknown) => app.execute({ op: 'syncProject', id: local, name: 'clock', review: key })
  const first = await review()
  expect(first).toMatchObject({ project: local, files: ['app.ts'], excluded: ['.env'], head: '' })
  expect(first).not.toHaveProperty('fingerprint')
  expect(first).not.toHaveProperty('pending')
  writeFileSync(join(folder, 'app.ts'), 'let clock = 2')
  await expect(confirm(first.key)).rejects.toThrow(/review/i)
  await expect(confirm(first.key)).rejects.toThrow(/review/i)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim()
  expect(git('remote')).toBe('')
  expect(git('ls-files')).toBe('')
  git('remote', 'add', 'origin', 'https://example.invalid/not-github')
  await expect(review()).rejects.toThrow('non-GitHub')
  expect(git('remote', 'get-url', 'origin')).toBe('https://example.invalid/not-github')
  git('remote', 'set-url', 'origin', 'https://github.com/north/clock.git')
  const existing = await review()
  expect(existing).toMatchObject({ existing: 'north/clock', private: true })
  git('remote', 'set-url', 'origin', 'https://github.com/north/another.git')
  await expect(confirm(existing.key)).rejects.toThrow(/origin changed/i)
  expect(project()).toBe(local)
  git('remote', 'set-url', 'origin', 'https://github.com/north/clock.git')
  await confirm((await review()).key)
  expect(states.at(-1)).toMatchObject({ project: 'gh-31', thread: '', root: folder, cwd: folder, actions: [] })
  expect(git('ls-files')).toBe('')
  const catalog = (e: typeof events) => e.findLast(([kind]) => kind === 'projects')![1].projects as {id:string;linked?:string}[]
  expect(catalog(events)).toContainEqual(expect.objectContaining({ id: 'gh-31', linked: local }))
  expect(catalog(events)).toContainEqual(expect.objectContaining({ id: local, linked: 'gh-31' }))
  await app.execute({ op: 'project', id: local })
  expect(states.at(-1)!.actions).toMatchObject([{ source: 'echo local-only' }])
  const other = await desktop({}, options)
  expect(catalog(other.events)).toMatchObject([{ id: 'gh-31', group: 'personal', color: 'blue', icon: 'cloud', hidden: false }])
  expect(catalog(other.events)[0].linked).toBeUndefined()
  await other.app.execute({ op: 'project', id: 'gh-31' })
  expect(other.states.at(-1)).toMatchObject({ project: 'gh-31', thread: '', root: '', actions: [] })
  expect(existsSync(join(other.directory, 'clock'))).toBe(false)
  await app.execute({ op: 'addAccount', method: 'token', token: 'east' })
  expect(catalog(events)).toHaveLength(1)
  expect(catalog(events)[0]).toMatchObject({ id: local })
  expect(catalog(events)[0].linked).toBeUndefined()
  await app.execute({ op: 'switchAccount', id: '5' })
  expect(catalog(events)).toContainEqual(expect.objectContaining({ id: 'gh-31', linked: local }))
}, 20_000)

test('a held login cannot delay saved history or other folders; revoked grants leave the next launch', async () => {
  const login = Promise.withResolvers<void>()
  const grants = Promise.withResolvers<Repo[]>()
  const connected = Promise.withResolvers<void>()
  let returning = false
  let ledger!: Ledger
  const url = hub(async () => {
    if (!returning) return [shared]
    login.resolve()
    return grants.promise
  }, (hub) => { ledger = hub })
  const { app, events, states, profile, restart, directory } = await desktop({}, {
    identity: users.north, credential: 'north', hub: url,
  })
  await app.execute({ op: 'createProject', name: 'notes', parent: directory })
  const local = states.at(-1)!.project
  await app.execute({ op: 'action', source: 'echo local' })

  const actor = { user: users.north, deviceId: profile.hardware.id }
  const project = 'gh-31'
  const thread = id()
  ledger.execute(actor, { op: 'thread', project, id: thread, title: 'Clock', head: '' })
  const { message } = ledger.execute(actor, {
    op: 'begin', project, thread, expected: '', prompt: 'time?', images: [],
    provider: 'omp', model: 'default', device: actor.deviceId,
  })
  ledger.execute(actor, {
    op: 'output', project, id: message!.id, acquired: true, state: 'done', parts: [{ kind: 'text', text: 'nine' }],
  })
  await app.execute({ op: 'addRepo', id: project })
  returning = true
  const reopened = restart(connected.resolve)
  try {
    await login.promise
    // No timer or latency threshold: the hub cannot answer until the assertions finish.
    expect(states.at(-1)).toMatchObject({ connected: false, project, thread })
    expect(events.findLast(([kind]) => kind === 'history')?.[1]).toMatchObject({
      project, thread, messages: [{ parts: [{ text: 'time?' }] }, { parts: [{ text: 'nine' }] }],
    })
    expect(events.find(([kind, e]) => kind === 'threads' && e.project === project)?.[1].threads)
      .toMatchObject([{ id: thread, title: 'Clock', agent: { state: 'done', prompt: 'time?' } }])
    expect(events.find(([kind, e]) => kind === 'threads' && e.project === local)?.[1].threads).toEqual([])
    const restored = await reopened
    await restored.execute({ op: 'project', id: local })
    expect(states.at(-1)).toMatchObject({ project: local, actions: [{ source: 'echo local' }] })
    await restored.execute({ op: 'open', project, id: thread })
    expect(states.at(-1)).toMatchObject({ connected: false, project, thread })
    await restored.execute({ op: 'project', id: local })
  } finally {
    grants.resolve([])
  }
  await connected.promise
  expect(states.at(-1)).toMatchObject({ project: local, connected: true })
  expect(events.findLast(([kind]) => kind === 'projects')?.[1].projects).toMatchObject([{ id: local }])
  await restart()
  expect(events.some(([kind, e]) => kind === 'threads' && e.project === project)).toBe(false)
  expect(states.at(-1)).toMatchObject({ project: local })
})

test('local startup lists projects beyond a sweep and preserves an explicit draft over old conversations', async () => {
  const { app, events, states, profile, directory, restart } = await desktop()
  for (let n = 0; n < 26; n++)
    await app.execute({ op: 'createProject', parent: directory, name: `folder-${n}` })
  const project = String(states.at(-1)!.project)
  await app.execute({ op: 'new' })
  const actor = { user: { id: 0, login: 'local' }, deviceId: profile.hardware.id }
  const ledger = new Ledger(new Store(join(directory, 'local-0.sqlite'), profile.key))
  const visible = id()
  try {
    const deleted = id()
    for (const [key, title] of [[visible, 'Notes'], [deleted, 'Gone'], [id(), 'New conversation']])
      ledger.execute(actor, { op: 'thread', project, id: key, title, head: '' })
    ledger.execute(actor, { op: 'discard', project, thread: deleted, expected: '' })
  } finally {
    ledger.store.close()
  }
  await app.execute({ op: 'project', id: events.find(([kind]) => kind === 'threads')![1].project })
  const next = await restart()
  expect(events.findLast(([kind, e]) => kind === 'threads' && e.project === project)?.[1].threads)
    .toEqual([expect.objectContaining({ id: visible, title: 'Notes' })])
  await next.execute({ op: 'project', id: project })
  await restart()
  expect(states.at(-1)).toMatchObject({ project, thread: '' })
  expect(events.findLast(([kind]) => kind === 'history')?.[1]).toMatchObject({ project, messages: [] })
})

test('several accounts stay signed in: each keeps its hub pairing and projects through a switch', async () => {
  github()
  const url = hub()
  const { app, states, profile, events } = await desktop()
  const folder = repository()
  await app.execute({ op: 'add', path: folder })
  const local = String(states.at(-1)!.project)
  const projects = () =>
    (events.findLast(([event]) => event === 'projects')![1].projects as { id: string }[]).map((p) => p.id)
  expect(states.at(-1)).toMatchObject({ accounts: [], identity: undefined })

  await app.execute({ op: 'login', method: 'token', token: 'north' })
  expect(accounts(states.at(-1)!)).toEqual([{ id: '5', login: 'north', active: true }])
  await app.execute({ op: 'hub', url })
  expect(states.at(-1)).toMatchObject({ hub: url, identity: users.north })
  // A folder opened before signing in is still listed beside the hub's project.
  expect(projects().sort()).toEqual(['gh-31', local].sort())

  // A second account is added without signing the first one out.
  await app.execute({ op: 'addAccount', method: 'token', token: 'east' })
  expect(states.at(-1)).toMatchObject({ hub: '', identity: users.east })
  expect(accounts(states.at(-1)!)).toEqual([
    { id: '5', login: 'north', active: false },
    { id: '7', login: 'east', active: true },
  ])
  expect(projects()).toEqual([local])
  expect(events.filter(([event]) => event === 'accountChanged')).toHaveLength(3)

  // Switching back brings the pairing and the hub's project with it, and nothing is asked again.
  await app.execute({ op: 'switchAccount', id: '5' })
  expect(states.at(-1)).toMatchObject({ hub: url, identity: users.north })
  expect(accounts(states.at(-1)!).find((account) => account.active)?.login).toBe('north')
  expect(projects().sort()).toEqual(['gh-31', local].sort())
  await app.execute({ op: 'switchAccount', id: '7' })
  expect(states.at(-1)).toMatchObject({ hub: '', identity: users.east })
  await expect(app.execute({ op: 'switchAccount', id: '99' })).rejects.toThrow('not signed in on this device')
  // Signing in again to a stored account refreshes it and makes it active.
  await app.execute({ op: 'addAccount', method: 'token', token: 'north' })
  expect(states.at(-1)).toMatchObject({ hub: url, identity: users.north })
  expect(accounts(states.at(-1)!)).toHaveLength(2)

  // Both tokens are in the encrypted settings, and nowhere in what the window is told.
  const saved = profile.store.get<Settings>('desktop', 'settings')!
  expect(saved.accounts?.map((account) => [account.identity.login, account.credential, account.hub])).toEqual([
    ['east', 'east', ''],
    ['north', 'north', url],
  ])
  expect(JSON.stringify(states.at(-1))).not.toContain('"credential"')

  // Removing another account only forgets it. Removing the active one falls to the next.
  await app.execute({ op: 'removeAccount', id: '7' })
  expect(accounts(states.at(-1)!)).toEqual([{ id: '5', login: 'north', active: true }])
  await app.execute({ op: 'addAccount', method: 'token', token: 'east' })
  await app.execute({ op: 'logout' })
  expect(states.at(-1)).toMatchObject({ hub: url, identity: users.north })
  expect(accounts(states.at(-1)!)).toEqual([{ id: '5', login: 'north', active: true }])
  await app.execute({ op: 'logout' })
  expect(states.at(-1)).toMatchObject({ hub: '', identity: undefined, accounts: [] })
  expect(projects()).toEqual([local])
  expect(profile.store.get<Settings>('desktop', 'settings')?.accounts).toEqual([])
}, 30_000)

test('a new conversation is named by the small model, and the choice of model is saved', async () => {
  const waiting = Promise.withResolvers<Response>()
  const model = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === '/models' ? Response.json({ data: [{ id: 'slow' }] }) : waiting.promise,
  })
  cleanup.push(() => model.stop(true))
  const asked: string[] = []
  const settings: { assist?: Settings['assist'] } = {}
  const assist = new Assist(
    () => ({}),
    () => settings.assist,
    { openRouter: async () => [], standard: async () => 'ollama/small', harness: () => [] },
    async (choice, question) => {
      asked.push(`${choice.provider}:${choice.model}`)
      return question.prompt.includes('websocket') ? '"Fix flaky relay reconnect test."' : ''
    }
  )
  const { app, states, events, profile, settled } = await desktop(
    { OPENAI_BASE_URL: model.url.origin, OPENAI_API_KEY: 'local-test-key' },
    {},
    assist
  )
  await settled((state) => assistant(state).model !== '')
  expect(states.at(-1)?.assist).toEqual({ provider: 'omp', model: 'ollama/small', chosen: false })
  await app.execute({ op: 'add', path: repository() })
  await app.execute({ op: 'approvals', mode: 'ask' })
  const titles = () =>
    (events.findLast(([event]) => event === 'threads')![1].threads as { title: string }[]).map((thread) => thread.title)
  const prompt = '/chat help me fix the flaky websocket reconnect test in the relay'
  await app.execute({ op: 'send', prompt, provider: 'omp', model: 'openai/slow' })
  for (let turn = 0; turn < 500 && titles()[0] === prompt; turn++) await Promise.resolve()
  expect(titles()).toEqual(['Fix flaky relay reconnect test'])
  expect(asked).toEqual(['omp:ollama/small'])
  await app.execute({ op: 'cancel', id: String(events.findLast(([event]) => event === 'sent')![1].message) })
  waiting.resolve(Response.json({ choices: [{ message: { content: 'late' }, finish_reason: 'stop' }] }))
  // A few words are their own name: the model is not asked.
  await app.execute({ op: 'new' })
  await app.execute({ op: 'send', prompt: '/chat hello there', provider: 'omp', model: 'openai/slow' })
  expect(titles()).toEqual(['/chat hello there', 'Fix flaky relay reconnect test'])
  expect(asked.length).toBe(1)
  await app.execute({ op: 'cancel', id: String(events.findLast(([event]) => event === 'sent')![1].message) })

  settings.assist = { provider: 'claude', model: 'claude-haiku-4-5' }
  await app.execute({ op: 'assist', provider: 'claude', model: 'claude-haiku-4-5' })
  await settled((state) => assistant(state).provider === 'claude')
  expect(states.at(-1)?.assist).toEqual({ provider: 'claude', model: 'claude-haiku-4-5', chosen: true })
  expect(profile.store.get<Settings>('desktop', 'settings')?.assist).toEqual(settings.assist)
  await expect(app.execute({ op: 'assist', provider: 'agy', model: 'gemini' })).rejects.toThrow()
  await app.execute({ op: 'assist', model: '' })
  expect(profile.settings.assist).toBeUndefined()
})

// Lets the engine's own work go on until `ok`, for a few seconds at most.
async function until(ok: () => boolean) {
  const deadline = performance.now() + 4000
  while (!ok() && performance.now() < deadline) await new Promise(setImmediate)
}
test('a turn carries the chosen checkout paths as references without reading file contents', async () => {
  const requests: string[] = []
  const model = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === '/models') return Response.json({ data: [{ id: 'quick' }] })
      requests.push(await req.text())
      return Response.json({ choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }] })
    },
  })
  cleanup.push(() => model.stop(true))
  const { app, events } = await desktop({ OPENAI_BASE_URL: model.url.origin, OPENAI_API_KEY: 'local-test-key' })
  const path = repository()
  await Bun.write(join(path, 'Read me.md'), 'not part of the prompt')
  await app.execute({ op: 'add', path })
  await app.execute({ op: 'mentionFiles', request: 5, query: 'read' })
  expect(events.findLast(([event]) => event === 'mentionFiles')?.[1]).toMatchObject({
    request: 5, entries: [{ path: 'Read me.md', type: 'file' }],
  })
  await app.execute({
    op: 'send', provider: 'omp', model: 'openai/quick', prompt: '/chat @file:Read me.md @folder:guides',
    mentions: ['file:Read me.md', 'folder:guides', 'file:Read me.md'],
  })
  await until(() => requests.some((body) => body.includes('Referenced project data')))
  const prompt = requests.find((body) => body.includes('Referenced project data'))!
  expect(prompt).toContain('File relative to the checkout: \\"Read me.md\\"')
  expect(prompt).toContain('Folder relative to the checkout: \\"guides\\"')
  expect(prompt).not.toContain('not part of the prompt')
})

test('History survives restart, preserves the whole chat and does not leak cleared or displaced turns to a model', async () => {
  const requests: string[] = []
  const model = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      if (req.method === 'GET') return Response.json({ data: [{ id: 'quick' }] })
      requests.push(await req.text())
      return Response.json({ choices: [{ message: { content: `Reply ${requests.length}` }, finish_reason: 'stop' }] })
    },
  })
  cleanup.push(() => model.stop(true))
  const d = await desktop({ OPENAI_BASE_URL: model.url.origin, OPENAI_API_KEY: 'local-test-key' })
  let app = d.app
  const last = (event: string) => d.events.findLast(([kind]) => kind === event)?.[1]
  const send = async (prompt: string) => {
    await app.execute({ op: 'send', provider: 'omp', model: 'openai/quick', prompt })
    const id = last('sent')!.message
    const answer = () => last('message')?.message as Message | undefined
    await until(() => answer()?.id === id && answer()?.state !== 'running')
    expect(answer()).toMatchObject({ id, state: 'done' })
    return answer()!
  }
  await app.execute({ op: 'createProject', parent: d.directory, name: 'Private' })
  await send('/chat old-topic')
  const final = await send('/chat original-end')
  const { project, thread, cwd } = d.states.at(-1)!
  const target = { project, thread }
  const original = [...(last('history')!.messages as Message[]).slice(0, -1), final]
  await expect(app.execute({ op: 'clearHistory', ...target, expected: final.id, thread: id() })).rejects.toThrow('changed')
  await app.execute({ op: 'clearHistory', ...target, expected: final.id })
  expect(last('history')).toMatchObject({ ...target, messages: [], backups: [{ head: final.id }] })
  await expect(app.execute({ op: 'clearHistory', ...target, expected: '' })).rejects.toThrow('already empty')
  app = await d.restart()
  expect(d.states.at(-1)).toMatchObject({ ...target, cwd })
  expect(last('history')).toMatchObject({ messages: [], backups: [{ head: final.id }] })
  await app.execute({ op: 'viewHistory', ...target, id: final.id })
  expect(last('historyPreview')!.messages).toEqual(original)
  const next = await send('/chat new-topic')
  expect(requests.at(-1)).toContain('new-topic')
  expect(requests.at(-1)).not.toMatch(/old-topic|original-end|Reply 1|Reply 2/)
  await app.execute({ op: 'restoreHistory', ...target, expected: next.id, id: final.id })
  expect(last('history')!.messages).toEqual(original)
  expect(last('history')!.backups).toMatchObject([{ head: next.id, beforeRestore: true }, { head: final.id }])
  const continued = await send('/chat continued')
  expect(requests.at(-1)).toContain('old-topic')
  expect(requests.at(-1)).toContain('Reply 2')
  expect(requests.at(-1)).not.toContain('new-topic')
  await app.execute({ op: 'restoreHistory', ...target, expected: continued.id, id: next.id })
  expect((last('history')!.messages as Message[]).map((m) => m.id)).toEqual([next.parent, next.id])
  expect(d.errors).toEqual([])
})

test('a project chip starts a separate worktree and links back without forwarding either chat history', async () => {
  const requests: string[] = []
  const model = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === '/models') return Response.json({ data: [{ id: 'quick' }] })
      requests.push(await req.text())
      return Response.json({ choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }] })
    },
  })
  cleanup.push(() => model.stop(true))
  const { app, events, states, directory } = await desktop({
    OPENAI_BASE_URL: model.url.origin, OPENAI_API_KEY: 'local-test-key',
  })
  const target = repository()
  execFileSync('git', ['-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', '-c',
    'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'Initial'], { cwd: target })
  writeFileSync(join(target, 'untracked.txt'), 'not part of the new branch')
  const state = () => states.at(-1)!
  const last = (event: string) => events.findLast(([kind]) => kind === event)?.[1]
  const send = async (prompt: string, extra = {}) => {
    await app.execute({ op: 'send', provider: 'omp', model: 'openai/quick', prompt, ...extra })
    const id = last('sent')!.message
    const answer = () => last('message')?.message as Message | undefined
    await until(() => {
      const reply = answer()
      return reply?.id === id && reply?.state !== 'running'
    })
    const reply = answer()!
    expect(reply).toMatchObject({ id, state: 'done' })
    return reply
  }
  await app.execute({ op: 'add', path: target })
  const handoff = state().project
  await send('/chat unrelated')
  const previous = state().thread
  await app.execute({ op: 'add', path: repository() })
  const project = state().project
  // Plain pasted text has no routing authority.
  await send(`/chat @repo:${basename(target)} private-source`)
  const thread = state().thread
  expect(state().project).toBe(project)
  const result = await send('/chat fix tooltip', { project, thread, handoff, mentions: ['file:note.ts'] })
  expect(state()).toMatchObject({ project: handoff, root: target })
  expect(state().thread).not.toBe(previous)
  const dest = state().thread
  const cwd = String(state().cwd)
  expect(cwd.startsWith(join(realpathSync(directory), 'trees', String(handoff)))).toBe(true)
  expect(existsSync(join(cwd, 'untracked.txt'))).toBe(false)
  expect(requests.at(-1)).toContain('fix tooltip')
  expect(requests.at(-1)).toContain('in the source project, not this checkout')
  expect(requests.at(-1)).not.toMatch(/private-source|unrelated/)
  const link = { kind: 'status', title: 'Handoff', id: `${project}:${thread}` }
  expect(result.parts[0]).toMatchObject(link)
  await app.execute({ op: 'open', project, id: thread })
  expect(state()).toMatchObject({ project, thread })
  expect(last('history')?.messages).toHaveLength(2)
  await app.execute({ op: 'open', project: handoff, id: dest })
  expect(last('history')?.messages).toMatchObject([
    { role: 'user', parts: [{ kind: 'text', text: '/chat fix tooltip' }] },
    { role: 'assistant', parts: expect.arrayContaining([expect.objectContaining(link)]) },
  ])
})

test('a failed project handoff does not redirect or send to the source draft', async () => {
  const { app, events, states, directory } = await desktop()
  await app.execute({ op: 'createProject', name: 'plain', parent: directory })
  const handoff = states.at(-1)!.project
  await app.execute({ op: 'add', path: repository() })
  const unborn = states.at(-1)!.project
  await app.execute({ op: 'add', path: repository() })
  const project = states.at(-1)!.project
  const send = { op: 'send', project, thread: '', handoff, provider: 'omp', prompt: 'fix tooltip' }
  await expect(app.execute(send)).rejects.toThrow('Initialize Git')
  await expect(app.execute({ ...send, handoff: unborn })).rejects.toThrow('first commit')
  await expect(app.execute({ ...send, handoff: project })).rejects.toThrow('another writable project')
  await expect(app.execute({ ...send, thread: 'stale' })).rejects.toThrow('source conversation changed')
  await expect(app.execute({ ...send, handoff: 'removed' })).rejects.toThrow('access')
  expect(events.some(([kind]) => kind === 'sent')).toBe(false)
  expect(states.at(-1)).toMatchObject({ project, thread: '' })
})

test('opening Source Control discovers a differently named upstream and never follows stale or missing remote refs', async () => {
  const { app, events, states, errors } = await desktop()
  const peer = repository(), cwd = repository()
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=QA', '-c',
    'user.email=qa@example.invalid', '-c', 'commit.gpgSign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim()
  git(peer, 'commit', '--allow-empty', '-qm', 'Start')
  git(cwd, 'remote', 'add', 'team', peer)
  git(cwd, 'fetch', '-q', 'team')
  git(cwd, 'switch', '-q', '-c', 'local', '--track', 'team/main')
  const before = git(cwd, 'rev-parse', 'HEAD')
  git(peer, 'commit', '--allow-empty', '-qm', 'From the team')
  const tip = git(peer, 'rev-parse', 'HEAD')
  await app.execute({ op: 'add', path: cwd })
  const status = () => events.findLast(([name]) => name === 'git')?.[1].state as GitView
  await until(() => !!status()?.checked || !!status()?.fetchError)
  expect(status()).toMatchObject({ branch: 'local', head: before, incoming: [{ source: 'team/main', behind: 1, tip }] })
  expect(git(cwd, 'rev-parse', 'FETCH_HEAD')).toBe(before)
  await app.execute({ op: 'updateWorktree', project: states.at(-1)!.project, cwd, thread: '',
    branch: 'local', head: before, tip, source: 'team/main', remote: true })
  expect(status()).toMatchObject({ head: tip, incoming: [] })
  git(peer, 'commit', '--allow-empty', '-qm', 'Next push')
  await app.execute({ op: 'git', fetch: true })
  expect(status().incoming[0].commits[0].subject).toEqual('Next push')
  git(peer, 'branch', '-m', 'elsewhere')
  await app.execute({ op: 'git', fetch: true })
  expect(status()).toMatchObject({ head: tip, incoming: [], fetchError: '' })
  git(cwd, 'remote', 'set-url', 'team', join(peer, 'missing-origin'))
  await app.execute({ op: 'git', fetch: true })
  expect(status().fetchError).toContain("Couldn't check team")
  expect(status().fetchError).not.toContain(peer)
  expect(status().commits[0].subject).toEqual('From the team')
  expect(errors).toEqual([])
}, 10_000)

test('local member suggestions use unsaved imports only for the active checkout', async () => {
  const { app, events, states } = await desktop()
  const cwd = repository()
  await app.execute({ op: 'add', path: cwd })
  const text = "import { camera } from './view'; camera."
  const project = states.at(-1)!.project
  const query = { op: 'fileMembers', project, cwd, path: 'scene.ts', text, offset: text.length,
    others: [{ path: 'view.ts', text: 'export const camera = { position: 1, zoom() {} }' }] }
  const result = (id: string) => events.find(([name, data]) => name === 'fileMembers' && data.id === id)?.[1]
  await app.execute({ ...query, id: 'other', cwd: join(cwd, 'other') })
  expect(result('other')?.items).toEqual([])
  await app.execute({ ...query, id: 'outside', path: '../scene.ts' })
  expect(result('outside')?.items).toEqual([])
  await app.execute({ ...query, id: 'active' })
  await until(() => !!result('active'))
  expect(result('active')?.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ label: 'position', kind: 'property' }),
    expect.objectContaining({ label: 'zoom', kind: 'method' }),
  ]))
})

test.skipIf(process.platform === 'win32')('find pipeline distinguishes no matches from the three largest .ts files', async () => {
  const { app, events } = await desktop()
  const path = repository()
  await app.execute({ op: 'add', path })
  const source = "find . -type f -name '*.ts' -exec ls -ln {} + | sort -k5,5nr | head -3"
  const run = async () => {
    const start = events.length
    await app.execute({ op: 'run', source })
    await until(() => events.slice(start).some(([name]) => name === 'jobExit'))
    const emitted = events.slice(start)
    expect(emitted.find(([name]) => name === 'jobExit')?.[1].code).toBe(0)
    return emitted.filter(([name]) => name === 'terminal').map(([, data]) => data.text).join('')
  }
  await Bun.write(join(path, 'view.tsx'), 'this is not a .ts file')
  expect(await run()).toBe('')
  for (const [i, file] of ['a.ts', 'b.ts', 'c.ts', 'scene view.ts'].entries())
    await Bun.write(join(path, file), 'x'.repeat(i + 1))
  const lines = (await run()).trimEnd().split('\n')
  expect(lines.map(line => line.slice(line.indexOf('./')))).toEqual(['./scene view.ts', './c.ts', './b.ts'])
})

test('a turn that ends rings once when asked to, and never for one stopped or watched', async () => {
  let held: PromiseWithResolvers<Response> | undefined
  const answer = () => Response.json({ choices: [{ message: { content: 'Hello.\nMore.' }, finish_reason: 'stop' }] })
  const models = Response.json({ data: [{ id: 'quick' }] })
  const model = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) => (new URL(req.url).pathname === '/models' ? models.clone() : (held?.promise ?? answer())),
  })
  cleanup.push(() => model.stop(true))
  const played: string[] = []
  const banners: string[][] = []
  const outlets: Outlets = {
    play: (file) => {
      played.push(basename(file, '.wav'))
      return () => {}
    },
    banner: (title, body) => banners.push([title, body]),
    now: () => clock,
    later: (_, run) => run(),
  }
  let clock = 0
  const keys = { OPENAI_BASE_URL: model.url.origin, OPENAI_API_KEY: 'local-test-key' }
  const { app, states, events, profile, errors } = await desktop(keys, {}, undefined, outlets)
  expect(states.at(-1)?.notifications).toMatchObject({ enabled: false, done: true, remote: false, background: true })
  const folder = repository()
  await app.execute({ op: 'add', path: folder })
  await app.execute({ op: 'approvals', mode: 'ask' })
  type Shown = { id: string; state: string }
  // Sends a turn and waits for it to end, stopping it first when asked to.
  const turn = async (prompt: string, stop = false) => {
    await app.execute({ op: 'send', prompt, provider: 'omp', model: 'openai/quick' })
    const id = String(events.findLast(([event]) => event === 'sent')![1].message)
    if (stop) await app.execute({ op: 'cancel', id })
    const shown = () => events.flatMap(([event, fields]) => (event === 'message' ? [fields.message as Shown] : []))
    const state = () => shown().findLast((message) => message.id === id)?.state ?? 'running'
    await until(() => state() !== 'running')
    return state()
  }
  expect(await turn('/chat hello')).toBe('done')
  expect(played).toEqual([])

  await app.execute({ op: 'notifications', key: 'enabled', value: true })
  await app.execute({ op: 'notifications', key: 'banner', value: true })
  expect(states.at(-1)?.notifications).toMatchObject({ enabled: true, banner: true, sound: true })
  expect(profile.store.get<Settings>('desktop', 'settings')?.notifications).toEqual({ enabled: true, banner: true })
  await expect(app.execute({ op: 'notifications', key: 'loud', value: true })).rejects.toThrow()
  await expect(app.execute({ op: 'notifications', key: 'sound', value: 'yes' })).rejects.toThrow()
  expect(await turn('/chat hello again')).toBe('done')
  expect(played).toEqual(['done'])
  expect(banners).toEqual([[`${basename(folder)} · /chat hello`, 'Hello.']])

  // The window comes to the front with this conversation open.
  await app.execute({ op: 'focus', active: true })
  expect(await turn('/chat and again')).toBe('done')
  await app.execute({ op: 'focus', active: false })
  held = Promise.withResolvers<Response>()
  expect(await turn('/chat wait', true)).toBe('cancelled')
  held.resolve(answer())
  expect(played).toEqual(['done'])
  expect(banners.length).toBe(1)

  await app.execute({ op: 'chime', sound: 'failed' })
  expect(played).toEqual(['done', 'failed'])
  await expect(app.execute({ op: 'chime', sound: 'beep' })).rejects.toThrow()

  // A terminal command: announced only when it kept the user waiting.
  const command = async (source: string, took: number) => {
    const exits = () => events.filter(([event]) => event === 'jobExit').length
    const before = exits()
    await app.execute({ op: 'run', source })
    clock += took
    await until(() => exits() > before)
  }
  await command('echo quick', 2000)
  expect(played.length).toBe(2)
  await command('echo slow', 11_000)
  expect(played).toEqual(['done', 'failed', 'done'])
  expect(banners.at(-1)).toEqual([`${basename(folder)} · /chat hello`, 'Finished: echo slow'])
  expect(errors).toEqual([])
})

test('two temporary images need no permission; one workspace image grant covers other previews and earlier images', async () => {
  const files: string[] = []
  let prior = ''
  const endpoint = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      if (req.method === 'GET') return Response.json({ data: [{ id: 'quick' }] })
      const body = await req.json() as { tools: { function: { name: string } }[] }
      const call = (name: string, args: unknown) =>
        ({ id: id(), type: 'function', function: { name, arguments: JSON.stringify(args) } })
      const calls = []
      if (!body.tools.some((t) => t.function.name === 'torque_preview')) {
        calls.push(call('load_tools', { names: ['torque_preview', 'torque_history_image'] }))
      } else if (files.length) {
        for (const value of files.splice(0)) calls.push(call('torque_preview', { kind: 'image', value }))
      } else if (prior) {
        calls.push(call('torque_history_image', { message: prior, index: 2 }))
        prior = ''
      }
      const message = calls.length ? { content: null, tool_calls: calls } : { content: 'Finished.' }
      return Response.json({ choices: [{ message, finish_reason: calls.length ? 'tool_calls' : 'stop' }] })
    },
  })
  cleanup.push(() => endpoint.stop(true))
  const d = await desktop({ OPENAI_BASE_URL: endpoint.url.origin, OPENAI_API_KEY: 'local-test-key' }, { approvals: 'ask' })
  const { app, directory, events } = d
  await app.execute({ op: 'createProject', parent: directory, name: 'Photos' })
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvQAAAAAElFTkSuQmCC', 'base64')
  for (const name of ['one.png', 'two.png']) {
    writeFileSync(join(directory, name), pixel)
    writeFileSync(join(directory, 'Photos', name), pixel)
    files.push(realpathSync(join(directory, name)))
  }
  const last = (event: string) => events.findLast(([name]) => name === event)?.[1]
  const turn = async (model: string, grant = false) => {
    await app.execute({ op: 'send', prompt: 'Show the pictures', provider: 'omp', model: 'openai/' + model })
    const mid = last('sent')!.message
    const reply = () => last('message')?.message as Message | undefined
    if (grant) {
      await until(() => !!last('approval'))
      expect(last('approval')!.alwaysScope).toContain('all image previews')
      await app.execute({ op: 'approve', id: last('approval')!.id, allow: true, always: true })
    }
    await until(() => reply()?.id === mid && reply()?.state !== 'running')
    expect(reply()!.state).toBe('done')
    return reply()!
  }
  const temp = await turn('quick')
  expect(temp.parts.filter((p) => p.image)).toHaveLength(2)
  expect(last('approval')).toBeUndefined()
  files.push('one.png', 'two.png')
  const workspace = await turn('quick', true)
  expect(workspace.parts.filter((p) => p.image)).toHaveLength(2)
  prior = temp.id
  const history = await turn('another')
  expect(history.parts.filter((p) => p.image)).toHaveLength(1)
  expect(events.filter(([name]) => name === 'approval')).toHaveLength(1)
  expect(d.errors).toEqual([])
}, 12_000)

test('a question from an agent rings as a request, once', async () => {
  const args = JSON.stringify({ question: 'Which environment?', options: ['Staging', 'Production'] })
  const call = { id: 'q', type: 'function', function: { name: 'ask', arguments: args } }
  const model = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === '/models') return Response.json({ data: [{ id: 'asker' }] })
      return (await req.text()).includes('Staging')
        ? Response.json({ choices: [{ message: { content: 'Deploying.' }, finish_reason: 'stop' }] })
        : Response.json({ choices: [{ message: { content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] })
    },
  })
  cleanup.push(() => model.stop(true))
  const played: string[] = []
  const banners: string[][] = []
  const outlets: Outlets = {
    play: (file) => {
      played.push(basename(file, '.wav'))
      return () => {}
    },
    banner: (title, body) => banners.push([title, body]),
    now: () => 0,
    later: (_, run) => run(),
  }
  const keys = { OPENAI_BASE_URL: model.url.origin, OPENAI_API_KEY: 'local-test-key' }
  const { app, events, errors } = await desktop(keys, {}, undefined, outlets)
  const folder = repository()
  await app.execute({ op: 'add', path: folder })
  await app.execute({ op: 'notifications', key: 'enabled', value: true })
  await app.execute({ op: 'notifications', key: 'banner', value: true })
  await app.execute({ op: 'send', prompt: 'Where to?', provider: 'omp', model: 'openai/asker' })
  const seen = (name: string) => events.findLast(([event]) => event === name)?.[1]
  await until(() => !!seen('approval'))
  expect(played).toEqual(['request'])
  expect(banners).toEqual([[`${basename(folder)} · Where to?`, 'Which environment?']])
  await app.execute({ op: 'approve', id: String(seen('approval')?.id), answer: 'Staging' })
  await until(() => played.length > 1)
  expect(played).toEqual(['request', 'done'])
  expect(banners.at(-1)?.[1]).toBe('Deploying.')
  expect(errors).toEqual([])
})

test('what a folder can run is listed at once; the small model adds to it when asked, once per set of files', async () => {
  const asked: string[] = []
  const answer = Promise.withResolvers<string>()
  const assist = new Assist(
    () => ({}),
    () => undefined,
    { openRouter: async () => [], standard: async () => 'ollama/small', harness: () => [] },
    async (_, question) => {
      asked.push(question.prompt)
      return answer.promise
    }
  )
  const { app, events } = await desktop({}, {}, assist)
  const path = repository()
  await Bun.write(join(path, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }))
  await Bun.write(join(path, 'bun.lock'), '')
  await Bun.write(join(path, 'main.py'), '')
  await app.execute({ op: 'add', path })
  const listed = () =>
    events
      .filter(([event]) => event === 'runnables')
      .map(([, fields]) => ({
        cwd: fields.cwd,
        commands: (fields.items as { command: string }[]).map((item) => item.command),
        suggesting: fields.suggesting,
      }))
  // Listing alone never asks the model.
  await app.execute({ op: 'runnables' })
  expect(listed()).toEqual([{ cwd: path, commands: ['bun run dev'], suggesting: false }])
  expect(asked).toEqual([])
  await app.execute({ op: 'runnables', suggest: true })
  expect(listed().at(-1)).toEqual({ cwd: path, commands: ['bun run dev'], suggesting: true })
  expect(asked.length).toBe(1)
  answer.resolve('{"commands":[{"title":"Main script","command":"python3 main.py","reason":"main.py"}]}')
  // The answer is checked against the folder before it is shown: that reads the disk.
  for (let turn = 0; turn < 500 && listed().length < 3; turn++) {
    const read = Promise.withResolvers<void>()
    setImmediate(read.resolve)
    await read.promise
  }
  const complete = { cwd: path, commands: ['bun run dev', 'python3 main.py'], suggesting: false }
  expect(listed().at(-1)).toEqual(complete)
  // The same files again: the suggestions come with the list, unasked.
  await app.execute({ op: 'runnables', suggest: true })
  expect(listed().slice(3)).toEqual([complete])
  expect(asked.length).toBe(1)
})

test('an account is not switched away from under a running turn', async () => {
  github()
  const waiting = Promise.withResolvers<Response>()
  const model = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === '/models' ? Response.json({ data: [{ id: 'slow' }] }) : waiting.promise,
  })
  cleanup.push(() => model.stop(true))
  const { app, states, events } = await desktop({ OPENAI_BASE_URL: model.url.origin, OPENAI_API_KEY: 'local-test-key' })
  await app.execute({ op: 'login', method: 'token', token: 'north' })
  await app.execute({ op: 'addAccount', method: 'token', token: 'east' })
  await app.execute({ op: 'add', path: repository() })
  await app.execute({ op: 'approvals', mode: 'ask' })
  await app.execute({ op: 'send', prompt: '/chat hello', provider: 'omp', model: 'openai/slow' })
  const turn = String(events.findLast(([event]) => event === 'sent')![1].message)
  const refusal = 'Stop active turns and commands before switching accounts.'
  await expect(app.execute({ op: 'switchAccount', id: '5' })).rejects.toThrow(refusal)
  await expect(app.execute({ op: 'removeAccount', id: '7' })).rejects.toThrow(refusal)
  await expect(app.execute({ op: 'addAccount', method: 'token', token: 'north' })).rejects.toThrow(refusal)
  expect(states.at(-1)?.identity).toEqual(users.east)
  await app.execute({ op: 'cancel', id: turn })
  waiting.resolve(Response.json({ choices: [{ message: { content: 'late' }, finish_reason: 'stop' }] }))
})

test('a profile from before several accounts keeps its one account, now listed', async () => {
  github()
  const { states, profile } = await desktop({}, { identity: users.north, credential: 'north', accepting: true })
  expect(accounts(states.at(-1)!)).toEqual([{ id: '5', login: 'north', active: true }])
  expect(profile.store.get<Settings>('desktop', 'settings')?.accounts).toEqual([
    { identity: users.north, credential: 'north', hub: '', accepting: true },
  ])
  expect(states.at(-1)).toMatchObject({ identity: users.north, hub: '' })
})

test('the reviewer model follows the saved providers and the guard role', async () => {
  const { app, settled } = await desktop()
  await app.execute({ op: 'apiKey', name: 'OPENROUTER_API_KEY', value: 'sk-or-v1-0123456789abcdef' })
  expect((await settled((s) => s.guardModel !== '')).guardModel).toBe('openrouter/deepseek/deepseek-v4-flash')
  await app.execute({ op: 'apiKey', name: 'MODEL_GUARD', value: 'groq/openai/gpt-oss-20b' })
  const chosen = await settled((s) => s.guardModel === 'groq/openai/gpt-oss-20b')
  expect(chosen.guardModel).toBe('groq/openai/gpt-oss-20b')
  expect(chosen.roles).toEqual([{ role: 'guard', model: 'groq/openai/gpt-oss-20b' }])
  // A role names a provider, like every other one.
  await expect(app.execute({ op: 'apiKey', name: 'MODEL_GUARD', value: 'deepseek' })).rejects.toThrow('provider/model')
  await app.execute({ op: 'disconnect', id: 'openrouter' })
  await app.execute({ op: 'apiKey', name: 'MODEL_GUARD', value: '' })
  expect((await settled((s) => s.guardModel === '')).guardModel).toBe('')
})
