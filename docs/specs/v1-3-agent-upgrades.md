# pi-persistent v1.3.0 — Agent Mode Upgrades & Canonical Audit Fixes

**Base branch:** `origin/main` (`82944e2`, `v1.2.3`)
**PR branch:** `feat/v1-3-agent-upgrades`
**Constraints:** Zero runtime dependencies (`package.json` `dependencies: {}`), 100% backward compatibility with `v1.2.x` version-1 persisted snapshots (all new `GoalState` fields MUST be optional and validated with `missingOr(...)`), zero weakening of existing tests or mutants, all checks green (`npm run typecheck && npm test && npm run check && npm run test:mutants`).

## Atomic Tickets

Execute strictly in order on `feat/v1-3-agent-upgrades`. Each ticket must pass its `verifyCmd` and be committed cleanly before starting the next. Never push to remote.

### Ticket 1 — Canonical Audit Fixes, TTL Log Cleanup & Scratch-File Hygiene
- **Changes:**
  1. **Sync `timeUsedSeconds` on state transitions (`src/state/store.ts`):**
     - Inside `SessionState.transition(status, now)`, after `goal.wallPausedAccumMs = activeWallMs(goal, now)`, set `goal.timeUsedSeconds = Math.floor(goal.wallPausedAccumMs / 1000);` so `get_goal` and persisted snapshots never carry stale `timeUsedSeconds` after pause, block, budget limit, usage limit, or completion.
  2. **Safe best-effort TTL cleanup for masked logs (`src/masking/mask.ts`, `src/harness/loop.ts`):**
     - Add `pruneOldMaskedLogs(location: { cwd: string; sessionId: string }, maxAgeMs = 7 * 86_400_000, now = Date.now()): number` in `src/masking/mask.ts`.
     - Behavior: resolve `root = path.join(realpathSync(os.tmpdir()), "pi-persistent-logs")`. Abort silently (return `0`) if `root` does not exist, is inside `realpathSync(location.cwd)`, is a symlink, is group/world-writable (`mode & 0o022`), or is not owned by `process.getuid()` (when available).
     - Compute `currentSafeId` with the exact same logic as `saveLog`. For each entry in `readdirSync(root)` (skipping `currentSafeId`): `lstatSync` the child; only remove directories owned by current UID (non-symlink, not group/world-writable) whose own `mtimeMs < now - maxAgeMs` AND every direct child entry inside also has `mtimeMs < now - maxAgeMs` (never follow symlinks, skip unexpected subdirectories). Remove safely with `rmSync(dir, { recursive: true, force: true })` inside `try/catch` and never throw.
     - Invoke `pruneOldMaskedLogs({ cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() })` once on `session_start` in `src/harness/loop.ts` (never in `restore(..., "tree")`).
  3. **Workspace scratch-file hygiene reminder (`src/harness/prompts.ts`, `skills/goal-writer/SKILL.md`):**
     - In `renderCompactGoalContract()` (`src/harness/prompts.ts`), add one concise sentence: `"Before calling update_goal with status complete, check git status and remove any temporary or scratch files you created."`
     - Mirror this rule concisely in `skills/goal-writer/SKILL.md`.
  4. **Forward-compatible `waitForIdle` guard (`src/harness/commands.ts`):**
     - In `bindGoalCommand`, keep the existing `waitForQuotaIdle` behavior intact, and allow `loop.waitForQuotaIdle(ctx?)` to prefer a direct `waitForIdle()` method on `ctx` if Pi exposes one in future versions before falling back to the command self-dispatch shim.
  5. **README coverage command fix (`README.md`):**
     - Include `harness-helpers` in the manual `--experimental-test-coverage` brace list on line 221.
- **AllowedPaths:** `src/state/store.ts`, `src/masking/mask.ts`, `src/harness/loop.ts`, `src/harness/prompts.ts`, `src/harness/commands.ts`, `skills/goal-writer/SKILL.md`, `README.md`, `test/masking.test.ts`, `test/parse.test.ts`, `test/loop.test.ts`
- **VerifyCmd:** `npm run typecheck && npm test && npm run check && npm run test:mutants`

