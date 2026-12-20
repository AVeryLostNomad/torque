import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { compile, language, plan, run, skill, type Options, type Shell } from './index.ts'
import { dialect } from './native.ts'

const windows = process.platform === 'win32'
let cwd: string
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'torque test ü '))
})
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

async function execute(script: string, shell?: Shell, env?: Record<string, string>, at = cwd, options?: Options) {
  let text = ''
  const status = await run(
    script,
    at,
    (chunk) => {
      text += chunk
    },
    new AbortController().signal,
    shell,
    env,
    options
  )
  return { status, text: text.replaceAll('\r\n', '\n') }
}
const file = (name: string) => readFile(join(cwd, name), 'utf8')
const sorted = (text: string) => text.split('\n').sort()

// Small programs that behave the same on every host.
const upper = `bun -e 'process.stdout.write((await Bun.stdin.text()).toUpperCase())'`
const sort = `bun -e 'console.log((await Bun.stdin.text()).trim().split("\\n").sort().join("\\n"))'`
const both = `bun -e 'console.log("out"); console.error("err")'`
const argv = `bun -e 'console.log(JSON.stringify(process.argv.slice(-4)))'`
const hay = `bun -e 'process.exit((await Bun.stdin.text()).includes("hay") ? 0 : 1)'`

/** A checkout in a folder with a space, a worktree beside it, and a deep folder in each. */
async function checkout() {
  const base = await realpath(cwd)
  const repo = join(base, 'check out')
  const tree = join(base, 'work tree')
  await mkdir(join(repo, 'src', 'deep'), { recursive: true })
  await writeFile(join(repo, 'src', 'a.txt'), 'A\n')
  const git = (...args: string[]) => {
    const done = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
      cwd: repo,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    if (done.exitCode) throw new Error(done.stderr.toString())
  }
  git('init', '-q')
  git('add', '.')
  git('commit', '-q', '-m', 'first')
  git('worktree', 'add', '-q', '--detach', tree)
  return { repo, tree, deep: join(repo, 'src', 'deep') }
}
const gitted = test.skipIf(!Bun.which('git'))

test('syntax errors identify location before any command runs', async () => {
  for (const bad of [
    'echo "open',
    'echo $(pwd',
    'echo ${BAD-}',
    'rm -x thing',
    'rm thing -rf',
    'cd x y',
    'who &',
    'git &&',
    'export VAR=x -p',
    'echo `pwd`',
    'cd )',
    'case x in x) echo;; esac',
    'greet() { echo hi; }',
    'for f in a; do echo $f; done | sort',
    'while read line; do echo $line; done',
    'if true; then echo yes; done',
    'for f in a b',
    'break',
    'for f in a; do break 2; done',
    'if [[ $f == *.ts ]]; then echo ts; fi',
    'echo $(if true; then echo yes; fi)',
    'IF EXIST build echo yes',
    'cat <<EOF',
    '(cd sub && ls)',
    'echo $?',
    'Get-ChildItem -Recurse',
    'echo %USERPROFILE%',
    'echo $((N++))',
    'a 2>&1 > file',
    'dir /b',
    'echo x | mkdir y',
  ]) {
    expect(() => compile(`touch marker\n${bad}`, 'bash')).toThrow(/^Script 2:\d+: /)
  }
  expect(() => compile('echo ok\nwrite file "private-value', 'cmd')).toThrow(
    /^Script 2:\d+: unterminated double quote$/
  )
  await expect(execute('touch marker\n&&', 'bash')).rejects.toThrow('expected a command')
  expect(await Bun.file(join(cwd, 'marker')).exists()).toBe(false)
})

