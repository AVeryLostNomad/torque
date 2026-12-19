import { Database } from 'bun:sqlite'
import { z } from 'zod'
import { privateField } from '../formats/selection.ts'
import { pathInput, textOf, type Workspace } from '../safe.ts'
import { display, fileLimit, reviewable, snapshot } from './replace.ts'

const identifier = z.string().min(1).max(128).regex(/^[A-Za-z_][A-Za-z0-9_ -]*$/)
const fields = z.array(z.strictObject({
  column: identifier,
  type: z.enum(['integer', 'real', 'text', 'null']),
  value: z.union([z.number(), z.string().max(8192), z.null()]),
})).min(1).max(64)
const edit = z.strictObject({
  path: pathInput, table: identifier, op: z.enum(['insert', 'update', 'delete']),
  key: fields, fields: fields.optional(), expected: fields.optional(),
})
type Value = string | bigint | number | null
type Row = Map<string, Value>
type Column = { name: string; pk: bigint; hidden: bigint }
const unsupported = 'Unsupported SQLite schema. Use ordinary tables without triggers, views, virtual tables, generated columns, checks, expression defaults/indexes, foreign keys or autoincrement.'

function values(ws: Workspace, input: z.infer<typeof fields> = []) {
  const row: Row = new Map()
  for (const { column, type, value } of input) {
    if (row.has(column) || privateField(column)) throw new Error('Repeated or private SQLite field.')
    if (type === 'text' && typeof value === 'string') {
      reviewable(ws, value)
      row.set(column, value)
    } else if (type === 'integer' && (Number.isSafeInteger(value) ||
      (typeof value === 'string' && /^-?(?:0|[1-9]\d{0,18})$/.test(value)))) {
      const n = BigInt(value!)
      if (BigInt.asIntN(64, n) !== n) throw new Error('SQLite integer outside signed 64-bit range.')
      row.set(column, n)
    } else if (type === 'real' && typeof value === 'number') row.set(column, value)
    else if (type === 'null' && value === null) row.set(column, null)
    else throw new Error('Expected typed SQLite values: integer (safe number or decimal string), real (number), text (string), null (null).')
  }
  return row
}

function show(row: Row) {
  return display(Object.fromEntries(Array.from(row, ([name, value]) => {
    if (typeof value === 'bigint') return [name, { integer: value.toString() }]
    if (typeof value === 'number') return [name, { real: value }]
    return [name, value]
  })))
}

function matches(row: Row, expected: Row) {
  for (const [name, value] of expected) if (row.get(name) !== value) return false
  return true
}

function quote(name: string) {
  return `"${name.replaceAll('"', '""')}"`
}

function header(bytes: Buffer) {
  if (bytes.length < 512 || bytes.toString('latin1', 0, 16) !== 'SQLite format 3\0')
    throw new Error('Expected a SQLite 3 database.')
  if (bytes[18] !== 1 || bytes[19] !== 1) throw new Error('Only offline rollback-mode SQLite files are editable, not WAL databases.')
  const size = bytes.readUInt16BE(16) === 1 ? 65536 : bytes.readUInt16BE(16)
  if (size < 512 || (size & (size - 1)) || size * bytes.readUInt32BE(28) !== bytes.length ||
      bytes.readUInt32BE(24) !== bytes.readUInt32BE(92) || bytes.readUInt32BE(56) !== 1)
    throw new Error('Expected a consistent single-file UTF-8 SQLite database.')
  return size
}

