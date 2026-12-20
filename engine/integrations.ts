import { createHash, randomBytes } from 'node:crypto'
import { providerKeys, saveCloudSetting, validateEndpoint } from './agent/models.ts'
import { modelId } from './agent/loop/controls.ts'
import { publicSetting, roleName } from './agent/roles.ts'
import type { Integration } from './types.ts'

type Env = Record<string, string>
// A field: setting, label, placeholder.
type Field = [name: string, label: string, placeholder?: string]
type Entry = {
  id: string
  title: string
  description: string
  connect?: Integration['connect']
  url?: string
  fields?: Field[]
}
const key = (name: string, placeholder = ''): Field => [name, 'API key', placeholder]
const entries: Entry[] = [
  {
    id: 'openrouter',
    title: 'OpenRouter',
    description: 'Hundreds of models from one account. Sign in with your browser.',
    connect: 'browser',
    url: 'https://openrouter.ai/settings/keys',
    fields: [key('OPENROUTER_API_KEY', 'sk-or-…')],
  },
  {
    id: 'anthropic',
    title: 'Anthropic',
    description: 'Claude models with an Anthropic API key.',
    url: 'https://console.anthropic.com/settings/keys',
    fields: [key('ANTHROPIC_API_KEY', 'sk-ant-…')],
  },
  {
    id: 'openai',
    title: 'OpenAI',
    description: 'GPT models with an OpenAI API key.',
    url: 'https://platform.openai.com/api-keys',
    fields: [key('OPENAI_API_KEY', 'sk-…')],
  },
  {
    id: 'google',
    title: 'Google Gemini',
    description: 'Gemini models with a Google AI Studio key.',
    url: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'endpoint',
    title: 'OpenAI-compatible endpoint',
    description: 'Any server that speaks the OpenAI API, such as a gateway or vLLM.',
    fields: [
      ['OPENAI_BASE_URL', 'Base URL', 'https://example.com/v1'],
      key('OPENAI_API_KEY'),
      ['OPENAI_MODEL', 'Default model', 'model-name'],
      ['OPENAI_FORMAT', 'API format', 'chat or responses'],
    ],
  },
  {
    id: 'azure',
    title: 'Azure OpenAI',
    description: 'Models deployed in your Azure OpenAI resource.',
    url: 'https://ai.azure.com/',
    fields: [
      ['AZURE_OPENAI_RESOURCE', 'Resource name', 'my-resource'],
      key('AZURE_OPENAI_API_KEY'),
      ['AZURE_OPENAI_DEPLOYMENT', 'Deployment', 'gpt-5-mini'],
    ],
  },
  {
    id: 'vertex',
    title: 'Vertex AI',
    description: 'Gemini models billed to a Google Cloud project.',
    url: 'https://console.cloud.google.com/vertex-ai',
    fields: [
      ['GOOGLE_CLOUD_PROJECT', 'Project ID', 'my-project'],
      ['GOOGLE_CLOUD_LOCATION', 'Location', 'global'],
      ['GOOGLE_CLOUD_ACCESS_TOKEN', 'Access token', 'gcloud auth print-access-token'],
    ],
  },
  {
    id: 'bedrock',
    title: 'Amazon Bedrock',
    description: 'Models served by Amazon Bedrock with a Bedrock API key.',
    url: 'https://console.aws.amazon.com/bedrock/home#/api-keys',
    fields: [key('AWS_BEARER_TOKEN_BEDROCK'), ['AWS_REGION', 'Region', 'us-east-1']],
  },
  {
    id: 'ollama',
    title: 'Ollama',
    description: 'Models running on this device with Ollama.',
    connect: 'local',
    url: 'https://ollama.com/download',
  },
  {
    id: 'lmstudio',
    title: 'LM Studio',
    description: 'Models served on this device by LM Studio.',
    connect: 'local',
    url: 'https://lmstudio.ai/download',
  },
  {
    id: 'firecrawl',
    title: 'Firecrawl',
    description: 'Web search and page reading for the agent.',
    url: 'https://www.firecrawl.dev/app/api-keys',
    fields: [key('FIRECRAWL_API_KEY', 'fc-…')],
  },
  {
    id: 'github',
    title: 'GitHub token',
    description: 'Lets the agent read private repositories, issues and pull requests.',
    url: 'https://github.com/settings/personal-access-tokens',
    fields: [['GH_TOKEN', 'Token', 'github_pat_…']],
  },
  { id: 'groq', title: 'Groq', description: 'Fast open models.', url: 'https://console.groq.com/keys' },
  { id: 'xai', title: 'xAI', description: 'Grok models.', url: 'https://console.x.ai/' },
  { id: 'deepseek', title: 'DeepSeek', description: 'DeepSeek models.', url: 'https://platform.deepseek.com/api_keys' },
  { id: 'mistral', title: 'Mistral', description: 'Mistral models.', url: 'https://console.mistral.ai/api-keys' },
  { id: 'cerebras', title: 'Cerebras', description: 'Fast open models.', url: 'https://cloud.cerebras.ai/' },
  { id: 'sambanova', title: 'SambaNova', description: 'Fast open models.' },
  { id: 'fireworks', title: 'Fireworks AI', description: 'Hosted open models.' },
  { id: 'together', title: 'Together AI', description: 'Hosted open models.' },
  { id: 'deepinfra', title: 'DeepInfra', description: 'Hosted open models.' },
  { id: 'nvidia', title: 'NVIDIA NIM', description: 'Models from the NVIDIA API catalog.' },
  { id: 'moonshot', title: 'Moonshot AI', description: 'Kimi models.' },
  { id: 'minimax', title: 'MiniMax', description: 'MiniMax models.' },
  { id: 'zai', title: 'Z.ai', description: 'GLM models.' },
  { id: 'dashscope', title: 'Alibaba Model Studio', description: 'Qwen models.' },
  { id: 'siliconflow', title: 'SiliconFlow', description: 'Hosted open models.' },
  { id: 'novita', title: 'Novita AI', description: 'Hosted open models.' },
  {
    id: 'huggingface',
    title: 'Hugging Face',
    description: 'Inference Providers with a Hugging Face token.',
    url: 'https://huggingface.co/settings/tokens',
  },
  { id: 'vercel', title: 'Vercel AI Gateway', description: 'Many providers through one Vercel key.' },
  { id: 'ollama-cloud', title: 'Ollama Cloud', description: 'Models hosted by Ollama.' },
  { id: 'synthetic', title: 'Synthetic', description: 'Hosted open models.' },
  { id: 'inception', title: 'Inception', description: 'Mercury models.' },
  { id: 'baseten', title: 'Baseten', description: 'Hosted open models.' },
  { id: 'chutes', title: 'Chutes', description: 'Hosted open models.' },
  { id: 'scaleway', title: 'Scaleway', description: 'Hosted open models.' },
  { id: 'venice', title: 'Venice', description: 'Venice models.' },
  { id: 'stepfun', title: 'StepFun', description: 'Step models.' },
  { id: 'nebius', title: 'Nebius', description: 'Hosted open models.' },
  { id: 'nanogpt', title: 'NanoGPT', description: 'Many models through one key.' },
  { id: 'opencode', title: 'OpenCode Zen', description: 'Models curated by OpenCode.' },
  { id: 'zenmux', title: 'ZenMux', description: 'Many models through one key.' },
]
// Settings a provider also reads, never shown as a second field.
const alternates: Record<string, string[]> = {
  ...providerKeys,
  github: ['GH_TOKEN', 'GITHUB_TOKEN'],
  // The same variables configure api.openai.com and a custom endpoint.
  openai: [],
  endpoint: [],
}
const catalogue = entries.map((entry) => {
  const fields = entry.fields ?? (providerKeys[entry.id] ? [key(providerKeys[entry.id][0])] : [])
  const variables = [...new Set([...fields.map(([name]) => name), ...(alternates[entry.id] ?? [])])]
  return { ...entry, fields, variables }
})

