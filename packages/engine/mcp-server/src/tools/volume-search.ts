import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT, TOOL_RESULT_CHAR_BUDGET } from "../constants.js";
import { fsFetch } from "../utils/fs-fetch.js";
import { describeFetchError } from "../utils/http.js";
import {
  RECORD_TYPE_GROUP_NAMES,
  assertKnownGroupNames,
  conceptIdsForGroups,
} from "../utils/record-type-groups.js";
import { RoutineAnswer } from "../tool-result.js";
import {
  resolveStandardPlaceToPlaceId,
  placeIdToRepIds,
  ambiguousPlaceError,
  sameSitePlaces,
  type SameSitePlace,
} from "../utils/place-resolver.js";
import { otherItemsOnFilms } from "../utils/film-items.js";
import { fetchFulltextSearchable } from "../utils/fulltext-searchable.js";
import { formatYearRange } from "../utils/search-helpers.js";
import { volumeRollup, fetchAllGroups, ROLLUP_MAX_PAGES, ROLLUP_PAGE_SIZE } from "../utils/volume-rollup.js";
import { prepareTitleTerms, titleMatches } from "../utils/title-match.js";
import type {
  VolumeSearchInput,
  VolumeSearchResult,
  VolumeGroup,
  OtherFilmItem,
  SimplifiedCoverage,
  MetadataRmsSearchRequest,
  MetadataRmsSearchResponse,
  MetadataRmsGroup,
  MetadataRmsCoverageEntry,
} from "../types/volume-search.js";
import { rejectedTokenMessage } from "../auth/config.js";
import { isFsBudgetExhausted } from "../utils/fs-budget.js";

const RMS_SEARCH_URL =
  "https://sg30p0.familysearch.org/service/records/rms/group-service/group/search";
// `concept-id:…` is an opaque internal id with nothing a reader can use. A
// `title:…` prefix is different in kind: it marks *provenance* — the value came
// from the volume's title rather than the concept taxonomy — and what follows it
// is real, so the prefix is stripped and the value kept.
//
// It appears on `recordTypeOrig` AND `datesOrig`, independently of each other:
// Wayne, Ohio and Kent both return coverages where a `title:`-prefixed date sits
// beside a clean record type (e.g. `"title:1867-1908"` / `"Death records"`), so
// neither field can be normalized on the strength of the other.
//
// Measured live 2026-08-15, full pagination, 1500–1950: over Harjager härad
// 1762 of 1889 record types carry the prefix, and every `title:`-prefixed
// *record type* observed was a real type (Taxation, Census, Probate records,
// Military records, Town records, Church records) — the same types also occur
// unprefixed in the same corpus. Discarding them is what hid the Swedish
// mantalslängder from `volume_search` (issue #572). Prefixed date ranges are far
// rarer (Harjager 4/1889, Wayne 11/710, Kent 1/1379) but reach the agent as an
// unparseable `"title:1683-1700"` — including on `008768877`, the häradsrätt
// court series that issue #1596 names as an unexamined route for that fixture.
const RECORD_TYPE_OPAQUE_RE = /^concept-id:/;
const TITLE_PREFIX_RE = /^title:\s*/;

// At 100 volumes a page, 10 of 33 hosted calls overflowed TOOL_RESULT_CHAR_BUDGET's
// limit (issue #3611); Freeborn, Minnesota 1870–1900 reached 99,517. After merging
// coverage rows, the worst 50-volume window measured on those bundles is 36,939.
// The maximum is 50 too: at one coverage row per volume the densest hosted page
// measured comes to about 23,000 characters at 50 and 45,000 at 100, so only at
// 50 does fitToBudget's last cap fit.
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 50;
// With `summary` the counts cover every volume, so the page is a sample.
const SUMMARY_PAGE_SIZE = 10;
// An upstream error body carries a Java stack trace (about 10,000 characters on
// a real 409); its message is all a caller can act on.
const UPSTREAM_DETAIL_MAX = 200;
export const RESULT_CHAR_BUDGET = TOOL_RESULT_CHAR_BUDGET;
// Coverage rows kept per volume, tried in order, only when a page is still over
// budget after merging. Volumes are never dropped: the upstream cursor has
// already moved past them, so a dropped volume is unreachable.
const COVERAGE_CAPS = [20, 10, 5, 3, 1];
// Coverage rows kept on each of a film's other items.
const OTHER_ITEM_COVERAGE_CAP = 3;
const MAX_TITLE_TERMS = 10;
const MIN_TITLE_TERM_LENGTH = 3;

