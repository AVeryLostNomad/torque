import { readFile, realpath } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { statIfPresent } from '../../git/files.ts'
import { fields } from '../../git/process.ts'
import { executable } from './process.ts'
import { allowed, checkPath, checkRevision, patch, pathInput, revision, textOf, type Workspace } from './safe.ts'
import { lineEndings, replace } from './text.ts'

export async function repository(ws: Workspace) {
  const metadata = join(await ws.locate('.'), '.git')
  const stat = await statIfPresent(metadata)
  if (!stat || stat.isSymbolicLink()) throw new Error('Open a Git checkout root to use Git tools.')
  if (stat.isFile()) {
    // A linked worktree must be acknowledged by the common repository. Never
    // let a one-way .git pointer borrow an unrelated checkout's history.
    if (stat.size > 8192) throw new Error('Invalid worktree metadata.')
    const pointer = /^gitdir: (.+)$/.exec((await readFile(metadata, 'utf8')).trim())
    if (!pointer) throw new Error('Invalid worktree pointer.')
    const backlink = join(resolve(ws.root, pointer[1]), 'gitdir')
    const info = await statIfPresent(backlink)
    if (!info?.isFile() || info.size > 8192 || relative(metadata, (await readFile(backlink, 'utf8')).trim()))
      throw new Error('Git worktree does not belong to this checkout.')
  } else if (!stat.isDirectory()) throw new Error('Invalid Git metadata.')
  const git = await executable(ws, 'git')
  const root = (await git(['rev-parse', '--show-toplevel'])).toString().trimEnd()
  if (relative(ws.root, await realpath(root))) throw new Error('Git root is outside the checkout.')
  // Even a read-only status/diff can invoke a clean/process filter. Reject such
  // local config rather than executing it or returning a misleading raw diff.
  const filters = await git(
    ['config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'],
    undefined,
    true
  )
  if (filters.length) throw new Error('Git tools disabled: local Git configuration defines executable file filters.')
  return git
}

type Conflict = { start: number; end: number; ours: string; theirs: string; base?: string }

function parseConflicts(text: string) {
  const blocks: Conflict[] = []
  let start = -1,
    part = 0,
    width = 0
  let ours: string | undefined,
    base: string | undefined,
    divided = false
  for (const marker of text.matchAll(/^(<{7,}|\|{7,}|={7,}|>{7,})(?:[ \t][^\n]*)?\r?(?:\n|$)/gm)) {
    const kind = marker[1][0]
    const end = marker.index + marker[0].length
    if (start < 0) {
      if (kind !== '<') continue
      start = marker.index
      width = marker[1].length
      part = end
      continue
    }
    if (marker[1].length !== width) continue
    const content = text.slice(part, marker.index)
    if (kind === '|' && ours === undefined) ours = content
    else if (kind === '=' && !divided) {
      if (ours === undefined) ours = content
      else base = content
      divided = true
    } else if (kind === '>' && divided && ours !== undefined) {
      blocks.push({ start, end, ours, base, theirs: content })
      start = -1
      ours = base = undefined
      divided = false
    } else throw new Error('Malformed or nested conflict markers. Resolve manually with edit.')
    part = end
  }
  if (start >= 0) throw new Error('Unclosed conflict marker. Resolve manually with edit.')
  return blocks
}

