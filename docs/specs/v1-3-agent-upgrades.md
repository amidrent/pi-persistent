# pi-persistent v1.3.0 — Agent Mode Upgrades & Canonical Audit Fixes

**Base branch:** `origin/main` (`82944e2`, `v1.2.3`)
**PR branch:** `feat/v1-3-agent-upgrades`
**Spec review:** Resolved all 10 P0/P1 spec-review findings below before implementation.
**Constraints:** Zero runtime dependencies (`package.json` `dependencies: {}`), 100% backward compatibility with `v1.2.x` version-1 persisted snapshots (all new `GoalState` fields MUST be optional, omitted when unset, and validated with `missingOr(...)`), zero weakening of existing tests or mutants, exact preservation of `M1`–`M21` edit sites in `scripts/verify-mutants.mjs`, all checks green (`npm run typecheck && npm test && npm run check && npm run test:mutants`).

## Critical Existing Mutant Sites (Do Not Break)
Keep these exact edit sites in `scripts/verify-mutants.mjs` (`source.split(from).length === 2`) intact:
- `M1` (`src/harness/tools.ts`): single occurrence of `if (mechanical(goal)) {`
- `M5` (`src/harness/loop.ts`): `details: { source: WAVE_SOURCE, version: 1, snapshot: this.state.snapshot() },`
- `M8` (`src/masking/mask.ts`): `return event.structuredContent === undefined ? { content } : { content, structuredContent: event.structuredContent };`
- `M9` (`src/harness/loop.ts`): adjacent `afterCheck` + `if (result === "complete") { ... }` lines — never insert code between them
- `M10` (`src/harness/loop.ts`): `result.passed && !hasProvenWorkspaceChange(goal, result)`
- `M13` (`src/harness/loop.ts`): `private retryRateLimit(at: AtBoundary, goal: GoalState): BoundaryResult {\n    this.state.transition("usage_limited");`
- `M19` (`src/state/store.ts`): `const paused = reason !== "new" && this.goal?.status === "active";`
- `M20` (`src/state/pi-config.ts`): `return !(isRecord(settings) && isRecord(settings.piPersistent) && settings.piPersistent.customFooter === false);` (do NOT refactor into a shared helper)
- `M21` (`src/harness/loop.ts`): `} else if (!shouldMount && this.customFooterToken !== null) {` (keep `const wireEligible` in scope in `refreshStatusBar`)

## Atomic Tickets

Execute strictly in order on `feat/v1-3-agent-upgrades`. Each ticket must pass its `verifyCmd` and be committed cleanly before starting the next. Never push to remote.

