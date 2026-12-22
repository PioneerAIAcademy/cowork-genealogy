// FamilySearch Search API Response Types
// GET https://www.familysearch.org/service/search/hr/v2/personas

import type { GedcomXField, SimplifiedGedcomX } from "./gedcomx.js";
import type { RankSearchMatchesResult } from "./rank-search-matches.js";
import type { RelativeTerms } from "./relative-terms.js";
import type { SurnameVariantHints } from "../utils/surname-variant-hints.js";
import type { TreePersons } from "../utils/tree-persons.js";
import type { CensusNote } from "../utils/census-note.js";
import type { ChildSurnameNote, ChildrenSearchNote, ExactRelativeNameNote, PatronymicSearchNote } from "../utils/search-advice.js";

export interface FSDisplay {
  name?: string;
  gender?: string;
  birthDate?: string;
  birthPlace?: string;
  deathDate?: string;
  deathPlace?: string;
  role?: string;
}

export interface FSFact {
  type: string;
  date?: { original?: string };
  place?: { original?: string };
  value?: string;
  // The record's main event (the birth on a birth entry).
  primary?: boolean;
}

export interface FSNameForm {
  fullText?: string;
}

export interface FSName {
  nameForms?: FSNameForm[];
}

export interface FSPerson {
  principal?: boolean;
  id?: string;
  display?: FSDisplay;
  names?: FSName[];
  gender?: { type?: string };
  facts?: FSFact[];
  identifiers?: Record<string, string[]>;
  // Person-level indexing fields — `PR_AGE`, `Role`. Declared so the shape is
  // honest, and deliberately NOT read: the batch number lives on the gedcomx
  // root's `fields[]`, never here (#1592).
  fields?: GedcomXField[];
}

export interface FSSourceTitle {
  value?: string;
}

export interface FSSourceDescription {
  resourceType?: string;
  about?: string;
  titles?: FSSourceTitle[];
  identifiers?: Record<string, string[]>;
}

/**
 * A record relationship. Only Couple rows' `facts` are read, and endpoints are
 * matched on `resource: "#<persona id>"` (#3695). Search payloads also carry
 * `resourceId`, which nothing here reads, so it is not declared.
 */
export interface FSRecordRelationship {
  type?: string;
  person1?: { resource?: string };
  person2?: { resource?: string };
  facts?: FSFact[];
}

export interface FSGedcomx {
  persons?: FSPerson[];
  relationships?: FSRecordRelationship[];
  sourceDescriptions?: FSSourceDescription[];
  // Entry-level indexing fields. FamilySearch hangs several of these off the
  // gedcomx root (batch number, film number, record group, unique id); the same
  // `fields` key also appears on persons, names, facts and places, carrying
  // entirely different content (`PR_AGE`, `Role`) — so only the ROOT array is
  // the batch's home.
  fields?: GedcomXField[];
}

export interface FSEntryContent {
  gedcomx?: FSGedcomx;
}

export interface FSHint {
  id?: string;
  stars?: number;
}

export interface FSSearchEntry {
  id?: string;
  score?: number;
  confidence?: number;
  hints?: FSHint[];
  content?: FSEntryContent;
}

export interface FSLink {
  href?: string;
}

export interface FSSearchResponse {
  results?: number;
  index?: number;
  links?: { next?: FSLink };
  entries?: FSSearchEntry[];
  /** Present when the request asked for a facet (`c.collectionId=on`,
   *  `c.recordType=on`): one group per facet, each holding its buckets. */
  facets?: FSSearchFacet[];
}

/** A facet group or one of its buckets. A group's `params` names the facet
 *  (`c.collectionId=on`); a bucket's adds its filter (`f.collectionId=2026973`),
 *  and its `displayName` is the collection's title or the record type's number.
 *  Measured by dev/probe-record-search-survey.ts. */
export interface FSSearchFacet {
  count?: number;
  displayName?: string;
  params?: string;
  facets?: FSSearchFacet[];
}

// Tool I/O Types

export interface RecordParent {
  name?: string;
  sex?: string;
}

export interface RecordSearchInput {
  /** Answer the total and the counts per collection and record type, with no
   *  rows: a count-only search, outside FamilySearch's per-user limit. */
  summary?: boolean;
  surname?: string;
  givenName?: string;
  surnameAlt?: string;
  givenNameAlt?: string;
  sex?: string;
  surnameExact?: boolean;
  givenNameExact?: boolean;

  birthYearFrom?: number;
  birthYearTo?: number;
  birthYearExact?: boolean;
  birthPlace?: string;
  birthPlaceExact?: boolean;

