import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  BeforeAgentStartEvent, BoundaryState, ContextEvent, ExtensionContext, TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { anchorDigest } from "../model-layer/controls.ts";
import type { RequestMeta } from "../model-layer/wire.ts";
import { EVENT_TYPE, isRecord } from "../types.ts";

type Message = ContextEvent["messages"][number];
export interface GoalStart { goalId: string; generation: number }
export interface Turn { id: string; message: AssistantMessage; requestSeq?: number }

export const CANCELLED_START = "pi-persistent-cancelled-start";

export const CONTRACT_TYPE = "pi-persistent-contract";

export function endsWithGoalUpdate(event: TurnEndEvent): boolean {
  const last = event.toolResults.at(-1);
  return last?.toolName === "update_goal" && last.isError === false;
}

export function correlation(details: unknown): details is GoalStart & Record<string, unknown> {
  return isRecord(details) && typeof details.goalId === "string" && typeof details.generation === "number";
}

export function pursuitDetails(details: unknown): details is GoalStart {
  if (!correlation(details)) return false;
  const { kind } = details;
  return kind === "active" || kind === "resumed" || kind === "continuation";
}

export function pursuitTrigger(event: BeforeAgentStartEvent): GoalStart | undefined {
  if (event.messageType !== "custom" || event.message.customType !== EVENT_TYPE) return undefined;
  const { details } = event.message;
  return pursuitDetails(details) ? details : undefined;
}

export function triggerKey({ goalId, generation }: GoalStart): string {
  return `${goalId}:${generation}`;
}

export function externalInput(message: Message): boolean {
  return message.role === "user" || (message.role === "custom" &&
    message.customType !== EVENT_TYPE && message.customType !== CONTRACT_TYPE);
}

// Pi merges real extension steering and passive notes into the same preview.
// Only the next turn or agent_settled tells us which one it was.
export function pendingInput(ctx: ExtensionContext, event: BoundaryState) {
  const user = ctx.hasPendingMessages();
  const external = user || (event.context.pendingMessages?.some(externalInput) ?? false);
  return { user, external };
}

export function isForeignCompactionGuard(message: Message, compactionId: string | null): boolean {
  return compactionId !== null && message.role === "custom" && message.display === false &&
    message.customType !== CONTRACT_TYPE && message.customType !== EVENT_TYPE &&
    isRecord(message.details) && message.details.compactionId === compactionId;
}

export function isContract(message: Message): boolean {
  return message.role === "custom" && message.customType === CONTRACT_TYPE;
}

// Pi can report the first entry with an equal summary in session_compact.
// Bind to the actual projected boundary and message, not the event's entry.
export function latestCompaction(ctx: ExtensionContext): { id: string; digest: string } | undefined {
  const manager = ctx.sessionManager;
  if (typeof manager.buildSessionProjection === "function") {
    const first = manager.buildSessionProjection()?.entries[0];
    if (first?.sourceEntry.type !== "compaction" || typeof first.sourceEntry.id !== "string") return undefined;
    const summary = first.messages.find(m => m.role === "compactionSummary");
    return summary ? { id: first.sourceEntry.id, digest: anchorDigest(summary) } : undefined;
  }
  const entries = manager.getBranch();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "compaction" || typeof entry.id !== "string" || typeof entry.summary !== "string") continue;
    const summary = { role: "compactionSummary", summary: entry.summary, tokensBefore: entry.tokensBefore,
      timestamp: new Date(entry.timestamp).getTime() };
    return { id: entry.id, digest: anchorDigest(summary) };
  }
  return undefined;
}

export function summaryIndex(messages: ContextEvent["messages"]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "compactionSummary") return i;
  }
  return -1;
}

// Pi projects the latest summary, then retained entries, then post-compaction messages.
// Count actual contributions (including context edits), not raw branch positions.
export function boundaryPosition(ctx: ExtensionContext, keep: (message: Message) => boolean): number {
  const projection = ctx.sessionManager.buildSessionProjection?.();
  const compaction = projection?.entries[0]?.sourceEntry;
  if (!projection || compaction?.type !== "compaction") return 0;
  const counts = new Map<string, number>();
  for (const { sourceEntry, messages } of projection.entries) {
    if (messages.length) counts.set(sourceEntry.id, messages.filter(m => m.role !== "system" && keep(m)).length);
  }
  let position = 0;
  for (const entry of ctx.sessionManager.getBranch()) {
    position += counts.get(entry.id) ?? 0;
    if (entry.id === compaction.id) return position;
  }
  return 0;
}

export function contractPosition(ctx: ExtensionContext, messages: Message[], summary: number,
  boundary: { keep: (message: Message) => boolean; compactionId: string | null }): number {
  let at = Math.min(Math.max(summary + 1, boundaryPosition(ctx, boundary.keep)), messages.length);
  while (at < messages.length) {
    const message = messages[at];
    if (message.role !== "toolResult" && !isForeignCompactionGuard(message, boundary.compactionId)) break;
    at++;
  }
  return at;
}

export function visible(message?: AssistantMessage): string {
  return message?.content.filter(item => item.type === "text").map(item => item.text).join("\n") ?? "";
}

export function lastAssistant(event: BoundaryState): Turn | undefined {
  const entries = event.context.contextEntries;
  for (let i = entries.length - 1; i >= 0; i--) {
    const { sourceEntry, messages } = entries[i];
    const message = messages.find(m => m.role === "assistant");
    if (message) return { message, id: sourceEntry.id };
  }
  return undefined;
}

export function sameRequest(meta: RequestMeta, turn: Turn | undefined, last: Turn | undefined): turn is Turn {
  if (!turn || !last || last.id !== turn.id || last.requestSeq !== meta.requestSeq) return false;
  const { message } = turn;
  return message.stopReason === "error" && message.model === meta.modelId &&
    message.api === meta.wireRoute && message.provider === meta.provider;
}
