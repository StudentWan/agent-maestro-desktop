import { describe, it, expect } from "vitest";
import {
  buildDshYamlSnippet,
  canPollCodespaces,
  classifyRequestClient,
  filterRequestLogs,
  formatCacheRate,
  formatDuration,
  formatErrorBody,
  formatTokenCount,
  formatTokenPair,
  getCacheRatePercent,
  isHealthProbe,
} from "../utils/ui-helpers";
import type { RequestLogEntry } from "../../shared/types";

function makeLog(overrides: Partial<RequestLogEntry>): RequestLogEntry {
  return {
    id: "req_1",
    timestamp: 1700000000000,
    method: "POST",
    path: "/dsh/v1/chat/completions",
    model: "gemini-4-neon",
    status: 200,
    durationMs: 1200,
    stream: true,
    ...overrides,
  };
}

describe("renderer ui-helpers", () => {
  it("classifies request routes into dsh, codex, claude, and system", () => {
    expect(classifyRequestClient("/dsh/v1/chat/completions")).toBe("dsh");
    expect(classifyRequestClient("/dsh/v1/responses")).toBe("dsh");
    expect(classifyRequestClient("/dsh/v1/models")).toBe("dsh");
    expect(classifyRequestClient("/codex/v1/responses")).toBe("codex");
    expect(classifyRequestClient("/v1/messages")).toBe("claude");
    expect(classifyRequestClient("/v1/models")).toBe("claude");
    expect(classifyRequestClient("/health")).toBe("system");
    expect(isHealthProbe("/health")).toBe(true);
    expect(isHealthProbe("/dsh/v1/models")).toBe(false);
  });

  it("formats token counts, pairs, and durations cleanly", () => {
    expect(formatTokenCount(undefined)).toBe("-");
    expect(formatTokenCount(85)).toBe("85");
    expect(formatTokenCount(1250)).toBe("1.3k");
    expect(formatTokenCount(125_000)).toBe("125k");
    expect(formatTokenCount(1_050_000)).toBe("1.1M");

    expect(formatTokenPair(undefined, undefined)).toBe("-");
    expect(formatTokenPair(56, 85)).toBe("56 / 85");
    expect(formatTokenPair(1500, undefined)).toBe("1.5k / -");

    expect(formatCacheRate(undefined, 100)).toBeNull();
    expect(formatCacheRate(5080, 0)).toBeNull();
    expect(formatCacheRate(5080, 5063)).toBe("100%");
    expect(formatCacheRate(5771, 3714)).toBe("64%");
    expect(getCacheRatePercent(578_000, 62_400)).toBe(11);
    expect(getCacheRatePercent(5080, 0)).toBeNull();

    expect(formatDuration(450)).toBe("450ms");
    expect(formatDuration(4230)).toBe("4.2s");
    expect(formatDuration(72_000)).toBe("1m 12s");
    expect(formatDuration(120_000)).toBe("2m");
  });

  it("pretty-prints JSON error bodies and handles plain text / empty gracefully", () => {
    expect(formatErrorBody("")).toBe("(empty body)");
    expect(formatErrorBody("Request Entity Too Large\n")).toBe(
      "Request Entity Too Large",
    );
    expect(formatErrorBody('{"error":{"code":"rate_limit"}}')).toBe(
      '{\n  "error": {\n    "code": "rate_limit"\n  }\n}',
    );
  });

  it("filters request logs by client, errors, and hideHealth", () => {
    const logs: RequestLogEntry[] = [
      makeLog({ id: "1", path: "/health", method: "GET", model: "GET /health", status: 200 }),
      makeLog({ id: "2", path: "/dsh/v1/chat/completions", status: 200 }),
      makeLog({ id: "3", path: "/dsh/v1/responses", status: 400, error: "bad req" }),
      makeLog({ id: "4", path: "/codex/v1/responses", status: 200 }),
      makeLog({ id: "5", path: "/v1/messages", status: 429 }),
    ];

    expect(filterRequestLogs(logs, "all", true).map((l) => l.id)).toEqual([
      "2",
      "3",
      "4",
      "5",
    ]);
    expect(filterRequestLogs(logs, "all", false).map((l) => l.id)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    expect(filterRequestLogs(logs, "dsh", true).map((l) => l.id)).toEqual(["2", "3"]);
    expect(filterRequestLogs(logs, "codex", true).map((l) => l.id)).toEqual(["4"]);
    expect(filterRequestLogs(logs, "claude", true).map((l) => l.id)).toEqual(["5"]);
    expect(filterRequestLogs(logs, "errors", true).map((l) => l.id)).toEqual(["3", "5"]);
  });

  it("blocks codespace background polling unless gh CLI is installed, authed, and has codespace scope", () => {
    expect(canPollCodespaces(null)).toBe(false);
    expect(
      canPollCodespaces({
        installed: true,
        version: "2.60.0",
        meetsMinVersion: true,
        authenticated: true,
        hasCodespaceScope: false,
      }),
    ).toBe(false);
    expect(
      canPollCodespaces({
        installed: true,
        version: "2.60.0",
        meetsMinVersion: true,
        authenticated: true,
        hasCodespaceScope: true,
      }),
    ).toBe(true);
  });

  it("generates a valid DSH YAML snippet targeting the active proxy port", () => {
    const yaml = buildDshYamlSnippet(23339);
    expect(yaml).toContain("baseURL: http://127.0.0.1:23339/dsh/v1");
    expect(yaml).toContain("api: openai-responses");
    expect(yaml).toContain("api: openai-completions");
    expect(yaml).toContain("maxRequestImageBytes: 5242880");
    expect(yaml).toContain("gemini-4-carbon");
    expect(yaml).toContain("maxTokens: 64000");
  });
});
