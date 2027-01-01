import { createHash } from "node:crypto";
import type { CopilotTool } from "../../../copilot/types";
import { normalizeGeminiToolSchema } from "./gemini-tool-schema";
import type {
  ResponsesFunctionTool,
  ResponsesTool,
  ResponsesToolChoice,
} from "./types";

/**
 * Bidirectional mapping between a Responses tool identity
 * (`{ namespace, name }`) and the flat function name exposed to upstream
 * models that do not understand Responses `type: "namespace"` tool groups
 * (e.g. ChatCompletions fallback for Gemini, or non-OpenAI Responses models
 * like MAI-Code).
 *
 * Codex dispatches namespaced tools strictly by matching BOTH `namespace`
 * and `name` on returned `function_call` items — returning only a bare or
 * flattened name without `namespace` yields `unsupported call: <name>`.
 */
export interface ToolNameMapping {
  /** Flat upstream function name -> original `{ namespace, name }`. */
  readonly toOriginal: ReadonlyMap<string, { namespace: string; name: string }>;
  /** `"${namespace}\0${name}"` -> flat upstream function name. */
  readonly toFlat: ReadonlyMap<string, string>;
}

const NAMESPACE_KEY_SEP = "\0";
const FLAT_TOOL_SEPARATOR = "__";
/**
 * OpenAI / Copilot / Gemini function-name validators reject names longer than
 * 64 characters. Keep flattened names strictly within this limit while
 * preserving reversibility through `ToolNameMapping`.
 */
export const MAX_FLATTENED_TOOL_NAME_LENGTH = 64;
const HIGH_TOOL_COUNT_WARNING_THRESHOLD = 128;
let lastWarnedHighToolCount: number | null = null;

function namespaceKey(namespace: string, name: string): string {
  return `${namespace}${NAMESPACE_KEY_SEP}${name}`;
}

/**
 * Sanitize a segment so flattened names only contain characters accepted by
 * strict OpenAI / Gemini / Copilot function-name validators (`[a-zA-Z0-9_-]`).
 */
function sanitizeToolNameSegment(segment: string): string {
  const cleaned = segment.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "tool";
}

/**
 * Fit a candidate function name within `MAX_FLATTENED_TOOL_NAME_LENGTH` (64)
 * using a deterministic 8-hex-char SHA-1 suffix when truncation is needed.
 */
function fitFlattenedToolName(candidate: string): string {
  if (candidate.length <= MAX_FLATTENED_TOOL_NAME_LENGTH) {
    return candidate;
  }
  const hash = createHash("sha1").update(candidate).digest("hex").slice(0, 8);
  return `${candidate.slice(0, MAX_FLATTENED_TOOL_NAME_LENGTH - 9)}_${hash}`;
}

function buildRawFlattenedToolName(namespace: string, toolName: string): string {
  const nsSegment = sanitizeToolNameSegment(namespace);
  const nameSegment = sanitizeToolNameSegment(toolName);
  const prefix = `${nsSegment}${FLAT_TOOL_SEPARATOR}`;
  if (nameSegment.startsWith(prefix) && nameSegment.length > prefix.length) {
    return nameSegment;
  }
  return `${prefix}${nameSegment}`;
}

export function buildFlattenedToolName(
  namespace: string,
  toolName: string,
): string {
  return fitFlattenedToolName(buildRawFlattenedToolName(namespace, toolName));
}

function allocateFlatName(
  namespace: string,
  toolName: string,
  reservedTopLevelNames: ReadonlySet<string>,
  seenNames: ReadonlySet<string>,
): string {
  const isTaken = (name: string) =>
    reservedTopLevelNames.has(name) || seenNames.has(name);

  const rawBase = buildRawFlattenedToolName(namespace, toolName);
  const firstCandidate = fitFlattenedToolName(rawBase);
  if (!isTaken(firstCandidate)) {
    return firstCandidate;
  }

  let suffix = 2;
  while (true) {
    const candidate = fitFlattenedToolName(`${rawBase}_${suffix}`);
    if (!isTaken(candidate)) {
      return candidate;
    }
    suffix++;
  }
}

