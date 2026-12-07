import { describe, it, expect, beforeEach } from "vitest";

import {
  lookupNameFamily,
  __clearVariantCacheForTests,
} from "../../src/utils/name-variants.js";

beforeEach(() => {
  __clearVariantCacheForTests();
});

describe("lookupNameFamily", () => {
  it("returns the family for a formal name", () => {
    const family = lookupNameFamily("Elizabeth");
    expect(family).not.toBeNull();
    expect(family!.formal).toBe("Elizabeth");
    expect(family!.allForms).toContain("Elizabeth");
    expect(family!.allForms).toContain("Betty");
    expect(family!.allForms).toContain("Bess");
    expect(family!.allForms).toContain("Eliza");
  });

  it("returns the family for a variant form (bidirectional)", () => {
    const family = lookupNameFamily("Betty");
    expect(family).not.toBeNull();
    expect(family!.formal).toBe("Elizabeth");
    expect(family!.allForms).toContain("Elizabeth");
    expect(family!.allForms).toContain("Betty");
  });

  it("is case-insensitive", () => {
    const lower = lookupNameFamily("elizabeth");
    const upper = lookupNameFamily("ELIZABETH");
    const mixed = lookupNameFamily("eLiZaBeTh");
    expect(lower).not.toBeNull();
    expect(upper).not.toBeNull();
    expect(mixed).not.toBeNull();
    expect(lower!.formal).toBe("Elizabeth");
    expect(upper!.formal).toBe("Elizabeth");
    expect(mixed!.formal).toBe("Elizabeth");
  });

  it("returns null for unknown names", () => {
    expect(lookupNameFamily("Xyzzy")).toBeNull();
    expect(lookupNameFamily("Martin")).toBeNull();
    expect(lookupNameFamily("")).toBeNull();
  });

  it("merges Catherine and Katherine into one family", () => {
    const fromCatherine = lookupNameFamily("Catherine");
    const fromKatherine = lookupNameFamily("Katherine");
    const fromKate = lookupNameFamily("Kate");
    expect(fromCatherine).not.toBeNull();
    expect(fromKatherine).not.toBeNull();
    expect(fromKate).not.toBeNull();

    // All three lookups should resolve to the same family
    expect(fromCatherine!.allForms).toContain("Catherine");
    expect(fromCatherine!.allForms).toContain("Katherine");
    expect(fromCatherine!.allForms).toContain("Kate");
    expect(fromKatherine!.allForms).toContain("Catherine");
    expect(fromKate!.allForms).toContain("Katherine");
  });

  it("includes the three attested variants", () => {
    // Betty→Elizabeth, Peggy→Margaret, Polly→Mary
    expect(lookupNameFamily("Betty")!.formal).toBe("Elizabeth");
    expect(lookupNameFamily("Peggy")!.formal).toBe("Margaret");
    expect(lookupNameFamily("Polly")!.formal).toBe("Mary");
  });
});
