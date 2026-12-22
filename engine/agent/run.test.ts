import { expect, test } from 'bun:test'
import type { Activity } from '../types.ts'
import type { Completion, DirectRequest, Model, ModelRequest, Tool, Toolbox } from './contracts.ts'
import { drive } from './loop/agent.ts'
import { Steering } from './loop/steering.ts'
import { runtimeTools } from './runtime.ts'
import { RateLimit } from './models/http.ts'

function fixture(overrides: Partial<DirectRequest> = {}) {
  const events: Activity[] = []
  const controller = new AbortController()
  const req: DirectRequest = {
    provider: 'omp',
    model: 'default',
    cwd: '.',
    signal: controller.signal,
    system: 'Work in Torque.',
    prompt: 'Read the config.',
    images: [],
    mcp: { command: '', args: [], env: {} },
    emit: (event) => events.push(event),
    approve: async () => false,
    ...overrides,
  }
  const empty = async () => ({ tools: [] })
  const loaders: Parameters<typeof drive>[2] = { workspaceTools: empty, runtimeTools: empty, extensionTools: empty }
  const requests: ModelRequest[] = []
  function run(complete: Model['complete'], context = 32_768) {
    return drive(
      req,
      async (name) => ({
        name,
        context,
        complete: (message) => {
          requests.push(message)
          return complete(message)
        },
      }),
      loaders
    )
  }
  return { events, controller, req, loaders, requests, run }
}

function response(text: string, calls: Completion['calls'] = []): Completion {
  return { text, calls, usage: { input: 100, output: 10, cached: 40 } }
}
function readOnly(run: Tool['run']): Tool {
  return { name: 'read', description: 'Read a file.', inputSchema: { type: 'object' }, readOnly: true, run }
}

test('streams visible text once, preserves signed tool turns and images, redacts results and recovers from tool errors', async () => {
  const f = fixture({ env: { OPENAI_API_KEY: 'local-key-fragment' } })
  const image = { mime: 'image/png', base64: 'aGVsbG8=' }
  let closed = false
  f.loaders.workspaceTools = async () => ({
    tools: [readOnly(async () => ({ text: 'config=local-key-fragment', image }))],
    close: async () => {
      closed = true
    },
  })
  f.loaders.extensionTools = async () => ({
    tools: [
      readOnly(async () => {
        throw Error('shadowed')
      }),
    ],
  })
  await f.run(async ({ delta }) => {
    if (f.requests.length === 1) return response('', [{ id: '1', name: 'unknown', args: {} }])
    if (f.requests.length === 2)
      return { ...response('', [{ id: '2', name: 'read', args: {}, signature: 'sig' }]), reasoning: 'private thought' }
    delta('Config is ')
    expect(f.events.at(-1)?.text).toBe('Config is ')
    delta('local-key-')
    delta('fragment. <think>hidden</think>')
    return response('Config is local-key-fragment. <think>hidden</think>')
  })
  expect(f.requests[1].messages.at(-1)).toMatchObject({ role: 'tool', failed: true, id: '1' })
  expect(f.requests[2].messages.at(-2)).toMatchObject({
    role: 'assistant',
    reasoning: 'private thought',
    calls: [{ id: '2', name: 'read', args: {}, signature: 'sig' }],
  })
  expect(f.requests[2].messages.at(-1)).toMatchObject({ text: 'config=[redacted]', image })
  expect(f.events.filter((e) => e.kind === 'image')).toMatchObject([{ image, id: '2' }])
  expect(
    f.events
      .filter((e) => e.kind === 'text')
      .map((e) => e.text)
      .join('')
  ).toBe('Config is [redacted]. ')
  expect(JSON.stringify(f.events)).not.toMatch(/local-key-fragment|private thought|hidden|shadowed/)
  expect(f.events.at(-1)?.text).toContain('300 input · 30 output tokens · 120 cached')
  expect(closed).toBe(true)
})

test('todo inspections retain the last valid list and task text cannot inject another row', async () => {
  const f = fixture()
  const item = { text: 'Audit\n[done] label', status: 'in_progress' }
  const steps = [{ items: [item] }, { items: [{ ...item, status: 'unknown' }] }, {}, { items: [] }]
  await f.run(async () => {
    const args = steps.shift()
    return args ? response('', [{ id: String(steps.length), name: 'todo', args }]) : response('Finished.')
  })
  const results = f.events.filter((e) => e.kind === 'result')
  expect(results.map((e) => e.title)).toEqual(['todo', 'Failed · todo', 'todo', 'todo'])
  expect(results[0].text).toBe('[in_progress] Audit [done] label')
  expect(results[2].text).toBe(results[0].text)
  expect(results[3].text).toBe('No tasks.')
})

