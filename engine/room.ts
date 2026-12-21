import {
  ancestry,
  id,
  type Channel,
  type Document,
  type Edit,
  type Message,
  type Project,
  type QuickAction,
  type Request,
  type Thread,
  type Version,
} from './protocol.ts'
import type { Store } from './storage.ts'

// Messages (including attachments) dwarf the thread index. Load only the
// ancestry actually visited, and let newer incoming edits replace those reads.
class Messages extends Map<string, Message> {
  constructor(private read: (id: string) => Message | undefined) {
    super()
  }
  override get(id: string) {
    let message = super.get(id)
    if (!message && id) {
      message = this.read(id)
      if (message) this.set(id, message)
    }
    return message
  }
}

export class Room {
  threads = new Map<string, Thread>()
  messages: Map<string, Message>
  private commands?: Map<string, QuickAction>
  private vault?: Map<string, Version>
  private revisions = new Map<string, number>()
  pulling?: Promise<void>
  private readonly scope: string
  after: number
  // A partial first download is resumable, but must not replace the saved
  // selection with a fallback from an incomplete list.
  ready: boolean
  selected: string
  root: string
  constructor(
    public project: Project,
    readonly channel: Channel,
    readonly store: Store,
    readonly local: string,
    readonly changed: (room: Room, changes: Edit[]) => void,
    private ledger: Store | undefined,
    private current: () => boolean
  ) {
    this.selected = store.get<string>(local, 'selected') || ''
    this.root = store.get<string>(local, 'root') || ''
    // The local ledger already is a durable snapshot. Only a hub needs a
    // mirror, scoped just like the selection (account, hub and project).
    this.scope = ledger ? `project:${project.id}` : `mirror:${local}`
    if (ledger) {
      this.after = ledger.latest(this.scope)
      this.ready = true
    } else {
      const cursor = store.get<{ after: number; ready: boolean }>(this.scope, 'cursor')
      this.after = cursor?.after ?? 0
      this.ready = cursor?.ready ?? false
    }
    this.load('thread')
    this.messages = new Messages((id) => {
      const name = `message:${id}`
      if (ledger) return ledger.get<Message>(this.scope, name)
      const edit = store.get<Edit>(this.scope, name)
      if (edit?.value.kind === 'message') {
        this.revisions.set(name, edit.rev)
        return edit.value
      }
    })
  }
  private load(kind: 'thread' | 'action' | 'env') {
    if (this.ledger) {
      for (const edit of this.ledger.documents<Document>(this.scope, kind)) this.apply(edit)
    } else {
      for (const { value } of this.store.documents<Edit>(this.scope, kind)) this.apply(value)
    }
  }
  get actions() {
    if (!this.commands) {
      this.commands = new Map<string, QuickAction>()
      this.load('action')
    }
    return this.commands
  }
  get versions() {
    if (!this.vault) {
      this.vault = new Map<string, Version>()
      this.load('env')
    }
    return this.vault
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
  private apply({ name, rev, value }: Edit) {
    this.revisions.set(name, rev)
    switch (value.kind) {
      case 'thread':
        this.threads.set(value.id, value)
        break
      case 'message':
        this.messages.set(value.id, value)
        break
      case 'action':
        this.commands?.set(value.id, value)
        break
      case 'env':
        // Until first use the store already contains the latest version.
        this.vault?.set(value.id, value)
        break
    }
  }
  ingest(changes: Edit[], ordered: boolean, complete = false) {
    if (!this.current()) return
    const fresh: Edit[] = []
    let after = this.after
    for (const change of changes) {
      const { rev, name } = change
      // Immediate replies can overtake incremental reads. Only advance the
      // shared cursor on an ordered page; never skip another author's writes.
      if (ordered) after = Math.max(rev, after)
      if (rev <= this.after) continue
      // A reply ahead of the cursor may still be on disk, not yet visited.
      const seen = this.revisions.get(name) ?? (!this.ledger && this.store.get<Edit>(this.scope, name)?.rev)
      if (rev > (seen || 0)) fresh.push(change)
    }
    const ready = this.ready || complete
    const advanced = after !== this.after || ready !== this.ready
    if (!this.ledger && (fresh.length || advanced)) {
      // Never persist a cursor past an edit missing from the encrypted mirror.
      this.store.transaction(() => {
        for (const edit of fresh) this.store.put(this.scope, edit.name, edit)
        if (advanced) this.store.put(this.scope, 'cursor', { after, ready })
      })
    }
    this.after = after
    this.ready = ready
    for (const edit of fresh) this.apply(edit)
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
        if (!this.current()) return
        const complete = !(more ?? changes.length === 100)
        this.ingest(changes, true, complete)
        if (complete) return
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
