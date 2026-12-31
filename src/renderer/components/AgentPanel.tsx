import React, { useCallback, useEffect, useState } from "react";
import type { AgentDescriptor, AgentModelInfo } from "../../agents/types";
import AgentConfigPanel from "./AgentConfigPanel";
import AgentModelSelector from "./AgentModelSelector";
import CodexAdvancedSettings from "./CodexAdvancedSettings";

const api = window.copilotBridge;

interface Props {
  agent: AgentDescriptor;
  authenticated: boolean;
  proxyRunning: boolean;
  configReloadKey: unknown;
  onCodexConfigChanged?: () => void;
}

/**
 * Per-agent card. Owns model-catalog fetching directly so transitioning
 * between the full card and the collapsed 0-model bar never unmounts/remounts
 * a child fetcher or causes re-fetch loops.
 */
export default function AgentPanel({
  agent,
  authenticated,
  proxyRunning,
  configReloadKey,
  onCodexConfigChanged,
}: Props) {
  const [models, setModels] = useState<AgentModelInfo[]>([]);
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  useEffect(() => {
    if (!authenticated) {
      setModels([]);
      setSelectedModel(null);
      setLoading(false);
      setLoadedOnce(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    void api.logDiagnostic("info", `Loading models for ${agent.id}`);
    Promise.all([
      api.agents.getAvailableModels(agent.id),
      api.agents.getSelectedModel(agent.id),
    ])
      .then(([availableModels, selected]) => {
        if (cancelled) return;
        const modelList = availableModels as AgentModelInfo[];
        setModels(modelList);
        setSelectedModel(selected as string | null);
        setLoadedOnce(true);
        void api.logDiagnostic("info", `Loaded models for ${agent.id}`, {
          count: modelList.length,
          selected,
          selectedInList:
            typeof selected === "string" &&
            modelList.some((model) => model.id === selected),
          modelIds: modelList.map((model) => model.id),
        });
        if (modelList.length === 0) {
          void api.logDiagnostic(
            "warn",
            `No models available in renderer for ${agent.id}`,
          );
        } else if (
          typeof selected === "string" &&
          selected.length > 0 &&
          !modelList.some((model) => model.id === selected)
        ) {
          void api.logDiagnostic(
            "warn",
            `Selected model is not present in renderer list for ${agent.id}`,
            {
              selected,
              modelIds: modelList.map((model) => model.id),
            },
          );
        }
      })
      .catch((error) => {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : String(error);
        setModels([]);
        setLoadedOnce(true);
        void api.logDiagnostic(
          "error",
          `Failed to load models for ${agent.id}`,
          message,
        );
      })
      .finally(() => {
        if (cancelled) return;
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [agent.id, authenticated, configReloadKey]);

  const handleSelectModel = useCallback(
    (modelId: string) => {
      setSelectedModel(modelId);
      void api.logDiagnostic(
        "info",
        `Renderer selected model for ${agent.id}`,
        modelId,
      );
      void api.agents
        .setSelectedModel(agent.id, modelId)
        .then((savedModelId) => {
          void api.logDiagnostic(
            "info",
            `Saved selected model for ${agent.id}`,
            savedModelId,
          );
        })
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          void api.logDiagnostic(
            "error",
            `Failed to set selected model for ${agent.id}`,
            message,
          );
        });
    },
    [agent.id],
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

  const isUnavailable = loadedOnce && !loading && models.length === 0;

  // Compact single-row collapsed bar when the user's Copilot account has no
  // eligible models for this agent. No child fetcher is mounted here, so
  // switching into this branch can never trigger another fetch.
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
          models={models}
          selectedModel={selectedModel}
          loading={loading}
          onSelectModel={handleSelectModel}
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
