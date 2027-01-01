import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import {
  buildDshSetupPlan,
  DSH_API_KEY_ENV,
  DSH_CHAT_PROVIDER_KEY,
  DSH_PLACEHOLDER_API_KEY,
  DSH_RESPONSE_PROVIDER_KEY,
  getDshSyncStatus,
  mapCopilotEffortsToDsh,
  syncDshLocalConfig,
  type DshCatalogModel,
} from "../local-config";

const tempDirs: string[] = [];

function makeTempDshHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-sync-test-"));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, "profiles", "desktop"), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

const SAMPLE_MODELS: DshCatalogModel[] = [
  {
    id: "gpt-6.2-sol",
    display_name: "GPT-6.2 Sol",
    context_window: 1050000,
    max_output_tokens: 128000,
    supported_endpoints: ["/responses", "ws:/responses"],
    reasoning_efforts: ["low", "medium", "high", "xhigh", "max"],
    supports_vision: true,
    picker_enabled: true,
  },
  {
    id: "grok-4.7",
    display_name: "Grok 4.7",
    context_window: 372000,
    max_output_tokens: 128000,
    supported_endpoints: ["/responses"],
    reasoning_efforts: ["none", "low", "medium", "high", "xhigh"],
    supports_vision: true,
    picker_enabled: true,
  },
  {
    id: "gemini-4-neon",
    display_name: "Gemini 4 Neon",
    context_window: 983040,
    max_output_tokens: 65536,
    supported_endpoints: ["/chat/completions", "/interactions"],
    reasoning_efforts: ["low", "medium", "high", "xhigh"],
    supports_vision: true,
    picker_enabled: true,
  },
  {
    id: "text-only-chat",
    display_name: "Text Only Chat",
    context_window: 128000,
    max_output_tokens: 16384,
    supported_endpoints: ["/chat/completions"],
    supports_vision: false,
    picker_enabled: true,
  },
  {
    id: "gpt-4o-2024-11-20",
    display_name: "GPT-4o",
    context_window: 64000,
    max_output_tokens: 16384,
    picker_enabled: false,
  },
  {
    id: "gpt-5.6-sol-fast",
    display_name: "GPT-5.6 Sol Fast (Internal only)",
    context_window: 922000,
    max_output_tokens: 128000,
    supported_endpoints: ["/responses"],
    picker_enabled: true,
  },
  {
    id: "mai-experimental-internal-1p",
    display_name: "MAI-Experimental (Internal)",
    context_window: 917504,
    max_output_tokens: 131072,
    supported_endpoints: ["/responses"],
    picker_enabled: true,
  },
];

