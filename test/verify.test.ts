import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { checkDeliverables } from "../src/verify/deliverables.ts";
import { computeWorkspaceFingerprint } from "../src/verify/fingerprint.ts";
import { errorHash, normalizeErrorTail, outputTail, turnDigest } from "../src/verify/normalize.ts";
import { runVerification } from "../src/verify/runner.ts";
import { SessionState } from "../src/state/store.ts";
import { createExecutableShim, findExecutableRoot } from "./exec-shim.ts";

function workspace(t: TestContext) {
  const parent = mkdtempSync(path.join(os.tmpdir(), "verify-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const cwd = path.join(parent, "proj");
  mkdirSync(cwd);
  const file = (name: string) => path.join(cwd, name);
  const write = (name: string, data: string) => writeFileSync(file(name), data);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  return { cwd, file, write, git };
}

function config(verifyCmds: string[], deliverables: string[] = [], verifyTimeoutSec = 10) {
  return { verifyCmds, deliverables, verifyTimeoutSec };
}

test("root confinement rejects sibling prefixes, nested escapes and cycles, but follows internal links", async t => {
  const { cwd, file, write } = workspace(t);
  mkdirSync(cwd + "-other");
  mkdirSync(file("out"));
  mkdirSync(file("out/deep"));
  write("report", "pass");
  write("../proj-other/confidential", "outside");
  symlinkSync("report", file("inside"));
  symlinkSync(cwd + "-other", file("escape"));
  assert.deepEqual(await checkDeliverables(cwd, ["inside", "report"]), []);
  assert.match((await checkDeliverables(cwd, ["escape/confidential"])).join(), /escapes/);
  symlinkSync(cwd + "-other/confidential", file("sibling"));
  assert.match((await checkDeliverables(cwd, ["sibling"])).join(), /escapes/);
  symlinkSync(cwd + "-other", file("out/deep/bad"));
  assert.match((await checkDeliverables(cwd, ["out"])).join(), /escapes/);
  assert.equal((await computeWorkspaceFingerprint(cwd, ["out"])).complete, false);
  symlinkSync("cycle", file("cycle"));
  assert.equal((await checkDeliverables(cwd, ["cycle"])).length, 1);
  mkdirSync(file("loop"));
  symlinkSync(".", file("loop/self"));
  assert.match((await checkDeliverables(cwd, ["loop"])).join(), /cycle/i);
});

test("a directory containing only a zero-byte file fails the deliverable check", async t => {
  const { cwd, file, write } = workspace(t);
  mkdirSync(file("dist"));
  write("dist/empty", "");
  assert.deepEqual(await checkDeliverables(cwd, ["dist"]), ["Empty deliverable dist"]);
});

test("a successful command cannot pass with only nested empty directories and files", async t => {
  const { cwd } = workspace(t);
  const cmd = "mkdir -p dist/nested/empty && touch dist/nested/placeholder";
  const result = await runVerification(config([cmd], ["dist"]), cwd);
  assert.equal(result.failedCommandIndex, null);
  assert.equal(result.passed, false);
  assert.match(result.summary, /Empty deliverable dist/);
});

test("a nested non-empty file satisfies the directory requirement even with later empty entries", async t => {
  const { cwd, file, write } = workspace(t);
  mkdirSync(file("dist/deep"), { recursive: true });
  write("dist/deep/result", "done");
  write("dist/last", "");
  assert.deepEqual(await checkDeliverables(cwd, ["dist"]), []);
});

test("a non-empty file does not bypass a later escaping link or directory cycle", async t => {
  const { cwd, file, write } = workspace(t);
  mkdirSync(file("dist"));
  write("dist/first", "done");
  write("../outside", "outside");
  symlinkSync("../../outside", file("dist/last"));
  assert.match((await checkDeliverables(cwd, ["dist"])).join(), /escapes/);
  symlinkSync(".", file("dist/loop"));
  renameSync(file("dist/last"), file("dist/z-last"));
  assert.match((await checkDeliverables(cwd, ["dist"])).join(), /cycle/i);
});

test("empty, missing and invalid deliverables fail closed before unsafe commands", async t => {
  const { cwd, file, write } = workspace(t);
  write("empty", "");
  mkdirSync(file("dir"));
  const issues = await checkDeliverables(cwd, ["empty", "dir", "missing"]);
  assert.equal(issues.length, 3);
  assert.match(issues.join(), /Missing/);
  for (const name of ["", " ", "..", "../x", "a/../x", "x\0", " x", "/etc", "C:\\x", "."]) {
    const result = await runVerification(config(["touch ran"], [name]), cwd);
    assert.equal(result.passed, false, name);
    assert.equal(existsSync(file("ran")), false);
  }
  assert.equal((await runVerification(config([]), cwd)).passed, false);
  assert.equal((await runVerification(config([" "]), cwd)).passed, false);
});

test("git fingerprint covers unborn HEAD, staged, unstaged, renamed, deleted, untracked and ignored artifacts", async t => {
  const { cwd, git, file, write } = workspace(t);
  git("init", "--quiet");
  const fp = async (files: string[] = []) => {
    const current = await computeWorkspaceFingerprint(cwd, files);
    assert.ok(current.complete, current.reason);
    return current.fp;
  };
  const seen = new Set<string>();
  seen.add(await fp());
  write("a\nb", "text");
  seen.add(await fp());
  git("add", ".");
  seen.add(await fp());
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base");
  seen.add(await fp());
  write("a\nb", "next");
  seen.add(await fp());
  renameSync(file("a\nb"), file("renamed"));
  git("add", "-A");
  seen.add(await fp());
  write(".gitignore", "dist/\n");
  const plain = await fp();
  seen.add(plain);
  mkdirSync(file("dist"));
  write("dist/ignored", "one");
  const first = await fp(["dist"]);
  write("dist/ignored", "two");
  assert.notEqual(await fp(["dist"]), first);
  assert.equal(await fp(), plain);
  assert.equal(seen.size, 7);
});

test("git fingerprint handles 5 MiB binary diffs and partial staging with full OIDs", async t => {
  const { cwd, git, file } = workspace(t);
  git("init", "--quiet");
  git("config", "core.abbrev", "4");
  const commit = (...args: string[]) =>
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args);
  const blob = (seed: number) => {
    const bytes = Buffer.alloc(5 * 1024 * 1024);
    let state = ((seed + 1) * 0x9e3779b9) >>> 0;
    for (let i = 0; i < bytes.length; i++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      bytes[i] = state & 0xff;
    }
    return bytes;
  };
  const fp = async () => {
    const current = await computeWorkspaceFingerprint(cwd);
    assert.equal(current.complete, true, current.reason);
    return current.fp;
  };
  writeFileSync(file("blob.bin"), blob(0));
  git("add", "blob.bin");
  commit("commit", "--quiet", "-m", "base");
  const baseCommit = git("rev-parse", "HEAD").toString().trim();
  const initialFp = await fp();
  const seen = new Set<string>([initialFp]);
  writeFileSync(file("blob.bin"), blob(1));
  seen.add(await fp());
  git("add", "blob.bin");
  seen.add(await fp());
  writeFileSync(file("blob.bin"), blob(2));
  seen.add(await fp());
  git("add", "blob.bin");
  seen.add(await fp());
  commit("commit", "--quiet", "-m", "updated");
  seen.add(await fp());
  writeFileSync(file("blob.bin"), blob(3));
  seen.add(await fp());
  assert.equal(seen.size, 7);

  writeFileSync(file("blob.bin"), blob(4));
  git("add", "blob.bin");
  const firstStaged = await fp();
  writeFileSync(file("blob.bin"), blob(5));
  const unstagedOverride = await fp();
  writeFileSync(file("blob.bin"), blob(6));
  git("add", "blob.bin");
  writeFileSync(file("blob.bin"), blob(5));
  const secondStaged = await fp();
  assert.equal(new Set([firstStaged, unstagedOverride, secondStaged]).size, 3);
  const raw = git("diff", "--cached", "--raw", "--no-abbrev", "--no-ext-diff", "--no-textconv", "--no-renames", "-z");
  assert.match(raw.toString("utf8"), /^:\d{6} \d{6} [0-9a-f]{40} [0-9a-f]{40} M/);

  writeFileSync(file("blob.bin"), blob(0));
  git("reset", "--hard", baseCommit);
  assert.equal(await fp(), initialFp);

  writeFileSync(file("oversized"), "");
  truncateSync(file("oversized"), 10 * 1024 * 1024 + 1);
  const oversized = await computeWorkspaceFingerprint(cwd);
  assert.equal(oversized.complete, false);
  assert.match(oversized.reason!, /10 MiB/);
  rmSync(file("oversized"));
  mkdirSync(file("many"));
  for (let i = 0; i <= 20_000; i++) writeFileSync(file(`many/f${i}`), "");
  const many = await computeWorkspaceFingerprint(cwd);
  assert.equal(many.complete, false);
  assert.match(many.reason!, /20000/);
});

test("git fingerprint passes metadata-only diff flags to git", async t => {
  const { cwd, git, file } = workspace(t);
  git("init", "--quiet");
  writeFileSync(file("tracked.txt"), "base");
  git("add", "tracked.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "base");
  writeFileSync(file("tracked.txt"), "staged");
  git("add", "tracked.txt");
  writeFileSync(file("tracked.txt"), "working");
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const log = path.join(path.dirname(cwd), "git-args.log");
  createExecutableShim(t, "git", `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(realGit)} "$@"\n`);
  const result = await computeWorkspaceFingerprint(cwd);
  assert.equal(result.complete, true, result.reason);
  const diffLines = readFileSync(log, "utf8").trim().split("\n").filter(line => /(?:^|\s)diff(?:\s|$)/.test(line));
  assert.ok(diffLines.length >= 2, diffLines.join("\n"));
  for (const line of diffLines) {
    const args = line.trim().split(/\s+/);
    for (const flag of ["--raw", "--no-abbrev", "--no-ext-diff", "--no-textconv", "--no-renames", "-z"]) {
      assert.ok(args.includes(flag), `${flag} missing in ${line}`);
    }
    assert.equal(args.includes("--binary"), false, line);
  }
});

test("non-git fingerprint covers file bytes, directory structure and symlink text", async t => {
  const { cwd, file, write } = workspace(t);
  write("result", "first");
  const a = await computeWorkspaceFingerprint(cwd);
  assert.equal(a.complete, true);
  assert.deepEqual(await computeWorkspaceFingerprint(cwd), a);
  write("result", "other");
  const b = await computeWorkspaceFingerprint(cwd);
  assert.notEqual(a.fp, b.fp);
  symlinkSync("result", file("alias"));
  const c = await computeWorkspaceFingerprint(cwd);
  assert.notEqual(b.fp, c.fp);
  assert.equal(c.complete, true);
});

test("large files and excessive walks explicitly disable fingerprint reuse", async t => {
  const { cwd, file, write } = workspace(t);
  write("huge", "");
  truncateSync(file("huge"), 10 * 1024 * 1024 + 1);
  const result = await computeWorkspaceFingerprint(cwd);
  assert.equal(result.complete, false);
  assert.match(result.reason!, /10 MiB/);
  for (let i = 0; i < 20000; i++) write(`f${i}`, "");
  const many = await computeWorkspaceFingerprint(cwd);
  assert.equal(many.complete, false);
  assert.match(many.reason!, /20000/);
});

test("all commands must succeed and stop at the first failure, with exact command and diagnostic", async t => {
  const { cwd, file } = workspace(t);
  const result = await runVerification(config(["false", "true"]), cwd);
  assert.equal(result.passed, false);
  assert.equal(result.failedCommandIndex, 0);
  assert.equal(result.failedCommand, "false");
  assert.equal(result.exitCode, 1);
  assert.match(result.summary, /Command 1 failed.*code 1.*"false"/);
  const both = await runVerification(config(["exit 3"], ["output"]), cwd);
  assert.match(both.summary, /code 3.*"exit 3"/);
  assert.match(both.summary, /Missing.*output/);
  const later = await runVerification(config(["true", "echo broken >&2; exit 7", "touch ran"]), cwd);
  assert.equal(later.failedCommandIndex, 1);
  assert.equal(later.exitCode, 7);
  assert.match(later.tail, /broken/);
  assert.equal(existsSync(file("ran")), false);
  assert.equal(later.cleanupErr, null);
  const signalled = await runVerification(config(["kill -TERM $$"]), cwd);
  assert.equal(signalled.passed, false);
  assert.equal(signalled.signal, "SIGTERM");
});

test("verify-all runs in order, keeps the first failure and reports only failed commands plus artifact issues", async t => {
  const { cwd, file } = workspace(t);
  const cmds = ["echo start", "echo one >&2; exit 7", "echo ok > report", "kill -TERM $$", "exit 9", "echo end"];
  const result = await runVerification({ ...config(cmds, ["report", "missing"]), verifyAll: true }, cwd);
  assert.equal(result.passed, false);
  assert.equal(result.failedCommandIndex, 1);
  assert.equal(result.failedCommand, cmds[1]);
  assert.equal(result.exitCode, 7);
  assert.equal(result.signal, null);
  assert.equal(result.spawnError, null);
  assert.equal(result.output, "start\none\nend\n");
  assert.equal(readFileSync(file("report"), "utf8"), "ok\n");
  assert.deepEqual(result.summary.split("\n"), [
    'Command 2 failed. Exited with code 7. Ran "echo one >&2; exit 7".',
    'Command 4 failed. Killed by SIGTERM. Ran "kill -TERM $$".',
    'Command 5 failed. Exited with code 9. Ran "exit 9".',
    "Missing (deliverable missing)",
  ]);
  const signalled = await runVerification({ ...config(["kill -TERM $$", "true", "exit 2"]), verifyAll: true }, cwd);
  assert.equal(signalled.signal, "SIGTERM");
  assert.equal(signalled.failedCommandIndex, 0);
  assert.equal(signalled.exitCode, 1);
  assert.doesNotMatch(signalled.summary, /Command 2/);
  assert.match(signalled.summary, /Command 3 failed\. Exited with code 2/);
  const ok = await runVerification({ ...config(["true", "true"]), verifyAll: true }, cwd);
  assert.equal(ok.passed, true);
  assert.equal(ok.exitCode, 0);
});

test("verify-all separates a later shell spawn error from the first exit code", async t => {
  const { cwd } = workspace(t);
  // Only the first spawn can find this shell; the shim moves itself out of PATH.
  createExecutableShim(t, "sh", '#!/bin/sh\n/bin/mv "$0" "$0.used" || exit 99\nexec /bin/sh "$@"\n');
  process.env.PATH = process.env.PATH!.split(path.delimiter)[0];
  const result = await runVerification({ ...config(["exit 23", "true", "false"]), verifyAll: true }, cwd);
  assert.equal(result.failedCommandIndex, 0);
  assert.equal(result.failedCommand, "exit 23");
  assert.equal(result.exitCode, 23);
  assert.equal(result.spawnError, null);
  assert.match(result.summary, /^Command 1 failed\. Exited with code 23.*\nCommand 2 failed\. Failed to start shell.*\nCommand 3 failed\. Failed to start shell/);
  const absent = await runVerification({ ...config(["true", "true"]), verifyAll: true }, cwd);
  assert.equal(absent.exitCode, 127);
  assert.equal(absent.failedCommandIndex, 0);
  assert.match(absent.spawnError!, /ENOENT/);
});

test("verify-all stops on timeout or cancellation after a prior failure without losing its diagnostics", async t => {
  for (const abort of [true, false]) {
    const { cwd, file } = workspace(t);
    const controller = new AbortController();
    const commands = ["exit 6", "echo $$ > running; exec sleep 30", "touch late"];
    const running = runVerification({ ...config(commands, [], abort ? 10 : 1), verifyAll: true }, cwd,
      { signal: controller.signal });
    if (abort) {
      for (let i = 0; i < 300 && !existsSync(file("running")); i++) await delay(10);
      controller.abort();
    }
    const result = await running;
    assert.equal(result.cancelled, abort);
    assert.equal(result.timedOut, !abort);
    assert.equal(result.failedCommandIndex, 0);
    assert.equal(result.exitCode, 6);
    assert.equal(result.signal, null);
    assert.match(result.summary, /^Command 1 failed\. Exited with code 6.*\nCommand 2 failed\. Verification (cancelled|timed out)/);
    assert.equal(existsSync(file("late")), false);
    assertGone(file("running"));
  }
});

test("verify-all treats unconfirmed process cleanup as fatal even when the shell exited successfully", async t => {
  const { cwd, file } = workspace(t);
  const kill = process.kill;
  let groups = 0;
  t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    if (pid < 0 && signal === "SIGTERM" && ++groups === 2) throw new Error("cleanup denied");
    return kill(pid, signal);
  });
  const result = await runVerification({ ...config(["exit 4", "true", "touch late"]), verifyAll: true }, cwd);
  assert.equal(result.exitCode, 4);
  assert.equal(result.failedCommandIndex, 0);
  assert.equal(result.cleanupErr, "Process group cleanup failed (cleanup denied)");
  assert.match(result.summary, /Command 2 failed\. Process group cleanup failed/);
  assert.equal(existsSync(file("late")), false);
});

