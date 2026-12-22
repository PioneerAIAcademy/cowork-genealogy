/**
 * Probe: can a PDF Memory over image_read's byte cap be read a few pages at a
 * time, by copying pages into a smaller PDF with pdf-lib?
 *
 * Evidence for image_read's `pages` parameter (#5233). Fetches one PDF Memory
 * the way image_read does, loads it with pdf-lib, and prints its page count,
 * the size of each one-page cut, and how many pages from each start fit under
 * MAX_INLINE_IMAGE_BYTES. Writes nothing.
 *
 * Requires a live FamilySearch session (run `dev/try-login.ts` first). Not
 * shipped in any artifact.
 *
 * Usage, from `packages/engine/mcp-server`:
 *   npx tsx dev/probe-pdf-memory-pages.ts [memoryArtifactUrl]
 * The default is the 39-page "Ulmer Family File" Memory (250011541).
 */
import { PDFDocument } from "pdf-lib";
import { LOCAL } from "../src/auth/principal.js";
import { fetchFsImageBytes, resolveFsImageInput } from "../src/utils/fs-image-fetch.js";
import { MAX_INLINE_IMAGE_BYTES } from "../src/utils/image-fit.js";

const DEFAULT_MEMORY =
  "https://sg30p0.familysearch.org/service/records/storage/dascloud/patron/v2/TH-7703-168138-21091-46/dist.pdf?ctx=ArtCtxPublic";

async function cutSize(source: PDFDocument, first: number, last: number): Promise<number> {
  const out = await PDFDocument.create();
  const indices = Array.from({ length: last - first + 1 }, (_, i) => first - 1 + i);
  for (const page of await out.copyPages(source, indices)) out.addPage(page);
  return (await out.save({ useObjectStreams: true })).length;
}

async function main(): Promise<void> {
  const memoryArtifactUrl = process.argv[2] ?? DEFAULT_MEMORY;
  const { url, fallbackUrl, memoryShape } = resolveFsImageInput({ memoryArtifactUrl }, "probe");
  const started = Date.now();
  const { bytes, contentType } = await fetchFsImageBytes(url, fallbackUrl, LOCAL, memoryShape);
  console.log(`fetched ${bytes.length} bytes (${contentType}) in ${Date.now() - started} ms`);

  const loadStarted = Date.now();
  const source = await PDFDocument.load(bytes, { updateMetadata: false });
  const pageCount = source.getPageCount();
  console.log(`pdf-lib loaded ${pageCount} pages in ${Date.now() - loadStarted} ms; cap ${MAX_INLINE_IMAGE_BYTES} bytes`);

  const single: number[] = [];
  for (let p = 1; p <= pageCount; p++) single.push(await cutSize(source, p, p));
  const sorted = [...single].sort((a, b) => a - b);
  console.log(
    `one-page cuts: min ${sorted[0]}, median ${sorted[Math.floor(sorted.length / 2)]}, max ${sorted[sorted.length - 1]}; ` +
      `over the cap: ${single.filter((s) => s > MAX_INLINE_IMAGE_BYTES).length}`,
  );
  console.log("page\tone-page\tpages that fit from here");
  for (let first = 1; first <= pageCount; first++) {
    let fit = 0;
    for (let last = first; last <= pageCount; last++) {
      if ((await cutSize(source, first, last)) > MAX_INLINE_IMAGE_BYTES) break;
      fit = last - first + 1;
    }
    console.log(`${first}\t${single[first - 1]}\t${fit}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
