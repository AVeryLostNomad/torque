import { createInterface } from 'node:readline'
import { z } from 'zod'
import { configurePath, profile } from './profile.ts'
import { Desktop, type Command } from './desktop.ts'
import { compile, guide, run, skill, type Shell } from './actions/index.ts'
import { mcpServer, toolRequest } from './tools.ts'

const [mode, ...args] = process.argv.slice(2)
function send(event: string, fields: Record<string, unknown>) {
  process.stdout.write(JSON.stringify({ event, ...fields }) + '\n')
}
function failure(error: unknown) {
  if (error instanceof z.ZodError)
    return `Invalid ${error.issues[0].path.join('.') || 'value'}: ${error.issues[0].message}`
  return error instanceof Error ? error.message : String(error)
}
async function bridge() {
  // Under `npm run dev` the engine restarts in place when its source changes;
  // this tells the window that whatever it was waiting for is gone.
  send('boot', {})
  const desktop = new Desktop(await profile(), send)
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let closing = false
  async function stop() {
    if (closing) return
    closing = true
    await desktop.close()
    process.exit(0)
  }
  const ready = desktop.start().catch((err) => send('error', { message: failure(err) }))
  process.once('SIGTERM', () => void stop())
  process.once('SIGINT', () => void stop())
  for await (const line of lines) {
    if (!line.trim()) continue
    let q: Command
    try {
      q = JSON.parse(line)
    } catch {
      send('error', { message: 'Invalid desktop request.' })
      continue
    }
    if (q.op === 'quit') break
    await ready
    void desktop
      .execute(q)
      .catch((err) => send('error', { message: failure(err), op: q.op }))
      .finally(() => {
        if (q.ticket) send('complete', { ticket: q.ticket, op: q.op })
      })
  }
  await stop()
}

configurePath()
try {
  if (mode === 'bridge') await bridge()
  else if (mode === 'acp') await (await import('./editor.ts')).serveEditor()
  else if (mode === 'mcp') await mcpServer()
  else if (mode === 'tool') {
    const result = await toolRequest(args[0], JSON.parse(args[1] || '{}'))
    console.log(result.text)
    if (result.image) console.log(`data:${result.image.mime};base64,${result.image.base64}`)
  } else if (mode === 'skill') process.stdout.write(skill)
  else if (mode === 'run' || mode === 'compile') {
    // Without --shell, run translates for this host and falls back to a native shell.
    let shell: Shell | undefined
    if (args[0] === '--shell') {
      args.shift()
      shell = z.enum(['bash', 'powershell', 'cmd']).parse(args.shift())
    }
    const named = args[0] === '-f'
    if (named) args.shift()
    let source: string
    const env: Record<string, string> = {}
    if (named || /^\S+\.trs$/i.test(args[0] ?? '')) {
      const [file, ...rest] = args
      if (!file) throw new Error('Expected a script file after -f')
      source = await Bun.file(file).text()
      rest.slice(0, 9).forEach((value, i) => (env[`ARG${i + 1}`] = value))
      env.ARGS = rest.join(' ')
    } else source = args.length ? args.join(' ') : await Bun.stdin.text()
    if (mode === 'compile')
      process.stdout.write(compile(source, shell ?? (process.platform === 'win32' ? 'powershell' : 'bash')))
    else {
      const controller = new AbortController()
      process.once('SIGINT', () => controller.abort())
      process.once('SIGTERM', () => controller.abort())
      process.exitCode = await run(source, process.cwd(), (s) => process.stdout.write(s), controller.signal, shell, env)
    }
  } else {
    console.log(
      `Torque\n  torque-engine acp   Start the editor Agent Client Protocol on stdio\n  torque-engine run script.trs [args...]   Run a Torque Script file; -f runs a file of any name\n  torque-engine run 'script'   Run Torque Script source; omit it to read from stdin\n  torque-engine compile script.trs   Print the translation for this system\n  torque-engine skill   Print the Torque Script reference\n  run and compile accept --shell bash|powershell|cmd first to pick the target; run then requires portable syntax.\n  Scripts may use if, while, until and for on every system, and %ROOT% for the worktree or checkout root.\n\n${guide}`
    )
    if (mode && !['--help', 'help', '-h'].includes(mode)) process.exitCode = 2
  }
} catch (err) {
  if (mode === 'bridge') send('fatal', { message: failure(err) })
  else console.error(failure(err))
  process.exitCode = 1
}
