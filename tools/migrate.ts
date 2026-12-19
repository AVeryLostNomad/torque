import { appendFileSync, chmodSync, readFileSync, readdirSync } from 'node:fs'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { Client } from 'pg'
import { keyBytes } from '../engine/sealed.ts'

// Only this process uses the migration owner. Hyperdrive uses a non-owner role
// with rights on the Torque schema but none on managed Better Auth's tables.
const url = new URL(process.env.DATABASE_URL_UNPOOLED!)
url.searchParams.set('sslmode', 'verify-full')
const client = new Client({ connectionString: url.href })
const dir = join(import.meta.dir, '..', 'cloud', 'migrations')
const output = process.env.TORQUE_ENV_FILE || '.env.local'
const generated: string[] = []
function secret(name: string, encoding: 'hex' | 'base64') {
  if (process.env[name]) return process.env[name]!
  const value = randomBytes(32).toString(encoding)
  generated.push(`${name}=${value}`)
  return value
}
await client.connect()
try {
  await client.query('BEGIN')
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('torque:bootstrap'))`)
  const role = (await client.query("SELECT 1 FROM pg_roles WHERE rolname='torque_hub'")).rowCount
  if (!role) {
    const password = secret('TORQUE_DATABASE_PASSWORD', 'hex')
    if (!/^[a-f0-9]{64}$/.test(password)) throw Error('Expected a random 32-byte hexadecimal database password.')
    await client.query(`CREATE ROLE torque_hub LOGIN PASSWORD '${password}'`)
  }
  await client.query('CREATE SCHEMA IF NOT EXISTS torque')
  await client.query(
    `CREATE TABLE IF NOT EXISTS torque.migrations (name text PRIMARY KEY, applied timestamptz DEFAULT now())`
  )
  const applied = new Set((await client.query('SELECT name FROM torque.migrations')).rows.map((r) => r.name))
  for (const name of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    if (applied.has(name)) continue
    await client.query(readFileSync(join(dir, name), 'utf8'))
    await client.query('INSERT INTO torque.migrations (name) VALUES ($1)', [name])
    console.log(`Applied ${name}`)
  }
  const previous = (await client.query("SELECT value FROM torque.metadata WHERE name='key'")).rows[0]
  if (previous && !process.env.TORQUE_HUB_KEY) throw Error('Restore TORQUE_HUB_KEY before using this database.')
  const key = keyBytes(secret('TORQUE_HUB_KEY', 'base64'))
  const fingerprint = createHash('sha256').update(key).digest()
  if (previous && !timingSafeEqual(previous.value, fingerprint))
    throw Error('Incorrect TORQUE_HUB_KEY for this database.')
  if (!previous) await client.query("INSERT INTO torque.metadata VALUES('key',$1)", [fingerprint])
  await client.query('REVOKE ALL ON torque.migrations, torque.metadata FROM torque_hub')
  await client.query('GRANT SELECT ON torque.metadata TO torque_hub')
  if (generated.length) {
    appendFileSync(output, `\n${generated.join('\n')}\n`, { mode: 0o600 })
    chmodSync(output, 0o600)
  }
  await client.query('COMMIT')
  console.log('Torque schema ready · restricted runtime role · encryption key confirmed')
} catch (error) {
  await client.query('ROLLBACK')
  console.error(error instanceof Error && 'code' in error ? `Neon migration failed: ${error.code}` : String(error))
  process.exitCode = 1
} finally {
  await client.end()
}
