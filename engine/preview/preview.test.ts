import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { detect, open } from './index.ts'
import { loopback, projectTargets } from './targets.ts'
import type { Picture } from '../types.ts'

test('local output detection does not follow remote links or credentials', () => {
  expect(detect('Local: \x1b[34mhttp://0.0.0.0:4173/path?q=1\x1b[0m')).toEqual({
    kind: 'web',
    value: 'http://127.0.0.1:4173/path?q=1',
  })
  expect(detect('listening on localhost:8080.')).toEqual({ kind: 'web', value: 'http://localhost:8080/' })
  expect(detect('Local: http://[::1]:7777/')).toEqual({ kind: 'web', value: 'http://[::1]:7777/' })
  for (const url of [
    'https://localhost.example.org/a',
    'https://example.org/?next=http://localhost:1234',
    'file:///etc/passwd',
    'https://user@127.0.0.1:8000',
  ]) {
    expect(detect(url)).toBeUndefined()
    expect(() => loopback(url)).toThrow()
  }
  expect(detect('./docs/valley.png\n./assets/company.png\n')).toBeUndefined()
  expect(detect('./docs/valley.png\n')).toBeUndefined()
  expect(detect('Generated "output/été frame.png"')).toEqual({ kind: 'image', value: 'output/été frame.png' })
  expect(detect('xcrun simctl launch booted com.example.app')).toEqual({ kind: 'ios', value: 'booted' })
})

test('only local workspace images can be captured; discover reads config without running it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'torque images '))
  const cwd = join(root, 'app')
  const signal = new AbortController().signal
  try {
    await mkdir(cwd)
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }))
    await writeFile(join(cwd, 'vite.config.ts'), 'throw Error(); export default {server:{ port: 5566 }}')
    // Two pixels: opaque red on the left and opaque blue on the right.
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII=',
      'base64'
    )
    await writeFile(join(cwd, 'été.png'), png)
    await writeFile(join(root, 'outside.png'), png)
    const targets = await projectTargets(cwd)
    expect(targets.map((t) => t.value)).toEqual(['http://localhost:5566/', 'été.png'])
    const denied = ['../outside.png', join(root, 'outside.png'), 'package.json', '//server/share/screenshot.png']
    if (process.platform !== 'win32') {
      await symlink(join(root, 'outside.png'), join(cwd, 'escape.png'))
      denied.push('escape.png')
    }
    for (const value of denied) {
      await expect(
        open(
          { kind: 'image', value },
          cwd,
          () => {},
          () => {},
          signal
        )
      ).rejects.toThrow()
    }
    const frames: Picture[] = []
    const preview = await open(
      targets[1],
      cwd,
      (frame) => frames.push(frame),
      () => {},
      signal
    )
    try {
      const snapshot = await preview.interact({ kind: 'snapshot' })
      expect(snapshot.image?.mime).toBe('image/png')
      expect(frames).toEqual([snapshot.image!])
      const { image } = await preview.interact({ kind: 'crop', x: 0.5, y: 0, width: 0.5, height: 1 })
      const blue = Buffer.from(image!.base64, 'base64')
      expect([...inflateSync(blue.subarray(41, 41 + blue.readUInt32BE(33))).subarray(1, 4)]).toEqual([0, 0, 255])
      await expect(preview.interact({ kind: 'crop', x: NaN, y: 0, width: 1, height: 1 })).rejects.toThrow()
    } finally {
      await preview.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.if(process.env.TORQUE_TEST_IOS === '1')(
  'booted simulator returns a scaled screenshot and a correctly sized feedback region',
  async () => {
    const errors: string[] = []
    const preview = await open(
      { kind: 'ios', value: 'booted' },
      process.cwd(),
      () => {},
      (m) => errors.push(m),
      new AbortController().signal
    )
    try {
      const snapshot = await preview.interact({ kind: 'snapshot' })
      const region = await preview.interact({ kind: 'crop', x: 0.25, y: 0.25, width: 0.5, height: 0.5 })
      const dimensions = (image: Picture) => new Bun.Image(Buffer.from(image.base64, 'base64')).metadata()
      const { width, height } = await dimensions(snapshot.image!)
      expect(Math.max(width, height)).toBeLessThanOrEqual(1600)
      expect(Math.min(width, height)).toBeGreaterThan(100)
      expect(await dimensions(region.image!)).toMatchObject({
        width: Math.round(width / 2),
        height: Math.round(height / 2),
      })
      expect(errors).toEqual([])
    } finally {
      await preview.close()
    }
  },
  15_000
)

test.if(process.env.TORQUE_TEST_CHROME === '1')(
  'preview links track top-level redirects, history-only URL changes and back, not iframes',
  async () => {
    const back = Promise.withResolvers<void>()
    const site = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url)
        if (pathname === '/') return Response.redirect(new URL('/world/?seed=Rowan#north', req.url).href)
        if (pathname === '/back') back.resolve()
        const html = pathname === '/world/'
          ? `<iframe hidden src="/inner"></iframe><script>
              onclick = () => history.pushState(null, '', '?seed=Birch#east')
              onpopstate = () => fetch('/back')
            </script>`
          : `<script>location.hash = 'iframe'</script>`
        return new Response(html, { headers: { 'Content-Type': 'text/html' } })
      },
    })
    const addresses: (string | undefined)[] = []
    const errors: string[] = []
    try {
      const preview = await open(
        { kind: 'web', value: site.url.href, label: 'World viewer' },
        '.',
        (_, url) => addresses.push(url),
        (error) => errors.push(error),
        new AbortController().signal
      )
      try {
        const original = `${site.url}world/?seed=Rowan#north`
        expect(addresses.at(-1)).toBe(original)
        await preview.interact({ kind: 'click', x: 0.5, y: 0.5 })
        await preview.interact({ kind: 'snapshot' })
        expect(addresses.at(-1)).toBe(`${site.url}world/?seed=Birch#east`)
        await preview.interact({ kind: 'back' })
        await back.promise
        await preview.interact({ kind: 'snapshot' })
        expect(addresses.at(-1)).toBe(original)
        expect(errors).toEqual([])
      } finally {
        await preview.close()
      }
    } finally {
      await site.stop(true)
    }
  },
  15_000
)

