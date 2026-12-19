import { createInterface } from 'node:readline'
import { z } from 'zod'
import { configurePath, profile } from './profile.ts'
import { Desktop, type Command } from './desktop.ts'
import { compile, guide, run, type Shell } from './actions/index.ts'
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
  } else if (mode === 'run' || mode === 'compile') {
    let shell: Shell = process.platform === 'win32' ? 'powershell' : 'bash'
    if (args[0] === '--shell') {
      args.shift()
      shell = z.enum(['bash', 'powershell', 'cmd']).parse(args.shift())
    }
    const source =
      args[0] === '-f' ? await Bun.file(args[1]).text() : args.length ? args.join(' ') : await Bun.stdin.text()
    if (mode === 'compile') process.stdout.write(compile(source, shell))
    else {
      const controller = new AbortController()
      process.once('SIGINT', () => controller.abort())
      process.once('SIGTERM', () => controller.abort())
      process.exitCode = await run(source, process.cwd(), (s) => process.stdout.write(s), controller.signal, shell)
    }
  } else {
    console.log(
      `Torque\n  torque-engine acp   Start the editor Agent Client Protocol on stdio\n  torque-engine run [--shell bash|powershell|cmd] 'script'\n  torque-engine compile [--shell bash|powershell|cmd] -f actions.tq\n  Omit the script to read from stdin.\n\n${guide}`
    )
    if (mode && !['--help', 'help', '-h'].includes(mode)) process.exitCode = 2
  }
} catch (err) {
  if (mode === 'bridge') send('fatal', { message: failure(err) })
  else console.error(failure(err))
  process.exitCode = 1
}