// 'sk-or-…a1b2': a recognisable prefix and tail, never enough to rebuild a key.
export function mask(secret: string) {
  if (secret.length < 12) return '…'
  const prefix = secret.length < 24 ? '' : (secret.slice(0, 8).match(/^.*[-_]/)?.[0] ?? '')
  return `${prefix}…${secret.slice(-4)}`
}

/** The catalogue, with what is saved on this device. `local` maps a detected
 * local runtime to its address. Secrets never leave as values. */
export function integrations(env: Env, local: Record<string, string> = {}): Integration[] {
  const custom = !!env.OPENAI_BASE_URL?.trim()
  return catalogue.map((entry) => {
    const { id } = entry
    // OPENAI_API_KEY belongs to the endpoint while a base URL is saved.
    const saved = (name: string) =>
      (name !== 'OPENAI_API_KEY' || (id === 'endpoint') === custom ? env[name]?.trim() : '') || ''
    const fields = entry.fields.map(([name, label, placeholder = '']) => {
      const secret = !publicSetting(name)
      return { name, label, secret, placeholder, value: secret ? '' : saved(name), set: !!saved(name) }
    })
    const credential = entry.variables
      .filter((name) => !publicSetting(name))
      .map(saved)
      .find(Boolean)
    let connected = !!credential
    let hint = credential ? mask(credential) : ''
    if (id === 'endpoint') {
      connected = custom
      hint = custom ? (URL.parse(env.OPENAI_BASE_URL)?.host ?? '') : ''
    } else if (id === 'azure') {
      connected &&= !!saved('AZURE_OPENAI_RESOURCE')
      hint = connected ? `${saved('AZURE_OPENAI_RESOURCE')}.openai.azure.com` : ''
    } else if (id === 'vertex') {
      connected &&= !!saved('GOOGLE_CLOUD_PROJECT')
      hint = connected ? saved('GOOGLE_CLOUD_PROJECT') : ''
    } else if (entry.connect === 'local') {
      connected = id in local
      hint = local[id] ?? ''
    }
    return {
      id,
      title: entry.title,
      description: entry.description,
      connect: entry.connect ?? 'key',
      url: entry.url ?? '',
      fields,
      connected,
      hint,
    }
  })
}