function validate(input: VolumeSearchInput): void {
  if (!input.standardPlace) {
    throw new Error("volume_search requires a standardPlace.");
  }
  if (input.startYear != null && !Number.isInteger(input.startYear)) {
    throw new Error("startYear must be an integer year (e.g., 1730).");
  }
  if (input.endYear != null && !Number.isInteger(input.endYear)) {
    throw new Error("endYear must be an integer year (e.g., 1810).");
  }
  if (
    input.startYear != null &&
    input.endYear != null &&
    input.endYear < input.startYear
  ) {
    throw new Error("endYear must be greater than or equal to startYear.");
  }
  if (
    input.pageSize != null &&
    (!Number.isInteger(input.pageSize) ||
      input.pageSize < 1 ||
      input.pageSize > MAX_PAGE_SIZE)
  ) {
    throw new Error(`pageSize must be a whole number from 1 to ${MAX_PAGE_SIZE}.`);
  }
  if (input.summary && input.pageToken) {
    throw new Error(
      "summary covers every matching volume, so it is given with the first page only; omit pageToken or summary."
    );
  }
  if (input.recordTypeGroups != null) {
    if (!Array.isArray(input.recordTypeGroups)) {
      throw new Error("recordTypeGroups must be an array of group names.");
    }
    // Never fall through to an unfiltered or empty search: upstream answers an
    // unrecognised concept id with `totalCount: 0` and status 200, which is
    // indistinguishable from a genuine absence of records. Shared with
    // `conceptIdsForGroups`, which repeats the check as a backstop for any
    // future caller that skips this one — one template, so the two cannot word
    // the same failure differently.
    assertKnownGroupNames(input.recordTypeGroups);
  }
  if (input.titleContains != null) {
    const terms = input.titleContains;
    if (
      !Array.isArray(terms) ||
      terms.length === 0 ||
      terms.length > MAX_TITLE_TERMS ||
      !terms.every((t) => typeof t === "string")
    ) {
      throw new Error(`titleContains must be an array of 1 to ${MAX_TITLE_TERMS} words.`);
    }
    const prepared = prepareTitleTerms(terms);
    if (prepared.length !== terms.length || prepared.some((t) => t.length < MIN_TITLE_TERM_LENGTH)) {
      throw new Error(
        `Each titleContains entry needs at least ${MIN_TITLE_TERM_LENGTH} letters, such as a town's name.`
      );
    }
    if (input.summary) {
      throw new Error("summary counts every volume, not only those whose titles match; omit summary or titleContains.");
    }
  }
}

const RMS_HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  Accept: "application/json",
  "User-Agent": BROWSER_USER_AGENT,
  "FS-User-Agent-Chain": "chesworth",
};

async function callGroupSearch(
  body: MetadataRmsSearchRequest,
  principal: Principal,
): Promise<MetadataRmsSearchResponse> {
  let response: Response;
  try {
    response = await fsFetch(principal, RMS_SEARCH_URL, {
      method: "PUT",
      headers: RMS_HEADERS,
      body: JSON.stringify(body),
    });
  } catch (error) {
    // The budget refusal must reach the caller marked: rewrapping it here
    // destroys the marker and every isFsBudgetExhausted guard downstream
    // silently stops firing (same reason as match-engine.ts).
    if (isFsBudgetExhausted(error)) throw error;
    throw new Error(
      `Could not reach FamilySearch volume search API: ${describeFetchError(error)}.`
    );
  }

  if (response.status === 401) {
    throw new Error(await rejectedTokenMessage(principal, "FamilySearch session not accepted; call the login tool to re-authenticate."));
  }
  if (response.status === 403) {
    throw new Error("FamilySearch volume search API error: 403 Forbidden.");
  }
  if (!response.ok) {
    // `statusText` is empty on a bodyless response, which is how a real upstream
    // 409 reached the user as "409 ." -- a status, a space and a full stop, with
    // nothing to act on. Read the body so the message carries whatever upstream
    // did say, and say nothing about WHY it said it: no 409 here is reproducible,
    // and a guessed upstream diagnosis is a claim we cannot defend.
    const body = upstreamDetail(await response.text().catch(() => ""));
    const detail = body ? ` ${body}` : "";
    if (response.status === 409) {
      throw new Error(
        `FamilySearch volume search API error: 409.${detail} ` +
          "A pageToken is only valid alongside a byte-identical search and it expires; " +
          "re-issue this search from the first page with the same standardPlace, year " +
          "range, recordTypeGroups and pageSize, omitting pageToken."
      );
    }
    throw new Error(
      `FamilySearch volume search API error: ${response.status} ${response.statusText}.${detail}`
    );
  }

  return (await response.json()) as MetadataRmsSearchResponse;
}

/**
 * The part of an upstream error body a caller can read: the JSON body's
 * `message`, else the first line of its `trace`, else the text itself, with
 * whitespace collapsed and cut to UPSTREAM_DETAIL_MAX characters.
 */
