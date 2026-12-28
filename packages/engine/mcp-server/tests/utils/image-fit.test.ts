import { describe, it, expect } from "vitest";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import {
  MAX_INLINE_IMAGE_BYTES,
  MAX_LONG_EDGE,
  MAX_VISUAL_TOKENS,
  TOKEN_PATCH,
  checkCrop,
  encodeUnderCap,
  fitToLimits,
  headerSize,
  padCrop,
  regionBox,
  shapeImage,
} from "../../src/utils/image-fit.js";

const tokens = (w: number, h: number) => Math.ceil(w / TOKEN_PATCH) * Math.ceil(h / TOKEN_PATCH);

/** Random pixels: the worst case for JPEG size. A fixed seed keeps the bytes stable. */
function noise(w: number, h: number): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  let seed = 12345;
  for (let i = 0; i < data.length; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    data[i] = i % 4 === 3 ? 255 : seed >>> 24;
  }
  return data;
}

describe("fitToLimits", () => {
  it("fits the measured census page within both limits, as large as they allow", () => {
    const { width, height } = fitToLimits(4302, 4556);
    expect(Math.max(width, height)).toBeLessThanOrEqual(MAX_LONG_EDGE);
    expect(tokens(width, height)).toBeLessThanOrEqual(MAX_VISUAL_TOKENS);
    expect(tokens(width, height)).toBeGreaterThan(MAX_VISUAL_TOKENS * 0.97);
    expect(width / height).toBeCloseTo(4302 / 4556, 2);
  });

  it("stops at the long-edge limit for a wide strip", () => {
    expect(fitToLimits(4000, 400)).toEqual({ width: 2576, height: 257 });
  });

  it("never enlarges", () => {
    expect(fitToLimits(100, 100)).toEqual({ width: 100, height: 100 });
  });
});

describe("crops", () => {
  it("widens a crop by 5% of its own size on each side", () => {
    const r = padCrop({ left: 0.2, top: 0.5, right: 0.6, bottom: 0.7 });
    expect(r.left).toBeCloseTo(0.18);
    expect(r.right).toBeCloseTo(0.62);
    expect(r.top).toBeCloseTo(0.49);
    expect(r.bottom).toBeCloseTo(0.71);
  });

  it("clamps the widened crop to the page", () => {
    expect(padCrop({ left: 0, top: 0, right: 1, bottom: 1 })).toEqual({ left: 0, top: 0, right: 1, bottom: 1 });
  });

  it("maps fractions to whole pixels, never empty", () => {
    expect(regionBox({ left: 0.25, top: 0.5, right: 0.75, bottom: 1 }, 400, 200)).toEqual({ x0: 100, y0: 100, x1: 300, y1: 200 });
    expect(regionBox({ left: 0.5, top: 0.5, right: 0.5001, bottom: 0.5001 }, 10, 10)).toEqual({ x0: 5, y0: 5, x1: 6, y1: 6 });
  });

  it.each([
    [null],
    [{ left: 0, top: 0, right: 0, bottom: 1 }],
    [{ left: 0, top: 0.5, right: 1, bottom: 0.4 }],
    [{ left: -0.1, top: 0, right: 1, bottom: 1 }],
    [{ left: 0, top: 0, right: 1, bottom: Number.NaN }],
  ])("refuses %j", (crop) => {
    expect(() => checkCrop(crop)).toThrow(/crop needs/);
  });
});

describe("headerSize", () => {
  it("reads a JPEG's and a PNG's size without decoding", () => {
    const j = jpeg.encode({ data: Buffer.alloc(30 * 20 * 4, 128), width: 30, height: 20 }, 80).data;
    expect(headerSize(j, "image/jpeg")).toEqual({ width: 30, height: 20 });
    const png = new PNG({ width: 7, height: 9 });
    expect(headerSize(PNG.sync.write(png), "image/png")).toEqual({ width: 7, height: 9 });
  });
});

describe("encodeUnderCap", () => {
  it("steps quality and then size down until the bytes fit the cap", () => {
    const w = 1200;
    const h = 1200;
    const cap = 300_000;
    expect(jpeg.encode({ data: noise(w, h), width: w, height: h }, 60).data.length).toBeGreaterThan(cap);
    const out = encodeUnderCap(noise(w, h), w, h, cap);
    expect(out.bytes.length).toBeLessThanOrEqual(cap);
    expect(out.width).toBeLessThan(w);
    expect(jpeg.decode(out.bytes).width).toBe(out.width);
  });

  it("keeps the size and the highest quality when that already fits", () => {
    const out = encodeUnderCap(new Uint8Array(100 * 100 * 4).fill(200), 100, 100);
    expect(out).toMatchObject({ width: 100, height: 100, quality: 85 });
  });
});

describe("shapeImage", () => {
  it("shrinks a large noise page to fit both limits and the byte cap", () => {
    const w = 2800;
    const h = 2000;
    const page = jpeg.encode({ data: noise(w, h), width: w, height: h }, 90).data;
    expect(page.length).toBeGreaterThan(MAX_INLINE_IMAGE_BYTES);
    const out = shapeImage(page, "image/jpeg", "the page");
    expect(out.bytes.length).toBeLessThanOrEqual(MAX_INLINE_IMAGE_BYTES);
    expect(Math.max(out.width!, out.height!)).toBeLessThanOrEqual(MAX_LONG_EDGE);
    expect(tokens(out.width!, out.height!)).toBeLessThanOrEqual(MAX_VISUAL_TOKENS);
    expect(out).toMatchObject({ pageWidth: w, pageHeight: h, mimeType: "image/jpeg" });
  }, 60_000);

  it("re-encodes a small image whose bytes are over the cap", () => {
    const w = 900;
    const h = 900;
    const page = jpeg.encode({ data: noise(w, h), width: w, height: h }, 100).data;
    expect(page.length).toBeGreaterThan(MAX_INLINE_IMAGE_BYTES);
    const out = shapeImage(page, "image/jpeg", "the page");
    expect(out.bytes.length).toBeLessThanOrEqual(MAX_INLINE_IMAGE_BYTES);
  });

  it("flattens a transparent PNG onto white", () => {
    const png = new PNG({ width: 4, height: 4 });
    png.data.fill(0);
    const out = shapeImage(PNG.sync.write(png), "image/png", "the memory", { left: 0, top: 0, right: 1, bottom: 1 });
    expect(out.mimeType).toBe("image/jpeg");
    expect(jpeg.decode(out.bytes).data[0]).toBeGreaterThan(240);
  });

  it("returns another image type as fetched when it fits, and refuses a crop of it", () => {
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38]);
    expect(shapeImage(gif, "image/gif", "the memory").bytes).toBe(gif);
    expect(() => shapeImage(gif, "image/gif", "the memory", { left: 0, top: 0, right: 1, bottom: 1 })).toThrow(
      /cannot be cropped/,
    );
    expect(() => shapeImage(new Uint8Array(MAX_INLINE_IMAGE_BYTES + 1), "image/gif", "the memory")).toThrow(
      /too large to return: only JPEG and PNG images are shrunk, and the limit for others is 700 KB\.$/,
    );
  });

  it("tells a page of several read together that is too large to read it alone", () => {
    const cap = Math.floor(MAX_INLINE_IMAGE_BYTES / 3);
    expect(() => shapeImage(new Uint8Array(cap + 1), "image/gif", "the memory", undefined, cap)).toThrow(
      /the limit for others is 233 KB\. That limit is for one page of several read together; read this page alone, without imageCount, where it is 700 KB\./,
    );
  });
});
