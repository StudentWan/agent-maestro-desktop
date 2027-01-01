export const DSH_RESPONSE_PROVIDER_KEY = "agent-maestro-response";
export const DSH_CHAT_PROVIDER_KEY = "agent-maestro-completions";
export const DSH_API_KEY_ENV = "AGENT_MAESTRO_RESPONSE_API_KEY";
export const DSH_PLACEHOLDER_API_KEY = "agent-maestro-local";
// Keep DSH's cumulative base64 image budget below Agent Maestro's 4.5 MB
// image-pruning threshold (~600 KB headroom for text/tool JSON) so DSH's own
// deterministic image offloading runs first without proxy-side per-turn pruning.
export const DSH_SAFE_MAX_REQUEST_IMAGE_BYTES = 3_932_160; // 3.75 MiB

export interface DshCatalogModel {
  id: string;
  display_name?: string;
  context_window?: number;
  max_output_tokens?: number;
  supported_endpoints?: string[];
  reasoning_efforts?: string[];
  supports_vision?: boolean;
  picker_enabled?: boolean;
}

export interface DshProviderModelEntry {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  input: Array<"text" | "image">;
  reasoningEfforts?: Record<string, string>;
}

export interface DshProviderConfigEntry {
  key: string;
  displayName: string;
  apiKeyEnv: string;
  api: "openai-responses" | "openai-completions";
  baseURL: string;
  defaultContextWindow: number;
  defaultMaxTokens: number;
  maxRequestImageBytes: number;
  reasoning?: string;
  compat?: {
    promptCacheKeyMode?: "auto" | "enabled" | "disabled";
  };
  models: DshProviderModelEntry[];
}

export interface DshSetupPlan {
  port: number;
  baseURL: string;
  apiKeyEnv: string;
  placeholderApiKey: string;
  providers: DshProviderConfigEntry[];
  yamlSnippet: string;
  totalModels: number;
  omittedLegacyCount: number;
}

const DATED_SNAPSHOT_RE = /-\d{4}-\d{2}-\d{2}$/;
const LEGACY_MODEL_ID_RE =
  /^(?:gpt-3\.5|gpt-4(?:\b|-|o|1|\.)|o1(?:-|$)|claude-3\.5|claude-3-)/i;
const INTERNAL_MODEL_RE =
  /(?:^|[-_\s(])internal(?:\s+only)?(?:[-_\s)]|$)|experimental-internal/i;
const RESPONSES_PREFERRED_RE = /^(?:gpt-[5-9]|o[1-9]|codex|grok-|mai-)/i;

