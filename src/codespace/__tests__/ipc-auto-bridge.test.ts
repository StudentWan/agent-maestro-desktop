import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { IpcChannels } from "../../shared/ipc-channels";

const mocks = vi.hoisted(() => ({
  handlers: new Map<IpcChannels, (event: object, ...args: unknown[]) => unknown>(),
  applyLocal: vi.fn(async () => {}),
  detectorStart: vi.fn(),
  detectorStop: vi.fn(),
  detectorTick: vi.fn(async () => {}),
  disconnect: vi.fn(),
  existingTunnel: { id: "manual-tunnel", source: "manual", connectionState: "connected" },
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: IpcChannels, handler: (event: object, ...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
  },
  BrowserWindow: { getAllWindows: () => [] },
  app: {},
  shell: {},
}));
vi.mock("electron-store", () => ({
  default: class {
    private values: Record<string, unknown>;
    constructor({ defaults }: { defaults: Record<string, unknown> }) {
      this.values = { ...defaults };
    }
    get(key: string) { return this.values[key]; }
    set(key: string, value: unknown) { this.values[key] = value; }
  },
}));
vi.mock("../../copilot/auth", () => ({ getGitHubUsername: async () => "test-user" }));
vi.mock("../../copilot/token-manager", () => ({
  TokenManager: class {
    async initialize() {}
    dispose() {}
  },
}));
vi.mock("../../proxy/server", () => ({
  ProxyServer: class {
    setCopilotClient() {}
    setLogCallback() {}
    async start() {}
    stop() {}
    isRunning() { return true; }
    getPort() { return 23337; }
    getRequestCount() { return 0; }
  },
}));
vi.mock("../../agents/claude", () => ({
  claudePlugin: { id: "claude", localConfig: { apply: mocks.applyLocal } },
}));
vi.mock("../../agents/codex", () => ({
  codexPlugin: { id: "codex", localConfig: { apply: mocks.applyLocal } },
}));
vi.mock("../../agents/dsh", () => ({ dshPlugin: { id: "dsh" } }));
vi.mock("../codespace-manager", () => ({
  CodespaceManager: class extends EventEmitter {
    getConnections() { return [mocks.existingTunnel]; }
    disconnect = mocks.disconnect;
    killAllTunnels() {}
  },
}));
vi.mock("../vscode-detector", () => ({
  VsCodeCodespaceDetector: class extends EventEmitter {
    start = mocks.detectorStart;
    stop = mocks.detectorStop;
    tick = mocks.detectorTick;
    getCurrent() { return new Map(); }
  },
}));

import { cleanup, registerIpcHandlers } from "../../main/ipc-handlers";
import { setGithubToken, setSelectedModel } from "../../store/app-store";

function invoke(channel: IpcChannels, ...args: unknown[]): unknown {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
  return handler({}, ...args);
}

it("starts no discovery after restoring a Copilot session unless the user opts in", async () => {
  setGithubToken("synthetic-fixture");
  setSelectedModel("claude", "test-model");
  setSelectedModel("codex", "test-model");
  registerIpcHandlers();
  try {
    await vi.waitFor(() => expect(mocks.applyLocal).toHaveBeenCalledTimes(2));
    expect(invoke("codespace:get-auto-bridge-enabled")).toBe(false);
    expect(mocks.detectorStart).not.toHaveBeenCalled();
    expect(await invoke("codespace:list-active-vscode", true)).toEqual([]);
    expect(mocks.detectorTick).not.toHaveBeenCalled();

    invoke("codespace:set-auto-bridge-enabled", true);
    expect(invoke("codespace:get-auto-bridge-enabled")).toBe(true);
    expect(mocks.detectorStart).toHaveBeenCalledTimes(1);
    await invoke("codespace:list-active-vscode");
    expect(mocks.detectorTick).not.toHaveBeenCalled();
    await invoke("codespace:list-active-vscode", true);
    expect(mocks.detectorTick).toHaveBeenCalledTimes(1);

    invoke("codespace:set-auto-bridge-enabled", false);
    expect(invoke("codespace:get-auto-bridge-enabled")).toBe(false);
    expect(mocks.detectorStop).toHaveBeenCalledTimes(1);
    expect(await invoke("codespace:list-active-vscode", true)).toEqual([]);
    expect(mocks.detectorTick).toHaveBeenCalledTimes(1);
    expect(invoke("codespace:get-connections")).toEqual([mocks.existingTunnel]);
    expect(mocks.disconnect).not.toHaveBeenCalled();
  } finally {
    cleanup();
  }
});
