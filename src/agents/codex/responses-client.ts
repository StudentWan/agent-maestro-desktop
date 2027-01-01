/**
 * Codex-side HTTP client for Copilot's native OpenAI Responses endpoint.
 *
 * Why a separate client (instead of going through the generic
 * CopilotClient or the Codex converter):
 *
 *   - Newer reasoning-capable models (gpt-5.5 and friends) are routed by
 *     Copilot ONLY via `/responses`. Posting them to `/chat/completions`
 *     yields HTTP 400 with `unsupported_api_for_model` ("model is not
 *     accessible via the /chat/completions endpoint"). Translating
 *     Responses → ChatCompletions therefore breaks for exactly the model
 *     family Codex CLI is most useful with.
 *   - Responses semantics (output_item.added, function_call, reasoning
 *     summary, sequence_number) are richer than ChatCompletions. Round-
 *     tripping them through ChatCompletions loses information, so we keep
 *     the native Responses events and payloads.
 *
 * This client forwards Codex's native body to `${baseUrl}/responses` with
 * Copilot auth headers and streams the response back. A connection-ownership
 * rejection gets one retry without stale item IDs and reasoning history.
 * The Codex route handler normalizes unstable
 * output item IDs in SSE events; other response payload fields are preserved.
 * Unsupported request parameters are stripped by sanitizeBody below.
 *
 * Lives in src/agents/codex/ (not src/copilot/) so the boundary contract
 * holds: Codex-specific networking stays Codex-specific. The generic
 * Copilot client knows nothing about Responses.
 */
import type { TokenManager } from "../../copilot/token-manager";
import {
  buildCopilotHeaders,
  buildCopilotStreamHeaders,
} from "../../copilot/headers";
import { CopilotUpstreamError, truncateUpstreamBody } from "../../copilot/upstream-error";
import {
  hasEncryptedCompactionItem,
  isHistoryOwnershipError,
  prepareHistoryRecovery,
} from "./responses-history";
import { IncompatibleEncryptedCompactionError } from "./converter/responses-to-openai";
import {
  flattenResponsesTools,
  isEmptyToolNameMapping,
  resolveFlatToolName,
  type ToolNameMapping,
} from "./converter/tool-converter";
import { restoreResponsesPayloadToolNamespaces } from "./responses-stream";

/** Resolve `${baseUrl}/responses`, normalising any trailing `/v1` segment. */
function resolveResponsesUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  return `${normalized}/responses`;
}

/**
 * Determine whether a Responses API request is user-initiated or an agent
 * follow-up turn (e.g. submitting `function_call_output` / `custom_tool_call_output`
 * after a tool call). Sending `X-Initiator: agent` prevents Copilot from
 * charging autonomous tool-loop callbacks as fresh user-initiated requests.
 */
export function inferCodexResponsesInitiator(input: unknown): "user" | "agent" {
  if (typeof input === "string") return "user";
  if (!Array.isArray(input) || input.length === 0) return "user";
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as { type?: unknown; role?: unknown };
    const itemType = typeof record.type === "string" ? record.type : undefined;
    if (
      itemType === "function_call_output" ||
      itemType === "custom_tool_call_output" ||
      itemType === "function_call" ||
      itemType === "custom_tool_call" ||
      itemType === "reasoning"
    ) {
      return "agent";
    }
    return record.role === "user" ? "user" : "agent";
  }
  return "user";
}

