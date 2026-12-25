import assert from "node:assert/strict";
import { sep } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  ContextUsage, ExtensionAPI, ExtensionContext, MessageRenderer, ReadonlyFooterDataProvider, SessionEntry, Theme,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { SessionState } from "../src/state/store.ts";
import { EVENT_TYPE } from "../src/types.ts";
import { resolveEffectiveThresholds } from "../src/state/pi-config.ts";
import {
  createPersistentFooter, describeGoal, formatCwdForFooter, formatDuration, formatOverrideWarning, formatPiTokens,
  formatThresholdHud, registerRenderer, updateStatusBar,
} from "../src/ui/render.ts";

const now = Date.UTC(2026, 0, 1);
const objective = "\x1b[31mInspect\x1b[0m\tfiles\x07";

test("goal status reports idle, capped, unlimited and manual waves with clean text and live budgets", t => {
  t.mock.method(Date, "now", () => now);
  const state = new SessionState();
  assert.equal(describeGoal(state.data), "No goal is set. Use /goal [options] <objective>.\nStatus bar on");
  const goal = state.create({ objective, config: { tokenBudget: 200, wallBudgetSec: 90, maxWaves: 4 } }, now - 7000);
  Object.assign(goal, { turnsInWave: 1, totalTurns: 3, currentWave: 2, tokensUsed: 45 });
  assert.equal(describeGoal(state.data), [
    "Goal active · Inspect files",
    "Wave 2/4 · 1 turn here · 3 total · 45/200 tokens · 7s/1m 30s",
    "Status bar on",
  ].join("\n"));
  goal.maxWaves = 0;
  goal.turnsInWave = 2;
  assert.match(describeGoal(state.data), /Wave 2\/∞ · 2 turns here/);
  goal.wavesDisabled = true;
  state.data.statusBarEnabled = false;
  assert.match(describeGoal(state.data), /Wave manual · 2 turns here.*\nStatus bar off$/);
});

test("goal status sanitizes checkpoint text, omits blank notes and caps previews at 160 characters", t => {
  t.mock.method(Date, "now", () => now);
  const state = new SessionState();
  const goal = state.create({ objective, config: {} });
  const original = describeGoal(state.data);
  for (const note of [null, "", "\x1b[31m\t\n\x1b[0m"]) {
    goal.handoffNote = note;
    assert.equal(describeGoal(state.data), original);
  }
  goal.handoffNote = "\x1b[31mVerified\x1b[0m\nnext";
  assert.match(describeGoal(state.data), /\nCheckpoint · Verified next\n/);
  for (const size of [160, 161, 2048]) {
    goal.handoffNote = "a".repeat(size);
    const expected = size === 160 ? goal.handoffNote : "a".repeat(159) + "…";
    assert.ok(describeGoal(state.data).includes(`\nCheckpoint · ${expected}\n`));
  }
});

