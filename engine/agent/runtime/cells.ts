import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Child, Host } from './host.ts'

export const cellInput = z.strictObject({
  language: z.enum(['py', 'js']),
  code: z.string().min(1).max(64000),
  timeout: z.number().int().min(1).max(120).optional().describe('Seconds; timeout discards this kernel.'),
})

// The control line is unique to one execution. Unstructured writes (including native stdout)
// stay on the output stream; user exceptions do not reset successful earlier statements.
const python = String.raw`
import ast, asyncio, contextvars, inspect, json, os, sys, traceback
root = os.getcwd()
sys.path.insert(0, root)
current = contextvars.ContextVar('cell')
class Tools:
    def __getattr__(self, name):
        async def call(args=None, **kwargs):
            if current.get(None) != marker:
                raise RuntimeError('Cell is no longer active')
            if args is not None and kwargs:
                raise ValueError('Pass either an object or named parameters')
            payload = json.dumps([name, kwargs if args is None else args], allow_nan=False)
            sys.__stdout__.write(marker + 'call:' + payload + '\n')
            sys.__stdout__.flush()
            reply = json.loads(sys.__stdin__.readline())
            if 'error' in reply:
                raise RuntimeError(reply['error'])
            return reply['result']
        return call
scope = {'__name__': '__main__', 'tool': Tools()}
loop = asyncio.new_event_loop()
async def run(code):
    tree = ast.parse(code, '<cell>')
    parts = [tree]
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        parts.append(ast.Expression(tree.body.pop().value))
    for part in parts:
        expr = isinstance(part, ast.Expression)
        obj = compile(part, '<cell>', 'eval' if expr else 'exec', ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
        value = eval(obj, scope)
        if obj.co_flags & inspect.CO_COROUTINE:
            value = await value
        if expr and value is not None:
            scope['_'] = value
            print(repr(value))
for line in sys.stdin:
    code, marker = json.loads(line)
    current.set(marker)
    status = 'ok'
    try:
        os.chdir(root)
        sys.stderr = sys.stdout
        loop.run_until_complete(run(code))
    except BaseException:
        status = 'error'
        traceback.print_exc(file=sys.__stdout__)
    sys.__stdout__.write(marker + status + '\n')
    sys.__stdout__.flush()
`

const javascript = String.raw`
;(async () => {
  const vm = require('node:vm'), { inspect } = require('node:util')
  const root = process.cwd(), out = process.stdout.write.bind(process.stdout)
  globalThis.console = new (require('node:console').Console)(process.stdout, process.stdout)
  const input = require('node:readline').createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]()
  const active = new (require('node:async_hooks').AsyncLocalStorage)()
  globalThis.tool = new Proxy({}, {
    get(_, name) {
      return (args = {}) => {
        const cell = active.getStore()
        if (!cell?.open) throw Error('Cell is no longer active')
        const payload = JSON.stringify([name, args])
        const task = cell.queue.then(async () => {
          out(cell.marker + 'call:' + payload + '\n')
          const reply = JSON.parse((await input.next()).value)
          if (reply.error) throw Error(reply.error)
          return reply.result
        })
        cell.queue = task.catch(() => {})
        return task
      }
    }
  })
  for (;;) {
    const line = await input.next()
    if (line.done) break
    const [code, marker] = JSON.parse(line.value)
    const cell = { marker, queue: Promise.resolve(), open: true }
    let status = 'ok'
    try {
      process.chdir(root)
      const options = { filename: '<cell>', importModuleDynamically: vm.constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER }
      let script
      try { script = new vm.Script(code, options) }
      catch (error) {
        if (!code.includes('await')) throw error
        try { script = new vm.Script('(async () => (' + code + '\n))()', options) }
        catch { script = new vm.Script('(async () => {\n' + code + '\n})()', options) }
      }
      const value = await active.run(cell, () => script.runInThisContext())
      if (value !== undefined) {
        globalThis._ = value
        out(inspect(value, { depth: 5, maxArrayLength: 100 }) + '\n')
      }
    } catch (error) {
      status = 'error'
      out((error.stack || String(error)) + '\n')
    }
    cell.open = false
    await cell.queue
    out(marker + status + '\n')
  }
})()
`

