import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { Activity, HarnessRequest, Provider } from '../types.ts'
import { acp } from './acp.ts'
import { claude } from './claude.ts'
import { codex } from './codex.ts'
import { communicate, type Frame } from './process.ts'

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvQAAAAAElFTkSuQmCC'
function context(provider: Provider) {
  const frames: Frame[] = []
  const events: Activity[] = []
  const controller = new AbortController()
  const req: HarnessRequest = {
    cwd: tmpdir(),
    provider,
    model: 'custom',
    system: 'host rules',
    prompt: 'summarize 你好',
    signal: controller.signal,
    images: [{ mime: 'image/png', base64: pixel }],
    emit: (e) => events.push(e),
    approve: async () => false,
    mcp: { command: '/path with spaces/torque', args: ['tools'], env: { TOKEN: 'not-in-prose' } },
  }
  return {
    frames,
    events,
    req,
    controller,
    send: (value: Frame) => {
      frames.push(value)
    },
  }
}

test('Codex: only active-thread text, one-time denied grant, raw and saved image generations', async () => {
  const { req, events, frames, send } = context('codex')
  const cwd = await mkdtemp(join(tmpdir(), 'torque image '))
  try {
    req.cwd = cwd
    const wire = codex(req)
    await wire.receive({ id: 1, result: {} }, send)
    expect(frames.at(-1)?.params.config.mcp_servers.torque.env).toEqual(req.mcp.env)
    await wire.receive({ id: 2, result: { thread: { id: 't' } } }, send)
    expect(frames.at(-1)?.params.input[1].url).toBe(`data:image/png;base64,${pixel}`)
    await wire.receive({ id: 3, result: { turn: { id: 'n' } } }, send)
    expect(wire.cancel!()?.params).toEqual({ threadId: 't', turnId: 'n' })
    const notify = (method: string, params: Frame) =>
      wire.receive({ method, params: { threadId: 't', ...params } }, send)
    await notify('item/agentMessage/delta', { threadId: 'other', itemId: 'a', delta: 'unrelated' })
    await notify('item/agentMessage/delta', { itemId: 'b', delta: 'done' })
    await notify('item/completed', { item: { id: 'b', type: 'agentMessage', text: 'done' } })
    await wire.receive(
      { method: 'item/permissions/requestApproval', id: 10, params: { permissions: { network: { enabled: true } } } },
      send
    )
    expect(frames.at(-1)?.result).toEqual({ permissions: {}, scope: 'turn' })
    const savedPath = join(cwd, '生成.png')
    await writeFile(savedPath, Buffer.from(pixel, 'base64'))
    for (const item of [
      { id: 'i', result: pixel },
      { id: 'j', savedPath },
      { id: 'k', savedPath: import.meta.path },
    ]) {
      await notify('item/completed', { item: { type: 'imageGeneration', status: 'completed', ...item } })
    }
    expect(events.filter((e) => e.kind === 'text').map((e) => e.text)).toEqual(['done'])
    expect(events.filter((e) => e.kind === 'image').map((e) => e.id)).toEqual(['i', 'j'])
    expect(await notify('turn/completed', { turn: { id: 'n', status: 'completed' } })).toEqual([])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('Claude: reconcile partial and complete messages without dropping later tool results', async () => {
  const { req, events, frames, send } = context('claude')
  const wire = claude(req)
  for (const request_id of ['init', 'servers']) {
    await wire.receive({ type: 'control_response', response: { subtype: 'success', response: {}, request_id } }, send)
  }
  expect(JSON.stringify(frames.at(-1))).not.toContain('not-in-prose')
  expect(frames.at(-1)?.message.content[0].source.data).toBe(pixel)
  for (const event of [
    { type: 'message_start', message: { id: 'a' } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'One' } },
  ]) {
    await wire.receive({ type: 'stream_event', event }, send)
  }
  await wire.receive(
    {
      type: 'assistant',
      message: {
        id: 'a',
        content: [
          { type: 'text', text: 'One' },
          { type: 'tool_use', name: 'Edit', id: 't' },
        ],
      },
    },
    send
  )
  await wire.receive(
    { type: 'control_request', request_id: 'p', request: { subtype: 'can_use_tool', tool_name: 'Edit', input: {} } },
    send
  )
  expect(frames.at(-1)?.response.response.behavior).toBe('deny')
  await wire.receive(
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'denied' }] } },
    send
  )
  await wire.receive({ type: 'assistant', message: { id: 'b', content: [{ type: 'text', text: 'Two' }] } }, send)
  await wire.receive({ type: 'result', subtype: 'success', result: 'Two' }, send)
  expect(events.map((e) => [e.kind, e.text])).toEqual([
    ['text', 'One'],
    ['tool', ''],
    ['result', 'denied'],
    ['text', 'Two'],
  ])
})

