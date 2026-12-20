import { expect, spyOn, test } from 'bun:test'
import {
  boards,
  collaborators,
  deviceLogin,
  file,
  files,
  identity,
  invite,
  issues,
  moveCard,
  pullRequest,
  repository,
  repos,
} from './index.ts'

const token = 'offline-test-credential'
const repo = 'test-org/notes'
const row = { id: 12, full_name: repo, default_branch: 'main', private: false, permissions: { pull: true } }

// Exercise only the public API, with request/response fixtures and no live credentials.
function exchange(...responses: Response[]) {
  const requests: Request[] = []
  const host: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } = globalThis
  const mock = spyOn(host, 'fetch').mockImplementation(async (input, init) => {
    requests.push(new Request(input, init))
    const response = responses.shift()
    if (!response) throw new Error('Unexpected request')
    return response
  })
  return { requests, [Symbol.dispose]: () => mock.mockRestore() }
}

function nextPage(data: unknown[]) {
  return Response.json(data, { headers: { Link: '<https://elsewhere.invalid/?page=2>; rel="next"' } })
}

test('public pull alone is not membership, including when an old name is reused', async () => {
  using api = exchange(Response.json(row), Response.json([{ ...row, id: 13 }]))
  await expect(repository(token, repo)).rejects.toThrow('membership')
  expect(api.requests[1].url).toContain('/user/repos?')
})

test('explicit public viewers are found beyond page one; pagination cannot redirect the bearer', async () => {
  using api = exchange(Response.json(row), nextPage([{ ...row, id: 13 }]), Response.json([row]))
  expect(await repository(token, repo)).toMatchObject({ role: 'viewer', id: row.id })
  const url = new URL(api.requests[2].url)
  expect(url.origin).toBe('https://api.github.com')
  expect(url.searchParams.get('page')).toBe('2')
  expect(url.searchParams.get('affiliation')).toBe('owner,collaborator,organization_member')
})

test('repository roles derive from effective privileges, not ownership guesses', async () => {
  using api = exchange(
    nextPage([row, { ...row, id: 17, permissions: { push: true } }]),
    Response.json([
      { ...row, id: 22, permissions: { push: true, admin: true } },
      { ...row, permissions: {} },
    ]),
    Response.json({ ...row, permissions: null })
  )
  expect((await repos(token)).map((r) => [r.id, r.role])).toEqual([
    [12, 'viewer'],
    [17, 'editor'],
    [22, 'owner'],
  ])
  await expect(repository(token, repo)).rejects.toThrow('access')
})

test('collaborators keep stable identities and do not include bots', async () => {
  using api = exchange(
    nextPage([{ id: 99, login: 'builder[bot]', type: 'Bot' }]),
    Response.json([
      { id: 25, login: 'alex', type: 'User', permissions: { maintain: true, pull: true } },
      { id: 26, login: 'anna', type: 'User', role_name: 'triage' },
    ])
  )
  expect(await collaborators(token, repo)).toEqual([
    { id: 25, login: 'alex', role: 'editor' },
    { id: 26, login: 'anna', role: 'viewer' },
  ])
})

test('viewer invitations do not silently grant write access on personal repositories', async () => {
  using api = exchange(
    Response.json({ owner: { type: 'User' } }),
    Response.json({ owner: { type: 'Organization' } }),
    new Response(null, { status: 204 })
  )
  await expect(invite(token, repo, 'anna', 'viewer')).rejects.toThrow('editor')
  await invite(token, repo, 'anna', 'viewer')
  expect(api.requests[2].method).toBe('PUT')
  expect(await api.requests[2].json()).toEqual({ permission: 'pull' })
})

