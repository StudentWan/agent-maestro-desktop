/**
 * Per-agent plugin contract.
 *
 * Everything that is *specific to one coding-agent CLI* (Claude Code,
 * Codex, ...) lives behind one of these objects. Shared infrastructure
 * (the proxy server, the codespace SSH manager, the IPC layer, the
 * renderer) only consumes plugins through this interface — it never
 * imports agent modules by name. That way the boundary between Claude
 * code and Codex code is mechanically enforced: anywhere you'd want to
 * write `if (agent === "claude")`, you instead extend the plugin
 * contract.
 *
 * The plugin id is the single source of truth used in:
 *   - HTTP route prefixes (claude → "/", codex → "/codex")
 *   - IPC channel payloads (`{ agentId, modelId }`)
 *   - electron-store keys (`selectedModels[id]`)
 *   - renderer panel registry
 */
import type { Hono } from "hono";
import type { CopilotClient } from "../copilot/client";
import type { TokenManager } from "../copilot/token-manager";

export type AgentId = "claude" | "codex";

/**
 * Minimal HTTP-routing plugin contract consumed by `ProxyServer`.
 *
 * Full coding-agent plugins (`AgentPlugin`, e.g. Claude Code and Codex CLI)
 * also own local config files, UI model pickers, and Codespace remote scripts.
 * Gateway-only integrations (such as DeepSeek Harness at `/dsh/v1/*`, where
 * the client manages its own multi-model catalog and selection) only need to
 * implement this routing slice, keeping `ProxyServer` completely decoupled
 * from concrete agent implementations while leaving `AgentId` / Codespace
 * untouched.
 */
export interface ProxyRoutePlugin {
  /** Stable identifier for logging and diagnostics. */
  readonly id: string;
  /** URL prefix for this plugin's routes (e.g. "", "/codex", "/dsh"). */
  readonly routePrefix: string;
  /** Register HTTP routes on the shared Hono app. */
  registerRoutes(app: Hono, getClient: () => CopilotClient | null): void;
}

export interface AgentModelInfo {
  id: string;
  name: string;
  /**
   * Max prompt tokens reported by the upstream Copilot `/models`
   * capabilities (`capabilities.limits.max_prompt_tokens`). Used by Codex
   * to populate `model_context_window` in `~/.codex/config.toml` so the
   * CLI auto-compacts at the right threshold; without this Codex falls
   * back to a conservative default and ships oversized bodies that
   * upstream rejects with 413. Optional — older Copilot model entries
   * may not carry it.
   */
  contextWindow?: number;
  /**
   * Max output tokens reported by Copilot `/models` capabilities
   * (`capabilities.limits.max_output_tokens`), if any.
   */
  maxOutputTokens?: number;
  /**
   * Supported reasoning effort levels reported by Copilot `/models`
   * (`capabilities.supports.reasoning_effort`), if any.
   */
  reasoningEfforts?: string[];
}

/**
 * What the renderer needs to know up-front about an agent in order to
 * render the right panel without having to hit IPC for every detail.
 * Keep small — heavyweight info (models list, selected model, env vars)
 * is fetched separately so the panel can re-render reactively.
 */
export interface AgentDescriptor {
  id: AgentId;
  displayName: string;
  /**
   * "Claude Code" → "claude", "Codex CLI" → "codex". Lowercase, used in
   * URLs and store keys.
   */
  slug: string;
  /** True if this agent has a config file to display (e.g. Codex TOML). */
  hasFileSnippet: boolean;
  /** Short copy shown under the model selector. */
  modelHint: string;
}

/**
 * One agent's local-machine config snippet for the AgentConfigPanel UI.
 * Either env vars (Claude) or a config file (Codex), or both.
 */
export interface AgentLocalConfigSnippet {
  /** Display label for the env block (omitted if empty). */
  envLabel?: string;
  envVars: Record<string, string>;
  /** Optional file snippet (Codex's `~/.codex/config.toml`). */
  file?: {
    path: string;
    content: string;
    language: "json" | "toml";
  };
}

/**
 * The "what gets shown in the AgentConfigPanel" payload — built per-agent
 * by the plugin's localConfig.getSnippet(port, modelId).
 */
export interface AgentAppConfig {
  agentId: AgentId;
  proxyPort: number;
  /** "http://127.0.0.1:23337" or "http://127.0.0.1:23337/codex/v1". */
  baseUrl: string;
  snippet: AgentLocalConfigSnippet;
}

/**
 * Per-agent options passed to the local/remote config writers when the
 * selected model changes. Currently optional — only Codex reads
 * `contextWindow` (to set `model_context_window` in `~/.codex/config.toml`);
 * Claude's implementations ignore the bag.
 */
