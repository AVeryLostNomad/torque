import { parentPort, workerData } from 'node:worker_threads'
import { family, languageOf } from './agent/runtime/languages.ts'
import { projectRoot } from './git/files.ts'
import { sourceMembers } from './members/source.ts'
import type { MemberQuery } from './members/types.ts'
import { TypescriptMembers } from './members/typescript.ts'

// Never execute checkout code, load its compiler/plugins, or ask a model.
// Compiler startup and filesystem traversal stay off the engine event loop.
const root = await projectRoot(workerData.cwd)
let service: TypescriptMembers | undefined
parentPort!.on('message', (query: MemberQuery) => {
  if (family(languageOf(query.path) ?? '') === 'typescript') {
    service ??= new TypescriptMembers(root, workerData.home)
    const members = service.complete(query)
    if (members) return parentPort!.postMessage(members)
  }
  parentPort!.postMessage(sourceMembers(query))
})
