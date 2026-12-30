import {
  compressInlineImageDataUrl,
  DEFAULT_INLINE_IMAGE_COMPRESS_THRESHOLD_BYTES,
  DEFAULT_INLINE_IMAGE_TARGET_BYTES,
  type InlineImageCompressor,
} from "./inline-image-compressor";

/** Request-local recovery for history issued to another connection or upstream provider. */
export function isHistoryOwnershipError(status: number, text: string): boolean {
  if (status !== 400 && status !== 401) return false;
  try {
    const parsed = JSON.parse(text);
    const code = typeof parsed?.error?.code === "string"
      ? parsed.error.code
      : "";
    const message = typeof parsed?.error?.message === "string"
      ? parsed.error.message
      : "";
    if (status === 400 && code === "invalid_encrypted_content") {
      return true;
    }
    return (
      message === "input item does not belong to this connection" ||
      message === "input item ID does not belong to this connection"
    );
  } catch {
    return false;
  }
}

interface HistoryRecovery {
  body: Record<string, unknown>;
  removedIds: number;
  removedReasoning: number;
}

const COMPACTION_ITEM_TYPES = new Set([
  "compaction",
  "compaction_summary",
  "context_compaction",
]);

/**
 * Detect whether a Responses `input` history contains an opaque encrypted
 * compaction item that cannot be decrypted by a different upstream provider
 * or translated to ChatCompletions.
 */
export function hasEncryptedCompactionItem(input: unknown): boolean {
  if (!Array.isArray(input)) return false;
  for (const item of input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.type === "string" &&
      COMPACTION_ITEM_TYPES.has(record.type) &&
      typeof record.encrypted_content === "string" &&
      record.encrypted_content.trim().length > 0
    ) {
      return true;
    }
  }
  return false;
}

const OPTIONAL_ID_TYPES = new Set([
  "message",
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
  "compaction",
  "compaction_summary",
  "context_compaction",
]);

/**
 * Rebuild only the transport state that can be discarded without removing
 * conversation text or tool results. The caller's saved history is never edited.
 *
 * Reasoning ciphertext can itself be connection-bound, even without an item ID.
 * Compaction and other encrypted content may be the only remaining copy of
 * earlier context, so they must survive this retry. An item_reference also needs
 * its ID: it has no inline content from which we could reconstruct the item.
 */
export function prepareHistoryRecovery(body: unknown): HistoryRecovery | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const request = body as Record<string, unknown>;
  if (!Array.isArray(request.input)) return null;

  let removedIds = 0;
  let removedReasoning = 0;
  const input: unknown[] = [];
  for (const item of request.input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      input.push(item);
      continue;
    }
    const record = item as Record<string, unknown>;
    if (record.type === "reasoning") {
      removedReasoning++;
      continue;
    }
    // ItemReference.type can be omitted, and IDs on other item types can
    // participate in links (for example MCP approval_request_id). Only strip
    // known optional IDs, not every object that happens to have an `id` field.
    const inlineMessage = record.type === undefined &&
      typeof record.role === "string" && Object.hasOwn(record, "content");
    const optionalId = inlineMessage ||
      (typeof record.type === "string" && OPTIONAL_ID_TYPES.has(record.type));
    if (optionalId && Object.hasOwn(record, "id")) {
      const { id: _id, ...replayable } = record;
      input.push(replayable);
      removedIds++;
    } else {
      input.push(item);
    }
  }

  if (removedIds === 0 && removedReasoning === 0) return null;
  return { body: { ...request, input }, removedIds, removedReasoning };
}

/**
 * Default upper bound for serialized request size before pruning older inline
 * images (`data:image/...;base64,...`). Copilot's upstream gateway rejects
 * bodies above ~6-7 MB with HTTP 413 Request Entity Too Large — even when the
 * model's token count is far below its context window (e.g. a few `view_image`
 * calls). Keeping total payload under 4.5 MB leaves headroom for headers and
 * JSON expansion during ChatCompletions conversion while preserving recent
 * images.
 */
export const DEFAULT_MAX_REQUEST_BYTES_WITH_IMAGES = 4_500_000;

export interface ImageCompressResult<T> {
  request: T;
  compressedCount: number;
  savedBytes: number;
}

