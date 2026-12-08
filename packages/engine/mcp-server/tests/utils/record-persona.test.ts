import { describe, it, expect } from "vitest";
import {
  factTypeKey,
  isCoupleEventFactType,
  nameParts,
} from "../../src/utils/record-persona.js";

describe("couple event fact types", () => {
  // The point of folding rather than listing raw spellings: `fact_type` is an
  // open enum, so one event arrives spelled several ways. Each live spelling
  // below came out of a real e2e run.
  it.each([
    "marriage",
    "marriage_intention",
    "marriage_bann",
    "marriage_date",
    "Marriage Banns",
    "MarriageBanns",
    "marriage-licence",
    "MARRIAGE_LICENSE",
    "divorce",
    "Annulment",
  ])("%s is a couple event", (factType) => {
    expect(isCoupleEventFactType(factType)).toBe(true);
  });

  // The other direction: folding must not swallow an ordinary person fact that
  // merely looks adjacent.
  it.each([
    "birth",
    "death",
    "residence",
    "marriage_record_number",
    "remarriage_of_mother",
    "marital_status",
  ])("%s is NOT a couple event", (factType) => {
    expect(isCoupleEventFactType(factType)).toBe(false);
  });

  it("factTypeKey folds case and every separator to one key", () => {
    const key = factTypeKey("marriage_banns");
    for (const spelling of ["Marriage Banns", "MarriageBanns", "marriage-banns", "MARRIAGE__BANNS"]) {
      expect(factTypeKey(spelling)).toBe(key);
    }
    // Non-strings are folded, not thrown on: fact_type reaches this from JSON.
    expect(factTypeKey(undefined)).toBe("");
    expect(factTypeKey(null)).toBe("");
    expect(factTypeKey(42)).toBe("42");
  });
});

describe("nameParts' fallback keeps a surname particle with the surname", () => {
  const parts = (value: string, structured_value?: unknown) => {
    const { given, surname } = nameParts({ value, ...(structured_value === undefined ? {} : { structured_value }) });
    return [given, surname];
  };

  it.each([
    ["Robert St. Clair", "Robert", "St. Clair"],
    ["Robert St Clair", "Robert", "St Clair"],
    ["Martin Van Buren", "Martin", "Van Buren"],
    ["Anna De La Cruz", "Anna", "De La Cruz"],
    ["Mary Ann McDonald", "Mary Ann", "McDonald"],
    ["John O Hare", "John O", "Hare"],
    ["Hans von dem Busch", "Hans", "von dem Busch"],
    ["Thomas ap Rhys", "Thomas", "ap Rhys"],
    ["Pieter Vander Meer", "Pieter", "Vander Meer"],
    ["Maria Santa Cruz", "Maria", "Santa Cruz"],
    ["Gwenllian verch Owain", "Gwenllian", "verch Owain"],
    ["Ben Al Smith", "Ben Al", "Smith"],
    ["Benjamin F.", "Benjamin F.", ""],
    ["Mary L", "Mary L", ""],
    ["Maria de la O", "Maria", "de la O"],
    ["王 明", "王", "明"],
    ["Jean E\u0301.", "Jean E\u0301.", ""],
  ])("%s -> %s / %s", (value, given, surname) => {
    expect(parts(value)).toEqual([given, surname]);
  });

  it("keeps one given token when every token before the last is a particle", () => {
    expect(parts("Le Roy")).toEqual(["Le", "Roy"]);
  });

  it("reads a structured value with empty parts through the same fallback", () => {
    expect(parts("Robert St. Clair", { given: "", surname: "" })).toEqual(["Robert", "St. Clair"]);
  });

  it("never splits a structured value", () => {
    expect(parts("ignored", { given: "Robert", surname: "Clair" })).toEqual(["Robert", "Clair"]);
  });
});
