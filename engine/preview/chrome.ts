import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

function executable() {
  const candidates: string[] = []
  if (process.platform === 'darwin') {
    for (const name of ['Google Chrome', 'Microsoft Edge', 'Chromium']) {
      candidates.push(`/Applications/${name}.app/Contents/MacOS/${name}`)
      if (process.env.HOME)
        candidates.push(join(process.env.HOME, 'Applications', `${name}.app/Contents/MacOS/${name}`))
    }
  } else if (process.platform === 'win32') {
    for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
      if (root)
        candidates.push(
          join(root, 'Google/Chrome/Application/chrome.exe'),
          join(root, 'Microsoft/Edge/Application/msedge.exe')
        )
    }
  } else candidates.push('google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge')
  for (const path of candidates) {
    const binary = Bun.which(path)
    if (binary) return binary
  }
  throw new Error('Install Chrome, Chromium or Microsoft Edge to preview web apps')
}

async function connect(profile: string, child: Bun.Subprocess, signal: AbortSignal) {
  // Only connect to the endpoint written in this process's new private profile.
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  while (!deadline.aborted) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Headless browser exited at startup')
    const portFile = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')
    const endpoint = /^(\d+)\r?\n(\/devtools\/browser\/[a-f\d-]+)$/i.exec(portFile)
    if (endpoint) {
      const socket = new WebSocket(`ws://127.0.0.1:${endpoint[1]}${endpoint[2]}`)
      const { promise, resolve, reject } = Promise.withResolvers<void>()
      const cancel = () => {
        reject(new Error('Could not connect to the isolated browser'))
        socket.close()
      }
      socket.onopen = () => resolve()
      socket.onerror = cancel
      deadline.addEventListener('abort', cancel, { once: true })
      if (deadline.aborted) cancel()
      try {
        await promise
      } finally {
        deadline.removeEventListener('abort', cancel)
      }
      return socket
    }
    await delay(30, undefined, { signal: deadline })
  }
  throw new Error('Headless browser startup timed out')
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: Timer }

function protocol(socket: WebSocket, signal: AbortSignal, target: URL) {
  let id = 0
  let mainFrame: string | undefined
  let pageUrl: string | undefined
  function navigate(value: string) {
    const url = URL.parse(value)
    // The browser can also report error pages, data URLs and blocked redirects.
    // Only offer links on the loopback origin we opened, never embedded credentials.
    pageUrl = url && url.protocol === target.protocol && url.origin === target.origin && !url.username && !url.password
      ? url.href
      : undefined
  }
  const pending = new Map<number, Pending>()
  const disconnect = () => {
    for (const item of pending.values()) {
      clearTimeout(item.timer)
      item.reject(new Error('Preview browser disconnected'))
    }
    pending.clear()
  }
  socket.onclose = disconnect
  socket.onerror = disconnect
  signal.addEventListener('abort', disconnect, { once: true })
  function send<T = void>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    signal.throwIfAborted()
    if (socket.readyState !== WebSocket.OPEN) throw new Error('Preview browser disconnected')
    const request = ++id
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    const timer = setTimeout(() => {
      pending.delete(request)
      reject(new Error(`Preview browser timed out: ${method}`))
    }, 12_000)
    pending.set(request, { resolve: (value) => resolve(value as T), reject, timer })
    socket.send(JSON.stringify({ id: request, method, params, sessionId }))
    return promise
  }
  const loaded = Promise.withResolvers<void>()
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data)
    const item = pending.get(message.id)
    if (item) {
      pending.delete(message.id)
      clearTimeout(item.timer)
      if (message.error) item.reject(new Error(`Preview browser: ${message.error.message}`))
      else item.resolve(message.result)
    } else if (message.method === 'Page.frameNavigated') {
      const { frame } = message.params
      if (!frame.parentId) {
        mainFrame = frame.id
        navigate(frame.url + (frame.urlFragment ?? ''))
      }
    } else if (message.method === 'Page.navigatedWithinDocument' && message.params.frameId === mainFrame) {
      // Hash changes and the History API need not change a single pixel.
      navigate(message.params.url)
    } else if (message.method === 'Page.domContentEventFired') loaded.resolve()
    else if (message.method === 'Page.javascriptDialogOpening' && !signal.aborted) {
      void send('Page.handleJavaScriptDialog', { accept: false }, message.sessionId).catch(() => {})
    }
  }
  return { send, loaded: loaded.promise, pageUrl: () => pageUrl }
}

export async function launch(url: URL, signal: AbortSignal) {
  const binary = executable()
  const profile = await mkdtemp(join(tmpdir(), 'torque-browser-'))
  let child: Bun.Subprocess | undefined
  let socket: WebSocket | undefined
  async function close() {
    if (child && child.exitCode === null && child.signalCode === null) {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ id: -1, method: 'Browser.close' }))
        await Promise.race([child.exited, delay(800, undefined, { ref: false })])
      }
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await child.exited
    }
    socket?.close()
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 75 })
  }
  try {
    signal.throwIfAborted()
    // Remove Chromium's implicit loopback bypass; only the selected host:port can go DIRECT.
    // The dead proxy cannot resolve, including for IP-literal redirects, sockets and workers.
    const port = url.port || (url.protocol === 'https:' ? '443' : '80')
    // Chromium's resolver compares bare IP literals; proxy rules use URL form.
    const hostname = url.hostname === '[::1]' ? '::1' : url.hostname
    child = Bun.spawn(
      [
        binary,
        '--headless=new',
        `--user-data-dir=${profile}`,
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-sync',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-default-apps',
        '--disable-breakpad',
        '--no-pings',
        '--disable-quic',
        '--use-mock-keychain',
        '--password-store=basic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--proxy-server=http://blocked.invalid:80',
        `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${hostname}`,
        `--proxy-bypass-list=<-loopback>;${url.hostname}:${port}`,
        'about:blank',
      ],
      { cwd: profile, windowsHide: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }
    )
    socket = await connect(profile, child, signal)
    const { send, loaded, pageUrl } = protocol(socket, signal, url)
    await send('Browser.setDownloadBehavior', { behavior: 'deny' })
    const { targetId } = await send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
    const call = <T = void>(method: string, params?: object) => send<T>(method, params, sessionId)
    return { call, loaded, pageUrl, close }
  } catch (error) {
    await close()
    throw error
  }
}
