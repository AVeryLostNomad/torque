// Shared by workspace search and first-time publishing. Use directory rules
// during Git discovery as well, before a large dependency tree is enumerated.
export const generatedDirectories = [
  'node_modules', 'vendor', 'target', 'dist', 'out', 'build', 'coverage', '__pycache__', '.next', '.nuxt',
  '.venv', 'venv', '.cache', '.turbo', '.gradle', '.build', '.idea', '.vscode-test', '.parcel-cache', '.output',
  '.yarn', '.wrangler', '.terraform', 'DerivedData',
]
export const generated = new RegExp(`^(?:${generatedDirectories.join('|').replaceAll('.', '\\.')})$`, 'i')

const privatePart =
  /^(?:\.aws|\.azure|\.kube|\.docker|\.config|\.vault|\.pypirc|\.git-credentials|\.yarnrc(?:\.yml)?|\.torque-.*\.tmp|\.(?:envrc|dev\.vars|secrets?|credentials?)(?:\..*)?|settings\.local\.json|\.?(?:auth|credentials?|secrets?|tokens?|service[-_]?account|client_secret)(?:(?:[._-].*)?\.(?:jsonl?|ndjson|ya?ml|toml|txt|ini|xml|conf|[ct]sv|ipynb|pdf|zip|jar|whl|apk|tar|tgz|tar\.gz))?|.*\.(?:jks|kdbx|(?:sqlite3?|db)(?:-(?:wal|shm|journal))?|gpg|age|env|tfstate))$/i
const credential =
  /(?:\b(?:sk-(?:proj-|ant-)?[\w-]{20,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,})|\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password|authorization|private[_-]?key|\w+_(?:key|token|secret|password))["']?[ \t]*[:=][ \t]*["']?(?:bearer[ \t]+)?(?!process\.env|req\.env)[\w+/.=-]{12,}|\b\w+:\/\/[^\s/@:]+:[^\s/@]+@)/i

export function privatePath(path: string) {
  return path.split('/').some((part) => {
    const name = part.normalize('NFKC')
    return privatePart.test(name) || /[\x00-\x1f\x7f]|~\d+(?:\.|$)/.test(name)
  })
}

export function hasCredentials(text: string) {
  return credential.test(text) || /-----BEGIN [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-/.test(text)
}