  deathYearFrom?: number;
  deathYearTo?: number;
  deathYearExact?: boolean;
  deathPlace?: string;
  deathPlaceExact?: boolean;

  marriageYearFrom?: number;
  marriageYearTo?: number;
  marriageYearExact?: boolean;
  marriagePlace?: string;
  marriagePlaceExact?: boolean;

  residenceYearFrom?: number;
  residenceYearTo?: number;
  residenceYearExact?: boolean;
  residencePlace?: string;
  residencePlaceExact?: boolean;

  anyYearFrom?: number;
  anyYearTo?: number;
  anyYearExact?: boolean;
  anyPlace?: string;
  anyPlaceExact?: boolean;

  spouseGivenName?: string;
  spouseSurname?: string;
  spouseGivenNameExact?: boolean;
  spouseSurnameExact?: boolean;
  fatherGivenName?: string;
  fatherSurname?: string;
  fatherGivenNameExact?: boolean;
  fatherSurnameExact?: boolean;
  motherGivenName?: string;
  motherSurname?: string;
  motherGivenNameExact?: boolean;
  motherSurnameExact?: boolean;
  parentGivenName?: string;
  parentSurname?: string;
  parentGivenNameExact?: boolean;
  parentSurnameExact?: boolean;
  otherGivenName?: string;
  otherSurname?: string;
  otherGivenNameExact?: boolean;
  otherSurnameExact?: boolean;
  /** Keep only rows whose every searched relative is `present` in
   *  `relativeTerms`, paging internally to fill `count` (issue #5160). */
  relativeNamed?: boolean;

  collectionId?: string;
  imageGroupNumber?: string;
  /** IGI batch number, e.g. `M01048-5`. Sent as `q.batchNumber`. */
  batchNumber?: string;
  recordCountry?: string;
  recordSubdivision?: string;
  recordType?: string;
  maritalStatus?: string;
  isPrincipal?: boolean;
  /** Sends `m.queryRequireDefaultExceptDate=on` in place of `m.queryRequireDefault=on`. */
  softDates?: boolean;

  // Results per page. Default 50 when `subjectId` is supplied (ranking is
  // active, so a deep pool is worth fetching — every row comes back scored and
  // ordered); otherwise 20. The two are deliberately coupled: a deep pool
  // without ranking is 50 raw stubs for the model to triage by hand, which is
  // the waste this default exists to avoid, not create. Ranking no longer
  // truncates the pool host-side (#1212) — it orders it and says how good each
  // row is, so `count` is the only thing that bounds how much comes back.
  count?: number;
  offset?: number;
}

export interface RecordSearchEvent {
  type: string;
  date?: string;
  place?: string;
  value?: string;
}

export interface TreeMatch {
  treePersonId: string;
  stars: number;
}

