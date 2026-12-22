import type { Principal } from "../auth/principal.js";
import { RoutineAnswer } from "../tool-result.js";
import {
  resolveFsImageInput,
  fetchFsImageBytes,
  extractImageContextQuery,
  foldImageArkInput,
  lookUpImageId,
  neighbourImageIds,
  type FsImageInput,
} from "../utils/fs-image-fetch.js";
import { arkToUrl, dgsImageId, imageViewerUrl } from "../utils/ark.js";
import { lookUpFilmImageArk } from "../utils/film-image-ark.js";
import { memoryPageId, resolveMemoryArtifactUrl } from "../utils/memories.js";
import { checkCrop, shapeImage, MAX_INLINE_IMAGE_BYTES, type Crop } from "../utils/image-fit.js";
import { checkPages, readPdfPages, type PageRange } from "../utils/pdf-pages.js";
import { pageText, requireWholeNumber } from "../utils/text-page.js";
import { TOOL_RESULT_CHAR_BUDGET } from "../constants.js";

export interface ImageReadInput extends FsImageInput {
  /** Another name for `ark`: record_read returns a page image under it.
   *  Folded into `ark` before anything else reads the input. */
  imageArk?: string;
  crop?: Crop;
  /** For a PDF Memory: the pages to return, 1-based. */
  pages?: PageRange;
  /** With imageId: how many pages to read, from imageId on along its film. */
  imageCount?: number;
  /** For a text Memory: the character to start the part at, 0-based. */
  offset?: number;
}

export interface ImageReadResult {
  url: string;
  /** FamilySearch viewer URL for the image. Absent for a Memory. */
  viewerUrl?: string;
  /** The page's persistent image ARK (ark:/61903/3:1:…), for a page read by
   *  imageId whose ARK could be looked up. */
  imageArk?: string;
  mimeType: string;
  sizeBytes: number;
  /** The page's own pixel size. */
  pageWidth?: number;
  pageHeight?: number;
  /** The returned image's pixel size. */
  width?: number;
  height?: number;
  /** The part of the page returned, as fractions of its width and height. */
  region?: Crop;
  /** The page's own image id on its film (NUMBER_NUMBER). Absent for a
   *  Memory, and for an ARK whose image id could not be tied to the page
   *  returned. */
  imageId?: string;
  /** The image ids before and after it on the film: pass one as `imageId` to
   *  read that page. No `previousImageId` for a film's first image. */
  previousImageId?: string;
  nextImageId?: string;
  /** A PDF's page count, when it could be read. */
  pageCount?: number;
  /** The PDF pages returned, when not the whole file. */
  pages?: { first: number; last: number };
  /** The first page after the returned run, within the pages asked for. */
  nextPage?: number;
  /** The returned PDF leaves out the programs of its simple fonts; a viewer draws that text in a stand-in font. */
  fontsLeftOut?: true;
  /** How many JPEG images in the returned PDF were re-encoded smaller. */
  imagesShrunk?: number;
  /** A text Memory returned in parts, or asked for with `offset`: the story's
   *  length, where this part starts, whether more follows, and where. */
  totalChars?: number;
  offset?: number;
  truncated?: boolean;
  nextOffset?: number;
}

