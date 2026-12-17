import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, type AgentMessage, type AgentToolResult, type BeforeToolCallResult } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { BoundaryResult, ExtensionAPI, ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerCommands } from "../src/harness/commands.ts";
import { GoalLoop, tokenDeltaFromUsage } from "../src/harness/loop.ts";
import { registerTools } from "../src/harness/tools.ts";
import { restoreFromBranch } from "../src/state/store.ts";
import { EVENT_TYPE, STATE_TYPE, WAVE_SOURCE, type PersistedSnapshot } from "../src/types.ts";

const model: Model<"openai-responses"> = {
  api: "openai-responses", id: "gpt-6.3-astra", provider: "openai", name: "Astra", input: ["text"],
  baseUrl: "https://example.invalid", reasoning: true, contextWindow: 100000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compat: { supportsMidConvoEffort: true },
};
const upstream: SessionBoundaryDraft = { type: "custom", customType: "some-other-extension", data: 42 };
const compaction: SessionBoundaryDraft = { type: "compaction", summary: "other", firstKeptEntryId: null };

function assistant(text = "progress", errorMessage?: string): AssistantMessage {
  return {
    role: "assistant", content: [{ type: "text", text }], api: model.api, model: model.id, provider: model.provider,
    stopReason: errorMessage ? "error" : "stop", errorMessage, timestamp: Date.now(),
    usage: { input: 5, output: 4, reasoning: 2, cacheRead: 0, cacheWrite: 1, totalTokens: 10,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Command = (args: string, ctx: ExtensionContext) => Promise<void>;
type Tool = {
  name: string; executionMode: string;
  execute(id: string, params: unknown, signal: AbortSignal | undefined, update: undefined, ctx: ExtensionContext):
    Promise<AgentToolResult<unknown>>;
};
type TurnOptions = { tools?: number; entries?: SessionBoundaryDraft[]; status?: number; noRequest?: boolean };
type Message = { customType: string; content: string; details: { kind: string } };

class Host {
  readonly handlers = new Map<string, Handler>();
  readonly commands = new Map<string, Command>();
  readonly tools = new Map<string, Tool>();
  readonly flags = new Map<string, unknown>();
  readonly sent: { message: Message; triggerTurn: boolean }[] = [];
  readonly notices: string[] = [];
  readonly statuses: Array<[string, string | undefined]> = [];
  readonly ctx: ExtensionContext;
  readonly loop: GoalLoop;
  readonly cwd: string;
  branch: unknown[] = [];
  active = ["read", "get_goal", "update_goal"];
  terminal?: (data: string) => unknown;
  shortcut?: (ctx: ExtensionContext) => Promise<void>;
  confirmed = false;
  confirmations = 0;
  idle = true;
  pending = false;
  oauth = false;
  percent = 0;
  aborted = 0;
  switchTo?: Model<Api>;
  last = assistant();
  id = 0;

  constructor(t: TestContext, mode: ExtensionContext["mode"] = "rpc") {
    this.cwd = mkdtempSync(path.join(os.tmpdir(), "goal-"));
    const pi = this.buildPi();
    this.loop = new GoalLoop(pi);
    this.ctx = this.buildContext(mode);
    registerCommands(this.loop);
    registerTools(this.loop);
    this.loop.register();
    this.fire("session_start", { reason: "startup" });
    t.after(() => {
      this.fire("session_shutdown");
      rmSync(this.cwd, { recursive: true, force: true });
    });
  }

  private buildPi(): ExtensionAPI {
    return {
      on: (name: string, handler: Handler) => this.handlers.set(name, handler),
      registerTool: (tool: Tool) => this.tools.set(tool.name, tool),
      registerCommand: (name: string, command: { handler: Command }) => this.commands.set(name, command.handler),
      registerFlag: () => undefined,
      getFlag: (name: string) => this.flags.get(name),
      registerShortcut: (name: string, item: { handler: Host["shortcut"] }) => {
        assert.equal(name, "alt+shift+p");
        this.shortcut = item.handler;
      },
      getActiveTools: () => this.active,
      setActiveTools: (tools: string[]) => { this.active = tools; },
      appendEntry: (customType: string, data: unknown) => this.branch.push({ type: "custom", customType, data }),
      sendMessage: (message: Message, options: { triggerTurn: boolean }) => this.sent.push({ message, ...options }),
      setModel: async (target: Model<Api>) => {
        this.ctx.model = this.switchTo = target;
        return true;
      },
    } as unknown as ExtensionAPI;
  }

  private buildContext(mode: ExtensionContext["mode"]): ExtensionContext {
    return {
      mode, cwd: this.cwd, model, hasUI: mode !== "print", thinkingLevel: "low",
      modelRegistry: { isUsingOAuth: () => this.oauth, find: () => model },
      isIdle: () => this.idle, abort: () => { this.aborted++; }, hasPendingMessages: () => this.pending,
      getContextUsage: () => ({ percent: this.percent }),
      sessionManager: { getBranch: () => this.branch, getSessionId: () => "loop" },
      ui: {
        setStatus: (key: string, value: string | undefined) => this.statuses.push([key, value]),
        notify: (message: string) => this.notices.push(message),
        confirm: async () => { this.confirmations++; return this.confirmed; },
        onTerminalInput: (handler: Host["terminal"]) => {
          this.terminal = handler;
          return () => { this.terminal = undefined; };
        },
      },
    } as unknown as ExtensionContext;
  }

  get state() { return this.loop.state; }
  get goal() { return this.state.goal!; }
  file(name: string) { return path.join(this.cwd, name); }
  command(args: string, name = "goal") { return this.commands.get(name)!(args, this.ctx); }
  update(signal?: AbortSignal) {
    return this.tools.get("update_goal")!.execute("c", { status: "complete" }, signal, undefined, this.ctx);
  }
  fire<T = unknown>(name: string, event = {}): T {
    return this.handlers.get(name)!({ type: name, ...event }, this.ctx) as T;
  }
  begin(): void {
    this.fire("before_agent_start");
    this.fire("agent_start");
  }
  request() {
    return this.fire("before_provider_request", {
      payload: { model: model.id, input: [{ role: "user", content: "test" }], reasoning: { effort: "medium" } },
    });
  }
  turn(message = assistant(), options: TurnOptions = {}) {
    this.fire("turn_start");
    if (!options.noRequest) this.request();
    if (options.status) this.fire("after_provider_response", { status: options.status });
    return this.end(message, options);
  }
  async end(message: AssistantMessage, options: TurnOptions = {}): Promise<BoundaryResult | undefined> {
    this.last = message;
    this.id++;
    return this.fire("turn_end", {
      ...this.boundary(options.entries), messageEntryId: String(this.id), message,
      toolResults: Array(options.tools ?? 0).fill({ role: "toolResult" }),
    });
  }
  boundary(entries: SessionBoundaryDraft[] = []) {
    const { last } = this;
    const outcome = ["error", "aborted"].includes(last.stopReason) ? last.stopReason : "completed";
    return {
      outcome, entries, continue: !!entries.length,
      context: { contextEntries: [{ sourceEntry: { type: "message", id: String(this.id), message: last }, messages: [last] }] },
    };
  }
  async settle(entries?: SessionBoundaryDraft[]): Promise<BoundaryResult | undefined> {
    return this.fire("agent_before_settle", this.boundary(entries));
  }
}

function snapshot(result?: BoundaryResult): PersistedSnapshot {
  const draft = result?.entries?.find(d => d.type === "custom" && d.customType === STATE_TYPE);
  assert.equal(draft?.type, "custom");
  return draft.data as PersistedSnapshot;
}

async function waitForFile(file: string) {
  for (let i = 0; i < 500; i++) {
    if (existsSync(file) && readFileSync(file).length) return;
    await delay(10);
  }
  assert.fail("verification process did not start");
}

test("idle parity, command dispatch, dynamic tool exposure and inherited status bar", async t => {
  const h = new Host(t);
  assert.equal(h.request(), undefined);
  assert.equal(h.fire("tool_result", { content: [{ type: "text", text: "x".repeat(9000) }] }), undefined);
  assert.deepEqual(h.active, ["read", "create_goal"]);
  assert.deepEqual([...h.tools.keys()].sort(), ["create_goal", "get_goal", "update_goal"]);
  assert.equal(h.tools.get("update_goal")!.executionMode, "sequential");
  for (const args of ["", "status", "pause", "resume", "clear", "wave", "statusbar bad", "--bogus"]) {
    await h.command(args);
    assert.ok(h.notices.length);
    assert.equal(h.state.goal, null);
  }
  await h.command("statusbar off");
  h.fire("session_start", { reason: "resume" });
  assert.equal(h.state.data.statusBarEnabled, false);
  await h.command("statusbar");
  assert.equal(h.state.data.statusBarEnabled, true);
  await h.command("--persistent --wall 4h task");
  assert.deepEqual(h.active, ["read", "create_goal", "get_goal", "update_goal"]);
  assert.equal(h.sent.at(-1)?.triggerTurn, true);
  assert.match(h.sent.at(-1)!.message.content, /<goal_contract>/);
  await h.command("status");
  assert.match(h.notices.at(-1)!, /task.*\nWave/);
  await h.command("pause");
  assert.equal(h.goal.status, "paused");
  assert.equal(h.sent.at(-1)?.triggerTurn, false);
  assert.deepEqual(h.active, ["read", "create_goal"]);
  await h.command("resume");
  assert.equal(h.sent.at(-1)?.triggerTurn, true);
  assert.equal(h.goal.status, "active");
  await h.command("clear");
  assert.equal(h.state.goal, null);
  assert.equal(h.state.persistent.enabled, false);
});

test("statusbar off and on immediately clear and restore the active goal in Pi", async t => {
  const h = new Host(t, "tui");
  await h.command("--persistent work");
  const count = h.statuses.length;
  await h.command("statusbar off");
  assert.deepEqual(h.statuses.slice(count), [["pi-persistent", undefined]]);
  await h.command("statusbar on");
  assert.equal(h.statuses.length, count + 2);
  const [key, value] = h.statuses.at(-1)!;
  assert.equal(key, "pi-persistent");
  assert.match(value!, /^Persistent · Goal active · W1 · 0 tokens · \d+s$/);
});

test("tool creation is explicit and cannot replace a contract, prose completion waits for settlement", async t => {
  const h = new Host(t);
  const create = (objective: string) =>
    h.tools.get("create_goal")!.execute("id", { objective, tokenBudget: 123 }, undefined, undefined, h.ctx);
  assert.equal((await create(" ")).isError, true);
  assert.equal((await create("work")).isError, undefined);
  assert.equal((await create("different")).isError, true);
  const read = await h.tools.get("get_goal")!.execute("id", {}, undefined, undefined, h.ctx);
  assert.equal((read.details as { remainingTokens: number }).remainingTokens, 123);
  assert.equal((await h.update()).isError, false);
  assert.equal(h.goal.status, "active");
  await h.turn();
  assert.equal(snapshot(await h.settle()).goal?.status, "complete");
  assert.equal(h.goal.tokensUsed, 10);
  assert.deepEqual(h.active, ["read", "create_goal"]);
  assert.equal((await h.update()).isError, true);
});

test("TUI requests consent for replacement and RPC, print and JSON never open a prompt", async t => {
  for (const mode of ["tui", "rpc", "print", "json"] as const) {
    const h = new Host(t, mode);
    await h.command("--persistent original");
    const id = h.goal.id;
    await h.command("attempt");
    assert.equal(h.goal.id, id);
    assert.equal(h.confirmations, mode === "tui" ? 1 : 0);
    if (mode === "tui") {
      h.confirmed = true;
      await h.command("accepted");
      assert.equal(h.goal.objective, "accepted");
    } else assert.match(h.notices.at(-1)!, /--replace/);
    const confirms = h.confirmations;
    await h.command("--replace final");
    assert.equal(h.goal.objective, "final");
    assert.equal(h.confirmations, confirms);
    assert.equal(h.state.persistent.enabled, false);
  }
});

test("goal, manual command, shortcut, virtual model and CLI ownership are deterministic", async t => {
  const h = new Host(t);
  await h.command("--persistent first");
  assert.equal(h.goal.persistentLinked, true);
  await h.command("on", "persist");
  assert.equal(h.goal.persistentLinked, false);
  await h.command("clear");
  assert.equal(h.state.persistent.enabled, true);
  await h.shortcut!(h.ctx);
  assert.equal(h.state.persistent.origin, null);
  await h.command("--persistent second");
  h.ctx.model = { ...model, api: "pi-virtual", id: model.id + "-persistent" };
  h.fire("model_select", { model: h.ctx.model });
  assert.equal(h.goal.persistentLinked, false);
  await h.command("--replace third");
  assert.equal(h.state.persistent.origin, "manual");
  await h.command("off", "persist");
  assert.equal(h.switchTo, model);
  assert.equal(h.state.persistent.enabled, false);
  await h.command("deadline 20m", "persist");
  assert.equal(h.state.persistent.deadlineSec, 1200);
  await h.command("wire disabled", "persist");
  await h.command("status", "persist");
  assert.match(h.notices.at(-1)!, /sk-api.*\nWire disabled/);
  h.flags.set("persistent", true);
  h.flags.set("persistent-deadline", "8h");
  h.flags.set("persistent-wire", "experimental");
  h.fire("session_start", { reason: "resume" });
  assert.equal(h.state.persistent.enabled, false);
  h.fire("session_start", { reason: "new" });
  assert.equal(h.state.persistent.origin, "cli");
  assert.equal(h.state.persistent.wireMode, "experimental");
  assert.equal(h.state.persistent.deadlineSec, 28800);
  assert.equal(h.state.goal, null);
});

const rejection = '400 {"error":{"message":"Invalid value: \'disabled\'","param":"reasoning.effort","code":"invalid_value"}}';

test("standalone and goal 400 retry once through a null context edit with no duplicate prompt", async t => {
  for (const linked of [false, true]) {
    const h = new Host(t);
    if (linked) await h.command("--persistent task");
    else await h.command("on", "persist");
    h.begin();
    await h.turn(assistant("", rejection), { status: 400 });
    const retry = await h.settle([upstream]);
    assert.ok(retry?.entries);
    assert.equal(retry.continue, true);
    assert.deepEqual(retry.entries.slice(0, 2), [upstream, { type: "context_edit", targetId: "1", replacement: null }]);
    assert.equal(retry.entries.length, 3);
    assert.equal(snapshot(retry).persistent.fallbackWireMode, "experimental");
    assert.equal(h.loop.wire.ledger.baseline, null);
    assert.match(h.notices.at(-1)!, /Retrying once/);
    assert.match(JSON.stringify(h.request()), /experimental.*24h/);
    await h.turn(assistant("", rejection), { status: 400 });
    const failed = await h.settle();
    assert.ok(!failed?.continue);
    if (linked) assert.equal(h.goal.status, "blocked");
    assert.equal(h.sent.length, linked ? 1 : 0);
  }
});

test("fallback refuses stale turns, contradictory values, wrong routes, OAuth, explicit modes and missing status", async t => {
  const cases = [
    { status: 403 }, { status: 400, text: "account disabled" }, { status: 400, text: "Invalid value: medium for effort. Use disabled" },
    { status: 400, text: "bad tool" }, { status: 400, oauth: true }, { status: 400, wire: "disabled" },
    { status: 400, wire: "experimental" }, { status: 400, off: true }, { status: 400, stale: true },
    { status: 400, codex: true }, { status: 400, mismatch: true }, { status: undefined },
  ];
  for (const c of cases) {
    const h = new Host(t);
    if (!c.off) await h.command("on", "persist");
    if (c.wire) await h.command("wire " + c.wire, "persist");
    if (c.codex) h.ctx.model = { ...model, api: "openai-codex-responses" };
    h.oauth = !!c.oauth;
    const message = assistant("", c.text ?? rejection);
    if (c.codex) message.api = "openai-codex-responses";
    if (c.mismatch) message.model = "different";
    await h.turn(message, { status: c.status });
    if (c.stale) h.id++;
    assert.equal(await h.settle(), undefined, JSON.stringify(c));
    assert.equal(h.state.persistent.fallbackWireMode, null);
  }
});

test("non-retryable provider failure blocks even if the deliverable exists and checks would pass", async t => {
  for (const status of [400, 401, 403, 404]) {
    const h = new Host(t);
    writeFileSync(h.file("ready"), "ready");
    await h.command('--persistent --deliverable ready --verify "touch checked" work');
    await h.turn(assistant("", "account disabled"), { status });
    const result = await h.settle([upstream]);
    assert.equal(result?.continue, false);
    assert.deepEqual(result?.entries?.[0], upstream);
    assert.equal(snapshot(result).goal?.status, "blocked");
    assert.match(h.goal.blocker!, /Provider error/);
    assert.equal(existsSync(h.file("checked")), false);
  }
});

test("token delta prefers finite total and never counts reasoning twice", () => {
  const counts = { input: 10, output: 6, cacheRead: 9, cacheWrite: 3, reasoning: 4 };
  assert.equal(tokenDeltaFromUsage({ ...counts, totalTokens: 23 }), 23);
  for (const totalTokens of [NaN, Infinity, undefined]) assert.equal(tokenDeltaFromUsage({ ...counts, totalTokens }), 28);
  assert.equal(tokenDeltaFromUsage({ totalTokens: -1 }), 0);
  assert.equal(tokenDeltaFromUsage(), 0);
});

function toolRequest(): AssistantMessage {
  const message = assistant();
  message.stopReason = "toolUse";
  message.content = ["a", "b"].map(id => ({ type: "toolCall", id, name: "probe", arguments: {} }));
  return message;
}

function transport(message: AssistantMessage): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "start", partial: message });
  if (message.stopReason === "aborted") stream.push({ type: "error", reason: "aborted", error: message });
  else stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
  stream.end();
  return stream;
}

