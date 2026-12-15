/**
 * A PDF Memory too large for one answer, read a run of pages at a time: the
 * pages are copied into a smaller PDF with pdf-lib, their images undecoded; only what
 * a page draws is read, to leave out what it does not.
 * Spec: docs/specs/image-read-spec.md, "A PDF Memory".
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObjectStreamParser, PDFParser, PDFRawStream, PDFRef, PDFStream, PDFXRefStreamParser } from "pdf-lib";
import { RoutineAnswer } from "../tool-result.js";
import { MAX_INLINE_IMAGE_BYTES, shrinkJpeg } from "./image-fit.js";
import { decodedObjectStream, decodedTooMuch, trailerOnly } from "./pdf-decode.js";
import { pageTrimmer } from "./pdf-trim.js";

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

const name = (n: string): PDFName => PDFName.of(n);
const FONT_FILES = ["FontFile", "FontFile2", "FontFile3"].map(name);
/** Fonts a viewer can draw in a stand-in font once their program is left out, when not symbolic. */
const SIMPLE_FONTS = new Set(["TrueType", "Type1", "MMType1"].map(name));
/** The Symbolic bit of a FontDescriptor's Flags. */
const SYMBOLIC = 4;

// pdf-lib skips junk between objects by trying an object header at every byte,
// and each try can read a whole run of whitespace, so junk costs the square of
// its length (80,000 spaces: 32 s) and throws an exception per byte. This is the
// same loop without the exceptions, counting what it reads.
const ascii = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));
const XREF = ascii("xref");
const TRAILER = ascii("trailer");
const STARTXREF = ascii("startxref");
const OBJ = ascii("obj");
/** Most bytes one PDF's parse may read while skipping junk between its objects. */
export const JUNK_READ_BUDGET = 16_000_000;
const JUNK_REFUSAL = "it holds more junk between its objects than can be skipped";

interface ByteStream {
  offset(): number;
  peek(): number;
  next(): number;
  moveTo(offset: number): void;
  done(): boolean;
}
interface Parser {
  bytes: ByteStream;
  skipWhitespaceAndComments(): void;
  matchKeyword(keyword: number[]): boolean;
  junkRead?: number;
}

/** pdf-lib's parseRawInt as a test: a run of digits that makes a finite number. */
function rawInt(s: ByteStream): boolean {
  let value = "";
  while (!s.done() && s.peek() >= 0x30 && s.peek() <= 0x39) value += String.fromCharCode(s.next());
  return value !== "" && Number.isFinite(Number(value));
}

/** pdf-lib's matchIndirectObjectHeader, leaving the stream where the match ended. */
function objectHeader(p: Parser): boolean {
  p.skipWhitespaceAndComments();
  if (!rawInt(p.bytes)) return false;
  p.skipWhitespaceAndComments();
  if (!rawInt(p.bytes)) return false;
  p.skipWhitespaceAndComments();
  return p.matchKeyword(OBJ);
}

function skipJibberish(this: Parser): void {
  this.skipWhitespaceAndComments();
  const s = this.bytes;
  while (!s.done()) {
    const at = s.offset();
    const byte = s.peek();
    if (byte >= 0x20 && byte <= 0x7e) {
      if (this.matchKeyword(XREF) || this.matchKeyword(TRAILER) || this.matchKeyword(STARTXREF) || objectHeader(this)) {
        s.moveTo(at);
        break;
      }
      this.junkRead = (this.junkRead ?? 0) + s.offset() - at + 1;
      if (this.junkRead > JUNK_READ_BUDGET) throw new Error(JUNK_REFUSAL);
      s.moveTo(at);
    }
    s.next();
  }
}
(PDFParser.prototype as unknown as { skipJibberish: (this: Parser) => void }).skipJibberish = skipJibberish;

// pdf-lib's own parsers decode a stream whole, whatever its size, and believe the number of entries it claims.
const objectStream = PDFObjectStreamParser.forStream;
PDFObjectStreamParser.forStream = (stream, shouldWaitForTick) => objectStream(decodedObjectStream(stream), shouldWaitForTick);
const xrefStream = PDFXRefStreamParser.forStream;
PDFXRefStreamParser.forStream = (stream) => xrefStream(trailerOnly(stream));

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

/**
 * Takes out of `doc`'s annotations every reference to another page (`/P`, `/Dest`,
 * a GoTo action) and every article bead, which pdf-lib would follow when copying
 * a page and so copy the page they name, with its images.
 */
