import { expect, test } from 'bun:test'
import { Assist, assistModel, assistNotice, jsonAnswer, titleFrom, type Catalog, type Choice } from './assist.ts'
import type { ModelRow } from './types.ts'

const row = (id: string): ModelRow => ({ id, name: id, detail: '', efforts: [], effort: '' })
const nothing: Catalog = { openRouter: async () => [], standard: async () => '', harness: () => [] }
const clis: Catalog = {
  ...nothing,
  harness: (id) =>
    id === 'codex'
      ? ['default', 'gpt-6.3-astra', 'gpt-6-luna', 'gpt-5.6-luna'].map(row)
      : id === 'claude'
        ? ['default', 'claude-opus-5-5', 'claude-haiku-4-5-20251001'].map(row)
        : [],
}

test('the model chosen in Settings is used as it is', async () => {
  const chosen: Choice = { provider: 'claude', model: 'claude-opus-5-5' }
  expect(await assistModel({ OPENROUTER_API_KEY: 'k' }, chosen, clis)).toEqual(chosen)
})

test('without a choice, the cheapest small model on offer is picked', async () => {
  const priced = {
    ...clis,
    openRouter: async () => [
      { id: 'anthropic/claude-haiku-4.5', price: 6 },
      { id: 'deepseek/deepseek-v4-flash', price: 1 },
    ],
  }
  // A key for OpenRouter: its cheapest model of the first preferred family.
  expect(await assistModel({ OPENROUTER_API_KEY: 'k' }, undefined, priced)).toEqual({
    provider: 'omp',
    model: 'openrouter/deepseek/deepseek-v4-flash',
  })
  // The fast role, then a CLI's small model: Luna before Haiku.
  expect(await assistModel({ MODEL_FAST: 'groq/small' }, undefined, clis)).toEqual({
    provider: 'omp',
    model: 'groq/small',
  })
  expect(await assistModel({}, undefined, clis)).toEqual({ provider: 'codex', model: 'gpt-6-luna' })
  const claudeOnly = { ...clis, harness: (id: string) => (id === 'claude' ? clis.harness('claude') : []) }
  expect(await assistModel({}, undefined, claudeOnly)).toEqual({
    provider: 'claude',
    model: 'claude-haiku-4-5-20251001',
  })
  // Nothing small anywhere: whatever the built-in agent would run, else none.
  const standard = { ...nothing, standard: async () => 'ollama/qwen' }
  expect(await assistModel({}, undefined, standard)).toEqual({ provider: 'omp', model: 'ollama/qwen' })
  expect(await assistModel({}, undefined, nothing)).toBeUndefined()
})

test('a question is answered by the model in force, and choosing again follows the settings', async () => {
  let chosen: Choice | undefined
  const asked: string[] = []
  const assist = new Assist(
    () => ({}),
    () => chosen,
    clis,
    async (choice, question) => {
      asked.push(`${choice.provider}:${choice.model}:${question.prompt}`)
      return '  Fix the relay  \n'
    }
  )
  expect(await assist.ask({ system: 's', prompt: 'one' })).toBe('Fix the relay')
  chosen = { provider: 'claude', model: 'claude-haiku-4-5-20251001' }
  // Kept until told that something changed.
  await assist.ask({ system: 's', prompt: 'two' })
  assist.forget()
  await assist.ask({ system: 's', prompt: 'three' })
  expect(asked).toEqual([
    'codex:gpt-6-luna:one',
    'codex:gpt-6-luna:two',
    'claude:claude-haiku-4-5-20251001:three',
  ])
})

test('no model, a slow model and a cancelled question all fail instead of hanging', async () => {
  const none = new Assist(
    () => ({}),
    () => undefined,
    nothing
  )
  await expect(none.ask({ system: 's', prompt: 'p' })).rejects.toThrow(assistNotice)
  const never = () => new Promise<string>(() => {})
  const slow = new Assist(
    () => ({}),
    () => undefined,
    clis,
    never,
    20
  )
  await expect(slow.ask({ system: 's', prompt: 'p' })).rejects.toThrow()
  const stopped = new AbortController()
  const waiting = new Assist(
    () => ({}),
    () => undefined,
    clis,
    never
  ).ask({ system: 's', prompt: 'p' }, stopped.signal)
  stopped.abort()
  await expect(waiting).rejects.toThrow()
})

test('a name is one short line without quotes or a full stop', () => {
  expect(titleFrom('"Fix flaky relay reconnect test."\n\nThis names the task.')).toBe('Fix flaky relay reconnect test')
  expect(titleFrom('**Port the parser to Rust**')).toBe('Port the parser to Rust')
  expect(titleFrom('  ')).toBe('')
  expect(titleFrom('x'.repeat(90))).toBe('')
})

test('the object is read out of a fenced or wordy answer', () => {
  expect(jsonAnswer('Sure:\n```json\n{"command":"ls -la"}\n```')).toEqual({ command: 'ls -la' })
  expect(jsonAnswer('no object here')).toBeUndefined()
  expect(jsonAnswer('{broken')).toBeUndefined()
})
