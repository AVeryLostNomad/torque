import { existsSync, watch } from 'node:fs'
import { join, resolve } from 'node:path'

// `npm run dev`: opens Torque and keeps it current while you edit, without
// closing the window.
// - Rust: `dx serve --hot-patch` (Dioxus CLI) compiles only what changed and
//   patches it into the running app; the toolkit redraws with the new code.
//   A patch reaches whatever runs while a view is drawn, and the handlers it
//   creates. Code that runs elsewhere (engine event handling, start-up) and
//   changes to a struct's fields need a rebuild: press `r` in this terminal.
// - Engine: the worker watches engine/ and reloads behind the open window
//   once its active work finishes. Rebuilding the UI only reconnects it.
// Without dx installed, Rust changes rebuild and reopen the window instead.
// Extra arguments go to the build, e.g. `npm run dev -- --features driver`.

const root = resolve(import.meta.dir, '..')
const args = process.argv.slice(2)
const env = { ...process.env, TORQUE_DEV_WATCH: '1' }
// The toolkit pins the patch protocol to this release of the Dioxus CLI.
const DX = '0.7.10'

const say = (message: string) => console.error(`\x1b[2m[dev]\x1b[0m ${message}`)

/** Pulls every `--features` out of the arguments so one more can be added. */
function features(extra: string) {
  const rest: string[] = []
  const wanted = [extra]
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--features' || args[i] === '-F') wanted.push(args[++i] ?? '')
    else if (args[i].startsWith('--features=')) wanted.push(args[i].slice('--features='.length))
    else rest.push(args[i])
  }
  return { rest, list: wanted.filter(Boolean).join(',') }
}

async function hotPatch(dx: string) {
  const version = await new Response(Bun.spawn([dx, '--version'], { stdout: 'pipe', stderr: 'ignore' }).stdout).text()
  if (!version.includes(DX)) say(`Hot patching expects dx ${DX}; found ${version.trim() || 'an unknown version'}.`)
  const { rest, list } = features('hot-reload')
  const serve = Bun.spawn([dx, 'serve', '--hot-patch', '--bin', 'torque', '--features', list, ...rest], {
    cwd: root,
    env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  process.exit(await serve.exited)
}

// The fallback: rebuild with cargo and reopen the window on every Rust change.
async function rebuildAndReopen() {
  const windows = process.platform === 'win32'
  const profile = args.some((arg) => arg === '--release' || arg === '-r') ? 'release' : 'debug'
  const binary = join(resolve(root, process.env.CARGO_TARGET_DIR ?? 'target'), profile, windows ? 'torque.exe' : 'torque')
  let app: Bun.Subprocess | undefined
  // Whether a build of this session has been opened: an older binary left in
  // target/ is never opened in its place.
  let current = false
  let stale = true
  let working = false
  let timer: Timer | undefined

  async function build() {
    const cargo = Bun.spawn(['cargo', 'build', '--bin', 'torque', ...args], {
      cwd: root,
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    })
    return (await cargo.exited) === 0
  }
  async function stop() {
    const running = app
    if (!running) return
    // Forgotten first, so its exit is not mistaken for the developer quitting.
    app = undefined
    running.kill()
    const left = await Promise.race([running.exited.then(() => true), Bun.sleep(3000).then(() => false)])
    if (!left) {
      running.kill('SIGKILL')
      await running.exited
    }
  }
  function open() {
    const started = Bun.spawn([binary], { cwd: root, env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
    app = started
    void started.exited.then((code) => {
      // Quit from the window or its tray: development is over.
      if (app === started) process.exit(code ?? 0)
    })
  }
  // One pass at a time. Changes that land during a build are picked up by the
  // next turn of the loop instead of starting a second cargo beside the first.
  async function settle() {
    if (working) return
    working = true
    while (stale) {
      stale = false
      // Windows cannot replace a program that is running.
      if (windows) await stop()
      if (!(await build())) {
        if (current && !app && existsSync(binary)) open()
        say(app ? 'Build failed. The previous build is still running.' : 'Build failed. Waiting for a change.')
        continue
      }
      current = true
      if (stale) continue
      const again = app !== undefined
      await stop()
      open()
      say(again ? 'Rebuilt and reopened.' : 'Torque is open. Watching src/ and assets/.')
    }
    working = false
  }
  // Editor scratch files, dotfiles and patch leftovers never reach the app.
  const ignored = /(^|[\\/])\.|~$|\.(swp|swx|tmp|orig|rej)$|(^|[\\/])4913$/
  function changed(file: string | null) {
    if (!file || ignored.test(file)) return
    stale = true
    // Saving several files at once, or a formatter rewriting them, is one change.
    clearTimeout(timer)
    timer = setTimeout(() => void settle(), 200)
  }
  watch(join(root, 'src'), { recursive: true }, (_, file) => changed(file))
  watch(join(root, 'assets'), { recursive: true }, (_, file) => changed(file))
  // The folder, not the files: editors that save by renaming would drop a file watch.
  watch(root, (_, file) => {
    if (file === 'Cargo.toml' || file === 'build.rs') changed(file)
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void stop().then(() => process.exit(0))
    })
  }
  await settle()
}

const dx = Bun.which('dx')
if (dx) await hotPatch(dx)
else {
  say(`dx is not installed, so Rust changes reopen the window. For live patching: cargo install dioxus-cli@${DX}`)
  await rebuildAndReopen()
}
