// usage-guard: stops Claude's work before the plan limit is hit.
// From `warnAt`% (96) of the 5-hour or weekly plan limit it warns: a toast, the status line, and a note Claude reads
// (save state, start what can finish alone, tell you, stop). At `stopAt`% (98) it stops Claude's work: the running turn
// is aborted, every tool call is denied and new prompts are dropped; the optional stop flag file is written. Background
// jobs already running are left alone. The stop lifts by itself when the window resets; /usage-guard resume goes on anyway.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register, SessionRateLimit } from 'claude-code'

import type { UsageGuard } from '../types'
import type { Actions, Limits } from './logic'
import {
  DEFAULTS, EMPTY, FAST_POLL_MS, MARK, decide, dropText, flagPathFrom, flagText, label, limitsFrom, manualStop, pollEvery, rearm,
  resume, statusLine, statusText, stopNote, topWindow, warnNote,
} from './logic'

const guard = atom({ plugin: 'usage-guard', key: 'guard' } as const, EMPTY)
const COMMAND = 'usage-guard'
const ALLOWED = new Set(['mcp__ccd_session_mgmt__get_usage'])     // read-only: the desktop app's usage card stays readable
const FAILED_SAFE = 'Usage guard: stopped (its own check failed, so it stays stopped). Type /usage-guard resume to go on.'
// A hook waiting on a $ call has no time limit of its own, and every session waits for session.start before its first
// prompt. So the guard never makes Claude wait on it: session.start returns at once, and a check that takes longer than
// this goes on with the last state while it finishes in the background.
const CHECK_MS = 2_000

// the person's settings (userConfig), read when the module loads; a change in /config reloads it
const cfg: { lim: Limits; options?: PluginOptions } = { lim: DEFAULTS }

// the module's own (a reload starts them over; the guard's state itself is in $.state and survives)
const live: { timer?: { cancel: () => void }; isStoppedNow: boolean; turnId?: string } = { isStoppedNow: false }

async function flagPath($: EngineInterface): Promise<string | undefined> {
  return flagPathFrom(cfg.options, await $.env.get('HOME'))
}

async function setFlag($: EngineInterface, g: UsageGuard, now: number): Promise<boolean> {
  const path = await flagPath($)
  if (path === undefined) return false
  await $.fs.write(path, flagText(g, now))
  return true
}

async function clearFlag($: EngineInterface): Promise<void> {
  const path = await flagPath($)
  if (path === undefined || !(await $.fs.exists(path))) return
  const text = await $.fs.read(path)
  if (typeof text === 'string' && text.includes(MARK)) await $.process.run(['rm', '-f', path])   // only the guard's own
}

async function act($: EngineInterface, g: UsageGuard, a: Actions, now: number): Promise<UsageGuard> {
  let n = g
  if (a.lift) {
    if (n.isFlagOurs) await clearFlag($).catch(() => undefined)
    n = { ...n, isFlagOurs: undefined, note: undefined }
    $.ui.toast('Usage guard: the limit window reset. Claude can work again.')
  }
  if (a.stop) {
    const isOurs = await setFlag($, n, now).catch(() => false)
    n = { ...n, isFlagOurs: isOurs || n.isFlagOurs, note: undefined }
    $.ui.toast(dropText(n, now), { timeoutMs: 15_000 })
    if (live.turnId !== undefined) void $.turn.abort({ turnId: live.turnId }).catch(() => undefined)
  }
  const w = n.last
  if (a.warn && w !== undefined) {
    n = { ...n, note: warnNote(w, now, cfg.lim) }
    $.ui.toast(`Usage ${w.percent}% of the ${label(w.kind)} limit: the guard stops Claude at ${cfg.lim.stop}%.`, { timeoutMs: 10_000 })
  }
  return n
}

/** read usage (pushed figures, or the latest the session holds: free), apply the rules, act, keep the state */
async function check($: EngineInterface, limits?: readonly SessionRateLimit[]): Promise<UsageGuard> {
  const now = await $.clock.now()
  const rateLimits = limits ?? (await $.session.usage()).rateLimits
  const { next, actions } = decide(await read($, guard), topWindow(rateLimits, now), now, cfg.lim)
  const n = await act($, next, actions, now)
  await update($, guard, () => n)
  live.isStoppedNow = n.isStopped
  $.ui.status(statusLine(n, now, cfg.lim))
  return n
}

