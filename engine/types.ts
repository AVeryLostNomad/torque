import type { NativeSteering } from './agent/loop/steering.ts'

export type Provider = 'codex' | 'claude' | 'agy' | 'omp'
export type Role = 'owner' | 'editor' | 'viewer'
// How hard a model should think, lowest first. Each model takes some of them.
export type Effort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type HarnessId = Exclude<Provider, 'omp'>
// Only adapters that know the operation can assign a category. Display
// strings, filenames and shell syntax are never permission metadata.
export type ApprovalCategory = 'file-read' | 'image-display'
export type ApprovalTarget = string | false | { category: ApprovalCategory }
// What a model picker shows. `id` is the selector sent back to run a turn.
// `efforts` are the reasoning levels the model accepts on its harness, lowest
// first, then the harness's other ways of working (Codex: `ultra`,
// `persistent`) in its own order, and `effort` the level used when none is
// sent ('' when unknown).
export type ModelRow = {
  id: string
  name: string
  detail: string
  efforts: string[]
  effort: string
  // The harness's own line about a level or way of working, by its id.
  hints?: Record<string, string>
  // The faster service tier a turn can opt into: what the harness calls it
  // and what it says that costs.
  fast?: { id: string; detail: string }
}
export type Harness = {
  id: HarnessId
  installed: boolean
  binary: string
  customBinary: string
  profile: string
  profiles: { path: string; label: string }[]
  profileVariable: string
  version: string
  account: string
}
export type Integration = {
  id: string
  title: string
  description: string
  connect: 'browser' | 'key' | 'local'
  url: string
  fields: { name: string; label: string; secret: boolean; placeholder: string; value: string; set: boolean }[]
  connected: boolean
  hint: string
}
export type Member = { id?: number; login: string; role: Role }
export type Repo = {
  id?: number
  fullName: string
  defaultBranch: string
  private: boolean
  role: Role
  description?: string
  updatedAt?: string
}
export type FileEntry = { name: string; path: string; type: 'file' | 'dir' | 'other'; size?: number }
export type FileContent = {
  path: string
  text?: string
  image?: Picture
  truncated?: boolean
  binary?: boolean
  size?: number
  /** Names the bytes a save must still find on disk; absent when the file cannot be saved here. */
  version?: string
  eol?: 'lf' | 'crlf'
  /** The text looks like it holds credentials: none of it goes to a model. */
  guarded?: boolean
}
export type Board = {
  id: string
  title: string
  number: number
  url: string
  statusField: string
  columns: { id: string; name: string }[]
  cards: Card[]
}
export type Card = {
  id: string
  title: string
  number?: number
  body?: string
  status?: string
  url?: string
  repo?: string
}
export type Picture = { mime: string; base64: string; name?: string }
export type Device = {
  id: string
  login: string
  name: string
  os: string
  arch: string
  cpu: string
  cores: number
  memoryGB: number
  gpu: string
  providers: Provider[]
  online: boolean
  accepting: boolean
}
export type Activity = {
  kind: 'text' | 'tool' | 'result' | 'error' | 'image' | 'status'
  text: string
  title?: string
  image?: Picture
  id?: string
  // Guidance sent into a running turn names the device it came from.
  sender?: string
  senderName?: string
}
export type HarnessRequest = {
  provider: Provider
  model: string
  // A level or way of working the model lists, or '' for the harness default.
  effort?: string
  // The service tier the turn opted into, as the harness names it.
  fast?: string
  // Subscription limits the harness reports while the turn runs.
  limits?: (snapshot: unknown) => void
  nativeSteering?: NativeSteering
  cwd: string
  prompt: string
  images: Picture[]
  system: string
  signal: AbortSignal
  emit: (event: Activity) => void
  mcp: { command: string; args: string[]; env: Record<string, string> }
  env?: Record<string, string>
  // A category authorizes a class of requests. Otherwise a string binds an
  // exact action to data not in the preview; false means no stable identity.
  approve: (title: string, detail: string, target?: ApprovalTarget) => Promise<boolean>
  // Only a locally initiated turn can preview a structured temporary screenshot.
  temporaryPreviews?: boolean
}
export type Tree = { path: string; branch: string; head: string; detached?: boolean; locked?: boolean }
export type Change = { path: string; index: string; work: string; from?: string; protected?: boolean }
export type GitState = { root: string; branch: string; head: string; remote?: string; trees: Tree[]; changes: Change[] }
export type Commit = { id: string; subject: string; author: string; at: number; ahead: boolean }
export type Incoming = {
  source: string
  tip: string
  remote: boolean
  ahead: number
  behind: number
  commits: Pick<Commit, 'id' | 'subject'>[]
}
export type GitView = Omit<GitState, 'remote'> & {
  remote: string
  own: boolean
  base: string
  ahead: number
  behind: number
  pr: string
  commits: Commit[]
  incoming: Incoming[]
  tracking?: { source: string; ahead: number; behind: number }
  fetching: boolean
  checked: number
  fetchError: string
}
export type PreviewTarget = { kind: 'web' | 'ios' | 'window' | 'image'; value: string; label?: string }
export type Interaction =
  | { kind: 'click' | 'inspect' | 'move'; x: number; y: number }
  | { kind: 'scroll'; x: number; y: number; dy: number }
  | { kind: 'type' | 'key'; text: string }
  | { kind: 'crop'; x: number; y: number; width: number; height: number }
  | { kind: 'reload' | 'back' }
  | { kind: 'snapshot' }
export type Inspection = { text: string; image?: Picture }
// What a script run for another device answers: its last 40 000 characters.
export type ScriptResult = { code: number; output: string }
export type VaultVersion = {
  id: string
  author: string
  at: number
  content: string
  privateKeys: string[]
  changed: string[]
}
