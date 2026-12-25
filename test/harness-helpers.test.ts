import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { BeforeAgentStartEvent, BoundaryState, ContextEvent, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import {
  CANCELLED_START, CONTRACT_TYPE, boundaryPosition, contractPosition, correlation, endsWithGoalUpdate,
  externalInput, isContract, isForeignCompactionGuard, lastAssistant, latestCompaction, pendingInput,
  pursuitDetails, pursuitTrigger, sameRequest, summaryIndex, triggerKey, visible,
} from "../src/harness/context-anchor.ts";
import {
  countFailure, hasProvenWorkspaceChange, isHardQuotaExhaustion, isPayloadTooLarge, observeRpcClose, rateLimited,
} from "../src/harness/errors.ts";
import {
  estimatePayloadBytes as loopEstimatePayloadBytes,
  tokenDeltaFromUsage as loopTokenDeltaFromUsage,
} from "../src/harness/loop.ts";
import {
  AUTO_WAVE_BYTE_THRESHOLD, BYTE_REPLY_HEADROOM_CEILING, LAYER1_WARN_BYTE_THRESHOLD,
  contextWaveDue, estimatePayloadBytes, hasSafeReplyHeadroom, tokenDeltaFromUsage, turnsWaveDue, waveBudgetExhausted,
} from "../src/harness/payload.ts";
import type { RequestMeta } from "../src/model-layer/wire.ts";
import { SessionState } from "../src/state/store.ts";
import { EVENT_TYPE, type GoalState } from "../src/types.ts";
import type { VerificationResult } from "../src/verify/runner.ts";

function makeGoal(overrides: Partial<GoalState> = {}): GoalState {
  const state = new SessionState();
  const goal = state.create({ objective: "test objective", config: {} });
  return Object.assign(goal, overrides);
}

function makeCtx(overrides: Record<string, unknown> = {}): ExtensionContext {
  return {
    cwd: "/tmp",
    mode: "rpc",
    hasUI: false,
    model: { id: "gpt-test", provider: "openai", api: "openai-responses" },
    getContextUsage: () => undefined,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => "sess-1",
      getBranch: () => [],
    },
    ...overrides,
  } as unknown as ExtensionContext;
}

function makeAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "hello" }],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-test",
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
    ...overrides,
  };
}

function makeVerifyResult(overrides: Partial<VerificationResult> = {}): VerificationResult {
  return {
    passed: true,
    cached: false,
    timedOut: false,
    cancelled: false,
    exitCode: 0,
    signal: null,
    spawnError: null,
    cleanupErr: null,
    failedCommandIndex: null,
    failedCommand: null,
    preFp: { fp: "fp-init", complete: true },
    postFp: { fp: "fp-next", complete: true },
    output: "",
    summary: "ok",
    tail: "",
    normalizedTail: "",
    errorHash: "",
    ...overrides,
  };
}

test("loop.ts re-exports payload helpers intact", () => {
  assert.equal(loopTokenDeltaFromUsage, tokenDeltaFromUsage);
  assert.equal(loopEstimatePayloadBytes, estimatePayloadBytes);
  assert.equal(AUTO_WAVE_BYTE_THRESHOLD, 44 * 1024 * 1024);
  assert.equal(BYTE_REPLY_HEADROOM_CEILING, 48 * 1024 * 1024);
  assert.equal(LAYER1_WARN_BYTE_THRESHOLD, 48 * 1024 * 1024);
});

test("tokenDeltaFromUsage handles totalTokens, component sums, and invalid values", () => {
  assert.equal(tokenDeltaFromUsage(undefined), 0);
  assert.equal(tokenDeltaFromUsage({ totalTokens: 123.6 }), 124);
  assert.equal(tokenDeltaFromUsage({ totalTokens: -10 }), 0);
  assert.equal(tokenDeltaFromUsage({ totalTokens: Number.NaN, input: 10, output: 20, cacheRead: 5, cacheWrite: 2 }), 37);
  assert.equal(tokenDeltaFromUsage({ input: Number.POSITIVE_INFINITY, output: 14.4 }), 14);
  assert.equal(tokenDeltaFromUsage({ input: -50, output: 10 }), 0);
});

