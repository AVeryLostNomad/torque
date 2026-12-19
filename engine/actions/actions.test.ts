import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, run, type Shell } from './index.ts'

let cwd: string
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'torque test ü '))
})
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

async function execute(script: string, shell: Shell, env?: Record<string, string>) {
  let text = ''
  const status = await run(
    script,
    cwd,
    (chunk) => {
      text += chunk
    },
    new AbortController().signal,
    shell,
    env
  )
  return { status, text: text.replaceAll('\r\n', '\n') }
}

test('syntax errors identify location before any command runs', async () => {
  for (const bad of [
    'echo "open',
    'echo $(pwd',
    'echo ${BAD-}',
    'echo test | cat',
    'x; y',
    'cat a > b',
    'rm -x thing',
    'cd x y',
    'who &',
    'git &&',
    'export VAR=x program',
    'echo `pwd`',
    'cd )',
  ]) {
    expect(() => compile(`touch marker\n${bad}`, 'bash')).toThrow(/Action 2:/)
  }
  expect(() => compile('echo ok\nwrite file "private-value', 'cmd')).toThrow(
    /^Action 2:\d+: unterminated double quote$/
  )
  await expect(execute('touch marker\n&&', 'bash')).rejects.toThrow('expected a command')
  expect(await Bun.file(join(cwd, 'marker')).exists()).toBe(false)
})

for (const shell of ['bash', 'powershell', 'cmd'] as const) {
  const available =
    shell === 'bash'
      ? !!Bun.which('bash')
      : process.platform === 'win32' || (shell === 'powershell' && !!Bun.which('pwsh'))
  test.skipIf(!available)(
    `${shell} preserves data and cwd across commands and substitutions`,
    async () => {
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
      expect(await readFile(join(cwd, 'two words', 'done'), 'utf8')).toBe('')
      expect(await Bun.file(join(cwd, 'two words', 'sub', 'c.txt')).exists()).toBe(false)
    },
    15000
  )
  test.skipIf(!available)(
    `${shell} preserves native argument boundaries and substitution status`,
    async () => {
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
    },
    10000
  )
  test.skipIf(!available)(`${shell} stops on failure across && and newlines`, async () => {
    const result = await execute(`echo before && exit 37\necho after`, shell)
    expect(result).toEqual({ status: 37, text: 'before\n' })
    const missing = await execute('cd missing && touch marker', shell)
    expect(missing.status).not.toBe(0)
    expect(await Bun.file(join(cwd, 'marker')).exists()).toBe(false)
  })
}

const bash = test.skipIf(!Bun.which('bash'))
bash('Bash passes distinct literal arguments and propagates nested failures', async () => {
  expect(
    await execute(`printf '<%s>\\n' '' '$HOME' "$DATA" "$(echo $(echo two words))"`, 'bash', { DATA: '$(exit 3) ; *' })
  ).toEqual({ status: 0, text: '<>\n<$HOME>\n<$(exit 3) ; *>\n<two words>\n' })
  const failed = await execute(`echo "ignored $(bash -c 'echo problem >&2; exit 19')" && echo unexpected`, 'bash')
  expect(failed).toEqual({ status: 19, text: 'problem\n' })
})

bash(
  'abort from streaming stderr closes the entire pipeline of descendants',
  async () => {
    const controller = new AbortController()
    let output = ''
    const status = await run(
      `bash -c 'sleep 10 & echo ready >&2; wait'`,
      cwd,
      (text) => {
        output += text
        if (output.includes('ready')) controller.abort()
      },
      controller.signal,
      'bash'
    )
    expect(output).toContain('ready')
    expect(status).toBe(130)
    expect(await run('touch marker', cwd, () => {}, controller.signal, 'bash')).toBe(130)
    expect(await Bun.file(join(cwd, 'marker')).exists()).toBe(false)
  },
  3000
)

test('PowerShell 5 protects quotes, resolves .cmd applications and checks native status', () => {
  const script = compile(`npm run dev && git add "C:\\a b\\Bob's file.txt" '' "$NAME"`, 'powershell')
  expect(script).toContain(`Invoke-TorqueProgram @('npm', 'run', 'dev') $false`)
  expect(script).toContain(
    `Invoke-TorqueProgram @('git', 'add', 'C:\\a b\\Bob''s file.txt', '', (Get-Item -LiteralPath 'Env:NAME').Value) $false`
  )
  expect(script).toContain('Get-Command -CommandType Application')
  expect(script).toContain('exit $p.ExitCode')
  expect(compile('echo "we’re"', 'powershell')).toContain("'we' + [char]8217 + 're'")
  expect(compile(`touch $(git rev-parse HEAD)`, 'powershell').match(/Invoke-TorqueProgram @/g)).toHaveLength(1)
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
