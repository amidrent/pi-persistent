import { matchesKey } from "@earendil-works/pi-tui";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type {
  AgentBeforeSettleEvent, BoundaryResult, BoundaryState, CompactionEntryDraft,
  ContextEvent, ContextEventResult, ExtensionAPI, ExtensionContext, SessionStartEvent,
  ToolCallEventResult, TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { STATE_TYPE, WAVE_SOURCE, type BudgetReason, type GoalEventKind, type GoalState, type ToolActivityEntry } from "../types.ts";
import { resolveAutoWaveThresholdTokens, resolveCompactionSettings } from "../state/pi-config.ts";
import { activeWallSec, SessionState } from "../state/store.ts";
import { anchorDigest } from "../model-layer/controls.ts";
import { syncVirtualModelsFromRegistry } from "../model-layer/virtual-models.ts";
import { isUnsupportedDisabledEffort400, WireAdapter, type RequestMeta } from "../model-layer/wire.ts";
import { maskToolResult } from "../masking/mask.ts";
import { computeWorkspaceFingerprint } from "../verify/fingerprint.ts";
import { normalizeVisibleText, turnDigest } from "../verify/normalize.ts";
import { runVerification } from "../verify/runner.ts";
import { updateStatusBar } from "../ui/render.ts";
import { applyFlags } from "./commands.ts";
import type { LoopHost } from "./host.ts";
import { branchBeforeLatestCompaction, collectToolActivity } from "./invariants.ts";
import { goalMessage, mechanical, renderCompactGoalContract, waveHandoff } from "./prompts.ts";
import { recordVerification, syncGoalTools } from "./tools.ts";

type Ctx = ExtensionContext;
type Decision = BoundaryResult | undefined;
type AtBoundary = { event: AgentBeforeSettleEvent | TurnEndEvent; ctx: Ctx; goal: GoalState };
interface Turn { id: string; message: AssistantMessage; requestSeq?: number }
interface ContractAnchor { goalId: string; content: string; anchorDigest: string | null }
interface PreparedActivity { sessionId: string; goalId: string; tools: ToolActivityEntry[] }

export function tokenDeltaFromUsage(usage?: Partial<Usage>): number {
  if (!usage) return 0;
  const total = usage.totalTokens;
  if (typeof total === "number" && Number.isFinite(total)) return Math.max(0, Math.round(total));
  const counts = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  const sum = counts.reduce<number>((n, v) => n + (Number.isFinite(Number(v)) ? Number(v) : 0), 0);
  return Math.max(0, Math.round(sum));
}

function hardLimit(goal: GoalState): BudgetReason | undefined {
  if (goal.tokenBudget !== null && goal.tokensUsed >= goal.tokenBudget) return "tokens";
  if (goal.wallBudgetSec !== null && activeWallSec(goal) >= goal.wallBudgetSec) return "wall";
  return undefined;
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

function isContract(message?: ContextEvent["messages"][number]): boolean {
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
function boundaryPosition(ctx: Ctx): number {
  const projection = ctx.sessionManager.buildSessionProjection?.();
  const compaction = projection?.entries[0]?.sourceEntry;
  if (!projection || compaction?.type !== "compaction") return 0;
  const counts = new Map<string, number>();
  for (const { sourceEntry, messages } of projection.entries) {
    if (messages.length) counts.set(sourceEntry.id, messages.filter(m => m.role !== "system").length);
  }
  let position = 0;
  for (const entry of ctx.sessionManager.getBranch()) {
    position += counts.get(entry.id) ?? 0;
    if (entry.id === compaction.id) return position;
  }
  return 0;
}

function contractPosition(ctx: Ctx, messages: ContextEvent["messages"], summary: number): number {
  let at = Math.min(Math.max(summary + 1, boundaryPosition(ctx)), messages.length);
  while (at < messages.length) {
    const message = messages[at];
    const guard = message.role === "custom" && message.customType === "darkfactory-compaction-guard";
    if (message.role !== "toolResult" && !guard) break;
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

// Pi 1.10 RPC waits for idle before emitting session_shutdown. During an
// asynchronous boundary only, observe the same close events as the host.
// Never read stdin, change default signal handling, or intercept raw commands.
function observeRpcClose(controller: AbortController): () => void {
  const abort = () => controller.abort();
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
  private internalBudgetAbort = false;
  private activeGoalThisTurnId: string | null = null;
  private lastTurn?: Turn;
  private lastStatus: number | null = null;
  private lastFallbackAssistantId?: string;
  private fallbackRetriedTurnSeqs = new Set<number>();
  private postCompactContractAnchor?: ContractAnchor;
  private preparedActivity?: PreparedActivity;
  private unsubscribe?: () => void;
  private rpc = false;

  constructor(readonly pi: ExtensionAPI) {}

  private sync(ctx: Ctx): void {
    const goal = this.state.goal;
    if (goal?.id !== this.postCompactContractAnchor?.goalId || goal?.status === "complete") {
      this.postCompactContractAnchor = undefined;
    }
    syncGoalTools(this.pi, goal?.status === "active");
    updateStatusBar(ctx, this.state.data);
  }

  persist(ctx: Ctx): void {
    this.pi.appendEntry(STATE_TYPE, this.state.snapshot());
    this.sync(ctx);
  }

  send(kind: GoalEventKind, goal: GoalState, triggerTurn: boolean): void {
    this.pi.sendMessage(goalMessage(kind, goal), { triggerTurn });
  }

  private beginOperation(native?: AbortSignal) {
    this.state.opAbortController?.abort();
    const controller = new AbortController();
    this.state.opAbortController = controller;
    const detach = this.rpc ? observeRpcClose(controller) : undefined;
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

  private restore(ctx: Ctx, reason: SessionStartEvent["reason"] | "tree"): void {
    this.preparedActivity = undefined;
    this.rpc = ctx.mode === "rpc";
    const { paused, restored } = this.state.restore(ctx.sessionManager, reason);
    this.wire.reset();
    this.lastTurn = this.lastFallbackAssistantId = this.postCompactContractAnchor = undefined;
    this.activeGoalThisTurnId = this.lastStatus = null;
    this.internalBudgetAbort = false;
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
    this.state.cancelPending();
    const goal = this.state.goal;
    if (goal?.status === "usage_limited" && goal.nextRetryAt !== null) {
      goal.nextRetryAt = null;
      this.persist(ctx);
    }
  }

  private compact(ctx: Ctx, fromExtension: boolean): void {
    this.wire.reset();
    const goal = this.state.goal;
    const prepared = this.preparedActivity;
    this.preparedActivity = this.postCompactContractAnchor = undefined;
    if (goal?.status === "active" && !fromExtension) {
      const recentTools = prepared?.goalId === goal.id && prepared.sessionId === ctx.sessionManager.getSessionId()
        ? prepared.tools : collectToolActivity(branchBeforeLatestCompaction(ctx.sessionManager.getBranch()));
      const content = renderCompactGoalContract(goal, { recentTools, includeVerify: true });
      this.postCompactContractAnchor = { goalId: goal.id, content, anchorDigest: null };
    }
    this.persist(ctx);
  }

  private context(event: ContextEvent, ctx: Ctx): ContextEventResult | undefined {
    const anchor = this.postCompactContractAnchor;
    const goal = this.state.goal;
    if (!anchor || goal?.status !== "active" || anchor.goalId !== goal.id) return undefined;
    if (event.messages.some(isContract)) return undefined;
    const messages = event.messages.slice();
    const index = summaryIndex(messages);
    const digest = index < 0 ? null : anchorDigest(messages[index]);
    if (!digest || (anchor.anchorDigest !== null && anchor.anchorDigest !== digest)) {
      this.postCompactContractAnchor = undefined;
      return undefined;
    }
    anchor.anchorDigest = digest;
    messages.splice(contractPosition(ctx, messages, index), 0, {
      role: "custom", customType: "pi-persistent-contract", content: anchor.content,
      display: false, timestamp: messages[index].timestamp,
    });
    return { messages };
  }

  private startTurn(): void {
    const goal = this.state.goal;
    this.activeGoalThisTurnId = goal?.status === "active" ? goal.id : null;
    this.lastStatus = null;
    this.wire.lastRequestMeta = null;
    this.lastTurn = undefined;
  }

  private toolGuard(): ToolCallEventResult | undefined {
    const goal = this.state.goal;
    const expired = goal?.status === "active" && this.activeGoalThisTurnId === goal.id &&
      goal.wallBudgetSec !== null && activeWallSec(goal) >= goal.wallBudgetSec;
    return this.internalBudgetAbort || expired
      ? { block: true, terminate: true, reason: "Goal budget reached" } : undefined;
  }

  private finish(at: AtBoundary, kind?: GoalEventKind): BoundaryResult {
    const entries = [...at.event.entries, this.state.draft()];
    if (kind) entries.push(goalMessage(kind, at.goal));
    this.sync(at.ctx);
    return { entries, continue: false };
  }

  private limit(at: AtBoundary, reason: BudgetReason): BoundaryResult {
    at.goal.budgetExceededReason = reason;
    this.state.transition("budget_limited");
    const decision = this.finish(at, "budget_limited");
    if (at.event.type === "turn_end") {
      this.internalBudgetAbort = true;
      at.ctx.abort();
    }
    return decision;
  }

  private chargeable(goal: GoalState | null, event: TurnEndEvent): goal is GoalState {
    return !this.internalBudgetAbort && goal?.status === "active" &&
      this.activeGoalThisTurnId === goal.id && event.outcome !== "aborted";
  }

  private waveDue(goal: GoalState, ctx: Ctx): boolean {
    if (goal.wavesDisabled) return false;
    if (goal.maxTurnsPerWave > 0 && goal.turnsInWave >= goal.maxTurnsPerWave) return true;
    return contextWaveDue(goal, ctx, this.pi.getSettings?.());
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
    if (event.outcome === "completed" && event.toolResults.length > 0 && this.waveDue(goal, ctx)) {
      const rotated = await this.rotate(at);
      if (rotated || this.state.goal !== goal || goal.status !== "active") return rotated;
    }
    updateStatusBar(ctx, this.state.data);
    return { entries: [...event.entries, this.state.draft()] };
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
      entries: [...event.entries, compaction, this.state.draft(), goalMessage("wave_rotated", goal)],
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
      entries: [...event.entries, { type: "context_edit", targetId: turn.id, replacement: null }, this.state.draft()],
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
    goal.quotaWaits++;
    goal.nextRetryAt = Date.now() + goal.quotaBackoffSec * Math.min(4, goal.quotaWaits) * 1000;
    return this.finish(at);
  }

  private async verify(at: AtBoundary): Promise<"complete" | "failed" | "cancelled"> {
    const { goal, ctx } = at;
    const startGen = this.state.goalGeneration;
    const result = await this.operation(signal => runVerification(goal, ctx.cwd, signal, goal));
    if (!result || result.cancelled || this.state.goalGeneration !== startGen) return "cancelled";
    recordVerification(goal, result);
    if (result.passed) return "complete";
    countFailure(goal, result.errorHash);
    return "failed";
  }

  private async audit(at: AtBoundary, turn: Turn): Promise<"complete" | "failed" | "cancelled"> {
    const { goal, ctx } = at;
    if (mechanical(goal)) return this.verify(at);
    if (goal.verifiedCompleteGen === this.state.goalGeneration) return "complete";
    const result = await this.operation(signal => computeWorkspaceFingerprint(ctx.cwd, [], {
      signal, deadlineMs: Date.now() + goal.verifyTimeoutSec * 1000,
    }));
    if (!result) return "cancelled";
    countProse(goal, result.fp, turn);
    return "failed";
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
    return { entries: [...event.entries, this.state.draft(), goalMessage("continuation", goal)], continue: true };
  }

  private async settleCompleted(at: AtBoundary, turn: Turn): Promise<Decision> {
    const { goal, ctx } = at;
    if (ctx.hasPendingMessages()) return undefined;
    const limit = hardLimit(goal);
    if (limit) return this.limit(at, limit);
    if (goal.lastAccountedTurnId === turn.id) return undefined;
    const startGen = this.state.goalGeneration;
    const result = await this.audit(at, turn);
    if (startGen !== this.state.goalGeneration || ctx.hasPendingMessages()) return undefined;
    if (result === "cancelled") return this.state.forceWaveNextTurn ? this.continueGoal(at) : undefined;
    goal.lastAccountedTurnId = turn.id;
    return this.afterAudit(at, result);
  }

  private afterAudit(at: AtBoundary, result: "complete" | "failed"): Decision | Promise<Decision> {
    const { goal } = at;
    if (result === "complete") {
      this.state.transition("complete");
      return this.finish(at, "complete");
    }
    const afterCheck = hardLimit(goal);
    if (afterCheck) return this.limit(at, afterCheck);
    if (goal.noProgressStreak >= goal.maxNoProgress) {
      return this.block(at, goal.lastVerifySummary ?? "Repeated or empty responses without progress.");
    }
    return this.continueGoal(at);
  }

  private async beforeSettle(event: AgentBeforeSettleEvent, ctx: Ctx): Promise<Decision> {
    const goal = this.state.goal;
    if (event.outcome !== "error" && goal?.status !== "active") return undefined;
    const turn = lastAssistant(event);
    if (event.outcome === "error") {
      const retry = this.fallback(event, ctx, turn);
      if (retry) return retry;
    }
    if (goal?.status !== "active") return undefined;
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

  private scheduleRetry(ctx: Ctx, goal: GoalState): void {
    const startGen = this.state.goalGeneration;
    const remaining = Math.max(0, goal.nextRetryAt! - Date.now());
    clearTimeout(this.state.backoffTimer);
    this.state.backoffTimer = setTimeout(() => {
      this.state.backoffTimer = undefined;
      if (this.state.goalGeneration !== startGen || goal.status !== "usage_limited" || !ctx.isIdle()) return;
      if (goal.nextRetryAt && goal.nextRetryAt > Date.now()) return this.scheduleRetry(ctx, goal);
      this.state.transition("active");
      this.persist(ctx);
      this.send("resumed", goal, true);
    }, Math.min(remaining, 2_147_483_647));
    this.state.backoffTimer.unref();
  }

  private settled(ctx: Ctx, aborted: boolean): void {
    this.activeGoalThisTurnId = null;
    if (this.internalBudgetAbort) {
      this.internalBudgetAbort = false;
      return;
    }
    const goal = this.state.goal;
    if (aborted && goal?.status === "active") {
      this.state.transition("paused");
      this.persist(ctx);
      ctx.ui.notify("Goal paused. Use /goal resume to continue.", "info");
    } else if (!aborted && goal?.status === "usage_limited" && goal.nextRetryAt !== null) {
      this.scheduleRetry(ctx, goal);
    }
  }

  register(): void {
    const { pi, wire, state } = this;
    pi.on("session_start", (event, ctx) => {
      if (typeof pi.registerVirtualModel === "function" && typeof ctx.modelRegistry?.find === "function") {
        syncVirtualModelsFromRegistry(pi, ctx.modelRegistry);
      }
      this.restore(ctx, event.reason);
      this.terminal(ctx);
    });
    pi.on("session_tree", (_event, ctx) => this.restore(ctx, "tree"));
    const leaveSession = () => {
      this.preparedActivity = undefined;
      state.cancelPending();
    };
    pi.on("session_before_switch", leaveSession);
    pi.on("session_shutdown", () => {
      leaveSession();
      this.unsubscribe?.();
      this.unsubscribe = undefined;
    });
    pi.on("session_before_compact", (event, ctx) => {
      const goal = state.goal;
      this.preparedActivity = !event.signal.aborted && goal?.status === "active" ? {
        sessionId: ctx.sessionManager.getSessionId(), goalId: goal.id, tools: collectToolActivity(event.branchEntries),
      } : undefined;
    });
    pi.on("session_compact_failed", () => { this.preparedActivity = undefined; });
    pi.on("session_compact", (event, ctx) => this.compact(ctx, event.fromExtension));
    pi.on("context", (event, ctx) => this.context(event, ctx));
    pi.on("input", (_event, ctx) => this.cancel(ctx));
    pi.on("before_agent_start", () => { wire.userTurnSeq++; });
    pi.on("agent_start", (_event, ctx) => this.cancel(ctx));
    pi.on("turn_start", () => this.startTurn());
    pi.on("before_provider_request", (event, ctx) => wire.prepare(event.payload, ctx, state.persistent));
    pi.on("after_provider_response", event => {
      this.lastStatus = event.status;
      wire.response(event.status);
    });
    pi.on("tool_call", () => this.toolGuard());
    pi.on("tool_result", (event, ctx) => maskToolResult(event, ctx, state.goal));
    pi.on("turn_end", (event, ctx) => this.turnEnd(event, ctx));
    pi.on("agent_before_settle", (event, ctx) => this.beforeSettle(event, ctx));
    pi.on("agent_settled", (event, ctx) => this.settled(ctx, event.aborted));
  }
}
