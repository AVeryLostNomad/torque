import { basename } from 'node:path'
import { realpathSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { z } from 'zod'
import { Agents, mention } from './agents.ts'
import { Boards } from './boards.ts'
import { Finder, references } from './mentions.ts'
import { Mesh, type Broadcast } from './mesh.ts'
import { Worktrees } from './worktrees.ts'
import { ProjectSync } from './project-sync.ts'
import { initializeGit } from './publish.ts'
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
import { shipped, Updater, version } from './updater.ts'
import type { Release } from './changelog.ts'
import { Guard } from './guard.ts'
import { Assist, assistHarnesses, namingInstructions, titleFrom, type Choice } from './assist.ts'
import { Notifier, notificationKeys, preferences, type Outlets, type Place } from './notify.ts'
import { sounds } from './chime.ts'
import { Runnables, type Runnable, type Survey } from './runnables.ts'
import { ancestry, effort, efforts, emptyDraft, id, identifier, picture, provider, type Edit, type Project } from './protocol.ts'
import type { Message } from './protocol.ts'
import { Usage } from './usage.ts'
import { openRouterWallet } from './openrouter.ts'
import { Completer } from './complete.ts'
import { Members } from './members.ts'
import { OpenFiles } from './openfiles.ts'
import { resolveLinks, thumbnail } from './links.ts'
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
        // Beside the levels, where a version from before them never looks: see `peerRow`.
        modes: z.array(effort).max(16).default([]),
        hints: z.record(z.string().max(32), z.string().max(200)).optional(),
        fast: z.object({ id: identifier, detail: z.string().max(200) }).optional(),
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
export type Services = { guard?: Guard; assist?: Assist; offline?: boolean; outlets?: Outlets }
const str = (x: unknown) => (typeof x === 'string' ? x : '')
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
// Repositories an account can reach are only sources. The sidebar holds local
// folders and the repositories a user added to it.
const inSidebar = (p: Project) => p.local === true || p.hidden === false
type Head = {
  prompt?: string
  state: Message['state']
  device: string
  provider: Provider
  model: string
  at: number
  mine: boolean
  usage?: string
}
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
  private projects!: ProjectSync
  private projectTask?: Promise<void>
  private readonly offline: boolean
  private output!: Outputs
  private agents!: Agents
  private boards!: Boards
  private finder = new Finder()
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
  private migrating?: Mesh
  private sweeping?: Mesh
  private nextSweep = 0
  private connected = false
  private resweep = false
  private unreachable = new Set<string>()
  private lists = new Map<string, string>()
  private heads = new WeakMap<Room, Map<string, Head>>()
  private historyHead = ''
  // A turn sent elsewhere still needs this device to receive its questions.
  private delegated = new Set<string>()
  private ui: unknown
  private updater: Updater
  // What an update on its way changes, once its release has said.
  private incoming: Release[] = []
  private harnesses: Harness[] = []
  // The integration catalogue, rebuilt only after a setting changed.
  private catalogue?: Integration[]
  private local: Record<string, string> = {}
  private connecting?: Connecting
  // One reviewer for the engine session, across account switches.
  private guard: Guard
  private guardModel = ''
  private guardTurn = 0
  // The small model behind names and suggestions, and the one it resolved to.
  private assist: Assist
  private assistModel?: Choice
  private assistTurn = 0
  // Sounds and banners for what needs the user, across account switches.
  private notifier: Notifier
  // What the open checkout can run, as last sent to the window, and whether
  // the model is still being asked what else there is.
  private runnables: Runnables
  private surveyed?: Survey
  private suggesting = false
  // What the terminal prompt offers and explains while a line is typed.
  private completer: Completer
  // Saving, watching and the small model's help for the files open in the editor.
  private openFiles: OpenFiles
  private members: Members
  // The spellings of the open conversation's root, kept while it is the same folder.
  private rooted = { path: '', roots: [] as string[] }
  // The model rows last listed per device and harness, to check a chosen effort against.
  private listed = new Map<string, ModelRow[]>()
  // What the signed-in CLIs say is used of their subscriptions. Not read under test.
  private usage?: Usage
  constructor(
    private profile: Profile,
    private send: Broadcast,
    services: Services = {}
  ) {
    this.offline = !!services.offline
    this.ui = profile.store.get('desktop', 'ui') ?? null
    this.updater = new Updater({
      directory: profile.directory,
      send: (event) => send('update', event),
      notes: (releases) => {
        this.incoming = releases
        this.changelog()
      },
    })
    this.guard = services.guard ?? new Guard(() => this.profile.settings.apiKeys)
    this.assist =
      services.assist ??
      new Assist(
        () => this.profile.settings.apiKeys,
        () => this.profile.settings.assist,
        {
          harness: (id) => this.listed.get(`${this.profile.hardware.id}:${id}`) ?? [],
          ...(services.offline && { openRouter: async () => [], standard: async () => '' }),
        }
      )
    this.runnables = new Runnables(this.assist)
    this.completer = new Completer(this.assist, send)
    this.openFiles = new OpenFiles(this.assist, send)
    this.members = new Members(profile.directory, send)
    this.notifier = new Notifier(
      profile.directory,
      () => preferences(this.profile.settings.notifications),
      () => ({
        user: this.mesh.actor.user.id,
        device: this.mesh.actor.deviceId,
        project: this.mesh.active?.project.id ?? '',
        thread: this.mesh.active?.selected ?? '',
      }),
      services.outlets
    )
    // A profile from before several accounts gets its one account listed.
    if (profile.settings.identity && !profile.settings.accounts) this.save()
    if (services.offline) return
    const wallet = openRouterWallet(() => this.profile.settings.apiKeys.OPENROUTER_API_KEY)
    this.usage = new Usage((harnesses) => send('usage', { harnesses }), undefined, undefined, wallet)
  }
  private discover() {
    if (this.closing) return
    const { settings, hardware } = this.profile
    this.harnesses = harnesses(settings.harness)
    hardware.providers = ['omp', ...this.harnesses.filter((h) => h.installed).map((h) => h.id)]
    const local = this.mesh.devices.find((d) => d.id === hardware.id)
    if (local) local.providers = hardware.providers
    this.state()
    if (!hardware.gpu)
      void gpuName()
        .then((name) => {
          hardware.gpu = name
          this.state()
        })
        .catch(() => {})
    this.usage?.start()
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
  // The same for names and suggestions, which a native CLI's small model can
  // also answer: asked again when a CLI lists its models.
  private async chooseAssist() {
    const turn = ++this.assistTurn
    this.assist.forget()
    const model = await this.assist.model()
    if (turn !== this.assistTurn || JSON.stringify(model) === JSON.stringify(this.assistModel)) return
    this.assistModel = model
    this.state()
  }
  // Replaces the first line of a new conversation's first message with a name
  // for it. Best effort: without a model, or on a hub from before names, the
  // first line stays.
  private async name(room: Room, thread: string, prompt: string) {
    const first = prompt.split('\n')[0].trim()
    if (first === prompt && first.split(/\s+/).length <= 4) return
    const title = titleFrom(
      await this.assist.ask({ system: namingInstructions, prompt: prompt.slice(0, 4000), maxOutput: 200 })
    )
    const current = room.threads.get(thread)
    if (!title || !current || current.deleted || this.closing) return
    await room.write({ op: 'title', project: room.project.id, thread, title })
  }
  // What the open conversation's folder can run. What its files declare is sent
  // at once; the model's suggestions follow in a second event, and are asked for
  // only when the window wants them and the files are not the ones it last saw.
  private async listRunnables(room: Room, suggest: boolean) {
    const cwd = room.path()
    const survey = await this.runnables.survey(cwd)
    const { ideas, current } = await this.runnables.recalled(survey)
    const asking = suggest && !current && !!survey.key && !!(await this.assist.model())
    const send = (suggested: Runnable[], suggesting: boolean) => {
      if (this.closing || room !== this.mesh.active || room.path() !== cwd) return
      this.surveyed = survey
      this.suggesting = suggesting
      this.send('runnables', { project: room.project.id, cwd, items: [...survey.items, ...suggested], suggesting })
    }
    send(ideas, asking)
    if (!asking) return
    void this.runnables.suggest(survey).then((fresh) => {
      // A later reading of the folder answers for itself.
      if (this.surveyed === survey) send(fresh, false)
    })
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
  /** What changed, for the window to show: in this version and the ones before
   * it, and in the versions an update on its way brings. */
  private changelog() {
    this.send('changelog', { releases: shipped, pending: this.incoming })
  }
  private state(snapshot = false) {
    if (this.closing || !this.mesh) return
    const { settings, hardware } = this.profile
    const mesh = this.mesh
    const room = mesh.active
    const projects = this.projects.catalog()
    const catalog = JSON.stringify(projects)
    const fresh = catalog !== this.catalog
    const reconnected = mesh.connected && !this.connected
    this.connected = mesh.connected
    if (fresh || snapshot) {
      this.catalog = catalog
      const visible = new Set(projects.filter(inSidebar).map((p) => p.id))
      for (const key of this.lists.keys()) if (!visible.has(key)) this.lists.delete(key)
      this.send('projects', { projects })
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
      hasApprovals: this.agents.hasApprovals,
      guardModel: this.guardModel,
      assist: {
        provider: this.assistModel?.provider ?? '',
        model: this.assistModel?.model ?? '',
        chosen: !!settings.assist?.model,
      },
      notifications: preferences(settings.notifications),
      clientId: settings.clientId,
      provider: settings.provider,
      model: settings.model,
      ui: this.ui,
    })
    // Selecting a conversation or giving it a worktree changes its own row.
    if (room && this.loaded) this.threads(room)
    if (this.loaded && (fresh || reconnected)) void this.catalogChanged(reconnected)
  }
  // One list per sidebar project, resent only when it changed. It carries the
  // head's control metadata, never transcripts or inline images.
  private threads(room: Room) {
    if (this.closing) return
    const mesh = this.mesh
    const project = room.project.id
    const selected = room === mesh.active ? room.selected : undefined
    // A finished assistant reply is immutable. Keep just its sidebar fields,
    // not the pictures and tool output from every chat, across restarts.
    let heads = this.heads.get(room)
    if (!heads) {
      heads = new Map(room.store.get<[string, Head][]>(room.local, 'sidebar'))
      this.heads.set(room, heads)
    }
    let dirty = false
    let enrich = false
    const threads = []
    for (const thread of room.sorted) {
      if (emptyDraft(thread) && thread.id !== selected) continue
      let agent = heads.get(thread.head)
      if (!agent && thread.head && !this.loaded && !room.messages.has(thread.head)) {
        // Older profiles have no summary yet. Publish their titles before
        // reading even the last turn (which can contain large pictures).
        enrich = true
      } else if (!agent && thread.head) {
        const head = room.messages.get(thread.head)
        if (head?.role === 'assistant') {
          agent = {
            prompt: room.messages.get(head.parent)?.parts[0]?.text.match(/^[^\r\n]{1,100}/u)?.[0],
            state: head.state,
            device: head.deviceName,
            provider: head.provider,
            model: head.model,
            at: head.at,
            mine: head.userId === mesh.actor.user.id,
            usage: head.parts.findLast((part) => part.kind === 'status' && part.title === 'Usage')?.text,
          }
          if (head.state !== 'running') {
            heads.set(thread.head, agent)
            dirty = true
          }
        }
      }
      threads.push({
        id: thread.id,
        title: thread.title,
        head: thread.head,
        at: thread.at,
        origin: thread.origin,
        card: thread.card,
        tree: room.bound(thread.id) !== '',
        agent: agent?.prompt === thread.title ? { ...agent, prompt: undefined } : agent,
      })
    }
    const list = JSON.stringify(threads)
    if (this.lists.get(project) === list) return
    if (heads.size) {
      const current = new Set(threads.map((t) => t.head))
      for (const id of heads.keys()) if (!current.has(id)) {
        heads.delete(id)
        dirty = true
      }
      if (dirty) room.store.put(room.local, 'sidebar', [...heads])
    }
    this.lists.set(project, list)
    this.send('threads', { project, threads })
    if (enrich) setImmediate(() => {
      if (mesh === this.mesh && !this.closing && this.loaded && mesh.catalog.includes(room.project) && inSidebar(room.project))
        this.threads(room)
    })
  }
  // The conversation an alert is about, headed the way the window names it.
  private place(room: Room, thread: string): Place {
    const project = room.project.name.split('/').at(-1)!
    const title = room.threads.get(thread)?.title
    return { project: room.project.id, thread, title: title ? `${project} · ${title}` : project }
  }
  // A turn is the head of its conversation when it ends. A subagent's turn
  // is part of the turn that delegated it, which is still running: no news.
  private turnPlace(room: Room, message: Message) {
    for (const thread of room.threads.values()) {
      if (thread.head !== message.id || thread.deleted) continue
      const origin = thread.title.startsWith('Subagent · ') && room.threads.get(thread.origin ?? '')
      if (origin && room.messages.get(origin.head)?.state === 'running') return
      return this.place(room, thread.id)
    }
  }
  // Agents report to the window through here: a request is also an alert.
  private fromAgents: Broadcast = (event, fields) => {
    this.send(event, fields)
    if (event !== 'approval') return
    const project = str(fields.project)
    const known = this.mesh.catalog.some((p) => p.id === project)
    const nowhere = { project, thread: '', title: 'Torque' }
    const place = known ? this.place(this.mesh.room(project), str(fields.thread)) : nowhere
    // Every question has the same title; what it asks is its detail.
    this.notifier.request(place, str(fields.options ? fields.detail : fields.title))
  }
  private history(room: Room) {
    if (room !== this.mesh.active) return
    const messages = room.conversation
    this.historyHead = messages.at(-1)?.id ?? ''
    this.send('history', { project: room.project.id, thread: room.selected, messages, backups: room.thread?.backups })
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
      if (value.kind === 'message' && value.role === 'assistant') {
        const here = this.mesh.actor.deviceId
        if (value.state !== 'running') this.delegated.delete(value.id)
        else if (value.sender === here && value.device !== here) this.delegated.add(value.id)
        this.notifier.turn(value, () => this.turnPlace(room, value))
      }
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
        if (value.kind === 'message' && room.thread?.head === value.id) {
          // The thread and the latest version of its answer can be on
          // different pages. An in-place delta cannot insert a missing head.
          if (this.historyHead !== value.id) this.history(room)
          else this.send('message', { thread: room.selected, message: value })
        }
  }
  // Before repositories were added to the sidebar one by one, every reachable
  // repository was listed. Keep the ones this device has worked in, once.
  private async migrate() {
    const mesh = this.mesh
    const store = this.profile.store
    if (this.migrating === mesh || (mesh.online && !mesh.connected) || store.get(mesh.namespace, 'sidebar')) return
    this.migrating = mesh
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
      if (this.migrating === mesh) this.migrating = undefined
    }
  }
  // All saved lists, even beyond the budget for a network sweep. No pulls
  // here: an unrelated project may be slow, offline, or have gigabytes of history.
  private cachedLists() {
    for (const project of this.mesh.catalog) {
      if (!inSidebar(project) || this.lists.has(project.id)) continue
      const room = this.mesh.room(project.id)
      if (room.ready) this.threads(room)
    }
  }
  private async restore(mesh: Mesh) {
    const room = await mesh.restore()
    if (this.closing || mesh !== this.mesh || !room || room !== mesh.active) return
    this.history(room)
    this.threads(room)
    if (!mesh.online || room.project.local || mesh.connected)
      setImmediate(() => {
        if (mesh === this.mesh && !this.closing && room === mesh.active)
          void this.opened(room).catch((err) => this.background(err))
      })
  }
  private async catalogChanged(reconnected: boolean) {
    const mesh = this.mesh
    const room = mesh.active
    if (reconnected && room && !room.project.local) {
      // Never apply a cached environment to disk before checking for changes.
      void room.pull().then(() => {
        if (mesh === this.mesh && !this.closing && room === mesh.active) return this.opened(room)
      }).catch((err) => {
        if (mesh === this.mesh && !this.closing) this.background(err)
      })
    }
    void this.restore(mesh).catch((err) => this.background(err))
    this.cachedLists()
    if (this.migrating === mesh) return
    void this.sweep()
    await this.migrate().catch((err) => {
      if (mesh === this.mesh && !this.closing) this.background(err)
    })
  }
  // A pulse covers the active room. Rotate the budget for the others, so
  // projects beyond the first page also receive updates.
  private async sweep() {
    if (this.closing || this.switching || !this.loaded) return
    const mesh = this.mesh
    if (this.sweeping === mesh) {
      this.resweep = true
      return
    }
    this.sweeping = mesh
    const failed = new Set<string>()
    const current = () => !this.closing && !this.switching && mesh === this.mesh
    const pending = mesh.catalog.filter((p) =>
      inSidebar(p) && p.id !== mesh.active?.project.id && (!mesh.online || mesh.connected || p.local)
    )
    const count = Math.min(24, pending.length)
    const start = this.nextSweep
    this.nextSweep = pending.length ? (start + count) % pending.length : 0
    let next = 0
    const pull = async () => {
      while (current() && next < count) {
        const project = pending[(start + next++) % pending.length]
        if (!mesh.catalog.includes(project) || mesh.active?.project.id === project.id) continue
        try {
          const room = mesh.room(project.id)
          await room.pull()
          // Ingest already published changes. An empty first pull still
          // needs to tell the window that the project has no conversations.
          if (current() && !this.lists.has(project.id) && mesh.catalog.includes(project)) this.threads(room)
        } catch (err) {
          if (!current()) return
          const message = errorText(err)
          if (!failed.has(message) && !this.unreachable.has(message)) this.background(err)
          failed.add(message)
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(3, count) }, pull))
      if (current()) this.unreachable = failed
    } finally {
      if (this.sweeping === mesh) {
        this.sweeping = undefined
        if (this.resweep) {
          this.resweep = false
          void this.sweep()
        }
      }
    }
  }
  private background(err: unknown) {
    const message = errorText(err)
    if (!this.closing && message !== this.lastProblem) this.send('error', { message })
    this.lastProblem = message
  }
  async start(repos?: Repo[]) {
    const first = !this.mesh
    const mesh = new Mesh(this.profile, {
      state: () => this.state(),
      change: (r, c) => this.change(r, c),
      request: (...args) => this.agents.request(...args),
      frame: (f) => this.output.received(f),
      error: (m) => this.background(m),
    })
    this.mesh = mesh
    this.projects = new ProjectSync(mesh)
    this.trees = new Worktrees(mesh, this.send, this.offline)
    this.output = new Outputs(mesh, this.send)
    this.agents = new Agents(mesh, this.trees, this.output, this.fromAgents, undefined, this.guard)
    this.agents.usage = this.usage
    this.boards = new Boards(mesh, this.trees, this.agents, this.send)
    this.loaded = false
    this.connected = false
    this.catalog = ''
    this.lists.clear()
    this.unreachable.clear()
    this.nextSweep = 0
    this.resweep = false
    mesh.prime(repos)
    // An explicit account change must still authenticate before committing
    // the switch. On launch the signed-in account is already on this device.
    if (this.switching && mesh.online) await mesh.refresh()
    else this.state()
    await this.restore(mesh)
    if (this.closing || mesh !== this.mesh) return
    this.cachedLists()
    this.changelog()
    this.loaded = true
    this.polling = setInterval(() => void this.refreshWorkingCopy(), 5000)
    this.rules = setInterval(() => void this.boards.poll().catch((err) => this.background(err)), 90_000)
    this.sidebar = setInterval(() => void this.sweep(), 8000)
    if (first) {
      void this.chooseAssist()
      void this.chooseGuard()
      if (!this.offline) setImmediate(() => this.discover())
    }
    const { credential } = this.profile.settings
    if (mesh.online && !mesh.connected) {
      const online = mesh.refresh().finally(() => {
        if (!this.closing && mesh === this.mesh) mesh.start()
      })
      // With no local catalog there is no saved workspace to resume.
      if (!mesh.catalog.length) await online
      else void online.catch((err) => {
        if (!this.closing && mesh === this.mesh) this.background(err)
      })
    } else {
      mesh.start()
      void this.catalogChanged(false)
      if (!repos && credential && !mesh.online)
        void github
          .repos(credential)
          .then((items) => mesh.refresh(items))
          .catch((e) => {
            if (!this.closing && mesh === this.mesh) this.background(e)
          })
    }
  }
  private async refreshWorkingCopy() {
    const room = this.mesh.active
    if (this.refreshing || !room?.path() || this.switching || this.closing) return
    if (this.waitingForSync(room)) return
    this.refreshing = true
    try {
      await this.trees.refresh(room, 'auto')
      await this.trees.env.sync(room, room.path())
      // A manifest edited since the window last listed what runs here.
      if (this.surveyed?.cwd === room.path() && (await this.runnables.changed(this.surveyed)))
        await this.listRunnables(room, this.suggesting)
      this.lastProblem = ''
    } catch (err) {
      this.background(err)
    } finally {
      this.refreshing = false
    }
  }
  /** Rebuild the window from authoritative state, not a log of UI events.
   * No await here: a live delta cannot overtake the corresponding snapshot. */
  attach(pids: number[]) {
    this.lists.clear()
    this.state(true)
    const room = this.mesh.active
    if (room) {
      this.history(room)
      void this.trees.refresh(room).catch((err) => this.background(err))
    }
    this.cachedLists()
    this.agents.replayApprovals(this.send)
    this.output.replay()
    this.changelog()
    this.updater.attach(pids)
    this.usage?.publish(true)
  }
  detach() {
    this.notifier.active = false
    this.output.watch(false)
    this.openFiles.close()
    this.members.close()
  }
  get busy() {
    return this.submitting || this.switching || !!this.projectTask || !!this.agents.running.size ||
      !!this.delegated.size || this.output.busy || this.mesh.busy || this.boards.busy
  }
  get onDuty() {
    return (!!this.mesh.online && this.profile.hardware.accepting) || this.boards.configured
  }
  get updateReady() {
    return this.updater.staged
  }
  private async disconnect() {
    this.delegated.clear()
    clearInterval(this.polling)
    clearInterval(this.rules)
    clearInterval(this.sidebar)
    this.trees.close()
    await this.agents.stop()
    this.openFiles.close()
    this.members.close()
    await this.output.close()
    await this.mesh.close()
  }
  async close() {
    this.closing = true
    this.auth?.abort()
    this.connecting?.cancel()
    this.usage?.stop()
    stopSignIns()
    // A just-created remote must be recorded before closing the encrypted store.
    await this.projectTask?.catch(() => {})
    await this.disconnect()
    // Only a worker shutdown, never a window detach, may swap the installation.
    await this.updater.close()
    this.profile.store.close()
  }
  private async account(next: Partial<Settings>) {
    if (this.projectTask) throw Error('Wait for project setup to finish before switching accounts.')
    if (this.switching || this.submitting || this.agents.running.size || [...this.output.jobs.values()].some((j) => j.exit === undefined))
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
      this.cachedLists()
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
    await this.opened(room)
  }
  // While showing cached history, don't apply old environment versions to disk.
  private waitingForSync(room: Room) {
    return this.mesh.online && !room.project.local && (!this.mesh.connected || room.pulling)
  }
  private async opened(room: Room) {
    if (this.waitingForSync(room)) return
    if (room.project.role === 'owner' && room.project.repo && this.mesh.online) {
      void this.mesh.online.sync(room.project.id, room.project.repo.fullName).catch((err) => this.background(err))
    }
    if (room.path()) await this.trees.env.sync(room, room.path())
    await this.trees.refresh(room, 'auto')
  }
  private async selectThread(room: Room, key: string) {
    room.select(key)
    this.output.watch(false)
    this.state()
    this.history(room)
    if (this.waitingForSync(room)) return
    await this.trees.refresh(room, 'auto')
    if (room.path()) await this.trees.env.sync(room, room.path())
  }
  private async submit(source: Room, q: Command) {
    if (this.submitting) throw Error('Wait for the current message to send.')
    if (this.switching) throw Error('Wait for the account switch to finish.')
    this.submitting = true
    try {
      const prompt = str(q.prompt).trim()
      const images = imageList.parse(q.images || []) as Picture[]
      if (!prompt && !images.length) throw Error('Enter a message or attach an image.')
      if (images.reduce((n, p) => n + p.base64.length, 0) > 30_000_000)
        throw Error('Limit attachments to 22 MB per message.')
      if (prompt.length > 500_000) throw Error('Limit messages to 500,000 characters.')
      // Only a completed project chip supplies a destination. The draft and
      // any running turn stay in the source chat until the new turn is saved.
      const handoff = q.handoff === undefined ? undefined : identifier.parse(q.handoff)
      const origin = source.selected
      const room = handoff ? this.mesh.room(handoff) : source
      if (handoff) {
        if (q.project !== source.project.id || q.thread !== origin)
          throw Error('The source conversation changed. Review the message and send it again.')
        if (room === source || !inSidebar(room.project) || room.project.role === 'viewer')
          throw Error('Choose another writable project in your sidebar.')
      }
      const named = mention(prompt, this.mesh.devices)
      const chosen = named?.id || str(q.device) || this.mesh.actor.deviceId
      const local = chosen === this.mesh.actor.deviceId
      if (room.project.local && !local) {
        if (handoff) throw Error('Choose this device to start a conversation in a local project.')
        this.send('syncNeeded', { project: room.project.id, device: chosen })
        return
      }
      if (handoff && local && room.root && (this.trees.plain(room, '') || !(await git.headCommit(room.root))))
        throw Error(`Initialize Git and make a first commit in ${room.project.name} to create a worktree.`)
      const engine = provider.parse(q.provider)
      const model = str(q.model).trim() || 'default'
      const level = effort.parse(str(q.effort))
      const row = this.listed.get(`${chosen}:${engine}`)?.find((item) => item.id === model)
      if (level && row && !row.efforts.includes(level)) throw Error(`${row.name} does not accept ${level} effort.`)
      // The faster tier is the model's own: the window sends back the id it was listed with.
      const fast = q.fast == null ? undefined : identifier.parse(q.fast)
      if (fast && row && row.fast?.id !== fast) throw Error(`${row.name} has no fast mode.`)
      const isolate = !handoff && !!named && /\b(?:sub-?agent|delegate)\b/i.test(prompt)
      if (isolate && this.trees.plain(room)) throw Error('Initialize Git in Source control before delegating work.')
      if (!handoff && !room.thread) room.select((await room.create()).id)
      if (named && isolate) {
        const fork = await room.create(
          `Subagent · ${named.name} · ${prompt.slice(0, 50)}`,
          room.thread?.head,
          room.selected
        )
        await this.selectThread(room, fork.id)
      }
      // Resolve explicitly picked context where it was picked. Never inherit
      // the source transcript, linked issue, checkout or uncommitted changes.
      const thread = handoff ? await room.create() : room.thread!
      if (source.project.repo && (thread.card || /@(?:board:|(?:[\w.-]+\/[\w.-]+)?#\d+)/.test(prompt)))
        await this.boards.refresh(source, true)
      const picked = references(
        q.mentions,
        this.mesh.catalog,
        local ? (p) => this.profile.store.get<string>(this.mesh.workspace(p), 'root') : undefined,
        !!handoff
      )
      const context = [picked, this.boards.references(source, prompt, thread.card)].filter(Boolean).join('\n')
      const unnamed = !thread.head && thread.title === 'New conversation'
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
        fast,
        device: chosen,
        context,
        isolate,
        insertedBy: handoff ? `${source.project.id}:${origin}` : undefined,
      })
      if (unnamed && prompt) void this.name(room, thread.id, prompt).catch(() => {})
      // A slow hub must not take the user back out of a chat they opened in the meantime.
      if (handoff && this.mesh.active === source && source.selected === origin)
        await this.selectProject(handoff, thread.id)
    } finally {
      this.submitting = false
    }
  }
  private async setupProject(q: Command) {
    if (q.op === 'createProject') {
      const created = await this.trees.createProject(str(q.name), str(q.parent) || undefined)
      await this.selectProject(created.id, '')
      this.send('projectReady', { project: created.id })
      return
    }
    const room = this.mesh.room(str(q.id))
    const from = room.project.id
    if (!room.project.local || !room.root) throw Error('Choose a local project to set up.')
    if (
      this.submitting ||
      [...this.agents.running.keys()].some((turn) => room.messages.has(turn)) ||
      [...this.output.jobs.values()].some((job) => job.room === room && job.exit === undefined)
    )
      throw Error('Finish running turns and commands before setting up this project.')
    if (q.op === 'initGit') {
      if (room.path() !== room.root || !this.trees.plain(room)) throw Error('This project already has Git history enabled.')
      await initializeGit(room.root)
      await this.trees.refresh(room)
      this.send('notice', { message: 'Local Git history enabled. Nothing was uploaded.' })
      return
    }
    if (q.op === 'reviewSync') {
      const review = await this.projects.review(room, this.trees.plain(room))
      await this.trees.refresh(room)
      this.send('syncReview', { project: from, ...review })
      return
    }
    const project = await this.projects.connect(room, str(q.review), str(q.name).trim())
    await this.selectProject(project, '')
    this.send('projectReady', { project })
  }
  async execute(q: Command) {
    const { settings, hardware } = this.profile
    const key = str(q.id)
    const path = str(q.path)
    const file = str(q.file) || '.env'
    const source = str(q.source)
    const room = this.mesh.active
    if (this.projectTask && ['removeProject', 'link', 'add', 'addRepo', 'project', 'open', 'send', 'run',
      'checkout', 'stage', 'commit', 'discard', 'merge', 'pullRequest', 'push', 'updateWorktree',
      'new', 'deleteThread', 'fork', 'rewind', 'clearHistory', 'restoreHistory', 'thread', 'preview', 'card'].includes(q.op))
      throw Error('Wait for the current project operation to finish.')
    switch (q.op) {
      case 'createProject':
      case 'initGit':
      case 'reviewSync':
      case 'syncProject':
        if (this.switching || this.projectTask) throw Error('Wait for project setup to finish.')
        this.projectTask = this.setupProject(q).finally(() => {
          this.projectTask = undefined
        })
        return this.projectTask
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
        this.usage?.forget(which)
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
            // Whoever signed in has limits of their own.
            if (ok) this.usage?.forget(which)
          })
          .catch((err) => this.background(err))
        return
      }
      case 'apiKey': {
        const name = str(q.name).trim().toUpperCase()
        const value = str(q.value).trim()
        saveSetting(settings.apiKeys, name, value)
        if (name === 'OPENROUTER_API_KEY') this.usage?.forget('openrouter')
        this.save()
        this.state()
        void this.chooseGuard()
        void this.chooseAssist()
        this.send('notice', { message: `${name} ${value ? 'saved on this device' : 'removed'}.` })
        return
      }
      // The model for names and suggestions; no model goes back to Torque's pick.
      case 'assist': {
        const model = str(q.model).trim()
        if (model.length > 640) throw Error('Invalid model ID.')
        const engine = model ? provider.parse(q.provider) : undefined
        if (engine === 'agy') throw Error('Choose a Claude, Codex or built-in model for suggestions.')
        settings.assist = engine ? { provider: engine, model } : undefined
        this.save()
        void this.chooseAssist()
        this.state()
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
              this.usage?.forget('openrouter')
              this.save()
              this.state()
              void this.chooseGuard()
              void this.chooseAssist()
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
        if (entry.id === 'openrouter') this.usage?.forget('openrouter')
        this.save()
        this.state()
        void this.chooseGuard()
        void this.chooseAssist()
        this.send('notice', { message: `${entry.title} disconnected.` })
        return
      }
      case 'approvals':
        settings.approvals = z.enum(['auto', 'ask']).parse(q.mode)
        this.save()
        this.state()
        return
      case 'notifications':
        settings.notifications = {
          ...settings.notifications,
          [z.enum(notificationKeys).parse(q.key)]: z.boolean().parse(q.value),
        }
        this.save()
        this.state()
        return
      // A Play button beside a kind of alert.
      case 'chime':
        this.notifier.preview(z.enum(sounds).parse(q.sound))
        return
      // The window says when it comes to the front and when it leaves.
      case 'focus':
        this.notifier.active = q.active === true
        return
      case 'checkUpdate':
        return this.updater.check(true)
      case 'installUpdate':
        if (this.busy) throw Error('Finish or stop active work and previews before updating Torque.')
        // The window quits itself on `restart`; the helper then swaps the install.
        if (await this.updater.install()) this.send('restart', {})
        return
      case 'models': {
        const device = str(q.device) || hardware.id
        const local = device === hardware.id
        if (!local && (!room || room.project.local)) throw Error('Choose a shared project to discover remote models.')
        const list = async (engine: Provider): Promise<ModelRow[]> => {
          if (!local)
            return modelList.parse(await this.mesh.ask(room!, device, 'models', engine, 30_000)).map((model) => {
              if (typeof model === 'string') return { id: model, name: model, detail: '', efforts: [], effort: '' }
              const { modes, ...row } = model
              return { ...row, efforts: [...row.efforts, ...modes.filter(Boolean)] }
            })
          const rows = await providers.models(engine, settings.apiKeys)
          // Discovery also learns the account, and whether a local runtime runs.
          if (engine === 'omp') void this.detectLocal()
          else this.rescan()
          return rows
        }
        const discover = async (engine: Provider) => {
          const rows = await list(engine)
          this.listed.set(`${device}:${engine}`, rows)
          if (local && (assistHarnesses as readonly string[]).includes(engine)) void this.chooseAssist()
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
      case 'look':
        return this.mesh.look(key, {
          icon: typeof q.icon === 'string' ? q.icon : undefined,
          color: typeof q.color === 'string' ? q.color : undefined,
        })
      case 'approve':
        this.agents.approve(key, typeof q.answer === 'string' ? q.answer.slice(0, 8192) : q.allow === true, q.always === true)
        if (q.always === true) this.state()
        return
      case 'stopJob':
        this.output.jobs.get(key)?.abort.abort()
        return
      case 'forgetJobs':
        for (const id of z.array(z.string()).parse(q.ids))
          if (this.output.jobs.get(id)?.exit !== undefined) this.output.jobs.delete(id)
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
      // Local hints only. Never prepare a checkout, route to another device or browse GitHub.
      case 'resolveLinks':
      case 'thumbnail': {
        const cwd = room?.path()
        if (!cwd || q.cwd !== cwd) return
        const fields = q.op === 'thumbnail'
          ? { path, image: await thumbnail(cwd, path) }
          : { hits: await resolveLinks(cwd, q.paths) }
        this.send(q.op === 'thumbnail' ? 'thumbnail' : 'resolvedLinks', { cwd, request: q.request, ...fields })
        return
      }
      case 'guide':
        this.send('compiled', { script: actions.guide })
        return
      case 'compile':
        this.send('compiled', { script: actions.compile(source, str(q.shell) as actions.Shell) })
        return
      case 'complete':
      case 'explain':
      case 'draft': {
        // A line that runs elsewhere is explained and drafted for that device's system.
        const runner = this.mesh.devices.find((device) => device.id === str(q.device)) ?? hardware
        void this.completer.handle(q, room?.path() ?? '', runner.os)
        return
      }
      case 'mentionFiles': {
        // A checkout can be absent or go away while typing. The other
        // sections of the picker are independent of the local index.
        const cwd = room?.path() || ''
        const entries = await this.finder.find(cwd, str(q.query), q.fresh === true).catch(() => [])
        this.send('mentionFiles', { request: q.request, entries })
        return
      }
      case 'watchFiles': {
        const cwd = room ? this.trees.located(room) : ''
        const paths = z.array(z.string()).parse(q.paths)
        this.members.watch(cwd, paths)
        return this.openFiles.watch(cwd, paths)
      }
      case 'fileMembers': {
        const cwd = room && this.trees.located(room)
        if (!room || !cwd || cwd !== q.cwd || room.project.id !== q.project || room.project.role === 'viewer') {
          this.send('fileMembers', { id: key, items: [] })
          return
        }
        return this.members.complete(cwd, key, q)
      }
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
      case 'clearApprovals':
        this.agents.clearApprovals()
        this.state()
        this.send('notice', { message: 'Forgot saved approvals for this project.' })
        return
      case 'viewHistory':
        if (q.thread !== room.selected || !room.thread?.backups?.some((entry) => entry.head === key))
          throw Error('Backup not found in this conversation.')
        this.send('historyPreview', { project, thread: room.selected, head: key, messages: ancestry(room.messages, key) })
        return
      case 'files':
      case 'file':
        return this.trees.browse(room, path, q.op === 'file', str(q.query).trim(), key)
      case 'saveFile': {
        const cwd = this.trees.located(room)
        if (this.projectTask) {
          this.send('fileSaved', { id: key, error: 'Wait for the current project operation to finish before saving.' })
          return
        }
        if (!cwd || cwd !== q.cwd || room.project.role === 'viewer' || typeof q.text !== 'string') {
          this.send('fileSaved', { id: key, error: 'Cannot save: this checkout is not open for editing.' })
          return
        }
        return this.openFiles.save(key, cwd, path, q.text, q.force === true ? undefined : str(q.base))
      }
      case 'askFile':
      case 'completeFile':
        // Let the next keystroke cancel the request without waiting for the model.
        void this.openFiles.suggest(q)
        return
      case 'git':
        await this.trees.refresh(room, q.fetch ? 'fetch' : 'local')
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
        const cwd = await this.trees.checkout(room)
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
      case 'runnables':
        return this.listRunnables(room, q.suggest === true)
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
      case 'clearHistory':
      case 'restoreHistory': {
        const thread = room.thread
        if (this.submitting) throw Error('Wait for the current message to send.')
        if (!thread || thread.id !== q.thread || thread.head !== q.expected)
          throw Error('The conversation changed. Review it and try again.')
        const target = { project, thread: thread.id, expected: thread.head }
        if (q.op === 'clearHistory') {
          if (!thread.head) throw Error('This conversation is already empty.')
          await room.write({ op: 'clearHistory', ...target })
        } else {
          await room.write({ op: 'restoreHistory', ...target, head: identifier.parse(key) })
        }
        if (this.mesh.active === room && room.selected === thread.id)
          this.send('notice', { message: q.op === 'clearHistory' ? 'Conversation saved in History.' : 'Conversation restored.' })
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
          if (room.project.local) {
            this.send('syncNeeded', { project, device, source })
            return
          }
          // Its checkout is prepared on the device that runs it.
          this.state()
          const exited = this.notifier.job(this.place(room, thread), source)
          void this.output
            .runRemote(room, thread, device, source, { shell, tag, exited })
            .catch((err) => this.background(err))
          return
        }
        const cwd = await this.trees.prepare(room, thread)
        this.state()
        if (q.op === 'run') {
          const exited = this.notifier.job(this.place(room, thread), source)
          void this.output.run(room, thread, cwd, source, { shell, tag, exited }).catch((err) => this.background(err))
        } else await this.output.start(room, thread, q.target as PreviewTarget, cwd)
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
        const cwd = await this.trees.checkout(room)
        if (path) await git.stage(cwd, [path], q.staged === true)
        else await git.stageAll(cwd, q.staged === true)
        break
      }
      case 'discard':
        await git.discard(await this.trees.checkout(room), path)
        break
      case 'commit':
        await this.trees.commit(room, str(q.message))
        this.send('notice', { message: 'Commit created.' })
        break
      case 'updateWorktree': {
        if (this.switching || this.submitting || q.project !== project) throw Error('Wait for the current project to settle.')
        this.projectTask = this.trees.update(room, {
          cwd: str(q.cwd), thread: str(q.thread), branch: str(q.branch), head: str(q.head),
          source: str(q.source), tip: str(q.tip), remote: q.remote === true,
        }).finally(async () => {
          this.projectTask = undefined
          await this.trees.refresh(room)
        })
        return this.projectTask
      }
      case 'merge':
        await this.trees.merge(room)
        break
      case 'pullRequest':
        await this.trees.pullRequest(room, str(q.title))
        break
      case 'push':
        await git.push(await this.trees.checkout(room), settings.credential)
        this.send('notice', { message: 'Branch pushed.' })
        break
      default:
        throw Error(`Unknown command: ${q.op}`)
    }
    this.state()
    await this.trees.refresh(room)
  }
}
