import { realpath } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import { z } from 'zod'
import { statIfPresent } from '../../git/files.ts'
import { fields, MiB } from '../../git/process.ts'
import { repository } from '../workspace/git.ts'
import { allowed, checkPath, pathInput, textOf, type Workspace } from '../workspace/safe.ts'

export type Git = (args: string[], input?: string, allowEmpty?: boolean) => Promise<Buffer>
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
export const selection = z.strictObject({
  paths: z.array(pathInput).min(1).max(100),
  source: z.enum(['worktree', 'index']).optional(),
})
const group = selection.extend({
  id,
  message: z.string().trim().min(1).max(4096),
  dependsOn: z.array(id).max(32).optional(),
})
export const plan = z.strictObject({ groups: z.array(group).min(1).max(32) })
export type Group = z.infer<typeof group>

export function ordered(groups: Group[]) {
  const byId = new Map(groups.map((entry) => [entry.id, entry]))
  if (byId.size !== groups.length) throw Error('Duplicate commit group id.')
  const visiting = new Set<string>()
  const result = new Set<Group>()
  function visit(entry: Group) {
    if (result.has(entry)) return
    if (visiting.has(entry.id)) throw Error('Cycle in commit dependencies.')
    visiting.add(entry.id)
    for (const dep of entry.dependsOn || []) {
      const required = byId.get(dep)
      if (!required) throw Error(`Unknown commit dependency: ${dep}`)
      visit(required)
    }
    visiting.delete(entry.id)
    result.add(entry)
  }
  for (const entry of groups) visit(entry)
  return [...result]
}

async function ignored(git: Git, paths: string[]) {
  if (!paths.length) return new Set<string>()
  // check-ignore treats literal pathspec magic as an error. Its stdin is a list
  // of filenames, not globs; path validation also excludes ':' magic prefixes.
  const output = await git(
    ['--no-literal-pathspecs', 'check-ignore', '-z', '--no-index', '--stdin'],
    paths.join('\0') + '\0',
    true
  )
  return new Set(fields(output))
}

export async function overview(ws: Workspace) {
  const git = await repository(ws)
  const status = await git([
    'status', '--porcelain=v1', '-z', '--no-renames', '--ignore-submodules=all', '--untracked-files=all',
  ])
  const rows = fields(status).filter((row) => allowed(row.slice(3)))
  const hidden = await ignored(git, rows.map((row) => row.slice(3)))
  const visible = rows.filter((row) => !hidden.has(row.slice(3)))
  return { text: visible.length ? `Index / worktree (?? untracked):\n${visible.join('\n')}` : 'No public changes.' }
}

type Entry = { mode: string; oid: string }
export type Change = { path: string; next?: Entry; text?: string }
function entries(data: Buffer, paths: Set<string>, staged: boolean) {
  const result = new Map<string, Entry>()
  for (const row of fields(data)) {
    const parts = (staged ? /^H (100644|100755) ([a-f0-9]+) 0\t(.+)$/ : /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/).exec(row)
    if (!parts || !paths.has(parts[3])) throw Error('Select exact regular files, not directories, submodules, links or special index entries.')
    result.set(parts[3], { mode: parts[1], oid: parts[2] })
  }
  return result
}

function same(a?: Entry, b?: Entry) {
  return a?.mode === b?.mode && a?.oid === b?.oid
}

function publicText(ws: Workspace, text: string) {
  ws.checkContent(text)
  if (ws.clean(text) !== text) throw Error('Cannot commit sensitive content.')
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]|\r(?!\n)/.test(text) || !text.isWellFormed())
    throw Error('Cannot review control characters or invalid Unicode.')
  return text
}

async function blob(ws: Workspace, git: Git, entry: Entry) {
  const text = textOf(await git(['cat-file', 'blob', entry.oid]))
  if (text === undefined) throw Error('Only UTF-8 text changes can be reviewed.')
  return publicText(ws, text)
}

