import { afterEach, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { harnessChoice, harnesses, probe, profiles, signIn } from './harness.ts'
import type { HarnessRequest } from '../types.ts'
import { models, run } from './index.ts'
import { command, configureHarnesses } from './process.ts'

const cleanup: Array<() => void> = []
afterEach(() => {
  configureHarnesses({})
  while (cleanup.length) cleanup.pop()!()
})
function folder() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'torque harness ')))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}
const posix = test.skipIf(process.platform === 'win32')
// Stands in for the Claude CLI: every answer names the profile it was run with.
function fakeClaude(root: string) {
  const file = join(root, 'claude')
  writeFileSync(
    file,
    `#!/bin/sh
case "$1" in
  --version) echo "9.8.7 (Fake Code)"; exit 0 ;;
  auth)
    if [ "$2" = login ]; then echo "Visit https://login.example.invalid/device?profile=\${CLAUDE_CONFIG_DIR##*/} to sign in"; exit 0; fi
    printf '{"loggedIn":true,"email":"%s@example.invalid"}\\n' "\${CLAUDE_CONFIG_DIR##*/}"; exit 0 ;;
esac
read -r request
printf '{"type":"control_response","response":{"subtype":"success","request_id":"init","response":{"models":[{"value":"opus","resolvedModel":"claude-opus-5-5","displayName":"Opus 5.5","description":"%s","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh"]}]}}}\\n' "$CLAUDE_CONFIG_DIR"
# A turn goes on: it answers with the arguments it was started with.
read -r servers || exit 0
printf '{"type":"control_response","response":{"subtype":"success","request_id":"servers","response":{}}}\\n'
read -r prompt
printf '{"type":"result","subtype":"success","result":"%s"}\\n' "$*"
`
  )
  chmodSync(file, 0o755)
  return file
}

test('profiles are the default directory and its real siblings', () => {
  const home = folder()
  for (const [dir, file] of [
    ['.claude', 'settings.json'],
    ['.claude-work', 'settings.json'],
    ['.claude-personal', '.claude.json'],
    // Another program's folder, and one the CLI never wrote to.
    ['.claude-code-gui', 'settings.js'],
    ['.claude-empty', 'notes.txt'],
    ['.codex-alt', 'config.toml'],
  ]) {
    mkdirSync(join(home, dir))
    writeFileSync(join(home, dir, file), '{}')
  }
  writeFileSync(join(home, '.claude.json'), '{}')
  writeFileSync(join(home, '.claude-backup'), 'a file, not a folder')
  expect(profiles('claude', '', home)).toEqual([
    { path: join(home, '.claude'), label: 'Default' },
    { path: join(home, '.claude-personal'), label: 'personal' },
    { path: join(home, '.claude-work'), label: 'work' },
  ])
  expect(profiles('claude', join(home, '.claude-work'), home)).toHaveLength(3)
  expect(profiles('claude', '/srv/profiles/team', home).at(-1)).toEqual({ path: '/srv/profiles/team', label: 'team' })
  // The default is offered before the CLI has ever run.
  expect(profiles('codex', '', home)).toEqual([
    { path: join(home, '.codex'), label: 'Default' },
    { path: join(home, '.codex-alt'), label: 'alt' },
  ])
  expect(profiles('agy', '/anything', home)).toEqual([])
})

posix('a chosen binary and profile must exist, and Antigravity has no profiles', () => {
  const root = folder()
  const binary = fakeClaude(root)
  const plain = join(root, 'notes.txt')
  writeFileSync(plain, '')
  expect(harnessChoice('claude', binary, root)).toEqual({ binary, profile: root })
  expect(harnessChoice('claude', '', '')).toEqual({ binary: undefined, profile: undefined })
  expect(() => harnessChoice('claude', plain, '')).toThrow('executable')
  expect(() => harnessChoice('claude', 'claude', '')).toThrow('executable')
  expect(() => harnessChoice('claude', root, '')).toThrow('executable')
  expect(() => harnessChoice('codex', '', join(root, 'missing'))).toThrow('profile folder')
  expect(() => harnessChoice('codex', '', plain)).toThrow('profile folder')
  expect(harnessChoice('agy', '', join(root, 'missing')).profile).toBeUndefined()
})

posix('the chosen binary runs with the chosen profile for discovery, version and account', async () => {
  const root = folder()
  const binary = fakeClaude(root)
  const work = join(root, '.claude-work')
  mkdirSync(work)
  const settings = { claude: { binary, profile: work } }
  configureHarnesses(settings)
  expect(command('claude')).toEqual([binary])
  expect(await models('claude')).toEqual([
    { id: 'default', name: 'Default', detail: '', efforts: [], effort: '' },
    {
      id: 'claude-opus-5-5',
      name: 'Opus 5.5',
      detail: work,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      effort: '',
    },
  ])
  await probe('claude')
  expect(harnesses(settings).find((h) => h.id === 'claude')).toMatchObject({
    installed: true,
    binary,
    customBinary: binary,
    profile: work,
    profileVariable: 'CLAUDE_CONFIG_DIR',
    version: '9.8.7',
    account: '.claude-work@example.invalid',
  })
  // Without a profile the CLI keeps whatever this process itself runs with.
  configureHarnesses({ claude: { binary } })
  expect((await models('claude'))[1].detail).toBe(process.env.CLAUDE_CONFIG_DIR ?? '')
  // A binary that was removed gives way to the one on PATH.
  configureHarnesses({ claude: { binary: join(root, 'gone') } })
  expect(command('claude')).not.toEqual([join(root, 'gone')])
})

posix('a chosen effort is passed to Claude as its own flag, and nothing when it is left alone', async () => {
  const root = folder()
  configureHarnesses({ claude: { binary: fakeClaude(root) } })
  const started = async (effort: HarnessRequest['effort']) => {
    let argv = ''
    await run({
      provider: 'claude',
      model: 'claude-opus-5-5',
      effort,
      cwd: root,
      prompt: 'hello',
      images: [],
      system: '',
      signal: new AbortController().signal,
      emit: (event) => (argv += event.text),
      approve: async () => false,
      mcp: { command: 'true', args: [], env: {} },
    })
    return argv
  }
  expect(await started('xhigh')).toContain('--model=claude-opus-5-5 --effort xhigh')
  expect(await started('')).not.toContain('--effort')
})

posix('signing in opens an address the CLI only printed, for the chosen profile', async () => {
  const root = folder()
  const work = join(root, '.claude-work')
  mkdirSync(work)
  configureHarnesses({ claude: { binary: fakeClaude(root), profile: work } })
  const opened: string[] = []
  expect(await signIn('claude', (url) => opened.push(url))).toBe(true)
  expect(opened).toEqual(['https://login.example.invalid/device?profile=.claude-work'])
})
