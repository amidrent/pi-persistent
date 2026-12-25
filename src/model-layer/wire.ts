import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRecord, type PersistentState } from "../types.ts";
import { anchorDigest, PersistentControls } from "./controls.ts";
import { resolvePhysicalModel } from "./virtual-models.ts";

type Route = "openai-responses" | "openai-codex-responses";
type ModelContext = Pick<ExtensionContext, "model" | "modelRegistry" | "thinkingLevel">;
type Body = Record<string, unknown> & { input: unknown[]; reasoning?: Record<string, unknown>; tools?: unknown[] };
type Mode = "disabled" | "experimental" | "off";

interface RouteInfo {
  model: Model<Route>;
  isOAuth: boolean;
  supportsConfigUpdate: boolean;
}

export interface RequestMeta {
  requestSeq: number;
  userTurnSeq: number;
  wireRoute: Route;
  wireModeUsed: Mode;
  isOAuth: boolean;
  provider: string;
  modelId: string;
  httpStatus: number | null;
}

interface EffortUpdate { beforeRawIndex: number; effort: string }

function validBody(payload: unknown): payload is Body {
  return isRecord(payload) && Array.isArray(payload.input)
    && (payload.reasoning == null || isRecord(payload.reasoning))
    && (payload.tools == null || Array.isArray(payload.tools));
}

export function matchesPersistentModel(model: Pick<Model<Api>, "provider" | "id">, patterns: readonly string[]): boolean {
  if (!patterns.length) return false;
  const id = model.id.toLowerCase();
  const qualified = `${model.provider.toLowerCase()}/${id}`;
  return patterns.some(pattern => {
    const value = pattern.toLowerCase();
    const target = value.includes("/") ? qualified : id;
    const star = value.indexOf("*");
    if (star === -1) return target === value;
    return star > 0 && star === value.length - 1 && target.startsWith(value.slice(0, star));
  });
}

export function resolveRoute(
  ctx: ModelContext, allOpenAI = false, extraPatterns: readonly string[] = [],
): RouteInfo | undefined {
  const model = resolvePhysicalModel(ctx);
  if (!model || (model.api !== "openai-responses" && model.api !== "openai-codex-responses")) return undefined;
  const eligible = allOpenAI || /^gpt-6\.3-astra(?:$|[-:])/i.test(model.id) || matchesPersistentModel(model, extraPatterns);
  if (!eligible) return undefined;
  const isOAuth = ctx.modelRegistry.isUsingOAuth(model);
  const physical = model as Model<Route>;
  const supportsConfigUpdate = physical.compat?.supportsMidConvoEffort === true &&
    (physical.api === "openai-codex-responses" || !isOAuth);
  return { model: physical, isOAuth, supportsConfigUpdate };
}

function effectiveMode(p: PersistentState, route: RouteInfo): Mode {
  if (!p.enabled) return "off";
  if (route.isOAuth || route.model.api === "openai-codex-responses") return "disabled";
  return (p.wireMode === "auto" ? p.fallbackWireMode : p.wireMode) ?? "disabled";
}

function isUpdate(item: unknown): item is Record<string, unknown> {
  return isRecord(item) && item.type === "configuration_update";
}

function splitInput(input: unknown[]) {
  const rawItems: unknown[] = [];
  const existingUpdates: EffortUpdate[] = [];
  for (const item of input) {
    if (!isUpdate(item)) rawItems.push(item);
    else if (isRecord(item.reasoning) && typeof item.reasoning.effort === "string") {
      existingUpdates.push({ beforeRawIndex: rawItems.length, effort: item.reasoning.effort });
    }
  }
  return { rawItems, existingUpdates };
}

function mappedEffort(route: RouteInfo, level: ModelContext["thinkingLevel"], baseline: string): string {
  if (!level) return baseline;
  const map = route.model.thinkingLevelMap;
  if (!map || !Object.hasOwn(map, level)) return level === "off" ? "none" : level;
  const mapped = map[level];
  if (typeof mapped === "string") return mapped;
  const clamped = clampThinkingLevel(route.model, level);
  if (typeof map[clamped] === "string") return map[clamped];
  if (clamped !== "off" && (!Object.hasOwn(map, clamped) || map[clamped] !== null)) return clamped;
  const rejected = (baseline === "none" && map.off === null) || (baseline === "minimal" && map.minimal === null);
  if (!rejected) return baseline;
  for (const candidate of getSupportedThinkingLevels(route.model)) {
    if (typeof map[candidate] === "string") return map[candidate];
  }
  return "low";
}

