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

/** the stop flag file's path: '' = none, a leading ~ = the home folder */
export function flagPathFrom(o: PluginOptions | undefined, home: string | undefined): string | undefined {
  const raw = typeof o?.stopFlagFile === 'string' ? o.stopFlagFile.trim() : ''
  if (raw === '') return undefined
  if (raw === '~' || raw.startsWith('~/')) return home === undefined ? undefined : home + raw.slice(1)
  return raw
}

const isPlanWindow = (kind: string): boolean => kind.startsWith('five_hour') || kind.startsWith('seven_day')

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
  const reading = w ? `${pct(w)} used, resets ${inTime(w.resetsAt, now)}` : 'no plan-limit reading yet (none until a reply, or not on a subscription)'
  const state = g.isStopped ? 'STOPPED (tool calls denied, new prompts dropped)'
    : g.overrideUntil !== undefined ? `resumed by hand until the window resets (${inTime(new Date(g.overrideUntil).toISOString(), now)}); /usage-guard on re-arms`
    : `armed: warns at ${lim.warn}%, stops at ${lim.stop}%`
  return `Usage guard: ${state}. Last reading: ${reading}.`
}

export const flagText = (g: UsageGuard, now: number): string =>
  `${new Date(now).toISOString()}\n${MARK}: ${g.isManual ? 'manual stop' : g.stoppedBy ? `${pct(g.stoppedBy)}, resets ${g.stoppedBy.resetsAt ?? '?'}` : ''}\n`
