import {
  repoId,
  requiresExecution,
  type Actor,
  type Channel,
  type Document,
  type Edit,
  type Envelope,
  type Frame,
  type Hardware,
  type Identity,
  type Message,
  type Project,
  type Reply,
  type Request,
  type Thread,
} from '../protocol.ts'
import type { Device, Member, Repo, Role } from '../types.ts'
import type { Store } from '../storage.ts'
import { arrange, type Layout } from '../look.ts'
import { mutate } from './mutations.ts'

type Access = { github?: Role; manual?: Role | 'none' }
type Peer = { user: number; device: Device; seen: number; mail: Map<string, Envelope & { expires: number }> }
const scope = (project: string) => `project:${project}`
const acl = (uid: number) => `access:${uid}`
const active = (peer: Peer) => Date.now() - peer.seen < 15_000
const memberRole = (access?: Access) => access?.manual ?? access?.github
const pageSize = 100

// The same state machine serves offline workspaces and authenticated hub clients.
// Only the login boundary may grant GitHub rights or bind a device to a user.
export class Ledger {
  private peers = new Map<string, Peer>()
  private frames = new Map<string, Frame & { expires: number }>()
  private sequence = 0
  constructor(readonly store: Store) {}

  private remember(user: Identity) {
    this.store.put('identities', String(user.id), user.login)
  }

  addLocal(user: Identity, project: Project) {
    this.remember(user)
    this.store.put('projects', project.id, project)
    this.store.put(acl(user.id), project.id, { manual: 'owner' })
  }

  // Forgetting a local project only drops this user's access row: its
  // conversations stay in the ledger and no file is touched.
  removeLocal(user: Identity, project: string) {
    if (!this.store.get<Project>('projects', project)?.local) throw Error('Only a local project can be forgotten.')
    this.store.remove(acl(user.id), project)
  }

  enroll(user: Identity, repos: Repo[]) {
    this.store.transaction(() => {
      this.remember(user)
      const current = new Map(repos.map((repo) => [repoId(repo), repo]))
      for (const { name, value } of this.store.changes<Access>(acl(user.id))) {
        if (!value.github || current.has(name)) continue
        if (value.manual) this.store.put(acl(user.id), name, { manual: value.manual })
        else this.store.remove(acl(user.id), name)
      }
      for (const [key, repo] of current) {
        const previous = this.store.get<Access>(acl(user.id), key)
        this.store.put('projects', key, { id: key, name: repo.fullName, repo })
        this.store.put(acl(user.id), key, { ...previous, github: repo.role })
      }
    })
  }

  syncMembers(actor: Actor, project: string, members: Member[]) {
    if (this.role(actor.user.id, project) !== 'owner') throw Error('Only a project owner can sync collaborators.')
    this.store.transaction(() => {
      const current = new Set(members.map((m) => m.id))
      for (const uid of this.memberIds(project)) {
        if (uid === actor.user.id || current.has(uid)) continue
        const access = this.store.get<Access>(acl(uid), project)
        if (!access?.github) continue
        if (access.manual) this.store.put(acl(uid), project, { manual: access.manual })
        else this.store.remove(acl(uid), project)
      }
      for (const { login, id: uid, role } of members) {
        if (!uid || uid === actor.user.id) continue
        this.remember({ login, id: uid })
        this.store.put(acl(uid), project, { ...this.store.get<Access>(acl(uid), project), github: role })
      }
    })
  }

  register(actor: Actor, hardware: Hardware) {
    const existing = this.peers.get(hardware.id)
    if (hardware.id !== actor.deviceId || (existing && existing.user !== actor.user.id))
      throw Error('Device identity conflict.')
    this.peers.set(hardware.id, {
      user: actor.user.id,
      seen: Date.now(),
      mail: existing?.mail ?? new Map(),
      device: { ...hardware, login: actor.user.login, online: true },
    })
  }
  disconnect(actor: Actor) {
    if (this.peers.get(actor.deviceId)?.user === actor.user.id) this.peers.delete(actor.deviceId)
    for (const [k, frame] of this.frames) if (frame.device === actor.deviceId) this.frames.delete(k)
  }
  expire() {
    const now = Date.now()
    for (const [key, p] of this.peers) {
      if (now - p.seen > 86_400_000) this.peers.delete(key)
      else for (const [id, mail] of p.mail) if (mail.expires < now) p.mail.delete(id)
    }
    for (const [key, f] of this.frames) if (f.expires < now) this.frames.delete(key)
  }