export function roles(env: Env) {
  return Object.keys(env)
    .filter((name) => roleName.test(name))
    .sort()
    .map((name) => ({ role: name.slice('MODEL_'.length).toLowerCase(), model: env[name] }))
}

/** Save or, with '', remove one provider setting. Changing where the OpenAI
 * variables or an Azure resource point drops the credentials saved for the
 * previous target, so a key is never sent to another host. */
export function saveSetting(env: Env, name: string, value: string) {
  if (value.length > 8192 || /[\x00-\x1f]/.test(value)) throw Error('Invalid provider setting.')
  if (name === 'OPENAI_BASE_URL') {
    if (value) value = validateEndpoint(value)
    if ((env[name] || '') !== value) {
      delete env.OPENAI_API_KEY
      delete env.OPENAI_MODEL
      delete env.OPENAI_FORMAT
      for (const key of Object.keys(env)) if (roleName.test(key) && env[key].startsWith('openai/')) delete env[key]
    }
  } else if (name === 'OPENAI_MODEL' || roleName.test(name)) {
    if (value && (!modelId(value) || (roleName.test(name) && !value.includes('/'))))
      throw Error('Enter a model ID. Role settings require provider/model.')
  } else if (name === 'OPENAI_FORMAT' && value && !['chat', 'responses'].includes(value)) {
    throw Error('Choose chat or responses for OPENAI_FORMAT.')
  }
  if (saveCloudSetting(env, name, value)) return
  if (
    !roleName.test(name) &&
    !['OPENAI_BASE_URL', 'OPENAI_MODEL', 'OPENAI_FORMAT', 'AWS_BEARER_TOKEN_BEDROCK'].includes(name) &&
    (!/^[A-Z][A-Z0-9_]{0,70}_(?:KEY|TOKEN|SECRET)$/.test(name) || name.startsWith('TORQUE_'))
  )
    throw Error('Enter a provider variable such as OPENAI_API_KEY.')
  if (value) env[name] = value
  else delete env[name]
}

