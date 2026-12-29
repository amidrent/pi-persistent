# Reference

Complete technical reference for **`pi-persistent`** (`Pi >=1.10.0`, `Node.js >=22.19.0`, `typebox >=1.0.0`). For quick onboarding and installation, see [README.md](../README.md). For recovery, retries, RPC/BB behavior, and migration from `pi-goal 0.1.7`, see [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

---

## Public surface

### CLI flags

| Flag | Type | Default | Description |
| --- | --- | --- | --- |
| `--persistent` | boolean | `false` | Enable persistent reasoning for a fresh session (`origin: "cli"`). Restored session state takes precedence. |
| `--persistent-deadline` | string | `24h` | Set the renewable persistent reasoning deadline for a fresh session (positive duration: seconds, `s`, `m`, `h`, or `d`). |
| `--persistent-wire` | string | `auto` | Wire mode on the OpenAI API-key route for a fresh session (`auto`, `disabled`, or `experimental`). |
| `--persistent-all-openai` | boolean | `false` | Opt other OpenAI Responses / Codex Responses models into persistent wire handling. Verify provider compatibility first. |

### Keyboard shortcut

- **`Alt+Shift+P`** (`alt+shift+p`): toggles persistent reasoning in the interactive TUI (equivalent to `/persist`).

### Virtual models

When the matching provider is available in Pi, the extension registers two virtual aliases (each routing strictly to its own provider's physical `gpt-6.3-astra`):

- `openai/gpt-6.3-astra-persistent` (supported thinking levels: `low` through `max`)
- `openai-codex/gpt-6.3-astra-persistent` (supported thinking levels: `minimal` through `max`)

Run `pi --list-models astra` to inspect physical and virtual entries. Before the first response, each virtual alias inherits context window, output limit, and input types from its own provider. Stock Astra exposes `272K` context / `128K` max output and `["text", "image"]`. In `models.json`, a custom `models` entry **replaces** defaults (setting only `contextWindow: 1000000` keeps `1M` context but drops unspecified fields to Pi's chat defaults of `16.4K` max output and `["text"]` input); use `modelOverrides` instead to override only `contextWindow` while preserving `128K` output and image input. On `session_start`, aliases sync with Pi's live model registry without switching the active model.

### Agent tools

| Tool | Active when | Schema & behavior |
| --- | --- | --- |
| `create_goal` | Always active (registered default-active) | Sequential tool accepting `{ objective: string, tokenBudget?: integer > 0 }`. Refuses to replace an unfinished goal (instructs the agent to ask the user for `/goal --replace` or `/goal clear`). Does not accept shell `--verify`, `--deliverable`, or wave flags. |
| `get_goal` | Activated only during active goal pursuit | No parameters. Returns the current goal status, objective, wave, verification status, and budget usage. |
| `update_goal` | Activated only during active goal pursuit | Accepts `{ status: "complete" \| "blocked" \| "checkpoint", reason?: string, note?: string }`. `complete` runs mechanical checks immediately if configured (escalating `--escalate-persistent` on failure); `blocked` requires a nonempty `reason` (trimmed, ≤1,024 chars, stops at settlement without running checks); `checkpoint` saves a trimmed `note` (≤2,048 chars) for subsequent compaction contracts and wave handoffs. |

---

## Persistent reasoning

### `/persist` subcommands

| Command | Effect |
| --- | --- |
| `/persist` | Toggle persistent reasoning on or off. |
| `/persist on` | Enable persistent reasoning with manual ownership (`origin: "manual"`). |
| `/persist off` | Turn persistent reasoning off, switch an owned virtual model back to physical Astra, and cancel any pending `--escalate-persistent` escalation for the current goal. |
| `/persist status` | Show ownership (`manual`, `goal`, `cli`, or `unlinked`), wire route (`codex`, `oauth`, `sk-api`, or `non-astra`), effective wire mode, renewable deadline and remaining time, effort ledger baseline/updates, and effective context thresholds. |
| `/persist deadline <D>` | Set renewable deadline duration (default `24h`, renewed when half remains, i.e., `12h` for `24h`). |
| `/persist wire auto\|disabled\|experimental` | Select encoding on the OpenAI API-key route and clear any remembered fallback. |

Executable examples:

```text
/persist on
/persist status
/persist deadline 12h
/persist wire auto
/persist wire disabled
/persist wire experimental
/persist off
```

### Ownership and escalation rules

- **`manual` ownership:** Acquired by `/persist on`, **Alt+Shift+P** (turning on), or selecting a `*-persistent` virtual model. Later goal completions, clears, or replacements leave persistent reasoning enabled.
- **`goal` ownership:** Acquired by `/goal --persistent` (when persistent mode was off) or by `--escalate-persistent` when escalation fires. Completing, clearing, or replacing the goal releases goal-owned persistent reasoning; `/goal pause` retains it.
- **`cli` ownership:** Acquired on a fresh session via `--persistent` (unless a virtual model is selected, which promotes ownership to `manual`).
- **`--escalate-persistent` exact trigger:** Starts at the current reasoning effort. On a wire-eligible model, enables goal-owned persistent reasoning only when:
  1. A mechanical verification check fails (either during `update_goal({ status: "complete" })` or at natural settlement with `lastVerifyStatus === "fail"`), **or**
  2. The goal rotates into wave 2 or later.
  Prose-only continuations in wave 1 (no `--verify` and no `--deliverable`) do not escalate. `/persist off` cancels future automatic escalation for the current goal even before the first failure.

### Wire routes and developer controls

| Route | Detection | Behavior |
| --- | --- | --- |
| `codex` (OpenAI Codex Responses) | `openai-codex-responses` on eligible model | Pins the first request effort and replays positional effort updates (including prior ordinary changes). Encodes persistent effort as `disabled`. |
| `oauth` (OpenAI Responses with ChatGPT sign-in) | `openai-responses` + OAuth on eligible model | Sets top-level `reasoning.effort` to `disabled`. Omits positional effort updates and the hosted clock. |
| `sk-api` (OpenAI Responses with API key) | `openai-responses` + API key on eligible model | Uses positional updates when supported. In `auto` mode, a correlated HTTP 400 rejecting `disabled` permits one replacement request using `reasoning.experimental.persistent.deadline` (`24h`) and a deduplicated hosted clock. |
| `non-astra` / third-party virtual routers | All other models and non-owned `pi-virtual` models | Leaves outgoing payloads untouched by default. |

Developer `<persistent_mode>` notices are spliced at stable anchor positions in the outgoing wire input; a renewal or deactivation appends a new anchored notice while leaving the leading system prompt and saved conversation clean. Previously activated windows replay their control history until reset or stale-anchor invalidation. Idle sessions that never activated persistent mode pass through byte-identically.

### Settings (`settings.json`)

Configure optional extension settings in `~/.pi/agent/settings.json` or a trusted project's `.pi/settings.json`:

1. **`piPersistent.persistentModels`:** Allowlist of additional compatible Responses models without enabling `--persistent-all-openai`. Patterns match case-insensitively against model ID, or `provider/id` when containing `/`. Matching is exact unless a single trailing `*` marks a nonempty prefix. Bare `*`, internal wildcards, multiple wildcards, and regular expressions never match. Does not enable persistent mode by itself or bypass the Responses API check.

```json
{
  "piPersistent": {
    "persistentModels": ["openai/example-model", "lab-series-*"]
  }
}
```

2. **`piPersistent.customFooter`:** Boolean (default `true`). Controls the compact Codex-style TUI footer mounted while persistent mode is active on a wire-eligible model in interactive TUI mode (line 1: cwd, git branch, session name; line 2: usage, cache, cost, context, compaction indicators, `${displayModelId} • persistent`; line 3: active goal or non-empty extension statuses). Set `false` to opt out (after editing the file, reload from the idle TUI). If another custom footer extension loads later and replaces Pi Persistent's footer, disposal marks the footer superseded until reset/reload and falls back to extension status text.

```json
{
  "piPersistent": {
    "customFooter": false
  }
}
```

3. **`compaction.modelOverrides`:** Pi looks up `compaction.modelOverrides` by the **selected** model key. If a physical Astra override differs from the persistent alias's effective reserve, Pi Persistent warns once per unchanged mismatch in the session. Configure both keys to keep thresholds identical, always keeping `reserveTokens` strictly below `contextWindow` (the `400000` example below assumes a **1M-context** Astra override; stock Astra is `272K`, where Pi defaults to `16,384`):

```json
{
  "compaction": {
    "modelOverrides": {
      "openai/gpt-6.3-astra": { "reserveTokens": 400000 },
      "openai/gpt-6.3-astra-persistent": { "reserveTokens": 400000 }
    }
  }
}
```

### Custom footer vs `/goal statusbar`

- **`piPersistent.customFooter`** (`settings.json`; run `/reload` in the idle TUI after editing) controls whether Pi Persistent replaces Pi's built-in TUI footer with the Codex-style footer while persistent reasoning is active on a wire-eligible model. When mounted, line 3 renders `footerData.getExtensionStatuses()`, so it shows the active goal alongside other non-empty extension statuses.
- **`/goal statusbar [on|off|toggle]`** toggles and persists `statusBarEnabled` (default `true`) in the session snapshot, controlling Pi Persistent's extension status entry (`ctx.ui.setStatus("pi-persistent", ...)`). Because the custom footer's line 3 reads `getExtensionStatuses()`, `/goal statusbar off` hides the goal status line there as well (leaving the custom footer's pwd, model, and usage lines intact). In the TUI when the custom footer is not mounted — e.g., `customFooter: false`, superseded footer, or wire-ineligible model — and in RPC (as a `setStatus` UI event), that status entry reports `Persistent` (or `Persistent (inactive)` on a non-wire-eligible model) and/or `Goal <status> · W<wave> · <tokens> · <time>`. Print and JSON modes ignore `setStatus`.

---

## Goals and waves

### `/goal` subcommands

Subcommands are strictly lowercase (`status`, `statusbar`, `pause`, `resume`, `clear`, `wave`). Case variants such as `/goal Status` are rejected; quote the first word or place `--` before an objective that starts with a subcommand name.

| Command | Effect |
| --- | --- |
| `/goal` or `/goal status` | Show objective, status, wave, turn counts, budget usage, checkpoint preview (up to 160 chars), latest verification summary, blocker/limit/retry info, and threshold HUD. |
| `/goal statusbar [on\|off\|toggle]` | Toggle or set the persisted extension status-line preference (`statusBarEnabled`). Default argument is `toggle`. |
| `/goal pause` | Pause an `active` or `usage_limited` goal, cancel pending starts/retries, abort goal-owned work, and preserve state for `/goal resume`. |
| `/goal resume [flags]` | Resume a paused, blocked, budget-exceeded, or usage-limited goal (starts a turn when idle; exhausted limits must be raised or cleared). |
| `/goal wave` | Request a deterministic wave rotation at the next eligible boundary on the same session and branch. |
| `/goal clear` | Remove the current goal, abort goal-owned work, and release goal-owned persistent reasoning. |
| `/goal [flags] <objective>` | Create and start a new goal. |

Executable examples:

```text
/goal status
/goal statusbar on
/goal statusbar off
/goal statusbar toggle
/goal --verify "npm test" --deliverable dist/out.json Rebuild output and pass tests
/goal pause
/goal resume --tokens 0 --wall 0 --waves 0 --wave-turns 0 --wave-context auto
/goal resume --no-waves --max-turns 12
/goal wave
/goal --replace --escalate-persistent --verify-all --verify "npm test" --verify "npm run build" Replace and finish build
/goal clear
```

### Goal statuses

A goal moves among six persisted statuses: `active`, `paused`, `blocked`, `complete`, `budget_limited`, and `usage_limited`.

To stop an `active` or `usage_limited` goal and keep it, run `/goal pause`, then `/goal status` to confirm `paused`. Interrupting a verifier after settlement can leave the goal `active` and consuming wall time even when Pi is idle.

### Goal flags and defaults

Use quotes (`"..."` or `'...'`) around values with spaces; single quotes are literal. A standalone `--` stops flag parsing. Duplicate non-repeatable flags are rejected.

| Creation flag | Default | Allowed on `/goal resume`? | Meaning & validation |
| --- | --- | :---: | --- |
| `--persistent` | Unset | No | Enable goal-owned persistent reasoning if off. Mutually exclusive with `--no-persistent` and `--escalate-persistent`. |
| `--no-persistent` | Unset | No | Do not link persistent reasoning to this goal (leaves manual settings alone). |
| `--escalate-persistent` | Off | No | Start at current effort; enable goal-owned persistent reasoning on compatible models after a failed mechanical verification or wave 2+. |
| `--replace` | Off | No | Replace an unfinished goal without interactive confirmation (required in RPC, BB, and print modes). |
| `--verify "cmd"` | `[]` | No | Repeatable. Arbitrary POSIX shell command (`sh -c`). Exit `0` passes. |
| `--verify-all` | `false` | No | Run all `--verify` commands in order even after a command failure (stops early on timeout, cancellation, or workspace-prep failure); report every failed command and keep the first failure's exit code. |
| `--verify-timeout D` | `120s` | No | Positive duration shared across pre-fingerprint, commands, deliverable checks, and post-fingerprint (capped by remaining `--wall`). |
| `--deliverable path` | `[]` | No | Repeatable. Relative path inside workspace (no `..`, NUL, drive letters, or leading/trailing spaces). Must exist as a nonempty file or directory containing at least one nonempty file; symlinks must stay confined inside the workspace. |
| `--tokens N` | Unlimited (`null`) | Yes | Positive token budget (`k` or `m` suffix allowed, decimals and optional space before suffix accepted, e.g., `250k`, `1.5m`). On `/goal resume` only, `--tokens 0` clears the token limit; on create, `--tokens 0` is rejected. Charged at non-aborted turn boundaries (includes tool turns, cache tokens, and error turns with reported usage; aborted turns are excluded). |
| `--wall D` | Unlimited (`null`) | Yes | Positive active wall-time budget (seconds, `s`, `m`, `h`, `d`; decimals allowed only when resolving to a positive safe integer of seconds, e.g. `1.5h` valid, `0.5s` invalid). `--wall 0` clears the wall limit on **both** create and resume. Pauses and extension quota waits are excluded (Pi's own in-turn retries are not paused); checked before tool calls and at turn/settlement boundaries, so an already in-flight request, tool, or Pi-internal retry can finish over budget. |
| `--waves N` | `10` | Yes | Non-negative integer (`0` = unlimited waves). Starts at wave 1. Mutually exclusive with `--no-waves`. |
| `--no-waves` | `false` | Yes | Disable automatic wave rotation (manual `/goal wave` remains available). Also allows resuming a wave-capped goal. |
| `--wave-turns N` | `0` | Yes | Non-negative integer (`0` = no turn-count rotation). Counts assistant turns, not tool calls. |
| `--max-turns N` | Alias of `--wave-turns` | Yes | Exact alias for `--wave-turns`; cannot be combined with `--wave-turns` in the same command. |
| `--wave-context auto\|N%` | `auto` | Yes | `auto` or integer `1`–`100` (optional `%` suffix) of the full context window. |
| `--no-progress N` | `3` | No | Positive integer. Blocks after `N` repeated normalized failures, repeated/empty replies, or unchanged-workspace idle text-only replies (after 1 baseline reply). |
| `--quota-waits N` | `3` | No | Non-negative integer (`0` disables extension retries). Shared across retryable quota, overload, and transient transport/stream errors. |
| `--quota-backoff D` | `60s` | No | Positive base delay for idle retries; increases linearly up to `4×` base. |
| `--mask-bytes N` | `6144` | No | Non-negative integer (`0` disables masking). Byte budget for shortened unstructured tool outputs during pursuit. |

---

## Threshold HUD and wave rotation

Both `/persist status` and `/goal status` display effective context thresholds even when no goal is active:

```text
Context 384K/1M · Wave >=510K (auto) · Pi compact >600K
```

- The wave threshold is inclusive (`>=`); Pi's compaction threshold is strict (`>`).
- Fixed percentages are authoritative; `~` marks rounded token estimates. `next model` separates a newly selected model's window from prior usage.
- Third-party virtual routers display `catalog` before a response and `observed` for a routed window (not a guarantee for the next request). `unknown` is distinct from `off`. `invalid` indicates malformed global or model-level `reserveTokens` / `keepRecentTokens` in `settings.json`.
- **`auto` context threshold:** `Math.floor(0.85 * (contextWindow - reserveTokens))` (for example `510,000` tokens on a `1,000,000`-token window with `400,000` reserved). Selected-model `compaction.modelOverrides` take precedence over global `reserveTokens`, then Pi's `16,384` default. If auto-compaction is off or the reserve leaves no positive room, `auto` falls back to `75%` of the full window. Unknown usage after compaction does not trigger a token-based wave.
- **Payload byte thresholds:** `auto` also rotates when estimated outgoing payload size reaches **44 MiB** (even when token usage is unknown after compaction, and regardless of `model.inputLimits.maxRequestBytes`). Deferred evidence replies require payload bytes below **48 MiB**. Persistent sessions without an active goal warn once per compaction window near **48 MiB**.
- **Saved goals & legacy defaults:** Existing saved goals keep their stored triggers (including v1.0.2 defaults of `15` turns and `75%`). Update them on resume with `/goal resume --wave-turns 0 --wave-context auto` (does not reset turn counts or lift exhausted budgets).
- **Last-tool-call evidence reply:** At an exact turn cap or context boundary, a successful `update_goal({ status: "complete" })` (with passing checks) or `update_goal({ status: "blocked", reason })` call that is **last** in the tool batch gets one natural reply to report evidence if headroom remains below compaction and `<48 MiB` (`status: "checkpoint"` does not defer rotation). Hard budgets and forced rotations still take precedence, and a final wave cannot exceed `--waves`.

---

## Verification, fingerprinting, masking, and privacy

- **Baseline capture:** When a new goal has `--verify` or `--deliverable`, Pi captures an initial workspace fingerprint before starting pursuit (capped at `min(5s, verifyTimeout, remainingWall)`). If baseline capture times out or is incomplete, auto-completion is disabled and the agent must explicitly call `update_goal({ status: "complete" })` (mechanical checks still must pass). Legacy v1 snapshots without a baseline keep their original completion rules.
- **Fingerprint scope & cache:** SHA-256 over Git state and dirty contents (or a sorted filesystem walk outside Git) plus explicit `--deliverable` paths even if Git-ignored. Files `>10 MiB`, walks `>20,000` entries, dirty submodules, or unreadable paths mark the fingerprint incomplete and disable verification caching (both passes and failures). External services are outside the fingerprint.
- **Output & termination:** Combined stdout/stderr across all `--verify` commands is captured in a shared `1 MiB` ring buffer (prompt error tail keeps up to 40 lines / `3,072` bytes). Cancellation and timeouts terminate the shell verifier's detached process group; Git probes terminate the direct child; filesystem checks honor deadlines between operations.
- **Masking & private logs:** Shortens top-level unstructured text observations and shell output while preserving `bash`/`powershell` structured results and skipping `read`, nested tool calls, and other structured results. Retains up to `20` leading and `35` trailing lines within `--mask-bytes` (UTF-8 safe). Full logs are written outside the workspace to `<realpath(os.tmpdir())>/pi-persistent-logs/<safeSessionId>/` (`0700` directory, `0600` files; refused if inside the workspace or permissions are unsafe). Up to `5` recent masked-log paths and a `10`-call tool-activity index (≤`1,536` bytes; tool names, call IDs, and statuses only — never arguments or output) can appear in handoffs and compaction contracts. On `session_start`, Pi Persistent attempts best-effort cleanup of other session log directories whose directory and every regular file inside are older than 7 days (not a retention guarantee). Keep secrets out of goals, commands, checkpoints, and tool outputs.