  role(uid: number, project: string): Role {
    const role = memberRole(this.store.get<Access>(acl(uid), project))
    if (!role || role === 'none')
      throw Error('No access to this project. Refresh GitHub or ask the owner for an invite.')
    return role
  }
  private memberIds(project: string) {
    return this.store.db
      .query<{ scope: string }, [string]>("SELECT scope FROM objects WHERE name=? AND scope LIKE 'access:%'")
      .all(project)
      .map((item) => Number(item.scope.slice(7)))
  }
  private members(project: string) {
    const result: Member[] = []
    for (const uid of this.memberIds(project)) {
      const role = memberRole(this.store.get<Access>(acl(uid), project))
      const login = this.store.get<string>('identities', String(uid))
      if (login && role && role !== 'none') result.push({ id: uid, login, role })
    }
    return result
  }
  private catalog(uid: number) {
    const result: Project[] = []
    for (const { name: key, value } of this.store.changes<Access>(acl(uid))) {
      const role = memberRole(value)
      if (!role || role === 'none') continue
      const project = this.store.get<Project>('projects', key)
      if (!project) continue
      const layout = this.store.get<Layout>(`layout:${uid}`, key)
      result.push({ ...project, role, repo: project.repo && { ...project.repo, role }, ...layout })
    }
    return result
  }
  private target(actor: Actor, device: string, requireOptIn = true) {
    const peer = this.peers.get(device)
    if (!peer || peer.user !== actor.user.id || !active(peer))
      throw Error('Device is offline. Choose an online device or reconnect it.')
    if (requireOptIn && device !== actor.deviceId && !peer.device.accepting)
      throw Error('Enable remote execution on that device first.')
    return peer
  }
  private history(project: string, head: string, until: string) {
    let here = head
    while (here !== until) {
      const m = this.store.get<Message>(scope(project), `message:${here}`)
      if (!m) throw Error('Choose a message in this conversation.')
      here = m.parent
    }
  }

  channel(actor: Actor): Channel {
    return { call: async (request) => this.execute(actor, request) }
  }

  execute(actor: Actor, req: Request, invitee?: Identity): Reply {
    const uid = actor.user.id
    if (req.op === 'list') return { catalog: this.catalog(uid) }
    const { project } = req
    const room = scope(project)
    const role = project ? this.role(uid, project) : undefined
    if (req.op === 'pulse') {
      this.register(actor, req.device)
      const me = this.peers.get(actor.deviceId)!
      for (const key of req.ack) me.mail.delete(key)
      const mail: Envelope[] = []
      for (const [key, item] of me.mail) {
        const access = memberRole(this.store.get<Access>(acl(uid), item.project))
        if (!access || access === 'none' || item.expires < Date.now()) me.mail.delete(key)
        else mail.push(item)
      }
      const devices = [...this.peers.values()]
        .filter((p) => p.user === uid)
        .map((p) => ({ ...p.device, online: active(p) }))
      const delta = project ? this.store.changes<Document>(room, req.after, pageSize) : []
      const last = req.watch ? this.frames.get(`${project}:${req.watch}`) : undefined
      const frame =
        last && last.expires > Date.now()
          ? last.seq !== req.frame
            ? last
            : undefined
          : req.watch && req.frame
            ? null
            : undefined
      return {
        update: {
          changes: delta,
          more: delta.length === pageSize,
          devices,
          mail,
          frame,
          catalog: req.catalog ? this.catalog(uid) : undefined,
        },
      }
    }
    if (!role) throw Error('Choose a project.')
    if (req.op === 'pull') return { changes: this.store.changes<Document>(room, req.after, pageSize) }
    if (req.op === 'layout') {
      this.store.put(`layout:${uid}`, project, arrange(this.store.get<Layout>(`layout:${uid}`, project), req))
      return { catalog: this.catalog(uid) }
    }
    if (req.op === 'members') return { members: this.members(project) }
    if (req.op === 'grant') {
      if (role !== 'owner' || !invitee || invitee.login.toLowerCase() !== req.login.toLowerCase() || invitee.id === uid)
        throw Error('Only an owner can change another member’s access.')
      this.remember(invitee)
      const access = this.store.get<Access>(acl(invitee.id), project) ?? {}
      if (access.github === 'owner') throw Error('GitHub repository administrators retain access.')
      if (req.role === 'github') delete access.manual
      else access.manual = req.role
      this.store.put(acl(invitee.id), project, access)
      return { members: this.members(project) }
    }
    if (role === 'viewer') throw Error('This project is read-only. Ask an owner for editor access.')
    if (req.op === 'mail') {
      const recipient = this.target(actor, req.to, requiresExecution(req.kind))
      if (recipient.mail.size >= 64) throw Error('Device inbox is full.')
      recipient.mail.set(req.id, {
        from: actor.deviceId,
        project,
        id: req.id,
        kind: req.kind,
        body: req.body,
        expires: Date.now() + 90_000,
      })
      return {}
    }
    if (req.op === 'frame') {
      const key = `${project}:${req.thread}`
      if (!this.store.get<Thread>(room, `thread:${req.thread}`)) throw Error('Conversation not found.')
      if (req.image)
        this.frames.set(key, {
          thread: req.thread,
          device: actor.deviceId,
          label: req.label,
          image: req.image,
          seq: ++this.sequence,
          expires: Date.now() + 30_000,
        })
      else if (this.frames.get(key)?.device === actor.deviceId) this.frames.delete(key)
      return {}
    }
    return this.store.transaction((): Reply => {
      const { documents, ...reply } = mutate(actor, req, {
        get: (name) => this.store.get(room, name),
        history: (head, until) => this.history(project, head, until),
        executor: (device) => this.target(actor, device).device.name,
        envHead: (file) => this.store.get<string>(`vault:${project}`, `head:${file}`) ?? '',
      })
      const changes: Edit[] = documents.map((value) => {
        const name = `${value.kind}:${value.id}`
        const rev = this.store.put(room, name, value)
        if (value.kind === 'env') this.store.put(`vault:${project}`, `head:${value.file}`, value.id)
        return { name, value, rev }
      })
      return { ...reply, changes }
    })
  }
}
