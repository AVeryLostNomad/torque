import { createAuthClient } from '@neon/auth'
import { getGlobalBroadcastChannel } from 'better-auth/client'
import type { Hardware } from '../../engine/protocol.ts'
import type { Device } from '../../engine/types.ts'

type Account = { github?: { login: string; id: number }; devices: (Device & { lastSeen: number })[] }
type Preview = { login: string; device: Hardware }

// Neon adds sessionData (including the JWT) to Better Auth's storage events.
// Other tabs only need an invalidation signal; they obtain their own session via the cookie.
const channel = getGlobalBroadcastChannel()
const broadcast = channel.post.bind(channel)
channel.post = ({ data }) => {
  const trigger = (data as { trigger?: string } | undefined)?.trigger
  if (trigger === 'signout' || trigger === 'getSession' || trigger === 'updateUser' || trigger === 'SIGNED_IN') {
    broadcast({ event: 'session', data: { trigger: trigger === 'SIGNED_IN' ? 'getSession' : trigger } })
  }
}
channel.setup()
channel.subscribe(() => location.reload())
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload()
})
const callbackError = new URLSearchParams(location.search).has('error')
if (location.search || location.hash) history.replaceState(null, '', location.pathname)
const auth = createAuthClient(location.origin + '/auth')
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const input = (id: string) => el<HTMLInputElement>(id)
const button = (id: string) => el<HTMLButtonElement>(id)
const dialog = el<HTMLDialogElement>('revoke-dialog')
let user: { id: string; email: string; name: string } | undefined

function message(id: string, text = '') {
  const target = el(id)
  target.textContent = text
  target.hidden = !text
}

// The SDK can return an error or throw an HTTP error with the original details under .error.
function failure(error: unknown) {
  const outer = error as {
    status?: number
    message?: string
    error?: { message?: string }
  }
  let text = outer?.error?.message || outer?.message || 'Something went wrong. Please try again.'
  if (error instanceof TypeError) text = 'Could not reach Torque. Check your connection and try again.'
  if (error instanceof SyntaxError) text = 'Torque returned an unreadable response. Please try again.'
  if (error instanceof DOMException && error.name === 'TimeoutError') text = 'The request timed out. Please try again.'
  if (outer?.status === 429) text = 'Too many attempts. Wait a minute before trying again.'
  return { text, status: outer?.status }
}

function unwrap<T>({ data, error }: { data: T; error: unknown }) {
  if (error) throw error
  return data
}

async function run(target: HTMLElement, errorId: string, action: () => Promise<void>) {
  if (target.inert) return
  message(errorId)
  target.inert = true
  target.setAttribute('aria-busy', 'true')
  const controls = target.querySelector('fieldset')
  if (controls) controls.disabled = true
  if (target.id === 'pair-form') signOut.disabled = true
  if (target === signOut) el('pair-form').inert = true
  try {
    await action()
  } catch (error) {
    message(errorId, failure(error).text)
  } finally {
    target.inert = false
    target.removeAttribute('aria-busy')
    if (controls) controls.disabled = false
    if (target.id === 'pair-form') signOut.disabled = false
    if (target === signOut) el('pair-form').inert = false
  }
}

function onSubmit(id: string, errorId: string, action: () => Promise<void>) {
  const form = el<HTMLFormElement>(id)
  form.onsubmit = (event) => {
    event.preventDefault()
    void run(form, errorId, action)
  }
}

function showAuth(error = '') {
  document.title = 'Sign in · Torque'
  if (location.pathname === '/pair') {
    el('auth-title').textContent = 'Pair a device'
    el('auth-help').textContent = 'Sign in with the same GitHub account you use in Torque on your computer.'
  }
  message('auth-error', error)
  el('auth').hidden = false
  requestAnimationFrame(() => el('auth-title').focus())
}

const signIn = button('auth-submit')
signIn.onclick = () => run(signIn, 'auth-error', async () => {
  const data = unwrap(await auth.signIn.social({
    provider: 'github',
    callbackURL: location.origin + location.pathname,
    disableRedirect: true,
  }))
  if (!data?.url) throw new Error('Could not start GitHub sign-in. Please try again.')
  location.assign(data.url)
})

async function getUser() {
  // Recheck the browser cookie after redirects and account changes in other tabs.
  try {
    const result = unwrap(await auth.getSession({ fetchOptions: { headers: { 'X-Force-Fetch': '1' } } }))
    return result?.session ? result.user : undefined
  } catch (error) {
    if (failure(error).status === 401) return undefined
    throw error
  }
}

async function restore() {
  const current = await getUser()
  if (!current) {
    showAuth(callbackError ? 'GitHub sign-in wasn’t completed. Please try again.' : '')
    return
  }
  user = { id: current.id, email: current.email, name: current.name }
  el('auth').hidden = true
  button('sign-out').hidden = false
  document.body.classList.add('signed-in')
  if (location.pathname === '/pair') {
    document.title = 'Pair device · Torque'
    el('pair-email').textContent = current.email
    el('pair').hidden = false
    code.focus()
  } else {
    dashboard()
  }
}

