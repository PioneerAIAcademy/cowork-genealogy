// FamilySearch Search API Response Types
// GET https://www.familysearch.org/service/search/hr/v2/personas

import type { GedcomXField, SimplifiedGedcomX } from "./gedcomx.js";
import type { RankSearchMatchesResult } from "./rank-search-matches.js";
import type { RelativeTerms } from "./relative-terms.js";
import type { JurisdictionCandidate } from "../utils/marriage-jurisdictions.js";
import type { SurnameVariantHints } from "../utils/surname-variant-hints.js";
import type { CensusNote } from "../utils/census-note.js";
import type { ChildrenSearchNote, PatronymicSearchNote } from "../utils/search-advice.js";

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
}

// Tool I/O Types

export type Sex = "Male" | "Female" | "Unknown";

export type MaritalStatus = "Married" | "Single" | "Divorced" | "Widowed";

export type RecordType =
  | "birth"
  | "marriage"
  | "death"
  | "census"
  | "immigration"
  | "military"
  | "probate"
  | "other";

export interface RecordSearchInput {
  // When set, the tool stages its verbatim response to results/.staging/ and
  // returns a `staged` handle (search-result-staging-spec.md). Omitting it
  // stages nothing.
  // When set, results are staged host-side: the staged file (read by
  // rank_search_matches / research_log_append) carries the full gedcomx. The
  // inline per-result `gedcomx` is dropped either way, so a broad search can't
  // overflow the model's context; the inline stubs keep the flat fields. An
  // un-staged (no projectPath) search keeps it nowhere (issue #4386).
  projectPath?: string;
  // A `persons[].id` in the project's tree.gedcomx.json. When supplied together
  // with `projectPath`, the tool ranks the staged candidates against that
  // subject host-side and returns them match-ranked — the work that used to
  // require a separate `rank_search_matches` call the model had to remember.
  //
  // It is a tool contract rather than a documented step because a documented
  // step decays: measured over one real session, "always call
  // rank_search_matches" held at 77% while the skill body was resident and fell
  // to 3% once compaction evicted it, whereas every rule with a structural
  // anchor held at 100% (docs/plan/research-performance-2026-07-27.md §5.3).
  //
  // Ranking is best-effort and never fails the search: on any ranking error the
  // results come back unranked with `rankingError` set.
  subjectId?: string;
  // Written into the nil log entry this tool appends itself when a search finds
  // nothing (issue #4527). Neither is a search filter: both are stripped from
  // the logged query by `stripQueryPlumbing` and from the §8.5 retry suggestion
  // by `RETRY_DROPPED_KEYS`, so a logged query names only filters the search
  // actually sent.
  planItemId?: string | null;
  note?: string;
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

  collectionId?: string;
  imageGroupNumber?: string;
  /** IGI batch number, e.g. `M01048-5`. Sent as `q.batchNumber`. */
  batchNumber?: string;
  recordCountry?: string;
  recordSubdivision?: string;
  recordType?: string;
  maritalStatus?: string;
  isPrincipal?: boolean;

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
  /** The project source that already cites this record (issue #4815), via
   *  `citingSources`: an assertion's `record_id` names this row's
   *  `recordId` or another persona ARK of the same household. Absent on a miss
   *  or with no `projectPath`. Added to copies after staging, so the staged
   *  sidecar never carries it. */
  inProject?: string;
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
  // NOT accepted by record_read, which takes the 1:1: persona ARK in
  // `recordId`. The two id suffixes are unrelated — passing this one used to
  // return a different, unrelated record as a success (#2061) and is now
  // refused at the tool boundary.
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
}

/** The input fields a place expansion searches under other names. */
export type PlaceField = "birthPlace" | "deathPlace" | "marriagePlace" | "residencePlace" | "anyPlace";

