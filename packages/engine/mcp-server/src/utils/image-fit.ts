/**
 * Shapes a fetched page for the caller's own Claude to read: the whole page, or a
 * crop of it, fitted to the image limits of the model reading it and encoded under
 * the single-response cap. Spec: docs/specs/image-read-spec.md.
 *
 * Everything here is synchronous on purpose. Decoding a scan holds a few hundred MB,
 * and with no `await` between decode and encode one process holds at most one
 * decoded page at a time.
 */
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { RoutineAnswer } from "../tool-result.js";

/** Opus 5.5: images past either limit are shrunk by the model itself. */
export const MAX_LONG_EDGE = 2576;
export const MAX_VISUAL_TOKENS = 4784;
/** One visual token covers a 28×28 patch. */
export const TOKEN_PATCH = 28;
/** A crop is widened by this share of its own width and height on each side. */
export const CROP_PAD = 0.05;
/** The MCP transport caps a single response near 1 MiB; base64 adds ~33%, so
 *  700 KB raw is ~933 KB on the wire. */
export const MAX_INLINE_IMAGE_BYTES = 700_000;
const QUALITIES = [85, 80, 75, 70, 60] as const;
const SHRINK_STEP = 0.85;
const MAX_DECODE_MP = 100;
const MAX_DECODE_MB = 1024;

/** A region of the page, each side a fraction of the page's width or height. */
export interface Crop {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface ShapedImage {
  bytes: Uint8Array;
  mimeType: string;
  /** The page's own pixel size, when the type is one this module reads. */
  pageWidth?: number;
  pageHeight?: number;
  /** The returned image's pixel size. */
  width?: number;
  height?: number;
  /** The part of the page returned, as fractions. */
  region: Crop;
  /** The JPEG quality used; absent when the original bytes were returned. */
  quality?: number;
}

const WHOLE: Crop = { left: 0, top: 0, right: 1, bottom: 1 };

const visualTokens = (w: number, h: number): number => Math.ceil(w / TOKEN_PATCH) * Math.ceil(h / TOKEN_PATCH);

/** The largest size, at most `w`×`h` (never enlarged), within both model limits. */
export function fitToLimits(w: number, h: number): { width: number; height: number } {
  let scale = Math.min(1, MAX_LONG_EDGE / Math.max(w, h));
  for (;;) {
    const width = Math.max(1, Math.floor(w * scale));
    const height = Math.max(1, Math.floor(h * scale));
    if (visualTokens(width, height) <= MAX_VISUAL_TOKENS) return { width, height };
    // Tokens grow with the square of the scale: step by its root, then settle.
    scale *= Math.min(0.995, Math.sqrt(MAX_VISUAL_TOKENS / visualTokens(width, height)));
  }
}

/** Checks a caller's crop; a refusal names the rule it broke. */
export function checkCrop(crop: unknown): Crop {
  const c = crop as Record<string, unknown> | null;
  const sides = ["left", "top", "right", "bottom"] as const;
  const ok =
    c !== null &&
    typeof c === "object" &&
    sides.every((k) => typeof c[k] === "number" && Number.isFinite(c[k] as number) && (c[k] as number) >= 0 && (c[k] as number) <= 1);
  if (!ok || !((c!.left as number) < (c!.right as number)) || !((c!.top as number) < (c!.bottom as number))) {
    throw new RoutineAnswer(
      "crop needs left, top, right and bottom, each a fraction of the page from 0 to 1, with left < right and " +
        `top < bottom. Received ${JSON.stringify(crop)}.`,
    );
  }
  return { left: c!.left as number, top: c!.top as number, right: c!.right as number, bottom: c!.bottom as number };
}

/** The crop widened by `CROP_PAD` of its own size on each side, clamped to the page. */
export function padCrop(crop: Crop): Crop {
  const dx = (crop.right - crop.left) * CROP_PAD;
  const dy = (crop.bottom - crop.top) * CROP_PAD;
  return {
    left: Math.max(0, crop.left - dx),
    top: Math.max(0, crop.top - dy),
    right: Math.min(1, crop.right + dx),
    bottom: Math.min(1, crop.bottom + dy),
  };
}

/** A region's whole-pixel box on a `w`×`h` page, at least one pixel each way. */
export function regionBox(region: Crop, w: number, h: number): { x0: number; y0: number; x1: number; y1: number } {
  const x0 = Math.min(w - 1, Math.floor(region.left * w));
  const y0 = Math.min(h - 1, Math.floor(region.top * h));
  return {
    x0,
    y0,
    x1: Math.max(x0 + 1, Math.min(w, Math.ceil(region.right * w))),
    y1: Math.max(y0 + 1, Math.min(h, Math.ceil(region.bottom * h))),
  };
}

/** A JPEG's or PNG's pixel size from its header, without decoding it. */
export function headerSize(bytes: Uint8Array, mimeType: string): { width: number; height: number } | undefined {
  if (mimeType === "image/png") {
    if (bytes.length < 24) return undefined;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  if (mimeType !== "image/jpeg") return undefined;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return undefined;
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    const len = (bytes[i + 2] << 8) | bytes[i + 3];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8] };
    }
    i += 2 + len;
  }
  return undefined;
}

