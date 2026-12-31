import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import { dshPlugin } from "../index";
import { createRequestLogger } from "../../../proxy/middleware/request-logger";
import { CopilotUpstreamError } from "../../../copilot/upstream-error";
import type { CopilotClient } from "../../../copilot/client";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function makeClient(
  overrides: Partial<{
    chatCompletion: ReturnType<typeof vi.fn>;
    chatCompletionStream: ReturnType<typeof vi.fn>;
    getTokenBundle: ReturnType<typeof vi.fn>;
  }> = {},
): CopilotClient {
  const getTokenBundle =
    overrides.getTokenBundle ??
    vi.fn().mockResolvedValue({
      token: "jwt-token",
      expiresAt: Math.floor(Date.now() / 1000) + 1800,
      baseUrl: "https://api.individual.githubcopilot.com",
    });
  return {
    chatCompletion: overrides.chatCompletion ?? vi.fn(),
    chatCompletionStream: overrides.chatCompletionStream ?? vi.fn(),
    getTokenManager: () => ({ getTokenBundle }),
  } as unknown as CopilotClient;
}

describe("DeepSeek Harness gateway plugin (/dsh/v1/*)", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it("exposes dedicated /dsh routePrefix and returns 401 when not authenticated", async () => {
    expect(dshPlugin.id).toBe("dsh");
    expect(dshPlugin.routePrefix).toBe("/dsh");

    const app = new Hono();
    dshPlugin.registerRoutes(app, () => null);

    expect((await app.request("/dsh/v1/models")).status).toBe(401);
    expect(
      (
        await app.request("/dsh/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "gemini-4-neon",
            messages: [{ role: "user", content: "hi" }],
          }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request("/dsh/v1/responses", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi" }),
        })
      ).status,
    ).toBe(401);
  });

  it("lists chat and responses models with capacity metadata and supports ?endpoint filter", async () => {
    const mockCatalog = () => ({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          data: [
            {
              id: "gemini-4-neon",
              name: "Gemini 4 Neon",
              supported_endpoints: ["/chat/completions"],
              capabilities: {
                type: "chat",
                limits: { max_prompt_tokens: 1048576, max_output_tokens: 65536 },
              },
            },
            {
              id: "gpt-6.2-sol",
              name: "GPT-6.2 Sol",
              supported_endpoints: ["/responses"],
              capabilities: {
                type: "chat",
                limits: { max_prompt_tokens: 1050000, max_output_tokens: 128000 },
              },
            },
            {
              id: "text-embedding-3-large",
              name: "Embedding",
              capabilities: { type: "embeddings" },
            },
          ],
        }),
    });
    mockFetch
      .mockResolvedValueOnce(mockCatalog())
      .mockResolvedValueOnce(mockCatalog())
      .mockResolvedValueOnce(mockCatalog());

    const app = new Hono();
    dshPlugin.registerRoutes(app, () => makeClient());

    const res = await app.request("/dsh/v1/models");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.object).toBe("list");
    expect(body.data).toHaveLength(2);
    expect(body.data[0]).toMatchObject({
      id: "gemini-4-neon",
      display_name: "Gemini 4 Neon",
      context_window: 1048576,
      max_output_tokens: 65536,
      supported_endpoints: ["/chat/completions"],
    });
    expect(body.data[1]).toMatchObject({
      id: "gpt-6.2-sol",
      context_window: 1050000,
      max_output_tokens: 128000,
      supported_endpoints: ["/responses"],
    });

    const chatOnly = await (await app.request("/dsh/v1/models?endpoint=chat")).json();
    expect(chatOnly.data.map((m: { id: string }) => m.id)).toEqual(["gemini-4-neon"]);

    const responsesOnly = await (
      await app.request("/dsh/v1/models?endpoint=responses")
    ).json();
    expect(responsesOnly.data.map((m: { id: string }) => m.id)).toEqual(["gpt-6.2-sol"]);
  });

  it("normalizes max_completion_tokens to max_tokens and forwards non-streaming completion", async () => {
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1700000000,
      model: "gemini-4-neon",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "ok" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 15, completion_tokens: 4, total_tokens: 19 },
    });

    const app = new Hono();
    dshPlugin.registerRoutes(app, () => makeClient({ chatCompletion }));

    const res = await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        messages: [{ role: "user", content: "hello" }],
        max_completion_tokens: 2048,
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.choices[0].message.content).toBe("ok");
    const sent = chatCompletion.mock.calls[0]?.[0];
    expect(sent.max_tokens).toBe(2048);
    expect(sent).not.toHaveProperty("max_completion_tokens");
    expect(chatCompletion.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("streams SSE passthrough, injects stream_options.include_usage, and updates request log usage", async () => {
    const encoder = new TextEncoder();
    const sse =
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n' +
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":33,"completion_tokens":7,"total_tokens":40}}\n\n' +
      "data: [DONE]\n\n";

    const chatCompletionStream = vi.fn().mockResolvedValue({
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sse));
          controller.close();
        },
      }),
    } as unknown as Response);

    const logged: Array<Record<string, unknown>> = [];
    const app = new Hono();
    app.use(
      "*",
      createRequestLogger((entry) =>
        logged.push(entry as unknown as Record<string, unknown>),
      ),
    );
    dshPlugin.registerRoutes(app, () => makeClient({ chatCompletionStream }));

    const res = await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"content":"hi"');
    expect(text).toContain("data: [DONE]");
    const sent = chatCompletionStream.mock.calls[0]?.[0];
    expect(sent.stream_options).toEqual({ include_usage: true });
    const latest = logged[logged.length - 1];
    expect(latest?.path).toBe("/dsh/v1/chat/completions");
    expect(latest?.inputTokens).toBe(33);
    expect(latest?.outputTokens).toBe(7);
  });

  it("strips stream_options and retries on /dsh/v1/chat/completions if upstream rejects it with 400", async () => {
    const encoder = new TextEncoder();
    const chatCompletionStream = vi
      .fn()
      .mockRejectedValueOnce(
        new CopilotUpstreamError(
          "Copilot API stream error (400)",
          400,
          '{"error":{"message":"Unsupported parameter: stream_options"}}',
        ),
      )
      .mockResolvedValueOnce({
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"id":"c2","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
              ),
            );
            controller.close();
          },
        }),
      } as unknown as Response);

    const app = new Hono();
    dshPlugin.registerRoutes(app, () => makeClient({ chatCompletionStream }));

    const res = await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"content":"ok"');
    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
    expect(chatCompletionStream.mock.calls[0]?.[0]).toHaveProperty("stream_options");
    expect(chatCompletionStream.mock.calls[1]?.[0]).not.toHaveProperty("stream_options");
  });

  it("preserves upstream HTTP status codes such as 429 on /dsh/v1/chat/completions", async () => {
    const chatCompletion = vi.fn().mockRejectedValue(
      new CopilotUpstreamError("Copilot API error (429)", 429, "rate limit exceeded"),
    );

    const app = new Hono();
    dshPlugin.registerRoutes(app, () => makeClient({ chatCompletion }));

    const res = await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error.message).toContain("rate limit exceeded");
  });

  it("forwards /dsh/v1/responses directly to Copilot /responses with Vision header, abort signal, and usage logging", async () => {
    const encoder = new TextEncoder();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'event: response.completed\ndata: {"type":"response.completed","sequence_number":0,"response":{"id":"resp_dsh1","usage":{"input_tokens":51,"output_tokens":13}}}\n\n',
            ),
          );
          controller.close();
        },
      }),
    });

    const logged: Array<Record<string, unknown>> = [];
    const app = new Hono();
    app.use(
      "*",
      createRequestLogger((entry) =>
        logged.push(entry as unknown as Record<string, unknown>),
      ),
    );
    dshPlugin.registerRoutes(app, () => makeClient());

    const res = await app.request("/dsh/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.2-sol",
        stream: true,
        store: false,
        prompt_cache_key: "dsh-sess-1",
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: "describe" },
              { type: "input_image", image_url: "data:image/png;base64,AAA" },
            ],
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"id":"resp_dsh1"');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("https://api.individual.githubcopilot.com/responses");
    expect(init.headers["Copilot-Vision-Request"]).toBe("true");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const sentBody = JSON.parse(init.body);
    expect(sentBody).not.toHaveProperty("store");
    expect(sentBody).not.toHaveProperty("prompt_cache_key");
    const latest = logged[logged.length - 1];
    expect(latest?.path).toBe("/dsh/v1/responses");
    expect(latest?.inputTokens).toBe(51);
    expect(latest?.outputTokens).toBe(13);
  });

  it("preserves upstream 429 on /dsh/v1/responses and rejects previous_response_id with 400", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      text: () => Promise.resolve('{"error":{"message":"slow down"}}'),
    });

    const app = new Hono();
    dshPlugin.registerRoutes(app, () => makeClient());

    const badState = await app.request("/dsh/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.2-sol",
        input: "hi",
        previous_response_id: "resp_old",
      }),
    });
    expect(badState.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();

    const rateLimited = await app.request("/dsh/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi", stream: true }),
    });
    expect(rateLimited.status).toBe(429);
  });
});
