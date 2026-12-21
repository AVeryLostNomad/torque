type Origin = { sender: string; senderName: string }

class Guidance {
  private size = 0
  private count = 0
  protected closed = false

  protected note(message: string) {
    if (this.closed) throw Error('Turn has finished. Send a new message instead.')
    const note = message.trim()
    if (!note) throw Error('Enter guidance for this turn.')
    if (this.count >= 8 || this.size + note.length > 8192)
      throw Error('Guidance limit reached (8 updates, 8192 characters total). Start a new turn.')
    this.size += note.length
    this.count++
    return note
  }

  close() {
    this.closed = true
  }
}

// Interrupt only generation: already-approved I/O must finish or be stopped
// explicitly. New instructions take effect before another tool is dispatched.
export class Steering extends Guidance {
  private pending: string[] = []
  private wake = new AbortController()
  /** The device the latest guidance was sent from. */
  origin?: Origin

  get signal() {
    return this.wake.signal
  }

  push(message: string, origin?: Origin) {
    this.pending.push(this.note(message))
    this.origin = origin
    this.wake.abort()
  }

  drain() {
    if (!this.pending.length) return
    const notes = this.pending.join('\n')
    this.pending = []
    this.wake = new AbortController()
    return notes
  }
}

type Update = {
  text: string
  origin?: Origin
  resolve: () => void
  reject: (error: Error) => void
}

// A turn is visible before its CLI has started. Hold early notes until the
// original prompt is on the wire, and keep each draft recoverable until ack.
export class NativeSteering extends Guidance {
  private pending = new Map<string, Update>()
  private send?: (id: string, text: string) => void

  push(message: string, origin?: Origin) {
    const text = this.note(message)
    const id = crypto.randomUUID()
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    this.pending.set(id, { text, origin, resolve, reject })
    this.send?.(id, text)
    return promise
  }

  connect(send: (id: string, text: string) => void) {
    if (this.closed || this.send) return
    this.send = send
    for (const [id, { text }] of this.pending) send(id, text)
  }

  get waiting() {
    return this.pending.size > 0
  }

  accept(id: string) {
    const update = this.pending.get(id)
    if (!update) return
    this.pending.delete(id)
    update.resolve()
    return update
  }

  reject(id: string, reason: string) {
    const update = this.pending.get(id)
    if (!update) return
    this.pending.delete(id)
    update.reject(Error(reason))
  }

  override close() {
    super.close()
    this.send = undefined
    for (const id of this.pending.keys())
      this.reject(id, 'Turn ended before accepting guidance. Send a new message instead.')
  }
}
