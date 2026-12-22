import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmod, link, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import type { DirectRequest, Tool } from './contracts.ts'
import { archive } from './workspace/formats/archive.ts'
import { Workspace } from './workspace/safe.ts'
import { structuredTools } from './workspace/structured.ts'

let cwd: string, req: DirectRequest, tools: Tool[], reviews: string[], abort: AbortController
beforeEach(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), 'torque-structured-')))
  reviews = []
  abort = new AbortController()
  req = {
    cwd, provider: 'omp', model: 'test', prompt: '', system: '', images: [], signal: abort.signal,
    env: { API_KEY: 'never"share' },
    emit() {},
    async approve(_, detail) {
      reviews.push(detail)
      return true
    },
  }
  tools = structuredTools(new Workspace(cwd, req))
})
afterEach(() => rm(cwd, { recursive: true, force: true }))

function run(name: string, data: unknown) {
  return tools.find((t) => t.name === name)!.run(data)
}

// Independent ZIP32 fixture with reversed central order, local timestamps,
// comments and optional streaming descriptors.
type Member = [name: string, content: string, method?: number, mode?: number, descriptor?: boolean]
function zip(...entries: Member[]) {
  const local: Buffer[] = [], directory: Buffer[] = []
  let offset = 0, length = 0
  for (const [path, content, method = 8, mode = 0x81a4, descriptor] of entries) {
    const name = Buffer.from(path), data = Buffer.from(content)
    const encoded = method === 8 ? deflateRawSync(data) : data
    const head = Buffer.alloc(30), central = Buffer.alloc(46), sizes = Buffer.alloc(16)
    const extra = Buffer.from([0x55, 0x54, 5, 0, 1, 5, 0, 0, 0])
    sizes.writeUInt32LE(0x08074b50)
    sizes.writeUInt32LE(crc32(data), 4)
    sizes.writeUInt32LE(encoded.length, 8)
    sizes.writeUInt32LE(data.length, 12)
    head.writeUInt32LE(0x04034b50)
    head.writeUInt16LE(20, 4)
    head.writeUInt16LE(descriptor ? 0x808 : 0x800, 6)
    head.writeUInt16LE(method, 8)
    if (!descriptor) sizes.copy(head, 14, 4)
    head.writeUInt16LE(name.length, 26)
    head.writeUInt16LE(extra.length, 28)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(0x0314, 4)
    head.copy(central, 6, 4)
    sizes.copy(central, 16, 4)
    central.writeUInt16LE(3, 32)
    central.writeUInt16LE(mode, 40)
    central.writeUInt32LE(offset, 42)
    const record = Buffer.concat([head, name, extra, encoded, ...(descriptor ? [sizes] : [])])
    const meta = Buffer.concat([central, name, extra, Buffer.from('abc')])
    local.push(record)
    directory.unshift(meta)
    offset += record.length
    length += meta.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(4, 20)
  return Buffer.concat([...local, ...directory, end, Buffer.from('done')])
}

const zipEdit = { path: 'files.zip', member: 'src/file', oldText: 'before\r\n', newText: 'after\nchanged\n' }
const editZip = (input = {}) => run('zip_edit', { ...zipEdit, ...input })
const member: Member = [zipEdit.member, zipEdit.oldText]

test('stored and deflated ZIP replacements preserve other local records, descriptors, offsets, comments and mode', async () => {
  const file = join(cwd, zipEdit.path)
  const build = (text: string, method: number) => zip(['src/', '', 0, 0x41ed], ['first', 'a\0b'],
    [zipEdit.member, text, method, 0x81a4, method === 8], ['last', 'unchanged', 0])
  for (const method of [0, 8]) {
    await writeFile(file, build(zipEdit.oldText, method))
    if (process.platform !== 'win32') await chmod(file, 0o640)
    await editZip()
    const review = reviews.at(-1)!
    expect(review).toContain(zipEdit.path)
    expect(review).toContain(zipEdit.member)
    expect(review).toContain(JSON.stringify(zipEdit.oldText))
    expect(review).toContain(JSON.stringify(zipEdit.newText))
    const result = await readFile(file)
    expect(result).toEqual(build(zipEdit.newText, method))
    expect(archive(file, result, 'last')?.bytes?.toString()).toBe('unchanged')
    expect(archive(file, result, zipEdit.member)?.bytes?.toString()).toBe(zipEdit.newText)
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o640)
    await editZip({ oldText: zipEdit.newText, newText: '' })
    expect(await readFile(file)).toEqual(build('', method))
  }
})

