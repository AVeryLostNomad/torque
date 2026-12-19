export type Endpoint = {
  id: string
  base: string
  api: 'chat' | 'anthropic' | 'google' | 'responses'
  key?: string
}

export class ModelError extends Error {}
export class RateLimit extends ModelError {}

const statusHelp: Record<number, string> = {
  400: 'Check the model name, tools and image support.',
  401: 'Check your API key.',
  402: 'Check billing or remaining credits.',
  403: 'Check API key permissions and model access.',
  404: 'Check the API base URL and model name.',
  413: 'Reduce the prompt or image size.',
  422: 'Check model, tools and image support.',
  429: 'Rate limit or quota exceeded.',
}

// Never follow redirects with credentials or the conversation. Do not interpolate
// server errors, request URLs or fetch exceptions: all may contain credentials.
export async function request(
  endpoint: Endpoint,
  path: string,
  signal: AbortSignal,
  body?: unknown
): Promise<Response> {
  signal.throwIfAborted()
  const { id, api, key, base } = endpoint
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (api === 'anthropic') headers['anthropic-version'] = '2023-06-01'
  if (key) {
    if (api === 'google' && id !== 'vertex') headers['x-goog-api-key'] = key
    else if (api === 'anthropic') headers['x-api-key'] = key
    else headers.Authorization = `Bearer ${key}`
  }
  const init: RequestInit = { headers, signal, redirect: 'manual' }
  if (body) {
    init.method = 'POST'
    init.body = JSON.stringify(body)
  }
  let response: Response
  try {
    response = await fetch(base + path, init)
  } catch {
    signal.throwIfAborted()
    throw new ModelError(`${id}: could not connect. Check the endpoint and network.`)
  }
  if (!response.ok) {
    const status = response.status
    let help = status >= 300 && status < 400 ? 'Redirect refused. Use the final API URL.' : statusHelp[status]
    // Only a real context overflow should trigger the loop's compaction retry.
    if (response.body && (status === 400 || status === 422)) {
      const reader = response.body.getReader()
      const chunk = await reader.read().catch(() => undefined)
      void reader.cancel().catch(() => {})
      signal.throwIfAborted()
      const detail = new TextDecoder().decode(chunk?.value?.subarray(0, 8192))
      if (
        /context[_ ]length|context window|too many input tokens|prompt is too long|exceeds? the maximum number of tokens/i.test(
          detail
        )
      )
        help = 'Model context length exceeded.'
    } else void response.body?.cancel().catch(() => {})
    const message = `${id}: HTTP ${status}. ${help ?? 'Provider request failed.'}`
    throw status === 429 ? new RateLimit(message) : new ModelError(message)
  }
  return response
}

export function json(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    throw new ModelError('Invalid JSON from model provider.')
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ModelError('Malformed model response.')
  return value as Record<string, unknown>
}

export function array(value: unknown): unknown[] {
  if (value == null) return []
  if (!Array.isArray(value)) throw new ModelError('Malformed model response list.')
  return value
}

export function string(value: unknown): string {
  if (value == null) return ''
  if (typeof value !== 'string') throw new ModelError('Malformed model response field.')
  return value
}

// SSE frames may span arbitrary UTF-8 and CRLF boundaries. Keep the reader
// cancellable even for servers that leave a connection open after [DONE].
async function* lines(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  try {
    for (;;) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      const offset = pending.endsWith('\r') ? pending.length - 1 : pending.length
      pending += decoder.decode(value, { stream: !done })
      let start = 0
      for (let i = offset; i < pending.length; i++) {
        const ch = pending[i]
        if (ch !== '\n' && ch !== '\r') continue
        if (ch === '\r' && i + 1 === pending.length && !done) break
        yield pending.slice(start, i)
        if (ch === '\r' && pending[i + 1] === '\n') i++
        start = i + 1
      }
      pending = pending.slice(start)
      if (done) break
    }
    if (pending) yield pending
    yield ''
  } finally {
    void reader.cancel().catch(() => {})
  }
}

export async function* events(response: Response, signal: AbortSignal) {
  if (!response.body) throw new ModelError('Empty provider response.')
  if (!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
    const value = json(await response.text())
    for (const item of Array.isArray(value) ? value : [value]) yield object(item)
    return
  }
  let data = ''
  for await (const line of lines(response.body, signal)) {
    if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).replace(/^ /, '')
    if (line || !data) continue
    if (data.trim() === '[DONE]') {
      yield { type: '[DONE]' }
      return
    }
    yield object(json(data))
    data = ''
  }
}
