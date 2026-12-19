import type { Child } from './host.ts'

// Both protocols use byte-counted UTF-8 payloads. A read can split even the length header.
type Message = Record<string, any>
export class Wire {
  private seq = 0
  private pending = new Map<number, PromiseWithResolvers<any>>()
  private stopped?: Error
  private changed = Promise.withResolvers<void>()
  private header = ''
  private body?: Buffer
  private offset = 0
  onEvent?: (name: string, body: Message) => void

  constructor(
    readonly child: Pick<Child, 'listen' | 'send' | 'closed' | 'close'>,
    private protocol: 'lsp' | 'dap',
    private root?: string
  ) {
    child.listen(
      (chunk) => this.read(chunk),
      (error) => {
        this.stopped = error
        for (const request of this.pending.values()) request.reject(error)
        this.changed.resolve()
      }
    )
  }

  private read(chunk: Uint8Array) {
    let index = 0
    while (index < chunk.length) {
      if (!this.body) {
        this.header += String.fromCharCode(chunk[index++])
        if (this.header.length > 8192) throw Error('Oversized protocol header.')
        if (!this.header.endsWith('\r\n\r\n')) continue
        const size = Number(/^Content-Length:\s*(\d+)\s*$/im.exec(this.header)?.[1])
        if (!size || size > 32 * 1024 * 1024) throw Error('Invalid protocol content length.')
        this.body = Buffer.allocUnsafe(size)
        this.offset = 0
        this.header = ''
      }
      const count = Math.min(chunk.length - index, this.body.length - this.offset)
      this.body.set(chunk.subarray(index, index + count), this.offset)
      index += count
      this.offset += count
      if (this.offset === this.body.length) {
        this.receive(JSON.parse(this.body.toString('utf8')))
        this.body = undefined
      }
    }
  }

  private receive(msg: Message) {
    if (this.protocol === 'dap' && msg.type === 'request') {
      // Never honor reverse requests such as runInTerminal.
      this.send({
        type: 'response',
        seq: ++this.seq,
        request_seq: msg.seq,
        command: msg.command,
        success: false,
        message: 'Unsupported client request.',
      })
    } else if (this.protocol === 'lsp' && msg.method && msg.id != null) {
      let result: unknown = null
      switch (msg.method) {
        case 'workspace/configuration':
          result = msg.params.items.map(() => null)
          break
        case 'workspace/workspaceFolders':
          result = [{ uri: this.root, name: 'project' }]
          break
        case 'workspace/applyEdit':
          result = { applied: false, failureReason: 'Only explicit, reviewed text edits are supported.' }
          break
        case 'client/registerCapability':
        case 'client/unregisterCapability':
        case 'window/workDoneProgress/create':
        case 'workspace/diagnostic/refresh':
          break
        default:
          this.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Unsupported client request.' } })
          return
      }
      this.send({ jsonrpc: '2.0', id: msg.id, result })
    } else if (msg.type === 'event' || msg.method) {
      this.onEvent?.(msg.event ?? msg.method, msg.body ?? msg.params ?? {})
      this.changed.resolve()
      this.changed = Promise.withResolvers<void>()
    } else {
      const reply = this.pending.get(msg.request_seq ?? msg.id)
      if (msg.error || msg.success === false)
        reply?.reject(Error(msg.error?.message ?? msg.message ?? 'Request failed.'))
      else reply?.resolve(this.protocol === 'dap' ? msg.body : msg.result)
    }
  }

  private send(message: Message) {
    const json = JSON.stringify(message)
    this.child.send(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`)
  }

  notify(method: string, params: Message) {
    this.send({ jsonrpc: '2.0', method, params })
  }

  async request(method: string, params: Message, timeout = 20000) {
    if (this.stopped) throw this.stopped
    const id = ++this.seq
    const pending = Promise.withResolvers<any>()
    this.pending.set(id, pending)
    const timer = setTimeout(() => pending.reject(new DOMException(`${method} timed out.`, 'TimeoutError')), timeout)
    try {
      this.send(
        this.protocol === 'dap'
          ? { type: 'request', seq: id, command: method, arguments: params }
          : { jsonrpc: '2.0', id, method, params }
      )
      return await pending.promise
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError' && this.protocol === 'lsp' && !this.child.closed)
        this.notify('$/cancelRequest', { id })
      throw error
    } finally {
      clearTimeout(timer)
      this.pending.delete(id)
    }
  }

  async until(ready: () => boolean, timeout: number) {
    const deadline = Promise.withResolvers<false>()
    const timer = setTimeout(() => deadline.resolve(false), timeout)
    try {
      while (!ready()) {
        if (this.stopped) throw this.stopped
        if ((await Promise.race([this.changed.promise, deadline.promise])) === false) return false
      }
      return true
    } finally {
      clearTimeout(timer)
    }
  }
}
