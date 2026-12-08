import { describe, expect, it } from "vitest";
import {
  childSurnameNote,
  childrenSearchNote,
  EXACT_RELATIVE_NAME_NOTE,
  exactRelativeNameNote,
  patronymicSearchNote,
  searchAdvice,
  SEARCH_ADVICE_KEYS,
} from "../../src/utils/search-advice.js";

describe("childrenSearchNote", () => {
  const PARENTS = { surname: "Meyer", fatherGivenName: "Johann Georg", motherSurname: "Stockburger" };

  it("fires on a parent search held to a collection, a batch or a place", () => {
    expect(childrenSearchNote({ ...PARENTS, collectionId: "3015626" })?.heldBy).toEqual(["collectionId"]);
    expect(childrenSearchNote({ ...PARENTS, batchNumber: "C93716-3" })?.heldBy).toEqual(["batchNumber"]);
    expect(
      childrenSearchNote({ ...PARENTS, collectionId: "1630787", birthPlace: "Nancagua, Colchagua, Chile" })?.heldBy,
    ).toEqual(["collectionId", "birthPlace"]);
  });

  it("names what holds the search and gives no next search (#4962)", () => {
    const note = childrenSearchNote({ ...PARENTS, collectionId: "3015626" })?.note ?? "";
    expect(note).toContain("`collectionId`");
    expect(note).not.toContain("anchored on `recordCountry`");
  });

  it("stays silent once the search is not held", () => {
    expect(childrenSearchNote({ ...PARENTS, recordCountry: "Germany" })).toBeUndefined();
    expect(childrenSearchNote({ ...PARENTS, collectionId: "  " })).toBeUndefined();
  });

  it("stays silent when the search names the child, or no parent", () => {
    expect(childrenSearchNote({ ...PARENTS, givenName: "Theresia", collectionId: "5000012" })).toBeUndefined();
    expect(childrenSearchNote({ surname: "Meyer", collectionId: "3015626" })).toBeUndefined();
    expect(childrenSearchNote({ surname: "Meyer", spouseGivenName: "Anna", collectionId: "3015626" })).toBeUndefined();
  });
});

describe("childSurnameNote", () => {
  it("fires on a surname search that names a parent, by any parent field", () => {
    for (const parent of [
      { fatherGivenName: "Václav" },
      { motherGivenName: "Anna", motherSurname: "Macek" },
      { parentSurname: "Jičinský" },
    ]) {
      expect(childSurnameNote({ surname: "Jičinský", givenName: "František", ...parent })?.searched).toBe("Jičinský");
    }
  });

  it("says what `surname` drops and gives no retry recipe (#4962)", () => {
    const note = childSurnameNote({ surname: "Jičinský", fatherGivenName: "Václav" })?.note ?? "";
    expect(note).toContain("drops every record whose searched person has no surname");
    expect(note).not.toContain("`fatherSurname`");
    expect(note).not.toContain("instead");
  });

  it("fires with no recordType or one that holds births, and stays silent for any other", () => {
    const search = { surname: "Jičinský", fatherGivenName: "Václav" };
    for (const recordType of ["birth", "vital_record", "church"]) {
      expect(childSurnameNote({ ...search, recordType })).toBeDefined();
    }
    for (const recordType of ["marriage", "death", "census", "cemetery", "other"]) {
      expect(childSurnameNote({ ...search, recordType })).toBeUndefined();
    }
  });

  it("stays silent with no surname, a blank one, or no parent named", () => {
    expect(childSurnameNote({ givenName: "František", fatherSurname: "Jičinský", recordCountry: "Czechia" })).toBeUndefined();
    expect(childSurnameNote({ surname: "  ", fatherGivenName: "Václav" })).toBeUndefined();
    expect(childSurnameNote({ surname: "Jičinský", givenName: "František", spouseGivenName: "Anna" })).toBeUndefined();
    expect(childSurnameNote({ surname: "Jičinský", fatherGivenName: "  " })).toBeUndefined();
  });
});

describe("exactRelativeNameNote", () => {
  it("names each relative's given name held to its exact form", () => {
    for (const role of ["father", "mother", "parent", "spouse"]) {
      const note = exactRelativeNameNote({ surname: "Flynn", [`${role}GivenName`]: "Mary", [`${role}GivenNameExact`]: true });
      expect(note?.flags).toEqual([`${role}GivenNameExact`]);
      expect(note?.note).toBe(`This search sets \`${role}GivenNameExact\`. ${EXACT_RELATIVE_NAME_NOTE}`);
    }
  });

  it("names every flag a search sets, in one note", () => {
    const note = exactRelativeNameNote({
      surname: "Flynn",
      fatherGivenName: "Patrick",
      fatherGivenNameExact: true,
      motherGivenName: "Mary",
      motherGivenNameExact: true,
    });
    expect(note?.flags).toEqual(["fatherGivenNameExact", "motherGivenNameExact"]);
    expect(note?.note).toContain("`fatherGivenNameExact`, `motherGivenNameExact`.");
  });

  it("says what exact drops", () => {
    expect(EXACT_RELATIVE_NAME_NOTE).toContain("middle name or initial");
  });

  it("is silent without the flag, with the flag off, or with no name for it to hold", () => {
    expect(exactRelativeNameNote({ surname: "Flynn", fatherGivenName: "Patrick" })).toBeUndefined();
    expect(exactRelativeNameNote({ surname: "Flynn", fatherGivenName: "Patrick", fatherGivenNameExact: false })).toBeUndefined();
    expect(exactRelativeNameNote({ surname: "Flynn", fatherGivenNameExact: true })).toBeUndefined();
    expect(exactRelativeNameNote({ surname: "Flynn", fatherGivenName: "  ", fatherGivenNameExact: true })).toBeUndefined();
    expect(exactRelativeNameNote({ surname: "Flynn", fatherSurname: "Flynn", fatherSurnameExact: true })).toBeUndefined();
    expect(exactRelativeNameNote({ givenName: "Patrick", surname: "Flynn", givenNameExact: true })).toBeUndefined();
  });
});

