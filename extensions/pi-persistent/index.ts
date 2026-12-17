import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCommands } from "../../src/harness/commands.ts";
import { GoalLoop } from "../../src/harness/loop.ts";
import { registerTools } from "../../src/harness/tools.ts";
import { registerVirtualModels } from "../../src/model-layer/virtual-models.ts";
import { registerRenderer } from "../../src/ui/render.ts";

export default function piPersistent(pi: ExtensionAPI): void {
  const loop = new GoalLoop(pi);
  registerVirtualModels(pi);
  registerRenderer(pi);
  registerTools(loop);
  registerCommands(loop);
  loop.register();
}