export interface RecordSearchResult {
  // The record-persona ARK in canonical form, e.g.
  // "ark:/61903/1:1:QPRC-WPBZ". Feed directly to record_read's `recordId`,
  // the record-match tools' `id`, or source_attachments' `uris`.
  recordId: string;
  personName?: string;
  // FamilySearch's search relevance. In the staged file only: the answer's
  // compactor drops both (staged-compaction.ts).
  score?: number;
  confidence?: number;
  sex?: string;
  birthDate?: string;
  birthPlace?: string;
  deathDate?: string;
  deathPlace?: string;
  events: RecordSearchEvent[];
  // ── Ranking annotations ─────────────────────────────────────────────────
  // Present only when the search ranked (subjectId + projectPath + staged).
  // They live on the row rather than on a parallel list because two lists of
  // the same records, in two shapes, is what the #1212 ruling removed.
  //
  // `score`/`confidence` above are FAMILYSEARCH's own search score. These are
  // the MATCHER's, computed against the subject — different numbers from a
  // different system, which is why they do not share a name.
  /** 1-based rank by match score; the order `results` is returned in. */
  matchRank?: number;
  /**
   * The row's original 1-based position in FamilySearch's search order.
   *
   * This is what makes the re-ordering AUDITABLE rather than lossy: the
   * response is sorted by match score, so without this the order the
   * repository actually returned would be unrecoverable from the response.
   * The staged sidecar preserves it too, by keeping search order.
   */
  searchRank?: number;
  /** 0-1 match score; null when scoring failed (the row is kept). */
  matchScore?: number | null;
  /** How many facts this candidate carries that discriminate one human from
   *  another. A low count means the score is unstable in either direction —
   *  reported, never thresholded. */
  candidateFactCount?: number;
  /** True when the candidate's birth year differs from the subject's by more
   *  than 2 years; see `RankedMatch.birthYearConflict`. */
  birthYearConflict?: true;
  /** Candidate birth year minus subject birth year; present with the flag. */
  birthYearGap?: number;
  /** True when the candidate's surname is not one the project gives the
   *  subject; see `RankedMatch.surnameNotOnSubject`. */
  surnameNotOnSubject?: true;
  /** The candidate's surname; present with `surnameNotOnSubject`. */
  candidateSurname?: string;
  /** Emitted only when true. Absent means not attached, unless
   *  `ranked.attachmentsChecked` is false (status unknown). */
  attachedToSubject?: boolean;
  attachedToOther?: boolean;
  // ────────────────────────────────────────────────────────────────────────
  collectionId?: string;
  collectionTitle?: string;
  collectionUrl?: string;
  // In the staged file in full. The answer drops it when it is exactly
  // `Entry for <personName>, "<collection title>"`, else keeps it without the
  // trailing `, "<collection title>"`.
  recordTitle?: string;
  // The source record/image ARK (the 1:2: entry), e.g.
  // "ark:/61903/1:2:HSJG-CLNF". Canonical ARK form.
  //
  // record_read reads it as the whole record. Its suffix is NOT a persona's:
  // the two id spaces are unrelated, and looking it up as a persona once
  // returned a different, unrelated record as a success (#2061).
  recordArk?: string;
  treeMatches: TreeMatch[];
  // Simplified-GedcomX document for this entry, derived from the raw
  // GedcomX FamilySearch returned. Only in the staged file: the answer drops
  // it, staged or not (compactStagedRecordSearch). `record_read` on `recordId`
  // returns the record's document.
  gedcomx?: SimplifiedGedcomX;
  // The `id` of the focus person inside `gedcomx.persons[]`. In the staged
  // file only, beside `gedcomx`: rank_search_matches reads it there.
  primaryId?: string;
  // Whether the relative(s) the caller anchored the search on are actually
  // named on this record. Present only when a relative NAME was supplied.
  // Survives the slim block that strips `gedcomx`, which is the point:
  // without it a father-anchored hit that names no father is indistinguishable
  // from one that confirms him (#1324).
  relativeTerms?: RelativeTerms;
  // Every parent the record names for this persona, on a search that named a
  // `father*`, `mother*` or `parent*` (#4922). Omitted when the persona or its
  // relationships cannot be read.
  parents?: RecordParent[];
  // The IGI/extraction batch this record came out of, e.g. "M01048-5". Feed it
  // straight back as `record_search`'s `batchNumber` input to enumerate the rest
  // of the batch — the loop that was prescribed on five prose surfaces and
  // executable on none until this field existed (#1592).
  //
  // Flat and top-level rather than left inside `gedcomx`, for the same reason as
  // `relativeTerms` above: the slim block strips `gedcomx`, and a batch
  // number the model cannot see in the staged (i.e. normal) case is the one case
  // that matters.
  //
  // Absent on most records — see the extraction note in tools/record-search.ts.
  // Absence means "this record does not trace to a batch", NEVER "this
  // collection has none".
  batchNumber?: string;
  // FamilySearch's own label for the represented persona's role on this record
  // ("Principal", "Father", "Mother", "Spouse", "Other"). Flat and top-level
  // for the same reason as relativeTerms and batchNumber: the slim block
  // strips gedcomx, and a role the model cannot see in the staged case is the
  // one case that matters. This is FamilySearch's vocabulary, not a
  // research.json record_role value — an absent role means unknown, never
  // "principal". Present on 100% of search personas (measured 2026-09-14,
  // dev/probe-persona-role-coverage.ts).
  role?: string;
  // On a persona that is a relative, not the principal: who the record is
  // about, and the persona's spouse, as the record names them, so a hit can be
  // screened without opening it. Flat for the same reason as `role`. Each is
  // omitted when the record does not give it (resolveRelativePersonaContext).
  // The three principal fields are also given on a persona flagged principal
  // that holds none of the record's main event when exactly one other persona
  // does and is its child on the record (a parent on an entry that flags the
  // child and both parents).
  principalName?: string;
  principalBirthDate?: string;
  principalBirthPlace?: string;
  spouseName?: string;
}

/** The input fields a place expansion searches under other names. */
export type PlaceField = "birthPlace" | "deathPlace" | "marriagePlace" | "residencePlace" | "anyPlace";

