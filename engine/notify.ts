import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { synthesize, wav, type Sound } from './chime.ts'
import type { Message } from './protocol.ts'

// What can ask for attention: a turn started on this device ended well or
// badly, an agent waits for an approval or an answer, a long terminal command
// ended, a turn started from another device of the account ended.
export const kinds = ['done', 'failed', 'request', 'job', 'remote'] as const
export type Kind = (typeof kinds)[number]
export type Notifications = Record<Kind, boolean> & {
  // Nothing happens until this is on.
  enabled: boolean
  sound: boolean
  quiet: boolean
  // A system notification as well, while the window is not in front.
  banner: boolean
  // Stay silent about the conversation on screen in the active window.
  background: boolean
}
export const notificationKeys = [...kinds, 'enabled', 'sound', 'quiet', 'banner', 'background'] as const
const defaults: Notifications = {
  enabled: false,
  done: true,
  failed: true,
  request: true,
  job: true,
  remote: false,
  sound: true,
  quiet: false,
  banner: false,
  background: true,
}
export const preferences = (saved?: Partial<Notifications>): Notifications => ({ ...defaults, ...saved })

/** The conversation an alert is about, and what its banner is headed. */
export type Place = { project: string; thread: string; title: string }
export type Alert = Place & { kind: Kind; sound: Sound; body: string }
/** Who uses this device, and the conversation open in the window. */
export type Viewer = { user: number; device: string; project: string; thread: string }
/** What an alert reaches the user through, and the time. */
export type Outlets = {
  /** Starts playing a WAV file without waiting for it. The result stops it. */
  play(file: string): () => void
  banner(title: string, body: string): void
  now(): number
  later(ms: number, run: () => void): void
}

// A command that ran at least this long was worth walking away from.
export const long = 10_000
// Alerts that arrive together make one sound, and the next waits this long.
export const gather = 120
export const gap = 1500
// The loudest sample of a sound file, of full scale.
const level = { normal: 0.4, quiet: 0.12 }
const importance: Sound[] = ['done', 'failed', 'request']
const line = (text: string | undefined, limit: number) =>
  (text ?? '')
    .split(/[\r\n]+/)
    .map((part) => part.trim())
    .find(Boolean)
    ?.slice(0, limit) ?? ''

