import { expect, test } from 'bun:test'
import { claudeUsage as claudeWire } from './providers/claude.ts'
import { codexLimits } from './providers/codex.ts'
import type { Frame } from './providers/process.ts'
import { openRouterUsage, openRouterWallet, type Wallet } from './openrouter.ts'
import { Usage, claudeUsage, codexUsage, pace, type Clock, type HarnessUsage, type Tracked } from './usage.ts'

// `account/rateLimits/read` of codex-cli 0.179.0 on a plan with one window.
const codexAnswer = {
  ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: 'codex',
    limitName: null,
    primary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: 1798321950 },
    secondary: null,
    credits: { hasCredits: true, unlimited: false, balance: '15640.7345695000' },
    planType: 'prolite',
    rateLimitReachedType: null,
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: 'codex',
      limitName: null,
      primary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: 1798321950 },
      secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '15640.7345695000' },
      planType: 'prolite',
    },
  },
}
// `get_usage` of Claude Code 2.1.353 on a plan billed by use: every window is
// null and only the month's spend is counted.
const claudeAnswer = {
  session: { total_cost_usd: 0 },
  subscription_type: 'enterprise',
  rate_limits_available: true,
  rate_limits: {
    five_hour: null,
    seven_day: null,
    seven_day_opus: null,
    seven_day_sonnet: null,
    seven_day_omelette: null,
    extra_usage: {
      is_enabled: true,
      monthly_limit: 750000,
      used_credits: 69459,
      utilization: 9.2612,
      currency: 'USD',
      decimal_places: 2,
    },
    limits: [],
  },
  behaviors: null,
}

test('Codex limits name each window by its length, the plan and the credit balance', () => {
  expect(codexUsage(codexAnswer)).toEqual({
    plan: 'Prolite',
    windows: [{ label: 'Week', used: 1, resets: 1798321950_000 }],
    credits: '15,641 credits',
  })
  const window = (usedPercent: number, windowDurationMins: number | null) => ({
    usedPercent,
    windowDurationMins,
    resetsAt: null,
  })
  const main = { limitId: 'codex', primary: window(48, 300), secondary: window(120, 10080), planType: 'unknown' }
  const spark = { limitId: 'spark', limitName: 'Spark', primary: window(7, 1440), secondary: window(3, 43200) }
  expect(
    codexUsage({
      rateLimits: { ...main, credits: { hasCredits: false, unlimited: true, balance: null } },
      rateLimitsByLimitId: { codex: main, spark },
    })
  ).toEqual({
    plan: '',
    windows: [
      { label: '5h', used: 48, resets: 0 },
      // Never more than all of it.
      { label: 'Week', used: 100, resets: 0 },
      // A limit beside the main one goes by its own name.
      { label: 'Spark', used: 7, resets: 0 },
      { label: 'Spark 30 days', used: 3, resets: 0 },
    ],
    credits: 'Unlimited credits',
  })
  // Signed in with an API key, or an answer in another shape: nothing to show.
  for (const answer of [undefined, {}, { rateLimits: null }, { rateLimits: { primary: null, credits: null } }])
    expect(codexUsage(answer)).toBeUndefined()
})

test('Claude limits list the windows of /usage, and the spend of a plan billed by use', () => {
  expect(claudeUsage(claudeAnswer)).toEqual({
    plan: 'Enterprise',
    windows: [{ label: 'Extra usage', used: 9.2612, resets: 0 }],
    credits: '$694.59 of $7,500.00 extra usage',
  })
  const resets = '2026-12-21T04:59:59.943648+00:00'
  const subscription = {
    subscription_type: 'max',
    rate_limits: {
      five_hour: { utilization: 48, resets_at: resets },
      seven_day: { utilization: 30.5, resets_at: null },
      seven_day_opus: { utilization: 74, resets_at: 'not a date' },
      seven_day_sonnet: null,
      // Not a window of the plan the CLI itself shows.
      seven_day_omelette: { utilization: 12, resets_at: resets },
      extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null },
    },
  }
  expect(claudeUsage(subscription)).toEqual({
    plan: 'Max',
    windows: [
      { label: '5h', used: 48, resets: Date.parse(resets) },
      { label: 'Week', used: 30.5, resets: 0 },
      { label: 'Opus', used: 74, resets: 0 },
    ],
    credits: '',
  })
  for (const answer of [undefined, {}, { rate_limits: null }, { rate_limits: { five_hour: null } }])
    expect(claudeUsage(answer)).toBeUndefined()
})