### Ticket 2 — Adaptive Escalation: `/goal --escalate-persistent`
- **Problem:** Benchmarks (`docs/BENCHMARK.md`) show `Pi Vanilla (high)` solves 9/10 tasks 30% faster and 37% cheaper than `Pi Persistent`, while `Pi Persistent` achieves 10/10 on subtle/hard tasks. `WireAdapter`'s positional `EffortLedger` already supports switching `high → disabled` mid-conversation with prompt-cache preservation.
- **Contract:**
  1. **Flag & parsing (`src/state/parse.ts`, `src/types.ts`, `src/state/store.ts`):**
     - Add boolean flag `--escalate-persistent` to `/goal` creation flags (mutually exclusive with `--persistent` and `--no-persistent` via the same conflict key `"persistent"`).
     - Add optional `escalatePersistent?: boolean` to `GoalRequest` / `GoalConfig` / `GoalState`.
     - Validate `escalatePersistent: missingOr(flag)` in `store.ts` `goalFields` (100% backward compatible with v1.2.x snapshots). Default omitted/false.
     - On `SessionState.create(request, ...)`: `--escalate-persistent` does **not** immediately enable persistent mode. It sets `goal.escalatePersistent = true` when requested.
  2. **Deterministic mid-conversation escalation (`src/harness/loop.ts`, `src/harness/tools.ts`):**
     - Add a single helper on `GoalLoop` (e.g., `escalateToPersistent(ctx: Ctx, goal: GoalState, reason: string): boolean`):
       - Only fires when `goal.status === "active"`, `goal.escalatePersistent === true`, and `!this.state.persistent.enabled`.
       - Also requires `resolveRoute({ model: ctx.model, modelRegistry: ctx.modelRegistry, thinkingLevel: "off" }, this.wire.allOpenAI) !== undefined` (do not flip persistent on for wire-ineligible models where it would be a no-op/inactive noise; wait — OR should it still link persistent like `--persistent`? Check: `--persistent` enables `persistent` with origin `"goal"` and shows `Persistent (inactive)` on non-Astra models; matching `--persistent` semantics keeps invariants identical: `persistent.origin === "goal"` iff `goal.persistentLinked === true`! Follow exact `setPersistent("goal")` invariant so `validSnapshot` never fails!).
       - Calls `this.state.setPersistent("goal")`, sets `this.isolatedWireGoalId = null`, calls `this.warnOverrideMismatch(ctx)`, `this.refreshStatusBar(ctx)`, and notifies `ctx.ui.notify(\`Escalated goal to persistent reasoning (${reason}).\`, "info")`.
       - **Never** overrides manual `/persist on` or manual `/persist off`? Wait: if persistent was already enabled manually (`origin: "manual"` or `"cli"`), `!this.state.persistent.enabled` is false so manual ownership stays untouched! If user explicitly runs `/persist off` during the goal, clear `goal.escalatePersistent = false` (or `setPersistent(null)` clears `escalatePersistent` on active goal) so an explicit manual `/persist off` is respected and never re-escalated behind the user's back!
     - **Escalation triggers:**
       a. First failed verification in `verify()` (`!result.passed`) or rejected `update_goal({ status: "complete" })` in `tools.ts` (`!result.passed`, before `persist(ctx)`).
       b. Wave rotation in `rotate()` when advancing to Wave 2+ (before creating the compaction draft & snapshot so the wave handoff persists the escalated state!).
     - Because `WireAdapter.prepare` activates positional `configuration_update` (`disabled`) + `<persistent_mode>` developer notice without resetting `EffortLedger`, the next turn keeps the prompt cache prefix intact!
  3. **UI & Docs (`src/ui/render.ts`, `README.md`, `skills/goal-writer/SKILL.md`):**
     - Update `/goal` argument completions in `src/harness/commands.ts` to include `--escalate-persistent `.
     - Document `--escalate-persistent` in `README.md` and `skills/goal-writer/SKILL.md`.
- **AllowedPaths:** `src/types.ts`, `src/state/parse.ts`, `src/state/store.ts`, `src/harness/host.ts`, `src/harness/commands.ts`, `src/harness/tools.ts`, `src/harness/loop.ts`, `src/ui/render.ts`, `skills/goal-writer/SKILL.md`, `README.md`, `test/parse.test.ts`, `test/loop.test.ts`, `test/wire.test.ts`, `test/rpc-integration.test.ts`
- **VerifyCmd:** `npm run typecheck && npm test && npm run check && npm run test:mutants`

