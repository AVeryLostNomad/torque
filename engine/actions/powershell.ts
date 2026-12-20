import { compound, textual, type Arm, type Command, type Expr, type Pipeline, type Statement, type Word } from './parser.ts'

// The runtime below must stay valid Windows PowerShell 5.1: no ternaries, no
// `&&`, no null-coalescing. Failures are a thrown 'torque:status' carrying an
// exit code, so `||` can handle them and everything else ends the script.
const core = String.raw`$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
[Environment]::CurrentDirectory = $PWD.ProviderPath
$TqStdout = [Console]::OpenStandardOutput()
$TqNL = [string][char]10
$TqSep = [string][IO.Path]::DirectorySeparatorChar
$TqWin = $TqSep -eq '\'
function TqFail([int]$code) { $script:TqCode = $code; throw 'torque:status' }
function TqCatch($e) {
  if ($e.Exception.Message -eq 'torque:status') { return $script:TqCode }
  $x = $e.Exception
  while ($x.InnerException) { $x = $x.InnerException }
  [Console]::Error.WriteLine($x.Message)
  1
}
function TqOut($data) { $b = $utf8.GetBytes([string]$data); $TqStdout.Write($b, 0, $b.Length); $TqStdout.Flush() }`

const chunks = {
  // Windows PowerShell 5's native binder loses empty args and embedded quotes,
  // and its pipeline re-encodes bytes as lines of text. Start processes with a
  // CRT command line and copy their streams directly, resolving npm.cmd rather
  // than npm.ps1.
  run: String.raw`$TqStderr = [Console]::OpenStandardError()
function TqFind([string]$name, $scope) {
  $exe = $null
  if (!$name) { throw 'Empty program name' }
  if ($name.IndexOfAny([char[]]'/\') -ge 0) {
    # A name with a separator is a file relative to the working directory.
    $path = [IO.Path]::GetFullPath([IO.Path]::Combine($PWD.ProviderPath, $name))
    if ($TqWin) { foreach ($ext in ($env:PATHEXT -split ';')) { if ($ext -and !$exe -and [IO.File]::Exists($path + $ext)) { $exe = $path + $ext } } }
    if (!$exe -and [IO.File]::Exists($path)) { $exe = $path }
  } else {
    # PATH=... program searches the PATH it is given, as in a shell.
    $old = $env:PATH
    if ($scope -and $scope.ContainsKey('PATH')) { $env:PATH = [string]$scope['PATH'] }
    try {
      $found = Get-Command -CommandType Application -Name ([WildcardPattern]::Escape($name)) -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($found) { $exe = $found.Source }
    } finally { $env:PATH = $old }
  }
  $exe
}
function TqOpen([string]$path, [string]$mode) {
  if ($path -eq '/dev/null' -or $path -eq 'NUL') { return [IO.Stream]::Null }
  if ($mode -eq 'r') { return [IO.File]::OpenRead($path) }
  $how = [IO.FileMode]::Create
  if ($mode -eq 'a') { $how = [IO.FileMode]::Append }
  [IO.File]::Open($path, $how, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
}
function TqErr($e, $path, [bool]$append) {
  if ($e.Exception.Message -eq 'torque:status') { throw 'torque:status' }
  $x = $e.Exception
  while ($x.InnerException) { $x = $x.InnerException }
  if ($null -eq $path) { TqOut ($x.Message + $TqNL) }
  else {
    $mode = 'w'
    if ($append) { $mode = 'a' }
    $f = TqOpen $path $mode
    try { $b = $utf8.GetBytes($x.Message + $TqNL); $f.Write($b, 0, $b.Length) } finally { $f.Dispose() }
  }
  TqFail 1
}
function TqStart($stage, [string]$exe, [bool]$stdin) {
  $words = [string[]]@($stage.a)
  $p = New-Object System.Diagnostics.Process
  $s = $p.StartInfo
  $s.UseShellExecute = $false
  $s.CreateNoWindow = $true
  $s.WorkingDirectory = $PWD.ProviderPath
  $s.FileName = $exe
  $argv = @(for ($i = 1; $i -lt $words.Length; $i++) {
    '"' + ($words[$i] -replace '(\\*)"','$1$1\"' -replace '(\\+)$','$1$1') + '"'
  })
  if ($stage.v) { foreach ($k in $stage.v.Keys) { $s.EnvironmentVariables[$k] = [string]$stage.v[$k] } }
  if ($exe -match '\.(bat|cmd)$') {
    $s.FileName = $env:ComSpec
    $s.EnvironmentVariables['__TORQUE_EXE'] = $exe
    $refs = for ($i = 0; $i -lt $argv.Count; $i++) {
      $s.EnvironmentVariables["__TORQUE_ARG$i"] = $argv[$i]
      "!__TORQUE_ARG$i!"
    }
    $s.Arguments = '/d /v:on /s /c ""!__TORQUE_EXE!" ' + ($refs -join ' ') + '"'
  } else { $s.Arguments = $argv -join ' ' }
  $s.RedirectStandardInput = $stdin
  $s.RedirectStandardOutput = $true
  $s.RedirectStandardError = $true
  [void]$p.Start()
  $p
}
# stages: @{ a = argv; v = environment; e = stderr file; ea = append; m = 2>&1 }.
# data is text and from is a list of files for the first program's input; with
# no stages they are copied to the destination.
function TqRun([object[]]$stages, $data, $from, $to, [bool]$append, [bool]$capture) {
  $open = New-Object Collections.ArrayList
  $procs = New-Object Collections.ArrayList
  $code = 0
  try {
    $sources = @()
    if ($null -ne $from) { $sources = @(foreach ($path in $from) { $f = TqOpen $path 'r'; [void]$open.Add($f); $f }) }
    if ($null -ne $to) {
      $mode = 'w'
      if ($append) { $mode = 'a' }
      $sink = TqOpen $to $mode
      [void]$open.Add($sink)
    } elseif ($capture) { $sink = New-Object IO.MemoryStream }
    else { $sink = $TqStdout }
    $n = $stages.Count
    if ($n -eq 0) {
      if ($null -ne $data) { $b = $utf8.GetBytes([string]$data); $sink.Write($b, 0, $b.Length) }
      foreach ($f in $sources) { $f.CopyTo($sink) }
      $sink.Flush()
    } else {
      $feed = ($null -ne $data) -or ($sources.Count -gt 0)
      # Resolve every program before starting any, so a typo runs nothing.
      $exes = @(foreach ($st in $stages) {
        $exe = TqFind $st.a[0] $st.v
        if (!$exe) {
          # A shell writes this to the program's stderr, so 2> silences it.
          if ($null -eq $st.e) { [Console]::Error.WriteLine('torque: ' + $st.a[0] + ': command not found') }
          TqFail 127
        }
        $exe
      })
      for ($i = 0; $i -lt $n; $i++) { [void]$procs.Add((TqStart $stages[$i] $exes[$i] ($feed -or $i -gt 0))) }
      $outs = New-Object Collections.ArrayList
      $errs = New-Object Collections.ArrayList
      for ($i = 0; $i -lt $n; $i++) {
        $st = $stages[$i]
        $dest = $sink
        if ($i -lt $n - 1) { $dest = $procs[$i + 1].StandardInput.BaseStream }
        if ($st.m) { $dest = [IO.Stream]::Synchronized($dest); $edest = $dest }
        elseif ($null -ne $st.e) {
          $mode = 'w'
          if ($st.ea) { $mode = 'a' }
          $edest = TqOpen $st.e $mode
          [void]$open.Add($edest)
        } else { $edest = $TqStderr }
        [void]$outs.Add($procs[$i].StandardOutput.BaseStream.CopyToAsync($dest))
        [void]$errs.Add($procs[$i].StandardError.BaseStream.CopyToAsync($edest))
      }
      if ($feed) {
        # Close the raw stream: the StreamWriter around it may append a byte order mark.
        $stdin = $procs[0].StandardInput.BaseStream
        try {
          if ($null -ne $data) { $b = $utf8.GetBytes([string]$data); $stdin.Write($b, 0, $b.Length) }
          foreach ($f in $sources) { $f.CopyTo($stdin) }
          $stdin.Flush()
        } catch { }
        try { $stdin.Close() } catch { }
      }
      $cut = New-Object bool[] $n
      for ($i = 0; $i -lt $n; $i++) {
        try { $outs[$i].Wait() } catch { $cut[$i] = $true }
        if ($stages[$i].m) { try { $errs[$i].Wait() } catch { } }
        if ($i -lt $n - 1) {
          try { $procs[$i + 1].StandardInput.BaseStream.Close() } catch { }
          # A writer whose reader has left must see a closed pipe, not block forever.
          try { $procs[$i].StandardOutput.BaseStream.Close() } catch { }
        }
      }
      for ($i = 0; $i -lt $n; $i++) {
        $procs[$i].WaitForExit()
        try { $errs[$i].Wait() } catch { }
        $exit = $procs[$i].ExitCode
        # Being cut short by a reader that stopped (git log | head) is not a failure.
        if ($exit -ne 0 -and !($cut[$i] -and $i -lt $n - 1)) { $code = $exit }
      }
    }
  } finally {
    foreach ($p in $procs) { try { if (!$p.HasExited) { $p.Kill() } } catch { }; $p.Dispose() }
    foreach ($f in $open) { $f.Dispose() }
  }
  if ($code -ne 0) { TqFail $code }
  # A substitution must not evaluate its parent with partial output on failure.
  if ($capture) {
    if ($sink -is [IO.MemoryStream]) { $utf8.GetString($sink.ToArray()).TrimEnd([char[]]@(13, 10)) } else { '' }
  }
}`,
  which: String.raw`function TqWhich([string]$name) { $exe = TqFind $name $null; if (!$exe) { TqFail 1 }; $exe + $TqNL }`,
  // Parts are text, or @{ r = regex; t = source } for a wildcard. Like a shell:
  // sorted, dot files only when asked for, and the word itself when nothing matches.
  glob: String.raw`function TqGlob([object[]]$parts) {
  $literal = ''
  $segs = New-Object Collections.ArrayList
  $seg = @{ rx = ''; lit = ''; wild = $false; first = $null; sep = '' }
  foreach ($part in $parts) {
    if ($part -is [hashtable]) {
      if ($null -eq $seg.first) { $seg.first = '*' }
      $seg.rx += $part.r
      $seg.wild = $true
      $literal += $part.t
      continue
    }
    $literal += [string]$part
    foreach ($c in ([string]$part).ToCharArray()) {
      if ($c -eq '/' -or ($TqWin -and $c -eq '\')) {
        $seg.sep = [string]$c
        [void]$segs.Add($seg)
        $seg = @{ rx = ''; lit = ''; wild = $false; first = $null; sep = '' }
      } else {
        if ($null -eq $seg.first) { $seg.first = [string]$c }
        $seg.rx += [regex]::Escape([string]$c)
        $seg.lit += $c
      }
    }
  }
  [void]$segs.Add($seg)
  $opts = [Text.RegularExpressions.RegexOptions]::None
  if ($TqWin) { $opts = [Text.RegularExpressions.RegexOptions]::IgnoreCase }
  $bases = @('')
  foreach ($seg in $segs) {
    $next = New-Object Collections.ArrayList
    foreach ($base in $bases) {
      if (!$seg.wild) { [void]$next.Add($base + $seg.lit + $seg.sep); continue }
      $rx = New-Object Text.RegularExpressions.Regex -ArgumentList ('^' + $seg.rx + '$'), $opts
      $dir = '.'
      if ($base) { $dir = $base }
      try { $entries = [IO.Directory]::GetFileSystemEntries($dir) } catch { continue }
      foreach ($entry in $entries) {
        $name = [IO.Path]::GetFileName($entry)
        if (($seg.first -eq '.' -or !$name.StartsWith('.')) -and $rx.IsMatch($name) -and ($seg.sep -eq '' -or [IO.Directory]::Exists($entry))) { [void]$next.Add($base + $name + $seg.sep) }
      }
    }
    $bases = $next
  }
  $found = [string[]]@(foreach ($b in $bases) { try { if ([IO.File]::Exists($b) -or [IO.Directory]::Exists($b)) { $b } } catch { } })
  if ($found.Count -eq 0) { return $literal }
  [Array]::Sort($found, [StringComparer]::Ordinal)
  $found
}`,
  ls: String.raw`function TqLs([string[]]$paths, [bool]$all) {
  if ($paths.Count -eq 0) { $paths = @('.') }
  $files = New-Object Collections.ArrayList
  $dirs = New-Object Collections.ArrayList
  foreach ($p in $paths) {
    if ([IO.Directory]::Exists($p)) { [void]$dirs.Add($p) }
    elseif ([IO.File]::Exists($p)) { [void]$files.Add($p) }
    else { throw ('ls: ' + $p + ': No such file or directory') }
  }
  $text = New-Object Text.StringBuilder
  $names = [string[]]@($files)
  [Array]::Sort($names, [StringComparer]::Ordinal)
  foreach ($n in $names) { [void]$text.Append($n + $TqNL) }
  $names = [string[]]@($dirs)
  [Array]::Sort($names, [StringComparer]::Ordinal)
  foreach ($d in $names) {
    if ($paths.Count -gt 1) {
      if ($text.Length -gt 0) { [void]$text.Append($TqNL) }
      [void]$text.Append($d + ':' + $TqNL)
    }
    $entries = [string[]]@(foreach ($e in [IO.Directory]::GetFileSystemEntries($d)) { [IO.Path]::GetFileName($e) })
    [Array]::Sort($entries, [StringComparer]::Ordinal)
    foreach ($n in $entries) {
      if ($all -or !$n.StartsWith('.')) {
        $slash = ''
        if ([IO.Directory]::Exists([IO.Path]::Combine($d, $n))) { $slash = '/' }
        [void]$text.Append($n + $slash + $TqNL)
      }
    }
  }
  $text.ToString()
}`,
  env: String.raw`function TqEnv {
  $vars = [Environment]::GetEnvironmentVariables()
  $names = [string[]]@($vars.Keys)
  [Array]::Sort($names, [StringComparer]::Ordinal)
  -join @(foreach ($n in $names) { $n + '=' + $vars[$n] + $TqNL })
}`,
  // PowerShell turns an overflowing [long] into a double; a shell wraps at 64 bits.
  math: String.raw`$TqWrap = [bigint]::Pow(2, 64)
function TqNum([string]$name) {
  $v = [Environment]::GetEnvironmentVariable($name)
  if ([string]::IsNullOrEmpty($v)) { return [bigint]0 }
  if ($v -notmatch '^-?(0|[1-9][0-9]*)$') { throw ('torque: ' + $name + ' is not an integer') }
  [bigint]::Parse($v)
}
function TqMath([string]$op, [bigint]$a, [bigint]$b) {
  $r = switch -CaseSensitive ($op) {
    '+' { [bigint]::Add($a, $b) }
    '-' { [bigint]::Subtract($a, $b) }
    '*' { [bigint]::Multiply($a, $b) }
    '/' { if ($b.IsZero) { throw 'torque: division by zero' }; [bigint]::Divide($a, $b) }
    '%' { if ($b.IsZero) { throw 'torque: division by zero' }; [bigint]::Remainder($a, $b) }
    '**' { if ($b.Sign -lt 0) { throw 'torque: exponent less than 0' }; [bigint]::ModPow($a, $b, $TqWrap) }
    '<' { [int]([bigint]::Compare($a, $b) -lt 0) }
    '<=' { [int]([bigint]::Compare($a, $b) -le 0) }
    '>' { [int]([bigint]::Compare($a, $b) -gt 0) }
    '>=' { [int]([bigint]::Compare($a, $b) -ge 0) }
    '==' { [int]([bigint]::Compare($a, $b) -eq 0) }
    '!=' { [int]([bigint]::Compare($a, $b) -ne 0) }
  }
  $r = [bigint]::Remainder([bigint]$r, $TqWrap)
  $half = [bigint]::Divide($TqWrap, 2)
  if ([bigint]::Compare($r, $half) -ge 0) { $r = [bigint]::Subtract($r, $TqWrap) }
  elseif ([bigint]::Compare($r, [bigint]::Negate($half)) -lt 0) { $r = [bigint]::Add($r, $TqWrap) }
  [long]::Parse($r.ToString())
}`,
  test: String.raw`function TqTest([string]$op, [string]$a, [string]$b) {
  switch -CaseSensitive ($op) {
    '-e' { return [IO.File]::Exists($a) -or [IO.Directory]::Exists($a) }
    '-f' { return [IO.File]::Exists($a) }
    '-d' { return [IO.Directory]::Exists($a) }
    '-s' { return [IO.Directory]::Exists($a) -or ([IO.File]::Exists($a) -and (New-Object IO.FileInfo $a).Length -gt 0) }
    '-n' { return $a.Length -gt 0 }
    '-z' { return $a.Length -eq 0 }
    '=' { return $a -ceq $b }
    '!=' { return $a -cne $b }
  }
  $x = [long]$a
  $y = [long]$b
  switch -CaseSensitive ($op) {
    '-eq' { return $x -eq $y }
    '-ne' { return $x -ne $y }
    '-lt' { return $x -lt $y }
    '-le' { return $x -le $y }
    '-gt' { return $x -gt $y }
    '-ge' { return $x -ge $y }
  }
}`,
  // One for item per line of a command's output; variables are never split into words.
  lines: String.raw`function TqLines([string]$text) { foreach ($line in ($text -split '\r?\n')) { if ($line) { $line } } }`,
  // %ROOT%: the worktree or checkout this script started in, else its directory.
  root: String.raw`$TqRoot = $env:TORQUE_ROOT
if (!$TqRoot) { try { $TqRoot = TqRun @(@{ a = @('git', 'rev-parse', '--show-toplevel'); e = 'NUL' }) $null $null $null $false $true } catch { $TqRoot = '' } }
if (!$TqRoot) { $TqRoot = $PWD.ProviderPath }
$TqRoot = ([string]$TqRoot).Replace('/', $TqSep)`,
}
type Chunk = keyof typeof chunks