### Ticket 1 — Canonical Audit Fixes, TTL Log Cleanup & Scratch-File Hygiene
- **Changes:**
  1. **Sync `timeUsedSeconds` on state transitions (`src/state/store.ts`):**
     - Inside `SessionState.transition(status, now)`, after `goal.wallPausedAccumMs = activeWallMs(goal, now)`, set `goal.timeUsedSeconds = Math.floor(goal.wallPausedAccumMs / 1000);` so `get_goal` and persisted snapshots never carry stale `timeUsedSeconds` after pause, block, budget limit, usage limit, or completion.
  2. **Safe best-effort TTL cleanup for masked logs (`src/masking/mask.ts`, `src/harness/loop.ts`):**
     - Add `pruneOldMaskedLogs(location: { cwd: string; sessionId: string }, options?: { maxAgeMs?: number; now?: number; rootDir?: string }): number` in `src/masking/mask.ts` (default `maxAgeMs = 7 * 86_400_000`, `now = Date.now()`, `rootDir = path.join(realpathSync(os.tmpdir()), "pi-persistent-logs")`).
     - Wrap entire function in `try/catch` returning `0` (never throws).
     - Safety checks on `root`: return `0` if `root` does not exist, is inside workspace using `saveLog`'s exact check (`relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)` — NOT `deliverables.ts:insideWorkspace`), is a symlink (`!stat.isDirectory()` via `lstatSync`), is group/world-writable (`stat.mode & 0o022`), or not owned by `process.getuid()` (when available).
     - Compute `currentSafeId` with the exact same helper as `saveLog`. For each entry in `readdirSync(root)` (skipping `currentSafeId`): `lstatSync` the child directory; require non-symlink directory, not group/world-writable, owned by `process.getuid()`, `mtimeMs < cutoff`. Inspect every direct child inside that session directory via `lstatSync`: require EVERY child to be a regular file (`isFile()`) with `mtimeMs < cutoff` (if ANY child is a symlink, subdirectory, non-file, or newer than `cutoff`, skip the entire session directory). Remove eligible directories with `rmSync(dir, { recursive: true, force: true })` inside `try/catch`.
     - Invoke `pruneOldMaskedLogs({ cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId() })` once on `session_start` in `src/harness/loop.ts` (never in `restore(..., "tree")`).
     - **Parallel test safety:** Tests creating aged log fixtures MUST use an isolated per-test `rootDir` (or per-test `TMPDIR`) so concurrent `npm test` files never prune fixtures mid-test.
  3. **Workspace scratch-file hygiene reminder (`src/harness/prompts.ts`, `skills/goal-writer/SKILL.md`):**
     - In `renderCompactGoalContract()` (`src/harness/prompts.ts`), add one concise sentence: `"Before calling update_goal with status complete, check git status and remove any temporary or scratch files you created."`
     - Mirror this rule concisely in `skills/goal-writer/SKILL.md`.
  4. **Forward-compatible `waitForIdle` guard (`src/harness/host.ts`, `src/harness/commands.ts`, `src/harness/loop.ts`):**
     - Update `waitForQuotaIdle?: (ctx?: ExtensionContext) => Promise<void> | undefined` in `host.ts`, `loop.ts`, and `commands.ts`.
     - In `bindGoalCommand`, if `ctx` directly exposes a `waitForIdle` function, invoke it as a method on `ctx` (`(ctx as { waitForIdle?: () => Promise<void> }).waitForIdle()`), otherwise fall back to the existing command self-dispatch shim.
     - Pass `ctx` at both call sites in `src/harness/loop.ts` (`retryRateLimit` and `yieldToInput`).
  5. **README coverage command fix (`README.md`):**
     - Include `harness-helpers` in the manual `--experimental-test-coverage` brace list on line 221.
- **AllowedPaths:** `src/state/store.ts`, `src/masking/mask.ts`, `src/harness/host.ts`, `src/harness/loop.ts`, `src/harness/prompts.ts`, `src/harness/commands.ts`, `skills/goal-writer/SKILL.md`, `README.md`, `test/masking.test.ts`, `test/parse.test.ts`, `test/loop.test.ts`
- **VerifyCmd:** `npm run typecheck && npm test && npm run check && npm run test:mutants`