function detachPageReferences(doc: PDFDocument): void {
  for (const page of doc.getPages()) {
    page.node.delete(name("B"));
    const annots = page.node.lookup(name("Annots"));
    if (!(annots instanceof PDFArray)) continue;
    for (let i = 0; i < annots.size(); i++) {
      const annot = annots.lookup(i);
      if (!(annot instanceof PDFDict)) continue;
      annot.delete(name("P"));
      annot.delete(name("Dest"));
      const action = annot.lookup(name("A"));
      if (action instanceof PDFDict && action.get(name("D")) !== undefined) annot.delete(name("A"));
    }
  }
}

/** Every object `doc`'s catalog leads to, by reference; not by way of the ColorSpace of a dictionary in `recoloured`. */
function reachable(doc: PDFDocument, recoloured = new Set<PDFDict>()): Set<PDFRef> {
  const found = new Set<PDFRef>();
  const next: unknown[] = [doc.context.trailerInfo.Root, doc.context.trailerInfo.Info];
  while (next.length > 0) {
    let o = next.pop();
    if (o instanceof PDFRef) {
      if (found.has(o)) continue;
      found.add(o);
      o = doc.context.lookup(o);
    }
    if (o instanceof PDFStream) o = o.dict;
    if (o instanceof PDFArray) for (const x of o.asArray()) next.push(x);
    else if (o instanceof PDFDict) for (const [k, v] of o.entries()) if (k !== name("ColorSpace") || !recoloured.has(o)) next.push(v);
  }
  return found;
}

/** Deletes every object `doc`'s catalog no longer leads to: pdf-lib writes every object it holds. */
function dropUnreachable(doc: PDFDocument): void {
  const kept = reachable(doc);
  for (const [ref] of doc.context.enumerateIndirectObjects()) if (!kept.has(ref)) doc.context.delete(ref);
}

/**
 * Drops from `doc` the embedded program of each simple font that is not symbolic
 * (TrueType, Type1, MMType1), which a viewer draws in a stand-in font; a symbolic
 * or composite font keeps its program, without which its glyphs are lost, and so does
 * a font that shares one with it. True when any was dropped.
 */
function leaveOutFonts(doc: PDFDocument): boolean {
  const simple: PDFDict[] = [];
  const keep = new Set<unknown>();
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict)) continue;
    const descriptor = obj.lookup(name("FontDescriptor"));
    if (!(descriptor instanceof PDFDict)) continue;
    const flags = descriptor.lookup(name("Flags"));
    if (SIMPLE_FONTS.has(obj.get(name("Subtype")) as PDFName) && flags instanceof PDFNumber && (flags.asNumber() & SYMBOLIC) === 0) {
      simple.push(descriptor);
    } else {
      for (const key of FONT_FILES) keep.add(descriptor.get(key));
    }
  }
  let dropped = false;
  for (const descriptor of simple) {
    for (const key of FONT_FILES) {
      const ref = descriptor.get(key);
      if (!(ref instanceof PDFRef) || keep.has(ref)) continue;
      descriptor.delete(key);
      dropped = true;
    }
  }
  if (dropped) dropUnreachable(doc);
  return dropped;
}

/**
 * How many components a colour space of RGB or grey has: a device space, or an ICC
 * profile, as many scanners and phones write. Undefined for any other.
 */
function rgbOrGrey(space: unknown): 1 | 3 | undefined {
  if (space === name("DeviceRGB")) return 3;
  if (space === name("DeviceGray")) return 1;
  if (!(space instanceof PDFArray) || space.lookup(0) !== name("ICCBased")) return undefined;
  const profile = space.lookup(1);
  const n = profile instanceof PDFStream ? profile.dict.lookup(name("N")) : undefined;
  const count = n instanceof PDFNumber ? n.asNumber() : undefined;
  return count === 1 || count === 3 ? count : undefined;
}

/** Whether an image's Decode changes nothing: it has none, or one of 0 1 for each component, the default. */
function defaultDecode(dict: PDFDict, components: number): boolean {
  const decode = dict.lookup(name("Decode"));
  if (decode === undefined) return true;
  return (
    decode instanceof PDFArray &&
    decode.size() === 2 * components &&
    decode.asArray().every((_, at) => {
      const value = decode.lookup(at);
      return value instanceof PDFNumber && value.asNumber() === at % 2;
    })
  );
}

/** Whether a JPEG's DecodeParms say its three components are RGB as stored, not YCbCr. */
function storedAsRgb(dict: PDFDict): boolean {
  let parms = dict.lookup(name("DecodeParms"));
  if (parms instanceof PDFArray) parms = parms.lookup(0);
  const transform = parms instanceof PDFDict ? parms.lookup(name("ColorTransform")) : undefined;
  return transform instanceof PDFNumber && transform.asNumber() === 0;
}

