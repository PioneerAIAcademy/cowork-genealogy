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
