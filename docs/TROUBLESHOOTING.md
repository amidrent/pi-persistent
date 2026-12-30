# Troubleshooting, Recovery, and Migration

Operational edge cases, interruption/recovery boundaries, RPC/BB specifics, and migration instructions for **`pi-persistent`**. See [README.md](../README.md) for quick start and [REFERENCE.md](REFERENCE.md) for full flag/option definitions.

---

## Interruption, pause, restart, compaction, and `/tree`

Run `/goal pause`, then `/goal status` to confirm `paused` before leaving a goal unattended. A stopped response or verifier is not proof of a paused goal.

In the Pi `1.10.0` and `1.12.0` TUI, `/reload` is rejected during a response or compaction. Wait until Pi is idle before reloading. In standalone RPC, send goal commands via `prompt`; `/reload` is a TUI command.

| Event | Effect on active goal | Active wall time | How to continue |
| --- | --- | --- | --- |
| **Esc** in TUI | During a normal streamed response, the default editor requests an abort. If Pi reports an aborted goal-owned run while the goal is still `active`, the goal becomes `paused`. After settlement, Esc can cancel passive verification and leave the goal `active`: there is no new aborted turn. | Continues while `active`, even when idle. | `/goal pause`, then `/goal status` |
| **Ctrl+C** in TUI | A single press normally clears the editor, not the goal. It can interrupt verification without pausing the goal. A quick second press requests shutdown. | Continues while `active` in the live session. | Check `/goal status`; use `/goal pause` to stop. |
| `/goal pause` | Cancels pending starts/retries, aborts goal-owned work, transitions `active` or `usage_limited` to `paused`. Unrelated work keeps running. | Paused. | `/goal resume` |
| `/goal clear` | Cancels pending work, removes goal, releases goal-owned persistent reasoning. | Cleared. | Start a new `/goal ...` |
| **Successful reload / session resume (including after restart) / fork** | Restores a saved `active` goal on the selected branch as `paused`. Other saved statuses are preserved. An unsettled request to block is not a saved `blocked` status. | Frozen without charging offline wall time (`reload` accounts up to reload time). | Check `/goal status` before `/goal resume`. |
| **`/tree` navigation** | Restores the selected branch's saved `active` goal as `paused` in memory. A subsequent reload can save that pause if the branch still matches. | Frozen without charging offline wall time. | `/reload` in the idle TUI (if needed), then `/goal resume` |
| **Manual `/compact`** | Pi requests an abort first. An aborted goal-owned turn can pause the goal, but compaction itself does not set `paused`. At idle there may be no turn to abort. | Depends on goal status. | Check `/goal status` before resuming. |
| **Auto compaction** | Does not itself pause the goal. Successful native compaction can save a `<goal_contract>` anchor for the unfinished goal on that branch. | Continues while `active`. | Re-read files and rerun checks. |

Esc and Ctrl+C can also cancel pending creation (including baseline capture) or a running verification. During an extension retry wait, they cancel the timer but leave the goal `usage_limited`, not `paused`. Pi's own in-turn retry is different: Esc can interrupt that retry without requesting a full turn abort.

### Deferred starts and idle settlement barrier

Creating or resuming a goal while unrelated work is running does **not** interrupt that work: the goal waits until Pi reaches its idle settlement boundary (after all `agent_settled` handlers complete) before dispatching its first turn. Neither Esc nor Ctrl+C by itself cancels that deferred start. Aborting the unrelated run can let the goal start as soon as Pi is idle. Use `/goal pause` or `/goal clear` to cancel the start without interrupting the unrelated run.

Example recovery sequence:

```text
/goal status
/goal pause
/goal resume --tokens 0 --wall 0
/goal wave
/persist status
```

---

## Timeouts, retries, quota limits, and payload recovery

### Transient errors vs hard quota exhaustion vs permanent errors