const DSH_DIRECT_EFFORTS = new Set([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * Identify older / dated-snapshot / picker-hidden Copilot models so the
 * generated DSH provider config stays clean and focused on modern models by
 * default. Callers can still opt in via `includeLegacy: true`.
 */
export function isLegacyDshModel(model: DshCatalogModel): boolean {
  if (model.picker_enabled === false) return true;
  if (DATED_SNAPSHOT_RE.test(model.id)) return true;
  if (LEGACY_MODEL_ID_RE.test(model.id)) return true;
  if (
    INTERNAL_MODEL_RE.test(model.id) ||
    (typeof model.display_name === "string" &&
      INTERNAL_MODEL_RE.test(model.display_name))
  ) {
    return true;
  }
  if (
    !Array.isArray(model.supported_endpoints) ||
    model.supported_endpoints.length === 0
  ) {
    return true;
  }
  return false;
}

/**
 * Map Copilot's `capabilities.supports.reasoning_effort` array onto DSH's
 * strict `ModelThinkingLevel` map (`off`, `minimal`, `low`, `medium`, `high`,
 * `xhigh`, `max`). Returns `undefined` when no non-off level exists.
 */
export function mapCopilotEffortsToDsh(
  efforts?: readonly string[],
): Record<string, string> | undefined {
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined;
  const out: Record<string, string> = {};
  let nonOffCount = 0;

  for (const raw of efforts) {
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().toLowerCase();
    if (!normalized) continue;
    if (normalized === "none") {
      out.off = "none";
    } else if (DSH_DIRECT_EFFORTS.has(normalized)) {
      out[normalized] = normalized;
      nonOffCount++;
    }
  }

  return nonOffCount > 0 ? out : undefined;
}

function prefersResponsesForDsh(model: DshCatalogModel): boolean {
  const eps = model.supported_endpoints;
  if (Array.isArray(eps) && eps.length > 0) {
    const hasResp = eps.includes("/responses");
    const hasChat = eps.includes("/chat/completions");
    if (hasResp && !hasChat) return true;
    if (hasChat && !hasResp) return false;
    if (hasResp && hasChat) {
      return RESPONSES_PREFERRED_RE.test(model.id);
    }
  }
  return false;
}

function toProviderModelEntry(model: DshCatalogModel): DshProviderModelEntry {
  const contextWindow =
    typeof model.context_window === "number" && model.context_window > 0
      ? model.context_window
      : 128_000;
  const maxTokens =
    typeof model.max_output_tokens === "number" && model.max_output_tokens > 0
      ? model.max_output_tokens
      : 16_384;
  const input: Array<"text" | "image"> =
    model.supports_vision === false ? ["text"] : ["text", "image"];
  const reasoningEfforts = mapCopilotEffortsToDsh(model.reasoning_efforts);

  return {
    id: model.id,
    name: model.display_name || model.id,
    contextWindow,
    maxTokens,
    input,
    ...(reasoningEfforts ? { reasoningEfforts } : {}),
  };
}

function yamlScalar(value: string): string {
  if (/^[a-zA-Z0-9._:/-]+$/.test(value) && !/^(true|false|null|yes|no|on|off)$/i.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "''")}'`;
}

function renderDshYamlSnippet(providers: readonly DshProviderConfigEntry[]): string {
  const lines: string[] = [
    "- id: llm-pi-ai",
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    "  config:",
    "    providers:",
  ];

  for (const p of providers) {
    lines.push(`      ${p.key}:`);
    lines.push(`        displayName: ${yamlScalar(p.displayName)}`);
    lines.push(`        apiKeyEnv: ${p.apiKeyEnv}`);
    lines.push(`        api: ${p.api}`);
    lines.push(`        baseURL: ${p.baseURL}`);
    lines.push(`        defaultContextWindow: ${p.defaultContextWindow}`);
    lines.push(`        defaultMaxTokens: ${p.defaultMaxTokens}`);
    lines.push(`        maxRequestImageBytes: ${p.maxRequestImageBytes}`);
    if (p.reasoning) {
      lines.push(`        reasoning: ${p.reasoning}`);
    }
    if (p.compat && Object.keys(p.compat).length > 0) {
      lines.push("        compat:");
      for (const [ck, cv] of Object.entries(p.compat)) {
        if (cv !== undefined) {
          lines.push(`          ${ck}: ${yamlScalar(String(cv))}`);
        }
      }
    }
    lines.push("        models:");
    for (const m of p.models) {
      lines.push(`          - id: ${yamlScalar(m.id)}`);
      lines.push(`            name: ${yamlScalar(m.name)}`);
      lines.push(`            contextWindow: ${m.contextWindow}`);
      lines.push(`            maxTokens: ${m.maxTokens}`);
      lines.push("            input:");
      for (const modality of m.input) {
        lines.push(`              - ${modality}`);
      }
      if (m.reasoningEfforts) {
        lines.push("            reasoningEfforts:");
        for (const [level, wire] of Object.entries(m.reasoningEfforts)) {
          lines.push(`              ${level}: ${yamlScalar(wire)}`);
        }
      }
    }
  }

  return lines.join("\n");
}

/**
 * Build an account-specific DSH setup plan (UI guide + YAML snippet + sync
 * payload) dynamically from the user's live `/dsh/v1/models` catalog.
 *
 * Pure & browser-safe (zero Node.js imports) so both renderer and main
 * process share the exact same grouping and schema-mapping rules.
 */
export function buildDshSetupPlan(
  port: number,
  catalogModels: readonly DshCatalogModel[],
  options?: { includeLegacy?: boolean; selectedModelIds?: readonly string[] },
): DshSetupPlan {
  const baseURL = `http://127.0.0.1:${port}/dsh/v1`;
  const includeLegacy = options?.includeLegacy === true;

  const modernModels = catalogModels.filter((m) => !isLegacyDshModel(m));
  const eligible =
    includeLegacy || modernModels.length === 0 ? [...catalogModels] : modernModels;
  const omittedLegacyCount = Math.max(0, catalogModels.length - eligible.length);

  let selected: DshCatalogModel[];
  if (Array.isArray(options?.selectedModelIds)) {
    const wanted = new Set(options.selectedModelIds);
    // Preserve catalog order and allow explicitly chosen IDs even if legacy
    selected = catalogModels.filter((m) => wanted.has(m.id));
  } else {
    selected = eligible;
  }

  const responsesModels: DshProviderModelEntry[] = [];
  const chatModels: DshProviderModelEntry[] = [];

  for (const model of selected) {
    if (!model?.id) continue;
    const entry = toProviderModelEntry(model);
    if (prefersResponsesForDsh(model)) {
      responsesModels.push(entry);
    } else {
      chatModels.push(entry);
    }
  }

  const providers: DshProviderConfigEntry[] = [];

  if (responsesModels.length > 0) {
    const maxCtx = Math.max(...responsesModels.map((m) => m.contextWindow));
    const maxOut = Math.max(...responsesModels.map((m) => m.maxTokens));
    const hasMedium = responsesModels.some((m) => Boolean(m.reasoningEfforts?.medium));
    providers.push({
      key: DSH_RESPONSE_PROVIDER_KEY,
      displayName: "Agent Maestro (Responses)",
      apiKeyEnv: DSH_API_KEY_ENV,
      api: "openai-responses",
      baseURL,
      defaultContextWindow: maxCtx,
      defaultMaxTokens: maxOut,
      maxRequestImageBytes: DSH_SAFE_MAX_REQUEST_IMAGE_BYTES,
      ...(hasMedium ? { reasoning: "medium" } : {}),
      models: responsesModels,
    });
  }

  if (chatModels.length > 0) {
    const maxCtx = Math.max(...chatModels.map((m) => m.contextWindow));
    const maxOut = Math.max(...chatModels.map((m) => m.maxTokens));
    const hasMedium = chatModels.some((m) => Boolean(m.reasoningEfforts?.medium));
    providers.push({
      key: DSH_CHAT_PROVIDER_KEY,
      displayName: "Agent Maestro (Chat)",
      apiKeyEnv: DSH_API_KEY_ENV,
      api: "openai-completions",
      baseURL,
      defaultContextWindow: maxCtx,
      defaultMaxTokens: maxOut,
      maxRequestImageBytes: DSH_SAFE_MAX_REQUEST_IMAGE_BYTES,
      ...(hasMedium ? { reasoning: "medium" } : {}),
      // Enable prompt_cache_key on custom localhost Chat Completions routes
      // (pi-ai's `auto` only sends it for api.openai.com), giving Agent Maestro
      // a stable per-session key for sticky upstream cache routing.
      compat: { promptCacheKeyMode: "enabled" },
      models: chatModels,
    });
  }

  return {
    port,
    baseURL,
    apiKeyEnv: DSH_API_KEY_ENV,
    placeholderApiKey: DSH_PLACEHOLDER_API_KEY,
    providers,
    yamlSnippet: renderDshYamlSnippet(providers),
    totalModels: responsesModels.length + chatModels.length,
    omittedLegacyCount,
  };
}
