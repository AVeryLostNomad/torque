import { dirname, relative } from 'node:path'
import { z } from 'zod'
import { delve } from './delve.ts'
import type { Host } from './host.ts'
import { Wire } from './wire.ts'

const lines = z.array(z.int().positive()).max(256)

export const debugInput = z.strictObject({
  action: z.enum([
    'launch',
    'breakpoints',
    'status',
    'threads',
    'frames',
    'variables',
    'evaluate',
    'continue',
    'next',
    'step',
    'stepOut',
    'pause',
    'stop',
  ]),
  program: z.string().min(1).optional(),
  adapter: z.enum(['lldb', 'debugpy', 'dlv']).optional(),
  goMode: z.enum(['debug', 'package', 'test', 'exec']).optional()
    .describe('dlv: debug a .go file, its package or package tests, or exec an existing binary. Defaults to debug for .go, exec otherwise.'),
  args: z.array(z.string().max(4096)).max(128).optional(),
  stopOnEntry: z.boolean().optional(),
  file: z.string().min(1).optional(),
  lines: lines.optional().describe('Replace breakpoints for file; [] clears them.'),
  breakpoints: z.array(z.strictObject({ file: z.string().min(1), lines })).min(1).max(32).optional()
    .describe('Launch: set lines in multiple project files instead of file/lines.'),
  granularity: z.enum(['statement', 'line', 'instruction']).optional().describe('Optional step, next or stepOut granularity.'),
  threadId: z.int().optional(),
  frameId: z.int().optional(),
  variablesReference: z.int().positive().optional().describe('Expand a variablesReference from an earlier result.'),
  expression: z.string().min(1).max(16000).optional(),
})
type Input = z.infer<typeof debugInput>

class Session {
  private initialized = false
  private granularity = false
  private stopped?: Record<string, any>
  private output = ''
  private code?: number
  terminated = false

  constructor(readonly wire: Wire) {
    wire.onEvent = (event, body) => {
      switch (event) {
        case 'initialized':
          this.initialized = true
          break
        case 'stopped':
          this.stopped = body
          break
        case 'continued':
          this.stopped = undefined
          break
        case 'output':
          this.output = (this.output + body.output).slice(-16000)
          break
        case 'exited':
          this.code = body.exitCode
          this.terminated = true
          break
        case 'terminated':
          this.terminated = true
          break
      }
    }
  }

  async launch(host: Host, adapterID: string, config: object, program: string, groups: NonNullable<Input['breakpoints']>) {
    const capabilities = await this.wire.request('initialize', {
      clientID: 'torque',
      adapterID,
      pathFormat: 'path',
      linesStartAt1: true,
      columnsStartAt1: true,
      supportsRunInTerminalRequest: false,
      supportsVariablePaging: true,
    })
    this.granularity = !!capabilities?.supportsSteppingGranularity
    await host.file(program)
    for (const { file } of groups) await host.file(file)
    host.check()
    // debugpy holds the launch response until configurationDone. LLDB may reply earlier.
    const launched = this.wire.request('launch', config, 30000)
    const failed = Promise.withResolvers<never>()
    void launched.catch(failed.reject)
    const initialized = await Promise.race([this.wire.until(() => this.initialized, 30000), failed.promise])
    if (!initialized) throw Error('Debug adapter did not initialize.')
    const results = []
    for (const { file, lines } of groups) {
      host.check()
      results.push({ file: relative(host.root, file), ...await this.breakpoints(await host.file(file), lines) })
    }
    host.check()
    await this.wire.request('configurationDone', {})
    await launched
    return { breakpoints: results.length > 1 ? results : results[0], ...(await this.status(true)) }
  }

  async status(wait = false) {
    if (wait) await this.wire.until(() => this.terminated || !!this.stopped, 2000)
    const output = this.output
    this.output = ''
    if (this.wire.child.closed && !this.terminated) throw Error(`Debug adapter exited unexpectedly. ${output}`)
    return {
      state: this.terminated ? 'terminated' : this.stopped ? 'stopped' : 'running',
      stopped: this.terminated ? undefined : this.stopped,
      exitCode: this.code,
      output,
    }
  }

  breakpoints(path: string, lines: number[]) {
    return this.wire.request('setBreakpoints', { source: { path }, breakpoints: lines.map((line) => ({ line })) })
  }