for (const shell of ['bash', 'powershell', 'cmd'] as const) {
  const available =
    shell === 'bash' ? !!Bun.which('bash') : windows || (shell === 'powershell' && !!Bun.which('pwsh'))
  const each = (name: string, body: () => Promise<void>, skip = !available) =>
    test.skipIf(skip)(`${shell} ${name}`, body, 30000)
  each.git = (name: string, body: () => Promise<void>) => each(name, body, !available || !Bun.which('git'))

  each('preserves data and cwd across commands and substitutions', async () => {
    const result = await execute(
      `
      # spaces and CRLF
      export DIR="two words" && # comment
      mkdir -p "$DIR/sub" && cd "$DIR"
      write sub/a.txt "$(echo "$VALUE")"
      append sub/a.txt '$(exit 5) # literal'
      cp sub/a.txt "sub/b file" && mv "sub/b file" sub/c.txt
      cat sub/c.txt
      rm -rf sub
      touch done
      echo \\#tag hello\\ world "a'b" \${DIR}
    `.replaceAll('\n', '\r\n'),
      shell,
      { VALUE: `ü & 100% ! ' " $PWD * ;` }
    )
    expect(result).toEqual({
      status: 0,
      text: `ü & 100% ! ' " $PWD * ;\n$(exit 5) # literal\n#tag hello world a'b two words\n`,
    })
    expect(await file('two words/done')).toBe('')
    expect(await Bun.file(join(cwd, 'two words', 'sub', 'c.txt')).exists()).toBe(false)
  })

  each('preserves native argument boundaries and substitution status', async () => {
    const result = await execute(
      `bun -e 'console.log(JSON.stringify(process.argv.slice(-4)))' '' "a b" 'C:\\dir\\' "$DATA"`,
      shell,
      { DATA: `we’re "quoted" & !100%` }
    )
    expect(result.status).toBe(0)
    expect(JSON.parse(result.text)).toEqual(['', 'a b', 'C:\\dir\\', `we’re "quoted" & !100%`])
    expect(await execute(`echo $(bun -e 'process.exit(14)') && echo unexpected`, shell)).toEqual({
      status: 14,
      text: '',
    })
    const partial = await execute(`write marker "$(bun -e 'console.log(42); process.exit(19)')"`, shell)
    expect(partial).toEqual({ status: 19, text: '' })
    expect(await Bun.file(join(cwd, 'marker')).exists()).toBe(false)
    expect(await execute(`write lines.txt "first\nsecond"\ncat lines.txt`, shell)).toEqual({
      status: 0,
      text: 'first\nsecond\n',
    })
  })

  each('stops on failure across &&, ; and newlines', async () => {
    const result = await execute(`echo before && exit 37\necho after`, shell)
    expect(result).toEqual({ status: 37, text: 'before\n' })
    const missing = await execute('cd missing && touch marker', shell)
    expect(missing.status).not.toBe(0)
    expect(await Bun.file(join(cwd, 'marker')).exists()).toBe(false)
    expect(await execute(`echo one; bun -e 'process.exit(5)'; echo two`, shell)).toEqual({ status: 5, text: 'one\n' })
  })

  each('evaluates 64-bit integer arithmetic', async () => {
    const result = await execute(
      `N=3
      N=$((N + 1))
      echo "total $((N*2))" $((2**10)) $((-7/2)) $((-7%3)) $(( (1+2)*3 )) $((N>3)) $((N==5)) $((MISSING+1)) $(($N - 10))
      echo $((9223372036854775807 + 1)) $((2 ** 3 ** 2)) $((-2 ** 2)) $((1 <= 1 != 0))`,
      shell
    )
    expect(result).toEqual({ status: 0, text: 'total 8 1024 -3 -1 9 1 0 1 -6\n-9223372036854775808 512 4 1\n' })
    const zero = await execute(`Z=0\necho $((5 / Z))\necho unreachable`, shell)
    expect(zero.status).not.toBe(0)
    expect(zero.text).toContain('division by zero')
    expect(zero.text).not.toContain('unreachable')
    const fraction = await execute(`V=1.5\necho $((V + 1))\necho unreachable`, shell)
    expect(fraction.status).not.toBe(0)
    expect(fraction.text).toContain('V is not an integer')
    expect(fraction.text).not.toContain('unreachable')
  })

  each('runs the right of || only after a failure, which it then handles', async () => {
    const result = await execute(
      `false || echo handled; echo next
      true || echo skipped
      false && echo no || echo recovered
      cd missing 2> /dev/null || mkdir missing
      cd missing && touch inside && cd ..
      bun -e 'process.exit(3)' || exit 9
      echo unreachable`,
      shell
    )
    expect(result).toEqual({ status: 9, text: 'handled\nnext\nrecovered\n' })
    expect(await file('missing/inside')).toBe('')
    expect(await execute(`bun -e 'process.exit(3)' || false\necho unreachable`, shell)).toEqual({ status: 1, text: '' })
  })

  each('connects pipelines and fails when any program in one fails', async () => {
    const result = await execute(
      `echo hello world | ${upper}
      write names.txt b && append names.txt a
      cat names.txt | ${sort} | ${upper}
      echo "$(echo captured | ${upper})!"
      echo piped | cat | cat > copy.txt
      echo last | bun -e 'process.exit(6)'
      echo unreachable`,
      shell
    )
    expect(result).toEqual({ status: 6, text: 'HELLO WORLD\nA\nB\nCAPTURED!\n' })
    expect(await file('copy.txt')).toBe('piped\n')
    const left = await execute(`bun -e 'console.log(1); process.exit(4)' | ${upper}\necho unreachable`, shell)
    expect(left).toEqual({ status: 4, text: '1\n' })
    expect(await execute(`echo "$(bun -e 'process.exit(4)' | ${upper})"\necho unreachable`, shell)).toEqual({
      status: 4,
      text: '',
    })
  })

  each('redirects output, errors and input, with a null device on every host', async () => {
    const result = await execute(
      `${both} > o.txt 2> e.txt
      ${both} >> o.txt 2>> e.txt
      ${both} > both.txt 2>&1
      ${both} &> all.txt
      ${both} 2> /dev/null > NUL
      ${both} 2>&1 | ${upper}
      ${upper} < o.txt
      echo built-in > b.txt; echo more >> b.txt
      rm missing 2> /dev/null || echo gone`,
      shell
    )
    expect(result.status).toBe(0)
    expect(sorted(result.text)).toEqual(['', 'ERR', 'OUT', 'OUT', 'OUT', 'gone'])
    expect(result.text.endsWith('OUT\nOUT\ngone\n')).toBe(true)
    expect(await file('o.txt')).toBe('out\nout\n')
    expect(await file('e.txt')).toBe('err\nerr\n')
    expect(sorted(await file('both.txt'))).toEqual(['', 'err', 'out'])
    expect(sorted(await file('all.txt'))).toEqual(['', 'err', 'out'])
    expect(await file('b.txt')).toBe('built-in\nmore\n')
    expect((await readdir(cwd)).sort()).toEqual(['all.txt', 'b.txt', 'both.txt', 'e.txt', 'o.txt'])
  })

  each('scopes NAME=value to one program', async () => {
    const result = await execute(
      `SCOPED=bar OTHER="two words" bun -e 'console.log(process.env.SCOPED, process.env.OTHER)'
      bun -e 'console.log(process.env.SCOPED ?? "unset")'
      env SCOPED=baz bun -e 'console.log(process.env.SCOPED)'`,
      shell
    )
    expect(result).toEqual({ status: 0, text: 'bar two words\nunset\nbaz\n' })
  })

  each('expands ~, wildcards, brace lists and backslash paths only when unquoted', async () => {
    const tool = join(cwd, 'tools', windows ? 'hello.cmd' : 'hello')
    await mkdir(join(cwd, 'tools'))
    await writeFile(tool, windows ? '@echo hello %1\r\n' : '#!/bin/sh\necho "hello $1"\n')
    await chmod(tool, 0o755)
    const result = await execute(
      `touch b.ts a.ts c.txt .hidden.ts && mkdir sub && touch sub/d.ts
      echo *.ts
      echo "*.ts" '*.ts' \\*.ts *.zz
      echo sub/*.ts ?.txt [ab].ts [!ab].ts .h*
      P='*.ts'
      echo $P
      ${argv} *.ts "a b" *.none
      echo ~ ~/x "~" a~
      mkdir -p src\\app && write src\\app\\main.rs hi && cat .\\src\\app\\main.rs
      echo "src\\app" 'src\\app' src\\app\\*.rs
      echo {a,b}{1,2} x{1..3} "{a,b}"
      .\\tools\\hello there && tools/hello again`,
      shell
    )
    const home = homedir()
    expect(result).toEqual({
      status: 0,
      text: [
        'a.ts b.ts',
        '*.ts *.ts *.ts *.zz',
        'sub/d.ts c.txt a.ts b.ts [!ab].ts .hidden.ts',
        '*.ts',
        '["a.ts","b.ts","a b","*.none"]',
        `${home} ${home}/x ~ a~`,
        'hi',
        `src\\app src\\app src${sep}app${sep}main.rs`,
        'a1 a2 b1 b2 x1 x2 x3 {a,b}',
        'hello there',
        'hello again',
        '',
      ].join('\n'),
    })
  })

  each('provides ls, which, sleep, true, false, env and test', async () => {
    const result = await execute(
      `mkdir -p zdir adir && touch b.txt .dot adir/inner
      ls
      ls adir
      ls -a
      dir
      test -f "$(which bun)" && test -f "$(command -v bun)" && echo found
      which torque-no-such-program || echo none
      sleep 0.05
      true && echo yes
      false || echo no
      test -e b.txt && test -f b.txt && test -d adir && echo all
      test -f adir || echo "not a file"
      test -d b.txt || echo "not a dir"
      test -e missing || echo "not there"
      [ -d zdir ] && [ ! -e missing ] && [ "$MARK" = value ] && [ 2 -lt 10 ] && echo brackets
      test 10 -lt 2 || echo numbers
      env > env.txt`,
      shell,
      { MARK: 'value' }
    )
    const listing = 'adir/\nb.txt\nzdir/\n'
    expect(result).toEqual({
      status: 0,
      text: `${listing}inner\n.dot\n${listing}${listing}found\nnone\nyes\nno\nall\nnot a file\nnot a dir\nnot there\nbrackets\nnumbers\n`,
    })
    expect((await file('env.txt')).split(/\r?\n/)).toContain('MARK=value')
    expect((await execute('ls missing\necho unreachable', shell)).status).not.toBe(0)
  })

  each('accepts Windows spellings of the built-ins', async () => {
    const result = await execute(
      `md deep\\er empty
      write a.txt one
      copy a.txt b.txt
      move b.txt c.txt
      ren c.txt d.txt
      type d.txt
      del a.txt
      rd empty
      rmdir deep 2> NUL || echo "not empty"
      rd /s /q deep
      cls
      clear
      set NAME=value
      $env:OTHER = 'two words'
      echo $NAME $env:OTHER
      where torque-no-such-program || echo nowhere
      dir`,
      shell
    )
    expect(result).toEqual({ status: 0, text: 'one\nnot empty\nvalue two words\nnowhere\nd.txt\n' })
  })

  each('takes several paths in mkdir, touch, cp, cat, mv and rm', async () => {
    const result = await execute(
      `mkdir one two
      touch one/1 one/2 x y
      write x X && write y Y
      cp x y one
      cat x y
      mv x y two
      rm one/1 one/2
      ls one two
      cp one/x one/y missing 2> /dev/null || echo "needs a directory"`,
      shell
    )
    expect(result).toEqual({ status: 0, text: 'X\nY\none:\nx\ny\n\ntwo:\nx\ny\nneeds a directory\n' })
    expect((await readdir(cwd)).sort()).toEqual(['one', 'two'])
  })

  each('branches with if, elif and else on any exit status', async () => {
    const result = await execute(
      `write data.txt content && touch empty.txt
      if [ -f data.txt ]; then echo one-line; else echo no; fi
      if [ -d data.txt ]; then
        echo no
      elif [ -s data.txt ] && [ ! -s empty.txt ] && [ ! -e missing ]; then
        echo elif
      else
        echo no
      fi
      if false; then echo no; elif false; then echo no; else echo else; fi
      if ! false; then echo negated; fi
      if echo hay | ${hay}; then echo piped; fi
      if echo straw | ${hay}; then echo no; fi
      if [ "$(echo captured)" = captured ] && [ $((1 + 1)) -eq 2 ]; then echo computed; fi
      if cd missing 2> /dev/null; then echo no; else echo "no dir"; fi
      X=y
      if [[ -f data.txt && $X == y || -d nope ]]; then echo double; fi
      [[ -d nope || -z "" ]] && echo either
      [[ -d nope && -z "" ]] || echo neither
      if true; then if false; then echo no; else echo nested; fi; fi && echo after
      if false; true; then echo "last decides"; fi
      if true && false; then echo no; elif ! true || [ -f data.txt ] && true; then echo "and or"; fi
      i=0; while [ $i -lt 5 ] && [ $i -ne 2 ]; do i=$((i + 1)); done; echo "i=$i"`,
      shell
    )
    expect(result).toEqual({
      status: 0,
      text: 'one-line\nelif\nelse\nnegated\npiped\ncomputed\nno dir\ndouble\neither\nneither\nnested\nafter\nlast decides\nand or\ni=2\n',
    })
    // A test before && asks; a command before && must succeed.
    const guards = await execute(
      `[ -f missing ] && echo no
      [[ -d . ]] && [ -f missing ] && echo no
      ! true && echo no
      which torque-no-such-program > /dev/null && echo no
      for i in 1 2 3 4; do [ $i -eq 2 ] && continue; [ $i -gt 3 ] && break; echo "i$i"; done
      [ -d . ] && echo asked && false && echo unreachable
      echo unreachable`,
      shell
    )
    expect(guards).toEqual({ status: 1, text: 'i1\ni3\nasked\n' })
  })

  each('loops with while, until and for, with break and continue', async () => {
    const result = await execute(
      `i=0; while [ $i -lt 3 ]; do echo "w$i"; i=$((i + 1)); done
      until [ $i -le 1 ]; do i=$((i - 1)); done; echo "i=$i"
      touch b.txt a.txt
      V="two words"
      write list.txt "l1\n\nl 2"
      for x in one "$V" *.txt {1..2} $(cat list.txt) "$(cat list.txt)"; do echo "<$x>"; done
      echo "x=$x"
      for n in {1..6}; do
        if [ $n -eq 2 ]; then continue; fi
        [ $n -le 4 ] || break
        echo "n$n"
      done
      for ((k = 0; k < 6; k += 2)); do [ $k -ne 2 ] || continue; echo "k$k"; done
      for ((;;)); do break; done
      n=0
      while true; do n=$((n + 1)); if [ $n -ge 3 ]; then break; fi; done; echo "n=$n"
      for a in x y; do
        for b in 1 2; do
          [ "$a$b" != y1 ] || continue
          echo "$a$b" >> pairs.txt
          echo hidden
        done
      done > /dev/null
      cat pairs.txt | ${upper}
      for f in a b; do echo $f; bun -e 'console.log("from a program")'; done > out.txt; echo c >> out.txt; cat out.txt
      until [ -f flag ]; do touch flag; done
      for nothing in; do echo no; done
      for none in $(cat flag); do echo no; done`,
      shell
    )
    expect(result).toEqual({
      status: 0,
      text: [
        ...['w0', 'w1', 'w2', 'i=1'],
        ...['<one>', '<two words>', '<a.txt>', '<b.txt>', '<list.txt>', '<1>', '<2>', '<l1>', '<l 2>', '<l1\n\nl 2>'],
        ...['x=l1\n\nl 2', 'n1', 'n3', 'n4', 'k0', 'k4', 'n=3', 'X1', 'X2', 'Y2'],
        ...['a', 'from a program', 'b', 'from a program', 'c', ''],
      ].join('\n'),
    })
  })

  each('ends the script on a failure in a body unless something handles it', async () => {
    const result = await execute(
      `if false; then echo no; fi; while false; do echo no; done; echo "conditions may fail"
      for f in a b; do echo $f; false; echo unreachable; done || echo handled
      if true; then false; echo unreachable; fi || echo caught
      if ! for f in a; do false; echo unreachable; done; then echo "loop failed"; fi
      for f in a b; do if [ $f = a ]; then false; fi || echo "inner $f"; done && echo "loop fine"
      ! false
      for f in a b c; do
        if [ $f = b ]; then bun -e 'process.exit(5)'; fi
        echo "ran $f"
      done
      echo unreachable`,
      shell
    )
    expect(result).toEqual({
      status: 5,
      text: 'conditions may fail\na\nhandled\ncaught\nloop failed\ninner a\nloop fine\nran a\n',
    })
    expect(await execute('n=0\nwhile true; do n=$((n + 1)); [ $n -lt 3 ] || exit 7; done', shell)).toEqual({
      status: 7,
      text: '',
    })
    expect(await execute('! true\necho unreachable', shell)).toEqual({ status: 1, text: '' })
    const counted = await execute('Z=0\nfor ((i = 0; i < 3 / Z; i++)); do echo no; done\necho unreachable', shell)
    expect(counted.status).not.toBe(0)
    expect(counted.text).toContain('division by zero')
    expect(counted.text).not.toContain('unreachable')
  })

  each.git('expands %ROOT% to the checkout root in every position', async () => {
    const { repo, deep } = await checkout()
    const result = await execute(
      `echo %ROOT% "%ROOT%" '%ROOT%' "in %ROOT%/src" %ROOT%\\src --out=%ROOT%\\out
      cd %ROOT% && pwd
      cd "%ROOT%\\src" && cat a.txt > %ROOT%/out.txt && cat < "%ROOT%/out.txt"
      for f in %ROOT%/src/*.txt; do [ -f "$f" ] && [ "$f" = "%ROOT%/src/a.txt" ] && echo found; done
      WHERE=%ROOT%/src
      ${argv} "$WHERE" %ROOT% "$(echo %ROOT%)" '%ROOT%'`,
      shell,
      undefined,
      deep
    )
    expect(result.status).toBe(0)
    const [first, second, third, fourth, fifth] = result.text.split('\n')
    expect(first).toBe(`${repo} ${repo} %ROOT% in ${repo}/src ${repo}${sep}src --out=${repo}${sep}out`)
    expect([second, third, fourth]).toEqual([repo, 'A', 'found'])
    expect(JSON.parse(fifth)).toEqual([`${repo}/src`, repo, repo, '%ROOT%'])
    // An explicit root wins over git.
    const pinned = await execute('cat %ROOT%/a.txt', shell, undefined, deep, { root: join(repo, 'src') })
    expect(pinned).toEqual({ status: 0, text: 'A\n' })
  })
}