test('each CLI is asked for its limits in its own protocol, without starting a turn', async () => {
  const frames: Frame[] = []
  const send = (frame: Frame) => void frames.push(frame)
  let found: unknown
  const codex = codexLimits((answer) => (found = answer))
  codex.start!(send)
  expect(await codex.receive({ id: 1, result: {} }, send)).toBeUndefined()
  expect(frames.map((frame) => frame.method)).toEqual(['initialize', 'initialized', 'account/rateLimits/read'])
  expect(await codex.receive({ id: 2, result: codexAnswer }, send)).toEqual([])
  expect(found).toBe(codexAnswer)
  // Signed out: the failure is the caller's to swallow.
  await expect(codexLimits(() => {}).receive({ id: 2, error: { message: 'Not logged in' } }, send)).rejects.toThrow(
    'Not logged in'
  )

  frames.length = 0
  const claude = claudeWire((answer) => (found = answer))
  claude.start!(send)
  const reply = (request_id: string, response: unknown) => ({
    type: 'control_response',
    response: { subtype: 'success', request_id, response },
  })
  expect(await claude.receive({ type: 'system', subtype: 'hook_started' }, send)).toBeUndefined()
  expect(await claude.receive(reply('init', { models: [] }), send)).toBeUndefined()
  // The reading of the logs that /usage also does is left out.
  expect(frames.map((frame) => frame.request)).toEqual([
    { subtype: 'initialize' },
    { subtype: 'get_usage', skip_behaviors: true },
  ])
  expect(await claude.receive(reply('usage', claudeAnswer), send)).toEqual([])
  expect(found).toBe(claudeAnswer)
})

