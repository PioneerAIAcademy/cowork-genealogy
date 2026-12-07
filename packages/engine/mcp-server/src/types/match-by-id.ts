import type {
  GedcomXPerson,
  GedcomXPlaceDescription,
  GedcomXRelationship,
  SimplifiedGedcomX,
} from "./gedcomx.js";

export type MatchStatus = "accepted" | "pending" | "rejected";
export type MatchArkType = "1:1:" | "4:1:";
export type MatchConfidence = 1 | 2 | 3 | 4 | 5;

export interface MatchByIdInput {
  id: string;
  minConfidence?: number;
  status?: MatchStatus[];
  includeSummary?: boolean;
  count?: number;
}

export interface MatchByIdMatch {
  // The matched entity's ARK in canonical form (e.g.
  // "ark:/61903/1:1:QPZP-Y6G4"). `pid` is the bare suffix; `arkType` says
  // whether it's a record persona (1:1:) or tree person (4:1:).
  ark: string;
  pid: string;
  arkType: MatchArkType;
  confidence: MatchConfidence;
  score: number;
  title: string;
  status: MatchStatus;
  collection: string;
  published?: string;
  summary?: unknown;
}

export interface MatchByIdResult {
  queryArk: string;
  resultCount: number;
  returned: number;
  title: string;
  updated: string;
  matches: MatchByIdMatch[];
  /** Matches at the end of the list returned without the summary that was asked
   *  for, to keep the answer within `TOOL_RESULT_CHAR_BUDGET`. Absent when none. */
  summariesOmitted?: number;
}

/** Input of the two tools that return tree persons. The tree-match feeds take
 *  no status. */
export type TreeMatchInput = Omit<MatchByIdInput, "status">;

/** A Family Tree person FamilySearch matched to the tree person or the record
 *  asked about. `title` is the person's name with their birth and death. */
export interface TreePersonMatch {
  ark: string;
  pid: string;
  arkType: "4:1:";
  confidence: MatchConfidence;
  score: number;
  title: string;
  /** The matched person and their relatives, when `includeSummary` is true. */
  summary?: SimplifiedGedcomX;
}

export interface TreePersonMatchResult {
  queryArk: string;
  /** The same as `returned`: FamilySearch gives no total for tree matches. */
  resultCount: number;
  returned: number;
  title: string;
  updated: string;
  matches: TreePersonMatch[];
  /** As on `MatchByIdResult`. */
  summariesOmitted?: number;
}

/** One entry of FamilySearch's tree-match feed (`/platform/tree/persons/{id}/matches`
 *  and `/platform/tree/matches`). `id` is a bare person id, the feed's `updated`
 *  is epoch milliseconds, and `content.gedcomx` is the matched person with their
 *  relatives, each relationship naming its persons by URL. */
export interface TreeMatchFeedEntry {
  id?: string;
  confidence?: number;
  score?: number;
  title?: string;
  content?: { gedcomx?: TreeMatchSummary };
}

export interface TreeMatchFeed {
  entries?: TreeMatchFeedEntry[];
  results?: number;
  title?: string;
  updated?: number;
}

export interface TreeMatchRef {
  resource?: string;
  resourceId?: string;
}

export interface TreeMatchSummary {
  persons?: Array<
    GedcomXPerson & {
      display?: {
        name?: string;
        birthDate?: string;
        birthPlace?: string;
        deathDate?: string;
        deathPlace?: string;
      };
    }
  >;
  relationships?: Array<
    Omit<GedcomXRelationship, "person1" | "person2"> & {
      person1?: TreeMatchRef;
      person2?: TreeMatchRef;
    }
  >;
  places?: GedcomXPlaceDescription[];
}

export interface MatchApiMatchInfo {
  collection?: string;
  status?: string;
}

export interface MatchApiEntry {
  id: string;
  confidence?: number;
  score?: number;
  title?: string;
  published?: string;
  matchInfo?: MatchApiMatchInfo[];
  content?: { gedcomx?: unknown };
}

export interface MatchApiResponse {
  entries?: MatchApiEntry[];
  results?: number;
  title?: string;
  updated?: string;
  // `not-found` is present when the service could not resolve the id in the
  // target system. It separates "this persona has no matches" from "the
  // service has no entry for this id": both answer 200 with `entries: []` and
  // `results: 0`, and both carry the same `title`. (An epoch `updated` of
  // 1970-01-01T00:00:00.001Z is a second tell, but the link is the explicit
  // one.) It does NOT say the id names nothing: a live tree person the matcher
  // has no entry for carries it too, so a tree-person tool checks the tree
  // before reporting the person absent. Measured 2026-09-10 —
  // `dev/probe-match-not-found.ts`.
  links?: {
    self?: { href?: string };
    "not-found"?: { href?: string };
    "target-system"?: { href?: string };
  };
}
