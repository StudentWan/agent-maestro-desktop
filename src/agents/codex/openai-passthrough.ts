import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createParser } from "eventsource-parser";
import type { AgentModelInfo } from "../types";
import { isLegacyCodexModel } from "./models";
import {
  hasEncryptedCompactionItem,
  isHistoryOwnershipError,
  prepareHistoryRecovery,
} from "./responses-history";

export const OPENAI_MODEL_PREFIX = "openai/";
export const CHATGPT_CODEX_RESPONSES_URL =
  "https://chatgpt.com/backend-api/codex/responses";
export const CHATGPT_CODEX_MODELS_URL =
  "https://chatgpt.com/backend-api/codex/models?client_version=0.178.0";
export const OPENAI_API_RESPONSES_URL = "https://api.openai.com/v1/responses";
export const OPENAI_API_MODELS_URL = "https://api.openai.com/v1/models";

const DEFAULT_ORIGINATOR = "Codex Desktop";
const DEFAULT_USER_AGENT = "codex_cli_rs/0.178.0";
const DEFAULT_MODELS_TIMEOUT_MS = 5000;
const MAX_SAFE_ERROR_MESSAGE_LENGTH = 300;

export type OpenAIAuthMode = "chatgpt" | "api_key";

export interface ResolvedOpenAIAuth {
  token: string;
  accountId?: string;
  mode: OpenAIAuthMode;
  source: "header" | "auth_file";
}

export interface OpenAICatalogRawEntry {
  slug: string;
  display_name?: string;
  description?: string;
  visibility?: string;
  supported_in_api?: boolean;
  priority?: number;
  context_window?: number;
  max_context_window?: number;
  default_reasoning_level?: string;
  supported_reasoning_levels?: Array<{ effort: string; description: string }>;
  comp_hash?: string;
  use_responses_lite?: boolean;
  [key: string]: unknown;
}

export class OpenAIPassthroughError extends Error {
  readonly status: number;
  readonly errorType: string;
  readonly errorCode: string;
  readonly safeMessage: string;
  readonly responseHeaders: Record<string, string>;

  constructor(options: {
    status: number;
    errorType: string;
    errorCode: string;
    safeMessage: string;
    responseHeaders?: Record<string, string>;
  }) {
    const cleanMessage = sanitizeErrorMessage(options.safeMessage);
    super(cleanMessage);
    this.name = "OpenAIPassthroughError";
    this.status = options.status;
    this.errorType = options.errorType;
    this.errorCode = options.errorCode;
    this.safeMessage = cleanMessage;
    this.responseHeaders = options.responseHeaders ?? {};
  }
}

function sanitizeErrorMessage(raw: string): string {
  const singleLine = raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (singleLine.length <= MAX_SAFE_ERROR_MESSAGE_LENGTH) {
    return singleLine || "OpenAI upstream request failed";
  }
  return `${singleLine.slice(0, MAX_SAFE_ERROR_MESSAGE_LENGTH)}…`;
}

export function resolveCodexHome(): string {
  const envHome = process.env.CODEX_HOME?.trim();
  return envHome ? envHome : path.join(os.homedir(), ".codex");
}

function getDefaultAuthPath(): string {
  return path.join(resolveCodexHome(), "auth.json");
}

function getDefaultModelsCachePath(): string {
  return path.join(resolveCodexHome(), "models_cache.json");
}

export function isOpenAIPassthroughModel(model: unknown): model is string {
  if (typeof model !== "string") return false;
  if (!model.toLowerCase().startsWith(OPENAI_MODEL_PREFIX)) return false;
  return model.slice(OPENAI_MODEL_PREFIX.length).trim().length > 0;
}

export function stripOpenAIModelPrefix(model: string): string {
  return model.toLowerCase().startsWith(OPENAI_MODEL_PREFIX)
    ? model.slice(OPENAI_MODEL_PREFIX.length)
    : model;
}

export function toOpenAIPassthroughSlug(slug: string): string {
  return slug.toLowerCase().startsWith(OPENAI_MODEL_PREFIX)
    ? `${OPENAI_MODEL_PREFIX}${slug.slice(OPENAI_MODEL_PREFIX.length)}`
    : `${OPENAI_MODEL_PREFIX}${slug}`;
}

