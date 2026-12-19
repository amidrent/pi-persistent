import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext, MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { SessionState } from "../src/state/store.ts";
import { EVENT_TYPE } from "../src/types.ts";
import { resolveEffectiveThresholds } from "../src/state/pi-config.ts";
import { describeGoal, formatDuration, formatOverrideWarning, formatThresholdHud, registerRenderer, updateStatusBar } from "../src/ui/render.ts";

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
