import { afterEach, expect, test } from 'bun:test'
import type { Completion, ModelRequest } from './contracts.ts'
import { resolveModel, saveCloudSetting, validateEndpoint } from './models.ts'
import { complete } from './models/complete.ts'
import { events } from './models/http.ts'

const servers: Bun.Server<undefined>[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
})

const key = 'fixture-only-key'
const image = { mime: 'image/png', base64: 'aW1hZ2U=' }
const system = 'Use the provided tools.'
function turn(previous?: Completion) {
  const deltas: string[] = []
  const controller = new AbortController()
  const req: ModelRequest = {
    system,
    messages: [{ role: 'user', text: 'Inspect this', images: [image] }],
    tools: [
      {
        name: 'read',
        description: 'Read a file',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      },
    ],
    signal: controller.signal,
    delta: (s) => deltas.push(s),
  }
  if (previous) {
    req.messages.push({ role: 'assistant', text: previous.text, calls: previous.calls, reasoning: previous.reasoning })
    for (const { name, id } of previous.calls) req.messages.push({ role: 'tool', id, name, image, text: 'Result' })
  }
  return { req, controller, deltas }
}

function serve(...responses: Response[]) {
  const requests: { url: string; headers: Headers; body: unknown }[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      requests.push({
        url: url.pathname + url.search,
        headers: req.headers,
        body: req.method === 'POST' ? await req.json() : null,
      })
      return responses.shift() ?? new Response('Unexpected request', { status: 500 })
    },
  })
  servers.push(server)
  const base = `${server.url.origin}/v1`
  return { base, requests, env: { OPENAI_BASE_URL: base, OPENAI_API_KEY: key } }
}

function sse(...events: unknown[]) {
  const text =
    ': hello\r\n\r\n' +
    events.map((item) => `data: ${typeof item === 'string' ? item : JSON.stringify(item)}\r\n\r\n`).join('')
  return new Response(text, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}
const answer = { choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }] }

test('catalogue context windows apply to explicit model choices only on their own endpoint', async () => {
  const name = 'team/model'
  const a = serve(Response.json({ data: [{ id: name, context_length: 8192 }] }))
  const b = serve(Response.json({ data: [{ id: name, max_model_len: 65536 }] }))
  expect((await resolveModel('default', a.env)).context).toBe(8192)
  expect((await resolveModel('default', b.env)).context).toBe(65536)
  expect((await resolveModel(`openai/${name}`, a.env)).context).toBe(8192)
  expect(a.requests.map((r) => r.url)).toEqual(['/v1/models'])
})

test('custom discovery, parallel fragmented calls, trailing usage, media ordering and JSON follow-up', async () => {
  const { env, requests } = serve(
    Response.json({ data: [{ id: 'text-embedding-3' }, { id: 'team/agent:latest' }] }),
    sse(
      {
        choices: [
          {
            delta: {
              content: 'Reading π',
              reasoning_content: 'private',
              reasoning_details: [{ type: 'reasoning.encrypted', data: 'part' }],
            },
          },
        ],
      },
      { choices: [{ delta: { reasoning_details: [{ type: 'reasoning.encrypted', data: 'two' }] } }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'a', function: { name: 'read', arguments: '{"path":' } },
                { index: 1, id: 'b', function: { name: 'read', arguments: '{"path":"b' } },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 1, function: { arguments: '"}' } },
                { index: 0, function: { arguments: '"a"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
      {
        choices: [],
        usage: { prompt_tokens: 7, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 }, cost: 0.02 },
      },
      '[DONE]'
    ),
    Response.json(answer)
  )
  const model = await resolveModel('default', env)
  expect(model.name).toBe('openai/team/agent:latest')
  const first = turn()
  const result = await model.complete(first.req)
  expect(first.deltas).toEqual(['Reading π'])
  expect(result.calls.map((c) => c.args)).toEqual([{ path: 'a' }, { path: 'b' }])
  expect(result.usage).toEqual({ input: 7, output: 5, cached: 3, cost: 0.02 })
  const next = turn(result)
  expect((await model.complete(next.req)).text).toBe('Done.')
  expect(next.deltas).toEqual(['Done.'])
  expect(requests.map((r) => r.url)).toEqual(['/v1/models', '/v1/chat/completions', '/v1/chat/completions'])
  expect(requests[0].headers.get('authorization')).toBe(`Bearer ${key}`)
  const url = { image_url: { url: `data:image/png;base64,${image.base64}` } }
  expect(requests[2].body).toMatchObject({
    model: 'team/agent:latest',
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: [{ text: 'Inspect this' }, url] },
      {
        role: 'assistant',
        reasoning_content: 'private',
        reasoning_details: [{ type: 'reasoning.encrypted', data: 'parttwo' }],
        tool_calls: [{ id: 'a' }, { id: 'b' }],
      },
      { role: 'tool', tool_call_id: 'a' },
      { role: 'tool', tool_call_id: 'b' },
      { role: 'user', content: [{ type: 'text' }, url, { type: 'text' }, url] },
    ],
  })
})

