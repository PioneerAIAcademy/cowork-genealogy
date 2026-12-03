import { BROWSER_USER_AGENT } from "../constants.js";
import { fetchWithRetry } from "../utils/http.js";
import { readForbidden } from "../utils/fs-forbidden.js";
import { resolveStandardPlaceToPlaceId, ambiguousPlaceError } from "../utils/place-resolver.js";
import {
  dedupeCollections,
  recordExternalCollections,
  EXTERNAL_COLLECTIONS_FILE,
  yearNum,
  type StoredCollectionRow,
} from "../utils/external-collections-store.js";
import { rankExternalLinks } from "../utils/external-links-rank.js";
import type {
  PlaceExternalLink,
  ExternalLinksSearchResult,
  FSPlaceExternalCollection,
  FSPlaceExternalResponse,
} from "../types/external-links-search.js";

export interface ExternalLinksSearchInput {
  standardPlace: string;
  startYear?: number;
  endYear?: number;
  host?: string;
  projectPath?: string;
  recordType?: string;
}

const FS_EXTERNAL_URL =
  "https://www.familysearch.org/service/search/hr/external/collections/search";

// The endpoint's row cap: count=1001 is HTTP 400, and count=1000 returns a place's
// whole list in one response (Pennsylvania 510/510, New York 795/795, measured).
// One request, never paging: the endpoint's order changes on every call, so
// offset paging repeats and skips rows (six fetches of Venango's 510 gave
// 337-365 unique rows).
const FETCH_COUNT = 1000;

// Cap on the inline `results[]` only, applied on every call after dedupe. The
// stored list (`external-collections.json`) holds every row; `inlineCapped` says
// when this cut the inline copy.
const INLINE_CAP = 200;

// An undated resource (no start and no end year) is always included, regardless
// of the year filter. A dated resource is included when its range overlaps
// [userStart, userEnd]. Missing user bounds widen to ±Infinity, so passing only
// one bound is a half-open filter.
function includeCollection(
  collection: FSPlaceExternalCollection,
  userStart: number,
  userEnd: number
): boolean {
  const cStart = yearNum(collection.startYear);
  const cEnd = yearNum(collection.endYear);
  if (cStart === null && cEnd === null) return true;
  const effectiveStart = cStart ?? (cEnd as number);
  const effectiveEnd = cEnd ?? (cStart as number);
  return effectiveStart <= userEnd && effectiveEnd >= userStart;
}

function includeRow(row: StoredCollectionRow, userStart: number, userEnd: number): boolean {
  return includeCollection({ startYear: row.start_year, endYear: row.end_year }, userStart, userEnd);
}

async function fetchAll(placeId: string): Promise<FSPlaceExternalResponse> {
  const url = new URL(FS_EXTERNAL_URL);
  url.searchParams.set("q.placeId", placeId);
  url.searchParams.set("offset", "0");
  url.searchParams.set("count", String(FETCH_COUNT));

  const res = await fetchWithRetry(url, {
    headers: {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "application/json",
    },
  });

  if (res.status === 403) {
    const forbidden = await readForbidden(res);
    if (forbidden.firewall) {
      throw new Error(
        "FamilySearch's firewall blocked the request (403). This is NOT an empty result — " +
          `which outside sites cover the place is unknown. (status 403; body: ${forbidden.snippet})`
      );
    }
    throw new Error(
      "FamilySearch refused this external-links request (403). This is NOT an " +
        "empty result — which outside sites cover the place is unknown. The same " +
        `request may be answered if tried again later. (status 403; body: ${forbidden.snippet})`
    );
  }
  if (res.status === 429) {
    throw new Error(
      "FamilySearch rate limit reached and did not clear within the retry budget. " +
        "Wait 60 seconds and retry once. If it persists, surface this to the user."
    );
  }
  if (!res.ok) {
    throw new Error(
      `FamilySearch external-links API error: ${res.status} ${res.statusText}.`
    );
  }

  try {
    return (await res.json()) as FSPlaceExternalResponse;
  } catch {
    throw new Error(
      "FamilySearch returned a response that was not valid JSON. " +
        "Retry once; if it persists, surface this to the user."
    );
  }
}

/**
 * A place's whole curated list, deduplicated, with each row's record types and place: what
 * `external_links_search` stores and what `locality_survey` ranks. `tooLarge` (the link count)
 * when the place has more than one request can return. Throws on an unresolved or ambiguous
 * place and on a partial list.
 */
