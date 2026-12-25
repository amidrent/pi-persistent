export const STATE_TYPE = "pi-persistent";
export const EVENT_TYPE = "pi-persistent-event";
export const CONTRACT_ANCHOR_TYPE = "pi-persistent-contract-anchor";
export const WAVE_SOURCE = "pi-persistent-wave";

type WireMode = "auto" | "disabled" | "experimental";
export type Origin = "manual" | "cli" | "goal";
export interface PersistentState {
  enabled: boolean;
  origin: Origin | null;
  wireMode: WireMode;
  fallbackWireMode: "experimental" | null;
  deadlineSec: number;
  activatedAt: number | null;
  deadlineAt: number | null;
}

export interface VerificationConfig {
  verifyAll?: boolean;
  verifyCmds: string[];
  deliverables: string[];
  verifyTimeoutSec: number;
}

export type WaveContext = "auto" | number;
export interface MaskedLogRef { tool: string; path: string; savedBytes: number }
export interface ToolActivityEntry { tool: string; callId: string; status: "ok" | "error" | "unresolved" }

export interface Limits {
  tokenBudget: number | null;
  wallBudgetSec: number | null;
  maxWaves: number;
  wavesDisabled: boolean;
  maxTurnsPerWave?: number;
  waveContextPct?: WaveContext;
}

export interface GoalConfig extends VerificationConfig, Limits {
  escalatePersistent?: boolean;
  maxTurnsPerWave: number;
  waveContextPct: WaveContext;
  maxNoProgress: number;
  maskBytes: number;
  quotaBackoffSec: number;
  maxQuotaWaits: number;
}

export type GoalStatus = "active" | "paused" | "budget_limited" | "usage_limited" | "blocked" | "complete";
export type BudgetReason = "tokens" | "wall" | "max_waves";

export type InitialBaseline =
  | { state: "captured"; fp: string }
  | { state: "incomplete" | "legacy"; fp: null };

export interface GoalState extends GoalConfig {
  id: string;
  generation: number;
  objective: string;
  status: GoalStatus;
  persistentLinked: boolean;
  handoffNote?: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  wallStartedAt: number;
  wallPausedAccumMs: number;
  timeUsedSeconds: number;
  tokensUsed: number;
  currentWave: number;
  turnsInWave: number;
  totalTurns: number;
  continuationsInWave: number;
  totalContinuations: number;
  maskedToolOutputs: number;
  maskedBytesSaved: number;
  recentMaskedLogs?: MaskedLogRef[];
  quotaWaits: number;
  nextRetryAt: number | null;
  noProgressStreak: number;
  falseDoneIntercepts: number;
  initialWorkspaceFp: string | null;
  initialWorkspaceFpState: InitialBaseline["state"];
  initialWorkspaceFpVersion?: 2;
  lastWorkspaceFp: string | null;
  lastWorkspaceFpComplete: boolean;
  lastErrorHash: string | null;
  lastErrorTail: string | null;
  lastVerifyStatus: "pass" | "fail" | null;
  lastVerifyExitCode: number | null;
  lastVerifySummary: string | null;
  lastTurnDigest: string | null;
  lastAccountedTurnId: string | null;
  verifiedCompleteFp: string | null;
  verifiedCompleteGen: number | null;
  blocker: string | null;
  budgetExceededReason: BudgetReason | null;
}

export interface PersistedContractAnchor {
  version: 1;
  goalId: string;
  compactionId: string;
  digest: string;
  content: string;
}

export interface PersistedSnapshot {
  version: 1;
  goalGeneration: number;
  persistent: PersistentState;
  goal: GoalState | null;
  statusBarEnabled: boolean;
}

export interface GoalRequest {
  objective: string;
  persistent?: boolean;
  escalatePersistent?: boolean;
  replace?: boolean;
  config: Partial<GoalConfig>;
}

export type GoalCommand =
  | { kind: "status" | "pause" | "clear" | "wave" }
  | { kind: "resume"; limits: Partial<Limits> }
  | { kind: "statusbar"; value: "on" | "off" | "toggle" }
  | { kind: "create"; request: GoalRequest }
  | { kind: "error"; error: string };

export type PersistCommand =
  | { kind: "status" | "toggle" | "on" | "off" }
  | { kind: "wire"; mode: WireMode }
  | { kind: "deadline"; seconds: number }
  | { kind: "error"; error: string };

export type GoalEventKind = GoalStatus | "resumed" | "cleared" | "continuation" | "wave_rotated";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