const bash = test.skipIf(!Bun.which('bash'))
const posix = test.skipIf(windows || !Bun.which('bash'))
bash('Bash passes distinct literal arguments and propagates nested failures', async () => {
  expect(
    await execute(`printf '<%s>\\n' '' '$HOME' "$DATA" "$(echo $(echo two words))"`, 'bash', { DATA: '$(exit 3) ; *' })
  ).toEqual({ status: 0, text: '<>\n<$HOME>\n<$(exit 3) ; *>\n<two words>\n' })
  const failed = await execute(`echo "ignored $(bash -c 'echo problem >&2; exit 19')" && echo unexpected`, 'bash')
  expect(failed).toEqual({ status: 19, text: 'problem\n' })
})

posix('a reader that stops early does not fail the writer it cut short', async () => {
  expect(await execute('yes | head -2 && echo fine', 'bash')).toEqual({ status: 0, text: 'y\ny\nfine\n' })
})

bash(
  'abort from streaming stderr closes the entire pipeline of descendants',
  async () => {
    for (const [script, shell] of [
      [`bash -c 'sleep 10 & echo ready >&2; wait'`, 'bash'],
      ['sleep 10 &\necho ready >&2\nwait', undefined],
    ] as const) {
      const controller = new AbortController()
      let output = ''
      const status = await run(
        script,
        cwd,
        (text) => {
          output += text
          if (output.includes('ready')) controller.abort()
        },
        controller.signal,
        shell
      )
      expect(output).toContain('ready')
      expect(status).toBe(130)
      expect(await run('touch marker', cwd, () => {}, controller.signal, shell)).toBe(130)
      expect(await Bun.file(join(cwd, 'marker')).exists()).toBe(false)
    }
  },
  6000
)

