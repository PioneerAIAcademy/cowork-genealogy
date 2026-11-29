import { describe, expect, it } from "vitest";
import {
  completionClose,
  COMPLETE_PROJECT_NEXT,
  FINISHED,
  FINISHED_FOR_NOW,
  callerLinesRefusal,
  replyEndFor,
  replyStartNext,
  SUMMARY_END_NEXT,
  SUMMARY_END_SLOT_NEXT,
  summaryRefusal,
} from "../../src/utils/completion-close.js";

const doc = (status: string, questions: unknown[]) => ({ project: { status }, questions });
const q = (status: string, notReached?: string[]) => ({
  id: "q_001",
  status,
  ...(notReached ? { search_stop: { stopped_because: "nothing_further_reachable", not_reached: notReached } } : {}),
});

describe("completionClose", () => {
  it("hands over the closing sentence when this call completed the project", () => {
    const r = completionClose(doc("active", [q("resolved")]), doc("completed", [q("resolved")]), ["project"]);
    expect(r).toEqual({ replyEnd: replyEndFor(FINISHED), next: SUMMARY_END_SLOT_NEXT });
    expect(r.replyEnd!.split("\n").slice(0, 3)).toEqual(["The project is complete.", "", "---"]);
    expect(r.replyEnd!.endsWith(FINISHED)).toBe(true);
    expect(FINISHED).toMatch(/second opinion/);
    expect(FINISHED).not.toMatch(/proof|GPS|exhaustive/i);
  });

  it("builds the whole ending from the paragraph the completing call sent", () => {
    const r = completionClose(doc("active", [q("resolved")]), doc("completed", [q("resolved")]), ["project"], "  The records show that Thomas Flynn was his father, a well established finding resting on two original records.  ");
    expect(r.replyEnd).toBe(`The project is complete.\n\n---\nThe records show that Thomas Flynn was his father, a well established finding resting on two original records.\n\n${FINISHED}`);
    expect(r.next).toBe(SUMMARY_END_NEXT);
    expect(r.replyEnd).not.toMatch(/</);
  });

  it("refuses a paragraph the researcher should not read, and accepts a plain one", () => {
    expect(summaryRefusal("The records show that Thomas Flynn was his father, a well established finding resting on two original records.")).toBeNull();
    expect(summaryRefusal("placeholder")).toMatch(/is 11 characters/);
    expect(summaryRefusal("An improvement on the earlier finding, which rested on one census entry and nothing else that named him.")).toBeNull();
    for (const bad of ["standard of proof", "an Exhaustive search", "the GPS", "two proofs"].map((w) => `The records show that Thomas Flynn was his father, and this rests on ${w} of the kind described here.`)) {
      expect(summaryRefusal(bad), bad).toMatch(/kept out of text the researcher reads/);
    }
    expect(summaryRefusal("The records show that Thomas Flynn was his father, a well established finding.\n---\nIt rests on two original records.")).toMatch(/leave out the --- line/);
    for (const bad of ["", "   ", null, undefined, 3, ["x"]]) expect(summaryRefusal(bad)).toMatch(/must be the one plain paragraph/);
  });

  it("returns the start of the reply when the completing call sent the caller lines too", () => {
    const para = "The records show that Thomas Flynn was his father, a well established finding resting on two original records.";
    const r = completionClose(doc("active", [q("resolved")]), doc("completed", [q("resolved")]), ["project"], para, "  ps_001 appended at probable.\n- Tree: R1 added.  ");
    expect(r).toEqual({
      replyStart: `ps_001 appended at probable.\n- Tree: R1 added.\n\nThe project is complete.\n\n---\n${para}`,
      next: replyStartNext(FINISHED),
    });
    expect(r.next).toMatch(/starts with `replyStart`, pasted whole and unchanged/);
    expect(r.next!.endsWith(FINISHED)).toBe(true);
    const forNow = completionClose(doc("active", [q("resolved", ["1880 census"])]), doc("completed", [q("resolved", ["1880 census"])]), ["project"], para, "ps_001 appended.");
    expect(forNow.next!.endsWith(FINISHED_FOR_NOW)).toBe(true);
    // Caller lines with no paragraph: the ending with its slot, as before.
    const slot = completionClose(doc("active", [q("resolved")]), doc("completed", [q("resolved")]), ["project"], undefined, "ps_001 appended.");
    expect(slot).not.toHaveProperty("replyStart");
    expect(slot.replyEnd).toMatch(/<one plain paragraph/);
    expect(callerLinesRefusal("ps_001 appended.")).toBeNull();
    expect(callerLinesRefusal("a\n---\nb")).toMatch(/leave out the --- line/);
    for (const bad of ["", "  ", null, 4]) expect(callerLinesRefusal(bad)).toMatch(/must be your lines for the caller/);
  });

  it("says 'for now' when a question's search_stop names sources not reached", () => {
    const after = doc("completed", [q("resolved", ["1880 census"])]);
    const r = completionClose(doc("active", [q("resolved", ["1880 census"])]), after, ["project"]);
    expect(r.replyEnd).toBe(replyEndFor(FINISHED_FOR_NOW));
    expect(completionClose(doc("active", []), doc("completed", [q("resolved", [])]), ["project"]).replyEnd).toBe(
      replyEndFor(FINISHED),
    );
  });

  it("a repeat completing call that brings the paragraph still gets its ending", () => {
    const d = doc("completed", [q("resolved")]);
    const para = "The records show that Thomas Flynn was his father, a well established finding resting on two original records.";
    expect(completionClose(d, d, ["project"], para).replyEnd).toBe(replyEndFor(FINISHED, para));
    expect(completionClose(d, d, ["sources"], para)).toEqual({});
  });

  it("says nothing about a project that was already completed", () => {
    expect(completionClose(doc("completed", [q("resolved")]), doc("completed", [q("resolved")]), ["project"])).toEqual({});
  });

  it("names the completing call when this call resolved the last open question", () => {
    const r = completionClose(doc("active", [q("in_progress")]), doc("active", [q("resolved")]), [
      "proof_summaries",
      "questions",
    ]);
    expect(r).toEqual({ next: COMPLETE_PROJECT_NEXT });
    expect(r.next).toMatch(/status: "completed", caller_lines: .*summary_for_user: /);
    expect(r.next).toMatch(/newQuestion: yes/);
  });

  it("names it again on a project write that left the status alone", () => {
    const d = doc("active", [q("resolved")]);
    expect(completionClose(d, d, ["project"])).toEqual({ next: COMPLETE_PROJECT_NEXT });
  });

  it("stays silent while a question is open, on an unrelated write, and with no questions", () => {
    expect(
      completionClose(doc("active", [q("in_progress")]), doc("active", [q("in_progress")]), ["questions", "project"]),
    ).toEqual({});
    const d = doc("active", [q("resolved")]);
    expect(completionClose(d, d, ["sources"])).toEqual({});
    expect(completionClose(doc("active", []), doc("active", []), ["project"])).toEqual({});
    expect(completionClose(null, undefined, ["project"])).toEqual({});
  });
});
