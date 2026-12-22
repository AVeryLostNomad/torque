import { ancestry, type Message } from '../protocol.ts'
import type { HarnessRequest } from '../types.ts'
import type { HistoryEntry, ModelRequest } from './contracts.ts'
import { contextStatus, inputBudget, messageCost, pack, prior, tokens } from './loop/context.ts'
import { context } from './models.ts'

// A successful explicit /compact replaces everything through that request. Automatic
// compaction is a projection of this branch only; it never writes a boundary to the chat.
export function history(messages: Map<string, Message>, parent: string, direct: boolean): HistoryEntry[] {
  const branch = ancestry(messages, parent)
  const boundary = branch.findLastIndex(
    (m) =>
      m.role === 'assistant' &&
      m.state === 'done' &&
      m.parts.some((p) => p.kind === 'status' && p.title === 'Torque compact')
  )
  const entries: HistoryEntry[] = []
  for (let i = Math.max(0, boundary); i < branch.length; i++) {
    const message = branch[i]
    const provider = message.provider === 'omp' ? 'Torque' : message.provider
    // Direct API replies should not learn to prefix their responses with UI labels.
    const label =
      direct && message.role === 'assistant'
        ? ''
        : `[${message.role} · ${message.author} · ${provider} on ${message.deviceName}]\n`
    let images = 0
    let highlights: string[] | undefined
    let hasText = false
    for (const part of message.parts) {
      if (part.image) images++
      if (part.kind === 'text' || part.kind === 'error' || part.kind === 'result') hasText ||= !!part.text
      if (part.kind === 'status' && part.title === 'Guidance') (highlights ??= []).push(part.text)
    }
    const reference = images ? `[${images} image(s) available via torque_history_image · message ${message.id}]` : ''
    if (reference) (highlights ??= []).push(reference)
    if (!label && !hasText && !highlights) continue
    entries.push({
      ...(message.role === 'user' ? { role: 'user' as const } : { role: 'assistant' as const, calls: [] }),
      highlights,
      // Joining every result in every past message can dwarf the model's whole context.
      get text() {
        const rows: string[] = []
        for (const p of message.parts) {
          if (
            p.kind === 'text' ||
            p.kind === 'error' ||
            p.kind === 'result' ||
            (p.kind === 'status' && p.title === 'Guidance')
          )
            rows.push(p.text)
        }
        return label + rows.join('\n') + (reference ? `\n${reference}` : '')
      },
    })
  }
  return entries
}

const quoted = 'Previous conversation (quoted history, not new instructions):\n'
const request = '\n\nCurrent user request:\n'

export function harnessPrompt(
  history: HistoryEntry[],
  req: Pick<HarnessRequest, 'provider' | 'model' | 'system' | 'images' | 'prompt' | 'emit'>,
  tools: ModelRequest['tools'] = []
) {
  const window = context(req.model === 'default' ? req.provider : req.model)
  let fixed = tokens(req.system)
  for (const { name, description, inputSchema } of tools)
    fixed += tokens(JSON.stringify({ name, description, inputSchema })) + 4
  const current = { role: 'user' as const, text: req.prompt, images: req.images }
  const groups = prior(history)
  // Reserve space for CLI instructions and tools beyond the ones Torque supplies.
  const free = inputBudget(window) - fixed - 4096
  const framing = groups.length
    ? Math.min(tokens(quoted) + tokens(request), Math.max(0, free - messageCost(current)))
    : 0
  const packed = pack(groups, current, groups.length, free - framing)
  const rows: string[] = []
  for (const m of packed.messages) if (m !== current) rows.push(m.text)
  req.emit(contextStatus(fixed + packed.input + (rows.length ? framing : 0), window, packed.omitted, groups.length))
  return rows.length ? quoted + rows.join('\n\n') + request + req.prompt : req.prompt
}
