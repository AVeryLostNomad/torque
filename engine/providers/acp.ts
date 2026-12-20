import type { HarnessRequest } from '../types.ts'
import { Activities, approve } from './activity.ts'
import { modelRow, type Frame, type Protocol } from './process.ts'

// Antigravity ACP v1 accepts stdio servers without changing the user's config.
export function acp(cwd: string, req?: HarnessRequest): Protocol {
  const events = req && new Activities(req)
  const tools = new Map<string, Frame>()
  let sessionId: string | undefined
  let canClose = false
  const jsonrpc = '2.0'
  return {
    start(send) {
      send({
        jsonrpc,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'torque', version: '0.1.0' },
        },
      })
    },
    cancel: () => (sessionId ? { jsonrpc, method: 'session/cancel', params: { sessionId } } : undefined),
    async receive({ method, id, params, result, error }, send) {
      if (error) throw new Error(error.code === -32000 ? 'Authentication required' : error.message)
      if (method && id != null) {
        if (method !== 'session/request_permission' || !req || params.sessionId !== sessionId) {
          send({ jsonrpc, id, error: { code: -32601, message: 'Unsupported host request' } })
          return
        }
        const call = { ...tools.get(params.toolCall.toolCallId), ...params.toolCall }
        const allow = params.options.find((opt: Frame) => opt.kind === 'allow_once')
        const deny = params.options.find((opt: Frame) => opt.kind === 'reject_once')
        const selected =
          allow && (await approve(req, `Allow ${call.title || call.kind || 'tool'}?`, call)) ? allow : deny
        const outcome = selected ? { outcome: 'selected', optionId: selected.optionId } : { outcome: 'cancelled' }
        send({ jsonrpc, id, result: { outcome } })
        return
      }
      if (method === 'session/update' && params.sessionId === sessionId && events) {
        const u = params.update
        if (u.sessionUpdate === 'agent_message_chunk') {
          if (u.content.type === 'text') events.text(u.content.text)
          if (u.content.type === 'image') events.image(u.content.data, u.content.mimeType, u.messageId)
        } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
          const key = u.toolCallId
          const call = { ...tools.get(key), ...u }
          events.tool(key, call.title || call.name || call.kind || 'Tool', call.rawInput ?? call.locations)
          if (call.status === 'completed' || call.status === 'failed') {
            const output = call.content?.length ? call.content : (call.rawOutput ?? call.status)
            events.result(key, output, call.status === 'failed')
            tools.delete(key)
          } else tools.set(key, call)
        }
        return
      }
      if (id === 1) {
        if (result.protocolVersion !== 1) throw new Error('Unsupported ACP protocol version')
        canClose = !!result.agentCapabilities?.sessionCapabilities?.close
        if (req?.images.length && !result.agentCapabilities?.promptCapabilities?.image) {
          throw new Error(`${req.provider} did not advertise support for image attachments`)
        }
        const mcpServers = req
          ? [
              {
                name: 'torque',
                command: req.mcp.command,
                args: req.mcp.args,
                env: Object.entries(req.mcp.env).map(([name, value]) => ({ name, value })),
              },
            ]
          : []
        send({ jsonrpc, id: 2, method: 'session/new', params: { cwd, mcpServers } })
        return
      }
      if (id === 2) {
        sessionId = result.sessionId
        const model = result.configOptions?.find(
          (option: Frame) => option.category === 'model' || option.id === 'model'
        )
        if (!req) {
          if (canClose) send({ jsonrpc, id: 5, method: 'session/close', params: { sessionId } })
          const listed: Frame[] = model
            ? model.options.flatMap((group: Frame) => group.options || [group])
            : result.models?.availableModels || []
          return listed.flatMap((m) => modelRow(m.value ?? m.modelId, m.name, m.description) ?? [])
        }
        if (req.model && req.model !== 'default') {
          send(
            model
              ? {
                  jsonrpc,
                  id: 3,
                  method: 'session/set_config_option',
                  params: { sessionId, configId: model.id, value: req.model },
                }
              : { jsonrpc, id: 3, method: 'session/set_model', params: { sessionId, modelId: req.model } }
          )
          return
        }
      }
      if ((id === 2 || id === 3) && req) {
        const text = `${req.system}\n\n${req.prompt}`
        const prompt = [
          { type: 'text', text },
          ...req.images.map((pic) => ({ type: 'image', data: pic.base64, mimeType: pic.mime })),
        ]
        send({ jsonrpc, id: 4, method: 'session/prompt', params: { sessionId, prompt } })
      }
      if (id === 4) {
        if (result.stopReason !== 'end_turn') throw new Error(`Agent stopped: ${result.stopReason}`)
        if (canClose) send({ jsonrpc, id: 5, method: 'session/close', params: { sessionId } })
        return []
      }
    },
  }
}
