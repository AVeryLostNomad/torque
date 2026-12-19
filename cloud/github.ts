import { checkLogin, identity, numericId } from '../engine/github/api.ts'
import { collaborators, repository, repos } from '../engine/github/index.ts'
import { Fault } from './database.ts'

// Only return the safe diagnostics from github/api. Never serialize fetch
// failures, third-party response bodies, or credentials to the hub client.
async function request<T>(fn: () => Promise<T>) {
  try {
    return await fn()
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    throw new Fault(
      /^GitHub \(\d+\):/.test(message) ? message : 'GitHub verification failed. Check sign-in and repository access.',
      403
    )
  }
}
export const github = {
  identity: (token: string) => request(() => identity(token)),
  repos: (token: string) => request(() => repos(token)),
  repository: (token: string, repo: string) => request(() => repository(token, repo)),
  collaborators: (token: string, repo: string) => request(() => collaborators(token, repo)),
  account: (login: string) =>
    request(async () => {
      const response = await fetch(`https://api.github.com/users/${checkLogin(login)}`, {
        headers: { 'User-Agent': 'Torque', Accept: 'application/vnd.github+json' },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) throw Error('Unknown user')
      const result = (await response.json()) as { id: number; login: string }
      return { id: numericId(result.id), login: checkLogin(result.login) }
    }),
}
