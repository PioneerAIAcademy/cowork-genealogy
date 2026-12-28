import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LOCAL, localPrincipal } from "../../src/auth/principal.js";
import type { AppConfig } from "../../src/types/auth.js";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return { ...actual, resolveStandardPlace: vi.fn().mockResolvedValue(null) };
});

import {
  countyOf,
  diedWhereAndWhen,
  familyNamesIn,
  familySearchesFor,
  findSisterRecords,
  familySurnameTerm,
  parentSearches,
  personReadTool,
  readSisterSpouses,
  treeStopsEarly,
} from "../../src/tools/person-read.js";
import { getValidToken } from "../../src/auth/refresh.js";
import type { FSTreeResponse, PersonReadResult, TreePerson } from "../../src/types/person-read.js";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

beforeEach(() => {
  mockFetch.mockReset();
  vi.mocked(getValidToken).mockReset();
  vi.mocked(getValidToken).mockResolvedValue("test-token");
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Pure pieces ──────────────────────────────────────────────────────────

const SUBJECT = "SUBJ-001";
const DAD = "DAD-001";
const MUM = "MUM-001";

const tp = (id: string, given: string, surname: string, gender: "Male" | "Female"): TreePerson => ({
  id,
  gender,
  names: [{ given, surname }],
});

/** A subject christened and then lost: parents, and the given siblings. */
function stoppedEarly(siblings: TreePerson[], subjectSurname = "Engelsen"): PersonReadResult {
  const subject: TreePerson = {
    ...tp(SUBJECT, "Gunhild Margrethe", subjectSurname, "Female"),
    facts: [{ type: "Christening", standard_date: "18 Oct 1840" }, { type: "Death" }],
  };
  return {
    persons: [subject, tp(DAD, "Engle", "Olssen", "Male"), tp(MUM, "Marith", "Jacobsdr", "Female"), ...siblings],
    relationships: [subject, ...siblings].flatMap((p) => [
      { type: "ParentChild" as const, parent: DAD, child: p.id },
      { type: "ParentChild" as const, parent: MUM, child: p.id },
    ]),
    sources: [],
  };
}

describe("familySurnameTerm", () => {
  it("turns -sen/-son spellings of one name into a wildcard over both endings", () => {
    expect(familySurnameTerm(["Engelsen", "Engleson"])).toBe("Eng*s?n");
    expect(familySurnameTerm(["Larsen"])).toBe("Lar*s?n");
    expect(familySurnameTerm(["Andersson", "Anderson"])).toBe("And*s?n");
  });

  it("builds the wildcard from the letters before the ending, and needs three of them", () => {
    expect(familySurnameTerm(["Olsen", "Olson"])).toBe("Olsen");
    expect(familySurnameTerm(["Hansen", "Hanson"])).toBe("Han*s?n");
    expect(familySurnameTerm(["Engelsen", "Ensen"])).toBe("Engelsen");
  });

  it("quotes a surname of more than one word", () => {
    expect(familySurnameTerm(["de la Cruz"])).toBe('"de la Cruz"');
  });

  it("sends any other surname as its first spelling", () => {
    expect(familySurnameTerm(["Sloan", "Sloane"])).toBe("Sloan");
    expect(familySurnameTerm(["Engelsen", "Engel"])).toBe("Engelsen");
    expect(familySurnameTerm(["Ols"])).toBe("Ols");
    expect(familySurnameTerm([" ", ""])).toBe("");
  });
});

describe("treeStopsEarly", () => {
  it("is true for a subject with no spouse, no child and an undated death", () => {
    expect(treeStopsEarly(stoppedEarly([]))).toBe(true);
  });

  it("is false once the tree has a spouse, a child or a dated death or burial", () => {
    const withSpouse = stoppedEarly([]);
    withSpouse.relationships.push({ type: "Couple", person1: "HUSB-001", person2: SUBJECT });
    expect(treeStopsEarly(withSpouse)).toBe(false);

    const withChild = stoppedEarly([]);
    withChild.relationships.push({ type: "ParentChild", parent: SUBJECT, child: "KID-001" });
    expect(treeStopsEarly(withChild)).toBe(false);

    for (const type of ["Death", "Burial"]) {
      const dated = stoppedEarly([]);
      dated.persons[0].facts = [{ type, standard_date: "1910" }];
      expect(treeStopsEarly(dated)).toBe(false);
    }
  });

  it("is false for a living subject", () => {
    const living = stoppedEarly([]);
    living.persons[0].living = true;
    expect(treeStopsEarly(living)).toBe(false);
  });
});

describe("familySearchesFor", () => {
  const sister = tp("SIS-001", "Marith", "Engleson", "Female");
  const brother = tp("BRO-001", "Jacob", "Engleson", "Male");

  it("pairs the family's spellings with a sister's married surname, then with the given name", () => {
    const out = familySearchesFor(stoppedEarly([sister, brother]), [{ sister: "Marith", surname: "Holtan" }]);
    expect(out.map((s) => s.keywords)).toEqual(["+Eng*s?n +Holtan", "+Eng*s?n +Gunhild"]);
    expect(out.every((s) => s.tool === "fulltext_search")).toBe(true);
    expect(out[0].why).toContain("Marith's married surname");
  });

  it("counts a sibling surname as a spelling only when it shares the first three letters", () => {
    const halfSibling = tp("HALF-001", "Mary", "Snell", "Female");
    const out = familySearchesFor(stoppedEarly([halfSibling], "Sloan"), []);
    expect(out).toEqual([]);
  });

  it("offers no given-name search when every sibling spells the surname as the subject does", () => {
    const same = tp("SIS-002", "Anne", "Engelsen", "Female");
    expect(familySearchesFor(stoppedEarly([same]), [])).toEqual([]);
    expect(familySearchesFor(stoppedEarly([same]), [{ sister: "Anne", surname: "Holtan" }]).map((s) => s.keywords))
      .toEqual(["+Eng*s?n +Holtan"]);
  });

  it("skips a married surname that is the family's own, and repeats no search", () => {
    const out = familySearchesFor(stoppedEarly([sister]), [
      { sister: "Marith", surname: "Engleson" },
      { sister: "Marith", surname: "Holtan" },
      { sister: "Marith", surname: "Holtan" },
    ]);
    expect(out.map((s) => s.keywords)).toEqual(["+Eng*s?n +Holtan", "+Eng*s?n +Gunhild"]);
  });

  it("quotes a married surname of more than one word", () => {
    const out = familySearchesFor(stoppedEarly([sister]), [{ sister: "Marith", surname: "Van Dyke" }]);
    expect(out[0].keywords).toBe('+Eng*s?n +"Van Dyke"');
  });

  it("offers at most four searches", () => {
    const spouses = ["Holtan", "Berg", "Dahl", "Moe", "Lie"].map((surname) => ({ sister: "Marith", surname }));
    expect(familySearchesFor(stoppedEarly([sister]), spouses)).toHaveLength(4);
  });

  it("keeps the wide sister searches and adds a narrowed one where and after a dated sister died", () => {
    const out = familySearchesFor(stoppedEarly([sister]), [
      { sister: "Marith", surname: "Holtan", diedYear: 1899, diedRegion: "Ontario" },
      { sister: "Anne", surname: "Berg", diedYear: 1901 },
      { sister: "Kari", surname: "Dahl" },
    ]);
    expect(out.map((s) => s.keywords)).toEqual([
      "+Eng*s?n +Holtan", "+Eng*s?n +Berg", "+Eng*s?n +Dahl", "+Eng*s?n +Gunhild", "+Eng*s?n +Holtan", "+Eng*s?n +Berg",
    ]);
    for (const s of out.slice(0, 4)) {
      for (const k of ["place", "yearFrom", "yearTo", "count"]) expect(s).not.toHaveProperty(k);
    }
    expect(out[4]).toMatchObject({ keywords: "+Eng*s?n +Holtan", place: "Ontario", yearFrom: 1899, yearTo: 1909, count: 20 });
    expect(out[4].why).toContain("where and after Marith died in Ontario");
    expect(out[5]).toMatchObject({ keywords: "+Eng*s?n +Berg", yearFrom: 1901, yearTo: 1911, count: 20 });
    expect(out[5]).not.toHaveProperty("place");
  });

  it("never lets a narrowed search take a wide one's place, and adds at most two", () => {
    const spouses = ["Holtan", "Berg", "Dahl", "Moe", "Lie"].map((surname) => ({ sister: "Marith", surname, diedYear: 1900 }));
    const out = familySearchesFor(stoppedEarly([sister]), spouses);
    expect(out.filter((s) => s.yearFrom === undefined)).toHaveLength(4);
    expect(out.filter((s) => s.yearFrom !== undefined).map((s) => s.keywords)).toEqual(["+Eng*s?n +Holtan", "+Eng*s?n +Berg"]);
  });

  it("gives each sister her own narrowed search when two married men of one surname", () => {
    const out = familySearchesFor(stoppedEarly([sister]), [
      { sister: "Marith", surname: "Holtan", diedYear: 1899, diedRegion: "Ontario" },
      { sister: "Anne", surname: "Holtan", diedYear: 1905, diedRegion: "Wisconsin" },
      { sister: "Kari", surname: "Holtan", diedYear: 1899, diedRegion: "Ontario" },
    ]);
    expect(out.filter((s) => s.yearFrom !== undefined).map((s) => [s.place, s.yearFrom])).toEqual([["Ontario", 1899], ["Wisconsin", 1905]]);
  });

  it("quotes a region of more than one word, and claims no place or name the sister lacks", () => {
    const narrowed = (m: Parameters<typeof familySearchesFor>[1][number]) =>
      familySearchesFor(stoppedEarly([sister]), [m]).find((s) => s.yearFrom !== undefined)!;
    expect(narrowed({ sister: "Marith", surname: "Holtan", diedYear: 1899, diedRegion: "New York" }).place).toBe('"New York"');
    expect(narrowed({ sister: "Marith", surname: "Holtan", diedYear: 1899, diedRegion: "Ontario" }).place).toBe("Ontario");
    const placeless = narrowed({ sister: "Marith", surname: "Holtan", diedYear: 1899 });
    expect(placeless.why).toContain("narrowed to after Marith died,");
    const nameless = narrowed({ sister: "", surname: "Holtan", diedYear: 1899, diedRegion: "Ontario" });
    expect(nameless.why).toContain("where and after the sister died in Ontario");
  });
});

describe("diedWhereAndWhen", () => {
  const person = (facts: TreePerson["facts"]): TreePerson => ({ ...tp("SIS-009", "Elsa", "Holtan", "Female"), facts });

  it("takes the year, the part above the country and the county", () => {
    expect(diedWhereAndWhen(person([{ type: "Death", standard_date: "6 October 1899", standard_place: "Perth, Lanark, Ontario, Canada" }])))
      .toEqual({ diedYear: 1899, diedRegion: "Ontario", diedCounty: "Lanark" });
    expect(diedWhereAndWhen(person([{ type: "Death", standard_date: "1901", standard_place: "Kilbirnie, Ayrshire, Scotland, United Kingdom" }])))
      .toEqual({ diedYear: 1901, diedRegion: "Ayrshire", diedCounty: "Ayrshire" });
  });

  it("takes the country for a one-part place, and no region without a standardized place", () => {
    expect(diedWhereAndWhen(person([{ type: "Death", standard_date: "1899", standard_place: "Canada" }])))
      .toEqual({ diedYear: 1899, diedRegion: "Canada" });
    expect(diedWhereAndWhen(person([{ type: "Death", standard_date: "1899", place: "Perth, Ontario" }])))
      .toEqual({ diedYear: 1899 });
  });

  it("falls back to a dated burial, and gives nothing with no dated death or burial", () => {
    expect(diedWhereAndWhen(person([{ type: "Death" }, { type: "Burial", date: "1899", standard_place: "Ontario, Canada" }])))
      .toEqual({ diedYear: 1899, diedRegion: "Ontario" });
    expect(diedWhereAndWhen(person([{ type: "Death", standard_place: "Ontario, Canada" }]))).toEqual({});
    expect(diedWhereAndWhen(undefined)).toEqual({});
  });
});

describe("countyOf", () => {
  it("takes the part below the state, or below a UK country, and none from a shorter place", () => {
    expect(countyOf(["Perth", "Lanark", "Ontario", "Canada"])).toBe("Lanark");
    expect(countyOf(["Granite Falls", "Yellow Medicine", "Minnesota", "United States"])).toBe("Yellow Medicine");
    expect(countyOf(["Kilbirnie", "Ayrshire", "Scotland", "United Kingdom"])).toBe("Ayrshire");
    expect(countyOf(["Headingley", "Leeds", "Yorkshire", "England", "United Kingdom"])).toBe("Yorkshire");
    expect(countyOf(["Partick", "Glasgow", "Lanarkshire", "Scotland", "United Kingdom"])).toBe("Lanarkshire");
    expect(countyOf(["Manhattan", "New York", "New York", "United States"])).toBe("New York");
    expect(countyOf(["Lanark", "Ontario", "Canada"])).toBeUndefined();
    expect(countyOf(["Ayrshire", "Scotland", "United Kingdom"])).toBeUndefined();
    expect(countyOf(["Canada"])).toBeUndefined();
  });
});

describe("familyNamesIn", () => {
  const crawfords = (): PersonReadResult => {
    const subject: TreePerson = { ...tp(SUBJECT, "Mary", "Crawford", "Female"), facts: [{ type: "Christening", standard_date: "1824" }] };
    const siblings = [tp("SIS-002", "Elizabeth", "Crawford", "Female"), tp("BRO-002", "John", "Crawford", "Male")];
    return {
      persons: [subject, tp(DAD, "John", "Crawford", "Male"), tp(MUM, "Mary", "Ewing", "Female"), ...siblings],
      relationships: [subject, ...siblings].flatMap((p) => [
        { type: "ParentChild" as const, parent: DAD, child: p.id },
        { type: "ParentChild" as const, parent: MUM, child: p.id },
      ]),
      sources: [],
    };
  };
  const elizabeth = { sister: "Elizabeth", surname: "Halliday" };

  it("gives the sister first and the family names, when the record names her and another of the family", () => {
    expect(familyNamesIn(["Mary McKechnie", "Elizabeth Halliday", "John Crawford", "Thomas Brown"], crawfords(), elizabeth, ["Crawford"]))
      .toEqual(["Elizabeth Halliday", "John Crawford"]);
  });

  it("counts only a relative the tree has: a brother it lacks is not one", () => {
    expect(familyNamesIn(["Elizabeth Halliday", "Hugh Crawford"], crawfords(), elizabeth, ["Crawford"])).toEqual([]);
  });

  it("gives none without the sister, or with the sister alone", () => {
    expect(familyNamesIn(["John Crawford", "Mary Ewing"], crawfords(), elizabeth, ["Crawford"])).toEqual([]);
    expect(familyNamesIn(["Elizabeth Halliday", "Thomas Halliday"], crawfords(), elizabeth, ["Crawford"])).toEqual([]);
    expect(familyNamesIn(["Jane Halliday", "John Crawford"], crawfords(), elizabeth, ["Crawford"])).toEqual([]);
  });

  it("takes the sister under the family surname, and ignores case and accents", () => {
    expect(familyNamesIn(["Elizabeth Crawford", "mary éwing"], crawfords(), elizabeth, ["Crawford"]))
      .toEqual(["Elizabeth Crawford", "mary éwing"]);
  });

  const marith = { sister: "Marith", surname: "Holtan" };
  const engelsens = (): PersonReadResult => stoppedEarly([tp("SIS-001", "Marith", "Engleson", "Female")]);

  it("counts any spelling the family's wildcard takes, and only those", () => {
    const fam = ["Engelsen", "Engleson"];
    expect(familyNamesIn(["Marith Holtan", "Gunhild Engelson"], engelsens(), marith, fam, "Eng*s?n"))
      .toEqual(["Marith Holtan", "Gunhild Engelson"]);
    expect(familyNamesIn(["Marith Engelson", "Engle Olssen"], engelsens(), marith, fam, "Eng*s?n"))
      .toEqual(["Marith Engelson", "Engle Olssen"]);
    expect(familyNamesIn(["Marith Holtan", "Gunhild Engelson"], engelsens(), marith, fam)).toEqual([]);
    for (const other of ["Gunhild Engstrom", "Gunhild Olsen", "Gunhild Hansen"]) {
      expect(familyNamesIn(["Marith Holtan", other], engelsens(), marith, fam, "Eng*s?n")).toEqual([]);
    }
  });

  it("reads ø and æ as o and ae, so a lone initial is no match", () => {
    const fam = ["Engelsen", "Engleson"];
    expect(familyNamesIn(["Bjorg Holtan", "Engle Olssen"], engelsens(), { sister: "Bjørg", surname: "Holtan" }, fam))
      .toEqual(["Bjorg Holtan", "Engle Olssen"]);
    expect(familyNamesIn(["S. Holtan", "Engle Olssen"], engelsens(), { sister: "Sølvi", surname: "Holtan" }, fam)).toEqual([]);
    expect(familyNamesIn(["Sigrid S", "Engle Olssen"], engelsens(), { sister: "Sølvi", surname: "S" }, fam)).toEqual([]);
    expect(familyNamesIn(["Isil Holtan", "Engle Olssen"], engelsens(), { sister: "Işıl", surname: "Holtan" }, fam))
      .toEqual(["Isil Holtan", "Engle Olssen"]);
  });

  it("counts another sister under her married surname, but not a stranger of that surname", () => {
    const fam = ["Engelsen", "Engleson"];
    const sisters = [marith, { sister: "Kari", surname: "Berg" }];
    expect(familyNamesIn(["Marith Holtan", "Kari Berg"], engelsens(), marith, fam, "Eng*s?n", sisters))
      .toEqual(["Marith Holtan", "Kari Berg"]);
    expect(familyNamesIn(["Marith Holtan", "Anne Berg"], engelsens(), marith, fam, "Eng*s?n", sisters)).toEqual([]);
    expect(familyNamesIn(["Marith Holtan", "Ole Holtan"], engelsens(), marith, fam, "Eng*s?n", sisters)).toEqual([]);
    const twice = [{ ...marith, sisterId: "SIS-001" }, { sister: "Marith", surname: "Berg", sisterId: "SIS-001" }];
    expect(familyNamesIn(["Marith Holtan", "Marith Berg"], engelsens(), twice[0], fam, "Eng*s?n", twice)).toEqual([]);
    const annas = [{ sister: "Anna", surname: "Holtan", sisterId: "SIS-003" }, { sister: "Anna", surname: "Berg", sisterId: "SIS-004" }];
    expect(familyNamesIn(["Anna Holtan", "Anna Berg"], engelsens(), annas[0], fam, "Eng*s?n", annas)).toEqual(["Anna Holtan", "Anna Berg"]);
  });
});

describe("parentSearches", () => {
  /** A subject born in one country and last seen with parents who moved on. */
  function emigrant(opts: { born?: string; town?: string; dadSurname?: string; noYears?: boolean } = {}): PersonReadResult {
    const subject: TreePerson = {
      ...tp(SUBJECT, "James C", "Walker", "Male"),
      facts: opts.noYears
        ? [{ type: "Birth", standard_place: opts.born ?? "Scotland, United Kingdom" }]
        : [
            { type: "Birth", standard_date: "1888", standard_place: opts.born ?? "Scotland, United Kingdom" },
            { type: "Residence", standard_date: "31 Mar 1901", standard_place: "West Derby, Lancashire, England, United Kingdom" },
            { type: "Death" },
          ],
    };
    const later = { type: "Residence", standard_date: "1911", standard_place: opts.town ?? "Liverpool, Lancashire, England, United Kingdom" };
    return {
      persons: [
        subject,
        { ...tp(DAD, "William", opts.dadSurname ?? "Walker", "Male"), facts: [later] },
        { ...tp(MUM, "Agnes Arthur", "Smith", "Female"), facts: [later] },
      ],
      relationships: [
        { type: "ParentChild", parent: DAD, child: SUBJECT },
        { type: "ParentChild", parent: MUM, child: SUBJECT },
      ],
      sources: [],
    };
  }

  it("names each parent plainly, with the parents' latest town and the birth country", () => {
    const out = parentSearches(emigrant());
    expect(out.map((s) => s.keywords)).toEqual([
      '+"Agnes Walker" +Liverpool +Scotland',
      '+"William Walker" +Liverpool +Scotland',
    ]);
    expect(out[0]).toMatchObject({ tool: "fulltext_search", yearFrom: 1902, yearTo: 1961, count: 20 });
    expect(out[0].why).toContain("birth country");
    expect(out[0].why).toContain("run the mother's search even when the father's finds nothing");
  });

  it("leaves out the birth country when the town is in it", () => {
    const out = parentSearches(emigrant({ born: "Ohio, United States", town: "Toledo, Lucas, Ohio, United States" }));
    expect(out.map((s) => s.keywords)).toEqual(['+"Agnes Walker" +Toledo', '+"William Walker" +Toledo']);
    expect(out[0].why).not.toContain("birth country");
  });

  it("quotes a town of more than one word", () => {
    expect(parentSearches(emigrant({ town: "New York, New York, United States" }))[0].keywords)
      .toBe('+"Agnes Walker" +"New York" +Scotland');
  });

  it("gives a father of another surname no search, and a patronymic family none", () => {
    expect(parentSearches(emigrant({ dadSurname: "Smith" })).map((s) => s.keywords))
      .toEqual(['+"Agnes Walker" +Liverpool +Scotland']);
    const patronymic = emigrant({ dadSurname: "Olssen" });
    patronymic.persons[0].names = [{ given: "Gunhild", surname: "Engelsen" }];
    expect(parentSearches(patronymic)).toEqual([]);
  });

  it("puts the mother first, then the family's father, and skips a stepfather of another surname", () => {
    const tree = emigrant();
    tree.persons.splice(1, 0, { ...tp("STEP-001", "John", "Smith", "Male"), facts: [] });
    tree.relationships.push({ type: "ParentChild", parent: "STEP-001", child: SUBJECT });
    expect(parentSearches(tree).map((s) => s.keywords)).toEqual([
      '+"Agnes Walker" +Liverpool +Scotland',
      '+"William Walker" +Liverpool +Scotland',
    ]);
  });

  it("keeps the mother's search for an English -son surname with a stepfather of another surname", () => {
    const tree = emigrant({ dadSurname: "Brown" });
    for (const p of tree.persons) p.names = p.names.map((n) => ({ ...n, surname: n.surname === "Brown" ? "Brown" : "Wilson" }));
    expect(parentSearches(tree).map((s) => s.keywords)).toEqual(['+"Agnes Wilson" +Liverpool +Scotland']);
  });

  it("offers none when no residence is dated", () => {
    const undated = emigrant();
    for (const p of undated.persons) p.facts = (p.facts ?? []).filter((f) => f.type !== "Residence");
    expect(parentSearches(undated)).toEqual([]);
  });

  it("takes the city above a district, and the country only from standardized places", () => {
    expect(parentSearches(emigrant({ town: "Mossley Hill, Liverpool, Lancashire, England, United Kingdom" }))[0].keywords)
      .toBe('+"Agnes Walker" +Liverpool +Scotland');
    const unstandardized = emigrant();
    unstandardized.persons[0].facts = [{ type: "Birth", standard_date: "1888", place: "Dumbarton" }];
    expect(parentSearches(unstandardized)[0].keywords).toBe('+"Agnes Walker" +Liverpool');
  });

  it("takes the birth country from a christening when the birth has no place", () => {
    const tree = emigrant();
    tree.persons[0].facts = [
      { type: "Birth", standard_date: "1888" },
      { type: "Christening", standard_date: "1888", standard_place: "Bonhill, Dunbartonshire, Scotland, United Kingdom" },
    ];
    expect(parentSearches(tree)[0].keywords).toBe('+"Agnes Walker" +Liverpool +Scotland');
  });

  it("skips a parent with no given name, and gives no years when the subject has no dated fact", () => {
    const noName = emigrant();
    noName.persons[2].names = [{ given: "", surname: "Smith" }];
    expect(parentSearches(noName).map((s) => s.keywords)).toEqual(['+"William Walker" +Liverpool +Scotland']);
    const out = parentSearches(emigrant({ noYears: true }));
    expect(out[0].yearFrom).toBeUndefined();
    expect(out[0].yearTo).toBeUndefined();
    expect(out[0].count).toBe(20);
  });

  it("comes after the other family searches, which keep their cap of four", () => {
    const tree = emigrant();
    const spouses = ["Holtan", "Berg", "Dahl", "Moe", "Lie"].map((surname) => ({ sister: "Helen", surname }));
    const out = familySearchesFor(tree, spouses);
    expect(out).toHaveLength(6);
    expect(out.slice(4).map((s) => s.keywords)).toEqual([
      '+"Agnes Walker" +Liverpool +Scotland',
      '+"William Walker" +Liverpool +Scotland',
    ]);
  });
});

// ─── Through person_read ──────────────────────────────────────────────────

const SISTER = "SIS-001";
const HUSBAND = "HUSB-001";

const fsPerson = (id: string, given: string, surname: string, gender: "Male" | "Female") => ({
  id,
  living: false,
  gender: { type: `http://gedcomx.org/${gender}` },
  names: [{
    nameForms: [{
      fullText: `${given} ${surname}`,
      parts: [
        { type: "http://gedcomx.org/Given", value: given },
        { type: "http://gedcomx.org/Surname", value: surname },
      ],
    }],
  }],
  facts: [],
});

const capr = (child: string) => ({
  parent1: { resourceId: DAD },
  parent2: { resourceId: MUM },
  child: { resourceId: child },
});

function route(bodies: Record<string, FSTreeResponse>): void {
  mockFetch.mockImplementation((url: string) => {
    const u = String(url);
    if (!/\/tree\/persons\/[^/?]+(\?|$)/.test(u)) {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}), text: () => Promise.resolve("{}"), headers: new Headers() });
    }
    for (const [pid, body] of Object.entries(bodies)) {
      if (!u.includes(`/${pid}`)) continue;
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), headers: new Headers() });
    }
    return Promise.reject(new TypeError(`unrouted ${u}`));
  });
}

