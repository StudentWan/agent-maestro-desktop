import React, { useCallback, useEffect, useMemo, useState } from "react";
import { buildDshYamlSnippet } from "../utils/ui-helpers";
import CopyButton from "./CopyButton";

interface Props {
  authenticated: boolean;
  proxyRunning: boolean;
  proxyPort: number;
}

interface DshModelSummary {
  total: number;
  responses: number;
  chat: number;
}

interface DshModelItem {
  id: string;
  supported_endpoints?: string[];
}

export default function DshGatewayPanel({
  authenticated,
  proxyRunning,
  proxyPort,
}: Props) {
  const [summary, setSummary] = useState<DshModelSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [showSnippet, setShowSnippet] = useState(false);

  const baseUrl = `http://127.0.0.1:${proxyPort}/dsh/v1`;
  const yamlSnippet = useMemo(() => buildDshYamlSnippet(proxyPort), [proxyPort]);

  const loadModels = useCallback(
    async (refresh = false) => {
      if (!authenticated || !proxyRunning) {
        setSummary(null);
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
        const json = (await res.json()) as { data?: DshModelItem[] };
        const items = Array.isArray(json.data) ? json.data : [];
        let responses = 0;
        let chat = 0;
        for (const item of items) {
          const eps = item.supported_endpoints;
          if (!Array.isArray(eps) || eps.length === 0) {
            responses++;
            chat++;
          } else {
            if (eps.includes("/responses")) responses++;
            if (eps.includes("/chat/completions")) chat++;
          }
        }
        setSummary({ total: items.length, responses, chat });
      } catch (err) {
        setFetchError(err instanceof Error ? err.message : "Failed to inspect models");
      } finally {
        setLoading(false);
      }
    },
    [authenticated, proxyRunning, baseUrl],
  );

  useEffect(() => {
    void loadModels(false);
  }, [loadModels]);

  const ready = authenticated && proxyRunning;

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
          <div className="flex items-center gap-2 shrink-0">
            {ready ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 px-2 py-0.5 rounded-full">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                Ready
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

        {/* Dual protocol route pills */}
        <div className="grid grid-cols-2 gap-2">
          <div className="px-2.5 py-2 rounded-lg bg-slate-950/50 border border-slate-800/80">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-medium text-slate-200">
                Responses
              </span>
              <span className="text-[11px] font-mono text-indigo-300">
                {loading
                  ? "…"
                  : summary
                    ? `${summary.responses}`
                    : ready
                      ? "-"
                      : "—"}
              </span>
            </div>
            <div className="text-[10px] font-mono text-slate-500 truncate mt-0.5">
              GPT · /responses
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
                  : summary
                    ? `${summary.chat}`
                    : ready
                      ? "-"
                      : "—"}
              </span>
            </div>
            <div className="text-[10px] font-mono text-slate-500 truncate mt-0.5">
              Gemini / MAI · /chat/completions
            </div>
          </div>
        </div>

        <p className="text-[11px] text-slate-500 leading-relaxed">
          Multi-model gateway — select models and reasoning effort directly inside
          DSH.
          {fetchError && (
            <span className="text-amber-400 ml-1">({fetchError})</span>
          )}
        </p>
      </div>

      {/* Footer disclosure controls */}
      <div className="space-y-2 pt-2 border-t border-slate-800/80">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setShowSnippet((v) => !v)}
            className="text-xs text-slate-400 hover:text-slate-200 transition-colors"
          >
            {showSnippet
              ? "▾ Hide cordis.patch.yml snippet"
              : "▸ Show cordis.patch.yml snippet"}
          </button>
          {ready && (
            <button
              type="button"
              onClick={() => void loadModels(true)}
              disabled={loading}
              className="text-[11px] text-slate-400 hover:text-slate-200 disabled:opacity-40 transition-colors"
            >
              {loading ? "Syncing..." : "Refresh models"}
            </button>
          )}
        </div>

        {showSnippet && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-slate-400 font-mono truncate">
                ~/.dsh/profiles/desktop/cordis.patch.yml
              </span>
              <CopyButton text={yamlSnippet} label="Copy YAML" />
            </div>
            <pre className="max-h-56 overflow-auto bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-[11px] font-mono text-indigo-200/90 leading-relaxed">
              {yamlSnippet}
            </pre>
          </div>
        )}
      </div>
    </section>
  );
}
