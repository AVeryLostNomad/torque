import { expect, test } from 'bun:test'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DirectRequest } from './contracts.ts'
import { debuggerTool, debugInput } from './runtime/debug.ts'
import { delve } from './runtime/delve.ts'
import { Host } from './runtime/host.ts'
import { lsp } from './runtime/lsp.ts'
import { reviewEdit } from './runtime/rename.ts'

async function project(approve: DirectRequest['approve'], run: (host: Host, abort: AbortController) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'torque-intelligence-')))
  const abort = new AbortController()
  const host = new Host({
    provider: 'omp', model: '', images: [], system: '', prompt: '', cwd: root,
    approve, signal: abort.signal, emit() {}, env: { OPENAI_API_KEY: 'secret_identifier' },
  }, root)
  try {
    await run(host, abort)
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
}

const edit = (start: number, end: number, newText: string) => ({
  range: { start: { line: 0, character: start }, end: { line: 0, character: end } }, newText,
})

test('post-write feedback never starts a server and honors cancellation', async () => {
  const prompts: string[] = []
  await project(async (title) => { prompts.push(title); return false }, async (host, abort) => {
    const language = lsp(host)
    for (const file of ['a.ts', 'a.cpp', 'a.go', 'a.py', 'a.rs', '.env', '../outside.c']) {
      if (!file.startsWith('..')) await writeFile(join(host.root, file), 'broken')
      expect(await language.diagnosticsIfActive(file)).toBeUndefined()
    }
    expect(prompts).toEqual([])
    abort.abort()
    await expect(language.diagnosticsIfActive('a.ts')).rejects.toThrow(/abort/i)
  })
})

test('workspace edits preview UTF-16 ranges and recheck every target before writing', async () => {
  let second = ''
  await project(async (_, detail) => {
    expect(detail).toContain('+const letter = "x";')
    await writeFile(second, 'concurrent')
    return true
  }, async (host) => {
    const first = join(host.root, 'first.ts')
    second = join(host.root, 'second.ts')
    const original = 'const letter = "\u{1d11e}";\r\n'
    await writeFile(first, original)
    await writeFile(second, 'y')
    const changes = {
      [pathToFileURL(first).href]: [edit(16, 18, 'x')],
      [pathToFileURL(second).href]: [edit(0, 1, 'z')],
    }
    const run = (apply: boolean) => reviewEdit(host, new Map(), { changes }, apply, 'code action')
    expect(await run(false)).toContain('--- a/first.ts')
    expect(await readFile(second, 'utf8')).toBe('y')
    await expect(run(true)).rejects.toThrow('target changed')
    expect(await readFile(first, 'utf8')).toBe(original)
    expect(await readFile(second, 'utf8')).toBe('concurrent')
  })
})

test('untrusted edits cannot change protected paths, split surrogate pairs or smuggle file operations', async () => {
  const prompts: string[] = []
  await project(async (title) => { prompts.push(title); return false }, async (host) => {
    const path = join(host.root, 'file.ts')
    await writeFile(path, '\u{1d11e}abc')
    const uri = pathToFileURL(path).href
    const run = (changes: unknown) => reviewEdit(host, new Map(), changes, true, 'code action')
    await expect(run({ changes: { [pathToFileURL(join(host.root, '..', 'x')).href]: [] } })).rejects.toThrow('project')
    await expect(run({ changes: { [pathToFileURL(join(host.root, '.env')).href]: [] } })).rejects.toThrow()
    await expect(run({ changes: { [uri]: [edit(1, 2, '')] } })).rejects.toThrow('UTF-16')
    await expect(run({ changes: { [uri]: [edit(2, 4, ''), edit(3, 5, '')] } })).rejects.toThrow('Overlapping')
    await expect(run({ documentChanges: [{ kind: 'delete', uri }] })).rejects.toThrow()
    await expect(run({ documentChanges: [{ textDocument: { uri, version: 3 }, edits: [edit(0, 2, '')] }] }))
      .rejects.toThrow('Stale')
    await expect(run({ changes: { [uri]: [edit(0, 2, 'secret_identifier')] } })).rejects.toThrow('sensitive')
    expect(prompts).toEqual([])
    expect(await readFile(path, 'utf8')).toBe('\u{1d11e}abc')
  })
})

const clangd = Bun.which('clangd')
test.skipIf(!clangd)('active clangd diagnostics refresh across C/C++ files without a second launch', async () => {
  const prompts: string[] = []
  await project(async (title) => { prompts.push(title); return true }, async (host) => {
    const language = lsp(host)
    await writeFile(join(host.root, 'main.c'), 'int main(void) {return 0;}\n')
    await language({ action: 'diagnostics', file: 'main.c' })
    await writeFile(join(host.root, 'types.cpp'), 'int value = secret_identifier;\n')
    const feedback = await language.diagnosticsIfActive('types.cpp')
    expect(feedback).toContain('error')
    expect(feedback).not.toContain('secret_identifier')
    await writeFile(join(host.root, 'types.cpp'), 'int value = 0;\n')
    expect(await language.diagnosticsIfActive('types.cpp')).toBeUndefined()
    expect(await language.diagnosticsIfActive('../outside.c')).toBeUndefined()
    expect(prompts).toHaveLength(1)
  })
}, 15000)

