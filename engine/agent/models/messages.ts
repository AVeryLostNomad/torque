import type { Picture } from '../../types.ts'
import type { Chat, ModelRequest, Schema } from '../contracts.ts'
import { array, json, object, type Endpoint } from './http.ts'

function textBlocks(text: string, type = 'text') {
  return text ? [{ type, text }] : []
}

function imageUrl(image: Picture) {
  return `data:${image.mime};base64,${image.base64}`
}

function chatImage(image: Picture) {
  return { type: 'image_url', image_url: { url: imageUrl(image) } }
}

function anthropicImage(image: Picture) {
  return { type: 'image', source: { type: 'base64', media_type: image.mime, data: image.base64 } }
}

function googleImage(image: Picture) {
  return { inlineData: { mimeType: image.mime, data: image.base64 } }
}

function toolText(message: Extract<Chat, { role: 'tool' }>) {
  return message.failed ? `Tool failed: ${message.text}` : message.text
}

// Chat Completions tool messages only accept text. Supply images after *all*
// parallel results, so a user message never breaks a call/result group.
function chatMessages(req: ModelRequest) {
  const messages: Schema[] = []
  if (req.system) messages.push({ role: 'system', content: req.system })
  let pictures: Schema[] = []
  for (const [index, m] of req.messages.entries()) {
    const role = m.role
    if (m.role === 'tool') {
      messages.push({ role, tool_call_id: m.id, content: toolText(m) })
      if (m.image) pictures.push({ type: 'text', text: `Image from ${m.name} (${m.id}):` }, chatImage(m.image))
      if (pictures.length && req.messages[index + 1]?.role !== 'tool') {
        messages.push({ role: 'user', content: pictures })
        pictures = []
      }
    } else if (m.role === 'user') {
      messages.push({ role, content: m.images?.length ? [...textBlocks(m.text), ...m.images.map(chatImage)] : m.text })
    } else {
      const tool_calls = m.calls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) },
        extra_content: call.signature ? { google: { thought_signature: call.signature } } : undefined,
      }))
      const reasoning = m.reasoning?.startsWith('{"reasoning_details":')
        ? object(json(m.reasoning))
        : { reasoning_content: m.reasoning }
      messages.push({
        role,
        content: m.text || null,
        tool_calls: tool_calls.length ? tool_calls : undefined,
        reasoning_content: reasoning.reasoning_content,
        reasoning_details: reasoning.reasoning_details,
      })
    }
  }
  return messages
}

// Signed reasoning items must survive a tool round trip but aren't visible text.
function reasoningItems(m: Extract<Chat, { role: 'assistant' }>, ...types: string[]) {
  if (!m.reasoning?.startsWith('[')) return []
  return array(json(m.reasoning)).filter((item) => types.includes(String(object(item).type)))
}

function responsesInput(req: ModelRequest) {
  const items: Schema[] = []
  for (const m of req.messages) {
    if (m.role === 'tool') {
      const output = m.image
        ? [
            ...textBlocks(toolText(m), 'input_text'),
            { type: 'input_image', image_url: imageUrl(m.image), detail: 'auto' },
          ]
        : toolText(m)
      items.push({ type: 'function_call_output', call_id: m.id, output })
    } else if (m.role === 'assistant') {
      for (const item of reasoningItems(m, 'reasoning')) items.push(object(item))
      if (m.text) items.push({ role: m.role, content: m.text })
      for (const call of m.calls)
        items.push({
          type: 'function_call',
          call_id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.args),
        })
    } else {
      const content: Schema[] = textBlocks(m.text, 'input_text')
      for (const image of m.images ?? [])
        content.push({ type: 'input_image', image_url: imageUrl(image), detail: 'auto' })
      items.push({ role: m.role, content })
    }
  }
  return items
}

function anthropicMessages(req: ModelRequest) {
  const messages: { role: string; content: unknown[] }[] = []
  for (const m of req.messages) {
    const role = m.role === 'assistant' ? 'assistant' : 'user'
    if (messages.at(-1)?.role !== role) messages.push({ role, content: [] })
    const { content } = messages.at(-1)!
    if (m.role === 'tool') {
      content.push({
        type: 'tool_result',
        tool_use_id: m.id,
        is_error: m.failed,
        content: m.image ? [...textBlocks(m.text), anthropicImage(m.image)] : m.text,
      })
    } else if (m.role === 'assistant') {
      content.push(...reasoningItems(m, 'thinking', 'redacted_thinking'), ...textBlocks(m.text))
      for (const call of m.calls) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args })
    } else {
      content.push(...textBlocks(m.text))
      for (const image of m.images ?? []) content.push(anthropicImage(image))
    }
  }
  return messages
}