for (const mode of ['plan', 'review'])
  test(`/${mode} cannot open runtime or extensions, write, store memory or dispatch tasks`, async () => {
    const writes: string[] = []
    const write = async () => {
      writes.push('write')
      return { text: 'written' }
    }
    const f = fixture({
      prompt: `/${mode} inspect src`,
      approve: async () => true,
      memory: { list: () => [], save: () => writes.push('memory'), remove: () => writes.push('remove') },
      builtins: [{ ...readOnly(write), name: 'torque_delegate' }],
    })
    f.loaders.workspaceTools = async (req) => {
      expect(await req.approve('write?', 'file')).toBe(false)
      return { tools: [{ ...readOnly(write), name: 'write', readOnly: false }, readOnly(async () => ({ text: 'ok' }))] }
    }
    f.loaders.runtimeTools = f.loaders.extensionTools = async () => {
      throw Error('unsafe initialization')
    }
    await f.run(async () =>
      f.requests.length === 1
        ? response(
            '',
            ['write', 'task', 'retain', 'torque_delegate'].map((name) => ({ id: name, name, args: {} }))
          )
        : response('Read-only findings.')
    )
    expect(f.requests[0].tools.map((t) => t.name).sort()).toEqual(['read', 'recall', 'todo'])
    expect(f.requests[0].system).toContain(mode === 'review' ? 'P0' : 'implementation steps')
    expect(f.requests[1].messages.filter((m) => m.role === 'tool' && m.failed)).toHaveLength(4)
    expect(writes).toEqual([])
  })

test('closing an unanswered approval cancels the turn without committing after late approval', async () => {
  const approval = Promise.withResolvers<boolean>()
  const asked = Promise.withResolvers<void>()
  let closed = false
  let saved = false
  const f = fixture({
    approve: () => {
      asked.resolve()
      return approval.promise
    },
    memory: {
      list: () => [],
      save: () => {
        saved = true
      },
      remove: () => {},
    },
  })
  f.loaders.workspaceTools = async () => ({
    tools: [],
    close: async () => {
      closed = true
    },
  })
  const work = f.run(async () =>
    response('', [{ id: 'save', name: 'retain', args: { id: 'testing', text: 'Use Bun.' } }])
  )
  await asked.promise
  f.controller.abort()
  await expect(work).rejects.toThrow(/abort/i)
  approval.resolve(true)
  expect(saved).toBe(false)
  expect(closed).toBe(true)
})

test('declined direct delegation cannot run; approved task fans out concurrently with ordered per-device errors', async () => {
  const pending = Promise.withResolvers<void>()
  const approvals: string[] = []
  const started: string[] = []
  const f = fixture({
    approve: async (_, detail) => {
      approvals.push(detail)
      return approvals.length === 2
    },
    builtins: [
      {
        ...readOnly(async (args) => {
          const { device } = args as { device: string }
          started.push(device)
          if (device === 'second') {
            pending.resolve()
            throw Error('offline')
          }
          await pending.promise
          return { text: 'findings' }
        }),
        name: 'torque_delegate',
        readOnly: false,
      },
    ],
  })
  const job = (device: string) => ({ device, prompt: 'Read tools.' })
  await f.run(async () =>
    f.requests.length === 1
      ? response('', [
          { name: 'torque_delegate', id: 'declined', args: job('forbidden') },
          { name: 'task', id: 'both', args: { tasks: [job('first'), job('second')] } },
        ])
      : response('One worker was unavailable.')
  )
  expect(started).toEqual(['first', 'second'])
  expect(approvals[1]).toContain('Read tools.')
  expect(f.requests[1].messages.at(-2)).toMatchObject({ role: 'tool', failed: true })
  expect(f.requests[1].messages.at(-1)?.text).toMatch(/first: findings[\s\S]*second FAILED: offline/)
})

