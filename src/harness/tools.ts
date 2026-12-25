import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { effectiveVerifyDeadlineMs, hardLimit } from "../state/store.ts";
import type { GoalState } from "../types.ts";
import { runVerification, type VerificationResult } from "../verify/runner.ts";
import type { LoopHost } from "./host.ts";
import { mechanical } from "./prompts.ts";

export function syncGoalTools(pi: ExtensionAPI, active: boolean): void {
  const original = pi.getActiveTools();
  const desired = new Set(original);
  const registered = typeof pi.getAllTools === "function"
    ? new Set(pi.getAllTools().map(tool => tool.name)) : undefined;
  const canAdd = (name: string) => registered === undefined || registered.has(name);
  if (canAdd("create_goal")) desired.add("create_goal");
  for (const name of ["get_goal", "update_goal"]) {
    if (active && canAdd(name)) desired.add(name);
    else desired.delete(name);
  }
  if (desired.size !== original.length || original.some(name => !desired.has(name))) {
    pi.setActiveTools([...desired]);
  }
}

export function recordVerification(goal: GoalState, result: VerificationResult): void {
  goal.lastWorkspaceFp = result.preFp.fp;
  goal.lastWorkspaceFpComplete = result.preFp.complete && result.postFp.complete;
  goal.lastVerifyStatus = result.passed ? "pass" : "fail";
  goal.lastVerifyExitCode = result.exitCode;
  goal.lastVerifySummary = result.summary.slice(0, 3072);
  goal.lastErrorTail = result.passed ? null : result.tail;
  goal.verifiedCompleteFp = result.passed && goal.lastWorkspaceFpComplete ? result.postFp.fp : null;
  goal.verifiedCompleteGen = result.passed ? goal.generation : null;
  goal.updatedAt = Date.now();
}

function reply(text: string, isError = false): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details: {}, isError };
}

function report(goal: GoalState | null): AgentToolResult<unknown> {
  const remainingTokens = goal?.tokenBudget == null ? null : Math.max(0, goal.tokenBudget - goal.tokensUsed);
  const details = { goal: structuredClone(goal), remainingTokens };
  return { content: [{ type: "text", text: JSON.stringify(details) }], details };
}

function rejection(result: VerificationResult) {
  const detail = result.tail.endsWith(result.summary) ? result.tail : [result.summary, result.tail].join("\n");
  return reply(`Completion rejected. ${detail}`, true);
}

function requestCheckpoint(loop: LoopHost, ctx: ExtensionContext, note: unknown, signal?: AbortSignal) {
  const goal = loop.state.goal;
  if (goal?.status !== "active") return reply("No active goal.", true);
  if (signal?.aborted) return reply("Checkpoint cancelled.", true);
  if (hardLimit(goal)) return reply("Goal budget reached. No checkpoint recorded.", true);
  const trimmed = typeof note === "string" ? note.trim() : "";
  if (!trimmed || trimmed.includes("\0")) return reply("A nonempty note is required when status is checkpoint.", true);
  goal.handoffNote = trimmed.slice(0, 2048);
  goal.updatedAt = Date.now();
  loop.persist(ctx);
  return reply("Checkpoint saved for compaction and wave handoffs.");
}

function requestBlock(loop: LoopHost, ctx: ExtensionContext, value: unknown, signal?: AbortSignal) {
  const goal = loop.state.goal;
  if (goal?.status !== "active") return reply("No active goal.", true);
  if (signal?.aborted) return reply("Block request cancelled.", true);
  if (hardLimit(goal)) return reply("Goal budget reached. No blocker recorded.", true);
  const reason = typeof value === "string" ? value.trim() : "";
  if (!reason || reason.includes("\0")) return reply("A concrete nonempty reason is required when status is blocked.", true);
  loop.recordPendingBlock(goal, reason.slice(0, 1024));
  goal.verifiedCompleteGen = goal.verifiedCompleteFp = null;
  loop.persist(ctx);
  return reply("Blocker recorded. Report the concrete blocker and current evidence now. The goal will stop as blocked at settlement.");
}