- **Retryable errors (share `--quota-waits`, default `3`, base `--quota-backoff` `60s` capped at `4×`):** After Pi's own retries finish, the goal schedules a cancellable idle backoff timer for rate limits (`429`), overload, rolling usage limits, HTTP `408`/`500`/`502`/`503`/`504`/`520`/`522`/`524`/`525`/`529`, transport drops (`ECONNRESET`, `fetch failed`, socket/WebSocket disconnects), transient service unavailability, and interrupted Responses streams. New input, another run, session switch, `/goal pause`, `/goal clear`, or shutdown cancels the timer immediately.
- **Hard quota / account exhaustion (`usage_limited`):** Errors such as `insufficient_quota`, `GoUsageLimitError`, `FreeUsageLimitError`, monthly/daily allowance exhaustion, plan unavailability, or `out of budget` transition the goal immediately to `usage_limited` with **no retry timer**. Once quota is available again (or after switching providers/accounts), run `/goal resume` (or `/goal pause` / `/goal clear`).
- **Permanent provider errors (`blocked`):** HTTP `400`, `401`, `403`, `404` and SSE-wrapped permanent errors block immediately without backoff — except for the single correlated HTTP 400 fallback from `disabled` to `experimental` on the OpenAI API-key route when `--persistent-wire auto` is active.

### Payload too large (`413`) and auto-compaction failures

- **HTTP `413` / payload too large:** If a provider rejects a request as too large (`413`, `request_too_large`, or a decoded-body byte limit) during an active waves-enabled goal, Pi Persistent rotates **one** fresh wave at the next boundary. If the rotated wave immediately hits `413` or overflow again — or if waves are disabled (`--no-waves`) or compaction just ran on that boundary — the goal transitions to `blocked` with recovery instructions (run `/goal resume` then `/goal wave`, or `/compact` then `/goal resume`). If the wave limit (`--waves`) is already exhausted when rotation is attempted, the goal transitions to `budget_limited` (`max_waves`); resume after raising/clearing `--waves` (or passing `--no-waves`) and running `/compact` if needed.
- **Auto-compaction failures (`session_compact_failed`):** During an active waves-enabled goal (`--no-waves` unset), a non-manual, non-aborted auto-compaction failure that is not a permanent, rate-limit, or hard-quota error arms a one-shot wave rotation at the next turn boundary (it is ignored when `--no-waves` is set or for permanent/rate-limit/hard-quota errors). If the following provider request fails with context overflow, Pi Persistent rotates one wave (or stops with `budget_limited` / `max_waves` if `--waves` is exhausted) and blocks only if context overflow still persists after that fresh wave (`/compact`, then `/goal resume`).
- For persistent sessions without an active goal, Pi Persistent warns once per compaction window when estimated request payload reaches ~`48 MiB` (commonly caused by retained images).

### Goal blocked on no-progress or external verification changes

- **Repeated failures / idle prose:** A goal blocks after `--no-progress` (default `3`) repeated normalized failures, repeated/empty replies, or idle text-only replies in an unchanged workspace (after one baseline reply; reading files or running tools resets the idle prose counter).
- **External service changes:** Verification caching hashes workspace state and explicit deliverables, not external databases or APIs. If an external dependency was fixed outside the workspace, run `/goal resume` to retry verification.
- **Incomplete baseline:** If initial baseline fingerprinting timed out (`5s` cap) or encountered files `>10 MiB`, `>20,000` entries, or dirty submodules, auto-completion is disabled; the agent must verify evidence and call `update_goal({ status: "complete" })` explicitly.

---

## RPC and BB mode specifics