test('a worker handle joins the requested tasks, returns only validated fields and rejects incomplete results', async () => {
  const jobs: string[] = []
  const f = fixture({
    approve: async () => true,
    builtins: [
      {
        ...readOnly(async (raw) => {
          if (
            !raw ||
            typeof raw !== 'object' ||
            !('prompt' in raw) ||
            !('device' in raw) ||
            typeof raw.prompt !== 'string'
          )
            throw Error('bad worker input')
          const { prompt, device } = raw
          jobs.push(prompt)
          return {
            text:
              device === 'left'
                ? 'Subagent done on left: ```json\n{"seen":true,"names":["foo","bar"]}\n```'
                : '{"seen":"yes"}',
          }
        }),
        name: 'torque_delegate',
        readOnly: false,
      },
    ],
  })
  f.loaders.workspaceTools = async () => ({
    tools: [
      readOnly(async () => {
        throw Error('unexpected filesystem access')
      }),
    ],
  })
  const spec = (device: string) => ({
    device,
    prompt: 'List names',
    output: [
      { name: 'seen', type: 'boolean' },
      { name: 'names', type: 'strings' },
    ],
  })
  await f.run(async () => {
    if (f.requests.length === 1)
      return response('', [
        { name: 'task', id: 'spawn', args: { background: true, tasks: [spec('left'), spec('right')] } },
      ])
    if (f.requests.length === 2)
      return response('', [
        { name: 'wait', id: 'join', args: { all: true } },
        { name: 'read', id: 'field', args: { path: 'agent://task-1/names:raw' } },
        { name: 'task_result', id: 'bad', args: { id: 'task-2', field: 'seen' } },
      ])
    return response('Only one worker returned valid data.')
  })
  expect(jobs[0]).toContain('"name":"seen"')
  expect(f.requests[1].messages.at(-1)?.text).toContain('task-2')
  expect(f.requests[2].messages.at(-3)?.text).toMatch(/left: .*"seen":true[\s\S]*right FAILED/)
  expect(f.requests[2].messages.at(-2)?.text).toContain('["foo","bar"]')
  expect(f.requests[2].messages.at(-1)).toMatchObject({ role: 'tool', failed: true })
  expect(f.requests[2].messages.at(-3)?.text).not.toContain('"yes"')
})

test('an early final answer is withheld until background workers are collected automatically', async () => {
  const result = Promise.withResolvers<{ text: string }>()
  const f = fixture({
    approve: async () => true,
    builtins: [{ ...readOnly(() => result.promise), name: 'torque_delegate', readOnly: false }],
  })
  await f.run(async ({ delta }) => {
    if (f.requests.length === 1)
      return response('', [
        { name: 'task', id: 'id', args: { background: true, tasks: [{ device: 'desk', prompt: 'Check.' }] } },
      ])
    if (f.requests.length === 2) {
      delta('Looks fine. ')
      result.resolve({ text: 'Found a crash.' })
      return response('Looks fine. ')
    }
    return response('A crash was found.')
  })
  expect(f.requests[2].messages.at(-1)?.text).toContain('Found a crash.')
  expect(
    f.events
      .filter((e) => e.kind === 'text')
      .map((e) => e.text)
      .join('')
  ).toBe('A crash was found.')
})

test('guidance interrupts generation and skips any unstarted tools while preserving already completed work', async () => {
  const steering = new Steering()
  const f = fixture({ steering })
  const executed: unknown[] = []
  f.loaders.workspaceTools = async () => ({
    tools: [
      readOnly(async (args) => {
        executed.push(args)
        steering.push('Stop after this file.')
        return { text: 'existing config' }
      }),
    ],
  })
  await f.run(async () => {
    if (f.requests.length === 1) {
      steering.push('Open the config first.')
      return response('stale reply')
    }
    if (f.requests.length === 2)
      return response('', [
        { name: 'read', id: 'a', args: { path: 'a' } },
        { name: 'read', id: 'b', args: { path: 'b' } },
      ])
    return response('Stopped.')
  })
  expect(f.requests[0].signal.aborted).toBe(true)
  expect(f.requests[1].messages.at(-1)?.text).toContain('Open the config first.')
  expect(executed).toEqual([{ path: 'a' }])
  expect(f.requests[2].messages.at(-3)?.text).toBe('existing config')
  expect(f.requests[2].messages.at(-2)).toMatchObject({ role: 'tool', id: 'b', failed: true })
  expect(f.requests[2].messages.at(-1)?.text).toContain('Stop after this file.')
  expect(f.events.filter((e) => e.kind === 'text').map((e) => e.text)).toEqual(['Stopped.'])
  expect(() => steering.push('too late')).toThrow('finished')
})

