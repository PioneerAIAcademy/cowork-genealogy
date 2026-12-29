import type {
  PlaceResult,
  SimplifiedPlaceResult,
  PlaceSearchToolResponse,
} from "../types/place.js";
import {
  searchPlace,
  sanitizeForNameQuery,
  getPlaceById,
  getPlaceByPrimaryId,
  getPlaceRepIds,
  getPlaceWikipediaUrl,
  getPlaceCandidateNames,
  getPlaceListing,
  extractPrimaryId,
  type SearchPlaceResult,
  type GetPlaceResult,
  type PlaceListing,
  type PlaceName,
} from "../utils/place-api.js";
import { isFsBudgetExhausted } from "../utils/fs-budget.js";
import {
  deriveContextName,
  foldPlaceName,
  mapWithConcurrency,
  placeSegments,
  resolveStandardPlace,
} from "../utils/place-resolver.js";
import { placeAnswer } from "../utils/place-verdict.js";

// Re-export the low-level FamilySearch places fetchers so existing tool/test
// imports keep resolving from here. Their implementations live in
// `utils/place-api.ts` — the low-level layer the resolver also builds on.
export {
  searchPlace,
  getPlaceById,
  getPlaceByPrimaryId,
  getPlaceRepIds,
  getPlaceWikipediaUrl,
  getPlaceCandidateNames,
  extractPrimaryId,
};

const FS_PLACES_PUBLIC_BASE =
  "https://www.familysearch.org/en/research/places";

function buildFamilysearchUrl(name: string, placeRepId: string): string {
  return `${FS_PLACES_PUBLIC_BASE}/?text=${encodeURIComponent(name)}&focusedId=${placeRepId}`;
}

export interface PlaceSearchToolInput {
  placeName: string;
  contextName?: string;
}

export type PlaceSearchAllToolInput = PlaceSearchToolInput;

function toPlaceResult(
  placeData: SearchPlaceResult | GetPlaceResult,
  wikipediaUrl: string | null
): PlaceResult {
  const result: PlaceResult = {
    ...(placeData.placeId ? { placeId: placeData.placeId } : {}),
    placeRepId: placeData.placeRepId,
    name: placeData.name,
    fullName: placeData.fullName,
    type: placeData.type,
    latitude: placeData.latitude,
    longitude: placeData.longitude,
    dateRange: placeData.dateRange,
    familysearchUrl: buildFamilysearchUrl(placeData.name, placeData.placeRepId),
  };

  if (placeData.score !== undefined) {
    result.score = placeData.score;
  }

  if ("parentPlaceRepId" in placeData && placeData.parentPlaceRepId) {
    result.parentPlaceRepId = placeData.parentPlaceRepId;
  }

  if (wikipediaUrl) {
    result.wikipediaUrl = wikipediaUrl;
  }

  return result;
}

/**
 * Project a full (internal) PlaceResult down to the LLM-facing shape,
 * dropping all FamilySearch identifiers and the relevance score. Optional
 * fields are omitted when absent so the JSON stays clean.
 */
export function simplifyPlaceResult(r: PlaceResult): SimplifiedPlaceResult {
  return {
    standardPlace: r.fullName,
    type: r.type,
    ...(r.dateRange !== undefined ? { dateRange: r.dateRange } : {}),
    ...(r.latitude !== undefined ? { latitude: r.latitude } : {}),
    ...(r.longitude !== undefined ? { longitude: r.longitude } : {}),
    familysearchUrl: r.familysearchUrl,
    ...(r.wikipediaUrl !== undefined ? { wikipediaUrl: r.wikipediaUrl } : {}),
    ...(r.matchedName !== undefined ? { matchedName: r.matchedName } : {}),
  };
}

/**
 * What the internal placeSearch returns. `matchType` is always "exact": the
 * Places API no longer does fuzzy matching. `qualifierOnly` is true when the
 * exact query matched only a qualifier ("Sierkopas, Germany" -> Germany), so
 * place_search can say the leaf was not found. `listings` holds the Primary-ID
 * listings fetched to match names, so place_search_all does not fetch them
 * again; a failed fetch leaves no entry.
 */
export interface PlaceSearchOutcome {
  results: PlaceResult[];
  matchType: "exact";
  qualifierOnly: boolean;
  listings: Map<string, PlaceListing>;
}

/** The leaf the queries are built from: the first segment of the sanitized
 *  name, split as `placeSegments` splits it (a comma inside a parenthetical
 *  remark does not end it). */
