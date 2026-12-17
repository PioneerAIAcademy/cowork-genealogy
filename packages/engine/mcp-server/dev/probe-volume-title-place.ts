/**
 * Probe — volumes catalogued at a broader place whose title names the place
 * asked for (issue #5276).
 *
 * Reads every volume a place, years and group match (as volume_search's
 * titleContains does), counts how many carry a title, tallies the places their
 * coverages name, prints the first five, and prints every volume matching --grep.
 *
 * Usage:
 *   cd packages/engine/mcp-server
 *   npx tsx dev/probe-volume-title-place.ts --standardPlace "Norway" --startYear 1910 --endYear 1910 --group Census --grep Nerstrand
 *
 * RESULTS (2026-12-17): 2,185 volumes, all titled, every coverage at
 * placeRepId 40 ("Norway"), read in about 9.6 s; one match, 122925348,
 * "Nerstrand, Norge, Folketelling". See docs/specs/volume-search-tool-spec.md,
 * "Volumes named only in their title".
 */

import { LOCAL } from "../src/auth/principal.js";
import { conceptIdsForGroups } from "../src/utils/record-type-groups.js";
import {
  placeIdToRepIds,
  resolveStandardPlaceToPlaceId,
} from "../src/utils/place-resolver.js";
import { fetchAllGroups } from "../src/utils/volume-rollup.js";
import type { MetadataRmsSearchRequest, MetadataRmsSearchResponse } from "../src/types/volume-search.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import type { Principal } from "../src/auth/principal.js";

async function search(body: MetadataRmsSearchRequest, principal: Principal): Promise<MetadataRmsSearchResponse> {
  const r = await fsFetch(principal, "https://sg30p0.familysearch.org/service/records/rms/group-service/group/search", {
    method: "PUT",
    headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": BROWSER_USER_AGENT, "FS-User-Agent-Chain": "chesworth" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 300)}`);
  return (await r.json()) as MetadataRmsSearchResponse;
}

const args = process.argv.slice(2);
const arg = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i !== -1 ? args[i + 1] : undefined;
};
const standardPlace = arg("--standardPlace") ?? "Norway";
const startYear = arg("--startYear");
const endYear = arg("--endYear");
const group = arg("--group");
const grep = arg("--grep");

async function main(): Promise<void> {
  const res = await resolveStandardPlaceToPlaceId(standardPlace);
  if (res.kind !== "resolved") throw new Error(`${standardPlace}: ${res.kind}`);
  const repIds = await placeIdToRepIds(res.placeId);
  const body: MetadataRmsSearchRequest = {
    coverage: {
      placeRepIds: repIds.map(Number),
      ...(startYear ? { fromDateString: `${startYear}-01-01` } : {}),
      ...(endYear ? { toDateString: `${endYear}-12-31` } : {}),
      ...(group ? { recordTypeConceptIds: conceptIdsForGroups([group]) } : {}),
    },
    types: ["NATURAL"],
    returnChildCounts: true,
    active: true,
    pageSize: 50,
  };
  const started = Date.now();
  const { groups, total, complete } = await fetchAllGroups(body, LOCAL, search);
  console.log(`total ${total} complete ${complete}`);
  console.log(`placeId ${res.placeId}, ${repIds.length} reps, ${groups.length} volumes, ${Date.now() - started} ms`);
  const titled = groups.filter((g) => g.title).length;
  console.log(`with title: ${titled}`);
  const placeSets = new Map<string, number>();
  for (const g of groups) {
    for (const c of g.coverages ?? []) {
      const k = String((c as { place?: unknown }).place ?? null);
      placeSets.set(k, (placeSets.get(k) ?? 0) + 1);
    }
  }
  console.log("coverage place sets (top 10):", [...placeSets.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10));
  for (const g of groups.slice(0, 5)) console.log(JSON.stringify(g).slice(0, 700));
  if (grep) {
    const re = new RegExp(grep, "i");
    for (const g of groups.filter((x) => re.test(JSON.stringify(x)))) {
      console.log("MATCH", JSON.stringify(g).slice(0, 1200));
    }
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
