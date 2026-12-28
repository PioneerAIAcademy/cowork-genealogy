import { collectionScopeMatcher, standardPlaceToCollectionsQuery } from "../utils/collection-scope.js";
import { collectionAvailability } from "../utils/collection-availability.js";
import type { Principal } from "../auth/principal.js";
import { getValidToken } from "../auth/refresh.js";
import { rejectedTokenMessage } from "../auth/config.js";
import { BROWSER_USER_AGENT, TOOL_RESULT_CHAR_BUDGET } from "../constants.js";
import { fsFetch } from "../utils/fs-fetch.js";
import { formatYearRange } from "../utils/search-helpers.js";
import { externalLinkRows } from "./external-links-search.js";
import { yearNum, type StoredCollectionRow } from "../utils/external-collections-store.js";
import { overlaps } from "../utils/external-links-rank.js";
import type {
  FSCollectionData,
  FSCollectionEntry,
  FSCollectionsResponse,
  FSContentCount,
  Collection,
  CollectionCatalogLoader,
  CollectionCounts,
  CollectionsSearchResult,
  NewspaperLink,
} from "../types/collection.js";

const FS_COLLECTIONS_URL =
  "https://www.familysearch.org/service/search/hr/v2/collections";
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

/** A collection's FamilySearch page, returned once per answer as
 *  `collectionUrl` rather than repeated on every row. */
export const COLLECTION_URL_TEMPLATE = "https://www.familysearch.org/search/collection/{id}";

/** The whole answer, as the server serializes it (`JSON.stringify(result)`,
 *  compact), stays at or under this many characters — the shared
 *  `TOOL_RESULT_CHAR_BUDGET`, as catalog_search's answer does. */
export const ANSWER_CHAR_BUDGET = TOOL_RESULT_CHAR_BUDGET;

// One un-retried request for the whole catalog (count=5000), so the budget
// covers a large body streaming in full. Cold calls have been measured at 33s
// and 36s, above the 30s default — those are slow successes today and a hard
// failure at the default, with no second attempt behind them.
const COLLECTIONS_TIMEOUT_MS = 60_000;

// Module-level cache for the full collections response: one slot. By default it
// is keyed on the token, so a second patron's call replaces the first's. With
// `shared` (GENEALOGY_SHARED_COLLECTIONS_CACHE, self-hosted beta E4) any caller's
// cached success is served to every caller: the catalog is titles and counts with
// no patron data. Only a success is stored, and no in-flight fetch is shared, so
// one patron's failed fetch never reaches another's call.
let cache: {
  token: string;
  data: FSCollectionsResponse;
  fetchedAt: number;
} | null = null;
let shared = false;

/**
 * Set by the hosted entrypoint from the process environment. Unset — the
 * `.mcpb`, the harnesses — the cache stays per token.
 */
export function configureCollectionsCache(options: { shared?: boolean }): void {
  shared = options.shared === true;
}

/** The mode in force, for the entrypoint's start-up line: read back from the
 *  module, so the line cannot claim a mode that was never configured. */
export function collectionsCacheMode(): "shared" | "per token" {
  return shared ? "shared" : "per token";
}

/**
 * Extract the FSCollectionData from a GEDCOMX-wrapped entry.
 * Returns null if the entry structure is unexpected.
 */
function unwrapEntry(entry: FSCollectionEntry): FSCollectionData | null {
  const collections = entry.content?.gedcomx?.collections;
  if (!collections || collections.length === 0) return null;
  return collections[0];
}

/**
 * Filter entries by title: a string keeps the titles that contain it
 * (case-insensitive); a function keeps the titles it accepts, as
 * `collectionScopeMatcher` builds for a place.
 */
export function filterByQuery(
  entries: FSCollectionEntry[],
  query: string | ((title: string) => boolean)
): FSCollectionData[] {
  const lowerQuery = typeof query === "string" ? query.toLowerCase() : "";
  const matches = typeof query === "string" ? (title: string) => title.toLowerCase().includes(lowerQuery) : query;
  const results: FSCollectionData[] = [];

  for (const entry of entries) {
    const data = unwrapEntry(entry);
    if (!data) continue;
    if (matches(data.title)) {
      results.push(data);
    }
  }

  return results;
}