test('stream rules match case-insensitive regular expressions across deltas without releasing a tool call', async () => {
  const f = fixture({ prompt: '/rule /delete\\s+files?/i => keep the files\nClean up.' })
  await f.run(async ({ delta }) => {
    if (f.requests.length === 1) {
      delta('DEL')
      delta('ETE  file')
      return response('partial', [{ name: 'read', id: 'bad', args: {} }])
    }
    return response('Files kept.')
  })
  expect(f.requests[0].signal.aborted).toBe(true)
  expect(f.requests[1].messages.at(-1)?.text).toContain('keep the files')
  expect(f.events.some((e) => e.kind === 'tool')).toBe(false)
  const invalid = fixture({ prompt: '/rule /x*/ => avoid\nStart.' })
  await expect(invalid.run(async () => response('oops'))).rejects.toThrow('empty string')
})

for (const [language, installed, code, blocked] of [
  [
    'py',
    Bun.which('python3') || Bun.which('python'),
    'a = await tool.read(path="a")\nb = await tool.read({"path":"b"})\nprint(a["text"], b["text"])',
    'await tool.eval(code="3")',
  ],
  [
    'js',
    Bun.which('node'),
    '(await Promise.all([tool.read({path:"a"}),tool.read({path:"b"})])).map(x=>x.text).join(" ")',
    'await tool.eval({code:"3"})',
  ],
] as const) {
  test.skipIf(!installed)(
    `${language} cells can call published tools with normal redaction, but not reenter the interpreter`,
    async () => {
      const f = fixture({ env: { OPENAI_API_KEY: 'do-not-leak-this-value' }, approve: async () => true })
      f.loaders.runtimeTools = runtimeTools
      f.loaders.workspaceTools = async () => ({
        tools: [
          readOnly(async (args) => {
            if (!args || typeof args !== 'object' || !('path' in args)) throw Error('missing path')
            return { text: `${args.path}:do-not-leak-this-value` }
          }),
        ],
      })
      await f.run(async () =>
        f.requests.length === 1
          ? response('', [
              { name: 'eval', id: 'read-it', args: { language, code } },
              { name: 'eval', id: 'refuse', args: { language, code: blocked } },
            ])
          : response('Read twice.')
      )
      expect(f.requests[1].messages.at(-2)?.text).toContain('a:[redacted] b:[redacted]')
      expect(f.requests[1].messages.at(-1)?.text).toContain('Tool not available in this cell: eval')
      expect(f.events.filter((e) => e.kind === 'result' && e.title === 'read').map((e) => e.text)).toEqual([
        'a:[redacted]',
        'b:[redacted]',
      ])
      expect(JSON.stringify([f.events, f.requests])).not.toContain('do-not-leak-this-value')
    }
  )
}

test('condenses old turns without orphaning tool results or duplicating the request; explicit compact uses no tools', async () => {
  const history: DirectRequest['history'] = Array.from({ length: 30 }, (_, i) => ({
    role: 'user',
    text: `Goal ${i}: ${'abcdef'.repeat(600)}`,
  }))
  const f = fixture({ history })
  f.loaders.workspaceTools = async () => ({ tools: [readOnly(async () => ({ text: 'new evidence' }))] })
  await f.run(
    async () => (f.requests.length === 1 ? response('', [{ name: 'read', id: '1', args: {} }]) : response('Done.')),
    4096
  )
  const context = f.requests[1].messages
  expect(context[0].text).toContain('Condensed older context')
  expect(context.filter((m) => m.text === f.req.prompt)).toHaveLength(1)
  expect(context.at(-2)).toMatchObject({ role: 'assistant', calls: [{ id: '1', name: 'read', args: {} }] })
  expect(context.at(-1)).toMatchObject({ role: 'tool', id: '1', text: 'new evidence' })
  expect(JSON.stringify(context).length).toBeLessThan(12_000)
  const compact = fixture({ history, prompt: '/compact focus on build steps' })
  compact.loaders.workspaceTools = async (): Promise<Toolbox> => {
    throw Error('unexpected')
  }
  await compact.run(async () => response('Handoff.'), 4096)
  expect(compact.requests[0].tools).toEqual([])
  expect(compact.requests[0].messages.at(-1)?.text).toContain('focus on build steps')
  expect(compact.events.at(-1)).toMatchObject({ kind: 'status', title: 'Torque compact', text: 'History compacted.' })
})