/** One search of a place expansion: the place field(s) it used and what it found. */
export interface PlaceExpansionSearch {
  places: Partial<Record<PlaceField, string>>;
  totalMatches: number;
  /** Rows read from this search (offset 0 to `offset + count`). */
  returned: number;
  /** This search ran a place field under its parent jurisdiction (an exact
   *  place's extra search), so its rows are not all from the typed place. */
  parentJurisdiction?: true;
  /** Set when this further name was not searched or its search failed; the
   *  merge went on without it. */
  error?: string;
}

/**
 * Present when a place field expanded to more than one name (issue #4067):
 * every name the typed place has had was searched and the records merged.
 * Serialized before `results` (spec § Key order).
 */
export interface PlaceExpansion {
  searches: PlaceExpansionSearch[];
  /** Unique records in the merged list read for this page. */
  mergedCount: number;
  /** Some names were left out to stay within the search cap. */
  truncated?: true;
  /** The merged list was longer than the ranked pool, so only its first rows
   *  (every name's best, in interleave order) were staged and ranked. */
  rankedPoolCapped?: true;
  note: string;
}

export interface RecordSearchToolResponse {
  // The answer drops it when it staged; the staged file keeps it, and
  // research_log_append reads it from there.
  query?: Partial<RecordSearchInput>;
  totalMatches: number;
  // Always 4999. In the staged file only; the answer drops it.
  paginationCappedAt?: number;
  returned: number;
  offset: number;
  hasMore: boolean;
  // ALWAYS present. There is one row list, never two: when ranking runs the
  // rows are ANNOTATED IN PLACE with the score fields and re-ordered best
  // first, and `ranked` carries metadata only (#1212 ruling, 2026-09-15).
  // An earlier shape dropped this block whenever `ranked` was usable; that
  // needed a four-branch conditional and a parity guard to hold two row
  // shapes in step, and both are gone with it.
  results: RecordSearchResult[];
  // collectionId → collectionTitle for every collection in `results`, present
  // whenever a row carries a title. The per-result `collectionTitle` repeats one
  // of a handful of strings on every row (9.4% of inline row bytes, measured);
  // hoisting it here says the same thing once. The staged sidecar keeps the
  // per-row copy.
  collections?: Record<string, string>;
  // Present only when `subjectId` was supplied and ranking succeeded. Carries
  // METADATA ONLY — `scoredCount`, `returnedCount`, the subject and the
  // diagnostics — because the rows themselves are annotated in `results` above
  // and ordered best first, not duplicated here. Every scored candidate is
  // annotated, not a top-N (#1212).
  ranked?: RankSearchMatchesResult;
  placeExpansion?: PlaceExpansion;
  // Present only when `projectPath` was supplied. The host-staged handle to pass
  // to research_log_append as `stagedResultsRef`; null for a nil search or when
  // staging failed (see `stagingError`).
  staged?: { resultsRef: string; returnedCount: number } | null;
  // Set only when staging was attempted and failed — the search still succeeded.
  stagingError?: string;
  // Present only on a search that did not find the subject — no hits, or hits
  // ranking judged to hold no match — where a surname field ends in -datter or
  // -dotter. Lists the abbreviated forms the index may hold (Halsteinsdatter →
  // Halsteinsdr), one entry per qualifying field. Advisory only; serialized
  // BEFORE `results` and never staged. See `utils/surname-variant-hints.ts`.
  surnameVariantHints?: SurnameVariantHints;
  // On a search for a named person's death or burial: the Family Tree people
  // with the same name, birth and death, from one `person_search` call. BEFORE
  // `results`. See `utils/tree-persons.ts`.
  treePersons?: TreePersons;
  // What the census table in code holds for the year and place a census search
  // names. Advisory only; serialized BEFORE `results` and never staged. See
  // `utils/census-note.ts`.
  census?: CensusNote;
  // On a search that names a parent and no child and is held to one collection,
  // batch or place: the note to repeat it unheld. Advisory; before `results`,
  // never staged. See `utils/search-advice.ts`.
  childrenSearch?: ChildrenSearchNote;
  // On a surname search that found nobody in a country whose records index
  // people under patronymics: the search to send next. Same placement.
  patronymicSearch?: PatronymicSearchNote;
  // On a search that carries `surname` and names a parent: that `surname`
  // drops a child indexed by given name only. Same placement.
  childSurname?: ChildSurnameNote;
  // On a search that holds a father's, mother's, parent's or spouse's given
  // name to its exact form: which flags the tool left off (a parent's, when the
  // search names no child) and what any it sent drops. Same placement.
  exactRelativeName?: ExactRelativeNameNote;
  // On a search that found nothing under a `recordCountry` FamilySearch's
  // index does not use: the name it was searched under instead, or that no
  // country goes by it. Same placement. See `recordSearchTool`.
  countryName?: CountryNameNote;
  // On a search sent with `relativeNamed`: how many rows were read to fill the
  // page, how many were dropped and why, and where to resume. Same placement.
  relativeNamed?: RelativeNamedScan;
  // On a search that found nothing under a `recordSubdivision` the index has no
  // records at all under: the name it was searched under instead, or that the 0
  // says nothing. Same placement. See `recordSearchTool`.
  subdivisionName?: SubdivisionNameNote;
  // On a page whose rows would carry the answer past TOOL_RESULT_CHAR_BUDGET:
  // how many rows were kept and the offset for the rest. Same placement.
  resultsCut?: ResultsCutNote;
}

