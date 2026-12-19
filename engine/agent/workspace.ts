import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, parse } from 'node:path'
import type { DirectRequest, Toolbox } from './contracts.ts'
import { astTools } from './workspace/ast.ts'
import { gitTools } from './workspace/git.ts'
import { guidance } from './workspace/guidance.ts'
import { Workspace } from './workspace/safe.ts'
import { searchTools } from './workspace/search.ts'
import { structuredTools } from './workspace/structured.ts'
import { textTools } from './workspace/text.ts'

export async function workspaceTools(req: DirectRequest): Promise<Toolbox> {
  req.signal.throwIfAborted()
  if (!isAbsolute(req.cwd)) throw new Error('Expected an absolute checkout path.')
  const root = await realpath(req.cwd)
  if (root === parse(root).root || !(await stat(root)).isDirectory()) throw new Error('Select a checkout directory.')
  const ws = new Workspace(root, req)
  const project = await guidance(ws)
  return {
    instructions: project.instructions,
    tools: [
      ...textTools(ws, project.resolveSkill, project.nested),
      ...searchTools(ws),
      ...gitTools(ws),
      ...astTools(ws),
      ...structuredTools(ws),
      ...project.tools,
    ],
  }
}
