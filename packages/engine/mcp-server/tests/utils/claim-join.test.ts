import { describe, expect, it } from "vitest";
import { claimCoversEdge } from "../../src/utils/claim-join.js";

const rel = (relationship: Record<string, unknown>) => ({
  claim: "r",
  proof_tier: "probable",
  supporting_assertion_ids: ["a_001"],
  relationship,
});

describe("claimCoversEdge", () => {
  it("an untyped ParentChild claim covers an edge of any subtype on its pair", () => {
    const a = rel({ type: "ParentChild", parent: "I2", child: "I1" });
    expect(claimCoversEdge(a, { id: "R1", type: "ParentChild", parent: "I2", child: "I1", subtype: "Step" })).toBe(true);
  });

  it("a Step claim covers a Biological edge on its pair", () => {
    const step = rel({ type: "ParentChild", parent: "I2", child: "I1", subtype: "Step" });
    expect(claimCoversEdge(step, { type: "ParentChild", parent: "I2", child: "I1", subtype: "Biological" })).toBe(true);
  });

  it("a Couple's pair is unordered", () => {
    const a = rel({ type: "Couple", person1: "I1", person2: "I2" });
    expect(claimCoversEdge(a, { type: "Couple", person1: "I2", person2: "I1" })).toBe(true);
  });
});
