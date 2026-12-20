import { afterEach, expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Desktop, rootSpellings } from './desktop.ts'
import { Guard } from './guard.ts'
import { Ledger } from './hub/ledger.ts'
import { service, type Directory } from './hub/service.ts'
import type { Profile, Settings } from './profile.ts'
import { id, type Identity } from './protocol.ts'
import { Store } from './storage.ts'
import type { Repo } from './types.ts'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})
// A signed-out device with nothing installed that it would ask about itself.
async function desktop(apiKeys: Record<string, string> = {}, signedIn: Partial<Settings> = {}) {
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
  const app = new Desktop(
    profile,
    (event, fields) => {
      events.push([event, fields])
      if (event === 'state') states.push(fields)
      if (event === 'error') errors.push(fields.message)
    },
    { guard, offline: true }
  )
  cleanup.push(async () => {
    await app.close()
    rmSync(directory, { recursive: true, force: true })
  })
  await app.start()
  const settled = async (ok: (state: Record<string, unknown>) => boolean) => {
    for (let turn = 0; turn < 50 && !ok(states.at(-1)!); turn++) await Promise.resolve()
    return states.at(-1)!
  }
  return { app, states, errors, events, profile, settled, directory }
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
    return Response.json([])
  }) as typeof fetch)
  cleanup.push(() => mock.mockRestore())
}
function hub() {
  const root = mkdtempSync(join(tmpdir(), 'torque-hub-'))
  const store = new Store(join(root, 'hub.sqlite'), randomBytes(32))
  const directory: Directory = {
    identity: async (token) => users[token] ?? Promise.reject(Error('No identity')),
    repos: async (token) => (token === 'north' ? [shared] : []),
    collaborators: async () => [],
    repository: async () => shared,
    account: async (login) => users[login],
  }
  const api = service(new Ledger(store), directory, new Set())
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
  await expect(app.execute({ ...send, effort: 'ultra' })).rejects.toThrow()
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