const signOut = button('sign-out')
signOut.onclick = () => run(signOut, 'session-error', async () => {
  unwrap(await auth.signOut())
  location.replace('/')
})

function expire(): never {
  user = undefined
  account = undefined
  window.clearInterval(poll)
  revision++
  dialog.close()
  refresh.disabled = false
  el('dashboard').hidden = el('pair').hidden = signOut.hidden = true
  el('empty').hidden = el('device-help').hidden = true
  el('loading').hidden = false
  el('devices').replaceChildren()
  for (const id of ['account-name', 'account-email', 'github', 'pair-email', 'revoke-name']) el(id).textContent = ''
  delete dialog.dataset.device
  message('device-error')
  message('session-error')
  review()
  document.body.classList.remove('signed-in')
  showAuth('Your session has changed. Sign in with GitHub again to continue.')
  throw new Error('Sign in again to continue.')
}

async function api<T>(path: string, body?: Record<string, string>): Promise<T> {
  const owner = user
  if (!owner) return expire()
  let token: string | undefined
  try {
    if (body && (await getUser())?.id !== owner.id) return expire()
    token = unwrap(await auth.token())?.token
  } catch (error) {
    if (failure(error).status === 401) return expire()
    throw error
  }
  if (!token) return expire()
  const response = await fetch('/api/' + path, {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }) },
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  })
  if (owner !== user) throw new Error('Session changed.')
  if (response.status === 401) return expire()
  const data = (await response.json()) as T & { error?: string }
  if (!response.ok || data.error) throw new Error(data.error || `Request failed (${response.status}). Try again.`)
  return data
}

function lastSeen(time: HTMLTimeElement, stamp: number) {
  if (!stamp) {
    time.textContent = 'Not seen yet'
    return
  }
  const date = new Date(stamp)
  const minutes = Math.floor((Date.now() - stamp) / 60_000)
  const ago =
    minutes < 1 ? 'just now'
      : minutes < 60 ? `${minutes}m ago`
      : minutes < 1440 ? `${Math.floor(minutes / 60)}h ago`
      : date.toLocaleDateString()
  time.dateTime = date.toISOString()
  time.title = date.toLocaleString()
  time.textContent = 'Last seen ' + ago
}

// The app's names for each harness; app.css gives each its light.
const harnesses: Record<Hardware['providers'][number], string> = {
  codex: 'ChatGPT',
  claude: 'Claude',
  agy: 'Antigravity',
  omp: 'Torque',
}

function deviceCard(device: Hardware, existing?: HTMLElement) {
  const template = el<HTMLTemplateElement>('device-template')
  const card = existing ?? (template.content.firstElementChild!.cloneNode(true) as HTMLElement)
  card.querySelector('h3')!.textContent = device.name
  card.querySelector('.hardware')!.textContent = [
    device.os,
    device.arch,
    device.cpu,
    `${device.cores} ${device.cores === 1 ? 'core' : 'cores'}`,
    `${device.memoryGB} GB RAM`,
  ].filter(Boolean).join(' · ')
  card.querySelector('.gpu')!.textContent = device.gpu
  card.querySelector('.harnesses')!.replaceChildren(
    ...device.providers.map((provider) => {
      const badge = document.createElement('span')
      badge.className = 'harness'
      badge.dataset.provider = provider
      badge.textContent = harnesses[provider]
      return badge
    })
  )
  const remote = card.querySelector('.remote')!
  remote.textContent = `Remote execution ${device.accepting ? 'allowed' : 'off'}`
  remote.classList.toggle('enabled', device.accepting)
  return card
}

let account: Account | undefined
let revision = 0
function renderDevices(data: Account) {
  account = data
  el('github').textContent = data.github ? '@' + data.github.login : user!.name || user!.email
  el('empty').hidden = data.devices.length > 0
  el('device-help').hidden = !data.devices.length
  const list = el('devices')
  // Reuse rows on heartbeat updates so automatic refresh doesn't steal keyboard focus.
  const previous = new Map<string, HTMLElement>()
  for (const row of list.querySelectorAll<HTMLElement>('article')) previous.set(row.dataset.id!, row)
  data.devices.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
  for (const [index, device] of data.devices.entries()) {
    const card = deviceCard(device, previous.get(device.id))
    previous.delete(device.id)
    card.dataset.id = device.id
    const status = card.querySelector('.status')!
    status.textContent = device.online ? 'Online' : 'Offline'
    status.classList.toggle('online', device.online)
    lastSeen(card.querySelector('time')!, device.lastSeen)
    const revoke = card.querySelector('button')!
    revoke.setAttribute('aria-label', `Revoke access for ${device.name}`)
    revoke.onclick = () => {
      el('revoke-name').textContent = device.name
      dialog.dataset.device = device.id
      message('revoke-error')
      dialog.showModal()
    }
    const next = list.children.item(index)
    if (next !== card) list.insertBefore(card, next)
  }
  for (const row of previous.values()) row.remove()
}

