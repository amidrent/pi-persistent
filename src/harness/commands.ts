import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseGoal, parsePersist } from "../state/parse.ts";
import type { GoalRequest, GoalState, PersistCommand } from "../types.ts";
import { resolveRoute } from "../model-layer/wire.ts";
import { isOwnedVirtual, resolvePhysicalModel } from "../model-layer/virtual-models.ts";
import { describeGoal } from "../ui/render.ts";
import type { LoopHost } from "./host.ts";

function routeName(loop: LoopHost, ctx: ExtensionContext): string {
  const route = resolveRoute(ctx, loop.wire.allOpenAI);
  if (!route) return "non-astra";
  if (route.model.api === "openai-codex-responses") return "codex";
  return route.isOAuth ? "oauth" : "sk-api";
}

function describePersistent(loop: LoopHost, ctx: ExtensionContext): string {
  const p = loop.state.persistent;
  const name = routeName(loop, ctx);
  const mode = p.wireMode === "auto" ? p.fallbackWireMode ?? "disabled" : p.wireMode;
  const remaining = p.deadlineAt ? Math.max(0, Math.ceil((p.deadlineAt - Date.now()) / 1000)) : 0;
  const ledger = loop.wire.ledger;
  return [
    `Persistent ${p.enabled ? "on" : "off"} (${p.origin ?? "unlinked"}) · ${name}`,
    `Wire ${p.wireMode} · ${name === "sk-api" ? mode : name === "non-astra" ? "passthrough" : "disabled"}`,
    `Deadline ${p.deadlineSec}s · ${remaining}s remaining`,
    `Ledger ${ledger.baseline ?? "unpinned"} · ${ledger.updates.length} updates`,
  ].join("\n");
}

function configure(loop: LoopHost, command: PersistCommand, ctx: ExtensionContext): void {
  const p = loop.state.persistent;
  if (command.kind === "error") ctx.ui.notify(command.error, "warning");
  if (command.kind === "deadline") {
    p.deadlineSec = command.seconds;
    if (p.enabled) p.deadlineAt = Date.now() + p.deadlineSec * 1000;
  }
  if (command.kind === "wire") {
    p.wireMode = command.mode;
    p.fallbackWireMode = null;
  }
}

export function applyFlags(loop: LoopHost, ctx: ExtensionContext, restored: boolean): void {
  const { pi, state } = loop;
  loop.wire.allOpenAI = pi.getFlag("persistent-all-openai") === true;
  if (!restored) {
    const deadline = pi.getFlag("persistent-deadline");
    const wire = pi.getFlag("persistent-wire");
    if (typeof deadline === "string") configure(loop, parsePersist(`deadline ${deadline}`), ctx);
    if (typeof wire === "string") configure(loop, parsePersist(`wire ${wire}`), ctx);
    if (pi.getFlag("persistent") === true) state.setPersistent("cli");
  }
  if (isOwnedVirtual(ctx.model) && state.persistent.origin !== "manual") state.setPersistent("manual");
}

async function switchPersistent(loop: LoopHost, ctx: ExtensionContext, enabled: boolean): Promise<void> {
  loop.state.setPersistent(enabled ? "manual" : null);
  if (enabled || !isOwnedVirtual(ctx.model)) return;
  const target = resolvePhysicalModel(ctx);
  if (!target || !await loop.pi.setModel(target)) {
    ctx.ui.notify("Persistent mode is off. Could not select the physical Astra model.", "warning");
  }
}

async function persistCommand(loop: LoopHost, args: string, ctx: ExtensionContext) {
  const cmd = parsePersist(args);
  if (cmd.kind === "error") return ctx.ui.notify(cmd.error, "warning");
  if (cmd.kind === "status") return ctx.ui.notify(describePersistent(loop, ctx), "info");
  if (cmd.kind === "deadline" || cmd.kind === "wire") {
    configure(loop, cmd, ctx);
  } else {
    const enabled = cmd.kind === "on" || (cmd.kind === "toggle" && !loop.state.persistent.enabled);
    await switchPersistent(loop, ctx, enabled);
  }
  loop.persist(ctx);
  ctx.ui.notify(describePersistent(loop, ctx), "info");
}

async function canReplace(current: GoalState, request: GoalRequest, ctx: ExtensionContext): Promise<boolean> {
  if (request.replace || current.status === "complete") return true;
  if (ctx.mode === "tui" && ctx.hasUI) {
    return ctx.ui.confirm("Replace active goal?", `Current goal\n${current.objective}\n\nNew goal\n${request.objective}`);
  }
  ctx.ui.notify("An unfinished goal is active. Pass --replace or run /goal clear first.", "warning");
  return false;
}

