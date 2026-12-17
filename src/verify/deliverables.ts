import { lstatSync, realpathSync, readdirSync, type Stats } from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { validDeliverablePath } from "../state/parse.ts";

export interface Deadline {
  deadlineMs: number;
  signal?: AbortSignal;
}

export class VerificationInterrupted extends Error {
  constructor(readonly timedOut: boolean) {
    super(timedOut ? "Verification timed out" : "Verification cancelled");
  }
}

export function checkTime(budget: Deadline): void {
  if (budget.signal?.aborted) throw new VerificationInterrupted(false);
  if (Date.now() >= budget.deadlineMs) throw new VerificationInterrupted(true);
}

export function insideWorkspace(realCwd: string, realTarget: string): boolean {
  const relative = path.relative(realCwd, realTarget);
  if (!relative || path.isAbsolute(relative)) return false;
  return relative !== ".." && !relative.startsWith(".." + path.sep);
}

interface Artifact {
  name: string;
  target: string;
  info: Stats;
  link: boolean;
}
type Visitor = (artifact: Artifact) => Promise<void>;

interface Traversal {
  root: string;
  budget: Deadline;
  visit?: Visitor;
  directories: Set<string>;
  entries: number;
}

function confined(root: string, file: string): string {
  const target = realpathSync(file);
  if (!insideWorkspace(root, target)) throw new Error("Path escapes the workspace");
  return target;
}

function resolveArtifact(root: string, name: string): Artifact {
  const file = path.join(root, name);
  const entry = lstatSync(file);
  const target = confined(root, file);
  const link = entry.isSymbolicLink();
  const info = link ? lstatSync(target) : entry;
  if (!info.isFile() && !info.isDirectory()) throw new Error("Expected a regular file or directory");
  return { name, target, info, link };
}

async function walk(tree: Traversal, name: string): Promise<boolean> {
  if (++tree.entries % 64 === 0) await setImmediate();
  checkTime(tree.budget);
  const node = resolveArtifact(tree.root, name);
  await tree.visit?.(node);
  if (node.info.isFile()) return node.info.size > 0;
  if (tree.directories.has(node.target)) throw new Error(`Directory cycle at ${name}`);
  tree.directories.add(node.target);
  const children = readdirSync(node.target).sort();
  let hasNonEmpty = false;
  for (const child of children) {
    if (await walk(tree, path.join(name, child))) hasNonEmpty = true;
  }
  tree.directories.delete(node.target);
  return hasNonEmpty;
}

/** Follow internal links only. Every descendant is checked even after finding a nonempty child. */
export async function inspectDeliverable(cwd: string, name: string, budget: Deadline, visit?: Visitor): Promise<boolean> {
  if (!validDeliverablePath(name)) throw new Error("Expected a relative path without '..' or NUL");
  checkTime(budget);
  const root = realpathSync(cwd);
  let parent = root;
  for (const part of path.normalize(name).split(path.sep).slice(0, -1)) {
    parent = confined(root, path.join(parent, part));
  }
  const nonempty = await walk({ root, budget, visit, directories: new Set(), entries: 0 }, name);
  checkTime(budget);
  return nonempty;
}

export async function checkDeliverables(cwd: string, paths: readonly string[], budget: Deadline = { deadlineMs: Infinity }) {
  const issues: string[] = [];
  for (const name of paths) {
    try {
      if (!await inspectDeliverable(cwd, name, budget)) issues.push(`Empty deliverable ${name}`);
    } catch (error) {
      if (error instanceof VerificationInterrupted) throw error;
      const detail = (error as NodeJS.ErrnoException).code === "ENOENT" ? "Missing" : (error as Error).message;
      issues.push(`${detail} (deliverable ${name})`);
    }
  }
  checkTime(budget);
  return issues;
}