- **No implicit replacement:** Only the interactive TUI can show a confirmation prompt when an unfinished goal already exists. In RPC, BB, JSON, and print modes, starting a new `/goal` without `--replace` while an unfinished goal exists (`active`, `paused`, `blocked`, `budget_limited`, or `usage_limited`) is refused immediately with zero model turns via a status-specific `ctx.ui.notify(..., "warning")` message. Use `/goal resume` to continue a non-active goal (raising `--tokens`, `--wall`, or `--waves` when `budget_limited`), `/goal --replace ...` to replace it, `/goal clear` to remove it, or `/goal pause` to stop an active goal.
- **BB `0.52.0` `provider-pi` silent-refusal boundary (measured with Pi `1.12.0`):** BB `0.52.0`'s built-in `provider-pi` bridge drops all fire-and-forget Pi RPC extension UI events (`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`). In addition, BB `0.52.0` drops custom messages (`input.provider`) whenever no turn is open (idle states: `paused`, `blocked`, `budget_limited`, `usage_limited`, after BB Stop/reopen, and queued behind a blocked goal) and its host-daemon rejects turn-less interactive dialogs (`confirm`/`select`) while idle (`no active turn is known`). Consequently, a repeated `/goal` without `--replace` produces no visible warning in stock BB `0.52.0` even though Pi Persistent refused it cleanly without calling the model; after `complete` (including identical text) a new `/goal` starts normally, and `/ goal` with a space is treated as ordinary text. Until upstream BB `provider-pi` forwards `notify` events, pass `/goal --replace ...`, `/goal clear`, or `/goal resume` (raising `--tokens`, `--wall`, or `--waves` if `budget_limited`) explicitly in BB.
- **Standalone Pi RPC cancellation (`1.10.0` and `1.12.0`):** Raw `abort` targets the current run, not the goal. It reaches verification started by the `update_goal` tool through the tool's abort signal. A natural verification before settlement has no such signal and can delay the abort response. After settlement, `abort` does not cancel passive verification or the extension's idle backoff timer. Send `/goal pause` and check `/goal status`, or use `/goal clear` to remove the goal.
- **RPC stdin EOF / BB Stop:** If the client closes stdin, Pi begins orderly shutdown. The extension cancels pending timers and verifiers on shutdown and listens for EOF during verification. This is not a guarantee of a saved `paused` snapshot. Reopen the saved session and check `/goal status`; a client that only sends `abort` has not closed stdin.

---

## Footer coexistence with other extensions

Pi (`1.10.0`–`1.12.0`) exposes only `ctx.ui.setFooter(factory | undefined)` without a getter or footer stack:

- If another custom footer extension loads **after** Pi Persistent, Pi disposes Pi Persistent's footer automatically and Pi Persistent falls back to its extension status text (`Persistent`) until session reset/reload.
- If another custom footer extension loads **before** Pi Persistent, disable Pi Persistent's custom footer in `~/.pi/agent/settings.json` or a trusted project `.pi/settings.json`, then run `/reload` in the idle TUI so Pi reloads settings from disk:

```json
{
  "piPersistent": { "customFooter": false }
}
```

Use `/goal statusbar off` (or `on` / `toggle`) to control Pi Persistent's status-line entry separately from the custom footer.

---

## Update and uninstall issues

- **Scope mismatch (`--local` / `-l`):** `pi install` writes to `~/.pi/agent/settings.json` by default, or `.pi/settings.json` with `-l` / `--local` (loaded only after project trust is granted). Always run `pi remove <source>` with the same source string and scope shown in `pi list`.
- **Offline / registry errors at startup:** Per Pi's package contract, if a configured package fails to install on startup, Pi warns and skips it while retrying on the next start or successful `/reload`; `pi install` and `pi update --extensions` exit non-zero on failure.

---

## Migrate from `pi-goal 0.1.7`

1. Run `pi list` and keep the output for comparison. Note the exact source and installation scope (`global` vs `--local`) of the old package.
2. Run `pi remove npm:pi-goal@0.1.7`, or `pi remove npm:pi-goal` if that is the recorded source. Use the same scope for removal and installation. Leave unrelated packages (such as `pi-extensible-workflows` and `@piewf/*`) in place.
3. Install `pi-persistent` (`pi install npm:pi-persistent`). Compare `pi list` with the previous list. Verify that normal startup and `/reload` in the idle TUI show a single `/goal` command with no extension or shortcut diagnostics. In RPC, inspect `get_commands` after startup.
4. Recreate any unfinished objective explicitly — `pi-goal 0.1.7` and `pi-persistent` use different session state formats.

### Roll back to `pi-goal 0.1.7`

Save any objective you need, run `/goal clear` and `/persist off`, then remove the exact installed `pi-persistent` source (for example `./pi-persistent`, `npm:pi-persistent`, or `git:github.com/amidrent/pi-persistent`) and reinstall `pi-goal`:

```sh
pi remove ./pi-persistent
pi install npm:pi-goal@0.1.7
```

Reload Pi and re-check `pi list`.
