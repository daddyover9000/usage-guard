// The guard's rules, kept pure (no $) so the tests can check every case.
// Stop at `stop`% of the 5-hour OR weekly plan limit, warn from `warn`%, read usage every 30 min while low and every
// 3 min once it is close (from 80%, or from the warning line if that is lower).
import type { PluginOptions, SessionRateLimit } from 'claude-code'

import type { UsageGuard, UsageWindow } from '../types'

export type Limits = { warn: number; stop: number }
export const DEFAULTS: Limits = { warn: 96, stop: 98 }
export const FAST_FROM = 80
export const SLOW_POLL_MS = 30 * 60_000
export const FAST_POLL_MS = 3 * 60_000
export const OVERRIDE_FALLBACK_MS = 5 * 60 * 60_000
export const MARK = 'set by usage-guard'

export const EMPTY: UsageGuard = { isStopped: false }

const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)

/** the person's settings, made sane: 1..100, and the warning never above the stop */
export function limitsFrom(o: PluginOptions | undefined): Limits {
  const stop = Math.min(100, Math.max(1, num(o?.stopAt, DEFAULTS.stop)))
  const warn = Math.min(stop, Math.max(1, num(o?.warnAt, DEFAULTS.warn)))
  return { warn, stop }
}

const withHome = (raw: string, home: string | undefined): string | undefined =>
  raw === '~' || raw.startsWith('~/') ? (home === undefined ? undefined : home + raw.slice(1)) : raw

/** the stop flag file's path: '' = none, a leading ~ = the home folder */
export function flagPathFrom(o: PluginOptions | undefined, home: string | undefined): string | undefined {
  const raw = typeof o?.stopFlagFile === 'string' ? o.stopFlagFile.trim() : ''
  return raw === '' ? undefined : withHome(raw, home)
}

// ---- the shared reading: the best figures any session on this computer got, so a stopped session (which never gets a
// reply, so never new figures of its own) can see the limit reset ----
export const READING_NAME = 'usage-guard-reading.json'
export const FRESH_MS = 10 * 60_000          // a reading this new may clear a stop flag another session left behind
const CLOCK_SLACK_MS = 60_000                 // a reading dated further ahead than this is broken, not new
const SAME_WINDOW_MS = 5 * 60_000             // reset times this close are the same window

/** the shared reading file's path: 'off' = none; '' = in Claude's config folder (one file per account) */
export function readingPathFrom(o: PluginOptions | undefined, home: string | undefined, configDir?: string): string | undefined {
  const raw = typeof o?.readingFile === 'string' ? o.readingFile.trim() : ''
  if (raw.toLowerCase() === 'off') return undefined
  if (raw !== '') return withHome(raw, home)
  const dir = configDir !== undefined && configDir.trim() !== '' ? withHome(configDir.trim().replace(/\/+$/, ''), home) : withHome('~/.claude', home)
  return dir === undefined ? undefined : `${dir}/${READING_NAME}`
}

export const isPlanWindow = (kind: string): boolean => kind.startsWith('five_hour') || kind.startsWith('seven_day')

/** figures and when they came (ms); readAt absent = unknown */
export type Reading = { limits: readonly SessionRateLimit[]; readAt?: number }

const planOnly = (limits: readonly SessionRateLimit[]): SessionRateLimit[] =>
  limits.filter(w => isPlanWindow(w.kind)).map(w => ({ kind: w.kind, percentUsed: w.percentUsed, resetsAt: w.resetsAt }))

/** the plan figures as one string, to tell when they changed */
export const figuresKey = (limits: readonly SessionRateLimit[]): string =>
  JSON.stringify(planOnly(limits).map(w => [w.kind, w.percentUsed, w.resetsAt ?? null]).sort())

const resetMs = (w: SessionRateLimit): number => (w.resetsAt === undefined ? NaN : Date.parse(w.resetsAt))

/** one window from two readings: a later window wins (it started later); inside one window the higher figure wins, since
 *  usage only grows inside a window. Only when a reset time is missing does the newer reading decide. */