/** The bytes of the streams only `images`' own colour spaces lead to, which a re-encode leaves unused. */
function profileBytes(doc: PDFDocument, images: Array<{ stream: PDFRawStream }>): number {
  const without = reachable(doc, new Set(images.map((i) => i.stream.dict)));
  let bytes = 0;
  for (const ref of reachable(doc)) {
    const o = without.has(ref) ? undefined : doc.context.lookup(ref);
    if (o instanceof PDFStream) bytes += o.getContentsSize();
  }
  return bytes;
}

/**
 * The images `shrinkImages` may re-encode: one DCT filter, 8 bits, RGB or grey
 * (a device space or an ICC profile), no Decode but the default, no colour-key Mask, not another image's SMask.
 */
function jpegImages(doc: PDFDocument): Array<{ ref: PDFRef; stream: PDFRawStream }> {
  const smasks = new Set<string>();
  const images: Array<{ ref: PDFRef; stream: PDFRawStream }> = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream) || obj.dict.get(name("Subtype")) !== name("Image")) continue;
    const smask = obj.dict.get(name("SMask"));
    if (smask instanceof PDFRef) smasks.add(smask.toString());
    let filter = obj.dict.get(name("Filter"));
    if (filter instanceof PDFArray && filter.size() === 1) filter = filter.get(0);
    const components = rgbOrGrey(obj.dict.lookup(name("ColorSpace")));
    const bits = obj.dict.get(name("BitsPerComponent"));
    if (
      filter === name("DCTDecode") &&
      components !== undefined &&
      bits instanceof PDFNumber &&
      bits.asNumber() === 8 &&
      defaultDecode(obj.dict, components) &&
      !(obj.dict.lookup(name("Mask")) instanceof PDFArray)
    ) {
      images.push({ ref, stream: obj });
    }
  }
  return images.filter((i) => !smasks.has(i.ref.toString()));
}

/** Gives each of `images` that has an ICC profile the device colour space of as many components, its bytes as they are. */
function leaveOutProfiles(doc: PDFDocument, images: Array<{ stream: PDFRawStream }>): void {
  for (const { dict } of images.map((i) => i.stream)) {
    const space = dict.lookup(name("ColorSpace"));
    if (!(space instanceof PDFArray)) continue;
    const n = space.lookup(1, PDFStream).dict.lookup(name("N"), PDFNumber).asNumber();
    dict.set(name("ColorSpace"), name(n === 1 ? "DeviceGray" : "DeviceRGB"));
  }
  dropUnreachable(doc);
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
      out = shrinkJpeg(stream.contents, cap, storedAsRgb(stream.dict));
    } catch {
      out = undefined;
    }
    if (!out) continue;
    const dict = stream.dict.clone(doc.context);
    dict.set(name("Width"), PDFNumber.of(out.width));
    dict.set(name("Height"), PDFNumber.of(out.height));
    // jpeg-js writes three components.
    dict.set(name("ColorSpace"), name("DeviceRGB"));
    // The default one, which for a grey image names one component.
    dict.delete(name("Decode"));
    dict.set(name("Filter"), name("DCTDecode"));
    dict.delete(name("DecodeParms"));
    doc.context.assign(ref, PDFRawStream.of(dict, out.bytes));
    shrunk++;
  }
  dropUnreachable(doc);
  return shrunk;
}

interface Cut {
  bytes: Uint8Array;
  fontsLeftOut: boolean;
  imagesShrunk: number;
}

/**
 * Pages `first`..`last` of `source` as a new PDF, made smaller in steps only while it
 * is over the cap. `trim` takes out of each of those pages what it never draws.
 */
