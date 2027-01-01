import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { parse, stringify } from "smol-toml";
import type { AgentLocalConfigSnippet, AgentModelInfo, AgentWriteModelOptions } from "../types";
import {
  formatOpenAIDisplayName,
  mergeCodexAndOpenAIModels,
  resolveCodexHome,
  toOpenAIPassthroughSlug,
  type OpenAICatalogRawEntry,
} from "./openai-passthrough";

/**
 * Local writer for `~/.codex/config.toml`.
 *
 * Codex CLI doesn't support env vars for "where do I send my API calls"
 * the way Claude does — it reads `model_providers.<name>.base_url` and
 * `wire_api` from a TOML config file. So we manage that file in-place.
 *
 * Approach (matches upstream Joouis/agent-maestro):
 *   1. Read the existing file (empty string if missing).
 *   2. Parse it with `smol-toml` into a JS object.
 *   3. Merge our keys (`model`, `model_provider`,
 *      `model_providers["agent-maestro"]`) on top of the parsed object.
 *   4. `stringify` the merged object and atomically write it back.
 *
 * Trade-off vs. marker-comment splicing: this DOES NOT preserve user
 * comments or formatting (smol-toml is not a round-tripping parser).
 * In return, we get a structurally correct TOML output where root-level
 * keys (`model_provider`, `model`) are guaranteed to appear before any
 * `[table]` header — otherwise TOML parses them as fields of the most
 * recent table and Codex silently ignores them. The marker approach got
 * this wrong by inserting our block after user-authored tables.
 *
 * Fields we own (and clean up on remove):
 *   model_provider = "agent-maestro"
 *   [model_providers.agent-maestro]
 *     name, base_url, wire_api, stream_idle_timeout_ms
 *
 * `model` is treated as user-owned in remove (we don't know whether it
 * was set by us or by the user) but is overwritten by `writeModel`.
 */

const CODEX_DIR = path.join(os.homedir(), ".codex");
const CONFIG_PATH = path.join(CODEX_DIR, "config.toml");
const MODEL_CATALOG_PATH = path.join(CODEX_DIR, "agent-maestro-models.json");

function getConfigPath(): string {
  return path.join(resolveCodexHome(), "config.toml");
}

function getModelCatalogPath(): string {
  return path.join(resolveCodexHome(), "agent-maestro-models.json");
}

const PROVIDER_NAME = "agent-maestro";
const PROVIDER_DISPLAY = "Agent Maestro Desktop";