test('ZIP rejects traversal, private names, ambiguous paths, links, forged headers, binary and large content', async () => {
  const file = join(cwd, zipEdit.path)
  const swapped = zip(member), encrypted = zip(member), linked = zip(member), overlap = zip(member, ['second', 'abc'])
  swapped[30] ^= 1
  encrypted[6] |= 1
  linked.writeUInt16LE(0x756e, 30 + member[0].length)
  overlap.writeUInt32LE(0, overlap.readUInt32LE(overlap.length - 10) + 42)
  for (const bytes of [
    swapped, encrypted, linked, overlap, zip(member, ['../trick', 'bad']), zip(member, ['.env', 'bad']),
    zip(member, ['link', 'target', 0, 0xa1ff]), zip(member, ['SRC/File', 'other']), zip(member, ['src', 'collision']),
    zip([member[0], 'a\0b']), zip([member[0], 'x'.repeat(17_000)]), zip([member[0], 'not expected']),
  ]) {
    await writeFile(file, bytes)
    await expect(editZip()).rejects.toThrow()
    expect(await readFile(file)).toEqual(bytes)
  }
  await writeFile(file, zip(member))
  for (const change of [{ path: '../files.zip' }, { path: '.env.zip' }, { member: '.npmrc' }, { member: '../src/file' },
    { newText: 'never"share' }, { newText: 'password=abcdefghijklmnop' }, { newText: '\ud800' }, { newText: '\n'.repeat(10_000) }])
    await expect(editZip(change)).rejects.toThrow()
  expect(reviews).toEqual([])
})

test('ZIP denial, concurrent writes and cancellation never publish a staged edit', async () => {
  const file = join(cwd, zipEdit.path), original = zip(member), other = zip(member, ['second', 'user change'])
  await writeFile(file, original)
  req.approve = async () => false
  await expect(editZip()).rejects.toThrow('denied')
  expect(await readFile(file)).toEqual(original)
  req.approve = async () => { await writeFile(file, other); return true }
  await expect(editZip()).rejects.toThrow('Stale')
  req.approve = async () => { abort.abort(); return true }
  await expect(editZip()).rejects.toThrow()
  expect(await readFile(file)).toEqual(other)
  expect(await readdir(cwd)).toEqual([zipEdit.path])
})

const path = 'data.sqlite3'
const database = () => join(cwd, path)
function fixture(...statements: string[]) {
  const db = new Database(database(), { create: true })
  try {
    db.run('CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT UNIQUE)')
    db.run("INSERT INTO items VALUES (1,'first'), (2,'other')")
    for (const statement of statements) db.run(statement)
  } finally {
    db.close()
  }
}
function rows(sql = 'SELECT * FROM items ORDER BY id') {
  const db = new Database(database(), { readonly: true, safeIntegers: true })
  try {
    return db.query(sql).all()
  } finally {
    db.close()
  }
}
const integer = (column: string, value: string | number) => ({ column, type: 'integer', value })
const text = (column: string, value: string) => ({ column, type: 'text', value })
const title = (value: string) => text('title', value)
const editRow = (input = {}) => run('sqlite_edit', { path, table: 'items', op: 'update', key: [integer('id', 1)], fields: [title('updated')], ...input })

