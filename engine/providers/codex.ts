import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { chatImage, imageFile } from '../preview/attachment.ts'
import type { HarnessRequest, ModelRow } from '../types.ts'
import { Activities, approve } from './activity.ts'
import { effort } from '../protocol.ts'
import { bounded, harnessEnv, modelRow, type Frame, type Protocol } from './process.ts'

async function generatedImage(item: Frame, req: HarnessRequest, events: Activities) {
  if (item.result && events.image(item.result, undefined, item.id)) return true
  // Only generation may read from Codex's own store, never a view request.
  if (typeof item.savedPath !== 'string' || !isAbsolute(item.savedPath)) return false
  const home =
    req.env?.CODEX_HOME || harnessEnv('codex').CODEX_HOME || process.env.CODEX_HOME || join(homedir(), '.codex')
  for (const dir of [join(home, 'generated_images'), req.cwd]) {
    const bytes = await imageFile(dir, item.savedPath).catch(() => undefined)
    if (bytes) return events.image(bytes.toString('base64'), undefined, item.id)
  }
  return false
}

async function permission(method: string, params: Frame, req: HarnessRequest) {
  // Do not include transport IDs in the action, or strip anything nested
  // inside an actual command, patch, MCP schema or permission description.
  const { threadId, turnId, itemId, approvalId, ...p } = params ?? {}
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval': {
      // A Torque grant never authorizes a provider session or policy change.
      if (Array.isArray(p.availableDecisions) && !p.availableDecisions.includes('accept'))
        return { decision: p.availableDecisions.includes('decline') ? 'decline' : 'cancel' }
      const title = method.includes('fileChange') ? 'Allow file changes?' : 'Allow command?'
      const identified = method.includes('fileChange') ? !!p.changes?.length : !!p.command || !!p.networkApprovalContext
      return { decision: (await approve(req, title, p, identified ? undefined : false)) ? 'accept' : 'decline' }
    }
    case 'item/permissions/requestApproval': {
      const allowed = await approve(
        req,
        'Grant permissions for this turn?',
        p,
        readOnlyPermissions(p.permissions) ? { category: 'file-read' } : undefined
      )
      return { permissions: allowed ? p.permissions : {}, scope: 'turn' }
    }
    case 'mcpServer/elicitation/request': {
      const accepted =
        p.mode === 'form' &&
        !p.requestedSchema?.required?.length &&
        (await approve(req, `Allow request from ${p.serverName}?`, p))
      return { action: accepted ? 'accept' : 'decline', content: accepted ? {} : null, _meta: null }
    }
    case 'item/tool/requestUserInput':
      req.emit({ kind: 'status', text: (p.questions || []).map((q: Frame) => q.question).join('\n') })
      return { answers: {} }
  }
}

// The whole profile is granted together. Allow only Codex's legacy read
// lists and structured read entries, never extra or future permissions.
function readOnlyPermissions(profile: Frame) {
  if (!profile?.fileSystem || Object.keys(profile).some((key) => key !== 'fileSystem' && key !== 'network')) return false
  const { fileSystem, network } = profile
  if (network != null) {
    if (typeof network !== 'object' || Array.isArray(network) || Object.keys(network).some((key) => key !== 'enabled'))
      return false
    if (network.enabled != null && network.enabled !== false) return false
  }
  for (const key in fileSystem) {
    if (key !== 'read' && key !== 'write' && key !== 'entries' && key !== 'globScanMaxDepth') return false
  }
  const { read, write, entries, globScanMaxDepth } = fileSystem
  if (globScanMaxDepth != null && (!Number.isInteger(globScanMaxDepth) || globScanMaxDepth < 1)) return false
  if (write != null && (!Array.isArray(write) || write.length)) return false
  if (read != null && (!Array.isArray(read) || !read.every((path) => typeof path === 'string' && path))) return false
  if (entries != null && (!Array.isArray(entries) || !entries.every(readEntry))) return false
  return !!read?.length || !!entries?.length
}

function readEntry(entry: Frame) {
  if (entry?.access !== 'read' || Object.keys(entry).some((key) => key !== 'path' && key !== 'access')) return false
  const path = entry.path
  if (!path || Object.keys(path).length !== 2) return false
  switch (path.type) {
    case 'path':
      return typeof path.path === 'string' && !!path.path
    case 'glob_pattern':
      return typeof path.pattern === 'string' && !!path.pattern
    case 'special': {
      const { value } = path
      return typeof value?.kind === 'string' && Object.keys(value).every((key) =>
        key === 'kind' || ((key === 'path' || key === 'subpath') && (value[key] == null || typeof value[key] === 'string'))
      )
    }
    default:
      return false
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
      // Only our steer requests use string IDs. A rejected steer belongs to
      // the sending composer, not to the original turn or a server request.
      if (!method && typeof id === 'string' && req?.nativeSteering) {
        if (error || !turnId || result?.turnId !== turnId)
          req.nativeSteering.reject(id, 'Codex did not accept guidance for this turn. Check that it is still running.')
        else events?.guidance(id)
        return
      }
      if (error) throw new Error(error.message)
      if (id != null && method) {
        const details = method === 'item/fileChange/requestApproval'
          ? { ...p, changes: p.changes ?? changes.get(p.itemId) }
          : p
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
      // The start response and notification may arrive in either order.
      if (!turnId && threadId && (id === 3 || (method === 'turn/started' && p?.threadId === threadId))) {
        turnId = id === 3 ? result.turn.id : p.turn.id
        req.nativeSteering?.connect((id, text) =>
          send({
            id,
            method: 'turn/steer',
            params: { threadId, expectedTurnId: turnId, input: [{ type: 'text', text, text_elements: [] }] },
          })
        )
      }
      // Account-wide, so it names no thread.
      if (method === 'account/rateLimits/updated') req.limits?.(p?.rateLimits)
      if (!threadId || p?.threadId !== threadId) return
      if (method === 'turn/plan/updated' && (!turnId || p.turnId === turnId)) events.plan(p.plan, 'step')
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
      if (p.turnId && turnId && p.turnId !== turnId) return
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
        case 'imageView': {
          if (events.hasResult(item.id) || req.signal.aborted) break
          events.tool(item.id, 'View image', item.path)
          if (!done) break
          // Codex normally sends only id and path, without a status.
          const success = !item.status || ['completed', 'success', 'succeeded'].includes(item.status)
          if (!success || failed || item.error || item.failure) {
            events.result(item.id, item.error?.message || item.failure || 'Image view failed', true)
            break
          }
          const image = await chatImage(req.cwd, item.path, req.temporaryPreviews, req.signal).catch(() => undefined)
          if (req.signal.aborted) break
          if (!image) {
            events.result(
              item.id,
              'Preview unavailable. Choose a readable image in this checkout (up to 10 MiB and 40 megapixels).',
              true
            )
          } else if (!events.image(image.base64, image.mime, item.id)) {
            events.result(item.id, 'Preview unavailable. This turn reached its attachment limit.', true)
          } else events.result(item.id, 'Viewed image')
          break
        }
        case 'webSearch':
          events.tool(item.id, 'Web search', item.query ?? item.path)
          if (done) events.result(item.id, item.action ?? item.status, failed)
          break
      }
    },
  }
}
