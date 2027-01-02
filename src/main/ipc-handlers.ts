import { ipcMain, shell, BrowserWindow, app } from "electron";
import type { IpcChannels } from "../shared/ipc-channels";
import {
  requestDeviceCode,
  pollForAccessToken,
  getGitHubUsername,
  checkTokenScopes,
  requestCodespaceDeviceCode,
  pollForCodespaceAccessToken,
} from "../copilot/auth";
import { TokenManager } from "../copilot/token-manager";
import { CopilotClient } from "../copilot/client";
import { ProxyServer } from "../proxy/server";
import {
  getGithubToken,
  setGithubToken,
  getCodespaceToken,
  setCodespaceToken,
  getCodespaceAutoBridgeEnabled,
  setCodespaceAutoBridgeEnabled,
  getProxyPort,
  getAutoStart,
  setAutoStart,
  getShowCodexGeminiReasoning,
  setShowCodexGeminiReasoning,
  getCodexRequiresOpenaiAuth,
  setCodexRequiresOpenaiAuth,
  getCodexOpenaiPassthrough,
  setCodexOpenaiPassthrough,
  getCodexShowLegacyModels,
  setCodexShowLegacyModels,
  getSelectedModel,
  setSelectedModel,
  getAllSelectedModels,
  getSelectedModelContextWindow,
  setSelectedModelContextWindow,
} from "../store/app-store";
import type {
  AuthStatus,
  ProxyStatus,
  AppConfig,
  RequestLogEntry,
} from "../shared/types";
import { CodespaceManager, type AgentModelMap, type AgentModelOptionsMap } from "../codespace/codespace-manager";
import { checkGhCli } from "../codespace/gh-cli";
import { VsCodeCodespaceDetector } from "../codespace/vscode-detector";
import { AutoBridgeOrchestrator } from "../codespace/auto-bridge";
import type { CodespaceConnection, CodespaceInfo, GhCliStatus } from "../codespace/types";
import { claudePlugin } from "../agents/claude";
import { codexPlugin } from "../agents/codex";
import {
  dshPlugin,
  fetchDshCatalogModels,
  getDshSyncStatus,
  syncDshLocalConfig,
  type DshSyncResult,
  type DshSyncStatus,
} from "../agents/dsh";
import {
  type AgentAppConfig,
  type AgentDescriptor,
  type AgentId,
  type AgentPlugin,
  type ProxyRoutePlugin,
  type AgentWriteModelOptions,
  describeAgent,
} from "../agents/types";
import {
  logRendererMessage,
  saveDiagnosticLog,
} from "./diagnostics";
import type { DiagnosticLogLevel, DiagnosticLogSaveResult } from "../shared/types";

/**
 * Order matters: plugins are iterated for registerRoutes / localConfig.apply
 * / remoteConfig.* in this exact sequence. Claude is first because it's the
 * legacy critical path (its `criticalForTunnel: true` semantics rely on
 * being processed before any additive plugin).
 */
const AGENTS: readonly AgentPlugin[] = [claudePlugin, codexPlugin];

/**
 * All HTTP route plugins mounted on ProxyServer. Includes gateway-only
 * integrations (DeepSeek Harness at `/dsh/v1/*`) without altering `AGENTS`
 * (which drives local config writers, single-model UI pickers, and Codespace
 * remote-config scripts).
 */
const PROXY_PLUGINS: readonly ProxyRoutePlugin[] = [...AGENTS, dshPlugin];

function getPlugin(agentId: string): AgentPlugin | undefined {
  return AGENTS.find((p) => p.id === agentId);
}

let tokenManager: TokenManager | null = null;
let copilotClient: CopilotClient | null = null;
let proxyServer: ProxyServer | null = null;
let username: string | null = null;
let codespaceManager: CodespaceManager | null = null;
let vscodeDetector: VsCodeCodespaceDetector | null = null;
let autoBridge: AutoBridgeOrchestrator | null = null;
/**
 * Last-known set of missing scopes for the *codespace* token. Empty when the
 * stored codespace token actually carries `codespace`. Drives the in-app
 * "Grant Codespace Access" prompt.
 */
let missingScopes: string[] = ["codespace"];

function getMainWindow(): BrowserWindow | null {
  const windows = BrowserWindow.getAllWindows();
  return windows[0] ?? null;
}

function sendToRenderer(channel: string, data: unknown): void {
  const win = getMainWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, data);
  }
}

function getAuthStatus(): AuthStatus {
  return {
    authenticated: tokenManager !== null,
    username: username ?? undefined,
    missingScopes: tokenManager !== null ? missingScopes : undefined,
  };
}

function getProxyStatus(): ProxyStatus {
  return {
    running: proxyServer?.isRunning() ?? false,
    port: proxyServer?.getPort() ?? getProxyPort(),
    requestCount: proxyServer?.getRequestCount() ?? 0,
  };
}

