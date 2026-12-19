import { extname, relative } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { Host } from './host.ts'
import { family, languageOf, serverCommand } from './languages.ts'
import { pathKey, reviewEdit, source, type Document } from './rename.ts'
import { Wire } from './wire.ts'

export const lspInput = z.strictObject({
  action: z.enum([
    'diagnostics', 'definition', 'typeDefinition', 'implementation', 'hover', 'signatureHelp', 'references',
    'symbols', 'workspaceSymbols', 'rename', 'format', 'codeActions',
  ]),
  file: z.string().min(1).describe('Project file; also selects the language server for workspaceSymbols.'),
  line: z.int().positive().optional(),
  column: z.int().positive().optional(),
  endLine: z.int().positive().optional().describe('codeActions: optional exclusive end of the selection, with endColumn.'),
  endColumn: z.int().positive().optional(),
  query: z.string().min(1).max(1024).optional().describe('Symbol name for workspaceSymbols.'),
  newName: z.string().min(1).max(256).optional(),
  index: z.int().positive().optional().describe('codeActions: omit to list; choose a one-based index to preview or apply.'),
  tabSize: z.int().min(1).max(16).optional().describe('format: default 2.'),
  insertSpaces: z.boolean().optional().describe('format: default true.'),
  apply: z.boolean().optional().describe('rename, format or selected codeActions: preview unless true; writes require approval.'),
})
type Input = z.infer<typeof lspInput>
type Point = { line: number; character: number }
type Diagnostic = { range: { start: Point; end: Point }; severity?: number; message: string }
type Action = { title: string; kind?: string; disabled?: { reason: string }; edit?: unknown; command?: unknown }

function compare(a: Point, b: Point) {
  return a.line - b.line || a.character - b.character
}

class Server {
  readonly docs = new Map<string, Document>()
  private published = new WeakMap<Document, Diagnostic[]>()
  private pull = false
  private save?: { includeText?: boolean }
  private resolveActions = false

  constructor(readonly wire: Wire) {
    wire.onEvent = (method, params) => {
      if (method !== 'textDocument/publishDiagnostics' || !Array.isArray(params.diagnostics)) return
      if (typeof params.uri !== 'string' || !params.uri.startsWith('file:')) return
      const doc = this.docs.get(pathKey(fileURLToPath(params.uri)))
      if (doc && (params.version == null || params.version === doc.version)) this.published.set(doc, params.diagnostics)
    }
  }

  async initialize(rootUri: string) {
    const { capabilities } = await this.wire.request('initialize', {
      processId: process.pid,
      rootUri,
      initializationOptions: { disableAutomaticTypingAcquisition: true },
      workspaceFolders: [{ uri: rootUri, name: 'project' }],
      capabilities: {
        general: { positionEncodings: ['utf-16'] },
        workspace: { workspaceFolders: true, configuration: true, workspaceEdit: { documentChanges: true } },
        textDocument: {
          synchronization: { didSave: true },
          diagnostic: {},
          publishDiagnostics: { versionSupport: true, dataSupport: true },
          codeAction: {
            codeActionLiteralSupport: {
              codeActionKind: { valueSet: ['', 'quickfix', 'refactor', 'refactor.extract', 'refactor.inline',
                'refactor.rewrite', 'source', 'source.organizeImports', 'source.fixAll'] },
            },
            disabledSupport: true,
            dataSupport: true,
            resolveSupport: { properties: ['edit'] },
          },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          hover: { contentFormat: ['markdown', 'plaintext'] },
        },
      },
    })
    if (capabilities.positionEncoding && capabilities.positionEncoding !== 'utf-16')
      throw Error('Server does not support UTF-16 positions.')
    this.pull = !!capabilities.diagnosticProvider
    this.save = capabilities.textDocumentSync?.save
    this.resolveActions = !!capabilities.codeActionProvider?.resolveProvider
    this.wire.notify('initialized', {})
  }

  async sync(host: Host, path: string, languageId: string, deadline = Infinity) {
    const key = pathKey(path)
    const previous = this.docs.get(key)
    const text = await source(host, path)
    host.check()
    if (performance.now() >= deadline || this.docs.get(key) !== previous) throw Error('Superseded document sync.')
    if (previous?.text === text) return previous
    const uri = previous?.uri ?? pathToFileURL(path).href
    const version = (previous?.version ?? 0) + 1
    const doc = { path, uri, text, version }
    this.docs.set(key, doc)
    if (previous) {
      this.wire.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] })
      if (this.save) this.wire.notify('textDocument/didSave', { textDocument: { uri }, text: this.save.includeText ? text : undefined })
    } else this.wire.notify('textDocument/didOpen', { textDocument: { uri, languageId, version, text } })
    return doc
  }

  async diagnose(doc: Document, timeout = 12000): Promise<Diagnostic[] | undefined> {
    if (this.pull) {
      try {
        const response = await this.wire.request('textDocument/diagnostic', { textDocument: { uri: doc.uri } }, timeout)
        return response?.items
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'TimeoutError')) throw error
        return
      }
    }
    if (await this.wire.until(() => this.published.has(doc), timeout)) return this.published.get(doc)
  }

  async actions(host: Host, doc: Document, start: Point, end: Point, input: Input) {
    if (compare(end, start) < 0) throw Error('Selection ends before it starts.')
    const diagnostics = (await this.diagnose(doc, 1000))?.filter(
      ({ range }) => compare(range.end, start) >= 0 && compare(range.start, end) <= 0
    ) ?? []
    const actions: Action[] = (await this.wire.request('textDocument/codeAction', {
      textDocument: { uri: doc.uri }, range: { start, end }, context: { diagnostics },
    })) ?? []
    if (!input.index) {
      return actions.map(({ title, kind, disabled, command, edit }, i) => ({
        index: i + 1, title, kind,
        unavailable: disabled?.reason ?? (command || (!edit && !this.resolveActions) ? 'Only text edits are supported.' : undefined),
      }))
    }
    let action = actions[input.index - 1]
    if (!action) throw Error('Unknown code action index. List codeActions first.')
    if (!action.disabled && !action.command && !action.edit && this.resolveActions)
      action = await this.wire.request('codeAction/resolve', action)
    if (action.disabled) throw Error(`Disabled code action: ${action.disabled.reason}`)
    if (action.command || !action.edit) throw Error('Only text edits are supported; server commands cannot be executed.')
    return reviewEdit(host, this.docs, action.edit, !!input.apply, 'code action')
  }
}

