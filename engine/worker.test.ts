import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import type { Command } from './desktop.ts'
import type { Message } from './protocol.ts'

type Event = Record<string, unknown> & { event: string }
type Client = {
  child: Bun.Subprocess<'pipe', 'pipe', 'inherit'>
  next(event: string, matches?: (e: Event) => boolean): Promise<Event>
  send(command: Command): void
  issue(command: Command): Promise<void>
}

// Drive the same pipes as the native UI. Each window has a fresh ticket space,
// even while work accepted through an older pipe is still running.
function window(home: string, key: string): Client {
  const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, 'main.ts'), 'bridge'], {
    env: {
      HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      TORQUE_HOME: home, TORQUE_LOCAL_KEY: key,
    },
    stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
  })
  const lines = createInterface({ input: Readable.from(child.stdout) })[Symbol.asyncIterator]()
  const saved: Event[] = []
  let ticket = 0
  async function next(event: string, matches: (e: Event) => boolean = () => true): Promise<Event> {
    const i = saved.findIndex((e) => e.event === event && matches(e))
    if (i >= 0) return saved.splice(i, 1)[0]
    for (;;) {
      const line = await lines.next()
      if (line.done) throw Error(`Bridge closed waiting for ${event}: ${await child.exited}`)
      const e: Event = JSON.parse(line.value)
      if (e.event === event && matches(e)) return e
      if (e.event === 'fatal' || (e.event === 'error' && e.op)) throw Error(String(e.message))
      saved.push(e)
    }
  }
  function send(command: Command) {
    child.stdin.write(JSON.stringify({ ...command, ticket: ++ticket }) + '\n')
    child.stdin.flush()
  }
  async function issue(command: Command) {
    send(command)
    await next('complete', (e) => e.ticket === ticket)
  }
  return { child, next, send, issue }
}

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'torque-worker-')))
  const key = randomBytes(32).toString('base64')
  const clients: Client[] = []
  let worker = 0
  function open(secret = key) {
    const client = window(home, secret)
    clients.push(client)
    return client
  }
  async function attach() {
    const client = open()
    const boot = await client.next('boot')
    if (worker) expect(boot.worker).toBe(worker)
    else worker = Number(boot.worker)
    expect(worker).not.toBe(client.child.pid)
    return client
  }
  async function stop(client: Client) {
    client.send({ op: 'stopWorker' })
    await client.next('quit')
    expect(await client.child.exited).toBe(0)
    worker = 0
  }
  return {
    home, open, attach, stop,
    async crash(client: Client) {
      if (!worker) throw Error('No attached worker')
      process.kill(worker, 'SIGKILL')
      worker = 0
      expect(await client.child.exited).not.toBe(0)
    },
    async [Symbol.asyncDispose]() {
      for (const { child } of clients) if (child.exitCode == null) child.kill()
      if (worker) process.kill(worker, 'SIGTERM')
      await Promise.all(clients.map(({ child }) => child.exited))
      rmSync(home, { recursive: true, force: true })
    },
  }
}

test('simultaneous launches get one owner, and a crashed worker can be replaced without losing the project', async () => {
  await using f = fixture()
  const results = await Promise.allSettled([f.attach(), f.attach()])
  const active = results.filter((r) => r.status === 'fulfilled')
  expect(active).toHaveLength(1)
  expect(String(results.find((r) => r.status === 'rejected')?.reason)).toContain('already open')
  const first = active[0].value
  await first.issue({ op: 'createProject', parent: f.home, name: 'Persistent' })
  const { project } = await first.next('projectReady')
  await f.crash(first)
  const next = await f.attach()
  expect((await next.next('state')).project).toBe(project)
  await f.stop(next)
}, 15_000)

