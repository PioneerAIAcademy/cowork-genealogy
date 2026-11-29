// What a `research_append` success says about closing the project: the closing
// sentence to paste when this call completed it, or the completing call to send
// when it resolved the last open question and left the project active.
//
// proof-conclusion on Haiku 5.5 skipped this step in 6 of 78 baseline runs: no
// second-opinion sentence, the project left `active`, or a word kept out of
// researcher text. The body states all of it; a sentence the tool hands over at
// the moment it applies is pasted, a rule read 700 lines earlier is not.

export const FINISHED = "This research is finished. If you'd like a second opinion on it, just ask.";
export const FINISHED_FOR_NOW =
  "This research is finished for now. If you'd like a second opinion on it, just ask.";

export const RESEARCHER_PARAGRAPH =
  "<one plain paragraph for the researcher: what was found, how firmly, what it rests on, and what was not searched>";
export const SUMMARY_END_NEXT =
  "The project is now completed. Write your reply now, after this result: only the message you write now reaches " +
  "the caller, and anything you wrote before this call is not returned. It is your caller lines, then `replyEnd` " +
  "pasted whole and unchanged, every line of it: the caller line, the --- line, your paragraph, and the closing " +
  "sentence. Nothing comes after it.";
export const SUMMARY_END_SLOT_NEXT =
  "The project is now completed. Your reply ends with `replyEnd`: keep its first line, its --- line and its last sentence " +
  "exactly as given, and write your own paragraph in place of the part in angle brackets. Nothing comes after it.";

/** The field a completing `project` update carries beside `status`: the one
 *  paragraph for the researcher. Never stored. */
export const SUMMARY_FIELD = "summary_for_user";

/** Shorter than any real paragraph: a stand-in ("placeholder") was sent once in 60 runs. */
const MIN_PARAGRAPH = 80;

const KEPT_OUT = /\b(proofs?|GPS|exhaustive(?:ly)?)\b/gi;

/** Why the paragraph cannot go to the researcher, or null. */
export function summaryRefusal(paragraph: unknown): string | null {
  if (typeof paragraph !== "string" || paragraph.trim() === "") {
    return `\`${SUMMARY_FIELD}\` must be the one plain paragraph for the researcher, as text.`;
  }
  if (paragraph.trim().length < MIN_PARAGRAPH) {
    return (
      `\`${SUMMARY_FIELD}\` is ${paragraph.trim().length} characters. Send the whole paragraph the researcher will ` +
      "read: what was found, how firmly, what it rests on, and what was not searched."
    );
  }
  if (/^\s*-{3,}\s*$/m.test(paragraph)) {
    return `\`${SUMMARY_FIELD}\` is the paragraph alone: leave out the --- line, the tool adds it.`;
  }
  const words = [...new Set((paragraph.match(KEPT_OUT) ?? []).map((w) => w.toLowerCase()))];
  if (words.length > 0) {
    return (
      `\`${SUMMARY_FIELD}\` uses ${words.map((w) => `"${w}"`).join(", ")}, kept out of text the researcher reads. ` +
      'Say "the highest standard" for the standard of proof, "a thorough search" for an exhaustive one, ' +
      '"well established" for proved, and send the call again.'
    );
  }
  return null;
}

/** The last caller line, so the `---` sits inside the pasted block. Opening the
 *  block with `---` got the line dropped as a separator while the text under it
 *  was pasted (4 of 80 runs). */
export const PROJECT_COMPLETE_LINE = "The project is complete.";

export function replyEndFor(closing: string, paragraph?: string): string {
  return `${PROJECT_COMPLETE_LINE}\n\n---\n${paragraph?.trim() || RESEARCHER_PARAGRAPH}\n\n${closing}`;
}

export const COMPLETE_PROJECT_NEXT =
  "Every question is now resolved and the project is still active. Unless the delegation passed " +
  'newQuestion: yes, send this next, in a call of its own: research_append({ projectPath, ops: [{ section: "project", ' +
  'op: "update", status: "completed", caller_lines: "<your lines for the caller>", summary_for_user: "<your one plain paragraph for the researcher>" }] }).';

export interface CompletionClose {
  /** The reply up to its last sentence, when the completing call sent
   *  `caller_lines` too: those lines, the `---` line and the paragraph. */
  replyStart?: string;
  replyEnd?: string;
  next?: string;
}

/** The field a completing `project` update carries beside `summary_for_user`:
 *  the lines for the caller. With both, the tool returns the whole reply. */
export const CALLER_FIELD = "caller_lines";

/** Pasted text holds at the start of a reply and is dropped at its end: with
 *  the whole reply handed back, Haiku 5.5 wrote a sign-off in its place ("the
 *  reply above is the caller-facing text"), 14 of 31 runs. So the tool hands
 *  back the start, and the one sentence left to write is the closing one. */
export function replyStartNext(closing: string): string {
  return (
    "The project is now completed. Write your reply now: it starts with `replyStart`, pasted whole and unchanged, " +
    `and then ends with exactly this sentence as its own paragraph, and nothing after it: ${closing}`
  );
}

/** Why the caller lines cannot be used, or null. */
export function callerLinesRefusal(lines: unknown): string | null {
  if (typeof lines !== "string" || lines.trim() === "") {
    return `\`${CALLER_FIELD}\` must be your lines for the caller, as text.`;
  }
  if (/^\s*-{3,}\s*$/m.test(lines)) {
    return `\`${CALLER_FIELD}\` is the caller lines alone: leave out the --- line, the tool adds it.`;
  }
  return null;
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

/** `sections` are the sections this call wrote; `paragraph` the completing
 *  call's `summary_for_user`, when it sent one. */
export function completionClose(
  before: unknown,
  after: unknown,
  sections: readonly string[],
  paragraph?: string,
  callerLines?: string,
): CompletionClose {
  if (status(after) === "completed") {
    // A second completing call that brings the paragraph still gets its ending.
    if (status(before) === "completed" && !(paragraph?.trim() && sections.includes("project"))) return {};
    const replyEnd = replyEndFor(namesUnsearched(after) ? FINISHED_FOR_NOW : FINISHED, paragraph);
    if (paragraph?.trim() && callerLines?.trim()) {
      const closing = namesUnsearched(after) ? FINISHED_FOR_NOW : FINISHED;
      return {
        replyStart: `${callerLines.trim()}\n\n${PROJECT_COMPLETE_LINE}\n\n---\n${paragraph.trim()}`,
        next: replyStartNext(closing),
      };
    }
    return { replyEnd, next: paragraph?.trim() ? SUMMARY_END_NEXT : SUMMARY_END_SLOT_NEXT };
  }
  if (!allResolved(after)) return {};
  const resolvedHere = !allResolved(before) && sections.includes("questions");
  const stampedOnly = sections.includes("project");
  return resolvedHere || stampedOnly ? { next: COMPLETE_PROJECT_NEXT } : {};
}