test('Anthropic merges usage, signs thinking blocks and replays image tool results', async () => {
  const { base, requests } = serve(
    sse(
      {
        type: 'message_start',
        message: { usage: { input_tokens: 5, cache_read_input_tokens: 8, cache_creation_input_tokens: 2 } },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'not visible' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't', name: 'read', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a"}' } },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 11 } },
      { type: 'message_stop' }
    ),
    Response.json({ content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' })
  )
  const e = { id: 'anthropic', api: 'anthropic' as const, base, key }
  const first = turn()
  const result = await complete(e, 'claude-sonnet-4-6', first.req)
  expect(first.deltas).toEqual([])
  expect(result.usage).toEqual({ input: 15, output: 11, cached: 8 })
  expect((await complete(e, 'claude-sonnet-4-6', turn(result).req)).text).toBe('Done.')
  expect(requests[1].url).toBe('/v1/messages')
  expect(requests[1].headers.get('x-api-key')).toBe(key)
  expect(requests[1].body).toMatchObject({
    messages: [
      { role: 'user' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', signature: 'sig' },
          { type: 'tool_use', input: { path: 'a' } },
        ],
      },
      {
        role: 'user',
        content: [{ tool_use_id: 't', content: [{ text: 'Result' }, { source: { data: image.base64 } }] }],
      },
    ],
  })
})

test('Gemini thought signatures and function responses survive parallel multimodal turns', async () => {
  const { base, requests } = serve(
    sse(
      { candidates: [{ content: { parts: [{ thought: true, text: 'secret' }, { text: 'Look' }] } }] },
      {
        candidates: [
          {
            content: {
              parts: [
                { functionCall: { name: 'read', args: { path: 'a' } }, thoughtSignature: 'signed' },
                { functionCall: { name: 'read', args: { path: 'b' } } },
              ],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 2 },
      }
    ),
    Response.json({ candidates: [{ content: { parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }] })
  )
  const e = { id: 'google', api: 'google' as const, base, key }
  const first = turn()
  const result = await complete(e, 'gemini-3.5-flash', first.req)
  expect(first.deltas).toEqual(['Look'])
  expect(result.usage).toMatchObject({ input: 10, output: 7 })
  expect(result.calls[0].id).not.toEqual(result.calls[1].id)
  expect((await complete(e, 'gemini-3.5-flash', turn(result).req)).text).toBe('Done.')
  expect(requests[1].url).toBe('/v1/models/gemini-3.5-flash:streamGenerateContent?alt=sse')
  expect(requests[1].headers.get('x-goog-api-key')).toBe(key)
  const inline = { inlineData: { data: image.base64, mimeType: image.mime } }
  expect(requests[1].body).toMatchObject({
    contents: [
      { role: 'user', parts: [{ text: 'Inspect this' }, inline] },
      {
        role: 'model',
        parts: [{ text: 'Look' }, { thoughtSignature: 'signed' }, { functionCall: { args: { path: 'b' } } }],
      },
      { role: 'user', parts: result.calls.map((call) => ({ functionResponse: { id: call.id, parts: [inline] } })) },
    ],
  })
})

test('Responses stream reconciles completed output without double-emitting text or calls', async () => {
  const call = { type: 'function_call', call_id: 'call_a', name: 'read', arguments: '' }
  const { base, requests } = serve(
    sse(
      { type: 'response.output_text.delta', delta: 'Look' },
      { type: 'response.output_item.added', output_index: 1, item: call },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"path":"a"}' },
      {
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [
            { type: 'message', content: [{ type: 'output_text', text: 'Look' }] },
            { ...call, arguments: '{"path":"a"}' },
          ],
        },
      }
    ),
    Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }],
    })
  )
  const model = await resolveModel('openai/gpt-5-mini', {
    OPENAI_BASE_URL: base,
    OPENAI_FORMAT: 'responses',
    OPENAI_API_KEY: key,
  })
  const first = turn()
  const result = await model.complete(first.req)
  expect(first.deltas).toEqual(['Look'])
  expect(result.calls).toMatchObject([{ id: 'call_a', name: 'read', args: { path: 'a' } }])
  expect((await model.complete(turn(result).req)).text).toBe('Done.')
  expect(requests.map(({ url }) => url)).toEqual(['/v1/responses', '/v1/responses'])
  expect(requests[1].body).toMatchObject({
    store: false,
    input: [
      { role: 'user' },
      { role: 'assistant' },
      { call_id: 'call_a' },
      { type: 'function_call_output', call_id: 'call_a' },
    ],
  })
})

