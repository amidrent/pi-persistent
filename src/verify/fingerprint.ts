import { execFile } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { checkTime, inspectDeliverable, VerificationInterrupted, type Deadline } from "./deliverables.ts";

const exec = promisify(execFile);
const MAX_FILE = 10 * 1024 * 1024;
const MAX_ENTRIES = 20_000;

export interface Fingerprint {
  fp: string;
  complete: boolean;
  reason?: string;
}

interface Workspace {
  cwd: string;
  hash: Hash;
  budget: Deadline;
  count: number;
  incomplete?: string;
}

function section(work: Workspace, key: string, data: string | Buffer): void {
  work.hash.update(JSON.stringify([key, Buffer.byteLength(data)])).update("\0").update(data);
}

async function git(work: Workspace, args: string[], expectedExit?: number): Promise<Buffer | undefined> {
  checkTime(work.budget);
  const remaining = work.budget.deadlineMs - Date.now();
  try {
    const { stdout } = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd: work.cwd, encoding: "buffer", signal: work.budget.signal, maxBuffer: 4 << 20,
      timeout: Math.max(1, Math.min(15_000, remaining)), killSignal: "SIGKILL",
    });
    checkTime(work.budget);
    return stdout;
  } catch (error) {
    checkTime(work.budget);
    const failure = error as { code?: number; killed?: boolean };
    if (failure.killed && remaining <= 15_000) throw new VerificationInterrupted(true);
    if (expectedExit !== undefined && failure.code === expectedExit) return undefined;
    throw error;
  }
}

function sameFile(info: Stats, expected: Stats): boolean {
  return info.isFile() && info.ino === expected.ino && info.dev === expected.dev && info.size === expected.size;
}

async function hashFile(work: Workspace, file: string, expected: Stats): Promise<void> {
  if (expected.size > MAX_FILE) {
    work.incomplete ??= "File exceeds 10 MiB";
    return;
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!sameFile(info, expected)) {
      throw new Error("File changed before hashing");
    }
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(Math.min(65_536, info.size));
    let left = info.size;
    while (left > 0) {
      checkTime(work.budget);
      const { bytesRead } = await handle.read(chunk, 0, Math.min(left, chunk.length));
      if (!bytesRead) throw new Error("Short read while hashing");
      hash.update(chunk.subarray(0, bytesRead));
      left -= bytesRead;
    }
    const end = await handle.stat();
    if (end.ctimeMs !== info.ctimeMs || end.size !== info.size) throw new Error("File changed during hashing");
    section(work, "sha256", hash.digest());
  } finally {
    await handle.close();
  }
}

async function hashEntry(work: Workspace, name: string, file: string, info: Stats): Promise<void> {
  checkTime(work.budget);
  section(work, "entry", JSON.stringify([name, info.mode, info.isFile() ? info.size : 0]));
  if (info.isSymbolicLink()) section(work, "symlink", await readlink(file));
  else if (info.isFile()) await hashFile(work, file, info);
  else if (!info.isDirectory()) work.incomplete ??= "Special file in workspace";
}

async function walkDirectory(work: Workspace, dir: string): Promise<void> {
  checkTime(work.budget);
  const children = (await readdir(path.join(work.cwd, dir))).sort();
  work.count += children.length;
  if (work.count > MAX_ENTRIES) throw new Error("Workspace exceeds 20000 entries");
  for (const child of children) {
    if (child === ".git") continue;
    const name = path.join(dir, child);
    const file = path.join(work.cwd, name);
    const info = await lstat(file);
    await hashEntry(work, name, file, info);
    if (info.isDirectory()) await walkDirectory(work, name);
  }
}

async function hashDirty(work: Workspace, root: string, raw: Buffer): Promise<void> {
  // --no-renames gives exactly one NUL-terminated pathname per status record.
  const status = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  const records = status.split("\0").filter(Boolean).sort();
  work.count += records.length;
  if (work.count > MAX_ENTRIES) throw new Error("Workspace exceeds 20000 entries");
  for (const record of records) {
    checkTime(work.budget);
    const name = record.slice(3);
    if (!name || record[2] !== " ") throw new Error("Malformed git status");
    const file = path.join(root, name);
    try {
      const info = await lstat(file);
      if (info.isDirectory()) work.incomplete ??= "Dirty submodule or nested repository";
      await hashEntry(work, name, file, info);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !record.slice(0, 2).includes("D")) throw error;
      section(work, "deleted", name);
    }
  }
}

async function hashGit(work: Workspace, root: string): Promise<void> {
  const head = await git(work, ["rev-parse", "--verify", "-q", "HEAD"], 1);
  section(work, "HEAD", head ?? "UNBORN");
  const status = await git(work, ["status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--", "."]);
  section(work, "status", status!);
  await hashDirty(work, root, status!);
  if (work.incomplete) return;
  const flags = ["--raw", "--no-abbrev", "--no-ext-diff", "--no-textconv", "--no-renames", "-z", "--", "."];
  section(work, "unstaged", (await git(work, ["diff", ...flags]))!);
  section(work, "staged", (await git(work, ["diff", "--cached", ...flags]))!);
}

async function hashArtifacts(work: Workspace, deliverables: readonly string[]): Promise<void> {
  for (const name of [...deliverables].sort()) {
    section(work, "deliverable", name);
    try {
      await inspectDeliverable(work.cwd, name, work.budget, async node => {
        if (node.link) section(work, "link", await readlink(path.join(work.cwd, node.name)));
        section(work, "target", path.relative(work.cwd, node.target));
        await hashEntry(work, node.name, node.target, node.info);
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      section(work, "missing", name);
    }
  }
}

export async function computeWorkspaceFingerprint(
  cwd: string, deliverables: readonly string[] = [], budget: Deadline = { deadlineMs: Infinity },
): Promise<Fingerprint> {
  const work: Workspace = { cwd, budget, hash: createHash("sha256"), count: 0 };
  try {
    checkTime(budget);
    work.cwd = await realpath(cwd);
    const root = await git(work, ["rev-parse", "--show-toplevel"], 128);
    if (root) await hashGit(work, root.toString().replace(/\n$/, ""));
    else await walkDirectory(work, "");
    await hashArtifacts(work, deliverables);
  } catch (error) {
    if (error instanceof VerificationInterrupted) throw error;
    work.incomplete ??= (error as Error).message;
  }
  checkTime(budget);
  const fp = work.hash.digest("hex");
  return work.incomplete ? { fp, complete: false, reason: work.incomplete } : { fp, complete: true };
}
