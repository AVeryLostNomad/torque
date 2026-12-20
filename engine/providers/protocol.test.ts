import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { Activity, HarnessRequest, Provider } from '../types.ts'
import { acp } from './acp.ts'
import { claude } from './claude.ts'
import { codex, codexModels } from './codex.ts'
import { communicate, peerRow, type Frame } from './process.ts'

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
    {
      id: 2,
      result: {
        data: [
          { model: 'hidden', hidden: true },
          {
            model: 'first',
            displayName: 'First',
            description: 'Most capable.',
            isDefault: true,
            defaultReasoningEffort: 'medium',
            // As Codex lists them: out of order, with ways of working that are no reasoning level.
            supportedReasoningEfforts: ['xhigh', 'low', 'ultra', 'medium', 'persistent', 'high'].map(
              (reasoningEffort) => ({ reasoningEffort, description: '' })
            ),
          },
        ],
        nextCursor: 'cursor',
      },
    },
    send
  )
  expect(frames.at(-1)?.params.cursor).toBe('cursor')
  // Levels lowest first, then the ways of working as Codex ordered them.
  const levels = { efforts: ['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent'], effort: 'medium' }
  const none = { efforts: [], effort: '' }
  expect(
    await server.receive({ id: 2, result: { data: [{ id: 'second', defaultReasoningEffort: 'high' }] } }, send)
  ).toEqual([
    { id: 'default', name: 'Default', detail: 'First', ...levels },
    { id: 'first', name: 'First', detail: 'Most capable.', ...levels },
    { id: 'second', name: 'second', detail: '', ...none },
  ])
  const catalog = acp(tmpdir())
  const nested = { value: 'nested', name: 'Nested', description: 'In a group.' }
  const thinking = {
    id: 'thought_level',
    currentValue: 'think-extra',
    // Antigravity's own names; "None" is not a level a turn can be sent with.
    options: ['None', 'Low', 'Medium', 'High', 'Extra', 'Max'].map((name) => ({
      value: `think-${name.toLowerCase()}`,
      name,
    })),
  }
  const configOptions = [{ id: 'model', options: [{ group: 'g', options: [nested] }, { value: 'flat' }] }, thinking]
  const offered = { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], effort: 'xhigh' }
  expect(await catalog.receive({ id: 2, result: { sessionId: 's', configOptions } }, send)).toEqual([
    { id: 'nested', name: 'Nested', detail: 'In a group.', ...offered },
    { id: 'flat', name: 'flat', detail: '', ...offered },
  ])
  const legacy = { sessionId: 's', models: { availableModels: [{ modelId: 'm', name: 'M' }] } }
  expect(await acp(tmpdir()).receive({ id: 2, result: legacy }, send)).toEqual([
    { id: 'm', name: 'M', detail: '', ...none },
  ])
  expect(frames.some((f) => ['turn/start', 'session/prompt'].includes(f.method))).toBe(false)
})

// What `model/list` of codex-cli 0.179.0 answers for its newest model, then a
// made-up one whose only tier is of another kind.
const recorded = [
  {
    id: 'gpt-6.3-astra',
    model: 'gpt-6.3-astra',
    displayName: 'GPT-6.3-Astra',
    description: 'Our most capable and intuitive model.',
    hidden: false,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
      { reasoningEffort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
      { reasoningEffort: 'high', description: 'Greater reasoning depth for complex problems' },
      { reasoningEffort: 'xhigh', description: 'Extra high reasoning depth for complex problems' },
      { reasoningEffort: 'max', description: 'Maximum reasoning depth for the hardest problems' },
      { reasoningEffort: 'ultra', description: 'Maximum reasoning with automatic task delegation' },
      { reasoningEffort: 'persistent', description: 'Keep working on long-running tasks' },
    ],
    defaultReasoningEffort: 'medium',
    additionalSpeedTiers: ['fast'],
    serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed, increased usage' }],
    defaultServiceTier: null,
    isDefault: true,
  },
  {
    id: 'small',
    model: 'small',
    displayName: 'Small',
    description: 'Small and quick.',
    hidden: false,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Fast responses with lighter reasoning' },
      { reasoningEffort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
    ],
    defaultReasoningEffort: 'medium',
    additionalSpeedTiers: [],
    serviceTiers: [{ id: 'flex', name: 'Flex', description: 'Slower, cheaper' }],
    defaultServiceTier: null,
    isDefault: false,
  },
]

