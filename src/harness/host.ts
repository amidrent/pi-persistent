import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WireAdapter } from "../model-layer/wire.ts";
import type { SessionState } from "../state/store.ts";
import type { GoalEventKind, GoalState } from "../types.ts";

/** The part of the goal loop used by slash commands and tools. */
export interface LoopHost {
  readonly pi: Pick<ExtensionAPI, "getFlag" | "on" | "registerCommand" | "registerFlag" |
    "registerShortcut" | "registerTool" | "setModel"> & Partial<Pick<ExtensionAPI, "getSettings" | "registerVirtualModel">>;
  readonly state: Pick<SessionState, "cancelPending" | "clear" | "create" | "data" | "forceWaveNextTurn" |
    "goal" | "goalGeneration" | "persistent" | "resume" | "setPersistent" | "transition">;
  readonly wire: Pick<WireAdapter, "allOpenAI" | "ledger">;
  persist(ctx: ExtensionContext): void;
  send(kind: GoalEventKind, goal: GoalState, triggerTurn: boolean): void;
  operation<T>(run: (signal: AbortSignal) => Promise<T>, native?: AbortSignal): Promise<T | undefined>;
}
