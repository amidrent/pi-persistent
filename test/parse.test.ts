import assert from "node:assert/strict";
import test from "node:test";
import { parseDuration, parseGoal, parsePersist, parseTokens } from "../src/state/parse.ts";
import {
  activeWallSec, effectiveVerifyDeadlineMs, hardLimit, isValidMaskedLogRef, normalizeMaskedLogRef,
  isValidContractAnchor, remainingWallMs, restoreContractAnchor, restoreFromBranch, SessionState,
} from "../src/state/store.ts";
import { CONTRACT_ANCHOR_TYPE, STATE_TYPE, WAVE_SOURCE } from "../src/types.ts";

function request(text: string) {
  const parsed = parseGoal(text);
  assert.equal(parsed.kind, "create", text);
  return parsed.request;
}

test("inherited commands, status bar and resume overrides", () => {
  assert.deepEqual(parseGoal(" "), { kind: "status" });
  for (const kind of ["status", "pause", "resume", "clear", "wave"]) {
    assert.equal(parseGoal(kind).kind, kind);
    assert.equal(parseGoal(kind + " extra").kind, "error");
  }
  for (const value of ["on", "off", "toggle", ""]) {
    assert.deepEqual(parseGoal(`statusbar ${value}`), { kind: "statusbar", value: value || "toggle" });
  }
  assert.deepEqual(parseGoal("resume --wall 0 --tokens 0 --waves 0"), {
    kind: "resume", limits: { wallBudgetSec: null, tokenBudget: null, maxWaves: 0, wavesDisabled: false },
  });
  assert.deepEqual(parseGoal("resume --no-waves"), { kind: "resume", limits: { wavesDisabled: true } });
  assert.deepEqual(parseGoal("resume --tokens=2.5M --wall 2h"), {
    kind: "resume", limits: { tokenBudget: 2_500_000, wallBudgetSec: 7200 },
  });
});

test("unquoted goal subcommands reject case variants while quoted or dashed objectives remain valid", () => {
  for (const command of ["Status", "PAUSE", "CLEAR", "WAVE", "STATUSBAR on", "RESUME --wall 2h"]) {
    const parsed = parseGoal(command);
    assert.equal(parsed.kind, "error", command);
    assert.match(parsed.error, /Goal subcommands are lowercase/);
  }
  for (const command of ['"Status"', "-- Status"]) {
    assert.equal(parseGoal(command).kind, "create", command);
  }
  assert.equal(parseGoal("status").kind, "status");
  assert.equal(parseGoal("Status task").kind, "error");
  assert.equal(request('"Status"').objective, "Status");
  assert.equal(request("-- Status").objective, "Status");
});

test("wave triggers support automatic context and a conflicting turn-count alias on create and resume", () => {
  for (const flag of ["wave-turns", "max-turns"]) {
    for (const turns of [0, 8, 15, Number.MAX_SAFE_INTEGER]) {
      const args = `--${flag}=${turns} --wave-context AUTO`;
      const config = { maxTurnsPerWave: turns, waveContextPct: "auto" };
      assert.deepEqual(request(args + " task").config, config);
      assert.deepEqual(parseGoal("resume " + args), { kind: "resume", limits: config });
    }
    for (const bad of ["-1", "1.2", "9007199254740992"]) {
      assert.equal(parseGoal(`--${flag} ${bad} task`).kind, "error");
    }
  }
  for (const args of ["--wave-turns 0 --max-turns 1 task", "resume --max-turns 8 --wave-turns 0"]) {
    const parsed = parseGoal(args);
    assert.equal(parsed.kind, "error");
    assert.match(parsed.error, /Duplicate or conflicting/);
  }
  for (const value of ["auto", "1", "85%", "100%"]) {
    const waveContextPct = value === "auto" ? value : parseInt(value, 10);
    assert.deepEqual(parseGoal(`resume --wave-context ${value}`), { kind: "resume", limits: { waveContextPct } });
  }
});

