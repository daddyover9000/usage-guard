# usage-guard

A Claude Code plugin that stops Claude's work **before** you run out of your plan's usage, instead of in the middle of a job.

**It watches both of your plan's limits at once: the 5-hour limit and the weekly limit.** Whichever one gets close first triggers it, and the stop lifts when that limit resets (a few hours for the 5-hour limit, days for the weekly one).

- At **96%** of either limit (5-hour or weekly) it warns you (a toast and the status line) and tells Claude to wrap up: save what the next session needs, start any long job that can finish on its own, tell you in one line, and stop.
- At **98%** it stops Claude's work: the running turn is aborted, tool calls are denied and new prompts are held, so nothing is left half-done when the limit hits. Background jobs that are already running keep going.
- When that limit resets, the stop **lifts by itself**.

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

## Good to know

- It works with Claude subscription plans (Pro, Max, Team), which have 5-hour and weekly limits. With an API key there are no plan limits, so it never stops anything.
- It checks usage after every reply, before every tool call and prompt, and on a timer (every 30 minutes while usage is low, every 3 minutes from 80%).
- If its own check ever fails, an armed guard lets work go on and a stopped guard stays stopped.
- The desktop app's usage card (`get_usage`) stays readable while stopped.

## Development

`claude plugin validate .` checks the plugin; `claude plugin test .` runs its 22 tests (`tests/guard.test.ts`).

## License

MIT, see [LICENSE](LICENSE).