const globbed = (word: Word) => word.some((part) => typeof part === 'object' && 'glob' in part)
function lined([only]: Word) {
  return typeof only === 'object' && 'capture' in only && !!only.lines
}
const indent = (code: string) => code.replace(/^/gm, '  ')
/** `head { code }`, on one line when the code is. */
const braced = (head: string, code: string) =>
  code.includes('\n') ? `${head} {\n${indent(code)}\n}` : `${head} { ${code} }`
/** Run `code`; `ok` follows it, and `failed` sees what it threw. Both assign at
 * the end, after anything nested has finished using the same variables. */
const attempt = (code: string, ok: string, failed: string) =>
  code.includes('\n') ? `try {\n${indent(code)}\n  ${ok}\n} catch { ${failed} }` : `try { ${code}; ${ok} } catch { ${failed} }`

function quote(text: string) {
  // Smart apostrophes are also string delimiters in PowerShell, and a raw line
  // break would be rewritten when the script is embedded in a batch file.
  const body = text.replaceAll("'", "''")
  if (!/[\n\u2018-\u201b]/.test(body)) return `'${body}'`
  return `('${body.replace(/[\n\u2018-\u201b]/g, (q) => `' + [char]${q.charCodeAt(0)} + '`)}')`
}

function pattern(glob: string) {
  if (glob[0] === '*') return '.*'
  if (glob === '?') return '.'
  const negated = glob[1] === '!' || glob[1] === '^'
  return `[${negated ? '^' : ''}${glob.slice(negated ? 2 : 1, -1).replace(/[\\[\]^]/g, '\\$&')}]`
}

