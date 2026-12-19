import { once } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { modelId } from '../agent/loop/controls.ts'
import { publicSetting } from '../agent/roles.ts'
import { id } from '../protocol.ts'
import { check, frames, object, RpcError, type Fields, type Id, type Send } from './protocol.ts'
import { prompt, workspace, type Session } from './turn.ts'

export type Configuration = { env: Record<string, string>; model: string; models: string[] }

type Catalog = {
  env: Record<string, string>
  ids: Set<string>
  current: string
  availableModels: { modelId: string; name: string }[]
  configOptions(current: string): Fields[]
}

function catalog({ env, model, models }: Configuration): Catalog {
  const secrets = Object.entries(env)
    .filter(([key, value]) => value && !publicSetting(key))
    .map(([, value]) => value)
  const ids = new Set<string>()
  for (const name of models) {
    if (!modelId(name)) continue
    if (secrets.some((key) => name === key || name.endsWith(`/${key}`) || (key.length >= 8 && name.includes(key))))
      continue
    if (/\b(?:sk-[\w-]{10,}|gh[pousr]_[\w-]{10,}|github_pat_[\w-]{12,}|AIza[\w-]{20,}|AKIA[A-Z0-9]{16})/.test(name))
      continue
    ids.add(name)
    if (ids.size === 4096) break
  }
  if (!ids.size || (ids.size === 1 && ids.has('default')))
    throw new RpcError(
      -32000,
      'Configure a model API key in Torque or start a local model, then restart the editor agent.'
    )
  const current = ids.has(model) ? model : ids.values().next().value!
  const options = Array.from(ids, (value) => ({ value, name: value }))
  const availableModels = options.map(({ value, name }) => ({ modelId: value, name }))
  const configOptions = (currentValue: string) => [
    { type: 'select', id: 'model', category: 'model', name: 'Model', currentValue, options },
  ]
  return { env, ids, current, availableModels, configOptions }
}

