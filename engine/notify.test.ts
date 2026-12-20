import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Notifier, gap, gather, long, playing, preferences, showing, system, type Notifications } from './notify.ts'
import type { Message } from './protocol.ts'

const cleanup: Array<() => unknown> = []
afterEach(() => {
  while (cleanup.length) cleanup.pop()!()
})
// A device named `here` of user 5, looking at conversation `open` of project
// `clock` in a window that is not in front, with a player, a notification
// centre and a clock that only record.
function bench(saved: Partial<Notifications> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'torque-notify-'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const settings: Partial<Notifications> = { enabled: true, ...saved }
  const view = { user: 5, device: 'here', project: 'clock', thread: 'open' }
  const played: string[] = []
  const files: string[] = []
  const banners: string[][] = []
  const timers: { at: number; run: () => void }[] = []
  const clock = { now: 50_000, stopped: 0 }
  const notifier = new Notifier(
    directory,
    () => preferences(settings),
    () => view,
    {
      play(file) {
        files.push(file)
        played.push(basename(file, '.wav'))
        return () => clock.stopped++
      },
      banner: (title, body) => banners.push([title, body]),
      now: () => clock.now,
      later: (ms, run) => timers.push({ at: clock.now + ms, run }),
    }
  )
  const advance = (ms: number) => {
    const until = clock.now + ms
    for (;;) {
      const due = timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      timers.splice(timers.indexOf(due), 1)
      clock.now = due.at
      due.run()
    }
    clock.now = until
  }
  let turns = 0
  const message = (fields: Partial<Message> = {}): Message => ({
    kind: 'message',
    id: `turn-${++turns}`,
    parent: 'prompt',
    role: 'assistant',
    author: 'north',
    userId: 5,
    at: clock.now,
    device: 'here',
    deviceName: 'Here',
    sender: 'here',
    provider: 'omp',
    model: 'default',
    state: 'running',
    parts: [],
    ...fields,
  })
  const elsewhere = { project: 'clock', thread: 'other', title: 'clock · Other work' }
  // A whole turn: seen running, then ended the given way.
  const turn = (end: Partial<Message>, begin: Partial<Message> = {}, place = elsewhere) => {
    const running = message(begin)
    notifier.turn(running, () => place)
    const ended = { ...running, ...end }
    notifier.turn(ended, () => place)
    return ended
  }
  return { notifier, settings, view, played, files, banners, clock, advance, message, turn, elsewhere, directory }
}
const said = [
  { kind: 'text' as const, text: 'Looking.' },
  { kind: 'tool' as const, text: 'ls' },
  { kind: 'text' as const, text: '\n  ## **Fixed** the `reconnect` test.\nIt now waits for the socket.' },
]

test('nothing sounds until notifications are turned on', () => {
  const { settings, turn, notifier, advance, played, banners, elsewhere } = bench({ enabled: false, banner: true })
  turn({ state: 'done', parts: said })
  turn({ state: 'failed' })
  notifier.request(elsewhere, 'Run a command?')
  notifier.job(elsewhere, 'npm test')((advance(long), 0))
  advance(60_000)
  expect([played, banners]).toEqual([[], []])
  settings.enabled = true
  turn({ state: 'done', parts: said })
  advance(gather)
  expect(played).toEqual(['done'])
})

test('a finished turn sounds once, however often its last edit arrives', () => {
  const { turn, notifier, advance, played, files, elsewhere } = bench()
  const ended = turn({ state: 'done', parts: said })
  // The same edit again through a pull, and once more much later.
  notifier.turn(ended, () => elsewhere)
  advance(gap * 4)
  notifier.turn({ ...ended }, () => elsewhere)
  advance(gap * 4)
  expect(played).toEqual(['done'])
  // What was handed to the player is a WAV file in the profile.
  expect(readFileSync(files[0]).subarray(0, 4).toString()).toBe('RIFF')
})

