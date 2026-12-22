import { realpathSync } from 'node:fs'
import { parse } from 'node:path'
import { checkRepo, numericId } from '../github/api.ts'
import type { DirectRequest, Tool, Toolbox } from './contracts.ts'
import { clean } from './extensions/common.ts'
import { clip } from './loop/context.ts'
import { visible } from './loop/safety.ts'
import { gitResource, originRepo } from './resources/git.ts'
import { grepInput, readInput, search, select, selector } from './resources/text.ts'
import { indices, options, privateField } from './workspace/formats/selection.ts'
import { Workspace } from './workspace/safe.ts'

const schemes = /^(git|pr|issue|https?|history|memory|proc|agent):\/\//i
const githubSyntax =
  'Use pr://[owner/repo/]N[/diff|files|comments|reviews|review_comments] or issue://[owner/repo/]N[/comments]. Lists accept ?page=N.'

async function githubResource(ws: Workspace, reader: Tool, scheme: string, address: string, params: URLSearchParams) {
  const parts = address ? address.split('/') : []
  // N/comments refers to origin, never a repository called "comments".
  const explicit = parts.length >= 3 || (parts.length === 2 && !/^\d+$/.test(parts[0]))
  const ownerRepo = explicit ? checkRepo(parts.splice(0, 2).join('/')) : undefined
  const [id, sub] = parts
  if (parts.length > 2 || (id !== undefined && !/^[1-9]\d*$/.test(id))) throw Error(githubSyntax)
  if (
    sub !== undefined &&
    sub !== 'comments' &&
    (scheme !== 'pr' || !['diff', 'files', 'reviews', 'review_comments'].includes(sub))
  )
    throw Error(githubSyntax)
  const number = id ? numericId(Number(id)) : undefined
  options(params, ...(!id || (sub && sub !== 'diff') ? ['page'] : []))
  const page = params.get('page') ?? '1'
  if (!/^[1-9]\d{0,6}$/.test(page)) throw Error(githubSyntax)
  const repo = ownerRepo ?? checkRepo(await originRepo(ws))
  ws.signal.throwIfAborted()
  const { text } = await reader.run({ repo, number, kind: sub || scheme, page: Number(page) })
  if (sub === 'diff' || text.endsWith('[Output truncated]')) return text
  // The GitHub reader returns compact JSON. Format records for line selectors and grep.
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return text
  }
}

function history(req: DirectRequest, address: string, params: URLSearchParams) {
  options(params, 'turns')
  if (address && params.has('turns')) throw Error('Use history://N or history://?turns=1,3-5,-2.')
  const history = req.history ?? []
  const turns: number[] = []
  for (let i = 0; i < history.length; i++) if (history[i].role === 'user') turns.push(i)
  if (!turns.length) return 'No prior conversation.'
  const selected: string[] = []
  const seen = new Set<number>()
  for (const n of indices(address || params.get('turns') || '', turns.length)) {
    if (seen.has(n)) throw Error('Use non-overlapping history turns.')
    seen.add(n)
    const lines: string[] = []
    const end = turns[n] ?? history.length
    for (let i = turns[n - 1]; i < end; i++) {
      const item = history[i]
      if (item.role === 'tool') continue
      const text = visible(item.text)
      if (text) lines.push(`${item.role}: ${text}`)
    }
    selected.push(`Turn ${n}\n${lines.join('\n')}`)
  }
  return selected.join('\n\n')
}

function decode(source: string) {
  try {
    return decodeURIComponent(source)
  } catch (error) {
    if (!(error instanceof URIError)) throw error
    throw Error('Malformed resource URI. Use UTF-8 percent encoding.')
  }
}

function sanitize(ws: Workspace, text: string) {
  return clean(ws.req, ws.clean(text))
}

