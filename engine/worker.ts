import { Database } from 'bun:sqlite'
import type { ServerWebSocket } from 'bun'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { endpointFile, failure, type Endpoint } from './bridge.ts'
import { Desktop, type Command } from './desktop.ts'
import { dataDir, profile } from './profile.ts'
import { Sealed } from './sealed.ts'
import { engineArgs } from './tools.ts'

// A dedicated SQLite writer lock is released by the OS even after a crash.
// Acquire it before creating a key or opening the real profile. No PID files,
// stale-lock deletion or long-running transaction on the user's data.
function acquire() {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const db = new Database(join(dataDir, 'worker.lock'), { create: true })
  try {
    db.run('PRAGMA busy_timeout=0')
    db.run('BEGIN IMMEDIATE')
    return db
  } catch (error) {
    db.close()
    if (!(error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY')) throw error
  }
}

type Window = ServerWebSocket<{ pids: number[] }>
function emit(client: Window, event: string, fields: Record<string, unknown>) {
  client.sendText(JSON.stringify({ event, ...fields }) + '\n')
}

export async function worker() {
  const managed = !!process.send
  let lease = acquire()
  if (!lease && !managed) throw Error('The Torque worker is already running.')
  // A competing launch is either preparing an endpoint, or finishing a
  // shutdown. In the latter case it will release the lease without publishing.
  const deadline = Date.now() + 10_000
  while (!lease && !existsSync(endpointFile) && Date.now() < deadline) {
    await Bun.sleep(50)
    lease = acquire()
  }
  if (!lease) {
    process.send?.({})
    return
  }
  const account = await profile()
  const token = randomBytes(32).toString('base64url')
  const proof = randomBytes(32).toString('base64url')
  let client: Window | undefined
  let closing = false
  let pending = 0
  let reload = false
  let timer: NodeJS.Timeout | undefined
  const desktop = new Desktop(account, (event, fields) => {
    if (client) emit(client, event, fields)
  })
  const ready = desktop.start().catch((error) => failure(error))

  const stop = async (restart = false) => {
    if (closing) return
    closing = true
    clearTimeout(timer)
    watcher?.close()
    rmSync(endpointFile, { force: true })
    await desktop.close()
    lease.close()
    if (client) {
      if (!restart) emit(client, 'quit', {})
      client.close(restart ? 1012 : 1000)
    }
    await server.stop()
    process.exit(0)
  }
  // A detached worker keeps all active work, including approvals and live
  // previews. Give a returning window five minutes of idle terminal history.
  function schedule(delay = 0, wasIdle = false) {
    clearTimeout(timer)
    if (closing) return
    timer = setTimeout(() => {
      if (client && !reload) return
      const urgent = reload || desktop.updateReady
      if (!urgent && (!managed || desktop.onDuty)) return
      if (pending || desktop.busy) return schedule(urgent ? 1000 : 30_000)
      // Count the grace period from the end of work, not the window closing.
      if (!urgent && !wasIdle) return schedule(5 * 60_000, true)
      void stop(reload)
    }, delay)
  }
  async function command(ws: Window, text: string) {
    if (ws !== client || closing) return
    let q: Command
    try {
      q = JSON.parse(text)
      if (typeof q?.op !== 'string') throw Error()
    } catch {
      emit(ws, 'error', { message: 'Invalid desktop request.' })
      return
    }
    if (q.op === 'quit') return ws.close(1000)
    if (q.op === 'stopWorker') return stop()
    pending++
    try {
      await ready
      if (q.op === 'installUpdate' && pending > 1) throw Error('Wait for the current operation to finish before updating.')
      await desktop.execute(q)
    } catch (error) {
      if (ws === client) emit(ws, 'error', { message: failure(error), op: q.op })
    } finally {
      pending--
      // A reopened UI numbers its tickets from the beginning again.
      if (ws === client && q.ticket) emit(ws, 'complete', { ticket: q.ticket, op: q.op })
    }
  }
  const server = Bun.serve<{ pids: number[] }>({
    hostname: '127.0.0.1',
    port: 0,
    development: false,
    fetch(request, server) {
      const headers = request.headers
      if (closing || headers.has('origin') || headers.get('authorization') !== `Bearer ${token}`)
        return new Response(null, { status: 403 })
      const pids = [Number(headers.get('torque-window')), Number(headers.get('torque-bridge'))]
        .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
      if (!server.upgrade(request, { data: { pids } })) return new Response(null, { status: 400 })
    },
    websocket: {
      idleTimeout: 0,
      maxPayloadLength: 40 * 1024 * 1024,
      backpressureLimit: 128 * 1024 * 1024,
      closeOnBackpressureLimit: true,
      open(ws) {
        ws.sendText(proof)
        // There is one selected conversation per desktop. Never let commands
        // from another window act on a different window's selection.
        if (client) {
          emit(ws, 'fatal', { message: 'Torque is already open for this profile. Close the other window first.' })
          ws.close(1000)
          return
        }
        if (!reload) clearTimeout(timer)
        client = ws
        emit(ws, 'boot', { worker: process.pid })
        desktop.attach(ws.data.pids)
        void ready.then((message) => {
          if (message && client === ws) emit(ws, 'error', { message })
        })
      },
      message: (ws, message) => command(ws, message.toString()),
      close(ws) {
        if (client !== ws) return
        client = undefined
        if (closing) return
        desktop.detach()
        schedule()
      },
    },
  })
  // Development edits replace only an idle worker. A Rust rebuild, a window
  // closing or an editor save must never abort a turn or a command.
  const watcher = process.env.TORQUE_DEV_WATCH && engineArgs.length
    ? watch(dirname(engineArgs[0]), { recursive: true }, (_, name) => {
        if (!name?.endsWith('.ts')) return
        reload = true
        schedule(200)
      })
    : undefined
  const address: Endpoint = { port: server.port!, token, proof }
  const temp = endpointFile + '.tmp'
  writeFileSync(temp, new Sealed(account.key).seal('desktop', 'worker', address), { mode: 0o600 })
  renameSync(temp, endpointFile)
  process.once('SIGTERM', () => void stop())
  process.once('SIGINT', () => void stop())
  if (managed) {
    schedule()
    process.send?.({})
  }
}
