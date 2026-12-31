import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import type { CopilotClient } from "../../copilot/client";
import {
  APP_USER_AGENT,
  COPILOT_DEFAULT_API_BASE_URL,
  EDITOR_PLUGIN_VERSION,
  EDITOR_VERSION,
} from "../../shared/constants";
import {
  LEGACY_COPILOT_MODELS_URL,
  MODELS_FETCH_TIMEOUT_MS,
  type RawCopilotModel,
} from "./shared";
import {
  buildDshSetupPlan,
  DSH_API_KEY_ENV,
  DSH_CHAT_PROVIDER_KEY,
  DSH_PLACEHOLDER_API_KEY,
  DSH_RESPONSE_PROVIDER_KEY,
  type DshCatalogModel,
} from "./setup-plan";

export {
  buildDshSetupPlan,
  isLegacyDshModel,
  mapCopilotEffortsToDsh,
  DSH_API_KEY_ENV,
  DSH_CHAT_PROVIDER_KEY,
  DSH_PLACEHOLDER_API_KEY,
  DSH_RESPONSE_PROVIDER_KEY,
  DSH_SAFE_MAX_REQUEST_IMAGE_BYTES,
  type DshCatalogModel,
  type DshProviderConfigEntry,
  type DshProviderModelEntry,
  type DshSetupPlan,
} from "./setup-plan";

export interface DshSyncStatus {
  dshDetected: boolean;
  profile: string;
  configPath: string;
  credentialsPath: string;
  configExists: boolean;
  configuredProviders: Array<{
    key: string;
    api?: string;
    baseURL?: string;
    modelCount: number;
    modelIds: string[];
  }>;
  hasCredentialRef: boolean;
}

export interface DshSyncResult {
  ok: boolean;
  profile: string;
  configPath: string;
  backupPath?: string;
  credentialCreated: boolean;
  providersUpdated: string[];
  totalModels: number;
  error?: string;
}

function resolveDshPaths(options?: {
  dshHomeDir?: string;
  profile?: string;
}): {
  dshHome: string;
  profile: string;
  configPath: string;
  credentialsPath: string;
} {
  const dshHome = options?.dshHomeDir ?? path.join(os.homedir(), ".dsh");
  const profilesDir = path.join(dshHome, "profiles");
  let profile = options?.profile ?? "desktop";

  if (!options?.profile) {
    const desktopCfg = path.join(profilesDir, "desktop", "cordis.patch.yml");
    const webCfg = path.join(profilesDir, "web", "cordis.patch.yml");
    if (!fs.existsSync(desktopCfg) && fs.existsSync(webCfg)) {
      profile = "web";
    }
  }

  return {
    dshHome,
    profile,
    configPath: path.join(profilesDir, profile, "cordis.patch.yml"),
    credentialsPath: path.join(dshHome, ".credentials.yaml"),
  };
}

function writeFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

/**
 * Inspect local `~/.dsh` installation and check whether Agent Maestro
 * providers & credential ref are already configured (strictly read-only).
 */
export function getDshSyncStatus(options?: {
  dshHomeDir?: string;
  profile?: string;
}): DshSyncStatus {
  const { dshHome, profile, configPath, credentialsPath } =
    resolveDshPaths(options);
  const dshDetected = fs.existsSync(dshHome);
  const configExists = fs.existsSync(configPath);
  const configuredProviders: DshSyncStatus["configuredProviders"] = [];

  if (configExists) {
    try {
      const parsed = YAML.parse(fs.readFileSync(configPath, "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        const llmRow = parsed.find(
          (row): row is Record<string, unknown> =>
            Boolean(row && typeof row === "object") &&
            ((row as { id?: unknown }).id === "llm-pi-ai" ||
              (row as { name?: unknown }).name === "@deepseek-ai/dsh-llm-pi-ai"),
        );
        const providers = (
          llmRow?.config as { providers?: Record<string, unknown> } | undefined
        )?.providers;
        if (providers && typeof providers === "object") {
          for (const key of [DSH_RESPONSE_PROVIDER_KEY, DSH_CHAT_PROVIDER_KEY]) {
            const p = providers[key] as
              | { api?: string; baseURL?: string; models?: unknown[] }
              | undefined;
            if (p && typeof p === "object") {
              const modelIds = Array.isArray(p.models)
                ? p.models
                    .map((m) =>
                      m && typeof m === "object" && typeof (m as { id?: unknown }).id === "string"
                        ? (m as { id: string }).id
                        : null,
                    )
                    .filter((id): id is string => Boolean(id))
                : [];
              configuredProviders.push({
                key,
                api: typeof p.api === "string" ? p.api : undefined,
                baseURL: typeof p.baseURL === "string" ? p.baseURL : undefined,
                modelCount: modelIds.length,
                modelIds,
              });
            }
          }
        }
      }
    } catch {
      // Ignore malformed YAML during passive status inspection.
    }
  }

  let hasCredentialRef = false;
  if (fs.existsSync(credentialsPath)) {
    try {
      const creds = YAML.parse(fs.readFileSync(credentialsPath, "utf8")) as {
        refs?: Record<string, unknown>;
      } | null;
      const val = creds?.refs?.[DSH_API_KEY_ENV];
      hasCredentialRef = typeof val === "string" && val.trim().length > 0;
    } catch {
      hasCredentialRef = false;
    }
  }

  return {
    dshDetected,
    profile,
    configPath,
    credentialsPath,
    configExists,
    configuredProviders,
    hasCredentialRef,
  };
}

