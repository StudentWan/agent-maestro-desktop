import type { CopilotCompletionRequest } from "../../copilot/types";
import { CopilotUpstreamError } from "../../copilot/upstream-error";
import { normalizeGeminiToolSchema } from "../../copilot/gemini-tool-schema";
import type { InlineImageCompressor } from "../../copilot/inline-image-compressor";

export const LEGACY_COPILOT_MODELS_URL = "https://api.githubcopilot.com/models";
export const DEFAULT_MODELS_CACHE_TTL_MS = 30_000;
export const MODELS_FETCH_TIMEOUT_MS = 20_000;
export const GEMINI_MODEL_RE = /^(google\/)?gemini-/i;

export interface RawCopilotModel {
  id: string;
  name?: string;
  model_picker_enabled?: boolean;
  supported_endpoints?: string[];
  capabilities?: {
    type?: string;
    supports?: {
      reasoning_effort?: string[];
      vision?: boolean;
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

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Wait for a shared in-flight promise while respecting an individual caller's
 * `AbortSignal` without aborting the shared upstream fetch for other waiters.
 */
export function awaitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Determine whether a ChatCompletions request is user-initiated or an agent
 * follow-up turn (e.g. submitting tool results after an assistant tool call).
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

export function hasResponsesVisionInput(body: Record<string, unknown>): boolean {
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

export function isStreamOptionsRejectedError(error: unknown): boolean {
  if (!(error instanceof CopilotUpstreamError) || error.status !== 400) {
    return false;
  }
  const text = `${error.message}\n${error.body}`.toLowerCase();
  return text.includes("stream_options") || text.includes("include_usage");
}

export function sanitizeDshResponsesBody(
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

export function resolveUpstreamStatus(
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
 * payload when present so callers see structured `code`/`param`/`message`.
 */
export function formatUpstreamErrorPayload(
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

function normalizeGeminiChatTools(model: string, tools: unknown): unknown {
  if (!GEMINI_MODEL_RE.test(model) || !Array.isArray(tools)) {
    return tools;
  }
  let changed = false;
  const normalized = tools.map((tool) => {
    if (
      !isPlainObject(tool) ||
      tool.type !== "function" ||
      !isPlainObject(tool.function)
    ) {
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

export function normalizeChatRequest(
  raw: Record<string, unknown>,
  isStream: boolean,
): CopilotCompletionRequest {
  const { max_completion_tokens, stream_options, ...rest } = raw;
  const req = {
    ...rest,
    stream: isStream,
  } as unknown as CopilotCompletionRequest;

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

export function extractChatUsageMetrics(usage: unknown): {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
} {
  if (!isPlainObject(usage)) return {};
  const promptDetails = isPlainObject(usage.prompt_tokens_details)
    ? usage.prompt_tokens_details
    : undefined;
  const completionDetails = isPlainObject(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : undefined;
  const pt = usage.prompt_tokens;
  const ct = usage.completion_tokens;
  const cached = promptDetails?.cached_tokens;
  const reasoning =
    typeof usage.reasoning_tokens === "number"
      ? usage.reasoning_tokens
      : completionDetails?.reasoning_tokens;

  return {
    ...(typeof pt === "number" && pt > 0 ? { inputTokens: pt } : {}),
    ...(typeof ct === "number" && ct > 0 ? { outputTokens: ct } : {}),
    ...(typeof cached === "number" && cached > 0 ? { cachedTokens: cached } : {}),
    ...(typeof reasoning === "number" && reasoning > 0
      ? { reasoningTokens: reasoning }
      : {}),
  };
}

export function extractResponsesUsageMetrics(usage: unknown): {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
} {
  if (!isPlainObject(usage)) return {};
  const inputDetails = isPlainObject(usage.input_tokens_details)
    ? usage.input_tokens_details
    : undefined;
  const outputDetails = isPlainObject(usage.output_tokens_details)
    ? usage.output_tokens_details
    : undefined;
  const it = usage.input_tokens;
  const ot = usage.output_tokens;
  const cached = inputDetails?.cached_tokens;
  const reasoning = outputDetails?.reasoning_tokens;

  return {
    ...(typeof it === "number" && it > 0 ? { inputTokens: it } : {}),
    ...(typeof ot === "number" && ot > 0 ? { outputTokens: ot } : {}),
    ...(typeof cached === "number" && cached > 0 ? { cachedTokens: cached } : {}),
    ...(typeof reasoning === "number" && reasoning > 0
      ? { reasoningTokens: reasoning }
      : {}),
  };
}
