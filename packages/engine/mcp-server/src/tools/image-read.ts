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
import { dgsImageId, imageViewerUrl } from "../utils/ark.js";
import { memoryPageId, resolveMemoryArtifactUrl } from "../utils/memories.js";
import { MAX_INLINE_IMAGE_BYTES, checkCrop, shapeImage, type Crop } from "../utils/image-fit.js";

export interface ImageReadInput extends FsImageInput {
  /** Another name for `ark`: record_read returns a page image under it.
   *  Folded into `ark` before anything else reads the input. */
  imageArk?: string;
  crop?: Crop;
}

export interface ImageReadResult {
  url: string;
  /** FamilySearch viewer URL for the image. Absent for a Memory. */
  viewerUrl?: string;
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
  /** The page's own image id on its film (`004995614_02061`). Absent for a
   *  Memory, and for an ARK whose image id could not be tied to the page
   *  returned. */
  imageId?: string;
  /** The image ids before and after it on the film: pass one as `imageId` to
   *  read that page. No `previousImageId` for a film's first image. */
  previousImageId?: string;
  nextImageId?: string;
}

type Content =
  | { type: "image"; data: string; mimeType: string }
  | { type: "text"; text: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

const base64 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
const round = (n: number): number => Math.round(n * 1000) / 1000;

export async function imageReadTool(input: ImageReadInput, principal: Principal): Promise<Content[]> {
  input = foldImageArkInput(input, "image_read");
  const crop = input.crop === undefined ? undefined : checkCrop(input.crop);

  // A Memories page URL names no bytes: look the artifact up first, so the
  // synchronous resolver below only ever sees a bytes URL.
  const pageId = input.memoryArtifactUrl !== undefined ? memoryPageId(input.memoryArtifactUrl) : null;
  const forFetch =
    pageId !== null ? { ...input, memoryArtifactUrl: await resolveMemoryArtifactUrl(pageId, principal) } : input;
  const { url, label, fallbackUrl, memoryShape } = resolveFsImageInput(forFetch, "image_read");

  const { bytes, contentType, resolvedUrl, finalUrl } = await fetchFsImageBytes(url, fallbackUrl, principal, memoryShape);

  const viewerUrl = imageViewerUrl({ imageId: input.imageId, ark: input.ark }, extractImageContextQuery);

  if (contentType === "application/pdf") {
    if (crop) throw new RoutineAnswer(`${label} is a PDF, which cannot be cropped. Ask without crop.`);
    if (bytes.length > MAX_INLINE_IMAGE_BYTES) {
      throw new RoutineAnswer(
        `${label} is a PDF of ${(bytes.length / 1_000_000).toFixed(1)} MB, too large to return ` +
          `(the limit is ${MAX_INLINE_IMAGE_BYTES / 1000} KB). Open it at ${resolvedUrl}.`,
      );
    }
    const metadata: ImageReadResult = { url: resolvedUrl, mimeType: contentType, sizeBytes: bytes.length };
    return [
      { type: "resource", resource: { uri: resolvedUrl, mimeType: contentType, blob: base64(bytes) } },
      { type: "text", text: JSON.stringify(metadata) },
    ];
  }

  const shaped = shapeImage(bytes, contentType, label, crop);
  // The page's own place on its film: given, or inside a dgs: URL, or asked of
  // the ARK that served the bytes. A Memory has none: lookUpImageId asks only
  // an ARK's resolver URL.
  const pageImageId =
    input.imageId ?? dgsImageId(resolvedUrl) ?? (await lookUpImageId(resolvedUrl, finalUrl, principal));
  const metadata: ImageReadResult = {
    url: resolvedUrl,
    ...(viewerUrl ? { viewerUrl } : {}),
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
    "each is read by passing it as imageId. A PDF Memory comes back as the PDF. " +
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
    },
  },
};
