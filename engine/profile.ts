import { randomBytes, createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { cpus, hostname, homedir, totalmem, userInfo } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { Store } from './storage.ts'
import { keyBytes } from './sealed.ts'
import { id, type Hardware, type Identity } from './protocol.ts'
import type { Provider } from './types.ts'
import { configureHarnesses, type HarnessSettings } from './providers/process.ts'
import type { Notifications } from './notify.ts'

const windows = process.platform === 'win32'
const home = homedir()
export const dataDir = resolve(
  process.env.TORQUE_HOME ||
    (windows
      ? join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Torque')
      : process.platform === 'darwin'
        ? join(home, 'Library', 'Application Support', 'Torque')
        : join(home, '.local', 'share', 'torque'))
)
export const localUser = { id: 0, login: userInfo().username }
export const profileKey = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)
// One signed-in GitHub account with what belongs to it alone: its token, the
// hub it is paired with and whether it lets other devices run turns here.
export type Account = { identity: Identity; credential: string; hub: string; deviceKey?: string; accepting: boolean }
/** Keep the stored copy of the active account in step with the settings the
 * engine reads. A profile from before several accounts gets its first entry. */
export function rememberAccount(settings: Settings) {
  const { identity, credential, hub, deviceKey, accepting } = settings
  if (!identity || !credential) return
  const others = (settings.accounts ?? []).filter((account) => account.identity.id !== identity.id)
  settings.accounts = [...others, { identity, credential, hub, deviceKey, accepting }]
}
export type Settings = {
  deviceId: string
  name: string
  accepting: boolean
  provider: Provider
  model: string
  hub: string
  deviceKey?: string
  credential?: string
  identity?: Identity
  apiKeys: Record<string, string>
  clientId: string
  // Which binary and which profile directory each native CLI runs with.
  harness?: HarnessSettings
  // 'auto' (the default) lets a reviewer model pass ordinary tool approvals.
  approvals?: 'auto' | 'ask'
  // The small model that names conversations and makes suggestions; absent
  // while Torque picks the cheapest one on offer.
  assist?: { provider: Provider; model: string }
  // Which alerts this device gives; absent ones keep their defaults, and
  // nothing sounds until `enabled`.
  notifications?: Partial<Notifications>
  // Every signed-in account, the active one included. `identity`, `credential`,
  // `hub`, `deviceKey` and `accepting` above are the active account's.
  accounts?: Account[]
}

// A Finder launch doesn't inherit the user's interactive shell PATH. Only add
// established tool directories, never the project or its node_modules/.bin.
export function configurePath() {
  const extra = [
    join(home, '.local', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.antigravity', 'bin'),
    join(home, '.local', 'share', 'mise', 'shims'),
  ]
  if (windows) extra.push(join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm'))
  else {
    extra.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin')
    for (const parent of [
      join(home, '.local', 'share', 'mise', 'installs', 'node'),
      join(home, '.nvm', 'versions', 'node'),
    ]) {
      if (!existsSync(parent)) continue
      const latest = readdirSync(parent).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]
      if (latest) extra.push(join(parent, latest, 'bin'))
    }
  }
  process.env.PATH = [
    ...new Set([...(process.env.PATH || '').split(delimiter).filter(Boolean), ...extra.filter((p) => existsSync(p))]),
  ].join(delimiter)
}

const credential = { service: 'dev.trytorque.desktop', name: `workspace-${profileKey(dataDir)}` }
export async function localKey() {
  return process.env.TORQUE_LOCAL_KEY || Bun.secrets.get(credential)
}

export type Profile = { directory: string; key: Buffer; store: Store; settings: Settings; hardware: Hardware }
export async function profile(): Promise<Profile> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const file = join(dataDir, 'desktop.sqlite')
  const reading = localKey()
  delete process.env.TORQUE_LOCAL_KEY
  delete process.env.TORQUE_HUB_KEY
  // A development checkout may contain the production hub's Neon variables.
  for (const key of Object.keys(process.env))
    if (/^(?:DATABASE_URL(?:_UNPOOLED)?|NEON_.*|TORQUE_DATABASE_.*|CLOUDFLARE_API_TOKEN)$/i.test(key))
      delete process.env[key]
  let encoded = await reading
  if (!encoded) {
    if (existsSync(file))
      throw Error('The Torque key is missing from your credential store. Restore it to reopen this profile.')
    encoded = randomBytes(32).toString('base64')
    await Bun.secrets.set({ ...credential, value: encoded, persist: 'local' })
  }
  const key = keyBytes(encoded)
  const store = new Store(file, key)
  const known = store.get<Settings>('desktop', 'settings')
  configureHarnesses(known?.harness)
  const settings: Settings = known ?? {
    deviceId: id(),
    name: hostname()
      .replace(/\.local$/i, '')
      .slice(0, 80),
    accepting: false,
    provider: 'omp',
    model: 'default',
    hub: '',
    apiKeys: {},
    clientId: process.env.TORQUE_GITHUB_CLIENT_ID || '',
  }
  if (!known) store.put('desktop', 'settings', settings)
  const cpu = cpus()
  const hardware: Hardware = {
    id: settings.deviceId,
    name: settings.name,
    accepting: settings.accepting,
    os: windows ? 'Windows' : process.platform === 'darwin' ? 'macOS' : process.platform,
    cpu: cpu[0]?.model.slice(0, 256) || process.arch,
    cores: Math.max(cpu.length, 1),
    arch: process.arch,
    memoryGB: Math.round(totalmem() / 2 ** 30),
    gpu: '',
    // The desktop discovers native executables after restoring the workspace.
    providers: ['omp'],
  }
  return { directory: dataDir, key, store, settings, hardware }
}

export async function gpuName() {
  const args = windows
    ? [
        'powershell.exe',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-CimInstance Win32_VideoController).Name -join ', '",
      ]
    : ['/usr/sbin/system_profiler', 'SPDisplaysDataType', '-json']
  if (!Bun.which(args[0])) return ''
  const child = Bun.spawn(args, {
    stdout: 'pipe',
    stderr: 'ignore',
    windowsHide: true,
    signal: AbortSignal.timeout(10_000),
  })
  const output = await new Response(child.stdout).text()
  if ((await child.exited) !== 0) return ''
  if (windows) return output.trim().slice(0, 256)
  const info = JSON.parse(output) as { SPDisplaysDataType: { sppci_model?: string; _name: string }[] }
  return info.SPDisplaysDataType.map((d) => d.sppci_model || d._name)
    .join(', ')
    .slice(0, 256)
}
