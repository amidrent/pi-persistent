import assert from "node:assert/strict";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { maskText, maskToolResult, pruneOldMaskedLogs } from "../src/masking/mask.ts";
import { restoreFromBranch, SessionState } from "../src/state/store.ts";

function fixture(t: TestContext) {
  const original = process.env.TMPDIR;
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mask-")));
  const cwd = path.join(tmp, "project");
  const sessionId = "session-a";
  mkdirSync(cwd);
  process.env.TMPDIR = tmp;
  t.after(() => {
    if (original == null) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
    rmSync(tmp, { recursive: true, force: true });
  });
  const ctx = { cwd, sessionManager: { getSessionId: () => sessionId } } as ExtensionContext;
  return { tmp, cwd, sessionId, ctx };
}

test("pruning removes only expired private sessions, never following links or touching a single fresh file", t => {
  const { tmp, cwd } = fixture(t);
  const location = { cwd, sessionId: "../current" };
  const current = maskText("x".repeat(2000), 512, location)!.logPath!;
  const rootDir = path.join(tmp, "pi-persistent-logs");
  const now = 1_700_000_000_000;
  const cutoff = new Date(now - 7 * 86_400_000);
  const old = new Date(cutoff.getTime() - 1000);
  const age = (file: string) => utimesSync(file, old, old);
  age(current);
  age(path.dirname(current));
  const outside = path.join(tmp, "outside");
  mkdirSync(outside);
  age(outside);
  symlinkSync(outside, path.join(rootDir, "link"));
  writeFileSync(path.join(rootDir, "loose.log"), "data");
  for (const id of ["expired", "fresh", "nested", "unsafe", "redirected", "boundary"]) {
    const dir = path.join(rootDir, id);
    mkdirSync(dir, { mode: 0o700 });
    const file = path.join(dir, "old.log");
    writeFileSync(file, "old");
    age(file);
    if (id === "fresh") {
      const newer = path.join(dir, "newer.log");
      writeFileSync(newer, "fresh");
      utimesSync(newer, cutoff, cutoff);
    }
    if (id === "unsafe") chmodSync(dir, 0o722);
    if (id === "nested") mkdirSync(path.join(dir, "other"));
    if (id === "redirected") symlinkSync(current, path.join(dir, "redirect"));
    if (id === "boundary") utimesSync(dir, cutoff, cutoff);
    else age(dir);
  }
  const before = readdirSync(rootDir);
  assert.equal(pruneOldMaskedLogs(location, { rootDir, now }), 1);
  assert.deepEqual(readdirSync(rootDir), before.filter(name => name !== "expired"));
  assert.equal(pruneOldMaskedLogs(location, { rootDir, now }), 0);
  assert.ok(existsSync(current) && existsSync(outside));
  assert.ok(existsSync(path.join(rootDir, "fresh", "old.log")));
});

test("pruning resolves an aliased temporary parent but still rejects workspace aliases and root links", t => {
  const location = fixture(t);
  const alias = path.join(location.tmp, "alias");
  const parent = path.join(location.tmp, "actual");
  mkdirSync(parent);
  symlinkSync(parent, alias);
  const rootDir = path.join(alias, "logs");
  const old = path.join(parent, "logs", "expired");
  mkdirSync(old, { recursive: true, mode: 0o700 });
  utimesSync(old, 1, 1);
  const rootLink = path.join(alias, "redirect");
  symlinkSync(rootDir, rootLink);
  assert.equal(pruneOldMaskedLogs(location, { rootDir: rootLink }), 0);
  assert.equal(pruneOldMaskedLogs({ ...location, cwd: parent }, { rootDir }), 0);
  assert.ok(existsSync(old));
  assert.equal(pruneOldMaskedLogs(location, { rootDir }), 1);
  assert.ok(!existsSync(old));
});

test("pruning fails closed on missing, redirected, writable, foreign or in-workspace roots", t => {
  const location = fixture(t);
  const rootDir = path.join(location.tmp, "logs");
  const opts = { rootDir, maxAgeMs: 1000, now: Date.now() + 10_000 };
  assert.equal(pruneOldMaskedLogs(location, opts), 0);
  const dir = path.join(rootDir, "other");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const link = path.join(location.tmp, "redirect");
  symlinkSync(rootDir, link);
  assert.equal(pruneOldMaskedLogs(location, { ...opts, rootDir: link }), 0);
  assert.equal(pruneOldMaskedLogs({ ...location, cwd: location.tmp }, opts), 0);
  chmodSync(rootDir, 0o770);
  assert.equal(pruneOldMaskedLogs(location, opts), 0);
  chmodSync(rootDir, 0o700);
  if (process.getuid) {
    const uid = process.getuid();
    const mock = t.mock.method(process as { getuid(): number }, "getuid", () => uid + 1);
    assert.equal(pruneOldMaskedLogs(location, opts), 0);
    mock.mock.mockImplementationOnce(() => uid);
    assert.equal(pruneOldMaskedLogs(location, opts), 0);
    mock.mock.restore();
  }
  assert.ok(existsSync(dir));
  assert.equal(pruneOldMaskedLogs(location, opts), 1);
});

