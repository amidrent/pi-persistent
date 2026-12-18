import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { isRecord, type PersistedSnapshot } from "../src/types.ts";

const cli = fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
// Use the CLI's own semver dependency, not a runtime dependency of the extension.
const gte: (version: string, minimum: string) => boolean = createRequire(cli)("semver/functions/gte");
const candidate = ["--no-extensions", "-e", path.resolve("extensions/pi-persistent/index.ts")];
const physical = "gpt-6.3-astra";
const virtual = physical + "-persistent";
type ToolPlan = { name: "bash" | "read" | "codemode" | "create_goal" | "update_goal"; input: Json };
type Plan = "text" | "hold" | "reject" | "other-error" | "complete" | "read" | "read-log" | "quota" | ToolPlan;
type Json = Record<string, unknown>;
interface Body {
  model: string;
  input: Json[];
  tools?: Json[];
  reasoning?: Json;
}

function lastOutput(request: Body): string {
  const output = request.input.filter(item => item.type === "function_call_output").at(-1)?.output;
  return typeof output === "string" ? output : "";
}

function bash(command: string): ToolPlan {
  return { name: "bash", input: { command } };
}

function streamResult(response: ServerResponse, plan: "text" | ToolPlan, number: number) {
  const item = plan !== "text"
    ? { type: "function_call", name: plan.name,
      id: `fc_${number}`, call_id: `call_${number}`, status: "completed",
      arguments: JSON.stringify(plan.input) }
    : { type: "message", id: `msg_${number}`, role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "Local result", annotations: [] }] };
  const result = {
    id: `resp_${number}`, model: physical, status: "completed", output: [item],
    usage: { input_tokens: 11, output_tokens: 5, total_tokens: 16, output_tokens_details: { reasoning_tokens: 2 } },
  };
  const events = [
    { type: "response.created", response: { id: result.id } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: result },
  ];
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.end("data: [DONE]\n\n");
}

/** Only the provider is simulated. Pi itself assembles and serializes every request. */
class LocalResponses {
  requests: Body[] = [];
  plans: Plan[] = [];
  private held?: ServerResponse;
  readonly server = createServer((req, res) => this.accept(req, res));

  private accept(req: IncomingMessage, res: ServerResponse) {
    if (req.url !== "/v1/responses") {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    req.on("data", data => { body += data; });
    req.on("end", () => {
      this.requests.push(JSON.parse(body));
      this.respond(res, this.plans.shift());
    });
  }

  private respond(res: ServerResponse, plan?: Plan) {
    if (plan === "hold") {
      this.held = res;
      return;
    }
    if (plan === "quota") {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "rate_limit", message: "Rate limit exceeded" } }));
      return;
    }
    const n = this.requests.length;
    if (plan === "read-log") {
      const log = /Full log at (.+) …/.exec(lastOutput(this.requests[n - 1]));
      return streamResult(res, { name: "read", input: { path: log?.[1] ?? "missing-log" } }, n);
    }
    if (plan === "read") return streamResult(res, { name: "read", input: { path: "evidence.txt" } }, n);
    if (plan === "complete") return streamResult(res, { name: "update_goal", input: { status: "complete" } }, n);
    if (plan === "text" || typeof plan === "object") return streamResult(res, plan, n);
    const value = plan === "reject" ? "disabled" : "medium";
    const error = { code: "invalid_value", param: "reasoning.effort",
      message: `Invalid value: '${value}' for reasoning.effort` };
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error }));
  }

  release() {
    assert.ok(this.held);
    streamResult(this.held, "text", this.requests.length);
    this.held = undefined;
  }

  async start() {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    assert.ok(address && typeof address === "object");
    return `http://127.0.0.1:${address.port}/v1`;
  }

  close() {
    this.server.close();
    this.server.closeAllConnections();
  }
}

class Rpc {
  readonly events: Json[] = [];
  stderr = "";
  private buffer = "";
  private seq = 0;
  private child: ChildProcessWithoutNullStreams;
  private closed = false;

  constructor(readonly cwd: string, env: NodeJS.ProcessEnv, readonly local: LocalResponses, args: string[] = []) {
    this.child = spawn(process.execPath, [cli, ...args, "--mode", "rpc", "--offline", "--no-session", "--no-approve",
      "--provider", "openai", "--model", physical, "--thinking", "high"], { cwd, env });
    this.child.stdout.setEncoding("utf8").on("data", text => this.read(text));
    this.child.stderr.setEncoding("utf8").on("data", text => { this.stderr += text; });
    this.child.once("close", () => { this.closed = true; });
    this.child.on("error", e => { this.stderr += e.message; });
  }

  private read(text: string) {
    this.buffer += text;
    const records = this.buffer.split("\n");
    this.buffer = records.pop()!;
    for (const record of records) {
      if (record.trim()) this.events.push(JSON.parse(record));
    }
  }

  async until(predicate: () => boolean, label: string, timeout = 45_000) {
    const end = Date.now() + timeout;
    while (!predicate()) {
      if (this.closed || Date.now() >= end) {
        const last = this.events.slice(-12).map(e => e.type);
        throw new Error(`Pi did not reach ${label}. Recent events ${last}. ${this.stderr.slice(-1000)}`);
      }
      await delay(10);
    }
  }

