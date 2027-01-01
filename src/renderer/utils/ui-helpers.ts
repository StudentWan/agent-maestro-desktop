import type { GhCliStatus } from "../../codespace/types";
import type { RequestLogEntry } from "../../shared/types";

export type RequestClientKind = "dsh" | "codex" | "claude" | "system";
export type LogFilter = "all" | "dsh" | "codex" | "claude" | "errors";

/**
 * Identify which client gateway handled a request from its HTTP path.
 */
export function classifyRequestClient(path: string): RequestClientKind {
  const p = (path || "").toLowerCase();
  if (p === "/dsh" || p.startsWith("/dsh/")) return "dsh";
  if (p === "/codex" || p.startsWith("/codex/")) return "codex";
  if (p === "/v1" || p.startsWith("/v1/")) return "claude";
  return "system";
}

export function isHealthProbe(path: string): boolean {
  const p = (path || "").toLowerCase();
  return p === "/health" || p === "/" || p.startsWith("/health?");
}

export function formatTokenCount(count?: number): string {
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
    return "-";
  }
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M`;
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(count >= 100_000 ? 0 : 1)}k`;
  }
  return String(Math.round(count));
}

export function formatTokenPair(
  inputTokens?: number,
  outputTokens?: number,
): string {
  const hasIn = typeof inputTokens === "number" && Number.isFinite(inputTokens);
  const hasOut = typeof outputTokens === "number" && Number.isFinite(outputTokens);
  if (!hasIn && !hasOut) return "-";
  return `${hasIn ? formatTokenCount(inputTokens) : "-"} / ${
    hasOut ? formatTokenCount(outputTokens) : "-"
  }`;
}

export function getCacheRatePercent(
  inputTokens?: number,
  cachedTokens?: number,
): number | null {
  if (
    typeof inputTokens !== "number" ||
    typeof cachedTokens !== "number" ||
    !Number.isFinite(inputTokens) ||
    !Number.isFinite(cachedTokens) ||
    inputTokens <= 0 ||
    cachedTokens <= 0
  ) {
    return null;
  }
  return Math.min(100, Math.round((cachedTokens / inputTokens) * 100));
}

export function formatCacheRate(
  inputTokens?: number,
  cachedTokens?: number,
): string | null {
  const pct = getCacheRatePercent(inputTokens, cachedTokens);
  return pct === null ? null : `${pct}%`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatErrorBody(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "(empty body)";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      // Keep original text when body was truncated or is not valid JSON.
    }
  }
  return trimmed;
}

export function filterRequestLogs(
  logs: readonly RequestLogEntry[],
  filter: LogFilter,
  hideHealth: boolean,
): RequestLogEntry[] {
  return logs.filter((log) => {
    if (hideHealth && isHealthProbe(log.path)) {
      return false;
    }
    if (filter === "all") return true;
    if (filter === "errors") {
      return log.status >= 400 || Boolean(log.error) || Boolean(log.upstreamError);
    }
    return classifyRequestClient(log.path) === filter;
  });
}

/**
 * Only poll `codespace:list` when `gh` is installed, authenticated, and holds
 * the `codespace` scope; otherwise polling spams HTTP 403 errors every minute.
 */
export function canPollCodespaces(ghStatus: GhCliStatus | null): boolean {
  return Boolean(
    ghStatus &&
      ghStatus.installed &&
      ghStatus.meetsMinVersion &&
      ghStatus.authenticated &&
      ghStatus.hasCodespaceScope,
  );
}

/**
 * Generate a ready-to-paste DeepSeek Harness `cordis.patch.yml` provider snippet
 * split cleanly into Responses (GPT) and Chat Completions (Gemini) routes.
 */
export function buildDshYamlSnippet(port: number): string {
  const baseURL = `http://127.0.0.1:${port}/dsh/v1`;
  return [
    "- id: llm-pi-ai",
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    "  config:",
    "    providers:",
    "      agent-maestro-response:",
    "        displayName: Agent Maestro (GPT)",
    "        apiKeyEnv: AGENT_MAESTRO_RESPONSE_API_KEY",
    "        api: openai-responses",
    `        baseURL: ${baseURL}`,
    "        defaultContextWindow: 1050000",
    "        defaultMaxTokens: 128000",
    "        maxRequestImageBytes: 5242880",
    "        reasoning: medium",
    "        models:",
    "          - id: gpt-6.1-sol",
    "            name: GPT-6.1 Sol",
    "            contextWindow: 1050000",
    "            maxTokens: 128000",
    "            input: [text, image]",
    "            reasoningEfforts: { low: low, medium: medium, high: high, xhigh: xhigh, max: max }",
    "          - id: gpt-6.2-sol",
    "            name: GPT-6.2 Sol",
    "            contextWindow: 1050000",
    "            maxTokens: 128000",
    "            input: [text, image]",
    "            reasoningEfforts: { low: low, medium: medium, high: high, xhigh: xhigh, max: max }",
    "      agent-maestro-completions:",
    "        displayName: Agent Maestro (Gemini)",
    "        apiKeyEnv: AGENT_MAESTRO_RESPONSE_API_KEY",
    "        api: openai-completions",
    `        baseURL: ${baseURL}`,
    "        defaultContextWindow: 1048576",
    "        defaultMaxTokens: 65536",
    "        maxRequestImageBytes: 5242880",
    "        reasoning: medium",
    "        models:",
    "          - id: gemini-4-carbon",
    "            name: Gemini 4 Carbon",
    "            contextWindow: 1048576",
    "            maxTokens: 64000",
    "            input: [text, image]",
    "            reasoningEfforts: { low: low, medium: medium, high: high }",
    "          - id: gemini-4-hydrogen",
    "            name: Gemini 4 Hydrogen",
    "            contextWindow: 1048576",
    "            maxTokens: 65536",
    "            input: [text, image]",
    "            reasoningEfforts: { low: low, medium: medium, high: high, xhigh: xhigh }",
    "          - id: gemini-4-neon",
    "            name: Gemini 4 Neon",
    "            contextWindow: 1048576",
    "            maxTokens: 65536",
    "            input: [text, image]",
    "            reasoningEfforts: { low: low, medium: medium, high: high, xhigh: xhigh }",
  ].join("\n");
}
