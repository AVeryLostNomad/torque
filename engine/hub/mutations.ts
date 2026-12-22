import { id, type Actor, type Document, type Message, type Request, type Thread, type Version } from '../protocol.ts'

export type Mutation = Extract<
  Request,
  { op: 'thread' | 'title' | 'rewind' | 'clearHistory' | 'restoreHistory' | 'discard' | 'begin' | 'abort' | 'output' | 'action' | 'env' }
>
export type Snapshot = {
  get<T extends Document>(name: string): T | undefined
  history(head: string, until: string): void
  executor(id: string): string
  envHead(file: string): string
}

// All lookups and the resulting writes belong to one project transaction. The
// caller supplies the locked snapshot and assigns database revision numbers.
export function mutate(
  actor: Actor,
  req: Mutation,
  snapshot: Snapshot
): {
  documents: Document[]
  thread?: Thread
  message?: Message
} {
  const load = (key: string, expected?: string) => {
    const t = snapshot.get<Thread>(`thread:${key}`)
    // A discarded conversation stays in the log as a tombstone: nothing may
    // continue, fork, rewind or discard it again.
    if (!t || t.deleted) throw Error('Conversation not found.')
    if (expected !== undefined && t.head !== expected)
      throw Error('Another device changed this conversation. Review it and try again.')
    return t
  }
  const ready = (head: string) => {
    const last = head ? snapshot.get<Message>(`message:${head}`) : undefined
    if (head && !last) throw Error('Choose a message in this conversation.')
    if (last?.state === 'running') throw Error('A turn is still in progress.')
    return last
  }
  switch (req.op) {
    case 'thread': {
      if (snapshot.get(`thread:${req.id}`)) throw Error('Conversation already exists.')
      const origin = req.origin && load(req.origin)
      if (req.head) {
        if (!origin) throw Error('Missing branch source.')
        snapshot.history(origin.head, req.head)
        ready(req.head)
      }
      const thread: Thread = {
        kind: 'thread',
        id: req.id,
        head: req.head,
        title: req.title.trim() || 'New conversation',
        at: Date.now(),
        origin: req.origin,
        card: req.card,
      }
      return { documents: [thread], thread }
    }
    case 'title': {
      const before = load(req.thread)
      const title = req.title.trim()
      if (!title || title === before.title) return { documents: [], thread: before }
      // Its place in the list is unchanged: a name is not activity.
      const thread = { ...before, title }
      return { documents: [thread], thread }
    }
    case 'rewind': {
      const before = load(req.thread, req.expected)
      ready(before.head)
      snapshot.history(before.head, req.head)
      if (before.head === req.head) return { documents: [], thread: before }
      const archive = { ...before, backups: undefined, id: id(), title: `Before rewind · ${before.title}`, origin: before.id }
      const thread = { ...before, head: req.head, at: Date.now() }
      return { documents: [archive, thread], thread }
    }
    case 'clearHistory':
    case 'restoreHistory': {
      const before = load(req.thread, req.expected)
      const last = ready(before.head)
      const head = req.op === 'restoreHistory' ? req.head : ''
      const backups = before.backups ?? []
      // Only the server adds completed heads to this thread's index. Never
      // accept an arbitrary message ID, even from another chat in the project.
      if (head && !backups.some((entry) => entry.head === head)) throw Error('Backup not found in this conversation.')
      if (head === before.head) return { documents: [], thread: before }
      const at = Date.now()
      const thread = { ...before, head, at }
      if (last) {
        thread.checkout ??= { id: last.id, userId: last.userId, device: last.checkoutDevice ?? last.device }
        if (!backups.some((entry) => entry.head === last.id)) {
          const excerpt = last.parts.findLast((p) => p.kind === 'text' && p.text)?.text || ''
          const preview = excerpt.slice(0, 160).replace(/[\ud800-\udbff]$/, '').replace(/\s+/g, ' ').trim()
          thread.backups = [{ head: last.id, at, preview, beforeRestore: !!head }, ...backups]
        }
      }
      return { documents: [thread], thread }
    }
    case 'discard': {
      const t = load(req.thread, req.expected)
      if (t.head && snapshot.get<Message>(`message:${t.head}`)?.state === 'running')
        throw Error('Stop the running turn first.')
      const thread = { ...t, deleted: true, at: Date.now() }
      return { documents: [thread], thread }
    }
    case 'begin': {
      const t = load(req.thread, req.expected)
      const previous = ready(t.head)
      // Do not change ownership of the checkout until the new executor actually acquired it.
      const holder = t.checkout ?? previous
      const checkoutDevice = holder?.userId === actor.user.id
        ? t.checkout?.device ?? previous?.checkoutDevice ?? holder.device
        : actor.deviceId
      const executor = snapshot.executor(req.device)
      const user: Message = {
        kind: 'message',
        id: id(),
        parent: t.head,
        role: 'user',
        author: actor.user.login,
        userId: actor.user.id,
        device: req.device,
        deviceName: executor,
        // An earlier client names no sender: it is known when it runs its own turn.
        sender: actor.deviceId,
        senderName: req.senderName || (req.device === actor.deviceId ? executor : ''),
        checkoutDevice,
        at: Date.now(),
        provider: req.provider,
        model: req.model,
        effort: req.effort ?? '',
        ...(req.fast && { fast: true }),
        state: 'done',
        parts: [
          { kind: 'text', text: req.prompt },
          ...req.images.map((image) => ({ kind: 'image' as const, text: '', image })),
        ],
      }
      const message: Message = { ...user, id: id(), parent: user.id, role: 'assistant', state: 'running', parts: [] }
      const thread = {
        ...t,
        checkout: undefined,
        head: message.id,
        at: user.at,
        title:
          !t.head && t.title === 'New conversation'
            ? req.prompt.trim().split('\n')[0].slice(0, 84) || 'Image'
            : t.title,
      }
      return { documents: [user, message, thread], thread, message }
    }
    case 'abort':
    case 'output': {
      const message = snapshot.get<Message>(`message:${req.id}`)
      if (
        !message ||
        message.role !== 'assistant' ||
        message.userId !== actor.user.id ||
        (req.op === 'output' && message.device !== actor.deviceId)
      )
        throw Error('Only the assigned executor can update this message.')
      if (message.state !== 'running') throw Error('This turn has already finished.')
      if (req.op === 'abort') {
        message.state = 'cancelled'
        message.parts.push({ kind: 'status', text: req.reason })
      } else {
        if (req.acquired) message.checkoutDevice = actor.deviceId
        if (req.tree) message.tree = req.tree
        message.state = req.state
        message.parts = req.parts
      }
      return { documents: [message], message }
    }
    case 'action':
      return {
        documents: [
          {
            kind: 'action',
            id: req.id,
            title: req.title.trim(),
            source: req.source,
            deleted: req.deleted,
            author: actor.user.login,
          },
        ],
      }
    case 'env': {
      const previous = snapshot.envHead(req.file)
      if (previous !== req.previous)
        throw Error('The environment changed elsewhere. Review the latest version before publishing.')
      const v: Version = {
        kind: 'env',
        file: req.file,
        id: id(),
        previous,
        author: actor.user.login,
        at: Date.now(),
        content: req.content,
        changed: req.changed,
        privateKeys: req.privateKeys,
      }
      return { documents: [v] }
    }
  }
}
