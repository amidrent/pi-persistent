# Changelog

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