/**
 * Explicitly sync Agent Maestro's dynamically discovered Responses + Chat
 * providers into `~/.dsh/profiles/<profile>/cordis.patch.yml` using YAML AST
 * editing (`YAML.parseDocument`) so all unrelated plugins, providers, comments,
 * and credentials remain untouched. Creates a `.agent-maestro.bak` backup first.
 */
export function syncDshLocalConfig(params: {
  port: number;
  models: readonly DshCatalogModel[];
  includeLegacy?: boolean;
  selectedModelIds?: readonly string[];
  dshHomeDir?: string;
  profile?: string;
}): DshSyncResult {
  const { profile, configPath, credentialsPath } = resolveDshPaths(params);
  const plan = buildDshSetupPlan(params.port, params.models, {
    includeLegacy: params.includeLegacy,
    selectedModelIds: params.selectedModelIds,
  });

  if (plan.providers.length === 0) {
    return {
      ok: false,
      profile,
      configPath,
      credentialCreated: false,
      providersUpdated: [],
      totalModels: 0,
      error: "No eligible Copilot models were returned for this account.",
    };
  }

  const profileDir = path.dirname(configPath);
  if (!fs.existsSync(profileDir)) {
    return {
      ok: false,
      profile,
      configPath,
      credentialCreated: false,
      providersUpdated: [],
      totalModels: 0,
      error: `DSH profile directory not found: ${profileDir}`,
    };
  }

  let backupPath: string | undefined;
  let doc: YAML.Document;

  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, "utf8");
    backupPath = `${configPath}.agent-maestro.bak`;
    fs.writeFileSync(backupPath, raw, "utf8");
    doc = YAML.parseDocument(raw);
    if (doc.errors.length > 0) {
      return {
        ok: false,
        profile,
        configPath,
        backupPath,
        credentialCreated: false,
        providersUpdated: [],
        totalModels: 0,
        error: `Could not parse existing DSH config: ${doc.errors[0].message}`,
      };
    }
    if (!YAML.isSeq(doc.contents)) {
      return {
        ok: false,
        profile,
        configPath,
        backupPath,
        credentialCreated: false,
        providersUpdated: [],
        totalModels: 0,
        error:
          "Existing cordis.patch.yml root is not a YAML list; refusing to overwrite.",
      };
    }
  } else {
    doc = new YAML.Document([]);
  }

  const seq = doc.contents as YAML.YAMLSeq;
  let llmNode: YAML.YAMLMap | null = null;
  for (const item of seq.items) {
    if (!YAML.isMap(item)) continue;
    const id = item.get("id");
    const name = item.get("name");
    if (id === "llm-pi-ai" || name === "@deepseek-ai/dsh-llm-pi-ai") {
      llmNode = item;
      break;
    }
  }

  if (!llmNode) {
    llmNode = doc.createNode({
      id: "llm-pi-ai",
      name: "@deepseek-ai/dsh-llm-pi-ai",
      config: { providers: {} },
    }) as YAML.YAMLMap;
    seq.add(llmNode);
  }

  const rawConfig: unknown = llmNode.get("config", true);
  let configMap: YAML.YAMLMap;
  if (YAML.isMap(rawConfig)) {
    configMap = rawConfig;
  } else {
    configMap = doc.createNode({ providers: {} }) as YAML.YAMLMap;
    llmNode.set("config", configMap);
  }

  const rawProviders: unknown = configMap.get("providers", true);
  let providersMap: YAML.YAMLMap;
  if (YAML.isMap(rawProviders)) {
    providersMap = rawProviders;
  } else {
    providersMap = doc.createNode({}) as YAML.YAMLMap;
    configMap.set("providers", providersMap);
  }

  const updatedKeys: string[] = [];
  const nextManagedKeys = new Set(plan.providers.map((p) => p.key));
  for (const managedKey of [DSH_RESPONSE_PROVIDER_KEY, DSH_CHAT_PROVIDER_KEY]) {
    if (!nextManagedKeys.has(managedKey) && providersMap.has(managedKey)) {
      providersMap.delete(managedKey);
    }
  }
  for (const provider of plan.providers) {
    const { key, ...providerValue } = provider;
    providersMap.set(key, doc.createNode(providerValue));
    updatedKeys.push(key);
  }

  writeFileAtomic(configPath, doc.toString({ lineWidth: 0 }));

  let credentialCreated = false;
  try {
    let credDoc: YAML.Document;
    let skipCredWrite = false;
    if (fs.existsSync(credentialsPath)) {
      const credRaw = fs.readFileSync(credentialsPath, "utf8");
      credDoc = YAML.parseDocument(credRaw);
      if (credDoc.errors.length > 0 || !YAML.isMap(credDoc.contents)) {
        console.warn(
          "[DSH Sync] Existing .credentials.yaml could not be parsed cleanly; skipping credential ref update to preserve user file.",
        );
        skipCredWrite = true;
      }
    } else {
      credDoc = new YAML.Document({ version: 1, records: {}, refs: {} });
    }

    if (!skipCredWrite) {
      const credRoot = credDoc.contents as YAML.YAMLMap;
      const rawRefs: unknown = credRoot.get("refs", true);
      let refsMap: YAML.YAMLMap;
      if (YAML.isMap(rawRefs)) {
        refsMap = rawRefs;
      } else {
        refsMap = credDoc.createNode({}) as YAML.YAMLMap;
        credRoot.set("refs", refsMap);
      }

      const existingRef = refsMap.get(DSH_API_KEY_ENV);
      if (typeof existingRef !== "string" || existingRef.trim().length === 0) {
        refsMap.set(DSH_API_KEY_ENV, DSH_PLACEHOLDER_API_KEY);
        writeFileAtomic(credentialsPath, credDoc.toString({ lineWidth: 0 }));
        credentialCreated = true;
      }
    }
  } catch (err) {
    console.warn("[DSH Sync] Could not ensure placeholder credential ref:", err);
  }

  return {
    ok: true,
    profile,
    configPath,
    backupPath,
    credentialCreated,
    providersUpdated: updatedKeys,
    totalModels: plan.totalModels,
  };
}