export function formatOpenAIDisplayName(rawName: unknown, fallbackSlug = "model"): string {
  const base =
    typeof rawName === "string" && rawName.trim().length > 0
      ? rawName.trim()
      : fallbackSlug;
  if (/\(openai\)$/i.test(base)) return base;
  return `${base} (OpenAI)`;
}

type HeaderSource = Headers | Record<string, string | undefined>;

function readHeader(headers: HeaderSource | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === "function") {
    const val = (headers as Headers).get(name);
    return val && val.trim().length > 0 ? val : undefined;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string" && v.trim().length > 0) {
      return v;
    }
  }
  return undefined;
}

const PASSTHROUGH_RESPONSE_HEADER_NAMES = [
  "x-codex-turn-state",
  "x-request-id",
  "retry-after",
] as const;

export function extractSafePassthroughHeaders(
  headers: Headers | undefined,
): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      (PASSTHROUGH_RESPONSE_HEADER_NAMES as readonly string[]).includes(lower) ||
      lower.startsWith("x-ratelimit-")
    ) {
      out[lower] = value;
    }
  });
  return out;
}

/**
 * Determine whether an incoming proxy request is eligible to fall back to
 * local `~/.codex/auth.json` when no `Authorization` header was supplied.
 *
 * Rejects cross-origin browser pages (which send `Origin` under `cors()`) and
 * forwarded/proxied requests (`X-Forwarded-For` / `Forwarded`) so only trusted
 * local CLI/Desktop callers can use the local auth file fallback.
 */
export function isLocalAuthFallbackAllowed(headers?: HeaderSource): boolean {
  if (!headers) return true;
  if (readHeader(headers, "origin")) return false;
  if (readHeader(headers, "x-forwarded-for")) return false;
  if (readHeader(headers, "forwarded")) return false;
  return true;
}

interface CodexAuthFile {
  auth_mode?: string;
  OPENAI_API_KEY?: string | null;
  tokens?: {
    access_token?: string;
    account_id?: string;
  };
}

async function readCodexAuthFile(authPath: string): Promise<CodexAuthFile | null> {
  try {
    const raw = await fs.readFile(authPath, "utf-8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as CodexAuthFile) : null;
  } catch {
    return null;
  }
}

export interface ResolveOpenAIAuthOptions {
  authPath?: string;
  allowLocalAuthFallback?: boolean;
}

/**
 * Resolve OpenAI / ChatGPT credentials without ever mixing token and accountId
 * across different sources:
 *
 *   1. If an `Authorization` header is present:
 *      - Must be a valid `Bearer <token>` (otherwise throws 401; never falls
 *        back to local `auth.json`).
 *      - `sk-*` tokens ALWAYS route as `api_key` (never to `chatgpt.com`, even
 *        if a stray `chatgpt-account-id` header is present).
 *      - Other Bearer tokens route as `chatgpt` using ONLY the header's
 *        `chatgpt-account-id` (if supplied).
 *   2. If no `Authorization` header is present:
 *      - Only consults `~/.codex/auth.json` when `allowLocalAuthFallback` is
 *        permitted and the request passes `isLocalAuthFallbackAllowed`.
 *      - Honors `auth_mode` (`"apikey"` / `"api_key"` vs `"chatgpt"`).
 */
export async function resolveOpenAIAuth(
  incomingHeaders?: HeaderSource,
  optionsOrAuthPath?: string | ResolveOpenAIAuthOptions,
): Promise<ResolvedOpenAIAuth | null> {
  const options: ResolveOpenAIAuthOptions =
    typeof optionsOrAuthPath === "string"
      ? { authPath: optionsOrAuthPath }
      : (optionsOrAuthPath ?? {});
  const authPath = options.authPath ?? getDefaultAuthPath();
  const allowLocalFallback = options.allowLocalAuthFallback ?? true;

  const authHeader = readHeader(incomingHeaders, "authorization");
  if (authHeader !== undefined) {
    const match = /^bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match) {
      throw new OpenAIPassthroughError({
        status: 401,
        errorType: "authentication_error",
        errorCode: "invalid_authorization_header",
        safeMessage: "Invalid Authorization header for OpenAI passthrough.",
      });
    }
    const token = match[1];
    if (token.startsWith("sk-")) {
      return { token, mode: "api_key", source: "header" };
    }
    const headerAccountId = readHeader(incomingHeaders, "chatgpt-account-id");
    return {
      token,
      accountId: headerAccountId,
      mode: "chatgpt",
      source: "header",
    };
  }

  if (!allowLocalFallback || !isLocalAuthFallbackAllowed(incomingHeaders)) {
    return null;
  }

  const authFile = await readCodexAuthFile(authPath);
  if (!authFile) return null;

  const authMode =
    typeof authFile.auth_mode === "string"
      ? authFile.auth_mode.trim().toLowerCase()
      : "";
  const accessToken =
    typeof authFile.tokens?.access_token === "string"
      ? authFile.tokens.access_token.trim()
      : "";
  const accountId =
    typeof authFile.tokens?.account_id === "string" &&
    authFile.tokens.account_id.trim().length > 0
      ? authFile.tokens.account_id.trim()
      : undefined;
  const apiKey =
    typeof authFile.OPENAI_API_KEY === "string"
      ? authFile.OPENAI_API_KEY.trim()
      : "";

  if (authMode === "apikey" || authMode === "api_key") {
    return apiKey ? { token: apiKey, mode: "api_key", source: "auth_file" } : null;
  }

  if (authMode === "chatgpt") {
    return accessToken
      ? { token: accessToken, accountId, mode: "chatgpt", source: "auth_file" }
      : null;
  }

  if (accessToken) {
    return { token: accessToken, accountId, mode: "chatgpt", source: "auth_file" };
  }
  if (apiKey) {
    return { token: apiKey, mode: "api_key", source: "auth_file" };
  }

  return null;
}