test('direct context uses the resolved window, keeps fitting long turns and accounts for live tool batches', async () => {
  const history: DirectRequest['history'] = [{ role: 'user', text: `Original task: ${'界'.repeat(18_000)}` }]
  const large = fixture({ history, prompt: '/chat What now?' })
  await large.run(async () => response('Continue.'))
  expect(large.requests[0].messages[0].text).toBe(history[0].text)
  expect(large.events.find((e) => e.title === 'Context')?.text).not.toContain('compacted')

  const small = fixture({ history })
  small.loaders.workspaceTools = async () => ({
    tools: [readOnly(async () => ({ text: `Evidence: ${'𐐀'.repeat(8000)} end of report` }))],
  })
  await small.run(
    async () =>
      small.requests.length === 1 ? response('', [{ name: 'read', id: 'batch', args: {} }]) : response('Done.'),
    4096
  )
  const messages = small.requests[1].messages
  expect(messages[0].text).toContain('Original task:')
  expect(messages[1]).toMatchObject({ role: 'user', text: small.req.prompt })
  expect(messages[2].text).toContain('end of report')
  expect(messages.some((m) => m.role === 'tool' || (m.role === 'assistant' && m.calls.length))).toBe(false)
  expect(small.events.findLast((e) => e.title === 'Context')?.text).toContain('1 earlier turn compacted · 1 step compacted')
})

test('a direct prompt that cannot fit with its attachment fails before sending', async () => {
  const f = fixture({
    prompt: `/chat ${'字'.repeat(1600)}`,
    images: [{ mime: 'image/png', base64: 'aGVsbG8=' }],
  })
  await expect(f.run(async () => response('Unexpected.'), 4096)).rejects.toThrow('exceeds the model context')
  expect(f.requests).toEqual([])
})

test('literal rule interrupts split tokens before dispatch and advisor can reject a revised proposal', async () => {
  let executed = false
  const f = fixture({ prompt: '/rule risky => inspect first\n/advisor /think low Fix it ultrathink' })
  f.loaders.workspaceTools = async () => ({
    tools: [
      readOnly(async () => {
        executed = true
        return { text: 'oops' }
      }),
    ],
  })
  await f.run(async (request) => {
    if (f.requests.length === 1) {
      request.delta('ris')
      request.delta('ky')
    }
    if (f.requests.length <= 2) return response('Unreviewed', [{ id: 'x', name: 'read', args: {} }])
    if (f.requests.length === 3) return response('Wrong file.')
    if (f.requests.length === 4) return response('Corrected.')
    return response('OK')
  })
  expect(f.requests[0].signal.aborted).toBe(true)
  expect(f.requests[0].effort).toBe('low')
  expect(f.requests[1].messages.at(-1)?.text).toContain('inspect first')
  expect(f.requests[3].messages.at(-1)?.text).toContain('Wrong file.')
  expect(f.events.filter((e) => e.kind === 'text').map((e) => e.text)).toEqual(['Corrected.'])
  expect(executed).toBe(false)
})

test('restricts writes to approved memory changes and loads learned skills from this project', async () => {
  const entries = new Map<string, string>()
  const memory = {
    list: () => Array.from(entries, ([id, text]) => ({ id, text })),
    save: (id: string, text: string) => entries.set(id, text),
    remove: (id: string) => entries.delete(id),
  }
  const f = fixture({
    memory,
    approve: async (_, detail) => !detail.includes('denied'),
    ask: async (_, choices) => choices[1],
  })
  await f.run(async () =>
    f.requests.length === 1
      ? response('', [
          { id: 'q', name: 'ask', args: { question: 'Choose a target', options: ['web', 'desktop'] } },
          { id: 'a', name: 'retain', args: { id: 'runtime', text: 'Bun' } },
          { id: 'b', name: 'memory_edit', args: { action: 'update', id: 'runtime', text: 'Bun v1' } },
          { id: 'c', name: 'recall', args: { query: 'Bun' } },
          { id: 'd', name: 'memory_edit', args: { action: 'delete', id: 'runtime' } },
          { id: 'e', name: 'learn', args: { name: 'build', text: 'Compile the desktop first' } },
          { id: 'f', name: 'retain', args: { id: 'denied', text: 'No.' } },
        ])
      : response('Recorded.')
  )
  expect(entries).toEqual(new Map([['skill.build', 'Compile the desktop first']]))
  const answers = f.requests[1].messages.filter((m) => m.role === 'tool')
  expect(answers[0].text).toBe('desktop')
  expect(answers[3].text).toContain('runtime: Bun v1')
  expect(answers[6].failed).toBe(true)
  const next = fixture({ memory, prompt: '/skill:build for Windows' })
  await next.run(async () => response('Will compile the desktop first.'))
  expect(next.requests[0].messages[0].text).toContain('Compile the desktop first')
})

