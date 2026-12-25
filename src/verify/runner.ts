import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { validDeliverablePath } from "../state/parse.ts";
import type { GoalState, VerificationConfig } from "../types.ts";
import { checkDeliverables, checkTime, VerificationInterrupted, type Deadline } from "./deliverables.ts";
import { computeWorkspaceFingerprint, type Fingerprint } from "./fingerprint.ts";
import { errorHash, normalizeErrorTail, outputTail } from "./normalize.ts";

const CAP = 1 << 20;
const CLEANUP_MS = 1500;
const CONFIRM_MS = 300;
const unavailable: Fingerprint = { fp: "", complete: false, reason: "Not computed" };

interface CommandOutcome {
  timedOut: boolean;
  cancelled: boolean;
  exitCode: number;
  signal: NodeJS.Signals | null;
  spawnError: string | null;
  cleanupErr: string | null;
}

export interface VerificationResult extends CommandOutcome {
  passed: boolean;
  cached: boolean;
  failedCommandIndex: number | null;
  failedCommand: string | null;
  preFp: Fingerprint;
  postFp: Fingerprint;
  output: string;
  summary: string;
  tail: string;
  normalizedTail: string;
  errorHash: string;
}

type Cache = Pick<GoalState, "generation" | "verifiedCompleteGen" | "verifiedCompleteFp" |
  "lastWorkspaceFp" | "lastWorkspaceFpComplete" | "lastVerifyStatus" | "lastVerifyExitCode" |
  "lastVerifySummary" | "lastErrorTail">;

export interface VerificationRunOptions {
  signal?: AbortSignal;
  cache?: Cache;
  deadlineMs?: number;
}

function emptyOutcome(): CommandOutcome {
  return { timedOut: false, cancelled: false, exitCode: 0, signal: null, spawnError: null, cleanupErr: null };
}

function emptyResult(): VerificationResult {
  return {
    ...emptyOutcome(), passed: false, cached: false,
    failedCommandIndex: null, failedCommand: null,
    preFp: unavailable, postFp: unavailable,
    output: "", summary: "", tail: "", normalizedTail: "", errorHash: "",
  };
}

/** A single ring shared by stdout, stderr and all commands. */
class Capture {
  private buffer = Buffer.allocUnsafe(CAP);
  private total = 0;

  write = (chunk: Buffer): void => {
    if (chunk.length >= CAP) {
      chunk.copy(this.buffer, 0, chunk.length - CAP);
      this.total = CAP;
      return;
    }
    const at = this.total % CAP;
    const first = chunk.copy(this.buffer, at);
    if (first < chunk.length) chunk.copy(this.buffer, 0, first);
    this.total += chunk.length;
  };

