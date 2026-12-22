import { realpath } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, parse, relative, resolve, sep } from 'node:path'
import { entryStat, hasPrivateKey, projectRoot, sensitive, workingFile } from '../git/files.ts'
import { MiB } from '../git/process.ts'
import { privatePath } from '../git/safety.ts'
import { picture } from './picture.ts'

function childPath(root: string, target: string) {
  const path = relative(root, target)
  if (path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
    return path.split(sep).join('/')
}

// Routing only. The reader below checks the file before sharing anything.
export function outsideCheckout(cwd: string, name: string) {
  return !childPath(cwd, resolve(cwd, name))
}

// Only structured image requests can name a file. Check the relative name
// before touching it: even realpath on an untrusted UNC path can contact a server.
export async function imageFile(dir: string, name: unknown, temporary = false) {
  if (typeof name !== 'string' || !name || name.length > 4096 || /^[/\\]{2}/.test(name)) return
  if (name.split(/[/\\]/).includes('..')) return
  const target = resolve(dir, name)
  let root = await projectRoot(dir)
  // Accept both spellings of the macOS temp directory, e.g. /tmp and /private/tmp.
  let path = childPath(dir, target) ?? (root !== dir ? childPath(root, target) : undefined)
  const outside = !path
  if (outside) {
    if (!temporary || !isAbsolute(name) || !/\.(png|jpe?g|webp|gif)$/i.test(target)) return
    for (const base of process.platform === 'win32' ? [tmpdir()] : [tmpdir(), '/tmp']) {
      root = await realpath(base)
      if (root === parse(root).root || root === homedir()) continue
      path = childPath(base, target) ?? (root !== base ? childPath(root, target) : undefined)
      if (path) break
    }
  }
  if (!path || sensitive(path) || privatePath(path)) return
  const stat = await entryStat(root, path)
  if (!stat?.isFile() || stat.nlink !== 1) return
  if (outside && process.getuid && stat.uid !== process.getuid()) return
  const { buffer } = await workingFile(root, path, 10 * MiB)
  if (!hasPrivateKey(buffer)) return buffer
}

export async function chatImage(cwd: string, name: unknown, temporary: boolean | undefined, signal: AbortSignal) {
  const bytes = await imageFile(cwd, name, temporary)
  // Never share a source file's EXIF or unrelated bytes following the image.
  if (bytes && !signal.aborted) return picture(bytes, true)
}