async function load(ws: Workspace, tools: Map<string, Tool>, scheme: string, source: string) {
  const decoded = decode(source)
  if (/[\x00-\x1f\x7f\\]/.test(decoded) || sanitize(ws, source) !== source || sanitize(ws, decoded) !== decoded)
    throw Error('Use a resource path without credentials, backslashes or control characters.')
  ws.checkContent(decoded)
  if (scheme === 'http' || scheme === 'https') {
    const reader = tools.get('web_read')
    if (!reader) throw Error('web_read is unavailable this turn.')
    const url = URL.parse(source)
    if (!url || url.username || url.password || [...url.searchParams.keys()].some(privateField))
      throw Error('Use a public HTTP(S) URL without credentials.')
    return (await reader.run({ url: source })).text
  }
  const [raw, query] = source.slice(scheme.length + 3).split(/\?(.*)/s)
  const address = decode(raw)
  const params = new URLSearchParams(query)
  if (scheme === 'git') return gitResource(ws, tools, address, params)
  if (scheme === 'history') return history(ws.req, address, params)
  if (scheme === 'agent' || scheme === 'proc') {
    options(params)
    const reader = tools.get(scheme === 'agent' ? 'task_result' : 'shell_job')
    if (!reader) throw Error(`${scheme} resources are unavailable this turn.`)
    if (scheme === 'proc') return (await reader.run({ id: address, action: 'status' })).text
    const parts = address.split('/')
    if (parts.length > 2) throw Error('Use agent://task-N[/field].')
    return (await reader.run({ id: parts[0], field: parts[1] })).text
  }
  if (scheme === 'memory') {
    const reader = tools.get('recall')
    if (!ws.req.memory || !reader?.readOnly) throw Error('Project memory is unavailable this turn.')
    options(params)
    if (address && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(address)) throw Error('Use memory:// or memory://ID.')
    return (await reader.run(address ? { id: address } : {})).text
  }
  const reader = tools.get('github_read')
  if (!reader) throw Error('github_read is unavailable this turn.')
  return githubResource(ws, reader, scheme, address, params)
}

export function bindResources(req: DirectRequest, boxes: Toolbox[]): void {
  // Only installed readers are reachable. Restricted turns do not load web/GitHub
  // extensions; never recreate them from the request or invoke the mutating CLI.
  const tools = new Map<string, Tool>()
  for (const box of boxes) for (const tool of box.tools) if (!tools.has(tool.name)) tools.set(tool.name, tool)
  if (!tools.has('read') && !tools.has('grep')) return
  const root = realpathSync(req.cwd)
  if (root === parse(root).root) throw Error('Select a checkout directory.')
  const ws = new Workspace(root, req)
  const paths = ['history://?turns=-2']
  if (tools.has('git_history'))
    paths.unshift('git://status, git://diff[/staged|unstaged|A..B], git://log[/REF]?limit=N, git://show/REF:path')
  if (req.memory && tools.has('recall')) paths.push('memory://[id]')
  if (tools.has('task_result')) paths.push('agent://task-N[/field]')
  if (tools.has('shell_job')) paths.push('proc://job-id (approval)')
  if (tools.has('github_read'))
    paths.push('pr://[owner/repo/]N[/diff|files|comments|reviews|review_comments], issue://[owner/repo/]N[/comments]')
  if (tools.has('web_read')) paths.push('public HTTP(S) via web_read')
  const help = ` Resource paths: ${paths.join(', ')}. Append :N-M (web: #L1-L3).`

  for (const box of boxes) {
    if (!box.tools.some((t) => t.name === 'read' || t.name === 'grep')) continue
    box.tools = box.tools.map((tool) => {
      if (tool.name !== 'read' && tool.name !== 'grep') return tool
      return {
        ...tool,
        description: tool.description + help,
        async run(input) {
          const path = input && typeof input === 'object' && 'path' in input && input.path
          const match = typeof path === 'string' && schemes.exec(path)
          if (!match) return tool.run(input)
          req.signal.throwIfAborted()
          const schema = tool.name === 'read' ? readInput : grepInput
          const parsed = schema.safeParse(input)
          if (!parsed.success) throw Error(`Invalid ${tool.name} arguments. Check the input schema.`)
          const args = parsed.data
          const scheme = match[1].toLowerCase()
          const { source, lines, summary } = selector(args.path, scheme === 'http' || scheme === 'https')
          if ('glob' in args && args.glob) {
            const glob = new Bun.Glob(args.glob)
            if (!glob.match(source) && !glob.match(source.slice(source.lastIndexOf('/') + 1)))
              return { text: 'No matches.' }
          }
          const grep = 'pattern' in args ? search(args, source, lines) : undefined
          const raw = await load(ws, tools, scheme, source)
          req.signal.throwIfAborted()
          // Sanitize the whole document before selection or matching, not just the result.
          if (scheme === 'git') ws.checkContent(raw)
          const text = sanitize(ws, raw)
          if (scheme !== 'git') ws.checkContent(text)
          const output = grep ? grep(text) : select(text, lines, summary || ('summary' in args && !!args.summary))
          return { text: clip(output, 23_900) }
        },
      }
    })
  }
}
