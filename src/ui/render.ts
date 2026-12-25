import type { ContextUsage, ExtensionAPI, ExtensionContext, ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { EVENT_TYPE, type GoalState, type PersistedSnapshot } from "../types.ts";
import { activeWallSec } from "../state/store.ts";
import {
  isOwnedVirtual, PHYSICAL_ASTRA_ID, resolveCompactionSettings, type EffectiveThresholds, type OverrideMismatch,
} from "../state/pi-config.ts";
import { resolvePhysicalModel } from "../model-layer/virtual-models.ts";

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
  const note = g.handoffNote && readable(g.handoffNote);
  const waves = g.wavesDisabled ? "manual" : `${g.currentWave}/${g.maxWaves || "∞"}`;
  return [
    `Goal ${g.status} · ${readable(g.objective)}`,
    `Wave ${waves} · ${turns(g.turnsInWave)} here · ${g.totalTurns} total · ${usage(g)}`,
    note && `Checkpoint · ${note.length > 160 ? note.slice(0, 159) + "…" : note}`,
    g.lastVerifySummary && `Last check · ${readable(g.lastVerifySummary)}`,
    g.blocker && g.blocker !== g.lastVerifySummary && readable(g.blocker),
    g.budgetExceededReason && `Limit reached · ${g.budgetExceededReason}`,
    g.nextRetryAt && `Next retry · ${new Date(g.nextRetryAt).toISOString()}`,
    hud, bar,
  ].filter(Boolean).join("\n");
}

export function updateStatusBar(ctx: ExtensionContext, data: PersistedSnapshot, wireEligible = true,
  customFooterMounted = false): void {
  const { goal, persistent, statusBarEnabled } = data;
  const parts: string[] = [];
  if (persistent.enabled && !customFooterMounted) parts.push(wireEligible ? "Persistent" : "Persistent (inactive)");
  if (goal) parts.push(`Goal ${goal.status} · W${goal.currentWave} · ${usage(goal)}`);
  ctx.ui.setStatus("pi-persistent", statusBarEnabled && parts.length ? parts.join(" · ") : undefined);
}

export const SUBSCRIPTION_OAUTH_PROVIDERS = new Set([
  "openai", "openai-codex", "anthropic", "google-ai-ultra", "github-copilot", "meta", "xai", "kimi-coding",
]);

export function formatPiTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

export function formatCwdForFooter(cwd: string, home: string | undefined): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  const isInsideHome = relativeToHome === "" ||
    (relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));
  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

function cleanLine(value: string): string {
  return stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/ +/g, " ").trim();
}

function sanitizeStatusText(text: string): string {
  return cleanLine(text);
}

interface FooterUsageTotals { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number }

interface FooterCache {
  sessionId: string;
  leafId: string | null;
  entryCount: number;
  limitsModelKey: string;
  usageTotals: FooterUsageTotals;
  latestCacheHitRate: number | undefined;
  contextUsage: ContextUsage | undefined;
}

export interface PersistentFooterOptions {
  ctx: ExtensionContext;
  tui: Pick<TUI, "requestRender">;
  theme: Pick<Theme, "fg" | "bold">;
  footerData: ReadonlyFooterDataProvider;
  getSettings?: () => unknown;
  getContext?: () => ExtensionContext;
  getModel?: () => Model<Api> | undefined;
  onDispose?: () => void;
}

function addUsageTotals(totals: FooterUsageTotals, usage: Usage): void {
  totals.input += usage.input;
  totals.output += usage.output;
  totals.cacheRead += usage.cacheRead;
  totals.cacheWrite += usage.cacheWrite;
  totals.cost += usage.cost.total;
}

