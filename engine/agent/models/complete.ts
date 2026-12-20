import type { Call, Completion, ModelRequest, Schema } from '../contracts.ts'
import { array, events, json, ModelError, object, request, string, type Endpoint } from './http.ts'
import { payload, type CallOptions } from './messages.ts'

type PartialCall = Call & { fragments: string }

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function usage(api: Endpoint['api'], data: Schema): Completion['usage'] {
  if (api === 'google')
    return {
      input: count(data.promptTokenCount),
      output: count(data.candidatesTokenCount) + count(data.thoughtsTokenCount),
      cached: count(data.cachedContentTokenCount),
    }
  if (api === 'anthropic') {
    const cached = count(data.cache_read_input_tokens)
    return {
      input: count(data.input_tokens) + cached + count(data.cache_creation_input_tokens),
      output: count(data.output_tokens),
      cached,
    }
  }
  const details = object(data.prompt_tokens_details ?? data.input_tokens_details ?? {})
  return {
    input: count(data.prompt_tokens ?? data.input_tokens),
    output: count(data.completion_tokens ?? data.output_tokens),
    cached: count(details.cached_tokens ?? data.prompt_cache_hit_tokens),
    cost: typeof data.cost === 'number' ? count(data.cost) : undefined,
  }
}

// Different providers finish a call over several frames. Never expose calls to
// the agent until the entire turn has terminated cleanly and every input parses.
class Turn {
  readonly result: Completion = { text: '', calls: [] }
  readonly calls = new Map<number, PartialCall>()
  readonly reasoning = new Map<number, Schema>()
  readonly tokens: Schema = {}
  finished = false

  constructor(readonly req: ModelRequest) {}

  text(value: unknown) {
    const text = string(value)
    if (!text) return
    this.result.text += text
    this.req.delta(text)
  }