test('a pull request is opened once, reused while open and never yields a foreign address to open', async () => {
  const page = 'https://github.com/Test-Org/notes/pull/7'
  {
    using api = exchange(Response.json({ html_url: page }, { status: 201 }))
    expect(await pullRequest(token, repo, 'torque/fix-1a2b3c', 'main', 'Fix it')).toBe(page)
    expect(api.requests[0].method).toBe('POST')
    expect(new URL(api.requests[0].url).pathname).toBe('/repos/test-org/notes/pulls')
    expect(await api.requests[0].json()).toEqual({ title: 'Fix it', head: 'torque/fix-1a2b3c', base: 'main' })
  }
  {
    using api = exchange(new Response('{}', { status: 422 }), Response.json([{ html_url: page }]))
    expect(await pullRequest(token, repo, 'torque/fix-1a2b3c', 'main', 'Fix it')).toBe(page)
    const lookup = new URL(api.requests[1].url).searchParams
    expect(Object.fromEntries(lookup)).toEqual({ head: 'test-org:torque/fix-1a2b3c', base: 'main', state: 'open' })
  }
  {
    using _ = exchange(new Response('{}', { status: 422 }), Response.json([]))
    await expect(pullRequest(token, repo, 'same', 'main', 'Nothing new')).rejects.toThrow('did not open')
  }
  for (const html_url of ['https://github.com/other/notes/pull/7', `${page}/../../settings`, 'file:///etc/passwd']) {
    using _ = exchange(Response.json({ html_url }))
    await expect(pullRequest(token, repo, 'branch', 'main', 'Title')).rejects.toThrow('Invalid GitHub response')
  }
  {
    using _ = exchange(new Response('{}', { status: 403 }))
    await expect(pullRequest(token, repo, 'branch', 'main', 'Title')).rejects.toThrow('GitHub (403)')
  }
})

test('unsafe inputs are rejected before network access', async () => {
  using api = exchange()
  for (const name of ['test/..', 'test/a/b', 'test/data?branch', '../data', 'test/%2e']) {
    await expect(repository(token, name)).rejects.toThrow()
  }
  for (const path of ['../key', 'src/../key', 'a//b', '/absolute', 'a\\b', 'a\0b']) {
    await expect(file(token, repo, path)).rejects.toThrow()
  }
  await expect(files(token, repo, '', 'branch:secret')).rejects.toThrow()
  await expect(invite(token, repo, '../username', 'editor')).rejects.toThrow()
  await expect(identity('credential\nHost: x')).rejects.toThrow()
  expect(api.requests).toHaveLength(0)
})

test('server errors and malformed JSON never echo credentials', async () => {
  using api = exchange(
    new Response(token, { status: 401 }),
    new Response(token),
    Response.json({ errors: [{ message: token }] })
  )
  await expect(identity(token)).rejects.toThrow('Sign in again')
  await expect(identity(token)).rejects.toThrow('Invalid GitHub response')
  await expect(boards(token, repo)).rejects.toThrow('GraphQL request failed')
})

test('device login displays the user code only and cancels the pending poll', async () => {
  const controller = new AbortController()
  const url = 'https://github.com/login/device'
  using api = exchange(
    Response.json({ device_code: token, user_code: 'ABCD-EFGH', verification_uri: url, expires_in: 900, interval: 5 })
  )
  let prompt: string[] = []
  await expect(
    deviceLogin(
      'Iv-test',
      (code, link) => {
        prompt = [code, link]
        controller.abort()
      },
      controller.signal
    )
  ).rejects.toThrow()
  expect(prompt).toEqual(['ABCD-EFGH', url])
  expect(api.requests).toHaveLength(1)
  expect(new URLSearchParams(await api.requests[0].text()).get('scope')).toBe('repo read:org project')
})