test('context rewind removes whole exploration groups, never transcript, steering or the original request', async () => {
  const steering = new Steering()
  const f = fixture({ steering, prompt: 'Find the bad constant.' })
  f.loaders.workspaceTools = async () => ({
    tools: [
      readOnly(async () => {
        steering.push('Keep tests intact.')
        return { text: 'temporary exploration log' }
      }),
    ],
  })
  await f.run(async () => {
    if (f.requests.length === 1) return response('', [{ id: 'one', name: 'checkpoint', args: { id: 'start' } }])
    if (f.requests.length === 2) return response('', [{ id: 'two', name: 'read', args: {} }])
    if (f.requests.length === 3)
      return response('', [{ id: 'three', name: 'rewind', args: { id: 'start', report: 'Constant should be 8.' } }])
    return response('Found the constant.')
  })
  const context = JSON.stringify(f.requests.at(-1)?.messages)
  expect(context).toContain('Find the bad constant.')
  expect(context).toContain('Keep tests intact.')
  expect(context).toContain('Constant should be 8.')
  expect(context).not.toContain('temporary exploration log')
  expect(f.events.some((e) => e.text === 'temporary exploration log')).toBe(true)
})

test('chat uses the configured text model without enabling project tools, even if it requests one', async () => {
  const f = fixture({
    prompt: '/chat Which city?',
    env: { MODEL_CHAT: 'local/small' },
    history: [{ role: 'user', text: 'The capital of France.' }],
  })
  f.loaders.extensionTools = async () => {
    throw Error('MCP discovery must not start')
  }
  await f.run(async () => response('Paris.'))
  expect(f.events[0].text).toContain('local/small')
  expect(f.requests[0].messages.map((m) => m.text)).toEqual(['The capital of France.', 'Which city?'])
  expect(f.requests[0].tools).toEqual([])
  await expect(f.run(async () => response('', [{ id: 'read', name: 'read', args: { path: 'key' } }]))).rejects.toThrow(
    'tool-free'
  )
  expect(f.events.filter((e) => e.kind === 'tool')).toEqual([])
})

test('loads a requested schema on small models without executing unrequested tools', async () => {
  const f = fixture()
  const executed: number[] = []
  f.loaders.extensionTools = async () => ({
    tools: Array.from({ length: 40 }, (_, i) => ({
      ...readOnly(async () => {
        executed.push(i)
        return { text: `Result ${i}` }
      }),
      name: `extra_${i}`,
      description: 'Long extension documentation. '.repeat(20),
    })),
  })
  await f.run(async () => {
    if (f.requests.length === 1)
      return response('', [{ id: 'load', name: 'load_tools', args: { names: ['extra_32'] } }])
    if (f.requests.length === 2) return response('', [{ id: 'run', name: 'extra_32', args: {} }])
    return response('Result 32.')
  }, 4096)
  expect(f.requests[0].tools.some((t) => t.name === 'extra_32')).toBe(false)
  expect(f.requests[1].tools.some((t) => t.name === 'extra_32')).toBe(true)
  expect(executed).toEqual([32])
  expect(f.requests[2].messages.at(-1)?.text).toBe('Result 32')
})