// Lets a reading that was just asked for be answered: its fake is a settled
// promise a few continuations away, with no timer involved.
async function settle() {
  for (let turn = 0; turn < 12; turn++) await Promise.resolve()
}
/** A clock that only moves when told to, and runs what came due on the way. */
function manual() {
  let now = 1_000_000
  const due: Array<{ at: number; run: () => void }> = []
  const clock: Clock = {
    now: () => now,
    later(run, ms) {
      const entry = { at: now + ms, run }
      due.push(entry)
      return () => void due.splice(due.indexOf(entry) >>> 0, 1)
    },
  }
  async function advance(ms: number) {
    const end = now + ms
    for (;;) {
      const next = due.filter((entry) => entry.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      due.splice(due.indexOf(next), 1)
      now = next.at
      next.run()
      // A reading is answered before the clock moves on.
      await settle()
    }
    now = end
  }
  return { clock, advance, timers: () => due.length }
}
function tracker(read: (harness: Tracked) => Promise<Frame | undefined>) {
  const time = manual()
  const asked: Tracked[] = []
  const sent: HarnessUsage[][] = []
  const usage = new Usage(
    (harnesses) => sent.push(harnesses),
    (harness) => {
      asked.push(harness)
      return read(harness)
    },
    time.clock
  )
  return { ...time, usage, asked, sent }
}
const answers = async (harness: Tracked) => (harness === 'codex' ? codexAnswer : claudeAnswer)

test('limits are read on start, after a turn and on a slow timer, never twice a minute per harness', async () => {
  const { usage, asked, sent, advance, timers } = tracker(answers)
  usage.start()
  await settle()
  expect(asked).toEqual(['codex', 'claude'])
  expect(sent.at(-1)).toEqual([
    { harness: 'codex', ...codexUsage(codexAnswer)! },
    { harness: 'claude', ...claudeUsage(claudeAnswer)! },
  ])
  // Three turns end within the minute: one more reading, once the minute is up.
  await advance(10_000)
  for (let turn = 0; turn < 3; turn++) usage.refresh('codex')
  // The built-in agent and Antigravity have no subscription to read.
  usage.refresh('omp')
  usage.refresh('agy')
  await settle()
  expect(asked).toHaveLength(2)
  await advance(pace.gap - 10_001)
  expect(asked).toHaveLength(2)
  await advance(1)
  expect(asked).toEqual(['codex', 'claude', 'codex'])
  // Left alone, both are read again on the timer.
  await advance(pace.every)
  expect(asked.slice(3).sort()).toEqual(['claude', 'codex'])
  // The same numbers are not sent twice.
  expect(sent).toHaveLength(2)
  usage.stop()
  expect(timers()).toBe(0)
  usage.refresh('codex')
  await advance(pace.every * 3)
  expect(asked).toHaveLength(5)
})

test('a failed reading keeps the last numbers until they are stale, then clears them', async () => {
  let online = true
  const { usage, asked, sent, advance } = tracker(async (harness) => {
    if (!online) throw Error('offline')
    return harness === 'codex' ? codexAnswer : undefined
  })
  usage.start()
  await settle()
  // Claude Code answered nothing: only Codex is shown.
  expect(sent).toEqual([[{ harness: 'codex', ...codexUsage(codexAnswer)! }]])
  // With nothing to show it is asked once more a minute later, then left to the slow timer.
  await advance(pace.gap)
  expect(asked).toEqual(['codex', 'claude', 'claude'])
  await advance(pace.every - pace.gap - 1)
  expect(asked).toHaveLength(3)
  online = false
  await advance(pace.stale)
  expect(sent).toHaveLength(1)
  await advance(pace.every)
  expect(sent.at(-1)).toEqual([])
  // Back online, the next reading shows them again.
  online = true
  await advance(pace.every)
  expect(sent.at(-1)).toHaveLength(1)
  usage.stop()
})

test('a reading begun before the account changed is not shown for the new one', async () => {
  const held = Promise.withResolvers<Frame>()
  const plus = { ...codexAnswer, rateLimits: { ...codexAnswer.rateLimits, planType: 'plus' } }
  let readings = 0
  const { usage, sent, advance } = tracker(async (harness) => {
    if (harness !== 'codex') return undefined
    return readings++ ? plus : held.promise
  })
  usage.start()
  usage.forget('codex')
  held.resolve(codexAnswer)
  await settle()
  expect(sent).toEqual([])
  await advance(pace.gap)
  expect(sent.at(-1)).toMatchObject([{ harness: 'codex', plan: 'Plus' }])
  usage.stop()
})

test('what Codex reports during a turn is merged into its last answer, and another account starts empty', async () => {
  const { usage, asked, sent } = tracker(answers)
  usage.start()
  await settle()
  // Sparse: only the used share of the main limit moved.
  usage.note('codex', {
    limitId: 'codex',
    primary: { usedPercent: 37, windowDurationMins: 10080, resetsAt: 1798321950 },
  })
  expect(sent.at(-1)![0]).toEqual({
    harness: 'codex',
    plan: 'Prolite',
    windows: [{ label: 'Week', used: 37, resets: 1798321950_000 }],
    credits: '15,641 credits',
  })
  // Nothing of the kind comes from the other harnesses, or in another shape.
  const before = sent.length
  usage.note('claude', { limitId: 'codex', primary: { usedPercent: 99 } })
  usage.note('codex', 'soon')
  expect(sent).toHaveLength(before)
  // Signed in as someone else: the old numbers go at once, the new ones after the minute.
  usage.forget('codex')
  expect(sent.at(-1)!.map((entry) => entry.harness)).toEqual(['claude'])
  expect(asked).toHaveLength(2)
  usage.stop()
})

// `GET /api/v1/credits` and `GET /api/v1/key` as OpenRouter documents them.
const routerCredits = { data: { total_credits: 100.5, total_usage: 25.75 } }
const routerKey = {
  data: {
    label: 'sk-or-v1-au7...890',
    limit: 100,
    limit_remaining: 74.5,
    limit_reset: 'monthly',
    usage: 25.5,
    usage_monthly: 25.5,
    is_free_tier: false,
    budgets: [
      { scope: 'key_limit', limit_usd: 100, spend_usd: 25.5, resets_at: '2027-01-01T00:00:00.000Z' },
    ],
    effective_budget: { scope: 'key_limit', limit_usd: 100, spend_usd: 25.5, remaining_usd: 74.5 },
  },
}

test('OpenRouter account credits stay distinct from grants, key limits and workspace budgets', () => {
  expect(openRouterUsage({ credits: routerCredits, key: routerKey })).toEqual({
    plan: '',
    balance: 74.75,
    windows: [
      { label: 'Credits', used: (25.75 / 100.5) * 100, resets: 0, note: '$25.75 of $100.50', left: 74.75 },
      { label: 'Key limit', used: 25.5, resets: Date.parse('2027-01-01T00:00:00.000Z'), note: '$74.50 left' },
    ],
    credits: '$25.50 spent this month with this key',
  })
  // A key with no limit of its own spends from the account; grants are shown apart.
  const open = { data: { ...routerKey.data, limit: null, limit_remaining: null, budgets: [], effective_budget: null } }
  const granted = { data: { total_credits: 20, total_usage: 19.25, grant_credits: 250, grant_usage: 100 } }
  expect(openRouterUsage({ credits: granted, key: open })).toMatchObject({
    balance: 0.75,
    windows: [{ label: 'Credits', used: 96.25, left: 0.75 }],
    credits: '$150.00 of grants left · $25.50 spent this month with this key',
  })
  // Low workspace funds do not mean the account is about to refill.
  const budget = { scope: 'workspace', limit_usd: 50, spend_usd: 48, resets_at: null }
  const capped = { data: { ...open.data, budgets: [budget], effective_budget: budget } }
  expect(openRouterUsage({ credits: routerCredits, key: capped })).toMatchObject({
    balance: 74.75,
    windows: [{ label: 'Credits' }, { label: 'Workspace', used: 96, resets: 0, note: '$2.00 left' }],
  })
  expect(openRouterUsage({ credits: { data: { total_credits: 5, total_usage: 5.42 } } })).toMatchObject({
    balance: -0.42,
    windows: [{ used: 100 }],
  })
  // A member key that may not read the account's credits has no balance to show.
  expect(openRouterUsage({ key: open })).toEqual({
    plan: '',
    windows: [],
    credits: '$25.50 spent this month with this key',
  })
  const member = openRouterUsage({ key: { data: { limit: 50, limit_remaining: 2 } } })
  expect(member?.windows).toMatchObject([{ label: 'Key limit', note: '$2.00 left' }])
  expect(member?.balance).toBeUndefined()
  // Nothing was ever bought: no bar, and nothing left.
  const free = { data: { ...open.data, is_free_tier: true, usage_monthly: 0 } }
  expect(openRouterUsage({ credits: { data: { total_credits: 0, total_usage: 0 } }, key: free })).toMatchObject({
    plan: 'Free tier',
    balance: 0,
    windows: [],
  })
  for (const answer of [undefined, {}, { credits: { error: { code: 401 } } }, { credits: { data: {} }, key: 'no' }])
    expect(openRouterUsage(answer)).toBeUndefined()
})

/** OpenRouter as a fetch that answers from `pages` (a status or a body per
 * path) and records what it was asked. */
function router(pages: Record<string, unknown>) {
  const calls: Array<{ url: string; authorization: string | null; redirect?: string }> = []
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, authorization: new Headers(init?.headers).get('authorization'), redirect: init?.redirect })
    const page = pages[new URL(url).pathname.split('/').pop()!]
    if (page instanceof Error) throw page
    return typeof page === 'number' ? new Response('{}', { status: page }) : Response.json(page)
  }) as typeof fetch
  return { calls, fetcher }
}

