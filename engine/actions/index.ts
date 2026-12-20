import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bash } from './bash.ts'
import { cmd } from './cmd.ts'
import { dialect, pick, runner, shebang } from './native.ts'
import { parse } from './parser.ts'
import { PowerShell } from './powershell.ts'

export { guide, skill } from './guide.ts'
export type Shell = 'bash' | 'powershell' | 'cmd'
export const language = { name: 'Torque Script', extension: '.trs', fences: ['torque-script', 'trs'] } as const
export type Plan = {
  mode: 'portable' | 'native'
  interpreter: string
  file: string
  script: string
  argv: (file: string) => string[]
  reason?: string
}
const windows = process.platform === 'win32'

/** Portable translation only. Throws SyntaxError (`Script L:C: reason`) when the
 * source is outside the portable subset. */
export function compile(source: string, shell: Shell): string {
  const statements = parse(source)
  switch (shell) {
    case 'bash':
      return bash(statements)
    case 'powershell': {
      const ps = new PowerShell()
      return ps.script(statements.map((statement) => ps.statement(statement)).join('\n'))
    }
    case 'cmd':
      return cmd(statements)
    default:
      throw new TypeError('Expected bash, powershell or cmd')
  }
}

/** Decide how `source` runs on this host. Syntax outside the portable subset is
 * not an error: the unchanged source goes to a native interpreter, with
 * `reason` saying why. An explicit `shell` forces a portable translation and
 * throws instead. */
export function plan(source: string, shell?: Shell): Plan {
  if (shell) return { mode: 'portable', script: compile(source, shell), ...runner(shell, 'action') }
  const forced = shebang(source)
  if (forced) {
    // Only cmd would try to run the #! line as a command.
    const script = forced.interpreter === 'cmd' ? source.replace(/^.*/, '') : source
    return { mode: 'native', script: crlf(forced.interpreter, script), reason: 'named on its #! line', ...forced }
  }
  const host: Shell = windows ? 'powershell' : 'bash'
  let reason = 'bash is not installed'
  if (windows || Bun.which('bash')) {
    try {
      return { mode: 'portable', script: compile(source, host), ...runner(host, 'action') }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      reason = error.message.replace(/^Script \d+:\d+: /, '')
    }
  }
  const native = runner(pick(dialect(source)), 'script')
  return { mode: 'native', script: crlf(native.interpreter, source), reason, ...native }
}

/** cmd loses track of labels in a batch file with bare line feeds. */
function crlf(interpreter: string, source: string) {
  return interpreter === 'cmd' ? source.replace(/\r?\n/g, '\r\n') : source
}

async function drain(stream: ReadableStream<Uint8Array>, output: (text: string) => void) {
  const decoder = new TextDecoder()
  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true })
    if (text) output(text)
  }
  const last = decoder.decode()
  if (last) output(last)
}

async function killTree(child: Bun.Subprocess) {
  if (windows) {
    try {
      const killer = Bun.spawn(['taskkill.exe', '/F', '/T', '/PID', String(child.pid)], {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore'],
      })
      await killer.exited
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
}

/** Run a private script file rather than exposing the script in process listings.
 * Cancellation is reported as exit status 130, including pre-aborted runs. Source
 * outside the portable subset runs natively after one `torque: running with …` line. */
export async function run(
  source: string,
  cwd: string,
  output: (text: string) => void,
  signal: AbortSignal,
  shell?: Shell,
  env?: Record<string, string>
): Promise<number> {
  if (signal.aborted) return 130
  const { mode, interpreter, file: name, script, argv, reason } = plan(source, shell)
  const dir = await mkdtemp(join(tmpdir(), 'torque-action-'))
  try {
    const file = join(dir, name)
    const command = argv(file)
    if (mode === 'native') {
      if (!Bun.which(command[0])) {
        output(`torque: cannot run this script (${reason}): ${interpreter} is not installed\n`)
        return 127
      }
      output(`torque: running with ${interpreter} (${reason})\n`)
      // A native script reads its arguments the way its own language does.
      if (interpreter !== 'cmd') for (let i = 1; env?.[`ARG${i}`] !== undefined; i++) command.push(env[`ARG${i}`])
    }
    // Windows PowerShell 5 treats scripts without a BOM as the ANSI code page.
    await writeFile(file, name.endsWith('.ps1') ? '\ufeff' + script : script, { mode: 0o600 })
    if (signal.aborted) return 130
    const child = Bun.spawn(command, {
      cwd,
      env: { ...process.env, ...env, __TORQUE_FILE: file },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !windows,
      windowsHide: true,
      windowsVerbatimArguments: interpreter === 'cmd',
    })
    let killing: Promise<void> | undefined
    const cancel = () => {
      killing ??= killTree(child)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const [code] = await Promise.all([child.exited, drain(child.stdout, output), drain(child.stderr, output)])
      return signal.aborted ? 130 : code
    } catch (error) {
      cancel()
      await child.exited
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
      await killing
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
