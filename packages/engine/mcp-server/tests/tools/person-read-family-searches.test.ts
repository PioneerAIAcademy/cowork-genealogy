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
  familySearchesFor,
  familySurnameTerm,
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