export class PowerShell {
  private needs = new Set<Chunk>()
  private sequence = 0
  private root?: string

  /** `root` pins %ROOT%; otherwise the script finds it when it starts. */
  constructor(root?: string) {
    this.root = root
  }

  /** A string-valued expression that is also a valid command argument. */
  private word(parts: Word): string {
    const values = parts.map((part) => {
      if (typeof part === 'string') return quote(part)
      if ('variable' in part) {
        if (part.variable === 'HOME') return '$HOME'
        if (part.variable === 'PWD') return '$PWD.ProviderPath'
        return `(Get-Item -LiteralPath 'Env:${part.variable}').Value`
      }
      if ('glob' in part) return quote(part.glob)
      if ('sep' in part) return '$TqSep'
      if ('math' in part) return `([string]${this.math(part.math)})`
      if ('root' in part) {
        this.needs.add('root')
        return '$TqRoot'
      }
      return `$(${this.pipeline(part.capture, true)})`
    })
    return values.length === 1 ? values[0] : `(${values.join(' + ')})`
  }

  private math(expr: Expr): string {
    this.needs.add('math')
    if ('n' in expr) return expr.n
    if ('v' in expr) return `(TqNum '${expr.v}')`
    if (!expr.b) return `(TqMath '-' 0 ${this.math(expr.a)})`
    return `(TqMath '${expr.op}' ${this.math(expr.a)} ${this.math(expr.b)})`
  }

