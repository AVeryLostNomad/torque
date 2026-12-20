import { type Actor, type Identity, type Project, repoId, type Request } from '../engine/protocol.ts'
import type { Member, Repo, Role } from '../engine/types.ts'
import { arrange, type Layout } from '../engine/look.ts'
import { Database, Fault } from './database.ts'
import { github } from './github.ts'

const effective = `coalesce(manual,github)`
export const visible = `${effective} IN ('owner','viewer','editor')`
export const readonly = () => new Fault('This project is read-only. Ask an owner for editor access.', 403)
const ownerOnly = () => new Fault('Only an owner can change another member’s access.', 403)

export async function access(db: Database, uid: number, project: string, write = false) {
  const [record] = await db.rows<{ role: Role }>(
    `SELECT ${effective} AS role FROM torque.access WHERE uid=$1 AND project=$2 AND ${visible}`,
    uid,
    project
  )
  if (!record) throw new Fault('No access to this project. Refresh GitHub or ask the owner for an invite.', 403)
  if (write && record.role === 'viewer') throw readonly()
  return record.role
}

export async function enroll(db: Database, user: Identity, repos: Repo[]) {
  // Always enumerate using /user/repos; reading a public repo is not membership.
  // Replace only GitHub-derived grants. A manual block survives subsequent logins.
  await db.rows(
    `INSERT INTO torque.identities AS i VALUES($1,$2) ON CONFLICT(uid) DO UPDATE SET login=EXCLUDED.login WHERE i.login<>EXCLUDED.login`,
    user.id,
    user.login
  )
  const ordered = [...new Map(repos.map((r) => [repoId(r), r]))].sort(([a], [b]) => a.localeCompare(b))
  const ids = ordered.map(([id]) => id)
  await db.rows(
    `UPDATE torque.access SET github=NULL WHERE uid=$1 AND github IS NOT NULL AND NOT (project=ANY($2::text[]))`,
    user.id,
    ids
  )
  // Compare a digest instead of rewriting every encrypted description whenever
  // any collaborator refreshes. Sort writes by immutable repo ID to avoid deadlocks.
  if (!ids.length) return
  const data = ordered.map(([, repo]) => ({ ...repo, role: undefined }))
  const hashes = data.map((repo) => db.index('repo', JSON.stringify(repo)).toString('hex'))
  const stale = await db.rows(
    `SELECT item.id FROM unnest($1::text[],$2::text[]) AS item(id,stamp)
    LEFT JOIN torque.projects p ON p.id=item.id WHERE p.stamp IS DISTINCT FROM item.stamp`,
    ids,
    hashes
  )
  const changes = new Set(stale.map((r) => r.id))
  const inputs = []
  for (let i = 0; i < ids.length; i++)
    if (changes.has(ids[i]))
      inputs.push({
        id: ids[i],
        stamp: hashes[i],
        record: db.records.seal('projects', ids[i], data[i]).toString('base64'),
      })
  if (inputs.length)
    await db.rows(
      `INSERT INTO torque.projects AS p(id,data,stamp)
    SELECT id,decode(record,'base64'),stamp FROM jsonb_to_recordset($1::jsonb) AS r(id text,record text,stamp text) ORDER BY id
    ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data,stamp=EXCLUDED.stamp WHERE p.stamp IS DISTINCT FROM EXCLUDED.stamp`,
      JSON.stringify(inputs)
    )
  await db.rows(
    `INSERT INTO torque.access AS a(uid,project,github) SELECT $1,id,role FROM unnest($2::text[],$3::text[]) AS r(id,role) ORDER BY id
    ON CONFLICT(uid,project) DO UPDATE SET github=EXCLUDED.github WHERE a.github IS DISTINCT FROM EXCLUDED.github`,
    user.id,
    ids,
    ordered.map(([, repo]) => repo.role)
  )
}

