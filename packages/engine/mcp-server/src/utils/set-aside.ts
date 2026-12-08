// Which biological parent edges proof-summary claims set aside or rule out
// (Decisions 9, 10 and 26 of docs/plan/conclusion-tree.md). Split from
// conclusion-status.ts so a reader of the skip set does not import the claim rules.

import { claimCoversEdge, disproofCoversEdge, isBiologicalClaim } from "./claim-join.js";
import { PROOF_TIER_RANK } from "../validation/proof-tiers.js";

export interface Located {
  c: any;
  summaryId: string;
}

export const rank = (tier: unknown) => (typeof tier === "string" ? PROOF_TIER_RANK.get(tier) ?? -1 : -1);
export const isDenied = (c: any) => c?.polarity === "denied";
export const isDisproved = (c: any) => c?.proof_tier === "disproved";
export const isAffirmed = (c: any) => !isDenied(c) && !isDisproved(c);
export const atLeastProbable = (c: any) => rank(c?.proof_tier) >= (PROOF_TIER_RANK.get("probable") ?? 3);
export const slotGender = (g: unknown): g is "Male" | "Female" => g === "Male" || g === "Female";

/** The strongest claim in `list` (by tier), ties to the first. */
export function strongest(list: Located[]): Located | undefined {
  return list.reduce<Located | undefined>((best, x) => (best === undefined || rank(x.c.proof_tier) > rank(best.c.proof_tier) ? x : best), undefined);
}

/** A same-slot biological parent edge beside a winner: another parent of the same
 *  child and gender carrying an affirmed biological claim at probable or better,
 *  while this edge's best affirmed claim is possible or lower, or it carries a
 *  denial below the proof bar (Decision 9). Returns the winner's id, or null. */
export function setAsideBy(
  edge: any,
  located: readonly Located[],
  genderOf: (id: string) => string | undefined,
  edges?: readonly any[],
): string | null {
  if (edge?.type !== "ParentChild" || !isBiologicalClaim(edge)) return null;
  const gender = genderOf(String(edge.parent));
  if (!slotGender(gender)) return null;
  const own = located.filter(({ c }) => claimCoversEdge(c, edge));
  const bestAffirmed = strongest(own.filter(({ c }) => isAffirmed(c)));
  const belowBarDenial = own.some(({ c }) => isDenied(c));
  const ownWeak = bestAffirmed ? rank(bestAffirmed.c.proof_tier) <= rank("possible") : false;
  if (!ownWeak && !belowBarDenial) return null;
  if (bestAffirmed && atLeastProbable(bestAffirmed.c)) return null;
  for (const { c } of located) {
    const r = c?.relationship;
    if (!isAffirmed(c) || !atLeastProbable(c) || !isBiologicalClaim(r)) continue;
    if (r.child !== edge.child || r.parent === edge.parent || genderOf(r.parent) !== gender) continue;
    // With `edges`, a winner counts only when its own biological edge is in the tree.
    if (edges && !edges.some((o) => o !== edge && o?.type === "ParentChild" && isBiologicalClaim(o) && o.parent === r.parent && o.child === edge.child)) continue;
    return String(r.parent);
  }
  return null;
}

/** Every biological parent whose edge reads set aside (Decision 9) or ruled out
 *  (a `disproved` claim covers it, Decision 10), by child. The parent-count
 *  warnings and the competing-parentage refusal skip them (Decision 26), so a
 *  winner's edge lands beside a set-aside import. Empty with no claims: with no
 *  live summary nothing is skipped and the refusal still routes. */
export function setAsideParents(research: any, tree: any): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const summaries = Array.isArray(research?.proof_summaries) ? research.proof_summaries : [];
  const located: Located[] = summaries.flatMap((s: any) =>
    (Array.isArray(s?.claims) ? s.claims : [])
      .filter((c: any) => c && typeof c === "object")
      .map((c: any) => ({ c, summaryId: String(s.id) })),
  );
  if (located.length === 0) return out;
  const gender = new Map<string, string>();
  for (const p of Array.isArray(tree?.persons) ? tree.persons : []) {
    if (typeof p?.id === "string" && typeof p.gender === "string") gender.set(p.id, p.gender);
  }
  const genderOf = (id: string) => gender.get(id);
  const edges: any[] = Array.isArray(tree?.relationships) ? tree.relationships : [];
  for (const r of edges) {
    if (r?.type !== "ParentChild" || !isBiologicalClaim(r) || typeof r.parent !== "string" || typeof r.child !== "string") continue;
    const ruledOut = located.some(({ c }) => isDisproved(c) && disproofCoversEdge(c, r));
    if (ruledOut || setAsideBy(r, located, genderOf, edges) !== null) {
      const set = out.get(r.child) ?? new Set<string>();
      set.add(r.parent);
      out.set(r.child, set);
    }
  }
  return out;
}
