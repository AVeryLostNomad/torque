import { join } from 'node:path'
import { Ledger } from './hub/ledger.ts'
import { Connection, Rejected } from './hub/client.ts'
import { localUser, profileKey, type Profile } from './profile.ts'
import { Store } from './storage.ts'
import { Room } from './room.ts'
import { checked, Looks, type Look, type Tile } from './look.ts'
import {
  emptyDraft,
  id,
  requiresExecution,
  type Actor,
  type Edit,
  type Envelope,
  type Frame,
  type Project,
} from './protocol.ts'
import type { Device, Repo } from './types.ts'

export type Broadcast = (event: string, fields: Record<string, unknown>) => void
export type MeshHooks = {
  state: () => void
  change: (room: Room, changes: Edit[]) => void
  request: (room: Room, from: string, kind: string, body: unknown) => Promise<unknown>
  frame: (frame: Frame | null) => void
  error: (message: string) => void
}
type Pending = { to: string; resolve: (value: unknown) => void; reject: (err: Error) => void }
type Folder = { project: Project; path: string }
export class Mesh {
  readonly profile: Profile
  readonly actor: Actor
  readonly local: Ledger
  readonly online?: Connection
  readonly namespace: string
  devices: Device[] = []
  catalog: Project[] = []
  active?: Room
  watching = false
  connected = false
  private looks: Looks
  private rooms = new Map<string, Room>()
  private closed = false
  private ack: string[] = []
  private seen = new Set<string>()
  private pending = new Map<string, Pending>()
  private receiving = 0
  get busy() {
    return this.receiving > 0 || this.pending.size > 0
  }
  private timer?: ReturnType<typeof setTimeout>
  private lastCatalog = 0
  private savedCatalog = ''
  private frame = 0
  private lastError = ''
  private serial = 0
  constructor(
    profile: Profile,
    private hooks: MeshHooks
  ) {
    this.profile = profile
    const { hardware, settings } = profile
    this.actor = { user: settings.identity || localUser, deviceId: hardware.id }
    this.namespace = profileKey(`${this.actor.user.id}:${settings.hub}`)
    this.looks = new Looks(profile.store, `look:${this.actor.user.id}`)
    this.local = new Ledger(new Store(join(profile.directory, `local-${this.actor.user.id}.sqlite`), profile.key))
    this.local.register(this.actor, hardware)
    this.devices = [{ ...hardware, login: this.actor.user.login, online: true }]
    if (settings.identity && settings.credential && settings.hub)
      this.online = new Connection(
        settings.hub,
        settings.credential,
        hardware,
        settings.identity.id,
        settings.deviceKey
      )
  }
  // A folder opened on this device belongs to the device, not to the account
  // that opened it: every account lists it, each with its own conversations.
  private shareFolders() {
    const { store } = this.profile
    const user = this.actor.user
    const catalog = this.local.execute(this.actor, { op: 'list' }).catalog!
    const own = new Set(catalog.filter((p) => p.local).map((p) => p.id))
    let changed = false
    if (!store.get('folders:seen', String(user.id))) {
      // The first time as this account, what it had opened becomes everyone's.
      for (const { id, name, local } of catalog) {
        if (!local) continue
        const path = store.get<string>(`workspace:${user.id}:${id}`, 'root')
        if (path && !store.get('folders', id))
          store.put('folders', id, { project: { id, name, role: 'owner', local: true }, path })
      }
      store.put('folders:seen', String(user.id), true)
    } else for (const id of own) if (!store.get('folders', id)) {
      this.local.removeLocal(user, id)
      changed = true
    }
    for (const { value } of store.changes<Folder>('folders')) {
      if (own.has(value.project.id)) continue
      this.local.addLocal(user, value.project)
      store.put(this.workspace(value.project), 'root', value.path)
      changed = true
    }
    return changed ? this.local.execute(this.actor, { op: 'list' }).catalog! : catalog
  }
  // First paint uses only this user's ledger and this particular hub's
  // last grants. It must still request an authoritative catalog on reconnect.
  prime(repos?: Repo[]) {
    if (repos && !this.online) this.local.enroll(this.actor.user, repos)
    const shared = this.online ? this.profile.store.get<Project[]>(this.namespace, 'catalog') ?? [] : []
    this.savedCatalog = JSON.stringify(shared)
    this.merge(shared, this.shareFolders())
  }
  private merge(shared: Project[], local: Project[], authoritative = false) {
    if (authoritative) {
      this.lastCatalog = Date.now()
      const saved = JSON.stringify(shared)
      if (saved !== this.savedCatalog) {
        const granted = new Set(shared.map((p) => p.id))
        const { store } = this.profile
        store.transaction(() => {
          for (const project of this.catalog) {
            if (project.local || granted.has(project.id)) continue
            const scope = this.workspace(project)
            store.clear(`mirror:${scope}`)
            store.remove(scope, 'sidebar')
          }
          store.put(this.namespace, 'catalog', shared)
        })
        this.savedCatalog = saved
      }
    }
    const next = (this.online ? [...local.filter((p) => p.local), ...shared] : local).map((p) => this.looks.dress(p))
    this.catalog = next
    const ids = new Set(next.map((p) => p.id))
    for (const p of next) {
      const room = this.rooms.get(p.id)
      if (room) room.project = p
    }
    for (const key of this.rooms.keys()) if (!ids.has(key)) this.rooms.delete(key)
    if (this.active && (!ids.has(this.active.project.id) || (!this.active.project.local && this.active.project.hidden))) {
      this.active = undefined
      this.watch(false)
      this.profile.store.remove(this.namespace, 'project')
    }
  }
  async refresh(repos?: Repo[]) {
    if (this.closed) return
    if (!this.savedCatalog) this.prime(repos)
    else if (!this.online) {
      if (repos) this.local.enroll(this.actor.user, repos)
      this.merge([], this.local.execute(this.actor, { op: 'list' }).catalog!)
    }
    if (this.online) {
      try {
        const { catalog } = await this.online.connect()
        if (this.closed) return
        this.connected = true
        this.merge(catalog, this.catalog.filter((p) => p.local), true)
      } catch (error) {
        // A rejected login is not a network outage. Do not keep presenting
        // the cached grants as available after the server refused them.
        if (!this.closed && error instanceof Rejected && (error.status === 401 || error.status === 403)) {
          this.connected = false
          this.merge([], this.catalog.filter((p) => p.local), true)
          this.lastCatalog = 0
          this.hooks.state()
        }
        throw error
      }
    }
    this.hooks.state()
  }
  addLocal(project: Project, path: string) {
    this.local.addLocal(this.actor.user, project)
    this.profile.store.put('folders', project.id, { project, path })
    this.merge(
      this.catalog.filter((p) => !p.local),
      this.local.execute(this.actor, { op: 'list' }).catalog!
    )
    const room = this.room(project.id)
    room.setPath(path, '')
    return room
  }
  removeLocal(key: string) {
    this.local.removeLocal(this.actor.user, key)
    this.profile.store.remove('folders', key)
    this.merge(
      this.catalog.filter((p) => !p.local),
      this.local.execute(this.actor, { op: 'list' }).catalog!
    )
    this.hooks.state()
  }
  // The device-private scope of a project: its checkout, selection and worktrees.
  workspace(project: Project) {
    return `workspace:${project.local ? this.actor.user.id : this.namespace}:${project.id}`
  }
  room(key: string) {
    const project = this.catalog.find((p) => p.id === key)
    if (!project) throw Error('Choose a project you have access to.')
    let room = this.rooms.get(key)
    if (!room) {
      const remote = !project.local && this.online
      room = new Room(
        project,
        remote || this.local.channel(this.actor),
        this.profile.store,
        this.workspace(project),
        this.hooks.change,
        remote ? undefined : this.local.store,
        () => !this.closed && this.rooms.get(key) === room
      )
      this.rooms.set(key, room)
    }
    return room
  }
  updateCheckout() {
    this.hooks.state()
  }
  watch(enabled: boolean) {
    this.watching = enabled
    this.frame = 0
  }
  // A late login, migration or initial download must never steal focus from
  // a project the user has opened in the meantime.
  async restore() {
    if (this.closed || this.serial) return
    const key = this.profile.store.get<string>(this.namespace, 'project')
    const project = key && this.catalog.find((p) => p.id === key)
    if (!project || (!project.local && project.hidden !== false)) return
    if (this.connected && !project.local) return this.open(project.id)
    const room = this.room(project.id)
    if (!room.ready) return
    ++this.serial
    return this.activate(room)
  }
  // `thread` selects that conversation ('' is the unsaved draft); without it
  // the previous selection is kept. Only a project opened for the first time,
  // or one whose conversation is gone, lands on its newest conversation.
  async open(key: string, thread?: string) {
    const turn = ++this.serial
    const room = this.room(key)
    const listed = room.project.hidden === false
    // Cached chats stay navigable while sign-in is pending. On reconnect the
    // desktop pulls whichever room is active before touching its checkout.
    const cached = this.online && !this.connected && !room.project.local && room.ready
    if (!cached || (thread && !room.threads.has(thread))) await room.pull()
    if (this.closed || turn !== this.serial || this.rooms.get(key) !== room) return
    if (listed && room.project.hidden) return
    return this.activate(room, thread, true)
  }
  private activate(room: Room, thread?: string, remember = false) {
    if (thread !== undefined) room.select(thread)
    else if (!room.thread && (room.selected || room.store.get(room.local, 'selected') === undefined))
      room.select(room.sorted.find((t) => !emptyDraft(t))?.id || '')
    this.active = room
    if (remember) this.profile.store.put(this.namespace, 'project', room.project.id)
    this.watch(false)
    this.hooks.state()
    return room
  }
  leave() {
    ++this.serial
    this.active = undefined
    this.profile.store.remove(this.namespace, 'project')
    this.watch(false)
    this.hooks.state()
  }
  // Without `look` the tile the user chose stays as it is.
  async layout(key: string, group: string, hidden: boolean, look: Look = {}) {
    const room = this.room(key)
    const { catalog = [] } = await room.channel.call({ op: 'layout', project: key, group, hidden, ...look })
    if (this.closed || this.rooms.get(key) !== room) return
    if (this.online && room.project.local)
      this.merge(
        this.catalog.filter((p) => !p.local),
        catalog
      )
    else this.merge(catalog, this.online ? this.catalog.filter((p) => p.local) : catalog, !!this.online)
    this.hooks.state()
  }
  /** The signed-in user's own icon and color for a project. They show at once,
   * travel with the user's layout, and stay on this device when the hub is too
   * old to keep them. */
  async look(key: string, change: Tile) {
    const room = this.room(key)
    const asked = checked(change)
    const kept = this.looks.get(key)
    const next = { icon: asked.icon ?? kept.icon, color: asked.color ?? kept.color }
    const before = this.looks.send(key, next)
    const show = () => {
      room.project = this.looks.worn(room.project)
      this.catalog = this.catalog.map((p) => (p.id === key ? room.project : p))
      this.hooks.state()
    }
    show()
    try {
      await this.layout(key, room.project.group || '', room.project.hidden === true, asked)
      this.looks.sent(key, next)
    } catch (err) {
      this.looks.failed(key, next, before)
      show()
      throw err
    }
  }
  // Aborting `signal` only stops waiting: the other device is not told.
  async ask<T>(
    room: Room,
    to: string,
    kind: string,
    body: unknown,
    timeout = 60_000,
    signal?: AbortSignal
  ): Promise<T> {
    if (!this.online || room.project.local)
      throw Error('Connect both devices to the same hub and select a GitHub project.')
    if (to === this.actor.deviceId) return (await this.hooks.request(room, to, kind, body)) as T
    const key = id()
    const { promise, resolve, reject } = Promise.withResolvers<unknown>()
    const timer = setTimeout(
      () => reject(Error(`No ${kind} response from device. Check that it is still online.`)),
      timeout
    )
    const abort = () => reject(new DOMException('Cancelled', 'AbortError'))
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    this.pending.set(key, { to, resolve, reject })
    void this.online.call({ op: 'mail', project: room.project.id, to, id: key, kind, body }).catch(reject)
    try {
      return (await promise) as T
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      this.pending.delete(key)
    }
  }
  private async receive(item: Envelope) {
    if (item.kind === 'reply') {
      const { key, value, error } = item.body as { key: string; value?: unknown; error?: string }
      const pending = this.pending.get(key)
      if (pending && pending.to === item.from) {
        if (error) pending.reject(Error(error))
        else pending.resolve(value)
      }
      return
    }
    const body: { key: string; value?: unknown; error?: string } = { key: item.id }
    try {
      if (requiresExecution(item.kind) && !this.profile.hardware.accepting) throw Error('Remote execution is disabled.')
      const room = this.room(item.project)
      if (room.project.local || room.project.role === 'viewer') throw Error('A shared writable project is required.')
      body.value = await this.hooks.request(room, item.from, item.kind, item.body)
    } catch (err) {
      body.error = err instanceof Error ? err.message : 'Device request failed.'
    }
    if (!this.closed)
      await this.online!.call({ op: 'mail', project: item.project, to: item.from, id: id(), kind: 'reply', body })
  }
  start() {
    if (this.closed) return
    const tick = async () => {
      let delay = this.watching ? 190 : 700
      const room = this.lastCatalog && this.active && !this.active.project.local && !this.active.pulling
        ? this.active : undefined
      try {
        this.local.register(this.actor, this.profile.hardware)
        this.local.expire()
        if (!this.online) {
          const local = { ...this.profile.hardware, login: this.actor.user.login, online: true }
          if (JSON.stringify(this.devices[0]) !== JSON.stringify(local)) {
            this.devices = [local]
            this.hooks.state()
          }
          delay = 3000
          return
        }
        if (!this.watching && !room && !this.active?.pulling && !this.pending.size) delay = 3500
        const watch = this.watching && room ? room.selected : ''
        const ack = this.ack
        const { update } = await this.online.call({
          op: 'pulse',
          device: this.profile.hardware,
          project: room?.project.id || '',
          after: room?.after || 0,
          frame: this.frame,
          watch,
          ack,
          catalog: Date.now() - this.lastCatalog > 30_000,
        })
        if (this.closed || !update) return
        // A device can publish a project and immediately send its first
        // command, before this device's next catalog pulse. Resolve the batch
        // against the hub's grants, never against details provided in mail.
        if (
          !update.catalog &&
          update.mail.some((m) => m.kind !== 'reply' && !this.catalog.some((p) => p.id === m.project))
        ) {
          update.catalog = (await this.online.call({ op: 'list' })).catalog
          if (this.closed) return
        }
        this.ack = []
        for (const key of ack) this.seen.delete(key)
        const changed =
          !this.connected || !!update.catalog || JSON.stringify(this.devices) !== JSON.stringify(update.devices)
        this.connected = true
        this.lastError = ''
        this.devices = update.devices
        if (update.catalog) this.merge(update.catalog, this.catalog.filter((p) => p.local), true)
        if (changed) this.hooks.state()
        if (room) room.ingest(update.changes, true, !update.more)
        if (update.more) delay = 0
        if (watch && this.watching && room === this.active && watch === room?.selected && update.frame !== undefined) {
          this.frame = update.frame?.seq || 0
          this.hooks.frame(update.frame)
        }
        for (const item of update.mail) {
          this.ack.push(item.id)
          if (!this.seen.has(item.id)) {
            this.seen.add(item.id)
            this.receiving++
            void this.receive(item)
              .catch((err) => this.hooks.error(String(err)))
              .finally(() => this.receiving--)
          }
        }
      } catch (err) {
        if (this.closed) return
        const message = err instanceof Error ? err.message : String(err)
        if (room && message.startsWith('No access')) {
          this.merge(
            this.catalog.filter((p) => !p.local && p.id !== room.project.id),
            this.catalog.filter((p) => p.local),
            true
          )
          this.lastCatalog = 0
        }
        if (this.lastError !== message) {
          this.lastError = message
          this.hooks.error(message)
        }
        this.connected = false
        this.hooks.state()
        delay = 4000
      } finally {
        if (!this.closed) this.timer = setTimeout(tick, delay)
      }
    }
    void tick()
  }
  async close() {
    this.closed = true
    clearTimeout(this.timer)
    for (const p of this.pending.values()) p.reject(Error('Account disconnected.'))
    this.local.store.close()
    if (this.online) await this.online.close().catch((err) => this.hooks.error(`Hub logout: ${String(err)}`))
  }
}