interface CodexConfig {
  model?: string;
  model_provider?: string;
  model_context_window?: number;
  model_catalog_json?: string;
  model_providers?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

function isTomlTable(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function putManagedProviderFirst(
  modelProviders: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  if (!(PROVIDER_NAME in modelProviders)) {
    return modelProviders;
  }

  const { [PROVIDER_NAME]: managedProvider, ...otherProviders } =
    modelProviders;
  return {
    [PROVIDER_NAME]: managedProvider,
    ...otherProviders,
  };
}

/**
 * Canonicalize the table order before stringifying. Standard TOML parsers do
 * not care where a table appears, but some Codex app/CLI combinations have
 * behaved order-sensitively when a user config has many tables. Keep the
 * provider block near the root keys, matching the layout users found reliable.
 */
function orderForStringify(config: CodexConfig): CodexConfig {
  const ordered: CodexConfig = {};

  for (const [key, value] of Object.entries(config)) {
    if (key !== "model_providers" && !isTomlTable(value)) {
      ordered[key] = value;
    }
  }

  if (config.model_providers) {
    ordered.model_providers = putManagedProviderFirst(config.model_providers);
  }

  for (const [key, value] of Object.entries(config)) {
    if (key !== "model_providers" && isTomlTable(value)) {
      ordered[key] = value;
    }
  }

  return ordered;
}

function stringifyCodexConfig(config: CodexConfig): string {
  return stringify(orderForStringify(config));
}

async function readFileOrEmpty(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, "utf-8");
  } catch {
    return "";
  }
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  try {
    await fs.writeFile(tmpPath, content, "utf-8");
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

/**
 * Parse the existing config.toml safely. A parse error means the user has
 * a broken file already — in that case we start from an empty object so
 * the next write produces something valid (and the user's broken content
 * is overwritten, which is the same behaviour as upstream).
 */
function parseExisting(raw: string): CodexConfig {
  if (!raw.trim()) return {};
  try {
    return parse(raw) as CodexConfig;
  } catch (error) {
    console.warn(
      `[CodexConfig] Existing config.toml failed to parse — starting fresh: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return {};
  }
}

/**
 * Apply our provider on top of an existing parsed config. Other
 * `[model_providers.*]` entries (e.g. `openai`, user-defined) are
 * preserved.
 */
export interface CodexProviderOptions {
  requiresOpenaiAuth?: boolean;
}

function mergeProvider(
  existing: CodexConfig,
  port: number,
  modelId: string | null,
  contextWindow?: number,
  options?: CodexProviderOptions,
): CodexConfig {
  const managedProvider: Record<string, unknown> = {
    name: PROVIDER_DISPLAY,
    base_url: `http://127.0.0.1:${port}/codex/v1`,
    wire_api: "responses",
    stream_idle_timeout_ms: 600_000,
  };
  if (options?.requiresOpenaiAuth) {
    managedProvider.requires_openai_auth = true;
  }

  const merged: CodexConfig = {
    ...existing,
    model_provider: PROVIDER_NAME,
    model_providers: {
      ...(existing.model_providers ?? {}),
      [PROVIDER_NAME]: managedProvider,
    },
  };
  if (modelId) {
    merged.model = modelId;
  }
  if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
    merged.model_context_window = contextWindow;
  }
  return merged;
}

/**
 * Strip our provider out of an existing parsed config. Returns null if
 * the resulting object is empty (so the caller can decide whether to
 * truncate the file or leave it alone).
 */
function stripProvider(existing: CodexConfig): CodexConfig | null {
  const next: CodexConfig = { ...existing };
  if (next.model_provider === PROVIDER_NAME) {
    delete next.model_provider;
  }
  if (next.model_catalog_json === MODEL_CATALOG_PATH || next.model_catalog_json === getModelCatalogPath()) {
    delete next.model_catalog_json;
  }
  if (next.model_providers && PROVIDER_NAME in next.model_providers) {
    const { [PROVIDER_NAME]: _ours, ...rest } = next.model_providers;
    if (Object.keys(rest).length === 0) {
      delete next.model_providers;
    } else {
      next.model_providers = rest;
    }
  }
  return Object.keys(next).length === 0 ? null : next;
}

/**
 * Write the merged config. `applyCodexConfig` preserves any `model` the
 * user (or a previous `writeModel` call) had set — we don't blow it away
 * just because the port changed.
 */
export async function applyCodexConfig(
  port: number,
  options?: CodexProviderOptions & { configPath?: string },
): Promise<void> {
  const configPath = options?.configPath ?? getConfigPath();
  const raw = await readFileOrEmpty(configPath);
  const existing = parseExisting(raw);
  const merged = mergeProvider(existing, port, null, undefined, {
    requiresOpenaiAuth: options?.requiresOpenaiAuth,
  });
  await writeFileAtomic(configPath, stringifyCodexConfig(merged));
  console.log(
    `[CodexConfig] Applied — base_url=http://127.0.0.1:${port}/codex/v1` +
      (options?.requiresOpenaiAuth ? ", requires_openai_auth=true" : ""),
  );
}

/**
 * Strip our provider keys; preserve everything else the user had.
 */
export async function removeCodexConfig(_port: number): Promise<void> {
  const configPath = getConfigPath();
  const raw = await readFileOrEmpty(configPath);
  if (!raw) return;
  const existing = parseExisting(raw);
  const next = stripProvider(existing);
  if (next === null) {
    await writeFileAtomic(configPath, "");
  } else {
    await writeFileAtomic(configPath, stringifyCodexConfig(next));
  }
  console.log("[CodexConfig] Removed agent-maestro provider entries");
}

/**
 * Set the `model` field. Keeps the provider config in place (re-derives
 * the port from the existing provider entry if present). If no provider
 * exists yet, we still write the model — the next `applyCodexConfig`
 * call will fill in the provider.
 *
 * When `options.contextWindow` is provided, also writes
 * `model_context_window = <N>` so Codex auto-compacts before bodies hit
 * Copilot's 413 ceiling. The field is left untouched (not deleted) when
 * the option is omitted — that way switching to a model whose context
 * window hasn't been fetched yet won't clobber a previously-correct value.
 */
export async function writeModelToCodexConfig(
  modelId: string,
  options?: AgentWriteModelOptions,
): Promise<void> {
  const configPath = getConfigPath();
  const raw = await readFileOrEmpty(configPath);
  const existing = parseExisting(raw);
  existing.model = modelId;
  const ctx = options?.contextWindow;
  if (typeof ctx === "number" && Number.isFinite(ctx) && ctx > 0) {
    existing.model_context_window = ctx;
  }
  await writeFileAtomic(configPath, stringifyCodexConfig(existing));
  console.log(
    `[CodexConfig] Model set to: ${modelId}${
      typeof ctx === "number" ? `, model_context_window=${ctx}` : ""
    }`,
  );
}

const DEFAULT_REASONING_DESCRIPTIONS: Record<string, string> = {
  low: "Fast responses with lighter reasoning",
  medium: "Balances speed and reasoning depth for everyday tasks",
  high: "Maximizes reasoning depth for complex problems",
  xhigh: "Extra high reasoning effort for complex problems",
  max: "Maximum reasoning depth for the hardest problems",
};

interface CodexCatalogModelEntry {
  slug: string;
  display_name: string;
  description?: string;
  visibility: string;
  supported_in_api: boolean;
  priority: number;
  shell_type: string;
  base_instructions: string;
  supports_reasoning_summaries: boolean;
  support_verbosity: boolean;
  truncation_policy: { mode: "bytes" | "tokens"; limit: number };
  supports_parallel_tool_calls: boolean;
  experimental_supported_tools: string[];
  supports_search_tool?: boolean;
  context_window?: number;
  max_context_window?: number;
  default_reasoning_level?: string;
  supported_reasoning_levels: Array<{ effort: string; description: string }>;
  [key: string]: unknown;
}

// Custom catalogs and files written by older Agent Maestro versions may be
// incomplete. Only the generated output must satisfy the full Codex contract.
type CodexCatalogSeedEntry = Pick<CodexCatalogModelEntry, "slug"> & Partial<CodexCatalogModelEntry>;

async function readCatalogSeed(filePath: string): Promise<Map<string, CodexCatalogSeedEntry>> {
  const seed = new Map<string, CodexCatalogSeedEntry>();
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw) as { models?: unknown };
    if (Array.isArray(parsed.models)) {
      for (const entry of parsed.models) {
        if (entry && typeof entry === "object" && typeof (entry as { slug?: unknown }).slug === "string") {
          const typed = entry as CodexCatalogSeedEntry;
          seed.set(typed.slug.toLowerCase(), typed);
        }
      }
    }
  } catch {
    // Missing or unreadable seed file is fine
  }
  return seed;
}

