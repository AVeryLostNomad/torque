import { Database } from 'bun:sqlite'
import { Sealed } from './sealed.ts'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

// Only routing keys and revision numbers live outside the authenticated envelope.
// A database backup without the key cannot reveal transcripts, paths or file bodies.
export class Store {
  readonly db: Database
  private readonly records: Sealed
  constructor(path: string, key: Buffer) {
    this.records = new Sealed(key)
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new Database(path, { create: true, strict: true })
    this.db.exec(`PRAGMA busy_timeout=4000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS objects (
        rev INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, name TEXT NOT NULL,
        data BLOB NOT NULL, UNIQUE(scope,name));
      CREATE INDEX IF NOT EXISTS stream ON objects(scope,rev);`)
    const marker = this.get<string>('store', 'format')
    if (marker === undefined) this.put('store', 'format', 'torque/1')
    else if (marker !== 'torque/1') throw Error('Unsupported Torque data format.')
  }

  get<T>(scope: string, name: string): T | undefined {
    const row = this.db
      .query<{ data: Uint8Array }, [string, string]>('SELECT data FROM objects WHERE scope=? AND name=?')
      .get(scope, name)
    return row ? this.records.open<T>(scope, name, row.data) : undefined
  }

  put(scope: string, name: string, value: unknown) {
    const data = this.records.seal(scope, name, value)
    return Number(
      this.db.query('INSERT OR REPLACE INTO objects(scope,name,data) VALUES (?,?,?)').run(scope, name, data)
        .lastInsertRowid
    )
  }

  changes<T>(scope: string, after = 0, limit = -1) {
    return this.db
      .query<{ rev: number; name: string; data: Uint8Array }, [string, number, number]>(
        'SELECT rev,name,data FROM objects WHERE scope=? AND rev>? ORDER BY rev LIMIT ?'
      )
      .all(scope, after, limit)
      .map((row) => ({ rev: row.rev, name: row.name, value: this.records.open<T>(scope, row.name, row.data) }))
  }

  // Use the (scope,name) index without walking over the transcript blobs.
  documents<T>(scope: string, kind: string) {
    return this.db
      .query<{ rev: number; name: string; data: Uint8Array }, [string, string]>(
        'SELECT rev,name,data FROM objects WHERE scope=? AND name GLOB ? ORDER BY rev'
      )
      .all(scope, `${kind}:*`)
      .map((row) => ({ rev: row.rev, name: row.name, value: this.records.open<T>(scope, row.name, row.data) }))
  }

  latest(scope: string) {
    return this.db.query<{ rev: number }, [string]>(
      'SELECT rev FROM objects WHERE scope=? ORDER BY rev DESC LIMIT 1'
    ).get(scope)?.rev ?? 0
  }

  clear(scope: string) {
    this.db.query('DELETE FROM objects WHERE scope=?').run(scope)
  }

  remove(scope: string, name: string) {
    this.db.query('DELETE FROM objects WHERE scope=? AND name=?').run(scope, name)
  }

  transaction<T>(work: () => T): T {
    return this.db.transaction(work).immediate()
  }
  close() {
    this.db.close()
  }
}