function resolveUpstreamResponsesUrl(mode: OpenAIAuthMode): string {
  return mode === "api_key"
    ? OPENAI_API_RESPONSES_URL
    : CHATGPT_CODEX_RESPONSES_URL;
}

function buildUpstreamHeaders(
  auth: ResolvedOpenAIAuth,
  stream: boolean,
  incomingHeaders?: HeaderSource,
  includeTurnState = true,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "accept": stream ? "text/event-stream" : "application/json",
    "authorization": `Bearer ${auth.token}`,
    "originator": readHeader(incomingHeaders, "originator") ?? DEFAULT_ORIGINATOR,
    "user-agent": readHeader(incomingHeaders, "user-agent") ?? DEFAULT_USER_AGENT,
  };

  if (auth.mode === "chatgpt" && auth.accountId) {
    headers["chatgpt-account-id"] = auth.accountId;
  }

  const passthroughHeaderNames =
    auth.mode === "chatgpt"
      ? [
          "openai-beta",
          "session_id",
          "conversation_id",
          "x-openai-internal-codex-responses-lite",
          ...(includeTurnState ? ["x-codex-turn-state"] : []),
        ]
      : [
          "openai-beta",
          "session_id",
          "conversation_id",
        ];

  for (const name of passthroughHeaderNames) {
    const value = readHeader(incomingHeaders, name);
    if (value) {
      headers[name] = value;
    }
  }

  return headers;
}

function prepareOpenAIRequestBody(
  body: unknown,
  mode: OpenAIAuthMode,
  stream: boolean,
): Record<string, unknown> {
  const obj =
    body && typeof body === "object" && !Array.isArray(body)
      ? { ...(body as Record<string, unknown>) }
      : {};

  if (typeof obj.model === "string") {
    obj.model = stripOpenAIModelPrefix(obj.model);
  }

  // Stateless proxy: never forward stateful chain identifiers across turns/upstreams.
  delete obj.previous_response_id;
  delete obj.conversation;

  if (mode === "chatgpt") {
    // ChatGPT backend-api/codex/responses strictly requires store=false, stream=true,
    // and a string `instructions` field.
    obj.store = false;
    obj.stream = true;
    if (typeof obj.instructions !== "string") {
      obj.instructions = "";
    }
  } else {
    obj.stream = stream;
  }

  return obj;
}

/**
 * Parse only structured OpenAI error fields without ever leaking raw SSE text
 * or unsanitized upstream payloads into error messages or logs.
 */