test("idle, paused, small and explicitly unmasked outputs do no I/O", t => {
  const location = fixture(t);
  const state = new SessionState();
  const event = { content: [{ type: "text" as const, text: "x".repeat(8000) }] };
  assert.equal(maskToolResult(event, location.ctx, null), undefined);
  const goal = state.create({ objective: "work", config: { maskBytes: 0 } });
  assert.equal(maskToolResult(event, location.ctx, goal), undefined);
  goal.maskBytes = 8000;
  assert.equal(maskToolResult(event, location.ctx, goal), undefined);
  state.transition("paused");
  goal.maskBytes = 500;
  assert.equal(maskToolResult(event, location.ctx, goal), undefined);
  assert.deepEqual(readdirSync(location.tmp), ["project"]);
  assert.equal(goal.maskedToolOutputs, 0);
  assert.deepEqual(goal.recentMaskedLogs, []);
});

test("nested, read and non-shell structured results bypass masking before any log access", t => {
  const { tmp, ctx } = fixture(t);
  const goal = new SessionState().create({ objective: "work", config: { maskBytes: 512 } });
  const before = structuredClone(goal);
  const content = [{ type: "text" as const, text: "x".repeat(9000) }];
  const access = t.mock.method(ctx.sessionManager, "getSessionId");
  for (const fields of [
    { toolName: "read" }, { toolName: "bash", parentToolCallId: "parent" },
    { toolName: "grep", parentToolCallId: "" },
    ...[{ ok: true }, null, false, 0].map(structuredContent => ({ toolName: "custom", structuredContent })),
  ]) {
    assert.equal(maskToolResult({ content, ...fields }, ctx, goal), undefined);
  }
  assert.equal(access.mock.callCount(), 0);
  assert.deepEqual(readdirSync(tmp), ["project"]);
  assert.deepEqual(goal, before);
});

test("top-level shells mask text but preserve structured content and never re-mask log reads", t => {
  const { ctx } = fixture(t);
  for (const toolName of ["bash", "powershell"]) {
    const goal = new SessionState().create({ objective: "work", config: { maskBytes: 512 } });
    const output = "line of output\n".repeat(700);
    const content = [{ type: "text" as const, text: output }];
    const structuredContent = { output, exit_code: 0, truncated: false, wall_time_seconds: 0.1 };
    const masked = maskToolResult({ toolName, content, structuredContent }, ctx, goal);
    assert.equal(masked?.structuredContent, structuredContent);
    const part = masked?.content?.[0];
    assert.equal(part?.type, "text");
    assert.ok(Buffer.byteLength(part.text) <= 512);
    const savedBytes = Buffer.byteLength(output) - Buffer.byteLength(part.text);
    assert.equal(goal.maskedToolOutputs, 1);
    assert.equal(goal.maskedBytesSaved, savedBytes);
    const file = goal.recentMaskedLogs![0].path;
    assert.ok(part.text.includes(file));
    assert.deepEqual(goal.recentMaskedLogs, [{ tool: toolName, path: file, savedBytes }]);
    const text = readFileSync(file, "utf8");
    assert.equal(text, output);
    const logs = readdirSync(path.dirname(file));
    const before = structuredClone(goal);
    assert.equal(maskToolResult({ toolName: "read", content: [{ type: "text", text }] }, ctx, goal), undefined);
    assert.deepEqual(readdirSync(path.dirname(file)), logs);
    assert.deepEqual(goal, before);
  }
});

test("masked pointers use printable names, move repeated paths to the end and keep the five newest", t => {
  const location = fixture(t);
  const state = new SessionState();
  const goal = state.create({ objective: "work", config: { maskBytes: 512 } });
  const content = [{ type: "text" as const, text: "x".repeat(8000) }];
  const ids = Array.from({ length: 6 }, () => crypto.randomUUID());
  // Recreate a removed log with its original name to exercise path deduplication.
  const sequence = [...ids, ids[1]];
  const uuid = t.mock.method(crypto, "randomUUID", () => sequence.shift()!);
  syncBuiltinESMExports();
  t.after(() => { uuid.mock.restore(); syncBuiltinESMExports(); });
  for (const toolName of ["oldest", "second", "", "\x00\t\x7f", "  re\nad ", "x".repeat(80)]) {
    assert.ok(maskToolResult({ content, toolName }, location.ctx, goal));
  }
  const logs = goal.recentMaskedLogs!;
  assert.deepEqual(logs.map(r => r.tool), ["second", "tool", "tool", "read", "x".repeat(64)]);
  assert.deepEqual(logs.map(r => path.basename(r.path, ".log")), ids.slice(1));
  rmSync(logs[0].path);
  const masked = maskToolResult({ content, toolName: "replacement" }, location.ctx, goal);
  assert.ok(masked);
  assert.equal(Object.hasOwn(masked, "structuredContent"), false);
  const part = masked.content?.[0];
  assert.equal(part?.type, "text");
  const savedBytes = 8000 - Buffer.byteLength(part.text);
  assert.deepEqual(goal.recentMaskedLogs, [...logs.slice(1), { tool: "replacement", path: logs[0].path, savedBytes }]);
  assert.deepEqual(restoreFromBranch({ getBranch: () => [state.draft()] }), state.data);
});

