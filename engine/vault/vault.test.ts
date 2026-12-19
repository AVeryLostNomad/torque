import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, link, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, compare, keys, merge, readEnv, version } from './index.ts'

describe('shareable dotenv history', () => {
  test('redacts every occurrence, quoted continuations, and inline annotations, not adjacent rows', () => {
    const file =
      '\uFEFF# notes\r\n export TOKEN = "secret \\"quoted\\" #\r\nOTHER=secret" # secret annotation\r\n' +
      "EMPTY=\r\n\r\nTOKEN=`secret\r\nsecret`\r\nURL='https://host/#fragment' # keep\r\nTOKEN=secret"
    expect(keys(file)).toEqual(['TOKEN', 'EMPTY', 'URL'])
    const shared = version(file, ['TOKEN', 'TOKEN', 'MISSING'], 'alice')
    expect(shared.privateKeys).toEqual(['TOKEN', 'MISSING'])
    expect(shared.content).toBe(
      "\uFEFF# notes\r\nTOKEN=\r\nEMPTY=\r\n\r\nTOKEN=\r\nURL='https://host/#fragment' # keep\r\nTOKEN="
    )
    expect(JSON.stringify(shared)).not.toContain('secret')
    expect(version(file.replaceAll('secret', 'different'), shared.privateKeys, 'alice', shared).changed).toEqual([])
    expect(merge(file, shared, shared)).toBe(file)
  })

  test('does not interpolate or drop duplicates, empty values or removed keys from history', () => {
    const a = version('A=first\nA=last\nB=\nC=old\nP=local', ['P'], 'alice')
    const b = version('A=second\nA=last\nC=old\nD=${P}\nP=local2', ['P'], 'bob', a)
    expect(compare(a, b)).toEqual([
      { key: 'A', before: 'first\nlast', after: 'second\nlast' },
      { key: 'D', after: '${P}' },
      { key: 'B', before: '' },
    ])
    expect(b.changed).toEqual(['A', 'D', 'B'])
    const newlyPrivate = version('C=old\nD=elided', ['D'], 'carol', b)
    expect(newlyPrivate.changed).toContain('D')
    expect(JSON.stringify(compare(undefined, { ...newlyPrivate, content: 'D=elided' }))).not.toContain('elided')
  })

  test('rejects malformed rows and never echoes a bad line or invalid private key', () => {
    for (const file of ['TOKEN="secret\nB=one', 'TOKEN="abc" secret', 'secret token', 'TOKEN=secret\0']) {
      expect(() => version(file, ['TOKEN'], 'me')).toThrow(/\.env/)
      expect(() => version(file, ['TOKEN'], 'me')).not.toThrow(/secret/)
    }
    expect(() => version('TOKEN=secret', ['TOKEN=secret'], 'me')).toThrow(/Invalid private/)
  })
})

describe('three-way dotenv synchronization', () => {
  test('combines disjoint edits, additions, removals, and duplicate occurrences in place', () => {
    const base = version('# heading\nA=1\nB=1\nA=2\nC=3\nD=4\n', [], 'alice')
    const local = '# heading\nA=one\nLOCAL=mine\nB=1 # annotation\nA=2\nC=3\n'
    const remote = version('# heading\nA=1\nB=two\nA=second\nD=4\nE=five\n', [], 'bob', base)
    const merged = merge(local, remote, base)
    expect(merged).toBe('# heading\nA=one\nLOCAL=mine\nB=two # annotation\nA=second\nE=five\n')
    expect(merge(merged, remote, remote)).toBe(merged)
  })

  test('preserves machine-only values when sharing policy changes or remote data is unredacted', () => {
    const base = version('A=1\nB=private\nC=3\n', ['B'], 'alice')
    const remote = version('A=private\nB=shared\nC=4\nD=private\n', ['A', 'D'], 'bob', base)
    const untrusted = { ...remote, content: 'A=other\nB=shared\nC=4\nD=other\n' }
    expect(merge('A=mine\nexport B="my\nsecret"\nC=3\n', untrusted, base)).toBe('A=mine\nexport B="my\nsecret"\nC=4\n')
    expect(merge('', untrusted)).toBe('B=shared\nC=4\n')
  })

  test('preserves local ordering and CRLF on independent edits but rejects conflicting reorders', () => {
    const base = version('A=1\nB=2\nC=3\n', [], 'alice')
    const local = 'B=2\r\nA=1\r\nC=3\r\n'
    expect(merge(local, version('A=1\nB=4\nC=3\nD=5\n', [], 'bob'), base)).toBe('B=4\r\nA=1\r\nC=3\r\nD=5\r\n')
    expect(() => merge(local, version('A=1\nC=3\nB=2\n', [], 'bob'), base)).toThrow(/assignment order/)
  })

  test('detects first-sync collisions, conflicting edits and deletion vs edit in either direction', () => {
    const base = version('K=original', [], 'a')
    const edit = version('K=remote-secret', [], 'b', base)
    expect(() => merge('K=mine', edit)).toThrow(/conflict for K/)
    expect(() => merge('K=mine', edit, base)).toThrow(/conflict for K/)
    expect(() => merge('K=mine', edit, base)).not.toThrow(/mine|remote-secret/)
    expect(() => merge('', edit, base)).toThrow(/conflict for K/)
    expect(() => merge('K=mine', version('', [], 'b', base), base)).toThrow(/conflict for K/)
    expect(merge('K=remote-secret', edit, base)).toBe('K=remote-secret')
  })
})

