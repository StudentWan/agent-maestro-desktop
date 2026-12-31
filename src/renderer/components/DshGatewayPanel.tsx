import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  buildDshSetupPlan,
  type DshCatalogModel,
} from "../../agents/dsh/setup-plan";
import type { DshSyncResult, DshSyncStatus } from "../../agents/dsh/local-config";
import CopyButton from "./CopyButton";

const api = window.copilotBridge;

interface Props {
  authenticated: boolean;
  proxyRunning: boolean;
  proxyPort: number;
}

type SetupView = "ui" | "yaml";

export default function DshGatewayPanel({
  authenticated,
  proxyRunning,
  proxyPort,
}: Props) {
  const [catalogModels, setCatalogModels] = useState<DshCatalogModel[]>([]);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [showSetup, setShowSetup] = useState(false);
  const [setupView, setSetupView] = useState<SetupView>("ui");
  const [includeLegacy, setIncludeLegacy] = useState(false);

  const [syncStatus, setSyncStatus] = useState<DshSyncStatus | null>(null);
  const [confirmSync, setConfirmSync] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState<{
    tone: "ok" | "error";
    text: string;
  } | null>(null);

  const baseUrl = `http://127.0.0.1:${proxyPort}/dsh/v1`;
  const ready = authenticated && proxyRunning;

  const loadSyncStatus = useCallback(async () => {
    try {
      const status = (await api.dsh?.getSyncStatus()) as DshSyncStatus | undefined;
      if (status) setSyncStatus(status);
    } catch {
      // Passive detection failure should never block the panel.
    }
  }, []);

  const loadModels = useCallback(
    async (refresh = false) => {
      if (!authenticated || !proxyRunning) {
        setCatalogModels([]);
        setFetchError(null);
        return;
      }
      setLoading(true);
      setFetchError(null);
      try {
        const url = `${baseUrl}/models${refresh ? "?refresh=1" : ""}`;
        const res = await fetch(url, {
          headers: { "X-Agent-Maestro-Internal": "1" },
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const json = (await res.json()) as { data?: DshCatalogModel[] };
        setCatalogModels(Array.isArray(json.data) ? json.data : []);
      } catch (err) {
        setFetchError(
          err instanceof Error ? err.message : "Failed to inspect models",
        );
      } finally {
        setLoading(false);
      }
    },
    [authenticated, proxyRunning, baseUrl],
  );

  useEffect(() => {
    void loadModels(false);
  }, [loadModels]);

  useEffect(() => {
    void loadSyncStatus();
  }, [loadSyncStatus, authenticated, proxyPort]);

  useEffect(() => {
    if (!confirmSync) return;
    const t = setTimeout(() => setConfirmSync(false), 5000);
    return () => clearTimeout(t);
  }, [confirmSync]);

  const setupPlan = useMemo(
    () => buildDshSetupPlan(proxyPort, catalogModels, { includeLegacy }),
    [proxyPort, catalogModels, includeLegacy],
  );

  const responsesProvider = setupPlan.providers.find(
    (p) => p.api === "openai-responses",
  );
  const chatProvider = setupPlan.providers.find(
    (p) => p.api === "openai-completions",
  );

  const handleSyncToDsh = useCallback(async () => {
    setConfirmSync(false);
    setSyncing(true);
    setSyncNotice(null);
    try {
      const res = (await api.dsh.syncConfig({ includeLegacy })) as DshSyncResult;
      if (res.ok) {
        const credHint = res.credentialCreated ? " · placeholder key added" : "";
        setSyncNotice({
          tone: "ok",
          text: `Synced ${res.totalModels} models (${res.providersUpdated.length} providers) to ${res.profile} profile${credHint}. Backup saved.`,
        });
        void loadSyncStatus();
      } else {
        setSyncNotice({
          tone: "error",
          text: res.error || "Sync failed",
        });
      }
    } catch (err) {
      setSyncNotice({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSyncing(false);
    }
  }, [includeLegacy, loadSyncStatus]);

  const isAlreadyConfiguredInDsh = Boolean(
    syncStatus && syncStatus.configuredProviders.length > 0,
  );

  return (
    <section className="bg-slate-900 rounded-xl p-4 border border-slate-800 flex flex-col justify-between gap-3">
      <div className="space-y-3">
        {/* Card Header */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wide bg-indigo-500/15 text-indigo-300 border border-indigo-500/30 shrink-0">
              Gateway
            </span>
            <h2 className="text-sm font-semibold text-slate-100 truncate">
              DeepSeek Harness
            </h2>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {ready ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 px-2 py-0.5 rounded-full">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                {isAlreadyConfiguredInDsh ? "Synced" : "Ready"}
              </span>
            ) : (
              <span className="text-[11px] text-slate-400 bg-slate-800 px-2 py-0.5 rounded-full">
                {!authenticated ? "Sign in required" : "Proxy stopped"}
              </span>
            )}
          </div>
        </div>

        {/* Base URL */}
        <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-950/80 border border-slate-800">
          <div className="min-w-0">
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              Base URL
            </div>
            <code className="text-xs font-mono text-indigo-300 truncate block">
              {baseUrl}
            </code>
          </div>
          <CopyButton text={baseUrl} label="Copy URL" />
        </div>

        {/* Dual protocol route pills (live modern model counts from this account) */}
        <div className="grid grid-cols-2 gap-2">
          <div className="px-2.5 py-2 rounded-lg bg-slate-950/50 border border-slate-800/80">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-medium text-slate-200">
                Responses
              </span>
              <span className="text-[11px] font-mono text-indigo-300">
                {loading
                  ? "…"
                  : ready
                    ? `${responsesProvider?.models.length ?? 0}`
                    : "—"}
              </span>
            </div>
            <div className="text-[10px] font-mono text-slate-500 truncate mt-0.5">
              GPT / Grok / MAI · /responses
            </div>
          </div>
          <div className="px-2.5 py-2 rounded-lg bg-slate-950/50 border border-slate-800/80">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-medium text-slate-200">
                Chat Completions
              </span>
              <span className="text-[11px] font-mono text-indigo-300">
                {loading
                  ? "…"
                  : ready
                    ? `${chatProvider?.models.length ?? 0}`
                    : "—"}
              </span>
            </div>
            <div className="text-[10px] font-mono text-slate-500 truncate mt-0.5">
              Gemini · /chat/completions
            </div>
          </div>
        </div>

        <p className="text-[11px] text-slate-500 leading-relaxed">
          Multi-model gateway — select models and reasoning effort inside DSH.
          {fetchError && (
            <span className="text-amber-400 ml-1">({fetchError})</span>
          )}
        </p>

        {syncNotice && (
          <div
            role="status"
            className={`text-[11px] px-2.5 py-1.5 rounded-lg border ${
              syncNotice.tone === "ok"
                ? "bg-emerald-950/35 border-emerald-500/30 text-emerald-300"
                : "bg-rose-950/35 border-rose-500/30 text-rose-300"
            }`}
          >
            {syncNotice.text}
          </div>
        )}
      </div>

      {/* Footer actions + Plan A & Plan B Setup Drawer */}
      <div className="space-y-2.5 pt-2 border-t border-slate-800/80">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setShowSetup((v) => !v)}
            className="text-xs text-slate-400 hover:text-slate-200 transition-colors"
          >
            {showSetup ? "▾ Hide setup guide" : "▸ Setup guide & YAML"}
          </button>

          <div className="flex items-center gap-2 ml-auto">
            {ready && syncStatus?.dshDetected && (
              confirmSync ? (
                <button
                  type="button"
                  disabled={syncing}
                  onClick={() => void handleSyncToDsh()}
                  className="px-2 py-0.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-medium transition-colors disabled:opacity-50"
                >
                  {syncing ? "Syncing..." : "Confirm sync"}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={syncing || loading || setupPlan.totalModels === 0}
                  onClick={() => {
                    setSyncNotice(null);
                    setConfirmSync(true);
                  }}
                  title={`Write Agent Maestro providers into ${syncStatus.configPath} (backup created first)`}
                  className="px-2 py-0.5 rounded-md bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 border border-indigo-500/30 text-[11px] font-medium transition-colors disabled:opacity-40"
                >
                  {syncing ? "Syncing..." : "Sync to DSH"}
                </button>
              )
            )}
            {ready && (
              <button
                type="button"
                onClick={() => void loadModels(true)}
                disabled={loading}
                className="text-[11px] text-slate-400 hover:text-slate-200 disabled:opacity-40 transition-colors"
              >
                {loading ? "Syncing..." : "Refresh"}
              </button>
            )}
          </div>
        </div>

        {showSetup && (
          <div className="space-y-2.5 p-3 rounded-lg bg-slate-950/75 border border-slate-800">
            {/* Why 2 providers explanation */}
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Copilot separates <span className="text-slate-200">Responses</span>{" "}
              (GPT / Grok / MAI) and{" "}
              <span className="text-slate-200">Chat Completions</span> (Gemini),
              while DSH binds one API protocol per custom provider — add both
              sharing the same Base URL.
            </p>

            {/* Mode tabs + legacy toggle */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center bg-slate-900 p-0.5 rounded-md border border-slate-800">
                <button
                  type="button"
                  onClick={() => setSetupView("ui")}
                  className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                    setupView === "ui"
                      ? "bg-slate-800 text-slate-100"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  DSH UI Guide
                </button>
                <button
                  type="button"
                  onClick={() => setSetupView("yaml")}
                  className={`px-2 py-0.5 rounded text-[11px] font-medium transition-colors ${
                    setupView === "yaml"
                      ? "bg-slate-800 text-slate-100"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  YAML Snippet
                </button>
              </div>

              {(setupPlan.omittedLegacyCount > 0 || includeLegacy) && (
                <label className="text-[11px] text-slate-400 flex items-center gap-1.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeLegacy}
                    onChange={(e) => setIncludeLegacy(e.target.checked)}
                    className="accent-indigo-500"
                  />
                  Include legacy
                  {!includeLegacy && setupPlan.omittedLegacyCount > 0 && (
                    <span className="text-slate-500 font-mono">
                      (+{setupPlan.omittedLegacyCount})
                    </span>
                  )}
                </label>
              )}
            </div>

            {setupPlan.providers.length === 0 ? (
              <p className="text-[11px] text-slate-500 py-2">
                {loading
                  ? "Loading models from your Copilot account…"
                  : "Sign in and start the proxy to generate setup instructions for your account's models."}
              </p>
            ) : setupView === "ui" ? (
              <div className="space-y-2">
                {setupPlan.providers.map((provider, idx) => {
                  const modelIdsText = provider.models.map((m) => m.id).join("\n");
                  const apiLabel =
                    provider.api === "openai-responses"
                      ? "OpenAI Responses"
                      : "OpenAI Completions";
                  return (
                    <div
                      key={provider.key}
                      className="p-2.5 rounded-lg bg-slate-900/90 border border-slate-800 space-y-2 text-[11px]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-200">
                          {idx + 1}. {provider.displayName}
                        </span>
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                          {apiLabel}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 gap-1.5 text-slate-400">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate">
                            <span className="text-slate-500">Base URL:</span>{" "}
                            <code className="font-mono text-slate-200">
                              {provider.baseURL}
                            </code>
                          </span>
                          <CopyButton text={provider.baseURL} label="Copy" />
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate">
                            <span className="text-slate-500">API Key:</span>{" "}
                            <code className="font-mono text-slate-200">
                              {setupPlan.placeholderApiKey}
                            </code>{" "}
                            <span className="text-slate-500">(any value)</span>
                          </span>
                          <CopyButton
                            text={setupPlan.placeholderApiKey}
                            label="Copy"
                          />
                        </div>
                      </div>

                      <div className="space-y-1 pt-1 border-t border-slate-800/80">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-500">
                            Available models ({provider.models.length}):
                          </span>
                          <CopyButton text={modelIdsText} label="Copy IDs" />
                        </div>
                        <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto">
                          {provider.models.map((m) => (
                            <span
                              key={m.id}
                              className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 font-mono text-[10px] text-slate-300"
                            >
                              {m.id}
                            </span>
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-400 font-mono truncate">
                    {syncStatus?.configPath ||
                      "~/.dsh/profiles/desktop/cordis.patch.yml"}
                  </span>
                  <CopyButton text={setupPlan.yamlSnippet} label="Copy YAML" />
                </div>
                <p className="text-[10px] text-slate-500">
                  Generated dynamically for your Copilot account (
                  {setupPlan.totalModels} models). In DSH Settings, set any
                  non-empty placeholder key for{" "}
                  <code className="font-mono text-slate-400">
                    {setupPlan.apiKeyEnv}
                  </code>{" "}
                  — or click <strong className="text-indigo-300">Sync to DSH</strong>.
                </p>
                <pre className="max-h-56 overflow-auto bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-[11px] font-mono text-indigo-200/90 leading-relaxed">
                  {setupPlan.yamlSnippet}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
