import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { existsSync, watch } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DirectRequest } from './contracts.ts'
import { shellTools } from './shell.ts'

const win = process.platform === 'win32'

async function fixture(approve: DirectRequest['approve'] = async () => true) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'torque-shell-test-')))
  const abort = new AbortController()
  const box = await shellTools({
    provider: 'omp', model: '', images: [], system: '', prompt: '', cwd, approve,
    signal: abort.signal, emit() {},
    env: { TEST_PROVIDER: 'sample-provider-value' },
    mcp: { command: '', args: [], env: { TORQUE_TOOL_TOKEN: 'sample-mcp-value' } },
  })
  const call = async (name: string, input: object) =>
    JSON.parse((await box.tools.find((tool) => tool.name === name)!.run(input)).text)
  return {
    cwd, abort, box,
    run: (command: string, options = {}) => call('shell', { command, ...options }),
    job: (id: string, action: string, options = {}) => call('shell_job', { id, action, ...options }),
    async [Symbol.asyncDispose]() {
      await box.close?.()
      await rm(cwd, { recursive: true, force: true })
    },
  }
}

test('approved foreground retains native state, not credentials; a denied command cannot change it', async () => {
  const details: string[] = []
  await using f = await fixture(async (_, detail) => {
    details.push(detail)
    return !detail.includes('denied')
  })
  await mkdir(join(f.cwd, 'a b'))
  const start = await f.run(win
    ? `Set-Location 'a b'; $n=40; function plus { $n+2 }; $env:FLAG='yes'; Write-Output $env:USERPROFILE`
    : `cd 'a b'; n=40; plus() { echo $((n+2)); }; export FLAG=yes; printf '%s' "$HOME"`)
  const home = start.stdout.trim()
  expect(start.cwd).toBe(join(f.cwd, 'a b'))
  expect(existsSync(home)).toBeTrue()
  await expect(f.run(win ? '$env:FLAG="denied"' : 'export FLAG=denied')).rejects.toThrow('Approval denied')
  const second = await f.run(win
    ? `plus; Write-Output "$env:FLAG|$env:TEST_PROVIDER|$env:TORQUE_TOOL_TOKEN"; [Console]::Error.Write('oops')`
    : `plus; printf '%s|%s|%s' "$FLAG" "$TEST_PROVIDER" "$TORQUE_TOOL_TOKEN"; printf oops >&2; false`)
  expect(second.stdout.trim().replaceAll('\r', '')).toBe('42\nyes||')
  expect(second.stderr).toBe('oops')
  expect(second.exitCode).toBe(win ? 0 : 1)
  expect(details).toHaveLength(3)
  expect(details[1]).toContain(JSON.stringify(start.cwd))
  expect(details[1]).toContain('denied')
  const { id } = await f.run(win ? `[Console]::Write($env:FLAG)` : `printf '%s' "$FLAG"`, { background: true })
  const job = await f.job(id, 'wait')
  expect(job).toMatchObject({ cwd: start.cwd, stdout: 'yes', stderr: '', status: 'exited', exitCode: 0 })
  await f.box.close?.()
  expect(existsSync(home)).toBeFalse()
  await using other = await fixture()
  expect((await other.run(win ? `Write-Output $env:FLAG` : `printf '%s' "$FLAG"`)).stdout).toBe('')
  await expect(other.job(id, 'status')).rejects.toThrow('Unknown shell job')
}, 10_000)

test('background pipe, status, wait and cancel each require consent including exact input', async () => {
  let allow = true
  const prompts: string[] = []
  await using f = await fixture(async (_, detail) => {
    prompts.push(detail)
    return allow
  })
  const command = win ? `[Console]::Write([Console]::In.ReadToEnd()); exit 7` : 'cat; exit 7'
  const { id } = await f.run(command, { background: true, stdin: 'pipe' })
  allow = false
  for (const action of ['status', 'wait', 'cancel', 'input']) {
    await expect(f.job(id, action, action === 'input' ? { data: 'denied\n' } : {})).rejects.toThrow('Approval denied')
  }
  expect(prompts.at(-1)).toContain('denied\\n')
  expect(prompts.at(-1)).toContain(command)
  allow = true
  expect((await f.job(id, 'status')).status).toBe('running')
  await f.job(id, 'input', { data: 'hello', eof: true })
  const end = await f.job(id, 'wait')
  expect(end).toMatchObject({ status: 'exited', stdout: 'hello', exitCode: 7 })
  expect(await f.job(id, 'status')).toEqual(end)
  await expect(f.job(id, 'input', { data: 'late' })).rejects.toThrow('closed')
})

test('abort interrupts unresolved approval and cannot launch the command later', async () => {
  const prompt = Promise.withResolvers<boolean>()
  const asked = Promise.withResolvers<void>()
  await using f = await fixture(() => { asked.resolve(); return prompt.promise })
  const action = f.run('echo ran > unexpected')
  await asked.promise
  f.abort.abort()
  await expect(action).rejects.toThrow(/abort/i)
  prompt.resolve(true)
  await f.box.close?.()
  expect(existsSync(join(f.cwd, 'unexpected'))).toBeFalse()
})

