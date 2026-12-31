import React, { useCallback, useEffect, useState } from "react";
import type { AgentDescriptor, AgentModelInfo } from "../../agents/types";

interface Props {
  agent: AgentDescriptor;
  reloadKey?: unknown;
  onStatusChange?: (status: { loading: boolean; count: number }) => void;
}

const api = window.copilotBridge;

/**
 * Generic per-agent model picker. Reports loading state and model count up to
 * AgentPanel so 0-model agents can collapse cleanly without clutter.
 */
export default function AgentModelSelector({
  agent,
  reloadKey,
  onStatusChange,
}: Props) {
  const [models, setModels] = useState<AgentModelInfo[]>([]);
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    onStatusChange?.({ loading: true, count: 0 });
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
        onStatusChange?.({ loading: false, count: modelList.length });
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
        onStatusChange?.({ loading: false, count: 0 });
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
  }, [agent.id, reloadKey, onStatusChange]);

  const handleModelChange = useCallback(
    (e: React.ChangeEvent<HTMLSelectElement>) => {
      const modelId = e.target.value;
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

  if (loading) {
    return (
      <div className="space-y-1.5">
        <div className="text-[10px] uppercase tracking-wider text-slate-500">
          Active Model
        </div>
        <div className="h-8 rounded-lg bg-slate-950/70 border border-slate-800 px-3 flex items-center text-xs text-slate-400">
          Loading models…
        </div>
      </div>
    );
  }

  if (models.length === 0) {
    return null;
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label
          htmlFor={`model-select-${agent.id}`}
          className="text-[10px] uppercase tracking-wider text-slate-500"
        >
          Active Model
        </label>
        <span className="text-[11px] font-mono text-slate-500">
          {models.length} available
        </span>
      </div>
      <select
        id={`model-select-${agent.id}`}
        value={selectedModel ?? ""}
        onChange={handleModelChange}
        className="w-full bg-slate-950 border border-slate-700/80 hover:border-slate-600 rounded-lg px-2.5 py-1.5 text-xs text-slate-100 font-mono focus:outline-none focus:border-blue-500 transition-colors"
      >
        <option value="" disabled>
          Select a model...
        </option>
        {models.map((model) => (
          <option key={model.id} value={model.id}>
            {model.name}
          </option>
        ))}
      </select>
      {selectedModel && (
        <p className="text-[11px] text-slate-500">{agent.modelHint}</p>
      )}
    </div>
  );
}