test("estimatePayloadBytes accounts for UTF-8, buffers, shared refs, and cycles", () => {
  assert.equal(estimatePayloadBytes(null), 4);
  assert.equal(estimatePayloadBytes("é"), Buffer.byteLength("é", "utf8") + 2);
  assert.equal(estimatePayloadBytes(12345), 5);
  assert.equal(estimatePayloadBytes(true), 4);
  assert.equal(estimatePayloadBytes(undefined), 0);
  assert.equal(estimatePayloadBytes(new Uint8Array(16)), 16);
  assert.equal(estimatePayloadBytes(new ArrayBuffer(8)), 8);
  assert.equal(estimatePayloadBytes([undefined, 1]), "[null,1]".length);
  assert.equal(estimatePayloadBytes({ a: 1, skip: undefined, b: "x" }), JSON.stringify({ a: 1, b: "x" }).length);

  const shared = { text: "payload" };
  const pair = [shared, shared];
  assert.equal(estimatePayloadBytes(pair), JSON.stringify(pair).length);

  const cyclic: Record<string, unknown> = { a: "ok" };
  cyclic.self = cyclic;
  assert.ok(estimatePayloadBytes(cyclic) > 0);
});

test("contextWaveDue, turnsWaveDue, waveBudgetExhausted, and hasSafeReplyHeadroom enforce boundaries", () => {
  const autoGoal = makeGoal({ waveContextPct: "auto", wavesDisabled: false });
  const noUsageCtx = makeCtx({ getContextUsage: () => undefined });
  assert.equal(contextWaveDue(autoGoal, noUsageCtx, undefined, AUTO_WAVE_BYTE_THRESHOLD - 1), false);
  assert.equal(contextWaveDue(autoGoal, noUsageCtx, undefined, AUTO_WAVE_BYTE_THRESHOLD), true);

  const disabledWaves = makeGoal({ waveContextPct: "auto", wavesDisabled: true });
  assert.equal(contextWaveDue(disabledWaves, noUsageCtx, undefined, AUTO_WAVE_BYTE_THRESHOLD), false);

  const pctGoal = makeGoal({ waveContextPct: 75 });
  const pctCtx = (percent: number | null, tokens = 75_000, contextWindow = 100_000) =>
    makeCtx({ getContextUsage: () => ({ tokens, contextWindow, percent }) });
  assert.equal(contextWaveDue(pctGoal, pctCtx(74.9), undefined, null), false);
  assert.equal(contextWaveDue(pctGoal, pctCtx(75), undefined, null), true);
  assert.equal(contextWaveDue(pctGoal, pctCtx(null), undefined, null), false);
  assert.equal(contextWaveDue(pctGoal, makeCtx({ getContextUsage: () => ({ tokens: 80, contextWindow: 0, percent: 80 }) }), undefined, null), false);

  assert.equal(turnsWaveDue(makeGoal({ maxTurnsPerWave: 0, turnsInWave: 50 })), false);
  assert.equal(turnsWaveDue(makeGoal({ maxTurnsPerWave: 10, turnsInWave: 9 })), false);
  assert.equal(turnsWaveDue(makeGoal({ maxTurnsPerWave: 10, turnsInWave: 10 })), true);

  assert.equal(waveBudgetExhausted(makeGoal({ maxWaves: 0, currentWave: 9 })), false);
  assert.equal(waveBudgetExhausted(makeGoal({ maxWaves: 3, currentWave: 2 })), false);
  assert.equal(waveBudgetExhausted(makeGoal({ maxWaves: 3, currentWave: 3 })), true);

  assert.equal(hasSafeReplyHeadroom(noUsageCtx, undefined, BYTE_REPLY_HEADROOM_CEILING), false);
  assert.equal(hasSafeReplyHeadroom(noUsageCtx, undefined, BYTE_REPLY_HEADROOM_CEILING - 1), true);
  const compactCtx = (tokens: number) =>
    makeCtx({ getContextUsage: () => ({ tokens, contextWindow: 100_000, percent: tokens / 1000 }) });
  const settings = { compaction: { enabled: true, reserveTokens: 20_000 } };
  assert.equal(hasSafeReplyHeadroom(compactCtx(79_999), settings, null), true);
  assert.equal(hasSafeReplyHeadroom(compactCtx(80_000), settings, null), false);
  const disabledCompact = { compaction: { enabled: false, reserveTokens: 20_000 } };
  assert.equal(hasSafeReplyHeadroom(compactCtx(99_999), disabledCompact, null), true);
  assert.equal(hasSafeReplyHeadroom(compactCtx(100_000), disabledCompact, null), false);
});

