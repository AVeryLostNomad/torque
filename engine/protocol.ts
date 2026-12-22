import { z } from 'zod'
import type { Activity, Device, Member, Picture, Provider, Repo, Role, VaultVersion } from './types.ts'
import { color, icon } from './look.ts'

export const id = () => crypto.randomUUID() as string
export const repoId = (repo: Repo) => {
  if (!repo.id) throw Error('A GitHub repository ID is required.')
  return `gh-${repo.id}`
}
export const text = (message: Message) =>
  message.parts
    .filter((p) => p.kind === 'text')
    .map((p) => p.text)
    .join('')
// Conversations are saved by their first message. Earlier versions saved a
// placeholder for every "New conversation" click: those are not listed.
export const emptyDraft = (thread: Thread) =>
  !thread.head && !thread.backups?.length && !thread.card && !thread.origin && thread.title === 'New conversation'
export type Identity = { id: number; login: string }
export type Actor = { user: Identity; deviceId: string }
export type Project = {
  id: string
  name: string
  repo?: Repo
  role: Role
  group?: string
  hidden?: boolean
  // The tile this user gave the project: a Lucide icon name and a palette color.
  icon?: string
  color?: string
  local?: boolean
}
export type Thread = {
  kind: 'thread'
  id: string
  title: string
  head: string
  at: number
  origin?: string
  card?: string
  deleted?: boolean
  // A finished transcript is immutable. A saved head retains all of it,
  // including pictures and tool output, without copying it into the index.
  backups?: { head: string; at: number; preview: string; beforeRestore: boolean }[]
  // Clearing/restoring text does not move the worktree back in time.
  checkout?: { id: string; userId: number; device: string }
}
export type Message = {
  kind: 'message'
  id: string
  parent: string
  role: 'user' | 'assistant'
  author: string
  userId: number
  at: number
  // The device that runs the turn and its name at that time. Both messages
  // of a turn carry it.
  device: string
  deviceName: string
  // The device the prompt was sent from, named as it was then. Absent on
  // messages written before this was recorded.
  sender?: string
  senderName?: string
  checkoutDevice?: string
  provider: Provider
  model: string
  // The reasoning level asked for, '' for the harness's own default.
  effort?: string
  // The turn opted into the model's faster service tier.
  fast?: boolean
  // The executing device's checkout when its turn ended: the commit it was on
  // and whether anything was left uncommitted.
  tree?: { head: string; dirty: boolean }
  state: 'running' | 'done' | 'failed' | 'cancelled'
  parts: Activity[]
}
export type QuickAction = {
  kind: 'action'
  id: string
  title: string
  source: string
  author: string
  deleted?: boolean
}
export type Version = VaultVersion & { kind: 'env'; file: string; previous: string }
export type Document = Thread | Message | QuickAction | Version
export type Edit = { name: string; rev: number; value: Document }
export type Frame = { thread: string; device: string; label: string; image: Picture; seq: number }
export type Asset = { transfer: string; parts: number }
export type Envelope = { from: string; project: string; id: string; kind: string; body: unknown; asset?: Asset }
export type Update = {
  changes: Edit[]
  devices: Device[]
  mail: Envelope[]
  frame?: Frame | null
  more?: boolean
  catalog?: Project[]
}
export type Reply = {
  changes?: Edit[]
  more?: boolean
  catalog?: Project[]
  members?: Member[]
  update?: Update
  thread?: Thread
  message?: Message
}
export interface Channel {
  call(request: Request): Promise<Reply>
}

