import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HarnessId, HarnessRequest, ModelRow, Provider } from '../types.ts'
import type { DirectRequest } from '../agent/contracts.ts'
import { listModels, modelEfforts } from '../agent/models.ts'
import { runAgent } from '../agent/run.ts'
import { acp } from './acp.ts'
import { claude, claudeUsage } from './claude.ts'
import { codex, codexLimits } from './codex.ts'
import { command, communicate, harnessEnv, redact, setup, type Frame } from './process.ts'
import { sawAccount } from './harness.ts'

export async function providers(): Promise<Provider[]> {
  // 'omp' is the stable on-disk and wire ID for Torque's built-in agent.
  return ['omp', ...(['codex', 'claude', 'agy'] as const).filter((p) => command(p))]
}

// Without a request this lists the harness's models, or with `limits` asks it
// for the subscription's limits instead.
async function invoke(provider: HarnessId, cmd: string[], req?: HarnessRequest, limits?: (answer: Frame) => void) {
  const temp = !req ? await mkdtemp(join(tmpdir(), 'torque-agent-')) : undefined
  const cwd = req?.cwd ?? temp!
  const model = req?.model && req.model !== 'default' ? [`--model=${req.model}`] : []
  const effort = req?.effort ? ['--effort', req.effort] : []
  // The chosen profile applies to turns and to discovery alike.
  const env = harnessEnv(provider)
  try {
    switch (provider) {
      case 'codex':
        return await communicate([...cmd, 'app-server'], cwd, limits ? codexLimits(limits) : codex(req), req, env)
      case 'claude':
        return await communicate(
          [
            ...cmd,
            '--print',
            '--verbose',
            '--output-format',
            'stream-json',
            '--input-format',
            'stream-json',
            '--include-partial-messages',
            ...(req?.nativeSteering ? ['--replay-user-messages'] : []),
            '--no-session-persistence',
            '--strict-mcp-config',
            '--setting-sources',
            'user',
            '--permission-mode',
            'default',
            '--permission-prompt-tool',
            'stdio',
            ...model,
            ...effort,
          ],
          cwd,
          limits ? claudeUsage(limits) : claude(req, (name) => sawAccount('claude', name)),
          req,
          env
        )
      case 'agy':
        return await communicate([...cmd, 'acp'], cwd, acp(cwd, req), req, env)
    }
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 3 })
  }
}

/** What the signed-in CLI answers about its subscription's limits, in its own
 * shape; nothing when it is not installed. Antigravity's protocol has no such
 * reading. */
export async function limits(provider: 'codex' | 'claude'): Promise<Frame | undefined> {
  const cmd = command(provider)
  let answer: Frame | undefined
  if (cmd) await invoke(provider, cmd, undefined, (found) => (answer = found))
  return answer
}

export async function models(provider: Provider, env: Record<string, string> = {}): Promise<ModelRow[]> {
  const cmd = provider === 'omp' ? undefined : command(provider)
  // Discovery is optional: offline, signed-out and older clients can still
  // pass an explicit selector, with the native failure surfaced on run.
  const listed =
    provider === 'omp'
      ? (await listModels(env)).map((id) => ({ id, name: id, detail: '', efforts: modelEfforts(id), effort: '' }))
      : cmd
        ? await invoke(provider, cmd).catch(() => [])
        : []
  // `default` is always offered, first, under the name the harness gave it.
  const rows = new Map<string, ModelRow>([
    ['default', { id: 'default', name: 'Default', detail: '', efforts: [], effort: '' }],
  ])
  for (const row of listed) if (row.id === 'default' ? provider !== 'omp' : !rows.has(row.id)) rows.set(row.id, row)
  return [...rows.values()]
}

export async function run(req: HarnessRequest | (DirectRequest & { provider: 'omp' })): Promise<void> {
  req.signal.throwIfAborted()
  if (req.provider === 'omp') return runAgent(req)
  try {
    const cmd = command(req.provider)
    if (!cmd) throw new Error(`${req.provider} not found on this device.`)
    await invoke(req.provider, cmd, req)
  } catch (e) {
    req.signal.throwIfAborted()
    const message = redact(e instanceof Error ? e.message : String(e), req)
      .replace(
        /(bearer\s+|(?:api[_-]?key|token|authorization)["']?\s*[:=]\s*["']?(?:bearer\s+)?)([^"'\s,]+)/gi,
        '$1[redacted]'
      )
      .replace(/\bsk-[\w-]{12,}/g, '[redacted]')
    const help =
      /auth|log[ -]?in|sign[ -]?in|credentials|api.?key|token|401|403|account|CLI closed|update|unknown (option|command|flag)|not found|no model/i.test(
        message
      )
    throw new Error(`${req.provider}: ${message}${help ? ` ${setup[req.provider]}` : ''}`)
  }
}