test.skipIf(win)('stdout and stderr stay bounded without losing command boundaries, even with no newline', async () => {
  await using f = await fixture()
  const result = await f.run(`printf '%100000sOUT' ''; printf '%100000sERR' '' >&2; (exit 13)`)
  expect(result.exitCode).toBe(13)
  for (const [channel, end] of [[result.stdout, 'OUT'], [result.stderr, 'ERR']]) {
    expect(channel.endsWith(end)).toBeTrue()
    expect(channel).toContain('truncated')
    expect(channel.length).toBeLessThan(9000)
  }
  expect(await f.run('printf done')).toMatchObject({ stdout: 'done', stderr: '', exitCode: 0 })
  expect((await f.run('exit 19')).exitCode).toBe(19)
  expect((await f.run(`read -r line || echo closed`)).stdout).toBe('closed\n')
})

test.skipIf(win)('background receives multiline environment as data but never sources a startup file', async () => {
  await using f = await fixture()
  await f.run(`printf 'echo startup > ran' > hook; export BASH_ENV="$PWD/hook"; export VALUE='a=b\n$(echo unsafe)'`)
  const { id } = await f.run('printf %s "$VALUE"', { background: true })
  expect((await f.job(id, 'wait')).stdout).toBe('a=b\n$(echo unsafe)')
  expect(existsSync(join(f.cwd, 'ran'))).toBeFalse()
})

test.skipIf(win)('environment overflow fails closed without contaminating the next shell', async () => {
  await using f = await fixture()
  await expect(f.run(`printf -v BIG '%150000s' ''; export BIG`)).rejects.toThrow('environment exceeded')
  expect((await f.run('printf %s "$BIG"')).stdout).toBe('')
})

test.skipIf(win)('a job that exits first cannot leave a child holding its output open', async () => {
  await using f = await fixture()
  const { id } = await f.run('sleep 30 & printf %s "$!"', { background: true })
  const end = await f.job(id, 'wait', { timeout: 2 })
  expect(end.status).toBe('exited')
  expect(end.stdout).toMatch(/^\d+$/)
  expect(() => process.kill(Number(end.stdout), 0)).toThrow()
})

test.skipIf(win)('credentials are excluded from approvals and redacted from both output streams', async () => {
  const prompts: string[] = []
  await using f = await fixture(async (_, prompt) => { prompts.push(prompt); return true })
  await expect(f.run('echo sample-provider-value')).rejects.toThrow('non-secret')
  expect(prompts).toEqual([])
  const result = await f.run(`printf 'sample-%s' provider-value; printf 'sample-%s' mcp-value >&2`)
  expect(result).toMatchObject({ stdout: '[redacted]', stderr: '[redacted]' })
})

test.skipIf(win || !Bun.Terminal)('a real PTY delivers terminal input and merged output', async () => {
  await using f = await fixture()
  const { id } = await f.run(`[ -t 0 ] && [ -t 1 ] || exit 3; read -r line; printf 'tty:%s' "$line" >&2`, { background: true, stdin: 'pty' })
  await f.job(id, 'input', { data: 'hello\n' })
  const end = await f.job(id, 'wait', { timeout: 2 })
  expect(end).toMatchObject({ exitCode: 0, stderr: '' })
  expect(end.stdout).toContain('tty:hello')
})

test.skipIf(win)('a wait deadline does not kill the job; command deadlines kill and reset the session', async () => {
  await using f = await fixture()
  const { id } = await f.run('sleep 30', { background: true })
  const [waiting, timed] = await Promise.all([
    f.job(id, 'wait', { timeout: 1 }),
    f.run('export FLAG=wrong; echo began; sleep 30', { timeout: 1 }),
  ])
  expect(waiting.status).toBe('running')
  expect(timed).toMatchObject({ reset: true, status: 'timed_out', stdout: 'began\n' })
  expect((await f.run('printf %s "$FLAG"')).stdout).toBe('')
  expect((await f.job(id, 'cancel')).status).toBe('cancelled')
})

for (const action of ['abort', 'close', 'cancel']) {
  test.skipIf(win)(`${action} stops the background shell and its child`, async () => {
    await using f = await fixture()
    const ready = join(f.cwd, 'ready')
    await mkdir(ready)
    const watcher = watch(ready)
    try {
      const created = once(watcher, 'change')
      const { id } = await f.run('sleep 30 & printf "%s %s" $$ $! > ids; mv ids ready/ids; wait', { background: true })
      await created
      const ids = (await readFile(join(ready, 'ids'), 'utf8')).split(' ').map(Number)
      if (action === 'cancel') expect((await f.job(id, 'cancel')).status).toBe('cancelled')
      if (action === 'abort') f.abort.abort()
      await f.box.close?.()
      for (const pid of ids) expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      watcher.close()
    }
  })
}
