import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { hasGit, projectRoot, validate } from './git/files.ts'
import { profileKey } from './profile.ts'
import * as git from './git/index.ts'
import { Updates } from './git/updates.ts'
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
  private updates?: Updates
  private revision = 0
  private published = 0
  private closed = false
  constructor(
    private mesh: Mesh,
    private send: Broadcast,
    private offline = false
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
  plain(room: Room, thread = room.selected) {
    const path = room.path(thread)
    return !!path && !hasGit(path)
  }
  private register(root: string): Project {
    const project: Project = {
      id: `local-${profileKey(root)}`,
      name: basename(root),
      role: 'owner',
      local: true,
    }
    this.mesh.addLocal(project, root)
    return project
  }
  async createProject(name: string, parent?: string): Promise<Project> {
    const normalized = name.normalize('NFKC')
    if (!normalized.trim() || /[<>"|?*\/\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(normalized))
      throw Error('Enter a single folder name without control characters or reserved symbols.')
    if (Buffer.byteLength(name) > 255) throw Error('Choose a shorter project folder name.')
    if (/^(?:\.hg|\.svn|\.bzr|conin\$|conout\$)$/i.test(normalized)) throw Error('That folder name is reserved.')
    try {
      validate(name)
    } catch {
      throw Error('Choose a folder name without traversal, reserved names, trailing dots or spaces, or Git metadata.')
    }
    const projects = parent ?? join(homedir(), 'Projects')
    if (parent === undefined) await mkdir(projects, { recursive: true })
    const folder = join(await projectRoot(projects), name)
    // An exclusive mkdir also refuses an existing empty folder or dangling link.
    try {
      await mkdir(folder)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw Error(`“${name}” already exists here. Open the existing folder or choose a different name.`)
      throw error
    }
    return this.register(await projectRoot(folder))
  }
  // Only the chosen folder's own checkout can match a GitHub project.
  async add(path: string) {
    const root = await projectRoot(path)
    if (!basename(root)) throw Error('Choose a project folder, not a drive root.')
    if (!hasGit(root)) return this.register(root)
    const state = await git.state(root)
    if (relative(root, state.root)) throw Error('Choose the root folder of the Git checkout.')
    const remote = this.mesh.profile.settings.identity && state.remote?.toLowerCase()
    const shared = remote
      ? this.mesh.catalog.find((p) => !p.local && p.repo?.fullName.toLowerCase() === remote)
      : undefined
    if (!shared) return this.register(state.root)
    await this.attach(this.mesh.room(shared.id), state.root)
    return shared
  }
  async link(room: Room, path: string) {
    const root = await projectRoot(path)
    if (!hasGit(root)) throw Error('Choose the root folder of a Git checkout.')
    const info = await git.state(root)
    if (relative(root, info.root) || !room.project.repo || info.remote?.toLowerCase() !== room.project.repo.fullName.toLowerCase())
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
    return this.info(room, path)?.base || (hasGit(room.root) && (await git.current(room.root))) || fallback
  }
  private async view(room: Room, path: string) {
    const state = await git.state(path)
    const info = this.info(room, path)
    const base = await this.base(room, path, state.branch)
    const log = state.head ? await git.history(state.root, base) : { ahead: 0, behind: 0, commits: [], localTip: '' }
    return {
      ...state,
      remote: state.remote || '',
      own: path !== room.root,
      base,
      pr: (info?.branch === state.branch && info.pr) || '',
      ...log,
    }
  }
  private access(room: Room) {
    return { repo: room.project.repo?.fullName, token: this.token, offline: this.offline }
  }
  close() {
    this.closed = true
    this.updates?.close()
  }
  async refresh(room: Room, check: 'local' | 'auto' | 'fetch' = 'local'): Promise<void> {
    if (this.closed || room !== this.mesh.active) return
    const path = this.located(room)
    const project = room.project.id
    const revision = ++this.revision
    // A poll and an agent finishing can overlap. A newer *published* view
    // supersedes ours; a pending request does not satisfy this caller.
    const current = () => !this.closed && revision > this.published && room === this.mesh.active && path === room.path()
    const snapshot = path && hasGit(path) ? await this.view(room, path) : null
    if (!current()) return
    if (!snapshot) {
      this.updates?.close()
      this.updates = undefined
      this.published = revision
      this.send('git', { project, state: null })
      return
    }
    const { localTip, ...state } = snapshot
    if (this.updates?.cwd !== path || this.updates.branch !== state.branch || this.updates.base !== state.base) {
      this.updates?.close()
      this.updates = new Updates(path, state.branch, state.base)
    }
    const updates = this.updates
    const { checked, error: fetchError } = updates
    const comparison = await updates.incoming(state.head, state.own ? localTip : '')
    if (!current() || this.updates !== updates) return
    this.published = revision
    const task = state.head && check !== 'local' && updates.check(this.access(room), check === 'fetch')
    this.send('git', { project, state: {
      ...state, ...comparison, fetching: !!updates.pending, checked, fetchError,
    } satisfies GitView })
    if (!task) return
    // Publish local status immediately. A network round trip must not block
    // switching conversations or the next five-second working-copy refresh.
    const finish = task.then(() => {
      if (this.updates === updates && path === room.path()) return this.refresh(room)
    })
    if (check === 'fetch') return finish
    void finish.catch(error => {
      if (this.updates === updates && !this.closed && room === this.mesh.active)
        this.send('error', { message: (error as Error).message })
    })
  }
  async update(room: Room, expected: { cwd: string; thread: string; branch: string; head: string; source: string; tip: string; remote: boolean }) {
    const updates = this.updates
    const { cwd, thread, branch, head, source, tip, remote } = expected
    const selected = () => !this.closed && room === this.mesh.active && room.selected === thread &&
      room.path() === cwd && this.updates === updates && room.project.role !== 'viewer'
    const changed = 'The checkout or incoming commits changed. Review them again before updating.'
    if (!selected() || !updates || updates.cwd !== cwd || updates.branch !== branch || !hasGit(cwd)) throw Error(changed)
    if (remote) await updates.check(this.access(room), true)
    if (!selected()) throw Error(changed)
    const state = await this.view(room, cwd)
    if (state.head !== head || state.branch !== branch || state.base !== updates.base) throw Error(changed)
    const { incoming } = await updates.incoming(head, state.own ? state.localTip : '')
    const update = incoming.find(item => item.source === source && item.tip === tip && item.remote === remote)
    if (!selected() || !update) throw Error(updates.error || changed)
    if (room.thread && room.messages.get(room.thread.head)?.state === 'running')
      throw Error('Wait for this turn to finish before updating.')
    await git.mergeIncoming(cwd, branch, head, update, this.author)
    this.send('notice', { message: `Updated ${branch} from ${source}.` })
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
  async checkout(room: Room, thread = room.selected) {
    const cwd = await this.ensure(room, thread)
    if (!hasGit(cwd)) throw Error('This action needs Git. Initialize it in Source control or set up sync.')
    return cwd
  }
  async prepare(room: Room, thread: string) {
    const cwd = await this.ensure(room, thread)
    await this.env.sync(room, cwd)
    return cwd
  }
  // A turn that may edit files runs in the conversation's own worktree, made
  // on first use from the commit the project folder is on. A cross-project
  // send requires its own worktree even if its first turn is read-only.
  async acquire(room: Room, thread: string, requireTree = false) {
    if (thread && this.located(room, thread) === room.root && !this.plain(room, '')) {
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
    if (requireTree && !room.bound(thread))
      throw Error(`Initialize Git and make a first commit in ${room.project.name} to create a worktree.`)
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
    if (cwd === room.root || !this.info(room, cwd) || !hasGit(cwd)) return
    const made = await git.commitAll(cwd, subject(prompt), this.author)
    if (made) return `Committed ${made.id.slice(0, 7)} · ${made.files} file${made.files === 1 ? '' : 's'}`
  }
  async commit(room: Room, message: string) {
    if (!message.trim()) throw Error('Enter a commit message.')
    if (!(await git.commitAll(await this.checkout(room), message, this.author, false)))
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
    const cwd = await this.checkout(room)
    if (cwd === room.root) throw Error('This conversation works in the project folder: there is nothing to merge.')
    if (!hasGit(room.root)) throw Error('The project checkout is missing.')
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
    const cwd = await this.checkout(room)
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
        if (!hasGit(room.root)) throw Error('The project checkout is missing.')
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
    const cwd = await this.checkout(room, origin?.id || '')
    if (cwd !== room.root && !hasGit(room.root)) throw Error('The project checkout is missing.')
    // Resolve and validate the branch before publishing a conversation.
    const path = await git.createTree(cwd, branch, this.destination(room, branch), base)
    const thread = await room.create((title || branch).slice(0, 160), origin?.head, origin?.id, card)
    room.setPath(path, thread.id)
    this.remember(room, path, branch, await git.current(room.root))
    await this.env.sync(room, path)
    return thread
  }
  async restore(room: Room, thread: string, data: git.Snapshot) {
    const root = await this.checkout(room, '')
    const path = await git.restore(root, this.destination(room, 'handoff'), data, this.token)
    room.setPath(path, thread)
    await this.env.sync(room, path)
    return path
  }
}
