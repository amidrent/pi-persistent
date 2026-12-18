import { isRecord, type ToolActivityEntry } from "../types.ts";

const MAX_SCAN_ENTRIES = 2048;
const MAX_TOOL_ACTIVITY = 10;
const MAX_TOOL_ACTIVITY_BYTES = 1536;

export function escapePromptJson(data: unknown): string {
  return JSON.stringify(data).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
}

function lastCompaction(branch: readonly unknown[], end = branch.length): number {
  for (let i = end - 1; i >= 0; i--) {
    const entry = branch[i];
    if (isRecord(entry) && entry.type === "compaction") return i;
  }
  return -1;
}

export function branchBeforeLatestCompaction(branch: readonly unknown[]): readonly unknown[] {
  const last = lastCompaction(branch);
  return last < 0 ? branch : branch.slice(lastCompaction(branch, last) + 1, last);
}

type Replacement = Record<string, unknown> | null;

function latestEdits(entries: readonly unknown[], drafts: readonly unknown[]): Map<string, Replacement> {
  const edits = new Map<string, Replacement>();
  for (const batch of [entries, drafts]) {
    for (const edit of batch) {
      if (!isRecord(edit) || edit.type !== "context_edit" || typeof edit.targetId !== "string") continue;
      if (edit.replacement === null || isRecord(edit.replacement)) edits.set(edit.targetId, edit.replacement);
    }
  }
  return edits;
}

function label(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 64) : "";
}

function* toolCalls(content: unknown): Generator<[string, ToolActivityEntry]> {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!isRecord(block) || block.type !== "toolCall" || typeof block.id !== "string") continue;
    const tool = label(block.name);
    const callId = label(block.id);
    if (tool && callId) yield [block.id, { tool, callId, status: "unresolved" }];
  }
}

function unresolved(entry: ToolActivityEntry): boolean {
  return entry.status === "unresolved";
}

function prioritize(calls: ToolActivityEntry[]): ToolActivityEntry[] {
  const keep = new Set(calls.filter(unresolved).slice(-MAX_TOOL_ACTIVITY));
  for (let i = calls.length - 1; i >= 0 && keep.size < MAX_TOOL_ACTIVITY; i--) keep.add(calls[i]);
  const entries = calls.filter(call => keep.has(call));
  while (Buffer.byteLength(escapePromptJson(entries), "utf8") > MAX_TOOL_ACTIVITY_BYTES) {
    const resolved = entries.findIndex(entry => !unresolved(entry));
    entries.splice(Math.max(0, resolved), 1);
  }
  return entries;
}

export function collectToolActivity(branch: readonly unknown[], pendingDrafts: readonly unknown[] = []): ToolActivityEntry[] {
  const tail = branch.slice(-MAX_SCAN_ENTRIES);
  const entries = tail.slice(lastCompaction(tail) + 1);
  const edits = latestEdits(entries, pendingDrafts);
  const calls: ToolActivityEntry[] = [];
  // Pair by the full original ID. Sanitizing first could merge unrelated calls.
  const pending = new Map<string, ToolActivityEntry>();
  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
    const edit = typeof entry.id === "string" ? edits.get(entry.id) : undefined;
    if (edit === null) continue;
    const message = entry.message;
    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      const call = pending.get(message.toolCallId);
      if (call) call.status = message.isError ? "error" : "ok";
      pending.delete(message.toolCallId);
    } else if (message.role === "assistant") {
      for (const [id, call] of toolCalls(edit ? edit.content : message.content)) {
        calls.push(call);
        pending.set(id, call);
      }
    }
  }
  return prioritize(calls);
}