export function isEmptyToolNameMapping(
  mapping: ToolNameMapping | undefined,
): boolean {
  return !mapping || mapping.toOriginal.size === 0;
}

/**
 * Resolve a Responses `(name, namespace)` pair to the flat upstream function
 * name used when forwarding history or `tool_choice` to an upstream model.
 */
export function resolveFlatToolName(
  name: string,
  namespace: string | undefined,
  mapping?: ToolNameMapping,
): string {
  const trimmedNs = typeof namespace === "string" ? namespace.trim() : "";
  if (!trimmedNs) return name;
  const mapped = mapping?.toFlat.get(namespaceKey(trimmedNs, name));
  if (mapped) return mapped;
  return buildFlattenedToolName(trimmedNs, name);
}

/**
 * Restore the original Responses `{ name, namespace? }` pair for a
 * `function_call` returned by an upstream model.
 */
export function restoreResponsesToolCallName(
  flatName: string,
  mapping?: ToolNameMapping,
): { name: string; namespace?: string } {
  const original = mapping?.toOriginal.get(flatName);
  if (!original) {
    return { name: flatName };
  }
  return { name: original.name, namespace: original.namespace };
}

function isFunctionTool(tool: unknown): tool is ResponsesFunctionTool {
  return Boolean(
    tool &&
      typeof tool === "object" &&
      (tool as { type?: unknown }).type === "function" &&
      typeof (tool as { name?: unknown }).name === "string" &&
      (tool as { name: string }).name.trim().length > 0,
  );
}

/**
 * Flatten OpenAI Responses `type: "namespace"` tool groups into top-level
 * `type: "function"` tools while recording the exact reversible mapping so
 * returned `function_call` items can have their original `namespace` and
 * `name` restored for Codex.
 *
 * Also drops `type: "tool_search"` (which is OpenAI Responses-native).
 */
export function flattenResponsesTools(tools?: unknown[]): {
  tools: unknown[] | undefined;
  mapping: ToolNameMapping;
  changed: boolean;
} {
  const toOriginal = new Map<string, { namespace: string; name: string }>();
  const toFlat = new Map<string, string>();
  const mapping: ToolNameMapping = { toOriginal, toFlat };

  if (!Array.isArray(tools) || tools.length === 0) {
    return { tools, mapping, changed: false };
  }

  // Reserve top-level function names first so flattened namespace tools never
  // collide with a top-level tool that appears later in the array.
  const reservedTopLevelNames = new Set<string>();
  for (const tool of tools) {
    if (isFunctionTool(tool)) {
      reservedTopLevelNames.add(tool.name);
    }
  }

  const seenNames = new Set<string>();
  const out: unknown[] = [];
  let changed = false;
  let flattenedFunctionCount = 0;

  for (const tool of tools) {
    if (!tool || typeof tool !== "object") {
      out.push(tool);
      continue;
    }

    const typed = tool as {
      type?: unknown;
      name?: unknown;
      description?: unknown;
      tools?: unknown;
    };

    if (typed.type === "tool_search") {
      changed = true;
      continue;
    }

    if (typed.type === "namespace") {
      changed = true;
      const namespace =
        typeof typed.name === "string" && typed.name.trim().length > 0
          ? typed.name.trim()
          : "";
      if (!Array.isArray(typed.tools)) continue;

      for (const child of typed.tools) {
        if (!isFunctionTool(child)) {
          // Non-function children inside a namespace (if any) cannot be mapped
          // to top-level function declarations on ChatCompletions / non-OpenAI
          // endpoints; skip them rather than forwarding an unsupported shape.
          continue;
        }

        const { defer_loading: _deferLoading, ...rest } = child;

        if (!namespace) {
          // Nameless namespace group: respect reserved top-level tools and
          // strip `defer_loading` just like named namespace children.
          if (reservedTopLevelNames.has(child.name) || seenNames.has(child.name)) {
            continue;
          }
          seenNames.add(child.name);
          flattenedFunctionCount++;
          out.push(rest);
          continue;
        }

        const key = namespaceKey(namespace, child.name);
        if (toFlat.has(key)) continue;

        const flatName = allocateFlatName(
          namespace,
          child.name,
          reservedTopLevelNames,
          seenNames,
        );
        seenNames.add(flatName);
        toFlat.set(key, flatName);
        toOriginal.set(flatName, { namespace, name: child.name });
        flattenedFunctionCount++;

        out.push({
          ...rest,
          name: flatName,
        });
      }
      continue;
    }

    if (isFunctionTool(tool)) {
      if (seenNames.has(tool.name)) {
        changed = true;
        continue;
      }
      seenNames.add(tool.name);
      flattenedFunctionCount++;
      out.push(tool);
      continue;
    }

    out.push(tool);
  }

  if (
    flattenedFunctionCount > HIGH_TOOL_COUNT_WARNING_THRESHOLD &&
    flattenedFunctionCount !== lastWarnedHighToolCount
  ) {
    lastWarnedHighToolCount = flattenedFunctionCount;
    console.warn(
      `[Codex Tools] Flattened tool list contains ${flattenedFunctionCount} functions (above ${HIGH_TOOL_COUNT_WARNING_THRESHOLD}); some upstream providers may reject requests with >${HIGH_TOOL_COUNT_WARNING_THRESHOLD} tools.`,
    );
  }

  return { tools: out, mapping, changed };
}