export async function externalLinkRows(
  standardPlace: string,
): Promise<{ rows: StoredCollectionRow[] } | { tooLarge: number }> {
  const resolution = await resolveStandardPlaceToPlaceId(standardPlace);
  if (resolution.kind === "ambiguous") {
    throw ambiguousPlaceError(standardPlace, resolution.candidates);
  }
  if (resolution.kind === "unresolved") {
    throw new Error(
      `Could not resolve "${standardPlace}" to a FamilySearch place. ` +
        "Use place_search to get a standard place name first."
    );
  }
  const placeId = resolution.placeId;

  const data = await fetchAll(placeId);
  const collections = data.collections ?? [];
  const totalResults = data.totalResults;
  // A partial list is an error, never an answer: a stored list that silently
  // lacks rows reads to every later caller as "this collection is not here".
  if (typeof totalResults !== "number" || !Number.isFinite(totalResults)) {
    throw new Error(
      "FamilySearch's external-links response carried no totalResults, so whether the list is " +
        "complete cannot be told. Nothing was stored. Retry once; if it persists, surface this to the user.",
    );
  }
  if (totalResults > FETCH_COUNT) return { tooLarge: totalResults };
  if (totalResults > collections.length) {
    throw new Error(
      `FamilySearch returned ${collections.length} of the ${totalResults} curated links for ` +
        `"${standardPlace}", so the list is partial. Nothing was stored. Retry once; if it persists, ` +
        "surface this to the user.",
    );
  }

  return {
    rows: dedupeCollections(
      collections.filter((c): c is FSPlaceExternalCollection & { url: string } => typeof c.url === "string"),
      standardPlace,
    ),
  };
}

export async function externalLinksSearchTool(
  input: ExternalLinksSearchInput
): Promise<ExternalLinksSearchResult> {
  const { standardPlace } = input;
  // server.ts checks argument names, not types, and the LLM sometimes passes
  // year values as strings despite the integer schema.
  // Coerce defensively so the comparisons below stay numeric. Years are
  // optional; an omitted bound means "all periods".
  const hasStart = input.startYear != null;
  const hasEnd = input.endYear != null;
  const startYear = hasStart ? Number(input.startYear) : undefined;
  const endYear = hasEnd ? Number(input.endYear) : undefined;

  if (!standardPlace || typeof standardPlace !== "string") {
    throw new Error(
      "standardPlace is required and must be a non-empty string. " +
        "Re-read the tool's input schema and retry with corrected arguments."
    );
  }
  if (
    (hasStart && !Number.isFinite(startYear)) ||
    (hasEnd && !Number.isFinite(endYear))
  ) {
    throw new Error(
      "startYear and endYear must be numeric when provided. " +
        "Re-read the tool's input schema and retry with corrected arguments."
    );
  }
  if (startYear != null && endYear != null && endYear < startYear) {
    throw new Error(
      "endYear must be greater than or equal to startYear. " +
        "Re-read the tool's input schema and retry with corrected arguments."
    );
  }

  const fetched = await externalLinkRows(standardPlace);
  if ("tooLarge" in fetched) {
    // The refusal counts as the lookup (build_external_search_url's place gate,
    // #4410): stored as too_large, it lets a site-wide build for exactly this
    // place through, and never a place inside it.
    let recorded = false;
    if (input.projectPath !== undefined) {
      try {
        recorded = (await recordExternalCollections(input.projectPath, standardPlace, [], { tooLarge: true })) !== null;
      } catch {
        recorded = false;
      }
    }
    throw new Error(
      `"${standardPlace}" has ${fetched.tooLarge} curated links, more than the ${FETCH_COUNT} one request ` +
        "can return, so no list is returned or stored. " +
        (recorded
          ? `It is recorded as looked up: build_external_search_url accepts a site-wide search for exactly ` +
            `"${standardPlace}". For a smaller place inside it, look that place up instead.`
          : "For a site-wide search inside a project, pass projectPath so the place is recorded as looked up; " +
            "for a smaller place inside it, look that place up instead."),
    );
  }
  const rows = fetched.rows;
  const totalForPlace = rows.length;

  // When no years are given, every resource matches (dated and undated alike).
  const matchedRows =
    startYear == null && endYear == null
      ? rows
      : rows.filter((r) =>
          includeRow(
            r,
            startYear ?? Number.NEGATIVE_INFINITY,
            endYear ?? Number.POSITIVE_INFINITY
          )
        );

  // The full year-filtered set (all hosts); host filtering and the inline cap
  // narrow it below. Most specific
  // place first (more comma segments), so a county's own few rows lead and the
  // 200 cap falls on the end of its state's long list, never on them. The sort is
  // stable over the stored order (place, then key), so it stays deterministic.
  const depth = (place: string): number => place.split(",").length;
  const allLinks: PlaceExternalLink[] = [...matchedRows]
    .sort((a, b) => depth(b.place) - depth(a.place))
    .map((r) => {
      // The span the year filter tested, so a caller can cite it. Both or neither:
      // a one-sided row counts as that single year, exactly as includeCollection reads it.
      const start = yearNum(r.start_year);
      const end = yearNum(r.end_year);
      const link: PlaceExternalLink = { url: r.url, linkText: r.link_text };
      if (start !== null || end !== null) {
        link.startYear = start ?? (end as number);
        link.endYear = end ?? (start as number);
      }
      return link;
    });

  const query: ExternalLinksSearchResult["query"] = { standardPlace };
  if (startYear != null) query.startYear = startYear;
  if (endYear != null) query.endYear = endYear;

  // No result staging: `external-collections.json` is the durable copy, and a fetch
  // is not a search the log owes an entry for (#2995).
  const out: ExternalLinksSearchResult = {
    query,
    totalForPlace,
    returned: 0,
    results: [],
  };

  // Narrow the inline copy. The `host` filter is the caller's explicit query
  // narrowing (return only their target site's links), so it always applies.
  const host =
    typeof input.host === "string" ? input.host.trim().toLowerCase() : "";
  let inline = host
    ? allLinks.filter((r) => r.url.toLowerCase().includes(host))
    : allLinks;

  if (inline.length > INLINE_CAP) {
    inline = inline.slice(0, INLINE_CAP);
    out.inlineCapped = true;
  }

  // Rank the served slice for the searched record type, after the depth sort and
  // the cap so neither moves. No recordType, or an unknown one, leaves it as is.
  // A url listed under several places keeps every place's record types.
  const recordTypesByUrl = new Map<string, string[]>();
  for (const r of matchedRows) {
    recordTypesByUrl.set(r.url, [...(recordTypesByUrl.get(r.url) ?? []), ...r.record_types]);
  }
  const order = rankExternalLinks(
    inline.map((l) => ({ ...l, recordTypes: recordTypesByUrl.get(l.url) })),
    { recordType: input.recordType, startYear, endYear },
  );
  inline = order.map((i) => inline[i]);

  // Keep the full list in the project (every row, every year, every host). A
  // failure here never fails a search that succeeded; it is reported instead.
  if (input.projectPath !== undefined) {
    try {
      const places = await recordExternalCollections(input.projectPath, standardPlace, rows);
      if (places === null) {
        out.collectionsError =
          "Nothing was stored: projectPath does not name a project folder (one holding " +
          "research.json or tree.gedcomx.json).";
      } else {
        out.stored = { file: EXTERNAL_COLLECTIONS_FILE, places };
      }
    } catch (error) {
      out.collectionsError = error instanceof Error ? error.message : String(error);
    }
  }

  out.results = inline;
  out.returned = inline.length;
  return out;
}

