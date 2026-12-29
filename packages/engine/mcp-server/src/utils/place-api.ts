// Low-level FamilySearch Places API access — the raw HTTP fetchers that sit
// below the tool layer. Both `utils/place-resolver.ts` (the standardPlace↔ID
// resolution + caching layer) and `tools/place-search.ts` (the place_search /
// place_search_all tool logic) build on these. Keeping them here, rather than
// inside place-search.ts, avoids the resolver (a util) having to import from a
// tool. No caching, no resolution policy — just fetch + parse.

import type {
  FSPlaceSearchResponse,
  FSPlaceDescriptionResponse,
} from "../types/place.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fetchWithRetry } from "./http.js";
import { isFsBudgetExhausted } from "./fs-budget.js";

/** Per-request timeout for a Places call; omitted, the http.ts default applies. */
export interface PlaceFetchOptions {
  timeoutMs?: number;
}

const FS_API_BASE = "https://api.familysearch.org/platform/places";
// FamilySearch's place service (the one the research-places website uses). It
// carries curated per-place external links — including the correct Wikipedia
// link — that the public /platform/places API does not expose.
const FS_PLACE_WS_UI_BASE =
  "https://www.familysearch.org/service/standards/place/ws-ui/places/reps";
const FS_PRIMARY_IDENTIFIER_KEY = "http://gedcomx.org/Primary";

interface FSPlaceLookupEntry {
  id: string;
  place?: { resource?: string; resourceId?: string };
  identifiers?: Record<string, string[]>;
  display?: { name: string; fullName: string; type: string };
  temporalDescription?: { formal?: string };
  names?: ({ lang?: string; value?: string } | null)[];
}

interface FSPlaceLookupResponse {
  places?: FSPlaceLookupEntry[];
}

export interface SearchPlaceResult {
  placeId?: string;     // Primary
  placeRepId: string;   // rep
  name: string;
  fullName: string;
  type: string;
  latitude?: number;
  longitude?: number;
  dateRange?: string;
  score?: number;
}

export interface GetPlaceResult extends SearchPlaceResult {
  parentPlaceRepId?: string;
}

/**
 * Extract the bare Primary place ID from the identifiers map.
 * The Primary value is a URL of the form
 * "https://api.familysearch.org/platform/places/{primaryId}"; the bare ID
 * is the last path segment. Returns undefined if the Primary identifier
 * is missing or malformed.
 */
export function extractPrimaryId(
  identifiers: Record<string, string[]> | undefined
): string | undefined {
  const url = identifiers?.[FS_PRIMARY_IDENTIFIER_KEY]?.[0];
  if (!url) return undefined;
  const segments = url.split("/");
  const last = segments[segments.length - 1];
  return last || undefined;
}