  async call(type: string, fields: Json = {}): Promise<Json> {
    const id = String(++this.seq);
    this.child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
    const response = () => this.events.find(e => e.type === "response" && e.id === id);
    await this.until(() => !!response(), type);
    const record = response()!;
    assert.equal(record.success, true, String(record.error ?? type));
    return isRecord(record.data) ? record.data : {};
  }

  async command(message: string): Promise<void> {
    const result = await this.call("prompt", { message });
    assert.equal(result.disposition, "handled", message);
  }

  get settlements() { return this.events.filter(e => e.type === "agent_settled"); }

  get starts() {
    // RPC unsubscribes before teardown; observe starts even after stdout events stop.
    return readFileSync(path.join(path.dirname(this.cwd), "starts"), "utf8").trim().split("\n");
  }

  async entries() {
    const { entries } = await this.call("get_entries");
    assert.ok(Array.isArray(entries));
    return entries.filter(isRecord);
  }

  async waitForBarrier(name: string) {
    await this.until(() => this.events.some(e => e.method === "notify" && e.message === `${name} held`), name);
  }

  releaseBarrier(name: string) {
    writeFileSync(path.join(this.cwd, `release-${name}`), "ok");
  }

  get state(): PersistedSnapshot {
    const entry = this.events.map(e => e.entry).filter(isRecord)
      .filter(e => e.type === "custom" && e.customType === "pi-persistent").at(-1);
    assert.ok(entry);
    return entry.data as PersistedSnapshot;
  }

  async run(message: string, plans: Plan[]) {
    const first = this.local.requests.length;
    const settled = this.settlements.length;
    this.local.plans.push(...plans);
    await this.call("prompt", { message });
    await this.until(() => this.settlements.length > settled, "settlement");
    assert.equal(this.settlements.length, settled + 1);
    assert.deepEqual(this.local.plans, []);
    return this.local.requests.slice(first);
  }

  async close(signal?: "SIGTERM" | "SIGHUP") {
    if (this.closed) return;
    if (signal) assert.ok(this.child.kill(signal));
    else this.child.stdin.end();
    try {
      await this.until(() => this.closed, "orderly shutdown", 15_000);
    } finally {
      if (!this.closed) this.child.kill("SIGKILL");
    }
    assert.equal(this.child.exitCode, signal === "SIGTERM" ? 143 : signal === "SIGHUP" ? 129 : 0);
  }

  checkClean() {
    assert.equal(this.stderr.trim(), "");
    const issues = this.events.filter(e => e.type === "extension_error" || e.method === "confirm" || e.notifyType === "error");
    assert.deepEqual(issues, []);
  }
}

function sandbox() {
  const root = mkdtempSync(path.join(os.tmpdir(), "pi-rpc-"));
  const profile = path.join(root, "profile");
  const cwd = path.join(root, "workspace");
  for (const dir of [profile, cwd]) mkdirSync(dir);
  const env = { HOME: root, PATH: process.env.PATH, TMPDIR: root,
    PI_CODING_AGENT_DIR: profile, PI_OFFLINE: "1", NO_COLOR: "1" };
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], { env, cwd, timeout: 45000 });
  return { root, profile, cwd, env, run };
}

function jsoncProviders(openai: Json, codex = openai) {
  return `\uFEFF{ // Pi accepts JSONC
    "providers": {
      "openai": ${JSON.stringify(openai)},
      "openai-codex": ${JSON.stringify(codex)},
    },
  }`;
}

function assertCatalog(stdout: string, provider: string, expected: readonly [string, string, string]) {
  const rows = stdout.trim().split("\n").map(line => line.trim().split(/\s+/));
  for (const name of [physical, virtual]) {
    const matching = rows.filter(row => row[0] === provider && row[1] === name);
    assert.equal(matching.length, 1, stdout);
    const [, , window, max, , image] = matching[0];
    assert.deepEqual([window, max, image], expected, stdout);
  }
}

test("Pi >= 1.10.0 --list-models matches physical and virtual limits before session_start", async t => {
  const { root, profile, run } = sandbox();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const version = await run("--version");
  assert.ok(gte(version.stdout.trim(), "1.10.0"), `Expected Pi >= 1.10.0, got ${version.stdout.trim()}`);
  assert.equal(version.stderr, "");
  const base = { baseUrl: "http://127.0.0.1:1/v1", apiKey: "local-only" };
  const custom = { id: physical, contextWindow: 1000000 };
  for (const [config, context, output, images] of [
    [{}, "272K", "128K", "yes"],
    [{ modelOverrides: { [physical]: { contextWindow: 1000000 } } }, "1M", "128K", "yes"],
    [{ models: [custom] }, "1M", "16.4K", "no"],
    [{ models: [{ ...custom, type: "text" }] }, "1M", "16.4K", "no"],
    [{ models: [{ ...custom, maxTokens: 99999 }, custom], modelOverrides: { [physical]: { maxTokens: 128000 } } },
      "1M", "128K", "no"],
  ] as const) {
    writeFileSync(path.join(profile, "models.json"), jsoncProviders({ ...base, ...config }));
    const { stdout, stderr } = await run("--offline", ...candidate, "--list-models", "astra");
    assert.equal(stderr, "");
    for (const provider of ["openai", "openai-codex"]) assertCatalog(stdout, provider, [context, output, images]);
  }
});

