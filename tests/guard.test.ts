// The usage guard's fail-safes: the rules alone, then the hooks through the engine.
import type { On, SessionRateLimit } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

import {
  EMPTY, FAST_POLL_MS, FRESH_MS, SLOW_POLL_MS, decide, flagPathFrom, isFlagEndedBy, isLimitFlag, limitsFrom, manualStop, mayClearFlag,
  mergeReadings, parseReading, pickReading, pollEvery, readingPathFrom, readingText, resume, statusLine, topWindow,
} from '../hooks/logic'

const T0 = Date.parse('2026-11-28T03:00:00Z')
const HOUR = 3_600_000
const win = (kind: string, percentUsed: number, resetsInMs = 3 * HOUR): SessionRateLimit =>
  ({ kind, percentUsed, resetsAt: new Date(T0 + resetsInMs).toISOString() })
const read = (limits: SessionRateLimit[], now = T0) => topWindow(limits, now)

describe('the rules', () => {
  test('1. under 80%: nothing happens, usage is read every 30 min', () => {
    const { next, actions } = decide(EMPTY, read([win('five_hour', 54), win('seven_day', 31)]), T0)
    expect(actions).toEqual({})
    expect(next.isStopped).toBe(false)
    expect(pollEvery(next)).toBe(SLOW_POLL_MS)
  })

  test('2. from 80%: usage is read every 3 min, still no warning', () => {
    const { next, actions } = decide(EMPTY, read([win('five_hour', 85)]), T0)
    expect(actions).toEqual({})
    expect(pollEvery(next)).toBe(FAST_POLL_MS)
  })

  test('3. 96% warns once per whole point, and the warning carries a note for Claude', () => {
    const a = decide(EMPTY, read([win('five_hour', 96.2)]), T0)
    expect(a.actions).toEqual({ warn: true })
    const b = decide(a.next, read([win('five_hour', 96.8)]), T0 + 1)
    expect(b.actions).toEqual({})
    const c = decide(b.next, read([win('five_hour', 97.1)]), T0 + 2)
    expect(c.actions).toEqual({ warn: true })
  })

  test('4. 98% of the 5-hour limit stops', () => {
    const { next, actions } = decide(EMPTY, read([win('five_hour', 98), win('seven_day', 40)]), T0)
    expect(actions).toEqual({ stop: true })
    expect(next.isStopped).toBe(true)
    expect(next.stoppedBy?.kind).toBe('five_hour')
  })

  test('5. 98% of the weekly limit stops too', () => {
    const { next, actions } = decide(EMPTY, read([win('five_hour', 12), win('seven_day', 98.3, 50 * HOUR)]), T0)
    expect(actions).toEqual({ stop: true })
    expect(next.stoppedBy?.kind).toBe('seven_day')
  })

  test('6. no plan readings (an API key, or before the first reply) never stop; a spend limit is not a plan window', () => {
    expect(decide(EMPTY, read([]), T0).actions).toEqual({})
    expect(decide(EMPTY, read([win('spend_limit', 120)]), T0).next.isStopped).toBe(false)
  })

  test('7. the stop lifts by itself once its window resets, even with the stale 98% reading still held', () => {
    const stopped = decide(EMPTY, read([win('five_hour', 98.5, HOUR)]), T0).next
    const before = decide(stopped, read([win('five_hour', 98.5, HOUR)], T0 + HOUR - 1), T0 + HOUR - 1)
    expect(before.next.isStopped).toBe(true)
    const after = decide(stopped, read([win('five_hour', 98.5, HOUR)], T0 + HOUR), T0 + HOUR)
    expect(after.actions).toEqual({ lift: true })
    expect(after.next.isStopped).toBe(false)
  })

  test('8. resume goes on until the window resets, then the guard counts again', () => {
    const stopped = decide(EMPTY, read([win('five_hour', 99, HOUR)]), T0).next
    const resumed = resume(stopped, T0)
    expect(resumed.isStopped).toBe(false)
    expect(decide(resumed, read([win('five_hour', 99.6, HOUR)]), T0 + 60_000).next.isStopped).toBe(false)
    const later = decide(resumed, read([win('five_hour', 98.4, 6 * HOUR)], T0 + 2 * HOUR), T0 + 2 * HOUR)
    expect(later.next.isStopped).toBe(true)
  })

  test('9. a stop by hand (the drill) holds at low usage until resume', () => {
    const drill = manualStop(decide(EMPTY, read([win('five_hour', 20)]), T0).next)
    expect(decide(drill, read([win('five_hour', 20)]), T0 + 1).next.isStopped).toBe(true)
    expect(resume(drill, T0 + 2).isStopped).toBe(false)
  })

  test('9b. a stop by hand reads "STOPPED by hand" in the status line, not "at 0% manual"', () => {
    expect(statusLine(manualStop(EMPTY), T0)).toBe('usage guard: STOPPED by hand · /usage-guard resume')
  })
})

