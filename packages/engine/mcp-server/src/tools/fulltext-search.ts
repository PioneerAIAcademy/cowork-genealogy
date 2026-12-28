import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fsFetch } from "../utils/fs-fetch.js";
import { readForbidden } from "../utils/fs-forbidden.js";
import { toArk } from "../utils/ark.js";
import type {
  FulltextSearchInput,
  FulltextSearchResponse,
  FulltextResult,
  FulltextFacet,
  FSFulltextResponse,
  FSFulltextEntry,
  FSFulltextFacetItem,
} from "../types/fulltext-search.js";

import { compactStagedFulltextSearch } from "../utils/staged-compaction.js";
import { fulltextAdvice } from "../utils/fulltext-advice.js";
import { fetchFulltextSearchable, NOT_FULLTEXT_SEARCHABLE_NOTE } from "../utils/fulltext-searchable.js";
import { rejectedTokenMessage } from "../auth/config.js";

export type { FulltextSearchInput } from "../types/fulltext-search.js";

const FS_FULLTEXT_URL =
  "https://www.familysearch.org/service/search/fulltext/search";

// Refused above, never clamped. At 100, fitting a page of short deed rows to
// TOOL_RESULT_CHAR_BUDGET left about half its rows with no names.
const MAX_COUNT = 50;

const RECORD_PLACE_EXAMPLES: Record<string, string> = {
  recordPlace0: '"10"',
  recordPlace1: '"10,Alabama"',
  recordPlace2: '"10,Alabama,Autauga"',
  recordPlace3: '"10,Alabama,Autauga,Booth"',
};

function validateRecordPlace(field: string, value: string, level: number): void {
  // Pattern: a leading numeric segment followed by exactly `level` non-empty
  // comma-separated segments.  e.g. level 0 → /^\d+$/, level 1 → /^\d+,[^,]+$/
  const pattern = level === 0
    ? /^\d+$/
    : new RegExp(`^\\d+${`(?:,[^,]+)`.repeat(level)}$`);
  if (!pattern.test(value)) {
    throw new Error(
      `${field} value "${value}" is not in the required facet form ` +
      `(e.g. ${RECORD_PLACE_EXAMPLES[field]}). ` +
      `Call fulltext_search with includeFacets: true to get Place facet items, ` +
      `then pass the filterParam value from the facet response.`
    );
  }
}

function validateInput(input: FulltextSearchInput): void {
  if (!input.keywords && !input.name && !input.place && !input.nlQuery && !input.imageGroupNumber) {
    throw new Error(
      "At least one of keywords, name, place, nlQuery, or imageGroupNumber is required."
    );
  }
  if (input.count !== undefined) {
    if (!Number.isInteger(input.count) || input.count < 1 || input.count > MAX_COUNT) {
      throw new Error(
        `count must be between 1 and ${MAX_COUNT}. For more results, page with offset.`
      );
    }
  }
  if (input.offset !== undefined) {
    if (!Number.isInteger(input.offset) || input.offset < 0) {
      throw new Error("offset must be non-negative.");
    }
  }
  if (
    (input.yearFrom !== undefined) !== (input.yearTo !== undefined)
  ) {
    throw new Error("yearFrom and yearTo must be provided together.");
  }
  if (
    input.yearFrom !== undefined &&
    input.yearTo !== undefined &&
    input.yearFrom > input.yearTo
  ) {
    throw new Error("yearFrom must be <= yearTo.");
  }
  for (const field of ["keywords", "place"] as const) {
    const value = input[field];
    if (value && requiredTermJoinedByOr(value)) {
      throw new Error(
        `${field} puts + on a term joined by OR. OR does nothing beside a + term: +Smith OR +Smyth ` +
        `is searched as +Smith +Smyth, so only a page holding every + term matches. For any one of ` +
        `several spellings, send them with no + at all: "John Smith" "Jno Smith" (a page needs one of them). ` +
        `Beside a + term an unprefixed term filters nothing, and a +(...) group breaks its phrases into loose ` +
        `words, so to pair the spellings with a required word, run one search per spelling.`
      );
    }
  }
  for (let n = 0; n <= 3; n++) {
    const field = `recordPlace${n}` as keyof FulltextSearchInput;
    const value = input[field];
    if (value !== undefined) {
      validateRecordPlace(field, value as string, n);
    }
  }
}

/**
 * The query's tokens outside parentheses, each `"…"` phrase one token with its
 * leading operator. A parenthesised group is one token, kept with its operator.
 */
