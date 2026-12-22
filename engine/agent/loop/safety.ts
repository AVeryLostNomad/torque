import type { DirectRequest } from '../contracts.ts'
import { publicSetting } from '../roles.ts'

export type Clean = (text: string) => string

export function redactor(req: DirectRequest): Clean {
  const secrets = [...Object.entries(req.env || {}), ...Object.entries(req.mcp?.env || {})]
    .filter(([name, value]) => value && !publicSetting(name))
    .map(([, value]) => value)
    .sort((a, b) => b.length - a.length)
  return (value) => {
    for (const secret of secrets) if (value.includes(secret)) value = value.replaceAll(secret, '[redacted]')
    return value
      .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]')
      .replace(
        /\b(?:sk-[\w-]{10,}|gh[pousr]_[\w-]{10,}|github_pat_[\w-]{12,}|AIza[\w-]{20,}|AKIA[A-Z0-9]{16})/g,
        '[redacted]'
      )
      .replace(
        /(\bbearer\s+|(?:api[_-]?key|token|authorization|password|secret)["']?\s*[:=]\s*["']?(?:bearer\s+)?)([^\s"',;}]+)/gi,
        '$1[redacted]'
      )
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
  }
}

export function visible(text: string) {
  return text.replace(/<(think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
}

export function reason(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// A pending human interaction can outlive a stopped turn. Never resume an approved operation after cancellation.
export async function interruptible<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  const stop = Promise.withResolvers<never>()
  const aborted = () => stop.reject(signal.reason)
  // A synchronous delta can trigger a rule before complete() even returns its promise.
  if (signal.aborted) aborted()
  else signal.addEventListener('abort', aborted, { once: true })
  try {
    return await Promise.race([stop.promise, work])
  } finally {
    signal.removeEventListener('abort', aborted)
  }
}

export function guarded(req: DirectRequest, clean: Clean, readOnly: boolean): DirectRequest {
  const refused = new Set<string>()
  let imageBytes = 32_000_000
  const { signal } = req
  return {
    ...req,
    emit(event) {
      if (signal.aborted) return
      if (event.image) {
        const size = event.image.base64.length
        if (size > 14_000_000 || size > imageBytes) {
          req.emit({ kind: 'status', text: 'Image omitted from the conversation: attachment size limit reached.' })
          return
        }
        imageBytes -= size
      }
      req.emit({
        ...event,
        text: clean(event.text),
        title: event.title && clean(event.title).slice(0, 4096),
        id: event.id && clean(event.id).slice(0, 256),
        image: event.image?.name ? { ...event.image, name: clean(event.image.name).slice(0, 256) } : event.image,
      })
    },
    async approve(title, detail, target) {
      signal.throwIfAborted()
      if (readOnly) return false
      if (detail.length > 32_768 || clean(detail) !== detail || clean(title) !== title)
        throw Error(
          'Cannot approve an operation with sensitive or oversized details. Use a smaller, non-secret request.'
        )
      const key = `${title}\n${detail}`
      if (refused.has(key)) return false
      const allowed = await interruptible(signal, req.approve(title, detail, target))
      if (!allowed) refused.add(key)
      return allowed && !signal.aborted
    },
  }
}

// Keep the unfinished word (including split secret prefixes) private. Hold sensitive lines,
// multi-line keys and reasoning blocks until they can be sanitized as a whole.
export function stream(req: DirectRequest) {
  let pending = ''
  let received = 0
  let held = Object.values(req.env || {}).some((value) => /\s/.test(value))
  const publish = (text: string) => {
    const body = visible(text)
    if (body) req.emit({ kind: 'text', text: body })
  }
  return {
    delta(text: string) {
      if (req.signal.aborted || !text) return
      pending += text
      received += text.length
      if (held) return
      if (
        pending.length > 4096 ||
        /<(?:think|analysis|reasoning)|-----BEGIN|bearer\b|api[_-]?key\b|token\b|authorization\b|password\b|secret\b/i.test(
          pending
        )
      ) {
        held = true
        return
      }
      const end = Math.max(pending.lastIndexOf(' '), pending.lastIndexOf('\n')) + 1
      if (!end) return
      publish(pending.slice(0, end))
      pending = pending.slice(end)
    },
    finish(text: string) {
      publish(pending + text.slice(received))
      pending = ''
    },
  }
}
