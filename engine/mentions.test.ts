import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Finder, references } from './mentions.ts'
import type { Project } from './protocol.ts'

test('a menu searches the whole checkout, including folders but not ignored or sensitive paths', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'torque-mentions-'))
  try {
    execFileSync('git', ['init', '-q', cwd])
    await mkdir(join(cwd, 'docs/nested'), { recursive: true })
    await writeFile(join(cwd, '.gitignore'), 'ignored.md\n')
    await writeFile(join(cwd, 'docs/nested/ignored.md'), '')
    await writeFile(join(cwd, 'docs/nested/.env.local'), '')
    await writeFile(join(cwd, 'docs/nested/First Readme.md'), '')
    const menu = new Finder()
    expect(await menu.find('', '')).toEqual([])
    expect(await menu.find(cwd, '', true)).toEqual([
      { name: 'docs', path: 'docs', type: 'dir' },
      { name: '.gitignore', path: '.gitignore', type: 'file' },
    ])
    expect(await menu.find(cwd, 'nested', false, 1)).toEqual([
      { name: 'nested', path: 'docs/nested', type: 'dir' },
    ])
    expect(await menu.find(cwd, 'nested rdme')).toEqual([
      { name: 'First Readme.md', path: 'docs/nested/First Readme.md', type: 'file' },
    ])
    expect(await menu.find(cwd, 'ignored')).toEqual([])
    expect(await menu.find(cwd, 'env')).toEqual([])
    await writeFile(join(cwd, 'README.md'), '')
    expect((await menu.find(cwd, 'README.md', true, 1))[0].path).toBe('README.md')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a repository chip names one project, and a remote turn gets no local folder', () => {
  const projects: Project[] = [
    { id: '1', name: 'clock', local: true, role: 'owner' },
    {
      id: '2', name: 'clock', role: 'owner',
      repo: { fullName: 'north/clock', private: true, role: 'owner', defaultBranch: 'main' },
    },
  ]
  const ids = ['repo:2', 'repo:2', 'repo:missing', '@Desk']
  expect(references(ids, projects)).toBe('Repository: {"name":"clock","github":"north/clock","branch":"main"}')
  const here = references(['repo:1'], projects, () => tmpdir())
  expect(here).toContain(JSON.stringify(tmpdir()))
  expect(here).not.toContain('north/clock')
})
