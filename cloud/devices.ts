import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { deviceSchema, identifier, type Actor, type Hardware, type Identity } from '../engine/protocol.ts'
import { Database, digest, Fault, random } from './database.ts'
import { catalog, enroll } from './projects.ts'
import { github } from './github.ts'
import type { PortalAccount } from './auth.ts'

const token = z.string().min(1).max(4096)
const secret = z.string().regex(/^[a-zA-Z0-9_-]{43}$/)
const join = z.object({ token, device: deviceSchema })
const code = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{4}-?[A-Z0-9]{4}$/)
    .transform((s) => s.replace('-', '')),
})
const ttl = 15 * 60_000
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const scope = (uid: number) => `devices:${uid}`
export const live = `(connected AND expires>now() AND last_seen>now()-interval '15 seconds')`

export async function pair(db: Database, path: string, data: unknown, ip: string) {
  if (path === '/v1/pair/status') {
    const input = z.object({ secret }).parse(data)
    const [row] = await db.rows(
      `SELECT approved_by IS NOT NULL AS approved FROM torque.pairings WHERE secret=$1 AND expires>now()`,
      digest(input.secret)
    )
    if (!row) throw new Fault('Pairing expired. Start pairing again on this device.', 410)
    return { approved: row.approved }
  }
  await db.limit('pair', ip, 15)
  const { device, token } = join.parse(data)
  const user = await github.identity(token)
  const digits = Array.from(randomBytes(8), (b) => alphabet[b & 31]).join('')
  const key = random()
  const [row] = await db.rows(
    `INSERT INTO torque.pairings(secret,code,device,github_id,login,hardware)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING expires`,
    digest(key),
    db.index('pair', digits),
    device.id,
    user.id,
    user.login,
    db.records.seal(scope(user.id), device.id, device)
  )
  return { secret: key, code: digits.slice(0, 4) + '-' + digits.slice(4), expires: row.expires.getTime() }
}

export async function devices(db: Database, user: Identity) {
  const rows = await db.rows(
    `SELECT device,hardware,${live} AS online,last_seen FROM torque.devices WHERE github_id=$1 ORDER BY device`,
    user.id
  )
  return rows.map((r) => ({
    ...db.records.open<Hardware>(scope(user.id), r.device, r.hardware),
    login: user.login,
    online: r.online as boolean,
    lastSeen: r.last_seen.getTime() as number,
  }))
}

export async function portal(db: Database, path: string, { authId: account, githubId }: PortalAccount, data: unknown) {
  if (path === '/api/account') {
    const [a] = await db.rows(
      'SELECT github_id,login FROM torque.accounts WHERE auth_id=$1 AND github_id=$2',
      account,
      githubId
    )
    if (!a) return { devices: [] }
    const user = { login: a.login, id: Number(a.github_id) }
    return { github: user, devices: await devices(db, user) }
  }
  await db.limit('account', account, 30)
  if (path === '/api/revoke') {
    const { device } = z.object({ device: identifier }).parse(data)
    await db.rows(
      `WITH a AS (SELECT github_id AS uid FROM torque.accounts WHERE auth_id=$1 AND github_id=$3),
      pending AS (DELETE FROM torque.pairings USING a WHERE github_id=a.uid AND device=$2),
      sent AS (DELETE FROM torque.mail USING a WHERE mail.uid=a.uid AND sender=$2)
      DELETE FROM torque.devices USING a WHERE github_id=a.uid AND device=$2`,
      account,
      device,
      githubId
    )
    return { ok: true }
  }
  const input = code.parse(data)
  return db.transaction(async () => {
    const [p] = await db.rows(
      `SELECT * FROM torque.pairings WHERE code=$1 AND expires>now() AND approved_by IS NULL FOR UPDATE`,
      db.index('pair', input.code)
    )
    if (!p) throw new Fault('Invalid or expired pairing code. Check the code on your desktop.', 404)
    if (Number(p.github_id) !== githubId)
      throw new Fault('Sign in with the same GitHub account as your desktop to pair this device.', 403)
    const conflict = new Fault('This GitHub account or Torque account is already linked to a different sign-in.', 409)
    const links = await db.rows(
      'SELECT auth_id,github_id FROM torque.accounts WHERE auth_id=$1 OR github_id=$2',
      account,
      p.github_id
    )
    if (links.some((l) => l.auth_id !== account || l.github_id !== p.github_id)) throw conflict
    const device = db.records.open<Hardware>(scope(Number(p.github_id)), p.device, p.hardware)
    if (path === '/api/pair/inspect') return { login: p.login, device }
    // Binding is completed on the desktop, not here. A lost/abandoned code
    // cannot revoke an existing computer or permanently claim an account.
    await db.rows('UPDATE torque.pairings SET approved_by=$1 WHERE secret=$2', account, p.secret)
    return { ok: true }
  })
}

