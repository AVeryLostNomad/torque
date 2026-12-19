import type { HarnessRequest, Inspection, Picture } from '../types.ts'
import type { Steering } from './loop/steering.ts'

export type Schema = Record<string, unknown>
export type Tool = {
  name: string
  description: string
  inputSchema: Schema
  readOnly?: boolean
  run(input: unknown): Promise<Inspection>
}
export type Toolbox = {
  tools: Tool[]
  instructions?: string
  workers?: { pending(): boolean; join(): Promise<Inspection> }
  close?(): Promise<void>
}
export type Call = { id: string; name: string; args: unknown; signature?: string }
export type Chat =
  | { role: 'user'; text: string; images?: Picture[] }
  | { role: 'assistant'; text: string; calls: Call[]; reasoning?: string }
  | { role: 'tool'; id: string; name: string; text: string; image?: Picture; failed?: boolean }
export type Completion = {
  text: string
  calls: Call[]
  reasoning?: string
  usage?: { input: number; output: number; cached?: number; cost?: number }
  truncated?: boolean
}
export type ModelRequest = {
  system: string
  messages: Chat[]
  tools: Pick<Tool, 'name' | 'description' | 'inputSchema'>[]
  signal: AbortSignal
  delta(text: string): void
  effort?: 'low' | 'medium' | 'high'
}
export type Model = { name: string; context: number; complete(request: ModelRequest): Promise<Completion> }
export type DirectRequest = Omit<HarnessRequest, 'mcp'> & {
  localComputer?: boolean
  delegated?: boolean
  steering?: Steering
  callTool?(name: string, args: Record<string, unknown>): Promise<Inspection>
  diagnosticsIfActive?(path: string): Promise<string | undefined>
  mcp?: HarnessRequest['mcp']
  history?: Chat[]
  builtins?: Tool[]
  memory?: { list(): { id: string; text: string }[]; save(id: string, text: string): void; remove(id: string): void }
  ask?(question: string, options: string[]): Promise<string>
}
