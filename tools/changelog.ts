import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { markdown, parse, publish, unreleased, type Release } from '../engine/changelog.ts'

const file = 'CHANGELOG.md'
const semver = /^\d+\.\d+\.\d+$/
const usage = `Use: bun tools/changelog.ts <command>
  check              fail unless the version in package.json has entries in ${file}
  release <version>  move the Unreleased entries into a section for <version>, dated today,
                     and set that version in package.json
  notes [version]    print a version's entries as Markdown (default: the version in package.json)
  json               print changelog.json, as published with a release`

const today = () => {
  const now = new Date()
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
}
const manifest = (root: string) => readFileSync(join(root, 'package.json'), 'utf8')
function current(root: string): string {
  const { version } = JSON.parse(manifest(root))
  if (typeof version !== 'string' || !semver.test(version)) throw Error('package.json has no X.Y.Z version.')
  return version
}
const source = (root: string) => readFileSync(join(root, file), 'utf8')
const entries = (release?: Release) => release?.sections.reduce((n, section) => n + section.items.length, 0) ?? 0

function section(root: string, version: string) {
  const release = parse(source(root)).find((r) => r.version === version)
  const how = `Write its entries under "## ${unreleased}" and run "bun run changelog release ${version}"`
  if (!release) throw Error(`${file} has no section for ${version}. ${how}, or add "## ${version} — ${today()}".`)
  if (!entries(release)) throw Error(`The ${version} section of ${file} is empty. Say what changed for users.`)
  return release
}

/** Refuses a version nobody described: a release must say what it changes. */
export function check(root: string) {
  const version = current(root)
  const release = section(root, version)
  return `${file} describes ${version}: ${entries(release)} ${entries(release) === 1 ? 'entry' : 'entries'}.`
}

/** One version's entries as Markdown, for the release page. */
export function notes(root: string, version = current(root)) {
  return markdown(section(root, version))
}

/** `changelog.json` for the release being built. */
export function json(root: string) {
  return publish(source(root))
}

/** Cuts a version: what was Unreleased becomes its section, dated `date`, and
 * package.json takes the version, which is what the release workflow publishes. */
export function release(root: string, version: string, date = today()) {
  if (!semver.test(version)) throw Error('Name the version as X.Y.Z.')
  const [next, now] = [version, current(root)].map((v) => v.split('.').map(Number))
  const step = next.map((part, i) => part - now[i]).find(Boolean) ?? 0
  if (step < 0) throw Error(`${version} is older than ${current(root)}, the version in package.json.`)
  const text = source(root)
  const known = parse(text)
  if (known.some((r) => r.version === version)) throw Error(`${file} already has a section for ${version}.`)
  if (!entries(known.find((r) => r.version === unreleased)))
    throw Error(`Nothing to release: "## ${unreleased}" in ${file} has no entries.`)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(eol)
  const at = lines.findIndex((line) => /^##\s+\[?unreleased\]?\s*#*\s*$/i.test(line.trim()))
  if (at < 0) throw Error(`${file} has no "## ${unreleased}" heading.`)
  lines.splice(at + 1, 0, '', `## ${version} — ${date}`)
  // Only the version changes: the rest of package.json keeps its formatting.
  const before = manifest(root)
  let found = false
  const after = before.replace(/^(\s*"version"\s*:\s*")[^"]*(")/m, (_, open: string, close: string) => {
    found = true
    return open + version + close
  })
  if (!found) throw Error('package.json has no version to set.')
  writeFileSync(join(root, file), lines.join(eol))
  writeFileSync(join(root, 'package.json'), after)
  return `${version} is cut in ${file} and package.json. Review them, commit, and push the tag v${version}.`
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..')
  const [command, argument] = process.argv.slice(2)
  try {
    if (command === 'check') console.log(check(root))
    else if (command === 'release' && argument) console.log(release(root, argument))
    else if (command === 'notes') process.stdout.write(notes(root, argument))
    else if (command === 'json') process.stdout.write(json(root))
    else {
      console.error(usage)
      process.exit(2)
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