/**
 * Fetch the normalized DSH model catalog directly via `CopilotClient` for
 * main-process IPC (`dsh:sync-config`) without routing back over HTTP.
 */
export async function fetchDshCatalogModels(
  client: CopilotClient,
): Promise<DshCatalogModel[]> {
  const bundle = await client.getTokenManager().getTokenBundle();
  const baseUrl = (bundle.baseUrl || COPILOT_DEFAULT_API_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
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
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), MODELS_FETCH_TIMEOUT_MS);
  try {
    let res = await fetch(modelsUrl, { headers, signal: ac.signal });
    if (!res.ok && res.status === 404 && modelsUrl !== LEGACY_COPILOT_MODELS_URL) {
      res = await fetch(LEGACY_COPILOT_MODELS_URL, { headers, signal: ac.signal });
    }
    if (!res.ok) {
      const body = await res.text();
      throw new Error(
        `Failed to fetch Copilot models (${res.status}): ${body.slice(0, 200)}`,
      );
    }
    const payload = (await res.json()) as { data?: unknown };
    const rawModels = Array.isArray(payload.data)
      ? (payload.data as RawCopilotModel[])
      : [];
    return rawModels
      .filter((m) => {
        if (!m || typeof m.id !== "string" || !m.id) return false;
        if (m.id.toLowerCase().includes("embedding")) return false;
        const capType = m.capabilities?.type?.toLowerCase();
        if (capType && capType !== "chat") return false;
        if (
          Array.isArray(m.supported_endpoints) &&
          m.supported_endpoints.length > 0
        ) {
          return (
            m.supported_endpoints.includes("/chat/completions") ||
            m.supported_endpoints.includes("/responses")
          );
        }
        return true;
      })
      .map((m) => ({
        id: m.id,
        ...(m.name && m.name !== m.id ? { display_name: m.name } : {}),
        ...(typeof m.capabilities?.limits?.max_prompt_tokens === "number"
          ? { context_window: m.capabilities.limits.max_prompt_tokens }
          : {}),
        ...(typeof m.capabilities?.limits?.max_output_tokens === "number"
          ? { max_output_tokens: m.capabilities.limits.max_output_tokens }
          : {}),
        ...(Array.isArray(m.supported_endpoints) &&
        m.supported_endpoints.length > 0
          ? { supported_endpoints: m.supported_endpoints }
          : {}),
        ...(Array.isArray(m.capabilities?.supports?.reasoning_effort) &&
        m.capabilities.supports.reasoning_effort.length > 0
          ? { reasoning_efforts: m.capabilities.supports.reasoning_effort }
          : {}),
        ...(typeof m.capabilities?.supports?.vision === "boolean"
          ? { supports_vision: m.capabilities.supports.vision }
          : {}),
        ...(typeof m.model_picker_enabled === "boolean"
          ? { picker_enabled: m.model_picker_enabled }
          : {}),
      }));
  } finally {
    clearTimeout(timer);
  }
}
