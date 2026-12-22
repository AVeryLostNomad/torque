import type { Model } from './contracts.ts'
import { complete } from './models/complete.ts'
import { effortsFor, type CallOptions } from './models/messages.ts'
import { array, json, ModelError, object, request, type Endpoint } from './models/http.ts'

type Env = Record<string, string>
type Provider = {
  id: string
  base: string | ((env: Env) => string)
  keys: string[]
  defaults: string[]
  api: Endpoint['api']
}

function provider(
  id: string,
  base: Provider['base'],
  defaults = '',
  keys = `${id.toUpperCase()}_API_KEY`,
  api: Provider['api'] = 'chat'
): Provider {
  return { id, base, keys: keys ? keys.split(' ') : [], defaults: defaults ? defaults.split(' ') : [], api }
}

const openai = provider('openai', 'https://api.openai.com/v1', 'gpt-5-mini gpt-5.4 gpt-4.1')
const settings = {
  AZURE_OPENAI_RESOURCE: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
  AZURE_OPENAI_DEPLOYMENT: /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/,
  AWS_REGION: /^[a-z]{2}(?:-[a-z]+){1,2}-[1-9]$/,
  GOOGLE_CLOUD_PROJECT: /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{5,22})$/,
  GOOGLE_CLOUD_LOCATION: /^(?:global|[a-z]+-[a-z]+[1-9][0-9]?)$/,
}
type Setting = keyof typeof settings

function setting(env: Env, name: Setting, defaultValue = '') {
  const value = env[name]?.trim() || defaultValue
  if (!settings[name].test(value)) throw Error(`Set a valid ${name} in Providers.`)
  return value
}

// Endpoints are constructed only under provider-owned domains. Revalidate at
// use as ACP clients and API callers can provide settings outside the GUI.
const azure = provider(
  'azure',
  (env) => `https://${setting(env, 'AZURE_OPENAI_RESOURCE')}.openai.azure.com/openai/v1`,
  '',
  'AZURE_OPENAI_ACCESS_TOKEN AZURE_OPENAI_API_KEY'
)
const vertex = provider(
  'vertex',
  (env) => {
    const project = setting(env, 'GOOGLE_CLOUD_PROJECT')
    const region = setting(env, 'GOOGLE_CLOUD_LOCATION', 'global')
    const host = region === 'global' ? '' : region + '-'
    return `https://${host}aiplatform.googleapis.com/v1/projects/${project}/locations/${region}/publishers/google`
  },
  'gemini-3.5-flash gemini-2.5-pro gemini-2.5-flash',
  'GOOGLE_CLOUD_ACCESS_TOKEN',
  'google'
)
const bedrock = provider(
  'bedrock',
  (env) => `https://bedrock-mantle.${setting(env, 'AWS_REGION', 'us-east-1')}.api.aws/v1`,
  'openai.gpt-oss-120b openai.gpt-oss-20b',
  'AWS_BEARER_TOKEN_BEDROCK BEDROCK_API_KEY'
)

