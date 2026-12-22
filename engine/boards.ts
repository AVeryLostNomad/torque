import { boards, issues, moveCard } from './github/index.ts'
import { id } from './protocol.ts'
import type { Board, Card, Provider } from './types.ts'
import type { Room } from './room.ts'
import type { Broadcast, Mesh } from './mesh.ts'
import type { Worktrees } from './worktrees.ts'
import type { Agents } from './agents.ts'

type Workflow = { project: string; board: string; prompt: string; seen: string[]; provider: Provider; model: string }
type Collection = { boards: Board[]; issues: Card[]; warning?: string }
export class Boards {
  private collections = new Map<string, Collection>()
  private requests = new Map<string, Promise<Collection>>()
  private polling = false
  get busy() {
    return this.polling
  }
  get configured() {
    return !!this.mesh.profile.store.latest(this.scope)
  }
  private readonly scope: string
  constructor(
    private mesh: Mesh,
    private trees: Worktrees,
    private agents: Agents,
    private send: Broadcast
  ) {
    this.scope = `workflows:${mesh.namespace}`
  }
  private async load(room: Room): Promise<Collection> {
    const repo = room.project.repo?.fullName
    if (!repo || !this.trees.token) throw Error('Select a GitHub project to see linked boards.')
    const [linked, open] = await Promise.allSettled([boards(this.trees.token, repo), issues(this.trees.token, repo)])
    if (linked.status === 'rejected' && open.status === 'rejected') throw linked.reason
    return {
      boards: linked.status === 'fulfilled' ? linked.value : [],
      issues: open.status === 'fulfilled' ? open.value : [],
      warning:
        linked.status === 'rejected'
          ? String(linked.reason)
          : open.status === 'rejected'
            ? String(open.reason)
            : undefined,
    }
  }
  async refresh(room: Room, cached = false) {
    const key = room.project.id
    let collection = cached ? this.collections.get(key) : undefined
    if (!collection) {
      const request = this.requests.get(key) || this.load(room).finally(() => this.requests.delete(key))
      this.requests.set(key, request)
      collection = await request
      this.collections.set(key, collection)
    }
    if (room === this.mesh.active)
      this.send('boards', {
        project: key,
        ...collection,
        rules: this.rules()
          .filter((r) => r.project === key)
          .map(({ seen: _, ...rest }) => rest),
      })
    return collection
  }
  private rules() {
    return this.mesh.profile.store.changes<Workflow>(this.scope).map((row) => row.value)
  }
  private cards(room: Room, board: string) {
    const data = this.collections.get(room.project.id)
    const cards = board ? data?.boards.find((b) => b.id === board)?.cards : data?.issues
    if (!cards) throw Error('Refresh the board to see the latest cards.')
    return cards
  }
  private card(room: Room, key: string) {
    const data = this.collections.get(room.project.id)
    const card =
      data?.issues.find((c) => c.id === key) || data?.boards.flatMap((b) => b.cards).find((c) => c.id === key)
    if (!card) throw Error('The card is no longer available.')
    return card
  }
  async move(room: Room, board: string, item: string, status: string) {
    const current = this.collections.get(room.project.id)?.boards.find((b) => b.id === board)
    if (!current || !this.trees.token || !current.columns.some((c) => c.id === status))
      throw Error('Choose a GitHub status column.')
    const card = current.cards.find((c) => c.id === item)
    if (!card) throw Error('The card is no longer on this board.')
    await moveCard(this.trees.token, current.id, card.id, current.statusField, status)
    card.status = status
    await this.refresh(room, true)
  }
  async branch(room: Room, key: string) {
    const card = this.card(room, key)
    const source = room.thread
    return room.create(
      `${card.number ? '#' + card.number + ' · ' : ''}${card.title}`.slice(0, 160),
      source?.head,
      source?.id,
      key
    )
  }
  references(room: Room, prompt: string, cardId?: string) {
    const data = this.collections.get(room.project.id)
    const context: string[] = []
    for (const project of this.mesh.catalog) {
      if (prompt.includes(`@${project.name}`) && project.repo)
        context.push(`Repository ${project.name} (${project.repo.defaultBranch}): ${project.repo.description || ''}`)
    }
    if (!data) return context.join('\n')
    for (const board of data.boards) {
      if (prompt.includes(`@board:${board.id}`)) {
        const columns = new Map(board.columns.map((c) => [c.id, c.name]))
        context.push(
          JSON.stringify({
            project: board.title,
            number: board.number,
            url: board.url,
            cards: board.cards.map((c) => ({
              title: c.title,
              number: c.number,
              url: c.url,
              status: columns.get(c.status || ''),
            })),
          })
        )
      }
    }
    const seen = new Set<string>()
    for (const card of [...data.issues, ...data.boards.flatMap((b) => b.cards)]) {
      const ref = card.url || card.id
      if (seen.has(ref)) continue
      if (
        card.id === cardId ||
        prompt.includes(`@${card.id}`) ||
        (card.number &&
          new RegExp(
            `@(?:${(card.repo || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})?#${card.number}(?!\\d)`,
            'i'
          ).test(prompt))
      ) {
        seen.add(ref)
        context.push(JSON.stringify({ title: card.title, number: card.number, url: card.url, body: card.body }))
      }
    }
    return context.join('\n')
  }
  async configure(room: Room, board: string, prompt: string, provider: Provider, model: string) {
    const project = room.project.id
    const key = `${project}:${board}`
    if (!prompt.trim()) this.mesh.profile.store.remove(this.scope, key)
    else {
      const seen = this.cards(room, board).map((card) => card.id)
      this.mesh.profile.store.put(this.scope, key, { project, board, prompt, seen, provider, model } satisfies Workflow)
    }
    await this.refresh(room, true)
  }
  async poll() {
    if (this.polling) return
    this.polling = true
    const loaded = new Set<string>()
    try {
      for (const rule of this.rules()) {
        if (!this.mesh.catalog.some((p) => p.id === rule.project && p.role !== 'viewer')) continue
        const room = this.mesh.room(rule.project)
        let cards: Card[]
        try {
          if (!loaded.has(rule.project)) {
            await this.refresh(room)
            loaded.add(rule.project)
          }
          cards = this.cards(room, rule.board)
        } catch (error) {
          this.send('error', { message: `${room.project.name} workflow: ${String(error)}` })
          continue
        }
        const known = new Set(rule.seen)
        for (const card of cards) {
          if (known.has(card.id)) continue
          const key = `${rule.project}:${rule.board}`
          const saved = this.mesh.profile.store.get<Workflow>(this.scope, key)
          if (!saved || saved.prompt !== rule.prompt || saved.model !== rule.model || saved.provider !== rule.provider)
            break
          if (saved.seen.includes(card.id)) continue
          // Claim before materializing: a crash must never repeat an autonomous run.
          saved.seen.push(card.id)
          this.mesh.profile.store.put(this.scope, key, saved)
          try {
            await room.pull()
            const thread = await this.trees.create(room, `torque/card-${card.number || 'draft'}-${id().slice(0, 7)}`, {
              title: `Card · ${card.title.slice(0, 120)}`,
              card: card.id,
            })
            await this.agents.submit(room, thread, {
              prompt: rule.prompt,
              provider: rule.provider,
              model: rule.model,
              device: this.mesh.actor.deviceId,
              images: [],
              context: this.references(room, '', card.id),
            })
            this.send('notice', { message: `Started ${thread.title} in a new worktree.` })
          } catch (error) {
            this.send('error', { message: `Card ${card.title}: ${String(error)}` })
          }
        }
      }
    } finally {
      this.polling = false
    }
  }
}
