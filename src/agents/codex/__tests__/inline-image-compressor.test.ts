import { describe, expect, it, vi } from "vitest";
import { compressInlineImageDataUrl } from "../inline-image-compressor";
import { compressLargeInlineImages } from "../responses-history";

describe("inline-image-compressor", () => {
  it("re-encodes an oversized PNG data URL into a smaller JPEG and stops once under target", () => {
    const resizeCalls: Array<{ width?: number; height?: number }> = [];
    const jpegQualities: number[] = [];

    const makeMockImage = (width: number, height: number) => ({
      isEmpty: () => false,
      getSize: () => ({ width, height }),
      resize: (opts: { width?: number; height?: number }) => {
        resizeCalls.push(opts);
        const w = opts.width ?? Math.round((width * (opts.height ?? height)) / height);
        const h = opts.height ?? Math.round((height * (opts.width ?? width)) / width);
        return makeMockImage(w, h);
      },
      toJPEG: (quality: number) => {
        jpegQualities.push(quality);
        // Simulate full-res JPEG being 1.5MB raw (over 1MB target), 1920px being 400KB raw (under target)
        const bytes = width > 2000 ? 1_500_000 : 400_000;
        return Buffer.alloc(bytes, 0xff);
      },
    });

    const mockNativeImage = {
      createFromBuffer: vi.fn().mockReturnValue(makeMockImage(2478, 1462)),
    };

    const bigPng = "data:image/png;base64," + "A".repeat(5_800_000);
    const result = compressInlineImageDataUrl(bigPng, 1_200_000, mockNativeImage);

    expect(result).not.toBeNull();
    expect(result!.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(result!.length).toBeLessThanOrEqual(1_200_000);
    expect(jpegQualities).toEqual([82, 80]);
    expect(resizeCalls).toEqual([{ width: 1920, quality: "good" }]);
  });

  it("returns null for non-image data URLs or empty decoded images", () => {
    const mockNativeImage = {
      createFromBuffer: vi.fn().mockReturnValue({
        isEmpty: () => true,
        getSize: () => ({ width: 0, height: 0 }),
        resize: vi.fn(),
        toJPEG: vi.fn(),
      }),
    };

    expect(compressInlineImageDataUrl("https://example.com/a.png", 1_000_000, mockNativeImage)).toBeNull();
    expect(compressInlineImageDataUrl("data:image/png;base64,AAAA", 1_000_000, mockNativeImage)).toBeNull();
  });

  it("compresses single oversized inline image in Responses input without mutating original request", () => {
    const hugePng = "data:image/png;base64," + "A".repeat(5_800_000);
    const compactJpg = "data:image/jpeg;base64," + "B".repeat(450_000);
    const compressor = vi.fn().mockReturnValue(compactJpg);

    const req = {
      model: "gemini-4-neon",
      input: [
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "Analyze this wallpaper screenshot" },
            { type: "input_image", image_url: hugePng },
          ],
        },
      ],
    };

    const res = compressLargeInlineImages(req, { compressor });
    expect(res).not.toBeNull();
    expect(res!.compressedCount).toBe(1);
    expect(res!.savedBytes).toBe(hugePng.length - compactJpg.length);
    // Original request stays untouched
    expect((req.input[0].content[1] as { image_url: string }).image_url).toBe(hugePng);
    // Outgoing copy uses compressed JPEG
    const outContent = (res!.request.input[0] as { content: Array<{ image_url?: string }> }).content;
    expect(outContent[1].image_url).toBe(compactJpg);
  });
});
