import { createAutoRecallHandler, type AutoRecallContext, type AutoRecallEvent } from "./src/auto-recall.js";
import { buildPromptSection, resolveFlushPlan, TOOL_NAMES } from "./src/capability.js";
import { openFusion } from "./src/fusion.js";
import { createMemoryTools, OWNER_ID, type OpenProvider, type ToolContext } from "./src/tools.js";
import { listWikiCorpora, wikiBackends } from "./src/wiki.js";
import type { MemfusionConfig, MemoryProviderOpenParams } from "./src/types.js";

export { createAutoRecallHandler, formatAutoRecallBlock } from "./src/auto-recall.js";
export {
  BACKEND_RUNTIME_OVERRIDES_SYMBOL,
  createFusionHandle,
  fuseCapabilities,
  openFusion,
  registerBackendRuntimeOverride,
} from "./src/fusion.js";
export { fuseRankedLists } from "./src/rank.js";
export { fromOwnerReference, toOwnerReference } from "./src/references.js";
export { rerankHits } from "./src/rerank.js";
export {
  buildStoreToolSpec,
  detectConfiguredStoreFields,
  fuseStoreFields,
  validateStoreRequest,
} from "./src/store-schema.js";

/** The parts of the OpenClaw plugin API this plugin uses. */
type MemfusionPluginApi = {
  pluginConfig?: unknown;
  logger?: { info?: (message: string) => void; warn?: (message: string) => void };
  registerMemoryCapability(capability: {
    providerRuntime: { open(params: MemoryProviderOpenParams): Promise<unknown> };
    promptBuilder?: (params: { availableTools: Set<string> }) => string[];
    providerFlushPlanResolver?: (params: unknown) => unknown;
    recallToolNames?: readonly string[];
    deterministicRecallToolName?: string;
  }): void;
  registerTool(
    tool: { contextVersion: 2; create(ctx: ToolContext): unknown },
    options: { name: string },
  ): void;
  on?(
    event: "before_prompt_build",
    handler: (event: AutoRecallEvent, ctx: AutoRecallContext) => Promise<{ prependContext: string } | undefined>,
    options?: { timeoutMs?: number },
  ): void;
};

const loadOpenProvider = async (): Promise<OpenProvider> => {
  const sdk = (await import("openclaw/plugin-sdk/memory-host-search")) as unknown as {
    getActiveMemoryProvider: OpenProvider;
  };
  return sdk.getActiveMemoryProvider;
};

export function registerMemfusion(api: MemfusionPluginApi, openProvider: () => Promise<OpenProvider> = loadOpenProvider) {
  const config = (api.pluginConfig ?? {}) as MemfusionConfig;
  api.registerMemoryCapability({
    providerRuntime: {
      open: async (params) => openFusion(OWNER_ID, params, config, wikiBackends(params, await listWikiCorpora())),
    },
    promptBuilder: buildPromptSection,
    providerFlushPlanResolver: resolveFlushPlan,
    recallToolNames: ["memory_search", "memory_get"],
    deterministicRecallToolName: "memory_search",
  });
  const opener: OpenProvider = async (params) => (await openProvider())(params);
  for (const [index, name] of TOOL_NAMES.entries()) {
    api.registerTool(
      {
        contextVersion: 2,
        create: (ctx) => createMemoryTools(ctx, opener, config)?.[index] ?? null,
      },
      { name },
    );
  }
  if (config.autoRecall?.enabled === true && typeof api.on === "function") {
    api.on("before_prompt_build", createAutoRecallHandler(opener, config), {
      timeoutMs: (config.autoRecall.timeoutMs ?? 1_500) + 500,
    });
  }
}

const plugin = {
  id: OWNER_ID,
  name: "Memory Fusion",
  description: "Searches every connected OpenClaw memory plugin at once and merges the results.",
  kind: "memory" as const,
  register(api: MemfusionPluginApi) {
    registerMemfusion(api);
  },
};

export default plugin;