  /** An array of strings; unquoted wildcards expand in place. */
  private list(words: Word[]): string {
    if (!words.some(globbed) && !words.some(lined)) return `@(${words.map((word) => this.word(word)).join(', ')})`
    const items = words.map((word) => {
      if (lined(word)) {
        this.needs.add('lines')
        return `TqLines ${this.word(word)}`
      }
      if (!globbed(word)) return this.word(word)
      this.needs.add('glob')
      const parts = word.map((part) =>
        typeof part === 'object' && 'glob' in part
          ? `@{ r = ${quote(pattern(part.glob))}; t = ${quote(part.glob)} }`
          : this.word([part])
      )
      return `TqGlob @(${parts.join(', ')})`
    })
    return `@(${items.join('; ')})`
  }

  /** The text a built-in prints, as an expression. */
  private text(command: Command): string {
    const { op, args, flags } = command
    switch (op) {
      case 'echo':
        return `((${this.list(args)} -join ' ')${flags ? '' : ' + $TqNL'})`
      case 'pwd':
        return '($PWD.ProviderPath + $TqNL)'
      case 'ls':
        this.needs.add('ls')
        return `(TqLs ${this.list(args)} $${!!flags})`
      case 'which':
        this.needs.add('run').add('which')
        return `(TqWhich ${this.word(args[0])})`
      case 'env':
        this.needs.add('env')
        return '(TqEnv)'
      default:
        throw new Error(`Unknown action ${op}`)
    }
  }