test('the saved key reads both answers from openrouter.ai only, and nothing is asked without one', async () => {
  let secret: string | undefined
  const { calls, fetcher } = router({ credits: routerCredits, key: routerKey })
  const wallet = openRouterWallet(() => secret, fetcher)
  expect(wallet.configured()).toBe(false)
  expect(await wallet.read()).toBeUndefined()
  expect(calls).toEqual([])
  secret = ' sk-or-test '
  expect(wallet.configured()).toBe(true)
  expect(await wallet.read()).toEqual({ credits: routerCredits, key: routerKey })
  expect(calls).toEqual([
    { url: 'https://openrouter.ai/api/v1/credits', authorization: 'Bearer sk-or-test', redirect: 'error' },
    { url: 'https://openrouter.ai/api/v1/key', authorization: 'Bearer sk-or-test', redirect: 'error' },
  ])
  // An organization's member key is refused the credits: the key's own answer still counts.
  const member = openRouterWallet(() => 'k', router({ credits: 403, key: routerKey }).fetcher)
  expect(await member.read()).toEqual({ credits: undefined, key: routerKey })
  // A revoked key reads nothing; an outage fails the reading and never names the key.
  expect(await openRouterWallet(() => 'k', router({ credits: 401, key: 401 }).fetcher).read()).toBeUndefined()
  const down = openRouterWallet(() => 'sk-or-secret', router({ credits: 502, key: routerKey }).fetcher)
  const failure = await down.read().catch((err: Error) => err)
  expect(failure).toBeInstanceOf(Error)
  expect(String(failure)).not.toContain('sk-or-secret')
})

