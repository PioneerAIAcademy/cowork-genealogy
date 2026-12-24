// Types for the volume_search tool.
//
// Searches FamilySearch's Records Management Service (RMS) for digitized
// volumes (image groups: microfilm rolls, book scans) covering a place and
// year range. Returns coverage metadata plus two searchability signals:
// recordSearchablePercent and fulltextSearchable.
// See docs/specs/volume-search-tool-spec.md.

// ---------- Tool input ----------

export interface VolumeSearchInput {
  standardPlace: string;
  startYear?: number;
  endYear?: number;
  /**
   * Record-type group names from RECORD_TYPE_GROUP_NAMES. OR-ed; an empty array
   * means no filter, matching the upstream behaviour for an empty id list.
   */
  recordTypeGroups?: string[];
  /**
   * Volumes per page, 1–50; defaults to 50, or 10 with `summary`. Part of the
   * request body, so a pageToken is only valid alongside the same pageSize.
   */
  pageSize?: number;
  pageToken?: string;
  /** First page only: also count every matching volume by record-type group. */
  summary?: boolean;
  /**
   * Collapse this page's already-searchable volumes (`fulltextSearchable`, or
   * at least 50% `recordSearchablePercent`) to one line each in
   * `searchableOmitted`, leaving only volumes still worth a browse in
   * `results`. A volume carrying `imagesViewable: false` is never omitted: it
   * stays in `results`, so its mark reaches the caller even when it is
   * full-text searchable. Runs per page, before the answer-size budget.
   */
  omitSearchable?: boolean;
  /**
   * Keep only volumes whose title names one of these words (`titleMatches`).
   * The tool reads every volume the place, years and groups match on every
   * page; a page is a slice of the matches. Not with summary.
   */
  titleContains?: string[];
}

// ---------- RMS request ----------

export interface MetadataRmsCoverageRequest {
  // Numeric rep IDs — the RMS API's expected wire format. The resolver returns
  // them as strings; the tool maps them to numbers for the request body.
  placeRepIds: number[];
  fromDateString?: string;
  toDateString?: string;
  /**
   * Record-type filter. Undocumented upstream; matches by hierarchy containment
   * and ORs the array. Must sit inside `coverage` — at the top level of the
   * request body it is silently ignored.
   */
  recordTypeConceptIds?: number[];
}

export interface MetadataRmsSearchRequest {
  coverage: MetadataRmsCoverageRequest;
  types: string[];
  returnChildCounts: boolean;
  active: boolean;
  pageSize: number;
  nextPageToken?: string;
  /**
   * Undocumented, 1-based; matches the token pages exactly (probed 2026-10-22).
   * Used only by the rollup, which falls back to token paging if it stops working.
   */
  pageNumber?: number;
  /**
   * Undocumented; upstream answered 400 to other values (2026-12-14). `IMAGE` drops the
   * volumes whose images this user cannot view. The tool never sends it:
   * `childCount` is 0 on exactly those volumes, so `imagesViewable` reads the
   * same answer from one search. Sent only by `dev/probe-volume-permission.ts`.
   */
  permissionCheck?: "RECORD" | "IMAGE" | "ANY";
}

// ---------- RMS response ----------

export interface MetadataRmsCoverageEntry {
  place?: string;
  datesOrig?: string;
  recordTypeOrig?: string;
  /** Stable key for the record type; `recordTypeOrig` is display text. */
  recordTypeConceptId?: number;
  /**
   * The concept's ancestor chain, root-first, ending in `recordTypeConceptId`.
   * No shipped code reads it — it is how `dev/probe-record-type-groups.ts`
   * resolves a stray's real parent, which is the evidence behind the group
   * table, and it is listed here so this interface describes the whole coverage
   * row rather than only the parts the tool consumes.
   */
  recordTypeConceptIdHierarchy?: number[];
  /** ISO-shaped span start, e.g. `"1683-01-01T00:00:00"`. */
  fromdateString?: string;
  /** ISO-shaped span end, e.g. `"1700-12-31T23:59:59.999"`. */
  todateString?: string;
}

export interface MetadataRmsGroup {
  id: string;
  groupName: string;
  coverages?: MetadataRmsCoverageEntry[];
  languages?: string[];
  title?: string;
  volumes?: string[];
  /**
   * Populated inline when `returnChildCounts: true` is sent. Counts the images
   * this user can view: a volume whose images are refused reads 0 here though
   * its images exist (probed 2026-12-14; `dev/probe-volume-permission.ts`).
   */
  childCount?: number;
  indexedChildCount?: number;
  noIndexableDataChildCount?: number;
}

export interface MetadataRmsSearchResponse {
  groups?: MetadataRmsGroup[];
  numberReturned?: number;
  totalCount?: number;
  nextPageToken?: string;
}

// Response from the full-text searchability endpoint
export interface FulltextGroupNumberResponse {
  ids?: string[];
}

// ---------- Tool output ----------

/**
 * One coverage row after merging: every upstream row sharing this row's
 * `dateRange` and `recordType` (or, with no `recordType`, its concept id)
 * contributes its place to `places`.
 */
