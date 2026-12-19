import { AwsClient } from 'aws4fetch'
import { type Env, Fault } from './database.ts'
import release from './release.json'

const root = `https://${release.bucket}.t3.storage.dev/releases/`
const downloads = new Set([...release.files, 'SHA256SUMS'])

export async function download(file: string, method: string, env: Env) {
  if (!downloads.has(file)) throw new Fault('Not found.', 404)
  if (method !== 'GET' && method !== 'HEAD') return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })

  const { TIGRIS_ACCESS_KEY_ID: accessKeyId, TIGRIS_SECRET_ACCESS_KEY: secretAccessKey } = env
  if (!accessKeyId || !secretAccessKey) throw new Fault('Download service is not configured.', 503)
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto', retries: 0 })
  const current = await client.fetch(root + 'latest', { redirect: 'error', signal: AbortSignal.timeout(5000) })
  if (!current.ok) throw new Fault('Could not load the current release.', 503)
  const tag = await current.text()
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Fault('Invalid release version.', 503)

  // Sign only the method and release key, never browser-supplied query parameters or headers.
  const signed = await client.sign(`${root}${tag}/${file}?X-Amz-Expires=900`, { method, aws: { signQuery: true } })
  return new Response(null, { status: 307, headers: { Location: signed.url, 'Cache-Control': 'private, no-store' } })
}
