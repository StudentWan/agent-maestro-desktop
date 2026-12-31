import React, { useState, useEffect, useCallback, useRef } from "react";
import type {
  CodespaceConnection,
  CodespaceConnectionProgress,
  CodespaceErrorCode,
  CodespaceInfo,
  GhCliStatus,
} from "../../codespace/types";
import { KNOWN_CODESPACE_STATES } from "../../codespace/types";
import { canPollCodespaces } from "../utils/ui-helpers";
import CopyButton from "./CopyButton";

const api = window.copilotBridge;

const POLL_INTERVAL_MS = 60_000; // 60 seconds
const GH_REFRESH_CMD = "gh auth refresh -h github.com -s codespace";

interface Props {
  authenticated: boolean;
  onConnectedCountChange?: (count: number) => void;
}

type DisplayItem = {
  info: CodespaceInfo;
  connection?: CodespaceConnection;
};

function stateIcon(state: string | undefined): string {
  switch (state) {
    case "connected": return "🟢";
    case "connecting":
    case "disconnecting":
    case "reconnecting": return "🟡";
    case "error": return "🔴";
    default: return "⚪";
  }
}

function formatUptime(connectedAt: number | null): string {
  if (!connectedAt) return "";
  const seconds = Math.floor((Date.now() - connectedAt) / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function formatRelative(ts: number | null): string {
  if (!ts) return "never";
  const sec = Math.floor((Date.now() - ts) / 1000);
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  return `${hr}h ago`;
}

function describeProgress(
  parentState: string | undefined,
  progress: CodespaceConnectionProgress | undefined,
): string {
  if (!progress) {
    if (parentState === "connecting") return "Connecting...";
    if (parentState === "reconnecting") return "Reconnecting...";
    if (parentState === "disconnecting") return "Disconnecting...";
    return "";
  }
  const attemptSuffix =
    progress.attempt && progress.maxAttempts
      ? ` (attempt ${progress.attempt}/${progress.maxAttempts})`
      : "";
  const detailSuffix = progress.detail ? ` — ${progress.detail}` : "";
  switch (progress.phase) {
    case "allocating-port":
      return "Allocating local port...";
    case "opening-tunnel":
      return `Opening SSH tunnel${attemptSuffix}${detailSuffix}`;
    case "writing-config": {
      const agent = progress.pluginId ?? "agent";
      return `Writing remote ${agent} config${attemptSuffix}`;
    }
    case "verifying-config":
      return `Verifying remote config landed${attemptSuffix}`;
    case "verifying-tunnel":
      return "Verifying tunnel connectivity...";
    case "starting-health-check":
      return "Starting health check...";
    case "waiting-backoff":
      return `Reconnect ${progress.attempt}/${progress.maxAttempts} — waiting ${progress.detail ?? ""}...`;
    case "checking-state":
      return parentState === "disconnecting"
        ? "Checking codespace state before cleanup..."
        : "Checking codespace state on GitHub...";
    case "cleaning-remote":
      return "Removing remote config...";
    default:
      return "Working...";
  }
}

function describeError(code: CodespaceErrorCode | undefined): string | null {
  switch (code) {
    case "port-exhausted":
      return "All candidate local ports are busy. Free one and retry.";
    case "remote-config-failed":
      return "Couldn't write remote agent config in the codespace (SSH may not be ready, or python3 is missing). Try Reconnect.";
    case "ssh-tunnel-failed":
      return "SSH tunnel didn't come up. Check that the codespace is running and gh CLI is authenticated.";
    case "max-reconnect-reached":
      return "Gave up after several reconnect attempts. Verify the codespace is running on github.com.";
    case "reconnect-failed":
      return "Last reconnect attempt failed. Click Reconnect to try again.";
    case "codespace-unavailable":
      return "Codespace is no longer Available (stopped, deleted, or unreachable). Start it on github.com or in VS Code, then click Reconnect.";
    case "state-check-failed":
      return "Couldn't reach the GitHub API to check codespace state. Click Reconnect once your network is back.";
    default:
      return null;
  }
}

export default function CodespacePanel({
  authenticated,
  onConnectedCountChange,
}: Props) {
  const [ghStatus, setGhStatus] = useState<GhCliStatus | null>(null);
  const [codespaces, setCodespaces] = useState<CodespaceInfo[]>([]);
  const [connections, setConnections] = useState<CodespaceConnection[]>([]);
  const [activeVscode, setActiveVscode] = useState<string[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedDetails, setExpandedDetails] = useState<Set<string>>(new Set());
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const pollAllowed = canPollCodespaces(ghStatus);

  useEffect(() => {
    const connected = connections.filter((c) => c.connectionState === "connected").length;
    onConnectedCountChange?.(connected);
  }, [connections, onConnectedCountChange]);

  const refresh = useCallback(async () => {
    if (!authenticated) return;
    setLoading(true);
    setError(null);
    try {
      const status = (await api.codespace.checkGhCli()) as GhCliStatus;
      setGhStatus(status);

      const conns = (await api.codespace.getConnections()) as CodespaceConnection[];
      setConnections(conns);

      // Avoid calling `gh api /user/codespaces` (which spams HTTP 403 every
      // minute) when gh CLI is missing or lacks the `codespace` scope.
      if (!canPollCodespaces(status)) {
        setCodespaces([]);
        setActiveVscode([]);
        return;
      }

      const [list, active] = await Promise.all([
        api.codespace.list().catch((err) => {
          setError(err instanceof Error ? err.message : String(err));
          return [] as CodespaceInfo[];
        }),
        api.codespace.listActiveVscode().catch(() => [] as string[]),
      ]);
      setCodespaces(list as CodespaceInfo[]);
      setActiveVscode(active as string[]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [authenticated]);

  // Initial load once on mount / auth change
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Only poll every 60s when gh CLI actually has codespace permission
  useEffect(() => {
    if (!authenticated || !pollAllowed) {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }

    const startPolling = () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      pollTimerRef.current = setInterval(() => void refresh(), POLL_INTERVAL_MS);
    };

    const stopPolling = () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        stopPolling();
      } else {
        void refresh();
        startPolling();
      }
    };

    startPolling();
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      stopPolling();
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [authenticated, pollAllowed, refresh]);

  // Listen for live connection status changes
  useEffect(() => {
    const unsubStatus = api.codespace.onStatusChanged((conn) => {
      const c = conn as CodespaceConnection;
      setConnections((prev) => {
        const existing = prev.findIndex((p) => p.id === c.id);
        if (existing >= 0) {
          const next = [...prev];
          next[existing] = c;
          return next;
        }
        if (c.connectionState !== "available") {
          return [...prev, c];
        }
        return prev.filter((p) => p.id !== c.id);
      });
    });

    const unsubError = api.codespace.onError((err) => {
      const e = err as { name: string; message: string };
      setError(`${e.name}: ${e.message}`);
    });

    return () => {
      unsubStatus();
      unsubError();
    };
  }, []);

  // Tick every 15s when at least one connection is active so uptime stays fresh
  const [, setNow] = useState(0);
  useEffect(() => {
    if (connections.length === 0) return;
    const id = setInterval(() => setNow((n) => n + 1), 15_000);
    return () => clearInterval(id);
  }, [connections.length]);

  const toggleDetails = useCallback((name: string) => {
    setExpandedDetails((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }, []);

  const handleConnect = useCallback(async (name: string) => {
    try {
      setError(null);
      await api.codespace.connect(name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleDisconnect = useCallback(async (name: string) => {
    try {
      setError(null);
      await api.codespace.disconnect(name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  if (!authenticated) {
    return (
      <section className="bg-slate-900 rounded-xl p-5 border border-slate-800">
        <h2 className="text-sm font-semibold text-slate-100 mb-1">Codespaces</h2>
        <p className="text-xs text-slate-500">
          Sign in with GitHub Copilot first to manage remote Codespace tunnels.
        </p>
      </section>
    );
  }

  const activeNameSet = new Set(activeVscode);
  const connectedNameSet = new Set(connections.map((c) => c.id));
  const filtered = showAll
    ? codespaces
    : codespaces.filter(
        (info) => activeNameSet.has(info.name) || connectedNameSet.has(info.name),
      );

  const items: DisplayItem[] = filtered
    .sort((a, b) => new Date(b.lastUsedAt).getTime() - new Date(a.lastUsedAt).getTime())
    .map((info) => ({
      info,
      connection: connections.find((c) => c.id === info.name),
    }));

  const hiddenCount = codespaces.length - filtered.length;
  const missingScope = Boolean(
    ghStatus?.installed && ghStatus.authenticated && !ghStatus.hasCodespaceScope,
  );
  const notGhAuthed = Boolean(ghStatus?.installed && !ghStatus.authenticated);

  return (
    <section className="bg-slate-900 rounded-xl p-4 border border-slate-800 space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-100">
            GitHub Codespaces
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Optional SSH reverse-tunnel bridge for running Claude Code / Codex inside remote Codespaces.
          </p>
        </div>
        <div className="flex items-center gap-3">
          {pollAllowed && (
            <label className="text-xs text-slate-400 flex items-center gap-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showAll}
                onChange={(e) => setShowAll(e.target.checked)}
                className="accent-blue-500"
              />
              Show all
              {!showAll && hiddenCount > 0 && (
                <span className="text-slate-500">({hiddenCount} hidden)</span>
              )}
            </label>
          )}
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="text-xs px-3 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg transition-colors disabled:opacity-50"
          >
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        </div>
      </div>

      {/* gh CLI status */}
      {ghStatus && (
        <div className="rounded-lg bg-slate-950/70 border border-slate-800 px-3 py-2.5 text-xs space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-slate-400">gh CLI:</span>
            {!ghStatus.installed ? (
              <span className="text-rose-400">
                Not installed —{" "}
                <a
                  href="https://cli.github.com"
                  className="underline text-blue-400"
                  target="_blank"
                  rel="noreferrer"
                >
                  Install gh CLI
                </a>
              </span>
            ) : !ghStatus.meetsMinVersion ? (
              <span className="text-amber-300 font-mono">
                v{ghStatus.version} (needs &gt;= 2.13.0)
              </span>
            ) : notGhAuthed ? (
              <span className="text-amber-300">
                v{ghStatus.version} · Not authenticated (run{" "}
                <code className="font-mono text-amber-200">gh auth login</code>)
              </span>
            ) : missingScope ? (
              <span className="text-amber-300">
                v{ghStatus.version} · Missing{" "}
                <code className="font-mono text-amber-200">codespace</code> scope
                (background polling paused)
              </span>
            ) : (
              <span className="text-emerald-400 font-mono">
                v{ghStatus.version} · Ready
              </span>
            )}
          </div>

          {missingScope && (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/80">
              <code className="text-[11px] font-mono text-amber-200/90">
                {GH_REFRESH_CMD}
              </code>
              <CopyButton text={GH_REFRESH_CMD} label="Copy command" />
            </div>
          )}
        </div>
      )}

      {error && (
        <div className="text-xs text-rose-300 bg-rose-950/30 border border-rose-500/30 p-2.5 rounded-lg">
          {error}
        </div>
      )}

      {/* Codespace list */}
      {pollAllowed && items.length === 0 && !loading && (
        <p className="text-xs text-slate-500 py-4 text-center border border-dashed border-slate-800 rounded-lg">
          {codespaces.length === 0
            ? "No Codespaces found in your GitHub account."
            : "No Codespaces are currently open in VS Code. Toggle 'Show all' to view your full inventory."}
        </p>
      )}

      <div className="space-y-2">
        {items.map((item) => {
          const conn = item.connection;
          const connState = conn?.connectionState;
          const isConnected = connState === "connected";
          const isInProgress =
            connState === "connecting" ||
            connState === "disconnecting" ||
            connState === "reconnecting";
          const isError = connState === "error";
          const isAvailable = item.info.state === KNOWN_CODESPACE_STATES.AVAILABLE;
          const isShutdown = item.info.state === KNOWN_CODESPACE_STATES.SHUTDOWN;
          const isOtherState = !isAvailable && !isShutdown && !connState;
          const errorHint = isError ? describeError(conn?.errorCode) : null;
          const detailsOpen = expandedDetails.has(item.info.name);
          const hasDetails = isError || isConnected;

          return (
            <div
              key={item.info.name}
              className={`bg-slate-950/60 border border-slate-800 rounded-lg p-3 ${
                isOtherState ? "opacity-50" : ""
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span>{stateIcon(connState)}</span>
                    <span className="font-mono text-xs text-slate-100 truncate">
                      {item.info.displayName}
                    </span>
                    {conn?.source === "vscode-auto" && (
                      <span
                        title="Auto-bridged from VS Code"
                        className="text-[10px] px-1.5 py-0.5 rounded bg-blue-900/40 text-blue-300 border border-blue-700/50"
                      >
                        VS Code auto
                      </span>
                    )}
                    {isConnected && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-900/40 text-emerald-300 border border-emerald-700/50">
                        connected
                      </span>
                    )}
                    {isInProgress && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-900/40 text-amber-300 border border-amber-700/50">
                        {connState}
                      </span>
                    )}
                    {isError && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-900/40 text-rose-300 border border-rose-700/50">
                        error{conn?.errorCode ? `: ${conn.errorCode}` : ""}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-slate-400 mt-1 ml-6">
                    {item.info.repository}
                  </div>

                  {isInProgress && (
                    <div className="text-[11px] text-amber-300/90 mt-1 ml-6">
                      {describeProgress(connState, conn?.progress)}
                    </div>
                  )}

                  {isConnected && conn && (
                    <div className="text-[11px] text-slate-400 mt-1 ml-6 flex flex-wrap gap-x-3 gap-y-1">
                      <span title="local port → remote port">
                        port <span className="text-slate-200 font-mono">:{conn.localPort}</span>
                        {" → "}
                        <span className="text-slate-200 font-mono">:{conn.remotePort}</span>
                      </span>
                      <span title="time since connected">
                        up <span className="text-slate-200">{formatUptime(conn.connectedAt)}</span>
                      </span>
                      <span title="last successful health check">
                        health <span className="text-slate-200">{formatRelative(conn.lastHealthCheck)}</span>
                      </span>
                      {conn.reconnectAttempts > 0 && (
                        <span>
                          reconnects <span className="text-slate-200">{conn.reconnectAttempts}</span>
                        </span>
                      )}
                    </div>
                  )}

                  {isError && (
                    <div className="text-[11px] mt-1 ml-6">
                      {errorHint && <div className="text-rose-300">{errorHint}</div>}
                      {conn?.errorMessage && (
                        <div className="text-rose-400/80 mt-0.5">{conn.errorMessage}</div>
                      )}
                    </div>
                  )}

                  {!connState && !isAvailable && !isShutdown && (
                    <div className="text-[11px] text-slate-400 mt-1 ml-6">
                      state: {item.info.state}
                    </div>
                  )}

                  {hasDetails && (
                    <button
                      type="button"
                      onClick={() => toggleDetails(item.info.name)}
                      className="text-[11px] text-slate-500 hover:text-slate-300 mt-1 ml-6"
                    >
                      {detailsOpen ? "▾ Hide details" : "▸ Show details"}
                    </button>
                  )}
                  {hasDetails && detailsOpen && conn && (
                    <div className="text-[11px] text-slate-500 mt-1 ml-6 font-mono space-y-0.5">
                      <div>id: {conn.id}</div>
                      <div>source: {conn.source}</div>
                      <div>state: {conn.connectionState}</div>
                      {conn.progress && <div>phase: {conn.progress.phase}</div>}
                      {conn.errorCode && <div>errorCode: {conn.errorCode}</div>}
                      <div>reconnectAttempts: {conn.reconnectAttempts}</div>
                      <div>
                        connectedAt:{" "}
                        {conn.connectedAt
                          ? new Date(conn.connectedAt).toLocaleString()
                          : "—"}
                      </div>
                      <div>
                        lastHealthCheck:{" "}
                        {conn.lastHealthCheck
                          ? new Date(conn.lastHealthCheck).toLocaleString()
                          : "—"}
                      </div>
                    </div>
                  )}
                </div>
                <div className="flex gap-2 ml-3 shrink-0">
                  {isConnected && (
                    <button
                      type="button"
                      onClick={() => void handleDisconnect(item.info.name)}
                      className="text-xs px-2.5 py-1 bg-rose-600 hover:bg-rose-500 rounded-md transition-colors"
                    >
                      Disconnect
                    </button>
                  )}
                  {isError && (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleConnect(item.info.name)}
                        className="text-xs px-2.5 py-1 bg-amber-600 hover:bg-amber-500 rounded-md transition-colors"
                      >
                        Reconnect
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          void api.codespace.dismiss(item.info.name);
                          setConnections((prev) =>
                            prev.filter((c) => c.id !== item.info.name),
                          );
                        }}
                        className="text-xs px-2.5 py-1 bg-slate-700 hover:bg-slate-600 rounded-md transition-colors"
                      >
                        Dismiss
                      </button>
                    </>
                  )}
                  {!connState && isAvailable && (
                    <button
                      type="button"
                      onClick={() => void handleConnect(item.info.name)}
                      className="text-xs px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 rounded-md transition-colors"
                    >
                      Connect
                    </button>
                  )}
                  {!connState && isShutdown && (
                    <button
                      type="button"
                      onClick={() => void handleConnect(item.info.name)}
                      className="text-xs px-2.5 py-1 bg-blue-600 hover:bg-blue-500 rounded-md transition-colors"
                    >
                      Start & Connect
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
