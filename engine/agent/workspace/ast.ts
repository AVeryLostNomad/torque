import { z } from 'zod'
import { executable } from './process.ts'
import { checkRevision, pathInput, revision, type Workspace } from './safe.ts'
import { lineEndings } from './text.ts'

const query = z.strictObject({
  path: pathInput,
  language: z.string().regex(/^[\w+#-]+$/),
  pattern: z.string().min(1).max(8000),
})
const offsets = z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() })
const matches = z.array(
  z.object({
    text: z.string(),
    range: z.object({ byteOffset: offsets, start: z.object({ line: z.number(), column: z.number() }) }),
    replacement: z.string().optional(),
    replacementOffsets: offsets.optional(),
  })
)

async function search(ws: Workspace, source: string, params: z.infer<typeof query>, rewrite?: string) {
  const run = await executable(ws, 'ast-grep')
  const args = ['run', '--stdin', '--json=compact', `--lang=${params.language}`, `--pattern=${params.pattern}`]
  if (rewrite !== undefined) args.push(`--rewrite=${rewrite}`)
  const output = await run(args, source, true)
  if (!output.length) return []
  return matches.parse(JSON.parse(output.toString()))
}

export function astTools(ws: Workspace) {
  return [
    ws.tool(
      'ast_grep',
      'Query one file with installed ast-grep. Supply language (e.g. ts), path and pattern such as console.log($A).',
      query,
      async (input) => {
        const source = await ws.text(input.path)
        const found = await search(ws, source, input)
        const lines = found.map(
          ({ range: { start }, text }) => `${input.path}:${start.line + 1}:${start.column + 1}: ${text}`
        )
        return { text: `revision ${revision(source)} · ${found.length} matches\n${lines.join('\n')}` }
      }
    ),
    ws.tool(
      'ast_edit',
      'Rewrite matching AST nodes in one file using installed ast-grep with diff approval. Use $A or $$$ARGS in pattern and rewrite.',
      query.extend({ rewrite: z.string().max(8000), ifMatch: z.string().optional() }),
      async (input) => {
        const source = await ws.text(input.path)
        checkRevision(source, input.ifMatch)
        const found = await search(ws, source, input, input.rewrite)
        if (!found.length) throw new Error('No AST matches. Nothing changed.')
        const data = Buffer.from(source)
        const chunks: string[] = []
        let offset = 0
        for (const match of found) {
          const { start, end } = match.replacementOffsets ?? match.range.byteOffset
          if (
            match.replacement === undefined ||
            start < offset ||
            start > end ||
            end > data.length ||
            data.toString('utf8', start, end) !== match.text
          )
            throw new Error('Invalid or overlapping AST results. Narrow the pattern.')
          chunks.push(data.toString('utf8', offset, start), lineEndings(match.replacement, source))
          offset = end
        }
        chunks.push(data.toString('utf8', offset))
        return ws.change(input.path, source, chunks.join(''))
      },
      false
    ),
  ]
}