function parseStructuredUpstreamError(
  status: number,
  rawText: string,
  responseHeaders: Record<string, string>,
): OpenAIPassthroughError {
  const defaultType =
    status === 401
      ? "authentication_error"
      : status === 403
        ? "permission_error"
        : status === 429
          ? "rate_limit_error"
          : status >= 400 && status < 500
            ? "invalid_request_error"
            : "api_error";
  const defaultCode =
    status === 401
      ? "invalid_api_key"
      : status === 429
        ? "rate_limit_exceeded"
        : status === 413
          ? "context_length_exceeded"
          : "upstream_error";

  try {
    const parsed = JSON.parse(rawText) as {
      error?: { type?: unknown; code?: unknown; message?: unknown };
      detail?: unknown;
      message?: unknown;
    };
    const err = parsed?.error;
    const errorType =
      typeof err?.type === "string" && err.type.trim().length > 0
        ? err.type.trim()
        : defaultType;
    const errorCode =
      typeof err?.code === "string" && err.code.trim().length > 0
        ? err.code.trim()
        : defaultCode;
    const rawMessage =
      typeof err?.message === "string" && err.message.trim().length > 0
        ? err.message
        : typeof parsed?.detail === "string" && parsed.detail.trim().length > 0
          ? parsed.detail
          : typeof parsed?.message === "string" && parsed.message.trim().length > 0
            ? parsed.message
            : `OpenAI upstream returned HTTP ${status}`;
    return new OpenAIPassthroughError({
      status,
      errorType,
      errorCode,
      safeMessage: rawMessage,
      responseHeaders,
    });
  } catch {
    return new OpenAIPassthroughError({
      status,
      errorType: defaultType,
      errorCode: defaultCode,
      safeMessage: `OpenAI upstream returned HTTP ${status}`,
      responseHeaders,
    });
  }
}

/**
 * Extract the terminal `response` payload from a Responses API SSE stream using
 * `eventsource-parser`, so non-streaming callers work against ChatGPT's
 * streaming-only endpoint without ever leaking raw SSE text into errors.
 */
export async function extractTerminalResponseFromSSE(
  sseText: string,
): Promise<unknown> {
  const state: {
    completedResponse: unknown;
    failedError: { code?: string; message?: string } | null;
    topLevelError: { code?: string; message?: string } | null;
  } = {
    completedResponse: null,
    failedError: null,
    topLevelError: null,
  };

  const parser = createParser({
    onEvent(event) {
      const payload = event.data.trim();
      if (!payload || payload === "[DONE]") return;
      try {
        const parsed = JSON.parse(payload) as {
          type?: string;
          response?: {
            error?: { code?: unknown; message?: unknown };
          };
          error?: { code?: unknown; message?: unknown };
          code?: unknown;
          message?: unknown;
        };
        if (
          (parsed.type === "response.completed" ||
            parsed.type === "response.incomplete") &&
          parsed.response
        ) {
          state.completedResponse = parsed.response;
        } else if (parsed.type === "response.failed") {
          const respErr = parsed.response?.error;
          state.failedError = {
            code: typeof respErr?.code === "string" ? respErr.code : undefined,
            message:
              typeof respErr?.message === "string"
                ? respErr.message
                : typeof parsed.message === "string"
                  ? parsed.message
                  : "OpenAI response failed",
          };
        } else if (parsed.type === "error") {
          state.topLevelError = {
            code:
              typeof parsed.error?.code === "string"
                ? parsed.error.code
                : typeof parsed.code === "string"
                  ? parsed.code
                  : undefined,
            message:
              typeof parsed.error?.message === "string"
                ? parsed.error.message
                : typeof parsed.message === "string"
                  ? parsed.message
                  : "OpenAI stream reported an error",
          };
        }
      } catch {
        // Ignore malformed/comment SSE events
      }
    },
  });

  parser.feed(sseText);
  parser.reset();

  if (state.completedResponse !== null) {
    return state.completedResponse;
  }

  const streamError = state.failedError ?? state.topLevelError;
  if (streamError) {
    const isContextExceeded = streamError.code === "context_length_exceeded";
    throw new OpenAIPassthroughError({
      status: isContextExceeded ? 400 : 502,
      errorType: isContextExceeded ? "invalid_request_error" : "api_error",
      errorCode: streamError.code ?? "upstream_stream_error",
      safeMessage: streamError.message ?? "OpenAI response failed",
    });
  }

  throw new OpenAIPassthroughError({
    status: 502,
    errorType: "api_error",
    errorCode: "incomplete_upstream_stream",
    safeMessage: "OpenAI Responses stream ended without a terminal response event",
  });
}

