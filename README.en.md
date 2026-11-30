# dsh-cron

[中文](README.md) | English

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH)
plugin that adds a human-facing `/cron` slash command for **cron-scheduled,
recurring agent loops**.

`/cron "*/30 * * * *"` posts a start notice, then fires one tick at every
wall-clock minute matching the cron expression (for example `:00` and `:30`),
re-prompting the agent each time, until you stop it with `/cron stop`.

## Install

### DeepSeek Harness Desktop

Add the plugin in the desktop app's plugin manager using a GitHub spec — not the
package name:

```
github:XiaoWind/dsh-cron
```

That installs the latest commit on the default branch. **No 40-character commit
sha is needed**, and you do not have to assemble a hash by hand.

To reproduce an exact revision, append that commit's full 40-character sha after
`#`:

```
github:XiaoWind/dsh-cron#71c7e12fa65ff4218a87d8664356fe1c04a8769f
```

The hash is a real value (the 0.3.1 release commit of this repository), not a
placeholder, and you do not invent it: open the commit on the repository's
Commits page and copy the full sha, or run `git rev-parse HEAD` in a local clone.
Pinning only decides which revision is installed — it does **not** affect the
update notice: both forms still check for newer versions (see "Update notice"
below), and you always perform the update yourself.

The desktop app runs `pnpm add` in its profile directory, checks this package's
`engines.dsh` (`>=0.2.2-rc.5 <0.3.0`) against the running DSH version, and adds
the package to `dsh.profile.bundles` once it passes. An incompatible plugin is
refused and `package.json`, `pnpm-lock.yaml`, and `node_modules` are rolled
back. **Restart the desktop app when prompted** for the plugin to take effect.

> **The `github:owner/repo` spec is required.** This plugin is not published to
> the npm registry, so a bare `dsh-cron` would be looked up on npm and the
> installation would fail.

### CLI / Web

```sh
# install the latest commit on the default branch (no commit sha needed)
dsh plugin --profile web add github:XiaoWind/dsh-cron

# for a reproducible install, pin the full 40-character commit
dsh plugin --profile web add "github:XiaoWind/dsh-cron#71c7e12fa65ff4218a87d8664356fe1c04a8769f"
```

The `dsh plugin` command forwards to `pnpm` inside the `web` profile directory,
then reconciles the profile's `dsh.profile.bundles` layer list. Because this
package declares `dsh.bundle.patch`, it joins the layer stack automatically.
Restart the Web app after installing.

> The plugin injects the `commands` service, so it activates only in profiles
> that compose a command adapter — the shipped `web` profile does.

## Update notice

About 90 seconds after start — then every 6 hours — the plugin checks the latest
commit on GitHub for `XiaoWind/dsh-cron`:

1. it reads that commit's `package.json` and reports only when `version` is
   newer than the running one;
2. it posts a session notice with the new version, the installed version, and
   how to update; each version is announced once;
3. if the new manifest declares an `engines.dsh` range that this DSH runtime does
   not satisfy, the notice says so explicitly ("update DeepSeek Harness before
   upgrading the plugin").

**Nothing is installed automatically.** Updating stays your decision — a new
plugin release may need a newer DSH runtime, and installing it on a client that
was not upgraded would break the plugin outright.

A failed lookup (network error, HTTP error, or an unreadable `package.json`) is
retried after 15 minutes. Checks try `api.github.com` (contents API) first, then
fall back to `raw.githubusercontent.com` and `cdn.jsdelivr.net`; set
`GITHUB_TOKEN` if you hit unauthenticated rate limits.

Tune it in the profile's `cordis.patch.yml`:

```yaml
- id: cron
  config:
    updateCheck: true                # false disables the checks
    updateCheckIntervalMs: 21600000  # between checks (default 6 hours)
    updateInitialDelayMs: 90000      # first check (default 90 seconds)
```

Set `DSH_PLUGIN_AUTO_UPDATE=0` to disable the checks for all plugins. Trigger a
check manually with `/cron update` (it only reports; it never installs).

## Update the plugin (manual)

**Desktop**: remove the plugin in the plugin manager and add it again — a plain
`github:XiaoWind/dsh-cron` spec, or a pinned commit; restart the app afterwards.

**CLI / Web**:

```sh
dsh plugin --profile web update dsh-cron
# or add the latest version again (append #<sha> to pin a commit)
dsh plugin --profile web add github:XiaoWind/dsh-cron
```

Restart the app after updating — the bundle layer is composed at boot, so a
running process does not hot-reload an installed plugin unless HMR is enabled.

## Usage

| Command | Result |
|---|---|
| `/cron "*/30 * * * *"` | Fire at :00 and :30 every hour. Keeps any current objective. |
| `/cron "0 9 * * 1-5"` | Fire weekdays at 09:00. |
| `/cron "0 9 * * 1-5" fix the tests` | Weekdays at 09:00 toward an objective. |
| `/cron fix the tests` | Fire toward an objective at the default schedule. |
| `/cron resume` | Resume the schedule saved before a restart. |
| `/cron` or `/cron status` | Show the running schedule. |
| `/cron stop` | Stop the schedule. |
| `/cron update` | Check for a new version now (reports only, never installs). |
| `/cron help` | Show help. |

The schedule is standard **5-field cron** (minute hour day-of-month month
day-of-week), minute resolution, evaluated in **local time**. Supported
per-field syntax: `*`, `*/n`, `n`, `a-b`, `a-b/n`, `a,b,c`, and month/day
names (`JAN`..`DEC`, `SUN`..`SAT`, case-insensitive). Seconds are not
supported.

A leading 5-field cron expression is the schedule and the remainder is the
objective; with no leading cron, the whole input is the objective and the
default schedule applies.

### Semantics

- **Wall-clock anchored.** The objective's first tick fires at the next
  wall-clock minute matching the cron expression. Starting `/cron` posts a
  confirmation notice first, so a fresh session opens a turn and appears in the
  session list immediately.
- **Never interrupts a running turn.** If a fire time arrives while the agent is
  busy, the tick waits for idle and then fires (it catches up the missed
  occurrence).
- **Saved across restarts.** The schedule is persisted to
  `$DSH_HOME/dsh-cron/<sessionId>.json`. When you reopen the session after a
  restart, the plugin resumes the schedule automatically and tells you it is
  running; `/cron resume` restarts it manually when needed, and `/cron stop`
  discards the saved schedule.
- **Manual stop.** The schedule runs until you run `/cron stop`, the agent is
  disposed, or the plugin is unloaded. There is no automatic completion
  detection.

## Configuration

Set `config.defaultCron` (a 5-field cron string) to change the schedule used by
a bare `/cron <objective>` with no leading cron expression. The default is
`*/10 * * * *` (every 10 minutes).

```yaml
# your profile's cordis.patch.yml
- id: cron
  config:
    defaultCron: "0 * * * *"
```

## Development

```sh
# syntax check
node --check lib/index.js
node --check lib/cron.js
node --check lib/update-check.js
```

The plugin is a single-file ESM Cordis function plugin (`lib/index.js`) with no
build step. It exports `apply`, `inject`, and `name`, and the bundle layer
`cordis.patch.yml` inserts it into the profile composition.

## License

MIT
