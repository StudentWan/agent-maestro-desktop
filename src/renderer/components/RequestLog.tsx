import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { RequestLogEntry } from "../../shared/types";
import {
  classifyRequestClient,
  filterRequestLogs,
  formatCacheRate,
  formatDuration,
  formatErrorBody,
  formatTokenCount,
  getCacheRatePercent,
  isHealthProbe,
  type LogFilter,
  type RequestClientKind,
} from "../utils/ui-helpers";
import CopyButton from "./CopyButton";

const PAGE_SIZE = 20;

interface Props {
  logs: RequestLogEntry[];
  onClear?: () => void;
}

const CLIENT_BADGE_STYLES: Record<
  RequestClientKind,
  { label: string; className: string }
> = {
  dsh: {
    label: "DSH",
    className: "bg-indigo-500/15 text-indigo-300 border-indigo-500/30",
  },
  codex: {
    label: "Codex",
    className: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  },
  claude: {
    label: "Claude",
    className: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  },
  system: {
    label: "System",
    className: "bg-slate-700/60 text-slate-300 border-slate-600/60",
  },
};

export default function RequestLog({ logs, onClear }: Props) {
  const [filter, setFilter] = useState<LogFilter>("all");
  const [hideHealth, setHideHealth] = useState(true);
  const [currentPage, setCurrentPage] = useState(1);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());

  const counts = useMemo(() => {
    let all = 0;
    let dsh = 0;
    let codex = 0;
    let claude = 0;
    let errors = 0;
    let health = 0;

    for (const log of logs) {
      if (isHealthProbe(log.path)) {
        health++;
        if (hideHealth) continue;
      }
      all++;
      const kind = classifyRequestClient(log.path);
      if (kind === "dsh") dsh++;
      else if (kind === "codex") codex++;
      else if (kind === "claude") claude++;
      if (log.status >= 400 || log.error || log.upstreamError) {
        errors++;
      }
    }
    return { all, dsh, codex, claude, errors, health };
  }, [logs, hideHealth]);

  const filteredLogs = useMemo(
    () => filterRequestLogs(logs, filter, hideHealth),
    [logs, filter, hideHealth],
  );

  const totalPages = Math.max(1, Math.ceil(filteredLogs.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);

  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [currentPage, totalPages]);

  const pagedLogs = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredLogs.slice(start, start + PAGE_SIZE);
  }, [filteredLogs, safePage]);

  const toggleExpanded = useCallback((id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleFilterChange = useCallback((next: LogFilter) => {
    setFilter(next);
    setCurrentPage(1);
  }, []);

  const filterPills: Array<{ id: LogFilter; label: string; count: number; tone?: "rose" }> = [
    { id: "all", label: "All", count: counts.all },
    { id: "codex", label: "Codex", count: counts.codex },
    { id: "claude", label: "Claude", count: counts.claude },
    { id: "dsh", label: "DSH", count: counts.dsh },
    { id: "errors", label: "Errors", count: counts.errors, tone: "rose" },
  ];

  return (
    <section className="bg-slate-900 rounded-xl p-4 border border-slate-800 space-y-3">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 flex-wrap">
          <h2 className="text-sm font-semibold text-slate-100">
            Request Log
          </h2>
          <div className="flex items-center bg-slate-950/70 p-0.5 rounded-lg border border-slate-800">
            {filterPills.map((pill) => {
              const active = filter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => handleFilterChange(pill.id)}
                  className={`px-2 py-0.5 rounded-md text-[11px] font-medium transition-colors flex items-center gap-1 ${
                    active
                      ? "bg-slate-800 text-slate-100"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  <span>{pill.label}</span>
                  {pill.count > 0 && (
                    <span
                      className={`font-mono text-[10px] ${
                        pill.tone === "rose"
                          ? "text-rose-400"
                          : active
                            ? "text-slate-300"
                            : "text-slate-500"
                      }`}
                    >
                      {pill.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-3">
          <label className="text-[11px] text-slate-400 flex items-center gap-1.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={hideHealth}
              onChange={(e) => {
                setHideHealth(e.target.checked);
                setCurrentPage(1);
              }}
              className="accent-blue-500 rounded"
            />
            Hide /health
            {hideHealth && counts.health > 0 && (
              <span className="text-slate-500 font-mono">({counts.health})</span>
            )}
          </label>
          {onClear && logs.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setExpandedIds(new Set());
                setCurrentPage(1);
                onClear();
              }}
              className="px-2 py-1 text-[11px] text-slate-400 hover:text-slate-200 bg-slate-800/80 hover:bg-slate-700/80 rounded border border-slate-700/70 transition-colors"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {/* Empty state */}
      {filteredLogs.length === 0 ? (
        <div className="py-8 text-center text-xs text-slate-500 border border-dashed border-slate-800 rounded-lg">
          {logs.length === 0
            ? "No requests recorded yet — traffic from DSH, Codex, or Claude will appear here live."
            : "No requests match the current filter."}
        </div>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-slate-400 border-b border-slate-800 text-[11px]">
                  <th className="text-left py-2 pr-2 w-5"></th>
                  <th className="text-left py-2 pr-3">Time</th>
                  <th className="text-left py-2 pr-3">Client</th>
                  <th className="text-left py-2 pr-3">Model / Route</th>
                  <th
                    className="text-left py-2 pr-3"
                    title="Input tokens / Output tokens · Prompt cache hit rate (% of input tokens served from cache)"
                  >
                    Tokens{" "}
                    <span className="font-normal text-slate-500">
                      (In / Out · Cache)
                    </span>
                  </th>
                  <th className="text-left py-2 pr-3">Thinking</th>
                  <th className="text-left py-2 pr-3">Status</th>
                  <th className="text-right py-2">Duration</th>
                </tr>
              </thead>
              <tbody>
                {pagedLogs.map((log) => {
                  const clientKind = classifyRequestClient(log.path);
                  const badge = CLIENT_BADGE_STYLES[clientKind];
                  const isError =
                    log.status >= 400 ||
                    Boolean(log.error) ||
                    Boolean(log.upstreamError);
                  const expanded = expandedIds.has(log.id);
                  const statusTone =
                    log.status < 400 && !log.error
                      ? "text-emerald-400"
                      : log.status === 429
                        ? "text-amber-300"
                        : "text-rose-400";
                  const cachePct = getCacheRatePercent(log.inputTokens, log.cachedTokens);
                  const cacheRate = cachePct !== null ? `${cachePct}%` : null;
                  const cacheBadgeTone =
                    cachePct === null
                      ? ""
                      : cachePct >= 70
                        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                        : cachePct >= 30
                          ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
                          : "bg-slate-800/90 text-slate-400 border-slate-700";
                  const hasIn =
                    typeof log.inputTokens === "number" && Number.isFinite(log.inputTokens);
                  const hasOut =
                    typeof log.outputTokens === "number" && Number.isFinite(log.outputTokens);
                  const isInFlight = log.stream && hasIn && !hasOut && !isError;

                  return (
                    <React.Fragment key={log.id}>
                      <tr
                        className={`border-b border-slate-800/70 cursor-pointer transition-colors ${
                          isError
                            ? "hover:bg-rose-950/25 bg-rose-950/10"
                            : "hover:bg-slate-800/40"
                        }`}
                        onClick={() => toggleExpanded(log.id)}
                      >
                        <td className="py-2 pr-2 text-[10px] text-slate-500 select-none">
                          {expanded ? "▾" : "▸"}
                        </td>
                        <td className="py-2 pr-3 font-mono text-slate-400 whitespace-nowrap">
                          {new Date(log.timestamp).toLocaleTimeString()}
                        </td>
                        <td className="py-2 pr-3 whitespace-nowrap">
                          <span
                            title={`${log.method} ${log.path}`}
                            className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-medium border ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                        </td>
                        <td className="py-2 pr-3 font-mono text-slate-200 max-w-[220px] truncate">
                          <span title={`${log.method} ${log.path}`}>
                            {log.model}
                          </span>
                        </td>
                        <td className="py-2 pr-3 font-mono text-slate-300 whitespace-nowrap">
                          {!hasIn && !hasOut ? (
                            <span className="text-slate-600">-</span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5">
                              <span
                                title={
                                  `Input: ${hasIn ? log.inputTokens!.toLocaleString() : "-"} tokens\n` +
                                  `Output: ${hasOut ? log.outputTokens!.toLocaleString() : isInFlight ? "streaming..." : "-"} tokens`
                                }
                              >
                                <span className="text-slate-500">in</span>{" "}
                                <span className="text-slate-200">
                                  {hasIn ? formatTokenCount(log.inputTokens) : "-"}
                                </span>
                                <span className="text-slate-600 mx-1">/</span>
                                <span className="text-slate-500">out</span>{" "}
                                {hasOut ? (
                                  <span className="text-slate-200">
                                    {formatTokenCount(log.outputTokens)}
                                  </span>
                                ) : isInFlight ? (
                                  <span className="text-sky-400/90">…</span>
                                ) : (
                                  <span className="text-slate-500">-</span>
                                )}
                              </span>
                              {cacheRate && (
                                <span
                                  title={`Prompt cache hit: ${log.cachedTokens?.toLocaleString()} / ${log.inputTokens?.toLocaleString()} input tokens (${cacheRate})`}
                                  className={`px-1.5 py-0.2 rounded text-[10px] border ${cacheBadgeTone}`}
                                >
                                  cache {cacheRate}
                                </span>
                              )}
                            </span>
                          )}
                        </td>
                        <td className="py-2 pr-3 whitespace-nowrap">
                          {log.thinkingLevel ? (
                            <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono text-[10px]">
                              {log.thinkingLevel}
                            </span>
                          ) : (
                            <span className="text-slate-600">-</span>
                          )}
                        </td>
                        <td className="py-2 pr-3 whitespace-nowrap">
                          <span className={`font-mono font-medium ${statusTone}`}>
                            {log.status}
                          </span>
                          {log.stream && (
                            <span className="ml-1.5 text-[10px] font-mono text-slate-500">
                              SSE
                            </span>
                          )}
                        </td>
                        <td className="py-2 font-mono text-slate-300 text-right whitespace-nowrap">
                          {formatDuration(log.durationMs)}
                        </td>
                      </tr>
                      {expanded && (
                        <tr className="border-b border-slate-800 bg-slate-950/70">
                          <td colSpan={8} className="py-3 px-4">
                            <RowDetails log={log} />
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                disabled={safePage <= 1}
                className="px-2.5 py-1 text-xs bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed rounded transition-colors"
              >
                Previous
              </button>
              <span className="text-xs text-slate-400 font-mono">
                Page {safePage} / {totalPages}
              </span>
              <button
                type="button"
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                disabled={safePage >= totalPages}
                className="px-2.5 py-1 text-xs bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed rounded transition-colors"
              >
                Next
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function RowDetails({ log }: { log: RequestLogEntry }) {
  const upstream = log.upstreamError;
  return (
    <div className="space-y-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400 font-mono">
        <span>
          <span className="text-slate-500">Route:</span>{" "}
          <span className="text-slate-200">
            {log.method} {log.path}
          </span>
        </span>
        <span>
          <span className="text-slate-500">Mode:</span>{" "}
          <span className="text-slate-200">
            {log.stream ? "SSE stream" : "JSON"}
          </span>
        </span>
        {log.inputTokens !== undefined && (
          <span>
            <span className="text-slate-500">Input:</span>{" "}
            <span className="text-slate-200">{log.inputTokens.toLocaleString()}</span>
          </span>
        )}
        {log.outputTokens !== undefined && (
          <span>
            <span className="text-slate-500">Output:</span>{" "}
            <span className="text-slate-200">{log.outputTokens.toLocaleString()}</span>
          </span>
        )}
        {log.cachedTokens !== undefined && log.cachedTokens > 0 && (
          <span>
            <span className="text-slate-500">Cache Hit:</span>{" "}
            <span className="text-emerald-300">
              {log.cachedTokens.toLocaleString()}
              {formatCacheRate(log.inputTokens, log.cachedTokens)
                ? ` (${formatCacheRate(log.inputTokens, log.cachedTokens)} of input)`
                : ""}
            </span>
          </span>
        )}
        {log.reasoningTokens !== undefined && log.reasoningTokens > 0 && (
          <span>
            <span className="text-slate-500">Reasoning:</span>{" "}
            <span className="text-indigo-300">
              {log.reasoningTokens.toLocaleString()}
            </span>
          </span>
        )}
      </div>

      {upstream && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-3">
            <div className="text-[11px] text-slate-400">
              Upstream HTTP{" "}
              <span className="font-mono text-rose-400">{upstream.status}</span>
            </div>
            <CopyButton text={upstream.body} label="Copy body" />
          </div>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all text-[11px] font-mono bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-slate-200">
            {formatErrorBody(upstream.body)}
          </pre>
        </div>
      )}

      {!upstream && log.error && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-3">
            <div className="text-[11px] text-rose-300">Error</div>
            <CopyButton text={log.error} label="Copy error" />
          </div>
          <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all text-[11px] font-mono bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-rose-200">
            {formatErrorBody(log.error)}
          </pre>
        </div>
      )}
    </div>
  );
}