test("a long verification timeout is not truncated to a one-millisecond Node timer", async t => {
  const { cwd } = workspace(t);
  const long = await runVerification(config(["sleep 0.05"], [], 90 * 86400), cwd);
  assert.equal(long.timedOut, false);
  assert.equal(long.passed, true);
});

test("checks outputs after the last command, including newly created or removed files", async t => {
  const { cwd } = workspace(t);
  const ok = await runVerification(config(["echo ready > result", "test -s result"], ["result"]), cwd);
  assert.equal(ok.passed, true);
  assert.notEqual(ok.preFp.fp, ok.postFp.fp);
  const removed = await runVerification(config(["true", "rm result"], ["result"]), cwd);
  assert.equal(removed.passed, false);
  assert.match(removed.summary, /Missing.*result/);
  const empty = await runVerification(config([": > result"], ["result"]), cwd);
  assert.match(empty.summary, /Empty.*result/);
});

test("bounded output retains the final UTF-8 tail across stdout and stderr floods", async t => {
  const { cwd } = workspace(t);
  const result = await runVerification(config([
    "node -e 'process.stdout.write(\"x\".repeat(2200000))'", "echo END-✓ >&2; exit 1",
  ]), cwd);
  assert.ok(Buffer.byteLength(result.output) <= 1 << 20);
  assert.match(result.output, /END-✓/);
  assert.match(result.tail, /END-✓/);
  assert.ok(Buffer.byteLength(result.tail) <= 3072);
  assert.doesNotMatch(outputTail("€🌐".repeat(1500)), /�/);
  assert.equal(outputTail("line\n".repeat(100)).split("\n").length, 40);
});

