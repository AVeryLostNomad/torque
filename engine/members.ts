import { Worker } from 'node:worker_threads'
import { z } from 'zod'
import type { Broadcast } from './mesh.ts'
import type { Member, MemberQuery } from './members/types.ts'
import { sensitive, validate } from './git/files.ts'
import { privatePath } from './git/safety.ts'

const file = z.object({
  path: z.string().max(4096).refine(path => {
    try { validate(path) } catch { return false }
    return !sensitive(path) && !privatePath(path)
  }),
  text: z.string().max(1 << 20),
})
const request = file.extend({ offset: z.number().int().positive(), others: z.array(file).max(32) })

/** One active editor. Keep its type graph warm, never queue a backlog of
 * snapshots while the compiler starts, and drop everything on checkout change. */
export class Members {
  private worker?: Worker
  private cwd = ''
  private active?: string
  private next?: { id: string; query: MemberQuery }
  private timer?: NodeJS.Timeout

  constructor(private home: string, private send: Broadcast) {}

  watch(cwd: string, paths: string[]) {
    if (this.worker && (this.cwd !== cwd || !paths.length)) this.close()
  }

  complete(cwd: string, id: string, input: unknown) {
    const parsed = request.safeParse(input)
    if (!parsed.success || parsed.data.text[parsed.data.offset - 1] !== '.' ||
        parsed.data.others.reduce((n, file) => n + file.text.length, 0) > 2 << 20) {
      this.send('fileMembers', { id, items: [] })
      return
    }
    if (cwd !== this.cwd) this.close()
    if (!this.worker) {
      this.cwd = cwd
      // Bun embeds extra executable entries as .js, and resolves .js to .ts
      // in development. Resolve beside the engine, never in the checkout.
      const worker = this.worker = new Worker(new URL('./member-worker.js', import.meta.url), {
        workerData: { cwd, home: this.home },
      })
      worker.on('message', (items: Member[]) => {
        if (this.worker !== worker) return
        const next = this.next
        this.next = undefined
        if (next) return this.run(next.id, next.query)
        this.send('fileMembers', { id: this.active, items })
        this.active = undefined
        clearTimeout(this.timer)
        this.timer = setTimeout(() => this.close(), 120_000).unref()
      })
      worker.on('error', error => {
        if (this.worker === worker) console.error('Member completion failed:', error)
      })
      worker.on('exit', () => {
        if (this.worker === worker) this.close()
      })
      worker.unref()
    }
    if (this.active) this.next = { id, query: parsed.data }
    else this.run(id, parsed.data)
  }

  private run(id: string, query: MemberQuery) {
    this.active = id
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.close(), 15_000).unref()
    this.worker!.postMessage(query)
  }

  close() {
    clearTimeout(this.timer)
    const id = this.next?.id ?? this.active
    if (id) this.send('fileMembers', { id, items: [] })
    this.active = this.next = undefined
    void this.worker?.terminate()
    this.worker = undefined
    this.cwd = ''
  }
}
