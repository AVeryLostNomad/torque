import { constants } from 'node:fs'
import { open, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { PreviewTarget } from '../types.ts'

const imageExtension = /\.(?:png|jpe?g|webp)$/i
const host = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])$/i

export function loopback(value: string): URL {
  const url = URL.parse(value)
  if (
    !url ||
    !/^https?:$/.test(url.protocol) ||
    !host.test(url.hostname) ||
    url.username ||
    url.password ||
    url.port === '0'
  ) {
    throw new Error('Preview requires a loopback HTTP or HTTPS URL')
  }
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1'
  return url
}

export function detect(output: string): PreviewTarget | undefined {
  const text = output.slice(-64 * 1024).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
  // Match whole URLs, not an embedded callback URL or a localhost-looking suffix of a remote host.
  const links =
    /(?:^|[\s('"<`])((?:https?:\/\/[^\s<>"'`]+|(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]):\d+[^\s<>"'`]*))/gi
  let web: PreviewTarget | undefined
  for (const [, raw] of text.matchAll(links)) {
    const link = raw.replace(/[),.;!]+$/, '')
    try {
      const url = loopback(/^https?:/i.test(link) ? link : `http://${link}`)
      web = { kind: 'web', value: url.href }
    } catch {
      /* Other links in logs are not preview targets. */
    }
  }
  if (web) return web
  const simulator =
    /(?:simctl\s+(?:boot|launch|io)\s+|(?:iPhone|iPad|iPod)[^\n(]*\()([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|booted)\b/i.exec(
      text
    )
  if (simulator || /\b(?:iOS Simulator|simctl\s+bootstatus)\b/i.test(text)) {
    return { kind: 'ios', value: simulator?.[1] ?? 'booted' }
  }
  // A listing is for the local path picker, not a request to broadcast the
  // first file to a conversation. Only follow an explicit output announcement.
  const image =
    /\b(?:generated|saved|wrote|exported|rendered|screenshot)(?:[ \t]+(?:image|screenshot))?(?:[ \t]+(?:to|as))?:?[ \t]+(?:["'`]([^\n"'`]+\.(?:png|jpe?g|webp))["'`]|([^\s"'`<>]+\.(?:png|jpe?g|webp)))(?=$|[\s),.!])/i.exec(text)
  const path = image?.[1] ?? image?.[2]
  if (path && !path.includes('://') && !/^[/\\]{2}/.test(path)) return { kind: 'image', value: path }
}

function inside(root: string, file: string) {
  const path = relative(root, file)
  return path && !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
}

// Check before realpath too: a UNC path must never trigger a network lookup.
async function workspaceFile(root: string, name: string) {
  if (/^[/\\]{2}/.test(name) || (process.platform === 'win32' && name.replace(/^[a-z]:[\\/]/i, '').includes(':'))) {
    throw new Error('Local workspace paths only')
  }
  const file = resolve(root, name)
  if (!inside(root, file)) throw new Error('Preview path is outside the workspace')
  const canonical = await realpath(file)
  if (!inside(root, canonical)) throw new Error('Preview link points outside the workspace')
  return canonical
}

async function readSmallFile(path: string, limit: number, previous?: string) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > limit) throw new Error('Not a regular file within the preview size limit')
    const version = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
    if (version !== previous) return { version, bytes: await file.readFile() }
  } finally {
    await file.close()
  }
}

export function imageSource(root: string, name: string) {
  if (!imageExtension.test(name)) throw new Error('Choose a PNG, JPEG or WebP image')
  let previous: string | undefined
  return async () => {
    const data = await readSmallFile(await workspaceFile(root, name), 32 << 20, previous)
    if (!data) return
    previous = data.version
    return data.bytes
  }
}

async function config(root: string, name: string) {
  try {
    const file = await readSmallFile(await workspaceFile(root, name), 512 << 10)
    return file?.bytes.toString('utf8')
  } catch {
    return undefined
  }
}

async function servers(root: string): Promise<PreviewTarget[]> {
  const manifest = await config(root, 'package.json')
  if (!manifest) return []
  let scripts: Record<string, unknown>
  try {
    scripts = JSON.parse(manifest)?.scripts ?? {}
  } catch {
    return []
  }
  const targets = new Map<string, PreviewTarget>()
  let vite: string | undefined
  for (const key of ['dev', 'start', 'serve', 'preview']) {
    const cmd = scripts[key]
    if (typeof cmd !== 'string') continue
    let port = /(?:--port[= ]+|-p\s+|\bPORT=["']?)(\d+)\b/.exec(cmd)?.[1]
    if (!port && /\bvite\b/.test(cmd)) {
      const preview = /\bvite\s+preview\b/.test(cmd)
      if (vite === undefined) {
        const name = (await readdir(root)).find((name) => /^vite\.config\.[mc]?[jt]s$/.test(name))
        vite = (name && (await config(root, name))) || ''
      }
      port =
        (preview ? /\bpreview\s*:\s*\{[^}]*?\bport\s*:\s*(\d+)/ : /\bserver\s*:\s*\{[^}]*?\bport\s*:\s*(\d+)/).exec(
          vite
        )?.[1] ?? (preview ? '4173' : '5173')
    }
    if (!port) {
      if (/\b(next|nuxt|react-scripts|remix)\b/.test(cmd)) port = '3000'
      else if (/\bastro\b/.test(cmd)) port = '4321'
      else if (/\bng serve\b/.test(cmd)) port = '4200'
      else if (/\b(vue-cli-service|http-server|webpack serve)\b/.test(cmd)) port = '8080'
    }
    if (!port || +port < 1 || +port > 65535 || targets.has(port)) continue
    const value = `http://localhost:${+port}/`
    targets.set(port, { kind: 'web', value, label: `${key} · ${value} (configured)` })
  }
  return [...targets.values()]
}

export async function projectTargets(cwd: string): Promise<PreviewTarget[]> {
  const root = await realpath(cwd)
  const targets = await servers(root)
  const files = await readdir(root, { withFileTypes: true })
  const folders = ['screenshots', 'output', 'out', 'dist', 'build', 'public', 'assets', 'images']
  const append = (name: string) => {
    if (imageExtension.test(name)) targets.push({ kind: 'image', value: name })
  }
  for (const file of files) {
    if (targets.length >= 36) break
    if (file.isFile()) append(file.name)
    if (!file.isDirectory() || !folders.includes(file.name)) continue
    const children = await readdir(join(root, file.name), { withFileTypes: true }).catch(() => [])
    for (const child of children) {
      if (targets.length >= 36) break
      if (child.isFile()) append(join(file.name, child.name))
    }
  }
  return targets
}