test("Pi --list-models rejects an invalid sibling model and shows stock limits on both rows before session_start", async t => {
  const { root, profile, run } = sandbox();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Keep offline test auth separate: Pi discards the entire malformed models file.
  writeFileSync(path.join(profile, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "local-only" } }));
  writeFileSync(path.join(profile, "models.json"), JSON.stringify({ providers: {
    openai: { models: [{ id: physical, contextWindow: 1000000 }, {}] },
  } }));
  const { stdout, stderr } = await run("--offline", ...candidate, "--list-models", "astra");
  assert.match(stderr, /Invalid models\.json schema:[\s\S]*providers\.openai\.models\.1\.id/);
  assert.doesNotMatch(stderr, /extension error|failed to load/i);
  assertCatalog(stdout, "openai", ["272K", "128K", "yes"]);
});

type Observer = "start" | "settled" | "context" | "lifecycle";

function observer(root: string, point: Observer) {
  const file = path.join(root, "observer.ts");
  // A second real extension: no Pi internals patched, and all wait points are bounded.
  writeFileSync(file, `
    import { appendFileSync, existsSync } from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    export default function (pi) {
      const point = ${JSON.stringify(point)};
      async function hold(name, ctx) {
        const release = "release-" + name;
        if (point !== name || existsSync(release)) return;
        ctx.ui.notify(name + " held", "info");
        const until = Date.now() + 10000;
        while (!existsSync(release) && Date.now() < until) await delay(10);
        if (!existsSync(release)) throw new Error("unreleased barrier: " + name);
      }
      pi.on("before_agent_start", (event, ctx) => {
        const custom = event.messageType === "custom" && event.message.customType === "pi-persistent-event";
        const kind = custom ? event.message.details.kind : event.messageType;
        appendFileSync(${JSON.stringify(path.join(root, "starts"))}, kind + "\\n");
        if (custom) return hold("start", ctx);
      });
      pi.on("context", (_event, ctx) => hold("context", ctx));
      pi.on("agent_settled", (_event, ctx) => hold("settled", ctx));
      if (point === "context") {
        pi.registerCommand("reload", { handler: async (_, ctx) => { await ctx.reload(); } });
        pi.registerCommand("restore-branch", { handler: async (id, ctx) => { await ctx.navigateTree(id); } });
        pi.on("session_start", (event, ctx) => ctx.ui.notify("started: " + event.reason, "info"));
        pi.on("session_tree", (_event, ctx) => ctx.ui.notify("branch restored", "info"));
      }
    }
  `);
  return file;
}