// ---- the hooks, through the engine: a fake usage reading, files in memory, a clock that moves on command ----
const HOME = '/Users/q'
const FLAG = `${HOME}/guard/.usage_stop`
const WITH_FLAG = { options: { stopFlagFile: '~/guard/.usage_stop' } }

function world(on: On, limits: { now: SessionRateLimit[]; isBroken?: boolean; isHung?: boolean; isFsHung?: boolean; isMvBroken?: boolean },
  env: Record<string, string> = {}) {
  const clock = mock.clock(on, { now: T0 })
  mock.env(on, { HOME, ...env })
  const files = new Map<string, string>()
  const dirs = new Set<string>()
  const runs: string[][] = []
  const toasts: string[] = []
  let usageReads = 0
  // stand-ins for calls on $ answer { value }; the events (tool.call, prompt.submit) answer their own result
  on('session.usage', () => {
    if (limits.isBroken) throw new Error('usage unreadable')
    if (limits.isHung) return new Promise(() => undefined) as never      // a read that never answers
    usageReads += 1
    return { value: { startedAt: T0, context: { window: 1_000_000 }, rateLimits: limits.now } } as never
  })
  const hang = () => new Promise(() => undefined) as never
  on('fs.exists', (_$, e) => (limits.isFsHung ? hang() : ({ value: files.has(e.path) || dirs.has(e.path) }) as never))
  on('fs.stat', (_$, e) => {
    if (limits.isFsHung) return hang()
    if (dirs.has(e.path)) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } } as never
    if (!files.has(e.path)) throw new Error(`ENOENT: ${e.path}`)
    return { value: { kind: 'file', size: files.get(e.path)?.length ?? 0, mtimeMs: 0, isLink: false } } as never
  })
  on('fs.write', (_$, e) => {
    if (limits.isFsHung) return hang()
    files.set(e.path, e.text)
    return { value: undefined } as never
  })
  on('fs.read', (_$, e) => {
    const text = files.get(e.path)
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: text } as never
  })
  on('process.run', (_$, e) => {
    const argv = [...(e as unknown as { argv: string[] }).argv]
    runs.push(argv)
    if (argv[0] === 'rm') files.delete(argv[argv.length - 1] ?? '')
    if (argv[0] === 'mv' && limits.isMvBroken) return { value: { exitCode: 1, stdout: '', stderr: 'mv: failed' } } as never
    if (argv[0] === 'mv') {
      const [src, dst] = argv.slice(-2) as [string, string]
      files.set(dst, files.get(src) ?? '')
      files.delete(src)
    }
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined } as never
  })
  on('ui.status', () => ({ value: undefined }) as never)
  on('turn.abort', () => ({ value: undefined }) as never)
  on('command.register', (_$, e) => ({ value: { command: e.name } }) as never)
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  on('tool.call', () => ({ result: { stdout: 'ok', stderr: '', interrupted: false } }) as never)
  return { clock, files, dirs, runs, toasts, usageReads: () => usageReads }
}

