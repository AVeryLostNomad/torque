import { resolve } from 'node:path'
import type { Env } from '../cloud/database.ts'
import type compiled from '../cloud/worker.ts'

const path = resolve(import.meta.dir, '../dist/hub/worker.js')
const worker = (await import(path)).default as typeof compiled
function variable(key: string) {
  const value = process.env[key]
  if (!value) throw Error(`Missing ${key}. Run neon deploy and npm run migrate first.`)
  return value
}
const db = new URL(variable('DATABASE_URL'))
db.username = 'torque_hub'
db.password = variable('TORQUE_DATABASE_PASSWORD')
db.searchParams.set('sslmode', 'verify-full')
const env: Env = {
  HYPERDRIVE: { connectionString: db.href },
  TORQUE_HUB_KEY: variable('TORQUE_HUB_KEY'),
  NEON_AUTH_BASE_URL: variable('NEON_AUTH_BASE_URL'),
  NEON_AUTH_JWKS_URL: variable('NEON_AUTH_JWKS_URL'),
  TIGRIS_ACCESS_KEY_ID: process.env.TIGRIS_ACCESS_KEY_ID,
  TIGRIS_SECRET_ACCESS_KEY: process.env.TIGRIS_SECRET_ACCESS_KEY,
}
if (!env.TIGRIS_ACCESS_KEY_ID && process.env.AWS_ENDPOINT_URL_S3?.replace(/\/$/, '') === 'https://t3.storage.dev') {
  env.TIGRIS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID
  env.TIGRIS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY
}
const ctx = {
  waitUntil(promise: Promise<unknown>) {
    void promise.catch(() => console.error('Neon cleanup failed.'))
  },
}
const port = Number(process.env.PORT || 8787)
const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  development: false,
  idleTimeout: 90,
  maxRequestBodySize: 6_000_000,
  fetch(request) {
    const url = new URL(request.url)
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.port !== String(port))
      return new Response(null, { status: 403 })
    return worker.fetch(request, env, ctx)
  },
})
setInterval(() => ctx.waitUntil(worker.scheduled({}, env, ctx)), 300_000).unref()
console.log(`Torque hub listening at ${server.url.href} · Neon Postgres + Better Auth`)