/** One search of a place expansion: the place field(s) it used and what it found. */
export interface PlaceExpansionSearch {
  places: Partial<Record<PlaceField, string>>;
  totalMatches: number;
  /** Rows read from this search (offset 0 to `offset + count`). */
  returned: number;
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
  // annotated, not a top-N (#1212). `annotateResultsWithRanking` deletes
  // `matches` off this block once it has moved the scores onto the rows.
  ranked?: RankSearchMatchesResult;
  // Set only when ranking was requested and failed — the search itself
  // succeeded, and `results` is usable unranked. Ranking degrading must never
  // take the search down with it (the reason the two stayed separate tools).
  rankingError?: string;
  // Present only when `projectPath` was supplied and `subjectId` was not — the
  // exact condition under which both host-side features above (ranking, and the
  // marriage `jurisdictionHints` below) silently do nothing. Advisory: it names
  // what was given up and how to get it, and nothing downstream depends on it.
  //
  // Why a per-call field rather than an instruction. `search-records/SKILL.md`
  // already carries four "pass `subjectId`" instructions and the parameter is
  // supplied on 59 of 171 calls across the six committed `jimmie-jewel-neal`
  // runlogs (34.5%), by run: 0%, 0%, 0%, 100%, 55%, 39%. That is the same decay
  // curve that motivated folding ranking into this tool in the first place, so
  // the answer cannot be a fifth instruction. A field re-delivered on every call
  // is immune to the compaction that erodes prose.
  //
  // Serialized BEFORE `results` — see the assembly comment in
  // `tools/record-search.ts` for why that ordering is load-bearing.
  rankingSkipped?: string;
  // Set when this project holds staged search responses with no research.json log
  // entry (issue #2056). Advisory — refuses nothing. Serialized BEFORE `results`,
  // and withheld from the staged payload: it is an instruction to the model, not a
  // record of what the search returned.
  unloggedSearches?: string;
  // Issue #4527: on a `projectPath`-carrying search whose upstream
  // `totalMatches` is 0, record_search writes the research-log entry itself and
  // returns its id. (`fulltext_search` keeps `nilSearchNeedsLog`.) Nil-ness is
  // the upstream total, NOT merely an empty `results`, which is the
  // post-`mapEntry` set and can be emptied by a page that fails mapping while
  // matches exist. All four are serialized BEFORE `results`.
  logId?: string;
  planRationale?: string;
  escalationDue?: string;
  validationWarnings?: string[];
  // Set instead of `logId` when the log tool refused the write — in practice
  // §8.5's pinned-nil rule. The SEARCH still succeeded: log it by hand, batched
  // with the retry the message names.
  nilLogRefused?: string[];
  // Set when `planItemId` arrived with no `projectPath`: nothing was logged, so
  // the plan item reached no entry. The same note `build_external_search_url`
  // gives for the same mistake, from the one constant both tools import.
  // Serialized BEFORE `results` like the rest of the nil-log keys.
  planItemIdIgnored?: string;
  placeExpansion?: PlaceExpansion;
  // Present only when `projectPath` was supplied. The host-staged handle to pass
  // to research_log_append as `stagedResultsRef`; null for a nil search or when
  // staging failed (see `stagingError`).
  staged?: { resultsRef: string; returnedCount: number } | null;
  // Set only when staging was attempted and failed — the search still succeeded.
  stagingError?: string;
  // Present only on a marriage search that did not find the subject — no hits, or
  // ranking reporting `subjectResolvable: false` — made with `projectPath` +
  // `subjectId`, and scoped to something narrower than a country. Carries the
  // other jurisdictions these people are on record as having been, ordered by
  // distance from the search's own marriage date window (NOT earliest-first; that
  // ordering was measured harmful, see the spec). A marriage is filed where the
  // wedding happened, not where the couple later lived, so a miss in one place is
  // a prompt to try the others, not a finding. Advisory only; nothing downstream
  // depends on it.
  jurisdictionHints?: {
    // Required, not optional: `isSubCountryPlace()` gates the hint and returns
    // false for `undefined`, so a hint without a searched place cannot exist.
    searchedPlace: string;
    candidates: JurisdictionCandidate[];
    note: string;
  };
  // Present only on a search that did not find the subject — no hits, or hits
  // ranking judged to hold no match — where a surname field ends in -datter or
  // -dotter. Lists the abbreviated forms the index may hold (Halsteinsdatter →
  // Halsteinsdr), one entry per qualifying field. Advisory only; serialized
  // BEFORE `results` and never staged. See `utils/surname-variant-hints.ts`.
  surnameVariantHints?: SurnameVariantHints;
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
}
