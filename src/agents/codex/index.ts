/**
 * Codex CLI plugin — packages everything Codex-specific behind the
 * AgentPlugin contract.
 *
 * Symmetric with `src/agents/claude/index.ts`: nothing outside this
 * directory should import from `src/agents/codex/...` directly. Shared
 * infra (proxy server, codespace manager, IPC handlers, renderer)
 * consumes the exported `codexPlugin` through the `AgentPlugin`
 * interface only.
 */
import type { Hono } from "hono";
import type { CopilotClient } from "../../copilot/client";
import type { TokenManager } from "../../copilot/token-manager";
import {
  getCodexOpenaiPassthrough,
  getCodexRequiresOpenaiAuth,
  getCodexShowLegacyModels,
  getShowCodexGeminiReasoning,
} from "../../store/app-store";
import type { AgentModelInfo, AgentPlugin } from "../types";
import {
  applyCodexConfig,
  createCatalogSyncCoordinator,
  getCodexConfigSnippet,
  removeCodexConfig,
  syncCodexModelCatalog,
  writeModelToCodexConfig,
} from "./local-config";
import { fetchAvailableCodexModels } from "./models";
import {
  CODEX_VERIFY_MARKER_COMMAND,
  buildRemoveCodexConfigScript,
  buildUpdateCodexModelScript,
  buildWriteCodexConfigScript,
} from "./remote-config";
import { registerCodexModelsRoute } from "./routes/models";
import { registerResponsesRoute } from "./routes/responses";
import { CopilotResponsesClient } from "./responses-client";
import {
  OpenAIPassthroughClient,
  loadOpenAICodexCatalogEntries,
} from "./openai-passthrough";

const openAIPassthroughClient = new OpenAIPassthroughClient();

const syncCodexCatalogGuarded = createCatalogSyncCoordinator({
  isPassthroughEnabled: getCodexOpenaiPassthrough,
  loadOpenAIEntries: () =>
    loadOpenAICodexCatalogEntries({ includeLegacy: getCodexShowLegacyModels() }),
  syncCatalog: syncCodexModelCatalog,
});

export const codexPlugin: AgentPlugin = {
  id: "codex",
  displayName: "Codex CLI",
  /**
   * Codex routes mount under `/codex/v1/...` so they never collide with
   * Claude's Anthropic-native `/v1/...` routes. The prefix is implicit in
   * the per-route paths (Hono doesn't support a `basePath` on a `Hono`
   * instance after construction); we still record it on the plugin for
   * documentation / future routing introspection.
   */
  routePrefix: "/codex",
  modelHint: "Codex CLI will use this model",

  registerRoutes(app: Hono, getClient: () => CopilotClient | null): void {
    registerResponsesRoute(app, () => {
      const client = getClient();
      if (!client) return null;
      return {
        responses: new CopilotResponsesClient(client.getTokenManager()),
        chat: client,
        openai: openAIPassthroughClient,
        isOpenAIPassthroughEnabled: getCodexOpenaiPassthrough,
        allowLegacyModels: getCodexShowLegacyModels,
        showGeminiReasoning: getShowCodexGeminiReasoning(),
      };
    });
    registerCodexModelsRoute(
      app,
      () => {
        const client = getClient();
        if (!client) return null;
        return client.getTokenManager();
      },
      {
        getIncludeLegacyModels: getCodexShowLegacyModels,
        getAdditionalOpenAIEntries: async () => {
          if (!getCodexOpenaiPassthrough()) return [];
          return loadOpenAICodexCatalogEntries({
            includeLegacy: getCodexShowLegacyModels(),
          });
        },
      },
    );
  },

  async fetchModels(tokenManager: TokenManager): Promise<AgentModelInfo[]> {
    const models = await fetchAvailableCodexModels(tokenManager, {
      includeLegacy: getCodexShowLegacyModels(),
    });
    return syncCodexCatalogGuarded(models);
  },

  localConfig: {
    apply: (port) =>
      applyCodexConfig(port, {
        requiresOpenaiAuth: getCodexRequiresOpenaiAuth(),
      }),
    remove: removeCodexConfig,
    writeModel: writeModelToCodexConfig,
    getSnippet: (port, modelId, options) =>
      getCodexConfigSnippet(port, modelId, {
        ...options,
        requiresOpenaiAuth: getCodexRequiresOpenaiAuth(),
      }),
  },

  remoteConfig: {
    /**
     * Codex is additive: a Codex remote-config write failure must NOT
     * tear down a working Claude connection. The codespace manager honours
     * this flag — the tunnel stays up and a warning is logged.
     */
    criticalForTunnel: false,
    buildWriteScript: buildWriteCodexConfigScript,
    buildVerifyMarkerCommand: () => CODEX_VERIFY_MARKER_COMMAND,
    buildUpdateModelScript: buildUpdateCodexModelScript,
    buildRemoveScript: buildRemoveCodexConfigScript,
  },
};