function queryLeaf(placeName: string): string {
  return placeSegments(sanitizeForNameQuery(placeName))[0] ?? "";
}

/** The place's name the query leaf matched, when it is not `ownName` (both
 *  folded): Arsdorf's "Ueschdref" for a "Ueschdref" query. */
function matchedNameFor(
  leafKey: string,
  names: readonly PlaceName[],
  ownName: string,
): { name: string; lang: string } | undefined {
  if (!leafKey || foldPlaceName(ownName) === leafKey) return undefined;
  const hit = names.find((n) => foldPlaceName(n.name) === leafKey);
  return hit ? { name: hit.name, lang: hit.lang } : undefined;
}

// In-memory cache of internal place-search results, keyed by the normalized
// (placeName, contextName) pair. Lives for the life of the MCP server process;
// no TTL. There is no cross-session host storage (see CLAUDE.md), so this only
// memoizes within a single running server. Stores the whole outcome, so a
// cache hit returns the same `qualifierOnly` and matched names.
const placeSearchCache = new Map<string, PlaceSearchOutcome>();

function placeSearchCacheKey(placeName: string, contextName?: string): string {
  return `${placeName.trim().toLowerCase()} ${(contextName ?? "").trim().toLowerCase()}`;
}

/**
 * True when the exact query matched only a qualifier: the top hit is named
 * after a segment after the leaf ("Sierkopas, Germany" -> "Germany") and no
 * exact hit is named after the leaf. False for a renamed place (Pressburg ->
 * Pozsony), a homonym (Cork, Cork, Ireland -> Cork) and a jurisdiction leaf
 * (Berks, Pennsylvania -> Berks).
 */
function exactQueryMatchedOnlyQualifier(entries: SearchPlaceResult[], segments: string[]): boolean {
  if (segments.length < 2 || entries.length === 0) return false;
  const leaf = foldPlaceName(segments[0]);
  if (entries.some((e) => foldPlaceName(e.name) === leaf)) return false;
  const first = foldPlaceName(entries[0].name);
  return segments.slice(1).some((s) => foldPlaceName(s) === first);
}

/** The page size every placeSearch query asks for; FamilySearch's default is 10. */
const SEARCH_COUNT = 100;

/** The most entries placeSearch describes. Each costs a description fetch, a
 *  Wikipedia-attribute fetch and often a listing fetch. */
const MAX_DESCRIBED = 10;

/** The most context places a filtered search runs under. */
const MAX_CONTEXT_PLACES = 3;

/**
 * True when `entry` is the place `context` names: its name equals the
 * context's first segment, and each later segment equals one of its fullName's
 * segments (all folded, a "County X" part also answering to "X"). "Maine" names Maine, United States; "Shenandoah,
 * Schuylkill, Pennsylvania" names that borough.
 */
function namesContext(entry: SearchPlaceResult, contextSegments: string[]): boolean {
  if (!partNames(entry.name).includes(contextSegments[0])) return false;
  const own = new Set(placeSegments(entry.fullName).flatMap(partNames));
  return contextSegments.slice(1).every((s) => own.has(s));
}

/** A place part's folded names. FamilySearch names an Irish county "County
 *  Armagh", and a context names it "Armagh", so the part answers to both. */
function partNames(part: string): string[] {
  const folded = foldPlaceName(part);
  const county = /^county (.+)$/.exec(folded);
  return county ? [folded, county[1]] : [folded];
}

/**
 * Search `placeName` inside each place an explicit `contextName` names, on the
 * server (`+parentId:{repId}~`), and merge the results in rank order without
 * duplicates. The context places are the first MAX_CONTEXT_PLACES search
 * entries that name it: a context such as "Kentucky" also names a Virginia
 * county and an Arkansas township. Throws when no entry names it, and when
 * nothing is found inside the places that do ("USA" names Usa, Palau).
 */