test("context-anchor trigger, input, guard, and request helpers classify messages accurately", () => {
  assert.equal(CANCELLED_START, "pi-persistent-cancelled-start");
  assert.equal(CONTRACT_TYPE, "pi-persistent-contract");
  assert.equal(triggerKey({ goalId: "g1", generation: 3 }), "g1:3");

  assert.equal(endsWithGoalUpdate({ toolResults: [] } as unknown as TurnEndEvent), false);
  assert.equal(endsWithGoalUpdate({ toolResults: [{ toolName: "bash", isError: false }] } as unknown as TurnEndEvent), false);
  assert.equal(endsWithGoalUpdate({ toolResults: [{ toolName: "update_goal", isError: true }] } as unknown as TurnEndEvent), false);
  assert.equal(endsWithGoalUpdate({ toolResults: [{ toolName: "update_goal", isError: false }] } as unknown as TurnEndEvent), true);

  assert.equal(correlation({ goalId: "g1", generation: 1 }), true);
  assert.equal(correlation({ goalId: "g1", generation: "1" }), false);
  assert.equal(pursuitDetails({ goalId: "g1", generation: 1, kind: "active" }), true);
  assert.equal(pursuitDetails({ goalId: "g1", generation: 1, kind: "resumed" }), true);
  assert.equal(pursuitDetails({ goalId: "g1", generation: 1, kind: "continuation" }), true);
  assert.equal(pursuitDetails({ goalId: "g1", generation: 1, kind: "blocked" }), false);

  const validStart = {
    messageType: "custom",
    message: { customType: EVENT_TYPE, details: { goalId: "g1", generation: 2, kind: "resumed" } },
  } as unknown as BeforeAgentStartEvent;
  assert.deepEqual(pursuitTrigger(validStart), { goalId: "g1", generation: 2, kind: "resumed" });
  assert.equal(pursuitTrigger({ messageType: "user", message: {} } as unknown as BeforeAgentStartEvent), undefined);

  const msgs = [
    { role: "user", content: "hi", timestamp: 1 },
    { role: "custom", customType: EVENT_TYPE, content: "", display: false, timestamp: 2 },
    { role: "custom", customType: CONTRACT_TYPE, content: "", display: false, timestamp: 3 },
    { role: "custom", customType: "other-ext", content: "note", display: false, timestamp: 4, details: { compactionId: "c1" } },
  ] as unknown as ContextEvent["messages"];
  assert.equal(externalInput(msgs[0]), true);
  assert.equal(externalInput(msgs[1]), false);
  assert.equal(externalInput(msgs[2]), false);
  assert.equal(externalInput(msgs[3]), true);
  assert.equal(isContract(msgs[2]), true);
  assert.equal(isContract(msgs[1]), false);
  assert.equal(isForeignCompactionGuard(msgs[3], "c1"), true);
  assert.equal(isForeignCompactionGuard(msgs[3], "c2"), false);
  assert.equal(isForeignCompactionGuard(msgs[3], null), false);
  assert.equal(isForeignCompactionGuard(msgs[2], "c1"), false);

  const boundaryEvent = { context: { pendingMessages: [msgs[3]], contextEntries: [] } } as unknown as BoundaryState;
  assert.deepEqual(pendingInput(makeCtx({ hasPendingMessages: () => false }), boundaryEvent), { user: false, external: true });
  assert.deepEqual(pendingInput(makeCtx({ hasPendingMessages: () => true }), { context: { pendingMessages: [], contextEntries: [] } } as unknown as BoundaryState), { user: true, external: true });

  const assistant = makeAssistant({
    content: [{ type: "text", text: "line 1" }, { type: "toolCall", id: "t1", name: "bash", arguments: {} }, { type: "text", text: "line 2" }],
    stopReason: "error",
  });
  assert.equal(visible(assistant), "line 1\nline 2");
  assert.equal(visible(undefined), "");

  const found = lastAssistant({
    context: {
      contextEntries: [
        { sourceEntry: { id: "e1" }, messages: [msgs[0]] },
        { sourceEntry: { id: "e2" }, messages: [assistant] },
      ],
    },
  } as unknown as BoundaryState);
  assert.deepEqual(found, { id: "e2", message: assistant });

  const meta: RequestMeta = {
    requestSeq: 7, userTurnSeq: 1, modelId: "gpt-test", wireRoute: "openai-responses",
    provider: "openai", isOAuth: false, wireModeUsed: "disabled", httpStatus: 400,
  };
  assert.equal(sameRequest(meta, found, { id: "e2", message: assistant, requestSeq: 7 }), true);
  assert.equal(sameRequest(meta, found, { id: "e2", message: assistant, requestSeq: 8 }), false);
  assert.equal(sameRequest(meta, { id: "e2", message: makeAssistant({ stopReason: "stop" }) }, { id: "e2", message: assistant, requestSeq: 7 }), false);
});