async function requestCompletion(loop: LoopHost, ctx: ExtensionContext, native?: AbortSignal) {
  const goal = loop.state.goal;
  if (goal?.status !== "active") return reply("No active goal.", true);
  if (native?.aborted) return reply("Completion cancelled.", true);
  if (hardLimit(goal)) return reply("Goal budget reached. No completion recorded.", true);
  if (mechanical(goal)) {
    const startGen = loop.state.goalGeneration;
    const deadlineMs = effectiveVerifyDeadlineMs(goal);
    const result = await loop.operation(signal => runVerification(goal, ctx.cwd, { signal, deadlineMs }), native);
    if (!result || result.cancelled || loop.state.goalGeneration !== startGen) {
      return reply("Verification cancelled or goal changed. No completion recorded.", true);
    }
    if (hardLimit(goal)) return reply("Goal budget reached. No completion recorded.", true);
    recordVerification(goal, result);
    if (!result.passed) {
      goal.falseDoneIntercepts++;
      loop.escalateToPersistent(ctx, goal, "verification failed");
      loop.persist(ctx);
      return rejection(result);
    }
  } else {
    goal.verifiedCompleteGen = goal.generation;
  }
  loop.persist(ctx);
  return reply("Completion requested. Report the evidence now. The goal will be checked at settlement.");
}

function validTokens(tokens?: number): boolean {
  return tokens === undefined || (Number.isSafeInteger(tokens) && tokens > 0);
}

function registerCreation(loop: LoopHost): void {
  loop.pi.registerTool({
    name: "create_goal", label: "Create goal",
    description: "Start a durable goal only at the user's explicit request. Include outcomes, evidence, scope and stop conditions.",
    parameters: Type.Object({
      objective: Type.String({ minLength: 1 }),
      tokenBudget: Type.Optional(Type.Integer({ minimum: 1, description: "Only when explicitly requested" })),
    }, { additionalProperties: false }),
    executionMode: "sequential",
    async execute(...args) {
      const [, params, signal, , ctx] = args;
      if (signal?.aborted) return reply("Creation cancelled.", true);
      const objective = params.objective.trim();
      if (!objective || objective.includes("\0")) return reply("A nonempty objective is required.", true);
      const { tokenBudget } = params;
      if (!validTokens(tokenBudget)) {
        return reply("Expected a positive integer tokenBudget.", true);
      }
      const current = loop.state.goal;
      if (current && current.status !== "complete") {
        return reply("An unfinished goal exists. Ask the user to use /goal --replace or /goal clear.", true);
      }
      const goal = loop.state.create({ objective, config: { tokenBudget: tokenBudget ?? null } });
      loop.claimActiveRun(goal.id);
      loop.persist(ctx);
      if (ctx.isIdle()) loop.dispatchPursuit(ctx, "active", goal);
      else loop.send("active", goal, false);
      return report(goal);
    },
  });
}

export function registerTools(loop: LoopHost): void {
  registerCreation(loop);
  loop.pi.registerTool({
    name: "get_goal", label: "Get goal", defaultActive: false,
    description: "Read the active goal, verification status, wave and remaining budget.",
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute() { return report(loop.state.goal); },
  });
  loop.pi.registerTool({
    name: "update_goal", label: "Update goal", defaultActive: false,
    description: "Request completion after checking every requirement against current evidence. Use blocked only for an external blocker " +
      "or missing user decision, never for fixable test or build failures while authorized steps remain. " +
      "Use checkpoint to save progress for compaction or the next wave.",
    parameters: Type.Object({
      status: StringEnum(["complete", "blocked", "checkpoint"] as const),
      note: Type.Optional(Type.String({
        description: "Required when status is checkpoint: concise summary of proven progress, ruled-out hypotheses, and next steps for compaction or wave handoffs.",
      })),
      reason: Type.Optional(Type.String({
        description: "Required when status is blocked: concrete external blocker or missing user decision preventing authorized progress.",
      })),
    }, { additionalProperties: false }),
    executionMode: "sequential",
    async execute(...args) {
      const [, params, signal, , ctx] = args;
      if (params.status === "checkpoint") return requestCheckpoint(loop, ctx, params.note, signal);
      if (params.status === "blocked") return requestBlock(loop, ctx, params.reason, signal);
      if (params.status !== "complete") return reply("Expected status complete, blocked or checkpoint.", true);
      loop.clearPendingBlock();
      return requestCompletion(loop, ctx, signal);
    },
  });
}