export function createPersistentFooter(options: PersistentFooterOptions): Component & { dispose(): void } {
  const { ctx, tui, theme, footerData, getSettings, getContext, getModel, onDispose } = options;
  let disposed = false;
  let cache: FooterCache | undefined;
  const unsubscribe = footerData.onBranchChange(() => tui.requestRender());

  const invalidate = (): void => {
    cache = undefined;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    cache = undefined;
    try {
      unsubscribe();
    } finally {
      onDispose?.();
    }
  };

  const render = (width: number): string[] => {
    if (disposed || !(width > 0)) return [];
    try {
      const currentCtx = getContext?.() ?? ctx;
      const model = getModel ? getModel() : currentCtx.model;
      const physical = resolvePhysicalModel({ model, modelRegistry: currentCtx.modelRegistry });
      const displayModelId = physical?.id ?? (isOwnedVirtual(model) ? PHYSICAL_ASTRA_ID : model?.id) ?? PHYSICAL_ASTRA_ID;
      const limitsModelKey = `${physical?.provider ?? model?.provider ?? ""}:${physical?.id ?? model?.id ?? ""}:` +
        `${physical?.contextWindow ?? model?.contextWindow ?? 0}`;
      const sessionManager = currentCtx.sessionManager;
      const entries = sessionManager.getEntries();
      const sessionId = sessionManager.getSessionId();
      const leafId = sessionManager.getLeafId?.() ?? null;
      let stats = cache;
      if (!stats || stats.sessionId !== sessionId || stats.leafId !== leafId ||
          stats.entryCount !== entries.length || stats.limitsModelKey !== limitsModelKey) {
        const usageTotals: FooterUsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
        let latestCacheHitRate: number | undefined;
        for (const entry of entries) {
          if (entry.type === "usage") {
            addUsageTotals(usageTotals, entry.usage);
          } else if (entry.type === "message" && entry.message.role === "assistant") {
            addUsageTotals(usageTotals, entry.message.usage);
            const latestPrompt = entry.message.usage.input + entry.message.usage.cacheRead + entry.message.usage.cacheWrite;
            latestCacheHitRate = latestPrompt > 0 ? (entry.message.usage.cacheRead / latestPrompt) * 100 : undefined;
          } else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
            addUsageTotals(usageTotals, entry.message.usage);
          } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
            addUsageTotals(usageTotals, entry.usage);
          }
        }
        stats = {
          sessionId, leafId, entryCount: entries.length, limitsModelKey, usageTotals, latestCacheHitRate,
          contextUsage: currentCtx.getContextUsage(),
        };
        cache = stats;
      }
      const { usageTotals, latestCacheHitRate, contextUsage } = stats;
      const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0;
      const contextPercentValue = contextUsage?.percent ?? 0;
      const contextPercent = contextUsage?.percent !== null ? contextPercentValue.toFixed(1) : "?";

      let pwd = cleanLine(formatCwdForFooter(sessionManager.getCwd(), process.env.HOME || process.env.USERPROFILE));
      const branch = footerData.getGitBranch();
      if (branch) pwd = `${pwd} (${cleanLine(branch)})`;
      const sessionName = sessionManager.getSessionName();
      if (sessionName) pwd = `${pwd} • ${cleanLine(sessionName)}`;

      const statsParts: string[] = [];
      if (usageTotals.input) statsParts.push(`↑${formatPiTokens(usageTotals.input)}`);
      if (usageTotals.output) statsParts.push(`↓${formatPiTokens(usageTotals.output)}`);
      if (usageTotals.cacheRead) statsParts.push(`R${formatPiTokens(usageTotals.cacheRead)}`);
      if (usageTotals.cacheWrite) statsParts.push(`W${formatPiTokens(usageTotals.cacheWrite)}`);
      if ((usageTotals.cacheRead > 0 || usageTotals.cacheWrite > 0) && latestCacheHitRate !== undefined) {
        statsParts.push(`CH${latestCacheHitRate.toFixed(1)}%`);
      }
      const usingSubscription = model ? (model.provider === "kimi-coding" ||
        (SUBSCRIPTION_OAUTH_PROVIDERS.has(model.provider) && Boolean(currentCtx.modelRegistry?.isUsingOAuth?.(model)))) : false;
      if (usageTotals.cost > 0 || usingSubscription) {
        statsParts.push(`$${usageTotals.cost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`);
      }
      const autoIndicator = resolveCompactionSettings(getSettings?.(), model).enabled ? " (auto)" : "";
      const contextPercentDisplay = contextPercent === "?"
        ? `?/${formatPiTokens(contextWindow)}${autoIndicator}`
        : `${contextPercent}%/${formatPiTokens(contextWindow)}${autoIndicator}`;
      let contextPercentStr: string;
      if (contextPercentValue > 90) contextPercentStr = theme.fg("error", contextPercentDisplay);
      else if (contextPercentValue > 70) contextPercentStr = theme.fg("warning", contextPercentDisplay);
      else contextPercentStr = contextPercentDisplay;
      statsParts.push(contextPercentStr);
      if (process.env.PI_EXPERIMENTAL === "1") {
        statsParts.push(`${theme.fg("dim", "•")} ${theme.bold(theme.fg("warning", "xp"))}`);
      }
      let statsLeft = statsParts.join(" ");
      let statsLeftWidth = visibleWidth(statsLeft);
      if (statsLeftWidth > width) {
        statsLeft = truncateToWidth(statsLeft, width, "...");
        statsLeftWidth = visibleWidth(statsLeft);
      }
      const minPadding = 2;
      const rightSideWithoutProvider = `${cleanLine(displayModelId)} • persistent`;
      let rightSide = rightSideWithoutProvider;
      if (footerData.getAvailableProviderCount() > 1 && model) {
        const provider = cleanLine(model.provider);
        const withProvider = `(${provider}) ${rightSideWithoutProvider}`;
        if (statsLeftWidth + minPadding + visibleWidth(withProvider) <= width) rightSide = withProvider;
      }
      const rightSideWidth = visibleWidth(rightSide);
      const totalNeeded = statsLeftWidth + minPadding + rightSideWidth;
      let statsLine: string;
      if (totalNeeded <= width) {
        const padding = " ".repeat(width - statsLeftWidth - rightSideWidth);
        statsLine = statsLeft + padding + rightSide;
      } else {
        const availableForRight = width - statsLeftWidth - minPadding;
        if (availableForRight > 0) {
          const truncatedRight = truncateToWidth(rightSide, availableForRight, "");
          const truncatedRightWidth = visibleWidth(truncatedRight);
          const padding = " ".repeat(Math.max(0, width - statsLeftWidth - truncatedRightWidth));
          statsLine = statsLeft + padding + truncatedRight;
        } else {
          statsLine = statsLeft;
        }
      }
      const dimStatsLeft = theme.fg("dim", statsLeft);
      const remainder = statsLine.slice(statsLeft.length);
      const dimRemainder = theme.fg("dim", remainder);
      const pwdLine = truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "..."));
      const lines = [pwdLine, dimStatsLeft + dimRemainder];
      const extensionStatuses = footerData.getExtensionStatuses();
      if (extensionStatuses.size > 0) {
        const sortedStatuses = Array.from(extensionStatuses.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([, text]) => sanitizeStatusText(text))
          .filter(text => text.length > 0);
        if (sortedStatuses.length > 0) {
          lines.push(truncateToWidth(sortedStatuses.join(" "), width, theme.fg("dim", "...")));
        }
      }
      return lines;
    } catch {
      return [];
    }
  };

  return { render, invalidate, dispose };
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