test("full option vocabulary, quoted shell arguments and literal objectives", () => {
  const command = String.raw`--persistent --tokens 1.5k --wall=1.5h --waves 0 --max-turns=8 --wave-context 85%
    --verify "test -s 'a b'" --verify='printf "%s\n" "ok"' --verify-timeout 120s
    --deliverable "a b" --deliverable results --quota-backoff 2m --quota-waits 0
    --mask-bytes 0 --no-progress 4 --replace Fix user's tests`;
  assert.deepEqual(request(command), {
    objective: "Fix user's tests", persistent: true, replace: true,
    config: {
      tokenBudget: 1500, wallBudgetSec: 5400, maxWaves: 0, wavesDisabled: false, maxTurnsPerWave: 8,
      waveContextPct: 85, verifyCmds: ["test -s 'a b'", 'printf "%s\\n" "ok"'], verifyTimeoutSec: 120,
      deliverables: ["a b", "results"], quotaBackoffSec: 120, maxQuotaWaits: 0, maskBytes: 0, maxNoProgress: 4,
    },
  });
  assert.equal(request("-- --no-such-flag").objective, "--no-such-flag");
  assert.equal(request('"pause"').objective, "pause");
  assert.equal(request("fix --tokens 40 K tests").config.tokenBudget, 40_000);
  assert.deepEqual(request("--no-persistent --no-waves a"), {
    objective: "a", persistent: false, config: { wavesDisabled: true },
  });
});

test("verify-all is an optional creation flag, preserved and validated on goal restore", () => {
  for (const args of ["--verify-all=1 work", "--verify-all --verify-all work", "resume --verify-all"]) {
    assert.equal(parseGoal(args).kind, "error", args);
  }
  const state = new SessionState();
  const legacy = state.create(request("--verify false task"));
  assert.equal(Object.hasOwn(legacy, "verifyAll"), false);
  assert.deepEqual(restoreFromBranch({ getBranch: () => [state.draft()] }), state.data);
  const parsed = request("--verify false --verify-all --verify true task");
  assert.deepEqual(parsed.config, { verifyAll: true, verifyCmds: ["false", "true"] });
  const goal = state.create(parsed);
  assert.equal(goal.verifyAll, true);
  assert.deepEqual(restoreFromBranch({ getBranch: () => [state.draft()] }), state.data);
  const data = { ...state.data, goal: { ...goal, verifyAll: "true" } };
  assert.equal(restoreFromBranch({ getBranch: () => [{ ...state.draft(), data }] }), undefined);
});

test("invalid flags, durations, paths and empty commands fail without throwing", () => {
  const invalid = [
    "--tokens 0", "--tokens -4", "--tokens 1e9", "--wall -1", "--wall 1z", "--waves -1", "--mask-bytes -1",
    "--wave-context 0", "--wave-context 101", "--wave-context -1", "--wave-context 1.5%", "--wave-context auto%",
    "--wave-context other", "--no-progress 0", "--quota-waits -1",
    "--verify-timeout 0", "--quota-backoff 0", "--verify '  '", "--verify --replace", "--replace=x",
    "--no-waves --waves 3", "--no-persistent --persistent", "--deliverable ../a", "--deliverable /tmp",
    "--deliverable ' '", "--deliverable .", "--deliverable a/../b", "--deliverable a\0b", "--nope",
  ];
  for (const v of invalid) assert.equal(parseGoal(v + " fix").kind, "error", v);
  for (const v of ["--verify", "--persistent", "statusbar bad", 'test "abc', "resume --verify ok"]) {
    assert.equal(parseGoal(v).kind, "error", v);
  }
  assert.equal(parseTokens("2.3M"), 2_300_000);
  assert.equal(parseTokens("9".repeat(600)), undefined);
  assert.equal(parseDuration("1d"), 86400);
  assert.equal(parseDuration("90d"), 7_776_000);
  assert.equal(parseDuration("999999999999d"), undefined);
  assert.equal(parseDuration("0"), undefined);
});

test("persist toggles and accepts only well-formed wire and deadline controls", () => {
  for (const name of ["", "status", "on", "off"]) assert.equal(parsePersist(name).kind, name || "toggle");
  for (const mode of ["auto", "experimental", "disabled"]) {
    assert.deepEqual(parsePersist("wire " + mode), { kind: "wire", mode });
  }
  assert.deepEqual(parsePersist("deadline 12h"), { kind: "deadline", seconds: 43200 });
  for (const bad of ["toggle", "off now", "wire on", "deadline", "deadline 0", "deadline 1h extra"]) {
    assert.equal(parsePersist(bad).kind, "error");
  }
});