function buildCodexCatalogEntry(
  model: AgentModelInfo,
  priority: number,
  seed: CodexCatalogSeedEntry | undefined,
  fallbackTemplate: CodexCatalogSeedEntry | undefined,
): CodexCatalogModelEntry {
  const contextWindow = model.contextWindow ?? seed?.context_window ?? 128000;
  const reasoningEfforts = model.reasoningEfforts?.filter(
    (e) =>
      e === "low" ||
      e === "medium" ||
      e === "high" ||
      e === "xhigh" ||
      e === "max",
  );
  const supportedReasoningLevels =
    reasoningEfforts && reasoningEfforts.length > 0
      ? reasoningEfforts.map((effort) => ({
          effort,
          description: DEFAULT_REASONING_DESCRIPTIONS[effort] ?? `${effort} reasoning effort`,
        }))
      : seed?.supported_reasoning_levels ??
        fallbackTemplate?.supported_reasoning_levels ?? [
          { effort: "low", description: DEFAULT_REASONING_DESCRIPTIONS.low },
          { effort: "medium", description: DEFAULT_REASONING_DESCRIPTIONS.medium },
          { effort: "high", description: DEFAULT_REASONING_DESCRIPTIONS.high },
        ];

  const defaultReasoning =
    seed?.default_reasoning_level ??
    (supportedReasoningLevels.some((r) => r.effort === "high")
      ? "high"
      : supportedReasoningLevels[0]?.effort ?? "medium");

  // Apply defaults even when a seed exists: v1.4.0 catalogs omitted required
  // ModelInfo fields, so copying them as-is keeps Codex from loading config.
  const base: Record<string, unknown> = {
    prefer_websockets: false,
    support_verbosity: true,
    default_verbosity: "low",
    input_modalities: ["text", "image"],
    supports_parallel_tool_calls: true,
    shell_type: "shell_command",
    minimal_client_version: "0.124.0",
    base_instructions: "You are a coding assistant. Help the user with software development tasks.",
    supports_reasoning_summaries: true,
    truncation_policy: { mode: "tokens" as const, limit: 10000 },
    experimental_supported_tools: [],
    ...(seed ?? fallbackTemplate),
  };
  // Omit `comp_hash` on synthetic Copilot entries so stale hashes inherited from
  // old seeds never spuriously trigger `CompHashChanged` auto-compaction when
  // switching between Copilot models or between Copilot and OpenAI models
  // (Codex skips `CompHashChanged` whenever either side has `comp_hash: None`).
  delete base.comp_hash;
  // Copilot routes go through Agent Maestro`s HTTP SSE proxy (no WebSockets)
  // and do not support ChatGPT`s internal Responses-Lite protocol (`additional_tools`
  // + `x-openai-internal-codex-responses-lite`). Never inherit either flag from
  // older ChatGPT/Codex seed entries.
  base.prefer_websockets = false;
  base.use_responses_lite = false;

  const isOpenAINative =
    model.id.toLowerCase().startsWith("gpt-") ||
    model.id.toLowerCase().startsWith("openai/") ||
    model.id.toLowerCase().startsWith("o1") ||
    model.id.toLowerCase().startsWith("o3") ||
    model.id.toLowerCase().startsWith("o4") ||
    model.id.toLowerCase().startsWith("o5") ||
    model.id.toLowerCase().includes("codex");

  return {
    ...(base as CodexCatalogModelEntry),
    slug: model.id,
    display_name: model.name || seed?.display_name || model.id,
    description: seed?.description || `${model.name || model.id} via GitHub Copilot`,
    visibility: "list",
    supported_in_api: true,
    priority,
    context_window: contextWindow,
    max_context_window: contextWindow,
    default_reasoning_level: defaultReasoning,
    supported_reasoning_levels: supportedReasoningLevels,
    supports_search_tool: isOpenAINative ? ((base.supports_search_tool as boolean | undefined) ?? true) : false,
  };
}

