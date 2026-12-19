import { expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DirectRequest, Toolbox } from './contracts.ts'
import { extensionTools } from './extensions.ts'

async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'torque extensions '))
  const controller = new AbortController()
  const events: string[] = []
  const approvals: string[] = []
  const req: DirectRequest = {
    provider: 'omp',
    images: [],
    model: 'fixture',
    system: '',
    prompt: '',
    cwd,
    signal: controller.signal,
    emit: (event) => events.push(event.text),
    mcp: { command: '', args: [], env: {} },
    approve: async (title, detail) => {
      approvals.push(`${title} ${detail}`)
      return true
    },
    env: {
      FIRECRAWL_API_KEY: 'fixture-firecrawl',
      OPENAI_API_KEY: 'fixture-openai',
      GH_TOKEN: 'fixture-github',
    },
  }
  let box: Toolbox
  return {
    req,
    cwd,
    approvals,
    events,
    controller,
    async start() {
      box = await extensionTools(req)
      return box
    },
    run(name: string, args: unknown) {
      const tool = box.tools.find((tool) => tool.name === name)
      if (!tool) throw Error(`Missing ${name}: ${events.join('; ')}`)
      return tool.run(args)
    },
    async [Symbol.asyncDispose]() {
      try {
        await box?.close?.()
      } finally {
        await rm(cwd, { recursive: true, force: true })
      }
    },
  }
}

function exchange(...responses: Response[]) {
  const requests: Request[] = []
  const host: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } = globalThis
  const mock = spyOn(host, 'fetch').mockImplementation(async (input, init) => {
    requests.push(new Request(input, init))
    const response = responses.shift()
    if (!response) throw Error('Unexpected request')
    return response
  })
  return { requests, [Symbol.dispose]: () => mock.mockRestore() }
}

const server = `
import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} } }
    : method === 'tools/list' ? { tools: [{ name: 'echo', inputSchema: { type: 'object', properties: { value: { type: 'string' } } } }] }
    : { content: [{ type: 'text', text: params.name + ':' + params.arguments.value + ':' + (process.env.FIXTURE_SECRET || 'isolated') + ':' + process.pid }] }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
}`

test('project stdio MCP performs a real round trip with isolated env and terminates on abort', async () => {
  await using f = await fixture()
  await writeFile(join(f.cwd, '.env.local'), 'FIXTURE_SECRET=not-inherited\n')
  await writeFile(join(f.cwd, 'fixture.mjs'), server)
  const config = { command: process.execPath, args: ['fixture.mjs'] }
  await writeFile(join(f.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { local: config } }))
  const box = await f.start()
  const { text } = await f.run('mcp__local__echo', { value: 'hello' })
  expect(text).toMatch(/^echo:hello:isolated:\d+$/)
  expect(f.approvals[0]).toContain('fixture.mjs')
  expect(f.approvals[1]).toContain('hello')
  f.controller.abort()
  await box.close?.()
  expect(() => process.kill(Number(text.split(':').at(-1)), 0)).toThrow()
})

