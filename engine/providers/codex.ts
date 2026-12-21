import { homedir } from 'node:os'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { HarnessRequest, ModelRow } from '../types.ts'
import { Activities, approve } from './activity.ts'
import { effort } from '../protocol.ts'
import { bounded, harnessEnv, modelRow, type Frame, type Protocol } from './process.ts'

async function generatedImage(item: Frame, req: HarnessRequest, events: Activities) {
  if (item.result && events.image(item.result, undefined, item.id)) return true
  // Recent versions can return a fileId + savedPath rather than inline bytes.
  // Never follow paths from assistant prose, or outside the two native stores.
  if (!item.savedPath || !isAbsolute(item.savedPath)) return false
  const path = await realpath(item.savedPath).catch(() => undefined)
  if (!path) return false
  const home =
    req.env?.CODEX_HOME || harnessEnv('codex').CODEX_HOME || process.env.CODEX_HOME || join(homedir(), '.codex')
  for (const dir of [join(home, 'generated_images'), req.cwd]) {
    const root = await realpath(dir).catch(() => undefined)
    if (!root) continue
    const child = relative(root, path)
    if (isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)) continue
    const file = Bun.file(path)
    if (file.size > 0 && file.size <= 32 * 1024 * 1024)
      return events.image((await file.bytes()).toBase64(), undefined, item.id)
  }
  return false
}

async function permission(method: string, p: Frame, req: HarnessRequest) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval': {
      const title = method.includes('fileChange') ? 'Allow file changes?' : 'Allow command?'
      return { decision: (await approve(req, title, p)) ? 'accept' : 'decline' }
    }
    case 'item/permissions/requestApproval':
      return {
        permissions: (await approve(req, 'Grant permissions for this turn?', p)) ? p.permissions : {},
        scope: 'turn',
      }
    case 'mcpServer/elicitation/request': {
      const accepted =
        p.mode === 'form' &&
        !p.requestedSchema?.required?.length &&
        (await approve(req, `Allow request from ${p.serverName}?`, p.message))
      return { action: accepted ? 'accept' : 'decline', content: accepted ? {} : null, _meta: null }
    }
    case 'item/tool/requestUserInput':
      req.emit({ kind: 'status', text: (p.questions || []).map((q: Frame) => q.question).join('\n') })
      return { answers: {} }
  }
}

const client = { name: 'torque', title: 'Torque', version: '0.1.0' }
// Who is signed in, without listing models or starting a thread.
export function codexAccount(found: (name: string) => void): Protocol {
  return {
    start(send) {
      send({ id: 1, method: 'initialize', params: { clientInfo: client, capabilities: { experimentalApi: false } } })
    },
    async receive({ id, result }, send) {
      if (id === 1) {
        send({ method: 'initialized', params: {} })
        send({ id: 2, method: 'account/read', params: {} })
      }
      if (id !== 2) return
      // An API-key login has no address: name the kind of account instead.
      const account = result?.account
      found(bounded(account?.email) || (account?.type === 'apiKey' ? 'API key' : ''))
      return []
    },
  }
}

// The subscription's limits, without listing models or starting a thread.
export function codexLimits(found: (answer: Frame) => void): Protocol {
  return {
    start(send) {
      send({ id: 1, method: 'initialize', params: { clientInfo: client, capabilities: { experimentalApi: false } } })
    },
    async receive({ id, result, error }, send) {
      if (error) throw new Error(error.message)
      if (id === 1) {
        send({ method: 'initialized', params: {} })
        send({ id: 2, method: 'account/rateLimits/read', params: {} })
      }
      if (id !== 2) return
      found(result)
      return []
    },
  }
}

/** The picker rows for one page of `model/list`. Codex lists its ways of
 * working (`ultra`, `persistent`) among the reasoning efforts: they follow
 * the levels, in its order, each with the line Codex gives it. */
export function codexModels(data: unknown): ModelRow[] {
  const rows: ModelRow[] = []
  for (const item of Array.isArray(data) ? (data as Frame[]) : []) {
    if (!item || item.hidden) continue
    const options: Frame[] = Array.isArray(item.supportedReasoningEfforts)
      ? item.supportedReasoningEfforts.filter(Boolean)
      : []
    const words = options.map((option) => option.reasoningEffort)
    const row = modelRow(item.model || item.id, item.displayName, item.description, words, item.defaultReasoningEffort)
    if (!row) continue
    const hints: Record<string, string> = {}
    for (const option of options) {
      const word = effort.safeParse(option.reasoningEffort).data
      if (!word) continue
      if (!row.efforts.includes(word)) row.efforts.push(word)
      const hint = bounded(option.description, 160)
      if (hint) hints[word] = hint
    }
    if (Object.keys(hints).length) row.hints = hints
    // Codex's faster tier is called Fast and sent as `priority`.
    const tiers: Frame[] = Array.isArray(item.serviceTiers) ? item.serviceTiers.filter(Boolean) : []
    const tier = tiers.find((tier) => /^fast$/i.test(tier.name) || tier.id === 'priority')
    const id = bounded(tier?.id, 64)
    if (id) row.fast = { id, detail: bounded(tier?.description, 160) }
    rows.push(row)
    // `default` runs whichever model the account's plan marks as such.
    if (item.isDefault) rows.unshift({ ...row, id: 'default', name: 'Default', detail: row.name })
  }
  return rows
}

