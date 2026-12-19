import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { link, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync, gzipSync } from 'node:zlib'
import type { Tool } from '../contracts.ts'
import { workspaceTools } from '../workspace.ts'

let cwd: string, tools: Tool[], approvals: string[], consent: boolean
beforeEach(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), 'torque-read-')))
  approvals = []
  consent = false
  const workspace = await workspaceTools({
    cwd, provider: 'omp', model: 'test', prompt: '', system: '', images: [],
    signal: new AbortController().signal,
    emit() {},
    mcp: { command: '', args: [], env: {} },
    async approve(title) {
      approvals.push(title)
      return consent
    },
  })
  tools = workspace.tools
})
afterEach(() => rm(cwd, { recursive: true, force: true }))

async function read(path: string, summary = false) {
  return (await tools.find((tool) => tool.name === 'read')!.run({ path, summary })).text
}

function write(path: string, data: string | Uint8Array) {
  return writeFile(join(cwd, path), data)
}

test('SQLite requires consent per snapshot, quotes names and binds keys; no views, credentials or SQL', async () => {
  const path = join(cwd, 'sample.sqlite3')
  const db = new Database(path, { create: true })
  db.run('CREATE TABLE "work items" (id TEXT PRIMARY KEY, title TEXT, password TEXT, payload BLOB, calculated AS (upper(title)))')
  db.run(`INSERT INTO "work items" VALUES ('key', 'first', 'classified', x'1122'), ('other', 'second', null, null)`)
  db.run('CREATE VIEW danger AS SELECT randomblob(1000000)')
  db.run('CREATE TABLE credentials (data TEXT)')
  db.close()
  const original = await readFile(path)
  await expect(read('sample.sqlite3')).rejects.toThrow('denied')
  consent = true
  const tables = await read('sample.sqlite3')
  expect(tables).toContain('work items')
  expect(tables).not.toMatch(/danger|credentials/)
  const row = await read('sample.sqlite3:work items:key')
  expect(row).toContain('first')
  expect(row).toContain('[blob: 2 bytes]')
  expect(row).not.toMatch(/classified|password|second|calculated/)
  expect(await read('sample.sqlite3:work items?columns=title&offset=1&limit=1')).toContain('{"title":"second"}')
  expect(approvals).toHaveLength(4)
  expect(await read("sample.sqlite3:work items:' OR 1=1 --")).toContain('(no rows)')
  await expect(read('sample.sqlite3:danger')).rejects.toThrow('Unknown')
  await expect(read('sample.sqlite3:work items?columns=password')).rejects.toThrow('private')
  await expect(read('sample.sqlite3?q=DROP TABLE credentials')).rejects.toThrow('option')
  await expect(read('sample.sqlite3:work items?where=1')).rejects.toThrow('option')
  await expect(tools.find((tool) => tool.name === 'write')!.run({ path: 'sample.sqlite3', content: 'no' })).rejects.toThrow('private')
  expect(await readFile(path)).toEqual(original)
})

test('private names and indirect filesystem paths remain unavailable even with database consent', async () => {
  consent = true
  await write('private.txt', 'unrelated')
  for (const path of [
    '.env.db', 'secrets.sqlite', '.git/cache.db', '../outside.db', 'settings.local.json.sqlite', 'app.sqlite-wal',
    'credentials.csv', 'secrets.jsonl', 'auth.ipynb', 'tokens.zip', 'service-account.tar.gz', 'client_secret.pdf',
  ])
    await expect(read(path)).rejects.toThrow(/private|Unsafe/)
  expect(approvals).toHaveLength(0)
  await link(join(cwd, 'private.txt'), join(cwd, 'linked.db'))
  await expect(read('linked.db')).rejects.toThrow('hard link')
  if (process.platform !== 'win32') {
    await symlink('private.txt', join(cwd, 'redirect.db'))
    await expect(read('redirect.db')).rejects.toThrow('symlink')
  }
})

test('JSON filters stream only own fields, with paging and scoped JSONL ranges', async () => {
  await write('data.json', '{"items":[{"display name":"one"},{"display name":"two"},{"display name":"three"}]}')
  expect(await read('data.json?q=.items[]["display name"]&offset=1&limit=1&raw=true')).toBe('two\n[more results: offset=2]')
  expect(await read('data.json?q=.constructor')).toBe('(no matches)')
  await expect(read('data.json?q=.items | system("echo no")')).rejects.toThrow('JSON path')
  await write('log.jsonl', '{"id":1}\n{"id":2}\n{"id":3}\n')
  expect(await read('log.jsonl:2-3?q=.id')).toBe('2\n3')
  await write('log.jsonl', '{"id":"ghp\\u005f123456789012345678901"}')
  await expect(read('log.jsonl?q=.id&raw=true')).rejects.toThrow('credentials')
})

