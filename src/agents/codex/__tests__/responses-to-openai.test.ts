import { describe, expect, it } from "vitest";
import {
  ResponsesRequestError,
  convertResponsesToOpenAI,
  convertResponsesToOpenAIWithMapping,
} from "../converter/responses-to-openai";
import { restoreResponsesToolCallName } from "../converter/tool-converter";
import type { ResponsesRequest } from "../converter/types";

describe("convertResponsesToOpenAI", () => {
  it("normalizes Gemini's nested WorkIQ-style object union without removing tools or changing other models", () => {
    const items = {
      type: ["object", "null"],
      properties: {},
      required: ["name"],
      anyOf: [
        {
          type: "object",
          properties: {
            name: { type: "string", enum: ["People"] },
            include_related_content: { type: ["boolean", "null"] },
          },
        },
        {
          type: "object",
          properties: {
            name: { type: "string", enum: ["Meetings"] },
            items_by_id: { type: "array", items: { type: "string" } },
          },
          required: ["items_by_id"],
        },
      ],
    };
    const parameters = {
      type: "object",
      properties: { capabilities: { type: "array", items } },
    };
    const request: ResponsesRequest = {
      model: "gemini-4-neon",
      input: "test",
      tools: [{
        type: "namespace",
        name: "mcp__workiq",
        tools: [{ type: "function", name: "retrieve", parameters }],
      }],
      tool_choice: { type: "function", namespace: "mcp__workiq", name: "retrieve" },
    };

    const { request: converted, toolNameMapping } = convertResponsesToOpenAIWithMapping(request);
    expect(converted.tools).toHaveLength(1);
    expect(converted.tools?.[0].function).toMatchObject({ name: "mcp__workiq__retrieve" });
    expect(converted.tools?.[0].function.parameters).toEqual({
      type: "object",
      properties: { capabilities: { type: "array", items: { anyOf: [
        { ...items.anyOf[0], required: ["name"] },
        { ...items.anyOf[1], required: ["items_by_id", "name"] },
      ] } } },
    });
    expect(converted.tool_choice).toEqual({ type: "function", function: { name: "mcp__workiq__retrieve" } });
    expect(restoreResponsesToolCallName("mcp__workiq__retrieve", toolNameMapping)).toEqual({
      namespace: "mcp__workiq",
      name: "retrieve",
    });
    expect(items.required).toEqual(["name"]);
    expect(items.anyOf[0].required).toBeUndefined();
    const nonGemini = convertResponsesToOpenAI({ ...request, model: "grok-4.7" });
    expect(nonGemini.tools?.[0].function.parameters).toEqual(parameters);
  });

  it("normalizes WorkIQ retrieve-style unions that omit parent properties and omit type on anyOf branches", () => {
    const items = {
      type: ["object", "null"],
      required: ["name"],
      anyOf: [
        {
          properties: {
            name: { const: "People" },
            include_related_content: { type: ["boolean", "null"] },
          },
        },
        {
          properties: {
            name: { const: "Meetings" },
            items_by_id: { type: ["array", "null"], items: { type: ["object", "null"] } },
          },
        },
      ],
    };
    const parameters = {
      type: "object",
      properties: { capabilities: { type: ["array", "null"], items } },
      required: ["query"],
    };
    const result = convertResponsesToOpenAI({
      model: "gemini-4-neon",
      input: "test",
      tools: [{
        type: "namespace",
        name: "mcp__workiq",
        tools: [{ type: "function", name: "retrieve", parameters }],
      }],
    });

    expect(result.tools?.[0].function.parameters).toEqual({
      type: "object",
      properties: {
        capabilities: {
          type: ["array", "null"],
          items: {
            anyOf: [
              { ...items.anyOf[0], type: "object", required: ["name"] },
              { ...items.anyOf[1], type: "object", required: ["name"] },
              { type: "null" },
            ],
          },
        },
      },
      required: ["query"],
    });
  });

  it("flattens root-level anyOf/oneOf object unions for Gemini (e.g. Codex Desktop create_attachment and transfer_voice_call)", () => {
    const createAttachmentParams = {
      type: "object",
      anyOf: [
        {
          type: "object",
          properties: {
            attachment_type: { type: "string", const: "worktree" },
            path: { type: "string", minLength: 1 },
          },
          required: ["attachment_type", "path"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: {
            attachment_type: { type: "string", const: "pull_request" },
            url: { type: "string", minLength: 1 },
          },
          required: ["attachment_type", "url"],
          additionalProperties: false,
        },
      ],
    };
    const transferVoiceParams = {
      anyOf: [
        {
          type: "object",
          properties: {
            threadId: { type: "string", minLength: 1 },
            context: { type: "string" },
          },
          required: ["threadId"],
        },
        {
          type: "object",
          properties: {
            return: { type: "boolean", const: true },
            context: { type: "string" },
          },
          required: ["return"],
        },
      ],
    };

    const gemini = convertResponsesToOpenAI({
      model: "gemini-4-neon",
      input: "test",
      tools: [
        { type: "function", name: "create_attachment", parameters: createAttachmentParams },
        { type: "function", name: "transfer_voice_call", parameters: transferVoiceParams },
      ],
    });

    expect(gemini.tools?.[0].function.parameters).toEqual({
      type: "object",
      properties: {
        attachment_type: { type: "string", enum: ["worktree", "pull_request"] },
        path: { type: "string", minLength: 1 },
        url: { type: "string", minLength: 1 },
      },
      required: ["attachment_type"],
    });
    expect(gemini.tools?.[1].function.parameters).toEqual({
      type: "object",
      properties: {
        threadId: { type: "string", minLength: 1 },
        context: { type: "string" },
        return: { type: "boolean", const: true },
      },
    });

    const nonGemini = convertResponsesToOpenAI({
      model: "grok-4.7",
      input: "test",
      tools: [
        { type: "function", name: "create_attachment", parameters: createAttachmentParams },
      ],
    });
    expect(nonGemini.tools?.[0].function.parameters).toEqual(createAttachmentParams);
  });

  it("keeps Gemini unions unchanged when a branch admits null or parent properties constrain the union", () => {
    const objectBranch = { type: "object", properties: { name: { type: "string" } } };
    const parameters = {
      type: "object",
      properties: {
        nullable: {
          type: ["object", "null"],
          properties: {},
          required: ["name"],
          anyOf: [objectBranch, { type: "null" }],
        },
        constrained: {
          type: "object",
          properties: { name: { type: "string", minLength: 2 } },
          required: ["name"],
          anyOf: [objectBranch],
        },
      },
    };
    const result = convertResponsesToOpenAI({
      model: "gemini-4-neon",
      input: "test",
      tools: [{ type: "function", name: "test_tool", parameters }],
    });
    expect(result.tools?.[0].function.parameters).toEqual(parameters);
  });

  it("ensures top-level object parameters include properties for Gemini without changing nested objects or other models", () => {
    const bareObject = { type: "object" };
    const schemaOnly = { $schema: "http://json-schema.org/draft-07/schema#" };
    const nestedBare = {
      type: "object",
      properties: { extra: { type: "object" } },
    };
    const tools = [
      { type: "function" as const, name: "bare_tool", parameters: bareObject },
      { type: "function" as const, name: "playwright_like", parameters: schemaOnly },
      { type: "function" as const, name: "nested_tool", parameters: nestedBare },
    ];

    const gemini = convertResponsesToOpenAI({
      model: "gemini-4-neon",
      input: "test",
      tools,
    });
    expect(gemini.tools?.map((t) => t.function.parameters)).toEqual([
      { type: "object", properties: {} },
      { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: {} },
      nestedBare,
    ]);
    expect(bareObject).toEqual({ type: "object" });

    const nonGemini = convertResponsesToOpenAI({
      model: "grok-4.7",
      input: "test",
      tools,
    });
    expect(nonGemini.tools?.map((t) => t.function.parameters)).toEqual([
      bareObject,
      schemaOnly,
      nestedBare,
    ]);
  });

  it("flattens a string `input` into a single user message after instructions", () => {
    const result = convertResponsesToOpenAI({
      model: "gpt-5",
      input: "hello world",
      instructions: "you are helpful",
    });
    expect(result).toMatchObject({
      model: "gpt-5",
      stream: false,
      messages: [
        { role: "system", content: "you are helpful" },
        { role: "user", content: "hello world" },
      ],
    });
  });

  it("converts an array of message items including content parts", () => {
    const req: ResponsesRequest = {
      model: "gpt-4o",
      input: [
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "tell me about " },
            { type: "input_text", text: "rust" },
            { type: "input_image", image_url: "https://x.test/a.png" },
          ],
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "rust is..." }],
        },
        {
          role: "developer",
          content: "be brief",
        },
      ],
    };
    const result = convertResponsesToOpenAI(req);
    expect(result.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "tell me about rust" },
          { type: "image_url", image_url: { url: "https://x.test/a.png" } },
        ],
      },
      { role: "assistant", content: "rust is..." },
      // `developer` is collapsed to `system` for ChatCompletions.
      { role: "system", content: "be brief" },
    ]);
  });

  it("translates function_call + function_call_output into assistant + tool roles", () => {
    const req: ResponsesRequest = {
      model: "gpt-5",
      input: [
        { role: "user", content: "what's the weather in Tokyo?" },
        {
          type: "function_call",
          call_id: "call_abc",
          name: "get_weather",
          arguments: '{"city":"Tokyo"}',
        },
        {
          type: "function_call_output",
          call_id: "call_abc",
          output: '{"temp":20}',
        },
      ],
    };
    const result = convertResponsesToOpenAI(req);
    expect(result.messages).toEqual([
      { role: "user", content: "what's the weather in Tokyo?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_abc",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
          },
        ],
      },
      {
        role: "tool",
        content: '{"temp":20}',
        tool_call_id: "call_abc",
      },
    ]);
  });

  it("converts tools and tool_choice to the OpenAI ChatCompletions shape", () => {
    const req: ResponsesRequest = {
      model: "gpt-5",
      input: "hi",
      tools: [
        {
          type: "function",
          name: "search",
          description: "Search the web",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      ],
      tool_choice: { type: "function", name: "search" },
    };
    const result = convertResponsesToOpenAI(req);
    expect(result.tools).toEqual([
      {
        type: "function",
        function: {
          name: "search",
          description: "Search the web",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      },
    ]);
    expect(result.tool_choice).toEqual({
      type: "function",
      function: { name: "search" },
    });
  });

  it("maps max_output_tokens → max_tokens and forwards stream/temperature/top_p", () => {
    const result = convertResponsesToOpenAI({
      model: "gpt-5",
      input: "hi",
      max_output_tokens: 1024,
      temperature: 0.2,
      top_p: 0.9,
      stream: true,
    });
    expect(result.max_tokens).toBe(1024);
    expect(result.temperature).toBe(0.2);
    expect(result.top_p).toBe(0.9);
    expect(result.stream).toBe(true);
  });

  it("rejects previous_response_id with HTTP 400", () => {
    expect(() =>
      convertResponsesToOpenAI({
        model: "gpt-5",
        input: "hi",
        previous_response_id: "resp_abc",
      }),
    ).toThrow(ResponsesRequestError);
  });

  it("rejects conversation with HTTP 400", () => {
    expect(() =>
      convertResponsesToOpenAI({
        model: "gpt-5",
        input: "hi",
        conversation: { id: "conv_1" },
      }),
    ).toThrow(ResponsesRequestError);
  });

  it("emits an empty user turn when input is an empty array (defensive)", () => {
    const result = convertResponsesToOpenAI({
      model: "gpt-5",
      input: [],
    });
    expect(result.messages).toEqual([{ role: "user", content: "" }]);
  });

  it("drops non-function tools silently rather than failing", () => {
    const req = {
      model: "gpt-5",
      input: "hi",
      tools: [
        // Cast: shape isn't on our public type union but real Codex CLI
        // request bodies sometimes contain these built-in tool kinds.
        { type: "web_search_preview", name: "web_search" },
        { type: "function", name: "real_tool" },
      ],
    } as unknown as ResponsesRequest;
    const result = convertResponsesToOpenAI(req);
    expect(result.tools).toHaveLength(1);
    expect(result.tools?.[0].function.name).toBe("real_tool");
  });

  it("groups consecutive parallel function_call items into one assistant message and drops empty assistant turns", () => {
    const req: ResponsesRequest = {
      model: "gemini-4-hydrogen",
      input: [
        { role: "user", content: "check both files" },
        {
          type: "function_call",
          call_id: "call_1",
          name: "exec_command",
          arguments: '{"cmd":"ls a"}',
        },
        {
          type: "function_call",
          call_id: "call_2",
          name: "exec_command",
          arguments: '{"cmd":"ls b"}',
        },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: "a.txt",
        },
        {
          type: "function_call_output",
          call_id: "call_2",
          output: "b.txt",
        },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "" }],
        },
        { role: "user", content: "continue" },
      ],
    };

    const result = convertResponsesToOpenAI(req);
    expect(result.messages).toEqual([
      { role: "user", content: "check both files" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "exec_command", arguments: '{"cmd":"ls a"}' },
          },
          {
            id: "call_2",
            type: "function",
            function: { name: "exec_command", arguments: '{"cmd":"ls b"}' },
          },
        ],
      },
      { role: "tool", content: "a.txt", tool_call_id: "call_1" },
      { role: "tool", content: "b.txt", tool_call_id: "call_2" },
      { role: "user", content: "continue" },
    ]);
  });

  it("flattens namespace tools, drops tool_search, and deduplicates function names for ChatCompletions", () => {
    const req = {
      model: "gemini-4-hydrogen",
      input: "hi",
      tools: [
        { type: "tool_search" },
        {
          type: "namespace",
          name: "mcp",
          tools: [{ type: "function", name: "mcp__read", description: "read" }],
        },
        {
          type: "namespace",
          name: "mcp__agent_channel",
          tools: [
            {
              type: "function",
              name: "channel_status",
              description: "Inspect status",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
        {
          type: "namespace",
          name: "mcp__cua_repl",
          tools: [{ type: "function", name: "js", description: "cua js" }],
        },
        {
          type: "namespace",
          name: "mcp__node_repl",
          tools: [{ type: "function", name: "js", description: "node js" }],
        },
        { type: "function", name: "exec_command", description: "run" },
        { type: "function", name: "exec_command", description: "dup" },
      ],
    } as unknown as ResponsesRequest;

    const { request: result, toolNameMapping } =
      convertResponsesToOpenAIWithMapping(req);
    expect(result.tools).toEqual([
      {
        type: "function",
        function: {
          name: "mcp__read",
          description: "read",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "mcp__agent_channel__channel_status",
          description: "Inspect status",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "mcp__cua_repl__js",
          description: "cua js",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "mcp__node_repl__js",
          description: "node js",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "exec_command",
          description: "run",
          parameters: { type: "object", properties: {} },
        },
      },
    ]);
    expect(
      restoreResponsesToolCallName(
        "mcp__agent_channel__channel_status",
        toolNameMapping,
      ),
    ).toEqual({ namespace: "mcp__agent_channel", name: "channel_status" });
    expect(
      restoreResponsesToolCallName("mcp__cua_repl__js", toolNameMapping),
    ).toEqual({ namespace: "mcp__cua_repl", name: "js" });
    expect(
      restoreResponsesToolCallName("mcp__node_repl__js", toolNameMapping),
    ).toEqual({ namespace: "mcp__node_repl", name: "js" });
    expect(
      restoreResponsesToolCallName("exec_command", toolNameMapping),
    ).toEqual({ name: "exec_command" });
  });

  it("flattens namespaced function_call history items and tool_choice to match flattened tool declarations", () => {
    const req: ResponsesRequest = {
      model: "gemini-4-neon",
      input: [
        { role: "user", content: "check channel" },
        {
          type: "function_call",
          call_id: "call_ch_1",
          namespace: "mcp__agent_channel",
          name: "channel_status",
          arguments: "{}",
        },
        {
          type: "function_call_output",
          call_id: "call_ch_1",
          output: '{"ok":true}',
        },
        { role: "user", content: "check again" },
      ],
      tools: [
        {
          type: "namespace",
          name: "mcp__agent_channel",
          tools: [
            {
              type: "function",
              name: "channel_status",
              description: "Inspect status",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
      ],
      tool_choice: {
        type: "function",
        namespace: "mcp__agent_channel",
        name: "channel_status",
      },
    };

    const result = convertResponsesToOpenAI(req);
    expect(result.messages[1]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_ch_1",
          type: "function",
          function: {
            name: "mcp__agent_channel__channel_status",
            arguments: "{}",
          },
        },
      ],
    });
    expect(result.tool_choice).toEqual({
      type: "function",
      function: { name: "mcp__agent_channel__channel_status" },
    });
  });

  it("avoids name collisions between flattened namespace tools and top-level function tools", () => {
    const req: ResponsesRequest = {
      model: "gemini-4-neon",
      input: "hi",
      tools: [
        {
          type: "namespace",
          name: "mcp",
          tools: [{ type: "function", name: "read", description: "ns read" }],
        },
        { type: "function", name: "mcp__read", description: "top-level read" },
      ],
    };

    const { request: result, toolNameMapping } =
      convertResponsesToOpenAIWithMapping(req);
    expect(result.tools?.map((t) => t.function.name)).toEqual([
      "mcp__read_2",
      "mcp__read",
    ]);
    expect(restoreResponsesToolCallName("mcp__read_2", toolNameMapping)).toEqual(
      { namespace: "mcp", name: "read" },
    );
    expect(restoreResponsesToolCallName("mcp__read", toolNameMapping)).toEqual({
      name: "mcp__read",
    });
  });

  it("stringifies multimodal array function_call_output (e.g. view_image) into string tool content", () => {
    const req: ResponsesRequest = {
      model: "gemini-4-hydrogen",
      input: [
        { role: "user", content: "check screenshot" },
        {
          type: "function_call",
          call_id: "call_img",
          name: "view_image",
          arguments: '{"path":"shot.png"}',
        },
        {
          type: "function_call_output",
          call_id: "call_img",
          output: [
            { type: "input_text", text: "Loaded image: " },
            { type: "input_image", image_url: "data:image/png;base64,AAAA" },
          ],
        },
      ],
    };

    const result = convertResponsesToOpenAI(req);
    expect(result.messages[2]).toEqual({
      role: "tool",
      tool_call_id: "call_img",
      content: "Loaded image: ",
    });
    expect(result.messages[3]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "[Image output from tool view_image (call_img)]" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    });
  });

  it("converts standalone function_call_output without call_id (e.g. Codex App agent/browser_tabs) into user context instead of invalid tool role", () => {
    const req: ResponsesRequest = {
      model: "gemini-4-hydrogen",
      input: [
        { role: "user", content: "inspect open tabs" },
        {
          type: "function_call_output",
          id: "fco_01a1ed68",
          name: "browser_tabs",
          namespace: "agent",
          output: '{"tabs":[{"title":"Docs","url":"https://example.com"}]}',
        },
        { role: "user", content: "summarize" },
      ],
    };

    const result = convertResponsesToOpenAI(req);
    expect(result.messages).toEqual([
      { role: "user", content: "inspect open tabs" },
      {
        role: "user",
        content:
          '[Tool output: agent/browser_tabs]\n{"tabs":[{"title":"Docs","url":"https://example.com"}]}',
      },
      { role: "user", content: "summarize" },
    ]);
  });

  it("converts orphaned function_call_output whose call_id has no preceding function_call into user context", () => {
    const req: ResponsesRequest = {
      model: "gemini-4-hydrogen",
      input: [
        {
          type: "function_call_output",
          call_id: "call_compacted_away",
          output: "previous command output",
        },
        { role: "user", content: "what failed?" },
      ],
    };

    const result = convertResponsesToOpenAI(req);
    expect(result.messages).toEqual([
      {
        role: "user",
        content: "[Tool output: call_compacted_away]\nprevious command output",
      },
      { role: "user", content: "what failed?" },
    ]);
  });

  it("synthesizes matching tool responses for unanswered or call_id-less function_call items", () => {
    const req: ResponsesRequest = {
      model: "gemini-4-hydrogen",
      input: [
        { role: "user", content: "delegate task" },
        {
          type: "function_call",
          call_id: "call_spawn_1",
          name: "spawn_agent",
          arguments: '{"prompt":"subtask"}',
        },
        {
          type: "function_call",
          name: "missing_id_tool",
          arguments: "{}",
        },
        { role: "developer", content: "subagent forked" },
        { role: "user", content: "continue" },
      ],
    };

    const result = convertResponsesToOpenAI(req);
    expect(result.messages).toEqual([
      { role: "user", content: "delegate task" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_spawn_1",
            type: "function",
            function: { name: "spawn_agent", arguments: '{"prompt":"subtask"}' },
          },
          {
            id: "call_missing_2",
            type: "function",
            function: { name: "missing_id_tool", arguments: "{}" },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_spawn_1",
        content: "[No tool output recorded]",
      },
      {
        role: "tool",
        tool_call_id: "call_missing_2",
        content: "[No tool output recorded]",
      },
      { role: "user", content: "subagent forked" },
      { role: "user", content: "continue" },
    ]);
  });

  it("keeps assistant.tool_calls adjacent to tool responses when reasoning or steering messages appear mid-turn", () => {
    const req = {
      model: "gemini-4-hydrogen",
      input: [
        { role: "user", content: "run checks" },
        {
          type: "function_call",
          call_id: "call_a",
          name: "exec_command",
          arguments: '{"cmd":"npm test"}',
        },
        {
          type: "reasoning",
          id: "rs_1",
          summary: [{ type: "summary_text", text: "checking lint too" }],
        },
        {
          type: "function_call",
          call_id: "call_b",
          name: "exec_command",
          arguments: '{"cmd":"npm run lint"}',
        },
        { role: "user", content: "also check types" },
        {
          type: "function_call_output",
          call_id: "call_b",
          output: "lint clean",
        },
        {
          type: "function_call_output",
          call_id: "call_a",
          output: "tests passed",
        },
      ],
    } as unknown as ResponsesRequest;

    const result = convertResponsesToOpenAI(req);
    expect(result.messages).toEqual([
      { role: "user", content: "run checks" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_a",
            type: "function",
            function: { name: "exec_command", arguments: '{"cmd":"npm test"}' },
          },
          {
            id: "call_b",
            type: "function",
            function: {
              name: "exec_command",
              arguments: '{"cmd":"npm run lint"}',
            },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_a", content: "tests passed" },
      { role: "tool", tool_call_id: "call_b", content: "lint clean" },
      { role: "user", content: "also check types" },
    ]);
  });

  it("converts custom_tool_call + custom_tool_call_output from prior GPT turns when switching to ChatCompletions models", () => {
    const req: ResponsesRequest = {
      model: "gemini-4-hydrogen",
      input: [
        { role: "user", content: "patch file" },
        {
          type: "custom_tool_call",
          call_id: "call_patch_1",
          name: "apply_patch",
          input: "*** Begin Patch\n*** End Patch",
        },
        {
          type: "custom_tool_call_output",
          call_id: "call_patch_1",
          output: "Success. Updated files.",
        },
        { role: "user", content: "verify" },
      ],
    };

    const result = convertResponsesToOpenAI(req);
    expect(result.messages).toEqual([
      { role: "user", content: "patch file" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_patch_1",
            type: "function",
            function: {
              name: "apply_patch",
              arguments: JSON.stringify({
                input: "*** Begin Patch\n*** End Patch",
              }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_patch_1",
        content: "Success. Updated files.",
      },
      { role: "user", content: "verify" },
    ]);
  });

  it("caps flattened namespace tool names to 64 characters and round-trips long names cleanly", () => {
    const longNamespace = "mcp__github_enterprise_server";
    const longToolName = "list_pull_request_review_comments_for_repository";
    const req: ResponsesRequest = {
      model: "gemini-4-neon",
      input: [
        { role: "user", content: "list review comments" },
        {
          type: "function_call",
          call_id: "call_long_1",
          namespace: longNamespace,
          name: longToolName,
          arguments: "{}",
        },
        { type: "function_call_output", call_id: "call_long_1", output: "[]" },
      ],
      tools: [
        {
          type: "namespace",
          name: longNamespace,
          tools: [
            {
              type: "function",
              name: longToolName,
              description: "List PR review comments",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
      ],
      tool_choice: {
        type: "function",
        namespace: longNamespace,
        name: longToolName,
      },
    };

    const { request, toolNameMapping } = convertResponsesToOpenAIWithMapping(req);
    const flatName = request.tools?.[0]?.function.name ?? "";
    expect(flatName.length).toBeLessThanOrEqual(64);
    expect(flatName).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(request.tool_choice).toEqual({
      type: "function",
      function: { name: flatName },
    });
    const assistantMsg = request.messages.find((m) => m.role === "assistant");
    expect(assistantMsg?.tool_calls?.[0]?.function.name).toBe(flatName);
    expect(restoreResponsesToolCallName(flatName, toolNameMapping)).toEqual({
      namespace: longNamespace,
      name: longToolName,
    });
  });

  it("sanitizes namespaces containing dots or slashes and restores the exact original namespace", () => {
    const req: ResponsesRequest = {
      model: "gemini-4-neon",
      input: [{ role: "user", content: "run tools" }],
      tools: [
        {
          type: "namespace",
          name: "com.acme/mcp.v1",
          tools: [
            {
              type: "function",
              name: "search/docs.list",
              description: "Search docs",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
      ],
    };

    const { request, toolNameMapping } = convertResponsesToOpenAIWithMapping(req);
    const flatName = request.tools?.[0]?.function.name ?? "";
    expect(flatName).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(restoreResponsesToolCallName(flatName, toolNameMapping)).toEqual({
      namespace: "com.acme/mcp.v1",
      name: "search/docs.list",
    });
  });

  it("respects reserved top-level names and strips defer_loading for empty-name namespace groups", () => {
    const req: ResponsesRequest = {
      model: "gemini-4-neon",
      input: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "namespace",
          name: "   ",
          tools: [
            {
              type: "function",
              name: "shared_tool",
              description: "from empty namespace",
              parameters: { type: "object", properties: {} },
              defer_loading: true,
            },
            {
              type: "function",
              name: "unique_ns_tool",
              description: "unique child",
              parameters: { type: "object", properties: {} },
              defer_loading: true,
            },
          ],
        },
        {
          type: "function",
          name: "shared_tool",
          description: "from top level",
          parameters: { type: "object", properties: {} },
        },
      ],
    };

    const { request } = convertResponsesToOpenAIWithMapping(req);
    expect(request.tools).toEqual([
      {
        type: "function",
        function: {
          name: "unique_ns_tool",
          description: "unique child",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "shared_tool",
          description: "from top level",
          parameters: { type: "object", properties: {} },
        },
      },
    ]);
  });

  it("skips whitespace-only assistant messages in history so stalled Gemini turns do not poison follow-ups", () => {
    const req: ResponsesRequest = {
      model: "gemini-4-neon",
      input: [
        { role: "user", content: "first question" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "\n" }] },
        { role: "user", content: "why was there no output?" },
      ],
    };
    const result = convertResponsesToOpenAI(req);
    expect(result.messages).toEqual([
      { role: "user", content: "first question" },
      { role: "user", content: "why was there no output?" },
    ]);
  });

  it("keeps leading developer messages as system on Gemini but demotes mid-conversation developer updates to user to preserve prompt cache", () => {
    const req: ResponsesRequest = {
      model: "gemini-4-neon",
      instructions: "Base system instructions.",
      input: [
        { role: "developer", content: "Initial app context" },
        { role: "user", content: "Run tests" },
        { role: "assistant", content: "Running tests now." },
        { role: "developer", content: "<command_sessions>running 12345</command_sessions>" },
        { role: "user", content: "Continue" },
      ],
    };

    const result = convertResponsesToOpenAI(req);
    expect(result.messages).toEqual([
      { role: "system", content: "Base system instructions." },
      { role: "system", content: "Initial app context" },
      { role: "user", content: "Run tests" },
      { role: "assistant", content: "Running tests now." },
      { role: "user", content: "<command_sessions>running 12345</command_sessions>" },
      { role: "user", content: "Continue" },
    ]);
  });
});
