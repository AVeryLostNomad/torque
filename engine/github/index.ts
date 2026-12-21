import type { Identity } from '../protocol.ts'
import type { Member, Repo, Role } from '../types.ts'
import { checkLogin, checkRepo, GitHubError, json, numericId, pages, rest } from './api.ts'

export { deviceLogin, ghToken } from './auth.ts'
export { identity } from './api.ts'
export { file, files } from './files.ts'
export { boards, issues, moveCard } from './projects.ts'

type Permissions = { admin?: boolean; maintain?: boolean; push?: boolean; triage?: boolean; pull?: boolean }
type Repository = {
  id: number
  full_name: string
  default_branch: string
  private: boolean
  visibility?: string
  permissions?: Permissions
  description: string | null
  updated_at: string | null
}
type Collaborator = { id: number; login: string; type: string; permissions?: Permissions; role_name: string }

function role(permissions?: Permissions): Role | undefined {
  if (permissions?.admin === true) return 'owner'
  if (permissions?.maintain === true || permissions?.push === true) return 'editor'
  if (permissions?.triage === true || permissions?.pull === true) return 'viewer'
}

function asRepo(row: Repository, role: Role): Repo {
  return {
    id: numericId(row.id),
    fullName: checkRepo(row.full_name),
    defaultBranch: row.default_branch,
    private: row.private,
    role,
    description: row.description ?? undefined,
    updatedAt: row.updated_at ?? undefined,
  }
}

const affiliated = '/user/repos?affiliation=owner,collaborator,organization_member&sort=full_name'

export async function repos(token: string, signal?: AbortSignal): Promise<Repo[]> {
  const result: Repo[] = []
  for await (const page of pages<Repository>(token, affiliated, signal)) {
    for (const row of page) {
      const access = role(row.permissions)
      if (access) result.push(asRepo(row, access))
    }
  }
  return result
}

export async function repository(token: string, repo: string, signal?: AbortSignal): Promise<Repo> {
  const row = await json<Repository>(await rest(token, `/repos/${checkRepo(repo)}`, signal))
  const access = role(row.permissions)
  if (!access || row.full_name.toLowerCase() !== repo.toLowerCase()) throw new Error('No GitHub repository access')
  // GET /repos reports pull even for strangers on public repositories. Check
  // explicit affiliation by immutable ID before admitting a read-only viewer.
  if (access === 'viewer' && (!row.private || row.visibility === 'internal') && !row.permissions?.triage) {
    for await (const page of pages<Repository>(token, affiliated, signal)) {
      if (page.some((candidate) => candidate.id === row.id)) return asRepo(row, access)
    }
    throw new Error('GitHub repository membership required')
  }
  return asRepo(row, access)
}

export function privateRepoName(owner: Identity, name: string) {
  numericId(owner.id)
  if (typeof name !== 'string' || !/^[a-zA-Z0-9._-]{1,100}$/.test(name) || /^(?:\.|\.\.)$|\.git$/i.test(name))
    throw new Error('Use a GitHub name of 1–100 letters, numbers, dots, underscores or hyphens, without a .git suffix.')
  return checkRepo(`${checkLogin(owner.login)}/${name}`)
}

async function ownedPrivate(response: Response, owner: Identity, fullName: string, expectedId?: number) {
  const row = await json<Repository & { owner: Identity }>(response)
  if (
    row?.full_name !== fullName ||
    row.owner?.id !== owner.id ||
    row.owner.login !== owner.login ||
    row.private !== true ||
    row.visibility !== 'private' ||
    (expectedId !== undefined && row.id !== expectedId)
  ) throw new Error('GitHub did not confirm the same private repository and owner. No files were sent.')
  return { ...asRepo(row, 'owner'), id: numericId(row.id) }
}