const pathOption = z.strictObject({ path: pathInput.optional() })
const choice = z.enum(['ours', 'theirs', 'base', 'both', 'manual', 'current'])
const diffOptions = ['--no-color', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all']

export function gitTools(ws: Workspace) {
  return [
    ws.tool(
      'git_status',
      'Show branch and non-private checkout changes (index then worktree).',
      pathOption,
      async ({ path }) => {
        const git = await repository(ws)
        const rows = fields(
          await git([
            'status',
            '--porcelain=v1',
            '--branch',
            '-z',
            '--no-renames',
            '--ignore-submodules=all',
            '--untracked-files=all',
            '--',
            ...(path ? [checkPath(path)] : []),
          ])
        )
        return { text: rows.filter((row) => row.startsWith('## ') || allowed(row.slice(3))).join('\n') || 'Clean.' }
      }
    ),
    ws.tool(
      'git_diff',
      'Show tracked changes (staged, unstaged or both). Optional checkout file or directory.',
      pathOption.extend({ scope: z.enum(['staged', 'unstaged', 'both']).optional() }),
      async ({ path, scope = 'both' }) => {
        const git = await repository(ws)
        const changes: string[] = []
        for (const part of ['staged', 'unstaged']) {
          if (scope !== 'both' && part !== scope) continue
          const args = ['diff', ...diffOptions, ...(part === 'staged' ? ['--cached'] : [])]
          const paths = fields(
            await git([...args, '--name-only', '-z', '--', ...(path ? [checkPath(path)] : [])])
          ).filter(allowed)
          if (!paths.length) continue
          let size = 0
          for (const file of paths) {
            if ((size += file.length + 3) > 24_000)
              throw new Error('Too many changed paths. Specify a narrower directory.')
            await ws.locate(file)
          }
          const diff = await git([...args, '--', ...paths])
          changes.push(`${part}:\n${diff.toString()}`)
        }
        return { text: changes.join('\n') || 'No tracked changes.' }
      }
    ),
    ws.tool(
      'git_history',
      'Read recent commit hashes, dates and subjects, optionally for a path.',
      pathOption.extend({ limit: z.number().int().min(1).max(100).optional() }),
      async ({ path, limit = 20 }) => {
        const git = await repository(ws)
        if (!(await git(['rev-parse', '--verify', '--quiet', 'HEAD'], undefined, true)).length)
          return { text: 'No commits.' }
        const output = await git([
          'log',
          '--no-patch',
          '--no-decorate',
          '--no-notes',
          '--format=%h %cs %s',
          `-${limit}`,
          '--',
          ...(path ? [checkPath(path)] : []),
        ])
        return { text: output.toString().trimEnd() || 'No commits for this path.' }
      }
    ),
    ws.tool(
      'git_conflicts',
      'List unmerged paths, or inspect numbered conflict markers and revision for a text path.',
      pathOption,
      async ({ path }) => {
        if (!path) {
          const git = await repository(ws)
          const paths = fields(await git(['ls-files', '-u', '-z']))
            .map((row) => row.slice(row.indexOf('\t') + 1))
            .filter(allowed)
          return { text: [...new Set(paths)].join('\n') || 'No unmerged paths.' }
        }
        const text = await ws.text(path)
        const blocks = parseConflicts(text)
        return {
          text:
            `revision ${revision(text)} · ${blocks.length} conflicts\n` +
            blocks.map(({ start, end }, i) => `Conflict ${i + 1}:\n${text.slice(start, end)}`).join('\n'),
        }
      }
    ),
    ws.tool(
      'git_resolve',
      'Resolve one numbered conflict or all in a file. base requires diff3 markers. Use manual with text or current to stage an already-resolved file. stage=true separately approves staging the entire file.',
      z.strictObject({
        path: pathInput,
        choice,
        conflict: z.number().int().positive().optional(),
        text: z.string().optional(),
        ifMatch: z.string().optional(),
        stage: z.boolean().optional(),
      }),
      async ({ path, choice, conflict, text, ifMatch, stage }) => {
        const source = await ws.text(path)
        checkRevision(source, ifMatch)
        const blocks = parseConflicts(source)
        if ((choice === 'manual') !== (text !== undefined)) throw new Error('Provide text only for manual resolutions.')
        if (
          choice === 'current'
            ? !stage || blocks.length || conflict
            : !blocks.length || (conflict && !blocks[conflict - 1])
        )
          throw new Error('No matching conflict or file is not ready to stage. Inspect git_conflicts.')
        const next = replace(
          source,
          blocks.flatMap((block, i) => {
            if (conflict && i !== conflict - 1) return []
            let body: string | undefined
            if (choice === 'both') body = block.ours + block.theirs
            else if (choice === 'manual') {
              body = lineEndings(text!, source)
              if (block.end < source.length && body && !body.endsWith('\n')) body += lineEndings('\n', source)
            } else if (choice !== 'current') body = block[choice]
            if (body === undefined) throw new Error('Base missing; choose ours, theirs, both or manual text.')
            return [{ start: block.start, end: block.end, text: body }]
          })
        )
        if (stage && parseConflicts(next).length) throw new Error('Resolve every marker before staging.')
        const stages = ['ls-files', '-u', '-z', '--', path]
        const git = stage ? await repository(ws) : undefined
        const index = git && (await git(stages))
        if (index && !index.length) throw new Error('Not an unmerged path. Nothing staged.')
        if (next !== source) await ws.change(path, source, next)
        if (!git || !index)
          return { text: `${path} saved, not staged. ${parseConflicts(next).length} conflicts remain.` }
        const ours = fields(index).find((row) => row.includes(' 2\t'))
        const before = ours ? textOf(await git(['cat-file', 'blob', `:2:${path}`])) : undefined
        if (ours && before === undefined) throw new Error('Cannot preview a binary index entry.')
        await ws.approve(
          `Stage resolution of ${path}`,
          `Stage entire file relative to ours.\n${patch(path, before, next)}`
        )
        const current = await repository(ws)
        if ((await ws.text(path)) !== next || !(await current(stages)).equals(index))
          throw new Error('Stale resolution. Nothing staged.')
        await current(['add', '--', path])
        return { text: `${path} resolved and staged.` }
      },
      false
    ),
  ]
}
