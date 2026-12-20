import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { profileKey } from './profile.ts'
import * as git from './git/index.ts'
import * as github from './github/index.ts'
import { id, type Project, type Thread } from './protocol.ts'
import type { GitView } from './types.ts'
import type { Room } from './room.ts'
import type { Broadcast, Mesh } from './mesh.ts'
import { Environments } from './environments.ts'
import { seedEnv } from './vault/index.ts'
import { guarded } from './openfiles.ts'

// What Torque knows about a worktree it gave a branch: where a merge or pull
// request goes, and the pull request already opened from it.
type Branch = { branch: string; base: string; pr?: string }
const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '') || 'conversation'
const subject = (text: string) => [...text.trim().split(/\r?\n/, 1)[0]].slice(0, 72).join('') || 'Update from Torque'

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
  // Only used when Git has no identity of its own on this machine.
  private get author(): git.Author {
    const { id: uid, login } = this.mesh.actor.user
    return { name: login, email: uid ? `${uid}+${login}@users.noreply.github.com` : `${login}@localhost` }
  }
  private info(room: Room, path: string) {
    return room.store.get<Branch>(room.local, `branch:${path}`)
  }
  private unbind(room: Room, path: string) {
    for (const { name, value } of room.store.changes<unknown>(room.local))
      if (name.startsWith('tree:') && value === path) room.store.remove(room.local, name)
    room.store.remove(room.local, `branch:${path}`)
  }
  // A worktree removed outside Torque must not strand its conversation: the
  // branch keeps its commits and work continues from the project folder.
  located(room: Room, thread = room.selected) {
    const path = room.bound(thread)
    if (!path || existsSync(path)) return path || room.root
    const kept = this.info(room, path)?.branch
    this.unbind(room, path)
    const commits = kept ? `; its commits remain on ${kept}` : ''
    this.send('notice', {
      message: `This conversation's worktree was removed${commits}. Continuing in the project folder.`,
    })
    return room.root
  }
  // Open a local folder: as the main checkout of the GitHub project it was
  // cloned from when this account can see it, else as a local project.
  async add(path: string) {
    const state = await git.state(path)
    const remote = this.mesh.profile.settings.identity && state.remote?.toLowerCase()
    const shared = remote
      ? this.mesh.catalog.find((p) => !p.local && p.repo?.fullName.toLowerCase() === remote)
      : undefined
    if (shared) {
      await this.attach(this.mesh.room(shared.id), state.root)
      return shared
    }
    const project: Project = {
      id: `local-${profileKey(state.root)}`,
      name: basename(state.root),
      role: 'owner',
      local: true,
    }
    this.mesh.addLocal(project, state.root)
    return project
  }
  async link(room: Room, path: string) {
    const info = await git.state(path)
    if (!room.project.repo || info.remote?.toLowerCase() !== room.project.repo.fullName.toLowerCase())
      throw Error('Choose a checkout of this GitHub repository.')
    await this.attach(room, info.root)
  }
  private async attach(room: Room, root: string) {
    room.setPath(root, '')
    await this.env.sync(room, root)
    await this.refresh(room)
  }
  // The branch a merge or pull request of this checkout targets, '' when unknown.
  private async base(room: Room, path: string, branch: string) {
    const fallback = room.project.repo?.defaultBranch || ''
    if (path === room.root) return branch === fallback ? '' : fallback
    return this.info(room, path)?.base || (room.root && (await git.current(room.root))) || fallback
  }
  private async view(room: Room, path: string): Promise<GitView> {
    const state = await git.state(path)
    const info = this.info(room, path)
    const base = await this.base(room, path, state.branch)
    const log = state.head ? await git.history(state.root, base) : { ahead: 0, behind: 0, commits: [] }
    return {
      ...state,
      remote: state.remote || '',
      own: path !== room.root,
      base,
      pr: (info?.branch === state.branch && info.pr) || '',
      ...log,
    }
  }
  async refresh(room: Room) {
    const path = this.located(room)
    const state = path ? await this.view(room, path) : null
    if (room === this.mesh.active && path === room.path()) this.send('git', { project: room.project.id, state })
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
    const path = this.located(room, thread)
    if (path) {
      if (!existsSync(path)) throw Error('The project folder is missing. Open it again to continue.')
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
  // A turn that may edit files runs in the conversation's own worktree, made
  // on first use from the commit the project folder is on. Reading, planning
  // and browsing stay in the project folder and never reach this.
  async acquire(room: Room, thread: string) {
    if (thread && this.located(room, thread) === room.root) {
      const main = await git.state(await this.ensure(room, ''))
      // A repository without commits has nothing to branch from.
      if (main.head) {
        const name = slug(room.threads.get(thread)?.title || '')
        const branch = `torque/${name}-${id().slice(0, 6)}`
        const path = await git.createTree(main.root, branch, this.destination(room, name))
        await seedEnv(main.root, path).catch(() => [])
        room.setPath(path, thread)
        this.remember(room, path, branch, main.branch === 'HEAD' ? '' : main.branch)
      }
    }
    return this.prepare(room, thread)
  }
  private remember(room: Room, path: string, branch: string, base: string, pr?: string) {
    const known = this.info(room, path)
    room.store.put(room.local, `branch:${path}`, {
      branch,
      base: base || known?.base || room.project.repo?.defaultBranch || '',
      pr: pr || (known?.branch === branch ? known.pr : undefined),
    } satisfies Branch)
  }
  // Every finished turn in a worktree Torque gave a branch becomes one commit.
  // Handoff worktrees keep their separate index and working layers instead.
  async commitTurn(room: Room, cwd: string, prompt: string) {
    if (cwd === room.root || !this.info(room, cwd)) return
    const made = await git.commitAll(cwd, subject(prompt), this.author)
    if (made) return `Committed ${made.id.slice(0, 7)} · ${made.files} file${made.files === 1 ? '' : 's'}`
  }
  async commit(room: Room, message: string) {
    if (!message.trim()) throw Error('Enter a commit message.')
    if (!(await git.commitAll(await this.ensure(room), message, this.author, false)))
      throw Error('There is nothing to commit.')
  }
  // A restored handoff worktree is detached until its work is published.
  private async branch(room: Room, cwd: string) {
    const existing = await git.current(cwd)
    if (existing) return existing
    const branch = `torque/${slug(room.thread?.title || '')}-${id().slice(0, 6)}`
    await git.attachBranch(cwd, branch)
    this.remember(room, cwd, branch, await this.base(room, cwd, branch))
    return branch
  }
  async merge(room: Room) {
    const cwd = await this.ensure(room)
    if (cwd === room.root) throw Error('This conversation works in the project folder: there is nothing to merge.')
    await git.commitAll(cwd, subject(room.thread?.title || ''), this.author)
    const branch = await this.branch(room, cwd)
    const base = await this.base(room, cwd, branch)
    // Merging never switches the branch a user has open in the project folder.
    if (!base || (await git.current(room.root)) !== base)
      throw Error(`Check out ${base || 'the target branch'} in the project folder before merging.`)
    await git.merge(room.root, branch, this.author)
    this.send('notice', { message: `Merged ${branch} into ${base}.` })
  }
  async pullRequest(room: Room, title: string) {
    const token = this.token
    if (!token) throw Error('Sign in to GitHub to open a pull request.')
    const cwd = await this.ensure(room)
    const state = await git.state(cwd)
    if (!state.remote) throw Error('A pull request needs a GitHub origin.')
    const own = cwd !== room.root
    const base = await this.base(room, cwd, state.branch)
    if (!base || (!own && state.branch === 'HEAD'))
      throw Error('Open pull requests from a conversation with its own worktree or from a feature branch.')
    const name = title.trim().slice(0, 256) || subject(room.thread?.title || '')
    await git.commitAll(cwd, name, this.author)
    const branch = own ? await this.branch(room, cwd) : state.branch
    if (branch === base) throw Error(`${branch} is the branch this pull request would target.`)
    await git.push(cwd, token)
    const url = await github.pullRequest(token, state.remote, branch, base, name)
    this.remember(room, cwd, branch, base, url)
    this.send('browse', { url })
  }
  // After a conversation was discarded: remove its worktree unless another
  // conversation shares it or Git refuses. The branch is always kept.
  async release(room: Room, thread: string) {
    const path = room.bound(thread)
    if (!path || [...room.threads.values()].some((t) => !t.deleted && room.bound(t.id) === path)) return
    if (existsSync(path)) {
      try {
        await git.removeTree(room.root, path)
      } catch {
        this.send('notice', { message: `Kept the conversation's worktree, which has uncommitted changes: ${path}` })
        return
      }
    }
    this.unbind(room, path)
  }
  async browse(room: Room, path: string, open: boolean, query = '', id = '') {
    const cwd = this.located(room)
    const project = room.project.id
    const hosted = () => {
      const repo = room.project.repo
      if (!this.token || !repo) throw Error('Sign in to GitHub to browse without a checkout.')
      return [this.token, repo.fullName, path, repo.defaultBranch] as const
    }
    if (open) {
      try {
        const content = cwd ? await git.readFile(cwd, path) : await github.file(...hosted())
        if (content.text && guarded(path, content.text)) content.guarded = true
        if (this.mesh.active === room) this.send('file', { project, id, cwd, content })
      } catch (error) {
        if (this.mesh.active === room)
          this.send('file', { project, id, cwd, content: { path, error: (error as Error).message } })
      }
      return
    }
    // Search needs the local index: without a checkout there is nothing to match.
    const entries = query
      ? cwd
        ? await git.searchFiles(cwd, query)
        : []
      : cwd
        ? await git.listFiles(cwd, path)
        : await github.files(...hosted())
    if (this.mesh.active === room) this.send('files', { project, path, query, entries })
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
    this.remember(room, path, branch, await git.current(room.root))
    await this.env.sync(room, path)
    return thread
  }
  async restore(room: Room, thread: string, data: git.Snapshot) {
    await this.ensure(room, '')
    const path = await git.restore(room.root, this.destination(room, 'handoff'), data, this.token)
    room.setPath(path, thread)
    await this.env.sync(room, path)
    return path
  }
}
