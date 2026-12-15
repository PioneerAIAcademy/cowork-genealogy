/**
 * Probe — does a count-only record search (`count=0` with the `c.collectionId`
 * and `c.recordType` facets) answer with a total and per-bucket counts, and is
 * it outside FamilySearch's per-user record-search limit?
 *
 * Evidence for `record_search`'s `summary` mode and for `recordSearchCost`
 * charging it 0 (docs/specs/record-search-tool-spec-v2.md, "FamilySearch's
 * per-user record-search limit"). Writes section M of `dev/measured-figures.json`.
 *
 *   shape     One count-only search, with and without `m.defaultFacets=off`:
 *             the response's keys, each facet's buckets, whether a bucket
 *             carries a title, and whether the record-type buckets sum to the
 *             total. Then a broad one (BROAD: a common surname, no country):
 *             how many collection buckets come back, and how many characters
 *             `record_search`'s survey of it is before `fitSurvey`.
 *   throttle  The limit is about 30 searches a minute, and a request over it
 *             is held 3 to 11 s. Two legs, each after 70 s with no record
 *             search, sending one search at a time:
 *               control  ordinary searches (`count` 20) until HELD_RUN in a
 *                        row are held past SLOW_MS: where the limit starts.
 *               test     35 count-only searches, then ordinary ones the same
 *                        way, then 5 count-only while over the limit.
 *             If count-only searches count, the test leg's ordinary searches
 *             are held well before the control's; if not, at about the same
 *             number. One slow answer is not a hold: a run of HELD_RUN is.
 *
 * Plain requests: the caller's token and the browser user agent, no retry, a
 * 25 s timeout, and none of the tool's own budget (`fsFetch` would make the
 * client wait, which is what is being measured).
 *
 * Run:  npx tsx dev/probe-record-search-survey.ts [shape] [throttle]
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LOCAL } from "../src/auth/principal.js";
import { getValidToken } from "../src/auth/refresh.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { fetchWithTimeout } from "../src/utils/http.js";
import { buildSearchUrl, shapeSurvey } from "../src/tools/record-search.js";
import type { FSSearchResponse } from "../src/types/record-search.js";

const SURVEY = { surname: "Bochenek", recordCountry: "Brazil" };
const BROAD = { surname: "Smith" };
const ORDINARY = { surname: "Bochenek", recordCountry: "Brazil", count: 20 };
const FACETS = "c.collectionId=on&c.recordType=on";
const QUIET_MS = 70_000;
const COUNT_ONLY_CALLS = 35;
const ORDINARY_MAX = 40;
const SLOW_MS = 3_000;
const HELD_RUN = 3;
const OVER_LIMIT_COUNT_ONLY = 5;
const TIMEOUT_MS = 25_000;

const FIGURES_PATH = fileURLToPath(new URL("./measured-figures.json", import.meta.url));
const SECTION = "M";
const figures: Record<string, unknown> = {};
const record = (key: string, value: unknown): void => {
  figures[key] = value;
};

function writeFigures(): void {
  if (Object.keys(figures).length === 0) return;
  if (!existsSync(FIGURES_PATH)) throw new Error(`${FIGURES_PATH} is missing.`);
  const prior = JSON.parse(readFileSync(FIGURES_PATH, "utf8")) as Record<string, unknown>;
  const kept = (prior[SECTION] ?? {}) as Record<string, unknown>;
  prior[SECTION] = { ...kept, ...figures, measured_at: new Date().toISOString() };
  writeFileSync(FIGURES_PATH, `${JSON.stringify(prior, null, 2)}\n`, "utf8");
  console.log(`\n  wrote section ${SECTION} to measured-figures.json`);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function countOnlyUrl(withDefaultFacetsOff: boolean): string {
  let url = `${buildSearchUrl({ ...SURVEY, count: 0 })}&${FACETS}`;
  if (!withDefaultFacetsOff) url = url.replace("&m.defaultFacets=off", "");
  return url;
}

async function get(url: string, token: string): Promise<{ ms: number; status: number; body: unknown }> {
  const started = performance.now();
  const response = await fetchWithTimeout(
    url,
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": BROWSER_USER_AGENT } },
    TIMEOUT_MS,
  );
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: kept as text.
  }
  return { ms: Math.round(performance.now() - started), status: response.status, body };
}

/** One facet group (`displayName` "Collection" or "recordType", `params`
 *  "c.collectionId=on" or "c.recordType=on") holding its buckets in `facets`.
 *  A bucket has the same keys; its `params` carries the `f.` filter value. */
