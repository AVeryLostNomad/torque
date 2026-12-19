import type { HarnessRequest } from '../types.ts'
import { Activities, approve } from './activity.ts'
import { redact, type Protocol } from './process.ts'

export function claude(req?: HarnessRequest): Protocol {
  const events = req && new Activities(req)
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
          if (!req) return response.models.map((model: { value: string }) => model.value)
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
            { type: 'text', text: /^\s*\//.test(req.prompt) ? `User message:\n${req.prompt}` : req.prompt },
          ]
          send({ type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content } })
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
        const allowed = await approve(req, `Allow ${request.tool_name}?`, request.input)
        const response = allowed
          ? { behavior: 'allow', updatedInput: request.input }
          : { behavior: 'deny', message: 'User declined' }
        send({ type: 'control_response', response: { request_id, subtype: 'success', response } })
        return
      }
      if (!req || !events) return
      if (frame.type === 'result') {
        if (frame.is_error || frame.subtype !== 'success') {
          throw new Error(frame.errors?.join('\n') || frame.result || `Claude: ${frame.subtype}`)
        }
        if (!events.hasText) events.text(frame.result)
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