const ls = { tool: 'Bash', command: 'ls', description: 'List files' } as never

describe('the hooks', () => {
  test('10. at 98% every tool call is denied and the stop flag file is written (no jobs are stopped)', WITH_FLAG, async ($, on) => {
    const w = world(on, { now: [win('five_hour', 98.2)] })
    const r = await $.tool.call(ls)
    expect(r.deny).toContain('STOPPED')
    expect(w.files.get(FLAG)).toContain('set by usage-guard')
    expect(w.runs).toEqual([])                                // nothing is run: background jobs are left alone
  })

  test('11. under the line tools run; at 96% the warning rides once on the next tool result', async ($, on) => {
    const limits = { now: [win('five_hour', 50)] }
    world(on, limits)
    const a = await $.tool.call(ls)
    expect(a.deny).toBeUndefined()
    expect(a.context ?? []).toEqual([])
    limits.now = [win('five_hour', 96.4)]
    const b = await $.tool.call(ls)
    expect((b.context ?? []).join(' ')).toContain('96.4% of the 5-hour limit')
    const c = await $.tool.call(ls)
    expect(c.context ?? []).toEqual([])
  })

  test('12. a stopped session drops new prompts but lets /usage-guard through; resume lifts it and removes the flag', WITH_FLAG, async ($, on) => {
    const w = world(on, { now: [win('five_hour', 99)] })
    on('prompt.submit', (_$, e) => ({ text: e.text, context: e.context }))
    expect((await $.tool.call(ls)).deny).toBeDefined()
    const dropped = await $.prompt.submit({ text: 'keep going' } as never)
    expect(dropped.drop).toContain('/usage-guard resume')
    const passed = await $.prompt.submit({ text: '/usage-guard status' } as never)
    expect(passed.drop).toBeUndefined()
    const out = await $.command.run({ command: 'usage-guard', args: 'resume' } as never)
    expect(out.text).toContain('Resumed')
    expect(w.files.has(FLAG)).toBe(false)
    expect((await $.tool.call(ls)).deny).toBeUndefined()
  })

  test('13. fail-safe: if reading usage breaks, an armed guard lets work go on, a stopped one stays stopped', async ($, on) => {
    const limits: { now: SessionRateLimit[]; isBroken?: boolean } = { now: [win('five_hour', 40)] }
    world(on, limits)
    limits.isBroken = true
    expect((await $.tool.call(ls)).deny).toBeUndefined()
    limits.isBroken = false
    limits.now = [win('five_hour', 98.9)]
    expect((await $.tool.call(ls)).deny).toBeDefined()
    limits.isBroken = true
    expect((await $.tool.call(ls)).deny).toBeDefined()
  })

  test('14. while idle, usage is re-read every 30 min under 80%, every 3 min above', async ($, on) => {
    const limits = { now: [win('five_hour', 50)] }
    const w = world(on, limits)
    await $.tool.call(ls)                                     // starts the timer, reads once
    const n0 = w.usageReads()
    await w.clock.advance(FAST_POLL_MS * 3)
    expect(w.usageReads()).toBe(n0)                           // 9 min at 50%: no new read
    await w.clock.advance(SLOW_POLL_MS)
    expect(w.usageReads()).toBeGreaterThan(n0)                // past 30 min: read
    limits.now = [win('five_hour', 85)]
    await w.clock.advance(SLOW_POLL_MS)                       // reads 85%
    const n1 = w.usageReads()
    await w.clock.advance(FAST_POLL_MS)
    expect(w.usageReads()).toBeGreaterThan(n1)                // at 85%: every 3 min
  })

  test('15. with no stop flag file set (the default), nothing is written', async ($, on) => {
    const w = world(on, { now: [win('five_hour', 99)] })
    expect((await $.tool.call(ls)).deny).toBeDefined()
    expect(w.files.size).toBe(0)
  })

  test('16. the settings move the lines: stopAt 90 stops at 90.5%, warnAt 85 warns at 86%', { options: { warnAt: 85, stopAt: 90 } }, async ($, on) => {
    const limits = { now: [win('five_hour', 86)] }
    world(on, limits)
    const a = await $.tool.call(ls)
    expect(a.deny).toBeUndefined()
    expect((a.context ?? []).join(' ')).toContain('At 90% the guard stops')
    limits.now = [win('five_hour', 90.5)]
    expect((await $.tool.call(ls)).deny).toContain('STOPPED')
  })
})

