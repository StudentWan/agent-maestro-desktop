import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import {
  __testing,
  applyCodexConfig,
  getCodexConfigSnippet,
  syncCodexModelCatalog,
} from "../local-config";

const { parseExisting, mergeProvider, stripProvider, PROVIDER_NAME } =
  __testing;

// Required ModelInfo fields in Codex 0.124.0. JSON.parse alone does not
// validate the catalog contract enforced by Codex's Rust deserializer.
function expectValidCatalogEntry(entry: Record<string, unknown>): void {
  expect(entry).toMatchObject({
    slug: expect.any(String),
    display_name: expect.any(String),
    supported_reasoning_levels: expect.any(Array),
    shell_type: expect.any(String),
    visibility: "list",
    supported_in_api: true,
    priority: expect.any(Number),
    base_instructions: expect.stringMatching(/\S/),
    supports_reasoning_summaries: expect.any(Boolean),
    support_verbosity: expect.any(Boolean),
    truncation_policy: {
      mode: expect.stringMatching(/^(bytes|tokens)$/),
      limit: expect.any(Number),
    },
    supports_parallel_tool_calls: expect.any(Boolean),
    experimental_supported_tools: expect.any(Array),
  });
}

describe("Codex local-config (parse → merge → stringify)", () => {
  it("merges our provider into a fresh config", () => {
    const merged = mergeProvider({}, 23337, "gpt-5");
    expect(merged.model).toBe("gpt-5");
    expect(merged.model_provider).toBe(PROVIDER_NAME);
    expect(merged.model_providers?.[PROVIDER_NAME]).toEqual({
      name: "Agent Maestro Desktop",
      base_url: "http://127.0.0.1:23337/codex/v1",
      wire_api: "responses",
      stream_idle_timeout_ms: 600000,
    });
  });

  it("preserves user-authored [mcp_servers.*] and other providers", () => {
    const userToml = `
model = "gpt-4o"

[mcp_servers.local]
command = "node"
args = ["server.js"]

[model_providers.openai]
name = "OpenAI"
base_url = "https://api.openai.com/v1"
wire_api = "chat"
`;
    const existing = parseExisting(userToml);
    const merged = mergeProvider(existing, 23337, "gpt-5");

    // Our keys are present.
    expect(merged.model_provider).toBe(PROVIDER_NAME);
    expect(merged.model_providers?.[PROVIDER_NAME]).toBeDefined();
    // Our model overrides the user's model.
    expect(merged.model).toBe("gpt-5");
    // User content preserved verbatim.
    expect(merged.mcp_servers).toEqual({
      local: { command: "node", args: ["server.js"] },
    });
    expect(merged.model_providers?.openai).toEqual({
      name: "OpenAI",
      base_url: "https://api.openai.com/v1",
      wire_api: "chat",
    });
  });

  it("does not overwrite an existing model when no modelId is supplied", () => {
    const existing = parseExisting(`model = "gpt-4o"\n`);
    const merged = mergeProvider(existing, 23337, null);
    expect(merged.model).toBe("gpt-4o");
    expect(merged.model_provider).toBe(PROVIDER_NAME);
  });

  it("stripProvider drops only our keys, leaves user content untouched", () => {
    const merged = mergeProvider(
      parseExisting(
        `[mcp_servers.local]\ncommand = "node"\n\n[model_providers.openai]\nname = "OpenAI"\n`,
      ),
      23337,
      "gpt-5",
    );
    const stripped = stripProvider(merged);
    expect(stripped).not.toBeNull();
    expect(stripped!.model_provider).toBeUndefined();
    expect(stripped!.model_providers?.[PROVIDER_NAME]).toBeUndefined();
    expect(stripped!.model_providers?.openai).toBeDefined();
    expect(stripped!.mcp_servers).toEqual({
      local: { command: "node" },
    });
    // `model` is intentionally not removed — we can't tell whether the user
    // set it or we did. Upstream Joouis/agent-maestro behaves the same way.
    expect(stripped!.model).toBe("gpt-5");
  });

  it("stripProvider returns null when removing leaves nothing behind", () => {
    const merged = mergeProvider({}, 23337, null);
    const stripped = stripProvider(merged);
    // Only our keys → null so the caller can truncate the file.
    expect(stripped).toBeNull();
  });

  it("stripProvider preserves `model_providers` when other providers remain", () => {
    const merged = mergeProvider(
      parseExisting(
        `[model_providers.openai]\nname = "OpenAI"\nbase_url = "https://api.openai.com/v1"\n`,
      ),
      23337,
      null,
    );
    const stripped = stripProvider(merged);
    expect(stripped!.model_providers).toEqual({
      openai: {
        name: "OpenAI",
        base_url: "https://api.openai.com/v1",
      },
    });
  });

  it("does not crash on an unparseable existing file (starts fresh)", () => {
    // Unclosed quote — smol-toml will throw.
    const broken = `model = "unclosed\n[broken section\n`;
    const parsed = parseExisting(broken);
    expect(parsed).toEqual({});
  });

  it("re-parsing our stringified output preserves all keys (roundtrip)", () => {
    const userToml = `
[mcp_servers.local]
command = "node"
args = ["server.js"]
env = { NODE_ENV = "dev" }
`;
    const merged = mergeProvider(parseExisting(userToml), 23337, "gpt-5");
    const reparsed = parse(__testing.stringifyCodexConfig(merged));
    // Roundtrip preserves both our keys and the user's nested env table.
    expect(reparsed.model_provider).toBe(PROVIDER_NAME);
    expect(
      (reparsed.mcp_servers as Record<string, Record<string, unknown>>).local
        .command,
    ).toBe("node");
    expect(
      (reparsed.mcp_servers as Record<string, Record<string, unknown>>).local
        .env,
    ).toEqual({ NODE_ENV: "dev" });
  });

  it("emits the managed provider block before other user tables", () => {
    const userToml = `
windows_wsl_setup_acknowledged = true
model = "gpt-5.5"
model_provider = "agent-maestro"
model_context_window = 271790

[features]
experimental_windows_sandbox = true
multi_agent = true

[model_providers.aoai-1]
base_url = "https://example.openai.azure.com/openai"
env_key = "AZURE_OPENAI_API_KEY"
name = "AzureOpenAI"
wire_api = "responses"

[model_providers.aoai-1.query_params]
api-version = "2025-04-01-preview"

[profiles.gpt5-5]
model = "gpt-5.5"
model_provider = "aoai-1"
`;
    const merged = mergeProvider(parseExisting(userToml), 23337, "gpt-5.5");
    const output = __testing.stringifyCodexConfig(merged);
    const reparsed = parse(output) as {
      model_provider?: string;
      model_providers?: Record<string, unknown>;
    };

    expect(reparsed.model_provider).toBe(PROVIDER_NAME);
    expect(reparsed.model_providers?.[PROVIDER_NAME]).toBeDefined();
    expect(output.indexOf("[model_providers.agent-maestro]")).toBeGreaterThan(
      output.indexOf("model_context_window"),
    );
    expect(output.indexOf("[model_providers.agent-maestro]")).toBeLessThan(
      output.indexOf("[features]"),
    );
    expect(output.indexOf("[model_providers.agent-maestro]")).toBeLessThan(
      output.indexOf("[model_providers.aoai-1]"),
    );
  });

  it("writes model_context_window when a positive contextWindow is supplied", () => {
    const merged = mergeProvider({}, 23337, "gpt-5.5", 922000);
    expect(merged.model_context_window).toBe(922000);

    // Re-running with a smaller value updates the field in place.
    const reMerged = mergeProvider(merged, 23337, "gpt-4o", 64000);
    expect(reMerged.model_context_window).toBe(64000);
  });

  it("leaves model_context_window untouched when contextWindow is omitted", () => {
    // A user (or a previous selection) had this value; switching to a
    // model whose window we don't yet know mustn't clobber it.
    const existing = mergeProvider({}, 23337, "gpt-5.5", 922000);
    const merged = mergeProvider(existing, 23337, "gpt-4o");
    expect(merged.model_context_window).toBe(922000);
    expect(merged.model).toBe("gpt-4o");
  });

  it("ignores non-positive or non-finite contextWindow values", () => {
    expect(mergeProvider({}, 23337, "gpt-5.5", 0).model_context_window).toBeUndefined();
    expect(
      mergeProvider({}, 23337, "gpt-5.5", -1).model_context_window,
    ).toBeUndefined();
    expect(
      mergeProvider({}, 23337, "gpt-5.5", Number.NaN).model_context_window,
    ).toBeUndefined();
  });

  it("writes requires_openai_auth = true when enabled and omits it when disabled", () => {
    const enabled = mergeProvider({}, 23337, "gpt-5.5", undefined, {
      requiresOpenaiAuth: true,
    });
    expect(enabled.model_providers?.[PROVIDER_NAME]).toEqual({
      name: "Agent Maestro Desktop",
      base_url: "http://127.0.0.1:23337/codex/v1",
      wire_api: "responses",
      stream_idle_timeout_ms: 600000,
      requires_openai_auth: true,
    });

    const disabled = mergeProvider(enabled, 23337, "gpt-5.5", undefined, {
      requiresOpenaiAuth: false,
    });
    expect(disabled.model_providers?.[PROVIDER_NAME]).toEqual({
      name: "Agent Maestro Desktop",
      base_url: "http://127.0.0.1:23337/codex/v1",
      wire_api: "responses",
      stream_idle_timeout_ms: 600000,
    });
    expect(
      disabled.model_providers?.[PROVIDER_NAME]?.requires_openai_auth,
    ).toBeUndefined();
  });

  it("applies and toggles requires_openai_auth on disk while preserving user config", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-auth-opt-test-"));
    try {
      const configPath = path.join(tmpDir, "config.toml");
      writeFileSync(
        configPath,
        `model = "gemini-4-neon"\n\n[mcp_servers.workiq]\ncommand = "npx"\n`,
      );

      await applyCodexConfig(23337, { configPath, requiresOpenaiAuth: true });
      const enabledToml = parse(readFileSync(configPath, "utf-8")) as {
        model?: string;
        model_providers?: Record<string, Record<string, unknown>>;
        mcp_servers?: Record<string, Record<string, unknown>>;
      };
      expect(enabledToml.model).toBe("gemini-4-neon");
      expect(enabledToml.mcp_servers?.workiq).toEqual({ command: "npx" });
      expect(
        enabledToml.model_providers?.[PROVIDER_NAME]?.requires_openai_auth,
      ).toBe(true);

      await applyCodexConfig(23337, { configPath, requiresOpenaiAuth: false });
      const disabledToml = parse(readFileSync(configPath, "utf-8")) as {
        model?: string;
        model_providers?: Record<string, Record<string, unknown>>;
        mcp_servers?: Record<string, Record<string, unknown>>;
      };
      expect(disabledToml.model).toBe("gemini-4-neon");
      expect(disabledToml.mcp_servers?.workiq).toEqual({ command: "npx" });
      expect(
        disabledToml.model_providers?.[PROVIDER_NAME]?.requires_openai_auth,
      ).toBeUndefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reflects requires_openai_auth in the generated config snippet", () => {
    const enabledSnippet = getCodexConfigSnippet(23337, "gemini-4-neon", {
      requiresOpenaiAuth: true,
    });
    const enabledParsed = parse(enabledSnippet.file!.content) as {
      model_providers?: Record<string, Record<string, unknown>>;
    };
    expect(
      enabledParsed.model_providers?.[PROVIDER_NAME]?.requires_openai_auth,
    ).toBe(true);

    const disabledSnippet = getCodexConfigSnippet(23337, "gemini-4-neon", {
      requiresOpenaiAuth: false,
    });
    const disabledParsed = parse(disabledSnippet.file!.content) as {
      model_providers?: Record<string, Record<string, unknown>>;
    };
    expect(
      disabledParsed.model_providers?.[PROVIDER_NAME]?.requires_openai_auth,
    ).toBeUndefined();
  });

  it("writes complete model metadata when no catalog exists", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-catalog-test-"));
    try {
      const catalogPath = path.join(tmpDir, "agent-maestro-models.json");
      const configPath = path.join(tmpDir, "config.toml");
      await syncCodexModelCatalog(
        [
          { id: "gpt-5.3-codex", name: "GPT-5.3-Codex", contextWindow: 272000 },
          { id: "gemini-4-argon", name: "Gemini 4 Argon" },
        ],
        { configPath, catalogPath },
      );

      const catalog = JSON.parse(readFileSync(catalogPath, "utf-8"));
      expect(catalog.models).toHaveLength(2);
      for (const entry of catalog.models) {
        expectValidCatalogEntry(entry);
        expect(entry.truncation_policy).toEqual({ mode: "tokens", limit: 10000 });
        expect(entry.experimental_supported_tools).toEqual([]);
      }
      expect(parse(readFileSync(configPath, "utf-8")).model_catalog_json).toBe(catalogPath);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.each(["managed", "custom"])("repairs incomplete %s catalog seeds on every sync", async (source) => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-catalog-test-"));
    try {
      const catalogPath = path.join(tmpDir, "agent-maestro-models.json");
      const configPath = path.join(tmpDir, "config.toml");
      const seedPath = source === "managed" ? catalogPath : path.join(tmpDir, "custom-models.json");
      writeFileSync(seedPath, JSON.stringify({
        models: [{ slug: "gpt-5.3-codex", visibility: "list", seed_metadata: "KEEP_ME" }],
      }));
      writeFileSync(configPath, __testing.stringifyCodexConfig({ model_catalog_json: seedPath }));
      const models = [
        { id: "gpt-5.3-codex", name: "GPT-5.3-Codex" },
        { id: "grok-4.7", name: "Grok 4.7" },
      ];

      await syncCodexModelCatalog(models, { configPath, catalogPath });
      const catalog = JSON.parse(readFileSync(catalogPath, "utf-8"));
      expect(catalog.models).toHaveLength(2);
      // Check both the matching seed and the fallback used for a new model.
      for (const entry of catalog.models) {
        expectValidCatalogEntry(entry);
        expect(entry.seed_metadata).toBe("KEEP_ME");
      }

      await syncCodexModelCatalog(models, { configPath, catalogPath });
      expect(JSON.parse(readFileSync(catalogPath, "utf-8"))).toEqual(catalog);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("syncs discovered models into model_catalog_json while preserving seed metadata", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-catalog-test-"));
    try {
      const seedPath = path.join(tmpDir, "custom-models.json");
      const catalogPath = path.join(tmpDir, "agent-maestro-models.json");
      const configPath = path.join(tmpDir, "config.toml");

      writeFileSync(
        seedPath,
        JSON.stringify({
          models: [
            {
              slug: "gemini-4-argon",
              display_name: "Gemini 4 Argon",
              visibility: "list",
              base_instructions: "KEEP_ME",
              truncation_policy: { mode: "bytes", limit: 24576 },
              experimental_supported_tools: ["custom_tool"],
              supports_reasoning_summaries: false,
              support_verbosity: false,
              supports_parallel_tool_calls: false,
              shell_type: "default",
            },
          ],
        }),
      );
      writeFileSync(
        configPath,
        `model_provider = "agent-maestro"\nmodel_catalog_json = "${seedPath.replace(/\\/g, "\\\\")}"\n`,
      );

      await syncCodexModelCatalog(
        [
          { id: "gemini-4-argon", name: "Gemini 4 Argon", contextWindow: 982833 },
          { id: "grok-4.7", name: "Grok 4.7", contextWindow: 128000, reasoningEfforts: ["low", "high"] },
        ],
        { configPath, catalogPath },
      );

      const updatedToml = parse(readFileSync(configPath, "utf-8")) as {
        model_catalog_json?: string;
      };
      expect(updatedToml.model_catalog_json).toBe(catalogPath);

      const writtenCatalog = JSON.parse(readFileSync(catalogPath, "utf-8")) as {
        models: Array<{ slug: string; base_instructions?: string; context_window?: number; supported_reasoning_levels?: Array<{ effort: string }> }>;
      };
      expect(writtenCatalog.models.map((m) => m.slug)).toEqual([
        "gemini-4-argon",
        "grok-4.7",
      ]);
      expect(writtenCatalog.models[0].base_instructions).toBe("KEEP_ME");
      for (const entry of writtenCatalog.models) {
        expectValidCatalogEntry(entry);
        expect(entry).toMatchObject({
          base_instructions: "KEEP_ME",
          truncation_policy: { mode: "bytes", limit: 24576 },
          experimental_supported_tools: ["custom_tool"],
          supports_reasoning_summaries: false,
          support_verbosity: false,
          supports_parallel_tool_calls: false,
          shell_type: "default",
        });
      }
      expect(writtenCatalog.models[1].context_window).toBe(128000);
      expect(writtenCatalog.models[1].supported_reasoning_levels?.map((r) => r.effort)).toEqual([
        "low",
        "high",
      ]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("merges OpenAI passthrough catalog entries with openai/ prefix and prefer_websockets=false", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-openai-catalog-test-"));
    try {
      const catalogPath = path.join(tmpDir, "agent-maestro-models.json");
      const configPath = path.join(tmpDir, "config.toml");

      await syncCodexModelCatalog(
        [{ id: "gemini-4-neon", name: "Gemini 4 Neon", contextWindow: 982833 }],
        {
          configPath,
          catalogPath,
          openaiCatalogEntries: [
            {
              slug: "gpt-6.3-astra",
              display_name: "GPT-6.3-Astra",
              description: "Our most capable model.",
              visibility: "list",
              prefer_websockets: true,
              context_window: 272000,
              max_context_window: 872000,
              default_reasoning_level: "low",
              supported_reasoning_levels: [
                { effort: "low", description: "Low" },
                { effort: "max", description: "Max" },
              ],
            },
          ],
        },
      );

      const writtenCatalog = JSON.parse(readFileSync(catalogPath, "utf-8"));
      expect(writtenCatalog.models).toHaveLength(2);
      expect(writtenCatalog.models.map((m: { slug: string }) => m.slug)).toEqual([
        "gemini-4-neon",
        "openai/gpt-6.3-astra",
      ]);
      const openaiEntry = writtenCatalog.models[1];
      expectValidCatalogEntry(openaiEntry);
      expect(openaiEntry.display_name).toBe("GPT-6.3-Astra (OpenAI)");
      expect(openaiEntry.prefer_websockets).toBe(false);
      expect(openaiEntry.context_window).toBe(272000);
      expect(openaiEntry.max_context_window).toBe(872000);
      expect(openaiEntry.supported_reasoning_levels).toEqual([
        { effort: "low", description: "Low" },
        { effort: "max", description: "Max" },
      ]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("omits stale comp_hash on synthetic Copilot entries while preserving authentic comp_hash on OpenAI entries", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-comphash-test-"));
    try {
      const catalogPath = path.join(tmpDir, "agent-maestro-models.json");
      const configPath = path.join(tmpDir, "config.toml");

      writeFileSync(
        catalogPath,
        JSON.stringify({
          models: [
            { slug: "gemini-4-neon", visibility: "list", comp_hash: "2911" },
            { slug: "gpt-6.1-sol", visibility: "list", comp_hash: "3000" },
          ],
        }),
      );

      await syncCodexModelCatalog(
        [
          { id: "gemini-4-neon", name: "Gemini 4 Neon" },
          { id: "gpt-6.2-sol", name: "GPT-6.2-Sol" },
        ],
        {
          configPath,
          catalogPath,
          openaiCatalogEntries: [
            {
              slug: "gpt-6.3-astra",
              display_name: "GPT-6.3-Astra",
              visibility: "list",
              comp_hash: "3000",
            },
            {
              slug: "gpt-5.6-luna",
              display_name: "GPT-5.6-Luna",
              visibility: "list",
              comp_hash: "2911",
            },
          ],
        },
      );

      const writtenCatalog = JSON.parse(readFileSync(catalogPath, "utf-8")) as {
        models: Array<{ slug: string; comp_hash?: string }>;
      };
      // Synthetic Copilot entries omit comp_hash (None in Codex -> skips CompHashChanged),
      // while official OpenAI entries preserve their authentic comp_hash unchanged.
      expect(writtenCatalog.models.map((m) => [m.slug, m.comp_hash])).toEqual([
        ["gemini-4-neon", undefined],
        ["gpt-6.2-sol", undefined],
        ["openai/gpt-6.3-astra", "3000"],
        ["openai/gpt-5.6-luna", "2911"],
      ]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("forces prefer_websockets=false and use_responses_lite=false on synthetic Copilot entries even when inherited from old seeds", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-copilot-flags-test-"));
    try {
      const catalogPath = path.join(tmpDir, "agent-maestro-models.json");
      const configPath = path.join(tmpDir, "config.toml");

      writeFileSync(
        catalogPath,
        JSON.stringify({
          models: [
            {
              slug: "gpt-6.1-sol",
              visibility: "list",
              prefer_websockets: true,
              use_responses_lite: true,
            },
          ],
        }),
      );

      await syncCodexModelCatalog(
        [
          { id: "gpt-6.1-sol", name: "GPT-6.1-Sol" },
          { id: "gemini-4-neon", name: "Gemini 4 Neon" },
        ],
        {
          configPath,
          catalogPath,
          openaiCatalogEntries: [
            {
              slug: "gpt-6.3-astra",
              display_name: "GPT-6.3-Astra",
              visibility: "list",
              prefer_websockets: true,
              use_responses_lite: true,
            },
          ],
        },
      );

      const writtenCatalog = JSON.parse(readFileSync(catalogPath, "utf-8")) as {
        models: Array<{
          slug: string;
          prefer_websockets?: boolean;
          use_responses_lite?: boolean;
        }>;
      };
      expect(
        writtenCatalog.models.map((m) => [
          m.slug,
          m.prefer_websockets,
          m.use_responses_lite,
        ]),
      ).toEqual([
        ["gpt-6.1-sol", false, false],
        ["gemini-4-neon", false, false],
        ["openai/gpt-6.3-astra", false, true],
      ]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("includes max reasoning effort and defaults supports_reasoning_summaries to true when no seed overrides it", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-max-effort-test-"));
    try {
      const catalogPath = path.join(tmpDir, "agent-maestro-models.json");
      const configPath = path.join(tmpDir, "config.toml");
      await syncCodexModelCatalog(
        [
          {
            id: "gpt-6.2-sol",
            name: "GPT-6.2 Sol",
            contextWindow: 1050000,
            reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
          },
        ],
        { configPath, catalogPath },
      );

      const catalog = JSON.parse(readFileSync(catalogPath, "utf-8")) as {
        models: Array<{
          slug: string;
          supports_reasoning_summaries: boolean;
          supported_reasoning_levels: Array<{ effort: string; description: string }>;
        }>;
      };
      expect(catalog.models).toHaveLength(1);
      expect(catalog.models[0].supports_reasoning_summaries).toBe(true);
      expect(
        catalog.models[0].supported_reasoning_levels.map((r) => r.effort),
      ).toEqual(["low", "medium", "high", "xhigh", "max"]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("replaces legacy request_timeout with stream_idle_timeout_ms when re-applying config", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-timeout-upgrade-test-"));
    try {
      const configPath = path.join(tmpDir, "config.toml");
      writeFileSync(
        configPath,
        [
          'model = "gpt-6.2-sol"',
          'model_provider = "agent-maestro"',
          '',
          '[model_providers.agent-maestro]',
          'name = "Agent Maestro Desktop"',
          'base_url = "http://127.0.0.1:23337/codex/v1"',
          'wire_api = "responses"',
          'request_timeout = 600',
          '',
        ].join("\n"),
      );

      await applyCodexConfig(23337, { configPath });
      const parsed = parse(readFileSync(configPath, "utf-8")) as {
        model_providers?: Record<string, Record<string, unknown>>;
      };
      expect(parsed.model_providers?.[PROVIDER_NAME]?.request_timeout).toBeUndefined();
      expect(parsed.model_providers?.[PROVIDER_NAME]?.stream_idle_timeout_ms).toBe(600000);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("upgrades stale supports_reasoning_summaries=false from a previous managed catalog while honoring custom seeds", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "codex-upgrade-summary-test-"));
    try {
      const catalogPath = path.join(tmpDir, "agent-maestro-models.json");
      const configPath = path.join(tmpDir, "config.toml");
      writeFileSync(
        catalogPath,
        JSON.stringify({
          models: [
            {
              slug: "gpt-6.2-sol",
              visibility: "list",
              base_instructions: "KEEP_PREV_MANAGED",
              supports_reasoning_summaries: false,
            },
          ],
        }),
      );
      writeFileSync(
        configPath,
        __testing.stringifyCodexConfig({ model_catalog_json: catalogPath }),
      );

      await syncCodexModelCatalog(
        [
          {
            id: "gpt-6.2-sol",
            name: "GPT-6.2 Sol",
            contextWindow: 1050000,
            reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
          },
        ],
        { configPath, catalogPath },
      );

      const upgraded = JSON.parse(readFileSync(catalogPath, "utf-8")) as {
        models: Array<{
          slug: string;
          base_instructions: string;
          supports_reasoning_summaries: boolean;
        }>;
      };
      expect(upgraded.models[0].base_instructions).toBe("KEEP_PREV_MANAGED");
      expect(upgraded.models[0].supports_reasoning_summaries).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
