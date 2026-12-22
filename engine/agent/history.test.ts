import { expect, test } from 'bun:test'
import type { Message } from '../protocol.ts'
import type { Activity, HarnessRequest } from '../types.ts'
import { harnessPrompt, history } from './history.ts'

function conversation() {
  const messages = new Map<string, Message>()
  let head = ''
  return {
    messages,
    append(role: Message['role'], text: string, parts: Activity[] = [], state: Message['state'] = 'done') {
      const id = `message-${messages.size}`
      messages.set(id, {
        kind: 'message',
        id,
        role,
        parent: head,
        author: 'Ada',
        userId: 1,
        at: 0,
        device: 'd',
        deviceName: 'Mac',
        provider: 'omp',
        model: 'default',
        state,
        parts: [{ kind: 'text', text }, ...parts],
      })
      head = id
      return id
    },
    request(provider: HarnessRequest['provider'], model: string) {
      const events: Activity[] = []
      const input = {
        provider,
        model,
        system: 'Work in Torque.',
        prompt: 'Current request: 答えてください.',
        images: [{ mime: 'image/png', base64: 'aGVsbG8=' }],
        emit: (event: Activity) => events.push(event),
      }
      const prompt = harnessPrompt(history(messages, head, false), input)
      return { events, prompt }
    },
  }
}

test('external prompts retain fitting history across many turns and quote only prior messages', () => {
  const chat = conversation()
  const first = 'Original plan: ' + 'a'.repeat(120_000)
  chat.append('user', first)
  for (let i = 0; i < 90; i++) {
    chat.append('assistant', `Answer ${i}`)
    chat.append('user', `Next ${i}`)
  }
  const { prompt, events } = chat.request('codex', 'gpt-5.4')
  expect(prompt).toContain(`[user · Ada · Torque on Mac]\n${first}\n\n[assistant · Ada · Torque on Mac]\nAnswer 0`)
  expect(prompt).toEndWith('Next 89\n\nCurrent user request:\nCurrent request: 答えてください.')
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ kind: 'status', title: 'Context' })
  expect(events[0].text).toContain('/ 1,000,000 tokens')
  expect(events[0].text).not.toContain('compacted')
})

test('compaction is a model-sized, UTF-8-safe view preserving intent, guidance, handles and recent turns', () => {
  const chat = conversation()
  chat.append('user', 'Build the bilingual editor.')
  const screenshot = chat.append('assistant', 'Started.', [
    { kind: 'status', title: 'Guidance', text: 'User guidance: Leave the menu alone.' },
    { kind: 'image', text: '', image: { mime: 'image/png', base64: 'cHJpdmF0ZQ==' } },
  ])
  const wide = '界𐐀'.repeat(14_000)
  chat.append('user', `Translate ${wide}`)
  chat.append('assistant', 'Finished the translation.')
  chat.append('user', 'What remains?')
  chat.append('assistant', 'Review the settings screen.')
  const { prompt, events } = chat.request('omp', 'ollama/local')
  expect(events[0].text).toContain('/ 32,768 tokens · 2 earlier turns compacted')
  expect(prompt).toContain('Build the bilingual editor.')
  expect(prompt).toContain('User guidance: Leave the menu alone.')
  expect(prompt).toContain(`torque_history_image · message ${screenshot}]`)
  expect(prompt).not.toContain('cHJpdmF0ZQ==')
  expect(prompt).toContain('[user · Ada · Torque on Mac]\nWhat remains?')
  expect(prompt).toContain('[assistant · Ada · Torque on Mac]\nReview the settings screen.')
  expect(prompt).toEndWith('Current request: 答えてください.')
  expect(prompt.split('Current request:')).toHaveLength(2)
  expect(Buffer.from(prompt).toString()).toBe(prompt)
  expect(Buffer.byteLength(prompt) / 3 + 1600).toBeLessThan(32_768 * 0.75)
  // Reusing the same branch with a larger model must recover the full turn.
  expect(chat.request('claude', 'sonnet').prompt).toContain(wide)
  expect(chat.request('agy', 'gemini-3-pro').prompt).toContain(wide)
})

test('only a successful manual handoff replaces earlier history for both direct and external turns', () => {
  const chat = conversation()
  const compact: Activity = { kind: 'status', title: 'Torque compact', text: 'History compacted.' }
  chat.append('user', 'Obsolete details.')
  chat.append('assistant', 'Saved handoff.', [compact])
  chat.append('user', 'Keep this decision.')
  const head = chat.append('assistant', 'Unfinished.', [compact], 'failed')
  const direct = history(chat.messages, head, true).map((m) => m.text).join('\n')
  for (const text of [direct, chat.request('codex', 'default').prompt]) {
    expect(text).not.toContain('Obsolete details.')
    expect(text).toContain('Saved handoff.')
    expect(text).toContain('Keep this decision.')
  }
})

test('the current request is never clipped to make room for images or tools', () => {
  const input = {
    provider: 'omp' as const,
    model: 'lmstudio/local',
    prompt: '字'.repeat(19_000),
    images: [{ mime: 'image/png', base64: 'aGVsbG8=' }],
    system: 'Answer directly.',
    emit: (event: Activity) => {
      throw Error(`Unexpected activity: ${event.text}`)
    },
  }
  expect(() => harnessPrompt([], input)).toThrow('exceeds the model context')
  const tools = [{ name: 'read', description: 'a'.repeat(6000), inputSchema: {} }]
  expect(() => harnessPrompt([], { ...input, images: [] }, tools)).toThrow('exceeds the model context')
})