test("findExecutableRoot falls back past EACCES and stops at the first executable candidate", () => {
  const attempts: string[] = [];
  const root = findExecutableRoot(["noexec", "writable", "other"], candidate => {
    attempts.push(candidate);
    if (candidate === "noexec") throw Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
  });
  assert.equal(root, "writable");
  assert.deepEqual(attempts, ["noexec", "writable"]);
});

test("findExecutableRoot diagnoses all failed roots instead of skipping", t => {
  const { file } = workspace(t);
  assert.throws(() => findExecutableRoot([file("missing-a"), file("missing-b")]),
    /No executable root available.*missing-a.*ENOENT.*missing-b.*ENOENT/);
});

test("slow pre-command git probe consumes the same absolute deadline and prevents commands", async t => {
  const { cwd, file } = workspace(t);
  createExecutableShim(t, "git", "#!/bin/sh\nexec sleep 10\n");
  const start = Date.now();
  const result = await runVerification(config(["touch ran"], [], 0.15), cwd);
  assert.equal(result.passed, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, 124);
  assert.equal(result.failedCommand, null);
  assert.equal(existsSync(file("ran")), false);
  assert.ok(Date.now() - start < 2000);
});

test("expired absolute deadlines start neither the git probe nor a verification command", async t => {
  const { cwd, file } = workspace(t);
  createExecutableShim(t, "git", "#!/bin/sh\ntouch probed\nexit 128\n");
  for (const deadlineMs of [Date.now() - 1, Date.now()]) {
    const result = await runVerification(config(["touch ran"]), cwd, { deadlineMs });
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, 124);
    assert.equal(result.summary, "Verification timed out");
    assert.equal(result.failedCommandIndex, null);
    assert.equal(existsSync(file("probed")), false);
    assert.equal(existsSync(file("ran")), false);
  }
});

