import { basename } from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import { z } from 'zod'
import { Agents, mention } from './agents.ts'
import { Boards } from './boards.ts'
import { Mesh, type Broadcast } from './mesh.ts'
import { Worktrees } from './worktrees.ts'
import { Outputs } from './output.ts'
import { gpuName, type Profile, type Settings } from './profile.ts'
import { endpoint, globalHub, pairDevice } from './hub/client.ts'
import { saveCloudSetting, validateEndpoint } from './agent/models.ts'
import { modelId } from './agent/loop/controls.ts'
import { roleName } from './agent/roles.ts'
import { id, picture, provider, type Edit } from './protocol.ts'
import type { Room } from './room.ts'
import type { Interaction, Picture, PreviewTarget, Repo } from './types.ts'
import * as git from './git/index.ts'
import * as github from './github/index.ts'
import * as providers from './providers/index.ts'
import * as actions from './actions/index.ts'
import * as preview from './preview/index.ts'

const imageList = z.array(picture).max(12)
const mimeTypes: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
}
export type Command = { op: string; [key: string]: unknown }
const str = (x: unknown) => (typeof x === 'string' ? x : '')
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

export class Desktop {
  private mesh!: Mesh
  private trees!: Worktrees
  private output!: Outputs
  private agents!: Agents
  private boards!: Boards
  private auth?: AbortController
  private polling?: ReturnType<typeof setInterval>
  private rules?: ReturnType<typeof setInterval>
  private lastProblem = ''
  private refreshing = false
  private switching = false
  private catalog = ''
  private submitting = false
  private closing = false
  constructor(
    private profile: Profile,
    private send: Broadcast
  ) {}

