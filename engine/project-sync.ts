import { github as githubName, origin } from './git/process.ts'
import * as github from './github/index.ts'
import { checked } from './look.ts'
import type { Mesh } from './mesh.ts'
import { id, repoId, type Project } from './protocol.ts'
import { planPublish, publish, revalidatePublish, type PendingPublish, type PublishPlan } from './publish.ts'
import type { Room } from './room.ts'
import type { Repo } from './types.ts'

type Review = {
  key: string
  room: Room
  root: string
  pending?: PendingPublish
} & ({ remote: string; repo: Repo } | { plan: PublishPlan })

// A folder's private history stays in its original ledger. Only the explicit
// mapping below joins its sidebar row to a GitHub project, for this account
// on this hub. A different login or a missing grant never inherits that link.
export class ProjectSync {
  private readonly scope: string
  private readonly links = new Map<string, string>()
  private reviewed?: Review
  private source?: Project[]
  private rows: Project[] = []
  constructor(private mesh: Mesh) {
    this.scope = `linked:${mesh.namespace}`
    for (const { name, value } of mesh.profile.store.changes<string>(this.scope)) this.links.set(name, value)
  }

  catalog() {
    const { catalog } = this.mesh
    if (!this.links.size) return catalog
    if (this.source === catalog) return this.rows
    const local = new Set(catalog.filter((p) => p.local).map((p) => p.id))
    const pairs = new Map<string, string>()
    for (const p of catalog) {
      const folder = this.links.get(p.id)
      if (folder && local.has(folder) && p.hidden === false) {
        pairs.set(p.id, folder)
        pairs.set(folder, p.id)
      }
    }
    this.source = catalog
    this.rows = catalog.map((p) => (pairs.has(p.id) ? { ...p, linked: pairs.get(p.id) } : p))
    return this.rows
  }

  private account() {
    const { identity, credential } = this.mesh.profile.settings
    if (!identity || !credential) throw Error('Connect GitHub before setting up sync.')
    if (this.mesh.online && !this.mesh.connected) throw Error('Reconnect to your hub before setting up sync.')
    return { identity, credential }
  }

  async review(room: Room, plain: boolean) {
    this.reviewed = undefined
    const { credential, identity } = this.account()
    const root = room.root
    if (!room.project.local || !root) throw Error('Select a local folder first.')
    if (room.path() !== root) throw Error('Open the project folder in a new conversation to set up sync.')
    const pending = room.store.get<PendingPublish>(room.local, 'pendingPublish')
    const key = id()
    const remote = plain ? '' : await origin(root)
    if (remote) {
      // A folder may have been opened before sign-in. Never replace its remote
      // or push anything to it as part of attaching the existing checkout.
      const name = githubName(remote)
      if (!name) throw Error('This folder has a non-GitHub origin. Torque will not replace it.')
      const repo = pending
        ? await revalidatePublish(identity, credential, pending)
        : await github.repository(credential, name)
      if (repo.fullName.toLowerCase() !== name.toLowerCase() || repo.role === 'viewer')
        throw Error('An account with write access to this origin is required.')
      this.reviewed = { key, room, root, pending, remote, repo }
      return { key, root, existing: repo.fullName, private: repo.private }
    }
    const plan = await planPublish(root)
    this.reviewed = { key, room, root, pending, plan }
    const { branch, head, files, excluded } = plan
    return { key, root, branch, head, files, excluded, retry: pending?.fullName }
  }

  async connect(room: Room, key: string, name: string) {
    const review = this.reviewed
    this.reviewed = undefined
    if (!review || key !== review.key || room !== review.room || room.root !== review.root || room.path() !== room.root)
      throw Error('The project has changed. Review it again before syncing.')
    const { credential, identity } = this.account()
    let repo: Repo
    if ('repo' in review) {
      if ((await origin(room.root)) !== review.remote) throw Error('The origin changed. Review the project again.')
      repo = review.repo
    } else {
      repo = await publish(room.root, name, identity, credential, review.plan, {
        pending: review.pending,
        remember: (pending) => {
          room.store.put(room.local, 'pendingPublish', pending)
        },
      })
    }
    // Use normal GitHub enrollment, never synthesize access from a local URL.
    // Keep the pending immutable repository ID until enrollment also succeeds.
    const mesh = this.mesh
    await mesh.refresh(mesh.online ? undefined : await github.repos(credential))
    const project = repoId(repo)
    const target = mesh.catalog.find((p) => p.id === project)
    if (!target || target.role === 'viewer' || target.repo?.fullName.toLowerCase() !== repo.fullName.toLowerCase()
      || target.repo.private !== repo.private)
      throw Error(`GitHub has ${repo.fullName}, but it is not in your writable projects yet. Refresh and retry sync.`)
    const shared = mesh.room(project)
    if (shared.root && shared.root !== room.root)
      throw Error('This repository already has a different checkout in Torque. Its folder was not changed.')
    const { group, icon, color } = room.project
    if (target.hidden !== false) await mesh.layout(project, group || '', false, checked({ icon, color }))
    shared.setPath(room.root, '')
    room.store.transaction(() => {
      room.store.put(this.scope, project, room.project.id)
      room.store.remove(room.local, 'pendingPublish')
    })
    this.links.set(project, room.project.id)
    this.source = undefined
    return project
  }
}
