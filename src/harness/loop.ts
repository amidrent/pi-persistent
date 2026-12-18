import { setImmediate as nextTick } from "node:timers/promises";
import { matchesKey } from "@earendil-works/pi-tui";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type {
  AgentBeforeSettleEvent, BeforeAgentStartEvent, BoundaryResult, BoundaryState, CompactionEntryDraft,
  ContextEvent, ContextEventResult, ExtensionAPI, ExtensionCommandContext, ExtensionContext,
  SessionBeforeCompactEvent, SessionStartEvent, ToolCallEventResult, TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  EVENT_TYPE, isRecord, STATE_TYPE, WAVE_SOURCE, type BudgetReason, type GoalEventKind, type GoalState, type ToolActivityEntry,
} from "../types.ts";
import { resolveAutoWaveThresholdTokens, resolveCompactionSettings } from "../state/pi-config.ts";
import { activeWallSec, effectiveVerifyDeadlineMs, hardLimit, remainingWallMs, SessionState } from "../state/store.ts";
import { anchorDigest } from "../model-layer/controls.ts";
import { syncVirtualModelsFromRegistry } from "../model-layer/virtual-models.ts";
import { isUnsupportedDisabledEffort400, WireAdapter, type RequestMeta } from "../model-layer/wire.ts";
import { maskToolResult } from "../masking/mask.ts";
import { VerificationInterrupted } from "../verify/deliverables.ts";
import { computeWorkspaceFingerprint } from "../verify/fingerprint.ts";
import { normalizeVisibleText, turnDigest } from "../verify/normalize.ts";
import { runVerification, type VerificationResult } from "../verify/runner.ts";
import { updateStatusBar } from "../ui/render.ts";
import { applyFlags } from "./commands.ts";
import type { LoopHost, PendingCreate, PursuitKind } from "./host.ts";
import { branchBeforeLatestCompaction, collectToolActivity } from "./invariants.ts";
import { goalMessage, mechanical, renderCompactGoalContract, waveHandoff } from "./prompts.ts";
import { recordVerification, syncGoalTools } from "./tools.ts";

type Ctx = ExtensionContext;
type Decision = BoundaryResult | undefined;
type Audit = "complete" | "failed" | "cancelled" | "limit";
type Message = ContextEvent["messages"][number];
interface GoalStart { goalId: string; generation: number }
interface DeferredPursuit extends GoalStart { kind: PursuitKind; sessionId: string; detach?: () => void }
type AtBoundary = { event: AgentBeforeSettleEvent | TurnEndEvent; ctx: Ctx; goal: GoalState };
interface Turn { id: string; message: AssistantMessage; requestSeq?: number }
interface ContractAnchor { goalId: string; content: string; anchorDigest: string | null; filtered?: boolean }
interface PreparedActivity { sessionId: string; goalId: string; tools: ToolActivityEntry[] }

export function tokenDeltaFromUsage(usage?: Partial<Usage>): number {
  if (!usage) return 0;
  const total = usage.totalTokens;
  if (typeof total === "number" && Number.isFinite(total)) return Math.max(0, Math.round(total));
  const counts = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  const sum = counts.reduce<number>((n, v) => n + (Number.isFinite(Number(v)) ? Number(v) : 0), 0);
  return Math.max(0, Math.round(sum));
}

function contextWaveDue(goal: GoalState, ctx: Ctx, settings: unknown): boolean {
  const usage = ctx.getContextUsage();
  if (!usage || usage.tokens == null || !(usage.contextWindow > 0)) return false;
  if (goal.waveContextPct === "auto") {
    const compaction = resolveCompactionSettings(settings, ctx.model);
    return usage.tokens >= resolveAutoWaveThresholdTokens(usage.contextWindow, compaction);
  }
  if (usage.percent === null) return false;
  return (usage.percent ?? usage.tokens / usage.contextWindow * 100) >= goal.waveContextPct;
}

function correlation(details: unknown): details is GoalStart & Record<string, unknown> {
  return isRecord(details) && typeof details.goalId === "string" && typeof details.generation === "number";
}

function pursuitDetails(details: unknown): details is GoalStart {
  if (!correlation(details)) return false;
  const { kind } = details;
  return kind === "active" || kind === "resumed" || kind === "continuation";
}

function pursuitTrigger(event: BeforeAgentStartEvent): GoalStart | undefined {
  if (event.messageType !== "custom" || event.message.customType !== EVENT_TYPE) return undefined;
  const { details } = event.message;
  return pursuitDetails(details) ? details : undefined;
}

function triggerKey({ goalId, generation }: GoalStart): string {
  return `${goalId}:${generation}`;
}

const CANCELLED_START = "pi-persistent-cancelled-start";

function isGuard(message: Message): boolean {
  return message.role === "custom" && message.customType === "darkfactory-compaction-guard";
}

function isContract(message?: Message): boolean {
  return message?.role === "custom" && message.customType === "pi-persistent-contract";
}

function summaryIndex(messages: ContextEvent["messages"]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "compactionSummary") return i;
  }
  return -1;
}

// Pi projects the latest summary, then retained entries, then post-compaction messages.
// Count actual contributions (including context edits), not raw branch positions.
function boundaryPosition(ctx: Ctx, keep: (message: Message) => boolean): number {
  const projection = ctx.sessionManager.buildSessionProjection?.();
  const compaction = projection?.entries[0]?.sourceEntry;
  if (!projection || compaction?.type !== "compaction") return 0;
  const counts = new Map<string, number>();
  for (const { sourceEntry, messages } of projection.entries) {
    if (messages.length) counts.set(sourceEntry.id, messages.filter(m => m.role !== "system" && keep(m)).length);
  }
  let position = 0;
  for (const entry of ctx.sessionManager.getBranch()) {
    position += counts.get(entry.id) ?? 0;
    if (entry.id === compaction.id) return position;
  }
  return 0;
}