  /** `test`, `[ … ]` and `[[ … ]]` as a boolean expression. */
  private check(command: Command): string {
    if (command.op === 'cond')
      return command.any!.map((group) => `(${group.map((term) => `(${this.check(term)})`).join(' -and ')})`).join(' -or ')
    this.needs.add('test')
    const call = `TqTest '${command.key}'${command.args.map((arg) => ` ${this.word(arg)}`).join('')}`
    return command.flags ? `!(${call})` : call
  }

  /** A built-in that prints nothing, as statements. */
  private act(command: Command): string {
    const { op, args, key, flags } = command
    const words = args.map((arg) => this.word(arg))
    const [a, b] = words
    const each = (body: string) => `foreach ($path in ${this.list(args)}) { ${body} }`
    const into = (verb: string, move: string) =>
      `$all = ${this.list(args)}; $dst = $all[-1]; if ($all.Count -gt 2 -and ![IO.Directory]::Exists($dst)) { throw '${verb}: target is not a directory' }; foreach ($path in $all[0..($all.Count - 2)]) { ${move} }`
    switch (op) {
      case 'assign':
        return command.env!.map(([name, value]) => `$env:${name} = ${this.word(value)}`).join('; ')
      case 'unset':
        return `$env:${key} = $null`
      case 'exit':
        return `exit ${key}`
      case 'cd':
        return `Set-Location -LiteralPath ${a}; [Environment]::CurrentDirectory = $PWD.ProviderPath`
      case 'mkdir':
        return each(
          (flags
            ? ''
            : `if (Test-Path -LiteralPath $path) { throw 'Path already exists' }; if (![IO.Directory]::GetParent($path).Exists) { throw 'Missing parent directory; use mkdir -p' }; `) +
            '[void][IO.Directory]::CreateDirectory($path)'
        )
      case 'touch':
        return each(
          `[IO.File]::Open($path, 'OpenOrCreate').Dispose(); [IO.File]::SetLastWriteTimeUtc($path, [DateTime]::UtcNow)`
        )
      case 'write':
      case 'append':
        return `[IO.File]::${op === 'write' ? 'Write' : 'Append'}AllText(${a}, ${b} + [char]10, $utf8)`
      case 'mv':
        return into('mv', 'Move-Item -Force -LiteralPath $path -Destination $dst')
      case 'cp':
        return into(
          'cp',
          `${flags ? '' : `if ([IO.Directory]::Exists($path)) { throw 'Directory copy requires -r' }; `}Copy-Item${flags ? ' -Recurse' : ''} -Force -LiteralPath $path -Destination $dst`
        )
      case 'rm': {
        const remove = `Remove-Item -LiteralPath $path${flags.includes('r') ? ' -Recurse' : ''}${flags.includes('f') ? ' -Force' : ''}`
        const body = flags.includes('r')
          ? remove
          : `if ([IO.Directory]::Exists($path)) { throw 'Directory removal requires -r' }; ${remove}`
        return each(flags.includes('f') ? `if (Test-Path -LiteralPath $path) { ${body} }` : body)
      }
      case 'rmdir':
        return each('[IO.Directory]::Delete($path)')
      case 'sleep':
        return `Start-Sleep -Milliseconds ([int]([double]::Parse(${a}, [Globalization.CultureInfo]::InvariantCulture) * 1000))`
      case 'test':
      case 'cond':
        return `if (!(${this.check(command)})) { TqFail 1 }`
      case 'break':
      case 'continue':
        return op
      case 'false':
        return 'TqFail 1'
      case 'true':
      case 'noop':
        return '[void]0'
      default:
        throw new Error(`Unknown action ${op}`)
    }
  }

