import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HarnessRequest, Provider } from '../types.ts'
import type { DirectRequest } from '../agent/contracts.ts'
import { listModels } from '../agent/models.ts'
import { runAgent } from '../agent/run.ts'
import { acp } from './acp.ts'
import { claude } from './claude.ts'
import { codex } from './codex.ts'
import { command, communicate, redact, setup } from './process.ts'

export async function providers(): Promise<Provider[]> {
  // 'omp' is the stable on-disk and wire ID for Torque's built-in agent.
  return ['omp', ...(['codex', 'claude', 'agy'] as const).filter((p) => command(p))]
}

async function invoke(provider: Exclude<Provider, 'omp'>, cmd: string[], req?: HarnessRequest) {
  const temp = !req ? await mkdtemp(join(tmpdir(), 'torque-agent-')) : undefined
  const cwd = req?.cwd ?? temp!
  const model = req?.model && req.model !== 'default' ? [`--model=${req.model}`] : []
  try {
    switch (provider) {
      case 'codex':
        return await communicate([...cmd, 'app-server'], cwd, codex(req), req)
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
            '--no-session-persistence',
            '--strict-mcp-config',
            '--setting-sources',
            'user',
            '--permission-mode',
            'default',
            '--permission-prompt-tool',
            'stdio',
            ...model,
          ],
          cwd,
          claude(req),
          req
        )
      case 'agy':
        return await communicate([...cmd, 'acp'], cwd, acp(cwd, req), req)
    }
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 3 })
  }
}

export async function models(provider: Provider, env: Record<string, string> = {}): Promise<string[]> {
  if (provider === 'omp') return listModels(env)
  const cmd = command(provider)
  if (!cmd) return ['default']
  // Discovery is optional: offline, signed-out and older clients can still
  // pass an explicit selector, with the native failure surfaced on run.
  const rows = await invoke(provider, cmd).catch(() => [])
  return [...new Set(['default', ...rows.filter((m) => typeof m === 'string' && m)])]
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
