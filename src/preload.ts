import { contextBridge, ipcRenderer } from "electron";
import type { IpcChannels } from "./shared/ipc-channels";

const api = {
  // Auth
  startLogin: () => ipcRenderer.invoke("auth:start-login" satisfies IpcChannels),
  reauthorize: () => ipcRenderer.invoke("auth:reauthorize" satisfies IpcChannels),
  logout: () => ipcRenderer.invoke("auth:logout" satisfies IpcChannels),
  getAuthStatus: () => ipcRenderer.invoke("auth:get-status" satisfies IpcChannels),

  // Proxy
  startProxy: () => ipcRenderer.invoke("proxy:start" satisfies IpcChannels),
  stopProxy: () => ipcRenderer.invoke("proxy:stop" satisfies IpcChannels),
  getProxyStatus: () => ipcRenderer.invoke("proxy:get-status" satisfies IpcChannels),

  // Token
  getTokenInfo: () => ipcRenderer.invoke("token:get-info" satisfies IpcChannels),

  // Top-level config (proxy port etc — agent-agnostic)
  getConfig: () => ipcRenderer.invoke("config:get" satisfies IpcChannels),

  // Diagnostics
  saveDiagnosticLog: () => ipcRenderer.invoke("diagnostics:save-log" satisfies IpcChannels),
  logDiagnostic: (level: "debug" | "info" | "warn" | "error", message: string, details?: unknown) =>
    ipcRenderer.invoke("diagnostics:log" satisfies IpcChannels, level, message, details),

  // Per-agent (parametric). All renderers go through this namespace; no
  // agent-specific channel exists. To add a new agent, register a new
  // AgentPlugin in main — the renderer doesn't need to learn about it.
  agents: {
    list: () => ipcRenderer.invoke("agents:list" satisfies IpcChannels),
    getAvailableModels: (agentId: string) =>
      ipcRenderer.invoke("agents:get-available-models" satisfies IpcChannels, agentId),
    getSelectedModel: (agentId: string) =>
      ipcRenderer.invoke("agents:get-selected-model" satisfies IpcChannels, agentId),
    setSelectedModel: (agentId: string, modelId: string) =>
      ipcRenderer.invoke("agents:set-selected-model" satisfies IpcChannels, agentId, modelId),
    getConfig: (agentId: string) =>
      ipcRenderer.invoke("agents:get-config" satisfies IpcChannels, agentId),
  },

  // Settings
  getAutoStart: () => ipcRenderer.invoke("settings:get-auto-start" satisfies IpcChannels),
  setAutoStart: (enabled: boolean) => ipcRenderer.invoke("settings:set-auto-start" satisfies IpcChannels, enabled),
  getShowCodexGeminiReasoning: (): Promise<boolean> =>
    ipcRenderer.invoke("settings:get-show-codex-gemini-reasoning" satisfies IpcChannels),
  setShowCodexGeminiReasoning: (enabled: boolean): Promise<void> =>
    ipcRenderer.invoke("settings:set-show-codex-gemini-reasoning" satisfies IpcChannels, enabled),
  getCodexRequiresOpenaiAuth: (): Promise<boolean> =>
    ipcRenderer.invoke("settings:get-codex-requires-openai-auth" satisfies IpcChannels),
  setCodexRequiresOpenaiAuth: (enabled: boolean): Promise<void> =>
    ipcRenderer.invoke("settings:set-codex-requires-openai-auth" satisfies IpcChannels, enabled),
  getCodexOpenaiPassthrough: (): Promise<boolean> =>
    ipcRenderer.invoke("settings:get-codex-openai-passthrough" satisfies IpcChannels),
  setCodexOpenaiPassthrough: (enabled: boolean): Promise<void> =>
    ipcRenderer.invoke("settings:set-codex-openai-passthrough" satisfies IpcChannels, enabled),
  getCodexShowLegacyModels: (): Promise<boolean> =>
    ipcRenderer.invoke("settings:get-codex-show-legacy-models" satisfies IpcChannels),
  setCodexShowLegacyModels: (enabled: boolean): Promise<void> =>
    ipcRenderer.invoke("settings:set-codex-show-legacy-models" satisfies IpcChannels, enabled),

  // Events from main process
  onAuthStatusChanged: (callback: (status: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: unknown) => callback(status);
    ipcRenderer.on("auth:status-changed", listener);
    return () => ipcRenderer.removeListener("auth:status-changed", listener);
  },
  onProxyStatusChanged: (callback: (status: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: unknown) => callback(status);
    ipcRenderer.on("proxy:status-changed", listener);
    return () => ipcRenderer.removeListener("proxy:status-changed", listener);
  },
  onTokenInfoChanged: (callback: (info: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, info: unknown) => callback(info);
    ipcRenderer.on("token:info-changed", listener);
    return () => ipcRenderer.removeListener("token:info-changed", listener);
  },
  onRequestLog: (callback: (log: unknown) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, log: unknown) => callback(log);
    ipcRenderer.on("proxy:request-log", listener);
    return () => ipcRenderer.removeListener("proxy:request-log", listener);
  },

  // Codespace
  codespace: {
    getAutoBridgeEnabled: (): Promise<boolean> =>
      ipcRenderer.invoke("codespace:get-auto-bridge-enabled" satisfies IpcChannels),
    setAutoBridgeEnabled: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke("codespace:set-auto-bridge-enabled" satisfies IpcChannels, enabled),
    checkGhCli: () => ipcRenderer.invoke("codespace:check-gh-cli" satisfies IpcChannels),
    list: () => ipcRenderer.invoke("codespace:list" satisfies IpcChannels),
    listActiveVscode: (refresh = false) =>
      ipcRenderer.invoke("codespace:list-active-vscode" satisfies IpcChannels, refresh),
    connect: (name: string) => ipcRenderer.invoke("codespace:connect" satisfies IpcChannels, name),
    disconnect: (name: string) => ipcRenderer.invoke("codespace:disconnect" satisfies IpcChannels, name),
    disconnectAll: () => ipcRenderer.invoke("codespace:disconnect-all" satisfies IpcChannels),
    dismiss: (name: string) => ipcRenderer.invoke("codespace:dismiss" satisfies IpcChannels, name),
    getConnections: () => ipcRenderer.invoke("codespace:get-connections" satisfies IpcChannels),
    onStatusChanged: (callback: (connection: unknown) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, connection: unknown) => callback(connection);
      ipcRenderer.on("codespace:status-changed", listener);
      return () => ipcRenderer.removeListener("codespace:status-changed", listener);
    },
    onError: (callback: (error: unknown) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, error: unknown) => callback(error);
      ipcRenderer.on("codespace:connection-error", listener);
      return () => ipcRenderer.removeListener("codespace:connection-error", listener);
    },
  },

  // DeepSeek Harness explicit manual config sync (never runs automatically)
  dsh: {
    listModels: () =>
      ipcRenderer.invoke("dsh:list-models" satisfies IpcChannels),
    getSyncStatus: () =>
      ipcRenderer.invoke("dsh:get-sync-status" satisfies IpcChannels),
    syncConfig: (options?: { includeLegacy?: boolean; selectedModelIds?: string[] }) =>
      ipcRenderer.invoke("dsh:sync-config" satisfies IpcChannels, options),
  },
};

export type CopilotBridgeAPI = typeof api;

contextBridge.exposeInMainWorld("copilotBridge", api);
