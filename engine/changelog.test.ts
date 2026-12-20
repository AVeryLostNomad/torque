import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import manifest from '../package.json'
import { base, check, cut, json, next, notes, type Desk } from '../tools/changelog.ts'
import { limits, markdown, parse, publish, read, unreleased } from './changelog.ts'

const cleanup: Array<() => unknown> = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
})
const repo = resolve(import.meta.dir, '..')

test('the changelog in the repository describes the version being built', () => {
  const releases = parse(readFileSync(join(repo, 'CHANGELOG.md'), 'utf8'))
  expect(releases[0].version).toBe(unreleased)
  const versions = releases.slice(1)
  expect(versions.length).toBeGreaterThan(0)
  for (const { version, date, sections } of versions) {
    expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(sections.length).toBeGreaterThan(0)
  }
  // Wrapped lines are one entry, and nothing was cut short.
  for (const item of releases.flatMap((r) => r.sections).flatMap((s) => s.items)) {
    expect(item).not.toContain('\n')
    expect(item.endsWith('…')).toBe(false)
  }
  expect(check(repo)).toContain(manifest.version)
})

test('a changelog is read the way people write one', () => {
  const releases = parse(
    [
      '\ufeff# Changelog',
      'Words before any version are not entries.',
      '- nor is this',
      '',
      '## [Unreleased]',
      '',
      '## [1.2.0] - 2026-01-05',
      '### Added',
      '* **Bold** thing that',
      '  wraps onto another line',
      '- A [link](https://example.com) and `code`',
      '+ Parent.',
      '  - child one',
      '  - child two',
      '    continues',
      '1. numbered',
      '> - quoted',
      '### Fixed: ###',
      '- [x] a ticked task',
      '',
      '  with a second paragraph',
      '<!-- - hidden',
      '- also hidden -->',
      '```sh',
      '- not an entry',
      '## 9.9.9',
      '```',
      '---',
      '## v1.1.0 (2025-12-01)',
      'Prose without a bullet',
      'spanning two lines.',
      '',
      '- a bullet without a group',
      '',
      '**Fixed:**',
      '- after a bold group',
      '### Empty group',
      '## 1.0.0-rc.1 — 2025-13-40',
      '- a date that is none',
      '## Notes for packagers',
      '- not an entry either',
      '## 1.1.0',
      '- a version written twice keeps its first section',
      '[1.2.0]: https://example.com/compare/v1.1.0...v1.2.0',
    ].join('\r\n')
  )
  expect(releases).toEqual([
    { version: unreleased, date: '', sections: [] },
    {
      version: '1.2.0',
      date: '2026-01-05',
      sections: [
        {
          title: 'Added',
          items: [
            '**Bold** thing that wraps onto another line',
            'A [link](https://example.com) and `code`',
            'Parent: child one; child two continues',
            'numbered',
            'quoted',
          ],
        },
        { title: 'Fixed', items: ['a ticked task with a second paragraph'] },
      ],
    },
    {
      version: '1.1.0',
      date: '2025-12-01',
      sections: [
        { title: '', items: ['Prose without a bullet spanning two lines.', 'a bullet without a group'] },
        { title: 'Fixed', items: ['after a bold group'] },
      ],
    },
    { version: '1.0.0-rc.1', date: '', sections: [{ title: '', items: ['a date that is none'] }] },
  ])
  expect(parse('')).toEqual([])
  expect(parse('## 1.0\n- not a version\n## 1.0.0.1\n- nor this\n## 1.0.0beta\n- nor this')).toEqual([])
})