/**
 * Convert OpenAI Responses-API tool definitions to the OpenAI
 * ChatCompletions tool shape that Copilot accepts, returning both the
 * converted tool list and a reversible namespace mapping for restoring
 * namespaced `function_call` items returned by the model.
 *
 * Responses `type: "namespace"` groups (used by Codex for MCP servers like
 * `mcp__agent_channel` and subagent tools like `multi_agent_v1`) are
 * flattened into unique `type: "function"` tools. Built-in Responses tools
 * like `web_search` / `tool_search` are silently dropped.
 */
export function convertResponsesToolsToOpenAIWithMapping(
  tools?: ResponsesTool[],
  model?: string,
): { tools: CopilotTool[] | undefined; mapping: ToolNameMapping } {
  const { tools: flattened, mapping } = flattenResponsesTools(tools);
  if (!flattened || flattened.length === 0) {
    return { tools: undefined, mapping };
  }

  // `flattenResponsesTools` has already de-duplicated all function names.
  const out: CopilotTool[] = [];
  const isGemini = model !== undefined && /^(google\/)?gemini-/i.test(model);
  for (const tool of flattened) {
    if (!isFunctionTool(tool)) continue;
    const parameters = tool.parameters ?? { type: "object", properties: {} };
    out.push({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description ?? "",
        parameters: isGemini ? normalizeGeminiToolSchema(parameters) : parameters,
      },
    });
  }
  return {
    tools: out.length > 0 ? out : undefined,
    mapping,
  };
}

/**
 * Convert Responses `tool_choice` to the ChatCompletions form.
 * Responses "auto" | "none" | "required" map 1:1; the named-function form
 * `{type:"function", name, namespace?}` becomes `{type:"function", function:{name}}`
 * using the flattened name when `namespace` is present.
 */
export function convertResponsesToolChoiceToOpenAI(
  toolChoice?: ResponsesToolChoice,
  mapping?: ToolNameMapping,
): string | { type: string; function?: { name: string } } | undefined {
  if (toolChoice === undefined) return undefined;

  if (typeof toolChoice === "string") {
    switch (toolChoice) {
      case "auto":
      case "none":
      case "required":
        return toolChoice;
      default:
        return undefined;
    }
  }

  if (toolChoice && toolChoice.type === "function" && toolChoice.name) {
    const name = resolveFlatToolName(
      toolChoice.name,
      toolChoice.namespace,
      mapping,
    );
    return {
      type: "function",
      function: { name },
    };
  }

  return undefined;
}