test('project and item cursors advance independently and status moves use the option ID', async () => {
  const page = (nodes: unknown[], endCursor?: string) => ({ nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } })
  const content = {
    number: 10,
    title: 'Fix it',
    body: 'Steps',
    url: 'https://github.com/another/repo/pull/10',
    repository: { nameWithOwner: 'another/repo' },
  }
  const project = {
    id: 'p1',
    number: 3,
    title: 'Launch',
    url: 'https://github.com/orgs/test-org/projects/3',
    field: { id: 'status', options: [{ id: 'a1', name: 'Todo' }] },
    items: page(
      [
        { id: 'i1', fieldValueByName: { optionId: 'a1' }, content },
        { id: 'hidden', content: null },
      ],
      'items2'
    ),
  }
  using api = exchange(
    Response.json({ data: { repository: { projectsV2: page([project], 'projects2') } } }),
    Response.json({ data: { node: { items: page([{ id: 'i2', content: { title: 'Draft', body: 'Draft body' } }]) } } }),
    Response.json({ data: { repository: { projectsV2: page([{ ...project, id: 'p2', items: page([]) }]) } } }),
    Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'i2' } } } })
  )
  const [first, second] = await boards(token, repo)
  expect(first.cards).toHaveLength(2)
  expect(first.cards[0]).toMatchObject({
    id: 'i1',
    number: 10,
    body: 'Steps',
    repo: 'another/repo',
    url: content.url,
    status: 'a1',
  })
  expect(first.cards[1]).toMatchObject({ id: 'i2', body: 'Draft body' })
  expect(second.id).toBe('p2')
  expect(await api.requests[1].json()).toMatchObject({ variables: { project: 'p1', after: 'items2' } })
  expect(await api.requests[2].json()).toMatchObject({ variables: { after: 'projects2' } })
  await moveCard(token, first.id, first.cards[1].id, first.statusField, first.columns[0].id)
  expect(await api.requests[3].json()).toMatchObject({
    variables: { boardId: 'p1', itemId: 'i2', fieldId: 'status', statusId: 'a1' },
  })
})

test('issue fallback retains PR links and handles missing descriptions', async () => {
  const url = 'https://github.com/test-org/notes/pull/22'
  using api = exchange(Response.json([{ node_id: 'PR_1', title: 'Ship', number: 22, body: null, html_url: url }]))
  expect(await issues(token, repo)).toEqual([{ id: 'PR_1', repo, number: 22, title: 'Ship', url, body: undefined }])
})

test('remote paths and refs preserve reserved and Unicode characters without opening submodules or symlinks as files', async () => {
  const entries = [
    { name: 'a #.txt', type: 'blob', mode: 0o100644, size: 2 },
    { name: 'link', type: 'blob', mode: 0o120000, size: 4 },
    { name: 'lib', type: 'commit', mode: 0o160000, size: 0 },
  ]
  using api = exchange(Response.json({ data: { repository: { object: { entries } } } }), new Response('ok'))
  const result = await files(token, repo, '日本', 'feat/a&b')
  expect(result.map((e) => e.type)).toEqual(['file', 'other', 'other'])
  expect(await file(token, repo, result[0].path, 'feat/a&b')).toMatchObject({ path: '日本/a #.txt', text: 'ok' })
  const url = new URL(api.requests[1].url)
  expect(decodeURIComponent(url.pathname)).toBe('/repos/test-org/notes/contents/日本/a #.txt')
  expect(url.searchParams.get('ref')).toBe('feat/a&b')
})

test('bounded previews preserve UTF-8 boundaries, sniff images and distinguish binary files', async () => {
  const prefix = 'a'.repeat(1024 * 1024 - 1)
  const image = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  using api = exchange(new Response(prefix + 'あ'), new Response(image), new Response(new Uint8Array([0xff, 0x01])))
  const text = await file(token, repo, 'article')
  expect(text.truncated).toBe(true)
  expect(text.text?.length).toBe(prefix.length)
  expect((await file(token, repo, 'picture')).image).toEqual({
    name: 'picture',
    mime: 'image/png',
    base64: image.toString('base64'),
  })
  expect((await file(token, repo, 'bytes.txt')).binary).toBe(true)
})
