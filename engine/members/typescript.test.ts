import { afterAll, beforeAll, expect, test } from 'bun:test'
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TypescriptMembers } from './typescript.ts'
import type { MemberQuery } from './types.ts'

let base: string
let root: string
let service: TypescriptMembers
beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'torque-types-')))
  root = join(base, 'checkout')
  await mkdir(root)
  service = new TypescriptMembers(root, base)
})
afterAll(async () => {
  service.dispose()
  await rm(base, { recursive: true, force: true })
})

function complete(input: string, path = 'scene.ts', others: MemberQuery['others'] = []) {
  const offset = input.indexOf('|')
  return service.complete({ path, text: input.replace('|', ''), offset, others })
}

test('optional access in the middle of a chain offers public instance members even before existing text', () => {
  const items = complete(`
    class Node3D { position = { x: 0 }; protected detach() {} }
    class Camera extends Node3D {
      private internal = 0; #hidden = 0; static create() {}
      focus(distance: number) { this.position.x = distance }
    }
    const scene: { camera?: Camera } = {}
    const label = '𝄞'
    scene.camera?.|position.x
  `)
  expect(items?.map(item => item.label).sort()).toEqual(['focus', 'position'])
  expect(items?.find(item => item.label === 'focus')).toMatchObject({ kind: 'method', detail: expect.stringContaining('distance: number') })
})

test('JS uses the latest buffer and real builtins, not unrelated identifiers or bracket-only keys', () => {
  const first = complete(`const other = 42; const camera = { x: 1, 'z-axis': 2, zoom() {} }; camera.|`, 'main.js')
  expect(first?.map(item => item.label).sort()).toEqual(['x', 'zoom'])
  const next = complete('const camera = { lens: "normal" }; camera.lens.|', 'main.js')
  expect(next?.map(item => item.label)).toContain('toUpperCase')
  expect(next?.map(item => item.label)).not.toContain('zoom')
  const jsx = complete('const camera = [1]; const view = <span>{camera.|}</span>', 'view.jsx')
  expect(jsx?.map(item => item.label)).toContain('map')
})

test('only unresolved receivers permit fallback to observed uses', () => {
  expect(complete('const camera = JSON.parse("{}"); camera.|')).toBeUndefined()
  expect(complete('camera.|')).toBeUndefined()
  expect(complete('const camera = {}; camera.|')).toEqual([])
  expect(complete('const camera = { x: 0 }; // camera.|')).toEqual([])
  expect(complete('const text = "camera.|"')).toEqual([])
  expect(complete('const text = `camera.|`')).toEqual([])
})

test('package exports resolve to a declaration barrel and its relative JS-style re-export', async () => {
  const dir = join(root, 'node_modules/three')
  await mkdir(join(dir, 'types'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ exports: { '.': { types: './types/index.d.ts' } } }))
  await writeFile(join(dir, 'types/index.d.ts'), `export { PerspectiveCamera } from './camera.js'`)
  await writeFile(join(dir, 'types/camera.d.ts'), `
    declare class Object3D { position: { x: number }; lookAt(x: number): void }
    export declare class PerspectiveCamera extends Object3D { fov: number; updateProjectionMatrix(): void }
  `)
  const items = complete(`import * as THREE from 'three'; const camera = new THREE.PerspectiveCamera(); camera.|`, 'src/app.mts')
  expect(items?.map(item => item.label).sort()).toEqual(['fov', 'lookAt', 'position', 'updateProjectionMatrix'])
})

test('new, edited and discarded import overlays and replaced files invalidate the same access', async () => {
  const input = `import { camera } from './camera'; camera.|`
  const module = (key: string) => `export const camera = { ${key}: 1 }`
  const labels = (key?: string) => complete(input, 'app.tsx', key ? [{ path: 'camera.ts', text: module(key) }] : [])?.map(item => item.label)
  expect(labels()).toBeUndefined()
  expect(labels('draft')).toEqual(['draft'])
  expect(labels('changed')).toEqual(['changed'])
  await writeFile(join(root, 'camera.ts'), module('east'))
  expect(labels()).toEqual(['east'])
  await writeFile(join(root, 'replacement.ts'), module('west'))
  await rename(join(root, 'replacement.ts'), join(root, 'camera.ts'))
  expect(labels()).toEqual(['west'])
})

test('a checkout inside the profile can use its own types but a project containing the profile cannot import them', async () => {
  const profile = join(root, 'profile')
  await mkdir(profile)
  await writeFile(join(profile, 'private.ts'), 'export const camera = { secretField: true }')
  const outer = new TypescriptMembers(root, profile)
  const text = "import { camera } from './profile/private'; camera."
  try {
    expect(outer.complete({ text, path: 'main.ts', offset: text.length, others: [] })).toBeUndefined()
  } finally {
    outer.dispose()
  }
})

test('imports cannot cross checkout boundaries, links, private directories or file size limits', async () => {
  const source = 'export const camera = { forbidden: true }'
  await mkdir(join(base, 'outside'))
  const file = join(base, 'outside/data.ts')
  await writeFile(file, source)
  await symlink(join(base, 'outside'), join(root, 'linked'), 'junction')
  await link(file, join(root, 'hard.ts'))
  await mkdir(join(root, '.ssh'))
  await writeFile(join(root, '.ssh/data.ts'), source)
  await writeFile(join(root, '.env.ts'), source)
  await writeFile(join(root, 'large.ts'), source + ' '.repeat(3 << 20))
  for (const path of ['../outside/data', './linked/data', './hard', './.ssh/data', './.env', './large']) {
    expect(complete(`import { camera } from '${path}'; camera.|`)).toBeUndefined()
  }
})