test('CSV pagination uses records rather than physical lines and preserves quotes', async () => {
  await write('people.csv', '\uFEFFid,name,description\r\n1,"A, B","hello\r\nworld"\r\n2,"C ""quoted""",\r\n')
  const row = await read('people.csv?offset=1&columns=name,description&limit=1')
  expect(row).toContain(JSON.stringify({ name: 'C "quoted"', description: '' }))
  expect(row).not.toContain('world')
  expect(await read('people.csv:2:raw')).toBe('1,"A, B","hello')
  await write('members.tsv', 'name\tpassword\nmember\tclassified\n')
  expect(await read('members.tsv')).not.toContain('classified')
  await expect(read('members.tsv:2:raw')).rejects.toThrow('private')
  await write('bad.csv', 'a,b\n1,"unfinished')
  await expect(read('bad.csv')).rejects.toThrow('Malformed')
})

test('notebooks and summaries include only requested source, never outputs or execution', async () => {
  await write('work.ipynb', JSON.stringify({ nbformat: 4, cells: [
    { cell_type: 'markdown', source: '# Earlier' },
    { cell_type: 'code', source: ['print(', '"selected")'], outputs: [{ text: 'hidden' }] },
  ] }))
  const summary = await read('work.ipynb:2', true)
  expect(summary).toContain('print("selected")')
  expect(summary).not.toMatch(/Earlier|hidden/)
  await write('notes.txt', ['outside', '# Intro', ...Array(80).fill('body'), '# End', 'outside'].join('\n'))
  const extract = await read('notes.txt:2-83:summary')
  expect(extract).toContain('# Intro')
  expect(extract).toContain('# End')
  expect(extract).not.toContain('outside')
  expect(extract.split('\n').length).toBeLessThan(20)
})

// Single-disk, deflated ZIP with Unix mode bits and a central directory.
function zip(entries: [string, string, number?, number?][]) {
  const locals: Buffer[] = [], directory: Buffer[] = []
  let offset = 0
  for (const [path, text, mode = 0x81a4, size] of entries) {
    const name = Buffer.from(path), data = Buffer.from(text), packed = deflateRawSync(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(size ?? data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, packed)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(0x0314, 4)
    local.copy(central, 6, 4)
    central.writeUInt16LE(mode, 40)
    central.writeUInt32LE(offset, 42)
    directory.push(central, name)
    offset += local.length + name.length + packed.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(Buffer.concat(directory).length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...directory, end])
}

test('ZIP scopes selectors to members, rejects links, private names, forged or oversized payloads', async () => {
  await write('sample.zip', zip([
    ['docs/data.json', '{"nested":[2,4]}'], ['docs/file', 'first\nsecond'], ['../escape', 'bad'],
    ['docs/.env.local', 'bad'], ['link', 'docs/file', 0xa1ff], ['oversized', 'tiny', undefined, 9_000_000],
    ['forged', 'A'.repeat(100_000), undefined, 2], ['unsafe', 'api_key=example_secret_token_value'],
  ]))
  expect(await read('sample.zip')).not.toMatch(/escape|env|link/)
  expect(await read('sample.zip::2')).toBe('docs/file\t12 bytes')
  expect(await read('sample.zip:docs/file:2')).toBe('second')
  expect(await read('sample.zip:docs/data.json?q=.nested[1]')).toBe('4')
  for (const member of ['../escape', 'docs/.env.local', 'link', 'oversized', 'forged', 'unsafe'])
    await expect(read('sample.zip:' + member)).rejects.toThrow()
})

test('tar and gzip tar serve selected regular files without extracting to disk', async () => {
  const archive = new Bun.Archive({ 'src/demo.ts': 'first\nsecond', '.env.local': 'hidden' })
  const data = Buffer.from(await archive.bytes())
  await write('src.tar', data)
  await write('src.tgz', gzipSync(data))
  for (const path of ['src.tar', 'src.tgz']) {
    expect(await read(path)).toContain('src/demo.ts')
    expect(await read(path)).not.toContain('.env')
    expect(await read(path + ':src/demo.ts:2')).toBe('second')
  }
  expect(await read('.')).not.toContain('src/')
})

function pdf() {
  const stream = (text: string) => {
    const body = `BT /F1 14 Tf 40 750 Td (${text}) Tj ET`
    return `<< /Length ${body.length} >>\nstream\n${body}\nendstream`
  }
  const page = (n: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${n} 0 R >>`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [4 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', page(6), page(7), stream('First page'), stream('Second page'),
  ]
  let file = '%PDF-1.4\n', xref = 'xref\n0 8\n0000000000 65535 f \n'
  for (const [i, object] of objects.entries()) {
    xref += `${String(file.length).padStart(10, '0')} 00000 n \n`
    file += `${i + 1} 0 obj\n${object}\nendobj\n`
  }
  return `${file}${xref}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF\n`
}

test('local PDF text extraction honors the page scope', async () => {
  await write('report.pdf', pdf())
  const text = await read('report.pdf:2')
  expect(text).toContain('Second page')
  expect(text).not.toContain('First page')
  await expect(read('report.pdf:3')).rejects.toThrow('Invalid range')
})