async function searchUnderContext(placeName: string, contextName: string): Promise<SearchPlaceResult[]> {
  const contextSegments = placeSegments(sanitizeForNameQuery(contextName)).map(foldPlaceName);
  const parents = contextSegments.length === 0
    ? []
    : (await searchPlace(contextName, { count: SEARCH_COUNT }))
        .filter((e) => namesContext(e, contextSegments))
        .slice(0, MAX_CONTEXT_PLACES);
  if (parents.length === 0) {
    throw new Error(
      `No FamilySearch place is named '${contextName.trim()}', so it cannot narrow the search. ` +
      "Pass the jurisdiction's own name as contextName (e.g. 'Kentucky', not 'Ky'), or leave it out.",
    );
  }
  const lists = await mapWithConcurrency(parents, 3, (p) =>
    searchPlace(placeName, { count: SEARCH_COUNT, parentRepId: p.placeRepId }),
  );
  const merged = new Map<string, SearchPlaceResult>();
  for (const e of lists.flat()) if (!merged.has(e.placeRepId)) merged.set(e.placeRepId, e);
  if (merged.size === 0) {
    throw new Error(
      `No place named '${placeName.trim()}' was found inside ${parents.map((p) => p.fullName).join("; ")}, ` +
      `the places named '${contextName.trim()}'. If you meant another jurisdiction, pass its own name ` +
      "as contextName (e.g. 'United States', not 'USA'), or leave it out.",
    );
  }
  return [...merged.values()];
}

/** Test-only: empty the in-memory cache so cases don't bleed into each other. */
export function __clearPlaceSearchCacheForTests(): void {
  placeSearchCache.clear();
}

/**
 * Build a full PlaceResult from a rep ID: fetch its description, enrich with
 * Wikipedia, and assemble. Falls back to `searchFallback` (the search-entry
 * data) when the description endpoint 404s, so a place is never dropped.
 */
async function buildPlaceResult(
  repId: string,
  searchFallback: SearchPlaceResult
): Promise<PlaceResult> {
  const placeData = (await getPlaceById(repId)) ?? searchFallback;
  const wikipediaUrl = await getPlaceWikipediaUrl(placeData.placeRepId);
  return toPlaceResult(placeData, wikipediaUrl);
}

/**
 * Internal place search. The single entry point any tool should call when it
 * needs FamilySearch place data or IDs for a named place.
 *
 * @param placeName   the place to search for (e.g. "Paris")
 * @param contextName optional name of a higher-level place to disambiguate by
 *                    (e.g. "Idaho" or "France"); the search runs inside the
 *                    places it names, on the server (searchUnderContext)
 *
 * Steps: search (inside an explicit context, or bare with a context derived
 * from the text as a substring filter) -> keep the first MAX_DESCRIBED -> note
 * whether the query matched only a qualifier -> fetch a description per rep ID
 * -> enrich with Wikipedia -> name the place's name the query matched -> build
 * the outcome. Outcomes are cached by (placeName, contextName).
 */
export async function placeSearch(
  placeName: string,
  contextName?: string
): Promise<PlaceSearchOutcome> {
  if (!placeName || !placeName.trim()) {
    throw new Error("placeName is required");
  }
  const key = placeSearchCacheKey(placeName, contextName);
  const cached = placeSearchCache.get(key);
  if (cached) return cached;

  const explicitContext = contextName?.trim();
  const searched = explicitContext
    ? await searchUnderContext(placeName, explicitContext)
    : await searchPlace(placeName, { count: SEARCH_COUNT });
  let entries = searched;
  if (!explicitContext) {
    // With no explicit context, derive one from a comma-qualified placeName
    // (e.g. "Bristol, England" -> "England"). This closes #609, where a bare
    // name search returns the top-scored hit in the wrong jurisdiction
    // (Bristol, Virginia). An unmatched derived context leaves the set
    // unfiltered: better to return extra results than zero.
    const derived = deriveContextName(placeName)?.toLowerCase();
    if (derived) {
      const filtered = entries.filter((e) => e.fullName.toLowerCase().includes(derived));
      if (filtered.length > 0) entries = filtered;
    }
  }
  entries = entries.slice(0, MAX_DESCRIBED);

  // FamilySearch's Places API no longer does fuzzy matching (a `~` query
  // returns 204), so a misspelled or missing leaf cannot be corrected. When the
  // exact query matched only a qualifier ("Sierkopas, Germany" -> Germany),
  // the outcome says so, and place_search adds a reason to its verdict. Read
  // from the first MAX_DESCRIBED entries before the derived-context filter, so
  // a place named after the leaf outside that context still counts as found.
  const leaf = queryLeaf(placeName);
  const segments = placeSegments(sanitizeForNameQuery(placeName));
  const qualifierOnly =
    !!leaf &&
    segments[0] === leaf &&
    exactQueryMatchedOnlyQualifier(searched.slice(0, MAX_DESCRIBED), segments);

  const results = await mapWithConcurrency(entries, 8, (e) =>
    buildPlaceResult(e.placeRepId, e)
  );

  // An exact hit under another name ("Ueschdref" -> Arsdorf) reads as a guess
  // unless the response says which name matched. The search response does not:
  // only the Place_resource listing's bare entry carries every name with its
  // language. Fetched only for a result not named after the leaf, so "Paris"
  // costs nothing. Enrichment: a failed fetch leaves the result unnamed.
  const listings = new Map<string, PlaceListing>();
  const leafKey = foldPlaceName(leaf);
  const pids = Array.from(
    new Set(
      results
        .filter((r) => r.placeId && foldPlaceName(r.name) !== leafKey)
        .map((r) => r.placeId as string)
    )
  );
  await mapWithConcurrency(pids, 8, async (pid) => {
    try {
      listings.set(pid, await getPlaceListing(pid));
    } catch (err) {
      if (isFsBudgetExhausted(err)) throw err;
    }
  });
  for (const r of results) {
    const names = r.placeId ? listings.get(r.placeId)?.names : undefined;
    const matched = names && matchedNameFor(leafKey, names, r.name);
    if (matched) r.matchedName = matched;
  }

  const outcome: PlaceSearchOutcome = { results, matchType: "exact", qualifierOnly, listings };
  placeSearchCache.set(key, outcome);
  return outcome;
}

