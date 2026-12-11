// GedcomX types — the subset of standard GedcomX that FamilySearch returns
// through the `tree`, `cets`, and `record_search` endpoints.
// See `docs/specs/gedcomx-convert-spec.md`.

export interface GedcomX {
  persons?: GedcomXPerson[];
  relationships?: GedcomXRelationship[];
  sourceDescriptions?: GedcomXSourceDescription[];
  places?: GedcomXPlaceDescription[];
}

export interface GedcomXPerson {
  id?: string;
  principal?: boolean;
  gender?: { type: string };
  names?: GedcomXName[];
  facts?: GedcomXFact[];
  sources?: GedcomXSourceReference[];
  identifiers?: Record<string, string[]>;
}

export interface GedcomXName {
  id?: string;
  type?: string;
  preferred?: boolean;
  /** The name's reason; an update that sends none erases it. */
  attribution?: { changeMessage?: string };
  nameForms?: GedcomXNameForm[];
  sources?: GedcomXSourceReference[];
}

export interface GedcomXNameForm {
  lang?: string;
  fullText?: string;
  parts?: GedcomXNamePart[];
}

export interface GedcomXNamePart {
  type?: string;
  value?: string;
}

export interface GedcomXFact {
  id?: string;
  type?: string;
  primary?: boolean;
  date?: { original?: string; formal?: string; fields?: GedcomXField[] };
  place?: {
    original?: string;
    normalized?: { value: string; lang?: string }[];
    description?: string;
    fields?: GedcomXField[];
  };
  value?: string;
  sources?: GedcomXSourceReference[];
}

/** A FamilySearch index field. On a fact's place, the `http://gedcomx.org/Place`
 *  field holds the as-written `Original` value and FamilySearch's `Interpreted`
 *  (standardized) values. */
export interface GedcomXField {
  type?: string;
  values?: GedcomXFieldValue[];
}

export interface GedcomXFieldValue {
  type?: string;
  labelId?: string;
  text?: string;
  resource?: string;
  qualifiers?: GedcomXQualifier[];
}

export interface GedcomXRelationship {
  id?: string;
  type?: string;
  person1?: { resource: string };
  person2?: { resource: string };
  facts?: GedcomXFact[];
  notes?: GedcomXNote[];
  sources?: GedcomXSourceReference[];
}

export interface GedcomXNote {
  subject?: string;
  text?: string;
  lang?: string;
}

export interface GedcomXSourceReference {
  description?: string;
  /**
   * The bare id of the description this ref points at.
   *
   * FamilySearch sends it alongside `description` on person-level refs, and it is
   * what makes a relative's ref usable: `description` there is a full URL to a
   * description the tree-read body does not contain, while this is the id that
   * description carries once fetched. Measured 2026-09-30 on two real subjects —
   * present on 102/102 and 77/77 URL-form refs, and equal to the URL's last
   * segment in every one (`dev/probe-relative-sources.json`).
   */
  descriptionId?: string;
  qualifiers?: GedcomXQualifier[];
}

export interface GedcomXQualifier {
  name: string;
  value?: string;
}

export interface GedcomXSourceDescription {
  id?: string;
  resourceType?: string;
  titles?: { value: string }[];
  citations?: { value: string }[];
  about?: string;
  coverage?: GedcomXCoverage[];
}

export interface GedcomXCoverage {
  spatial?: { description?: string };
  temporal?: { original?: string; formal?: string };
  recordType?: string;
}

export interface GedcomXPlaceDescription {
  id?: string;
  identifiers?: Record<string, string[]>;
  /** Some record reads cite the place here instead, with no `id`:
   *  `{ resource: "…/places/description/7344713", resourceId: "place_7344713" }`. */
  place?: { resource?: string; resourceId?: string };
  names?: { value: string }[];
  latitude?: number;
  longitude?: number;
}

// SimplifiedGedcomX types — token-efficient format for LLM consumption.
// Normatively defined by `docs/specs/simplified-gedcomx-spec.md`.

export interface SimplifiedGedcomX {
  persons?: SimplifiedPerson[];
  relationships?: SimplifiedRelationship[];
  sources?: SimplifiedSourceDescription[];
  places?: SimplifiedPlaceDescription[];
}

export interface SimplifiedPerson {
  id?: string;
  ark?: string;
  principal?: boolean;
  gender?: string;
  names?: SimplifiedName[];
  facts?: SimplifiedFact[];
  sources?: SimplifiedSourceReference[];
}

export interface SimplifiedName {
  id?: string;
  type?: string;
  preferred?: boolean;
  prefix?: string;
  given?: string;
  surname?: string;
  suffix?: string;
  sources?: SimplifiedSourceReference[];
}

export interface SimplifiedFact {
  id?: string;
  type?: string;
  primary?: boolean;
  date?: string;
  standard_date?: string;
  place?: string;
  // Standardized place name (the snake_case data-format spelling of
  // `standardPlace`). Populated by the converter from raw `place.normalized`; on
  // a record read with none, by `record_read` from the place id of the chosen
  // `Interpreted` place value, named in English for the fact's date
  // (`toSimplifiedRecordRead`, then `recordReadDocument`); or by the network
  // standardization pass (`toSimplifiedStandardized`) for free-text places.
  // Dropped on `toGedcomX`, like `standard_date`.
  standard_place?: string;
  value?: string;
  // The `research.json` assertion this fact was minted from — the backlink an
  // assertion correction joins on to find the fact it produced (#2472).
  // Stamped by `materialize_facts` on the MINT branch only; never on
  // corroboration, never inferred, never caller-supplied. Dropped on
  // `toGedcomX`, like `standard_date`.
  assertion_id?: string;
  sources?: SimplifiedSourceReference[];
}

export interface SimplifiedRelationship {
  id?: string;
  type?: string;
  parent?: string;
  child?: string;
  subtype?: string;
  person1?: string;
  person2?: string;
  facts?: SimplifiedFact[];
  notes?: string[];
  sources?: SimplifiedSourceReference[];
}

export interface SimplifiedSourceReference {
  ref?: string;
  page?: string;
  /** GEDCOM QUAY, an integer 0–3 — matching the tree schema, the shared TS
   * types, and the prose spec. Encoded as a string inside the fsmcp:quality
   * qualifier on the raw-GedcomX side (qualifier values are strings). */
  quality?: number;
}

export interface SimplifiedSourceDescription {
  id?: string;
  resource_type?: string;
  title?: string;
  citation?: string;
  author?: string;
  url?: string;
  coverage?: SimplifiedCoverage;
}

export interface SimplifiedCoverage {
  standard_place?: string;
  place_rep_id?: string;
  date_range?: string;
  record_type?: string;
}

export interface SimplifiedPlaceDescription {
  id?: string;
  name?: string;
  latitude?: number;
  longitude?: number;
}
