import { init, type WrappedPdfiumModule } from '@embedpdf/pdfium'
import wasmPath from '@embedpdf/pdfium/pdfium.wasm' with { type: 'file' }
import type { Workspace } from '../safe.ts'
import { indices } from './selection.ts'

// Compile the bundled asset once, but give each document a fresh WASM heap.
// No network loader, form environment, scripts or external PDF actions.
let compiled: Promise<WebAssembly.Module> | undefined
async function engine() {
  compiled ??= Bun.file(wasmPath).arrayBuffer().then((bytes) => WebAssembly.compile(bytes))
  const module = await compiled
  return init({
    instantiateWasm(imports, ready) {
      const resize = imports.env.emscripten_resize_heap
      if (typeof resize !== 'function') throw new Error('Unsupported PDFium allocator.')
      imports.env.emscripten_resize_heap = (size: number) => {
        if ((size >>> 0) > 96 * 1024 * 1024) throw new Error('PDF exceeds the extraction memory limit.')
        return resize(size)
      }
      const instance = new WebAssembly.Instance(module, imports)
      ready(instance)
      return instance.exports
    },
  })
}

function pageText(api: WrappedPdfiumModule, document: number, index: number) {
  const page = api.FPDF_LoadPage(document, index)
  if (!page) throw new Error('Cannot load PDF page.')
  try {
    const text = api.FPDFText_LoadPage(page)
    if (!text) throw new Error('Cannot load PDF text.')
    try {
      const count = api.FPDFText_CountChars(text)
      if (count < 0 || count > 250_000) throw new Error('Invalid or oversized PDF page.')
      if (!count) return '(no embedded text)'
      const buffer = api.pdfium.wasmExports.malloc((count + 1) * 2)
      if (!buffer) throw new Error('PDF text allocation failed.')
      try {
        const length = api.FPDFText_GetText(text, 0, count, buffer)
        if (length < 1 || length > count + 1) throw new Error('Invalid PDF text.')
        const bytes = api.pdfium.HEAPU8.subarray(buffer, buffer + (length - 1) * 2)
        return new TextDecoder('utf-16le').decode(bytes).replaceAll('\r\n', '\n')
      } finally {
        api.pdfium.wasmExports.free(buffer)
      }
    } finally {
      api.FPDFText_ClosePage(text)
    }
  } finally {
    api.FPDF_ClosePage(page)
  }
}

export async function pdf(ws: Workspace, bytes: Buffer, selector: string) {
  const api = await engine()
  ws.signal.throwIfAborted()
  api.PDFiumExt_Init()
  const pointer = api.pdfium.wasmExports.malloc(bytes.length)
  try {
    if (!pointer) throw new Error('PDF allocation failed.')
    api.pdfium.HEAPU8.set(bytes, pointer)
    const document = api.FPDF_LoadMemDocument(pointer, bytes.length, '')
    if (!document) throw new Error('Invalid or password-protected PDF.')
    try {
      const count = api.FPDF_GetPageCount(document)
      const output = [`PDF · ${count} pages`]
      let size = 0
      for (const n of indices(selector, count)) {
        if (output.length > 32 || size > 64_000) {
          output.push(`[truncated before page ${n}; select :N-M]`)
          break
        }
        ws.signal.throwIfAborted()
        const text = pageText(api, document, n - 1)
        ws.checkContent(text)
        output.push(`Page ${n}\n${text}`)
        size += text.length
      }
      return output.join('\n')
    } finally {
      api.FPDF_CloseDocument(document)
    }
  } finally {
    api.pdfium.wasmExports.free(pointer)
    api.FPDF_DestroyLibrary()
  }
}