/**
 * The text the verdict is about (`text`, which placeAnswer's checks read) and
 * the text resolved for it (`lookup`). With a contextName, a one-part place is
 * read inside it: "Kent" in "Delaware" is "Kent, Delaware", never the one-word
 * list's Kent, England. When the context's own name is the place's
 * ("Shenandoah" in "Shenandoah, Schuylkill, Pennsylvania"), the context is the
 * place. A place of two or more parts already names its own context.
 */
function verdictLookup(placeName: string, contextName?: string): { text: string; lookup: string } {
  const context = contextName?.trim();
  const segments = placeSegments(placeName);
  if (!context || segments.length !== 1) return { text: placeName, lookup: placeName };
  if (foldPlaceName(placeSegments(context)[0] ?? "") === foldPlaceName(segments[0])) {
    return { text: placeName, lookup: context };
  }
  const composed = `${segments[0]}, ${context}`;
  return { text: composed, lookup: composed };
}

/** Each of the context's parts is one of the standard place's parts (folded),
 *  as namesContext reads a context place: "Kent" does not lie in Kentucky. */
function liesInContext(standardPlace: string, context: string): boolean {
  const own = new Set(placeSegments(standardPlace).flatMap(partNames));
  return placeSegments(context).map(foldPlaceName).every((s) => own.has(s));
}

export async function placeSearchTool(
  input: PlaceSearchToolInput
): Promise<PlaceSearchToolResponse> {
  const { results, matchType, qualifierOnly } = await placeSearch(
    input.placeName,
    input.contextName
  );
  const { text, lookup } = verdictLookup(input.placeName, input.contextName);
  const answer = await placeAnswer(text, [], () => resolveStandardPlace(lookup));
  const context = input.contextName?.trim();
  const outside =
    context && answer.standardPlace !== null && !liesInContext(answer.standardPlace, context);
  return {
    results: results.map(simplifyPlaceResult),
    matchType,
    verdict:
      answer.standardPlace === null
        ? { standardPlace: null, reason: answer.reason }
        : outside
          ? { standardPlace: null, reason: `${answer.standardPlace} does not lie in ${context}` }
          : qualifierOnly
          ? {
              standardPlace: answer.standardPlace,
              reason: `FamilySearch found no place named '${queryLeaf(input.placeName)}'; this answer is the place the rest of the text names`,
            }
          : { standardPlace: answer.standardPlace },
  };
}

/**
 * place_search_all: every jurisdiction a place has belonged to over time.
 *
 * Runs the internal placeSearch, then for each distinct Primary place ID
 * expands to all of its representations (Place_resource, reusing a listing the
 * base search already fetched), de-duplicates the rep IDs across places,
 * fetches a description + Wikipedia for each, and returns the simplified,
 * ID-free results. On an exact outcome each result names the place's name the
 * query matched, from the listing in hand.
 */
