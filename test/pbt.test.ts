import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GoalLoop } from "../src/harness/loop.ts";
import { parseDuration, parseGoal, parsePersist, parseTokens, validDeliverablePath } from "../src/state/parse.ts";
import { restoreFromBranch, SessionState } from "../src/state/store.ts";
import { checkDeliverables, insideWorkspace } from "../src/verify/deliverables.ts";
import { errorHash, normalizeErrorTail } from "../src/verify/normalize.ts";

const SEED = 0x5EED1234;
function random() {
  let state = SEED;
  return (bound: number): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % bound;
  };
}

test("seed 0x5EED1234 — round-trip budgets, quoted arguments and parser totality", () => {
  const next = random();
  const alphabet = Array.from(" -/\\'\"\0\t=xyzABC012389🌐");
  for (let i = 0; i < 1500; i++) {
    const tokens = next(1_000_000) + 1;
    const minutes = next(1440) + 1;
    const waves = next(300);
    const parsed = parseGoal(`--tokens=${tokens}k --waves ${waves} --wall ${minutes}m --verify "echo ${i}" task ${i}`);
    assert.equal(parsed.kind, "create");
    assert.equal(parsed.request.config.tokenBudget, tokens * 1000);
    assert.equal(parsed.request.config.maxWaves, waves);
    assert.equal(parsed.request.config.wallBudgetSec, minutes * 60);
    assert.deepEqual(parsed.request.config.verifyCmds, [`echo ${i}`]);
    assert.equal(parseTokens("-" + tokens), undefined);
    assert.equal(parseDuration("-" + minutes + "m"), undefined);
    const noise = Array.from({ length: next(128) }, () => alphabet[next(alphabet.length)]).join("");
    assert.ok(parseGoal(noise).kind);
    assert.ok(parsePersist(noise).kind);
  }
});

test("seed 0x5EED1234 — wave triggers and bounded log pointers round-trip through version 1 snapshots", () => {
  const next = random();
  const state = new SessionState();
  for (let i = 0; i < 400; i++) {
    const turns = next(20);
    const context = next(2) ? next(100) + 1 : "auto";
    const flag = next(2) ? "max-turns" : "wave-turns";
    const parsed = parseGoal(`--${flag} ${turns} --wave-context ${context} task`);
    assert.equal(parsed.kind, "create");
    const goal = state.create(parsed.request);
    assert.equal(goal.maxTurnsPerWave, turns);
    assert.equal(goal.waveContextPct, context);
    goal.recentMaskedLogs = Array.from({ length: next(6) }, (_, j) => ({
      tool: "t".repeat(next(64) + 1), path: j + "x".repeat(next(512)), savedBytes: next(100000),
    }));
    const read = () => restoreFromBranch({ getBranch: () => [JSON.parse(JSON.stringify(state.draft()))] });
    assert.deepEqual(read(), state.data);
    goal.recentMaskedLogs.push({ tool: "tool", path: "x".repeat(513 + next(32)), savedBytes: 0 });
    assert.equal(read(), undefined);
  }
});

test("seed 0x5EED1234 — initial baselines survive version 1 JSON round trips and resume", () => {
  const next = random();
  const state = new SessionState();
  for (let i = 0; i < 300; i++) {
    const kind = (["captured", "incomplete", "legacy"] as const)[next(3)];
    const fp = next(2 ** 31).toString(16).padStart(64, "0");
    const baseline = kind === "captured" ? { state: kind, fp } : { state: kind, fp: null };
    state.create({ objective: "check", config: { verifyCmds: ["true"] } }, 0, baseline);
    state.transition("paused", 1);
    const entry = JSON.parse(JSON.stringify(state.draft()));
    if (kind === "legacy") {
      delete entry.data.goal.initialWorkspaceFp;
      delete entry.data.goal.initialWorkspaceFpState;
    }
    const branch = { getBranch: () => [entry] };
    assert.deepEqual(restoreFromBranch(branch), state.data);
    state.restore(branch, "tree", 2);
    assert.equal(state.resume({}, 3), undefined);
    assert.equal(state.goal?.initialWorkspaceFpState, kind);
    assert.equal(state.goal?.initialWorkspaceFp, baseline.fp);
    entry.data.goal.initialWorkspaceFp = kind === "captured" ? null : fp;
    assert.equal(restoreFromBranch(branch), undefined);
  }
});