/** Build the snapshot of `{ claude: "...", codex: "..." }` model ids. */
function getAgentModelMap(): AgentModelMap {
  const stored = getAllSelectedModels();
  const map: Record<string, string> = {};
  for (const plugin of AGENTS) {
    map[plugin.id] = stored[plugin.id] ?? "";
  }
  return map as AgentModelMap;
}

/**
 * Build the parallel `{ claude: { contextWindow }, codex: { contextWindow } }`
 * snapshot. Entries are omitted when no cached value exists — callers must
 * tolerate `undefined` for any agent (auto-bridge runs before a model is
 * resolved; codex tunnels predating this fix have no cached window).
 */
function getAgentModelOptionsMap(): AgentModelOptionsMap {
  const map: Partial<Record<AgentId, AgentWriteModelOptions>> = {};
  for (const plugin of AGENTS) {
    const cw = getSelectedModelContextWindow(plugin.id);
    if (cw !== null && cw !== undefined) {
      map[plugin.id] = { contextWindow: cw };
    }
  }
  return map;
}

function getOrCreateCodespaceManager(): CodespaceManager {
  if (!codespaceManager) {
    const port = proxyServer?.getPort() ?? getProxyPort();
    codespaceManager = new CodespaceManager(
      port,
      AGENTS,
      () => getCodespaceToken() ?? undefined,
    );

    codespaceManager.on("connectionChanged", (connection: CodespaceConnection) => {
      sendToRenderer("codespace:status-changed", connection);

      // If a connection unexpectedly entered a "no longer up" state, the
      // gh-cs-list cache in the detector may still claim it's Available.
      // Invalidate so the next tick reflects reality fast (instead of
      // waiting up to CODESPACE_LIST_CACHE_MS).
      if (
        connection.connectionState === "available" ||
        connection.connectionState === "error" ||
        connection.connectionState === "reconnecting"
      ) {
        vscodeDetector?.invalidateCache();
        // Trigger an immediate re-tick so the auto-bridge sees the truth
        // promptly. Best-effort — failures are logged inside tick().
        void vscodeDetector?.tick();
      }
    });

    codespaceManager.on("connectionError", (error: { name: string; message: string }) => {
      sendToRenderer("codespace:connection-error", error);
    });
  }
  return codespaceManager;
}

function ensureAutoBridgeRunning(): void {
  if (!copilotClient || !getCodespaceAutoBridgeEnabled()) return;
  if (autoBridge && vscodeDetector) return;
  const manager = getOrCreateCodespaceManager();
  vscodeDetector = new VsCodeCodespaceDetector({
    getToken: () => getCodespaceToken() ?? undefined,
    getExcludePids: () => manager.getOwnPids(),
    hasActiveAutoBridge: () => manager.getConnections().some(({ source, connectionState }) =>
      source === "vscode-auto" && (
        connectionState === "connecting" ||
        connectionState === "connected" ||
        connectionState === "reconnecting"
      ),
    ),
  });
  autoBridge = new AutoBridgeOrchestrator(vscodeDetector, manager, {
    getAgentModels: () => getAgentModelMap(),
    getAgentModelOptions: () => getAgentModelOptionsMap(),
  });
  vscodeDetector.start();
  autoBridge.start();
  console.log("[IPC] VS Code Codespace auto-bridge started");
}

function stopAutoBridge(): void {
  autoBridge?.stop();
  autoBridge = null;
  vscodeDetector?.stop();
  vscodeDetector = null;
}

/**
 * Refresh the cached `missingScopes` for the currently stored CODESPACE
 * token. If no codespace token is stored, missing = ["codespace"].
 */
async function refreshMissingScopes(): Promise<void> {
  const csToken = getCodespaceToken();
  if (!csToken) {
    missingScopes = ["codespace"];
    return;
  }
  try {
    const status = await checkTokenScopes(csToken);
    missingScopes = status.missingScopes;
  } catch (err) {
    console.warn("[IPC] Failed to check codespace token scopes:", err);
    // Don't toggle the prompt off on a transient blip — keep last value.
  }
}

/**
 * Apply every agent's local config in parallel. Failures from one plugin
 * are logged but never block another plugin's apply — Codex going wrong
 * mustn't deny Claude its env vars.
 */
async function applyAllLocalConfigs(port: number): Promise<void> {
  const results = await Promise.allSettled(
    AGENTS.map((p) => p.localConfig.apply(port)),
  );
  results.forEach((r, i) => {
    if (r.status === "rejected") {
      console.error(
        `[IPC] Failed to apply local config for ${AGENTS[i].id}:`,
        r.reason,
      );
    }
  });
}

