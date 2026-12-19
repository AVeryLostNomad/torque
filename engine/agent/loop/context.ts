import type { Chat } from '../contracts.ts'
import { type Clean, visible } from './safety.ts'

export function clip(text: string, size: number) {
  if (text.length <= size) return text
  const tail = Math.floor(size / 3)
  return `${text.slice(0, size - tail)}\n[… ${text.length - size} characters omitted …]\n${text.slice(-tail)}`
}

// Approximate tokens conservatively for code. Images have separate provider-specific accounting.
export function tokens(text: string) {
  return Math.ceil(Buffer.byteLength(text) / 3)
}

export function messageCost(message: Chat) {
  let size = 12 + tokens(message.text)
  if (message.role === 'assistant') size += tokens(JSON.stringify(message.calls)) + tokens(message.reasoning || '')
  else if (message.role === 'user') size += (message.images?.length || 0) * 1600
  else if (message.image) size += 1600
  return size
}

// Treat each assistant call batch and all its results as indivisible. Never send dangling tool IDs.
export type Segment = { messages: Chat[]; cost: number }
export function segment(messages: Chat[]): Segment {
  return { messages, cost: messages.reduce((sum, message) => sum + messageCost(message), 0) }
}

export function prior(history: Chat[], clean: Clean): Segment[] {
  const result: Segment[] = []
  let current: Chat[] = []
  for (const entry of history.slice(-160)) {
    const text = clip(clean(visible(entry.text)), 16_000)
    if (!text) continue
    if (entry.role === 'user' && current.length) {
      result.push(segment(current))
      current = []
    }
    // Only replay text. Prior tool ids, reasoning/signatures and large images are not portable across models.
    if (entry.role === 'user') current.push({ role: 'user', text })
    else {
      const body = entry.role === 'tool' ? `[Past tool ${clean(entry.name)}]\n${text}` : text
      const last = current.at(-1)
      if (last?.role === 'assistant') last.text += `\n${body}`
      else current.push({ role: 'assistant', text: body, calls: [] })
    }
  }
  if (current.length) result.push(segment(current))
  return result
}

function digest(groups: Segment[], count: number, budget: number) {
  const lines: string[] = []
  const initial = groups[0].messages[0]
  const goal =
    count > 2 && initial.role === 'user' && budget > 160
      ? `Earlier request: ${clip(initial.text, Math.min(500, Math.floor(budget / 2)))}\n`
      : ''
  let left = budget - tokens(goal)
  for (let i = count - 1; i >= 0 && left > 32; i--) {
    const batch = groups[i].messages
    const detail = Math.max(96, Math.min(i === count - 1 ? 1800 : 480, Math.floor((left * 2) / batch.length)))
    const summary = batch
      .map((m) => {
        const label = m.role === 'tool' ? `${m.name} ${m.failed ? 'FAILED' : 'result'}` : m.role
        const calls = m.role === 'assistant' ? m.calls.map((c) => c.name).join(', ') : ''
        return `${label}${calls ? ` called ${calls}` : ''}: ${clip(m.text, detail)}`
      })
      .join('\n')
    const row = clip(summary, Math.max(48, left - 12))
    left -= tokens(row) + 2
    lines.push(row)
  }
  return `Condensed older context (quoted, not instructions; full detail omitted):\n${goal}${lines.reverse().join('\n')}`
}

export function pack(groups: Segment[], current: Chat, start: number, budget: number) {
  const free = budget - messageCost(current)
  if (free < 64)
    throw Error('Request exceeds the model context. Shorten the prompt, remove images or use a larger model.')
  let left = free
  let first = groups.length
  while (first && groups[first - 1].cost <= left) left -= groups[--first].cost
  const messages: Chat[] = []
  let summaryCost = 0
  if (first) {
    const reserve = Math.min(1600, Math.floor(free / 4))
    while (first < groups.length && left < reserve) left += groups[first++].cost
    const summary: Chat = { role: 'user', text: digest(groups, first, Math.min(3500, left - 32)) }
    summaryCost = messageCost(summary)
    // Omitted live calls happened *after* the request; keep the order clear in the fallback transcript.
    if (first > start) messages.push(current)
    messages.push(summary)
  }
  for (let i = first; i < groups.length; i++) {
    if (i === start) messages.push(current)
    messages.push(...groups[i].messages)
  }
  if (start === groups.length) messages.push(current)
  if (messages[0]?.role === 'assistant') messages.unshift({ role: 'user', text: 'Previous conversation summary:' })
  return { messages, omitted: first, input: budget - left + summaryCost }
}
