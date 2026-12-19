import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { profileKey } from './profile.ts'
import * as git from './git/index.ts'
import * as github from './github/index.ts'
import { id, type Project, type Thread } from './protocol.ts'
import type { Room } from './room.ts'
import type { Broadcast, Mesh } from './mesh.ts'
import { Environments } from './environments.ts'

export class Worktrees {
  readonly env: Environments
  private cloning = new Map<string, Promise<string>>()
  constructor(
    private mesh: Mesh,
    private send: Broadcast
  ) {
    this.env = new Environments(send, mesh.actor.user.login)
  }
  get token() {
    return this.mesh.profile.settings.credential
  }
  async add(path: string) {
    const state = await git.state(path)
    const project: Project = {
      id: `local-${profileKey(state.root)}`,
      name: basename(state.root),
      role: 'owner',
      local: true,
    }
    this.mesh.addLocal(project, state.root)
    return project.id
  }
  async link(room: Room, path: string) {
    const info = await git.state(path)
    if (!room.project.repo || info.remote?.toLowerCase() !== room.project.repo.fullName.toLowerCase())
      throw Error('Choose a checkout of this GitHub repository.')
    room.setPath(info.root, '')
    await this.env.sync(room, info.root)
    await this.refresh(room)
  }
  async refresh(room: Room) {
    const path = room.path()
    const state = path ? await git.state(path) : undefined
    if (room === this.mesh.active && path === room.path()) this.send('git', { project: room.project.id, state })
    return state
  }
  private async clone(room: Room) {
    if (!room.project.repo) throw Error('Choose an existing Git project first.')
    const repo = room.project.repo.fullName
    this.send('notice', { message: `Checking out ${repo}…` })
    const destination = join(
      this.mesh.profile.directory,
      'repos',
      String(this.mesh.actor.user.id),
      room.project.id,
      basename(repo)
    )
    const path = await git.checkout(repo, destination, this.token)
    room.setPath(path, '')
    if (room === this.mesh.active) await this.refresh(room)
    return path
  }
  async ensure(room: Room, thread = room.selected) {
    const path = room.path(thread)
    if (path) {
      if (!existsSync(path))
        throw Error('The selected worktree is missing. Select an existing checkout in Source control.')
      return path
    }
    const key = room.project.id
    const active = this.cloning.get(key)
    if (active) return active
    const task = this.clone(room).finally(() => this.cloning.delete(key))
    this.cloning.set(key, task)
    return task
  }
  async prepare(room: Room, thread: string) {
    const cwd = await this.ensure(room, thread)
    await this.env.sync(room, cwd)
    return cwd
  }
  async browse(room: Room, path: string, open: boolean) {
    const cwd = room.path()
    const repo = room.project.repo
    if (!cwd && (!this.token || !repo)) throw Error('Sign in to GitHub to browse without a checkout.')
    if (open) {
      const content = cwd
        ? await git.readFile(cwd, path)
        : await github.file(this.token!, repo!.fullName, path, repo!.defaultBranch)
      if (this.mesh.active === room) this.send('file', { project: room.project.id, content })
    } else {
      const entries = cwd
        ? await git.listFiles(cwd, path)
        : await github.files(this.token!, repo!.fullName, path, repo!.defaultBranch)
      if (this.mesh.active === room) this.send('files', { project: room.project.id, path, entries })
    }
  }
  private destination(room: Room, name: string) {
    return join(
      this.mesh.profile.directory,
      'trees',
      room.project.id,
      `${name.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 44)}-${id().slice(0, 8)}`
    )
  }
  async create(
    room: Room,
    branch: string,
    options: { base?: string; origin?: Thread; card?: string; title?: string } = {}
  ) {
    const { origin, base, card, title } = options
    const cwd = await this.ensure(room, origin?.id || '')
    // Resolve and validate the branch before publishing a conversation.
    const path = await git.createTree(cwd, branch, this.destination(room, branch), base)
    const thread = await room.create((title || branch).slice(0, 160), origin?.head, origin?.id, card)
    room.setPath(path, thread.id)
    await this.env.sync(room, path)
    return thread
  }
  async switch(room: Room, path: string) {
    const state = await git.state(room.root)
    if (!state.trees.some((t) => t.path === path)) throw Error('Select a linked worktree.')
    room.setPath(path)
    await this.env.sync(room, path)
  }
  async remove(room: Room, path: string) {
    if (room.root === path || room.path() === path)
      throw Error('Select a different checkout before removing this worktree.')
    await git.removeTree(room.root, path)
    for (const thread of room.threads.keys()) if (room.path(thread) === path) room.setPath(room.root, thread)
  }
  async restore(room: Room, thread: string, data: git.Snapshot) {
    await this.ensure(room, '')
    const path = await git.restore(room.root, this.destination(room, 'handoff'), data, this.token)
    room.setPath(path, thread)
    await this.env.sync(room, path)
    return path
  }
}