export const short = z.string().max(256)
export const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/)
const parent = z.union([identifier, z.literal('')])
export const provider = z.enum(['codex', 'claude', 'agy', 'omp'])
// Every reasoning level a model picker can offer, lowest first.
export const efforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export const level = z.enum(efforts)
// A harness can list ways of working beside these levels (Codex: `ultra`,
// `persistent`). They are its own words, so a turn may ask for any short one
// its model lists.
export const effort = z.union([z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/), z.literal('')])
export function requiresExecution(kind: string) {
  return ['run', 'snapshot', 'delegate', 'interact', 'steer', 'models', 'script'].includes(kind)
}
export const deviceSchema = z.object({
  id: identifier,
  name: z.string().trim().min(1).max(80),
  os: short,
  arch: short,
  cpu: short,
  cores: z.int().positive(),
  memoryGB: z.number().nonnegative(),
  gpu: short,
  providers: z.array(provider).max(4),
  accepting: z.boolean(),
})
export type Hardware = z.infer<typeof deviceSchema>
export const picture: z.ZodType<Picture> = z.object({
  mime: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp']),
  base64: z.string().max(14_000_000).base64(),
  name: short.optional(),
})
const activity = z.object({
  kind: z.enum(['text', 'tool', 'result', 'error', 'image', 'status']),
  text: z.string().max(2_000_000),
  title: z.string().max(4096).optional(),
  image: picture.optional(),
  id: short.optional(),
  sender: identifier.optional(),
  senderName: short.optional(),
})
const cursor = z.int().nonnegative()
const project = identifier
const thread = identifier
const filename = z
  .string()
  .regex(/^\.env(?:\.[a-zA-Z0-9_-]+)*$/)
  .max(120)
const role = z.enum(['owner', 'editor', 'viewer'])
export const operation = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('pulse'),
    project: parent,
    after: cursor,
    device: deviceSchema,
    watch: parent,
    frame: cursor,
    ack: z.array(identifier).max(128),
    catalog: z.boolean(),
  }),
  z.object({ op: z.literal('pull'), project, after: cursor }),
  z.object({ op: z.literal('list') }),
  z.object({
    op: z.literal('layout'),
    project,
    group: short,
    hidden: z.boolean(),
    icon: icon.optional(),
    color: color.optional(),
  }),
  z.object({ op: z.literal('members'), project }),
  z.object({
    op: z.literal('grant'),
    project,
    login: z.string().regex(/^[a-zA-Z0-9-]{1,39}$/),
    role: z.union([role, z.literal('none'), z.literal('github')]),
  }),
  z.object({
    op: z.literal('thread'),
    project,
    id: identifier,
    title: short,
    origin: identifier.optional(),
    head: parent,
    card: short.optional(),
  }),
  // A conversation is named after its first message once a small model has read it.
  z.object({ op: z.literal('title'), project, thread, title: short }),
  z.object({ op: z.literal('rewind'), project, thread, head: parent, expected: identifier }),
  z.object({ op: z.literal('clearHistory'), project, thread, expected: identifier }),
  z.object({ op: z.literal('restoreHistory'), project, thread, expected: parent, head: identifier }),
  z.object({ op: z.literal('discard'), project, thread, expected: parent }),
  z.object({
    op: z.literal('begin'),
    project,
    thread,
    expected: parent,
    prompt: z.string().max(500_000),
    images: z.array(picture).max(12),
    provider,
    model: short,
    device: identifier,
    effort: effort.optional(),
    fast: z.boolean().optional(),
    // What the sending device calls itself: the hub knows no other name for it.
    senderName: z.string().trim().max(80).optional(),
  }),
  z.object({
    op: z.literal('output'),
    project,
    id: identifier,
    parts: z.array(activity).max(4096),
    state: z.enum(['running', 'done', 'failed', 'cancelled']),
    acquired: z.boolean(),
    tree: z.object({ head: z.string().max(64), dirty: z.boolean() }).optional(),
  }),
  z.object({ op: z.literal('abort'), project, id: identifier, reason: short }),
  z.object({
    op: z.literal('action'),
    project,
    id: identifier,
    title: short,
    source: z.string().max(128_000),
    deleted: z.boolean().optional(),
  }),
  z.object({
    op: z.literal('env'),
    project,
    file: filename,
    previous: parent,
    content: z.string().max(512_000),
    privateKeys: z.array(short).max(4096),
    changed: z.array(short).max(4096),
  }),
  z.object({ op: z.literal('mail'), project, to: identifier, id: identifier, kind: identifier, body: z.unknown() }),
  z.object({ op: z.literal('frame'), project, thread, label: short, image: picture.nullable() }),
])
export type Request = z.infer<typeof operation>

export function ancestry(messages: Map<string, Message>, head: string): Message[] {
  const result: Message[] = []
  for (let current = messages.get(head); current; current = messages.get(current.parent)) {
    if (result.length >= messages.size) throw Error('Invalid conversation ancestry.')
    result.push(current)
  }
  return result.reverse()
}
