import { z } from 'zod'
import { configurePath } from './profile.ts'
import { bridge, failure } from './bridge.ts'
import { compile, guide, run, skill, type Shell } from './actions/index.ts'
import { mcpServer, toolRequest } from './tools.ts'

const [mode, ...args] = process.argv.slice(2)

configurePath()
try {
  if (mode === 'bridge') await bridge(Number(args[0]) || 0)
  else if (mode === 'worker') await (await import('./worker.ts')).worker()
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
      `Torque\n  torque-engine worker   Run this profile’s background worker without a window\n  torque-engine bridge   Connect the desktop protocol on stdio, starting a worker if needed\n  torque-engine acp   Start the editor Agent Client Protocol on stdio\n  torque-engine run script.trs [args...]   Run a Torque Script file; -f runs a file of any name\n  torque-engine run 'script'   Run Torque Script source; omit it to read from stdin\n  torque-engine compile script.trs   Print the translation for this system\n  torque-engine skill   Print the Torque Script reference\n  run and compile accept --shell bash|powershell|cmd first to pick the target; run then requires portable syntax.\n  Scripts may use if, while, until and for on every system, and %ROOT% for the worktree or checkout root.\n\n${guide}`
    )
    if (mode && !['--help', 'help', '-h'].includes(mode)) process.exitCode = 2
  }
} catch (err) {
  const message = failure(err)
  if (mode === 'worker' && process.send) process.send({ error: message })
  else if (mode === 'bridge') console.log(JSON.stringify({ event: 'fatal', message }))
  else console.error(message)
  process.exitCode = 1
}