export async function login(db: Database, data: unknown, ip: string) {
  const input = join.extend({ key: secret }).parse(data)
  await db.limit('login', ip, 60)
  const { device, token } = input
  const key = digest(input.key)
  const denied = new Fault('Device access revoked or expired. Pair again at trytorque.dev.', 403)
  const [proof] = await db.rows(
    `SELECT github_id FROM torque.devices WHERE secret=$1 AND device=$2 UNION ALL
    SELECT github_id FROM torque.pairings WHERE secret=$1 AND device=$2 AND approved_by IS NOT NULL AND expires>now()`,
    key,
    device.id
  )
  if (!proof) throw denied
  const user = await github.identity(token)
  if (user.id !== Number(proof.github_id)) throw denied
  const repos = await github.repos(token)
  const session = random()
  const expires = new Date(Date.now() + ttl)
  return db.transaction(async () => {
    const [approval] = await db.rows(
      `DELETE FROM torque.pairings WHERE secret=$1 AND device=$2 AND github_id=$3
      AND approved_by IS NOT NULL AND expires>now() RETURNING approved_by`,
      key,
      device.id,
      user.id
    )
    if (approval) {
      await db.rows(
        `INSERT INTO torque.accounts(github_id,auth_id,login) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
        user.id,
        approval.approved_by,
        user.login
      )
      const links = await db.rows(
        'SELECT 1 FROM torque.accounts WHERE github_id=$1 AND auth_id=$2 FOR UPDATE',
        user.id,
        approval.approved_by
      )
      if (!links.length) throw new Fault('Account already linked to another sign-in.', 409)
      await db.rows(
        `INSERT INTO torque.devices(github_id,device,secret,hardware) VALUES($1,$2,$3,$4)
        ON CONFLICT(github_id,device) DO UPDATE SET secret=EXCLUDED.secret`,
        user.id,
        device.id,
        key,
        db.records.seal(scope(user.id), device.id, device)
      )
    }
    const added = await db.rows(
      `UPDATE torque.devices SET session=$1,expires=$2,connected=true,last_seen=now(),hardware=$3
      WHERE github_id=$4 AND device=$5 AND secret=$6 RETURNING device`,
      digest(session),
      expires,
      db.records.seal(scope(user.id), device.id, device),
      user.id,
      device.id,
      key
    )
    if (!added.length) throw denied
    await db.rows('UPDATE torque.accounts SET login=$2 WHERE github_id=$1 AND login<>$2', user.id, user.login)
    await enroll(db, user, repos)
    return { session, expires: expires.getTime(), user, catalog: await catalog(db, user.id) }
  })
}

export function sessionKey(req: Request) {
  const value = req.headers.get('Authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1]
  if (!value) throw expired()
  return digest(value)
}
export const expired = () => new Fault('Session expired. Reconnect GitHub.', 401)
export async function authenticated(db: Database, key: Buffer, touch?: Hardware): Promise<Actor> {
  const [row] = await db.rows(
    `SELECT github_id,login,device,hardware,last_seen<now()-interval '5 seconds' AS stale
    FROM torque.devices JOIN torque.accounts USING(github_id) WHERE session=$1 AND expires>now() AND connected`,
    key
  )
  if (!row) throw expired()
  const user = { id: Number(row.github_id), login: row.login }
  if (touch) {
    if (touch.id !== row.device) throw new Fault('Device mismatch.', 403)
    const before = db.records.open<Hardware>(scope(user.id), row.device, row.hardware)
    const changed = JSON.stringify(before) !== JSON.stringify(touch)
    if (row.stale || changed) {
      const result = await db.rows(
        `UPDATE torque.devices SET last_seen=now(), hardware=coalesce($2,hardware) WHERE session=$1 RETURNING device`,
        key,
        changed ? db.records.seal(scope(user.id), touch.id, touch) : null
      )
      if (!result.length) throw expired()
    }
  }
  return { user, deviceId: row.device }
}
export async function logout(db: Database, key: Buffer) {
  await db.rows(
    `WITH left_device AS (UPDATE torque.devices SET session=NULL,expires=NULL,connected=false WHERE session=$1 RETURNING github_id AS uid,device),
    mail AS (DELETE FROM torque.mail m USING left_device d WHERE m.uid=d.uid AND (m.sender=d.device OR m.recipient=d.device))
    DELETE FROM torque.frames f USING left_device d WHERE f.uid=d.uid AND f.sender=d.device`,
    key
  )
  return {}
}
