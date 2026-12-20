import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { Harness, HarnessId } from '../types.ts'
import { codexAccount } from './codex.ts'
import {
  bounded,
  childEnv,
  command,
  communicate,
  executable,
  harnessEnv,
  profileVariable,
  type HarnessSettings,
} from './process.ts'

export const harnessIds = ['codex', 'claude', 'agy'] as const
export const harnessTitle: Record<HarnessId, string> = { codex: 'Codex', claude: 'Claude', agy: 'Antigravity' }
// A profile is a sibling of the default directory, `~/.claude-work`, holding
// one of the files the CLI itself writes there. Other tools use the same
// prefix (`~/.claude-code-gui`), and `~/.claude.json` is a file.
const layout: Partial<Record<HarnessId, { dir: string; markers: string[] }>> = {
  claude: { dir: '.claude', markers: ['settings.json', '.claude.json', '.credentials.json'] },
  codex: { dir: '.codex', markers: ['config.toml', 'auth.json'] },
}
const login: Record<HarnessId, string[]> = { codex: ['login'], claude: ['auth', 'login'], agy: ['login'] }

function directory(path: string) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export function profiles(id: HarnessId, saved = '', home = homedir()): Harness['profiles'] {
  const kind = layout[id]
  if (!kind) return []
  const prefix = kind.dir + '-'
  const found = [{ path: join(home, kind.dir), label: 'Default' }]
  let names: string[] = []
  try {
    names = readdirSync(home)
  } catch {
    // An unreadable home directory still has its default profile.
  }
  for (const name of names.sort()) {
    if (!name.startsWith(prefix)) continue
    const path = join(home, name)
    if (kind.markers.some((file) => existsSync(join(path, file))))
      found.push({ path, label: name.slice(prefix.length) })
  }
  if (saved && !found.some((p) => p.path === saved)) {
    const name = basename(saved)
    found.push({ path: saved, label: name.startsWith(prefix) ? name.slice(prefix.length) : name })
  }
  return found
}

// What the settings accept for one harness. '' clears either choice.
export function harnessChoice(id: HarnessId, binary: string, profile: string) {
  if (binary && !executable(binary)) throw Error(`Choose the ${harnessTitle[id]} executable file.`)
  if (profile && !profileVariable[id]) profile = ''
  if (profile && (!isAbsolute(profile) || !directory(profile)))
    throw Error(`Choose an existing ${harnessTitle[id]} profile folder.`)
  return { binary: binary || undefined, profile: profile ? resolve(profile) : undefined }
}

type Known = { version: string; account: string; turn: number }
const known: Record<HarnessId, Known> = {
  codex: { version: '', account: '', turn: 0 },
  claude: { version: '', account: '', turn: 0 },
  agy: { version: '', account: '', turn: 0 },
}

export function harnesses(settings: HarnessSettings = {}): Harness[] {
  return harnessIds.map((id) => {
    const cmd = command(id)
    const saved = settings[id]
    return {
      id,
      installed: !!cmd,
      // On Windows a script entry point runs under node: name the CLI.
      binary: cmd?.at(-1) ?? '',
      customBinary: saved?.binary ?? '',
      profile: saved?.profile ?? '',
      profiles: profiles(id, saved?.profile),
      profileVariable: profileVariable[id],
      version: known[id].version,
      account: known[id].account,
    }
  })
}

async function output(cmd: string[], id: HarnessId) {
  const child = Bun.spawn(cmd, {
    cwd: tmpdir(),
    env: childEnv(harnessEnv(id)),
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    timeout: 10_000,
  })
  const text = await new Response(child.stdout).text()
  return (await child.exited) === 0 ? text : ''
}

async function account(cmd: string[], id: HarnessId) {
  if (id === 'claude') {
    const status = JSON.parse((await output([...cmd, 'auth', 'status', '--json'], id)) || '{}')
    return status.loggedIn ? bounded(status.email || status.orgName) : ''
  }
  let name = ''
  if (id === 'codex')
    await communicate(
      [...cmd, 'app-server'],
      tmpdir(),
      codexAccount((found) => (name = found)),
      undefined,
      harnessEnv(id)
    )
  return name
}

// Forget what was learned about a harness and ask its CLI again. A choice
// made while this runs starts a newer probe, whose answer wins.
export async function probe(id: HarnessId) {
  const turn = known[id].turn + 1
  known[id] = { version: '', account: '', turn }
  const cmd = command(id)
  if (!cmd) return
  const [version, name] = await Promise.all([
    output([...cmd, '--version'], id).catch(() => ''),
    account(cmd, id).catch(() => ''),
  ])
  if (known[id].turn !== turn) return
  known[id].version = version.match(/\d+(?:\.\d+)+[\w.+-]*/)?.[0].slice(0, 64) ?? ''
  known[id].account ||= name
}

// Claude's model discovery names the account as well.
export function sawAccount(id: HarnessId, name: string) {
  if (name) known[id].account = name
}

const signingIn: Partial<Record<HarnessId, Bun.Subprocess>> = {}
// Both spellings a CLI uses when it has already tried the default browser.
const opensBrowser = /(?:open|launch)(?:ing|ed|es|s)?\b.{0,40}\bbrowser|\bbrowser\b.{0,40}\b(?:open|launch)/i

/** Run the CLI's own sign-in for the chosen binary and profile. Its output can
 * hold one-time codes: only an address the CLI wants opened leaves here. */
export function signIn(id: HarnessId, browse: (url: string) => void): Promise<boolean | undefined> {
  const cmd = command(id)
  if (!cmd) throw Error(`${harnessTitle[id]} is not installed on this device.`)
  signingIn[id]?.kill()
  const child = Bun.spawn([...cmd, ...login[id]], {
    cwd: tmpdir(),
    env: childEnv(harnessEnv(id)),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 10 * 60_000,
  })
  signingIn[id] = child
  let seen = ''
  let sent = false
  const watch = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) {
      if (sent) continue
      seen = (seen + decoder.decode(chunk, { stream: true })).slice(-8192)
      // A complete address: the rest of it may still be in the pipe.
      const url = seen.match(/https:\/\/\S+(?=\s)/)?.[0]
      if (!url) continue
      sent = true
      if (!opensBrowser.test(seen) && url.length <= 4096) browse(url)
    }
  }
  return Promise.all([child.exited, watch(child.stdout).catch(() => {}), watch(child.stderr).catch(() => {})]).then(
    ([code]) => {
      // A newer attempt replaced this one and reports for itself.
      if (signingIn[id] !== child) return
      delete signingIn[id]
      return code === 0
    }
  )
}

export function stopSignIns() {
  for (const id of harnessIds) signingIn[id]?.kill()
}
