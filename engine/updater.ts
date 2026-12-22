import { accessSync, constants, existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, win32 } from 'node:path'
import manifest from '../package.json'
import written from '../CHANGELOG.md' with { type: 'text' }
import { limits, parse, read, unreleased, type Release } from './changelog.ts'
import { engineArgs } from './tools.ts'

export const version = process.env.TORQUE_UPDATE_VERSION || manifest.version
/** What every release says changed: published beside its downloads and listed in SHA256SUMS. */
export const notesFile = 'changelog.json'
const downloadPage = 'https://trytorque.dev/download'
export type UpdateEvent = {
  version: string
  state: 'current' | 'downloading' | 'ready' | 'installing' | 'failed'
  progress: number
  message: string
}
// A reason worth showing as it is. Anything else is reported as a failed download.
class Refusal extends Error {}

/** 'X.Y.Z' from the address a download redirects to: `…/releases/vX.Y.Z/<file>?…`. */
export function tagFrom(location: string) {
  return /\/releases\/v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\//.exec(location)?.[1]
}

/** Semantic-version precedence: is `candidate` newer than `current`? */
export function newer(candidate: string, current: string) {
  const parse = (value: string) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(value)
    return match && { core: [1, 2, 3].map((i) => Number(match[i])), pre: match[4]?.split('.') ?? [] }
  }
  const a = parse(candidate)
  const b = parse(current)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i]
  // A release follows its own pre-releases.
  if (!a.pre.length || !b.pre.length) return !a.pre.length && !!b.pre.length
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === y) continue
    if (x === undefined || y === undefined) return y === undefined
    const numbers = /^\d+$/.test(x) && /^\d+$/.test(y)
    if (numbers) return Number(x) > Number(y)
    if (/^\d+$/.test(x) !== /^\d+$/.test(y)) return /^\d+$/.test(y)
    return x > y
  }
  return false
}

const newestFirst = (a: Release, b: Release) => (newer(a.version, b.version) ? -1 : newer(b.version, a.version) ? 1 : 0)
/** The versions after `after` up to and including `upTo`, newest first. */
export function between(releases: Release[], after: string, upTo: string) {
  return releases
    .filter((release) => newer(release.version, after) && !newer(release.version, upTo))
    .sort(newestFirst)
}

/** What this copy and the versions before it changed, newest first, read from
 * the changelog it was built with: the app shows it without asking anyone. */
export const shipped = parse(written)
  .filter((release) => release.version !== unreleased && !newer(release.version, version))
  .sort(newestFirst)

/** The release file for a device. `installed` is a Windows copy made by Setup. */
export function assetFor(platform: string, arch: string, installed: boolean) {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) return `Torque-macOS-${arch}.zip`
  if (platform === 'win32' && arch === 'x64')
    return installed ? 'Torque-Windows-x64-Setup.exe' : 'Torque-Windows-x64.zip'
}

/** `<64 hex>  <file>` lines, as written by shasum. */
export function parseSums(text: string) {
  const sums: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(\S.*?)\s*$/.exec(line)
    if (match) sums[match[2]] = match[1].toLowerCase()
  }
  return sums
}

const sh = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`
const ps = (value: string) => `'${value.replaceAll("'", "''")}'`
type Swap = { pids: number[]; staged: string; relaunch: boolean; log: string }

/** Replaces the whole bundle once the app has quit. The old bundle stays
 * beside it until the new one is in place, and comes back if that fails. */
export function macHelper({ pids, staged, relaunch, log, bundle }: Swap & { bundle: string }) {
  return `#!/bin/sh
exec >>${sh(log)} 2>&1
new=${sh(staged)}
app=${sh(bundle)}
old="$app.previous"
for pid in ${pids.join(' ')}; do
  i=0
  while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i + 1)); done
  kill -0 "$pid" 2>/dev/null && { echo "Torque is still running"; exit 1; }
done
[ -d "$new" ] || { echo "No staged update"; exit 1; }
rm -rf "$old"
mv "$app" "$old" || exit 1
if mv "$new" "$app" 2>/dev/null; then
  rm -rf "$old"
else
  # Another volume: copy, and put the previous bundle back if that fails.
  rm -rf "$app"
  if ditto "$new" "$app"; then
    rm -rf "$old" "$new"
  else
    rm -rf "$app"
    mv "$old" "$app"
    echo "Update failed, restored the previous version"
  fi
fi
${relaunch ? 'open "$app"' : 'exit 0'}
`
}

/** An installed copy runs Setup silently. A portable folder gets both
 * programs replaced, keeping the old ones until the new ones are in place. */