export interface ImagePruneResult<T> {
  request: T;
  omittedCount: number;
  savedBytes: number;
}

interface InlineImageRef {
  itemIndex: number;
  field: "content" | "output";
  partIndex: number;
  size: number;
  url: string;
}

function getInlineImageUrl(part: unknown): string {
  if (!part || typeof part !== "object" || Array.isArray(part)) return "";
  const record = part as Record<string, unknown>;
  if (record.type !== "input_image" && record.type !== "image_url") return "";
  const raw = record.image_url;
  const url =
    typeof raw === "string"
      ? raw
      : raw && typeof raw === "object" && !Array.isArray(raw) && typeof (raw as { url?: unknown }).url === "string"
        ? (raw as { url: string }).url
        : "";
  return url.startsWith("data:") ? url : "";
}

function replaceInlineImageUrl(part: unknown, newUrl: string): unknown {
  if (!part || typeof part !== "object" || Array.isArray(part)) return part;
  const record = part as Record<string, unknown>;
  const raw = record.image_url;
  if (typeof raw === "string") {
    return { ...record, image_url: newUrl };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { ...record, image_url: { ...(raw as Record<string, unknown>), url: newUrl } };
  }
  return part;
}

function collectInlineImageRefs(input: unknown[]): {
  refs: InlineImageRef[];
  totalImageBytes: number;
} {
  const refs: InlineImageRef[] = [];
  let totalImageBytes = 0;

  for (let i = 0; i < input.length; i++) {
    const item = input[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    for (const field of ["content", "output"] as const) {
      const parts = record[field];
      if (!Array.isArray(parts)) continue;
      for (let j = 0; j < parts.length; j++) {
        const url = getInlineImageUrl(parts[j]);
        if (url.length > 0) {
          refs.push({ itemIndex: i, field, partIndex: j, size: url.length, url });
          totalImageBytes += url.length;
        }
      }
    }
  }

  return { refs, totalImageBytes };
}

/**
 * Re-encode oversized inline `data:image/...;base64,...` parts (e.g. a single
 * 5-6 MB high-DPI PNG screenshot pasted by the user or returned by `view_image`)
 * into compact JPEG data URLs so the model can still see the image without
 * hitting Copilot's upstream HTTP 413 payload limit or having the image dropped
 * by `pruneOldInlineImages`.
 *
 * The caller's saved thread history is never mutated; only the outgoing copy
 * replaces oversized image URLs.
 */
export function compressLargeInlineImages<T extends { input?: unknown }>(
  request: T,
  options?: {
    thresholdBytes?: number;
    targetMaxBytes?: number;
    maxRequestBytes?: number;
    force?: boolean;
    compressor?: InlineImageCompressor;
  },
): ImageCompressResult<T> | null {
  if (!request || typeof request !== "object" || !Array.isArray(request.input)) {
    return null;
  }

  const thresholdBytes =
    options?.thresholdBytes ?? DEFAULT_INLINE_IMAGE_COMPRESS_THRESHOLD_BYTES;
  const targetMaxBytes =
    options?.targetMaxBytes ?? DEFAULT_INLINE_IMAGE_TARGET_BYTES;
  const maxRequestBytes =
    options?.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES_WITH_IMAGES;
  const force = options?.force === true;
  const compress = options?.compressor ?? compressInlineImageDataUrl;

  const { refs, totalImageBytes } = collectInlineImageRefs(request.input);
  if (refs.length === 0) return null;

  const hasSingleLargeImage = refs.some((r) => r.size > thresholdBytes);
  const requestMayExceedBudget = totalImageBytes > maxRequestBytes / 2;
  if (!force && !hasSingleLargeImage && !requestMayExceedBudget) {
    return null;
  }

  // When multiple images collectively approach the request budget (or on a 413
  // retry), pick a tighter per-image target so the whole set can fit.
  const perImageBudget = force
    ? Math.max(250_000, Math.min(targetMaxBytes, Math.floor(maxRequestBytes / Math.max(refs.length, 1) / 2)))
    : Math.max(
        350_000,
        Math.min(
          targetMaxBytes,
          refs.length > 1
            ? Math.floor((maxRequestBytes * 0.75) / refs.length)
            : targetMaxBytes,
        ),
      );

  const replacements = new Map<string, string>();
  let savedBytes = 0;

  for (const ref of refs) {
    if (!force && ref.size <= thresholdBytes && !requestMayExceedBudget) {
      continue;
    }
    if (!force && ref.size <= perImageBudget && ref.size <= thresholdBytes) {
      continue;
    }
    const target = Math.min(perImageBudget, Math.max(100_000, ref.size - 1));
    const compressed = compress(ref.url, target);
    if (compressed && compressed.length < ref.size) {
      replacements.set(`${ref.itemIndex}:${ref.field}:${ref.partIndex}`, compressed);
      savedBytes += ref.size - compressed.length;
    }
  }

  if (replacements.size === 0) return null;

  const newInput = request.input.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    let itemChanged = false;
    let updated: Record<string, unknown> = record;

    for (const field of ["content", "output"] as const) {
      const parts = record[field];
      if (!Array.isArray(parts)) continue;
      let partsChanged = false;
      const newParts = parts.map((part, j) => {
        const replacement = replacements.get(`${i}:${field}:${j}`);
        if (replacement === undefined) return part;
        partsChanged = true;
        return replaceInlineImageUrl(part, replacement);
      });
      if (partsChanged) {
        if (!itemChanged) {
          updated = { ...record };
          itemChanged = true;
        }
        updated[field] = newParts;
      }
    }

    return updated;
  });

  return {
    request: { ...request, input: newInput },
    compressedCount: replacements.size,
    savedBytes,
  };
}

