import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return { ...actual, resolveStandardPlace: vi.fn().mockResolvedValue(null) };
});

import { LOCAL, bearerPrincipal, localPrincipal } from "../../src/auth/principal.js";
import type { AppConfig } from "../../src/types/auth.js";
import { personReadTool } from "../../src/tools/person-read.js";
import { personAncestorsTool, FIXTURE_NEEDS_PERSON_ID } from "../../src/tools/person-ancestors.js";
import { personWarningsTool } from "../../src/tools/person-warnings.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { TREE_FIXTURE_MALFORMED } from "../../src/utils/tree-fixture.js";
import { SESSION_TREE_URL } from "../../src/utils/session-tree.js";
import type { FSAncestryResponse } from "../../src/types/person-ancestors.js";

const mockedGetValidToken = vi.mocked(getValidToken);
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockRejectedValue(new Error("Family Tree must not be reached"));
  mockedGetValidToken.mockReset();
  mockedGetValidToken.mockResolvedValue("test-token");
});

afterEach(() => {
  vi.restoreAllMocks();
});

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../../..");
function startingTree(slug: string): unknown {
  const file = path.join(repoRoot, "eval/tests/e2e", slug, "starting-tree.gedcomx.json");
  return JSON.parse(readFileSync(file, "utf-8"));
}

const fixture = (tree: unknown) => localPrincipal({ treeFixture: tree } as AppConfig);

// Root R; parents F and M; a sibling S; a spouse W; a child C; grandparents GF/GM (F's).
// An outsider X shares no edge with R. Source s-fact is cited on F's birth fact only;
// s-x is cited by X; s-1 and s-2 are cited by nothing.
function family(): unknown {
  const person = (id: string, gender: string, given: string, extra: object = {}) => ({
    id,
    gender,
    living: false,
    names: [{ given, surname: "Doe", preferred: true }],
    facts: [{ type: "Birth", date: "1850", standard_date: "1850" }],
    ...extra,
  });
  return {
    persons: [
      person("R", "Male", "Root"),
      person("F", "Male", "Father", {
        facts: [{ type: "Birth", date: "1820", sources: [{ ref: "s-fact" }] }],
      }),
      person("M", "Female", "Mother"),
      person("S", "Female", "Sister"),
      person("W", "Female", "Wife"),
      person("C", "Male", "Child"),
      person("GF", "Male", "Grandfather"),
      person("GM", "Female", "Grandmother"),
      person("X", "Male", "Outsider", { sources: [{ ref: "s-x" }] }),
    ],
    relationships: [
      { id: "rel-f-r", type: "ParentChild", parent: "F", child: "R" },
      { id: "rel-m-r", type: "ParentChild", parent: "M", child: "R" },
      { id: "rel-f-s", type: "ParentChild", parent: "F", child: "S" },
      { id: "rel-m-s", type: "ParentChild", parent: "M", child: "S" },
      { id: "rel-fm", type: "Couple", person1: "F", person2: "M" },
      {
        id: "rel-rw",
        type: "Couple",
        person1: "R",
        person2: "W",
        facts: [{ type: "Marriage", date: "1875", standard_date: "1875" }],
      },
      { id: "rel-r-c", type: "ParentChild", parent: "R", child: "C" },
      { id: "rel-gf-f", type: "ParentChild", parent: "GF", child: "F" },
      { id: "rel-gm-f", type: "ParentChild", parent: "GM", child: "F" },
      { id: "rel-gfgm", type: "Couple", person1: "GF", person2: "GM" },
    ],
    sources: [
      { id: "s-1", title: "One", citation: "Cited nowhere one" },
      { id: "s-2", title: "Two", citation: "Cited nowhere two" },
      { id: "s-fact", title: "Fact source", citation: "On F's birth" },
      { id: "s-x", title: "Outsider's", citation: "X only" },
    ],
  };
}

