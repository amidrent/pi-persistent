import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveVirtualModelLimits, validModelLimits, type ModelLimits } from "../state/pi-config.ts";

const PHYSICAL = "gpt-6.3-astra";
const VIRTUAL = "gpt-6.3-astra-persistent";
const PROVIDERS = ["openai", "openai-codex"] as const;
const OWNED_VIRTUAL_MODELS = new Set(PROVIDERS.map(provider => `${provider}/${VIRTUAL}`));

type Registrar = Pick<ExtensionAPI, "registerVirtualModel">;
type Registry = Pick<ExtensionContext["modelRegistry"], "find">;
const signatures = new WeakMap<object, Map<string, string>>();

export function isOwnedVirtual(model?: Model<Api>): boolean {
  return model?.api === "pi-virtual" && OWNED_VIRTUAL_MODELS.has(`${model.provider}/${model.id}`);
}

export function resolvePhysicalModel(ctx: Pick<ExtensionContext, "model" | "modelRegistry">): Model<Api> | undefined {
  const { model } = ctx;
  if (model?.api !== "pi-virtual") return model;
  if (!isOwnedVirtual(model)) return undefined;
  return findPhysical(ctx.modelRegistry, model.provider);
}

function findPhysical(registry: Registry, provider: string): Model<Api> | undefined {
  const physical = registry.find(provider, PHYSICAL);
  if (physical?.provider !== provider || physical.id !== PHYSICAL || physical.api === "pi-virtual") return undefined;
  return physical;
}

function register(pi: Registrar, provider: string, { contextWindow, maxTokens, input }: ModelLimits): void {
  const previous = signatures.get(pi) ?? new Map<string, string>();
  const signature = JSON.stringify([contextWindow, maxTokens, input]);
  if (previous.get(provider) === signature) return;
  pi.registerVirtualModel({
    provider, id: VIRTUAL, name: "GPT-6.3 Astra Persistent", contextWindow, maxTokens, input: [...input],
    thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    route(request, ctx) {
      const model = resolvePhysicalModel({ model: request.model, modelRegistry: ctx.modelRegistry });
      if (!model) throw new Error(`Missing physical model ${provider}/${PHYSICAL}.`);
      return { model, thinkingLevel: request.thinkingLevel };
    },
  });
  previous.set(provider, signature);
  signatures.set(pi, previous);
}

export function registerVirtualModels(pi: Registrar, options?: { agentDir?: string }): void {
  for (const provider of PROVIDERS) register(pi, provider, resolveVirtualModelLimits(provider, PHYSICAL, options));
}

export function syncVirtualModelsFromRegistry(pi: Registrar, registry: Registry): void {
  for (const provider of PROVIDERS) {
    const physical = findPhysical(registry, provider);
    if (physical && validModelLimits(physical)) register(pi, provider, physical);
  }
}