posix('syntax outside the portable subset runs unchanged in a native shell', async () => {
  expect(await execute('case b in a) echo no;; b) echo matched;; esac')).toEqual({
    status: 0,
    text: 'torque: running with bash (uses a case statement)\nmatched\n',
  })
  expect(await execute('cat <<EOF\nhello $((1 + 1))\nEOF\nexit 7')).toEqual({
    status: 7,
    text: 'torque: running with bash (unsupported operator <<)\nhello 2\n',
  })
  // Explicit targets stay strict: the UI's Translate must not silently run something else.
  await expect(execute('case b in b) echo matched;; esac', 'bash')).rejects.toThrow(
    /^Script 1:1: uses a case statement$/
  )
  // Portable scripts are not announced, loops included.
  expect(await execute('for i in 1 2; do echo $i; done')).toEqual({ status: 0, text: '1\n2\n' })
})

test('a #! line chooses the interpreter and skips translation', async () => {
  expect(await execute('#!/usr/bin/env bun\nconsole.log([1, 2].map((n) => n * 2).join("|"))')).toEqual({
    status: 0,
    text: 'torque: running with bun (named on its #! line)\n2|4\n',
  })
  expect(plan('#!/bin/sh -e\necho portable anyway')).toMatchObject({ mode: 'native', interpreter: 'sh' })
  expect(plan('#!/usr/bin/env torque-engine run\necho hi').mode).toBe('portable')
  const missing = await execute('#!torque-no-such-interpreter\nanything')
  expect(missing.status).toBe(127)
  expect(missing.text).toMatch(/^torque: cannot run this script .*torque-no-such-interpreter is not installed\n$/)
})