type Content =
  | { type: "image"; data: string; mimeType: string }
  | { type: "text"; text: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

/** How long, once the image is in hand, the read waits for its image ARK. Past
 *  it the answer goes without `imageArk`; the lookup runs on and keeps its
 *  answer for the next read of the page. */
export const IMAGE_ARK_WAIT_MS = 1_500;

/** The most pages one read by `imageCount` returns. They share one answer's
 *  MAX_INLINE_IMAGE_BYTES, so each page is held to that cap divided by the count. */
export const MAX_IMAGE_COUNT = 3;

/** The promise's value, or undefined if it has not settled within `ms`. */
async function settledWithin<T>(promise: Promise<T | undefined>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
const round = (n: number): number => Math.round(n * 1000) / 1000;

function checkImageCount(input: ImageReadInput): number {
  const count = input.imageCount;
  if (count === undefined) return 1;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_IMAGE_COUNT) {
    throw new RoutineAnswer(
      `imageCount needs a whole number from 1 to ${MAX_IMAGE_COUNT}. Received ${typeof count === "number" ? String(count) : (JSON.stringify(count) ?? String(count))}.`,
    );
  }
  if (count === 1) return count;
  // Exactly one of imageId, ark and memoryArtifactUrl, as for any read.
  resolveFsImageInput(input, "image_read");
  if (input.imageId === undefined) {
    throw new RoutineAnswer("imageCount reads pages along a film, so it needs imageId. Ask without imageCount, or by imageId.");
  }
  if (input.crop !== undefined || input.pages !== undefined || input.offset !== undefined) {
    throw new RoutineAnswer(
      "imageCount reads whole pages and cannot be used with crop, pages or offset. Ask without one of them.",
    );
  }
  return count;
}

/** `imageId` and the `count` - 1 image ids after it on its film. */
function imageIdsFrom(imageId: string, count: number): string[] {
  const ids = [imageId];
  while (ids.length < count) {
    const next = neighbourImageIds(ids[ids.length - 1]).nextImageId;
    if (next === undefined) throw new RoutineAnswer(`imageId ${imageId} has no image id after it to read on to. Ask without imageCount.`);
    ids.push(next);
  }
  return ids;
}

/** The story's words, in the charset the response named, else (or when the
 *  label is one TextDecoder does not know) UTF-8. */
function decodeText(bytes: Uint8Array, charset: string | undefined): string {
  try {
    return new TextDecoder(charset ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

/** The most a text Memory's part may take once JSON-escaped: the shared budget
 *  less the rest of the answer, its two blocks' wrapping and the metadata with
 *  every paging field present at the story's full length, its largest. */
function textPartBudget(base: ImageReadResult, totalChars: number): number {
  const largest: ImageReadResult = { ...base, totalChars, offset: totalChars, truncated: false, nextOffset: totalChars };
  const rest = JSON.stringify([
    { type: "text", text: "" },
    { type: "text", text: JSON.stringify(largest) },
  ]).length;
  return TOOL_RESULT_CHAR_BUDGET - rest;
}

export async function imageReadTool(input: ImageReadInput, principal: Principal): Promise<Content[]> {
  input = foldImageArkInput(input, "image_read");
  const count = checkImageCount(input);
  if (count === 1) return readOne(input, principal, MAX_INLINE_IMAGE_BYTES);

  // The pages are read side by side. The first page's error is thrown as soon as it
  // comes; a later page that fails is named in its place, and the pages after it follow.
  const ids = imageIdsFrom(input.imageId as string, count);
  const cap = Math.floor(MAX_INLINE_IMAGE_BYTES / count);
  const pending = ids.map((imageId) => readOne({ imageId }, principal, cap));
  const settled = Promise.allSettled(pending);
  await pending[0];
  const content: Content[] = [];
  for (const [i, read] of (await settled).entries()) {
    if (read.status === "fulfilled") {
      content.push(...read.value);
      continue;
    }
    const reason = read.reason instanceof Error ? read.reason.message : String(read.reason);
    content.push({ type: "text", text: JSON.stringify({ notRead: ids[i], ...neighbourImageIds(ids[i]), reason }) });
  }
  return content;
}

async function readOne(input: ImageReadInput, principal: Principal, cap: number): Promise<Content[]> {
  const crop = input.crop === undefined ? undefined : checkCrop(input.crop);
  const pages = input.pages === undefined ? undefined : checkPages(input.pages);
  const offset = input.offset === undefined ? undefined : requireWholeNumber("offset", input.offset, 0);

  // A Memories page URL names no bytes: look the artifact up first, so the
  // synchronous resolver below only ever sees a bytes URL.
  const pageId = input.memoryArtifactUrl !== undefined ? memoryPageId(input.memoryArtifactUrl) : null;
  const forFetch =
    pageId !== null ? { ...input, memoryArtifactUrl: await resolveMemoryArtifactUrl(pageId, principal) } : input;
  const { url, label, fallbackUrl, memoryShape } = resolveFsImageInput(forFetch, "image_read");

  // A page read by imageId has a persistent ARK to cite; it is looked up beside
  // the image read, and waited for at most IMAGE_ARK_WAIT_MS after it. It never throws.
  const imageArkLookup = input.imageId !== undefined ? lookUpFilmImageArk(input.imageId, principal) : undefined;

  const { bytes, contentType, charset, resolvedUrl, finalUrl } = await fetchFsImageBytes(url, fallbackUrl, principal, memoryShape);
  if (offset !== undefined && contentType !== "text/plain") {
    throw new RoutineAnswer(`${label} is ${contentType}, not a text Memory: offset is only for a text Memory. Ask without offset.`);
  }

  const imageArk = imageArkLookup ? await settledWithin(imageArkLookup, IMAGE_ARK_WAIT_MS) : undefined;
  const viewerUrl = imageArk
    ? arkToUrl(imageArk)
    : imageViewerUrl({ imageId: input.imageId, ark: input.ark }, extractImageContextQuery);

  if (contentType === "application/pdf") {
    if (crop) throw new RoutineAnswer(`${label} is a PDF, which cannot be cropped. Ask without crop.`);
    const pdf = await readPdfPages(bytes, label, resolvedUrl, pages);
    const metadata: ImageReadResult = {
      url: resolvedUrl,
      mimeType: contentType,
      sizeBytes: pdf.bytes.length,
      ...(pdf.pageCount !== undefined ? { pageCount: pdf.pageCount } : {}),
      ...(pdf.pages ? { pages: pdf.pages } : {}),
      ...(pdf.nextPage !== undefined ? { nextPage: pdf.nextPage } : {}),
      ...(pdf.fontsLeftOut ? { fontsLeftOut: pdf.fontsLeftOut } : {}),
      ...(pdf.imagesShrunk !== undefined ? { imagesShrunk: pdf.imagesShrunk } : {}),
    };
    const uri = pdf.pages ? `${resolvedUrl}#pages=${pdf.pages.first}-${pdf.pages.last}` : resolvedUrl;
    return [
      { type: "resource", resource: { uri, mimeType: contentType, blob: base64(pdf.bytes) } },
      { type: "text", text: JSON.stringify(metadata) },
    ];
  }

  if (pages) {
    throw new RoutineAnswer(`${label} is ${contentType}, not a PDF: pages is only for a PDF Memory. Ask without pages.`);
  }

  if (contentType === "text/plain") {
    if (crop) throw new RoutineAnswer(`${label} is a text Memory, which cannot be cropped. Ask without crop.`);
    const text = decodeText(bytes, charset);
    const base: ImageReadResult = { url: resolvedUrl, mimeType: contentType, sizeBytes: bytes.length };
    const { content, paging } = pageText(text, offset, textPartBudget(base, text.length));
    const metadata: ImageReadResult = { ...base, ...paging };
    return [
      { type: "text", text: content },
      { type: "text", text: JSON.stringify(metadata) },
    ];
  }
  const shaped = shapeImage(bytes, contentType, label, crop, cap);
  // The page's own place on its film: given, or inside a dgs: URL, or asked of
  // the ARK that served the bytes. A Memory has none: lookUpImageId asks only
  // an ARK's resolver URL.
  const pageImageId =
    input.imageId ?? dgsImageId(resolvedUrl) ?? (await lookUpImageId(resolvedUrl, finalUrl, principal));
  const metadata: ImageReadResult = {
    url: resolvedUrl,
    ...(viewerUrl ? { viewerUrl } : {}),
    ...(imageArk ? { imageArk } : {}),
    mimeType: shaped.mimeType,
    sizeBytes: shaped.bytes.length,
    ...(shaped.pageWidth !== undefined ? { pageWidth: shaped.pageWidth, pageHeight: shaped.pageHeight } : {}),
    ...(shaped.width !== undefined ? { width: shaped.width, height: shaped.height } : {}),
    region: {
      left: round(shaped.region.left),
      top: round(shaped.region.top),
      right: round(shaped.region.right),
      bottom: round(shaped.region.bottom),
    },
    ...(pageImageId ? { imageId: pageImageId, ...neighbourImageIds(pageImageId) } : {}),
  };
  return [
    { type: "image", data: base64(shaped.bytes), mimeType: shaped.mimeType },
    { type: "text", text: JSON.stringify(metadata) },
  ];
}

const cropSide = (side: string): object => ({
  type: "number",
  minimum: 0,
  maximum: 1,
  description: `The crop's ${side} edge, as a fraction of the page.`,
});

export const imageReadToolSchema = {
  name: "image_read",
  description:
    "Fetch a FamilySearch page image or a Memory and return it to read. Provide exactly one of imageId, ark or " +
    "memoryArtifactUrl. The whole page comes back shrunk to fit the model's image limits, with its pixel size. " +
    "To read small or faint writing, call again with crop: a box given as fractions of the whole page (0 to 1), " +
    "read off the full-page image; to zoom inside a crop, map through its `region`. The crop comes back at the highest resolution the limits allow, slightly " +
    "widened, and `region` says which part of the page it covers. An entry can run onto the next page: " +
    "`nextImageId` and `previousImageId`, when present, are the pages after and before this one on its film, and " +
    "each is read by passing it as imageId. To read pages in order, pass imageCount with imageId: up to " +
    `${MAX_IMAGE_COUNT} pages from imageId on come back in one answer, each image followed by its own metadata, ` +
    "smaller than a single read; read on from the last page's `nextImageId`. For a page read by imageId, `imageArk`, when present, is the page's " +
    "persistent image ARK: cite it rather than a film viewer link. " +
    "A PDF Memory comes back as the PDF, with its `pageCount`; one too " +
    "large to return whole comes back as the longest run of pages that fits, from pages.first (default 1) to " +
    "pages.last (default its last page), and `nextPage`, when present, is the page to pass as pages.first next. " +
    "A text Memory (a story) comes back as its text; one too long for one answer comes back a part at a time: " +
    "the metadata then carries `totalChars`, `offset`, `truncated` and `nextOffset`, and when `truncated` is " +
    "true, call again with `offset: nextOffset` until it is false. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      imageId: {
        type: "string",
        description:
          "FamilySearch Image Group Number of the form NUMBER_NUMBER " +
          "(an image group number, an underscore, and an image sequence " +
          "number), e.g. 004884748_02613. Feed an imageId from image_search directly.",
      },
      ark: {
        type: "string",
        description:
          "A FamilySearch document-image ARK, when no imageId is available " +
          "— ark:/61903/3:1:... or 3:2:... (e.g. from fulltext_search's " +
          "`id` or record_read's `imageArk`), a bare 3:1:.../3:2:... id, an unprefixed XXXX-XXXX-XXXX-X " +
          "id (treated as 3:1:), a full resolver URL for one, " +
          "or an already-resolved DeepZoomCloud (ending in /$dist) or DGS " +
          "(dgs:.../dist.jpg) distribution URL. " +
          "IMPORTANT: some document-image ARKs are waypoints into a multi-image " +
          "film/register — the bare ARK can silently resolve to the WRONG image " +
          "within that group. If the record was reached via a FamilySearch page " +
          "URL carrying i=/cc=/groupId= query parameters (e.g. from the browser or " +
          "a citation), pass the FULL URL including them, not just the bare ARK — " +
          "those parameters are preserved and select the correct image.",
      },
      imageCount: {
        type: "integer",
        minimum: 1,
        maximum: MAX_IMAGE_COUNT,
        description:
          "Optional, with imageId only. How many pages to read, from imageId on along its film, in one answer " +
          `(1 to ${MAX_IMAGE_COUNT}; default 1). A page that cannot be read is named in its place by \`notRead\`, with the reason and its \`nextImageId\`.`,
      },
      memoryArtifactUrl: {
        type: "string",
        description:
          "A FamilySearch Memory: its page URL (https://www.familysearch.org/photos/artifacts/<id> or " +
          "/memories/<id>, as person_read's memory sources give it) or its file URL on sg30p0.familysearch.org.",
      },
      crop: {
        type: "object",
        description: "Optional. The part of the page to return, as fractions of its width and height.",
        properties: {
          left: cropSide("left"),
          top: cropSide("top"),
          right: cropSide("right"),
          bottom: cropSide("bottom"),
        },
        required: ["left", "top", "right", "bottom"],
      },
      pages: {
        type: "object",
        description: "Optional, for a PDF Memory only. The pages to return, numbered from 1.",
        properties: {
          first: { type: "integer", minimum: 1, description: "The first page to return." },
          last: {
            type: "integer",
            minimum: 1,
            description: "The last page to return; omitted, as many pages as fit after first.",
          },
        },
        required: ["first"],
      },
      offset: {
        type: "number",
        description:
          "Optional, for a text Memory only. 0-based character offset to start reading from. Default 0. When a " +
          "result says `truncated: true`, pass its `nextOffset` here to read the next part. Must be a " +
          "non-negative whole number.",
      },
    },
  },
};