  private pipeline({ stages, in: input, out }: Pipeline, capture = false): string {
    const [first] = stages
    const program = first.op === 'exec'
    const to = out ? this.word(out.file) : '$null'
    let code: string
    if (program || textual.has(first.op)) {
      const programs = (program ? stages : stages.slice(1)).map((stage) => {
        const env = stage.env?.length
          ? `; v = @{ ${stage.env.map(([name, value]) => `'${name}' = ${this.word(value)}`).join('; ')} }`
          : ''
        const err = stage.merge
          ? '; m = $true'
          : stage.err
            ? `; e = ${this.word(stage.err.file)}; ea = $${stage.err.append}`
            : ''
        return `@{ a = ${this.list(stage.args)}${env}${err} }`
      })
      // `cat` streams its files the same way `< file` does.
      const from = first.op === 'cat' ? this.list(first.args) : input ? `@(${this.word(input)})` : '$null'
      const data = program || first.op === 'cat' ? '$null' : this.text(first)
      if (data !== '$null' && !programs.length && !out && !capture) code = `TqOut ${data}`
      else {
        this.needs.add('run')
        code = `TqRun @(${programs.join(', ')}) ${data} ${from} ${to} $${!!out?.append} $${capture}`
      }
    } else {
      code = this.act(first)
      if (out) {
        // A shell creates the file even though nothing is written to it.
        this.needs.add('run')
        code += `; TqRun @() '' $null ${to} $${out.append} $false`
      }
    }
    if (program || !(first.err || first.merge)) return code
    // A built-in reports failure by throwing; its message is its stderr.
    this.needs.add('run')
    if (!first.err) return `try { ${code} } catch { TqErr $_ ${to} $true }`
    // As in a shell, the file exists afterwards even when nothing went wrong.
    const target = this.word(first.err.file)
    return `$TqE = ${target}; TqRun @() '' $null $TqE $${first.err.append} $false; try { ${code} } catch { TqErr $_ $TqE $true }`
  }

