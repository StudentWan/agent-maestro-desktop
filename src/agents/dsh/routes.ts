import type { Context, Hono } from "hono";
import { stream } from "hono/streaming";
import { createParser } from "eventsource-parser";
import type { CopilotClient } from "../../copilot/client";
import type { CopilotCompletionRequest } from "../../copilot/types";
import {
  buildCopilotHeaders,
  buildCopilotStreamHeaders,
} from "../../copilot/headers";
import {
  CopilotUpstreamError,
  truncateUpstreamBody,
} from "../../copilot/upstream-error";
import { normalizeGeminiToolSchema } from "../../copilot/gemini-tool-schema";
import type { InlineImageCompressor } from "../../copilot/inline-image-compressor";
import {
  compressLargeChatInlineImages,
  compressLargeInlineImages,
  hasEncryptedCompactionItem,
  isHistoryOwnershipError,
  prepareHistoryRecovery,
  pruneOldChatInlineImages,
  pruneOldInlineImages,
} from "../../copilot/responses-history";
import { createResponsesItemIdStabilizer } from "../../copilot/responses-stream-id";
import {
  APP_USER_AGENT,
  COPILOT_DEFAULT_API_BASE_URL,
  EDITOR_PLUGIN_VERSION,
  EDITOR_VERSION,
} from "../../shared/constants";

const LEGACY_COPILOT_MODELS_URL = "https://api.githubcopilot.com/models";
const DEFAULT_MODELS_CACHE_TTL_MS = 30_000;
const GEMINI_MODEL_RE = /^(google\/)?gemini-/i;

interface RawCopilotModel {
  id: string;
  name?: string;
  supported_endpoints?: string[];
  capabilities?: {
    type?: string;
    supports?: {
      reasoning_effort?: string[];
    };
    limits?: {
      max_prompt_tokens?: number;
      max_output_tokens?: number;
    };
  };
}

export interface DshRoutesOptions {
  /** Override inline image compressor (mainly for deterministic unit tests). */
  compressInlineImage?: InlineImageCompressor;
  /** Model catalog cache TTL in ms (defaults to 30s; 0 disables caching). */
  modelsCacheTtlMs?: number;
}

const STRIPPED_RESPONSES_FIELDS = [
  "previous_response_id",
  "conversation",
  "store",
  "include",
  "background",
  "prompt",
  "prompt_cache_key",
  "prompt_cache_retention",
  "prompt_cache_options",
  "safety_identifier",
  "service_tier",
  "user",
  "metadata",
  "client_metadata",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Determine whether a ChatCompletions request is user-initiated or an agent
 * follow-up turn (e.g. submitting tool results after an assistant tool call).
 * Copilot uses `X-Initiator: agent` so multi-step tool loops do not burn a
 * new user premium request on every intermediate step.
 */
export function inferChatInitiator(messages: unknown[]): "user" | "agent" {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!isPlainObject(msg)) continue;
    return msg.role === "user" ? "user" : "agent";
  }
  return "user";
}

/**
 * Determine whether a Responses API request is user-initiated or an agent
 * follow-up turn (e.g. trailing `function_call_output` / assistant item).
 */
export function inferResponsesInitiator(input: unknown): "user" | "agent" {
  if (typeof input === "string") return "user";
  if (!Array.isArray(input) || input.length === 0) return "user";
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i];
    if (!isPlainObject(item)) continue;
    const itemType = typeof item.type === "string" ? item.type : undefined;
    if (
      itemType === "function_call_output" ||
      itemType === "custom_tool_call_output" ||
      itemType === "function_call" ||
      itemType === "custom_tool_call" ||
      itemType === "reasoning"
    ) {
      return "agent";
    }
    return item.role === "user" ? "user" : "agent";
  }
  return "user";
}

