import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import * as github from '../github/index.ts'
import { deviceSchema, operation, repoId, type Actor, type Identity } from '../protocol.ts'
import type { Member, Repo } from '../types.ts'
import { Ledger } from './ledger.ts'

export interface Directory {
  identity(token: string): Promise<Identity>
  repos(token: string): Promise<Repo[]>
  collaborators(token: string, repo: string): Promise<Member[]>
  repository(token: string, repo: string): Promise<Repo>
  account(login: string): Promise<Identity>
}
export const directory: Directory = {
  ...github,
  async account(login) {
    const result = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Torque' },
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    })
    if (!result.ok) throw Error('Could not find that GitHub user. Check the login or API rate limit.')
    return z.object({ id: z.int().positive(), login: z.string() }).parse(await result.json())
  },
}

const join = z.object({ device: deviceSchema, token: z.string().min(1).max(4096) })
const sync = z.object({
  project: z.string().regex(/^gh-\d+$/),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  token: z.string().min(1).max(4096),
})
const ttl = 15 * 60_000

export function service(ledger: Ledger, accounts: Directory, allowed: Set<string>) {
  const sessions = new Map<string, { actor: Actor; expires: number }>()
  const cleanup = setInterval(() => {
    for (const [key, record] of sessions) if (record.expires < Date.now()) sessions.delete(key)
    ledger.expire()
  }, 15_000)
  cleanup.unref()
  const respond = (data: unknown, status = 200) =>
    Response.json(data, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } })
  return {
    close: () => clearInterval(cleanup),
    async fetch(req: Request) {
      const { pathname } = new URL(req.url)
      if (req.method === 'GET' && pathname === '/health') return respond({ service: 'torque', version: 1 })
      if (req.method !== 'POST' || req.headers.get('content-type') !== 'application/json' || req.headers.has('origin'))
        return respond({ error: 'Expected a native JSON client.' }, 400)
      try {
        if (pathname === '/v1/login') {
          if (Number(req.headers.get('content-length')) > 16384) return respond({ error: 'Login too large.' }, 413)
          const { token, device } = join.parse(await req.json())
          const user = await accounts.identity(token)
          if (allowed.size && !allowed.has(user.login.toLowerCase()))
            return respond({ error: 'Your account is not allowed on this hub.' }, 403)
          const repos = await accounts.repos(token)
          const actor = { user, deviceId: device.id }
          ledger.register(actor, device)
          ledger.enroll(user, repos)
          const session = randomBytes(32).toString('base64url')
          const expires = Date.now() + ttl
          for (const [key, v] of sessions)
            if (v.actor.deviceId === device.id && v.actor.user.id === user.id) sessions.delete(key)
          sessions.set(session, { actor, expires })
          return respond({ session, expires, user, ...ledger.execute(actor, { op: 'list' }) })
        }
        const auth = req.headers.get('authorization')?.match(/^Bearer (\S+)$/)?.[1] ?? ''
        const current = sessions.get(auth)
        if (!current || current.expires <= Date.now())
          return respond({ error: 'Session expired. Reconnect GitHub.' }, 401)
        const actor = current.actor
        if (pathname === '/v1/logout') {
          sessions.delete(auth)
          ledger.disconnect(actor)
          return respond({})
        }
        if (pathname === '/v1/sync') {
          const { repo, project, token } = sync.parse(await req.json())
          if (ledger.role(actor.user.id, project) !== 'owner' || (await accounts.identity(token)).id !== actor.user.id)
            throw Error('Only a project owner can sync collaborators.')
          const verified = await accounts.repository(token, repo)
          if (repoId(verified) !== project || verified.role !== 'owner')
            throw Error('GitHub administrator access required.')
          ledger.syncMembers(actor, project, await accounts.collaborators(token, repo))
          return respond(ledger.execute(actor, { op: 'members', project }))
        }
        if (pathname !== '/v1/call') return respond({ error: 'Not found.' }, 404)
        const request = operation.parse(await req.json())
        const invitee =
          request.op === 'grant' && ledger.role(actor.user.id, request.project) === 'owner'
            ? await accounts.account(request.login)
            : undefined
        return respond(ledger.execute(actor, request, invitee))
      } catch (err) {
        if (err instanceof z.ZodError || err instanceof SyntaxError)
          return respond({ error: 'Invalid request. Check field lengths and file size.' }, 400)
        return respond({ error: err instanceof Error ? err.message : 'Request failed.' }, 400)
      }
    },
  }
}