test('ACP: custom model, per-session MCP, one-time permission only, partial result and native image', async () => {
  const { req, events, frames, send } = context('agy')
  req.approve = async () => true
  const wire = acp(req.cwd, req)
  await wire.receive(
    { id: 1, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } },
    send
  )
  expect(frames.at(-1)?.params.mcpServers[0].env).toEqual([{ name: 'TOKEN', value: 'not-in-prose' }])
  const sessionId = 'active'
  await wire.receive({ id: 2, result: { sessionId, configOptions: [{ id: 'model' }] } }, send)
  expect(frames.at(-1)?.params.value).toBe('custom')
  await wire.receive({ id: 3, result: {} }, send)
  expect(JSON.stringify(frames.at(-1))).not.toContain('not-in-prose')
  const toolCall = { title: 'Change', toolCallId: 'edit' }
  const options = [
    { kind: 'allow_always', optionId: 'permanent' },
    { kind: 'allow_once', optionId: 'once' },
  ]
  await wire.receive({ id: 44, method: 'session/request_permission', params: { sessionId, toolCall, options } }, send)
  expect(frames.at(-1)?.result.outcome).toEqual({ outcome: 'selected', optionId: 'once' })
  for (const update of [
    { sessionUpdate: 'tool_call', ...toolCall },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'edit',
      content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
    },
    { sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed' },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: pixel, mimeType: 'image/png' } },
  ])
    await wire.receive({ method: 'session/update', params: { sessionId, update } }, send)
  expect(events.map((e) => e.kind)).toEqual(['tool', 'result', 'image'])
  expect(events[1].text).toBe('ok')
})

test('model discovery follows Codex cursors and ACP groups, without starting a turn', async () => {
  const { frames, send } = context('codex')
  const server = codex()
  await server.receive({ id: 1, result: {} }, send)
  await server.receive(
    { id: 2, result: { data: [{ model: 'hidden', hidden: true }, { model: 'first' }], nextCursor: 'cursor' } },
    send
  )
  expect(frames.at(-1)?.params.cursor).toBe('cursor')
  expect(await server.receive({ id: 2, result: { data: [{ id: 'second' }] } }, send)).toEqual(['first', 'second'])
  const catalog = acp(tmpdir())
  const configOptions = [{ id: 'model', options: [{ group: 'g', options: [{ value: 'nested' }] }] }]
  expect(await catalog.receive({ id: 2, result: { sessionId: 's', configOptions } }, send)).toEqual(['nested'])
  expect(frames.some((f) => ['turn/start', 'session/prompt'].includes(f.method))).toBe(false)
})

test('tool output and approval previews redact environment secrets', async () => {
  const { req, events, send } = context('claude')
  const wire = claude(req)
  let preview = ''
  req.approve = async (_, detail) => {
    preview = detail
    return false
  }
  const input = { command: 'echo not-in-prose' }
  await wire.receive(
    { type: 'control_request', request_id: 'p', request: { subtype: 'can_use_tool', tool_name: 'Bash', input } },
    send
  )
  await wire.receive(
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Bash', input }] } },
    send
  )
  await wire.receive(
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: 'not-in-prose' }] } },
    send
  )
  expect(preview).toContain('echo [redacted]')
  expect(events.map((e) => e.text)).toEqual([preview, '[redacted]'])
})

test('stdio decodes fragmented UTF-8 and cancels even while waiting on a permission', async () => {
  const { req, controller, events } = context('agy')
  const code = `const buf = Buffer.from(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'x',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'你好'}}}})+'\\n');
    const i=buf.indexOf('你')+1;
    for await (const line of console) {
      const {method}=JSON.parse(line);
      if(method==='initialize') process.stdout.write(JSON.stringify({jsonrpc:'2.0', id:1, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}}}})+'\\n');
      if(method==='session/new') process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:2,result:{sessionId:'x'}})+'\\n');
      if(method==='session/set_model') process.stdout.write(Buffer.concat([Buffer.from(JSON.stringify({jsonrpc:'2.0',id:3,result:{}})+'\\n'), buf.subarray(0,i)]));
      if(method==='session/prompt') {
        process.stdout.write(buf.subarray(i));
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/request_permission',id:5,params:{sessionId:'x',toolCall:{title:'Write',toolCallId:'a'},options:[{kind:'allow_once',optionId:'a'}]}})+'\\n');
      }
    }`
  req.approve = () => {
    controller.abort()
    return new Promise(() => {})
  }
  await expect(communicate([process.execPath, '-e', code], req.cwd, acp(req.cwd, req), req)).rejects.toMatchObject({
    name: 'AbortError',
  })
  expect(events.map((e) => e.text)).toEqual(['你好'])
})
