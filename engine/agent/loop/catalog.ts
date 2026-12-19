import { z } from 'zod'
import type { DirectRequest, ModelRequest, Tool, Toolbox } from '../contracts.ts'
import { tokens } from './context.ts'
import type { Clean } from './safety.ts'

const selection = z.strictObject({ names: z.array(z.string().min(1).max(128)).max(12) })

// A full workspace + MCP schema set can exceed a local model's entire window. Keep every tool
// reachable by name and let the model page schemas into its next request without running the tools.
export function catalog(req: DirectRequest, boxes: Toolbox[], restricted: boolean, clean: Clean) {
  const index = new Map<string, { tool: Tool; schema: ModelRequest['tools'][number]; cost: number }>()
  for (const box of boxes) {
    for (const tool of box.tools) {
      if (restricted && !tool.readOnly) continue
      const { name, description, inputSchema } = tool
      if (index.has(name) || name === 'load_tools') {
        req.emit({ kind: 'status', text: `Skipped duplicate tool: ${name}.` })
        continue
      }
      const schema = { name, description: clean(description), inputSchema }
      index.set(name, { tool, schema, cost: tokens(JSON.stringify(schema)) + 4 })
    }
  }
  if (!index.size) return () => ({ active: new Map<string, Tool>(), schemas: [], cost: 0 })
  const fullCost = [...index.values()].reduce((sum, item) => sum + item.cost, 0)
  const preferred = restricted
    ? ['read', 'grep', 'git_status', 'git_diff', 'glob', 'ask']
    : ['read', 'grep', 'edit', 'write', 'torque_action', 'glob', 'ask']
  let selected = preferred
  const { $schema, ...inputSchema } = z.toJSONSchema(selection)
  const loader = {
    name: 'load_tools',
    inputSchema,
    description: `Request schemas for the next step. Available names: ${[...index.keys()].join(', ')}.`,
  }
  const overhead = tokens(JSON.stringify(loader)) + 4
  return (budget: number) => {
    const active = new Map<string, Tool>()
    const schemas: ModelRequest['tools'] = []
    let cost = 0
    if (fullCost > budget) {
      cost += overhead
      schemas.push(loader)
      active.set(loader.name, {
        ...loader,
        readOnly: true,
        async run(input) {
          const { names } = selection.parse(input)
          let needed = overhead
          for (const name of new Set(names)) {
            const item = index.get(name)
            if (!item) throw Error(`Unknown tool: ${name}. Choose a listed name.`)
            needed += item.cost
          }
          if (needed > budget)
            throw Error('Requested schemas exceed context. Request fewer tools or use a larger model.')
          selected = [...names, ...preferred]
          return { text: `Requested schemas: ${names.join(', ')}. No tools executed.` }
        },
      })
    }
    for (const name of fullCost > budget ? selected : index.keys()) {
      const item = index.get(name)
      if (!item || active.has(name) || cost + item.cost > budget) continue
      cost += item.cost
      active.set(name, item.tool)
      schemas.push(item.schema)
    }
    return { active, schemas, cost }
  }
}
