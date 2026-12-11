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
  /** The main `Birth`, `Christening`, `Death` or `Burial`, marked only where a person has more than one of that kind. */
  preferred?: boolean;
  sources?: UserTreeSourceRef[];
}

export interface UserTreeNote {
  id: string;
  title: string;
  text: string;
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
  /** A Couple's own id; a ParentChild's is the child-and-parents record's id
   *  with `.1` or `.2` for the parent's slot. */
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
  includeCitations?: unknown;
}

export interface UserTreeReadResult {
  persons: UserTreePerson[];
  relationships: UserTreeRelationship[];
  sources: TreeSource[];
  /** What was not read, or was dropped, and why. Absent on a clean read. */
  notes?: string[];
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
// `family_tree_id` and a person's `notes` are tool types only: no persisted tree
// holds them (review-ready, 2026-12-08).

export interface UserTreeSaveInput {
  persons?: unknown;
  removePersonIds?: unknown;
}

export interface UserTreeSaveName {
  id?: string;
  given?: string;
  surname?: string;
  prefix?: string;
  suffix?: string;
  type?: string;
  preferred?: boolean;
}

export interface UserTreeSaveFact {
  id?: string;
  type?: string;
  date?: string;
  place?: string;
  value?: string;
  preferred?: boolean;
}

export interface UserTreeSaveNote {
  id?: string;
  title?: string;
  text?: string;
}

export interface UserTreeSavePerson {
  id?: string;
  key?: string;
  gender?: "Male" | "Female" | "Unknown";
  names?: UserTreeSaveName[];
  facts?: UserTreeSaveFact[];
  notes?: UserTreeSaveNote[];
  family_tree_id?: string;
  remove?: string[];
}

/** An id this save gave to a name, fact or note it sent with none. */
export interface UserTreeAssignedId {
  kind: "name" | "fact" | "note";
  id: string;
  /** The fact's type, the note's title, or the name as given and surname. */
  what: string;
}

/** A person as the save left them, read back after its last write. */
export interface UserTreeSavedPerson {
  id: string;
  key?: string;
  created: boolean;
  living: boolean;
  gender: string;
  names: UserTreeName[];
  facts?: UserTreeFact[];
  /** The notes this save wrote, by id and title. */
  notes?: Array<{ id: string; title: string }>;
  family_tree_id?: string;
  /** Ids given to what was sent with none, and ids that now name another fact. */
  ids?: UserTreeAssignedId[];
}

/** Something FamilySearch refused, or that was not sent. */
export interface UserTreeSaveProblem {
  /** The person's id, or the `key` of a person that was not created. */
  person?: string;
  what: string;
  reason: string;
}

export interface UserTreeSaveResult {
  persons: UserTreeSavedPerson[];
  removedPersonIds?: string[];
  refused?: UserTreeSaveProblem[];
  /** Sent, with no answer to say whether it landed, and not sent again. */
  unconfirmed?: UserTreeSaveProblem[];
  notSent?: UserTreeSaveProblem[];
  /** Present when this call made the tree: what to tell the researcher. */
  treeCreated?: string;
  notes?: string[];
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
