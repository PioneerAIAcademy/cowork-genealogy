import { describe, expect, it } from "vitest";
import {
  childSurnameNote,
  childrenSearchNote,
  EXACT_PARENT_NAME_LEFT_OFF_NOTE,
  EXACT_PARENT_SURNAME_LEFT_OFF_NOTE,
  EXACT_RELATIVE_NAME_NOTE,
  exactFlagsLeftOff,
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
  it("leaves a parent's exact given name off a search that names no child, and says so", () => {
    for (const role of ["father", "mother", "parent"]) {
      const flag = `${role}GivenNameExact`;
      const input = { surname: "Flynn", [`${role}GivenName`]: "Mary", [flag]: true };
      expect(exactFlagsLeftOff(input)).toEqual([flag]);
      const note = exactRelativeNameNote(input);
      expect(note?.flags).toEqual([flag]);
      expect(note?.leftOff).toEqual([flag]);
      expect(note?.note).toBe(
        `This search names a parent and no child, so \`${flag}\` was not sent. ${EXACT_PARENT_NAME_LEFT_OFF_NOTE}`,
      );
    }
  });

  it("sends a parent's exact given name on a search for a named person, and says what it drops", () => {
    const input = { givenName: "Patrick", surname: "Flynn", fatherGivenName: "John", fatherGivenNameExact: true };
    expect(exactFlagsLeftOff(input)).toEqual([]);
    const note = exactRelativeNameNote(input);
    expect(note?.leftOff).toBeUndefined();
    expect(note?.note).toBe(`This search sets \`fatherGivenNameExact\`. ${EXACT_RELATIVE_NAME_NOTE}`);
  });

  it("always sends a spouse's exact given name, and says what it drops", () => {
    const input = { surname: "Flynn", spouseGivenName: "Mary", spouseGivenNameExact: true };
    expect(exactFlagsLeftOff(input)).toEqual([]);
    expect(exactRelativeNameNote(input)?.note).toBe(`This search sets \`spouseGivenNameExact\`. ${EXACT_RELATIVE_NAME_NOTE}`);
  });

  it("names every flag in one note, the ones left off and the ones sent", () => {
    const note = exactRelativeNameNote({
      surname: "Flynn",
      fatherGivenName: "Patrick",
      fatherGivenNameExact: true,
      motherGivenName: "Mary",
      motherGivenNameExact: true,
      spouseGivenName: "Ann",
      spouseGivenNameExact: true,
    });
    expect(note?.flags).toEqual(["fatherGivenNameExact", "motherGivenNameExact", "spouseGivenNameExact"]);
    expect(note?.leftOff).toEqual(["fatherGivenNameExact", "motherGivenNameExact"]);
    expect(note?.note).toContain("so `fatherGivenNameExact`, `motherGivenNameExact` was not sent.");
    expect(note?.note).toContain("This search sets `spouseGivenNameExact`.");
  });

  it("says what exact drops", () => {
    expect(EXACT_RELATIVE_NAME_NOTE).toContain("middle name or initial");
    expect(EXACT_PARENT_NAME_LEFT_OFF_NOTE).toContain("middle name or initial");
    expect(EXACT_PARENT_SURNAME_LEFT_OFF_NOTE).toContain("spells it another way");
  });

  it("leaves a parent's exact surname off a search that names no child, and says so", () => {
    for (const role of ["father", "mother", "parent"]) {
      const flag = `${role}SurnameExact`;
      const input = { surname: "Flynn", [`${role}Surname`]: "Flynn", [flag]: true };
      expect(exactFlagsLeftOff(input)).toEqual([flag]);
      const note = exactRelativeNameNote(input);
      expect(note?.flags).toEqual([flag]);
      expect(note?.leftOff).toEqual([flag]);
      expect(note?.note).toBe(
        `This search names a parent and no child, so \`${flag}\` was not sent. ${EXACT_PARENT_SURNAME_LEFT_OFF_NOTE}`,
      );
    }
  });

  it("leaves a parent's exact given name and surname off together, with both reasons", () => {
    const input = {
      recordCountry: "Sweden",
      fatherGivenName: "Erik",
      fatherGivenNameExact: true,
      motherGivenName: "Karin",
      motherSurname: "Larsdotter",
      motherSurnameExact: true,
    };
    expect(exactFlagsLeftOff(input)).toEqual(["fatherGivenNameExact", "motherSurnameExact"]);
    const note = exactRelativeNameNote(input);
    expect(note?.flags).toEqual(["fatherGivenNameExact", "motherSurnameExact"]);
    expect(note?.note).toBe(
      "This search names a parent and no child, so `fatherGivenNameExact`, `motherSurnameExact` was not sent. " +
        `${EXACT_PARENT_NAME_LEFT_OFF_NOTE} ${EXACT_PARENT_SURNAME_LEFT_OFF_NOTE}`,
    );
  });

  it("sends a parent's or spouse's exact surname on a search it does not leave off, with no note", () => {
    const inputs = [
      { givenName: "Patrick", surname: "Flynn", fatherSurname: "Flynn", fatherSurnameExact: true },
      { surname: "Flynn", spouseSurname: "Byrne", spouseSurnameExact: true },
      { surname: "Flynn", fatherSurnameExact: true },
      { surname: "Flynn", fatherSurname: "  ", fatherSurnameExact: true },
      { surname: "Flynn", fatherSurname: "Flynn", fatherSurnameExact: false },
    ];
    for (const input of inputs) {
      expect(exactFlagsLeftOff(input)).toEqual([]);
      expect(exactRelativeNameNote(input)).toBeUndefined();
    }
  });

  it("is silent, and leaves nothing off, without the flag, with the flag off, or with no name for it to hold", () => {
    const inputs = [
      { surname: "Flynn", fatherGivenName: "Patrick" },
      { surname: "Flynn", fatherGivenName: "Patrick", fatherGivenNameExact: false },
      { surname: "Flynn", fatherGivenNameExact: true },
      { surname: "Flynn", fatherGivenName: "  ", fatherGivenNameExact: true },
      { givenName: "Patrick", surname: "Flynn", givenNameExact: true },
    ];
    for (const input of inputs) {
      expect(exactRelativeNameNote(input)).toBeUndefined();
      expect(exactFlagsLeftOff(input)).toEqual([]);
    }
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