test('history, turns the user stopped and other people’s turns stay silent', () => {
  const { turn, notifier, message, advance, played, banners, elsewhere } = bench({ banner: true, remote: true })
  // Loaded already ended: it finished before this engine was watching.
  notifier.turn(message({ state: 'done', parts: said }), () => elsewhere)
  notifier.turn(message({ state: 'failed' }), () => elsewhere)
  turn({ state: 'cancelled', parts: [{ kind: 'status', text: 'Stopped.' }] })
  turn({ state: 'done', parts: said }, { userId: 7, author: 'east' })
  turn({ state: 'failed' }, { userId: 7, author: 'east', device: 'here' })
  // A subagent's turn, which names no place.
  const sub = message()
  notifier.turn(sub, () => undefined)
  notifier.turn({ ...sub, state: 'done' }, () => undefined)
  advance(60_000)
  expect([played, banners]).toEqual([[], []])
})

test('each kind is its own choice and has its own sound', () => {
  const { settings, turn, notifier, advance, played, elsewhere } = bench()
  const kinds = () => {
    played.length = 0
    turn({ state: 'done', parts: said })
    advance(gap)
    turn({ state: 'failed', parts: [{ kind: 'error', text: 'No model configured' }] })
    advance(gap)
    notifier.request(elsewhere, 'Run a command?')
    advance(gap)
    // Started from another device of the same account, whichever ran it.
    turn({ state: 'done', parts: said }, { sender: 'laptop', device: 'here' })
    advance(gap)
    return [...played]
  }
  expect(kinds()).toEqual(['done', 'failed', 'request'])
  settings.remote = true
  expect(kinds()).toEqual(['done', 'failed', 'request', 'done'])
  settings.done = false
  expect(kinds()).toEqual(['failed', 'request', 'done'])
  settings.failed = false
  settings.request = false
  expect(kinds()).toEqual(['done'])
  // A turn sent from here to another device is still this device's turn.
  settings.done = true
  settings.remote = false
  played.length = 0
  turn({ state: 'done', parts: said }, { sender: 'here', device: 'laptop' })
  // A hub from before senders were recorded: where it ran is where it was sent.
  turn({ state: 'done', parts: said }, { sender: undefined, device: 'laptop' })
  advance(gap)
  expect(played).toEqual(['done'])
})

test('the conversation on screen in the active window is not announced, unless asked', () => {
  const { settings, view, turn, notifier, advance, played, banners, elsewhere } = bench({ banner: true })
  const watched = { project: view.project, thread: view.thread, title: 'clock · Open work' }
  notifier.active = true
  turn({ state: 'done', parts: said }, {}, watched)
  notifier.request(watched, 'Run a command?')
  advance(gap)
  expect([played, banners]).toEqual([[], []])
  // Another conversation, or the same thread id in another project: a sound,
  // but no banner over a window that is in front.
  turn({ state: 'done', parts: said })
  advance(gap)
  turn({ state: 'done', parts: said }, {}, { ...watched, project: 'other' })
  advance(gap)
  expect([played, banners]).toEqual([['done', 'done'], []])
  // In the background the open conversation is announced too, with a banner.
  notifier.active = false
  turn({ state: 'done', parts: said }, {}, watched)
  advance(gap)
  expect(played.length).toBe(3)
  expect(banners).toEqual([['clock · Open work', 'Fixed the reconnect test.']])
  // "Only in the background" off: even what is on screen sounds.
  settings.background = false
  notifier.active = true
  turn({ state: 'failed', parts: [{ kind: 'error', text: 'No model configured' }] }, {}, watched)
  advance(gap)
  expect(played.at(-1)).toBe('failed')
  expect(banners.length).toBe(1)
})

test('banners say what happened, and work without sound', () => {
  const { turn, notifier, advance, played, banners, elsewhere } = bench({ banner: true, sound: false })
  turn({ state: 'done', parts: said })
  turn({ state: 'done', parts: [] })
  turn({ state: 'failed', parts: [...said, { kind: 'error', text: 'Rate limited.\nTry again later.' }] })
  notifier.request(elsewhere, 'Run rm -rf build?')
  const exited = notifier.job({ ...elsewhere, title: 'clock' }, 'npm test\n# the whole suite')
  advance(long)
  exited(2)
  advance(gap)
  expect(played).toEqual([])
  expect(banners).toEqual([
    ['clock · Other work', 'Fixed the reconnect test.'],
    ['clock · Other work', 'The turn finished.'],
    ['clock · Other work', 'Rate limited.'],
    ['clock · Other work', 'Run rm -rf build?'],
    ['clock', 'Exit 2: npm test'],
  ])
})

