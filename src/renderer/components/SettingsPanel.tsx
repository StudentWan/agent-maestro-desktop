import React, { useState, useEffect, useCallback } from "react";

const api = window.copilotBridge;

interface Props {
  onCodexConfigChanged?: () => void;
}

export default function SettingsPanel({ onCodexConfigChanged }: Props) {
  const [autoStart, setAutoStart] = useState(false);
  const [showGeminiReasoning, setShowGeminiReasoning] = useState<boolean | null>(null);
  const [savingGeminiReasoning, setSavingGeminiReasoning] = useState(false);
  const [geminiReasoningError, setGeminiReasoningError] = useState<string | null>(null);
  const [codexRequiresOpenaiAuth, setCodexRequiresOpenaiAuth] = useState<boolean | null>(null);
  const [savingCodexOpenaiAuth, setSavingCodexOpenaiAuth] = useState(false);
  const [codexOpenaiAuthError, setCodexOpenaiAuthError] = useState<string | null>(null);
  const [savingLog, setSavingLog] = useState(false);
  const [logSaveMessage, setLogSaveMessage] = useState<string | null>(null);

  useEffect(() => {
    api.getAutoStart().then((enabled: boolean) => {
      setAutoStart(enabled);
    });
    api.getShowCodexGeminiReasoning().then(setShowGeminiReasoning).catch(() => {
      setGeminiReasoningError("Could not load Gemini reasoning preference.");
    });
    api.getCodexRequiresOpenaiAuth().then(setCodexRequiresOpenaiAuth).catch(() => {
      setCodexOpenaiAuthError("Could not load Codex ChatGPT login preference.");
    });
  }, []);

  const handleToggleAutoStart = useCallback(() => {
    const newValue = !autoStart;
    setAutoStart(newValue);
    api.setAutoStart(newValue);
  }, [autoStart]);

  const handleToggleGeminiReasoning = useCallback(async (enabled: boolean) => {
    setSavingGeminiReasoning(true);
    setGeminiReasoningError(null);
    try {
      await api.setShowCodexGeminiReasoning(enabled);
      setShowGeminiReasoning(enabled);
    } catch {
      setGeminiReasoningError("Could not save Gemini reasoning preference.");
    } finally {
      setSavingGeminiReasoning(false);
    }
  }, []);

  const handleToggleCodexOpenaiAuth = useCallback(async (enabled: boolean) => {
    setSavingCodexOpenaiAuth(true);
    setCodexOpenaiAuthError(null);
    try {
      await api.setCodexRequiresOpenaiAuth(enabled);
      setCodexRequiresOpenaiAuth(enabled);
      onCodexConfigChanged?.();
    } catch {
      setCodexOpenaiAuthError("Could not save Codex ChatGPT login preference.");
    } finally {
      setSavingCodexOpenaiAuth(false);
    }
  }, [onCodexConfigChanged]);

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
      void api.logDiagnostic("error", "Failed to save diagnostic logs from SettingsPanel", message);
    } finally {
      setSavingLog(false);
    }
  }, []);

  return (
    <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
      <h2 className="text-lg font-semibold mb-3">Settings</h2>
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-sm text-gray-300">Start on boot</p>
            <p className="text-xs text-gray-500">Launch automatically when you log in</p>
          </div>
          <button
            onClick={handleToggleAutoStart}
            className={`relative w-11 h-6 rounded-full transition-colors ${
              autoStart ? "bg-blue-600" : "bg-gray-600"
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white transition-transform ${
                autoStart ? "translate-x-5" : "translate-x-0"
              }`}
            />
          </button>
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-gray-700 pt-4">
          <div>
            <label htmlFor="codex-gemini-reasoning" className="text-sm text-gray-300">
              Show Gemini reasoning summaries in Codex
            </label>
            <p id="codex-gemini-reasoning-help" className="text-xs text-gray-500">
              Applies to new responses. Does not change reasoning effort.
            </p>
            {geminiReasoningError && (
              <p role="alert" className="text-xs text-red-400 mt-1">{geminiReasoningError}</p>
            )}
          </div>
          <input
            id="codex-gemini-reasoning"
            type="checkbox"
            role="switch"
            aria-describedby="codex-gemini-reasoning-help"
            checked={showGeminiReasoning === true}
            disabled={showGeminiReasoning === null || savingGeminiReasoning}
            onChange={(event) => void handleToggleGeminiReasoning(event.currentTarget.checked)}
            className="h-4 w-4 shrink-0 accent-blue-600 disabled:opacity-50"
          />
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-gray-700 pt-4">
          <div>
            <label htmlFor="codex-chatgpt-auth" className="text-sm text-gray-300">
              Allow ChatGPT login in Codex (Remote Control)
            </label>
            <p id="codex-chatgpt-auth-help" className="text-xs text-gray-500">
              Writes requires_openai_auth = true to local ~/.codex/config.toml while keeping model inference routed through Agent Maestro. Restart Codex Desktop after changing.
            </p>
            {codexOpenaiAuthError && (
              <p role="alert" className="text-xs text-red-400 mt-1">{codexOpenaiAuthError}</p>
            )}
          </div>
          <input
            id="codex-chatgpt-auth"
            type="checkbox"
            role="switch"
            aria-describedby="codex-chatgpt-auth-help"
            checked={codexRequiresOpenaiAuth === true}
            disabled={codexRequiresOpenaiAuth === null || savingCodexOpenaiAuth}
            onChange={(event) => void handleToggleCodexOpenaiAuth(event.currentTarget.checked)}
            className="h-4 w-4 shrink-0 accent-blue-600 disabled:opacity-50"
          />
        </div>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-gray-700 pt-4">
          <div className="min-w-0">
            <p className="text-sm text-gray-300">Diagnostic logs</p>
            <p className="text-xs text-gray-500">Save runtime logs to share with support</p>
            {logSaveMessage && (
              <p className="text-xs text-gray-400 mt-1">{logSaveMessage}</p>
            )}
          </div>
          <button
            onClick={handleSaveDiagnosticLog}
            disabled={savingLog}
            className="self-start sm:self-auto px-3 py-1.5 text-xs bg-gray-700 hover:bg-gray-600 disabled:opacity-50 disabled:cursor-not-allowed rounded transition-colors"
          >
            {savingLog ? "Saving..." : "Save logs"}
          </button>
        </div>
      </div>
    </div>
  );
}