test("a NaN deadline fails closed before starting any verification command", async t => {
  const { cwd, file } = workspace(t);
  const result = await runVerification(config(["touch ran"]), cwd, { deadlineMs: Number.NaN });
  assert.equal(result.passed, false);
  assert.equal(result.timedOut, false);
  assert.equal(result.cancelled, false);
  assert.match(result.summary, /Invalid verification deadline/);
  assert.equal(result.failedCommandIndex, null);
  assert.equal(existsSync(file("ran")), false);
});

test("the earlier of the absolute deadline and verify timeout tears down the shell group", async t => {
  const command = "sleep 30 & echo $! > child; echo $$ > leader; wait";
  for (const [seconds, ms] of [[10, 500], [0.5, 10_000]]) {
    const { cwd, file } = workspace(t);
    const start = Date.now();
    const result = await runVerification(config([command, "touch late"], [], seconds), cwd, {
      deadlineMs: start + ms,
    });
    assert.ok(Date.now() - start < 3500);
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, 124);
    assert.equal(result.cleanupErr, null);
    assert.equal(result.failedCommandIndex, 0);
    assertGone(file("child"));
    assertGone(file("leader"));
    assert.equal(existsSync(file("late")), false);
  }
});

test("unavailable shell and pre-abort fail without starting the next command", async t => {
  const { cwd } = workspace(t);
  const signal = AbortSignal.abort();
  const cancelled = await runVerification(config(["true"]), cwd, { signal });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.passed, false);
  const original = process.env.PATH;
  process.env.PATH = cwd;
  try {
    const failed = await runVerification(config(["true"]), cwd);
    assert.equal(failed.passed, false);
    assert.match(failed.spawnError!, /ENOENT/);
    assert.equal(failed.failedCommandIndex, 0);
  } finally {
    process.env.PATH = original;
  }
});

