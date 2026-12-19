import { mutate, type Mutation } from '../engine/hub/mutations.ts'
import type { Actor, Asset, Document, Edit, Reply } from '../engine/protocol.ts'
import { Database, Fault } from './database.ts'
import { devices } from './devices.ts'
import { access } from './projects.ts'
import { pictures } from './transfers.ts'

export async function changes(db: Database, project: string, after: number) {
  // Bound a page by bytes as well as rows, keeping the first item even when it
  // alone exceeds the budget. Keep a continuation flag independent of row count.
  const rows = await db.rows(
    `WITH page AS (
      SELECT name,rev,octet_length(data) AS size FROM torque.documents WHERE project=$1 AND rev>$2 ORDER BY rev LIMIT 101
    ), bounds AS (SELECT name,rev,coalesce(sum(size) OVER (ORDER BY rev ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS used FROM page)
    SELECT b.name,b.rev,CASE WHEN b.used<1600000 THEN d.data END AS data FROM bounds b
      JOIN torque.documents d ON d.project=$1 AND d.name=b.name WHERE b.used<1600000 ORDER BY b.rev LIMIT 101`,
    project,
    after
  )
  const result: Edit[] = []
  for (const { name, rev, data } of rows.slice(0, 100))
    result.push({ name, rev: Number(rev), value: db.records.open<Document>(project, name, data) })
  return {
    changes: result,
    more: rows.length > 100 || (!!rows.length && rows.reduce((n, r) => n + r.data.length, 0) >= 1_600_000),
  }
}

export async function target(db: Database, actor: Actor, id: string, requireOptIn = true) {
  const d = (await devices(db, actor.user)).find((d) => d.id === id && d.online)
  if (!d) throw new Fault('Device is offline. Choose an online device or reconnect it.', 409)
  if (requireOptIn && id !== actor.deviceId && !d.accepting)
    throw new Fault('Enable remote execution on that device first.', 403)
  return d.name
}

async function persist(db: Database, project: string, value: Document): Promise<Edit> {
  const name = `${value.kind}:${value.id}`
  const parent = value.kind === 'message' ? value.parent : null
  const file = value.kind === 'env' ? db.index(project, value.file) : null
  const [r] = await db.rows(
    `INSERT INTO torque.documents(project,name,parent,env_key,data) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(project,name) DO UPDATE SET rev=EXCLUDED.rev,data=EXCLUDED.data RETURNING rev`,
    project,
    name,
    parent,
    file,
    db.records.seal(project, name, value)
  )
  return { name, rev: Number(r.rev), value }
}
async function ancestor(db: Database, project: string, head: string, until: string) {
  if (!until || head === until) return
  const result = await db.rows(
    `WITH RECURSIVE path(id) AS (
      VALUES($2::text) UNION ALL SELECT d.parent FROM path p JOIN torque.documents d ON d.name='message:'||p.id AND d.project=$1
      WHERE p.id<>'' AND p.id<>$3
    ) SELECT 1 FROM path WHERE id=$3 LIMIT 1`,
    project,
    head,
    until
  )
  if (!result.length) throw new Fault('Choose a message in this conversation.')
}
export async function write(db: Database, actor: Actor, req: Mutation, assets: (Asset | null)[]): Promise<Reply> {
  return db.transaction(async () => {
    const { project } = req
    // All writes for this project take the same lock *before* assigning any
    // revisions. A reader can never advance its cursor past an uncommitted turn.
    await db.rows('SELECT id FROM torque.projects WHERE id=$1 FOR UPDATE', project)
    await access(db, actor.user.id, project, true)
    const names: string[] = []
    if ('thread' in req) names.push(`thread:${req.thread}`)
    if ('expected' in req && req.expected) names.push(`message:${req.expected}`)
    if (req.op === 'thread') {
      names.push(`thread:${req.id}`)
      if (req.origin) names.push(`thread:${req.origin}`)
      if (req.head) names.push(`message:${req.head}`)
    }
    if (req.op === 'output' || req.op === 'abort') names.push(`message:${req.id}`)
    const snapshot = new Map<string, Document>()
    if (names.length)
      for (const row of await db.rows(
        'SELECT name,data FROM torque.documents WHERE project=$1 AND name=ANY($2::text[])',
        project,
        names
      ))
        snapshot.set(row.name, db.records.open(project, row.name, row.data))
    let latest = ''
    if (req.op === 'env') {
      const [v] = await db.rows(
        `SELECT name FROM torque.documents WHERE project=$1 AND env_key=$2 ORDER BY rev DESC LIMIT 1`,
        project,
        db.index(project, req.file)
      )
      latest = v?.name.slice(4) ?? ''
    }
    const executor = req.op === 'begin' ? await target(db, actor, req.device) : ''
    let lineage: { head: string; until: string } | undefined
    let result: ReturnType<typeof mutate>
    try {
      result = mutate(actor, req, {
        get: <T extends Document>(name: string) => snapshot.get(name) as T | undefined,
        history: (head, until) => {
          lineage = { head, until }
        },
        executor: () => executor,
        envHead: () => latest,
      })
    } catch (err) {
      throw new Fault(err instanceof Error ? err.message : 'Invalid project operation.', 409)
    }
    if (lineage) await ancestor(db, project, lineage.head, lineage.until)
    const { documents, ...reply } = result
    const edits: Edit[] = []
    for (const d of documents) {
      if (d.kind === 'message' && ((req.op === 'begin' && d.role === 'user' && assets.length) || req.op === 'output'))
        await pictures(db, actor, project, d, assets)
      edits.push(await persist(db, project, d))
    }
    return { ...reply, changes: edits }
  })
}