/** Same as `applyAllLocalConfigs` but for the remove path. */
async function removeAllLocalConfigs(port: number): Promise<void> {
  const results = await Promise.allSettled(
    AGENTS.map((p) => p.localConfig.remove(port)),
  );
  results.forEach((r, i) => {
    if (r.status === "rejected") {
      console.error(
        `[IPC] Failed to remove local config for ${AGENTS[i].id}:`,
        r.reason,
      );
    }
  });
}

/**
 * Proactively auto-select the first available model for every agent that
 * doesn't have one yet. Called at login/restore time so codespace config
 * writes always have a concrete model to write — without this, Codex's
 * model would stay empty until the user opened the Codex panel in the UI.
 */
async function autoSelectModelsForAllAgents(): Promise<void> {
  if (!tokenManager) {
    console.info("[Models] Skipping auto-select: no token manager");
    return;
  }
  const results = await Promise.allSettled(
    AGENTS.map(async (plugin) => {
      const current = getSelectedModel(plugin.id);
      if (current && current !== "") {
        console.info(`[Models] Auto-select skipped for ${plugin.id}: already selected ${current}`);
        return;
      }
      try {
        console.info(`[Models] Auto-select fetching models for ${plugin.id}`);
        const models = await plugin.fetchModels(tokenManager!);
        console.info(`[Models] Auto-select fetched ${models.length} model(s) for ${plugin.id}`);
        if (models.length === 0) {
          console.warn(`[Models] Auto-select found no models for ${plugin.id}`);
          return;
        }
        const firstModel = models[0];
        setSelectedModel(plugin.id, firstModel.id);
        setSelectedModelContextWindow(plugin.id, firstModel.contextWindow ?? null);
        await plugin.localConfig
          .writeModel(firstModel.id, { contextWindow: firstModel.contextWindow })
          .catch(() => {});
        console.log(
          `[IPC] Auto-selected first model for ${plugin.id}: ${firstModel.id}` +
            (firstModel.contextWindow ? ` (context window ${firstModel.contextWindow})` : ""),
        );
      } catch (err) {
        console.warn(`[IPC] Failed to auto-select model for ${plugin.id}:`, err);
      }
    }),
  );
  results.forEach((r, i) => {
    if (r.status === "rejected") {
      console.warn(`[IPC] autoSelectModelsForAllAgents: ${AGENTS[i].id} rejected:`, r.reason);
    }
  });
}

/**
 * Start the proxy server (always, regardless of auth state).
 * The proxy returns 401 for messages requests when not authenticated.
 */
async function ensureProxyRunning(): Promise<void> {
  if (proxyServer?.isRunning()) return;

  const port = getProxyPort();
  proxyServer = new ProxyServer(port, PROXY_PLUGINS);
  proxyServer.setCopilotClient(copilotClient);
  proxyServer.setLogCallback((entry: RequestLogEntry) => {
    console.log(
      `[Proxy] ${entry.method} ${entry.path} → ${entry.status} (${entry.durationMs}ms) model=${entry.model}`,
    );
    sendToRenderer("proxy:request-log", entry);
  });

  try {
    await proxyServer.start();
    console.log(`[IPC] Proxy server started on port ${port}`);
  } catch (error) {
    console.error("[IPC] Failed to start proxy server:", error);
  }
  sendToRenderer("proxy:status-changed", getProxyStatus());
}

/**
 * Try to restore a session from stored GitHub token
 */
async function initializeFromStoredToken(): Promise<boolean> {
  const storedToken = getGithubToken();
  if (!storedToken) return false;

  try {
    username = await getGitHubUsername(storedToken);

    tokenManager = new TokenManager(storedToken, {
      onTokenRefreshed: () => {
        sendToRenderer("token:info-changed", tokenManager!.getTokenInfo());
      },
      onTokenError: (error) => {
        console.error("[IPC] Token refresh error:", error.message);
      },
    });

    await tokenManager.initialize();
    copilotClient = new CopilotClient(tokenManager);

    // Update the already-running proxy with the client
    proxyServer?.setCopilotClient(copilotClient);

    // Check codespace-token scopes (independent of the Copilot token).
    await refreshMissingScopes();

    // Ensure every agent has a model selected (especially Codex, which
    // won't get its UI-driven auto-select until the panel is opened).
    await autoSelectModelsForAllAgents();

    return true;
  } catch (error) {
    console.error("[IPC] Failed to restore session:", error);
    setGithubToken(null);
    return false;
  }
}

/**
 * Run the primary GitHub Device Flow (Copilot OAuth App, `read:user`) and
 * install the resulting token. Used by `auth:start-login` only.
 */
