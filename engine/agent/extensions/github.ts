import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { checkRepo, checkToken } from '../../github/api.ts'
import type { DirectRequest } from '../contracts.ts'
import { approve, childEnv, parse, request, result, tool, windows } from './common.ts'

const run = promisify(execFile)
const repo = z.string().describe('GitHub owner/name')
const number = z.int().positive()

// Only predefined argument vectors. No gh aliases, arbitrary flags, file inputs, checkout, or auth commands.
async function cli(req: DirectRequest, token: string, args: string[]) {
  const env = childEnv()
  const executable = Bun.which(windows ? 'gh.exe' : 'gh', { PATH: env.PATH })
  if (!executable) throw Error('Install GitHub CLI (gh) on this device.')
  const dir = await mkdtemp(join(tmpdir(), 'torque-gh-'))
  try {
    const { stdout } = await run(executable, args, {
      cwd: dir,
      env: {
        ...env,
        GH_TOKEN: checkToken(token),
        GH_HOST: 'github.com',
        GH_CONFIG_DIR: dir,
        GH_PROMPT_DISABLED: '1',
        GH_NO_UPDATE_NOTIFIER: '1',
      },
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
      signal: req.signal,
    }).catch((error: NodeJS.ErrnoException) => {
      req.signal.throwIfAborted()
      throw Error(`GitHub CLI failed (${error.code ?? 'terminated'}). Check access and repository state.`)
    })
    return result(req, stdout.trim() || `gh ${args[0]} ${args[1]} succeeded.`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const fields = [
  'html_url',
  'full_name',
  'description',
  'private',
  'default_branch',
  'topics',
  'number',
  'title',
  'state',
  'user',
  'login',
  'body',
  'created_at',
  'updated_at',
  'merged_at',
  'labels',
  'name',
  'pull_request',
  'draft',
  'head',
  'base',
  'ref',
  'sha',
  'merged',
  'mergeable',
  'comments',
  'review_comments',
  'changed_files',
  'commits',
  'additions',
  'deletions',
  'filename',
  'previous_filename',
  'status',
  'path',
  'line',
  'patch',
  'submitted_at',
]

export function githubTools(req: DirectRequest) {
  const credential = () => req.env?.GH_TOKEN?.trim() || req.env?.GITHUB_TOKEN?.trim()
  const tools = [
    tool(
      'github_read',
      'Read GitHub repo, issue or PR context. Lists use page (20 per page). comments = issue or PR conversation; review_comments = inline PR comments. Private repos require GH_TOKEN or GITHUB_TOKEN.',
      z.strictObject({
        repo,
        kind: z.enum(['repo', 'issue', 'pr', 'diff', 'files', 'comments', 'reviews', 'review_comments']),
        number: number.optional().describe('Issue or PR number. Omit to list issues or PRs.'),
        page: number.optional(),
      }),
      async ({ repo, kind, number, page = 1 }) => {
        if (!number && !['repo', 'issue', 'pr'].includes(kind)) throw Error('An issue or PR number is required.')
        const base = `https://api.github.com/repos/${checkRepo(repo)}`
        const route = kind === 'issue' || kind === 'comments' ? 'issues' : 'pulls'
        const list = `?per_page=20&page=${page}`
        const suffix = kind === 'review_comments' ? 'comments' : kind
        let url = base
        if (kind !== 'repo') {
          url += `/${route}${number ? `/${number}` : list}`
          if (!['pr', 'issue', 'diff'].includes(kind)) url += `/${suffix}${list}`
        }
        const token = credential()
        await approve(
          req,
          'Read GitHub data and share it with the model?',
          `${token ? 'Authenticated' : 'Public'} GET ${url} (${kind})`
        )
        if (credential() !== token) throw Error('GitHub credentials changed. Request access again.')
        const response = await request(req, url, {
          headers: {
            'User-Agent': 'Torque',
            'X-GitHub-Api-Version': '2022-11-28',
            Accept: kind === 'diff' ? 'application/vnd.github.diff' : 'application/vnd.github+json',
            ...(token && { Authorization: `Bearer ${checkToken(token)}` }),
          },
        })
        const text = response.toString()
        return result(req, kind === 'diff' ? text : JSON.stringify(parse(text), fields))
      }
    ),
  ]
  if (credential())
    tools.push(
      tool(
        'github',
        'Run an approved GitHub CLI action on github.com using GH_TOKEN or GITHUB_TOKEN. Requires gh. Supply number except when creating an issue. Comments and new issues require body.',
        z.strictObject({
          repo,
          action: z.enum([
            'issue_create',
            'issue_comment',
            'issue_close',
            'issue_reopen',
            'pr_comment',
            'pr_close',
            'pr_reopen',
            'pr_ready',
            'run_view',
            'run_rerun',
            'run_cancel',
          ]),
          number: number.optional(),
          title: z.string().trim().min(1).max(256).optional(),
          body: z.string().trim().min(1).max(16_000).optional(),
        }),
        async ({ repo, action, number, title, body }) => {
          const token = credential()
          if (!token) throw Error('Configure GH_TOKEN or GITHUB_TOKEN on this device.')
          const [group, verb] = action.split('_')
          const args = [group, verb, '--repo', checkRepo(repo)]
          if (verb === 'create') {
            if (!title || number) throw Error('Provide title and body, not number, for issue_create.')
            args.push(`--title=${title}`)
          } else {
            if (!number || title) throw Error('Provide a number, not a title, for this action.')
            args.push(String(number))
          }
          if (verb === 'create' || verb === 'comment') {
            if (!body) throw Error('A body is required for this action.')
            args.push(`--body=${body}`)
          } else if (body) throw Error('This action does not take a body.')
          await approve(req, `Run gh ${group} ${verb} on GitHub?`, JSON.stringify(['gh', ...args]))
          if (credential() !== token) throw Error('GitHub credentials changed. Request access again.')
          return cli(req, token, args)
        }
      )
    )
  return tools
}
