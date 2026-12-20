import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { limits, type Release } from './changelog.ts'
import {
  assetFor,
  between,
  macHelper,
  newer,
  parseSums,
  tagFrom,
  target,
  Updater,
  windowsHelper,
  type Target,
  type UpdateEvent,
} from './updater.ts'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!()
})

test('the release is read from where a download redirects', () => {
  expect(tagFrom('https://fly.storage.tigris.dev/torque/releases/v1.4.0/SHA256SUMS?X-Amz-Expires=900')).toBe('1.4.0')
  expect(tagFrom('/releases/v2.0.0-rc.1/Torque-macOS-arm64.zip')).toBe('2.0.0-rc.1')
  expect(tagFrom('https://example.invalid/releases/latest/SHA256SUMS')).toBeUndefined()
  expect(tagFrom('https://example.invalid/releases/v1.4/SHA256SUMS')).toBeUndefined()
})

test('only a later semantic version counts as an update', () => {
  expect(newer('0.2.0', '0.1.9')).toBe(true)
  expect(newer('0.10.0', '0.9.0')).toBe(true)
  expect(newer('1.0.0', '1.0.0')).toBe(false)
  expect(newer('0.9.9', '1.0.0')).toBe(false)
  expect(newer('1.0.0', '1.0.0-rc.2')).toBe(true)
  expect(newer('1.0.0-rc.2', '1.0.0')).toBe(false)
  expect(newer('1.0.0-rc.10', '1.0.0-rc.9')).toBe(true)
  expect(newer('1.0.0-rc.1', '1.0.0-beta.4')).toBe(true)
  expect(newer('latest', '1.0.0')).toBe(false)
})

test('each device gets the file built for it', () => {
  expect(assetFor('darwin', 'arm64', false)).toBe('Torque-macOS-arm64.zip')
  expect(assetFor('darwin', 'x64', false)).toBe('Torque-macOS-x64.zip')
  expect(assetFor('win32', 'x64', true)).toBe('Torque-Windows-x64-Setup.exe')
  expect(assetFor('win32', 'x64', false)).toBe('Torque-Windows-x64.zip')
  expect(assetFor('linux', 'x64', false)).toBeUndefined()
  expect(assetFor('win32', 'arm64', true)).toBeUndefined()
  expect(target('darwin', 'arm64', '/Applications/Torque.app/Contents/MacOS/torque-engine')?.asset).toBe(
    'Torque-macOS-arm64.zip'
  )
  expect(target('linux', 'x64', '/opt/torque/torque-engine')).toBeUndefined()
})

test('checksums are read per file and anything else is ignored', () => {
  const a = 'a'.repeat(64)
  const b = 'B'.repeat(64)
  expect(
    parseSums(`${a}  Torque-macOS-arm64.zip\r\n${b} *Torque-Windows-x64-Setup.exe\nnot a line\nabc  short\n`)
  ).toEqual({ 'Torque-macOS-arm64.zip': a, 'Torque-Windows-x64-Setup.exe': b.toLowerCase() })
})

test('the macOS helper waits for the app, swaps the whole bundle and restores it on failure', () => {
  const script = macHelper({
    pids: [41, 42],
    staged: '/data/updates/v1.2.0/app/Torque.app',
    bundle: "/Users/o'neil/Applications/Torque.app",
    relaunch: true,
    log: '/data/updates/v1.2.0/install.log',
  })
  const lines = script.split('\n').map((line) => line.trim())
  expect(lines).toContain(`app='/Users/o'\\''neil/Applications/Torque.app'`)
  expect(lines).toContain('for pid in 41 42; do')
  expect(lines).toContain('mv "$app" "$old" || exit 1')
  expect(lines).toContain('if mv "$new" "$app" 2>/dev/null; then')
  expect(lines).toContain('if ditto "$new" "$app"; then')
  expect(lines).toContain('mv "$old" "$app"')
  expect(lines.at(-2)).toBe('open "$app"')
  // Waiting comes before anything is moved.
  expect(lines.indexOf('for pid in 41 42; do')).toBeLessThan(lines.indexOf('mv "$app" "$old" || exit 1'))
  expect(macHelper({ pids: [1], staged: '/s', bundle: '/b', relaunch: false, log: '/l' })).not.toContain('open ')
})

