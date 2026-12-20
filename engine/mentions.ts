import { existsSync } from 'node:fs'
import { sensitive } from './git/files.ts'
import { fields, git, root } from './git/process.ts'
import type { Project } from './protocol.ts'
import type { FileEntry } from './types.ts'

// Like the Files filter, but include directories and keep the index for the
// life of a search. An in-flight index can answer several keystrokes too.
async function list(cwd: string) {
  const top = await root(cwd)
  const listed = fields(await git(top, ['ls-files', '-co', '--exclude-standard', '-z'], { isolated: true }))
  const files = new Set<string>()
  const folders = new Set<string>()
  for (const path of listed) {
    if (path.endsWith('/') || sensitive(path)) continue
    files.add(path)
    for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
      const folder = path.slice(0, at)
      if (folders.has(folder)) break
      folders.add(folder)
    }
  }
  return { files, folders }
}

function scattered(word: string, text: string) {
  let at = 0
  for (const letter of word) {
    at = text.indexOf(letter, at) + 1
    if (!at) return false
  }
  return true
}

export class Finder {
  private index?: { cwd: string; listing: Promise<{ files: Set<string>; folders: Set<string> }> }

  async find(cwd: string, query: string, fresh = false, limit = 200): Promise<FileEntry[]> {
    if (!cwd) return []
    if (fresh || this.index?.cwd !== cwd) this.index = { cwd, listing: list(cwd) }
    const { files, folders } = await this.index.listing
    const needle = query.toLowerCase()
    const words = needle.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    // A coarse shortlist for the window's fuzzy matcher. Never bury a direct
    // name match under hundreds of descendants of a matching directory.
    const tiers: string[][] = [[], [], [], []]
    for (const paths of [folders, files]) {
      for (const path of paths) {
        if (!words.length) {
          if (!path.includes('/')) tiers[paths === folders ? 0 : 1].push(path)
          continue
        }
        const lower = path.toLowerCase()
        const leaf = lower.slice(lower.lastIndexOf('/') + 1)
        if (leaf === needle || lower === needle) tiers[0].push(path)
        else if (words.every((word) => leaf.includes(word))) tiers[1].push(path)
        else if (words.every((word) => lower.includes(word))) tiers[2].push(path)
        else if (words.every((word) => scattered(word, lower))) tiers[3].push(path)
      }
    }
    const found: FileEntry[] = []
    for (const tier of tiers) {
      tier.sort((a, b) => (words.length && a.length - b.length) || a.localeCompare(b))
      for (const path of tier) {
        found.push({ name: path.slice(path.lastIndexOf('/') + 1), path, type: folders.has(path) ? 'dir' : 'file' })
        if (words.length && found.length === limit) return found
      }
    }
    return found
  }
}

// Use only actual chip identities, not @-looking text in pasted code. Send
// paths, never file contents. A local absolute path belongs on this device
// alone; a remote executor can still identify a GitHub project by its slug.
export function references(ids: unknown, projects: Project[], folder?: (project: Project) => string | undefined) {
  if (!Array.isArray(ids)) return ''
  const lines: string[] = []
  for (const id of new Set(ids)) {
    if (typeof id !== 'string') continue
    const at = id.indexOf(':')
    const value = id.slice(at + 1)
    switch (id.slice(0, at)) {
      case 'folder':
      case 'file':
        lines.push(`${id.startsWith('folder:') ? 'Folder' : 'File'} relative to the checkout: ${JSON.stringify(value)}`)
        break
      case 'repo': {
        const project = projects.find((p) => p.id === value)
        if (!project) break
        const path = folder?.(project)
        const { name, repo } = project
        lines.push(`Repository: ${JSON.stringify({
          name,
          github: repo?.fullName,
          branch: repo?.defaultBranch,
          folder: path && existsSync(path) ? path : undefined,
        })}`)
      }
    }
  }
  return lines.join('\n')
}
