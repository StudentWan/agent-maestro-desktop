/**
 * DeepSeek Harness (DSH) gateway plugin — mounts dedicated `/dsh/v1/*` routes
 * backed by GitHub Copilot while staying completely isolated from Claude Code
 * (`/v1/*`) and Codex CLI (`/codex/v1/*`) settings, model filters, and local
 * config writers.
 */
import type { Hono } from "hono";
import type { CopilotClient } from "../../copilot/client";
import type { ProxyRoutePlugin } from "../types";
import { registerDshRoutes } from "./routes";
export {
  fetchDshCatalogModels,
  getDshSyncStatus,
  syncDshLocalConfig,
  type DshSyncResult,
  type DshSyncStatus,
} from "./local-config";

export const dshPlugin: ProxyRoutePlugin = {
  id: "dsh",
  routePrefix: "/dsh",

  registerRoutes(app: Hono, getClient: () => CopilotClient | null): void {
    registerDshRoutes(app, getClient);
  },
};