// A recorded place is not a query, but FamilySearch parses it as one.
//
// `?` and `*` are documented single- and multi-character wildcards on this
// endpoint, and `~` is a documented fuzzy suffix
// (developers.familysearch.org/main/reference/readplaces), though fuzzy no
// longer works: `name:Brixtol~` returns 204 (measured 2026-12-10). A place transcribed
// off a census page or a headstone carries those characters as artifacts —
// illegible letters, plot numbers, district ranges — never as syntax the caller
// meant. Sent through, they silently match somewhere else.
//
// `&` and `#` are NOT wildcards. They still change the answer, because the
// index treats the conjunction as the word "and" and normalises `#`, so a bare
// `&` deletes a token from the phrase rather than matching one.
//
// Measured live, each isolated to the single character
// (dev/probe-place-special-chars.ts):
//
//   "…7 & 9 Ogden city Ward 2, Weber, Utah"   -> Election District S, Denver, COLORADO
//   "Great & Little Singleton, …, Lancashire" -> Great and Little Elm, SOMERSET
//   "Marshall Sal*, Missouri"                 -> Saline County Poor Farm CEMETERY
//   "Alverson Cemetery #1, …, Indiana"        -> Alverson Cemetery, NORTH CAROLINA
//
// `&` maps to the word, the rest are dropped. Mapping rather than dropping is
// load-bearing and was measured over every `&` string in the corpus: dropping
// it breaks a place FamilySearch already standardises correctly —
// "Manila American Cemetery & Memorial, …, Philippines" returns the cemetery at
// 64 as-is and at 88 with the word, but only the CITY of Manila at 72 when the
// `&` is dropped. Mapping wins or ties on all four, and on Ogden it recovers
// the city rather than only the county.
//
// Measured on four CONJUNCTION strings, which is the whole corpus population —
// not on `&` in general. A "X & District" registration district is the known
// counter-shape: live, "Todmorden & District, Yorkshire, England" persists the
// county under this rule where dropping the `&` returns the town at 95, and the
// same holds for "Keighley & District". That form is common in English and
// Commonwealth civil registration and is absent from this corpus, so nothing
// here measures it. `&` is genuinely ambiguous — a conjunction wants the word,
// a "& District" suffix wants the leaf — and no single rule serves both. The
// fix that would is a dual query (issue both, keep the better result); it is
// not built, because choosing between two live results needs a ranking rule
// nobody has specified.
//
// Dropping is right for `#`: the index normalises it, so "Alverson Cemetery #1"
// still matches FamilySearch's own place of that exact name at 95. Do not
// generalise that to the other characters — it is a fact about `#`.
//
// Backslash-escaping is documented but does not work here. `\?` and `\*` return
// HTTP 400 (quoted or not), and `\&` / `\#` behave exactly as the bare character
// because those were never wildcards to escape.
//
// `~` is stripped too: after a quoted phrase it is Lucene phrase-proximity
// (live, `name:"Sierkopas, Germany"~` returns "Germany" at 90), and on a bare
// token it is a fuzzy query, which now returns nothing. Its corpus incidence as
// a place character is zero.
//
// Only characters with measured evidence are listed. `!`, `^` and `|` were in
// an earlier draft on the assumption that they were operators too; no probe
// covers them, they are not documented as operators, and corpus incidence is
// zero, so they are out rather than asserted.
//
// A parenthetical remark that opens with a lowercase letter is the writer's
// commentary, not part of the name: "(now western Ukraine)", "(recorded as
// Poland)", "(formerly the district)". Its words are searched as place-name
// tokens and outscore the real place (measured 2026-12-28, dev/probe-place-remark.ts):
// "Galicia, Austria (now western Ukraine)" returns "Indian Territory, United
// States" first, because a place is called "Now"; "(present day …)" returns
// "Day, South Dakota"; the same text without the remark returns Galicia and
// Austria. A remark that opens with a capital or a digit names a place
// ("Vorden (Bronckhorst)") and stays.
//
// A lowercase remark that opens with a preposition of German, Polish or French
// stays too: there the phrase in brackets is what tells two towns apart
// ("Neustadt (bei Coburg)", "Neustadt (an der Waldnaab)", "Frankfurt (am Main)",
// "Freiburg (im Breisgau)", "Nowe Miasto (nad Pilicą)"). Dropped, "Neustadt
// (an der Waldnaab), Bayern, Germany" resolved to Neustadt an der Aisch, a
// different town in the same state that the country check cannot tell apart.
// Review of PR #5481, checked live. English commentary opens with other words
// ("now", "formerly", "recorded as"), so it is still dropped.
const REMARK =
  /\s*\(\s*(?!(?:am|an|auf|bei|im|in|ob|unter|nad|pod|sur|sous)\s)\p{Ll}[^()]*\)/gu;

