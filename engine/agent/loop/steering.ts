// Interrupt only generation: already-approved I/O must finish or be stopped
// explicitly. New instructions take effect before another tool is dispatched.
export class Steering {
  private pending: string[] = []
  private size = 0
  private count = 0
  private wake = new AbortController()
  private closed = false
  /** The device the latest guidance was sent from. */
  origin?: { sender: string; senderName: string }

  get signal() {
    return this.wake.signal
  }

  push(message: string, origin?: Steering['origin']) {
    if (this.closed) throw Error('Turn has finished. Send a new message instead.')
    const note = message.trim()
    if (!note) throw Error('Enter guidance for this turn.')
    if (this.count >= 8 || this.size + note.length > 8192)
      throw Error('Guidance limit reached (8 updates, 8192 characters total). Start a new turn.')
    this.pending.push(note)
    this.origin = origin
    this.size += note.length
    this.count++
    this.wake.abort()
  }

  drain() {
    if (!this.pending.length) return
    const notes = this.pending.join('\n')
    this.pending = []
    this.wake = new AbortController()
    return notes
  }

  close() {
    this.closed = true
  }
}
