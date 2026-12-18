import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import type { GoalState } from "../types.ts";
import { MAX_MASKED_LOGS, MAX_MASKED_TOOL_CHARS, normalizeMaskedLogRef } from "../state/store.ts";

interface LogLocation { cwd: string; sessionId: string }
interface Log { path?: string; error?: string }

function ensurePrivateDirectory(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o022) || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("Unsafe log directory");
  }
}

function saveLog(bytes: Buffer, location: LogLocation): Log {
  try {
    const { sessionId } = location;
    const safeId = /^[a-z0-9_-]{1,128}$/i.test(sessionId)
      ? sessionId : createHash("sha256").update(sessionId).digest("hex");
    const cwd = realpathSync(location.cwd);
    const root = path.join(realpathSync(os.tmpdir()), "pi-persistent-logs");
    const dir = path.join(root, safeId);
    const relative = path.relative(cwd, dir);
    if (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) {
      return { error: "temporary directory inside workspace" };
    }
    ensurePrivateDirectory(root);
    ensurePrivateDirectory(dir);
    const log = path.join(dir, `${randomUUID()}.log`);
    writeFileSync(log, bytes, { mode: 0o600, flag: "wx" });
    return { path: log };
  } catch (error) {
    return { error: (error as NodeJS.ErrnoException).code ?? "unsafe or inaccessible directory" };
  }
}

function lineLimits(bytes: Buffer) {
  let head = 0;
  let tail = bytes.length - (bytes.at(-1) === 10 ? 1 : 0);
  for (let i = 0; i < 20; i++) {
    head = bytes.indexOf(10, head) + 1;
    if (!head) break;
  }
  for (let i = 0; i < 35 && tail > 0; i++) {
    tail = bytes.lastIndexOf(10, tail - 1);
  }
  if (!head || tail < head) return { head: bytes.length, tail: bytes.length };
  return { head, tail: bytes.length - tail - 1 };
}

function retained(bytes: Buffer, available: number) {
  const limits = lineLimits(bytes);
  let head = Math.min(limits.head, Math.floor(available * 20 / 55));
  let tail = Math.min(limits.tail, available - head);
  head = Math.min(limits.head, available - tail);
  while (head && (bytes[head] & 0xc0) === 0x80) head--;
  while (tail && (bytes[bytes.length - tail] & 0xc0) === 0x80) tail--;
  return { head, tail };
}

export function maskText(text: string, limit: number, location: LogLocation) {
  if (limit <= 0 || Buffer.byteLength(text) <= limit) return undefined;
  const bytes = Buffer.from(text);
  const log = saveLog(bytes, location);
  const detail = log.path ? `Full log at ${log.path}` : `Full log unavailable (${log.error})`;
  const markers = [
    (n: number) => `\n[… ${n} bytes omitted. ${detail} …]\n`,
    (n: number) => `\n[${n} bytes omitted]\n`,
    (n: number) => `[+${n}B]`,
  ];
  const marker = markers.find(show => Buffer.byteLength(show(bytes.length)) <= limit) ?? (() => "");
  const { head, tail } = retained(bytes, limit - Buffer.byteLength(marker(bytes.length)));
  const omittedBytes = bytes.length - head - tail;
  const result = bytes.toString("utf8", 0, head) + marker(omittedBytes) + bytes.toString("utf8", bytes.length - tail);
  return { text: result, omittedBytes, logPath: log.path, savedBytes: bytes.length - Buffer.byteLength(result) };
}

function rememberLog(goal: GoalState, toolName: string | undefined, path: string | undefined, savedBytes: number): void {
  if (!path) return;
  const tool = toolName?.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_MASKED_TOOL_CHARS) || "tool";
  const ref = normalizeMaskedLogRef({ tool, path, savedBytes });
  if (!ref) return;
  const logs = (goal.recentMaskedLogs ?? []).filter(log => log.path !== path);
  logs.push(ref);
  goal.recentMaskedLogs = logs.slice(-MAX_MASKED_LOGS);
}

type MaskEvent = Pick<ToolResultEvent, "content"> &
  Partial<Pick<ToolResultEvent, "toolName" | "parentToolCallId" | "structuredContent">>;

function isMaskExempt(event: MaskEvent, goal: GoalState): boolean {
  if (goal.status !== "active" || goal.maskBytes <= 0) return true;
  if (event.parentToolCallId != null || event.toolName === "read") return true;
  return event.structuredContent !== undefined && event.toolName !== "bash" && event.toolName !== "powershell";
}

export function maskToolResult(
  event: MaskEvent, ctx: ExtensionContext, goal: GoalState | null,
): ToolResultEventResult | undefined {
  if (!goal || isMaskExempt(event, goal)) return undefined;
  const parts = event.content.filter(c => c.type === "text");
  if (!parts.length) return undefined;
  const masked = maskText(parts.map(p => p.text).join("\n"), goal.maskBytes, {
    sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd,
  });
  if (!masked) return undefined;
  goal.maskedToolOutputs++;
  goal.maskedBytesSaved += masked.savedBytes;
  rememberLog(goal, event.toolName, masked.logPath, masked.savedBytes);
  const first = event.content.findIndex(c => c.type === "text");
  const content = event.content.filter((c, index) => c.type !== "text" || index === first)
    .map(c => c.type === "text" ? { type: "text" as const, text: masked.text } : c);
  // Pi drops structured results on content replacement unless both fields are returned.
  return event.structuredContent === undefined ? { content } : { content, structuredContent: event.structuredContent };
}