export async function placeSearchAllTool(
  input: PlaceSearchAllToolInput
): Promise<PlaceSearchToolResponse> {
  const base = await placeSearch(input.placeName, input.contextName);

  const pids = Array.from(
    new Set(base.results.map((r) => r.placeId).filter((p): p is string => !!p))
  );

  const listings = await mapWithConcurrency(pids, 8, async (pid) =>
    base.listings.get(pid) ?? (await getPlaceListing(pid))
  );
  const pidOfRep = new Map<string, number>();
  listings.forEach((listing, i) => {
    for (const rep of listing.reps) {
      if (!pidOfRep.has(rep.placeRepId)) pidOfRep.set(rep.placeRepId, i);
    }
  });
  const leafKey = foldPlaceName(queryLeaf(input.placeName));

  const built = await mapWithConcurrency(Array.from(pidOfRep), 8, async ([repId, i]) => {
    const placeData = await getPlaceById(repId);
    if (!placeData) return null;
    const wikipediaUrl = await getPlaceWikipediaUrl(repId);
    const result = toPlaceResult(placeData, wikipediaUrl);
    const matched = matchedNameFor(leafKey, listings[i].names, placeData.name);
    if (matched) result.matchedName = matched;
    return simplifyPlaceResult(result);
  });

  return {
    results: built.filter((r): r is SimplifiedPlaceResult => r !== null),
    matchType: base.matchType,
  };
}

/**
 * MCP Tool Schema for place_search
 */
export const placeSearchToolSchema = {
  name: "place_search",
  description:
    "Look up places for genealogy research by name. " +
    "Pass a place name (e.g., 'Paris', 'Madison') to get all matching places. " +
    "Optionally pass a higher-level place as context to disambiguate among places " +
    "that share a name — e.g. placeName 'Paris' with contextName 'Idaho' returns " +
    "Paris in Idaho, while contextName 'France' returns Paris in France. " +
    "Each result includes the standardized place name (standardPlace), place type, date range," +
    "coordinates, a FamilySearch link, and (when available) a Wikipedia link. " +
    "A result " +
    "with matchedName matched your text through that other name of the place " +
    "(e.g. its name in another language): an exact match, not a guess. If no " +
    "result's standardPlace starts with the name you sent and none carries a " +
    "matchedName, the search matched another part of your text, not the place. " +
    "When the verdict is that other part (e.g. 'Sierkopas, Germany' -> Germany), " +
    "it usually carries a reason saying so; no reason does not prove the place was found.",
  inputSchema: {
    type: "object",
    properties: {
      placeName: {
        type: "string",
        description:
          "The place name to search for (e.g., 'Paris', 'Schuylkill County').",
      },
      contextName: {
        type: "string",
        description:
          "Optional name of a higher-level place (state, country, etc.) used to " +
          "disambiguate: only places inside a place with this name are returned " +
          "(e.g. 'Maine', 'Kentucky', 'Schuylkill, Pennsylvania'). If no place " +
          "has this name, or none inside it has placeName, the call is refused; " +
          "pass the jurisdiction's own name (e.g. 'Kentucky', not 'Ky'; " +
          "'United States', not 'USA').",
      },
    },
    required: ["placeName"],
  },
};

/**
 * MCP Tool Schema for place_search_all
 */
export const placeSearchAllToolSchema = {
  name: "place_search_all",
  description:
    "Look up a place and return every jurisdiction it has belonged to over time. " +
    "Takes the same input as place_search (a place name plus an optional " +
    "higher-level place as context). Where place_search returns the matching " +
    "place(s), place_search_all additionally expands each match to all of its " +
    "historical representations. Each result includes the " +
    "standardized place name (standardPlace), place type, date range, coordinates, a " +
    "FamilySearch link, and (when available) a Wikipedia link. " +
    "A result " +
    "with matchedName matched your text through that other name of the place " +
    "(e.g. its name in another language): an exact match, not a guess. If no " +
    "result's standardPlace starts with the name you sent and none carries a " +
    "matchedName, the search matched another part of your text, not the place.",
  inputSchema: {
    type: "object",
    properties: {
      placeName: {
        type: "string",
        description:
          "The place name to search for (e.g., 'Paris', 'Schuylkill County').",
      },
      contextName: {
        type: "string",
        description:
          "Optional name of a higher-level place (state, country, etc.) used to " +
          "disambiguate: only places inside a place with this name are returned " +
          "(e.g. 'Maine', 'Kentucky', 'Schuylkill, Pennsylvania'). If no place " +
          "has this name, or none inside it has placeName, the call is refused; " +
          "pass the jurisdiction's own name (e.g. 'Kentucky', not 'Ky'; " +
          "'United States', not 'USA').",
      },
    },
    required: ["placeName"],
  },
};
