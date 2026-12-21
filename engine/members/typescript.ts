import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import ts from 'typescript'
import { sensitive, validate } from '../git/files.ts'
import { hasCredentials, privatePath } from '../git/safety.ts'
import { libraries } from './libraries.ts' with { type: 'macro' }
import type { Member, MemberQuery } from './types.ts'

// Compiler paths are virtual. Neither the compiler's installation nor the
// checkout's ancestors are part of its filesystem, even for absolute imports.
const project = '/checkout/'
const source = /\.(?:[mc]?[jt]s|[jt]sx)$/i
const identifier = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u
const options: ts.CompilerOptions = {
  module: ts.ModuleKind.Preserve,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ESNext,
  jsx: ts.JsxEmit.Preserve,
  strict: true,
  allowJs: true,
  checkJs: true,
  allowImportingTsExtensions: true,
  maxNodeModuleJsDepth: 1,
  noEmit: true,
  types: [],
  libReplacement: false,
  lib: ['lib.es2025.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts', 'lib.dom.asynciterable.d.ts'],
}

type Script = { text: string; version: string; snapshot: ts.IScriptSnapshot }
function script(text: string, version: string): Script {
  return { text, version, snapshot: ts.ScriptSnapshot.fromString(text) }
}
const libs = new Map<string, Script>()
for (const [name, text] of Object.entries(libraries())) libs.set('/lib/' + name, script(text, 'lib'))

function allowed(path: string) {
  if (path.length > 4096 || !(source.test(path) || /(?:^|\/)package\.json$/.test(path))) return false
  try {
    validate(path)
  } catch {
    return false
  }
  return !sensitive(path) && !privatePath(path)
}

function read(path: string, size: number, ino: number, dev: number) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== ino || stat.dev !== dev || stat.size !== size) return
    const bytes = Buffer.allocUnsafe(size)
    for (let offset = 0; offset < size;) {
      const count = readSync(fd, bytes, offset, size - offset, offset)
      if (!count) return
      offset += count
    }
    if (bytes.includes(0)) return
    const text = bytes.toString('utf8')
    if (!hasCredentials(text)) return text
  } finally {
    closeSync(fd)
  }
}

// The parser gives even an unfinished access a (missing) name starting
// immediately after the dot. Dots in comments, strings and JSX text have none.
function accessAt(node: ts.Node, offset: number): ts.PropertyAccessExpression | undefined {
  if (ts.isPropertyAccessExpression(node) && node.name.pos === offset) return node
  return node.forEachChild(child => child.pos < offset && child.end >= offset ? accessAt(child, offset) : undefined)
}

function kind(entry: ts.CompletionEntry): Member['kind'] {
  switch (entry.kind) {
    case 'method': case 'function': case 'class': case 'module': case 'enum': return entry.kind
    case 'const': case 'enum member': return 'constant'
    default: return 'property'
  }
}

export class TypescriptMembers {
  private readonly service: ts.LanguageService
  private readonly excluded?: string
  private active = ''
  private revision = 0
  private files = new Map<string, Script | undefined>()
  private previous = new Map<string, Script | undefined>()
  private directories = new Set<string>()
  private remaining = 0

  constructor(private readonly root: string, directory: string) {
    // A project can contain the profile, or be a managed checkout inside it.
    // Never follow an import *into* the profile from the containing project.
    const home = realpathSync(directory)
    if (!root.startsWith(home + sep)) this.excluded = home + sep
    const host: ts.LanguageServiceHost & Pick<ts.CompilerHost, 'hasInvalidatedResolutions'> = {
      getCompilationSettings: () => options,
      getCurrentDirectory: () => '/checkout',
      getDefaultLibFileName: () => '/lib/lib.es2025.d.ts',
      useCaseSensitiveFileNames: () => true,
      getScriptFileNames: () => [this.active],
      getProjectVersion: () => String(this.revision),
      getScriptVersion: name => this.lookup(name)?.version ?? '',
      getScriptSnapshot: name => this.lookup(name)?.snapshot,
      fileExists: name => !!this.lookup(name),
      readFile: name => this.lookup(name)?.text,
      // No filesystem watcher: an overlay or a newly created module can now
      // satisfy a failed lookup, even when the importing text didn't change.
      hasInvalidatedResolutions: name => name.startsWith(project),
    }
    this.service = ts.createLanguageService(host)
  }

  private lookup(name: string) {
    if (!name.startsWith(project)) return libs.get(name)
    if (this.files.has(name)) return this.files.get(name)
    if (this.files.size >= 16_384 || this.remaining <= 0) return
    const path = name.slice(project.length)
    if (!allowed(path)) return
    let file: Script | undefined
    try {
      file = this.disk(name, path)
    } catch (error) {
      // A disappearing or inaccessible dependency is an unresolved import.
      if (!(error as NodeJS.ErrnoException).code) throw error
    }
    this.files.set(name, file)
    return file
  }

  private disk(name: string, path: string) {
    const full = join(this.root, path)
    if (this.excluded && full.startsWith(this.excluded)) return
    if (!this.directories.has(this.root)) {
      if (!lstatSync(this.root, { throwIfNoEntry: false })?.isDirectory() || realpathSync(this.root) !== this.root) return
      this.directories.add(this.root)
    }
    let dir = this.root
    if (!this.directories.has(dirname(full))) {
      for (const part of path.split('/').slice(0, -1)) {
        dir = join(dir, part)
        if (this.directories.has(dir)) continue
        if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return
        this.directories.add(dir)
      }
    }
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > Math.min(2 << 20, this.remaining)) return
    if (realpathSync(full) !== full) return
    this.remaining -= stat.size
    const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
    const old = this.previous.get(name)
    if (old?.version === version) return old
    const text = read(full, stat.size, stat.ino, stat.dev)
    if (text !== undefined) return script(text, version)
  }

  private overlay({ path, text }: Pick<MemberQuery, 'path' | 'text'>) {
    if (!allowed(path)) return
    const full = join(this.root, path)
    if (this.excluded && full.startsWith(this.excluded)) return
    const name = project + path
    const old = this.previous.get(name)
    this.files.set(name, old?.text === text ? old : script(text, String(this.revision)))
  }

  complete(query: MemberQuery): Member[] | undefined {
    const { path, text, offset } = query
    if (text[offset - 1] !== '.') return []
    this.active = project + path
    this.revision++
    this.remaining = 16 << 20
    this.directories.clear()
    this.previous = this.files
    this.files = new Map()
    for (const other of query.others) this.overlay(other)
    this.overlay(query)
    if (!this.files.has(this.active)) return []
    const program = this.service.getProgram()!
    this.previous.clear()
    const access = accessAt(program.getSourceFile(this.active)!, offset)
    if (!access) return []
    const checker = program.getTypeChecker()
    const type = checker.getTypeAtLocation(access.expression)
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return undefined

    const list = this.service.getCompletionsAtPosition(this.active, offset, { includeSymbol: true })
    if (!list?.isMemberCompletion) return []
    const result: Member[] = []
    for (const entry of list.entries) {
      // In JS, the service also emits every unrelated identifier in the file
      // as a warning-kind suggestion. Only actual members have symbols.
      if (!entry.symbol || !identifier.test(entry.name) || entry.source || entry.hasAction) continue
      const member = checker.getTypeOfSymbolAtLocation(entry.symbol, access.expression)
      const detail = checker.typeToString(member, access).replace(/\s+/g, ' ')
      result.push({ label: entry.name, kind: kind(entry), detail })
      if (result.length >= 2048) break
    }
    return result
  }

  dispose() {
    this.service.dispose()
    this.files.clear()
    this.previous.clear()
  }
}