function upstreamDetail(text: string): string {
  let detail = text.trim();
  if (!detail) return "";
  try {
    const parsed: unknown = JSON.parse(detail);
    if (parsed && typeof parsed === "object") {
      const { message, trace } = parsed as Record<string, unknown>;
      if (typeof message === "string" && message.trim()) detail = message;
      else if (typeof trace === "string" && trace.trim()) detail = trace.trim().split("\n")[0];
    }
  } catch {
    // Not JSON: the text is the detail.
  }
  detail = detail.replace(/\s+/g, " ").trim();
  return detail.length > UPSTREAM_DETAIL_MAX
    ? `${detail.slice(0, UPSTREAM_DETAIL_MAX - 1)}…`
    : detail;
}

function computeRecordSearchablePercent(group: MetadataRmsGroup): number | null {
  const total = group.childCount;
  const indexed = group.indexedChildCount;
  const nonIndexable = group.noIndexableDataChildCount ?? 0;
  if (total == null || indexed == null) return null;
  const denominator = total - nonIndexable;
  if (denominator <= 0) return null;
  return Math.round((indexed / denominator) * 100);
}

/**
 * The year at the start of an ISO-shaped span (`"1683-01-01T00:00:00"` -> 1683).
 *
 * Not `earliestYear`/`latestYear` from `utils/date-helpers.ts`: those parse the
 * repo's genealogical standard-date strings ("11 Sep 1718", "Bet 1870 and 1880")
 * and return null for every ISO form. Widening them would touch the timeline,
 * conflict and warning paths for no gain here.
 *
 * Nor is it `parseYear` in `external-links-search.ts`, which looks like the same
 * job but is not: that one is `Number.parseInt`, which reads 16 out of "16xx"
 * and 999 out of "999-01-01". This wants the leading *four* digits or nothing,
 * because the value is an ISO timestamp and a partial parse would put a
 * plausible-looking wrong year on a coverage. Merging the two means either
 * loosening this or tightening a shipped tool's behaviour.
 */
function leadingYear(value: string | undefined): number | undefined {
  if (value == null) return undefined;
  const match = /^(\d{4})/.exec(value);
  return match ? Number(match[1]) : undefined;
}

/** One upstream coverage row, mapped but not yet merged. */
interface MappedCoverage {
  place: string;
  dateRange?: string;
  recordType?: string;
  recordTypeConceptId?: number;
}

function mapCoverage(entry: MetadataRmsCoverageEntry): MappedCoverage {
  const coverage: MappedCoverage = { place: entry.place ?? "" };
  const startYear = leadingYear(entry.fromdateString);
  const endYear = leadingYear(entry.todateString);

  // Strip first, then decide: the fallback has to key off "nothing survived",
  // not "the field was absent". A `datesOrig` of `"title:"` strips to empty, and
  // keying off presence would skip the fallback and emit years with no range —
  // the very outcome the fallback exists to prevent.
  const displayRange =
    entry.datesOrig?.replace(TITLE_PREFIX_RE, "").trim() ?? "";
  // `datesOrig` is display text and is absent more often than the structured
  // pair — Wayne, Ohio carries it on 335 of 463 coverages against 462 for the
  // pair — so fall back rather than emitting no date at all. The fallback is
  // `collections_search`'s own formatter, so the two tools cannot describe one
  // span differently; `""` from it means "no range", which leaves the optional
  // field off.
  // With the structured years gone from the output, `dateRange` is the only date
  // on a row, so a one-sided span says which side is open: `formatYearRange`
  // renders a lone start year as a bare "1870", which reads as that year alone.
  const dateRange =
    displayRange ||
    (startYear != null && endYear == null
      ? `from ${startYear}`
      : endYear != null && startYear == null
        ? `until ${endYear}`
        : formatYearRange(startYear, endYear));
  if (dateRange) coverage.dateRange = dateRange;
  const rawType = entry.recordTypeOrig;
  if (rawType != null && !RECORD_TYPE_OPAQUE_RE.test(rawType)) {
    const recordType = rawType.replace(TITLE_PREFIX_RE, "").trim();
    if (recordType) coverage.recordType = recordType;
  }
  if (typeof entry.recordTypeConceptId === "number") {
    coverage.recordTypeConceptId = entry.recordTypeConceptId;
  }
  return coverage;
}

/**
 * Collapse rows that differ only by place. Statewide series repeat one date range
 * and record type across dozens of towns — Freeborn's muster rolls carry 31–48
 * rows each — and that repetition is most of an oversized page.
 *
 * Keyed on the record type the reader sees: with a `recordType`, two rows that
 * share it merge even when their concept ids differ, so no two output rows look
 * identical. Only a row with no `recordType` keys on (and shows) its concept id.
 */
