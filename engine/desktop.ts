import { basename } from 'node:path'
import { realpathSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { z } from 'zod'
import { Agents, mention } from './agents.ts'
import { Boards } from './boards.ts'
import { Mesh, type Broadcast } from './mesh.ts'
import { Worktrees } from './worktrees.ts'
import { Outputs } from './output.ts'
import { gpuName, rememberAccount, type Account, type Profile, type Settings } from './profile.ts'
import { endpoint, globalHub, pairDevice } from './hub/client.ts'
import { localRuntimes } from './agent/models.ts'
import {
  connectOpenRouter,
  disconnect,
  integration,
  integrations,
  roles,
  saveSetting,
  type Connecting,
} from './integrations.ts'
import { Updater, version } from './updater.ts'
import { Guard } from './guard.ts'
import { effort, efforts, emptyDraft, id, picture, provider, type Edit, type Project } from './protocol.ts'
import type { Room } from './room.ts'
import type { Harness, Integration, Interaction, ModelRow, Picture, PreviewTarget, Provider, Repo } from './types.ts'
import * as git from './git/index.ts'
import * as github from './github/index.ts'
import * as providers from './providers/index.ts'
import { harnessChoice, harnessIds, harnessTitle, harnesses, probe, signIn, stopSignIns } from './providers/harness.ts'
import { configureHarnesses } from './providers/process.ts'
import * as actions from './actions/index.ts'
import * as preview from './preview/index.ts'

const imageList = z.array(picture).max(12)
const harnessId = z.enum(harnessIds)
const modelId = z.string().min(1).max(640)
// Devices running an earlier version answer with bare model IDs, or with
// rows that name no reasoning levels.
const modelList = z.union([
  z.array(modelId).max(20_000),
  z
    .array(
      z.object({
        id: modelId,
        name: z.string().max(640),
        detail: z.string().max(2000),
        efforts: z.array(z.enum(efforts)).max(efforts.length).default([]),
        effort: effort.default(''),
      })
    )
    .max(20_000),
])
const mimeTypes: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
}
export type Command = { op: string; [key: string]: unknown }
/** What a test replaces: the approvals reviewer, and whether this device asks
 * its installed CLIs, local runtimes and the release server about themselves. */
export type Services = { guard?: Guard; offline?: boolean }
const str = (x: unknown) => (typeof x === 'string' ? x : '')
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
// Repositories an account can reach are only sources. The sidebar holds local
// folders and the repositories a user added to it.
const inSidebar = (p: Project) => p.local === true || p.hidden === false
const signedOut = { identity: undefined, credential: undefined, hub: '', deviceKey: undefined, accepting: false }
// Every field of an account is named, so none is left over from the one before.
const active = ({ identity, credential, hub, deviceKey, accepting }: Account) => ({
  identity,
  credential,
  hub,
  deviceKey,
  accepting,
})

/** Every way a folder's absolute path can be written in output on this
 * device, longest first and without a trailing separator. */
export function rootSpellings(path: string) {
  const found = new Set<string>()
  const add = (spelling: string) => found.add(spelling.length > 1 ? spelling.replace(/[\\/]+$/, '') : spelling)
  if (!path) return []
  add(path)
  try {
    add(realpathSync.native(path))
  } catch {
    // A folder that is gone is still named the way it was stored.
  }
  for (const spelling of [...found]) {
    // macOS reaches /tmp, /var and /etc through /private as well.
    if (process.platform === 'darwin') {
      if (/^\/private\/(?:tmp|var|etc)(?:\/|$)/.test(spelling)) add(spelling.slice('/private'.length))
      else if (/^\/(?:tmp|var|etc)(?:\/|$)/.test(spelling)) add('/private' + spelling)
    }
    // Windows tools print either separator.
    if (process.platform === 'win32') {
      add(spelling.replaceAll('\\', '/'))
      add(spelling.replaceAll('/', '\\'))
    }
  }
  return [...found].sort((a, b) => b.length - a.length)
}

