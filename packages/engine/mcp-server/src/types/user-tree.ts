// The researcher's own `AI Research` user tree: the tools' I/O and the
// FamilySearch shapes they read. Spec: docs/specs/user-tree-tools-spec.md.

import type { FSPerson, TreeSource } from "./person-read.js";

// ─── What the model sends and receives ────────────────────────────────────

/** `[{ ref: <source id> }]`: the sources that support a fact or name. */
export interface UserTreeSourceRef {
  ref: string;
}

export interface UserTreeName {
  id?: string;
  given: string;
  surname: string;
  prefix?: string;
  suffix?: string;
  type?: string;
  /** The preferred name, marked only where a person has more than one name. */
  preferred?: boolean;
  sources?: UserTreeSourceRef[];
}

export interface UserTreeFact {
  id?: string;
  type: string;
  date?: string;
  place?: string;
  standard_date?: string;
  standard_place?: string;
  value?: string;
  sources?: UserTreeSourceRef[];
}

/** A research note's fields after its title (spec, "What the tree holds"). */
export interface ResearchNoteFields {
  conclusion?: string;
  conflicts?: string[];
  candidates?: string[];
  ruled_out?: string[];
  searches?: string[];
  next_steps?: string[];
}

/**
 * A note on a person: its fields when its text is in the tools' layout, else its
 * `text` as stored (a note the researcher wrote on the website). A note listed by
 * title carries only `id`, `title` and `characters`, its stored text's length.
 */
export interface UserTreeNote extends ResearchNoteFields {
  id: string;
  title: string;
  text?: string;
  characters?: number;
}

export interface UserTreePerson {
  id: string;
  gender: string;
  living?: boolean;
  names: UserTreeName[];
  facts?: UserTreeFact[];
  /** Sources attached to the person and tied to no one fact or name. */
  sources?: UserTreeSourceRef[];
  family_tree_id?: string;
  notes?: UserTreeNote[];
}

export interface UserTreeRelationship {
  /** A Couple's own id; a ParentChild's is the child-and-parents record's id, a
   *  dot and the parent's person id. */
  id?: string;
  type: "ParentChild" | "Couple";
  parent?: string;
  child?: string;
  subtype?: string;
  person1?: string;
  person2?: string;
  facts?: UserTreeFact[];
  sources?: UserTreeSourceRef[];
}

export interface UserTreeReadInput {
  personIds?: unknown;
  noteIds?: unknown;
  includeCitations?: unknown;
}

export interface UserTreeReadResult {
  persons: UserTreePerson[];
  relationships: UserTreeRelationship[];
  sources: TreeSource[];
  /** What was not read, or was dropped, and why. Absent on a clean read. */
  notes?: string[];
  /** Ids asked for and left out because the answer was full. */
  notRead?: string[];
  /** For a person whose notes are listed by title: what to tell the researcher. */
  warning?: string;
}

export interface UserTreeFindInput {
  name?: unknown;
  familyTreeId?: unknown;
  birthYear?: unknown;
  place?: unknown;
}

export interface UserTreeRelative {
  id: string;
  name?: string;
}

export interface UserTreeFindRow {
  id: string;
  name: string;
  gender: string;
  birth?: string;
  death?: string;
  familyTreeId?: string;
  parents: UserTreeRelative[];
  spouses: UserTreeRelative[];
}

export interface UserTreeFindResult {
  rows: UserTreeFindRow[];
  /** More people matched than were returned, or the call ran out of time. */
  truncated: boolean;
  /** False when the researcher has no `AI Research` tree yet. */
  treeExists: boolean;
}

// ─── user_tree_save ───────────────────────────────────────────────────────
// `family_tree_id` here, and a person's `notes` on what user_tree_read returns
// (written by user_tree_note, not the save), are tool types only: no persisted tree
// holds them (review-ready, 2026-12-08).

export interface UserTreeSaveInput {
  persons?: unknown;
  relationships?: unknown;
  sources?: unknown;
  removePersonIds?: unknown;
  removeRelationshipIds?: unknown;
}