export interface AgentWriteModelOptions {
  /**
   * Max prompt tokens for the selected model, from Copilot's `/models`
   * capabilities. Codex writes this to `model_context_window` so the CLI
   * auto-compacts before bodies exceed upstream's 413 limit.
   */
  contextWindow?: number;
}

export interface AgentLocalConfig {
  /** Write our managed values to the local config (env file or TOML). */
  apply(port: number): Promise<void>;
  /** Strip ONLY the values we wrote — never touch user-authored content. */
  remove(port: number): Promise<void>;
  /** Update the selected model in the local config. */
  writeModel(modelId: string, options?: AgentWriteModelOptions): Promise<void>;
  /** Build the snippet shown in the renderer's AgentConfigPanel. */
  getSnippet(
    port: number,
    modelId: string | null,
    options?: AgentWriteModelOptions,
  ): AgentLocalConfigSnippet;
}

/**
 * Codespace remote-config script generators.
 *
 * Each plugin provides Python3 / shell scripts that the codespace manager
 * runs over SSH on the remote codespace. Scripts are agent-specific:
 *   - Claude writes ~/.claude/settings.json and ~/.claude.json
 *   - Codex writes ~/.codex/config.toml
 *
 * Atomicity (tmp-file + os.replace) is the responsibility of each plugin's
 * scripts — the shared `_atomic_dump` Python helper lives at
 * `src/codespace/atomic-dump.ts`.
 *
 * `criticalForTunnel` controls failure semantics in
 * CodespaceManager.writeRemoteConfigWithRetry:
 *   - true  → if THIS plugin's write fails, the tunnel is torn down with
 *             a "remote-config-failed" error (today's Claude behaviour).
 *   - false → failure is logged but the tunnel stays up (Codex is
 *             additive; a TOML-write hiccup must not regress Claude UX).
 */
export interface AgentRemoteConfig {
  /** Whether a write failure should tear down the tunnel. */
  criticalForTunnel: boolean;
  /** Build a Python3 -c script that atomically writes the agent's config. */
  buildWriteScript(
    port: number,
    modelId: string,
    options?: AgentWriteModelOptions,
  ): string;
  /**
   * Build a Python3 -c script that re-runs the "post-write checklist"
   * (e.g. Claude's ~/.claude.json onboarding marker). Optional — return
   * null if there's nothing extra to do. Runs after buildWriteScript and
   * BEFORE buildVerifyMarkerCommand.
   */
  buildPostWriteScript?(): string | null;
  /**
   * Shell command that prints a positive integer to stdout when the
   * managed marker is present in the remote config. The manager grep-style
   * verifies this after every write attempt.
   */
  buildVerifyMarkerCommand(): string;
  /** Update only the model field, preserving everything else. */
  buildUpdateModelScript(
    modelId: string,
    options?: AgentWriteModelOptions,
  ): string;
  /** Strip our managed block; preserve user-authored content. */
  buildRemoveScript(): string;
}

export interface AgentPlugin extends ProxyRoutePlugin {
  /** Stable identifier — used in URLs, store, IPC, renderer. */
  readonly id: AgentId;
  /** Human-readable name shown in the UI ("Claude Code", "Codex CLI"). */
  readonly displayName: string;
  /** URL prefix for this agent's routes. "" for Claude, "/codex" for Codex. */
  readonly routePrefix: string;
  /** Short hint shown under the model picker in the renderer. */
  readonly modelHint: string;

  /**
   * Register this agent's HTTP routes on the shared Hono app. Called once
   * at proxy boot. The closure passed in resolves the current
   * CopilotClient (may be null until the user logs in — handlers should
   * 401 in that case).
   */
  registerRoutes(app: Hono, getClient: () => CopilotClient | null): void;

  /** Fetch the model list this agent supports (filtered Copilot models). */
  fetchModels(tokenManager: TokenManager): Promise<AgentModelInfo[]>;

  /** Local config writer (env vars or config file). */
  readonly localConfig: AgentLocalConfig;

  /** Codespace remote config scripts. */
  readonly remoteConfig: AgentRemoteConfig;
}

/** Build a renderer-facing descriptor from a plugin. */
export function describeAgent(plugin: AgentPlugin): AgentDescriptor {
  return {
    id: plugin.id,
    displayName: plugin.displayName,
    slug: plugin.id,
    hasFileSnippet:
      plugin.localConfig.getSnippet(0, null).file !== undefined,
    modelHint: plugin.modelHint,
  };
}