const refresh = button('refresh')
async function refreshDevices() {
  if (el('dashboard').hidden || dialog.open || refresh.disabled) return
  const request = ++revision
  refresh.disabled = true
  try {
    const data = await api<Account>('account')
    if (request !== revision) return
    message('device-error')
    renderDevices(data)
  } catch (error) {
    if (request !== revision) return
    if (!account) el('github').textContent = 'Unavailable'
    message('device-error', `${account ? 'Devices may be out of date. ' : ''}${failure(error).text}`)
  } finally {
    if (request === revision) {
      el('loading').hidden = true
      refresh.disabled = false
    }
  }
}

let poll: number | undefined
function dashboard(notice = '') {
  document.title = 'Account · Torque'
  el('account-name').textContent = 'GitHub email'
  el('account-email').textContent = user!.email
  el('github').textContent = 'Loading…'
  el('dashboard').hidden = false
  message('device-notice', notice)
  poll = window.setInterval(autoRefresh, 20_000)
  void refreshDevices()
}

refresh.onclick = refreshDevices
function autoRefresh() {
  if (!document.hidden) void refreshDevices()
}
document.addEventListener('visibilitychange', autoRefresh)
window.addEventListener('online', autoRefresh)
button('cancel-revoke').onclick = () => dialog.close()
dialog.oncancel = (event) => {
  if (el('revoke-form').inert) event.preventDefault()
}
onSubmit('revoke-form', 'revoke-error', async () => {
  const device = dialog.dataset.device!
  const result = await api<{ ok: boolean }>('revoke', { device })
  if (!result.ok) throw new Error('Could not revoke this device. Try again.')
  revision++
  refresh.disabled = false
  dialog.close()
  renderDevices({ ...account!, devices: account!.devices.filter((entry) => entry.id !== device) })
  message('device-notice', 'Device access revoked.')
  void refreshDevices()
})

const code = input('code')
let reviewedCode = ''
code.oninput = () => {
  const value = code.value.toUpperCase().replace(/[\s-]/g, '')
  const cursor = code.value.slice(0, code.selectionStart ?? code.value.length).replace(/[\s-]/g, '').length
  code.value = value.length <= 4 ? value : value.slice(0, 4) + '-' + value.slice(4)
  const position = cursor > 4 ? cursor + 1 : cursor
  code.setSelectionRange(position, position)
}

function review(pairingCode = '', preview?: Preview) {
  reviewedCode = pairingCode
  el('review').hidden = !preview
  el('enter-code').hidden = code.disabled = !!preview
  el('pair-title').textContent = preview ? 'Approve this device?' : 'Pair a device'
  el('pair-submit').textContent = preview ? 'Approve device' : 'Review device'
  input('match').checked = false
  input('match').disabled = el('confirm-pair').hidden = !preview
  button('pair-submit').disabled = !!preview
  message('pair-error')
  if (preview) {
    el('review-code').textContent = `${pairingCode.slice(0, 4)}-${pairingCode.slice(4)}`
    el('review-login').textContent = '@' + preview.login
    const card = deviceCard(preview.device)
    card.querySelector('button')!.remove()
    card.querySelector('.status')!.remove()
    card.querySelector('time')!.remove()
    el('review-device').replaceChildren(card)
    el('pair-title').focus()
  } else {
    el('review-code').textContent = el('review-login').textContent = ''
    el('review-device').replaceChildren()
    code.value = ''
    if (!el('pair').hidden) code.focus()
  }
}
button('edit-code').onclick = () => review()
input('match').onchange = () => {
  button('pair-submit').disabled = !input('match').checked
}
onSubmit('pair-form', 'pair-error', async () => {
  if (!reviewedCode) {
    const pairingCode = code.value.replace('-', '')
    review(pairingCode, await api<Preview>('pair/inspect', { code: pairingCode }))
    return
  }
  const result = await api<{ ok: boolean }>('pair/approve', { code: reviewedCode })
  if (!result.ok) throw new Error('Pairing was not approved. Request a new code on your computer.')
  el('pair').hidden = true
  review()
  history.replaceState(null, '', '/')
  dashboard('Device approved. Return to Torque on your computer to finish connecting.')
})

async function start() {
  el('retry').hidden = true
  el('boot').hidden = false
  message('session-error')
  try {
    await restore()
  } catch (error) {
    message('session-error', failure(error).text)
    el('retry').hidden = false
  } finally {
    el('boot').hidden = true
  }
}
button('retry').onclick = start
void start()