test('the OpenRouter balance is read like a harness: with a key, after its turns, kept through an outage', async () => {
  const time = manual()
  const sent: HarnessUsage[][] = []
  let secret = ''
  let spent = 25.75
  let online = true
  let reads = 0
  const wallet: Wallet = {
    configured: () => !!secret,
    async read() {
      reads++
      if (!online) throw Error('offline')
      return { credits: { data: { total_credits: 100, total_usage: spent } } }
    },
  }
  const usage = new Usage((harnesses) => sent.push(harnesses), async () => undefined, time.clock, wallet)
  usage.start()
  await settle()
  // No key: nothing is asked and nothing is shown, however long it runs.
  await time.advance(pace.every * 2)
  expect(reads).toBe(0)
  expect(sent).toEqual([])
  // The key is saved: read at once, not on the next round.
  secret = 'k'
  usage.forget('openrouter')
  await settle()
  expect(sent.at(-1)).toMatchObject([{ harness: 'openrouter', balance: 74.25 }])
  // Only a turn of the built-in agent on an OpenRouter model spends from it.
  await time.advance(pace.gap)
  spent = 30
  usage.refresh('omp', 'anthropic/claude-haiku')
  usage.refresh('claude', 'openrouter/x')
  await settle()
  expect(reads).toBe(1)
  usage.refresh('omp', 'openrouter/qwen')
  await settle()
  expect(sent.at(-1)).toMatchObject([{ harness: 'openrouter', balance: 70 }])
  // An outage keeps the last balance until it is stale, then it goes.
  online = false
  const shown = sent.length
  await time.advance(pace.stale - pace.every)
  expect(sent).toHaveLength(shown)
  await time.advance(pace.every * 2)
  expect(sent.at(-1)).toEqual([])
  online = true
  await time.advance(pace.every)
  expect(sent.at(-1)).toHaveLength(1)
  // The key is removed: the balance goes at once and is not asked for again.
  secret = ''
  usage.forget('openrouter')
  expect(sent.at(-1)).toEqual([])
  const before = reads
  await time.advance(pace.every * 2)
  expect(reads).toBe(before)
  usage.stop()
})
