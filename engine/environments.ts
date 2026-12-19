import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Room } from './room.ts'
import type { Broadcast } from './mesh.ts'
import type { Version } from './protocol.ts'
import type { VaultVersion } from './types.ts'
import * as vault from './vault/index.ts'
import { profileKey } from './profile.ts'

export class Environments {
  private pending = new Map<string, Promise<void>>()
  private notices = new Map<string, string>()
  constructor(
    private send: Broadcast,
    private login: string
  ) {}

  async describe(room: Room, file: string) {
    const versions = room.history(file)
    const cwd = room.path()
    const content = cwd ? await vault.readEnv(cwd, file) : versions[0]?.content || ''
    const keys = [...new Set([...vault.keys(content), ...(versions[0]?.privateKeys || [])])]
    this.send('environment', {
      project: room.project.id,
      file,
      keys,
      privateKeys: versions[0]?.privateKeys || [],
      files: [...new Set(['.env', ...[...room.versions.values()].map((v) => v.file)])],
      history: versions.map(({ content: _, ...safe }) => safe),
    })
  }
  compare(room: Room, key: string) {
    const version = room.versions.get(key)
    if (!version) throw Error('Version not found.')
    this.send('environmentDiff', {
      project: room.project.id,
      id: key,
      changes: vault.compare(room.versions.get(version.previous), version),
    })
  }
  private remember(room: Room, file: string, content: string, privateKeys: string[]) {
    const key = `machine:${file}`
    const rows = vault.machineRows(content, privateKeys)
    if (rows) room.store.put(room.local, key, rows)
    else room.store.remove(room.local, key)
  }
  async localValue(room: Room, file: string, key: string, value: string, expected: string) {
    const latest = room.history(file)[0]
    if (!latest || latest.id !== expected || !latest.privateKeys.includes(key))
      throw Error('Reload the environment and select a published machine-only key.')
    const cwd = room.path()
    if (!cwd) throw Error('Check out the project first.')
    const content = await vault.setLocal(cwd, file, key, value)
    this.remember(room, file, content, latest.privateKeys)
    this.send('notice', { message: `Saved ${key} on this machine only.` })
  }
  async publish(room: Room, file: string, privateKeys: string[], expected: string) {
    const local = room.path()
    const previous = room.history(file)[0]
    if ((previous?.id || '') !== expected) throw Error('Reload this environment before sharing changes.')
    const content = await vault.readEnv(local, file)
    if (!existsSync(join(local, file))) throw Error(`Create ${file} locally before sharing it.`)
    await this.save(room, local, file, vault.version(content, privateKeys, this.login, previous), previous)
    this.remember(room, file, content, privateKeys)
    await this.describe(room, file)
  }
  private async save(room: Room, cwd: string, file: string, v: VaultVersion, previous?: Version) {
    const { changes } = await room.write({
      op: 'env',
      project: room.project.id,
      previous: previous?.id || '',
      file,
      content: v.content,
      privateKeys: v.privateKeys,
      changed: v.changed,
    })
    if (changes?.length) room.store.put(room.local, `env:${profileKey(cwd)}:${file}`, changes[0].value.id)
  }
  async sync(room: Room, cwd: string, force?: string) {
    const files = new Set([...room.versions.values()].map((v) => v.file))
    for (const file of files) {
      if (force && force !== file) continue
      const key = `env:${profileKey(cwd)}:${file}`
      const existing = this.pending.get(key)
      if (existing) await existing
      const task = this.update(room, cwd, file, key, !!force).finally(() => this.pending.delete(key))
      this.pending.set(key, task)
      await task
    }
  }
  private async update(room: Room, cwd: string, file: string, key: string, force: boolean) {
    const latest = room.history(file)[0]
    const previous = room.versions.get(room.store.get<string>(room.local, key) || '')
    if (!latest) return
    let local: string
    if (latest.id !== previous?.id || force || !existsSync(join(cwd, file))) {
      const present = existsSync(join(cwd, file))
      const initial =
        !present && latest.privateKeys.length ? room.store.get<string>(room.local, `machine:${file}`) : undefined
      local = await vault.apply(cwd, file, latest, present ? previous : undefined, force, initial)
      room.store.put(room.local, key, latest.id)
      this.notices.delete(key)
      this.send('notice', { message: `Updated ${file} from ${latest.author}.` })
    } else local = await vault.readEnv(cwd, file)
    if (room.project.role === 'viewer') return
    const v = vault.version(local, latest.privateKeys, this.login, latest)
    if (!v.changed.length) return
    // New keys and previously private rows require an explicit publish. A
    // peer changing the shared policy must never disclose this machine's value.
    const shared = new Set(vault.keys(latest.content))
    const changedPolicy = room
      .history(file)
      .some((old) => old.id !== latest.id && old.privateKeys.some((k) => v.changed.includes(k)))
    if (changedPolicy || v.changed.some((k) => !shared.has(k))) {
      const message = `Review new or formerly private keys in ${file} before publishing.`
      if (this.notices.get(key) !== message) {
        this.send('notice', { message })
        this.notices.set(key, message)
      }
      return
    }
    await this.save(room, cwd, file, v, latest)
  }
}