/** A top-level `sources` entry: a source that is not a FamilySearch record. */
export interface UserTreeSaveSource {
  key: string;
  title: string;
  citation?: string;
  url?: string;
}

export interface UserTreeSaveName {
  id?: string;
  given?: string;
  surname?: string;
  prefix?: string;
  suffix?: string;
  type?: string;
  preferred?: boolean;
  sources?: UserTreeSourceRef[];
  /** Source ids to untie from this name. */
  removeSources?: string[];
}

export interface UserTreeSaveFact {
  id?: string;
  type?: string;
  date?: string;
  place?: string;
  standard_place?: string;
  value?: string;
  sources?: UserTreeSourceRef[];
  /** Source ids to untie from this fact. */
  removeSources?: string[];
}

export interface UserTreeSavePerson {
  id?: string;
  key?: string;
  gender?: "Male" | "Female" | "Unknown";
  names?: UserTreeSaveName[];
  facts?: UserTreeSaveFact[];
  family_tree_id?: string;
  /** Sources to attach to the person, tied to no one fact or name. */
  sources?: UserTreeSourceRef[];
  remove?: string[];
}

/** A couple's fact: a person's fact's fields, each type FamilySearch stores on a couple or not. */
export type UserTreeSaveCoupleFact = UserTreeSaveFact;

/**
 * A relationship entry. New: `{type: "Couple", person1, person2, facts?, sources?}`
 * or `{type: "ParentChild", parent, child, subtype?, sources?}`. A change: `{id, ...,
 * removeSources?, remove?}`. An end is a person id or a `key` from this call.
 */
export interface UserTreeSaveRelationship {
  id?: string;
  type?: "Couple" | "ParentChild";
  person1?: string;
  person2?: string;
  parent?: string;
  child?: string;
  subtype?: string;
  facts?: UserTreeSaveCoupleFact[];
  sources?: UserTreeSourceRef[];
  removeSources?: string[];
  remove?: string[];
}

/**
 * A person as this call left them: the entries it wrote, each with its id and as
 * stored. A new person is given whole, from the read after their create.
 */
export interface UserTreeSavedPerson {
  id: string;
  key?: string;
  created: boolean;
  /** Present when this call changed it, and for a new person. */
  living?: boolean;
  gender?: string;
  names?: UserTreeName[];
  facts?: UserTreeFact[];
  family_tree_id?: string;
  /** The sources this call attached to the person tied to no one fact or name. */
  sources?: UserTreeSourceRef[];
}

/** Something FamilySearch refused, or that was not sent. */
export interface UserTreeSaveProblem {
  /** The person's id, or the `key` of a person that was not created; absent for a
   *  relationship, which `what` names by id, or by its ends if it was never created. */
  person?: string;
  what: string;
  reason: string;
}

export interface UserTreeSaveResult {
  persons: UserTreeSavedPerson[];
  /** Each relationship this call wrote: its id, type and ends, and only the facts,
   *  `subtype` and sources this call wrote, shaped as user_tree_read gives them. */
  relationships?: UserTreeRelationship[];
  /** Each top-level `sources` entry this call made, by its `key` and the id it was saved under. */
  sources?: Array<{ key: string; id: string }>;
  removedPersonIds?: string[];
  removedRelationshipIds?: string[];
  refused?: UserTreeSaveProblem[];
  /** Sent, with no answer to say whether it landed, and not sent again. */
  unconfirmed?: UserTreeSaveProblem[];
  notSent?: UserTreeSaveProblem[];
  /** Present when this call made the tree: what to tell the researcher. */
  treeCreated?: string;
  /** Anything else to pass on, a saved write's `Warning` among them. */
  warnings?: string[];
}

// ─── user_tree_note ───────────────────────────────────────────────────────

export interface UserTreeNoteInput {
  personId?: unknown;
  id?: unknown;
  title?: unknown;
  conclusion?: unknown;
  add?: unknown;
  remove?: unknown;
  delete?: unknown;
}

/**
 * What became of the note: saved (`characters`) or deleted, or, once something
 * was sent, refused, unconfirmed or not sent, with the reason.
 */
