import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
type Plan = "text" | "hold" | "reject" | "other-error" | "complete" | "read" | "quota";
type Json = Record<string, unknown>;
interface Body {
  model: string;
  input: Json[];
  tools?: Json[];
  reasoning?: Json;
}

function streamResult(response: ServerResponse, plan: Plan, number: number) {
  const item = plan !== "text"
    ? { type: "function_call", name: plan === "read" ? "read" : "update_goal",
      id: `fc_${number}`, call_id: `call_${number}`, status: "completed",
      arguments: JSON.stringify(plan === "read" ? { path: "evidence.txt" } : { status: "complete" }) }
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
    if (plan === "hold") return;
    if (plan === "quota") {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "rate_limit", message: "Rate limit exceeded" } }));
      return;
    }
    if (plan === "text" || plan === "complete" || plan === "read") return streamResult(res, plan, this.requests.length);
    const value = plan === "reject" ? "disabled" : "medium";
    const error = { code: "invalid_value", param: "reasoning.effort",
      message: `Invalid value: '${value}' for reasoning.effort` };
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error }));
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

  async close() {
    if (this.closed) return;
    this.child.stdin.end();
    try {
      await this.until(() => this.closed, "orderly shutdown", 15_000);
    } finally {
      if (!this.closed) this.child.kill("SIGKILL");
    }
    assert.equal(this.child.exitCode, 0);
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

async function fixture(t: TestContext, direct = false) {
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
    rpc = new Rpc(cwd, env, local, candidate);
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
  rpc = new Rpc(cwd, env, local);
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
  const requests = await rpc.run("/goal --replace --verify true updated", ["text"]);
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
  const goal = await rpc.run("/goal --persistent --verify true check", ["reject", "text"]);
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
  await rpc.until(() => existsSync(pidFile) && readFileSync(pidFile).length > 0, "update_goal verification");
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
  await rpc.until(() => existsSync(pidFile) && readFileSync(pidFile).length > 0, "natural verification");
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
  const rateLimited = await rpc.run("/goal --quota-backoff 1s --verify true first", ["quota"]);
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

test("RPC masks a real read observation and intercepts a false update_goal completion", async t => {
  const rpc = await fixture(t);
  const file = "sample head " + "x".repeat(8000) + " sample tail";
  writeFileSync(path.join(rpc.cwd, "evidence.txt"), file);
  const requests = await rpc.run("/goal --mask-bytes 512 --no-progress 1 --verify false audit",
    ["read", "complete", "text"]);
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
  assert.deepEqual(rpc.state.goal?.recentMaskedLogs, [{ tool: "read", path: log[1], savedBytes: rpc.state.goal?.maskedBytesSaved }]);
  assert.equal(rpc.state.goal?.falseDoneIntercepts, 1);
  assert.equal(rpc.state.goal?.noProgressStreak, 1);
  assert.equal(rpc.state.goal?.status, "blocked");
});
