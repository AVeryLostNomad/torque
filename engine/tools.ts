import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import type { HarnessRequest, Inspection } from './types.ts'
import type { Tool } from './agent/contracts.ts'

const normalized = z.number().min(0).max(1)
const gesture = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['inspect', 'click', 'move']), x: normalized, y: normalized }),
  z.object({ kind: z.literal('scroll'), x: normalized, y: normalized, dy: z.number() }),
  z.object({ kind: z.enum(['type', 'key']), text: z.string().max(10_000) }),
  z.object({ kind: z.literal('crop'), x: normalized, y: normalized, width: normalized, height: normalized }),
  z.object({ kind: z.enum(['reload', 'back', 'snapshot']) }),
])
const definitions = {
  torque_devices: {
    description: 'List connected devices, compute capabilities and allowed executors.',
    schema: z.object({}),
  },
  torque_history_image: {
    description:
      'Fetch one prior attachment or generated image for this conversation, with user approval. Use the message ID and 1-based index shown in the transcript.',
    schema: z.object({ message: z.uuid(), index: z.int().positive() }),
  },
  torque_delegate: {
    description:
      'Run a subagent on a connected device in its own conversation and return its result and screenshots. Select a name or ID from torque_devices.',
    schema: z.object({
      device: z.string().min(1),
      prompt: z.string().min(1).max(100_000),
      provider: z.enum(['omp', 'codex', 'claude', 'agy']).optional(),
      model: z.string().max(256).optional(),
    }),
  },
  torque_action: {
    description:
      'Run Torque Script: any shell line is accepted. Portable commands, including if/while/for, are translated for the device, and other syntax runs in its native shell. %ROOT% is the worktree or checkout root on every system. Use for project commands, builds, servers and tests. Background servers keep running and stream output to the workspace.',
    schema: z.object({ source: z.string().min(1).max(128_000), background: z.boolean().optional() }),
  },
  torque_preview: {
    description:
      'Show a local website, iOS simulator, native window or workspace image in the shared preview. An absolute local temporary image path returns a one-time chat preview. With no target, discover available outputs.',
    schema: z.object({
      kind: z.enum(['web', 'ios', 'window', 'image']).optional(),
      value: z.string().max(2048).optional(),
    }),
  },
  torque_inspect: {
    description:
      'Interact with the active preview. Use normalized x/y coordinates from 0 to 1. Inspect returns element information. Snapshot and crop return images.',
    schema: z.object({ action: gesture }),
  },
}
type ToolName = keyof typeof definitions
export type ToolCall = {
  [Name in ToolName]: { name: Name; args: z.infer<(typeof definitions)[Name]['schema']> }
}[ToolName]
export const engineArgs =
  process.execPath.endsWith('/bun') || /[\\/]bun(?:\.exe)?$/i.test(process.execPath) ? [process.argv[1]] : []

export function builtins(invoke: (call: ToolCall) => Promise<Inspection>): Tool[] {
  return Object.entries(definitions).map(([name, def]) => {
    const { $schema, ...inputSchema } = z.toJSONSchema(def.schema)
    return {
      name,
      description: def.description,
      inputSchema,
      readOnly: name === 'torque_devices',
      run: async (input) => invoke({ name, args: def.schema.parse(input) } as ToolCall),
    }
  })
}

export function toolHost(invoke: (call: ToolCall) => Promise<Inspection>) {
  const token = randomBytes(32).toString('base64url')
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    development: false,
    idleTimeout: 0,
    maxRequestBodySize: 512_000,
    async fetch(req) {
      if (req.method !== 'POST' || req.headers.has('origin') || req.headers.get('authorization') !== `Bearer ${token}`)
        return new Response(null, { status: 403 })
      try {
        const data = (await req.json()) as { name: ToolName; args: unknown }
        if (!Object.hasOwn(definitions, data.name)) throw Error('Unknown Torque tool.')
        const args = definitions[data.name].schema.parse(data.args)
        return Response.json(await invoke({ name: data.name, args } as ToolCall))
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : 'Tool failed.' }, { status: 400 })
      }
    },
  })
  const env = { TORQUE_TOOL_URL: server.url.href, TORQUE_TOOL_TOKEN: token }
  const mcp: HarnessRequest['mcp'] = { command: process.execPath, args: [...engineArgs, 'mcp'], env }
  return { mcp, close: () => server.stop(true) }
}

export async function toolRequest(name: string, args: unknown): Promise<Inspection> {
  const { TORQUE_TOOL_URL, TORQUE_TOOL_TOKEN } = process.env
  if (!TORQUE_TOOL_TOKEN || !TORQUE_TOOL_URL || new URL(TORQUE_TOOL_URL).hostname !== '127.0.0.1')
    throw Error('Run this tool from an active Torque agent.')
  const result = await fetch(TORQUE_TOOL_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TORQUE_TOOL_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, args }),
    redirect: 'error',
  })
  const data = (await result.json()) as Inspection & { error?: string }
  if (!result.ok) throw Error(data.error || 'Tool invocation failed.')
  return data
}

export async function mcpServer() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line.trim()) continue
    let id: unknown = null
    try {
      const msg = JSON.parse(line)
      if (msg.id === undefined) continue
      id = msg.id
      let result: unknown
      switch (msg.method) {
        case 'initialize':
          result = {
            protocolVersion: msg.params?.protocolVersion || '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'torque', version: '1.0.0' },
          }
          break
        case 'ping':
          result = {}
          break
        case 'tools/list':
          result = {
            tools: Object.entries(definitions).map(([name, def]) => ({
              name,
              description: def.description,
              inputSchema: z.toJSONSchema(def.schema),
            })),
          }
          break
        case 'tools/call': {
          try {
            const { text, image } = await toolRequest(msg.params.name, msg.params.arguments ?? {})
            result = {
              content: [
                { type: 'text', text },
                ...(image ? [{ type: 'image', mimeType: image.mime, data: image.base64 }] : []),
              ],
            }
          } catch (err) {
            result = {
              isError: true,
              content: [{ type: 'text', text: err instanceof Error ? err.message : 'Tool failed.' }],
            }
          }
          break
        }
        default:
          process.stdout.write(
            JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }) + '\n'
          )
          continue
      }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
    } catch {
      process.stdout.write(
        JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32700, message: 'Invalid request' } }) + '\n'
      )
    }
  }
}
