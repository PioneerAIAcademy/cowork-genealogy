/**
 * A PDF stream's decoded bytes, with a limit on what one PDF may decode to. pdf-lib
 * decodes without one, and a few megabytes of Flate can hold gigabytes.
 * Spec: docs/specs/image-read-spec.md, "A PDF Memory".
 */
import { constants, inflateRawSync } from "node:zlib";
import { PDFArray, PDFContext, PDFName, PDFObject, PDFRawStream, decodePDFRawStream } from "pdf-lib";

/** Most bytes the streams of one PDF may decode to in all: its object streams, then the content read for what it draws. */
export const DECODE_BUDGET = 32_000_000;
const CHUNK = 65_536;

const FLATE = PDFName.of("FlateDecode");
const FILTER = PDFName.of("Filter");
const PARMS = PDFName.of("DecodeParms");

/** What is left of each PDF's budget; below zero once a stream went past it. */
const left = new WeakMap<PDFContext, number>();

/** True once a stream of `context`'s PDF went past `DECODE_BUDGET`: nothing after it is decoded. */
export const decodedTooMuch = (context: PDFContext): boolean => (left.get(context) ?? DECODE_BUDGET) < 0;

/** `bytes` through one filter other than Flate, read in chunks so that it stops at `limit`. */
function throughPdfLib(context: PDFContext, filter: PDFObject, parms: PDFObject | undefined, bytes: Uint8Array, limit: number): Uint8Array {
  const dict = context.obj({});
  dict.set(FILTER, filter);
  if (parms) dict.set(PARMS, parms);
  const stream = decodePDFRawStream(PDFRawStream.of(dict, bytes));
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const chunk = stream.getBytes(CHUNK);
    chunks.push(Uint8Array.from(chunk));
    length += chunk.length;
    if (length > limit) throw new RangeError("past the decode budget");
    if (chunk.length < CHUNK) return Buffer.concat(chunks);
  }
}

/** `stream` decoded, as pdf-lib does (no predictor is undone). Throws when it cannot be, or past the PDF's budget. */
export function decodedBytes(stream: PDFRawStream): Uint8Array {
  const { context } = stream.dict;
  const limit = left.get(context) ?? DECODE_BUDGET;
  if (limit < 0) throw new RangeError("past the decode budget");
  const each = (o: PDFObject | undefined): Array<PDFObject | undefined> =>
    o instanceof PDFArray ? o.asArray().map((x) => context.lookup(x)) : [o];
  const parms = each(stream.dict.lookup(PARMS));
  let bytes = stream.contents;
  try {
    each(stream.dict.lookup(FILTER)).forEach((filter, i) => {
      if (filter === undefined) return;
      bytes =
        filter === FLATE
          ? // Past the two-byte zlib header, so a wrong checksum is ignored, and a cut-off stream gives what it has, as with pdf-lib.
            inflateRawSync(bytes.subarray(2), { maxOutputLength: Math.max(1, limit), finishFlush: constants.Z_SYNC_FLUSH })
          : throughPdfLib(context, filter, parms[i], bytes, limit);
    });
  } catch (e) {
    if (e instanceof RangeError) left.set(context, -1);
    throw e;
  }
  left.set(context, limit - bytes.length);
  return bytes;
}

/** `stream` with its filters undone within the budget, for pdf-lib's own parsers to read. */
export function unfiltered(stream: PDFRawStream): PDFRawStream {
  const bytes = decodedBytes(stream);
  const dict = stream.dict.clone();
  dict.delete(FILTER);
  dict.delete(PARMS);
  return PDFRawStream.of(dict, bytes);
}