/**
 * Fetch all collections from FamilySearch (cached for 1 hour, per token unless
 * the cache is shared).
 */
export async function fetchAllCollections(
  token: string,
  principal: Principal,
): Promise<FSCollectionsResponse> {
  if (
    cache &&
    (shared || cache.token === token) &&
    Date.now() - cache.fetchedAt < CACHE_TTL_MS
  ) {
    return cache.data;
  }

  const url = `${FS_COLLECTIONS_URL}?count=5000&offset=0&facets=OFF`;

  const response = await fsFetch(
    principal,
    url,
    {
      headers: {
        Accept: "application/json",
        "User-Agent": BROWSER_USER_AGENT,
      },
    },
    COLLECTIONS_TIMEOUT_MS,
  );

  // A rejected token is a sign-in problem, and says so in the caller's own
  // words (the desktop's login tool, the worker's button, the connector's link).
  if (response.status === 401) {
    throw new Error(await rejectedTokenMessage(principal));
  }
  if (!response.ok) {
    throw new Error(
      `FamilySearch collections API error: ${response.status} ${response.statusText}`
    );
  }

  const data: FSCollectionsResponse = await response.json();

  cache = { token, data, fetchedAt: Date.now() };
  return data;
}

/**
 * Clear the module-level cache (for testing).
 */
export function clearCollectionsCache(): void {
  cache = null;
}

/**
 * Get a count from a content array by resourceType suffix.
 */
function getCount(
  content: FSContentCount[] | undefined,
  typeSuffix: string
): number {
  const entry = content?.find((c) => c.resourceType.endsWith(typeSuffix));
  return entry?.count ?? 0;
}

/** Every catalog collection's counts by id: `personCount` as `toCollection`
 *  derives it, and the `/Record` count its rows no longer carry. */
export function collectionCountsById(data: FSCollectionsResponse): Map<string, CollectionCounts> {
  const out = new Map<string, CollectionCounts>();
  for (const entry of data.entries ?? []) {
    const c = unwrapEntry(entry);
    if (!c) continue;
    const meta = c.searchMetadata?.[0];
    out.set(String(c.id), {
      personCount: getCount(c.content, "/Person"),
      recordCount: getCount(c.content, "/Record"),
      imageCount: getCount(c.content, "/DigitalArtifact#FamilySearch"),
      title: c.title,
      dateRange: formatYearRange(meta?.startYear, meta?.endYear) || null,
    });
  }
  return out;
}

/** The catalog through `principal`'s own FamilySearch session, for
 *  the old research writer's locality count stamp. Bound at dispatch (`server.ts`), so
 *  `research-append.ts` imports no token code. */
export function collectionCatalogLoader(principal: Principal): CollectionCatalogLoader {
  return async () => collectionCountsById(await fetchAllCollections(await getValidToken(principal), principal));
}

function toCollection(data: FSCollectionData): Collection {
  const meta = data.searchMetadata?.[0];
  const dateRange = formatYearRange(meta?.startYear, meta?.endYear);

  const personCount = getCount(data.content, "/Person");
  const browseOnly =
    collectionAvailability(personCount, getCount(data.content, "/DigitalArtifact#FamilySearch")) === "browse-only";
  return {
    id: data.id,
    title: data.title,
    dateRange,
    personCount,
    ...(browseOnly ? { availability: "browse-only" as const } : {}),
  };
}

/**
 * The parts of a `standardPlace` below the collection scope it derives — for
 * "Palermo, Sicilia, Italy" (scope "Italy") that is Palermo and Sicilia; for
 * "Schuylkill, Pennsylvania, United States" (scope "Pennsylvania") it is
 * Schuylkill. A free-text query that passed through as its own scope has none.
 */
export function subPlaceTerms(standardPlace: string): string[] {
  const parts = standardPlace
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const scope = standardPlaceToCollectionsQuery(standardPlace);
  if (scope === standardPlace.trim()) return [];
  // The scope standardPlaceToCollectionsQuery derived is the country (the last
  // part) or a state level (the last two); every part before it is below it.
  return parts.slice(0, scope === parts[parts.length - 1] ? -1 : -2);
}