async function create(loop: LoopHost, request: GoalRequest, ctx: ExtensionContext): Promise<void> {
  const { state } = loop;
  const before = state.goalGeneration;
  if (state.goal && !await canReplace(state.goal, request, ctx)) return;
  if (state.goalGeneration !== before) return ctx.ui.notify("The goal changed. Check /goal status.", "warning");
  const goal = state.create(request);
  loop.persist(ctx);
  loop.send("active", goal, true);
}

function pause(loop: LoopHost, goal: GoalState, ctx: ExtensionContext): void {
  loop.state.cancelPending();
  if (goal.status !== "active" && goal.status !== "usage_limited") {
    return ctx.ui.notify(`Goal is ${goal.status}.`, "info");
  }
  loop.state.transition("paused");
  loop.persist(ctx);
  loop.send("paused", goal, false);
}

function forceWave(loop: LoopHost, ctx: ExtensionContext, goal: GoalState): void {
  if (goal.status !== "active") return ctx.ui.notify("Resume the goal before rotating waves.", "warning");
  loop.state.cancelPending();
  loop.state.forceWaveNextTurn = true;
  if (ctx.isIdle()) loop.send("continuation", goal, true);
  else ctx.ui.notify("Wave change requested at the next boundary.", "info");
}

function toggleBar(loop: LoopHost, ctx: ExtensionContext, value: string): void {
  const { data } = loop.state;
  data.statusBarEnabled = value === "toggle" ? !data.statusBarEnabled : value === "on";
  loop.persist(ctx);
  ctx.ui.notify(`Goal status bar ${data.statusBarEnabled ? "on" : "off"}.`, "info");
}

async function goalCommand(loop: LoopHost, args: string, ctx: ExtensionContext): Promise<void> {
  const cmd = parseGoal(args);
  const { state } = loop;
  if (cmd.kind === "error") return ctx.ui.notify(cmd.error, "warning");
  if (cmd.kind === "status") return ctx.ui.notify(describeGoal(state.data), "info");
  if (cmd.kind === "statusbar") return toggleBar(loop, ctx, cmd.value);
  if (cmd.kind === "create") return create(loop, cmd.request, ctx);
  const goal = state.goal;
  if (!goal) return ctx.ui.notify("No goal is set.", "warning");
  if (cmd.kind === "pause") return pause(loop, goal, ctx);
  if (cmd.kind === "clear") {
    state.clear();
    loop.persist(ctx);
    return loop.send("cleared", goal, false);
  }
  if (cmd.kind === "resume") {
    state.cancelPending();
    const problem = state.resume(cmd.limits);
    if (problem) return ctx.ui.notify(problem, "warning");
    loop.persist(ctx);
    return loop.send("resumed", goal, ctx.isIdle());
  }
  forceWave(loop, ctx, goal);
}

function completions(values: string[]) {
  return (prefix: string) => {
    const matches = values.filter(v => v.startsWith(prefix)).map(value => ({ value, label: value }));
    return matches.length ? matches : null;
  };
}

export function registerCommands(loop: LoopHost): void {
  const { pi } = loop;
  pi.registerFlag("persistent", { type: "boolean", description: "Enable persistent reasoning" });
  pi.registerFlag("persistent-deadline", { type: "string", description: "Renewable deadline (default 24h)" });
  pi.registerFlag("persistent-wire", { type: "string", description: "auto, disabled or experimental" });
  pi.registerFlag("persistent-all-openai", { type: "boolean", description: "Allow other Responses models" });
  pi.registerShortcut("alt+shift+p", {
    description: "Toggle persistent reasoning", handler: ctx => persistCommand(loop, "", ctx),
  });
  pi.registerCommand("persist", {
    description: "Toggle persistent reasoning or inspect the wire mode and deadline",
    getArgumentCompletions: completions(["on", "off", "status", "deadline ", "wire auto", "wire disabled", "wire experimental"]),
    handler: (args, ctx) => persistCommand(loop, args, ctx),
  });
  pi.registerCommand("goal", {
    description: "Start, inspect, pause, resume, rotate or clear a verifiable goal",
    getArgumentCompletions: completions(["status", "statusbar", "statusbar on", "statusbar off", "statusbar toggle",
      "pause", "resume", "clear", "wave", "--persistent ", "--verify ", "--deliverable ", "--replace ",
      "--wave-turns ", "--wave-context "]),
    handler: (args, ctx) => goalCommand(loop, args, ctx),
  });
  pi.on("model_select", (event, ctx) => {
    if (!isOwnedVirtual(event.model)) return;
    loop.state.setPersistent("manual");
    loop.persist(ctx);
  });
}