test("adaptive reasoning is opt-in, mutually exclusive and compatible with version-1 snapshots", () => {
  for (const flag of ["persistent", "no-persistent", "escalate-persistent"]) {
    for (const flags of [`--escalate-persistent --${flag}`, `--${flag} --escalate-persistent`]) {
      assert.equal(parseGoal(flags + " work").kind, "error", flags);
    }
  }
  assert.equal(parseGoal("--escalate-persistent=true work").kind, "error");
  assert.equal(parseGoal("resume --escalate-persistent").kind, "error");
  const adaptive = request("--escalate-persistent work");
  assert.deepEqual(adaptive, { objective: "work", config: {}, escalatePersistent: true });
  const state = new SessionState();
  for (const req of [request("plain"), { objective: "plain", config: { escalatePersistent: false } }]) {
    const goal = state.create(req);
    state.setPersistent(null);
    assert.equal(Object.hasOwn(goal, "escalatePersistent"), false);
    assert.deepEqual(restoreFromBranch({ getBranch: () => [state.draft()] }), state.data);
  }
  for (const req of [adaptive, { objective: "work", config: { escalatePersistent: true } }]) {
    const goal = state.create(req);
    assert.equal(goal.escalatePersistent, true);
    assert.equal(state.persistent.enabled, false);
    assert.deepEqual(restoreFromBranch({ getBranch: () => [state.draft()] }), state.data);
    state.setPersistent(null);
    assert.equal(goal.escalatePersistent, false);
    assert.deepEqual(restoreFromBranch({ getBranch: () => [state.draft()] }), state.data);
    const invalid = { ...state.data, goal: { ...goal, escalatePersistent: "false" } };
    assert.equal(restoreFromBranch({ getBranch: () => [{ ...state.draft(), data: invalid }] }), undefined);
  }
});

test("goal ownership transfers to manual and survives clear, replacement or completion", () => {
  const state = new SessionState();
  const goal = state.create(request("--persistent test"));
  assert.equal(goal.persistentLinked, true);
  assert.equal(state.persistent.origin, "goal");
  state.setPersistent("manual");
  assert.equal(goal.persistentLinked, false);
  state.transition("complete");
  assert.equal(state.persistent.enabled, true);
  state.create(request("--persistent new"));
  state.clear();
  assert.equal(state.persistent.enabled, true);
  state.setPersistent(null);
  state.create(request("--persistent before"));
  state.create(request("after"));
  assert.equal(state.persistent.enabled, false);
  state.create(request("--persistent another"));
  state.transition("complete");
  assert.equal(state.persistent.origin, null);
  state.create(request("--persistent last"));
  state.clear();
  assert.equal(state.persistent.enabled, false);
});

test("checkpoint snapshot recovery accepts legacy missing notes and nullable text but rejects other values", () => {
  const state = new SessionState();
  const goal = state.create(request("work"));
  const legacy = state.draft();
  assert.equal(Object.hasOwn(goal, "handoffNote"), false);
  assert.deepEqual(restoreFromBranch({ getBranch: () => [legacy] }), state.data);
  for (const note of [null, "proved A; test B next"]) {
    goal.handoffNote = note;
    const saved = state.draft();
    assert.deepEqual(restoreFromBranch({ getBranch: () => [saved] }), state.data);
    for (const invalid of [42, false, {}, ["text"]]) {
      const data = { ...state.data, goal: { ...goal, handoffNote: invalid } };
      assert.deepEqual(restoreFromBranch({ getBranch: () => [legacy, { ...saved, data }] }), legacy.data);
    }
  }
});

