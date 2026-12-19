import { id, type Frame } from './protocol.ts'
import type { Broadcast, Mesh } from './mesh.ts'
import type { Room } from './room.ts'
import type { Inspection, Interaction, Picture, PreviewTarget } from './types.ts'
import * as preview from './preview/index.ts'
import * as actions from './actions/index.ts'

type Feed = {
  room: Room
  thread: string
  target: PreviewTarget
  abort: AbortController
  last?: Picture
  session?: { interact(action: Interaction): Promise<Inspection>; close(): Promise<void> }
  sending: boolean
  lastSent?: Picture
  timer?: ReturnType<typeof setInterval>
}
type Job = { room: Room; thread: string; abort: AbortController; source: string; output: string; exit?: number }
export class Outputs {
  private feeds = new Map<string, Feed>()
  private remote?: Frame
  readonly jobs = new Map<string, Job>()
  constructor(
    private mesh: Mesh,
    private send: Broadcast
  ) {}
  private here(room: Room, thread: string) {
    return this.mesh.active === room && room.selected === thread
  }
  private async publish(feed: Feed, heartbeat = false) {
    const { room, thread, last: image } = feed
    if (
      feed.sending ||
      !image ||
      feed.abort.signal.aborted ||
      !this.mesh.online ||
      room.project.local ||
      (image === feed.lastSent && !heartbeat)
    )
      return
    feed.sending = true
    try {
      await room.channel.call({
        op: 'frame',
        project: room.project.id,
        thread,
        label: feed.target.label || feed.target.value,
        image,
      })
      feed.lastSent = image
    } finally {
      feed.sending = false
    }
  }
  private render(feed: Feed) {
    if (this.mesh.watching && feed.last && this.here(feed.room, feed.thread))
      this.send('frame', {
        image: feed.last,
        label: feed.target.label || feed.target.value,
        device: this.mesh.actor.deviceId,
        thread: feed.thread,
      })
  }
  received(frame: Frame | null) {
    if (frame?.device === this.mesh.actor.deviceId) return
    const thread = this.mesh.active?.selected
    if (thread && this.feeds.has(thread)) return
    this.remote = frame || undefined
    this.send('frame', { image: frame?.image, device: frame?.device, label: frame?.label, thread })
  }
  watch(enabled: boolean) {
    this.mesh.watch(enabled)
    this.remote = undefined
    const room = this.mesh.active
    const feed = room && this.feeds.get(room.selected)
    if (enabled && feed) this.render(feed)
  }
  async start(room: Room, thread: string, target: PreviewTarget, cwd: string) {
    await this.stop(thread)
    const feed: Feed = { room, thread, target, abort: new AbortController(), sending: false }
    this.feeds.set(thread, feed)
    const failed = (message: string) => {
      if (this.feeds.get(thread) !== feed) return
      this.send('error', { message: `Preview: ${message}` })
      void this.stop(thread).catch((err) => this.send('error', { message: String(err) }))
    }
    try {
      const session = await preview.open(
        target,
        cwd,
        (image) => {
          if (feed.abort.signal.aborted) return
          feed.last = image
          this.render(feed)
        },
        failed,
        feed.abort.signal
      )
      if (feed.abort.signal.aborted) {
        await session.close()
        return
      }
      feed.session = session
      if (this.mesh.online && !room.project.local) {
        let ticks = 0
        feed.timer = setInterval(
          () => void this.publish(feed, ++ticks % 50 === 0).catch((err) => failed(String(err))),
          220
        )
      }
      if (this.here(room, thread)) this.send('previewStarted', { thread, label: target.label || target.value })
    } catch (err) {
      if (this.feeds.get(thread) === feed) this.feeds.delete(thread)
      feed.abort.abort()
      throw err
    }
  }
  async stop(thread: string) {
    const feed = this.feeds.get(thread)
    if (!feed) {
      if (this.remote && this.mesh.active?.selected === thread) {
        await this.mesh.ask(this.mesh.active, this.remote.device, 'interact', { thread, stop: true })
        this.received(null)
      }
      return
    }
    this.feeds.delete(thread)
    feed.abort.abort()
    clearInterval(feed.timer)
    await feed.session?.close()
    if (this.here(feed.room, thread)) this.send('frame', { thread })
    if (this.mesh.online && !feed.room.project.local)
      await feed.room.channel.call({ op: 'frame', project: feed.room.project.id, thread, label: '', image: null })
  }
  async interact(room: Room, thread: string, action: Interaction, remoteAllowed = true): Promise<Inspection> {
    const feed = this.feeds.get(thread)
    if (feed?.room === room && feed.session) return feed.session.interact(action)
    if (remoteAllowed && this.remote && this.remote.thread === thread) {
      // Feedback must refer to the exact frame the viewer saw, even if
      // the source is moving or belongs to a different project member.
      if (action.kind === 'crop' || action.kind === 'snapshot') return preview.feedback(this.remote.image, action)
      return this.mesh.ask<Inspection>(room, this.remote.device, 'interact', { thread, action })
    }
    throw Error('Open a preview on this device first.')
  }
  detect(room: Room, thread: string, cwd: string, output: string) {
    if (this.feeds.has(thread)) return
    const target = preview.detect(output)
    if (target?.kind === 'ios' && this.here(room, thread)) {
      this.send('targets', { project: room.project.id, targets: [{ ...target, label: 'Detected iOS Simulator' }] })
      this.send('notice', { message: 'iOS Simulator detected. Choose Live preview to share its screen.' })
    } else if (target && (target.kind === 'web' || target.kind === 'image')) {
      void this.start(room, thread, target, cwd).catch((err) =>
        this.send('error', { message: `Preview: ${String(err)}` })
      )
    }
  }
  async run(
    room: Room,
    thread: string,
    cwd: string,
    source: string,
    options: { background?: boolean; shell?: actions.Shell; signal?: AbortSignal } = {}
  ) {
    const key = id()
    const job: Job = { room, thread, source, output: '', abort: new AbortController() }
    for (const [old, past] of this.jobs) if (this.jobs.size >= 12 && past.exit !== undefined) this.jobs.delete(old)
    this.jobs.set(key, job)
    const signal = options.signal ? AbortSignal.any([job.abort.signal, options.signal]) : job.abort.signal
    this.send('job', { id: key, thread, source, project: room.project.id })
    const append = (text: string) => {
      job.output = (job.output + text).slice(-180_000)
      this.send('terminal', { id: key, text })
      this.detect(room, thread, cwd, job.output.slice(-1024))
    }
    const finished = actions
      .run(source, cwd, append, signal, options.shell)
      .then(
        (code) => {
          job.exit = code
          return { text: `Exit ${code}\n${job.output.slice(-40_000)}` }
        },
        (err) => {
          job.exit = signal.aborted ? 130 : 1
          append(signal.aborted ? '\nStopped.' : `\n${String(err)}`)
          return { text: `Exit ${job.exit}\n${job.output.slice(-40_000)}` }
        }
      )
      .finally(() => this.send('jobExit', { id: key, code: job.exit }))
    if (options.background)
      return { text: `Started ${key}. Output is in the terminal. Use torque_preview to open a local URL.` }
    return finished
  }
  async close() {
    for (const job of this.jobs.values()) job.abort.abort()
    await Promise.allSettled([...this.feeds.keys()].map((thread) => this.stop(thread)))
  }
}