export interface SimplifiedCoverage {
  places: string[];
  dateRange?: string;
  recordType?: string;
  /**
   * The concept id behind the record type, emitted only when `recordType` is
   * absent: `recordType` is locale- and collection-specific display text, absent
   * on ~18% of coverages and sometimes an unusable `concept-id:` placeholder.
   */
  recordTypeConceptId?: number;
}

export interface VolumeGroup {
  imageGroupNumber: string;
  imageCount: number | null;
  /**
   * Present only when this user cannot view the volume's images online
   * (`imageCount` 0). The volume is kept: it is possibly viewable at a
   * FamilySearch Center or an affiliate library. Absent on every other volume,
   * because writing `true` on each one pushed a measured 50-volume page past the
   * answer budget.
   */
  imagesViewable?: false;
  recordSearchablePercent: number | null;
  fulltextSearchable: boolean | null;
  title?: string;
  volumes?: string[];
  languages: string[];
  coverages: SimplifiedCoverage[];
  /**
   * Present only when `coverages` was shortened to keep the answer under the
   * character budget: the number of merged rows before shortening.
   */
  coverageCount?: number;
}

export interface VolumeSearchResult {
  query: {
    standardPlace: string;
    startYear?: number;
    endYear?: number;
    recordTypeGroups?: string[];
    pageSize: number;
    titleContains?: string[];
  };
  totalResults: number;
  /**
   * Present only with `titleContains`: how many volumes the place, years and
   * groups match, and how many of them had their titles read. Fewer read than
   * matched means the rest were past the read limit.
   */
  titleSearch?: { volumesMatched: number; volumesRead: number };
  /** Present only with `titleContains`, when matches remain after this page. */
  titleMatchesLeftOut?: number;
  /**
   * Present only when the place's town is also filed under other FamilySearch
   * places (an earlier jurisdiction within about 2 km sharing a name, or a
   * district of its own full name at the same spot): their full names, all
   * searched with it; a district's is followed by its type in parentheses.
   */
  alsoSearched?: string[];
  nextPageToken?: string;
  results: VolumeGroup[];
  /**
   * Present only when `omitSearchable` was set: one line per distinct
   * `<indexed|full-text> | <recordType> | <dateRange> | <places>` combination
   * drawn from the volumes this page omitted from `results` for being already
   * searchable. Always an array (possibly empty) when the flag was set, so a
   * caller can check both `results` and this for a true nil.
   */
  searchableOmitted?: string[];
  /** Present when the input asked for `summary` and it could be computed. */
  summary?: VolumeRollup;
  /** Why `summary` is missing when it was asked for; the page is still complete. */
  summaryError?: string;
  /**
   * Present only when some: items of this page's films that the page did not
   * return, in film order, up to 10 a page. Some may be on a later page.
   */
  otherItemsOnFilm?: OtherFilmItem[];
  /** Present only when above 0: groups on this page's films past that cap, not read. */
  otherItemsOnFilmLeftOut?: number;
  /** Present only when some: one line per film whose groups could not all be listed or read. */
  otherItemsOnFilmUnchecked?: string[];
}

/** An item of a film on the page that the page did not return. */
export interface OtherFilmItem {
  imageGroupNumber: string;
  coverages: SimplifiedCoverage[];
  /** Present only when `coverages` was cut to the first 3 merged rows: how many there were. */
  coverageCount?: number;
}

/**
 * Volumes in one record-type group. Of those with no name-indexed images,
 * `fulltextOnly` are full-text searchable and `browseOnly` are not; both are null
 * when the full-text check failed.
 */
export interface VolumeRollupBucket {
  group: string;
  volumes: number;
  browseOnly: number | null;
  fulltextOnly: number | null;
}

/**
 * Every matching volume counted by record-type group. A volume counts in every
 * group its coverages reach, ancestors included, so buckets can sum past
 * `totalVolumes`; `untyped` holds the volumes that reach no group. `complete` is
 * false when the volumes exceeded the rollup's page cap.
 */
export interface VolumeRollup {
  totalVolumes: number;
  complete: boolean;
  /** Volumes read whose images this user cannot view online (`childCount` 0). */
  notViewable: number;
  byRecordType: VolumeRollupBucket[];
  untyped: Omit<VolumeRollupBucket, "group">;
}

/** A principal-bound full-text searchability lookup, injected into a writer tool
 *  so that tool never imports auth (#4431). The same shape and the same reason as
 *  `CollectionCatalogLoader` in `types/collection.ts`.
 *
 *  **Declared here, not beside the fetch that implements it.** The old research writer
 *  needs this type and must not reach the FamilySearch token: it takes the loader
 *  as an argument, and `server.ts` is what binds a principal into it. Importing
 *  the type from `utils/fulltext-searchable.ts` would make it LOOK as though it
 *  does — `apps/server`'s reauth-hook guard scans imports textually and does not
 *  distinguish an erased `import type` from a value import, so a type-only import
 *  there put the old research writer and every tool importing it into the set of tools
 *  that reach the token. This module imports nothing, so it cannot. */
export type FulltextSearchableLoader = (ids: string[]) => Promise<Set<string> | null>;
