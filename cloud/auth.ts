import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod'
import { type Env, Fault } from './database.ts'
import type { Sealed } from '../engine/sealed.ts'

const paths: Record<string, string> = {
  '/sign-in/social': 'POST',
  '/get-session': 'GET',
  '/sign-out': 'POST',
  '/token': 'GET',
}
const proofName = '__Host-torque-github'
const proofFlags = 'Path=/; HttpOnly; Secure; SameSite=Lax'
const verifierName = 'neon_auth_session_verifier'
const social = z.strictObject({
  provider: z.literal('github'),
  callbackURL: z.string(),
  disableRedirect: z.literal(true).optional(),
})
const githubAccount = z.object({
  providerId: z.literal('github'),
  userId: z.string().uuid(),
  accountId: z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.number().int().positive()),
})
type Session = {
  user: { id: string; banned?: boolean }
  session: { id: string; userId: string; expiresAt: string }
}
export type PortalAccount = { authId: string; githubId: number }
const sessions = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

export function sameSite(request: Request) {
  const origin = request.headers.get('Origin')
  const site = request.headers.get('Sec-Fetch-Site')
  if (
    ((origin || request.method === 'POST') && origin !== new URL(request.url).origin) ||
    (site && site !== 'same-origin' && site !== 'none')
  )
    throw new Fault('Same-origin request required.', 403)
}

// Only managed-auth cookies travel upstream. In particular, never forward the
// browser Authorization header, GitHub tokens, CF credentials or arbitrary URLs.
function headers(request: Request, challenge = false) {
  const out = new Headers({
    Accept: 'application/json',
    Origin: new URL(request.url).origin,
    'x-neon-auth-middleware': 'true',
  })
  const cookie = (request.headers.get('Cookie') || '')
    .split(/;\s*/)
    .filter((c) =>
      challenge
        ? /^__Secure-neon-auth\.session_chall[ae]nge=/.test(c)
        : c.startsWith('__Secure-neon-auth.session_token=')
    )
    .join('; ')
  if (cookie) out.set('Cookie', cookie)
  return out
}

function proof(request: Request) {
  return request.headers
    .get('Cookie')
    ?.split(/;\s*/)
    .find((c) => c.startsWith(proofName + '='))
    ?.slice(proofName.length + 1)
}

function browserCookies(source: Headers, target: Headers) {
  for (const cookie of source.getSetCookie()) {
    if (!cookie.startsWith('__Secure-neon-auth.')) continue
    // Neon is behind a first-party proxy. Lax permits the top-level OAuth return.
    const local = cookie.replace(/;\s*(?:Domain|Path|SameSite)=[^;]*/gi, '').replace(/;\s*Partitioned\b/gi, '')
    target.append('Set-Cookie', `${local}; Path=/; SameSite=Lax`)
  }
}

export async function proxy(request: Request, env: Env, path: string, data?: unknown) {
  sameSite(request)
  if (paths[path] !== request.method) throw new Fault('Not found.', 404)
  const incoming = headers(request)
  let body: string | undefined
  if (path === '/sign-in/social') {
    const { callbackURL } = social.parse(data)
    const origin = new URL(request.url).origin
    if (callbackURL !== origin + '/' && callbackURL !== origin + '/pair') throw new Fault('Invalid GitHub return URL.')
    incoming.delete('Cookie')
    body = JSON.stringify({ provider: 'github', callbackURL, errorCallbackURL: callbackURL, disableRedirect: true })
  } else if (path === '/sign-out') {
    body = '{}'
  } else if (!proof(request)) {
    if (path === '/get-session') return Response.json(null)
    throw new Fault('Sign in with GitHub first.', 401)
  }
  if (body) incoming.set('Content-Type', 'application/json')
  const result = await fetch(env.NEON_AUTH_BASE_URL + path, {
    method: request.method,
    headers: incoming,
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  })
  const outgoing = new Headers({ 'Content-Type': 'application/json' })
  browserCookies(result.headers, outgoing)
  if (path === '/sign-out' && result.ok) outgoing.append('Set-Cookie', `${proofName}=; Max-Age=0; ${proofFlags}`)
  for (const name of ['set-auth-jwt', 'retry-after']) {
    const value = result.headers.get(name)
    if (value) outgoing.set(name, value)
  }
  return new Response(result.body, { status: result.status, headers: outgoing })
}

