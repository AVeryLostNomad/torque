import { expect, test } from 'bun:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { githubCallback, portalAccount, proxy } from './auth.ts'
import { type Env, random } from './database.ts'
import { Sealed } from '../engine/sealed.ts'

const origin = 'https://trytorque.dev'
const owner = 'b0c35ca8-b07c-40c2-bfca-299d2832bc61'
const github = { providerId: 'github', userId: owner, accountId: '128' }
const challenge = '__Secure-neon-auth.session_challenge=browser'
const session = '__Secure-neon-auth.session_token=authenticated'
const store = new Sealed(Buffer.from(random(), 'base64url'))
const callback = (cookie: string) =>
  new Request(origin + '/pair?neon_auth_session_verifier=grant', { headers: { cookie } })

async function provider() {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA')
  const key = await exportJWK(publicKey)
  const state = { accounts: [github], session: 'first', active: true }
  const auth = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    development: false,
    fetch(req) {
      const url = new URL(req.url)
      const cookie = req.headers.get('Cookie')
      if (url.pathname === '/jwks') return Response.json({ keys: [key] })
      if (url.pathname === '/list-accounts' && cookie === session) return Response.json(state.accounts)
      if (url.pathname === '/get-session' && state.active) {
        const exchanging = url.searchParams.get('neon_auth_session_verifier') === 'grant' && cookie === challenge
        if (!exchanging && (cookie !== session || !url.searchParams.has('disableCookieCache')))
          return Response.json(null)
        const headers = new Headers()
        if (exchanging)
          headers.append(
            'Set-Cookie',
            `${session}; Domain=neon.tech; Path=/auth; SameSite=None; Secure; HttpOnly; Partitioned`
          )
        return Response.json(
          {
            user: { id: owner },
            session: { id: state.session, userId: owner, expiresAt: new Date(Date.now() + 120000) },
          },
          { headers }
        )
      }
      return Response.json(null, { status: 401 })
    },
  })
  const base = auth.url.origin
  const env: Env = {
    HYPERDRIVE: { connectionString: '' },
    TORQUE_HUB_KEY: '',
    NEON_AUTH_BASE_URL: base,
    NEON_AUTH_JWKS_URL: base + '/jwks',
  }
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: 'EdDSA' })
    .setSubject(owner)
    .setIssuedAt()
    .setIssuer(base)
    .setAudience(base)
    .setExpirationTime('1m')
    .sign(privateKey)
  const account = (cookie: string) =>
    portalAccount(
      new Request(origin + '/api/account', {
        headers: { Cookie: cookie, Authorization: `Bearer ${jwt}` },
      }),
      env,
      store
    )
  return {
    env,
    state,
    account,
    [Symbol.dispose]() {
      auth.stop(true)
    },
  }
}

test('old sign-in routes, other providers and arbitrary OAuth callbacks are not forwarded', async () => {
  using p = await provider()
  const send = (path: string, body: unknown) =>
    proxy(
      new Request(origin + '/auth' + path, {
        method: 'POST',
        headers: { Origin: origin },
      }),
      p.env,
      path,
      body
    )
  for (const path of [
    '/sign-in/email',
    '/sign-up/email',
    '/email-otp/sign-in',
    '/email-otp/reset-password',
    '/sign-in/magic-link',
  ])
    await expect(send(path, {})).rejects.toMatchObject({ status: 404 })
  const start = { provider: 'github', callbackURL: origin + '/pair' }
  await expect(send('/sign-in/social', { ...start, provider: 'google' })).rejects.toMatchObject({ name: 'ZodError' })
  await expect(send('/sign-in/social', { ...start, errorCallbackURL: 'https://other.example' })).rejects.toMatchObject({
    name: 'ZodError',
  })
  await expect(send('/sign-in/social', { ...start, callbackURL: origin + '.example/pair' })).rejects.toMatchObject({
    status: 400,
  })
})

test('only a new, single GitHub login can authorize the browser that began device pairing', async () => {
  using p = await provider()
  for (const links of [
    [],
    [{ ...github, providerId: 'credential' }],
    [github, { ...github, providerId: 'google' }],
    [{ ...github, accountId: 'not-a-number' }],
    [{ ...github, userId: crypto.randomUUID() }],
  ]) {
    p.state.accounts = links
    const result = await githubCallback(callback(challenge), p.env, store)
    expect(result.headers.get('Location')).toBe('/pair?error=github')
    expect(result.headers.has('Set-Cookie')).toBe(false)
  }
  p.state.accounts = [github]
  const replay = await githubCallback(callback(session), p.env, store)
  expect(replay.headers.get('Location')).toBe('/pair?error=github')
  const result = await githubCallback(callback(`${session}; ${challenge}`), p.env, store)
  expect(result.headers.get('Location')).toBe('/pair')
  const cookies = result.headers.getSetCookie()
  expect(cookies).toHaveLength(2)
  for (const value of cookies) {
    expect(value).not.toMatch(/Domain=|Partitioned|SameSite=None/i)
    expect(value).toContain('HttpOnly')
    expect(value).toContain('Secure')
    expect(value).toContain('SameSite=Lax')
  }
  const jar = cookies.map((c) => c.split(';')[0]).join('; ')
  await expect(p.account(jar)).resolves.toEqual({ authId: owner, githubId: 128 })
  await expect(p.account(session)).rejects.toMatchObject({ status: 401 })
  p.state.session = 'another-session-for-the-same-user'
  await expect(p.account(jar)).rejects.toMatchObject({ status: 401 })
  p.state.session = 'first'
  p.state.active = false
  await expect(p.account(jar)).rejects.toMatchObject({ status: 401 })
})
