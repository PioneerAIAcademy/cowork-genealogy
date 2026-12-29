// person_read tool I/O types and FS-extended GEDCOMX response types.
// See docs/specs/person-read-tool-spec.md.
//
// The person_read tool returns *simplified* GEDCOMX (per the shared
// docs/specs/simplified-gedcomx-spec.md), but the FamilySearch API
// returns FS-extended GEDCOMX which has a few fields beyond what the
// shared `GedcomX` type models — notably `person.living` and the
// `childAndParentsRelationships[]` array. Those FS-specific shapes
// live here.

import type {
  GedcomXFact,
  GedcomXPerson,
  GedcomXSourceDescription,
  GedcomXSourceReference,
} from "./gedcomx.js";

// ─── Tool I/O ─────────────────────────────────────────────────────────────

export interface PersonReadToolInput {
  personId: string;
  /** Accepted and ignored: relatives are always read. */
  relatives?: boolean;
  /** Accepted and ignored: attached sources (and, for a non-living subject,
   *  memories) are always read. */
  sourceDescriptions?: boolean;
  /** Not on the tool's schema, and the tool ignores it (#4961). `readPerson`
   *  takes its own `projectPath` for project_create's memory scans. */
  projectPath?: string;
}

export interface TreeName {
  id?: string;
  given: string;
  surname: string;
  // Schema-side `preferred` is `const: true`, so the flag is present-or-absent
  // rather than a two-valued boolean.
  preferred?: true;
  type?: string;
  prefix?: string;
  suffix?: string;
}

export interface TreeFact {
  /** Dropped from `person_read`'s answer, as on a name. */
  id?: string;
  type: string;
  primary?: boolean;
  date?: string;
  standard_date?: string;
  /** Dropped from `person_read`'s answer when equal to `standard_place`. */
  place?: string;
  // Reaches callers through `shapePersons`' type predicate, which narrows
  // without stripping properties — so the field shipped undeclared.
  standard_place?: string;
  value?: string;
}

/** A tree source reference: `ref` names an id in the result's `sources[]`. */
export interface TreeSourceRef {
  ref: string;
  page?: string;
  quality?: number;
}

export interface TreePerson {
  id: string;
  /** Absent from `person_read`'s answer (the id carries it). */
  ark?: string;
  gender: string;
  /** Absent from `person_read`'s answer when false. */
  living?: boolean;
  names: TreeName[];
  facts?: TreeFact[];
  /** The sources FamilySearch attached to this person, as refs into the
   *  result's `sources[]`. Only refs that resolve there are kept; absent when
   *  none do. `person_read`'s answer carries them on `persons[0]` only
   *  (`trimPersonReadForModel`); `project_create`'s own read keeps every
   *  person's. */
  sources?: TreeSourceRef[];
}

export interface TreeRelationship {
  type: "ParentChild" | "Couple";
  parent?: string;
  child?: string;
  subtype?: string;
  person1?: string;
  person2?: string;
  facts?: TreeFact[];
  /** The sources FamilySearch attached to this relationship, as refs into the
   *  result's `sources[]`. Only refs that resolve there are kept; absent when
   *  none do. One child-and-parents relationship is two ParentChild edges, and
   *  both carry its refs. */
  sources?: TreeSourceRef[];
}

export interface TreeSource {
  id: string;
  title: string;
  /** In `project_create`'s read only; `person_read`'s answer drops it
   *  (`record_read` returns the citation for a source an agent reads). */
  citation?: string;
  url?: string;
  /**
   * The memory artifact's own URL, when this source is a memory.
   *
   * `url` is the human `/memories/<id>` page; this is the artifact `image_read`
   * reads as `memoryArtifactUrl`. MUST NEVER REACH `tree.gedcomx.json` -- it is absent from
   * `TREE_SOURCE_FIELDS`, which is what strips it on the write.
   */
  artifact_url?: string;
  notes?: string[];
  /**
   * A memory's text: a story's own words, or OCR of a scan the filter kept.
   *
   * Named `text`, not `transcription`, deliberately: the destination field in
   * `research.json` is `transcription`, but a story told by a family member is
   * not a transcription of anything, and the spec row says so.
   *
   * MUST NEVER REACH `tree.gedcomx.json`. `TREE_SOURCE_FIELDS` is
   * `{id, title, citation, author, url}` and `project_create` validates with
   * `validateParsed` WITHOUT sanitizing, so one stray key aborts the whole
   * project write -- the `notes` defect PR #1800 fixed (finding F7, validator
   * V6). `project_create`'s host build drops it (`utils/person-read-tree.ts`
   * keeps only `TREE_SOURCE_FIELDS`).
   */
  text?: string;
  /**
   * Project-relative path of a retained memory scan (images/<key>.jpg), set only
   * when `person_read` was given `projectPath` and the save succeeded. It is
   * what a retained source's `image_filename` wants.
   *
   * MUST NEVER REACH `tree.gedcomx.json`, for the same reason as `text` above:
   * `TREE_SOURCE_FIELDS` is `{id, title, citation, author, url}` and
   * `project_create` validates without sanitizing, so one stray key aborts the
   * whole project write.
   */
  image_ref?: string;
}