function buildOpenAIPassthroughCatalogEntry(
  entry: OpenAICatalogRawEntry,
  priority: number,
  fallbackTemplate: CodexCatalogSeedEntry | undefined,
): CodexCatalogModelEntry {
  const slug = toOpenAIPassthroughSlug(entry.slug);
  const displayName = formatOpenAIDisplayName(entry.display_name, entry.slug);
  const supportedReasoningLevels =
    Array.isArray(entry.supported_reasoning_levels) &&
    entry.supported_reasoning_levels.length > 0
      ? entry.supported_reasoning_levels
      : fallbackTemplate?.supported_reasoning_levels ?? [
          { effort: "low", description: DEFAULT_REASONING_DESCRIPTIONS.low },
          { effort: "medium", description: DEFAULT_REASONING_DESCRIPTIONS.medium },
          { effort: "high", description: DEFAULT_REASONING_DESCRIPTIONS.high },
        ];
  const defaultReasoning =
    typeof entry.default_reasoning_level === "string" &&
    entry.default_reasoning_level.length > 0
      ? entry.default_reasoning_level
      : supportedReasoningLevels[0]?.effort ?? "medium";
  const contextWindow =
    typeof entry.context_window === "number" && entry.context_window > 0
      ? entry.context_window
      : 272000;
  const maxContextWindow =
    typeof entry.max_context_window === "number" && entry.max_context_window > 0
      ? entry.max_context_window
      : contextWindow;

  // Never inherit a stale `comp_hash` from `fallbackTemplate` — keep each
  // official OpenAI model's own authentic `comp_hash` (or omit if absent).
  const safeFallback: Record<string, unknown> = fallbackTemplate
    ? { ...fallbackTemplate }
    : {};
  delete safeFallback.comp_hash;
  const base: Record<string, unknown> = {
    support_verbosity: true,
    default_verbosity: "low",
    input_modalities: ["text", "image"],
    supports_parallel_tool_calls: true,
    shell_type: "shell_command",
    minimal_client_version: "0.124.0",
    base_instructions:
      "You are a coding assistant. Help the user with software development tasks.",
    supports_reasoning_summaries: true,
    truncation_policy: { mode: "tokens" as const, limit: 10000 },
    experimental_supported_tools: [],
    ...safeFallback,
    ...entry,
  };
  if (typeof entry.comp_hash === "string" && entry.comp_hash.trim().length > 0) {
    base.comp_hash = entry.comp_hash.trim();
  } else {
    delete base.comp_hash;
  }

  const baseDescription =
    typeof entry.description === "string" && entry.description.trim().length > 0
      ? entry.description.trim()
      : `${displayName} via OpenAI / ChatGPT`;

  return {
    ...(base as CodexCatalogModelEntry),
    slug,
    display_name: displayName,
    description: baseDescription,
    visibility: "list",
    supported_in_api: entry.supported_in_api !== false,
    priority,
    // Force HTTP SSE through Agent Maestro's Hono proxy instead of WebSockets.
    prefer_websockets: false,
    context_window: contextWindow,
    max_context_window: maxContextWindow,
    default_reasoning_level: defaultReasoning,
    supported_reasoning_levels: supportedReasoningLevels,
    supports_search_tool: (base.supports_search_tool as boolean | undefined) ?? true,
  };
}

