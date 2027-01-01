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

  it("keeps proactive compression strictly per-image so adding later screenshots never re-encodes cached earlier images", () => {
    const medPng = (ch: string) => `data:image/png;base64,${ch.repeat(700_000)}`;
    const bigPng = `data:image/png;base64,${"Z".repeat(1_500_000)}`;
    const targets: number[] = [];
    const compressor = vi.fn((_url: string, target: number) => {
      targets.push(target);
      return `data:image/jpeg;base64,${"J".repeat(400_000)}`;
    });

    // 5 medium images (total 3.5 MB > half of 4.5 MB): none exceeds 1 MB threshold,
    // so proactive pass must NOT touch earlier cached images.
    const fiveMedium = {
      model: "gemini-4-neon",
      input: ["A", "B", "C", "D", "E"].map((ch) => ({
        role: "user",
        content: [{ type: "input_image", image_url: medPng(ch) }],
      })),
    };
    expect(compressLargeInlineImages(fiveMedium, { compressor })).toBeNull();
    expect(compressor).not.toHaveBeenCalled();

    // Turn 1 with 1 big image vs Turn 5 with 1 big + 4 medium images:
    // the big image must receive the EXACT same target budget so its bytes stay cache-identical.
    const turn1 = {
      model: "gpt-6.2-sol",
      input: [{ role: "user", content: [{ type: "input_image", image_url: bigPng }] }],
    };
    const turn5 = {
      model: "gpt-6.2-sol",
      input: [
        { role: "user", content: [{ type: "input_image", image_url: bigPng }] },
        ...["A", "B", "C", "D"].map((ch) => ({
          role: "user",
          content: [{ type: "input_image", image_url: medPng(ch) }],
        })),
      ],
    };
    const r1 = compressLargeInlineImages(turn1, { compressor });
    const r5 = compressLargeInlineImages(turn5, { compressor });
    expect(r1?.compressedCount).toBe(1);
    expect(r5?.compressedCount).toBe(1);
    expect(targets).toHaveLength(2);
    expect(targets[0]).toBe(targets[1]);

    // Explicit 413 retry (`force: true`) still tightens budget across all images.
    const forced = compressLargeInlineImages(fiveMedium, { force: true, compressor });
    expect(forced?.compressedCount).toBe(5);
  });
});
