// The usage guard's fail-safes: the rules alone, then the hooks through the engine.
import type { On, SessionRateLimit } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

import { EMPTY, FAST_POLL_MS, SLOW_POLL_MS, decide, flagPathFrom, limitsFrom, manualStop, pollEvery, resume, statusLine, topWindow } from '../hooks/logic'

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

function world(on: On, limits: { now: SessionRateLimit[]; isBroken?: boolean; isHung?: boolean }) {
  const clock = mock.clock(on, { now: T0 })
  mock.env(on, { HOME })
  const files = new Map<string, string>()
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
  on('fs.exists', (_$, e) => ({ value: files.has(e.path) }) as never)
  on('fs.write', (_$, e) => {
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
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined } as never
  })
  on('ui.status', () => ({ value: undefined }) as never)
  on('turn.abort', () => ({ value: undefined }) as never)
  on('command.register', (_$, e) => ({ value: { command: e.name } }) as never)
  on('tool.call', () => ({ result: { stdout: 'ok', stderr: '', interrupted: false } }) as never)
  return { clock, files, runs, toasts, usageReads: () => usageReads }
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