/**
 * Sync the discovered Copilot models (and optional OpenAI official models for
 * `openai/*` passthrough) into a Codex `model_catalog_json` file
 * (`~/.codex/agent-maestro-models.json`) and point `model_catalog_json` in
 * `~/.codex/config.toml` to it.
 *
 * Codex App reads its model picker list from `model_catalog_json` when
 * configured rather than polling `/codex/v1/models`, so keeping this file
 * synchronized ensures newly discovered models (Gemini, Grok, MAI-Code, and
 * OpenAI passthrough models) appear in Codex App automatically.
 */
export async function syncCodexModelCatalog(
  models: AgentModelInfo[],
  options?: {
    configPath?: string;
    catalogPath?: string;
    openaiCatalogEntries?: OpenAICatalogRawEntry[];
  },
): Promise<void> {
  const openaiEntries = options?.openaiCatalogEntries ?? [];
  if (models.length === 0 && openaiEntries.length === 0) return;

  const configPath = options?.configPath ?? getConfigPath();
  const catalogPath = options?.catalogPath ?? getModelCatalogPath();

  const rawConfig = await readFileOrEmpty(configPath);
  const existingConfig = parseExisting(rawConfig);

  // Seed from any existing catalog (user's custom-models.json or our previous
  // catalog) so we preserve rich Codex metadata like base_instructions.
  const seed = new Map<string, CodexCatalogSeedEntry>();
  if (
    typeof existingConfig.model_catalog_json === "string" &&
    existingConfig.model_catalog_json !== catalogPath
  ) {
    for (const [k, v] of await readCatalogSeed(existingConfig.model_catalog_json)) {
      seed.set(k, v);
    }
  }
  for (const [k, v] of await readCatalogSeed(catalogPath)) {
    if (!seed.has(k)) {
      // Older Agent Maestro builds wrote supports_reasoning_summaries: false
      // into our own managed catalog by default. Drop that stale managed flag
      // so upgrading users pick up the new default, while still honoring any
      // explicit setting from an external custom model_catalog_json above.
      const { supports_reasoning_summaries: _staleManagedSummary, ...rest } = v;
      seed.set(k, rest);
    }
  }

  const fallbackTemplate = Array.from(seed.values()).find((m) => m.visibility === "list") ??
    Array.from(seed.values())[0];

  const catalogModels: CodexCatalogModelEntry[] = [];
  const seenSlugs = new Set<string>();

  for (const model of models) {
    const key = model.id.toLowerCase();
    if (seenSlugs.has(key)) continue;
    seenSlugs.add(key);
    catalogModels.push(
      buildCodexCatalogEntry(
        model,
        catalogModels.length,
        seed.get(key),
        fallbackTemplate,
      ),
    );
  }

  for (const entry of openaiEntries) {
    const prefixedSlug = toOpenAIPassthroughSlug(entry.slug);
    const key = prefixedSlug.toLowerCase();
    if (seenSlugs.has(key)) continue;
    seenSlugs.add(key);
    catalogModels.push(
      buildOpenAIPassthroughCatalogEntry(
        entry,
        catalogModels.length,
        fallbackTemplate,
      ),
    );
  }

  await writeFileAtomic(catalogPath, JSON.stringify({ models: catalogModels }, null, 2));

  if (existingConfig.model_catalog_json !== catalogPath) {
    existingConfig.model_catalog_json = catalogPath;
    await writeFileAtomic(configPath, stringifyCodexConfig(existingConfig));
  }

  console.log(
    `[CodexConfig] Synced ${catalogModels.length} model(s) to ${catalogPath}` +
      (openaiEntries.length > 0 ? ` (including ${openaiEntries.length} OpenAI passthrough)` : ""),
  );
}

