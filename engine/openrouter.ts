import type { Frame } from './providers/process.ts'
import type { Reading, UsageWindow } from './usage.ts'

// Neither endpoint reports auto-refill settings. A manually entered threshold
// is a local display preference, never a change to OpenRouter billing.
const origin = 'https://openrouter.ai/api/v1'
const amount = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const record = (value: unknown): Frame | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Frame) : undefined
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const instant = (value: unknown) => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(at) ? at : 0
}

/** `GET /credits` and `GET /key` as `{ credits, key }`, either of which may be
 * missing: an organization's member key may not read the account's credits.
 * Only purchased credits count toward the account's refill threshold. A key
 * or workspace can run out sooner without reducing that balance. */
export function openRouterUsage(answer: unknown): Reading | undefined {
  const credits = record(record(record(answer)?.credits)?.data)
  const key = record(record(record(answer)?.key)?.data)
  const windows: UsageWindow[] = []
  const pot = (label: string, spent: number, limit: number, resets: number, own = false) => {
    const left = limit - spent
    windows.push({
      label,
      used: limit > 0 ? Math.min(100, Math.max(0, (spent / limit) * 100)) : 100,
      resets,
      note: own ? `${usd.format(spent)} of ${usd.format(limit)}` : `${usd.format(left)} left`,
      // Credits bought over the years say little as a share: they are judged in dollars.
      ...(own && { left }),
    })
  }
  const bought = amount(credits?.total_credits)
  const spent = amount(credits?.total_usage)
  const balance = bought !== undefined && spent !== undefined ? bought - spent : undefined
  if (bought !== undefined && spent !== undefined && (bought > 0 || spent > 0)) pot('Credits', spent, bought, 0, true)
  const budgets = Array.isArray(key?.budgets) ? key.budgets.map(record) : []
  const limit = amount(key?.limit)
  const remaining = amount(key?.limit_remaining)
  if (limit !== undefined && remaining !== undefined) {
    const own = budgets.find((budget) => budget?.scope === 'key_limit')
    pot('Key limit', limit - remaining, limit, instant(own?.resets_at))
  }
  // The budget that stops requests first, when it is not the key's own limit.
  const budget = record(key?.effective_budget)
  const cap = amount(budget?.limit_usd)
  const used = amount(budget?.spend_usd)
  if (budget && budget.scope !== 'key_limit' && cap !== undefined && used !== undefined)
    pot(budget.scope === 'workspace' ? 'Workspace' : 'Guardrail', used, cap, instant(budget.resets_at))
  // Grants are counted apart from what was bought, and may be tied to some
  // models: said, but not part of the balance.
  const granted = amount(credits?.grant_credits)
  const drawn = amount(credits?.grant_usage)
  const month = amount(key?.usage_monthly)
  const words = [
    granted && drawn !== undefined ? `${usd.format(granted - drawn)} of grants left` : '',
    month === undefined ? '' : `${usd.format(month)} spent this month with this key`,
  ]
    .filter(Boolean)
    .join(' · ')
  if (balance === undefined && !words && !windows.length) return
  return {
    plan: key?.is_free_tier === true ? 'Free tier' : '',
    windows,
    credits: words,
    ...(balance !== undefined && { balance: Math.round(balance * 100) / 100 }),
  }
}

/** Where the balance is read from: nowhere without a key. */
export type Wallet = { configured(): boolean; read(): Promise<Frame | undefined> }
/** Reads both answers with the saved key, which goes to openrouter.ai alone
 * and into no message. A refusal leaves that answer out; anything else fails
 * the reading, so the last numbers stay. */
export function openRouterWallet(key: () => string | undefined, fetcher: typeof fetch = fetch): Wallet {
  const get = async (secret: string, path: string) => {
    const response = await fetcher(`${origin}/${path}`, {
      headers: { authorization: `Bearer ${secret}` },
      // Never carried to another host.
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if ([401, 403, 404].includes(response.status)) return undefined
    if (!response.ok) throw Error(`OpenRouter answered ${response.status}.`)
    return (await response.json()) as unknown
  }
  return {
    configured: () => !!key()?.trim(),
    async read() {
      const secret = key()?.trim()
      if (!secret) return
      const [credits, own] = await Promise.all([get(secret, 'credits'), get(secret, 'key')])
      if (credits || own) return { credits, key: own }
    },
  }
}
