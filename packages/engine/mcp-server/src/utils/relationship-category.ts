// The relation-word tables used by issue #2535's relationship-direction rule.
// Lifted out of `src/tools/research-append.ts` so `rank-search-matches.ts` can
// reuse `relationshipCategory` for its near-relationship check (#2213) without
// being misread as a document writer: the packaging check in
// `tests/packaging/ownership-manifest.test.ts` walks a module's imports to
// decide what writes, and importing a value from a writer-tool module turns
// the importer into a writer. Pure data; no writes, no `fs`, no `atomicWrite*`.

// Prototype-less: the keys come from a model-supplied `relationship_type`, and
// on a plain object literal `constructor`, `toString` and `__proto__` all read
// back truthy — which turned an unknown spelling into a refusal quoting
// `a function Object() { [native code] } relation`, against the
// skip-never-refuse contract the rule documents. Fixed here rather than at
// each index site so a third one cannot reintroduce it, and so the lookup
// means what the Python mirror's `dict.get()` already meant.
// Exported only so the cross-language drift test can pin it against the
// Python copy; nothing else outside this module reads it directly.
export const RELATION_CATEGORY: Record<string, string> = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    father: "parent", mother: "parent", parent: "parent",
    son: "child", daughter: "child", child: "child",
    wife: "spouse", husband: "spouse", spouse: "spouse",
    widow: "spouse", widower: "spouse",
    brother: "sibling", sister: "sibling", sibling: "sibling",
  },
);


/** Exported only so the cross-language drift test can pin it against the
 *  Python `_relationship_category`: the table alone does not cover the
 *  `_inferred` strip or the trim, and `String.replace` with a string pattern
 *  replaces the FIRST occurrence here while Python's replaces every one. */
export function relationshipCategory(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // Anchored, and one suffix only. A bare `.replace("_inferred", "")` strips
  // the FIRST occurrence here and EVERY occurrence in the Python mirror, so
  // `child_inferred_inferred` was unknown to this side and `child` to that
  // one.
  return RELATION_CATEGORY[value.toLowerCase().trim().replace(/_inferred$/, "")];
}

