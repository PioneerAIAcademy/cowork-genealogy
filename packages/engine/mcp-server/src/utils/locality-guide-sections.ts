/**
 * A locality guide saved one section per call (research-append-tool-spec §5.14).
 *
 * The old research writer takes a `guideSection` on a `localities` update: markdown that
 * begins with a `## ` or `### ` heading line. This module places it in the entry's
 * stored `guide_markdown`, in the order of the locality-guide template, replacing a
 * block that carries the same heading.
 */

/** The template's `## ` sections and the `### ` subsections under each, in order.
 *  `tests/packaging/locality-guide-headings.test.ts` fails when the template in
 *  `agents/locality-guide.md` parts from this. A sent heading matches a title here
 *  when it begins with it, ignoring case. */
export const LOCALITY_GUIDE_OUTLINE: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["Jurisdiction overview", []],
  ["Boundary changes", []],
  ["Research tips", []],
];

