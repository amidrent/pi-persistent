import { randomUUID } from "node:crypto";
import type { CustomEntryDraft } from "@earendil-works/pi-coding-agent";
import {
  CONTRACT_ANCHOR_TYPE, isRecord, STATE_TYPE, WAVE_SOURCE, type PersistedContractAnchor,
  type GoalRequest, type GoalState, type GoalStatus, type Limits, type MaskedLogRef, type Origin,
  type BudgetReason, type InitialBaseline, type PersistedSnapshot, type PersistentState,
} from "../types.ts";
import { validDeliverablePath, validDuration } from "./parse.ts";

function initialSnapshot(): PersistedSnapshot {
  return {
    version: 1, goalGeneration: 0, goal: null, statusBarEnabled: true,
    persistent: {
      enabled: false, origin: null, wireMode: "auto", fallbackWireMode: null,
      deadlineSec: 86400, activatedAt: null, deadlineAt: null,
    },
  };
}

function newGoal(request: GoalRequest, generation: number, now: number, baseline?: InitialBaseline): GoalState {
  const { escalatePersistent, ...config } = request.config;
  return {
    verifyCmds: [], deliverables: [], verifyTimeoutSec: 120,
    tokenBudget: null, wallBudgetSec: null,
    wavesDisabled: false, maxTurnsPerWave: 0, waveContextPct: "auto", maxWaves: 10,
    maxNoProgress: 3, maskBytes: 6144, maxQuotaWaits: 3, quotaBackoffSec: 60,
    ...structuredClone(config),
    ...(request.escalatePersistent === true || escalatePersistent === true ? { escalatePersistent: true } : {}),
    id: randomUUID(), generation, objective: request.objective, status: "active",
    persistentLinked: false, createdAt: now, updatedAt: now, completedAt: null,
    wallStartedAt: now, wallPausedAccumMs: 0, timeUsedSeconds: 0, tokensUsed: 0,
    currentWave: 1, turnsInWave: 0, totalTurns: 0,
    continuationsInWave: 0, totalContinuations: 0,
    maskedToolOutputs: 0, maskedBytesSaved: 0, recentMaskedLogs: [], quotaWaits: 0, nextRetryAt: null,
    noProgressStreak: 0, falseDoneIntercepts: 0,
    initialWorkspaceFp: baseline?.fp ?? null, initialWorkspaceFpState: baseline?.state ?? "legacy",
    ...(baseline?.state === "captured" ? { initialWorkspaceFpVersion: 2 as const } : {}),
    lastWorkspaceFp: null, lastWorkspaceFpComplete: false,
    lastErrorHash: null, lastErrorTail: null, lastVerifyStatus: null,
    lastVerifyExitCode: null, lastVerifySummary: null,
    lastTurnDigest: null, lastAccountedTurnId: null,
    verifiedCompleteFp: null, verifiedCompleteGen: null,
    blocker: null, budgetExceededReason: null,
  };
}

// Treat session entries as untrusted data. Validate each field before enabling
// any stored verifier, and keep searching the branch past corrupt snapshots.
type Check = (v: unknown) => boolean;
const flag: Check = v => typeof v === "boolean";
const text: Check = v => typeof v === "string" && !!v.trim() && !v.includes("\0");
const count: Check = v => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const positive: Check = v => count(v) && v !== 0;
const optional = (check: Check): Check => v => v === null || check(v);
const missingOr = (check: Check): Check => v => v === undefined || check(v);
const oneOf = (...values: unknown[]): Check => v => values.includes(v);
const nullableText = optional(v => typeof v === "string");
const nullableCount = optional(count);
const nullableDate = optional(v => count(v) && Number(v) <= 8.64e15);

const anchorKeys = ["goalId", "compactionId", "digest", "content"] as const;

export function isValidContractAnchor(data: unknown): data is PersistedContractAnchor {
  return isRecord(data) && Reflect.ownKeys(data).length === anchorKeys.length + 1 &&
    Object.hasOwn(data, "version") && data.version === 1 &&
    anchorKeys.every(key => Object.hasOwn(data, key) && text(data[key]));
}

