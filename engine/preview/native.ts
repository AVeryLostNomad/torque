import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PreviewTarget } from '../types.ts'
import { windowsCapture, windowsList } from './windows.ts'

async function run(args: string[], error: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const process = Bun.spawn(args, {
    signal,
    timeout: 8000,
    killSignal: 'SIGKILL',
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const output = await new Response(process.stdout).bytes()
  if ((await process.exited) !== 0) throw new Error(error)
  return output
}

type Device = { state: string; isAvailable: boolean; name: string; udid: string }
export async function simulators(): Promise<PreviewTarget[]> {
  if (process.platform !== 'darwin') return []
  const response = await run(
    ['/usr/bin/xcrun', 'simctl', 'list', 'devices', 'booted', '--json'],
    'Could not list iOS simulators'
  )
  const { devices }: { devices: Record<string, Device[]> } = JSON.parse(new TextDecoder().decode(response))
  return Object.entries(devices).flatMap(([runtime, devices]) => {
    const version = /\.iOS-([\d-]+)$/.exec(runtime)?.[1]
    if (!version) return []
    return devices
      .filter((d) => d.isAvailable && d.state === 'Booted')
      .map((d) => ({
        kind: 'ios',
        value: d.udid,
        label: `${d.name} · iOS ${version.replaceAll('-', '.')}`,
      }))
  })
}

const listScript = `
ObjC.import('CoreGraphics'); ObjC.import('Foundation');
const info = $.CGWindowListCopyWindowInfo(17, 0); // on-screen, excluding desktop elements
const windows = ObjC.deepUnwrap(ObjC.castRefToObject(info));
JSON.stringify(windows.filter(w => w.kCGWindowLayer === 0 && w.kCGWindowAlpha > 0 && w.kCGWindowSharingState !== 0 &&
  w.kCGWindowOwnerPID > 0 && w.kCGWindowNumber > 0 && w.kCGWindowBounds.Width >= 32 && w.kCGWindowBounds.Height >= 32)
  .map(w => ({ kind: 'window', value: w.kCGWindowOwnerPID + ':' + w.kCGWindowNumber,
    label: [w.kCGWindowOwnerName, w.kCGWindowName || ('Window ' + w.kCGWindowNumber)].filter(Boolean).join(' · ') })))`

export async function windows(): Promise<PreviewTarget[]> {
  if (process.platform === 'win32') return windowsList()
  if (process.platform !== 'darwin') return []
  const result = await run(
    ['/usr/bin/osascript', '-l', 'JavaScript', '-e', listScript],
    'Could not list application windows'
  )
  return JSON.parse(new TextDecoder().decode(result))
}

// Some Xcode runtimes interpret simctl's documented stdout argument as a
// literal filename. Keep both capture tools in a private, per-feed directory.
async function macCapture(command: string[], error: string, signal: AbortSignal) {
  const folder = await mkdtemp(join(tmpdir(), 'torque-window-'))
  const file = join(folder, 'frame.jpg')
  const args = [...command, file]
  async function capture() {
    await run(args, error, signal)
    const data = await readFile(file)
    await unlink(file)
    return data
  }
  return { capture, close: () => rm(folder, { recursive: true, force: true }) }
}

export async function nativeSource(target: PreviewTarget, signal: AbortSignal) {
  const { value } = target
  if (target.kind === 'ios') {
    const booted = await simulators()
    const device =
      value === 'booted' && booted.length === 1
        ? booted[0]
        : booted.find((d) => d.value.toLowerCase() === value.toLowerCase())
    if (!device) throw new Error('Select a specific booted iOS simulator on this Mac')
    return macCapture(
      ['/usr/bin/xcrun', 'simctl', 'io', device.value, 'screenshot', '--type=jpeg'],
      'Could not capture the selected simulator',
      signal
    )
  }
  if (target.kind !== 'window' || !/^[1-9]\d*:[1-9]\d*$/.test(value)) throw new Error('Select an application window')
  signal.throwIfAborted()
  if (process.platform === 'win32') return windowsCapture(value, signal)
  if (process.platform !== 'darwin' || !(await windows()).some((w) => w.value === value)) {
    throw new Error('The selected window is no longer available')
  }
  return macCapture(
    ['/usr/sbin/screencapture', '-x', '-o', '-a', `-l${value.split(':')[1]}`, '-tjpg'],
    'Allow Screen Recording to capture the selected window, or select a visible window',
    signal
  )
}
