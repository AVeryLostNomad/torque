import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import type { HarnessId, HarnessRequest, ModelRow } from '../types.ts'
import { publicSetting } from '../agent/roles.ts'
import { efforts } from '../protocol.ts'

// Only the native CLI wire formats cross this boundary. Never evaluate output or
// interpret an agent's text as a protocol message.
export type Frame = Record<string, any>
export type Send = (frame: Frame) => void
export type Protocol = {
  start?: (send: Send) => void
  // A turn ends with an empty list, discovery with the harness's models.
  receive: (message: Frame, send: Send) => Promise<ModelRow[] | void>
  cancel?: () => Frame | undefined
}
// CLI output is another program's data: keep only bounded strings.
export const bounded = (value: unknown, limit = 200) => (typeof value === 'string' ? value.trim().slice(0, limit) : '')
// Antigravity calls its fifth level Extra.
const effortNames: Record<string, string> = { extra: 'xhigh' }
/** A CLI's word for a reasoning level as one of ours, '' when it is none. */
export function effortLevel(value: unknown) {
  const word = typeof value === 'string' ? value.trim().toLowerCase() : ''
  const level = effortNames[word] ?? word
  return (efforts as readonly string[]).includes(level) ? level : ''
}
export function modelRow(
  id: unknown,
  name?: unknown,
  detail?: unknown,
  levels?: unknown,
  standard?: unknown
): ModelRow | undefined {
  if (typeof id !== 'string' || !id || id.length > 640) return
  const offered = new Set(Array.isArray(levels) ? levels.map(effortLevel) : [])
  const listed = efforts.filter((level) => offered.has(level))
  const effort = effortLevel(standard)
  return {
    id,
    name: bounded(name) || id,
    detail: bounded(detail, 400),
    efforts: listed,
    effort: offered.has(effort) ? effort : '',
  }
}

/** A row as another device is told it. A version from before ways of working
 * refuses a whole list that names an effort it does not know, so those travel
 * beside the levels, in `modes`. */
export type PeerRow = ModelRow & { modes: string[] }
export function peerRow({ efforts: all, ...row }: ModelRow): PeerRow {
  const levels = all.filter((word) => effortLevel(word) === word)
  return { ...row, efforts: levels, modes: all.filter((word) => !levels.includes(word)) }
}

const windows = process.platform === 'win32'
const home = homedir()
const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
const directories = [
  ...(process.env.PATH || '').split(delimiter).filter(isAbsolute),
  join(home, '.local', 'bin'),
  join(home, '.bun', 'bin'),
  join(home, '.cargo', 'bin'),
  ...(windows
    ? [
        join(local, 'agy', 'bin'),
        join(local, 'Microsoft', 'WinGet', 'Links'),
        join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm'),
        join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs'),
      ]
    : [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/Applications/Codex.app/Contents/Resources',
        join(home, 'Applications/Codex.app/Contents/Resources'),
      ]),
]
function searchPath() {
  return [...new Set([...directories, ...(process.env.PATH || '').split(delimiter).filter(isAbsolute)])].join(delimiter)
}

