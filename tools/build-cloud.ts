import { build } from 'esbuild'
import { readFileSync, mkdirSync, statSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { resolve } from 'node:path'

process.chdir(resolve(import.meta.dir, '..'))
const shared = { bundle: true, minify: true, legalComments: 'none' as const, format: 'esm' as const, target: 'es2022' }
const app = await build({
  ...shared,
  entryPoints: ['cloud/portal/app.ts'],
  platform: 'browser',
  write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
})
const read = (path: string) => readFileSync(path, 'utf8')
const page = (name: string) => ({ content: read(`cloud/portal/${name}.html`), type: 'text/html; charset=utf-8' })
const html = page('index')
const download = page('download')
const assets = {
  '/': html,
  '/pair': html,
  '/download': download,
  '/download/': download,
  '/app.css': { content: read('cloud/portal/app.css'), type: 'text/css; charset=utf-8' },
  '/app.js': { content: app.outputFiles[0].text, type: 'text/javascript; charset=utf-8' },
  '/icon.png': { content: read('assets/app.svg'), type: 'image/svg+xml' },
}
mkdirSync('dist/hub', { recursive: true })
const outfile = 'dist/hub/worker.js'
await build({
  ...shared,
  entryPoints: ['cloud/worker.ts'],
  outfile,
  platform: 'node',
  conditions: ['workerd', 'worker'],
  external: ['node:*', 'pg-native'],
  // Worker modules have no filesystem import.meta.url. pg needs a require
  // bound to a file URL only to resolve built-in Node compatibility modules.
  banner: { js: `import {createRequire} from 'node:module';const require=createRequire('file:///worker.js');` },
  define: { TORQUE_ASSETS: JSON.stringify(assets), 'process.env.NODE_ENV': '"production"' },
})
console.log(
  `Torque hub: ${outfile} (${Math.ceil(statSync(outfile).size / 1024)} KiB, ${Math.ceil(gzipSync(readFileSync(outfile)).length / 1024)} KiB gzip)`
)
