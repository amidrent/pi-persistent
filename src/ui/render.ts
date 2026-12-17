import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { EVENT_TYPE, type GoalState, type PersistedSnapshot } from "../types.ts";
import { activeWallSec } from "../state/store.ts";

function readable(value: string): string {
  return stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
}

function turns(count: number): string {
  return `${count} ${count === 1 ? "turn" : "turns"}`;
}

function usage(g: GoalState): string {
  const tokens = g.tokenBudget ? `${g.tokensUsed}/${g.tokenBudget}` : String(g.tokensUsed);
  const seconds = activeWallSec(g);
  const time = g.wallBudgetSec ? `${seconds}/${g.wallBudgetSec}s` : `${seconds}s`;
  return `${tokens} tokens · ${time}`;
}

export function describeGoal(data: PersistedSnapshot): string {
  const g = data.goal;
  const bar = `Status bar ${data.statusBarEnabled ? "on" : "off"}`;
  if (!g) return `No goal is set. Use /goal [options] <objective>.\n${bar}`;
  const waves = g.wavesDisabled ? "manual" : `${g.currentWave}/${g.maxWaves || "∞"}`;
  return [
    `Goal ${g.status} · ${readable(g.objective)}`,
    `Wave ${waves} · ${turns(g.turnsInWave)} here · ${g.totalTurns} total · ${usage(g)}`,
    g.lastVerifySummary && `Last check · ${readable(g.lastVerifySummary)}`,
    g.blocker && g.blocker !== g.lastVerifySummary && readable(g.blocker),
    g.budgetExceededReason && `Limit reached · ${g.budgetExceededReason}`,
    g.nextRetryAt && `Next retry · ${new Date(g.nextRetryAt).toISOString()}`,
    bar,
  ].filter(Boolean).join("\n");
}

export function updateStatusBar(ctx: ExtensionContext, data: PersistedSnapshot): void {
  const { goal, persistent, statusBarEnabled } = data;
  const parts: string[] = [];
  if (persistent.enabled) parts.push("Persistent");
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
    const stats = `W${details.wave} · ${turns(details.turns)} · ${details.tokens} tokens`;
    const lines = [`${heading} ${theme.fg("customMessageText", status)}  ${theme.fg("dim", stats)}`];
    if (expanded) {
      for (const text of new Set([details.objective, details.verify, details.blocker])) {
        if (text) lines.push(readable(text));
      }
    }
    return new Text(lines.join("\n"), 1, 0);
  });
}
