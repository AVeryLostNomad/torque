import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bash } from './bash.ts'
import { cmd } from './cmd.ts'
import { parse } from './parser.ts'
import { PowerShell } from './powershell.ts'

export { guide } from './parser.ts'
export type Shell = 'bash' | 'powershell' | 'cmd'
const windows = process.platform === 'win32'

export function compile(source: string, shell: Shell): string {
  const commands = parse(source)
  switch (shell) {
    case 'bash':
      return bash(commands)
    case 'powershell': {
      const ps = new PowerShell()
      return ps.script(commands.map((command) => ps.statement(command)).join('\n'))
    }
    case 'cmd':
      return cmd(commands)
    default:
      throw new TypeError('Expected bash, powershell or cmd')
  }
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

/** Run a private script file rather than exposing the action in process listings.
 * Cancellation is reported as exit status 130, including pre-aborted runs. */
export async function run(
  source: string,
  cwd: string,
  output: (text: string) => void,
  signal: AbortSignal,
  shell: Shell = windows ? 'powershell' : 'bash',
  env?: Record<string, string>
): Promise<number> {
  if (signal.aborted) return 130
  const script = compile(source, shell)
  const dir = await mkdtemp(join(tmpdir(), 'torque-action-'))
  try {
    const file = join(dir, shell === 'powershell' ? 'action.ps1' : `action.${shell}`)
    // Windows PowerShell 5 treats scripts without a BOM as the ANSI code page.
    await writeFile(file, shell === 'powershell' ? '\ufeff' + script : script, { mode: 0o600 })
    if (signal.aborted) return 130
    const argv =
      shell === 'bash'
        ? ['bash', '--noprofile', '--norc', file]
        : shell === 'powershell'
          ? [
              windows ? 'powershell.exe' : 'pwsh',
              '-NoLogo',
              '-NoProfile',
              '-NonInteractive',
              '-ExecutionPolicy',
              'Bypass',
              '-File',
              file,
            ]
          : ['cmd.exe', '/d', '/v:off', '/s', '/c', '""%__TORQUE_FILE%""']
    const child = Bun.spawn(argv, {
      cwd,
      env: { ...process.env, ...env, __TORQUE_FILE: file },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !windows,
      windowsHide: true,
      windowsVerbatimArguments: shell === 'cmd',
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