test("real pi-agent-core Agent stops at one transport and one budget transition, then restores ordinary tools", async t => {
  const h = new Host(t);
  await h.command("--tokens 10 test");
  let transportCalls = 0;
  let budgetTransitions = 0;
  let tools = 0;
  let abortedStreams = 0;
  const agent = new Agent({
    initialState: {
      model, tools: [{
        name: "probe", label: "Probe", description: "Count executions", parameters: Type.Object({}),
        async execute() {
          tools++;
          return { content: [{ type: "text", text: "ok" }], details: {} };
        },
      }],
    },
    streamFn(_model, _ctx, options) {
      if (options?.signal?.aborted) {
        abortedStreams++;
        return transport({ ...assistant(), stopReason: "aborted" });
      }
      transportCalls++;
      return transport(transportCalls <= 2 ? toolRequest() : assistant("ordinary response"));
    },
    beforeToolCall: async () => h.fire<BeforeToolCallResult | undefined>("tool_call"),
    async finishTurn({ message, toolResults }) {
      const decision = await h.end(message, { tools: toolResults.length, entries: [upstream] });
      if (!decision) return;
      assert.deepEqual(decision.entries?.[0], upstream);
      assert.equal(decision.continue, false);
      if (snapshot(decision).goal?.status === "budget_limited") budgetTransitions++;
    },
  });
  h.ctx.abort = () => { h.aborted++; agent.abort(); };
  agent.subscribe(e => {
    if (e.type === "turn_start") h.fire("turn_start");
    if (e.type === "agent_start") h.fire("agent_start");
  });
  await agent.prompt("start");
  assert.deepEqual({ transportCalls, budgetTransitions, turnsCharged: h.goal.totalTurns },
    { transportCalls: 1, budgetTransitions: 1, turnsCharged: 1 });
  assert.equal(h.aborted, 1);
  assert.equal(h.goal.tokensUsed, 10);
  assert.equal(tools, 2);
  assert.ok(abortedStreams <= 1);
  assert.deepEqual(h.fire("tool_call"), { block: true, terminate: true, reason: "Goal budget reached" });
  h.fire("agent_settled", { aborted: true });
  assert.equal(h.goal.status, "budget_limited");
  assert.equal(h.fire("tool_call"), undefined);
  await agent.prompt("ordinary user request");
  assert.equal(transportCalls, 3);
  assert.equal(tools, 4);
  assert.equal(h.goal.totalTurns, 1);
  assert.equal(h.goal.tokensUsed, 10);
  assert.equal(h.aborted, 1);
});

