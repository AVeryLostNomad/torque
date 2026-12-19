import { readdir, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import ignore from 'ignore'
import { RE2JS } from 're2js'
import { z } from 'zod'
import { MiB } from '../../git/process.ts'
import { allowed, pathInput, textOf, UnavailableFile, type Workspace } from './safe.ts'

const generated =
  /^(?:node_modules|vendor|target|dist|out|build|coverage|__pycache__|\.next|\.nuxt|\.venv|venv|\.cache|\.turbo|\.gradle|\.build|\.idea|\.vscode-test|\.parcel-cache|\.output|\.yarn|\.wrangler|\.terraform|DerivedData)$/i
const binary =
  /\.(?:jpe?g|png|gif|webp|ico|pdf|wasm|dll|exe|dylib|so|ttf|woff2?|otf|mp[34]|wav|mov|zip|gz|tar|tgz|7z|min\.[cm]?js|map|lockb)$/i
const limitInput = z.number().int().min(1).max(500).optional()
const options = { path: pathInput.optional(), glob: pathInput.optional(), limit: limitInput }

type Rules = { base: string; rules: ignore.Ignore }

function ignored(rules: Rules[], path: string) {
  for (let i = rules.length - 1; i >= 0; i--) {
    const result = rules[i].rules.test(path.slice(rules[i].base.length))
    if (result.ignored || result.unignored) return result.ignored
  }
  return false
}

async function* walk(ws: Workspace, dir: string, rules: Rules[], depth: number, prefix = ''): AsyncGenerator<string> {
  if (depth > 80) throw new Error('Search exceeds 80 directory levels. Narrow the path.')
  const entries = await readdir(await ws.locate(dir), { withFileTypes: true })
  const base = dir === '.' ? '' : `${dir}/`
  if (entries.some((entry) => entry.isFile() && entry.name === '.gitignore')) {
    const data = await ws.bytes(`${base}.gitignore`, 256 * 1024)
    rules = [...rules, { base, rules: ignore().add(data.toString()) }]
  }
  // While descending to a requested subtree, retain each ancestor's ignores.
  if (prefix && prefix !== dir) {
    const next = prefix.slice(base.length).split('/', 1)[0]
    if (!generated.test(next) && !ignored(rules, `${base}${next}/`))
      yield* walk(ws, base + next, rules, depth + 1, prefix)
    return
  }
  entries.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()) || a.name.localeCompare(b.name))
  for (const entry of entries) {
    ws.signal.throwIfAborted()
    const path = base + entry.name
    if (!allowed(entry.name) || (!entry.isFile() && !entry.isDirectory())) continue
    if (entry.isDirectory()) {
      if (!generated.test(entry.name) && !ignored(rules, `${path}/`)) yield* walk(ws, path, rules, depth + 1)
    } else if (!ignored(rules, path)) yield path
  }
}

async function* files(ws: Workspace, path = '.', glob = '**/*') {
  const matcher = new Bun.Glob(glob)
  const matches = (file: string) => matcher.match(file) || (!glob.includes('/') && matcher.match(basename(file)))
  const start = await stat(await ws.locate(path))
  if (start.isFile()) {
    if (matches(path)) yield path
    return
  }
  for await (const file of walk(ws, '.', [], 0, path)) {
    if (matches(file) || (path !== '.' && matcher.match(file.slice(path.length + 1)))) yield file
  }
}

async function* documents(
  ws: Workspace,
  path: string | undefined,
  glob: string | undefined,
  skipped: { count: number }
) {
  async function load(file: string) {
    try {
      const text = textOf(await ws.bytes(file, 2 * MiB))
      if (text !== undefined) {
        ws.checkContent(text)
        return { file, text }
      }
    } catch (e) {
      ws.signal.throwIfAborted()
      if (file === path) throw e
      if (
        !(e instanceof UnavailableFile) &&
        !['EACCES', 'ENOENT', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '')
      )
        throw e
    }
    if (file === path) throw new Error('Cannot search a binary file.')
    skipped.count++
  }
  let batch: string[] = []
  for await (const file of files(ws, path, glob)) {
    if (file !== path && binary.test(file)) continue
    batch.push(file)
    if (batch.length === 12) {
      for (const doc of await Promise.all(batch.map(load))) if (doc) yield doc
      batch = []
    }
  }
  for (const doc of await Promise.all(batch.map(load))) if (doc) yield doc
}

