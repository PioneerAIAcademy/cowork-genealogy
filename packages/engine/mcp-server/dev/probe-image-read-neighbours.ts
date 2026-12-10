/**
 * Probe: what does FamilySearch say about a page image when asked for JSON,
 * and does the image id it names, raised by one, open the next page?
 * Evidence for docs/specs/image-read-spec.md, "The pages before and after"
 * (issue #5219).
 *
 * Usage:
 *   npx tsx dev/probe-image-read-neighbours.ts <ark | resolver URL | dgs URL>...
 *
 * Examples:
 *   npx tsx dev/probe-image-read-neighbours.ts ark:/61903/3:1:33S7-9R5N-9TMG
 *   npx tsx dev/probe-image-read-neighbours.ts "https://www.familysearch.org/ark:/61903/3:1:3Q9M-C9PT-V9Q2-2?cc=2363041"
 *
 * For each input it prints:
 *  - the JSON answer's status, content type, `name`, `apid` and `childCount`;
 *  - the input's own bytes: where they finally came from after redirects,
 *    whether the JSON's `apid` is a segment of that URL's path, and whether
 *    their SHA-256 equals that of `dgs:<name>/dist.jpg` (is the page the JSON
 *    names the page whose bytes came back?);
 *  - the status of the image one id later and one id earlier.
 * It goes through the global `fetch`, as the engine does, and writes nothing.
 */
import { createHash } from "node:crypto";
import { LOCAL } from "../src/auth/principal.js";
import { getValidToken } from "../src/auth/refresh.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";

function resolverUrl(value: string): string {
  if (value.startsWith("http")) return value;
  return `https://www.familysearch.org/${value}`;
}

function shifted(imageId: string, by: number): string | undefined {
  const [group, sequence] = imageId.split("_");
  const n = Number(sequence) + by;
  return n < 1 ? undefined : `${group}_${String(n).padStart(sequence.length, "0")}`;
}

async function main(): Promise<void> {
  const inputs = process.argv.slice(2);
  if (inputs.length === 0) {
    console.error("Usage: npx tsx dev/probe-image-read-neighbours.ts <ark | resolver URL | dgs URL>...");
    process.exit(1);
  }
  const token = await getValidToken(LOCAL);
  const headers = (accept: string) => ({
    Authorization: `Bearer ${token}`,
    Accept: accept,
    "User-Agent": BROWSER_USER_AGENT,
  });

  for (const input of inputs) {
    const url = resolverUrl(input);
    const started = Date.now();
    const res = await fetch(url, { headers: headers("application/json"), redirect: "follow" });
    const contentType = res.headers.get("content-type");
    console.log(`\n${url}\n  JSON: ${res.status} ${contentType} in ${Date.now() - started} ms`);
    if (!contentType?.includes("json")) {
      await res.arrayBuffer();
      continue;
    }
    const body = (await res.json()) as { name?: unknown; apid?: unknown; childCount?: unknown };
    console.log(`  name ${JSON.stringify(body.name)}, apid ${JSON.stringify(body.apid)}, childCount ${JSON.stringify(body.childCount)}`);
    if (typeof body.name !== "string" || !/^\d+_\d+$/.test(body.name)) continue;

    const read = async (target: string) => {
      const image = await fetch(target, { headers: headers("image/*,*/*"), redirect: "follow" });
      const bytes = Buffer.from(await image.arrayBuffer());
      return { finalUrl: image.url, status: image.status, sha: createHash("sha256").update(bytes).digest("hex") };
    };
    const own = await read(url);
    const named = await read(`https://familysearch.org/das/v2/dgs:${body.name}/dist.jpg`);
    const finalPath = new URL(own.finalUrl).pathname;
    const apidInPath = typeof body.apid === "string" && body.apid !== "" && finalPath.split("/").includes(body.apid);
    console.log(`  bytes: ${own.status} from ${finalPath}`);
    console.log(`  apid is a segment of that path: ${apidInPath}`);
    console.log(`  same bytes as dgs:${body.name}: ${own.sha === named.sha} (sha256 ${own.sha.slice(0, 12)} / ${named.sha.slice(0, 12)})`);
    for (const [label, by] of [["next", 1], ["previous", -1]] as const) {
      const id = shifted(body.name, by);
      if (!id) {
        console.log(`  ${label}: none`);
        continue;
      }
      const image = await fetch(`https://familysearch.org/das/v2/dgs:${id}/dist.jpg`, {
        headers: headers("image/*,*/*"),
        redirect: "follow",
      });
      const bytes = (await image.arrayBuffer()).byteLength;
      console.log(`  ${label} ${id}: ${image.status} ${image.headers.get("content-type")} ${bytes} bytes`);
    }
  }
}

main();