test("anchor recovery requires exact own fields and the latest matching branch identity", () => {
  const data = { version: 1, goalId: "g", compactionId: "c", digest: "d", content: "я🛠".repeat(17000) };
  const custom = { type: "custom", customType: CONTRACT_ANCHOR_TYPE, data };
  const bad: unknown[] = [null, {}, [], { ...data, version: 2 }, { ...data, extra: 1 }, { ...data, [Symbol()]: true }];
  for (const key of ["goalId", "compactionId", "digest", "content"]) {
    for (const value of [undefined, "", 3, "bad\0text"]) bad.push({ ...data, [key]: value });
    const missing = { ...data };
    Reflect.deleteProperty(missing, key);
    bad.push(missing, Object.assign(Object.create(data), missing, { other: "untrusted" }));
  }
  assert.ok(isValidContractAnchor(data));
  bad.forEach(value => assert.equal(isValidContractAnchor(value), false));
  const stale = [null, { ...custom, type: "custom_message" }, { ...custom, customType: STATE_TYPE },
    ...bad.map(data => ({ ...custom, data })), ...["goalId", "compactionId", "digest"].map(key =>
      ({ ...custom, data: { ...data, [key]: "other", content: "stale" } }))];
  assert.equal(restoreContractAnchor(stale, "g", "c", "d"), undefined);
  const branch = [{ ...custom, data: { ...data, content: "older" } }, custom, ...stale];
  assert.deepEqual(restoreContractAnchor(branch, "g", "c", "d"), data);
  assert.equal(restoreFromBranch({ getBranch: () => branch }), undefined);
});

test("branch scan skips malformed JSONL entries and recovers a wave without a custom write", () => {
  const state = new SessionState();
  const first = state.draft();
  const goal = state.create(request("--persistent --wall 2h test"));
  goal.currentWave++;
  const wave = { type: "compaction", details: { source: WAVE_SOURCE, version: 1, snapshot: state.snapshot() } };
  const entries: unknown[] = [first, wave, null, "{", { type: "custom", customType: STATE_TYPE, data: {} },
    { ...first, data: { ...state.snapshot(), goal: { ...goal, verifyCmds: [null] } } },
    { ...first, data: { ...state.snapshot(), version: 2 } }];
  assert.deepEqual(restoreFromBranch({ getBranch: () => entries }), state.data);
  state.clear();
  entries.push(state.draft());
  assert.equal(restoreFromBranch({ getBranch: () => entries })?.goal, null);
  assert.equal(restoreFromBranch({ getBranch: () => [false, {}] }), undefined);
});

test("version 1 restores both new defaults and legacy wave limits without sharing masked log pointers", () => {
  const state = new SessionState();
  const goal = state.create(request("work"));
  const restore = () => restoreFromBranch({ getBranch: () => [state.draft()] })?.goal;
  assert.deepEqual(restore(), goal);
  goal.maxTurnsPerWave = 15;
  goal.waveContextPct = 75;
  delete goal.recentMaskedLogs;
  assert.deepEqual(restore(), { ...goal, recentMaskedLogs: [] });
  assert.equal(goal.recentMaskedLogs, undefined);
  const log = { tool: "t".repeat(64), path: "p".repeat(512), savedBytes: 0 };
  assert.deepEqual(normalizeMaskedLogRef(log), log);
  assert.notEqual(normalizeMaskedLogRef(log), log);
  goal.recentMaskedLogs = [log];
  const restored = restore();
  assert.deepEqual(restored?.recentMaskedLogs, [log]);
  assert.notEqual(restored?.recentMaskedLogs?.[0], log);
  for (const invalid of [null, {}, { ...log, extra: "do not restore" }, { ...log, path: "p".repeat(513) },
    { ...log, path: "" }, { ...log, path: "bad\npath" }, { ...log, tool: "t".repeat(65) }, { ...log, tool: "" },
    { ...log, tool: "bad\x7f" }, { ...log, savedBytes: -1 }, { ...log, savedBytes: 0.5 }, { ...log, savedBytes: 2 ** 53 }]) {
    assert.equal(isValidMaskedLogRef(invalid), false);
    assert.equal(normalizeMaskedLogRef(invalid), undefined);
    Object.assign(goal, { recentMaskedLogs: [invalid] });
    assert.equal(restore(), undefined);
  }
  goal.recentMaskedLogs = Array(6).fill(log);
  assert.equal(restore(), undefined);
  goal.recentMaskedLogs = [];
  for (const bad of [{ maxTurnsPerWave: -1 }, { maxTurnsPerWave: 0, waveContextPct: 0 }, { waveContextPct: 101 },
    { waveContextPct: "AUTO" }]) {
    Object.assign(goal, bad);
    assert.equal(restore(), undefined);
  }
});

