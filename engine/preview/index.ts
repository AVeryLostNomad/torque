import { realpath } from 'node:fs/promises'
import type { Inspection, Interaction, Picture, PreviewTarget } from '../types.ts'
import { nativeSource, simulators, windows } from './native.ts'
import { crop, picture } from './picture.ts'
import { imageSource, projectTargets } from './targets.ts'
import { webSource } from './web.ts'

export { detect } from './targets.ts'

export async function discover(cwd: string): Promise<PreviewTarget[]> {
  // Xcode, screen-recording permissions and window enumeration are independent.
  const [project, ios, apps] = await Promise.all([
    projectTargets(cwd),
    simulators().catch(() => []),
    windows().catch(() => []),
  ])
  return [...project, ...ios, ...apps]
}

type Source = {
  capture(): Promise<Picture | undefined>
  pageUrl?(): string | undefined
  interact?(action: Interaction): Promise<Inspection>
  close?(): Promise<void>
}

async function sourceFor(target: PreviewTarget, cwd: string, signal: AbortSignal): Promise<Source> {
  if (target.kind === 'web') return webSource(target.value, signal)
  if (target.kind === 'image') {
    const read = imageSource(await realpath(cwd), target.value)
    return {
      async capture() {
        const data = await read()
        if (data) return picture(data, true)
      },
    }
  }
  const native = await nativeSource(target, signal)
  return { capture: async () => picture(await native.capture()), close: native.close }
}

function validate(action: Interaction) {
  if (['move', 'click', 'inspect', 'scroll', 'crop'].includes(action.kind)) {
    if (!('x' in action) || ![action.x, action.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) {
      throw new Error('Expected normalized preview coordinates between 0 and 1')
    }
  }
  if (action.kind === 'crop' && ![action.width, action.height].every((n) => Number.isFinite(n) && n > 0 && n <= 1)) {
    throw new Error('Expected normalized positive crop dimensions')
  }
  if (action.kind === 'scroll' && !Number.isFinite(action.dy)) throw new Error('Invalid scroll distance')
  if (action.kind === 'type' || action.kind === 'key') {
    if (typeof action.text !== 'string' || action.text.length > (action.kind === 'key' ? 64 : 65536)) {
      throw new Error('Invalid preview input text')
    }
  }
}

export async function feedback(
  image: Picture,
  action: Extract<Interaction, { kind: 'snapshot' | 'crop' }>
): Promise<Inspection> {
  if (action.kind === 'snapshot') return { text: 'Snapshot', image }
  validate(action)
  return { text: 'Selected region', image: await crop(image, action) }
}

export async function open(
  target: PreviewTarget,
  cwd: string,
  frame: (image: Picture, url?: string) => void,
  failure: (message: string) => void,
  signal: AbortSignal
) {
  signal.throwIfAborted()
  const stop = new AbortController()
  const lifetime = AbortSignal.any([signal, stop.signal])
  const source = await sourceFor(target, cwd, lifetime)
  let last: Picture | undefined
  let lastUrl: string | undefined
  let timer: Timer | undefined
  let closing: Promise<void> | undefined
  let tail = Promise.resolve()

  // One operation in flight: never overlap screenshots, interleave mouse down/up,
  // or tear down a temporary profile while a capture still holds a file open.
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = tail.then(() => {
      lifetime.throwIfAborted()
      return work()
    })
    tail = result.then(
      () => {},
      () => {}
    )
    return result
  }
  function close(): Promise<void> {
    if (closing) return closing
    signal.removeEventListener('abort', cancel)
    clearTimeout(timer)
    stop.abort()
    closing = tail.then(() => source.close?.())
    return closing
  }
  function cancel() {
    void close().catch((error) => failure(error.message))
  }
  signal.addEventListener('abort', cancel, { once: true })

  async function refresh() {
    const image = await source.capture()
    lifetime.throwIfAborted()
    const url = source.pageUrl?.()
    const changed = image && image.base64 !== last?.base64
    if (changed) last = image
    if (!last) throw new Error('No preview frame available')
    if (changed || url !== lastUrl) {
      lastUrl = url
      frame(last, url)
    }
    return last
  }
  const interval = target.kind === 'image' ? 500 : 160
  function schedule(ms: number) {
    if (lifetime.aborted) return
    timer = setTimeout(async () => {
      const start = performance.now()
      try {
        await enqueue(refresh)
        schedule(Math.max(10, interval - (performance.now() - start)))
      } catch (error) {
        if (!lifetime.aborted) {
          cancel()
          failure(error instanceof Error ? error.message : 'Capture failed')
        }
      }
    }, ms)
  }
  try {
    await enqueue(refresh)
    schedule(interval)
  } catch (error) {
    await close()
    throw error
  }

  function interact(action: Interaction): Promise<Inspection> {
    return enqueue(async () => {
      if (action.kind === 'snapshot' || action.kind === 'crop') return feedback(await refresh(), action)
      validate(action)
      if (!source.interact) throw new Error('This capture supports snapshots and region screenshots only')
      return source.interact(action)
    })
  }
  return { interact, close }
}