function utf8(bytes: Uint8Array) {
  const value = textOf(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  if (value === undefined) throw new Error('Invalid SQLite UTF-8 text.')
  return value
}

function integrity(db: Database) {
  if (db.query<{ integrity_check: string }, []>('PRAGMA main.integrity_check(1)').get()?.integrity_check !== 'ok')
    throw new Error('SQLite integrity check failed.')
}

// Even a built-in SQL function can request unbounded work via a schema
// expression. Inspect sqlite_schema *before* any integrity check, table read
// or write; exclude those constructs across the entire database, not just
// on the named table. Never execute the SQL text obtained from the file.
function columns(db: Database, table: string) {
  type ObjectRow = { type: string; name: string; rootpage: bigint; sql: Uint8Array | null }
  const objects = db.query<ObjectRow, []>(
    'SELECT type, name, rootpage, CAST(sql AS BLOB) AS sql FROM main.sqlite_schema LIMIT 257'
  ).iterate()
  let count = 0, found = false
  for (const obj of objects) {
    if (++count > 256 || obj.rootpage < 2n || (obj.sql && obj.sql.byteLength > 8192)) throw new Error(unsupported)
    if (obj.type === 'index' && obj.sql === null && obj.name.startsWith('sqlite_autoindex_')) continue
    if (!obj.sql || /^sqlite_/i.test(obj.name)) throw new Error(unsupported)
    const sql = utf8(obj.sql)
    if (/;|--|\/\*|\b(?:CHECK|REFERENCES|FOREIGN|GENERATED|AS|AUTOINCREMENT|COLLATE|CONFLICT|VIRTUAL)\b|\bDEFAULT\s*\(/i.test(sql))
      throw new Error(unsupported)
    if (obj.type === 'index') {
      if (!/^CREATE (?:UNIQUE )?INDEX \w+ ON \w+\s*\(\s*\w+(?:\s*,\s*\w+)*\s*\)$/i.test(sql)) throw new Error(unsupported)
    } else if (obj.type === 'table' && /^CREATE TABLE\s/i.test(sql)) {
      if (obj.name === table) found = true
    } else throw new Error(unsupported)
  }
  if (!found) throw new Error('Unknown SQLite table.')
  integrity(db)
  const schema = db.query<Column, []>(`PRAGMA main.table_xinfo(${quote(table)})`).all()
  if (!schema.length || schema.length > 64 || schema.some((c) => c.hidden || privateField(c.name) || !identifier.safeParse(c.name).success))
    throw new Error('Expected up to 64 ordinary public SQLite columns with simple names.')
  return schema
}

function parameter(value: Value) {
  // Bun binds whole JS numbers as integers. Preserve the explicit real type
  // even in a column without affinity.
  return typeof value === 'number' ? 'CAST(? AS REAL)' : '?'
}

function apply(ws: Workspace, db: Database, table: string, op: z.infer<typeof edit>['op'], key: Row, changes: Row, expected: Row) {
  const schema = columns(db, table)
  const pk = schema.filter((c) => c.pk)
  if (pk.length !== key.size || pk.some((c) => !key.has(c.name) || key.get(c.name) === null))
    throw new Error('Supply the complete, non-null declared primary key, and only that key.')
  for (const name of [...changes.keys(), ...expected.keys()]) {
    if (!schema.some((c) => c.name === name && !c.pk)) throw new Error('Expected existing non-key SQLite fields.')
  }
  const target = `main.${quote(table)}`
  const where = Array.from(key, ([name, value]) => `${quote(name)} = ${parameter(value)}`).join(' AND ')
  // Use neutral aliases, and decode text bytes strictly rather than letting
  // the native row mapper silently normalize malformed text or embedded NULs.
  const selection = schema.map(({ name }, i) => {
    const col = quote(name)
    return `typeof(${col}) AS t${i}, CASE WHEN typeof(${col})='text' THEN CAST(${col} AS BLOB) ELSE ${col} END AS c${i}`
  }).join(', ')
  const lookup = db.query<Record<string, Value | Uint8Array>, Value[]>(
    `SELECT ${selection} FROM ${target} NOT INDEXED WHERE ${where} LIMIT 2`
  )
  function read() {
    const rows = lookup.all(...key.values())
    if (!rows.length) return
    if (rows.length !== 1) throw new Error('Ambiguous SQLite primary key.')
    const row: Row = new Map()
    for (const [i, { name }] of schema.entries()) {
      let value = rows[0][`c${i}`]
      if (value instanceof Uint8Array) {
        if (rows[0][`t${i}`] !== 'text' || value.byteLength > 8192) throw new Error('Cannot review BLOBs or text over 8 KiB.')
        value = utf8(value)
        reviewable(ws, value)
      } else if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Cannot review a non-finite number.')
      row.set(name, value)
    }
    if (!matches(row, key)) throw new Error('Primary key does not exactly match the stored SQLite types and values.')
    return row
  }

  const before = read()
  if (op === 'insert' ? before : !before || !matches(before, expected))
    throw new Error('Stale SQLite row: key already exists, is missing or no longer matches expected fields.')
  if (op === 'insert') {
    const row = new Map([...key, ...changes])
    const names = Array.from(row.keys(), quote).join(', ')
    const params = Array.from(row.values(), parameter).join(', ')
    db.run(`INSERT OR ABORT INTO ${target} (${names}) VALUES (${params})`, [...row.values()])
  } else if (op === 'update') {
    const sets = Array.from(changes, ([name, value]) => `${quote(name)} = ${parameter(value)}`).join(', ')
    db.run(`UPDATE OR ABORT ${target} SET ${sets} WHERE ${where}`, [...changes.values(), ...key.values()])
  } else db.run(`DELETE FROM ${target} WHERE ${where}`, [...key.values()])
  const after = read()
  if (db.query<{ n: bigint }, []>('SELECT total_changes() AS n').get()?.n !== 1n ||
      (op === 'delete' ? after : !after || !matches(after, changes)))
    throw new Error('Expected exactly one changed row without SQLite type coercion or side effects.')
  if (before && after && matches(before, after)) throw new Error('No change to apply.')
  integrity(db)
  const detail = [
    `Table: ${display(table)} · ${op} one row · primary key: ${show(key)}`,
    'Only approve with all connections closed. Replaces the offline database file.',
    ...(before ? [`- ${show(before)}`] : []),
    ...(after ? [`+ ${show(after)}`] : []),
  ].join('\n')
  return { detail, next: db.serialize() }
}

function plan(ws: Workspace, bytes: Buffer, table: string, op: z.infer<typeof edit>['op'], key: Row, changes: Row, expected: Row) {
  const pageSize = header(bytes)
  const db = Database.deserialize(bytes, { safeIntegers: true, strict: true })
  try {
    db.run('PRAGMA trusted_schema = OFF')
    db.run('PRAGMA temp_store = MEMORY')
    db.run('PRAGMA cell_size_check = ON')
    db.run(`PRAGMA main.max_page_count = ${Math.floor(fileLimit / pageSize)}`)
    db.run('PRAGMA foreign_keys = ON')
    return apply(ws, db, table, op, key, changes, expected)
  } catch (error) {
    // Native errors can contain untrusted schema SQL and row values.
    if (error instanceof Error && error.name === 'SQLiteError')
      throw new Error('SQLite rejected this snapshot or row. Check the database, field types and constraints.')
    throw error
  } finally {
    db.close()
  }
}

export function sqliteTool(ws: Workspace) {
  return ws.tool(
    'sqlite_edit',
    'Insert, update or delete one public row in a closed .db/.sqlite/.sqlite3 after inspection and full row approval. Supply key (all declared PK columns), non-key fields for insert/update, optional expected old fields for update/delete. Each is a list of {column,type,value}: integer (safe number or decimal string), real (number), text (string), null (null). No SQL, BLOBs, coercion or key changes. Plain UTF-8 tables only; no WAL, triggers, views, virtual/generated columns, foreign keys or autoincrement. 8 MiB file, 18 KB review.',
    edit,
    async ({ path, table, op, key, fields, expected }) => {
      if (path.replace(/\.(?:sqlite3?|db)$/i, '').split('/').some(privateField)) throw new Error('Unsafe or private database path.')
      if (privateField(table) || /^sqlite_/i.test(table)) throw new Error('Private or internal SQLite table.')
      if ((op === 'delete' && fields) || (op === 'insert' && expected) || (op === 'update' && !fields))
        throw new Error('Update requires fields; delete forbids fields; insert forbids expected.')
      const pk = values(ws, key), changes = values(ws, fields), old = values(ws, expected)
      const { bytes, replace } = await snapshot(ws, path, 'SQLite')
      const { next, detail } = plan(ws, bytes, table, op, pk, changes, old)
      return replace(next, `SQLite: ${op} one row?`, detail)
    },
    false
  )
}
