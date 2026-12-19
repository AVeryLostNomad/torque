import { z } from 'zod'
import {
  requiresExecution,
  type Actor,
  type Envelope,
  type Frame,
  type Reply,
  type Request,
} from '../engine/protocol.ts'
import { Database, Fault } from './database.ts'
import { devices } from './devices.ts'
import { changes, target, write } from './history.ts'
import { access, catalog, grant, layout, members, visible } from './projects.ts'
import { asset, claim } from './transfers.ts'

const uploads = z.object({ assets: z.array(asset.nullable()).max(128).default([]) })
const attachment = z.object({ asset: asset.optional() })
const mailScope = (actor: Actor, recipient: string) => `mail:${actor.user.id}:${recipient}`

async function send(db: Database, actor: Actor, req: Extract<Request, { op: 'mail' }>, data: unknown) {
  const file = attachment.parse(data).asset
  const { project, to, id, kind, body } = req
  return db.transaction(async () => {
    const uid = actor.user.id
    await db.rows(`SELECT device FROM torque.devices WHERE github_id=$1 AND device=$2 FOR UPDATE`, uid, to)
    await target(db, actor, to, requiresExecution(kind))
    const [full] = await db.rows(
      `SELECT count(*)>=64 AS full FROM torque.mail WHERE uid=$1 AND recipient=$2 AND expires>now()`,
      uid,
      to
    )
    if (full.full) throw new Fault('Device inbox is full.', 409)
    if (file) await claim(db, actor, project, `mail:${to}`, file)
    const payload: Envelope = { from: actor.deviceId, project, id, kind, body, asset: file }
    await db.rows(
      `INSERT INTO torque.mail(uid,recipient,id,sender,project,data) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      uid,
      to,
      id,
      actor.deviceId,
      project,
      db.records.seal(mailScope(actor, to), id, payload)
    )
    return {}
  })
}
async function mail(db: Database, actor: Actor, ack: string[]) {
  const uid = actor.user.id
  const rows = await db.rows(
    `WITH ack AS (DELETE FROM torque.mail WHERE uid=$1 AND recipient=$2 AND id=ANY($3::text[])),
    queue AS (SELECT id,m.data,row_number() OVER w AS pos,sum(octet_length(m.data)) OVER w AS size
      FROM torque.mail m JOIN torque.access USING(uid,project)
      WHERE uid=$1 AND recipient=$2 AND NOT(id=ANY($3::text[])) AND expires>now() AND ${visible}
      WINDOW w AS (ORDER BY expires,id)) SELECT id,data FROM queue WHERE pos=1 OR size<=1000000 ORDER BY pos`,
    uid,
    actor.deviceId,
    ack
  )
  return rows.map((r) => db.records.open<Envelope>(mailScope(actor, actor.deviceId), r.id, r.data))
}
async function currentFrame(db: Database, project: string, thread: string, seq: number) {
  if (!thread || !project) return
  const [record] = await db.rows(
    `SELECT seq,CASE WHEN seq<>$3 THEN data END AS data FROM torque.frames WHERE project=$1 AND thread=$2 AND expires>now()`,
    project,
    thread,
    seq
  )
  if (!record) return seq ? null : undefined
  if (!record.data) return
  return { ...db.records.open<Frame>(`preview:${project}`, thread, record.data), seq: Number(record.seq) }
}
async function frame(db: Database, actor: Actor, req: Extract<Request, { op: 'frame' }>) {
  const { image, thread, project, label } = req
  const uid = actor.user.id
  if (!image)
    await db.rows(
      'DELETE FROM torque.frames WHERE project=$1 AND thread=$2 AND uid=$3 AND sender=$4',
      project,
      thread,
      uid,
      actor.deviceId
    )
  else {
    const data = db.records.seal(`preview:${project}`, thread, { thread, device: actor.deviceId, label, image })
    const result = await db.rows(
      `INSERT INTO torque.frames(project,thread,uid,sender,data)
      SELECT $1,$2,$3,$4,$5 WHERE EXISTS(SELECT 1 FROM torque.documents WHERE project=$1 AND name='thread:'||$2)
      ON CONFLICT(project,thread) DO UPDATE SET uid=EXCLUDED.uid,sender=EXCLUDED.sender,data=EXCLUDED.data,seq=EXCLUDED.seq,expires=EXCLUDED.expires RETURNING seq`,
      project,
      thread,
      uid,
      actor.deviceId,
      data
    )
    if (!result.length) throw new Fault('Conversation not found.', 404)
  }
  return {}
}
export async function call(db: Database, actor: Actor, req: Request, data: unknown): Promise<Reply> {
  const uid = actor.user.id
  if (req.op === 'list') return { catalog: await catalog(db, uid) }
  const { project } = req
  if (req.op === 'pulse') {
    if (project) await access(db, uid, project)
    const result = project ? await changes(db, project, req.after) : { changes: [], more: false }
    return {
      update: {
        ...result,
        devices: await devices(db, actor.user),
        mail: await mail(db, actor, req.ack),
        frame: await currentFrame(db, project, req.watch, req.frame),
        catalog: req.catalog ? await catalog(db, uid) : undefined,
      },
    }
  }
  if (req.op === 'grant') return grant(db, actor, req)
  if (req.op === 'pull' || req.op === 'members' || req.op === 'layout') {
    await access(db, uid, project)
    if (req.op === 'pull') return changes(db, project, req.after)
    if (req.op === 'members') return { members: await members(db, project) }
    return layout(db, uid, req)
  }
  if (req.op === 'mail' || req.op === 'frame') {
    await access(db, uid, project, true)
    return req.op === 'mail' ? send(db, actor, req, data) : frame(db, actor, req)
  }
  return write(db, actor, req, uploads.parse(data).assets)
}