  text(): string {
    const at = this.total % CAP;
    const raw = this.total <= CAP ? this.buffer.subarray(0, this.total)
      : Buffer.concat([this.buffer.subarray(at), this.buffer.subarray(0, at)]);
    // Invalid input bytes can expand into multi-byte replacement characters.
    const bytes = Buffer.from(raw.toString());
    let start = Math.max(0, bytes.length - CAP);
    while ((bytes[start] & 0xc0) === 0x80) start++;
    return bytes.subarray(start).toString();
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function cleanGroup(pid: number): Promise<string | null> {
  const until = Date.now() + CLEANUP_MS;
  try {
    if (!signalGroup(pid, "SIGTERM")) return null;
    // Reserve the last part of the grace period for confirming SIGKILL.
    while (Date.now() < until - CONFIRM_MS) {
      await delay(10);
      if (!signalGroup(pid, 0)) return null;
    }
    signalGroup(pid, "SIGKILL");
    while (Date.now() < until) {
      if (!signalGroup(pid, 0)) return null;
      await delay(5);
    }
    return signalGroup(pid, 0) ? "Process group exit unconfirmed" : null;
  } catch (error) {
    return `Process group cleanup failed (${(error as Error).message})`;
  }
}

/** Node timers wrap above 2^31 - 1 ms. Preserve longer user deadlines. */
function armDeadline(deadlineMs: number, expire: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  function schedule(): void {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) return expire();
    timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
  }
  schedule();
  return () => clearTimeout(timer);
}

async function supervise(child: ChildProcess, budget: Deadline, result: CommandOutcome): Promise<void> {
  let cleanup: Promise<string | null> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let release: () => void;
  function terminate() {
    if (!child.pid || cleanup) return;
    cleanup = cleanGroup(child.pid);
  }
  function interrupt(reason: "cancelled" | "timedOut") {
    result[reason] = true;
    terminate();
    // Do not await close forever if an escaped descendant holds a pipe or
    // the kernel refused a signal. An unconfirmed cleanup always fails.
    watchdog ??= setTimeout(() => {
      result.cleanupErr = "Process or pipe closure unconfirmed";
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      release();
    }, CLEANUP_MS + CONFIRM_MS);
  }
  const stopped = new Promise<void>(resolve => {
    release = resolve;
    child.once("error", error => { result.spawnError = error.message; });
    // Also reap lingering descendants if a shell exits with open pipes.
    child.once("exit", terminate);
    child.once("close", (code, signal) => {
      // The watchdog may already have returned a failure and closed the pipes.
      if (result.cleanupErr) return;
      result.signal = signal;
      result.exitCode = code !== null && code >= 0 ? code : 1;
      resolve();
    });
  });
  const disarm = armDeadline(budget.deadlineMs, () => interrupt("timedOut"));
  const abort = () => interrupt("cancelled");
  budget.signal?.addEventListener("abort", abort, { once: true });
  if (budget.signal?.aborted) abort();
  try {
    await stopped;
    result.cleanupErr ??= await cleanup ?? null;
  } finally {
    disarm();
    clearTimeout(watchdog);
    budget.signal?.removeEventListener("abort", abort);
  }
}

function commandFailure(result: CommandOutcome): string | undefined {
  if (result.cleanupErr) return result.cleanupErr;
  if (result.cancelled) return "Verification cancelled";
  if (result.timedOut) return "Verification timed out";
  if (result.spawnError) return `Failed to start shell (${result.spawnError})`;
  if (result.signal) return `Killed by ${result.signal}`;
  if (result.exitCode !== 0) return `Exited with code ${result.exitCode}`;
  return undefined;
}

interface Run {
  cwd: string;
  budget: Deadline;
  result: VerificationResult;
  output: Capture;
}

async function runCommand(run: Run, cmd: string, index: number): Promise<boolean> {
  const { budget, result, output, cwd } = run;
  checkTime(budget);
  const outcome = emptyOutcome();
  try {
    const child = spawn("sh", ["-c", cmd], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", output.write);
    child.stderr.on("data", output.write);
    await supervise(child, budget, outcome);
  } catch (error) {
    outcome.spawnError = (error as Error).message;
  }
  if (Date.now() >= budget.deadlineMs) outcome.timedOut = true;
  result.timedOut ||= outcome.timedOut;
  result.cancelled ||= outcome.cancelled;
  result.cleanupErr ??= outcome.cleanupErr;
  const failure = commandFailure(outcome);
  if (!failure) return true;
  if (result.failedCommandIndex === null) {
    result.failedCommandIndex = index;
    result.failedCommand = cmd;
    result.signal = outcome.signal;
    result.spawnError = outcome.spawnError;
    // Interrupted and unstarted shells need a synthetic code in finalize, not the close event's code.
    result.exitCode = outcome.cancelled || outcome.timedOut || outcome.spawnError ? 0 : outcome.exitCode;
  }
  const line = `Command ${index + 1} failed. ${failure}. Ran ${JSON.stringify(cmd)}.`;
  result.summary = [result.summary, line].filter(Boolean).join("\n");
  return false;
}

function canReusePass(cache: Cache, fp: string): boolean {
  return cache.lastVerifyStatus === "pass" && cache.verifiedCompleteGen === cache.generation &&
    cache.verifiedCompleteFp === fp;
}

function reuse(result: VerificationResult, cache?: Cache): boolean {
  const { fp, complete } = result.preFp;
  if (!cache || !complete) return false;
  if (!cache.lastWorkspaceFpComplete) return false;
  if (canReusePass(cache, fp)) {
    result.cached = true;
  } else if (cache.lastVerifyStatus === "fail" && cache.lastWorkspaceFp === fp) {
    result.cached = true;
    result.exitCode = cache.lastVerifyExitCode || 1;
    result.summary = cache.lastVerifySummary || "Previous verification failed";
    result.tail = cache.lastErrorTail ?? "";
  }
  return result.cached;
}

function validate(config: VerificationConfig): void {
  if (!config.verifyCmds.length && !config.deliverables.length) throw new Error("No verification configured");
  if (config.verifyCmds.some(cmd => !cmd.trim() || cmd.includes("\0"))) throw new Error("Invalid verify command");
  if (!config.deliverables.every(validDeliverablePath)) throw new Error("Invalid deliverable path");
  if (!Number.isFinite(config.verifyTimeoutSec) || config.verifyTimeoutSec <= 0) throw new Error("Invalid timeout");
}

function stalePass(result: VerificationResult): boolean {
  return result.cached && !result.summary && (!result.postFp.complete || result.postFp.fp !== result.preFp.fp);
}

async function check(run: Run, config: VerificationConfig, cache?: Cache): Promise<void> {
  const { result, cwd, budget } = run;
  validate(config);
  result.preFp = await computeWorkspaceFingerprint(cwd, config.deliverables, budget);
  if (!reuse(result, cache)) {
    for (const [index, cmd] of config.verifyCmds.entries()) {
      const ok = await runCommand(run, cmd, index);
      if (!ok && (!config.verifyAll || result.timedOut || result.cancelled || result.cleanupErr)) break;
    }
  }
  if (result.timedOut || result.cancelled || result.cleanupErr) return;
  const issues = await checkDeliverables(cwd, config.deliverables, budget);
  if (issues.length) {
    const fresh = issues.filter(issue => !result.summary.includes(issue));
    result.summary = [result.summary, ...fresh].filter(Boolean).join("\n");
  }
  result.postFp = await computeWorkspaceFingerprint(cwd, config.deliverables, budget);
  checkTime(budget);
  // A cached success is provisional until both observations agree.
  if (stalePass(result)) {
    result.cached = false;
    await check(run, config);
    return;
  }
  result.passed = !result.summary;
}

function finalize(run: Run): VerificationResult {
  const { result } = run;
  result.output = run.output.text();
  if (result.passed) {
    result.summary = "PASS";
    return result;
  }
  if (result.exitCode === 0) {
    if (result.spawnError) result.exitCode = 127;
    else if (result.cancelled) result.exitCode = 130;
    else if (result.timedOut) result.exitCode = 124;
    else result.exitCode = 1;
  }
  result.tail ||= outputTail([result.output, result.summary].join("\n"));
  result.normalizedTail = normalizeErrorTail(result.tail);
  result.errorHash ||= errorHash(result.preFp.fp, result.exitCode, result.normalizedTail);
  return result;
}

export async function runVerification(
  config: VerificationConfig, cwd: string, options: VerificationRunOptions = {},
): Promise<VerificationResult> {
  const deadlineMs = Math.min(Date.now() + config.verifyTimeoutSec * 1000, options.deadlineMs ?? Infinity);
  const budget = { deadlineMs, signal: options.signal };
  const result = emptyResult();
  const run = { cwd, budget, result, output: new Capture() };
  try {
    if (Number.isNaN(deadlineMs)) throw new Error("Invalid verification deadline");
    checkTime(budget);
    await check(run, config, options.cache);
  } catch (error) {
    if (error instanceof VerificationInterrupted) {
      result.timedOut = error.timedOut;
      result.cancelled = !error.timedOut;
    }
    result.summary = [result.summary, (error as Error).message].filter(Boolean).join("\n");
  }
  return finalize(run);
}
