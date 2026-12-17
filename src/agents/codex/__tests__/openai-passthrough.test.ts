import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CHATGPT_CODEX_MODELS_URL,
  CHATGPT_CODEX_RESPONSES_URL,
  OPENAI_API_MODELS_URL,
  OPENAI_API_RESPONSES_URL,
  OpenAIPassthroughClient,
  OpenAIPassthroughError,
  extractTerminalResponseFromSSE,
  formatOpenAIDisplayName,
  isOpenAIPassthroughModel,
  loadOpenAICodexCatalogEntries,
  mergeCodexAndOpenAIModels,
  openaiCatalogEntriesToModelInfos,
  parseVisibleOpenAICatalogEntries,
  resolveOpenAIAuth,
  stripOpenAIModelPrefix,
  toOpenAIPassthroughSlug,
} from "../openai-passthrough";
import { createCatalogSyncCoordinator, syncCodexModelCatalog } from "../local-config";
import { isHistoryOwnershipError } from "../responses-history";

function makeSseResponse(
  sse: string,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(sse, {
    status,
    headers: { "content-type": "text/event-stream", ...(extraHeaders ?? {}) },
  });
}

describe("openai-passthrough helpers", () => {
  it("recognizes and strips openai/ model prefixes", () => {
    expect(isOpenAIPassthroughModel("openai/gpt-6.3-astra")).toBe(true);
    expect(isOpenAIPassthroughModel("OpenAI/gpt-6.2-sol")).toBe(true);
    expect(isOpenAIPassthroughModel("openai/")).toBe(false);
    expect(isOpenAIPassthroughModel("gpt-6.3-astra")).toBe(false);
    expect(isOpenAIPassthroughModel("gemini-4-neon")).toBe(false);

    expect(stripOpenAIModelPrefix("openai/gpt-6.3-astra")).toBe("gpt-6.3-astra");
    expect(stripOpenAIModelPrefix("gpt-6.3-astra")).toBe("gpt-6.3-astra");
    expect(toOpenAIPassthroughSlug("gpt-6.3-astra")).toBe("openai/gpt-6.3-astra");
    expect(toOpenAIPassthroughSlug("openai/gpt-6.3-astra")).toBe("openai/gpt-6.3-astra");

    expect(formatOpenAIDisplayName("GPT-6.3-Astra")).toBe("GPT-6.3-Astra (OpenAI)");
    expect(formatOpenAIDisplayName("GPT-6.3-Astra (OpenAI)")).toBe("GPT-6.3-Astra (OpenAI)");
    expect(formatOpenAIDisplayName(12345, "gpt-6.3-astra")).toBe("gpt-6.3-astra (OpenAI)");
  });

  it("recognizes invalid_encrypted_content as a recoverable cross-upstream history error", () => {
    expect(
      isHistoryOwnershipError(
        400,
        JSON.stringify({
          error: {
            code: "invalid_encrypted_content",
            message:
              "The encrypted content for item rs_copilot_1 could not be verified.",
          },
        }),
      ),
    ).toBe(true);
    expect(
      isHistoryOwnershipError(
        400,
        JSON.stringify({
          error: { code: "invalid_request_error", message: "Bad parameter" },
        }),
      ),
    ).toBe(false);
  });
});

