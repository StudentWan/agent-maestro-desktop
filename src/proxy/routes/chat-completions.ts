import { Hono } from "hono";
import type { Context } from "hono";
import { stream } from "hono/streaming";
import type { CopilotClient } from "../../copilot/client";
import type { CopilotCompletionRequest } from "../../copilot/types";
import { CopilotUpstreamError, truncateUpstreamBody } from "../../copilot/upstream-error";

/**
 * OpenTelemetry-free, agent-agnostic OpenAI Chat Completions passthrough.
 *
 * GitHub Copilot's upstream `/chat/completions` endpoint already speaks the
 * OpenAI wire format natively (this is exactly what `CopilotClient` wraps).
 * OpenAI-compatible clients — WorkBuddy, Raycast, OpenCode, LibreChat, and
 * anything else that only knows Chat Completions — can therefore point their
 * base URL straight at this route and consume Copilot without a protocol
 * translation layer.
 *
 * Why a route instead of a full AgentPlugin: the Claude/Codex plugins model
 * *coding-agent CLIs* (env vars, TOML files, codespace scripts). A generic
 * OpenAI endpoint has none of those — it is a shared, agent-agnostic surface,
 * so it lives next to `/health` under `src/proxy/routes/` and reuses the
 * agent-agnostic `CopilotClient` directly.
 */

/** Fields an OpenAI Chat Completions client may send that Copilot's type
 * doesn't name directly (most notably the newer `max_completion_tokens`). */
interface IncomingChatRequest {
  model?: unknown;
  messages?: unknown;
  stream?: unknown;
  max_tokens?: unknown;
  max_completion_tokens?: unknown;
  temperature?: unknown;
  top_p?: unknown;
  n?: unknown;
  stop?: unknown;
  reasoning_effort?: unknown;
  tools?: unknown;
  tool_choice?: unknown;
}

/**
 * Normalize an incoming OpenAI Chat Completions body into the shape
 * `CopilotClient.chatCompletion*` expects. Passes messages/tools/tool_choice
 * through verbatim (they are already OpenAI-shaped), and folds the newer
 * `max_completion_tokens` alias into `max_tokens`.
 */
export function normalizeChatCompletionsRequest(
  raw: IncomingChatRequest,
): CopilotCompletionRequest {
  const request: CopilotCompletionRequest = {
    model: typeof raw.model === "string" && raw.model.length > 0 ? raw.model : "",
    messages: Array.isArray(raw.messages)
      ? (raw.messages as CopilotCompletionRequest["messages"])
      : [],
    stream: raw.stream === true,
  };

  const maxTokens = raw.max_tokens ?? raw.max_completion_tokens;
  if (typeof maxTokens === "number" && Number.isFinite(maxTokens)) {
    request.max_tokens = maxTokens;
  }
  if (typeof raw.temperature === "number") {
    request.temperature = raw.temperature;
  }
  if (typeof raw.top_p === "number") {
    request.top_p = raw.top_p;
  }
  if (typeof raw.n === "number") {
    request.n = raw.n;
  }
  if (typeof raw.stop === "string" || Array.isArray(raw.stop)) {
    request.stop = raw.stop;
  }
  if (typeof raw.reasoning_effort === "string") {
    request.reasoning_effort = raw.reasoning_effort;
  }
  if (Array.isArray(raw.tools)) {
    request.tools = raw.tools as CopilotCompletionRequest["tools"];
  }
  if (raw.tool_choice !== undefined) {
    request.tool_choice = raw.tool_choice as CopilotCompletionRequest["tool_choice"];
  }

  return request;
}

/** Whether an upstream error means "this model only works via /responses". */
function isResponsesOnlyModelError(error: unknown): boolean {
  if (!(error instanceof CopilotUpstreamError)) return false;
  return (
    error.status === 400 &&
    /unsupported_api_for_model|not accessible via the \/chat\/completions endpoint/i.test(
      `${error.message}\n${error.body}`,
    )
  );
}

/**
 * Register `POST /v1/chat/completions`.
 *
 * Behaviour mirrors the Claude Messages / Codex Responses routes:
 *   - 401 when not authenticated (no CopilotClient yet)
 *   - 400 on invalid JSON
 *   - 400 (with a clear hint) when the model is Responses-only upstream
 *   - 502 on other upstream errors
 *   - streaming responses are relayed as-is (upstream is already OpenAI SSE)
 */
export function registerChatCompletionsRoute(
  app: Hono,
  getClient: () => CopilotClient | null,
): void {
  app.post("/v1/chat/completions", async (c: Context) => {
    const client = getClient();
    if (!client) {
      return c.json(
        {
          error: {
            type: "authentication_error",
            message: "Not authenticated. Please login via the Agent Maestro Desktop app.",
          },
        },
        401,
      );
    }

    let raw: IncomingChatRequest;
    try {
      raw = (await c.req.json()) as IncomingChatRequest;
    } catch {
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            message: "Invalid JSON in request body",
          },
        },
        400,
      );
    }

    const request = normalizeChatCompletionsRequest(raw);
    const isStream = request.stream === true;

    c.set("loggedModel", request.model || "(empty)");
    c.set("loggedStream", isStream);

    try {
      if (isStream) {
        const upstream = await client.chatCompletionStream(request);

        if (!upstream.body) {
          return c.json(
            {
              error: {
                type: "api_error",
                message: "No response body from Copilot API",
              },
            },
            502,
          );
        }

        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();

        return stream(c, async (s) => {
          c.header("Content-Type", "text/event-stream");
          c.header("Cache-Control", "no-cache");
          c.header("Connection", "keep-alive");

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              await s.write(decoder.decode(value, { stream: true }));
            }
            const tail = decoder.decode();
            if (tail) {
              await s.write(tail);
            }
          } catch (error) {
            console.error("[Chat Completions Route] Stream error:", error);
          } finally {
            reader.releaseLock();
          }
        });
      }

      const response = await client.chatCompletion(request);
      if (typeof response.usage?.prompt_tokens === "number") {
        c.set("loggedInputTokens", response.usage.prompt_tokens);
      }
      if (typeof response.usage?.completion_tokens === "number") {
        c.set("loggedOutputTokens", response.usage.completion_tokens);
      }
      return c.json(response);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[Chat Completions Route] Error:", message);
      c.set("loggedError", message);
      if (error instanceof CopilotUpstreamError) {
        c.set("loggedUpstreamError", { status: error.status, body: error.body });
      }

      if (isResponsesOnlyModelError(error)) {
        return c.json(
          {
            error: {
              type: "invalid_request_error",
              code: "unsupported_api_for_model",
              message:
                `Model "${request.model}" is only served via Copilot's /responses endpoint. ` +
                "Use a Chat Completions model (e.g. gpt-4o, gpt-4.1) or route through the Codex (/codex/v1/responses) surface.",
            },
          },
          400,
        );
      }

      return c.json(
        {
          error: {
            type: "api_error",
            message: `Copilot API request failed: ${truncateUpstreamBody(message)}`,
          },
        },
        502,
      );
    }
  });
}
