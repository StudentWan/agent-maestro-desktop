import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import { dshPlugin } from "../index";
import { registerDshRoutes } from "../routes";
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
        prompt_cache_retention: "24h",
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
    expect(sentBody.prompt_cache_key).toBe("dsh-sess-1");
    expect(sentBody.prompt_cache_retention).toBe("24h");
    expect(init.headers["VScode-SessionId"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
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
    const errBody = await rateLimited.json();
    expect(errBody.error.message).toBe("slow down");
  });

  it("sets X-Initiator=user vs X-Initiator=agent accurately on both /chat/completions and /responses", async () => {
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "c",
      object: "chat.completion",
      created: 1,
      model: "gemini-4-neon",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    });
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ id: "r1", output: [] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ id: "r2", output: [] }),
      });

    const app = new Hono();
    dshPlugin.registerRoutes(app, () => makeClient({ chatCompletion }));

    await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        messages: [
          { role: "user", content: "call tool" },
          { role: "assistant", content: null, tool_calls: [] },
          { role: "tool", tool_call_id: "c1", content: "done" },
        ],
      }),
    });
    expect(chatCompletion.mock.calls[0]?.[1]?.headers?.["X-Initiator"]).toBe("user");
    expect(chatCompletion.mock.calls[1]?.[1]?.headers?.["X-Initiator"]).toBe("agent");

    await app.request("/dsh/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi" }),
    });
    await app.request("/dsh/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.2-sol",
        input: [
          { role: "user", content: "call tool" },
          { type: "function_call_output", call_id: "c1", output: "ok" },
        ],
      }),
    });
    expect(mockFetch.mock.calls[0]?.[1]?.headers?.["X-Initiator"]).toBe("user");
    expect(mockFetch.mock.calls[1]?.[1]?.headers?.["X-Initiator"]).toBe("agent");
  });

  it("normalizes Gemini root anyOf/oneOf and WorkIQ tool schemas on /dsh/v1/chat/completions", async () => {
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "c-schema",
      object: "chat.completion",
      created: 1,
      model: "gemini-4-neon",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    });
    const app = new Hono();
    dshPlugin.registerRoutes(app, () => makeClient({ chatCompletion }));

    const res = await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        stream_options: { include_usage: true },
        tools: [
          {
            type: "function",
            function: {
              name: "attach",
              parameters: {
                type: "object",
                anyOf: [
                  { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
                  { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
                ],
              },
            },
          },
        ],
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    expect(res.status).toBe(200);
    const sent = chatCompletion.mock.calls[0]?.[0];
    // Non-streaming requests must strip stream_options
    expect(sent).not.toHaveProperty("stream_options");
    const params = sent.tools[0].function.parameters;
    expect(params.type).toBe("object");
    expect(params.anyOf).toBeUndefined();
    expect(params.properties).toHaveProperty("path");
    expect(params.properties).toHaveProperty("url");
  });

  it("rejects null/non-object entries in messages with 400 and unwraps structured upstream JSON errors", async () => {
    const chatCompletion = vi.fn().mockRejectedValue(
      new CopilotUpstreamError(
        "Copilot API error (400)",
        400,
        '{"error":{"message":"The requested model is not supported.","code":"model_not_supported","param":"model","type":"invalid_request_error"}}',
      ),
    );
    const app = new Hono();
    dshPlugin.registerRoutes(app, () => makeClient({ chatCompletion }));

    const nullMsgRes = await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon", messages: [null] }),
    });
    expect(nullMsgRes.status).toBe(400);
    expect((await nullMsgRes.json()).error.code).toBe("invalid_messages");
    expect(chatCompletion).not.toHaveBeenCalled();

    const badModelRes = await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "unknown-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(badModelRes.status).toBe(400);
    expect(await badModelRes.json()).toEqual({
      error: {
        type: "invalid_request_error",
        code: "model_not_supported",
        param: "model",
        message: "The requested model is not supported.",
      },
    });
  });

  it("does not overwrite estimated inputTokens with zero placeholder usage chunks during ChatCompletions SSE", async () => {
    const encoder = new TextEncoder();
    const sse =
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}],"usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0}}\n\n';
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
    app.use("*", createRequestLogger((entry) => logged.push(entry as unknown as Record<string, unknown>)));
    dshPlugin.registerRoutes(app, () => makeClient({ chatCompletionStream }));

    const res = await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        messages: [{ role: "user", content: "hello world test prompt" }],
      }),
    });
    expect(res.status).toBe(200);
    await res.text();
    const latest = logged[logged.length - 1];
    expect(typeof latest?.inputTokens).toBe("number");
    expect((latest?.inputTokens as number) > 0).toBe(true);
  });

  it("compresses large inline images and retries on 413 for /dsh/v1/chat/completions", async () => {
    const bigUrl = "data:image/png;base64," + "A".repeat(1_200_000);
    const smallUrl = "data:image/jpeg;base64," + "B".repeat(50_000);
    const compressor = vi.fn().mockReturnValue(smallUrl);
    const chatCompletion = vi
      .fn()
      .mockRejectedValueOnce(new CopilotUpstreamError("Copilot API error (413)", 413, "Request Entity Too Large"))
      .mockResolvedValueOnce({
        id: "c-413-ok",
        object: "chat.completion",
        created: 1,
        model: "gemini-4-neon",
        choices: [{ index: 0, message: { role: "assistant", content: "recovered" }, finish_reason: "stop" }],
      });

    const app = new Hono();
    registerDshRoutes(app, () => makeClient({ chatCompletion }), {
      compressInlineImage: compressor,
    });

    const res = await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image_url", image_url: { url: bigUrl } },
            ],
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect((await res.json()).choices[0].message.content).toBe("recovered");
    expect(compressor).toHaveBeenCalled();
    // First attempt used proactively compressed image; second attempt omitted it after 413
    expect(chatCompletion).toHaveBeenCalledTimes(2);
    expect(chatCompletion.mock.calls[0]?.[0].messages[0].content[1].image_url.url).toBe(smallUrl);
    expect(chatCompletion.mock.calls[1]?.[0].messages[0].content[1]).toEqual({
      type: "text",
      text: "[Earlier image omitted to stay within upstream request size limit]",
    });
  });

  it("recovers once from unverifiable encrypted_content history on /dsh/v1/responses and stabilizes shifting item IDs", async () => {
    const encoder = new TextEncoder();
    const shiftingSse =
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[]}}\n\n' +
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"rs_shifted","type":"reasoning","summary":[]}}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","sequence_number":2,"response":{"id":"resp_ok","output":[{"id":"rs_shifted_2","type":"reasoning","encrypted_content":"enc_ok"}],"usage":{"input_tokens":12,"output_tokens":5}}}\n\n';

    mockFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: () =>
          Promise.resolve(
            '{"error":{"message":"The encrypted content for item rs_foreign could not be verified. Reason: Encrypted content could not be decrypted or parsed.","code":"invalid_request_body"}}',
          ),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(shiftingSse));
            controller.close();
          },
        }),
      });

    const app = new Hono();
    dshPlugin.registerRoutes(app, () => makeClient());

    const res = await app.request("/dsh/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6.2-sol",
        stream: true,
        input: [
          { role: "user", content: "hi" },
          { id: "rs_foreign", type: "reasoning", encrypted_content: "bad_cipher", summary: [] },
          { id: "msg_old", type: "message", role: "assistant", content: [{ type: "output_text", text: "hey" }] },
          { role: "user", content: "continue" },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const sseText = await res.text();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(retryBody.input.some((i: { type?: string }) => i.type === "reasoning")).toBe(false);
    expect(retryBody.input[1]).not.toHaveProperty("id");
    // All output_index 0 IDs must be stabilized to the first observed ID ("rs_1")
    expect(sseText).toContain('"id":"rs_1"');
    expect(sseText).not.toContain('"rs_shifted"');
    expect(sseText).not.toContain('"rs_shifted_2"');
  });

  it("validates ?endpoint, caches /dsh/v1/models with ?refresh=1 bypass, falls back on 404, and returns reasoning_efforts", async () => {
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 404, text: () => Promise.resolve("not found") })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            data: [
              {
                id: "gpt-6.2-sol",
                name: "GPT-6.2 Sol",
                supported_endpoints: ["/responses"],
                capabilities: {
                  type: "chat",
                  supports: { reasoning_effort: ["low", "medium", "high", "xhigh", "max"] },
                  limits: { max_prompt_tokens: 1050000, max_output_tokens: 128000 },
                },
              },
            ],
          }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: [] }),
      });

    const app = new Hono();
    registerDshRoutes(app, () => makeClient(), { modelsCacheTtlMs: 30_000 });

    const badFilter = await app.request("/dsh/v1/models?endpoint=bogus");
    expect(badFilter.status).toBe(400);
    expect((await badFilter.json()).error.code).toBe("invalid_endpoint");

    const first = await app.request("/dsh/v1/models");
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.data[0].reasoning_efforts).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[1][0]).toBe("https://api.githubcopilot.com/models");

    // Second call uses cache (no extra fetch)
    const cached = await app.request("/dsh/v1/models?endpoint=responses");
    expect(cached.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // ?refresh=1 bypasses cache
    const refreshed = await app.request("/dsh/v1/models?refresh=1");
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()).data).toHaveLength(0);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("rejects non-object JSON payloads (null, array, primitive) with 400 instead of 500", async () => {
    const app = new Hono();
    dshPlugin.registerRoutes(app, () => makeClient());

    for (const ep of ["/dsh/v1/chat/completions", "/dsh/v1/responses"]) {
      for (const raw of ["null", "[]", '"str"', "42"]) {
        const res = await app.request(ep, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: raw,
        });
        expect(res.status).toBe(400);
        expect((await res.json()).error.code).toBe("invalid_json_object");
      }
    }
  });

  it("isolates individual caller aborts from concurrent /dsh/v1/models waiters", async () => {
    let resolveFetch!: (val: unknown) => void;
    mockFetch.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );

    const app = new Hono();
    registerDshRoutes(app, () => makeClient(), { modelsCacheTtlMs: 30_000 });

    const ac1 = new AbortController();
    const p1 = app.request(
      new Request("http://localhost/dsh/v1/models", { signal: ac1.signal }),
    );
    const p2 = app.request(new Request("http://localhost/dsh/v1/models"));

    // Abort caller 1 while upstream fetch is still pending
    await Promise.resolve();
    ac1.abort();

    resolveFetch({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ data: [{ id: "gpt-6.2-sol", supported_endpoints: ["/responses"] }] }),
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(502);
    expect(r2.status).toBe(200);
    expect((await r2.json()).data.map((m: { id: string }) => m.id)).toEqual(["gpt-6.2-sol"]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("logs cachedTokens and reasoningTokens on both /dsh/v1/chat/completions and /dsh/v1/responses", async () => {
    const encoder = new TextEncoder();
    const chatSse =
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5771,"completion_tokens":36,"reasoning_tokens":18,"prompt_tokens_details":{"cached_tokens":3714}}}\n\n' +
      "data: [DONE]\n\n";
    const chatCompletionStream = vi.fn().mockResolvedValue({
      body: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode(chatSse));
          c.close();
        },
      }),
    } as unknown as Response);

    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          id: "resp_cache",
          output: [],
          usage: {
            input_tokens: 5080,
            output_tokens: 30,
            input_tokens_details: { cached_tokens: 5063 },
            output_tokens_details: { reasoning_tokens: 22 },
          },
        }),
    });

    const logged: Array<Record<string, unknown>> = [];
    const app = new Hono();
    app.use("*", createRequestLogger((entry) => logged.push(entry as unknown as Record<string, unknown>)));
    dshPlugin.registerRoutes(app, () => makeClient({ chatCompletionStream }));

    const rChat = await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(rChat.status).toBe(200);
    await rChat.text();
    const chatLog = logged[logged.length - 1];
    expect(chatLog).toMatchObject({
      inputTokens: 5771,
      outputTokens: 36,
      cachedTokens: 3714,
      reasoningTokens: 18,
    });

    const rResp = await app.request("/dsh/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", stream: false, input: "hi" }),
    });
    expect(rResp.status).toBe(200);
    const respLog = logged[logged.length - 1];
    expect(respLog).toMatchObject({
      inputTokens: 5080,
      outputTokens: 30,
      cachedTokens: 5063,
      reasoningTokens: 22,
    });
  });

  it("demotes mid-conversation system/developer messages to user for Gemini on /dsh/v1/chat/completions while preserving leading system prompts and non-Gemini roles", async () => {
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "c_mid",
      object: "chat.completion",
      created: 1,
      model: "gemini-4-neon",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    });

    const app = new Hono();
    dshPlugin.registerRoutes(app, () => makeClient({ chatCompletion }));

    const messages = [
      { role: "system", content: "Base system prompt" },
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi" },
      { role: "system", content: "<system-reminder>Time: 12:30</system-reminder>" },
      { role: "developer", content: "<system-reminder>Skill loaded</system-reminder>" },
      { role: "user", content: "Continue" },
    ];

    const resGem = await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon", stream: false, messages }),
    });
    expect(resGem.status).toBe(200);
    const sentGem = chatCompletion.mock.calls[0]?.[0];
    expect(sentGem.messages.map((m: { role: string }) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
      "user",
      "user",
    ]);
    expect(sentGem.messages[3].content).toBe("<system-reminder>Time: 12:30</system-reminder>");
    expect(sentGem.messages[4].content).toBe("<system-reminder>Skill loaded</system-reminder>");

    // Non-Gemini models keep mid-conversation system/developer messages untouched
    const resOther = await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o", stream: false, messages }),
    });
    expect(resOther.status).toBe(200);
    const sentOther = chatCompletion.mock.calls[1]?.[0];
    expect(sentOther.messages.map((m: { role: string }) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "system",
      "developer",
      "user",
    ]);
  });

  it("sends deterministic session-sticky VScode-SessionId across turns on both /dsh/v1/responses and /dsh/v1/chat/completions", async () => {
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "c_sess",
      object: "chat.completion",
      created: 1,
      model: "gemini-4-neon",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    });
    mockFetch
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ id: "r1", output: [] }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ id: "r2", output: [] }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ id: "r3", output: [] }) });

    const app = new Hono();
    dshPlugin.registerRoutes(app, () => makeClient({ chatCompletion }));

    // /dsh/v1/responses: same session-id / prompt_cache_key -> identical sticky UUID; different key -> distinct UUID
    await app.request("/dsh/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json", "session-id": "sess-alpha" },
      body: JSON.stringify({ model: "gpt-6.2-sol", stream: false, prompt_cache_key: "sess-alpha", input: "Turn 1" }),
    });
    await app.request("/dsh/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json", "session-id": "sess-alpha" },
      body: JSON.stringify({ model: "gpt-6.2-sol", stream: false, input: "Turn 2" }),
    });
    await app.request("/dsh/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json", "session-id": "sess-beta" },
      body: JSON.stringify({ model: "gpt-6.2-sol", stream: false, prompt_cache_key: "sess-beta", input: "Other session" }),
    });

    const respSid1 = mockFetch.mock.calls[0]?.[1]?.headers?.["VScode-SessionId"];
    const respSid2 = mockFetch.mock.calls[1]?.[1]?.headers?.["VScode-SessionId"];
    const respSid3 = mockFetch.mock.calls[2]?.[1]?.headers?.["VScode-SessionId"];
    expect(respSid1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(respSid1).toBe(respSid2);
    expect(respSid1).not.toBe(respSid3);

    // /dsh/v1/chat/completions: fallback conversation fingerprint stays stable across turns without explicit key
    await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [
          { role: "system", content: "You are DSH." },
          { role: "user", content: "Fix bug #123" },
        ],
      }),
    });
    await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [
          { role: "system", content: "You are DSH." },
          { role: "user", content: "Fix bug #123" },
          { role: "assistant", content: "Looking into it." },
          { role: "user", content: "Run tests now." },
        ],
      }),
    });
    await app.request("/dsh/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        messages: [
          { role: "system", content: "You are DSH." },
          { role: "user", content: "Completely different task #999" },
        ],
      }),
    });

    const chatSid1 = chatCompletion.mock.calls[0]?.[1]?.headers?.["VScode-SessionId"];
    const chatSid2 = chatCompletion.mock.calls[1]?.[1]?.headers?.["VScode-SessionId"];
    const chatSid3 = chatCompletion.mock.calls[2]?.[1]?.headers?.["VScode-SessionId"];
    expect(chatSid1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(chatSid1).toBe(chatSid2);
    expect(chatSid1).not.toBe(chatSid3);
  });
});
