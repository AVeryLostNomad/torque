import { randomUUID } from 'node:crypto'
import { foreground, request, snapshot, type State } from './native.ts'

const limit = 8_000

// Match even a split marker without holding an unbounded line or mistaking
// ordinary command output for a status line. Only stdout carries a state frame.
class Output {
  private decoder = new TextDecoder()
  private tail = ''
  private text = ''
  private truncated = false
  private complete = false
  frame?: string
  readonly boundary = Promise.withResolvers<void>()

  constructor(private marker?: string, private metadata = false) {}

  push(bytes?: Uint8Array) {
    if (this.complete) return
    const chunk = this.tail + this.decoder.decode(bytes, { stream: !!bytes })
    const marker = this.marker
    if (this.frame !== undefined) return this.capture(chunk)
    const index = marker ? chunk.indexOf(marker) : -1
    if (marker && index >= 0) {
      this.append(chunk.slice(0, index))
      this.tail = ''
      if (!this.metadata) return this.end()
      this.frame = ''
      return this.capture(chunk.slice(index + marker.length))
    }
    const cut = marker && bytes ? Math.max(0, chunk.length - marker.length + 1) : chunk.length
    this.append(chunk.slice(0, cut))
    this.tail = chunk.slice(cut)
  }

  private append(value: string) {
    if (this.text.length + value.length > limit) this.truncated = true
    this.text = (this.text + value).slice(-limit)
  }

  private capture(value: string) {
    const start = Math.max(0, this.frame!.length - this.marker!.length + 1)
    this.frame = this.frame! + value
    const boundary = this.frame.indexOf(this.marker!, start)
    if (this.frame.length > 128 * 1024) throw Error('Shell environment exceeded 128 KiB; session stopped.')
    if (boundary >= 0) {
      this.frame = this.frame.slice(0, boundary)
      this.end()
    }
  }

  private end() {
    this.complete = true
    this.boundary.resolve()
  }

  result() {
    return (this.truncated ? '[earlier output truncated]\n' : '') + this.text
  }
}

export async function within(done: Promise<unknown>, ms: number) {
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, ms)
  try {
    await Promise.race([done, promise])
  } finally {
    clearTimeout(timer)
  }
}

function group(pid: number) {
  return () => {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
}

type Termination = 'cancelled' | 'timed_out'
export type Contain = (pid: number) => () => void

export class Child {
  private proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>
  private stdout = new Output()
  private stderr = new Output()
  private deadline?: Timer
  private killTree?: () => void
  private failure?: Error
  private cause?: Termination
  private writing = false
  private eof = false
  readonly done: Promise<void>
  finished = false

  constructor(state: State, argv: string[], contain: Contain = group, pty = false) {
    const terminal = Promise.withResolvers<void>()
    const proc = this.proc = Bun.spawn(argv, {
      cwd: state.cwd,
      env: pty ? { ...state.env, TERM: 'xterm-256color' } : state.env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      terminal: pty ? {
        data: (_, data) => this.stdout.push(data),
        exit: () => terminal.resolve(),
      } : undefined,
    })
    try {
      this.killTree = contain(proc.pid)
    } catch (error) {
      proc.kill('SIGKILL')
      throw error
    }
    const readers = pty ? [] : [proc.stdout.getReader(), proc.stderr.getReader()]
    const drain = async (reader: ReadableStreamDefaultReader<Uint8Array>, i: number) => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        ;(i ? this.stderr : this.stdout).push(value)
      }
    }
    const drained = pty ? terminal.promise : Promise.all(readers.map(drain)).catch((error) => this.fail(error))
    this.done = proc.exited.catch((error) => this.fail(error)).then(async () => {
      clearTimeout(this.deadline)
      this.kill()
      // Never hang the turn if a detached daemon has kept a descriptor open.
      await within(drained, 500)
      for (const reader of readers) {
        // A failed stream's cancel rejects with its original read error.
        await reader.cancel().catch((error) => { this.failure ??= error })
      }
      proc.terminal?.close()
      if (!this.failure) {
        this.stdout.push()
        this.stderr.push()
      }
      this.finished = true
    })
  }

  private kill() {
    if (!this.killTree) return
    const terminate = this.killTree
    this.killTree = undefined
    try {
      terminate()
    } catch (error) {
      this.failure = error as Error
    }
    if (this.proc.exitCode === null && !this.proc.signalCode) this.proc.kill('SIGKILL')
  }

  private fail(error: Error) {
    this.failure = error
    this.kill()
  }

  stop(reason: Termination = 'cancelled') {
    if (this.killTree && this.proc.exitCode === null && !this.proc.signalCode) this.cause = reason
    this.kill()
    return this.done
  }

  arm(seconds: number) {
    this.deadline = setTimeout(() => { void this.stop('timed_out') }, seconds * 1000)
  }

  send(data: string, eof = false) {
    if (!this.killTree || this.eof) throw Error('Shell input is closed.')
    if (this.writing) throw Error('The job has not consumed its previous input.')
    if (this.proc.terminal) {
      if (eof) throw Error('For a PTY send a control character, such as \\u0004, instead of eof.')
      this.proc.terminal.write(data)
      return
    }
    const { stdin } = this.proc
    if (data) stdin.write(data)
    this.eof = eof
    const result = eof ? stdin.end() : stdin.flush()
    if (typeof result !== 'number') {
      this.writing = true
      void result.then(() => { this.writing = false }, (error) => this.fail(error))
    }
  }

  result() {
    if (this.failure) throw this.failure
    return {
      status: this.finished ? this.cause ?? 'exited' : 'running',
      exitCode: this.proc.exitCode,
      signal: this.proc.signalCode,
      stdout: this.stdout.result(), stderr: this.stderr.result(),
    }
  }

  async run(command: string, timeout: number) {
    const marker = `\x1e${randomUUID()}\x1f`
    this.stdout = new Output(marker, true)
    this.stderr = new Output(marker)
    this.arm(timeout)
    try {
      this.send(request(command, marker))
      const frame = Promise.all([this.stdout.boundary.promise, this.stderr.boundary.promise])
      if (!(await Promise.race([frame, this.done])) || this.cause) {
        await this.done
        return { ...this.result(), reset: true }
      }
      const { state, exitCode } = snapshot(this.stdout.frame!)
      return { ...this.result(), status: 'exited', exitCode, state }
    } catch (error) {
      await this.stop()
      throw error
    } finally {
      clearTimeout(this.deadline)
    }
  }
}

export function session(state: State, contain?: Contain) {
  return new Child(state, foreground, contain)
}