test("threshold HUD preserves legacy goal lines, honest provenance and compaction states", () => {
  const state = new SessionState();
  const model = { api: "openai-responses", provider: "openai", id: "astra", contextWindow: 1e6 } as const;
  const unknown = resolveEffectiveThresholds({}, undefined);
  assert.equal(describeGoal(state.data, unknown), "No goal is set. Use /goal [options] <objective>.\n" +
    "Context unknown/unknown · Pi compact unknown\nStatus bar on");
  const goal = state.create({ objective: "check", config: {} });
  const settings = { compaction: { reserveTokens: 200000 } };
  const thresholds = resolveEffectiveThresholds(settings, model, { tokens: 384000 }, goal);
  const hud = "Context 384K/1M · Wave >=680K (auto) · Pi compact >800K";
  assert.equal(formatThresholdHud(thresholds, goal), hud);
  assert.equal(describeGoal(state.data, thresholds), describeGoal(state.data).replace("Status bar", hud + "\nStatus bar"));
  const show = (compaction: unknown, contextWindow = 1e6) => formatThresholdHud(
    resolveEffectiveThresholds({ compaction }, { ...model, contextWindow }, { tokens: 16384 }, goal), goal);
  assert.equal(show({ reserveTokens: 1e6 }), "Context 16.4K/1M · Wave >=750K (auto) · Pi compact >0");
  assert.match(show({ reserveTokens: 1e6 }, 128000), /Pi compact always \(reserve 1M > window 128K\)/);
  assert.match(show({ reserveTokens: 1_000_001 }), /Pi compact always \(reserve 1000001 > window 1000000\)/);
  assert.match(show({ reserveTokens: -1 }), /\(auto, fallback\) · Pi compact invalid \(check settings.json\)/);
  assert.match(show({ enabled: false }), /Pi compact off$/);
  assert.match(show({}, 0), /Wave auto \(unknown\) · Pi compact unknown/);
  goal.waveContextPct = 29;
  assert.match(show({}), /Wave >=29% \(~290K\)/);
  assert.match(show({}, 1e18), /Wave >=29% · Pi compact/);
  goal.wavesDisabled = true;
  assert.match(show({}), /Wave manual/);
  const mismatch = { virtualKey: "openai/example", physicalKey: "openai/physical", physicalReserveTokens: 0, virtualReserveTokens: 200000 };
  assert.ok(formatOverrideWarning(mismatch).includes('"openai/example": { "reserveTokens": 0 }'));
});

test("fixed percentage wave estimates label both catalog and observed router windows", () => {
  const goal = new SessionState().create({ objective: "check", config: { waveContextPct: 75 } });
  const router = { api: "pi-virtual", provider: "other", id: "router", contextWindow: 1e6 };
  const show = (contextWindow: number) => formatThresholdHud(
    resolveEffectiveThresholds({}, router, { contextWindow }, goal), goal);
  assert.match(show(1e6), /Wave >=75% \(~750K\) \(catalog\) · Pi compact/);
  assert.match(show(128000), /Wave >=75% \(~96K\) \(observed\) · Pi compact/);
});

test("goal status distinguishes a blocker from verification, a budget limit and a scheduled retry", () => {
  const state = new SessionState();
  const goal = state.create({ objective: "audit", config: {} });
  state.transition("blocked");
  goal.lastVerifySummary = goal.blocker = "\x1b[35mMissing\x1b[0m\nreport";
  const blocked = describeGoal(state.data);
  assert.match(blocked, /Goal blocked.*\n.*\nLast check · Missing report\nStatus bar on$/);
  assert.equal(blocked.match(/Missing report/g)?.length, 1);
  goal.blocker = "Access\r\nrequired";
  assert.match(describeGoal(state.data), /Last check · Missing report\nAccess required/);
  goal.blocker = null;
  state.transition("budget_limited");
  goal.budgetExceededReason = "tokens";
  assert.match(describeGoal(state.data), /Limit reached · tokens/);
  goal.budgetExceededReason = null;
  state.transition("usage_limited");
  goal.nextRetryAt = now + 30_000;
  assert.match(describeGoal(state.data), /Next retry · 2026-01-01T00:00:30\.000Z/);
});

test("the status bar clears idle or hidden text and combines mode, wave and usage when enabled", t => {
  t.mock.method(Date, "now", () => now);
  const calls: Array<[string, string | undefined]> = [];
  const ctx = { ui: { setStatus(key: string, value: string | undefined) { calls.push([key, value]); } } } as ExtensionContext;
  const state = new SessionState();
  updateStatusBar(ctx, state.data);
  state.setPersistent("manual");
  updateStatusBar(ctx, state.data);
  state.setPersistent(null);
  const goal = state.create({ objective: "audit", config: {} }, now - 3000);
  goal.tokensUsed = 8;
  goal.currentWave = 2;
  updateStatusBar(ctx, state.data);
  state.setPersistent("manual");
  updateStatusBar(ctx, state.data);
  updateStatusBar(ctx, state.data, false);
  state.data.statusBarEnabled = false;
  updateStatusBar(ctx, state.data);
  assert.deepEqual(calls, [
    ["pi-persistent", undefined],
    ["pi-persistent", "Persistent"],
    ["pi-persistent", "Goal active · W2 · 8 tokens · 3s"],
    ["pi-persistent", "Persistent · Goal active · W2 · 8 tokens · 3s"],
    ["pi-persistent", "Persistent (inactive) · Goal active · W2 · 8 tokens · 3s"],
    ["pi-persistent", undefined],
  ]);
});