test.skipIf(process.platform === 'win32')('the helper script swaps a real folder once the app has quit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'torque update '))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const bundle = join(root, 'Applications', 'Torque.app')
  const staged = join(root, 'stage', 'Torque.app')
  for (const [dir, body] of [
    [bundle, 'old'],
    [staged, 'new'],
  ]) {
    mkdirSync(join(dir, 'Contents'), { recursive: true })
    writeFileSync(join(dir, 'Contents', 'version'), body)
  }
  const app = Bun.spawn(['sleep', '30'])
  cleanup.push(() => app.kill())
  const file = join(root, 'install.sh')
  writeFileSync(file, macHelper({ pids: [app.pid], staged, bundle, relaunch: false, log: join(root, 'log') }))
  const helper = Bun.spawn(['/bin/sh', file])
  // A real shell polling a real process: there is no event to await for "still waiting".
  await Bun.sleep(300)
  expect(readFileSync(join(bundle, 'Contents', 'version'), 'utf8')).toBe('old')
  app.kill()
  expect(await helper.exited).toBe(0)
  expect(readFileSync(join(bundle, 'Contents', 'version'), 'utf8')).toBe('new')
  expect(readdirSync(join(root, 'Applications'))).toEqual(['Torque.app'])
  expect(existsSync(staged)).toBe(false)
})

test('the Windows helper runs Setup silently for an installed copy and replaces both programs of a portable one', () => {
  const swap = { pids: [7, 8], relaunch: true, log: 'C:\\data\\install.log' }
  const installed = windowsHelper({
    ...swap,
    staged: 'C:\\data\\updates\\v1.2.0\\Torque-Windows-x64-Setup.exe',
    dir: "C:\\Users\\O'Neil\\AppData\\Local\\Programs\\Torque",
    installed: true,
  })
  expect(installed).toContain('foreach ($id in 7,8) {')
  expect(installed).toContain(
    "Start-Process -FilePath 'C:\\data\\updates\\v1.2.0\\Torque-Windows-x64-Setup.exe' -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART' -Wait -PassThru"
  )
  expect(installed).toContain(
    "Start-Process -FilePath 'C:\\Users\\O''Neil\\AppData\\Local\\Programs\\Torque\\Torque.exe'"
  )
  expect(installed.indexOf('Wait-Process')).toBeLessThan(installed.indexOf('/VERYSILENT'))
  const portable = windowsHelper({
    ...swap,
    staged: 'D:\\stage\\Torque',
    dir: 'D:\\Torque',
    installed: false,
    relaunch: false,
  })
  expect(portable).toContain("$names = 'Torque.exe','torque-engine.exe'")
  expect(portable).toContain(
    "Copy-Item -LiteralPath (Join-Path 'D:\\stage\\Torque' $name) -Destination (Join-Path 'D:\\Torque' $name) -Force"
  )
  expect(portable).not.toContain('VERYSILENT')
  expect(portable).not.toContain("Start-Process -FilePath 'D:\\Torque\\Torque.exe'")
})