/** One whole-word, case-insensitive matcher per term, built once per answer. */
function wholeWordMatchers(terms: readonly string[]): RegExp[] {
  return terms.map((t) => {
    const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu");
  });
}

/**
 * Hold the answer to `budget` characters of compact JSON. An answer already
 * within it is returned unchanged — the same rows, in catalog order, with no
 * `truncated` or `matched`. Over it, rows whose title names a part of
 * `standardPlace` below the scope come first, then the rest in catalog order,
 * and rows are kept in that order until the next would not fit; the answer then
 * carries `truncated: true` and `matched` (the rows before any were left out).
 */
export function fitToBudget(
  result: CollectionsSearchResult,
  standardPlace: string,
  budget: number = ANSWER_CHAR_BUDGET,
): CollectionsSearchResult {
  if (JSON.stringify(result).length <= budget) return result;

  const matchers = wholeWordMatchers(subPlaceTerms(standardPlace));
  const named: Collection[] = [];
  const rest: Collection[] = [];
  for (const r of result.results) (matchers.some((m) => m.test(r.title)) ? named : rest).push(r);
  const ordered = [...named, ...rest];

  const out: CollectionsSearchResult = {
    ...(result.newspaperLinks ? { newspaperLinks: result.newspaperLinks } : {}),
    ...(result.newspaperLinksMatched != null ? { newspaperLinksMatched: result.newspaperLinksMatched } : {}),
    collectionUrl: result.collectionUrl,
    scope: result.scope,
    totalForPlace: result.totalForPlace,
    truncated: true,
    matched: result.results.length,
    results: [],
  };
  let size = JSON.stringify(out).length;
  for (const row of ordered) {
    const add = JSON.stringify(row).length + (out.results.length ? 1 : 0);
    if (size + add > budget) break;
    out.results.push(row);
    size += add;
  }
  return out;
}

// A collection overlaps [startYear, endYear] when its searchMetadata year span
// intersects the window. A collection with no year span (undated) is always
// included, mirroring the rest of the place-search family.
export function overlapsYears(
  data: FSCollectionData,
  startYear: number,
  endYear: number
): boolean {
  const meta = data.searchMetadata?.[0];
  const cStart = meta?.startYear;
  const cEnd = meta?.endYear;
  if (cStart == null && cEnd == null) return true;
  const effectiveStart = cStart ?? (cEnd as number);
  const effectiveEnd = cEnd ?? (cStart as number);
  return effectiveStart <= endYear && effectiveEnd >= startYear;
}

/**
 * Score how well the catalog covers a place and period: how many collections
 * (and indexed records) match the place's collection scope, overlap the years,
 * and, when `typeFacets` is given, carry one of those record-type facets
 * (VITAL, CENSUS, CHURCH_RECORD, ...). Pure over the already-fetched catalog.
 */
export function collectionCoverage(
  entries: FSCollectionEntry[],
  standardPlace: string,
  startYear: number,
  endYear: number,
  typeFacets?: readonly string[],
): { collections: number; records: number; recordTypes: string[]; censusYears: number[] } {
  const types = new Set<string>();
  const censusYears = new Set<number>();
  let records = 0;
  let collections = 0;
  for (const c of filterByQuery(entries, collectionScopeMatcher(standardPlace))) {
    if (!overlapsYears(c, startYear, endYear)) continue;
    const meta = c.searchMetadata?.[0];
    const facet = meta?.typeFacet;
    // A census names the whole household, so its years matter for every hole
    // type, not only those that list CENSUS among their facets.
    if (facet === "CENSUS" && meta?.startYear != null && meta.startYear === meta.endYear) {
      censusYears.add(meta.startYear);
    }
    if (typeFacets && (!facet || !typeFacets.includes(facet))) continue;
    collections += 1;
    records += meta?.recordCount ?? getCount(c.content, "/Record");
    if (facet) types.add(facet);
  }
  return { collections, records, recordTypes: [...types].sort(), censusYears: [...censusYears].sort((a, b) => a - b) };
}

// ---------- Newspaper links ----------

/** The most newspaper and obituary links one answer carries. */
export const NEWSPAPER_LINK_CAP = 10;