interface Facet {
  count?: number;
  displayName?: string;
  params?: string;
  facets?: Facet[];
  [k: string]: unknown;
}

function facetsOf(body: unknown): Facet[] {
  const b = body as { facets?: Facet[] };
  return Array.isArray(b?.facets) ? b.facets : [];
}

async function shape(token: string): Promise<void> {
  console.log("shape: one count-only search, with and without m.defaultFacets=off\n");
  for (const off of [true, false]) {
    const url = countOnlyUrl(off);
    const { ms, status, body } = await get(url, token);
    const b = body as { results?: number; entries?: unknown[] };
    const facets = facetsOf(body);
    const label = off ? "withDefaultFacetsOff" : "withoutDefaultFacetsOff";
    console.log(`  ${label}: ${status} in ${ms} ms, total ${b.results}, entries ${b.entries?.length ?? "none"}`);
    console.log(`    keys: ${Object.keys((body as object) ?? {}).join(", ")}`);
    const summary: Record<string, unknown> = {
      status,
      total: b.results ?? null,
      entries: b.entries?.length ?? 0,
      groups: facets.map((f) => f.params ?? "?"),
    };
    for (const f of facets) {
      const name = f.displayName ?? "?";
      const buckets = f.facets ?? [];
      const sum = buckets.reduce((n, x) => n + (typeof x.count === "number" ? x.count : 0), 0);
      // A collection bucket's displayName is the collection's title; a record
      // type's is the upstream type number.
      const named = buckets.filter((x) => typeof x.displayName === "string" && x.displayName !== "").length;
      const filtered = buckets.filter((x) => /(^|&)f\.[A-Za-z]+=/.test(x.params ?? "")).length;
      console.log(`    ${name} (${f.params}): group count ${f.count}, ${buckets.length} buckets, sum ${sum}, ` +
        `${named} with a displayName, ${filtered} with an f. filter in params`);
      console.log(`      first bucket: ${JSON.stringify(buckets[0])}`);
      summary[name] = {
        groupCount: f.count ?? null,
        buckets: buckets.length,
        bucketSum: sum,
        bucketsWithDisplayName: named,
        bucketsWithFilterParam: filtered,
        bucketKeys: Object.keys(buckets[0] ?? {}),
      };
    }
    record(label, summary);
    if (off) {
      writeFileSync(
        fileURLToPath(new URL("../build/probe-record-search-survey-shape.json", import.meta.url)),
        JSON.stringify(body, null, 2),
        "utf8",
      );
    }
  }
  const broadUrl = `${buildSearchUrl({ ...BROAD, count: 0 })}&${FACETS}`;
  const broad = await get(broadUrl, token);
  const shaped = shapeSurvey(broad.body as FSSearchResponse);
  const unfitted = JSON.stringify({ query: { ...BROAD, summary: true }, ...shaped }).length;
  console.log(
    `  broad (${BROAD.surname}, no country): total ${shaped.totalMatches}, ` +
      `${shaped.collections.length} collections, ${unfitted} characters before fitSurvey`,
  );
  record("broad", {
    status: broad.status,
    total: shaped.totalMatches,
    collections: shaped.collections.length,
    recordTypes: shaped.recordTypes.length,
    surveyCharsBeforeFit: unfitted,
  });
}

interface OrdinaryRun {
  /** Latency of every ordinary search sent, in order. */
  ms: number[];
  /** 1-based number of the first search of the first run of HELD_RUN held. */
  firstHeld: number | null;
}

async function ordinaryUntilHeld(token: string): Promise<OrdinaryRun> {
  const ms: number[] = [];
  let run = 0;
  for (let i = 0; i < ORDINARY_MAX; i++) {
    const r = await get(buildSearchUrl({ ...ORDINARY, offset: (i % 40) * 20 }), token);
    if (r.status !== 200) console.log(`    ordinary ${i + 1}: status ${r.status}`);
    ms.push(r.ms);
    run = r.ms > SLOW_MS ? run + 1 : 0;
    if (run === HELD_RUN) return { ms, firstHeld: i + 2 - HELD_RUN };
  }
  return { ms, firstHeld: null };
}

const range = (xs: number[]): string => (xs.length ? `${Math.min(...xs)} to ${Math.max(...xs)} ms` : "none");

async function quiet(): Promise<void> {
  console.log(`  ${QUIET_MS / 1000} s with no record search`);
  await sleep(QUIET_MS);
}

