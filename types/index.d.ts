/** One plan window as the guard last read it: `five_hour` or `seven_day`, percent used, when it resets (ISO). */
export type UsageWindow = { kind: string; percent: number; resetsAt?: string }

/** The guard's state for this session (it survives a reload of the plugin). Times are ms since the epoch. */
export type UsageGuard = {
  /** Claude's work is stopped: tool calls are denied and new prompts dropped. */
  isStopped: boolean
  /** Stopped by `/usage-guard stop` (a drill): only `/usage-guard resume` lifts it. */
  isManual?: boolean
  /** The window that stopped it. */
  stoppedBy?: UsageWindow
  /** `/usage-guard resume`: no stop until this time (the window's reset). */
  overrideUntil?: number
  /** The whole percent last warned at, so each point warns once. */
  warnedAt?: number
  /** The fullest plan window at the last reading; absent off a subscription. */
  last?: UsageWindow
  /** When usage was last read. */
  readAt?: number
  /** A note for the model, attached to the next tool result or prompt, then cleared. */
  note?: string
  /** The guard wrote the stop flag file (so it may remove it when the stop lifts). */
  isFlagOurs?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'usage-guard': { guard: UsageGuard }
  }
}
