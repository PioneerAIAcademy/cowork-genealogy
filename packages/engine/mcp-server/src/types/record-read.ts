// record_read tool I/O types and FS recapi response types.
//
// The tool accepts a FamilySearch historical record ID (either a full ARK like
// `ark:/61903/1:1:QVS9-DHDB` or a bare entity ID like `QVS9-DHDB`), fetches
// the record from the recapi endpoint, and returns simplified GEDCOMX.

import type { SimplifiedGedcomX } from "./gedcomx.js";

// ─── Tool I/O ─────────────────────────────────────────────────────────────

export interface RecordReadInput {
  recordId: string;
  // Optional sidecar mode: when set, resolve the record from this staged
  // (`results/.staging/<uuid>.json`) or finalized (`results/<log_id>.json`)
  // search sidecar instead of a live FS fetch. Requires `projectPath`.
  resultsRef?: string;
  projectPath?: string;
}

// The tool returns simplified GEDCOMX directly. A LIVE read given a
// `projectPath` also stages the record (issue #2048 / #2489) and carries the
// staging handle beside the document; a sidecar-mode read carries neither.
export type RecordReadResult = SimplifiedGedcomX & RecordReadAnswerFields;

/** What `record_read` adds beside the document, on the full and the compacted
 *  answer alike. */
export interface RecordReadAnswerFields {
  /** The page-image document-image ARK. The requested persona's own source
   *  refs are tried first, then document order — a record can carry several
   *  page images, and the co-resident on scan 2 is not on scan 1. A source is
   *  skipped only when it names a `resource_type` that is not
   *  `DigitalArtifact*`; a `record_search`-staged source names none at all.
   *  Carries the source url's `i=`/`cc=`/`groupId=` context params when it has
   *  any, since a waypoint ark stripped of them can resolve to a neighbouring
   *  page without erroring. Absent when the record has no page-image source.
   *  Callers pass this to `image_read` / `image_transcribe` rather than
   *  deriving an image ARK from a record ARK. */
  imageArk?: string;
  /** The project source that already cites this record (issue #4815): an
   *  assertion's `record_id` names the requested id or another persona ARK of
   *  the same household (`citingSources`). Read its assertions with
   *  `research_query` (`sourceId`) rather than extracting it again. Absent on a miss or
   *  with no `projectPath`. Added after staging, so never staged. */
  inProject?: string;
  /** FamilySearch viewer URL for the page image, built from `imageArk`.
   *  Present only when `imageArk` is present (issue #2854). */
  viewerUrl?: string;
  /** The film the record's page is on: the text of the raw record's ROOT
   *  `fields[]` value labelled `FS_DIGITAL_FILM_NBR` (e.g. `"005470638"`), an
   *  image group number `image_search` takes. Never the persona's
   *  `FS_FILM_NBR`, the old microfilm number, which `image_search` cannot take.
   *  Live reads only, and only when `imageArk` is absent: with a page image the
   *  page itself is readable, and a film number beside it invites a browse.
   *  Absent on a sidecar read and never staged (issue #4678). */
  imageGroupNumber?: string;
  /** The url of the record's first `DigitalArtifact*` source on an http(s)
   *  host other than familysearch.org: its page image on another site (a
   *  Church History Database page for the Utah pioneer overland records). No
   *  image tool can read it; the researcher opens or saves it. Same rules as
   *  `imageGroupNumber`: live reads only, only without `imageArk`. */
  externalImageUrl?: string;
  /** Persona id → the birth years its stated age implies, as standard range
   *  text ("Bet 1838 and 1839"): the record's event year less the age, less
   *  one, to the event year less the age. Computed by `birthDecision`, the one
   *  function extraction also calls, from the raw index age (`PR_AGE` or
   *  `SP_AGE`). An entry exists where that rule gives a range: the record has
   *  no Birth date, or a bare year (or "abt.") inside the range. A bare year
   *  outside the range, a full or month-and-year date, a principal's own birth
   *  on a birth or christening record, and an approximate or unreadable age
   *  give no entry. Absent when no persona has one. Top level only, never
   *  inside the staged gedcomx. No verdict: it needs no profile date. */
  birthRanges?: Record<string, string>;
  /** Present iff `projectPath` was given on a live read: the record retained
   *  as a one-element `results[]` envelope under results/.staging/, readable
   *  back with `record_read({ recordId, resultsRef })` and finalized by
   *  `research_log_append({ stagedResultsRef })`. `null` when staging failed. */
  staged?: { resultsRef: string; returnedCount: number } | null;
  /** Why `staged` is null — staging is best-effort and never fails the read. */
  stagingError?: string;
}

/** A persona cut to its names by `compactRecordReadAnswer`'s persona cap. */
export interface RecordReadStubPersona {
  id?: string;
  ark?: string;
  gender?: string;
  names?: import("./gedcomx.js").SimplifiedName[];
}

/** What `record_read` returns at the MCP boundary: the handler's
 *  `RecordReadResult` after `compactRecordReadAnswer` (record-read-tool-spec.md,
 *  "The answer"). In-process readers keep the full `RecordReadResult`. */
export type CompactRecordReadAnswer = RecordReadAnswerFields & {
  /** Whole personas, then names-only stubs (record-read-tool-spec.md §6.2). */
  persons?: Array<import("./gedcomx.js").SimplifiedPerson | RecordReadStubPersona>;
  relationships?: import("./gedcomx.js").SimplifiedRelationship[];
  /** The requested persona's citation, else the record's, else the first a
   *  source carries. */
  citation?: string;
  /** The record (1:2:) source's url. */
  recordUrl?: string;
  /** The collection's title, present only when `citation` does not contain it. */
  collectionTitle?: string;
  /** How many personas the persona cap left out of `persons`. */
  personsOmitted?: number;
};

/** One staged `record_read` result element. Declared here rather than inline so
 *  the staging shape the spec pins has a name — `readFromSidecar` reads it back
 *  and `research_log_append` finalizes it.
 *
 *  `indexFields` is the per-persona index data the RAW body carries in
 *  `fields[]` and `toSimplified` drops, plus each persona's census place as
 *  FamilySearch sends it, keyed by `gedcomx.persons[].id`. It is
 *  `record_read`-only: a `record_search` response has `fields[]` for the
 *  searched persona alone, so its staged elements never carry this. */
export interface StagedRecordReadElement {
  recordId: string;
  gedcomx: SimplifiedGedcomX;
  indexFields?: Record<string, import("../utils/record-index-fields.js").PersonaIndexFields>;
}

// ─── FS recapi response (raw API) ─────────────────────────────────────────
//
// The recapi endpoint returns a GedcomX document. We reuse the shared
// `GedcomX` type from `./gedcomx.ts` for the actual parse; this file only
// declares the thin wrapper the endpoint places around it.

export interface FSRecordResponse {
  // The recapi envelope nests the GedcomX payload under a top-level key.
  // We treat the entire response as a GedcomX document since the recapi
  // format is standard GedcomX JSON — persons, relationships, and
  // sourceDescriptions live at the top level.
  persons?: unknown[];
  relationships?: unknown[];
  sourceDescriptions?: unknown[];
  places?: unknown[];
}