export function topLevelTokens(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let depth = 0;
  let inQuote = false;
  for (const ch of text) {
    if (ch === '"') inQuote = !inQuote;
    else if (!inQuote && ch === "(") depth++;
    else if (!inQuote && ch === ")" && depth > 0) depth--;
    if (!inQuote && depth === 0 && /\s/.test(ch)) {
      if (current) tokens.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

/**
 * True when an `OR` or `||` outside parentheses has a `+`-prefixed term beside
 * it. The service ignores such an OR: `+A OR +B` and `+A || +B` return exactly
 * the pages `+A +B` does.
 */
export function requiredTermJoinedByOr(text: string): boolean {
  const tokens = topLevelTokens(text);
  return tokens.some(
    (t, i) => (t === "OR" || t === "||") && (tokens[i - 1]?.startsWith("+") || tokens[i + 1]?.startsWith("+")),
  );
}

/**
 * Rewrite a `keywords`, `name` or `place` query before it is sent. The service
 * reads a `-` or `+` inside a word as an operator, so `Wilkes-Barre` would be
 * searched as `Wilkes -Barre`: a token with an inner `-`/`+` is quoted, its
 * leading operator kept outside the quotes. A token with `*` or `?` is left
 * unquoted, since a wildcard inside a phrase is not a wildcard. A `"…"` phrase
 * is left as it is, and a stray unbalanced `"` leaves the rest of the string
 * as it is. With `requireEach` (the `name` field), every term or phrase with no
 * leading operator gets a `+`, except a bare initial, which stays optional:
 * under m.queryRequireDefault an unprefixed name is an OR search.
 */
export function rewriteQueryTerms(
  text: string,
  opts: { requireEach: boolean },
): string {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      i++;
      continue;
    }
    const start = i;
    const op = text[i] === "+" || text[i] === "-" ? text[i] : "";
    if (op) i++;

    let unit: string;
    let quoted = false;
    if (text[i] === '"') {
      const close = text.indexOf('"', i + 1);
      if (close === -1) {
        out.push(text.slice(start));
        break;
      }
      unit = text.slice(i, close + 1);
      quoted = true;
      i = close + 1;
    } else {
      let end = i;
      while (end < text.length && !/\s/.test(text[end])) end++;
      unit = text.slice(i, end);
      if (unit.includes('"')) {
        out.push(text.slice(start));
        break;
      }
      i = end;
    }

    if (unit === "") {
      out.push(op);
      continue;
    }
    if (!quoted && !/[*?]/.test(unit) && /[^-+][-+][^-+]/.test(unit)) {
      unit = `"${unit}"`;
    }
    const initial = !quoted && /^\p{L}\.?$/u.test(unit);
    const prefix = op || (opts.requireEach && !initial && /[\p{L}\p{N}]/u.test(unit) ? "+" : "");
    out.push(prefix + unit);
  }
  return out.join(" ");
}

function buildUrl(input: FulltextSearchInput): string {
  const params: string[] = [];
  const add = (key: string, value: string | number): void => {
    params.push(`${key}=${encodeURIComponent(String(value))}`);
  };

  if (input.keywords) add("q.text", rewriteQueryTerms(input.keywords, { requireEach: false }));
  if (input.name) add("q.fullName", rewriteQueryTerms(input.name, { requireEach: true }));
  if (input.place) add("q.recordPlace", rewriteQueryTerms(input.place, { requireEach: false }));
  if (input.nlQuery) add("nlQuery", input.nlQuery);
  if (input.collectionId) add("f.collectionId", input.collectionId);
  if (input.imageGroupNumber) add("q.groupName", input.imageGroupNumber);
  if (input.yearFrom !== undefined) add("q.recordYear.from", input.yearFrom);
  if (input.yearTo !== undefined) add("q.recordYear.to", input.yearTo);
  if (input.recordType) add("f.recordType0", input.recordType);
  if (input.recordPlace0) add("f.recordPlace0", input.recordPlace0);
  if (input.recordPlace1) add("f.recordPlace1", input.recordPlace1);
  if (input.recordPlace2) add("f.recordPlace2", input.recordPlace2);
  if (input.recordPlace3) add("f.recordPlace3", input.recordPlace3);

  add("count", input.count ?? 5);
  add("offset", input.offset ?? 0);

  // m.queryRequireDefault=on requires at least one of the listed terms/phrases
  // to appear in the document.
  add("m.queryRequireDefault", "on");

  if (input.includeFacets) {
    add("m.defaultFacets", "on");
  }

  return `${FS_FULLTEXT_URL}?${params.join("&")}`;
}

function dedupeStrings(arr: string[]): string[] {
  return [...new Set(arr)];
}

// Trimmed strings only, repeats dropped, and any value with no letter or digit
// dropped: upstream sends "-" and "---" as placeholders.
function cleanStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return dedupeStrings(
    value
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim())
      .filter((v) => /[\p{L}\p{N}]/u.test(v)),
  );
}