### Ticket 3 — Managed Cross-Wave Memory: `update_goal({ status: "checkpoint", note })`
- **Problem:** Wave handoffs currently rely on `lastVisibleResponse.slice(-3000)`, which loses ruled-out hypotheses and multi-step plans when the final turn before rotation has a short text message.
- **Contract:**
  1. **State (`src/types.ts`, `src/state/store.ts`):**
     - Add optional `handoffNote?: string | null` to `GoalState`.
     - Validate `handoffNote: missingOr(nullableText)` in `store.ts` `goalFields` (100% backward compatible with v1.2.x snapshots; never exceed 2048 chars when written).
  2. **Tool (`src/harness/tools.ts`):**
     - Extend `update_goal` `status` enum to `["complete", "blocked", "checkpoint"]` and add optional `note: Type.Optional(Type.String({ description: "Required when status is checkpoint: concise summary of proven progress, ruled-out hypotheses, and next steps for compaction or wave handoffs." }))`.
     - When `status === "checkpoint"`:
       - Require active goal, non-aborted signal, within hard budget (`!hardLimit(goal)`).
       - Validate `note` is a nonempty trimmed string without NUL bytes; cap at `2048` chars (`note.slice(0, 2048)`).
       - Set `goal.handoffNote = trimmed.slice(0, 2048); goal.updatedAt = Date.now();` and `loop.persist(ctx)`.
       - Do **NOT** clear `verifiedCompleteGen`, do **NOT** clear/set `pendingBlock`, and do **NOT** trigger completion or blocking.
       - Return `reply("Checkpoint saved for compaction and wave handoffs.")`.
     - Also ensure `endsWithGoalUpdate` in `src/harness/context-anchor.ts` continues to only allow deferred reply when `hasPendingReply(goal)` is true (which only checks `verifiedCompleteGen` and `hasPendingBlock`, so a `checkpoint` call naturally does NOT falsely defer a due wave!).
  3. **Propagation (`src/harness/prompts.ts`, `src/ui/render.ts`, `README.md`, `skills/goal-writer/SKILL.md`):**
     - Include `handoffNote: goal.handoffNote || undefined` in `renderCompactGoalContract()` JSON data (so it automatically flows into both native compaction `<goal_contract>` and `waveHandoff()`).
     - Show a compact truncated `Checkpoint · ...` line in `describeGoal()` (`src/ui/render.ts`) when `goal.handoffNote` is present.
     - Add one sentence to `<goal_contract>` and `skills/goal-writer/SKILL.md` guiding the agent to record proven facts, ruled-out hypotheses, and remaining steps with `update_goal({ status: "checkpoint", note })` on long tasks.
     - Update `README.md`.
  4. **Tests:** Unit tests in `test/parse.test.ts` (snapshot round-trip + backward compat), `test/loop.test.ts`, `test/render.test.ts`, and real Pi RPC verification in `test/rpc-integration.test.ts` proving `handoffNote` survives compaction & wave handoff into Wave 2.
- **AllowedPaths:** `src/types.ts`, `src/state/store.ts`, `src/harness/tools.ts`, `src/harness/prompts.ts`, `src/ui/render.ts`, `skills/goal-writer/SKILL.md`, `README.md`, `test/parse.test.ts`, `test/loop.test.ts`, `test/render.test.ts`, `test/rpc-integration.test.ts`
- **VerifyCmd:** `npm run typecheck && npm test && npm run check && npm run test:mutants`

