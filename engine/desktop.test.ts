import { afterEach, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Desktop } from './desktop.ts'
import { Guard } from './guard.ts'
import type { Profile, Settings } from './profile.ts'
import { id } from './protocol.ts'
import { Store } from './storage.ts'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})
// A signed-out device with nothing installed that it would ask about itself.
async function desktop(apiKeys: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'torque-desktop-'))
  const key = randomBytes(32)
  const store = new Store(join(directory, 'desktop.sqlite'), key)
  const deviceId = id()
  const settings: Settings = {
    deviceId,
    name: 'Bench',
    accepting: false,
    provider: 'omp',
    model: 'default',
    hub: '',
    apiKeys,
    clientId: '',
  }
  const hardware = {
    id: deviceId,
    name: 'Bench',
    accepting: false,
    os: 'macOS',
    arch: 'arm64',
    cpu: 'Test',
    cores: 1,
    memoryGB: 1,
    gpu: 'None',
    providers: ['omp' as const],
  }
  const profile: Profile = { directory, key, store, settings, hardware }
  const states: Record<string, unknown>[] = []
  const errors: unknown[] = []
  const sources = {
    openRouter: async () => [{ id: 'deepseek/deepseek-v4-flash', price: 1 }],
    standard: async () => '',
  }
  const guard = new Guard(
    () => profile.settings.apiKeys,
    async () => '',
    sources
  )
  const app = new Desktop(
    profile,
    (event, fields) => {
      if (event === 'state') states.push(fields)
      if (event === 'error') errors.push(fields.message)
    },
    { guard, offline: true }
  )
  cleanup.push(async () => {
    await app.close()
    rmSync(directory, { recursive: true, force: true })
  })
  await app.start()
  const settled = async (ok: (state: Record<string, unknown>) => boolean) => {
    for (let turn = 0; turn < 50 && !ok(states.at(-1)!); turn++) await Promise.resolve()
    return states.at(-1)!
  }
  return { app, states, errors, profile, settled }
}

test('approvals are automatic until turned off, and the choice is saved', async () => {
  const { app, states, profile, errors } = await desktop()
  expect(states.at(-1)).toMatchObject({ approvals: 'auto', guardModel: '' })
  await app.execute({ op: 'approvals', mode: 'ask' })
  expect(states.at(-1)?.approvals).toBe('ask')
  expect(profile.store.get<Settings>('desktop', 'settings')?.approvals).toBe('ask')
  await app.execute({ op: 'approvals', mode: 'auto' })
  expect(states.at(-1)?.approvals).toBe('auto')
  await expect(app.execute({ op: 'approvals', mode: 'never' })).rejects.toThrow()
  expect(profile.settings.approvals).toBe('auto')
  expect(errors).toEqual([])
})

test('the reviewer model follows the saved providers and the guard role', async () => {
  const { app, settled } = await desktop()
  await app.execute({ op: 'apiKey', name: 'OPENROUTER_API_KEY', value: 'sk-or-v1-0123456789abcdef' })
  expect((await settled((s) => s.guardModel !== '')).guardModel).toBe('openrouter/deepseek/deepseek-v4-flash')
  await app.execute({ op: 'apiKey', name: 'MODEL_GUARD', value: 'groq/openai/gpt-oss-20b' })
  const chosen = await settled((s) => s.guardModel === 'groq/openai/gpt-oss-20b')
  expect(chosen.guardModel).toBe('groq/openai/gpt-oss-20b')
  expect(chosen.roles).toEqual([{ role: 'guard', model: 'groq/openai/gpt-oss-20b' }])
  // A role names a provider, like every other one.
  await expect(app.execute({ op: 'apiKey', name: 'MODEL_GUARD', value: 'deepseek' })).rejects.toThrow('provider/model')
  await app.execute({ op: 'disconnect', id: 'openrouter' })
  await app.execute({ op: 'apiKey', name: 'MODEL_GUARD', value: '' })
  expect((await settled((s) => s.guardModel === '')).guardModel).toBe('')
})