function mapEntry(entry: FSFulltextEntry): FulltextResult | null {
  if (!entry.id) return null;
  const content = entry.content;

  const names = dedupeStrings(
    (content?.entities ?? [])
      .filter((e) => e.type === "NAME")
      .map((e) => e.value)
  );

  const places = dedupeStrings(
    (content?.entities ?? [])
      .filter((e) => e.type === "PLACE")
      .map((e) => e.value)
  );

  const dates = dedupeStrings(
    (content?.entities ?? [])
      .filter((e) => e.type === "DATE")
      .map((e) => e.value)
  );

  const highlights = content?.highlightTexts ?? [];

  // The fulltext record id is a 3:1: or 3:2: ARK; surface it in canonical
  // `ark:/61903/...` form so it can feed source_attachments directly.
  const result: FulltextResult = { id: toArk(entry.id) };
  if (entry.sourceUrl) result.sourceUrl = entry.sourceUrl;
  if (entry.collectionId) result.collectionId = entry.collectionId;
  if (entry.collectionTitle) result.collectionTitle = entry.collectionTitle;
  if (typeof entry.groupName === "string" && entry.groupName) result.imageGroupNumber = entry.groupName;
  const creators = cleanStringList(entry.creators);
  if (creators.length) result.creators = creators;
  const custodians = cleanStringList(entry.custodians);
  if (custodians.length) result.custodians = custodians;
  const volumes = cleanStringList(entry.volumes);
  if (volumes.length) result.volumes = volumes;
  if (content?.title) result.title = content.title;
  if (content?.recordDate) result.recordDate = content.recordDate;
  if (content?.recordType) result.recordType = content.recordType;
  if (content?.recordPlace) result.recordPlace = content.recordPlace;
  if (content?.textDocument) result.textDocument = content.textDocument;
  if (names.length) result.names = names;
  if (places.length) result.places = places;
  if (dates.length) result.dates = dates;
  if (highlights.length) result.highlightTerms = highlights;

  return result;
}

function parseFilterParam(raw: string): string {
  // Upstream facet `params` are compound: "c.recordPlace1=on&f.recordPlace0=10"
  // or "c.collectionId=on&f.collectionId=M9J1-97G". Extract the value of the
  // last f.<key>=<value> segment. Observed upstream responses carry exactly one
  // f. segment; taking the last is a defensive fallback for an unobserved
  // multi-f. case.
  const segments = raw.split("&");
  let lastFilterValue: string | null = null;
  for (const seg of segments) {
    if (seg.startsWith("f.")) {
      const eqIdx = seg.indexOf("=");
      if (eqIdx !== -1) {
        lastFilterValue = decodeURIComponent(seg.slice(eqIdx + 1));
      }
    }
  }
  return lastFilterValue ?? raw;
}

function mapFacets(raw: FSFulltextFacetItem[]): FulltextFacet[] {
  return raw
    .filter((f) => f.displayName && f.facets?.length)
    .map((f) => ({
      name: f.displayName!,
      count: f.count,
      items: (f.facets ?? [])
        .filter((item) => item.displayName && item.params)
        .slice(0, 20)
        .map((item) => ({
          name: item.displayName!,
          count: item.count,
          filterParam: parseFilterParam(item.params ?? ""),
        })),
    }));
}

function echoQuery(input: FulltextSearchInput): Record<string, string | number | boolean> {
  const echo: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) echo[key] = value as string | number | boolean;
  }
  return echo;
}