test("context-anchor compaction boundary and contract placement handle projections and branch fallbacks", () => {
  const summaryMsg = { role: "compactionSummary", summary: "s", tokensBefore: 100, timestamp: 10 };
  const projectedCtx = makeCtx({
    sessionManager: {
      getSessionId: () => "sess-1",
      getBranch: () => [
        { id: "keep-1", type: "message" },
        { id: "comp-1", type: "compaction" },
        { id: "post-1", type: "message" },
      ],
      buildSessionProjection: () => ({
        entries: [
          { sourceEntry: { id: "comp-1", type: "compaction" }, messages: [summaryMsg] },
          { sourceEntry: { id: "keep-1", type: "message" }, messages: [{ role: "user", content: "retained" }] },
          { sourceEntry: { id: "post-1", type: "message" }, messages: [{ role: "toolResult", content: [] }] },
        ],
      }),
    },
  });
  const latest = latestCompaction(projectedCtx);
  assert.equal(latest?.id, "comp-1");
  assert.ok(latest?.digest);

  const branchOnlyCtx = makeCtx({
    sessionManager: {
      getSessionId: () => "sess-2",
      getBranch: () => [
        { id: "comp-old", type: "compaction", summary: "old", tokensBefore: 50, timestamp: "2026-01-01T00:00:00Z" },
        { id: "comp-new", type: "compaction", summary: "new", tokensBefore: 90, timestamp: "2026-01-02T00:00:00Z" },
      ],
    },
  });
  assert.equal(latestCompaction(branchOnlyCtx)?.id, "comp-new");

  const messages = [
    summaryMsg,
    { role: "user", content: "retained" },
    { role: "toolResult", content: [] },
    { role: "custom", customType: "foreign-guard", display: false, content: "", details: { compactionId: "comp-1" } },
    { role: "user", content: "after" },
  ] as unknown as ContextEvent["messages"];
  assert.equal(summaryIndex(messages), 0);
  assert.equal(summaryIndex(messages.slice(1)), -1);
  assert.equal(boundaryPosition(projectedCtx, () => true), 2);
  assert.equal(contractPosition(projectedCtx, messages, 0, { keep: () => true, compactionId: "comp-1" }), 4);
});