export function restoreContractAnchor(
  branch: readonly unknown[], goalId: string, compactionId: string, digest: string,
): PersistedContractAnchor | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== CONTRACT_ANCHOR_TYPE) continue;
    const { data } = entry;
    if (isValidContractAnchor(data) && data.goalId === goalId && data.compactionId === compactionId && data.digest === digest) {
      return data;
    }
  }
  return undefined;
}

export const MAX_MASKED_LOGS = 5;
export const MAX_MASKED_TOOL_CHARS = 64;
const MAX_MASKED_PATH_CHARS = 512;

function printable(value: unknown, limit: number): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value);
}

export function isValidMaskedLogRef(entry: unknown): entry is MaskedLogRef {
  return isRecord(entry) && Reflect.ownKeys(entry).length === 3 &&
    Object.hasOwn(entry, "tool") && Object.hasOwn(entry, "path") && Object.hasOwn(entry, "savedBytes") &&
    printable(entry.tool, MAX_MASKED_TOOL_CHARS) && printable(entry.path, MAX_MASKED_PATH_CHARS) && count(entry.savedBytes);
}

function projectMaskedLogRef({ tool, path, savedBytes }: MaskedLogRef): MaskedLogRef {
  return { tool, path, savedBytes };
}

export function normalizeMaskedLogRef(entry: unknown): MaskedLogRef | undefined {
  return isValidMaskedLogRef(entry) ? projectMaskedLogRef(entry) : undefined;
}

const persistentFields: Record<keyof PersistentState, Check> = {
  enabled: flag, origin: oneOf(null, "manual", "goal", "cli"),
  deadlineSec: validDuration, activatedAt: nullableDate, deadlineAt: nullableDate,
  wireMode: oneOf("auto", "disabled", "experimental"), fallbackWireMode: oneOf(null, "experimental"),
};

const goalFields: Record<keyof GoalState, Check> = {
  id: text, generation: count, objective: text, persistentLinked: flag,
  escalatePersistent: missingOr(flag),
  handoffNote: missingOr(nullableText),
  status: oneOf("active", "paused", "blocked", "usage_limited", "budget_limited", "complete"),
  verifyCmds: v => Array.isArray(v) && v.every(text),
  verifyAll: missingOr(flag),
  deliverables: v => Array.isArray(v) && v.every(p => typeof p === "string" && validDeliverablePath(p)),
  verifyTimeoutSec: validDuration, tokenBudget: optional(positive), wallBudgetSec: optional(validDuration),
  wavesDisabled: flag, maxTurnsPerWave: count, maxWaves: count,
  waveContextPct: v => v === "auto" || (positive(v) && Number(v) <= 100), maxNoProgress: positive,
  maskBytes: count, maxQuotaWaits: count, quotaBackoffSec: validDuration,
  createdAt: count, updatedAt: count, completedAt: nullableCount, wallStartedAt: count,
  wallPausedAccumMs: count, timeUsedSeconds: count, tokensUsed: count,
  currentWave: positive, turnsInWave: count, totalTurns: count,
  continuationsInWave: count, totalContinuations: count,
  maskedToolOutputs: count, maskedBytesSaved: count, quotaWaits: count, nextRetryAt: nullableDate,
  recentMaskedLogs: v => v === undefined || (Array.isArray(v) && v.length <= MAX_MASKED_LOGS && v.every(isValidMaskedLogRef)),
  noProgressStreak: count, falseDoneIntercepts: count,
  initialWorkspaceFp: missingOr(nullableText),
  initialWorkspaceFpState: missingOr(oneOf("captured", "incomplete", "legacy")),
  initialWorkspaceFpVersion: missingOr(v => v === 2),
  lastWorkspaceFp: nullableText, lastWorkspaceFpComplete: flag, lastErrorHash: nullableText,
  lastErrorTail: nullableText, lastVerifyStatus: oneOf(null, "pass", "fail"),
  lastVerifyExitCode: nullableCount, lastVerifySummary: nullableText, lastTurnDigest: nullableText,
  lastAccountedTurnId: nullableText, verifiedCompleteFp: nullableText, verifiedCompleteGen: nullableCount,
  blocker: nullableText, budgetExceededReason: oneOf(null, "tokens", "wall", "max_waves"),
};

