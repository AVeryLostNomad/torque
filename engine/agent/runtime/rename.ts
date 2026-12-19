import { constants } from 'node:fs'
import { open, stat, type FileHandle } from 'node:fs/promises'
import { relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { checkPath, patch } from '../workspace/safe.ts'
import type { Host } from './host.ts'

const point = z.object({ line: z.int().nonnegative(), character: z.int().nonnegative() })
const edits = z.array(z.object({ range: z.object({ start: point, end: point }), newText: z.string() }))
const workspaceEdit = z.strictObject({
  changes: z.record(z.string(), edits).optional(),
  // Reject create/delete/move operations and versioned edits against unknown snapshots.
  documentChanges: z
    .array(
      z.strictObject({
        textDocument: z.object({ uri: z.string(), version: z.int().nullable() }),
        edits,
      })
    )
    .optional(),
})

export type Document = { path: string; uri: string; text: string; version: number }
const limit = 4 * 1024 * 1024

export function pathKey(path: string) {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

export async function source(host: Host, path: string) {
  host.check()
  checkPath(relative(host.root, path).split(sep).join('/'))
  const file = await open(await host.file(path), constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
  try {
    const info = await file.stat({ bigint: true })
    const current = await stat(await host.file(path), { bigint: true })
    if (info.ino !== current.ino || info.dev !== current.dev || !info.isFile() || info.nlink !== 1n)
      throw Error('Source file changed.')
    if (info.size > limit) throw Error('Source file exceeds 4 MiB.')
    const bytes = Buffer.allocUnsafe(Number(info.size))
    let offset = 0
    while (offset < bytes.length) {
      host.check()
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw Error('Source file changed.')
      offset += bytesRead
    }
    if (bytes.includes(0)) throw Error('Binary source file.')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } finally {
    await file.close()
  }
}

function lineOffsets(text: string) {
  const offsets = [0]
  for (let i = 0; i < text.length; ++i) {
    if (text[i] === '\r' && text[i + 1] === '\n') i++
    if (text[i] === '\n' || text[i] === '\r') offsets.push(i + 1)
  }
  return ({ line, character }: z.infer<typeof point>) => {
    const start = offsets[line]
    const end = offsets[line + 1] ?? text.length
    const index = start + character
    if (
      start == null ||
      index > end ||
      (index > start && /[\r\n]/.test(text[index - 1])) ||
      /[\uDC00-\uDFFF]/.test(text[index])
    ) {
      throw Error('Invalid UTF-16 edit position.')
    }
    return index
  }
}

type Change = { path: string; before: string; after: string; handle?: FileHandle }

async function replace(handle: FileHandle, text: string) {
  const bytes = Buffer.from(text)
  let pos = 0
  while (pos < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, pos, bytes.length - pos, pos)
    if (!bytesWritten) throw Error('Short workspace edit write.')
    pos += bytesWritten
  }
  await handle.truncate(pos)
}

export async function reviewEdit(
  host: Host,
  docs: Map<string, Document>,
  edit: unknown,
  apply: boolean,
  operation: 'rename' | 'format' | 'code action'
) {
  if (!edit) throw Error(`No ${operation} edit available.`)
  const result = workspaceEdit.parse(edit)
  if (result.changes && result.documentChanges) throw Error('Ambiguous workspace edit.')
  const files =
    result.documentChanges ??
    Object.entries(result.changes ?? {}).map(([uri, edits]) => ({
      textDocument: { uri, version: null },
      edits,
    }))
  if (files.length > 128) throw Error('Workspace edit exceeds 128 files.')
  let size = 0
  const plan: Change[] = []
  const paths = new Set<string>()
  let preview = ''
  for (const { textDocument, edits } of files) {
    const path = await host.file(fileURLToPath(textDocument.uri))
    const key = pathKey(path)
    if (paths.has(key)) throw Error('Duplicate workspace edit target.')
    paths.add(key)
    const before = await source(host, path)
    const doc = docs.get(key)
    if ((doc && doc.text !== before) || (textDocument.version != null && textDocument.version !== doc?.version)) {
      throw Error(`Stale server edit: ${path}`)
    }
    const position = lineOffsets(before)
    const ranges = edits
      .map(({ range, newText }) => ({
        start: position(range.start),
        end: position(range.end),
        newText,
      }))
      .sort((a, b) => a.start - b.start)
    let cursor = 0
    let after = ''
    for (const { start, end, newText } of ranges) {
      if (start < cursor || end < start) throw Error('Overlapping or reversed edit ranges.')
      after += before.slice(cursor, start) + newText
      cursor = end
    }
    after += before.slice(cursor)
    if (after === before) continue
    if (after.includes('\0') || !after.isWellFormed() || Buffer.byteLength(after) > limit)
      throw Error('Expected a UTF-8 text edit up to 4 MiB.')
    size += before.length + after.length
    if (size > 16 * 1024 * 1024) throw Error('Workspace edit too large.')
    preview += patch(relative(host.root, path).split(sep).join('/'), before, after)
    if (preview.length > 32000) throw Error('Workspace edit too large to review safely.')
    plan.push({ path, before, after })
  }
  if (!plan.length) return `No ${operation} changes.`
  if (host.clean(preview) !== preview) throw Error('Cannot review a sensitive workspace edit.')
  if (!apply) return `Preview only; pass apply=true to request approval.\n${preview}`
  await host.approve(`Apply ${operation} in ${plan.length} file(s)`, preview)
  let attempted = 0
  try {
    // Open and recheck every target *after* approval, before writing any file. Keep the
    // verified handles so a swapped path cannot redirect a later write or rollback.
    const identities = new Set<string>()
    for (const change of plan) {
      host.check()
      const handle = (change.handle = await open(
        await host.file(change.path),
        constants.O_RDWR | (constants.O_NOFOLLOW || 0)
      ))
      const info = await handle.stat({ bigint: true })
      const current = await stat(await host.file(change.path), { bigint: true })
      const identity = `${info.dev}:${info.ino}`
      if (
        identities.has(identity) ||
        current.dev !== info.dev ||
        current.ino !== info.ino ||
        info.nlink !== 1n ||
        info.size !== BigInt(Buffer.byteLength(change.before)) ||
        (await handle.readFile('utf8')) !== change.before
      ) {
        throw Error(`Workspace edit target changed: ${change.path}`)
      }
      identities.add(identity)
    }
    for (const change of plan) {
      host.check()
      attempted++
      await replace(change.handle!, change.after)
    }
    host.check()
  } catch (error) {
    const failed: string[] = []
    for (const change of plan.slice(0, attempted)) {
      try {
        await replace(change.handle!, change.before)
      } catch {
        failed.push(change.path)
      }
    }
    if (failed.length) throw Error(`Workspace edit and rollback failed; inspect ${failed.join(', ')}: ${error}`)
    throw error
  } finally {
    await Promise.all(plan.map((change) => change.handle?.close()))
  }
  return `Applied ${operation} in ${plan.length} file(s).\n${preview}`
}
