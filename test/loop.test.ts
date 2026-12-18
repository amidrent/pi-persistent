import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { setImmediate as nextTick, setTimeout as delay } from "node:timers/promises";
import { Agent, type AgentMessage, type AgentToolResult, type BeforeToolCallResult } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type {
  BoundaryResult, ContextEvent, ExtensionAPI, ExtensionContext, ExtensionVirtualModel, SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerCommands } from "../src/harness/commands.ts";
import { GoalLoop, tokenDeltaFromUsage } from "../src/harness/loop.ts";
import { registerTools } from "../src/harness/tools.ts";
import { registerVirtualModels } from "../src/model-layer/virtual-models.ts";
import { restoreFromBranch } from "../src/state/store.ts";
import { computeWorkspaceFingerprint } from "../src/verify/fingerprint.ts";
import { EVENT_TYPE, STATE_TYPE, WAVE_SOURCE, type PersistedSnapshot } from "../src/types.ts";

const agentDir = mkdtempSync(path.join(os.tmpdir(), "loop-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(agentDir, { recursive: true, force: true }));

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
type TurnOptions = { tools?: number | AgentMessage[]; entries?: SessionBoundaryDraft[]; status?: number; noRequest?: boolean };
type Message = { customType: string; content: string; details: { kind: string; goalId: string; generation: number } };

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
  settings: unknown = {};
  usage: ReturnType<ExtensionContext["getContextUsage"]> = { tokens: 0, contextWindow: model.contextWindow, percent: 0 };
  readonly virtuals: ExtensionVirtualModel[] = [];
  aborted = 0;
  switchTo?: Model<Api>;
  last = assistant();
  id = 0;

  constructor(t: TestContext, mode: ExtensionContext["mode"] = "rpc") {
    this.cwd = mkdtempSync(path.join(os.tmpdir(), "goal-"));
    const pi = this.buildPi();
    this.loop = new GoalLoop(pi);
    this.ctx = this.buildContext(mode);
    registerVirtualModels(pi);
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
      getSettings: () => this.settings,
      registerVirtualModel: (alias: ExtensionVirtualModel) => this.virtuals.push(alias),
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
      waitForIdle: async () => {},
      getContextUsage: () => this.usage,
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

  useTokens(tokens: number | null, contextWindow = model.contextWindow) {
    this.usage = { tokens, contextWindow, percent: tokens === null ? null : tokens / contextWindow * 100 };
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
  get triggers() { return this.sent.filter(item => item.triggerTurn).map(item => item.message); }
  get startMessage() { return { ...this.triggers.at(-1)!, role: "custom" as const, timestamp: 1, display: true }; }
  begin(message?: Message): void {
    this.fire("before_agent_start", message ? { messageType: "custom", message } : { messageType: "user", prompt: "user" });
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
      toolResults: Array.isArray(options.tools) ? options.tools : Array(options.tools ?? 0).fill({ role: "toolResult" }),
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

async function until(ready: () => boolean, label: string, timeout = 1000) {
  const end = performance.now() + timeout;
  while (!ready()) {
    assert.ok(performance.now() < end, `Timed out waiting for ${label}`);
    await delay(5);
  }
}

function waitForFile(file: string) {
  return until(() => existsSync(file) && readFileSync(file, "utf8").includes("\n"), "verification process", 5000);
}

function latch() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

function barrier() {
  const entered = latch();
  const exit = latch();
  return { entered: entered.ready, release: exit.release, handler: () => { entered.release(); return exit.ready; } };
}

// Pi may already report idle while other settled handlers are still running.
function holdIdle(h: Host) {
  const idle = latch();
  h.idle = false;
  Object.assign(h.ctx, { waitForIdle: () => idle.ready });
  return async () => {
    h.idle = true;
    idle.release();
    await nextTick();
  };
}

async function orderedRunner(h: Host, handlers: Record<string, Handler>, first = false) {
  const { ExtensionRunner, SessionManager, createExtensionRuntime } = await import("@earendil-works/pi-coding-agent");
  const extension = (name: string, map: [string, Handler][]) => ({
    path: name, handlers: new Map(map.map(([event, handler]) => [event, [handler]])),
  });
  const ordered = [extension("persistent", [...h.handlers]), extension("observer", Object.entries(handlers))];
  if (first) ordered.reverse();
  const runner = new ExtensionRunner(ordered as unknown as ConstructorParameters<typeof ExtensionRunner>[0],
    createExtensionRuntime(), h.cwd, SessionManager.inMemory(h.cwd), h.ctx.modelRegistry);
  runner.createContext = () => h.ctx;
  runner.onError(error => assert.fail(error.error));
  return runner;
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

async function prepareStart(h: Host, source: string) {
  await h.command("unique-cancel-marker");
  if (source === "resume") {
    await h.command("pause");
    await h.command("resume");
  } else if (source === "wave") {
    await h.turn();
    h.fire("agent_settled", { aborted: false });
    await h.command("wave");
  } else if (source === "quota") {
    await h.turn(assistant("", "rate_limit"));
    await h.settle();
    h.goal.nextRetryAt = Date.now();
    h.fire("agent_settled", { aborted: false });
    await until(() => h.triggers.length >= 2, "quota start");
    assert.equal(h.triggers.length, 2);
  }
  const message = h.startMessage;
  assert.equal(message.details.goalId, h.goal.id);
  assert.equal(message.details.generation, h.state.goalGeneration);
  assert.equal(h.loop.ownsCurrentOrPendingRun(h.goal.id), true);
  return message;
}

const beforeCompact = { reason: "threshold", branchEntries: [], signal: new AbortController().signal };
const stoppedTool = { block: true, terminate: true, reason: "Goal stopped" };

async function stopBeforeTransport(h: Host, source: string, point: string, action: string) {
  const message = await prepareStart(h, source);
  const pause = barrier();
  const runner = await orderedRunner(h, { before_agent_start: pause.handler }, point === "prepare");
  h.idle = false;
  const starting = runner.emitBeforeAgentStart({ messageType: "custom", message }, { cwd: h.cwd });
  await pause.entered;
  if (point === "message") {
    pause.release();
    await starting;
    await runner.emit({ type: "agent_start" });
    h.fire("turn_start");
    assert.equal(await runner.emitMessageEnd({ type: "message_end", message }), undefined);
  }
  await h.command(action);
  await h.command(action);
  pause.release();
  await starting;
  if (point !== "message") {
    await runner.emit({ type: "agent_start" });
    const neutral = await runner.emitMessageEnd({ type: "message_end", message });
    assert.deepEqual(neutral, { ...message, content: "", display: false });
  }
  assert.equal(h.aborted, 1, `${source} ${point} ${action}`);
  assert.deepEqual(h.fire("tool_call"), stoppedTool);
  assert.deepEqual(h.fire("session_before_compact", beforeCompact), { cancel: true });
  const writes = h.branch.length;
  h.idle = true;
  await runner.emit({ type: "agent_settled", aborted: true });
  assert.equal(h.branch.length, writes);
  assert.equal(h.loop.ownsCurrentOrPendingRun(message.details.goalId), false);
  assert.equal(h.state.goal?.status, action === "pause" ? "paused" : undefined);
  assert.equal(h.fire("session_before_compact", { ...beforeCompact, reason: "manual" }), undefined);
  assert.equal(h.fire("tool_call"), undefined);
  h.begin();
  const keep = { ...message, customType: "other", content: "keep" };
  const empty = { ...message, details: {}, content: "" };
  assert.deepEqual(await runner.emitContext([message, keep, empty]), [keep]);
  assert.equal(h.aborted, 1);
}

for (const source of ["create", "resume", "wave", "quota"]) {
  test(`${source} start: stop before and after before_agent_start and after message_end is monotonic`, async t => {
    for (const point of ["prepare", "second", "message"]) {
      for (const action of ["pause", "clear"]) await stopBeforeTransport(new Host(t), source, point, action);
    }
  });
}

test("ENOSPC writing the cancellation marker cannot prevent a pre-transport pause or clear", async t => {
  for (const action of ["pause", "clear"]) {
    const h = new Host(t);
    const message = await prepareStart(h, "create");
    const held = barrier();
    let requests = 0;
    const agent = new Agent({
      initialState: { model },
      async transformContext(messages) {
        await held.handler();
        return messages;
      },
      streamFn(_model, _ctx, options) {
        if (options?.signal?.aborted) return transport({ ...assistant(), stopReason: "aborted" });
        requests++;
        return transport(assistant());
      },
    });
    h.idle = false;
    h.begin(message);
    h.ctx.abort = () => { h.aborted++; agent.abort(); };
    const run = agent.prompt(message);
    await held.entered;
    assert.match(JSON.stringify(agent.state.messages), /unique-cancel-marker/);
    const append = h.loop.pi.appendEntry;
    const abortsAtWrite: number[] = [];
    h.loop.pi.appendEntry = (type, data) => {
      if (type !== "pi-persistent-cancelled-start") return append(type, data);
      abortsAtWrite.push(h.aborted);
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    };
    const notify = t.mock.method(h.ctx.ui, "notify");
    const stopping = h.command(action);
    held.release();
    await Promise.all([stopping, run]);
    assert.deepEqual(abortsAtWrite, [1]);
    assert.equal(h.aborted, 1);
    assert.equal(requests, 0);
    assert.deepEqual(h.fire("tool_call"), stoppedTool);
    assert.deepEqual(h.fire("context", { messages: [message] }), { messages: [] });
    if (action === "pause") assert.equal(h.goal.status, "paused");
    else assert.equal(h.state.goal, null);
    assert.match(h.notices.join("\n"), /Could not persist cancellation marker: .*ENOSPC/);
    assert.equal(notify.mock.calls[0].arguments[1], "warning");
  }
});

test("failed preparation leaves no abort on idle stop, and stale generations cannot take over on resume", async t => {
  const h = new Host(t);
  await h.command("old");
  const old = h.startMessage;
  // _prepareRun failed without reaching before_agent_start or agent_settled.
  await h.command("pause");
  assert.equal(h.aborted, 0);
  assert.equal(h.loop.ownsCurrentOrPendingRun(old.details.goalId), false);
  await h.command("resume");
  const fresh = h.startMessage;
  assert.notEqual(old.details.generation, fresh.details.generation);
  h.idle = false;
  h.begin(old);
  assert.equal(h.aborted, 1);
  h.fire("agent_settled", { aborted: true });
  assert.equal(h.goal.status, "active");
  h.begin(fresh);
  assert.equal(h.aborted, 1);
  assert.deepEqual(h.fire("context", { messages: [old, fresh] }), { messages: [fresh] });
  await h.command("pause");
  assert.equal(h.aborted, 2);
});

test("a queued start rechecks identity, generation, status and budget even without a preceding stop", async t => {
  for (const change of ["goalId", "generation", "status", "wall"]) {
    const h = new Host(t);
    await h.command("--wall 1s work");
    const message = structuredClone(h.startMessage);
    if (change === "goalId") message.details.goalId = "other";
    if (change === "generation") message.details.generation--;
    if (change === "status") h.goal.status = "paused";
    if (change === "wall") h.goal.wallStartedAt -= 1100;
    h.idle = false;
    h.begin(message);
    assert.equal(h.aborted, 1, change);
    assert.deepEqual(h.fire("context", { messages: [message] }), { messages: [] });
    assert.equal(h.loop.wire.userTurnSeq, 0);
    if (change === "wall") assert.equal(h.goal.budgetExceededReason, "wall");
  }
});

test("restored goals own user prompts, and create_goal claims an in-flight user turn", async t => {
  for (const source of ["tree", "tool"]) {
    const h = new Host(t);
    if (source === "tree") {
      await h.command("work");
      h.fire("session_tree");
    }
    h.idle = false;
    h.begin();
    if (source === "tool") {
      h.fire("turn_start");
      const result = await h.tools.get("create_goal")!.execute("call", { objective: "work" }, undefined, undefined, h.ctx);
      assert.ok(!result.isError);
      assert.equal(h.triggers.length, 0);
    }
    assert.equal(h.loop.ownsCurrentOrPendingRun(h.goal.id), true);
    await h.command("pause");
    assert.equal(h.aborted, 1);
    assert.deepEqual(h.fire("tool_call"), stoppedTool);
    await h.command("clear");
    assert.equal(h.aborted, 1);
    h.fire("agent_settled", { aborted: true });
    assert.equal(h.state.goal, null);
    assert.equal(h.fire("tool_call"), undefined);
  }
});

test("replacement aborts pending or streaming A once; B waits for idle and remains cancellable", async t => {
  for (const started of [false, true]) {
    for (const clear of [false, true]) {
      const h = new Host(t);
      await h.command("first");
      const old = h.startMessage;
      const release = holdIdle(h);
      if (started) {
        h.begin(old);
        h.fire("turn_start");
        h.request();
      }
      await h.command("--replace second");
      assert.equal(h.aborted, 1);
      assert.deepEqual(h.active, ["read", "create_goal"]);
      assert.equal(h.triggers.length, 1);
      assert.equal(h.loop.ownsCurrentOrPendingRun(h.goal.id), false);
      if (!started) {
        h.begin(old);
        assert.deepEqual(h.fire("context", { messages: [old] }), { messages: [] });
      } else assert.equal(h.fire("context", { messages: [old] }), undefined);
      if (clear) await h.command("clear");
      assert.equal(h.aborted, 1);
      h.fire("agent_settled", { aborted: true });
      assert.equal(h.triggers.length, 1);
      await release();
      assert.equal(h.triggers.length, clear ? 1 : 2);
      if (!clear) {
        assert.equal(h.goal.status, "active");
        assert.match(h.startMessage.content, /second/);
        assert.equal(h.loop.ownsCurrentOrPendingRun(h.goal.id), true);
      }
    }
  }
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

test("new input aborts a pending replacement confirmation without changing the existing goal", async t => {
  const h = new Host(t, "tui");
  await h.command("existing");
  const before = h.state.snapshot();
  const confirmation = latch();
  let signal: AbortSignal | undefined;
  h.ctx.ui.confirm = async (_, _text, options) => {
    signal = options?.signal;
    await confirmation.ready;
    return true;
  };
  const replacing = h.command("candidate");
  assert.ok(signal && !signal.aborted);
  h.fire("input");
  assert.ok(signal.aborted);
  confirmation.release();
  await replacing;
  assert.deepEqual(h.state.snapshot(), before);
  assert.equal(h.triggers.length, 1);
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

function toolRequest(ids = ["a", "b"]): AssistantMessage {
  const message = assistant();
  message.stopReason = "toolUse";
  message.content = ids.map(id => ({ type: "toolCall", id, name: "probe", arguments: {} }));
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
  assert.deepEqual(h.fire("session_before_compact", beforeCompact), { cancel: true });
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

test("real pi-agent-core Agent skips remaining sequential tools on goal stop and restores them next run", async t => {
  for (const action of ["pause", "clear"]) {
    const h = new Host(t);
    await h.command("task");
    h.idle = false;
    h.begin(h.startMessage);
    const executed: string[] = [];
    let requests = 0;
    const agent = new Agent({
      initialState: { model, tools: [{
        name: "probe", label: "Probe", description: "Record executions", parameters: Type.Object({}),
        executionMode: "sequential",
        async execute(id) {
          executed.push(id);
          if (id === "first") await h.command(action);
          return { content: [{ type: "text", text: id }], details: {} };
        },
      }] },
      streamFn(_model, _ctx, options) {
        if (options?.signal?.aborted) return transport({ ...assistant(), stopReason: "aborted" });
        requests++;
        if (requests === 1) return transport(toolRequest(["first", "never"]));
        return transport(requests === 2 ? toolRequest(["ordinary"]) : assistant());
      },
      beforeToolCall: async () => h.fire<BeforeToolCallResult | undefined>("tool_call"),
    });
    h.ctx.abort = () => { h.aborted++; agent.abort(); };
    agent.subscribe(event => { if (event.type === "turn_start") h.fire("turn_start"); });
    await agent.prompt("start");
    assert.deepEqual(executed, ["first"]);
    assert.equal(requests, 1);
    assert.equal(h.aborted, 1);
    assert.deepEqual(h.fire("tool_call"), stoppedTool);
    h.fire("agent_settled", { aborted: true });
    h.begin();
    await agent.prompt("ordinary");
    assert.deepEqual(executed, ["first", "ordinary"]);
    assert.equal(requests, 3);
    assert.equal(h.aborted, 1);
  }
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

function waveDraft(decision?: BoundaryResult) {
  return decision?.entries?.find(entry => entry.type === "compaction");
}

test("session_start syncs changed virtual metadata without a model switch or a session write", t => {
  const h = new Host(t);
  assert.equal(h.virtuals.length, 3); // Two initial aliases and one differing physical model.
  assert.equal(h.virtuals[2].contextWindow, model.contextWindow);
  h.fire("session_start", { reason: "startup" });
  assert.equal(h.virtuals.length, 3);
  h.ctx.modelRegistry.find = () => ({ ...model, maxTokens: 65536 });
  h.fire("session_start", { reason: "resume" });
  assert.equal(h.virtuals.length, 4);
  assert.equal(h.virtuals[3].maxTokens, 65536);
  assert.equal(h.switchTo, undefined);
  assert.deepEqual(h.branch, []);
});

test("30 consecutive single-tool turns preserve the default wave and the stable wire window", async t => {
  const h = new Host(t);
  await h.command("on", "persist");
  await h.command("work");
  assert.ok(h.request()); // Bootstrap the physical route before measuring resets.
  const reset = t.mock.method(h.loop.wire, "reset");
  for (let i = 1; i <= 30; i++) {
    h.useTokens(i * 1000);
    const decision = await h.turn(toolRequest([`call${i}`]), { tools: 1 });
    assert.equal(waveDraft(decision), undefined);
    assert.equal(snapshot(decision).goal?.turnsInWave, i);
  }
  assert.equal(h.goal.currentWave, 1);
  assert.equal(h.goal.turnsInWave, 30);
  assert.equal(h.goal.totalTurns, 30);
  assert.equal(reset.mock.callCount(), 0);
});

test("a multi-tool assistant turn counts once; wave-turns 15 opts back into the old trigger", async t => {
  const h = new Host(t);
  await h.command("task");
  assert.equal(waveDraft(await h.turn(toolRequest(), { tools: 2 })), undefined);
  assert.deepEqual([h.goal.currentWave, h.goal.turnsInWave, h.goal.totalTurns], [1, 1, 1]);
  await h.command("--replace --wave-turns 15 task");
  for (let i = 1; i <= 15; i++) {
    const draft = waveDraft(await h.turn(toolRequest(), { tools: 2 }));
    assert.equal(!!draft, i === 15);
  }
  assert.deepEqual([h.goal.currentWave, h.goal.turnsInWave, h.goal.totalTurns], [2, 0, 15]);
});

async function completionTurn(h: Host, kind = "standalone") {
  h.fire("turn_start");
  h.request();
  const message = toolRequest(["c"]);
  message.content[0] = { type: "toolCall", id: "c", name: "update_goal", arguments: { status: "complete" } };
  const update = await h.update(kind === "cancelled" ? AbortSignal.abort() : undefined);
  assert.equal(update.isError, kind === "failed" || kind === "cancelled");
  if (kind === "stale") {
    h.state.transition("paused");
    h.state.transition("active");
  }
  const tools: AgentMessage[] = [{
    content: update.content, role: "toolResult", toolName: "update_goal", toolCallId: "c", isError: !!update.isError, timestamp: Date.now(),
  }];
  if (kind === "mixed") {
    message.content.push({ type: "toolCall", id: "g", name: "get_goal", arguments: {} });
    const get = await h.tools.get("get_goal")!.execute("g", {}, undefined, undefined, h.ctx);
    tools.push({ content: get.content, role: "toolResult", toolName: "get_goal", toolCallId: "g", isError: !!get.isError, timestamp: Date.now() });
  }
  return h.end(message, { tools });
}

test("standalone update_goal at turn 15 leaves the evidence reply to Pi and completion to settlement", async t => {
  const h = new Host(t);
  writeFileSync(h.file("report"), "existing evidence");
  await h.command("--wave-turns 15 --deliverable report task");
  for (let i = 1; i < 15; i++) await h.turn(toolRequest([`call${i}`]), { tools: 1 });
  const decision = await completionTurn(h);
  assert.equal(waveDraft(decision), undefined);
  assert.equal(decision?.continue, undefined);
  assert.equal(snapshot(decision).goal?.turnsInWave, 15);
  assert.equal(h.goal.verifiedCompleteGen, h.state.goalGeneration);
  await h.turn(assistant("The existing report contains the requested evidence."));
  assert.equal(h.goal.status, "active");
  assert.deepEqual([h.goal.currentWave, h.goal.turnsInWave, h.goal.totalTurns], [1, 16, 16]);
  assert.equal(snapshot(await h.settle()).goal?.status, "complete");
});

test("settlement rechecks evidence removed during the reporting turn", async t => {
  const h = new Host(t);
  await h.command("--wave-turns 1 --deliverable report task");
  writeFileSync(h.file("report"), "evidence");
  assert.equal(waveDraft(await completionTurn(h)), undefined);
  rmSync(h.file("report"));
  await h.turn();
  assert.equal(waveDraft(await h.settle())?.type, "compaction");
  assert.equal(h.goal.lastVerifyStatus, "fail");
  assert.equal(h.goal.status, "active");
});

test("failed, cancelled, stale, mixed and over-limit update_goal turns still rotate", async t => {
  for (const kind of ["failed", "cancelled", "stale", "mixed", "over-limit"]) {
    const h = new Host(t);
    await h.command(`--wave-turns 1 ${kind === "failed" ? "--deliverable missing" : ""} task`);
    if (kind === "cancelled") assert.equal((await h.update()).isError, false);
    if (kind === "over-limit") assert.equal(waveDraft(await completionTurn(h)), undefined);
    const decision = await completionTurn(h, kind);
    assert.equal(waveDraft(decision)?.type, "compaction", kind);
    assert.equal(h.goal.currentWave, 2, kind);
    if (kind === "failed") assert.equal(h.goal.lastVerifyStatus, "fail");
  }
});

test("context, forced rotation and max waves take precedence over reporting at the turn cap", async t => {
  for (const kind of ["context", "forced", "max waves"]) {
    const h = new Host(t);
    await h.command(`--wave-turns 1 --wave-context 75% ${kind === "max waves" ? "--waves 1" : ""} task`);
    if (kind === "context") h.useTokens(75000);
    if (kind === "forced") h.state.forceWaveNextTurn = true;
    const decision = await completionTurn(h);
    if (kind === "max waves") {
      assert.equal(h.goal.budgetExceededReason, "max_waves");
      assert.equal(h.aborted, 1);
    } else assert.equal(waveDraft(decision)?.type, "compaction", kind);
  }
});

async function checkAutoBoundary(h: Host, contextWindow: number, threshold: number) {
  await h.command("task");
  for (const tokens of [null, threshold - 1, threshold]) {
    h.useTokens(tokens, contextWindow);
    const decision = await h.turn(toolRequest(["one"]), { tools: 1 });
    const draft = waveDraft(decision);
    if (tokens === threshold) {
      assert.equal(draft?.type, "compaction");
      assert.equal(draft.firstKeptEntryId, null);
      assert.equal(decision?.continue, true);
      assert.equal(h.goal.currentWave, 2);
    } else {
      assert.equal(draft, undefined);
      assert.equal(h.goal.currentWave, 1);
    }
  }
}

test("auto context rotates exactly at 510000 tokens with a 1M window and 400000 reserved", async t => {
  const h = new Host(t);
  h.settings = { compaction: { reserveTokens: 400000 } };
  await checkAutoBoundary(h, 1000000, 510000);
});

test("auto boundaries match Pi defaults, alternative reserves, disabled compaction and oversized reserves", async t => {
  for (const [contextWindow, threshold, compaction] of [
    [272000, 217273, undefined], [400000, 326073, {}], [1000000, 680000, { reserveTokens: 200000 }],
    [1000000, 822147, { reserveTokens: 32768 }], [1000000, 750000, { enabled: false }],
    [200000, 150000, { reserveTokens: 400000 }],
  ] as const) {
    const h = new Host(t);
    h.settings = { compaction };
    await checkAutoBoundary(h, contextWindow, threshold);
  }
});

test("auto uses only the selected virtual model override, never a physical fallback", async t => {
  for (const virtualOverride of [false, true]) {
    const h = new Host(t);
    h.ctx.model = { ...model, api: "pi-virtual", id: `${model.id}-persistent` };
    const modelOverrides: Record<string, unknown> = { [`openai/${model.id}`]: { reserveTokens: 32768 } };
    if (virtualOverride) modelOverrides[`openai/${h.ctx.model.id}`] = { reserveTokens: 32768 };
    h.settings = { compaction: { reserveTokens: 400000, modelOverrides } };
    await checkAutoBoundary(h, 1000000, virtualOverride ? 822147 : 510000);
  }
});

test("live settings take effect on the next check, including the settlement boundary", async t => {
  const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const manager = SettingsManager.inMemory({ compaction: { reserveTokens: 200000 } });
  const h = new Host(t);
  h.loop.pi.getSettings = () => manager.getSettings();
  await h.command("--wave-context auto task");
  h.useTokens(510000, 1000000);
  assert.equal(waveDraft(await h.turn(toolRequest(), { tools: 2 })), undefined);
  manager.applyOverrides({ compaction: { reserveTokens: 400000 } });
  assert.equal(manager.getCompactionSettings(h.ctx.model).reserveTokens, 400000);
  await h.turn();
  assert.ok(waveDraft(await h.settle()));
});

test("numeric context honors the reported percent, computes missing percent and skips unknown usage", async t => {
  const h = new Host(t);
  await h.command("--wave-context 75% task");
  for (const usage of [undefined, { tokens: null, contextWindow: 100000, percent: 90 },
    { tokens: 90000, contextWindow: 100000, percent: null }, { tokens: 80000, contextWindow: 0, percent: 100 },
    { tokens: 80000, contextWindow: 100000, percent: 74.99 }]) {
    h.usage = usage;
    assert.equal(waveDraft(await h.turn(toolRequest(), { tools: 2 })), undefined);
  }
  h.usage = { tokens: 70000, contextWindow: 100000, percent: 75 };
  assert.ok(waveDraft(await h.turn(toolRequest(), { tools: 2 })));
  h.useTokens(75000);
  Reflect.deleteProperty(h.usage!, "percent");
  assert.ok(waveDraft(await h.turn(toolRequest(), { tools: 2 })));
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
  h.useTokens(90000);
  await h.turn(toolRequest(), { tools: 2 });
  assert.equal(h.goal.currentWave, 1);
  await h.command("wave");
  assert.equal(h.sent.at(-1)!.triggerTurn, true);
  await h.turn();
  const manual = await h.settle([upstream]);
  assert.equal(manual?.entries?.[1].type, "compaction");
  assert.equal(h.goal.currentWave, 2);
  await h.command("--replace --waves 1 other");
  h.useTokens(90000);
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

const evidence = "verification ".repeat(200) + "unique-final-marker";
const pointer = { tool: "bash", path: "logs/previous.log", savedBytes: 7000 };
const checkpoint = { role: "compactionSummary", summary: "same", timestamp: 42, tokensBefore: 1000 };

async function assertUnrelatedTurn(h: Host) {
  h.fire("turn_start");
  assert.equal(h.fire("tool_call"), undefined);
  const messages = [checkpoint, assistant("unrelated")];
  const context = h.fire<ContextEvent | undefined>("context", { messages });
  assert.doesNotMatch(JSON.stringify(context?.messages ?? messages), /private-B|goal_contract/);
  assert.equal(h.request(), undefined);
  assert.equal(h.loop.wire.controls.activeWindow, false);
  assert.deepEqual(h.active, ["read", "create_goal"]);
  const content = [{ type: "text", text: "x".repeat(9000) }];
  assert.equal(h.fire("tool_result", { toolName: "bash", content }), undefined);
  assert.equal(await h.end(toolRequest(), { tools: 2 }), undefined);
  assert.equal(h.goal.tokensUsed, 0);
  assert.equal(h.goal.totalTurns, 0);
  assert.equal(h.goal.maskedToolOutputs, 0);
}

test("multi-turn U ignores deferred persistent B across native compaction and delayed settlement", async t => {
  const h = new Host(t);
  const releaseIdle = holdIdle(h);
  h.begin();
  await h.turn(toolRequest(), { tools: 2 });
  const tools = t.mock.method(h.loop.pi, "setActiveTools");
  await h.command("--persistent --verify 'touch checked; false' private-B");
  assert.equal(h.state.persistent.origin, "goal");
  await assertUnrelatedTurn(h);
  const branchEntries = new Proxy([], { get: () => assert.fail("must not scan unrelated activity") });
  assert.equal(h.fire("session_before_compact", { ...beforeCompact, branchEntries }), undefined);
  h.fire("session_compact", { fromExtension: false, reason: "threshold" });
  await assertUnrelatedTurn(h);
  assert.equal(await h.settle(), undefined);
  assert.equal(h.goal.lastVerifyStatus, null);
  assert.equal(existsSync(h.file("checked")), false);
  assert.equal(tools.mock.callCount(), 0);
  const pause = barrier();
  const runner = await orderedRunner(h, { agent_settled: pause.handler });
  h.idle = true;
  const settling = runner.emit({ type: "agent_settled", aborted: true });
  await pause.entered;
  await nextTick();
  assert.equal(h.triggers.length, 0);
  assert.equal(h.goal.status, "active");
  assert.equal(h.aborted, 0);
  pause.release();
  await settling;
  await releaseIdle();
  assert.equal(h.triggers.length, 1);
  assert.match(h.startMessage.content, /private-B/);
  assert.deepEqual(h.active, ["read", "create_goal", "get_goal", "update_goal"]);
  h.idle = false;
  h.begin(h.startMessage);
  h.fire("turn_start");
  assert.match(JSON.stringify(h.request()), /persistent_mode/);
  await h.end(assistant());
  assert.equal((await h.settle())?.continue, true);
  assert.equal(h.goal.totalTurns, 1);
  assert.equal(h.goal.lastVerifyStatus, "fail");
  assert.equal(existsSync(h.file("checked")), true);
  await h.command("pause");
  assert.equal(h.aborted, 1);
  h.fire("agent_settled", { aborted: true });
  assert.equal(h.goal.status, "paused");
});

test("pausing deferred B cancels dispatch but keeps linked reasoning off U until settlement", async t => {
  const h = new Host(t);
  const release = holdIdle(h);
  h.begin();
  await h.command("--persistent private-B");
  await h.command("pause");
  assert.equal(h.goal.status, "paused");
  assert.equal(h.state.persistent.origin, "goal");
  assert.equal(h.sent.length, 0);
  assert.equal(h.aborted, 0);
  await assertUnrelatedTurn(h);
  h.fire("agent_settled", { aborted: false });
  await release();
  assert.equal(h.triggers.length, 0);
  h.begin();
  assert.match(JSON.stringify(h.request()), /persistent_mode/);
});

test("deferred replacement preserves manual or CLI wire ownership and never stops the unrelated run", async t => {
  for (const origin of ["manual", "cli"] as const) {
    const h = new Host(t);
    h.state.setPersistent(origin);
    await h.command("stored");
    await h.command("pause");
    const release = holdIdle(h);
    h.begin();
    await h.command("--replace --persistent new");
    assert.equal(h.state.persistent.origin, origin);
    assert.match(JSON.stringify(h.request()), /persistent_mode/);
    assert.equal(await h.turn(assistant("", "rate_limit")), undefined);
    assert.equal(await h.settle(), undefined);
    assert.equal(h.goal.status, "active");
    await h.command("pause");
    await h.command("clear");
    assert.equal(h.aborted, 0);
    assert.equal(h.state.persistent.origin, origin);
    h.fire("agent_settled", { aborted: false });
    await release();
    assert.equal(h.triggers.length, 1);
    assert.equal(h.fire("tool_call"), undefined);
  }
});

test("after unrelated settlement both a fresh idle goal and a subsequent user run can take ownership", async t => {
  const h = new Host(t);
  h.idle = false;
  h.begin();
  await h.turn();
  h.idle = true;
  h.fire("agent_settled", { aborted: false });
  await h.command("work");
  assert.ok(h.active.includes("get_goal"));
  h.idle = false;
  h.begin(h.startMessage);
  assert.equal(snapshot(await h.turn()).goal?.totalTurns, 1);
  h.fire("agent_settled", { aborted: false });
  h.begin();
  await h.command("clear");
  assert.equal(h.aborted, 1);
});

test("manual compaction success and failure release deferred create/resume exactly once after waitForIdle", async t => {
  for (const event of ["session_compact", "session_compact_failed"]) {
    for (const resume of [true, false]) {
      const h = new Host(t);
      if (resume) {
        await h.command("work");
        await h.command("pause");
      }
      const release = holdIdle(h);
      h.fire("session_before_compact", { ...beforeCompact, reason: "manual" });
      const before = h.triggers.length;
      const tools = t.mock.method(h.loop.pi, "setActiveTools");
      await h.command(resume ? "resume" : "work");
      assert.equal(tools.mock.callCount(), 0);
      assert.deepEqual(h.active, ["read", "create_goal"]);
      assert.equal(h.fire(event, { fromExtension: false, reason: "manual" }), undefined);
      assert.equal(h.fire("context", { messages: [checkpoint] }), undefined);
      await nextTick();
      assert.equal(h.triggers.length, before);
      await release();
      await nextTick();
      assert.equal(h.triggers.length, before + 1);
      assert.equal(h.startMessage.details.kind, resume ? "resumed" : "active");
      assert.ok(h.active.includes("update_goal"));
      assert.equal(h.aborted, 0);
    }
  }
});

async function invalidateDeferred(h: Host, change: string) {
  switch (change) {
    case "pause": case "clear": return h.command(change);
    case "replace": return h.command("--replace new");
    case "session": h.ctx.sessionManager.getSessionId = () => "other"; break;
    case "id": h.goal.id = "other"; break;
    case "generation": h.state.data.goalGeneration++; break;
    case "status": h.goal.status = "paused"; break;
    case "wall": h.goal.wallStartedAt -= 2000; break;
    case "tokens": h.goal.tokensUsed = 10; break;
    default: h.fire(change);
  }
}

test("idle dispatch rechecks the exact deferred object, session, goal, generation, status and hard limit", async t => {
  for (const change of ["pause", "clear", "replace", "session", "id", "generation", "status", "wall", "tokens",
    "session_before_switch", "session_before_fork", "session_shutdown"]) {
    const h = new Host(t);
    const release = holdIdle(h);
    h.begin();
    await h.command("--tokens 10 --wall 1s work");
    await invalidateDeferred(h, change);
    await release();
    assert.equal(h.triggers.length, change === "replace" ? 1 : 0, change);
    if (change === "replace") assert.match(h.startMessage.content, /new/);
    if (change === "wall" || change === "tokens") {
      assert.equal(h.goal.status, "budget_limited");
      assert.equal(h.goal.budgetExceededReason, change);
    }
    assert.equal(h.aborted, 0);
  }
});

test("minimal contexts without waitForIdle dispatch once after the busy turn, never inline", async t => {
  const h = new Host(t);
  Reflect.deleteProperty(h.ctx, "waitForIdle");
  h.idle = false;
  h.begin();
  await h.command("task");
  await nextTick();
  assert.equal(h.triggers.length, 0);
  h.fire("agent_settled", { aborted: false });
  h.idle = true;
  await nextTick();
  assert.equal(h.triggers.length, 1);
});

function setEvidence(h: Host) {
  h.goal.lastVerifyStatus = "fail";
  h.goal.lastVerifySummary = evidence;
  h.goal.lastErrorTail = "original error";
  h.goal.recentMaskedLogs = [{ ...pointer }];
}

function contractData(text: string) {
  const line = text.split("\n").find(s => s.startsWith('{"objective":'));
  assert.ok(line);
  return JSON.parse(line);
}

function compactContract(h: Host) {
  const { messages } = h.fire<{ messages: AgentMessage[] }>("context", { messages: [checkpoint] });
  const contract = messages[1];
  assert.equal(contract.role, "custom");
  assert.equal(typeof contract.content, "string");
  return String(contract.content);
}

function invocation(id: string) {
  return { type: "message", id, message: toolRequest([id]) };
}

test("native compaction freezes full evidence and prepared activity once, even on the overflow retry", async t => {
  t.mock.method(Date, "now", () => 1800000000000);
  const h = new Host(t);
  await h.command("--verify false --deliverable report --wall 1h --tokens 50k inspect <files>");
  setEvidence(h);
  const scan = t.mock.method(h.ctx.sessionManager, "getBranch");
  const branchEntries = [invocation("prepared")];
  assert.equal(h.fire("session_before_compact", { branchEntries, signal: new AbortController().signal }), undefined);
  branchEntries.length = 0;
  h.fire("session_compact", { fromExtension: false, reason: "overflow", willRetry: true });
  const frozen = compactContract(h);
  assert.equal(scan.mock.callCount(), 0);
  assert.doesNotMatch(frozen, /<files>/);
  assert.deepEqual(contractData(frozen), {
    objective: "inspect <files>", checks: ["false"], deliverables: ["report"], tokensUsed: 0, tokenLimit: 50000,
    activeSeconds: 0, wallLimitSeconds: 3600, wave: 1, maxWaves: 10, lastVerifySummary: evidence,
    lastVerifyStatus: "fail", lastErrorTail: "original error", maskedLogs: [pointer],
    recentTools: [{ tool: "probe", callId: "prepared", status: "unresolved" }],
  });
  h.goal.lastVerifySummary = "new verification";
  h.goal.recentMaskedLogs![0].path = "logs/new.log";
  h.goal.wallStartedAt -= 10000;
  await h.turn();
  assert.equal(compactContract(h), frozen);
  h.fire("session_compact", { fromExtension: false });
  assert.equal(scan.mock.callCount(), 1);
  assert.equal(contractData(compactContract(h)).recentTools, undefined);
});

test("idle, paused and extension compactions never scan the branch or inject a contract", async t => {
  const h = new Host(t);
  const scan = t.mock.method(h.ctx.sessionManager, "getBranch");
  const before = { signal: new AbortController().signal, branchEntries: new Proxy([], {
    get: () => assert.fail("must not prepare idle activity"),
  }) };
  for (const action of ["idle", "active", "paused"]) {
    if (action === "active") await h.command("--persistent task");
    if (action === "paused") await h.command("pause");
    if (action !== "active") h.fire("session_before_compact", before);
    h.request();
    h.fire("session_compact", { fromExtension: action === "active" });
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(h.loop.wire.controls.activeWindow, false);
    assert.equal(h.fire("context", { messages: [checkpoint] }), undefined);
  }
});

test("failed, aborted, stale, switched and consumed preparations fall back between the two latest compactions", async t => {
  for (const reason of ["session_compact_failed", "session_before_switch", "session_start", "session_tree",
    "session_shutdown", "aborted", "different-session", "replaced", "extension"]) {
    const h = new Host(t);
    await h.command("work");
    const signal = reason === "aborted" ? AbortSignal.abort() : new AbortController().signal;
    h.fire("session_before_compact", { signal, branchEntries: [invocation("stale")] });
    if (reason === "different-session") h.ctx.sessionManager.getSessionId = () => "new-session";
    if (reason === "replaced") await h.command("--replace other");
    if (reason === "extension") h.fire("session_compact", { fromExtension: true });
    if (reason.startsWith("session_")) h.fire(reason, { reason: "resume" });
    h.branch.push(invocation("old"), compaction, invocation("fresh"), compaction, upstream, invocation("post"));
    h.fire("session_compact", { fromExtension: false });
    assert.deepEqual(contractData(compactContract(h)).recentTools,
      [{ tool: "probe", callId: "fresh", status: "unresolved" }], reason);
  }
});

test("wave handoffs include full verification, log pointers and effective edits at both boundaries", async t => {
  for (const toolBoundary of [true, false]) {
    const h = new Host(t);
    await h.command("--wave-turns 1 work");
    setEvidence(h);
    h.branch.push(invocation("omitted"), invocation("replaced"), invocation("surviving"),
      { type: "context_edit", targetId: "replaced", replacement: null });
    const entries: SessionBoundaryDraft[] = [
      { type: "context_edit", targetId: "omitted", replacement: null },
      { type: "context_edit", targetId: "replaced", replacement: { content: toolRequest(["effective"]).content } },
    ];
    const decision = toolBoundary ? await h.turn(toolRequest(), { tools: 2, entries }) : await settleWave(h, entries);
    assert.deepEqual(decision?.entries?.slice(0, 2), entries);
    const draft = waveDraft(decision);
    assert.ok(draft);
    assert.ok(draft.summary.includes(evidence));
    assert.match(draft.summary, /original error/);
    const data = contractData(draft.summary);
    assert.deepEqual(data.maskedLogs, [pointer]);
    assert.deepEqual(data.recentTools, ["effective", "surviving"].map(callId => ({ tool: "probe", callId, status: "unresolved" })));
    assert.deepEqual(restoreFromBranch({ getBranch: () => [draft] })?.goal?.recentMaskedLogs, [pointer]);
    assert.deepEqual(h.goal.recentMaskedLogs, [pointer]);
  }
});

async function settleWave(h: Host, entries: SessionBoundaryDraft[]) {
  await h.turn();
  return h.settle(entries);
}

const GUARD = "darkfactory-compaction-guard";
const CONTRACT = "pi-persistent-contract";

// The companion's context hook counts projected contributions up to its own
// checkpoint (not the goal's insertion point). No host extension is loaded.
function guardContext({ messages }: ContextEvent, ctx: ExtensionContext) {
  if (!messages.some(m => m.role === "compactionSummary")) return;
  const { entries } = ctx.sessionManager.buildSessionProjection();
  const compaction = entries[0]?.sourceEntry;
  if (compaction?.type !== "compaction") return;
  let position = 0;
  for (const { sourceEntry, messages: contribution } of entries) {
    if (sourceEntry.type === "custom" && sourceEntry.customType === GUARD &&
        (sourceEntry.data as { compactionId: string }).compactionId === compaction.id) {
      const result = messages.filter(m => m.role !== "custom" || m.customType !== GUARD);
      while (result[position]?.role === "toolResult") position++;
      result.splice(position, 0, {
        role: "custom", customType: GUARD, display: false, timestamp: Date.parse(sourceEntry.timestamp),
        content: "[COMPACTION BOUNDARY] The retained messages above predate compaction. Re-read active files.",
        details: sourceEntry.data,
      });
      return { messages: result };
    }
    position += contribution.filter(m => m.role !== "system").length;
  }
  return undefined;
}

test("minimal projections still skip tool results and a preceding guard without duplicating the contract", async t => {
  const h = new Host(t);
  await h.command("work");
  h.fire("session_compact", { fromExtension: false });
  const messages = [checkpoint, { role: "toolResult" }, { role: "custom", customType: GUARD }, assistant()];
  const projected = h.fire<ContextEvent>("context", { messages });
  assert.deepEqual(projected.messages.map(m => m.role === "custom" ? m.customType : m.role),
    ["compactionSummary", "toolResult", GUARD, CONTRACT, "assistant"]);
  assert.equal(h.fire("context", projected), undefined);
});

const codex: Model<"openai-codex-responses"> = {
  ...model, api: "openai-codex-responses", provider: "openai-codex",
  compat: { supportsMidConvoEffort: true, supportsMidConvoSystemMessages: true },
};
type WireBody = NonNullable<ReturnType<GoalLoop["wire"]["prepare"]>>;
interface Cached { lastRequestBody: WireBody; lastResponseItems: unknown[] }

async function codexWire() {
  const ai = import.meta.resolve("@earendil-works/pi-ai");
  const shared = await import(new URL("./api/openai-responses-shared.js", ai).href);
  const code = readFileSync(new URL("./api/openai-codex-responses.js", ai), "utf8");
  // Use Pi's private request builder and comparator verbatim, without opening a transport.
  function section(first: string, next: string) {
    const start = code.indexOf(`function ${first}(`);
    const end = code.indexOf(`function ${next}(`, start);
    assert.ok(start > 0 && end > start, `Pi helper ${first} is required`);
    return code.slice(start, end);
  }
  const providers = new Set(["openai", "openai-codex", "opencode"]);
  const helpers = runInNewContext(section("resolveReasoningEffort", "getServiceTierCostMultiplier") +
    section("requestBodyWithoutInput", "buildCachedWebSocketRequestBody") +
    "\n({ buildRequestBody, requestBodyWithoutInput, getCachedWebSocketInputDelta })", {
      CODEX_TOOL_CALL_PROVIDERS: providers, prepareResponsesPrompt: shared.prepareResponsesPrompt,
    }, { timeout: 1500 }) as {
      buildRequestBody(...args: unknown[]): WireBody;
      requestBodyWithoutInput(body: WireBody): unknown;
      getCachedWebSocketInputDelta(body: WireBody, previous: Cached): unknown[] | undefined;
    };
  return {
    payload(messages: AgentMessage[]) {
      return helpers.buildRequestBody(codex, { messages }, { reasoningEffort: "low" }, "session", new Map(), "low");
    },
    response(message: AssistantMessage): unknown[] {
      return shared.convertResponsesMessages(codex, { messages: [message] }, providers);
    },
    assertDelta(body: WireBody, previous: Cached) {
      const { lastRequestBody, lastResponseItems } = previous;
      const baseline = [...lastRequestBody.input, ...lastResponseItems];
      const nonInput = (b: WireBody) => JSON.stringify(helpers.requestBodyWithoutInput(b));
      const nonInputEq = nonInput(body) === nonInput(lastRequestBody);
      const prefixEq = JSON.stringify(body.input.slice(0, baseline.length)) === JSON.stringify(baseline);
      assert.deepEqual({ nonInputEq, prefixEq }, { nonInputEq: true, prefixEq: true });
      assert.ok(body.input.length > baseline.length);
      assert.deepEqual(helpers.getCachedWebSocketInputDelta(body, previous), body.input.slice(baseline.length));
    },
  };
}

async function retainedCancellation(h: Host, manager: import("@earendil-works/pi-coding-agent").SessionManager) {
  await h.command("cancelled-before-transport");
  h.idle = false;
  const message = h.startMessage;
  h.begin(message);
  assert.equal(h.fire("message_end", { message }), undefined);
  const target = manager.appendCustomMessageEntry(EVENT_TYPE, message.content, true, message.details);
  await h.command("clear");
  h.idle = true;
  h.fire("agent_settled", { aborted: true });
  manager.appendCustomMessageEntry(EVENT_TYPE, "", false, {});
  return { target, message };
}

test("late cancellation is restored only from the selected branch, never from a different session", async t => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const h = new Host(t);
  const manager = SessionManager.inMemory(h.cwd);
  h.ctx.sessionManager = manager;
  h.loop.pi.appendEntry = (type, data) => { manager.appendCustomEntry(type, data); };
  const { target, message } = await retainedCancellation(h, manager);
  const cancelledLeaf = manager.getLeafId()!;
  const context = () => h.fire("context", { messages: [message] });
  h.fire("session_start", { reason: "reload" });
  assert.deepEqual(context(), { messages: [] });
  manager.branch(target);
  h.fire("session_tree");
  assert.equal(context(), undefined);
  manager.branch(cancelledLeaf);
  h.fire("session_tree");
  assert.deepEqual(context(), { messages: [] });
  const independent = SessionManager.inMemory(h.cwd);
  independent.appendCustomMessageEntry(EVENT_TYPE, message.content, true, message.details);
  h.ctx.sessionManager = independent;
  h.fire("session_start", { reason: "resume" });
  assert.equal(context(), undefined);
});

async function compactWithGuard(h: Host, guardFirst: boolean | null, hidden = false) {
  const { SessionManager, ExtensionRunner, createExtensionRuntime } = await import("@earendil-works/pi-coding-agent");
  const manager = SessionManager.inMemory(h.cwd);
  h.ctx.sessionManager = manager;
  h.ctx.model = codex;
  h.loop.pi.appendEntry = (kind, data) => { manager.appendCustomEntry(kind, data); };
  manager.appendMessage({ role: "system", content: "System instructions", timestamp: 1 });
  const oldId = manager.appendCompaction("same", null, 100);
  const kept = manager.appendMessage({ role: "user", content: "retained", timestamp: 2 });
  if (hidden) await retainedCancellation(h, manager);
  await h.command("--persistent inspect files");
  setEvidence(h);
  manager.appendCustomEntry(GUARD, { compactionId: oldId, skills: [], documents: [] });
  const omitted = manager.appendMessage(assistant("omitted"));
  manager.appendContextEdit(omitted, null);
  const callId = "call_read|fc_read";
  manager.appendMessage({ ...toolRequest([callId]), api: codex.api, provider: codex.provider, providerThinkingLevel: "low" });
  manager.appendMessage({ role: "toolResult", toolName: "probe", toolCallId: callId, isError: false,
    timestamp: 3, content: [{ type: "text", text: "retained tool result" }] });
  manager.appendMessage({ ...assistant("retained answer"), api: codex.api, provider: codex.provider });
  h.fire("session_before_compact", { branchEntries: manager.getBranch(), signal: new AbortController().signal });
  const id = manager.appendCompaction("same", kept, 100000);
  const compactionEntry = manager.getEntry(id);
  assert.equal(compactionEntry?.type, "compaction");
  const appendGuard = () => {
    const compactionId = manager.buildSessionProjection().entries[0].sourceEntry.id;
    manager.appendCustomEntry(GUARD, { compactionId, skills: [], documents: [] });
  };
  const guard = { path: "compaction-guard", handlers: new Map<string, unknown[]>([
    ["context", [guardContext]], ["session_compact", [appendGuard]],
  ]) };
  const persistent = { path: "pi-persistent", handlers: new Map([...h.handlers].map(([name, fn]) => [name, [fn]])) };
  const ordered = guardFirst === null ? [persistent] : guardFirst ? [guard, persistent] : [persistent, guard];
  const runner = new ExtensionRunner(ordered as ConstructorParameters<typeof ExtensionRunner>[0],
    createExtensionRuntime(), h.cwd, manager, h.ctx.modelRegistry);
  runner.onError(error => assert.fail(error.error));
  await runner.emit({ type: "session_compact", compactionEntry, fromExtension: false, reason: "overflow", willRetry: true });
  return { manager, runner };
}

test("filtered retained entries do not move the post-compaction contract without a guard", async t => {
  const h = new Host(t);
  const { manager, runner } = await compactWithGuard(h, null, true);
  const project = () => runner.emitContext(manager.buildSessionProjection().messages);
  const first = await project();
  assert.equal(first.length, 7);
  assert.equal(first.at(-1)?.role, "custom");
  manager.appendMessage(assistant("post-compaction answer"));
  assert.deepEqual((await project()).slice(0, first.length), first);
});

async function checkGuardOrders(t: TestContext, hidden: boolean) {
  const { convertToLlm } = await import("@earendil-works/pi-coding-agent");
  const wire = await codexWire();
  t.mock.method(Date, "now", () => 1800000000000);
  const byOrder: string[][] = [];
  for (const guardFirst of [true, false]) {
    const h = new Host(t);
    const { manager, runner } = await compactWithGuard(h, guardFirst, hidden);
    const serialized: string[] = [];
    let previous: Cached | undefined;
    for (let i = 1; i <= 3; i++) {
      // The immediate overflow retry has no new user message to anchor a contract to.
      if (i > 1) manager.appendMessage({ role: "user", content: `post ${i}`, timestamp: 100 + i });
      const projected = manager.buildSessionProjection().messages;
      const messages = await runner.emitContext(projected);
      const roles = messages.map(m => m.role === "custom" ? m.customType : m.role);
      assert.deepEqual(roles.slice(0, 8), ["system", "compactionSummary", "user", "assistant", "toolResult", "assistant",
        GUARD, CONTRACT]);
      assert.deepEqual(roles.slice(8), Array(i - 1).fill(["assistant", "user"]).flat());
      assert.equal(roles.filter(r => r === CONTRACT).length, 1);
      assert.equal(roles.filter(r => r === GUARD).length, 1);
      assert.deepEqual(await runner.emitContext(messages), messages);
      const payload = wire.payload(convertToLlm(messages));
      const body = h.fire<WireBody>("before_provider_request", { payload });
      assert.ok(body);
      const json = JSON.stringify(body);
      assert.match(json, /retained answer.*COMPACTION BOUNDARY.*goal_contract.*unique-final-marker/);
      assert.match(json, /persistent_mode/);
      serialized.push(json);
      if (previous) wire.assertDelta(body, previous);
      const reply: AssistantMessage = { ...assistant(), api: codex.api, provider: codex.provider, providerThinkingLevel: "low",
        content: [{ type: "text", text: "progress", textSignature: `msg_${i}` }] };
      manager.appendMessage(reply);
      previous = { lastRequestBody: body, lastResponseItems: wire.response(reply) };
      assert.equal(previous.lastResponseItems.length, 1);
      h.goal.wallStartedAt -= 5000;
      h.goal.lastVerifySummary = `different evidence ${i}`;
    }
    byOrder.push(serialized);
  }
  assert.deepEqual(byOrder[0], byOrder[1]);
}

test("both guard orders give one post-retained contract and exact Pi WS prefixes on overflow retry and turns 2–3",
  t => checkGuardOrders(t, false));
test("both guard orders preserve exact Pi WS prefixes through turn 3 with retained cancelled and empty events",
  t => checkGuardOrders(t, true));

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

async function lateBoundary(h: Host, type: "turn_end" | "agent_before_settle", veto: boolean, fork = false) {
  const delayed = barrier();
  const switching = fork ? { type: "session_before_fork", entryId: "1", position: "before" } as const
    : { type: "session_before_switch", reason: "new" } as const;
  const runner = await orderedRunner(h, {
    [type]: delayed.handler, [switching.type]: () => veto ? { cancel: true } : undefined,
  });
  await h.command("work");
  h.idle = false;
  h.begin(h.startMessage);
  h.fire("turn_start");
  h.request();
  const message = assistant();
  if (type === "agent_before_settle") await h.end(message);
  const pending = runner.emitBoundary({
    type, outcome: "completed", message, messageEntryId: "1", turnIndex: 0, toolResults: [], toolResultEntryIds: [],
  }, () => ({ contextMessages: [message], contextEntries: [], llmMessages: [message], pendingMessages: [], canContinue: true }));
  await delayed.entered;
  if (!veto) await h.command("clear");
  const decision = await runner.emit(switching);
  assert.equal(!!decision?.cancel, veto);
  if (veto) {
    assert.equal(h.loop.ownsCurrentOrPendingRun(h.goal.id), true);
    await h.command("pause");
  }
  assert.equal(h.aborted, 1);
  assert.deepEqual(h.fire("tool_call"), stoppedTool);
  delayed.release();
  const stale = await pending;
  assert.equal(snapshot(stale).goal?.status, "active");
  h.branch.push(...stale.entries);
  const oldBranch = { getBranch: () => h.branch };
  assert.equal(restoreFromBranch(oldBranch)?.goal?.status, "active");
  const writes = h.branch.length;
  h.idle = true;
  await runner.emit({ type: "agent_settled", aborted: true });
  assert.equal(h.branch.length, writes + 1);
  assert.deepEqual(restoreFromBranch(oldBranch), h.state.snapshot());
  if (veto) {
    assert.equal(h.goal.status, "paused");
    h.fire("turn_start");
    assert.equal(h.branch.length, writes + 1);
  } else {
    await runner.emit({ type: "session_shutdown", reason: "new" });
    assert.equal(restoreFromBranch(oldBranch)?.goal, null);
  }
}

for (const type of ["turn_end", "agent_before_settle"] as const) {
  test(`${type} delayed second handler: accepted and vetoed session switches reconcile one terminal snapshot`, async t => {
    for (const veto of [false, true]) await lateBoundary(new Host(t), type, veto);
    await lateBoundary(new Host(t), type, true, true);
  });
}

test("turn_start and before-settle entry consume a late draft only once", async t => {
  for (const next of ["turn_start", "agent_before_settle"]) {
    const h = new Host(t);
    await h.command("work");
    const stale = await h.turn();
    await h.command("pause");
    h.branch.push(...stale!.entries!);
    const writes = h.branch.length;
    await h.fire(next, h.boundary());
    assert.equal(h.branch.length, writes + 1);
    assert.equal(restoreFromBranch({ getBranch: () => h.branch })?.goal?.status, "paused");
    h.fire("agent_settled", { aborted: true });
    assert.equal(h.branch.length, writes + 1);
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
  for (const action of ["input", "pause", "clear", "resume", "agent_start", "session_before_switch", "session_before_fork", "session_shutdown"]) {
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

test("quota wake during delayed agent_settled validates deferred triggers before transport in either pause order", async t => {
  for (const action of ["active", "pause-first", "pause", "clear", "--replace newer"]) {
    const h = new Host(t);
    await h.command("retry-marker");
    h.begin(h.startMessage);
    await h.turn(assistant("", "rate_limit"), { status: 429 });
    await h.settle();
    const pause = barrier();
    const runner = await orderedRunner(h, { agent_settled: pause.handler });
    h.goal.nextRetryAt = Date.now() + 10;
    const pending = runner.emit({ type: "agent_settled", aborted: false });
    await pause.entered;
    if (action === "pause-first") {
      await h.command("pause");
      await delay(30);
    } else await until(() => h.triggers.length >= 2, "queued quota trigger");
    const queued = h.triggers[1];
    assert.equal(!!queued, action !== "pause-first");
    if (action !== "active" && action !== "pause-first") await h.command(action);
    assert.equal(h.aborted, 0, "Pi reports idle during settled handlers");
    pause.release();
    await pending;
    let transports = 0;
    if (queued) {
      h.idle = false;
      h.begin(queued);
      if (!h.aborted) { h.request(); transports++; }
      else {
        h.fire("turn_start");
        if (action === "--replace newer") assert.equal(h.loop.ownsCurrentOrPendingRun(h.goal.id), false);
        const message = { ...queued, role: "custom", display: true, timestamp: 1 };
        assert.deepEqual(h.fire("context", { messages: [message] }), { messages: [] });
        h.fire("agent_settled", { aborted: true });
      }
    }
    assert.equal(transports, action === "active" ? 1 : 0);
    if (action === "--replace newer") {
      assert.equal(h.goal.status, "active");
      h.begin(h.startMessage);
      assert.equal(h.aborted, 1);
      assert.equal(h.loop.ownsCurrentOrPendingRun(h.goal.id), true);
    }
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
    await until(() => h.goal.status === "active", "quota backoff");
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
    await until(() => !h.state.backoffTimer, "quota timer completion");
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

function slowGit(t: TestContext) {
  const bin = mkdtempSync(path.join(os.tmpdir(), "slow-git-"));
  const original = process.env.PATH;
  writeFileSync(path.join(bin, "git"), "#!/bin/sh\necho $$ > git-pid\nexec sleep 30\n", { mode: 0o700 });
  process.env.PATH = bin + path.delimiter + original;
  t.after(() => {
    process.env.PATH = original;
    rmSync(bin, { recursive: true, force: true });
  });
}

async function assertProbeGone(h: Host) {
  const pid = Number(readFileSync(h.file("git-pid"), "utf8"));
  assert.ok(pid > 1);
  // execFile may reject for signal cancellation just before its child has exited.
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); }
    catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
      return;
    }
    await delay(10);
  }
  assert.fail("git probe outlived cancellation");
}

test("baseline capture is cancellable before any goal, snapshot, linked mode or trigger exists", async t => {
  slowGit(t);
  for (const action of ["pause", "clear", "wave", "input", "agent_start", "session_before_switch", "session_before_fork", "session_tree",
    "session_shutdown", "new goal", "--replace new goal", "generation"]) {
    const h = new Host(t);
    const generation = h.state.goalGeneration;
    const pending = h.command("--persistent --verify true unfinished");
    await waitForFile(h.file("git-pid"));
    assert.equal(h.state.goal, null);
    assert.equal(h.state.goalGeneration, generation);
    assert.equal(h.state.persistent.enabled, false);
    assert.equal(h.branch.length, 0);
    assert.equal(h.sent.length, 0);
    const signal = h.loop.pendingCreate!.controller.signal;
    if (action === "generation") {
      h.state.clear();
      h.loop.persist(h.ctx);
    } else if (h.handlers.has(action)) h.fire(action);
    else await h.command(action);
    assert.equal(signal.aborted, true, action);
    await pending;
    await assertProbeGone(h);
    assert.equal(h.loop.pendingCreate, undefined);
    assert.equal(h.aborted, 0);
    assert.equal(h.state.persistent.enabled, false);
    assert.equal(h.notices.length, 0);
    const replaced = action.endsWith("new goal");
    assert.equal(h.state.snapshot().goal?.objective, replaced ? "new goal" : undefined);
    assert.equal(h.sent.length, replaced ? 1 : 0);
    assert.equal(h.branch.length, replaced || action === "generation" ? 1 : 0);
  }
});

test("a cancelled replacement baseline leaves the prior active goal and its in-flight run untouched", async t => {
  const h = new Host(t);
  await h.command("--persistent first");
  h.idle = false;
  h.begin(h.startMessage);
  const before = h.state.snapshot();
  slowGit(t);
  const pending = h.command("--replace --deliverable report second");
  await waitForFile(h.file("git-pid"));
  h.fire("input");
  await pending;
  await assertProbeGone(h);
  assert.equal(h.aborted, 0);
  assert.deepEqual(h.state.snapshot(), before);
  assert.equal(h.sent.length, 1);
  assert.equal(h.branch.length, 1);
  assert.ok(h.loop.ownsCurrentOrPendingRun(h.goal.id));
});

test("baseline capture timeout commits an incomplete goal once and starts wall accounting at commit", async t => {
  slowGit(t);
  for (const flag of ["--wall 1s", "--verify-timeout 1s"]) {
    const h = new Host(t);
    const start = Date.now();
    await h.command(`${flag} --verify true work`);
    assert.ok(Date.now() - start < 3000);
    await assertProbeGone(h);
    assert.equal(h.goal.initialWorkspaceFp, null);
    assert.equal(h.goal.initialWorkspaceFpState, "incomplete");
    assert.equal(h.goal.status, "active");
    assert.ok(h.goal.wallStartedAt >= start + 900);
    assert.equal(h.loop.pendingCreate, undefined);
    assert.equal(h.triggers.length, 1);
    assert.equal(h.branch.length, 1);
  }
});

test("wall-limited mechanical and prose git probes preserve an existing streak even when input arrives", async t => {
  const cases = [new Host(t), new Host(t)];
  await cases[0].command("--wall 1s --verify 'touch ran' work");
  await cases[1].command("--wall 1s work");
  slowGit(t);
  for (const h of cases) {
    h.goal.noProgressStreak = 2;
    h.goal.wallStartedAt = Date.now() - 600;
    await h.turn();
    const start = Date.now();
    const pending = h.settle();
    await waitForFile(h.file("git-pid"));
    h.pending = true;
    const decision = await pending;
    assert.ok(Date.now() - start < 2500);
    await assertProbeGone(h);
    assert.equal(decision?.continue, false);
    assert.equal(snapshot(decision).goal?.budgetExceededReason, "wall");
    assert.equal(h.goal.status, "budget_limited");
    assert.equal(h.goal.noProgressStreak, 2);
    assert.equal(h.goal.verifiedCompleteGen, null);
    assert.equal(h.goal.lastVerifyStatus, null);
    assert.equal(h.goal.lastVerifySummary, null);
    assert.equal(existsSync(h.file("ran")), false);
  }
});

test("wall expiry between a complete audit and afterAudit outranks completion", async t => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const h = new Host(t);
  await h.command("--wall 1s work");
  assert.equal((await h.update()).isError, false);
  await h.turn();
  let checks = 0;
  h.ctx.hasPendingMessages = () => {
    // The second queue check is after the audit resolved, just before the final decision.
    if (++checks === 2) now += 1000;
    return false;
  };
  const decision = await h.settle();
  assert.equal(checks, 2);
  assert.equal(snapshot(decision).goal?.status, "budget_limited");
  assert.equal(h.goal.budgetExceededReason, "wall");
  assert.equal(h.goal.completedAt, null);
});

test("update_goal refuses exhausted wall and tokens before spawning, including prose goals", async t => {
  for (const verifier of ["", "--verify 'touch ran'"]) {
    for (const limit of ["wall", "tokens"]) {
      const h = new Host(t);
      await h.command(`--tokens 10 --wall 1s ${verifier} task`);
      if (limit === "wall") h.goal.wallStartedAt -= 1100;
      else h.goal.tokensUsed = 10;
      const before = h.state.snapshot();
      const result = await h.update();
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), /budget/);
      assert.equal(existsSync(h.file("ran")), false);
      assert.deepEqual(h.state.snapshot(), before);
    }
  }
});

test("wall expiry inside update_goal or settlement kills the shell without recording a failure or a pass", async t => {
  for (const update of [true, false]) {
    const h = new Host(t);
    await h.command("--wall 1s --verify 'echo $$ > pid; exec sleep 30' work");
    h.goal.noProgressStreak = 2;
    h.goal.wallStartedAt = Date.now() - 550;
    await h.turn();
    const start = Date.now();
    if (update) assert.equal((await h.update()).isError, true);
    const result = await h.settle();
    assert.ok(Date.now() - start < 3000);
    const pid = Number(readFileSync(h.file("pid"), "utf8"));
    assert.ok(pid > 1);
    assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
    assert.equal(snapshot(result).goal?.budgetExceededReason, "wall");
    assert.equal(h.goal.noProgressStreak, 2);
    assert.equal(h.goal.lastVerifyExitCode, null);
    assert.equal(h.goal.lastVerifyStatus, null);
    assert.equal(h.goal.verifiedCompleteGen, null);
    assert.equal(h.goal.falseDoneIntercepts, 0);
  }
});

test("a late successful verifier result cannot mark completion after wall expiry", async t => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  for (const tool of [false, true]) {
    const h = new Host(t);
    await h.command("--wall 1s --verify 'touch done' work");
    await h.turn();
    const operation = h.loop.operation.bind(h.loop);
    h.loop.operation = async (run, signal) => {
      const result = await operation(run, signal);
      now += 1000;
      return result;
    };
    if (tool) assert.equal((await h.update()).isError, true);
    assert.equal(snapshot(await h.settle()).goal?.budgetExceededReason, "wall");
    assert.equal(existsSync(h.file("done")), true);
    assert.equal(h.goal.lastVerifyStatus, null);
    assert.equal(h.goal.lastVerifySummary, null);
    assert.equal(h.goal.verifiedCompleteGen, null);
    assert.equal(h.goal.falseDoneIntercepts, 0);
  }
});

test("prose verification timeout without wall exhaustion reports the interruption as a blocker", async t => {
  const h = new Host(t);
  slowGit(t);
  await h.command("--verify-timeout 1s --wall 30s work");
  assert.equal(existsSync(h.file("git-pid")), false, "prose creation must not probe git");
  await h.turn();
  assert.equal(snapshot(await h.settle()).goal?.status, "blocked");
  assert.match(h.goal.blocker!, /Verification timed out/);
  assert.equal(h.goal.budgetExceededReason, null);
  await assertProbeGone(h);
});

test("verify timeout remains a mechanical failure, not a wall limit", async t => {
  const h = new Host(t);
  await h.command("--wall 20s --verify-timeout 1s --verify 'exec sleep 30' task");
  await h.turn();
  assert.equal((await h.settle())?.continue, true);
  assert.equal(h.goal.status, "active");
  assert.equal(h.goal.lastVerifyExitCode, 124);
  assert.match(h.goal.lastVerifySummary!, /Verification timed out/);
  assert.equal(h.goal.noProgressStreak, 1);
  assert.equal(h.goal.budgetExceededReason, null);
});

test("pause, clear and replace cancel live checks without charging a failed attempt", async t => {
  for (const action of ["pause", "clear", "--replace next"]) {
    for (const useTool of [false, true]) {
      const h = new Host(t);
      await h.command("--wall 20s --verify 'echo $$ > pid; sleep 30' task");
      const release = holdIdle(h);
      h.begin(h.startMessage);
      await h.turn();
      const previous = h.goal;
      previous.noProgressStreak = 2;
      const pending = useTool ? h.update() : h.settle();
      await waitForFile(h.file("pid"));
      await h.command(action);
      const result = await pending;
      if (useTool) assert.equal((result as AgentToolResult<unknown>).isError, true);
      else assert.equal(result, undefined);
      const pid = Number(readFileSync(h.file("pid"), "utf8"));
      assert.ok(pid > 1);
      assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
      assert.equal(previous.noProgressStreak, 2);
      assert.equal(previous.verifiedCompleteGen, null);
      assert.equal(previous.falseDoneIntercepts, 0);
      assert.equal(h.aborted, 1);
      h.fire("agent_settled", { aborted: true });
      await release();
      assert.equal(h.triggers.length, action === "--replace next" ? 2 : 1);
    }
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

test("unchanged passing checks never auto-complete and count repeated or empty responses only once", async t => {
  for (const text of ["unchanged", ""]) {
    const h = new Host(t);
    await h.command("--verify true work");
    for (let streak = text ? 0 : 1; streak <= 3; streak++) {
      await h.turn(assistant(text));
      const decision = await h.settle();
      assert.equal(h.goal.status, streak < 3 ? "active" : "blocked");
      assert.equal(decision?.continue, streak < 3);
      assert.equal(h.goal.noProgressStreak, streak);
      assert.equal(h.goal.lastVerifyStatus, null);
      assert.equal(h.goal.verifiedCompleteGen, null);
      assert.equal(h.goal.lastVerifyExitCode, 0);
      assert.match(h.goal.lastVerifySummary!, /no workspace or deliverable change.*update_goal/i);
      assert.equal(await h.settle(), undefined);
      assert.equal(h.goal.noProgressStreak, streak);
    }
  }
});

test("all four goal shapes capture a combined baseline only for mechanical checks and permit explicit completion", async t => {
  for (const flags of ["", "--verify true", "--deliverable report", "--verify true --deliverable report"]) {
    const h = new Host(t);
    writeFileSync(h.file("report"), "existing");
    await h.command(`${flags} task`);
    const expected = flags ? (await computeWorkspaceFingerprint(h.cwd, h.goal.deliverables)).fp : null;
    assert.equal(h.goal.initialWorkspaceFpState, flags ? "captured" : "legacy");
    assert.equal(h.goal.initialWorkspaceFp, expected);
    assert.deepEqual(restoreFromBranch({ getBranch: () => h.branch }), h.state.snapshot());
    await h.turn();
    assert.equal((await h.settle())?.continue, true);
    assert.equal(h.goal.status, "active");
    assert.equal(h.goal.lastVerifyStatus, null);
    assert.equal((await h.update()).isError, false);
    assert.equal(h.goal.verifiedCompleteGen, h.state.goalGeneration);
    await h.turn();
    assert.equal(snapshot(await h.settle()).goal?.status, "complete");
  }
});

test("new, modified and unchanged gitignored deliverables use a single combined fingerprint", async t => {
  for (const change of ["new", "modified", "unchanged", "other"]) {
    const h = new Host(t);
    execFileSync("git", ["init", "--quiet"], { cwd: h.cwd });
    writeFileSync(h.file(".gitignore"), "report\n");
    if (change !== "new") writeFileSync(h.file("report"), "old");
    await h.command("--deliverable report task");
    const before = h.goal.initialWorkspaceFp;
    if (change === "other") writeFileSync(h.file("source"), "changed");
    else if (change !== "unchanged") writeFileSync(h.file("report"), "new");
    await h.turn();
    const result = await h.settle();
    assert.equal(snapshot(result).goal?.status, change === "unchanged" ? "active" : "complete", change);
    assert.equal(result?.continue, change === "unchanged");
    assert.equal(h.goal.initialWorkspaceFp, before);
  }
});

test("changes observed only before or only after a command both prove work", async t => {
  for (const command of ["rm done", "touch done"]) {
    const h = new Host(t);
    await h.command(`--verify '${command}' task`);
    if (command === "rm done") writeFileSync(h.file("done"), "new");
    await h.turn();
    assert.equal(snapshot(await h.settle()).goal?.status, "complete");
    assert.equal(h.goal.lastVerifyStatus, "pass");
  }
});

test("over 10 MiB or incomplete check observations prevent silent success but not verified explicit completion", async t => {
  for (const initial of [true, false]) {
    const h = new Host(t);
    const huge = () => {
      writeFileSync(h.file("huge"), "");
      truncateSync(h.file("huge"), 10 * 1024 * 1024 + 1);
    };
    if (initial) huge();
    await h.command("--verify true task");
    assert.equal(h.goal.initialWorkspaceFpState, initial ? "incomplete" : "captured");
    if (initial) rmSync(h.file("huge"));
    else huge();
    writeFileSync(h.file("work"), "change");
    await h.turn();
    assert.equal((await h.settle())?.continue, true);
    assert.equal(h.goal.lastVerifyStatus, null);
    assert.equal((await h.update()).isError, false);
    await h.turn();
    assert.equal(snapshot(await h.settle()).goal?.status, "complete");
  }
});

test("the original baseline survives resume, wave rotation, native compaction and tree restore", async t => {
  const h = new Host(t);
  await h.command("--wave-turns 1 --verify true task");
  const baseline = h.goal.initialWorkspaceFp;
  assert.ok(baseline);
  writeFileSync(h.file("changed"), "new");
  await h.command("pause");
  await h.command("resume");
  const wave = waveDraft(await h.turn(toolRequest(), { tools: 1 }));
  assert.ok(wave);
  assert.equal(restoreFromBranch({ getBranch: () => [wave] })?.goal?.initialWorkspaceFp, baseline);
  h.fire("session_compact", { fromExtension: false });
  h.fire("session_tree");
  assert.equal(h.goal.initialWorkspaceFp, baseline);
  assert.equal(h.goal.initialWorkspaceFpState, "captured");
  await h.turn();
  assert.equal(snapshot(await h.settle()).goal?.status, "complete");
});

test("legacy 1.0.2 and 1.1.0 snapshots retain zero-edit mechanical completion", async t => {
  for (const older of [true, false]) {
    const h = new Host(t);
    await h.command("--verify true task");
    const saved = h.state.snapshot();
    Reflect.deleteProperty(saved.goal!, "initialWorkspaceFp");
    Reflect.deleteProperty(saved.goal!, "initialWorkspaceFpState");
    if (older) {
      delete saved.goal!.recentMaskedLogs;
      saved.goal!.maxTurnsPerWave = 15;
      saved.goal!.waveContextPct = 75;
    }
    h.branch = [{ type: "custom", customType: STATE_TYPE, data: saved }];
    h.fire("session_tree");
    assert.equal(h.goal.initialWorkspaceFpState, "legacy");
    assert.equal(h.goal.initialWorkspaceFp, null);
    await h.turn();
    assert.equal(snapshot(await h.settle()).goal?.status, "complete");
  }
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