const initialized = {
  protocolVersion: 1,
  agentInfo: { name: 'torque', title: 'Torque', version: '1.0.0' },
  agentCapabilities: {
    loadSession: false,
    promptCapabilities: { image: true, audio: false, embeddedContext: false },
    mcpCapabilities: { http: false, sse: false },
    sessionCapabilities: { close: {}, options: {} },
  },
  authMethods: [],
}
const options = [
  { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' },
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
]

class Editor {
  private ready = false
  private readonly sessions = new Map<string, Session>()
  private readonly permissions = new Map<string, (response: Fields) => void>()
  private readonly requests = new Map<Id, Promise<void>>()
  private loading?: Promise<Catalog>
  private models?: Catalog
  private active = 0

  constructor(
    private readonly send: Send,
    private readonly configure: () => Promise<Configuration>
  ) {}

  private permission = (sessionId: string, toolCall: Fields, signal: AbortSignal) => {
    signal.throwIfAborted()
    const key = id()
    const { promise, resolve } = Promise.withResolvers<boolean>()
    const finish = (allowed: boolean) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      this.permissions.delete(key)
      resolve(allowed && !signal.aborted)
    }
    const abort = () => finish(false)
    const timer = setTimeout(abort, 300_000)
    signal.addEventListener('abort', abort, { once: true })
    this.permissions.set(key, (response) => {
      const outcome = object(response.result) && response.result.outcome
      if (response.jsonrpc !== '2.0' || 'error' in response || 'params' in response || !object(outcome))
        return finish(false)
      if (outcome.outcome === 'cancelled') this.sessions.get(sessionId)?.turn?.controller.abort()
      else finish(outcome.outcome === 'selected' && outcome.optionId === 'allow-once')
    })
    this.send({ id: key, method: 'session/request_permission', params: { sessionId, toolCall, options } })
    return promise
  }

  private async setup(method: string, params: Fields) {
    const { mcpServers, additionalDirectories, systemPrompt, configOptions, sessionId } = params
    check(
      mcpServers === undefined || (Array.isArray(mcpServers) && !mcpServers.length),
      'Editor MCP servers are not supported.'
    )
    check(
      additionalDirectories === undefined || (Array.isArray(additionalDirectories) && !additionalDirectories.length),
      'Only the current workspace is supported.'
    )
    check(systemPrompt == null && sessionId == null, 'Custom system prompts and session resumption are not supported.')
    const editorRoot = params.cwd
    check(typeof editorRoot === 'string')
    const cwd = await workspace(editorRoot)
    this.loading ??= this.configure().then(catalog)
    const models = await this.loading
    this.models = models
    if (method === 'session/options') return { configOptions: models.configOptions(models.current) }
    const requested = params.modelId === undefined ? models.current : params.modelId
    check(typeof requested === 'string' && models.ids.has(requested), 'Unknown model.')
    let model = requested
    if (configOptions !== undefined) {
      check(Array.isArray(configOptions) && configOptions.length <= 64)
      const seen = new Set<string>()
      for (const entry of configOptions) {
        check(object(entry) && typeof entry.configId === 'string' && !seen.has(entry.configId))
        seen.add(entry.configId)
        check(entry.type === undefined || typeof entry.type === 'string')
        check(typeof entry.value === (entry.type === 'boolean' ? 'boolean' : 'string'))
        // ACP requires ignoring unknown or inapplicable initial config values.
        if (
          entry.configId === 'model' &&
          (entry.type === undefined || entry.type === 'select') &&
          typeof entry.value === 'string' &&
          models.ids.has(entry.value)
        )
          model = entry.value
      }
    }
    check(this.sessions.size < 16, 'Too many sessions. Close a session first.')
    const key = id()
    this.sessions.set(key, { sessionId: key, history: [], cwd, editorRoot, model })
    return {
      sessionId: key,
      models: { currentModelId: model, availableModels: models.availableModels },
      configOptions: models.configOptions(model),
    }
  }

  private async request(method: string, params: unknown): Promise<Fields> {
    if (!this.ready && method !== 'initialize') throw new RpcError(-32600, 'Initialize first.')
    if (method === 'initialize') {
      if (this.ready) throw new RpcError(-32600, 'Already initialized.')
      check(object(params))
      const { protocolVersion, clientCapabilities } = params
      check(
        typeof protocolVersion === 'number' &&
          Number.isInteger(protocolVersion) &&
          protocolVersion >= 0 &&
          protocolVersion <= 65535
      )
      check(clientCapabilities === undefined || object(clientCapabilities))
      this.ready = true
      return initialized
    }
    if (method === 'session/new' || method === 'session/options') {
      check(object(params))
      return this.setup(method, params)
    }
    if (
      !['session/set_model', 'session/set_config_option', 'session/cancel', 'session/close', 'session/prompt'].includes(
        method
      )
    )
      throw new RpcError(-32601, 'Method not found')
    check(
      object(params) &&
        typeof params.sessionId === 'string' &&
        params.sessionId.length > 0 &&
        params.sessionId.length <= 256
    )
    const { sessionId } = params
    const session = this.sessions.get(sessionId)
    if (method === 'session/close') {
      this.sessions.delete(sessionId)
      session?.turn?.controller.abort()
      await session?.turn?.done.catch(() => undefined)
      return {}
    }
    if (!session) throw new RpcError(-32002, 'Session not found', { sessionId })
    if (method === 'session/cancel') {
      session.turn?.controller.abort()
      return {}
    }
    const models = this.models!
    if (method !== 'session/prompt') {
      const config = method === 'session/set_config_option'
      if (config) check(params.configId === 'model' && (params.type === undefined || params.type === 'select'))
      const model = config ? params.value : params.modelId
      check(typeof model === 'string' && models.ids.has(model), 'Unknown model.')
      session.model = model
      return config ? { configOptions: models.configOptions(model) } : {}
    }
    check(!session.turn, 'This session already has a prompt in progress.')
    check(this.active < 4, 'Too many concurrent prompts.')
    const controller = new AbortController()
    const done = prompt(session, params.prompt, models.env, models.ids, controller.signal, this.send, this.permission)
    session.turn = { controller, done }
    this.active++
    try {
      return await done
    } finally {
      this.active--
      session.turn = undefined
    }
  }

  private fail(id: Id, error: unknown) {
    const { code, message, data } =
      error instanceof RpcError ? error : new RpcError(-32603, 'Could not load Torque model settings.')
    this.send({ id, error: { code, message, data } })
  }

  receive(line: string | null) {
    let message: unknown
    try {
      message = line === null ? undefined : JSON.parse(line)
    } catch {
      return this.fail(null, new RpcError(-32700, 'Parse error'))
    }
    if (object(message) && !('method' in message) && ('result' in message || 'error' in message)) {
      if (typeof message.id === 'string') this.permissions.get(message.id)?.(message)
      return
    }
    if (
      !object(message) ||
      message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string' ||
      'result' in message ||
      'error' in message
    )
      return this.fail(null, new RpcError(-32600, 'Invalid request'))
    const { id, method, params } = message
    if (id === undefined) {
      if (method === 'session/cancel' && object(params) && typeof params.sessionId === 'string')
        this.sessions.get(params.sessionId)?.turn?.controller.abort()
      return
    }
    if (
      id !== null &&
      !(typeof id === 'string' && id.length <= 256) &&
      !(typeof id === 'number' && Number.isSafeInteger(id))
    )
      return this.fail(null, new RpcError(-32600, 'Invalid request ID'))
    if (this.requests.has(id) || this.requests.size >= 32)
      return this.fail(id, new RpcError(-32600, 'Duplicate ID or too many pending requests.'))
    // Do not wait for a turn here: its approval responses and cancellation arrive on this same stream.
    const task = this.request(method, params)
      .then(
        (result) => this.send({ id, result }),
        (error) => this.fail(id, error)
      )
      .finally(() => this.requests.delete(id))
    this.requests.set(id, task)
  }

  async close() {
    for (const session of this.sessions.values()) session.turn?.controller.abort()
    await Promise.all(this.requests.values())
    this.sessions.clear()
  }
}

export async function serve(input: Readable, output: Writable, configure: () => Promise<Configuration>) {
  const editor = new Editor((message) => {
    if (!output.destroyed) output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }, configure)
  const stop = () => input.destroy()
  output.once('error', stop)
  try {
    for await (const line of frames(input)) {
      editor.receive(line)
      if (output.writableNeedDrain) await once(output, 'drain')
    }
  } finally {
    await editor.close()
    if (output.writableNeedDrain) await once(output, 'drain')
    output.removeListener('error', stop)
  }
}
