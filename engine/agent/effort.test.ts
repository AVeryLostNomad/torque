import { expect, test } from 'bun:test'
import type { Effort } from '../types.ts'
import type { DirectRequest, ModelRequest } from './contracts.ts'
import { drive } from './loop/agent.ts'
import { modelEfforts } from './models.ts'
import type { Endpoint } from './models/http.ts'
import { effortsFor, payload } from './models/messages.ts'

async function turn(overrides: Partial<DirectRequest>) {
  const models: string[] = []
  const requests: ModelRequest[] = []
  const empty = async () => ({ tools: [] })
  await drive(
    {
      provider: 'omp',
      model: 'default',
      cwd: '.',
      signal: new AbortController().signal,
      system: '',
      prompt: 'Rename the helper.',
      images: [],
      emit() {},
      approve: async () => false,
      ...overrides,
    },
    async (name) => {
      models.push(name)
      return {
        name,
        context: 32_768,
        complete: async (request) => {
          requests.push(request)
          return { text: 'Done.', calls: [] }
        },
      }
    },
    { workspaceTools: empty, runtimeTools: empty, extensionTools: empty }
  )
  return { model: models[0], effort: requests[0].effort }
}

test('a level chosen beside the model is used with that model, whatever the prompt says', async () => {
  const env = { MODEL_FAST: 'openai/small', MODEL_DEEP: 'openai/large' }
  // Words in the prompt still pick the fast or deep model when nothing was chosen.
  expect(await turn({ env, prompt: 'chillax and rename the helper' })).toEqual({ model: 'openai/small', effort: 'low' })
  expect(await turn({ env, prompt: 'ultrathink about the helper' })).toEqual({ model: 'openai/large', effort: 'high' })
  expect(await turn({ env, effort: 'xhigh', prompt: 'chillax and rename the helper' })).toEqual({
    model: 'default',
    effort: 'xhigh',
  })
  expect(await turn({ env, effort: 'minimal', prompt: 'ultrathink about the helper' })).toEqual({
    model: 'default',
    effort: 'minimal',
  })
  // Nothing chosen and nothing written: the provider keeps its own default.
  expect(await turn({ env, effort: '' })).toEqual({ model: 'default', effort: undefined })
  expect(await turn({ env, prompt: '/think max Rename the helper.' })).toEqual({ model: 'default', effort: 'max' })
})

const endpoint = (id: string, api: Endpoint['api'] = 'chat'): Endpoint => ({
  id,
  api,
  base: 'https://example.invalid/v1',
})
const body = (e: Endpoint, model: string, effort?: Effort) =>
  payload(e, model, {
    system: '',
    messages: [{ role: 'user', text: 'hi' }],
    tools: [],
    signal: new AbortController().signal,
    delta() {},
    effort,
  }).body as Record<string, any>

test('each API lists the levels it takes, lowest first', () => {
  expect(effortsFor(endpoint('openai', 'responses'), 'gpt-5-mini')).toEqual(['minimal', 'low', 'medium', 'high'])
  expect(effortsFor(endpoint('openai', 'responses'), 'gpt-5.4')).toEqual(['low', 'medium', 'high', 'xhigh'])
  expect(effortsFor(endpoint('openai', 'responses'), 'gpt-5.1-codex')).toEqual(['low', 'medium', 'high'])
  expect(effortsFor(endpoint('openai'), 'gpt-4.1')).toEqual([])
  expect(effortsFor(endpoint('groq'), 'openai/gpt-oss-120b')).toEqual([])
  expect(effortsFor(endpoint('anthropic', 'anthropic'), 'claude-opus-4-7')).toEqual([
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ])
  expect(effortsFor(endpoint('anthropic', 'anthropic'), 'claude-opus-4-6')).toEqual(['low', 'medium', 'high', 'max'])
  expect(effortsFor(endpoint('anthropic', 'anthropic'), 'claude-sonnet-4-6')).toEqual(['low', 'medium', 'high'])
  expect(effortsFor(endpoint('anthropic', 'anthropic'), 'claude-haiku-4-5')).toEqual([])
  expect(effortsFor(endpoint('google', 'google'), 'gemini-2.5-pro')).toHaveLength(6)
  expect(effortsFor(endpoint('google', 'google'), 'gemini-3.5-flash')).toEqual(['low', 'medium', 'high'])
  expect(effortsFor(endpoint('openrouter'), 'deepseek/deepseek-v4-flash')).toEqual([
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
  ])
  // A picker only offers OpenRouter levels for models its catalogue says reason.
  expect(modelEfforts('openrouter/unlisted/model')).toEqual([])
  expect(modelEfforts('anthropic/claude-opus-4-7')).toContain('max')
  expect(modelEfforts('default')).toEqual([])
})

test('the level reaches each provider in its own words, and nothing is sent without one', () => {
  expect(body(endpoint('openai', 'responses'), 'gpt-5.4', 'xhigh').reasoning).toEqual({ effort: 'xhigh' })
  expect(body(endpoint('openai'), 'gpt-5-mini', 'minimal').reasoning_effort).toBe('minimal')
  expect(body(endpoint('openrouter'), 'anthropic/claude-sonnet-4.6', 'xhigh').reasoning).toEqual({ effort: 'xhigh' })
  expect(body(endpoint('openrouter'), 'anthropic/claude-sonnet-4.6', 'xhigh').reasoning_effort).toBeUndefined()
  const opus = body(endpoint('anthropic', 'anthropic'), 'claude-opus-4-7', 'max')
  expect([opus.thinking, opus.output_config]).toEqual([{ type: 'adaptive' }, { effort: 'max' }])
  const budget = (effort: Effort) =>
    body(endpoint('google', 'google'), 'gemini-2.5-flash', effort).generationConfig.thinkingConfig.thinkingBudget
  expect((['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const).map(budget)).toEqual([
    512, 1024, 4096, 8192, 16384, 24576,
  ])
  expect(body(endpoint('google', 'google'), 'gemini-3.5-flash', 'low').generationConfig.thinkingConfig).toEqual({
    thinkingLevel: 'LOW',
  })

  // A level written in a prompt that the model lacks becomes the closest it has.
  expect(body(endpoint('anthropic', 'anthropic'), 'claude-sonnet-4-6', 'max').output_config).toEqual({ effort: 'high' })
  expect(body(endpoint('openai', 'responses'), 'gpt-5.4', 'minimal').reasoning).toEqual({ effort: 'low' })
  expect(body(endpoint('openrouter'), 'openai/gpt-5.4', 'max').reasoning).toEqual({ effort: 'xhigh' })

  // No level, or a model without the control: the request is as it always was.
  for (const [e, model] of [
    [endpoint('openai', 'responses'), 'gpt-5.4'],
    [endpoint('openai'), 'gpt-5-mini'],
    [endpoint('openrouter'), 'openai/gpt-5.4'],
    [endpoint('anthropic', 'anthropic'), 'claude-opus-4-7'],
    [endpoint('google', 'google'), 'gemini-2.5-flash'],
  ] as const) {
    const plain = JSON.parse(JSON.stringify(body(e, model)))
    for (const field of ['reasoning', 'reasoning_effort', 'thinking', 'output_config', 'generationConfig'])
      expect(plain[field]).toBeUndefined()
  }
  expect(body(endpoint('groq'), 'openai/gpt-oss-120b', 'high').reasoning_effort).toBeUndefined()
  expect(body(endpoint('anthropic', 'anthropic'), 'claude-haiku-4-5', 'high').thinking).toBeUndefined()
})