/**
 * Strip oldest inline data-URL images from a Responses `input` array until the
 * estimated serialized payload fits within `maxBytes` (or, when `dropAll` is
 * true, strip every inline image for a last-resort 413 retry).
 *
 * The caller's saved thread history is never mutated; only the outgoing
 * upstream request copy replaces omitted image parts with a short text note.
 */
export function pruneOldInlineImages<T extends { input?: unknown }>(
  request: T,
  options?: { maxBytes?: number; dropAll?: boolean },
): ImagePruneResult<T> | null {
  if (!request || typeof request !== "object" || !Array.isArray(request.input)) {
    return null;
  }

  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_REQUEST_BYTES_WITH_IMAGES;
  const dropAll = options?.dropAll === true;

  const { refs, totalImageBytes } = collectInlineImageRefs(request.input);
  if (refs.length === 0) return null;

  // Fast path: if we're not forcing a drop and even the full JSON length is
  // comfortably below the budget, avoid mutating anything.
  let excessBytes = 0;
  if (!dropAll) {
    // Only compute full JSON length when inline images could plausibly push
    // the request over budget.
    const serializedLength =
      totalImageBytes > maxBytes / 2 ? JSON.stringify(request).length : 0;
    if (serializedLength <= maxBytes) {
      return null;
    }
    excessBytes = serializedLength - maxBytes;
  }

  // Drop oldest inline images first, preserving the most recent ones whenever
  // possible. If even the newest images alone exceed `maxBytes`, we keep
  // dropping until under budget (or all inline images are omitted).
  const toOmit = new Map<string, number>();
  let savedBytes = 0;
  for (const ref of refs) {
    if (!dropAll && savedBytes >= excessBytes) break;
    toOmit.set(`${ref.itemIndex}:${ref.field}:${ref.partIndex}`, ref.size);
    savedBytes += ref.size;
  }

  if (toOmit.size === 0) return null;

  const newInput = request.input.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    let itemChanged = false;
    let updated: Record<string, unknown> = record;

    for (const field of ["content", "output"] as const) {
      const parts = record[field];
      if (!Array.isArray(parts)) continue;
      let partsChanged = false;
      const newParts = parts.map((part, j) => {
        if (!toOmit.has(`${i}:${field}:${j}`)) return part;
        partsChanged = true;
        return {
          type: "input_text",
          text: "[Earlier image omitted to stay within upstream request size limit]",
        };
      });
      if (partsChanged) {
        if (!itemChanged) {
          updated = { ...record };
          itemChanged = true;
        }
        updated[field] = newParts;
      }
    }

    return updated;
  });

  return {
    request: { ...request, input: newInput },
    omittedCount: toOmit.size,
    savedBytes,
  };
}