export class Desktop {
  private mesh!: Mesh
  private trees!: Worktrees
  private output!: Outputs
  private agents!: Agents
  private boards!: Boards
  private auth?: AbortController
  private polling?: ReturnType<typeof setInterval>
  private rules?: ReturnType<typeof setInterval>
  private sidebar?: ReturnType<typeof setInterval>
  private lastProblem = ''
  private refreshing = false
  private switching = false
  private catalog = ''
  private submitting = false
  private closing = false
  private loaded = false
  private migrating = false
  private sweeping = false
  private resweep = false
  private unreachable = new Set<string>()
  private lists = new Map<string, string>()
  private ui: unknown
  private updater: Updater
  private harnesses: Harness[]
  // The integration catalogue, rebuilt only after a setting changed.
  private catalogue?: Integration[]
  private local: Record<string, string> = {}
  private connecting?: Connecting
  // One reviewer for the engine session, across account switches.
  private guard: Guard
  private guardModel = ''
  private guardTurn = 0
  // The spellings of the open conversation's root, kept while it is the same folder.
  private rooted = { path: '', roots: [] as string[] }
  // The model rows last listed per device and harness, to check a chosen effort against.
  private listed = new Map<string, ModelRow[]>()
  constructor(
    private profile: Profile,
    private send: Broadcast,
    services: Services = {}
  ) {
    this.ui = profile.store.get('desktop', 'ui') ?? null
    this.harnesses = harnesses(profile.settings.harness)
    this.updater = new Updater({ directory: profile.directory, send: (event) => send('update', event) })
    this.guard = services.guard ?? new Guard(() => this.profile.settings.apiKeys)
    // A profile from before several accounts gets its one account listed.
    if (profile.settings.identity && !profile.settings.accounts) this.save()
    void this.chooseGuard()
    if (services.offline) return
    this.updater.start()
    void Promise.all(harnessIds.map(probe))
      .then(() => this.rescan())
      .catch((err) => this.background(err))
    void this.detectLocal()
  }

