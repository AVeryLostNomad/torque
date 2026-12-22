import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { frames } from './editor/protocol.ts'
import { serve } from './editor/server.ts'
import { Store } from './storage.ts'

const credential = 'local-test-credential'
const text = (text: string) => ({ type: 'text', text })

function database(cwd: string, path: string) {
  const db = new Database(join(cwd, path), { create: true })
  try {
    db.run('CREATE TABLE inventory (id INTEGER PRIMARY KEY)')
  } finally {
    db.close()
  }
}

// Use Torque's real model transport, agent loop, guarded workspace tools and ACP framing.
async function fixture(saved?: { root: string; key: Buffer }) {
  const root = saved?.root ?? await realpath(await mkdtemp(join(tmpdir(), 'torque-editor-')))
  const cwd = join(root, 'workspace')
  await mkdir(cwd, { recursive: true })
  const key = saved?.key ?? randomBytes(32)
  const database = join(root, 'desktop.sqlite')
  const existing = existsSync(database)
  const store = new Store(database, key)
  const profile = { key, store, settings: { deviceId: 'editor', hub: '' } }
  const requests: { model: string; messages: { role: string; content: unknown }[] }[] = []
  const endpoint = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.headers.get('authorization') !== `Bearer ${credential}`) return new Response(null, { status: 401 })
      const body = (await req.json()) as (typeof requests)[number]
      requests.push(body)
      const last = body.messages.at(-1)!
      const prompt = last.role === 'user' ? JSON.stringify(last.content) : ''
      const path = prompt.match(/inspect ([\w.]+)/)?.[1]
      const tool = path
        ? { name: 'read', arguments: JSON.stringify({ path }) }
        : prompt.includes('make a file')
          ? { name: 'write', arguments: JSON.stringify({ path: 'note', content: 'from agent' }) }
          : undefined
      const delta = tool
        ? { tool_calls: [{ index: 0, id: `${tool.name}-id`, function: tool }] }
        : { content: `Done. ${credential}` }
      const event = JSON.stringify({ choices: [{ delta, finish_reason: tool ? 'tool_calls' : 'stop' }] })
      return new Response(`data: ${event}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const input = new PassThrough()
  const output = new PassThrough()
  const lines = createInterface({ input: output })[Symbol.asyncIterator]()
  const done = serve(input, output, async () => ({
    env: { OPENAI_BASE_URL: `http://127.0.0.1:${endpoint.port}/v1`, OPENAI_API_KEY: credential },
    models: ['default', 'openai/alpha', 'openai/beta', `openai/${credential}`],
    model: 'openai/alpha',
    profile: existing ? profile : undefined,
    open: async () => profile,
  }))
  const send = (id: string | number | undefined, method: string, params: unknown) => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  }
  const decide = (id: string, optionId: string) => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId } } }) + '\n')
  }
  const next = async () => {
    const line = (await lines.next()).value
    if (!line) throw Error('Missing editor response.')
    expect(line).not.toContain(credential)
    const message = JSON.parse(line)
    expect(message.jsonrpc).toBe('2.0')
    return message
  }
  async function response(id: number) {
    const updates = []
    for (;;) {
      const message = await next()
      if (message.method !== 'session/update') {
        expect(message.id).toBe(id)
        return { ...message, updates }
      }
      updates.push(message.params.update)
    }
  }
  async function start() {
    send(0, 'initialize', { protocolVersion: 1 })
    send(1, 'session/new', { cwd, mcpServers: [] })
    await response(0)
    return (await response(1)).result.sessionId as string
  }
  async function permission(sessionId: string, id: number, request: string, title: string) {
    send(id, 'session/prompt', { sessionId, prompt: [text(request)] })
    const call = (await next()).params.update
    expect(call).toMatchObject({ sessionUpdate: 'tool_call', title })
    const update = (await next()).params.update
    expect(update).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'pending' })
    const permission = await next()
    expect(permission.method).toBe('session/request_permission')
    expect(permission.params.toolCall.toolCallId).toBe(call.toolCallId)
    expect(permission.params.options.map((option: { kind: string }) => option.kind)).toEqual([
      'reject_once', 'allow_once', 'allow_always',
    ])
    return permission
  }
  async function write(sessionId: string, id: number) {
    const request = await permission(sessionId, id, 'make a file', 'write')
    expect(request.params.toolCall.content[0].content.text).toContain('from agent')
    return request.id as string
  }
  async function inspect(sessionId: string, id: number, path: string) {
    const request = await permission(sessionId, id, `inspect ${path}`, 'read')
    expect(request.params.toolCall.title).toContain(path)
    expect(request.params.options[2].name).toContain('all file reads')
    return request.id as string
  }
  return {
    input, cwd, next, send, decide, response, start, write, inspect, done, requests, file: join(cwd, 'note'),
    async [Symbol.asyncDispose]() {
      if (!input.writableEnded) input.end()
      await done
      output.end()
      await endpoint.stop(true)
      store.close()
      if (!saved) await rm(root, { recursive: true, force: true })
    },
  }
}

