# Hardening pi-persistent (v1.2.2 → PR)

**Base branch:** `origin/main` (`4b9f696`)
**PR branch:** `feat/hardening-v1-3`
**Goal:** Close the 4 identified weak spots in `pi-persistent` without adding speculative features, keeping zero runtime dependencies and 100% pass across typecheck, unit/RPC tests, extension load check, and all 21 mutation tests. Deliver a clean, review-ready GitHub PR for the owner.

## Scope & Atomic Tickets

Execute strictly in order on `feat/hardening-v1-3`. Each ticket must pass its `verifyCmd` before committing.

### Ticket 1 — Upstream Pi Compatibility Matrix (from `ci/pi-compatibility-matrix` `24a568e`)
- **Problem:** `pi-persistent` depends on Pi internals (`models.json` schema, `compaction.modelOverrides`, `setFooter`, `thinkingLevelMap`). Without CI testing `Pi 1.10.0 + latest` across Node 22 and 24, upstream Pi releases can silently break the package.
- **Changes:**
  - Apply the exact CI matrix & compatibility fixture changes from commit `24a568e`:
    - `.github/workflows/ci.yml`: matrix `node: [22, 24]` × `pi: ["1.10.0", "latest"]`, `fail-fast: false`, weekly cron `"17 6 * * 2"` testing `latest` on Node 22 & 24, gate `test:mutants` and tracked-file hygiene scan on `node == 22 && pi == '1.10.0'`.
    - `test/pi-config.test.ts`, `test/rpc-integration.test.ts`, `test/wire.test.ts`: update custom model fixtures from `type: "text"` to `type: "chat"` to match newer Pi schema.
    - `README.md`: update the CI & publishing paragraph to match the new matrix.
- **AllowedPaths:** `.github/workflows/ci.yml`, `README.md`, `test/pi-config.test.ts`, `test/rpc-integration.test.ts`, `test/wire.test.ts`
- **VerifyCmd:** `npm run typecheck && npm test && npm run check`

### Ticket 2 — Surgical Modularization of `src/harness/loop.ts` (Zero Behavior Change)
- **Problem:** `src/harness/loop.ts` is 1,579 LOC (33% of `src/`), mixing pure payload/threshold math, error/retry classification, context-anchor/message helpers, and the `GoalLoop` state machine in one file.
- **Changes:**
  - Extract pure, cohesive helper modules out of `src/harness/loop.ts` with **zero behavioral changes**:
    1. `src/harness/payload.ts`: `AUTO_WAVE_BYTE_THRESHOLD`, `BYTE_REPLY_HEADROOM_CEILING`, `LAYER1_WARN_BYTE_THRESHOLD`, `tokenDeltaFromUsage`, `estimatePayloadBytes`, `contextWaveDue`, `turnsWaveDue`, `waveBudgetExhausted`, `hasSafeReplyHeadroom`.
    2. `src/harness/context-anchor.ts`: `CANCELLED_START`, `CONTRACT_TYPE`, `externalInput`, `pendingInput`, `isForeignCompactionGuard`, `isContract`, `latestCompaction`, `summaryIndex`, `boundaryPosition`, `contractPosition`, `visible`, `lastAssistant`, `sameRequest`, `endsWithGoalUpdate`, `correlation`, `pursuitDetails`, `pursuitTrigger`, `triggerKey`.
    3. `src/harness/errors.ts`: `isPayloadTooLarge`, `isHardQuotaExhaustion`, `rateLimited`, `countFailure`, `hasProvenWorkspaceChange`, `observeRpcClose`.
  - Re-export `tokenDeltaFromUsage` and `estimatePayloadBytes` from `src/harness/loop.ts` so all existing imports remain backward-compatible.
  - Update `scripts/verify-mutants.mjs` file paths ONLY for mutants whose target lines moved to an extracted module (e.g., M6, M16 → `src/harness/payload.ts`; M10 if applicable), keeping every single mutant expression and assertion intact (`21/21` killed).
  - Add focused unit tests in `test/harness-helpers.test.ts` covering boundary cases of the extracted modules.
- **Constraints:**
  - Do NOT alter `GoalLoop` public API, persisted snapshot schema, wire protocol, or existing test names in `test/loop.test.ts`.
  - Keep zero runtime dependencies.
- **AllowedPaths:** `src/harness/loop.ts`, `src/harness/payload.ts`, `src/harness/context-anchor.ts`, `src/harness/errors.ts`, `scripts/verify-mutants.mjs`, `test/harness-helpers.test.ts`
- **VerifyCmd:** `npm run typecheck && npm test && npm run check && npm run test:mutants`

### Ticket 3 — Multi-Wave / Horizon Survival RPC Proof & Honest Benchmark Note
- **Problem:** `docs/BENCHMARK.md` peaked at `149.5K` context (`0` compactions, `0` wave rotations), leaving multi-wave handoff durability unproven in end-to-end documentation and horizon testing.
- **Changes:**
  - Add a deterministic, bounded multi-wave horizon test in `test/rpc-integration.test.ts` using real Pi RPC + loopback Responses server:
    - Runs an active `/goal` with `--verify`, `--deliverable`, and wave rotation across **3 consecutive waves** (Wave 1 → Wave 2 → Wave 3), including a failed verification on Wave 1, partial progress + masked tool output on Wave 2, and deliverable creation + passing verification on Wave 3.
    - Asserts that each fresh wave request carries the `<goal_contract>`, latest verification evidence, and wave handoff state, and that the goal completes cleanly on Wave 3 with the deliverable verified and no false early completion.
  - Update `docs/BENCHMARK.md` to add a concise, honest note under `Methodology & Honest Scope Limits` referencing this automated 3-wave RPC horizon regression test (explicitly stating it is a deterministic loopback RPC durability proof, not a hosted `>600K` token benchmark).
- **AllowedPaths:** `test/rpc-integration.test.ts`, `docs/BENCHMARK.md`
- **VerifyCmd:** `npm run typecheck && npm test && npm run check && npm run test:mutants`

### Ticket 4 — Branch Hygiene, Final Verification & PR Readiness
- **Changes:**
  - Verify `git diff --check origin/main...HEAD`, 0 secrets/PII, 0 untracked files, clean `git status`.
  - Verify all checks pass on the exact candidate commit: `npm run typecheck`, `npm test`, `npm run check`, `npm run test:mutants` (`21/21` killed).
  - Leave `origin/main` untouched; prepare PR branch `feat/hardening-v1-3` for owner PR review.

## Acceptance Criteria
1. All 4 tickets committed cleanly on `feat/hardening-v1-3` with no out-of-scope edits.
2. `npm run typecheck`, `npm test` (0 fail, 0 skipped), `npm run check`, and `npm run test:mutants` (`21/21` killed) all exit 0 on the final HEAD.
3. Cross-family blind L2 review (`GPT-6.3 Astra` + `Gemini 4 Neon`) returns `APPROVE` with 0 unresolved P0/P1 findings.
4. `src/harness/loop.ts` is reduced by >=250 LOC via clean pure-module extraction with zero behavioral drift.
5. GitHub PR opened from `feat/hardening-v1-3` targeting `main` with full verification receipt.

## Rollback Plan
- All work lives on `feat/hardening-v1-3` (never pushed directly to `main`). Closing the PR or reverting any ticket commit restores `origin/main` (`4b9f696`) with zero state migration.