describe("DSH dynamic setup plan & local config sync", () => {
  it("maps Copilot reasoning_effort values onto strict DSH THINKING_LEVELS", () => {
    expect(mapCopilotEffortsToDsh(["none", "low", "medium", "high", "unknown"])).toEqual({
      off: "none",
      low: "low",
      medium: "medium",
      high: "high",
    });
    expect(mapCopilotEffortsToDsh(["none"])).toBeUndefined();
    expect(mapCopilotEffortsToDsh([])).toBeUndefined();
  });

  it("dynamically splits models by protocol, filters legacy by default, and emits valid YAML", () => {
    const plan = buildDshSetupPlan(23337, SAMPLE_MODELS);

    expect(plan.omittedLegacyCount).toBe(3);
    expect(plan.totalModels).toBe(4);
    expect(plan.providers).toHaveLength(2);

    const resp = plan.providers.find((p) => p.key === DSH_RESPONSE_PROVIDER_KEY);
    const chat = plan.providers.find((p) => p.key === DSH_CHAT_PROVIDER_KEY);
    expect(resp?.api).toBe("openai-responses");
    expect(resp?.models.map((m) => m.id)).toEqual(["gpt-6.2-sol", "grok-4.7"]);
    expect(resp?.models[1]?.reasoningEfforts).toEqual({
      off: "none",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    });

    expect(chat?.api).toBe("openai-completions");
    expect(chat?.models.map((m) => m.id)).toEqual(["gemini-4-neon", "text-only-chat"]);
    expect(chat?.models[1]?.input).toEqual(["text"]);
    expect(chat?.compat).toEqual({ promptCacheKeyMode: "enabled" });
    expect(resp?.maxRequestImageBytes).toBe(3_932_160);
    expect(chat?.maxRequestImageBytes).toBe(3_932_160);

    // Verify generated YAML parses cleanly and matches structure
    const parsed = YAML.parse(plan.yamlSnippet) as Array<{
      id: string;
      config: {
        providers: Record<
          string,
          {
            api: string;
            maxRequestImageBytes: number;
            compat?: { promptCacheKeyMode?: string };
            models: Array<{ id: string }>;
          }
        >;
      };
    }>;
    expect(parsed[0].id).toBe("llm-pi-ai");
    expect(parsed[0].config.providers[DSH_RESPONSE_PROVIDER_KEY].api).toBe("openai-responses");
    expect(parsed[0].config.providers[DSH_CHAT_PROVIDER_KEY].api).toBe("openai-completions");
    expect(
      parsed[0].config.providers[DSH_CHAT_PROVIDER_KEY].compat?.promptCacheKeyMode,
    ).toBe("enabled");
    expect(
      parsed[0].config.providers[DSH_CHAT_PROVIDER_KEY].maxRequestImageBytes,
    ).toBe(3_932_160);

    // Opting into includeLegacy brings back dated snapshot models
    const withLegacy = buildDshSetupPlan(23337, SAMPLE_MODELS, { includeLegacy: true });
    expect(withLegacy.omittedLegacyCount).toBe(0);
    expect(withLegacy.totalModels).toBe(7);

    // Explicit selectedModelIds writes ONLY the user's checked models
    const picked = buildDshSetupPlan(23337, SAMPLE_MODELS, {
      selectedModelIds: ["gpt-6.2-sol", "grok-4.7", "gemini-4-neon"],
    });
    expect(picked.totalModels).toBe(3);
    expect(
      picked.providers.find((p) => p.key === DSH_RESPONSE_PROVIDER_KEY)?.models.map((m) => m.id),
    ).toEqual(["gpt-6.2-sol", "grok-4.7"]);
    expect(
      picked.providers.find((p) => p.key === DSH_CHAT_PROVIDER_KEY)?.models.map((m) => m.id),
    ).toEqual(["gemini-4-neon"]);
  });

  it("omits empty protocol provider when an account only has Responses models", () => {
    const plan = buildDshSetupPlan(23337, [SAMPLE_MODELS[0]]);
    expect(plan.providers).toHaveLength(1);
    expect(plan.providers[0].key).toBe(DSH_RESPONSE_PROVIDER_KEY);
  });

  it("merges safely into existing cordis.patch.yml preserving comments, other plugins, unrelated providers, and existing credentials", () => {
    const dshHome = makeTempDshHome();
    const cfgPath = path.join(dshHome, "profiles", "desktop", "cordis.patch.yml");
    const credPath = path.join(dshHome, ".credentials.yaml");

    const existingYaml = [
      "# User's custom comment must survive",
      "- id: mcp-pw",
      "  name: '@deepseek-ai/dsh-mcp-client'",
      "  config:",
      "    servers: []",
      "- id: llm-pi-ai",
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      "  config:",
      "    providers:",
      "      my-other-provider:",
      "        displayName: Keep Me",
      "        api: openai-completions",
      "        baseURL: https://example.com/v1",
      "        models:",
      "          - id: keep-model",
      "- id: agent-loop",
      "  config:",
      "    maxParallelToolCalls: 20",
      "",
    ].join("\n");
    fs.writeFileSync(cfgPath, existingYaml, "utf8");
    fs.writeFileSync(
      credPath,
      YAML.stringify({
        version: 1,
        records: { "deepseek/default": { ok: true } },
        refs: { DEEPSEEK_API_KEY: "keep-secret" },
      }),
      "utf8",
    );

    const beforeStatus = getDshSyncStatus({ dshHomeDir: dshHome });
    expect(beforeStatus.dshDetected).toBe(true);
    expect(beforeStatus.configuredProviders).toHaveLength(0);
    expect(beforeStatus.hasCredentialRef).toBe(false);

    const res = syncDshLocalConfig({
      port: 23337,
      models: SAMPLE_MODELS,
      dshHomeDir: dshHome,
    });
    expect(res.ok).toBe(true);
    expect(res.credentialCreated).toBe(true);
    expect(res.providersUpdated).toEqual([
      DSH_RESPONSE_PROVIDER_KEY,
      DSH_CHAT_PROVIDER_KEY,
    ]);
    expect(res.backupPath).toBe(`${cfgPath}.agent-maestro.bak`);
    expect(fs.existsSync(res.backupPath!)).toBe(true);

    // Check comment & unrelated items survived
    const updatedRaw = fs.readFileSync(cfgPath, "utf8");
    expect(updatedRaw).toContain("# User's custom comment must survive");
    const parsed = YAML.parse(updatedRaw) as Array<Record<string, unknown>>;
    expect(parsed.map((r) => r.id)).toEqual(["mcp-pw", "llm-pi-ai", "agent-loop"]);
    const providers = (
      (parsed[1].config as { providers: Record<string, unknown> }).providers
    );
    expect(providers).toHaveProperty("my-other-provider");
    expect(providers).toHaveProperty(DSH_RESPONSE_PROVIDER_KEY);
    expect(providers).toHaveProperty(DSH_CHAT_PROVIDER_KEY);

    // Check credential ref was added without touching existing secrets
    const creds = YAML.parse(fs.readFileSync(credPath, "utf8")) as {
      records: Record<string, unknown>;
      refs: Record<string, string>;
    };
    expect(creds.records).toHaveProperty("deepseek/default");
    expect(creds.refs.DEEPSEEK_API_KEY).toBe("keep-secret");
    expect(creds.refs[DSH_API_KEY_ENV]).toBe(DSH_PLACEHOLDER_API_KEY);

    // Second sync must NOT overwrite a custom user credential ref
    creds.refs[DSH_API_KEY_ENV] = "user-custom-key";
    fs.writeFileSync(credPath, YAML.stringify(creds), "utf8");
    const res2 = syncDshLocalConfig({
      port: 23338,
      models: SAMPLE_MODELS,
      dshHomeDir: dshHome,
    });
    expect(res2.ok).toBe(true);
    expect(res2.credentialCreated).toBe(false);
    const creds2 = YAML.parse(fs.readFileSync(credPath, "utf8")) as {
      refs: Record<string, string>;
    };
    expect(creds2.refs[DSH_API_KEY_ENV]).toBe("user-custom-key");

    const afterStatus = getDshSyncStatus({ dshHomeDir: dshHome });
    expect(afterStatus.configuredProviders).toHaveLength(2);
    expect(afterStatus.configuredProviders[0].baseURL).toBe(
      "http://127.0.0.1:23338/dsh/v1",
    );
    expect(afterStatus.configuredProviders[0].modelIds).toEqual([
      "gpt-6.2-sol",
      "grok-4.7",
    ]);
    expect(afterStatus.hasCredentialRef).toBe(true);

    // Syncing with selectedModelIds narrows the written models cleanly
    const res3 = syncDshLocalConfig({
      port: 23338,
      models: SAMPLE_MODELS,
      selectedModelIds: ["grok-4.7", "gemini-4-neon"],
      dshHomeDir: dshHome,
    });
    expect(res3.ok).toBe(true);
    expect(res3.totalModels).toBe(2);
    const status3 = getDshSyncStatus({ dshHomeDir: dshHome });
    expect(status3.configuredProviders.flatMap((p) => p.modelIds)).toEqual([
      "grok-4.7",
      "gemini-4-neon",
    ]);
  });

  it("removes a previously synced managed provider when user unchecks all models for that protocol", () => {
    const dshHome = makeTempDshHome();
    const cfgPath = path.join(dshHome, "profiles", "desktop", "cordis.patch.yml");
    fs.writeFileSync(
      cfgPath,
      [
        "- id: llm-pi-ai",
        "  name: '@deepseek-ai/dsh-llm-pi-ai'",
        "  config:",
        "    providers:",
        "      unrelated-provider:",
        "        api: openai-completions",
        "        baseURL: https://example.com/v1",
        "        models:",
        "          - id: custom-model",
        "",
      ].join("\n"),
      "utf8",
    );

    // First sync writes both Responses and Chat providers
    const first = syncDshLocalConfig({
      port: 23337,
      models: SAMPLE_MODELS,
      dshHomeDir: dshHome,
    });
    expect(first.ok).toBe(true);
    expect(getDshSyncStatus({ dshHomeDir: dshHome }).configuredProviders).toHaveLength(2);

    // Second sync selects only Responses models — Chat provider must be removed while unrelated stays
    const second = syncDshLocalConfig({
      port: 23337,
      models: SAMPLE_MODELS,
      selectedModelIds: ["gpt-6.2-sol"],
      dshHomeDir: dshHome,
    });
    expect(second.ok).toBe(true);
    expect(second.providersUpdated).toEqual([DSH_RESPONSE_PROVIDER_KEY]);

    const parsed = YAML.parse(fs.readFileSync(cfgPath, "utf8")) as Array<{
      config: { providers: Record<string, unknown> };
    }>;
    const providers = parsed[0].config.providers;
    expect(providers).toHaveProperty("unrelated-provider");
    expect(providers).toHaveProperty(DSH_RESPONSE_PROVIDER_KEY);
    expect(providers).not.toHaveProperty(DSH_CHAT_PROVIDER_KEY);

    const status = getDshSyncStatus({ dshHomeDir: dshHome });
    expect(status.configuredProviders.map((p) => p.key)).toEqual([DSH_RESPONSE_PROVIDER_KEY]);
  });

  it("preserves an existing malformed .credentials.yaml instead of overwriting it", () => {
    const dshHome = makeTempDshHome();
    const credPath = path.join(dshHome, ".credentials.yaml");
    const brokenCred = "refs: [unterminated\n  DEEPSEEK_API_KEY: secret\n";
    fs.writeFileSync(credPath, brokenCred, "utf8");

    const res = syncDshLocalConfig({
      port: 23337,
      models: SAMPLE_MODELS,
      dshHomeDir: dshHome,
    });
    expect(res.ok).toBe(true);
    expect(res.credentialCreated).toBe(false);
    expect(fs.readFileSync(credPath, "utf8")).toBe(brokenCred);
  });

  it("refuses safely when existing cordis.patch.yml has invalid non-list root", () => {
    const dshHome = makeTempDshHome();
    const cfgPath = path.join(dshHome, "profiles", "desktop", "cordis.patch.yml");
    fs.writeFileSync(cfgPath, "not_a_list: true\n", "utf8");

    const res = syncDshLocalConfig({
      port: 23337,
      models: SAMPLE_MODELS,
      dshHomeDir: dshHome,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("not a YAML list");
    expect(fs.readFileSync(cfgPath, "utf8")).toBe("not_a_list: true\n");
  });
});