function family(subjectExtras: Partial<FSTreeResponse> = {}): Record<string, FSTreeResponse> {
  const parentBody: FSTreeResponse = {
    persons: [
      fsPerson(DAD, "Engle", "Olssen", "Male"),
      fsPerson(MUM, "Marith", "Jacobsdr", "Female"),
      fsPerson(SISTER, "Marith", "Engleson", "Female"),
      fsPerson(SUBJECT, "Gunhild", "Engelsen", "Female"),
    ],
    relationships: [],
    childAndParentsRelationships: [capr(SISTER), capr(SUBJECT)],
  };
  return {
    [SUBJECT]: {
      persons: [
        fsPerson(SUBJECT, "Gunhild", "Engelsen", "Female"),
        fsPerson(DAD, "Engle", "Olssen", "Male"),
        fsPerson(MUM, "Marith", "Jacobsdr", "Female"),
        ...(subjectExtras.persons ?? []),
      ],
      relationships: subjectExtras.relationships ?? [],
      childAndParentsRelationships: [capr(SUBJECT)],
    },
    [DAD]: parentBody,
    [MUM]: parentBody,
    [SISTER]: {
      persons: [fsPerson(SISTER, "Marith", "Engleson", "Female"), fsPerson(HUSBAND, "Ole", "Holtan", "Male")],
      relationships: [{
        type: "http://gedcomx.org/Couple",
        person1: { resourceId: HUSBAND },
        person2: { resourceId: SISTER },
      }],
      childAndParentsRelationships: [],
    },
  };
}

