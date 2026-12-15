/**
 * A PDF Memory too large for one answer, read a run of pages at a time: the
 * pages are copied into a smaller PDF with pdf-lib, which never decodes them.
 * Spec: docs/specs/image-read-spec.md, "A PDF Memory".
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef } from "pdf-lib";
import { RoutineAnswer } from "../tool-result.js";
import { MAX_INLINE_IMAGE_BYTES, shrinkJpeg } from "./image-fit.js";

export interface PageRange {
  first: number;
  last?: number;
}

export interface PdfAnswer {
  bytes: Uint8Array;
  /** The PDF's page count; absent when pdf-lib could not read it. */
  pageCount?: number;
  /** The pages returned, 1-based; absent when the whole PDF is returned. */
  pages?: { first: number; last: number };
  /** The first page after the run that was asked for and did not fit. */
  nextPage?: number;
  /** Embedded font programs were left out of the cut. */
  fontsLeftOut?: true;
  /** How many JPEG images were re-encoded smaller. */
  imagesShrunk?: number;
}

const FONT_FILES = ["FontFile", "FontFile2", "FontFile3"].map((k) => PDFName.of(k));

/** Checks a caller's `pages`; a refusal names the rule it broke. */
export function checkPages(pages: unknown): PageRange {
  const p = pages as Record<string, unknown> | null;
  const whole = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;
  if (p === null || typeof p !== "object" || Array.isArray(p) || !whole(p.first) || (p.last !== undefined && (!whole(p.last) || p.last < p.first))) {
    throw new RoutineAnswer(
      `pages needs first, a page number from 1, and optionally last, a page number no smaller than first. Received ${JSON.stringify(pages)}.`,
    );
  }
  return p.last === undefined ? { first: p.first } : { first: p.first, last: p.last };
}

/** Drops each embedded font program (FontFile, FontFile2, FontFile3) from `doc`; true when any was. */
function leaveOutFonts(doc: PDFDocument): boolean {
  let any = false;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict) || obj.get(PDFName.of("Type")) !== PDFName.of("FontDescriptor")) continue;
    for (const key of FONT_FILES) {
      const ref = obj.get(key);
      if (ref === undefined) continue;
      obj.delete(key);
      // pdf-lib writes every object it holds: an unlinked stream is still saved.
      if (ref instanceof PDFRef) doc.context.delete(ref);
      any = true;
    }
  }
  return any;
}

/** The images `shrinkImages` may re-encode: one DCT filter, 8 bits, RGB or grey, no Decode, not another image's SMask. */
function jpegImages(doc: PDFDocument): Array<{ ref: PDFRef; stream: PDFRawStream }> {
  const smasks = new Set<string>();
  const images: Array<{ ref: PDFRef; stream: PDFRawStream }> = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream) || obj.dict.get(PDFName.of("Subtype")) !== PDFName.of("Image")) continue;
    const smask = obj.dict.get(PDFName.of("SMask"));
    if (smask instanceof PDFRef) smasks.add(smask.toString());
    let filter = obj.dict.get(PDFName.of("Filter"));
    if (filter instanceof PDFArray && filter.size() === 1) filter = filter.get(0);
    const space = obj.dict.get(PDFName.of("ColorSpace"));
    const bits = obj.dict.get(PDFName.of("BitsPerComponent"));
    if (
      filter === PDFName.of("DCTDecode") &&
      (space === PDFName.of("DeviceRGB") || space === PDFName.of("DeviceGray")) &&
      bits instanceof PDFNumber &&
      bits.asNumber() === 8 &&
      obj.dict.get(PDFName.of("Decode")) === undefined
    ) {
      images.push({ ref, stream: obj });
    }
  }
  return images.filter((i) => !smasks.has(i.ref.toString()));
}

/** Re-encodes `images` into `budget` bytes in all, each its share by size; the count re-encoded. */
function shrinkImages(doc: PDFDocument, images: Array<{ ref: PDFRef; stream: PDFRawStream }>, budget: number): number {
  const total = images.reduce((n, i) => n + i.stream.contents.length, 0);
  let shrunk = 0;
  for (const { ref, stream } of images) {
    const cap = Math.floor((budget * stream.contents.length) / total);
    if (cap < 1 || stream.contents.length <= cap) continue;
    let out: ReturnType<typeof shrinkJpeg>;
    try {
      out = shrinkJpeg(stream.contents, cap);
    } catch {
      out = undefined;
    }
    if (!out) continue;
    const dict = stream.dict.clone(doc.context);
    dict.set(PDFName.of("Width"), PDFNumber.of(out.width));
    dict.set(PDFName.of("Height"), PDFNumber.of(out.height));
    // jpeg-js writes three components.
    dict.set(PDFName.of("ColorSpace"), PDFName.of("DeviceRGB"));
    dict.set(PDFName.of("Filter"), PDFName.of("DCTDecode"));
    dict.delete(PDFName.of("DecodeParms"));
    doc.context.assign(ref, PDFRawStream.of(dict, out.bytes));
    shrunk++;
  }
  return shrunk;
}

