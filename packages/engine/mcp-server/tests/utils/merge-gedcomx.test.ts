import { describe, expect, it } from "vitest";
import { factsEquivalent } from "../../src/utils/merge-gedcomx.js";
import type { SimplifiedFact } from "../../src/types/gedcomx.js";

const fact = (f: Partial<SimplifiedFact>): SimplifiedFact => ({ type: "Birth", ...f }) as SimplifiedFact;

describe("factsEquivalent", () => {
  it("is false across types, even with identical date and place", () => {
    const where = { standard_date: "1900", standard_place: "Utah, United States" };
    expect(factsEquivalent(fact({ type: "Birth", ...where }), fact({ type: "Christening", ...where }))).toBe(false);
  });

  it("holds when one day range contains the other, in either order", () => {
    const year = fact({ standard_date: "1900" });
    const day = fact({ standard_date: "10 Jan 1900" });
    expect(factsEquivalent(year, day)).toBe(true);
    expect(factsEquivalent(day, year)).toBe(true);
  });

  it("is false for disjoint dates, and for ranges that overlap without one containing the other", () => {
    expect(factsEquivalent(fact({ standard_date: "1900" }), fact({ standard_date: "1888" }))).toBe(false);
    expect(factsEquivalent(fact({ standard_date: "10 Jan 1900" }), fact({ standard_date: "11 Jan 1900" }))).toBe(false);
    expect(
      factsEquivalent(fact({ standard_date: "Bet 1899 and 1901" }), fact({ standard_date: "Bet 1900 and 1902" })),
    ).toBe(false);
    expect(factsEquivalent(fact({ standard_date: "Bet 1899 and 1901" }), fact({ standard_date: "1900" }))).toBe(true);
  });

  it("reads `date` when `standard_date` is absent", () => {
    expect(factsEquivalent(fact({ date: "1900" }), fact({ standard_date: "1888" }))).toBe(false);
  });

  it("holds when one place chain is a root-first prefix of the other, in either order", () => {
    const state = fact({ standard_place: "Utah, United States" });
    const town = fact({ standard_place: "Provo, Utah, United States" });
    expect(factsEquivalent(state, town)).toBe(true);
    expect(factsEquivalent(town, state)).toBe(true);
  });

  it("is false when the chains diverge, including a shared leaf under different parents", () => {
    expect(
      factsEquivalent(fact({ standard_place: "Utah, United States" }), fact({ standard_place: "Ohio, United States" })),
    ).toBe(false);
    expect(
      factsEquivalent(
        fact({ standard_place: "Springfield, Illinois, United States" }),
        fact({ standard_place: "Springfield, Ohio, United States" }),
      ),
    ).toBe(false);
    expect(factsEquivalent(fact({ standard_place: "Utah" }), fact({ standard_place: "Provo, Utah, United States" }))).toBe(
      false,
    );
  });

  it("compares places case- and space-insensitively, and reads `place` when `standard_place` is absent", () => {
    expect(
      factsEquivalent(fact({ place: "provo ,  UTAH, united states" }), fact({ standard_place: "Utah, United States" })),
    ).toBe(true);
  });

  it("treats an absent date or place as compatible with anything", () => {
    const full = fact({ standard_date: "10 Jan 1900", standard_place: "Provo, Utah, United States" });
    expect(factsEquivalent(fact({ standard_place: "Utah, United States" }), full)).toBe(true);
    expect(factsEquivalent(fact({ standard_date: "1900" }), full)).toBe(true);
    expect(factsEquivalent(fact({}), full)).toBe(true);
  });

  it("needs both date and place compatible", () => {
    expect(
      factsEquivalent(
        fact({ standard_date: "1900", standard_place: "Utah, United States" }),
        fact({ standard_date: "1900", standard_place: "Ohio, United States" }),
      ),
    ).toBe(false);
    expect(
      factsEquivalent(
        fact({ standard_date: "1900", standard_place: "Utah, United States" }),
        fact({ standard_date: "1888", standard_place: "Utah, United States" }),
      ),
    ).toBe(false);
  });
});
