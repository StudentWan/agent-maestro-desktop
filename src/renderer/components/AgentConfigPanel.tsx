import React, { useEffect, useState } from "react";
import type { AgentAppConfig, AgentDescriptor } from "../../agents/types";
import CopyButton from "./CopyButton";

interface Props {
  agent: AgentDescriptor;
  reloadKey?: unknown;
  /** Controlled toggle from parent card when sharing the footer action bar. */
  showManual?: boolean;
  onToggleManual?: () => void;
  hideBaseUrlBox?: boolean;
}

const api = window.copilotBridge;

/**
 * Generic per-agent config snippet & Base URL panel with Copy confirmation.
 */
export default function AgentConfigPanel({
  agent,
  reloadKey,
  showManual: controlledShowManual,
  onToggleManual,
  hideBaseUrlBox = false,
}: Props) {
  const [config, setConfig] = useState<AgentAppConfig | null>(null);
  const [uncontrolledShow, setUncontrolledShow] = useState(false);

  const showManual = controlledShowManual ?? uncontrolledShow;
  const toggleManual =
    onToggleManual ?? (() => setUncontrolledShow((v) => !v));

  useEffect(() => {
    let cancelled = false;
    api.agents.getConfig(agent.id).then((c) => {
      if (cancelled) return;
      setConfig((c as AgentAppConfig) ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [agent.id, reloadKey]);

  if (!config) {
    return null;
  }

  const envEntries = Object.entries(config.snippet.envVars);
  const envBlock = envEntries
    .map(([key, value]) => `export ${key}=${value}`)
    .join("\n");
  const hasManual = envEntries.length > 0 || Boolean(config.snippet.file);

  return (
    <div className="space-y-2.5">
      {!hideBaseUrlBox && (
        <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-950/80 border border-slate-800">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              Base URL
            </div>
            <code className="text-xs font-mono text-emerald-300 truncate block">
              {config.baseUrl}
            </code>
          </div>
          <CopyButton text={config.baseUrl} label="Copy URL" />
        </div>
      )}

      {!onToggleManual && hasManual && (
        <button
          type="button"
          onClick={toggleManual}
          className="text-xs text-slate-400 hover:text-slate-200 transition-colors"
        >
          {showManual ? "▾ Hide manual setup" : "▸ Show manual setup"}
        </button>
      )}

      {showManual && envEntries.length > 0 && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[11px] text-slate-400 truncate">
              {config.snippet.envLabel || "Environment variables"}
            </p>
            <CopyButton text={envBlock} label="Copy" />
          </div>
          <pre className="bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-[11px] font-mono text-emerald-300/90 overflow-x-auto">
            {envBlock}
          </pre>
        </div>
      )}

      {showManual && config.snippet.file && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[11px] text-slate-400 font-mono truncate">
              {config.snippet.file.path} (auto-managed)
            </p>
            <CopyButton text={config.snippet.file.content} label="Copy" />
          </div>
          <pre className="max-h-52 overflow-auto bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-[11px] font-mono text-amber-200/90">
            {config.snippet.file.content}
          </pre>
        </div>
      )}
    </div>
  );
}
