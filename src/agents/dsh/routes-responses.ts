import type { Context, Hono } from "hono";
import { stream } from "hono/streaming";
import { createParser } from "eventsource-parser";
import type { CopilotClient } from "../../copilot/client";
import {
  buildCopilotHeaders,
  buildCopilotStreamHeaders,
} from "../../copilot/headers";
import {
  CopilotUpstreamError,
  truncateUpstreamBody,
} from "../../copilot/upstream-error";
import {
  compressLargeInlineImages,
  hasEncryptedCompactionItem,
  isHistoryOwnershipError,
  prepareHistoryRecovery,
  pruneOldInlineImages,
} from "../../copilot/responses-history";
import { createResponsesItemIdStabilizer } from "../../copilot/responses-stream-id";
import { COPILOT_DEFAULT_API_BASE_URL } from "../../shared/constants";
import {
  extractResponsesUsageMetrics,
  formatUpstreamErrorPayload,
  hasResponsesVisionInput,
  inferResponsesInitiator,
  isPlainObject,
  resolveDshSessionId,
  resolveUpstreamStatus,
  sanitizeDshResponsesBody,
  type DshRoutesOptions,
} from "./shared";

export function registerDshResponsesRoute(
  app: Hono,
  getClient: () => CopilotClient | null,
  options?: DshRoutesOptions,
): void {
  app.post("/dsh/v1/responses", async (c: Context) => {
    const client = getClient();
    if (!client) {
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

    let parsedJson: unknown;
    try {
      parsedJson = await c.req.json();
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

    if (!isPlainObject(parsedJson)) {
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
    const rawBody = parsedJson;

    if (typeof rawBody.model !== "string" || !rawBody.model.trim()) {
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

    if (rawBody.previous_response_id) {
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            code: "unsupported_parameter",
            param: "previous_response_id",
            message:
              "previous_response_id is not supported — Agent Maestro Desktop is stateless.",
          },
        },
        400,
      );
    }
    if (rawBody.conversation !== undefined && rawBody.conversation !== null) {
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            code: "unsupported_parameter",
            param: "conversation",
            message:
              "conversation is not supported — Agent Maestro Desktop is stateless.",
          },
        },
        400,
      );
    }

    const isStream = rawBody.stream === true;
    const modelId = rawBody.model;
    let sanitized = sanitizeDshResponsesBody(rawBody, isStream);

    const proactiveCompressed = compressLargeInlineImages(sanitized, {
      compressor: options?.compressInlineImage,
    });
    if (proactiveCompressed) {
      console.warn(
        `[DSH Responses Route] Compressed ${proactiveCompressed.compressedCount} inline image(s) (saved ~${Math.round(proactiveCompressed.savedBytes / 1024)} KB) for model=${modelId}`,
      );
      sanitized = proactiveCompressed.request;
    }
    const proactivePruned = pruneOldInlineImages(sanitized);
    if (proactivePruned) {
      console.warn(
        `[DSH Responses Route] Pruned ${proactivePruned.omittedCount} older inline image(s) (~${Math.round(proactivePruned.savedBytes / 1024)} KB) for model=${modelId}`,
      );
      sanitized = proactivePruned.request;
    }

    c.set("loggedModel", modelId);
    c.set("loggedStream", isStream);
    const effort = isPlainObject(rawBody.reasoning)
      ? rawBody.reasoning.effort
      : undefined;
    if (typeof effort === "string" && effort.length > 0) {
      c.set("loggedThinkingLevel", effort);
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

    const sessionId = resolveDshSessionId(c, rawBody, "responses");

    try {
      const bundle = await client.getTokenManager().getTokenBundle();
      const baseUrl = (bundle.baseUrl || COPILOT_DEFAULT_API_BASE_URL)
        .trim()
        .replace(/\/+$/, "");

      const sendResponsesOnce = async (
        bodyToSend: Record<string, unknown>,
      ): Promise<Response> => {
        let current = bodyToSend;
        for (let attempt = 0; ; attempt++) {
          const headers = {
            ...(isStream
              ? buildCopilotStreamHeaders(bundle.token)
              : buildCopilotHeaders(bundle.token)),
            "X-Initiator": inferResponsesInitiator(current.input),
            ...(sessionId ? { "VScode-SessionId": sessionId } : {}),
            ...(hasResponsesVisionInput(current)
              ? { "Copilot-Vision-Request": "true" }
              : {}),
          };

          const upstream = await fetch(`${baseUrl}/responses`, {
            method: "POST",
            headers,
            body: JSON.stringify(current),
            signal: abortController.signal,
          });
          if (upstream.ok) {
            return upstream;
          }

          const bodyText = await upstream.text();
          const isOwnershipError = isHistoryOwnershipError(
            upstream.status,
            bodyText,
          );
          if (attempt === 0 && isOwnershipError) {
            const recovery = prepareHistoryRecovery(current);
            if (recovery) {
              console.warn(
                "[DSH Responses Route] Retrying rejected history once:",
                `${recovery.removedIds} item IDs and ${recovery.removedReasoning} reasoning items removed; conversation and tool content retained.`,
              );
              current = { ...recovery.body, stream: isStream };
              continue;
            }
          }
          if (
            upstream.status === 400 &&
            isOwnershipError &&
            hasEncryptedCompactionItem(current.input)
          ) {
            throw new CopilotUpstreamError(
              "Copilot Responses API error (400)",
              400,
              JSON.stringify({
                error: {
                  type: "invalid_request_error",
                  code: "incompatible_encrypted_compaction",
                  message:
                    "This session contains an encrypted compaction item from another upstream that Copilot cannot decrypt. Switch back to the original model to summarize, or start a new chat.",
                },
              }),
            );
          }

          throw new CopilotUpstreamError(
            `Copilot Responses API${isStream ? " stream" : ""} error (${upstream.status})`,
            upstream.status,
            truncateUpstreamBody(bodyText),
          );
        }
      };

      const sendResponsesWith413Retry = async (): Promise<Response> => {
        try {
          return await sendResponsesOnce(sanitized);
        } catch (error) {
          if (error instanceof CopilotUpstreamError && error.status === 413) {
            const forced = compressLargeInlineImages(sanitized, {
              force: true,
              compressor: options?.compressInlineImage,
            });
            if (forced) {
              console.warn(
                `[DSH Responses Route] Upstream returned 413 for model=${modelId}; retrying after aggressive compression of ${forced.compressedCount} image(s)`,
              );
              sanitized = forced.request;
              try {
                return await sendResponsesOnce(sanitized);
              } catch (retryError) {
                if (
                  !(
                    retryError instanceof CopilotUpstreamError &&
                    retryError.status === 413
                  )
                ) {
                  throw retryError;
                }
              }
            }
            const stripped = pruneOldInlineImages(sanitized, { dropAll: true });
            if (stripped) {
              console.warn(
                `[DSH Responses Route] Upstream returned 413 for model=${modelId}; retrying after omitting ${stripped.omittedCount} inline image(s)`,
              );
              sanitized = stripped.request;
              return await sendResponsesOnce(sanitized);
            }
          }
          throw error;
        }
      };

      const upstream = await sendResponsesWith413Retry();

      if (isStream) {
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

        const inputEstimate = Math.ceil(JSON.stringify(sanitized).length / 6);
        c.set("loggedInputTokens", inputEstimate);
        const updateRequestLog = c.get("updateRequestLog");
        const reader = upstream.body
          .pipeThrough(createResponsesItemIdStabilizer())
          .getReader();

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
                  message?: unknown;
                };
                if (
                  typeof parsed.sequence_number === "number" &&
                  parsed.sequence_number > maxSequenceNumber
                ) {
                  maxSequenceNumber = parsed.sequence_number;
                }
                if (
                  typeof parsed.response?.id === "string" &&
                  parsed.response.id.length > 0
                ) {
                  lastResponseId = parsed.response.id;
                }
                if (
                  parsed.type === "response.completed" ||
                  parsed.type === "response.incomplete"
                ) {
                  const metrics = extractResponsesUsageMetrics(
                    parsed.response?.usage,
                  );
                  if (metrics.inputTokens !== undefined) {
                    finalInputTokens = metrics.inputTokens;
                  }
                  if (metrics.outputTokens !== undefined) {
                    finalOutputTokens = metrics.outputTokens;
                  }
                  if (metrics.cachedTokens !== undefined) {
                    finalCachedTokens = metrics.cachedTokens;
                  }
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
                // Ignore non-JSON chunks.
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
              const safeMsg =
                "Copilot Responses stream interrupted before completion";
              finalStreamError = safeMsg;
              console.error("[DSH Responses Route] Stream error:", error);
              const failed = {
                type: "response.failed",
                sequence_number: maxSequenceNumber + 1,
                response: {
                  id: lastResponseId ?? `resp_${Date.now()}`,
                  object: "response",
                  created_at: Math.floor(Date.now() / 1000),
                  status: "failed",
                  model: modelId,
                  output: [],
                  error: {
                    code: "upstream_stream_interrupted",
                    message: safeMsg,
                  },
                },
              };
              const endedWithBoundary =
                recentTail.endsWith("\n\n") || recentTail.endsWith("\r\n\r\n");
              const leadingSep =
                wroteAnyBytes && !endedWithBoundary ? "\n\n" : "";
              await s
                .write(
                  `${leadingSep}event: response.failed\ndata: ${JSON.stringify(failed)}\n\n`,
                )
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
                ...(finalInputTokens !== undefined
                  ? { inputTokens: finalInputTokens }
                  : {}),
                ...(finalOutputTokens !== undefined
                  ? { outputTokens: finalOutputTokens }
                  : {}),
                ...(finalCachedTokens !== undefined
                  ? { cachedTokens: finalCachedTokens }
                  : {}),
                ...(finalReasoningTokens !== undefined
                  ? { reasoningTokens: finalReasoningTokens }
                  : {}),
                ...(finalStreamError !== undefined
                  ? { error: finalStreamError }
                  : {}),
              });
            }
          }
        });
      }

      const json = (await upstream.json()) as { usage?: unknown };
      reqSignal?.removeEventListener("abort", onRequestAbort);
      const metrics = extractResponsesUsageMetrics(json.usage);
      if (metrics.inputTokens !== undefined) {
        c.set("loggedInputTokens", metrics.inputTokens);
      }
      if (metrics.outputTokens !== undefined) {
        c.set("loggedOutputTokens", metrics.outputTokens);
      }
      if (metrics.cachedTokens !== undefined) {
        c.set("loggedCachedTokens", metrics.cachedTokens);
      }
      if (metrics.reasoningTokens !== undefined) {
        c.set("loggedReasoningTokens", metrics.reasoningTokens);
      }
      return c.json(json);
    } catch (error) {
      reqSignal?.removeEventListener("abort", onRequestAbort);
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof CopilotUpstreamError) {
        const formatted = formatUpstreamErrorPayload(error, message);
        c.set("loggedError", formatted.error.message);
        c.set("loggedUpstreamError", {
          status: error.status,
          body: error.body,
        });
        return c.json(formatted, resolveUpstreamStatus(error.status));
      }
      c.set("loggedError", message);
      return c.json(
        {
          error: {
            type: "api_error",
            message: `Copilot Responses request failed: ${message}`,
          },
        },
        502,
      );
    }
  });
}