/**
 * Snippet shown in the renderer's AgentConfigPanel for Codex. We emit a
 * minimal valid TOML that contains only the keys we manage, so users
 * curious about what we're injecting can see the exact shape and copy
 * it into another machine if they want.
 */
export function getCodexConfigSnippet(
  port: number,
  modelId: string | null,
  options?: AgentWriteModelOptions & CodexProviderOptions,
): AgentLocalConfigSnippet {
  const snippet = mergeProvider({}, port, modelId, options?.contextWindow, {
    requiresOpenaiAuth: options?.requiresOpenaiAuth,
  });
  return {
    envVars: {},
    file: {
      path: "~/.codex/config.toml",
      content: stringifyCodexConfig(snippet),
      language: "toml",
    },
  };
}

/**
 * Serialized catalog sync queue with generation tracking so rapid toggles of
 * `codexOpenaiPassthrough` can never allow an older, slower async fetch to
 * overwrite `~/.codex/agent-maestro-models.json` with stale `openai/*` entries.
 */
export function createCatalogSyncCoordinator(deps: {
  isPassthroughEnabled: () => boolean;
  loadOpenAIEntries: () => Promise<OpenAICatalogRawEntry[]>;
  syncCatalog: typeof syncCodexModelCatalog;
}) {
  let latestGeneration = 0;
  let queue: Promise<void> = Promise.resolve();
  let lastCommittedOpenAIEntries: OpenAICatalogRawEntry[] = [];

  return async function syncWithGuard(
    copilotModels: AgentModelInfo[],
  ): Promise<AgentModelInfo[]> {
    const generation = ++latestGeneration;
    let openaiEntries: OpenAICatalogRawEntry[] = [];

    if (deps.isPassthroughEnabled()) {
      try {
        openaiEntries = await deps.loadOpenAIEntries();
      } catch (error) {
        console.warn(
          "[CodexPlugin] Failed to load OpenAI catalog entries:",
          error instanceof Error ? error.message : String(error),
        );
        openaiEntries = [];
      }
    }

    const effectiveEntries =
      generation === latestGeneration && deps.isPassthroughEnabled()
        ? openaiEntries
        : [];

    const writeTask = queue.then(async () => {
      if (generation !== latestGeneration) return;
      const entriesAtWrite = deps.isPassthroughEnabled() ? effectiveEntries : [];
      lastCommittedOpenAIEntries = entriesAtWrite;
      try {
        await deps.syncCatalog(copilotModels, {
          openaiCatalogEntries: entriesAtWrite,
        });
      } catch (error) {
        console.warn(
          "[CodexPlugin] Failed to sync Codex model_catalog_json:",
          error instanceof Error ? error.message : String(error),
        );
      }
    });
    queue = writeTask.catch(() => {});
    await writeTask;

    const returnedOpenAIEntries = deps.isPassthroughEnabled()
      ? generation === latestGeneration
        ? effectiveEntries
        : lastCommittedOpenAIEntries
      : [];

    return mergeCodexAndOpenAIModels(copilotModels, returnedOpenAIEntries);
  };
}

/** Test-only helpers. Not part of the AgentPlugin contract. */
export const __testing = {
  parseExisting,
  mergeProvider,
  stripProvider,
  stringifyCodexConfig,
  PROVIDER_NAME,
  CONFIG_PATH,
};
