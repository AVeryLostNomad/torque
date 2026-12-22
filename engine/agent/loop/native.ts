import { z } from 'zod'
import { outsideCheckout } from '../../preview/attachment.ts'
import { todoText } from '../../todo.ts'
import type { Inspection } from '../../types.ts'
import type { DirectRequest, Tool, Toolbox } from '../contracts.ts'
import { clip } from './context.ts'
import { interruptible } from './safety.ts'
import { workers } from './workers.ts'

function tool<T extends z.ZodObject>(
  name: string,
  description: string,
  schema: T,
  readOnly: boolean,
  run: (input: z.infer<T>) => Promise<Inspection>
): Tool {
  const { $schema, ...inputSchema } = z.toJSONSchema(schema)
  return { name, description, inputSchema, readOnly, run: (input) => run(schema.parse(input)) }
}

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
const note = z.string().trim().min(1).max(4096)
const todos = z
  .array(
    z.strictObject({
      text: z.string().trim().min(1).max(256),
      status: z.enum(['pending', 'in_progress', 'done', 'blocked']),
    })
  )
  .max(32)

function memoryTools(req: DirectRequest, memory: NonNullable<DirectRequest['memory']>): Toolbox {
  const terms = new Set(req.prompt.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu))
  const requested = /^\/skill:([\w.-]+)/.exec(req.prompt)?.[1]
  const entries = memory.list().map(({ id, text }) => {
    const words = new Set(`${id} ${text}`.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu))
    let score = 0
    for (const word of words) if (terms.has(word)) score++
    return { id, text, score }
  })
  const context = entries
    .filter((entry) => !entry.id.startsWith('skill.') || (entry.score && entry.id !== `skill.${requested}`))
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((entry) => `${entry.id}: ${clip(entry.text, 480)}`)
  const skill = requested && entries.find((entry) => entry.id === `skill.${requested}`)
  if (skill) context.unshift(`Requested learned skill ${skill.id}: ${skill.text}`)

  const change = async (key: string, action: 'create' | 'update' | 'delete', text?: string) => {
    const existing = memory.list().find((m) => m.id === key)
    if (action === 'create' && existing) throw Error('ID already exists. Use memory_edit to update it.')
    if (action !== 'create' && !existing) throw Error('No project memory with this ID.')
    if (action === 'update' && !text) throw Error('Provide the updated text.')
    if (action === 'delete' && text) throw Error('Do not pass text when deleting.')
    const detail = JSON.stringify({ id: key, before: existing?.text, after: text }, null, 2)
    if (!(await req.approve(`${action} project memory?`, detail))) throw Error('Memory change declined. Do not retry.')
    req.signal.throwIfAborted()
    if (memory.list().find((m) => m.id === key)?.text !== existing?.text)
      throw Error('Memory changed during approval. Recall it again.')
    if (action === 'delete') memory.remove(key)
    else memory.save(key, text!)
    return { text: `Project memory ${key} ${action === 'delete' ? 'removed' : 'saved'}.` }
  }
  return {
    instructions: context.length ? `Project memory excerpts (recall for details):\n${context.join('\n')}` : undefined,
    tools: [
      tool(
        'recall',
        'Read a project memory by exact id, search by substring, or list project facts and learned skills.',
        z.strictObject({ id: id.optional(), query: z.string().trim().max(256).optional() }),
        true,
        async (input) => {
          const query = input.query?.toLowerCase()
          const results = memory
            .list()
            .filter(
              (m) => (!input.id || m.id === input.id) && (!query || `${m.id} ${m.text}`.toLowerCase().includes(query))
            )
          const lines = results.map((m) => `${m.id}: ${input.id ? m.text : clip(m.text, 400)}`)
          return { text: lines.join('\n') || 'No matching project memories.' }
        }
      ),
      tool(
        'retain',
        'Save a durable non-secret project fact with a new ID, with user approval.',
        z.strictObject({ id, text: note }),
        false,
        async (input) => {
          if (input.id.startsWith('skill.')) throw Error('Use learn for reusable skills.')
          return change(input.id, 'create', input.text)
        }
      ),
      tool(
        'learn',
        'Save a proven reusable project skill: when to apply it, steps and checks. Retrieve via /skill:name or recall with id skill.name.',
        z.strictObject({ name: id.max(58), text: note }),
        false,
        async (input) => change(`skill.${input.name}`, 'create', input.text)
      ),
      tool(
        'memory_edit',
        'Update or delete a project memory or learned skill by exact ID, with user approval.',
        z.strictObject({ id, action: z.enum(['update', 'delete']), text: note.optional() }),
        false,
        async (input) => change(input.id, input.action, input.text)
      ),
    ],
  }
}

export function nativeTools(req: DirectRequest): Toolbox {
  let list: z.infer<typeof todos> = []
  const tools = [
    tool(
      'todo',
      'Inspect this turn’s checklist. Pass items to replace the entire ordered list, including completed items.',
      z.strictObject({ items: todos.optional() }),
      true,
      async ({ items }) => {
        if (items) list = items
        return { text: todoText(list) }
      }
    ),
  ]
  const ask = req.ask
  if (ask)
    tools.push(
      tool(
        'ask',
        'Ask the user one necessary clarification. Not for operation approvals.',
        z.strictObject({
          question: z.string().trim().min(1).max(1024),
          options: z.array(z.string().trim().min(1).max(256)).max(8).optional(),
        }),
        true,
        async ({ question, options }) => ({ text: await interruptible(req.signal, ask(question, options || [])) })
      )
    )
  const memory = req.memory && memoryTools(req, req.memory)
  if (memory) tools.push(...memory.tools)
  let jobs: Toolbox | undefined
  for (const builtin of req.builtins || []) {
    if (builtin.name === 'torque_delegate') {
      jobs = workers(req, builtin)
      tools.push(...jobs.tools)
    } else if (builtin.name === 'torque_inspect' || builtin.name === 'torque_preview') {
      // The host already confirms desktop and simulator capture. Web navigation,
      // file sharing and input gestures also need consent in a direct turn.
      tools.push({
        ...builtin,
        readOnly: false,
        async run(input) {
          const { kind, value, action } = input as { kind?: string; value?: string; action?: { kind: string } }
          if (builtin.name === 'torque_preview') {
            // The host either returns a safe, one-shot temporary image for
            // outside paths or refuses them. They never start a live share.
            if (kind === 'image' && typeof value === 'string' && value && !outsideCheckout(req.cwd, value)) {
              if (!(await req.approve('Show this image in the shared preview?', value, { category: 'image-display' })))
                throw Error('Preview action declined. Do not retry.')
            } else if (kind === 'web' && !(await req.approve('Control the shared preview?', JSON.stringify(input, null, 2))))
              throw Error('Preview action declined. Do not retry.')
          } else if (action && !['inspect', 'snapshot', 'crop'].includes(action.kind)) {
            // The active surface can move to another device between identical gestures.
            if (!(await req.approve('Control the shared preview?', JSON.stringify(input, null, 2), false)))
              throw Error('Preview action declined. Do not retry.')
          }
          req.signal.throwIfAborted()
          return builtin.run(input)
        },
      })
    } else tools.push(builtin)
  }
  return { tools, instructions: memory?.instructions, workers: jobs?.workers }
}
