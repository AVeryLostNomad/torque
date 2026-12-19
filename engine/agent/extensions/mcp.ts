import { join } from 'node:path'
import { z } from 'zod'
import { statIfPresent, workingFile } from '../../git/files.ts'
import type { Picture } from '../../types.ts'
import type { DirectRequest, Tool, Toolbox } from '../contracts.ts'
import { approve, clean, parse, result } from './common.ts'
import { Client, commandLine } from './transports.ts'

const name = z.string().regex(/^[\w.-]{1,128}$/)
const literal = z
  .string()
  .max(4096)
  .regex(/^[^\0\r\n]+$/)
const server = z.union([
  z.strictObject({
    type: z.literal('stdio').optional(),
    command: literal,
    args: z.array(literal).max(128).optional(),
    env: z.strictObject({}).optional(),
    disabled: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.enum(['http', 'streamable-http']).optional(),
    url: literal,
    headers: z.strictObject({}).optional(),
    disabled: z.boolean().optional(),
  }),
])
const definitions = z.object({
  nextCursor: z.string().optional(),
  tools: z.array(
    z.object({
      name,
      description: z.string().optional(),
      inputSchema: z.looseObject({ type: z.literal('object') }),
    })
  ),
})
const output = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  content: z
    .array(
      z.object({
        type: z.string(),
        text: z.string().optional(),
        data: z.string().optional(),
        mimeType: z.string().optional(),
        uri: z.string().optional(),
        resource: z.object({ text: z.string().optional() }).optional(),
      })
    )
    .optional(),
})

function endpoint(config: z.output<typeof server>) {
  if (/\$\{|\$[A-Za-z_]|%\w+%|--(?:api[-_]?key|password|token|secret|env-file)\b/i.test(JSON.stringify(config)))
    throw Error('MCP credentials and substitutions are not supported.')
  if ('command' in config) return commandLine(config.command, config.args ?? [])
  const url = URL.parse(config.url)
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  )
    throw Error('Expected a credential-free HTTPS or loopback HTTP MCP endpoint.')
  return url.href
}

function inspection(req: DirectRequest, response: unknown) {
  const parsed = output.safeParse(response)
  if (!parsed.success || (!parsed.data.content && !parsed.data.structuredContent))
    throw Error('Invalid MCP tool output.')
  const { content, isError, structuredContent } = parsed.data
  const parts: string[] = []
  let image: Picture | undefined
  for (const item of content ?? []) {
    if (item.type === 'text' && item.text !== undefined) parts.push(item.text)
    else if (item.type === 'resource' && item.resource?.text) parts.push(item.resource.text)
    else if (item.type === 'resource_link' && item.uri) parts.push(item.uri)
    else if (
      item.type === 'image' &&
      !image &&
      item.mimeType &&
      /^image\/(png|jpeg|webp|gif)$/.test(item.mimeType) &&
      item.data &&
      z.base64().safeParse(item.data).success
    )
      image = { mime: item.mimeType, base64: item.data }
    else parts.push('[Unsupported MCP content omitted]')
  }
  if (structuredContent) {
    const json = JSON.stringify(structuredContent)
    if (!parts.includes(json)) parts.push(json)
  }
  const { text } = result(req, parts.join('\n'))
  if (isError) throw Error(`MCP tool failed: ${text || 'no details'}`)
  return { text, image }
}

async function discover(req: DirectRequest, client: Client, id: string, used: Set<string>) {
  const tools: Tool[] = []
  let cursor: string | undefined
  await client.initialize()
  for (let page = 0; page < 20; page++) {
    const response = await client.call('tools/list', cursor ? { cursor } : {})
    const parsed = definitions.safeParse(response)
    if (!parsed.success) throw Error('Invalid MCP tools/list response.')
    for (const definition of parsed.data.tools) {
      const raw = JSON.stringify(definition)
      if (raw.length > 64_000 || clean(req, raw) !== raw) throw Error('Unsafe MCP tool metadata.')
      const stem = `mcp__${id}__${definition.name}`.replaceAll('.', '_').slice(0, 64)
      let name = stem
      for (let i = 2; used.has(name); i++) name = stem.slice(0, 58) + '_' + i
      used.add(name)
      tools.push({
        name,
        description: `MCP ${id}/${definition.name}: ${definition.description ?? ''}`.slice(0, 1024),
        inputSchema: definition.inputSchema,
        async run(input) {
          const args = z.record(z.string(), z.unknown()).safeParse(input)
          if (!args.success) throw Error('MCP arguments must be an object.')
          const params = { name: definition.name, arguments: args.data }
          await approve(req, `Send arguments and run ${id}/${definition.name}?`, JSON.stringify(params))
          return inspection(req, await client.call('tools/call', params))
        },
      })
      if (tools.length > 128) throw Error('Too many MCP tools.')
    }
    cursor = parsed.data.nextCursor
    if (!cursor) return tools
  }
  throw Error('Too many MCP tool pages.')
}