export interface OpenAIPassthroughClientOptions {
  authPath?: string;
  fetchImpl?: typeof fetch;
  allowLocalAuthFallback?: boolean;
}

export interface OpenAIRequestOptions {
  signal?: AbortSignal;
}

export class OpenAIPassthroughClient {
  private readonly authPath?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly allowLocalAuthFallback: boolean;

  constructor(options?: OpenAIPassthroughClientOptions) {
    this.authPath = options?.authPath;
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.allowLocalAuthFallback = options?.allowLocalAuthFallback ?? true;
  }

  async createResponseStream(
    body: unknown,
    incomingHeaders?: HeaderSource,
    requestOptions?: OpenAIRequestOptions,
  ): Promise<Response> {
    const { response } = await this.send(body, true, incomingHeaders, requestOptions);
    return response;
  }

  async createResponse(
    body: unknown,
    incomingHeaders?: HeaderSource,
    requestOptions?: OpenAIRequestOptions,
  ): Promise<unknown> {
    const { response, mode } = await this.send(body, false, incomingHeaders, requestOptions);
    if (mode === "chatgpt") {
      const sseText = await response.text();
      return extractTerminalResponseFromSSE(sseText);
    }
    return response.json();
  }

  private async send(
    body: unknown,
    stream: boolean,
    incomingHeaders?: HeaderSource,
    requestOptions?: OpenAIRequestOptions,
  ): Promise<{ response: Response; mode: OpenAIAuthMode }> {
    const auth = await resolveOpenAIAuth(incomingHeaders, {
      authPath: this.authPath,
      allowLocalAuthFallback: this.allowLocalAuthFallback,
    });
    if (!auth) {
      throw new OpenAIPassthroughError({
        status: 401,
        errorType: "authentication_error",
        errorCode: "missing_openai_credentials",
        safeMessage:
          "OpenAI / ChatGPT credentials not found. Sign in to ChatGPT in Codex (or enable ChatGPT login in Settings for automatic OAuth refresh) or provide an Authorization header.",
      });
    }

    const url = resolveUpstreamResponsesUrl(auth.mode);
    const upstreamStream = auth.mode === "chatgpt" ? true : stream;
    let requestBody = prepareOpenAIRequestBody(body, auth.mode, upstreamStream);
    const hadTurnState = Boolean(
      auth.mode === "chatgpt" && readHeader(incomingHeaders, "x-codex-turn-state"),
    );

    for (let attempt = 0; ; attempt++) {
      const headers = buildUpstreamHeaders(
        auth,
        upstreamStream,
        incomingHeaders,
        attempt === 0,
      );
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        signal: requestOptions?.signal,
      });

      if (response.ok) {
        return { response, mode: auth.mode };
      }

      const safeHeaders = extractSafePassthroughHeaders(response.headers);
      const text = await response.text();
      const isOwnershipError = isHistoryOwnershipError(response.status, text);

      if (attempt === 0 && isOwnershipError) {
        const recovery = prepareHistoryRecovery(requestBody);
        if (recovery || hadTurnState) {
          console.warn(
            "[Codex OpenAI Passthrough] Retrying cross-upstream history once:",
            recovery
              ? `${recovery.removedIds} item IDs and ${recovery.removedReasoning} reasoning items removed${hadTurnState ? " + dropped stale x-codex-turn-state" : ""}; conversation and tool content retained.`
              : "dropped stale x-codex-turn-state.",
          );
          requestBody = prepareOpenAIRequestBody(
            recovery ? recovery.body : requestBody,
            auth.mode,
            upstreamStream,
          );
          continue;
        }
      }

      if (isOwnershipError && hasEncryptedCompactionItem(requestBody.input)) {
        throw new OpenAIPassthroughError({
          status: 400,
          errorType: "invalid_request_error",
          errorCode: "incompatible_encrypted_compaction",
          safeMessage:
            "This session contains an encrypted compaction item from another upstream that cannot be decrypted here. Switch back to the original model to summarize, or start a new chat.",
          responseHeaders: safeHeaders,
        });
      }

      throw parseStructuredUpstreamError(response.status, text, safeHeaders);
    }
  }
}

