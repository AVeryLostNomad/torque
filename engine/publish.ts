import { createPrivateRepository, privateRepoName, verifyPrivateRepository } from './github/index.ts'
import { publishBranch, type PublishPlan } from './git/publish.ts'
import type { Identity } from './protocol.ts'
import type { Repo } from './types.ts'

export { initializeGit, planPublish, type PublishPlan } from './git/publish.ts'

// Only a successful creation response can start recovery. A name by itself
// (including one from an ambiguous network failure) is never proof of ownership.
export type PendingPublish = { id: number; fullName: string; ownerId: number; branch: string }

export async function revalidatePublish(owner: Identity, token: string, pending: PendingPublish): Promise<Repo> {
  if (pending.ownerId !== owner.id) throw new Error('Sign in with the GitHub account that started this sync.')
  return verifyPrivateRepository(token, owner, pending.fullName, pending.id)
}

export async function publish(
  cwd: string,
  name: string,
  owner: Identity,
  token: string,
  plan: PublishPlan,
  recovery: { pending?: PendingPublish; remember: (pending: PendingPublish) => void | Promise<void> }
): Promise<Repo> {
  const fullName = privateRepoName(owner, name)
  const pending = recovery.pending
  if (pending && (pending.fullName !== fullName || pending.branch !== plan.branch || pending.ownerId !== owner.id))
    throw new Error('Resume sync with the same GitHub account, repository name and local branch.')
  const author = { name: owner.login, email: `${owner.id}+${owner.login}@users.noreply.github.com` }
  const reserve = async (): Promise<PendingPublish> => {
    if (pending) return pending
    const created = await createPrivateRepository(token, owner, name)
    const target = { id: created.id, fullName, ownerId: owner.id, branch: plan.branch }
    await recovery.remember(target)
    return target
  }
  const repo = await publishBranch(cwd, plan, fullName, token, author, reserve, (target) =>
    revalidatePublish(owner, token, target)
  )
  // The first branch pushed to an empty GitHub repository becomes its default.
  return { ...repo, defaultBranch: plan.branch }
}