const NEWSPAPER = /newspaper|obituar/i;

/**
 * The place's newspaper and obituary websites from its curated links: rows whose
 * record types or link text name newspapers or obituaries, dated rows kept when
 * they overlap the window and undated rows always. Ranked: a row filed at a
 * more specific place first, then free before paid, then dated before undated,
 * then rows tagged as newspapers before the rest; ties keep the rows' order.
 * At most `cap` links; `matched` counts every row that passed the filter.
 */
export function newspaperLinksFrom(
  rows: StoredCollectionRow[],
  startYear?: number,
  endYear?: number,
  cap: number = NEWSPAPER_LINK_CAP,
): { links: NewspaperLink[]; matched: number } {
  const hits = rows.filter(
    (r) =>
      (r.record_types.some((t) => NEWSPAPER.test(t)) || NEWSPAPER.test(r.link_text)) &&
      overlaps(yearNum(r.start_year), yearNum(r.end_year), startYear, endYear),
  );
  const depth = (r: StoredCollectionRow) => (r.place ? r.place.split(",").length : 0);
  const dated = (r: StoredCollectionRow) => yearNum(r.start_year) !== null || yearNum(r.end_year) !== null;
  const tagged = (r: StoredCollectionRow) => r.record_types.some((t) => /newspaper/i.test(t));
  const key = (r: StoredCollectionRow): number[] => [
    -depth(r),
    r.cost === "free" ? 0 : 1,
    dated(r) ? 0 : 1,
    tagged(r) ? 0 : 1,
  ];
  const ranked = hits
    .map((r, i) => ({ r, i, k: key(r) }))
    .sort((a, b) => {
      for (let j = 0; j < a.k.length; j++) if (a.k[j] !== b.k[j]) return a.k[j] - b.k[j];
      return a.i - b.i;
    });
  const links = ranked.slice(0, cap).map(({ r }) => {
    const start = yearNum(r.start_year);
    const end = yearNum(r.end_year);
    return {
      url: r.url,
      linkText: r.link_text,
      ...(r.cost ? { cost: r.cost } : {}),
      ...(start !== null ? { startYear: start } : {}),
      ...(end !== null ? { endYear: end } : {}),
    };
  });
  return { links, matched: hits.length };
}

/** The place's newspaper links, or null when there are none or the links call fails. */
async function newspaperLinksFor(
  standardPlace: string,
  startYear?: number,
  endYear?: number,
): Promise<{ links: NewspaperLink[]; matched: number } | null> {
  try {
    const fetched = await externalLinkRows(standardPlace);
    if ("tooLarge" in fetched) return null;
    const found = newspaperLinksFrom(fetched.rows, startYear, endYear);
    return found.links.length ? found : null;
  } catch {
    return null;
  }
}

// ---------- Tool entry point ----------

export interface CollectionsSearchInput {
  standardPlace: string;
  startYear?: number;
  endYear?: number;
}

/** `collections_search`'s answer, with the place's newspaper links. */
export async function collectionsSearchTool(
  input: CollectionsSearchInput,
  principal: Principal
): Promise<CollectionsSearchResult> {
  return searchCollections(input, true, principal);
}

/** The same answer without the newspaper links, for a caller that reads the
 *  place's curated links itself (`locality_survey`). */
export async function collectionsWithoutNewspaperLinks(
  input: CollectionsSearchInput,
  principal: Principal
): Promise<CollectionsSearchResult> {
  return searchCollections(input, false, principal);
}