function pickWindow(a: SessionRateLimit, aAt: number | undefined, b: SessionRateLimit, bAt: number | undefined): SessionRateLimit {
  const ta = resetMs(a)
  const tb = resetMs(b)
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    if (Math.abs(ta - tb) <= SAME_WINDOW_MS) return b.percentUsed > a.percentUsed ? b : a
    return tb > ta ? b : a
  }
  return (bAt ?? -Infinity) > (aAt ?? -Infinity) ? b : a
}

/** two readings made one, window by window (a window only one of them has is kept) */
export function mergeReadings(a: Reading, b: Reading | undefined): Reading {
  if (b === undefined) return { limits: planOnly(a.limits), readAt: a.readAt }
  const pa = planOnly(a.limits)
  const pb = planOnly(b.limits)
  const kinds = [...new Set([...pa, ...pb].map(w => w.kind))]
  const limits = kinds.map(k => {
    const wa = pa.find(w => w.kind === k)
    const wb = pb.find(w => w.kind === k)
    return wa !== undefined && wb !== undefined ? pickWindow(wa, a.readAt, wb, b.readAt) : (wa ?? wb) as SessionRateLimit
  })
  const readAt = a.readAt === undefined ? b.readAt : b.readAt === undefined ? a.readAt : Math.max(a.readAt, b.readAt)
  return { limits, readAt }
}

/** the shared file's text; undefined when there is no plan window to share */
export function readingText(limits: readonly SessionRateLimit[], readAt: number): string | undefined {
  const windows = planOnly(limits)
  return windows.length === 0 ? undefined : `${JSON.stringify({ v: 1, mark: MARK, readAt, windows })}\n`
}

const isWindow = (w: unknown): w is SessionRateLimit => {
  if (typeof w !== 'object' || w === null) return false
  const o = w as Record<string, unknown>
  return typeof o.kind === 'string' && isPlanWindow(o.kind) && typeof o.percentUsed === 'number' && Number.isFinite(o.percentUsed) &&
    (o.resetsAt === undefined || (typeof o.resetsAt === 'string' && Number.isFinite(Date.parse(o.resetsAt))))
}

/** the shared file read back; anything not written by this guard, dated ahead of the clock, or without a plan window is ignored */
export function parseReading(text: unknown, now: number): Reading | undefined {
  if (typeof text !== 'string') return undefined
  let o: unknown
  try { o = JSON.parse(text) } catch { return undefined }
  if (typeof o !== 'object' || o === null) return undefined
  const r = o as Record<string, unknown>
  if (r.v !== 1 || r.mark !== MARK || typeof r.readAt !== 'number' || !Number.isFinite(r.readAt)) return undefined
  if (r.readAt > now + CLOCK_SLACK_MS || !Array.isArray(r.windows) || r.windows.length > 16) return undefined
  const windows = r.windows.filter(isWindow)
  return windows.length === 0 ? undefined : { limits: planOnly(windows), readAt: r.readAt }
}

/** which figures count: this session's own merged with the shared ones. A session with no figures of its own (new, or
 *  just restarted) goes by its own only, so its first reply can always fetch real figures, even when the shared ones are
 *  stale after an early reset */
export function pickReading(own: Reading, shared: Reading | undefined): Reading & { isShared: boolean } {
  if (shared === undefined || !own.limits.some(w => isPlanWindow(w.kind))) return { ...own, isShared: false }
  const m = mergeReadings(own, shared)
  return { ...m, isShared: figuresKey(m.limits) !== figuresKey(own.limits) }
}

export const isFresh = (readAt: number | undefined, now: number): boolean =>
  readAt !== undefined && readAt <= now + CLOCK_SLACK_MS && now - readAt <= FRESH_MS

/** a stop flag left by any session may go when a fresh reading is under the line (never on a hand stop, never on no figures) */
export const mayClearFlag = (g: UsageGuard, readAt: number | undefined, top: UsageWindow | null, now: number, lim: Limits = DEFAULTS): boolean =>
  !g.isManual && !g.isStopped && top !== null && top.percent < lim.stop && isFresh(readAt, now)