test('framing preserves split UTF-8, rejects malformed bytes and drains a final unterminated message', async () => {
  async function* input() {
    yield Buffer.from([0x22, 0xe2])
    yield Buffer.from([0x82, 0xac, 0x22, 10, 0xff, 10])
    yield Buffer.from('{}')
  }
  expect(await Array.fromAsync(frames(input()))).toEqual(['"€"', null, '{}'])
})

test('negotiates v1 before sessions, rejects unsupported actions and never loads external resources', async () => {
  await using editor = await fixture()
  const { input, next, send, cwd, response } = editor
  input.write('{bad frame}\r\n')
  send(1, 'session/new', { cwd })
  send(2, 'initialize', { protocolVersion: '1' })
  send(3, 'initialize', { protocolVersion: 2 })
  send(4, 'session/load', {})
  expect((await next()).error.code).toBe(-32700)
  expect((await response(1)).error.code).toBe(-32600)
  expect((await response(2)).error.code).toBe(-32602)
  expect((await response(3)).result).toMatchObject({
    protocolVersion: 1,
    agentCapabilities: { promptCapabilities: { image: true, embeddedContext: false }, sessionCapabilities: { close: {} } },
  })
  expect((await response(4)).error.code).toBe(-32601)
  for (const params of [{ cwd: '.' }, { cwd, additionalDirectories: [tmpdir()] }, { cwd, mcpServers: [{ command: 'cmd' }] }]) {
    send(5, 'session/new', params)
    expect((await response(5)).error.code).toBe(-32602)
  }
  send(6, 'session/new', { cwd, mcpServers: [] })
  const { sessionId, models } = (await response(6)).result
  expect(models.currentModelId).toBe('openai/alpha')
  for (const prompt of [
    [],
    [text(' ')],
    [{ type: 'resource_link', name: 'outside', uri: pathToFileURL(join(cwd, '..', 'outside')).href }],
    [{ type: 'image', mimeType: 'image/png', data: '%!!' }],
  ]) {
    send(7, 'session/prompt', { sessionId, prompt })
    expect((await response(7)).error.code).toBe(-32602)
  }
  send(8, 'session/set_model', { sessionId, modelId: 'openai/unknown' })
  expect((await response(8)).error.code).toBe(-32602)
  expect(editor.requests).toHaveLength(0)
})

test('streams redacted replies, accepts inline images and carries only this session’s history across model changes', async () => {
  await using editor = await fixture()
  const sessionId = await editor.start()
  const { send, requests, response, cwd } = editor
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bK' }
  send(2, 'session/set_model', { sessionId, modelId: 'openai/beta' })
  const file = { type: 'resource_link', name: 'source.ts', uri: pathToFileURL(join(cwd, 'src', 'source.ts')).href }
  send(3, 'session/prompt', { sessionId, prompt: [text('first question'), image, file] })
  await response(2)
  const answer = await response(3)
  expect(answer.result.stopReason).toBe('end_turn')
  expect(answer.updates.map((u: { content: { text: string } }) => u.content.text).join('')).toBe('Done. [redacted]')
  expect(requests[0].model).toBe('beta')
  expect(JSON.stringify(requests[0].messages)).toContain('src/source.ts')
  expect(JSON.stringify(requests[0].messages)).toContain(`data:image/png;base64,${image.data}`)
  send(4, 'session/set_config_option', { sessionId, configId: 'model', value: 'openai/alpha' })
  expect((await response(4)).result.configOptions[0].currentValue).toBe('openai/alpha')
  send(5, 'session/prompt', { sessionId, prompt: [text('second question')] })
  await response(5)
  expect(requests[1].model).toBe('alpha')
  expect(JSON.stringify(requests[1].messages)).toContain('first question')
  expect(JSON.stringify(requests[1].messages)).toContain('Done. [redacted]')
  send(6, 'session/new', { cwd, mcpServers: [], configOptions: [{ configId: 'model', value: 'openai/beta' }] })
  send(7, 'session/prompt', { sessionId: (await response(6)).result.sessionId, prompt: [text('other session')] })
  await response(7)
  expect(requests[2].model).toBe('beta')
  expect(JSON.stringify(requests[2].messages)).not.toContain('first question')
})

test('only a selected permission can commit a write; allowing once does not create a grant', async () => {
  await using editor = await fixture()
  const sessionId = await editor.start()
  const { write, decide, file, response } = editor
  const key = await write(sessionId, 2)
  expect(existsSync(file)).toBeFalse()
  decide(key, 'reject-once')
  const rejected = await response(2)
  expect(rejected.updates).toContainEqual(expect.objectContaining({ status: 'failed', sessionUpdate: 'tool_call_update' }))
  expect(existsSync(file)).toBeFalse()
  const invalid = await write(sessionId, 3)
  decide(key, 'allow-once')
  decide(invalid, 'allow-everything')
  await response(3)
  expect(existsSync(file)).toBeFalse()
  decide(await write(sessionId, 4), 'allow-once')
  const allowed = await response(4)
  expect(allowed.updates).toContainEqual(expect.objectContaining({ status: 'completed', sessionUpdate: 'tool_call_update' }))
  expect(await readFile(file, 'utf8')).toBe('from agent')
  await rm(file)
  decide(await write(sessionId, 5), 'reject-once')
  await response(5)
  expect(existsSync(file)).toBeFalse()
})