  private body(statements: Statement[]): string {
    return indent(statements.map((statement) => this.statement(statement)).join('\n'))
  }

  /** How to decide a condition: lines to run first, then a boolean expression.
   * Only the last command of a condition decides, as in any shell. */
  private condition(statements: Statement[]): { before: string[]; holds: string } {
    // A test whose operands cannot fail needs no try around it.
    const calm = (term: Command): boolean =>
      term.op === 'cond'
        ? term.any!.every((group) => group.every(calm))
        : term.args.every((arg) => arg.every((part) => typeof part === 'string' || !('math' in part || 'capture' in part)))
    const quick = ({ stages: [command], out, not }: Pipeline) => {
      if (command.err || command.merge || out) return
      if (command.op === 'true' || command.op === 'false') return `$${(command.op === 'true') !== !!not}`
      if ((command.op !== 'test' && command.op !== 'cond') || !calm(command)) return
      return not ? `!(${this.check(command)})` : this.check(command)
    }
    const [{ first, rest }] = statements
    // && and || group from the left in a list.
    const holds =
      statements.length === 1 &&
      rest.reduce(
        (so, { or, pipeline }) => so && quick(pipeline) && `(${so}) ${or ? '-or' : '-and'} (${quick(pipeline)})`,
        quick(first)
      )
    if (holds) return { before: [], holds }
    const quiet = '[void](TqCatch $_)'
    const before = statements.map((statement, i) =>
      i < statements.length - 1
        ? attempt(this.statement(statement), '[void]0', quiet)
        : attempt(this.statement(statement), '$TqC = $true', `${quiet}; $TqC = $false`)
    )
    return { before, holds: '$TqC' }
  }

