import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Agents, type Runner } from './agents.ts'
import { codex } from './providers/codex.ts'
import { Mesh } from './mesh.ts'
import { Outputs } from './output.ts'
import { Store } from './storage.ts'
import { Worktrees } from './worktrees.ts'

// Reopen the same encrypted profile for each account/device without a hub.
async function receiver(root: string, key: Buffer, user = 1, device = 'desk', runner?: Runner) {
  const store = new Store(join(root, 'desktop.sqlite'), key)
  const mesh = new Mesh({
    directory: root, key, store,
    hardware: {
      id: device, name: 'Desk', os: 'macOS', arch: 'arm64', cpu: 'Test', gpu: '',
      memoryGB: 16, cores: 8, providers: ['codex'], accepting: false,
    },
    settings: {
      deviceId: device, identity: { id: user, login: `user${user}` }, name: 'Desk', hub: '', clientId: '',
      accepting: false, model: 'default', provider: 'codex', apiKeys: {}, approvals: 'ask',
    },
  }, {
    state() {}, frame() {}, change() {}, request: async () => undefined,
    error: (message) => { throw Error(message) },
  })
  mesh.prime()
  const trees = new Worktrees(mesh, () => {})
  const output = new Outputs(mesh, () => {})
  const project = mesh.catalog.find((p) => p.name === 'first') ?? await trees.createProject('first', root)
  const room = (await mesh.open(project.id))!
  const cards: Record<string, unknown>[] = []
  const agents = new Agents(mesh, trees, output, (event, card) => {
    if (event !== 'approval') return
    cards.push(card)
    if (runner) agents.approve(String(card.id), cards.length === 1, true)
  }, runner)
  return {
    agents, cards, mesh, room, trees,
    async [Symbol.asyncDispose]() {
      await agents.stop()
      await output.close()
      await mesh.close()
      store.close()
    },
  }
}