test('Approve Always survives an editor restart for the same model and workspace only', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'torque-approval-')))
  const saved = { root, key: randomBytes(32) }
  try {
    {
      await using editor = await fixture(saved)
      const sessionId = await editor.start()
      editor.decide(await editor.write(sessionId, 2), 'allow-always')
      await editor.response(2)
      expect(await readFile(editor.file, 'utf8')).toBe('from agent')
      await rm(editor.file)
    }
    await using editor = await fixture(saved)
    const sessionId = await editor.start()
    editor.send(2, 'session/prompt', { sessionId, prompt: [text('make a file')] })
    await editor.response(2)
    expect(await readFile(editor.file, 'utf8')).toBe('from agent')
    await rm(editor.file)
    editor.send(3, 'session/set_model', { sessionId, modelId: 'openai/beta' })
    await editor.response(3)
    editor.decide(await editor.write(sessionId, 4), 'reject-once')
    await editor.response(4)
    expect(existsSync(editor.file)).toBeFalse()
    const other = join(root, 'other')
    await mkdir(other)
    editor.send(5, 'session/new', { cwd: other })
    editor.decide(await editor.write((await editor.response(5)).result.sessionId, 6), 'reject-once')
    await editor.response(6)
    expect(existsSync(join(other, 'note'))).toBeFalse()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Approve Always covers read-only previews of other files and models, not writes or another workspace', async () => {
  await using editor = await fixture()
  const { cwd, send, response, decide, inspect, write } = editor
  const sessionId = await editor.start()
  const other = join(cwd, 'other')
  await mkdir(other)
  database(cwd, 'items.sqlite')
  database(cwd, 'stock.db')
  database(other, 'items.sqlite')
  decide(await inspect(sessionId, 2, 'items.sqlite'), 'allow-always')
  await response(2)
  send(3, 'session/new', { cwd, modelId: 'openai/beta' })
  const beta = (await response(3)).result.sessionId
  send(4, 'session/prompt', { sessionId: beta, prompt: [text('inspect stock.db')] })
  expect(JSON.stringify((await response(4)).updates)).toContain('inventory')
  expect(editor.requests.at(-1)!.model).toBe('beta')
  decide(await write(sessionId, 5), 'reject-once')
  await response(5)
  expect(existsSync(editor.file)).toBeFalse()
  send(6, 'session/new', { cwd: other })
  decide(await inspect((await response(6)).result.sessionId, 7, 'items.sqlite'), 'reject-once')
  expect(JSON.stringify((await response(7)).updates)).not.toContain('inventory')
})

test('one read grant also releases concurrent matching approvals in other sessions', async () => {
  await using editor = await fixture()
  const { cwd, send, response, inspect, decide, next } = editor
  const first = await editor.start()
  database(cwd, 'first.db')
  database(cwd, 'second.db')
  send(2, 'session/new', { cwd, modelId: 'openai/beta' })
  const second = (await response(2)).result.sessionId
  const key = await inspect(first, 3, 'first.db')
  await inspect(second, 4, 'second.db')
  decide(key, 'allow-always')
  const completed = new Set<string>()
  const replies = new Set<number>()
  while (replies.size < 2) {
    const message = await next()
    if (message.method === 'session/update') {
      if (message.params.update.status === 'completed') completed.add(message.params.sessionId)
    } else {
      expect(message.result.stopReason).toBe('end_turn')
      replies.add(message.id)
    }
  }
  expect(replies).toEqual(new Set([3, 4]))
  expect(completed).toEqual(new Set([first, second]))
})

test('cancel, close and EOF interrupt outstanding permission requests; late approvals are inert', async () => {
  await using editor = await fixture()
  const sessionId = await editor.start()
  const { send, write, response, decide, file } = editor
  const key = await write(sessionId, 2)
  send(3, 'session/prompt', { sessionId, prompt: [text('overlap')] })
  expect((await response(3)).error.code).toBe(-32602)
  send(undefined, 'session/cancel', { sessionId })
  decide(key, 'allow-always')
  expect((await response(2)).result.stopReason).toBe('cancelled')
  await write(sessionId, 4)
  send(5, 'session/close', { sessionId })
  expect((await response(4)).result.stopReason).toBe('cancelled')
  await response(5)
  send(6, 'session/prompt', { sessionId, prompt: [text('after close')] })
  expect((await response(6)).error.code).toBe(-32002)
  send(7, 'session/new', { cwd: editor.cwd, mcpServers: [] })
  await write((await response(7)).result.sessionId, 8)
  editor.input.end()
  expect((await response(8)).result.stopReason).toBe('cancelled')
  await editor.done
  expect(existsSync(file)).toBeFalse()
})