function matches<T extends object>(value: unknown, fields: Record<keyof T, Check>): value is T {
  return isRecord(value) && (Object.keys(fields) as (keyof T & string)[]).every(k => fields[k](value[k]));
}

function snapshotHeader(data: unknown): data is Record<string, unknown> {
  return isRecord(data) && data.version === 1 && count(data.goalGeneration) && flag(data.statusBarEnabled);
}

function validBaseline({ initialWorkspaceFp: fp, initialWorkspaceFpState: state }: Partial<GoalState>): boolean {
  if (state === undefined) return fp === undefined || fp === null;
  return state === "captured" ? typeof fp === "string" : fp === null;
}

function validSnapshot(data: unknown): data is PersistedSnapshot {
  if (!snapshotHeader(data)) return false;
  const { persistent, goal } = data;
  if (!matches<PersistentState>(persistent, persistentFields)) return false;
  if (persistent.enabled !== (persistent.origin !== null)) return false;
  if (goal !== null && !matches<GoalState>(goal, goalFields)) return false;
  if (goal && (goal.generation !== data.goalGeneration || !validBaseline(goal))) return false;
  return !!goal?.persistentLinked === (persistent.origin === "goal");
}

function candidate(entry: unknown): unknown {
  if (!isRecord(entry)) return;
  if (entry.type === "custom" && entry.customType === STATE_TYPE) return entry.data;
  if (entry.type !== "compaction" || !isRecord(entry.details)) return;
  if (entry.details.source === WAVE_SOURCE && entry.details.version === 1) return entry.details.snapshot;
  return undefined;
}

interface Branch {
  getBranch(): readonly unknown[];
}

export function restoreFromBranch(manager: Branch): PersistedSnapshot | undefined {
  const entries = manager.getBranch();
  for (let i = entries.length - 1; i >= 0; i--) {
    const data = candidate(entries[i]);
    if (!validSnapshot(data)) continue;
    const saved = structuredClone(data);
    if (saved.goal) {
      saved.goal.initialWorkspaceFp ??= null;
      saved.goal.initialWorkspaceFpState ??= "legacy";
      saved.goal.recentMaskedLogs = (saved.goal.recentMaskedLogs ?? []).map(projectMaskedLogRef);
    }
    return saved;
  }
  return undefined;
}

function activeWallMs(goal: GoalState, now: number): number {
  const active = goal.status === "active" ? Math.max(0, now - goal.wallStartedAt) : 0;
  return goal.wallPausedAccumMs + active;
}

export function activeWallSec(goal: GoalState, now = Date.now()): number {
  return Math.floor(activeWallMs(goal, now) / 1000);
}

export function remainingWallMs(goal: GoalState, now = Date.now()): number | null {
  if (goal.wallBudgetSec === null) return null;
  return Math.max(0, goal.wallBudgetSec * 1000 - activeWallMs(goal, now));
}

export function effectiveVerifyDeadlineMs(goal: GoalState, now = Date.now()): number {
  return now + Math.min(goal.verifyTimeoutSec * 1000, remainingWallMs(goal, now) ?? Infinity);
}

export function hardLimit(goal: GoalState, now = Date.now()): BudgetReason | undefined {
  if (goal.tokenBudget !== null && goal.tokensUsed >= goal.tokenBudget) return "tokens";
  return remainingWallMs(goal, now) === 0 ? "wall" : undefined;
}

function waveLimitReached(goal: GoalState, proposed: number, disabled?: boolean): boolean {
  return goal.budgetExceededReason === "max_waves" && !disabled && proposed > 0 && proposed <= goal.currentWave;
}

function resumeError(goal: GoalState, limits: Partial<Limits>, now = Date.now()): string | undefined {
  if (goal.status === "complete") return "Goal already complete.";
  if (goal.status === "active") return "Goal already active.";
  const proposed = { ...goal, ...limits };
  if (proposed.tokenBudget !== null && proposed.tokenBudget <= goal.tokensUsed) {
    return `Raise --tokens above ${goal.tokensUsed} or use --tokens 0.`;
  }
  if (proposed.wallBudgetSec !== null && proposed.wallBudgetSec <= activeWallSec(goal, now)) {
    return `Raise --wall above ${activeWallSec(goal, now)}s or use --wall 0.`;
  }
  if (waveLimitReached(goal, proposed.maxWaves, limits.wavesDisabled)) {
    return `Raise --waves above ${goal.currentWave}, use --waves 0 or --no-waves.`;
  }
  return undefined;
}