export interface ResultsCutNote {
  /** Rows the answer keeps, the first ones of the page. */
  shown: number;
  /** Rows the page had before the cut. */
  of: number;
  /** The `offset` that asks for the first row left out. */
  nextOffset: number;
  note: string;
}

/** Why a `relativeNamed` scan stopped reading. */
export type RelativeNamedStop =
  | "count"
  | "end"
  | "pageLimit"
  | "depthLimit"
  | "throttled"
  | "budget"
  | "placeExpansion";

export interface RelativeNamedScan {
  /** Rows of FamilySearch's pool read to fill this page. */
  scanned: number;
  /** Rows kept: every searched relative is named on the record. */
  kept: number;
  /** Rows dropped because a searched relative is provably not on the record. */
  droppedAbsent: number;
  /** Rows dropped because the record could not show whether the relative is on it. */
  droppedUnknown: number;
  /** The `offset` to send next, with `relativeNamed`, to read on without skipping a row. */
  nextOffset: number;
  /** No row of the pool is left unread past `nextOffset`. */
  poolExhausted: boolean;
  stoppedBy: RelativeNamedStop;
  /** On a search naming one parent (father, mother or parent): the other
   *  parent named on the rows shown, one line per name, largest count first. */
  otherParents?: OtherParentLine[];
  note: string;
}

export interface OtherParentLine {
  /** The other parent's name as indexed; `null` when the record names none. */
  name: string | null;
  /** Rows shown that name it. */
  count: number;
  /** The `recordId` of the first of them, at most OTHER_PARENT_RECORDS. */
  records: string[];
}

export interface SubdivisionNameNote {
  /** The `recordSubdivision` sent. */
  asked: string;
  /** The first-level place name the answer was searched under instead. */
  searchedAs?: string;
  note: string;
}

/** One collection of a survey: its id, its title and the records it holds. */
export interface SurveyCollection {
  collectionId: string;
  title: string;
  count: number;
}

/** One record type of a survey, by the name `recordType` takes. */
export interface SurveyRecordType {
  recordType: string;
  count: number;
}

/** The smallest collections a survey leaves out to fit one answer. */
export interface SurveyCollectionsOmitted {
  collections: number;
  records: number;
}

/** One name's survey under a place expansion. */
export interface SurveyExpansionSearch {
  places: Partial<Record<PlaceField, string>>;
  totalMatches: number;
  collections: SurveyCollection[];
  collectionsOmitted?: SurveyCollectionsOmitted;
  recordTypes: SurveyRecordType[];
  parentJurisdiction?: true;
  error?: string;
}

/** `record_search` with `summary: true`. Under a place expansion each name's
 *  counts are in `placeExpansion.searches`, never summed, and the top-level
 *  `collections` and `recordTypes` are absent. */
export interface RecordSearchSummaryResponse {
  query: Partial<RecordSearchInput>;
  totalMatches: number;
  /** Set when a `collectionsOmitted` is: what was left out and how to list it. */
  note?: string;
  countryName?: CountryNameNote;
  subdivisionName?: SubdivisionNameNote;
  placeExpansion?: {
    searches: SurveyExpansionSearch[];
    truncated?: true;
    note: string;
  };
  collections?: SurveyCollection[];
  collectionsOmitted?: SurveyCollectionsOmitted;
  recordTypes?: SurveyRecordType[];
}

export interface CountryNameNote {
  /** The `recordCountry` sent. */
  asked: string;
  /** FamilySearch's own name for that country, which the answer was searched under. */
  searchedAs?: string;
  note: string;
}