### Ticket 4 — `--verify-all`, Configurable Model Eligibility (`piPersistent.persistentModels`), and Expanded Mutants (25/25)
- **Contract:**
  1. **`--verify-all` flag (`src/types.ts`, `src/state/parse.ts`, `src/state/store.ts`, `src/verify/runner.ts`, `src/harness/commands.ts`):**
     - Add optional `verifyAll?: boolean` to `VerificationConfig` (`missingOr(flag)` in `store.ts`, boolean flag `--verify-all` in `parse.ts`, completion entry in `commands.ts`).
     - In `src/verify/runner.ts`: default (`!config.verifyAll`) preserves exact fail-fast behavior. When `config.verifyAll === true`: iterate through all `config.verifyCmds` unless `result.timedOut || result.cancelled || result.cleanupErr`. Record the first `failedCommandIndex`/`failedCommand`, preserve a non-zero `exitCode` across subsequent passing commands, and join all failed command summaries (`\n`) plus keep all captured output in the shared ring buffer so the agent sees every independent failure in one verification pass.
     - Ensure `reuse()` cache semantics and `deliverables` checks remain intact.
  2. **Future-proof model eligibility (`src/state/pi-config.ts`, `src/model-layer/wire.ts`, `src/harness/loop.ts`, `src/harness/commands.ts`):**
     - Add `resolvePersistentModelPatterns(settings: unknown): string[]` in `src/state/pi-config.ts` reading optional `settings.piPersistent.persistentModels` (array of non-empty trimmed strings, ignoring invalid entries).
     - Add `matchesPersistentModel(model: Pick<Model<Api>, "provider" | "id">, patterns: readonly string[]): boolean` supporting exact `id` (`"gpt-6.4-astra"`), exact `provider/id` (`"openai/gpt-6.4-astra"`), or simple trailing wildcard `*` prefix (`"gpt-6.*"` or `"openai/gpt-7*"`) — **no user-supplied regex** (zero ReDoS risk).
     - In `resolveRoute(ctx, allOpenAI, extraPatterns)` (`src/model-layer/wire.ts`): allow Responses models matching either the built-in Astra regex `/^gpt-6\.3-astra(?:$|[-:])/i` OR `matchesPersistentModel(model, extraPatterns)` (in addition to `allOpenAI`). Pass `resolvePersistentModelPatterns(pi.getSettings?.())` wherever `resolveRoute` is called (`loop.ts`, `commands.ts`).
     - Document `piPersistent.persistentModels` and `--verify-all` in `README.md`.
  3. **Expanded mutation suite (`scripts/verify-mutants.mjs`):**
     - Keep all existing `M1`–`M21` intact and add 4 new mutants (`M22`–`M25`, total `25/25`):
       - `M22` (`src/harness/errors.ts`): breaking `isHardQuotaExhaustion` so monthly quota errors fail to stop immediately.
       - `M23` (`src/verify/runner.ts`): breaking `stalePass` re-check when workspace mutates during a cached pass.
       - `M24` (`src/state/store.ts`): removing `goal.timeUsedSeconds` sync in `SessionState.transition()`.
       - `M25` (`src/harness/loop.ts`): disabling `--escalate-persistent` auto-escalation trigger.
     - Update mutation count stated in `README.md` (`21` → `25`).
- **AllowedPaths:** `src/types.ts`, `src/state/parse.ts`, `src/state/pi-config.ts`, `src/state/store.ts`, `src/model-layer/wire.ts`, `src/verify/runner.ts`, `src/harness/commands.ts`, `src/harness/loop.ts`, `scripts/verify-mutants.mjs`, `README.md`, `test/parse.test.ts`, `test/pi-config.test.ts`, `test/wire.test.ts`, `test/verify.test.ts`, `test/loop.test.ts`, `test/rpc-integration.test.ts`
- **VerifyCmd:** `npm run typecheck && npm test && npm run check && npm run test:mutants`

## Acceptance Criteria
1. All 4 tickets committed cleanly on `feat/v1-3-agent-upgrades` within their `AllowedPaths`.
2. `npm run typecheck`, `npm test` (`0` fail, `0` skipped), `npm run check`, and `npm run test:mutants` (`25/25` killed) all exit 0 on HEAD.
3. Cross-family Blind L2 Code Review (`Claude Opus 5.5` + `Gemini 4 Neon`) returns `APPROVE` with `0` unresolved P0/P1 findings.
4. `git diff --check origin/main...HEAD` clean, 0 secrets/PII, 0 runtime dependencies, `package.json` version remains `1.2.3` until explicit release approval.

## Rollback Plan
- All work lives on `feat/v1-3-agent-upgrades`. Closing the PR or reverting any commit restores `v1.2.3` (`82944e2`) with zero snapshot migration required.
