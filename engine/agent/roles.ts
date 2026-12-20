import type { DirectRequest } from './contracts.ts'
import type { Controls } from './loop/controls.ts'

// GUARD reviews tool approvals in auto mode; it never runs a turn.
export const roleName = /^MODEL_(?:DEFAULT|CHAT|PLAN|REVIEW|VISION|ADVISOR|TASK|FAST|DEEP|COMPACT|FALLBACK|GUARD)$/

export function publicSetting(name: string) {
  return (
    roleName.test(name) ||
    /^(?:OPENAI_(?:BASE_URL|MODEL|FORMAT)|AZURE_OPENAI_(?:RESOURCE|DEPLOYMENT)|GOOGLE_CLOUD_(?:LOCATION|PROJECT)|AWS_REGION)$/.test(
      name
    )
  )
}

export function selectModel(req: DirectRequest, turn: Controls) {
  if (req.model && req.model !== 'default') return req.model
  const env = req.env ?? {}
  if (req.images.length && env.MODEL_VISION) return env.MODEL_VISION
  if (turn.mode !== 'code') {
    const role = env[`MODEL_${turn.mode.toUpperCase()}`]
    if (role) return role
  }
  if (req.delegated && env.MODEL_TASK) return env.MODEL_TASK
  // Words in a prompt pick the fast or deep model. A level chosen in the
  // picker is meant for the model chosen beside it.
  if (!req.effort && turn.effort === 'low' && env.MODEL_FAST) return env.MODEL_FAST
  if (!req.effort && turn.effort === 'high' && env.MODEL_DEEP) return env.MODEL_DEEP
  return env.MODEL_DEFAULT || 'default'
}
