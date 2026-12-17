import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function outputTail(output: string): string {
  const lines = output.trim().split("\n").slice(-40).join("\n");
  const bytes = Buffer.from(lines);
  let i = Math.max(0, bytes.length - 3072);
  while ((bytes[i] & 0xc0) === 0x80) i++;
  return bytes.subarray(i).toString();
}

export function normalizeErrorTail(tail: string): string {
  return stripVTControlCharacters(tail)
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<TIME>")
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<TIME>")
    .replace(/\b\d+(?:\.\d+)?(?:ns|us|µs|ms|s)\b/g, "<DUR>")
    .replace(/\b0x[\da-f]{6,}\b/gi, "<HEX>")
    .replace(/[ \t\r]+$/gm, "")
    .replace(/^\n+|\n+$/g, "");
}

export function errorHash(workspaceFP: string, exitCode: number, normalizedTail: string): string {
  return sha256(`${workspaceFP}\nexit=${exitCode}\n${normalizedTail}`);
}

export function normalizeVisibleText(text: string): string {
  return normalizeErrorTail(text).trim().replace(/\s+/g, " ");
}

export function turnDigest(workspaceFP: string, visibleText: string): string {
  return sha256(workspaceFP + "\n" + normalizeVisibleText(visibleText));
}
