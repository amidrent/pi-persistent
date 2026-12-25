import type { GoalState } from "../types.ts";
import type { VerificationResult } from "../verify/runner.ts";

// A successful HTTP handshake can still carry a permanent API error in SSE.
// Match status syntax, not arbitrary numbers in validation messages.
export const permanentErrors = [
  /^(?:http(?:\/\d(?:\.\d)?)?\s+)?(?:400|401|403|404)\b/i,
  /\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?|error(?:[ _-]?code)?)\s*[:=(]?\s*(?:400|401|403|404)\b|\(\s*(?:400|401|403|404)\s*\)/i,
  /\b(?:invalid_request_error|authentication_error|permission_error|not_found_error)\b/i,
];
export const permanentStatuses = [400, 401, 403, 404];
export const retryableStatuses = [408, 500, 502, 503, 504, 520, 522, 524, 525, 529];
const transientErrors = [
  /^(?:http(?:\/\d(?:\.\d)?)?\s+)?(?:408|500|502|503|504|520|522|524|525|529)\b/i,
  /\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?|error(?:[ _-]?code)?)\s*[:=(]?\s*(?:408|500|502|503|504|520|522|524|525|529)\b|\(\s*(?:408|500|502|503|504|520|522|524|525|529)\s*\)/i,
  /\b(?:502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout)\b/i,
  /stream ended before a terminal response event/i,
  /(?:temporarily|service)[ _-]unavailable|subscription_sharing_user_unavailable/i,
  /\bUNAVAILABLE\b/,
];
const transportErrors = [
  /(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)(?![a-z0-9_])/i,
  /fetch failed|socket hang up|socket connection was closed|connection reset by peer|connection[ _-](?:error|refused|lost|closed)|other side closed/i,
  /websocket[ _-](?:closed|error|connection[ _-]limit[ _-]reached)/i,
  /stream disconnected before completion|stream ended before message_stop|ended the response before it was complete|upstream_stream_read_error|upstream[ _-]request[ _-]failed/i,
  /(?:server|internal)[ _-]error|request timed out|\btimed out\b/i,
];
const hardQuotaErrors = [
  /\b(?:GoUsageLimitError|FreeUsageLimitError|insufficient_quota)\b/i,
  /Monthly usage limit reached|Monthly Google AI Ultra allowance reached/i,
  /reached (?:your monthly|today's) .*?(?:allowance|limit)/i,
  /is not available on the .* plan|out of budget/i,
];

export function isPayloadTooLarge(status: number | null, text: string): boolean {
  return status === 413 ||
    /^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))/i.test(text) ||
    /(?<![a-z0-9_])request_too_large(?![a-z0-9_])/i.test(text) ||
    /decoded body exceeds \d+ bytes/i.test(text) ||
    /request bodies must be at most/i.test(text);
}

export function isHardQuotaExhaustion(text: string): boolean {
  return hardQuotaErrors.some(pattern => pattern.test(text));
}

export function rateLimited(status: number | null, text: string): boolean {
  if (status !== null && (status === 429 || retryableStatuses.includes(status))) return true;
  if (status !== null && permanentStatuses.includes(status)) return false;
  if (permanentErrors.some(pattern => pattern.test(text))) return false;
  return /\b429\b|(?:usage|rate)[ _-]limit|overloaded/i.test(text) ||
    transientErrors.some(pattern => pattern.test(text)) || transportErrors.some(pattern => pattern.test(text));
}

export function countFailure(goal: GoalState, hash: string): void {
  goal.noProgressStreak = goal.lastErrorHash === hash ? goal.noProgressStreak + 1 : 1;
  goal.lastErrorHash = hash;
}

export function hasProvenWorkspaceChange(goal: GoalState, result: VerificationResult): boolean {
  if (goal.initialWorkspaceFpState === "legacy") return true;
  if (goal.initialWorkspaceFpState === "incomplete") return false;
  if (goal.initialWorkspaceFpVersion !== 2) return false;
  const { preFp, postFp } = result;
  return preFp.complete && postFp.complete &&
    (preFp.fp !== goal.initialWorkspaceFp || postFp.fp !== goal.initialWorkspaceFp);
}

// Pi 1.10 RPC waits for idle before session_shutdown. Observe close only while
// work is outstanding; never read stdin or change default signal handling.
export function observeRpcClose(abort: () => void): () => void {
  const signals = (["SIGTERM", "SIGHUP"] as const).filter(s => process.listenerCount(s) > 0);
  process.stdin.once("end", abort);
  for (const signal of signals) process.once(signal, abort);
  return () => {
    process.stdin.off("end", abort);
    for (const signal of signals) process.off(signal, abort);
  };
}