test.if(process.env.TORQUE_TEST_CHROME === '1')(
  'isolated browser renders a local page, limits network, inspects, clicks, types and crops',
  async () => {
    let foreignRequests = 0
    const foreign = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        foreignRequests++
        return new Response('Denied')
      },
    })
    const html = `<!DOCTYPE html><meta charset=utf-8>
    <style>body{margin:0}button,input{display:block;box-sizing:border-box;width:100%;height:50vh;font-size:36px}</style>
    <button id="action" aria-label="Run test" onclick="this.textContent='Clicked';history.pushState(null,'','#next')">Start</button>
    <input aria-label="Message" onkeydown="if(event.key==='Enter') document.querySelector('button').textContent=this.value">
    <section id="below" style="height:100vh">Scrolled</section>
    <script>
      fetch('${foreign.url}',{mode:'no-cors'}).catch(()=>{})
      onpopstate=()=>{document.querySelector('button').textContent='Back';fetch('/back')}
      onscroll=()=>{if(scrollY>innerHeight*.9) fetch('/scrolled')}
    </script>`
    const back = Promise.withResolvers<void>()
    const scrolled = Promise.withResolvers<void>()
    const site = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === '/back') back.resolve()
        if (new URL(req.url).pathname === '/scrolled') scrolled.resolve()
        return new Response(html, { headers: { 'Content-Type': 'text/html' } })
      },
    })
    const frames: Picture[] = [],
      errors: string[] = []
    const stop = new AbortController()
    try {
      const preview = await open(
        { kind: 'web', value: site.url.href },
        '.',
        (image) => frames.push(image),
        (msg) => errors.push(msg),
        stop.signal
      )
      try {
        const inspect = () => preview.interact({ kind: 'inspect', x: 0.25, y: 0.25 })
        const first = await inspect()
        expect(first.text).toContain('#action')
        expect(first.text).toContain('Run test')
        await preview.interact({ kind: 'click', x: 0.25, y: 0.25 })
        expect((await inspect()).text).toContain('Clicked')
        await preview.interact({ kind: 'click', x: 0.25, y: 0.75 })
        await preview.interact({ kind: 'type', text: 'Démo' })
        await preview.interact({ kind: 'key', text: 'Enter' })
        expect((await inspect()).text).toContain('Démo')
        const region = await preview.interact({ kind: 'crop', x: 0.25, y: 0.5, width: 0.5, height: 0.25 })
        const data = await new Bun.Image(Buffer.from(region.image!.base64, 'base64')).metadata()
        expect([data.width, data.height]).toEqual([640, 200])
        await preview.interact({ kind: 'back' })
        await back.promise
        expect((await inspect()).text).toContain('Back')
        await preview.interact({ kind: 'scroll', x: 0.5, y: 0.5, dy: 800 })
        await scrolled.promise
        expect((await inspect()).text).toContain('#below')
        const snapshot = await preview.interact({ kind: 'snapshot' })
        expect(snapshot.image!.base64).not.toBe(frames[0].base64)
        expect(snapshot.image!.base64.length).toBeLessThan(1024 * 1024)
        expect(foreignRequests).toBe(0)
        expect(errors).toEqual([])
        stop.abort()
        await expect(inspect()).rejects.toThrow()
      } finally {
        await preview.close()
      }
    } finally {
      await Promise.all([site.stop(true), foreign.stop(true)])
    }
  },
  20_000
)
