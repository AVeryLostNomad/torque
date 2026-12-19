import { resolve } from 'node:path'
import { Store } from '../storage.ts'
import { keyBytes } from '../sealed.ts'
import { Ledger } from './ledger.ts'
import { directory, service } from './service.ts'

const { TORQUE_HUB_KEY, TORQUE_HUB_DB, TORQUE_HUB_HOST, TORQUE_HUB_PORT, TORQUE_GITHUB_USERS } = process.env
if (!TORQUE_HUB_KEY)
  throw Error(
    'Set TORQUE_HUB_KEY to a persistent secret (openssl rand -base64 32). Keep it separate from the database.'
  )
const store = new Store(resolve(TORQUE_HUB_DB || 'torque-hub.sqlite'), keyBytes(TORQUE_HUB_KEY))
const users = new Set(
  TORQUE_GITHUB_USERS?.split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
)
const api = service(new Ledger(store), directory, users)
const server = Bun.serve({
  hostname: TORQUE_HUB_HOST || '127.0.0.1',
  port: Number(TORQUE_HUB_PORT || 7412),
  maxRequestBodySize: 72 * 1024 * 1024,
  idleTimeout: 90,
  fetch: api.fetch,
  development: false,
})
console.info(`Torque hub listening on ${server.url}. Terminate TLS at your reverse proxy.`)
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, async () => {
    await server.stop(true)
    api.close()
    store.close()
    process.exit(0)
  })
