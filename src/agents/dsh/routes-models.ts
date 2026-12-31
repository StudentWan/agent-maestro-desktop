import type { Context, Hono } from "hono";
import type { CopilotClient } from "../../copilot/client";
import {
  CopilotUpstreamError,
  truncateUpstreamBody,
} from "../../copilot/upstream-error";
import {
  APP_USER_AGENT,
  COPILOT_DEFAULT_API_BASE_URL,
  EDITOR_PLUGIN_VERSION,
  EDITOR_VERSION,
} from "../../shared/constants";
import {
  awaitWithSignal,
  DEFAULT_MODELS_CACHE_TTL_MS,
  formatUpstreamErrorPayload,
  LEGACY_COPILOT_MODELS_URL,
  MODELS_FETCH_TIMEOUT_MS,
  resolveUpstreamStatus,
  type DshRoutesOptions,
  type RawCopilotModel,
} from "./shared";

export function registerDshModelsRoute(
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
        // Shared upstream fetch uses an independent timeout rather than any
        // single caller's AbortSignal so cancelling one concurrent request
        // cannot break other callers awaiting the same coalesced promise.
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
          const timeoutController = new AbortController();
          const timer = setTimeout(
            () => timeoutController.abort(),
            MODELS_FETCH_TIMEOUT_MS,
          );
          try {
            let res = await fetch(modelsUrl, {
              headers,
              signal: timeoutController.signal,
            });
            if (
              !res.ok &&
              res.status === 404 &&
              modelsUrl !== LEGACY_COPILOT_MODELS_URL
            ) {
              res = await fetch(LEGACY_COPILOT_MODELS_URL, {
                headers,
                signal: timeoutController.signal,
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
          } finally {
            clearTimeout(timer);
          }
        };

        let sharedPromise: Promise<RawCopilotModel[]>;
        if (!forceRefresh && modelsInFlight && modelsInFlight.key === cacheKey) {
          sharedPromise = modelsInFlight.promise;
        } else {
          const promise = fetchCatalog().finally(() => {
            if (modelsInFlight?.promise === promise) {
              modelsInFlight = null;
            }
          });
          modelsInFlight = { key: cacheKey, promise };
          sharedPromise = promise;
        }

        rawModels = await awaitWithSignal(sharedPromise, c.req.raw.signal);
      }

      const created = Math.floor(Date.now() / 1000);
      const models = rawModels.filter((m) => {
        if (!m || typeof m.id !== "string" || !m.id) return false;
        const lower = m.id.toLowerCase();
        if (lower.includes("embedding")) return false;
        const capType = m.capabilities?.type?.toLowerCase();
        if (capType && capType !== "chat") return false;
        if (
          Array.isArray(m.supported_endpoints) &&
          m.supported_endpoints.length > 0
        ) {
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
          const supportsVision = m.capabilities?.supports?.vision;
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
            ...(Array.isArray(m.supported_endpoints) &&
            m.supported_endpoints.length > 0
              ? { supported_endpoints: m.supported_endpoints }
              : {}),
            ...(Array.isArray(reasoningEfforts) && reasoningEfforts.length > 0
              ? { reasoning_efforts: reasoningEfforts }
              : {}),
            ...(typeof supportsVision === "boolean"
              ? { supports_vision: supportsVision }
              : {}),
            ...(typeof m.model_picker_enabled === "boolean"
              ? { picker_enabled: m.model_picker_enabled }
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
}