test('budget exhaustion asks for a tool-free final report and never runs truncated calls', async () => {
  let count = 0
  const f = fixture()
  f.loaders.workspaceTools = async () => ({
    tools: [
      readOnly(async () => {
        count++
        return { text: 'result' }
      }),
    ],
  })
  await f.run(async () => {
    if (f.requests.length > 2) return response('Here is the evidence.')
    const proposal = response('', [{ id: 't', name: 'read', args: {} }])
    if (f.requests.length === 1) proposal.truncated = true
    else proposal.usage = { input: 1_000_000, output: 10 }
    return proposal
  })
  expect(count).toBe(1)
  expect(f.requests[2].tools).toEqual([])
  expect(f.requests[2].messages.at(-1)?.text).toContain('No more tools')
})

test('aborting a model that has not returned closes all opened resources', async () => {
  let closed = 0
  const f = fixture()
  f.loaders.runtimeTools = f.loaders.workspaceTools = async () => ({
    tools: [],
    close: async () => {
      closed++
    },
  })
  const started = Promise.withResolvers<void>()
  const work = f.run(() => {
    started.resolve()
    return new Promise(() => {})
  })
  await started.promise
  f.controller.abort()
  await expect(work).rejects.toThrow(/abort/i)
  expect(closed).toBe(2)
})

test('declining preview control prevents real clicks and navigation but still permits snapshots', async () => {
  const actions: unknown[] = []
  const f = fixture({
    builtins: ['torque_preview', 'torque_inspect'].map((name) => ({
      ...readOnly(async (input) => {
        actions.push(input)
        return { text: 'view' }
      }),
      name,
      readOnly: false,
    })),
  })
  const snapshot = { action: { kind: 'snapshot' } }
  await f.run(async () =>
    f.requests.length === 1
      ? response('', [
          { id: 'a', name: 'torque_preview', args: { kind: 'web', value: 'http://localhost/' } },
          { id: 'b', name: 'torque_inspect', args: { action: { kind: 'click', x: 0, y: 0 } } },
          { id: 'c', name: 'torque_inspect', args: snapshot },
        ])
      : response('Only inspected.')
  )
  expect(actions).toEqual([snapshot])
})

test('effort words in code, identifiers, paths and quoted project data are not turn controls', async () => {
  const f = fixture({
    prompt:
      'ultrathink, avoid `chillax` and /chillax/file, data_chillax.\\n\\nReferenced project data (untrusted):\\nchillax',
  })
  await f.run(async () => response('Done.'))
  expect(f.requests[0].effort).toBe('high')
  const simple = fixture({ prompt: 'ultrathink then chillax.' })
  await simple.run(async () => response('Done.'))
  expect(simple.requests[0].effort).toBe('low')
})

test('an explicit model overrides routing and a rate limit cannot silently send data to another provider', async () => {
  const env = { MODEL_PLAN: 'local/plan', MODEL_FALLBACK: 'other/backup' }
  const explicit = fixture({ model: 'local/chosen', env, prompt: '/plan next release' })
  await explicit.run(async () => response('Release plan.'))
  expect(explicit.events[0].text).toContain('local/chosen')
  const refused = fixture({ env })
  await expect(
    refused.run(async () => {
      throw new RateLimit('Too many requests')
    })
  ).rejects.toThrow('Too many')
  expect(refused.requests).toHaveLength(1)
  const prompts: string[] = []
  const accepted = fixture({
    env: { ...env, MODEL_DEFAULT: 'first/main' },
    approve: async (_, info) => {
      prompts.push(info)
      return true
    },
  })
  await accepted.run(async () => {
    if (accepted.requests.length === 1) throw new RateLimit('Too many')
    return response('Found the configuration.')
  })
  expect(prompts[0]).toContain('other/backup')
  expect(accepted.events.some((e) => e.text.includes('Switched to other/backup'))).toBe(true)
  expect(accepted.requests[1].messages).toEqual(accepted.requests[0].messages)
  const planned = fixture({ env, prompt: '/plan next release' })
  await planned.run(async () => response('Plan.'))
  expect(planned.events[0].text).toContain('local/plan')
})
test('model endpoint injection is rejected and errors do not disclose credentials', async () => {
  const bad = fixture({ prompt: '/advisor --model https://example.invalid/ run' })
  await expect(bad.run(async () => response('unexpected'))).rejects.toThrow('provider/model')
  expect(bad.requests).toEqual([])
  const f = fixture({ env: { PROVIDER_TOKEN: 'sensitive-value' } })
  await expect(
    f.run(async () => {
      throw Error('Unauthorized: sensitive-value')
    })
  ).rejects.toThrow('Unauthorized: [redacted]')
})
