/**
 * Probe: peak memory of concurrent image_read calls on one large page. The
 * shrink runs synchronously, so one process holds one decoded page at a time;
 * measured 2026-12-06: 8 calls on a 4302×4556 census page, peak rss 312 MB,
 * the same as one call.
 *
 * Usage: npx tsx dev/probe-image-read-memory.ts [ark] [calls]
 */
import { LOCAL } from "../src/auth/principal.js";
import { imageReadTool } from "../src/tools/image-read.js";

async function main(): Promise<void> {
  const ark = process.argv[2] ?? "ark:/61903/3:1:33SQ-GYBG-SFV";
  const n = Number(process.argv[3] ?? 8);
  let peak = 0;
  const t = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
  const base = process.memoryUsage().rss;
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: n }, (_, i) =>
      imageReadTool({ ark, ...(i % 2 ? { crop: { left: 0, top: 0.4 + i / 100, right: 1, bottom: 0.6 } } : {}) }, LOCAL),
    ),
  );
  clearInterval(t);
  console.log(`${n} calls in ${Date.now() - t0} ms; rss before ${Math.round(base / 1e6)} MB, peak ${Math.round(peak / 1e6)} MB`);
}

void main();