export function windowsHelper({
  pids,
  staged,
  relaunch,
  log,
  dir,
  installed,
}: Swap & { dir: string; installed: boolean }) {
  const app = win32.join(dir, 'Torque.exe')
  const swap = installed
    ? `$setup = Start-Process -FilePath ${ps(staged)} -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART' -Wait -PassThru
if ($setup.ExitCode -ne 0) { throw "Setup exited with $($setup.ExitCode)" }`
    : `$names = 'Torque.exe','torque-engine.exe'
try {
  foreach ($name in $names) { Move-Item -LiteralPath (Join-Path ${ps(dir)} $name) -Destination (Join-Path ${ps(dir)} "$name.previous") -Force }
  foreach ($name in $names) { Copy-Item -LiteralPath (Join-Path ${ps(staged)} $name) -Destination (Join-Path ${ps(dir)} $name) -Force }
  foreach ($name in $names) { Remove-Item -LiteralPath (Join-Path ${ps(dir)} "$name.previous") -Force }
} catch {
  foreach ($name in $names) {
    $previous = Join-Path ${ps(dir)} "$name.previous"
    if (Test-Path -LiteralPath $previous) { Move-Item -LiteralPath $previous -Destination (Join-Path ${ps(dir)} $name) -Force }
  }
  throw
}`
  return `$ErrorActionPreference = 'Stop'
Start-Transcript -LiteralPath ${ps(log)} -Append | Out-Null
foreach ($id in ${pids.join(',')}) {
  Wait-Process -Id $id -Timeout 60 -ErrorAction SilentlyContinue
  if (Get-Process -Id $id -ErrorAction SilentlyContinue) { throw 'Torque is still running' }
}
try {
${swap}
} finally {
${relaunch ? `  Start-Process -FilePath ${ps(app)}` : ''}
}
`
}

export type Target = {
  asset: string
  /** Turn a verified download in `dir` into what the helper installs. */
  stage(file: string, dir: string): Promise<string>
  /** Why this copy cannot replace itself, or ''. */
  blocked(): string
  helper(swap: Swap): { name: string; text: string; command: (file: string) => string[] }
}

async function run(cmd: string[], problem: string) {
  const child = Bun.spawn(cmd, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true, timeout: 5 * 60_000 })
  if ((await child.exited) !== 0) throw new Refusal(problem)
}

/** How the copy this engine runs from is updated; nothing in development or
 * for a build without a published download. */