describe('never holding Claude up', () => {
  test('19. a session starts even if reading usage never answers', async ($, on) => {
    world(on, { now: [win('five_hour', 50)], isHung: true })
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    const started = await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true } as never)
    expect(started).toBeDefined()
  })

  test('20. a tool call goes on within 2 s if reading usage never answers, using the last state', async ($, on) => {
    const limits: { now: SessionRateLimit[]; isHung?: boolean } = { now: [win('five_hour', 50)] }
    const w = world(on, limits)
    expect((await $.tool.call(ls)).deny).toBeUndefined()       // a normal read first
    limits.isHung = true
    const pending = $.tool.call(ls)
    await w.clock.advance(2_000)
    expect((await pending).deny).toBeUndefined()
  })

  test('21. a stopped guard stays stopped when reading usage hangs (the last state is a stop)', async ($, on) => {
    const limits: { now: SessionRateLimit[]; isHung?: boolean } = { now: [win('five_hour', 99)] }
    const w = world(on, limits)
    expect((await $.tool.call(ls)).deny).toBeDefined()
    limits.isHung = true
    const pending = $.tool.call(ls)
    await w.clock.advance(2_000)
    expect((await pending).deny).toBeDefined()
  })
})

describe('the settings', () => {
  test('17. limits are kept sane: 1..100, the warning never above the stop, junk means the default', () => {
    expect(limitsFrom({})).toEqual({ warn: 96, stop: 98 })
    expect(limitsFrom({ warnAt: 99, stopAt: 95 })).toEqual({ warn: 95, stop: 95 })
    expect(limitsFrom({ stopAt: 250 })).toEqual({ warn: 96, stop: 100 })
    expect(limitsFrom({ stopAt: 'x' as never })).toEqual({ warn: 96, stop: 98 })
  })

  test('18. the flag path: empty is none, ~ is the home folder', () => {
    expect(flagPathFrom({ stopFlagFile: '' }, HOME)).toBeUndefined()
    expect(flagPathFrom({ stopFlagFile: '~/x/.stop' }, HOME)).toBe(`${HOME}/x/.stop`)
    expect(flagPathFrom({ stopFlagFile: '/tmp/.stop' }, HOME)).toBe('/tmp/.stop')
  })
})

// ---- the shared reading (1.1.0): a stopped session never gets a reply, so it reads the best figures another session got ----
const MIN = 60_000
const SHARED = `${HOME}/.claude/usage-guard-reading.json`
const flagAt = (at: number) => `${new Date(at).toISOString()}\nset by usage-guard: 98.5% of the 5-hour limit, resets 2026-11-28T06:00:00.000Z\n`
const LIMIT_FLAG = flagAt(T0)
const HAND_FLAG = `${new Date(T0).toISOString()}\nset by usage-guard: manual stop\n`
type Limits = { now: SessionRateLimit[] }
/** a reply in THIS session: session.usage() holds its figures, and the engine pushes them (a whole-point move) */
const reply = ($: { session: { measure: (i: never) => Promise<unknown> } }, limits: Limits, now: SessionRateLimit[]) => {
  limits.now = now
  return $.session.measure({ context: { window: 1_000_000 }, rateLimits: now, changed: ['rateLimits'] } as never)
}
/** another session's reply: it shares its figures */
const otherSession = (files: Map<string, string>, limits: SessionRateLimit[], at: number) =>
  files.set(SHARED, readingText(limits, at) ?? '')
const sharedTop = (files: Map<string, string>, now: number) => topWindow(parseReading(files.get(SHARED), now)?.limits ?? [], now)

