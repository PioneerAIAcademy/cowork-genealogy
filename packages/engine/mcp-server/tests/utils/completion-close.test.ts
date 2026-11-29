import { describe, expect, it } from "vitest";
import {
  completionClose,
  COMPLETE_PROJECT_NEXT,
  FINISHED,
  FINISHED_FOR_NOW,
  replyEndFor,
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
    expect(r.replyEnd!.split("\n")[0]).toBe("---");
    expect(r.replyEnd!.endsWith(FINISHED)).toBe(true);
    expect(FINISHED).toMatch(/second opinion/);
    expect(FINISHED).not.toMatch(/proof|GPS|exhaustive/i);
  });

  it("builds the whole ending from the paragraph the completing call sent", () => {
    const r = completionClose(doc("active", [q("resolved")]), doc("completed", [q("resolved")]), ["project"], "  Thomas was his father.  ");
    expect(r.replyEnd).toBe(`---\nThomas was his father.\n\n${FINISHED}`);
    expect(r.next).toBe(SUMMARY_END_NEXT);
    expect(r.replyEnd).not.toMatch(/</);
  });

  it("refuses a paragraph the researcher should not read, and accepts a plain one", () => {
    expect(summaryRefusal("The records show Thomas was his father, a well established finding.")).toBeNull();
    expect(summaryRefusal("An improvement on the earlier finding.")).toBeNull();
    for (const bad of ["This meets the standard of proof.", "An Exhaustive search.", "Under the GPS.", "Two proofs agree."]) {
      expect(summaryRefusal(bad), bad).toMatch(/kept out of text the researcher reads/);
    }
    expect(summaryRefusal("One.\n---\nTwo.")).toMatch(/leave out the --- line/);
    for (const bad of ["", "   ", null, undefined, 3, ["x"]]) expect(summaryRefusal(bad)).toMatch(/must be the one plain paragraph/);
  });

  it("says 'for now' when a question's search_stop names sources not reached", () => {
    const after = doc("completed", [q("resolved", ["1880 census"])]);
    const r = completionClose(doc("active", [q("resolved", ["1880 census"])]), after, ["project"]);
    expect(r.replyEnd).toBe(replyEndFor(FINISHED_FOR_NOW));
    expect(completionClose(doc("active", []), doc("completed", [q("resolved", [])]), ["project"]).replyEnd).toBe(
      replyEndFor(FINISHED),
    );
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
    expect(r.next).toMatch(/status: "completed", summary_for_user: /);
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
