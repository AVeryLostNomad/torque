import { expect, test } from 'bun:test'
import type { PreviewTarget } from '../types.ts'
import { computerTools } from './computer.ts'
import { computerBox, type Command, type Desktop, type Tree } from './computer/controls.ts'
import type { DirectRequest } from './contracts.ts'

const window = '352:1042'
const entry: PreviewTarget = { kind: 'window', value: window, label: 'Demo · Scratchpad' }

function request(signal: AbortSignal, approve: DirectRequest['approve']): DirectRequest {
  return {
    signal, approve, provider: 'omp', cwd: '', model: '', prompt: '', images: [], system: '', emit() {},
    env: { PROVIDER_KEY: 'provider-value' }, mcp: { command: '', args: [], env: { MCP_TOKEN: 'mcp-value' } },
  }
}

function fixture() {
  const abort = new AbortController()
  const prompts: string[] = []
  const reads: string[] = []
  const commands: Command[] = []
  const tree: Tree = {
    process: 'Demo:1304031200', truncated: false,
    nodes: [
      { parent: -1, role: 'Window', name: 'Scratchpad', identity: 'root', actions: ['focus'] },
      { parent: 0, role: 'Edit', name: 'Subject', identity: 'edit', actions: ['replace', 'focus', 'key:End'] },
      { parent: 0, role: 'Button', name: 'Save', identity: 'btn', actions: ['press'] },
      { parent: 0, role: 'List', name: 'History', identity: 'list', actions: ['scroll:up', 'key:PageDown'] },
    ],
  }
  const frame = { windows: [{ ...entry }], tree, consent: async () => true, duringCapture: undefined as (() => void) | undefined }
  const desktop: Desktop = {
    async list() { reads.push('list'); return structuredClone(frame.windows) },
    async inspect(id, _signal, select) {
      reads.push('inspect ' + id)
      const command = select(structuredClone(frame.tree))
      if (command) commands.push(command)
    },
    async capture(target) {
      reads.push('capture ' + target.value)
      frame.duringCapture?.()
      return { mime: 'image/jpeg', base64: '/9j/2Q==' }
    },
  }
  const box = computerBox(request(abort.signal, async (title, detail) => {
    prompts.push(`${title}\n${detail}`)
    return frame.consent()
  }), desktop)
  const call = (name: string, args: object) => box.tools.find((t) => t.name === 'computer_use_' + name)!.run(args)
  async function inspect() {
    await call('list_apps', {})
    const result = await call('get_app_state', { window })
    return JSON.parse(result.text).nodes.map((n: { element: number }) => n.element) as number[]
  }
  return { abort, frame, reads, prompts, commands, call, inspect }
}

test('even listing through the production toolbox needs fresh, explicit approval', async () => {
  const prompts: string[] = []
  const box = await computerTools(request(new AbortController().signal, async (_, detail) => {
    prompts.push(detail)
    return false
  }))
  const list = box.tools.find((t) => t.name === 'computer_use_list_apps')!
  await expect(list.run({})).rejects.toThrow('declined')
  await expect(list.run({})).rejects.toThrow('declined')
  expect(prompts).toHaveLength(2)
  expect(prompts[0]).toContain('titles')
  expect(prompts[0]).toContain('model and chat history')
})

test('window discovery withholds known secrets and privileged surfaces; callers cannot guess another window', async () => {
  const f = fixture()
  for (const label of ['unrelated provider-value', 'Title mcp-value', 'Keychain Access', 'System Settings', 'Windows PowerShell', 'window\u202efoo']) {
    f.frame.windows.push({ kind: 'window', value: `2:${f.frame.windows.length}`, label })
  }
  expect(JSON.parse((await f.call('list_apps', {})).text)).toEqual([{ window, label: entry.label }])
  await expect(f.call('get_app_state', { window: '2:1' })).rejects.toThrow('visible window')
  await expect(f.call('get_app_state', { window: '352:1042; calc' })).rejects.toThrow()
  expect(f.reads).toEqual(['list'])
})

test('screenshot is opt-in, separately disclosed and withheld for a partial or sensitive tree', async () => {
  const f = fixture()
  await f.call('list_apps', {})
  f.frame.consent = async () => false
  await expect(f.call('get_app_state', { window, screenshot: true })).rejects.toThrow('declined')
  expect(f.prompts.at(-1)).toContain('Pixels cannot be redacted')
  expect(f.reads).toEqual(['list'])
  f.frame.consent = async () => true
  expect((await f.call('get_app_state', { window })).image).toBeUndefined()
  f.frame.tree.truncated = true
  await expect(f.call('get_app_state', { window, screenshot: true })).rejects.toThrow('partial tree')
  f.frame.tree.truncated = false
  f.frame.tree.nodes[1].name = 'Password'
  await expect(f.call('get_app_state', { window, screenshot: true })).rejects.toThrow('Sensitive')
  expect(f.reads.some((r) => r.startsWith('capture'))).toBeFalse()
  f.frame.tree.nodes[1].name = 'Subject'
  expect((await f.call('get_app_state', { window, screenshot: true })).image?.mime).toBe('image/jpeg')
  expect(f.reads.slice(-3)).toEqual([`capture ${window}`, 'list', `inspect ${window}`])
})

test('a secure prompt appearing during capture prevents disclosure even if the title did not change', async () => {
  const f = fixture()
  await f.call('list_apps', {})
  f.frame.duringCapture = () => { f.frame.tree.nodes[1].name = 'Passcode' }
  await expect(f.call('get_app_state', { window, screenshot: true })).rejects.toThrow('Sensitive')
  expect(f.reads).toContain(`capture ${window}`)
  await expect(f.call('focus', { window })).rejects.toThrow('Inspect')
})