test('a changelog of any size is cut down to what the app will show', () => {
  const long = 'word '.repeat(400)
  const many = Array.from({ length: limits.releases + 20 }, (_, i) => `## ${limits.releases + 20 - i}.0.0\n- entry\n`)
  const groups = Array.from({ length: limits.sections + 3 }, (_, i) => `### ${'Group'.repeat(20)} ${i}\n- entry\n`)
  const items = Array.from({ length: limits.items + 30 }, (_, i) => `- entry ${i}\n`)
  const releases = parse(`## 999.0.0\n- ${long}\n${groups.join('')}### Many\n${items.join('')}` + many.join(''))
  expect(releases).toHaveLength(limits.releases)
  expect(releases[0].sections).toHaveLength(limits.sections)
  expect(releases[0].sections[0].items[0]).toHaveLength(limits.item)
  expect(releases[0].sections[0].items[0].endsWith('…')).toBe(true)
  expect(releases[0].sections[1].title).toHaveLength(limits.title)
  expect(parse(`## 1.0.0\n${items.join('')}`)[0].sections[0].items).toHaveLength(limits.items)
  // Text beyond the part that is read is not a version.
  expect(parse(`## 2.0.0\n- entry\n${' '.repeat(limits.source)}\n## 1.0.0\n- late`)).toHaveLength(1)
})

test('a published changelog lists versions only, fits its size, and reads back the same', () => {
  const text = '## Unreleased\n- soon\n## 0.3.0 — 2026-02-01\n### New\n- **Shiny**\n## 0.2.0\n- older\n'
  const file = publish(text)
  expect(JSON.parse(file)).toEqual({
    releases: [
      { version: '0.3.0', date: '2026-02-01', sections: [{ title: 'New', items: ['**Shiny**'] }] },
      { version: '0.2.0', date: '', sections: [{ title: '', items: ['older'] }] },
    ],
  })
  expect(read(JSON.parse(file))).toEqual(parse(text).slice(1))
  // The oldest versions make room when the file would be too large to accept.
  const item = 'x'.repeat(limits.item)
  const big = Array.from(
    { length: limits.releases },
    (_, i) => `## ${limits.releases - i}.0.0\n${`- ${item}\n`.repeat(limits.items)}`
  ).join('')
  const capped = publish(big)
  expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(limits.bytes)
  const kept = read(JSON.parse(capped))
  expect(kept.length).toBeGreaterThan(0)
  expect(kept.length).toBeLessThan(limits.releases)
  expect(kept[0].version).toBe(`${limits.releases}.0.0`)
})

test('a downloaded changelog is checked and bounded before anything is shown', () => {
  const entry = { version: '1.0.0', date: '2026-01-01', sections: [{ title: 'New', items: ['one'] }] }
  expect(read({ releases: [{ ...entry, extra: true }], later: 1 })).toEqual([entry])
  expect(read({ releases: [{ ...entry, date: 'yesterday' }] })).toEqual([{ ...entry, date: '' }])
  const wide = { ...entry, sections: [{ title: 't'.repeat(90), items: Array(200).fill('i'.repeat(5000)) }] }
  const [bounded] = read({ releases: [wide] })
  expect(bounded.sections[0].title).toHaveLength(limits.title)
  expect(bounded.sections[0].items).toHaveLength(limits.items)
  expect(bounded.sections[0].items[0]).toHaveLength(limits.item)
  expect(read({ releases: Array(limits.releases + 5).fill(entry) })).toHaveLength(limits.releases)
  for (const bad of [
    null,
    [],
    { releases: 'none' },
    { releases: [{ ...entry, version: 'latest' }] },
    { releases: [{ ...entry, sections: [{ title: 'New', items: [1] }] }] },
    { releases: [{ version: '1.0.0', date: '' }] },
  ])
    expect(() => read(bad)).toThrow()
})