class Kernel {
  private pending?: PromiseWithResolvers<string>
  private marker = ''
  private output = ''
  private tail = ''
  private decoder = new TextDecoder()

  private timer?: ReturnType<typeof setTimeout>
  private deadline = 0
  private invoking = false

  constructor(
    readonly child: Child,
    private host: Host
  ) {
    child.listen(
      (bytes) => this.receive(bytes),
      (error) => this.pending?.reject(error)
    )
  }

  private arm(ms: number) {
    this.deadline = performance.now() + ms
    this.timer = setTimeout(() => {
      this.pending?.reject(Error(`Cell timed out; kernel stopped.\n${this.output.slice(0, 32000)}`))
      void this.child.close()
    }, ms)
  }

  private receive(bytes: Uint8Array) {
    const pending = this.pending
    if (!pending) return
    const text = this.tail + this.decoder.decode(bytes, { stream: true })
    const boundary = text.indexOf(this.marker)
    const start = boundary + this.marker.length
    const end = boundary < 0 ? -1 : text.indexOf('\n', start)
    const cut = boundary < 0 ? Math.max(0, text.length - this.marker.length) : boundary
    if (this.output.length <= 32000) this.output += text.slice(0, cut)
    if (end < 0) {
      this.tail = text.slice(cut)
      if (this.tail.length > 132000) {
        pending.reject(Error('Cell tool request exceeds the input limit.'))
        void this.child.close()
      }
      return
    }
    this.tail = text.slice(end + 1)
    const frame = text.slice(start, end)
    if (this.invoking || (frame !== 'ok' && frame !== 'error' && !frame.startsWith('call:'))) {
      pending.reject(Error('Invalid cell response.'))
      void this.child.close()
    } else if (frame.startsWith('call:')) {
      // The kernel blocks on our reply. Don't charge tool time (including
      // permission dialogs) against its execution timeout.
      clearTimeout(this.timer)
      const remaining = Math.max(1, this.deadline - performance.now())
      this.invoking = true
      void this.call(frame.slice(5)).then((reply) => {
        this.invoking = false
        if (this.pending !== pending || this.child.closed) return
        try {
          this.arm(remaining)
          this.child.send(JSON.stringify(reply) + '\n')
        } catch (error) {
          pending.reject(error)
          void this.child.close()
        }
      })
    } else {
      const value = this.output.length > 32000 ? `${this.output.slice(0, 32000)}\n[output truncated]` : this.output
      if (frame === 'ok') pending.resolve(value || '(no output)')
      else pending.reject(Error(value))
    }
  }

  private async call(payload: string) {
    try {
      this.host.check()
      const [name, args] = JSON.parse(payload)
      if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args))
        throw Error('Pass a tool name and an argument object.')
      const call = this.host.req.callTool
      if (!call) throw Error('Tool calls are not available in this session.')
      return { result: await call(name, args) }
    } catch (error) {
      return { error: this.host.clean(error instanceof Error ? error.message : String(error)) }
    }
  }

  async run(code: string, timeout = 30) {
    this.output = this.tail = ''
    this.marker = `\x1e${randomUUID()}:`
    const pending = (this.pending = Promise.withResolvers<string>())
    this.arm(timeout * 1000)
    try {
      this.child.send(JSON.stringify([code, this.marker]) + '\n')
      return await pending.promise
    } finally {
      clearTimeout(this.timer)
      this.pending = undefined
    }
  }
}

export function cells(host: Host) {
  const kernels = new Map<string, Kernel>()
  return async ({ language, code, timeout }: z.infer<typeof cellInput>) => {
    let kernel = kernels.get(language)
    const py = language === 'py'
    await host.approve(
      `Execute ${py ? 'Python' : 'JavaScript'} on this device`,
      `Unsandboxed local execution with user permissions.\n${code}`
    )
    if (!kernel || kernel.child.closed) {
      const cmd = py
        ? [host.require('python3', 'python'), '-I', '-B', '-X', 'utf8', '-u', '-c']
        : [host.require('node'), '-e']
      kernel = new Kernel(
        await host.start(`Start persistent ${py ? 'Python' : 'Node.js'} kernel`, cmd, py ? python : javascript),
        host
      )
      kernels.set(language, kernel)
    }
    return kernel.run(code, timeout)
  }
}