// Redeem the verifier before serving HTML. Never send a previous session in
// place of the challenge, or bind a GitHub account by its mutable email/login.
export async function githubCallback(request: Request, env: Env, records: Sealed) {
  const url = new URL(request.url)
  const verifier = url.searchParams.get(verifierName)
  const redirect = (ok: boolean) =>
    new Response(null, {
      status: 303,
      headers: { Location: url.pathname + (ok ? '' : '?error=github'), 'Cache-Control': 'private, no-store' },
    })
  const incoming = headers(request, true)
  if (!verifier || !incoming.has('Cookie')) return redirect(false)
  const exchange = new URL(env.NEON_AUTH_BASE_URL + '/get-session')
  exchange.searchParams.set(verifierName, verifier)
  const result = await fetch(exchange, { headers: incoming, redirect: 'error', signal: AbortSignal.timeout(15_000) })
  if (!result.ok) return redirect(false)
  const current = (await result.json()) as Session | null
  const sessionCookie = result.headers.getSetCookie().find((c) => c.startsWith('__Secure-neon-auth.session_token='))
  if (!current?.session?.id || current.user?.banned || current.session.userId !== current.user?.id || !sessionCookie)
    return redirect(false)
  incoming.set('Cookie', sessionCookie.split(';', 1)[0])
  const list = await fetch(env.NEON_AUTH_BASE_URL + '/list-accounts', {
    headers: incoming,
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
  })
  if (!list.ok) return redirect(false)
  const links = z.tuple([githubAccount]).safeParse(await list.json())
  if (!links.success || links.data[0].userId !== current.user.id) return redirect(false)
  const { userId, accountId } = links.data[0]
  const sealed = records.seal('github-sso', current.session.id, {
    authId: userId,
    githubId: accountId,
  } satisfies PortalAccount)
  const response = redirect(true)
  browserCookies(result.headers, response.headers)
  response.headers.append(
    'Set-Cookie',
    `${proofName}=${sealed.toString('base64url')}; Expires=${new Date(current.session.expiresAt).toUTCString()}; ${proofFlags}`
  )
  return response
}

// A valid JWT alone is not a live login. Check the current server session too,
// so sign-out or revocation invalidates a previously obtained token immediately.
export async function portalAccount(request: Request, env: Env, records: Sealed): Promise<PortalAccount> {
  sameSite(request)
  const h = headers(request)
  const token = request.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1]
  const denied = () => new Fault('Sign in with GitHub first.', 401)
  const binding = proof(request)
  if (!h.has('Cookie') || !token || !binding) throw denied()
  let jwks = sessions.get(env.NEON_AUTH_JWKS_URL)
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(env.NEON_AUTH_JWKS_URL))
    sessions.set(env.NEON_AUTH_JWKS_URL, jwks)
  }
  const origin = new URL(env.NEON_AUTH_BASE_URL).origin
  const { payload } = await jwtVerify(token, jwks, {
    issuer: origin,
    audience: origin,
    requiredClaims: ['exp', 'sub', 'iat'],
    algorithms: ['EdDSA', 'Ed25519'],
  }).catch(() => {
    throw denied()
  })
  if (!payload.sub || !/^[a-f0-9-]{36}$/i.test(payload.sub)) throw denied()
  const response = await fetch(env.NEON_AUTH_BASE_URL + '/get-session?disableCookieCache=true', {
    headers: h,
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
  })
  if (!response.ok) throw denied()
  const session = (await response.json()) as Session | null
  if (session?.user?.id !== payload.sub || session.session?.userId !== payload.sub || session.user.banned)
    throw denied()
  let account: PortalAccount
  try {
    account = records.open('github-sso', session.session.id, Buffer.from(binding, 'base64url'))
  } catch {
    throw denied()
  }
  if (account.authId !== payload.sub) throw denied()
  return account
}