/** a flag this guard wrote at the limit (not a hand stop, not a file of someone else's) */
export const isLimitFlag = (text: unknown): boolean =>
  typeof text === 'string' && text.includes(MARK) && !text.includes(`${MARK}: manual stop`)

/** a limit flag that a reading taken at `readAt` may end: the flag is no newer than the reading (its first line is the time
 *  it was written; a flag written after the reading belongs to a stop the reading knows nothing of) */
export function isFlagEndedBy(text: unknown, readAt: number | undefined): boolean {
  if (!isLimitFlag(text) || readAt === undefined) return false
  const writtenAt = Date.parse(String(text).split('\n', 1)[0] ?? '')
  return Number.isFinite(writtenAt) && writtenAt <= readAt
}

/** the fullest plan window still running (a reading whose window has since reset counts as reset); null off a subscription */
export function topWindow(limits: readonly SessionRateLimit[], now: number): UsageWindow | null {
  let top: UsageWindow | null = null
  for (const w of limits) {
    if (!isPlanWindow(w.kind)) continue
    if (w.resetsAt !== undefined && Date.parse(w.resetsAt) <= now) continue
    if (top === null || w.percentUsed > top.percent) top = { kind: w.kind, percent: w.percentUsed, resetsAt: w.resetsAt }
  }
  return top
}

/** how long until usage is read again while nothing else reads it: 3 min once close, else 30 min */
export const pollEvery = (g: UsageGuard, lim: Limits = DEFAULTS): number =>
  ((g.last?.percent ?? 0) >= Math.min(FAST_FROM, lim.warn) ? FAST_POLL_MS : SLOW_POLL_MS)

export type Actions = { warn?: true; stop?: true; lift?: true }

/** the next state for a fresh reading, and what changed */
export function decide(g: UsageGuard, top: UsageWindow | null, now: number, lim: Limits = DEFAULTS): { next: UsageGuard; actions: Actions } {
  const n: UsageGuard = { ...g, last: top ?? undefined, readAt: now }
  const actions: Actions = {}
  if (n.overrideUntil !== undefined && n.overrideUntil <= now) n.overrideUntil = undefined
  // usage only grows inside a window, so a reading under the line (or none left running) means it reset
  if (n.isStopped && !n.isManual && (top === null || top.percent < lim.stop)) {
    n.isStopped = false
    n.stoppedBy = undefined
    actions.lift = true
  }
  const isArmed = n.overrideUntil === undefined
  if (!n.isStopped && isArmed && top !== null && top.percent >= lim.stop) {
    n.isStopped = true
    n.stoppedBy = top
    actions.stop = true
  }
  if (!n.isStopped && isArmed && top !== null && top.percent >= lim.warn) {
    const whole = Math.floor(top.percent)
    if ((n.warnedAt ?? 0) < whole) {
      n.warnedAt = whole
      actions.warn = true
    }
  }
  if (top === null || top.percent < lim.warn) n.warnedAt = undefined
  return { next: n, actions }
}

/** `/usage-guard resume`: go on anyway until the window that stopped it resets */
export function resume(g: UsageGuard, now: number): UsageGuard {
  const resetsAt = g.stoppedBy?.resetsAt ?? g.last?.resetsAt
  const until = resetsAt !== undefined ? Date.parse(resetsAt) : NaN
  return { ...g, isStopped: false, isManual: undefined, stoppedBy: undefined, note: undefined,
    overrideUntil: until > now ? until : now + OVERRIDE_FALLBACK_MS }
}

/** `/usage-guard on`: the guard counts again (ends a resume) */
export const rearm = (g: UsageGuard): UsageGuard => ({ ...g, overrideUntil: undefined, warnedAt: undefined })

/** `/usage-guard stop`: stop now, as at the limit (a drill); only resume lifts it */
export const manualStop = (g: UsageGuard): UsageGuard => ({
  ...g, isStopped: true, isManual: true, overrideUntil: undefined,
  stoppedBy: g.last ?? { kind: 'manual', percent: 0 },
})