export function saveCloudSetting(env: Env, key: string, value: string) {
  if (!Object.hasOwn(settings, key)) return false
  if (value) setting({ [key]: value }, key as Setting)
  if (key === 'AZURE_OPENAI_RESOURCE' && value !== env[key]) {
    for (const name of azure.keys) delete env[name]
    delete env.AZURE_OPENAI_DEPLOYMENT
  }
  if (value) env[key] = value
  else delete env[key]
  return true
}
const clouds = [
  openai,
  provider(
    'anthropic',
    'https://api.anthropic.com/v1',
    'claude-sonnet-4-6 claude-opus-4-6 claude-haiku-4-5',
    'ANTHROPIC_API_KEY',
    'anthropic'
  ),
  provider(
    'google',
    'https://generativelanguage.googleapis.com/v1beta',
    'gemini-3.5-flash gemini-2.5-flash gemini-2.5-pro',
    'GEMINI_API_KEY GOOGLE_API_KEY',
    'google'
  ),
  provider('openrouter', 'https://openrouter.ai/api/v1', 'openai/gpt-5-mini anthropic/claude-sonnet-4.6'),
  provider('groq', 'https://api.groq.com/openai/v1', 'openai/gpt-oss-120b llama-3.3-70b-versatile'),
  provider('xai', 'https://api.x.ai/v1', 'grok-4.3 grok-code-fast-1'),
  provider('deepseek', 'https://api.deepseek.com/v1', 'deepseek-v4-flash deepseek-v4-pro'),
  provider('mistral', 'https://api.mistral.ai/v1', 'mistral-large-latest devstral-latest'),
  provider('cerebras', 'https://api.cerebras.ai/v1', 'gpt-oss-120b'),
  provider('sambanova', 'https://api.sambanova.ai/v1', 'DeepSeek-V3.1'),
  provider('fireworks', 'https://api.fireworks.ai/inference/v1', 'accounts/fireworks/models/gpt-oss-120b'),
  provider('together', 'https://api.together.xyz/v1', 'openai/gpt-oss-120b'),
  provider(
    'deepinfra',
    'https://api.deepinfra.com/v1/openai',
    'openai/gpt-oss-120b',
    'DEEPINFRA_API_KEY DEEPINFRA_TOKEN'
  ),
  provider('nvidia', 'https://integrate.api.nvidia.com/v1', 'openai/gpt-oss-120b'),
  provider('moonshot', 'https://api.moonshot.ai/v1', 'kimi-k2.5'),
  provider('minimax', 'https://api.minimax.io/v1', 'MiniMax-M2.5'),
  provider('zai', 'https://api.z.ai/api/paas/v4', 'glm-5 glm-4.7'),
  provider('dashscope', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'qwen-plus qwen3-coder-plus'),
  provider('siliconflow', 'https://api.siliconflow.com/v1', 'deepseek-ai/DeepSeek-V3.2'),
  provider('novita', 'https://api.novita.ai/v3/openai', 'openai/gpt-oss-120b'),
  provider(
    'huggingface',
    'https://router.huggingface.co/v1',
    'openai/gpt-oss-120b',
    'HF_TOKEN HUGGINGFACE_API_KEY HUGGINGFACEHUB_API_TOKEN'
  ),
  provider(
    'vercel',
    'https://ai-gateway.vercel.sh/v1',
    'openai/gpt-5-mini',
    'AI_GATEWAY_API_KEY VERCEL_AI_GATEWAY_API_KEY'
  ),
  provider('ollama-cloud', 'https://ollama.com/v1', 'gpt-oss:120b', 'OLLAMA_API_KEY'),
  provider('synthetic', 'https://api.synthetic.new/openai/v1', 'hf:moonshotai/Kimi-K2.5'),
  provider('inception', 'https://api.inceptionlabs.ai/v1', 'mercury-2'),
  provider('baseten', 'https://inference.baseten.co/v1', 'openai/gpt-oss-120b'),
  provider('chutes', 'https://llm.chutes.ai/v1', 'deepseek-ai/DeepSeek-V3.2'),
  provider('scaleway', 'https://api.scaleway.ai/v1', 'gpt-oss-120b'),
  provider('venice', 'https://api.venice.ai/api/v1', 'venice-uncensored'),
  provider('stepfun', 'https://api.stepfun.ai/v1', 'step-3.5-flash'),
  provider('nebius', 'https://api.studio.nebius.com/v1', 'openai/gpt-oss-120b'),
  provider('nanogpt', 'https://nano-gpt.com/api/v1', 'openai/gpt-5-mini'),
  provider('opencode', 'https://opencode.ai/inference/openai/v1', 'gpt-5.4'),
  provider('zenmux', 'https://zenmux.ai/api/v1', 'openai/gpt-5-mini'),
  azure,
  vertex,
  bedrock,
]
const locals = [
  provider('ollama', 'http://127.0.0.1:11434/v1', '', ''),
  provider('lmstudio', 'http://127.0.0.1:1234/v1', '', ''),
]
const providers = [...clouds, ...locals]
const aliases: Record<string, string> = {
  gemini: 'google',
  'lm-studio': 'lmstudio',
  'vercel-ai-gateway': 'vercel',
  'x-ai': 'xai',
}