function hasVisionInput(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const input = (body as { input?: unknown }).input;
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

/**
 * Body fields we strip before forwarding. Two categories share this list:
 *
 *  - State-carrying parameters Copilot's `/responses` validator rejects
 *    because the proxy is stateless (`previous_response_id`, `conversation`).
 *    The route handler also rejects these up front with a 400; the strip
 *    here is belt-and-braces.
 *
 *  - OpenAI-only metadata Copilot silently ignores: cache hints, billing
 *    tier, user/safety identifiers, optional `prompt` template, opaque
 *    `metadata` bag, `store`/`background`/`include` (all assume a stateful
 *    Responses store, which Copilot is not). Removing them shrinks long-
 *    session payloads enough to dodge upstream 413 Payload Too Large at
 *    the margin — matches what Joouis's VS Code-extension version does.
 */
const STRIPPED_BODY_FIELDS = [
  "previous_response_id",
  "conversation",
  "store",
  "include",
  "background",
  "prompt",
  "prompt_cache_key",
  "service_tier",
  "user",
  "safety_identifier",
  "metadata",
  "client_metadata",
] as const;

export function isOpenAINativeResponsesModel(model: unknown): boolean {
  if (typeof model !== "string") return true;
  const id = model.toLowerCase();
  return (
    id.startsWith("gpt-") ||
    id.startsWith("openai/") ||
    id.startsWith("o1") ||
    id.startsWith("o3") ||
    id.startsWith("o4") ||
    id.startsWith("o5") ||
    id.includes("codex")
  );
}

export interface ResponsesStreamResult {
  response: Response;
  toolNameMapping?: ToolNameMapping;
}

function flattenInputToolCalls(
  input: unknown,
  mapping?: ToolNameMapping,
): { input: unknown; changed: boolean } {
  if (!Array.isArray(input)) return { input, changed: false };
  let changed = false;
  const out = input.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    if (
      (record.type === "function_call" || record.type === "custom_tool_call") &&
      typeof record.name === "string" &&
      typeof record.namespace === "string" &&
      record.namespace.trim().length > 0
    ) {
      const flatName = resolveFlatToolName(
        record.name,
        record.namespace,
        mapping,
      );
      const { namespace: _ns, ...rest } = record;
      changed = true;
      return { ...rest, name: flatName };
    }
    return item;
  });
  return { input: changed ? out : input, changed };
}

function flattenToolChoice(
  toolChoice: unknown,
  mapping?: ToolNameMapping,
): { toolChoice: unknown; changed: boolean } {
  if (!toolChoice || typeof toolChoice !== "object" || Array.isArray(toolChoice)) {
    return { toolChoice, changed: false };
  }
  const record = toolChoice as Record<string, unknown>;
  if (
    record.type === "function" &&
    typeof record.name === "string" &&
    typeof record.namespace === "string" &&
    record.namespace.trim().length > 0
  ) {
    const flatName = resolveFlatToolName(record.name, record.namespace, mapping);
    const { namespace: _ns, ...rest } = record;
    return { toolChoice: { ...rest, name: flatName }, changed: true };
  }
  return { toolChoice, changed: false };
}

function sanitizeToolsForModel(
  tools: unknown,
  model: unknown,
): { tools: unknown; mapping?: ToolNameMapping; changed: boolean } {
  if (!Array.isArray(tools) || isOpenAINativeResponsesModel(model)) {
    return { tools, changed: false };
  }

  const flattened = flattenResponsesTools(tools);
  return {
    tools: flattened.tools,
    mapping: isEmptyToolNameMapping(flattened.mapping)
      ? undefined
      : flattened.mapping,
    changed: flattened.changed,
  };
}

function sanitizeBody(body: unknown): {
  body: unknown;
  toolNameMapping?: ToolNameMapping;
} {
  if (!body || typeof body !== "object") return { body };
  const obj = body as Record<string, unknown>;
  let changed = false;
  let toolNameMapping: ToolNameMapping | undefined;
  const out: Record<string, unknown> = {};

  const isNonOpenAI = !isOpenAINativeResponsesModel(obj.model);

  // Flatten tools first so input history items and tool_choice share the exact
  // same flat names when forwarding to non-OpenAI Responses models.
  let sanitizedTools: unknown = obj.tools;
  if (Object.hasOwn(obj, "tools")) {
    const res = sanitizeToolsForModel(obj.tools, obj.model);
    if (res.changed) changed = true;
    sanitizedTools = res.tools;
    toolNameMapping = res.mapping;
  }

  for (const [key, value] of Object.entries(obj)) {
    if ((STRIPPED_BODY_FIELDS as readonly string[]).includes(key)) {
      changed = true;
      continue;
    }
    if (key === "tools") {
      out[key] = sanitizedTools;
      continue;
    }
    // Always flatten namespaced history calls and tool_choice for non-OpenAI
    // models, even when the current request has no namespace tools (e.g. an
    // MCP server was disabled mid-session or tools were omitted).
    if (key === "input" && isNonOpenAI) {
      const flattenedInput = flattenInputToolCalls(value, toolNameMapping);
      if (flattenedInput.changed) changed = true;
      out[key] = flattenedInput.input;
      continue;
    }
    if (key === "tool_choice" && isNonOpenAI) {
      const flattenedChoice = flattenToolChoice(value, toolNameMapping);
      if (flattenedChoice.changed) changed = true;
      out[key] = flattenedChoice.toolChoice;
      continue;
    }
    out[key] = value;
  }
  return { body: changed ? out : body, toolNameMapping };
}

