import { setTimeout as delay } from 'node:timers/promises'
import type { Channel, Hardware, Identity, Project, Reply, Request } from '../protocol.ts'
import { cloudCall } from './transfers.ts'

export const globalHub = 'https://trytorque.dev'
export function endpoint(input: string) {
  const url = new URL(input)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error('Use a trusted HTTPS hub URL (HTTP only on localhost).')
  return url.href.replace(/\/+$/, '')
}

export class Rejected extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
  }
}
async function post<T>(hub: string, path: string, body: unknown, session?: string, abort?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(90_000)
  const result = await fetch(`${hub}/v1/${path}`, {
    method: 'POST',
    redirect: 'error',
    signal: abort ? AbortSignal.any([abort, timeout]) : timeout,
    headers: { 'Content-Type': 'application/json', ...(session && { Authorization: `Bearer ${session}` }) },
    body: JSON.stringify(body),
  })
  if (!result.ok) {
    const data = (await result.json().catch(() => null)) as { error?: string } | null
    throw new Rejected(data?.error || `Torque hub: HTTP ${result.status}`, result.status)
  }
  return (await result.json()) as T
}

export async function pairDevice(
  token: string,
  device: Hardware,
  signal: AbortSignal,
  show: (code: string, url: string) => void
) {
  const pairing = await post<{ secret: string; code: string; expires: number }>(
    globalHub,
    'pair',
    { token, device },
    undefined,
    signal
  )
  signal.throwIfAborted()
  show(pairing.code, globalHub + '/pair')
  while (Date.now() < pairing.expires) {
    await delay(2000, undefined, { signal })
    const result = await post<{ approved: boolean }>(
      globalHub,
      'pair/status',
      { secret: pairing.secret },
      undefined,
      signal
    )
    if (result.approved) return pairing.secret
  }
  throw Error('Pairing expired. Start again to get a new code.')
}

type Login = { session: string; expires: number; user: Identity; catalog: Project[] }
export class Connection implements Channel {
  private readonly url: string
  private session = ''
  private expires = 0
  private login?: Promise<Login>
  private closed = false
  constructor(
    url: string,
    private token: string,
    private hardware: Hardware,
    private uid: number,
    private key?: string
  ) {
    this.url = endpoint(url)
    if (this.key && this.url !== globalHub) throw Error('A Torque device key cannot be used with a custom hub.')
  }
  private async post<T>(path: string, body: unknown): Promise<T> {
    const session = this.session
    try {
      return await post<T>(this.url, path, body, path === 'login' ? undefined : session)
    } catch (error) {
      if (error instanceof Rejected && error.status === 401 && this.session === session) this.expires = 0
      throw error
    }
  }
  connect() {
    if (this.closed) throw Error('Disconnected from hub.')
    if (this.url === globalHub && !this.key) throw Error('Use Connect to Torque to pair this device first.')
    return (this.login ??= this.post<Login>('login', { token: this.token, device: this.hardware, key: this.key })
      .then(async (login) => {
        if (login.user.id !== this.uid || !login.session) throw new Rejected('The hub returned a different account.', 403)
        if (this.closed) {
          await post(this.url, 'logout', {}, login.session)
          throw Error('Disconnected from hub.')
        }
        this.session = login.session
        this.expires = login.expires
        return login
      })
      .finally(() => {
        this.login = undefined
      }))
  }
  async call(request: Request) {
    if (this.closed) throw Error('Disconnected from hub.')
    if (request.op === 'pulse') this.hardware = request.device
    if (Date.now() >= this.expires - 60_000) await this.connect()
    if (this.url === globalHub) return cloudCall((route, body) => this.post(route, body), request)
    return this.post<Reply>('call', request)
  }
  async sync(project: string, repo: string) {
    if (Date.now() >= this.expires - 60_000) await this.connect()
    return this.post<Reply>('sync', { project, repo, token: this.token })
  }
  async close() {
    this.closed = true
    this.token = ''
    this.key = undefined
    if (this.session)
      await this.post('logout', {}).finally(() => {
        this.session = ''
      })
  }
}