test('Codex approves only the same command across request IDs, even when secrets display identically', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'torque-codex-grant-')))
  try {
    const results: string[] = []
    const finished = Promise.withResolvers<void>()
    const run: Runner = async (req) => {
      try {
        const wire = codex(req)
        req.env = { FIRST: 'secret-one', SECOND: 'secret-two' }
        const commands = ['echo secret-one', 'echo secret-one', 'echo secret-two', 'echo secret-one']
        for (const [id, command] of commands.entries()) {
          await wire.receive({
            method: 'item/commandExecution/requestApproval', id,
            params: {
              threadId: `t${id}`, turnId: `u${id}`, itemId: `i${id}`, approvalId: `p${id}`,
              command, cwd: id === 3 ? join(req.cwd, 'other') : req.cwd,
            },
          }, (answer) => results.push(answer.result.decision))
        }
        await wire.receive({
          method: 'item/commandExecution/requestApproval', id: 5,
          params: { command: commands[0], cwd: req.cwd, availableDecisions: ['acceptForSession', 'decline'] },
        }, (answer) => results.push(answer.result.decision))
        req.emit({ kind: 'text', text: 'Done' })
        finished.resolve()
      } catch (error) {
        finished.reject(error)
      }
    }
    await using local = await receiver(root, randomBytes(32), 1, 'desk', run)
    const { agents, room, cards } = local
    const thread = await room.create()
    await agents.submit(room, thread, { device: 'desk', provider: 'codex', model: 'default', images: [], prompt: 'Run' })
    await finished.promise
    expect(results).toEqual(['accept', 'accept', 'decline', 'decline', 'decline'])
    expect(cards).toHaveLength(3)
    expect(cards[0].detail).toBe(cards[1].detail)
    expect(JSON.stringify(cards)).not.toContain('secret-')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('read and image grants each release their own queue, persist across paths and stop at project and device boundaries', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'torque-permission-groups-')))
  const key = randomBytes(32)
  const file = { title: 'Read file?', detail: 'first.txt', category: 'file-read' }
  const image = { title: 'Show image?', detail: 'one.png', category: 'image-display' }
  try {
    {
      await using first = await receiver(root, key)
      const { agents, cards, room } = first
      const once = agents.request(room, 'book', 'approve', file)
      agents.approve(String(cards.pop()!.id), true)
      expect(await once).toBeTrue()
      const a = agents.request(room, 'book', 'approve', { ...file, detail: 'second.txt' })
      const b = agents.request(room, 'book', 'approve', { ...file, detail: 'third.txt' })
      const photo = agents.request(room, 'book', 'approve', image)
      expect(cards).toHaveLength(3)
      expect(cards[0].alwaysScope).toContain('all file reads')
      expect(cards[2].alwaysScope).toContain('all image previews')
      agents.approve(String(cards[0].id), true, true)
      const pending: unknown[] = []
      agents.replayApprovals((_, card) => pending.push(card.id))
      expect(pending).toEqual([cards[2].id])
      expect(await Promise.all([a, b])).toEqual([true, true])
      agents.approve(String(cards[2].id), true, true)
      expect(await photo).toBeTrue()
    }
    await using reopened = await receiver(root, key)
    const { agents, cards, room, mesh, trees } = reopened
    const read = agents.request(room, 'book', 'approve', { ...file, title: 'Allow Read?', detail: 'new/path.db' })
    const show = agents.request(room, 'book', 'approve', { ...image, detail: 'two.jpg' })
    expect(cards).toEqual([])
    expect(await Promise.all([read, show])).toEqual([true, true])
    // Neither text that looks like a read nor an unknown peer-supplied class
    // should acquire privileges, and the reviewer can still stop a real read.
    for (const [from, request] of [
      ['book', { title: file.title, detail: file.detail }],
      ['book', { ...file, category: 'toString' }],
      ['book', { ...file, flagged: true }],
      ['book', { ...file, target: 'a'.repeat(64) }],
      ['tablet', file],
    ] as const) {
      const ask = agents.request(room, from, 'approve', request)
      agents.approve(String(cards.pop()!.id), false)
      expect(await ask).toBeFalse()
    }
    const second = await trees.createProject('second', root)
    const other = (await mesh.open(second.id))!
    const separate = agents.request(other, 'book', 'approve', file)
    agents.approve(String(cards.pop()!.id), false)
    expect(await separate).toBeFalse()
    await mesh.open(room.project.id)
    agents.clearApprovals()
    const forgotten = agents.request(room, 'book', 'approve', image)
    agents.approve(String(cards.pop()!.id), false)
    expect(await forgotten).toBeFalse()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('remembered peer approvals require the same target, full arguments, project, account and device pair', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'torque-grants-')))
  const key = randomBytes(32)
  const request = { title: 'Run?', detail: 'echo ' + 'a'.repeat(32_768) + '1', target: 'a'.repeat(64) }
  try {
    {
      await using first = await receiver(root, key)
      const { agents, cards, room, mesh, trees } = first
      const pending = agents.request(room, 'laptop', 'approve', request)
      const other = await trees.createProject('other', root)
      await mesh.open(other.id)
      agents.approve(String(cards[0].id), true, true)
      expect(await pending).toBeTrue()
      expect(agents.hasApprovals).toBeFalse()
      await mesh.open(room.project.id)
      expect(agents.hasApprovals).toBeTrue()
    }
    for (const [account, device] of [[2, 'desk'], [1, 'other']] as const) {
      await using changed = await receiver(root, key, account, device)
      expect(changed.agents.hasApprovals).toBeFalse()
      const pending = changed.agents.request(changed.room, 'laptop', 'approve', request)
      changed.agents.approve(String(changed.cards[0].id), false, true)
      expect(await pending).toBeFalse()
      expect(changed.agents.hasApprovals).toBeFalse()
    }
    await using reopened = await receiver(root, key)
    const { agents, cards, room } = reopened
    expect(await agents.request(room, 'laptop', 'approve', request)).toBeTrue()
    expect(cards).toEqual([])
    for (const [peer, changes] of [
      ['laptop', { detail: request.detail.slice(0, -1) + '2' }],
      ['laptop', { target: 'b'.repeat(64) }],
      ['laptop', { title: 'Publish?' }],
      ['studio', {}],
    ] as const) {
      const pending = agents.request(room, peer, 'approve', { ...request, ...changes })
      const card = cards.pop()!
      agents.approve(String(card.id), false)
      agents.approve(String(card.id), true, true)
      expect(await pending).toBeFalse()
    }
    const block = agents.request(room, 'laptop', 'approve', { ...request, flagged: true, reason: 'Risk' })
    expect(cards[0]).toMatchObject({ flagged: true, reason: 'Risk' })
    agents.approve(String(cards.pop()!.id), false)
    expect(await block).toBeFalse()
    const question = agents.request(room, 'laptop', 'ask', { ...request, options: ['one', 'two'] })
    agents.approve(String(cards.pop()!.id), 'two', true)
    expect(await question).toBe('two')
    agents.clearApprovals()
    expect(agents.hasApprovals).toBeFalse()
    for (const changes of [{ flagged: true }, { target: undefined }, {}]) {
      const pending = agents.request(room, 'laptop', 'approve', { ...request, ...changes })
      const card = cards.pop()!
      agents.approve(String(card.id), true, card.onceOnly === true)
      expect(await pending).toBeTrue()
      expect(agents.hasApprovals).toBeFalse()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