const sisterReads = (): string[] =>
  mockFetch.mock.calls.map((c) => String(c[0])).filter((u) => u.includes(`/tree/persons/${SISTER}`));

describe("person_read familySearches", () => {
  it("reads the sister and returns the family searches for a subject the tree lost", async () => {
    route(family());
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.familySearches?.map((s) => s.keywords)).toEqual(["+Eng*s?n +Holtan", "+Eng*s?n +Gunhild"]);
    expect(sisterReads()).toHaveLength(1);
  });

  it("gives the sister search her death's place and years, from the same sister read", async () => {
    const bodies = family();
    bodies[SISTER].persons![0] = {
      ...fsPerson(SISTER, "Marith", "Engleson", "Female"),
      facts: [{
        type: "http://gedcomx.org/Death",
        date: { original: "6 October 1899", normalized: [{ lang: "en", value: "6 October 1899" }] },
        place: { original: "Perth, Ontario", normalized: [{ lang: "en", value: "Perth, Lanark, Ontario, Canada" }] },
      }],
    } as never;
    route(bodies);
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.familySearches?.[0]).toEqual(expect.objectContaining({ keywords: "+Eng*s?n +Holtan" }));
    expect(out.familySearches?.[0]).not.toHaveProperty("place");
    expect(out.familySearches?.find((s) => s.yearFrom !== undefined && s.keywords === "+Eng*s?n +Holtan")).toMatchObject({
      place: "Ontario", yearFrom: 1899, yearTo: 1909, count: 20,
    });
    expect(sisterReads()).toHaveLength(1);
  });

  const diedInLanark = (): Record<string, FSTreeResponse> => {
    const bodies = family();
    bodies[SISTER].persons![0] = {
      ...fsPerson(SISTER, "Marith", "Engleson", "Female"),
      facts: [{
        type: "http://gedcomx.org/Death",
        date: { original: "6 October 1899", normalized: [{ lang: "en", value: "6 October 1899" }] },
        place: { original: "Perth, Ontario", normalized: [{ lang: "en", value: "Perth, Lanark, Ontario, Canada" }] },
      }],
    } as never;
    return bodies;
  };
  const fulltextCalls = (): string[] =>
    mockFetch.mock.calls.map((c) => String(c[0])).filter((u) => u.includes("/search/fulltext/"));
  const withFulltext = (answer: () => Promise<unknown>): void => {
    const routed = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation((url: string) =>
      String(url).includes("/search/fulltext/") ? answer() : routed(url));
  };
  const entry = (id: string, names: string[]) => ({
    id,
    content: { title: "Lanark, Ontario, Canada Probate", recordDate: "1899", entities: names.map((value) => ({ type: "NAME", value })) },
  });

  it("runs the sister search in the county where she died, and keeps only records naming her and another of the family", async () => {
    route(diedInLanark());
    withFulltext(() => Promise.resolve({
      ok: true, status: 200, headers: new Headers(),
      json: () => Promise.resolve({
        results: 2,
        entries: [
          entry("3:1:AAAA-NOT", ["Marith Holtan", "Ole Holtan"]),
          entry("3:1:BBBB-YES", ["Marith Holtan", "Engle Olssen", "Gunhild Johnson"]),
        ],
      }),
    }));
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.familyRecords).toEqual([{
      id: "ark:/61903/3:1:BBBB-YES",
      title: "Lanark, Ontario, Canada Probate",
      recordDate: "1899",
      familyNames: ["Marith Holtan", "Engle Olssen"],
      keywords: "+Eng*s?n +Holtan",
      place: "+Lanark +Ontario",
      yearFrom: 1899,
      yearTo: 1909,
    }]);
    const sent = new URL(fulltextCalls()[0]);
    expect(sent.searchParams.get("q.recordPlace")).toBe("+Lanark +Ontario");
    expect(fulltextCalls()).toHaveLength(1);
    expect(out.familySearches?.map((s) => s.keywords)).toContain("+Eng*s?n +Holtan");
    expect(out.familySearches?.some((s) => s.keywords === "+Eng*s?n +Holtan" && s.yearFrom !== undefined)).toBe(false);
  });

  it("keeps the narrowed search on offer, and gives no records, when the county search fails", async () => {
    route(diedInLanark());
    withFulltext(() => Promise.reject(new TypeError("network down")));
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out).not.toHaveProperty("familyRecords");
    expect(out.persons[0].id).toBe(SUBJECT);
    expect(out.familySearches?.find((s) => s.keywords === "+Eng*s?n +Holtan" && s.yearFrom !== undefined))
      .toMatchObject({ place: "Ontario", yearFrom: 1899 });
  });

  it("searches the region alone when the tree gives her death no county", async () => {
    const bodies = diedInLanark();
    (bodies[SISTER].persons![0] as { facts: unknown[] }).facts = [{
      type: "http://gedcomx.org/Death",
      date: { original: "1899", normalized: [{ lang: "en", value: "1899" }] },
      place: { original: "Ontario", normalized: [{ lang: "en", value: "Ontario, Canada" }] },
    }];
    route(bodies);
    withFulltext(() => Promise.resolve({ ok: true, status: 200, headers: new Headers(), json: () => Promise.resolve({ results: 0, entries: [] }) }));
    await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(fulltextCalls()).toHaveLength(1);
    expect(new URL(fulltextCalls()[0]).searchParams.get("q.recordPlace")).toBe("+Ontario");
  });

  it("runs no search for a sister whose death has no year or no standardized place", async () => {
    route(family());
    await personReadTool({ personId: SUBJECT }, LOCAL);
    const bodies = diedInLanark();
    (bodies[SISTER].persons![0] as { facts: unknown[] }).facts = [{
      type: "http://gedcomx.org/Death",
      date: { original: "1899", normalized: [{ lang: "en", value: "1899" }] },
      place: { original: "Perth, Ontario" },
    }];
    route(bodies);
    await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(fulltextCalls()).toHaveLength(0);
  });

  const found = (entries: unknown[]) => () =>
    Promise.resolve({ ok: true, status: 200, headers: new Headers(), json: () => Promise.resolve({ results: entries.length, entries }) });
  const lost = () => stoppedEarly([tp(SISTER, "Marith", "Engleson", "Female")]);
  const dated = (surname: string) => ({ sister: "Marith", surname, diedYear: 1899, diedRegion: "Ontario", diedCounty: "Lanark" });

  it("sends count 20 on the sister search, and keeps at most five records in its order", async () => {
    route(diedInLanark());
    withFulltext(found([1, 2, 3, 4, 5, 6, 7].map((n) => entry(`3:1:R${n}`, ["Marith Holtan", "Engle Olssen"]))));
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(new URL(fulltextCalls()[0]).searchParams.get("count")).toBe("20");
    expect(out.familyRecords?.map((r) => r.id)).toEqual([1, 2, 3, 4, 5].map((n) => `ark:/61903/3:1:R${n}`));
  });

  it("runs at most two sister searches, one per married surname and place, none for a family surname", async () => {
    mockFetch.mockImplementation(found([]));
    const sisters = [dated("Holtan"), { ...dated("Holtan"), sister: "Anne" }, dated("Engelsen"), dated("Berg"), dated("Dahl")];
    await findSisterRecords(lost(), sisters, LOCAL, Date.now() + 10_000);
    expect(fulltextCalls().map((u) => new URL(u).searchParams.get("q.text"))).toEqual(["+Eng*s?n +Holtan", "+Eng*s?n +Berg"]);
  });

  it("sends no sister search once the deadline has passed, and gives up on one that outlives it", async () => {
    mockFetch.mockImplementation(found([]));
    expect(await findSisterRecords(lost(), [dated("Holtan")], LOCAL, Date.now() - 1)).toEqual([]);
    expect(fulltextCalls()).toHaveLength(0);
    mockFetch.mockImplementation(() => new Promise(() => {}));
    expect(await findSisterRecords(lost(), [dated("Holtan")], LOCAL, Date.now() + 50)).toEqual([]);
  }, 3_000);

  it("counts another of the family under a family spelling", () => {
    expect(familyNamesIn(["Marith Holtan", "Engle Engelsen"], lost(), { sister: "Marith", surname: "Holtan" }, ["Engelsen", "Engleson"]))
      .toEqual(["Marith Holtan", "Engle Engelsen"]);
  });

  it("does not count a sister married twice as another of the family", async () => {
    const bodies = diedInLanark();
    bodies[SISTER].persons!.push(fsPerson("HUSB-002", "Lars", "Berg", "Male") as never);
    bodies[SISTER].relationships!.push({ type: "http://gedcomx.org/Couple", person1: { resourceId: "HUSB-002" }, person2: { resourceId: SISTER } } as never);
    route(bodies);
    withFulltext(found([entry("3:1:SELF", ["Marith Holtan", "Marith Berg"])]));
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(fulltextCalls()).toHaveLength(2);
    expect(out).not.toHaveProperty("familyRecords");
  });

  it("passes the family's wildcard and the other sisters to the record filter", async () => {
    mockFetch.mockImplementation(found([
      entry("3:1:WILD", ["Marith Holtan", "Gunhild Engelson"]),
      entry("3:1:SIS", ["Marith Holtan", "Kari Berg"]),
      entry("3:1:NONE", ["Marith Holtan", "Anne Dahl"]),
    ]));
    const out = await findSisterRecords(lost(), [dated("Holtan"), { sister: "Kari", surname: "Berg" }], LOCAL, Date.now() + 10_000);
    expect(out.map((r) => r.id)).toEqual(["ark:/61903/3:1:WILD", "ark:/61903/3:1:SIS"]);
  });

  it("shares one search between sisters of one married surname and place, and keeps a record naming either", async () => {
    mockFetch.mockImplementation(found([entry("3:1:ANNE", ["Anne Holtan", "Engle Olssen"])]));
    const out = await findSisterRecords(lost(), [dated("Holtan"), { ...dated("Holtan"), sister: "Anne" }], LOCAL, Date.now() + 10_000);
    expect(fulltextCalls()).toHaveLength(1);
    expect(out.map((r) => r.familyNames)).toEqual([["Anne Holtan", "Engle Olssen"]]);
  });

  it("gives a sister with no given name no search", async () => {
    mockFetch.mockImplementation(found([]));
    await findSisterRecords(lost(), [{ ...dated("Dahl"), sister: "" }, dated("Holtan"), dated("Berg")], LOCAL, Date.now() + 10_000);
    expect(fulltextCalls().map((u) => new URL(u).searchParams.get("q.text"))).toEqual(["+Eng*s?n +Holtan", "+Eng*s?n +Berg"]);
  });

  it("keeps a sister's narrowed search when only another sister of that married surname found records", async () => {
    const bodies = diedInLanark();
    const ANNE = "SIS-002";
    const death = (year: string, std: string) => [{
      type: "http://gedcomx.org/Death",
      date: { original: year, normalized: [{ lang: "en", value: year }] },
      place: { original: std, normalized: [{ lang: "en", value: std }] },
    }];
    for (const pid of [DAD, MUM]) {
      bodies[pid].persons!.push(fsPerson(ANNE, "Anne", "Engleson", "Female") as never);
      bodies[pid].childAndParentsRelationships!.push(capr(ANNE) as never);
    }
    bodies[ANNE] = {
      persons: [{ ...fsPerson(ANNE, "Anne", "Engleson", "Female"), facts: death("1905", "Madison, Dane, Wisconsin, United States") } as never, fsPerson("HUSB-003", "Per", "Holtan", "Male")],
      relationships: [{ type: "http://gedcomx.org/Couple", person1: { resourceId: "HUSB-003" }, person2: { resourceId: ANNE } }],
      childAndParentsRelationships: [],
    };
    route(bodies);
    withFulltext(() => Promise.resolve({ ok: true, status: 200, headers: new Headers(), json: () => Promise.resolve({ results: 0, entries: [] }) }));
    const routed = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation((url: string) =>
      String(url).includes("/search/fulltext/") && String(url).includes("Wisconsin")
        ? found([entry("3:1:ANNE", ["Anne Holtan", "Engle Olssen"])])()
        : routed(url));
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.familyRecords?.map((r) => r.id)).toEqual(["ark:/61903/3:1:ANNE"]);
    const narrowed = out.familySearches?.filter((s) => s.yearFrom !== undefined).map((s) => [s.place, s.yearFrom]);
    expect(narrowed).toEqual([["Ontario", 1899]]);
  });

  it("makes no sister read and returns no field when the tree has the subject's spouse", async () => {
    route(family({
      persons: [fsPerson("HUSB-009", "Thorkil", "Johnsen", "Male")],
      relationships: [{
        type: "http://gedcomx.org/Couple",
        person1: { resourceId: "HUSB-009" },
        person2: { resourceId: SUBJECT },
      }],
    }));
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.familySearches).toBeUndefined();
    expect(sisterReads()).toHaveLength(0);
  });

  it("keeps the subject's answer when the sister read fails", async () => {
    const bodies = family();
    route(bodies);
    const routed = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation((url: string) =>
      String(url).includes(`/tree/persons/${SISTER}`)
        ? Promise.resolve({ ok: false, status: 403, json: () => Promise.reject(new Error("no body")), headers: new Headers() })
        : routed(url),
    );
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.persons[0].id).toBe(SUBJECT);
    expect(out.familySearches?.map((s) => s.keywords)).toEqual(["+Eng*s?n +Gunhild"]);
  });

  it("follows a merged sister to her surviving person", async () => {
    const bodies = family();
    const survivor = "SIS-777";
    bodies[survivor] = {
      persons: [fsPerson(survivor, "Marith", "Engleson", "Female"), fsPerson(HUSBAND, "Ole", "Holtan", "Male")],
      relationships: [{
        type: "http://gedcomx.org/Couple",
        person1: { resourceId: HUSBAND },
        person2: { resourceId: survivor },
      }],
      childAndParentsRelationships: [],
    };
    route(bodies);
    const routed = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation((url: string) =>
      String(url).includes(`/tree/persons/${SISTER}?`)
        ? Promise.resolve({
            ok: false,
            status: 301,
            json: () => Promise.reject(new Error("no body")),
            headers: new Headers({ location: `https://api.familysearch.org/platform/tree/persons/${survivor}` }),
          })
        : routed(url),
    );
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.familySearches?.map((s) => s.keywords)).toEqual(["+Eng*s?n +Holtan", "+Eng*s?n +Gunhild"]);
  });

  it("reads no sister once the shared deadline has passed", async () => {
    route(family());
    const full = stoppedEarly([tp(SISTER, "Marith", "Engleson", "Female")]);
    expect(await readSisterSpouses(full, LOCAL, Date.now() - 1)).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
    expect((await readSisterSpouses(full, LOCAL, Date.now() + 10_000)).map((m) => m.surname)).toEqual(["Holtan"]);
  });

  it("offers the parent searches for a lost subject whose sisters give no married surname", async () => {
    const fact = (type: string, date: string, place: string) => ({
      type: `http://gedcomx.org/${type}`,
      date: { original: date },
      place: { original: place },
    });
    const later = fact("Residence", "1911", "Liverpool, Lancashire, England, United Kingdom");
    route({
      [SUBJECT]: {
        persons: [
          { ...fsPerson(SUBJECT, "James C", "Walker", "Male"), facts: [fact("Birth", "1888", "Scotland, United Kingdom")] },
          { ...fsPerson(DAD, "William", "Walker", "Male"), facts: [later] },
          { ...fsPerson(MUM, "Agnes Arthur", "Walker", "Female"), facts: [later] },
        ],
        relationships: [],
        childAndParentsRelationships: [capr(SUBJECT)],
      },
      [DAD]: { persons: [], relationships: [], childAndParentsRelationships: [] },
      [MUM]: { persons: [], relationships: [], childAndParentsRelationships: [] },
    });
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(out.familySearches).toEqual([
      // The place lookup is mocked to standardize nothing, so no country term.
      expect.objectContaining({ keywords: '+"Agnes Walker" +Liverpool', yearFrom: 1889, yearTo: 1948, count: 20 }),
      expect.objectContaining({ keywords: '+"William Walker" +Liverpool', count: 20 }),
    ]);
  });

  it("never reads past a starting-tree fixture", async () => {
    const tree = stoppedEarly([tp(SISTER, "Marith", "Engleson", "Female")]);
    const out = await personReadTool(
      { personId: SUBJECT },
      localPrincipal({ treeFixture: tree } as AppConfig),
    );
    expect(out.persons[0].id).toBe(SUBJECT);
    expect(out.familySearches).toBeUndefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