test('SQLite previews exact typed rows, binds composite keys, honors defaults, and changes only the requested row', async () => {
  fixture('CREATE TABLE "work items" (part INTEGER, label TEXT, amount REAL, title TEXT DEFAULT \'initial\', PRIMARY KEY(part,label)) WITHOUT ROWID')
  const part = '9223372036854775806', label = "x' OR 1=1 --", table = 'work items'
  const key = [text('label', label), integer('part', part)]
  const query = 'SELECT * FROM "work items"'
  await editRow({ table, key, op: 'insert', fields: [{ column: 'amount', type: 'real', value: 2.5 }] })
  expect(rows(query)).toEqual([{ part: BigInt(part), label, amount: 2.5, title: 'initial' }])
  expect(reviews[1]).toContain(part)
  expect(reviews[1]).toContain('initial')
  expect(reviews[1]).toContain('2.5')
  await editRow({ table, key, expected: [title('initial')], fields: [title('next'), { column: 'amount', type: 'null', value: null }] })
  expect(reviews[3]).toContain('initial')
  expect(reviews[3]).toContain('next')
  expect(reviews[3]).toContain('"amount":null')
  expect(rows(query)).toEqual([{ part: BigInt(part), label, amount: null, title: 'next' }])
  await editRow({ table, key, op: 'delete', fields: undefined })
  expect(reviews[5]).toContain('next')
  expect(rows(query)).toEqual([])
  expect(rows()).toEqual([{ id: 1n, title: 'first' }, { id: 2n, title: 'other' }])
})

test('SQLite grows an isolated snapshot across pages and refuses to approve an oversized full-row preview', async () => {
  fixture('CREATE INDEX by_title ON items(title)')
  const body = 'record'.repeat(1100)
  await editRow({ fields: [title(body)] })
  expect(rows()).toEqual([{ id: 1n, title: body }, { id: 2n, title: 'other' }])
  const original = await readFile(database())
  await expect(editRow({ fields: [title('\n'.repeat(6500))] })).rejects.toThrow('approval preview')
  expect(await readFile(database())).toEqual(original)
})

test('inspection and mutation each require consent; stale rows and changes during approval are never overwritten', async () => {
  fixture()
  const original = await readFile(database())
  req.approve = async () => false
  await expect(editRow()).rejects.toThrow('denied')
  req.approve = async (_, detail, target) => {
    reviews.push(detail)
    return typeof target === 'object' && target.category === 'file-read'
  }
  await expect(editRow()).rejects.toThrow('denied')
  expect(reviews[1]).toContain('first')
  expect(reviews[1]).toContain('updated')
  expect(await readFile(database())).toEqual(original)
  expect(await readdir(cwd)).toEqual([path])
  req.approve = async (heading) => {
    if (!heading.startsWith('Inspect')) {
      const db = new Database(database())
      db.run("UPDATE items SET title='mine' WHERE id=2")
      db.close()
    }
    return true
  }
  await expect(editRow()).rejects.toThrow('Stale')
  expect(rows()).toEqual([{ id: 1n, title: 'first' }, { id: 2n, title: 'mine' }])
})

test('SQLite refuses incomplete keys, silent type coercion, conflicts, stale predicates, private fields and raw SQL', async () => {
  fixture('CREATE TABLE parts (id INTEGER, region TEXT, title TEXT, PRIMARY KEY(id, region))',
    'CREATE TABLE hidden (id INTEGER PRIMARY KEY, title TEXT, api_key TEXT)',
    'CREATE TABLE no_key (id INTEGER, title TEXT)')
  const original = await readFile(database())
  for (const change of [
    { table: 'parts' }, { table: 'no_key' }, { table: 'hidden' }, { table: 'items; DROP TABLE parts' },
    { key: [text('id', '1')] }, { key: [integer('id', 1), integer('id', 2)] }, { key: [integer('id', 25)] },
    { fields: [integer('title', 8)] }, { fields: [integer('id', 2)] }, { fields: [title('other')] }, { fields: [title('first')] },
    { fields: [title('never"share')] }, { fields: [title('ok'), title('second')] }, { expected: [title('stale')] },
    { key: [integer('id', '9223372036854775808')] }, { sql: 'DROP TABLE items' }, { op: 'insert' }, { op: 'delete' },
  ]) await expect(editRow(change)).rejects.toThrow()
  expect(reviews.every((review) => !review.includes('primary key'))).toBe(true)
  expect(await readFile(database())).toEqual(original)
})

