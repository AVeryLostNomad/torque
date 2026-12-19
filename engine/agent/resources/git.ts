import { fields, github } from '../../git/process.ts'
import type { Tool } from '../contracts.ts'
import { options } from '../workspace/formats/selection.ts'
import { repository } from '../workspace/git.ts'
import { allowed, checkPath, textOf, type Workspace } from '../workspace/safe.ts'

type Git = (args: string[]) => Promise<Buffer>
const syntax = 'Use git://status, git://diff[/staged|unstaged|BASE|A..B|A...B], git://log[/REF]?limit=20 or git://show/REF[:path]. Optional ?path=checkout/file.'

export async function originRepo(ws: Workspace) {
  const git = await repository(ws)
  // Never forward a remote URL, including one with embedded credentials.
  const raw = await git(['config', '--local', '--get-all', 'remote.origin.url'], undefined, true)
  const repo = github(raw.toString().replace(/\r?\n$/, ''))
  if (!repo) throw Error('No unambiguous GitHub origin. Specify pr://owner/repo/N or issue://owner/repo/N.')
  return repo
}

// Resolve only simple ref names (including branch paths) and ancestry suffixes.
// Never let Git parse a path, option, reflog selector or search expression as a rev.
async function commit(git: Git, ref: string) {
  if (ref.length > 256 || ref.includes('..') || ref.includes('./') ||
      !/^[\w][\w.-]*(?:\/[\w][\w.-]*)*(?:[~^]\d{0,4}){0,8}$/.test(ref))
    throw Error(`Unsafe Git ref. ${syntax}`)
  return (await git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).toString().trimEnd()
}

async function show(git: Git, ref: string, path?: string) {
  let object = await commit(git, ref)
  if (path) {
    const [entry] = fields(await git(['ls-tree', '-z', object, '--', path]))
    if (!entry) throw Error('No such path at this revision. Use git://show/REF:path.')
    const [mode, , id] = entry.split('\t', 1)[0].split(' ')
    object = id
    if (mode === '100644' || mode === '100755') {
      const text = textOf(await git(['cat-file', 'blob', object]))
      if (text === undefined) throw Error('Expected a UTF-8 Git blob.')
      return text
    }
    if (mode !== '040000') throw Error('Cannot read Git links or submodules.')
  }
  const names: string[] = []
  for (const row of fields(await git(['ls-tree', '-z', object]))) {
    const name = row.slice(row.indexOf('\t') + 1)
    if (allowed(name) && /^(?:100644|100755|040000) /.test(row)) names.push(name + (row.startsWith('040000') ? '/' : ''))
  }
  return names.join('\n') || '(empty directory)'
}

async function diff(ws: Workspace, git: Git, range: string, path?: string) {
  const args = ['diff', '--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', range]
  const changed = fields(await git([...args, '--name-only', '-z', '--', ...(path ? [path] : [])]))
  const paths: string[] = []
  let size = 0
  for (const file of changed) {
    if (!allowed(file)) continue
    if ((size += file.length + 3) > 24_000) throw Error('Too many changes. Narrow with ?path=checkout/file.')
    await ws.locate(file)
    paths.push(file)
  }
  if (!paths.length) return 'No tracked changes.'
  // A file can become a directory between commits. A literal pathspec for
  // the old file must not inadvertently include a new, private descendant.
  if (paths.length !== changed.length) {
    const included = new Set(paths)
    for (const file of changed) {
      if (included.has(file)) continue
      for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1))
        if (included.has(file.slice(0, i))) throw Error('Diff includes private descendants. Narrow with ?path=checkout/file.')
    }
  }
  return (await git([...args, '--', ...paths])).toString()
}

export async function gitResource(ws: Workspace, tools: Map<string, Tool>, address: string, params: URLSearchParams) {
  const [kind, rest = ''] = address.split(/\/(.*)/s)
  if (kind && !['status', 'diff', 'log', 'show'].includes(kind)) throw Error(syntax)
  options(params, 'path', ...(kind === 'log' ? ['limit'] : []))
  const path = params.has('path') ? checkPath(params.get('path')!) : undefined
  const name = kind === 'log' || kind === 'show' ? 'git_history' : kind === 'diff' ? 'git_diff' : 'git_status'
  const reader = tools.get(name)
  if (!reader?.readOnly) throw Error('Git reading is unavailable this turn.')
  if (kind === 'show') {
    const [ref, file] = rest.split(/:(.*)/s)
    if (!ref || (file !== undefined && path)) throw Error(syntax)
    const target = file === undefined ? path : checkPath(file)
    if (target) await ws.locate(target)
    return show(await repository(ws), ref, target)
  }
  if (!kind || kind === 'status') {
    if (rest || (!kind && address)) throw Error(syntax)
    return (await reader.run({ path })).text
  }
  if (kind === 'diff' && ['', 'staged', 'unstaged', 'both'].includes(rest))
    return (await reader.run({ path, scope: rest || 'both' })).text
  const limit = params.get('limit') ?? '20'
  if (!/^(?:[1-9]\d?|100)$/.test(limit)) throw Error('Use ?limit=1..100 for git://log.')
  if (!rest) return (await reader.run({ path, limit: Number(limit) })).text

  const git = await repository(ws)
  const [left, op, right, extra] = rest.split(/(\.{2,3})/)
  if (extra || !left || (op && !right)) throw Error(syntax)
  const first = await commit(git, left)
  const range = op ? first + op + await commit(git, right) : first
  if (kind === 'diff') return diff(ws, git, range, path)
  const output = await git(['log', '--no-patch', '--no-decorate', '--no-notes', '--format=%h %cs %s',
    `-${limit}`, range, '--', ...(path ? [path] : [])])
  return output.toString().trimEnd() || 'No commits for this selection.'
}
