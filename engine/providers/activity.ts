import type { HarnessRequest } from '../types.ts'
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

export async function approve(req: HarnessRequest, title: string, detail: unknown) {
  if (req.signal.aborted) return false
  const description = typeof detail === 'string' ? detail : JSON.stringify(detail ?? {}, null, 2)
  // Don't approve an operation whose full details could not be shown.
  if (description.length > 32_768) {
    req.emit({ kind: 'status', text: 'Denied: request too large to review in full.' })
    return false
  }
  return (await req.approve(redact(title, req), redact(description, req))) && !req.signal.aborted
}

export class Activities {
  constructor(private req: HarnessRequest) {}
  private titles = new Map<string, string>()
  private completed = new Set<string>()
  private images = new Set<string>()
  hasText = false

  text(text: string) {
    if (!text || this.req.signal.aborted) return
    this.hasText = true
    this.req.emit({ kind: 'text', text: redact(text, this.req) })
  }

  tool(id: string, title: string, value: unknown) {
    if (this.titles.has(id)) return
    const label = redact(title, this.req)
    this.titles.set(id, label)
    this.req.emit({ kind: 'tool', id, title: label, text: redact(display(value), this.req) })
  }

  image(data: string, mime?: string, id?: string) {
    if (!data || this.req.signal.aborted) return false
    const base64 = data.replace(/^data:image\/[\w.+-]+;base64,/, '')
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
      this.images.add(key)
      this.req.emit({ kind: 'image', text: '', id, image: { mime, base64 } })
    }
    return true
  }

  result(id: string, output: unknown, failed = false) {
    if (this.completed.has(id)) return
    this.completed.add(id)
    const parts = Array.isArray(output) ? output : [output]
    const messages: string[] = []
    for (const part of parts) {
      const block: Frame = part?.type === 'content' ? part.content : part
      if (block?.type === 'image') {
        this.image(block.data ?? block.source?.data, block.mimeType ?? block.source?.media_type, id)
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
