# usage-guard

A Claude Code plugin that stops Claude's work **before** you run out of your plan's usage, instead of in the middle of a job.

**It watches both of your plan's limits at once: the 5-hour limit and the weekly limit.** Whichever one gets close first triggers it, and the stop lifts when that limit resets (a few hours for the 5-hour limit, days for the weekly one).

- At **96%** of either limit (5-hour or weekly) it warns you (a toast and the status line) and tells Claude to wrap up: save what the next session needs, start any long job that can finish on its own, tell you in one line, and stop.
- At **98%** it stops Claude's work: the running turn is aborted, tool calls are denied and new prompts are held, so nothing is left half-done when the limit hits. Background jobs that are already running keep going.
- When that limit resets, the stop **lifts by itself**, even when it resets early (see "Sessions share their newest reading").

Both numbers can be changed (see Settings). The guard reads your usage from the figures Claude Code already gets after every reply, so it costs nothing extra.

## Install

At the prompt of a terminal session:

```
/plugin install usage-guard --marketplace daddyover9000/usage-guard
```

Answer `y` to add the marketplace, then choose a scope (the user scope makes it work in every session).

From a shell:

```
claude plugin install usage-guard --marketplace daddyover9000/usage-guard
```

In the Claude desktop app: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `daddyover9000/usage-guard`, then **Add plugin**.

## Commands

| command | what it does |
|---|---|
| `/usage-guard` or `/usage-guard status` | shows the last usage reading and whether the guard is armed or stopped |
| `/usage-guard resume` | go on anyway: no stop until the window that stopped it resets |
| `/usage-guard on` | re-arm the guard after a resume |
| `/usage-guard stop` | stop now, as if the limit were hit (a drill); only `resume` lifts it |

`/usage-guard` always gets through, even while stopped, so you can never lock yourself out.

## Settings

Set when you install, or later in `/config`:

| setting | default | what it does |
|---|---|---|
| Warn at (%) | 96 | where the warning starts (once per whole percent) |
| Stop at (%) | 98 | where Claude's work stops |
| Stop flag file | none | a file the guard writes while stopped and removes when the stop lifts, so your own scripts can check it (`~` is your home folder) |
| Shared reading file | `~/.claude/usage-guard-reading.json` (in Claude's config folder) | where sessions share their newest usage reading; `off` turns sharing off; two accounts must never share one file |

## Sessions share their newest reading

A stopped session gets no replies, so it never gets new usage figures of its own. On its own it would stay stopped until
its *old* reading said the limit resets, even when the limit really reset earlier. So every session that gets a reply
adds those figures to a small shared file in Claude's config folder (`~/.claude/usage-guard-reading.json`, or under
`CLAUDE_CONFIG_DIR`, so each account has its own). It is written to a temporary file first, then moved into place. Every
check reads it and merges it with the session's own figures, one limit window at a time:

- **A later window wins**: if another session's reply shows a window that started later, the old one reset, so a stopped
  session lifts.
- **Inside one window the higher figure wins**, whatever the dates, because usage only grows inside a window. So a stale,
  lower figure never lifts a real stop, and another session's 98% stops this one too.
- Only figures that came with a reply are shared, never an idle session's old ones.
- A session that has no figures of its own yet (a new one) goes by its own only, so its first reply can always fetch real
  figures, even when the shared ones are stale.
- A stop by hand (`/usage-guard stop`) never lifts on shared figures: only `/usage-guard resume` lifts it.
- A stop flag left behind by a session that is stopped or closed is removed when a fresh reading (under 10 minutes old,
  and no older than the flag) is under the line. Only a flag this guard wrote at the limit: never a hand stop's flag,
  never a file it didn't write.

## Good to know

- It works with Claude subscription plans (Pro, Max, Team), which have 5-hour and weekly limits. With an API key there are no plan limits, so it never stops anything.
- It checks usage after every reply, before every tool call and prompt, and on a timer (every 30 minutes while usage is low, every 3 minutes from 80%).
- If its own check ever fails, an armed guard lets work go on and a stopped guard stays stopped.
- The desktop app's usage card (`get_usage`) stays readable while stopped.

## Development

`claude plugin validate .` checks the plugin; `claude plugin test .` runs its 43 tests (`tests/guard.test.ts`).

## Changes

- 1.1.0: sessions share their newest usage reading, so a stopped session lifts when the limit resets early, and a stop
  flag left by a stuck or closed session is cleaned up. New setting: Shared reading file.

## License

MIT, see [LICENSE](LICENSE).
