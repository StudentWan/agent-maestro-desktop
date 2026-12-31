import React, { useState, useEffect, useCallback } from "react";
import CodexAdvancedSettings from "./CodexAdvancedSettings";
import ToggleSwitch from "./ToggleSwitch";

const api = window.copilotBridge;

interface Props {
  onCodexConfigChanged?: () => void;
}

export default function SettingsPanel({ onCodexConfigChanged }: Props) {
  const [autoStart, setAutoStart] = useState(false);
  const [savingLog, setSavingLog] = useState(false);
  const [logSaveMessage, setLogSaveMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api.getAutoStart().then((enabled: boolean) => {
      if (!cancelled) setAutoStart(enabled);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleToggleAutoStart = useCallback((next: boolean) => {
    setAutoStart(next);
    api.setAutoStart(next);
  }, []);

  const handleSaveDiagnosticLog = useCallback(async () => {
    setSavingLog(true);
    setLogSaveMessage(null);
    try {
      const result = await api.saveDiagnosticLog();
      if (result?.canceled) {
        setLogSaveMessage("Save canceled");
      } else if (result?.error) {
        setLogSaveMessage(`Could not save logs: ${result.error}`);
      } else {
        setLogSaveMessage("Diagnostic logs saved");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setLogSaveMessage(`Could not save logs: ${message}`);
      void api.logDiagnostic(
        "error",
        "Failed to save diagnostic logs from SettingsPanel",
        message,
      );
    } finally {
      setSavingLog(false);
    }
  }, []);

  return (
    <div className="space-y-4">
      {/* General Settings */}
      <section className="bg-slate-900 rounded-xl p-4 border border-slate-800 space-y-4">
        <h2 className="text-sm font-semibold text-slate-100">General</h2>

        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <label
              htmlFor="general-auto-start"
              className="text-sm text-slate-200 font-medium block cursor-pointer"
            >
              Start on boot
            </label>
            <p className="text-xs text-slate-500 mt-0.5">
              Launch Agent Maestro automatically when you sign in to Windows/macOS
            </p>
          </div>
          <ToggleSwitch
            id="general-auto-start"
            checked={autoStart}
            onChange={handleToggleAutoStart}
          />
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-slate-800 pt-4">
          <div className="min-w-0">
            <p className="text-sm text-slate-200 font-medium">Diagnostic logs</p>
            <p className="text-xs text-slate-500 mt-0.5">
              Export local runtime and proxy logs for troubleshooting
            </p>
            {logSaveMessage && (
              <p className="text-xs text-slate-400 mt-1">{logSaveMessage}</p>
            )}
          </div>
          <button
            type="button"
            onClick={() => void handleSaveDiagnosticLog()}
            disabled={savingLog}
            className="self-start sm:self-auto px-3 py-1.5 text-xs font-medium bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg transition-colors shrink-0"
          >
            {savingLog ? "Saving..." : "Save logs"}
          </button>
        </div>
      </section>

      {/* Codex-only Settings (clearly scoped so DSH / Claude users know they're isolated) */}
      <section className="bg-slate-900 rounded-xl p-4 border border-slate-800 space-y-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-100">
              Codex CLI Preferences
            </h2>
            <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
              Codex only
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            These options apply only to <code className="font-mono text-slate-400">/codex/v1/*</code>{" "}
            and <code className="font-mono text-slate-400">~/.codex/config.toml</code> — DeepSeek Harness and Claude Code are unaffected.
          </p>
        </div>
        <CodexAdvancedSettings onCodexConfigChanged={onCodexConfigChanged} />
      </section>
    </div>
  );
}
