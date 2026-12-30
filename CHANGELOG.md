# Changelog

## 1.3.2 — 2026-12-30

- Report the actual unfinished goal status (`active`, `paused`, `blocked`, `budget limited`, or `usage limited`) with concrete recovery commands when refusing a non-TUI `/goal` without `--replace`, including raising `--tokens`, `--wall`, or `--waves` when `budget_limited`, while keeping zero model turns, zero passive sends, zero blocking prompts, and no objective leakage.
- Document the BB `0.52.0` `provider-pi` silent-notify boundary (measured with Pi `1.12.0`) and explicit recovery commands in `docs/TROUBLESHOOTING.md`, and expand unit, Pi RPC integration, doc, and mutation (`27/27`) tests.

## 1.3.1 — 2026-12-26

- Reserve the active run's `waitForIdle()` barrier while busy (`agent_start` and `/goal` command entry) so deferred goal dispatch, quota retries, and passive settlements wait for all downstream `agent_settled` handlers before starting a new turn.
- Avoid self-dispatching `/goal status` inside `awaitIdleAndDispatch` on minimal hosts without `waitForIdle`/`getCommands`, and handle rejected idle waits cleanly in `reserveIdle`, `awaitIdleAndDispatch`, and `scheduleRetry` without leaving stale timers or unhandled rejections.

## 1.3.0 — 2026-12-26

- Add `/goal --escalate-persistent` to start eligible goals at the current effort and automatically escalate mid-conversation to goal-owned persistent reasoning (preserving the prompt cache prefix via positional `configuration_update`) after a failed verification or entry into wave 2+.
- Add `update_goal({ status: "checkpoint", note })` (up to 2,048 characters) so agents can record proven progress, ruled-out hypotheses, and next steps across native compaction, reloads, and wave handoffs.
- Add `--verify-all` to run all configured `--verify` commands in a single pass, reporting every failed command while retaining the first failure's exit code.
- Add one-shot wave boundary recovery after non-auth/non-quota `session_compact_failed` events (preventing repeated failed-compaction summarizer spend and recovering once from overflow 400 symmetrically with HTTP 413 recovery).
- Add configurable `piPersistent.persistentModels` allowlist in `settings.json` (exact IDs, `provider/id`, or trailing `*` prefixes) for future OpenAI Responses models.
- Sync `timeUsedSeconds` on every state transition, prune other private session log directories older than 7 days on `session_start`, prefer direct `ctx.waitForIdle()` when exposed, remind agents to remove temporary scratch files before completion, clarify wave terminology and arbitrary POSIX shell verifiers in `README.md`, and expand mutation verification to 25/25 mutants.

## 1.2.3 — 2026-12-25

- Expand CI compatibility testing to Node 22 and 24 crossed with Pi 1.10.0 and npm `latest`, plus a weekly Tuesday check on `latest`, and align custom `models.json` test fixtures with Pi's `chat` model type.
- Modularize `src/harness/loop.ts` by extracting pure cohesive helpers into `src/harness/payload.ts`, `src/harness/context-anchor.ts`, and `src/harness/errors.ts` with zero behavior change (`-305` LOC in `loop.ts`, `21/21` mutants killed) and added focused helper tests.
- Add a deterministic 3-wave RPC horizon survival regression test covering contract, masked-log, tool-index, and deliverable handoff across consecutive waves, and document its scope in `docs/BENCHMARK.md`.

## 1.2.2 — 2026-12-20

- Embed a recorded terminal demo and static flow diagram in `README.md` showing HTTP 413 wave recovery.
- Format status bar, goal status and banners with compact tokens and human-readable durations.
- Mount a Codex-style footer in interactive TUI sessions while persistent reasoning is active on a wire-eligible model, restoring Pi's built-in footer on deactivation, model switches, third-party replacement and reload. Preserve Pi 1.10 indicators, cache session scans and allow opting out with `"piPersistent": { "customFooter": false }` in `settings.json`.

## 1.2.1 — 2026-12-19

