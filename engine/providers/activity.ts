import { todoText } from '../todo.ts'
import { MiB } from '../git/process.ts'
import type { ApprovalTarget, HarnessRequest } from '../types.ts'
import { redact, type Frame } from './process.ts'

function display(value: unknown): string {
  if (value == null) return ''
  const text =
    typeof value === 'string'
      ? value
      : JSON.stringify(
          value,
          (_, v) =>
            typeof v === 'string' && v.length > 4096 && /^(data:image\/|[\w+/]{4096})/.test(v) ? '[binary data]' : v,
          2
        )
  return text.length > 32_768 ? text.slice(0, 32_768) + '\n[truncated]' : text
}

export async function approve(req: HarnessRequest, title: string, detail: unknown, target?: ApprovalTarget) {
  if (req.signal.aborted) return false
  const description = typeof detail === 'string' ? detail : JSON.stringify(detail ?? {}, null, 2)
  // Don't approve an operation whose full details could not be shown.
  if (description.length > 32_768) {
    req.emit({ kind: 'status', text: 'Denied: request too large to review in full.' })
    return false
  }
  const label = redact(title, req)
  const preview = redact(description, req)
  // Keep raw secrets out of the approval card, the wire and the database.
  // Bind redacted exact approvals to their full input. A provider's typed
  // category or explicit refusal to remember is independent of the preview.
  if (target === undefined && (label !== title || preview !== description))
    target = Bun.CryptoHasher.hash('sha256', JSON.stringify([title, description]), 'hex')
  return (await req.approve(label, preview, target)) && !req.signal.aborted
}

export class Activities {
  constructor(private req: HarnessRequest) {}
  private titles = new Map<string, string>()
  private completed = new Set<string>()
  private images = new Set<string>()
  // As in the built-in agent, bound the whole turn as well as each photo.
  private imageBytes = 32_000_000
  private imageChunks = 48
  private lastPlan?: string
  hasText = false

  text(text: string) {
    if (!text || this.req.signal.aborted) return
    this.hasText = true
    this.req.emit({ kind: 'text', text: redact(text, this.req) })
  }

  guidance(id: string) {
    if (this.req.signal.aborted) return
    const update = this.req.nativeSteering?.accept(id)
    if (update)
      this.req.emit({
        kind: 'status',
        title: 'Guidance',
        text: `User guidance: ${redact(update.text, this.req)}`,
        ...update.origin,
      })
  }

  // Codex and ACP publish full replacements, not tool calls. Keep these as
  // statuses: they persist but don't feed repeated plans into the next prompt.
  plan(entries: unknown, field: 'step' | 'content') {
    if (!Array.isArray(entries) || this.req.signal.aborted) return
    const items = []
    for (const entry of entries) {
      const text = entry?.[field]
      if (typeof text !== 'string' || !text.trim()) return
      const state = entry.status
      const status = state === 'completed' ? 'done' : state === 'inProgress' ? 'in_progress' : state
      if (status !== 'pending' && status !== 'in_progress' && status !== 'done' && status !== 'blocked') return
      items.push({ status, text: redact(text, this.req).trim() })
    }
    const text = display(todoText(items))
    if (this.lastPlan === text) return
    this.lastPlan = text
    this.req.emit({ kind: 'status', title: 'Checklist', text })
  }

  tool(id: string, title: string, value: unknown) {
    if (this.titles.has(id)) return
    const label = redact(title, this.req)
    this.titles.set(id, label)
    this.req.emit({ kind: 'tool', id, title: label, text: redact(display(value), this.req) })
  }

  image(data: string, mime?: string, id?: string) {
    if (typeof data !== 'string' || !data || this.req.signal.aborted) return false
    const base64 = data.replace(/^data:image\/[\w.+-]+;base64,/, '')
    if (!base64 || Buffer.byteLength(base64, 'base64') > 10 * MiB) return false
    const kind = base64.startsWith('iVBORw0KGgo')
      ? 'png'
      : base64.startsWith('/9j/')
        ? 'jpeg'
        : base64.startsWith('R0lGOD')
          ? 'gif'
          : base64.startsWith('UklGR')
            ? 'webp'
            : undefined
    if (kind) mime = 'image/' + kind
    if (!mime || !/^image\/(png|jpeg|gif|webp)$/.test(mime)) return false
    const key = `${id || ''}:${Bun.hash(base64)}`
    if (!this.images.has(key)) {
      // Cloud transfers split each large image separately, rounding up to whole chunks.
      const chunks = base64.length > 128 * 1024 ? Math.ceil(base64.length / MiB) : 0
      if (base64.length > this.imageBytes || chunks > this.imageChunks || this.images.size >= 128) return false
      this.imageBytes -= base64.length
      this.imageChunks -= chunks
      this.images.add(key)
      this.req.emit({ kind: 'image', text: '', id, image: { mime, base64 } })
    }
    return true
  }

  hasResult(id: string) {
    return this.completed.has(id)
  }

  result(id: string, output: unknown, failed = false) {
    if (this.hasResult(id)) return
    this.completed.add(id)
    const parts = Array.isArray(output) ? output : [output]
    const messages: string[] = []
    for (const part of parts) {
      const block: Frame = part?.type === 'content' ? part.content : part
      if (block?.type === 'image' || block?.type === 'inputImage') {
        if (failed) continue
        // Dynamic Codex tools use data URLs. Never fetch a URL from a tool result.
        const shown =
          block.type === 'inputImage'
            ? typeof block.imageUrl === 'string' &&
              block.imageUrl.startsWith('data:image/') &&
              this.image(block.imageUrl, undefined, id)
            : this.image(block.data ?? block.source?.data, block.mimeType ?? block.source?.media_type, id)
        if (!shown) messages.push('Image unavailable.')
      } else if (block?.type === 'diff') {
        messages.push(display({ path: block.path, before: block.oldText, after: block.newText }))
      } else if (block != null) {
        messages.push(display(block.type === 'text' ? block.text : block))
      }
    }
    const text = display(messages.join('\n')) || (failed ? 'Failed' : 'Completed')
    this.req.emit({ kind: 'result', id, title: failed ? 'Failed' : this.titles.get(id), text: redact(text, this.req) })
  }
}