### Ticket 2 — Adaptive Escalation: `/goal --escalate-persistent`
- **Contract:**
  1. **Flag & parsing (`src/state/parse.ts`, `src/types.ts`, `src/state/store.ts`):**
     - Add `"escalate-persistent"` to `booleanFlags` in `src/state/parse.ts`.
     - Map conflict key for `"escalate-persistent"` explicitly to `"persistent"` in `flagHandler()` so `--escalate-persistent` is mutually exclusive with `--persistent` and `--no-persistent`.
     - Add optional `escalatePersistent?: boolean` to `GoalRequest` / `GoalConfig` / `GoalState`.
     - Validate `escalatePersistent: missingOr(flag)` in `store.ts` `goalFields` (100% backward compatible; omit when false/unset — never set `escalatePersistent: false` on ordinary goals).
     - In `SessionState.create(request, ...)`: `--escalate-persistent` does NOT immediately enable persistent mode; copy `escalatePersistent: true` onto `goal` only when requested (`request.escalatePersistent === true || request.config.escalatePersistent === true`).
     - In `SessionState.setPersistent(origin, now)`: if `origin === null && this.goal?.escalatePersistent`, set `this.goal.escalatePersistent = false` so an explicit `/persist off` stops future auto-escalation without touching ordinary goals where `escalatePersistent` is `undefined`.
  2. **Deterministic mid-conversation escalation (`src/harness/host.ts`, `src/harness/loop.ts`, `src/harness/tools.ts`):**
     - Add `escalateToPersistent(ctx: ExtensionContext, goal: GoalState, reason: string): boolean` on `LoopHost` and `GoalLoop`:
       - Fires ONLY when `goal.status === "active"`, `goal.escalatePersistent === true`, `!this.state.persistent.enabled`, AND `resolveRoute({ model: ctx.model, modelRegistry: ctx.modelRegistry, thinkingLevel: "off" }, this.wire.allOpenAI) !== undefined` (do not flip persistent on for wire-ineligible models).
       - Calls `this.state.setPersistent("goal")` (preserves `validSnapshot` invariant `!!goal?.persistentLinked === (persistent.origin === "goal")` and does NOT bump `goalGeneration`), sets `this.isolatedWireGoalId = null`, calls `this.warnOverrideMismatch(ctx)`, `this.refreshStatusBar(ctx)`, notifies `ctx.ui.notify(\`Escalated goal to persistent reasoning (${reason}).\`, "info")`, and returns `true`.
       - If persistent was already enabled manually (`origin: "manual"` or `"cli"`), `!this.state.persistent.enabled` is false so manual ownership stays untouched.
     - **Exact escalation call sites (strictly ordered for persistence & invariants):**
       a. **`tools.ts` (`requestCompletion`):** on `!result.passed`, call `loop.escalateToPersistent(ctx, goal, "verification failed")` **before** `loop.persist(ctx)`.
       b. **`loop.ts` (`afterAudit`):** right **before** `return this.continueGoal(at)` (AFTER `afterCheck`, `result === "complete"` [preserving M9!], `waveBudgetExhausted`, `noProgressStreak`, and `idleProseStreak` checks!), if `goal.lastVerifyStatus === "fail"`, call `this.escalateToPersistent(at.ctx, goal, "verification failed")` (naturally skips `unprovenPass` where `lastVerifyStatus === null`, and `continueGoal()` persists via `decisionEntries(at)` + `sync(ctx)`).
       c. **`loop.ts` (`rotate`):** **after** `await this.operation(waveHandoff)`, `if (exhausted) return this.limit(...)`, and `goal.currentWave++`, and **before** constructing `compaction` (`snapshot: this.state.snapshot()` [preserving M5!]), if `goal.currentWave >= 2`, call `this.escalateToPersistent(ctx, goal, \`wave ${goal.currentWave}\`)`.
  3. **Completions, Docs & Tests:**
     - Add `--escalate-persistent ` to `/goal` completions in `src/harness/commands.ts`.
     - Document `--escalate-persistent` in `README.md` and `skills/goal-writer/SKILL.md`.
     - Add thorough tests in `test/parse.test.ts`, `test/loop.test.ts`, `test/wire.test.ts`, and a real Pi RPC test in `test/rpc-integration.test.ts` proving Turn 1 runs in ordinary `high`, verify fails, Turn 2 escalates mid-conversation to `disabled` via positional `configuration_update` while keeping `EffortLedger` baseline intact.
- **AllowedPaths:** `src/types.ts`, `src/state/parse.ts`, `src/state/store.ts`, `src/harness/host.ts`, `src/harness/commands.ts`, `src/harness/tools.ts`, `src/harness/loop.ts`, `src/ui/render.ts`, `skills/goal-writer/SKILL.md`, `README.md`, `test/parse.test.ts`, `test/loop.test.ts`, `test/wire.test.ts`, `test/rpc-integration.test.ts`
- **VerifyCmd:** `npm run typecheck && npm test && npm run check && npm run test:mutants`

