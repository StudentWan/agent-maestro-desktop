import { describe, expect, it } from "vitest";
import {
  createResponsesStreamState,
  createResponsesStreamTransformer,
} from "../converter/stream-transformer";
import { flattenResponsesTools } from "../converter/tool-converter";
import type { ResponsesStreamEvent } from "../converter/types";

/**
 * Build a Copilot-style SSE byte stream out of a list of `data: <json>`
 * payloads, terminated with `data: [DONE]`. Mirrors what the Copilot
 * `chat/completions` stream looks like on the wire.
 */
function buildCopilotSSE(payloads: unknown[]): Uint8Array {
  const lines = payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`);
  lines.push("data: [DONE]\n\n");
  return new TextEncoder().encode(lines.join(""));
}

/**
 * Push a single byte chunk through the transformer and collect every
 * Responses event it emits, parsed back into objects.
 */
async function runTransformer(
  bytes: Uint8Array,
  emitReasoning = true,
): Promise<ResponsesStreamEvent[]> {
  const transformer = createResponsesStreamTransformer("gpt-5", { emitReasoning });
  const writer = transformer.writable.getWriter();
  void writer.write(bytes).then(() => writer.close());

  const events: ResponsesStreamEvent[] = [];
  const reader = transformer.readable.getReader();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    // Each chunk may contain multiple event/data frames.
    for (const frame of value.split("\n\n")) {
      const trimmed = frame.trim();
      if (!trimmed) continue;
      const dataLine = trimmed
        .split("\n")
        .find((l) => l.startsWith("data: "));
      if (!dataLine) continue;
      events.push(JSON.parse(dataLine.slice(6)) as ResponsesStreamEvent);
    }
  }
  return events;
}

describe("createResponsesStreamTransformer", () => {
  it("emits the full text-only event sequence with monotonic sequence_number", async () => {
    const sse = buildCopilotSSE([
      { choices: [{ index: 0, delta: { content: "hel" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "lo" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]);

    const events = await runTransformer(sse);
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);

    // Monotonic sequence_number across the entire stream.
    const seqs = events.map((e) => e.sequence_number);
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
    }

    // Final content_part.done should carry the accumulated text.
    const partDone = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.content_part.done" }> =>
        e.type === "response.content_part.done",
    );
    expect(partDone?.part.text).toBe("hello");

    // Snapshot inside `response.completed` should reflect the final text.
    const completed = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.completed" }> =>
        e.type === "response.completed",
    );
    expect(completed?.response.status).toBe("completed");
    const item = completed?.response.output[0];
    if (item && item.type === "message") {
      expect(item.content[0]?.text).toBe("hello");
    } else {
      throw new Error("expected message output item");
    }
  });

  it("emits function_call_arguments events for tool calls and closes the item", async () => {
    const sse = buildCopilotSSE([
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_xyz",
                  type: "function",
                  function: { name: "search", arguments: '{"q":"' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { arguments: 'rust"}' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ]);

    const events = await runTransformer(sse);
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);

    const argsDone = events.find(
      (e): e is Extract<
        ResponsesStreamEvent,
        { type: "response.function_call_arguments.done" }
      > => e.type === "response.function_call_arguments.done",
    );
    expect(argsDone?.arguments).toBe('{"q":"rust"}');

    const itemDone = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.output_item.done" }> =>
        e.type === "response.output_item.done",
    );
    if (itemDone?.item.type === "function_call") {
      expect(itemDone.item.call_id).toBe("call_xyz");
      expect(itemDone.item.name).toBe("search");
      expect(itemDone.item.arguments).toBe('{"q":"rust"}');
    } else {
      throw new Error("expected function_call output item");
    }
  });

  it("emits a placeholder text item even when the upstream sends only [DONE]", async () => {
    const sse = new TextEncoder().encode("data: [DONE]\n\n");
    const events = await runTransformer(sse);
    const types = events.map((e) => e.type);
    expect(types).toContain("response.created");
    expect(types).toContain("response.completed");
    // Placeholder text item ensures the response isn't completely empty.
    expect(types).toContain("response.output_item.added");
    expect(types).toContain("response.content_part.added");
  });

  it("forwards usage info from the final chunk into the completed snapshot", async () => {
    const sse = buildCopilotSSE([
      { choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 },
      },
    ]);
    const events = await runTransformer(sse);
    const completed = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.completed" }> =>
        e.type === "response.completed",
    );
    expect(completed?.response.usage).toEqual({
      input_tokens: 12,
      output_tokens: 1,
      total_tokens: 13,
    });
  });

  it("streams reasoning_text as a Responses reasoning item before assistant text", async () => {
    const sse = buildCopilotSSE([
      { choices: [{ index: 0, delta: { reasoning_text: "thinking " }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { reasoning_text: "hard" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "answer" }, finish_reason: null }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
          completion_tokens_details: { reasoning_tokens: 4 },
        },
      },
    ]);

    const events = await runTransformer(sse);
    expect(events.map((e) => e.type)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.reasoning_summary_part.added",
      "response.reasoning_summary_text.delta",
      "response.reasoning_summary_text.delta",
      "response.reasoning_summary_text.done",
      "response.reasoning_summary_part.done",
      "response.output_item.done",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);

    const completed = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.completed" }> =>
        e.type === "response.completed",
    );
    expect(completed?.response.output).toHaveLength(2);
    expect(completed?.response.output[0]).toMatchObject({
      type: "reasoning",
      summary: [{ type: "summary_text", text: "thinking hard" }],
    });
    expect(completed?.response.output[1]).toMatchObject({
      type: "message",
      content: [{ type: "output_text", text: "answer" }],
    });
    expect(completed?.response.usage?.output_tokens_details?.reasoning_tokens).toBe(4);
  });

  it.each([true, false])("fails reasoning-only completions (show reasoning=%s)", async (emitReasoning) => {
    const sse = buildCopilotSSE([
      { choices: [{ index: 0, delta: { reasoning_text: "only thinking" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]);

    const events = await runTransformer(sse, emitReasoning);
    const types = events.map((e) => e.type);
    expect(types.includes("response.reasoning_summary_text.delta")).toBe(emitReasoning);
    expect(types).toContain("response.failed");
    expect(types).not.toContain("response.completed");
  });

  it("emits response.failed when upstream returns empty stop with hidden output tokens (e.g. Gemini thinking-only)", async () => {
    const sse = buildCopilotSSE([
      { choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 72632, completion_tokens: 894, total_tokens: 73526 },
      },
    ]);

    const events = await runTransformer(sse);
    const types = events.map((e) => e.type);
    expect(types).toContain("response.failed");
    expect(types).not.toContain("response.completed");
  });

  it("closes reasoning cleanly and continues the same Responses stream across shared-state retry attempts", async () => {
    const state = createResponsesStreamState();

    async function collect(
      payloads: unknown[],
      deferEmptyFailure: boolean,
    ): Promise<ResponsesStreamEvent[]> {
      const transformer = createResponsesStreamTransformer("gemini-4-neon", {
        emitReasoning: true,
        state,
        deferEmptyFailure,
      });
      const writer = transformer.writable.getWriter();
      void writer.write(buildCopilotSSE(payloads)).then(() => writer.close());

      const events: ResponsesStreamEvent[] = [];
      const reader = transformer.readable.getReader();
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const frame of value.split("\n\n")) {
          const trimmed = frame.trim();
          if (!trimmed) continue;
          const dataLine = trimmed.split("\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;
          events.push(JSON.parse(dataLine.slice(6)) as ResponsesStreamEvent);
        }
      }
      return events;
    }

    const attempt1 = await collect(
      [
        { choices: [{ index: 0, delta: { reasoning_text: "first thought" }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "error" }] },
      ],
      true,
    );
    expect(attempt1.map((e) => e.type)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.reasoning_summary_part.added",
      "response.reasoning_summary_text.delta",
      "response.reasoning_summary_text.done",
      "response.reasoning_summary_part.done",
      "response.output_item.done",
    ]);
    expect(state.emptyFailureMessage).toContain("finish_reason=error");

    const attempt2 = await collect(
      [
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_retry",
                    type: "function",
                    function: { name: "exec_command", arguments: '{"cmd":"pwd"}' },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      ],
      false,
    );

    const allEvents = [...attempt1, ...attempt2];
    expect(allEvents.filter((e) => e.type === "response.created")).toHaveLength(1);
    expect(allEvents.filter((e) => e.type === "response.completed")).toHaveLength(1);
    expect(allEvents.filter((e) => e.type === "response.failed")).toHaveLength(0);

    // Strictly monotonic sequence_number across both attempts with no gaps.
    expect(allEvents.map((e) => e.sequence_number)).toEqual(
      allEvents.map((_, idx) => idx),
    );

    const completed = allEvents.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.completed" }> =>
        e.type === "response.completed",
    );
    expect(completed?.response.id).toBe(state.responseId);
    expect(completed?.response.output).toMatchObject([
      { type: "reasoning", summary: [{ type: "summary_text", text: "first thought" }] },
      { type: "function_call", call_id: "call_retry", name: "exec_command" },
    ]);
  });

  it("restores namespace + name when ChatCompletions streams the tool name in a later chunk", async () => {
    const { mapping } = flattenResponsesTools([
      {
        type: "namespace",
        name: "mcp__node_repl",
        tools: [{ type: "function", name: "js", parameters: {} }],
      },
    ]);

    const sse = buildCopilotSSE([
      {
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_late_name",
                  type: "function",
                  function: { arguments: '{"code":' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { name: "mcp__node_repl__js", arguments: '"1+1"}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    ]);

    const transformer = createResponsesStreamTransformer("gemini-4-neon", {
      emitReasoning: true,
      toolNameMapping: mapping,
    });
    const writer = transformer.writable.getWriter();
    void writer.write(sse).then(() => writer.close());

    const events: ResponsesStreamEvent[] = [];
    const reader = transformer.readable.getReader();
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const frame of value.split("\n\n")) {
        const trimmed = frame.trim();
        if (!trimmed) continue;
        const dataLine = trimmed.split("\n").find((l) => l.startsWith("data: "));
        if (!dataLine) continue;
        events.push(JSON.parse(dataLine.slice(6)) as ResponsesStreamEvent);
      }
    }

    const doneEvent = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.output_item.done" }> =>
        e.type === "response.output_item.done",
    );
    const completed = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.completed" }> =>
        e.type === "response.completed",
    );
    expect(doneEvent?.item).toMatchObject({
      type: "function_call",
      call_id: "call_late_name",
      name: "js",
      namespace: "mcp__node_repl",
      arguments: '{"code":"1+1"}',
    });
    expect(completed?.response.output[0]).toMatchObject({
      type: "function_call",
      call_id: "call_late_name",
      name: "js",
      namespace: "mcp__node_repl",
      arguments: '{"code":"1+1"}',
    });
  });

  it("treats reasoning followed by whitespace-only content (e.g. Gemini lone newline) as an empty completion failure", async () => {
    const sse = buildCopilotSSE([
      { choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { reasoning_text: "**Analyzing**\n\nDone thinking." }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "\n" }, finish_reason: null }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 180000, completion_tokens: 3265, total_tokens: 183265 },
      },
    ]);

    const events = await runTransformer(sse, true);
    const types = events.map((e) => e.type);
    expect(types).toContain("response.reasoning_summary_text.delta");
    expect(types).not.toContain("response.output_text.delta");
    expect(types).not.toContain("response.completed");
    expect(types).toContain("response.failed");
    const failed = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.failed" }> =>
        e.type === "response.failed",
    );
    expect(failed?.response.output).toMatchObject([
      { type: "reasoning", summary: [{ type: "summary_text", text: "**Analyzing**\n\nDone thinking." }] },
    ]);
  });

  it("preserves leading whitespace once non-whitespace text arrives in a later chunk", async () => {
    const sse = buildCopilotSSE([
      { choices: [{ index: 0, delta: { content: "\n" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "  " }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "\n" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]);

    const events = await runTransformer(sse);
    expect(events.map((e) => e.type)).toContain("response.completed");
    expect(events.map((e) => e.type)).not.toContain("response.failed");
    const completed = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.completed" }> =>
        e.type === "response.completed",
    );
    expect(completed?.response.output[0]).toMatchObject({
      type: "message",
      content: [{ type: "output_text", text: "\n  hello\n" }],
    });
  });

  it("drops a stray whitespace-only content chunk emitted right before a tool call", async () => {
    const sse = buildCopilotSSE([
      { choices: [{ index: 0, delta: { reasoning_text: "checking" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "\n" }, finish_reason: null }] },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_after_nl",
                  type: "function",
                  function: { name: "exec_command", arguments: '{"cmd":"pwd"}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    ]);

    const events = await runTransformer(sse, true);
    expect(events.map((e) => e.type)).not.toContain("response.output_text.delta");
    const completed = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.completed" }> =>
        e.type === "response.completed",
    );
    expect(completed?.response.output).toMatchObject([
      { type: "reasoning", summary: [{ type: "summary_text", text: "checking" }] },
      { type: "function_call", call_id: "call_after_nl", name: "exec_command" },
    ]);
  });

  it("keeps interleaved parallel tool_call deltas attached to their original output items with item_id", async () => {
    const sse = buildCopilotSSE([
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: '{"path":' } },
              { index: 1, id: "call_b", type: "function", function: { name: "list_dir", arguments: '{"dir":' } },
            ],
          },
          finish_reason: null,
        }],
      },
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: '"a.ts"}' } },
              { index: 1, function: { arguments: '"src"}' } },
            ],
          },
          finish_reason: null,
        }],
      },
      {
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 40,
          total_tokens: 140,
          prompt_tokens_details: { cached_tokens: 60 },
        },
      },
    ]);

    const events = await runTransformer(sse);
    const completed = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.completed" }> =>
        e.type === "response.completed",
    );
    expect(completed?.response.output).toHaveLength(2);
    expect(completed?.response.output[0]).toMatchObject({
      type: "function_call",
      call_id: "call_a",
      name: "read_file",
      arguments: '{"path":"a.ts"}',
      status: "completed",
    });
    expect(completed?.response.output[1]).toMatchObject({
      type: "function_call",
      call_id: "call_b",
      name: "list_dir",
      arguments: '{"dir":"src"}',
      status: "completed",
    });
    expect(completed?.response.usage?.input_tokens_details?.cached_tokens).toBe(60);

    const addedItems = events.filter(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.output_item.added" }> =>
        e.type === "response.output_item.added",
    );
    expect(addedItems).toHaveLength(2);
    expect(addedItems.every((e) => e.item.status === "in_progress")).toBe(true);

    const argDeltas = events.filter(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.function_call_arguments.delta" }> =>
        e.type === "response.function_call_arguments.delta",
    );
    expect(argDeltas.every((e) => typeof e.item_id === "string" && e.item_id.length > 0)).toBe(true);

    // Strict Codex CLI invariant: never have two output items open simultaneously.
    let openCount = 0;
    for (const ev of events) {
      if (ev.type === "response.output_item.added") {
        openCount++;
        expect(openCount).toBe(1);
      } else if (ev.type === "response.output_item.done") {
        openCount--;
        expect(openCount).toBe(0);
      }
    }
    expect(openCount).toBe(0);
  });

  it("emits response.incomplete when finish_reason is length after producing output", async () => {
    const sse = buildCopilotSSE([
      { choices: [{ index: 0, delta: { content: "truncated text" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
    ]);

    const events = await runTransformer(sse);
    const incomplete = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.incomplete" }> =>
        e.type === "response.incomplete",
    );
    expect(incomplete).toBeDefined();
    expect(incomplete?.response.status).toBe("incomplete");
    expect(incomplete?.response.incomplete_details).toEqual({ reason: "max_output_tokens" });
    expect(events.some((e) => e.type === "response.completed")).toBe(false);
  });

  it("preserves the original upstream call_id on buffered parallel tool calls if later deltas carry an id", async () => {
    const sse = buildCopilotSSE([
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: "call_first", type: "function", function: { name: "tool_a", arguments: "{}" } },
              { index: 1, id: "call_real_second", type: "function", function: { name: "tool_b", arguments: "{\"k\":" } },
            ],
          },
          finish_reason: null,
        }],
      },
      {
        choices: [{
          index: 0,
          delta: {
            tool_calls: [
              { index: 1, id: "call_spurious_overwrite", function: { arguments: "1}" } },
            ],
          },
          finish_reason: null,
        }],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ]);

    const events = await runTransformer(sse);
    const completed = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.completed" }> =>
        e.type === "response.completed",
    );
    expect(completed?.response.output[1]).toMatchObject({
      type: "function_call",
      call_id: "call_real_second",
      name: "tool_b",
      arguments: "{\"k\":1}",
    });
  });

  it("captures top-level Copilot usage.reasoning_tokens (Gemini format) into output_tokens_details", async () => {
    const sse = buildCopilotSSE([
      { choices: [{ index: 0, delta: { reasoning_text: "thinking" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: "42" }, finish_reason: null }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 64,
          completion_tokens: 311,
          total_tokens: 375,
          reasoning_tokens: 309,
          prompt_tokens_details: { cached_tokens: 32 },
        },
      },
    ]);

    const events = await runTransformer(sse);
    const completed = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.completed" }> =>
        e.type === "response.completed",
    );
    expect(completed?.response.usage).toMatchObject({
      input_tokens: 64,
      output_tokens: 311,
      input_tokens_details: { cached_tokens: 32 },
      output_tokens_details: { reasoning_tokens: 309 },
    });
  });

  it("emits response.incomplete instead of response.failed when finish_reason is length during reasoning", async () => {
    const sse = buildCopilotSSE([
      { choices: [{ index: 0, delta: { reasoning_text: "deep thought truncated" }, finish_reason: null }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: "length" }],
        usage: { prompt_tokens: 50, completion_tokens: 16, total_tokens: 66, reasoning_tokens: 16 },
      },
    ]);

    const events = await runTransformer(sse, true);
    const incomplete = events.find(
      (e): e is Extract<ResponsesStreamEvent, { type: "response.incomplete" }> =>
        e.type === "response.incomplete",
    );
    expect(incomplete).toBeDefined();
    expect(incomplete?.response.status).toBe("incomplete");
    expect(incomplete?.response.incomplete_details).toEqual({ reason: "max_output_tokens" });
    expect(incomplete?.response.usage?.output_tokens_details?.reasoning_tokens).toBe(16);
    expect(events.some((e) => e.type === "response.failed")).toBe(false);
  });
});
