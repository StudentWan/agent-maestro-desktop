import {
  compressInlineImageDataUrl,
  DEFAULT_INLINE_IMAGE_COMPRESS_THRESHOLD_BYTES,
  DEFAULT_INLINE_IMAGE_TARGET_BYTES,
  type InlineImageCompressor,
} from "./inline-image-compressor";

const ENCRYPTED_CONTENT_VERIFICATION_RE =
  /encrypted content.*could not be (?:verified|decrypted)/i;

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
    if (status === 400 && ENCRYPTED_CONTENT_VERIFICATION_RE.test(message)) {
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

export interface HistoryRecovery {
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
 * bodies above ~6-7 MB with HTTP 413 Request Entity Too Large.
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

function collectInlineImageRefs(
  items: unknown[],
  fields: ReadonlyArray<"content" | "output">,
): {
  refs: InlineImageRef[];
  totalImageBytes: number;
} {
  const refs: InlineImageRef[] = [];
  let totalImageBytes = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    for (const field of fields) {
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

function compressInlineImagesInList(
  items: unknown[],
  fields: ReadonlyArray<"content" | "output">,
  options?: {
    thresholdBytes?: number;
    targetMaxBytes?: number;
    maxRequestBytes?: number;
    force?: boolean;
    compressor?: InlineImageCompressor;
  },
): { items: unknown[]; compressedCount: number; savedBytes: number } | null {
  const thresholdBytes =
    options?.thresholdBytes ?? DEFAULT_INLINE_IMAGE_COMPRESS_THRESHOLD_BYTES;
  const targetMaxBytes =
    options?.targetMaxBytes ?? DEFAULT_INLINE_IMAGE_TARGET_BYTES;
  const maxRequestBytes =
    options?.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES_WITH_IMAGES;
  const force = options?.force === true;
  const compress = options?.compressor ?? compressInlineImageDataUrl;

  const { refs, totalImageBytes } = collectInlineImageRefs(items, fields);
  if (refs.length === 0) return null;

  const hasSingleLargeImage = refs.some((r) => r.size > thresholdBytes);
  const requestMayExceedBudget = totalImageBytes > maxRequestBytes / 2;
  if (!force && !hasSingleLargeImage && !requestMayExceedBudget) {
    return null;
  }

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

  const newItems = items.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    let itemChanged = false;
    let updated: Record<string, unknown> = record;

    for (const field of fields) {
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

  return { items: newItems, compressedCount: replacements.size, savedBytes };
}

function pruneInlineImagesInList(
  request: unknown,
  items: unknown[],
  fields: ReadonlyArray<"content" | "output">,
  placeholderType: "input_text" | "text",
  options?: { maxBytes?: number; dropAll?: boolean },
): { items: unknown[]; omittedCount: number; savedBytes: number } | null {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_REQUEST_BYTES_WITH_IMAGES;
  const dropAll = options?.dropAll === true;

  const { refs, totalImageBytes } = collectInlineImageRefs(items, fields);
  if (refs.length === 0) return null;

  let excessBytes = 0;
  if (!dropAll) {
    const serializedLength =
      totalImageBytes > maxBytes / 2 ? JSON.stringify(request).length : 0;
    if (serializedLength <= maxBytes) {
      return null;
    }
    excessBytes = serializedLength - maxBytes;
  }

  const toOmit = new Map<string, number>();
  let savedBytes = 0;
  for (const ref of refs) {
    if (!dropAll && savedBytes >= excessBytes) break;
    toOmit.set(`${ref.itemIndex}:${ref.field}:${ref.partIndex}`, ref.size);
    savedBytes += ref.size;
  }

  if (toOmit.size === 0) return null;

  const newItems = items.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    let itemChanged = false;
    let updated: Record<string, unknown> = record;

    for (const field of fields) {
      const parts = record[field];
      if (!Array.isArray(parts)) continue;
      let partsChanged = false;
      const newParts = parts.map((part, j) => {
        if (!toOmit.has(`${i}:${field}:${j}`)) return part;
        partsChanged = true;
        return {
          type: placeholderType,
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

  return { items: newItems, omittedCount: toOmit.size, savedBytes };
}

/**
 * Re-encode oversized inline `data:image/...;base64,...` parts in a Responses
 * `input` array into compact JPEG data URLs so requests stay below Copilot's
 * upstream HTTP 413 payload limit.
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
  const result = compressInlineImagesInList(
    request.input,
    ["content", "output"],
    options,
  );
  if (!result) return null;
  return {
    request: { ...request, input: result.items },
    compressedCount: result.compressedCount,
    savedBytes: result.savedBytes,
  };
}

/**
 * Strip oldest inline data-URL images from a Responses `input` array until the
 * estimated serialized payload fits within `maxBytes` (or drop all on `dropAll`).
 */
export function pruneOldInlineImages<T extends { input?: unknown }>(
  request: T,
  options?: { maxBytes?: number; dropAll?: boolean },
): ImagePruneResult<T> | null {
  if (!request || typeof request !== "object" || !Array.isArray(request.input)) {
    return null;
  }
  const result = pruneInlineImagesInList(
    request,
    request.input,
    ["content", "output"],
    "input_text",
    options,
  );
  if (!result) return null;
  return {
    request: { ...request, input: result.items },
    omittedCount: result.omittedCount,
    savedBytes: result.savedBytes,
  };
}

/**
 * Re-encode oversized inline `data:image/...;base64,...` parts in an OpenAI
 * ChatCompletions `messages` array into compact JPEG data URLs.
 */
export function compressLargeChatInlineImages<T extends { messages?: unknown }>(
  request: T,
  options?: {
    thresholdBytes?: number;
    targetMaxBytes?: number;
    maxRequestBytes?: number;
    force?: boolean;
    compressor?: InlineImageCompressor;
  },
): ImageCompressResult<T> | null {
  if (!request || typeof request !== "object" || !Array.isArray(request.messages)) {
    return null;
  }
  const result = compressInlineImagesInList(
    request.messages,
    ["content"],
    options,
  );
  if (!result) return null;
  return {
    request: { ...request, messages: result.items },
    compressedCount: result.compressedCount,
    savedBytes: result.savedBytes,
  };
}

/**
 * Strip oldest inline data-URL images from an OpenAI ChatCompletions `messages`
 * array until the estimated serialized payload fits within `maxBytes` (using
 * ChatCompletions `{ type: "text", ... }` placeholders).
 */
export function pruneOldChatInlineImages<T extends { messages?: unknown }>(
  request: T,
  options?: { maxBytes?: number; dropAll?: boolean },
): ImagePruneResult<T> | null {
  if (!request || typeof request !== "object" || !Array.isArray(request.messages)) {
    return null;
  }
  const result = pruneInlineImagesInList(
    request,
    request.messages,
    ["content"],
    "text",
    options,
  );
  if (!result) return null;
  return {
    request: { ...request, messages: result.items },
    omittedCount: result.omittedCount,
    savedBytes: result.savedBytes,
  };
}
