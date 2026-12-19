import { z } from 'zod'
import { operation } from '../engine/protocol.ts'
import { githubCallback, portalAccount, proxy, sameSite } from './auth.ts'
import { type Context, Database, type Env, Fault } from './database.ts'
import { authenticated, login, logout, pair, portal, sessionKey } from './devices.ts'
import { download } from './downloads.ts'
import { sync } from './projects.ts'
import { call } from './relay.ts'
import { transfer } from './transfers.ts'

declare const TORQUE_ASSETS: Record<string, { content: string; type: string }>
const webRoutes: Record<string, string> = {
  '/api/account': 'GET',
  '/api/pair/inspect': 'POST',
  '/api/pair/approve': 'POST',
  '/api/revoke': 'POST',
}
const native = [
  '/v1/pair',
  '/v1/pair/status',
  '/v1/login',
  '/v1/logout',
  '/v1/sync',
  '/v1/call',
  '/v1/upload',
  '/v1/download',
]
const synchronization = z.object({
  project: z.string().regex(/^gh-\d+$/),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  token: z.string().min(1).max(4096),
})
const missing = () => new Fault('Not found.', 404)
const invalid = () => new Fault('Expected a valid JSON request. Check field lengths and file size.')

async function body(request: Request, limit: number) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '') || !request.body) throw invalid()
  const large = () => new Fault('Request too large. Split the input into smaller parts.', 413)
  if (Number(request.headers.get('Content-Length')) > limit) throw large()
  let size = 0,
    text = ''
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      void reader.cancel()
      throw large()
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}
async function input(request: Request, limit: number): Promise<unknown> {
  const text = await body(request, limit)
  try {
    return JSON.parse(text)
  } catch {
    throw invalid()
  }
}

async function route(req: Request, env: Env, ctx: Context) {
  const { pathname: path, searchParams } = new URL(req.url)
  const get = req.method === 'GET' || req.method === 'HEAD'
  if (req.method === 'GET' && (path === '/' || path === '/pair') && searchParams.has('neon_auth_session_verifier'))
    return githubCallback(req, env, new Database(env).records)
  if (get && Object.hasOwn(TORQUE_ASSETS, path)) {
    const { content, type } = TORQUE_ASSETS[path]
    return new Response(req.method === 'HEAD' ? null : content, {
      headers: { 'Content-Type': type, 'Cache-Control': 'no-cache, no-transform' },
    })
  }
  if (path.startsWith('/download/')) return download(path.slice('/download/'.length), req.method, env)
  const db = new Database(env)
  if (get && path === '/health') {
    await db.use(ctx, () => db.ready())
    return Response.json({ service: 'torque', version: 2, database: 'ready' })
  }
  const ip = req.headers.get('CF-Connecting-IP') || 'local'
  if (path.startsWith('/auth/')) {
    sameSite(req)
    if (req.method === 'POST') await db.use(ctx, () => db.limit('sign-in', ip, 45))
    const payload = path === '/auth/sign-in/social' && req.method === 'POST' ? await input(req, 2048) : undefined
    return proxy(req, env, path.slice(5), payload)
  }
  if (webRoutes[path] === req.method) {
    const account = await portalAccount(req, env, db.records)
    const data = get ? undefined : await input(req, 4096)
    return Response.json(await db.use(ctx, () => portal(db, path, account, data)))
  }
  if (!native.includes(path)) throw missing()
  if (req.method !== 'POST' || req.headers.has('origin')) throw new Fault('Expected a native JSON client.', 403)
  const joining = path === '/v1/pair' || path === '/v1/pair/status' || path === '/v1/login'
  const key = joining ? undefined : sessionKey(req)
  const data = await input(req, path === '/v1/call' ? 6_000_000 : path === '/v1/upload' ? 1_200_000 : 16_384)
  const result = await db.use(ctx, async () => {
    if (path === '/v1/login') return login(db, data, ip)
    if (!key) return pair(db, path, data, ip)
    if (path === '/v1/logout') return logout(db, key)
    const action = path === '/v1/call' ? operation.parse(data) : undefined
    const actor = await authenticated(db, key, action?.op === 'pulse' ? action.device : undefined)
    if (action) return call(db, actor, action, data)
    if (path === '/v1/upload' || path === '/v1/download') return transfer(db, actor, data, path === '/v1/upload')
    if (path === '/v1/sync') {
      const { project, repo, token } = synchronization.parse(data)
      return sync(db, actor, project, repo, token)
    }
    throw missing()
  })
  return Response.json(result)
}

function failure(e: unknown) {
  const err =
    e instanceof Fault
      ? e
      : e instanceof z.ZodError
        ? invalid()
        : new Fault('Hub unavailable. Please try again shortly.', 503)
  if (err.status === 503)
    console.error(
      'Hub failure:',
      e instanceof Error ? e.name : 'unknown',
      e instanceof Error && 'code' in e && typeof e.code === 'string' && /^\w{1,40}$/.test(e.code) ? e.code : 'service'
    )
  return Response.json({ error: err.message }, { status: err.status })
}
export default {
  async fetch(request: Request, env: Env, ctx: Context) {
    const res = await route(request, env, ctx).catch(failure)
    if (!res.headers.has('Cache-Control')) res.headers.set('Cache-Control', 'private, no-store')
    res.headers.set('X-Content-Type-Options', 'nosniff')
    res.headers.set('X-Frame-Options', 'DENY')
    res.headers.set('Strict-Transport-Security', 'max-age=31536000')
    res.headers.set('Referrer-Policy', 'no-referrer')
    res.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
    res.headers.set(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"
    )
    return res
  },
  async scheduled(_controller: unknown, env: Env, ctx: Context) {
    const db = new Database(env)
    await db.use(ctx, () => db.expire())
  },
}