export async function checkout(ws: Workspace) {
  const git = await repository(ws)
  const [dirs, rev, symbolic, conflicts, flags] = await Promise.all([
    git(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-object-format']),
    git(['rev-parse', '--verify', '--quiet', 'HEAD'], undefined, true),
    git(['symbolic-ref', '-q', 'HEAD'], undefined, true),
    git(['ls-files', '-u', '-z']),
    git(['config', '--type=bool', '--get', 'core.filemode'], undefined, true),
  ])
  const [dir, common, format] = dirs.toString().trimEnd().split('\n')
  const head = rev.toString().trim()
  const ref = symbolic.toString().trim() || 'HEAD'
  if (format !== 'sha1' && format !== 'sha256') throw Error('Unsupported Git object format.')
  if (ref !== 'HEAD' && !ref.startsWith('refs/heads/')) throw Error('HEAD is not a local branch.')
  const unexpected = relative(dir, common)
    ? relative(join(common, 'worktrees'), dirname(dir))
    : relative(join(ws.root, '.git'), dir)
  if (unexpected || relative(dir, await realpath(dir)) || relative(common, await realpath(common)))
    throw Error('Invalid checkout metadata.')
  const index = join(dir, 'index')
  const [stat, metadata, ...pending] = await Promise.all([index, dir, ...[
    'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer',
  ].map((name) => join(dir, name))].map(statIfPresent))
  if (conflicts.length || pending.some(Boolean)) throw Error('Finish the current Git operation before committing.')
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('Unsafe Git index.')
  const state = JSON.stringify([dir, metadata?.dev, metadata?.ino, ref, head, format, stat?.ino, stat?.ctimeMs, stat?.size])
  return { git, head, ref, format, index, dir, stat, state, fileMode: flags.toString().trim() !== 'false' }
}

export async function review(ws: Workspace, groups: Group[]) {
  const all = groups.flatMap((entry) => entry.paths.map(checkPath))
  if (all.length > 100 || all.join(' ').length > 16_000) throw Error('Select fewer files.')
  if (new Set(all.map((path) => path.normalize('NFC').toLowerCase())).size !== all.length)
    throw Error('Select each path only once per commit plan.')
  const repo = await checkout(ws)
  const { git, head, format } = repo
  const paths = new Set(all)
  const [hidden, base, staged, conflicts, attrs, autocrlf] = await Promise.all([
    ignored(git, all),
    head ? git(['ls-tree', '-z', head, '--', ...all]) : Buffer.alloc(0),
    git(['ls-files', '-v', '--stage', '-z', '--', ...all]),
    // update-index --index-info can silently remove a staged file "a"
    // when asked to insert "a/b". Never allow implicit replacements.
    git(['ls-files', '--killed', '-z', '--', ...all]),
    git(['check-attr', '-z', '--stdin', 'filter', 'working-tree-encoding', 'ident', 'text', 'eol'], all.join('\0') + '\0'),
    git(['config', '--get', 'core.autocrlf'], undefined, true),
  ])
  if (hidden.size) throw Error('Cannot commit ignored files.')
  if (conflicts.length) throw Error('Selected path would replace another index entry.')
  const previous = entries(base, paths, false)
  const index = entries(staged, paths, true)
  const attributes = fields(attrs)
  const normalize = new Set<string>()
  const auto = /^(true|input)$/i.test(autocrlf.toString().trim())
  const binary = new Set<string>()
  for (let i = 0; i < attributes.length; i += 3) {
    const path = attributes[i], name = attributes[i + 1], value = attributes[i + 2]
    if (name === 'text') {
      if (value === 'unset') binary.add(path)
      else if (auto || value === 'set' || value === 'auto') normalize.add(path)
    } else if (name === 'eol') {
      if (value === 'crlf' || value === 'lf') normalize.add(path)
    } else if (value !== 'unspecified' && value !== 'unset') {
      throw Error('Cannot commit files with filters, working-tree-encoding or ident conversion.')
    }
  }
  const checked = new Set<string>()
  const changes = new Map<string, Change>()
  let detail = `Target: ${repo.ref} at ${head || '(initial commit)'}\n`
  let total = 0
  for (const { id, paths, message, source = 'worktree' } of groups) {
    publicText(ws, message)
    detail += `\nGroup ${id} (${source})\nMessage: ${JSON.stringify(message)}\nFiles: ${JSON.stringify(paths)}\n`
    for (const path of paths) {
      const target = await ws.locate(path)
      for (let dir = dirname(target); dir !== ws.root && !checked.has(dir); dir = dirname(dir)) {
        if (await statIfPresent(join(dir, '.git'))) throw Error('Select files in this checkout, not a nested repository.')
        checked.add(dir)
      }
      const before = previous.get(path)
      const cached = index.get(path)
      const old = before ? await blob(ws, git, before) : undefined
      let next: Entry | undefined, text: string | undefined
      if (source === 'index') {
        next = cached
        if (next) text = await blob(ws, git, next)
      } else {
        const stat = await statIfPresent(target)
        if (stat) {
          if (!stat.isFile()) throw Error('Select individual regular files.')
          text = publicText(ws, await ws.text(path))
          if (normalize.has(path) && !binary.has(path) && !old?.includes('\r\n')) text = text.replaceAll('\r\n', '\n')
          const mode = repo.fileMode ? (stat.mode & 0o100 ? '100755' : '100644') : (cached?.mode ?? before?.mode ?? '100644')
          const oid = new Bun.CryptoHasher(format === 'sha1' ? 'sha1' : 'sha256')
            .update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex')
          next = { mode, oid }
        }
        if (!same(cached, before) && !same(cached, next))
          throw Error('Partially staged file. Commit the index version first to preserve other edits.')
      }
      if (same(before, next)) throw Error(`No ${source} change: ${path}`)
      if ((total += text?.length ?? 0) > 16 * MiB) throw Error('Too much content. Select fewer files.')
      const diff = createTwoFilesPatch(
        before ? `a/${path}` : '/dev/null',
        next ? `b/${path}` : '/dev/null',
        old ?? '',
        text ?? '',
        '',
        '',
        { context: 3, timeout: 1000 }
      )
      if (!diff) throw Error('Diff too complex to review.')
      detail += `\n${path}: ${before?.mode ?? 'absent'} → ${next?.mode ?? 'absent'}\n${diff}`
      if (detail.length > 24_000) throw Error('Diff too large for full review. Select fewer files.')
      changes.set(path, { path, next, text: source === 'worktree' ? text : undefined })
    }
  }
  const fingerprint = JSON.stringify([repo.state, [...changes.values()].map(({ next }) => next), [...index]])
  return { repo, groups, changes, detail: publicText(ws, detail), fingerprint }
}
