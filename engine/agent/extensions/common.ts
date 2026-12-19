import { delimiter, isAbsolute } from 'node:path'
import { z } from 'zod'
import type { Inspection } from '../../types.ts'
import type { DirectRequest, Tool } from '../contracts.ts'

export function tool<S extends z.ZodObject>(
  name: string,
  description: string,
  schema: S,
  run: (args: z.output<S>) => Promise<Inspection>
): Tool {
  return {
    name,
    description,
    inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
    async run(input) {
      const parsed = schema.safeParse(input)
      if (!parsed.success) throw Error(`Invalid ${name} arguments. Check the input schema.`)
      return run(parsed.data)
    },
  }
}

// Redact before clipping. Service errors never include raw network diagnostics or response bodies.
export function clean(req: DirectRequest, text: string) {
  for (const [key, value] of Object.entries(req.env ?? {})) {
    if (value && /key|token|secret|password|credential/i.test(key)) text = text.replaceAll(value, '[redacted]')
  }
  return text
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/\b(?:sk-|fc-|gh[pousr]_|github_pat_|AIza|xox[baprs]-)[\w-]{12,}/g, '[redacted]')
    .replace(
      /\b(?:bearer\s+|(?:api[_-]?key|token|password|secret|signature|credential)["']?\s*[:=]\s*["']?)[^\s"'&,}]+/gi,
      '[redacted]'
    )
    .replace(/([?&])(?:key|auth|code|access_token|x-amz-signature)=[^&#\s"']+/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^\s/]+@/gi, '$1[redacted]@')
}

export function result(req: DirectRequest, raw: string): Inspection {
  const text = clean(req, raw)
  return { text: text.length > 64_000 ? `${text.slice(0, 64_000)}\n[Output truncated]` : text }
}

export async function approve(req: DirectRequest, title: string, detail: string) {
  req.signal.throwIfAborted()
  if (clean(req, title) !== title || clean(req, detail) !== detail)
    throw Error('Refusing to send suspected credentials.')
  if (/[\u202a-\u202e\u2066-\u2069]/.test(detail)) throw Error('Unsafe direction controls in approval request.')
  const cancelled = Promise.withResolvers<never>()
  const abort = () => cancelled.reject(req.signal.reason)
  req.signal.addEventListener('abort', abort, { once: true })
  try {
    const accepted = await Promise.race([req.approve(title, detail), cancelled.promise])
    req.signal.throwIfAborted()
    if (!accepted) throw Error('Permission denied.')
  } finally {
    req.signal.removeEventListener('abort', abort)
  }
}

export function key(req: DirectRequest, name: string) {
  const value = req.env?.[name]?.trim()
  if (!value) throw Error(`Configure ${name} on this device to use this tool.`)
  return value
}

export async function bytes(response: Response, limit: number) {
  const chunks: Uint8Array[] = []
  let size = 0
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > limit) throw Error('Response exceeds the size limit.')
      chunks.push(chunk)
    }
  }
  return Buffer.concat(chunks, size)
}

export function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw Error('Invalid JSON response.')
  }
}

export async function request(req: DirectRequest, url: string, init: RequestInit, limit = 4 * 1024 * 1024) {
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(180_000)])
  const host = new URL(url).hostname
  const response = await fetch(url, { ...init, signal, redirect: 'manual' }).catch(() => {
    signal.throwIfAborted()
    throw Error(`Could not connect to ${host}.`)
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw Error(`${host} returned HTTP ${response.status}.`)
  }
  return bytes(response, limit)
}

// Never inherit developer credentials, proxy variables, runtime options or a workspace-relative PATH.
export const windows = process.platform === 'win32'
export function childEnv(): NodeJS.ProcessEnv {
  return {
    PATH: (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter),
    ...(windows && { SystemRoot: process.env.SystemRoot || 'C:\\Windows' }),
  }
}
