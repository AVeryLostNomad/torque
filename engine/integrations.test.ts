import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { providerKeys } from './agent/models.ts'
import { connectOpenRouter, disconnect, integrations, mask, roles, saveSetting } from './integrations.ts'

test('every provider the agent supports can be connected, and every field can be saved', () => {
  const catalogue = integrations({})
  const ids = catalogue.map((item) => item.id)
  expect(new Set(ids).size).toBe(ids.length)
  for (const id of [...Object.keys(providerKeys), 'endpoint', 'ollama', 'lmstudio', 'firecrawl', 'github'])
    expect(ids).toContain(id)
  const samples: Record<string, string> = {
    OPENAI_BASE_URL: 'https://gateway.example.invalid/v1',
    OPENAI_FORMAT: 'chat',
    AZURE_OPENAI_RESOURCE: 'my-resource',
    GOOGLE_CLOUD_PROJECT: 'my-project',
    GOOGLE_CLOUD_LOCATION: 'global',
    AWS_REGION: 'us-east-1',
  }
  for (const item of catalogue) {
    expect(item.connected).toBe(false)
    expect(item.fields.length > 0).toBe(item.connect !== 'local')
    for (const field of item.fields) {
      const env: Record<string, string> = {}
      saveSetting(env, field.name, samples[field.name] ?? 'value-0123456789')
      expect(env[field.name]).toBeTruthy()
    }
  }
})

test('saved secrets are described without their value', () => {
  const secret = 'sk-or-v1-0123456789abcdefa1b2'
  const env = {
    OPENROUTER_API_KEY: secret,
    GOOGLE_API_KEY: 'AIzaSyD-0123456789abcd',
    AZURE_OPENAI_RESOURCE: 'studio',
    AZURE_OPENAI_ACCESS_TOKEN: 'azure-token-0123456789',
    GOOGLE_CLOUD_PROJECT: 'my-project',
    MODEL_PLAN: 'openrouter/anthropic/claude-sonnet-4.6',
    MODEL_DEFAULT: 'azure/gpt-5-mini',
  }
  const listed = integrations(env, { ollama: '127.0.0.1:11434' })
  const by = (id: string) => listed.find((item) => item.id === id)!
  expect(by('openrouter')).toMatchObject({ connect: 'browser', connected: true, hint: 'sk-or-…a1b2' })
  expect(by('openrouter').fields).toEqual([
    { name: 'OPENROUTER_API_KEY', label: 'API key', secret: true, placeholder: 'sk-or-…', value: '', set: true },
  ])
  // The other variable Gemini reads connects it, though the field shows the preferred one.
  expect(by('google')).toMatchObject({ connected: true, hint: '…abcd' })
  expect(by('google').fields[0]).toMatchObject({ name: 'GEMINI_API_KEY', set: false })
  expect(by('azure')).toMatchObject({ connected: true, hint: 'studio.openai.azure.com' })
  expect(by('azure').fields[0]).toMatchObject({ name: 'AZURE_OPENAI_RESOURCE', secret: false, value: 'studio' })
  // A project without a token is not a connection.
  expect(by('vertex')).toMatchObject({ connected: false, hint: '' })
  expect(by('ollama')).toMatchObject({ connect: 'local', connected: true, hint: '127.0.0.1:11434' })
  expect(by('lmstudio').connected).toBe(false)
  expect(JSON.stringify(listed)).not.toContain(secret.slice(6, -4))
  expect(JSON.stringify(listed)).not.toContain('azure-token')
  expect(roles(env)).toEqual([
    { role: 'default', model: 'azure/gpt-5-mini' },
    { role: 'plan', model: 'openrouter/anthropic/claude-sonnet-4.6' },
  ])
  expect(mask('short')).toBe('…')
})

test('the OpenAI key belongs to the custom endpoint while one is saved', () => {
  const env: Record<string, string> = { OPENAI_API_KEY: 'sk-proj-0123456789abcdef' }
  const state = () => {
    const listed = integrations(env)
    return [listed.find((i) => i.id === 'openai')!, listed.find((i) => i.id === 'endpoint')!]
  }
  expect(state().map((i) => i.connected)).toEqual([true, false])
  // Pointing the variables elsewhere never sends the saved key there.
  saveSetting(env, 'OPENAI_BASE_URL', 'https://gateway.example.invalid/v1/')
  expect(env).toEqual({ OPENAI_BASE_URL: 'https://gateway.example.invalid/v1' })
  saveSetting(env, 'OPENAI_API_KEY', 'gateway-key-0123456789')
  saveSetting(env, 'MODEL_FAST', 'openai/small')
  saveSetting(env, 'MODEL_PLAN', 'anthropic/claude-sonnet-4-6')
  const [openai, endpoint] = state()
  expect(openai).toMatchObject({ connected: false, hint: '' })
  expect(openai.fields[0].set).toBe(false)
  expect(endpoint).toMatchObject({ connected: true, hint: 'gateway.example.invalid' })
  expect(endpoint.fields.map((f) => [f.name, f.value, f.set])).toEqual([
    ['OPENAI_BASE_URL', 'https://gateway.example.invalid/v1', true],
    ['OPENAI_API_KEY', '', true],
    ['OPENAI_MODEL', '', false],
    ['OPENAI_FORMAT', '', false],
  ])
  // Disconnecting OpenAI leaves the endpoint's key alone.
  disconnect(env, 'openai')
  expect(env.OPENAI_API_KEY).toBe('gateway-key-0123456789')
  disconnect(env, 'endpoint')
  expect(env).toEqual({ MODEL_PLAN: 'anthropic/claude-sonnet-4-6' })
})