async function throttle(token: string): Promise<void> {
  console.log("throttle, control leg: ordinary searches only");
  await quiet();
  const control = await ordinaryUntilHeld(token);
  console.log(`  ordinary: ${control.ms.join(", ")}`);
  console.log(`  first held: ${control.firstHeld ?? "none"}`);

  console.log(`throttle, test leg: ${COUNT_ONLY_CALLS} count-only, then ordinary`);
  await quiet();
  const countOnly: number[] = [];
  const started = performance.now();
  for (let i = 0; i < COUNT_ONLY_CALLS; i++) {
    const r = await get(countOnlyUrl(true), token);
    if (r.status !== 200) console.log(`    count-only ${i + 1}: status ${r.status}`);
    countOnly.push(r.ms);
  }
  const countOnlySpanS = Math.round((performance.now() - started) / 100) / 10;
  console.log(`  count-only: ${COUNT_ONLY_CALLS} in ${countOnlySpanS} s, ${range(countOnly)}`);
  const test = await ordinaryUntilHeld(token);
  console.log(`  ordinary: ${test.ms.join(", ")}`);
  console.log(`  first held: ${test.firstHeld ?? "none"}`);
  const overLimit: number[] = [];
  for (let i = 0; i < OVER_LIMIT_COUNT_ONLY; i++) overLimit.push((await get(countOnlyUrl(true), token)).ms);
  console.log(`  count-only while over the limit: ${overLimit.join(", ")}`);

  const verdict =
    control.firstHeld === null || test.firstHeld === null
      ? "NOT MEASURED: a leg's ordinary searches were never held, so the limit was not located"
      : test.firstHeld >= control.firstHeld - HELD_RUN
        ? `COUNT-ONLY IS NOT COUNTED: ordinary searches held from number ${control.firstHeld} alone and ` +
          `from number ${test.firstHeld} after ${COUNT_ONLY_CALLS} count-only`
        : `COUNT-ONLY IS COUNTED: ordinary searches held from number ${control.firstHeld} alone but ` +
          `from number ${test.firstHeld} after ${COUNT_ONLY_CALLS} count-only`;
  const overLimitHeld = overLimit.filter((m) => m > SLOW_MS).length;
  const overLimitVerdict =
    test.firstHeld === null
      ? "NOT MEASURED: the limit was not reached"
      : overLimitHeld === 0
        ? `COUNT-ONLY IS NOT HELD OVER THE LIMIT: ${OVER_LIMIT_COUNT_ONLY} of ${OVER_LIMIT_COUNT_ONLY} answered under ${SLOW_MS} ms`
        : `COUNT-ONLY IS HELD OVER THE LIMIT: ${overLimitHeld} of ${OVER_LIMIT_COUNT_ONLY} held past ${SLOW_MS} ms`;
  console.log(`  verdict: ${verdict}`);
  console.log(`  verdict: ${overLimitVerdict}`);
  const answered = (r: OrdinaryRun): number[] => (r.firstHeld === null ? r.ms : r.ms.slice(0, r.firstHeld - 1));
  const held = (r: OrdinaryRun): number[] => (r.firstHeld === null ? [] : r.ms.slice(r.firstHeld - 1));
  record("throttle", {
    origin: "patron, outside the FamilySearch network",
    control: {
      firstOrdinaryHeld: control.firstHeld,
      answeredMinMs: Math.min(...answered(control)),
      answeredMaxMs: Math.max(...answered(control)),
      heldMs: held(control),
    },
    test: {
      countOnlyCalls: COUNT_ONLY_CALLS,
      countOnlySpanS,
      countOnlyMinMs: Math.min(...countOnly),
      countOnlyMaxMs: Math.max(...countOnly),
      firstOrdinaryHeld: test.firstHeld,
      answeredMinMs: Math.min(...answered(test)),
      answeredMaxMs: Math.max(...answered(test)),
      heldMs: held(test),
      overLimitCountOnlyMs: overLimit,
    },
    "verdict:count-only and the limit": verdict,
    "verdict:count-only over the limit": overLimitVerdict,
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const run = args.length === 0 ? ["shape", "throttle"] : args;
  for (const a of run) if (a !== "shape" && a !== "throttle") throw new Error(`Unknown section: ${a}`);
  const token = await getValidToken(LOCAL);
  if (run.includes("shape")) await shape(token);
  if (run.includes("throttle")) await throttle(token);
  writeFigures();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