test("compact token and duration formatting keeps long goals readable in status bar, status and banners", t => {
  t.mock.method(Date, "now", () => now);
  assert.deepEqual(
    [0, 3, 59, 60, 65, 90, 1887, 3599, 3600, 3605, 3900, 7200, 86400, -5, Number.NaN].map(formatDuration),
    ["0s", "3s", "59s", "1m", "1m 05s", "1m 30s", "31m 27s", "59m 59s", "1h", "1h 5s", "1h 05m", "2h", "24h", "0s", "0s"],
  );
  const calls: Array<[string, string | undefined]> = [];
  const ctx = { ui: { setStatus(key: string, value: string | undefined) { calls.push([key, value]); } } } as ExtensionContext;
  const state = new SessionState();
  state.setPersistent("manual");
  const goal = state.create({ objective: "long run", config: {} }, now - 1887_000);
  goal.tokensUsed = 7_212_006;
  updateStatusBar(ctx, state.data);
  assert.equal(calls.at(-1)?.[1], "Persistent · Goal active · W1 · 7.2M tokens · 31m 27s");
  assert.match(describeGoal(state.data), /Wave 1\/10 · 0 turns here · 0 total · 7\.2M tokens · 31m 27s/);
  goal.tokensUsed = 19_587;
  goal.tokenBudget = 100_000;
  goal.wallBudgetSec = 7200;
  updateStatusBar(ctx, state.data);
  assert.equal(calls.at(-1)?.[1], "Persistent · Goal active · W1 · 19.6K/100K tokens · 31m 27s/2h");
  goal.tokensUsed = 999_950;
  goal.tokenBudget = null;
  updateStatusBar(ctx, state.data);
  assert.equal(calls.at(-1)?.[1], "Persistent · Goal active · W1 · 1M tokens · 31m 27s/2h");
  const renderer = captureRenderer();
  assert.deepEqual(render(renderer, { ...details, tokens: 7_212_006 }, false), [
    "Goal wave rotated  W2 · 1 turn · 7.2M tokens",
  ]);
});

function captureRenderer(): MessageRenderer {
  const registered = new Map<string, MessageRenderer>();
  registerRenderer({
    registerMessageRenderer(type: string, render: MessageRenderer) { registered.set(type, render); },
  } as ExtensionAPI);
  assert.deepEqual([...registered.keys()], [EVENT_TYPE]);
  return registered.get(EVENT_TYPE)!;
}

const plainTheme = { fg: (_color: string, value: string) => value, bold: (value: string) => value } as Theme;
const details = {
  kind: "wave_rotated", objective, wave: 2, turns: 1, tokens: 42,
  verify: "\x1b[31mCheck\x1b[0m\tfailed", blocker: "\x1b[31mCheck\x1b[0m\tfailed",
};