export function mergeCoverages(rows: MappedCoverage[]): SimplifiedCoverage[] {
  const merged: SimplifiedCoverage[] = [];
  const byKey = new Map<string, SimplifiedCoverage>();
  for (const row of rows) {
    // `datesOrig` writes a span with an en-dash, an em-dash or a spaced hyphen
    // where the fallback writes a bare hyphen, so one span would otherwise key
    // several ways; the first-seen text is what shows.
    const date = (row.dateRange ?? "").replace(/\s*[–—-]\s*/g, "-");
    const key = row.recordType != null
      ? `type\u0000${date}\u0000${row.recordType}`
      : `concept\u0000${date}\u0000${row.recordTypeConceptId ?? ""}`;
    let out = byKey.get(key);
    if (!out) {
      out = { places: [] };
      if (row.dateRange) out.dateRange = row.dateRange;
      if (row.recordType != null) out.recordType = row.recordType;
      else if (row.recordTypeConceptId != null) {
        out.recordTypeConceptId = row.recordTypeConceptId;
      }
      byKey.set(key, out);
      merged.push(out);
    }
    if (row.place && !out.places.includes(row.place)) out.places.push(row.place);
  }
  return merged;
}

function mapGroup(
  group: MetadataRmsGroup,
  fulltextSet: Set<string> | null
): VolumeGroup {
  const imageGroupNumber = group.groupName;
  const imageCount = group.childCount ?? null;
  const recordSearchablePercent = computeRecordSearchablePercent(group);
  const fulltextSearchable =
    fulltextSet === null ? null : fulltextSet.has(imageGroupNumber);

  const result: VolumeGroup = {
    imageGroupNumber,
    imageCount,
    recordSearchablePercent,
    fulltextSearchable,
    languages: group.languages ?? [],
    coverages: mergeCoverages((group.coverages ?? []).map(mapCoverage)),
  };

  // childCount counts only the images this user can view, so 0 is the same set
  // upstream's `permissionCheck: "IMAGE"` drops (spec, "Which volumes this user
  // can view").
  if (imageCount === 0) result.imagesViewable = false;
  if (group.title != null) result.title = group.title;
  if (group.volumes != null) result.volumes = group.volumes;

  return result;
}

/** A film's other item, its coverage merged as a volume's is and cut to
 *  OTHER_ITEM_COVERAGE_CAP rows. */
function mapOtherItem(
  imageGroupNumber: string,
  entries: MetadataRmsCoverageEntry[],
): OtherFilmItem {
  const coverages = mergeCoverages(entries.map(mapCoverage));
  return coverages.length > OTHER_ITEM_COVERAGE_CAP
    ? {
        imageGroupNumber,
        coverages: coverages.slice(0, OTHER_ITEM_COVERAGE_CAP),
        coverageCount: coverages.length,
      }
    : { imageGroupNumber, coverages };
}

/**
 * Keep the serialized answer under `budget` characters by shortening coverage
 * lists, longest first, to each cap in COVERAGE_CAPS in turn, marking every
 * shortened volume with `coverageCount`. Longest first, so one oversized volume
 * does not cost its neighbours rows they had room for. Never drops a volume. If
 * even the smallest cap does not fit, returns that most-shortened answer.
 */
export function fitToBudget(
  result: VolumeSearchResult,
  budget: number = RESULT_CHAR_BUDGET
): VolumeSearchResult {
  let size = JSON.stringify(result).length;
  if (size <= budget) return result;
  const groups = [...result.results];
  // Compact JSON serializes each array element on its own, so replacing one
  // volume changes the answer's length by exactly the change in that volume's.
  const lengths = groups.map((g) => JSON.stringify(g).length);
  const longestFirst = groups
    .map((_, i) => i)
    .sort((a, b) => groups[b].coverages.length - groups[a].coverages.length);
  for (const cap of COVERAGE_CAPS) {
    for (const i of longestFirst) {
      const g = result.results[i];
      if (g.coverages.length <= cap) break;
      groups[i] = { ...g, coverages: g.coverages.slice(0, cap), coverageCount: g.coverages.length };
      const length = JSON.stringify(groups[i]).length;
      size += length - lengths[i];
      lengths[i] = length;
      if (size <= budget) return { ...result, results: groups };
    }
  }
  return { ...result, results: groups };
}

// A volume is already reachable by a faster tool than browsing once either
// signal clears this bar: fulltext_search once fulltextSearchable is true, or
// record_search once at least half its indexable images are indexed. Below the
// bar, or when a signal is null (unknown), the volume stays a browse candidate.
const SEARCHABLE_PERCENT_THRESHOLD = 50;

function isAlreadySearchable(group: VolumeGroup): boolean {
  return (
    group.fulltextSearchable === true ||
    (group.recordSearchablePercent != null &&
      group.recordSearchablePercent >= SEARCHABLE_PERCENT_THRESHOLD)
  );
}

// A volume at or above the threshold is reachable by record_search regardless
// of its full-text status, so "indexed" wins the label even when the volume is
// also full-text searchable -- search-images routes an indexed volume to
// search-records first.
function searchableLabel(group: VolumeGroup): "indexed" | "full-text" {
  return group.recordSearchablePercent != null &&
    group.recordSearchablePercent >= SEARCHABLE_PERCENT_THRESHOLD
    ? "indexed"
    : "full-text";
}

