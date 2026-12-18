import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  ASTRA_PROVIDERS, isOwnedVirtual, PHYSICAL_ASTRA_ID, resolveVirtualModelLimits, validModelLimits,
  VIRTUAL_ASTRA_ID, type ModelLimits,
} from "../state/pi-config.ts";

export { ASTRA_PROVIDERS, isOwnedVirtual, PHYSICAL_ASTRA_ID, VIRTUAL_ASTRA_ID };

type Registrar = Pick<ExtensionAPI, "registerVirtualModel">;
type Registry = Pick<ExtensionContext["modelRegistry"], "find">;
const signatures = new WeakMap<object, Map<string, string>>();

export function resolvePhysicalModel(ctx: Pick<ExtensionContext, "model" | "modelRegistry">): Model<Api> | undefined {
  const { model } = ctx;
  if (model?.api !== "pi-virtual") return model;
  if (!isOwnedVirtual(model)) return undefined;
  return findPhysical(ctx.modelRegistry, model.provider);
}

function findPhysical(registry: Registry, provider: string): Model<Api> | undefined {
  const physical = registry.find(provider, PHYSICAL_ASTRA_ID);
  if (physical?.provider !== provider || physical.id !== PHYSICAL_ASTRA_ID || physical.api === "pi-virtual") return undefined;
  return physical;
}

function register(pi: Registrar, provider: string, { contextWindow, maxTokens, input }: ModelLimits): void {
  const previous = signatures.get(pi) ?? new Map<string, string>();
  const signature = JSON.stringify([contextWindow, maxTokens, input]);
  if (previous.get(provider) === signature) return;
  pi.registerVirtualModel({
    provider, id: VIRTUAL_ASTRA_ID, name: "GPT-6.3 Astra Persistent", contextWindow, maxTokens, input: [...input],
    thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    route(request, ctx) {
      const model = resolvePhysicalModel({ model: request.model, modelRegistry: ctx.modelRegistry });
      if (!model) throw new Error(`Missing physical model ${provider}/${PHYSICAL_ASTRA_ID}.`);
      return { model, thinkingLevel: request.thinkingLevel };
    },
  });
  previous.set(provider, signature);
  signatures.set(pi, previous);
}

export function registerVirtualModels(pi: Registrar, options?: { agentDir?: string }): void {
  for (const provider of ASTRA_PROVIDERS) register(pi, provider, resolveVirtualModelLimits(provider, PHYSICAL_ASTRA_ID, options));
}

export function syncVirtualModelsFromRegistry(pi: Registrar, registry: Registry): void {
  for (const provider of ASTRA_PROVIDERS) {
    const physical = findPhysical(registry, provider);
    if (physical && validModelLimits(physical)) register(pi, provider, physical);
  }
}
