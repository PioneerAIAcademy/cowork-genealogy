import { describe, expect, it } from "vitest";
import {
  BRITISH_RELATIONSHIP_COLUMN_FROM,
  CENSUS_TABLE,
  HEAD_ONLY_US_CENSUS_YEARS,
  US_RELATIONSHIP_COLUMN_FROM,
  type ScheduleContents,
} from "../../src/data/census-table.js";
import { censusNote, CENSUS_SCHEDULES_NOTE, MAX_CENSUS_SCHEDULES } from "../../src/utils/census-note.js";

const PA_1850 = {
  recordType: "census",
  residenceYearFrom: 1850,
  residenceYearTo: 1850,
  residencePlace: "Schuylkill County, Pennsylvania, United States",
};

describe("censusNote", () => {
  it("gives the 1850 US census and says it has no relationship column", () => {
    const note = censusNote(PA_1850);
    expect(note?.schedules).toEqual([
      {
        year: 1850,
        census: "United States",
        collectionId: "1401638",
        recorded: expect.stringContaining("no relationship-to-head column"),
      },
    ]);
    expect(note?.note).toBe(CENSUS_SCHEDULES_NOTE);
  });

  it("says the 1880 US census states relationships", () => {
    const note = censusNote({ ...PA_1850, residenceYearFrom: 1880, residenceYearTo: 1880 });
    expect(note?.schedules[0].recorded).toContain("states each one's relationship");
  });

  it("says a 1790-1840 US census names only heads of household", () => {
    const note = censusNote({ ...PA_1850, residenceYearFrom: 1820, residenceYearTo: 1820 });
    expect(note?.schedules[0].recorded).toContain("only the head");
  });

  it("puts the British relationship column at 1851, not 1880", () => {
    const place = "Maidstone, Kent, England, United Kingdom";
    const y1841 = censusNote({ recordType: "census", residenceYearFrom: 1841, residenceYearTo: 1841, residencePlace: place });
    // The table has no England and Wales row for 1851; 1861 is the first after the column began.
    const y1861 = censusNote({ recordType: "census", residenceYearFrom: 1861, residenceYearTo: 1861, residencePlace: place });
    expect(y1841?.schedules[0].recorded).toContain("no relationship-to-head column");
    expect(y1861?.schedules[0].recorded).toContain("states each one's relationship");
  });

  it("says nothing about what a census recorded where the table does not know", () => {
    const note = censusNote({
      recordType: "census",
      residenceYearFrom: 1930,
      residenceYearTo: 1930,
      residencePlace: "Jalisco, Mexico",
    });
    expect(note?.schedules.length).toBeGreaterThan(0);
    for (const s of note!.schedules) expect(s.recorded).toBeUndefined();
  });

  it("carries on each row exactly what the US federal, British, heads-only, Norway, state relationship and card rules give, and nothing elsewhere", () => {
    const relationshipFrom = (from: number, y: number): ScheduleContents =>
      y >= from ? "relationship" : "everyone";
    const HEADS_ONLY_STATE_ROWS = new Set([
      "Illinois 1855", "Illinois 1865", "Wisconsin 1855", "Wisconsin 1875", "Wisconsin 1885", "Wisconsin 1895",
    ]);
    const RELATIONSHIP_STATE_ROWS = new Set([
      "Colorado 1885", "Florida 1885", "Florida 1935", "Kansas 1925", "Nebraska 1885",
      "New York 1855", "New York 1905", "New York 1915", "New York 1925",
      "Rhode Island 1885", "Rhode Island 1905", "Rhode Island 1915", "Rhode Island 1925", "Wisconsin 1905",
    ]);
    const CARD_STATE_ROWS = new Set([
      "Rhode Island 1935", "South Dakota 1905", "South Dakota 1915", "South Dakota 1935", "South Dakota 1945",
    ]);
    for (const r of CENSUS_TABLE) {
      const expected =
        r.label === "United States"
          ? HEAD_ONLY_US_CENSUS_YEARS.has(r.year)
            ? "headsOnly"
            : relationshipFrom(US_RELATIONSHIP_COLUMN_FROM, r.year)
          : r.label === "England and Wales" || r.label === "Scotland"
            ? relationshipFrom(BRITISH_RELATIONSHIP_COLUMN_FROM, r.year)
            : HEADS_ONLY_STATE_ROWS.has(`${r.label} ${r.year}`)
              ? "headsOnly"
              : r.label === "Norway" || RELATIONSHIP_STATE_ROWS.has(`${r.label} ${r.year}`)
                ? "relationship"
                : CARD_STATE_ROWS.has(`${r.label} ${r.year}`)
                  ? "card"
                  : undefined;
      expect(r.schedule, `${r.label} ${r.year}`).toBe(expected);
      expect(r.headsOnly, `${r.label} ${r.year}`).toBe(expected === "headsOnly");
    }
  });

  it("says every Norway census names everyone and states relationships", () => {
    for (const y of [1801, 1865, 1891, 1900]) {
      const note = censusNote({
        recordType: "census",
        residenceYearFrom: y,
        residenceYearTo: y,
        residencePlace: "Ringsaker, Hedmark, Norway",
      });
      expect(note?.schedules, `${y}`).toEqual([
        {
          year: y,
          census: "Norway",
          collectionId: expect.any(String),
          recorded: "names every person and states each one's relationship to the head of household",
        },
      ]);
    }
  });

  it("says the 1885 Colorado and Florida state censuses name everyone and state relationships", () => {
    for (const place of ["Denver, Colorado, United States", "Leon, Florida, United States"]) {
      const note = censusNote({ recordType: "census", residenceYearFrom: 1885, residenceYearTo: 1885, residencePlace: place });
      const state = note?.schedules.find((s) => s.census !== "United States");
      expect(state?.recorded, place).toBe(
        "names every person and states each one's relationship to the head of household",
      );
    }
  });

  it("says the card-file state censuses name everyone, each on a card, with no relationships", () => {
    const cases: Array<[number, string]> = [
      [1935, "Providence, Rhode Island, United States"],
      [1905, "Minnehaha, South Dakota, United States"],
      [1915, "Minnehaha, South Dakota, United States"],
      [1935, "Minnehaha, South Dakota, United States"],
      [1945, "Minnehaha, South Dakota, United States"],
    ];
    for (const [year, place] of cases) {
      const note = censusNote({ recordType: "census", residenceYearFrom: year, residenceYearTo: year, residencePlace: place });
      const state = note?.schedules.find((s) => s.census !== "United States");
      expect(state?.year, `${place} ${year}`).toBe(year);
      expect(state?.recorded, `${place} ${year}`).toBe(
        "names every person on a card of their own, not grouped by household; it states no relationships",
      );
    }
  });

  it("says the state censuses read from the wiki as naming everyone and stating relationships do so", () => {
    const cases: Array<[number, string]> = [
      [1935, "Leon, Florida, United States"],
      [1925, "Shawnee, Kansas, United States"],
      [1885, "Lancaster, Nebraska, United States"],
      [1855, "Albany, New York, United States"],
      [1905, "Albany, New York, United States"],
      [1915, "Albany, New York, United States"],
      [1925, "Albany, New York, United States"],
      [1885, "Providence, Rhode Island, United States"],
      [1905, "Providence, Rhode Island, United States"],
      [1915, "Providence, Rhode Island, United States"],
      [1925, "Providence, Rhode Island, United States"],
      [1905, "Dane, Wisconsin, United States"],
    ];
    for (const [year, place] of cases) {
      const note = censusNote({ recordType: "census", residenceYearFrom: year, residenceYearTo: year, residencePlace: place });
      const state = note?.schedules.find((s) => s.census !== "United States");
      expect(state?.year, `${place} ${year}`).toBe(year);
      expect(state?.recorded, `${place} ${year}`).toBe(
        "names every person and states each one's relationship to the head of household",
      );
    }
  });

  it("fires on a single residence year without recordType", () => {
    const { recordType: _dropped, ...rest } = PA_1850;
    expect(censusNote(rest)?.schedules[0].year).toBe(1850);
  });

  it("stays silent on a residence range without recordType", () => {
    expect(
      censusNote({ residenceYearFrom: 1845, residenceYearTo: 1855, residencePlace: PA_1850.residencePlace }),
    ).toBeUndefined();
  });

  it("stays silent on a single residence year no census covers, unless a census was asked for", () => {
    const q = { residenceYearFrom: 1853, residenceYearTo: 1853, residencePlace: PA_1850.residencePlace };
    expect(censusNote(q)).toBeUndefined();
    const asked = censusNote({ ...q, recordType: "census" });
    expect(asked?.schedules).toEqual([]);
    expect(asked?.indexedYears).toContain(1850);
  });

  it("lists no schedule for New York 1825-1845 and names the years it does list", () => {
    const note = censusNote({
      recordType: "census",
      recordCountry: "United States",
      recordSubdivision: "New York",
      residenceYearFrom: 1825,
      residenceYearTo: 1845,
    });
    // The federal 1830 and 1840 censuses cover New York, so the range is not empty.
    expect(note?.schedules.map((s) => s.year)).toEqual([1830, 1840]);
    const state = censusNote({
      recordType: "census",
      residencePlace: "Clinton, New York, United States",
      residenceYearFrom: 1825,
      residenceYearTo: 1825,
    });
    expect(state?.schedules).toEqual([]);
    expect(state?.indexedYears).toEqual(expect.arrayContaining([1820, 1830, 1855]));
    expect(state?.indexedYears).not.toContain(1825);
    expect(state?.note).toContain("lists no census of Clinton, New York, United States for 1825");
  });

  it("reads the any* year and place fields", () => {
    const note = censusNote({
      recordType: "census",
      anyYearFrom: 1850,
      anyYearTo: 1850,
      anyPlace: "Essex, New York, United States",
    });
    expect(note?.schedules[0].collectionId).toBe("1401638");
  });

  it("names a fragment census", () => {
    const note = censusNote({
      recordType: "census",
      residenceYearFrom: 1890,
      residenceYearTo: 1890,
      residencePlace: "Ohio, United States",
    });
    expect(note?.schedules).toEqual([]);
    expect(note?.fragmentYears).toEqual([1890]);
  });

  it("takes a bare country as every census of that year in it", () => {
    const note = censusNote({
      recordType: "census",
      recordCountry: "United States",
      residenceYearFrom: 1850,
      residenceYearTo: 1850,
    });
    expect(note?.schedules.map((s) => s.collectionId)).toContain("1401638");
  });

  it("reads a place written without its country", () => {
    const note = censusNote({
      recordType: "census",
      residenceYearFrom: 1860,
      residenceYearTo: 1860,
      residencePlace: "Dodge County, Wisconsin",
    });
    expect(note?.schedules.map((s) => s.collectionId)).toContain("1473181");
    // A state named alone is still a state, and a county is not mistaken for one.
    const bare = censusNote({ recordType: "census", residenceYearFrom: 1860, residenceYearTo: 1860, residencePlace: "Wisconsin" });
    expect(bare?.schedules.map((s) => s.collectionId)).toContain("1473181");
    expect(
      censusNote({ recordType: "census", residenceYearFrom: 1860, residenceYearTo: 1860, residencePlace: "Dodge County" }),
    ).toBeUndefined();
  });

  it("does not read a country-less place against a census of another country the search names", () => {
    const tbilisi = {
      recordType: "census",
      residenceYearFrom: 1850,
      residenceYearTo: 1850,
      residencePlace: "Tbilisi, Georgia",
    };
    expect(censusNote({ ...tbilisi, recordCountry: "Georgia" })).toBeUndefined();
    // With the country that matches, or none named, the state reading stands.
    expect(censusNote({ ...tbilisi, residencePlace: "Savannah, Georgia", recordCountry: "United States" })?.schedules[0].year).toBe(1850);
    expect(censusNote({ ...tbilisi, residencePlace: "Savannah, Georgia" })?.schedules[0].year).toBe(1850);
  });

  describe("reads the place a genealogist would, from the one-word list and the census table", () => {
    const census = (residencePlace: string, y: number, extra: Record<string, unknown> = {}) =>
      censusNote({ recordType: "census", residencePlace, residenceYearFrom: y, residenceYearTo: y, ...extra });
    const first = (residencePlace: string, y: number, extra: Record<string, unknown> = {}) => {
      const n = census(residencePlace, y, extra);
      return n?.schedules[0] ? `${n.schedules[0].census} ${n.schedules[0].year}` : null;
    };

    it("finds the country of a US place written without it, in every census year", () => {
      // 1900 on, the table covers the whole United States, so a state alone matched nothing before.
      expect(first("Milwaukee, Wisconsin", 1900)).toBe("United States 1900");
      expect(first("Brooklyn, Kings, New York", 1910)).toBe("United States 1910");
      expect(first("Chicago, Illinois", 1940)).toBe("United States 1940");
      expect(first("Dodge County, Wisconsin", 1860)).toBe("United States 1860");
      expect(first("Texas", 1910)).toBe("United States 1910");
      expect(first("Indian Territory", 1900)).toBe("United States 1900");
    });

    it("finds a state the list leaves out or lists for US records only", () => {
      expect(first("Androscoggin, Maine", 1900)).toBe("United States 1900");
      expect(first("Hill, Texas", 1900)).toBe("United States 1900");
    });

    it("reads Georgia as the lead ruled: the US state alone, the country with Tbilisi or Republic", () => {
      expect(first("Georgia", 1920)).toBe("United States 1920");
      expect(first("Savannah, Georgia", 1900)).toBe("United States 1900");
      expect(first("Georgia, Vermont", 1850)).toBe("United States 1850");
      expect(census("Tbilisi, Georgia", 1850)).toBeUndefined();
      expect(census("Tbilisi, Georgia", 1850, { recordCountry: "Georgia" })).toBeUndefined();
      expect(census("Republic of Georgia", 1850)).toBeUndefined();
      expect(census("Georgia Republic", 1850)).toBeUndefined();
    });

    it("does not let an English county name pull a US place to England", () => {
      expect(first("Essex, New York", 1850)).toBe("United States 1850");
      expect(first("Essex, New York", 1900)).toBe("United States 1900");
      expect(first("Kent, Delaware", 1850)).toBe("United States 1850");
      expect(first("Middlesex, Massachusetts", 1910)).toBe("United States 1910");
      expect(first("Durham, North Carolina", 1900)).toBe("United States 1900");
      expect(first("Cumberland, Maine", 1850)).toBe("United States 1850");
      expect(first("Victoria, Texas", 1880)).toBe("United States 1880");
      expect(first("Washington, Pennsylvania", 1850)).toBe("United States 1850");
      expect(first("Ontario, New York", 1900)).toBe("United States 1900");
    });

    it("reads an English or Welsh county written without the country", () => {
      expect(first("Maidstone, Kent", 1881)).toBe("England and Wales 1881");
      expect(first("London, Middlesex", 1881)).toBe("England and Wales 1881");
      expect(first("Lancaster, Lancashire", 1881)).toBe("England and Wales 1881");
      expect(first("Birmingham, Warwickshire", 1901)).toBe("England and Wales 1901");
      expect(first("Montgomeryshire", 1881)).toBe("England and Wales 1881");
    });

    it("reads a first-level division of another country", () => {
      expect(first("London, Ontario", 1881)).toBe("Canada 1881");
      expect(first("Parácuaro, Michoacán", 1930)).toBe("Mexico 1930");
      expect(first("Hordaland", 1801)).toBe("Norway 1801");
    });

    it("takes the search's country as part of a place that does not name it", () => {
      expect(first("Kent", 1900, { recordCountry: "United States" })).toBe("United States 1900");
      expect(first("Kent", 1881)).toBe("England and Wales 1881");
      expect(first("Kent, England", 1881, { recordCountry: "England" })).toBe("England and Wales 1881");
    });

    it("leaves a bare town alone: it could be anywhere", () => {
      expect(census("Birmingham", 1901)).toBeUndefined();
    });

    it("lists the years the table holds for a country searched in a year it lacks", () => {
      const canada = censusNote({ recordType: "census", recordCountry: "Canada", residenceYearFrom: 1931, residenceYearTo: 1931 });
      expect(canada?.schedules).toEqual([]);
      expect(canada?.indexedYears).toContain(1881);
      const ohio = census("Ohio", 1890);
      expect(ohio?.schedules).toEqual([]);
      expect(ohio?.fragmentYears).toEqual([1890]);
    });
  });

  it("gives the census a pinned collection belongs to, with no year or place", () => {
    const note = censusNote({ collectionId: "1401638", surname: "Flynn" } as never);
    expect(note?.schedules).toEqual([expect.objectContaining({ year: 1850, census: "United States" })]);
  });

  it("stays silent for a collection that is not a census, a place the table never covers, and no years", () => {
    expect(censusNote({ collectionId: "5000012", recordCountry: "Luxembourg" })).toBeUndefined();
    expect(
      censusNote({ recordType: "census", residenceYearFrom: 1850, residenceYearTo: 1850, residencePlace: "Atlantis" }),
    ).toBeUndefined();
    expect(censusNote({ recordType: "census", residencePlace: PA_1850.residencePlace })).toBeUndefined();
    expect(censusNote({ recordType: "census", residenceYearFrom: 1850, residenceYearTo: 1850 })).toBeUndefined();
  });

  it("ignores a reversed range and non-integer years", () => {
    expect(censusNote({ ...PA_1850, residenceYearFrom: 1860, residenceYearTo: 1850 })).toBeUndefined();
    expect(censusNote({ ...PA_1850, residenceYearFrom: "1850", residenceYearTo: "1850" })).toBeUndefined();
    expect(censusNote({ ...PA_1850, residenceYearFrom: Number.NaN, residenceYearTo: 1850 })).toBeUndefined();
  });

  it("caps a wide range", () => {
    const note = censusNote({
      recordType: "census",
      residenceYearFrom: 1790,
      residenceYearTo: 1950,
      residencePlace: "Pennsylvania, United States",
    });
    expect(note?.schedules).toHaveLength(MAX_CENSUS_SCHEDULES);
    expect(note?.schedules[0].year).toBe(1790);
  });
});
