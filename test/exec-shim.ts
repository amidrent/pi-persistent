import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

// Shared by compiled tests and the Node 22.19+ mutation runner (native TS).
const base = path.resolve(import.meta.dirname, "..");
const packageRoot = path.basename(base) === "dist-test" ? path.dirname(base) : base;

export function probeExecutableRoot(root: string): void {
  const dir = mkdtempSync(path.join(root, "pi-exec-probe-"));
  try {
    const file = path.join(dir, "probe");
    writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const { error, status } = spawnSync(file);
    if (error) throw error;
    if (status !== 0) throw new Error(`probe exited ${status}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function findExecutableRoot(roots: readonly string[], probe = probeExecutableRoot): string {
  const failures: string[] = [];
  for (const root of new Set(roots)) {
    try {
      probe(root);
      return root;
    } catch (error) {
      failures.push(`${root}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`No executable root available. Tried: ${failures.join("; ")}`);
}

export function createExecutableShim(t: TestContext, name: string, script: string): void {
  const root = findExecutableRoot([os.tmpdir(), process.cwd(), packageRoot]);
  const bin = mkdtempSync(path.join(root, "pi-test-bin-"));
  const original = process.env.PATH;
  t.after(() => {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
    rmSync(bin, { recursive: true, force: true });
  });
  writeFileSync(path.join(bin, name), script, { mode: 0o700 });
  process.env.PATH = original ? bin + path.delimiter + original : bin;
}