interface Cut {
  bytes: Uint8Array;
  fontsLeftOut: boolean;
  imagesShrunk: number;
}

/** Pages `first`..`last` of `source` as a new PDF, made smaller in steps only while it is over the cap. */
async function cut(source: PDFDocument, first: number, last: number, shrink: boolean): Promise<Cut> {
  const out = await PDFDocument.create({ updateMetadata: false });
  const indices = Array.from({ length: last - first + 1 }, (_, i) => first - 1 + i);
  for (const page of await out.copyPages(source, indices)) out.addPage(page);
  let bytes = await out.save({ useObjectStreams: true });
  if (bytes.length <= MAX_INLINE_IMAGE_BYTES) return { bytes, fontsLeftOut: false, imagesShrunk: 0 };
  const fontsLeftOut = leaveOutFonts(out);
  if (fontsLeftOut) bytes = await out.save({ useObjectStreams: true });
  if (bytes.length <= MAX_INLINE_IMAGE_BYTES || !shrink) return { bytes, fontsLeftOut, imagesShrunk: 0 };

  const images = jpegImages(out);
  const imageBytes = images.reduce((n, i) => n + i.stream.contents.length, 0);
  let imagesShrunk = 0;
  let budget = MAX_INLINE_IMAGE_BYTES - (bytes.length - imageBytes);
  // Each attempt re-encodes from the original images, never from the last attempt's.
  for (let attempt = 0; attempt < 3 && images.length > 0 && budget > 0 && bytes.length > MAX_INLINE_IMAGE_BYTES; attempt++) {
    imagesShrunk = shrinkImages(out, images, budget);
    bytes = await out.save({ useObjectStreams: true });
    budget = Math.floor(budget * 0.85);
  }
  return { bytes, fontsLeftOut, imagesShrunk };
}

const kb = (n: number): string => `${Math.ceil(n / 1000)} KB`;

/** True when `%%EOF` ends the file, give or take trailing bytes: the mark every complete PDF carries. */
function hasTrailer(bytes: Uint8Array): boolean {
  const tail = new TextDecoder("latin1").decode(bytes.subarray(Math.max(0, bytes.length - 1024)));
  return tail.includes("%%EOF");
}

/**
 * What image_read returns for a PDF: the whole file when it fits and no pages
 * are asked, otherwise the longest run of pages from `pages.first` (default 1)
 * to `pages.last` (default the last page) that fits the cap.
 */
export async function readPdfPages(bytes: Uint8Array, label: string, url: string, pages?: PageRange): Promise<PdfAnswer> {
  let source: PDFDocument;
  let pageCount: number;
  try {
    // pdf-lib's parse time grows with the square of a run of junk, so a file with no trailer is not parsed.
    if (!hasTrailer(bytes)) throw new Error("it has no %%EOF trailer");
    source = await PDFDocument.load(bytes, { updateMetadata: false });
    pageCount = source.getPageCount();
  } catch (e) {
    if (!pages && bytes.length <= MAX_INLINE_IMAGE_BYTES) return { bytes };
    throw new RoutineAnswer(
      `${label} is a PDF of ${(bytes.length / 1_000_000).toFixed(1)} MB that could not be split into pages ` +
        `(${e instanceof Error ? e.message : String(e)}). Open it at ${url}.`,
    );
  }
  if (!pages && bytes.length <= MAX_INLINE_IMAGE_BYTES) return { bytes, pageCount };

  const first = pages?.first ?? 1;
  if (first > pageCount) {
    throw new RoutineAnswer(`${label} has ${pageCount} pages; pages.first ${first} is past its last page.`);
  }
  const last = Math.min(pages?.last ?? pageCount, pageCount);

  let best = await cut(source, first, first, true);
  if (best.bytes.length > MAX_INLINE_IMAGE_BYTES) {
    throw new RoutineAnswer(
      `Page ${first} of ${label} is ${kb(best.bytes.length)} even with its fonts left out and its JPEG images shrunk, ` +
        `too large to return (the limit is ${MAX_INLINE_IMAGE_BYTES / 1000} KB). Open it at ${url}.`,
    );
  }
  let end = first;
  // The longest run that fits: a cut grows with each page it holds.
  let low = first + 1;
  let high = last;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const attempt = await cut(source, first, mid, false);
    if (attempt.bytes.length <= MAX_INLINE_IMAGE_BYTES) {
      best = attempt;
      end = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return {
    bytes: best.bytes,
    pageCount,
    pages: { first, last: end },
    ...(end < last ? { nextPage: end + 1 } : {}),
    ...(best.fontsLeftOut ? { fontsLeftOut: true as const } : {}),
    ...(best.imagesShrunk > 0 ? { imagesShrunk: best.imagesShrunk } : {}),
  };
}
