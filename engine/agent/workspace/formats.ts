import { readdir, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { hasPrivateKey } from '../../git/files.ts'
import type { Inspection } from '../../types.ts'
import { allowed, textOf, type Workspace } from './safe.ts'
import { archive } from './formats/archive.ts'
import { pdf } from './formats/pdf.ts'
import { extract, options } from './formats/selection.ts'
import { sqlite } from './formats/sqlite.ts'
import { csv, json, notebook } from './formats/structured.ts'

function imageType(data: Buffer) {
  if (data.length >= 8 && data.readBigUInt64BE() === 0x89504e470d0a1a0an) return 'image/png'
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg'
  if (/^GIF8[79]a/.test(data.toString('ascii', 0, 6))) return 'image/gif'
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
}

export async function readSource(
  ws: Workspace,
  path: string,
  summary: boolean,
  selected: (text: string, selector: string) => string,
  guidance: (path: string) => Promise<string>
): Promise<Inspection> {
  const [address, query] = path.split(/\?(.*)/s)
  const params = new URLSearchParams(query)
  if (address.endsWith(':summary')) summary = true
  let [file, selector = ''] = address.replace(/:summary$/, '').split(/:(.*)/s)
  const finish = (text: string) => ({ text: summary ? extract(text) : text })
  function plain(text: string, editable = false) {
    options(params)
    if (summary && !selector) return finish(text)
    const spec = (selector ? ':' + selector : '') + (editable && !summary ? '' : ':raw')
    return finish(selected(text, spec))
  }
  if (/\.(?:sqlite3?|db)$/i.test(file)) return finish(await sqlite(ws, file, selector, params))
  const target = await ws.locate(file)
  if ((await stat(target)).isDirectory()) {
    const items = (await readdir(target, { withFileTypes: true }))
      .filter((e) => (e.isDirectory() || e.isFile()) && allowed(e.name))
      .map((e) => e.name + (e.isDirectory() ? '/' : ''))
      .sort()
    return plain(items.join('\n') || '(empty directory)')
  }
  let data: Buffer = await ws.bytes(file)
  const [member, rest = ''] = selector.split(/:(.*)/s)
  const entry = archive(file, data, member)
  if (entry) {
    selector = rest
    if (entry.listing !== undefined) return plain(entry.listing)
    data = entry.bytes
    if (hasPrivateKey(data)) throw new Error('Cannot open private keys.')
    file = member
  }
  const mime = imageType(data)
  if (mime) {
    options(params)
    if (selector) throw new Error('Images do not accept text ranges.')
    return {
      text: `${file} · ${mime} · ${data.length} bytes`,
      image: summary ? undefined : { mime, name: basename(file), base64: data.toString('base64') },
    }
  }
  if (/\.pdf$/i.test(file)) {
    options(params)
    return finish(await pdf(ws, data, selector))
  }
  const text = textOf(data)
  if (text === undefined) throw new Error('Unsupported binary file.')
  ws.checkContent(text)
  if (/\.ipynb$/i.test(file) && !selector.split(':').includes('raw')) {
    options(params)
    return finish(notebook(ws, text, selector))
  }
  if (/\.(?:jsonl?|ndjson)$/i.test(file) && params.size)
    return finish(json(ws, text, !/\.json$/i.test(file), selector, params))
  if (/\.[ct]sv$/i.test(file)) {
    const table = csv(ws, text, /\.tsv$/i.test(file) ? '\t' : ',', params, !!selector)
    if (table !== undefined) return finish(table)
  }
  const result = plain(text, !entry)
  if (!entry && !summary && !selector.split(':').includes('raw')) result.text = await guidance(file) + result.text
  return result
}
