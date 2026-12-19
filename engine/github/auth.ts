import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { checkToken, oauth } from './api.ts'

const run = promisify(execFile)

export async function ghToken(signal?: AbortSignal): Promise<string> {
  const { stdout } = await run('gh', ['auth', 'token', '--hostname', 'github.com'], {
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 16 * 1024,
    timeout: 15_000,
    signal,
  }).catch(() => {
    signal?.throwIfAborted()
    throw new Error('Install GitHub CLI and run gh auth login -h github.com -s repo,read:org,project')
  })
  return checkToken(stdout.trim())
}

type DeviceCode = {
  user_code: string
  device_code: string
  verification_uri: string
  expires_in: number
  interval?: number
}

type TokenResult = { access_token?: string; error?: string; interval?: number }

export async function deviceLogin(
  clientId: string,
  show: (code: string, url: string) => void,
  signal: AbortSignal
): Promise<string> {
  if (typeof clientId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(clientId))
    throw new Error('Invalid GitHub OAuth client ID')
  const code = await oauth<DeviceCode>(
    '/login/device/code',
    { client_id: clientId, scope: 'repo read:org project' },
    signal
  )
  if (
    !code.device_code ||
    !code.user_code ||
    code.verification_uri !== 'https://github.com/login/device' ||
    !(code.expires_in > 0)
  ) {
    throw new Error('GitHub could not start sign-in. Check the OAuth client ID and enable Device Flow.')
  }
  const expires = AbortSignal.timeout(code.expires_in * 1000)
  const active = AbortSignal.any([signal, expires])
  let interval = code.interval ?? 5
  signal.throwIfAborted()
  show(code.user_code, code.verification_uri)
  try {
    while (true) {
      await sleep(interval * 1000, undefined, { signal: active })
      const result = await oauth<TokenResult>(
        '/login/oauth/access_token',
        {
          client_id: clientId,
          device_code: code.device_code,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        },
        active
      )
      active.throwIfAborted()
      if (result.access_token) return checkToken(result.access_token)
      switch (result.error) {
        case 'authorization_pending':
          break
        case 'slow_down':
          interval = Math.max(interval + 5, result.interval ?? 0)
          break
        case 'access_denied':
          throw new Error('GitHub sign-in was declined')
        case 'expired_token':
          throw new Error('GitHub device code expired')
        default:
          throw new Error('GitHub could not authorize this device')
      }
    }
  } catch (error) {
    signal.throwIfAborted()
    if (expires.aborted) throw new Error('GitHub device code expired')
    throw error
  }
}