test("expired wall budget is scoped to the active turn and resume must cover the right limit", async t => {
  const h = new Host(t);
  await h.command("--wall 1s work");
  h.goal.wallStartedAt -= 2000;
  assert.equal(h.fire("tool_call"), undefined);
  h.fire("turn_start");
  assert.deepEqual(h.fire("tool_call"), { block: true, terminate: true, reason: "Goal budget reached" });
  await h.end(assistant());
  h.fire("agent_settled", { aborted: true });
  assert.equal(h.fire("tool_call"), undefined);
  assert.equal(h.goal.status, "budget_limited");
  await h.command("resume --tokens 500");
  assert.equal(h.goal.status, "budget_limited");
  await h.command("resume --wall 0");
  assert.equal(h.goal.status, "active");
  assert.equal(h.goal.wallBudgetSec, null);
});

test("wave draft preserves upstream entries and restores the full post-rotation snapshot alone", async t => {
  const h = new Host(t);
  await h.command("--max-turns 1 --waves 0 --tokens 20k --persistent work");
  const rotation = await h.turn(toolRequest(), { tools: 2, entries: [upstream] });
  assert.ok(rotation?.entries);
  assert.equal(rotation.continue, true);
  assert.deepEqual(rotation.entries.map(e => e.type), ["custom", "compaction", "custom", "custom_message"]);
  const draft = rotation.entries[1];
  assert.equal(draft.type, "compaction");
  assert.equal(draft.firstKeptEntryId, null);
  assert.match(draft.summary, /<goal_contract>/);
  assert.deepEqual(draft.details, { source: WAVE_SOURCE, version: 1, snapshot: snapshot(rotation) });
  const restored = restoreFromBranch({ getBranch: () => [draft] });
  assert.ok(restored?.goal);
  assert.deepEqual(restored, h.state.data);
  assert.equal(restored.goal.currentWave, 2);
  assert.equal(restored.goal.turnsInWave, 0);
  assert.equal(restored.goal.totalTurns, 1);
  assert.equal(restored.goal.tokenBudget, 20000);
  assert.equal(h.loop.wire.ledger.baseline, null);
  await h.turn(toolRequest(), { tools: 1 });
  assert.equal(restored.goal.currentWave, 2, "snapshots must not alias live state");
  assert.equal(h.goal.currentWave, 3);
});

