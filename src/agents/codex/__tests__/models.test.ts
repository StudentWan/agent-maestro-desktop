import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  fetchAvailableCodexModels,
  isLegacyCodexModel,
  isSupportedCodexModel,
  prefersResponsesEndpoint,
  resetCodexModelRoutingCache,
  resolveCodexReasoningEffort,
} from "../models";
import type { TokenManager } from "../../../copilot/token-manager";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function createFetchResponse(data: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  };
}

describe("fetchAvailableCodexModels", () => {
  let tokenManager: TokenManager;

  beforeEach(() => {
    mockFetch.mockReset();
    resetCodexModelRoutingCache();
    tokenManager = {
      getToken: vi.fn().mockResolvedValue("jwt"),
      getTokenBundle: vi.fn().mockResolvedValue({
        token: "jwt",
        expiresAt: Math.floor(Date.now() / 1000) + 1800,
        baseUrl: "https://api.individual.githubcopilot.com",
      }),
    } as unknown as TokenManager;
  });

  it("includes non-GPT chat models (Gemini, Grok, MAI-Code, Claude) while excluding embeddings", async () => {
    mockFetch.mockResolvedValueOnce(
      createFetchResponse({
        data: [
          {
            id: "gpt-5.5",
            name: "GPT-5.5",
            version: "gpt-5.5",
            supported_endpoints: ["/responses", "/chat/completions"],
            capabilities: { type: "chat", limits: { max_prompt_tokens: 922000 } },
          },
          {
            id: "gemini-4-hydrogen",
            name: "Gemini 4 Hydrogen",
            version: "gemini-4-hydrogen",
            supported_endpoints: ["/chat/completions"],
            capabilities: { type: "chat", limits: { max_prompt_tokens: 1000000 } },
          },
          {
            id: "grok-4.7",
            name: "Grok 4.7",
            version: "grok-4.7",
            supported_endpoints: ["/chat/completions"],
            capabilities: { type: "chat", limits: { max_prompt_tokens: 128000 } },
          },
          {
            id: "mai-code-2",
            name: "MAI-Code-2.x1",
            version: "mai-code-2",
            supported_endpoints: ["/chat/completions"],
            capabilities: { type: "chat", limits: { max_prompt_tokens: 200000 } },
          },
          {
            id: "gpt-4o",
            name: "GPT-4o",
            version: "gpt-4o-2024-11-20",
            supported_endpoints: ["/chat/completions"],
            capabilities: { type: "chat", limits: { max_prompt_tokens: 64000 } },
          },
          {
            id: "gpt-4",
            name: "GPT-4",
            version: "gpt-4",
          },
          {
            id: "gpt-4o-2024-08-06",
            name: "GPT-4o Snapshot",
            version: "gpt-4o-2024-08-06",
          },
          {
            id: "gpt-5-hidden-alias",
            name: "Hidden Alias",
            version: "gpt-5-hidden-alias",
            model_picker_enabled: false,
            supported_endpoints: ["/responses"],
            capabilities: { type: "chat" },
          },
          {
            id: "claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
            version: "claude-sonnet-4-6",
            supported_endpoints: ["/v1/messages", "/chat/completions"],
            capabilities: { type: "chat", limits: { max_prompt_tokens: 200000 } },
          },
          {
            id: "text-embedding-3-small",
            name: "Embedding",
            version: "text-embedding-3-small",
            capabilities: { type: "embeddings" },
          },
        ],
      }),
    );

    const models = await fetchAvailableCodexModels(tokenManager);

    const byId = Object.fromEntries(models.map((m) => [m.id, m]));
    expect(byId["gpt-5.5"]?.contextWindow).toBe(922000);
    // Legacy models, dated snapshots, and picker-hidden aliases are excluded by default
    expect(byId["gpt-4o"]).toBeUndefined();
    expect(byId["gpt-4"]).toBeUndefined();
    expect(byId["gpt-4o-2024-08-06"]).toBeUndefined();
    expect(byId["gpt-5-hidden-alias"]).toBeUndefined();
    expect(byId["gemini-4-hydrogen"]?.contextWindow).toBe(1000000);
    expect(byId["grok-4.7"]).toBeUndefined();
    expect(byId["mai-code-2"]?.contextWindow).toBe(200000);
    expect(byId["claude-sonnet-4-6"]?.contextWindow).toBe(200000);
    expect(byId["text-embedding-3-small"]).toBeUndefined();

    // Cached supported_endpoints drives endpoint selection for active models
    expect(prefersResponsesEndpoint("gpt-5.5")).toBe(true);
    expect(prefersResponsesEndpoint("gemini-4-hydrogen")).toBe(false);
    expect(prefersResponsesEndpoint("mai-code-2")).toBe(false);
  });

  it("restores legacy, dated-snapshot, and picker-hidden models when includeLegacy is true", async () => {
    mockFetch.mockResolvedValueOnce(
      createFetchResponse({
        data: [
          {
            id: "gpt-5.5",
            name: "GPT-5.5",
            version: "gpt-5.5",
            capabilities: { type: "chat", limits: { max_prompt_tokens: 922000 } },
          },
          {
            id: "gpt-4o",
            name: "GPT-4o",
            version: "gpt-4o",
            capabilities: { type: "chat", limits: { max_prompt_tokens: 64000 } },
          },
          {
            id: "gpt-3.5-turbo-0613",
            name: "GPT-3.5 Turbo",
            version: "gpt-3.5-turbo-0613",
            model_picker_enabled: false,
            capabilities: { type: "chat" },
          },
        ],
      }),
    );

    const models = await fetchAvailableCodexModels(tokenManager, { includeLegacy: true });
    expect(models.map((m) => m.id)).toEqual(["gpt-5.5", "gpt-4o", "gpt-3.5-turbo-0613"]);
    expect(models[1].contextWindow).toBe(64000);
  });

  it("caches supported reasoning efforts and resolves closest effort", async () => {
    mockFetch.mockResolvedValueOnce(
      createFetchResponse({
        data: [
          {
            id: "gemini-4-hydrogen",
            name: "Gemini 4 Hydrogen",
            version: "gemini-4-hydrogen",
            supported_endpoints: ["/chat/completions"],
            capabilities: {
              type: "chat",
              supports: { reasoning_effort: ["low", "medium", "high"] },
            },
          },
        ],
      }),
    );

    await fetchAvailableCodexModels(tokenManager);
    expect(resolveCodexReasoningEffort("gemini-4-hydrogen", "high")).toBe("high");
    expect(resolveCodexReasoningEffort("gemini-4-hydrogen", "xhigh")).toBe("high");
    expect(resolveCodexReasoningEffort("unknown-model", "high")).toBeUndefined();
  });

  it("caches raw Copilot catalog within TTL and respects forceRefresh", async () => {
    mockFetch
      .mockResolvedValueOnce(
        createFetchResponse({
          data: [
            {
              id: "gpt-6.2-sol",
              name: "GPT-6.2 Sol",
              version: "gpt-6.2-sol",
              supported_endpoints: ["/responses"],
              capabilities: { type: "chat", limits: { max_prompt_tokens: 1050000 } },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        createFetchResponse({
          data: [
            {
              id: "gemini-4-neon",
              name: "Gemini 4 Neon",
              version: "gemini-4-neon",
              supported_endpoints: ["/chat/completions"],
              capabilities: { type: "chat", limits: { max_prompt_tokens: 983040 } },
            },
          ],
        }),
      );

    const first = await fetchAvailableCodexModels(tokenManager);
    const second = await fetchAvailableCodexModels(tokenManager);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(first.map((m) => m.id)).toEqual(["gpt-6.2-sol"]);
    expect(second.map((m) => m.id)).toEqual(["gpt-6.2-sol"]);

    const refreshed = await fetchAvailableCodexModels(tokenManager, { forceRefresh: true });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(refreshed.map((m) => m.id)).toEqual(["gemini-4-neon"]);
  });

  it("coalesces concurrent catalog fetches and isolates caller abort from sibling callers", async () => {
    let resolveFetch!: (val: unknown) => void;
    mockFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const caller1Abort = new AbortController();
    const p1 = fetchAvailableCodexModels(tokenManager, { signal: caller1Abort.signal });
    const p2 = fetchAvailableCodexModels(tokenManager);

    // Wait a macrotask for both callers to resolve token bundle and join the same in-flight fetch
    await new Promise((r) => setTimeout(r, 0));
    expect(mockFetch).toHaveBeenCalledTimes(1);

    caller1Abort.abort();
    await expect(p1).rejects.toThrow();

    resolveFetch(
      createFetchResponse({
        data: [
          {
            id: "gpt-6.2-sol",
            name: "GPT-6.2 Sol",
            version: "gpt-6.2-sol",
            supported_endpoints: ["/responses"],
            capabilities: { type: "chat" },
          },
        ],
      }),
    );
    const result2 = await p2;
    expect(result2.map((m) => m.id)).toEqual(["gpt-6.2-sol"]);
  });
});

describe("isSupportedCodexModel & isLegacyCodexModel", () => {
  it.each([
    ["gpt-5.5", true],
    ["gpt-4o", false],
    ["gpt-4.1", false],
    ["gpt-4", false],
    ["gpt-3.5-turbo", false],
    ["gpt-4o-2024-08-06", false],
    ["gpt-4-0613", false],
    ["gpt-4-0125-preview", false],
    ["gpt-4-o-preview", false],
    ["o3-mini", true],
    ["gpt-5-codex", true],
    ["claude-sonnet-4-6", true],
    ["gemini-4-hydrogen", true],
    ["grok-4.7", false],
    ["openai/gpt-6.3-astra", false],
    ["mai-code-2", true],
    ["mistral-large", true],
    ["text-embedding-3-large", false],
  ])("%s → %s (default)", (id, expected) => {
    expect(isSupportedCodexModel(id)).toBe(expected);
  });

  it("identifies legacy models and respects includeLegacy opt-in", () => {
    expect(isLegacyCodexModel("gpt-3.5-turbo")).toBe(true);
    expect(isLegacyCodexModel("gpt-4o-mini-2024-07-18")).toBe(true);
    expect(isLegacyCodexModel("gpt-4.1-2025-04-14")).toBe(true);
    expect(isLegacyCodexModel("gpt-5.3-codex")).toBe(false);
    expect(
      isLegacyCodexModel({
        id: "gpt-6-hidden",
        name: "Hidden",
        version: "1",
        model_picker_enabled: false,
      }),
    ).toBe(true);
    expect(isSupportedCodexModel("gpt-4o", { includeLegacy: true })).toBe(true);
    expect(isSupportedCodexModel("gpt-4.1", { includeLegacy: true })).toBe(true);
  });

  it("captures max_output_tokens from Copilot capabilities.limits", async () => {
    resetCodexModelRoutingCache();
    const tokenManager = {
      getToken: vi.fn().mockResolvedValue("jwt"),
      getTokenBundle: vi.fn().mockResolvedValue({
        token: "jwt",
        expiresAt: Math.floor(Date.now() / 1000) + 1800,
        baseUrl: "https://api.individual.githubcopilot.com",
      }),
    } as unknown as TokenManager;
    mockFetch.mockResolvedValueOnce(
      createFetchResponse({
        data: [
          {
            id: "gemini-4-neon",
            name: "Gemini 4 Neon",
            version: "gemini-4-neon",
            supported_endpoints: ["/chat/completions"],
            capabilities: {
              type: "chat",
              limits: { max_prompt_tokens: 1048576, max_output_tokens: 65536 },
            },
          },
        ],
      }),
    );

    const models = await fetchAvailableCodexModels(tokenManager);
    expect(models).toHaveLength(1);
    expect(models[0]?.contextWindow).toBe(1048576);
    expect(models[0]?.maxOutputTokens).toBe(65536);
  });
});
