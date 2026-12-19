import { existsSync, realpathSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { DirectRequest } from '../contracts.ts'
import { redact } from '../../providers/process.ts'

const windows = process.platform === 'win32'
const user = homedir()
const system = process.env.SystemRoot || 'C:\\Windows'
const search = [
  ...(process.env.PATH || '').split(delimiter).filter(isAbsolute),
  join(user, '.local', 'bin'),
  join(user, '.cargo', 'bin'),
  join(user, 'go', 'bin'),
  ...(windows
    ? [
        join(system, 'System32'),
        join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs'),
        join(process.env.ProgramFiles || 'C:\\Program Files', 'Go', 'bin'),
        join(process.env.ProgramFiles || 'C:\\Program Files', 'LLVM', 'bin'),
        join(user, 'AppData', 'Roaming', 'npm'),
      ]
    : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/local/go/bin', '/usr/bin', '/bin']),
]

function inside(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function environment(root: string) {
  // Never inherit provider credentials, MCP tokens, preload hooks, or database configuration.
  const paths = search.filter((dir) => {
    try {
      return !inside(root, realpathSync(dir))
    } catch {
      return false
    }
  })
  const env: Record<string, string> = {
    PATH: [...new Set(paths)].join(delimiter),
    HOME: user,
    LANG: 'en_US.UTF-8',
    GOPROXY: 'off',
    GOTOOLCHAIN: 'local',
    CARGO_NET_OFFLINE: 'true',
    npm_config_offline: 'true',
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  }
  if (windows) Object.assign(env, { SystemRoot: system, USERPROFILE: user })
  for (const name of ['TMPDIR', 'TMP', 'TEMP', 'LOCALAPPDATA', 'APPDATA']) {
    const dir = process.env[name]
    if (dir && isAbsolute(dir)) env[name] = dir
  }
  return env
}

export class Host {
  private readonly children = new Set<Child>()
  private childEnv?: Record<string, string>
  private closed = false
  constructor(
    readonly req: DirectRequest,
    readonly root: string
  ) {}

  private get env() {
    return (this.childEnv ??= environment(this.root))
  }

  check() {
    this.req.signal.throwIfAborted()
    if (this.closed) throw Error('Runtime closed.')
  }

  clean(text: string) {
    return redact(text, this.req)
      .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, '[private key]')
      .replace(
        /(\b(?:[\w-]*(?:api[_-]?key|password|secret|token)|authorization|database_url)\b["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s,"']+/gi,
        '$1[redacted]'
      )
  }

  async approve(title: string, detail: string) {
    this.check()
    if (!(await this.req.approve(title, this.clean(`Project: ${this.root}\n${detail}`))))
      throw Error(`Approval denied: ${title}`)
    this.check()
  }

  async file(name: string) {
    const path = resolve(this.root, name)
    const rel = relative(this.root, path)
    if (
      !inside(this.root, path) ||
      !rel ||
      (windows && rel.includes(':')) ||
      rel
        .split(sep)
        .some((part) =>
          /^(?:\.git|\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.gnupg|\.dev\.vars(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:key|pem|p12|pfx))$/i.test(
            part
          )
        )
    ) {
      throw Error('Expected a non-sensitive file inside the project.')
    }
    const actual = await realpath(path)
    const info = await lstat(path)
    if (relative(path, actual) || !info.isFile() || info.nlink !== 1)
      throw Error('Expected a regular project file without symlinks or hard links.')
    return path
  }

  find(...names: string[]) {
    for (const name of names) {
      const path = Bun.which(windows ? name + '.exe' : name, { PATH: this.env.PATH })
      if (path && isAbsolute(path) && !inside(this.root, realpathSync(path))) return path
    }
  }

  require(...names: string[]) {
    const cmd = this.find(...names)
    if (!cmd) throw Error(`Install ${names.join(' or ')} on PATH on the executing device.`)
    return cmd
  }

  // npm .cmd shims require a shell. Use Node with the actual installed entry point instead.
  nodeTool(name: string, entry: string) {
    for (const dir of [this.root, ...this.env.PATH.split(delimiter)]) {
      const script = join(dir, 'node_modules', name, entry)
      if (existsSync(script)) {
        const path = realpathSync(script)
        if (dir === this.root && !inside(this.root, path))
          throw Error('Project language server points outside the project.')
        return [this.require('node'), path]
      }
    }
    throw Error(`Install ${name} on PATH or in this project.`)
  }

  async start(title: string, cmd: string[], bootstrap?: string) {
    await this.approve(
      title,
      `${JSON.stringify(cmd)}${bootstrap ? ' [Torque cell runner]' : ''}\nRuns locally with your user permissions, not sandboxed. Project code and plugins may run.`
    )
    const proc = Bun.spawn(bootstrap ? [...cmd, bootstrap] : cmd, {
      cwd: this.root,
      env: this.env,
      windowsHide: true,
      detached: !windows,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const child = new Child(proc, this.env)
    this.children.add(child)
    void proc.exited.then(() => child.close()).finally(() => this.children.delete(child))
    return child
  }

  async close() {
    this.closed = true
    await Promise.all([...this.children].map((child) => child.close()))
  }
}

export class Child {
  private exit?: Promise<void>
  private errors = ''
  private fail?: (error: Error) => void
  constructor(
    private proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>,
    private env: Record<string, string>
  ) {}

  get closed() {
    return !!this.exit
  }

  listen(data: (chunk: Uint8Array) => void, end: (error: Error) => void) {
    this.fail = end
    const drain = async () => {
      const decoder = new TextDecoder()
      for await (const chunk of this.proc.stderr)
        this.errors = (this.errors + decoder.decode(chunk, { stream: true })).slice(-4096)
    }
    const read = async () => {
      for await (const chunk of this.proc.stdout) data(chunk)
    }
    void Promise.all([read(), drain()]).then(
      () =>
        end(Error(`Runtime process ended (${this.proc.exitCode ?? this.proc.signalCode ?? 'EOF'}). ${this.errors}`)),
      (error) => {
        end(error)
        void this.close()
      }
    )
  }

  send(text: string) {
    if (this.closed) throw Error('Runtime process closed.')
    this.proc.stdin.write(text)
    const write = this.proc.stdin.flush()
    if (typeof write !== 'number')
      void write.catch((error) => {
        this.fail?.(error)
        void this.close()
      })
  }

  close(graceMs = 0) {
    return (this.exit ??= this.terminate(graceMs))
  }

  private async terminate(graceMs: number) {
    const proc = this.proc
    if (graceMs && proc.exitCode === null && !proc.signalCode)
      await Promise.race([proc.exited, Bun.sleep(graceMs)])
    if (windows && proc.exitCode === null && !proc.signalCode) {
      const killer = join(system, 'System32', 'taskkill.exe')
      if (existsSync(killer)) {
        await Bun.spawn([killer, '/PID', String(proc.pid), '/T', '/F'], {
          env: this.env,
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'ignore'],
          timeout: 2000,
        }).exited
      }
    } else if (!windows) {
      try {
        process.kill(-proc.pid, 'SIGKILL')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
    if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL')
    await proc.exited
  }
}
