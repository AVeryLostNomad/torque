import type { Tool } from '../contracts.ts'
import type { Workspace } from './safe.ts'
import { sqliteTool } from './structured/sqlite.ts'
import { zipTool } from './structured/zip.ts'

export function structuredTools(ws: Workspace): Tool[] {
  return [zipTool(ws), sqliteTool(ws)]
}