test('plan picks a native interpreter by dialect and never throws for syntax', () => {
  const fallback = windows ? 'powershell' : 'bash'
  expect(plan('echo hi && ls *.ts | cat > out.txt')).toMatchObject({ mode: 'portable', interpreter: fallback })
  expect(plan('Get-ChildItem | Where-Object { $_.Length -gt 1 }')).toMatchObject({
    mode: 'native',
    interpreter: windows ? 'powershell' : Bun.which('pwsh') ? 'pwsh' : 'bash',
    reason: 'uses the PowerShell cmdlet Get-ChildItem',
    script: 'Get-ChildItem | Where-Object { $_.Length -gt 1 }',
  })
  expect(plan('@echo off\nif exist build goto done\n:done')).toMatchObject({
    mode: 'native',
    interpreter: windows ? 'cmd' : 'bash',
    reason: 'uses batch syntax',
  })
  expect(plan('greet() { echo "hi $1"; }\ngreet there')).toMatchObject({
    mode: 'native',
    interpreter: windows && !Bun.which('bash') ? fallback : 'bash',
    reason: 'defines a function',
  })
  expect(plan('if [ "$X" -eq 3 ]; then echo three; fi').mode).toBe('portable')
  for (const [source, reason] of [
    ['ls -la', 'unsupported ls flag -la'],
    ['type git', 'uses the shell builtin type'],
    ['sleep 1 &', 'runs a background job with &'],
    ['echo "open', 'unterminated double quote'],
    ['mkdir a/{b,"c d"}', 'unsupported brace expansion'],
    ['for f in *.ts; do echo $f; done | sort', 'cannot read the output of for'],
    ['while read line; do echo $line; done < list.txt', 'uses the shell builtin read'],
    ['if ($x -eq 1) { echo one }', 'uses a subshell'],
    ['for %%f in (*.txt) do echo %%f', 'unsupported for loop'],
    ['if exist build echo yes', 'expected then'],
  ])
    expect(plan(source)).toMatchObject({ mode: 'native', reason })
})

