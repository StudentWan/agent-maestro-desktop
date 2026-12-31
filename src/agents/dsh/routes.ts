import type { Hono } from "hono";
import type { CopilotClient } from "../../copilot/client";
import { registerDshChatRoute } from "./routes-chat";
import { registerDshModelsRoute } from "./routes-models";
import { registerDshResponsesRoute } from "./routes-responses";
import type { DshRoutesOptions } from "./shared";

export {
  inferChatInitiator,
  inferResponsesInitiator,
  type DshRoutesOptions,
} from "./shared";

/**
 * Register DeepSeek Harness (`/dsh/v1/*`) Copilot gateway routes:
 *   - GET  /dsh/v1/models          (supports optional `?endpoint=chat|responses`)
 *   - POST /dsh/v1/chat/completions
 *   - POST /dsh/v1/responses
 */
export function registerDshRoutes(
  app: Hono,
  getClient: () => CopilotClient | null,
  options?: DshRoutesOptions,
): void {
  registerDshModelsRoute(app, getClient, options);
  registerDshChatRoute(app, getClient, options);
  registerDshResponsesRoute(app, getClient, options);
}
