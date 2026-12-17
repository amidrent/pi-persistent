import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const PHYSICAL = "gpt-6.3-astra";
const VIRTUAL = "gpt-6.3-astra-persistent";
const PROVIDERS = ["openai", "openai-codex"] as const;
const OWNED_VIRTUAL_MODELS = new Set(PROVIDERS.map(provider => `${provider}/${VIRTUAL}`));

export function isOwnedVirtual(model?: Model<Api>): boolean {
  return model?.api === "pi-virtual" && OWNED_VIRTUAL_MODELS.has(`${model.provider}/${model.id}`);
}

export function resolvePhysicalModel(ctx: Pick<ExtensionContext, "model" | "modelRegistry">): Model<Api> | undefined {
  const { model } = ctx;
  if (model?.api !== "pi-virtual") return model;
  if (!isOwnedVirtual(model)) return undefined;
  const physical = ctx.modelRegistry.find(model.provider, PHYSICAL);
  if (physical?.provider !== model.provider || physical.id !== PHYSICAL || physical.api === "pi-virtual") return undefined;
  return physical;
}

export function registerVirtualModels(pi: ExtensionAPI): void {
  for (const provider of PROVIDERS) {
    pi.registerVirtualModel({
      provider, id: VIRTUAL, name: "GPT-6.3 Astra Persistent",
      thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      route(request, ctx) {
        const model = resolvePhysicalModel({ model: request.model, modelRegistry: ctx.modelRegistry });
        if (!model) throw new Error(`Missing physical model ${provider}/${PHYSICAL}.`);
        return { model, thinkingLevel: request.thinkingLevel };
      },
    });
  }
}