export async function fulltextSearchTool(
  input: FulltextSearchInput,
  principal: Principal
): Promise<FulltextSearchResponse> {
  validateInput(input);

  const url = buildUrl(input);

  const fetchHeaders: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": BROWSER_USER_AGENT,
  };
  if (input.nlQuery) {
    fetchHeaders["X-FS-Feature-Tag"] = "search_naturalLanguageSupport";
  }

  const response = await fsFetch(principal, url, { headers: fetchHeaders });

  if (!response.ok) {
    if (response.status === 401) {
      throw new Error(await rejectedTokenMessage(principal, "FamilySearch session expired; call the login tool to re-authenticate."));
    }
    if (response.status === 403) {
      const forbidden = await readForbidden(response);
      if (forbidden.firewall) {
        throw new Error(
          "FamilySearch's firewall blocked the request (403). This is NOT an empty " +
            `result — coverage is unknown. (status 403; body: ${forbidden.snippet})`
        );
      }
      throw new Error(
        "FamilySearch refused this full-text search (403). This is NOT an empty " +
          "result — coverage is unknown. The same search may be answered if " +
          `tried again later. (status 403; body: ${forbidden.snippet})`
      );
    }
    if (response.status === 400) {
      let body: string;
      try {
        body = await response.text();
      } catch {
        body = "";
      }
      throw new Error(
        `FamilySearch full-text search rejected the query (400). ` +
        `Check query syntax — operators: + (require), - (exclude), "..." (phrase), * (wildcard). ` +
        (body ? `Detail: ${body.slice(0, 200)}` : "")
      );
    }
    if (response.status === 429) {
      throw new Error(
        "FamilySearch rate limit reached and did not clear within the retry budget. " +
          "This is NOT an empty result — coverage is unknown. Wait a minute and try again."
      );
    }
    throw new Error(
      `FamilySearch full-text search error: ${response.status} ${response.statusText}`
    );
  }

  const data: FSFulltextResponse = await response.json();
  const entries = data.entries ?? [];
  const results = entries
    .map(mapEntry)
    .filter((r): r is FulltextResult => r !== null);

  // A nil on an image group the volume metadata reports as NOT full-text
  // searchable is a fact about the volume, not about the person. The session
  // behind issue #1988 ran exactly this search against a group already returned
  // with `fulltextSearchable: false` and read the guaranteed zero as evidence of
  // absence. Stated, not enforced: the endpoint can answer unknown, and refusing
  // on unknown would block a legitimate search.
  let notSearchableNote: string | undefined;
  if (
    // Truthiness, NOT `!== undefined`: `buildUrl` gates the `q.groupName`
    // filter the same way, so an empty string runs an UNSCOPED full-corpus
    // search. Gated on `!== undefined` the note then told the caller a nil from
    // the whole corpus was a fact about a volume it never searched.
    input.imageGroupNumber &&
    results.length === 0 &&
    (data.results ?? 0) === 0
  ) {
    // Bounded to the nil + imageGroupNumber case on purpose: this is an extra
    // upstream leg, and it buys nothing on a search that returned rows.
    const searchable = await fetchFulltextSearchable(
      [input.imageGroupNumber],
      principal,
    );
    // `null` is UNKNOWN, not false — no note rather than a wrong one.
    if (searchable !== null && !searchable.has(input.imageGroupNumber)) {
      notSearchableNote = NOT_FULLTEXT_SEARCHABLE_NOTE;
    }
  }

  const out: FulltextSearchResponse = {
    query: echoQuery(input),
    totalResults: data.results ?? 0,
    returned: results.length,
    offset: data.index ?? input.offset ?? 0,
    hasMore: data.links?.next?.href != null,
    // The notes precede `results` — a field after the largest one is the first
    // thing a size bound drops. Contract: record-search-tool-spec-v2.md.
    // Precedes `results` with the other notes, for the same size-bound reason.
    ...(notSearchableNote ? { notFulltextSearchable: notSearchableNote } : {}),
    ...fulltextAdvice({ ...input }, data.results ?? 0),
    results,
  };

  if (input.includeFacets && data.facets) {
    out.facets = mapFacets(data.facets);
  }

  // Every answer: a count-2 page with its transcripts
  // came to 51k. What is cut and why is documented on
  // `compactStagedFulltextSearch`. It lives in `utils/` because the eval harness
  // runs the same function on its canned responses; mirroring it in Python would
  // make the copy that drifts — and did: `search-full-text` was left triaging on
  // a field production strips (#1826).
  compactStagedFulltextSearch(out);

  return out;
}

