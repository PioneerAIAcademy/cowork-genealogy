/**
 * Smoke test for the image_read tool: prints the metadata and writes the image (or PDF) it returned.
 * With --walk, a PDF Memory is read from --pages (or page 1) by following nextPage to its last page.
 * With --count n, n pages are read from an imageId on (imageCount); --out names one file per page.
 *
 * Usage:
 *   npx tsx dev/try-image-read.ts <imageId | ark | memory URL> [--crop left,top,right,bottom] [--pages first[,last]] [--walk] [--count n] [--out file]
 *
 * Examples:
 *   npx tsx dev/try-image-read.ts 004884748_02613
 *   npx tsx dev/try-image-read.ts 004884748_02613 --count 3 --out /tmp/page.jpg
 *   npx tsx dev/try-image-read.ts ark:/61903/3:1:33SQ-GYBG-SFV --crop 0,0.4,1,0.55 --out /tmp/crop.jpg
 *   npx tsx dev/try-image-read.ts https://www.familysearch.org/photos/artifacts/12345
 *   npx tsx dev/try-image-read.ts https://www.familysearch.org/photos/artifacts/250011541 --walk
 */
import { writeFileSync } from "node:fs";
import { LOCAL } from "../src/auth/principal.js";
import { imageReadTool } from "../src/tools/image-read.js";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const cropArg = flag("--crop");
const out = flag("--out");
const pagesArg = flag("--pages");
const countArg = flag("--count");
const imageCount = countArg === undefined ? undefined : Number(countArg);
const walk = args.includes("--walk");
if (walk) args.splice(args.indexOf("--walk"), 1);
const value = args[0];
if (!value) {
  console.error("Usage: npx tsx dev/try-image-read.ts <imageId | ark | memory URL> [--crop l,t,r,b] [--pages f[,l]] [--walk] [--count n] [--out file]");
  process.exit(1);
}
const crop = cropArg
  ? (([left, top, right, bottom]) => ({ left, top, right, bottom }))(cropArg.split(",").map(Number))
  : undefined;

const input = /^\d+_\d+$/.test(value)
  ? { imageId: value }
  : /familysearch\.org\/(photos\/artifacts|memories)\/|sg30p0\.familysearch\.org\/.+\/dist\./.test(value)
    ? { memoryArtifactUrl: value }
    : { ark: value };

const pagesOf = (spec: string) => (([first, last]) => (last === undefined ? { first } : { first, last }))(spec.split(",").map(Number));
let pages = pagesArg ? pagesOf(pagesArg) : undefined;
for (let call = 1; ; call++) {
  const started = Date.now();
  const content = await imageReadTool(
    { ...input, ...(crop ? { crop } : {}), ...(pages ? { pages } : {}), ...(imageCount !== undefined ? { imageCount } : {}) },
    LOCAL,
  );
  let next: number | undefined;
  let page = 0;
  for (const c of content) {
    if (c.type === "text") {
      console.log(c.text);
      const meta = JSON.parse(c.text) as { nextPage?: number; notRead?: string };
      next = meta.nextPage;
      if (meta.notRead !== undefined) page += 1;
    } else {
      const data = c.type === "image" ? c.data : c.resource.blob;
      const bytes = Buffer.from(data, "base64");
      console.log(`${c.type}: ${bytes.length} bytes (${data.length} base64 chars)`);
      page += 1;
      const file = walk
        ? out?.replace(/(\.\w+)?$/, `-${call}$1`)
        : imageCount !== undefined && imageCount > 1
          ? out?.replace(/(\.\w+)?$/, `-${page}$1`)
          : out;
      if (file) writeFileSync(file, bytes);
    }
  }
  console.log(`(${Date.now() - started} ms; rss ${Math.round(process.memoryUsage().rss / 1e6)} MB)`);
  if (!walk || next === undefined) break;
  pages = { first: next };
}
