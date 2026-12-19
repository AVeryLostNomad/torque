import type { DirectRequest } from './contracts.ts'
import { commitTools } from './commit.ts'
import { computerTools } from './computer.ts'
import { shellTools } from './shell.ts'
import { extensionTools } from './extensions.ts'
import { drive } from './loop/agent.ts'
import { resolveModel } from './models.ts'
import { runtimeTools } from './runtime.ts'
import { workspaceTools } from './workspace.ts'

export async function runAgent(req: DirectRequest): Promise<void> {
  const extra = [shellTools, commitTools]
  if (req.localComputer) extra.push(computerTools)
  await drive(req, resolveModel, { workspaceTools, runtimeTools, extensionTools, extra })
}