export function integration(id: string) {
  const entry = catalogue.find((item) => item.id === id)
  if (!entry) throw Error('Unknown integration.')
  return entry
}

/** Remove everything saved for one integration. */
export function disconnect(env: Env, id: string) {
  const entry = integration(id)
  const custom = !!env.OPENAI_BASE_URL?.trim()
  // The OpenAI key of the other configuration is not this one's to remove.
  if ((id === 'openai' && custom) || (id === 'endpoint' && !custom)) return entry
  for (const name of entry.variables) if (name in env) saveSetting(env, name, '')
  return entry
}

// The tab the browser lands on: dark, self-contained, nothing to load.
function answer(status: number, title: string, detail: string) {
  const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Torque</title><style>html{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1012;color:#e8e8ea;font:15px/1.5 system-ui,sans-serif}main{text-align:center;padding:32px}h1{font-size:20px;font-weight:600;margin:0 0 6px}p{margin:0;color:#9a9ba1}</style><main><h1>${title}</h1><p>${detail}</p></main></html>`
  return new Response(page, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  })
}

export type Connecting = { url: string; done: Promise<string>; cancel: () => void }
/** OpenRouter's PKCE sign-in. The browser returns a one-time code to a
 * loopback listener; only the holder of this run's verifier can turn it into
 * a key, so a stray or forged callback cannot inject one. `done` resolves
 * with the key once, and rejects on failure, timeout or cancel. */
export function connectOpenRouter(origin = 'https://openrouter.ai', timeout = 5 * 60_000): Connecting {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const { promise: done, resolve, reject } = Promise.withResolvers<string>()
  let used = false
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    development: false,
    async fetch(req) {
      const url = new URL(req.url)
      const host = req.headers.get('host')
      // Only a top-level navigation to this exact address is a callback.
      if (
        req.method !== 'GET' ||
        url.pathname !== '/callback' ||
        req.headers.has('origin') ||
        (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`)
      )
        return answer(404, 'Not found', 'This address only completes a Torque sign-in.')
      const code = url.searchParams.get('code') || ''
      if (used) return answer(410, 'Already used', 'Start again from Torque.')
      if (!/^[\x21-\x7e]{1,2048}$/.test(code)) return answer(400, 'Sign-in incomplete', 'Start again from Torque.')
      used = true
      const response = await fetch(`${origin}/api/v1/auth/keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      }).catch(() => undefined)
      const body = (await response?.json().catch(() => undefined)) as { key?: unknown } | undefined
      if (!response?.ok || typeof body?.key !== 'string' || !/^[\x21-\x7e]{8,512}$/.test(body.key)) {
        reject(Error(response ? 'OpenRouter did not issue a key. Try again.' : 'OpenRouter could not be reached.'))
        return answer(502, 'Could not connect', 'Return to Torque and try again.')
      }
      resolve(body.key)
      return answer(200, 'Connected', 'You can close this tab and return to Torque.')
    },
  })
  // A stopped listener forgets its port while a tab may still be connected.
  const port = server.port
  const timer = setTimeout(() => reject(Error('OpenRouter sign-in timed out. Try again.')), timeout)
  // Let the tab receive its answer before the listener goes away.
  void done
    .catch(() => {})
    .finally(() => {
      clearTimeout(timer)
      void server.stop()
    })
  return {
    url: `${origin}/auth?callback_url=http://localhost:${port}/callback&code_challenge=${challenge}&code_challenge_method=S256`,
    done,
    cancel: () => reject(new DOMException('Cancelled', 'AbortError')),
  }
}