/** check, but never hold Claude up longer than CHECK_MS: past that, go on with the state as last read */
function checkSoon($: EngineInterface): Promise<UsageGuard> {
  const late = $.clock.sleep(CHECK_MS).then(() => read($, guard))
  return Promise.race([check($), late])
}

/** the note for Claude (the warning), handed over once */
async function takeNote($: EngineInterface): Promise<string | undefined> {
  const { note } = await read($, guard)
  if (note === undefined) return undefined
  await update($, guard, g => ({ ...g, note: undefined }))
  return note
}

/** while nothing else reads usage: every 30 min while low, every 3 min once close */
function startTimer($: EngineInterface): void {
  if (live.timer !== undefined) return
  live.timer = $.clock.every(FAST_POLL_MS, () => {
    void (async () => {
      const g = await read($, guard)
      const now = await $.clock.now()
      if (g.readAt === undefined || now - g.readAt >= pollEvery(g, cfg.lim)) await check($)
    })().catch(() => undefined)
  })
}

export const register: Register = (on, options) => {
  cfg.lim = limitsFrom(options)
  cfg.options = options

  on('session.start', async ($, e, next) => {
    const started = await next(e)                     // the session starts first; the guard sets itself up after
    void (async () => {
      await $.command.register({
        name: COMMAND,
        description: `Usage guard (stops at ${cfg.lim.stop}%): status, resume (go on anyway), on (re-arm), stop (stop now)`,
        argumentHint: '[status|resume|on|stop]',
        immediate: true,
      })
      startTimer($)
      await check($)
    })().catch(() => undefined)
    return started
  })

  on('session.measure', ($, e, next) => {
    startTimer($)
    if (e.changed.includes('rateLimits')) void check($, e.rateLimits).catch(() => undefined)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined) live.turnId = r.turnId
    return r
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) live.turnId = undefined
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    startTimer($)
    const g = await checkSoon($)
    if (g.isStopped && !ALLOWED.has(String(e.tool))) return { deny: stopNote(g, await $.clock.now()) }
    const ran = await next(e)
    if (ran.deny !== undefined) return ran
    const note = await takeNote($)
    return note === undefined ? ran : { ...ran, context: [...(ran.context ?? []), note] }
  }).catch(($, e, next) => (next.called ? next(e) : live.isStoppedNow ? { deny: FAILED_SAFE } : next(e)))

  on('prompt.submit', async ($, e, next) => {
    if (e.command?.name === COMMAND || /^\s*\/usage-guard\b/.test(e.text)) return next(e)    // never lock out the override
    startTimer($)
    const g = await checkSoon($)
    if (g.isStopped) return { drop: dropText(g, await $.clock.now()) }
    const note = await takeNote($)
    return next(note === undefined ? e : { ...e, context: [...(e.context ?? []), note] })
  }).catch(($, e, next) => (next.called ? next(e) : live.isStoppedNow ? { drop: FAILED_SAFE } : next(e)))

  on('command.run', { command: COMMAND }, async ($, e) => {
    const word = e.args.trim().toLowerCase() || 'status'
    const now = await $.clock.now()
    let g = await read($, guard)
    let said = ''
    if (word === 'resume') {
      if (g.isFlagOurs) await clearFlag($).catch(() => undefined)
      g = { ...resume(g, now), isFlagOurs: undefined }
      said = 'Resumed: Claude can work until the window resets, then the guard counts again. '
    } else if (word === 'on') {
      g = rearm(g)
      said = 'Re-armed. '
    } else if (word === 'stop') {
      g = manualStop(g)
      const isOurs = await setFlag($, g, now).catch(() => false)
      g = { ...g, isFlagOurs: isOurs || g.isFlagOurs }
      said = 'Stopped by hand (a drill): /usage-guard resume lifts it. '
    } else if (word !== 'status') {
      return { text: 'Usage guard: /usage-guard status | resume | on | stop' }
    }
    await update($, guard, () => g)
    live.isStoppedNow = g.isStopped
    $.ui.status(statusLine(g, now, cfg.lim))
    if (word === 'on') g = await check($).catch(() => g)
    return { text: said + statusText(g, now, cfg.lim) }
  })
}