export function target(
  platform = process.platform,
  arch = process.arch,
  engine = process.execPath
): Target | undefined {
  if (platform === 'darwin') {
    // A development engine is no bundle: it can fetch and verify, not install.
    const bundle = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(engine)?.[1] ?? ''
    const asset = assetFor(platform, arch, false)
    if (!asset) return
    return {
      asset,
      async stage(file, dir) {
        const out = join(dir, 'app')
        await rm(out, { recursive: true, force: true })
        await run(['/usr/bin/ditto', '-x', '-k', file, out], 'The update could not be unpacked.')
        const staged = join(out, 'Torque.app')
        await run(
          ['/usr/bin/codesign', '--verify', '--deep', '--strict', staged],
          'The update did not pass its signature check.'
        )
        return staged
      },
      blocked() {
        // Gatekeeper runs a quarantined app from a read-only random path.
        if (bundle.includes('/AppTranslocation/'))
          return `Move Torque to Applications, or download the new version from ${downloadPage}`
        try {
          if (!bundle) throw Error('Not an app bundle.')
          accessSync(dirname(bundle), constants.W_OK)
          accessSync(bundle, constants.W_OK)
          return ''
        } catch {
          return `Torque cannot replace itself here. Download the new version from ${downloadPage}`
        }
      },
      helper: (swap) => ({
        name: 'install.sh',
        text: macHelper({ ...swap, bundle }),
        command: (file) => ['/bin/sh', file],
      }),
    }
  }
  if (platform !== 'win32') return
  const dir = win32.dirname(engine)
  const installed = existsSync(win32.join(dir, 'unins000.exe'))
  const asset = assetFor(platform, arch, installed)
  if (!asset) return
  return {
    asset,
    async stage(file, into) {
      if (installed) return file
      const out = win32.join(into, 'app')
      await rm(out, { recursive: true, force: true })
      await run(
        [
          'powershell.exe',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath ${ps(file)} -DestinationPath ${ps(out)} -Force`,
        ],
        'The update could not be unpacked.'
      )
      const staged = win32.join(out, 'Torque')
      if (!['Torque.exe', 'torque-engine.exe'].every((name) => existsSync(win32.join(staged, name))))
        throw new Refusal('The update is incomplete.')
      return staged
    },
    blocked() {
      try {
        accessSync(win32.join(dir, 'Torque.exe'), constants.W_OK)
        accessSync(dir, constants.W_OK)
        return ''
      } catch {
        return `Torque cannot replace itself here. Download the new version from ${downloadPage}`
      }
    },
    helper: (swap) => ({
      name: 'install.ps1',
      // Windows PowerShell 5 reads a script without a BOM in the ANSI code page.
      text: '\ufeff' + windowsHelper({ ...swap, dir, installed }),
      command: (file) => [
        'powershell.exe',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        file,
      ],
    }),
  }
}

async function sha256(file: string) {
  const hash = new Bun.CryptoHasher('sha256')
  for await (const chunk of Bun.file(file).stream()) hash.update(chunk)
  return hash.digest('hex')
}

type Options = {
  /** Torque's data directory: downloads live in `updates/` below it. */
  directory: string
  send: (event: UpdateEvent) => void
  /** What an update on its way changes; empty when nothing is, or nobody said. */
  notes?: (releases: Release[]) => void
  base?: string
  current?: string
  target?: Target
}
export class Updater {
  private base: URL
  private current: string
  private target?: Target
  private root: string
  private running?: Promise<void>
  private ready?: { version: string; staged: string }
  private installing = false
  private clients: number[] = []
  get staged() {
    return !!this.ready
  }
  attach(pids: number[]) {
    this.clients = pids
    if (this.last) this.options.send(JSON.parse(this.last))
  }
  private last = ''
  private noted = false
  private timers: ReturnType<typeof setTimeout>[] = []
  constructor(private options: Options) {
    const override = options.base ?? process.env.TORQUE_UPDATE_URL
    this.base = new URL(override || 'https://trytorque.dev')
    this.current = options.current ?? version
    // A development checkout has no install to replace, unless a server is named.
    this.target = options.target ?? (engineArgs.length && !override ? undefined : target())
    this.root = join(options.directory, 'updates')
  }
  private emit(state: UpdateEvent['state'], version: string, progress = 0, message = '', always = false) {
    const event = { version, state, progress, message }
    const text = JSON.stringify(event)
    if (!always && text === this.last) return
    this.last = text
    this.options.send(event)
  }
  start() {
    const check = () => void this.check().catch(() => {})
    this.timers = [setTimeout(check, 10_000), setInterval(check, 6 * 60 * 60_000)]
    for (const timer of this.timers) timer.unref()
  }
  /** One check at a time. A manual one always answers with an event. */
  check(manual = false) {
    if (this.running) {
      if (manual && this.last) this.options.send(JSON.parse(this.last))
      return this.running
    }
    this.running = this.run(manual).finally(() => {
      this.running = undefined
    })
    return this.running
  }
  // Every download answers 307 to a short-lived address under its release.
  private async locate(file: string, method: 'GET' | 'HEAD') {
    const from = new URL(`download/${file}`, new URL('/', this.base))
    const response = await fetch(from, { method, redirect: 'manual', signal: AbortSignal.timeout(20_000) })
    const location = response.headers.get('location')
    const url = location && [301, 302, 303, 307, 308].includes(response.status) ? new URL(location, from) : undefined
    const tag = url && tagFrom(url.pathname)
    if (!url || !tag || (url.protocol !== 'https:' && url.protocol !== this.base.protocol))
      throw Error('No release found.')
    return { url, tag }
  }
  private async run(manual: boolean) {
    if (this.installing) return
    if (!this.target) {
      if (manual) this.emit('current', this.current, 0, '', true)
      return
    }
    let latest: string
    try {
      latest = (await this.locate('SHA256SUMS', 'HEAD')).tag
    } catch {
      // Being offline is not worth a message unless the user asked.
      if (manual) this.emit('failed', this.current, 0, 'Could not check for updates. Try again later.', true)
      return
    }
    if (!newer(latest, this.current)) {
      this.ready = undefined
      this.note([])
      await this.sweep('')
      this.emit('current', this.current, 0, '', manual)
      return
    }
    if (this.ready?.version === latest) {
      this.emit('ready', latest, 1, '', manual)
      return
    }
    try {
      await this.sweep(`v${latest}`)
      const staged = await this.download(latest, this.target)
      this.ready = { version: latest, staged }
      this.emit('ready', latest, 1, '', manual)
    } catch (err) {
      const message =
        err instanceof Refusal ? err.message : 'The update could not be downloaded. Torque will try again.'
      this.emit('failed', latest, 0, message, manual)
    }
  }
  private note(releases: Release[]) {
    if (!releases.length && !this.noted) return
    this.noted = releases.length > 0
    this.options.notes?.(releases)
  }
  /** What changed between this copy and `latest`. A release from before notes
   * were published has none, and a file that fails any check counts as none:
   * the update installs either way. */
  private async describe(latest: string, expected?: string): Promise<Release[]> {
    if (!expected) return []
    try {
      const notes = await this.locate(notesFile, 'GET')
      if (notes.tag !== latest) return []
      const response = await fetch(notes.url, { signal: AbortSignal.timeout(30_000) })
      if (!response.ok || !response.body) return []
      const hash = new Bun.CryptoHasher('sha256')
      const chunks: Uint8Array[] = []
      let received = 0
      for await (const chunk of response.body) {
        received += chunk.length
        if (received > limits.bytes) return []
        hash.update(chunk)
        chunks.push(chunk)
      }
      if (hash.digest('hex') !== expected) return []
      return between(read(JSON.parse(Buffer.concat(chunks).toString('utf8'))), this.current, latest)
    } catch {
      return []
    }
  }
  // Only the release being fetched keeps its directory.
  private async sweep(keep: string) {
    for (const name of await readdir(this.root).catch((): string[] => []))
      if (name !== keep) await rm(join(this.root, name), { recursive: true, force: true })
  }
  private async download(latest: string, target: Target) {
    const dir = join(this.root, `v${latest}`)
    await mkdir(dir, { recursive: true })
    // The checksums must come from the release that was announced, not from
    // one published a moment later.
    const sums = await this.locate('SHA256SUMS', 'GET')
    if (sums.tag !== latest) throw Error('The release changed during the check.')
    const listed = await fetch(sums.url, { signal: AbortSignal.timeout(30_000) })
    if (!listed.ok) throw Error('No checksums.')
    const checksums = parseSums(await listed.text())
    const expected = checksums[target.asset]
    if (!expected) throw new Refusal('This release has no download for this device.')
    // Said before the download starts, so the banner can tell what is coming.
    this.note(await this.describe(latest, checksums[notesFile]))
    const file = join(dir, target.asset)
    if (!(await Bun.file(file).exists()) || (await sha256(file)) !== expected) {
      this.emit('downloading', latest)
      const asset = await this.locate(target.asset, 'GET')
      if (asset.tag !== latest) throw Error('The release changed during the check.')
      const response = await fetch(asset.url, { signal: AbortSignal.timeout(30 * 60_000) })
      if (!response.ok || !response.body) throw Error('Download failed.')
      const total = Number(response.headers.get('content-length')) || 0
      // An interrupted download leaves only this name behind, never the final one.
      const part = file + '.part'
      const writer = Bun.file(part).writer()
      const hash = new Bun.CryptoHasher('sha256')
      let received = 0
      let shown = 0
      try {
        for await (const chunk of response.body) {
          received += chunk.length
          if (received > 2 ** 30) throw new Refusal('The update is larger than expected.')
          hash.update(chunk)
          writer.write(chunk)
          if (total && Date.now() - shown >= 250) {
            shown = Date.now()
            this.emit('downloading', latest, Math.min(received / total, 1))
          }
        }
      } finally {
        await writer.end()
      }
      if (hash.digest('hex') !== expected) {
        await rm(part, { force: true })
        throw new Refusal('The update did not match its checksum and was discarded.')
      }
      await rename(part, file)
      this.emit('downloading', latest, 1)
    }
    return target.stage(file, dir)
  }
  /** Hand the staged update to a helper that outlives this process, waits for
   * the app to quit, swaps the install and, when asked, opens it again. */
  private async swap(relaunch: boolean) {
    const { target, ready } = this
    if (!target || !ready) throw Error('No update is ready to install.')
    const reason = target.blocked()
    if (reason) throw new Refusal(reason)
    const dir = join(this.root, `v${ready.version}`)
    // The worker's original parent may have exited many windows ago.
    const helper = target.helper({
      pids: [...this.clients, process.pid],
      staged: ready.staged,
      relaunch,
      log: join(dir, 'install.log'),
    })
    const file = join(dir, helper.name)
    await writeFile(file, helper.text, { mode: 0o700 })
    Bun.spawn(helper.command(file), {
      stdio: ['ignore', 'ignore', 'ignore'],
      detached: true,
      windowsHide: true,
    }).unref()
    this.installing = true
  }
  /** Install now. True once the helper waits for the app to quit. */
  async install() {
    if (this.installing) return true
    const version = this.ready?.version ?? this.current
    try {
      await this.swap(true)
    } catch (err) {
      if (!(err instanceof Refusal)) throw err
      this.emit('failed', version, 0, err.message, true)
      return false
    }
    this.emit('installing', version, 1, '', true)
    return true
  }
  /** On a normal quit a ready update is installed without reopening the app. */
  async close() {
    for (const timer of this.timers) clearTimeout(timer)
    if (this.ready && !this.installing) await this.swap(false).catch(() => {})
  }
}