test("version 1 validates baseline pairs, normalizes absent fields and still requires nullable fields", () => {
  const state = new SessionState();
  const goal = state.create(request("--verify true work"), 0, { state: "captured", fp: "original" });
  const restore = (patch: Record<string, unknown>) => {
    const data = { ...state.snapshot(), goal: { ...goal, ...patch } };
    return restoreFromBranch({ getBranch: () => [{ type: "custom", customType: STATE_TYPE, data }] })?.goal;
  };
  assert.deepEqual(restore({}), goal);
  for (const initialWorkspaceFp of [undefined, null]) {
    const legacy = restore({ initialWorkspaceFp, initialWorkspaceFpState: undefined, recentMaskedLogs: undefined });
    assert.deepEqual(legacy, { ...goal, initialWorkspaceFp: null, initialWorkspaceFpState: "legacy" });
  }
  for (const [initialWorkspaceFpState, initialWorkspaceFp] of [
    [undefined, "stray"], ["captured", undefined], ["captured", null], ["incomplete", "stray"],
    ["legacy", "stray"], ["legacy", undefined], ["incomplete", undefined], ["unknown", null], [null, null],
    ...[0, {}, [], true].flatMap(value => [["captured", value], [value, null]]),
  ]) {
    assert.equal(restore({ initialWorkspaceFpState, initialWorkspaceFp }), undefined);
  }
  for (const key of ["lastWorkspaceFp", "completedAt", "tokenBudget", "wallBudgetSec", "verifiedCompleteGen"]) {
    assert.equal(restore({ [key]: undefined }), undefined, key);
  }
  assert.equal(goal.initialWorkspaceFp, "original");
});

test("transitions synchronize elapsed seconds across pauses and every stopping status", () => {
  for (const status of ["paused", "blocked", "usage_limited", "budget_limited", "complete"] as const) {
    const state = new SessionState();
    const goal = state.create(request("task"), 1000);
    state.transition("paused", 2750);
    assert.equal(goal.timeUsedSeconds, 1);
    assert.equal(state.resume({}, 100_000), undefined);
    assert.equal(goal.timeUsedSeconds, 1);
    state.transition(status, 102_249);
    assert.equal(goal.wallPausedAccumMs, 3999);
    assert.equal(goal.timeUsedSeconds, 3, status);
    assert.equal(restoreFromBranch({ getBranch: () => [state.draft()] })?.goal?.timeUsedSeconds, 3, status);
  }
});

test("wall deadlines include active milliseconds across pauses and never extend the verifier timeout", () => {
  const state = new SessionState();
  const goal = state.create(request("--verify-timeout 2s work"), 1000);
  assert.equal(remainingWallMs(goal, 1250), null);
  assert.equal(effectiveVerifyDeadlineMs(goal, 1250), 3250);
  goal.wallBudgetSec = 3;
  state.transition("paused", 2751);
  assert.equal(goal.timeUsedSeconds, 1);
  assert.equal(remainingWallMs(goal, 10_000), 1249);
  assert.equal(state.resume({}, 10_000), undefined);
  assert.equal(effectiveVerifyDeadlineMs(goal, 11_000), 11_249);
  assert.equal(hardLimit(goal, 11_248), undefined);
  assert.equal(hardLimit(goal, 11_249), "wall");
  assert.equal(remainingWallMs(goal, 12_000), 0);
  goal.tokensUsed = goal.tokenBudget = 10;
  assert.equal(hardLimit(goal, 12_000), "tokens");
});