function withEffort(body: Body, effort: string): Body {
  return { ...body, reasoning: { ...body.reasoning, effort, summary: body.reasoning?.summary ?? "auto" } };
}

function updateItem(effort: string) {
  return { type: "configuration_update", reasoning: { effort } };
}

/** Reconstruct what was actually sent, independent of Pi's recorded ordinary thinking levels. */
class EffortLedger {
  baseline: string | null = null;
  updates: EffortUpdate[] = [];
  private lastRawCount = 0;
  private prefixAnchorDigest = "";
  private provider = "";
  private modelId = "";

  belongsTo(model: Model<Route>): boolean {
    return this.provider === model.provider && this.modelId === model.id;
  }

  private changed(model: Model<Route>, raw: unknown[]): boolean {
    // A one-item prompt may acquire its second item on the next turn.
    const prefix = raw.slice(0, Math.min(2, this.lastRawCount));
    return !this.baseline || this.lastRawCount > raw.length || !this.belongsTo(model) ||
      this.prefixAnchorDigest !== anchorDigest(prefix);
  }

  private replay(raw: unknown[], desired: string): unknown[] {
    const out: unknown[] = [];
    let cursor = 0;
    let effective = this.baseline;
    for (const { beforeRawIndex, effort } of this.updates) {
      while (cursor < beforeRawIndex) out.push(raw[cursor++]);
      out.push(updateItem(effort));
      effective = effort;
    }
    while (cursor < raw.length) out.push(raw[cursor++]);
    if (effective !== desired) {
      this.updates.push({ beforeRawIndex: raw.length, effort: desired });
      out.push(updateItem(desired));
    }
    return out;
  }

  apply(body: Body, route: RouteInfo, active: boolean, level: ModelContext["thinkingLevel"]) {
    const { rawItems, existingUpdates } = splitInput(body.input);
    const reset = this.changed(route.model, rawItems);
    if (reset) {
      this.modelId = route.model.id;
      this.provider = route.model.provider;
      this.baseline = typeof body.reasoning?.effort === "string" ? body.reasoning.effort : "high";
      this.updates = existingUpdates.filter(u => u.beforeRawIndex < rawItems.length);
    }
    this.lastRawCount = rawItems.length;
    this.prefixAnchorDigest = anchorDigest(rawItems.slice(0, 2));
    const desired = active ? "disabled" : mappedEffort(route, level, this.baseline!);
    const input = this.replay(rawItems, desired);
    return { body: withEffort({ ...body, input }, this.baseline!), reset };
  }
}

function withoutClock(tool: unknown): boolean {
  return !isRecord(tool) || tool.type !== "clock";
}

function withoutExperimental(body: Body, input = body.input): Body {
  const clean = { ...body, input };
  if (body.tools) clean.tools = body.tools.filter(withoutClock);
  if (body.reasoning) {
    const { experimental: _experimental, ...reasoning } = body.reasoning;
    clean.reasoning = reasoning;
  }
  return clean;
}

function directRequest(body: Body, mode: Mode): Body {
  const { rawItems: input, existingUpdates } = splitInput(body.input);
  const clean = withoutExperimental(body, input);
  if (mode === "off") {
    // Replay direct-mode anchors without a configuration_update or clock.
    // Pi puts the current effort in the final update when it pins a baseline.
    const current = existingUpdates.at(-1)?.effort;
    return current ? withEffort(clean, current) : clean;
  }
  const { effort: _effort, ...rest } = clean.reasoning ?? {};
  if (mode === "experimental") {
    const reasoning = { ...rest, experimental: { persistent: { deadline: "24h" } } };
    return { ...clean, reasoning, tools: [...(clean.tools ?? []), { type: "clock" }] };
  }
  return withEffort({ ...clean, reasoning: rest }, "disabled");
}

export class WireAdapter {
  ledger = new EffortLedger();
  readonly controls = new PersistentControls();
  lastRequestMeta: RequestMeta | null = null;
  allOpenAI = false;
  userTurnSeq = 0;
  private requestSeq = 0;
  private windowRoute?: string;

  reset(): void {
    this.controls.reset();
    this.ledger = new EffortLedger();
    this.windowRoute = undefined;
    this.lastRequestMeta = null;
  }

  response(status: number): void {
    if (this.lastRequestMeta) this.lastRequestMeta.httpStatus = status;
  }

