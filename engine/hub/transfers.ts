import { id, type Asset, type Reply, type Request, type Message } from '../protocol.ts'
import type { Picture } from '../types.ts'

const partLength = 1024 * 1024
const minimum = 128 * 1024
type Post = <T>(route: string, body: unknown) => Promise<T>
async function parallel(count: number, run: (part: number) => Promise<void>) {
  let next = 0
  async function worker() {
    while (next < count) await run(next++)
  }
  await Promise.all(Array.from({ length: Math.min(3, count) }, worker))
}
async function upload(post: Post, project: string, data: string): Promise<Asset> {
  const transfer = id(),
    parts = Math.ceil(data.length / partLength)
  if (parts > 128) throw Error('Transfer exceeds 96 MiB. Commit large changes before handoff.')
  await parallel(parts, async (part) => {
    await post('upload', { project, transfer, part, data: data.slice(part * partLength, (part + 1) * partLength) })
  })
  return { transfer, parts }
}
async function download(post: Post, project: string, file: Asset) {
  const data: string[] = []
  if (!Number.isInteger(file.parts) || file.parts < 1 || file.parts > 128) throw Error('Invalid transfer size.')
  await parallel(file.parts, async (part) => {
    data[part] = (await post<{ data: string }>('download', { project, transfer: file.transfer, part })).data
  })
  return data.join('')
}

// The cloud transport never materializes a Git bundle in a single Worker.
// Local calls and the self-hosted hub keep their native JSON wire format.
export async function cloudCall(post: Post, request: Request): Promise<Reply> {
  const project = 'project' in request ? request.project : ''
  let wire: unknown = request
  const loaded = new Map<string, Promise<string>>()
  if (request.op === 'mail') {
    const body = JSON.stringify(request.body)
    if (body && body.length > minimum)
      wire = { ...request, body: null, asset: await upload(post, project, Buffer.from(body).toString('base64')) }
  } else if (request.op === 'begin' || request.op === 'output') {
    const images = request.op === 'begin' ? request.images : request.parts.flatMap((p) => (p.image ? [p.image] : []))
    if (images.some((p) => p.base64.length > minimum)) {
      const assets: (Asset | null)[] = []
      for (const image of images) {
        if (image.base64.length <= minimum) {
          assets.push(null)
          continue
        }
        const file = await upload(post, project, image.base64)
        loaded.set(file.transfer, Promise.resolve(image.base64))
        assets.push(file)
      }
      let index = 0
      const strip = (image: Picture) => (assets[index++] ? { ...image, base64: '' } : image)
      wire =
        request.op === 'begin'
          ? { ...request, assets, images: request.images.map(strip) }
          : { ...request, assets, parts: request.parts.map((p) => (p.image ? { ...p, image: strip(p.image) } : p)) }
    }
  }
  const reply = await post<Reply>('call', wire)
  async function hydrate(m: Message) {
    for (const part of m.parts) {
      const image = part.image as (Picture & { asset?: Asset }) | undefined
      if (!image?.asset) continue
      const file = image.asset
      if (!loaded.has(file.transfer)) loaded.set(file.transfer, download(post, project, file))
      image.base64 = await loaded.get(file.transfer)!
      delete image.asset
    }
  }
  for (const entry of reply.update?.mail || [])
    if (entry.asset) {
      const raw = await download(post, entry.project, entry.asset)
      entry.body = JSON.parse(Buffer.from(raw, 'base64').toString())
      delete entry.asset
    }
  for (const e of reply.changes ?? reply.update?.changes ?? []) if (e.value.kind === 'message') await hydrate(e.value)
  if (reply.message) await hydrate(reply.message)
  return reply
}