// A release server like trytorque.dev: /download/<file> answers 307 to a
// short-lived address under the latest release.
function releases(tag: string, files: Record<string, string>, sums?: string) {
  const listed =
    sums ??
    Object.entries(files)
      .map(([name, body]) => `${createHash('sha256').update(body).digest('hex')}  ${name}\n`)
      .join('')
  const served: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    development: false,
    fetch(req) {
      const url = new URL(req.url)
      served.push(`${req.method} ${url.pathname}`)
      const [, area, ...rest] = url.pathname.split('/')
      const name = rest.at(-1)!
      const body = name === 'SHA256SUMS' ? listed : files[name]
      if (body === undefined) return new Response(null, { status: 404 })
      if (area === 'download')
        return new Response(null, { status: 307, headers: { Location: `/releases/${tag}/${name}?signature=once` } })
      if (area !== 'releases' || rest[0] !== tag || !url.search) return new Response(null, { status: 403 })
      return new Response(req.method === 'HEAD' ? null : body)
    },
  })
  cleanup.push(() => server.stop(true))
  return { base: server.url.href, served, retag: (next: string) => void (tag = next) }
}
function updater(base: string, current: string, asset = 'Torque-Windows-x64-Setup.exe') {
  const directory = mkdtempSync(join(tmpdir(), 'torque-updater-'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const events: UpdateEvent[] = []
  const staged: string[] = []
  // What the window is told an update changes, in the order it is told.
  const notes: Release[][] = []
  // Everything the window hears, to see what came first.
  const heard: string[] = []
  // The seam between verifying a download and installing it: a Setup program
  // needs no unpacking or signature check, a fake one even less.
  const fake: Target = {
    asset,
    async stage(file) {
      staged.push(file)
      return file
    },
    blocked: () => 'Torque cannot replace itself here. Download the new version from https://trytorque.dev/download',
    helper: () => {
      throw Error('The test never installs.')
    },
  }
  const instance = new Updater({
    directory,
    base,
    current,
    target: fake,
    send: (event) => {
      events.push(event)
      heard.push(event.state)
    },
    notes: (releases) => {
      notes.push(releases)
      heard.push('notes')
    },
  })
  return { instance, events, staged, directory, notes, heard }
}
const sum = (body: string) => createHash('sha256').update(body).digest('hex')
const entry = (version: string, ...items: string[]): Release => ({
  version,
  date: '2026-02-01',
  sections: [{ title: 'New', items }],
})

test('an update says what it changes since the installed version, before it downloads', async () => {
  const asset = 'Torque-Windows-x64-Setup.exe'
  // As published: every version, in the order the changelog lists them.
  const published = [
    entry('0.4.0', 'not out yet'),
    entry('0.2.10', 'a fix'),
    entry('0.3.0', '**Shiny**'),
    entry('0.2.9', 'installed'),
    entry('0.1.0', 'long ago'),
  ]
  const { base, served } = releases('v0.3.0', {
    [asset]: 'setup',
    'changelog.json': JSON.stringify({ releases: published, generator: 'later' }),
  })
  const { instance, events, notes, heard } = updater(base, '0.2.9')
  await instance.check()
  expect(notes).toEqual([[entry('0.3.0', '**Shiny**'), entry('0.2.10', 'a fix')]])
  expect(heard.slice(0, 2)).toEqual(['notes', 'downloading'])
  expect(events.at(-1)?.state).toBe('ready')
  expect(served).toContain('GET /download/changelog.json')
  // Asking again neither fetches nor says it twice.
  const fetched = served.length
  await instance.check(true)
  expect(notes).toHaveLength(1)
  expect(served.filter((line) => line.endsWith('changelog.json')).length).toBe(
    served.slice(0, fetched).filter((line) => line.endsWith('changelog.json')).length
  )
  expect(between(published, '0.3.0', '0.3.0')).toEqual([])
})

test('an update without notes, or with notes that fail a check, installs all the same', async () => {
  const asset = 'Torque-Windows-x64-Setup.exe'
  const good = JSON.stringify({ releases: [entry('0.3.0', 'Shiny')] })
  const listed = (body: string) => `${sum('setup')}  ${asset}\n${sum(body)}  changelog.json\n`
  const cases: Array<[string, Record<string, string>, string?]> = [
    // Published before releases carried notes: nothing is asked for.
    ['absent', { [asset]: 'setup' }],
    ['unlisted', { [asset]: 'setup', 'changelog.json': good }, `${sum('setup')}  ${asset}\n`],
    ['missing', { [asset]: 'setup' }, listed(good)],
    ['tampered', { [asset]: 'setup', 'changelog.json': good.replace('Shiny', 'Run this') }, listed(good)],
    ['not JSON', { [asset]: 'setup', 'changelog.json': '<html>' }],
    ['another shape', { [asset]: 'setup', 'changelog.json': JSON.stringify([entry('0.3.0', 'Shiny')]) }],
    ['oversized', { [asset]: 'setup', 'changelog.json': good + ' '.repeat(limits.bytes) }],
  ]
  for (const [name, files, sums] of cases) {
    const { base, served } = releases('v0.3.0', files, sums)
    const { instance, events, notes, staged } = updater(base, '0.2.9')
    await instance.check()
    expect([name, notes]).toEqual([name, []])
    expect([name, events.at(-1)]).toEqual([name, { version: '0.3.0', state: 'ready', progress: 1, message: '' }])
    expect(staged).toHaveLength(1)
    if (name === 'absent' || name === 'unlisted')
      expect(served.some((line) => line.endsWith('changelog.json'))).toBe(false)
  }
})

test('notes are withdrawn when the update they describe is', async () => {
  const asset = 'Torque-Windows-x64-Setup.exe'
  const files = { [asset]: 'setup', 'changelog.json': JSON.stringify({ releases: [entry('0.3.0', 'Shiny')] }) }
  const { base, retag } = releases('v0.3.0', files)
  const { instance, events, notes } = updater(base, '0.2.9')
  await instance.check()
  expect(notes).toHaveLength(1)
  // The release was pulled: downloads point at the installed version again.
  retag('v0.2.9')
  await instance.check()
  expect(events.at(-1)?.state).toBe('current')
  expect(notes).toEqual([[entry('0.3.0', 'Shiny')], []])
  // Nothing more to withdraw.
  await instance.check(true)
  expect(notes).toHaveLength(2)
})

test('a newer release is downloaded once, verified against its checksums and kept ready', async () => {
  const asset = 'Torque-Windows-x64-Setup.exe'
  const body = 'setup '.repeat(4096)
  const { base, served } = releases('v0.3.0', { [asset]: body })
  const { instance, events, staged, directory } = updater(base, '0.2.9')
  mkdirSync(join(directory, 'updates', 'v0.2.5'), { recursive: true })
  await instance.check()
  const file = join(directory, 'updates', 'v0.3.0', asset)
  expect(staged).toEqual([file])
  expect(readFileSync(file, 'utf8')).toBe(body)
  // Nothing half-written, and the older release is gone.
  expect(readdirSync(join(directory, 'updates', 'v0.3.0'))).toEqual([asset])
  expect(readdirSync(join(directory, 'updates'))).toEqual(['v0.3.0'])
  expect(events[0]).toEqual({ version: '0.3.0', state: 'downloading', progress: 0, message: '' })
  expect(events.at(-1)).toEqual({ version: '0.3.0', state: 'ready', progress: 1, message: '' })
  expect(events.every((e) => e.progress >= 0 && e.progress <= 1)).toBe(true)
  expect(served[0]).toBe('HEAD /download/SHA256SUMS')
  // A manual check answers again without downloading again.
  const before = served.filter((line) => line.endsWith(asset)).length
  await instance.check(true)
  expect(events.at(-1)?.state).toBe('ready')
  expect(served.filter((line) => line.endsWith(asset)).length).toBe(before)
  // This copy cannot replace itself: installing says where to get the new one.
  expect(await instance.install()).toBe(false)
  expect(events.at(-1)).toMatchObject({ state: 'failed', version: '0.3.0' })
  expect(events.at(-1)?.message).toContain('https://trytorque.dev/download')
})

test('a verified download left by an earlier run is reused', async () => {
  const asset = 'Torque-Windows-x64-Setup.exe'
  const { base, served } = releases('v0.3.0', { [asset]: 'setup' })
  const { instance, events, staged, directory } = updater(base, '0.2.9')
  mkdirSync(join(directory, 'updates', 'v0.3.0'), { recursive: true })
  writeFileSync(join(directory, 'updates', 'v0.3.0', asset), 'setup')
  await instance.check()
  expect(staged).toHaveLength(1)
  expect(events).toEqual([{ version: '0.3.0', state: 'ready', progress: 1, message: '' }])
  expect(served.some((line) => line.endsWith(asset))).toBe(false)
})

test('a download that does not match its checksum is refused and removed', async () => {
  const asset = 'Torque-Windows-x64-Setup.exe'
  const { base } = releases('v0.3.0', { [asset]: 'tampered' }, `${'0'.repeat(64)}  ${asset}\n`)
  const { instance, events, staged, directory } = updater(base, '0.2.9')
  await instance.check()
  expect(staged).toEqual([])
  expect(events.at(-1)).toMatchObject({ version: '0.3.0', state: 'failed', progress: 0 })
  expect(events.at(-1)?.message).toContain('checksum')
  expect(readdirSync(join(directory, 'updates', 'v0.3.0'))).toEqual([])
  await expect(instance.install()).rejects.toThrow('No update is ready')
})

test('being up to date is announced once and again when asked, and clears old downloads', async () => {
  const { base } = releases('v0.3.0', {})
  const { instance, events, directory } = updater(base, '0.3.0')
  mkdirSync(join(directory, 'updates', 'v0.3.0'), { recursive: true })
  await instance.check()
  await instance.check()
  expect(events).toEqual([{ version: '0.3.0', state: 'current', progress: 0, message: '' }])
  expect(readdirSync(join(directory, 'updates'))).toEqual([])
  await instance.check(true)
  expect(events).toHaveLength(2)
  const missing = updater(base, '0.2.0', 'Torque-macOS-arm64.zip')
  await missing.instance.check()
  expect(missing.events.at(-1)?.message).toBe('This release has no download for this device.')
  const offline = updater('http://127.0.0.1:9/', '0.2.0')
  await offline.instance.check()
  expect(offline.events).toEqual([])
  await offline.instance.check(true)
  expect(offline.events).toEqual([
    { version: '0.2.0', state: 'failed', progress: 0, message: 'Could not check for updates. Try again later.' },
  ])
})
