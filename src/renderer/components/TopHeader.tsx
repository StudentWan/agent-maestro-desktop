import React, { useEffect, useState } from "react";
import type { AuthStatus, ProxyStatus } from "../../shared/types";

export type AppTab = "overview" | "codespaces" | "settings";

interface TopHeaderProps {
  activeTab: AppTab;
  onSelectTab: (tab: AppTab) => void;
  authStatus: AuthStatus;
  proxyStatus: ProxyStatus;
  liveRequestCount: number;
  codespaceConnectedCount: number;
  errorCount: number;
  onLogin: () => void;
  onLogout: () => void;
  onStartProxy: () => void;
  onStopProxy: () => void;
}

export default function TopHeader({
  activeTab,
  onSelectTab,
  authStatus,
  proxyStatus,
  liveRequestCount,
  codespaceConnectedCount,
  errorCount,
  onLogin,
  onLogout,
  onStartProxy,
  onStopProxy,
}: TopHeaderProps) {
  const [confirmAction, setConfirmAction] = useState<"stop" | "logout" | null>(null);
  const [copiedPort, setCopiedPort] = useState(false);

  // Auto-cancel destructive confirmation after 4 seconds
  useEffect(() => {
    if (!confirmAction) return;
    const t = setTimeout(() => setConfirmAction(null), 4000);
    return () => clearTimeout(t);
  }, [confirmAction]);

  const handleCopyBase = () => {
    void navigator.clipboard
      ?.writeText(`http://127.0.0.1:${proxyStatus.port}`)
      .then(() => {
        setCopiedPort(true);
        setTimeout(() => setCopiedPort(false), 1400);
      });
  };

  const tabs: Array<{ id: AppTab; label: string; badge?: string | number; badgeTone?: "emerald" | "rose" }> = [
    {
      id: "overview",
      label: "Overview",
      ...(errorCount > 0 ? { badge: errorCount, badgeTone: "rose" } : {}),
    },
    {
      id: "codespaces",
      label: "Codespaces",
      ...(codespaceConnectedCount > 0
        ? { badge: codespaceConnectedCount, badgeTone: "emerald" }
        : {}),
    },
    { id: "settings", label: "Settings" },
  ];

  return (
    <header className="px-4 py-2.5 bg-slate-900 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
      {/* Brand + Tab Nav */}
      <div className="flex items-center gap-4 min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <div className="w-6 h-6 rounded-md bg-gradient-to-br from-blue-500 to-indigo-600 flex items-center justify-center text-xs font-bold text-white shadow-sm">
            M
          </div>
          <span className="text-sm font-semibold tracking-tight text-slate-100">
            Agent Maestro
          </span>
        </div>

        <nav
          aria-label="Primary sections"
          className="flex items-center bg-slate-950/70 p-0.5 rounded-lg border border-slate-800"
        >
          {tabs.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onSelectTab(tab.id)}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors flex items-center gap-1.5 ${
                  active
                    ? "bg-slate-800 text-slate-100 shadow-sm"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <span>{tab.label}</span>
                {tab.badge !== undefined && (
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono leading-4 ${
                      tab.badgeTone === "rose"
                        ? "bg-rose-500/20 text-rose-300"
                        : "bg-emerald-500/20 text-emerald-300"
                    }`}
                  >
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Compact Live Status Controls */}
      <div className="flex items-center gap-2 flex-wrap">
        {/* Proxy pill */}
        <div className="flex items-center gap-2 px-2.5 py-1 rounded-lg bg-slate-950/80 border border-slate-800 text-xs">
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              proxyStatus.running
                ? "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.6)]"
                : "bg-slate-500"
            }`}
          />
          <button
            type="button"
            onClick={handleCopyBase}
            title="Click to copy local proxy base URL"
            className="font-mono text-slate-200 hover:text-blue-300 transition-colors"
          >
            {copiedPort
              ? "Copied URL"
              : proxyStatus.running
                ? `:${proxyStatus.port}`
                : "Stopped"}
          </button>
          {proxyStatus.running && (
            <span
              className="text-slate-500 font-mono border-l border-slate-800 pl-2"
              title="Requests served since proxy started"
            >
              {liveRequestCount} req
            </span>
          )}
          {proxyStatus.running ? (
            confirmAction === "stop" ? (
              <button
                type="button"
                onClick={() => {
                  setConfirmAction(null);
                  onStopProxy();
                }}
                className="ml-1 px-1.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-medium transition-colors"
              >
                Confirm stop
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmAction("stop")}
                title="Stop proxy server"
                className="ml-1 px-1.5 py-0.5 rounded text-[11px] text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 transition-colors"
              >
                Stop
              </button>
            )
          ) : (
            <button
              type="button"
              onClick={onStartProxy}
              className="ml-1 px-2 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium transition-colors"
            >
              Start
            </button>
          )}
        </div>

        {/* Account pill */}
        <div className="flex items-center gap-2 px-2.5 py-1 rounded-lg bg-slate-950/80 border border-slate-800 text-xs">
          {authStatus.authenticated ? (
            <>
              <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" />
              <span className="font-mono text-slate-200 max-w-[140px] truncate">
                {authStatus.username || "Connected"}
              </span>
              {confirmAction === "logout" ? (
                <button
                  type="button"
                  onClick={() => {
                    setConfirmAction(null);
                    onLogout();
                  }}
                  className="ml-1 px-1.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-medium transition-colors"
                >
                  Confirm
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmAction("logout")}
                  title="Sign out of GitHub Copilot"
                  className="ml-1 px-1.5 py-0.5 rounded text-[11px] text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 transition-colors"
                >
                  Sign out
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              onClick={onLogin}
              className="px-2 py-0.5 rounded bg-blue-600 hover:bg-blue-500 text-white text-[11px] font-medium transition-colors"
            >
              Login with GitHub
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