test('SSE decoder joins split Unicode, split CRLF and multiline data, including a final unterminated event', async () => {
  const bytes = new TextEncoder().encode(
    ':ping\r\nevent: chunk\r\ndata: {"text":\r\ndata: "读"}\r\n\r\ndata: {"end":true}'
  )
  const response = new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.subarray(i, i + 1))
        controller.close()
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } }
  )
  const result = []
  for await (const frame of events(response, new AbortController().signal)) result.push(frame)
  expect(result).toEqual([{ text: '读' }, { end: true }])
})

test('gateway IDs keep nested names and local model tags do not inherit a cloud key', async () => {
  const env = { OPENROUTER_API_KEY: key, OPENAI_MODEL: 'other' }
  const gateway = await resolveModel('openrouter/team/model:fast', env)
  expect(gateway.name).toBe('openrouter/team/model:fast')
  expect((await resolveModel('lm-studio/local/test', env)).name).toBe('lmstudio/local/test')
  expect((await resolveModel('ollama/qwen3:8b', {})).name).toBe('ollama/qwen3:8b')
  await expect(resolveModel('openrouter/team/../test', env)).rejects.toThrow('Invalid model')
  await expect(resolveModel(`openrouter/${key}`, env)).rejects.toThrow('Invalid model')
})

test('cloud settings cannot redirect credentials; switching Azure resources forgets the old deployment and credential', async () => {
  const env: Record<string, string> = {
    AZURE_OPENAI_RESOURCE: 'first',
    AZURE_OPENAI_DEPLOYMENT: 'prod-chat',
    AZURE_OPENAI_API_KEY: key,
  }
  expect((await resolveModel('default', env)).name).toBe('azure/prod-chat')
  expect(() => saveCloudSetting(env, 'AZURE_OPENAI_RESOURCE', 'example.com/')).toThrow('RESOURCE')
  expect((await resolveModel('azure/other', env)).name).toBe('azure/other')
  saveCloudSetting(env, 'AZURE_OPENAI_RESOURCE', 'second')
  expect(env).toEqual({ AZURE_OPENAI_RESOURCE: 'second' })
  await expect(resolveModel('azure/other', env)).rejects.toThrow('AZURE_OPENAI_API_KEY')
  await expect(
    resolveModel('bedrock/llama', { AWS_REGION: 'xx-test-1.invalid/', AWS_BEARER_TOKEN_BEDROCK: key })
  ).rejects.toThrow('AWS_REGION')
  await expect(
    resolveModel('vertex/gemini', {
      GOOGLE_CLOUD_LOCATION: 'global/..',
      GOOGLE_CLOUD_PROJECT: 'torque-demo',
      GOOGLE_CLOUD_ACCESS_TOKEN: key,
    })
  ).rejects.toThrow('GOOGLE_CLOUD_LOCATION')
  expect((await resolveModel('bedrock/openai.gpt-oss-20b', { AWS_BEARER_TOKEN_BEDROCK: key })).name).toBe(
    'bedrock/openai.gpt-oss-20b'
  )
  expect(
    (
      await resolveModel('vertex/gemini-2.5-pro', {
        GOOGLE_CLOUD_PROJECT: 'torque-demo',
        GOOGLE_CLOUD_ACCESS_TOKEN: key,
      })
    ).name
  ).toBe('vertex/gemini-2.5-pro')
})

