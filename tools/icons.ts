import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

// Every raster of Torque's icon is drawn from assets/app.svg by macOS's `sips`,
// so none can drift from it:
// - Torque.icns in the packaged app (tools/package.ts calls `icns`);
// - assets/dock.png, which development runs show in the Dock (src/dock.rs);
// - assets/torque.ico, the Windows program and installer icon.
// After editing the SVG run `npm run icons` on a Mac and commit both files.
// ImageMagick packs the .ico (`brew install imagemagick`).

const root = resolve(import.meta.dir, '..')
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] })

function raster(pixels: number, output: string) {
  const size = String(pixels)
  run('sips', ['-s', 'format', 'png', '-z', size, size, 'assets/app.svg', '--out', output])
}

/** Hands `work` a scratch folder that is gone afterwards. */
function scratch(work: (folder: string) => void) {
  const folder = mkdtempSync(join(tmpdir(), 'torque-icon-'))
  try {
    work(folder)
  } finally {
    rmSync(folder, { recursive: true })
  }
}

/** Writes the macOS icon with every size the system asks for. */
export function icns(output: string) {
  scratch((folder) => {
    const set = join(folder, 'Torque.iconset')
    mkdirSync(set)
    for (const size of [16, 32, 128, 256, 512])
      for (const scale of [1, 2]) raster(size * scale, join(set, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`))
    run('iconutil', ['-c', 'icns', set, '-o', output])
  })
}

if (import.meta.main) {
  if (process.platform !== 'darwin') throw Error('Draw the icons on a Mac.')
  // The Dock draws tiles up to 128 points, twice that in pixels.
  raster(256, 'assets/dock.png')
  scratch((folder) => {
    // The sizes Windows picks from, at 100% to 250% scaling.
    const sizes = [256, 128, 64, 48, 40, 32, 24, 20, 16].map((pixels) => {
      const file = join(folder, `${pixels}.png`)
      raster(pixels, file)
      return file
    })
    run('magick', [...sizes, 'assets/torque.ico'])
  })
  console.log('Ready: assets/dock.png, assets/torque.ico')
}