export type HarnessSettings = Partial<Record<HarnessId, { binary?: string; profile?: string }>>
// The variable each CLI reads its configuration directory from. Antigravity
// keeps settings under ~/.gemini and credentials in the OS keyring, with no
// documented override, so it has no profiles.
export const profileVariable: Record<HarnessId, string> = {
  codex: 'CODEX_HOME',
  claude: 'CLAUDE_CONFIG_DIR',
  agy: '',
}
let chosen: HarnessSettings = {}
// One engine process serves one settings file: every spawn reads the choice here.
export function configureHarnesses(settings: HarnessSettings = {}) {
  chosen = settings
}
export function executable(path: string) {
  if (!isAbsolute(path)) return false
  try {
    if (!statSync(path).isFile()) return false
    // Windows has no execute bit, and arguments never go through a .cmd shim.
    if (windows) return /\.exe$/i.test(path)
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}
export function harnessEnv(provider: HarnessId): Record<string, string> {
  const name = profileVariable[provider]
  const profile = chosen[provider]?.profile
  return name && profile ? { [name]: profile } : {}
}

export function command(provider: HarnessId): string[] | undefined {
  // A chosen binary that was since removed falls back to discovery; the
  // settings show both paths.
  const custom = chosen[provider]?.binary
  if (custom && executable(custom)) return [custom]
  const path = Bun.which(windows ? `${provider}.exe` : provider, { PATH: searchPath() })
  if (path && isAbsolute(path)) return [path]
  if (!windows || provider === 'agy') return
  // Don't pass arguments through a .cmd shim. Launch the installed entry point directly.
  const entry = {
    codex: '@openai/codex/bin/codex.js',
    claude: '@anthropic-ai/claude-code/cli.js',
  }[provider]
  for (const dir of directories) {
    const root = join(dir, 'node_modules')
    const native = join(root, '@anthropic-ai/claude-code/bin/claude.exe')
    if (provider === 'claude' && existsSync(native)) return [native]
    const script = join(root, entry)
    if (!existsSync(script)) continue
    const runtime = Bun.which('node.exe', { PATH: searchPath() })
    if (runtime) return [runtime, script]
  }
}

export const setup = {
  codex: 'Install or update Codex CLI and run `codex login` with your ChatGPT account.',
  claude: 'Install or update Claude Code and run `claude auth login`.',
  agy: 'Install or update Antigravity CLI (agy acp) and sign in with `agy`.',
}

export function redact(text: string, req?: Partial<Pick<HarnessRequest, 'env' | 'mcp'>>) {
  if (!req) return text
  for (const [name, value] of [...Object.entries(req.env || {}), ...Object.entries(req.mcp?.env || {})]) {
    if (value && !publicSetting(name) && text.includes(value)) text = text.replaceAll(value, '[redacted]')
  }
  return text
}

async function terminate(proc: Bun.Subprocess, cancelled: boolean) {
  // Give the protocol a bounded opportunity to cancel tools and disconnect MCP.
  if (proc.exitCode === null && !proc.signalCode) await Promise.race([proc.exited, Bun.sleep(cancelled ? 200 : 500)])
  if (windows && proc.exitCode === null && !proc.signalCode) {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    if (existsSync(taskkill)) {
      const killer = Bun.spawn([taskkill, '/PID', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: 2000,
      })
      await killer.exited
    }
  } else if (!windows) {
    // The process group can survive its leader, e.g. a hung stdio server.
    try {
      process.kill(-proc.pid, 'SIGKILL')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
    }
  }
  if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL')
  await proc.exited
}

export function childEnv(extra?: Record<string, string>) {
  return { ...process.env, PATH: searchPath(), ...extra }
}

export async function communicate(
  cmd: string[],
  cwd: string,
  wire: Protocol,
  req?: HarnessRequest,
  env?: Record<string, string>
): Promise<ModelRow[]> {
  req?.signal.throwIfAborted()
  const proc = Bun.spawn(cmd, {
    cwd,
    env: childEnv({ ...req?.env, ...env }),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: !windows,
  })
  const stop = Promise.withResolvers<never>()
  const abort = () => stop.reject(new DOMException('Cancelled', 'AbortError'))
  req?.signal.addEventListener('abort', abort, { once: true })
  const timeout = () => stop.reject(new Error(`${cmd[0]} stopped responding`))
  const deadline = setTimeout(timeout, req ? 2 * 60 * 60_000 : 15_000)
  let idle = setTimeout(timeout, 90_000)
  let finished = false
  let stderr = ''
  const errors = (async () => {
    const decoder = new TextDecoder()
    for await (const chunk of proc.stderr) stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-4096)
  })().catch(stop.reject)
  const send: Send = (frame) => {
    if (finished) return
    // Steering also writes from outside the read loop. A broken pipe on
    // either path must end the session and release every outstanding draft.
    try {
      proc.stdin.write(JSON.stringify(frame) + '\n')
      const flush = proc.stdin.flush()
      if (typeof flush !== 'number') void flush.catch(stop.reject)
    } catch (error) {
      stop.reject(error)
    }
  }
  async function read() {
    wire.start?.(send)
    const decoder = new TextDecoder()
    let pending = ''
    async function line(raw: string) {
      if (!raw.trim()) return
      let frame: Frame
      try {
        frame = JSON.parse(raw)
      } catch {
        throw new Error('Unexpected CLI output; update the installed CLI.')
      }
      clearTimeout(idle)
      idle = setTimeout(timeout, 10 * 60_000)
      return wire.receive(frame, send)
    }
    for await (const chunk of proc.stdout) {
      if (finished) break
      const text = decoder.decode(chunk, { stream: true })
      let offset = 0
      // Only scan new bytes: image frames can span thousands of pipe reads.
      for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', offset)) {
        const result = await line(pending + text.slice(offset, end))
        if (result) return result
        if (finished) break
        pending = ''
        offset = end + 1
      }
      pending += text.slice(offset)
      if (pending.length > 64 * 1024 * 1024) throw new Error('CLI frame exceeded 64 MiB')
    }
    if (!finished && pending) {
      const result = await line(pending + decoder.decode())
      if (result) return result
    }
    await Promise.race([errors, Bun.sleep(100)])
    throw new Error(`CLI closed before completing the request${stderr.trim() ? ': ' + stderr.trim() : ''}`)
  }
  let success = false
  try {
    const result = await Promise.race([read(), stop.promise])
    success = true
    return result
  } finally {
    finished = true
    req?.nativeSteering?.close()
    req?.signal.removeEventListener('abort', abort)
    clearTimeout(deadline)
    clearTimeout(idle)
    const cancel = !success && wire.cancel?.()
    try {
      if (cancel && proc.exitCode === null) proc.stdin.write(JSON.stringify(cancel) + '\n')
      await Promise.race([Promise.resolve(proc.stdin.end()), Bun.sleep(100)])
    } catch (e) {
      if (!['EPIPE', 'EBADF'].includes((e as NodeJS.ErrnoException).code || '')) throw e
    } finally {
      await terminate(proc, !success)
    }
  }
}