test("seed 0x5EED1234 — confinement is component-based for arbitrary sibling prefixes and link targets", async t => {
  const next = random();
  const parent = mkdtempSync(path.join(os.tmpdir(), "paths-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const cwd = path.join(parent, "project");
  mkdirSync(cwd);
  for (let i = 0; i < 100; i++) {
    const part = `file-${i}-${next(999999)}`;
    const sibling = cwd + "-" + part;
    assert.equal(insideWorkspace(cwd, path.join(cwd, ".." + part)), true);
    assert.equal(insideWorkspace(cwd, sibling), false);
    for (const bad of ["../" + part, path.resolve(part), part + "/../x", part + "\0x", "C:\\" + part]) {
      assert.equal(validDeliverablePath(bad), false);
    }
    writeFileSync(sibling, part);
    symlinkSync(sibling, path.join(cwd, part));
    assert.equal((await checkDeliverables(cwd, [part])).length, 1);
    writeFileSync(path.join(cwd, "real-" + part), part);
    assert.deepEqual(await checkDeliverables(cwd, ["real-" + part]), []);
  }
});

test("seed 0x5EED1234 — normalized ErrorHash is stable across noise and sensitive to exit and workspace", () => {
  const next = random();
  for (let i = 0; i < 1000; i++) {
    const address = next(2 ** 31).toString(16).padStart(8, "0");
    const hour = String(next(24)).padStart(2, "0");
    const noisy = `\x1b[${next(10) + 30}merror\x1b[0m 2026-11-15T${hour}:33:20Z ${next(1000)}ms 0x${address}`;
    const tail = normalizeErrorTail(noisy);
    assert.equal(tail, "error <TIME> <DUR> <HEX>");
    assert.equal(normalizeErrorTail(tail), tail);
    const code = next(250);
    const fp = String(next(100000));
    const hash = errorHash(fp, code, tail);
    assert.equal(hash.length, 64);
    assert.notEqual(hash, errorHash(fp + "x", code, tail));
    assert.notEqual(hash, errorHash(fp, code + 1, tail));
  }
});

function mutateState(state: SessionState, action: number, index: number, snapshot: unknown): void {
  if (action === 0) state.clear();
  else if (action === 1) state.restore({ getBranch: () => [snapshot] }, "tree");
  else if (action === 2 && state.goal?.status === "active") state.transition("paused");
  else if (action === 3 && state.goal?.status === "paused") state.resume({});
  else state.create({ objective: `task-${index}`, persistent: action % 2 === 0, config: {} });
}

test("seed 0x5EED1234 — generations advance through branch changes and ownership stays consistent", () => {
  const next = random();
  const state = new SessionState();
  const saved: unknown[] = [];
  for (let i = 0; i < 800; i++) {
    const previous = state.goalGeneration;
    mutateState(state, next(6), i, saved[next(saved.length || 1)]);
    if (next(4) === 0) state.setPersistent(next(2) ? "manual" : null);
    assert.ok(state.goalGeneration > previous);
    assert.equal(state.persistent.origin === "goal", !!state.goal?.persistentLinked);
    assert.equal(state.persistent.enabled, state.persistent.origin !== null);
    if (state.goal) assert.equal(state.goal.generation, state.goalGeneration);
    saved.push(state.draft());
  }
});

test("seed 0x5EED1234 — terminal goals are quiescent on arbitrary later ordinary turns", async () => {
  const next = random();
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const loop = new GoalLoop({
    on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(name, handler),
  } as unknown as ExtensionAPI);
  loop.register();
  const ctx = {} as ExtensionContext;
  const statuses = ["complete", "blocked", "paused", "usage_limited", "budget_limited"] as const;
  for (let i = 0; i < 400; i++) {
    loop.state.create({ objective: "test", config: {} });
    loop.state.transition(statuses[next(statuses.length)]);
    const before = loop.state.snapshot();
    for (const name of ["turn_start", "tool_call", "turn_end", "agent_before_settle", "agent_settled"]) {
      const event = { type: name, outcome: "completed", aborted: !!next(2), message: { role: "assistant" } };
      assert.equal(await handlers.get(name)!(event, ctx), undefined);
    }
    assert.deepEqual(loop.state.snapshot(), before);
  }
});