- Trigger automatic context waves at the estimated 44 MiB provider payload limit, warn once per compaction window at 48 MiB, and recover from HTTP 413 / byte-size payload errors with one fresh wave before actionable review.
- Use metadata-only Git diffs and version captured baselines so large binary or partial-staging changes remain observable without falsely auto-completing pre-1.2.1 snapshots.
- Align virtual model thinking levels and explicit `null` thinking-level mappings with Pi 1.10.0 Astra capabilities.
- Match Pi 1.10.0 transient retry classification: retry HTTP 408/5xx, transport/websocket/stream drops and rolling usage limits, while stopping immediately on hard monthly/account quotas and permanent 4xx/SSE errors.
- Pause active goals on every restore (`startup`, `resume`, `fork`, `reload`, `tree`) without charging offline wall time, flush paused snapshots after `/tree` on reload, and reject case-variant `/goal` subcommands.
- Keep read-only `--tools` sessions from re-syncing goal tools, show `Persistent (inactive)` for non-Astra routes, and report superseded goal creation.

## 1.2.0 — 2026-12-18

- Show context usage, the wave trigger and Pi's compaction boundary in `/goal status` and `/persist status`. Warn once when a physical Astra reserve override differs from the selected persistent alias.
- Save a frozen `<goal_contract>` at native compaction. Restore it on the same branch after reload, restart, fork or tree navigation, after any hidden guards identifying that compaction. Warn if disk writes fail.
- Retry HTTP 502/503/504, transient availability errors and interrupted Responses streams through the existing bounded quota backoff, after Pi's own retries.
- Let `update_goal` record a concrete external blocker. Stop unchanged text-only loops even when replies are rephrased, and restore missing goal tools before the next request.
- Give a successful final `update_goal` one evidence reply at a turn or context boundary when safe, including on the last wave. Thanks to [spgsroot](https://github.com/spgsroot) for spotting the premature wave-cap rotation in [PR #1](https://github.com/amidrent/pi-persistent/pull/1).
- Require Pi peers >=1.10.0 and TypeBox >=1.0.0. Support tests with non-executable temporary storage, pin TAP on Node 22 and 24, and add CI and isolated npm trusted publishing.

## 1.1.1 — 2026-12-18

- Keep Pi's structured shell results intact when shortening text. Leave reads, nested calls and other structured results alone.
- Make `/goal pause` and `/goal clear` abort goal-owned runs, including pending starts. A goal created during unrelated work waits for idle without interrupting that work.
- Bound verification by the remaining active wall time. An exhausted budget takes precedence over a passing check.
- Capture a baseline before starting a checked goal. Automatic completion now requires an observable workspace or deliverable change; explicit `update_goal` still runs the checks. Older version 1 snapshots retain their prior behavior.

## 1.1.0 — 2026-12-18

- Rotate new goals by context usage instead of every 15 turns. `--wave-context auto` uses Pi's effective compaction reserve. `--wave-turns 0` disables the turn trigger; `--max-turns` remains an alias.
- Adjust wave triggers on `/goal resume` without resetting exhausted limits. Version 1 snapshots retain their original settings.
- Inherit Astra context, output and input limits before the first response, including JSONC model definitions and overrides. Refresh changed metadata from Pi's registry at session start.
- Preserve the full verification summary, recent masked-log pointers and a bounded index of tool activity across compaction and wave handoffs. Anchor the frozen contract after retained messages and the optional compaction guard.
- Check both extension orders with Pi's serialized WebSocket delta comparison and add two consumer-boundary mutation tests.

## 1.0.2 — 2026-12-17

- Update GitHub repository, homepage, bugs, author, and install docs to `amidrent/pi-persistent`.

## 1.0.1 — 2026-12-17

- Add npm registry metadata (`repository`, `homepage`, `bugs`, `author`) for Pi Package Gallery (`pi.dev/packages`) discovery.
- Document `pi install npm:pi-persistent`, `enabledModels` setup, and Codex vs Pi Persistent benchmark results.

## 1.0.0 — 2026-12-16

- Add persistent Astra reasoning, two virtual models and renewable developer instructions.
- Add branch-local goals with mechanical checks, budgets, repeat detection and quota recovery.
- Add compact tool observations and recoverable fresh-context waves in the same session.
