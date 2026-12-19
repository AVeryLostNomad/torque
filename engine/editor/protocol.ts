export type Fields = Record<string, unknown>
export type Id = string | number | null
export type Send = (message: Fields) => void

export function object(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: Fields) {
    super(message)
  }
}

export function check(condition: unknown, message = 'Invalid params'): asserts condition {
  if (!condition) throw new RpcError(-32602, message)
}

// Bound the line before parsing. Discard the rest of a bad frame, not the next RPC.
const maxFrame = 16 * 1024 * 1024
export async function* frames(input: AsyncIterable<Uint8Array>) {
  let decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  let bytes = 0
  for await (const chunk of input) {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start)
      const end = newline === -1 ? chunk.length : newline
      bytes += end - start
      if (bytes <= maxFrame) {
        try {
          pending += decoder.decode(chunk.subarray(start, end), { stream: newline === -1 })
        } catch {
          bytes = maxFrame + 1
        }
      }
      if (newline === -1) break
      if (bytes > maxFrame) {
        decoder = new TextDecoder('utf-8', { fatal: true })
        yield null
      } else if (pending.trim()) yield pending
      bytes = 0
      pending = ''
      start = newline + 1
    }
  }
  if (bytes) {
    try {
      pending += decoder.decode()
    } catch {
      bytes = maxFrame + 1
    }
    if (bytes > maxFrame) yield null
    else if (pending.trim()) yield pending
  }
}
