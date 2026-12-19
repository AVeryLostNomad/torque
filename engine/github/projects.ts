import type { Board, Card } from '../types.ts'
import { checkRepo, graphql, pages } from './api.ts'

type Connection<T> = { nodes: (T | null)[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }
type Item = {
  id: string
  fieldValueByName: { optionId?: string | null } | null
  content: {
    title: string
    body: string
    number?: number
    url?: string
    repository?: { nameWithOwner: string }
  } | null
}
type Project = Pick<Board, 'id' | 'number' | 'title' | 'url'> & {
  field: { id?: string; options?: Board['columns'] } | null
  items: Connection<Item>
}

const itemFields = `
  pageInfo { hasNextPage endCursor }
  nodes {
    id
    fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId } }
    content {
      ... on DraftIssue { title body }
      ... on Issue { title body number url repository { nameWithOwner } }
      ... on PullRequest { title body number url repository { nameWithOwner } }
    }
  }`

// Fetch the initial item page with each linked board, then advance only the
// connections that need it. Projects and items have independent cursors.
const linkedProjects = `query LinkedProjects($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    projectsV2(first: 10, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id number title url
        field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name } } }
        items(first: 50) { ${itemFields} }
      }
    }
  }
}`

const moreItems = `query ProjectItems($project: ID!, $after: String!) {
  node(id: $project) { ... on ProjectV2 { items(first: 100, after: $after) { ${itemFields} } } }
}`

function next<T>(page: Connection<T>, previous: string | null): string | null {
  if (!page.pageInfo.hasNextPage) return null
  const cursor = page.pageInfo.endCursor
  if (!cursor || cursor === previous) throw new Error('Invalid GitHub pagination cursor')
  return cursor
}

async function projectBoard(token: string, project: Project, signal?: AbortSignal): Promise<Board> {
  const { id, title, number, url, field } = project
  const cards: Card[] = []
  let items = project.items
  let after: string | null = null
  while (true) {
    for (const item of items.nodes) {
      // A redacted item has no content that this token is allowed to read.
      if (!item?.content) continue
      const content = item.content
      cards.push({
        id: item.id,
        title: content.title,
        body: content.body,
        number: content.number,
        url: content.url,
        repo: content.repository?.nameWithOwner,
        status: item.fieldValueByName?.optionId ?? undefined,
      })
    }
    after = next(items, after)
    if (!after) break
    const data = await graphql<{ node: { items: Connection<Item> } | null }>(
      token,
      moreItems,
      { project: id, after },
      signal
    )
    if (!data.node) throw new Error('GitHub project is no longer available')
    items = data.node.items
  }
  return { id, title, number, url, statusField: field?.id ?? '', columns: field?.options ?? [], cards }
}

export async function boards(token: string, repo: string, signal?: AbortSignal): Promise<Board[]> {
  const [owner, name] = checkRepo(repo).split('/')
  const result: Board[] = []
  let after: string | null = null
  do {
    const data = await graphql<{ repository: { projectsV2: Connection<Project> } | null }>(
      token,
      linkedProjects,
      { owner, name, after },
      signal
    )
    if (!data.repository) throw new Error('GitHub repository unavailable')
    const page: Connection<Project> = data.repository.projectsV2
    for (const project of page.nodes) {
      if (project) result.push(await projectBoard(token, project, signal))
    }
    after = next(page, after)
  } while (after)
  return result
}

const changeStatus = `mutation ChangeStatus($boardId: ID!, $itemId: ID!, $fieldId: ID!, $statusId: String!) {
  updateProjectV2ItemFieldValue(input: {
    projectId: $boardId, itemId: $itemId, fieldId: $fieldId, value: {singleSelectOptionId: $statusId}
  }) { projectV2Item { id } }
}`

export async function moveCard(
  token: string,
  boardId: string,
  itemId: string,
  fieldId: string,
  statusId: string,
  signal?: AbortSignal
): Promise<void> {
  for (const id of [boardId, itemId, fieldId, statusId]) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_+/=-]{1,256}$/.test(id))
      throw new Error('Invalid GitHub project identifier')
  }
  const result = await graphql<{ updateProjectV2ItemFieldValue: { projectV2Item: { id: string } | null } | null }>(
    token,
    changeStatus,
    { boardId, itemId, fieldId, statusId },
    signal
  )
  if (result.updateProjectV2ItemFieldValue?.projectV2Item?.id !== itemId)
    throw new Error('GitHub did not confirm the status change')
}

type Issue = { node_id: string; title: string; number: number; html_url: string; body: string | null }

export async function issues(token: string, repo: string, signal?: AbortSignal): Promise<Card[]> {
  const cards: Card[] = []
  // GitHub's issues endpoint also returns open pull requests.
  for await (const page of pages<Issue>(token, `/repos/${checkRepo(repo)}/issues?state=open`, signal)) {
    for (const issue of page) {
      cards.push({
        id: issue.node_id,
        title: issue.title,
        body: issue.body ?? undefined,
        number: issue.number,
        url: issue.html_url,
        repo,
      })
    }
  }
  return cards
}
