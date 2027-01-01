import type { Context, Hono } from "hono";
import { stream } from "hono/streaming";
import { createParser } from "eventsource-parser";
import type { CopilotClient } from "../../copilot/client";
import type { CopilotCompletionRequest } from "../../copilot/types";
import { CopilotUpstreamError } from "../../copilot/upstream-error";
import {
  compressLargeChatInlineImages,
  pruneOldChatInlineImages,
} from "../../copilot/responses-history";
import {
  extractChatUsageMetrics,
  formatUpstreamErrorPayload,
  inferChatInitiator,
  isPlainObject,
  isStreamOptionsRejectedError,
  normalizeChatRequest,
  resolveDshSessionId,
  resolveUpstreamStatus,
  type DshRoutesOptions,
} from "./shared";

export function registerDshChatRoute(
  app: Hono,
  getClient: () => CopilotClient | null,
  options?: DshRoutesOptions,
): void {
  app.post("/dsh/v1/chat/completions", async (c: Context) => {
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

    if (!Array.isArray(rawBody.messages)) {
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            code: "missing_messages",
            message: "Field `messages` must be an array",
          },
        },
        400,
      );
    }

    if (!rawBody.messages.every((item) => isPlainObject(item))) {
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            code: "invalid_messages",
            param: "messages",
            message: "Every item in `messages` must be an object",
          },
        },
        400,
      );
    }

    const isStream = rawBody.stream === true;
    let requestBody = normalizeChatRequest(rawBody, isStream);

    const proactiveCompressed = compressLargeChatInlineImages(requestBody, {
      compressor: options?.compressInlineImage,
    });
    if (proactiveCompressed) {
      console.warn(
        `[DSH Chat Route] Compressed ${proactiveCompressed.compressedCount} inline image(s) (saved ~${Math.round(proactiveCompressed.savedBytes / 1024)} KB) for model=${requestBody.model}`,
      );
      requestBody = proactiveCompressed.request;
    }
    const proactivePruned = pruneOldChatInlineImages(requestBody);
    if (proactivePruned) {
      console.warn(
        `[DSH Chat Route] Pruned ${proactivePruned.omittedCount} older inline image(s) (~${Math.round(proactivePruned.savedBytes / 1024)} KB) for model=${requestBody.model}`,
      );
      requestBody = proactivePruned.request;
    }

    c.set("loggedModel", requestBody.model);
    c.set("loggedStream", isStream);
    if (
      typeof requestBody.reasoning_effort === "string" &&
      requestBody.reasoning_effort.length > 0
    ) {
      c.set("loggedThinkingLevel", requestBody.reasoning_effort);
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

    const sessionId = resolveDshSessionId(c, rawBody, "chat");

    const openChatUpstream = async (req: CopilotCompletionRequest) => {
      const initiator = inferChatInitiator(req.messages as unknown[]);
      const callOptions = {
        signal: abortController.signal,
        headers: {
          "X-Initiator": initiator,
          ...(sessionId ? { "VScode-SessionId": sessionId } : {}),
        },
      };

      if (isStream) {
        try {
          return await client.chatCompletionStream(req, callOptions);
        } catch (error) {
          if (req.stream_options && isStreamOptionsRejectedError(error)) {
            const { stream_options: _, ...withoutStreamOptions } = req;
            return await client.chatCompletionStream(
              withoutStreamOptions,
              callOptions,
            );
          }
          throw error;
        }
      }
      return await client.chatCompletion(req, callOptions);
    };

    const openChatWith413Retry = async () => {
      try {
        return await openChatUpstream(requestBody);
      } catch (error) {
        if (error instanceof CopilotUpstreamError && error.status === 413) {
          const forced = compressLargeChatInlineImages(requestBody, {
            force: true,
            compressor: options?.compressInlineImage,
          });
          if (forced) {
            console.warn(
              `[DSH Chat Route] Upstream returned 413 for model=${requestBody.model}; retrying after aggressive compression of ${forced.compressedCount} image(s) (saved ~${Math.round(forced.savedBytes / 1024)} KB)`,
            );
            requestBody = forced.request;
            try {
              return await openChatUpstream(requestBody);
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
          const stripped = pruneOldChatInlineImages(requestBody, {
            dropAll: true,
          });
          if (stripped) {
            console.warn(
              `[DSH Chat Route] Upstream returned 413 for model=${requestBody.model}; retrying after omitting ${stripped.omittedCount} inline image(s)`,
            );
            requestBody = stripped.request;
            return await openChatUpstream(requestBody);
          }
        }
        throw error;
      }
    };

    try {
      if (isStream) {
        const upstream = (await openChatWith413Retry()) as Response;

        if (!upstream.body) {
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

        const inputEstimate = Math.ceil(JSON.stringify(requestBody).length / 6);
        c.set("loggedInputTokens", inputEstimate);
        const updateRequestLog = c.get("updateRequestLog");
        const reader = upstream.body.getReader();

        return stream(c, async (s) => {
          c.header("Content-Type", "text/event-stream");
          c.header("Cache-Control", "no-cache");
          c.header("Connection", "keep-alive");

          s.onAbort(() => {
            abortController.abort();
          });

          const decoder = new TextDecoder();
          let finalInputTokens: number | undefined;
          let finalOutputTokens: number | undefined;
          let finalCachedTokens: number | undefined;
          let finalReasoningTokens: number | undefined;
          let finalStreamError: string | undefined;
          let streamDone = false;

          const sseParser = createParser({
            onEvent(event) {
              const payload = event.data.trim();
              if (!payload || payload === "[DONE]") return;
              try {
                const parsed = JSON.parse(payload) as { usage?: unknown };
                const metrics = extractChatUsageMetrics(parsed.usage);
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
              if (value && value.byteLength > 0) {
                sseParser.feed(decoder.decode(value, { stream: true }));
                await s.write(value);
              }
            }
            sseParser.feed(decoder.decode());
          } catch (error) {
            if (!abortController.signal.aborted) {
              const msg =
                error instanceof Error
                  ? error.message
                  : "Copilot ChatCompletions stream interrupted";
              finalStreamError = msg.slice(0, 300);
              console.error("[DSH Chat Route] Stream error:", msg);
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

      const completion = (await openChatWith413Retry()) as Awaited<
        ReturnType<CopilotClient["chatCompletion"]>
      >;
      reqSignal?.removeEventListener("abort", onRequestAbort);
      const metrics = extractChatUsageMetrics(completion.usage);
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
      return c.json(completion);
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
            message: `Copilot ChatCompletions request failed: ${message}`,
          },
        },
        502,
      );
    }
  });
}