test('invalid endpoints and missing keys fail closed; changing custom endpoints never reuses credentials', async () => {
  for (const base of [
    'http://example.com',
    'http://localhost.evil.test',
    'https://user@host',
    'https://:@host',
    'https://host?',
    'https://host#',
    'file:///test',
    'https://host/path?key=secret',
  ]) {
    expect(() => validateEndpoint(base)).toThrow('HTTPS')
  }
  expect(validateEndpoint('http://[::1]:8080/v1/')).toBe('http://[::1]:8080/v1')
  await expect(
    resolveModel('openai/test', { OPENAI_BASE_URL: 'https://provider.test/v1', GROQ_API_KEY: key })
  ).rejects.toThrow('OPENAI_API_KEY')
  await expect(resolveModel('google/test', { OPENAI_API_KEY: key })).rejects.toThrow('GEMINI_API_KEY')
  await expect(resolveModel('https://host', { OPENAI_API_KEY: key })).rejects.toThrow('Unknown model provider')
  const first = serve(Response.json(answer))
  const next = serve(Response.json(answer))
  await (await resolveModel('openai/test', first.env)).complete(turn().req)
  await (
    await resolveModel('default', { OPENAI_MODEL: 'test', OPENAI_BASE_URL: next.base, ANTHROPIC_API_KEY: key })
  ).complete(turn().req)
  expect(first.requests[0].headers.get('authorization')).toBe(`Bearer ${key}`)
  expect(next.requests[0].headers.has('authorization')).toBe(false)
})

test('redirects, error bodies and broken streams cannot leak keys or execute partial calls', async () => {
  const other = serve()
  const partial = { choices: [{ delta: { tool_calls: [{ id: 't', function: { name: 'read', arguments: '{}' } }] } }] }
  const { env } = serve(
    Response.redirect(other.base, 307),
    new Response(key, { status: 401 }),
    Response.json({ error: { code: 'context_length_exceeded', message: key } }, { status: 400 }),
    sse({ error: { message: key } }),
    sse(partial),
    sse(partial, { choices: [{ finish_reason: 'length' }] })
  )
  const model = await resolveModel('openai/test', env)
  for (const expected of ['Redirect refused', '401', 'context length', 'provider reported', 'ended before']) {
    const error = await model.complete(turn().req).catch((e: unknown) => String(e))
    expect(error).toContain(expected)
    expect(error).not.toContain(key)
  }
  expect(other.requests).toHaveLength(0)
  expect(await model.complete(turn().req)).toMatchObject({ truncated: true, calls: [] })
})

test('aborting before and during delivery stops further text and model requests', async () => {
  const { env, requests } = serve(
    sse(...['one', 'two'].map((content) => ({ choices: [{ delta: { content } }] })), '[DONE]')
  )
  const model = await resolveModel('openai/test', env)
  const { req, controller, deltas } = turn()
  req.delta = (s) => {
    deltas.push(s)
    controller.abort()
  }
  await expect(model.complete(req)).rejects.toThrow('abort')
  await expect(model.complete(req)).rejects.toThrow('abort')
  expect(deltas).toEqual(['one'])
  expect(requests).toHaveLength(1)
})
