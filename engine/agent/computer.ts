import { join } from 'node:path'
import { nativeSource, windows } from '../preview/native.ts'
import type { DirectRequest, Toolbox } from './contracts.ts'
import { computerBox, type Desktop, type Tree } from './computer/controls.ts'
import { mac } from './computer/mac.ts'
import { windowsAutomation } from './computer/windows.ts'

const win = process.platform === 'win32'
const setup = win
  ? 'Windows computer use requires Windows PowerShell 5.1, .NET UI Automation and a visible, non-elevated window on this desktop.'
  : 'macOS computer use requires Apple command line tools, Accessibility access and a visible app window. Screenshots also require Screen Recording.'

function nativeError(code: number) {
  switch (code) {
    case 41: return Error('macOS Accessibility access is unavailable. ' + setup)
    case 42: return Error('Cannot uniquely match this window and its controls. Inspect a visible window again. ' + setup)
    case 43: return Error('Secure controls detected. Computer use is unavailable for this window.')
    case 44: return Error('This macOS version lacks the accessibility window ID bridge. Title matching is not safe.')
    case 45: return Error('The app or OS declined the accessibility action. ' + setup)
    default: return Error('The accessibility provider failed or timed out. ' + setup)
  }
}

// Keep live AX/UIA objects inside the helper between inspection and dispatch.
// After local policy and snapshot checks, send at most one JSON action (EOF for
// inspection only); never send the desktop text or model input as source code.
const inspect: Desktop['inspect'] = async (id, signal, select) => {
  signal.throwIfAborted()
  const system = process.env.SystemRoot || 'C:\\Windows'
  const system32 = join(system, 'System32')
  const args = win
    ? [join(system32, 'WindowsPowerShell/v1.0/powershell.exe'), '-NoProfile', '-NonInteractive', '-NoLogo',
        '-EncodedCommand', Buffer.from(windowsAutomation, 'utf16le').toString('base64')]
    : ['/usr/bin/xcrun', 'swift', '-e', mac]
  const child = Bun.spawn(args, {
    cwd: win ? system32 : '/',
    env: win ? {
      SystemRoot: system, WINDIR: system, PATH: `${system32};${system}`, TEMP: process.env.TEMP, TMP: process.env.TMP,
      USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA,
    } : { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8' },
    windowsHide: true, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', signal, timeout: 20_000, killSignal: 'SIGKILL',
  })
  try {
    const output = child.stdout.getReader()
    child.stdin.write(id + '\n')
    await child.stdin.flush()
    const decoder = new TextDecoder()
    let line = ''
    while (!line.endsWith('\n')) {
      const { done, value } = await output.read()
      if (done) throw nativeError(await child.exited)
      line += decoder.decode(value, { stream: true })
      if (line.length > 1_200_000) throw Error('Accessibility provider returned too much data.')
    }
    signal.throwIfAborted()
    let tree: Tree
    try {
      tree = JSON.parse(line)
    } catch {
      throw nativeError(1)
    }
    const command = select(tree)
    signal.throwIfAborted()
    if (command) child.stdin.write(JSON.stringify(command) + '\n')
    await child.stdin.end()
    const code = await child.exited
    if (code !== (command ? 10 : 0)) throw nativeError(code)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await child.exited
    signal.throwIfAborted()
  }
}

const desktop: Desktop = {
  inspect,
  list() {
    if (!win && process.platform !== 'darwin') throw Error('Local computer use requires macOS or Windows.')
    return windows()
  },
  async capture(target, signal) {
    const source = await nativeSource(target, signal)
    try {
      signal.throwIfAborted()
      const bytes = await source.capture()
      signal.throwIfAborted()
      if (bytes.length > 8_000_000) throw Error('Window image exceeds 8 MB. Resize the window and inspect again.')
      return { mime: 'image/jpeg', base64: bytes.toString('base64'), name: 'window.jpg' }
    } finally {
      await source.close()
    }
  },
}

export async function computerTools(req: DirectRequest): Promise<Toolbox> {
  return computerBox(req, desktop)
}