async function searchCollections(
  input: CollectionsSearchInput,
  withNewspaperLinks: boolean,
  principal: Principal
): Promise<CollectionsSearchResult> {
  if (!input.standardPlace) {
    throw new Error(
      "collections_search requires a standardPlace (preferably the standardPlace from place_search)."
    );
  }

  const hasStart = input.startYear != null;
  const hasEnd = input.endYear != null;
  const startYear = hasStart ? Number(input.startYear) : undefined;
  const endYear = hasEnd ? Number(input.endYear) : undefined;
  if (startYear != null && endYear != null && endYear < startYear) {
    throw new Error("endYear must be greater than or equal to startYear.");
  }

  // Derive the right collection scope (US state, "Country, State" for
  // Canada/Mexico, the constituent country in the United Kingdom, country
  // otherwise). Free-text queries pass through.
  const scope = standardPlaceToCollectionsQuery(input.standardPlace);

  const linksCall = withNewspaperLinks
    ? newspaperLinksFor(input.standardPlace, startYear, endYear)
    : Promise.resolve(null);
  const token = await getValidToken(principal);
  const data = await fetchAllCollections(token, principal);
  const newspapers = await linksCall;
  const entries = data.entries ?? [];

  // Title match first; totalForPlace is this count, BEFORE any date filter.
  const matchedByScope = filterByQuery(entries, collectionScopeMatcher(input.standardPlace));

  const dateFiltered =
    startYear == null && endYear == null
      ? matchedByScope
      : matchedByScope.filter((c) =>
          overlapsYears(
            c,
            startYear ?? Number.NEGATIVE_INFINITY,
            endYear ?? Number.POSITIVE_INFINITY
          )
        );

  return fitToBudget(
    {
      ...(newspapers ? { newspaperLinks: newspapers.links } : {}),
      ...(newspapers && newspapers.matched > newspapers.links.length
        ? { newspaperLinksMatched: newspapers.matched }
        : {}),
      collectionUrl: COLLECTION_URL_TEMPLATE,
      scope,
      totalForPlace: matchedByScope.length,
      results: dateFiltered.map(toCollection),
    },
    input.standardPlace,
  );
}

/**
 * MCP Tool Schema for collections_search (list mode).
 */
export const collectionsSearchToolSchema = {
  name: "collections_search",
  description:
    "List FamilySearch record collections for a place. Pass `standardPlace` — " +
    "preferably the standardized place name from place_search (e.g. " +
    "\"Schuylkill, Pennsylvania, United States\"); a plain place name also works. " +
    "FamilySearch organizes collections at the state/province level for the " +
    "United States, Canada, and Mexico (a US state's list also carries the " +
    "nationwide `United States` collections, such as the federal censuses), at England, Wales, Scotland or Northern " +
    "Ireland (with the kingdom-wide collections) in the United Kingdom, and at the " +
    "country level everywhere else, " +
    "so results come back at that scope (the tool derives it and returns it as " +
    "`scope`). Optionally filter by startYear/endYear to keep only collections " +
    "whose date range overlaps that window. Each row is {id, title, dateRange, " +
    "personCount, availability?}: availability \"browse-only\" marks a collection with no " +
    "indexed person or under one per thousand page images; a row without it is name-searchable; a collection's page is `collectionUrl` with `{id}` replaced by " +
    "the row's id. There is no pagination: the matched set comes back in one " +
    `response, held to ${ANSWER_CHAR_BUDGET.toLocaleString("en-US")} characters. ` +
    "When it is over that, `truncated: true` " +
    "is set, `matched` gives how many rows matched, and rows whose title names " +
    "a part of `standardPlace` below the scope are kept first. " +
    "`newspaperLinks`, first when present, lists up to " + NEWSPAPER_LINK_CAP + " newspaper and obituary " +
    "websites FamilySearch curates for the place, years " +
    "overlapping the window and undated ones kept, free before paid, each {url, linkText, cost?, " +
    "startYear?, endYear?}; `newspaperLinksMatched` gives how many matched when more did, and " +
    "external_links_search lists the place's other websites. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      standardPlace: {
        type: "string",
        description:
          "The place to list collections for — preferably the `standardPlace` " +
          "from place_search (e.g. \"Schuylkill, Pennsylvania, United States\"). " +
          "The tool derives the right collection scope (the US state, " +
          "\"Country, State\" for Canada/Mexico, the constituent country in the " +
          "United Kingdom, or the country) and matches it " +
          "against collection titles. A plain place name works too.",
      },
      startYear: {
        type: "integer",
        description:
          "Earliest year of interest (inclusive). Omit for all periods.",
      },
      endYear: {
        type: "integer",
        description:
          "Latest year of interest (inclusive). Must be >= startYear. Omit for all periods.",
      },
    },
    required: ["standardPlace"],
  },
};

export { standardPlaceToCollectionsQuery };