test("restore pauses active goals on resume without charging offline wall time", () => {
  for (const reason of ["startup", "resume", "fork", "tree"] as const) {
    const state = new SessionState();
    const original = state.create(request("--wall 2h work"), 1000);
    original.updatedAt = 61_000;
    const saved = state.draft();
    const branch = { getBranch: () => [saved] };
    const before = state.goalGeneration;
    const restored = state.restore(branch, reason, 14_461_000);
    assert.equal(restored.paused, true, reason);
    assert.equal(state.goal?.id, original.id);
    assert.equal(state.goal?.status, "paused");
    assert.ok(state.goalGeneration > before);
    assert.equal(activeWallSec(state.goal!, 14_461_000), 60, reason);
    assert.equal(state.goal?.wallPausedAccumMs, 60_000);
    assert.equal(state.goal?.timeUsedSeconds, 60);
    assert.equal(state.goal?.updatedAt, 14_461_000);
    assert.equal(state.goal?.wallStartedAt, 14_461_000);
    const resumeGeneration = state.goalGeneration;
    assert.equal(state.resume({}, 14_462_000), undefined);
    assert.equal(state.goal?.status, "active");
    assert.ok(state.goalGeneration > resumeGeneration);
    assert.equal(activeWallSec(state.goal!, 14_462_000), 60);
  }
  const reload = new SessionState();
  const live = reload.create(request("work"), 1000);
  assert.equal(reload.restore({ getBranch: () => [reload.draft()] }, "reload", 4000).paused, true);
  assert.equal(reload.goal?.id, live.id);
  assert.equal(reload.goal?.status, "paused");
  assert.equal(activeWallSec(reload.goal!, 10_000), 3);
  assert.equal(reload.resume({}, 11_000), undefined);
  assert.equal(activeWallSec(reload.goal!, 12_000), 4);
  const skew = new SessionState();
  const backwards = skew.create(request("work"), 1000);
  assert.equal(skew.restore({ getBranch: () => [skew.draft()] }, "resume", 500).paused, true);
  assert.equal(skew.goal?.id, backwards.id);
  assert.equal(activeWallSec(skew.goal!, 400), 0);
  assert.ok(skew.goal!.wallPausedAccumMs >= 0);
  const fresh = new SessionState();
  fresh.create(request("work"), 1000);
  fresh.restore({ getBranch: () => [] }, "new");
  assert.equal(fresh.goal, null);
  fresh.restore({ getBranch: () => [] }, "tree");
  assert.equal(fresh.goal, null);
});


test("resume protects each exhausted dimension and defaults allow overnight work", () => {
  const state = new SessionState();
  const goal = state.create(request("task"), 0);
  assert.equal(goal.wallBudgetSec, null);
  assert.equal(goal.maxTurnsPerWave, 0);
  assert.equal(goal.maxWaves, 10);
  assert.equal(goal.waveContextPct, "auto");
  assert.deepEqual(goal.recentMaskedLogs, []);
  const changes = parseGoal("resume --wave-turns 15 --wave-context 75");
  assert.equal(changes.kind, "resume");
  assert.equal(goal.maxQuotaWaits, 3);
  assert.equal(goal.quotaBackoffSec, 60);
  goal.tokensUsed = goal.tokenBudget = 200;
  goal.budgetExceededReason = "tokens";
  state.transition("budget_limited", 1000);
  assert.match(state.resume({ maxWaves: 20 })!, /tokens/);
  assert.match(state.resume(changes.limits)!, /tokens/);
  assert.equal(goal.maxTurnsPerWave, 0);
  assert.equal(state.resume({ ...changes.limits, tokenBudget: 201 }, 2000), undefined);
  assert.equal(goal.maxTurnsPerWave, 15);
  assert.equal(goal.waveContextPct, 75);
  goal.wallBudgetSec = 2;
  goal.budgetExceededReason = "wall";
  state.transition("budget_limited", 3000);
  assert.match(state.resume({ tokenBudget: 400, maxTurnsPerWave: 0 })!, /wall/);
  assert.equal(state.resume({ wallBudgetSec: null }), undefined);
  goal.currentWave = 10;
  goal.budgetExceededReason = "max_waves";
  state.transition("budget_limited");
  assert.match(state.resume({ maxWaves: 10, waveContextPct: "auto", maxTurnsPerWave: 0 })!, /waves/);
  assert.equal(state.resume({ wavesDisabled: true }), undefined);
});