export const fulltextSearchToolSchema = {
  name: "fulltext_search",
  description:
    "Search FamilySearch's AI-transcribed historical document images using full-text search. " +
    "Unlike the indexed search tool, this searches raw transcript text with Lucene-style operators " +
    "(+ require, - exclude, \"...\" phrase, * wildcard). Finds people mentioned anywhere in a document " +
    "(witnesses, neighbors, heirs, appraisers), not just indexed principals. " +
    "No fuzzy matching — use + to require terms, otherwise default is OR. " +
    "Coverage is an incomplete, continuously growing subset of FamilySearch's images — " +
    "weighted toward English-language records from the Americas, the UK and Australasia, " +
    "and weaker on non-Latin scripts and continental Europe. " +
    "Each result is a triage stub with no transcript — judge a hit by opening it with image_read, " +
    "not by its title, names or places alone; a result naming an unfamiliar country, collection or " +
    "record type is not thereby a different person, only unread. " +
    "A result's creators are the authors or record offices of every volume on its film, and its imageGroupNumber is that film, " +
    "to pass back as imageGroupNumber or to catalog_search as filmNumber; " +
    "its custodians are the archives holding the originals of the volumes on its film, and its volumes their volume or archive reference numbers " +
    "(or a note, kept as sent), for a citation. " +
    "A long names, places or dates list keeps the entries sharing the most words with highlightTerms, then those nearest them, " +
    "and namesCount, placesCount or datesCount gives the full count. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      keywords: {
        type: "string",
        description:
          'Full-text search query with Lucene operators. Use + to require a term, - to exclude, "..." for phrase, * for wildcard (min 3 chars). ' +
          'Examples: +"Patrick Flynn" +Boston, +"Last Will and Testament" +Flynn. Default is OR — always use + for required terms. ' +
          'A + word matches anywhere on the page, even in another person\'s name, so quote a full name. A quoted name misses a page that writes it surname first or with a middle name. ' +
          'For any one of several spellings, send them with no + at all: "John Smith" "Jno Smith". Beside a + term an unprefixed term filters nothing, so pair a required word with one spelling per search. ' +
          "A hyphenated word such as Wilkes-Barre is quoted for you, so its hyphen is not read as an exclude.",
      },
      name: {
        type: "string",
        description:
          "Search within name fields only. Every name term is required: the tool adds + to each term " +
          "(a bare initial such as A. stays optional). Put a name variant in its own call, not in the same name.",
      },
      place: {
        type: "string",
        description:
          "Search within place fields. Note: place matches collection metadata and can cause false positives.",
      },
      nlQuery: {
        type: "string",
        description:
          "Natural language search query or a FamilySearch tree person ID (e.g. \"Search for John Doe born in Austria\" or \"KD96-TV2\").",
      },
      collectionId: {
        type: "string",
        description:
          "Filter to a specific FamilySearch collection by ID. A page is filed in several collections, " +
          "and a result's own collectionId names only one of them: a result naming another collection is still in the one filtered for. " +
          "includeFacets: true lists the collections the results are in (up to 20), with counts.",
      },
      imageGroupNumber: {
        type: "string",
        description:
          "Filter to a specific digitized volume by Image Group Number.",
      },
      yearFrom: {
        type: "number",
        description:
          "Start of a year range on the record's own date (recordDate). A record whose date span overlaps " +
          "the range matches; a year that only appears in the transcript text does not count. Must be paired with yearTo.",
      },
      yearTo: {
        type: "number",
        description:
          "End of the year range on the record's own date (recordDate). Must be paired with yearFrom.",
      },
      recordType: {
        type: "string",
        description: "Filter by record type.",
      },
      recordPlace0: {
        type: "string",
        description:
          "Filter by region. Must be the numeric filterParam from a Place facet " +
          '(e.g. "10" for United States). Call with includeFacets: true first.',
      },
      recordPlace1: {
        type: "string",
        description:
          "Filter by country/state. Must be the filterParam from a Place facet " +
          '(e.g. "10,Alabama"). Drill down: send recordPlace0 with includeFacets: true.',
      },
      recordPlace2: {
        type: "string",
        description:
          "Filter by county. Must be the filterParam from a Place facet " +
          '(e.g. "10,Alabama,Autauga"). Drill down from recordPlace1.',
      },
      recordPlace3: {
        type: "string",
        description:
          "Filter by city. Must be the filterParam from a Place facet " +
          '(e.g. "10,Alabama,Autauga,Booth"). Drill down from recordPlace2.',
      },
      count: {
        type: "number",
        description: "Number of results to return. Default 5, max 50.",
      },
      offset: {
        type: "number",
        description: "Pagination offset. Default 0.",
      },
      includeFacets: {
        type: "boolean",
        description:
          "When true, include facet counts for collection, place, year, and record type in the response. Default false.",
      },
    },
  },
};