test('closing and killing the UI leave one controllable command, including output produced while detached', async () => {
  await using f = fixture()
  const release = Promise.withResolvers<void>()
  const printed = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  let runs = 0
  const gate = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === '/first') {
        runs++
        await release.promise
      } else {
        printed.resolve()
        await finish.promise
      }
      return new Response('ok')
    },
  })
  try {
    const a = await f.attach()
    await a.issue({ op: 'createProject', name: 'demo', parent: f.home })
    const project = (await a.next('projectReady')).project
    const url = gate.url.origin
    const source = `bun -e "console.log('before');await fetch('${url}/first');console.log('during');await fetch('${url}/second');console.log('after')"`
    await a.issue({ op: 'run', source, tag: 'run-menu' })
    const job = await a.next('job')
    await a.next('terminal', (e) => String(e.text).includes('before'))
    a.child.stdin.end()
    expect(await a.child.exited).toBe(0)
    release.resolve()
    await printed.promise

    const b = await f.attach()
    expect(await b.next('state')).toMatchObject({ project })
    expect(await b.next('job')).toMatchObject({ ...job, restored: true, text: expect.stringContaining('before\nduring\n') })
    b.child.kill('SIGKILL')
    await b.child.exited
    const c = await f.attach()
    expect(await c.next('job')).toMatchObject({ id: job.id, project, source, text: expect.stringContaining('before\nduring\n') })
    finish.resolve()
    expect(await c.next('terminal')).toMatchObject({ id: job.id, text: 'after\n' })
    expect(await c.next('jobExit')).toMatchObject({ id: job.id, code: 0 })
    c.send({ op: 'quit' })
    expect(await c.child.exited).toBe(0)

    const d = await f.attach()
    expect(await d.next('job')).toMatchObject({ id: job.id, text: expect.stringContaining('before\nduring\nafter\n'), exit: 0 })
    expect(runs).toBe(1)
    await d.issue({ op: 'forgetJobs', ids: [job.id] })
    await f.stop(d)
  } finally {
    release.resolve()
    finish.resolve()
    await gate.stop(true)
  }
}, 15_000)

test('a reconnected window answers the original pending turn; another window or key cannot take it over', async () => {
  await using f = fixture()
  const requests: string[] = []
  const model = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      if (request.method === 'GET') return Response.json({ data: [{ id: 'local' }] })
      const body = await request.text()
      requests.push(body)
      if (requests.length === 1) {
        const args = { question: 'Which target?', options: ['desktop', 'web'] }
        const call = { id: 'choose', type: 'function', function: { name: 'ask', arguments: JSON.stringify(args) } }
        return Response.json({ choices: [{ message: { content: 'Checking.', tool_calls: [call] }, finish_reason: 'tool_calls' }] })
      }
      return Response.json({ choices: [{ message: { content: 'Choice saved.' }, finish_reason: 'stop' }] })
    },
  })
  try {
    const a = await f.attach()
    await a.issue({ op: 'createProject', name: 'work', parent: f.home })
    await a.issue({ op: 'apiKey', name: 'OPENAI_BASE_URL', value: model.url.origin })
    await a.issue({ op: 'apiKey', name: 'OPENAI_API_KEY', value: 'local-test-key' })
    await a.issue({ op: 'send', provider: 'omp', model: 'openai/local', prompt: 'Choose target' })
    const { thread, message, project } = await a.next('sent')
    const approval = await a.next('approval')
    await a.next('message', (e) => JSON.stringify(e.message).includes('Checking.'))
    a.send({ op: 'installUpdate' })
    expect((await a.next('error', (e) => e.op === 'installUpdate')).message).toContain('active work')
    a.child.stdin.end()
    await a.child.exited

    const denied = f.open(randomBytes(32).toString('base64'))
    await denied.next('fatal')
    expect(await denied.child.exited).toBe(1)
    const b = await f.attach()
    const other = f.open()
    expect((await other.next('fatal')).message).toContain('already open')
    expect(await b.next('state')).toMatchObject({ project, thread })
    const history = await b.next('history')
    expect(history.messages).toMatchObject([{ role: 'user' }, { id: message, state: 'running' }])
    expect(JSON.stringify(history.messages)).toContain('Checking.')
    expect(await b.next('approval')).toEqual(approval)
    await b.issue({ op: 'approve', id: approval.id, answer: 'desktop' })
    expect(await b.next('approvalClosed')).toMatchObject({ id: approval.id })
    const done = await b.next('message', (e) => {
      const reply = e.message as Message
      return reply.state === 'done'
    })
    expect(done.message).toMatchObject({ id: message })
    expect(JSON.stringify(done.message)).toContain('Choice saved.')
    expect(requests).toHaveLength(2)
    expect(JSON.parse(requests[1]).messages.at(-1)).toMatchObject({ role: 'tool', content: 'desktop' })
    await f.stop(b)
  } finally {
    await model.stop(true)
  }
}, 15_000)