function sanitizeReasoningLevels(
  raw: unknown,
): Array<{ effort: string; description: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const levels: Array<{ effort: string; description: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as { effort?: unknown; description?: unknown };
    if (typeof rec.effort !== "string" || rec.effort.trim().length === 0) continue;
    levels.push({
      effort: rec.effort.trim(),
      description:
        typeof rec.description === "string" && rec.description.trim().length > 0
          ? rec.description.trim()
          : `${rec.effort.trim()} reasoning effort`,
    });
  }
  return levels.length > 0 ? levels : undefined;
}

export function parseVisibleOpenAICatalogEntries(raw: unknown): OpenAICatalogRawEntry[] {
  if (!raw || typeof raw !== "object") return [];
  const models = (raw as { models?: unknown }).models;
  if (!Array.isArray(models)) return [];

  const result: OpenAICatalogRawEntry[] = [];
  const seen = new Set<string>();
  for (const item of models) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.slug !== "string" || entry.slug.trim().length === 0) continue;
    if (entry.visibility !== "list") continue;
    if (entry.supported_in_api === false) continue;

    const rawSlug = stripOpenAIModelPrefix(entry.slug.trim());
    const key = rawSlug.toLowerCase();
    if (!rawSlug || seen.has(key)) continue;
    seen.add(key);

    const sanitized: OpenAICatalogRawEntry = {
      ...entry,
      slug: rawSlug,
      display_name:
        typeof entry.display_name === "string" && entry.display_name.trim().length > 0
          ? entry.display_name.trim()
          : rawSlug,
      description:
        typeof entry.description === "string" && entry.description.trim().length > 0
          ? entry.description.trim()
          : undefined,
      visibility: "list",
      supported_in_api: true,
      context_window:
        typeof entry.context_window === "number" &&
        Number.isFinite(entry.context_window) &&
        entry.context_window > 0
          ? entry.context_window
          : undefined,
      max_context_window:
        typeof entry.max_context_window === "number" &&
        Number.isFinite(entry.max_context_window) &&
        entry.max_context_window > 0
          ? entry.max_context_window
          : undefined,
      default_reasoning_level:
        typeof entry.default_reasoning_level === "string" &&
        entry.default_reasoning_level.trim().length > 0
          ? entry.default_reasoning_level.trim()
          : undefined,
      supported_reasoning_levels: sanitizeReasoningLevels(
        entry.supported_reasoning_levels,
      ),
      comp_hash:
        typeof entry.comp_hash === "string" && entry.comp_hash.trim().length > 0
          ? entry.comp_hash.trim()
          : undefined,
      use_responses_lite:
        typeof entry.use_responses_lite === "boolean"
          ? entry.use_responses_lite
          : undefined,
    };
    result.push(sanitized);
  }
  return result;
}

function isResponsesCapableOpenAIApiModel(id: string): boolean {
  const lower = id.toLowerCase();
  if (
    lower.includes("embedding") ||
    lower.includes("whisper") ||
    lower.includes("tts") ||
    lower.includes("dall-e") ||
    lower.includes("moderation") ||
    lower.includes("realtime") ||
    lower.includes("audio") ||
    lower.includes("transcribe") ||
    lower.includes("image")
  ) {
    return false;
  }
  return (
    lower.startsWith("gpt-4") ||
    lower.startsWith("gpt-5") ||
    lower.startsWith("gpt-6") ||
    lower.startsWith("o1") ||
    lower.startsWith("o3") ||
    lower.startsWith("o4") ||
    lower.includes("codex")
  );
}

