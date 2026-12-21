import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// A Bun macro: embed the declarations from the same compiler we bundle. The
// packaged app doesn't have a node_modules directory to read them from.
export function libraries(): Record<string, string> {
  const dir = dirname(fileURLToPath(import.meta.resolve('typescript')))
  const result: Record<string, string> = {}
  function include(name: string) {
    const file = `lib.${name}.d.ts`
    if (result[file]) return
    const contents = readFileSync(join(dir, file), 'utf8')
    result[file] = contents
    for (const [, dependency] of contents.matchAll(/^\/\/\/ <reference lib="([\w.]+)"/gm)) include(dependency)
  }
  for (const name of ['es2025', 'dom', 'dom.iterable', 'dom.asynciterable']) include(name)
  return result
}
