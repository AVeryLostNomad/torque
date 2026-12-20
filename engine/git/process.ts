import { execFile } from 'node:child_process'
import { normalize } from 'node:path'

export const MiB = 1024 * 1024
export const tooLarge =
  'Handoff exceeds 48 MiB of JSON. Push local commits, ignore large generated files or reduce pending changes before switching devices.'

export class GitError extends Error {
  constructor(
    message: string,
    readonly code?: number
  ) {
    super(message)
  }
}

type Options = {
  input?: Buffer | string
  limit?: number
  limitError?: string
  token?: string
  allow?: number[]
  literal?: boolean
  isolated?: boolean
  author?: Author
}
export type Author = { name: string; email: string }

// Do not let the invoking terminal redirect Git to a different index, worktree,
// object store or config, or trace an HTTP Authorization header to disk.
function environment({ token, literal, isolated, author }: Options) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) && !/^GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)$/i.test(key)) delete env[key]
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_NO_REPLACE_OBJECTS = '1'
  env.GIT_NO_LAZY_FETCH = '1'
  env.LC_ALL = 'C'
  if (literal) env.GIT_LITERAL_PATHSPECS = '1'
  const config: [string, string][] = []
  if (author) config.push(['user.name', author.name], ['user.email', author.email])
  if (isolated) {
    config.push(
      ['core.hooksPath', process.platform === 'win32' ? 'NUL' : '/dev/null'],
      ['core.fsmonitor', 'false'],
      ['core.protectHFS', 'true'],
      ['core.protectNTFS', 'true'],
      ['transfer.fsckObjects', 'true']
    )
  }
  if (token) {
    const auth = Buffer.from(`x-access-token:${token}`).toString('base64')
    env.GIT_ALLOW_PROTOCOL = 'https'
    config.push(
      ['credential.helper', ''],
      ['http.followRedirects', 'false'],
      ['http.https://github.com/.extraHeader', ''],
      ['http.https://github.com/.extraHeader', `Authorization: Basic ${auth}`]
    )
  }
  env.GIT_CONFIG_COUNT = String(config.length)
  config.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key
    env[`GIT_CONFIG_VALUE_${i}`] = value
  })
  return env
}

export function git(cwd: string, args: string[], options: Options = {}): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
  const child = execFile(
    'git',
    args,
    {
      cwd,
      encoding: 'buffer',
      env: environment(options),
      windowsHide: true,
      maxBuffer: options.limit ?? 32 * MiB,
    },
    (error, stdout, stderr) => {
      if (!error || (typeof error.code === 'number' && options.allow?.includes(error.code))) return resolve(stdout)
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return reject(
          new GitError(
            options.limitError ??
              (options.limit ? tooLarge : 'Git output exceeds 32 MiB. Select a smaller set of files.')
          )
        )
      }
      // Never include the command, environment, or authenticated server output.
      const detail = options.token
        ? 'GitHub transfer failed. Check repository access, credentials and network.'
        : stderr
            .toString()
            .trim()
            .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
            .slice(0, 2048)
      reject(
        new GitError(
          detail || `Git failed (${error.code ?? 'interrupted'})`,
          typeof error.code === 'number' ? error.code : undefined
        )
      )
    }
  )
  child.stdin?.on('error', (e) => {
    if ((e as NodeJS.ErrnoException).code !== 'EPIPE') reject(e)
  })
  child.stdin?.end(options.input)
  return promise
}

export async function text(cwd: string, args: string[], options?: Options) {
  return (await git(cwd, args, options)).toString().replace(/\r?\n$/, '')
}

export async function root(cwd: string) {
  return normalize(await text(cwd, ['rev-parse', '--show-toplevel'], { isolated: true }))
}

export function fields(output: Buffer) {
  const value = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(output)
  return value ? value.slice(0, -1).split('\0') : []
}

export function github(url: string) {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9][a-z0-9-]*\/[\w.-]+?)\/?$/i.exec(
      url
    )
  const name = match?.[1].replace(/\.git$/i, '')
  return name && !/\/\.*$/.test(name) ? name : undefined
}

export async function origin(cwd: string) {
  return text(cwd, ['remote', 'get-url', 'origin'], { allow: [2] })
}

// A remote's pushurl may be different from its fetch URL. Only permit one
// effective, credential-free GitHub endpoint when using device credentials.
export async function transfer(cwd: string, action: 'push' | 'fetch', token?: string, sha?: string) {
  const url = await origin(cwd)
  const target = action === 'push' ? await text(cwd, ['remote', 'get-url', '--push', '--all', 'origin']) : url
  if (action === 'fetch' || token) {
    const repo = github(url)
    if (!repo || !/^https:\/\/github\.com\//i.test(target) || github(target)?.toLowerCase() !== repo.toLowerCase()) {
      throw new Error('Device sync requires a matching HTTPS GitHub origin. No credentials were sent.')
    }
  }
  if (action === 'fetch') {
    await git(cwd, ['fetch', '--no-tags', '--no-recurse-submodules', 'origin', ...(sha ? [sha] : [])], {
      token,
      isolated: true,
    })
  } else {
    const branch = await text(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allow: [1] })
    if (!branch) throw new Error('Create a branch before pushing a detached worktree.')
    await git(cwd, ['push', '--set-upstream', 'origin', `HEAD:refs/heads/${branch}`], { token, isolated: !!token })
  }
}