describe("resolveOpenAIAuth", () => {
  it("never mixes header token with auth.json account_id", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-auth-nomix-"));
    try {
      const authPath = path.join(tmpDir, "auth.json");
      writeFileSync(
        authPath,
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: { access_token: "file-jwt", account_id: "acct-from-file" },
        }),
      );
      const auth = await resolveOpenAIAuth(
        { authorization: "Bearer header-jwt-only" },
        { authPath },
      );
      expect(auth).toEqual({
        token: "header-jwt-only",
        accountId: undefined,
        mode: "chatgpt",
        source: "header",
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("treats sk- bearer token as api_key even when chatgpt-account-id header is present", async () => {
    const auth = await resolveOpenAIAuth(
      {
        authorization: "Bearer sk-test-123",
        "chatgpt-account-id": "stray-acct",
      },
      { authPath: path.join(os.tmpdir(), "nonexistent-auth.json") },
    );
    expect(auth).toEqual({
      token: "sk-test-123",
      mode: "api_key",
      source: "header",
    });
  });

  it("rejects malformed Authorization header with 401 instead of falling back to auth.json", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-auth-badhdr-"));
    try {
      const authPath = path.join(tmpDir, "auth.json");
      writeFileSync(
        authPath,
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: { access_token: "file-jwt", account_id: "acct-file" },
        }),
      );
      await expect(
        resolveOpenAIAuth({ authorization: "Basic bad" }, { authPath }),
      ).rejects.toMatchObject({
        status: 401,
        errorCode: "invalid_authorization_header",
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks local auth.json fallback for cross-origin browser requests (Origin header)", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-auth-origin-"));
    try {
      const authPath = path.join(tmpDir, "auth.json");
      writeFileSync(
        authPath,
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: { access_token: "file-jwt", account_id: "acct-file" },
        }),
      );
      const auth = await resolveOpenAIAuth(
        { origin: "http://untrusted-site.local" },
        { authPath },
      );
      expect(auth).toBeNull();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("respects auth_mode and CODEX_HOME when reading auth.json", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-home-test-"));
    const prevCodexHome = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = tmpDir;
      writeFileSync(
        path.join(tmpDir, "auth.json"),
        JSON.stringify({
          auth_mode: "apikey",
          OPENAI_API_KEY: "sk-from-codex-home",
          tokens: { access_token: "stale-chatgpt-jwt", account_id: "stale-acct" },
        }),
      );
      const auth = await resolveOpenAIAuth();
      expect(auth).toEqual({
        token: "sk-from-codex-home",
        mode: "api_key",
        source: "auth_file",
      });
    } finally {
      if (prevCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = prevCodexHome;
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("OpenAIPassthroughClient", () => {
  it("forwards streaming requests to ChatGPT backend with stripped model prefix, responses-lite header, and store=false", async () => {
    const sse =
      `event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1"}}\n\n` +
      `event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}\n\n`;
    const mockFetch = vi.fn().mockResolvedValueOnce(
      makeSseResponse(sse, 200, { "x-codex-turn-state": "turn-state-1" }),
    );
    const client = new OpenAIPassthroughClient({
      authPath: path.join(os.tmpdir(), "nonexistent-auth.json"),
      fetchImpl: mockFetch,
    });

    const response = await client.createResponseStream(
      {
        model: "openai/gpt-6.3-astra",
        instructions: "Be concise.",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
        stream: true,
        store: true,
      },
      {
        authorization: "Bearer chatgpt-jwt",
        "chatgpt-account-id": "acct-999",
        originator: "Codex Desktop",
        "x-openai-internal-codex-responses-lite": "true",
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-codex-turn-state")).toBe("turn-state-1");
    expect(await response.text()).toBe(sse);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(CHATGPT_CODEX_RESPONSES_URL);
    expect(init.headers).toMatchObject({
      authorization: "Bearer chatgpt-jwt",
      "chatgpt-account-id": "acct-999",
      originator: "Codex Desktop",
      "x-openai-internal-codex-responses-lite": "true",
      accept: "text/event-stream",
    });
    const sentBody = JSON.parse(init.body as string);
    expect(sentBody.model).toBe("gpt-6.3-astra");
    expect(sentBody.store).toBe(false);
    expect(sentBody.stream).toBe(true);
  });

  it("retries once after stripping foreign encrypted reasoning and optional IDs on cross-upstream 400", async () => {
    const errorPayload = JSON.stringify({
      error: {
        code: "invalid_encrypted_content",
        message: "The encrypted content for item rs_copilot_1 could not be verified.",
      },
    });
    const okSse =
      `event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_ok","output":[]}}\n\n`;

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(errorPayload, { status: 400 }))
      .mockResolvedValueOnce(makeSseResponse(okSse));

    const client = new OpenAIPassthroughClient({
      authPath: path.join(os.tmpdir(), "nonexistent-auth.json"),
      fetchImpl: mockFetch,
    });

    const resp = await client.createResponseStream(
      {
        model: "openai/gpt-6.3-astra",
        input: [
          { type: "message", id: "msg_copilot_1", role: "user", content: [{ type: "input_text", text: "Hi" }] },
          {
            type: "reasoning",
            id: "rs_copilot_1",
            summary: [{ type: "summary_text", text: "thinking" }],
            encrypted_content: "foreign_ciphertext",
          },
          { type: "message", id: "msg_copilot_2", role: "assistant", content: [{ type: "output_text", text: "Hello" }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
        ],
        stream: true,
      },
      {
        authorization: "Bearer chatgpt-jwt",
        "chatgpt-account-id": "acct-999",
        "x-codex-turn-state": "stale-turn-state",
      },
    );

    expect(resp.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const secondHeaders = mockFetch.mock.calls[1][1].headers as Record<string, string>;
    expect(secondHeaders["x-codex-turn-state"]).toBeUndefined();
    const secondBody = JSON.parse(mockFetch.mock.calls[1][1].body as string);
    expect(secondBody.input).toHaveLength(3);
    expect(secondBody.input.some((item: { type?: string }) => item.type === "reasoning")).toBe(false);
  });

  it("returns actionable incompatible_encrypted_compaction error when history only has encrypted compaction", async () => {
    const errorPayload = JSON.stringify({
      error: {
        code: "invalid_encrypted_content",
        message: "The encrypted content for item cmp_1 could not be verified.",
      },
    });
    const mockFetch = vi.fn().mockResolvedValueOnce(new Response(errorPayload, { status: 400 }));
    const client = new OpenAIPassthroughClient({
      authPath: path.join(os.tmpdir(), "nonexistent-auth.json"),
      fetchImpl: mockFetch,
    });

    await expect(
      client.createResponseStream(
        {
          model: "openai/gpt-6.3-astra",
          input: [
            { type: "compaction", encrypted_content: "opaque-foreign-compaction" },
            { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
          ],
          stream: true,
        },
        { authorization: "Bearer chatgpt-jwt", "chatgpt-account-id": "acct-999" },
      ),
    ).rejects.toMatchObject({
      status: 400,
      errorCode: "incompatible_encrypted_compaction",
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("preserves HTTP 401 and 429 with Retry-After in OpenAIPassthroughError without falling back", async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            type: "rate_limit_error",
            code: "rate_limit_exceeded",
            message: "Rate limit reached",
          },
        }),
        {
          status: 429,
          headers: { "retry-after": "42", "x-request-id": "req_oa_429" },
        },
      ),
    );
    const client = new OpenAIPassthroughClient({
      authPath: path.join(os.tmpdir(), "nonexistent-auth.json"),
      fetchImpl: mockFetch,
    });

    try {
      await client.createResponseStream(
        { model: "openai/gpt-6.3-astra", input: "hi", stream: true },
        { authorization: "Bearer chatgpt-jwt", "chatgpt-account-id": "acct-999" },
      );
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(OpenAIPassthroughError);
      const oaErr = err as OpenAIPassthroughError;
      expect(oaErr.status).toBe(429);
      expect(oaErr.errorCode).toBe("rate_limit_exceeded");
      expect(oaErr.responseHeaders["retry-after"]).toBe("42");
      expect(oaErr.responseHeaders["x-request-id"]).toBe("req_oa_429");
    }
  });

  it("extractTerminalResponseFromSSE never leaks raw SSE or sensitive/max_tokens text into error messages", async () => {
    const truncatedSse =
      `event: response.created\ndata: {"type":"response.created","response":{"id":"resp_secret","instructions":"SECRET_USER_DATA max_tokens"}}\n\n` +
      `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"PRIVATE_GENERATION_TEXT max_tokens"}\n\n`;

    try {
      await extractTerminalResponseFromSSE(truncatedSse);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(OpenAIPassthroughError);
      const oaErr = err as OpenAIPassthroughError;
      expect(oaErr.status).toBe(502);
      expect(oaErr.errorCode).toBe("incomplete_upstream_stream");
      expect(oaErr.message).not.toContain("SECRET_USER_DATA");
      expect(oaErr.message).not.toContain("PRIVATE_GENERATION_TEXT");
      expect(oaErr.message).not.toContain("max_tokens");
    }
  });

  it("extractTerminalResponseFromSSE throws OpenAIPassthroughError on response.failed instead of returning 200", async () => {
    const failedSse =
      `event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_error","message":"Upstream model crashed"}}}\n\n`;

    await expect(extractTerminalResponseFromSSE(failedSse)).rejects.toMatchObject({
      status: 502,
      errorCode: "server_error",
      safeMessage: "Upstream model crashed",
    });
  });

  it("routes API-key credentials to api.openai.com/v1/responses and drops ChatGPT-only headers", async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ id: "resp_api", output: [] }), { status: 200 }),
    );
    const client = new OpenAIPassthroughClient({
      authPath: path.join(os.tmpdir(), "nonexistent-auth.json"),
      fetchImpl: mockFetch,
    });

    const result = await client.createResponse(
      { model: "openai/gpt-6.3-astra", input: "hi", stream: false },
      {
        authorization: "Bearer sk-openai-key",
        "chatgpt-account-id": "should-be-dropped",
        "x-openai-internal-codex-responses-lite": "true",
      },
    );

    expect(result).toEqual({ id: "resp_api", output: [] });
    expect(mockFetch.mock.calls[0][0]).toBe(OPENAI_API_RESPONSES_URL);
    const sentHeaders = mockFetch.mock.calls[0][1].headers as Record<string, string>;
    expect(sentHeaders["chatgpt-account-id"]).toBeUndefined();
    expect(sentHeaders["x-openai-internal-codex-responses-lite"]).toBeUndefined();
  });
});

describe("loadOpenAICodexCatalogEntries & concurrency guard", () => {
  it("sanitizes dirty display_name types without crashing Copilot model listing", () => {
    const entries = parseVisibleOpenAICatalogEntries({
      models: [
        { slug: "gpt-6.3-astra", display_name: 99999, visibility: "list" },
        { slug: "gpt-blocked", display_name: "Blocked", visibility: "list", supported_in_api: false },
      ],
    });
    expect(entries).toHaveLength(1);
    const infos = openaiCatalogEntriesToModelInfos(entries);
    expect(infos).toEqual([
      {
        id: "openai/gpt-6.3-astra",
        name: "gpt-6.3-astra (OpenAI)",
        contextWindow: undefined,
        reasoningEfforts: undefined,
      },
    ]);
    const merged = mergeCodexAndOpenAIModels(
      [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }],
      entries,
    );
    expect(merged.map((m) => m.id)).toEqual(["gemini-4-neon", "openai/gpt-6.3-astra"]);
  });

  it("returns empty list on HTTP 401 instead of resurrecting stale models_cache.json", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-models-401-test-"));
    try {
      const authPath = path.join(tmpDir, "auth.json");
      const cachePath = path.join(tmpDir, "models_cache.json");
      writeFileSync(
        authPath,
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: { access_token: "expired-jwt", account_id: "acct-1" },
        }),
      );
      writeFileSync(
        cachePath,
        JSON.stringify({
          models: [{ slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", visibility: "list" }],
        }),
      );
      const mockFetch = vi.fn().mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }));

      const entries = await loadOpenAICodexCatalogEntries({
        authPath,
        cachePath,
        fetchImpl: mockFetch,
      });

      expect(mockFetch.mock.calls[0][0]).toBe(CHATGPT_CODEX_MODELS_URL);
      expect(entries).toEqual([]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to models_cache.json on network timeout", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-models-neterr-test-"));
    try {
      const authPath = path.join(tmpDir, "auth.json");
      const cachePath = path.join(tmpDir, "models_cache.json");
      writeFileSync(
        authPath,
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: { access_token: "jwt", account_id: "acct-1" },
        }),
      );
      writeFileSync(
        cachePath,
        JSON.stringify({
          models: [{ slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", visibility: "list" }],
        }),
      );
      const mockFetch = vi.fn().mockRejectedValueOnce(new Error("network timeout"));

      const entries = await loadOpenAICodexCatalogEntries({
        authPath,
        cachePath,
        fetchImpl: mockFetch,
      });
      expect(entries.map((e) => e.slug)).toEqual(["gpt-6.3-astra"]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("discovers models from api.openai.com/v1/models in api_key mode", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-models-apikey-test-"));
    try {
      const authPath = path.join(tmpDir, "auth.json");
      writeFileSync(
        authPath,
        JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-live" }),
      );
      const mockFetch = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              { id: "gpt-5.3-codex" },
              { id: "gpt-4o-2024-08-06" },
              { id: "gpt-4.1" },
              { id: "text-embedding-3-large" },
              { id: "whisper-1" },
            ],
          }),
          { status: 200 },
        ),
      );

      const entries = await loadOpenAICodexCatalogEntries({
        authPath,
        cachePath: path.join(tmpDir, "missing.json"),
        fetchImpl: mockFetch,
      });
      expect(mockFetch.mock.calls[0][0]).toBe(OPENAI_API_MODELS_URL);
      expect(entries.map((e) => e.slug)).toEqual(["gpt-5.3-codex"]);

      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ id: "gpt-5.3-codex" }, { id: "gpt-4.1" }],
          }),
          { status: 200 },
        ),
      );
      const withLegacy = await loadOpenAICodexCatalogEntries({
        authPath,
        cachePath: path.join(tmpDir, "missing.json"),
        fetchImpl: mockFetch,
        includeLegacy: true,
      });
      expect(withLegacy.map((e) => e.slug)).toEqual(["gpt-5.3-codex", "gpt-4.1"]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("prevents stale concurrent catalog refresh from writing openai/* after toggle is turned off", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-race-test-"));
    try {
      const configPath = path.join(tmpDir, "config.toml");
      const catalogPath = path.join(tmpDir, "agent-maestro-models.json");
      let enabled = true;
      let releaseSlowFetch!: (entries: Array<{ slug: string; visibility: string }>) => void;
      const slowFetchPromise = new Promise<Array<{ slug: string; visibility: string }>>((resolve) => {
        releaseSlowFetch = resolve;
      });

      const sync = createCatalogSyncCoordinator({
        isPassthroughEnabled: () => enabled,
        loadOpenAIEntries: () => slowFetchPromise,
        syncCatalog: (models, opts) =>
          syncCodexModelCatalog(models, { ...opts, configPath, catalogPath }),
      });

      const copilotModels = [{ id: "gemini-4-neon", name: "Gemini 4 Neon" }];

      // 1. Toggle ON -> starts slow async OpenAI catalog fetch
      const firstRun = sync(copilotModels);

      // 2. User immediately toggles OFF -> second sync runs and writes Copilot-only catalog
      enabled = false;
      await sync(copilotModels);

      // 3. Slow first fetch finally resolves after toggle is OFF
      releaseSlowFetch([{ slug: "gpt-6.3-astra", visibility: "list" }]);
      await firstRun;

      const diskCatalog = JSON.parse(readFileSync(catalogPath, "utf-8")) as {
        models: Array<{ slug: string }>;
      };
      expect(diskCatalog.models.map((m) => m.slug)).toEqual(["gemini-4-neon"]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});