  private save() {
    this.catalogue = undefined
    rememberAccount(this.profile.settings)
    this.profile.store.put('desktop', 'settings', this.profile.settings)
  }
  // Which model reviews approvals depends on the saved providers and roles.
  private async chooseGuard() {
    const turn = ++this.guardTurn
    this.guard.forget()
    const model = await this.guard.model().catch(() => '')
    // A later change of settings chooses for itself.
    if (turn !== this.guardTurn || model === this.guardModel) return
    this.guardModel = model
    this.state()
  }
  // What is installed, chosen and signed in changes outside Torque as well.
  private rescan(always = false) {
    const next = harnesses(this.profile.settings.harness)
    if (!always && JSON.stringify(next) === JSON.stringify(this.harnesses)) return
    this.harnesses = next
    this.state()
  }
  private async detectLocal() {
    const found = await localRuntimes().catch(() => ({}))
    if (JSON.stringify(found) === JSON.stringify(this.local)) return
    this.local = found
    this.catalogue = undefined
    this.state()
    // A local runtime may be the only model there is to review with.
    void this.chooseGuard()
  }
  private state() {
    if (this.closing || !this.mesh) return
    const { settings, hardware } = this.profile
    const mesh = this.mesh
    const room = mesh.active
    const projects = JSON.stringify(mesh.catalog)
    const fresh = projects !== this.catalog
    if (fresh) {
      this.catalog = projects
      this.send('projects', { projects: mesh.catalog })
    }
    const cwd = room?.path() || ''
    if (cwd !== this.rooted.path) this.rooted = { path: cwd, roots: rootSpellings(cwd) }
    this.send('state', {
      project: room?.project.id || '',
      thread: room?.selected || '',
      actions: room ? [...room.actions.values()].filter((a) => !a.deleted) : [],
      cwd,
      root: room?.root || '',
      roots: this.rooted.roots,
      devices: mesh.devices,
      hardware,
      hub: settings.hub,
      connected: mesh.connected,
      identity: settings.identity,
      accounts: (settings.accounts ?? []).map(({ identity }) => ({
        id: String(identity.id),
        login: identity.login,
        active: identity.id === settings.identity?.id,
      })),
      keys: Object.keys(settings.apiKeys),
      endpoint: settings.apiKeys.OPENAI_BASE_URL ?? '',
      defaultModel: settings.apiKeys.OPENAI_MODEL ?? '',
      providers: (this.catalogue ??= integrations(settings.apiKeys, this.local)),
      roles: roles(settings.apiKeys),
      harnesses: this.harnesses,
      version,
      approvals: settings.approvals ?? 'auto',
      guardModel: this.guardModel,
      clientId: settings.clientId,
      provider: settings.provider,
      model: settings.model,
      ui: this.ui,
    })
    // Selecting a conversation or giving it a worktree changes its own row.
    if (room) this.threads(room)
    if (fresh && this.loaded) void this.catalogChanged()
  }
  // One list per sidebar project, resent only when it changed. It carries the
  // head's control metadata, never transcripts or inline images.
  private threads(room: Room) {
    if (this.closing) return
    const mesh = this.mesh
    const project = room.project.id
    const selected = room === mesh.active ? room.selected : undefined
    const threads = []
    for (const thread of room.sorted) {
      if (emptyDraft(thread) && thread.id !== selected) continue
      const head = room.messages.get(thread.head)
      const prompt =
        head?.role === 'assistant'
          ? room.messages.get(head.parent)?.parts[0]?.text.match(/^[^\r\n]{1,100}/u)?.[0]
          : undefined
      threads.push({
        id: thread.id,
        title: thread.title,
        head: thread.head,
        at: thread.at,
        origin: thread.origin,
        card: thread.card,
        tree: room.bound(thread.id) !== '',
        agent:
          head?.role === 'assistant'
            ? {
                prompt: prompt !== thread.title ? prompt : undefined,
                state: head.state,
                device: head.deviceName,
                provider: head.provider,
                model: head.model,
                at: head.at,
                mine: head.userId === mesh.actor.user.id,
                usage: head.parts.findLast((part) => part.kind === 'status' && part.title === 'Usage')?.text,
              }
            : undefined,
      })
    }
    const list = JSON.stringify(threads)
    if (this.lists.get(project) === list) return
    this.lists.set(project, list)
    this.send('threads', { project, threads })
  }
  private history(room: Room) {
    if (room !== this.mesh.active) return
    this.send('history', { project: room.project.id, thread: room.selected, messages: room.conversation })
  }
  private change(room: Room, edits: Edit[]) {
    if (this.closing) return
    const active = room === this.mesh.active
    let refresh = false
    let state = false
    let list = false
    for (const { value } of edits) {
      if (value.kind === 'thread') {
        list = true
        if (active && value.id === room.selected) {
          refresh = true
          // Deleted on another device while open here: fall back to the draft.
          if (value.deleted) {
            room.select('')
            state = true
          }
        }
      }
      // Begin advances the thread head, but completion, failure, and stop
      // only update the message. Streaming deltas stay out of the lists.
      if (value.kind === 'message' && value.role === 'assistant' && value.state !== 'running') list = true
      if (!active) continue
      if (value.kind === 'action') state = true
      if (value.kind === 'env') this.send('environmentChanged', { file: value.file, project: room.project.id })
    }
    if (state) this.state()
    else if (list && (active || inSidebar(room.project))) this.threads(room)
    if (!active) return
    if (refresh) this.history(room)
    else
      for (const { value } of edits)
        if (value.kind === 'message' && room.thread?.head === value.id)
          this.send('message', { thread: room.selected, message: value })
  }
  // Before repositories were added to the sidebar one by one, every reachable
  // repository was listed. Keep the ones this device has worked in, once.
  private async migrate() {
    const mesh = this.mesh
    const store = this.profile.store
    if (this.migrating || (mesh.online && !mesh.connected) || store.get(mesh.namespace, 'sidebar')) return
    this.migrating = true
    try {
      for (const project of mesh.catalog) {
        if (project.local || project.hidden !== undefined) continue
        const scope = mesh.workspace(project)
        if (store.get(scope, 'root') || store.get(scope, 'selected') !== undefined)
          await mesh.layout(project.id, project.group || '', false)
        if (mesh !== this.mesh || this.closing) return
      }
      store.put(mesh.namespace, 'sidebar', true)
    } finally {
      this.migrating = false
    }
  }
  private async catalogChanged() {
    await this.migrate().catch((err) => this.background(err))
    void this.sweep()
  }
  // The hub only pushes changes of the open project. Pull the other sidebar
  // projects one after another, so their conversation lists stay current too.
  private async sweep() {
    if (this.sweeping) {
      this.resweep = true
      return
    }
    if (this.closing || this.switching || !this.loaded) return
    this.sweeping = true
    const mesh = this.mesh
    const failed = new Set<string>()
    try {
      for (const project of mesh.catalog.filter(inSidebar).slice(0, 24)) {
        if (project.id === mesh.active?.project.id || !mesh.catalog.some((p) => p.id === project.id)) continue
        // The connection reports its own outage; do not repeat it per project.
        if (mesh.online && !mesh.connected && !project.local) continue
        try {
          const room = mesh.room(project.id)
          await room.pull()
          if (this.closing || this.switching || mesh !== this.mesh) return
          this.threads(room)
        } catch (err) {
          if (this.closing || this.switching || mesh !== this.mesh) return
          // The working-copy poll resets background()'s memory every few
          // seconds: remember here what an earlier sweep already reported.
          const message = errorText(err)
          if (!failed.has(message) && !this.unreachable.has(message)) this.background(err)
          failed.add(message)
        }
      }
      this.unreachable = failed
    } finally {
      this.sweeping = false
      if (this.resweep) {
        this.resweep = false
        void this.sweep()
      }
    }
  }
  private background(err: unknown) {
    const message = errorText(err)
    if (!this.closing && message !== this.lastProblem) this.send('error', { message })
    this.lastProblem = message
  }
  async start(repos?: Repo[]) {
    const mesh = new Mesh(this.profile, {
      state: () => this.state(),
      change: (r, c) => this.change(r, c),
      request: (...args) => this.agents.request(...args),
      frame: (f) => this.output.received(f),
      error: (m) => this.background(m),
    })
    this.mesh = mesh
    this.trees = new Worktrees(mesh, this.send)
    this.output = new Outputs(mesh, this.send)
    this.agents = new Agents(mesh, this.trees, this.output, this.send, undefined, this.guard)
    this.boards = new Boards(mesh, this.trees, this.agents, this.send)
    this.loaded = false
    this.lists.clear()
    this.unreachable.clear()
    this.state()
    const { settings, hardware } = this.profile
    if (!hardware.gpu)
      void gpuName()
        .then((name) => {
          hardware.gpu = name
          this.state()
        })
        .catch(() => {})
    try {
      await mesh.refresh(repos)
      if (!repos && settings.credential && !mesh.online)
        void github
          .repos(settings.credential)
          .then((items) => mesh.refresh(items))
          .catch((e) => this.background(e))
      await this.migrate().catch((err) => this.background(err))
      const last = this.profile.store.get<string>(mesh.namespace, 'project')
      if (last && mesh.catalog.some((p) => p.id === last && inSidebar(p))) await this.selectProject(last)
    } finally {
      mesh.start()
      this.loaded = true
      this.polling = setInterval(() => void this.refreshWorkingCopy(), 5000)
      this.rules = setInterval(() => void this.boards.poll().catch((err) => this.background(err)), 90_000)
      this.sidebar = setInterval(() => void this.sweep(), 8000)
      void this.sweep()
    }
  }
  private async refreshWorkingCopy() {
    const room = this.mesh.active
    if (this.refreshing || !room?.path() || this.switching || this.closing) return
    this.refreshing = true
    try {
      await this.trees.refresh(room)
      await this.trees.env.sync(room, room.path())
      this.lastProblem = ''
    } catch (err) {
      this.background(err)
    } finally {
      this.refreshing = false
    }
  }
  private async disconnect() {
    clearInterval(this.polling)
    clearInterval(this.rules)
    clearInterval(this.sidebar)
    await this.agents.stop()
    await this.output.close()
    await this.mesh.close()
  }
  async close() {
    this.closing = true
    this.auth?.abort()
    this.connecting?.cancel()
    stopSignIns()
    await this.disconnect()
    // Quitting installs an update that is ready.
    await this.updater.close()
    this.profile.store.close()
  }
  private async account(next: Partial<Settings>) {
    if (this.switching || this.agents.running.size || [...this.output.jobs.values()].some((j) => j.exit === undefined))
      throw Error('Stop active turns and commands before switching accounts.')
    this.switching = true
    const previous = this.profile.settings
    const { hardware } = this.profile
    try {
      const settings = { ...previous, ...next }
      const repos = settings.credential && !settings.hub ? await github.repos(settings.credential) : undefined
      await this.disconnect()
      this.profile.settings = settings
      // Letting other devices run turns here is each account's own choice.
      hardware.accepting = settings.accepting
      try {
        await this.start(repos)
      } catch (err) {
        await this.disconnect()
        this.profile.settings = previous
        hardware.accepting = previous.accepting
        await this.start()
        throw err
      }
      this.save()
      this.send('accountChanged', {})
      // The UI drops its lists with the account: send every one again.
      this.lists.clear()
      this.state()
    } finally {
      this.switching = false
      void this.sweep()
    }
  }
  private async login(q: Command) {
    this.auth?.abort()
    const controller = (this.auth = new AbortController())
    const clientId = str(q.clientId).trim() || this.profile.settings.clientId
    try {
      const token =
        q.method === 'device'
          ? await github.deviceLogin(clientId, (code, url) => this.send('loginCode', { code, url }), controller.signal)
          : q.method === 'token'
            ? str(q.token).trim()
            : await github.ghToken(controller.signal)
      const identity = await github.identity(token, controller.signal)
      controller.signal.throwIfAborted()
      // An account signed in before keeps its hub pairing; the account that
      // was active stays stored beside it.
      const known = this.profile.settings.accounts?.find((account) => account.identity.id === identity.id)
      await this.account({
        identity,
        credential: token,
        hub: known?.hub ?? '',
        deviceKey: known?.deviceKey,
        clientId,
        accepting: known?.accepting ?? false,
      })
    } finally {
      if (controller === this.auth) this.send('loginCode', {})
    }
  }
  private stored(id: string) {
    const account = this.profile.settings.accounts?.find((item) => String(item.identity.id) === id)
    if (!account) throw Error('That account is not signed in on this device.')
    return account
  }
  // Sign one account out and forget it. Removing the active one falls to
  // another stored account, else to the local workspace.
  private async removeAccount(id: string) {
    const { settings } = this.profile
    const accounts = (settings.accounts ?? []).filter((account) => String(account.identity.id) !== id)
    if (String(settings.identity?.id) !== id) {
      this.stored(id)
      settings.accounts = accounts
      this.save()
      this.state()
      return
    }
    this.auth?.abort()
    const next = accounts.at(-1)
    if (!next) return this.account({ ...signedOut, accounts })
    try {
      await this.account({ ...active(next), accounts })
    } catch (err) {
      // Signing out never depends on another account being reachable.
      await this.account({ ...signedOut, accounts })
      this.send('notice', { message: `Signed out. ${next.identity.login} could not be opened: ${errorText(err)}` })
    }
  }
  private async pair() {
    const { credential, identity } = this.profile.settings
    if (!credential || !identity) throw Error('Sign in to GitHub first.')
    this.auth?.abort()
    const controller = (this.auth = new AbortController())
    try {
      const deviceKey = await pairDevice(credential, this.profile.hardware, controller.signal, (code, url) =>
        this.send('loginCode', { code, url })
      )
      controller.signal.throwIfAborted()
      if (this.profile.settings.credential !== credential || this.profile.settings.identity?.id !== identity.id)
        throw Error('Account changed. Start pairing again.')
      await this.account({ hub: globalHub, deviceKey })
      this.send('notice', { message: 'Paired with trytorque.dev. Shared projects are ready.' })
    } catch (err) {
      if (!controller.signal.aborted) throw err
    } finally {
      if (controller === this.auth) this.send('loginCode', {})
    }
  }
  private async selectProject(key: string, thread?: string) {
    const previous = this.mesh.active
    const room = await this.mesh.open(key, thread)
    if (!room) return
    // The empty draft it had selected is listed only while it is open.
    if (previous && previous !== room && inSidebar(previous.project)) this.threads(previous)
    this.history(room)
    if (room.project.role === 'owner' && room.project.repo && this.mesh.online) {
      void this.mesh.online.sync(key, room.project.repo.fullName).catch((err) => this.background(err))
    }
    if (room.path()) await this.trees.env.sync(room, room.path())
    await this.trees.refresh(room)
  }
  private async selectThread(room: Room, key: string) {
    room.select(key)
    this.output.watch(false)
    this.state()
    this.history(room)
    await this.trees.refresh(room)
    if (room.path()) await this.trees.env.sync(room, room.path())
  }
  private async submit(room: Room, q: Command) {
    if (this.submitting) throw Error('Wait for the current message to send.')
    this.submitting = true
    try {
      const prompt = str(q.prompt).trim()
      const images = imageList.parse(q.images || []) as Picture[]
      if (images.reduce((n, p) => n + p.base64.length, 0) > 30_000_000)
        throw Error('Limit attachments to 22 MB per message.')
      if (prompt.length > 500_000) throw Error('Limit messages to 500,000 characters.')
      if (!room.thread) room.select((await room.create()).id)
      const named = mention(prompt, this.mesh.devices)
      const chosen = named?.id || str(q.device) || this.mesh.actor.deviceId
      const isolate = !!named && /\b(?:sub-?agent|delegate)\b/i.test(prompt)
      if (named && isolate) {
        const fork = await room.create(
          `Subagent · ${named.name} · ${prompt.slice(0, 50)}`,
          room.thread?.head,
          room.selected
        )
        await this.selectThread(room, fork.id)
      }
      const thread = room.thread!
      if (room.project.repo && (thread.card || /@(?:board:|(?:[\w.-]+\/[\w.-]+)?#\d+)/.test(prompt)))
        await this.boards.refresh(room, true)
      const context = this.boards.references(room, prompt, thread.card)
      const engine = provider.parse(q.provider)
      const model = str(q.model).trim() || 'default'
      const level = effort.parse(str(q.effort))
      const row = this.listed.get(`${chosen}:${engine}`)?.find((item) => item.id === model)
      if (level && row && !row.efforts.includes(level)) throw Error(`${row.name} does not accept ${level} effort.`)
      this.profile.settings.provider = engine
      this.profile.settings.model = model
      this.save()
      this.state()
      await this.agents.submit(room, thread, {
        prompt,
        images,
        provider: engine,
        model,
        effort: level,
        device: chosen,
        context,
        isolate,
      })
    } finally {
      this.submitting = false
    }
  }
  async execute(q: Command) {
    const { settings, hardware } = this.profile
    const key = str(q.id)
    const path = str(q.path)
    const file = str(q.file) || '.env'
    const source = str(q.source)
    const room = this.mesh.active
    switch (q.op) {
      case 'login':
        return this.login(q)
      case 'cancelLogin':
        this.auth?.abort()
        return
      case 'pair':
        return this.pair()
      case 'addAccount':
        return this.login(q)
      case 'switchAccount': {
        const account = this.stored(key)
        if (account.identity.id === settings.identity?.id) return this.state()
        this.auth?.abort()
        return this.account(active(account))
      }
      case 'removeAccount':
        return this.removeAccount(key)
      case 'logout':
        if (settings.identity) return this.removeAccount(String(settings.identity.id))
        this.auth?.abort()
        return this.account(signedOut)
      case 'hub': {
        if (!settings.credential) throw Error('Sign in to GitHub first.')
        this.auth?.abort()
        const hub = str(q.url).trim()
        if (hub && endpoint(hub) === globalHub) return this.pair()
        return this.account({ hub: hub ? endpoint(hub) : '', deviceKey: undefined })
      }
      case 'refresh':
        return this.mesh.refresh(
          settings.credential && !this.mesh.online ? await github.repos(settings.credential) : undefined
        )
      case 'device': {
        const name = str(q.name).trim()
        if (!name || name.length > 80 || /[\r\n@]/.test(name))
          throw Error('Enter a device name of up to 80 characters, without @.')
        settings.name = hardware.name = name
        settings.accepting = hardware.accepting = q.accepting === true
        hardware.providers = await providers.providers()
        this.save()
        this.rescan(true)
        return
      }
      case 'harness': {
        const which = harnessId.parse(key)
        const choice = harnessChoice(which, str(q.binary).trim(), str(q.profile).trim())
        const { [which]: _, ...others } = settings.harness ?? {}
        settings.harness = choice.binary || choice.profile ? { ...others, [which]: choice } : others
        configureHarnesses(settings.harness)
        // What was known belongs to the previous binary and profile.
        const learned = probe(which)
        hardware.providers = await providers.providers()
        this.save()
        this.rescan(true)
        void learned.then(() => this.rescan()).catch((err) => this.background(err))
        return
      }
      case 'harnessLogin': {
        const which = harnessId.parse(key)
        const title = harnessTitle[which]
        const finished = signIn(which, (url) => this.send('browse', { url }))
        this.send('notice', { message: `Finish signing in to ${title} in your browser.` })
        void finished
          .then(async (ok) => {
            if (ok === undefined || this.closing) return
            this.send('notice', { message: ok ? `Signed in to ${title}.` : `${title} sign-in did not finish.` })
            await probe(which)
            this.rescan(true)
          })
          .catch((err) => this.background(err))
        return
      }
      case 'apiKey': {
        const name = str(q.name).trim().toUpperCase()
        const value = str(q.value).trim()
        saveSetting(settings.apiKeys, name, value)
        this.save()
        this.state()
        void this.chooseGuard()
        this.send('notice', { message: `${name} ${value ? 'saved on this device' : 'removed'}.` })
        return
      }
      case 'connect': {
        const entry = integration(key)
        if (entry.id !== 'openrouter') {
          if (entry.connect === 'local') void this.detectLocal()
          if (!entry.url) throw Error(`Paste a key for ${entry.title} to connect it.`)
          this.send('browse', { url: entry.url })
          return
        }
        // One sign-in at a time: a second click starts over.
        this.connecting?.cancel()
        const flow = (this.connecting = connectOpenRouter())
        this.send('browse', { url: flow.url })
        void flow.done
          .then(
            (secret) => {
              // The same path a pasted key takes.
              saveSetting(this.profile.settings.apiKeys, 'OPENROUTER_API_KEY', secret)
              this.save()
              this.state()
              void this.chooseGuard()
              this.send('notice', { message: 'OpenRouter connected.' })
            },
            (err) => {
              if (err?.name !== 'AbortError') this.background(err)
            }
          )
          .finally(() => {
            if (this.connecting === flow) this.connecting = undefined
          })
        return
      }
      case 'cancelConnect':
        this.connecting?.cancel()
        return
      case 'disconnect': {
        const entry = disconnect(settings.apiKeys, key)
        this.save()
        this.state()
        void this.chooseGuard()
        this.send('notice', { message: `${entry.title} disconnected.` })
        return
      }
      case 'approvals':
        settings.approvals = z.enum(['auto', 'ask']).parse(q.mode)
        this.save()
        this.state()
        return
      case 'checkUpdate':
        return this.updater.check(true)
      case 'installUpdate':
        // The window quits itself on `restart`; the helper then swaps the install.
        if (await this.updater.install()) this.send('restart', {})
        return
      case 'models': {
        const device = str(q.device) || hardware.id
        const local = device === hardware.id
        if (!local && (!room || room.project.local)) throw Error('Choose a shared project to discover remote models.')
        const list = async (engine: Provider): Promise<ModelRow[]> => {
          if (!local)
            return modelList
              .parse(await this.mesh.ask(room!, device, 'models', engine, 30_000))
              .map((model) =>
                typeof model === 'string' ? { id: model, name: model, detail: '', efforts: [], effort: '' } : model
              )
          const rows = await providers.models(engine, settings.apiKeys)
          // Discovery also learns the account, and whether a local runtime runs.
          if (engine === 'omp') void this.detectLocal()
          else this.rescan()
          return rows
        }
        const discover = async (engine: Provider) => {
          const rows = await list(engine)
          this.listed.set(`${device}:${engine}`, rows)
          return rows
        }
        if (q.provider != null) {
          const engine = provider.parse(q.provider)
          this.send('models', { provider: engine, device, models: await discover(engine) })
          return
        }
        const target = this.mesh.devices.find((d) => d.id === device)
        if (!local && !target?.online) throw Error('That device is offline. Choose another device.')
        const listed = local ? await providers.providers() : target!.providers
        // Every harness answers on its own: a slow or signed-out one never
        // holds back the rest, and still accepts an explicit model name.
        await Promise.all(
          [...listed]
            .sort((a, b) => Number(b === 'omp') - Number(a === 'omp'))
            .map(async (engine) => {
              let models: ModelRow[] = [{ id: 'default', name: 'Default', detail: '', efforts: [], effort: '' }]
              try {
                models = await discover(engine)
              } catch (err) {
                this.background(err)
              }
              this.send('models', { provider: engine, device, models })
            })
        )
        return
      }
      case 'add':
      case 'addRepo': {
        const project = q.op === 'add' ? await this.trees.add(path) : this.mesh.catalog.find((p) => p.id === key)
        if (!project) throw Error('Choose a project you have access to.')
        if (!inSidebar(project)) await this.mesh.layout(project.id, project.group || '', false)
        return this.selectProject(project.id)
      }
      case 'removeProject': {
        const project = this.mesh.catalog.find((p) => p.id === key)
        if (!project) throw Error('Choose a project you have access to.')
        const messages = this.mesh.room(key).messages
        if ([...this.agents.running.keys()].some((turn) => messages.has(turn)))
          throw Error('Stop the running turn first.')
        // Forgetting never deletes a folder, a checkout or shared history.
        if (project.local) this.mesh.removeLocal(key)
        else {
          await this.mesh.layout(key, project.group || '', true)
          if (this.mesh.active?.project.id === key) this.mesh.leave()
        }
        this.lists.delete(key)
        return
      }
      case 'project':
        return this.selectProject(key)
      case 'open': {
        const target = str(q.project)
        if (room?.project.id !== target) return this.selectProject(target, key)
        return this.selectThread(room, key)
      }
      case 'ui': {
        const value = q.value ?? null
        if (Buffer.byteLength(JSON.stringify(value)) > 65_536) throw Error('Interface state is limited to 64 KB.')
        this.ui = value
        this.profile.store.put('desktop', 'ui', value)
        return
      }
      case 'layout':
        return this.mesh.layout(key, str(q.group), q.hidden === true)
      case 'approve':
        this.agents.approve(key, typeof q.answer === 'string' ? q.answer.slice(0, 8192) : q.allow === true)
        return
      case 'stopJob':
        this.output.jobs.get(key)?.abort.abort()
        return
      case 'attach': {
        const mime = mimeTypes[path.split('.').at(-1)?.toLowerCase() || '']
        if (!mime || (await stat(path)).size > 10 * 1024 * 1024)
          throw Error('Choose a PNG, JPEG, WebP, GIF or BMP image up to 10 MB.')
        this.send('attachment', {
          image: { mime, base64: (await readFile(path)).toString('base64'), name: basename(path) },
        })
        return
      }
      case 'guide':
        this.send('compiled', { script: actions.guide })
        return
      case 'compile':
        this.send('compiled', { script: actions.compile(source, str(q.shell) as actions.Shell) })
        return
      case 'watch':
        this.output.watch(q.enabled === true)
        return
    }
    if (!room) throw Error('Select a project first.')
    const project = room.project.id
    if (q.project && q.project !== project) throw Error('This action belongs to another project.')
    switch (q.op) {
      case 'thread':
        return this.selectThread(room, key)
      case 'files':
      case 'file':
        return this.trees.browse(room, path, q.op === 'file', str(q.query).trim())
      case 'git':
        await this.trees.refresh(room)
        return
      case 'link':
        await this.trees.link(room, path)
        this.state()
        return
      case 'checkout':
        await this.trees.prepare(room, room.selected)
        this.state()
        await this.trees.refresh(room)
        return
      case 'diff': {
        const cwd = await this.trees.ensure(room)
        const commit = str(q.commit)
        const shown = commit
          ? await git.show(cwd, commit, path || undefined)
          : { title: path || 'All changes', diff: await git.diff(cwd, path || undefined) }
        this.send('diff', { project, path, commit, ...shown })
        return
      }
      case 'members':
      case 'syncMembers': {
        if (!this.mesh.online || !room.project.repo) throw Error('Connect to a hub to manage project access.')
        const result =
          q.op === 'syncMembers'
            ? await this.mesh.online.sync(project, room.project.repo.fullName)
            : await room.channel.call({ op: 'members', project })
        this.send('members', { project, members: result.members })
        return
      }
      case 'boards':
        await this.boards.refresh(room, !!q.cached)
        return
      case 'environment':
        return this.trees.env.describe(room, file)
      case 'setEnv':
        return this.trees.env.edit(room, file, str(q.key), str(q.value))
      case 'removeEnv':
        return this.trees.env.edit(room, file, str(q.key))
      case 'compare':
        this.trees.env.compare(room, key)
        return
      case 'acceptEnv':
        await this.trees.env.sync(room, await this.trees.ensure(room), file)
        return this.trees.env.describe(room, file)
      case 'targets':
        this.send('targets', { project, targets: await preview.discover(await this.trees.ensure(room)) })
        return
    }
    if (q.op === 'interact') {
      const thread = room.selected
      const action = q.action as Interaction
      if (room.project.role === 'viewer' && !['snapshot', 'crop'].includes(action.kind))
        throw Error('Only editors can control a preview.')
      const inspection = await this.output.interact(room, thread, action)
      if (room === this.mesh.active && room.selected === thread && (inspection.image || action.kind === 'inspect'))
        this.send('inspection', { ...inspection })
      return
    }
    if (room.project.role === 'viewer') throw Error('This project is read-only.')
    switch (q.op) {
      // The draft is saved as a conversation by its first message.
      case 'new':
        return this.selectThread(room, '')
      case 'deleteThread': {
        const thread = room.threads.get(key)
        if (!thread || thread.deleted) throw Error('Conversation no longer available.')
        if (room.messages.get(thread.head)?.state === 'running') throw Error('Stop the running turn first.')
        await this.output.stop(key).catch((err) => this.background(err))
        // The change hook has already moved an open conversation to the draft.
        await room.write({ op: 'discard', project, thread: key, expected: thread.head })
        await this.trees.release(room, key)
        break
      }
      case 'fork':
        return this.selectThread(
          room,
          (await room.create(`Fork · ${room.thread?.title || ''}`.slice(0, 140), key, room.selected)).id
        )
      case 'rewind': {
        await room.write({ op: 'rewind', project, thread: room.selected, head: key, expected: room.thread?.head || '' })
        this.history(room)
        return
      }
      case 'send':
        return this.submit(room, q)
      case 'steer':
        return this.agents.steer(room, key, str(q.prompt))
      case 'cancel':
        return this.agents.cancel(room, key)
      case 'action': {
        // Any shell text runs, so only an empty script is refused.
        if (!q.deleted && !source.trim()) throw Error('Type the script to save first.')
        await room.write({
          op: 'action',
          project,
          id: key || id(),
          title: str(q.title).trim() || source.split('\n')[0].slice(0, 40),
          source,
          deleted: q.deleted === true,
        })
        return
      }
      case 'run':
      case 'preview': {
        // A command never starts a conversation: on the draft it runs in the
        // project's own checkout. A preview is shared, so it belongs to one.
        if (q.op === 'preview' && !room.thread) await this.selectThread(room, (await room.create()).id)
        const thread = room.thread ? room.selected : ''
        const shell = (str(q.shell) || undefined) as actions.Shell | undefined
        const tag = str(q.tag).slice(0, 256)
        const device = str(q.device)
        if (q.op === 'run' && device && device !== hardware.id) {
          // Its checkout is prepared on the device that runs it.
          this.state()
          void this.output.runRemote(room, thread, device, source, { shell, tag }).catch((err) => this.background(err))
          return
        }
        const cwd = await this.trees.prepare(room, thread)
        this.state()
        if (q.op === 'run')
          void this.output.run(room, thread, cwd, source, { shell, tag }).catch((err) => this.background(err))
        else await this.output.start(room, thread, q.target as PreviewTarget, cwd)
        return
      }
      case 'stopPreview':
        return this.output.stop(room.selected)
      case 'moveCard':
        return this.boards.move(room, str(q.board), key, str(q.status))
      case 'card':
        return this.selectThread(room, (await this.boards.branch(room, key)).id)
      case 'workflow':
        return this.boards.configure(
          room,
          str(q.board),
          str(q.prompt),
          provider.parse(q.provider),
          str(q.model) || 'default'
        )
      case 'grant': {
        const login = str(q.login).trim()
        const role = z.enum(['owner', 'editor', 'viewer', 'none', 'github']).parse(q.role)
        if (!this.mesh.online || !room.project.repo || !settings.credential || room.project.role !== 'owner')
          throw Error('Only a connected project owner can change access.')
        if (q.github && role !== 'none' && role !== 'github')
          await github.invite(settings.credential, room.project.repo.fullName, login, role)
        const { members } = await room.channel.call({ op: 'grant', project, login, role })
        this.send('members', { project, members })
        return
      }
      case 'publishEnv':
        return this.trees.env.publish(room, file, z.array(z.string()).parse(q.privateKeys), str(q.previous))
      case 'stage': {
        const cwd = await this.trees.ensure(room)
        if (path) await git.stage(cwd, [path], q.staged === true)
        else await git.stageAll(cwd, q.staged === true)
        break
      }
      case 'discard':
        await git.discard(await this.trees.ensure(room), path)
        break
      case 'commit':
        await this.trees.commit(room, str(q.message))
        this.send('notice', { message: 'Commit created.' })
        break
      case 'merge':
        await this.trees.merge(room)
        break
      case 'pullRequest':
        await this.trees.pullRequest(room, str(q.title))
        break
      case 'push':
        await git.push(await this.trees.ensure(room), settings.credential)
        this.send('notice', { message: 'Branch pushed.' })
        break
      default:
        throw Error(`Unknown command: ${q.op}`)
    }
    this.state()
    await this.trees.refresh(room)
  }
}
