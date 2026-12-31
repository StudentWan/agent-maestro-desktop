import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const userEditedSelectionRef = useRef(false);
  const loadRequestIdRef = useRef(0);

  const [syncStatus, setSyncStatus] = useState<DshSyncStatus | null>(null);
  const [syncStatusLoaded, setSyncStatusLoaded] = useState(false);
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
    } finally {
      setSyncStatusLoaded(true);
    }
  }, []);

  const loadModels = useCallback(async () => {
    const reqId = ++loadRequestIdRef.current;
    if (!authenticated || !proxyRunning) {
      setCatalogModels([]);
      setFetchError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setFetchError(null);
    try {
      const models = (await api.dsh?.listModels()) as DshCatalogModel[] | undefined;
      if (loadRequestIdRef.current !== reqId) return;
      setCatalogModels(Array.isArray(models) ? models : []);
    } catch (err) {
      if (loadRequestIdRef.current !== reqId) return;
      setFetchError(
        err instanceof Error ? err.message : "Failed to inspect models",
      );
    } finally {
      if (loadRequestIdRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [authenticated, proxyRunning]);

  useEffect(() => {
    if (!authenticated) {
      userEditedSelectionRef.current = false;
      setSelectedIds(new Set());
      setSyncNotice(null);
    }
  }, [authenticated]);

  useEffect(() => {
    void loadModels();
  }, [loadModels]);

  useEffect(() => {
    void loadSyncStatus();
  }, [loadSyncStatus, authenticated, proxyPort]);

  useEffect(() => {
    if (!confirmSync) return;
    const t = setTimeout(() => setConfirmSync(false), 5000);
    return () => clearTimeout(t);
  }, [confirmSync]);

  // All eligible (filtered) models grouped by Responses vs Chat Completions
  const availablePlan = useMemo(
    () => buildDshSetupPlan(proxyPort, catalogModels, { includeLegacy }),
    [proxyPort, catalogModels, includeLegacy],
  );

  const existingDshModelIds = useMemo(() => {
    if (!syncStatus) return [];
    return syncStatus.configuredProviders.flatMap((p) => p.modelIds ?? []);
  }, [syncStatus]);

  // Auto-initialize checked models once catalog + syncStatus are ready:
  // - If DSH already has Agent Maestro configured, preserve those exact models
  //   so clicking Sync never dumps unwanted models into a curated setup.
  // - For first-time users, select all clean modern non-internal models.
  useEffect(() => {
    if (userEditedSelectionRef.current) return;
    if (!syncStatusLoaded || catalogModels.length === 0) return;

    const allCatalogIds = new Set(catalogModels.map((m) => m.id));
    const matchedExisting = existingDshModelIds.filter((id) =>
      allCatalogIds.has(id),
    );
    if (matchedExisting.length > 0) {
      setSelectedIds(new Set(matchedExisting));
    } else {
      const modernDefault = availablePlan.providers.flatMap((p) =>
        p.models.map((m) => m.id),
      );
      setSelectedIds(new Set(modernDefault));
    }
  }, [syncStatusLoaded, catalogModels, existingDshModelIds, availablePlan]);

  // Effective plan reflecting ONLY the user's checked models (drives YAML & Sync)
  const selectedModelIdList = useMemo(() => [...selectedIds], [selectedIds]);
  const effectivePlan = useMemo(
    () =>
      buildDshSetupPlan(proxyPort, catalogModels, {
        includeLegacy,
        selectedModelIds: selectedModelIdList,
      }),
    [proxyPort, catalogModels, includeLegacy, selectedModelIdList],
  );

  const availableResponses = availablePlan.providers.find(
    (p) => p.api === "openai-responses",
  );
  const availableChat = availablePlan.providers.find(
    (p) => p.api === "openai-completions",
  );
  const selectedResponsesCount = useMemo(
    () =>
      effectivePlan.providers.find((p) => p.api === "openai-responses")?.models
        .length ?? 0,
    [effectivePlan],
  );
  const selectedChatCount = useMemo(
    () =>
      effectivePlan.providers.find((p) => p.api === "openai-completions")
        ?.models.length ?? 0,
    [effectivePlan],
  );
  const responsesAvailableCount = Math.max(
    availableResponses?.models.length ?? 0,
    selectedResponsesCount,
  );
  const chatAvailableCount = Math.max(
    availableChat?.models.length ?? 0,
    selectedChatCount,
  );
  const visibleSelectedCount = useMemo(
    () =>
      availablePlan.providers.reduce(
        (sum, p) => sum + p.models.filter((m) => selectedIds.has(m.id)).length,
        0,
      ),
    [availablePlan, selectedIds],
  );
  const hiddenSelectedCount = Math.max(
    0,
    effectivePlan.totalModels - visibleSelectedCount,
  );

  const toggleModel = useCallback((modelId: string) => {
    userEditedSelectionRef.current = true;
    setSyncNotice(null);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(modelId)) next.delete(modelId);
      else next.add(modelId);
      return next;
    });
  }, []);

  const setGroupSelection = useCallback(
    (ids: readonly string[], checked: boolean) => {
      userEditedSelectionRef.current = true;
      setSyncNotice(null);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) {
          if (checked) next.add(id);
          else next.delete(id);
        }
        return next;
      });
    },
    [],
  );

  const handleSyncToDsh = useCallback(async () => {
    setConfirmSync(false);
    setSyncing(true);
    setSyncNotice(null);
    try {
      const res = (await api.dsh.syncConfig({
        includeLegacy,
        selectedModelIds: selectedModelIdList,
      })) as DshSyncResult;
      if (res.ok) {
        const credHint = res.credentialCreated ? " · placeholder key added" : "";
        setSyncNotice({
          tone: "ok",
          text: `Synced ${res.totalModels} selected model(s) across ${res.providersUpdated.length} provider(s) to ${res.profile} profile${credHint}. Backup saved.`,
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
  }, [includeLegacy, selectedModelIdList, loadSyncStatus]);

  const isAlreadyConfiguredInDsh = Boolean(
    syncStatus && syncStatus.configuredProviders.length > 0,
  );
  const selectedTotal = effectivePlan.totalModels;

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

        {/* Dual protocol route tiles (selected / available) */}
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
                    ? `${selectedResponsesCount}/${responsesAvailableCount}`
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
                    ? `${selectedChatCount}/${chatAvailableCount}`
                    : "—"}
              </span>
            </div>
            <div className="text-[10px] font-mono text-slate-500 truncate mt-0.5">
              Gemini · /chat/completions
            </div>
          </div>
        </div>

        <p className="text-[11px] text-slate-500 leading-relaxed">
          Pick exact models below before syncing — legacy &amp; internal models
          are excluded by default.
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

      {/* Footer actions + Interactive Setup Drawer */}
      <div className="space-y-2.5 pt-2 border-t border-slate-800/80">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setShowSetup((v) => !v)}
            className="text-xs text-slate-400 hover:text-slate-200 transition-colors"
          >
            {showSetup ? "▾ Hide setup & models" : "▸ Choose models & setup"}
          </button>

          <div className="flex items-center gap-2 ml-auto">
            {ready && syncStatus?.dshDetected && (
              confirmSync ? (
                <button
                  type="button"
                  disabled={syncing || selectedTotal === 0}
                  onClick={() => void handleSyncToDsh()}
                  className="px-2 py-0.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-medium transition-colors disabled:opacity-50"
                >
                  {syncing ? "Syncing..." : `Confirm sync (${selectedTotal})`}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={syncing || loading || selectedTotal === 0}
                  onClick={() => {
                    setSyncNotice(null);
                    setConfirmSync(true);
                  }}
                  title={`Write ${selectedTotal} checked model(s) into ${syncStatus.configPath} (backup created first)`}
                  className="px-2 py-0.5 rounded-md bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 border border-indigo-500/30 text-[11px] font-medium transition-colors disabled:opacity-40"
                >
                  {syncing
                    ? "Syncing..."
                    : selectedTotal > 0
                      ? `Sync ${selectedTotal} to DSH`
                      : "Select models"}
                </button>
              )
            )}
            {ready && (
              <button
                type="button"
                onClick={() => void loadModels()}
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
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Copilot separates <span className="text-slate-200">Responses</span>{" "}
              (GPT / Grok / MAI) and{" "}
              <span className="text-slate-200">Chat Completions</span> (Gemini).
              Click models below to toggle which ones appear in YAML and{" "}
              <span className="text-indigo-300">Sync to DSH</span>.
            </p>

            {/* Mode tabs + legacy/internal toggle */}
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
                  Pick Models &amp; Guide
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
                  YAML ({selectedTotal})
                </button>
              </div>

              {(availablePlan.omittedLegacyCount > 0 || includeLegacy) && (
                <label className="text-[11px] text-slate-400 flex items-center gap-1.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeLegacy}
                    onChange={(e) => setIncludeLegacy(e.target.checked)}
                    className="accent-indigo-500"
                  />
                  Show legacy &amp; internal
                  {!includeLegacy && availablePlan.omittedLegacyCount > 0 && (
                    <span className="text-slate-500 font-mono">
                      (+{availablePlan.omittedLegacyCount}
                      {hiddenSelectedCount > 0
                        ? `, ${hiddenSelectedCount} selected`
                        : ""}
                      )
                    </span>
                  )}
                </label>
              )}
            </div>

            {availablePlan.providers.length === 0 ? (
              <p className="text-[11px] text-slate-500 py-2">
                {loading
                  ? "Loading models from your Copilot account…"
                  : "Sign in and start the proxy to inspect models available on your Copilot account."}
              </p>
            ) : setupView === "ui" ? (
              <div className="space-y-2">
                {availablePlan.providers.map((provider, idx) => {
                  const groupIds = provider.models.map((m) => m.id);
                  const checkedInGroup = provider.models.filter((m) =>
                    selectedIds.has(m.id),
                  );
                  const checkedIdsText = checkedInGroup.map((m) => m.id).join("\n");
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
                              {availablePlan.placeholderApiKey}
                            </code>{" "}
                            <span className="text-slate-500">(any value)</span>
                          </span>
                          <CopyButton
                            text={availablePlan.placeholderApiKey}
                            label="Copy"
                          />
                        </div>
                      </div>

                      <div className="space-y-1.5 pt-1.5 border-t border-slate-800/80">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-slate-400">
                            Selected{" "}
                            <span className="font-mono text-indigo-300">
                              {checkedInGroup.length}/{provider.models.length}
                            </span>
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setGroupSelection(groupIds, true)}
                              className="text-[10px] text-slate-400 hover:text-slate-200 transition-colors"
                            >
                              All
                            </button>
                            <span className="text-slate-700">·</span>
                            <button
                              type="button"
                              onClick={() => setGroupSelection(groupIds, false)}
                              className="text-[10px] text-slate-400 hover:text-slate-200 transition-colors"
                            >
                              None
                            </button>
                            {checkedInGroup.length > 0 && (
                              <CopyButton text={checkedIdsText} label="Copy IDs" />
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pt-0.5">
                          {provider.models.map((m) => {
                            const checked = selectedIds.has(m.id);
                            return (
                              <button
                                key={m.id}
                                type="button"
                                aria-pressed={checked}
                                onClick={() => toggleModel(m.id)}
                                title={`${m.name} · ctx ${(m.contextWindow / 1000).toFixed(0)}k · out ${(m.maxTokens / 1000).toFixed(0)}k`}
                                className={`px-2 py-0.5 rounded-md font-mono text-[10px] border transition-colors flex items-center gap-1 ${
                                  checked
                                    ? "bg-indigo-500/20 border-indigo-400/50 text-indigo-100"
                                    : "bg-slate-950 border-slate-800 text-slate-500 hover:text-slate-300 hover:border-slate-700"
                                }`}
                              >
                                <span className="text-[9px]">
                                  {checked ? "✓" : "+"}
                                </span>
                                <span>{m.id}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : selectedTotal === 0 ? (
              <p className="text-[11px] text-amber-300/90 py-2">
                Select at least one model in &ldquo;Pick Models &amp; Guide&rdquo;
                to generate a YAML snippet.
              </p>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-400 font-mono truncate">
                    {syncStatus?.configPath ||
                      "~/.dsh/profiles/desktop/cordis.patch.yml"}
                  </span>
                  <CopyButton
                    text={effectivePlan.yamlSnippet}
                    label="Copy YAML"
                  />
                </div>
                <p className="text-[10px] text-slate-500">
                  Includes only your {selectedTotal} checked model(s). Set any
                  placeholder key for{" "}
                  <code className="font-mono text-slate-400">
                    {effectivePlan.apiKeyEnv}
                  </code>{" "}
                  — or click{" "}
                  <strong className="text-indigo-300">
                    Sync {selectedTotal} to DSH
                  </strong>
                  .
                </p>
                <pre className="max-h-56 overflow-auto bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-[11px] font-mono text-indigo-200/90 leading-relaxed">
                  {effectivePlan.yamlSnippet}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