export interface PersonReadResult {
  persons: TreePerson[];
  relationships: TreeRelationship[];
  sources: TreeSource[];
  /** Present ONLY when something was silently dropped from this response, or the person
   *  asked for was merged into another (`person_read` names both ids).
   *  Absent on a clean read, so the top-level shape is unchanged for every
   *  caller that never triggers one. @chesworthrm's merge condition on #2593:
   *  endpoint closure turns a loud `project_create` refusal into a quiet
   *  partial loss, and "a quiet partial loss of the subject's own parentage is
   *  worse than the refusal it replaces if nobody can see it happened." */
  notes?: string[];
  /** `person_read` only: full-text searches through the subject's siblings. */
  familySearches?: FamilySearch[];
  /** `person_read` only: records its own sister searches found that name the sister
   *  and another of the family. */
  familyRecords?: FamilyRecord[];
  /** `person_read` only: relatives detached from the subject and sources removed from
   *  them, from the subject's change log. Leads, not facts. Absent when there are none. */
  removedFromTree?: RemovedFromTree[];
}

/** One thing taken off the subject in Family Tree: relatives, or one source. */
export interface RemovedFromTree {
  /** The day of the change, `YYYY-MM-DD`. */
  date?: string;
  /** The change log's own title, e.g. "Biological Parent Removed". */
  change: string;
  /** The reason the person who made the change gave. */
  reason?: string;
  /** People the removed relationship joined to the subject, no longer shown with them. */
  personIds?: string[];
  /** A removed source. */
  source?: { title: string; url?: string };
}

export interface FamilyRecord {
  /** The record's `ark:/61903/3:1:…` id, for `image_read` or `record_read`. */
  id: string;
  title?: string;
  recordDate?: string;
  /** The family's names among the record's names: the sister first. */
  familyNames: string[];
  /** The search that found it, as `fulltext_search` was called. */
  keywords: string;
  place: string;
  yearFrom: number;
  yearTo: number;
}

export interface FamilySearch {
  tool: "fulltext_search";
  keywords: string;
  why: string;
  /** Pass to `fulltext_search` as given: years and count on a parent search and on a
   *  sister search when her death is dated; place on a sister search when that
   *  death's place is standardized. */
  place?: string;
  yearFrom?: number;
  yearTo?: number;
  count?: number;
}

// ─── FS-extended GEDCOMX (raw API response) ───────────────────────────────

export interface FSPerson extends GedcomXPerson {
  living?: boolean;
}

export interface FSFact extends GedcomXFact {
  value?: string;
  /** The fact's reason; a main `Birth`, `Christening`, `Death` or `Burial` keeps its `value` here. */
  attribution?: { changeMessage?: string };
}

export interface FSResourceRef {
  resource?: string;
  resourceId?: string;
}

export interface FSChildAndParentsRelationship {
  id?: string;
  parent1?: FSResourceRef;
  parent2?: FSResourceRef;
  child?: FSResourceRef;
  parent1Facts?: FSFact[];
  parent2Facts?: FSFact[];
  /** Sent only in a read of a person this relationship names (issue #3229). */
  sources?: GedcomXSourceReference[];
}

// FS relationship entries in `relationships[]` (couples, bare
// ParentChild). Unlike standard GEDCOMX — whose person refs expose only
// `resource` — the FS tree API returns `resourceId`-only refs here, so
// `person1`/`person2` must reuse `FSResourceRef`.
export interface FSRelationship {
  id?: string;
  type?: string;
  person1?: FSResourceRef;
  person2?: FSResourceRef;
  facts?: FSFact[];
  /** Sent only in a read of a person this relationship names (issue #3229). */
  sources?: GedcomXSourceReference[];
}

export interface FSSourceDescription extends GedcomXSourceDescription {
  notes?: Array<{ value?: string }>;
  resourceType?: string;
}

export interface FSTreeResponse {
  persons?: FSPerson[];
  relationships?: FSRelationship[];
  childAndParentsRelationships?: FSChildAndParentsRelationship[];
  sourceDescriptions?: FSSourceDescription[];
}
