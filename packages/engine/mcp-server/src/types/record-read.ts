// record_read tool I/O types and FS recapi response types.
//
// The tool accepts a FamilySearch historical record ID (either a full ARK like
// `ark:/61903/1:1:QVS9-DHDB` or a bare entity ID like `QVS9-DHDB`), fetches
// the record from the recapi endpoint, and returns simplified GEDCOMX.

import type { SimplifiedGedcomX } from "./gedcomx.js";
import type { SourceLocator } from "../utils/record-index-fields.js";

// ─── Tool I/O ─────────────────────────────────────────────────────────────

export interface RecordReadInput {
  recordId: string;
}

// The tool returns simplified GEDCOMX directly, with the fields below beside it.
export type RecordReadResult = SimplifiedGedcomX & RecordReadAnswerFields;

/** Publication, roll, sheet, volume, page and quarter; see `sourceLocator` below. Defined with its
 *  reader in `utils/record-index-fields.ts`. */
export type { SourceLocator };

/** The film, item and image a record's page is; see `filmCitation` below. */
export interface FilmCitation {
  film: string;
  item?: number;
  image?: number;
}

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
   *  Callers pass this to `image_read` rather than
   *  deriving an image ARK from a record ARK. */
  imageArk?: string;
  /** FamilySearch viewer URL for the page image, built from `imageArk`.
   *  Present only when `imageArk` is present (issue #2854). */
  viewerUrl?: string;
  /** The film the record's page is on: the text of the raw record's ROOT
   *  `fields[]` value labelled `FS_DIGITAL_FILM_NBR` (e.g. `"005470638"`), an
   *  image group number `image_search` takes. Never the persona's
   *  `FS_FILM_NBR`, the old microfilm number, which `image_search` cannot take.
   *  Live reads only, and only when `imageArk` is absent: with a page image the
   *  page itself is readable, and a bare film number beside it invites a
   *  browse; the film goes out only as `filmCitation`, for a citation.
   *  Absent on a sidecar read and never staged (issue #4678). */
  imageGroupNumber?: string;
  /** Where the record's page is on its film, for a citation only: `film`, the
   *  digital film number from the raw record's ROOT `FS_DIGITAL_FILM_NBR` (its
   *  first `_` part when the value is `<film>_<item>_<group>`); `item`, that
   *  value's second part, on a film split into items; `image`, the root
   *  `FS_IMAGE_NBR`, the page's image number within the item (within the film
   *  when it is not split), only when the record has one page image, since the
   *  root number is the record's and `imageArk` may be a co-resident's later
   *  scan. Live reads only, and only WITH `imageArk`: the page is read through
   *  `imageArk`, never by browsing the film. */
  filmCitation?: FilmCitation;
  /** The entry's line (entry) number on its page: the text of the raw record's
   *  ROOT `fields[]` value labelled `SOURCE_LINE_NBR_ORIG` (`"44"` for entry
   *  #44 on a register page). Absent when FamilySearch indexed none. */
  lineNumber?: string;
  /** Where the record sits in its original publication, for a citation only:
   *  `publication` (root `EXT_PUB_NBR_ORIG`, a US census's NARA `T9`), `roll`
   *  (root `EXT_FILM_NBR_ORIG`, leading zeros dropped, only with `publication`),
   *  `sheet` (`SOURCE_SHEET_NBR_ORIG` then `SOURCE_SHEET_LTR_ORIG`: `297C`),
   *  `volume` and `page` (several labels each) and `quarter` (root
   *  `EVENT_REG_QTR`, plain or inside `FS_UNSUPPORTED`). Each only when indexed; absent when none
   *  is. The requested persona's own value first, then the root's, then the
   *  other personas' (`sourceLocatorOf`). Live reads only. */
  sourceLocator?: SourceLocator;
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
  /** Persona id → the birthplaces of its father and mother as indexed
   *  (`PR_FTHR_BIR_PLACE`, `PR_MTHR_BIR_PLACE`): the 1880 US census's
   *  parents'-birthplace columns, for one. A persona has an entry only when one
   *  of the two is indexed. Absent when no persona has one. Top level only. */
  parentBirthplaces?: Record<string, ParentBirthplaces>;
  /** Persona id → the years married, number of children and number of them
   *  living as indexed (`PR_CNT_YEARS_MARRIED`, `PR_CNT_CHILDREN`,
   *  `PR_CNT_LIVING_CHILDREN`, or their `_ORIG` forms). A persona has an entry
   *  only when one of the three is indexed. After the persona cap, only for
   *  personas kept whole, so absent there does not mean the record indexes
   *  none. Top level only. */
  familyCounts?: Record<string, FamilyCounts>;
}

/** One persona's parents' birthplaces as the record indexes them. */
export interface ParentBirthplaces {
  father?: string;
  mother?: string;
}

/** One persona's marriage and child counts as the record indexes them: text as
 *  indexed, `"0"` included. */
export interface FamilyCounts {
  yearsMarried?: string;
  children?: string;
  livingChildren?: string;
}

/** A persona cut to its names by `compactRecordReadAnswer`'s persona cap. */
export interface RecordReadStubPersona {
  id?: string;
  ark?: string;
  gender?: string;
  names?: import("./gedcomx.js").SimplifiedName[];
}

/** The page image's register volume (record-read-tool-spec.md §6.1). */
export interface RecordReadVolume {
  /** The volume's standardized place, e.g. the register's town. */
  place?: string;
  /** The volume's date range as FamilySearch writes it. */
  dateRange?: string;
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
  /** The register volume the page image is in, as FamilySearch catalogs it:
   *  where the register was kept, often a town when the index gives only a
   *  province or county, not where the event happened. From the page image's
   *  source coverage. */
  volume?: RecordReadVolume;
  /** The record's own place, from its Record source's coverage, given only when
   *  it names a place inside one a fact gives, more closely: the cemetery of a
   *  burial whose fact names only the town. */
  recordPlace?: string;
  /** How many personas the persona cap left out of `persons`. */
  personsOmitted?: number;
};

// ─── FS recapi response (raw API) ─────────────────────────────────────────
//
// The recapi endpoint returns a GedcomX document. We reuse the shared
// `GedcomX` type from `./gedcomx.ts` for the actual parse; this file only
// declares the thin wrapper the endpoint places around it.

