import React, { useCallback, useState } from "react";
import type { AgentDescriptor } from "../../agents/types";
import AgentConfigPanel from "./AgentConfigPanel";
import AgentModelSelector from "./AgentModelSelector";
import CodexAdvancedSettings from "./CodexAdvancedSettings";

interface Props {
  agent: AgentDescriptor;
  authenticated: boolean;
  proxyRunning: boolean;
  configReloadKey: unknown;
  onCodexConfigChanged?: () => void;
}

/**
 * Per-agent card. Automatically collapses 0-model agents (e.g. Claude on
 * Copilot plans without Anthropic access) into a quiet one-line notice instead
 * of occupying half the viewport with a contradictory "configured" banner.
 */
export default function AgentPanel({
  agent,
  authenticated,
  proxyRunning,
  configReloadKey,
  onCodexConfigChanged,
}: Props) {
  const [modelStatus, setModelStatus] = useState<{ loading: boolean; count: number }>({
    loading: true,
    count: 0,
  });
  const [showManual, setShowManual] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const handleStatusChange = useCallback(
    (status: { loading: boolean; count: number }) => {
      setModelStatus(status);
    },
    [],
  );

  if (!authenticated) {
    return (
      <section className="bg-slate-900 rounded-xl p-4 border border-slate-800">
        <div className="flex items-center justify-between gap-2 mb-1">
          <h2 className="text-sm font-semibold text-slate-100">
            {agent.displayName}
          </h2>
          <span className="text-[11px] text-slate-500">Sign in required</span>
        </div>
        <p className="text-xs text-slate-500">
          Log in with GitHub Copilot to configure {agent.displayName}.
        </p>
      </section>
    );
  }

  const isUnavailable = !modelStatus.loading && modelStatus.count === 0;

  // Compact single-row collapsed state when the user's Copilot account has no
  // eligible models for this agent.
  if (isUnavailable) {
    return (
      <section className="col-span-full order-last bg-slate-900/60 rounded-xl px-4 py-2.5 border border-slate-800/80 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-2 h-2 rounded-full bg-slate-600 shrink-0" />
            <span className="text-xs font-medium text-slate-300">
              {agent.displayName}
            </span>
            <span className="text-xs text-slate-500 truncate">
              · No models available on this Copilot account
            </span>
          </div>
          {proxyRunning && (
            <button
              type="button"
              onClick={() => setShowManual((v) => !v)}
              className="text-[11px] text-slate-500 hover:text-slate-300 transition-colors shrink-0"
            >
              {showManual ? "▾ Hide setup" : "▸ Show setup"}
            </button>
          )}
        </div>

        {/* Keep selector mounted invisibly? No — reloadKey triggers refetch if we keep it mounted or re-evaluate.
            Actually keep AgentModelSelector mounted so reloadKey (e.g. legacy toggle) still re-fetches! */}
        <div className="hidden">
          <AgentModelSelector
            agent={agent}
            reloadKey={configReloadKey}
            onStatusChange={handleStatusChange}
          />
        </div>

        {proxyRunning && showManual && (
          <AgentConfigPanel
            agent={agent}
            reloadKey={configReloadKey}
            showManual={true}
            onToggleManual={() => setShowManual((v) => !v)}
          />
        )}
      </section>
    );
  }

  const isCodex = agent.id === "codex";
  const badgeTone = isCodex
    ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
    : "bg-amber-500/15 text-amber-300 border-amber-500/30";

  return (
    <section className="bg-slate-900 rounded-xl p-4 border border-slate-800 flex flex-col justify-between gap-3">
      <div className="space-y-3">
        {/* Card header */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wide border shrink-0 ${badgeTone}`}
            >
              CLI
            </span>
            <h2 className="text-sm font-semibold text-slate-100 truncate">
              {agent.displayName}
            </h2>
          </div>
          {proxyRunning ? (
            <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 px-2 py-0.5 rounded-full shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
              Auto-configured
            </span>
          ) : (
            <span className="text-[11px] text-slate-400 bg-slate-800 px-2 py-0.5 rounded-full shrink-0">
              Proxy stopped
            </span>
          )}
        </div>

        <AgentModelSelector
          agent={agent}
          reloadKey={configReloadKey}
          onStatusChange={handleStatusChange}
        />

        {proxyRunning && (
          <AgentConfigPanel
            agent={agent}
            reloadKey={configReloadKey}
            showManual={showManual}
            onToggleManual={() => setShowManual((v) => !v)}
          />
        )}
      </div>

      {/* Footer disclosure bar */}
      <div className="space-y-2.5 pt-2 border-t border-slate-800/80">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          {proxyRunning && (
            <button
              type="button"
              onClick={() => setShowManual((v) => !v)}
              className="text-xs text-slate-400 hover:text-slate-200 transition-colors"
            >
              {showManual ? "▾ Hide manual setup" : "▸ Manual setup"}
            </button>
          )}
          {isCodex && (
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="text-xs text-slate-400 hover:text-slate-200 transition-colors ml-auto"
            >
              {showAdvanced ? "▾ Hide advanced" : "▸ Advanced (4)"}
            </button>
          )}
        </div>

        {isCodex && showAdvanced && (
          <div className="p-3 rounded-lg bg-slate-950/70 border border-slate-800">
            <CodexAdvancedSettings
              compact
              onCodexConfigChanged={onCodexConfigChanged}
            />
          </div>
        )}
      </div>
    </section>
  );
}