function results(lines: string[], skipped: number, more = false) {
  if (!lines.length) lines.push('No matches.')
  if (more) lines.push('[result limit reached; narrow the search]')
  if (skipped) lines.push(`[skipped ${skipped} binary, private, large or unavailable files]`)
  return { text: lines.join('\n') }
}

function snippet(line: string, offset = 0) {
  if (line.length <= 400) return line
  const start = Math.max(0, offset - 80)
  return (start ? '…' : '') + line.slice(start, start + 400) + (line.length > start + 400 ? '…' : '')
}

export function searchTools(ws: Workspace) {
  return [
    ws.tool(
      'glob',
      'Find checkout-relative files by glob, e.g. **/*.{ts,tsx}. Search skips Git ignores, generated directories, symlinks and private files.',
      z.strictObject({ pattern: pathInput, path: pathInput.optional(), limit: limitInput }),
      async ({ pattern, path, limit = 100 }) => {
        const matches: string[] = []
        for await (const file of files(ws, path, pattern)) {
          if (matches.length === limit) return results(matches, 0, true)
          matches.push(file)
        }
        return results(matches, 0)
      }
    ),
    ws.tool(
      'grep',
      'Search text with RE2 regex or literal. Optional path (file/directory), glob, ignoreCase and context lines. Returns checkout path:line.',
      z.strictObject({
        ...options,
        pattern: z.string().min(1).max(1000),
        literal: z.boolean().optional(),
        ignoreCase: z.boolean().optional(),
        context: z.number().int().min(0).max(10).optional(),
      }),
      async ({ pattern, path, glob, limit = 60, literal, ignoreCase, context = 0 }) => {
        const matches: string[] = []
        const skipped = { count: 0 }
        const regex = literal ? undefined : RE2JS.compile(pattern, ignoreCase ? RE2JS.CASE_INSENSITIVE : 0)
        const needle = ignoreCase ? pattern.toLowerCase() : pattern
        let hits = 0
        for await (const { file, text } of documents(ws, path, glob, skipped)) {
          if (!regex && !ignoreCase && !text.includes(needle)) continue
          const lines = text.split(/\r?\n/)
          if (lines.at(-1) === '') lines.pop()
          let shown = -1
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i]
            let offset: number
            if (regex) {
              if (!regex.test(line)) continue
              offset = 0
              if (line.length > 400) {
                const matcher = regex.matcher(line)
                if (matcher.find()) offset = matcher.start()
              }
            } else offset = (ignoreCase ? line.toLowerCase() : line).indexOf(needle)
            if (offset < 0) continue
            if (hits++ === limit) return results(matches, skipped.count, true)
            for (let j = Math.max(shown + 1, i - context, 0); j <= Math.min(i + context, lines.length - 1); j++) {
              matches.push(`${file}:${j + 1}: ${snippet(lines[j], i === j ? offset : 0)}`)
              shown = j
            }
          }
        }
        return results(matches, skipped.count)
      }
    ),
    ws.tool(
      'find',
      'Locate implementation by words in paths, identifiers and nearby code. Ranks lexical matches and returns the strongest line per file.',
      z.strictObject({ ...options, query: z.string().min(1).max(500) }),
      async ({ query, path, glob, limit = 15 }) => {
        const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_$]+/gu))].slice(0, 16)
        if (!terms.length) throw new Error('Provide words or identifiers to find.')
        const score = (line: string) => terms.reduce((sum, term) => sum + Number(line.includes(term)), 0)
        const ranked: { score: number; value: string }[] = []
        const skipped = { count: 0 }
        for await (const { file, text } of documents(ws, path, glob, skipped)) {
          const fileScore = score(file.toLowerCase())
          const source = text.toLowerCase()
          if (!fileScore && !score(source)) continue
          const lines = source.split('\n')
          let best = 0,
            index = 0,
            previous = 0
          for (let i = 0; i < lines.length; i++) {
            const hits = score(lines[i])
            const weight =
              hits * 4 + previous + Number(/\b(class|function|type|const|fn|def|struct|interface)\b/.test(lines[i]))
            if (hits && weight > best) {
              best = weight
              index = i
            }
            previous = hits
          }
          const total = best + 2 * fileScore
          if (ranked.length === limit && ranked.at(-1)!.score >= total) continue
          const line = text.split('\n', index + 1)[index].trim()
          ranked.push({ score: total, value: `${file}:${index + 1}: ${snippet(line)}` })
          ranked.sort((a, b) => b.score - a.score)
          if (ranked.length > limit) ranked.pop()
        }
        return results(
          ranked.map((hit) => hit.value),
          skipped.count
        )
      }
    ),
  ]
}
