import { basename, join } from 'node:path'
import { z } from 'zod'
import type { Schema } from '../contracts.ts'
import { bytes, childEnv, parse, windows } from './common.ts'

const limit = 8 * 1024 * 1024
const rpc = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number() }).optional(),
})
type Message = z.output<typeof rpc>
type Receive = (data: Message) => void
export type Transport = {
  send(body: Schema, version?: string): Promise<void>
  close(): Promise<void>
}

function decode(text: string) {
  const message = rpc.safeParse(parse(text))
  if (!message.success) throw Error('Invalid MCP JSON-RPC message.')
  return message.data
}

async function* lines(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true })
    let start = 0
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      if (pending.length + end - start > limit) throw Error('MCP message too large.')
      yield (pending + text.slice(start, end)).trimEnd()
      pending = ''
      start = end + 1
    }
    pending += text.slice(start)
    if (pending.length > limit) throw Error('MCP message too large.')
  }
  if (pending) yield pending + decoder.decode()
}

export function commandLine(command: string, args: string[]) {
  // Bun reads workspace .env files by default, independently of the inherited environment.
  const bun = /^bun(?:\.exe)?$/i.test(basename(command))
  return [command, ...(bun && args[0] !== '--no-env-file' ? ['--no-env-file'] : []), ...args]
}

export function stdio(cmd: string[], cwd: string, receive: Receive, disconnect: () => void): Transport {
  const env = childEnv()
  const proc = Bun.spawn(cmd, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: !windows,
    windowsHide: true,
  })
  async function pump() {
    for await (const line of lines(proc.stdout)) if (line) receive(decode(line))
  }
  void pump().then(disconnect, disconnect)
  return {
    async send(body) {
      proc.stdin.write(JSON.stringify(body) + '\n')
      await proc.stdin.flush()
    },
    async close() {
      if (windows && proc.exitCode === null && !proc.signalCode) {
        const taskkill = join(env.SystemRoot!, 'System32', 'taskkill.exe')
        const killer = Bun.spawn([taskkill, '/PID', String(proc.pid), '/T', '/F'], {
          env,
          stdio: ['ignore', 'ignore', 'ignore'],
          windowsHide: true,
          timeout: 2000,
        })
        await killer.exited
      } else if (!windows) {
        try {
          process.kill(-proc.pid, 'SIGKILL')
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
        }
      }
      if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL')
      await proc.exited
    },
  }
}

// Each Streamable HTTP POST can return a single response or an SSE stream. Stop at the
// matching response, not EOF: the server may keep the stream open for notifications.
export function http(url: string, signal: AbortSignal, receive: Receive): Transport {
  let session: string | null = null
  let protocol: string | undefined
  const headers = () => ({
    Accept: 'application/json, text/event-stream',
    ...(session && { 'Mcp-Session-Id': session }),
    ...(protocol && { 'MCP-Protocol-Version': protocol }),
  })
  return {
    async send(body, version) {
      protocol = version
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'manual',
        signal,
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!response.ok || body.id === undefined || !body.method) {
        await response.body?.cancel()
        if (!response.ok) throw Error(`MCP HTTP ${response.status}.`)
        return
      }
      if (body.method === 'initialize') session = response.headers.get('Mcp-Session-Id')
      if (response.headers.get('content-type')?.startsWith('text/event-stream') && response.body) {
        let event = ''
        for await (const line of lines(response.body)) {
          if (line.startsWith('data:')) event += line.slice(5).trimStart() + '\n'
          if (event.length > limit) throw Error('MCP event too large.')
          if (!line && event) {
            const message = decode(event)
            event = ''
            receive(message)
            if (!message.method && message.id === body.id) return
          }
        }
        throw Error('MCP stream ended without a result.')
      }
      const message = decode((await bytes(response, limit)).toString())
      if (message.id !== body.id || message.method) throw Error('Unexpected MCP response.')
      receive(message)
    },
    async close() {
      if (!session) return
      const response = await fetch(url, {
        method: 'DELETE',
        headers: headers(),
        redirect: 'manual',
        signal: AbortSignal.timeout(2000),
      })
      await response.body?.cancel()
      if (!response.ok && ![404, 405].includes(response.status)) throw Error('Could not end the MCP session.')
    },
  }
}

export class Client {
  private readonly controller = new AbortController()
  private readonly transport: Transport
  private readonly pending = new Map<number, PromiseWithResolvers<unknown>>()
  private closing?: Promise<void>
  private next = 1
  private version?: string

  constructor(
    endpoint: string | string[],
    cwd: string,
    private readonly signal: AbortSignal
  ) {
    signal.throwIfAborted()
    this.transport =
      typeof endpoint === 'string'
        ? http(endpoint, this.controller.signal, this.receive)
        : stdio(endpoint, cwd, this.receive, this.stop)
    signal.addEventListener('abort', this.stop, { once: true })
  }

  private receive = (message: Message) => {
    const { id, method, error, result } = message
    if (id === undefined) return
    if (method) {
      // Do not grant server-initiated sampling, roots, or user-interaction requests.
      const reply = method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Method not supported' } }
      void this.send({ id, ...reply }).catch(this.stop)
      return
    }
    if (typeof id !== 'number') return
    const call = this.pending.get(id)
    if (error) call?.reject(Error(`MCP request failed (code ${error.code}).`))
    else call?.resolve(result)
  }

  private send(body: Schema) {
    this.controller.signal.throwIfAborted()
    return this.transport.send({ jsonrpc: '2.0', ...body }, this.version)
  }

  async call(method: string, params: Schema) {
    const id = this.next++
    const call = Promise.withResolvers<unknown>()
    this.pending.set(id, call)
    const timer = setTimeout(this.stop, method === 'tools/call' ? 120_000 : 15_000)
    try {
      void this.send({ id, method, params }).catch(() => call.reject(Error(`MCP ${method} transport failed.`)))
      return await call.promise
    } finally {
      clearTimeout(timer)
      this.pending.delete(id)
    }
  }

  async initialize() {
    const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
    const result = await this.call('initialize', {
      protocolVersion: versions[0],
      capabilities: {},
      clientInfo: { name: 'torque', version: '1.0' },
    })
    const handshake = z.object({ protocolVersion: z.enum(versions) }).safeParse(result)
    if (!handshake.success) throw Error('Unsupported MCP protocol version.')
    this.version = handshake.data.protocolVersion
    const timer = setTimeout(this.stop, 15_000)
    try {
      await this.send({ method: 'notifications/initialized' })
    } finally {
      clearTimeout(timer)
    }
  }

  private stop = () => {
    // Retain cleanup errors for the owner's awaited close().
    void this.close().catch(() => {})
  }

  close() {
    if (!this.closing) {
      this.signal.removeEventListener('abort', this.stop)
      this.controller.abort()
      for (const call of this.pending.values()) call.reject(Error('MCP connection closed or timed out.'))
      this.closing = this.transport.close()
    }
    return this.closing
  }
}