  private branch([arm, ...more]: Arm[], otherwise?: Statement[]): string[] {
    const { before, holds } = this.condition(arm.test)
    const lines = [...before, `if (${holds}) {`, this.body(arm.body)]
    if (more.length) lines.push('} else {', indent(this.branch(more, otherwise).join('\n')), '}')
    else if (otherwise) lines.push('} else {', this.body(otherwise), '}')
    else lines.push('}')
    return lines
  }

  /** `if`, `while`, `until` and `for`. A failure in a body is a throw, so it
   * ends the script unless an enclosing `||`, `!` or condition catches it. */
  private block({ stages: [command], out }: Pipeline): string {
    let lines: string[]
    switch (command.op) {
      case 'if':
        lines = this.branch(command.arms!, command.body)
        break
      case 'while': {
        const [arm] = command.arms!
        const until = command.flags === 'u'
        const { before, holds } = this.condition(arm.test)
        lines = before.length
          ? ['while ($true) {', ...before.map(indent), `  if (${until ? '' : '!'}$TqC) { break }`, this.body(arm.body), '}']
          : [`while (${until ? `!(${holds})` : holds}) {`, this.body(arm.body), '}']
        break
      }
      case 'for':
        lines = [
          `foreach ($TqI in ${this.list(command.args)}) {`,
          `  $env:${command.key} = $TqI`,
          this.body(command.body!),
          '}',
        ]
        break
      case 'count': {
        const { init, test, step } = command.count!
        const assign = (pair?: [string, Expr]) => (pair ? `$env:${pair[0]} = [string]${this.math(pair[1])}` : '')
        const bound = test ? `${this.math(test)} -ne 0` : ''
        lines = [`for (${assign(init)}; ${bound}; ${assign(step)}) {`, this.body(command.body!), '}']
        break
      }
      default:
        throw new Error(`Unknown action ${command.op}`)
    }
    if (!out) return lines.join('\n')
    // Everything the body prints goes through $TqStdout, programs included.
    this.needs.add('run')
    const saved = `$TqO${this.sequence++}`
    return [
      `${saved} = $TqStdout; $TqStdout = TqOpen ${this.word(out.file)} '${out.append ? 'a' : 'w'}'`,
      'try {',
      indent(lines.join('\n')),
      `} finally { $TqStdout.Dispose(); $TqStdout = ${saved} }`,
    ].join('\n')
  }

  /** One pipeline, with its `!` if it has one. */
  private unit(part: Pipeline): string {
    const code = compound.test(part.stages[0].op) ? this.block(part) : this.pipeline(part)
    if (!part.not) return code
    return `${attempt(code, '$TqN = 0', '$TqN = TqCatch $_')}\nif ($TqN -eq 0) { TqFail 1 }`
  }

  statement({ first, rest }: Statement): string {
    if (!rest.length) return this.unit(first)
    const run = (part: Pipeline) => attempt(this.unit(part), '$TqS = 0', '$TqS = TqCatch $_')
    return [
      run(first),
      ...rest.map(({ or, pipeline }) => braced(`if ($TqS ${or ? '-ne' : '-eq'} 0)`, run(pipeline))),
      'if ($TqS -ne 0) { TqFail $TqS }',
    ].join('\n')
  }

  script(body: string): string {
    const pinned = this.needs.has('root') && this.root !== undefined
    if (this.needs.has('root') && !pinned) this.needs.add('run')
    const order: Chunk[] = ['run', 'which', 'glob', 'ls', 'env', 'math', 'test', 'lines', 'root']
    const runtime = order
      .filter((name) => this.needs.has(name))
      .map((name) => (name === 'root' && pinned ? `$TqRoot = ${quote(this.root!)}` : chunks[name]))
    return `${[core, ...runtime].join('\n')}\ntry {\n${body}\n} catch { exit (TqCatch $_) }\nexit 0\n`
  }
}
