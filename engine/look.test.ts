import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Connection } from './hub/client.ts'
import { Ledger } from './hub/ledger.ts'
import { service, type Directory } from './hub/service.ts'
import { Mesh } from './mesh.ts'
import type { Profile } from './profile.ts'
import { id, type Hardware, type Identity, type Request as Call } from './protocol.ts'
import { Store } from './storage.ts'
import type { Repo } from './types.ts'

const project = 'gh-31'
const repo: Repo = { id: 31, fullName: 'north/clock', role: 'owner', defaultBranch: 'main', private: true }
// A token is its account's login.
const users: Record<string, Identity> = { north: { id: 5, login: 'north' }, east: { id: 7, login: 'east' } }
const cleanup: Array<() => unknown> = []
afterEach(async () => {
  setSystemTime()
  while (cleanup.length) await cleanup.pop()!()
})
function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'torque-look-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}
// `dated` is a hub from before tiles: its schema drops the fields it does not know.
function hub(dated = false) {
  const store = new Store(join(scratch(), 'hub.sqlite'), randomBytes(32))
  const directory: Directory = {
    identity: async (token) => users[token] ?? Promise.reject(Error('No identity')),
    repos: async (token) => [{ ...repo, role: token === 'north' ? 'owner' : 'editor' }],
    collaborators: async () => [],
    repository: async () => repo,
    account: async (login) => users[login],
  }
  const api = service(new Ledger(store), directory, new Set())
  const fetch = async (req: Request) => {
    if (!dated || !req.url.endsWith('/v1/call')) return api.fetch(req)
    const { icon: _icon, color: _color, ...known } = (await req.json()) as Record<string, unknown>
    return api.fetch(new Request(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(known) }))
  }
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch, development: false })
  cleanup.push(async () => {
    await server.stop(true)
    api.close()
    store.close()
  })
  return server.url.href
}
// One device: `open` starts its engine, again after `close` for a restart.
function device(name: string, login?: string, url = '') {
  const hardware: Hardware = {
    id: id(),
    name,
    os: 'macOS',
    arch: 'arm64',
    gpu: 'Integrated',
    cpu: 'Apple',
    memoryGB: 16,
    cores: 8,
    providers: ['omp'],
    accepting: false,
  }
  const key = randomBytes(32)
  const directory = join(scratch(), name)
  let running: { mesh: Mesh; store: Store } | undefined
  const close = async () => {
    const was = running
    running = undefined
    await was?.mesh.close()
    was?.store.close()
  }
  cleanup.push(close)
  const shown: Array<string | undefined> = []
  const waiting = new Set<() => void>()
  const open = async () => {
    const store = new Store(join(directory, 'private.sqlite'), key)
    const profile: Profile = {
      directory,
      key,
      hardware,
      store,
      settings: {
        identity: login ? users[login] : undefined,
        credential: login,
        hub: url,
        deviceId: hardware.id,
        name,
        accepting: false,
        provider: 'omp',
        model: 'default',
        clientId: '',
        apiKeys: {},
      },
    }
    const mesh: Mesh = new Mesh(profile, {
      state: () => {
        // What the window is told on every change, to catch a tile that flickers.
        shown.push(mesh.catalog.find((p) => p.id === project)?.icon)
        for (const check of waiting) check()
      },
      change() {},
      request: async () => undefined,
      frame() {},
      error() {},
    })
    running = { mesh, store }
    await mesh.refresh()
    return mesh
  }
  const until = (ok: () => boolean) => {
    const { promise, resolve } = Promise.withResolvers<void>()
    const check = () => {
      if (!ok()) return
      waiting.delete(check)
      resolve()
    }
    waiting.add(check)
    check()
    return promise
  }
  return { hardware, open, close, shown, until }
}
const tile = (mesh: Mesh, key = project) => {
  const { icon, color } = mesh.catalog.find((p) => p.id === key)!
  return { icon, color }
}

