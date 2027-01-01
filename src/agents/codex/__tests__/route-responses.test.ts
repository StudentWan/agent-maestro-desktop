import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { registerResponsesRoute } from "../routes/responses";
import { createRequestLogger } from "../../../proxy/middleware/request-logger";
import { CopilotUpstreamError } from "../../../copilot/upstream-error";
import type { CopilotResponsesClient } from "../responses-client";

function makeClient(overrides: Partial<{
  createResponse: ReturnType<typeof vi.fn>;
  createResponseStream: ReturnType<typeof vi.fn>;
}>): CopilotResponsesClient {
  return {
    createResponse: overrides.createResponse ?? vi.fn(),
    createResponseStream: overrides.createResponseStream ?? vi.fn(),
  } as unknown as CopilotResponsesClient;
}

describe("codex responses route", () => {
  it("returns 401 when no client is wired up", async () => {
    const app = new Hono();
    registerResponsesRoute(app, () => null);

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", input: "hi" }),
    });

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error.type).toBe("authentication_error");
  });

  it("returns 400 on invalid JSON", async () => {
    const app = new Hono();
    registerResponsesRoute(app, () => makeClient({}));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json{",
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe("invalid_json");
  });

  it("rejects previous_response_id with HTTP 400 (stateless proxy)", async () => {
    const app = new Hono();
    const createResponse = vi.fn();
    registerResponsesRoute(app, () => makeClient({ createResponse }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.5",
        input: "hi",
        previous_response_id: "resp_old",
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe("unsupported_parameter");
    expect(body.error.param).toBe("previous_response_id");
    // Crucially: we must NOT have made an upstream call.
    expect(createResponse).not.toHaveBeenCalled();
  });

  it("forwards a non-streaming request to the responses client and returns its JSON unchanged", async () => {
    const app = new Hono();
    const createResponse = vi.fn().mockResolvedValue({
      id: "resp_xyz",
      object: "response",
      output: [],
      usage: { input_tokens: 12, output_tokens: 5 },
    });
    registerResponsesRoute(app, () => makeClient({ createResponse }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.5",
        input: [{ role: "user", content: "hi" }],
        reasoning: { effort: "high" },
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe("resp_xyz");
    // Body forwarded verbatim (our shape preserved, no ChatCompletions
    // translation happened).
    expect(createResponse).toHaveBeenCalledTimes(1);
    const forwarded = createResponse.mock.calls[0][0];
    expect(forwarded.model).toBe("gpt-5.5");
    expect(forwarded.input).toEqual([{ role: "user", content: "hi" }]);
    expect(forwarded.reasoning).toEqual({ effort: "high" });
  });

  it("forwards a streaming request and pipes the SSE body through unchanged", async () => {
    const app = new Hono();
    const upstreamSse =
      `event: response.created\ndata: {"type":"response.created","sequence_number":0}\n\n` +
      `event: response.completed\ndata: {"type":"response.completed","sequence_number":1}\n\n`;

    const upstream = {
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(upstreamSse));
          controller.close();
        },
      }),
    } as unknown as Response;

    const createResponseStream = vi.fn().mockResolvedValue({ response: upstream });
    registerResponsesRoute(app, () => makeClient({ createResponseStream }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.5",
        input: "hi",
        stream: true,
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    const text = await res.text();
    // Verbatim pass-through: the bytes the upstream emitted are exactly what
    // Codex CLI receives. No converter rewriting.
    expect(text).toBe(upstreamSse);
    expect(createResponseStream).toHaveBeenCalledTimes(1);
  });

  it("keeps streamed and completed messages and tool calls on the same item IDs", async () => {
    const message = {
      type: "message",
      role: "assistant",
      phase: "commentary",
      status: "completed",
      content: [{ type: "output_text", text: "正在检查。" }],
      internal_chat_message_metadata_passthrough: "opaque-metadata",
    };
    const tool = {
      type: "function_call",
      name: "diagnostic_noop",
      call_id: "call_original",
      arguments: "{}",
      status: "completed",
    };
    const events = [
      {
        type: "response.created",
        response: { id: "resp_original", output: [] },
      },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: {
          ...message,
          id: "message_first",
          content: [],
          status: "in_progress",
        },
      },
      {
        type: "response.output_text.delta",
        output_index: 0,
        content_index: 0,
        item_id: "message_delta",
        delta: "正在检查。",
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { ...message, id: "message_done" },
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: {
          ...tool,
          id: "tool_first",
          arguments: "",
          status: "in_progress",
        },
      },
      {
        type: "response.function_call_arguments.delta",
        output_index: 1,
        item_id: "tool_delta",
        delta: "{}",
      },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: { ...tool, id: "tool_done" },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_original",
          output: [
            { ...message, id: "message_final" },
            { ...tool, id: "tool_final" },
          ],
          usage: { input_tokens: 12, output_tokens: 5 },
        },
      },
    ].map((event, sequence_number) => ({ ...event, sequence_number }));
    const bytes = new TextEncoder().encode(
      events
        .map(
          (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join(""),
    );
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < bytes.length; offset += 7) {
            controller.enqueue(bytes.slice(offset, offset + 7));
          }
          controller.close();
        },
      }),
    );
    const app = new Hono();
    const createResponseStream = vi.fn().mockResolvedValue({ response: upstream });
    registerResponsesRoute(app, () => makeClient({ createResponseStream }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-astra",
        input: "test",
        stream: true,
      }),
    });
    const actual = (await res.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));

    expect(actual[2].item_id).toBe("message_first");
    expect(actual[3].item).toEqual({ ...message, id: "message_first" });
    expect(actual[5].item_id).toBe("tool_first");
    expect(actual[6].item).toEqual({ ...tool, id: "tool_first" });
    expect(actual[7].response).toEqual({
      id: "resp_original",
      output: [
        { ...message, id: "message_first" },
        { ...tool, id: "tool_first" },
      ],
      usage: { input_tokens: 12, output_tokens: 5 },
    });
    expect(actual.map((event) => event.sequence_number)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ]);
    expect(actual[2].delta).toBe("正在检查。");
    expect(createResponseStream).toHaveBeenCalledTimes(1);
  });

  it("emits a synthetic response.failed SSE event when the upstream throws mid-stream setup", async () => {
    const app = new Hono();
    const createResponseStream = vi
      .fn()
      .mockRejectedValue(new Error("Copilot Responses API stream error (400): boom"));
    registerResponsesRoute(app, () => makeClient({ createResponseStream }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.5",
        input: "hi",
        stream: true,
      }),
    });

    // We hand the failure back as SSE so Codex CLI's parser surfaces a
    // useful message instead of "stream disconnected before completion".
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: response.created");
    expect(text).toContain("event: response.failed");
    expect(text).toContain("server_error");
    expect(text).toContain("boom");
  });

  it("surfaces upstream response body on the request log entry when copilot returns non-200", async () => {
    const logCallback = vi.fn();
    const upstreamBody = '{"error":{"code":"upstream_unavailable"}}';
    const createResponse = vi
      .fn()
      .mockRejectedValue(
        new CopilotUpstreamError(
          "Copilot Responses API error (502)",
          502,
          upstreamBody,
        ),
      );

    const app = new Hono();
    app.use("*", createRequestLogger(logCallback));
    registerResponsesRoute(app, () => makeClient({ createResponse }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.5",
        input: "hi",
      }),
    });

    expect(res.status).toBe(502);
    expect(logCallback).toHaveBeenCalledTimes(1);
    const entry = logCallback.mock.calls[0][0];
    expect(entry.upstreamError).toEqual({ status: 502, body: upstreamBody });
    expect(entry.error).toContain("Copilot Responses API error (502)");
  });

  it("maps upstream HTTP 413 to a streaming response.failed with context_length_exceeded", async () => {
    const app = new Hono();
    const createResponseStream = vi
      .fn()
      .mockRejectedValue(
        new CopilotUpstreamError(
          "Copilot Responses API stream error (413)",
          413,
          "<html>Payload too large</html>",
        ),
      );
    registerResponsesRoute(app, () => makeClient({ createResponseStream }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", input: "hi", stream: true }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("event: response.failed");
    expect(text).toContain("context_length_exceeded");
    // Must NOT mention server_error — that's the old generic code Codex
    // doesn't react to.
    expect(text).not.toMatch(/"code"\s*:\s*"server_error"/);
  });

  it("maps body-pattern context-length errors to context_length_exceeded (non-413 status)", async () => {
    const app = new Hono();
    const createResponse = vi
      .fn()
      .mockRejectedValue(
        new CopilotUpstreamError(
          "Copilot Responses API error (400)",
          400,
          '{"error":{"message":"This model\\u0027s maximum context length is 128000 tokens. Your messages resulted in 200000 tokens."}}',
        ),
      );
    registerResponsesRoute(app, () => makeClient({ createResponse }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", input: "hi" }),
    });

    // Non-stream uses 200 + status:incomplete so Codex's non-stream client
    // treats it as a clean compaction signal.
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("incomplete");
    expect(body.incomplete_details).toEqual({
      reason: "context_length_exceeded",
    });
    expect(body.error?.code).toBe("context_length_exceeded");
  });

  it("leaves non-context upstream errors as server_error / 502", async () => {
    const app = new Hono();
    const createResponseStream = vi
      .fn()
      .mockRejectedValue(
        new CopilotUpstreamError(
          "Copilot Responses API stream error (500)",
          500,
          "internal server error",
        ),
      );
    registerResponsesRoute(app, () => makeClient({ createResponseStream }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", input: "hi", stream: true }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"code":"server_error"');
    expect(text).not.toContain("context_length_exceeded");
  });

  it("routes non-Responses models (e.g. gemini-4-hydrogen, grok-4.7) via ChatCompletions converter", async () => {
    const app = new Hono();
    const createResponse = vi.fn();
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1700000000,
      model: "gemini-4-hydrogen",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hello from Gemini!" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    });

    registerResponsesRoute(app, () => ({
      responses: makeClient({ createResponse }),
      chat: { chatCompletion, chatCompletionStream: vi.fn() },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-hydrogen",
        input: "hi",
      }),
    });

    expect(res.status).toBe(200);
    expect(createResponse).not.toHaveBeenCalled();
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(body.object).toBe("response");
    expect(body.model).toBe("gemini-4-hydrogen");
    expect(body.output[0].content[0].text).toBe("Hello from Gemini!");
    expect(body.usage).toEqual({
      input_tokens: 10,
      output_tokens: 4,
      total_tokens: 14,
    });
  });

  it("falls back to ChatCompletions when /responses rejects a model with unsupported_api_for_model", async () => {
    const app = new Hono();
    const createResponse = vi.fn().mockRejectedValue(
      new CopilotUpstreamError(
        "Copilot Responses API error (400)",
        400,
        '{"error":{"code":"unsupported_api_for_model","message":"Model is not accessible via the /responses endpoint"}}',
      ),
    );
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "chatcmpl-fallback",
      object: "chat.completion",
      created: 1700000000,
      model: "gpt-5-legacy-chat-only",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Fallback worked" },
          finish_reason: "stop",
        },
      ],
    });

    registerResponsesRoute(app, () => ({
      responses: makeClient({ createResponse }),
      chat: { chatCompletion, chatCompletionStream: vi.fn() },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5-legacy-chat-only",
        input: "hi",
      }),
    });

    expect(res.status).toBe(200);
    expect(createResponse).toHaveBeenCalledTimes(1);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(body.output[0].content[0].text).toBe("Fallback worked");
  });

  it("does NOT fall back to ChatCompletions on upstream_request_rejected (surfaces error directly)", async () => {
    const app = new Hono();
    const createResponse = vi.fn().mockRejectedValue(
      new CopilotUpstreamError(
        "Copilot Responses API error (400)",
        400,
        '{"error":{"message":"The model provider rejected the request.","code":"upstream_request_rejected"}}',
      ),
    );
    const chatCompletion = vi.fn();

    registerResponsesRoute(app, () => ({
      responses: makeClient({ createResponse }),
      chat: { chatCompletion, chatCompletionStream: vi.fn() },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5-rejected",
        input: "hi",
      }),
    });

    expect(res.status).toBe(502);
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  it("applies the local Gemini summary setting on each Codex request without changing upstream input", async () => {
    const chatCompletionStream = vi.fn().mockImplementation(async () => {
      const chunks = [
        { choices: [{ delta: { reasoning_text: "summary from upstream" } }] },
        { choices: [{ delta: { content: "answer" } }] },
        {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_lookup",
                function: { name: "lookup", arguments: "{}" },
              }],
            },
            finish_reason: "tool_calls",
          }],
          usage: { completion_tokens: 6, completion_tokens_details: { reasoning_tokens: 4 } },
        },
      ];
      return new Response(
        chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
      );
    });
    let showGeminiReasoning: boolean | undefined;
    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
      showGeminiReasoning,
    }));
    async function getEvents(model: string) {
      const res = await app.request("/codex/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model, input: "hi", stream: true, reasoning: { effort: "high" },
        }),
      });
      expect(res.status).toBe(200);
      return (await res.text()).split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)));
    }

    const defaultEvents = await getEvents("gemini-4-hydrogen");
    showGeminiReasoning = false;
    const hiddenEvents = await getEvents("gemini-4-hydrogen");
    const otherModelEvents = await getEvents("mai-code-1.1-flash");
    showGeminiReasoning = true;
    const enabledEvents = await getEvents("gemini-4-hydrogen");

    for (const events of [defaultEvents, otherModelEvents, enabledEvents]) {
      expect(events).toContainEqual(expect.objectContaining({
        type: "response.reasoning_summary_text.delta", delta: "summary from upstream",
      }));
    }
    expect(JSON.stringify(hiddenEvents)).not.toContain("summary from upstream");
    expect(hiddenEvents.map((event) => event.type).join(" ")).not.toContain("reasoning");
    const completed = hiddenEvents.find((event) => event.type === "response.completed");
    expect(completed?.response.output).toMatchObject([
      { type: "message", content: [{ type: "output_text", text: "answer" }] },
      { type: "function_call", call_id: "call_lookup", name: "lookup", arguments: "{}" },
    ]);
    expect(completed?.response.usage.output_tokens_details.reasoning_tokens).toBe(4);
    expect(chatCompletionStream.mock.calls[1]?.[0]).toEqual(chatCompletionStream.mock.calls[0]?.[0]);
  });

  it("retries streaming ChatCompletions without forcing tool_choice=required for Gemini when first attempt emits an empty completion", async () => {
    const emptyStream = new Response(
      new TextEncoder().encode(
        'data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n' +
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":800,"total_tokens":900}}\n\n' +
          "data: [DONE]\n\n",
      ),
    );
    const workingStream = new Response(
      new TextEncoder().encode(
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"exec_command","arguments":"{\\"cmd\\":\\"ls\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
          "data: [DONE]\n\n",
      ),
    );

    const chatCompletionStream = vi
      .fn()
      .mockResolvedValueOnce(emptyStream)
      .mockResolvedValueOnce(workingStream);

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-hydrogen",
        input: "check permissions",
        stream: true,
        tools: [{ type: "function", name: "exec_command" }],
      }),
    });

    const text = await res.text();
    expect(res.status).toBe(200);
    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
    expect(chatCompletionStream.mock.calls[1][0].tool_choice).toBeUndefined();
    expect(text).toContain("event: response.completed");
    expect(text).toContain("exec_command");
    expect(text).not.toContain("event: response.failed");
  });

  it("strips reasoning_effort and retries when ChatCompletions rejects reasoning_effort with HTTP 400", async () => {
    const { fetchAvailableCodexModels, resetCodexModelRoutingCache } = await import("../models");
    resetCodexModelRoutingCache();
    const fetchSpy = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: () =>
        Promise.resolve(
          JSON.stringify({
            data: [
              {
                id: "gemini-4-hydrogen",
                name: "Gemini 4 Hydrogen",
                supported_endpoints: ["/chat/completions"],
                capabilities: { type: "chat", supports: { reasoning_effort: ["low", "high"] } },
              },
            ],
          }),
        ),
    });
    const origFetch = globalThis.fetch;
    vi.stubGlobal("fetch", fetchSpy);
    await fetchAvailableCodexModels({
      getTokenBundle: vi.fn().mockResolvedValue({
        token: "jwt",
        expiresAt: Math.floor(Date.now() / 1000) + 1800,
        baseUrl: "https://api.individual.githubcopilot.com",
      }),
    } as never);
    vi.stubGlobal("fetch", origFetch);

    const chatCompletion = vi
      .fn()
      .mockRejectedValueOnce(
        new CopilotUpstreamError(
          "Copilot API error (400)",
          400,
          '{"error":{"message":"Unsupported parameter: reasoning_effort"}}',
        ),
      )
      .mockResolvedValueOnce({
        id: "chatcmpl-no-effort",
        object: "chat.completion",
        created: 1700000000,
        model: "gemini-4-hydrogen",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Recovered without reasoning_effort" },
            finish_reason: "stop",
          },
        ],
      });

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion, chatCompletionStream: vi.fn() },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-hydrogen",
        input: "hi",
        reasoning: { effort: "high" },
      }),
    });

    expect(res.status).toBe(200);
    expect(chatCompletion).toHaveBeenCalledTimes(2);
    expect(chatCompletion.mock.calls[0][0].reasoning_effort).toBe("high");
    expect(chatCompletion.mock.calls[1][0]).not.toHaveProperty("reasoning_effort");
    const body = await res.json();
    expect(body.output[0].content[0].text).toBe("Recovered without reasoning_effort");
    resetCodexModelRoutingCache();
  });

  it("handles Codex App threads with call_id-less function_call_output when routed to Gemini ChatCompletions", async () => {
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "chatcmpl-gemini-tabs",
      object: "chat.completion",
      created: 1700000000,
      model: "gemini-4-hydrogen",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Processed thread cleanly" },
          finish_reason: "stop",
        },
      ],
    });

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion, chatCompletionStream: vi.fn() },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-hydrogen",
        input: [
          { role: "user", content: "hello" },
          {
            type: "function_call_output",
            id: "fco_browser_tabs",
            name: "browser_tabs",
            namespace: "agent",
            output: '{"tabs":[]}',
          },
          {
            type: "function_call",
            call_id: "call_ok",
            name: "exec_command",
            arguments: '{"cmd":"pwd"}',
          },
          {
            type: "function_call_output",
            call_id: "call_ok",
            output: "/repo",
          },
          { role: "user", content: "continue" },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    const forwardedMessages = chatCompletion.mock.calls[0][0].messages;
    for (const msg of forwardedMessages) {
      if (msg.role === "tool") {
        expect(typeof msg.tool_call_id).toBe("string");
        expect(msg.tool_call_id.length).toBeGreaterThan(0);
      }
    }
    expect(forwardedMessages).toContainEqual({
      role: "user",
      content: '[Tool output: agent/browser_tabs]\n{"tabs":[]}',
    });
  });

  it("marks deterministic upstream HTTP 400 stream failures as invalid_request_error instead of server_error", async () => {
    const app = new Hono();
    const chatCompletionStream = vi
      .fn()
      .mockRejectedValue(
        new CopilotUpstreamError(
          "Copilot API stream error (400): bad tool format",
          400,
          '{"error":{"message":"Tool call ID is required","code":"invalid_tool_call_format"}}',
        ),
      );

    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-hydrogen",
        input: "hi",
        stream: true,
      }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("event: response.failed");
    expect(text).toContain('"code":"invalid_request_error"');
    expect(text).not.toContain('"code":"server_error"');
  });

  it("streams Gemini reasoning deltas immediately before tool_calls arrive instead of buffering until tool call start", async () => {
    const encoder = new TextEncoder();
    let releaseToolCall!: () => void;
    const toolCallGate = new Promise<void>((resolve) => {
      releaseToolCall = resolve;
    });

    const upstreamStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n',
          ),
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_text: "**Investigating**\n\nChecking logs" }, finish_reason: null }] })}\n\n`,
          ),
        );
        await toolCallGate;
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"exec_command","arguments":"{\\"cmd\\":\\"ls\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
          ),
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });

    const chatCompletionStream = vi.fn().mockResolvedValue(new Response(upstreamStream));
    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
      showGeminiReasoning: true,
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: "inspect repo",
        stream: true,
        tools: [{ type: "function", name: "exec_command" }],
      }),
    });

    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // Read until we observe the reasoning delta while tool_calls are still blocked.
    let beforeToolCallText = "";
    while (!beforeToolCallText.includes('"type":"response.reasoning_summary_text.delta"')) {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      beforeToolCallText += decoder.decode(value, { stream: true });
    }

    expect(beforeToolCallText).toContain("**Investigating**");
    expect(beforeToolCallText).not.toContain('"type":"function_call"');

    // Now unblock tool_calls and drain the rest of the stream.
    releaseToolCall();
    let fullText = beforeToolCallText;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      fullText += decoder.decode(value, { stream: true });
    }

    const events = fullText
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));

    expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, idx) => idx));
    expect(events.filter((e) => e.type === "response.created")).toHaveLength(1);
    expect(events.filter((e) => e.type === "response.completed")).toHaveLength(1);
    const completed = events.find((e) => e.type === "response.completed");
    expect(completed.response.output).toMatchObject([
      { type: "reasoning", summary: [{ type: "summary_text", text: "**Investigating**\n\nChecking logs" }] },
      { type: "function_call", call_id: "call_1", name: "exec_command" },
    ]);
  });

  it("recovers seamlessly on the same SSE stream when live-streamed reasoning ends without text or tool calls", async () => {
    const reasoningOnlyStream = new Response(
      new TextEncoder().encode(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_text: "**Thinking**\n\nRetrying" }, finish_reason: null }] })}\n\n` +
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"error"}]}\n\n' +
          "data: [DONE]\n\n",
      ),
    );
    const workingStream = new Response(
      new TextEncoder().encode(
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_2","type":"function","function":{"name":"exec_command","arguments":"{\\"cmd\\":\\"git status\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
          "data: [DONE]\n\n",
      ),
    );

    const chatCompletionStream = vi
      .fn()
      .mockResolvedValueOnce(reasoningOnlyStream)
      .mockResolvedValueOnce(workingStream);

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
      showGeminiReasoning: true,
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: "check git status",
        stream: true,
        tools: [{ type: "function", name: "exec_command" }],
      }),
    });

    expect(res.status).toBe(200);
    const events = (await res.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));

    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
    expect(chatCompletionStream.mock.calls[1][0].tool_choice).toBeUndefined();
    expect(events.filter((e) => e.type === "response.created")).toHaveLength(1);
    expect(events.filter((e) => e.type === "response.failed")).toHaveLength(0);
    expect(events.filter((e) => e.type === "response.completed")).toHaveLength(1);
    expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, idx) => idx));

    const itemAddedIndices = events
      .filter((e) => e.type === "response.output_item.added")
      .map((e) => e.output_index);
    expect(itemAddedIndices).toEqual([0, 1]);

    const completed = events.find((e) => e.type === "response.completed");
    expect(completed.response.output).toMatchObject([
      { type: "reasoning", summary: [{ type: "summary_text", text: "**Thinking**\n\nRetrying" }] },
      { type: "function_call", call_id: "call_2", name: "exec_command" },
    ]);
  });

  it("emits a single response.failed when live-streamed reasoning fails on attempt 1 and retry connection throws", async () => {
    const reasoningOnlyStream = new Response(
      new TextEncoder().encode(
        'data: {"choices":[{"index":0,"delta":{"reasoning_text":"partial thought"},"finish_reason":null}]}\n\n' +
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"error"}]}\n\n' +
          "data: [DONE]\n\n",
      ),
    );

    const chatCompletionStream = vi
      .fn()
      .mockResolvedValueOnce(reasoningOnlyStream)
      .mockRejectedValueOnce(new Error("transient connect failure"));

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
      showGeminiReasoning: true,
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: "check status",
        stream: true,
        tools: [{ type: "function", name: "exec_command" }],
      }),
    });

    expect(res.status).toBe(200);
    const events = (await res.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));

    expect(events.filter((e) => e.type === "response.created")).toHaveLength(1);
    expect(events.filter((e) => e.type === "response.failed")).toHaveLength(1);
    expect(events.filter((e) => e.type === "response.completed")).toHaveLength(0);
    expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, idx) => idx));
    const failed = events.find((e) => e.type === "response.failed");
    expect(failed.response.output).toMatchObject([
      { type: "reasoning", summary: [{ type: "summary_text", text: "partial thought" }] },
    ]);
  });

  it("emits response.failed cleanly when an unstreamed empty attempt is followed by a failed retry connection", async () => {
    const emptyStream = new Response(
      new TextEncoder().encode(
        'data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n' +
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":800,"total_tokens":900}}\n\n' +
          "data: [DONE]\n\n",
      ),
    );

    const chatCompletionStream = vi
      .fn()
      .mockResolvedValueOnce(emptyStream)
      .mockRejectedValueOnce(new Error("connect failed"));

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: "check status",
        stream: true,
        tools: [{ type: "function", name: "exec_command" }],
      }),
    });

    expect(res.status).toBe(200);
    const events = (await res.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));

    expect(events.filter((e) => e.type === "response.created")).toHaveLength(1);
    expect(events.filter((e) => e.type === "response.failed")).toHaveLength(1);
    expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, idx) => idx));
  });

  it("emits exactly one response.failed with monotonic sequence_number when all live-reasoning attempts fail empty", async () => {
    const makeReasoningOnly = (text: string) =>
      new Response(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_text: text }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "error" }] })}\n\n` +
            "data: [DONE]\n\n",
        ),
      );

    const chatCompletionStream = vi
      .fn()
      .mockResolvedValueOnce(makeReasoningOnly("attempt 1 thought"))
      .mockResolvedValueOnce(makeReasoningOnly("attempt 2 thought"));

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
      showGeminiReasoning: true,
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: "check status",
        stream: true,
        tools: [{ type: "function", name: "exec_command" }],
      }),
    });

    expect(res.status).toBe(200);
    const events = (await res.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));

    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
    expect(events.filter((e) => e.type === "response.created")).toHaveLength(1);
    expect(events.filter((e) => e.type === "response.failed")).toHaveLength(1);
    expect(events.filter((e) => e.type === "response.completed")).toHaveLength(0);
    expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, idx) => idx));
    const failed = events.find((e) => e.type === "response.failed");
    expect(failed.response.output).toMatchObject([
      { type: "reasoning", summary: [{ type: "summary_text", text: "attempt 1 thought" }] },
      { type: "reasoning", summary: [{ type: "summary_text", text: "attempt 2 thought" }] },
    ]);
  });

  it("flattens MCP namespace tools for Gemini ChatCompletions and restores namespace + name in streamed function_call events", async () => {
    const chunk = {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_ch_1",
                type: "function",
                function: {
                  name: "mcp__agent_channel__channel_status",
                  arguments: "{}",
                },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    };
    const chatCompletionStream = vi.fn().mockResolvedValue(
      new Response(
        new TextEncoder().encode(
          "data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n",
        ),
      ),
    );

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: "check agent-channel status",
        stream: true,
        tools: [
          { type: "function", name: "exec_command", description: "run cmd" },
          {
            type: "namespace",
            name: "mcp__agent_channel",
            tools: [
              {
                type: "function",
                name: "channel_status",
                description: "Inspect channel status",
                parameters: { type: "object", properties: {} },
              },
            ],
          },
          {
            type: "namespace",
            name: "mcp__node_repl",
            tools: [{ type: "function", name: "js", description: "node js" }],
          },
          {
            type: "namespace",
            name: "mcp__cua_repl",
            tools: [{ type: "function", name: "js", description: "cua js" }],
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
    const forwardedTools = chatCompletionStream.mock.calls[0][0].tools;
    expect(
      forwardedTools.map((t: { function: { name: string } }) => t.function.name),
    ).toEqual([
      "exec_command",
      "mcp__agent_channel__channel_status",
      "mcp__node_repl__js",
      "mcp__cua_repl__js",
    ]);

    const events = (await res.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));

    const added = events.find((e) => e.type === "response.output_item.added");
    const done = events.find((e) => e.type === "response.output_item.done");
    const completed = events.find((e) => e.type === "response.completed");
    expect(added?.item).toMatchObject({
      type: "function_call",
      call_id: "call_ch_1",
      name: "channel_status",
      namespace: "mcp__agent_channel",
    });
    expect(done?.item).toMatchObject({
      type: "function_call",
      call_id: "call_ch_1",
      name: "channel_status",
      namespace: "mcp__agent_channel",
      arguments: "{}",
    });
    expect(completed?.response.output[0]).toMatchObject({
      type: "function_call",
      call_id: "call_ch_1",
      name: "channel_status",
      namespace: "mcp__agent_channel",
      arguments: "{}",
    });
  });

  it("restores namespace + name in non-streaming Gemini ChatCompletions responses", async () => {
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "chatcmpl-ns",
      object: "chat.completion",
      created: 1700000000,
      model: "gemini-4-neon",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_js_1",
                type: "function",
                function: { name: "mcp__node_repl__js", arguments: '{"code":"1+1"}' },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    });

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion, chatCompletionStream: vi.fn() },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: "eval 1+1",
        stream: false,
        tools: [
          {
            type: "namespace",
            name: "mcp__node_repl",
            tools: [{ type: "function", name: "js", description: "node js" }],
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.output[0]).toMatchObject({
      type: "function_call",
      call_id: "call_js_1",
      name: "js",
      namespace: "mcp__node_repl",
      arguments: '{"code":"1+1"}',
    });
  });

  it("restores namespace + name in streamed native /responses events for non-OpenAI models (e.g. mai-code-2-flash)", async () => {
    const { fetchAvailableCodexModels, resetCodexModelRoutingCache } = await import("../models");
    resetCodexModelRoutingCache();
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              data: [
                {
                  id: "mai-code-2-flash",
                  name: "MAI Code 2 Flash",
                  supported_endpoints: ["/responses"],
                  capabilities: { type: "chat" },
                },
              ],
            }),
          ),
      }),
    );
    await fetchAvailableCodexModels({
      getTokenBundle: vi.fn().mockResolvedValue({
        token: "jwt",
        expiresAt: Math.floor(Date.now() / 1000) + 1800,
        baseUrl: "https://api.individual.githubcopilot.com",
      }),
    } as never);
    vi.stubGlobal("fetch", origFetch);

    const upstreamEvents = [
      { type: "response.created", response: { id: "resp_m", output: [] } },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: {
          id: "fc_1",
          type: "function_call",
          call_id: "call_m1",
          name: "mcp__agent_channel__channel_status",
          arguments: "",
          status: "in_progress",
        },
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          id: "fc_2",
          type: "function_call",
          call_id: "call_m1",
          name: "mcp__agent_channel__channel_status",
          arguments: "{}",
          status: "completed",
        },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_m",
          output: [
            {
              id: "fc_3",
              type: "function_call",
              call_id: "call_m1",
              name: "mcp__agent_channel__channel_status",
              arguments: "{}",
              status: "completed",
            },
          ],
        },
      },
    ];
    const upstreamSse = upstreamEvents
      .map((ev, i) => "event: " + ev.type + "\ndata: " + JSON.stringify({ ...ev, sequence_number: i }) + "\n\n")
      .join("");
    const { flattenResponsesTools } = await import("../converter/tool-converter");
    const { mapping: toolNameMapping } = flattenResponsesTools([
      {
        type: "namespace",
        name: "mcp__agent_channel",
        tools: [{ type: "function", name: "channel_status", parameters: {} }],
      },
    ]);
    const createResponseStream = vi.fn().mockResolvedValue({
      response: new Response(new TextEncoder().encode(upstreamSse)),
      toolNameMapping,
    });

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({ createResponseStream }),
      chat: { chatCompletion: vi.fn(), chatCompletionStream: vi.fn() },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "mai-code-2-flash",
        input: "check status",
        stream: true,
        tools: [
          {
            type: "namespace",
            name: "mcp__agent_channel",
            tools: [{ type: "function", name: "channel_status", parameters: {} }],
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const events = (await res.text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)));
    expect(events[1].item).toMatchObject({
      id: "fc_1",
      name: "channel_status",
      namespace: "mcp__agent_channel",
    });
    expect(events[2].item).toMatchObject({
      id: "fc_1",
      name: "channel_status",
      namespace: "mcp__agent_channel",
    });
    expect(events[3].response.output[0]).toMatchObject({
      id: "fc_1",
      name: "channel_status",
      namespace: "mcp__agent_channel",
    });
    resetCodexModelRoutingCache();
  });

  it("retries seamlessly when Gemini streams reasoning followed by a lone newline and recovers with a real text answer", async () => {
    const { fetchAvailableCodexModels, resetCodexModelRoutingCache } = await import("../models");
    resetCodexModelRoutingCache();
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              data: [
                {
                  id: "gemini-4-neon",
                  name: "Gemini 4 Neon",
                  supported_endpoints: ["/chat/completions"],
                  capabilities: { type: "chat", supports: { reasoning_effort: ["low", "medium", "high"] } },
                },
              ],
            }),
          ),
      }),
    );
    await fetchAvailableCodexModels({
      getTokenBundle: vi.fn().mockResolvedValue({
        token: "jwt",
        expiresAt: Math.floor(Date.now() / 1000) + 1800,
        baseUrl: "https://api.individual.githubcopilot.com",
      }),
    } as never);
    vi.stubGlobal("fetch", origFetch);

    try {
      const whitespaceOnlyStream = new Response(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_text: "**Reviewing**\n\nReady to answer." }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "\n" }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 180000, completion_tokens: 3200, total_tokens: 183200 } })}\n\n` +
            "data: [DONE]\n\n",
        ),
      );
      const recoveredAnswerStream = new Response(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Here is the complete answer." }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 180000, completion_tokens: 120, total_tokens: 180120 } })}\n\n` +
            "data: [DONE]\n\n",
        ),
      );

      const chatCompletionStream = vi
        .fn()
        .mockResolvedValueOnce(whitespaceOnlyStream)
        .mockResolvedValueOnce(recoveredAnswerStream);

      const app = new Hono();
      registerResponsesRoute(app, () => ({
        responses: makeClient({}),
        chat: { chatCompletion: vi.fn(), chatCompletionStream },
        showGeminiReasoning: true,
      }));

      const res = await app.request("/codex/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-neon",
          input: "explain why FastAPI does this",
          stream: true,
          reasoning: { effort: "xhigh" },
          tools: [{ type: "function", name: "exec_command" }],
        }),
      });

      expect(res.status).toBe(200);
      const events = (await res.text())
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)));

      expect(chatCompletionStream).toHaveBeenCalledTimes(2);
      // Attempt 1 uses mapped effort ("high"); Attempt 2 downgrades to "low"
      // without forcing tool_choice="required" so final text answers succeed.
      expect(chatCompletionStream.mock.calls[0][0].reasoning_effort).toBe("high");
      expect(chatCompletionStream.mock.calls[1][0].reasoning_effort).toBe("low");
      expect(chatCompletionStream.mock.calls[1][0].tool_choice).toBeUndefined();

      expect(events.filter((e) => e.type === "response.created")).toHaveLength(1);
      expect(events.filter((e) => e.type === "response.failed")).toHaveLength(0);
      expect(events.filter((e) => e.type === "response.completed")).toHaveLength(1);
      expect(events.map((e) => e.sequence_number)).toEqual(events.map((_, idx) => idx));

      const completed = events.find((e) => e.type === "response.completed");
      expect(completed.response.output).toMatchObject([
        { type: "reasoning", summary: [{ type: "summary_text", text: "**Reviewing**\n\nReady to answer." }] },
        { type: "message", content: [{ type: "output_text", text: "Here is the complete answer." }] },
      ]);
    } finally {
      resetCodexModelRoutingCache();
    }
  });

  it("retries non-streaming ChatCompletions when Gemini returns whitespace-only content", async () => {
    const { fetchAvailableCodexModels, resetCodexModelRoutingCache } = await import("../models");
    resetCodexModelRoutingCache();
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              data: [
                {
                  id: "gemini-4-neon",
                  name: "Gemini 4 Neon",
                  supported_endpoints: ["/chat/completions"],
                  capabilities: { type: "chat", supports: { reasoning_effort: ["low", "high"] } },
                },
              ],
            }),
          ),
      }),
    );
    await fetchAvailableCodexModels({
      getTokenBundle: vi.fn().mockResolvedValue({
        token: "jwt",
        expiresAt: Math.floor(Date.now() / 1000) + 1800,
        baseUrl: "https://api.individual.githubcopilot.com",
      }),
    } as never);
    vi.stubGlobal("fetch", origFetch);

    try {
      const chatCompletion = vi
        .fn()
        .mockResolvedValueOnce({
          id: "chatcmpl-ws",
          object: "chat.completion",
          created: 1700000000,
          model: "gemini-4-neon",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "\n" },
              finish_reason: "stop",
            },
          ],
        })
        .mockResolvedValueOnce({
          id: "chatcmpl-ok",
          object: "chat.completion",
          created: 1700000001,
          model: "gemini-4-neon",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Recovered answer" },
              finish_reason: "stop",
            },
          ],
        });

      const app = new Hono();
      registerResponsesRoute(app, () => ({
        responses: makeClient({}),
        chat: { chatCompletion, chatCompletionStream: vi.fn() },
      }));

      const res = await app.request("/codex/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-neon",
          input: "answer me",
          stream: false,
          reasoning: { effort: "high" },
        }),
      });

      expect(res.status).toBe(200);
      expect(chatCompletion).toHaveBeenCalledTimes(2);
      const body = await res.json();
      expect(body.output).toMatchObject([
        { type: "message", content: [{ type: "output_text", text: "Recovered answer" }] },
      ]);
    } finally {
      resetCodexModelRoutingCache();
    }
  });

  it("retries without reasoning_effort when low effort is already set and the model returns whitespace-only content", async () => {
    const { fetchAvailableCodexModels, resetCodexModelRoutingCache } = await import("../models");
    resetCodexModelRoutingCache();
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              data: [
                {
                  id: "gemini-4-neon",
                  name: "Gemini 4 Neon",
                  supported_endpoints: ["/chat/completions"],
                  capabilities: { type: "chat", supports: { reasoning_effort: ["low", "high"] } },
                },
              ],
            }),
          ),
      }),
    );
    await fetchAvailableCodexModels({
      getTokenBundle: vi.fn().mockResolvedValue({
        token: "jwt",
        expiresAt: Math.floor(Date.now() / 1000) + 1800,
        baseUrl: "https://api.individual.githubcopilot.com",
      }),
    } as never);
    vi.stubGlobal("fetch", origFetch);

    try {
      const whitespaceOnlyStream = new Response(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_text: "thought" }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "\n" }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n",
        ),
      );
      const recoveredStream = new Response(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Final explanation." }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n",
        ),
      );

      const chatCompletionStream = vi
        .fn()
        .mockResolvedValueOnce(whitespaceOnlyStream)
        .mockResolvedValueOnce(recoveredStream);

      const app = new Hono();
      registerResponsesRoute(app, () => ({
        responses: makeClient({}),
        chat: { chatCompletion: vi.fn(), chatCompletionStream },
        showGeminiReasoning: true,
      }));

      const res = await app.request("/codex/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-neon",
          input: "answer me",
          stream: true,
          reasoning: { effort: "low" },
          tools: [{ type: "function", name: "exec_command" }],
        }),
      });

      expect(res.status).toBe(200);
      const events = (await res.text())
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)));

      expect(chatCompletionStream).toHaveBeenCalledTimes(2);
      expect(chatCompletionStream.mock.calls[0][0].reasoning_effort).toBe("low");
      expect(chatCompletionStream.mock.calls[1][0]).not.toHaveProperty("reasoning_effort");
      expect(chatCompletionStream.mock.calls[1][0].tool_choice).toBeUndefined();
      const completed = events.find((e) => e.type === "response.completed");
      expect(completed.response.output).toMatchObject([
        { type: "reasoning", summary: [{ type: "summary_text", text: "thought" }] },
        { type: "message", content: [{ type: "output_text", text: "Final explanation." }] },
      ]);
    } finally {
      resetCodexModelRoutingCache();
    }
  });
  it("never forces tool_choice=required on Gemini fallback attempts (downgrades to low, then strips reasoning_effort)", async () => {
    const { fetchAvailableCodexModels, resetCodexModelRoutingCache } = await import("../models");
    resetCodexModelRoutingCache();
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              data: [
                {
                  id: "gemini-4-neon",
                  name: "Gemini 4 Neon",
                  supported_endpoints: ["/chat/completions"],
                  capabilities: { type: "chat", supports: { reasoning_effort: ["low", "medium", "high"] } },
                },
              ],
            }),
          ),
      }),
    );
    await fetchAvailableCodexModels({
      getTokenBundle: vi.fn().mockResolvedValue({
        token: "jwt",
        expiresAt: Math.floor(Date.now() / 1000) + 1800,
        baseUrl: "https://api.individual.githubcopilot.com",
      }),
    } as never);
    vi.stubGlobal("fetch", origFetch);

    try {
      const makeErrorReasoningStream = (thought: string) =>
        new Response(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_text: thought }, finish_reason: null }] })}\n\n` +
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "error" }] })}\n\n` +
              "data: [DONE]\n\n",
          ),
        );
      const recoveredTextStream = new Response(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "All commands completed." }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
            "data: [DONE]\n\n",
        ),
      );

      const chatCompletionStream = vi
        .fn()
        .mockResolvedValueOnce(makeErrorReasoningStream("attempt 1"))
        .mockResolvedValueOnce(makeErrorReasoningStream("attempt 2"))
        .mockResolvedValueOnce(recoveredTextStream);

      const app = new Hono();
      registerResponsesRoute(app, () => ({
        responses: makeClient({}),
        chat: { chatCompletion: vi.fn(), chatCompletionStream },
        showGeminiReasoning: true,
      }));

      const res = await app.request("/codex/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-neon",
          input: "summarize the completed deployment",
          stream: true,
          reasoning: { effort: "medium" },
          tools: [{ type: "function", name: "exec_command" }],
        }),
      });

      expect(res.status).toBe(200);
      const text = await res.text();
      expect(chatCompletionStream).toHaveBeenCalledTimes(3);
      expect(chatCompletionStream.mock.calls[0][0].reasoning_effort).toBe("medium");
      expect(chatCompletionStream.mock.calls[1][0].reasoning_effort).toBe("low");
      expect(chatCompletionStream.mock.calls[2][0]).not.toHaveProperty("reasoning_effort");
      for (const call of chatCompletionStream.mock.calls) {
        expect(call[0].tool_choice).toBeUndefined();
      }
      expect(text).toContain("event: response.completed");
      expect(text).toContain("All commands completed.");
      expect(text).not.toContain("event: response.failed");
    } finally {
      resetCodexModelRoutingCache();
    }
  });

  it("retains tool_choice=required fallback for non-Gemini ChatCompletions models", async () => {
    const emptyStream = new Response(
      new TextEncoder().encode(
        'data: {"choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n' +
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
          "data: [DONE]\n\n",
      ),
    );
    const workingStream = new Response(
      new TextEncoder().encode(
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_g1","type":"function","function":{"name":"exec_command","arguments":"{\\"cmd\\":\\"ls\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n' +
          "data: [DONE]\n\n",
      ),
    );

    const chatCompletionStream = vi
      .fn()
      .mockResolvedValueOnce(emptyStream)
      .mockResolvedValueOnce(workingStream);

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "grok-4.7",
        input: "check permissions",
        stream: true,
        tools: [{ type: "function", name: "exec_command" }],
      }),
    });

    const text = await res.text();
    expect(res.status).toBe(200);
    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
    expect(chatCompletionStream.mock.calls[1][0].tool_choice).toBe("required");
    expect(text).toContain("event: response.completed");
  });

  it("routes openai/* models to the OpenAI passthrough client (streaming and non-streaming), preserves response headers, and gates behind toggle", async () => {
    const upstreamSse =
      `event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_oa"}}\n\n` +
      `event: response.completed\ndata: {"type":"response.completed","sequence_number":1,"response":{"id":"resp_oa","status":"completed","usage":{"input_tokens":20,"output_tokens":7}}}\n\n`;

    const copilotResponses = makeClient({});
    const copilotChat = { chatCompletion: vi.fn(), chatCompletionStream: vi.fn() };
    const openaiCreateStream = vi.fn().mockResolvedValue(
      new Response(new TextEncoder().encode(upstreamSse), {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-codex-turn-state": "sticky-turn-1",
          "x-request-id": "req_oa_1",
        },
      }),
    );
    const openaiCreate = vi.fn().mockResolvedValue({
      id: "resp_oa_json",
      status: "completed",
      output: [],
      usage: { input_tokens: 15, output_tokens: 6 },
    });

    let passthroughEnabled = false;
    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: copilotResponses,
      chat: copilotChat,
      openai: {
        createResponse: openaiCreate,
        createResponseStream: openaiCreateStream,
      },
      isOpenAIPassthroughEnabled: () => passthroughEnabled,
    }));

    // Regression #1: disabled toggle MUST fail fast with 403 and NEVER call OpenAI or Copilot.
    const blockedRes = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6.3-astra", input: "hello", stream: true }),
    });
    expect(blockedRes.status).toBe(403);
    expect((await blockedRes.json()).error.code).toBe("openai_passthrough_disabled");
    expect(openaiCreateStream).not.toHaveBeenCalled();
    expect(copilotResponses.createResponseStream).not.toHaveBeenCalled();

    // Enable toggle: streaming preserves x-codex-turn-state & x-request-id.
    passthroughEnabled = true;
    const streamRes = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer chatgpt-token",
        "chatgpt-account-id": "acct-1",
      },
      body: JSON.stringify({
        model: "openai/gpt-6.3-astra",
        input: "hello",
        stream: true,
      }),
    });

    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("Content-Type")).toContain("text/event-stream");
    expect(streamRes.headers.get("x-codex-turn-state")).toBe("sticky-turn-1");
    expect(streamRes.headers.get("x-request-id")).toBe("req_oa_1");
    expect(await streamRes.text()).toBe(upstreamSse);
    expect(openaiCreateStream).toHaveBeenCalledTimes(1);
    const forwardedHeaders = openaiCreateStream.mock.calls[0][1] as Headers;
    expect(forwardedHeaders.get("authorization")).toBe("Bearer chatgpt-token");
    expect(forwardedHeaders.get("chatgpt-account-id")).toBe("acct-1");
    expect(copilotResponses.createResponseStream).not.toHaveBeenCalled();
    expect(copilotChat.chatCompletionStream).not.toHaveBeenCalled();

    const nonStreamRes = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-6.3-astra",
        input: "hello",
        stream: false,
      }),
    });

    expect(nonStreamRes.status).toBe(200);
    expect(await nonStreamRes.json()).toMatchObject({ id: "resp_oa_json" });
    expect(openaiCreate).toHaveBeenCalledTimes(1);
    expect(copilotResponses.createResponse).not.toHaveBeenCalled();
  });

  it("propagates HTTP 401 and 429 + Retry-After verbatim for OpenAI passthrough instead of wrapping in 200 SSE", async () => {
    const { OpenAIPassthroughError } = await import("../openai-passthrough");
    const logged: Array<{ status: number; error?: string; upstreamError?: { status: number; body: string } }> = [];

    const openaiCreateStream = vi
      .fn()
      .mockRejectedValueOnce(
        new OpenAIPassthroughError({
          status: 401,
          errorType: "authentication_error",
          errorCode: "token_expired",
          safeMessage: "Access token expired",
        }),
      )
      .mockRejectedValueOnce(
        new OpenAIPassthroughError({
          status: 429,
          errorType: "rate_limit_error",
          errorCode: "rate_limit_exceeded",
          safeMessage: "Rate limit exceeded",
          responseHeaders: { "retry-after": "30", "x-request-id": "req_429" },
        }),
      );

    const app = new Hono();
    app.use("*", createRequestLogger((entry) => logged.push(entry)));
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      openai: {
        createResponse: vi.fn(),
        createResponseStream: openaiCreateStream,
      },
      isOpenAIPassthroughEnabled: () => true,
    }));

    // 401 must be HTTP 401 (so Codex refreshes OAuth token), never 200 SSE.
    const res401 = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6.3-astra", input: "hi", stream: true }),
    });
    expect(res401.status).toBe(401);
    expect(await res401.json()).toEqual({
      error: {
        type: "authentication_error",
        code: "token_expired",
        message: "Access token expired",
      },
    });

    // 429 must be HTTP 429 + Retry-After preserved.
    const res429 = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6.3-astra", input: "hi", stream: true }),
    });
    expect(res429.status).toBe(429);
    expect(res429.headers.get("retry-after")).toBe("30");
    expect(res429.headers.get("x-request-id")).toBe("req_429");
    expect(logged.map((l) => l.status)).toEqual([401, 429]);
  });

  it("rejects encrypted compaction items explicitly on Gemini ChatCompletions instead of silently dropping history", async () => {
    const app = new Hono();
    const chatCompletion = vi.fn();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion, chatCompletionStream: vi.fn() },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: [
          { type: "compaction", encrypted_content: "opaque-ciphertext" },
          { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
        ],
        stream: false,
      }),
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("incompatible_encrypted_compaction");
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  it("updates request-logger with final stream usage and emits cleanly delimited response.failed on mid-stream error", async () => {
    const logged: Array<{
      id: string;
      status: number;
      inputTokens?: number;
      outputTokens?: number;
      error?: string;
    }> = [];

    const sseSuccess =
      `event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_usage"}}\n\n` +
      `event: response.completed\ndata: {"type":"response.completed","sequence_number":1,"response":{"id":"resp_usage","status":"completed","usage":{"input_tokens":35,"output_tokens":15}}}\n\n`;

    let pullCount = 0;
    const brokenStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount++;
        if (pullCount === 1) {
          controller.enqueue(
            new TextEncoder().encode(
              `event: response.created\ndata: {"type":"response.created","sequence_number":2,"response":{"id":"resp_cut"}}\n\n` +
                `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial`,
            ),
          );
          return;
        }
        controller.error(new Error("socket reset"));
      },
    });

    const openaiCreateStream = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(new TextEncoder().encode(sseSuccess), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(brokenStream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      );

    const app = new Hono();
    app.use("*", createRequestLogger((entry) => logged.push(entry)));
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      openai: {
        createResponse: vi.fn(),
        createResponseStream: openaiCreateStream,
      },
      isOpenAIPassthroughEnabled: () => true,
    }));

    const okRes = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6.3-astra", input: "hi", stream: true }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe(sseSuccess);

    const okUpdates = logged.filter((e) => e.id === logged[0].id);
    const okFinal = okUpdates[okUpdates.length - 1];
    expect(okFinal.inputTokens).toBe(35);
    expect(okFinal.outputTokens).toBe(15);

    const failRes = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-6.3-astra", input: "hi", stream: true }),
    });
    expect(failRes.status).toBe(200);
    const failBody = await failRes.text();
    // Must separate from the unterminated preceding frame with a blank line.
    expect(failBody).toContain("\n\nevent: response.failed\ndata: ");
    expect(failBody).toContain(`"sequence_number":3`);
    expect(failBody).toContain(`"id":"resp_cut"`);
    expect(failBody).toContain(`"code":"upstream_stream_interrupted"`);

    const lastLog = logged[logged.length - 1];
    expect(lastLog.error).toBe("OpenAI upstream stream interrupted before completion");
  });

  it("rejects legacy models at /codex/v1/responses by default and allows them when allowLegacyModels is enabled", async () => {
    const createResponse = vi.fn();
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "chatcmpl-legacy",
      object: "chat.completion",
      created: 1700000000,
      model: "gpt-4o",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Legacy ok" },
          finish_reason: "stop",
        },
      ],
    });
    const openaiCreate = vi.fn();
    let allowLegacy = false;

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({ createResponse }),
      chat: { chatCompletion, chatCompletionStream: vi.fn() },
      openai: { createResponse: openaiCreate, createResponseStream: vi.fn() },
      isOpenAIPassthroughEnabled: () => true,
      allowLegacyModels: () => allowLegacy,
    }));

    const blockedCopilot = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o", input: "hi", stream: false }),
    });
    expect(blockedCopilot.status).toBe(400);
    expect((await blockedCopilot.json()).error.code).toBe("legacy_model_disabled");
    expect(chatCompletion).not.toHaveBeenCalled();

    const blockedOpenai = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-4.1-2025-04-14", input: "hi", stream: false }),
    });
    expect(blockedOpenai.status).toBe(400);
    expect((await blockedOpenai.json()).error.code).toBe("legacy_model_disabled");
    expect(openaiCreate).not.toHaveBeenCalled();

    allowLegacy = true;
    const allowedRes = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o", input: "hi", stream: false }),
    });
    expect(allowedRes.status).toBe(200);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  it("proactively prunes oldest inline images before forwarding when request exceeds safe byte budget", async () => {
    const bigPng = "data:image/png;base64," + "A".repeat(1_600_000);
    const recentPng = "data:image/png;base64," + "B".repeat(1_000_000);
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "chatcmpl-pruned",
      object: "chat.completion",
      created: 1700000000,
      model: "gemini-4-neon",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Slides look good." },
          finish_reason: "stop",
        },
      ],
    });

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion, chatCompletionStream: vi.fn() },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        input: [
          { type: "function_call", call_id: "c1", name: "view_image", arguments: "{}" },
          {
            type: "function_call_output",
            call_id: "c1",
            output: [{ type: "input_image", image_url: bigPng }],
          },
          { type: "function_call", call_id: "c2", name: "view_image", arguments: "{}" },
          {
            type: "function_call_output",
            call_id: "c2",
            output: [{ type: "input_image", image_url: bigPng }],
          },
          { type: "function_call", call_id: "c3", name: "view_image", arguments: "{}" },
          {
            type: "function_call_output",
            call_id: "c3",
            output: [{ type: "input_image", image_url: bigPng }],
          },
          { type: "function_call", call_id: "c4", name: "view_image", arguments: "{}" },
          {
            type: "function_call_output",
            call_id: "c4",
            output: [{ type: "input_image", image_url: recentPng }],
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    const sent = chatCompletion.mock.calls[0][0];
    const serialized = JSON.stringify(sent);
    // Oldest image(s) pruned to stay under the 4.5 MB budget, while the newest image is kept.
    expect(serialized.length).toBeLessThanOrEqual(4_500_000);
    expect(serialized).toContain(recentPng);
    expect(serialized).toContain("Earlier image omitted");
  });

  it("retries once without remaining inline images when upstream still returns HTTP 413", async () => {
    const mediumPng = "data:image/png;base64," + "C".repeat(200_000);
    const chatCompletionStream = vi
      .fn()
      .mockRejectedValueOnce(
        new CopilotUpstreamError("Copilot API stream error (413)", 413, "Request Entity Too Large"),
      )
      .mockResolvedValueOnce(
        new Response(
          new TextEncoder().encode(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Recovered after 413" }, finish_reason: null }] })}\n\n` +
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
              "data: [DONE]\n\n",
          ),
        ),
      );

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: true,
        input: [
          {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "Check this screenshot" },
              { type: "input_image", image_url: mediumPng },
            ],
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Recovered after 413");
    expect(text).not.toContain("context_length_exceeded");
    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(chatCompletionStream.mock.calls[0][0])).toContain(mediumPng);
    expect(JSON.stringify(chatCompletionStream.mock.calls[1][0])).not.toContain(mediumPng);
    expect(JSON.stringify(chatCompletionStream.mock.calls[1][0])).toContain("Earlier image omitted");
  });

  it("compresses a single >4.5MB inline PNG before pruning so the model still receives the image", async () => {
    const hugePng = "data:image/png;base64," + "A".repeat(5_800_000);
    const compactJpg = "data:image/jpeg;base64," + "B".repeat(500_000);
    const compressInlineImage = vi.fn().mockReturnValue(compactJpg);
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "chatcmpl-compressed",
      object: "chat.completion",
      created: 1700000000,
      model: "gemini-4-neon",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "I can see the widget placement clearly." },
          finish_reason: "stop",
        },
      ],
    });

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion, chatCompletionStream: vi.fn() },
      compressInlineImage,
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        stream: false,
        input: [
          {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "Check this screenshot" },
              { type: "input_image", image_url: hugePng },
            ],
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    expect(compressInlineImage).toHaveBeenCalledTimes(1);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    const sent = JSON.stringify(chatCompletion.mock.calls[0][0]);
    expect(sent).toContain(compactJpg);
    expect(sent).not.toContain(hugePng);
    expect(sent).not.toContain("Earlier image omitted");
  });

  it("propagates client AbortSignal to native /responses and ChatCompletions streams", async () => {
    const createResponseStream = vi.fn().mockImplementation(async (_body, opts?: { signal?: AbortSignal }) => {
      expect(opts?.signal).toBeInstanceOf(AbortSignal);
      const encoder = new TextEncoder();
      return {
        response: {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'event: response.completed\ndata: {"type":"response.completed","sequence_number":0,"response":{"id":"resp_1","usage":{"input_tokens":42,"output_tokens":9}}}\n\n',
                ),
              );
              controller.close();
            },
          }),
        } as unknown as Response,
      };
    });

    const logged: Array<Record<string, unknown>> = [];
    const app = new Hono();
    app.use("*", createRequestLogger((entry) => logged.push(entry as unknown as Record<string, unknown>)));
    registerResponsesRoute(app, () => makeClient({ createResponseStream }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", input: "hi", stream: true }),
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(createResponseStream).toHaveBeenCalledTimes(1);
    const latest = logged[logged.length - 1];
    expect(latest?.inputTokens).toBe(42);
    expect(latest?.outputTokens).toBe(9);
  });

  it("emits response.failed when native /responses stream errors mid-stream", async () => {
    const encoder = new TextEncoder();
    let readCount = 0;
    const upstream = {
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          readCount++;
          if (readCount === 1) {
            controller.enqueue(
              encoder.encode(
                'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_mid"}}\n\n',
              ),
            );
          } else {
            controller.error(new Error("socket closed"));
          }
        },
      }),
    } as unknown as Response;

    const createResponseStream = vi.fn().mockResolvedValue({ response: upstream });
    const app = new Hono();
    registerResponsesRoute(app, () => makeClient({ createResponseStream }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", input: "hi", stream: true }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"type":"response.failed"');
    expect(text).toContain('"code":"upstream_stream_interrupted"');
    expect(text).toContain('"id":"resp_mid"');
  });

  it("does NOT misclassify plain max_tokens parameter validation errors as context_length_exceeded", async () => {
    const app = new Hono();
    const createResponse = vi.fn().mockRejectedValue(
      new CopilotUpstreamError(
        "Copilot Responses API error (400)",
        400,
        '{"error":{"message":"Invalid value for max_tokens: must be >= 1","code":"invalid_value"}}',
      ),
    );
    registerResponsesRoute(app, () => makeClient({ createResponse }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", input: "hi" }),
    });
    expect(res.status).toBe(502);
  });

  it("still classifies explicit 'max_tokens exceeded' errors as context_length_exceeded", async () => {
    const app = new Hono();
    const createResponse = vi.fn().mockRejectedValue(
      new CopilotUpstreamError(
        "Copilot Responses API error (400)",
        400,
        '{"error":{"message":"Request max_tokens exceeded for this model"}}',
      ),
    );
    registerResponsesRoute(app, () => makeClient({ createResponse }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", input: "hi" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("incomplete");
    expect(body.error?.code).toBe("context_length_exceeded");
  });

  it("strips stream_options and retries when ChatCompletions rejects stream_options with HTTP 400", async () => {
    const encoder = new TextEncoder();
    const chatCompletionStream = vi
      .fn()
      .mockRejectedValueOnce(
        new CopilotUpstreamError(
          "Copilot API stream error (400)",
          400,
          '{"error":{"message":"Unrecognized parameter: stream_options"}}',
        ),
      )
      .mockResolvedValueOnce({
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"index":0,"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
              ),
            );
            controller.close();
          },
        }),
      } as unknown as Response);

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon", input: "hi", stream: true }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"delta":"recovered"');
    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
    expect(chatCompletionStream.mock.calls[0]?.[0]).toHaveProperty("stream_options");
    expect(chatCompletionStream.mock.calls[1]?.[0]).not.toHaveProperty("stream_options");
  });

  it("returns 400 for non-object JSON bodies and missing model instead of 500/502", async () => {
    const app = new Hono();
    registerResponsesRoute(app, () => makeClient({}));

    for (const raw of ["null", "[]", "123", JSON.stringify({ input: "hi" }), JSON.stringify({ model: "  ", input: "hi" })]) {
      const res = await app.request("/codex/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: raw,
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error?.type).toBe("invalid_request_error");
    }
  });

  it("returns 400 invalid_input when input is missing or neither string nor array", async () => {
    const app = new Hono();
    registerResponsesRoute(app, () => makeClient({}));

    for (const payload of [
      { model: "gemini-4-neon" },
      { model: "gemini-4-neon", input: { role: "user", content: "hi" } },
      { model: "gpt-6.2-sol", input: 42 },
    ]) {
      const res = await app.request("/codex/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error?.code).toBe("invalid_input");
    }
  });

  it("sends X-Initiator=agent on ChatCompletions for tool-output turns even with multimodal view_image outputs", async () => {
    const chatCompletion = vi.fn().mockResolvedValue({
      id: "cmpl_img",
      object: "chat.completion",
      created: 1700000000,
      model: "gemini-4-neon",
      choices: [{ index: 0, message: { role: "assistant", content: "Saw image" }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 120,
        total_tokens: 1120,
        reasoning_tokens: 80,
        prompt_tokens_details: { cached_tokens: 750 },
      },
    });
    const logged: Array<Record<string, unknown>> = [];
    const app = new Hono();
    app.use("*", createRequestLogger((entry) => logged.push(entry as unknown as Record<string, unknown>)));
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion, chatCompletionStream: vi.fn() },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: [
          { role: "user", content: "inspect screenshot" },
          { type: "function_call", call_id: "call_img", name: "view_image", arguments: "{}" },
          {
            type: "function_call_output",
            call_id: "call_img",
            output: [{ type: "input_image", image_url: "https://example.com/a.png" }],
          },
        ],
        stream: false,
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.usage?.output_tokens_details?.reasoning_tokens).toBe(80);
    expect(chatCompletion.mock.calls[0]?.[1]?.headers?.["X-Initiator"]).toBe("agent");
    expect(logged[logged.length - 1]).toMatchObject({
      inputTokens: 1000,
      outputTokens: 120,
      cachedTokens: 750,
      reasoningTokens: 80,
    });
  });

  it("logs cachedTokens and reasoningTokens on streaming native /responses and ChatCompletions routes", async () => {
    const encoder = new TextEncoder();
    const createResponseStream = vi.fn().mockResolvedValue({
      response: {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'event: response.completed\ndata: {"type":"response.completed","sequence_number":0,"response":{"id":"resp_log","usage":{"input_tokens":5000,"output_tokens":90,"input_tokens_details":{"cached_tokens":4500},"output_tokens_details":{"reasoning_tokens":60}}}}\n\n',
              ),
            );
            controller.close();
          },
        }),
      } as unknown as Response,
    });

    const chatCompletionStream = vi.fn().mockResolvedValue({
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"index":0,"delta":{"reasoning_text":"think"},"finish_reason":null}]}\n\n' +
                'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2000,"completion_tokens":50,"total_tokens":2050,"reasoning_tokens":35,"prompt_tokens_details":{"cached_tokens":1600}}}\n\n' +
                'data: [DONE]\n\n',
            ),
          );
          controller.close();
        },
      }),
    } as unknown as Response);

    const logged: Array<Record<string, unknown>> = [];
    const app = new Hono();
    app.use("*", createRequestLogger((entry) => logged.push(entry as unknown as Record<string, unknown>)));
    registerResponsesRoute(app, () => ({
      responses: makeClient({ createResponseStream }),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
    }));

    const r1 = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.2-sol", input: "hi", stream: true }),
    });
    expect(r1.status).toBe(200);
    await r1.text();
    expect(logged[logged.length - 1]).toMatchObject({
      inputTokens: 5000,
      outputTokens: 90,
      cachedTokens: 4500,
      reasoningTokens: 60,
    });

    const r2 = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon", input: "hi", stream: true }),
    });
    expect(r2.status).toBe(200);
    await r2.text();
    expect(logged[logged.length - 1]).toMatchObject({
      inputTokens: 2000,
      outputTokens: 50,
      cachedTokens: 1600,
      reasoningTokens: 35,
    });
  });

  it("does not trigger empty-completion retry when Gemini hits finish_reason=length during reasoning", async () => {
    const encoder = new TextEncoder();
    const chatCompletionStream = vi.fn().mockResolvedValue({
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"index":0,"delta":{"reasoning_text":"budget exhausted"},"finish_reason":null}]}\n\n' +
                'data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":100,"completion_tokens":16,"total_tokens":116,"reasoning_tokens":16}}\n\n' +
                'data: [DONE]\n\n',
            ),
          );
          controller.close();
        },
      }),
    } as unknown as Response);

    const app = new Hono();
    registerResponsesRoute(app, () => ({
      responses: makeClient({}),
      chat: { chatCompletion: vi.fn(), chatCompletionStream },
    }));

    const res = await app.request("/codex/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-4-neon", input: "write essay", max_output_tokens: 16, stream: true }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
    expect(text).toContain('"type":"response.incomplete"');
    expect(text).toContain('"reason":"max_output_tokens"');
    expect(text).not.toContain('"type":"response.failed"');
  });
});
