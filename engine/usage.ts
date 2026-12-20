import type { Provider } from './types.ts'
import type { Frame } from './providers/process.ts'
import { limits } from './providers/index.ts'

// One limit of a subscription: how full it is (0 to 100) and when it empties
// again, in milliseconds since the epoch; 0 when the harness does not say.
export type UsageWindow = { label: string; used: number; resets: number }
// What a signed-in CLI says is used of its subscription. The first window is
// the one a turn runs into first.
export type HarnessUsage = {
  harness: Tracked
  plan: string
  windows: UsageWindow[]
  // The balance or spend beside the plan's own limits, in words; '' when none.
  credits: string
}
// Antigravity's protocol has no reading of its limits.
export const tracked = ['codex', 'claude'] as const
export type Tracked = (typeof tracked)[number]
type Reading = Omit<HarnessUsage, 'harness'>

const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const percent = (value: number) => Math.min(100, Math.max(0, value))
const record = (value: unknown): Frame | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Frame) : undefined
/** A plan's id as a name: `self_serve_business` reads "Self Serve Business". */
function planName(id: unknown) {
  if (typeof id !== 'string' || !/^[a-z0-9_ -]{1,60}$/i.test(id) || id === 'unknown') return ''
  return id
    .split(/[_ -]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ')
}
/** What a window of that many minutes is called: 5h, Day, Week. */
function span(minutes: unknown) {
  const length = number(minutes)
  if (!length || length <= 0) return ''
  const count = (unit: number, one: string, many: string) =>
    length === unit ? one : `${Math.round(length / unit)} ${many}`
  if (length % 10_080 === 0) return count(10_080, 'Week', 'weeks')
  if (length % 1440 === 0) return count(1440, 'Day', 'days')
  return length % 60 === 0 ? `${length / 60}h` : `${Math.round(length)}m`
}

/** Codex's `account/rateLimits/read` answer. Every metered limit has up to two
 * windows; the ones beside the main limit carry that limit's name. */
export function codexUsage(answer: unknown): Reading | undefined {
  const main = record(record(answer)?.rateLimits)
  if (!main) return
  const windows: UsageWindow[] = []
  const add = (limit: Frame, name: string) => {
    for (const key of ['primary', 'secondary']) {
      const used = number(limit[key]?.usedPercent)
      if (used === undefined) continue
      const length = span(limit[key].windowDurationMins)
      const label = name ? [name, key === 'secondary' ? length.toLowerCase() : ''].filter(Boolean).join(' ') : length
      windows.push({ label, used: percent(used), resets: (number(limit[key].resetsAt) ?? 0) * 1000 })
    }
  }
  add(main, '')
  for (const [id, limit] of Object.entries(record(record(answer)?.rateLimitsByLimitId) ?? {})) {
    const other = record(limit)
    if (other && id !== main.limitId) add(other, String(other.limitName || id).slice(0, 40))
  }
  const balance = Number(main.credits?.balance)
  const credits = main.credits?.unlimited
    ? 'Unlimited credits'
    : main.credits?.hasCredits && Number.isFinite(balance)
      ? `${Math.round(balance).toLocaleString('en-US')} credits`
      : ''
  if (windows.length || credits) return { plan: planName(main.planType), windows, credits }
}
/** Codex sends sparse updates while a turn runs: what one names replaces the
 * same field of the last full answer, and what it leaves out stays. */
function merged(answer: Frame, update: Frame): Frame {
  const main = record(answer.rateLimits) ?? {}
  const others = record(answer.rateLimitsByLimitId) ?? {}
  const id = typeof update.limitId === 'string' ? update.limitId : main.limitId
  const patch = Object.fromEntries(Object.entries(update).filter(([, value]) => value != null))
  const own = typeof id !== 'string' || !main.limitId || id === main.limitId
  return {
    ...answer,
    rateLimits: own ? { ...main, ...patch } : main,
    rateLimitsByLimitId: typeof id === 'string' ? { ...others, [id]: { ...record(others[id]), ...patch } } : others,
  }
}

// The windows Claude Code names in its own `/usage`, in its order.
const claudeWindows = [
  ['five_hour', '5h'],
  ['seven_day', 'Week'],
  ['seven_day_opus', 'Opus'],
  ['seven_day_sonnet', 'Sonnet'],
] as const
/** Claude Code's answer to `get_usage`. A plan billed by use has no windows,
 * only what was spent of its monthly cap. */
export function claudeUsage(answer: unknown): Reading | undefined {
  const all = record(answer)
  const limits = record(all?.rate_limits)
  if (!all || !limits) return
  const windows: UsageWindow[] = []
  for (const [key, label] of claudeWindows) {
    const used = number(limits[key]?.utilization)
    if (used === undefined) continue
    const resets = typeof limits[key].resets_at === 'string' ? Date.parse(limits[key].resets_at) : NaN
    windows.push({ label, used: percent(used), resets: Number.isFinite(resets) ? resets : 0 })
  }
  let credits = ''
  const extra = record(limits.extra_usage)
  const cap = number(extra?.monthly_limit)
  const spent = number(extra?.used_credits)
  if (extra?.is_enabled === true && cap && spent !== undefined) {
    windows.push({ label: 'Extra usage', used: percent(number(extra.utilization) ?? (spent / cap) * 100), resets: 0 })
    // Both amounts are in the currency's smallest unit.
    const unit = 10 ** (number(extra.decimal_places) ?? 2)
    const currency = typeof extra.currency === 'string' && /^[A-Z]{3}$/.test(extra.currency) ? extra.currency : 'USD'
    const money = new Intl.NumberFormat('en-US', { style: 'currency', currency })
    credits = `${money.format(spent / unit)} of ${money.format(cap / unit)} extra usage`
  }
  if (windows.length) return { plan: planName(all.subscription_type), windows, credits }
}
const readings: Record<Tracked, (answer: unknown) => Reading | undefined> = { codex: codexUsage, claude: claudeUsage }

// A harness is asked at most once a minute, again every few minutes while the
// app runs, and numbers nobody could confirm for half an hour are dropped.
export const pace = { gap: 60_000, every: 5 * 60_000, stale: 30 * 60_000 }
export type Clock = { now(): number; later(run: () => void, ms: number): () => void }
const wall: Clock = {
  now: Date.now,
  later(run, ms) {
    const timer = setTimeout(run, ms)
    // Never the reason the engine stays alive.
    timer.unref()
    return () => clearTimeout(timer)
  },
}
type Slot = {
  // The harness's last full answer, which its sparse updates are merged into.
  answer?: Frame
  usage?: HarnessUsage
  // When the numbers were last confirmed, and when the harness was last asked.
  at: number
  asked: number
  reading: boolean
  again: boolean
  waiting?: () => void
  // Counts changes of account: a reading begun before one is not the new account's.
  account: number
  // With nothing to show, one failed reading was already asked again.
  retried: boolean
}

/** How much of each signed-in CLI's subscription is used. Every change is
 * sent whole; a failed reading says nothing and keeps the last numbers until
 * they are stale. */
export class Usage {
  private slots = new Map<Tracked, Slot>()
  private sent = '[]'
  private tick?: () => void
  private stopped = false
  constructor(
    private send: (harnesses: HarnessUsage[]) => void,
    private read: (harness: Tracked) => Promise<Frame | undefined> = limits,
    private clock: Clock = wall
  ) {
    for (const harness of tracked)
      this.slots.set(harness, { at: 0, asked: 0, reading: false, again: false, account: 0, retried: false })
  }
  /** Reads every harness now and keeps reading on a slow timer. */
  start() {
    const round = () => {
      for (const harness of tracked) this.refresh(harness)
      this.tick = this.clock.later(round, pace.every)
    }
    round()
  }
  stop() {
    this.stopped = true
    this.tick?.()
    for (const slot of this.slots.values()) slot.waiting?.()
  }
  /** Asks a harness again: at once, or as soon as a minute has passed since
   * it was last asked. A turn's harness is told here when the turn ends. */
  refresh(provider: Provider) {
    const slot = this.slots.get(provider as Tracked)
    if (!slot || this.stopped) return
    if (slot.reading) {
      slot.again = true
      return
    }
    const wait = slot.asked + pace.gap - this.clock.now()
    if (slot.asked && wait > 0) {
      slot.waiting ??= this.clock.later(() => {
        slot.waiting = undefined
        this.refresh(provider)
      }, wait)
      return
    }
    void this.ask(provider as Tracked, slot)
  }
  private async ask(harness: Tracked, slot: Slot) {
    slot.reading = true
    slot.asked = this.clock.now()
    const account = slot.account
    const answer = await this.read(harness).catch(() => undefined)
    slot.reading = false
    if (this.stopped) return
    const reading = account === slot.account && answer && readings[harness](answer)
    if (reading) {
      slot.answer = answer
      slot.usage = { harness, ...reading }
      slot.at = this.clock.now()
      slot.retried = false
    } else if (this.clock.now() - slot.at > pace.stale) {
      slot.answer = slot.usage = undefined
    }
    this.publish()
    // A CLI that was slow to start, or a network not yet up, is asked once
    // more a minute later; a signed-out one then waits for the slow timer.
    const retry = !slot.usage && !slot.retried
    if (retry) slot.retried = true
    if (slot.again || retry) {
      slot.again = false
      this.refresh(harness)
    }
  }
  /** Limits a harness reported on its own while a turn ran. */
  note(provider: Provider, snapshot: unknown) {
    const slot = this.slots.get(provider as Tracked)
    const update = record(snapshot)
    if (provider !== 'codex' || !slot || !update || this.stopped) return
    const answer = merged(slot.answer ?? {}, update)
    const reading = codexUsage(answer)
    if (!reading) return
    slot.answer = answer
    slot.usage = { harness: provider, ...reading }
    slot.at = this.clock.now()
    this.publish()
  }
  /** Another account, profile or binary: the old numbers are not its own. */
  forget(provider: Provider) {
    const slot = this.slots.get(provider as Tracked)
    if (!slot) return
    slot.answer = slot.usage = undefined
    slot.at = 0
    slot.account++
    this.publish()
    this.refresh(provider)
  }
  private publish() {
    const harnesses = tracked.flatMap((harness) => this.slots.get(harness)?.usage ?? [])
    const next = JSON.stringify(harnesses)
    if (next === this.sent) return
    this.sent = next
    this.send(harnesses)
  }
}
