import { isAbsolute } from 'node:path'
import type { GitView, Incoming } from '../types.ts'
import { git, github, text } from './process.ts'

type Tip = { source: string; tip: string; remote: boolean }
type Comparison = Pick<GitView, 'incoming' | 'tracking'>
type Access = { repo?: string; token?: string; offline: boolean }
const interval = 60_000

// A new conversation branch usually has no upstream. Check its namesake AND
// the project branch it forked from. Respect a differently named upstream.
async function targets(cwd: string, branch: string, base: string) {
  const names = [...new Set([branch, base].filter(name => name && name !== 'HEAD'))]
  const byRemote = new Map<string, Set<string>>()
  let source = ''
  if (!names.length) return { byRemote, source }
  const remotes = (await text(cwd, ['remote'])).split('\n').filter(Boolean)
  if (!remotes.length) return { byRemote, source }
  const refs = names.map(name => `refs/heads/${name}`)
  const format = '%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)'
  const lines = (await text(cwd, ['for-each-ref', `--format=${format}`, '--', ...refs])).split('\n')
  for (const ref of refs) {
    const [, tracked, upstream] = lines.find(line => line.startsWith(ref + '\0'))?.split('\0') ?? []
    const remote = tracked && tracked !== '.' ? tracked : 'origin'
    if (!remotes.includes(remote) || !/^[\w][\w.-]*$/.test(remote)) continue
    const head = tracked === remote && upstream?.startsWith('refs/heads/') ? upstream : ref
    if (ref === `refs/heads/${branch}`) source = `${remote}/${head.slice('refs/heads/'.length)}`
    const heads = byRemote.get(remote) ?? new Set<string>()
    byRemote.set(remote, heads.add(head))
  }
  return { byRemote, source }
}

// Ask for only the two relevant heads. A not-yet-pushed or deleted branch is
// a normal absence, not a failed fetch or a reason to offer its stale copy.
async function fetchTips(cwd: string, remote: string, heads: Set<string>, access: Access, signal: AbortSignal) {
  const url = await text(cwd, ['remote', 'get-url', '--', remote])
  if (access.offline && !isAbsolute(url) && !url.startsWith('file://')) return []
  const token = access.repo && /^https:\/\/github\.com\//i.test(url) &&
    github(url)?.toLowerCase() === access.repo.toLowerCase() ? access.token : undefined
  const options = { token, isolated: true, background: signal }
  const advertised = await text(cwd, ['ls-remote', '--refs', '--heads', '--', remote, ...heads], options)
  const tips: Tip[] = []
  const specs: string[] = []
  for (const line of advertised.split('\n')) {
    const [tip, ref] = line.split('\t')
    if (!heads.has(ref) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tip)) continue
    const source = `${remote}/${ref.slice('refs/heads/'.length)}`
    const tracking = `refs/remotes/${source}`
    const known = await text(cwd, ['show-ref', '--verify', '--hash', '--', tracking], { allow: [1, 128] })
    if (known !== tip) specs.push(`+${ref}:${tracking}`)
    tips.push({ source, tip, remote: true })
  }
  if (specs.length) {
    // Ignore configured refspecs (including mirror destinations). Background
    // fetch must not write local branches, tags, submodules or FETCH_HEAD.
    await git(cwd, ['fetch', '--no-write-fetch-head', '--no-recurse-submodules', '--no-tags',
      '--no-prune', '--no-auto-maintenance', '--refmap=', '--atomic', '--', remote, ...specs], options)
    // A push may have raced the advertisement. Show only what we retrieved.
    for (const item of tips) {
      item.tip = await text(cwd, ['show-ref', '--verify', '--hash', '--', `refs/remotes/${item.source}`])
    }
  }
  return tips
}

async function compare(cwd: string, head: string, candidates: Tip[], source: string): Promise<Comparison> {
  const incoming: Incoming[] = []
  const upstream = source && candidates.find(item => item.remote && item.source === source)
  let tracking: Comparison['tracking']
  const seen = new Set<string>()
  for (const candidate of candidates) {
    const { tip } = candidate
    if (seen.has(tip)) continue
    seen.add(tip)
    let ahead = 0, behind = 0
    if (tip !== head) {
      const counts = await text(cwd, ['rev-list', '--left-right', '--count', `${head}...${tip}`, '--'])
      ;[ahead, behind] = counts.split('\t').map(Number)
    }
    if (upstream && tip === upstream.tip) tracking = { source, ahead, behind }
    if (!behind) continue
    const log = await text(cwd, ['log', '-n', '3', '--no-show-signature', '--format=%H%x1f%s', `${head}..${tip}`, '--'])
    const commits = log.split('\n').map(line => {
      const [id, ...subject] = line.split('\x1f')
      return { id, subject: subject.join('\x1f') }
    })
    incoming.push({ ...candidate, ahead, behind, commits })
  }
  // A stale local base and its newer remote copy are one update, not two.
  const result: Incoming[] = []
  for (const item of incoming) {
    let redundant = false
    for (const other of incoming) {
      if (item.behind >= other.behind) continue
      const common = await text(cwd, ['merge-base', item.tip, other.tip], { allow: [1] })
      if (common === item.tip) { redundant = true; break }
    }
    if (!redundant) result.push(item)
  }
  return { incoming: result, tracking }
}

/** One active checkout. File status still refreshes every few seconds, but
 * network checks are coalesced and comparisons run only on changing tips. */
export class Updates {
  private controller = new AbortController()
  private tips: Tip[] = []
  private source = ''
  private cached?: { key: string; items: Promise<Comparison> }
  private last = 0
  pending?: Promise<void>
  checked = 0
  error = ''

  constructor(readonly cwd: string, readonly branch: string, readonly base: string) {}

  close() {
    this.controller.abort()
  }

  check(access: Access, force: boolean) {
    if (this.pending) return force ? this.pending : undefined
    if (!force && Date.now() - this.last < interval) return
    this.pending = this.fetch(access).finally(() => {
      this.last = Date.now()
      this.pending = undefined
    })
    return this.pending
  }

  private async fetch(access: Access) {
    const tips: Tip[] = []
    const errors: string[] = []
    const { byRemote: remotes, source } = await targets(this.cwd, this.branch, this.base)
    for (const [remote, heads] of remotes) {
      if (this.controller.signal.aborted) return
      try {
        tips.push(...await fetchTips(this.cwd, remote, heads, access, this.controller.signal))
      } catch {
        // Never surface a transport's URL, credentials or stderr in the panel.
        errors.push(remote)
      }
    }
    this.tips = tips
    this.source = source
    this.error = errors.length ? `Couldn't check ${errors.join(', ')}. Check access or network and refresh.` : ''
    this.checked = !this.error && remotes.size ? Date.now() : 0
  }

  incoming(head: string, local: string): Comparison | Promise<Comparison> {
    if (!head || (!local && !this.tips.length)) return { incoming: [] }
    const candidates = local ? [...this.tips, { source: this.base, tip: local, remote: false }] : this.tips
    const key = JSON.stringify([head, this.source, candidates])
    if (key !== this.cached?.key) {
      const items = compare(this.cwd, head, candidates, this.source).catch(error => {
        if (this.cached?.key === key) this.cached = undefined
        throw error
      })
      this.cached = { key, items }
    }
    return this.cached.items
  }
}