function render(renderer: MessageRenderer, data: unknown, expanded: boolean) {
  const component = renderer({
    role: "custom", customType: EVENT_TYPE, timestamp: now, content: "unrendered", display: true, details: data,
  }, { expanded, outputPad: 1, keyText: () => "", keyHint: () => "" }, plainTheme);
  if (!component) return undefined;
  return component.render(120).map(line => {
    assert.doesNotMatch(line, /\x1b\[(?:31|35)m|[\x07\t\r\n]/);
    return stripVTControlCharacters(line).trim();
  });
}

test("the registered Pi renderer collapses to one line and deduplicates clean expanded evidence", () => {
  const renderer = captureRenderer();
  const label = "Goal wave rotated  W2 · 1 turn · 42 tokens";
  assert.deepEqual(render(renderer, details, false), [label]);
  assert.deepEqual(render(renderer, details, true), [label, "Inspect files", "Check failed"]);
  const changed = { ...details, turns: 3, verify: null, blocker: "No\x07access" };
  assert.deepEqual(render(renderer, changed, true), [
    "Goal wave rotated  W2 · 3 turns · 42 tokens", "Inspect files", "No access",
  ]);
});

test("the registered renderer ignores missing and malformed event details", () => {
  const renderer = captureRenderer();
  for (const bad of [undefined, null, {}, { ...details, kind: 2 }, { ...details, turns: 1.5 },
    { ...details, tokens: "many" }, { ...details, wave: Infinity }, { ...details, verify: {} },
    { ...details, objective: [] }, { ...details, blocker: 42 }]) {
    assert.equal(render(renderer, bad, true), undefined);
  }
});

type FooterModel = Pick<Model<Api>, "api" | "provider" | "id" | "contextWindow">;
const footerPhysical: FooterModel = {
  api: "openai-responses", provider: "openai", id: "gpt-6.3-astra", contextWindow: 1_000_000,
};
const footerVirtual: FooterModel = {
  api: "pi-virtual", provider: "openai", id: "gpt-6.3-astra-persistent", contextWindow: 272_000,
};

function usageEntry(input: number, output: number, cacheRead: number, cacheWrite: number, cost: number) {
  return {
    input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
  };
}

function usageRecord(usage: ReturnType<typeof usageEntry>): SessionEntry {
  return {
    type: "usage", id: "u", parentId: null, timestamp: 1, kind: "cache_warm", provider: "openai",
    model: "gpt-6.3-astra", usage,
  } as unknown as SessionEntry;
}

function assistantRecord(usage: ReturnType<typeof usageEntry>, index = 1): SessionEntry {
  return {
    type: "message", id: `m${index}`, parentId: null, timestamp: index,
    message: {
      role: "assistant", content: [], api: "openai-responses", model: "gpt-6.3-astra", provider: "openai",
      stopReason: "stop", timestamp: index, usage,
    },
  } as unknown as SessionEntry;
}

function toolResultRecord(usage: ReturnType<typeof usageEntry>, index = 1): SessionEntry {
  return {
    type: "message", id: `t${index}`, parentId: null, timestamp: index,
    message: {
      role: "toolResult", content: [], toolCallId: "call", toolName: "bash", isError: false, timestamp: index, usage,
    },
  } as unknown as SessionEntry;
}

function branchSummaryRecord(usage: ReturnType<typeof usageEntry>): SessionEntry {
  return {
    type: "branch_summary", id: "b", parentId: null, timestamp: 1, fromId: "x", summary: "sum", usage,
  } as unknown as SessionEntry;
}

function compactionRecord(usage: ReturnType<typeof usageEntry>): SessionEntry {
  return {
    type: "compaction", id: "c", parentId: null, timestamp: 1, summary: "sum", firstKeptEntryId: "k",
    tokensBefore: 10, usage,
  } as unknown as SessionEntry;
}

function ansiTheme() {
  const fgCalls: Array<[string, string]> = [];
  const theme = {
    fg(color: string, text: string) {
      fgCalls.push([color, text]);
      const code = color === "dim" ? 2 : color === "warning" ? 33 : color === "error" ? 31 : 39;
      return `\x1b[${code}m${text}\x1b[0m`;
    },
    bold(text: string) { return `\x1b[1m${text}\x1b[22m`; },
  } as unknown as Theme;
  return { theme, fgCalls };
}

interface FooterState {
  model: FooterModel | undefined;
  registryPhysical: FooterModel | undefined;
  oauth: boolean;
  entries: SessionEntry[];
  leafId: string | null;
  sessionId: string;
  cwd: string;
  sessionName: string;
  branch: string | null;
  statuses: Map<string, string>;
  providers: number;
  usage: ContextUsage | undefined;
  settings: unknown;
  theme: Pick<Theme, "fg" | "bold">;
}

function makeFooter(initial: Partial<FooterState> = {}) {
  const state: FooterState = {
    model: { ...footerPhysical }, registryPhysical: { ...footerPhysical }, oauth: false, entries: [], leafId: "leaf-1",
    sessionId: "session-1", cwd: "/workspace", sessionName: "", branch: null, statuses: new Map(),
    providers: 1, usage: undefined, settings: {}, theme: plainTheme, ...initial,
  };
  let usageCalls = 0;
  let renderRequests = 0;
  let branchCallback: (() => void) | undefined;
  let unsubscribes = 0;
  let onDisposeCalls = 0;
  const ctx = {
    get model() { return state.model; },
    modelRegistry: {
      find: (provider: string, id: string) => state.registryPhysical &&
        state.registryPhysical.provider === provider && state.registryPhysical.id === id ? state.registryPhysical : undefined,
      isUsingOAuth: () => state.oauth,
    },
    sessionManager: {
      getCwd: () => state.cwd,
      getSessionId: () => state.sessionId,
      getLeafId: () => state.leafId,
      getEntries: () => state.entries,
      getSessionName: () => state.sessionName,
    },
    getContextUsage: () => { usageCalls++; return state.usage; },
  } as unknown as ExtensionContext;
  const footerData = {
    getGitBranch: () => state.branch,
    getExtensionStatuses: () => state.statuses,
    getAvailableProviderCount: () => state.providers,
    onBranchChange: (callback: () => void) => {
      branchCallback = callback;
      return () => { unsubscribes++; branchCallback = undefined; };
    },
  } as ReadonlyFooterDataProvider;
  const tui = { requestRender: () => { renderRequests++; } };
  const component = createPersistentFooter({
    ctx, tui, theme: state.theme, footerData, getSettings: () => state.settings,
    onDispose: () => { onDisposeCalls++; },
  });
  return {
    state, component, ctx, footerData, tui,
    get usageCalls() { return usageCalls; },
    get renderRequests() { return renderRequests; },
    get unsubscribes() { return unsubscribes; },
    get onDisposeCalls() { return onDisposeCalls; },
    triggerBranchChange() { branchCallback?.(); },
  };
}

const plainLines = (lines: readonly string[]) => lines.map(line => stripVTControlCharacters(line));

test("footer Pi formatters match 1.10.0 token and safe home-relative paths", () => {
  assert.deepEqual(
    [0, 999, 1000, 1200, 9999, 10000, 182000, 999999, 1000000, 6200000, 9999999, 10000000, 12000000]
      .map(formatPiTokens),
    ["0", "999", "1.0k", "1.2k", "10.0k", "10k", "182k", "1000k", "1.0M", "6.2M", "10.0M", "10M", "12M"],
  );
  assert.equal(formatCwdForFooter("/workspace/user", "/workspace/user"), "~");
  assert.equal(formatCwdForFooter("/workspace/user/work", "/workspace/user"), `~${sep}work`);
  assert.equal(formatCwdForFooter("/workspace/user2/work", "/workspace/user"), "/workspace/user2/work");
  assert.equal(formatCwdForFooter("/tmp/work", "/workspace/user"), "/tmp/work");
  assert.equal(formatCwdForFooter("/x", undefined), "/x");
});

test("persistent footer matches Pi layer 1 indicators, cache stats and upfront context", t => {
  const previousHome = process.env.HOME;
  process.env.HOME = "/workspace/example";
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const h = makeFooter({
    cwd: "/workspace/example/worktrees/pi-persistent-demo-121", branch: "demo/persistent-waves", sessionName: "demo-session",
    oauth: true, usage: { tokens: 500, contextWindow: 1_000_000, percent: 0 },
    entries: [
      usageRecord(usageEntry(179300, 27500, 0, 0, 5.05)),
      toolResultRecord(usageEntry(0, 500, 0, 0, 0)),
      branchSummaryRecord(usageEntry(0, 0, 0, 0, 0)),
      compactionRecord(usageEntry(0, 0, 0, 0, 0)),
      assistantRecord(usageEntry(2700, 0, 96300, 1000, 0.006)),
    ],
  });
  const lines = h.component.render(120);
  assert.equal(lines.length, 2);
  const plain = plainLines(lines);
  assert.equal(plain[0], "~/worktrees/pi-persistent-demo-121 (demo/persistent-waves) • demo-session");
  assert.match(plain[1], /^↑182k ↓28k R96k W1\.0k CH96\.3% \$5\.056 \(sub\) 0\.0%\/1\.0M \(auto\) +gpt-6\.3-astra • persistent$/);
  for (const line of lines) assert.ok(visibleWidth(line) <= 120);
});

test("persistent footer shows the physical display id and restricts subscription markers", () => {
  const virtualMissing = makeFooter({ model: { ...footerVirtual }, registryPhysical: undefined });
  const virtualLine = plainLines(virtualMissing.component.render(120))[1];
  assert.match(virtualLine, /gpt-6\.3-astra • persistent$/);
  assert.doesNotMatch(virtualLine, /gpt-6\.3-astra-persistent/);
  const virtualFound = makeFooter({ model: { ...footerVirtual } });
  assert.match(plainLines(virtualFound.component.render(120))[1], /gpt-6\.3-astra • persistent$/);
  const allOpenAI = { api: "openai-responses", provider: "custom", id: "gpt-custom", contextWindow: 128000 };
  const custom = makeFooter({ model: allOpenAI, oauth: true, entries: [usageRecord(usageEntry(0, 0, 0, 0, 1))] });
  const customLine = plainLines(custom.component.render(120))[1];
  assert.match(customLine, /\$1\.000(?! \(sub\))/);
  assert.doesNotMatch(customLine, /\(sub\)/);
  assert.match(customLine, /gpt-custom • persistent$/);
  const apiKey = makeFooter({ oauth: false, entries: [usageRecord(usageEntry(0, 0, 0, 0, 5.056))] });
  assert.match(plainLines(apiKey.component.render(120))[1], /\$5\.056(?! \(sub\))/);
  const kimi = makeFooter({
    model: { api: "openai-responses", provider: "kimi-coding", id: "kimi-k2", contextWindow: 128000 }, oauth: false,
  });
  assert.match(plainLines(kimi.component.render(120))[1], /\$0\.000 \(sub\)/);
  const anthropic = makeFooter({
    model: { api: "openai-responses", provider: "anthropic", id: "claude", contextWindow: 128000 }, oauth: true,
  });
  assert.match(plainLines(anthropic.component.render(120))[1], /\$0\.000 \(sub\)/);
  const multi = makeFooter({
    providers: 2, model: { ...footerPhysical, contextWindow: 272000 }, usage: { tokens: 0, contextWindow: 272000, percent: 0 },
  });
  assert.match(plainLines(multi.component.render(200))[1], /\(openai\) gpt-6\.3-astra • persistent$/);
  const narrow = plainLines(multi.component.render(45))[1];
  assert.doesNotMatch(narrow, /\(openai\)/);
  assert.match(narrow, /gpt-6\.3-astra • persistent$/);
});

test("persistent footer sanitizes custom model ids and providers", () => {
  const model: FooterModel = {
    api: "openai-responses", provider: "openai\n\x1b[31m",
    id: "gpt-custom\n\t\x1b[31mred\x1b[0m", contextWindow: 128000,
  };
  const h = makeFooter({
    model, registryPhysical: undefined, providers: 2,
    usage: { tokens: 0, contextWindow: 128000, percent: 0 },
  });
  const rawLines = h.component.render(200);
  for (const line of rawLines) assert.doesNotMatch(line, /\x1b|[\x00-\x1f\x7f]/);
  assert.match(plainLines(rawLines)[1], /\(openai\) gpt-custom red • persistent$/);
});

test("persistent footer mirrors Pi context precedence, warning colors and live auto compaction", () => {
  const { theme } = ansiTheme();
  const h = makeFooter({
    theme, model: { ...footerPhysical, contextWindow: 272000 }, settings: { compaction: { enabled: true } },
    usage: { tokens: 750, contextWindow: 1_000_000, percent: 75 },
  });
  const warning = h.component.render(120)[1];
  assert.match(warning, /\x1b\[33m75\.0%\/1\.0M \(auto\)\x1b\[0m/);
  assert.match(warning, /\x1b\[2m( +)gpt-6\.3-astra • persistent\x1b\[0m$/);
  h.state.usage = { tokens: 910, contextWindow: 1_000_000, percent: 91 };
  h.component.invalidate();
  assert.match(h.component.render(120)[1], /\x1b\[31m91\.0%\/1\.0M \(auto\)\x1b\[0m/);
  h.state.settings = { compaction: { enabled: false } };
  const manual = plainLines(h.component.render(120))[1];
  assert.match(manual, /91\.0%\/1\.0M /);
  assert.doesNotMatch(manual, /\(auto\)/);
  h.state.settings = { compaction: { enabled: true } };
  h.state.usage = undefined;
  h.component.invalidate();
  assert.match(plainLines(h.component.render(120))[1], /0\.0%\/272k \(auto\)/);
  h.state.usage = { tokens: null, contextWindow: 1_000_000, percent: null };
  h.component.invalidate();
  assert.match(plainLines(h.component.render(120))[1], /\?\/1\.0M \(auto\)/);
  const previous = process.env.PI_EXPERIMENTAL;
  process.env.PI_EXPERIMENTAL = "1";
  try {
    h.component.invalidate();
    const xp = plainLines(h.component.render(120))[1];
    assert.match(xp, /• xp +gpt-6\.3-astra • persistent$/);
  } finally {
    if (previous === undefined) delete process.env.PI_EXPERIMENTAL;
    else process.env.PI_EXPERIMENTAL = previous;
  }
});

test("persistent footer status line sorts and sanitizes statuses and skips empty values", () => {
  const h = makeFooter({
    statuses: new Map([
      ["zeta", "zeta\tstatus"], ["alpha", "alpha\n\tstatus"], ["mid", "mid \u0007text"],
      ["empty", ""], ["blank", "   \n\t"],
    ]),
  });
  const lines = plainLines(h.component.render(120));
  assert.equal(lines.length, 3);
  assert.equal(lines[2], "alpha status mid text zeta status");
  h.state.statuses = new Map([["pi-persistent", "Goal active · W1 · 6.4M tokens · 31m 27s"]]);
  assert.equal(plainLines(h.component.render(120))[2], "Goal active · W1 · 6.4M tokens · 31m 27s");
  h.state.statuses = new Map([["empty", ""], ["blank", " \n\t "]]);
  assert.equal(h.component.render(120).length, 2);
});

test("status bar omits Persistent while the custom footer owns the display", t => {
  t.mock.method(Date, "now", () => now);
  const calls: Array<[string, string | undefined]> = [];
  const ctx = { ui: { setStatus(key: string, value: string | undefined) { calls.push([key, value]); } } } as ExtensionContext;
  const state = new SessionState();
  state.setPersistent("manual");
  updateStatusBar(ctx, state.data, true, true);
  const goal = state.create({ objective: "audit", config: {} }, now - 3000);
  goal.tokensUsed = 8;
  goal.currentWave = 2;
  updateStatusBar(ctx, state.data, true, true);
  updateStatusBar(ctx, state.data, false, true);
  updateStatusBar(ctx, state.data, true, false);
  state.data.statusBarEnabled = false;
  updateStatusBar(ctx, state.data, true, true);
  assert.deepEqual(calls, [
    ["pi-persistent", undefined],
    ["pi-persistent", "Goal active · W2 · 8 tokens · 3s"],
    ["pi-persistent", "Goal active · W2 · 8 tokens · 3s"],
    ["pi-persistent", "Persistent · Goal active · W2 · 8 tokens · 3s"],
    ["pi-persistent", undefined],
  ]);
});

test("persistent footer caches scans by session leaf count and limits model, and disposes cleanly", () => {
  const h = makeFooter({
    entries: [assistantRecord(usageEntry(10, 5, 20, 1, 0.1))],
    usage: { tokens: 100, contextWindow: 1_000_000, percent: 10 },
  });
  h.component.render(120);
  h.component.render(120);
  assert.equal(h.usageCalls, 1);
  h.component.invalidate();
  h.component.render(120);
  assert.equal(h.usageCalls, 2);
  h.state.leafId = "leaf-2";
  h.component.render(120);
  assert.equal(h.usageCalls, 3);
  h.state.entries = [...h.state.entries, usageRecord(usageEntry(1, 1, 0, 0, 0))];
  h.component.render(120);
  assert.equal(h.usageCalls, 4);
  h.state.model = { ...footerPhysical, contextWindow: 500000 };
  h.component.render(120);
  assert.equal(h.usageCalls, 5);
  h.state.sessionId = "session-2";
  h.component.render(120);
  assert.equal(h.usageCalls, 6);
  assert.equal(h.renderRequests, 0);
  h.triggerBranchChange();
  assert.equal(h.renderRequests, 1);
  assert.equal(h.unsubscribes, 0);
  h.component.dispose();
  assert.equal(h.unsubscribes, 1);
  assert.equal(h.onDisposeCalls, 1);
  h.component.dispose();
  assert.equal(h.unsubscribes, 1);
  assert.equal(h.onDisposeCalls, 1);
  assert.deepEqual(h.component.render(120), []);
});

test("persistent footer returns no lines for late or throwing contexts", () => {
  const h = makeFooter();
  assert.deepEqual(h.component.render(0), []);
  assert.deepEqual(h.component.render(-5), []);
  h.component.dispose();
  assert.deepEqual(h.component.render(80), []);
  const footerData = {
    getGitBranch: () => null, getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1,
    onBranchChange: () => () => undefined,
  } as ReadonlyFooterDataProvider;
  const create = (ctx: ExtensionContext) => createPersistentFooter({
    ctx, tui: { requestRender: () => undefined }, theme: plainTheme, footerData,
  });
  const throwingModel = { get model(): never { throw new Error("stale model"); } } as unknown as ExtensionContext;
  assert.deepEqual(create(throwingModel).render(80), []);
  const throwingUsage = {
    model: footerPhysical,
    modelRegistry: { find: () => undefined, isUsingOAuth: () => false },
    sessionManager: {
      getEntries: () => [], getSessionId: () => "s", getLeafId: () => null, getCwd: () => "/w", getSessionName: () => "",
    },
    getContextUsage: () => { throw new Error("stale usage"); },
  } as unknown as ExtensionContext;
  assert.deepEqual(create(throwingUsage).render(80), []);
});

test("persistent footer respects terminal width from 1 to 200 with ANSI styles", () => {
  const { theme } = ansiTheme();
  const previous = process.env.PI_EXPERIMENTAL;
  process.env.PI_EXPERIMENTAL = "1";
  try {
    const h = makeFooter({
      theme, oauth: true,
      cwd: "/workspace/example/a/very/long/path/to/worktree/pi-persistent-demo-121", branch: "feature/long-branch-name",
      sessionName: "session name", providers: 2,
      entries: [
        usageRecord(usageEntry(182000, 28000, 6200000, 96300, 5.056)),
        assistantRecord(usageEntry(1000, 1000, 96300, 1000, 0.5)),
      ],
      usage: { tokens: 910, contextWindow: 1_000_000, percent: 91 },
      statuses: new Map([["ext", "a long extension status text that needs truncation"]]),
    });
    for (const width of [0, -1, -100]) assert.deepEqual(h.component.render(width), []);
    for (let width = 1; width <= 200; width++) {
      const lines = h.component.render(width);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width,
          `width ${width}: ${JSON.stringify(stripVTControlCharacters(line))} (${visibleWidth(line)})`);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.PI_EXPERIMENTAL;
    else process.env.PI_EXPERIMENTAL = previous;
  }
});
