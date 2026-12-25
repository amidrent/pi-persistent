import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveAutoWaveThresholdTokens, resolveCompactionSettings } from "../state/pi-config.ts";
import type { GoalState } from "../types.ts";

export const AUTO_WAVE_BYTE_THRESHOLD = 44 * 1024 * 1024;
export const BYTE_REPLY_HEADROOM_CEILING = 48 * 1024 * 1024;
export const LAYER1_WARN_BYTE_THRESHOLD = 48 * 1024 * 1024;

export function tokenDeltaFromUsage(usage?: Partial<Usage>): number {
  if (!usage) return 0;
  const total = usage.totalTokens;
  if (typeof total === "number" && Number.isFinite(total)) return Math.max(0, Math.round(total));
  const counts = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite];
  const sum = counts.reduce<number>((n, v) => n + (Number.isFinite(Number(v)) ? Number(v) : 0), 0);
  return Math.max(0, Math.round(sum));
}

type EstimateTask =
  | { kind: "value"; value: unknown }
  | { kind: "exit"; object: object; start: number };

export function estimatePayloadBytes(payload: unknown): number {
  let total = 0;
  const inStack = new WeakSet<object>();
  const memo = new WeakMap<object, number>();
  const stack: EstimateTask[] = [{ kind: "value", value: payload }];
  while (stack.length) {
    const task = stack.pop()!;
    if (task.kind === "exit") {
      memo.set(task.object, total - task.start);
      inStack.delete(task.object);
      continue;
    }
    const value = task.value;
    if (value === null) {
      total += 4;
      continue;
    }
    if (typeof value === "string") {
      total += Buffer.byteLength(value, "utf8") + 2;
      continue;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      total += String(value).length;
      continue;
    }
    if (typeof value !== "object") continue;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      total += value.byteLength;
      continue;
    }
    if (inStack.has(value)) continue;
    const cached = memo.get(value);
    if (cached !== undefined) {
      total += cached;
      continue;
    }
    inStack.add(value);
    const start = total;
    if (Array.isArray(value)) {
      total += 2 + Math.max(0, value.length - 1);
      stack.push({ kind: "exit", object: value, start });
      for (let i = value.length - 1; i >= 0; i--) {
        const element = value[i];
        stack.push({ kind: "value", value: element === undefined ? null : element });
      }
      continue;
    }
    const entries: [string, unknown][] = [];
    for (const key of Object.keys(value)) {
      const child = (value as Record<string, unknown>)[key];
      if (child === undefined) continue;
      entries.push([key, child]);
    }
    total += 2 + Math.max(0, entries.length - 1);
    for (const [key] of entries) total += Buffer.byteLength(key, "utf8") + 3;
    stack.push({ kind: "exit", object: value, start });
    for (let i = entries.length - 1; i >= 0; i--) stack.push({ kind: "value", value: entries[i][1] });
  }
  return total;
}

export function contextWaveDue(goal: GoalState, ctx: ExtensionContext, settings: unknown, lastPayloadBytes: number | null): boolean {
  if (!goal.wavesDisabled && goal.waveContextPct === "auto" &&
      lastPayloadBytes !== null && lastPayloadBytes >= AUTO_WAVE_BYTE_THRESHOLD) return true;
  const usage = ctx.getContextUsage();
  if (!usage || usage.tokens == null || !(usage.contextWindow > 0)) return false;
  if (goal.waveContextPct === "auto") {
    const compaction = resolveCompactionSettings(settings, ctx.model);
    return usage.tokens >= resolveAutoWaveThresholdTokens(usage.contextWindow, compaction);
  }
  if (usage.percent === null) return false;
  return (usage.percent ?? usage.tokens / usage.contextWindow * 100) >= goal.waveContextPct;
}

export function turnsWaveDue(goal: GoalState): boolean {
  return goal.maxTurnsPerWave > 0 && goal.turnsInWave >= goal.maxTurnsPerWave;
}

export function waveBudgetExhausted(goal: GoalState): boolean {
  return goal.maxWaves > 0 && goal.currentWave >= goal.maxWaves;
}

export function hasSafeReplyHeadroom(ctx: ExtensionContext, settings: unknown, lastPayloadBytes: number | null): boolean {
  if (lastPayloadBytes !== null && lastPayloadBytes >= BYTE_REPLY_HEADROOM_CEILING) return false;
  const usage = ctx.getContextUsage();
  if (!usage || !(usage.contextWindow > 0)) return true;
  const compaction = resolveCompactionSettings(settings, ctx.model);
  if (!compaction.enabled) return usage.tokens == null || usage.tokens < usage.contextWindow;
  const compactAt = usage.contextWindow - compaction.reserveTokens;
  return compactAt > 0 && (usage.tokens == null || usage.tokens < compactAt);
}
