import { extname } from 'node:path'
import type { Host } from './host.ts'

const languages = new Map(Object.entries({
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescriptreact',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascriptreact',
  py: 'python', pyi: 'python', pyw: 'python', rs: 'rust', go: 'go', java: 'java', cs: 'csharp',
  c: 'c', h: 'cpp', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hh: 'cpp', hxx: 'cpp', hpp: 'cpp',
  ipp: 'cpp', m: 'objective-c', mm: 'objective-cpp', swift: 'swift', rb: 'ruby', lua: 'lua', zig: 'zig',
  json: 'json', jsonc: 'jsonc', html: 'html', htm: 'html', css: 'css', scss: 'scss', less: 'less',
  yaml: 'yaml', yml: 'yaml', sh: 'shellscript', bash: 'shellscript', toml: 'toml',
  php: 'php', dart: 'dart', ex: 'elixir', exs: 'elixir', hs: 'haskell',
}))

export function languageOf(path: string) {
  const extension = extname(path).slice(1)
  return extension === 'C' ? 'cpp' : languages.get(extension.toLowerCase())
}

// An edit can look up an approved server without resolving any executable or npm entry point.
export function family(language: string) {
  switch (language) {
    case 'typescriptreact':
    case 'javascript':
    case 'javascriptreact':
      return 'typescript'
    case 'c':
    case 'objective-c':
    case 'objective-cpp':
      return 'cpp'
    case 'jsonc':
      return 'json'
    case 'scss':
    case 'less':
      return 'css'
    default:
      return language
  }
}

export function serverCommand(host: Host, name: string): string[] {
  // Windows npm launchers are .cmd files; run their installed JS entry via Node, never a shell.
  function npm(binary: string, pkg: string, entry: string, arg = '--stdio') {
    const installed = host.find(binary)
    return [...(installed ? [installed] : host.nodeTool(pkg, entry)), arg]
  }
  switch (name) {
    case 'typescript':
      return npm('typescript-language-server', 'typescript-language-server', 'lib/cli.mjs')
    case 'python': {
      const pyright = host.find('pyright-langserver', 'basedpyright-langserver')
      if (pyright) return [pyright, '--stdio']
      const pylsp = host.find('pylsp')
      if (pylsp) return [pylsp]
      const ruff = host.find('ruff')
      if (ruff) return [ruff, 'server']
      return [...host.nodeTool('pyright', 'langserver.index.js'), '--stdio']
    }
    case 'rust':
      return [host.require('rust-analyzer')]
    case 'go':
      return [host.require('gopls')]
    case 'java':
      return [host.require('jdtls')]
    case 'csharp':
      return [host.require('csharp-ls')]
    case 'swift':
      return [host.require('sourcekit-lsp')]
    case 'ruby':
      return [host.require('ruby-lsp')]
    case 'lua':
      return [host.require('lua-language-server')]
    case 'zig':
      return [host.require('zls')]
    case 'cpp':
      return [host.require('clangd')]
    case 'json':
    case 'css':
    case 'html': {
      const binary = `vscode-${name}-language-server`
      return npm(binary, 'vscode-langservers-extracted', `bin/${binary}`)
    }
    case 'yaml':
      return npm('yaml-language-server', 'yaml-language-server', 'bin/yaml-language-server')
    case 'shellscript':
      return npm('bash-language-server', 'bash-language-server', 'out/cli.js', 'start')
    case 'toml':
      return [host.require('taplo'), 'lsp', 'stdio']
    case 'php':
      return npm('intelephense', 'intelephense', 'lib/intelephense.js')
    case 'dart':
      return [host.require('dart'), 'language-server', '--protocol=lsp']
    case 'elixir':
      return [host.require('elixir-ls', 'elixir-ls-language-server')]
    case 'haskell':
      return [host.require('haskell-language-server-wrapper', 'haskell-language-server'), '--lsp']
    default:
      throw Error('No installed server discovery for that language.')
  }
}