test('a burst makes one sound, the most important, and the next waits its turn', () => {
  const { turn, notifier, advance, played, elsewhere, clock } = bench()
  const times: number[] = []
  const heard = () => {
    while (times.length < played.length) times.push(clock.now)
  }
  const start = clock.now
  turn({ state: 'done', parts: said })
  notifier.request(elsewhere, 'Run a command?')
  turn({ state: 'failed' })
  turn({ state: 'done', parts: said })
  advance(gather - 1)
  expect(played).toEqual([])
  advance(1)
  heard()
  expect(played).toEqual(['request'])
  // More while that one rings: held back, and again only the most important.
  advance(300)
  turn({ state: 'done', parts: said })
  advance(300)
  turn({ state: 'failed' })
  turn({ state: 'done', parts: said })
  for (let step = 0; step < 40; step++) {
    advance(50)
    heard()
  }
  expect(played).toEqual(['request', 'failed'])
  expect(times).toEqual([start + gather, start + gather + gap])
  // Long after, the next one is prompt again.
  advance(60_000)
  turn({ state: 'done', parts: said })
  advance(gather)
  expect(played).toEqual(['request', 'failed', 'done'])
})

test('only a long command that ended by itself is announced', () => {
  const { notifier, advance, played, elsewhere } = bench()
  const run = (ms: number, code: number) => {
    const exited = notifier.job(elsewhere, 'npm test')
    advance(ms)
    exited(code)
    advance(gap)
  }
  run(long - 1, 0)
  // Stopped by the user.
  run(long * 3, 130)
  expect(played).toEqual([])
  run(long, 0)
  run(long * 2, 1)
  expect(played).toEqual(['done', 'failed'])
})

test('a Play button is heard at once, cuts off the one before and follows the volume', () => {
  const { settings, notifier, played, files, clock } = bench({ enabled: false, sound: false })
  notifier.preview('done')
  notifier.preview('request')
  expect(played).toEqual(['done', 'request'])
  expect(clock.stopped).toBe(1)
  settings.quiet = true
  notifier.preview('request')
  expect(played.at(-1)).toBe('request-quiet')
  const loudest = (file: string) => {
    const data = readFileSync(file)
    let most = 0
    for (let at = 44; at < data.length; at += 2) most = Math.max(most, Math.abs(data.readInt16LE(at)))
    return most
  }
  expect(loudest(files[2])).toBeLessThan(loudest(files[1]) / 3)
})

test('a system with nothing to play or show with stays silent without an error', () => {
  const directory = mkdtempSync(join(tmpdir(), 'torque-notify-'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const path = process.env.PATH
  cleanup.push(() => (process.env.PATH = path))
  process.env.PATH = directory
  expect(playing(join(directory, 'done.wav'))).toBeUndefined()
  expect(showing('clock', 'Done.')).toBeUndefined()
  const log = join(directory, 'log')
  const outlets = system(log)
  outlets.play(join(directory, 'done.wav'))()
  outlets.banner('clock', 'Done.')
  expect(
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row))
  ).toMatchObject([
    { sound: 'done.wav', player: '' },
    { banner: 'clock', body: 'Done.', shown: '' },
  ])
})

test('the words of a banner are never part of a script', () => {
  const title = `clock · "; do shell script "id`
  const body = '$(id) `id` <b>&</b>'
  const { command, env } = showing(title, body)!
  if (process.platform === 'win32') {
    expect(env).toEqual({ TORQUE_TITLE: title, TORQUE_BODY: body })
    expect(Buffer.from(command.at(-1)!, 'base64').toString('utf16le')).not.toContain('clock')
  } else if (process.platform === 'darwin') {
    // The script is fixed; the words follow `--` as its arguments.
    expect(command.slice(-3)).toEqual(['--', title, body])
    expect(command.slice(0, -2).join(' ')).not.toContain('clock')
  } else expect(command.slice(-3)).toEqual(['--', title, '$(id) `id` &lt;b&gt;&amp;&lt;/b&gt;'])
})
