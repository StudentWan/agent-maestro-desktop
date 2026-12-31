import type { Context, Hono } from "hono";
import { stream } from "hono/streaming";
import { createParser } from "eventsource-parser";
import type { CopilotClient } from "../../copilot/client";
import type { CopilotCompletionRequest } from "../../copilot/types";
import { CopilotUpstreamError } from "../../copilot/upstream-error";
import {
  APP_USER_AGENT,
  COPILOT_DEFAULT_API_BASE_URL,
  EDITOR_PLUGIN_VERSION,
  EDITOR_VERSION,
} from "../../shared/constants";

interface RawCopilotModel {
  id: string;
  name?: string;
  supported_endpoints?: string[];
  capabilities?: {
    type?: string;
    limits?: {
      max_prompt_tokens?: number;
      max_output_tokens?: number;
    };
  };
}

function resolveUpstreamStatus(
  status: number,
): 400 | 401 | 403 | 404 | 413 | 429 | 500 | 502 | 503 {
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 413 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503
  ) {
    return status;
  }
  return status >= 400 && status < 500 ? 400 : 502;
}

function normalizeChatRequest(
  raw: Record<string, unknown>,
  isStream: boolean,
): CopilotCompletionRequest {
  const { max_completion_tokens, ...rest } = raw;
  const req = {
    ...rest,
    stream: isStream,
  } as unknown as CopilotCompletionRequest;

  // Map OpenAI's newer `max_completion_tokens` to `max_tokens` when `max_tokens`
  // is omitted so Copilot's ChatCompletions gateway always honors the cap.
  if (
    req.max_tokens === undefined &&
    typeof max_completion_tokens === "number" &&
    Number.isFinite(max_completion_tokens) &&
    max_completion_tokens > 0
  ) {
    req.max_tokens = max_completion_tokens;
  }

  if (isStream && !req.stream_options) {
    req.stream_options = { include_usage: true };
  }

  return req;
}

/**
 * Register agent-agnostic OpenAI Chat Completions routes:
 *   - POST /openai/v1/chat/completions
 *   - GET  /openai/v1/models
 *
 * Lets OpenAI-compatible clients (such as DeepSeek Harness configured with
 * `api: openai-completions`) talk directly to Copilot's `/chat/completions`
 * endpoint without an intermediate Responses <-> ChatCompletions translation
 * hop, which is especially cleaner for Gemini and MAI models.
 */
