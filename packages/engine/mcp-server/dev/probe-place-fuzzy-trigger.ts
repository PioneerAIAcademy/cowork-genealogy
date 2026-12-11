/**
 * Probe (#4315, #5336): which queries get place_search's "no place named"
 * reason?
 *
 * FamilySearch's Places API no longer does fuzzy matching (name:Brixtol~
 * returned 204 on 2026-12-10), so place_search keeps the exact answer. When the
 * exact query matched only a qualifier ("Sierkopas, Germany" -> Germany), the
 * verdict carries a reason saying FamilySearch found no place named the leaf.
 *
 * For each labelled query this prints the exact hits and what the shipped
 * place_search returns: its verdict and reason. `want` is the hand label: true
 * when the reason should appear (a missing or misspelled leaf the exact query
 * did not find), false when it found the place itself. The first line says whether
 * a fuzzy query still returns 204, so the next reader sees if fuzzy comes back.
 *
 *   npx tsx dev/probe-place-fuzzy-trigger.ts
 */
import { searchPlace } from "../src/utils/place-api.js";
import { placeSearchTool } from "../src/tools/place-search.js";
import { fetchWithRetry } from "../src/utils/http.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";

const fuzzy = await fetchWithRetry(
  "https://api.familysearch.org/platform/places/search?q=name:Brixtol~",
  { headers: { Accept: "application/x-gedcomx-atom+json", "User-Agent": BROWSER_USER_AGENT } },
);
console.log(`name:Brixtol~ -> HTTP ${fuzzy.status}${fuzzy.status === 204 ? " (fuzzy still off)" : " (fuzzy may be back)"}`);

const CORPUS: Array<[string, boolean, string]> = [
  // Missing or misspelled leaf, valid context: the exact query matches only a qualifier.
  ["Sierkopas, Germany", true, "missing leaf"],
  ["Helvesieck, Germany", true, "missing leaf"],
  ["Brixtol, England", true, "typo"],
  ["Philidelphia, Pennsylvania", true, "typo"],
  ["Chicgo, Illinois", true, "typo"],
  ["Manchster, England", true, "typo"],
  ["Liverpol, England", false, "typo the exact path already corrects"],
  ["Rehrersberg, Pennsylvania", true, "typo"],
  ["Tulpehockan, Berks, Pennsylvania", true, "typo"],
  ["Stockhom, Sweden", true, "typo"],
  ["Amsterdm, Netherlands", true, "typo"],
  ["Coshoctan, Ohio", false, "typo the exact path already corrects"],
  ["Xqzwvillage, Germany", true, "missing leaf, fuzzy finds nothing either"],
  ["Limerik, Ireland", true, "typo"],
  ["Bojnica, Slovakia", true, "typo"],
  // Historical or alternate names: the exact path already answers correctly.
  ["Pressburg, Hungary", false, "historical"],
  // Live 2026-12-11 the exact query returns Germany and its states, no München,
  // so the answer is the qualifier and the reason is right.
  ["Munchen, Germany", true, "historical, not found by the exact query"],
  ["Leghorn, Italy", false, "historical"],
  ["Konigsberg, Prussia", false, "historical"],
  ["Danzig, Prussia", false, "historical"],
  ["Breslau, Germany", false, "historical"],
  ["Christiania, Norway", false, "historical"],
  ["Lemberg, Austria", false, "historical"],
  ["Constantinople, Turkey", false, "historical"],
  ["Fiume, Hungary", false, "historical"],
  // City, county and state sharing a name.
  ["Philadelphia, Philadelphia, Pennsylvania", false, "homonym"],
  ["Cork, Cork, Ireland", false, "homonym"],
  ["New York, New York, New York", false, "homonym"],
  ["Lancaster, Lancaster, Pennsylvania", false, "homonym"],
  ["Baltimore, Baltimore, Maryland", false, "homonym"],
  ["Limerick, Limerick, Ireland", false, "homonym"],
  ["Galway, Galway, Ireland", false, "homonym"],
  // Ordinary well-formed places.
  ["Rehrersburg, Berks, Pennsylvania", false, "ordinary"],
  ["Bristol, England", false, "ordinary"],
  ["Tulpehocken, Berks, Pennsylvania", false, "ordinary"],
  ["Coshocton, Ohio", false, "ordinary"],
  ["Bergen, Hordaland, Norway", false, "ordinary"],
  ["Bojnice, Slovakia", false, "ordinary"],
  ["Reading, Berks, Pennsylvania", false, "ordinary"],
  ["Washington, Washington, Pennsylvania", false, "homonym"],
  // A jurisdiction as the leaf: the first hit IS the leaf.
  ["Berks, Pennsylvania", false, "county leaf"],
  ["Pennsylvania, United States", false, "state leaf"],
  ["Hordaland, Norway", false, "county leaf"],
  ["Cork, Ireland", false, "city/county leaf"],
  // A leaf that is not a place name: FamilySearch returns a real place (a hospital,
  // an infirmary), so the exact query did not match only a qualifier.
  ["Hospital, Cincinnati, Ohio", false, "non-place leaf"],
  ["Farm, Berks, Pennsylvania", false, "non-place leaf"],
  ["Home, Cincinnati", false, "non-place leaf"],
  ["Residence, Ohio", false, "non-place leaf"],
  // Shapes callers send that the trigger is not built for (known misses).
  ["Rehrersberg, Berks County, Pennsylvania", true, "typo, 'X County' context"],
  ["Tulpehockan, Berks Co., Pennsylvania", true, "typo, 'X Co.' context"],
  ["Sierkopas, Deutschland", true, "missing leaf, exonym context"],
  ["Wanrooij, Netherlands", true, "variant spelling"],
  // A qualifier that is a substring of another place's name.
  ["Hospital, India", false, "non-place leaf, India inside Indiana"],
  ["Home, York", false, "non-place leaf, York inside New York"],
  ["Farm, Georgia", false, "non-place leaf, Georgia inside South Georgia"],
];

const misses: string[] = [];
const misfires: string[] = [];
for (const [query, want, kind] of CORPUS) {
  const exact = await searchPlace(query);
  const { verdict } = await placeSearchTool({ placeName: query });
  const got = verdict?.standardPlace != null && verdict.reason !== undefined;
  if (want && !got) misses.push(query);
  if (!want && got) misfires.push(query);
  console.log(`
### ${query}   [want reason: ${want}, ${kind}]`);
  console.log(`  exact (${exact.length}): ${exact.slice(0, 3).map((h) => h.fullName).join(" | ") || "-"}`);
  console.log(`  verdict: ${verdict?.standardPlace ?? "null"}${verdict?.reason ? `  reason: ${verdict.reason}` : ""}`);
}

const nWant = CORPUS.filter((c) => c[1]).length;
console.log(`
=== Summary: ${nWant} want the reason, ${CORPUS.length - nWant} do not ===`);
console.log(`misses (${misses.length}): ${misses.join("; ") || "none"}`);
console.log(`misfires (${misfires.length}): ${misfires.join("; ") || "none"}`);