  private save() {
    this.profile.store.put('desktop', 'settings', this.profile.settings)
  }
  private state() {
    if (this.closing) return
    const { settings, hardware } = this.profile
    const mesh = this.mesh
    const room = mesh.active
    const projects = JSON.stringify(mesh.catalog)
    if (projects !== this.catalog) {
      this.catalog = projects
      this.send('projects', { projects: mesh.catalog })
    }
    this.send('state', {
      project: room?.project.id || '',
      thread: room?.selected || '',
      // Send only the head's control metadata, never the full transcripts or
      // inline images of background conversations.
      threads:
        room?.sorted.map((thread) => {
          const head = room.messages.get(thread.head)
          if (head?.role !== 'assistant') return thread
          const prompt = room.messages.get(head.parent)?.parts[0]?.text.match(/^[^\r\n]{1,100}/u)?.[0]
          const agent = {
            prompt: prompt !== thread.title ? prompt : undefined,
            state: head.state,
            device: head.deviceName,
            provider: head.provider,
            model: head.model,
            at: head.at,
            mine: head.userId === mesh.actor.user.id,
            usage: head.parts.findLast((part) => part.kind === 'status' && part.title === 'Usage')?.text,
          }
          return { ...thread, agent }
        }) ?? [],
      actions: room ? [...room.actions.values()].filter((a) => !a.deleted) : [],
      cwd: room?.path() || '',
      root: room?.root || '',
      devices: mesh.devices,
      hardware,
      hub: settings.hub,
      connected: mesh.connected,
      identity: settings.identity,
      keys: Object.keys(settings.apiKeys),
      endpoint: settings.apiKeys.OPENAI_BASE_URL ?? '',
      defaultModel: settings.apiKeys.OPENAI_MODEL ?? '',
      clientId: settings.clientId,
      provider: settings.provider,
      model: settings.model,
    })
  }
  private history(room: Room) {
    if (room !== this.mesh.active) return
    this.send('history', { project: room.project.id, thread: room.selected, messages: room.conversation })
  }
  private change(room: Room, edits: Edit[]) {
    if (room !== this.mesh.active || this.closing) return
    let refresh = false
    let state = false
    for (const { value } of edits) {
      if (value.kind === 'thread') {
        state = true
        if (value.id === room.selected) refresh = true
      }
      // Begin advances the thread head, but completion, failure, and stop
      // only update the message. Streaming deltas stay out of workspace state.
      if (
        value.kind === 'action' ||
        (value.kind === 'message' && value.role === 'assistant' && value.state !== 'running')
      )
        state = true
      if (value.kind === 'env') this.send('environmentChanged', { file: value.file, project: room.project.id })
    }
    if (state) this.state()
    if (refresh) this.history(room)
    else
      for (const { value } of edits)
        if (value.kind === 'message' && room.thread?.head === value.id)
          this.send('message', { thread: room.selected, message: value })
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
    this.agents = new Agents(mesh, this.trees, this.output, this.send)
    this.boards = new Boards(mesh, this.trees, this.agents, this.send)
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
      const last = this.profile.store.get<string>(mesh.namespace, 'project')
      if (last && mesh.catalog.some((p) => p.id === last && !p.hidden)) await this.selectProject(last)
    } finally {
      mesh.start()
      this.polling = setInterval(() => void this.refreshWorkingCopy(), 5000)
      this.rules = setInterval(() => void this.boards.poll().catch((err) => this.background(err)), 90_000)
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
    await this.agents.stop()
    await this.output.close()
    await this.mesh.close()
  }
  async close() {
    this.closing = true
    this.auth?.abort()
    await this.disconnect()
    this.profile.store.close()
  }
  private async account(next: Partial<Settings>) {
    if (this.switching || this.agents.running.size || [...this.output.jobs.values()].some((j) => j.exit === undefined))
      throw Error('Stop active turns and commands before switching accounts.')
    this.switching = true
    const previous = this.profile.settings
    try {
      const settings = { ...previous, ...next }
      const repos = settings.credential && !settings.hub ? await github.repos(settings.credential) : undefined
      await this.disconnect()
      this.profile.settings = settings
      try {
        await this.start(repos)
      } catch (err) {
        await this.disconnect()
        this.profile.settings = previous
        await this.start()
        throw err
      }
      this.save()
      this.send('accountChanged', {})
    } finally {
      this.switching = false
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
      const same = this.profile.settings.identity?.id === identity.id
      if (!same) this.profile.hardware.accepting = false
      await this.account({
        identity,
        credential: token,
        hub: same ? this.profile.settings.hub : '',
        deviceKey: same ? this.profile.settings.deviceKey : undefined,
        clientId,
        accepting: same && this.profile.hardware.accepting,
      })
    } finally {
      if (controller === this.auth) this.send('loginCode', {})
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
  private async selectProject(key: string) {
    const room = await this.mesh.open(key)
    if (!room) return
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
      this.profile.settings.provider = engine
      this.profile.settings.model = model
      this.save()
      this.state()
      await this.agents.submit(room, thread, {
        prompt,
        images,
        provider: engine,
        model,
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
      case 'logout':
        this.auth?.abort()
        hardware.accepting = false
        return this.account({
          identity: undefined,
          credential: undefined,
          hub: '',
          deviceKey: undefined,
          accepting: false,
        })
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
        this.state()
        return
      }
      case 'apiKey': {
        const name = str(q.name).trim().toUpperCase()
        let value = str(q.value).trim()
        if (value.length > 8192 || /[\x00-\x1f]/.test(value)) throw Error('Invalid provider setting.')
        if (name === 'OPENAI_BASE_URL') {
          if (value) value = validateEndpoint(value)
          if ((settings.apiKeys[name] || '') !== value) {
            delete settings.apiKeys.OPENAI_API_KEY
            delete settings.apiKeys.OPENAI_MODEL
            delete settings.apiKeys.OPENAI_FORMAT
            for (const key of Object.keys(settings.apiKeys)) {
              if (roleName.test(key) && settings.apiKeys[key].startsWith('openai/')) delete settings.apiKeys[key]
            }
          }
        } else if (name === 'OPENAI_MODEL' || roleName.test(name)) {
          if (value && (!modelId(value) || (roleName.test(name) && !value.includes('/'))))
            throw Error('Enter a model ID. Role settings require provider/model.')
        } else if (name === 'OPENAI_FORMAT' && value && !['chat', 'responses'].includes(value)) {
          throw Error('Choose chat or responses for OPENAI_FORMAT.')
        }
        if (!saveCloudSetting(settings.apiKeys, name, value)) {
          if (
            !roleName.test(name) &&
            !['OPENAI_BASE_URL', 'OPENAI_MODEL', 'OPENAI_FORMAT', 'AWS_BEARER_TOKEN_BEDROCK'].includes(name) &&
            (!/^[A-Z][A-Z0-9_]{0,70}_(?:KEY|TOKEN|SECRET)$/.test(name) || name.startsWith('TORQUE_'))
          )
            throw Error('Enter a provider variable such as OPENAI_API_KEY.')
          if (value) settings.apiKeys[name] = value
          else delete settings.apiKeys[name]
        }
        this.save()
        this.state()
        this.send('notice', { message: `${name} ${value ? 'saved on this device' : 'removed'}.` })
        return
      }
      case 'models': {
        const engine = provider.parse(q.provider)
        const device = str(q.device) || hardware.id
        if (device !== hardware.id && (!room || room.project.local))
          throw Error('Choose a shared project to discover remote models.')
        const models =
          device === hardware.id
            ? await providers.models(engine, settings.apiKeys)
            : z
                .array(z.string().min(1).max(640))
                .max(20_000)
                .parse(await this.mesh.ask(room!, device, 'models', engine, 30_000))
        this.send('models', { provider: engine, device, models })
        return
      }
      case 'add':
        return this.selectProject(await this.trees.add(path))
      case 'project':
        return this.selectProject(key)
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
        return this.trees.browse(room, path, q.op === 'file')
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
      case 'diff':
        this.send('diff', { project, path, diff: await git.diff(await this.trees.ensure(room), path || undefined) })
        return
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
      case 'privateValue':
        return this.trees.env.localValue(room, file, key, str(q.value), str(q.previous))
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
      case 'new':
        return this.selectThread(room, (await room.create()).id)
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
        if (!q.deleted) actions.compile(source, 'bash')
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
        if (!room.thread) await this.selectThread(room, (await room.create()).id)
        const thread = room.selected
        const cwd = await this.trees.prepare(room, thread)
        this.state()
        if (q.op === 'run') {
          const shell = str(q.shell) || undefined
          void this.output
            .run(room, thread, cwd, source, { shell: shell as actions.Shell | undefined })
            .catch((err) => this.background(err))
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
      case 'attachBranch':
        await git.attachBranch(await this.trees.ensure(room), str(q.branch).trim())
        break
      case 'createTree': {
        const branch = str(q.branch).trim()
        const thread = await this.trees.create(room, branch, {
          origin: room.thread,
          base: str(q.base).trim() || undefined,
        })
        return this.selectThread(room, thread.id)
      }
      case 'switchTree':
        if (!room.thread) room.select((await room.create()).id)
        await this.trees.switch(room, path)
        break
      case 'removeTree':
        await this.trees.remove(room, path)
        break
      case 'stage':
        await git.stage(await this.trees.ensure(room), [path], q.staged === true)
        break
      case 'commit':
        await git.commit(await this.trees.ensure(room), str(q.message))
        this.send('notice', { message: 'Commit created.' })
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