function parseOpenAIApiModelsResponse(
  raw: unknown,
  includeLegacy = false,
): OpenAICatalogRawEntry[] {
  if (!raw || typeof raw !== "object") return [];
  const data = (raw as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const out: OpenAICatalogRawEntry[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = (item as { id?: unknown }).id;
    if (typeof id !== "string" || id.trim().length === 0) continue;
    const rawSlug = stripOpenAIModelPrefix(id.trim());
    const key = rawSlug.toLowerCase();
    if (!isResponsesCapableOpenAIApiModel(rawSlug) || seen.has(key)) continue;
    if (!includeLegacy && isLegacyCodexModel(rawSlug)) continue;
    seen.add(key);
    out.push({
      slug: rawSlug,
      display_name: rawSlug,
      visibility: "list",
      supported_in_api: true,
      use_responses_lite: false,
    });
  }
  return out;
}

async function readOpenAIModelsCache(
  cachePath: string,
): Promise<OpenAICatalogRawEntry[]> {
  try {
    const raw = await fs.readFile(cachePath, "utf-8");
    return parseVisibleOpenAICatalogEntries(JSON.parse(raw));
  } catch {
    return [];
  }
}

export interface LoadOpenAICatalogOptions {
  authPath?: string;
  cachePath?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  skipRemote?: boolean;
  includeLegacy?: boolean;
}

/**
 * Discover OpenAI official Codex models for passthrough routing.
 *
 * - ChatGPT mode: live fetch from ChatGPT Codex models endpoint (5s timeout).
 *   On 401/403 (expired/invalid credentials) returns `[]` instead of
 *   resurrecting stale cached models; on network/timeout failures falls back
 *   to `~/.codex/models_cache.json`.
 * - API-key mode: live fetch from `https://api.openai.com/v1/models` (filtering
 *   to Responses-capable models), with the same 401/403 vs network fallback
 *   distinction.
 */
export async function loadOpenAICodexCatalogEntries(
  options?: LoadOpenAICatalogOptions,
): Promise<OpenAICatalogRawEntry[]> {
  const authPath = options?.authPath ?? getDefaultAuthPath();
  const cachePath = options?.cachePath ?? getDefaultModelsCachePath();
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_MODELS_TIMEOUT_MS;

  if (!options?.skipRemote) {
    try {
      const auth = await resolveOpenAIAuth(undefined, {
        authPath,
        allowLocalAuthFallback: true,
      });
      if (auth) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          if (auth.mode === "chatgpt") {
            const headers: Record<string, string> = {
              accept: "application/json",
              authorization: `Bearer ${auth.token}`,
              originator: DEFAULT_ORIGINATOR,
              "user-agent": DEFAULT_USER_AGENT,
            };
            if (auth.accountId) {
              headers["chatgpt-account-id"] = auth.accountId;
            }
            const resp = await fetchImpl(CHATGPT_CODEX_MODELS_URL, {
              headers,
              signal: controller.signal,
            });
            if (resp.status === 401 || resp.status === 403) {
              return [];
            }
            if (resp.ok) {
              return parseVisibleOpenAICatalogEntries(await resp.json());
            }
          } else {
            const resp = await fetchImpl(OPENAI_API_MODELS_URL, {
              headers: {
                accept: "application/json",
                authorization: `Bearer ${auth.token}`,
              },
              signal: controller.signal,
            });
            if (resp.status === 401 || resp.status === 403) {
              return [];
            }
            if (resp.ok) {
              return parseOpenAIApiModelsResponse(
                await resp.json(),
                options?.includeLegacy === true,
              );
            }
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch {
      // Network/timeout error — fall through to local models_cache.json
    }
  }

  return readOpenAIModelsCache(cachePath);
}

export function openaiCatalogEntriesToModelInfos(
  entries: OpenAICatalogRawEntry[],
): AgentModelInfo[] {
  return entries.map((entry) => {
    const reasoningEfforts = sanitizeReasoningLevels(
      entry.supported_reasoning_levels,
    )?.map((level) => level.effort);
    return {
      id: toOpenAIPassthroughSlug(entry.slug),
      name: formatOpenAIDisplayName(entry.display_name, entry.slug),
      contextWindow:
        typeof entry.context_window === "number" ? entry.context_window : undefined,
      reasoningEfforts:
        reasoningEfforts && reasoningEfforts.length > 0 ? reasoningEfforts : undefined,
    };
  });
}

/**
 * Single shared merger for Copilot models + OpenAI passthrough models used by
 * `codexPlugin.fetchModels` and `GET /codex/v1/models`.
 */
export function mergeCodexAndOpenAIModels(
  copilotModels: AgentModelInfo[],
  openaiEntries: OpenAICatalogRawEntry[],
): AgentModelInfo[] {
  const seen = new Set<string>();
  const merged: AgentModelInfo[] = [];

  for (const model of copilotModels) {
    const key = model.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(model);
  }

  for (const model of openaiCatalogEntriesToModelInfos(openaiEntries)) {
    const key = model.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(model);
  }

  return merged;
}