export function codex(req?: HarnessRequest): Protocol {
  const events = req && new Activities(req)
  let threadId: string | undefined
  let turnId: string | undefined
  const streamed = new Set<string>()
  const changes = new Map<string, unknown>()
  const models: ModelRow[] = []
  return {
    start(send) {
      send({
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: client,
          capabilities: { experimentalApi: false, requestAttestation: false, requiredHumanApproval: true },
        },
      })
    },
    cancel: () => (threadId && turnId ? { id: 4, method: 'turn/interrupt', params: { threadId, turnId } } : undefined),
    async receive({ id, method, params: p, result, error }, send) {
      if (error) throw new Error(error.message)
      if (id != null && method) {
        const details = method === 'item/fileChange/requestApproval' ? { ...p, changes: changes.get(p.itemId) } : p
        const answer = req && (await permission(method, details, req))
        send(answer ? { id, result: answer } : { id, error: { code: -32601, message: 'Unsupported host request' } })
        return
      }
      if (id === 1) {
        send({ method: 'initialized', params: {} })
        if (!req) send({ id: 2, method: 'model/list', params: {} })
        else
          send({
            id: 2,
            method: 'thread/start',
            params: {
              cwd: req.cwd,
              ephemeral: true,
              approvalPolicy: 'on-request',
              sandbox: 'workspace-write',
              approvalsReviewer: 'user',
              developerInstructions: req.system,
              model: req.model === 'default' ? undefined : req.model || undefined,
              serviceTier: req.fast || undefined,
              // Torque already chose the project root. Do not inherit a parent
              // repository's instructions or project configuration.
              config: { project_root_markers: [], mcp_servers: { torque: req.mcp } },
            },
          })
        return
      }
      if (!req || !events) {
        if (id !== 2) return
        // A page's `default` goes ahead of every model listed so far.
        const page = codexModels(result.data)
        const first = page[0]?.id === 'default' ? page.splice(0, 1) : []
        models.unshift(...first)
        models.push(...page)
        if (!result.nextCursor) return models
        send({ id: 2, method: 'model/list', params: { cursor: result.nextCursor } })
        return
      }
      if (id === 2) {
        threadId = result.thread.id
        const input = [
          { type: 'text', text: req.prompt, text_elements: [] },
          ...req.images.map((image) => ({ type: 'image', url: `data:${image.mime};base64,${image.base64}` })),
        ]
        send({ id: 3, method: 'turn/start', params: { threadId, input, effort: req.effort || undefined } })
        return
      }
      if (id === 3) turnId = result.turn.id
      // Account-wide, so it names no thread.
      if (method === 'account/rateLimits/updated') req.limits?.(p?.rateLimits)
      if (!threadId || p?.threadId !== threadId) return
      if (method === 'turn/started') turnId = p.turn.id
      if (method === 'turn/completed' && (!turnId || turnId === p.turn.id)) {
        if (p.turn.status !== 'completed') throw new Error(p.turn.error?.message || `Codex turn ${p.turn.status}`)
        return []
      }
      if (method === 'error' && !p.willRetry) throw new Error(p.error.message)
      if (method === 'item/agentMessage/delta' && p.delta) {
        streamed.add(p.itemId)
        events.text(p.delta)
      }
      const done = method === 'item/completed'
      if (!done && method !== 'item/started') return
      const item = p.item
      const failed = item.status === 'failed' || item.status === 'declined' || item.success === false
      switch (item.type) {
        case 'agentMessage':
          if (done && !streamed.has(item.id)) events.text(item.text)
          break
        case 'imageGeneration': {
          events.tool(item.id, 'Generate image', item.revisedPrompt)
          if (!done) break
          const shown = !failed && (await generatedImage(item, req, events))
          events.result(
            item.id,
            shown
              ? item.revisedPrompt || 'Generated image'
              : item.failure ||
                  item.savedPath ||
                  (item.fileId ? `Image ${item.fileId} has no local copy` : 'Image generation failed'),
            !shown
          )
          break
        }
        case 'commandExecution':
          events.tool(item.id, 'Command', item.command)
          if (done) events.result(item.id, item.aggregatedOutput || item.status, failed || !!item.exitCode)
          break
        case 'mcpToolCall':
        case 'dynamicToolCall':
        case 'collabAgentToolCall':
          events.tool(item.id, item.tool, item.arguments ?? item.prompt)
          if (done)
            events.result(
              item.id,
              item.error ?? item.result?.content ?? item.contentItems ?? item.agentsStates ?? item.status,
              failed
            )
          break
        case 'fileChange':
          events.tool(item.id, 'File changes', item.changes)
          if (done) {
            changes.delete(item.id)
            events.result(item.id, item.status, failed)
          } else changes.set(item.id, item.changes)
          break
        case 'webSearch':
        case 'imageView':
          events.tool(item.id, item.type === 'webSearch' ? 'Web search' : 'View image', item.query ?? item.path)
          if (done) events.result(item.id, item.action ?? item.status, failed)
          break
      }
    },
  }
}
