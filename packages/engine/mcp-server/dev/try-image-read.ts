/**
 * Smoke test for the image_read tool: prints the metadata and writes the image (or PDF) it returned.
 *
 * Usage:
 *   npx tsx dev/try-image-read.ts <imageId | ark | memory URL> [--crop left,top,right,bottom] [--out file]
 *
 * Examples:
 *   npx tsx dev/try-image-read.ts 004884748_02613
 *   npx tsx dev/try-image-read.ts ark:/61903/3:1:33SQ-GYBG-SFV --crop 0,0.4,1,0.55 --out /tmp/crop.jpg
 *   npx tsx dev/try-image-read.ts https://www.familysearch.org/photos/artifacts/12345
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
const value = args[0];
if (!value) {
  console.error("Usage: npx tsx dev/try-image-read.ts <imageId | ark | memory URL> [--crop l,t,r,b] [--out file]");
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

const started = Date.now();
const content = await imageReadTool({ ...input, ...(crop ? { crop } : {}) }, LOCAL);
for (const c of content) {
  if (c.type === "text") console.log(c.text);
  else {
    const data = c.type === "image" ? c.data : c.resource.blob;
    const bytes = Buffer.from(data, "base64");
    console.log(`${c.type}: ${bytes.length} bytes (${data.length} base64 chars)`);
    if (out) writeFileSync(out, bytes);
  }
}
console.log(`(${Date.now() - started} ms; rss ${Math.round(process.memoryUsage().rss / 1e6)} MB)`);
