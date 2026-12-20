import {
  ancestry,
  id,
  type Channel,
  type Edit,
  type Message,
  type Project,
  type QuickAction,
  type Request,
  type Thread,
  type Version,
} from './protocol.ts'
import type { Store } from './storage.ts'

export class Room {
  threads = new Map<string, Thread>()
  messages = new Map<string, Message>()
  actions = new Map<string, QuickAction>()
  versions = new Map<string, Version>()
  private revisions = new Map<string, number>()
  private pulling?: Promise<void>
  after = 0
  selected: string
  root: string
  constructor(
    public project: Project,
    readonly channel: Channel,
    readonly store: Store,
    readonly local: string,
    readonly changed: (room: Room, changes: Edit[]) => void
  ) {
    this.selected = store.get<string>(local, 'selected') || ''
    this.root = store.get<string>(local, 'root') || ''
  }
  get thread() {
    const thread = this.threads.get(this.selected)
    return thread?.deleted ? undefined : thread
  }
  get sorted() {
    return [...this.threads.values()].filter((t) => !t.deleted).sort((a, b) => b.at - a.at)
  }
  get conversation() {
    return ancestry(this.messages, this.thread?.head || '')
  }
  path(thread = this.selected) {
    return this.bound(thread) || this.root
  }
  // The worktree bound to this conversation, '' while it still shares the
  // project's main checkout. Forks created on another machine have no local
  // binding yet: their source can be a restored worktree.
  bound(thread = this.selected) {
    for (let key = thread; key; key = this.threads.get(key)?.origin || '') {
      const path = this.store.get<string>(this.local, `tree:${key}`)
      if (path) return path === this.root ? '' : path
    }
    return ''
  }
  setPath(path: string, thread = this.selected) {
    if (thread) this.store.put(this.local, `tree:${thread}`, path)
    else {
      this.root = path
      this.store.put(this.local, 'root', path)
    }
  }
  select(thread: string) {
    const target = this.threads.get(thread)
    if (thread && (!target || target.deleted)) throw Error('Conversation no longer available.')
    this.selected = thread
    this.store.put(this.local, 'selected', thread)
  }
  ingest(changes: Edit[], ordered: boolean) {
    const fresh: Edit[] = []
    for (const change of changes) {
      const { rev, value, name } = change
      // Immediate replies can overtake incremental reads. Only advance the
      // shared cursor on an ordered page; never skip another author's writes.
      if (ordered) this.after = Math.max(rev, this.after)
      if (rev <= (this.revisions.get(name) || 0)) continue
      this.revisions.set(name, rev)
      switch (value.kind) {
        case 'thread':
          this.threads.set(value.id, value)
          break
        case 'message':
          this.messages.set(value.id, value)
          break
        case 'action':
          this.actions.set(value.id, value)
          break
        case 'env':
          this.versions.set(value.id, value)
          break
      }
      fresh.push(change)
    }
    if (fresh.length) this.changed(this, fresh)
  }
  pull() {
    return (this.pulling ??= (async () => {
      for (;;) {
        const { changes = [], more } = await this.channel.call({
          op: 'pull',
          project: this.project.id,
          after: this.after,
        })
        this.ingest(changes, true)
        if (!(more ?? changes.length === 100)) return
      }
    })().finally(() => {
      this.pulling = undefined
    }))
  }
  async write(req: Request) {
    const reply = await this.channel.call(req)
    if (reply.changes) this.ingest(reply.changes, false)
    return reply
  }
  async create(title = 'New conversation', head = '', origin?: string, card?: string) {
    const { thread } = await this.write({ op: 'thread', project: this.project.id, id: id(), title, head, origin, card })
    if (!thread) throw Error('Conversation was not saved.')
    const inherited = origin && this.bound(origin)
    if (inherited) this.setPath(inherited, thread.id)
    return thread
  }
  history(file: string) {
    return [...this.versions.values()]
      .filter((v) => v.file === file)
      .sort(
        (a, b) => b.at - a.at || (this.revisions.get(`env:${b.id}`) || 0) - (this.revisions.get(`env:${a.id}`) || 0)
      )
  }
}