export async function catalog(db: Database, uid: number): Promise<Project[]> {
  const entries = await db.rows(
    `SELECT p.id,p.data,a.layout,${effective} AS role FROM torque.projects p JOIN torque.access a ON a.project=p.id
    WHERE a.uid=$1 AND ${visible} ORDER BY p.id`,
    uid
  )
  return entries
    .map(({ id, data, layout, role }) => {
      const repo = db.records.open<Repo>('projects', id, data)
      repo.role = role
      return { id, name: repo.fullName, role, repo, ...(layout && db.records.open(`layout:${uid}`, id, layout)) }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

export async function members(db: Database, project: string): Promise<Member[]> {
  const rows = await db.rows(
    `SELECT uid,login,${effective} AS role FROM torque.access JOIN torque.identities USING(uid)
    WHERE project=$1 AND ${visible} ORDER BY login`,
    project
  )
  return rows.map((r) => ({ id: Number(r.uid), login: r.login, role: r.role }))
}
export async function layout(db: Database, uid: number, req: Extract<Request, { op: 'layout' }>) {
  const scope = `layout:${uid}`
  // Moving or hiding a project keeps the tile its user chose: read the record under a lock.
  await db.transaction(async () => {
    const [row] = await db.rows<{ layout: Uint8Array | null }>(
      `SELECT layout FROM torque.access WHERE uid=$1 AND project=$2 AND ${visible} FOR UPDATE`,
      uid,
      req.project
    )
    if (!row) return
    const kept = row.layout ? db.records.open<Layout>(scope, req.project, row.layout) : undefined
    await db.rows(
      `UPDATE torque.access SET layout=$1 WHERE uid=$2 AND project=$3`,
      db.records.seal(scope, req.project, arrange(kept, req)),
      uid,
      req.project
    )
  })
  return { catalog: await catalog(db, uid) }
}

async function owner(db: Database, uid: number, project: string) {
  if ((await access(db, uid, project)) !== 'owner') throw ownerOnly()
}
async function update(db: Database, uid: number, project: string, write: () => Promise<void>) {
  return db.transaction(async () => {
    await db.rows('SELECT id FROM torque.projects WHERE id=$1 FOR UPDATE', project)
    await owner(db, uid, project)
    await write()
    return { members: await members(db, project) }
  })
}
export async function grant(db: Database, actor: Actor, req: Extract<Request, { op: 'grant' }>) {
  const uid = actor.user.id
  await owner(db, uid, req.project)
  const user = await github.account(req.login)
  if (user.id === uid || user.login.toLowerCase() !== req.login.toLowerCase()) throw ownerOnly()
  return update(db, uid, req.project, async () => {
    await db.rows(
      `INSERT INTO torque.identities VALUES($1,$2) ON CONFLICT(uid) DO UPDATE SET login=EXCLUDED.login`,
      user.id,
      user.login
    )
    const assigned = await db.rows(
      `INSERT INTO torque.access AS a(uid,project,manual) VALUES($1,$2,$3)
      ON CONFLICT(uid,project) DO UPDATE SET manual=EXCLUDED.manual WHERE a.github IS DISTINCT FROM 'owner' OR EXCLUDED.manual IS NULL RETURNING uid`,
      user.id,
      req.project,
      req.role === 'github' ? null : req.role
    )
    if (!assigned.length) throw new Fault('GitHub repository administrators retain access.', 403)
  })
}
export async function sync(db: Database, actor: Actor, project: string, repo: string, token: string) {
  const uid = actor.user.id
  await owner(db, uid, project)
  if ((await github.identity(token)).id !== uid) throw ownerOnly()
  const verified = await github.repository(token, repo)
  if (repoId(verified) !== project || verified.role !== 'owner')
    throw new Fault('GitHub administrator access required.', 403)
  const people = (await github.collaborators(token, repo)).filter((m) => m.id && m.id !== uid)
  return update(db, uid, project, async () => {
    const ids = people.map((p) => p.id)
    await db.rows(
      `UPDATE torque.access SET github=NULL WHERE project=$1 AND uid<>$2 AND github IS NOT NULL AND NOT (uid=ANY($3::bigint[]))`,
      project,
      uid,
      ids
    )
    if (!ids.length) return
    await db.rows(
      `INSERT INTO torque.identities AS i SELECT * FROM unnest($1::bigint[],$2::text[]) ORDER BY 1
      ON CONFLICT(uid) DO UPDATE SET login=EXCLUDED.login WHERE i.login<>EXCLUDED.login`,
      ids,
      people.map((p) => p.login)
    )
    await db.rows(
      `INSERT INTO torque.access AS a(uid,project,github) SELECT id,$1,role FROM unnest($2::bigint[],$3::text[]) AS m(id,role) ORDER BY id
      ON CONFLICT(uid,project) DO UPDATE SET github=EXCLUDED.github WHERE a.github IS DISTINCT FROM EXCLUDED.github`,
      project,
      ids,
      people.map((p) => p.role)
    )
  })
}