test("error classification helpers separate payload-too-large, hard quota, permanent, and retryable errors", () => {
  assert.equal(isPayloadTooLarge(413, "anything"), true);
  assert.equal(isPayloadTooLarge(null, "OpenAI API error (413): too big"), true);
  assert.equal(isPayloadTooLarge(null, "request_too_large"), true);
  assert.equal(isPayloadTooLarge(null, "decoded body exceeds 50331648 bytes"), true);
  assert.equal(isPayloadTooLarge(null, "request bodies must be at most 48 MiB"), true);
  assert.equal(isPayloadTooLarge(400, "my_request_too_large_note"), false);

  assert.equal(isHardQuotaExhaustion("GoUsageLimitError: exhausted"), true);
  assert.equal(isHardQuotaExhaustion("insufficient_quota"), true);
  assert.equal(isHardQuotaExhaustion("Monthly usage limit reached"), true);
  assert.equal(isHardQuotaExhaustion("You reached today's allowance"), true);
  assert.equal(isHardQuotaExhaustion("Model is not available on the free plan"), true);
  assert.equal(isHardQuotaExhaustion("HTTP 429 rate limit exceeded"), false);

  assert.equal(rateLimited(429, "bad"), true);
  assert.equal(rateLimited(503, "invalid_request_error"), true);
  assert.equal(rateLimited(400, "429 rate limit"), false);
  assert.equal(rateLimited(null, "HTTP 401 unauthorized: rate limit"), false);
  assert.equal(rateLimited(null, "502 Bad Gateway"), true);
  assert.equal(rateLimited(null, "stream ended before a terminal response event"), true);
  assert.equal(rateLimited(null, "ECONNRESET while reading"), true);
  assert.equal(rateLimited(null, "fetch failed"), true);
  assert.equal(rateLimited(null, "syntax error in prompt"), false);
});

test("countFailure, hasProvenWorkspaceChange, and observeRpcClose preserve exact state semantics", () => {
  const goal = makeGoal();
  countFailure(goal, "hash-a");
  assert.equal(goal.noProgressStreak, 1);
  assert.equal(goal.lastErrorHash, "hash-a");
  countFailure(goal, "hash-a");
  assert.equal(goal.noProgressStreak, 2);
  countFailure(goal, "hash-b");
  assert.equal(goal.noProgressStreak, 1);
  assert.equal(goal.lastErrorHash, "hash-b");

  assert.equal(hasProvenWorkspaceChange(makeGoal({ initialWorkspaceFpState: "legacy" }), makeVerifyResult()), true);
  assert.equal(hasProvenWorkspaceChange(makeGoal({ initialWorkspaceFpState: "incomplete" }), makeVerifyResult()), false);
  assert.equal(hasProvenWorkspaceChange(makeGoal({ initialWorkspaceFpState: "captured", initialWorkspaceFpVersion: undefined }), makeVerifyResult()), false);

  const captured = makeGoal({ initialWorkspaceFpState: "captured", initialWorkspaceFpVersion: 2, initialWorkspaceFp: "fp-init" });
  assert.equal(hasProvenWorkspaceChange(captured, makeVerifyResult({ preFp: { fp: "fp-init", complete: true }, postFp: { fp: "fp-init", complete: true } })), false);
  assert.equal(hasProvenWorkspaceChange(captured, makeVerifyResult({ preFp: { fp: "fp-init", complete: false }, postFp: { fp: "fp-next", complete: true } })), false);
  assert.equal(hasProvenWorkspaceChange(captured, makeVerifyResult({ preFp: { fp: "fp-init", complete: true }, postFp: { fp: "fp-next", complete: true } })), true);
  assert.equal(hasProvenWorkspaceChange(captured, makeVerifyResult({ preFp: { fp: "fp-pre", complete: true }, postFp: { fp: "fp-init", complete: true } })), true);

  let aborted = 0;
  const before = process.stdin.listenerCount("end");
  const detach = observeRpcClose(() => { aborted++; });
  assert.equal(process.stdin.listenerCount("end"), before + 1);
  detach();
  assert.equal(process.stdin.listenerCount("end"), before);
  assert.equal(aborted, 0);
});