test("competing compaction defers rotation at both boundaries without dropping drafts", async t => {
  const h = new Host(t);
  await h.command("--max-turns 1 task");
  const entries = [upstream, compaction];
  const mid = await h.turn(toolRequest(), { tools: 1, entries });
  assert.equal(mid?.continue, undefined);
  assert.deepEqual(mid?.entries?.slice(0, 2), entries);
  assert.equal(h.goal.currentWave, 1);
  const settled = await h.settle(entries);
  assert.deepEqual(settled?.entries?.slice(0, 2), entries);
  assert.equal(settled?.entries?.filter(e => e.type === "compaction").length, 1);
  assert.equal(settled?.continue, true);
  assert.equal(h.goal.currentWave, 1);
  assert.equal(h.goal.totalContinuations, 1);
});

test("manual wave works with auto-waves disabled and the wave cap stops mid-tool loops", async t => {
  const h = new Host(t);
  await h.command("--no-waves --max-turns 1 task");
  await h.turn(toolRequest(), { tools: 2 });
  assert.equal(h.goal.currentWave, 1);
  await h.command("wave");
  assert.equal(h.sent.at(-1)!.triggerTurn, true);
  await h.turn();
  const manual = await h.settle([upstream]);
  assert.equal(manual?.entries?.[1].type, "compaction");
  assert.equal(h.goal.currentWave, 2);
  await h.command("--replace --waves 1 other");
  h.percent = 90;
  const capped = await h.turn(toolRequest(), { tools: 1 });
  assert.equal(capped?.continue, false);
  assert.equal(h.goal.budgetExceededReason, "max_waves");
  assert.equal(h.aborted, 1);
  h.fire("agent_settled", { aborted: true });
  await h.command("resume");
  assert.equal(h.goal.status, "budget_limited");
  await h.command("resume --waves 0");
  assert.equal(h.goal.status, "active");
});