  async act(host: Host, input: Input) {
    const { action, expression, variablesReference } = input
    if (action === 'status') return this.status()
    if (this.terminated) throw Error('Program terminated; launch a new session.')
    if (action === 'breakpoints') {
      if (!input.file || !input.lines) throw Error('Provide file and lines.')
      const path = await host.file(input.file)
      await host.approve('Replace breakpoints', JSON.stringify({ path, lines: input.lines }))
      return this.breakpoints(await host.file(path), input.lines)
    }
    if (action === 'threads') return this.wire.request('threads', {})
    if (!this.stopped && action !== 'pause') throw Error('Program is running. Pause first or check status.')
    if (action === 'variables' && variablesReference)
      return this.wire.request('variables', { variablesReference, start: 0, count: 100 })
    const threadId = input.threadId ?? this.stopped?.threadId ?? (await this.wire.request('threads', {})).threads[0]?.id
    if (threadId == null) throw Error('No debug thread available.')
    if (action === 'frames') return this.wire.request('stackTrace', { threadId, startFrame: 0, levels: 50 })
    if (action === 'variables' || action === 'evaluate') {
      const frameId =
        input.frameId ?? (await this.wire.request('stackTrace', { threadId, levels: 1 })).stackFrames[0]?.id
      if (frameId == null) throw Error('No stack frame available.')
      if (action === 'evaluate') {
        if (!expression) throw Error('Provide expression to evaluate.')
        await host.approve('Evaluate debugger expression', `Frame ${frameId}: ${expression}`)
        return this.wire.request('evaluate', { frameId, expression, context: 'watch' })
      }
      const { scopes } = await this.wire.request('scopes', { frameId })
      const locals = scopes.find((scope: { name: string }) => /local/i.test(scope.name)) ?? scopes[0]
      const values = locals?.variablesReference
        ? await this.wire.request('variables', { variablesReference: locals.variablesReference, start: 0, count: 100 })
        : undefined
      return { frameId, scopes, ...values }
    }
    const { granularity } = input
    if (granularity && !this.granularity) throw Error('Adapter does not support stepping granularity.')
    await host.approve(`Debugger: ${action}`, `Thread ${threadId}${granularity ? `, ${granularity}` : ''}`)
    const previous = this.stopped
    this.stopped = undefined
    try {
      await this.wire.request(action === 'step' ? 'stepIn' : action, { threadId, granularity })
    } catch (error) {
      this.stopped ??= previous
      throw error
    }
    return this.status(true)
  }

  async stop() {
    try {
      if (!this.wire.child.closed) await this.wire.request('disconnect', { terminateDebuggee: true }, 1500)
    } finally {
      await this.wire.child.close()
    }
  }
}

export function debuggerTool(host: Host) {
  let session: Session | undefined
  return {
    async close() {
      const active = session
      session = undefined
      await active?.stop()
    },
    async run(input: Input) {
      host.check()
      if (input.granularity && !['next', 'step', 'stepOut'].includes(input.action))
        throw Error('Granularity only applies to step, next and stepOut.')
      if (input.breakpoints && input.action !== 'launch') throw Error('Use file and lines to replace breakpoints.')
      if (input.action !== 'launch') {
        if (!session) throw Error('Launch a debug session first.')
        if (input.action !== 'stop') return session.act(host, input)
        await this.close()
        return 'Debugger stopped.'
      }
      if (session && !session.terminated && !session.wire.child.closed) throw Error('Stop the active debugger first.')
      if (!input.program) throw Error('Provide a project program to launch.')
      const program = await host.file(input.program)
      if (input.breakpoints && (input.file || input.lines)) throw Error('Use breakpoints or file/lines, not both.')
      const groups = input.breakpoints ?? (input.lines ? [{ file: input.file ?? program, lines: input.lines }] : [])
      const resolved = []
      const seen = new Set<string>()
      for (const group of groups) {
        const file = await host.file(group.file)
        const key = process.platform === 'win32' ? file.toLowerCase() : file
        if (seen.has(key)) throw Error('Combine breakpoints for the same file.')
        seen.add(key)
        resolved.push({ file, lines: group.lines })
      }
      const go = program.endsWith('.go')
      const adapter = input.adapter ?? (go ? 'dlv' : /\.pyw?$/i.test(program) ? 'debugpy' : 'lldb')
      if (input.goMode && adapter !== 'dlv') throw Error('goMode requires the dlv adapter.')
      const args = input.args ?? []
      const config = {
        name: 'Torque',
        request: 'launch',
        program,
        args,
        cwd: host.root,
        stopOnEntry: input.stopOnEntry ?? !resolved.some(({ lines }) => lines.length),
      }
      let cmd: string[]
      if (adapter === 'dlv') {
        const mode = input.goMode ?? (go ? 'debug' : 'exec')
        if (mode !== 'exec' && !go) throw Error('Provide a .go source file for this mode.')
        if (mode === 'package' || mode === 'test') config.program = dirname(program)
        cmd = [host.require('dlv'), 'dap', '--listen=127.0.0.1:0']
        Object.assign(config, { type: 'go', mode: mode === 'package' ? 'debug' : mode, outputMode: 'remote' })
      } else if (adapter === 'debugpy') {
        const python = host.require('python3', 'python')
        const installed = host.find('debugpy-adapter')
        cmd = installed ? [installed] : [python, '-I', '-B', '-m', 'debugpy.adapter']
        Object.assign(config, { type: 'debugpy', python: [python], console: 'internalConsole', subProcess: false })
      } else {
        const lldb = host.find('lldb-dap', 'lldb-vscode')
        cmd =
          !lldb && process.platform === 'darwin'
            ? [host.require('xcrun'), 'lldb-dap']
            : [lldb ?? host.require('lldb-dap', 'lldb-vscode')]
        Object.assign(config, { type: 'lldb', disableASLR: false, runInTerminal: false, shellExpandArguments: false })
      }
      await host.approve(
        `Debug ${relative(host.root, program)}`,
        `Build or run with local user permissions, not sandboxed.\n${JSON.stringify({ ...config, breakpoints: resolved })}`
      )
      await this.close()
      const child = await host.start(`Start ${adapter} debug adapter`, cmd)
      try {
        const wire = adapter === 'dlv' ? await delve(child, host.req.signal) : new Wire(child, 'dap')
        host.check()
        const active = new Session(wire)
        session = active
        return await active.launch(host, adapter === 'dlv' ? 'go' : adapter, config, program, resolved)
      } catch (error) {
        session = undefined
        await child.close()
        throw error
      }
    },
  }
}