async function runCopilotDeviceFlowAndInstallToken(): Promise<AuthStatus> {
  const deviceCode = await requestDeviceCode();

  shell.openExternal(deviceCode.verification_uri);

  sendToRenderer("auth:status-changed", {
    authenticated: false,
    userCode: deviceCode.user_code,
    loginUrl: deviceCode.verification_uri,
  } satisfies AuthStatus);

  const accessToken = await pollForAccessToken(
    deviceCode.device_code,
    deviceCode.interval * 1000,
    deviceCode.expires_in,
  );

  // Tear down any previous TokenManager so timers don't pile up.
  tokenManager?.dispose();
  tokenManager = null;
  copilotClient = null;

  setGithubToken(accessToken);
  username = await getGitHubUsername(accessToken);

  tokenManager = new TokenManager(accessToken, {
    onTokenRefreshed: () => {
      sendToRenderer("token:info-changed", tokenManager!.getTokenInfo());
    },
    onTokenError: (error) => {
      console.error("[IPC] Token refresh error:", error.message);
    },
  });
  await tokenManager.initialize();

  copilotClient = new CopilotClient(tokenManager);
  proxyServer?.setCopilotClient(copilotClient);

  // After fresh login, check whether we ALREADY have a codespace token
  // (e.g., user logged out without revoking the codespace grant). If yes,
  // missingScopes will be [] and the banner stays hidden.
  await refreshMissingScopes();

  // Ensure every agent has a model before anything else touches them
  // (codespace auto-bridge, local config apply, etc.).
  await autoSelectModelsForAllAgents();

  const status = getAuthStatus();
  sendToRenderer("auth:status-changed", status);
  sendToRenderer("proxy:status-changed", getProxyStatus());

  // Auto-configure every agent locally (Claude env vars, Codex TOML, ...)
  const port = proxyServer?.getPort() ?? getProxyPort();
  applyAllLocalConfigs(port).catch((err) => {
    console.error("[IPC] applyAllLocalConfigs error (post-login):", err);
  });

  // Resume the VS Code Codespace auto-bridge only if the user opted in.
  ensureAutoBridgeRunning();

  return status;
}

/**
 * Run the secondary device flow (gh CLI client_id, `codespace` scope) and
 * persist the resulting token separately. Verifies the resulting token
 * actually has `codespace` before claiming success — guards against the
 * silent-scope-drop bug we hit on the Copilot OAuth App.
 */
async function runCodespaceDeviceFlow(): Promise<AuthStatus> {
  const deviceCode = await requestCodespaceDeviceCode();

  shell.openExternal(deviceCode.verification_uri);

  // Show the user code while keeping the existing authenticated state.
  sendToRenderer("auth:status-changed", {
    authenticated: tokenManager !== null,
    username: username ?? undefined,
    missingScopes,
    userCode: deviceCode.user_code,
    loginUrl: deviceCode.verification_uri,
  } satisfies AuthStatus);

  const csToken = await pollForCodespaceAccessToken(
    deviceCode.device_code,
    deviceCode.interval * 1000,
    deviceCode.expires_in,
  );

  // Verify scope BEFORE persisting. If GitHub for some reason gave us a
  // token without `codespace`, surface that as an error rather than silently
  // looping the user back to the same banner.
  const scopeStatus = await checkTokenScopes(csToken);
  if (!scopeStatus.hasAllRequiredScopes) {
    throw new Error(
      `Authorization completed but token is missing required scope(s): ${scopeStatus.missingScopes.join(", ")}`,
    );
  }

  setCodespaceToken(csToken);
  missingScopes = [];

  const status = getAuthStatus();
  sendToRenderer("auth:status-changed", status);

  // Now that the token exists, kick the auto-bridge so it can re-run with
  // working creds.
  ensureAutoBridgeRunning();

  return status;
}