// Not sanitised: `:` `[` `]` `/` `-`, doubled commas and a parenthesis that
// opens with a capital or a digit. Spot checks showed the same top hit, but no
// committed probe covers them, so this is a deliberate non-intervention rather
// than a measured result. Hyphens are load-bearing in real names like
// "Hauts-de-France".
const AMPERSAND = /&/g;
const QUERY_OPERATORS = /[?*#~]/g;

/** A place text without its lowercase parenthetical remarks; the text itself when
 *  nothing else would be left. */
export function withoutRemarks(name: string): string {
  const bare = name.replace(REMARK, "");
  return bare.trim() ? bare : name;
}

// Exported for the tool layer: place_search reads its leaf and qualifiers off
// the SANITIZED name, the text the query was built from.
export function sanitizeForNameQuery(name: string): string {
  return withoutRemarks(name)
    .replace(AMPERSAND, " and ")
    .replace(QUERY_OPERATORS, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function searchPlace(
  name: string,
  opts: { date?: number; count?: number; parentRepId?: string } & PlaceFetchOptions = {},
): Promise<SearchPlaceResult[]> {
  // Phrase-quote the value: an unquoted multi-word `name:` query is parsed by
  // FamilySearch's search as an OR of tokens, so a place literally named just
  // one token (e.g. "West" in Cameroon) can outscore the real multi-word
  // place entirely — verified live: unquoted "West Bromwich" returns no
  // West-Bromwich-shaped result at all; quoted, the correct England/UK
  // entries rank first. See tests/utils/place-api.test.ts.
  // `+date:+YYYY` restricts scoring to the place representations that existed in
  // that year. Jurisdictions move: "Rochdale, England" resolves to Greater
  // Manchester undated (a county created in 1974) and to Lancashire at
  // +date:+1880. Omitting the option adds nothing to the query string; the URL
  // is not otherwise unchanged, since sanitizeForNameQuery collapses runs of
  // whitespace and trims on every input (six corpus place strings carry doubled
  // spaces). https://developers.familysearch.org/main/docs/search-for-places
  // `+parentId:{repId}~` keeps only places inside that jurisdiction. It takes
  // the parent's REP id (`placeRepId`), not its Primary id: measured
  // 2026-12-10, `+parentId:333~` (Maine's rep) gives Paris, Oxford, Maine
  // first, `+parentId:16~` (Maine's Primary id) gives 204, and dropping the `~`
  // gives 204. `count` raises the default page of 10; omitted, none is sent.
  const dateQualifier =
    opts.date === undefined ? "" : encodeURIComponent(` +date:+${opts.date}`);
  const parentQualifier =
    opts.parentRepId === undefined ? "" : encodeURIComponent(` +parentId:${opts.parentRepId}~`);
  const safeName = sanitizeForNameQuery(name);
  if (!safeName) return [];
  const countParam = opts.count === undefined ? "" : `&count=${opts.count}`;
  const url = `${FS_API_BASE}/search?q=name:${encodeURIComponent(`"${safeName}"`)}${dateQualifier}${parentQualifier}${countParam}`;

  const response = await fetchWithRetry(url, {
    headers: {
      Accept: "application/x-gedcomx-atom+json",
      // Pins the LANGUAGE THE ANSWER IS RENDERED IN, not what matches. Measured
      // live: the same query scores identically under en/de/nl and only the
      // returned fullName changes ("Bavaria, Germany" / "Bayern, Deutschland" /
      // "Bayern, Duitsland"). Matching is already language-agnostic — a Dutch or
      // Czech input resolves at full score with no header at all.
      //
      // Sent explicitly because the server default happens to be en today, and
      // every persisted `standard_place` is that default. Without this header a
      // change upstream (or an injected one from a proxy) would silently switch
      // the language of every place we write, while `place.normalized` from the
      // read tools stayed en — they already send this header. Plan §5.2 asked
      // for it on reads; the resolver never got it.
      "Accept-Language": "en",
    },
  }, opts.timeoutMs);

  if (!response.ok) {
    throw new Error(`FamilySearch API error: ${response.status} ${response.statusText}`);
  }

  const text = await response.text();
  if (!text || text.trim() === "") {
    return [];
  }

  const data: FSPlaceSearchResponse = JSON.parse(text);

  if (!data.entries || data.entries.length === 0) {
    return [];
  }

  return data.entries.map((entry) => {
    const place = entry.content.gedcomx.places[0];
    return {
      placeId: extractPrimaryId(place.identifiers),
      placeRepId: entry.id,
      name: place.display.name,
      fullName: place.display.fullName,
      type: place.display.type,
      latitude: place.latitude,
      longitude: place.longitude,
      dateRange: place.temporalDescription?.formal,
      score: entry.score,
    };
  });
}

/**
 * Get place details by Primary ID using FamilySearch API.
 * The Primary ID is the canonical place ID (placeId) returned by the places tool.
 * Returns null for 404 (invalid ID), throws for other errors.
 */
export async function getPlaceByPrimaryId(
  primaryId: string,
  opts: PlaceFetchOptions = {},
): Promise<GetPlaceResult | null> {
  const url = `${FS_API_BASE}/${primaryId}`;

  const response = await fetchWithRetry(url, {
    headers: {
      Accept: "application/json",
      // Same reason as searchPlace: pins the language the answer is RENDERED
      // in. This endpoint is language-sensitive and it is the one that matters
      // most — place_search / place_search_all build every returned
      // standardPlace from getPlaceById, not from the search, so THIS is the
      // name that reaches the model and gets copied into research.json.
      // Verified: rep 3041323 is "Fylde, Lancashire, England, United Kingdom"
      // with no header and "Fylde, Lancashire, Engeland, Verenigd Koninkrijk"
      // under Accept-Language: nl.
      "Accept-Language": "en",
    },
  }, opts.timeoutMs);

  if (!response.ok) {
    if (response.status === 404) {
      return null;
    }
    throw new Error(`FamilySearch API error: ${response.status} ${response.statusText}`);
  }

  const data: FSPlaceDescriptionResponse = await response.json();

  // The response contains two objects: the place (names only, no display/coords)
  // and the place description (has display, latitude, longitude). Use the latter.
  const place = data.places?.find((p) => p.display != null);
  if (!place) {
    return null;
  }

  return {
    placeId: extractPrimaryId(place.identifiers),
    placeRepId: place.id,
    name: place.display.name,
    fullName: place.display.fullName,
    type: place.display.type,
    latitude: place.latitude,
    longitude: place.longitude,
    dateRange: place.temporalDescription?.formal,
    parentPlaceRepId: place.jurisdiction?.resourceId,
  };
}

/**
 * Get place details by ID using FamilySearch API.
 * Returns null for 404 (invalid ID), throws for other errors.
 */
export async function getPlaceById(
  id: string,
  opts: PlaceFetchOptions = {},
): Promise<GetPlaceResult | null> {
  const url = `${FS_API_BASE}/description/${id}`;

  const response = await fetchWithRetry(url, {
    headers: {
      Accept: "application/json",
      // Same reason as searchPlace: pins the language the answer is RENDERED
      // in. This endpoint is language-sensitive and it is the one that matters
      // most — place_search / place_search_all build every returned
      // standardPlace from getPlaceById, not from the search, so THIS is the
      // name that reaches the model and gets copied into research.json.
      // Verified: rep 3041323 is "Fylde, Lancashire, England, United Kingdom"
      // with no header and "Fylde, Lancashire, Engeland, Verenigd Koninkrijk"
      // under Accept-Language: nl.
      "Accept-Language": "en",
    },
  }, opts.timeoutMs);

  if (!response.ok) {
    if (response.status === 404) {
      return null;
    }
    throw new Error(`FamilySearch API error: ${response.status} ${response.statusText}`);
  }

  const data: FSPlaceDescriptionResponse = await response.json();

  if (!data.places || data.places.length === 0) {
    return null;
  }

  const place = data.places[0];

  return {
    placeId: extractPrimaryId(place.identifiers),
    placeRepId: place.id,
    name: place.display.name,
    fullName: place.display.fullName,
    type: place.display.type,
    latitude: place.latitude,
    longitude: place.longitude,
    dateRange: place.temporalDescription?.formal,
    parentPlaceRepId: place.jurisdiction?.resourceId,
  };
}

interface FSPlaceAttribute {
  type?: { code?: string };
  url?: string;
}
interface FSPlaceAttributesResponse {
  attributes?: FSPlaceAttribute[];
}

/**
 * Get the curated Wikipedia URL FamilySearch stores for a place rep.
 *
 * FamilySearch keeps a per-place `WIKIPEDIA_LINK` attribute (e.g. Paris, Idaho
 * → en.wikipedia.org/wiki/Paris,_Idaho) on its place service — the same one the
 * research-places website uses. This is correct per-place, unlike a name-based
 * Wikipedia lookup. Returns null when the place has no such attribute or on any
 * error (graceful degradation — the Wikipedia link is optional enrichment).
 *
 * Note: places may also carry an `FS_WIKI_LINK` attribute (the FamilySearch
 * research wiki, a different thing); we take only `WIKIPEDIA_LINK`.
 */
export async function getPlaceWikipediaUrl(
  repId: string,
  opts: PlaceFetchOptions = {},
): Promise<string | null> {
  const url = `${FS_PLACE_WS_UI_BASE}/${encodeURIComponent(repId)}/attributes/`;

  try {
    const response = await fetchWithRetry(url, {
      headers: {
        Accept: "application/json",
        // Sent for consistency with the other place fetchers. Checked that it
        // does NOT change the curated link, which is per-place rather than per
        // locale: rep 442102 (Paris, France) returns fr.wikipedia.org/wiki/Paris
        // with and without the header, and rep 3988097 (Paris, Idaho) returns
        // the en link either way. The spec's link table is unaffected.
        "Accept-Language": "en",
        "User-Agent": BROWSER_USER_AGENT,
        "FS-User-Agent-Chain": "zion-user",
      },
    }, opts.timeoutMs);

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as FSPlaceAttributesResponse;
    const wiki = (data.attributes ?? []).find(
      (a) => a.type?.code === "WIKIPEDIA_LINK" && !!a.url
    );
    return wiki?.url ?? null;
  } catch (err) {
    // Not "no Wikipedia link" -- the server is rate-limited.
    if (isFsBudgetExhausted(err)) throw err;
    return null;
  }
}

type PrimaryIdResponse = {
  places?: Array<{ id: string; names?: Array<{ lang: string; value: string }> }>;
};

async function fetchPrimaryIdResponse(
  primaryId: string,
  opts: PlaceFetchOptions = {},
): Promise<PrimaryIdResponse> {
  const url = `${FS_API_BASE}/${primaryId}`;
  const response = await fetchWithRetry(url, {
    headers: { Accept: "application/json", "Accept-Language": "en" },
  }, opts.timeoutMs);
  if (!response.ok) {
    if (response.status === 404) return {};
    throw new Error(`FamilySearch API error: ${response.status} ${response.statusText}`);
  }
  return (await response.json()) as PrimaryIdResponse;
}

export async function getPlaceCandidateNames(
  primaryId: string,
  opts: PlaceFetchOptions = {},
  { anyLanguage = false }: { anyLanguage?: boolean } = {},
): Promise<string[]> {
  const data = await fetchPrimaryIdResponse(primaryId, opts);
  if (!data.places?.length) return [];

  const allNames = data.places[0].names ?? [];

  // Keep proper-case names: starts uppercase, not all-caps (filters abbreviations
  // like PRT, MN, NL-ZH). English only unless `anyLanguage`: the wiki titles some
  // provinces by their local name (`Zuid-Holland, Netherlands Genealogy`).
  const properEnglish = allNames
    .filter(
      (n) =>
        (anyLanguage || n.lang === "en") &&
        n.value.length > 0 &&
        n.value[0] === n.value[0].toUpperCase() &&
        n.value !== n.value.toUpperCase()
    )
    .map((n) => n.value);

  // Deduplicate; single-word names first (more likely to be the canonical wiki page name)
  const seen = new Set<string>();
  const singleWord: string[] = [];
  const multiWord: string[] = [];
  for (const name of properEnglish) {
    if (seen.has(name)) continue;
    seen.add(name);
    (name.includes(" ") ? multiWord : singleWord).push(name);
  }
  return [...singleWord, ...multiWord];
}

/** One representation of a place, as the place's own listing gives it. */
export interface PlaceRep {
  placeRepId: string;
  /** The English full name; absent when the listing gives none. */
  fullName?: string;
  /** When the representation is valid: FamilySearch's formal range ("+1830/",
   *  "/+1795"); absent when it is valid at every date. */
  dateRange?: string;
  /** Its own name in every language the listing gives (Florence's "Firenze",
   *  "Florenz", "Florence"). */
  names: string[];
}

/** One of a place's own names, in the language FamilySearch files it under
 *  (Arsdorf's `{ lang: "lb", name: "Ueschdref" }`). */
export interface PlaceName {
  lang: string;
  name: string;
}

/** A Primary place ID's listing: its representations, and the place's own
 *  names from the bare entry. */
export interface PlaceListing {
  reps: PlaceRep[];
  names: PlaceName[];
}

/**
 * Get every representation of a Primary place ID, with its English full name,
 * date range and names, and the place's own names with their languages, via the
 * Place_resource endpoint (GET /platform/places/{pid}). The response lists the
 * bare place entry (id === pid, no `display`) followed by its representation
 * entries, each with `place.resourceId === pid`. Only the bare entry lists every
 * name: Arsdorf's (10355380) carries `lb` "Ueschdref", its reps only "Arsdorf".
 *
 * Public (no auth) — the places endpoints accept anonymous requests.
 */
export async function getPlaceListing(
  pid: string,
  opts: PlaceFetchOptions = {},
): Promise<PlaceListing> {
  const url = `${FS_API_BASE}/${encodeURIComponent(pid)}`;

  const response = await fetchWithRetry(url, {
    headers: { Accept: "application/json", "Accept-Language": "en" },
  }, opts.timeoutMs);
  if (!response.ok) {
    if (response.status === 404) return { reps: [], names: [] };
    throw new Error(
      `FamilySearch API error: ${response.status} ${response.statusText}`
    );
  }

  const data = (await response.json()) as FSPlaceLookupResponse;
  const reps: PlaceRep[] = [];
  const names: PlaceName[] = [];
  const seen = new Set<string>();
  for (const entry of data.places ?? []) {
    if (entry.id === pid && !entry.display) {
      for (const n of Array.isArray(entry.names) ? entry.names : []) {
        if (typeof n?.lang === "string" && typeof n.value === "string") {
          names.push({ lang: n.lang, name: n.value });
        }
      }
      continue;
    }
    if (entry.place?.resourceId !== pid || !entry.id || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const fullName = entry.display?.fullName;
    const dateRange = entry.temporalDescription?.formal;
    reps.push({
      placeRepId: entry.id,
      ...(fullName ? { fullName } : {}),
      ...(dateRange ? { dateRange } : {}),
      names: (Array.isArray(entry.names) ? entry.names : [])
        .map((n) => n?.value)
        .filter((value): value is string => typeof value === "string"),
    });
  }
  return { reps, names };
}

/** `getPlaceListing`'s representations. */
export async function getPlaceReps(
  pid: string,
  opts: PlaceFetchOptions = {},
): Promise<PlaceRep[]> {
  return (await getPlaceListing(pid, opts)).reps;
}

/** `getPlaceReps`' representation ids, in order. */
export async function getPlaceRepIds(
  pid: string,
  opts: PlaceFetchOptions = {},
): Promise<string[]> {
  return (await getPlaceReps(pid, opts)).map((rep) => rep.placeRepId);
}
