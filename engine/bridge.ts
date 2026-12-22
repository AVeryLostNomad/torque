import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { dataDir, localKey } from './profile.ts'
import { keyBytes, Sealed } from './sealed.ts'
import { engineArgs } from './tools.ts'

// The UI owns only this stdio relay. The rendezvous contains no transcript and
// can only be opened with the same credential that opens the desktop profile.
export const endpointFile = join(dataDir, 'worker.endpoint')
export type Endpoint = { port: number; token: string; proof: string }

export function failure(error: unknown) {
  if (error instanceof z.ZodError)
    return `Invalid ${error.issues[0].path.join('.') || 'value'}: ${error.issues[0].message}`
  return error instanceof Error ? error.message : String(error)
}

async function endpoint() {
  let bytes: Buffer
  try {
    bytes = readFileSync(endpointFile)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  const key = await localKey()
  if (!key) throw Error('The Torque key is missing from your credential store. Restore it to reopen this profile.')
  return new Sealed(keyBytes(key)).open<Endpoint>('desktop', 'worker', bytes)
}

function startWorker() {
  // The one bootstrap message is independent of stdin/stdout. Even the first
  // window talks to the worker over the same socket as every later window.
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const child = Bun.spawn([process.execPath, ...(engineArgs.length ? ['--no-env-file', ...engineArgs] : []), 'worker'], {
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: true,
    windowsHide: true,
    ipc(message: { error?: string }) {
      child.disconnect()
      child.unref()
      if (message.error) reject(Error(message.error))
      else resolve()
    },
    onExit: () => reject(Error('The background worker could not start.')),
  })
  return promise
}

async function connect(window: number) {
  const record = await endpoint()
  if (!record) return
  const { port, token, proof } = record
  const { promise, resolve, reject } = Promise.withResolvers<Bun.WebSocket | undefined>()
  // lib.dom hides Bun's constructor overload with private request headers.
  const Client = WebSocket as typeof WebSocket & { new(url: string, options: Bun.WebSocketOptions): Bun.WebSocket }
  const socket = new Client(`ws://127.0.0.1:${port}/`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'Torque-Bridge': String(process.pid),
      'Torque-Window': String(window),
    },
  })
  // Never send commands to a different process that took a crashed worker's port.
  const timer = setTimeout(() => socket.terminate(), 3000)
  socket.onmessage = (message) => {
    clearTimeout(timer)
    if (message.data !== proof) {
      socket.terminate()
      return reject(Error('Could not verify the local Torque worker.'))
    }
    socket.onmessage = ({ data }) => process.stdout.write(data)
    resolve(socket)
  }
  socket.onclose = () => {
    clearTimeout(timer)
    resolve(undefined)
  }
  return promise
}

async function attach(window: number) {
  const existing = await connect(window)
  if (existing) return existing
  await startWorker()
  // A simultaneous launch may have won the lease but not yet published its
  // endpoint. Never remove another worker's lock or take over its profile.
  const deadline = Date.now() + 10_000
  do {
    const socket = await connect(window)
    if (socket) return socket
    await Bun.sleep(50)
  } while (Date.now() < deadline)
  throw Error('Could not connect to the background worker. Reopen Torque to try again.')
}

export async function bridge(window: number) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const fatal = (error: unknown) => {
    process.stdout.write(JSON.stringify({ event: 'fatal', message: failure(error) }) + '\n')
    process.exit(1)
  }
  process.stdout.on('error', () => process.exit(0))
  const open = async () => {
    const socket = await attach(window)
    socket.onclose = ({ code }) => {
      // An idle development worker can replace itself behind this same window.
      if (code === 1012) current = open().catch(fatal)
      else process.exit(code === 1000 ? 0 : 1)
    }
    return socket
  }
  let current = open().catch(fatal)
  for await (const line of lines) {
    if (line.trim()) (await current).send(line)
  }
  const socket = await current
  socket.close(1000)
}
