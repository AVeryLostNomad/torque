import type { HarnessRequest } from '../types.ts'
import { Activities, approve } from './activity.ts'
import { effortLevel, modelRow, type Frame, type Protocol } from './process.ts'

// A session option, by its ACP category or the ID agents give it.
const option = (options: Frame[] | undefined, kind: string) =>
  options?.find((item) => item.category === kind || item.id === kind)
const choices = (select: Frame | undefined): Frame[] =>
  select?.options?.flatMap((group: Frame) => group.options || [group]) ?? []
// A thinking level is named by its value, or only by its label.
const levelOf = (choice: Frame) => effortLevel(choice.value) || effortLevel(choice.name)

// Antigravity ACP v1 accepts stdio servers without changing the user's config.
export function acp(cwd: string, req?: HarnessRequest): Protocol {
  const events = req && new Activities(req)
  const tools = new Map<string, Frame>()
  let sessionId: string | undefined
  let canClose = false
  // What is still to be chosen before the prompt, and the options to choose from.
  let options: Frame[] | undefined
  const choosing = { model: !!req?.model && req.model !== 'default', effort: !!req?.effort }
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
        const { toolCallId, ...call } = { ...tools.get(params.toolCall.toolCallId), ...params.toolCall }
        const allow = params.options.find((opt: Frame) => opt.kind === 'allow_once')
        const deny = params.options.find((opt: Frame) => opt.kind === 'reject_once')
        // Only the transport ID changes on each execution. A bare display
        // title with no arguments or target isn't a reusable permission.
        const identified = call.rawInput != null || !!call.locations?.length || !!call.content?.length
        // Only the protocol kind identifies a read. A diff or terminal
        // describes a different action, even under a conflicting read label.
        const read =
          call.kind === 'read' &&
          (call.content == null ||
            (Array.isArray(call.content) && call.content.every((block: Frame) => block?.type === 'content')))
        const title = `Allow ${call.title || call.kind || 'tool'}?`
        const target = read ? { category: 'file-read' as const } : identified ? undefined : false
        const selected = allow && (await approve(req, title, call, target)) ? allow : deny
        const outcome = selected ? { outcome: 'selected', optionId: selected.optionId } : { outcome: 'cancelled' }
        send({ jsonrpc, id, result: { outcome } })
        return
      }
      if (method === 'session/update' && params.sessionId === sessionId && events) {
        const u = params.update
        if (u.sessionUpdate === 'plan') {
          events.plan(u.entries, 'content')
        } else if (u.sessionUpdate === 'agent_message_chunk') {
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
        options = result.configOptions
        if (!req) {
          if (canClose) send({ jsonrpc, id: 5, method: 'session/close', params: { sessionId } })
          const model = option(options, 'model')
          const listed: Frame[] = model ? choices(model) : result.models?.availableModels || []
          // The thinking levels belong to the session's current model: every
          // row shows them, and a turn checks again once its model is set.
          const thinking = option(options, 'thought_level')
          const levels = choices(thinking).map(levelOf)
          const standard = choices(thinking).find((choice) => choice.value === thinking?.currentValue)
          return listed.flatMap(
            (m) => modelRow(m.value ?? m.modelId, m.name, m.description, levels, standard && levelOf(standard)) ?? []
          )
        }
      }
      // A changed model can change which thinking levels there are.
      if (id === 3 && result?.configOptions) options = result.configOptions
      if (id === 3) choosing.model = false
      if (id === 6) choosing.effort = false
      if ((id === 2 || id === 3 || id === 6) && req) {
        const select = (configId: string, value: unknown) => ({
          jsonrpc,
          id: choosing.model ? 3 : 6,
          method: 'session/set_config_option',
          params: { sessionId, configId, value },
        })
        if (choosing.model) {
          const model = option(options, 'model')
          send(
            model
              ? select(model.id, req.model)
              : { jsonrpc, id: 3, method: 'session/set_model', params: { sessionId, modelId: req.model } }
          )
          return
        }
        if (choosing.effort) {
          const thinking = option(options, 'thought_level')
          const level = choices(thinking).find((choice) => levelOf(choice) === req.effort)
          if (!thinking || !level) throw new Error(`This model does not offer ${req.effort} thinking.`)
          send(select(thinking.id, level.value))
          return
        }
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