test('malicious schema effects, BLOBs, invalid text and secrets are rejected before a write preview', async () => {
  for (const statement of [
    'CREATE TRIGGER touch AFTER UPDATE ON items BEGIN DELETE FROM items WHERE id=2; END',
    'CREATE VIEW v AS SELECT randomblob(1000000000)',
    'CREATE VIRTUAL TABLE search USING fts5(body)',
    'CREATE TABLE bad (n INTEGER DEFAULT (length(randomblob(1000000000))))',
    'CREATE TABLE bad (n INTEGER CHECK (n>0))',
    'CREATE TABLE bad (n INTEGER REFERENCES items(id) ON DELETE CASCADE)',
    'CREATE TABLE bad (n INTEGER, v AS (n+1))',
    'CREATE INDEX lower_idx ON items(lower(title))',
    "UPDATE items SET title=x'616263' WHERE id=1",
    "UPDATE items SET title=CAST(x'610062' AS TEXT) WHERE id=1",
    "UPDATE items SET title='never\"share' WHERE id=1",
  ]) {
    fixture(statement)
    const original = await readFile(database())
    await expect(editRow()).rejects.toThrow()
    expect(await readFile(database())).toEqual(original)
    await rm(database())
  }
  expect(reviews.every((review) => !review.includes('primary key'))).toBe(true)
})

test('SQLite refuses WAL snapshots, sidecars including those appearing at approval, and malformed headers', async () => {
  fixture()
  const original = await readFile(database())
  for (const suffix of ['-shm', '-wal', '-journal']) {
    await writeFile(database() + suffix, '')
    await expect(editRow()).rejects.toThrow('sidecar')
    await rm(database() + suffix)
  }
  const wal = Buffer.from(original)
  wal[18] = wal[19] = 2
  await writeFile(database(), wal)
  await expect(editRow()).rejects.toThrow('WAL')
  await writeFile(database(), original.subarray(0, 512))
  await expect(editRow()).rejects.toThrow('consistent')
  await writeFile(database(), original)
  req.approve = async (heading) => {
    if (!heading.startsWith('Inspect')) await writeFile(database() + '-journal', '')
    return true
  }
  await expect(editRow()).rejects.toThrow('sidecar')
  expect(await readFile(database())).toEqual(original)
})

test('SQLite refuses active transactions even before there is a journal and releases its probe lock', async () => {
  fixture()
  const db = new Database(database())
  try {
    db.run('BEGIN IMMEDIATE')
    await expect(editRow()).rejects.toThrow('lock SQLite')
    expect(await readdir(cwd)).toEqual([path])
    expect(db.query('SELECT title FROM items WHERE id=1').get()).toEqual({ title: 'first' })
    db.run('ROLLBACK')
  } finally {
    db.close()
  }
  await editRow()
  expect(rows()[0]).toEqual({ id: 1n, title: 'updated' })
})

test('both tools reject filesystem links and private targets even with consent', async () => {
  fixture()
  const file = join(cwd, zipEdit.path)
  const original = await readFile(database())
  await writeFile(file, zip(member))
  for (const relative of ['.env.db', 'secrets.sqlite', 'credentials.db', '../data.db', '.git/app.db'])
    await expect(editRow({ path: relative })).rejects.toThrow(/Unsafe|private/)
  await link(database(), join(cwd, 'alias.db'))
  await link(file, join(cwd, 'alias.zip'))
  await expect(editRow()).rejects.toThrow('hard link')
  await expect(editZip()).rejects.toThrow('hard link')
  if (process.platform !== 'win32') {
    await symlink(path, join(cwd, 'other.db'))
    await symlink(zipEdit.path, join(cwd, 'other.zip'))
    await expect(editRow({ path: 'other.db' })).rejects.toThrow('symlink')
    await expect(editZip({ path: 'other.zip' })).rejects.toThrow('symlink')
  }
  expect(await readFile(database())).toEqual(original)
  expect(await readFile(file)).toEqual(zip(member))
})