test.skipIf(!clangd)('type definitions and signature help navigate the source at one-based positions', async () => {
  await project(async () => true, async (host) => {
    const file = 'calc.cpp'
    const use = 'int test(Item item) { return add(item.x, 2); }'
    await writeFile(join(host.root, file), `struct Item { int x; };\nint add(int x, int y) { return x+y; }\n${use}\n`)
    const language = lsp(host)
    const types = await language({ action: 'typeDefinition', file, line: 3, column: use.indexOf('item.x') + 1 })
    expect(types[0].range.start.line).toBe(0)
    const help = await language({ action: 'signatureHelp', file, line: 3, column: use.indexOf('2') + 1 })
    expect(help.signatures[0].label).toContain('add')
    expect(help.activeParameter).toBe(1)
    const symbols = await language({ action: 'workspaceSymbols', file, query: 'Item' })
    expect(symbols.some((symbol: { name: string }) => symbol.name === 'Item')).toBe(true)
  })
}, 15000)

test.skipIf(!clangd)('format previews, rejected writes and approved code action fixes use real clangd edits', async () => {
  let approveEdits = false
  await project(async (title) => !title.startsWith('Apply') || approveEdits, async (host) => {
    const language = lsp(host)
    const file = 'main.c'
    const path = join(host.root, file)
    const original = 'int main(void){return 0;}\n'
    await writeFile(path, original)
    expect(await language({ action: 'format', file })).toContain('--- a/main.c')
    await expect(language({ action: 'format', file, apply: true })).rejects.toThrow('Approval denied')
    expect(await readFile(path, 'utf8')).toBe(original)
    approveEdits = true
    await language({ action: 'format', file, apply: true })
    expect(await readFile(path, 'utf8')).toContain('main(void) {')
    const broken = 'int main(void) {\n  return 0\n}\n'
    await writeFile(path, broken)
    const selection = { action: 'codeActions', file, line: 2, column: 1, endLine: 3, endColumn: 2 } as const
    const actions = await language(selection)
    const fix = actions.find((action: { kind: string }) => action.kind === 'quickfix')
    expect(fix).toBeDefined()
    expect(await language({ ...selection, index: fix.index })).toContain('+  return 0;')
    expect(await readFile(path, 'utf8')).toBe(broken)
    await language({ ...selection, index: fix.index, apply: true })
    expect(await readFile(path, 'utf8')).toBe(broken.replace('0', '0;'))
  })
}, 15000)

test('invalid breakpoint paths and shell configuration cannot reach a debugger launch prompt', async () => {
  const prompts: string[] = []
  await project(async (title) => { prompts.push(title); return true }, async (host) => {
    const program = 'main.go'
    await writeFile(join(host.root, program), 'package main\nfunc main() {}\n')
    const debug = debuggerTool(host)
    const launch = { action: 'launch', program } as const
    await expect(debug.run({ ...launch, breakpoints: [{ file: '../outside.go', lines: [2] }] })).rejects.toThrow('project')
    expect(debugInput.safeParse({ ...launch, adapter: 'dlv', buildFlags: '-exec=other' }).success).toBe(false)
    expect(prompts).toEqual([])
  })
})

test.skipIf(!Bun.which('node'))('Delve transport rejects a non-loopback endpoint before connecting', async () => {
  await project(async () => true, async (host) => {
    const child = await host.start('Print invalid endpoint', [host.require('node'), '-e',
      'console.log("DAP server listening at: 0.0.0.0:3333"); process.stdin.resume()'])
    await expect(delve(child, host.req.signal)).rejects.toThrow('loopback')
  })
})

test.skipIf(!Bun.which('dlv') || !Bun.which('go'))('installed Delve stops on requested source lines and steps', async () => {
  await project(async () => true, async (host) => {
    const program = 'main.go'
    await writeFile(join(host.root, program), 'package main\nfunc main() {\n n := 41\n n++\n println(n)\n}\n')
    const debug = debuggerTool(host)
    try {
      const launched = await debug.run({ action: 'launch', program, breakpoints: [{ file: program, lines: [4] }] })
      expect(launched.state).toBe('stopped')
      expect((await debug.run({ action: 'frames' })).stackFrames[0].line).toBe(4)
      await debug.run({ action: 'next' })
      expect((await debug.run({ action: 'evaluate', expression: 'n' })).result).toBe('42')
      expect((await debug.run({ action: 'continue' })).state).toBe('terminated')
    } finally {
      await debug.close()
    }
  })
}, 40000)