function searchableOmittedLine(label: string, coverage: SimplifiedCoverage): string {
  const recordType =
    coverage.recordType ??
    (coverage.recordTypeConceptId != null ? `concept-id:${coverage.recordTypeConceptId}` : "");
  const places = coverage.places.join("; ");
  return `${label} | ${recordType} | ${coverage.dateRange ?? ""} | ${places}`;
}

/**
 * Collapse this page's already-searchable volumes (fulltextSearchable, or at
 * least SEARCHABLE_PERCENT_THRESHOLD% recordSearchablePercent) to one line
 * each in `searchableOmitted`, leaving only volumes still worth a browse in
 * `results`. A volume with no known qualifying signal (both null, or neither
 * clears the bar) stays in `results` -- a null never omits on its own. A
 * volume carrying imagesViewable: false is never omitted: it stays in
 * `results`, so its mark reaches the caller even when it is full-text
 * searchable. Lines
 * are deduped by their full text across the whole page; a volume with no
 * coverage rows still contributes one line, so it is not silently dropped.
 * Pure function of its input: called identically by the tool and, on a canned
 * fixture, by the eval mock (CLAUDE.md, "Code reuse").
 */
export function filterSearchableVolumes(result: VolumeSearchResult): VolumeSearchResult {
  const kept: VolumeGroup[] = [];
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const group of result.results) {
    if (group.imagesViewable === false || !isAlreadySearchable(group)) {
      kept.push(group);
      continue;
    }
    const label = searchableLabel(group);
    const rows = group.coverages.length > 0 ? group.coverages : [{ places: [] }];
    for (const coverage of rows) {
      const line = searchableOmittedLine(label, coverage);
      if (!seen.has(line)) {
        seen.add(line);
        lines.push(line);
      }
    }
  }
  return { ...result, results: kept, searchableOmitted: lines };
}

// A page token that carries the other places page 1 searched, so a later page
// sends the same body without looking them up again: a lookup that failed on
// one page and not the other would change the body, and upstream answers 409.
const TOKEN_PREFIX = "vs1.";

interface CarriedPlaces {
  repIds: string[];
  alsoSearched: string[];
}

function wrapPageToken(token: string, carried: CarriedPlaces): string {
  if (carried.repIds.length === 0) return token;
  const body = JSON.stringify({ t: token, r: carried.repIds, a: carried.alsoSearched });
  return TOKEN_PREFIX + Buffer.from(body, "utf8").toString("base64url");
}

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/** A caller's pageToken: upstream's token, and the other places page 1 searched
 *  (none for a token this tool did not wrap). */
