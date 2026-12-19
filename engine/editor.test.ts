import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { frames } from './editor/protocol.ts'
import { serve } from './editor/server.ts'

const credential = 'local-test-credential'
const text = (text: string) => ({ type: 'text', text })

// Use Torque's real model transport, agent loop, guarded write tool and ACP framing.
async function fixture() {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'torque-editor-')))
  const requests: { model: string; messages: { role: string; content: unknown }[] }[] = []
  const endpoint = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.headers.get('authorization') !== `Bearer ${credential}`) return new Response(null, { status: 401 })
      const body = (await req.json()) as (typeof requests)[number]
      requests.push(body)
      const last = body.messages.at(-1)!
      const write = last.role === 'user' && JSON.stringify(last.content).includes('make a file')
      const delta = write
        ? {
            tool_calls: [{
              index: 0,
              id: 'write-id',
              function: { name: 'write', arguments: JSON.stringify({ path: 'note', content: 'from agent' }) },
            }],
          }
        : { content: `Done. ${credential}` }
      const event = JSON.stringify({ choices: [{ delta, finish_reason: write ? 'tool_calls' : 'stop' }] })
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
  async function write(sessionId: string, id: number) {
    send(id, 'session/prompt', { sessionId, prompt: [text('make a file')] })
    const call = (await next()).params.update
    expect(call).toMatchObject({ sessionUpdate: 'tool_call', title: 'write' })
    const update = (await next()).params.update
    expect(update).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'pending' })
    const permission = await next()
    expect(permission.method).toBe('session/request_permission')
    expect(permission.params.toolCall.toolCallId).toBe(call.toolCallId)
    expect(permission.params.toolCall.content[0].content.text).toContain('from agent')
    expect(permission.params.options.map((option: { kind: string }) => option.kind)).toEqual(['reject_once', 'allow_once'])
    return permission.id as string
  }
  return {
    input, cwd, next, send, decide, response, start, write, done, requests, file: join(cwd, 'note'),
    async [Symbol.asyncDispose]() {
      if (!input.writableEnded) input.end()
      await done
      output.end()
      await endpoint.stop(true)
      await rm(cwd, { recursive: true, force: true })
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

test('only the exact selected allow-once response can commit the requested write', async () => {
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
  decide(invalid, 'allow-always')
  await response(3)
  expect(existsSync(file)).toBeFalse()
  decide(await write(sessionId, 4), 'allow-once')
  const allowed = await response(4)
  expect(allowed.updates).toContainEqual(expect.objectContaining({ status: 'completed', sessionUpdate: 'tool_call_update' }))
  expect(await readFile(file, 'utf8')).toBe('from agent')
})

test('cancel, close and EOF interrupt outstanding permission requests; late approvals are inert', async () => {
  await using editor = await fixture()
  const sessionId = await editor.start()
  const { send, write, response, decide, file } = editor
  const key = await write(sessionId, 2)
  send(3, 'session/prompt', { sessionId, prompt: [text('overlap')] })
  expect((await response(3)).error.code).toBe(-32602)
  send(undefined, 'session/cancel', { sessionId })
  decide(key, 'allow-once')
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
