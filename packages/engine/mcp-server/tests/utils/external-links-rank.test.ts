import { describe, it, expect } from "vitest";
import {
  overlaps,
  rankExternalLinks,
  recordTypePattern,
  type RankRow,
} from "../../src/utils/external-links-rank.js";

const SEARCH = { startYear: 1861, endYear: 1865 };

// The _005 shape: a tax list ahead of GAR in the tool's own order.
const ROWS: RankRow[] = [
  { linkText: "Schuylkill County, Pennsylvania Records" },
  { linkText: "U.S. World War II Draft Registration Cards, 1942" },
  { linkText: "U.S. IRS Tax Assessment Lists, 1862-1918", startYear: 1862, endYear: 1918 },
  { linkText: "Pennsylvania Land Warrants, 1733-1987", startYear: 1733, endYear: 1987 },
  { linkText: "Pennsylvania War of 1812 Pensions, 1866-1879", startYear: 1866, endYear: 1879 },
  { linkText: "Pennsylvania Grand Army of the Republic Membership Records, 1865-1936", startYear: 1865, endYear: 1936 },
  { linkText: "Pennsylvania Civil War Muster Rolls, 1860-1869", startYear: 1860, endYear: 1869 },
];

function ranked(rows: RankRow[], recordType: unknown, years = SEARCH): string[] {
  return rankExternalLinks(rows, { recordType, ...years }).map((i) => rows[i].linkText);
}

describe("rankExternalLinks", () => {
  it("puts dated overlapping military rows first, GAR ahead of the tax list", () => {
    expect(ranked(ROWS, "military")).toEqual([
      "Pennsylvania Grand Army of the Republic Membership Records, 1865-1936",
      "Pennsylvania Civil War Muster Rolls, 1860-1869",
      "U.S. IRS Tax Assessment Lists, 1862-1918",
      "Pennsylvania Land Warrants, 1733-1987",
      "U.S. World War II Draft Registration Cards, 1942",
      "Schuylkill County, Pennsylvania Records",
      "Pennsylvania War of 1812 Pensions, 1866-1879",
    ]);
  });

  it("does not count Land Warrants as military (whole words only)", () => {
    expect(recordTypePattern("military")!.test("Pennsylvania Land Warrants, 1733-1987")).toBe(false);
    expect(recordTypePattern("military")!.test("Pennsylvania Grand Army of the Republic")).toBe(true);
  });

  it("matches on a row's upstream record types when its linkText names none", () => {
    const rows: RankRow[] = [
      { linkText: "Tax Lists", startYear: 1862, endYear: 1918 },
      { linkText: "Pennsylvania Card Files", startYear: 1775, endYear: 1916, recordTypes: ["Military"] },
    ];
    expect(ranked(rows, "military")).toEqual(["Pennsylvania Card Files", "Tax Lists"]);
  });

  it("ranks an undated military row after a dated non-military overlap", () => {
    const rows: RankRow[] = [
      { linkText: "Veterans' Service Records" },
      { linkText: "IRS Tax Lists", startYear: 1862, endYear: 1918 },
    ];
    expect(ranked(rows, "military")).toEqual(["IRS Tax Lists", "Veterans' Service Records"]);
  });

  it("ranks a dated row outside the years last, even when it matches", () => {
    const rows: RankRow[] = [
      { linkText: "War of 1812 Pensions", startYear: 1866, endYear: 1879 },
      { linkText: "Church Records" },
    ];
    expect(ranked(rows, "military")).toEqual(["Church Records", "War of 1812 Pensions"]);
  });

  it("is stable within a tier, so the tool's depth order survives", () => {
    const rows: RankRow[] = [
      { linkText: "Schuylkill Muster Rolls", startYear: 1861, endYear: 1865 },
      { linkText: "Pennsylvania Muster Rolls", startYear: 1861, endYear: 1865 },
    ];
    expect(ranked(rows, "military")).toEqual(["Schuylkill Muster Rolls", "Pennsylvania Muster Rolls"]);
  });

  it("accepts numeric-string years (the mock's fixture rows)", () => {
    const rows: RankRow[] = [
      { linkText: "Tax", startYear: "1862", endYear: "1918" },
      { linkText: "Muster Rolls", startYear: "1860", endYear: "1869" },
    ];
    expect(ranked(rows, "military")).toEqual(["Muster Rolls", "Tax"]);
  });

  it("matches the type case-insensitively and trims it", () => {
    expect(ranked(ROWS, "Military")).toEqual(ranked(ROWS, "military"));
    expect(ranked(ROWS, " MILITARY ")).toEqual(ranked(ROWS, "military"));
  });

  it.each([undefined, null, "", "census", "marriage", "constructor", "toString", 5, ["military"]])(
    "leaves the order unchanged for recordType %j",
    (recordType) => {
      expect(rankExternalLinks(ROWS, { recordType, ...SEARCH })).toEqual(ROWS.map((_, i) => i));
    },
  );

  it("treats an open year range as overlapping every dated row", () => {
    expect(ranked(ROWS, "military", {} as typeof SEARCH).slice(0, 3)).toEqual([
      "Pennsylvania War of 1812 Pensions, 1866-1879",
      "Pennsylvania Grand Army of the Republic Membership Records, 1865-1936",
      "Pennsylvania Civil War Muster Rolls, 1860-1869",
    ]);
  });
});

describe("overlaps", () => {
  it("reads undated, one-sided and open ranges", () => {
    expect(overlaps(null, null, 1861, 1865)).toBe(true);
    expect(overlaps(1865, null, 1861, 1865)).toBe(true);
    expect(overlaps(null, 1860, 1861, 1865)).toBe(false);
    expect(overlaps(1866, 1879, 1861, 1865)).toBe(false);
    expect(overlaps(1866, 1879)).toBe(true);
  });
});
