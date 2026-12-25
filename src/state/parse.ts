import path from "node:path";
import type { GoalCommand, GoalRequest, PersistCommand } from "../types.ts";

function integer(raw: string, minimum = 1, maximum = Number.MAX_SAFE_INTEGER): number {
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < minimum || n > maximum) {
    throw new Error(`Expected an integer from ${minimum} to ${maximum}.`);
  }
  return n;
}

export function parseTokens(raw: string): number | undefined {
  const parts = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(raw.trim());
  if (!parts) return;
  const factor = { k: 1000, m: 1_000_000 }[parts[2].toLowerCase()] ?? 1;
  const tokens = Math.round(Number(parts[1]) * factor);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

// The latest derived timestamp is the fourth interval of a quota backoff.
export function validDuration(seconds: unknown): seconds is number {
  return typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0 &&
    Number.isFinite(new Date(Date.now() + seconds * 4000).valueOf());
}

export function parseDuration(raw: string): number | undefined {
  const parts = /^(\d+(?:\.\d+)?)([smhd]?)$/i.exec(raw.trim());
  if (!parts) return;
  const factor = { m: 60, h: 3600, d: 86400 }[parts[2].toLowerCase()] ?? 1;
  const seconds = Number(parts[1]) * factor;
  return validDuration(seconds) ? seconds : undefined;
}

function duration(value: string): number {
  const seconds = parseDuration(value);
  if (!seconds) throw new Error("Expected a positive duration in seconds, minutes, hours or days (e.g. 2h).");
  return seconds;
}

export function validDeliverablePath(raw: string): boolean {
  if (!raw.trim() || raw !== raw.trim() || raw.includes("\0")) return false;
  if (path.isAbsolute(raw) || path.win32.isAbsolute(raw) || /^[a-z]:/i.test(raw)) return false;
  const parts = raw.split(/[\\/]/);
  return !parts.includes("..") && parts.some(p => p !== "" && p !== ".");
}

interface Word {
  text: string;
  quoted: boolean;
}

// Group quoted flag values without evaluating shell substitutions. Single-quoted
// strings are literal, so a verifier can contain its own escapes and variables.
function readWord(source: string, offset: number): [Word, number] {
  let text = "";
  let quote = "";
  const quoted = /['"]/.test(source[offset]);
  while (offset < source.length) {
    const c = source[offset++];
    if (!quote && /\s/.test(c)) break;
    if (quote === c) {
      quote = "";
    } else if (startsQuote(c, text, quote)) {
      quote = c;
    } else if (c === "\\" && escaped(source[offset], quote)) {
      text += source[offset++];
    } else {
      text += c;
    }
  }
  if (quote) throw new Error("Unclosed quote.");
  return [{ text, quoted }, offset];
}

function startsQuote(c: string, text: string, quote: string): boolean {
  return !quote && (c === '"' || c === "'") && (!text || text.endsWith("="));
}

function escaped(next: string | undefined, quote: string): boolean {
  if (!next || quote === "'") return false;
  return quote ? next === '"' || next === "\\" : /[\s'"\\]/.test(next);
}

function words(source: string): Word[] {
  if (source.includes("\0")) throw new Error("NUL bytes are not allowed.");
  const result: Word[] = [];
  for (let i = 0; i < source.length;) {
    if (/\s/.test(source[i])) {
      i++;
      continue;
    }
    const [word, next] = readWord(source, i);
    result.push(word);
    i = next;
  }
  return result;
}

type Option = (request: GoalRequest, value: string) => void;
const booleanFlags = new Set(["persistent", "no-persistent", "escalate-persistent", "verify-all", "no-waves", "replace"]);
const resumeFlags = new Set(["wall", "tokens", "waves", "no-waves", "wave-turns", "max-turns", "wave-context"]);
const repeated = new Set(["verify", "deliverable"]);

const options = new Map<string, Option>([
  ["persistent", r => { r.persistent = true; }],
  ["no-persistent", r => { r.persistent = false; }],
  ["escalate-persistent", r => { r.escalatePersistent = true; }],
  ["replace", r => { r.replace = true; }],
  ["verify", (r, v) => { (r.config.verifyCmds ??= []).push(v); }],
  ["verify-all", r => { r.config.verifyAll = true; }],
  ["verify-timeout", (r, v) => { r.config.verifyTimeoutSec = duration(v); }],
  ["deliverable", (r, v) => {
    if (!validDeliverablePath(v)) throw new Error("Use a relative workspace path without '..' segments.");
    (r.config.deliverables ??= []).push(v);
  }],
  ["tokens", (r, v) => {
    const n = parseTokens(v);
    if (!n) throw new Error("Expected a positive token budget (e.g. 50k).");
    r.config.tokenBudget = n;
  }],
  ["wall", (r, v) => { r.config.wallBudgetSec = v === "0" ? null : duration(v); }],
  ["waves", (r, v) => {
    r.config.maxWaves = integer(v, 0);
    r.config.wavesDisabled = false;
  }],
  ["no-waves", r => { r.config.wavesDisabled = true; }],
  ["wave-turns", (r, v) => { r.config.maxTurnsPerWave = integer(v, 0); }],
  ["wave-context", (r, v) => {
    r.config.waveContextPct = v.trim().toLowerCase() === "auto" ? "auto" : integer(v.replace(/%$/, ""), 1, 100);
  }],
  ["no-progress", (r, v) => { r.config.maxNoProgress = integer(v); }],
  ["mask-bytes", (r, v) => { r.config.maskBytes = integer(v, 0); }],
  ["quota-waits", (r, v) => { r.config.maxQuotaWaits = integer(v, 0); }],
  ["quota-backoff", (r, v) => { r.config.quotaBackoffSec = duration(v); }],
]);

function isFlag(word?: Word): boolean {
  return !!word && !word.quoted && word.text.startsWith("--");
}

function hasTokenSuffix(value: string, next?: Word): boolean {
  return /^\d+(\.\d+)?$/.test(value) && !!next && !next.quoted && /^[km]$/i.test(next.text);
}

function flagValue(name: string, inline: string | undefined, rest: Word[]): string {
  if (booleanFlags.has(name)) {
    if (inline !== undefined) throw new Error("This option takes no value.");
    return "";
  }
  const value = inline ?? (isFlag(rest[0]) ? "" : rest.shift()?.text);
  if (!value?.trim()) throw new Error("Missing value.");
  if (name === "tokens" && hasTokenSuffix(value, rest[0])) {
    return value + rest.shift()!.text;
  }
  return value;
}

function flagHandler(name: string, resume: boolean, seen: Set<string>): Option {
  const canonical = name === "max-turns" ? "wave-turns" : name;
  const apply = options.get(canonical);
  if (!apply || (resume && !resumeFlags.has(name))) throw new Error(`Unexpected option --${name}.`);
  const key = canonical === "escalate-persistent" ? "persistent" : canonical.replace(/^no-(waves|persistent)$/, "$1");
  if (seen.has(key) && !repeated.has(name)) throw new Error(`Duplicate or conflicting --${name}.`);
  seen.add(key);
  return apply;
}

function parseFlags(rest: Word[], resume: boolean): GoalRequest {
  const request: GoalRequest = { objective: "", config: {} };
  const seen = new Set<string>();
  const text: string[] = [];
  while (rest.length) {
    const word = rest.shift()!;
    if (!isFlag(word)) {
      text.push(word.text);
      continue;
    }
    if (word.text === "--") {
      text.push(...rest.map(w => w.text));
      break;
    }
    const [, name, inline] = /^--([^=]*)(?:=([\s\S]*))?$/.exec(word.text)!;
    const apply = flagHandler(name, resume, seen);
    try {
      const value = flagValue(name, inline, rest);
      if (resume && name === "tokens" && value === "0") request.config.tokenBudget = null;
      else apply(request, value);
    } catch (error) {
      throw new Error(`--${name} ${(error as Error).message}`);
    }
  }
  request.objective = text.join(" ").trim();
  return request;
}

function statusBar(args: Word[]): GoalCommand {
  const value = args[1]?.text ?? "toggle";
  if (args.length > 2 || !["on", "off", "toggle"].includes(value)) {
    return { kind: "error", error: "Use /goal statusbar [on|off|toggle]." };
  }
  return { kind: "statusbar", value: value as "on" | "off" | "toggle" };
}

function simpleCommand(name: string): name is "pause" | "clear" | "wave" | "status" {
  return ["pause", "clear", "wave", "status"].includes(name);
}

const subcommands = new Set(["status", "pause", "resume", "clear", "wave", "statusbar"]);

function parseGoalWords(args: Word[]): GoalCommand {
  if (!args.length) return { kind: "status" };
  const head = args[0];
  const lower = head.text.toLowerCase();
  if (!head.quoted && subcommands.has(lower) && head.text !== lower) {
    return { kind: "error", error: "Goal subcommands are lowercase. Use /goal <lower> or quote/use -- to create a goal." };
  }
  const first = head.quoted ? "" : head.text;
  if (first === "statusbar") return statusBar(args);
  if (first === "resume") {
    const { objective, config } = parseFlags(args.slice(1), true);
    if (objective) throw new Error("Use /goal resume [--tokens N] [--wall D] [--waves N|--no-waves] [--wave-turns N] [--wave-context auto|N%].");
    return { kind: "resume", limits: config };
  }
  if (simpleCommand(first)) {
    if (args.length > 1) throw new Error(`Use /goal ${first} without arguments.`);
    return { kind: first };
  }
  const request = parseFlags(args, false);
  if (!request.objective) throw new Error("Use /goal [options] <objective>.");
  return { kind: "create", request };
}

export function parseGoal(args: string): GoalCommand {
  try {
    return parseGoalWords(words(args));
  } catch (error) {
    return { kind: "error", error: (error as Error).message };
  }
}

function simplePersist(value: string): value is "on" | "off" | "status" {
  return ["on", "off", "status"].includes(value);
}

export function parsePersist(args: string): PersistCommand {
  if (!args.trim()) return { kind: "toggle" };
  const [kind, value = "", extra] = args.trim().split(/\s+/);
  const error = "Use /persist [on|off|status|deadline 24h|wire auto|disabled|experimental].";
  if (extra) return { kind: "error", error };
  if (!value && simplePersist(kind)) return { kind };
  if (kind === "wire" && ["auto", "disabled", "experimental"].includes(value)) {
    return { kind, mode: value as "auto" | "disabled" | "experimental" };
  }
  if (kind === "deadline") {
    const seconds = parseDuration(value);
    if (seconds) return { kind, seconds };
  }
  return { kind: "error", error };
}
