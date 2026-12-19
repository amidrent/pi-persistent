import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { EVENT_TYPE, type GoalState, type PersistedSnapshot } from "../types.ts";
import { activeWallSec } from "../state/store.ts";
import type { EffectiveThresholds, OverrideMismatch } from "../state/pi-config.ts";

function readable(value: string): string {
  return stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
}

function turns(count: number): string {
  return `${count} ${count === 1 ? "turn" : "turns"}`;
}

export function formatDuration(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  if (total < 60) return `${total}s`;
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    if (mins > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
    return secs > 0 ? `${hours}h ${secs}s` : `${hours}h`;
  }
  return secs > 0 ? `${mins}m ${String(secs).padStart(2, "0")}s` : `${mins}m`;
}

function usage(g: GoalState): string {
  const used = tokens(g.tokensUsed);
  const tok = g.tokenBudget ? `${used}/${tokens(g.tokenBudget)}` : used;
  const elapsed = formatDuration(activeWallSec(g));
  const time = g.wallBudgetSec ? `${elapsed}/${formatDuration(g.wallBudgetSec)}` : elapsed;
  return `${tok} tokens · ${time}`;
}

function tokens(n: number | null): string {
  if (n === null) return "unknown";
  if (n < 1000) return String(n);
  const millions = n >= 999_950;
  return `${Number((n / (millions ? 1_000_000 : 1000)).toFixed(1))}${millions ? "M" : "K"}`;
}

function contextLabel(t: EffectiveThresholds): string {
  const prefix = `Context ${tokens(t.tokensUsed)}/`;
  const usage = tokens(t.usageContextWindow);
  const window = tokens(t.effectiveContextWindow);
  if (t.windowSource === "observed-virtual" && t.modelContextWindow !== null && t.modelContextWindow !== t.usageContextWindow) {
    return `${prefix}${usage} (catalog ${tokens(t.modelContextWindow)}; router-dependent)`;
  }
  if (t.windowSource === "catalog-virtual") return `${prefix}${window} (catalog)`;
  return t.windowDiverged ? `${prefix}${usage} (next model ${window})` : prefix + window;
}

function waveLabel(t: EffectiveThresholds, source: string): string {
  if (t.waveMode === "manual") return "Wave manual";
  const threshold = t.waveThresholdTokens;
  if (t.waveMode === "fixed") {
    const approx = threshold === null ? "" : ` (~${tokens(threshold)})`;
    return `Wave >=${t.wavePct}%${approx}${source ? ` (${source})` : ""}`;
  }
  if (threshold === null) return "Wave auto (unknown)";
  const notes = ["auto", source, t.compactStatus === "invalid" && "fallback"].filter(Boolean);
  return `Wave >=${tokens(threshold)} (${notes.join(", ")})`;
}

function compactLabel(t: EffectiveThresholds): string {
  switch (t.compactStatus) {
    case "ready": return `>${tokens(t.compactThresholdTokens)}`;
    case "always": {
      const reserve = tokens(t.reserveTokens);
      const window = tokens(t.effectiveContextWindow);
      const exact = reserve === window;
      return `always (reserve ${exact ? t.reserveTokens : reserve} > window ${exact ? t.effectiveContextWindow : window})`;
    }
    case "invalid": return "invalid (check settings.json)";
    default: return t.compactStatus;
  }
}

export function formatThresholdHud(t: EffectiveThresholds, goal?: GoalState | null): string {
  const source = t.windowSource === "confirmed" ? "" : t.windowSource === "observed-virtual" ? "observed" : "catalog";
  const compact = `Pi compact ${compactLabel(t)}${source ? ` (${source})` : ""}`;
  return [contextLabel(t), goal && waveLabel(t, source), compact].filter(Boolean).join(" · ");
}

export function formatOverrideWarning(m: OverrideMismatch): string {
  return `Pi uses the selected virtual model's reserve (${m.virtualReserveTokens}), not ${m.physicalKey}'s ` +
    `override (${m.physicalReserveTokens}). To align compaction and auto waves, add to compaction.modelOverrides:\n` +
    `"${m.virtualKey}": { "reserveTokens": ${m.physicalReserveTokens} }`;
}

export function describeGoal(data: PersistedSnapshot, thresholds?: EffectiveThresholds): string {
  const g = data.goal;
  const bar = `Status bar ${data.statusBarEnabled ? "on" : "off"}`;
  const hud = thresholds && formatThresholdHud(thresholds, g);
  if (!g) return ["No goal is set. Use /goal [options] <objective>.", hud, bar].filter(Boolean).join("\n");
  const waves = g.wavesDisabled ? "manual" : `${g.currentWave}/${g.maxWaves || "∞"}`;
  return [
    `Goal ${g.status} · ${readable(g.objective)}`,
    `Wave ${waves} · ${turns(g.turnsInWave)} here · ${g.totalTurns} total · ${usage(g)}`,
    g.lastVerifySummary && `Last check · ${readable(g.lastVerifySummary)}`,
    g.blocker && g.blocker !== g.lastVerifySummary && readable(g.blocker),
    g.budgetExceededReason && `Limit reached · ${g.budgetExceededReason}`,
    g.nextRetryAt && `Next retry · ${new Date(g.nextRetryAt).toISOString()}`,
    hud, bar,
  ].filter(Boolean).join("\n");
}

export function updateStatusBar(ctx: ExtensionContext, data: PersistedSnapshot, wireEligible = true): void {
  const { goal, persistent, statusBarEnabled } = data;
  const parts: string[] = [];
  if (persistent.enabled) parts.push(wireEligible ? "Persistent" : "Persistent (inactive)");
  if (goal) parts.push(`Goal ${goal.status} · W${goal.currentWave} · ${usage(goal)}`);
  ctx.ui.setStatus("pi-persistent", statusBarEnabled && parts.length ? parts.join(" · ") : undefined);
}

interface Details {
  kind: string;
  objective: string;
  wave: number;
  turns: number;
  tokens: number;
  verify?: string;
  blocker?: string;
}

function usableDetails(details: Details | undefined): details is Details {
  if (!details || typeof details.kind !== "string") return false;
  return [details.wave, details.turns, details.tokens].every(Number.isSafeInteger) &&
    [details.objective, details.verify, details.blocker].every(value => value == null || typeof value === "string");
}

export function registerRenderer(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<Details>(EVENT_TYPE, (message, { expanded }, theme) => {
    const details = message.details;
    if (!usableDetails(details)) return undefined;
    const heading = theme.fg("customMessageLabel", theme.bold("Goal"));
    const status = readable(details.kind.replaceAll("_", " "));
    const stats = `W${details.wave} · ${turns(details.turns)} · ${tokens(details.tokens)} tokens`;
    const lines = [`${heading} ${theme.fg("customMessageText", status)}  ${theme.fg("dim", stats)}`];
    if (expanded) {
      for (const text of new Set([details.objective, details.verify, details.blocker])) {
        if (text) lines.push(readable(text));
      }
    }
    return new Text(lines.join("\n"), 1, 0);
  });
}
