import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { bash } from './bash.ts'
import { cmd } from './cmd.ts'
import { anchor, dialect, pick, runner, shebang, type Runner } from './native.ts'
import { parse } from './parser.ts'
import { PowerShell } from './powershell.ts'

export { guide, skill } from './guide.ts'
export type Shell = 'bash' | 'powershell' | 'cmd'
export const language = {
  name: 'Torque Script',
  extension: '.trs',
  fences: ['torque-script', 'trs'],
  /** Reserved where a command may start; `in` only after `for NAME`. */
  keywords: ['if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'do', 'done', 'for', 'in', 'break', 'continue'],
  /** Commands Torque Script provides itself, then the Windows spellings it accepts for them. */
  builtins: [
    ...['cd', 'pwd', 'ls', 'echo', 'cat', 'write', 'append', 'mkdir', 'touch', 'cp', 'mv', 'rm', 'rmdir'],
    ...['which', 'sleep', 'test', 'env', 'true', 'false', 'exit', 'export', 'unset'],
    ...['dir', 'type', 'copy', 'move', 'ren', 'del', 'erase', 'md', 'rd', 'cls', 'clear', 'where', 'set'],
  ],
  /** Text replaced inside words, except in single quotes. */
  substitutions: ['%ROOT%'],
} as const
export type Options = {
  /** What `%ROOT%` stands for. Default: the git worktree or checkout around `cwd`, else `cwd`. */
  root?: string
}
export type Plan = {
  mode: 'portable' | 'native'
  interpreter: string
  file: string
  script: string
  argv: (file: string) => string[]
  reason?: string
  /** Variables the script needs in its environment: `TORQUE_ROOT` when it uses `%ROOT%`. */
  env?: Record<string, string>
}
const windows = process.platform === 'win32'

/** Portable translation only. Throws SyntaxError (`Script L:C: reason`) when the
 * source is outside the portable subset. Without `root`, a script that uses
 * `%ROOT%` reads TORQUE_ROOT or asks git when it starts. */
export function compile(source: string, shell: Shell, { root }: Options = {}): string {
  const statements = parse(source)
  switch (shell) {
    case 'bash':
      return bash(statements, root)
    case 'powershell': {
      const ps = new PowerShell(root)
      return ps.script(statements.map((statement) => ps.statement(statement)).join('\n'))
    }
    case 'cmd':
      return cmd(statements, root)
    default:
      throw new TypeError('Expected bash, powershell or cmd')
  }
}

/** The worktree root inside a git worktree, the checkout root in a plain
 * checkout, and the directory itself outside git or without git. */
function gitRoot(cwd: string): string {
  try {
    const git = Bun.spawnSync(['git', 'rev-parse', '--show-toplevel'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
    const top = git.exitCode === 0 ? git.stdout.toString().trim() : ''
    // resolve() also gives git's forward slashes the host's spelling.
    return resolve(top || cwd)
  } catch {
    return resolve(cwd)
  }
}

/** Decide how `source` runs on this host. Syntax outside the portable subset is
 * not an error: the unchanged source goes to a native interpreter, with
 * `reason` saying why. An explicit `shell` forces a portable translation and
 * throws instead. `cwd` is where the script will run, for `%ROOT%`. */
export function plan(source: string, shell?: Shell, options: Options & { cwd?: string } = {}): Plan {
  const root = source.includes('%ROOT%') ? (options.root ?? gitRoot(options.cwd ?? process.cwd())) : undefined
  const env = root === undefined ? undefined : { TORQUE_ROOT: root }
  const portable = (target: Shell): Plan => ({
    mode: 'portable',
    script: compile(source, target, { root }),
    env,
    ...runner(target, 'action'),
  })
  if (shell) return portable(shell)
  const native = (run: Runner, script: string, reason: string): Plan => ({
    mode: 'native',
    // cmd loses track of labels in a batch file with bare line feeds.
    script: anchor(run.interpreter, run.interpreter === 'cmd' ? script.replace(/\r?\n/g, '\r\n') : script, root ?? ''),
    reason,
    env,
    ...run,
  })
  const forced = shebang(source)
  // Only cmd would try to run the #! line as a command.
  if (forced) return native(forced, forced.interpreter === 'cmd' ? source.replace(/^.*/, '') : source, 'named on its #! line')
  const host: Shell = windows ? 'powershell' : 'bash'
  let reason = 'bash is not installed'
  if (windows || Bun.which('bash')) {
    try {
      return portable(host)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      reason = error.message.replace(/^Script \d+:\d+: /, '')
    }
  }
  return native(runner(pick(dialect(source)), 'script'), source, reason)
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
  env?: Record<string, string>,
  options: Options = {}
): Promise<number> {
  if (signal.aborted) return 130
  const planned = plan(source, shell, { ...options, cwd })
  const { mode, interpreter, file: name, script, argv, reason } = planned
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
      env: { ...process.env, ...planned.env, ...env, __TORQUE_FILE: file },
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