### Ticket 3 — Managed Cross-Wave Memory: `update_goal({ status: "checkpoint", note })`
- **Contract:**
  1. **State (`src/types.ts`, `src/state/store.ts`):**
     - Add optional `handoffNote?: string | null` to `GoalState`.
     - Validate `handoffNote: missingOr(nullableText)` in `store.ts` `goalFields` (omit when unset; 100% backward compatible with v1.2.x snapshots).
  2. **Tool (`src/harness/tools.ts`):**
     - Extend `update_goal` `status` enum to `["complete", "blocked", "checkpoint"]` and add optional `note: Type.Optional(Type.String({ description: "Required when status is checkpoint: concise summary of proven progress, ruled-out hypotheses, and next steps for compaction or wave handoffs." }))`.
     - In `execute`: handle `if (params.status === "checkpoint") return requestCheckpoint(loop, ctx, params.note, signal);` **before** `loop.clearPendingBlock()`.
     - `requestCheckpoint`: require active goal, non-aborted signal, `!hardLimit(goal)`, nonempty trimmed string `note` without NUL bytes; set `goal.handoffNote = trimmed.slice(0, 2048); goal.updatedAt = Date.now();`, call `loop.persist(ctx)`, return `reply("Checkpoint saved for compaction and wave handoffs.")`. Never clear `verifiedCompleteGen`, `verifiedCompleteFp`, or `pendingBlock`.
  3. **Propagation & UI (`src/harness/prompts.ts`, `src/ui/render.ts`, `README.md`, `skills/goal-writer/SKILL.md`):**
     - In `renderCompactGoalContract()` (`src/harness/prompts.ts`): include `handoffNote: goal.handoffNote?.slice(0, 2048) || undefined` in the JSON payload.
     - Add 1 concise sentence to `<goal_contract>` and `skills/goal-writer/SKILL.md` explaining when to use `update_goal({ status: "checkpoint", note })`.
     - In `describeGoal()` (`src/ui/render.ts`): when `g.handoffNote` is present and `readable(g.handoffNote)` is nonempty, include `Checkpoint · ${truncated}` (truncate to <=160 chars with `…` when longer), keeping all existing output unchanged when unset.
     - Update `README.md`.
  4. **Tests:**
     - Update existing schema assertion in `test/loop.test.ts` (around line 641) for `status` enum `["complete", "blocked", "checkpoint"]` and `note`.
     - Add tests in `test/parse.test.ts` (snapshot round-trip + v1.2.x backward compat), `test/loop.test.ts`, `test/render.test.ts`, and verify `handoffNote` survival across wave rotation in `test/rpc-integration.test.ts`.
- **AllowedPaths:** `src/types.ts`, `src/state/store.ts`, `src/harness/tools.ts`, `src/harness/prompts.ts`, `src/ui/render.ts`, `skills/goal-writer/SKILL.md`, `README.md`, `test/parse.test.ts`, `test/loop.test.ts`, `test/render.test.ts`, `test/rpc-integration.test.ts`
- **VerifyCmd:** `npm run typecheck && npm test && npm run check && npm run test:mutants`

