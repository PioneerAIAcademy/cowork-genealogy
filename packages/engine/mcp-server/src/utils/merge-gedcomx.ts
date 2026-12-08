// merge-gedcomx — the fact-identity primitive from the merge spec
// (`docs/specs/merge-gedcomx-spec.md` §7.2): when two facts are the same fact,
// and which vital types carry at most one `primary`. Pure.

import type {
  SimplifiedFact,
} from "../types/gedcomx.js";
import { getDayRange } from "./date-helpers.js";
import { getStandardDate } from "./fact-helpers.js";

/** Single-occurrence vital types: at most one of each carries `primary`.
 *  Exported so assertion-driven writers (materialize_facts) can gate
 *  conflict-surfacing to these single-valued types without re-declaring the set
 *  (CLAUDE.md code-reuse rule). */
export const VITAL_PRIMARY_TYPES: ReadonlySet<string> = new Set([
  "Birth",
  "Death",
  "Christening",
  "Burial",
]);

/**
 * Two facts are equivalent when they share a `type` and their dates and places
 * are compatible (one contains/prefixes the other, or either is absent). This is
 * the fact-identity primitive: materialize_facts reuses it (plus an equal-`value`
 * check) to decide whether an assertion corroborates an existing tree fact or
 * coexists as a competing one. Exported for that reuse — do NOT re-invent a
 * `(type, value)` key (`value` is null for event facts, which would collapse
 * every Birth into one fact and drop conflicting dates/places).
 */
export function factsEquivalent(a: SimplifiedFact, b: SimplifiedFact): boolean {
  if (a.type !== b.type) return false;
  return datesCompatible(a, b) && placesCompatible(a, b);
}

/** Compatible when one date's day-range contains the other (or either is absent). */
function datesCompatible(a: SimplifiedFact, b: SimplifiedFact): boolean {
  const sa = getStandardDate(a);
  const sb = getStandardDate(b);
  if (sa === null || sb === null) return true;
  const ra = getDayRange(sa);
  const rb = getDayRange(sb);
  if (!ra || !rb) return true;
  return rangeContains(ra, rb) || rangeContains(rb, ra);
}

function rangeContains(
  outer: { min: number; max: number },
  inner: { min: number; max: number },
): boolean {
  return outer.min <= inner.min && inner.max <= outer.max;
}

/** Compatible when one place chain is a prefix of the other (or either is absent). */
function placesCompatible(a: SimplifiedFact, b: SimplifiedFact): boolean {
  const pa = placeChain(a);
  const pb = placeChain(b);
  if (pa.length === 0 || pb.length === 0) return true;
  return chainIsPrefix(pa, pb) || chainIsPrefix(pb, pa);
}

/** Root-first, normalized components of a fact's place (standard_place ∨ place). */
function placeChain(f: SimplifiedFact): string[] {
  const raw = f.standard_place ?? f.place;
  if (!raw) return [];
  return raw
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
    .reverse();
}

function chainIsPrefix(short: string[], long: string[]): boolean {
  return short.length <= long.length && short.every((t, i) => long[i] === t);
}

