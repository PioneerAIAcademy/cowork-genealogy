/**
 * Probe — how volume_search can tell which volumes this user cannot view
 * (issue #5340).
 *
 * Runs the body volume_search sends (same place representations, same-site
 * places included) twice, with and without `permissionCheck: "IMAGE"`, reading
 * every page of each through `fetchAllGroups`. Then:
 *   1. counts the volumes only the unchecked search returns;
 *   2. tabulates `childCount === 0` among hidden and kept volumes, and whether
 *      any volume's `childCount` differs between the two searches;
 *   3. for up to --sample hidden volumes and one kept one, lists the volume's
 *      images (`artifact/group/<id>/children/names`) and fetches one.
 *
 * VANTAGE POINT MATTERS. Run as a patron from OUTSIDE the FamilySearch network.
 * Inside it both searches return every volume and the probe shows nothing.
 *
 * Usage:
 *   cd packages/engine/mcp-server
 *   npx tsx dev/probe-volume-permission.ts --standardPlace "Cheshire, England, United Kingdom" --startYear 1800 --endYear 1850
 *   npx tsx dev/probe-volume-permission.ts --standardPlace "Wayne, Ohio, United States" --allYears
 *
 * RESULTS (2026-12-14, an ordinary patron account outside the network): see
 * docs/specs/volume-search-tool-spec.md, "Which volumes this user can view".
 */

import { LOCAL } from "../src/auth/principal.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import {
  placeIdToRepIds,
  resolveStandardPlaceToPlaceId,
  sameSitePlaces,
} from "../src/utils/place-resolver.js";
import { fetchAllGroups } from "../src/utils/volume-rollup.js";
import type {
  MetadataRmsSearchRequest,
  MetadataRmsSearchResponse,
} from "../src/types/volume-search.js";

const RMS = "https://sg30p0.familysearch.org/service/records/rms";
const HEADERS = {
  Accept: "application/json",
  "User-Agent": BROWSER_USER_AGENT,
  "FS-User-Agent-Chain": "chesworth",
};

const args = process.argv.slice(2);
const arg = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i !== -1 ? args[i + 1] : undefined;
};
const standardPlace = arg("--standardPlace") ?? "Freeborn, Minnesota, United States";
const allYears = args.includes("--allYears");
const startYear = Number(arg("--startYear") ?? 1870);
const endYear = Number(arg("--endYear") ?? 1900);
const sample = Number(arg("--sample") ?? 5);

async function search(body: MetadataRmsSearchRequest): Promise<MetadataRmsSearchResponse> {
  const response = await fsFetch(LOCAL, `${RMS}/group-service/group/search`, {
    method: "PUT",
    headers: { ...HEADERS, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`${response.status} ${await response.text().catch(() => "")}`.slice(0, 300));
  }
  return (await response.json()) as MetadataRmsSearchResponse;
}

/** How many images the image service lists for a volume, and the status of
 *  fetching one of them. */
async function tryImage(id: string): Promise<string> {
  const list = await fsFetch(LOCAL, `${RMS}/artifact/group/${id}/children/names`, { headers: HEADERS });
  if (!list.ok) return `children ${list.status}`;
  const images = Object.values((await list.json()) as Record<string, unknown>).filter(
    (v): v is string => typeof v === "string",
  );
  if (images.length === 0) return "children 0";
  const image = images[Math.min(2, images.length - 1)];
  const fetched = await fsFetch(LOCAL, `https://familysearch.org/das/v2/dgs:${image}/dist.jpg`, {
    headers: { ...HEADERS, Accept: "image/jpeg,*/*" },
  });
  await fetched.arrayBuffer().catch(() => undefined);
  return `children ${images.length}, image ${image} -> ${fetched.status}`;
}

const resolution = await resolveStandardPlaceToPlaceId(standardPlace);
if (resolution.kind !== "resolved") {
  console.error(`Could not resolve ${standardPlace}: ${resolution.kind}`);
  process.exit(1);
}
const own = await placeIdToRepIds(resolution.placeId);
const sameSite = await sameSitePlaces(resolution.placeId).catch(() => []);
const repIds = [...new Set([...own, ...sameSite.flatMap((p) => p.repIds)])];

const base: MetadataRmsSearchRequest = {
  coverage: {
    placeRepIds: repIds.map(Number).filter((n) => !Number.isNaN(n)),
    ...(allYears ? {} : { fromDateString: `${startYear}-01-01`, toDateString: `${endYear}-12-31` }),
  },
  types: ["NATURAL"],
  returnChildCounts: true,
  active: true,
  pageSize: 50,
};

const [plain, checked] = await Promise.all([
  fetchAllGroups(base, LOCAL, search),
  fetchAllGroups({ ...base, permissionCheck: "IMAGE" }, LOCAL, search),
]);

const checkedByName = new Map(checked.groups.map((g) => [g.groupName, g]));
const plainNames = new Set(plain.groups.map((g) => g.groupName));
const hidden = plain.groups.filter((g) => !checkedByName.has(g.groupName));
const kept = plain.groups.filter((g) => checkedByName.has(g.groupName));
const zero = (g: { childCount?: number }) => g.childCount === 0;

console.log(`Place: ${standardPlace}, ${allYears ? "all years" : `${startYear}-${endYear}`}`);
console.log(`Without permissionCheck: totalCount ${plain.total}, read ${plain.groups.length}, complete ${plain.complete}`);
console.log(`With permissionCheck IMAGE: totalCount ${checked.total}, read ${checked.groups.length}, complete ${checked.complete}`);
console.log(`Hidden by the check: ${hidden.length}; returned only with it: ${checked.groups.filter((g) => !plainNames.has(g.groupName)).length}`);
console.log(`Hidden with childCount 0: ${hidden.filter(zero).length} of ${hidden.length}`);
console.log(`Kept with childCount 0: ${kept.filter(zero).length} of ${kept.length}`);
console.log(`childCount differs between the searches: ${kept.filter((g) => checkedByName.get(g.groupName)?.childCount !== g.childCount).length}`);
console.log(`childCount absent: ${plain.groups.filter((g) => g.childCount == null).length}`);

for (const g of hidden.slice(0, sample)) {
  console.log(`hidden ${g.id} (${g.groupName}): ${await tryImage(g.id)}`);
}
const firstKept = kept.find((g) => (g.childCount ?? 0) > 0);
if (firstKept) console.log(`kept   ${firstKept.id} (${firstKept.groupName}): ${await tryImage(firstKept.id)}`);