test("automatic compaction injects the contract on the immediate overflow retry and keeps an identical prefix", async t => {
  const h = new Host(t);
  await h.command("--persistent --no-waves inspect files");
  await h.turn();
  assert.ok(h.loop.wire.controls.activeWindow);
  const writes = h.branch.length;
  h.fire("session_compact", { fromExtension: false, reason: "overflow", willRetry: true });
  assert.equal(h.branch.length, writes + 1);
  assert.equal(h.loop.wire.controls.activeWindow, false);
  assert.equal(h.loop.wire.ledger.baseline, null);
  const summary = { role: "compactionSummary", summary: "summary", timestamp: 77, tokensBefore: 1 };
  const messages = [summary, { role: "user", content: "retry now", timestamp: 80 }];
  type Result = { messages: AgentMessage[] };
  const first = h.fire<Result>("context", { messages });
  assert.equal(messages.length, 2);
  const contract = first.messages[1];
  assert.equal(contract.role, "custom");
  assert.equal(contract.timestamp, summary.timestamp);
  assert.equal(contract.display, false);
  assert.match(String(contract.content), /<goal_contract>[\s\S]*inspect files[\s\S]*<\/goal_contract>/);
  assert.equal(contract.customType, "pi-persistent-contract");
  const encoded = JSON.stringify(first.messages);
  await h.turn();
  const second = h.fire<Result>("context", { messages: [...messages, assistant()] });
  assert.equal(JSON.stringify(second.messages.slice(0, 3)), encoded);
  assert.equal(h.fire("context", second), undefined);
  assert.equal(h.fire("context", { messages: [{ ...summary, summary: "other" }] }), undefined);
  assert.equal(h.fire("context", { messages }), undefined);
  h.fire("session_compact", { fromExtension: false });
  assert.ok(h.fire("context", { messages }));
  h.fire("session_compact", { fromExtension: true });
  assert.equal(h.fire("context", { messages }), undefined);
  h.fire("session_compact", { fromExtension: false });
  await h.command("clear");
  assert.equal(h.fire("context", { messages }), undefined);
});