export const label = (kind: string): string =>
  kind.startsWith('five_hour') ? '5-hour' : kind.startsWith('seven_day') ? 'weekly' : kind

/** "in 3h 11m" (relative, so no time zone is needed) */
export function inTime(iso: string | undefined, now: number): string {
  if (iso === undefined) return 'at an unknown time'
  const ms = Date.parse(iso) - now
  if (!(ms > 0)) return 'now'
  const m = Math.round(ms / 60_000)
  const h = Math.floor(m / 60)
  const d = Math.floor(h / 24)
  return d >= 1 ? `in ${d}d ${h % 24}h` : h >= 1 ? `in ${h}h ${m % 60}m` : `in ${m}m`
}

const pct = (w: UsageWindow): string => `${w.percent}% of the ${label(w.kind)} limit`

export const warnNote = (w: UsageWindow, now: number, lim: Limits = DEFAULTS): string =>
  `Usage guard: ${pct(w)} is used (it resets ${inTime(w.resetsAt, now)}). At ${lim.stop}% the guard stops your work. ` +
  `Before then, save what the next session needs (notes, a summary, files), start any long job that can finish ` +
  `without you, tell the user in one line, then stop.`

export const stopNote = (g: UsageGuard, now: number): string => {
  const w = g.stoppedBy
  const why = g.isManual ? 'by /usage-guard stop' : w ? `at ${pct(w)} (it resets ${inTime(w.resetsAt, now)})` : ''
  return `Usage guard: Claude's work is STOPPED ${why}. Background jobs already running keep going. Don't retry tools: ` +
    `tell the user in one line and end the turn. They can type /usage-guard resume to go on anyway.`
}

export const dropText = (g: UsageGuard, now: number): string => {
  const w = g.stoppedBy
  const why = g.isManual ? 'by /usage-guard stop' : w ? `at ${pct(w)}; it lifts by itself when the window resets (${inTime(w.resetsAt, now)})` : ''
  return `Usage guard: stopped ${why}. Background jobs already running keep going. Type /usage-guard resume to go on anyway, /usage-guard status to check.`
}

export function statusLine(g: UsageGuard, now: number, lim: Limits = DEFAULTS): string | undefined {
  const w = g.last
  if (g.isStopped && g.isManual) return 'usage guard: STOPPED by hand · /usage-guard resume'
  if (g.isStopped) return `usage guard: STOPPED${g.stoppedBy ? ` at ${g.stoppedBy.percent}% ${label(g.stoppedBy.kind)}` : ''} · /usage-guard resume`
  if (g.overrideUntil !== undefined) return `usage guard: resumed by hand${w ? ` (${w.percent}% ${label(w.kind)})` : ''}`
  if (w === undefined || w.percent < Math.min(FAST_FROM, lim.warn)) return undefined
  return w.percent >= lim.warn ? `usage ${w.percent}% ${label(w.kind)}: stops at ${lim.stop}%` : `usage ${w.percent}% ${label(w.kind)}`
}

export function statusText(g: UsageGuard, now: number, lim: Limits = DEFAULTS): string {
  const w = g.last
  const reading = w ? `${pct(w)} used, resets ${inTime(w.resetsAt, now)}${g.lastFrom === 'shared' ? ' (with newer figures from another session)' : ''}` : 'no plan-limit reading yet (none until a reply, or not on a subscription)'
  const state = g.isStopped ? 'STOPPED (tool calls denied, new prompts dropped)'
    : g.overrideUntil !== undefined ? `resumed by hand until the window resets (${inTime(new Date(g.overrideUntil).toISOString(), now)}); /usage-guard on re-arms`
    : `armed: warns at ${lim.warn}%, stops at ${lim.stop}%`
  return `Usage guard: ${state}. Last reading: ${reading}.`
}

export const flagText = (g: UsageGuard, now: number): string =>
  `${new Date(now).toISOString()}\n${MARK}: ${g.isManual ? 'manual stop' : g.stoppedBy ? `${pct(g.stoppedBy)}, resets ${g.stoppedBy.resetsAt ?? '?'}` : ''}\n`
