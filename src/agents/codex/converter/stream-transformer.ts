import type { CopilotStreamChoice } from "../../../copilot/types";
import {
  restoreResponsesToolCallName,
  type ToolNameMapping,
} from "./tool-converter";
import type {
  ResponsesOutputItem,
  ResponsesResponse,
  ResponsesStreamEvent,
} from "./types";

/**
 * Transform a Copilot SSE stream (OpenAI ChatCompletions `delta` events)
 * into the OpenAI Responses event sequence that Codex CLI expects.
 *
 * Sequence shape we emit (a single text response with no tool calls):
 *   response.created
 *   response.in_progress
 *   response.output_item.added       (item.type = "message")
 *   response.content_part.added      (part.type = "output_text", text="")
 *   response.output_text.delta * N
 *   response.content_part.done
 *   response.output_item.done
 *   response.completed
 *
 * For tool calls, in lieu of message events we emit:
 *   response.output_item.added       (item.type = "function_call")
 *   response.function_call_arguments.delta * N
 *   response.function_call_arguments.done
 *   response.output_item.done
 *
 * Text + tool calls can interleave; we close any open block before opening
 * the next one. Each item gets its own monotonically-increasing
 * `output_index`. `sequence_number` is monotonic across the entire stream
 * — Codex CLI relies on it to order chunks.
 *
 * On the wire, every event is serialized as
 *   event: <type>\ndata: <json>\n\n
 * which matches Codex's SSE parser exactly (it ignores the event line
 * and parses the JSON, but emitting it keeps the bytes inspectable).
 */
/**
 * Shared protocol state for a single logical OpenAI Responses SSE stream.
 *
 * Passing a shared state into `createResponsesStreamTransformer` lets the route
 * stream reasoning summaries live on attempt 1 while still continuing the same
 * Responses stream (same `responseId`, monotonic `sequence_number` and
 * `output_index`, single `response.created`) if an empty/reasoning-only attempt
 * has to retry with fallback parameters.
 */
export interface ResponsesStreamState {
  responseId: string;
  createdAt: number;
  sequence: number;
  outputIndex: number;
  sentInitial: boolean;
  output: ResponsesOutputItem[];
  usage?: ResponsesResponse["usage"];
  emptyFailureMessage?: string;
}

export function createResponsesStreamState(): ResponsesStreamState {
  return {
    responseId: `resp_${Date.now()}`,
    createdAt: Math.floor(Date.now() / 1000),
    sequence: 0,
    outputIndex: -1,
    sentInitial: false,
    output: [],
  };
}

export function buildResponsesFailureSSEFromState(
  originalModel: string,
  state: ResponsesStreamState,
  message: string,
): string {
  const snapshot: ResponsesResponse = {
    id: state.responseId,
    object: "response",
    created_at: state.createdAt,
    status: "failed",
    model: originalModel,
    output: state.output.slice(),
    usage: state.usage ? { ...state.usage } : undefined,
    error: { code: "server_error", message },
    conversation_id: null,
  };
  let out = "";
  if (!state.sentInitial) {
    state.sentInitial = true;
    const created: ResponsesStreamEvent = {
      type: "response.created",
      sequence_number: state.sequence++,
      response: { ...snapshot, status: "in_progress", error: null },
    };
    const inProgress: ResponsesStreamEvent = {
      type: "response.in_progress",
      sequence_number: state.sequence++,
      response: { ...snapshot, status: "in_progress", error: null },
    };
    out += `event: ${created.type}\ndata: ${JSON.stringify(created)}\n\n`;
    out += `event: ${inProgress.type}\ndata: ${JSON.stringify(inProgress)}\n\n`;
  }
  const failed: ResponsesStreamEvent = {
    type: "response.failed",
    sequence_number: state.sequence++,
    response: snapshot,
  };
  out += `event: ${failed.type}\ndata: ${JSON.stringify(failed)}\n\n`;
  return out;
}

