import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import TopHeader, { type AppTab } from "./components/TopHeader";
import AuthPanel from "./components/AuthPanel";
import DshGatewayPanel from "./components/DshGatewayPanel";
import AgentPanel from "./components/AgentPanel";
import SettingsPanel from "./components/SettingsPanel";
import CodespacePanel from "./components/CodespacePanel";
import RequestLog from "./components/RequestLog";
import StatusBar from "./components/StatusBar";
import type {
  AuthStatus,
  ProxyStatus,
  AppConfig,
  RequestLogEntry,
} from "../shared/types";
import type { AgentDescriptor } from "../agents/types";
import type { CopilotBridgeAPI } from "../preload";
import { isHealthProbe } from "./utils/ui-helpers";

declare global {
  interface Window {
    copilotBridge: CopilotBridgeAPI;
  }
}

const api = window.copilotBridge;
const MAX_LOGS = 200; // 10 pages × 20 per page

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>("overview");
  const [authStatus, setAuthStatus] = useState<AuthStatus>({ authenticated: false });
  const [proxyStatus, setProxyStatus] = useState<ProxyStatus>({
    running: false,
    port: 23337,
    requestCount: 0,
  });
  const [liveRequestCount, setLiveRequestCount] = useState(0);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [logs, setLogs] = useState<RequestLogEntry[]>([]);
  const [agents, setAgents] = useState<AgentDescriptor[]>([]);
  const [configRevision, setConfigRevision] = useState(0);
  const [codespaceConnectedCount, setCodespaceConnectedCount] = useState(0);
  const seenLogIdsRef = useRef<Set<string>>(new Set());

  // Initial state hydration
  useEffect(() => {
    api.getAuthStatus().then((s: AuthStatus) => setAuthStatus(s));
    api.getProxyStatus().then((s: ProxyStatus) => {
      setProxyStatus(s);
      setLiveRequestCount(s.requestCount);
    });
    api.getConfig().then((c: AppConfig) => setConfig(c));
    api.agents.list().then((list) => setAgents(list as AgentDescriptor[]));
  }, []);

  // Main-process event subscriptions
  useEffect(() => {
    const unsubAuth = api.onAuthStatusChanged((s) =>
      setAuthStatus(s as AuthStatus),
    );
    const unsubProxy = api.onProxyStatusChanged((s) => {
      const next = s as ProxyStatus;
      setProxyStatus(next);
      setLiveRequestCount((prev) =>
        next.running ? Math.max(prev, next.requestCount) : next.requestCount,
      );
    });
    const unsubLog = api.onRequestLog((log) => {
      const incoming = log as RequestLogEntry;
      if (!seenLogIdsRef.current.has(incoming.id)) {
        seenLogIdsRef.current.add(incoming.id);
        if (seenLogIdsRef.current.size > 1000) {
          const oldest = seenLogIdsRef.current.values().next().value;
          if (oldest) seenLogIdsRef.current.delete(oldest);
        }
        setLiveRequestCount((prev) => prev + 1);
      }
      setLogs((prev) => {
        const idx = prev.findIndex((item) => item.id === incoming.id);
        if (idx !== -1) {
          const next = prev.slice();
          next[idx] = incoming;
          return next;
        }
        return [incoming, ...prev].slice(0, MAX_LOGS);
      });
    });

    return () => {
      unsubAuth();
      unsubProxy();
      unsubLog();
    };
  }, []);

  useEffect(() => {
    api.getConfig().then((c: AppConfig) => setConfig(c));
  }, [proxyStatus.running, proxyStatus.port]);

  const handleLogin = useCallback(async () => {
    await api.startLogin();
  }, []);

  const handleLogout = useCallback(async () => {
    await api.logout();
  }, []);

  const handleReauthorize = useCallback(async () => {
    await api.reauthorize();
  }, []);

  const handleStartProxy = useCallback(async () => {
    await api.startProxy();
  }, []);

  const handleStopProxy = useCallback(async () => {
    await api.stopProxy();
  }, []);

  const handleCodexConfigChanged = useCallback(() => {
    setConfigRevision((prev) => prev + 1);
  }, []);

  const handleClearLogs = useCallback(() => {
    setLogs([]);
  }, []);

  const errorCount = useMemo(
    () =>
      logs.filter(
        (l) =>
          !isHealthProbe(l.path) &&
          (l.status >= 400 || Boolean(l.error) || Boolean(l.upstreamError)),
      ).length,
    [logs],
  );

  const effectivePort = proxyStatus.port || config?.proxyPort || 23337;

  return (
    <div className="h-screen bg-slate-950 text-slate-100 flex flex-col overflow-hidden">
      <TopHeader
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        authStatus={authStatus}
        proxyStatus={proxyStatus}
        liveRequestCount={liveRequestCount}
        codespaceConnectedCount={codespaceConnectedCount}
        errorCount={errorCount}
        onLogin={() => void handleLogin()}
        onLogout={() => void handleLogout()}
        onStartProxy={() => void handleStartProxy()}
        onStopProxy={() => void handleStopProxy()}
      />

      <main className="flex-1 overflow-y-auto p-4 space-y-4">
        <AuthPanel
          status={authStatus}
          onLogin={() => void handleLogin()}
          onReauthorize={() => void handleReauthorize()}
        />

        {/* Keep Overview mounted across tab switches so model lists, card
            drawers, and RequestLog filters/pagination never reset. */}
        <div className={activeTab === "overview" ? "space-y-4" : "hidden"}>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">
            {agents.map((agent) => (
              <AgentPanel
                key={agent.id}
                agent={agent}
                authenticated={authStatus.authenticated}
                proxyRunning={proxyStatus.running}
                configReloadKey={`${config?.proxyPort ?? ""}:${configRevision}`}
                onCodexConfigChanged={handleCodexConfigChanged}
              />
            ))}
            <DshGatewayPanel
              authenticated={authStatus.authenticated}
              proxyRunning={proxyStatus.running}
              proxyPort={effectivePort}
            />
          </div>

          <RequestLog logs={logs} onClear={handleClearLogs} />
        </div>

        {/* Keep tunnel status subscribed even when the Codespaces tab is hidden. */}
        <div className={activeTab === "codespaces" ? "block" : "hidden"}>
          <CodespacePanel
            active={activeTab === "codespaces"}
            authenticated={authStatus.authenticated}
            onConnectedCountChange={setCodespaceConnectedCount}
          />
        </div>

        {activeTab === "settings" && (
          <SettingsPanel onCodexConfigChanged={handleCodexConfigChanged} />
        )}
      </main>

      <StatusBar
        proxyPort={effectivePort}
        proxyRunning={proxyStatus.running}
        appVersion={config?.appVersion ?? "local"}
      />
    </div>
  );
}
