import React from "react";
import type { AgentDescriptor, AgentModelInfo } from "../../agents/types";

interface Props {
  agent: AgentDescriptor;
  models: AgentModelInfo[];
  selectedModel: string | null;
  loading: boolean;
  onSelectModel: (modelId: string) => void;
}

/**
 * Pure controlled per-agent model picker. Data fetching lives in AgentPanel so
 * layout transitions (e.g. collapsing 0-model agents) never remount or re-fetch.
 */
export default function AgentModelSelector({
  agent,
  models,
  selectedModel,
  loading,
  onSelectModel,
}: Props) {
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
        onChange={(e) => onSelectModel(e.target.value)}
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