describe('the shared reading: rules', () => {
  test('22. where it lives: in Claude\'s config folder (one file per account); "off" turns it off', () => {
    expect(readingPathFrom({}, HOME)).toBe(SHARED)
    expect(readingPathFrom({ readingFile: '', stopFlagFile: '~/guard/.usage_stop' }, HOME)).toBe(SHARED)
    expect(readingPathFrom({}, HOME, '~/.claude-work/')).toBe(`${HOME}/.claude-work/usage-guard-reading.json`)
    expect(readingPathFrom({ readingFile: ' OFF ' }, HOME)).toBeUndefined()
    expect(readingPathFrom({ readingFile: '~/r.json' }, HOME, '/x')).toBe(`${HOME}/r.json`)
  })

  test('23. only this guard\'s own, dated, plan-window readings count (broken, foreign, v2, future, no plan window = ignored)', () => {
    const text = readingText([win('five_hour', 50), win('spend_limit', 120)], T0)
    expect(parseReading(text, T0)).toEqual({ limits: [win('five_hour', 50)], readAt: T0 })
    expect(readingText([win('spend_limit', 50)], T0)).toBeUndefined()        // an API-key session shares nothing
    for (const bad of ['{oops', 'null', '[]', '"x"', JSON.stringify({ v: 1, readAt: T0, windows: [win('five_hour', 1)] }),
      (text ?? '').replace('"v":1', '"v":2'), readingText([win('five_hour', 50)], T0 + 5 * MIN),
      JSON.stringify({ v: 1, mark: 'set by usage-guard', readAt: T0, windows: [{ kind: 'five_hour', percentUsed: '9' }] })]) {
      expect(parseReading(bad, T0)).toBeUndefined()
    }
    expect(parseReading(undefined, T0)).toBeUndefined()
  })

  test('24. merging, window by window: a later window wins; inside one window the higher figure wins, whatever the dates', () => {
    const own98 = { limits: [win('five_hour', 98.5, 3 * HOUR)], readAt: T0 }
    const reset50 = { limits: [win('five_hour', 50, 5 * HOUR)], readAt: T0 + HOUR }        // a new window: the limit reset
    expect(pickReading(own98, reset50)).toEqual({ ...reset50, isShared: true })
    const older50 = { limits: [win('five_hour', 50, 3 * HOUR)], readAt: T0 + 2 * HOUR }    // the same window, lower: stale
    expect(pickReading(own98, older50)).toEqual({ limits: own98.limits, readAt: T0 + 2 * HOUR, isShared: false })
    expect(pickReading({ limits: [win('five_hour', 50)] }, { limits: [win('five_hour', 99)], readAt: T0 }).limits).toEqual([win('five_hour', 99)])
    const weekly = { limits: [win('five_hour', 40), win('seven_day', 98.5, 50 * HOUR)], readAt: T0 }
    expect(topWindow(mergeReadings(weekly, { limits: [win('five_hour', 41)], readAt: T0 + MIN }).limits, T0)?.percent).toBe(98.5)
    const noReset = { kind: 'five_hour', percentUsed: 30 }
    expect(mergeReadings({ limits: [noReset], readAt: T0 }, { limits: [{ ...noReset, percentUsed: 10 }], readAt: T0 + 1 }).limits)
      .toEqual([{ ...noReset, percentUsed: 10, resetsAt: undefined }])                     // no reset time: the newer reading
    expect(pickReading({ limits: [] }, { limits: [win('five_hour', 99)], readAt: T0 }).isShared).toBe(false)   // a new session
    expect(pickReading(own98, undefined).isShared).toBe(false)
  })

  test('25. a flag goes only on a FRESH reading under the line that is no older than the flag; never a hand stop or a foreign file', () => {
    const low = { kind: 'five_hour', percent: 50 }
    expect(mayClearFlag(EMPTY, T0, low, T0 + FRESH_MS)).toBe(true)
    expect(mayClearFlag(EMPTY, T0, low, T0 + FRESH_MS + 1)).toBe(false)                // stale
    expect(mayClearFlag(EMPTY, undefined, low, T0)).toBe(false)                        // undated
    expect(mayClearFlag(EMPTY, T0, { ...low, percent: 98 }, T0)).toBe(false)           // at the line
    expect(mayClearFlag(EMPTY, T0, null, T0)).toBe(false)                              // no figures
    expect(mayClearFlag(manualStop(EMPTY), T0, low, T0)).toBe(false)
    expect(mayClearFlag({ ...EMPTY, isManual: true }, T0, low, T0)).toBe(false)     // a hand stop's mark alone holds it
    expect(isLimitFlag(LIMIT_FLAG)).toBe(true)
    expect(isLimitFlag(HAND_FLAG)).toBe(false)
    expect(isLimitFlag('my own notes')).toBe(false)
    expect(isFlagEndedBy(LIMIT_FLAG, T0)).toBe(true)
    expect(isFlagEndedBy(flagAt(T0 + MIN), T0)).toBe(false)                         // written after the reading
    expect(isFlagEndedBy(HAND_FLAG, T0 + HOUR)).toBe(false)
    expect(isFlagEndedBy('set by usage-guard: 98% of the 5-hour limit\n', T0)).toBe(false)   // undated
  })
})

