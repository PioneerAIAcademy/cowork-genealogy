import { describe, expect, it } from "vitest";
import {
  TREE_PERSONS_COUNT,
  TREE_PERSONS_NOTE,
  treePersonsBlock,
  treePersonsSearchInput,
} from "../../src/utils/tree-persons.js";
import type { PersonSearchResult } from "../../src/types/person-search.js";

describe("treePersonsSearchInput", () => {
  const WIDOW = { givenName: "Ida", surname: "Stewart" };

  it("fires on a named person's death or burial search, by record type or by a death year or place", () => {
    expect(treePersonsSearchInput({ ...WIDOW, recordType: "death" })).toEqual({ ...WIDOW, count: TREE_PERSONS_COUNT });
    expect(treePersonsSearchInput({ ...WIDOW, recordType: "cemetery" })).toBeDefined();
    expect(treePersonsSearchInput({ ...WIDOW, deathYearFrom: 1915, deathYearTo: 1950 })).toBeDefined();
    expect(treePersonsSearchInput({ ...WIDOW, deathPlace: "Sedgwick, Kansas, United States" })).toBeDefined();
  });

  it("carries the name, sex, birth and death fields, and nothing else", () => {
    expect(
      treePersonsSearchInput({
        ...WIDOW,
        sex: "Female",
        birthYearFrom: 1855,
        birthYearTo: 1859,
        birthPlace: "Ohio, United States",
        deathYearFrom: 1915,
        deathYearTo: 1950,
        deathPlace: "Sedgwick, Kansas, United States",
        collectionId: "2221801",
        fatherSurname: "Hoffman",
        count: 50,
      }),
    ).toEqual({
      ...WIDOW,
      sex: "Female",
      birthYearFrom: 1855,
      birthYearTo: 1859,
      birthPlace: "Ohio, United States",
      deathYearFrom: 1915,
      deathYearTo: 1950,
      deathPlace: "Sedgwick, Kansas, United States",
      count: TREE_PERSONS_COUNT,
    });
  });

  it("gives a state held by recordSubdivision and recordCountry as the death place", () => {
    expect(
      treePersonsSearchInput({
        ...WIDOW,
        recordCountry: "United States",
        recordSubdivision: "Kansas",
        deathYearFrom: 1908,
        deathYearTo: 1960,
      })?.deathPlace,
    ).toBe("Kansas, United States");
    expect(
      treePersonsSearchInput({ ...WIDOW, recordCountry: "United States", deathYearFrom: 1908, deathYearTo: 1960 })
        ?.deathPlace,
    ).toBeUndefined();
  });

  it("leaves out a year range missing one end", () => {
    const out = treePersonsSearchInput({ ...WIDOW, recordType: "death", birthYearFrom: 1855, deathYearTo: 1950 });
    expect(out?.birthYearFrom).toBeUndefined();
    expect(out?.deathYearTo).toBeUndefined();
  });

  it("stays silent for a search that is not for a death or burial", () => {
    expect(treePersonsSearchInput(WIDOW)).toBeUndefined();
    expect(treePersonsSearchInput({ ...WIDOW, birthYearFrom: 1855, birthYearTo: 1859 })).toBeUndefined();
    expect(treePersonsSearchInput({ ...WIDOW, residencePlace: "Wichita, Sedgwick, Kansas, United States" })).toBeUndefined();
    for (const recordType of ["birth", "marriage", "census", "probate", "vital_record", "church", "other"]) {
      expect(treePersonsSearchInput({ ...WIDOW, recordType, deathYearFrom: 1915, deathYearTo: 1950 })).toBeUndefined();
    }
  });

  it("stays silent without both names, and on a later page", () => {
    expect(treePersonsSearchInput({ surname: "Stewart", recordType: "death" })).toBeUndefined();
    expect(treePersonsSearchInput({ givenName: "Ida", recordCountry: "United States", recordType: "death" })).toBeUndefined();
    expect(treePersonsSearchInput({ givenName: "Ida", surname: "  ", recordType: "death" })).toBeUndefined();
    expect(treePersonsSearchInput({ ...WIDOW, recordType: "death", offset: 50 })).toBeUndefined();
    expect(treePersonsSearchInput({ ...WIDOW, recordType: "death", offset: 0 })).toBeDefined();
  });
});

function row(personId: string, given: string, surname: string, facts: object[]): PersonSearchResult {
  return {
    personId,
    gedcomx: { persons: [{ id: personId, names: [{ preferred: true, given, surname }], facts }] },
  } as unknown as PersonSearchResult;
}

describe("treePersonsBlock", () => {
  it("gives each tree person's ID, name, birth and death", () => {
    const block = treePersonsBlock({
      results: [
        row("M48P-LL4", "Ida", "Stewart", [
          { type: "Birth", date: "about 1856", standard_place: "Parkersburg, Wood, Virginia, United States" },
          { type: "Death", date: "15 July 1919", standard_place: "Wichita, Sedgwick, Kansas, United States" },
        ]),
        row("GDWY-7G8", "Ida", "Stewart", [{ type: "Birth", date: "1857" }, { type: "Death" }]),
      ],
    });
    expect(block).toEqual({
      note: TREE_PERSONS_NOTE,
      persons: [
        {
          personId: "M48P-LL4",
          name: "Ida Stewart",
          birth: "about 1856, Parkersburg, Wood, Virginia, United States",
          death: "15 July 1919, Wichita, Sedgwick, Kansas, United States",
        },
        { personId: "GDWY-7G8", name: "Ida Stewart", birth: "1857" },
      ],
    });
  });

  it("states what the block is and gives no next search", () => {
    expect(TREE_PERSONS_NOTE).toContain("from the tree, not the records");
    expect(TREE_PERSONS_NOTE).not.toContain("`person_read`");
  });

  it("is undefined when the tree search found nobody", () => {
    expect(treePersonsBlock({ results: [] })).toBeUndefined();
  });
});