describe("person_read in test-fixture mode", () => {
  it("answers from the fixture with no FamilySearch call", async () => {
    const r = await personReadTool({ personId: "R" }, fixture(family()));
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(r.persons[0].id).toBe("R");
    expect(r.persons.map((p) => p.id).sort()).toEqual(["C", "F", "M", "R", "S", "W"]);
  });

  it("gives the subject every source nothing in the tree cites", async () => {
    const r = await personReadTool({ personId: "R" }, fixture(family()));
    expect(r.persons[0].sources?.map((s) => s.ref)).toEqual(["s-1", "s-2"]);
    expect(r.sources.map((s) => s.id).sort()).toEqual(["s-1", "s-2"]);
  });

  it("answers the spriggs starting tree with all 10 of its sources", async () => {
    const tree = startingTree("spriggs-parents-1898") as { persons: { id: string }[]; sources: unknown[] };
    expect(tree.sources).toHaveLength(10);
    const r = await personReadTool({ personId: tree.persons[0].id }, fixture(tree));
    expect(mockFetch).not.toHaveBeenCalled();
    expect(r.sources).toHaveLength(10);
  });

  it("gives the tree's subject's sources to no one else", async () => {
    const tree = startingTree("spriggs-parents-1898") as { persons: { id: string }[] };
    for (const relative of tree.persons.slice(1)) {
      const r = await personReadTool({ personId: relative.id }, fixture(tree));
      expect(r.persons[0].id).toBe(relative.id);
      expect(r.sources).toEqual([]);
    }
    const father = await personReadTool({ personId: "F" }, fixture(family()));
    expect(father.persons[0].sources?.map((s) => s.ref)).toEqual(["s-fact"]);
  });

  it("moves a fact's refs onto the person holding it, and drops relationship ids", async () => {
    const r = await personReadTool({ personId: "F" }, fixture(family()));
    const father = r.persons[0];
    expect(father.id).toBe("F");
    expect(father.sources?.map((s) => s.ref)).toContain("s-fact");
    expect(JSON.stringify(father.facts)).not.toContain("s-fact");
    for (const rel of r.relationships) expect(rel).not.toHaveProperty("id");
  });

  it("answers a person the fixture does not hold as not found, with no FamilySearch call", async () => {
    await expect(personReadTool({ personId: "ZZZZ-ZZZ" }, fixture(family()))).rejects.toThrow(
      new RoutineAnswer("Person ZZZZ-ZZZ not found in the FamilySearch Family Tree."),
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses a fixture that is not a tree, naming the setting", async () => {
    await expect(personReadTool({ personId: "R" }, fixture({ persons: "no" }))).rejects.toThrow(
      TREE_FIXTURE_MALFORMED,
    );
    await expect(personReadTool({ personId: "R" }, fixture({ persons: [{ names: [] }] }))).rejects.toThrow(
      TREE_FIXTURE_MALFORMED,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("is ignored for a bearer principal: the live read runs", async () => {
    await expect(
      personReadTool({ personId: "R" }, bearerPrincipal("t", { treeFixture: family() } as AppConfig)),
    ).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalled();
  });
});

describe("person_warnings in test-fixture mode", () => {
  it("reads the subject from the fixture with no Family Tree call", async () => {
    const r = await personWarningsTool({ personId: "R" }, fixture(family()), {
      placeCoords: async () => null,
    });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(r).toBeDefined();
  });
});

describe("person_ancestors in test-fixture mode", () => {
  const numbers = (r: { persons: { id?: string; ascendancyNumber: string }[] }) =>
    Object.fromEntries(r.persons.map((p) => [p.id, p.ascendancyNumber]));

  it("numbers the pedigree with no FamilySearch call", async () => {
    const r = await personAncestorsTool({ personId: "R" }, fixture(family()));
    expect(mockFetch).not.toHaveBeenCalled();
    expect(numbers(r)).toEqual({ R: "1", W: "1-S", F: "2", M: "3", GF: "4", GM: "5" });
  });

  it("stops at the generations asked for", async () => {
    const r = await personAncestorsTool({ personId: "R", generations: 1 }, fixture(family()));
    expect(numbers(r)).toEqual({ R: "1", W: "1-S", F: "2", M: "3" });
  });

  it("carries facts only under personDetails, and Couples only under marriageDetails", async () => {
    const lean = await personAncestorsTool({ personId: "R" }, fixture(family()));
    expect(lean.persons.every((p) => p.facts === undefined)).toBe(true);
    expect(lean.relationships).toBeUndefined();
    const full = await personAncestorsTool(
      { personId: "R", personDetails: true, marriageDetails: true },
      fixture(family()),
    );
    expect(full.persons.find((p) => p.id === "F")?.facts?.[0]).toEqual({ type: "Birth", date: "1820" });
    const couples = (full.relationships ?? []).map((r) => [r.person1, r.person2].join("+")).sort();
    expect(couples).toEqual(["F+M", "GF+GM", "R+W"]);
    for (const rel of full.relationships ?? []) expect(rel).not.toHaveProperty("id");
  });

  it("answers a person the fixture does not hold as not found", async () => {
    await expect(personAncestorsTool({ personId: "ZZZZ-ZZZ" }, fixture(family()))).rejects.toThrow(
      new RoutineAnswer("Person ZZZZ-ZZZ not found in the FamilySearch Family Tree."),
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("asks for a personId rather than reading the signed-in user's tree person", async () => {
    await expect(personAncestorsTool({}, fixture(family()))).rejects.toThrow(FIXTURE_NEEDS_PERSON_ID);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("is ignored for a bearer principal: the live read runs", async () => {
    await expect(
      personAncestorsTool({ personId: "R" }, bearerPrincipal("t", { treeFixture: family() } as AppConfig)),
    ).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalled();
  });

  const tiny = (persons: [string, string][], relationships: object[]) => ({
    persons: persons.map(([id, gender]) => ({ id, gender, names: [{ given: id, surname: "Doe" }] })),
    relationships,
    sources: [],
  });
  const ancestors = async (tree: unknown, input: object = {}) =>
    numbers(await personAncestorsTool({ personId: "C", ...input }, fixture(tree)));

  it("never numbers a second parent of one gender in the other gender's slot", async () => {
    const twoFathers = tiny([["C", "Female"], ["F", "Male"], ["STEP", "Male"]], [
      { type: "ParentChild", parent: "F", child: "C", subtype: "Biological" },
      { type: "ParentChild", parent: "STEP", child: "C", subtype: "Step" },
    ]);
    expect(await ancestors(twoFathers)).toEqual({ C: "1", F: "2" });
    const twoMothers = tiny([["C", "Male"], ["M", "Female"], ["SM", "Female"]], [
      { type: "ParentChild", parent: "M", child: "C" },
      { type: "ParentChild", parent: "SM", child: "C", subtype: "Step" },
    ]);
    expect(await ancestors(twoMothers)).toEqual({ C: "1", M: "3" });
    const unknown = tiny([["C", "Male"], ["P", "Unknown"], ["F", "Male"]], [
      { type: "ParentChild", parent: "P", child: "C" },
      { type: "ParentChild", parent: "F", child: "C" },
    ]);
    expect(await ancestors(unknown)).toEqual({ C: "1", F: "2", P: "3" });
  });

  it("numbers a biological parent before a step parent listed first", async () => {
    const stepFirst = tiny([["C", "Male"], ["STEP", "Male"], ["F", "Male"], ["M", "Female"]], [
      { type: "ParentChild", parent: "STEP", child: "C", subtype: "Step" },
      { type: "ParentChild", parent: "F", child: "C", subtype: "Biological" },
      { type: "ParentChild", parent: "M", child: "C", subtype: "Biological" },
    ]);
    expect(await ancestors(stepFirst)).toEqual({ C: "1", F: "2", M: "3" });
  });

  const wives = (first: "W1" | "W2") =>
    tiny([["C", "Male"], ["W1", "Female"], ["W2", "Female"], ["W2F", "Male"], ["W2M", "Female"], ["W2GF", "Male"]], [
      ...(first === "W1" ? [{ type: "Couple", person1: "C", person2: "W1" }] : []),
      { type: "Couple", person1: "W2", person2: "C" },
      { type: "ParentChild", parent: "W2F", child: "W2" },
      { type: "ParentChild", parent: "W2M", child: "W2" },
      { type: "ParentChild", parent: "W2GF", child: "W2F" },
    ]);

  it("puts the spouse asked for at 1-S and numbers that spouse's line with the -S suffix", async () => {
    expect(await ancestors(wives("W1"), { spouse: "W2" })).toEqual({
      C: "1", W2: "1-S", W2F: "2-S", W2M: "3-S", W2GF: "4-S",
    });
    expect(await ancestors(wives("W2"), { spouse: "UNKNOWN" })).toEqual({
      C: "1", W2: "1-S", W2F: "2-S", W2M: "3-S", W2GF: "4-S",
    });
  });

  it("with no spouse asked for gives the first partner at 1-S and not that partner's line", async () => {
    expect(await ancestors(wives("W1"))).toEqual({ C: "1", W1: "1-S" });
    expect(await ancestors(wives("W2"))).toEqual({ C: "1", W2: "1-S" });
  });

  it("gives no 1-S for a spouse who is not a partner", async () => {
    expect(await ancestors(wives("W1"), { spouse: "W2F" })).toEqual({ C: "1" });
  });
});

// ─── Parity with the live shaping ───────────────────────────────────────────

const G = "http://gedcomx.org/";
// FamilySearch sends facts only under personDetails (person-ancestors-tool-spec.md, Input).
function liveBody(personDetails: boolean): FSAncestryResponse {
  const raw = (id: string, asc: string, given: string, gender: string) => ({
    id,
    living: false,
    gender: { type: G + gender },
    names: [
      {
        preferred: true,
        nameForms: [{ parts: [{ type: G + "Given", value: given }, { type: G + "Surname", value: "Doe" }] }],
      },
    ],
    ...(personDetails ? { facts: [{ type: G + "Birth", date: { original: "1850" } }] } : {}),
    display: { ascendancyNumber: asc },
  });
  const couple = (id: string, a: string, b: string) => ({
    id,
    type: G + "Couple",
    person1: { resource: `https://api.familysearch.org/platform/tree/persons/${a}`, resourceId: a },
    person2: { resource: `https://api.familysearch.org/platform/tree/persons/${b}`, resourceId: b },
    facts: [{ type: G + "Marriage", date: { original: "1875" } }],
  });
  return {
    persons: [
      raw("R", "1", "Root", "Male"),
      raw("W", "1-S", "Wife", "Female"),
      raw("F", "2", "Father", "Male"),
      raw("M", "3", "Mother", "Female"),
    ],
    relationships: [couple("rw", "R", "W"), couple("fm", "F", "M")],
  };
}
function sameTree(): unknown {
  const person = (id: string, gender: string, given: string) => ({
    id,
    gender,
    living: false,
    names: [{ given, surname: "Doe", preferred: true }],
    facts: [{ type: "Birth", date: "1850" }],
  });
  return {
    persons: [
      person("R", "Male", "Root"),
      person("W", "Female", "Wife"),
      person("F", "Male", "Father"),
      person("M", "Female", "Mother"),
    ],
    relationships: [
      { id: "a", type: "ParentChild", parent: "F", child: "R" },
      { id: "b", type: "ParentChild", parent: "M", child: "R" },
      { id: "c", type: "Couple", person1: "R", person2: "W", facts: [{ type: "Marriage", date: "1875" }] },
      { id: "d", type: "Couple", person1: "F", person2: "M", facts: [{ type: "Marriage", date: "1875" }] },
    ],
    sources: [],
  };
}

describe("person_ancestors fixture answers match the live tool's shape", () => {
  const keysById = (r: { persons: object[] }) =>
    Object.fromEntries(
      r.persons.map((p) => [(p as { id: string }).id, Object.keys(p).sort().join(",")]),
    );
  const relKeys = (r: { relationships?: object[] }) =>
    (r.relationships ?? []).map((x) => Object.keys(x).filter((k) => k !== "id").sort().join(",")).sort();

  for (const personDetails of [false, true]) {
    for (const marriageDetails of [false, true]) {
      it(`personDetails=${personDetails}, marriageDetails=${marriageDetails}`, async () => {
        const input = { personId: "R", generations: 1, personDetails, marriageDetails };
        mockFetch.mockReset();
        // The live call reads the person, selects Family Tree, then reads the ancestry.
        mockFetch.mockImplementation(async (url: string) => {
          if (url === SESSION_TREE_URL) {
            return { ok: true, status: 204, statusText: "", json: async () => ({}), headers: new Headers() };
          }
          if (url.includes("/platform/tree/persons/R")) {
            const body = { persons: [{ id: "R" }] };
            return { ok: true, status: 200, statusText: "", json: async () => body, text: async () => JSON.stringify(body), headers: new Headers() };
          }
          if (url.includes("/platform/tree/ancestry")) {
            return { ok: true, status: 200, json: () => Promise.resolve(liveBody(personDetails)), headers: new Headers() };
          }
          throw new Error(`unexpected ${url}`);
        });
        const live = await personAncestorsTool(input, LOCAL);
        const served = await personAncestorsTool(input, fixture(sameTree()));
        expect(keysById(served)).toEqual(keysById(live));
        expect(relKeys(served)).toEqual(relKeys(live));
        expect(Object.keys(served).sort()).toEqual(Object.keys(live).sort());
      });
    }
  }
});
