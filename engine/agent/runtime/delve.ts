import { createConnection, type Socket } from 'node:net'
import type { Child } from './host.ts'
import { Wire } from './wire.ts'

// Delve speaks DAP on a single-client socket, not its stdio. Let the launched
// adapter bind port zero: no port reservation race or inbound client listener.
export async function delve(child: Child, signal: AbortSignal) {
  const ready = Promise.withResolvers<Wire>()
  let banner = ''
  let socket: Socket | undefined
  let ended: ((error: Error) => void) | undefined
  let failed = false
  function fail(error: Error) {
    if (failed) return
    failed = true
    ready.reject(error)
    ended?.(error)
    socket?.destroy()
    void child.close(500)
  }
  const abort = () => fail(signal.reason)
  const timer = setTimeout(() => fail(Error('Delve did not open its DAP socket.')), 5000)
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    child.listen((chunk) => {
      if (socket) return
      banner += Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('ascii')
      if (banner.length > 256) throw Error('Invalid Delve startup banner.')
      if (!banner.includes('\n')) return
      const match = /^DAP server listening at: 127\.0\.0\.1:(\d{1,5})\r?\n/.exec(banner)
      const port = Number(match?.[1])
      if (!port || port > 65535) throw Error('Expected Delve to listen on IPv4 loopback.')
      const connection = socket = createConnection({ host: '127.0.0.1', port })
      connection.once('error', fail)
      connection.once('close', () => fail(Error('Delve connection closed.')))
      connection.once('connect', () => {
        if (child.closed || signal.aborted) return connection.destroy()
        connection.setNoDelay(true)
        ready.resolve(new Wire({
          get closed() { return child.closed || connection.destroyed },
          listen(data, end) {
            ended = end
            connection.on('data', (bytes) => {
              try {
                data(bytes as Buffer) // Raw socket; no text encoding is set.
              } catch (error) {
                fail(error as Error)
              }
            })
          },
          send(text) {
            if (connection.destroyed) throw Error('Delve connection closed.')
            connection.write(text)
          },
          close() {
            // After disconnect Delve owns the shutdown of its native debug
            // server. Let it reap that process before cleaning up the group.
            connection.destroy()
            return child.close(500)
          },
        }, 'dap'))
      })
    }, fail)
    return await ready.promise
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}