export class CopilotResponsesClient {
  constructor(private readonly tokenManager: TokenManager) {}

  /**
   * Forward a non-streaming Responses request. Returns the parsed JSON
   * body unchanged from Copilot.
   */
  async createResponse(
    body: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown> {
    const { response, toolNameMapping } = await this.send(body, false, options);
    const json = await response.json();
    return restoreResponsesPayloadToolNamespaces(json, toolNameMapping);
  }

  /**
   * Forward a streaming Responses request and return both the upstream SSE
   * `Response` and the exact `toolNameMapping` produced by `sanitizeBody`, so
   * the route restores namespaced `function_call` events from the same mapping
   * without recomputing it.
   */
  async createResponseStream(
    body: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<ResponsesStreamResult> {
    return this.send(body, true, options);
  }

  private async send(
    body: unknown,
    stream: boolean,
    options?: { signal?: AbortSignal },
  ): Promise<{ response: Response; toolNameMapping?: ToolNameMapping }> {
    const tokenBundle = await this.tokenManager.getTokenBundle();
    const sanitized = sanitizeBody(body);
    let requestBody = { ...(sanitized.body as object), stream };
    const visionHeader: Record<string, string> = hasVisionInput(requestBody)
      ? { "Copilot-Vision-Request": "true" }
      : {};

    // Only retry a rejected HTTP request, before any SSE events or tool calls
    // have reached Codex. Never replay a stream that has already started.
    for (let attempt = 0; ; attempt++) {
      const initiator = inferCodexResponsesInitiator(
        (requestBody as { input?: unknown }).input,
      );
      const headers = {
        ...(stream
          ? buildCopilotStreamHeaders(tokenBundle.token)
          : buildCopilotHeaders(tokenBundle.token)),
        "X-Initiator": initiator,
        ...visionHeader,
      };
      const response = await fetch(resolveResponsesUrl(tokenBundle.baseUrl), {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (response.ok) {
        return { response, toolNameMapping: sanitized.toolNameMapping };
      }

      const text = await response.text();
      const isOwnershipError = isHistoryOwnershipError(response.status, text);
      if (attempt === 0 && isOwnershipError) {
        const recovery = prepareHistoryRecovery(requestBody);
        if (recovery) {
          console.warn(
            "[Codex Responses] Retrying rejected history once:",
            `${recovery.removedIds} item IDs and ${recovery.removedReasoning} reasoning items removed; conversation and tool content retained.`,
          );
          requestBody = { ...recovery.body, stream };
          continue;
        }
      }
      if (
        response.status === 400 &&
        isOwnershipError &&
        hasEncryptedCompactionItem((requestBody as { input?: unknown }).input)
      ) {
        throw new IncompatibleEncryptedCompactionError(
          "This session contains an encrypted compaction item from another upstream that Copilot cannot decrypt. Switch back to the original model to summarize, or start a new chat.",
        );
      }
      throw new CopilotUpstreamError(
        `Copilot Responses API${stream ? " stream" : ""} error (${response.status})`,
        response.status,
        truncateUpstreamBody(text),
      );
    }
  }
}