describe('the shared reading: hooks', () => {
  test('26. a stopped session lifts when another session\'s reply shows the limit reset early (the bug); the flag goes; no flapping', WITH_FLAG, async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits)
    await reply($, limits, [win('five_hour', 98.5)])           // its last reply: 98.5% -> stopped
    expect((await $.tool.call(ls)).deny).toContain('STOPPED')
    expect(w.files.get(FLAG)).toContain('set by usage-guard')
    expect(sharedTop(w.files, T0)?.percent).toBe(98.5)         // it shared its figures
    expect([...w.files.keys()].some(k => k.endsWith('.tmp'))).toBe(false)                   // written beside, moved over
    await w.clock.advance(20 * MIN)
    otherSession(w.files, [win('five_hour', 50, 5 * HOUR)], T0 + 20 * MIN)                // a new window: it reset early
    expect((await $.tool.call(ls)).deny).toBeUndefined()
    expect(w.files.has(FLAG)).toBe(false)
    expect(w.toasts.join(' ')).toContain('reset')
    expect((await $.command.run({ command: 'usage-guard', args: 'status' } as never)).text).toContain('another session')
    expect((await $.tool.call(ls)).deny).toBeUndefined()      // its own 98.5% is the old window: no flapping
  })

  test('27. a lower figure for the SAME window is stale, whatever its date: it stays stopped', WITH_FLAG, async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits)
    await reply($, limits, [win('five_hour', 98.5)])
    await w.clock.advance(10 * MIN)
    otherSession(w.files, [win('five_hour', 50)], T0 + 10 * MIN)
    expect((await $.tool.call(ls)).deny).toContain('STOPPED')
    expect(w.files.get(FLAG)).toContain('set by usage-guard')
  })

  test('28. a stop by hand never lifts on shared figures, and its flag stays', WITH_FLAG, async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits)
    await reply($, limits, [win('five_hour', 20)])
    await $.command.run({ command: 'usage-guard', args: 'stop' } as never)
    await w.clock.advance(MIN)
    otherSession(w.files, [win('five_hour', 10, 5 * HOUR)], T0 + MIN)
    expect((await $.tool.call(ls)).deny).toContain('STOPPED')
    expect(w.files.get(FLAG)).toContain('manual stop')
  })

  test('29. another session\'s 99% stops a session whose own reading is an old 50%', async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits)
    await reply($, limits, [win('five_hour', 50)])
    expect((await $.tool.call(ls)).deny).toBeUndefined()
    await w.clock.advance(5 * MIN)
    otherSession(w.files, [win('five_hour', 99)], T0 + 5 * MIN)
    expect((await $.tool.call(ls)).deny).toContain('99% of the 5-hour limit')
  })

  test('30. a new session (no figures of its own yet) still gets its first reply when the shared reading says 99%', async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits)
    otherSession(w.files, [win('five_hour', 99)], T0)
    expect((await $.tool.call(ls)).deny).toBeUndefined()      // stale after an early reset? only a reply can tell
    await reply($, limits, [win('five_hour', 99)])             // the reply says 99% is real
    expect((await $.tool.call(ls)).deny).toBeDefined()
  })

  test('31. flag clean-up: a limit flag another session left goes on a fresh low reading; a hand-stop flag, a foreign file and a stale reading leave it', WITH_FLAG, async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits)
    w.files.set(FLAG, LIMIT_FLAG)                              // its writer is stuck or closed
    await reply($, limits, [win('five_hour', 50)])
    expect(w.files.has(FLAG)).toBe(false)
    for (const kept of [HAND_FLAG, 'my own notes\n']) {
      w.files.set(FLAG, kept)
      await reply($, limits, [win('five_hour', 51)])
      expect(w.files.get(FLAG)).toBe(kept)
    }
    w.files.set(FLAG, LIMIT_FLAG)
    await w.clock.advance(FRESH_MS + MIN)                     // its last reply is now 11 min old, and nothing newer is shared
    await $.tool.call(ls)
    expect(w.files.get(FLAG)).toBe(LIMIT_FLAG)
  })

  test('32. only real plan figures are shared: none from an API-key session; what is there is merged, not lost', async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits)
    await reply($, limits, [win('spend_limit', 50)])
    expect(w.files.has(SHARED)).toBe(false)
    otherSession(w.files, [win('five_hour', 60), win('seven_day', 30, 50 * HOUR)], T0)
    await reply($, limits, [win('five_hour', 40)])             // lower, same window: the 60 stays, and so does the weekly
    expect(parseReading(w.files.get(SHARED), T0)?.limits).toEqual([win('five_hour', 60), win('seven_day', 30, 50 * HOUR)])
  })

  test('32b. with readingFile "off" nothing is shared or read', { options: { readingFile: 'off' } }, async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits)
    await reply($, limits, [win('five_hour', 50)])
    expect(w.files.size).toBe(0)
  })

  test('33. a broken shared file never breaks a check (it is ignored, and the next reply replaces it)', async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits)
    await reply($, limits, [win('five_hour', 50)])
    w.files.set(SHARED, '{"v":1,"mark":"set by usage-guard","readAt":')
    expect((await $.tool.call(ls)).deny).toBeUndefined()
    await reply($, limits, [win('five_hour', 51)])
    expect(parseReading(w.files.get(SHARED), T0)?.limits).toEqual([win('five_hour', 51)])
    w.files.set(SHARED, readingText([win('five_hour', 99)], T0 + 10 * HOUR) ?? '')   // dated in the future: broken
    expect((await $.tool.call(ls)).deny).toBeUndefined()
    await reply($, limits, [win('five_hour', 52)])
    expect(parseReading(w.files.get(SHARED), T0)?.limits).toEqual([win('five_hour', 52)])
  })
})