function assertGone(file: string) {
  const pid = Number(readFileSync(file, "utf8"));
  assert.ok(pid > 1);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

test("timeout tears down a real detached child tree, even with ignored SIGTERM", async t => {
  const { cwd, file } = workspace(t);
  const cmd = "trap '' TERM; sleep 30 & echo $! > child; echo $$ > leader; wait";
  const result = await runVerification(config([cmd, "touch late"], [], 1.0), cwd);
  assert.equal(result.passed, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.cleanupErr, null);
  assert.equal(result.signal, "SIGKILL");
  assertGone(file("child"));
  assertGone(file("leader"));
  assert.equal(existsSync(file("late")), false);
});

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function reapHolder(pid: number): Promise<void> {
  if (!processExists(pid)) return;
  process.kill(pid, "SIGKILL");
  for (let i = 0; i < 200 && processExists(pid); i++) await delay(10);
  assert.equal(processExists(pid), false, "the detached pipe holder must be reaped");
}

test("an escaped stdout holder fails closed with an explicit cleanup error within a bounded time", async t => {
  const { cwd, file } = workspace(t);
  // The launcher exits successfully, but its new-session child keeps the
  // verifier's stdout open after the original process group has disappeared.
  const launch = `exec node -e '
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      detached: true, stdio: ["ignore", 1, "ignore"]
    });
    require("node:fs").writeFileSync("holder", String(child.pid));
    child.unref();
  '`;
  let holder: number | undefined;
  t.after(async () => { if (holder) await reapHolder(holder); });
  const start = performance.now();
  const result = await runVerification(config([launch, "touch late"], [], 2), cwd);
  const elapsed = performance.now() - start;
  const pid = Number(readFileSync(file("holder"), "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  holder = pid;
  assert.ok(processExists(pid), "the descendant must outlive the verifier");
  assert.equal(result.passed, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.cleanupErr, "Process or pipe closure unconfirmed");
  assert.equal(result.exitCode, 124);
  assert.ok(result.summary.includes(result.cleanupErr));
  assert.equal(result.failedCommandIndex, 0);
  assert.equal(existsSync(file("late")), false);
  assert.ok(elapsed < 6500, `watchdog took ${elapsed} ms`);
  // Destroying the pipes can deliver the launcher's successful close later.
  await delay(20);
  assert.equal(result.exitCode, 124, "late close must not change the timeout verdict");
});

test("native abort interrupts an in-flight verification process group", async t => {
  const { cwd, file } = workspace(t);
  const controller = new AbortController();
  const running = runVerification(config(["sleep 30 & echo $! > child; wait"]), cwd, { signal: controller.signal });
  for (let i = 0; i < 300 && !existsSync(file("child")); i++) await delay(10);
  const start = performance.now();
  controller.abort();
  assert.ok(performance.now() - start < 50);
  const result = await running;
  assert.ok(performance.now() - start <= 1500);
  assert.equal(result.passed, false);
  assert.equal(result.cleanupErr, null);
  assert.equal(result.cancelled, true);
  assertGone(file("child"));
});

test("a cached pass is rerun when the post-reuse probe observes changed workspace bytes", async t => {
  const { cwd, file, git, write } = workspace(t);
  git("init", "--quiet");
  write("result", "good\n");
  const checks = config(["echo ran >> ../runs; grep -qx good result"]);
  const initial = await runVerification(checks, cwd);
  assert.ok(initial.passed && initial.postFp.complete);
  const goal = new SessionState().create({ objective: "check", config: checks });
  goal.lastVerifyStatus = "pass";
  goal.lastWorkspaceFpComplete = true;
  goal.lastWorkspaceFp = goal.verifiedCompleteFp = initial.postFp.fp;
  goal.verifiedCompleteGen = goal.generation;
  // Count only the first Git call in each fingerprint. Markers live outside the workspace.
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  createExecutableShim(t, "git", `#!/bin/sh
case "$*" in
  *"rev-parse --show-toplevel")
    echo probe >> ../probes
    if [ "$(wc -l < ../probes)" -eq 2 ]; then echo bad > result; fi
    ;;
esac
exec ${JSON.stringify(realGit)} "$@"
`);
  const rerun = await runVerification(checks, cwd, { cache: goal });
  assert.equal(rerun.cached, false);
  assert.equal(rerun.passed, false);
  assert.equal(rerun.failedCommandIndex, 0);
  assert.ok(rerun.preFp.complete && rerun.postFp.complete);
  assert.notEqual(rerun.preFp.fp, initial.postFp.fp);
  assert.equal(rerun.preFp.fp, rerun.postFp.fp);
  assert.equal(readFileSync(file("../probes"), "utf8"), "probe\n".repeat(4));
  assert.equal(readFileSync(file("../runs"), "utf8"), "ran\nran\n");
});

test("both success and failure shortcuts require complete matching fingerprints", async t => {
  const { cwd, file, write } = workspace(t);
  const goal = new SessionState().create({ objective: "check", config: {} });
  const configToRun = config(["touch ran"]);
  for (const status of ["pass", "fail"] as const) {
    const { fp } = await computeWorkspaceFingerprint(cwd);
    goal.lastWorkspaceFp = fp;
    goal.lastWorkspaceFpComplete = true;
    goal.lastVerifyStatus = status;
    goal.verifiedCompleteGen = status === "pass" ? goal.generation : null;
    goal.verifiedCompleteFp = status === "pass" ? fp : null;
    const cached = await runVerification(configToRun, cwd, { cache: goal });
    assert.equal(cached.cached, true);
    assert.equal(cached.passed, status === "pass");
    assert.equal(existsSync(file("ran")), false);
    goal.lastWorkspaceFpComplete = false;
    assert.equal((await runVerification(configToRun, cwd, { cache: goal })).cached, false);
    assert.equal(existsSync(file("ran")), true);
    rmSync(file("ran"));
  }
  write("large", "");
  truncateSync(file("large"), 10 * 1024 * 1024 + 1);
  goal.lastWorkspaceFp = (await computeWorkspaceFingerprint(cwd)).fp;
  goal.lastWorkspaceFpComplete = true;
  const result = await runVerification(configToRun, cwd, { cache: goal });
  assert.equal(result.cached, false);
  assert.equal(result.passed, true);
  assert.equal(result.postFp.complete, false);
});

test("normalized failures ignore volatile noise and distinguish exit code and workspace", () => {
  const first = "\u001b[31mboom\u001b[0m 2026-01-01T11:25:01.100Z 5ms 0xaaaaaa\n";
  const second = "boom 2027-11-30 14:23:00+0100 2.5s 0xAA223344";
  const norm = normalizeErrorTail(first);
  assert.equal(norm, "boom <TIME> <DUR> <HEX>");
  assert.equal(normalizeErrorTail(second), norm);
  assert.notEqual(errorHash("a", 1, norm), errorHash("a", 2, norm));
  assert.notEqual(errorHash("a", 1, norm), errorHash("b", 1, norm));
  assert.equal(turnDigest("a", "  foo \n bar"), turnDigest("a", "foo bar"));
});