function unwrapPageToken(pageToken: string): { token: string; carried: CarriedPlaces } {
  if (!pageToken.startsWith(TOKEN_PREFIX)) {
    return { token: pageToken, carried: { repIds: [], alsoSearched: [] } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(pageToken.slice(TOKEN_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    parsed = null;
  }
  const { t, r, a } = (parsed ?? {}) as Record<string, unknown>;
  if (typeof t !== "string" || !isStrings(r) || !isStrings(a)) {
    throw new Error(
      "pageToken is not one this tool returned; re-issue this search from the first page, omitting pageToken."
    );
  }
  return { token: t, carried: { repIds: r, alsoSearched: a } };
}

// With titleContains a page is a slice of the title matches, so its token holds
// the offset of the next slice, with the other places page 1 searched.
const TITLE_TOKEN_PREFIX = "vt1.";

function wrapTitleToken(offset: number, carried: CarriedPlaces): string {
  const body = JSON.stringify({ o: offset, r: carried.repIds, a: carried.alsoSearched });
  return TITLE_TOKEN_PREFIX + Buffer.from(body, "utf8").toString("base64url");
}

function unwrapTitleToken(pageToken: string): { offset: number; carried: CarriedPlaces } {
  let parsed: unknown = null;
  if (pageToken.startsWith(TITLE_TOKEN_PREFIX)) {
    try {
      parsed = JSON.parse(Buffer.from(pageToken.slice(TITLE_TOKEN_PREFIX.length), "base64url").toString("utf8"));
    } catch {
      parsed = null;
    }
  }
  const { o, r, a } = (parsed ?? {}) as Record<string, unknown>;
  if (typeof o !== "number" || !Number.isInteger(o) || o < 0 || !isStrings(r) || !isStrings(a)) {
    throw new Error(
      "pageToken is not one a titleContains search returned; re-issue this search from the first page, omitting pageToken."
    );
  }
  return { offset: o, carried: { repIds: r, alsoSearched: a } };
}

/** What a caller inside the server can turn off. */
export interface VolumeSearchOptions {
  /** List the page's films' other items (default true). */
  otherItems?: boolean;
}

export async function volumeSearchTool(
  input: VolumeSearchInput,
  principal: Principal
): Promise<VolumeSearchResult> {
  return volumeSearch(input, {}, principal);
}

export async function volumeSearch(
  input: VolumeSearchInput,
  options: VolumeSearchOptions,
  principal: Principal
): Promise<VolumeSearchResult> {
  validate(input);
  if (input.pageToken?.startsWith(TITLE_TOKEN_PREFIX) && !input.titleContains) {
    throw new Error(
      "This pageToken came from a titleContains search; send the same titleContains with it."
    );
  }
  const titlePage =
    input.titleContains && input.pageToken ? unwrapTitleToken(input.pageToken) : null;
  const page = input.pageToken && !input.titleContains ? unwrapPageToken(input.pageToken) : null;

  // fsFetch handles auth internally; the first FS call will surface a login
  // error if needed. Place resolution runs first (no auth required).

  // Resolve the standard place name -> placeId -> all of its representation
  // IDs. The two failures are answered separately: a name that matches nothing
  // is a different problem from one that matches several spots, and the second
  // is recoverable in one call once the candidates are named. Never auto-pick
  // among them -- that researches the wrong jurisdiction silently.
  const resolution = await resolveStandardPlaceToPlaceId(input.standardPlace);
  if (resolution.kind === "ambiguous") {
    throw ambiguousPlaceError(input.standardPlace, resolution.candidates);
  }
  if (resolution.kind === "unresolved") {
    // A Places API failure is a fault; only a name that matches nothing is an answer.
    const Raise = resolution.fault === undefined ? RoutineAnswer : Error;
    throw new Raise(
      `Could not resolve "${input.standardPlace}" to a single place; ` +
        "use place_search to get a standard place name first."
    );
  }
  const placeId = resolution.placeId;

  const ownRepIds = await placeIdToRepIds(placeId);
  if (ownRepIds.length === 0) {
    throw new Error(
      `No place representations found for "${input.standardPlace}".`
    );
  }
  // The same town filed under another place (an earlier jurisdiction, or a
  // district of its own full name) holds volumes no search of this place
  // reaches. A district is named with its type, so a name in alsoSearched is
  // never mistaken for a town that was not searched. Extra, so a failed lookup only
  // leaves them out. A later page searches what page 1 did, from its token.
  let carried: CarriedPlaces;
  const earlier = page ?? titlePage;
  if (earlier) {
    carried = earlier.carried;
  } else {
    const sameSite = await sameSitePlaces(placeId).catch((error: unknown): SameSitePlace[] => {
      if (isFsBudgetExhausted(error)) throw error;
      return [];
    });
    const own = new Set(ownRepIds);
    carried = {
      repIds: [...new Set(sameSite.flatMap((p) => p.repIds))].filter((id) => !own.has(id)),
      alsoSearched: [
        ...new Set(
          sameSite.flatMap((p) =>
            p.type ? p.fullNames.map((name) => `${name} (${p.type})`) : p.fullNames,
          ),
        ),
      ],
    };
  }
  const placeRepIds = [...new Set([...ownRepIds, ...carried.repIds])];
  const alsoSearched = carried.repIds.length > 0 ? carried.alsoSearched : [];

  // The RMS API filters by ISO date strings; volume coverage is a year-range
  // concern, so derive whole-year bounds from the integer year inputs.
  const fromDateString =
    input.startYear != null ? `${input.startYear}-01-01` : undefined;
  const toDateString =
    input.endYear != null ? `${input.endYear}-12-31` : undefined;

  // Anchors plus strays for each requested group. An empty array is left off the
  // body entirely: upstream treats `recordTypeConceptIds: []` as no filter, so
  // sending it would be a no-op that reads like a filter in the request log.
  const recordTypeConceptIds = input.recordTypeGroups?.length
    ? conceptIdsForGroups(input.recordTypeGroups)
    : undefined;

  const pageSize = input.pageSize ?? (input.summary ? SUMMARY_PAGE_SIZE : DEFAULT_PAGE_SIZE);

  const body: MetadataRmsSearchRequest = {
    coverage: {
      // RMS expects numeric rep IDs; the resolver returns them as strings.
      // Drop any non-numeric id rather than emitting NaN (-> null) into the body.
      placeRepIds: placeRepIds.map(Number).filter((n) => !Number.isNaN(n)),
      ...(fromDateString ? { fromDateString } : {}),
      ...(toDateString ? { toDateString } : {}),
      ...(recordTypeConceptIds?.length ? { recordTypeConceptIds } : {}),
    },
    types: ["NATURAL"],
    returnChildCounts: true,
    active: true,
    pageSize,
    ...(page ? { nextPageToken: page.token } : {}),
  };

  // A volume catalogued at a country can name its town only in its title, and
  // upstream cannot filter on titles, so every volume the search matches is read
  // and its title tested here, on every page. validate() has refused summary.
  let titleSearch: VolumeSearchResult["titleSearch"];
  let titleMatchesLeftOut = 0;
  let titleNextToken: string | undefined;
  let response: MetadataRmsSearchResponse;
  let summary: Awaited<ReturnType<typeof volumeRollup>> | string | undefined;
  if (input.titleContains) {
    const terms = prepareTitleTerms(input.titleContains);
    const all = await fetchAllGroups(body, principal, callGroupSearch);
    // Sorted, so a later page's offset lands in the same list whatever order
    // upstream returns the volumes in on that read.
    const matched = all.groups
      .filter((g) => titleMatches(g.title, terms))
      .sort((a, b) => a.groupName.localeCompare(b.groupName, "en", { numeric: true }));
    titleSearch = { volumesMatched: all.total, volumesRead: all.groups.length };
    const offset = titlePage?.offset ?? 0;
    const end = offset + pageSize;
    titleMatchesLeftOut = Math.max(0, matched.length - end);
    response = { groups: matched.slice(offset, end), totalCount: matched.length };
    if (titleMatchesLeftOut > 0) titleNextToken = wrapTitleToken(end, carried);
  } else {
    [response, summary] = await Promise.all([
      callGroupSearch(body, principal),
      // The summary is extra: its failure must never cost the caller the page.
      input.summary
        ? volumeRollup(body, principal, callGroupSearch).catch(
            (error: unknown) => (error instanceof Error ? error.message : String(error))
          )
        : undefined,
    ]);
  }

  const groups = response.groups ?? [];
  const groupNames = groups.map((g) => g.groupName);

  const fulltextSet = groupNames.length > 0
    ? await fetchFulltextSearchable(groupNames, principal)
    : new Set<string>();

  const results = groups.map((g) => mapGroup(g, fulltextSet));
  const otherItems =
    options.otherItems === false
      ? { items: [], leftOut: 0, unchecked: [] }
      : await otherItemsOnFilms(groupNames, principal);

  const query: VolumeSearchResult["query"] = { standardPlace: input.standardPlace, pageSize };
  if (input.startYear != null) query.startYear = input.startYear;
  if (input.endYear != null) query.endYear = input.endYear;
  // Only when a filter was actually applied. An empty array means "no filter"
  // upstream and is omitted from the request body, so echoing it back would
  // describe a filtered search that never happened.
  if (input.recordTypeGroups?.length) {
    query.recordTypeGroups = input.recordTypeGroups;
  }
  if (input.titleContains) query.titleContains = input.titleContains;

  const result: VolumeSearchResult = {
    query,
    totalResults: response.totalCount ?? 0,
    ...(titleSearch ? { titleSearch } : {}),
    ...(titleMatchesLeftOut > 0 ? { titleMatchesLeftOut } : {}),
    ...(alsoSearched.length > 0 ? { alsoSearched } : {}),
    results,
  };

  if (response.nextPageToken != null) {
    result.nextPageToken = wrapPageToken(response.nextPageToken, carried);
  }
  if (titleNextToken) result.nextPageToken = titleNextToken;
  if (typeof summary === "string") result.summaryError = summary;
  else if (summary) result.summary = summary;
  if (otherItems.items.length > 0) {
    result.otherItemsOnFilm = otherItems.items.map((item) =>
      mapOtherItem(item.imageGroupNumber, item.coverages),
    );
  }
  if (otherItems.leftOut > 0) result.otherItemsOnFilmLeftOut = otherItems.leftOut;
  if (otherItems.unchecked.length > 0) result.otherItemsOnFilmUnchecked = otherItems.unchecked;

  return fitToBudget(input.omitSearchable ? filterSearchableVolumes(result) : result);
}

export const volumeSearchSchema = {
  name: "volume_search",
  description:
    "Search FamilySearch's Records Management Service for image groups — " +
    "digitized volumes of historical documents (microfilm rolls, book scans) — " +
    "covering a place and year range. Provide a standardPlace from place_search and an " +
    "optional year range. For each volume it returns coverage (places, dates, " +
    "record types), how much of the volume is indexed for record_search " +
    "(recordSearchablePercent), and whether it is full-text searchable " +
    "(fulltextSearchable). " +
    "A volume carrying imagesViewable: false (imageCount then reads 0) has no " +
    "images this user can view online; it is possibly viewable at a FamilySearch " +
    "Center or an affiliate library, so do not plan image_search or image_read on it. " +
    "Each coverage row lists every place (`places`) that shares its date range and " +
    "record type. " +
    "A search for a town returns the volumes catalogued at the town, not those " +
    "catalogued at the county, municipality or department above it, and many registers " +
    "are catalogued there: search the place above as well, and read each volume's " +
    "`places` to see where it was catalogued. " +
    "A volume catalogued at a whole country, as many national censuses are, names its " +
    "town or parish only in its title: search the country with titleContains set to " +
    "the town's or parish's name, and only volumes whose title names it are returned. " +
    "titleSearch then says how many volumes were read. " +
    "Results are paginated, 50 volumes a page by default and 10 with summary — " +
    "pass back nextPageToken " +
    "(with the same standardPlace, years, record-type groups and pageSize) as " +
    "pageToken to get the next page. A volume carrying coverageCount had its " +
    "coverages shortened to fit the answer; call again with a smaller pageSize, " +
    "starting from the first page, to see them all. " +
    "Optionally narrow to record-type groups with recordTypeGroups. " +
    "Set omitSearchable to drop already-searchable volumes from results into " +
    "one-line entries in searchableOmitted. " +
    "When the town is also filed under another FamilySearch place, such as an " +
    "earlier jurisdiction (another town-level place within about 2 km that shares a " +
    "name) or a district of the same full name at the same spot, that place is " +
    "searched too and named in alsoSearched. So is the town a " +
    "church's parish stands in, which often holds that parish's registers. " +
    "For the films of this page's volumes, otherItemsOnFilm lists up to 10 of their " +
    "other items that this page did not return, in film order, with the coverage " +
    "FamilySearch gives them; some may be on a later page. otherItemsOnFilmLeftOut " +
    "counts the film groups past that limit, and otherItemsOnFilmUnchecked names films " +
    "whose groups could not all be listed or read. " +
    "A volume's places, dates and record types come from FamilySearch's catalog " +
    "records and can be wrong, so check the volume's first images before relying on " +
    "them. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      standardPlace: {
        type: "string",
        description:
          "Standard place name (the `standardPlace` field from place_search). " +
          "Required. The tool resolves it to a placeId and its place " +
          "representation IDs for the query.",
      },
      startYear: {
        type: "integer",
        description:
          "Earliest year of interest (inclusive), e.g. 1730. Omit for all periods.",
      },
      endYear: {
        type: "integer",
        description:
          "Latest year of interest (inclusive), e.g. 1810. Must be >= startYear. " +
          "Omit for all periods.",
      },
      recordTypeGroups: {
        type: "array",
        items: { type: "string", enum: [...RECORD_TYPE_GROUP_NAMES] },
        description:
          "Restrict to volumes of these record-type groups. Multiple groups are " +
          "OR-ed. Selecting a group also returns the groups nested beneath it — " +
          "'Government' also returns Tax, Prison, Poor Law, Passports and more. " +
          "This filters volumes, not coverages: a matched volume is returned with " +
          "all of its coverage rows, so some will carry other record types and " +
          "years outside the requested range. Omit to search all record types.",
      },
      pageSize: {
        type: "integer",
        minimum: 1,
        maximum: 50,
        description:
          "Volumes per page, 1–50. Defaults to 50, or 10 with summary. Every page " +
          "of one search must use the same pageSize, so the next page sends the " +
          "query.pageSize the previous page echoed.",
      },
      pageToken: {
        type: "string",
        description:
          "Pagination cursor. Pass the nextPageToken from a previous " +
          "response, together with the same standardPlace/startYear/endYear/" +
          "recordTypeGroups/pageSize, to fetch the next page.",
      },
      summary: {
        type: "boolean",
        description:
          "Set true to also get `summary`: every matching volume " +
          "(not just this page) counted by record-type group, with how many are " +
          "browse-only and how many full-text-only, plus an untyped bucket and " +
          "notViewable, how many this user cannot view online. A volume " +
          "counts in every group its " +
          "coverages reach, parents included. First page only — not with pageToken. " +
          "Slower: it reads all matching volumes. If it cannot be computed, the page " +
          "still returns, with `summaryError` saying why.",
      },
      omitSearchable: {
        type: "boolean",
        description:
          "Set true to drop volumes that are already fulltextSearchable or at " +
          "least 50% recordSearchablePercent out of results, replacing each with " +
          "a one-line entry in searchableOmitted: " +
          "`<indexed|full-text> | <recordType> | <dateRange> | <places>`. Runs on " +
          "this page only, so results can be empty while nextPageToken is set. " +
          "totalResults is unaffected. A volume carrying imagesViewable: false " +
          "stays in results.",
      },
      titleContains: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: MAX_TITLE_TERMS,
        description:
          "Return only volumes whose title names one of these words, such as a " +
          "town's or parish's name and its older spellings. Case and accents are " +
          "ignored, and a word of 6 or more letters also matches a title word one " +
          "letter off. The tool reads every volume the place, years and record-type " +
          `groups match, up to ${ROLLUP_PAGE_SIZE * ROLLUP_MAX_PAGES}, so give a year range ` +
          "and recordTypeGroups when searching a country. A page holds up to pageSize " +
          "matches; titleMatchesLeftOut counts those after it, and nextPageToken, sent " +
          "back with the same titleContains, gets them. titleSearch gives volumesMatched " +
          "and volumesRead, and fewer read than matched means some volumes were not " +
          "read. Not with summary.",
      },
    },
    required: ["standardPlace"],
  },
};
