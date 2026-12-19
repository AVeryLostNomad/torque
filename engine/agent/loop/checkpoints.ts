import { z } from 'zod'
import type { Tool } from '../contracts.ts'
import { tool } from '../extensions/common.ts'
import type { Segment } from './context.ts'

// Only collapse complete tool-call groups in the model's working context. The
// visible transcript, actual workspace, usage and guidance remain untouched.
export function checkpoints(groups: Segment[]): Tool[] {
  const positions = new Map<string, number>()
  const id = z.string().regex(/^[\w.-]{1,48}$/)
  return [
    tool(
      'checkpoint',
      'Mark the end of this batch before exploring. Use rewind later to replace the exploration in model context with a concise report. Does not save or change files.',
      z.strictObject({ id }),
      async ({ id }) => {
        if (positions.has(id)) throw Error('Checkpoint already exists.')
        if (positions.size >= 12) throw Error('Too many active checkpoints.')
        positions.set(id, groups.length + 1)
        return { text: `Marked ${id}.` }
      }
    ),
    tool(
      'rewind',
      'Collapse completed batches following a checkpoint into report. Include the evidence and any changes and failures. Does not undo tools, change files, or erase user-visible history.',
      z.strictObject({ id, report: z.string().trim().min(1).max(4096) }),
      async ({ id, report }) => {
        const position = positions.get(id)
        if (position === undefined) throw Error('Unknown or expired checkpoint.')
        if (position >= groups.length) throw Error('No completed exploration after the checkpoint.')
        for (const [name, index] of positions) if (index >= position) positions.delete(name)
        const count = groups.length - position
        groups.length = position
        return { text: `Collapsed ${count} batches after ${id}. Agent report:\n${report}` }
      }
    ),
  ]
}
