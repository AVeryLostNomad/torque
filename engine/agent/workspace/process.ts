import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, parse, relative, sep } from 'node:path'
import { statIfPresent } from '../../git/files.ts'
import { MiB } from '../../git/process.ts'
import type { Workspace } from './safe.ts'

const windows = process.platform === 'win32'
const nullDevice = windows ? 'NUL' : '/dev/null'
const directories = [
  ...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute),
  join(homedir(), '.cargo', 'bin'),
  join(homedir(), '.local', 'bin'),
  ...(windows
    ? [join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd')]
    : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']),
]

function outside(ws: Workspace, path: string) {
  const rel = relative(ws.root, path)
  return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)
}

// These tools only run device-installed native CLIs. Never inherit provider
// keys, Git redirections, shell wrappers, or a project-local binary directory.
export async function executable(ws: Workspace, name: 'git' | 'ast-grep', indexFile?: string) {
  const cwd = parse(ws.root).root
  const PATH = directories.filter((path) => outside(ws, path)).join(delimiter)
  const found = Bun.which(windows ? `${name}.exe` : name, { PATH, cwd })
  if (!found || !isAbsolute(found) || !outside(ws, await realpath(found)))
    throw new Error(`Install ${name} on the device PATH outside the checkout to use this tool.`)
  if (name === 'ast-grep' && (await statIfPresent(join(cwd, 'sgconfig.yml'))))
    throw new Error('Cannot isolate ast-grep from filesystem-root sgconfig.yml.')
  const env = {
    PATH,
    ...(windows ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } : {}),
    LC_ALL: 'C',
    GIT_OPTIONAL_LOCKS: '0',
    ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: nullDevice,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '',
    GIT_ATTR_NOSYSTEM: '1',
  }
  const prefix =
    name === 'git'
      ? [
          '--no-pager',
          '-C',
          ws.root,
          '-c',
          `core.hooksPath=${nullDevice}`,
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.untrackedCache=false',
          '-c',
          'core.protectNTFS=true',
          '-c',
          'core.protectHFS=true',
          '-c',
          'submodule.recurse=false',
          '-c',
          `core.attributesFile=${nullDevice}`,
          '-c',
          `core.excludesFile=${nullDevice}`,
          '-c',
          'log.showSignature=false',
        ]
      : []
  return (args: string[], input?: string, allowEmpty = false) => {
    ws.signal.throwIfAborted()
    const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
    const child = execFile(
      found,
      [...prefix, ...args],
      {
        cwd,
        env,
        encoding: 'buffer',
        signal: ws.signal,
        timeout: 15_000,
        windowsHide: true,
        maxBuffer: 8 * MiB,
      },
      (error, stdout, stderr) => {
        if (!error || (allowEmpty && error.code === 1 && !stderr.length)) return resolve(stdout)
        if (ws.signal.aborted) return reject(ws.signal.reason)
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
          return reject(new Error('Output too large. Narrow the search.'))
        // Never echo the command or diagnostic: either can contain source or private paths.
        const hint =
          name === 'git' ? 'Check checkout state, path and revision.' : 'Check language, pattern and ast-grep version.'
        reject(new Error(`${name} ${args[0]} failed (${error.code ?? 'interrupted'}). ${hint}`))
      }
    )
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') reject(error)
    })
    child.stdin?.end(input)
    return promise
  }
}
