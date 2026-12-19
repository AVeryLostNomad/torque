import { z } from 'zod'
import { identifier, type Actor, type Asset, type Message } from '../engine/protocol.ts'
import type { Picture } from '../engine/types.ts'
import { Database, Fault } from './database.ts'
import { access } from './projects.ts'

export const asset = z.object({ transfer: z.uuid(), parts: z.int().min(1).max(128) })
const position = z.object({ project: identifier, transfer: z.uuid(), part: z.int().min(0).max(127) })
const upload = position.extend({
  data: z
    .string()
    .min(1)
    .max(1024 * 1024)
    .regex(/^[a-zA-Z0-9+/]+={0,2}$/),
})
const chunk = (id: string, n: number) => `chunk:${id}:${n}`
const invalid = () => new Fault('Incomplete or expired transfer. Resend from the source device.', 409)

export async function transfer(db: Database, actor: Actor, data: unknown, write: boolean) {
  const uid = actor.user.id
  const { project, transfer, part } = position.parse(data)
  await access(db, uid, project, write)
  if (write) {
    const input = upload.parse(data)
    const sealed = db.records.seal(project, chunk(transfer, part), input.data)
    const rows = await db.rows(
      `INSERT INTO torque.chunks(uid,sender,project,transfer,part,data) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT DO NOTHING RETURNING part`,
      uid,
      actor.deviceId,
      project,
      transfer,
      part,
      sealed
    )
    if (!rows.length) throw invalid()
    return { ok: true }
  }
  const [row] = await db.rows(
    `SELECT data FROM torque.chunks WHERE project=$1 AND transfer=$2 AND part=$3 AND (expires IS NULL OR expires>now())
    AND (owner LIKE 'message:%' OR (uid=$4 AND owner=$5))`,
    project,
    transfer,
    part,
    uid,
    `mail:${actor.deviceId}`
  )
  if (!row) throw invalid()
  return { data: db.records.open<string>(project, chunk(transfer, part), row.data) }
}

// Attaching the reference and publishing the message happen in one transaction.
export async function claim(db: Database, actor: Actor, project: string, owner: string, file: Asset) {
  const rows = await db.rows(
    `UPDATE torque.chunks SET owner=$1,expires=CASE WHEN $1 LIKE 'message:%' THEN NULL ELSE now()+interval '2 minutes' END
    WHERE project=$2 AND uid=$3 AND sender=$4 AND transfer=$5 AND part<$6 AND owner IS NULL AND expires>now() RETURNING part`,
    owner,
    project,
    actor.user.id,
    actor.deviceId,
    file.transfer,
    file.parts
  )
  if (rows.length !== file.parts) throw invalid()
}
export async function pictures(db: Database, actor: Actor, project: string, m: Message, images: (Asset | null)[]) {
  const owner = `message:${m.id}`
  const pictures = m.parts.flatMap((p) => (p.image ? [p.image] : []))
  if (images.length && images.length !== pictures.length) throw invalid()
  if (images.reduce((sum, file) => sum + (file?.parts || 0), 0) > 48)
    throw new Fault('Attachments exceed the turn limit.', 413)
  await db.rows(
    `UPDATE torque.chunks SET expires=now()+interval '5 minutes' WHERE project=$1 AND owner=$2 AND expires IS NULL`,
    project,
    owner
  )
  for (let i = 0; i < images.length; i++) {
    const image: Picture & { asset?: Asset } = pictures[i]
    const file = images[i]
    if (!file) continue
    if (image.base64 || file.parts > 14) throw invalid()
    await claim(db, actor, project, owner, file)
    image.asset = file
  }
}