let cwd: string | undefined
afterEach(async () => {
  if (cwd) await rm(cwd, { recursive: true, force: true })
  cwd = undefined
})

const windows = process.platform === 'win32'

test('writes atomically; auto-sync refuses a divergent file, explicit resolution retains local-only data', async () => {
  cwd = await mkdtemp(join(tmpdir(), 'vault Δ '))
  const file = '.env.development.local',
    path = join(cwd, file)
  expect(await readEnv(cwd, file)).toBe('')
  const base = version('K=a\nTOKEN=peer\n', ['TOKEN'], 'alice')
  expect(await apply(cwd, file, base)).toBe('K=a\n')
  const old = await stat(path)
  if (!windows) expect(old.mode & 0o777).toBe(0o600)
  const local = 'K=mine\nTOKEN="local\nonly"\nOTHER=untracked\n'
  await writeFile(path, local)
  const remote = version('K=b\nTOKEN=peer2\n', ['TOKEN'], 'bob', base)
  await expect(apply(cwd, file, remote, base)).rejects.toThrow(/conflict for K/)
  expect(await readEnv(cwd, file)).toBe(local)
  const expected = local.replace('K=mine', 'K=b')
  expect(await apply(cwd, file, remote, base, true)).toBe(expected)
  expect(await readEnv(cwd, file)).toBe(expected)
  expect((await stat(path)).ino).not.toBe(old.ino)
  expect(await readdir(cwd)).toEqual([file])
})

test('rejects ambiguous filenames, relative paths, alternate streams and malformed suffixes', async () => {
  cwd = await mkdtemp(join(tmpdir(), 'vault '))
  for (const file of [
    '../.env',
    '.env.x/y',
    '.env.x\\y',
    '.env..local',
    '.env.',
    '.env.x:ads',
    '.env.a\0',
    '.env.a\n',
    'env',
  ]) {
    await expect(readEnv(cwd, file)).rejects.toThrow(/filename/)
    await expect(apply(cwd, file, version('A=1', [], 'me'))).rejects.toThrow(/filename/)
  }
  expect(await readdir(cwd)).toEqual([])
})

test.skipIf(windows)(
  'rejects linked, special, readable-by-others, or read-only write targets, even on force',
  async () => {
    cwd = await mkdtemp(join(tmpdir(), 'vault '))
    const file = join(cwd, '.env')
    const remote = version('K=remote', [], 'alice')
    await writeFile(file, 'K=local', { mode: 0o600 })
    await symlink(cwd, join(cwd, 'redirect'))
    await expect(readEnv(join(cwd, 'redirect'))).rejects.toThrow(/symlink/)
    await mkdir(join(cwd, '.env.dir'))
    await expect(readEnv(cwd, '.env.dir')).rejects.toThrow(/regular/)
    await symlink(file, join(cwd, '.env.alias'))
    await expect(readEnv(cwd, '.env.alias')).rejects.toThrow(/symlink/)
    await expect(apply(cwd, '.env.alias', remote, undefined, true)).rejects.toThrow(/symlink/)
    await chmod(file, 0o644)
    await expect(readEnv(cwd)).rejects.toThrow(/permissions/)
    await expect(apply(cwd, '.env', remote, undefined, true)).rejects.toThrow(/permissions/)
    await chmod(file, 0o400)
    expect(await readEnv(cwd)).toBe('K=local')
    await expect(apply(cwd, '.env', remote, undefined, true)).rejects.toThrow(/read-only/)
    await chmod(file, 0o600)
    await link(file, join(cwd, '.env.link'))
    await expect(readEnv(cwd)).rejects.toThrow(/hardlink/)
    await expect(apply(cwd, '.env.link', remote, undefined, true)).rejects.toThrow(/hardlink/)
  }
)
