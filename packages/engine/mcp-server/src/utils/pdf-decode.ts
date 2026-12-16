/**
 * A PDF stream's decoded bytes, with a limit on what one PDF may decode to. pdf-lib
 * decodes without one, and a few megabytes of Flate can hold gigabytes.
 * Spec: docs/specs/image-read-spec.md, "A PDF Memory".
 */
import { PDFArray, PDFContext, PDFName, PDFNumber, PDFObject, PDFRawStream, decodePDFRawStream } from "pdf-lib";

/** Most bytes the streams of one PDF may decode to in all: its object streams, then the content read for what it draws. */
export const DECODE_BUDGET = 32_000_000;

const FILTER = PDFName.of("Filter");
const PARMS = PDFName.of("DecodeParms");

/** What is left of each PDF's budget; below zero once a stream went past it. */
const left = new WeakMap<PDFContext, number>();
const leftOf = (context: PDFContext): number => left.get(context) ?? DECODE_BUDGET;

/** True once a stream of `context`'s PDF went past `DECODE_BUDGET`: nothing after it is decoded. */
export const decodedTooMuch = (context: PDFContext): boolean => leftOf(context) < 0;

/** pdf-lib's decoders: each calls `ensureBuffer` before it writes past its `buffer`. */
interface Decoder {
  buffer: Uint8Array;
  ensureBuffer(length: number): Uint8Array;
  decode(): Uint8Array;
}

/** `bytes` through one filter, charged to the PDF's budget whether or not it decodes. */
function throughFilter(context: PDFContext, filter: PDFObject, parms: PDFObject | undefined, bytes: Uint8Array): Uint8Array {
  // pdf-lib's Flate decoder fails on an empty stream, which some producers leave in a page's Contents.
  if (bytes.length === 0) return bytes;
  const limit = leftOf(context);
  const dict = context.obj({});
  dict.set(FILTER, filter);
  if (parms) dict.set(PARMS, parms);
  const decoder = decodePDFRawStream(PDFRawStream.of(dict, bytes)) as unknown as Decoder;
  const grow = decoder.ensureBuffer.bind(decoder);
  let past = false;
  decoder.ensureBuffer = (length) => {
    past = length > limit;
    if (past) throw new Error("past the decode budget");
    return grow(length);
  };
  let spent: number | undefined;
  try {
    const out = decoder.decode();
    // The buffer grows by doubling, so what fills it last can pass the limit without asking for more.
    past = out.length > limit;
    if (past) throw new Error("past the decode budget");
    spent = out.length;
    return out;
  } finally {
    left.set(context, past ? -1 : Math.max(0, limit - (spent ?? decoder.buffer.length)));
  }
}

/** `stream` decoded, as pdf-lib does (no predictor is undone). Throws when it cannot be, or past the PDF's budget. */
export function decodedBytes(stream: PDFRawStream): Uint8Array {
  const { context } = stream.dict;
  if (decodedTooMuch(context)) throw new Error("past the decode budget");
  const each = (o: PDFObject | undefined): Array<PDFObject | undefined> =>
    o instanceof PDFArray ? o.asArray().map((x) => context.lookup(x)) : [o];
  const parms = each(stream.dict.lookup(PARMS));
  return each(stream.dict.lookup(FILTER)).reduce<Uint8Array>(
    (bytes, filter, i) => (filter === undefined ? bytes : throughFilter(context, filter, parms[i], bytes)),
    stream.contents,
  );
}

function withoutFilters(stream: PDFRawStream, bytes: Uint8Array): PDFRawStream {
  const dict = stream.dict.clone();
  dict.delete(FILTER);
  dict.delete(PARMS);
  return PDFRawStream.of(dict, bytes);
}

/** An object stream decoded within the budget, for pdf-lib's parser to read. */
export const decodedObjectStream = (stream: PDFRawStream): PDFRawStream => withoutFilters(stream, decodedBytes(stream));

/**
 * A cross-reference stream without its entries. pdf-lib uses only its trailer, yet makes
 * an object for every entry its Size or Index claims, with or without the bytes for them.
 */
export function trailerOnly(stream: PDFRawStream): PDFRawStream {
  const only = withoutFilters(stream, new Uint8Array(0));
  only.dict.delete(PDFName.of("Index"));
  only.dict.set(PDFName.of("Size"), PDFNumber.of(0));
  return only;
}
