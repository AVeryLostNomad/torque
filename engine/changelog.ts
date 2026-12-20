import { z } from 'zod'

/** One group of entries under a version: `### New`, or '' for entries written without a group. */
export type Section = { title: string; items: string[] }
/** One `## <version> — <date>` section of CHANGELOG.md. Items are single lines of Markdown. */
export type Release = { version: string; date: string; sections: Section[] }

/** The section that collects entries until a version is cut. It is listed like a version. */
export const unreleased = 'Unreleased'
/** How much of a changelog is kept, whether it was written by hand or downloaded. */
export const limits = {
  /** Characters of CHANGELOG.md that are read. */
  source: 2 ** 20,
  /** Bytes of a published `changelog.json`. */
  bytes: 256 * 1024,
  releases: 100,
  sections: 8,
  items: 60,
  item: 600,
  title: 40,
}

const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const day = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/

function clip(text: string, max: number) {
  if (text.length <= max) return text
  // Not through the middle of a character outside the basic plane.
  return text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '') + '…'
}
/** The same caps for a file written by hand and for one that was downloaded. */
function bound(releases: Release[]): Release[] {
  return releases.slice(0, limits.releases).map(({ version, date, sections }) => ({
    version,
    date,
    sections: sections
      .map(({ title, items }) => ({
        title: clip(title, limits.title),
        items: items
          .filter(Boolean)
          .slice(0, limits.items)
          .map((item) => clip(item, limits.item)),
      }))
      .filter((section) => section.items.length)
      .slice(0, limits.sections),
  }))
}

/** `0.2.0 — 2026-12-21`, `[0.2.0] - 2026-12-21`, `v0.2.0 (2026-12-21)`, `0.2.0`, `Unreleased`. */
function heading(text: string): { version: string; date: string } | undefined {
  if (/^\[?unreleased\]?(?:\W|$)/i.test(text)) return { version: unreleased, date: '' }
  const match = /^\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?![0-9A-Za-z.])(.*)$/.exec(text)
  if (!match) return
  const date = /\d{4}-\d{2}-\d{2}/.exec(match[2])?.[0] ?? ''
  return { version: match[1], date: day.test(date) ? date : '' }
}

/** Reads a changelog as people write one: a `##` heading per version, newest
 * first, optional `###` groups, and bullets. Wrapped lines join their entry,
 * nested bullets join their parent, and whatever is not understood is left
 * out. Nothing in the text is run or fetched. */
export function parse(markdown: string): Release[] {
  const releases: Release[] = []
  const known = new Set<string>()
  // Undefined before the first version and under a `##` heading that names none.
  let release: Release | undefined
  let section: Section | undefined
  let entry: { head: string; nested: string[]; indent: number } | undefined
  let blank = true
  let fence = ''
  const close = () => {
    if (!entry || !release) return (entry = undefined)
    const { head, nested } = entry
    const text = nested.length ? `${head.replace(/[.:]$/, '')}: ${nested.join('; ')}` : head
    if (!section) release.sections.push((section = { title: '', items: [] }))
    section.items.push(text.replace(/\s+/g, ' ').trim())
    entry = undefined
  }
  const text = markdown
    .slice(0, limits.source)
    .replace(/^\ufeff/, '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\t/g, '    ').replace(/^(\s*)>\s?/, '$1')
    const body = line.trim()
    const marker = /^(?:```+|~~~+)/.exec(body)?.[0]
    if (fence) {
      if (marker?.startsWith(fence)) fence = ''
      continue
    }
    if (marker) {
      close()
      fence = marker
      continue
    }
    // A blank line, a rule, or the target of a reference link.
    if (!body || /^([-*_])(?:\s*\1){2,}$/.test(body) || /^\[[^\]]+\]:\s*\S/.test(body)) {
      blank = true
      continue
    }
    const indent = line.length - line.trimStart().length
    const title = /^(#{1,6})\s+(.*?)\s*#*$/.exec(body)
    // A line that is only bold text is how some people write a group.
    const bold = !title && (!entry || blank) && indent < 4 ? /^(\*\*|__)([^*_]+?):?\1:?$/.exec(body) : null
    if (title || bold) {
      close()
      blank = true
      const level = title ? title[1].length : 3
      const name = (title ? title[2] : bold![2]).replace(/[*_`]/g, '').trim()
      if (level > 2) {
        section = { title: name.replace(/:$/, ''), items: [] }
        release?.sections.push(section)
        continue
      }
      const found = level === 2 ? heading(name) : undefined
      // A version written twice keeps its first section.
      release = found && !known.has(found.version) ? { ...found, sections: [] } : undefined
      section = undefined
      if (release) {
        known.add(release.version)
        releases.push(release)
      }
      continue
    }
    const bullet = /^(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(body)
    if (bullet) {
      if (entry && indent >= entry.indent + 2) entry.nested.push(bullet[1])
      else {
        close()
        entry = { head: bullet[1], nested: [], indent }
      }
    } else if (entry && (!blank || indent >= entry.indent + 2)) {
      // A wrapped line, or a further paragraph of the same bullet.
      if (entry.nested.length) entry.nested[entry.nested.length - 1] += ` ${body}`
      else entry.head += ` ${body}`
    } else {
      // Prose under a version is an entry of its own, and no bullet nests under it.
      close()
      entry = { head: body, nested: [], indent: Infinity }
    }
    blank = false
  }
  close()
  return bound(releases)
}