test("a real log path longer than 512 characters cannot invalidate terminal snapshots", t => {
  const { tmp, ctx, sessionId } = fixture(t);
  const deep = path.join(tmp, ...Array(5).fill("d".repeat(105)));
  mkdirSync(deep, { recursive: true });
  process.env.TMPDIR = deep;
  const state = new SessionState();
  const goal = state.create({ objective: "work", config: { maskBytes: 1024 } });
  const content = [{ type: "text" as const, text: "x".repeat(8000) }];
  assert.ok(maskToolResult({ content, toolName: "bash" }, ctx, goal));
  assert.equal(readdirSync(path.join(deep, "pi-persistent-logs", sessionId)).length, 1);
  assert.equal(goal.maskedToolOutputs, 1);
  assert.deepEqual(goal.recentMaskedLogs, []);
  for (const status of ["budget_limited", "complete"] as const) {
    state.transition(status);
    assert.deepEqual(restoreFromBranch({ getBranch: () => [state.draft()] }), state.data);
  }
});

test("20 head and 35 tail lines preserve exact bytes and a private external log", t => {
  const location = fixture(t);
  const lines = Array.from({ length: 500 }, (_, i) => `line ${i}\n`);
  const original = lines.join("");
  const masked = maskText(original, 900, location)!;
  assert.ok(masked.text.startsWith(lines.slice(0, 20).join("")));
  assert.ok(masked.text.endsWith(lines.slice(-35).join("")));
  assert.equal(masked.omittedBytes, Buffer.byteLength(lines.slice(20, -35).join("")));
  assert.ok(masked.text.includes(`${masked.omittedBytes} bytes omitted`));
  assert.ok(masked.text.includes(masked.logPath!));
  assert.equal(path.dirname(masked.logPath!), path.join(location.tmp, "pi-persistent-logs", location.sessionId));
  assert.equal(statSync(masked.logPath!).mode & 0o777, 0o600);
  assert.equal(readFileSync(masked.logPath!, "utf8"), original);
  assert.deepEqual(readdirSync(location.cwd), []);
});

test("wide multiline 10 MiB and single-line UTF-8 blobs fit and account for every omitted byte", t => {
  const location = fixture(t);
  for (const original of [("x".repeat(1024 * 1024) + "\n").repeat(10), "🎵中文é".repeat(3000)]) {
    const { text, omittedBytes, savedBytes } = maskText(original, 6144, location)!;
    assert.ok(Buffer.byteLength(text) <= 6144);
    assert.doesNotMatch(text, /\uFFFD/);
    assert.equal(Buffer.from(text).toString(), text);
    const parts = text.split(/\n\[… \d+ bytes omitted\. [^\n]+\]\n/);
    assert.equal(parts.length, 2);
    assert.ok(original.startsWith(parts[0]) && original.endsWith(parts[1]));
    assert.equal(Buffer.byteLength(original) - Buffer.byteLength(parts.join("")), omittedBytes);
    assert.equal(savedBytes, Buffer.byteLength(original) - Buffer.byteLength(text));
  }
});

test("unwritable, redirected and in-workspace log directories degrade safely", t => {
  const location = fixture(t);
  const original = "large".repeat(5000);
  const root = path.join(location.tmp, "pi-persistent-logs");
  symlinkSync(location.cwd, root);
  const redirected = maskText(original, 512, location)!;
  assert.match(redirected.text, /Full log unavailable/);
  assert.equal(redirected.logPath, undefined);
  assert.deepEqual(readdirSync(location.cwd), []);
  process.env.TMPDIR = location.cwd;
  const inside = maskText(original, 512, location)!;
  assert.match(inside.text, /inside workspace/);
  assert.equal(existsSync(path.join(location.cwd, "pi-persistent-logs")), false);
  const file = path.join(location.tmp, "file");
  writeFileSync(file, "");
  process.env.TMPDIR = file;
  const failed = maskText(original, 512, location)!;
  assert.match(failed.text, /Full log unavailable/);
  assert.equal(failed.logPath, undefined);
});

test("aggregate text masking preserves images, sanitizes session IDs and tracks savings", t => {
  const location = fixture(t);
  const goal = new SessionState().create({ objective: "work", config: { maskBytes: 512 } });
  const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };
  const part = { type: "text" as const, text: "x".repeat(400) };
  const masked = maskToolResult({ content: [part, image, part] }, location.ctx, goal)!;
  assert.equal(masked.content?.length, 2);
  assert.equal(masked.content?.[1], image);
  assert.equal(goal.maskedToolOutputs, 1);
  assert.ok(goal.maskedBytesSaved > 0);
  const tiny = maskText("🌐".repeat(512), 31, { ...location, sessionId: "../escape" })!;
  assert.ok(Buffer.byteLength(tiny.text) <= 31);
  assert.match(tiny.text, /bytes omitted/);
  assert.doesNotMatch(tiny.logPath!, /escape/);
  assert.equal(path.dirname(path.dirname(tiny.logPath!)), path.join(location.tmp, "pi-persistent-logs"));
});
