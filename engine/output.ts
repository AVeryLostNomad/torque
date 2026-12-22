import { dirname } from 'node:path'
import { id, type Frame } from './protocol.ts'
import type { Broadcast, Mesh } from './mesh.ts'
import type { Room } from './room.ts'
import type { Inspection, Interaction, Picture, PreviewTarget, ScriptResult } from './types.ts'
import * as preview from './preview/index.ts'
import * as actions from './actions/index.ts'

type Feed = {
  room: Room
  thread: string
  target: PreviewTarget
  abort: AbortController
  last?: Picture
  url?: string
  session?: { interact(action: Interaction): Promise<Inspection>; close(): Promise<void> }
  sending: boolean
  lastSent?: Picture
  timer?: ReturnType<typeof setInterval>
}
type Job = {
  room: Room
  thread: string
  abort: AbortController
  source: string
  device: string
  tag: string
  cwd: string
  output: string
  exit?: number
  done?: Promise<ScriptResult>
}
// `tag` is the caller's own label for the job, sent back with it. `exited`
// hears the exit code once the job has ended.
type RunOptions = { shell?: actions.Shell; signal?: AbortSignal; tag?: string; exited?: (code: number) => void }
export class Outputs {
  private feeds = new Map<string, Feed>()
  private remote?: Frame
  readonly jobs = new Map<string, Job>()
  constructor(
    private mesh: Mesh,
    private send: Broadcast
  ) {}
  get busy() {
    if (this.feeds.size) return true
    for (const job of this.jobs.values()) if (job.exit === undefined) return true
    return false
  }
  private describe(id: string, { room, thread, source, device, tag, cwd }: Job) {
    return { id, project: room.project.id, thread, source, device, tag, cwd }
  }
  replay() {
    for (const [id, job] of this.jobs)
      this.send('job', { ...this.describe(id, job), restored: true, text: job.output, exit: job.exit })
    const room = this.mesh.active
    const feed = room && this.feeds.get(room.selected)
    if (feed?.session) this.send('previewStarted', { thread: feed.thread, label: feed.target.label || feed.target.value })
  }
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
        // Keep this local. Explicit null means no link (native capture or
        // blocked navigation); older workers sent only a display label.
        url: feed.url ?? null,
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
        (image, url) => {
          if (feed.abort.signal.aborted) return
          feed.last = image
          feed.url = url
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
  // A job is listed in the terminal of the device that asked for it, named
  // after the device it runs on.
  private open(room: Room, thread: string, source: string, device: string, tag = '', cwd = '') {
    const key = id()
    const job: Job = { room, thread, source, device, tag, cwd, output: '', abort: new AbortController() }
    for (const [old, past] of this.jobs) if (this.jobs.size >= 12 && past.exit !== undefined) this.jobs.delete(old)
    this.jobs.set(key, job)
    this.send('job', this.describe(key, job))
    const append = (text: string) => {
      job.output = (job.output + text).slice(-180_000)
      this.send('terminal', { id: key, text })
    }
    return { key, job, append }
  }
  private launch(room: Room, thread: string, cwd: string, source: string, options: RunOptions) {
    const { key, job, append } = this.open(room, thread, source, this.mesh.actor.deviceId, options.tag, cwd)
    const signal = options.signal ? AbortSignal.any([job.abort.signal, options.signal]) : job.abort.signal
    const output = (text: string) => {
      append(text)
      // A preview is shared with a conversation; the draft has none.
      if (thread) this.detect(room, thread, cwd, job.output.slice(-1024))
    }
    const done = job.done = actions
      .run(source, cwd, output, signal, options.shell, { GIT_CEILING_DIRECTORIES: dirname(cwd) }, { root: cwd })
      .then(
        (code) => code,
        (err) => {
          output(signal.aborted ? '\nStopped.' : `\n${String(err)}`)
          return signal.aborted ? 130 : 1
        }
      )
      .then((code): ScriptResult => {
        job.exit = code
        job.done = undefined
        this.send('jobExit', { id: key, code })
        options.exited?.(code)
        return { code, output: job.output.slice(-40_000) }
      })
    return { key, done }
  }
  async run(
    room: Room,
    thread: string,
    cwd: string,
    source: string,
    options: RunOptions & { background?: boolean } = {}
  ) {
    const { key, done } = this.launch(room, thread, cwd, source, options)
    if (options.background)
      return { text: `Started ${key}. Output is in the terminal. Use torque_preview to open a local URL.` }
    const { code, output } = await done
    return { text: `Exit ${code}\n${output}` }
  }
  /** Run for another device of this account, which waits for the result. */
  script(room: Room, thread: string, cwd: string, source: string, shell?: actions.Shell, signal?: AbortSignal) {
    return this.launch(room, thread, cwd, source, { shell, signal }).done
  }
  /** Run on another device of this account. The job is listed at once. Its
   * output arrives with the reply, once the script has finished there. */
  async runRemote(room: Room, thread: string, device: string, source: string, options: RunOptions = {}) {
    const { key, job, append } = this.open(room, thread, source, device, options.tag)
    const signal = job.abort.signal
    try {
      const target = this.mesh.devices.find((d) => d.id === device)
      if (room.project.local || !this.mesh.online)
        throw Error('Running on another device requires a shared GitHub project.')
      if (!target?.online) throw Error(`${target?.name || 'That device'} is offline. Choose another device.`)
      if (!target.accepting) throw Error(`Enable remote execution on ${target.name} first.`)
      append(`Running on ${target.name}…\n`)
      const body = { thread, source, shell: options.shell, job: key }
      const result = await this.mesh.ask<ScriptResult>(room, device, 'script', body, 30 * 60_000, signal)
      if (typeof result?.output !== 'string' || !Number.isInteger(result.code))
        throw Error('The device returned an invalid result.')
      append(result.output.slice(-40_000))
      job.exit = result.code
    } catch (err) {
      if (signal.aborted) {
        job.exit = 130
        const stopped = await this.mesh.ask(room, device, 'script', { stop: key }, 10_000).then(
          () => true,
          () => false
        )
        append(stopped ? '\nStopped.' : '\nStopped waiting. The device did not confirm that the script was stopped.')
      } else {
        job.exit = 1
        append(`\n${err instanceof Error ? err.message : String(err)}`)
      }
    } finally {
      this.send('jobExit', { id: key, code: job.exit })
      options.exited?.(job.exit ?? 1)
    }
  }
  async close() {
    const closing: Promise<unknown>[] = []
    for (const job of this.jobs.values()) {
      job.abort.abort()
      if (job.done) closing.push(job.done)
    }
    for (const thread of this.feeds.keys()) closing.push(this.stop(thread))
    await Promise.allSettled(closing)
  }
}