function contractPosition(ctx: Ctx, messages: Message[], summary: number, keep: (message: Message) => boolean): number {
  let at = Math.min(Math.max(summary + 1, boundaryPosition(ctx, keep)), messages.length);
  while (at < messages.length) {
    const message = messages[at];
    if (message.role !== "toolResult" && !isGuard(message)) break;
    at++;
  }
  return at;
}

function visible(message?: AssistantMessage): string {
  return message?.content.filter(item => item.type === "text").map(item => item.text).join("\n") ?? "";
}

function lastAssistant(event: BoundaryState): Turn | undefined {
  const entries = event.context.contextEntries;
  for (let i = entries.length - 1; i >= 0; i--) {
    const { sourceEntry, messages } = entries[i];
    const message = messages.find(m => m.role === "assistant");
    if (message) return { message, id: sourceEntry.id };
  }
  return undefined;
}

function sameRequest(meta: RequestMeta, turn: Turn | undefined, last: Turn | undefined): turn is Turn {
  if (!turn || !last || last.id !== turn.id || last.requestSeq !== meta.requestSeq) return false;
  const { message } = turn;
  return message.stopReason === "error" && message.model === meta.modelId &&
    message.api === meta.wireRoute && message.provider === meta.provider;
}

function rateLimited(status: number | null, text: string): boolean {
  if (status === 429) return true;
  if (status && [400, 401, 403, 404].includes(status)) return false;
  return /\b429\b|(?:usage|rate)[ _-]limit|overloaded/i.test(text);
}

function countFailure(goal: GoalState, hash: string): void {
  goal.noProgressStreak = goal.lastErrorHash === hash ? goal.noProgressStreak + 1 : 1;
  goal.lastErrorHash = hash;
}

function countProse(goal: GoalState, fp: string, turn: Turn): void {
  const text = normalizeVisibleText(visible(turn.message));
  const empty = !text && !turn.message.content.some(block => block.type === "toolCall");
  const digest = turnDigest(fp, text);
  goal.noProgressStreak = empty || goal.lastTurnDigest === digest ? goal.noProgressStreak + 1 : 0;
  goal.lastTurnDigest = digest;
}

function hasProvenWorkspaceChange(goal: GoalState, result: VerificationResult): boolean {
  if (goal.initialWorkspaceFpState === "legacy") return true;
  if (goal.initialWorkspaceFpState === "incomplete") return false;
  const { preFp, postFp } = result;
  return preFp.complete && postFp.complete &&
    (preFp.fp !== goal.initialWorkspaceFp || postFp.fp !== goal.initialWorkspaceFp);
}

function unprovenPass(goal: GoalState, result: VerificationResult, turn: Turn): void {
  goal.lastWorkspaceFp = result.preFp.fp;
  goal.lastWorkspaceFpComplete = result.preFp.complete && result.postFp.complete;
  goal.lastVerifyStatus = null;
  goal.lastVerifyExitCode = result.exitCode;
  goal.lastVerifySummary = "Checks passed, but no workspace or deliverable change could be proven. " +
    "Review the objective and call update_goal with status complete if it is already satisfied.";
  goal.lastErrorTail = goal.lastErrorHash = null;
  goal.updatedAt = Date.now();
  countProse(goal, result.postFp.fp, turn);
}

// Pi 1.10 RPC waits for idle before session_shutdown. Observe close only while
// work is outstanding; never read stdin or change default signal handling.
function observeRpcClose(abort: () => void): () => void {
  const signals = (["SIGTERM", "SIGHUP"] as const).filter(s => process.listenerCount(s) > 0);
  process.stdin.once("end", abort);
  for (const signal of signals) process.once(signal, abort);
  return () => {
    process.stdin.off("end", abort);
    for (const signal of signals) process.off(signal, abort);
  };
}

export class GoalLoop implements LoopHost {
  readonly state = new SessionState();
  readonly wire = new WireAdapter();
  pendingCreate?: PendingCreate;
  waitForQuotaIdle?: () => Promise<void> | undefined;
  private quotaIdle?: Promise<void>;
  private runOwner: "none" | "unrelated" | { goalId: string } = "none";
  private activeGoalThisTurnId: string | null = null;
  private pendingGoalStart: GoalStart | null = null;
  private activeTriggerKey: string | null = null;
  private readonly cancelledPendingStarts = new Set<string>();
  private deferredPursuit: DeferredPursuit | null = null;
  // Pausing cancels dispatch but retains linked mode. Keep it off the preceding run's wire.
  private isolatedWireGoalId: string | null = null;
  private internalAbort: "budget" | "stop" | null = null;
  private inFlightBoundaryDraftGen: number | null = null;
  private lastTurn?: Turn;
  private lastStatus: number | null = null;
  private lastFallbackAssistantId?: string;
  private fallbackRetriedTurnSeqs = new Set<number>();
  private postCompactContractAnchor?: ContractAnchor;
  private preparedActivity?: PreparedActivity;
  private unsubscribe?: () => void;
  private rpc = false;
  private rpcClosing = false;

  constructor(readonly pi: ExtensionAPI) {}

