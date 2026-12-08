// Decision 31's one join (issue #3032): which tree object a proof-summary claim
// covers, and when two claims are about the same object. Every claim rule, the
// `primary` rule and the status lookup use it, so they cannot disagree.
//
// - Relationships: same type and endpoints; a Couple's pair is unordered. A
//   claim covers a tree edge whatever its subtype (Decision 32: an untyped claim
//   covers its pair), except a disproof naming a subtype, which rules out only
//   that subtype (`disproofCoversEdge`); two claims are one object only when their subtypes agree,
//   untyped and Biological agreeing, so a Step claim and a denial of the
//   (biological) father do not collide.
// - Facts: same subject and type; dates by exact equality after `stdDate`
//   (written and ISO forms alike; the normalized text when `stdDate` returns
//   nothing); places compared most-specific-first, where one side may omit higher
//   jurisdictions but never names a finer place; value text normalized.
// - Names: normalized given name and surname.
// - Identity: the same record persona (`record_id` + `party`), or the same
//   `same_as` pair.
//
// A near miss (same subject and type, a differing date or place) never counts as
// the same object.


type Pair = { person1: string; person2: string };

/** The subject of a fact claim as a sorted list of person ids (one, or a Couple's two). */
export function factSubjectIds(subject: unknown): string[] {
  if (typeof subject === "string") return [subject];
  if (subject && typeof subject === "object") {
    const { person1, person2 } = subject as Partial<Pair>;
    return [person1, person2].filter((p): p is string => typeof p === "string").sort();
  }
  return [];
}

function relationshipKey(r: any): string | null {
  if (r?.type === "ParentChild" && typeof r.parent === "string" && typeof r.child === "string") {
    return `ParentChild:${r.parent}>${r.child}`;
  }
  if (r?.type === "Couple") {
    const ids = factSubjectIds(r);
    return ids.length === 2 ? `Couple:${ids.join("+")}` : null;
  }
  return null;
}

/** Two claims on one ParentChild pair are about the same relationship when their
 *  subtypes agree, untyped and Biological agreeing. A Step and an untyped or
 *  Biological claim are different claims ("his stepfather, not his father"), so
 *  affirming one and denying the other is not a contradiction. Only the
 *  claim-to-claim form reads subtype: for status, rival verdicts and encoding an
 *  untyped claim covers its pair (Decision 32). */
export function sameSubtype(a: any, b: any): boolean {
  if (a?.type !== "ParentChild") return true;
  const norm = (v: unknown) => {
    const t = typeof v === "string" ? v.trim().toLowerCase() : "";
    return t === "" ? "biological" : t;
  };
  return norm(a.subtype) === norm(b.subtype);
}

/** A ParentChild claim reads biological: untyped or `Biological`. */
export function isBiologicalClaim(relationship: any): boolean {
  if (relationship?.type !== "ParentChild") return false;
  const sub = typeof relationship.subtype === "string" ? relationship.subtype.trim().toLowerCase() : "";
  return sub === "" || sub === "biological";
}

/** A relationship claim covers a tree edge: same type and endpoints, subtype ignored. */
export function claimCoversEdge(claim: any, edge: any): boolean {
  const key = relationshipKey(claim?.relationship);
  if (key === null) return false;
  return key === relationshipKey(edge);
}

/** Whether a relationship claim, read as a disproof, rules `edge` out. A
 *  disproof naming a subtype rules out only that subtype (Decision 32): "not
 *  the biological father" leaves a Step edge free. Untyped and Biological read
 *  as one; an untyped disproof covers the whole pair. */
export function disproofCoversEdge(claim: any, edge: any): boolean {
  if (!claimCoversEdge(claim, edge)) return false;
  const typed = typeof claim?.relationship?.subtype === "string" && claim.relationship.subtype.trim() !== "";
  return !typed || sameSubtype(claim.relationship, edge);
}