describe('the shared reading: found in review', () => {
  test('34. figures a reply brought without a whole-point move still count (98.1% beats another session\'s older 97.6%), and the other session\'s flag stays', WITH_FLAG, async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits)
    await reply($, limits, [win('five_hour', 97.3)])
    await w.clock.advance(MIN)
    otherSession(w.files, [win('five_hour', 97.6)], T0 + MIN)
    await w.clock.advance(MIN)
    limits.now = [win('five_hour', 98.1)]                      // +0.8: no push from the engine
    w.files.set(FLAG, flagAt(T0 + 2 * MIN))                   // the other session stopped on its own 98.1
    expect((await $.tool.call(ls)).deny).toContain('STOPPED')
    expect(w.files.get(FLAG)).toContain('set by usage-guard')
    expect(sharedTop(w.files, T0 + 2 * MIN)?.percent).toBe(98.1)   // and it shares them
  })

  test('35. a weekly stop does not lift on another session\'s reading that carries only the 5-hour window', WITH_FLAG, async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits)
    await reply($, limits, [win('five_hour', 40), win('seven_day', 98.5, 50 * HOUR)])
    expect((await $.tool.call(ls)).deny).toContain('STOPPED')
    await w.clock.advance(MIN)
    otherSession(w.files, [win('five_hour', 41)], T0 + MIN)
    expect((await $.tool.call(ls)).deny).toContain('STOPPED')
    expect(w.files.get(FLAG)).toContain('set by usage-guard')
  })

  test('36. lifting at the reset leaves a hand-stop flag another session wrote since', WITH_FLAG, async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits)
    await reply($, limits, [win('five_hour', 98.5)])
    expect((await $.tool.call(ls)).deny).toContain('STOPPED')
    w.files.set(FLAG, HAND_FLAG)
    await w.clock.advance(MIN)
    otherSession(w.files, [win('five_hour', 20, 5 * HOUR)], T0 + MIN)
    expect((await $.tool.call(ls)).deny).toBeUndefined()
    expect(w.files.get(FLAG)).toBe(HAND_FLAG)
  })

  test('37. a limit flag written AFTER this session\'s last reading stays (sharing off: its writer\'s figures never came here)',
    { options: { stopFlagFile: '~/guard/.usage_stop', readingFile: 'off' } }, async ($, on) => {
      const limits: Limits = { now: [] }
      const w = world(on, limits)
      await reply($, limits, [win('five_hour', 97)])
      await w.clock.advance(5 * MIN)
      w.files.set(FLAG, flagAt(T0 + 5 * MIN))
      await w.clock.advance(3 * MIN)                          // the idle timer checks
      await $.tool.call(ls)
      expect(w.files.get(FLAG)).toBe(flagAt(T0 + 5 * MIN))
    })

  test('38. each account has its own file: a work account (CLAUDE_CONFIG_DIR) never reads this one\'s', async ($, on) => {
    const limits: Limits = { now: [] }
    const w = world(on, limits, { CLAUDE_CONFIG_DIR: `${HOME}/.claude-work` })
    await reply($, limits, [win('five_hour', 98.5)])
    otherSession(w.files, [win('five_hour', 20, 5 * HOUR)], T0)   // the personal account's file
    expect((await $.tool.call(ls)).deny).toContain('STOPPED')
    expect(sharedTop(w.files, T0)?.percent).toBe(20)                // untouched
    expect(w.files.has(`${HOME}/.claude-work/usage-guard-reading.json`)).toBe(true)
  })

  test('39. the file is never left half-done or littered: a failed move removes the temp file; a folder at the path is left alone', async ($, on) => {
    const limits: { now: SessionRateLimit[]; isMvBroken?: boolean } = { now: [], isMvBroken: true }
    const w = world(on, limits)
    await reply($, limits, [win('five_hour', 50)])
    expect([...w.files.keys()]).toEqual([])
    limits.isMvBroken = false
    w.dirs.add(SHARED)
    await reply($, limits, [win('five_hour', 51)])
    expect([...w.files.keys()]).toEqual([])
  })

  test('40. a reply\'s check never holds Claude up: it goes on within 2 s if the files hang', async ($, on) => {
    const limits: { now: SessionRateLimit[]; isFsHung?: boolean } = { now: [], isFsHung: true }
    const w = world(on, limits)
    const pending = reply($, limits, [win('five_hour', 50)])
    await w.clock.advance(2_000)
    expect(await pending).toEqual({ changed: ['rateLimits'] })
  })

  test('41. an idle session never shares: the timer re-reads but writes nothing (its figures may be old)', async ($, on) => {
    const w = world(on, { now: [win('five_hour', 85)] })
    await $.tool.call(ls)
    await w.clock.advance(SLOW_POLL_MS * 2)
    expect(w.files.size).toBe(0)
  })
})