export function registerIpcHandlers(): void {
  // Start proxy server immediately (returns 401 until authenticated)
  ensureProxyRunning();

  // Try restoring session from stored token
  initializeFromStoredToken().then((restored) => {
    if (restored) {
      console.log("[IPC] Session restored for user:", username);
      sendToRenderer("auth:status-changed", getAuthStatus());
      sendToRenderer("proxy:status-changed", getProxyStatus());

      const port = proxyServer?.getPort() ?? getProxyPort();
      applyAllLocalConfigs(port).catch((err) => {
        console.error("[IPC] applyAllLocalConfigs error (restore):", err);
      });

      // Start the VS Code Codespace auto-bridge
      ensureAutoBridgeRunning();
    }
  });

  // --- Auth handlers ---

  ipcMain.handle("auth:start-login" satisfies IpcChannels, async () => {
    try {
      return await runCopilotDeviceFlowAndInstallToken();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[IPC] Login failed:", message);
      return { authenticated: false, error: message } satisfies AuthStatus;
    }
  });

  ipcMain.handle("auth:reauthorize" satisfies IpcChannels, async () => {
    try {
      return await runCodespaceDeviceFlow();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[IPC] Codespace authorization failed:", message);
      // Keep current authenticated state visible — don't drop them to the
      // logged-out screen just because they cancelled or it failed.
      const status = { ...getAuthStatus(), error: message } satisfies AuthStatus;
      sendToRenderer("auth:status-changed", status);
      return status;
    }
  });

  ipcMain.handle("auth:logout" satisfies IpcChannels, async () => {
    // Stop auto-bridge so it doesn't reconnect during logout
    stopAutoBridge();

    // Dispose token manager and client
    tokenManager?.dispose();
    tokenManager = null;
    copilotClient = null;
    username = null;
    missingScopes = ["codespace"];

    // Update proxy to remove client (will return 401 for auth-required routes)
    proxyServer?.setCopilotClient(null);

    // Clear stored token
    setGithubToken(null);
    // Codespace token is also user-private — clear it on logout so the next
    // user gets a clean re-authorize prompt.
    setCodespaceToken(null);

    // Remove every agent's local config (env vars, TOML blocks, ...).
    const port = proxyServer?.getPort() ?? getProxyPort();
    removeAllLocalConfigs(port).catch((err) => {
      console.error("[IPC] removeAllLocalConfigs error (logout):", err);
    });

    const status = getAuthStatus();
    sendToRenderer("auth:status-changed", status);
    sendToRenderer("proxy:status-changed", getProxyStatus());

    return status;
  });

  ipcMain.handle("auth:get-status" satisfies IpcChannels, () => {
    return getAuthStatus();
  });

  // --- Proxy handlers ---

  ipcMain.handle("proxy:start" satisfies IpcChannels, async () => {
    await ensureProxyRunning();
    return getProxyStatus();
  });

  ipcMain.handle("proxy:stop" satisfies IpcChannels, async () => {
    if (proxyServer?.isRunning()) {
      await proxyServer.stop();
      proxyServer = null;
    }
    const status = getProxyStatus();
    sendToRenderer("proxy:status-changed", status);
    return status;
  });

  ipcMain.handle("proxy:get-status" satisfies IpcChannels, () => {
    return getProxyStatus();
  });

  // --- Token handlers ---

  ipcMain.handle("token:get-info" satisfies IpcChannels, () => {
    return tokenManager?.getTokenInfo() ?? {
      token: null,
      expiresAt: null,
      remainingSeconds: null,
    };
  });

  // --- Top-level config handler (agent-agnostic) ---

  ipcMain.handle("config:get" satisfies IpcChannels, () => {
    const port = proxyServer?.getPort() ?? getProxyPort();
    // Dev runs (electron-forge start) don't carry a meaningful release
    // version — package.json still says 1.0.0 — so show "local" to make
    // it obvious the user isn't on a published build. Packaged builds
    // use app.getVersion() which reflects whatever the release workflow
    // wrote into package.json before `npm run make`.
    const appVersion = app.isPackaged ? app.getVersion() : "local";
    const config: AppConfig = { proxyPort: port, appVersion };
    return config;
  });

  // --- Diagnostics handlers ---

  ipcMain.handle(
    "diagnostics:save-log" satisfies IpcChannels,
    async (): Promise<DiagnosticLogSaveResult> => {
      return saveDiagnosticLog();
    },
  );

  ipcMain.handle(
    "diagnostics:log" satisfies IpcChannels,
    (_event, level: DiagnosticLogLevel, message: string, details?: unknown): void => {
      logRendererMessage(level, message, details);
    },
  );

  // --- Per-agent handlers (parametric) ---

  ipcMain.handle("agents:list" satisfies IpcChannels, (): AgentDescriptor[] => {
    return AGENTS.map((p) => describeAgent(p));
  });

  ipcMain.handle(
    "agents:get-available-models" satisfies IpcChannels,
    async (_event, agentId: string) => {
      console.info(`[Models] Renderer requested models for ${agentId}`);
      if (!tokenManager) {
        console.warn(`[Models] Cannot fetch models for ${agentId}: not authenticated`);
        return [];
      }
      const plugin = getPlugin(agentId);
      if (!plugin) {
        console.warn(`[Models] Cannot fetch models: unknown agent "${agentId}"`);
        return [];
      }
      try {
        const startedAt = Date.now();
        const models = await plugin.fetchModels(tokenManager);
        console.info(
          `[Models] Fetched ${models.length} model(s) for ${agentId} in ${Date.now() - startedAt}ms` +
            formatModelPreview(models.map((m) => m.id)),
        );
        if (models.length === 0) {
          console.warn(
            `[Models] Returning empty model list for ${agentId}; check preceding Copilot/agent filter diagnostics`,
          );
        }

        // Auto-select first model if none is currently selected for THIS
        // agent. Mirrors the legacy single-agent behaviour, scoped per
        // plugin so each agent gets its own first-model bootstrap.
        const currentModel = getSelectedModel(agentId);
        if ((!currentModel || currentModel === "") && models.length > 0) {
          const firstModel = models[0];
          console.info(`[Models] Auto-selecting first renderer-requested model for ${agentId}: ${firstModel.id}`);
          setSelectedModel(agentId, firstModel.id);
          setSelectedModelContextWindow(agentId, firstModel.contextWindow ?? null);
          await plugin.localConfig
            .writeModel(firstModel.id, { contextWindow: firstModel.contextWindow })
            .catch((err) => {
              console.error(
                `[IPC] Failed to write auto-selected model for ${agentId}:`,
                err,
              );
            });
          console.log(
            `[IPC] Auto-selected first model for ${agentId}: ${firstModel.id}` +
              (firstModel.contextWindow
                ? ` (context window ${firstModel.contextWindow})`
                : ""),
          );
        } else if (currentModel) {
          // Refresh the cached context window for the existing selection
          // so a user who selected a model before this field existed (or
          // before Copilot started reporting it for that model) gets the
          // value populated retroactively.
          const match = models.find((m) => m.id === currentModel);
          if (match) {
            if (match.contextWindow) {
              setSelectedModelContextWindow(agentId, match.contextWindow);
              console.info(
                `[Models] Refreshed cached context window for ${agentId}/${currentModel}: ${match.contextWindow}`,
              );
            } else {
              console.info(`[Models] Current selection for ${agentId} is present: ${currentModel}`);
            }
          } else if (models.length > 0) {
            console.warn(
              `[Models] Current selection for ${agentId} not found in fetched list: ${currentModel}`,
            );
          }
        }

        return models;
      } catch (error) {
        console.error(`[IPC] Failed to fetch models for ${agentId}:`, error);
        return [];
      }
    },
  );

  ipcMain.handle(
    "agents:get-selected-model" satisfies IpcChannels,
    (_event, agentId: string) => {
      return getSelectedModel(agentId);
    },
  );

  ipcMain.handle(
    "agents:set-selected-model" satisfies IpcChannels,
    async (_event, agentId: string, modelId: string) => {
      const plugin = getPlugin(agentId);
      if (!plugin) {
        console.warn(`[IPC] set-selected-model: unknown agent "${agentId}"`);
        return modelId;
      }
      setSelectedModel(agentId, modelId);

      // Resolve the model's context window so we can stamp it into the
      // local + remote config. Best-effort: a fetch failure here doesn't
      // block the selection — the writer just won't set
      // `model_context_window`, and Codex falls back to its built-in
      // default (the pre-fix behaviour).
      let contextWindow: number | undefined;
      if (tokenManager) {
        try {
          const models = await plugin.fetchModels(tokenManager);
          const match = models.find((m) => m.id === modelId);
          contextWindow = match?.contextWindow;
        } catch (err) {
          console.warn(
            `[IPC] set-selected-model: failed to resolve context window for ${agentId}/${modelId}:`,
            err,
          );
        }
      }
      setSelectedModelContextWindow(agentId, contextWindow ?? null);

      try {
        await plugin.localConfig.writeModel(modelId, { contextWindow });
        console.log(
          `[IPC] Model for ${agentId} set to: ${modelId}` +
            (contextWindow ? ` (context window ${contextWindow})` : ""),
        );
      } catch (error) {
        console.error(
          `[IPC] Failed to write model to local config for ${agentId}:`,
          error,
        );
      }
      // Push to currently-connected codespaces (per-agent).
      if (codespaceManager) {
        codespaceManager
          .updateModel(agentId as AgentId, modelId, { contextWindow })
          .catch((err) => {
            console.error(
              `[IPC] Failed to update model in Codespaces for ${agentId}:`,
              err,
            );
          });
      }
      return modelId;
    },
  );

  ipcMain.handle(
    "agents:get-config" satisfies IpcChannels,
    (_event, agentId: string): AgentAppConfig | null => {
      const plugin = getPlugin(agentId);
      if (!plugin) return null;
      const port = proxyServer?.getPort() ?? getProxyPort();
      const modelId = getSelectedModel(agentId);
      const contextWindow = getSelectedModelContextWindow(agentId) ?? undefined;
      const baseUrl =
        plugin.routePrefix.length > 0
          ? `http://127.0.0.1:${port}${plugin.routePrefix}/v1`
          : `http://127.0.0.1:${port}`;
      return {
        agentId: plugin.id,
        proxyPort: port,
        baseUrl,
        snippet: plugin.localConfig.getSnippet(port, modelId, { contextWindow }),
      };
    },
  );

  // --- Settings handlers ---

  ipcMain.handle("settings:get-auto-start" satisfies IpcChannels, () => {
    return getAutoStart();
  });

  ipcMain.handle("settings:set-auto-start" satisfies IpcChannels, (_event, enabled: boolean) => {
    setAutoStart(enabled);
    if (app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: enabled });
    }
    return enabled;
  });

  ipcMain.handle(
    "settings:get-show-codex-gemini-reasoning" satisfies IpcChannels,
    () => getShowCodexGeminiReasoning(),
  );
  ipcMain.handle(
    "settings:set-show-codex-gemini-reasoning" satisfies IpcChannels,
    (_event, enabled: unknown) => {
      if (typeof enabled !== "boolean") {
        throw new TypeError("Gemini reasoning visibility must be a boolean");
      }
      setShowCodexGeminiReasoning(enabled);
    },
  );

  ipcMain.handle(
    "settings:get-codex-requires-openai-auth" satisfies IpcChannels,
    () => getCodexRequiresOpenaiAuth(),
  );
  ipcMain.handle(
    "settings:set-codex-requires-openai-auth" satisfies IpcChannels,
    async (_event, enabled: unknown) => {
      if (typeof enabled !== "boolean") {
        throw new TypeError("Codex ChatGPT login preference must be a boolean");
      }
      const previous = getCodexRequiresOpenaiAuth();
      setCodexRequiresOpenaiAuth(enabled);
      if (tokenManager !== null) {
        const port = proxyServer?.getPort() ?? getProxyPort();
        try {
          await codexPlugin.localConfig.apply(port);
        } catch (error) {
          setCodexRequiresOpenaiAuth(previous);
          throw error;
        }
      }
    },
  );

  ipcMain.handle(
    "settings:get-codex-openai-passthrough" satisfies IpcChannels,
    () => getCodexOpenaiPassthrough(),
  );
  ipcMain.handle(
    "settings:set-codex-openai-passthrough" satisfies IpcChannels,
    async (_event, enabled: unknown) => {
      if (typeof enabled !== "boolean") {
        throw new TypeError("Codex OpenAI passthrough preference must be a boolean");
      }
      setCodexOpenaiPassthrough(enabled);
      if (tokenManager !== null) {
        // Best-effort guarded refresh before resolving so the updated catalog is
        // already synced on disk when the renderer reloads its model selector.
        await codexPlugin.fetchModels(tokenManager).catch((error) => {
          console.warn(
            "[IPC] Failed to refresh Codex model catalog after toggling OpenAI passthrough:",
            error instanceof Error ? error.message : String(error),
          );
        });
      }
    },
  );

  ipcMain.handle(
    "settings:get-codex-show-legacy-models" satisfies IpcChannels,
    () => getCodexShowLegacyModels(),
  );
  ipcMain.handle(
    "settings:set-codex-show-legacy-models" satisfies IpcChannels,
    async (_event, enabled: unknown) => {
      if (typeof enabled !== "boolean") {
        throw new TypeError("Codex legacy models visibility preference must be a boolean");
      }
      setCodexShowLegacyModels(enabled);
      if (tokenManager !== null) {
        await codexPlugin.fetchModels(tokenManager).catch((error) => {
          console.warn(
            "[IPC] Failed to refresh Codex model catalog after toggling legacy models:",
            error instanceof Error ? error.message : String(error),
          );
        });
      }
    },
  );

  // --- Codespace handlers ---

  ipcMain.handle("codespace:get-auto-bridge-enabled" satisfies IpcChannels, () =>
    getCodespaceAutoBridgeEnabled(),
  );

  ipcMain.handle("codespace:set-auto-bridge-enabled" satisfies IpcChannels, (_event, enabled: unknown) => {
    if (typeof enabled !== "boolean") {
      throw new TypeError("Codespace auto-bridge preference must be a boolean");
    }
    setCodespaceAutoBridgeEnabled(enabled);
    if (enabled) {
      ensureAutoBridgeRunning();
    } else {
      // Stop discovery, not the tunnels or their health checks.
      stopAutoBridge();
    }
  });

  ipcMain.handle("codespace:check-gh-cli" satisfies IpcChannels, async (): Promise<GhCliStatus> => {
    return checkGhCli();
  });

  ipcMain.handle("codespace:list" satisfies IpcChannels, async (): Promise<CodespaceInfo[]> => {
    const manager = getOrCreateCodespaceManager();
    return manager.list();
  });

  /**
   * Returns the names of codespaces the local VS Code is currently
   * connected to. Used by the renderer to filter the codespace list down
   * to "what's actually open right now". Take a fresh local observation only
   * on an explicit refresh; background requests use the detector's snapshot.
   */
  ipcMain.handle(
    "codespace:list-active-vscode" satisfies IpcChannels,
    async (_event, refresh: unknown): Promise<string[]> => {
      const detector = vscodeDetector;
      if (!detector) return [];
      if (refresh === true) await detector.tick();
      // A logout may have stopped the detector while this scan was pending.
      return detector === vscodeDetector ? Array.from(detector.getCurrent().keys()) : [];
    },
  );

  ipcMain.handle("codespace:connect" satisfies IpcChannels, async (_event, name: string): Promise<CodespaceConnection> => {
    // Ensure proxy is running before connecting
    await ensureProxyRunning();

    const manager = getOrCreateCodespaceManager();
    const codespaces = await manager.list();
    const info = codespaces.find((cs) => cs.name === name);
    if (!info) {
      throw new Error(`Codespace "${name}" not found`);
    }
    const models = getAgentModelMap();
    const modelOptions = getAgentModelOptionsMap();

    // If Codespace is Shutdown, start it first
    if (info.state === "Shutdown") {
      return manager.startAndConnect(info, models, modelOptions);
    }

    return manager.connect(info, models, modelOptions);
  });

  ipcMain.handle("codespace:disconnect" satisfies IpcChannels, async (_event, name: string): Promise<void> => {
    const manager = getOrCreateCodespaceManager();
    await manager.disconnect(name);
  });

  ipcMain.handle("codespace:disconnect-all" satisfies IpcChannels, async (): Promise<void> => {
    const manager = getOrCreateCodespaceManager();
    await manager.disconnectAll();
  });

  ipcMain.handle("codespace:dismiss" satisfies IpcChannels, (_event, name: string): void => {
    const manager = getOrCreateCodespaceManager();
    manager.dismiss(name);
  });

  ipcMain.handle("codespace:get-connections" satisfies IpcChannels, (): CodespaceConnection[] => {
    const manager = getOrCreateCodespaceManager();
    return manager.getConnections();
  });

  // ---- DeepSeek Harness (DSH) read-only inspection & explicit manual sync ----
  ipcMain.handle("dsh:list-models" satisfies IpcChannels, async () => {
    const client =
      copilotClient ?? (tokenManager ? new CopilotClient(tokenManager) : null);
    if (!client) {
      return [];
    }
    return fetchDshCatalogModels(client);
  });

  ipcMain.handle("dsh:get-sync-status" satisfies IpcChannels, (): DshSyncStatus => {
    return getDshSyncStatus();
  });

  ipcMain.handle(
    "dsh:sync-config" satisfies IpcChannels,
    async (
      _event,
      options?: { includeLegacy?: boolean; selectedModelIds?: string[] },
    ): Promise<DshSyncResult> => {
      const port = proxyServer?.getPort() ?? getProxyPort();
      const client =
        copilotClient ?? (tokenManager ? new CopilotClient(tokenManager) : null);
      if (!client) {
        const status = getDshSyncStatus();
        return {
          ok: false,
          profile: status.profile,
          configPath: status.configPath,
          credentialCreated: false,
          providersUpdated: [],
          totalModels: 0,
          error: "Please sign in with GitHub Copilot before syncing DSH config.",
        };
      }
      try {
        const models = await fetchDshCatalogModels(client);
        const result = syncDshLocalConfig({
          port,
          models,
          includeLegacy: options?.includeLegacy === true,
          ...(Array.isArray(options?.selectedModelIds)
            ? { selectedModelIds: options.selectedModelIds }
            : {}),
        });
        if (result.ok) {
          console.info(
            `[DSH Sync] Synced ${result.totalModels} model(s) across [${result.providersUpdated.join(", ")}] to ${result.configPath}`,
          );
        }
        return result;
      } catch (error) {
        const status = getDshSyncStatus();
        const message = error instanceof Error ? error.message : String(error);
        console.error("[DSH Sync] Failed:", message);
        return {
          ok: false,
          profile: status.profile,
          configPath: status.configPath,
          credentialCreated: false,
          providersUpdated: [],
          totalModels: 0,
          error: message,
        };
      }
    },
  );
}

function formatModelPreview(modelIds: string[]): string {
  if (modelIds.length === 0) return "";
  const preview = modelIds.slice(0, 8).join(", ");
  const suffix = modelIds.length > 8 ? `, ... +${modelIds.length - 8} more` : "";
  return `: ${preview}${suffix}`;
}

export function cleanup(): void {
  // Stop auto-bridge first so it doesn't try to act during shutdown
  stopAutoBridge();

  // Kill all SSH tunnel processes synchronously (best-effort)
  if (codespaceManager) {
    codespaceManager.killAllTunnels();
    codespaceManager = null;
  }
  tokenManager?.dispose();
  if (proxyServer?.isRunning()) {
    proxyServer.stop();
  }
}
