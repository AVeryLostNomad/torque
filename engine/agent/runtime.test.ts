import { test, expect } from 'bun:test'
import { once } from 'node:events'
import { watch } from 'node:fs'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DirectRequest, Toolbox } from './contracts.ts'
import { runtimeTools } from './runtime.ts'

async function runtime(
  approve: DirectRequest['approve'],
  run: (ctx: {
    cwd: string
    call: (name: string, input: unknown) => Promise<string>
    abort: AbortController
    box: Toolbox
  }) => Promise<void>
) {
  const cwd = await mkdtemp(join(tmpdir(), 'torque-runtime-'))
  const abort = new AbortController()
  const box = await runtimeTools({
    provider: 'omp',
    model: '',
    images: [],
    system: '',
    prompt: '',
    cwd,
    approve,
    signal: abort.signal,
    emit() {},
    env: { OPENAI_API_KEY: 'not-an-api-key' },
    mcp: { command: '', args: [], env: {} },
  })
  const call = async (name: string, input: unknown) =>
    (await box.tools.find((tool) => tool.name === name)!.run(input)).text
  try {
    await run({ cwd, call, abort, box })
  } finally {
    await box.close?.()
    await rm(cwd, { recursive: true, force: true })
  }
}

test('rejection prevents execution; traversal and symlink inputs cannot reach a launch prompt', async () => {
  const approvals: string[] = []
  await runtime(
    async (title) => {
      approvals.push(title)
      return false
    },
    async ({ cwd, call }) => {
      await expect(call('eval', { language: 'js', code: '1 + 1' })).rejects.toThrow('Approval denied')
      await expect(call('debug', { action: 'launch', program: '../outside.py' })).rejects.toThrow('project')
      await expect(call('lsp', { action: 'symbols', file: '.env.local' })).rejects.toThrow('project')
      if (process.platform !== 'win32') {
        await writeFile(join(cwd, 'real.c'), '')
        await symlink('real.c', join(cwd, 'link.c'))
        await expect(call('lsp', { action: 'symbols', file: 'link.c' })).rejects.toThrow('regular')
      }
      expect(approvals).toEqual(['Execute JavaScript on this device'])
    }
  )
})

for (const [language, installed, first, second] of [
  [
    'py',
    Bun.which('python3') || Bun.which('python'),
    'import os\nvalue = 39\nprint(os.getenv("OPENAI_API_KEY", "clean"))',
    'value + 3',
  ],
  [
    'js',
    Bun.which('node'),
    'const value = 39; console.log(process.env.OPENAI_API_KEY ?? "clean")',
    'await Promise.resolve(value + 3)',
  ],
] as const) {
  test.skipIf(!installed)(`${language} preserves state across approved cells, including a rejected edit`, async () => {
    await runtime(
      async (_, detail) => !detail.includes('value = 0'),
      async ({ call }) => {
        const cell = (code: string) => call('eval', { language, code })
        expect((await cell(first)).trim()).toBe('clean')
        await expect(cell('value = 0')).rejects.toThrow('Approval denied')
        expect((await cell(second)).trim()).toBe('42')
        expect(await cell('"not-an-api-key"')).toContain('[redacted]')
      }
    )
  })
}

test.skipIf(!Bun.which('node'))('abort interrupts an active cell and closes the kernel', async () => {
  await runtime(
    async () => true,
    async ({ call, abort, cwd, box }) => {
      const pid = Number(await call('eval', { language: 'js', code: 'process.pid' }))
      const watcher = watch(cwd)
      try {
        const running = once(watcher, 'change')
        const result = call('eval', {
          language: 'js',
          code: `require('node:fs').writeFileSync('started', ''); new Promise(() => {})`,
        })
        await Promise.race([running, result])
        abort.abort()
        await expect(result).rejects.toThrow(/abort/i)
        await box.close?.()
        expect(() => process.kill(pid, 0)).toThrow()
      } finally {
        watcher.close()
      }
    }
  )
})

const code = 'int main(void) {\n  int value = 41;\n  value++;\n  return value;\n}\n'

test.skipIf(!Bun.which('clangd'))(
  'clangd diagnostics, navigation and approved rename reject stale edits',
  async () => {
    let change: (() => Promise<void>) | undefined
    await runtime(
      async (title) => {
        if (title.startsWith('Apply rename')) await change?.()
        return true
      },
      async ({ cwd, call }) => {
        const file = 'with space.c'
        const path = join(cwd, file)
        const lsp = (action: string, apply = false) =>
          call('lsp', { action, file, line: 3, column: 4, newName: 'total', apply })
        await writeFile(path, code)
        expect(await lsp('symbols')).toContain('main')
        expect(await lsp('hover')).toContain('value')
        expect(JSON.parse(await lsp('definition'))[0].range.start.line).toBe(1)
        expect(JSON.parse(await lsp('references'))).toHaveLength(3)
        expect(await lsp('rename')).toContain('total')
        expect(await readFile(path, 'utf8')).toBe(code)
        change = () => writeFile(path, code + '// changed\n')
        await expect(lsp('rename', true)).rejects.toThrow('target changed')
        expect(await readFile(path, 'utf8')).toBe(code + '// changed\n')
        change = undefined
        await lsp('rename', true)
        expect(await readFile(path, 'utf8')).toBe(code.replaceAll('value', 'total') + '// changed\n')
        await writeFile(path, 'int main(void) { return missing; }\n')
        expect(await lsp('diagnostics')).toContain('missing')
      }
    )
  },
  20000
)

const clang = Bun.which('clang')
const lldb =
  Bun.which('lldb-dap') ||
  Bun.which('lldb-vscode') ||
  (process.platform === 'darwin' &&
    Bun.which('xcrun') &&
    Bun.spawnSync(['xcrun', '--find', 'lldb-dap'], {
      env: { PATH: '/usr/bin:/bin' },
      stdout: 'ignore',
      stderr: 'ignore',
    }).success)

test.skipIf(!clang || !lldb)(
  'LLDB stops at a breakpoint and inspects and steps a real frame',
  async () => {
    await runtime(
      async () => true,
      async ({ cwd, call }) => {
        const file = 'source.c'
        const program = process.platform === 'win32' ? 'demo.exe' : 'demo'
        await writeFile(join(cwd, file), code)
        const compile = Bun.spawnSync([clang!, '-g', '-O0', file, '-o', program], {
          cwd,
          env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
        })
        expect(compile.exitCode).toBe(0)
        const debug = async (action: string, options = {}) => JSON.parse(await call('debug', { action, ...options }))
        const launched = await debug('launch', { file, lines: [3], program })
        expect(launched.state).toBe('stopped')
        expect((await debug('frames')).stackFrames[0].line).toBe(3)
        expect((await debug('variables')).variables.find((v: { name: string }) => v.name === 'value').value).toBe('41')
        await debug('next')
        expect((await debug('evaluate', { expression: 'value' })).result).toContain('42')
        expect((await debug('continue')).state).toBe('terminated')
        await call('debug', { action: 'stop' })
      }
    )
  },
  20000
)
