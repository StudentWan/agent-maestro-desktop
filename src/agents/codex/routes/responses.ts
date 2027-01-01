import { Hono } from "hono";
import type { Context } from "hono";
import { stream } from "hono/streaming";
import { createParser } from "eventsource-parser";
import type { CopilotClient } from "../../../copilot/client";
import {
  inferCodexResponsesInitiator,
  type CopilotResponsesClient,
} from "../responses-client";
import { createResponsesItemIdNormalizer } from "../responses-stream";
import {
  compressLargeInlineImages,
  pruneOldInlineImages,
} from "../responses-history";
import type { InlineImageCompressor } from "../inline-image-compressor";
import { CopilotUpstreamError } from "../../../copilot/upstream-error";
import {
  IncompatibleEncryptedCompactionError,
  convertResponsesToOpenAIWithMapping,
} from "../converter/responses-to-openai";
import { convertOpenAIToResponses } from "../converter/openai-to-responses";
import {
  buildResponsesFailureSSEFromState,
  createResponsesStreamState,
  createResponsesStreamTransformer,
  type ResponsesStreamState,
} from "../converter/stream-transformer";
import {
  getSupportedReasoningEfforts,
  isLegacyCodexModel,
  markModelRequiresChatCompletions,
  prefersResponsesEndpoint,
  resolveCodexReasoningEffort,
} from "../models";
import {
  OpenAIPassthroughError,
  extractSafePassthroughHeaders,
  isOpenAIPassthroughModel,
  stripOpenAIModelPrefix,
  type OpenAIPassthroughClient,
} from "../openai-passthrough";
import type { ResponsesRequest } from "../converter/types";
import type { CopilotCompletionRequest } from "../../../copilot/types";

export interface CodexResponsesServices {
  responses: Pick<CopilotResponsesClient, "createResponse" | "createResponseStream">;
  chat?: Pick<CopilotClient, "chatCompletion" | "chatCompletionStream">;
  openai?: Pick<OpenAIPassthroughClient, "createResponse" | "createResponseStream">;
  isOpenAIPassthroughEnabled?: () => boolean;
  allowLegacyModels?: () => boolean;
  showGeminiReasoning?: boolean;
  /** Optional override for inline image compression (used by tests). */
  compressInlineImage?: InlineImageCompressor;
}

function resolveServices(
  raw: CodexResponsesServices | CopilotResponsesClient | null,
): CodexResponsesServices | null {
  if (!raw) return null;
  if ("responses" in raw) return raw;
  return { responses: raw };
}

function shouldFallbackToChatCompletions(error: unknown): boolean {
  if (!(error instanceof CopilotUpstreamError)) return false;
  if (error.status !== 400 && error.status !== 404) return false;
  const text = `${error.message}\n${error.body}`.toLowerCase();
  return (
    text.includes("unsupported_api_for_model") ||
    text.includes("not accessible via the /responses endpoint") ||
    text.includes("not supported on /responses")
  );
}

function summarizeRequestShape(body: ResponsesRequest): string {
  const keys = Object.keys(body);
  const inputTypes = Array.isArray(body.input)
    ? Array.from(
        new Set(
          body.input.map((i) =>
            i && typeof i === "object"
              ? (i.type ?? `role:${(i as { role?: string }).role ?? "unknown"}`)
              : typeof i,
          ),
        ),
      )
    : [typeof body.input];
  const toolTypes = Array.isArray(body.tools)
    ? Array.from(
        new Set(
          body.tools.map((t) =>
            t && typeof t === "object" ? (t.type ?? "unknown") : typeof t,
          ),
        ),
      )
    : [];
  return `keys=[${keys.join(",")}] inputTypes=[${inputTypes.join(",")}] toolTypes=[${toolTypes.join(",")}]`;
}

function isReasoningEffortRejectedError(error: unknown): boolean {
  if (!(error instanceof CopilotUpstreamError) || error.status !== 400) {
    return false;
  }
  const text = `${error.message}\n${error.body}`.toLowerCase();
  return text.includes("reasoning_effort");
}

function isStreamOptionsRejectedError(error: unknown): boolean {
  if (!(error instanceof CopilotUpstreamError) || error.status !== 400) {
    return false;
  }
  const text = `${error.message}\n${error.body}`.toLowerCase();
  return text.includes("stream_options") || text.includes("include_usage");
}

const GEMINI_MODEL_RE = /^(google\/)?gemini-/i;

function buildChatFallbackAttempts(
  baseRequest: CopilotCompletionRequest,
  modelId: string,
): CopilotCompletionRequest[] {
  const attempts: CopilotCompletionRequest[] = [baseRequest];
  const supportedEfforts = getSupportedReasoningEfforts(modelId);
  const canUseLowEffort = Boolean(supportedEfforts?.includes("low"));
  const isGemini = GEMINI_MODEL_RE.test(modelId);

  if (canUseLowEffort && baseRequest.reasoning_effort !== "low") {
    attempts.push({ ...baseRequest, reasoning_effort: "low" });
  }

  if (baseRequest.reasoning_effort !== undefined) {
    // Retry once without reasoning_effort (keeping tool_choice unchanged) so
    // text-only summary/answer turns can recover without forcing a tool call.
    const { reasoning_effort: _, ...withoutEffort } = baseRequest;
    attempts.push(withoutEffort);
  }

  // Never force tool_choice="required" for Gemini models: on final text-only
  // summary turns (after tools have already finished), forcing a tool call
  // sends Gemini into a runaway reasoning loop that burns the full 65k output
  // token budget until finish_reason="length" or SSE idle timeout.
  if (
    !isGemini &&
    Array.isArray(baseRequest.tools) &&
    baseRequest.tools.length > 0 &&
    (baseRequest.tool_choice === undefined || baseRequest.tool_choice === "auto")
  ) {
    attempts.push({
      ...baseRequest,
      ...(canUseLowEffort ? { reasoning_effort: "low" } : {}),
      tool_choice: "required",
    });
  } else if (attempts.length === 1) {
    // Ensure we still have one clean retry for models without reasoning_effort
    // (or Gemini requests where no reasoning_effort was set) without mutating
    // tool_choice.
    attempts.push({ ...baseRequest });
  }

  return attempts;
}