function hasResponsesVisionInput(body: Record<string, unknown>): boolean {
  const input = body.input;
  if (!Array.isArray(input)) return false;
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const record = item as { content?: unknown; output?: unknown };
    for (const field of [record.content, record.output]) {
      if (!Array.isArray(field)) continue;
      for (const part of field) {
        if (
          part &&
          typeof part === "object" &&
          ((part as { type?: unknown }).type === "input_image" ||
            (part as { type?: unknown }).type === "image_url")
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function isStreamOptionsRejectedError(error: unknown): boolean {
  if (!(error instanceof CopilotUpstreamError) || error.status !== 400) {
    return false;
  }
  const text = `${error.message}\n${error.body}`.toLowerCase();
  return text.includes("stream_options") || text.includes("include_usage");
}

function sanitizeDshResponsesBody(
  raw: Record<string, unknown>,
  isStream: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((STRIPPED_RESPONSES_FIELDS as readonly string[]).includes(key)) {
      continue;
    }
    out[key] = value;
  }
  out.stream = isStream;
  return out;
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

/**
 * Unwrap an upstream OpenAI-style `{ error: { type, code, param, message } }`
 * payload when present so callers (like DSH's `pi-ai` error classifier) see
 * structured `code`/`param`/`message` instead of a double-JSON-encoded string.
 */
function formatUpstreamErrorPayload(
  error: CopilotUpstreamError,
  fallbackMessage: string,
): {
  error: {
    type: string;
    message: string;
    code?: string;
    param?: string;
  };
} {
  const defaultType =
    error.status >= 400 && error.status < 500
      ? "invalid_request_error"
      : "api_error";
  const rawBody = error.body?.trim() ?? "";

  if (rawBody.startsWith("{")) {
    try {
      const parsed = JSON.parse(rawBody) as { error?: unknown };
      if (isPlainObject(parsed.error)) {
        const inner = parsed.error;
        const innerMessage =
          typeof inner.message === "string" && inner.message.trim().length > 0
            ? inner.message.trim()
            : null;
        if (innerMessage) {
          const innerType =
            typeof inner.type === "string" && inner.type.trim().length > 0
              ? inner.type.trim()
              : defaultType;
          const innerCode =
            typeof inner.code === "string" && inner.code.trim().length > 0
              ? inner.code.trim()
              : undefined;
          const innerParam =
            typeof inner.param === "string" && inner.param.trim().length > 0
              ? inner.param.trim()
              : undefined;
          return {
            error: {
              type: innerType,
              ...(innerCode ? { code: innerCode } : {}),
              ...(innerParam ? { param: innerParam } : {}),
              message: innerMessage,
            },
          };
        }
      }
    } catch {
      // Fall through to plain-text formatting below.
    }
  }

  return {
    error: {
      type: defaultType,
      message: rawBody || fallbackMessage,
    },
  };
}

function normalizeGeminiChatTools(
  model: string,
  tools: unknown,
): unknown {
  if (!GEMINI_MODEL_RE.test(model) || !Array.isArray(tools)) {
    return tools;
  }
  let changed = false;
  const normalized = tools.map((tool) => {
    if (!isPlainObject(tool) || tool.type !== "function" || !isPlainObject(tool.function)) {
      return tool;
    }
    const fn = tool.function;
    if (!isPlainObject(fn.parameters)) {
      return tool;
    }
    changed = true;
    return {
      ...tool,
      function: {
        ...fn,
        parameters: normalizeGeminiToolSchema(fn.parameters),
      },
    };
  });
  return changed ? normalized : tools;
}

function normalizeChatRequest(
  raw: Record<string, unknown>,
  isStream: boolean,
): CopilotCompletionRequest {
  const { max_completion_tokens, stream_options, ...rest } = raw;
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

  if (isStream) {
    req.stream_options = isPlainObject(stream_options)
      ? (stream_options as CopilotCompletionRequest["stream_options"])
      : { include_usage: true };
  }

  if (Array.isArray(req.tools)) {
    req.tools = normalizeGeminiChatTools(
      req.model,
      req.tools,
    ) as CopilotCompletionRequest["tools"];
  }

  return req;
}

/**
 * Register DeepSeek Harness (`/dsh/v1/*`) Copilot gateway routes:
 *   - GET  /dsh/v1/models          (supports optional `?endpoint=chat|responses`)
 *   - POST /dsh/v1/chat/completions
 *   - POST /dsh/v1/responses
 *
 * Completely isolated from Claude (`/v1/*`) and Codex (`/codex/v1/*`)
 * settings/toggles so DeepSeek Harness can use Copilot cleanly without
 * affecting existing Claude Code or Codex CLI workflows.
 */
export function registerDshRoutes(
  app: Hono,
  getClient: () => CopilotClient | null,
  options?: DshRoutesOptions,
): void {
  const modelsCacheTtlMs = options?.modelsCacheTtlMs ?? DEFAULT_MODELS_CACHE_TTL_MS;
  let modelsCache: {
    key: string;
    expiresAt: number;
    models: RawCopilotModel[];
  } | null = null;
  let modelsInFlight: {
    key: string;
    promise: Promise<RawCopilotModel[]>;
  } | null = null;

  app.get("/dsh/v1/models", async (c: Context) => {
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

    const endpointFilter = c.req.query("endpoint")?.trim();
    if (
      endpointFilter &&
      endpointFilter !== "chat" &&
      endpointFilter !== "responses"
    ) {
      return c.json(
        {
          error: {
            type: "invalid_request_error",
            code: "invalid_endpoint",
            param: "endpoint",
            message: `Unsupported endpoint filter "${endpointFilter}". Expected "chat" or "responses".`,
          },
        },
        400,
      );
    }

    const forceRefresh = c.req.query("refresh") === "1";

    try {
      const tokenManager = client.getTokenManager();
      const bundle = await tokenManager.getTokenBundle();
      const baseUrl = (bundle.baseUrl || COPILOT_DEFAULT_API_BASE_URL)
        .trim()
        .replace(/\/+$/, "");
      const cacheKey = `${baseUrl}\0${bundle.token}`;
      const now = Date.now();

      let rawModels: RawCopilotModel[];
      if (
        !forceRefresh &&
        modelsCacheTtlMs > 0 &&
        modelsCache &&
        modelsCache.key === cacheKey &&
        modelsCache.expiresAt > now
      ) {
        rawModels = modelsCache.models;
      } else {
        const fetchCatalog = async (): Promise<RawCopilotModel[]> => {
          const headers = {
            Authorization: `Bearer ${bundle.token}`,
            Accept: "application/json",
            "Editor-Version": EDITOR_VERSION,
            "Editor-Plugin-Version": EDITOR_PLUGIN_VERSION,
            "User-Agent": APP_USER_AGENT,
            "Openai-Organization": "github-copilot",
            "Copilot-Integration-Id": "vscode-chat",
          };
          const modelsUrl = `${baseUrl}/models`;
          let res = await fetch(modelsUrl, {
            headers,
            ...(c.req.raw.signal ? { signal: c.req.raw.signal } : {}),
          });
          if (
            !res.ok &&
            res.status === 404 &&
            modelsUrl !== LEGACY_COPILOT_MODELS_URL
          ) {
            res = await fetch(LEGACY_COPILOT_MODELS_URL, {
              headers,
              ...(c.req.raw.signal ? { signal: c.req.raw.signal } : {}),
            });
          }
          if (!res.ok) {
            const body = await res.text();
            throw new CopilotUpstreamError(
              `Failed to fetch models (${res.status})`,
              res.status,
              truncateUpstreamBody(body),
            );
          }

          const payload = (await res.json()) as { data?: unknown };
          const list = Array.isArray(payload.data)
            ? (payload.data as RawCopilotModel[])
            : [];
          if (modelsCacheTtlMs > 0) {
            modelsCache = {
              key: cacheKey,
              expiresAt: Date.now() + modelsCacheTtlMs,
              models: list,
            };
          }
          return list;
        };

        if (!forceRefresh && modelsInFlight && modelsInFlight.key === cacheKey) {
          rawModels = await modelsInFlight.promise;
        } else {
          const promise = fetchCatalog().finally(() => {
            if (modelsInFlight?.promise === promise) {
              modelsInFlight = null;
            }
          });
          modelsInFlight = { key: cacheKey, promise };
          rawModels = await promise;
        }
      }

      const created = Math.floor(Date.now() / 1000);
      const models = rawModels.filter((m) => {
        if (!m || typeof m.id !== "string" || !m.id) return false;
        const lower = m.id.toLowerCase();
        if (lower.includes("embedding")) return false;
        const capType = m.capabilities?.type?.toLowerCase();
        if (capType && capType !== "chat") return false;
        if (Array.isArray(m.supported_endpoints) && m.supported_endpoints.length > 0) {
          if (endpointFilter === "chat") {
            return m.supported_endpoints.includes("/chat/completions");
          }
          if (endpointFilter === "responses") {
            return m.supported_endpoints.includes("/responses");
          }
          return (
            m.supported_endpoints.includes("/chat/completions") ||
            m.supported_endpoints.includes("/responses")
          );
        }
        return true;
      });

      return c.json({
        object: "list",
        data: models.map((m) => {
          const contextWindow = m.capabilities?.limits?.max_prompt_tokens;
          const maxOutputTokens = m.capabilities?.limits?.max_output_tokens;
          const reasoningEfforts = m.capabilities?.supports?.reasoning_effort;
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
            ...(Array.isArray(m.supported_endpoints) && m.supported_endpoints.length > 0
              ? { supported_endpoints: m.supported_endpoints }
              : {}),
            ...(Array.isArray(reasoningEfforts) && reasoningEfforts.length > 0
              ? { reasoning_efforts: reasoningEfforts }
              : {}),
          };
        }),
      });
    } catch (error) {
      if (error instanceof CopilotUpstreamError) {
        const formatted = formatUpstreamErrorPayload(
          error,
          `Failed to fetch models (${error.status})`,
        );
        return c.json(
          {
            error: {
              ...formatted.error,
              code: formatted.error.code ?? "models_fetch_failed",
            },
          },
          resolveUpstreamStatus(error.status),
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      return c.json(
        {
          error: {
            type: "api_error",
            code: "models_fetch_failed",
            message: `Failed to fetch DSH models: ${message}`,
          },
        },
        502,
      );
    }
  });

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

    // Proactively compress/prune oversized inline images so requests stay
    // below Copilot's ~6-7 MB upstream HTTP 413 body limit.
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

    const openChatUpstream = async (req: CopilotCompletionRequest) => {
      const initiator = inferChatInitiator(req.messages as unknown[]);
      const callOptions = {
        signal: abortController.signal,
        headers: { "X-Initiator": initiator },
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
                // Copilot Gemini emits `usage: { prompt_tokens: 0, completion_tokens: 0 }`
                // on intermediate chunks and real counts only on the final chunk.
                // Never overwrite estimates/real counts with placeholder zeros.
                if (
                  typeof parsed.usage?.prompt_tokens === "number" &&
                  parsed.usage.prompt_tokens > 0
                ) {
                  finalInputTokens = parsed.usage.prompt_tokens;
                }
                if (
                  typeof parsed.usage?.completion_tokens === "number" &&
                  parsed.usage.completion_tokens > 0
                ) {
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

      const completion = (await openChatWith413Retry()) as Awaited<
        ReturnType<CopilotClient["chatCompletion"]>
      >;
      reqSignal?.removeEventListener("abort", onRequestAbort);
      if (completion.usage) {
        c.set("loggedInputTokens", completion.usage.prompt_tokens);
        c.set("loggedOutputTokens", completion.usage.completion_tokens);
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

    // Proactively compress/prune oversized inline images so requests stay
    // below Copilot's upstream HTTP 413 payload ceiling.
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
    const effort = (rawBody.reasoning as { effort?: unknown } | undefined)?.effort;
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
                    usage?: { input_tokens?: unknown; output_tokens?: unknown };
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
                  const usage = parsed.response?.usage;
                  if (typeof usage?.input_tokens === "number") {
                    finalInputTokens = usage.input_tokens;
                  }
                  if (typeof usage?.output_tokens === "number") {
                    finalOutputTokens = usage.output_tokens;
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

      const json = (await upstream.json()) as {
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      reqSignal?.removeEventListener("abort", onRequestAbort);
      if (json.usage) {
        if (typeof json.usage.input_tokens === "number") {
          c.set("loggedInputTokens", json.usage.input_tokens);
        }
        if (typeof json.usage.output_tokens === "number") {
          c.set("loggedOutputTokens", json.usage.output_tokens);
        }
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
