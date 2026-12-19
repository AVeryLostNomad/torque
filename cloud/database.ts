import { createHash, createHmac, randomBytes } from 'node:crypto'
import { Client, type QueryResultRow } from 'pg'
import { Sealed, keyBytes } from '../engine/sealed.ts'

export type Env = {
  HYPERDRIVE: { connectionString: string }
  TORQUE_HUB_KEY: string
  NEON_AUTH_BASE_URL: string
  NEON_AUTH_JWKS_URL: string
  TIGRIS_ACCESS_KEY_ID?: string
  TIGRIS_SECRET_ACCESS_KEY?: string
}
export type Context = { waitUntil(promise: Promise<unknown>): void }
export class Fault extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message)
  }
}
export const random = () => randomBytes(32).toString('base64url')
export const digest = (s: string) => createHash('sha256').update(s).digest()

export class Database {
  private client: Client
  private key: Buffer
  readonly records: Sealed
  constructor(env: Env) {
    this.client = new Client({ connectionString: env.HYPERDRIVE.connectionString, connectionTimeoutMillis: 15_000 })
    this.key = keyBytes(env.TORQUE_HUB_KEY)
    this.records = new Sealed(this.key)
  }
  index(scope: string, id: string) {
    return createHmac('sha256', this.key)
      .update(JSON.stringify([scope, id]))
      .digest()
  }
  async use<T>(ctx: Context, fn: () => Promise<T>) {
    try {
      await this.client.connect()
      return await fn()
    } finally {
      ctx.waitUntil(this.client.end())
    }
  }
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    await this.client.query('BEGIN')
    try {
      const result = await fn()
      await this.client.query('COMMIT')
      return result
    } catch (err) {
      await this.client.query('ROLLBACK')
      throw err
    }
  }
  async rows<T extends QueryResultRow = QueryResultRow>(sql: string, ...params: unknown[]): Promise<T[]> {
    return (await this.client.query<T>(sql, params)).rows
  }
  async ready() {
    const hash = createHash('sha256').update(this.key).digest()
    const r = await this.rows(`SELECT 1 FROM torque.metadata WHERE name='key' AND value=$1`, hash)
    if (!r.length) throw new Fault('Hub storage is unavailable.', 503)
  }
  async limit(scope: string, key: string, limit: number) {
    const [row] = await this.rows(
      `INSERT INTO torque.throttle AS t VALUES ($1,1,now()+interval '1 minute')
      ON CONFLICT(bucket) DO UPDATE SET total=CASE WHEN t.expires<now() THEN 1 ELSE t.total+1 END,
      expires=CASE WHEN t.expires<now() THEN EXCLUDED.expires ELSE t.expires END RETURNING total`,
      this.index(scope, key)
    )
    if (row.total > limit) throw new Fault('Too many attempts. Wait a minute and try again.', 429)
  }
  async expire() {
    await this.rows(`WITH pairing AS (DELETE FROM torque.pairings WHERE expires<=now()),
      mail AS (DELETE FROM torque.mail WHERE expires<=now()), frames AS (DELETE FROM torque.frames WHERE expires<=now()),
      chunks AS (DELETE FROM torque.chunks WHERE expires<=now()), limits AS (DELETE FROM torque.throttle WHERE expires<=now())
      UPDATE torque.devices SET connected=false, session=NULL WHERE connected AND expires<=now()`)
  }
}