  call(index: unknown) {
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0)
      throw new ModelError('Invalid tool call index.')
    let call = this.calls.get(index)
    if (!call) {
      call = { id: '', name: '', args: {}, fragments: '' }
      this.calls.set(index, call)
    }
    return call
  }

  stop(reason: unknown) {
    if (!reason) return
    if (
      ['length', 'max_tokens', 'MAX_TOKENS', 'model_context_window_exceeded', 'max_output_tokens'].includes(
        string(reason)
      )
    ) {
      this.result.truncated = true
    } else if (
      !['stop', 'tool_calls', 'end_turn', 'tool_use', 'stop_sequence', 'STOP', 'completed'].includes(string(reason))
    ) {
      throw new ModelError(
        'Provider stopped without completing the turn. Check safety filters, context and tool support.'
      )
    }
    this.finished = true
  }

  chat(event: Schema) {
    const choice = array(event.choices)[0]
    if (!choice) return
    const { delta, message, finish_reason } = object(choice)
    const part = object(delta ?? message ?? {})
    if (Array.isArray(part.content)) {
      for (const block of part.content) this.text(object(block).text)
    } else this.text(part.content)
    this.text(part.refusal)
    if (part.reasoning_content) this.result.reasoning = (this.result.reasoning ?? '') + string(part.reasoning_content)
    // OpenRouter streams signed/opaque reasoning in indexed pieces. Preserve
    // each block intact across tool calls, separately from visible content.
    for (const [i, item] of array(part.reasoning_details).entries()) {
      const detail = object(item)
      const index = count(detail.index ?? i)
      const block = this.reasoning.get(index)
      if (!block) this.reasoning.set(index, detail)
      else {
        for (const field of ['text', 'summary', 'data', 'signature']) {
          if (detail[field]) detail[field] = string(block[field]) + string(detail[field])
        }
        Object.assign(block, detail)
      }
    }
    for (const [i, item] of array(part.tool_calls).entries()) {
      const tool = object(item)
      const fn = object(tool.function ?? {})
      const call = this.call(tool.index ?? i)
      if (tool.id) call.id = string(tool.id)
      if (fn.name && fn.name !== call.name) call.name += string(fn.name)
      if (typeof fn.arguments === 'string') call.fragments += fn.arguments
      else if (fn.arguments != null) call.args = object(fn.arguments)
      if (tool.extra_content) {
        const google = object(tool.extra_content).google
        if (google) call.signature = string(object(google).thought_signature)
      }
    }
    this.stop(finish_reason)
  }

  anthropic(event: Schema) {
    if (event.type === 'message_start') {
      Object.assign(this.tokens, object(event.message).usage)
    } else if (event.type === 'message_delta') {
      this.stop(object(event.delta).stop_reason)
    } else if (event.type === 'message_stop') {
      this.finished = true
    } else if (event.type === 'content_block_delta') {
      const delta = object(event.delta)
      if (delta.type === 'text_delta') this.text(delta.text)
      if (delta.type === 'input_json_delta') this.call(event.index).fragments += string(delta.partial_json)
      const thought = this.reasoning.get(count(event.index))
      if (thought && delta.type === 'thinking_delta')
        thought.thinking = string(thought.thinking) + string(delta.thinking)
      if (thought && delta.type === 'signature_delta')
        thought.signature = string(thought.signature) + string(delta.signature)
    } else {
      const blocks = event.type === 'content_block_start' ? [event.content_block] : array(event.content)
      for (const [i, item] of blocks.entries()) {
        const block = object(item)
        const index = event.index ?? i
        if (block.type === 'text') this.text(block.text)
        else if (block.type === 'tool_use') {
          const call = this.call(index)
          call.id = string(block.id)
          call.name = string(block.name)
          call.args = object(block.input ?? {})
        } else if (block.type === 'thinking' || block.type === 'redacted_thinking')
          this.reasoning.set(count(index), block)
      }
      this.stop(event.stop_reason)
    }
  }

  google(event: Schema) {
    if (event.promptFeedback && object(event.promptFeedback).blockReason)
      throw new ModelError('Gemini blocked this prompt.')
    const candidate = array(event.candidates)[0]
    if (!candidate) return
    const { content, finishReason } = object(candidate)
    for (const item of array(object(content ?? {}).parts)) {
      const part = object(item)
      if (part.thought) continue
      this.text(part.text)
      if (part.functionCall) {
        const fn = object(part.functionCall)
        const call = this.call(this.calls.size)
        call.id = string(fn.id)
        call.name = string(fn.name)
        call.args = object(fn.args ?? {})
        if (part.thoughtSignature) call.signature = string(part.thoughtSignature)
      }
    }
    this.stop(finishReason)
  }

  responseItem(item: Schema, index: number, readText: boolean) {
    if (item.type === 'function_call') {
      const call = this.call(index)
      call.id = string(item.call_id)
      call.name = string(item.name)
      if (item.arguments) call.fragments = string(item.arguments)
    } else if (item.type === 'reasoning') this.reasoning.set(index, item)
    else if (item.type === 'message' && readText) {
      for (const part of array(item.content)) this.text(object(part).text ?? object(part).refusal)
    }
  }

  responses(event: Schema) {
    if (event.type === 'response.failed') throw new ModelError('OpenAI could not complete the response.')
    if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') this.text(event.delta)
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      this.responseItem(object(event.item), count(event.output_index), false)
    } else if (event.type === 'response.function_call_arguments.delta') {
      this.call(event.output_index).fragments += string(event.delta)
    } else if (event.type === 'response.function_call_arguments.done') {
      this.call(event.output_index).fragments = string(event.arguments)
    } else if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.output) {
      const response = event.response ? object(event.response) : event
      const readText = !this.result.text
      for (const [i, item] of array(response.output).entries()) this.responseItem(object(item), i, readText)
      Object.assign(this.tokens, response.usage)
      this.stop(
        response.incomplete_details ? object(response.incomplete_details).reason : (response.status ?? 'completed')
      )
    }
  }

  finish(api: Endpoint['api']) {
    const { result } = this
    if (!this.finished) throw new ModelError('Model stream ended before completion.')
    if (Object.keys(this.tokens).length) result.usage = usage(api, this.tokens)
    if (!result.truncated) {
      const ids = new Set<string>()
      for (const index of [...this.calls.keys()].sort((a, b) => a - b)) {
        const { name, id, args, signature, fragments } = this.calls.get(index)!
        const callId = id || `call_${crypto.randomUUID()}`
        if (!name || ids.has(callId)) throw new ModelError('Malformed or duplicate model tool call.')
        ids.add(callId)
        result.calls.push({ name, id: callId, args: fragments ? object(json(fragments)) : args, signature })
      }
      if (!result.text && !result.calls.length) throw new ModelError('Model returned no text or tool calls.')
      if (this.reasoning.size) {
        const blocks = [...this.reasoning.values()]
        result.reasoning =
          api === 'chat'
            ? JSON.stringify({ reasoning_details: blocks, reasoning_content: result.reasoning })
            : JSON.stringify(blocks)
      }
    }
    return result
  }
}

export async function complete(
  e: Endpoint,
  model: string,
  req: ModelRequest,
  options?: CallOptions
): Promise<Completion> {
  req.signal.throwIfAborted()
  const { path, body } = payload(e, model, req, options)
  const response = await request(e, path, req.signal, body)
  const turn = new Turn(req)
  try {
    for await (const event of events(response, req.signal)) {
      req.signal.throwIfAborted()
      if (event.error || event.type === 'error') throw new ModelError(`${e.id}: provider reported a model error.`)
      if (event.type === '[DONE]') {
        if (e.api === 'chat') turn.finished = true
        break
      }
      if (event.usage || event.usageMetadata) Object.assign(turn.tokens, object(event.usage ?? event.usageMetadata))
      turn[e.api](event)
      if (event.type === 'message_stop' || event.type === 'response.completed') break
    }
    req.signal.throwIfAborted()
    if (!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) turn.finished = true
    return turn.finish(e.api)
  } catch (error) {
    req.signal.throwIfAborted()
    if (error instanceof ModelError) throw error
    throw new ModelError(`${e.id}: failed to read the model response.`)
  }
}
