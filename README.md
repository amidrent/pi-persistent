# pi-persistent

![Pi persistent — GPT-6.3 Astra working on an active goal in Pi’s persistent mode.](https://raw.githubusercontent.com/amidrent/pi-persistent/main/docs/assets/pi-persistent.png)

Give Pi a verifiable goal, real stopping checks, and deterministic fresh-context waves — or enable renewable persistent reasoning on compatible Astra models. Everything runs locally inside your current Pi session and budgets; it is **not** an infinite background daemon or a distributed job scheduler.

## What to choose

| Need | What to run | Models & behavior |
| --- | --- | --- |
| **Persistent reasoning only** (no goal loop) | `/persist on`, **Alt+Shift+P**, `pi --persistent`, or select a `*-persistent` virtual model | Deeper renewable reasoning (`24h` window renewed at half-life) on compatible OpenAI Responses / Codex Astra models. No autonomous continuation loop. |
| **Regular `/goal` only** (any model) | `/goal --verify "npm test" <objective>` | Session-local verify-and-continue loop, workspace fingerprinting, deliverable checks, and deterministic waves on **any** Pi model or provider. |
| **Both together** (or auto-escalate) | `/goal --persistent ...` or `/goal --escalate-persistent ...` | Combines the goal loop with goal-owned persistent reasoning on compatible models. `--escalate-persistent` starts at your current effort and escalates only after a failed mechanical check or entering wave 2+. |

## Quick start

```sh
pi install npm:pi-persistent        # install from npm (or try once: pi -e npm:pi-persistent)
```

Start Pi, or run `/reload` in an **idle** Pi TUI. Then try these commands in a project with an `npm test` script:

```text
/goal --persistent --verify "npm test" --deliverable dist/report.json Fix the report generator and rebuild the sample report
/goal status
/persist status
/goal pause
/goal resume --tokens 500k
```

To remove a goal completely (and release goal-owned persistent mode):

```text
/goal clear
```

Pi runs `--verify` commands and `--deliverable` checks at a natural stopping point. Failures feed bounded evidence into the next turn. Passing checks auto-complete a new goal only when Pi can also prove a workspace or deliverable change. **Choose checks that cover the whole objective.**

- **Inspect state:** `/goal status` (objective, wave, budgets, last check, context thresholds) and `/persist status` (ownership, wire route, deadline, effort ledger, thresholds).
- **Safely stop:** run `/goal pause`, then `/goal status` to confirm `paused`. This keeps the goal for `/goal resume`. Use `/goal clear` to remove it and release goal-owned persistent mode. Both commands cancel a deferred start without stopping unrelated work. **Esc is not a pause command.** An aborted goal turn can pause the goal, but after the turn settles, Esc can cancel passive verification and leave the goal `active` with wall time still running.
- **Resume safely:** `/goal resume` continues from idle (raise or clear any exhausted budget with `--tokens`, `--wall`, or `--waves`).

## Install

### Compatibility and boundaries

- **Minimum peer contract (`package.json`):** Pi `>=1.10.0` (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`), `typebox >=1.0.0`, and Node.js `>=22.19.0`. Zero separate runtime dependencies.
- **Verified combinations:** CI tests Node `22` and `24` with both Pi `1.10.0` and npm `latest` (verified locally on Pi `1.10.0` and `1.12.0`).
- **Host requirements:** `--verify` runs commands via POSIX `sh -c` in detached process groups (Linux/macOS; native Windows lacks POSIX `sh` and process-group signalling).
- **Model & provider boundaries:** `/goal` works with any Pi model. Persistent wire encoding applies by default to `gpt-6.3-astra` on OpenAI Responses and OpenAI Codex Responses; other compatible Responses models require opt-in via `piPersistent.persistentModels` or `--persistent-all-openai`.

### Install, try, update, and uninstall

Install from npm (indexed in the [Pi package gallery](https://pi.dev/packages)):

```sh
pi install npm:pi-persistent
```

Try for a single session without changing Pi settings:

```sh
pi -e npm:pi-persistent
```

Install from GitHub or a local checkout (add `-l` / `--local` for project-scoped `.pi/settings.json`, which Pi loads after project trust is granted):

```sh
pi install git:github.com/amidrent/pi-persistent
pi install ./pi-persistent
```

Launch Pi or run `/reload` in the idle TUI, then confirm `/persist status` and `/goal status`. If `~/.pi/agent/settings.json` restricts `enabledModels`, add `"openai/gpt-6.3-astra-persistent"` and/or `"openai-codex/gpt-6.3-astra-persistent"` so `Ctrl+P` cycling and pickers include the virtual models. While idle, the extension exposes `create_goal`; during active pursuit it also activates `get_goal` and `update_goal`. Use `/skill:goal-writer` to draft a checkable goal.

**Update:**

```sh
pi update npm:pi-persistent
# or update all configured Pi packages:
pi update --extensions
```

To pin a specific release, install `npm:pi-persistent@<version>`.

**Uninstall:** save any objective you still need, run `/goal clear` and `/persist off`, then remove the matching installed source (include `-l` if installed locally) and verify with `pi list`:

```sh
pi remove npm:pi-persistent
pi list
```

Migrating from `pi-goal 0.1.7` or rolling back a local/Git install? See [Migration from `pi-goal 0.1.7`](https://github.com/amidrent/pi-persistent/blob/main/docs/TROUBLESHOOTING.md#migrate-from-pi-goal-017).

## Persistent reasoning

Activate with `/persist on`, **Alt+Shift+P**, `pi --persistent`, or by selecting `openai/gpt-6.3-astra-persistent` or `openai-codex/gpt-6.3-astra-persistent`. Each virtual model routes strictly to its own provider's physical `gpt-6.3-astra` and syncs limits from Pi's live registry on session start (`272K` / `128K` stock; in `models.json`, prefer `modelOverrides` over `models` so custom context windows keep `128K` output and image input).

```text
/persist on
/persist deadline 8h
/persist wire auto
/persist status
/persist off
```

- **Ownership:** `/goal --persistent` enables goal-owned reasoning if off and releases it on complete, clear, or replace (pausing keeps it). Explicit `/persist on` or selecting a `*-persistent` virtual model takes manual ownership so later goal changes leave reasoning on. `/persist off` always turns it off, switches an owned virtual model back to physical Astra, and cancels future `--escalate-persistent` triggers for the current goal.
- **Renewable deadline vs `--wall`:** The persistent deadline defaults to `24h` and renews at half-life (`12h` remaining) while active. It is separate from a goal's `--wall` active wall-time budget.
- **Opting in future/other Responses models:** Add exact IDs or trailing-`*` prefixes to `~/.pi/agent/settings.json` or a trusted project `.pi/settings.json` (or pass `--persistent-all-openai`):

```json
{
  "piPersistent": { "persistentModels": ["openai/example-model", "lab-series-*"] }
}
```

- **TUI footer vs status bar:** While persistent mode is active on a wire-eligible model in the interactive TUI, Pi Persistent mounts a compact Codex-style footer. Disable it (for example alongside another custom footer extension) in `settings.json`, then run `/reload` in the idle TUI to read the change from disk:

```json
{
  "piPersistent": { "customFooter": false }
}
```

  Separately, `/goal statusbar` toggles and persists Pi's extension status line (`setStatus`, showing `Persistent` / `Persistent (inactive)` and active goal stats when no custom footer covers it).

- **Wire evidence:** On compatible routes, persistent effort is encoded as `disabled` with stable-position developer controls (plus a single automatic fallback to `experimental` on an API-key HTTP 400 rejecting `disabled`). Idle sessions and other models pass through unchanged. Release `1.0` observed HTTP 200 responses and `97.0%–99.5%` consecutive-turn prompt cache hits in authenticated Astra sessions (not a guarantee for other sessions or releases); automated tests verify serialized prefix stability offline.

See [Reference: Persistent reasoning & wire routes](https://github.com/amidrent/pi-persistent/blob/main/docs/REFERENCE.md#persistent-reasoning) for all CLI flags (`--persistent`, `--persistent-deadline`, `--persistent-wire`, `--persistent-all-openai`), pattern rules, and route-by-route wire details.

## Goals, waves, and budgets

A **wave** is a deterministic fresh-context pass inside the same Pi session and branch. Unlike Pi's `/compact` (which asks an LLM to summarize history), wave rotation resets context with zero extra LLM calls and injects a structured handoff (`<goal_contract>`, latest checkpoint note, bounded Git status, verification evidence, recent masked-log paths, and recent tool statuses). Budgets, counters, and workspace files persist across waves.

```text
/goal --tokens 250k --wall 4h --verify "npm test" --verify "npm run build" --deliverable "out/report.json" Finish the report
/goal wave
/goal resume --wall 0
```

| Flag | Default | Summary |
| --- | --- | --- |
| `--persistent`, `--no-persistent`, `--escalate-persistent` | Unset | Mutually exclusive. `--escalate-persistent` starts at current effort and enables goal-owned reasoning on compatible models after a failed mechanical verification check or entry into wave 2+. |
| `--verify "cmd"`, `--deliverable path` | None | Repeatable. Every command must exit `0` and every relative workspace deliverable must exist and be nonempty. |
| `--verify-all` | Off | Run all `--verify` commands in order even after an earlier failure; keep the first failure's exit code. |
| `--verify-timeout D` | `120s` | Shared deadline across fingerprinting, commands, and deliverable checks (capped by remaining `--wall`). |
| `--tokens N`, `--wall D` | Unlimited | Token and active wall-time budgets (pauses and extension quota waits excluded; Pi's own in-turn retries stay inside active wall time). Tokens are charged at non-aborted turn boundaries (including error turns with usage); `--wall` is checked before tool calls and at turn/settlement boundaries, so an already in-flight request, tool, or Pi-internal retry can finish over budget. Clear on `/goal resume` via `--tokens 0` or `--wall 0` (`--wall 0` also works on create). |
| `--wave-turns N` (`--max-turns`), `--wave-context auto\|N%` | `0`, `auto` | Turn-count cap (assistant turns, not tool calls) and context threshold (`auto` = 85% of `contextWindow - reserveTokens`, or 75% fallback, plus `44 MiB` payload guard). |
| `--waves N`, `--no-waves` | `10` | Starts at wave 1; `0` means unlimited waves. `--no-waves` disables auto-rotation (manual `/goal wave` still works). |
| `--no-progress N` | `3` | Blocks after repeated normalized failures, repeated/empty replies, or idle text-only replies in an unchanged workspace. |
| `--quota-waits N`, `--quota-backoff D` | `3`, `60s` | Idle retry allowance for transient provider/rate-limit errors (backoff capped at `4×` base). `0` waits disables extension retries. |
| `--mask-bytes N` | `6144` | Shortens large unstructured tool outputs during pursuit (`0` disables); full logs stored privately under `<tmpdir>/pi-persistent-logs/<sessionId>/`. |
| `--replace` | Off | Replace an unfinished goal without interactive confirmation (required in RPC, BB, and print modes). |

- **Compaction & checkpoints:** Call `update_goal({ status: "checkpoint", note })` (up to `2,048` characters) before compaction or a wave boundary. Native compaction saves an immutable `<goal_contract>` anchor for unfinished goals. To keep physical and virtual Astra compaction thresholds aligned, set both keys under `compaction.modelOverrides` — always keeping `reserveTokens` strictly below `contextWindow` (example below is for a **1M-context** Astra override; stock Astra is `272K`, where Pi defaults to `16,384`):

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

- **Completion vs blockers vs hard quota:** Without automated checks, the agent calls `update_goal({ status: "complete" })` after reviewing evidence. For missing decisions or external blockers, `update_goal({ status: "blocked", reason })` stops at settlement without running checks (fixable test/build errors are not blockers). Hard account/monthly quota exhaustion stops immediately with status `usage_limited` and no retry timer; transient rate limits, overload, and transport drops use `--quota-waits`.
- **Verification & privacy:** `--verify` executes arbitrary POSIX shell commands (`sh -c`) with your local permissions — keep checks repeatable and keep secrets out of objectives, commands, checkpoints, and logs. Masked tool logs are saved outside the workspace (`0700` dir / `0600` files, best-effort 7-day cleanup of other expired session dirs on session start), though paths can appear in goal snapshots and model context.
- **Pause before reloading:** Use `/goal pause` to stop an active goal. Wait for the current response and any compaction to finish. Run `/reload` only when the TUI is idle: Pi `1.12.0` rejects it during either operation. It is not a pause command.
- **Recover a saved goal:** After a restart, reopen the saved session. On session resume, fork, or `/tree` navigation, an `active` goal on the selected branch comes back `paused` without charging offline wall time. A successful reload also restores a saved `active` goal as `paused`, accounting for time up to the reload. Manual `/compact` requests an abort before summarizing; it is not a pause command. Check `/goal status` before continuing with `/goal resume`.
- **Standalone Pi RPC (`1.10.0`–`1.12.0`):** Send extension commands such as `/goal pause` via `prompt`; the TUI's `/reload` is not an RPC command. Raw `abort` does not cancel an already running post-settlement verification or the extension's idle retry timer. Use `/goal pause` or `/goal clear`. Closing stdin requests shutdown, not a saved pause. Deferred starts and quota retries wait for Pi's idle settlement boundary before dispatching.

Full flag tables, resume rules, wire details, and recovery procedures live in [docs/REFERENCE.md](https://github.com/amidrent/pi-persistent/blob/main/docs/REFERENCE.md) and [docs/TROUBLESHOOTING.md](https://github.com/amidrent/pi-persistent/blob/main/docs/TROUBLESHOOTING.md). See [scripts/demo/README.md](https://github.com/amidrent/pi-persistent/blob/main/scripts/demo/README.md) for the historical `v1.2.2` / Pi `1.11.0` staged terminal walkthrough.

## Benchmark (Terminal-Bench 4.1 CPU, `v1.2.2`, 10 Tasks × 4 Harnesses)

Evaluated via **Harbor `0.30.0`** on 10 official `terminal-bench/terminal-bench-cpu-only` tasks spanning `3h–24h` expert difficulty (40 verified trials, `n=1` pass@1 per cell, catalog list-price equivalents rather than billed subscription cost):

| Harness & Model | Resolved | Total Wall | Input Tokens | Cache Hit | Output Tokens | List-Price Equiv. | Failed Tasks |
| --- | :---: | ---: | ---: | ---: | ---: | ---: | --- |
| **Pi Persistent (`v1.2.2`) · `gpt-6.3-astra-persistent`** | **10/10 (100%)** | 182.6 m | **25.48 M** | 97.0% | 345.0 K | **$29.73** | — |
| Pi Vanilla (`v1.10.0`) · `gpt-6.3-astra` (`high`) | 9/10 (90%) | **127.5 m** | **16.53 M** | 97.0% | **208.6 K** | **$18.72** | `batched-eval-parity` |
| Antigravity CLI (`v1.6.1`) · `gemini-4-neon` (`xhigh`) | 9/10 (90%) | 189.0 m | 40.72 M | 94.3% | 1,348.7 K | $32.99 | `ks-solver-cpp` |
| Codex CLI (`v0.178.0`) · `gpt-6.3-astra` (`persistent`) | 8/10 (80%) | 195.7 m | 51.73 M | **98.1%** | 430.1 K | $45.29 | `wal-recovery-ordering`, `batched-eval-parity` |

- **Same model & protocol (`Pi Persistent` vs `Codex Persistent` on `gpt-6.3-astra`):** `10/10` vs `8/10`, list-price equivalent **−34.4%** (`$29.73` vs `$45.29`, lower on all 10 tasks), **2.03× fewer input tokens** (`25.48M` vs `51.73M`), and `6.7%` faster overall (`182.6 m` vs `195.7 m`).
- **Persistent vs Vanilla on Pi (`10/10` vs `9/10`):** `Pi Persistent` was the only harness to solve all 10 tasks, including `batched-eval-parity`. Across all 10 tasks, `Pi Vanilla (high)` was `30.2%` faster (`127.5 m` vs `182.6 m`) and `37.0%` cheaper (`$18.72` vs `$29.73`); across the **9 tasks `Pi Vanilla` solved**, it was `30.3%` faster (`116.7 m` vs `167.4 m`) and `38.1%` cheaper (`$16.79` vs `$27.10`) at catalog list prices. Here “faster” means less total wall time relative to the second arm in each comparison.
- **Scope note:** `n=1` pass@1 on 10 CPU-only tasks with no prompt/tool ablation, so comparisons report observed harness runs rather than single-factor causality. Peak Pi context reached `149.5K` tokens (`0` compactions below `600K`), so the runs did not exercise `>600K` compaction or wave rotation.

See [docs/BENCHMARK.md](https://github.com/amidrent/pi-persistent/blob/main/docs/BENCHMARK.md) for the full 10×4 per-task matrix, 40-trial telemetry, failure root causes, 3-task cross-model pilot, and methodology.

## Development

The contract suite targets Pi 1.10.0 (and CI also runs against npm `latest` Pi). From a fresh checkout, install the development dependencies and pinned Pi peers, then run the checks in Bash:

```bash
npm install --no-save --no-package-lock --include=dev \
  typescript@5.9.3 @types/node@22.19.19 \
  @earendil-works/pi-coding-agent@1.10.0 @earendil-works/pi-agent-core@1.10.0 \
  @earendil-works/pi-ai@1.10.0 @earendil-works/pi-tui@1.10.0 typebox@1.3.27
npm run typecheck
npm test
node --test --experimental-test-coverage dist-test/test/{controls,docs,harness-helpers,invariants,loop,masking,parse,pbt,pi-config,render,verify,wire}.test.js
npm run check
npm run test:mutants
```

The load check intentionally searches for a nonexistent model. The mutation runner checks 25 mutations in a disposable copy, requires a green baseline, and accepts a kill only when the expected assertion fails in a compiled test. The CLI and RPC tests use temporary profiles and only loopback HTTP — no hosted model credentials are required. Tests use TAP on Node 22 and 24 and probe alternate executable directories when `/tmp` is mounted `noexec`.

### CI and publishing

On pushes to `main` and pull requests, CI runs typechecking, the compiled tests (including docs-contract and RPC suites), and the extension load check on Node 22 and 24 with both Pi 1.10.0 and the latest stable Pi from npm. Only Node 22 with Pi 1.10.0 runs mutation checks and scans all tracked files for public hygiene. Every Tuesday at 06:17 UTC, CI also checks the latest Pi on both Node versions.

One-time npmjs.com setup: in the **`pi-persistent`** package settings, add a GitHub Actions trusted publisher with repository **`amidrent/pi-persistent`**, workflow filename **`release.yml`**, environment **(none)**. No registry token is needed.

**Publishing a GitHub Release triggers npm publication.** The `verify` job checks the release tag against `v<package version>` and the event commit, runs the checks, and rejects worktree changes. Only the separate `publish` job has OIDC write access: it checks out the verified commit afresh, checks Node 24's npm version (`>=11.5.1`), audits the package file list (excluding `docs/` and `test/`), and publishes with provenance.

MIT licensed. See [LICENSE](LICENSE).