test('Codex and OpenCode project servers keep disabled and credentialed entries out of approval and dispatch', async () => {
  await using f = await fixture()
  await mkdir(join(f.cwd, '.codex'))
  await writeFile(join(f.cwd, 'fixture.mjs'), server)
  await writeFile(
    join(f.cwd, '.codex/config.toml'),
    `[mcp_servers.from_codex]
command=${JSON.stringify(process.execPath)}
args=["fixture.mjs"]
enabled=true
[mcp_servers.off]
command="missing"
enabled=false
[mcp_servers.private]
url="https://example.org/"
bearer_token_env_var="SHOULD_NOT_LOAD"`
  )
  await writeFile(
    join(f.cwd, 'opencode.jsonc'),
    `{ // editor settings
    "mcp":{"from_open":{"type":"local","command":[${JSON.stringify(process.execPath)},"fixture.mjs"]},"off2":{"type":"remote","enabled":false,"url":"https://example.org"}}}`
  )
  await f.start()
  expect(f.approvals).toHaveLength(2)
  expect(f.approvals.join(' ') + f.events.join(' ')).not.toMatch(/SHOULD_NOT_LOAD|missing|https:\/\/example/)
  for (const name of ['from_codex', 'from_open'])
    expect((await f.run(`mcp__${name}__echo`, { value: name })).text).toContain(`echo:${name}:isolated:`)
})
test('Streamable HTTP negotiates a session, reads SSE, gates individual tools and ends the session', async () => {
  await using f = await fixture()
  const calls: string[] = []
  const api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.method === 'DELETE') {
        calls.push(`delete:${req.headers.get('mcp-session-id')}`)
        return new Response(null, { status: 204 })
      }
      const { method, id, params } = (await req.json()) as { method: string; id: number; params: { name?: string } }
      calls.push(method)
      if (req.headers.has('authorization')) return new Response(null, { status: 401 })
      if (method === 'initialize')
        return Response.json(
          { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } },
          { headers: { 'Mcp-Session-Id': 'fixture' } }
        )
      if (req.headers.get('mcp-session-id') !== 'fixture' || req.headers.get('mcp-protocol-version') !== '2025-06-18')
        return new Response(null, { status: 400 })
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (method === 'tools/list')
        return Response.json({
          jsonrpc: '2.0',
          id,
          result: { tools: [{ name: 'get.data', inputSchema: { type: 'object' } }] },
        })
      const result = { structuredContent: { name: params.name } }
      return new Response(`: hello\r\n\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\r\n\r\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
  })
  try {
    await mkdir(join(f.cwd, '.torque'))
    const config = { servers: { remote: { type: 'http', url: api.url.href } } }
    await writeFile(join(f.cwd, '.torque/mcp.json'), JSON.stringify(config))
    const box = await f.start()
    expect((await f.run('mcp__remote__get_data', {})).text).toBe('{"name":"get.data"}')
    f.req.approve = async () => false
    await expect(f.run('mcp__remote__get_data', {})).rejects.toThrow('denied')
    await box.close?.()
    expect(calls).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'delete:fixture'])
  } finally {
    await api.stop(true)
  }
})

test('denial prevents external requests, MCP discovery and GitHub commands; config secrets stay private', async () => {
  await using f = await fixture()
  using api = exchange()
  f.req.approve = async (title, detail) => {
    f.approvals.push(title + detail)
    return false
  }
  const mcpServers = {
    denied: { url: 'https://example.org/mcp' },
    private: { command: 'node', env: { KEY: 'do-not-share' } },
    interpolated: { command: 'node', args: ['${TEST_SECRET}'] },
  }
  await writeFile(join(f.cwd, '.mcp.json'), JSON.stringify({ mcpServers }))
  await f.start()
  expect(f.approvals).toHaveLength(1)
  await expect(
    f.run('github', { repo: 'org/repo', action: 'issue_comment', number: 3, body: '--body-file=.env' })
  ).rejects.toThrow('denied')
  await expect(f.run('generate_image', { prompt: 'A tree' })).rejects.toThrow('denied')
  await expect(f.run('web_search', { query: 'data' })).rejects.toThrow('denied')
  expect(f.approvals.join(' ')).toContain('--body=--body-file=.env')
  expect(f.approvals.join(' ') + f.events.join(' ')).not.toMatch(/do-not-share|TEST_SECRET|fixture-/)
  expect(api.requests).toHaveLength(0)
})

test('abort while approval is outstanding cancels the request even if approval arrives later', async () => {
  await using f = await fixture()
  using api = exchange()
  const dialog = Promise.withResolvers<boolean>()
  f.req.approve = () => dialog.promise
  await f.start()
  const search = f.run('web_search', { query: 'cancel this search' })
  f.controller.abort(Error('Cancelled by user'))
  await expect(search).rejects.toThrow('Cancelled by user')
  dialog.resolve(true)
  expect(api.requests).toHaveLength(0)
})

test('unconfigured cloud services are not offered to a local model', async () => {
  await using f = await fixture()
  f.req.env = {}
  const box = await f.start()
  expect(box.tools.filter((t) => ['web_search', 'web_read', 'generate_image', 'tts'].includes(t.name))).toEqual([])
  expect(box.tools.some((t) => t.name === 'github')).toBe(false)
  expect(box.tools.some((t) => t.name === 'github_read')).toBe(true)
})

test('keys removed after discovery cannot be used to send data', async () => {
  await using f = await fixture()
  using api = exchange()
  await f.start()
  f.req.env = {}
  f.req.approve = async () => {
    throw Error('Missing credentials must fail before asking for consent.')
  }
  await expect(f.run('web_search', { query: 'search' })).rejects.toThrow('FIRECRAWL_API_KEY')
  await expect(f.run('generate_image', { prompt: 'A tree' })).rejects.toThrow('OPENAI_API_KEY')
  await expect(f.run('github', { repo: 'org/repo', action: 'pr_close', number: 2 })).rejects.toThrow('GH_TOKEN')
  expect(f.approvals).toHaveLength(0)
  expect(api.requests).toHaveLength(0)
})

test('approval for an old account does not authorize a new account', async () => {
  await using f = await fixture()
  using api = exchange()
  await f.start()
  f.req.approve = async () => {
    f.req.env!.GH_TOKEN += '-other'
    f.req.env!.OPENAI_API_KEY += '-other'
    return true
  }
  await expect(f.run('github_read', { repo: 'org/repo', kind: 'repo' })).rejects.toThrow('credentials changed')
  await expect(f.run('generate_image', { prompt: 'A tree' })).rejects.toThrow('credentials changed')
  expect(api.requests).toHaveLength(0)
})

test('Firecrawl v2 keeps discovery separate from Markdown, rejects private destinations and redacts results', async () => {
  await using f = await fixture()
  const url = 'https://example.org/page'
  using api = exchange(
    Response.json({ success: true, data: { web: [{ url, description: 'snippet' }] } }),
    Response.json({ success: true, data: { markdown: 'content fixture-firecrawl' } }),
    new Response('fixture-firecrawl', { status: 302, headers: { Location: 'https://other.invalid' } })
  )
  await f.start()
  for (const raw of ['file:///key', 'http://localhost/', 'https://user:password@example.org', 'http://0x7f000001/'])
    await expect(f.run('web_read', { url: raw })).rejects.toThrow('public')
  await expect(f.run('web_search', { query: 'fixture-openai' })).rejects.toThrow('credentials')
  expect((await f.run('web_search', { query: 'site:example.org', limit: 3 })).text).toContain(url)
  expect((await f.run('web_read', { url, fresh: true })).text).toContain('content [redacted]')
  await expect(f.run('web_read', { url })).rejects.toThrow('HTTP 302')
  const [search, read] = api.requests
  expect(search.url).toBe('https://api.firecrawl.dev/v2/search')
  expect(search.headers.get('authorization')).toBe('Bearer fixture-firecrawl')
  expect(await search.json()).toEqual({ query: 'site:example.org', limit: 3, sources: [{ type: 'web' }] })
  expect(read.url).toBe('https://api.firecrawl.dev/v2/scrape')
  expect(read.redirect).toBe('manual')
  expect(await read.json()).toEqual({ url, formats: ['markdown'], onlyMainContent: true, maxAge: 0 })
})

test('GitHub context uses the fixed API origin and PR diff representation', async () => {
  await using f = await fixture()
  using api = exchange(new Response('diff --git a/a b/a'), Response.json([{ body: 'reply', user: { login: 'dev' } }]))
  await f.start()
  const args = { repo: 'org/repo', number: 42 }
  await expect(f.run('github_read', { repo: '../repo', kind: 'repo' })).rejects.toThrow('GitHub')
  expect((await f.run('github_read', { ...args, kind: 'diff' })).text).toContain('diff --git')
  expect((await f.run('github_read', { ...args, kind: 'comments' })).text).toContain('reply')
  expect(api.requests[0].url).toBe('https://api.github.com/repos/org/repo/pulls/42')
  expect(api.requests[0].headers.get('accept')).toBe('application/vnd.github.diff')
  expect(api.requests[1].url).toBe('https://api.github.com/repos/org/repo/issues/42/comments?per_page=20&page=1')
})

test('choosing a custom model endpoint keeps unrelated search but hides OpenAI media tools', async () => {
  await using f = await fixture()
  f.req.env!.OPENAI_BASE_URL = 'http://localhost:1234/'
  const names = (await f.start()).tools.map((t) => t.name)
  expect(names).toContain('web_search')
  expect(names).not.toContain('generate_image')
  expect(names).not.toContain('tts')
})

test('media tools never send a custom endpoint credential to OpenAI', async () => {
  await using f = await fixture()
  using api = exchange()
  await f.start()
  f.req.env!.OPENAI_BASE_URL = 'http://localhost:1234/'
  await expect(f.run('generate_image', { prompt: 'A tree' })).rejects.toThrow('custom endpoint key')
  await expect(f.run('tts', { text: 'test', path: 'out.mp3' })).rejects.toThrow('custom endpoint key')
  expect(api.requests).toHaveLength(0)
})

test('paid media generation discloses cost, uses fixed endpoints and never overwrites or follows symlinks', async () => {
  await using f = await fixture()
  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvQAAAAAElFTkSuQmCC'
  using api = exchange(Response.json({ data: [{ b64_json: pixel }] }), new Response('ID3fixture'))
  await f.start()
  await symlink(tmpdir(), join(f.cwd, 'link'), 'junction')
  await expect(f.run('tts', { text: 'hello', path: 'link/audio.mp3' })).rejects.toThrow('directory')
  const image = await f.run('generate_image', { prompt: 'A tree', path: 'tree.png' })
  expect(image.image?.base64).toBe(pixel)
  expect((await readFile(join(f.cwd, 'tree.png'))).toString('base64')).toBe(pixel)
  await expect(f.run('generate_image', { prompt: 'New', path: 'tree.png' })).rejects.toThrow('new file')
  await f.run('tts', { text: 'hello', path: 'audio.mp3' })
  expect(await readFile(join(f.cwd, 'audio.mp3'), 'utf8')).toBe('ID3fixture')
  expect(f.approvals.every((msg) => msg.includes('Billed') && !msg.includes('fixture-openai'))).toBe(true)
  expect(api.requests[0].url).toBe('https://api.openai.com/v1/images/generations')
  expect(api.requests[0].headers.get('authorization')).toBe('Bearer fixture-openai')
  expect(await api.requests[0].json()).toMatchObject({ n: 1, prompt: 'A tree', output_format: 'png' })
  expect(api.requests[1].url).toBe('https://api.openai.com/v1/audio/speech')
  expect(await api.requests[1].json()).toMatchObject({ input: 'hello', response_format: 'mp3' })
})