export interface UserTreeNoteResult {
  /** Absent only for a new note that was not confirmed made. */
  id?: string;
  title: string;
  /** The length of the stored text. */
  characters?: number;
  deleted?: true;
  refused?: string;
  unconfirmed?: string;
  notSent?: string;
  /** The `Warning` a saved write came back with; and, when a call with no `id` replaced a different conclusion, that conclusion (on a saved or an unconfirmed answer). */
  warnings?: string[];
}

// ─── user_tree_copy ───────────────────────────────────────────────────────

export interface UserTreeCopyInput {
  familyTreeIds?: unknown;
}

/**
 * One Family Tree id asked for: the saved person it is now, whether this call made
 * them, and, when it did not or something about them was not saved, why.
 */
export interface UserTreeCopyRow {
  familyTreeId: string;
  /** The saved person: made by this call, or already linked to the Family Tree person. */
  id?: string;
  created: boolean;
  refused?: string;
  unconfirmed?: string;
  notSent?: string;
}

export interface UserTreeCopyResult {
  /** One row per id asked for, in the order asked. */
  persons: UserTreeCopyRow[];
  /** What was refused, unconfirmed or not sent that is not one person: a relationship, the tree. */
  refused?: UserTreeSaveProblem[];
  unconfirmed?: UserTreeSaveProblem[];
  notSent?: UserTreeSaveProblem[];
  /** Present when this call made the tree: what to tell the researcher. */
  treeCreated?: string;
  warnings?: string[];
}

// ─── user_tree_merge ──────────────────────────────────────────────────────

export interface UserTreeMergeInput {
  keep?: unknown;
  duplicate?: unknown;
}

/** What became of the merge: sent once, and saved (`merged`), or refused, unconfirmed or not sent. */
export interface UserTreeMergeResult {
  /** The person that survives. */
  id: string;
  duplicate: string;
  merged?: true;
  /** The duplicate's facts the merge did not carry to `id`: `id` held its own of that kind. */
  notCarried?: UserTreeFact[];
  refused?: string;
  unconfirmed?: string;
  notSent?: string;
  warnings?: string[];
}

// ─── FamilySearch shapes (measured: dev/probe-user-tree.ts) ───────────────

/** One entry of `GET /platform/groups`: `{description, id, name, treeIds}`. */
export interface FSGroup {
  id?: string;
  name?: string;
  description?: string;
  treeIds?: string[];
}

export interface FSSourceTag {
  /** `http://gedcomx.org/<Name|Gender|Birth|Christening|Death|Burial>`. */
  resource?: string;
  /** A fact's or alternate name's id. */
  conclusionId?: string;
}

export interface FSTaggedSourceReference {
  id?: string;
  description?: string;
  descriptionId?: string;
  tags?: FSSourceTag[];
}

export interface FSTreePersonReference {
  id?: string;
  treePerson?: { resourceId?: string };
}

/** A user-tree person as FamilySearch returns it, with what `FSPerson` leaves out. */
export interface FSUserTreePerson extends Omit<FSPerson, "sources"> {
  sources?: FSTaggedSourceReference[];
  "tree-person-references"?: FSTreePersonReference[];
  display?: {
    name?: string;
    gender?: string;
    birthDate?: string;
    birthPlace?: string;
    deathDate?: string;
    deathPlace?: string;
  };
  personInfo?: Array<{ treeId?: string }>;
}

/** `GET /platform/trees/{id}`: a `POST` of it replaces the tree whole. */
export interface FSTree {
  id?: string;
  name?: string;
  description?: string;
  hidden?: boolean;
  private?: boolean;
  startingPersonId?: string;
  [field: string]: unknown;
}

/** One entry of `GET /platform/trees/{id}/changes`. */
type FSChangeRef = { resourceId?: string; resource?: string };

export interface FSTreeChange {
  updated?: number;
  title?: string;
  content?: {
    gedcomx?: {
      persons?: Array<{ id?: string }>;
      relationships?: Array<{ person1?: FSChangeRef; person2?: FSChangeRef }>;
      "child-and-parents-relationships"?: Array<{ child?: FSChangeRef; parent1?: FSChangeRef; parent2?: FSChangeRef }>;
    };
  };
}