  private transform(input: Body, options: { route: RouteInfo; mode: Mode; level: ModelContext["thinkingLevel"] }): Body {
    const { route, mode, level } = options;
    if (mode === "experimental" || !route.supportsConfigUpdate) {
      this.ledger = new EffortLedger();
      return directRequest(input, mode);
    }
    const bootstrap = this.ledger.baseline === null;
    const { body, reset } = this.ledger.apply(input, route, mode !== "off", level);
    if (bootstrap) this.controls.restoreEffortOffsets(this.ledger.updates);
    else if (reset) this.controls.reset();
    return withoutExperimental(body);
  }

  private get untouched(): boolean {
    return !this.controls.activeWindow && this.ledger.baseline === null;
  }

  private routeFor(payload: Body, ctx: ModelContext, extraPatterns: readonly string[]): RouteInfo | undefined {
    const route = resolveRoute(ctx, this.allOpenAI, extraPatterns);
    if (!route || (payload.model && payload.model !== route.model.id)) return undefined;
    const { model, isOAuth } = route;
    const key = `${model.provider}/${model.id}/${model.api}/${isOAuth}`;
    if (this.windowRoute !== key) this.reset();
    this.windowRoute = key;
    return route;
  }

  prepare(
    payload: unknown, ctx: ModelContext, persistent: PersistentState, now = Date.now(), extraPatterns: readonly string[] = [],
  ): Body | undefined {
    this.requestSeq++;
    this.lastRequestMeta = null;
    if (!persistent.enabled && this.untouched) return undefined;
    if (!validBody(payload)) return undefined;
    const route = this.routeFor(payload, ctx, extraPatterns);
    if (!route) return undefined;
    const { model, isOAuth } = route;
    const mode = effectiveMode(persistent, route);
    if (mode === "off" && this.untouched) return undefined;
    this.lastRequestMeta = {
      requestSeq: this.requestSeq, userTurnSeq: this.userTurnSeq, wireRoute: model.api, wireModeUsed: mode,
      isOAuth, provider: model.provider, modelId: model.id, httpStatus: null,
    };
    const body = this.transform(payload, { route, mode, level: ctx.thinkingLevel });
    return this.attachControls(body, persistent, now);
  }

  private attachControls(body: Body, persistent: PersistentState, now: number): Body | undefined {
    const input = this.controls.apply(body.input, persistent, now);
    if (!persistent.enabled && !this.controls.activeWindow) {
      this.reset();
      return undefined;
    }
    return { ...body, input };
  }
}

// Pi can wrap the error body in a status line or append context after it.
// Scan balanced objects so braces inside JSON strings cannot move the boundary.
function jsonEnd(text: string, start: number): number {
  let quoted = false;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (quoted && c === "\\") i++;
    else if (!quoted && c === "{") depth++;
    else if (!quoted && c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

function* objectsIn(text: string): Generator<Record<string, unknown>> {
  let start = text.indexOf("{");
  while (start >= 0) {
    const end = jsonEnd(text, start);
    if (end < 0) return;
    const json = text.slice(start, end);
    start = text.indexOf("{", end);
    try {
      const obj: unknown = JSON.parse(json);
      if (isRecord(obj)) yield obj;
    } catch {
      // Non-JSON diagnostics can still contain braces. Continue scanning.
      continue;
    }
  }
}

function contradictory(message: string): boolean {
  const named = /\binvalid\s+value(?:\s*:\s*['"`]?|\s+['"`])([\w-]+(?:\.[\w-]+)*)/gi;
  return Array.from(message.matchAll(named)).some(m => m[1].toLowerCase() !== "disabled");
}

function disabledError(error: Record<string, unknown>): boolean {
  const message = String(error.message);
  if (error.param !== "reasoning.effort" || !/\bdisabled\b/i.test(message)) return false;
  if (contradictory(message)) return false;
  return error.code == null || error.code === "invalid_value";
}

function textRejection(message: string): boolean {
  return /reasoning\.effort/i.test(message) || (/invalid value/i.test(message) && /effort/i.test(message));
}

function structuredRejection(message: string): boolean | undefined {
  let rejected: boolean | undefined;
  for (const object of objectsIn(message)) {
    const error = isRecord(object.error) ? object.error : object;
    if (disabledError(error)) return true;
    if ("param" in error || "code" in error || "message" in error) rejected = false;
  }
  return rejected;
}

export function isUnsupportedDisabledEffort400(httpStatus: number | null, message: string): boolean {
  if (httpStatus !== 400 || !/\bdisabled\b/i.test(message) || contradictory(message)) return false;
  if (/(account|organization|billing|permission|subscription)/i.test(message)) return false;
  return structuredRejection(message) ?? textRejection(message);
}