export interface ResponsesStreamTransformerOptions {
  emitReasoning?: boolean;
  toolNameMapping?: ToolNameMapping;
  state?: ResponsesStreamState;
  /**
   * When true, empty/reasoning-only completions close any open output item
   * cleanly and record `state.emptyFailureMessage` without emitting a terminal
   * `response.failed` event, allowing the caller to seamlessly retry on the
   * same Responses SSE stream.
   */
  deferEmptyFailure?: boolean;
}

export function createResponsesStreamTransformer(
  originalModel: string,
  {
    emitReasoning = true,
    toolNameMapping,
    state,
    deferEmptyFailure = false,
  }: ResponsesStreamTransformerOptions = {},
): TransformStream<Uint8Array, string> {
  const streamState = state ?? createResponsesStreamState();
  streamState.emptyFailureMessage = undefined;

  const { responseId, createdAt } = streamState;

  // A snapshot of the response we publish in `response.created` /
  // `response.in_progress` / `response.completed`. We mutate `output` /
  // `status` as we go — the transformer mirrors what the non-streaming
  // converter would have produced for the final state.
  const responseSnapshot: ResponsesResponse = {
    id: responseId,
    object: "response",
    created_at: createdAt,
    status: "in_progress",
    model: originalModel,
    output: streamState.output,
    usage: streamState.usage,
    error: null,
    conversation_id: null,
  };

  // Buffer for the current open block. We can have at most one open block
  // at a time across text, reasoning, and tool calls.
  type OpenBlock =
    | {
        kind: "text";
        outputIndex: number;
        itemId: string;
        contentIndex: number;
        accumulated: string;
      }
    | {
        kind: "reasoning";
        outputIndex: number;
        itemId: string;
        summaryIndex: number;
        accumulated: string;
      }
    | {
        kind: "tool";
        outputIndex: number;
        toolIndex: number;
        itemId: string;
        callId: string;
        name: string;
        namespace?: string;
        accumulatedArgs: string;
      };
  let open: OpenBlock | null = null;

  // Deferred tool call buffers for interleaved multi-tool streams: while one
  // tool item is open and streaming live, chunks for other tool_call indices
  // are buffered here and emitted sequentially once the active tool closes.
  // This preserves Codex CLI's invariant (at most one open output item at a
  // time) without corrupting interleaved parallel tool arguments.
  interface BufferedToolCall {
    toolIndex: number;
    callId: string;
    hasUpstreamCallId: boolean;
    name: string;
    namespace?: string;
    accumulatedArgs: string;
    order: number;
  }
  const bufferedToolsByIndex = new Map<number, BufferedToolCall>();
  let bufferedToolOrder = 0;

  let messageStarted = false;
  let reasoningStarted = false;
  let sawAnyChoice = false;
  const observedDeltaKeys = new Set<string>();
  let finishReason: string | null = null;
  let usage: ResponsesResponse["usage"] = streamState.usage;
  let completed = false;
  // Buffer leading whitespace-only text deltas until a non-whitespace character
  // arrives. Gemini ChatCompletions frequently emits a lone "\n" content chunk
  // after a reasoning block and immediately finishes with finish_reason="stop",
  // which would otherwise look like a valid assistant message and end Codex's
  // turn with a blank response instead of triggering empty-completion recovery.
  let pendingWhitespaceText = "";

  function nextSeq(): number {
    return streamState.sequence++;
  }

  function formatSSE(ev: ResponsesStreamEvent): string {
    return `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
  }

  function emitInitial(): string {
    if (streamState.sentInitial) return "";
    streamState.sentInitial = true;
    let out = "";
    out += formatSSE({
      type: "response.created",
      sequence_number: nextSeq(),
      response: cloneSnapshot(),
    });
    out += formatSSE({
      type: "response.in_progress",
      sequence_number: nextSeq(),
      response: cloneSnapshot(),
    });
    return out;
  }

  function cloneSnapshot(): ResponsesResponse {
    // Defensive: the consumer caches by reference in some clients.
    return {
      ...responseSnapshot,
      output: responseSnapshot.output.slice(),
      usage: responseSnapshot.usage ? { ...responseSnapshot.usage } : undefined,
    };
  }

  function openTextBlock(): { intro: string; block: Extract<OpenBlock, { kind: "text" }> } {
    const outputIndex = ++streamState.outputIndex;
    const itemId = `msg_${responseId}_${outputIndex}`;
    const block: Extract<OpenBlock, { kind: "text" }> = {
      kind: "text",
      outputIndex,
      itemId,
      contentIndex: 0,
      accumulated: "",
    };

    const item: ResponsesOutputItem = {
      id: itemId,
      type: "message",
      role: "assistant",
      status: "in_progress",
      content: [],
    };
    // Snapshot mutation: reflect the new in-flight item.
    responseSnapshot.output.push(item);

    let intro = "";
    intro += formatSSE({
      type: "response.output_item.added",
      sequence_number: nextSeq(),
      output_index: outputIndex,
      item,
    });
    intro += formatSSE({
      type: "response.content_part.added",
      sequence_number: nextSeq(),
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      part: { type: "output_text", text: "" },
    });
    return { intro, block };
  }

  function openReasoningBlock(): {
    intro: string;
    block: Extract<OpenBlock, { kind: "reasoning" }>;
  } {
    const outputIndex = ++streamState.outputIndex;
    const itemId = `rs_${responseId}_${outputIndex}`;
    const block: Extract<OpenBlock, { kind: "reasoning" }> = {
      kind: "reasoning",
      outputIndex,
      itemId,
      summaryIndex: 0,
      accumulated: "",
    };

    const item: ResponsesOutputItem = {
      id: itemId,
      type: "reasoning",
      status: "in_progress",
      summary: [],
    };
    responseSnapshot.output.push(item);

    let intro = "";
    intro += formatSSE({
      type: "response.output_item.added",
      sequence_number: nextSeq(),
      output_index: outputIndex,
      item,
    });
    intro += formatSSE({
      type: "response.reasoning_summary_part.added",
      sequence_number: nextSeq(),
      item_id: itemId,
      output_index: outputIndex,
      summary_index: 0,
      part: { type: "summary_text", text: "" },
    });
    return { intro, block };
  }

  function closeToolBlock(toolBlock: Extract<OpenBlock, { kind: "tool" }>): string {
    let out = "";
    out += formatSSE({
      type: "response.function_call_arguments.done",
      sequence_number: nextSeq(),
      item_id: toolBlock.itemId,
      output_index: toolBlock.outputIndex,
      arguments: toolBlock.accumulatedArgs,
    });
    const idx = toolBlock.outputIndex;
    const finalItem: ResponsesOutputItem = {
      id: toolBlock.itemId,
      type: "function_call",
      call_id: toolBlock.callId,
      name: toolBlock.name,
      ...(toolBlock.namespace ? { namespace: toolBlock.namespace } : {}),
      arguments: toolBlock.accumulatedArgs,
      status: "completed",
    };
    responseSnapshot.output[idx] = finalItem;
    out += formatSSE({
      type: "response.output_item.done",
      sequence_number: nextSeq(),
      output_index: idx,
      item: finalItem,
    });
    return out;
  }

  function flushBufferedToolCalls(): string {
    if (bufferedToolsByIndex.size === 0) return "";
    let out = "";
    const ordered = Array.from(bufferedToolsByIndex.values()).sort(
      (a, b) => a.order - b.order,
    );
    bufferedToolsByIndex.clear();
    for (const buffered of ordered) {
      const outputIndex = ++streamState.outputIndex;
      const itemId = `fc_${responseId}_${outputIndex}`;
      const initialItem: ResponsesOutputItem = {
        id: itemId,
        type: "function_call",
        call_id: buffered.callId,
        name: buffered.name,
        ...(buffered.namespace ? { namespace: buffered.namespace } : {}),
        arguments: "",
        status: "in_progress",
      };
      responseSnapshot.output.push(initialItem);
      out += formatSSE({
        type: "response.output_item.added",
        sequence_number: nextSeq(),
        output_index: outputIndex,
        item: initialItem,
      });
      if (buffered.accumulatedArgs.length > 0) {
        out += formatSSE({
          type: "response.function_call_arguments.delta",
          sequence_number: nextSeq(),
          item_id: itemId,
          output_index: outputIndex,
          delta: buffered.accumulatedArgs,
        });
      }
      out += closeToolBlock({
        kind: "tool",
        outputIndex,
        toolIndex: buffered.toolIndex,
        itemId,
        callId: buffered.callId,
        name: buffered.name,
        namespace: buffered.namespace,
        accumulatedArgs: buffered.accumulatedArgs,
      });
    }
    return out;
  }

  function closeBlock(): string {
    if (!open) {
      return flushBufferedToolCalls();
    }
    let out = "";
    if (open.kind === "text") {
      out += formatSSE({
        type: "response.content_part.done",
        sequence_number: nextSeq(),
        item_id: open.itemId,
        output_index: open.outputIndex,
        content_index: open.contentIndex,
        part: { type: "output_text", text: open.accumulated },
      });
      const idx = open.outputIndex;
      const finalItem: ResponsesOutputItem = {
        id: open.itemId,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: open.accumulated }],
      };
      responseSnapshot.output[idx] = finalItem;
      out += formatSSE({
        type: "response.output_item.done",
        sequence_number: nextSeq(),
        output_index: idx,
        item: finalItem,
      });
    } else if (open.kind === "reasoning") {
      out += formatSSE({
        type: "response.reasoning_summary_text.done",
        sequence_number: nextSeq(),
        item_id: open.itemId,
        output_index: open.outputIndex,
        summary_index: open.summaryIndex,
        text: open.accumulated,
      });
      out += formatSSE({
        type: "response.reasoning_summary_part.done",
        sequence_number: nextSeq(),
        item_id: open.itemId,
        output_index: open.outputIndex,
        summary_index: open.summaryIndex,
        part: { type: "summary_text", text: open.accumulated },
      });
      const idx = open.outputIndex;
      const finalItem: ResponsesOutputItem = {
        id: open.itemId,
        type: "reasoning",
        status: "completed",
        summary: [{ type: "summary_text", text: open.accumulated }],
      };
      responseSnapshot.output[idx] = finalItem;
      out += formatSSE({
        type: "response.output_item.done",
        sequence_number: nextSeq(),
        output_index: idx,
        item: finalItem,
      });
    } else {
      out += closeToolBlock(open);
      open = null;
      out += flushBufferedToolCalls();
      return out;
    }
    open = null;
    return out;
  }

  function emitCompletion(): string {
    let out = "";
    out += closeBlock();
    if (usage) {
      streamState.usage = usage;
      responseSnapshot.usage = usage;
    }
    const incompleteReason =
      finishReason === "length"
        ? ("max_output_tokens" as const)
        : finishReason === "content_filter"
          ? ("content_filter" as const)
          : null;
    if (incompleteReason) {
      responseSnapshot.status = "incomplete";
      responseSnapshot.incomplete_details = { reason: incompleteReason };
      out += formatSSE({
        type: "response.incomplete",
        sequence_number: nextSeq(),
        response: cloneSnapshot(),
      });
    } else {
      responseSnapshot.status = "completed";
      out += formatSSE({
        type: "response.completed",
        sequence_number: nextSeq(),
        response: cloneSnapshot(),
      });
    }
    completed = true;
    return out;
  }

  function emitFailure(message: string): string {
    let out = closeBlock();
    if (usage) {
      streamState.usage = usage;
      responseSnapshot.usage = usage;
    }
    streamState.emptyFailureMessage = message;
    if (!deferEmptyFailure) {
      responseSnapshot.status = "failed";
      responseSnapshot.error = { code: "server_error", message };
      out += formatSSE({
        type: "response.failed",
        sequence_number: nextSeq(),
        response: cloneSnapshot(),
      });
    }
    completed = true;
    return out;
  }

  function handleReasoningDelta(text: string): string {
    if (!text) return "";
    pendingWhitespaceText = "";
    let out = "";
    if (open?.kind !== "reasoning") {
      if (open) out += closeBlock();
      const { intro, block } = openReasoningBlock();
      out += intro;
      open = block;
    }
    open.accumulated += text;
    out += formatSSE({
      type: "response.reasoning_summary_text.delta",
      sequence_number: nextSeq(),
      item_id: open.itemId,
      output_index: open.outputIndex,
      summary_index: open.summaryIndex,
      delta: text,
    });
    return out;
  }

  function handleTextDelta(text: string): string {
    if (!text) return "";
    let effectiveText = text;
    if (open?.kind !== "text") {
      // Hold leading whitespace until we see real text so a whitespace-only
      // stream (e.g. Gemini emitting "\n" then stopping) never opens a message
      // block or suppresses empty-completion retry/failure handling.
      if (pendingWhitespaceText.length > 0 || text.trim() === "") {
        pendingWhitespaceText += text;
        if (pendingWhitespaceText.trim() === "") {
          return "";
        }
        effectiveText = pendingWhitespaceText;
        pendingWhitespaceText = "";
      }
      let out = "";
      if (open) out += closeBlock();
      const { intro, block } = openTextBlock();
      out += intro;
      open = block;
      messageStarted = true;
      open.accumulated += effectiveText;
      out += formatSSE({
        type: "response.output_text.delta",
        sequence_number: nextSeq(),
        item_id: open.itemId,
        output_index: open.outputIndex,
        content_index: open.contentIndex,
        delta: effectiveText,
      });
      return out;
    }
    messageStarted = true;
    open.accumulated += effectiveText;
    return formatSSE({
      type: "response.output_text.delta",
      sequence_number: nextSeq(),
      item_id: open.itemId,
      output_index: open.outputIndex,
      content_index: open.contentIndex,
      delta: effectiveText,
    });
  }

  function handleToolCallDelta(
    index: number,
    delta: { id?: string; function?: { name?: string; arguments?: string } },
  ): string {
    pendingWhitespaceText = "";
    let out = "";

    // If another tool call is currently open on the wire, buffer deltas for
    // this tool index so we never have two items open simultaneously (Codex
    // CLI expects strict sequential added -> delta -> done per output item)
    // while still keeping interleaved argument deltas intact.
    if (open?.kind === "tool" && open.toolIndex !== index) {
      let buffered = bufferedToolsByIndex.get(index);
      if (!buffered) {
        const resolved = delta.function?.name
          ? restoreResponsesToolCallName(delta.function.name, toolNameMapping)
          : { name: "" };
        buffered = {
          toolIndex: index,
          callId: delta.id || `call_${Date.now()}_${index}`,
          hasUpstreamCallId: Boolean(delta.id),
          name: resolved.name,
          namespace: resolved.namespace,
          accumulatedArgs: "",
          order: bufferedToolOrder++,
        };
        bufferedToolsByIndex.set(index, buffered);
      } else {
        if (delta.id && !buffered.hasUpstreamCallId) {
          buffered.callId = delta.id;
          buffered.hasUpstreamCallId = true;
        }
        if (delta.function?.name && !buffered.name) {
          const resolved = restoreResponsesToolCallName(
            delta.function.name,
            toolNameMapping,
          );
          buffered.name = resolved.name;
          buffered.namespace = resolved.namespace;
        }
      }
      if (delta.function?.arguments) {
        buffered.accumulatedArgs += delta.function.arguments;
      }
      return "";
    }

    if (!open || open.kind !== "tool") {
      if (open) out += closeBlock();
      const outputIndex = ++streamState.outputIndex;
      const itemId = `fc_${responseId}_${outputIndex}`;
      const callId = delta.id || `call_${Date.now()}_${index}`;
      const resolved = delta.function?.name
        ? restoreResponsesToolCallName(delta.function.name, toolNameMapping)
        : { name: "" };

      const block: Extract<OpenBlock, { kind: "tool" }> = {
        kind: "tool",
        outputIndex,
        toolIndex: index,
        itemId,
        callId,
        name: resolved.name,
        namespace: resolved.namespace,
        accumulatedArgs: "",
      };
      open = block;

      const item: ResponsesOutputItem = {
        id: itemId,
        type: "function_call",
        call_id: callId,
        name: resolved.name,
        ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
        arguments: "",
        status: "in_progress",
      };
      responseSnapshot.output.push(item);

      out += formatSSE({
        type: "response.output_item.added",
        sequence_number: nextSeq(),
        output_index: outputIndex,
        item,
      });
    }

    const block = open;

    // Keep the snapshot's name up-to-date if the model streamed the name in
    // a later chunk (rare, but the OpenAI spec allows it).
    if (delta.function?.name && !block.name) {
      const resolved = restoreResponsesToolCallName(
        delta.function.name,
        toolNameMapping,
      );
      block.name = resolved.name;
      block.namespace = resolved.namespace;
      const item = responseSnapshot.output[block.outputIndex];
      if (item && item.type === "function_call") {
        item.name = block.name;
        if (block.namespace) {
          item.namespace = block.namespace;
        }
      }
    }

    if (delta.function?.arguments) {
      block.accumulatedArgs += delta.function.arguments;
      out += formatSSE({
        type: "response.function_call_arguments.delta",
        sequence_number: nextSeq(),
        item_id: block.itemId,
        output_index: block.outputIndex,
        delta: delta.function.arguments,
      });
    }

    return out;
  }

  // Buffer to collect raw SSE text, then parse synchronously per transform call
  const decoder = new TextDecoder();
  let sseBuffer = "";

  function finalizeStream(): string {
    let out = "";
    if (!streamState.sentInitial) out += emitInitial();
    if (!messageStarted) {
      const hasOutputTokens = (usage?.output_tokens ?? 0) > 0;
      if (finishReason === "length" && (reasoningStarted || hasOutputTokens)) {
        // Output budget was exhausted during reasoning before assistant text
        // or tool calls began. Surface a clean Responses `response.incomplete`
        // (`max_output_tokens`) instead of failing & retrying identically.
        out += emitCompletion();
        return out;
      }
      const abnormalFinish =
        finishReason !== null &&
        finishReason !== "stop" &&
        finishReason !== "tool_calls";
      if (sawAnyChoice || reasoningStarted || abnormalFinish || hasOutputTokens) {
        // Model returned chunks/tokens (e.g. only reasoning or empty stop)
        // without producing assistant text or tool calls. Fail the response
        // so Codex retries automatically instead of silently ending the turn.
        const deltaKeys = Array.from(observedDeltaKeys).join(",") || "none";
        console.warn(
          `[Codex StreamTransformer] Empty completion (model=${originalModel}, finish_reason=${finishReason ?? "null"}, output_tokens=${usage?.output_tokens ?? 0}, delta_keys=[${deltaKeys}])`,
        );
        const reasonHint = finishReason ? ` (finish_reason=${finishReason})` : "";
        out += emitFailure(
          `Model finished without producing assistant output or tool calls${reasonHint}.`,
        );
        return out;
      }
      // Completely empty synthetic stream (e.g. only [DONE]): emit an empty
      // placeholder text block so clients expecting at least one item don't choke.
      const { intro, block } = openTextBlock();
      out += intro;
      open = block;
      messageStarted = true;
    }
    out += emitCompletion();
    return out;
  }

  function processSSEBuffer(controller: TransformStreamDefaultController<string>): void {
    sseBuffer = sseBuffer.replace(/\r\n/g, "\n");
    while (true) {
      const frameEnd = sseBuffer.indexOf("\n\n");
      if (frameEnd === -1) break;
      const frame = sseBuffer.slice(0, frameEnd).trim();
      sseBuffer = sseBuffer.slice(frameEnd + 2);
      if (!frame) continue;

      const lines = frame.split("\n");
      let data = "";
      for (const line of lines) {
        if (line.startsWith("data: ")) {
          data += line.slice(6);
        } else if (line.startsWith("data:")) {
          data += line.slice(5);
        }
      }
      if (!data) continue;

      if (data === "[DONE]") {
        if (!completed) {
          const out = finalizeStream();
          if (out) controller.enqueue(out);
        }
        return;
      }

      try {
        const chunk = JSON.parse(data) as {
          choices?: CopilotStreamChoice[];
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
            reasoning_tokens?: number;
            prompt_tokens_details?: {
              cached_tokens?: number;
            };
            completion_tokens_details?: {
              reasoning_tokens?: number;
            };
          };
        };

        let out = "";
        if (!streamState.sentInitial) out += emitInitial();

        if (chunk.usage) {
          const cachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens;
          const reasoningTokens =
            typeof chunk.usage.reasoning_tokens === "number"
              ? chunk.usage.reasoning_tokens
              : chunk.usage.completion_tokens_details?.reasoning_tokens;
          usage = {
            input_tokens: chunk.usage.prompt_tokens ?? 0,
            output_tokens: chunk.usage.completion_tokens ?? 0,
            total_tokens: chunk.usage.total_tokens,
            ...(typeof cachedTokens === "number"
              ? { input_tokens_details: { cached_tokens: cachedTokens } }
              : {}),
            ...(typeof reasoningTokens === "number"
              ? { output_tokens_details: { reasoning_tokens: reasoningTokens } }
              : {}),
          };
        }

        const choice = chunk.choices?.[0];
        if (choice) {
          sawAnyChoice = true;
          const delta = choice.delta as Record<string, unknown> | undefined;
          if (delta && typeof delta === "object") {
            for (const key of Object.keys(delta)) {
              observedDeltaKeys.add(key);
            }
          }
          const reasoningDelta =
            choice.delta?.reasoning_text ??
            choice.delta?.reasoning_content ??
            choice.delta?.reasoning;
          if (typeof reasoningDelta === "string" && reasoningDelta !== "") {
            reasoningStarted = true;
            if (emitReasoning) {
              out += handleReasoningDelta(reasoningDelta);
            }
          }

          const textDelta = choice.delta?.content ?? choice.delta?.refusal;
          if (typeof textDelta === "string" && textDelta !== "") {
            out += handleTextDelta(textDelta);
          }

          if (choice.delta?.tool_calls) {
            for (const tc of choice.delta.tool_calls) {
              messageStarted = true;
              out += handleToolCallDelta(tc.index, {
                id: tc.id,
                function: tc.function,
              });
            }
          }
          if (choice.finish_reason) {
            finishReason = choice.finish_reason;
          }
        }

        if (out) controller.enqueue(out);
      } catch {
        // Skip malformed chunks (matches Claude transformer semantics).
      }
    }
  }

  return new TransformStream<Uint8Array, string>({
    transform(chunk, controller) {
      if (completed) return;
      sseBuffer += decoder.decode(chunk, { stream: true });
      processSSEBuffer(controller);
    },
    flush(controller) {
      if (completed) return;
      sseBuffer += decoder.decode();
      // Drain any straggler frame missing its trailing blank line.
      if (sseBuffer.trim()) {
        sseBuffer += "\n\n";
        processSSEBuffer(controller);
      }
      if (!completed) {
        const out = finalizeStream();
        if (out) controller.enqueue(out);
      }
    },
  });
}

/**
 * Build a single `response.failed` SSE frame for use when the upstream
 * Copilot request errors before any chunks were transformed. Exported so
 * the route handler can fall back to a Responses-style failure event when
 * `chatCompletionStream` itself throws.
 */
export function buildResponsesFailureSSE(
  originalModel: string,
  message: string,
): string {
  const responseId = `resp_${Date.now()}`;
  const snapshot: ResponsesResponse = {
    id: responseId,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "failed",
    model: originalModel,
    output: [],
    error: { code: "server_error", message },
    conversation_id: null,
  };
  let seq = 0;
  const created: ResponsesStreamEvent = {
    type: "response.created",
    sequence_number: seq++,
    response: { ...snapshot, status: "in_progress", error: null },
  };
  const failed: ResponsesStreamEvent = {
    type: "response.failed",
    sequence_number: seq++,
    response: snapshot,
  };
  return (
    `event: ${created.type}\ndata: ${JSON.stringify(created)}\n\n` +
    `event: ${failed.type}\ndata: ${JSON.stringify(failed)}\n\n`
  );
}
