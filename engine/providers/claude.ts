import type { HarnessRequest, ModelRow } from '../types.ts'
import { Activities, approve } from './activity.ts'
import { bounded, modelRow, redact, type Frame, type Protocol } from './process.ts'

// Aliases such as `opus` are listed with the version they resolve to. Send
// that pinned ID back, so the picker names the model a turn really runs.
export function claudeModels(listed: unknown): ModelRow[] {
  const rows = new Map<string, ModelRow>()
  for (const model of Array.isArray(listed) ? (listed as Frame[]) : []) {
    const id = model?.value === 'default' ? 'default' : model?.resolvedModel || model?.value
    const row = modelRow(id, model.displayName, model.description, model.supportsEffort && model.supportedEffortLevels)
    if (row && !rows.has(row.id)) rows.set(row.id, row)
  }
  return [...rows.values()]
}

// What `/usage` shows, asked of the CLI itself, without the reading of its
// logs that `/usage` also does (`skip_behaviors`).
export function claudeUsage(found: (answer: Frame) => void): Protocol {
  return {
    start(send) {
      send({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } })
    },
    async receive(frame, send) {
      if (frame.type !== 'control_response') return
      const { subtype, request_id, error, response } = frame.response
      if (subtype === 'error') throw new Error(error)
      if (request_id === 'init')
        send({
          type: 'control_request',
          request_id: 'usage',
          request: { subtype: 'get_usage', skip_behaviors: true },
        })
      if (request_id !== 'usage') return
      found(response)
      return []
    },
  }
}

function userText(text: string) {
  return { type: 'text', text: /^\s*\//.test(text) ? `User message:\n${text}` : text }
}

export function claude(req?: HarnessRequest, account?: (name: string) => void): Protocol {
  const events = req && new Activities(req)
  const steering = req?.nativeSteering
  const streamed = new Set<string>()
  let messageId = ''
  return {
    start(send) {
      send({
        type: 'control_request',
        request_id: 'init',
        request: { subtype: 'initialize', appendSystemPrompt: req?.system },
      })
    },
    cancel: () => ({ type: 'control_request', request_id: 'stop', request: { subtype: 'interrupt' } }),
    async receive(frame, send) {
      if (frame.type === 'control_response') {
        const { subtype, request_id, error, response } = frame.response
        if (subtype === 'error') throw new Error(error)
        if (request_id === 'init') {
          if (!req) {
            account?.(bounded(response.account?.email || response.account?.organization))
            return claudeModels(response.models)
          }
          // Dynamic process servers use stdin so env values never appear in argv or project config.
          send({
            type: 'control_request',
            request_id: 'servers',
            request: {
              subtype: 'mcp_set_servers',
              servers: { torque: { type: 'stdio', ...req.mcp } },
            },
          })
        } else if (request_id === 'servers' && req) {
          if (response.errors?.torque) req.emit({ kind: 'status', text: 'Claude could not start Torque tools.' })
          const content = [
            ...req.images.map((image) => ({
              type: 'image',
              source: { type: 'base64', media_type: image.mime, data: image.base64 },
            })),
            userText(req.prompt),
          ]
          send({ type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content } })
          // A human priority message lets Claude redirect generation or move a
          // running tool to the background. An explicit interrupt is for Stop.
          steering?.connect((uuid, text) =>
            send({
              type: 'user',
              session_id: '',
              parent_tool_use_id: null,
              uuid,
              priority: 'now',
              origin: { kind: 'human' },
              client_composed: true,
              message: { role: 'user', content: [userText(text)] },
            })
          )
        }
        return
      }
      if (frame.type === 'control_request') {
        const { request_id, request } = frame
        if (request.subtype !== 'can_use_tool' || !req) {
          send({
            type: 'control_response',
            response: { request_id, subtype: 'error', error: 'Unsupported host request' },
          })
          return
        }
        const allowed = await approve(
          req,
          `Allow ${request.tool_name}?`,
          request.input,
          request.tool_name === 'Read' ? { category: 'file-read' } : undefined
        )
        const response = allowed
          ? { behavior: 'allow', updatedInput: request.input }
          : { behavior: 'deny', message: 'User declined' }
        send({ type: 'control_response', response: { request_id, subtype: 'success', response } })
        return
      }
      if (!req || !events) return
      if (frame.type === 'user' && frame.isReplay) {
        events.guidance(frame.uuid)
        return
      }
      // Claude can merge several inputs into one response or pick up a
      // message between tools. Each UUID is acknowledged at most once.
      if (steering?.waiting && !frame.parent_tool_use_id) {
        if (Array.isArray(frame.user_message_uuids)) {
          for (const id of frame.user_message_uuids) events.guidance(id)
        } else if (frame.user_message_uuid) events.guidance(frame.user_message_uuid)
      }
      if (frame.type === 'result') {
        // Priority input may end the old response (even before its first
        // token) with a separate result. Keep reading the same CLI session.
        const redirected =
          steering?.waiting && (frame.terminal_reason === 'aborted_streaming' || frame.terminal_reason === 'aborted_tools')
        if (!redirected && (frame.is_error || frame.subtype !== 'success')) {
          throw new Error(frame.errors?.join('\n') || frame.result || `Claude: ${frame.subtype}`)
        }
        if (!redirected && !events.hasText) events.text(frame.result)
        if (steering?.waiting && (redirected || frame.queued_turn_count !== 0)) {
          streamed.clear()
          messageId = ''
          events.hasText = false
          return
        }
        return []
      }
      if (frame.type === 'stream_event') {
        const event = frame.event
        if (event.type === 'message_start') messageId = event.message.id
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta' && event.delta.text) {
          streamed.add(messageId)
          events.text(event.delta.text)
        }
        return
      }
      if (frame.type !== 'user' && frame.type !== 'assistant') return
      if (frame.error) throw new Error(`Claude: ${redact(frame.error, req)}`)
      const message = frame.message
      if (!Array.isArray(message.content)) return
      for (const block of message.content) {
        if (block.type === 'tool_result') events.result(block.tool_use_id, block.content, block.is_error)
        if (frame.type !== 'assistant') continue
        if (block.type === 'tool_use' || block.type === 'server_tool_use')
          events.tool(block.id, block.name, block.input)
        if (block.type === 'text' && !streamed.has(message.id || messageId) && !streamed.has(''))
          events.text(block.text)
        if (block.type === 'image') events.image(block.source?.data, block.source?.media_type, message.id)
      }
    },
  }
}