describe("patronymicSearchNote", () => {
  const NIL = { totalMatches: 0 };
  const MOEN = { surname: "Moen", givenName: "Anders", recordCountry: "Norway" };

  it("fires on a surname search in Norway or Sweden that found nobody", () => {
    expect(patronymicSearchNote(MOEN, NIL)?.searched).toBe("Moen");
    expect(patronymicSearchNote({ ...MOEN, recordCountry: "Sweden" }, NIL)).toBeDefined();
    expect(patronymicSearchNote(MOEN, { totalMatches: 12, ranked: { subjectResolvable: false } })).toBeDefined();
  });

  it("reads the country from a place when recordCountry is absent, whatever the case", () => {
    expect(patronymicSearchNote({ surname: "Moen", birthPlace: "Ringsaker, Hedmark, Norway" }, NIL)).toBeDefined();
    expect(patronymicSearchNote({ surname: "Moen", anyPlace: "norway" }, NIL)).toBeDefined();
    expect(patronymicSearchNote({ surname: "Moen", recordCountry: " NORWAY " }, NIL)).toBeDefined();
  });

  it("says why the surname may not match, and gives no retry recipe (#4962)", () => {
    const note = patronymicSearchNote(MOEN, NIL)?.note ?? "";
    expect(note).toContain("patronymic");
    expect(note).not.toContain("no `surname`");
    expect(note).not.toContain("`fatherGivenName`");
    expect(note).not.toContain("keep `givenName`");
  });

  it("stays silent when the search found someone", () => {
    expect(patronymicSearchNote(MOEN, { totalMatches: 1 })).toBeUndefined();
    expect(patronymicSearchNote(MOEN, { totalMatches: 3, ranked: { subjectResolvable: true } })).toBeUndefined();
    expect(patronymicSearchNote(MOEN, {})).toBeUndefined();
  });

  it("stays silent with no surname, or a blank one", () => {
    expect(patronymicSearchNote({ givenName: "Anders", recordCountry: "Norway" }, NIL)).toBeUndefined();
    expect(patronymicSearchNote({ surname: "  ", recordCountry: "Norway" }, NIL)).toBeUndefined();
  });

  it("stays silent outside the listed countries, and for a place that only contains the name", () => {
    expect(patronymicSearchNote({ surname: "Flynn", recordCountry: "United States" }, NIL)).toBeUndefined();
    expect(patronymicSearchNote({ surname: "Olson", residencePlace: "Norway, Maine, United States" }, NIL)).toBeUndefined();
    expect(patronymicSearchNote({ surname: "Moen" }, NIL)).toBeUndefined();
  });

  it("leaves a -datter or -dotter surname to surnameVariantHints", () => {
    expect(patronymicSearchNote({ surname: "Halsteinsdatter", recordCountry: "Norway" }, NIL)).toBeUndefined();
    expect(patronymicSearchNote({ surname: "Persdotter", recordCountry: "Sweden" }, NIL)).toBeUndefined();
  });

  it("leaves an abbreviated -datter form to that hint too, and still fires on an ordinary surname", () => {
    for (const surname of ["Halsteinsdr", "Halsteinsdtr", "Halsteinsd", "PERSDTR"]) {
      expect(patronymicSearchNote({ surname, recordCountry: "Norway" }, NIL)).toBeUndefined();
    }
    for (const surname of ["Moen", "Monsen", "Lund", "Sd"]) {
      expect(patronymicSearchNote({ surname, recordCountry: "Norway" }, NIL)).toBeDefined();
    }
  });
});

describe("searchAdvice", () => {
  it("returns nothing for a search that names no census and no parent", () => {
    expect(searchAdvice({ surname: "Flynn", givenName: "Patrick", recordCountry: "United States" })).toEqual({});
  });

  it("carries every part that applies, under the keys the tool serializes", () => {
    const advice = searchAdvice(
      {
        surname: "Moen",
        fatherGivenName: "Hans",
        fatherGivenNameExact: true,
        residenceYearFrom: 1865,
        residenceYearTo: 1865,
        residencePlace: "Ringsaker, Hedmark, Norway",
      },
      { totalMatches: 0 },
    );
    expect(Object.keys(advice).sort()).toEqual([...SEARCH_ADVICE_KEYS].sort());
    expect(advice.census?.schedules[0].year).toBe(1865);
  });

  it("gives no patronymic note without the counts", () => {
    expect(searchAdvice({ surname: "Moen", recordCountry: "Norway" }).patronymicSearch).toBeUndefined();
  });
});
