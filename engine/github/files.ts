import type { FileContent, FileEntry } from '../types.ts'
import { checkRepo, graphql, rest } from './api.ts'

const textLimit = 1024 * 1024
const imageLimit = 8 * textLimit

function segments(path: string): string[] {
  if (typeof path !== 'string' || /[\\\x00-\x1f\x7f]/.test(path)) throw new Error('Invalid GitHub file path')
  const parts = path.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..'))
    throw new Error('Expected a relative GitHub file path')
  return parts
}

function checkRef(ref: string) {
  // GraphQL's object expression uses git revision syntax. Accept refs and
  // commit IDs, never an operator that can change the meaning of <ref>:<path>.
  if (
    typeof ref !== 'string' ||
    !ref ||
    ref === '@' ||
    /[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{|\.$/.test(ref) ||
    ref.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))
  ) {
    throw new Error('Invalid GitHub ref')
  }
}

// Unlike the REST Contents API, a Git tree doesn't silently drop directory
// entries after the first 1,000. Do not request the recursive tree or blobs.
const directory = `query Directory($owner: String!, $name: String!, $expression: String!) {
  repository(owner: $owner, name: $name) {
    isEmpty
    object(expression: $expression) { ... on Tree { entries { name type mode size } } }
  }
}`
type Tree = { entries?: { name: string; type: string; mode: number; size: number }[] | null }

export async function files(
  token: string,
  repo: string,
  path = '',
  ref = 'HEAD',
  signal?: AbortSignal
): Promise<FileEntry[]> {
  const [owner, name] = checkRepo(repo).split('/')
  if (path !== '') segments(path)
  checkRef(ref)
  const { repository } = await graphql<{ repository: { isEmpty: boolean; object: Tree | null } | null }>(
    token,
    directory,
    { owner, name, expression: `${ref}:${path}` },
    signal
  )
  if (repository?.isEmpty && !path) return []
  const entries = repository?.object?.entries
  if (!entries) throw new Error('GitHub directory or ref not found')
  return entries.map((entry) => ({
    name: entry.name,
    path: path ? `${path}/${entry.name}` : entry.name,
    size: entry.size,
    type: entry.type === 'tree' ? 'dir' : entry.type === 'blob' && entry.mode !== 0o120000 ? 'file' : 'other',
  }))
}

function imageType(bytes: Buffer): string | undefined {
  if (bytes.length < 12) return
  if (bytes.readUInt32BE() === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a) return 'image/png'
  if (bytes.readUInt16BE() === 0xffd8 && bytes[2] === 0xff) return 'image/jpeg'
  const magic = bytes.toString('latin1', 0, 12)
  if (magic.startsWith('GIF87a') || magic.startsWith('GIF89a')) return 'image/gif'
  if (magic.startsWith('RIFF') && magic.endsWith('WEBP')) return 'image/webp'
  if (magic.endsWith('ftypavif') || magic.endsWith('ftypavis')) return 'image/avif'
  if (magic.startsWith('BM') && bytes.readUInt32LE(6) === 0) return 'image/bmp'
  if (bytes.readUInt32BE() === 0x00000100) return 'image/x-icon'
}

async function preview(path: string, response: Response): Promise<FileContent> {
  const reader = response.body?.getReader()
  if (!reader) return { path, text: '' }
  const chunks: Uint8Array[] = []
  let size = 0
  let limit = textLimit
  let truncated = false
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    chunks.push(value)
    size += value.byteLength
    if (size <= limit) continue
    if (limit === textLimit && imageType(Buffer.concat(chunks, 12))) {
      limit = imageLimit
      if (size <= limit) continue
    }
    await reader.cancel()
    if (limit === imageLimit) return { path, binary: true, truncated: true }
    truncated = true
    break
  }
  const bytes =
    chunks.length === 1
      ? Buffer.from(chunks[0].buffer, chunks[0].byteOffset, Math.min(size, limit))
      : Buffer.concat(chunks, Math.min(size, limit))
  const mime = imageType(bytes)
  if (mime)
    return { path, image: { name: path.slice(path.lastIndexOf('/') + 1), mime, base64: bytes.toString('base64') } }
  if (bytes.includes(0)) return { path, binary: true, truncated }
  try {
    // A cap can split a UTF-8 codepoint. Leave just that incomplete tail out.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated })
    return { path, text, truncated }
  } catch (error) {
    if (error instanceof TypeError) return { path, binary: true, truncated }
    throw error
  }
}

export async function file(
  token: string,
  repo: string,
  path: string,
  ref?: string,
  signal?: AbortSignal
): Promise<FileContent> {
  const encoded = segments(path).map(encodeURIComponent).join('/')
  if (ref !== undefined) checkRef(ref)
  const query = ref === undefined ? '' : `?ref=${encodeURIComponent(ref)}`
  const response = await rest(token, `/repos/${checkRepo(repo)}/contents/${encoded}${query}`, signal, { raw: true })
  return preview(path, response)
}