async function cut(source: PDFDocument, trim: (index: number) => void, first: number, last: number, shrink: boolean): Promise<Cut> {
  const out = await PDFDocument.create({ updateMetadata: false });
  const indices = Array.from({ length: last - first + 1 }, (_, i) => first - 1 + i);
  indices.forEach(trim);
  for (const page of await out.copyPages(source, indices)) out.addPage(page);
  let bytes = await out.save({ useObjectStreams: true });
  if (bytes.length <= MAX_INLINE_IMAGE_BYTES) return { bytes, fontsLeftOut: false, imagesShrunk: 0 };
  const fontsLeftOut = leaveOutFonts(out);
  if (fontsLeftOut) bytes = await out.save({ useObjectStreams: true });
  if (bytes.length <= MAX_INLINE_IMAGE_BYTES || !shrink) return { bytes, fontsLeftOut, imagesShrunk: 0 };

  const images = jpegImages(out);
  const imageBytes = images.reduce((n, i) => n + i.stream.contents.length, 0);
  let imagesShrunk = 0;
  let budget = MAX_INLINE_IMAGE_BYTES - (bytes.length - imageBytes - profileBytes(out, images));
  if (budget >= imageBytes) {
    leaveOutProfiles(out, images);
    bytes = await out.save({ useObjectStreams: true });
    budget = imageBytes - 1;
  }
  // Each attempt re-encodes from the original images, never from the last attempt's.
  for (let attempt = 0; attempt < 3 && images.length > 0 && budget > 0 && bytes.length > MAX_INLINE_IMAGE_BYTES; attempt++) {
    imagesShrunk = shrinkImages(out, images, budget);
    bytes = await out.save({ useObjectStreams: true });
    budget = Math.floor(budget * 0.85);
  }
  return { bytes, fontsLeftOut, imagesShrunk };
}

const kb = (n: number): string => `${Math.ceil(n / 1000)} KB`;
const size = (n: number): string => (n < 1_000_000 ? kb(n) : `${(n / 1_000_000).toFixed(1)} MB`);

/** A reason readPdfPages gives in its own words, not pdf-lib's. */
class Unsplittable extends Error {}

/**
 * What image_read returns for a PDF: the whole file when it fits and no pages
 * are asked, otherwise the longest run of pages from `pages.first` (default 1)
 * to `pages.last` (default the last page) that fits the cap.
 */
export async function readPdfPages(bytes: Uint8Array, label: string, url: string, pages?: PageRange): Promise<PdfAnswer> {
  let source: PDFDocument;
  let pageCount: number;
  try {
    // Loaded regardless, so an encrypted file is named as one rather than by pdf-lib's advice to its own caller.
    source = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
    // pdf-lib takes a stream it could not decode for a broken object and carries on without what it held.
    if (decodedTooMuch(source.context)) throw new Unsplittable("it decompresses to more than can be read");
    if (source.isEncrypted) throw new Unsplittable("it is encrypted");
    try {
      pageCount = source.getPageCount();
    } catch {
      throw new Unsplittable("it has no page tree");
    }
  } catch (e) {
    if (!pages && bytes.length <= MAX_INLINE_IMAGE_BYTES) return { bytes };
    const why =
      e instanceof Unsplittable || (e instanceof Error && e.message === JUNK_REFUSAL)
        ? e.message
        : `pdf-lib: ${e instanceof Error ? e.message : String(e)}`;
    throw new RoutineAnswer(`${label} is a PDF of ${size(bytes.length)} that could not be split into pages (${why}). Open it at ${url}.`);
  }
  if (!pages && bytes.length <= MAX_INLINE_IMAGE_BYTES) return { bytes, pageCount };

  const first = pages?.first ?? 1;
  if (first > pageCount) {
    throw new RoutineAnswer(`${label} has ${pageCount} pages; pages.first ${first} is past its last page.`);
  }
  const last = Math.min(pages?.last ?? pageCount, pageCount);
  detachPageReferences(source);
  const trim = pageTrimmer(source);

  let best = await cut(source, trim, first, first, true);
  if (best.bytes.length > MAX_INLINE_IMAGE_BYTES) {
    throw new RoutineAnswer(
      `Page ${first} of ${label} is ${kb(best.bytes.length)} even with its fonts left out and its JPEG images shrunk, ` +
        `too large to return (the limit is ${MAX_INLINE_IMAGE_BYTES / 1000} KB). Open it at ${url}.`,
    );
  }
  // The longest run that fits, as a cut grows with each page it holds: runs of
  // 2, 4, 8 … pages until one is over the cap or reaches `last`, then halving
  // between the last that fitted and that one, so no cut is much past the answer.
  let end = first;
  let over = last + 1;
  for (let length = 2; end < last; length *= 2) {
    const tryEnd = Math.min(first + length - 1, last);
    const attempt = await cut(source, trim, first, tryEnd, false);
    if (attempt.bytes.length > MAX_INLINE_IMAGE_BYTES) {
      over = tryEnd;
      break;
    }
    best = attempt;
    end = tryEnd;
  }
  while (over - end > 1) {
    const mid = Math.floor((end + over) / 2);
    const attempt = await cut(source, trim, first, mid, false);
    if (attempt.bytes.length <= MAX_INLINE_IMAGE_BYTES) {
      best = attempt;
      end = mid;
    } else {
      over = mid;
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