async function fixture(t: TestContext, direct = false, extra?: Observer | "codemode") {
  const { root, profile, cwd, env, run } = sandbox();
  const local = new LocalResponses();
  let rpc: Rpc | undefined;
  t.after(async () => {
    try {
      await rpc?.close();
      rpc?.checkClean();
    } finally {
      local.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  const baseUrl = await local.start();
  if (direct) {
    const base = { baseUrl, apiKey: "local-only" };
    writeFileSync(path.join(profile, "models.json"), jsoncProviders(
      { ...base, modelOverrides: { [physical]: { contextWindow: 1000000 } } },
      { ...base, models: [{ id: physical, type: "text", contextWindow: 1000000 }] },
    ));
    if (extra) writeFileSync(path.join(profile, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
    const args = extra && extra !== "codemode" ? [...candidate, "-e", observer(root, extra)] : candidate;
    rpc = new Rpc(cwd, env, local, args);
    return rpc;
  }
  const models = [{ id: physical, reasoning: true, contextWindow: 128000,
    compat: { supportsMidConvoEffort: true, supportsMidConvoSystemMessages: true } }];
  const provider = { api: "openai-responses", apiKey: "local-only", baseUrl, models };
  writeFileSync(path.join(profile, "models.json"), JSON.stringify({ providers: {
    openai: provider, "openai-codex": { ...provider, api: "openai-codex-responses" },
  } }));
  writeFileSync(path.join(profile, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  // Exercise the distribution without local node_modules or a developer profile.
  const pkg = path.join(root, "package");
  mkdirSync(pkg);
  for (const name of ["package.json", "extensions", "src", "skills"]) {
    cpSync(path.resolve(name), path.join(pkg, name), { recursive: true });
  }
  const installed = await run("install", pkg);
  assert.equal(installed.stderr.trim(), "");
  rpc = new Rpc(cwd, env, local, extra === "codemode" ? ["--tools", "+codemode"] : []);
  return rpc;
}

test("explicit Pi RPC candidate exposes Turn-0 limits and starts a goal with automatic context and no turn trigger", async t => {
  const rpc = await fixture(t, true);
  const { models } = await rpc.call("get_available_models");
  assert.ok(Array.isArray(models));
  for (const [provider, maxTokens, input] of [
    ["openai-codex", 16384, ["text"]], ["openai", 128000, ["text", "image"]],
  ] as const) {
    const pair: Json[] = models.filter(m => m.provider === provider && (m.id === physical || m.id === virtual));
    assert.equal(pair.length, 2);
    for (const m of pair) assert.deepEqual([m.contextWindow, m.maxTokens, m.input], [1000000, maxTokens, input]);
    const selected = await rpc.call("set_model", { provider, modelId: virtual });
    assert.equal(selected.api, "pi-virtual");
    const state = await rpc.call("get_state");
    assert.deepEqual(state.model, selected);
    assert.equal(selected.contextWindow, 1000000);
    const stats = await rpc.call("get_session_stats");
    assert.equal(stats.assistantMessages, 0);
    assert.ok(isRecord(stats.contextUsage));
    assert.equal(stats.contextUsage.contextWindow, 1000000);
    assert.equal(rpc.local.requests.length, 0);
  }
  rpc.local.plans.push("hold");
  await rpc.command("/goal check defaults");
  await rpc.until(() => rpc.local.requests.length === 1, "local request before first response");
  assert.equal(rpc.state.goal?.maxTurnsPerWave, 0);
  assert.equal(rpc.state.goal?.waveContextPct, "auto");
  assert.equal(rpc.state.goal?.totalTurns, 0);
  assert.deepEqual(rpc.state.goal?.recentMaskedLogs, []);
  await rpc.call("abort");
  rpc.checkClean();
});

test("installed Pi RPC package loads cleanly, exposes both virtual models and dispatches commands without confirm", async t => {
  const rpc = await fixture(t);
  const { commands } = await rpc.call("get_commands");
  assert.ok(Array.isArray(commands));
  for (const name of ["persist", "goal", "skill:goal-writer"]) assert.equal(commands.filter(c => c.name === name).length, 1);
  const { models } = await rpc.call("get_available_models");
  assert.ok(Array.isArray(models));
  const aliases = models.filter(m => m.id === virtual && m.api === "pi-virtual").map(m => m.provider);
  assert.deepEqual(aliases.sort(), ["openai", "openai-codex"]);
  await rpc.call("set_model", { provider: "openai", modelId: virtual });
  assert.equal(rpc.state.persistent.origin, "manual");
  await rpc.command("/persist off");
  const state = await rpc.call("get_state");
  assert.ok(isRecord(state.model));
  assert.equal(state.model.id, physical);
  assert.equal(rpc.state.persistent.enabled, false);
  await rpc.command("/persist on");
  await rpc.command("/persist status");
  assert.equal(rpc.state.persistent.enabled, true);
  rpc.local.plans.push("hold");
  await rpc.command("/goal original");
  await rpc.until(() => rpc.local.requests.length === 1, "streaming request");
  await rpc.command("/goal accidental");
  assert.ok(rpc.events.some(e => e.method === "notify" && String(e.message).includes("--replace")));
  assert.equal(rpc.state.goal?.objective, "original");
  assert.equal(rpc.state.goal?.status, "active");
  await rpc.call("abort");
  assert.equal(rpc.settlements.length, 1);
  assert.equal(rpc.settlements[0].aborted, true);
  assert.equal(rpc.state.goal?.status, "paused");
  assert.equal(rpc.local.requests.length, 1);
  const requests = await rpc.run("/goal --replace --verify 'touch updated' updated", ["text"]);
  assert.equal(requests.length, 1);
  assert.equal(rpc.state.goal?.objective, "updated");
  assert.equal(rpc.state.goal?.status, "complete");
  await rpc.command("/goal clear");
  assert.equal(rpc.state.goal, null);
  assert.equal(rpc.state.persistent.origin, "manual");
  rpc.checkClean();
});

test("Pi RPC sends a single experimental replacement on HTTP 400 and keeps continuations in one settlement", async t => {
  const rpc = await fixture(t);
  await rpc.command("/persist on");
  const requests = await rpc.run("run the local check", ["reject", "text"]);
  assert.equal(requests.length, 2);
  const [initial, retry] = requests;
  assert.ok(initial.input.some(item => item.type === "configuration_update" && isRecord(item.reasoning) &&
    item.reasoning.effort === "disabled"));
  assert.ok(initial.input.some(item => item.role === "developer" && String(item.content).includes("<persistent_mode>")));
  assert.equal(retry.input.filter(item => item.role === "user").length, 1);
  assert.equal(retry.input.some(item => item.type === "configuration_update"), false);
  assert.equal(retry.reasoning?.effort, undefined);
  assert.deepEqual(retry.reasoning?.experimental, { persistent: { deadline: "24h" } });
  assert.equal(retry.tools?.filter(tool => tool.type === "clock").length, 1);
  assert.equal(rpc.state.persistent.fallbackWireMode, "experimental");
  const edits = rpc.events.filter(e => isRecord(e.entry) && e.entry.type === "context_edit");
  assert.equal(edits.length, 1);
  const messages = await rpc.call("get_messages");
  assert.doesNotMatch(JSON.stringify(messages), /<persistent_mode>/);
  await rpc.command("/persist off");
  await rpc.command("/persist wire auto");
  const goal = await rpc.run("/goal --persistent --verify 'touch checked' check", ["reject", "text"]);
  assert.equal(goal.length, 2);
  assert.equal(rpc.state.goal?.status, "complete");
  assert.equal(rpc.state.persistent.enabled, false);
  const noRetry = await rpc.run("/goal --persistent --verify true bad", ["other-error"]);
  assert.equal(noRetry.length, 1);
  assert.equal(rpc.state.goal?.status, "blocked");
  await rpc.command("/goal clear");
  const natural = await rpc.run("/goal --max-turns 1 --no-progress 2 --verify false retry", ["text", "text"]);
  assert.equal(natural.length, 2);
  assert.equal(rpc.state.goal?.status, "blocked");
  assert.equal(rpc.state.goal?.currentWave, 2);
  assert.equal(rpc.state.goal?.totalTurns, 2);
  assert.equal(rpc.settlements.length, 4);
  assert.match(JSON.stringify(natural[1].input), /Goal handoff for wave 2/);
  rpc.checkClean();
});

test("raw RPC abort reaches update_goal's native signal and reaps its verification group", async t => {
  const rpc = await fixture(t);
  const pidFile = path.join(rpc.cwd, "verifier");
  rpc.local.plans.push("complete");
  await rpc.command("/goal --verify 'echo $$ > verifier; sleep 30' check");
  await rpc.until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").includes("\n"), "update_goal verification");
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(pid > 1);
  await rpc.call("abort");
  assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
  assert.equal(rpc.settlements.length, 1);
  assert.equal(rpc.state.goal?.status, "paused");
  assert.equal(rpc.local.requests.length, 1);
  rpc.checkClean();
});

test("RPC stdin EOF cancels natural-yield verification before Pi waits for idle", async t => {
  const rpc = await fixture(t);
  const pidFile = path.join(rpc.cwd, "verifier");
  rpc.local.plans.push("text");
  await rpc.command("/goal --verify 'trap \"\" TERM; echo $$ > verifier; sleep 10' check");
  await rpc.until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").includes("\n"), "natural verification");
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(pid > 1);
  const start = performance.now();
  await rpc.close();
  assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
  assert.ok(performance.now() - start < 4000, "EOF must interrupt even a TERM-resistant verifier");
  assert.equal(rpc.local.requests.length, 1);
});

function goalTools(body: Body) {
  return (body.tools ?? []).map(tool => String(tool.name)).filter(name => name.endsWith("_goal")).sort();
}

test("Pi RPC makes no extra budgeted request and later allows ordinary tools", async t => {
  const rpc = await fixture(t);
  writeFileSync(path.join(rpc.cwd, "evidence.txt"), "first observation");
  const limited = await rpc.run("/goal --tokens 16 inspect", ["read"]);
  assert.equal(limited.length, 1);
  assert.deepEqual(goalTools(limited[0]), ["create_goal", "get_goal", "update_goal"]);
  assert.equal(rpc.state.goal?.status, "budget_limited");
  assert.equal(rpc.state.goal?.totalTurns, 1);
  assert.equal(rpc.state.goal?.tokensUsed, 16);
  assert.equal(rpc.settlements[0].aborted, true);
  writeFileSync(path.join(rpc.cwd, "evidence.txt"), "unrelated observation");
  const ordinary = await rpc.run("check evidence.txt", ["read", "text"]);
  assert.equal(ordinary.length, 2);
  assert.deepEqual(goalTools(ordinary[0]), ["create_goal"]);
  assert.match(JSON.stringify(ordinary[1].input), /unrelated observation/);
  assert.equal(rpc.state.goal?.tokensUsed, 16);
  assert.equal(rpc.state.goal?.totalTurns, 1);
  assert.equal(rpc.settlements.length, 2);
});

test("an owned virtual RPC model uses its physical route through the bounded retry", async t => {
  const rpc = await fixture(t);
  await rpc.call("set_model", { provider: "openai", modelId: virtual });
  const requests = await rpc.run("test virtual routing", ["reject", "text"]);
  assert.deepEqual(requests.map(body => body.model), [physical, physical]);
  assert.ok(requests[0].input.some(item => item.type === "configuration_update"));
  assert.equal(requests[1].tools?.filter(item => item.type === "clock").length, 1);
  assert.equal(rpc.state.persistent.fallbackWireMode, "experimental");
  assert.equal(rpc.state.persistent.origin, "manual");
  await rpc.command("/persist off");
  const [ordinary] = await rpc.run("back to ordinary reasoning", ["text"]);
  assert.equal(ordinary.model, physical);
  assert.ok(!ordinary.tools?.some(tool => tool.type === "clock"));
  assert.equal(ordinary.input.filter(item => String(item.content).includes("Persistent mode is off")).length, 1);
});

test("RPC 429 settles, retries from idle, and respects pause during the next wait", async t => {
  const rpc = await fixture(t);
  const rateLimited = await rpc.run("/goal --quota-backoff 1s --verify 'touch done' first", ["quota"]);
  assert.equal(rateLimited.length, 1);
  assert.equal(rpc.state.goal?.status, "usage_limited");
  assert.equal(rpc.state.goal?.quotaWaits, 1);
  rpc.local.plans.push("text");
  await rpc.until(() => rpc.settlements.length === 2, "scheduled idle retry", 15_000);
  assert.equal(rpc.local.requests.length, 2);
  assert.equal(rpc.state.goal?.status, "complete");
  assert.equal(rpc.state.goal?.nextRetryAt, null);

  await rpc.run("/goal --quota-backoff 2s --verify true second", ["quota"]);
  assert.equal(rpc.state.goal?.status, "usage_limited");
  await rpc.command("/goal pause");
  assert.equal(rpc.state.goal?.status, "paused");
  assert.equal(rpc.state.goal?.nextRetryAt, null);
  await delay(2100);
  assert.equal(rpc.local.requests.length, 3);
  assert.equal(rpc.settlements.length, 3);
});

test("RPC masks a real bash observation and intercepts a false update_goal completion", async t => {
  const rpc = await fixture(t);
  const file = "sample head " + "x".repeat(9000) + " sample tail";
  writeFileSync(path.join(rpc.cwd, "evidence.txt"), file);
  const requests = await rpc.run("/goal --mask-bytes 512 --no-progress 1 --verify false audit",
    [bash("head -c 10000 evidence.txt"), "complete", "text"]);
  assert.equal(requests.length, 3);
  const observation = requests[1].input.find(item => item.type === "function_call_output");
  assert.ok(observation && typeof observation.output === "string");
  assert.ok(Buffer.byteLength(observation.output) <= 512);
  const log = /Full log at (.+) …/.exec(observation.output);
  assert.ok(log);
  assert.equal(path.dirname(path.dirname(log[1])), path.join(path.dirname(rpc.cwd), "pi-persistent-logs"));
  assert.equal(readFileSync(log[1], "utf8"), file);
  assert.match(JSON.stringify(requests[2].input), /Completion rejected/);
  assert.equal(rpc.state.goal?.maskedToolOutputs, 1);
  assert.deepEqual(rpc.state.goal?.recentMaskedLogs, [{ tool: "bash", path: log[1], savedBytes: rpc.state.goal?.maskedBytesSaved }]);
  assert.equal(rpc.state.goal?.falseDoneIntercepts, 1);
  assert.equal(rpc.state.goal?.noProgressStreak, 1);
  assert.equal(rpc.state.goal?.status, "blocked");
});

function toolEnds(rpc: Rpc, name: string) {
  return rpc.events.filter(event => event.type === "tool_execution_end" && event.toolName === name);
}

function shellResult(event: Json, output: string, exitCode: number) {
  assert.equal(event.isError, exitCode !== 0);
  assert.ok(isRecord(event.result));
  const result = event.result.structuredContent;
  assert.ok(isRecord(result));
  const elapsed = result.wall_time_seconds;
  assert.ok(typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0);
  const fields = { truncated: false, exit_code: exitCode, wall_time_seconds: elapsed };
  assert.deepEqual(result, { output, ...fields });
  return fields;
}

test("Pi RPC preserves bash structuredContent and reads the full saved log and workspace file without another mask", async t => {
  const rpc = await fixture(t);
  const output = "0".repeat(9000);
  const file = "text".repeat(2500);
  writeFileSync(path.join(rpc.cwd, "evidence.txt"), file);
  const requests = await rpc.run("/goal --mask-bytes 512 --verify 'touch done' audit",
    [bash("printf '%09000d' 0"), "read-log", "read", "text"]);
  assert.equal(requests.length, 4);
  const shells = toolEnds(rpc, "bash");
  assert.equal(shells.length, 1);
  assert.equal(shells[0].parentToolCallId, undefined);
  shellResult(shells[0], output, 0);
  const masked = lastOutput(requests[1]);
  assert.ok(Buffer.byteLength(masked) <= 512);
  const log = /Full log at (.+) …/.exec(masked);
  assert.ok(log);
  assert.ok(isRecord(shells[0].result));
  assert.deepEqual(shells[0].result.content, [{ type: "text", text: masked }]);
  assert.equal(path.dirname(path.dirname(log[1])), path.join(path.dirname(rpc.cwd), "pi-persistent-logs"));
  assert.equal(readFileSync(log[1], "utf8"), output);
  assert.deepEqual(readdirSync(path.dirname(log[1])), [path.basename(log[1])]);
  assert.equal(lastOutput(requests[2]), output);
  assert.equal(lastOutput(requests[3]), file);
  const reads = toolEnds(rpc, "read");
  assert.equal(reads.length, 2);
  for (const [index, text] of [output, file].entries()) {
    const { result, isError } = reads[index];
    assert.equal(isError, false);
    assert.ok(isRecord(result));
    assert.equal(result.structuredContent, text);
    assert.deepEqual(result.content, [{ type: "text", text }]);
  }
  const savedBytes = Buffer.byteLength(output) - Buffer.byteLength(masked);
  assert.equal(rpc.state.goal?.maskedToolOutputs, 1);
  assert.equal(rpc.state.goal?.maskedBytesSaved, savedBytes);
  assert.deepEqual(rpc.state.goal?.recentMaskedLogs, [{ tool: "bash", path: log[1], savedBytes }]);
  assert.equal(rpc.state.goal?.status, "complete");
});

const nested: ToolPlan = { name: "codemode", input: { code: `
  const results = [];
  for (const code of [0, 7]) {
    const { output, ...fields } = await tools.bash({ command: "printf '%09000d' 0; exit " + code });
    if (output !== "0".repeat(9000)) throw new Error("nested output changed");
    results.push(fields);
  }
  return results;
` } };

async function nestedRun(rpc: Rpc, prompt: string) {
  const before = toolEnds(rpc, "bash").length;
  const requests = await rpc.run(prompt, [nested, "text"]);
  assert.equal(requests.length, 2);
  assert.ok(requests[0].tools?.some(tool => tool.name === "codemode"));
  const parent = toolEnds(rpc, "codemode").at(-1);
  assert.ok(parent && typeof parent.toolCallId === "string");
  assert.equal(parent.isError, false, lastOutput(requests[1]));
  const children = toolEnds(rpc, "bash").slice(before);
  assert.equal(children.length, 2);
  const fields = children.map((event, index) => {
    assert.equal(event.parentToolCallId, parent.toolCallId);
    assert.ok(String(event.toolCallId).startsWith(`${parent.toolCallId}/`));
    const output = "0".repeat(9000);
    const result = shellResult(event, output, index ? 7 : 0);
    assert.ok(isRecord(event.result));
    const text = index ? `${output}\n\nCommand exited with code 7` : output;
    assert.deepEqual(event.result.content, [{ type: "text", text }]);
    return result;
  });
  // The sandbox checked every output byte. Its other fields must match the actual event, including timing.
  const observation = lastOutput(requests[1]);
  assert.match(observation, /Script completed/);
  assert.deepEqual(JSON.parse(observation.slice(observation.indexOf("["))), fields);
  return fields.map(({ exit_code, truncated }) => ({ exit_code, truncated }));
}

test("Pi RPC codemode receives intact nested bash success and nonzero results with and without a goal", async t => {
  const rpc = await fixture(t, false, "codemode");
  const ordinary = await nestedRun(rpc, "ordinary script");
  const active = await nestedRun(rpc, "/goal --mask-bytes 512 --verify 'touch done' nested script");
  assert.deepEqual(active, ordinary);
  assert.equal(rpc.state.goal?.status, "complete");
  assert.equal(rpc.state.goal?.maskedToolOutputs, 0);
  assert.equal(rpc.state.goal?.maskedBytesSaved, 0);
  assert.deepEqual(rpc.state.goal?.recentMaskedLogs, []);
  assert.equal(existsSync(path.join(path.dirname(rpc.cwd), "pi-persistent-logs")), false);
});

function assertStopped(rpc: Rpc, action: "pause" | "clear") {
  assert.equal(rpc.settlements.length, 1);
  assert.equal(rpc.settlements[0].aborted, true);
  if (action === "pause") assert.equal(rpc.state.goal?.status, "paused");
  else assert.equal(rpc.state.goal, null);
}

async function ordinaryAfterStop(rpc: Rpc) {
  writeFileSync(path.join(rpc.cwd, "evidence.txt"), "independent read");
  const requests = await rpc.run("independent prompt", ["read", "text"]);
  assert.equal(requests.length, 2);
  // Stock Astra declares tools inside input; the local catalog fixture uses top-level tools.
  const additional = requests[0].input.flatMap(item =>
    item.type === "additional_tools" && Array.isArray(item.tools) ? item.tools.filter(isRecord) : []);
  const tools = [...(requests[0].tools ?? []), ...additional];
  assert.deepEqual(goalTools({ ...requests[0], tools }), ["create_goal"]);
  assert.equal(lastOutput(requests[1]), "independent read");
  assert.equal(rpc.settlements.length, 2);
  assert.equal(rpc.settlements[1].aborted, false);
  return requests;
}

for (const action of ["pause", "clear"] as const) {
  test(`Pi RPC /goal ${action} interrupts a running bash sleep and restores ordinary tools`, async t => {
    const rpc = await fixture(t);
    const pidFile = path.join(rpc.cwd, "shell-pid");
    rpc.local.plans.push(bash("echo $$ > shell-pid; exec sleep 30"));
    await rpc.command("/goal busy");
    await rpc.until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").includes("\n"), "running bash");
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.ok(pid > 1);
    assert.equal(toolEnds(rpc, "bash").length, 0);
    await rpc.command(`/goal ${action}`);
    await rpc.until(() => rpc.settlements.length > 0, "aborted settlement", 5000);
    assertStopped(rpc, action);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(rpc.local.requests.length, 1);
    assert.equal(toolEnds(rpc, "bash")[0].isError, true);
    const state = rpc.state;
    await ordinaryAfterStop(rpc);
    assert.deepEqual(rpc.state, state);
    assert.equal(rpc.local.requests.length, 3);
  });

  test(`Pi RPC /goal ${action} before transport removes the cancelled contract from the next provider payload`, async t => {
    const rpc = await fixture(t, true, "start");
    const marker = `cancelled-${action}-unique-marker`;
    await rpc.command(`/goal ${marker}`);
    await rpc.waitForBarrier("start");
    assert.equal(rpc.state.goal?.objective, marker);
    assert.equal(rpc.events.some(e => e.type === "agent_start"), false);
    await rpc.command(`/goal ${action}`);
    rpc.releaseBarrier("start");
    await rpc.until(() => rpc.settlements.length > 0, "cancelled start settlement", 5000);
    assertStopped(rpc, action);
    assert.equal(rpc.local.requests.length, 0);
    const requests = await ordinaryAfterStop(rpc);
    assert.equal(rpc.local.requests.length, 2);
    assert.match(JSON.stringify(requests[0].input), /independent prompt/);
    for (const request of requests) {
      assert.equal(JSON.stringify(request).includes(marker), false);
      assert.doesNotMatch(JSON.stringify(request), /<goal_contract>/);
    }
  });

  test(`Pi RPC /goal ${action} after message_end stays neutral after reload and tree restore`, async t => {
    const rpc = await fixture(t, true, "context");
    const marker = `late-cancel-${action}-marker`;
    await rpc.command(`/goal ${marker}`);
    await rpc.waitForBarrier("context");
    const entries = await rpc.entries();
    const target = entries.find(entry => entry.type === "custom_message" && String(entry.content).includes(marker));
    assert.ok(target && typeof target.id === "string");
    assert.equal(rpc.local.requests.length, 0);
    await rpc.command(`/goal ${action}`);
    rpc.releaseBarrier("context");
    await rpc.until(() => rpc.settlements.length === 1, "late cancellation", 5000);
    assertStopped(rpc, action);
    assert.equal(rpc.local.requests.length, 0);
    const stopped = await rpc.entries();
    assert.ok(stopped.some(e => e.type === "context_edit" && e.targetId === target.id && e.replacement === null));
    // Restore the terminal state before turn_end's edit to exercise the branch-local fallback too.
    const terminal = stopped.filter(e => e.type === "custom" && e.customType === "pi-persistent").at(-1);
    assert.ok(terminal && typeof terminal.id === "string");
    await rpc.command("/reload");
    assert.ok(rpc.events.some(e => e.message === "started: reload"));
    await assertIndependentPayload(rpc, marker, "after reload");
    await rpc.command(`/restore-branch ${terminal.id}`);
    assert.ok(rpc.events.some(e => e.message === "branch restored"));
    await assertIndependentPayload(rpc, marker, "after branch restore");
    assert.equal(rpc.local.requests.length, 2);
  });
}

async function assertIndependentPayload(rpc: Rpc, marker: string, prompt: string) {
  const requests = await rpc.run(prompt, ["text"]);
  assert.equal(requests.length, 1);
  const payload = JSON.stringify(requests[0]);
  assert.ok(payload.includes(prompt));
  assert.equal(payload.includes(marker), false);
  assert.doesNotMatch(payload, /<goal_contract>/);
}

for (const order of ["pause-first", "timer-first", "uncancelled"]) {
  test(`Pi RPC quota retry waits for all settled handlers and queued commands: ${order}`, async t => {
    const rpc = await fixture(t, true, "settled");
    rpc.local.plans.push("quota", "text");
    await rpc.command("/goal --quota-backoff 1s --verify 'touch done' retry");
    await rpc.waitForBarrier("settled");
    const retryAt = rpc.state.goal?.nextRetryAt;
    assert.ok(retryAt);
    assert.equal(rpc.settlements.length, 0);
    assert.equal((await rpc.call("get_state")).isStreaming, false);
    if (order !== "pause-first") await rpc.until(() => Date.now() >= retryAt + 100, "elapsed backoff");
    // Sending the prompt is synchronous. The following RPC round trip fences its entry into Pi's queue.
    const paused = order !== "uncancelled" ? rpc.command("/goal pause") : undefined;
    await rpc.call("get_state");
    if (order === "pause-first") assert.ok(Date.now() < retryAt);
    await rpc.until(() => Date.now() >= retryAt + 100, "backoff during held settlement");
    assert.equal(rpc.settlements.length, 0);
    assert.equal(rpc.state.goal?.status, "usage_limited");
    rpc.releaseBarrier("settled");
    if (paused) {
      await paused;
      assert.equal(rpc.state.goal?.status, "paused");
      assert.equal(rpc.state.goal.nextRetryAt, null);
      assert.equal((await rpc.call("get_state")).isStreaming, false);
      assert.deepEqual(rpc.starts, ["active"]);
    } else {
      await rpc.until(() => rpc.settlements.length === 2, "one quota retry", 5000);
      assert.equal(rpc.state.goal?.status, "complete");
      assert.deepEqual(rpc.starts, ["active", "resumed"]);
    }
    assert.equal(rpc.local.requests.length, paused ? 1 : 2);
    assert.equal(rpc.settlements.length, paused ? 1 : 2);
  });
}

test("Pi RPC tool-created goals can arm backoff without a prior goal command or extra model input", async t => {
  const rpc = await fixture(t);
  const requests = await rpc.run("create and pursue a goal", [
    { name: "create_goal", input: { objective: "work" } }, "quota",
  ]);
  assert.equal(requests.length, 2);
  assert.equal(rpc.state.goal?.status, "usage_limited");
  assert.equal(rpc.state.goal.quotaWaits, 1);
  assert.ok(rpc.state.goal.nextRetryAt);
  await rpc.command("/goal pause");
  assert.equal(rpc.local.requests.length, 2);
  assert.doesNotMatch(JSON.stringify(await rpc.call("get_messages")), /\/goal status/);
});

for (const end of ["fork", "EOF", "SIGTERM", "SIGHUP", "ordinary"] as const) {
  test(`Pi RPC deferred pursuit during an unrelated run: ${end}`, async t => {
    const rpc = await fixture(t, true, "lifecycle");
    rpc.local.plans.push("hold", "text");
    await rpc.call("prompt", { message: "unrelated run" });
    await rpc.until(() => rpc.local.requests.length === 1, "unrelated provider request");
    await rpc.command("/goal --verify 'touch checked' deferred-marker");
    assert.equal(rpc.state.goal?.status, "active");
    assert.deepEqual(rpc.starts, ["user"]);
    if (end === "fork") {
      const { messages } = await rpc.call("get_fork_messages");
      assert.ok(Array.isArray(messages) && messages.length === 1);
      const result = await rpc.call("fork", { entryId: messages[0].entryId });
      assert.equal(result.cancelled, false);
      assert.equal(result.text, "unrelated run");
    } else if (end !== "ordinary") {
      await rpc.close(end === "EOF" ? undefined : end);
    } else {
      rpc.local.release();
      await rpc.until(() => rpc.settlements.length === 2, "post-idle pursuit", 5000);
      assert.equal(rpc.state.goal?.status, "complete");
      assert.match(JSON.stringify(rpc.local.requests[1].input), /deferred-marker/);
    }
    assert.deepEqual(rpc.starts, end === "ordinary" ? ["user", "active"] : ["user"]);
    assert.equal(rpc.local.requests.length, end === "ordinary" ? 2 : 1);
    assert.equal(existsSync(path.join(rpc.cwd, "checked")), end === "ordinary");
    rpc.checkClean();
  });
}