test('a tile follows its user to their other device, and nobody else on the project sees it', async () => {
  const url = hub()
  const desk = device('Desk', 'north', url)
  const [laptop, second, guest] = await Promise.all([
    device('Laptop', 'north', url).open(),
    desk.open(),
    device('Guest', 'east', url).open(),
  ])
  await laptop.layout(project, 'Studio', false)
  await laptop.look(project, { icon: 'rocket', color: 'blue' })
  expect(tile(laptop)).toEqual({ icon: 'rocket', color: 'blue' })

  // The other device learns it from its next catalog, half a minute on, without a restart.
  expect(tile(second)).toEqual({ icon: undefined, color: undefined })
  setSystemTime(new Date(Date.now() + 31_000))
  second.start()
  await desk.until(() => tile(second).icon === 'rocket')
  expect(second.catalog[0]).toMatchObject({ group: 'Studio', hidden: false, icon: 'rocket', color: 'blue' })
  await guest.refresh()
  expect(tile(guest)).toEqual({ icon: undefined, color: undefined })

  // Hiding, showing and regrouping a project are not about its tile: the hub keeps it.
  const raw = new Connection(url, 'north', device('Probe').hardware, users.north.id)
  cleanup.push(() => raw.close())
  const kept = async () => (await raw.call({ op: 'list' })).catalog![0]
  await laptop.layout(project, 'Studio', true)
  expect(await kept()).toMatchObject({ group: 'Studio', hidden: true, icon: 'rocket', color: 'blue' })
  await laptop.layout(project, 'Lab', false)
  expect(await kept()).toMatchObject({ group: 'Lab', hidden: false, icon: 'rocket', color: 'blue' })
  expect(laptop.catalog[0]).toMatchObject({ group: 'Lab', hidden: false, icon: 'rocket', color: 'blue' })

  // One of the two can change alone, and "Default" clears it everywhere.
  await second.look(project, { icon: '' })
  await laptop.refresh()
  for (const mesh of [laptop, second]) expect(tile(mesh)).toEqual({ icon: undefined, color: 'blue' })

  // Neither the engine nor the hub takes what is not an icon name or a palette color.
  await expect(laptop.look(project, { icon: '../etc/passwd' })).rejects.toThrow('Choose an icon')
  await expect(laptop.look(project, { color: 'chartreuse' as never })).rejects.toThrow('Choose an icon')
  const layout = { op: 'layout', project, group: 'Lab', hidden: false }
  for (const bad of [{ icon: 'Rocket Ship' }, { icon: 'x'.repeat(49) }, { color: '#ff0000' }])
    await expect(raw.call({ ...layout, ...bad } as Call)).rejects.toThrow('Invalid request')
  expect(await kept()).toMatchObject({ icon: '', color: 'blue' })
})

test('a hub from before tiles leaves the choice in force on this device', async () => {
  const url = hub(true)
  const laptop = device('Laptop', 'north', url)
  let mesh = await laptop.open()
  const second = await device('Desk', 'north', url).open()
  await mesh.layout(project, '', false)
  laptop.shown.length = 0
  await mesh.look(project, { icon: 'rocket', color: 'pink' })
  // The hub answers without the tile, now and on every later catalog: it never blinks away.
  await mesh.refresh()
  await mesh.layout(project, 'Studio', false)
  expect(tile(mesh)).toEqual({ icon: 'rocket', color: 'pink' })
  expect(laptop.shown.filter((icon) => icon !== 'rocket')).toEqual([])
  expect(laptop.shown.length).toBeGreaterThan(2)

  await laptop.close()
  mesh = await laptop.open()
  expect(mesh.catalog[0]).toMatchObject({ group: 'Studio', icon: 'rocket', color: 'pink' })
  // That hub has nothing to give the user's other device.
  await second.refresh()
  expect(tile(second)).toEqual({ icon: undefined, color: undefined })
})

test('a local folder keeps its tile on this device through a restart', async () => {
  const laptop = device('Laptop')
  let mesh = await laptop.open()
  const folder = 'local-notes'
  mesh.addLocal({ id: folder, name: 'notes', role: 'owner', local: true }, scratch())
  await mesh.look(folder, { icon: 'flask-conical', color: 'green' })
  await mesh.layout(folder, 'Research', false)
  expect(tile(mesh, folder)).toEqual({ icon: 'flask-conical', color: 'green' })

  await laptop.close()
  mesh = await laptop.open()
  expect(mesh.catalog[0]).toMatchObject({ id: folder, group: 'Research', icon: 'flask-conical', color: 'green' })
  await mesh.look(folder, { icon: '', color: '' })
  await laptop.close()
  mesh = await laptop.open()
  expect(tile(mesh, folder)).toEqual({ icon: undefined, color: undefined })
})