test("reload pauses, branch navigation restores only the selected branch, and new resets state", async t => {
  const h = new Host(t);
  await h.command("--persistent task");
  const saved = h.branch.slice();
  h.fire("session_start", { reason: "reload" });
  assert.equal(h.goal.status, "paused");
  assert.equal(h.branch.length, 2);
  assert.match(h.notices.at(-1)!, /Goal paused after reload.*\/goal resume/);
  const gen = h.state.goalGeneration;
  h.branch = [];
  h.fire("session_tree");
  assert.equal(h.state.goal, null);
  h.branch = saved;
  h.fire("session_tree");
  assert.ok(h.state.goalGeneration > gen);
  assert.equal(h.goal.status, "active");
  assert.equal(h.state.persistent.enabled, true);
  h.fire("session_start", { reason: "new" });
  assert.equal(h.state.goal, null);
  assert.equal(h.state.persistent.enabled, false);
  for (const reason of ["fork", "resume", "startup"]) {
    h.fire("session_start", { reason });
    assert.equal(h.goal.objective, "task");
  }
});

test("streaming abort pauses once, does not charge or send a continuation", async t => {
  const h = new Host(t);
  await h.command("work");
  const writes = h.branch.length;
  assert.equal(await h.turn({ ...assistant(), stopReason: "aborted" }), undefined);
  h.fire("agent_settled", { aborted: true });
  assert.equal(h.goal.status, "paused");
  assert.equal(h.goal.tokensUsed, 0);
  assert.equal(h.goal.totalTurns, 0);
  assert.equal(h.sent.length, 1);
  assert.equal(h.branch.length, writes + 1);
  assert.equal(await h.settle(), undefined);
  await h.command("resume");
  await h.turn({ ...assistant(), stopReason: "aborted" });
  const result = await h.settle([upstream]);
  assert.equal(result?.continue, false);
  assert.equal(snapshot(result).goal?.status, "paused");
});

test("quota handoff settles immediately and every cancellation path clears its external timer", async t => {
  const clears = t.mock.method(globalThis, "clearTimeout");
  for (const action of ["input", "pause", "clear", "resume", "agent_start", "session_before_switch", "session_shutdown"]) {
    const h = new Host(t);
    await h.command("work");
    await h.turn(assistant("", "usage_limit exceeded"), { status: 429 });
    const start = performance.now();
    const decision = await h.settle([upstream]);
    assert.ok(performance.now() - start < 1000);
    assert.equal(decision?.continue, false);
    assert.equal(snapshot(decision).goal?.status, "usage_limited");
    assert.equal(h.goal.quotaWaits, 1);
    assert.equal(h.state.backoffTimer, undefined);
    assert.ok(h.goal.nextRetryAt! > Date.now() + 55_000);
    h.fire("agent_settled", { aborted: false });
    const timer = h.state.backoffTimer;
    assert.ok(timer);
    const at = performance.now();
    const result = h.commands.has("goal") && ["pause", "clear", "resume"].includes(action)
      ? h.command(action) : h.fire(action);
    const elapsed = performance.now() - at;
    assert.equal(h.state.backoffTimer, undefined, action);
    assert.ok(clears.mock.calls.some(call => call.arguments[0] === timer), action);
    assert.ok(elapsed < 50, `${action} cancellation took ${elapsed} ms`);
    await result;
    assert.equal(h.sent.filter(e => e.triggerTurn).length, action === "resume" ? 2 : 1);
  }
});

