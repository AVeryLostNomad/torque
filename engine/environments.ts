import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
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
    const local = cwd ? await vault.inspectEnv(cwd, file, true) : undefined
    if (local?.healed)
      this.send('notice', { message: `Changed ${file} to mode 0600 so only your account can read it.` })
    const rows = local ? vault.parse(local.content).rows.map(({ key, value }) => ({ key, value })) : []
    const shared = versions[0]?.content || ''
    const keys = [...new Set([...vault.keys(local ? local.content : shared), ...(versions[0]?.privateKeys || [])])]
    const files = new Set([...room.versions.values()].map((v) => v.file))
    if (cwd)
      for (const entry of await readdir(cwd, { withFileTypes: true }))
        if (vault.fileName.test(entry.name) && !entry.isDirectory()) files.add(entry.name)
    files.delete('.env')
    this.send('environment', {
      project: room.project.id,
      file,
      files: ['.env', ...[...files].sort()],
      exists: !!local?.exists,
      rows,
      keys,
      privateKeys: versions[0]?.privateKeys || [],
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
  // Set (or, without a value, remove) one key of the local file. A value that
  // is hidden from the shared history is also kept for the next checkout.
  async edit(room: Room, file: string, key: string, value?: string) {
    const cwd = room.path()
    if (!cwd) throw Error('Check out the project first.')
    const content =
      value === undefined ? await vault.removeValue(cwd, file, key) : await vault.setValue(cwd, file, key, value)
    const latest = room.history(file)[0]
    if (latest) this.remember(room, file, content, latest.privateKeys)
    await this.describe(room, file)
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
