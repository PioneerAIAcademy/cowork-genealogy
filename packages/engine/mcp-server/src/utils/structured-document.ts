// structured-document — the document the record-structurer agent emits, and its
// adapter onto the code extractor (spec §11.7).
//
// The agent READS an unindexed source (a transcription, a pasted obituary, a
// probate file) and returns this document; everything a document could be
// wrong about in the classification layers is decided by `record-extract.ts`,
// exactly as for a FamilySearch-indexed record. So the document has NO key for
// `record_role`, `record_basis`, `informant_proximity`, `information_quality`,
// `informant`, `source_classification` or `record_persona_id`.
//
// camelCase at the wire, like every tool parameter (CLAUDE.md, "Identifier
// casing"); the GedcomX-subset keys are single words, so none has a casing to get
// wrong.

import { type RecordType } from "./record-extract.js";

/** What kind of name the document says this is. Absent when the text does not
 *  say; never defaulted (issue #4378, Richard 2026-11-12). */
export const DOCUMENT_NAME_TYPES = ["birth", "married", "nickname", "also_known_as"] as const;
export type DocumentNameType = (typeof DOCUMENT_NAME_TYPES)[number];

// ─── adapter onto the extractor ─────────────────────────────────────────────

/** What document mode tells `extractRecord` that a sidecar cannot. */
export interface DocumentMode {
  recordType: RecordType;
  /** `null` when a census's jurisdiction is not in the year table. */
  censusStates?: boolean | null;
  /** Probate: the file holds a will (testator) rather than an intestate petition (decedent). */
  hasWill?: boolean;
  /** Probate: the party carrying the probate, will or death fact. */
  decedentId?: string;
  /** Land: person id -> `grantor_N` / `grantee`, read from `statedRelation`. */
  landRoles?: Map<string, string>;
  informantName?: string;
  /** person id -> the text's own relation word. */
  statedRelations: Map<string, string>;
  /** `${personId}#${factIndex}` -> the fact's marks. */
  factMarks: Map<string, { computed: string[]; note?: string; uncertain?: true }>;
  /** person id -> each name's own note and type, by position in `names`. Set
   *  only for a person with a name carrying either. */
  nameMarks: Map<string, { note?: string; type?: DocumentNameType }[]>;
  /** The year of the event the source is about (the death on an obituary). */
  eventYear?: number;
  /** The principal's event fact type, snake_case (`death`, `marriage`, `birth`…). */
  eventType?: string;
  /** The year a stated age is counted from, for the birth range an age implies.
   *  Its own field: `eventYear` and `eventType` steer classification, and this
   *  must not. Absent when the text gives no event to count from. */
  ageEventYear?: number;
}

