import React, { useCallback, useEffect, useState } from "react";
import ToggleSwitch from "./ToggleSwitch";

const api = window.copilotBridge;

interface Props {
  onCodexConfigChanged?: () => void;
  compact?: boolean;
}

/**
 * Codex-specific proxy & local-config toggles, unified with ToggleSwitch.
 * Mounted inside the Codex card's collapsible Advanced drawer AND in Settings.
 */
export default function CodexAdvancedSettings({
  onCodexConfigChanged,
  compact = false,
}: Props) {
  const [showGeminiReasoning, setShowGeminiReasoning] = useState<boolean | null>(null);
  const [savingGeminiReasoning, setSavingGeminiReasoning] = useState(false);
  const [geminiReasoningError, setGeminiReasoningError] = useState<string | null>(null);

  const [codexRequiresOpenaiAuth, setCodexRequiresOpenaiAuth] = useState<boolean | null>(null);
  const [savingCodexOpenaiAuth, setSavingCodexOpenaiAuth] = useState(false);
  const [codexOpenaiAuthError, setCodexOpenaiAuthError] = useState<string | null>(null);

  const [codexOpenaiPassthrough, setCodexOpenaiPassthrough] = useState<boolean | null>(null);
  const [savingCodexOpenaiPassthrough, setSavingCodexOpenaiPassthrough] = useState(false);
  const [codexOpenaiPassthroughError, setCodexOpenaiPassthroughError] = useState<string | null>(null);

  const [codexShowLegacyModels, setCodexShowLegacyModels] = useState<boolean | null>(null);
  const [savingCodexLegacyModels, setSavingCodexLegacyModels] = useState(false);
  const [codexLegacyModelsError, setCodexLegacyModelsError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getShowCodexGeminiReasoning()
      .then((v) => {
        if (!cancelled) setShowGeminiReasoning(v);
      })
      .catch(() => {
        if (!cancelled)
          setGeminiReasoningError("Could not load Gemini reasoning preference.");
      });
    api
      .getCodexRequiresOpenaiAuth()
      .then((v) => {
        if (!cancelled) setCodexRequiresOpenaiAuth(v);
      })
      .catch(() => {
        if (!cancelled)
          setCodexOpenaiAuthError("Could not load Codex ChatGPT login preference.");
      });
    api
      .getCodexOpenaiPassthrough()
      .then((v) => {
        if (!cancelled) setCodexOpenaiPassthrough(v);
      })
      .catch(() => {
        if (!cancelled)
          setCodexOpenaiPassthroughError("Could not load OpenAI passthrough preference.");
      });
    api
      .getCodexShowLegacyModels()
      .then((v) => {
        if (!cancelled) setCodexShowLegacyModels(v);
      })
      .catch(() => {
        if (!cancelled)
          setCodexLegacyModelsError("Could not load legacy Codex models preference.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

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

  const handleToggleCodexOpenaiAuth = useCallback(
    async (enabled: boolean) => {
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
    },
    [onCodexConfigChanged],
  );

  const handleToggleCodexOpenaiPassthrough = useCallback(
    async (enabled: boolean) => {
      setSavingCodexOpenaiPassthrough(true);
      setCodexOpenaiPassthroughError(null);
      try {
        await api.setCodexOpenaiPassthrough(enabled);
        setCodexOpenaiPassthrough(enabled);
        onCodexConfigChanged?.();
      } catch {
        setCodexOpenaiPassthroughError("Could not save OpenAI passthrough preference.");
      } finally {
        setSavingCodexOpenaiPassthrough(false);
      }
    },
    [onCodexConfigChanged],
  );

  const handleToggleCodexLegacyModels = useCallback(
    async (enabled: boolean) => {
      setSavingCodexLegacyModels(true);
      setCodexLegacyModelsError(null);
      try {
        await api.setCodexShowLegacyModels(enabled);
        setCodexShowLegacyModels(enabled);
        onCodexConfigChanged?.();
      } catch {
        setCodexLegacyModelsError("Could not save legacy Codex models preference.");
      } finally {
        setSavingCodexLegacyModels(false);
      }
    },
    [onCodexConfigChanged],
  );

  const rows = [
    {
      id: "codex-gemini-reasoning",
      label: "Show Gemini reasoning summaries in Codex",
      help: "Applies to new Codex responses without changing reasoning effort.",
      checked: showGeminiReasoning === true,
      disabled: showGeminiReasoning === null || savingGeminiReasoning,
      error: geminiReasoningError,
      onChange: (next: boolean) => void handleToggleGeminiReasoning(next),
    },
    {
      id: "codex-chatgpt-auth",
      label: "Allow ChatGPT login in Codex (Remote Control)",
      help: "Writes requires_openai_auth = true to ~/.codex/config.toml while routing inference via Agent Maestro.",
      checked: codexRequiresOpenaiAuth === true,
      disabled: codexRequiresOpenaiAuth === null || savingCodexOpenaiAuth,
      error: codexOpenaiAuthError,
      onChange: (next: boolean) => void handleToggleCodexOpenaiAuth(next),
    },
    {
      id: "codex-openai-passthrough",
      label: "Route openai/* models directly to OpenAI / ChatGPT",
      help: "Exposes official openai/* models alongside Copilot models under Codex (local only, not pushed to Codespaces).",
      checked: codexOpenaiPassthrough === true,
      disabled: codexOpenaiPassthrough === null || savingCodexOpenaiPassthrough,
      error: codexOpenaiPassthroughError,
      onChange: (next: boolean) => void handleToggleCodexOpenaiPassthrough(next),
    },
    {
      id: "codex-show-legacy-models",
      label: "Show legacy Codex models",
      help: "Include older models (GPT-3.5, GPT-4/4o/4.1, dated snapshots) in the Codex model list and proxy.",
      checked: codexShowLegacyModels === true,
      disabled: codexShowLegacyModels === null || savingCodexLegacyModels,
      error: codexLegacyModelsError,
      onChange: (next: boolean) => void handleToggleCodexLegacyModels(next),
    },
  ];

  return (
    <div className={compact ? "space-y-2.5" : "space-y-3.5"}>
      {rows.map((row, index) => (
        <div
          key={row.id}
          className={`flex items-start justify-between gap-3 ${
            index > 0 ? "border-t border-slate-800 pt-2.5" : ""
          }`}
        >
          <div className="min-w-0">
            <label
              htmlFor={`${compact ? "card-" : "settings-"}${row.id}`}
              className={`${compact ? "text-xs" : "text-sm"} text-slate-200 font-medium block cursor-pointer`}
            >
              {row.label}
            </label>
            <p
              id={`${compact ? "card-" : "settings-"}${row.id}-help`}
              className="text-[11px] text-slate-500 mt-0.5 leading-relaxed"
            >
              {row.help}
            </p>
            {row.error && (
              <p role="alert" className="text-[11px] text-rose-400 mt-1">
                {row.error}
              </p>
            )}
          </div>
          <div className="pt-0.5">
            <ToggleSwitch
              id={`${compact ? "card-" : "settings-"}${row.id}`}
              checked={row.checked}
              disabled={row.disabled}
              ariaDescribedBy={`${compact ? "card-" : "settings-"}${row.id}-help`}
              onChange={row.onChange}
            />
          </div>
        </div>
      ))}
    </div>
  );
}