// An agent writes Markdown and a banner shows plain text: drop the marks a
// first line usually carries.
const plain = (text: string) => text.replace(/\*\*|__|`/g, '').replace(/^(?:#{1,6}|>|[-*+])\s+/, '')

export class Notifier {
  /** Whether the window is in front, as it last said. */
  active = false
  // Turns of this user seen running since the engine started.
  private live = new Set<string>()
  private files = new Map<string, string>()
  private pending?: Sound
  private last = -Infinity
  private previewing?: () => void
  constructor(
    private directory: string,
    private settings: () => Notifications,
    private viewer: () => Viewer,
    private outlets: Outlets = system()
  ) {}
  /** Every edit of an assistant message comes through here; `place` finds
   * its conversation, or nothing when its end is no news. A turn ends once:
   * only one seen running can end, so history and an edit that arrives again
   * through a pull stay silent. */
  turn(message: Message, place: () => Place | undefined) {
    const { user, device } = this.viewer()
    if (message.userId !== user) return
    if (message.state === 'running') {
      this.live.add(message.id)
      return
    }
    // A turn the user stopped is no news to them.
    if (!this.live.delete(message.id) || message.state === 'cancelled') return
    const where = place()
    if (!where) return
    const failed = message.state === 'failed'
    // Messages from before the sender was recorded were sent where they ran.
    const here = (message.sender ?? message.device) === device
    this.alert({
      ...where,
      kind: !here ? 'remote' : failed ? 'failed' : 'done',
      sound: failed ? 'failed' : 'done',
      body:
        plain(line(message.parts.findLast((part) => part.kind === (failed ? 'error' : 'text'))?.text, 240)) ||
        (failed ? 'The turn failed.' : 'The turn finished.'),
    })
  }
  /** An agent waits for an approval or an answer. */
  request(place: Place, title: string) {
    this.alert({ ...place, kind: 'request', sound: 'request', body: line(title, 240) || 'An agent needs you.' })
  }
  /** Called when a terminal command starts; the result takes its exit code. */
  job(place: Place, command: string) {
    const started = this.outlets.now()
    return (code: number) => {
      // 130: the user stopped it.
      if (code === 130 || this.outlets.now() - started < long) return
      const outcome = code ? `Exit ${code}` : 'Finished'
      this.alert({ ...place, kind: 'job', sound: code ? 'failed' : 'done', body: `${outcome}: ${line(command, 200)}` })
    }
  }
  /** A Play button in Settings: heard at once, whatever is switched off. */
  preview(sound: Sound) {
    this.previewing?.()
    this.previewing = this.play(sound)
  }
  private alert(alert: Alert) {
    const settings = this.settings()
    if (!settings.enabled || !settings[alert.kind]) return
    const view = this.viewer()
    const watching = this.active && view.project === alert.project && view.thread === alert.thread
    if (settings.background && watching) return
    if (settings.sound) this.ring(alert.sound)
    if (settings.banner && !this.active) this.outlets.banner(line(alert.title, 120), alert.body)
  }
  // At most one sound per `gap`, the most important of those waiting.
  private ring(sound: Sound) {
    const waiting = this.pending
    if (!waiting || importance.indexOf(sound) > importance.indexOf(waiting)) this.pending = sound
    if (waiting) return
    this.outlets.later(Math.max(gather, this.last + gap - this.outlets.now()), () => {
      const next = this.pending!
      this.pending = undefined
      this.last = this.outlets.now()
      this.play(next)
    })
  }
  // Each sound is written once per engine session, so a new version of
  // Torque replaces what an older one left in the profile.
  private play(sound: Sound) {
    try {
      const volume = this.settings().quiet ? 'quiet' : 'normal'
      const name = volume === 'quiet' ? `${sound}-quiet` : sound
      let file = this.files.get(name)
      if (!file) {
        const folder = join(this.directory, 'sounds')
        mkdirSync(folder, { recursive: true })
        file = join(folder, `${name}.wav`)
        writeFileSync(file, wav(synthesize(sound, level[volume])))
        this.files.set(name, file)
      }
      return this.outlets.play(file)
    } catch {
      // A profile that cannot be written to is reported elsewhere.
      return () => {}
    }
  }
}

const windows = process.platform === 'win32'
const powershellArguments = (script: string) => [
  '-NoProfile',
  '-NonInteractive',
  '-WindowStyle',
  'Hidden',
  // Nothing of the script meets a command line's quoting rules.
  '-EncodedCommand',
  Buffer.from(script, 'utf16le').toString('base64'),
]
// The file and the words reach PowerShell through the environment, never as
// part of a script.
const playScript = '(New-Object System.Media.SoundPlayer $env:TORQUE_SOUND).PlaySync()'
// A toast needs a registered app to be shown under: Windows PowerShell's own.
const toastScript = [
  '$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
  '$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]',
  '$kind = [Windows.UI.Notifications.ToastTemplateType]::ToastText02',
  '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent($kind)',
  "$lines = $xml.GetElementsByTagName('text')",
  '$null = $lines.Item(0).AppendChild($xml.CreateTextNode($env:TORQUE_TITLE))',
  '$null = $lines.Item(1).AppendChild($xml.CreateTextNode($env:TORQUE_BODY))',
  // Torque makes its own sound.
  "$audio = $xml.CreateElement('audio')",
  "$audio.SetAttribute('silent', 'true')",
  '$null = $xml.DocumentElement.AppendChild($audio)',
  "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show($toast)',
].join('\n')
// The text arrives as arguments of the script, never as part of its source.
const appleScript = ['on run argv', 'display notification (item 2 of argv) with title (item 1 of argv)', 'end run']

type Launch = { command: string[]; env?: Record<string, string> }
// Looked up when needed, on the PATH the engine completed at start.
const installed = (name: string) => Bun.which(name, { PATH: process.env.PATH })
/** How this system plays a WAV file with what it already has, if anything. */
export function playing(file: string): Launch | undefined {
  if (windows) {
    const shell = installed('powershell.exe')
    return shell ? { command: [shell, ...powershellArguments(playScript)], env: { TORQUE_SOUND: file } } : undefined
  }
  const tools = process.platform === 'darwin' ? [['afplay']] : [['pw-play'], ['paplay'], ['aplay', '-q']]
  for (const [name, ...options] of tools) {
    const tool = installed(name)
    if (tool) return { command: [tool, ...options, file] }
  }
}
/** The same for a notification from the system. */
export function showing(title: string, body: string): Launch | undefined {
  if (windows) {
    const shell = installed('powershell.exe')
    const env = { TORQUE_TITLE: title, TORQUE_BODY: body }
    return shell ? { command: [shell, ...powershellArguments(toastScript)], env } : undefined
  }
  if (process.platform === 'darwin') {
    const tool = installed('osascript')
    return tool ? { command: [tool, ...appleScript.flatMap((row) => ['-e', row]), '--', title, body] } : undefined
  }
  const tool = installed('notify-send')
  // The body of a desktop notification is markup.
  const text = body.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return tool ? { command: [tool, '--app-name=Torque', '--', title, text] } : undefined
}
// Never waited for, never an error: a system with no player stays silent.
function launch(start?: Launch) {
  if (!start) return () => {}
  try {
    const child = Bun.spawn(start.command, {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      windowsHide: true,
      env: { ...process.env, ...start.env },
      signal: AbortSignal.timeout(15_000),
    })
    // Quitting does not wait for a sound to end.
    child.unref()
    return () => child.kill()
  } catch {
    return () => {}
  }
}
/** The real speakers, notification centre and clock. With `TORQUE_NOTIFY_LOG`
 * naming a file, each sound and banner is also noted there as a JSON line,
 * for a check of the real window that has no ears. */
export function system(log = process.env.TORQUE_NOTIFY_LOG): Outlets {
  const note = (entry: Record<string, unknown>) => {
    if (!log) return
    try {
      appendFileSync(log, JSON.stringify({ at: Date.now(), ...entry }) + '\n')
    } catch {
      // The log is a convenience.
    }
  }
  return {
    play(file) {
      const start = playing(file)
      note({ sound: basename(file), player: start?.command[0] ?? '' })
      return launch(start)
    },
    banner(title, body) {
      const start = showing(title, body)
      note({ banner: title, body, shown: start?.command[0] ?? '' })
      launch(start)
    },
    now: Date.now,
    later(ms, run) {
      // A sound that is due does not keep the engine from quitting.
      setTimeout(run, ms).unref()
    },
  }
}