function googleMessages(req: ModelRequest, model: string) {
  const contents: { role: string; parts: Schema[] }[] = []
  const legacy = /^gemini-[12]\./.test(model)
  for (const m of req.messages) {
    const role = m.role === 'assistant' ? 'model' : 'user'
    if (contents.at(-1)?.role !== role) contents.push({ role, parts: [] })
    const { parts } = contents.at(-1)!
    if (m.role === 'tool') {
      parts.push({
        functionResponse: {
          name: m.name,
          id: m.id,
          response: m.failed ? { error: m.text } : { output: m.text },
          parts: m.image && !legacy ? [googleImage(m.image)] : undefined,
        },
      })
      if (m.image && legacy) parts.push(googleImage(m.image))
    } else {
      if (m.text) parts.push({ text: m.text })
      if (m.role === 'user') {
        for (const image of m.images ?? []) parts.push(googleImage(image))
      } else {
        for (const call of m.calls)
          parts.push({
            functionCall: { id: call.id, name: call.name, args: call.args },
            thoughtSignature: call.signature,
          })
      }
    }
  }
  return contents
}

// Limits for a short side call, such as a review, that is no agent turn.
// `zdr` asks OpenRouter to route only to zero-data-retention endpoints.
export type CallOptions = { maxOutput?: number; temperature?: number; zdr?: boolean }

export function payload(e: Endpoint, model: string, req: ModelRequest, options: CallOptions = {}) {
  const { system, effort } = req
  const { maxOutput, temperature } = options
  const tools = req.tools.length ? req.tools : undefined
  if (e.api === 'google') {
    const functionDeclarations = tools?.map(({ name, description, inputSchema }) => ({
      name,
      description,
      parametersJsonSchema: inputSchema,
    }))
    let thinkingConfig
    if (effort && /^gemini-2\.5/.test(model))
      thinkingConfig = { thinkingBudget: { low: 1024, medium: 4096, high: 8192 }[effort] }
    else if (effort && /^gemini-[34]/.test(model))
      thinkingConfig = {
        thinkingLevel: effort === 'medium' && model.startsWith('gemini-3-pro') ? 'HIGH' : effort.toUpperCase(),
      }
    return {
      path: `/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      body: {
        systemInstruction: system ? { parts: [{ text: system }] } : undefined,
        contents: googleMessages(req, model),
        tools: functionDeclarations && [{ functionDeclarations }],
        generationConfig: (thinkingConfig || maxOutput || temperature !== undefined) && {
          thinkingConfig,
          maxOutputTokens: maxOutput,
          temperature,
        },
      },
    }
  }
  if (e.api === 'anthropic') {
    const adaptive = /^claude-(?:opus|sonnet)-4-[6-9]|^claude-\w+-[5-9]/.test(model)
    return {
      path: '/messages',
      body: {
        model,
        max_tokens: maxOutput ?? 16384,
        temperature,
        stream: true,
        system: system || undefined,
        messages: anthropicMessages(req),
        tools: tools?.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema })),
        thinking: adaptive && effort ? { type: 'adaptive' } : undefined,
        output_config: adaptive && effort ? { effort } : undefined,
      },
    }
  }
  const functions = tools?.map(({ name, description, inputSchema }) => ({ name, description, parameters: inputSchema }))
  if (e.api === 'responses') {
    return {
      path: '/responses',
      body: {
        model,
        stream: true,
        store: false,
        include: ['reasoning.encrypted_content'],
        instructions: system || undefined,
        input: responsesInput(req),
        tools: functions?.map((tool) => ({ type: 'function', ...tool, strict: false })),
        reasoning: effort && { effort },
        max_output_tokens: maxOutput,
      },
    }
  }
  // OpenAI's reasoning models take their own output limit and no temperature.
  const reasoning = /^(?:gpt-5|o[134])/.test(model)
  return {
    path: '/chat/completions',
    body: {
      model,
      stream: true,
      stream_options: e.id === 'mistral' ? undefined : { include_usage: true },
      messages: chatMessages(req),
      tools: functions?.map((tool) => ({ type: 'function', function: tool })),
      reasoning_effort: reasoning ? effort : undefined,
      max_tokens: reasoning ? undefined : maxOutput,
      max_completion_tokens: reasoning ? maxOutput : undefined,
      temperature: reasoning ? undefined : temperature,
      provider: e.id === 'openrouter' && options.zdr ? { zdr: true } : undefined,
    },
  }
}
