import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findExecutableRoot, probeExecutableRoot } from "../test/exec-shim.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const afterCheck = `    const afterCheck = hardLimit(goal);
    if (afterCheck) return this.limit(at, afterCheck);`;
const complete = `    if (result === "complete") {
      this.state.transition("complete");
      return this.finish(at, "complete");
    }`;
const mutants = [
  {
    id: "M1", file: "src/harness/tools.ts", test: "loop", name: "update_goal rejects false completion",
    from: "if (mechanical(goal)) {",
    to: "if (mechanical(goal) && Boolean(0)) {",
  },
  {
    id: "M2", file: "src/model-layer/wire.ts", test: "wire", name: "OAuth Responses never sends",
    from: "return directRequest(input, mode);",
    to: `const direct = directRequest(input, mode);
      if (route.isOAuth) direct.input.push(updateItem("disabled"));
      return direct;`,
  },
  {
    id: "M3", file: "src/model-layer/wire.ts", test: "wire", name: "Pi WS high → low → persistent → low",
    from: "this.updates = existingUpdates.filter(u => u.beforeRawIndex < rawItems.length);",
    to: "this.updates = existingUpdates.slice(0, 0);",
  },
  {
    id: "M4", file: "src/verify/deliverables.ts", test: "verify", name: "root confinement rejects sibling prefixes",
    from: 'return relative !== ".." && !relative.startsWith(".." + path.sep);',
    to: "return realTarget.startsWith(realCwd);",
  },
  {
    id: "M5", file: "src/harness/loop.ts", test: "loop", name: "wave draft preserves upstream entries",
    from: "details: { source: WAVE_SOURCE, version: 1, snapshot: this.state.snapshot() },",
    to: "details: { source: WAVE_SOURCE, version: 1 },",
  },
  {
    id: "M6", file: "src/harness/payload.ts", test: "loop", name: "30 consecutive single-tool turns",
    from: "goal.maxTurnsPerWave > 0 && goal.turnsInWave >= goal.maxTurnsPerWave",
    to: "goal.turnsInWave >= goal.maxTurnsPerWave",
  },
  {
    id: "M7", file: "src/state/pi-config.ts", test: "loop", name: "auto context rotates exactly at 510000 tokens",
    from: "const compactAt = contextWindow - compaction.reserveTokens;",
    to: "const compactAt = contextWindow;",
  },
  {
    id: "M8", file: "src/masking/mask.ts", test: "masking", name: "top-level shells mask text but preserve structured content",
    from: "return event.structuredContent === undefined ? { content } : { content, structuredContent: event.structuredContent };",
    to: "return { content };",
  },
  {
    id: "M9", file: "src/harness/loop.ts", test: "loop", name: "wall expiry between a complete audit and afterAudit",
    from: `${afterCheck}\n${complete}`,
    to: `${complete}\n${afterCheck}`,
  },
  {
    id: "M10", file: "src/harness/loop.ts", test: "loop", name: "unchanged passing checks never auto-complete",
    from: "result.passed && !hasProvenWorkspaceChange(goal, result)",
    to: "result.passed && !hasProvenWorkspaceChange(goal, result) && Boolean(0)",
  },
  {
    id: "M11", file: "src/state/pi-config.ts", test: "pi-config", name: "virtual reserve divergence is explicit",
    from: "overrideMismatch: mismatch(model, overrides, reserveTokens)",
    to: "overrideMismatch: Boolean(0) ? mismatch(model, overrides, reserveTokens) : null",
  },
  {
    id: "M12", file: "src/harness/loop.ts", test: "loop", name: "durable anchor survives reload and resume",
    from: "const restored = restoreContractAnchor(ctx.sessionManager.getBranch(), goal.id, compaction.id, summaryDigest);",
    to: "const restored = Boolean(0) ? restoreContractAnchor(ctx.sessionManager.getBranch(), goal.id, compaction.id, summaryDigest) : undefined;",
  },
  {
    id: "M13", file: "src/harness/loop.ts", test: "loop", name: "transient HTTP and stream failures enter bounded idle backoff",
    from: `  private retryRateLimit(at: AtBoundary, goal: GoalState): BoundaryResult {
    this.state.transition("usage_limited");`,
    to: `  private retryRateLimit(at: AtBoundary, goal: GoalState): BoundaryResult {
    if ([502, 503, 504].includes(this.lastStatus ?? 0) ||
        /stream ended before a terminal response event/i.test(this.lastTurn?.message.errorMessage ?? "")) {
      return this.block(at, "transient mutant block");
    }
    this.state.transition("usage_limited");`,
  },
  {
    id: "M14", file: "src/harness/loop.ts", test: "loop", name: "successful final update_goal at turn 15",
    from: "if (!this.canDeferWaveForReply(goal, ctx, event)) return true;",
    to: "if (!this.canDeferWaveForReply(goal, ctx, event) || Boolean(1)) return true;",
  },
  {
    id: "M15", file: "src/harness/loop.ts", test: "loop", name: "pending block settles once without running checks",
    from: "const reason = this.consumePendingBlock(goal);",
    to: "const reason = Boolean(0) ? this.consumePendingBlock(goal) : undefined;",
  },
  {
    id: "M16", file: "src/harness/payload.ts", test: "loop",
    name: "auto context rotates at 44 MiB payload bytes even when token usage is unknown",
    from: "lastPayloadBytes !== null && lastPayloadBytes >= AUTO_WAVE_BYTE_THRESHOLD) return true;",
    to: "lastPayloadBytes !== null && lastPayloadBytes >= AUTO_WAVE_BYTE_THRESHOLD && Boolean(0)) return true;",
  },
  {
    id: "M17", file: "src/verify/fingerprint.ts", test: "verify",
    name: "git fingerprint handles 5 MiB binary diffs and partial staging with full OIDs",
    from: 'const flags = ["--raw", "--no-abbrev", "--no-ext-diff", "--no-textconv", "--no-renames", "-z", "--", "."];',
    to: 'const flags = ["--no-ext-diff", "--no-textconv", "--binary", "--", "."];',
  },
  {
    id: "M18", file: "src/model-layer/wire.ts", test: "wire",
    name: "explicit null thinking levels never emit unsupported none or minimal efforts",
    from: `  const map = route.model.thinkingLevelMap;
  if (!map || !Object.hasOwn(map, level)) return level === "off" ? "none" : level;
  const mapped = map[level];
  if (typeof mapped === "string") return mapped;`,
    to: `  const map = route.model.thinkingLevelMap;
  if (!map || !Object.hasOwn(map, level) || map[level] == null) return level === "off" ? "none" : level;
  const mapped = map[level];
  if (typeof mapped === "string") return mapped;`,
  },
  {
    id: "M19", file: "src/state/store.ts", test: "parse",
    name: "restore pauses active goals on resume without charging offline wall time",
    from: 'const paused = reason !== "new" && this.goal?.status === "active";',
    to: 'const paused = reason === "reload" && this.goal?.status === "active";',
  },
  {
    id: "M20", file: "src/state/pi-config.ts", test: "pi-config",
    name: "custom footer opt-out disables only an explicit false setting",
    from: "return !(isRecord(settings) && isRecord(settings.piPersistent) && settings.piPersistent.customFooter === false);",
    to: "return !(isRecord(settings) && isRecord(settings.piPersistent) && settings.piPersistent.customFooter === false && Boolean(0));",
  },
  {
    id: "M21", file: "src/harness/loop.ts", test: "loop",
    name: "custom footer unmounts on wire-ineligible model switch",
    from: "    } else if (!shouldMount && this.customFooterToken !== null) {",
    to: "    } else if (!shouldMount && this.customFooterToken !== null && wireEligible) {",
  },
  {
    id: "M22", file: "src/harness/errors.ts", test: "loop", name: "hard account quotas stop immediately",
    from: "return hardQuotaErrors.some(pattern => pattern.test(text));",
    to: "return Boolean(0) && hardQuotaErrors.some(pattern => pattern.test(text));",
  },
  {
    id: "M23", file: "src/verify/runner.ts", test: "verify", name: "a cached pass is rerun when the post-reuse probe",
    from: "if (stalePass(result)) {",
    to: "if (stalePass(result) && Boolean(0)) {",
  },
  {
    id: "M24", file: "src/state/store.ts", test: "parse", name: "transitions synchronize elapsed seconds",
    from: "goal.timeUsedSeconds = Math.floor(goal.wallPausedAccumMs / 1000);",
    to: "goal.timeUsedSeconds = 0;",
  },
  {
    id: "M25", file: "src/harness/loop.ts", test: "loop", name: "adaptive escalation links a failed completion",
    from: "goal.escalatePersistent !== true",
    to: "goal.escalatePersistent === true",
  },
  {
    id: "M26", file: "src/harness/commands.ts", test: "loop",
    name: "non-TUI repeated /goal reports the actual unfinished status without model turns, prompts, or objective leakage",
    from: '  if (status === "active") {',
    to: '  if (status === "active" || Boolean(1)) {',
  },
  {
    id: "M27", file: "src/harness/commands.ts", test: "loop",
    name: "non-TUI repeated /goal reports the actual unfinished status without model turns, prompts, or objective leakage",
    from: '  if (status === "budget_limited") {',
    to: '  if (status === "budget_limited" && Boolean(0)) {',
  },
];

function copyRepository(dir) {
  const ignored = new Set([".git", ".scratch", "node_modules", "dist-test"]);
  // Copy siblings individually: cpSync rejects a root-to-descendant copy
  // before evaluating its filter when the sandbox is under .scratch.
  for (const entry of readdirSync(root)) {
    if (ignored.has(entry)) continue;
    cpSync(path.join(root, entry), path.join(dir, entry), { recursive: true });
  }
  // Reuse installed peers without downloading packages or writing through a
  // symlink to any source, compiled test or build cache.
  symlinkSync(realpathSync(path.join(root, "node_modules")), path.join(dir, "node_modules"), "dir");
}

function run(cwd, command, args) {
  const result = spawnSync(command, args, {
    cwd, encoding: "utf8", timeout: 600_000, maxBuffer: 8 << 20, env: { ...process.env, NO_COLOR: "1" },
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`${command} terminated by ${result.signal}`);
  return { code: result.status, log: result.stdout + result.stderr };
}

function baseline(dir) {
  const result = run(dir, "npm", ["test"]);
  assert.equal(result.code, 0, result.log);
  const count = result.log.match(/^# tests (\d+)$/m)?.[1];
  assert.ok(Number(count) > 0, result.log);
  assert.match(result.log, /^# fail 0$/m);
  assert.match(result.log, /^# skipped 0$/m);
  assert.match(result.log, /^# cancelled 0$/m);
  assert.match(result.log, new RegExp(`^# pass ${count}$`, "m"));
  console.log(`Baseline: npm test exit 0, ${count}/${count} passed`);
  for (const mutant of mutants) assert.ok(result.log.includes(mutant.name), `Missing test for ${mutant.id}`);
}

function verify(dir, mutant) {
  const { id, file, from, to, test, name } = mutant;
  const target = path.join(dir, file);
  assert.equal(realpathSync(target), target, `Refusing to mutate a symlink: ${file}`);
  const source = readFileSync(target, "utf8");
  assert.equal(source.split(from).length, 2, `${id} needs exactly one edit site in ${file}`);
  try {
    writeFileSync(target, source.replace(from, () => to));
    const compiled = run(dir, process.execPath, [
      "node_modules/typescript/bin/tsc", "--incremental", "--tsBuildInfoFile", "dist-test/mutants.tsbuildinfo",
    ]);
    assert.equal(compiled.code, 0, `${id} must compile\n${compiled.log}`);
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const result = run(dir, process.execPath, [
      "--test", "--test-reporter=tap", `--test-name-pattern=^${escapedName}`, `dist-test/test/${test}.test.js`,
    ]);
    assert.equal(result.code, 1, `${id} survived or could not run\n${result.log}`);
    assert.ok(result.log.includes(`not ok 1 - ${name}`), result.log);
    assert.match(result.log, /ERR_ASSERTION/, result.log);
    assert.match(result.log, /^# fail 1$/m, result.log);
    assert.match(result.log, /^# skipped 0$/m, result.log);
    assert.match(result.log, /^# cancelled 0$/m, result.log);
    console.log(`${id} KILLED: test/${test}.test.ts exit 1 (assertion failed: ${name})`);
  } finally {
    writeFileSync(target, source);
    assert.equal(readFileSync(target, "utf8"), source);
  }
}

function verifyAll(base) {
  const sandbox = mkdtempSync(path.join(realpathSync(base), "pi-persistent-mutants-"));
  try {
    copyRepository(sandbox);
    baseline(sandbox);
    for (const mutant of mutants) verify(sandbox, mutant);
    console.log(`Mutants killed: ${mutants.length}/${mutants.length}`);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

const scratch = path.join(root, ".scratch");
let createdScratch = false;
try {
  const base = findExecutableRoot([os.tmpdir(), path.dirname(root), scratch], candidate => {
    if (candidate === scratch) createdScratch = mkdirSync(scratch, { recursive: true, mode: 0o700 }) !== undefined;
    probeExecutableRoot(candidate);
  });
  if (base === scratch) console.log("Using executable .scratch sandbox");
  verifyAll(base);
} finally {
  if (createdScratch && !readdirSync(scratch).length) rmdirSync(scratch);
}
