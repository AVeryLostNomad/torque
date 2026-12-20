const api = 'https://api.github.com'

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
  }
}

export function checkToken(token: string): string {
  if (typeof token !== 'string' || !/^[a-zA-Z0-9._~-]+$/.test(token)) throw new Error('Invalid GitHub token')
  return token
}

export function checkLogin(login: string): string {
  // Enterprise managed users can have an underscore in their login.
  if (typeof login !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}$/.test(login))
    throw new Error('Invalid GitHub login')
  return login
}

export function checkRepo(repo: string): string {
  if (typeof repo !== 'string' || !/^[^/]+\/[a-zA-Z0-9._-]{1,100}$/.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new Error('Expected a GitHub repository in owner/name form')
  }
  checkLogin(repo.slice(0, repo.indexOf('/')))
  return repo
}

export function numericId(id: number): number {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Missing GitHub resource ID')
  return id
}

// Keep credentials at a fixed origin, including on redirects and subsequent pages.
// Never surface response bodies, network diagnostics or JSON parse excerpts: these
// may include request credentials or private repository content.
async function request(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(30_000)
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(url, { ...init, signal: active, redirect: 'manual' })
  } catch {
    active.throwIfAborted()
    throw new Error('Could not connect to GitHub')
  }
  if (!response.ok) {
    void response.body?.cancel()
    const hint =
      response.status === 401
        ? 'Sign in again.'
        : response.status === 429 || response.headers.get('x-ratelimit-remaining') === '0'
          ? 'API rate limit exceeded.'
          : response.status === 403
            ? 'Check token scopes, organization access and SSO authorization.'
            : response.status === 404
              ? 'Resource not found or inaccessible.'
              : response.status >= 300 && response.status < 400
                ? 'Resource moved. Refresh your repositories.'
                : response.status === 422
                  ? 'Check the supplied values and repository permissions.'
                  : 'Request failed.'
    throw new GitHubError(`GitHub (${response.status}): ${hint}`, response.status)
  }
  return response
}

export async function json<T>(response: Response): Promise<T> {
  try {
    return (await response.json()) as T
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('Invalid GitHub response')
    throw error
  }
}

export function rest(
  token: string,
  path: string,
  signal?: AbortSignal,
  options?: { method?: 'PUT' | 'POST'; data?: object; raw?: boolean }
): Promise<Response> {
  return request(
    api + path,
    {
      method: options?.method,
      headers: {
        'User-Agent': 'Torque',
        'X-GitHub-Api-Version': '2022-11-28',
        Authorization: `Bearer ${checkToken(token)}`,
        Accept: options?.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        ...(options?.data && { 'Content-Type': 'application/json' }),
      },
      body: options?.data && JSON.stringify(options.data),
    },
    signal
  )
}

export async function identity(token: string, signal?: AbortSignal): Promise<{ login: string; id: number }> {
  const user = await json<{ login: string; id: number }>(await rest(token, '/user', signal))
  return { login: checkLogin(user.login), id: numericId(user.id) }
}

export async function oauth<T>(
  path: '/login/device/code' | '/login/oauth/access_token',
  params: Record<string, string>,
  signal: AbortSignal
): Promise<T> {
  return json(
    await request(
      'https://github.com' + path,
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'User-Agent': 'Torque' },
        body: new URLSearchParams(params),
      },
      signal
    )
  )
}

export async function* pages<T>(token: string, path: string, signal?: AbortSignal): AsyncGenerator<T[]> {
  const base = `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=`
  for (let page = 1; ; page++) {
    const response = await rest(token, base + page, signal)
    const values = await json<T[]>(response)
    if (!Array.isArray(values)) throw new Error('Expected a GitHub list')
    yield values
    if (!values.length || !/;\s*rel="next"/i.test(response.headers.get('link') ?? '')) return
  }
}

export async function graphql<T>(token: string, query: string, variables: object, signal?: AbortSignal): Promise<T> {
  const response = await rest(token, '/graphql', signal, { method: 'POST', data: { query, variables } })
  const { data, errors } = await json<{ data?: T; errors?: { type?: string; message: string }[] }>(response)
  if (errors?.length || !data) {
    if (errors?.some((e) => /insufficient.scopes|requires.*scope|read:project/i.test(e.message))) {
      throw new Error(
        'Missing GitHub token scopes. Sign in again or run gh auth refresh -h github.com -s repo,read:org,project'
      )
    }
    if (errors?.some((e) => e.type === 'RATE_LIMITED')) throw new Error('GitHub GraphQL rate limit exceeded')
    throw new Error('GitHub GraphQL request failed. Check resource IDs and permissions.')
  }
  return data
}