export async function createPrivateRepository(token: string, owner: Identity, name: string) {
  const fullName = privateRepoName(owner, name)
  let response: Response
  try {
    response = await rest(token, '/user/repos', undefined, {
      method: 'POST',
      data: { name, private: true, auto_init: false },
    })
  } catch (error) {
    if (error instanceof GitHubError && error.status === 422)
      throw new Error('GitHub could not create this repository. Choose a different name; existing repositories are never reused.')
    throw error
  }
  if (response.status !== 201) throw new Error('GitHub did not confirm creation of a new repository.')
  return ownedPrivate(response, owner, fullName)
}

export async function verifyPrivateRepository(token: string, owner: Identity, fullName: string, id: number) {
  numericId(id)
  if (privateRepoName(owner, checkRepo(fullName).split('/')[1]) !== fullName)
    throw new Error('Sign in with the GitHub account that created this project.')
  return ownedPrivate(await rest(token, `/repos/${fullName}`), owner, fullName, id)
}

export async function collaborators(token: string, repo: string, signal?: AbortSignal): Promise<Member[]> {
  const result: Member[] = []
  for await (const page of pages<Collaborator>(
    token,
    `/repos/${checkRepo(repo)}/collaborators?affiliation=all`,
    signal
  )) {
    for (const user of page) {
      if (user.type !== 'User') continue
      const access = role(user.permissions) ?? collaboratorRole(user.role_name)
      result.push({ login: checkLogin(user.login), id: numericId(user.id), role: access })
    }
  }
  return result
}

// Open a pull request for a pushed branch, or return the one already open for
// it. The address is opened in a browser afterwards: accept nothing except a
// pull request page of this repository.
export async function pullRequest(
  token: string,
  repo: string,
  head: string,
  base: string,
  title: string,
  signal?: AbortSignal
): Promise<string> {
  const path = `/repos/${checkRepo(repo)}/pulls`
  let pull: { html_url?: unknown } | undefined
  try {
    pull = await json(await rest(token, path, signal, { method: 'POST', data: { title, head, base } }))
  } catch (error) {
    if (!(error instanceof GitHubError) || error.status !== 422) throw error
    const query = new URLSearchParams({ head: `${repo.slice(0, repo.indexOf('/'))}:${head}`, base, state: 'open' })
    const open = await json<unknown>(await rest(token, `${path}?${query}`, signal))
    pull = Array.isArray(open) ? open[0] : undefined
    if (!pull)
      throw new Error('GitHub did not open a pull request. Check that the branch has new commits and its base exists.')
  }
  const url = pull?.html_url
  const prefix = `https://github.com/${repo.toLowerCase()}/pull/`
  if (typeof url !== 'string' || !url.toLowerCase().startsWith(prefix) || !/^\d+$/.test(url.slice(prefix.length)))
    throw new Error('Invalid GitHub response')
  return url
}

function collaboratorRole(name: string): Role {
  switch (name) {
    case 'admin':
      return 'owner'
    case 'maintain':
    case 'write':
    case 'push':
      return 'editor'
    case 'moderate':
    case 'triage':
    case 'read':
    case 'pull':
      return 'viewer'
    default:
      throw new Error('Missing GitHub collaborator permissions')
  }
}

export async function invite(
  token: string,
  repo: string,
  login: string,
  role: Role,
  signal?: AbortSignal
): Promise<void> {
  const path = `/repos/${checkRepo(repo)}`
  checkLogin(login)
  if (role !== 'owner' && role !== 'editor' && role !== 'viewer') throw new Error('Invalid collaborator role')
  if (role !== 'editor') {
    // Personal repositories always grant push; never silently upgrade a viewer.
    const { owner } = await json<{ owner: { type: string } }>(await rest(token, path, signal))
    if (owner.type !== 'Organization') throw new Error('Personal GitHub repositories only support editor invitations')
  }
  const permission = { owner: 'admin', editor: 'push', viewer: 'pull' }[role]
  const response = await rest(token, `${path}/collaborators/${login}`, signal, { method: 'PUT', data: { permission } })
  await response.body?.cancel()
}