/** Pixels, `channels` bytes each, row-major. */
interface Raster {
  width: number;
  height: number;
  channels: 3 | 4;
  data: Uint8Array;
}

/** The colour transform code of a JPEG's Adobe marker (0: stored as RGB), and whether it has a JFIF marker, which says YCbCr. */
function colourMarkers(bytes: Uint8Array): { adobe?: number; jfif: boolean } {
  let adobe: number | undefined;
  let jfif = false;
  for (let i = 2; i + 15 < bytes.length && bytes[i] === 0xff && bytes[i + 1] !== 0xda; ) {
    if (bytes[i + 1] === 0xff) {
      i++;
      continue;
    }
    const tag = Buffer.from(bytes.subarray(i + 4, i + 9)).toString("latin1");
    if (bytes[i + 1] === 0xee && tag === "Adobe") adobe = bytes[i + 15];
    if (bytes[i + 1] === 0xe0 && tag === "JFIF\0") jfif = true;
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
  }
  return { adobe, jfif };
}

/**
 * `inPdf` is for a JPEG inside a PDF: `rgb` says its dictionary calls its three
 * components RGB, and an Adobe marker overrides both that and a JFIF marker.
 */
function decode(bytes: Uint8Array, mimeType: string, label: string, inPdf?: { rgb: boolean }): Raster {
  try {
    if (mimeType === "image/jpeg") {
      const { adobe, jfif } = colourMarkers(bytes);
      const rgb = adobe === undefined ? inPdf?.rgb : adobe === 0 && (inPdf !== undefined || !jfif);
      const img = jpeg.decode(bytes, {
        // jpeg-js reads an Adobe marker of 0 as no marker.
        ...(rgb ? { colorTransform: false } : {}),
        useTArray: true,
        formatAsRGBA: false,
        maxResolutionInMP: MAX_DECODE_MP,
        maxMemoryUsageInMB: MAX_DECODE_MB,
      });
      return { width: img.width, height: img.height, channels: 3, data: img.data };
    }
    const png = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return { width: png.width, height: png.height, channels: 4, data: png.data };
  } catch (e) {
    const size = headerSize(bytes, mimeType);
    throw new RoutineAnswer(
      `The image ${label} could not be read` +
        (size ? ` (${size.width}×${size.height} pixels)` : "") +
        `: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** Area-average the box `b` of `src` down to `w`×`h` RGBA, over white where `src` is transparent. */
function resample(src: Raster, b: { x0: number; y0: number; x1: number; y1: number }, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  const fx = (b.x1 - b.x0) / w;
  const fy = (b.y1 - b.y0) / h;
  const c = src.channels;
  for (let y = 0; y < h; y++) {
    const ya = Math.floor(b.y0 + y * fy);
    const yb = Math.max(ya + 1, Math.min(b.y1, Math.ceil(b.y0 + (y + 1) * fy)));
    for (let x = 0; x < w; x++) {
      const xa = Math.floor(b.x0 + x * fx);
      const xb = Math.max(xa + 1, Math.min(b.x1, Math.ceil(b.x0 + (x + 1) * fx)));
      let r = 0;
      let g = 0;
      let bl = 0;
      let n = 0;
      for (let yy = ya; yy < yb; yy++) {
        let i = (yy * src.width + xa) * c;
        for (let xx = xa; xx < xb; xx++, i += c) {
          const a = c === 4 ? src.data[i + 3] / 255 : 1;
          r += src.data[i] * a + 255 * (1 - a);
          g += src.data[i + 1] * a + 255 * (1 - a);
          bl += src.data[i + 2] * a + 255 * (1 - a);
          n++;
        }
      }
      const o = (y * w + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = bl / n;
      out[o + 3] = 255;
    }
  }
  return out;
}

/** JPEG-encode `rgba`, stepping quality down and then size, until it is under `cap` bytes. */
export function encodeUnderCap(
  rgba: Uint8Array,
  width: number,
  height: number,
  cap = MAX_INLINE_IMAGE_BYTES,
): { bytes: Uint8Array; width: number; height: number; quality: number } {
  let raster: Raster = { width, height, channels: 4, data: rgba };
  for (;;) {
    for (const quality of QUALITIES) {
      const out = jpeg.encode({ data: raster.data, width: raster.width, height: raster.height }, quality).data;
      if (out.length <= cap) return { bytes: new Uint8Array(out), width: raster.width, height: raster.height, quality };
    }
    if (raster.width === 1 && raster.height === 1) throw new Error("the image cannot be encoded under the cap");
    const w = Math.max(1, Math.floor(raster.width * SHRINK_STEP));
    const h = Math.max(1, Math.floor(raster.height * SHRINK_STEP));
    raster = { width: w, height: h, channels: 4, data: resample(raster, { x0: 0, y0: 0, x1: raster.width, y1: raster.height }, w, h) };
  }
}

/**
 * A JPEG re-encoded at most `cap` bytes, fitted to the model's limits first and then by
 * the same quality-then-size steps as a page; undefined when jpeg-js cannot decode it.
 * For a JPEG inside a PDF page, whose dictionary may say it holds RGB (`rgb`).
 */
export function shrinkJpeg(bytes: Uint8Array, cap: number, rgb = false): { bytes: Uint8Array; width: number; height: number } | undefined {
  let src: Raster;
  try {
    src = decode(bytes, "image/jpeg", "a JPEG in the PDF", { rgb });
  } catch {
    return undefined;
  }
  const fit = fitToLimits(src.width, src.height);
  const rgba = resample(src, { x0: 0, y0: 0, x1: src.width, y1: src.height }, fit.width, fit.height);
  const out = encodeUnderCap(rgba, fit.width, fit.height, cap);
  return { bytes: out.bytes, width: out.width, height: out.height };
}

/**
 * The page, or the `crop` of it, ready to return: fitted to both model limits and
 * under `cap` bytes (default `MAX_INLINE_IMAGE_BYTES`). A JPEG or PNG that already
 * fits, with no crop, is returned as fetched. Another type is returned as fetched
 * when it fits the cap and no crop is asked; otherwise it is refused.
 */
export function shapeImage(
  bytes: Uint8Array,
  mimeType: string,
  label: string,
  crop?: Crop,
  cap = MAX_INLINE_IMAGE_BYTES,
): ShapedImage {
  const readable = mimeType === "image/jpeg" || mimeType === "image/png";
  if (!readable) {
    if (crop) throw new RoutineAnswer(`The image ${label} is ${mimeType}, which cannot be cropped. Ask without crop.`);
    if (bytes.length > cap) {
      throw new RoutineAnswer(
        `The image ${label} is ${mimeType} and ${(bytes.length / 1_000_000).toFixed(1)} MB, too large to return: ` +
          `only JPEG and PNG images are shrunk, and the limit for others is ${Math.floor(cap / 1000)} KB.` +
          (cap < MAX_INLINE_IMAGE_BYTES
            ? ` That limit is for one page of several read together; read this page alone, without imageCount, where it is ${MAX_INLINE_IMAGE_BYTES / 1000} KB.`
            : ""),
      );
    }
    return { bytes, mimeType, region: WHOLE };
  }
  const size = headerSize(bytes, mimeType);
  if (!crop && size && bytes.length <= cap) {
    const fit = fitToLimits(size.width, size.height);
    if (fit.width === size.width && fit.height === size.height) {
      return { bytes, mimeType, pageWidth: size.width, pageHeight: size.height, width: size.width, height: size.height, region: WHOLE };
    }
  }
  const src = decode(bytes, mimeType, label);
  const region = crop ? padCrop(crop) : WHOLE;
  const box = regionBox(region, src.width, src.height);
  const fit = fitToLimits(box.x1 - box.x0, box.y1 - box.y0);
  const out = encodeUnderCap(resample(src, box, fit.width, fit.height), fit.width, fit.height, cap);
  return {
    bytes: out.bytes,
    mimeType: "image/jpeg",
    pageWidth: src.width,
    pageHeight: src.height,
    width: out.width,
    height: out.height,
    region: {
      left: box.x0 / src.width,
      top: box.y0 / src.height,
      right: box.x1 / src.width,
      bottom: box.y1 / src.height,
    },
    quality: out.quality,
  };
}
