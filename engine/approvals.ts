import { createHmac } from 'node:crypto'
import type { ApprovalCategory } from './types.ts'

export const approvalLabels: Record<ApprovalCategory, string> = {
  'file-read': 'all file reads',
  'image-display': 'all image previews and earlier chat images',
}

export function isApprovalCategory(value: unknown): value is ApprovalCategory {
  return typeof value === 'string' && Object.hasOwn(approvalLabels, value)
}

// Store routing keys aren't encrypted. Keep even a guessable command or path
// private, and bind every field without ambiguous separators or prefix matches.
export function approvalId(key: Buffer, ...fields: unknown[]) {
  return createHmac('sha256', key).update('torque/approval/1:').update(JSON.stringify(fields)).digest('hex')
}

// Some built-in tools can only supply a sanitized preview. Never turn two
// different hidden inputs into the same durable permission.
export function completeApproval(title: string, detail: string) {
  const omitted = /\[(?:redacted|private key|truncated|… \d+ characters omitted …)\]/i
  return !!title.trim() && !!detail.trim() && !omitted.test(title) && !omitted.test(detail)
}