test("quota delays increase to four intervals, stay capped, and stop after the fifth wait", async t => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const h = new Host(t);
  await h.command("--quota-waits 5 --quota-backoff 10s work");
  for (const [index, seconds] of [10, 20, 30, 40, 40].entries()) {
    await h.turn(assistant("", "rate_limit"), { status: 429 });
    const goal = snapshot(await h.settle()).goal!;
    assert.equal(goal.status, "usage_limited");
    assert.equal(goal.quotaWaits, index + 1);
    assert.equal(goal.nextRetryAt, now + seconds * 1000);
    // Reach the scheduled instant without sleeping through the backoff.
    now = goal.nextRetryAt;
    h.fire("agent_settled", { aborted: false });
    await delay(5);
    assert.equal(h.goal.status, "active");
    assert.equal(h.goal.nextRetryAt, null);
  }
  await h.turn(assistant("", "rate_limit"), { status: 429 });
  const exhausted = snapshot(await h.settle()).goal!;
  assert.equal(exhausted.quotaWaits, 5);
  assert.equal(exhausted.nextRetryAt, null);
  assert.equal(exhausted.status, "usage_limited");
});

test("quota retry wakes an idle goal once, respects exhaustion and ignores a busy session", async t => {
  for (const idle of [true, false]) {
    const h = new Host(t);
    await h.command("--quota-waits 1 work");
    await h.turn(assistant("", "rate_limit"));
    await h.settle();
    h.goal.nextRetryAt = Date.now();
    h.idle = idle;
    h.fire("agent_settled", { aborted: false });
    await delay(30);
    assert.equal(h.goal.status, idle ? "active" : "usage_limited");
    assert.equal(h.sent.length, idle ? 2 : 1);
    if (!idle) continue;
    assert.equal(h.sent.at(-1)!.message.customType, EVENT_TYPE);
    assert.equal(h.sent.at(-1)!.triggerTurn, true);
    assert.equal(h.goal.nextRetryAt, null);
    await h.turn(assistant("", "overloaded"));
    const exhausted = await h.settle();
    assert.equal(h.goal.nextRetryAt, null);
    assert.equal(exhausted?.entries?.at(-1)?.type, "custom_message");
    h.fire("agent_settled", { aborted: false });
    assert.equal(h.state.backoffTimer, undefined);
  }
});

test("native tool AbortSignal cancels the verification group without a false completion", async t => {
  const h = new Host(t);
  await h.command("--verify 'echo $$ > running; sleep 30' check");
  const controller = new AbortController();
  const verifying = h.update(controller.signal);
  await waitForFile(h.file("running"));
  const start = performance.now();
  controller.abort();
  assert.ok(performance.now() - start < 50);
  const reply = await verifying;
  assert.ok(performance.now() - start <= 1500);
  assert.equal(reply.isError, true);
  assert.equal(h.goal.falseDoneIntercepts, 0);
  assert.equal(h.goal.verifiedCompleteGen, null);
  const pid = Number(readFileSync(h.file("running"), "utf8"));
  assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
});

test("TUI Escape and Ctrl+C, real input, pause and shutdown interrupt natural-yield verification", async t => {
  for (const action of ["\x1b", "\x03", "input", "pause", "session_shutdown"]) {
    const h = new Host(t, "tui");
    await h.command("--verify 'echo $$ > running; sleep 30' check");
    await h.turn();
    const verifying = h.settle();
    await waitForFile(h.file("running"));
    const signal = h.state.opAbortController!.signal;
    assert.equal(h.terminal!("x"), undefined);
    assert.equal(signal.aborted, false);
    const start = performance.now();
    if (action.length === 1) assert.equal(h.terminal!(action), undefined);
    else if (action === "pause") await h.command("pause");
    else h.fire(action);
    assert.equal(signal.aborted, true);
    assert.ok(performance.now() - start < 50);
    assert.equal(await verifying, undefined);
    assert.ok(performance.now() - start <= 1500);
    assert.equal(h.goal.lastVerifyStatus, null);
    if (action === "session_shutdown") assert.equal(h.terminal, undefined);
  }
});