test('a provider advertising a press or edit pattern cannot authorize privileged targets', async () => {
  const f = fixture()
  f.frame.tree.nodes[2].name = 'Allow'
  f.frame.tree.nodes[1].identity = 'Command'
  const [, field, button] = await f.inspect()
  await expect(f.call('click', { window, element: button })).rejects.toThrow('privileged')
  await expect(f.call('type_text', { window, element: field, text: 'abc' })).rejects.toThrow('privileged')
  expect(f.commands).toEqual([])
  f.frame.tree.process = 'SecurityAgent:456'
  await expect(f.call('get_app_state', { window })).rejects.toThrow('privileged')
})

test('no shortcuts, non-printing text, secrets, raw coordinates, or arbitrary accessibility actions', async () => {
  const f = fixture()
  const [, field, button] = await f.inspect()
  for (const key of ['Enter', 'Win+R', 'Ctrl+V', 'Meta+Space', 'Tab', 'End\n']) {
    await expect(f.call('press_key', { window, element: field, key })).rejects.toThrow()
  }
  for (const text of ['input\rsubmit', '\x1b', 'hidden\u202e', 'mcp-value', 'provider-value', 'sk-ABCDEFGHIJKLMN']) {
    await expect(f.call('type_text', { window, element: field, text })).rejects.toThrow('non-secret')
  }
  await expect(f.call('click', { window, element: button, x: 0, y: 0 })).rejects.toThrow()
  await expect(f.call('click', { window, element: field })).rejects.toThrow('support')
  await expect(f.call('type_text', { window, element: button, text: 'Hello' })).rejects.toThrow('support')
  expect(f.prompts).toHaveLength(2)
  expect(f.commands).toEqual([])
})

test('approved plain text is exact JSON data for the selected field; element references expire', async () => {
  const f = fixture()
  const [, field] = await f.inspect()
  const text = 'quote "$(not a command)" / 世界'
  f.frame.consent = async () => false
  await expect(f.call('type_text', { window, element: field, text })).rejects.toThrow('declined')
  expect(f.commands).toEqual([])
  expect(f.prompts.at(-1)).toContain(JSON.stringify(text))
  expect(f.prompts.at(-1)).toContain('Subject')
  f.frame.consent = async () => true
  await f.call('type_text', { window, element: field, text })
  expect(f.commands).toEqual([{ index: 1, action: 'replace', text }])
  await expect(f.call('focus', { window })).rejects.toThrow('Inspect')
  await f.call('get_app_state', { window })
  await expect(f.call('press_key', { window, element: field, key: 'End' })).rejects.toThrow('support')
})

test('revalidates PID, handle, label, process instance and control identity after approval', async () => {
  for (const change of ['pid', 'handle', 'title', 'process', 'renamed', 'replaced', 'duplicate', 'reparented', 'secure']) {
    const f = fixture()
    const [, , button] = await f.inspect()
    f.frame.consent = async () => {
      const { windows, tree } = f.frame
      switch (change) {
        case 'pid': windows[0].value = '901:1042'; break
        case 'handle': windows[0].value = '352:456'; break
        case 'title': windows[0].label = 'Other'; break
        case 'process': tree.process = 'Demo:Other'; break
        case 'renamed': tree.nodes[2].name = 'Delete'; break
        case 'replaced': tree.nodes[2].identity = 'another'; break
        case 'duplicate': tree.nodes.push({ ...tree.nodes[2] }); break
        case 'reparented': tree.nodes[2].parent = 1; break
        case 'secure': tree.nodes[1].name = 'API key'; break
      }
      return true
    }
    await expect(f.call('click', { window, element: button })).rejects.toThrow(/changed|ambiguous/)
    expect(f.commands).toEqual([])
  }
})

test('cancelling during consent discards a delayed answer, without re-reading the desktop', async () => {
  const f = fixture()
  const [, , button] = await f.inspect()
  const decision = Promise.withResolvers<boolean>()
  f.frame.consent = () => decision.promise
  const reads = f.reads.slice()
  const running = f.call('click', { window, element: button })
  await expect(f.call('focus', { window })).rejects.toThrow('one local computer tool')
  f.abort.abort(Error('cancelled'))
  await expect(running).rejects.toThrow('cancelled')
  decision.resolve(true)
  expect(f.reads).toEqual(reads)
  expect(f.commands).toEqual([])
})

test('each supported action requires its own inspection and approval, never global input', async () => {
  const f = fixture()
  await f.call('list_apps', {})
  for (const [tool, args] of [
    ['focus', {}], ['focus', { element: 1 }], ['click', { element: 2 }],
    ['scroll', { element: 3, direction: 'up' }], ['press_key', { element: 3, key: 'PageDown' }],
    ['press_key', { element: 1, key: 'End' }],
  ] as const) {
    const state = await f.call('get_app_state', { window })
    const nodes = JSON.parse(state.text).nodes
    const element = 'element' in args ? nodes[args.element].element : undefined
    await f.call(tool, { window, ...args, element })
  }
  expect(f.commands.map((c) => [c.index, c.action])).toEqual([
    [0, 'focus'], [1, 'focus'], [2, 'press'], [3, 'scroll:up'], [3, 'key:PageDown'], [1, 'key:End'],
  ])
  expect(f.prompts.filter((p) => p.startsWith('Local computer:'))).toHaveLength(6)
})