export function registerOpenAIChatRoutes(
  app: Hono,
  getClient: () => CopilotClient | null,
): void {
  app.get("/openai/v1/models", async (c: Context) => {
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

    try {
      const tokenManager = client.getTokenManager();
      const bundle = await tokenManager.getTokenBundle();
      const baseUrl = (bundle.baseUrl || COPILOT_DEFAULT_API_BASE_URL)
        .trim()
        .replace(/\/+$/, "");
      const res = await fetch(`${baseUrl}/models`, {
        headers: {
          Authorization: `Bearer ${bundle.token}`,
          Accept: "application/json",
          "Editor-Version": EDITOR_VERSION,
          "Editor-Plugin-Version": EDITOR_PLUGIN_VERSION,
          "User-Agent": APP_USER_AGENT,
          "Openai-Organization": "github-copilot",
          "Copilot-Integration-Id": "vscode-chat",
        },
      });
      if (!res.ok) {
        const body = await res.text();
        return c.json(
          {
            error: {
              type: "api_error",
              code: "models_fetch_failed",
              message: `Failed to fetch models (${res.status}): ${body.slice(0, 300)}`,
            },
          },
          resolveUpstreamStatus(res.status),
        );
      }

      const payload = (await res.json()) as { data?: unknown };
      const rawModels = Array.isArray(payload.data)
        ? (payload.data as RawCopilotModel[])
        : [];
      const created = Math.floor(Date.now() / 1000);
      const chatModels = rawModels.filter((m) => {
        if (!m || typeof m.id !== "string" || !m.id) return false;
        const lower = m.id.toLowerCase();
        if (lower.includes("embedding")) return false;
        const capType = m.capabilities?.type?.toLowerCase();
        if (capType && capType !== "chat") return false;
        if (
          Array.isArray(m.supported_endpoints) &&
          m.supported_endpoints.length > 0 &&
          !m.supported_endpoints.includes("/chat/completions")
        ) {
          return false;
        }
        return true;
      });

      return c.json({
        object: "list",
        data: chatModels.map((m) => {
          const contextWindow = m.capabilities?.limits?.max_prompt_tokens;
          const maxOutputTokens = m.capabilities?.limits?.max_output_tokens;
          return {
            id: m.id,
            object: "model",
            created,
            owned_by: "github-copilot",
            ...(m.name && m.name !== m.id ? { display_name: m.name } : {}),
            ...(typeof contextWindow === "number" && contextWindow > 0
              ? { context_window: contextWindow }
              : {}),
            ...(typeof maxOutputTokens === "number" && maxOutputTokens > 0
              ? { max_output_tokens: maxOutputTokens }
              : {}),
          };
        }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json(
        {
          error: {
            type: "api_error",
            code: "models_fetch_failed",
            message: `Failed to fetch OpenAI Chat models: ${message}`,
          },
        },
        502,
      );
    }
  });

  app.post("/openai/v1/chat/completions", async (c: Context) => {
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

    let rawBody: Record<string, unknown>;
    try {
      rawBody = (await c.req.json()) as Record<string, unknown>;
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

    const isStream = rawBody.stream === true;
    const requestBody = normalizeChatRequest(rawBody, isStream);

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

    try {
      if (isStream) {
        const upstream = await client.chatCompletionStream(requestBody, {
          signal: abortController.signal,
        });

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
          let finalStreamError: string | undefined;
          let streamDone = false;

          const sseParser = createParser({
            onEvent(event) {
              const payload = event.data.trim();
              if (!payload || payload === "[DONE]") return;
              try {
                const parsed = JSON.parse(payload) as {
                  usage?: {
                    prompt_tokens?: unknown;
                    completion_tokens?: unknown;
                  };
                };
                if (typeof parsed.usage?.prompt_tokens === "number") {
                  finalInputTokens = parsed.usage.prompt_tokens;
                }
                if (typeof parsed.usage?.completion_tokens === "number") {
                  finalOutputTokens = parsed.usage.completion_tokens;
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
              console.error("[OpenAI Chat Route] Stream error:", msg);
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
                finalStreamError !== undefined)
            ) {
              updateRequestLog({
                ...(finalInputTokens !== undefined
                  ? { inputTokens: finalInputTokens }
                  : {}),
                ...(finalOutputTokens !== undefined
                  ? { outputTokens: finalOutputTokens }
                  : {}),
                ...(finalStreamError !== undefined
                  ? { error: finalStreamError }
                  : {}),
              });
            }
          }
        });
      }

      const completion = await client.chatCompletion(requestBody, {
        signal: abortController.signal,
      });
      reqSignal?.removeEventListener("abort", onRequestAbort);
      if (completion.usage) {
        c.set("loggedInputTokens", completion.usage.prompt_tokens);
        c.set("loggedOutputTokens", completion.usage.completion_tokens);
      }
      return c.json(completion);
    } catch (error) {
      reqSignal?.removeEventListener("abort", onRequestAbort);
      const message = error instanceof Error ? error.message : String(error);
      c.set("loggedError", message);
      if (error instanceof CopilotUpstreamError) {
        c.set("loggedUpstreamError", {
          status: error.status,
          body: error.body,
        });
        return c.json(
          {
            error: {
              type: error.status >= 400 && error.status < 500
                ? "invalid_request_error"
                : "api_error",
              message: error.body || message,
            },
          },
          resolveUpstreamStatus(error.status),
        );
      }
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