// A checkout with only what the tool reads and writes.
function checkout(version: string, changelog: string) {
  const root = mkdtempSync(join(tmpdir(), 'torque-changelog-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'package.json'), `{\n  "name": "demo",\n  "version": "${version}",\n  "private": true\n}\n`)
  writeFileSync(join(root, 'CHANGELOG.md'), changelog)
  return root
}

test('a version without entries cannot be released', () => {
  const head = '# Changelog\n\n## Unreleased\n\n- Something new\n\n'
  expect(() => check(checkout('0.2.0', `${head}## 0.1.0 — 2026-01-01\n\n- First\n`))).toThrow(
    'CHANGELOG.md has no section for 0.2.0'
  )
  expect(() => check(checkout('0.2.0', `${head}## 0.2.0 — 2026-02-01\n\n### New\n\n## 0.1.0\n\n- First\n`))).toThrow(
    'The 0.2.0 section of CHANGELOG.md is empty'
  )
  expect(() => notes(checkout('0.2.0', head))).toThrow('no section for 0.2.0')
  expect(() => check(checkout('next', head))).toThrow('package.json has no X.Y.Z version')
  expect(check(checkout('0.1.0', `${head}## 0.1.0 — 2026-01-01\n\n- First\n- Second\n`))).toBe(
    'CHANGELOG.md describes 0.1.0: 2 entries.'
  )
})

const head = '# Changelog\n\nIntro.\n\n## Unreleased\n\n'
const written = '### New\n\n- **Run menu.** Lists what a project\n  can run.\n\n### Fixed\n\n- A crash\n\n'
const earlier = '## 0.1.0 — 2026-01-01\n\n- First\n'
const desk: Desk = {
  git(command, ...args) {
    if (command === 'rev-parse') return 'tagged\n'
    if (command === 'log' && args.includes('tagged..HEAD'))
      return 'Zoom in\0Use the mouse wheel to zoom.\n\0Fix a crash\0\0'
    if (command === 'diff' && args.includes('tagged')) return ' preview.rs | 9 +++++++--\n'
  },
  ask: async () => '',
  editor: (text) => text,
  today: () => '2026-02-03',
}

test('a version step carries and resets the smaller parts; older and duplicate versions are refused', async () => {
  expect(next('2.9.12', 'patch')).toBe('2.9.13')
  expect(next('2.9.12', 'minor')).toBe('2.10.0')
  expect(next('2.9.12', 'major')).toBe('3.0.0')
  expect(next('2.9.12', '2.10.1')).toBe('2.10.1')
  expect(() => next('0.1.0', 'v0.2')).toThrow('X.Y.Z')
  expect(() => next('0.1.0', '0.0.9')).toThrow('0.0.9 is older than 0.1.0')
  const root = checkout('0.1.0', head + written + earlier)
  await expect(cut(root, '0.1.0', desk)).rejects.toThrow('already has a section for 0.1.0')
  await expect(cut(checkout('0.1.0', earlier), 'minor', desk)).rejects.toThrow('Unreleased')
})

test('a release tag wins over the manifest history; without it find the current version, not any script edit', () => {
  const history: Desk['git'] = (cmd, ...args) => {
    if (cmd === 'log' && args.includes('package.json') && args.some((arg) => arg.includes('0\\.1\\.0')))
      return 'version-commit\n'
  }
  expect(base((cmd, ...args) => args.includes('refs/tags/v0.1.0^{commit}') ? 'release\n' : history(cmd, ...args),
    '0.1.0')).toBe('release')
  expect(base(history, '0.1.0')).toBe('version-commit')
  expect(base(history, '0.1.1')).toBeUndefined()
})

test('the writer sees their own Markdown before suggestions, edits it and seals only the saved notes', async () => {
  const root = checkout('0.1.0', head + written + earlier)
  let prompt = ''
  let draft = ''
  const result = await cut(root, 'minor', {
    ...desk,
    async ask(question) {
      prompt = question.prompt
      return '```markdown\n### New\n\n- Zoom in.\n\n### Fixed\n\n- A crash\n```'
    },
    editor(text) {
      draft = text
      return text.replace('Zoom in.', 'Zoom with the mouse wheel.').replace('- A crash', '; - A crash')
    },
  })
  expect(JSON.parse(prompt)).toMatchObject({
    written: written.trim(),
    log: expect.stringContaining('Zoom in\nUse the mouse wheel to zoom.'),
    diff: expect.stringContaining('preview.rs'),
  })
  expect(draft).toStartWith(written.replace('can run.', 'can run.\n- Zoom in.'))
  expect(result).toContain('push to main')
  const edited = '### New\n\n- **Run menu.** Lists what a project\n  can run.\n- Zoom with the mouse wheel.\n\n### Fixed'
  expect(readFileSync(join(root, 'CHANGELOG.md'), 'utf8')).toBe(
    `${head}## 0.2.0 — 2026-02-03\n\n${edited}\n\n${earlier}`
  )
  expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(
    '{\n  "name": "demo",\n  "version": "0.2.0",\n  "private": true\n}\n'
  )
  expect(check(root)).toBe('CHANGELOG.md describes 0.2.0: 2 entries.')
  expect(notes(root)).toBe('### New\n\n- **Run menu.** Lists what a project can run.\n- Zoom with the mouse wheel.\n')
  expect(notes(root, '0.1.0')).toBe('- First\n')
  expect(markdown(read(JSON.parse(json(root)))[0])).toBe(notes(root))
})

test('a failed model leaves raw subjects commented out, and Windows files keep CRLF and version metadata', async () => {
  const root = checkout('0.1.0', '## Unreleased\r\n\r\n- Next\r\n\r\n## 0.1.0\r\n\r\n- First\r\n')
  mkdirSync(join(root, 'assets'))
  const resource = join(root, 'assets/torque.rc')
  const rc = ' FILEVERSION 0,1,0,0\r\n PRODUCTVERSION 0,1,0,0\r\n' +
    ' VALUE "FileVersion", "0.1.0\\0"\r\n VALUE "ProductVersion", "0.1.0\\0"\r\n'
  writeFileSync(resource, rc)
  const manifest = join(root, 'package.json')
  const before = readFileSync(manifest, 'utf8').replaceAll('\n', '\r\n')
  writeFileSync(manifest, before)
  let draft = ''
  await cut(root, 'patch', {
    ...desk,
    ask: async () => { throw Error('offline') },
    editor(text) {
      draft = text
      return text.replaceAll('\n', '\r\n')
    },
  })
  expect(draft).toStartWith('- Next\n\n')
  expect(draft).toContain('; No model answered')
  expect(draft).toContain('; - Zoom in\n; - Fix a crash')
  expect(readFileSync(join(root, 'CHANGELOG.md'), 'utf8')).toBe(
    '## Unreleased\r\n\r\n## 0.1.1 — 2026-02-03\r\n\r\n- Next\r\n\r\n## 0.1.0\r\n\r\n- First\r\n'
  )
  expect(readFileSync(manifest, 'utf8')).toBe(before.replace('0.1.0', '0.1.1'))
  expect(readFileSync(resource, 'utf8')).toBe(rc.replaceAll('0,1,0,0', '0,1,1,0').replaceAll('0.1.0', '0.1.1'))
  expect(check(root)).toContain('0.1.1')
  writeFileSync(resource, rc)
  expect(() => check(root)).toThrow('does not match')
})

test('an empty Unreleased section can be drafted from scratch, but unchanged comments never seal', async () => {
  const root = checkout('0.1.0', head + earlier)
  await expect(cut(root, 'patch', desk)).rejects.toThrow('Empty draft')
  await cut(root, 'patch', { ...desk, ask: async () => '### Improved\n\n- Zoom with the mouse wheel.' })
  expect(notes(root)).toBe('### Improved\n\n- Zoom with the mouse wheel.\n')
})

test('editor failure, clearing the file, invalid headings and unfinished markup leave all files untouched', async () => {
  const text = head + written + earlier
  const root = checkout('0.1.0', text)
  const before = readFileSync(join(root, 'package.json'), 'utf8')
  const cases = [
    [undefined, 'editor failed'],
    ['', 'Empty draft'],
    ['; ignored\r\n', 'Empty draft'],
    ['### New\n', 'at least one entry'],
    ['- Next\n## 9.9.9\n- Extra', 'Use ###'],
    ['- Next\n<!--', 'unfinished'],
  ] as const
  for (const [saved, message] of cases) {
    await expect(cut(root, 'major', { ...desk, editor: () => saved })).rejects.toThrow(message)
    expect(readFileSync(join(root, 'CHANGELOG.md'), 'utf8')).toBe(text)
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(before)
  }
})