/** One store per extension instance. Only the snapshot belongs in the session. */
export class SessionState {
  data = initialSnapshot();
  opAbortController?: AbortController;
  backoffTimer?: ReturnType<typeof setTimeout>;
  forceWaveNextTurn = false;

  get goal() { return this.data.goal; }
  get persistent() { return this.data.persistent; }
  get goalGeneration() { return this.data.goalGeneration; }

  snapshot(): PersistedSnapshot {
    return structuredClone(this.data);
  }

  draft(): CustomEntryDraft {
    return { type: "custom", customType: STATE_TYPE, data: this.snapshot() };
  }

  cancelPending(): void {
    clearTimeout(this.backoffTimer);
    this.backoffTimer = undefined;
    this.opAbortController?.abort();
    this.opAbortController = undefined;
  }

  private advance(): void {
    this.cancelPending();
    this.forceWaveNextTurn = false;
    this.data.goalGeneration++;
    if (this.goal) this.goal.generation = this.goalGeneration;
  }

  restore(manager: Branch, reason: "startup" | "new" | "fork" | "resume" | "reload" | "tree", now = Date.now()) {
    const generation = this.goalGeneration;
    const saved = reason === "new" ? undefined : restoreFromBranch(manager);
    this.data = saved ?? initialSnapshot();
    this.data.goalGeneration = Math.max(generation, this.goalGeneration);
    this.advance();
    const paused = reason !== "new" && this.goal?.status === "active";
    if (paused) {
      const goal = this.goal!;
      const freezeAt = reason === "reload" ? now : Math.min(now, Math.max(goal.wallStartedAt, goal.updatedAt));
      this.transition("paused", freezeAt);
      goal.updatedAt = now;
      goal.wallStartedAt = now;
    }
    return { restored: !!saved, paused };
  }

  setPersistent(origin: Origin | null, now = Date.now()): void {
    const p = this.persistent;
    p.enabled = origin !== null;
    p.origin = origin;
    p.activatedAt = p.enabled ? now : null;
    p.deadlineAt = p.enabled ? now + p.deadlineSec * 1000 : null;
    if (this.goal) this.goal.persistentLinked = origin === "goal";
    if (origin === null && this.goal?.escalatePersistent) this.goal.escalatePersistent = false;
  }

  private unlink(): void {
    if (this.goal?.persistentLinked) this.setPersistent(null);
  }

  create(request: GoalRequest, now = Date.now(), baseline?: InitialBaseline): GoalState {
    this.unlink();
    this.data.goal = null;
    this.advance();
    const goal = newGoal(request, this.goalGeneration, now, baseline);
    this.data.goal = goal;
    if (request.persistent && !this.persistent.enabled) this.setPersistent("goal", now);
    return goal;
  }

  clear(): void {
    this.unlink();
    this.data.goal = null;
    this.advance();
  }

  transition(status: GoalStatus, now = Date.now()): void {
    const goal = this.goal;
    if (!goal || goal.status === status || goal.status === "complete") return;
    goal.wallPausedAccumMs = activeWallMs(goal, now);
    goal.timeUsedSeconds = Math.floor(goal.wallPausedAccumMs / 1000);
    goal.wallStartedAt = now;
    goal.updatedAt = now;
    goal.status = status;
    goal.nextRetryAt = null;
    this.advance();
    if (status === "complete") {
      goal.completedAt = now;
      this.unlink();
    }
  }

  resume(limits: Partial<Limits>, now = Date.now()): string | undefined {
    const goal = this.goal;
    if (!goal) return "No goal is set.";
    const problem = resumeError(goal, limits, now);
    if (problem) return problem;
    Object.assign(goal, limits);
    goal.blocker = goal.budgetExceededReason = null;
    goal.lastErrorHash = goal.lastTurnDigest = goal.lastVerifyStatus = null;
    goal.noProgressStreak = goal.quotaWaits = 0;
    this.transition("active", now);
    return undefined;
  }
}