### Ticket 4 — `--verify-all`, Configurable Model Eligibility (`piPersistent.persistentModels`), and Expanded Mutants (25/25)
- **Contract:**
  1. **`--verify-all` flag (`src/types.ts`, `src/state/parse.ts`, `src/state/store.ts`, `src/verify/runner.ts`, `src/harness/commands.ts`):**
     - Add optional `verifyAll?: boolean` to `VerificationConfig` (`missingOr(flag)` in `store.ts`, `"verify-all"` in `booleanFlags` in `parse.ts`, completion entry in `commands.ts`).
     - In `src/verify/runner.ts`: use a **fresh per-command outcome object** `{ exitCode: number; signal: NodeJS.Signals | null; spawnError: string | null; timedOut: boolean; cancelled: boolean; cleanupErr: string | null }` inside `supervise()` + `commandFailure()`.
       - Always propagate fatal interrupts (`timedOut`, `cancelled`, `cleanupErr`) onto `result`.
       - On command failure: record `failedCommandIndex`, `failedCommand`, `exitCode`, `signal`, `spawnError` onto `result` ONLY for the **first** failure (`result.failedCommandIndex === null`), and append each failed command summary line onto `result.summary` joined by `\n`.
       - In `check()`: break out of `for (const [index, cmd] of config.verifyCmds.entries())` only when `!ok && (!config.verifyAll || result.timedOut || result.cancelled || result.cleanupErr)`.
       - In `finalize()`: only set `result.exitCode = 127` for `result.spawnError` when `result.exitCode === 0` (so command 1's exit code is preserved when a later command fails to spawn).
  2. **Future-proof model eligibility (`src/state/pi-config.ts`, `src/model-layer/wire.ts`, `src/harness/loop.ts`, `src/harness/commands.ts`):**
     - Add `resolvePersistentModelPatterns(settings: unknown): string[]` in `src/state/pi-config.ts` reading `settings.piPersistent.persistentModels` (keep `resolveCustomFooterEnabled` verbatim for `M20`!). Filter to trimmed nonempty strings without NUL bytes; ignore invalid entries.
     - Add `matchesPersistentModel(model: Pick<Model<Api>, "provider" | "id">, patterns: readonly string[]): boolean`:
       - Case-insensitive comparison.
       - Reject bare `"*"` (`prefix === ""`) and any pattern containing `*` anywhere other than a single trailing `*` (zero ReDoS).
       - If pattern contains `/`, match against `${model.provider}/${model.id}`; otherwise match against `model.id`.
     - Update `resolveRoute(ctx: ModelContext, allOpenAI = false, extraPatterns: readonly string[] = [])` in `src/model-layer/wire.ts`: keep the Responses API check (`openai-responses` / `openai-codex-responses`) FIRST, then allow if `allOpenAI || /^gpt-6\.3-astra(?:$|[-:])/i.test(model.id) || matchesPersistentModel(model, extraPatterns)`.
     - Thread `extraPatterns: readonly string[] = []` into `WireAdapter.prepare(payload, ctx, persistent, now = Date.now(), extraPatterns: readonly string[] = [])` -> `routeFor()` (keep `now = Date.now()` as param 4 so existing callers stay compatible!).
     - Pass `resolvePersistentModelPatterns(this.pi.getSettings?.())` at EVERY `resolveRoute` and `wire.prepare` call site (`loop.ts`: `effectivePersistentActive`, `refreshStatusBar`, `escalateToPersistent`, `prepareRequest`; `commands.ts`: `routeName`).
     - Document `--verify-all` and `piPersistent.persistentModels` in `README.md`.
  3. **Expanded mutation suite (`scripts/verify-mutants.mjs`):**
     - Keep `M1`–`M21` intact and add 4 new mutants (`M22`–`M25`, total `25/25`, ensuring `tsc` passes with `noUnusedLocals` & `noUnusedParameters`, and each mutant fails **exactly 1** uniquely-prefixed test with `ERR_ASSERTION`):
       - `M22` (`src/harness/errors.ts`): `return Boolean(0) && hardQuotaErrors.some(pattern => pattern.test(text));`
       - `M23` (`src/verify/runner.ts`): `if (stalePass(result) && Boolean(0)) {` + add a deterministic `stalePass` regression test in `test/verify.test.ts` using `createExecutableShim(t, "git", ...)` that mutates a workspace file during the post-reuse fingerprint probe so `postFp.fp !== preFp.fp` forces a rerun.
       - `M24` (`src/state/store.ts`): mutate `goal.timeUsedSeconds = Math.floor(goal.wallPausedAccumMs / 1000);` in `transition()` + add a dedicated test in `test/parse.test.ts`.
       - `M25` (`src/harness/loop.ts`): mutate the `--escalate-persistent` guard in `escalateToPersistent` + target the escalation unit test in `test/loop.test.ts`.
     - Update the mutation count stated in `README.md` (`21` → `25`).
- **AllowedPaths:** `src/types.ts`, `src/state/parse.ts`, `src/state/pi-config.ts`, `src/state/store.ts`, `src/model-layer/wire.ts`, `src/verify/runner.ts`, `src/harness/commands.ts`, `src/harness/loop.ts`, `scripts/verify-mutants.mjs`, `README.md`, `test/parse.test.ts`, `test/pi-config.test.ts`, `test/wire.test.ts`, `test/verify.test.ts`, `test/loop.test.ts`, `test/rpc-integration.test.ts`
- **VerifyCmd:** `npm run typecheck && npm test && npm run check && npm run test:mutants`

## Acceptance Criteria
1. All 4 tickets committed cleanly on `feat/v1-3-agent-upgrades` within their `AllowedPaths`.
2. `npm run typecheck`, `npm test` (`0` fail, `0` skipped), `npm run check`, and `npm run test:mutants` (`25/25` killed) all exit 0 on HEAD.
3. Cross-family Blind L2 Code Review (`Claude Opus 5.5` + `Gemini 4 Neon`) returns `APPROVE` with `0` unresolved P0/P1 findings.
4. `git diff --check origin/main...HEAD` clean, 0 secrets/PII, 0 runtime dependencies, `package.json` version remains `1.2.3` until explicit release approval.