test('Codex rows offer its ways of working after the levels, each with its own line, and its fast tier', () => {
  const [standard, astra, small] = codexModels(recorded)
  expect(astra).toMatchObject({
    id: 'gpt-6.3-astra',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    effort: 'medium',
    fast: { id: 'priority', detail: '2x speed, increased usage' },
  })
  expect(astra.hints).toMatchObject({
    medium: 'Balances speed and reasoning depth for everyday tasks',
    ultra: 'Maximum reasoning with automatic task delegation',
    persistent: 'Keep working on long-running tasks',
  })
  // `default` is the plan's model under another name: it takes what that model takes.
  expect(standard).toEqual({ ...astra, id: 'default', name: 'Default', detail: 'GPT-6.3-Astra' })
  // No tier called Fast, no bolt; a tier of another kind is not offered as one.
  expect(small.efforts).toEqual(['low', 'medium'])
  expect(small.fast).toBeUndefined()
  // Another device is told the ways of working beside the levels: a version
  // from before them refuses a list that names an effort it does not know.
  const told = peerRow(astra)
  expect(told.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  expect(told.modes).toEqual(['ultra', 'persistent'])
  expect(told).toMatchObject({ id: astra.id, effort: 'medium', hints: astra.hints, fast: astra.fast })
  // A word that could not be sent back as an effort is not offered.
  const odd = { model: 'odd', supportedReasoningEfforts: [{ reasoningEffort: 'Deep Think!' }, { reasoningEffort: 7 }] }
  expect(codexModels([odd, null])).toEqual([{ id: 'odd', name: 'odd', detail: '', efforts: [], effort: '' }])
})

test('a chosen effort reaches Codex with the turn and Antigravity as its thinking level', async () => {
  const { req, frames, send } = context('codex')
  const start = async (extra: Partial<HarnessRequest>) => {
    const wire = codex({ ...req, ...extra })
    frames.length = 0
    await wire.receive({ id: 1, result: {} }, send)
    await wire.receive({ id: 2, result: { thread: { id: 't' } } }, send)
    const sent = (method: string) => JSON.parse(JSON.stringify(frames.find((f) => f.method === method)!.params))
    return { wire, thread: sent('thread/start'), turn: sent('turn/start') }
  }
  const turn = async (effort: HarnessRequest['effort']) => (await start({ effort })).turn
  expect((await turn('xhigh')).effort).toBe('xhigh')
  // A way of working is sent the same way, under Codex's own word for it.
  expect((await turn('persistent')).effort).toBe('persistent')
  // Nothing is sent for the default, so Codex keeps its own.
  expect('effort' in (await turn(''))).toBe(false)
  // The faster tier belongs to the thread the turn runs in; without it Codex keeps the standard one.
  const fast = await start({ fast: 'priority', effort: 'persistent' })
  expect(fast.thread.serviceTier).toBe('priority')
  expect(fast.turn.effort).toBe('persistent')
  expect('serviceTier' in (await start({})).thread).toBe(false)
  // Limits Codex reports while the turn runs are handed on, whichever thread is active.
  const limits: unknown[] = []
  const running = await start({ limits: (snapshot) => limits.push(snapshot) })
  const update = { limitId: 'codex', primary: { usedPercent: 12 } }
  await running.wire.receive({ method: 'account/rateLimits/updated', params: { rateLimits: update } }, send)
  expect(limits).toEqual([update])

  const agy = context('agy')
  const thinking = {
    id: 'thought_level',
    options: [
      { value: 'think-low', name: 'Low' },
      { value: 'think-extra', name: 'Extra' },
    ],
  }
  const session = { sessionId: 's', configOptions: [{ id: 'model' }, thinking] }
  const setup = async (effort: HarnessRequest['effort'], model: string, answers: Frame[]) => {
    const wire = acp(agy.req.cwd, { ...agy.req, effort, model })
    agy.frames.length = 0
    await wire.receive(
      { id: 1, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } },
      agy.send
    )
    await wire.receive({ id: 2, result: session }, agy.send)
    for (const answer of answers) await wire.receive(answer, agy.send)
    return agy.frames.slice(1).map((f) => [f.method, f.params.configId, f.params.value])
  }
  // The model first: it decides which levels there are.
  expect(
    await setup('xhigh', 'custom', [
      { id: 3, result: {} },
      { id: 6, result: {} },
    ])
  ).toEqual([
    ['session/set_config_option', 'model', 'custom'],
    ['session/set_config_option', 'thought_level', 'think-extra'],
    ['session/prompt', undefined, undefined],
  ])
  expect(await setup('', 'default', [])).toEqual([['session/prompt', undefined, undefined]])
  // A model that no longer offers the level stops the turn instead of thinking at another.
  const fewer = {
    id: 3,
    result: { configOptions: [{ id: 'model' }, { ...thinking, options: thinking.options.slice(0, 1) }] },
  }
  await expect(setup('xhigh', 'small', [fewer])).rejects.toThrow('does not offer xhigh thinking')
})

test('Claude discovery names models and pins each alias to the version it resolves to', async () => {
  const { send } = context('claude')
  const listed = [
    {
      value: 'default',
      resolvedModel: 'claude-sonnet-5-5',
      displayName: 'Default (recommended)',
      description: 'Sonnet 5.5',
      supportsEffort: true,
      supportedEffortLevels: ['max', 'low', 'high'],
    },
    // A word that is no level is not offered, and neither is a fast mode a
    // turn cannot be started in.
    {
      value: 'opus',
      resolvedModel: 'claude-opus-5-5',
      displayName: 'Opus 5.5',
      description: 'For complex work',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'ultra', 'xhigh'],
      supportsFastMode: true,
    },
    // Levels are listed, but the model says it has no effort control.
    {
      value: 'sonnet',
      resolvedModel: 'claude-sonnet-5-5',
      displayName: 'Sonnet 5.5',
      description: 'Efficient',
      supportsEffort: false,
      supportedEffortLevels: ['low'],
    },
    { value: 'claude-opus-5-5', displayName: 'Opus 5.5 (pinned)', description: 'Listed twice' },
    { value: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'Fastest' },
    { value: 'bare' },
  ]
  let account = ''
  const wire = claude(undefined, (name) => (account = name))
  const response = { models: listed, account: { email: 'dev@example.invalid', organization: 'Example' } }
  expect(
    await wire.receive(
      { type: 'control_response', response: { subtype: 'success', request_id: 'init', response } },
      send
    )
  ).toEqual([
    { id: 'default', name: 'Default (recommended)', detail: 'Sonnet 5.5', efforts: ['low', 'high', 'max'], effort: '' },
    { id: 'claude-opus-5-5', name: 'Opus 5.5', detail: 'For complex work', efforts: ['low', 'xhigh'], effort: '' },
    { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', detail: 'Efficient', efforts: [], effort: '' },
    { id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', detail: 'Fastest', efforts: [], effort: '' },
    { id: 'bare', name: 'bare', detail: '', efforts: [], effort: '' },
  ])
  expect(account).toBe('dev@example.invalid')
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