// Accept simple project-local configurations only. Do not read another
// client's global settings or silently drop its auth/trust constraints.
function projectServers(path: string, text: string) {
  const file = z
    .record(z.string(), z.unknown())
    .parse(
      path.endsWith('.toml') ? Bun.TOML.parse(text) : path.endsWith('.jsonc') ? Bun.JSONC.parse(text) : parse(text)
    )
  const entries = path.endsWith('.toml')
    ? file.mcp_servers
    : path.startsWith('opencode.')
      ? file.mcp
      : (file.mcpServers ?? file.servers)
  if (entries === undefined && (path.endsWith('.toml') || path.startsWith('opencode.'))) return {}
  return z.record(z.string(), z.unknown()).parse(entries)
}

function configuration(path: string, value: unknown) {
  if (path.startsWith('opencode.')) {
    const item = z
      .discriminatedUnion('type', [
        z.strictObject({ type: z.literal('local'), command: z.array(literal).min(1), enabled: z.boolean().optional() }),
        z.strictObject({ type: z.literal('remote'), url: literal, enabled: z.boolean().optional() }),
      ])
      .parse(value)
    return item.type === 'remote' ? { url: item.url } : { command: item.command[0], args: item.command.slice(1) }
  }
  if (path.endsWith('.toml')) {
    const { enabled, ...rest } = z.looseObject({ enabled: z.boolean().optional() }).parse(value)
    return rest
  }
  return value
}

export async function projectTools(req: DirectRequest): Promise<Toolbox> {
  const clients: Client[] = []
  const tools: Tool[] = []
  const used = new Set<string>()
  const ids = new Set<string>()
  const close = async () => {
    const closed = await Promise.allSettled(clients.map((client) => client.close()))
    if (closed.some((item) => item.status === 'rejected')) throw Error('Could not close all MCP sessions.')
  }
  const warn = (text: string) => req.emit({ kind: 'error', text: clean(req, text) })
  try {
    req.signal.throwIfAborted()
    for (const path of [
      '.torque/mcp.json',
      '.mcp.json',
      '.claude/mcp.json',
      '.codex/config.toml',
      'opencode.json',
      'opencode.jsonc',
    ]) {
      let entries: Record<string, unknown>
      try {
        if (path.includes('/') && !(await statIfPresent(join(req.cwd, path.split('/')[0])))) continue
        const { buffer } = await workingFile(req.cwd, path, 256 * 1024)
        entries = projectServers(path, buffer.toString())
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
          warn(`Cannot load ${path}. Check file type and project MCP configuration.`)
        continue
      }
      for (const [id, raw] of Object.entries(entries)) {
        req.signal.throwIfAborted()
        if (!name.safeParse(id).success || clean(req, id) !== id) {
          warn(`Invalid MCP server name in ${path}.`)
          continue
        }
        if (ids.has(id)) {
          warn(`Ignoring duplicate ${id} in ${path}.`)
          continue
        }
        ids.add(id)
        if (
          raw &&
          typeof raw === 'object' &&
          (('disabled' in raw && raw.disabled === true) || ('enabled' in raw && raw.enabled === false))
        )
          continue
        let client: Client | undefined
        let phase =
          'Invalid configuration. Use literal stdio arguments or a credential-free HTTPS or loopback HTTP URL; no env or headers.'
        try {
          const target = endpoint(server.parse(configuration(path, raw)))
          const action = typeof target === 'string' ? 'Connect to' : 'Launch'
          const effect =
            typeof target === 'string'
              ? 'Connect and discover tools.'
              : 'Run unsandboxed with local user access and discover tools.'
          phase = 'Permission denied or suspected credentials.'
          await approve(
            req,
            `${action} project MCP server ${id}?`,
            `${path}: ${effect} Share tool schemas with the model.\n${JSON.stringify(target)}`
          )
          phase = 'Connection or tool discovery failed. Check the server and its MCP configuration.'
          client = new Client(target, req.cwd, req.signal)
          clients.push(client)
          tools.push(...(await discover(req, client, id, used)))
        } catch {
          if (client) await client.close()
          req.signal.throwIfAborted()
          warn(`MCP ${id}: ${phase}`)
        }
      }
    }
    req.signal.throwIfAborted()
    return { tools, close }
  } catch (err) {
    await close()
    throw err
  }
}
