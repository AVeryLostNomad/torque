import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { DirectRequest, Tool, Toolbox } from './contracts.ts'
import { interruptible, reason, redactor } from './loop/safety.ts'
import { background, initial, name, windows, type State } from './shell/native.ts'
import { Child, session, within, type Contain } from './shell/process.ts'

const runInput = z.strictObject({
  command: z.string().min(1).max(12_000),
  background: z.boolean().optional().describe('Start a separate turn-local job; use shell_job with its id.'),
  stdin: z.enum(['pipe', 'pty']).optional().describe('Background only. Default closed. PTY is POSIX only and merges stderr into stdout.'),
  timeout: z.int().min(1).max(1800).optional().describe('Kill after this many seconds. Default 60 foreground, 300 background.'),
})
const jobInput = z.strictObject({
  id: z.uuid(),
  action: z.enum(['status', 'wait', 'input', 'cancel']),
  timeout: z.int().min(1).max(120).optional().describe('Wait only: return a snapshot after this many seconds (default 30), without killing the job.'),
  data: z.string().min(1).max(4096).optional().describe('Input only. Exact text; include a newline to submit a line.'),
  eof: z.boolean().optional().describe('Input only. Close the pipe after writing.'),
})

type Job = { child: Child; command: string; cwd: string; stdin?: 'pipe' | 'pty' }
type Report = { stdout: string; stderr: string; [key: string]: unknown }

export async function shellTools(req: DirectRequest): Promise<Toolbox> {
  const root = await realpath(req.cwd)
  const clean = redactor(req)
  const shutdown = new AbortController()
  const signal = AbortSignal.any([req.signal, shutdown.signal])
  const jobs = new Map<string, Job>()
  let home: string | undefined
  let state: State | undefined
  let shell: Child | undefined
  let contain: Contain | undefined
  let launching = false
  let closing: Promise<void> | undefined

  function close() {
    if (closing) return closing
    req.signal.removeEventListener('abort', abort)
    shutdown.abort(Error('Shell closed.'))
    const done = [...jobs.values()].map(({ child }) => child.stop())
    if (shell) done.push(shell.stop())
    jobs.clear()
    shell = state = undefined
    return closing = Promise.all(done).then(() => undefined).finally(async () => {
      if (home) await rm(home, { recursive: true, force: true })
    })
  }
  function abort() {
    void close().catch(() => undefined) // The engine awaits this same close promise at teardown.
  }
  req.signal.addEventListener('abort', abort, { once: true })

  async function approve(title: string, details: object) {
    const action = JSON.stringify(details, null, 2).replace(/[\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`)
    const detail = `Local ${name}, not sandboxed. Runs with your user permissions and can access files and the network. Foreground shell state persists this turn.\n${action}`
    if (detail.length > 32_768 || clean(detail) !== detail) throw Error('Use a smaller, non-secret shell request.')
    if (!(await interruptible(signal, req.approve(title, detail)))) throw Error(`Approval denied: ${title}`)
    signal.throwIfAborted()
  }

  async function launch(input: z.infer<typeof runInput>) {
    if (launching) throw Error('Run shell commands sequentially. Use background for concurrent jobs.')
    const { command, stdin, background: job = false, timeout = job ? 300 : 60 } = input
    if (command.includes('\0') || !command.trim()) throw Error('Expected a non-empty shell command without NUL.')
    if (stdin && !job) throw Error('Use background: true for interactive input.')
    if (stdin === 'pty' && (windows || !Bun.Terminal)) throw Error('PTY unavailable on this device. Use pipe input.')
    if (job && [...jobs.values()].filter(({ child }) => !child.finished).length >= 8)
      throw Error('At most eight running jobs. Wait for or cancel one first.')
    launching = true
    try {
      const cwd = state?.cwd ?? root
      await approve(`Run ${name}${job ? ' background job' : ''}?`, { cwd, command, background: job, stdin: stdin ?? 'closed', timeout })
      // This module loads kernel32.dll and cannot be imported on macOS.
      if (windows) contain ??= (await import('./shell/windows.ts')).contain
      signal.throwIfAborted()
      home ??= mkdtempSync(join(tmpdir(), 'torque-shell-'))
      state ??= initial(root, home)
      if (job) {
        const id = randomUUID()
        const script = background(command, stdin === 'pty')
        const child = new Child(state, script.argv, contain, stdin === 'pty')
        jobs.set(id, { child, cwd, command, stdin })
        child.arm(timeout)
        try {
          if (script.input) child.send(script.input, !stdin)
        } catch (error) {
          await child.stop()
          throw error
        }
        return { id, cwd, ...child.result() }
      }
      shell ??= session(state, contain)
      try {
        const result = await shell.run(command, timeout)
        signal.throwIfAborted()
        if ('state' in result && result.state) {
          const { state: next, ...report } = result
          state = next
          return { ...report, cwd: next.cwd }
        }
        return { ...result, cwd: root }
      } finally {
        if (shell?.finished) shell = state = undefined
      }
    } finally {
      launching = false
    }
  }

  async function control(input: z.infer<typeof jobInput>) {
    const { id, action, data, eof, timeout } = input
    const job = jobs.get(id)
    if (!job) throw Error('Unknown shell job in this turn.')
    if (timeout !== undefined && action !== 'wait') throw Error('Only wait accepts timeout.')
    if (action === 'input') {
      if (!job.stdin || (!data && !eof)) throw Error('Input requires a pipe or PTY job and data or eof.')
    } else if (data !== undefined || eof !== undefined) throw Error('Only input accepts data or eof.')
    const { child, command, cwd, stdin } = job
    await approve(`Shell job: ${action}?`, { cwd, command, stdin: stdin ?? 'closed', ...input })
    signal.throwIfAborted()
    switch (action) {
      case 'wait': await within(child.done, (timeout ?? 30) * 1000); break
      case 'input': child.send(data ?? '', eof); break
      case 'cancel': await child.stop(); break
    }
    return { id, cwd, ...child.result() }
  }

  function output(text: string) {
    const value = clean(text)
    // Keep valid JSON within the agent loop's result budget even for binary output.
    return JSON.stringify(value).length <= 9600 ? value : '[earlier output truncated]\n' + value.slice(-1500)
  }

  function tool<T>(name: string, description: string, schema: z.ZodType<T>, invoke: (input: T) => Promise<Report>): Tool {
    const { $schema, ...inputSchema } = z.toJSONSchema(schema, { target: 'draft-7' })
    return {
      name, description, inputSchema,
      async run(input) {
        signal.throwIfAborted()
        try {
          const result = await invoke(schema.parse(input))
          signal.throwIfAborted()
          const cwd = clean(String(result.cwd))
          return { text: JSON.stringify({ ...result, cwd, stdout: output(result.stdout), stderr: output(result.stderr) }) }
        } catch (error) {
          signal.throwIfAborted()
          throw Error(clean(reason(error)))
        }
      },
    }
  }
  return {
    instructions: 'Prefer torque_action for portable scripts, builds, tests and workspace servers. Use shell for native syntax, state or interaction. Only run trusted commands; never enter secrets, daemonize, or use & to launch jobs.',
    tools: [
      tool('shell', `Run approved ${name} locally, not sandboxed. Foreground retains cwd, variables and functions this turn; exit or timeout resets it. Background jobs inherit cwd and exported environment only. Private home; no startup files. Returns JSON with exitCode and bounded stdout/stderr.`, runInput, launch),
      tool('shell_job', 'Control an approved background shell job by id. Each action needs approval and returns a non-consuming snapshot of recent output. All jobs stop at turn end.', jobInput, control),
    ],
    close,
  }
}
