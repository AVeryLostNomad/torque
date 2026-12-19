import { realpath } from 'node:fs/promises'
import { z } from 'zod'
import type { DirectRequest, Tool, Toolbox } from './contracts.ts'
import { cellInput, cells } from './runtime/cells.ts'
import { debugInput, debuggerTool } from './runtime/debug.ts'
import { Host } from './runtime/host.ts'
import { lsp, lspInput } from './runtime/lsp.ts'

export async function runtimeTools(req: DirectRequest): Promise<Toolbox> {
  const host = new Host(req, await realpath(req.cwd))
  const debug = debuggerTool(host)
  const language = lsp(host)
  req.diagnosticsIfActive = language.diagnosticsIfActive
  let closing: Promise<void> | undefined
  const abort = () => {
    // Attempt DAP disconnect before terminating the adapter's entire process group.
    void close().catch(() => undefined)
  }
  function close() {
    req.signal.removeEventListener('abort', abort)
    return (closing ??= debug.close().finally(() => host.close()))
  }
  req.signal.addEventListener('abort', abort, { once: true })
  let busy = false
  function tool<T>(
    name: string,
    description: string,
    schema: z.ZodType<T>,
    invoke: (input: T) => Promise<unknown>
  ): Tool {
    const { $schema, ...inputSchema } = z.toJSONSchema(schema, { target: 'draft-7' })
    return {
      name,
      description,
      inputSchema,
      async run(input) {
        if (busy) throw Error('Run runtime tools sequentially.')
        busy = true
        try {
          host.check()
          const result = await invoke(schema.parse(input))
          host.check()
          const text = host.clean(typeof result === 'string' ? result : JSON.stringify(result ?? null))
          return { text: text.length > 48000 ? `${text.slice(0, 48000)}\n[result truncated]` : text }
        } catch (error) {
          req.signal.throwIfAborted()
          throw Error(host.clean(error instanceof Error ? error.message : String(error)))
        } finally {
          busy = false
        }
      },
    }
  }
  return {
    tools: [
      tool(
        'lsp',
        'Query installed language servers. One-based line and UTF-16 column; result ranges are zero-based LSP. Preview file changes before apply=true. Active servers report diagnostics on writes.',
        lspInput,
        language
      ),
      tool(
        'debug',
        'Control one local debugger: Python (debugpy), Go (Delve), native (LLDB). Set breakpoints, step into, next, read stack and variables. Status drains output.',
        debugInput,
        (input) => debug.run(input)
      ),
      tool(
        'eval',
        'Approved Python (py) or Node.js (js) cells persist this turn. Prints output and last value. Call exposed tools with await tool.read({\"path\":\"src\"}) for {text,image?}; in Python use await tool.read(path=\"src\"). No recursive runtime tools. Top-level await in JS uses an async wrapper; use globalThis to save bindings.',
        cellInput,
        cells(host)
      ),
    ],
    close,
  }
}