posix('the CLI runs .trs files with arguments', async () => {
  const main = join(import.meta.dir, '..', 'main.ts')
  const cli = async (...args: string[]) => {
    const child = Bun.spawn(['bun', main, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    const [text, status] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return { status, text }
  }
  await writeFile(join(cwd, 'hello.trs'), 'echo "$1-$2" $ARG2 "$ARGS" > said.txt\ncat said.txt\nexit 3\n')
  expect(await cli('run', 'hello.trs', 'one', 'two words')).toEqual({
    status: 3,
    text: 'one-two words two words one two words\n',
  })
  await writeFile(join(cwd, 'native'), 'for a in "$@"; do echo "<$a>"; done\n')
  expect(await cli('run', '-f', 'native', 'x y', 'z')).toEqual({
    status: 0,
    text: 'torque: running with bash (uses the shell variable $@)\n<x y>\n<z>\n',
  })
  expect(await cli('run', 'echo inline $((6 * 7))')).toEqual({ status: 0, text: 'inline 42\n' })
  expect((await cli('compile', '--shell', 'cmd', 'hello.trs')).text).toContain('@echo off')
  expect((await cli('run', '--shell', 'bash', 'case x in x) :;; esac')).status).toBe(1)
}, 20000)

test('PowerShell 5 protects quotes, resolves .cmd applications and checks native status', () => {
  const script = compile(`npm run dev && git add "C:\\a b\\Bob's file.txt" '' "$NAME"`, 'powershell')
  expect(script).toContain(`TqRun @(@{ a = @('npm', 'run', 'dev') }) $null $null $null $false $false`)
  expect(script).toContain(
    `TqRun @(@{ a = @('git', 'add', 'C:\\a b\\Bob''s file.txt', '', (Get-Item -LiteralPath 'Env:NAME').Value) }) $null`
  )
  expect(script).toContain('Get-Command -CommandType Application')
  expect(script).toContain('TqFail $code')
  expect(compile('echo "we’re"', 'powershell')).toContain("'we' + [char]8217 + 're'")
  expect(compile(`touch $(git rev-parse HEAD)`, 'powershell').match(/TqRun @/g)).toHaveLength(1)
  // Nothing newer than Windows PowerShell 5.1 syntax may reach the script.
  const everything = compile(
    `N=$((N ** 2 % 7)) && A=1 prog *.ts "$(cat f | sort)" < in > out 2>&1 || ls -a ~ | sort; test ! -d .\\a\\b
    for f in a $(ls) %ROOT%/*; do if ! [[ -s $f || $f != b ]] && true; then continue; fi; done > log
    until false || [ $((N)) -gt 3 ]; do for ((i = 0; i < 3; i++)); do break; done; done`,
    'powershell'
  )
  expect(everything).not.toMatch(/\?\?|\?\.|&&|\|\||`/)
})

test('PowerShell translates pipes, redirections, wildcards and arithmetic to its runtime', () => {
  const script = compile(`FOO=1 node build.js src\\*.ts 2> err.log | sort >> "out $((N + 1)).txt" || echo failed`, 'powershell')
  expect(script).toContain(
    `TqRun @(@{ a = @('node'; 'build.js'; TqGlob @('src', $TqSep, @{ r = '.*'; t = '*' }, '.ts')); v = @{ 'FOO' = '1' }; e = 'err.log'; ea = $false }, @{ a = @('sort') }) $null $null ('out ' + ([string](TqMath '+' (TqNum 'N') 1)) + '.txt') $true $false`
  )
  expect(script).toContain(
    `if ($TqS -ne 0) { try { TqOut ((@('failed') -join ' ') + $TqNL); $TqS = 0 } catch { $TqS = TqCatch $_ } }`
  )
  expect(compile('echo a > /dev/null', 'powershell')).toContain(`$null '/dev/null' $false $false`)
  expect(compile('cat a b | sort', 'powershell')).toContain(`TqRun @(@{ a = @('sort') }) $null @('a', 'b') $null`)
})

test('PowerShell and batch translate control flow and %ROOT%', () => {
  const script = compile(
    `for f in a "$B" *.ts; do
      if [ -f "$f" ] && ! [ -d %ROOT%\\x ]; then continue; fi
      while [ $i -lt 3 ]; do break; done
    done > log.txt
    for ((i = 0; i < 2; i++)); do echo $i; done`,
    'powershell',
    { root: 'C:\\my root' }
  )
  expect(script).toContain(`$TqRoot = 'C:\\my root'\ntry {`)
  expect(script).toContain(
    [
      `$TqO0 = $TqStdout; $TqStdout = TqOpen 'log.txt' 'w'`,
      `try {`,
      `  foreach ($TqI in @('a'; (Get-Item -LiteralPath 'Env:B').Value; TqGlob @(@{ r = '.*'; t = '*' }, '.ts'))) {`,
      `    $env:f = $TqI`,
      `    if ((TqTest '-f' (Get-Item -LiteralPath 'Env:f').Value) -and (!(TqTest '-d' ($TqRoot + $TqSep + 'x')))) {`,
      `      continue`,
      `    }`,
      `    while (TqTest '-lt' (Get-Item -LiteralPath 'Env:i').Value '3') {`,
      `      break`,
      `    }`,
      `  }`,
      `} finally { $TqStdout.Dispose(); $TqStdout = $TqO0 }`,
      `for ($env:i = [string]0; (TqMath '<' (TqNum 'i') 2) -ne 0; $env:i = [string](TqMath '+' (TqNum 'i') 1)) {`,
    ].join('\n')
  )
  // Left to itself, a translated script asks the environment, then git, then uses its directory.
  const found = compile('cd %ROOT%', 'powershell')
  expect(found).toContain(`$TqRoot = $env:TORQUE_ROOT\nif (!$TqRoot) { try { $TqRoot = TqRun @(@{ a = @('git', 'rev-parse', '--show-toplevel')`)
  expect(found).toContain('Set-Location -LiteralPath $TqRoot')
  const [batch, helper] = compile('echo start\nfor f in a b; do echo %ROOT%; done', 'cmd').split(
    '\r\n:__TORQUE_POWERSHELL\r\n'
  )
  expect(batch).toContain('echo(start\r\n')
  expect(batch).not.toContain('ROOT')
  expect(helper).toContain(`foreach ($TqI in @('a', 'b')) {\r\n  $env:f = $TqI\r\n  TqOut ((@($TqRoot) -join ' ') + $TqNL)\r\n}`)
})

gitted('%ROOT% is the worktree root in a worktree and the working directory outside git', async () => {
  const { tree } = await checkout()
  const inside = join(tree, 'src', 'deep')
  await mkdir(inside)
  expect(await execute('cd .. && echo "%ROOT%"', undefined, undefined, inside)).toEqual({ status: 0, text: `${tree}\n` })
  const outside = join(cwd, 'plain folder')
  await mkdir(outside)
  expect(await execute('cd .. && echo %ROOT%', undefined, undefined, outside)).toEqual({
    status: 0,
    text: `${outside}\n`,
  })
  expect(await execute('echo %ROOT%/x', undefined, undefined, inside, { root: '/pinned root' })).toEqual({
    status: 0,
    text: '/pinned root/x\n',
  })
})

test.skipIf(windows || !Bun.which('bash') || !Bun.which('git'))(
  'a translated script finds %ROOT% by itself and native scripts receive it',
  async () => {
    const { repo, deep } = await checkout()
    const standalone = async (shell: Shell, command: string[], env: Record<string, string | undefined>) => {
      const script = join(cwd, shell === 'bash' ? 'alone.sh' : 'alone.ps1')
      await writeFile(script, compile('cd %ROOT%/src && pwd', shell))
      const child = Bun.spawnSync([...command, script], { cwd: deep, env: { ...process.env, ...env } })
      return child.stdout.toString()
    }
    expect(await standalone('bash', ['bash'], { TORQUE_ROOT: undefined })).toBe(`${repo}/src\n`)
    expect(await standalone('bash', ['bash'], { TORQUE_ROOT: join(repo, '..') })).toBe('')
    if (Bun.which('pwsh'))
      expect(await standalone('powershell', ['pwsh', '-NoProfile', '-File'], { TORQUE_ROOT: undefined })).toBe(
        `${repo}/src\n`
      )

    // Here-documents are not portable, so this runs in bash itself.
    const native = await execute(
      `cat <<EOF\nin %ROOT% doc\nEOF\ncat <<'EOF'\nraw %ROOT%\nEOF\nprintf '<%s>' %ROOT% "q %ROOT%" '%ROOT%' # don't %ROOT%\ncd %ROOT%/src && pwd`,
      undefined,
      undefined,
      deep
    )
    expect(native).toEqual({
      status: 0,
      text: `torque: running with bash (unsupported operator <<)\nin ${repo} doc\nraw %ROOT%\n<${repo}><q ${repo}><%ROOT%>${repo}/src\n`,
    })
    const other = await execute(
      '#!/usr/bin/env bun\nconsole.log("%ROOT%" === process.env.TORQUE_ROOT, "%ROOT%/x")',
      undefined,
      undefined,
      deep
    )
    expect(other.text).toBe(`torque: running with bun (named on its #! line)\ntrue ${repo}/x\n`)
    if (Bun.which('pwsh'))
      expect(
        await execute(`Write-Output "in %ROOT%" '%ROOT%' %ROOT%/y\nSet-Location %ROOT%`, undefined, undefined, deep)
      ).toEqual({
        status: 0,
        text: `torque: running with pwsh (uses the PowerShell cmdlet Write-Output)\nin ${repo}\n%ROOT%\n${repo}/y\n`,
      })
  }
)

test('%ROOT% is not mistaken for a batch variable', () => {
  expect(dialect('echo %ROOT% &')).toBe('posix')
  expect(dialect('echo %ROOT% %USERPROFILE%')).toBe('batch')
  const batch = plan('#!cmd\ncd %ROOT%\\src', undefined, { root: 'C:\\my root' })
  expect(batch).toMatchObject({ script: '\r\ncd %TORQUE_ROOT%\\src', env: { TORQUE_ROOT: 'C:\\my root' } })
  expect(plan('echo no root here').env).toBeUndefined()
})

test('the documented examples and reserved words agree with the parser', () => {
  for (const [, example] of skill.matchAll(/```torque-script\n([\s\S]*?)```/g))
    expect({ example, mode: plan(example, undefined, { root: '/r' }).mode }).toEqual({
      example,
      mode: example.startsWith('#!') ? 'native' : 'portable',
    })
  // A reserved word is never taken for a program to run.
  for (const word of language.keywords) expect(() => compile(word, 'bash')).toThrow(/^Script 1:\d+: /)
})

test('batch commands survive launcher .cmd returns and literal percent/exclamation marks', () => {
  const script = compile(`NAME='100% !PATH! & more'\nnpm run dev && git add 'C:\\a b\\'\necho "$NAME"`, 'cmd')
  expect(script).toContain('set "NAME=100%% !PATH! & more"\r\n')
  expect(script).toContain(
    '"%ComSpec%" /d /v:off /s /c ""npm" "run" "dev""\r\nif not "%errorlevel%"=="0" exit /b %errorlevel%'
  )
  expect(script).toContain('/c ""git" "add" "C:\\a b\\\\""')
  expect(script).not.toContain('echo %NAME%')
  expect(script).not.toContain('call npm')
})

test('batch runs programs by either path spelling and hands the rest to PowerShell', () => {
  const plain = compile('./node_modules/.bin/tsc --version\n.\\scripts\\build src/app', 'cmd')
  expect(plain).toContain('/c "".\\node_modules\\.bin\\tsc" "--version""')
  expect(plain).toContain('/c "".\\scripts\\build" "src/app""')
  expect(plain).not.toContain(':__TORQUE_POWERSHELL')
  const mixed = compile('cd src\necho $((1 + 2)) | sort > out.txt\necho done', 'cmd')
  expect(mixed).toContain('cd /d "src"\r\n')
  const [batch, helper] = mixed.split('\r\n:__TORQUE_POWERSHELL\r\n')
  expect(batch).not.toContain('sort')
  expect(helper).toContain(`TqRun @(@{ a = @('sort') }) ((@(([string](TqMath '+' 1 2))) -join ' ') + $TqNL) $null 'out.txt'`)
  expect(helper).toContain(`TqOut ((@('done') -join ' ') + $TqNL)`)
})