function isSubstantiveTransformedChunk(chunk: string): boolean {
  return (
    chunk.includes('"type":"response.output_text.delta"') ||
    chunk.includes('"type":"function_call"') ||
    chunk.includes('"type":"response.completed"') ||
    chunk.includes('"type":"response.incomplete"')
  );
}

/**
 * Flush live reasoning chunks immediately rather than holding them in
 * `preOutputBuffer` until assistant text or tool calls arrive. Holding
 * reasoning until the first `function_call` burst causes Codex to miss the
 * live reasoning phase and receive the completed reasoning simultaneously
 * with tool-call execution.
 */
function isStreamableTransformedChunk(chunk: string): boolean {
  return (
    isSubstantiveTransformedChunk(chunk) ||
    chunk.includes('"type":"response.reasoning_summary_text.delta"')
  );
}

/**
 * Register POST /codex/v1/responses — the OpenAI Responses API endpoint
 * Codex CLI calls.
 *
 * Forwarding strategy: pass the body through to Copilot's native
 * `/responses` endpoint. Streamed output item IDs are normalized so Codex
 * can reconcile deltas with completed items. We don't translate to ChatCompletions
 * because that path 400s for Responses-only models (gpt-5.5 et al.) with
 * `unsupported_api_for_model`. See `responses-client.ts` for the rationale.
 *
 * Mirrors the failure semantics of the Claude Messages route:
 *   - 401 when not authenticated
 *   - 400 on invalid JSON or rejected parameters (previous_response_id /
 *     conversation, since this proxy is stateless)
 *   - 502 on upstream errors in the non-streaming path
 *   - SSE-shaped error event in the streaming path so the Codex CLI parser
 *     surfaces something useful instead of just disconnecting
 *   - Sets logged{Model,Stream,InputTokens,OutputTokens} on the Hono
 *     context so request-logger can render the row
 */
function extractLoggedResponsesUsage(usage: unknown): {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
} {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return {};
  const rec = usage as {
    input_tokens?: unknown;
    output_tokens?: unknown;
    input_tokens_details?: { cached_tokens?: unknown } | null;
    output_tokens_details?: { reasoning_tokens?: unknown } | null;
  };
  const inputTokens =
    typeof rec.input_tokens === "number" ? rec.input_tokens : undefined;
  const outputTokens =
    typeof rec.output_tokens === "number" ? rec.output_tokens : undefined;
  const cached = rec.input_tokens_details?.cached_tokens;
  const reasoning = rec.output_tokens_details?.reasoning_tokens;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(typeof cached === "number" && cached > 0 ? { cachedTokens: cached } : {}),
    ...(typeof reasoning === "number" && reasoning > 0
      ? { reasoningTokens: reasoning }
      : {}),
  };
}

