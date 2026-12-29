import { createRequire } from "node:module";
import { createHash } from "node:crypto";

/**
 * Minimal subset of Electron's `nativeImage` API needed for compressing
 * oversized inline data-URL images. Loaded lazily via `process.versions.electron`
 * so unit tests running in plain Node/Vitest work without Electron installed,
 * and callers can also inject a custom compressor for deterministic testing.
 */
interface NativeImageInstance {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width?: number; height?: number; quality?: "good" | "better" | "best" }): NativeImageInstance;
  toJPEG(quality: number): Buffer;
}

interface NativeImageLike {
  createFromBuffer(buffer: Buffer): NativeImageInstance;
}

export type InlineImageCompressor = (
  dataUrl: string,
  targetMaxDataUrlBytes: number,
) => string | null;

/**
 * Inline images larger than this data-URL length (~1 MB, ~750 KB raw) are
 * proactively re-encoded to JPEG (and downscaled if needed) so even a single
 * high-DPI PNG screenshot (5-10 MB base64) fits comfortably under Copilot's
 * ~6 MB upstream request body limit while remaining clearly readable.
 */
export const DEFAULT_INLINE_IMAGE_COMPRESS_THRESHOLD_BYTES = 1_000_000;

/**
 * Target upper bound for a single compressed inline image data URL (~1.2 MB,
 * ~900 KB raw JPEG). Leaves room for several recent screenshots plus tool
 * schemas and conversation history under the 4.5 MB request budget.
 */
export const DEFAULT_INLINE_IMAGE_TARGET_BYTES = 1_200_000;

const DATA_IMAGE_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/;
const JPEG_DATA_PREFIX = "data:image/jpeg;base64,";

/**
 * Progressive (maxDimension, jpegQuality) ladder. Starts with full resolution
 * JPEG at good quality so sharp UI text is preserved whenever JPEG alone
 * solves the PNG bloat, then steps down resolution/quality only as needed.
 */
const COMPRESSION_STEPS: ReadonlyArray<{ maxDim: number | null; quality: number }> = [
  { maxDim: null, quality: 82 },
  { maxDim: 1920, quality: 80 },
  { maxDim: 1600, quality: 75 },
  { maxDim: 1280, quality: 70 },
  { maxDim: 1024, quality: 62 },
  { maxDim: 800, quality: 55 },
];

const MAX_CACHE_ENTRIES = 64;
const compressedCache = new Map<string, string | null>();

let cachedNativeImage: NativeImageLike | null | undefined;


function loadElectronNativeImage(): NativeImageLike | null {
  if (cachedNativeImage !== undefined) return cachedNativeImage;
  if (!process.versions?.electron) {
    cachedNativeImage = null;
    return null;
  }
  try {
    // Use indirect require / createRequire so Vite does not statically fail
    // and Vitest in plain Node works without Electron installed, while
    // Electron's CJS main bundle resolves built-in "electron" reliably.
    const moduleName = "electron";
    if (typeof require === "function") {
      const mod = require(moduleName) as { nativeImage?: NativeImageLike };
      cachedNativeImage = mod?.nativeImage ?? null;
      return cachedNativeImage;
    }
    const req = createRequire(import.meta.url);
    const mod = req(moduleName) as { nativeImage?: NativeImageLike };
    cachedNativeImage = mod?.nativeImage ?? null;
  } catch {
    cachedNativeImage = null;
  }
  return cachedNativeImage;
}

function getCacheKey(dataUrl: string, targetMaxBytes: number): string {
  const digest = createHash("sha1").update(dataUrl).digest("hex");
  return `${digest}:${targetMaxBytes}`;
}

function setCachedResult(key: string, value: string | null): void {
  if (compressedCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = compressedCache.keys().next().value;
    if (oldestKey !== undefined) compressedCache.delete(oldestKey);
  }
  compressedCache.set(key, value);
}

/**
 * Compress a single `data:image/...;base64,...` data URL using Electron's
 * `nativeImage` (JPEG re-encoding + progressive downscaling).
 *
 * Returns a smaller `data:image/jpeg;base64,...` URL, or `null` if compression
 * is unavailable, decoding fails, or no step produces a smaller payload.
 */
export function compressInlineImageDataUrl(
  dataUrl: string,
  targetMaxDataUrlBytes: number = DEFAULT_INLINE_IMAGE_TARGET_BYTES,
  nativeImageOverride?: NativeImageLike | null,
): string | null {
  const match = DATA_IMAGE_RE.exec(dataUrl);
  if (!match) return null;

  const useCache = nativeImageOverride === undefined;
  const cacheKey = useCache ? getCacheKey(dataUrl, targetMaxDataUrlBytes) : "";
  if (useCache && compressedCache.has(cacheKey)) {
    return compressedCache.get(cacheKey) ?? null;
  }

  const nativeImg =
    nativeImageOverride !== undefined ? nativeImageOverride : loadElectronNativeImage();
  if (!nativeImg) return null;

  let result: string | null = null;
  try {
    const rawBuffer = Buffer.from(match[2], "base64");
    const decoded = nativeImg.createFromBuffer(rawBuffer);
    if (!decoded || decoded.isEmpty()) {
      if (useCache) setCachedResult(cacheKey, null);
      return null;
    }

    const { width, height } = decoded.getSize();
    if (width <= 0 || height <= 0) {
      if (useCache) setCachedResult(cacheKey, null);
      return null;
    }

    let bestCandidate: string | null = null;
    const maxRawBytes = Math.max(
      16_384,
      Math.floor(((targetMaxDataUrlBytes - JPEG_DATA_PREFIX.length) * 3) / 4),
    );

    for (const step of COMPRESSION_STEPS) {
      let current = decoded;
      if (step.maxDim !== null && Math.max(width, height) > step.maxDim) {
        if (width >= height) {
          current = decoded.resize({ width: step.maxDim, quality: "good" });
        } else {
          current = decoded.resize({ height: step.maxDim, quality: "good" });
        }
      }
      const jpegBuf = current.toJPEG(step.quality);
      if (!jpegBuf || jpegBuf.length === 0) continue;

      const candidate = JPEG_DATA_PREFIX + jpegBuf.toString("base64");
      if (candidate.length < dataUrl.length) {
        if (!bestCandidate || candidate.length < bestCandidate.length) {
          bestCandidate = candidate;
        }
      }
      if (jpegBuf.length <= maxRawBytes && candidate.length <= targetMaxDataUrlBytes) {
        result = candidate;
        break;
      }
    }

    if (!result && bestCandidate) {
      result = bestCandidate;
    }
  } catch {
    result = null;
  }

  if (useCache) setCachedResult(cacheKey, result);
  return result;
}
