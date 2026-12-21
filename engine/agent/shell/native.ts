import { realpathSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path'

export const windows = process.platform === 'win32'
export const name = windows ? 'Windows PowerShell' : 'Bash'
const system = process.env.SystemRoot || 'C:\\Windows'
const system32 = join(system, 'System32')
export type State = { cwd: string; env: Record<string, string> }

export function initial(cwd: string, home: string): State {
  const paths = new Set(windows ? [system32, system] : ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin'])
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!isAbsolute(dir)) continue
    try {
      const path = realpathSync(dir)
      const rel = relative(cwd, path)
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) paths.add(path)
    } catch {
      // Ignore unavailable entries, not relative names that might resolve inside the checkout.
    }
  }
  const env: Record<string, string> = {
    PATH: [...paths].join(delimiter), HOME: home, TMPDIR: home, TMP: home, TEMP: home,
    LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1', CI: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null', GIT_CEILING_DIRECTORIES: dirname(cwd),
  }
  if (windows) Object.assign(env, {
    SystemRoot: system, WINDIR: system, ComSpec: join(system32, 'cmd.exe'),
    USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PATHEXT: '.COM;.EXE;.BAT;.CMD',
    ProgramFiles: process.env.ProgramFiles || 'C:\\Program Files',
  })
  return { cwd, env }
}

// Exported variables are data, never shell source. Do not let a previous command
// install a startup script, imported function or library hook in a new shell.
export function snapshot(frame: string) {
  const [status, directory, ...entries] = frame.split('\0')
  const cwd = windows ? directory : directory?.slice(0, -1) // Strip only pwd's final newline.
  if (!/^\d+$/.test(status) || !isAbsolute(cwd || '')) throw Error('Invalid shell state.')
  const env: Record<string, string> = Object.create(null)
  for (const entry of entries) {
    const split = entry.indexOf('=')
    if (split < 1) continue
    const key = entry.slice(0, split)
    if (/^(?:BASH_ENV|ENV|BASHOPTS|SHELLOPTS|PSModulePath|DOTNET_STARTUP_HOOKS|SHLVL|_)$|^(?:BASH_FUNC_|DYLD_|LD_)/i.test(key)) continue
    env[key] = entry.slice(split + 1)
  }
  return { exitCode: Number(status), state: { cwd, env } }
}

// Send a marker on *both* streams; stdin is reserved for control messages.
// Separate fields with NUL so multiline exports survive. Bash
// 3.2 (macOS) lacks newer conveniences such as mapfile and associative arrays.
const bash = ['/bin/bash', '--noprofile', '--norc', '-c']
const bashLoop = `
while IFS= builtin read -r -d '' __torque_command; do
  builtin eval -- "$__torque_command" </dev/null
  __torque_status=$?
  IFS= builtin read -r -d '' __torque_marker || exit 125
  builtin printf '%s' "$__torque_marker" >&2
  {
    builtin printf '%s%d\\0' "$__torque_marker" "$__torque_status"
    builtin pwd -P
    builtin printf '\\0'
    builtin compgen -e | while IFS= builtin read -r __torque_key; do
      builtin printf '%s=%s\\0' "$__torque_key" "\${!__torque_key}"
    done
    builtin printf '%s' "$__torque_marker"
  } 2>/dev/null
done`

const powershell = [join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), '-NoLogo', '-NoProfile', '-NonInteractive', '-Command']
const psSetup = `
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ProgressPreference = 'SilentlyContinue'
`
const psRun = `
$global:LASTEXITCODE = 0
try {
  . { . ([scriptblock]::Create($__torque_command)); $__torque_ok = $? } | Out-Default
  $__torque_status = if ($__torque_ok) { 0 } elseif ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }
} catch {
  [Console]::Error.WriteLine($_.ToString())
  $__torque_status = 1
}`
const psLoop = psSetup + `
$__torque_in = [Console]::In
[Console]::SetIn([IO.TextReader]::Null)
while ($null -ne ($__torque_line = $__torque_in.ReadLine())) {
  $__torque_command = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__torque_line))
  $__torque_marker = $__torque_in.ReadLine()
  ${psRun}
  [Console]::Error.Write($__torque_marker)
  [Console]::Write($__torque_marker + $__torque_status + [char]0 + $pwd.ProviderPath + [char]0)
  foreach ($__entry in [Environment]::GetEnvironmentVariables().GetEnumerator()) {
    [Console]::Write($__entry.Key + '=' + $__entry.Value + [char]0)
  }
  [Console]::Write($__torque_marker)
}`

export const foreground = windows ? [...powershell, psLoop] : [...bash, bashLoop]
export function request(command: string, marker: string) {
  return windows ? `${Buffer.from(command).toString('base64')}\n${marker}\n` : `${command}\0${marker}\0`
}

export function background(command: string, pty: boolean) {
  if (!windows) {
    if (pty) return { argv: [...bash, '--', command] }
    return {
      argv: [...bash, `IFS= builtin read -r -d '' __torque_command || exit 125; builtin eval -- "$__torque_command"`],
      input: command + '\0',
    }
  }
  // Read exactly one script from the pipe *after* job assignment. No ReadLine
  // buffering that can steal subsequent input from the program being launched.
  const script = psSetup + `
$__stream = [Console]::OpenStandardInput()
$__bytes = [byte[]]::new(${Buffer.byteLength(command)})
$__offset = 0
while ($__offset -lt $__bytes.Length) {
  $__read = $__stream.Read($__bytes, $__offset, $__bytes.Length - $__offset)
  if ($__read -eq 0) { exit 125 }
  $__offset += $__read
}
$__torque_command = [Text.Encoding]::UTF8.GetString($__bytes)
${psRun}
exit $__torque_status`
  return { argv: [...powershell, script], input: command }
}
