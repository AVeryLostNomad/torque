import { Database } from 'bun:sqlite'
import type { Workspace } from '../safe.ts'
import { columns, options, page, privateField } from './selection.ts'

function quote(name: string) {
  return `"${name.replaceAll('"', '""')}"`
}

type Column = { name: string; type: string; pk: bigint }

export async function sqlite(ws: Workspace, path: string, selector: string, params: URLSearchParams) {
  options(params, 'offset', 'limit', 'columns')
  const { offset, limit } = page(params)
  const [table, key, extra] = selector.split(':')
  if (extra !== undefined || (!table && (key !== undefined || params.has('columns'))))
    throw new Error('Use :table or :table:primary-key; SQL is not supported.')
  const bytes = await ws.databaseBytes(path)
  if (bytes.length < 100 || bytes.toString('latin1', 0, 16) !== 'SQLite format 3\0')
    throw new Error('Expected a SQLite 3 database.')
  // sqlite3_deserialize cannot read WALs. Operate only on the checkpointed
  // snapshot in memory, never opening a sidecar or a path supplied by the DB.
  const wal = bytes[18] === 2 && bytes[19] === 2
  if (wal) bytes[18] = bytes[19] = 1
  const header = wal ? 'SQLite · checkpointed snapshot only (WAL excluded)' : 'SQLite'
  const db = Database.deserialize(bytes, { readonly: true, safeIntegers: true })
  try {
    db.run('PRAGMA trusted_schema = OFF')
    db.run('PRAGMA temp_store = MEMORY')
    db.run('PRAGMA query_only = ON')
    // No views, virtual tables, generated columns, schema SQL or arbitrary
    // predicates. Names are taken from the schema and quoted as identifiers.
    const tables = db.query<{ name: string }, []>(
      `SELECT name FROM main.sqlite_schema WHERE type='table' AND rootpage>0
        AND sql LIKE 'CREATE TABLE %' AND name NOT GLOB 'sqlite_*' LIMIT 1001`
    ).all()
    if (tables.length > 1000) throw new Error('Too many SQLite tables to inspect safely.')
    const names = tables.map(({ name }) => name).filter((name) => !privateField(name))
    if (!table) return [`${header} · ${names.length} public tables`, ...names.slice(offset, offset + limit)].join('\n')
    if (!names.includes(table)) throw new Error('Unknown or private SQLite table.')
    const schema = db.query<Column, [string]>(
      `SELECT name, type, pk FROM pragma_table_xinfo(?, 'main') WHERE hidden=0`
    ).all(table)
    const fields = columns(params, schema.map((c) => c.name))
    const primary = schema.filter((c) => c.pk && !privateField(c.name))
    if (key !== undefined && (primary.length !== 1 || schema.some((c) => c.pk && privateField(c.name))))
      throw new Error('Key lookup requires one public primary key.')
    const where = key === undefined ? '' : ` WHERE ${quote(primary[0].name)} = ?`
    // Alias server-side columns rather than exposing untrusted property names
    // to the native row mapper. Stream rows so a large default isn't multiplied
    // by the page size before the output cap is reached.
    const selection = fields.map((field, i) => `${quote(field)} AS c${i}`).join(', ')
    const query = `SELECT ${selection} FROM main.${quote(table)} NOT INDEXED${where} LIMIT ? OFFSET ?`
    const stmt = db.prepare<Record<string, unknown>, (string | number)[]>(query)
    const rows = stmt.iterate(...(key === undefined ? [] : [key]), limit, offset)
    const publicSchema = schema.filter((c) => fields.includes(c.name)).map((c) => `${c.name} ${c.type}${c.pk ? ' PK' : ''}`)
    const out = [`${header} · ${table} (${publicSchema.join(', ')}) · offset ${offset}`]
    let size = 0
    for (const values of rows) {
      const row = JSON.stringify(Object.fromEntries(fields.map((field, i) => {
        const value = values[`c${i}`]
        if (value instanceof Uint8Array) return [field, `[blob: ${value.byteLength} bytes]`]
        if (typeof value === 'bigint') return [field, Number.isSafeInteger(Number(value)) ? Number(value) : value.toString()]
        return [field, value]
      })))
      ws.checkContent(row)
      out.push(row)
      size += row.length
      if (size >= 23_000) break
    }
    if (out.length === 1) out.push('(no rows)')
    return out.join('\n')
  } catch (error) {
    // SQLite errors can quote attacker-controlled schema fragments.
    if (error instanceof Error && error.name === 'SQLiteError') throw new Error('Cannot inspect this SQLite snapshot.')
    throw error
  } finally {
    db.close()
  }
}