  cancelPendingCreate(): boolean {
    const pending = this.pendingCreate;
    if (!pending) return false;
    this.pendingCreate = undefined;
    pending.controller.abort();
    return true;
  }

  ownsCurrentOrPendingRun(goalId: string): boolean {
    return (typeof this.runOwner === "object" && this.runOwner.goalId === goalId) ||
      this.pendingGoalStart?.goalId === goalId;
  }

  claimActiveRun(goalId: string): void {
    this.runOwner = { goalId };
    this.activeGoalThisTurnId = goalId;
    this.pendingGoalStart = null;
  }

  private resetRun(): void {
    this.runOwner = "none";
    this.activeGoalThisTurnId = null;
    this.pendingGoalStart = null;
    this.activeTriggerKey = null;
    this.internalAbort = null;
    this.isolatedWireGoalId = null;
  }

  private cancelTrigger(goalId: string): string | undefined {
    let marker: string | undefined;
    if (this.pendingGoalStart?.goalId === goalId) {
      this.cancelledPendingStarts.add(triggerKey(this.pendingGoalStart));
    } else if (this.activeTriggerKey?.startsWith(`${goalId}:`)) {
      // message_end may already have persisted the contract on this branch.
      marker = this.activeTriggerKey;
      this.cancelledPendingStarts.add(marker);
    }
    this.pendingGoalStart = null;
    return marker;
  }

