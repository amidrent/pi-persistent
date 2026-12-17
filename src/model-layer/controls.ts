import { createHash } from "node:crypto";
import type { PersistentState } from "../types.ts";

export function anchorDigest(item: unknown): string {
  return createHash("sha256").update(JSON.stringify(item)).digest("hex").slice(0, 16);
}

type ControlKind = "activate" | "renew" | "deactivate";
interface Control {
  kind: ControlKind;
  anchorIndex: number;
  anchorDigest: string;
  content: string;
}

function content(kind: ControlKind, deadline: number | null): string {
  if (kind === "deactivate") {
    return "<persistent_mode>Persistent mode is off. Resume ordinary turn behavior.</persistent_mode>";
  }
  const until = new Date(deadline!).toISOString();
  return [
    "<persistent_mode>",
    "Keep working on the requested outcome while useful, authorized steps remain. Verify it against current evidence.",
    "Respect user changes, stops and budgets. Report concrete blockers and any unverified work.",
    "After compaction, re-read files or rerun checks before relying on missing details.",
    `Current deadline (UTC) ${until}.`,
    "</persistent_mode>",
  ].join("\n");
}

/** Anchors use positions in the reconstructed wire input, excluding our own controls. */
export class PersistentControls {
  private history: Control[] = [];
  private lastDeadline: number | null = null;

  get activeWindow(): boolean { return this.history.length !== 0; }

  reset(): void {
    this.history = [];
    this.lastDeadline = null;
  }

  // Direct mode anchored controls among raw items. A newly bootstrapped
  // ledger inserts historical updates before some of those same anchors.
  restoreEffortOffsets(updates: readonly { beforeRawIndex: number }[]): void {
    let offset = 0;
    for (const control of this.history) {
      while (offset < updates.length && updates[offset].beforeRawIndex <= control.anchorIndex) offset++;
      control.anchorIndex += offset;
    }
  }

  private change(p: PersistentState, now: number): ControlKind | undefined {
    const last = this.history.at(-1);
    const active = !!last && last.kind !== "deactivate";
    if (!p.enabled) return active ? "deactivate" : undefined;
    const halfLife = Math.floor(p.deadlineSec * 1000 / 2);
    if (p.deadlineAt === null || now >= p.deadlineAt - halfLife) {
      p.deadlineAt = now + p.deadlineSec * 1000;
    }
    if (!active) return "activate";
    return this.lastDeadline !== p.deadlineAt ? "renew" : undefined;
  }

  apply(input: unknown[], persistent: PersistentState, now = Date.now()): unknown[] {
    if (!input.length) return input;
    const stale = this.history.some(c => c.anchorIndex >= input.length ||
      anchorDigest(input[c.anchorIndex]) !== c.anchorDigest);
    if (stale) this.reset();
    const kind = this.change(persistent, now);
    if (kind) {
      this.lastDeadline = persistent.deadlineAt;
      this.history.push({
        kind, anchorIndex: input.length - 1, anchorDigest: anchorDigest(input.at(-1)),
        content: content(kind, this.lastDeadline),
      });
    }
    if (!this.activeWindow) return input;
    const output = input.slice();
    this.history.forEach((control, offset) => {
      output.splice(control.anchorIndex + 1 + offset, 0, { role: "developer", content: control.content });
    });
    return output;
  }
}
