import { describe, expect, it } from "vitest";
import {
  ADVANCE_TIER_NEXT,
  closingNext,
  completionClose,
  COMPLETE_PROJECT_NEXT,
  FINISHED,
  FINISHED_FOR_NOW,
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
    expect(r).toEqual({ closingSentence: FINISHED, next: closingNext(FINISHED) });
    expect(r.next!.endsWith(FINISHED)).toBe(true);
    expect(r.next).toMatch(/never write the words proof, GPS or exhaustive/);
    expect(FINISHED).toMatch(/second opinion/);
    expect(FINISHED).not.toMatch(/proof|GPS|exhaustive/i);
    expect(FINISHED_FOR_NOW).not.toMatch(/proof|GPS|exhaustive/i);
  });

  it("says 'for now' when a question's search_stop names sources not reached", () => {
    const after = doc("completed", [q("resolved", ["1880 census"])]);
    const r = completionClose(doc("active", [q("resolved", ["1880 census"])]), after, ["project"]);
    expect(r.closingSentence).toBe(FINISHED_FOR_NOW);
    expect(completionClose(doc("active", []), doc("completed", [q("resolved", [])]), ["project"]).closingSentence).toBe(
      FINISHED,
    );
  });

  it.each([
    ["probable", "gap", true],
    ["possible", "ceiling", true],
    ["not_proved", "gap", true],
    ["proved", "none", false],
    ["disproved", "none", false],
    ["not_proved", "conflict", false],
  ])("asks for the advance-the-tier line on a %s conclusion with shortfall %s: %s", (tier, shortfall, asks) => {
    const after = { ...doc("completed", [q("resolved")]), proof_summaries: [{ id: "ps_001", tier, shortfall }] };
    const r = completionClose(doc("active", [q("resolved")]), after, ["project"]);
    expect(r.next!.startsWith(ADVANCE_TIER_NEXT)).toBe(asks);
    expect(r.next!.endsWith(FINISHED)).toBe(true);
    if (asks) expect(r.next).toMatch(/research-plan/);
  });

  it("ignores a superseded summary when asking for the advance-the-tier line", () => {
    const after = {
      ...doc("completed", [q("resolved")]),
      proof_summaries: [
        { id: "ps_001", tier: "probable", shortfall: "gap", superseded_by: "ps_002" },
        { id: "ps_002", tier: "proved", shortfall: "none" },
      ],
    };
    expect(completionClose(doc("active", [q("resolved")]), after, ["project"]).next).toBe(closingNext(FINISHED));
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
    expect(r.next).toMatch(/fields: \{ status: "completed" \}/);
    expect(r.next).toMatch(/newQuestion: yes/);
  });

  it("says nothing to a write that only stamps the project, whoever sends it", () => {
    const d = doc("active", [q("resolved")]);
    expect(completionClose(d, d, ["project"])).toEqual({});
    expect(completionClose(d, d, ["project", "questions"])).toEqual({});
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