  private persistCancelledStart(ctx: Ctx, key: string): void {
    try {
      this.pi.appendEntry(CANCELLED_START, key);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Could not persist cancellation marker: ${detail}`, "warning");
    }
  }

  private clearDeferred(): void {
    this.deferredPursuit?.detach?.();
    this.deferredPursuit = null;
  }

  stopActiveRun(ctx: Ctx, goalId: string): boolean {
    if (this.deferredPursuit?.goalId === goalId) this.clearDeferred();
    const idle = ctx.isIdle();
    if (!idle && (!this.ownsCurrentOrPendingRun(goalId) || this.internalAbort !== null)) return false;
    const marker = this.cancelTrigger(goalId);
    if (idle) {
      this.resetRun();
    } else {
      this.internalAbort = "stop";
      ctx.abort();
    }
    if (marker) this.persistCancelledStart(ctx, marker);
    return !idle;
  }

  private isDeferredGoal(goal: GoalState | null): boolean {
    return goal !== null && this.deferredPursuit?.goalId === goal.id;
  }

  private goalActiveForCurrentRun(goal: GoalState | null): goal is GoalState {
    return goal?.status === "active" && !this.isDeferredGoal(goal) && this.runOwner !== "unrelated";
  }

  private sync(ctx: Ctx): void {
    const goal = this.state.goal;
    if (this.pendingCreate && this.pendingCreate.generation !== this.state.goalGeneration) this.cancelPendingCreate();
    if (goal?.id !== this.postCompactContractAnchor?.goalId || goal?.status === "complete") {
      this.postCompactContractAnchor = undefined;
    }
    syncGoalTools(this.pi, this.goalActiveForCurrentRun(goal));
    updateStatusBar(ctx, this.state.data);
  }

  persist(ctx: Ctx, sync?: "on-dispatch"): void {
    this.pi.appendEntry(STATE_TYPE, this.state.snapshot());
    // Dispatch decides whether tools belong to this run before changing Pi's loadout.
    if (sync !== "on-dispatch") this.sync(ctx);
  }

  send(kind: GoalEventKind, goal: GoalState, triggerTurn: boolean): void {
    this.pi.sendMessage(goalMessage(kind, goal), { triggerTurn });
  }

  private withinBudget(ctx: Ctx, goal: GoalState): boolean {
    const reason = hardLimit(goal);
    if (!reason) return true;
    goal.budgetExceededReason = reason;
    this.state.transition("budget_limited");
    this.persist(ctx);
    return false;
  }

  private startImmediatePursuit(ctx: Ctx, kind: PursuitKind, goal: GoalState): void {
    this.isolatedWireGoalId = null;
    this.pendingGoalStart = { goalId: goal.id, generation: goal.generation };
    this.activeTriggerKey = triggerKey(this.pendingGoalStart);
    this.sync(ctx);
    this.send(kind, goal, true);
  }

  dispatchPursuit(ctx: Ctx | ExtensionCommandContext, kind: PursuitKind, goal: GoalState): void {
    this.clearDeferred();
    if (this.rpcClosing || !this.withinBudget(ctx, goal)) return;
    if (ctx.isIdle()) return this.startImmediatePursuit(ctx, kind, goal);
    const deferred: DeferredPursuit = {
      goalId: goal.id, generation: goal.generation, kind, sessionId: ctx.sessionManager.getSessionId(),
    };
    this.deferredPursuit = deferred;
    if (this.rpc) deferred.detach = observeRpcClose(() => {
      this.rpcClosing = true;
      this.cancelSessionWork();
    });
    this.isolatedWireGoalId = goal.id;
    this.sync(ctx);
    // Never hold a command or compaction handler open waiting for its own run to settle.
    void this.awaitIdleAndDispatch(ctx, deferred);
  }

  private async awaitIdleAndDispatch(ctx: Ctx | ExtensionCommandContext, deferred: DeferredPursuit): Promise<void> {
    while (this.deferredPursuit === deferred && !ctx.isIdle()) {
      if ("waitForIdle" in ctx && typeof ctx.waitForIdle === "function") await ctx.waitForIdle();
      if (this.deferredPursuit === deferred && !ctx.isIdle()) await nextTick();
    }
    // Check identity before touching a possibly invalidated Pi context.
    if (this.deferredPursuit === deferred) this.dispatchDeferred(ctx, deferred);
  }

  private dispatchDeferred(ctx: Ctx, deferred: DeferredPursuit): void {
    this.clearDeferred();
    const goal = this.state.goal;
    if (ctx.sessionManager.getSessionId() !== deferred.sessionId || goal?.id !== deferred.goalId ||
        this.state.goalGeneration !== deferred.generation || goal.status !== "active") return;
    if (!this.withinBudget(ctx, goal)) return;
    this.runOwner = "none";
    this.startImmediatePursuit(ctx, deferred.kind, goal);
  }

  private validTrigger(ctx: Ctx, start: GoalStart): boolean {
    const goal = this.state.goal;
    return !this.cancelledPendingStarts.has(triggerKey(start)) && goal?.id === start.goalId &&
      this.state.goalGeneration === start.generation && goal.status === "active" &&
      !this.isDeferredGoal(goal) && this.withinBudget(ctx, goal);
  }

  private beforeAgentStart(event: BeforeAgentStartEvent, ctx: Ctx): void {
    const start = pursuitTrigger(event);
    this.pendingGoalStart = null;
    if (start && !this.validTrigger(ctx, start)) {
      const key = triggerKey(start);
      const stopped = this.internalAbort === "stop" && this.activeTriggerKey === key;
      this.cancelledPendingStarts.add(key);
      this.internalAbort = "stop";
      this.runOwner = "none";
      this.activeTriggerKey = key;
      if (!stopped) ctx.abort();
      return;
    }
    this.internalAbort = null;
    this.activeTriggerKey = start ? triggerKey(start) : null;
    const goal = this.state.goal;
    this.runOwner = goal?.status === "active" && !this.isDeferredGoal(goal) ? { goalId: goal.id } : "unrelated";
    this.wire.userTurnSeq++;
  }

  private cancelledMessage(message: Message): boolean {
    return message.role === "custom" && message.customType === EVENT_TYPE && correlation(message.details) &&
      this.cancelledPendingStarts.has(triggerKey(message.details));
  }

  private beginOperation(native?: AbortSignal) {
    this.state.opAbortController?.abort();
    const controller = new AbortController();
    this.state.opAbortController = controller;
    const detach = this.rpc ? observeRpcClose(() => controller.abort()) : undefined;
    const signal = native ? AbortSignal.any([native, controller.signal]) : controller.signal;
    return { controller, signal, detach };
  }

  /** Fence every asynchronous check against cancellation and branch or goal replacement. */
  async operation<T>(run: (signal: AbortSignal) => Promise<T>, native?: AbortSignal): Promise<T | undefined> {
    const startGen = this.state.goalGeneration;
    const { controller, signal, detach } = this.beginOperation(native);
    try {
      if (signal.aborted) return undefined;
      const result = await run(signal);
      return signal.aborted || startGen !== this.state.goalGeneration ? undefined : result;
    } catch (error) {
      if (signal.aborted) return undefined;
      throw error;
    } finally {
      detach?.();
      if (this.state.opAbortController === controller) this.state.opAbortController = undefined;
    }
  }

  private cancelSessionWork(): void {
    this.cancelPendingCreate();
    this.clearDeferred();
    this.quotaIdle = undefined;
    this.state.cancelPending();
    this.preparedActivity = undefined;
  }

  private resetSession(): void {
    this.cancelSessionWork();
    this.resetRun();
    this.inFlightBoundaryDraftGen = null;
    this.cancelledPendingStarts.clear();
    this.postCompactContractAnchor = undefined;
  }

  private restore(ctx: Ctx, reason: SessionStartEvent["reason"] | "tree"): void {
    this.resetSession();
    this.rpc = ctx.mode === "rpc";
    this.rpcClosing = false;
    const branch = reason === "new" ? [] : ctx.sessionManager.getBranch();
    for (const entry of branch) {
      if (entry?.type === "custom" && entry.customType === CANCELLED_START && typeof entry.data === "string") {
        this.cancelledPendingStarts.add(entry.data);
      }
    }
    const { paused, restored } = this.state.restore({ getBranch: () => branch }, reason);
    this.wire.reset();
    this.lastTurn = this.lastFallbackAssistantId = undefined;
    this.lastStatus = null;
    this.fallbackRetriedTurnSeqs.clear();
    if (reason !== "tree") applyFlags(this, ctx, restored);
    if (paused) {
      this.persist(ctx);
      ctx.ui.notify("Goal paused after reload. Use /goal resume to continue, or /goal clear to remove it.", "info");
    } else {
      this.sync(ctx);
    }
  }

  private terminal(ctx: Ctx): void {
    this.unsubscribe?.();
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    this.unsubscribe = ctx.ui.onTerminalInput(data => {
      if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) this.cancel(ctx);
      return undefined;
    });
  }

  private cancel(ctx: Ctx): void {
    this.cancelPendingCreate();
    this.state.cancelPending();
    const goal = this.state.goal;
    if (goal?.status === "usage_limited" && goal.nextRetryAt !== null) {
      goal.nextRetryAt = null;
      this.persist(ctx);
    }
  }

  private beforeCompact(event: SessionBeforeCompactEvent, ctx: Ctx): { cancel: true } | undefined {
    this.preparedActivity = undefined;
    if (this.internalAbort !== null) return { cancel: true };
    const goal = this.state.goal;
    if (event.signal.aborted || !this.goalActiveForCurrentRun(goal)) return undefined;
    this.preparedActivity = {
      sessionId: ctx.sessionManager.getSessionId(), goalId: goal.id, tools: collectToolActivity(event.branchEntries),
    };
    return undefined;
  }

  private compact(ctx: Ctx, fromExtension: boolean): void {
    this.wire.reset();
    const goal = this.state.goal;
    const prepared = this.preparedActivity;
    this.preparedActivity = this.postCompactContractAnchor = undefined;
    if (this.goalActiveForCurrentRun(goal) && !fromExtension) {
      const recentTools = prepared?.goalId === goal.id && prepared.sessionId === ctx.sessionManager.getSessionId()
        ? prepared.tools : collectToolActivity(branchBeforeLatestCompaction(ctx.sessionManager.getBranch()));
      const content = renderCompactGoalContract(goal, { recentTools, includeVerify: true });
      this.postCompactContractAnchor = { goalId: goal.id, content, anchorDigest: null };
    }
    this.persist(ctx);
  }

  private activeAnchor(): ContractAnchor | undefined {
    const anchor = this.postCompactContractAnchor;
    const goal = this.state.goal;
    return anchor && this.goalActiveForCurrentRun(goal) && anchor.goalId === goal.id ? anchor : undefined;
  }

  private context(event: ContextEvent, ctx: Ctx): ContextEventResult | undefined {
    const keep = (message: Message) => {
      if (message.role !== "custom" || message.customType !== EVENT_TYPE) return true;
      return message.content.length > 0 && !this.cancelledMessage(message);
    };
    const messages = event.messages.filter(keep);
    const filtered = messages.length !== event.messages.length ? { messages } : undefined;
    const anchor = this.activeAnchor();
    if (!anchor || messages.some(isContract)) return filtered;
    const index = summaryIndex(messages);
    const digest = index < 0 ? null : anchorDigest(messages[index]);
    if (!digest || (anchor.anchorDigest !== null && anchor.anchorDigest !== digest)) {
      this.postCompactContractAnchor = undefined;
      return filtered;
    }
    anchor.anchorDigest = digest;
    if (filtered) anchor.filtered = true;
    messages.splice(contractPosition(ctx, messages, index, keep), 0, {
      role: "custom", customType: "pi-persistent-contract", content: anchor.content,
      display: false, timestamp: messages[index].timestamp,
    });
    return { messages };
  }

  // A later guard handler can count the unfiltered Pi projection and overshoot
  // our anchor. Only repair that pair after all conversation transforms ran.
  private alignGuard(messages: Message[]): ContextEventResult | undefined {
    const anchor = this.activeAnchor();
    if (!anchor?.filtered) return undefined;
    const contract = messages.findIndex(m => m.role === "custom" && isContract(m) && m.content === anchor.content);
    const guard = messages.findIndex(isGuard);
    if (contract < 0 || guard <= contract) return undefined;
    const ordered = messages.slice();
    ordered.splice(contract, 0, ...ordered.splice(guard, 1));
    return { messages: ordered };
  }

  private boundaryDraft() {
    this.inFlightBoundaryDraftGen = this.state.goalGeneration;
    return this.state.draft();
  }

  // Pi commits the entire draft list after the last handler, even on abort.
  private reconcileBoundary(): void {
    const draftGen = this.inFlightBoundaryDraftGen;
    this.inFlightBoundaryDraftGen = null;
    if (draftGen !== null && this.state.goalGeneration > draftGen) this.pi.appendEntry(STATE_TYPE, this.state.snapshot());
  }

  private startTurn(): void {
    this.reconcileBoundary();
    const goal = this.state.goal;
    if (this.internalAbort === null && this.goalActiveForCurrentRun(goal)) this.claimActiveRun(goal.id);
    else this.activeGoalThisTurnId = null;
    this.lastStatus = null;
    this.wire.lastRequestMeta = null;
    this.lastTurn = undefined;
  }

  private toolGuard(): ToolCallEventResult | undefined {
    const goal = this.state.goal;
    if (this.internalAbort === "stop") return { block: true, terminate: true, reason: "Goal stopped" };
    const expired = this.goalActiveForCurrentRun(goal) && this.activeGoalThisTurnId === goal.id && remainingWallMs(goal) === 0;
    return this.internalAbort === "budget" || expired
      ? { block: true, terminate: true, reason: "Goal budget reached" } : undefined;
  }

  private finish(at: AtBoundary, kind?: GoalEventKind): BoundaryResult {
    const entries = [...at.event.entries, this.boundaryDraft()];
    if (kind) entries.push(goalMessage(kind, at.goal));
    this.sync(at.ctx);
    return { entries, continue: false };
  }

  private limit(at: AtBoundary, reason: BudgetReason): BoundaryResult {
    at.goal.budgetExceededReason = reason;
    this.state.transition("budget_limited");
    const decision = this.finish(at, "budget_limited");
    if (at.event.type === "turn_end") {
      this.internalAbort = "budget";
      at.ctx.abort();
    }
    return decision;
  }

  private chargeable(goal: GoalState | null, event: TurnEndEvent): goal is GoalState {
    return this.internalAbort === null && this.goalActiveForCurrentRun(goal) &&
      this.activeGoalThisTurnId === goal.id && event.outcome !== "aborted";
  }

  private waveDue(goal: GoalState, ctx: Ctx, event?: TurnEndEvent): boolean {
    if (goal.wavesDisabled) return false;
    if (goal.maxTurnsPerWave > 0 && goal.turnsInWave >= goal.maxTurnsPerWave) {
      // Let Pi's natural next turn report evidence once. Settlement still audits the goal.
      const canReport = goal.turnsInWave === goal.maxTurnsPerWave && !this.state.forceWaveNextTurn &&
        !(goal.maxWaves > 0 && goal.currentWave >= goal.maxWaves) &&
        goal.verifiedCompleteGen === this.state.goalGeneration && event?.toolResults.length === 1 &&
        event.toolResults[0].toolName === "update_goal" && event.toolResults[0].isError === false;
      if (!canReport) return true;
    }
    return contextWaveDue(goal, ctx, this.pi.getSettings?.());
  }

  // Pi normally commits turn_end even on abort. Also omit the persisted start
  // from its native projection (including future compaction input) when possible.
  private cancelledStartEdit(event: TurnEndEvent): Decision {
    if (this.internalAbort !== "stop" || !this.cancelledPendingStarts.size) return undefined;
    const entries = event.context.contextEntries;
    for (let i = entries.length - 1; i >= 0; i--) {
      const { sourceEntry: entry, messages } = entries[i];
      if (entry.type !== "custom_message" || entry.customType !== EVENT_TYPE || !pursuitDetails(entry.details)) continue;
      if (!messages.length || !this.cancelledPendingStarts.has(triggerKey(entry.details))) return undefined;
      return { entries: [...event.entries, { type: "context_edit", targetId: entry.id, replacement: null }] };
    }
    return undefined;
  }

  private async turnEnd(event: TurnEndEvent, ctx: Ctx): Promise<Decision> {
    if (event.message.role !== "assistant") return undefined;
    this.lastTurn = { id: event.messageEntryId, message: event.message, requestSeq: this.wire.lastRequestMeta?.requestSeq };
    const goal = this.state.goal;
    if (!this.chargeable(goal, event)) return undefined;
    goal.tokensUsed += tokenDeltaFromUsage(event.message.usage);
    goal.timeUsedSeconds = activeWallSec(goal);
    goal.turnsInWave++;
    goal.totalTurns++;
    goal.updatedAt = Date.now();
    const at = { goal, event, ctx };
    const budget = hardLimit(goal);
    if (budget) return this.limit(at, budget);
    if (event.outcome === "completed" && event.toolResults.length > 0 && this.waveDue(goal, ctx, event)) {
      const rotated = await this.rotate(at);
      if (rotated || this.state.goal !== goal || goal.status !== "active") return rotated;
    }
    updateStatusBar(ctx, this.state.data);
    return { entries: [...event.entries, this.boundaryDraft()] };
  }

  private async rotate(at: AtBoundary): Promise<Decision> {
    const { goal, event, ctx } = at;
    if (goal.maxWaves > 0 && goal.currentWave >= goal.maxWaves) return this.limit(at, "max_waves");
    if (event.entries.some(entry => entry.type === "compaction")) return undefined;
    const recentTools = collectToolActivity(ctx.sessionManager.getBranch(), event.entries);
    const summary = await this.operation(signal => waveHandoff(goal, {
      cwd: ctx.cwd, text: visible(this.lastTurn?.message), signal, recentTools,
    }));
    if (!summary || this.state.goal !== goal || goal.status !== "active") return undefined;
    const exhausted = hardLimit(goal);
    if (exhausted) return this.limit(at, exhausted);
    goal.currentWave++;
    goal.turnsInWave = goal.continuationsInWave = 0;
    goal.updatedAt = Date.now();
    this.state.forceWaveNextTurn = false;
    this.postCompactContractAnchor = undefined;
    this.wire.reset();
    const compaction: CompactionEntryDraft = {
      type: "compaction", summary, firstKeptEntryId: null,
      details: { source: WAVE_SOURCE, version: 1, snapshot: this.state.snapshot() },
    };
    this.sync(ctx);
    return {
      entries: [...event.entries, compaction, this.boundaryDraft(), goalMessage("wave_rotated", goal)],
      continue: true,
    };
  }

  private retryAllowed(meta: RequestMeta): boolean {
    const p = this.state.persistent;
    return meta.wireRoute === "openai-responses" && !meta.isOAuth && meta.wireModeUsed === "disabled" &&
      p.enabled && p.wireMode === "auto" && p.fallbackWireMode === null &&
      meta.userTurnSeq === this.wire.userTurnSeq && !this.fallbackRetriedTurnSeqs.has(meta.userTurnSeq);
  }

  private fallback(event: AgentBeforeSettleEvent, ctx: Ctx, turn?: Turn): Decision {
    const meta = this.wire.lastRequestMeta;
    if (!meta || !this.retryAllowed(meta) || !sameRequest(meta, turn, this.lastTurn)) return undefined;
    if (this.lastFallbackAssistantId === turn.id ||
        !isUnsupportedDisabledEffort400(meta.httpStatus, turn.message.errorMessage ?? "")) return undefined;
    this.lastFallbackAssistantId = turn.id;
    this.fallbackRetriedTurnSeqs.add(meta.userTurnSeq);
    this.state.persistent.fallbackWireMode = "experimental";
    this.wire.reset();
    ctx.ui.notify("Provider rejected disabled effort. Retrying once with experimental persistent reasoning.", "warning");
    return {
      entries: [...event.entries, { type: "context_edit", targetId: turn.id, replacement: null }, this.boundaryDraft()],
      continue: true,
    };
  }

  private block(at: AtBoundary, reason: string): BoundaryResult {
    at.goal.blocker = reason;
    this.state.transition("blocked");
    return this.finish(at, "blocked");
  }

  private problem(at: AtBoundary, turn?: Turn): BoundaryResult {
    const { event, goal } = at;
    if (event.outcome === "aborted") {
      this.state.transition("paused");
      return this.finish(at);
    }
    const error = turn?.message.errorMessage || this.lastTurn?.message.errorMessage || "Unknown provider failure";
    if (!rateLimited(this.lastStatus, error)) return this.block(at, `Provider error: ${error.slice(0, 1024)}`);
    this.state.transition("usage_limited");
    if (goal.quotaWaits >= goal.maxQuotaWaits) return this.finish(at, "usage_limited");
    // Reserve the busy session's idle promise now, without awaiting it. During
    // agent_settled isIdle() is already true and a new wait would resolve early.
    this.quotaIdle = this.waitForQuotaIdle?.();
    if (!this.quotaIdle) return this.finish(at, "usage_limited");
    goal.quotaWaits++;
    goal.nextRetryAt = Date.now() + goal.quotaBackoffSec * Math.min(4, goal.quotaWaits) * 1000;
    return this.finish(at);
  }

  private async verify(at: AtBoundary, turn: Turn): Promise<Audit> {
    const { goal, ctx } = at;
    if (hardLimit(goal)) return "limit";
    const startGen = this.state.goalGeneration;
    const deadlineMs = effectiveVerifyDeadlineMs(goal);
    const result = await this.operation(signal => runVerification(goal, ctx.cwd, { signal, cache: goal, deadlineMs }));
    if (!result || result.cancelled || this.state.goalGeneration !== startGen) return "cancelled";
    if (hardLimit(goal)) return "limit";
    if (result.passed && !hasProvenWorkspaceChange(goal, result) && goal.verifiedCompleteGen !== startGen) {
      unprovenPass(goal, result, turn);
      return "failed";
    }
    recordVerification(goal, result);
    if (result.passed) return "complete";
    countFailure(goal, result.errorHash);
    return "failed";
  }

  private async audit(at: AtBoundary, turn: Turn): Promise<Audit> {
    const { goal, ctx } = at;
    if (mechanical(goal)) return this.verify(at, turn);
    if (goal.verifiedCompleteGen === this.state.goalGeneration) return hardLimit(goal) ? "limit" : "complete";
    return this.auditProse(goal, ctx, turn);
  }

  private async auditProse(goal: GoalState, ctx: Ctx, turn: Turn): Promise<Audit> {
    const startGen = this.state.goalGeneration;
    const deadlineMs = effectiveVerifyDeadlineMs(goal);
    try {
      const result = await this.operation(signal => computeWorkspaceFingerprint(ctx.cwd, [], { signal, deadlineMs }));
      if (!result || this.state.goalGeneration !== startGen) return "cancelled";
      if (hardLimit(goal)) return "limit";
      countProse(goal, result.fp, turn);
      return "failed";
    } catch (error) {
      if (!(error instanceof VerificationInterrupted)) throw error;
      if (this.state.goalGeneration !== startGen) return "cancelled";
      if (hardLimit(goal)) return "limit";
      throw error;
    }
  }

  private async continueGoal(at: AtBoundary): Promise<Decision> {
    const { goal, event, ctx } = at;
    const generation = this.state.goalGeneration;
    if (this.state.forceWaveNextTurn || this.waveDue(goal, ctx)) {
      const rotated = await this.rotate(at);
      if (rotated || generation !== this.state.goalGeneration || ctx.hasPendingMessages()) return rotated;
    }
    goal.continuationsInWave++;
    goal.totalContinuations++;
    goal.updatedAt = Date.now();
    this.sync(ctx);
    return { entries: [...event.entries, this.boundaryDraft(), goalMessage("continuation", goal)], continue: true };
  }

  private async settleCompleted(at: AtBoundary, turn: Turn): Promise<Decision> {
    const { goal, ctx } = at;
    const limit = hardLimit(goal);
    if (limit) return this.limit(at, limit);
    if (ctx.hasPendingMessages() || goal.lastAccountedTurnId === turn.id) return undefined;
    const startGen = this.state.goalGeneration;
    const result = await this.audit(at, turn);
    if (startGen !== this.state.goalGeneration) return undefined;
    if (result === "limit") return this.limit(at, hardLimit(goal) ?? "wall");
    if (ctx.hasPendingMessages()) return undefined;
    if (result === "cancelled") return this.state.forceWaveNextTurn ? this.continueGoal(at) : undefined;
    goal.lastAccountedTurnId = turn.id;
    return this.afterAudit(at, result);
  }

  private afterAudit(at: AtBoundary, result: "complete" | "failed"): Decision | Promise<Decision> {
    const { goal } = at;
    const afterCheck = hardLimit(goal);
    if (afterCheck) return this.limit(at, afterCheck);
    if (result === "complete") {
      this.state.transition("complete");
      return this.finish(at, "complete");
    }
    if (goal.noProgressStreak >= goal.maxNoProgress) {
      return this.block(at, goal.lastVerifySummary ?? "Repeated or empty responses without progress.");
    }
    return this.continueGoal(at);
  }

  private async beforeSettle(event: AgentBeforeSettleEvent, ctx: Ctx): Promise<Decision> {
    this.reconcileBoundary();
    if (this.internalAbort !== null) return undefined;
    const goal = this.state.goal;
    if (event.outcome !== "error" && !this.goalActiveForCurrentRun(goal)) return undefined;
    const turn = lastAssistant(event);
    if (event.outcome === "error") {
      const retry = this.fallback(event, ctx, turn);
      if (retry) return retry;
    }
    if (!this.goalActiveForCurrentRun(goal)) return undefined;
    const at = { ctx, goal, event };
    if (event.outcome !== "completed") return this.problem(at, turn);
    return this.settleLatest(at, this.lastTurn ?? turn);
  }

  private async settleLatest(at: AtBoundary, latest?: Turn): Promise<Decision> {
    const { goal } = at;
    if (!latest) return undefined;
    try {
      return await this.settleCompleted(at, latest);
    } catch (error) {
      if (this.state.goal !== goal || goal.status !== "active") return undefined;
      return this.block(at, `Could not verify progress. ${(error as Error).message.slice(0, 1024)}`);
    }
  }

  private scheduleRetry(ctx: Ctx, goal: GoalState, idle: Promise<void>): void {
    const startGen = this.state.goalGeneration;
    const remaining = Math.max(0, goal.nextRetryAt! - Date.now());
    clearTimeout(this.state.backoffTimer);
    const timer = setTimeout(async () => {
      await idle;
      // Queued pause/clear/input may have run after the timer fired, before
      // Pi resolved the original idle promise. Never touch a stale context.
      if (this.state.backoffTimer !== timer) return;
      this.state.backoffTimer = undefined;
      if (this.state.goalGeneration !== startGen || goal.status !== "usage_limited" || !ctx.isIdle()) return;
      if (goal.nextRetryAt && goal.nextRetryAt > Date.now()) return this.scheduleRetry(ctx, goal, idle);
      this.state.transition("active");
      this.persist(ctx, "on-dispatch");
      this.dispatchPursuit(ctx, "resumed", goal);
    }, Math.min(remaining, 2_147_483_647));
    this.state.backoffTimer = timer.unref();
  }

  private settled(ctx: Ctx, aborted: boolean): void {
    this.reconcileBoundary();
    const goal = this.state.goal;
    const wasInternalAbort = this.internalAbort !== null;
    const wasOwned = this.goalActiveForCurrentRun(goal);
    const idle = this.quotaIdle;
    this.quotaIdle = undefined;
    this.resetRun();
    if (wasInternalAbort) {
      this.sync(ctx);
      return;
    }
    if (aborted && wasOwned) {
      this.state.transition("paused");
      this.persist(ctx);
      ctx.ui.notify("Goal paused. Use /goal resume to continue.", "info");
    } else if (!aborted && idle && goal?.status === "usage_limited" && goal.nextRetryAt !== null) {
      this.scheduleRetry(ctx, goal, idle);
    }
  }

  private registerSession(): void {
    const { pi } = this;
    pi.on("session_start", (event, ctx) => {
      if (typeof pi.registerVirtualModel === "function" && typeof ctx.modelRegistry?.find === "function") {
        syncVirtualModelsFromRegistry(pi, ctx.modelRegistry);
      }
      this.restore(ctx, event.reason);
      this.terminal(ctx);
    });
    pi.on("session_tree", (_event, ctx) => this.restore(ctx, "tree"));
    pi.on("session_before_switch", () => this.cancelSessionWork());
    pi.on("session_before_fork", () => this.cancelSessionWork());
    pi.on("session_shutdown", () => {
      this.resetSession();
      this.unsubscribe?.();
      this.unsubscribe = undefined;
    });
    pi.on("session_before_compact", (event, ctx) => this.beforeCompact(event, ctx));
    pi.on("session_compact_failed", () => { this.preparedActivity = undefined; });
    pi.on("session_compact", (event, ctx) => this.compact(ctx, event.fromExtension));
    pi.on("context", (event, ctx) => this.context(event, ctx));
    pi.on("context_with_system", ({ messages }) => this.alignGuard(messages));
    pi.on("message_end", ({ message }) => {
      if (message.role !== "custom" || !this.cancelledMessage(message)) return undefined;
      return { message: { ...message, content: "", display: false } };
    });
  }

  private prepareRequest(payload: unknown, ctx: Ctx) {
    this.activeTriggerKey = null;
    const { persistent, goal } = this.state;
    const inactive = persistent.origin === "goal" && (this.isDeferredGoal(goal) || this.isolatedWireGoalId === goal?.id);
    return this.wire.prepare(payload, ctx, inactive ? { ...persistent, enabled: false, origin: null } : persistent);
  }

  register(): void {
    this.registerSession();
    const { pi, wire, state } = this;
    pi.on("input", (_event, ctx) => this.cancel(ctx));
    pi.on("before_agent_start", (event, ctx) => this.beforeAgentStart(event, ctx));
    pi.on("agent_start", (_event, ctx) => this.cancel(ctx));
    pi.on("turn_start", () => this.startTurn());
    pi.on("before_provider_request", (event, ctx) => this.prepareRequest(event.payload, ctx));
    pi.on("after_provider_response", event => {
      this.lastStatus = event.status;
      wire.response(event.status);
    });
    pi.on("tool_call", () => this.toolGuard());
    pi.on("tool_result", (event, ctx) => maskToolResult(event, ctx, this.goalActiveForCurrentRun(state.goal) ? state.goal : null));
    pi.on("turn_end", (event, ctx) => this.cancelledStartEdit(event) ?? this.turnEnd(event, ctx));
    pi.on("agent_before_settle", (event, ctx) => this.beforeSettle(event, ctx));
    pi.on("agent_settled", (event, ctx) => this.settled(ctx, event.aborted));
  }
}
