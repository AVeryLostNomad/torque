import { z } from 'zod'
import type { DirectRequest, Tool, Toolbox } from '../contracts.ts'
import type { Inspection } from '../../types.ts'
import { clip } from './context.ts'
import { tool as expose } from '../extensions/common.ts'
import { modelId } from './controls.ts'
import { interruptible, reason } from './safety.ts'

const field = z.strictObject({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/),
  type: z.enum(['string', 'number', 'boolean', 'strings']),
})
const assignment = z.strictObject({
  device: z.string().trim().min(1).max(100),
  prompt: z.string().trim().min(1).max(16_000),
  provider: z.enum(['omp', 'codex', 'claude', 'agy']).optional(),
  model: z.string().max(256).optional(),
  output: z.array(field).min(1).max(16).optional(),
})
const idSchema = z.string().regex(/^task-[1-8]$/)
type Assignment = z.infer<typeof assignment>
type Outcome = Inspection & { failed?: boolean; fields?: Record<string, unknown> }
type Entry = { id: string; label: string; done: Promise<Outcome>; result?: Outcome }

const types = { string: z.string(), number: z.number(), boolean: z.boolean(), strings: z.array(z.string()) }
function typed(text: string, fields: NonNullable<Assignment['output']>) {
  const source = text
    .trim()
    .replace(/^Subagent done on [^\n]*?: (?=```|\{)/, '')
    .replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1')
  if (source.length > 5000) throw Error('Structured result exceeds 5000 characters.')
  const shape = Object.fromEntries(fields.map(({ name, type }) => [name, types[type]]))
  try {
    return z.strictObject(shape).parse(JSON.parse(source))
  } catch {
    throw Error('Subagent did not return the requested JSON fields and types.')
  }
}

export function workers(req: DirectRequest, delegate: Tool): Toolbox {
  const entries = new Map<string, Entry>()
  const unread = new Set<Entry>()
  const lookup = (id: string) => {
    const entry = entries.get(id)
    if (!entry) throw Error(`Unknown task: ${id}`)
    return entry
  }
  async function launch(jobs: Assignment[]) {
    if (jobs.length > 8 - entries.size) throw Error(`Only ${8 - entries.size} delegated tasks remain in this turn.`)
    for (const job of jobs) {
      if (job.model && !modelId(job.model)) throw Error('Use a configured model ID, not a URL.')
      if (job.output && new Set(job.output.map((f) => f.name)).size !== job.output.length)
        throw Error('Specify unique output fields.')
    }
    if (!(await req.approve('Delegate to isolated Torque worktrees?', JSON.stringify(jobs, null, 2))))
      throw Error('Delegation declined. Do not retry.')
    req.signal.throwIfAborted()
    return jobs.map(({ output, ...job }) => {
      const number = entries.size + 1
      const id = `task-${number}`
      const label = `Task ${number} on ${job.device}`
      const started = performance.now()
      if (output)
        job.prompt += `\n\nReturn only a JSON object with these required fields (no extra keys, 5000 characters maximum; strings means an array of strings): ${JSON.stringify(output)}`
      req.emit({ kind: 'status', text: `${label} started.` })
      async function run(): Promise<Outcome> {
        try {
          const result = await delegate.run(job)
          if (!output) return result
          const fields = typed(result.text, output)
          return { fields, text: JSON.stringify(fields), image: result.image }
        } catch (error) {
          return { text: reason(error), failed: true }
        }
      }
      const entry: Entry = {
        id,
        label,
        done: run().then((result) => {
          entry.result = result
          const elapsed = ((performance.now() - started) / 1000).toFixed(1)
          req.emit({ kind: 'status', text: `${label} · ${elapsed}s ${result.failed ? 'failed' : 'returned'}.` })
          return result
        }),
      }
      entries.set(id, entry)
      return entry
    })
  }
  async function collect(jobs: Entry[], background = false): Promise<Inspection> {
    const results = await interruptible(req.signal, Promise.all(jobs.map((j) => j.done)))
    for (const job of jobs) unread.delete(job)
    const text = results
      .map((r, i) => `${jobs[i].label}${r.failed ? ' FAILED' : ''}: ${clip(r.text, 5000)}`)
      .join('\n\n')
    if (!background && results.every((r) => r.failed)) throw Error(text)
    const pictures = results.filter((r) => r.image)
    for (const result of pictures.slice(1)) req.emit({ kind: 'image', text: 'Subagent result', image: result.image })
    return { text, image: pictures[0]?.image }
  }
  return {
    workers: { pending: () => unread.size > 0, join: () => collect([...unread], true) },
    tools: [
      expose(delegate.name, delegate.description, assignment, async (spec) => {
        const [job] = await launch([spec])
        const result = await interruptible(req.signal, job.done)
        if (result.failed) throw Error(result.text)
        return { text: result.text, image: result.image }
      }),
      expose(
        'task',
        'Run up to four independent tasks in isolated worktrees on torque_devices. Optional output fields enforce exact JSON types. Set background for handles; use wait or task_result to retrieve.',
        z.strictObject({ tasks: z.array(assignment).min(1).max(4), background: z.boolean().optional() }),
        async ({ tasks, background }) => {
          const jobs = await launch(tasks)
          if (!background) return collect(jobs)
          for (const job of jobs) unread.add(job)
          return { text: jobs.map((job) => `${job.id}: ${job.label}`).join('\n') }
        }
      ),
      expose(
        'wait',
        'Wait for the next background worker or all listed jobs. Omit ids to wait for uncollected workers.',
        z.strictObject({ ids: z.array(idSchema).min(1).max(8).optional(), all: z.boolean().optional() }),
        async ({ ids, all }) => {
          const jobs = ids ? [...new Set(ids)].map(lookup) : [...unread]
          if (!jobs.length) return { text: 'No pending jobs.' }
          if (!all) await interruptible(req.signal, Promise.race(jobs.map((j) => j.done)))
          return collect(all ? jobs : jobs.filter((j) => j.result), true)
        }
      ),
      expose(
        'task_result',
        'Read a worker result or one validated output field by task id.',
        z.strictObject({ id: idSchema, field: field.shape.name.optional() }),
        async ({ id, field }) => {
          const job = lookup(id)
          if (!job.result) return { text: `${id} is running.` }
          if (job.result.failed) {
            unread.delete(job)
            throw Error(job.result.text)
          }
          if (!field) return collect([job])
          if (!job.result.fields || !Object.hasOwn(job.result.fields, field)) throw Error('No such output field.')
          unread.delete(job)
          return { text: JSON.stringify(job.result.fields[field]) }
        }
      ),
    ],
  }
}