export function registerResponsesRoute(
  app: Hono,
  getClient: () => CodexResponsesServices | CopilotResponsesClient | null,
): void {
  app.post("/codex/v1/responses", async (c: Context) => {
    const services = resolveServices(getClient());
    if (!services) {
      return c.json(
        {
          error: {
            type: "authentication_error",
            code: "not_authenticated",
            message:
              "Not authenticated. Please log in via the Agent Maestro Desktop app.",
          },
        },
        401,
      );
    }

    let parsedBody: unknown;
    try {
      parsedBody = await c.req.json();
    } catch {
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            code: "invalid_json",
            message: "Invalid JSON in request body",
          },
        },
        400,
      );
    }

    if (
      parsedBody === null ||
      typeof parsedBody !== "object" ||
      Array.isArray(parsedBody)
    ) {
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            code: "invalid_json_object",
            message: "Request body must be a JSON object",
          },
        },
        400,
      );
    }

    let requestBody = parsedBody as ResponsesRequest;
    if (typeof requestBody.model !== "string" || !requestBody.model.trim()) {
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            code: "missing_model",
            message: "Field `model` is required",
          },
        },
        400,
      );
    }

    const originalModel = requestBody.model;
    const isStream = requestBody.stream === true;

    c.set("loggedModel", originalModel);
    c.set("loggedStream", isStream);
    const reasoningEffort = requestBody.reasoning?.effort;
    if (typeof reasoningEffort === "string" && reasoningEffort.length > 0) {
      c.set("loggedThinkingLevel", reasoningEffort);
    }

    if (requestBody.previous_response_id) {
      const message =
        "previous_response_id is not supported — Agent Maestro Desktop is stateless. Disable Codex's stored-conversation mode.";
      c.set("loggedError", message);
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            code: "unsupported_parameter",
            param: "previous_response_id",
            message,
          },
        },
        400,
      );
    }
    if (requestBody.conversation !== undefined && requestBody.conversation !== null) {
      const message =
        "conversation is not supported — Agent Maestro Desktop is stateless. Disable Codex's stored-conversation mode.";
      c.set("loggedError", message);
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            code: "unsupported_parameter",
            param: "conversation",
            message,
          },
        },
        400,
      );
    }

    if (typeof requestBody.input !== "string" && !Array.isArray(requestBody.input)) {
      const message = "Field `input` must be a string or an array";
      c.set("loggedError", message);
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            code: "invalid_input",
            param: "input",
            message,
          },
        },
        400,
      );
    }

    const handleViaChatCompletions = async () => {
      if (!services.chat) {
        throw new Error("ChatCompletions fallback client is not configured");
      }
      const chatClient = services.chat;
      const reasoningEffort = resolveCodexReasoningEffort(
        originalModel,
        requestBody.reasoning?.effort,
      );
      const { request: baseRequest, toolNameMapping } =
        convertResponsesToOpenAIWithMapping(requestBody, { reasoningEffort });
      const attempts = buildChatFallbackAttempts(baseRequest, originalModel);
      const abortController = new AbortController();
      const reqSignal = c.req.raw.signal;
      const onRequestAbort = () => abortController.abort();
      if (reqSignal) {
        if (reqSignal.aborted) {
          abortController.abort();
        } else {
          reqSignal.addEventListener("abort", onRequestAbort, { once: true });
        }
      }

      const chatInitiatorHeaders = {
        "X-Initiator": inferCodexResponsesInitiator(requestBody.input),
      };

      const openStreamWithReasoningFallback = async (
        req: CopilotCompletionRequest,
      ): Promise<Response> => {
        let currentReq = req;
        for (let retry = 0; retry < 3; retry++) {
          try {
            return await chatClient.chatCompletionStream(currentReq, {
              signal: abortController.signal,
              headers: chatInitiatorHeaders,
            });
          } catch (error) {
            if (currentReq.reasoning_effort && isReasoningEffortRejectedError(error)) {
              const { reasoning_effort: _, ...withoutEffort } = currentReq;
              currentReq = withoutEffort;
              continue;
            }
            if (currentReq.stream_options && isStreamOptionsRejectedError(error)) {
              const { stream_options: _, ...withoutStreamOptions } = currentReq;
              currentReq = withoutStreamOptions;
              continue;
            }
            throw error;
          }
        }
        return await chatClient.chatCompletionStream(currentReq, {
          signal: abortController.signal,
          headers: chatInitiatorHeaders,
        });
      };

      const completeWithReasoningFallback = async (
        req: CopilotCompletionRequest,
      ) => {
        try {
          return await chatClient.chatCompletion(req, {
            signal: abortController.signal,
            headers: chatInitiatorHeaders,
          });
        } catch (error) {
          if (req.reasoning_effort && isReasoningEffortRejectedError(error)) {
            const { reasoning_effort: _, ...withoutEffort } = req;
            return await chatClient.chatCompletion(withoutEffort, {
              signal: abortController.signal,
              headers: chatInitiatorHeaders,
            });
          }
          throw error;
        }
      };

      if (isStream) {
        const inputEstimate = Math.ceil(JSON.stringify(requestBody).length / 6);
        c.set("loggedInputTokens", inputEstimate);
        const emitReasoning =
          services.showGeminiReasoning !== false || !/^(google\/)?gemini-/i.test(originalModel);

        let firstUpstream: Response;
        try {
          firstUpstream = await openStreamWithReasoningFallback(attempts[0]);
        } catch (error) {
          reqSignal?.removeEventListener("abort", onRequestAbort);
          throw error;
        }
        if (!firstUpstream.body) {
          reqSignal?.removeEventListener("abort", onRequestAbort);
          return c.json(
            {
              error: {
                type: "api_error",
                code: "upstream_empty_body",
                message: "No response body from Copilot ChatCompletions API",
              },
            },
            502,
          );
        }

        const updateRequestLog = c.get("updateRequestLog");
        return stream(c, async (s) => {
          c.header("Content-Type", "text/event-stream");
          c.header("Cache-Control", "no-cache");
          c.header("Connection", "keep-alive");

          s.onAbort(() => {
            abortController.abort();
          });

          let sharedState: ResponsesStreamState | null = null;
          let streamedToClient = false;
          let lastFailureChunks: string[] = [];
          let lastFailureMessage =
            "Model finished without producing assistant output or tool calls.";

          try {
            for (let attemptIdx = 0; attemptIdx < attempts.length; attemptIdx++) {
              if (abortController.signal.aborted) return;
              const hasMoreAttempts = attemptIdx + 1 < attempts.length;
              let upstream: Response;
              try {
                upstream =
                  attemptIdx === 0
                    ? firstUpstream
                    : await openStreamWithReasoningFallback(attempts[attemptIdx]);
              } catch (error) {
                if (abortController.signal.aborted) return;
                console.warn(
                  `[Codex Responses Route] ChatCompletions recovery attempt ${attemptIdx + 1} failed to connect:`,
                  error instanceof Error ? error.message : String(error),
                );
                continue;
              }

              if (!upstream.body) continue;

              const attemptState: ResponsesStreamState = streamedToClient
                ? (sharedState ?? createResponsesStreamState())
                : createResponsesStreamState();
              sharedState = attemptState;

              const reader = upstream.body
                .pipeThrough(
                  createResponsesStreamTransformer(originalModel, {
                    emitReasoning,
                    toolNameMapping,
                    state: attemptState,
                    deferEmptyFailure: hasMoreAttempts,
                  }),
                )
                .getReader();

              const preOutputBuffer: string[] = [];
              let sawSubstantiveOutput = false;
              let sawFailure = false;
              let streamDone = false;

              try {
                while (true) {
                  if (abortController.signal.aborted) break;
                  const { done, value } = await reader.read();
                  if (done) {
                    streamDone = true;
                    break;
                  }
                  if (isSubstantiveTransformedChunk(value)) {
                    sawSubstantiveOutput = true;
                  }
                  if (value.includes('"type":"response.failed"')) {
                    sawFailure = true;
                    if (streamedToClient) {
                      await s.write(value);
                    } else {
                      preOutputBuffer.push(value);
                    }
                    continue;
                  }
                  if (streamedToClient) {
                    await s.write(value);
                    continue;
                  }

                  preOutputBuffer.push(value);
                  if (isStreamableTransformedChunk(value)) {
                    streamedToClient = true;
                    for (const buffered of preOutputBuffer) {
                      await s.write(buffered);
                    }
                    preOutputBuffer.length = 0;
                  }
                }
              } catch (error) {
                if (abortController.signal.aborted) return;
                console.error("[Codex Responses Route] ChatCompletions stream error:", error);
                const interruptedMsg =
                  error instanceof Error && error.message
                    ? `Copilot ChatCompletions stream interrupted: ${error.message}`
                    : "Copilot ChatCompletions stream interrupted before completion";
                lastFailureMessage = interruptedMsg;
                if (streamedToClient) {
                  await s
                    .write(
                      buildResponsesFailureSSEFromState(
                        originalModel,
                        attemptState,
                        interruptedMsg,
                      ),
                    )
                    .catch(() => {});
                  return;
                }
                sawFailure = true;
              } finally {
                if (!streamDone) {
                  await reader.cancel().catch(() => {});
                }
                reader.releaseLock();
              }

              if (abortController.signal.aborted) return;

              if (attemptState.emptyFailureMessage) {
                sawFailure = true;
                lastFailureMessage = attemptState.emptyFailureMessage;
              }

              if (sawSubstantiveOutput) {
                return;
              }

              if (!sawFailure) {
                for (const buffered of preOutputBuffer) {
                  await s.write(buffered);
                }
                return;
              }

              if (!streamedToClient) {
                if (!hasMoreAttempts) {
                  lastFailureChunks = preOutputBuffer;
                }
                sharedState = null;
              } else if (!hasMoreAttempts) {
                // Final attempt already emitted `response.failed` directly to the stream.
                return;
              }

              if (hasMoreAttempts) {
                console.warn(
                  `[Codex Responses Route] Empty ChatCompletions stream for model=${originalModel} (attempt ${attemptIdx + 1}/${attempts.length}); retrying with fallback parameters`,
                );
              }
            }

            if (abortController.signal.aborted) return;

            if (streamedToClient) {
              const finalState = sharedState ?? createResponsesStreamState();
              await s.write(
                buildResponsesFailureSSEFromState(originalModel, finalState, lastFailureMessage),
              );
              return;
            }

            if (lastFailureChunks.length > 0) {
              for (const chunk of lastFailureChunks) {
                await s.write(chunk);
              }
              return;
            }

            await s.write(
              buildResponsesFailureSSEFromState(
                originalModel,
                createResponsesStreamState(),
                lastFailureMessage,
              ),
            );
          } finally {
            reqSignal?.removeEventListener("abort", onRequestAbort);
            if (updateRequestLog && sharedState?.usage) {
              const metrics = extractLoggedResponsesUsage(sharedState.usage);
              updateRequestLog(metrics);
            }
          }
        });
      }

      try {
        let lastResponsesPayload = convertOpenAIToResponses(
          await completeWithReasoningFallback(attempts[0]),
          originalModel,
          { toolNameMapping },
        );
        for (let attemptIdx = 1; attemptIdx < attempts.length; attemptIdx++) {
          if (abortController.signal.aborted) break;
          if (lastResponsesPayload.output.length > 0) break;
          console.warn(
            `[Codex Responses Route] Empty ChatCompletions response for model=${originalModel} (attempt ${attemptIdx}/${attempts.length}); retrying with fallback parameters`,
          );
          const retryCompletion = await completeWithReasoningFallback(attempts[attemptIdx]);
          lastResponsesPayload = convertOpenAIToResponses(
            retryCompletion,
            originalModel,
            { toolNameMapping },
          );
        }

        if (lastResponsesPayload.usage) {
          const metrics = extractLoggedResponsesUsage(lastResponsesPayload.usage);
          if (metrics.inputTokens !== undefined) c.set("loggedInputTokens", metrics.inputTokens);
          if (metrics.outputTokens !== undefined) c.set("loggedOutputTokens", metrics.outputTokens);
          if (metrics.cachedTokens !== undefined) c.set("loggedCachedTokens", metrics.cachedTokens);
          if (metrics.reasoningTokens !== undefined) c.set("loggedReasoningTokens", metrics.reasoningTokens);
        }
        return c.json(lastResponsesPayload);
      } finally {
        reqSignal?.removeEventListener("abort", onRequestAbort);
      }
    };

    const handleViaNativeResponses = async () => {
      const abortController = new AbortController();
      const reqSignal = c.req.raw.signal;
      const onRequestAbort = () => abortController.abort();
      if (reqSignal) {
        if (reqSignal.aborted) {
          abortController.abort();
        } else {
          reqSignal.addEventListener("abort", onRequestAbort, { once: true });
        }
      }

      if (isStream) {
        let upstream: Response;
        let nativeToolNameMapping: Awaited<
          ReturnType<typeof services.responses.createResponseStream>
        >["toolNameMapping"];
        try {
          ({ response: upstream, toolNameMapping: nativeToolNameMapping } =
            await services.responses.createResponseStream(requestBody, {
              signal: abortController.signal,
            }));
        } catch (error) {
          reqSignal?.removeEventListener("abort", onRequestAbort);
          throw error;
        }

        if (!upstream.body) {
          reqSignal?.removeEventListener("abort", onRequestAbort);
          return c.json(
            {
              error: {
                type: "api_error",
                code: "upstream_empty_body",
                message: "No response body from Copilot Responses API",
              },
            },
            502,
          );
        }

        // Rough estimate so request-logger has something to show. The
        // upstream `response.completed` event carries the real usage; the
        // logger only needs a coarse number while the row is in flight.
        const inputEstimate = Math.ceil(JSON.stringify(requestBody).length / 6);
        c.set("loggedInputTokens", inputEstimate);

        const reader = upstream.body
          .pipeThrough(
            createResponsesItemIdNormalizer({
              toolNameMapping: nativeToolNameMapping,
            }),
          )
          .getReader();
        const updateRequestLog = c.get("updateRequestLog");

        return stream(c, async (s) => {
          c.header("Content-Type", "text/event-stream");
          c.header("Cache-Control", "no-cache");
          c.header("Connection", "keep-alive");

          s.onAbort(() => {
            abortController.abort();
          });

          let finalInputTokens: number | undefined;
          let finalOutputTokens: number | undefined;
          let finalCachedTokens: number | undefined;
          let finalReasoningTokens: number | undefined;
          let finalStreamError: string | undefined;
          let maxSequenceNumber = -1;
          let lastResponseId: string | undefined;
          let wroteAnyBytes = false;
          let recentTail = "";
          let streamDone = false;

          const sseParser = createParser({
            onEvent(event) {
              const payload = event.data.trim();
              if (!payload || payload === "[DONE]") return;
              try {
                const parsed = JSON.parse(payload) as {
                  type?: string;
                  sequence_number?: unknown;
                  response?: {
                    id?: unknown;
                    usage?: unknown;
                    error?: { message?: unknown };
                  };
                  error?: { message?: unknown };
                  message?: unknown;
                };
                if (
                  typeof parsed.sequence_number === "number" &&
                  parsed.sequence_number > maxSequenceNumber
                ) {
                  maxSequenceNumber = parsed.sequence_number;
                }
                if (typeof parsed.response?.id === "string" && parsed.response.id.length > 0) {
                  lastResponseId = parsed.response.id;
                }
                if (
                  parsed.type === "response.completed" ||
                  parsed.type === "response.incomplete"
                ) {
                  const metrics = extractLoggedResponsesUsage(parsed.response?.usage);
                  if (metrics.inputTokens !== undefined) finalInputTokens = metrics.inputTokens;
                  if (metrics.outputTokens !== undefined) finalOutputTokens = metrics.outputTokens;
                  if (metrics.cachedTokens !== undefined) finalCachedTokens = metrics.cachedTokens;
                  if (metrics.reasoningTokens !== undefined) {
                    finalReasoningTokens = metrics.reasoningTokens;
                  }
                } else if (parsed.type === "response.failed") {
                  const msg = parsed.response?.error?.message ?? parsed.message;
                  if (typeof msg === "string" && msg.trim().length > 0) {
                    finalStreamError = msg.trim().slice(0, 300);
                  }
                }
              } catch {
                // Ignore non-JSON SSE payloads.
              }
            },
          });

          try {
            while (true) {
              if (abortController.signal.aborted) break;
              const { done, value } = await reader.read();
              if (done) {
                streamDone = true;
                break;
              }
              if (value && value.length > 0) {
                wroteAnyBytes = true;
                recentTail = (recentTail + value).slice(-4);
                sseParser.feed(value);
                await s.write(value);
              }
            }
          } catch (error) {
            if (!abortController.signal.aborted) {
              console.error("[Codex Responses Route] Stream error:", error);
              const safeMsg = "Copilot upstream stream interrupted before completion";
              finalStreamError = safeMsg;
              const failed = {
                type: "response.failed",
                sequence_number: maxSequenceNumber + 1,
                response: {
                  id: lastResponseId ?? `resp_${Date.now()}`,
                  object: "response",
                  created_at: Math.floor(Date.now() / 1000),
                  status: "failed",
                  model: originalModel,
                  output: [],
                  error: { code: "upstream_stream_interrupted", message: safeMsg },
                },
              };
              const endedWithEventBoundary =
                recentTail.endsWith("\n\n") || recentTail.endsWith("\r\n\r\n");
              const leadingSeparator = wroteAnyBytes && !endedWithEventBoundary ? "\n\n" : "";
              await s
                .write(`${leadingSeparator}event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`)
                .catch(() => {});
            }
          } finally {
            reqSignal?.removeEventListener("abort", onRequestAbort);
            if (!streamDone) {
              await reader.cancel().catch(() => {});
            }
            reader.releaseLock();
            if (
              updateRequestLog &&
              (finalInputTokens !== undefined ||
                finalOutputTokens !== undefined ||
                finalCachedTokens !== undefined ||
                finalReasoningTokens !== undefined ||
                finalStreamError !== undefined)
            ) {
              updateRequestLog({
                ...(finalInputTokens !== undefined ? { inputTokens: finalInputTokens } : {}),
                ...(finalOutputTokens !== undefined ? { outputTokens: finalOutputTokens } : {}),
                ...(finalCachedTokens !== undefined ? { cachedTokens: finalCachedTokens } : {}),
                ...(finalReasoningTokens !== undefined
                  ? { reasoningTokens: finalReasoningTokens }
                  : {}),
                ...(finalStreamError !== undefined ? { error: finalStreamError } : {}),
              });
            }
          }
        });
      }

      try {
        const responseJson = (await services.responses.createResponse(requestBody, {
          signal: abortController.signal,
        })) as {
          usage?: unknown;
        };
        if (responseJson.usage) {
          const metrics = extractLoggedResponsesUsage(responseJson.usage);
          if (metrics.inputTokens !== undefined) c.set("loggedInputTokens", metrics.inputTokens);
          if (metrics.outputTokens !== undefined) c.set("loggedOutputTokens", metrics.outputTokens);
          if (metrics.cachedTokens !== undefined) c.set("loggedCachedTokens", metrics.cachedTokens);
          if (metrics.reasoningTokens !== undefined) {
            c.set("loggedReasoningTokens", metrics.reasoningTokens);
          }
        }
        return c.json(responseJson);
      } finally {
        reqSignal?.removeEventListener("abort", onRequestAbort);
      }
    };

    const handleViaOpenAIPassthrough = async () => {
      const enabled = services.isOpenAIPassthroughEnabled
        ? services.isOpenAIPassthroughEnabled()
        : Boolean(services.openai);
      if (!enabled || !services.openai) {
        const message =
          "OpenAI passthrough is disabled. Enable 'Route openai/* models directly to OpenAI / ChatGPT' in Agent Maestro Settings.";
        c.set("loggedError", message);
        return c.json(
          {
            error: {
              type: "permission_error",
              code: "openai_passthrough_disabled",
              message,
            },
          },
          403,
        );
      }

      const abortController = new AbortController();
      const reqSignal = c.req.raw.signal;
      const onRequestAbort = () => abortController.abort();
      if (reqSignal) {
        if (reqSignal.aborted) {
          abortController.abort();
        } else {
          reqSignal.addEventListener("abort", onRequestAbort, { once: true });
        }
      }

      try {
        if (isStream) {
          const upstream = await services.openai.createResponseStream(
            requestBody,
            c.req.raw.headers,
            { signal: abortController.signal },
          );

          if (!upstream.body) {
            const message = "No response body from OpenAI Responses API";
            c.set("loggedError", message);
            return c.json(
              {
                error: {
                  type: "api_error",
                  code: "upstream_empty_body",
                  message,
                },
              },
              502,
            );
          }

          const inputEstimate = Math.ceil(JSON.stringify(requestBody).length / 6);
          c.set("loggedInputTokens", inputEstimate);

          const safeRespHeaders = extractSafePassthroughHeaders(upstream.headers);
          for (const [k, v] of Object.entries(safeRespHeaders)) {
            c.header(k, v);
          }

          const reader = upstream.body.getReader();
          const updateRequestLog = c.get("updateRequestLog");

          return stream(c, async (s) => {
            c.header("Content-Type", "text/event-stream");
            c.header("Cache-Control", "no-cache");
            c.header("Connection", "keep-alive");

            s.onAbort(() => {
              abortController.abort();
            });

            let finalInputTokens: number | undefined;
            let finalOutputTokens: number | undefined;
            let finalCachedTokens: number | undefined;
            let finalReasoningTokens: number | undefined;
            let finalStreamError: string | undefined;
            let maxSequenceNumber = -1;
            let lastResponseId: string | undefined;
            let wroteAnyBytes = false;
            let recentTail = "";

            const decoder = new TextDecoder();
            const sseParser = createParser({
              onEvent(event) {
                const payload = event.data.trim();
                if (!payload || payload === "[DONE]") return;
                try {
                  const parsed = JSON.parse(payload) as {
                    type?: string;
                    sequence_number?: unknown;
                    response?: {
                      id?: unknown;
                      usage?: unknown;
                      error?: { message?: unknown };
                    };
                    error?: { message?: unknown };
                    message?: unknown;
                  };
                  if (
                    typeof parsed.sequence_number === "number" &&
                    parsed.sequence_number > maxSequenceNumber
                  ) {
                    maxSequenceNumber = parsed.sequence_number;
                  }
                  if (typeof parsed.response?.id === "string" && parsed.response.id.length > 0) {
                    lastResponseId = parsed.response.id;
                  }
                  if (
                    parsed.type === "response.completed" ||
                    parsed.type === "response.incomplete"
                  ) {
                    const metrics = extractLoggedResponsesUsage(parsed.response?.usage);
                    if (metrics.inputTokens !== undefined) finalInputTokens = metrics.inputTokens;
                    if (metrics.outputTokens !== undefined) finalOutputTokens = metrics.outputTokens;
                    if (metrics.cachedTokens !== undefined) finalCachedTokens = metrics.cachedTokens;
                    if (metrics.reasoningTokens !== undefined) {
                      finalReasoningTokens = metrics.reasoningTokens;
                    }
                  } else if (parsed.type === "response.failed") {
                    const msg = parsed.response?.error?.message ?? parsed.message;
                    if (typeof msg === "string" && msg.trim().length > 0) {
                      finalStreamError = msg.trim().slice(0, 300);
                    }
                  } else if (parsed.type === "error") {
                    const msg = parsed.error?.message ?? parsed.message;
                    if (typeof msg === "string" && msg.trim().length > 0) {
                      finalStreamError = msg.trim().slice(0, 300);
                    }
                  }
                } catch {
                  // Ignore non-JSON events
                }
              },
            });

            let streamDone = false;
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) {
                  streamDone = true;
                  break;
                }
                if (value && value.byteLength > 0) {
                  wroteAnyBytes = true;
                  const textChunk = decoder.decode(value, { stream: true });
                  if (textChunk.length > 0) {
                    recentTail = (recentTail + textChunk).slice(-4);
                  }
                  sseParser.feed(textChunk);
                  await s.write(value);
                }
              }
              sseParser.feed(decoder.decode());
            } catch (error) {
              if (!abortController.signal.aborted) {
                const safeMsg = "OpenAI upstream stream interrupted before completion";
                console.error(
                  `[Codex OpenAI Passthrough] Stream read error (model=${originalModel}):`,
                  error instanceof Error ? error.name : "unknown_error",
                );
                finalStreamError = safeMsg;
                const failed = {
                  type: "response.failed",
                  sequence_number: maxSequenceNumber + 1,
                  response: {
                    id: lastResponseId ?? `resp_${Date.now()}`,
                    object: "response",
                    created_at: Math.floor(Date.now() / 1000),
                    status: "failed",
                    model: originalModel,
                    output: [],
                    error: { code: "upstream_stream_interrupted", message: safeMsg },
                  },
                };
                const endedWithEventBoundary = recentTail.endsWith("\n\n") || recentTail.endsWith("\r\n\r\n");
                const leadingSeparator = wroteAnyBytes && !endedWithEventBoundary ? "\n\n" : "";
                await s
                  .write(`${leadingSeparator}event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`)
                  .catch(() => {});
              }
            } finally {
              reqSignal?.removeEventListener("abort", onRequestAbort);
              if (!streamDone) {
                await reader.cancel().catch(() => {});
              }
              reader.releaseLock();
              if (
                updateRequestLog &&
                (finalInputTokens !== undefined ||
                  finalOutputTokens !== undefined ||
                  finalCachedTokens !== undefined ||
                  finalReasoningTokens !== undefined ||
                  finalStreamError !== undefined)
              ) {
                updateRequestLog({
                  ...(finalInputTokens !== undefined ? { inputTokens: finalInputTokens } : {}),
                  ...(finalOutputTokens !== undefined ? { outputTokens: finalOutputTokens } : {}),
                  ...(finalCachedTokens !== undefined ? { cachedTokens: finalCachedTokens } : {}),
                  ...(finalReasoningTokens !== undefined
                    ? { reasoningTokens: finalReasoningTokens }
                    : {}),
                  ...(finalStreamError !== undefined ? { error: finalStreamError } : {}),
                });
              }
            }
          });
        }

        const responseJson = (await services.openai.createResponse(
          requestBody,
          c.req.raw.headers,
          { signal: abortController.signal },
        )) as {
          usage?: unknown;
        };
        reqSignal?.removeEventListener("abort", onRequestAbort);
        if (responseJson.usage) {
          const metrics = extractLoggedResponsesUsage(responseJson.usage);
          if (metrics.inputTokens !== undefined) c.set("loggedInputTokens", metrics.inputTokens);
          if (metrics.outputTokens !== undefined) c.set("loggedOutputTokens", metrics.outputTokens);
          if (metrics.cachedTokens !== undefined) c.set("loggedCachedTokens", metrics.cachedTokens);
          if (metrics.reasoningTokens !== undefined) {
            c.set("loggedReasoningTokens", metrics.reasoningTokens);
          }
        }
        return c.json(responseJson);
      } catch (error) {
        reqSignal?.removeEventListener("abort", onRequestAbort);
        if (error instanceof OpenAIPassthroughError) {
          for (const [k, v] of Object.entries(error.responseHeaders)) {
            c.header(k, v);
          }
          c.set("loggedError", error.safeMessage);
          c.set("loggedUpstreamError", {
            status: error.status,
            body: JSON.stringify({
              error: {
                type: error.errorType,
                code: error.errorCode,
                message: error.safeMessage,
              },
            }),
          });
          console.error(
            `[Codex OpenAI Passthrough] Upstream error (model=${originalModel}, status=${error.status}, code=${error.errorCode}):`,
            error.safeMessage,
          );
          return c.json(
            {
              error: {
                type: error.errorType,
                code: error.errorCode,
                message: error.safeMessage,
              },
            },
            error.status as 400 | 401 | 403 | 429 | 500 | 502 | 503,
          );
        }

        const safeMsg =
          error instanceof Error && error.name === "AbortError"
            ? "Request aborted"
            : "OpenAI upstream request failed";
        c.set("loggedError", safeMsg);
        console.error(
          `[Codex OpenAI Passthrough] Transport error (model=${originalModel}):`,
          error instanceof Error ? error.name : "unknown_error",
        );
        return c.json(
          {
            error: {
              type: "api_error",
              code: "upstream_request_failed",
              message: safeMsg,
            },
          },
          502,
        );
      }
    };

    const legacyAllowed = services.allowLegacyModels
      ? services.allowLegacyModels()
      : false;
    if (
      !legacyAllowed &&
      typeof originalModel === "string" &&
      isLegacyCodexModel(stripOpenAIModelPrefix(originalModel))
    ) {
      const message = `Legacy model "${originalModel}" is disabled. Switch to a newer model, or enable "Show legacy Codex models" in Agent Maestro Settings.`;
      c.set("loggedError", message);
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            code: "legacy_model_disabled",
            message,
          },
        },
        400,
      );
    }

    if (isOpenAIPassthroughModel(originalModel)) {
      return await handleViaOpenAIPassthrough();
    }

    // Copilot's upstream gateway enforces an HTTP payload size limit (~6-7 MB)
    // regardless of the model's token context window. Even a single high-DPI
    // PNG screenshot (5-6 MB base64) or a few `view_image` calls can trigger
    // HTTP 413 at <10% token usage. First re-encode oversized inline images to
    // compact JPEG so the model still sees them; then prune the oldest inline
    // images only if the request still exceeds our safe byte budget; finally,
    // if upstream still returns HTTP 413, retry after aggressive compression
    // and (as a last resort) omitting any remaining inline images.
    const proactiveCompressed = compressLargeInlineImages(requestBody, {
      compressor: services.compressInlineImage,
    });
    if (proactiveCompressed) {
      console.warn(
        `[Codex Responses Route] Compressed ${proactiveCompressed.compressedCount} inline image(s) (saved ~${Math.round(proactiveCompressed.savedBytes / 1024)} KB) for model=${originalModel} to avoid upstream 413`,
      );
      requestBody = proactiveCompressed.request;
    }

    const proactivePruned = pruneOldInlineImages(requestBody);
    if (proactivePruned) {
      console.warn(
        `[Codex Responses Route] Pruned ${proactivePruned.omittedCount} older inline image(s) (~${Math.round(proactivePruned.savedBytes / 1024)} KB) for model=${originalModel} to avoid upstream 413`,
      );
      requestBody = proactivePruned.request;
    }

    const executeCopilotRequest = async () => {
      const useNativeResponses =
        !services.chat || prefersResponsesEndpoint(originalModel);

      if (useNativeResponses) {
        try {
          return await handleViaNativeResponses();
        } catch (error) {
          if (services.chat && shouldFallbackToChatCompletions(error)) {
            console.warn(
              `[Codex Responses Route] Model "${originalModel}" rejected by /responses; falling back to /chat/completions`,
            );
            markModelRequiresChatCompletions(originalModel);
            return await handleViaChatCompletions();
          }
          throw error;
        }
      }

      return await handleViaChatCompletions();
    };

    try {
      try {
        return await executeCopilotRequest();
      } catch (error) {
        if (error instanceof CopilotUpstreamError && error.status === 413) {
          const fallbackCompressed = compressLargeInlineImages(requestBody, {
            force: true,
            compressor: services.compressInlineImage,
          });
          if (fallbackCompressed) {
            console.warn(
              `[Codex Responses Route] Upstream returned 413 for model=${originalModel}; retrying after aggressively compressing ${fallbackCompressed.compressedCount} inline image(s) (saved ~${Math.round(fallbackCompressed.savedBytes / 1024)} KB)`,
            );
            requestBody = fallbackCompressed.request;
            try {
              return await executeCopilotRequest();
            } catch (retryErr) {
              if (!(retryErr instanceof CopilotUpstreamError && retryErr.status === 413)) {
                throw retryErr;
              }
            }
          }
          const fallbackPruned = pruneOldInlineImages(requestBody, { dropAll: true });
          if (fallbackPruned) {
            console.warn(
              `[Codex Responses Route] Upstream returned 413 for model=${originalModel}; retrying once after omitting ${fallbackPruned.omittedCount} remaining inline image(s) (~${Math.round(fallbackPruned.savedBytes / 1024)} KB)`,
            );
            requestBody = fallbackPruned.request;
            return await executeCopilotRequest();
          }
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof IncompatibleEncryptedCompactionError) {
        c.set("loggedError", error.message);
        return c.json(
          {
            error: {
              type: "invalid_request_error",
              code: error.code,
              message: error.message,
            },
          },
          400,
        );
      }

      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[Codex Responses Route] Error (model=${originalModel}, ${summarizeRequestShape(requestBody)}):`,
        message,
      );
      c.set("loggedError", message);
      if (error instanceof CopilotUpstreamError) {
        c.set("loggedUpstreamError", { status: error.status, body: error.body });
      }

      // Detect context-window overflow from upstream. Treats both an
      // explicit 413 (request body too large to even parse) and any
      // 4xx/5xx whose body mentions context-length/payload-size as a
      // signal Codex CLI should auto-compact. Mirrors the same treatment
      // we give Claude in `src/agents/claude/routes/messages.ts` for
      // context_length_exceeded — without this Codex just dies with a
      // raw "server_error" on long sessions and loses the conversation.
      const isContextExceeded = isContextWindowExceededError(error, message);
      const errorCode = resolveUpstreamErrorCode(error, isContextExceeded);
      const errorMessage = isContextExceeded
        ? "Model context window exceeded; compact and retry."
        : message;

      if (isStream) {
        // Codex CLI is mid-SSE; emit a minimal `response.failed` event so
        // its parser surfaces the reason instead of "stream disconnected
        // before completion".
        return stream(c, async (s) => {
          c.header("Content-Type", "text/event-stream");
          c.header("Cache-Control", "no-cache");
          c.header("Connection", "keep-alive");
          const responseId = `resp_${Date.now()}`;
          const created = {
            type: "response.created",
            sequence_number: 0,
            response: {
              id: responseId,
              object: "response",
              created_at: Math.floor(Date.now() / 1000),
              status: "in_progress",
              model: originalModel,
              output: [],
              error: null,
            },
          };
          const failed = {
            type: "response.failed",
            sequence_number: 1,
            response: {
              id: responseId,
              object: "response",
              created_at: Math.floor(Date.now() / 1000),
              status: "failed",
              model: originalModel,
              output: [],
              error: { code: errorCode, message: errorMessage },
            },
          };
          await s.write(
            `event: response.created\ndata: ${JSON.stringify(created)}\n\n`,
          );
          await s.write(
            `event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`,
          );
        });
      }

      if (isContextExceeded) {
        // For non-streaming, return a 200 with status:"incomplete" carrying
        // the same code so Codex's non-stream client treats it as a clean
        // compaction signal rather than a transport-level 502 (which it
        // logs and aborts on).
        return c.json({
          id: `resp_${Date.now()}`,
          object: "response",
          created_at: Math.floor(Date.now() / 1000),
          status: "incomplete",
          incomplete_details: { reason: "context_length_exceeded" },
          model: originalModel,
          output: [],
          error: { code: errorCode, message: errorMessage },
        });
      }

      return c.json(
        {
          error: {
            type: "api_error",
            code: "upstream_error",
            message: `Copilot Responses API request failed: ${message}`,
          },
        },
        502,
      );
    }
  });
}

const CONTEXT_EXCEEDED_PATTERNS =
  /context.*(length|window|limit)|too many tokens|payload[\s_-]?too[\s_-]?large|prompt.*too.*long|max(?:imum)?[\s_-]?tokens.*(?:exceeded|limit)|exceeds[\s_-]?(?:the[\s_-]?)?(?:max(?:imum)?[\s_-]?tokens|context)/i;

function isContextWindowExceededError(error: unknown, message: string): boolean {
  if (error instanceof CopilotUpstreamError) {
    if (error.status === 413) return true;
    if (CONTEXT_EXCEEDED_PATTERNS.test(error.body)) return true;
  }
  return CONTEXT_EXCEEDED_PATTERNS.test(message);
}

/**
 * Classify upstream failures into OpenAI Responses error codes. Deterministic
 * 4xx request errors (other than 408/429/413/context-length) use
 * `invalid_request_error` rather than `server_error` so Codex CLI surfaces the
 * failure immediately instead of retrying 5 times with backoff.
 */
function resolveUpstreamErrorCode(
  error: unknown,
  isContextExceeded: boolean,
): string {
  if (isContextExceeded) {
    return "context_length_exceeded";
  }
  if (
    error instanceof CopilotUpstreamError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  ) {
    return "invalid_request_error";
  }
  return "server_error";
}