/** Keep the source, not the parsed bullets: the author's Markdown and line
 * wrapping should survive both editing and sealing. */
export function pending(text: string) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const at = lines.findIndex((line) => /^##\s+\[?unreleased\]?\s*#*\s*$/i.test(line.trim()))
  if (at < 0) throw Error(`CHANGELOG.md has no "## ${unreleased}" heading.`)
  let end = at + 1
  let fence = ''
  for (; end < lines.length; end++) {
    const body = lines[end].trim()
    const marker = /^(?:```+|~~~+)/.exec(body)?.[0]
    if (fence) {
      if (marker?.startsWith(fence)) fence = ''
    } else if (marker) fence = marker
    else if (/^##?\s/.test(body)) break
  }
  return {
    written: lines.slice(at + 1, end).join('\n').replace(/^\n+|\n+$/g, ''),
    seal(version: string, date: string, body: string) {
      // A stray version heading or an open fence/comment could hide older notes.
      if (/^\s*(?:>\s*)?##?\s/m.test(body))
        throw Error('Use ### for groups. The version heading is added for you.')
      const block = `## ${version} — ${date}\n\n${body}`
      const [release, after] = parse(`${block}\n\n## ${unreleased}`)
      if (!release.sections.length) throw Error('Write at least one entry before sealing the release.')
      if (!after) throw Error('Close any unfinished code fence or HTML comment before sealing the release.')
      return [...lines.slice(0, at + 1), '', ...block.split('\n'), '', ...lines.slice(end)].join(eol)
    },
  }
}

const Published = z.object({
  releases: z.array(
    z.object({
      version: z.string().regex(semver),
      date: z.string().regex(day).catch(''),
      sections: z.array(z.object({ title: z.string(), items: z.array(z.string()) })),
    })
  ),
})

/** The versions in a downloaded `changelog.json`. Throws when it is not one. */
export function read(value: unknown): Release[] {
  return bound(Published.parse(value).releases)
}

/** `changelog.json`: every published version, newest first. The oldest ones
 * are left out of a file that would otherwise outgrow what a reader accepts. */
export function publish(markdown: string) {
  const releases = parse(markdown).filter((release) => release.version !== unreleased)
  for (;;) {
    const text = JSON.stringify({ releases }) + '\n'
    if (Buffer.byteLength(text) <= limits.bytes || !releases.length) return text
    releases.pop()
  }
}

/** One version's entries as Markdown, without its `##` heading. */
export function markdown(release: Release) {
  return release.sections
    .map(({ title, items }) => (title ? `### ${title}\n\n` : '') + items.map((item) => `- ${item}\n`).join(''))
    .join('\n')
}