const feedbackBudget = 350

export function lsp(host: Host) {
  const servers = new Map<string, Server>()

  async function diagnosticsIfActive(file: string): Promise<string | undefined> {
    host.check()
    const language = languageOf(file)
    const active = language && servers.get(family(language))
    if (!active || active.wire.child.closed) return
    // Never start, wait for initialization, or re-read other open files on the write path.
    const deadline = performance.now() + feedbackBudget
    const feedback = async () => {
      const path = await host.file(file)
      const doc = await active.sync(host, path, language, deadline)
      const diagnostics = await active.diagnose(doc, Math.max(1, deadline - performance.now()))
      if (!diagnostics?.length || active.docs.get(pathKey(path)) !== doc) return
      const lines: string[] = []
      for (const { severity, message, range } of diagnostics) {
        if (severity && severity > 2) continue
        const at = `${range.start.line + 1}:${range.start.character + 1}`
        lines.push(`${at} ${severity === 2 ? 'warning' : 'error'}: ${host.clean(message).slice(0, 400)}`)
        if (lines.length === 8) break
      }
      if (lines.length) return host.clean(`Diagnostics for ${relative(host.root, path)}:\n${lines.join('\n')}`)
    }
    const timeout = Promise.withResolvers<undefined>()
    const timer = setTimeout(timeout.resolve, feedbackBudget)
    try {
      const result = await Promise.race([feedback(), timeout.promise])
      host.check()
      return result
    } catch {
      // A missing file, busy indexer, or failed server must not turn a successful save into a failure.
      host.check()
    } finally {
      clearTimeout(timer)
    }
  }

  async function run(input: Input) {
    const { action, file, line, column, newName, apply, endLine, endColumn, query } = input
    host.check()
    if (!['diagnostics', 'symbols', 'workspaceSymbols', 'format'].includes(action) && (!line || !column))
      throw Error('Specify one-based line and column.')
    if (action === 'rename' && !newName) throw Error('Rename requires newName.')
    if (action === 'workspaceSymbols' && !query) throw Error('workspaceSymbols requires query.')
    if (action === 'codeActions') {
      if (!!endLine !== !!endColumn) throw Error('Specify both endLine and endColumn.')
      if (apply && !input.index) throw Error('Select a code action index first.')
    }
    const path = await host.file(file)
    const language = languageOf(path)
    if (!language) throw Error(`Unsupported file extension: ${extname(path)}`)
    const key = family(language)
    let active = servers.get(key)
    if (!active || active.wire.child.closed) {
      const rootUri = pathToFileURL(host.root).href
      const child = await host.start('Start project language server', serverCommand(host, key))
      active = new Server(new Wire(child, 'lsp', rootUri))
      try {
        await active.initialize(rootUri)
      } catch (error) {
        await child.close()
        throw error
      }
      servers.set(key, active)
    }
    // Changes made by other tools must be visible to subsequent cross-file queries.
    for (const [key, doc] of active.docs) {
      if (key === pathKey(path)) continue
      try {
        await active.sync(host, doc.path, languageOf(doc.path)!)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        active.docs.delete(key)
        active.wire.notify('textDocument/didClose', { textDocument: { uri: doc.uri } })
      }
    }
    const doc = await active.sync(host, path, language)
    const textDocument = { uri: doc.uri }
    if (action === 'diagnostics') {
      const diagnostics = await active.diagnose(doc)
      if (!diagnostics) throw Error('No diagnostics published yet; retry after indexing.')
      return diagnostics
    }
    if (action === 'symbols') return active.wire.request('textDocument/documentSymbol', { textDocument })
    if (action === 'workspaceSymbols') return active.wire.request('workspace/symbol', { query })
    if (action === 'format') {
      const options = { tabSize: input.tabSize ?? 2, insertSpaces: input.insertSpaces ?? true }
      const edits = await active.wire.request('textDocument/formatting', { textDocument, options })
      return reviewEdit(host, active.docs, { changes: { [doc.uri]: edits ?? [] } }, !!apply, 'format')
    }
    const position = { line: line! - 1, character: column! - 1 }
    if (action === 'codeActions') {
      const end = endLine && endColumn ? { line: endLine - 1, character: endColumn - 1 } : position
      return active.actions(host, doc, position, end, input)
    }
    const params = { textDocument, position }
    if (action === 'rename') {
      const edit = await active.wire.request('textDocument/rename', { ...params, newName })
      return reviewEdit(host, active.docs, edit, !!apply, 'rename')
    }
    return active.wire.request(
      `textDocument/${action}`,
      action === 'references' ? { ...params, context: { includeDeclaration: true } } : params
    )
  }
  return Object.assign(run, { diagnosticsIfActive })
}