test("update_goal rejects false completion and the mechanical breaker accounts once per eligible turn", async t => {
  const h = new Host(t);
  await h.command("--persistent --verify false --verify true work");
  const rejected = await h.update();
  assert.equal(rejected.isError, true);
  assert.equal(JSON.stringify(rejected.content).match(/Command 1 failed/g)?.length, 1);
  assert.equal(h.goal.falseDoneIntercepts, 1);
  assert.equal(h.goal.status, "active");
  assert.equal(h.goal.noProgressStreak, 0);
  for (let i = 1; i <= 3; i++) {
    await h.turn(assistant(`differing prose ${i}`));
    const result = await h.settle([upstream]);
    assert.equal(result?.continue, i < 3);
    assert.deepEqual(result?.entries?.[0], upstream);
    assert.equal(h.goal.noProgressStreak, i);
    assert.equal(await h.settle(), undefined);
    assert.equal(h.goal.noProgressStreak, i);
  }
  assert.equal(h.goal.status, "blocked");
  assert.equal(h.goal.totalContinuations, 2);
  await h.command("status");
  assert.equal(h.notices.at(-1)?.match(/Command 1 failed/g)?.length, 1);
  assert.deepEqual(h.active, ["read", "create_goal"]);
  await h.command("resume");
  assert.equal(h.goal.noProgressStreak, 0);
  assert.equal(h.goal.status, "active");
});

test("completion gate reuses an unchanged pass and rechecks changed workspace bytes", async t => {
  const h = new Host(t);
  await h.command("--persistent --verify 'echo run >> checks; test -s ready' --deliverable ready work");
  writeFileSync(h.file("ready"), "done");
  assert.equal((await h.update()).isError, false);
  assert.equal(h.goal.status, "active");
  await h.turn();
  const done = await h.settle([upstream]);
  assert.equal(snapshot(done).goal?.status, "complete");
  assert.equal(h.state.persistent.enabled, false);
  assert.deepEqual(done?.entries?.[0], upstream);
  assert.equal(readFileSync(h.file("checks"), "utf8"), "run\n");
  await h.command("--verify 'echo next >> checks; test -s ready' work");
  assert.equal((await h.update()).isError, false);
  writeFileSync(h.file("ready"), "");
  await h.turn();
  assert.equal((await h.settle())?.continue, true);
  assert.equal(h.goal.status, "active");
  assert.equal(readFileSync(h.file("checks"), "utf8"), "run\nnext\nnext\n");
});

test("incomplete post-verify fingerprint forces re-execution for both cached pass and cached fail", async t => {
  for (const success of [true, false]) {
    const h = new Host(t);
    await h.command(`--verify 'echo run >> count; ${success}' work`);
    writeFileSync(h.file("oversized"), "");
    truncateSync(h.file("oversized"), 10 * 1024 * 1024 + 1);
    assert.equal((await h.update()).isError, !success);
    assert.equal(h.goal.lastWorkspaceFpComplete, false);
    assert.equal(h.goal.verifiedCompleteFp, null);
    await h.turn();
    const decision = await h.settle();
    assert.equal(decision?.continue, !success);
    assert.equal(readFileSync(h.file("count"), "utf8"), "run\nrun\n");
  }
});

test("verification is generation-fenced against replacement during a tool or a settlement", async t => {
  for (const useTool of [true, false]) {
    const h = new Host(t);
    await h.command("--verify 'echo running > started; sleep 30' first");
    await h.turn();
    const start = h.state.goalGeneration;
    const pending = useTool ? h.update() : h.settle();
    await waitForFile(h.file("started"));
    await h.command("--replace second");
    const result = await pending;
    if (useTool) assert.equal((result as AgentToolResult<unknown>).isError, true);
    else assert.equal(result, undefined);
    assert.ok(h.state.goalGeneration > start);
    assert.equal(h.goal.objective, "second");
    assert.equal(h.goal.status, "active");
    assert.equal(h.goal.lastVerifyStatus, null);
    assert.equal(h.goal.falseDoneIntercepts, 0);
  }
});

test("prose and empty replies block on repeat streaks, while changed work resets the digest", async t => {
  const h = new Host(t);
  await h.command("work");
  for (let i = 0; i < 3; i++) {
    await h.turn(assistant(""));
    assert.equal((await h.settle())?.continue, i < 2);
  }
  assert.equal(h.goal.status, "blocked");
  await h.command("--replace other");
  for (let i = 0; i < 3; i++) {
    await h.turn(assistant(`same  ${i}ms`));
    await h.settle();
    assert.equal(h.goal.noProgressStreak, i);
  }
  writeFileSync(h.file("work"), "change");
  for (let i = 0; i <= 3; i++) {
    await h.turn(assistant(`same ${i}ms`));
    await h.settle();
    assert.equal(h.goal.noProgressStreak, i);
  }
  assert.equal(h.goal.status, "blocked");
});

test("pending input yields before verification, then natural completion releases only linked mode", async t => {
  const h = new Host(t);
  await h.command("--persistent --verify 'touch done' task");
  await h.command("on", "persist");
  await h.turn();
  h.pending = true;
  assert.equal(await h.settle(), undefined);
  assert.equal(existsSync(h.file("done")), false);
  h.pending = false;
  await h.turn();
  assert.equal((await h.settle())?.continue, false);
  assert.equal(h.goal.status, "complete");
  assert.equal(h.state.persistent.origin, "manual");
  assert.equal(existsSync(h.file("done")), true);
});
