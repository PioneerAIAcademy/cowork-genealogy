// What a `research_append` success says about closing the project: the sentence
// that ends the researcher's part when this call completed it, or the completing
// call to send when this call resolved the last open question and left the
// project active.
//
// proof-conclusion on Haiku 5.5 skipped this step in 6 of 78 baseline runs: no
// second-opinion sentence, or the project left `active`. The body states both;
// a sentence the tool hands over at the moment it applies is used, a rule read
// 700 lines earlier is not.
//
// The same reply names the three words kept out of the researcher's part: on a
// conclusion below proved, `exhaustive` reached it in 6 of 60 completing runs
// (ut_proof_conclusion_rt4, _d7g), echoing "research is not declared exhaustive".
//
// The tool hands over that one sentence and nothing more. Three larger
// hand-overs were measured and taken out: the ending as a template, the ending
// built from a paragraph the agent sent, and the whole reply, each with the
// body pointing at it. The agent writes the `---` line unprompted (it survived
// in 44 of 51 baseline runs) and dropped it once told the tool would supply the
// ending: 43 of 78, 17 of 31 and 21 of 29 runs kept it.

export const FINISHED = "This research is finished. If you'd like a second opinion on it, just ask.";
export const FINISHED_FOR_NOW =
  "This research is finished for now. If you'd like a second opinion on it, just ask.";

// On a completing call the "what would advance the tier" line was left out of
// the caller lines in 10 of 10 runs of ut_proof_conclusion_rt4: the unsearched
// records were named, research-plan never was. Asked for at the end of `next`
// it was written in 6 of 10; it leads `next` for that reason. Asked for as "a
// caller line" it displaced the closing sentence below the --- line in a
// committed run (ut_proof_conclusion_n9f); it is asked for as the reply's first
// line for that reason.
export const ADVANCE_TIER_NEXT =
  "A conclusion here is below proved. Start your reply with this line, filled in: " +
  "`What would advance the tier: <one reasonably obtainable record not yet searched>, a search research-plan would plan.` " +
  "It is a caller line and never goes below the --- line. ";

export function closingNext(closing: string, belowProved = false): string {
  return (
    (belowProved ? ADVANCE_TIER_NEXT : "") +
    "The project is now completed. Below the --- line, never write the words proof, GPS or exhaustive: say " +
    "`a thorough search` and `not every record was searched`. The second paragraph of your researcher's part, below the --- line, is exactly " +
    `\`closingSentence\` and nothing else: ${closing}`
  );
}

export const COMPLETE_PROJECT_NEXT =
  "Every question is now resolved and the project is still active. Unless the delegation passed " +
  'newQuestion: yes, send this next, in a call of its own: research_append({ projectPath, section: "project", ' +
  'op: "update", fields: { status: "completed" } }).';

export interface CompletionClose {
  closingSentence?: string;
  next?: string;
}

function questions(research: unknown): Record<string, unknown>[] {
  const list = (research as { questions?: unknown } | null | undefined)?.questions;
  return Array.isArray(list)
    ? list.filter((q): q is Record<string, unknown> => !!q && typeof q === "object")
    : [];
}

function status(research: unknown): unknown {
  return (research as { project?: { status?: unknown } } | null | undefined)?.project?.status;
}

function allResolved(research: unknown): boolean {
  const qs = questions(research);
  return qs.length > 0 && qs.every((q) => q.status === "resolved");
}

function namesUnsearched(research: unknown): boolean {
  return questions(research).some((q) => {
    const notReached = (q.search_stop as { not_reached?: unknown } | null | undefined)?.not_reached;
    return Array.isArray(notReached) && notReached.length > 0;
  });
}

const ADVANCEABLE = new Set(["probable", "possible", "not_proved"]);

function belowProved(research: unknown): boolean {
  const list = (research as { proof_summaries?: unknown } | null | undefined)?.proof_summaries;
  if (!Array.isArray(list)) return false;
  return list.some((p) => {
    const ps = p as { tier?: unknown; shortfall?: unknown; superseded_by?: unknown } | null;
    return !!ps && !ps.superseded_by && ADVANCEABLE.has(ps.tier as string) && ps.shortfall !== "conflict";
  });
}

/** `sections` are the sections this call wrote. */
export function completionClose(before: unknown, after: unknown, sections: readonly string[]): CompletionClose {
  if (status(after) === "completed") {
    if (status(before) === "completed") return {};
    const closingSentence = namesUnsearched(after) ? FINISHED_FOR_NOW : FINISHED;
    return { closingSentence, next: closingNext(closingSentence, belowProved(after)) };
  }
  // Only on the call that resolves the last open question, which is
  // proof-conclusion's write. Every agent stamps `project.updated`, and an
  // agent that may not complete the project must never be told to.
  if (!allResolved(after) || allResolved(before) || !sections.includes("questions")) return {};
  return { next: COMPLETE_PROJECT_NEXT };
}
