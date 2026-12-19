import { constants } from 'node:fs'
import { link, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import { z } from 'zod'
import { hasPrivateKey, sensitive, statIfPresent, validate } from '../../git/files.ts'
import { MiB } from '../../git/process.ts'
import type { Inspection } from '../../types.ts'
import type { DirectRequest, Tool } from '../contracts.ts'
import { interruptible, redactor, type Clean } from '../loop/safety.ts'

export const pathInput = z.string().min(1).max(4096)
const fileLimit = 8 * MiB
export class UnavailableFile extends Error {}
const privatePart =
  /^(?:\.aws|\.azure|\.kube|\.docker|\.config|\.vault|\.pypirc|\.git-credentials|\.yarnrc(?:\.yml)?|\.torque-.*\.tmp|\.(?:envrc|dev\.vars|secrets?|credentials?)(?:\..*)?|settings\.local\.json|\.?(?:auth|credentials?|secrets?|tokens?|service[-_]?account|client_secret)(?:(?:[._-].*)?\.(?:jsonl?|ndjson|ya?ml|toml|txt|ini|xml|conf|[ct]sv|ipynb|pdf|zip|jar|whl|apk|tar|tgz|tar\.gz))?|.*\.(?:jks|kdbx|(?:sqlite3?|db)(?:-(?:wal|shm|journal))?|gpg|age|env|tfstate))$/i
const credential =
  /(?:\b(?:sk-(?:proj-|ant-)?[\w-]{20,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,})|\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password|authorization|private[_-]?key|\w+_(?:key|token|secret|password))["']?[ \t]*[:=][ \t]*["']?(?:bearer[ \t]+)?(?!process\.env|req\.env)[\w+/.=-]{12,}|\b\w+:\/\/[^\s/@:]+:[^\s/@]+@)/i

export function allowed(path: string) {
  try {
    validate(path)
  } catch {
    return false
  }
  return (
    !sensitive(path) &&
    !path.split('/').some((part) => {
      const name = part.normalize('NFKC')
      return privatePart.test(name) || /[\x00-\x1f\x7f]|~\d+(?:\.|$)/.test(name)
    })
  )
}

// Only the final database extension may bypass the private-file policy, and
// only for an explicitly approved inspection. Check the stem as a path too.
function databasePath(path: string) {
  validate(path)
  const stem = path.replace(/\.(?:sqlite3?|db)$/i, '')
  if (
    stem === path ||
    !allowed(stem) ||
    sensitive(path) ||
    /auth|credential|secret|password|token|cookie|login/i.test(stem)
  )
    throw new Error('Unsafe or private database path.')
  return path
}

export function checkPath(path: string) {
  if (!allowed(path)) throw new Error('Unsafe or private path. Use a checkout-relative path with / separators.')
  return path
}

export function textOf(data: Buffer) {
  if (data.includes(0)) return
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
  } catch (e) {
    if (!(e instanceof TypeError)) throw e
  }
}

export function revision(text: string) {
  return Bun.CryptoHasher.hash('sha256', text, 'hex').slice(0, 16)
}

export function checkRevision(text: string, expected?: string) {
  if (expected !== undefined && revision(text) !== expected) throw new Error('Stale revision. Read the file again.')
}

export function patch(path: string, old: string | undefined, next: string) {
  const detail = createTwoFilesPatch(
    old === undefined ? '/dev/null' : `a/${path}`,
    `b/${path}`,
    old ?? '',
    next,
    '',
    '',
    {
      context: 3,
      timeout: 1000,
    }
  )
  if (!detail) throw new Error('Diff too complex. Split the change into smaller edits.')
  return detail
}

export class Workspace {
  readonly signal: AbortSignal
  readonly clean: Clean
  constructor(
    readonly root: string,
    readonly req: DirectRequest
  ) {
    this.signal = req.signal
    this.clean = redactor(req)
  }

  tool<S extends z.ZodObject>(
    name: string,
    description: string,
    schema: S,
    run: (input: z.output<S>) => Promise<Inspection>,
    readOnly = true
  ): Tool {
    const inputSchema = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' })
    delete inputSchema.$schema
    const signal = this.signal
    return {
      name,
      description,
      inputSchema,
      readOnly,
      run: async (input) => {
        signal.throwIfAborted()
        const parsed = schema.safeParse(input)
        if (!parsed.success) throw new Error(z.prettifyError(parsed.error))
        const result = await run(parsed.data)
        signal.throwIfAborted()
        this.checkContent(result.text)
        result.text = this.clean(result.text)
        if (result.text.length > 24_000)
          result.text = result.text.slice(0, 23_950) + '\n[truncated; narrow the selection]'
        return result
      },
    }
  }

  checkContent(text: string) {
    if (credential.test(text) || /-----BEGIN [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-/.test(text))
      throw new UnavailableFile('Content appears to contain credentials and cannot be shared.')
  }

  locate(path: string, createParents = false) {
    return this.#locate(path, createParents, checkPath)
  }

  // Do not resolve unchecked ancestors or create missing parents before approval.
  async #locate(path: string, createParents: boolean, check: typeof checkPath) {
    this.signal.throwIfAborted()
    if (!(await lstat(this.root)).isDirectory() || relative(this.root, await realpath(this.root)))
      throw new Error('Workspace root changed.')
    if (path === '.') return this.root
    const parts = check(path).split('/')
    let target = this.root
    for (const [i, part] of parts.entries()) {
      target = join(target, part)
      const stat = await statIfPresent(target)
      if (!stat) {
        if (!createParents || i === parts.length - 1) return join(this.root, path)
        this.signal.throwIfAborted()
        await mkdir(target)
      } else if (
        stat.isSymbolicLink() ||
        (!stat.isDirectory() && (i < parts.length - 1 || !stat.isFile() || stat.nlink > 1))
      ) {
        throw new UnavailableFile(`Not a regular checkout path (symlink, hard link or special file): ${path}`)
      }
    }
    const actual = await realpath(target)
    const canonical = relative(this.root, actual).split(sep).join('/')
    if (relative(target, actual)) throw new Error('Unsafe path alias.')
    check(canonical)
    return target
  }

  async databaseBytes(path: string) {
    databasePath(path)
    await this.approve(
      `Inspect SQLite database: ${path}`,
      'Allow one read-only preview of tables or rows. Data may be shared with the model.'
    )
    return this.#read(path, fileLimit, databasePath)
  }

  bytes(path: string, limit = fileLimit) {
    return this.#read(path, limit, checkPath)
  }

  async #read(path: string, limit: number, check: typeof checkPath) {
    const target = await this.#locate(path, false, check)
    const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Not a regular file: ${path}`)
      if (stat.size > limit) throw new UnavailableFile(`File exceeds ${limit} bytes: ${path}`)
      const data = Buffer.allocUnsafe(stat.size)
      let offset = 0
      while (offset < data.length) {
        this.signal.throwIfAborted()
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
        if (!bytesRead) throw new Error(`File changed while reading: ${path}`)
        offset += bytesRead
      }
      if (hasPrivateKey(data)) throw new UnavailableFile('Cannot open private keys.')
      return data
    } finally {
      await file.close()
    }
  }

  async text(path: string, limit = fileLimit) {
    const text = textOf(await this.bytes(path, limit))
    if (text === undefined) throw new Error(`Expected a UTF-8 text file: ${path}`)
    this.checkContent(text)
    return text
  }

  async approve(title: string, diff: string) {
    this.checkContent(diff)
    this.signal.throwIfAborted()
    if (this.clean(diff) !== diff || this.clean(title) !== title) throw new Error('Cannot approve a sensitive diff.')
    const approved = await interruptible(this.signal, this.req.approve(title, diff))
    this.signal.throwIfAborted()
    if (!approved) throw new Error(`Permission denied: ${title}`)
  }

  async change(path: string, old: string | undefined, next: string) {
    if (old === next) throw new Error('No change to apply.')
    if (next.includes('\0') || Buffer.byteLength(next) > fileLimit) throw new Error('Expected UTF-8 text up to 8 MiB.')
    this.checkContent(next)
    await this.approve(`${old === undefined ? 'Create' : 'Edit'} ${path}`, patch(path, old, next))
    const target = await this.locate(path, old === undefined)
    const stat = await statIfPresent(target)
    if (old === undefined ? stat : !stat || (await this.text(path)) !== old)
      throw new Error('Stale file: changed during approval. Read it again.')
    const temp = join(dirname(target), `.torque-${crypto.randomUUID()}.tmp`)
    const file = await open(temp, 'wx', 0o600)
    let moved = false
    try {
      try {
        await file.writeFile(next, { signal: this.signal })
        if (stat) await file.chmod(stat.mode & 0o777)
      } finally {
        await file.close()
      }
      await this.locate(path)
      this.signal.throwIfAborted()
      if (stat) {
        const current = await lstat(target)
        if (current.ino !== stat.ino || current.ctimeMs !== stat.ctimeMs)
          throw new Error('Stale file: changed during write.')
        await rename(temp, target)
        moved = true
      } else await link(temp, target) // exclusive publication; never overwrite a concurrent create
    } finally {
      if (!moved) await unlink(temp)
    }
    const saved = `${path} saved (revision ${revision(next)}).`
    const diagnostics = await this.req.diagnosticsIfActive?.(path).catch((err) => {
      this.signal.throwIfAborted()
      return `Diagnostics unavailable: ${this.clean(err instanceof Error ? err.message : String(err))}`
    })
    return { text: diagnostics ? `${saved}\n${this.clean(diagnostics)}` : saved }
  }
}