// The settings each cloud provider reads its credential from, first preferred.
export const providerKeys: Record<string, string[]> = Object.fromEntries(clouds.map((p) => [p.id, p.keys]))

function loopback(url: URL): boolean {
  return url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname)
}

export function validateEndpoint(value: string): string {
  const base = value.trim()
  const url = URL.parse(base)
  if (
    !url ||
    !/^https?:\/\/[^/]/i.test(base) ||
    /[\s\\?#\x00-\x1f\x7f]/.test(base) ||
    base.split('/')[2].includes('@') ||
    url.username ||
    url.password ||
    (url.protocol !== 'https:' && !loopback(url))
  ) {
    throw new Error('Use an HTTPS API base URL (HTTP only on loopback), without credentials, query or fragment.')
  }
  return url.href.replace(/\/+$/, '')
}

function configured(p: Provider, env: Env) {
  if (p === azure && !env.AZURE_OPENAI_RESOURCE) return false
  if (p === vertex && !env.GOOGLE_CLOUD_PROJECT) return false
  if (p === openai && env.OPENAI_BASE_URL?.trim()) return true
  return p.keys.some((name) => env[name]?.trim())
}

function connect(p: Provider, env: Env): Endpoint {
  const base =
    typeof p.base === 'function'
      ? p.base(env)
      : p === openai && env.OPENAI_BASE_URL?.trim()
        ? validateEndpoint(env.OPENAI_BASE_URL)
        : p.base
  const key = p.keys.map((name) => env[name]?.trim()).find(Boolean)
  if (!key && !loopback(new URL(base))) throw new Error(`Configure ${p.keys.join(' or ')} for ${p.id}.`)
  if (key && /[^\x21-\x7e]/.test(key)) throw new Error(`Invalid API key for ${p.id}.`)
  return { id: p.id, api: p.api, base, key }
}

function validModel(id: string, key?: string): boolean {
  if (key && (id === key || (key.length >= 8 && id.includes(key)))) return false
  return id.length <= 512 && /^[\w@+~.:-]+(?:\/[\w@+~.:-]+)*$/.test(id) && !/(^|\/)\.{1,2}(\/|$)/.test(id)
}

function usable(id: string, row: Record<string, unknown>, e: Endpoint): boolean {
  if (
    e.api === 'google' &&
    Array.isArray(row.supportedGenerationMethods) &&
    !row.supportedGenerationMethods.includes('generateContent')
  )
    return false
  if (Array.isArray(row.supported_parameters) && !row.supported_parameters.includes('tools')) return false
  if (e.base === openai.base && !/^(?:gpt-|o\d|chatgpt-|codex-|ft:)/.test(id)) return false
  return !/(?:^|[-./_])(?:embedd?ing\w*|embed|rerank\w*|moderation|whisper|tts|audio|transcribe|realtime|imagen|image|veo|sora|live|instruct-v1|deep-research)(?:$|[-./_])/i.test(
    id
  )
}

// Reuse the picker’s discovery request. Identical model names can be served
// with different context limits at different endpoints, especially locally.
const windows = new Map<string, Map<string, number>>()

async function discover(e: Endpoint): Promise<string[]> {
  const signal = AbortSignal.timeout(loopback(new URL(e.base)) ? 1200 : 4000)
  const ids = new Set<string>()
  const limits = new Map<string, number>()
  let path = e.api === 'google' ? '/models?pageSize=1000' : '/models'
  const endpoint = e.id === 'opencode' ? { ...e, base: 'https://opencode.ai/inference/v1' } : e
  for (let page = 0; page < 10; page++) {
    const response = await request(endpoint, path, signal)
    const value = json(
      await response.text().catch(() => {
        throw new ModelError('Could not read the model catalog.')
      })
    )
    const result = Array.isArray(value) ? { data: value } : object(value)
    for (const item of array(result.data ?? result.models)) {
      const row = typeof item === 'string' ? { id: item } : object(item)
      const raw = row.id ?? row.name
      if (typeof raw !== 'string') continue
      const id = e.api === 'google' ? raw.replace(/^models\//, '') : raw
      if (!validModel(id, e.key) || !usable(id, row, e)) continue
      ids.add(id)
      const limit = Number(row.context_length ?? row.max_model_len ?? row.max_context_length ?? row.inputTokenLimit ?? row.max_input_tokens)
      if (Number.isSafeInteger(limit) && limit > 0) limits.set(id, limit)
      if (e.id === 'openrouter' && array(row.supported_parameters).includes('reasoning')) reasoners.add(id)
    }
    if (e.api === 'google' && typeof result.nextPageToken === 'string' && result.nextPageToken)
      path = '/models?pageSize=1000&pageToken=' + encodeURIComponent(result.nextPageToken)
    else if (e.api === 'anthropic' && result.has_more && typeof result.last_id === 'string')
      path = '/models?after_id=' + encodeURIComponent(result.last_id)
    else break
  }
  if (limits.size) windows.set(e.base, limits)
  else windows.delete(e.base)
  return [...ids]
}

// OpenRouter says in its catalogue which models reason at all.
const reasoners = new Set<string>()
/** The reasoning levels a listed model accepts, lowest first. */
export function modelEfforts(selector: string) {
  const slash = selector.indexOf('/')
  const p = providers.find((entry) => entry.id === selector.slice(0, Math.max(slash, 0)))
  const id = selector.slice(slash + 1)
  if (!p || (p.id === 'openrouter' && !reasoners.has(id))) return []
  return effortsFor(p, id)
}

export type Priced = { id: string; price: number }
/** The OpenRouter models Torque lists that a zero-data-retention request can
 * reach, with the lowest price per token (prompt plus completion) among the
 * endpoints that keep nothing. */
export async function openRouterPrivate(env: Env): Promise<Priced[]> {
  const e = connect(
    clouds.find((p) => p.id === 'openrouter')!,
    env
  )
  const [listed, response] = await Promise.all([discover(e), request(e, '/endpoints/zdr', AbortSignal.timeout(6000))])
  const prices = new Map<string, number>()
  for (const item of array(object(json(await response.text())).data)) {
    const { model_id, pricing } = object(item)
    const { prompt, completion } = object(pricing ?? {})
    const price = Number(prompt) + Number(completion)
    if (typeof model_id === 'string' && price > 0 && !(price >= prices.get(model_id)!)) prices.set(model_id, price)
  }
  return listed.flatMap((id) => (prices.has(id) ? { id, price: prices.get(id)! } : []))
}

// The local runtimes answering right now, each with its API address.
export async function localRuntimes(): Promise<Record<string, string>> {
  const found = await Promise.all(
    locals.map(async (p) => {
      const e = connect(p, {})
      return discover(e).then(
        () => [[p.id, new URL(e.base).host]],
        () => []
      )
    })
  )
  return Object.fromEntries(found.flat())
}

export async function listModels(env: Env): Promise<string[]> {
  const models = await Promise.all(
    [...clouds.filter((p) => configured(p, env)), ...locals].map(async (p) => {
      // A newly saved HTTPS base may still be awaiting its matching key.
      if (p === openai && !env.OPENAI_API_KEY?.trim() && !loopback(new URL(validateEndpoint(env.OPENAI_BASE_URL))))
        return []
      const e = connect(p, env)
      const preferred =
        p === openai ? env.OPENAI_MODEL?.trim() : p === azure ? env.AZURE_OPENAI_DEPLOYMENT?.trim() : undefined
      // Foundry inference takes deployment names, not the global model catalog.
      const ids = p === azure || p === vertex ? [] : await discover(e).catch(() => [])
      const models = new Set(ids.length || (p === openai && p.base !== e.base) ? ids : p.defaults)
      if (preferred && validModel(preferred, e.key)) models.add(preferred)
      return [...models].map((id) => `${p.id}/${id}`)
    })
  )
  return ['default', ...models.flat()]
}

// Shared by resolved API models and offline CLI selectors. Local servers often
// run with a smaller window than the model family would otherwise suggest.
export function context(selector: string, e?: Endpoint): number {
  const advertised = e && windows.get(e.base)?.get(selector)
  if (advertised) return advertised
  const id = selector.toLowerCase()
  if (e ? loopback(new URL(e.base)) : /^(ollama|lm-?studio)\//.test(id)) return 32_768
  if (/gemini-|gpt-4\.1|gpt-5\.[45](?!-(mini|nano))|\[1m\]$/.test(id)) return 1_000_000
  if (/claude(?:-|$)|gpt-5|(?:^|\/)o[134]|^(codex|opus|sonnet|haiku)$/.test(id)) return 200_000
  return 128_000
}

export async function resolveModel(selector: string, env: Env, options?: CallOptions): Promise<Model> {
  const value = selector.trim()
  const slash = value.indexOf('/')
  let id = value === 'default' ? '' : value
  let p: Provider | undefined
  if (slash !== -1) {
    const prefix = value.slice(0, slash).toLowerCase()
    p = providers.find((entry) => entry.id === (aliases[prefix] ?? prefix))
    if (!p) throw new Error('Unknown model provider. Use provider/model, or openai/model for a custom endpoint.')
    id = value.slice(slash + 1)
    if (!id) throw new Error('Specify a model after the provider name.')
  } else {
    p = clouds.find((entry) => configured(entry, env))
    if (id && !env.OPENAI_BASE_URL?.trim()) {
      const family = id.split('-')[0]
      const native = family === 'claude' ? 'anthropic' : family === 'grok' ? 'xai' : (aliases[family] ?? family)
      p = clouds.find((entry) => entry.id === native) ?? p
    }
  }
  if (!p) {
    const available = await Promise.all(locals.map((entry) => discover(connect(entry, env)).catch((): string[] => [])))
    const index = available.findIndex((ids) => (id ? ids.includes(id) : ids.length))
    if (index < 0) throw new Error('No model configured. Add an API key or start Ollama or LM Studio with a model.')
    p = locals[index]
    id ||= available[index][0]
  }
  const e = connect(p, env)
  if (p === openai) id ||= env.OPENAI_MODEL?.trim()
  if (!id && p === azure) id = setting(env, 'AZURE_OPENAI_DEPLOYMENT')
  if (!id && (p !== openai || p.base === e.base)) id = p.defaults[0]
  if (!id) id = (await discover(e))[0]
  if (!id) throw new Error(`No models found on ${p.id}. Select a model explicitly.`)
  if (p.api === 'google') id = id.replace(/^models\//, '')
  if (!validModel(id, e.key)) throw new Error('Invalid model ID.')
  if (e.base === openai.base && /^(?:gpt-[5-9]|codex-|o[34])/.test(id)) e.api = 'responses'
  if (p === openai && env.OPENAI_FORMAT) {
    if (env.OPENAI_FORMAT !== 'responses' && env.OPENAI_FORMAT !== 'chat')
      throw Error('Choose chat or responses for OPENAI_FORMAT.')
    e.api = env.OPENAI_FORMAT
  }
  return { name: `${p.id}/${id}`, context: context(id, e), complete: (req) => complete(e, id, req, options) }
}