test('disconnecting removes every setting of that integration only', () => {
  const env: Record<string, string> = {
    AZURE_OPENAI_RESOURCE: 'studio',
    AZURE_OPENAI_API_KEY: 'azure-key-0123456789',
    AZURE_OPENAI_ACCESS_TOKEN: 'azure-token-0123456789',
    AZURE_OPENAI_DEPLOYMENT: 'gpt-5-mini',
    AWS_BEARER_TOKEN_BEDROCK: 'bedrock-0123456789',
    AWS_REGION: 'eu-west-1',
    GH_TOKEN: 'github_pat_0123456789',
    GITHUB_TOKEN: 'ghp_0123456789abcdef',
    FIRECRAWL_API_KEY: 'fc-0123456789abcdef',
  }
  expect(disconnect(env, 'azure').title).toBe('Azure OpenAI')
  disconnect(env, 'bedrock')
  disconnect(env, 'github')
  expect(env).toEqual({ FIRECRAWL_API_KEY: 'fc-0123456789abcdef' })
  expect(() => disconnect(env, 'nowhere')).toThrow('Unknown integration')
  expect(() => saveSetting(env, 'TORQUE_LOCAL_KEY', 'x')).toThrow('provider variable')
  expect(() => saveSetting(env, 'PATH', '/tmp')).toThrow('provider variable')
})

// OpenRouter as the sign-in sees it: a code is exchanged for a key only by
// whoever holds the verifier behind the challenge it was issued for.
function openRouter(code: string, key: string) {
  let challenge = ''
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    development: false,
    async fetch(req) {
      if (req.method !== 'POST' || new URL(req.url).pathname !== '/api/v1/auth/keys')
        return new Response(null, { status: 404 })
      const body = (await req.json()) as Record<string, string>
      const proven = createHash('sha256').update(body.code_verifier).digest('base64url') === challenge
      if (body.code !== code || body.code_challenge_method !== 'S256' || !proven)
        return Response.json({ error: 'invalid code' }, { status: 403 })
      return Response.json({ key })
    },
  })
  return {
    origin: server.url.origin,
    stop: () => server.stop(true),
    // The browser's part: it is sent to the callback with the code.
    authorize(url: string) {
      const params = new URL(url).searchParams
      challenge = params.get('code_challenge')!
      return params.get('callback_url')!
    },
  }
}

test('OpenRouter sign-in exchanges one callback for a key and answers the tab', async () => {
  const provider = openRouter('one-time-code', 'sk-or-v1-issued-0123456789')
  try {
    const flow = connectOpenRouter(provider.origin)
    expect(flow.url).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/auth\?callback_url=http:\/\/localhost:\d+\/callback&code_challenge=[\w-]{43}&code_challenge_method=S256$/
    )
    const callback = provider.authorize(flow.url)
    // Anything but the callback itself is turned away and uses nothing up.
    expect((await fetch(callback.replace('/callback', '/other') + '?code=one-time-code')).status).toBe(404)
    expect((await fetch(callback + '?code=one-time-code', { method: 'POST' })).status).toBe(404)
    expect(
      (await fetch(callback + '?code=one-time-code', { headers: { Origin: 'https://evil.invalid' } })).status
    ).toBe(404)
    expect((await fetch(callback + '?code=one-time-code', { headers: { Host: 'evil.invalid' } })).status).toBe(404)
    expect((await fetch(callback)).status).toBe(400)
    const page = await fetch(callback + '?code=one-time-code')
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
    const html = await page.text()
    expect(html).toContain('Connected')
    expect(html).not.toMatch(/https?:\/\/|<script/)
    expect(await flow.done).toBe('sk-or-v1-issued-0123456789')
  } finally {
    await provider.stop()
  }
})

test('a forged callback gets no key, and the sign-in cannot be replayed or outlive its cancel', async () => {
  const provider = openRouter('one-time-code', 'sk-or-v1-issued-0123456789')
  try {
    const forged = connectOpenRouter(provider.origin)
    const failed = forged.done.then(
      () => 'key',
      (err: Error) => err.message
    )
    const callback = provider.authorize(forged.url)
    expect((await fetch(callback + '?code=someone-elses-code')).status).toBe(502)
    expect(await failed).toContain('did not issue a key')
    // Spent: not even the right code is exchanged afterwards.
    const replay = await fetch(callback + '?code=one-time-code').then(
      (response) => response.status,
      () => 'closed'
    )
    expect(['closed', 410]).toContain(replay)

    const cancelled = connectOpenRouter(provider.origin)
    const address = provider.authorize(cancelled.url)
    cancelled.cancel()
    await expect(cancelled.done).rejects.toMatchObject({ name: 'AbortError' })
    const late = await fetch(address + '?code=one-time-code').then(
      (response) => response.status,
      () => 'closed'
    )
    expect(late).toBe('closed')

    const slow = connectOpenRouter(provider.origin, 1)
    await expect(slow.done).rejects.toThrow('timed out')
  } finally {
    await provider.stop()
  }
})