export const externalLinksSearchToolSchema = {
  name: "external_links_search",
  description:
    "Return FamilySearch-curated third-party genealogy resource URLs for a place, " +
    "optionally filtered by year range. Use when the user wants links to external " +
    "record collections (Ancestry, MyHeritage, FindMyPast, national archives, etc.) " +
    "covering a specific place by standard place name. Pass a standardPlace from " +
    "place_search; add startYear/endYear to keep only collections whose date range " +
    "overlaps that window. Undated wiki/website resources for the place are always " +
    "included. With no years, every resource for the place is returned. " +
    "Pass `host` to filter to a single target site (e.g. 'ancestry.com'); the " +
    "response returns only matching links plus `returned` (their count). Pass " +
    "`projectPath` to store the place's full list (every year, every host) in the " +
    "project for research_query({section: 'external_collections'}). Inline `results[]` is " +
    "deduplicated and capped at 200 (`inlineCapped`). A place with more than 1000 links, " +
    "such as the United States, returns an error and no list; given `projectPath`, it is " +
    "recorded as looked up, so build_external_search_url accepts a site-wide search for " +
    "exactly that place. Look up a smaller place inside it for its own collections. " +
    "Pass the searched `recordType` to get `results[]` ranked for it: dated rows " +
    "overlapping the years that match the type first, then other overlapping rows, then " +
    "undated matching rows, then other undated rows.",
  inputSchema: {
    type: "object" as const,
    properties: {
      standardPlace: {
        type: "string",
        description:
          "The standard place name (the `standardPlace` field from place_search, e.g. 'France'). " +
          "The tool resolves it to a FamilySearch place ID internally.",
      },
      startYear: {
        type: "integer",
        minimum: 1500,
        maximum: 2100,
        description: "Earliest year of interest (inclusive). Omit for all periods.",
      },
      endYear: {
        type: "integer",
        minimum: 1500,
        maximum: 2100,
        description:
          "Latest year of interest (inclusive). Must be >= startYear. Omit for all periods.",
      },
      host: {
        type: "string",
        description:
          "Optional target-site host substring (e.g. 'ancestry.com', 'findagrave.com'). " +
          "When supplied, the inline `results[]` is filtered to links whose URL contains it — " +
          "returning the small exact set you need instead of every curated site for the place. " +
          "The stored list is never filtered.",
      },
      recordType: {
        type: "string",
        description:
          "Optional: the record type that was searched. Ranks `results[]` for it; filters " +
          "nothing. Ranked: military. Any other value (birth, marriage, death, census, " +
          "immigration, probate, ...) is accepted and leaves the order unchanged.",
      },
      projectPath: {
        type: "string",
        description:
          "Absolute path to the active project directory. When supplied, the tool stores the " +
          "place's full list in external-collections.json, read back with " +
          "research_query({section: 'external_collections'}). Omit only outside a project.",
      },
    },
    required: ["standardPlace"],
  },
};
