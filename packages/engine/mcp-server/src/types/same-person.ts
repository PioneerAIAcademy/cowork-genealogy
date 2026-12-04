import type { SimplifiedGedcomX } from "./gedcomx.js";

// ─── Tool input/output ───────────────────────────────────────────────────────

export interface SamePersonExplicitInput {
  /** First record's full simplified-GedcomX document. */
  gedcomx1: SimplifiedGedcomX;
  /** The `id` of the focus person in `gedcomx1` (must match a persons[].id). */
  primaryId1: string;
  /** Second record's full simplified-GedcomX document. */
  gedcomx2: SimplifiedGedcomX;
  /** The `id` of the focus person in `gedcomx2`. */
  primaryId2: string;
  /**
   * When `false`/omitted: today's single-pair behavior — score the two focus
   * persons. When `true`: instead match the focus persons' relatives (parents,
   * spouses, children) and return a list of `(targetId, candidateId, score)`
   * triples. The two modes return different result shapes; callers discriminate
   * on the `matchRelatives` field present on the relatives result.
   */
  matchRelatives?: boolean;
}

/** The tool's input (#4961: the project-relative form is gone). */
export type SamePersonInput = SamePersonExplicitInput;

/** FamilySearch's framing of a matchTwoExamples request, echoed back. */
export interface FamilySearchEcho {
  /** Canonical ARK of the focus person in gedcomx1 (parsed from response title). */
  queryArk: string;
  /** Canonical ARK of the matched person in gedcomx2 (from response entries[0].id). */
  candidateArk: string;
  /** Raw response title (e.g. "Matches for ark:/61903/4:1:KGS8-LY1"). */
  apiTitle: string;
  /** ISO timestamp from the API response. */
  updated: string;
}

/** What `scorePair` returns: FamilySearch's score and its echo. */
export type FamilySearchMatch = { score: number } & FamilySearchEcho;

/** The answer for one pair. The echo fields are present when FamilySearch's
 *  matcher scored the pair. */
export interface SamePersonResult {
  /** Float 0-1, from the matcher config.json names. */
  score: number;
  queryArk?: string;
  candidateArk?: string;
  apiTitle?: string;
  updated?: string;
  /** Not set any more. Kept optional so a committed fixture of the older shape
   *  still parses. */
  recordSource?: "record_read" | "projection";
  /** Not set any more, for the same reason as `recordSource`. */
  recorded?: boolean;
}

/** One scored relative pairing returned by `matchRelatives: true` mode. */
export interface SamePersonRelativeMatch {
  /** Which relationship role this pair was matched under. */
  role: "parent" | "spouse" | "child";
  /** persons[].id of the relative in gedcomx1 (the target side). */
  targetId: string;
  /** persons[].id of the relative in gedcomx2 (the candidate side). */
  candidateId: string;
  /** Float 0-1 from the matcher — the real answer. */
  score: number;
  /** The local heuristic score that selected this pair (transparency/debugging). */
  preScore: number;
}

/** Result shape for `matchRelatives: true` mode. */
export interface SamePersonRelativesResult {
  /** Discriminant so callers can tell the two modes apart. */
  matchRelatives: true;
  /** Scored relative pairings, sorted by role then score descending. */
  matches: SamePersonRelativeMatch[];
  /** Present and > 0 only when MAX_PAIR_CALLS truncated the work list. */
  droppedForCap?: number;
  /** Set when relatives mode could not run because the record side carries no
   *  relationships — the projected route. Distinguishes "nothing to pair" from
   *  "paired and found nothing", which an empty `matches` cannot. Optional so
   *  the committed fixtures stay valid. */
  note?: string;
}

// ─── Raw upstream API response shape (internal use) ──────────────────────────
// The upstream FamilySearch endpoint is literally named `matchTwoExamples`;
// this is its response shape.

export interface SamePersonApiResponse {
  entries: Array<{
    confidence?: number;
    id: string;
    score: number;
  }>;
  links?: { self?: { href?: string } };
  results: number;
  title: string;
  updated: string;
}
