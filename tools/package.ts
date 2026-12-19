import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import manifest from '../package.json'

const platform =
  process.argv[2] || (process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'hub')
if (!['mac', 'windows', 'hub', 'engine'].includes(platform)) throw Error('Use bun run package [mac|windows|hub|engine]')
const root = resolve(import.meta.dir, '..')
process.chdir(root)
const dist = resolve('dist')
mkdirSync(dist, { recursive: true })
const run = (cmd: string, args: string[], cwd = root) => execFileSync(cmd, args, { cwd, stdio: 'inherit' })
function compile(entry: string, output: string, target: string) {
  const runtime = target === 'windows-x64' || target === 'linux-x64' ? `${target}-baseline` : target
  // Windows release runners already use baseline Bun. Reuse it instead of fetching another executable.
  const nativeWindows = target === 'windows-x64' && process.platform === 'win32' && process.arch === 'x64'
  run(process.execPath, [
    'build',
    entry,
    '--compile',
    '--no-compile-autoload-dotenv',
    '--no-compile-autoload-bunfig',
    ...(nativeWindows ? [] : [`--target=bun-${runtime}`]),
    '--outfile',
    output,
  ])
}
function diskImage(app: string) {
  const stage = mkdtempSync(join(tmpdir(), 'torque-dmg-'))
  const image = join(dist, `Torque-macOS-${process.arch}.dmg`)
  try {
    run('ditto', [app, join(stage, 'Torque.app')])
    symlinkSync('/Applications', join(stage, 'Applications'))
    run('hdiutil', ['create', '-ov', '-volname', 'Torque', '-fs', 'HFS+', '-srcfolder', stage, '-format', 'UDZO', image])
    run('hdiutil', ['verify', image])
  } finally {
    rmSync(stage, { recursive: true })
  }
}

function desktop() {
  const mac = platform === 'mac'
  if (mac && process.platform !== 'darwin') throw Error('Build the macOS application on a Mac.')
  const cross = !mac && process.platform !== 'win32'
  const installer = process.argv.includes('--installer')
  if (installer && cross) throw Error('Build the Windows installer on Windows with Inno Setup 6.')
  const target = cross ? 'x86_64-pc-windows-gnullvm' : ''
  run('cargo', ['build', '--locked', '--bin', 'torque', '--release', ...(cross ? ['--target', target] : [])])
  const output = join(dist, mac ? 'Torque.app' : 'Torque')
  const bin = mac ? join(output, 'Contents', 'MacOS') : output
  const binary = join(bin, mac ? 'Torque' : 'Torque.exe')
  const engine = join(bin, mac ? 'torque-engine' : 'torque-engine.exe')
  const arch = mac ? `darwin-${process.arch}` : 'windows-x64'
  mkdirSync(bin, { recursive: true })
  copyFileSync(
    resolve(process.env.CARGO_TARGET_DIR || 'target', target, 'release', mac ? 'torque' : 'torque.exe'),
    binary
  )
  compile('engine/main.ts', engine, arch)
  if (mac) {
    const temp = mkdtempSync(join(tmpdir(), 'torque-icon-'))
    const resources = join(output, 'Contents', 'Resources')
    mkdirSync(resources, { recursive: true })
    try {
      const set = join(temp, 'Torque.iconset')
      mkdirSync(set)
      for (const size of [16, 32, 128, 256, 512])
        for (const scale of [1, 2]) {
          const filename = join(set, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`)
          const pixels = String(size * scale)
          run('sips', ['-s', 'format', 'png', '-z', pixels, pixels, 'assets/app.svg', '--out', filename])
        }
      run('iconutil', ['-c', 'icns', set, '-o', join(resources, 'Torque.icns')])
    } finally {
      rmSync(temp, { recursive: true })
    }
    const values = {
      CFBundleExecutable: 'Torque',
      CFBundleIdentifier: 'dev.trytorque.desktop',
      CFBundleName: 'Torque',
      CFBundleDisplayName: 'Torque',
      CFBundlePackageType: 'APPL',
      CFBundleShortVersionString: manifest.version,
      CFBundleVersion: manifest.version,
      CFBundleIconFile: 'Torque',
      LSMinimumSystemVersion: '12.0',
      LSApplicationCategoryType: 'public.app-category.developer-tools',
      NSAppleEventsUsageDescription: 'Torque can list application windows for sharing at your request.',
      NSLocalNetworkUsageDescription:
        'Torque connects to your configured collaboration hub and local development servers.',
    }
    const entries = Object.entries(values)
      .map(([k, v]) => `<key>${k}</key><string>${v}</string>`)
      .join('\n')
    writeFileSync(
      join(output, 'Contents', 'Info.plist'),
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n${entries}\n<key>NSHighResolutionCapable</key><true/></dict></plist>\n`
    )
    chmodSync(binary, 0o755)
    chmodSync(engine, 0o755)
    const sign = process.env.TORQUE_SIGN_IDENTITY || '-'
    for (const path of [engine, output]) run('codesign', ['--force', '--sign', sign, path])
    run('codesign', ['--verify', '--strict', '--deep', output])
    run('ditto', [
      '-c',
      '-k',
      '--sequesterRsrc',
      '--keepParent',
      output,
      join(dist, `Torque-macOS-${process.arch}.zip`),
    ])
    if (installer) diskImage(output)
  } else {
    const archive = 'Torque-Windows-x64.zip'
    if (process.platform === 'win32')
      run(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$ErrorActionPreference='Stop'; Compress-Archive -LiteralPath Torque -DestinationPath ${archive} -Force`,
        ],
        dist
      )
    else {
      rmSync(join(dist, archive), { force: true })
      run('zip', ['-q', archive, 'Torque/Torque.exe', 'Torque/torque-engine.exe'], dist)
    }
    if (installer) {
      const compiler = join(process.env['ProgramFiles(x86)']!, 'Inno Setup 6', 'ISCC.exe')
      run(compiler, ['/Qp', `/DAppVersion=${manifest.version}`, 'tools/torque.iss'])
    }
  }
  console.log(`Ready: ${output}`)
}
if (platform === 'engine') {
  const target = process.platform === 'win32' ? 'windows-x64' : `${process.platform}-${process.arch}`
  compile(
    'engine/main.ts',
    join(root, 'target', 'release', `torque-engine${process.platform === 'win32' ? '.exe' : ''}`),
    target
  )
} else if (platform === 'hub') {
  const target = process.argv[3] || 'linux-x64'
  if (!/^(?:darwin|linux)-(?:arm64|x64)$|^windows-x64$/.test(target))
    throw Error('Provide a Bun desktop or Linux target.')
  compile('engine/hub/main.ts', join(dist, `torque-hub-${target}${target.startsWith('windows') ? '.exe' : ''}`), target)
} else desktop()
