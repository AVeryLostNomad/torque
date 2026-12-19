import type { Command, Word } from './parser.ts'

// Windows PowerShell 5's native binder loses empty args and embedded quotes.
// Supply a CRT command line directly, resolving npm.cmd rather than npm.ps1.
const native = String.raw`function Invoke-TorqueProgram([string[]]$words, [bool]$capture) {
  if (!$words[0]) { throw 'Empty program name' }
  $exe = (Get-Command -CommandType Application -Name ([WildcardPattern]::Escape($words[0])) | Select-Object -First 1).Source
  $p = New-Object System.Diagnostics.Process
  $s = $p.StartInfo
  $s.UseShellExecute = $false
  $s.CreateNoWindow = $true
  $s.WorkingDirectory = $PWD.ProviderPath
  $s.FileName = $exe
  $argv = @(for ($i = 1; $i -lt $words.Length; $i++) {
    '"' + ($words[$i] -replace '(\\*)"','$1$1\"' -replace '(\\+)$','$1$1') + '"'
  })
  if ($exe -match '\.(bat|cmd)$') {
    $s.FileName = $env:ComSpec
    $s.EnvironmentVariables['__TORQUE_EXE'] = $exe
    $refs = for ($i = 0; $i -lt $argv.Count; $i++) {
      $s.EnvironmentVariables["__TORQUE_ARG$i"] = $argv[$i]
      "!__TORQUE_ARG$i!"
    }
    $s.Arguments = '/d /v:on /s /c ""!__TORQUE_EXE!" ' + ($refs -join ' ') + '"'
  } else { $s.Arguments = $argv -join ' ' }
  $s.RedirectStandardOutput = $true
  $s.RedirectStandardError = $true
  $s.StandardOutputEncoding = [Console]::OutputEncoding
  try {
    [void]$p.Start()
    $err = $p.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())
    # A substitution must not evaluate its parent with partial output on failure.
    if ($capture) { $text = $p.StandardOutput.ReadToEnd() }
    else { $p.StandardOutput.BaseStream.CopyTo([Console]::OpenStandardOutput()) }
    $p.WaitForExit()
    $err.Wait()
    if ($p.ExitCode -ne 0) { exit $p.ExitCode }
    if ($capture) { $text }
  } finally { $p.Dispose() }
}`

const prelude = `$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
[Environment]::CurrentDirectory = $PWD.ProviderPath`

export class PowerShell {
  private needsProgram = false

  word(parts: Word): string {
    const values = parts.map((part) => {
      if (typeof part === 'string') {
        // Smart apostrophes are also string delimiters in PowerShell.
        const text = part.replaceAll("'", "''")
        if (!/[\u2018-\u201b]/.test(text)) return `'${text}'`
        return `('${text.replace(/[\u2018-\u201b]/g, (q) => `' + [char]${q.charCodeAt(0)} + '`)}')`
      }
      if ('variable' in part) {
        if (part.variable === 'HOME') return '$HOME'
        if (part.variable === 'PWD') return '$PWD.ProviderPath'
        return `(Get-Item -LiteralPath 'Env:${part.variable}').Value`
      }
      return `(([string](& { ${this.statement(part.capture, true)} })).TrimEnd([char[]]@(13,10)))`
    })
    return values.length === 1 ? values[0] : `(${values.join(' + ')})`
  }

  statement({ op, args, key, flags }: Command, capture = false): string {
    const words = args.map((arg) => this.word(arg))
    const [a, b] = words
    switch (op) {
      case 'exec':
        this.needsProgram = true
        return `Invoke-TorqueProgram @(${words.join(', ')}) $${capture}`
      case 'assign':
        return `$env:${key} = ${a}`
      case 'unset':
        return `$env:${key} = $null`
      case 'exit':
        return `exit ${key}`
      case 'echo':
        return `(@(${words.join(', ')}) -join ' ')`
      case 'pwd':
        return '$PWD.ProviderPath'
      case 'cd':
        return `Set-Location -LiteralPath ${a}; [Environment]::CurrentDirectory = $PWD.ProviderPath`
      case 'mkdir': {
        const checks = flags
          ? ''
          : `if (Test-Path -LiteralPath $path) { throw 'Path already exists' }; if (![IO.Directory]::GetParent($path).Exists) { throw 'Missing parent directory; use mkdir -p' }; `
        return `$path = ${a}; ${checks}[void][IO.Directory]::CreateDirectory($path)`
      }
      case 'cat':
        return capture
          ? `[IO.File]::ReadAllText(${a})`
          : `$file = [IO.File]::OpenRead(${a}); try { $file.CopyTo([Console]::OpenStandardOutput()) } finally { $file.Dispose() }`
      case 'touch':
        return `$path = ${a}; [IO.File]::Open($path, 'OpenOrCreate').Dispose(); [IO.File]::SetLastWriteTimeUtc($path, [DateTime]::UtcNow)`
      case 'write':
      case 'append':
        return `[IO.File]::${op === 'write' ? 'Write' : 'Append'}AllText(${a}, ${b} + [char]10, $utf8)`
      case 'mv':
        return `Move-Item -Force -LiteralPath ${a} -Destination ${b}`
      case 'cp':
        return `$path = ${a}; ${flags ? '' : `if ([IO.Directory]::Exists($path)) { throw 'Directory copy requires -r' }; `}Copy-Item${flags ? ' -Recurse' : ''} -Force -LiteralPath $path -Destination ${b}`
      case 'rm': {
        const remove = `Remove-Item -LiteralPath $path${flags.includes('r') ? ' -Recurse' : ''}${flags.includes('f') ? ' -Force' : ''}`
        const body = flags.includes('r')
          ? remove
          : `if ([IO.Directory]::Exists($path)) { throw 'Directory removal requires -r' }; ${remove}`
        return `$path = ${a}; ` + (flags.includes('f') ? `if (Test-Path -LiteralPath $path) { ${body} }` : body)
      }
      default:
        throw new Error(`Unknown action ${op}`)
    }
  }

  script(body: string): string {
    return `${prelude}\n${this.needsProgram ? native + '\n' : ''}try {\n${body}\n} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }\nexit 0\n`
  }
}
