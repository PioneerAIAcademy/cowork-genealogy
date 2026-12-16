import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));
vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return { ...actual, resolveStandardPlace: vi.fn().mockResolvedValue(null) };
});

import { getValidToken } from "../../src/auth/refresh.js";
import { LOCAL, localPrincipal } from "../../src/auth/principal.js";
import { userTreeFindTool } from "../../src/tools/user-tree-find.js";
import { userTreeReadTool } from "../../src/tools/user-tree-read.js";
import { sourceAttachmentsTool } from "../../src/tools/source-attachments.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { changedPersonIds } from "../../src/utils/user-tree.js";
import { FAMILY_TREE as FAMILY_TREE_ID, SESSION_TREE_URL, withSessionLock, withSessionTree } from "../../src/utils/session-tree.js";
import { noteText, parseNote } from "../../src/utils/research-note.js";
import { TOOL_RESULT_CHAR_BUDGET } from "../../src/constants.js";
import {
  FAMILY_TREE,
  createFakeFamilySearch,
  type FakeFamilySearch,
  type FakeNote,
  type FakeOptions,
  type FakePerson,
} from "../helpers/fake-user-tree-fs.js";

const TREE = "9NMM-TREE";
const GROUP = { id: "9MMN-GRP", name: "AI Research", treeIds: [TREE] };
const GX = "http://gedcomx.org/";

const father: FakePerson = {
  id: "PJPP-FATH",
  tree: TREE,
  gender: "Male",
  familyTreeId: "KNDX-MKG",
  names: [
    { id: "n-pref", given: "Zzprobe Alpha", surname: "Aitestperson", preferred: true },
    { id: "n-alt", given: "Alpha", surname: "Aitestperson" },
  ],
  facts: [
    { id: "f-birth", type: "Birth", date: "3 Feb 1801", place: "Boston, Massachusetts" },
    { id: "f-death", type: "Death", date: "1870" },
    { id: "f-res", type: "Residence", date: "1850", place: "Boston, Massachusetts" },
    { id: "f-will", type: "data:,Will", date: "12 Mar 1869", value: "Left the farm to his son" },
  ],
  sources: [
    // Two tags by type, one by id, and one naming a fact that was deleted (probe: "a tag …
    // is left behind when the fact is deleted").
    {
      id: "r1",
      descriptionId: "SRC-CENSUS",
      tags: [{ resource: `${GX}Name` }, { resource: `${GX}Birth` }, { conclusionId: "f-res" }, { conclusionId: "f-gone" }],
    },
    { id: "r2", descriptionId: "SRC-WILL", tags: [{ conclusionId: "f-will" }] },
    { id: "r3", descriptionId: "SRC-LOOSE" },
    { id: "r4", descriptionId: "SRC-ALT", tags: [{ conclusionId: "n-alt" }, { resource: `${GX}Gender` }] },
    { id: "r5", descriptionId: "SRC-GONE", tags: [{ conclusionId: "f-gone" }] },
  ],
};
const mother: FakePerson = {
  id: "PJPG-MOTH",
  tree: TREE,
  gender: "Female",
  names: [{ id: "m-name", given: "Zzprobe Beta", surname: "Aitestperson", preferred: true }],
  facts: [{ id: "m-birth", type: "Birth", date: "about 1805", place: "Salem, Massachusetts" }],
};
const child: FakePerson = {
  id: "PJPP-CHLD",
  tree: TREE,
  gender: "Male",
  names: [{ id: "c-name", given: "Zzprobe Gamma", surname: "Aitestperson", preferred: true }],
  facts: [
    { id: "c-birth", type: "Birth", date: "1830" },
    { id: "c-res", type: "Residence", date: "1860", place: "Ohio" },
  ],
};
/** A Family Tree person: a read by id answers for them under any selection. */
const familyTreeOnly: FakePerson = {
  id: "KWZZ-999",
  tree: FAMILY_TREE,
  gender: "Male",
  names: [{ id: "x-name", given: "Not", surname: "Saved", preferred: true }],
};
const linkedFamilyTreePerson: FakePerson = { ...familyTreeOnly, id: "KNDX-MKG", names: [{ id: "k", given: "Real", surname: "Person", preferred: true }] };

/** SRC-CENSUS's record: a description whose `about` is a record reads under its ARK. */
const CENSUS = "ark:/61903/1:1:QVS9-DHDB";
const DESCRIPTIONS = [
  { id: "SRC-CENSUS", title: "1850 census, Boston", citation: "Census citation", about: "https://www.familysearch.org/ark:/61903/1:1:QVS9-DHDB" },
  { id: "SRC-WILL", title: "Will, 1869", citation: "Will citation" },
  { id: "SRC-LOOSE", title: "A loose source" },
  { id: "SRC-ALT", title: "Alternate name source" },
  { id: "SRC-GONE", title: "Cites only a deleted fact" },
  { id: "SRC-MARR", title: "Marriage record" },
];

function family(extra: FakeOptions = {}): FakeOptions {
  return {
    groups: [GROUP],
    persons: [father, mother, child, familyTreeOnly, linkedFamilyTreePerson],
    couples: [
      {
        id: "98PY-CPL",
        person1: father.id,
        person2: mother.id,
        facts: [{ id: "cf-marr", type: "Marriage", date: "1828" }],
        sources: [{ id: "cr1", descriptionId: "SRC-MARR", tags: [{ conclusionId: "cf-marr" }] }],
      },
    ],
    caprs: [{ id: "SGPX-CAPR", child: child.id, parent1: father.id, parent2: mother.id }],
    descriptions: DESCRIPTIONS,
    notes: {
      [father.id]: [
        { id: "note-1", subject: "Parents: candidates", text: "Two candidate fathers; Sigma ruled out." },
        { id: "note-2", subject: "Searches", text: "Boston births 1795-1805: nothing." },
      ],
    },
    ...extra,
  };
}

let fake: FakeFamilySearch;
function install(opts: FakeOptions): FakeFamilySearch {
  fake = createFakeFamilySearch(opts);
  vi.stubGlobal("fetch", vi.fn(fake.fetch));
  return fake;
}

beforeEach(() => {
  vi.mocked(getValidToken).mockReset();
  vi.mocked(getValidToken).mockResolvedValue("test-token");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("with no AI Research group", () => {
  it("user_tree_find answers treeExists: false and neither tool sends a POST", async () => {
    install({ persons: [familyTreeOnly] });
    expect(await userTreeFindTool({ name: "Saved" }, LOCAL)).toEqual({ rows: [], truncated: false, treeExists: false });
    await expect(userTreeReadTool({ personIds: ["KWZZ-999"] }, LOCAL)).rejects.toBeInstanceOf(RoutineAnswer);
    expect(fake.posts()).toEqual([]);
    expect(fake.sent("/platform/tree/persons")).toEqual([]);
  });

  it("finds no tree in a group of another name, or in one that has no tree", async () => {
    install({ groups: [{ id: "1", name: "AI Research probe", treeIds: [TREE] }, { id: "2", name: "AI Research" }] });
    expect((await userTreeFindTool({}, LOCAL)).treeExists).toBe(false);
  });
});

describe("user_tree_read", () => {
  it("reads nobody for a Family Tree id that no saved person is linked to", async () => {
    install(family());
    const read = userTreeReadTool({ personIds: ["KWZZ-999"] }, LOCAL);
    await expect(read).rejects.toBeInstanceOf(RoutineAnswer);
    await expect(read).rejects.toThrow(/KWZZ-999 is not in the researcher's AI Research tree/);
  });

  it("reads the saved person linked to a Family Tree id, and says so", async () => {
    install(family());
    const out = await userTreeReadTool({ personIds: ["kndx-mkg"] }, LOCAL);
    expect(out.persons[0].id).toBe(father.id);
    expect(out.persons[0].family_tree_id).toBe("KNDX-MKG");
    expect(out.notes).toContain(`KNDX-MKG is a Family Tree id; the saved person copied from it is ${father.id}.`);
  });

  it("reads the people it can and names the id it refused", async () => {
    install(family());
    const out = await userTreeReadTool({ personIds: [mother.id, "KWZZ-999"] }, LOCAL);
    expect(out.persons[0].id).toBe(mother.id);
    expect(out.notes?.some((n) => n.includes("Not read: KWZZ-999"))).toBe(true);
  });

  it("reads a saved person by id alone: no GET /platform/trees/{id}/persons and no bulk read", async () => {
    install(family());
    const out = await userTreeReadTool({ personIds: [father.id] }, LOCAL);
    expect(out.persons[0].id).toBe(father.id);
    expect(fake.sent(`/platform/trees/${TREE}/persons`)).toEqual([]);
    expect(fake.sent("?pids=")).toEqual([]);
    expect(fake.posts()).toEqual([]);
  });

  it("reads the people it can and names an id FamilySearch holds no person for", async () => {
    const other: FakePerson = { id: "POTH-111", tree: "OTHER-TREE", gender: "Female", names: [{ id: "o", given: "Other", surname: "Tree", preferred: true }] };
    install(family({ persons: [father, mother, child, familyTreeOnly, linkedFamilyTreePerson, other] }));
    const out = await userTreeReadTool({ personIds: [mother.id, "KZZZ-404", "POTH-111"] }, LOCAL);
    expect(out.persons[0].id).toBe(mother.id);
    expect(out.notes?.some((n) => /^Not read: Person KZZZ-404 not found/.test(n))).toBe(true);
    expect(out.notes?.some((n) => n.startsWith("Not read: POTH-111"))).toBe(true);
  });

  it("refuses one id FamilySearch holds no person for, naming it", async () => {
    install(family());
    const read = userTreeReadTool({ personIds: ["KZZZ-404"] }, LOCAL);
    await expect(read).rejects.toBeInstanceOf(RoutineAnswer);
    await expect(read).rejects.toThrow(/^Person KZZZ-404 not found/);
  });

  it("requests no memories and returns the id of every fact, name and note", async () => {
    install(family());
    const out = await userTreeReadTool({ personIds: [father.id] }, LOCAL);
    expect(fake.state.requests.filter((r) => /memories|portrait/.test(r.url))).toEqual([]);
    const p = out.persons[0];
    expect(p.names.map((n) => n.id)).toEqual(["n-pref", "n-alt"]);
    expect(p.facts?.map((f) => f.id).sort()).toEqual(["f-birth", "f-death", "f-res", "f-will"]);
    expect(p.notes).toEqual([
      { id: "note-1", title: "Parents: candidates", text: "Two candidate fathers; Sigma ruled out." },
      { id: "note-2", title: "Searches", text: "Boston births 1795-1805: nothing." },
    ]);
    expect(p.facts?.find((f) => f.id === "f-will")?.type).toBe("Will");
  });

  it("a note in the layout is read back as its fields", async () => {
    const text = [
      "Conclusion:",
      "Probably Omega Aitestperson's son: the will names him.",
      "",
      "Candidates:",
      "- Omega Aitestperson, b. abt 1770, Boston",
      "",
      "Searches:",
      "- Boston births 1795-1805, Alpha Aitestperson: nothing",
      "- Suffolk probate, Omega Aitestperson: will of 1830 names a son Alpha",
    ].join("\n");
    install(family({ notes: { [father.id]: [{ id: "note-3", subject: "Who were Alpha's parents?", text }] } }));
    const out = await userTreeReadTool({ personIds: [father.id] }, LOCAL);
    expect(out.persons[0].notes).toEqual([
      {
        id: "note-3",
        title: "Who were Alpha's parents?",
        conclusion: "Probably Omega Aitestperson's son: the will names him.",
        candidates: ["Omega Aitestperson, b. abt 1770, Boston"],
        searches: ["Boston births 1795-1805, Alpha Aitestperson: nothing", "Suffolk probate, Omega Aitestperson: will of 1830 names a son Alpha"],
      },
    ]);
  });

  it("puts a two-tag reference on both facts, an untagged one on the person, and ignores a tag whose fact is gone", async () => {
    install(family());
    const p = (await userTreeReadTool({ personIds: [father.id] }, LOCAL)).persons[0];
    const fact = (id: string) => p.facts?.find((f) => f.id === id);
    expect(fact("f-birth")?.sources).toEqual([{ ref: CENSUS }]);
    expect(fact("f-res")?.sources).toEqual([{ ref: CENSUS }]);
    expect(fact("f-will")?.sources).toEqual([{ ref: "SRC-WILL" }]);
    expect(fact("f-death")?.sources).toBeUndefined();
    expect(p.names[0].sources).toEqual([{ ref: CENSUS }]);
    expect(p.names[1].sources).toEqual([{ ref: "SRC-ALT" }]);
    // r3 has no tag; r5's only tag names a deleted fact: both are the person's own.
    expect(p.sources).toEqual([{ ref: "SRC-LOOSE" }, { ref: "SRC-GONE" }]);
  });

  it("two descriptions of one record on one person read as one source", async () => {
    const twice: FakePerson = {
      id: "PJPP-TWIC",
      tree: TREE,
      gender: "Male",
      names: [{ id: "tw-name", given: "Twice", surname: "Cited", preferred: true }],
      facts: [
        { id: "tw-birth", type: "Birth", date: "1801" },
        { id: "tw-res", type: "Residence", date: "1850" },
      ],
      sources: [
        { id: "tw-r1", descriptionId: "SRC-CENSUS", tags: [{ resource: `${GX}Birth` }] },
        { id: "tw-r2", descriptionId: "SRC-CENSUS-2", tags: [{ conclusionId: "tw-res" }] },
        { id: "tw-r3", descriptionId: "SRC-CENSUS-3" },
      ],
    };
    const again = (id: string) => ({ id, title: "The 1850 census again", about: "https://familysearch.org/ark:/61903/1:1:QVS9-DHDB" });
    install(family({ persons: [twice], descriptions: [...DESCRIPTIONS, again("SRC-CENSUS-2"), again("SRC-CENSUS-3")] }));
    const out = await userTreeReadTool({ personIds: [twice.id] }, LOCAL);
    const p = out.persons[0];
    expect(p.facts!.find((f) => f.id === "tw-birth")!.sources).toEqual([{ ref: CENSUS }]);
    expect(p.facts!.find((f) => f.id === "tw-res")!.sources).toEqual([{ ref: CENSUS }]);
    expect(p.sources).toBeUndefined();
    expect(out.sources.filter((x) => x.id === CENSUS)).toHaveLength(1);
    expect(out.sources.map((x) => x.id)).not.toContain("SRC-CENSUS-2");
  });

  it("gives relationships their FamilySearch ids and a couple's tags to its fact", async () => {
    install(family());
    const out = await userTreeReadTool({ personIds: [father.id] }, LOCAL);
    const couple = out.relationships.find((r) => r.type === "Couple");
    expect(couple?.id).toBe("98PY-CPL");
    expect(couple?.facts?.[0]).toMatchObject({ id: "cf-marr", type: "Marriage", sources: [{ ref: "SRC-MARR" }] });
    expect(couple?.sources).toBeUndefined();
    const pc = out.relationships.filter((r) => r.type === "ParentChild").map((r) => [r.id, r.parent, r.child]);
    expect(pc).toContainEqual([`SGPX-CAPR.${father.id}`, father.id, child.id]);
    expect(pc).toContainEqual([`SGPX-CAPR.${mother.id}`, mother.id, child.id]);
  });

  it("reads each alternate under its own type, in the stored order, and a tag by type names the vital alone", async () => {
    const twoBirths: FakePerson = {
      id: "PJPP-TWOB",
      tree: TREE,
      gender: "Female",
      names: [{ id: "tb-name", given: "Two", surname: "Births", preferred: true }],
      facts: [
        { id: "tb-alt", type: "data:,Birth%20(alternate)", date: "1806", place: "Salem, Massachusetts" },
        { id: "tb-death-alt", type: "data:,death%20(Alternate)", date: "1881" },
        { id: "tb-birth", type: "Birth", date: "about 1805" },
        { id: "tb-res", type: "Residence", date: "1850" },
        { id: "tb-death", type: "Death", date: "1880" },
      ],
      sources: [{ id: "tb-r", descriptionId: "SRC-CENSUS", tags: [{ resource: `${GX}Birth` }, { conclusionId: "tb-alt" }] }],
    };
    install(family({ persons: [twoBirths] }));
    const p = (await userTreeReadTool({ personIds: [twoBirths.id] }, LOCAL)).persons[0];
    expect(p.facts?.map((f) => [f.type, f.id])).toEqual([
      ["Birth (alternate)", "tb-alt"],
      ["Death (alternate)", "tb-death-alt"],
      ["Birth", "tb-birth"],
      ["Residence", "tb-res"],
      ["Death", "tb-death"],
    ]);
    const fact = (id: string) => p.facts!.find((f) => f.id === id)!;
    // The by-type Birth tag names tb-birth; the tag by id names the alternate.
    expect(fact("tb-birth").sources).toEqual([{ ref: CENSUS }]);
    expect(fact("tb-alt").sources).toEqual([{ ref: CENSUS }]);
    expect(fact("tb-death-alt").sources).toBeUndefined();
  });

  it("a by-type Birth tag never names a `Birth (alternate)`", async () => {
    const tagged: FakePerson = {
      id: "PJPP-TAGB",
      tree: TREE,
      gender: "Female",
      names: [{ id: "tg-name", given: "Tag", surname: "Births", preferred: true }],
      facts: [
        { id: "tg-alt", type: "data:,Birth%20(alternate)", date: "1806" },
        { id: "tg-birth", type: "Birth", date: "1805" },
      ],
      sources: [{ id: "tg-r", descriptionId: "SRC-CENSUS", tags: [{ resource: `${GX}Birth` }] }],
    };
    install(family({ persons: [tagged] }));
    const p = (await userTreeReadTool({ personIds: [tagged.id] }, LOCAL)).persons[0];
    expect(p.facts!.find((f) => f.id === "tg-birth")!.sources).toEqual([{ ref: CENSUS }]);
    expect(p.facts!.find((f) => f.id === "tg-alt")!.sources).toBeUndefined();
  });

  it("gives a tag by type left behind by a deleted main Birth to the person, not to the alternate", async () => {
    const onlyAlt: FakePerson = {
      id: "PJPP-ONLA",
      tree: TREE,
      gender: "Female",
      names: [{ id: "oa-name", given: "Only", surname: "Alternate", preferred: true }],
      facts: [{ id: "oa-alt", type: "data:,Birth%20(alternate)", date: "1806" }],
      sources: [
        { id: "oa-r1", descriptionId: "SRC-CENSUS", tags: [{ resource: `${GX}Birth` }] },
        { id: "oa-r2", descriptionId: "SRC-WILL", tags: [{ conclusionId: "oa-alt" }] },
      ],
    };
    install(family({ persons: [onlyAlt] }));
    const p = (await userTreeReadTool({ personIds: [onlyAlt.id] }, LOCAL)).persons[0];
    expect(p.facts).toEqual([{ id: "oa-alt", type: "Birth (alternate)", date: "1806", standard_date: "1806", sources: [{ ref: "SRC-WILL" }] }]);
    expect(p.sources).toEqual([{ ref: CENSUS }]);
  });

  it("lists the preferred name first, marked preferred: true only where there are several", async () => {
    const altFirst: FakePerson = {
      id: "PJPP-ALTN",
      tree: TREE,
      gender: "Male",
      names: [
        { id: "an-alt", given: "Jack", surname: "Doe" },
        { id: "an-pref", given: "John", surname: "Doe", preferred: true },
      ],
    };
    const oneName: FakePerson = { id: "PJPP-ONEN", tree: TREE, gender: "Female", names: [{ id: "on-pref", given: "Ann", surname: "Doe", preferred: true }] };
    install(family({ persons: [altFirst, oneName] }));
    const [p, q] = (await userTreeReadTool({ personIds: [altFirst.id, oneName.id] }, LOCAL)).persons;
    expect(p.names.map((n) => [n.id, n.preferred])).toEqual([["an-pref", true], ["an-alt", undefined]]);
    expect(q.names[0]).not.toHaveProperty("preferred");
  });

  it("reads each note on a couple as a fact of that couple", async () => {
    const base = family();
    install({
      ...base,
      notes: {
        ...base.notes,
        "98PY-CPL": [
          { id: "cn-eng", subject: "Engagement", text: "Date: 1827\nPlace: Salem\nStandard place: Salem, Essex, Massachusetts, United States\nAnnounced in church" },
          { id: "cn-web", subject: "Separation", text: "Lived apart after 1850, per the 1850 census." },
          { id: "cn-date", subject: "MarriageBanns", text: "Date: 3 May 1828" },
        ],
      },
    });
    const out = await userTreeReadTool({ personIds: [father.id] }, LOCAL);
    const couple = out.relationships.find((r) => r.type === "Couple");
    expect(couple?.facts).toEqual([
      expect.objectContaining({ id: "cf-marr", type: "Marriage", sources: [{ ref: "SRC-MARR" }] }),
      {
        id: "cn-eng",
        type: "Engagement",
        date: "1827",
        standard_date: "1827",
        place: "Salem",
        standard_place: "Salem, Essex, Massachusetts, United States",
        value: "Announced in church",
      },
      { id: "cn-web", type: "Separation", value: "Lived apart after 1850, per the 1850 census." },
      { id: "cn-date", type: "MarriageBanns", date: "3 May 1828", standard_date: "3 May 1828" },
    ]);
    expect(fake.sent("/couple-relationships/98PY-CPL/notes")).toHaveLength(1);
  });

  it("reads a couple's notes once, and a couple with none adds no fact", async () => {
    install(family());
    const out = await userTreeReadTool({ personIds: [father.id, mother.id] }, LOCAL);
    expect(out.relationships.find((r) => r.type === "Couple")?.facts?.map((f) => f.id)).toEqual(["cf-marr"]);
    expect(fake.sent("/couple-relationships/98PY-CPL/notes")).toHaveLength(1);
  });

  it("gives relatives names and vital facts only, and sources carry no citation unless asked", async () => {
    install(family());
    const out = await userTreeReadTool({ personIds: [father.id] }, LOCAL);
    const kid = out.persons.find((p) => p.id === child.id)!;
    expect(kid.facts?.map((f) => f.type)).toEqual(["Birth"]);
    expect(kid.notes).toBeUndefined();
    expect(out.sources.find((s) => s.id === CENSUS)).toEqual({
      id: CENSUS,
      title: "1850 census, Boston",
      url: "https://www.familysearch.org/ark:/61903/1:1:QVS9-DHDB",
    });
    const cited = await userTreeReadTool({ personIds: [father.id], includeCitations: true }, LOCAL);
    expect(cited.sources.find((s) => s.id === CENSUS)?.citation).toBe("Census citation");
  });

  it("gives a relative's alternate vitals too, whatever their capitalization", async () => {
    const kid: FakePerson = { ...child, facts: [...child.facts!, { id: "c-dalt", type: "data:,death%20(alternate)", date: "1890" }] };
    install(family({ persons: [father, mother, kid] }));
    const out = await userTreeReadTool({ personIds: [father.id] }, LOCAL);
    expect(out.persons.find((p) => p.id === child.id)!.facts?.map((f) => [f.id, f.type])).toEqual([
      ["c-birth", "Birth"],
      ["c-dalt", "Death (alternate)"],
    ]);
  });

  it("refuses a bad personIds before reading anything", async () => {
    install(family());
    await expect(userTreeReadTool({ personIds: [] }, LOCAL)).rejects.toThrow(/1 to 5/);
    await expect(userTreeReadTool({ personIds: ["A", "B", "C", "D", "E", "F"] }, LOCAL)).rejects.toThrow(/1 to 5/);
    await expect(userTreeReadTool({ personIds: [""] }, LOCAL)).rejects.toThrow(/non-empty/);
    expect(fake.state.requests).toEqual([]);
  });
});

describe("user_tree_find", () => {
  it("matches on any of a person's names, and lists parents and spouses with their names", async () => {
    install(family());
    const out = await userTreeFindTool({ name: "alpha aitestperson" }, LOCAL);
    expect(out).toMatchObject({ treeExists: true, truncated: false });
    expect(out.rows).toEqual([
      {
        id: father.id,
        name: "Zzprobe Alpha Aitestperson",
        gender: "Male",
        birth: "3 Feb 1801, Boston, Massachusetts",
        death: "1870",
        familyTreeId: "KNDX-MKG",
        parents: [],
        spouses: [{ id: mother.id, name: "Zzprobe Beta Aitestperson" }],
      },
    ]);
    const kid = (await userTreeFindTool({ name: "Gamma" }, LOCAL)).rows[0];
    expect(kid.parents).toEqual([
      { id: father.id, name: "Zzprobe Alpha Aitestperson" },
      { id: mother.id, name: "Zzprobe Beta Aitestperson" },
    ]);
  });

  it("finds by Family Tree id, birth year within 5, and place of any fact", async () => {
    install(family());
    const ids = async (input: Record<string, unknown>) => (await userTreeFindTool(input, LOCAL)).rows.map((r) => r.id);
    expect(await ids({ familyTreeId: "kndx-mkg" })).toEqual([father.id]);
    expect(await ids({ birthYear: 1806 })).toEqual([father.id, mother.id]);
    expect(await ids({ birthYear: 1807 })).toEqual([mother.id]);
    expect(await ids({ birthYear: 1835 })).toEqual([child.id]);
    expect(await ids({ place: "ohio" })).toEqual([child.id]);
    expect(await ids({ place: "Boston", name: "Gamma" })).toEqual([]);
  });

  it("reads only the tree's own people, with the tree selected, and selects Family Tree after", async () => {
    install(family());
    await userTreeFindTool({ name: "Aitestperson" }, LOCAL);
    const bulk = fake.sent("?pids=");
    expect(bulk).toHaveLength(1);
    expect(bulk[0].current).toBe(TREE);
    expect(bulk[0].url).not.toContain("KWZZ-999");
    expect(fake.state.current).toBe(FAMILY_TREE);
  });

  it("with no arguments returns the people changed most recently, newest first", async () => {
    const now = Date.now();
    install(
      family({
        changes: {
          [TREE]: [
            { updated: now - 200 * 86_400_000, person: child.id },
            { updated: now - 3_000, person: father.id },
            { updated: now - 2_000, person: mother.id },
            { updated: now - 1_000, person: "PJPP-GONE", removed: true },
          ],
        },
      }),
    );
    const out = await userTreeFindTool({}, LOCAL);
    expect(out.rows.map((r) => r.id)).toEqual([mother.id, father.id, child.id]);
    // A week back named too few people, so the list was read again from further back.
    expect(fake.sent("/changes").length).toBeGreaterThan(1);
  });

  it("with no arguments counts a relationship change for the people it joins", async () => {
    const now = Date.now();
    install(
      family({
        changes: {
          [TREE]: [
            { updated: now - 5_000, person: child.id },
            { updated: now - 2_000, couple: [father.id, mother.id], removed: true },
            { updated: now - 1_000, parents: { child: child.id, parent1: father.id } },
          ],
        },
      }),
    );
    const out = await userTreeFindTool({}, LOCAL);
    expect(out.rows.map((r) => r.id).sort()).toEqual([child.id, father.id, mother.id].sort());
    expect(out.rows[out.rows.length - 1].id).toBe(mother.id);
    expect(
      changedPersonIds({
        content: {
          gedcomx: {
            relationships: [{ person1: { resourceId: "H" }, person2: { resourceId: "W" } }],
            "child-and-parents-relationships": [{ child: { resourceId: "C" }, parent1: { resourceId: "F" }, parent2: { resourceId: "M" } }],
          },
        },
      }),
    ).toEqual(["H", "W", "C", "F", "M"]);
  });

  it("batches the bulk read at 200 ids and says when more than 25 match", async () => {
    const many: FakePerson[] = Array.from({ length: 230 }, (_, i) => ({
      id: `MANY-${String(i).padStart(4, "0")}`,
      tree: TREE,
      gender: "Female",
      names: [{ id: `nm-${i}`, given: "Many", surname: "Smith", preferred: true }],
    }));
    install({ groups: [GROUP], persons: many, listPageSize: 100 });
    const out = await userTreeFindTool({ name: "Smith" }, LOCAL);
    expect(out.rows).toHaveLength(25);
    expect(out.truncated).toBe(true);
    expect(fake.sent("/persons?start=")).toHaveLength(2);
    const bulk = fake.sent("?pids=");
    expect(bulk.map((r) => new URL(r.url).searchParams.get("pids")!.split(",").length)).toEqual([200, 30]);
  });

  it("refuses a birthYear that is not a whole year", async () => {
    install(family());
    await expect(userTreeFindTool({ birthYear: "1850" }, LOCAL)).rejects.toThrow(/whole year/);
  });
});

/** A note in the tools' layout whose stored text is `size` characters long. */
function layoutNote(id: string, title: string, size: number): FakeNote {
  const text = noteText({ conclusion: "C".repeat(size - "Conclusion:\n".length) });
  expect(text.length).toBe(size);
  return { id, subject: title, text };
}

const answerLength = (out: unknown) => JSON.stringify(out).length;

describe("user_tree_read's size limit", () => {
  it("returns people whole while they fit, and lists the rest in notRead", async () => {
    const two = (pid: string) => [layoutNote(`${pid}-a`, "A", 7_000), layoutNote(`${pid}-b`, "B", 7_000)];
    install(family({ notes: { [father.id]: two(father.id), [mother.id]: two(mother.id), [child.id]: two(child.id) } }));
    const out = await userTreeReadTool({ personIds: [father.id, mother.id, child.id] }, LOCAL);
    expect(out.persons.slice(0, 2).map((p) => p.id)).toEqual([father.id, mother.id]);
    expect(out.persons[0].notes?.map((n) => n.conclusion?.length)).toEqual([6_988, 6_988]);
    expect(out.persons[1].notes?.map((n) => n.conclusion?.length)).toEqual([6_988, 6_988]);
    expect(out.notRead).toEqual([child.id]);
    expect(out.warning).toBeUndefined();
    expect(answerLength(out)).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
  });

  it("returns one person over the limit for their facts whole, and lists the next in notRead", async () => {
    const facts = Array.from({ length: 45 }, (_, i) => ({ id: `f-big-${i}`, type: "Occupation", date: "1850", value: "x".repeat(1_000) }));
    const big: FakePerson = { ...father, facts, sources: [] };
    install(family({ persons: [big, mother, child, familyTreeOnly, linkedFamilyTreePerson], notes: {} }));
    const out = await userTreeReadTool({ personIds: [father.id, mother.id] }, LOCAL);
    expect(out.persons[0].id).toBe(father.id);
    expect(out.persons[0].facts).toHaveLength(45);
    expect(out.notRead).toEqual([mother.id]);
    expect(out.warning).toBeUndefined();
  });

  it("lists notes by title with no warning when the facts, not the notes, pass the limit", async () => {
    const facts = Array.from({ length: 45 }, (_, i) => ({ id: `f-big-${i}`, type: "Occupation", date: "1850", value: "x".repeat(1_000) }));
    const big: FakePerson = { ...father, facts, sources: [] };
    const small = { id: "note-s", subject: "Small", text: "Conclusion:\nShort." };
    install(family({ persons: [big, mother, child, familyTreeOnly, linkedFamilyTreePerson], notes: { [father.id]: [small] } }));
    const out = await userTreeReadTool({ personIds: [father.id] }, LOCAL);
    expect(out.persons[0].notes).toEqual([{ id: "note-s", title: "Small", characters: small.text.length }]);
    expect(out.warning).toBeUndefined();
  });

  // Five notes over the limit together, and one small note whose length counts
  // differently three ways: code points, UTF-16 units, and its re-rendered layout.
  const SMALL = "Conclusion:  \nBorn at sea \u{1F6A2} in 1801.";
  const bigNotes = (): FakeNote[] => [
    ...[1, 2, 3, 4, 5].map((i) => layoutNote(`note-${i}`, `Question ${i}`, 9_000)),
    { id: "note-6", subject: "Small", text: SMALL },
  ];

  it("lists the notes of a person over the limit by title, with characters, and warns", async () => {
    expect([...SMALL].length).not.toBe(SMALL.length);
    expect([...SMALL].length).not.toBe(noteText(parseNote(SMALL)!).length);
    install(family({ notes: { [father.id]: bigNotes() } }));
    const out = await userTreeReadTool({ personIds: [father.id] }, LOCAL);
    expect(out.persons[0].notes).toEqual([
      ...[1, 2, 3, 4, 5].map((i) => ({ id: `note-${i}`, title: `Question ${i}`, characters: 9_000 })),
      { id: "note-6", title: "Small", characters: [...SMALL].length },
    ]);
    const total = 45_000 + [...SMALL].length;
    expect(out.warning).toBe(
      `Zzprobe Alpha Aitestperson (${father.id}) has ${total.toLocaleString("en-US")} characters of notes, too many ` +
        "to return in full, so they are listed by title and noteIds reads up to 3 of them in full: tell the " +
        "researcher, and offer to shorten them.",
    );
    expect(out.warning).not.toMatch(/user_tree_note/);
    expect(answerLength(out)).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
    expect(fake.sent(`/platform/tree/persons/${father.id}/notes`)).toHaveLength(1);
  });

  it("noteIds returns the named note in full and the others by title", async () => {
    const notes = bigNotes();
    install(family({ notes: { [father.id]: notes } }));
    const out = await userTreeReadTool({ personIds: [father.id], noteIds: ["note-3"] }, LOCAL);
    const got = out.persons[0].notes!;
    expect(got.find((n) => n.id === "note-3")).toEqual({ id: "note-3", title: "Question 3", ...parseNote(notes[2].text) });
    expect(got.filter((n) => n.id !== "note-3").every((n) => n.characters !== undefined && n.conclusion === undefined && n.text === undefined)).toBe(true);
    expect(got).toHaveLength(6);
    expect(out.warning).toMatch(new RegExp(`\\(${father.id}\\) has`));
    expect(answerLength(out)).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
    expect(fake.sent(`/platform/tree/persons/${father.id}/notes`)).toHaveLength(1);
  });

  it("refuses noteIds with two people, and an id that is not that person's note", async () => {
    install(family());
    await expect(userTreeReadTool({ personIds: [father.id, mother.id], noteIds: ["note-1"] }, LOCAL)).rejects.toThrow(/noteIds/);
    await expect(userTreeReadTool({ personIds: [father.id], noteIds: [] }, LOCAL)).rejects.toThrow(/1 to 3/);
    await expect(userTreeReadTool({ personIds: [father.id], noteIds: ["a", "b", "c", "d"] }, LOCAL)).rejects.toThrow(/1 to 3/);
    expect(fake.state.requests).toEqual([]);
    const unknown = userTreeReadTool({ personIds: [father.id], noteIds: ["note-zz"] }, LOCAL);
    await expect(unknown).rejects.toBeInstanceOf(RoutineAnswer);
    await expect(unknown).rejects.toThrow(/note-zz/);
  });

  it("drops a Family Tree id's person and its copy note together when the final re-check removes them", async () => {
    // KNDX-MKG leads to the father; KWZZ-999 is a Family Tree person no one was copied
    // from, so it is refused with a note only after the father passed his measure.
    const refusedNote = JSON.stringify(
      "Not read: KWZZ-999, which is not in the researcher's AI Research tree and to which no saved person is linked.",
    ).length + 1;
    const withNote = (size: number) => family({ notes: { [mother.id]: [layoutNote("m-note", "Mother", size)] } });
    install(withNote(20_000));
    const base = answerLength(await userTreeReadTool({ personIds: [mother.id, "KNDX-MKG"] }, LOCAL));
    // L + `,"notRead":["KWZZ-999"]` fits; L + the refused note does not.
    const target = TOOL_RESULT_CHAR_BUDGET - 23 - Math.floor((refusedNote - 23) / 2);
    install(withNote(20_000 + target - base));
    expect(answerLength(await userTreeReadTool({ personIds: [mother.id, "KNDX-MKG"] }, LOCAL))).toBe(target);

    install(withNote(20_000 + target - base));
    const out = await userTreeReadTool({ personIds: [mother.id, "KNDX-MKG", "KWZZ-999"] }, LOCAL);
    expect(out.notRead).toEqual(["KNDX-MKG"]);
    expect(out.notes?.some((n) => n.startsWith("Not read: KWZZ-999"))).toBe(true);
    expect(out.notes?.some((n) => n.includes(`copied from it is ${father.id}`))).toBe(false);
    expect(out.persons[0].id).toBe(mother.id);
    // The father stays only as the mother's relative: no notes, vital facts only.
    const asRelative = out.persons.find((p) => p.id === father.id);
    expect(asRelative?.notes).toBeUndefined();
    expect(asRelative?.facts?.some((f) => f.type === "Residence")).toBe(false);
    expect(answerLength(out)).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
  });

  it("a later id of a person kept through a Family Tree id leaves with them when the re-check drops them", async () => {
    // KNDX-MKG keeps the father; his own id, asked after it, is that same person; then
    // KWZZ-999 is refused, and the re-check leaves the father out.
    const refusedNote = JSON.stringify(
      "Not read: KWZZ-999, which is not in the researcher's AI Research tree and to which no saved person is linked.",
    ).length + 1;
    const later = JSON.stringify({ notRead: [father.id, "KWZZ-999"] }).length - 1;
    const withNote = (size: number) => family({ notes: { [mother.id]: [layoutNote("m-note", "Mother", size)] } });
    install(withNote(20_000));
    const base = answerLength(await userTreeReadTool({ personIds: [mother.id, "KNDX-MKG"] }, LOCAL));
    const target = TOOL_RESULT_CHAR_BUDGET - later - Math.floor((refusedNote - later) / 2);
    install(withNote(20_000 + target - base));
    const out = await userTreeReadTool({ personIds: [mother.id, "KNDX-MKG", father.id, "KWZZ-999"] }, LOCAL);
    expect(out.notRead).toEqual(["KNDX-MKG", father.id]);
    expect(out.notes?.some((n) => n.startsWith("Not read: KWZZ-999"))).toBe(true);
    expect(answerLength(out)).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
  });
});

describe("the session's current tree", () => {
  it("a select that does not take sends the bulk read once, fails on its 204, and ends on Family Tree", async () => {
    install(family({ selectInstead: { when: TREE, selects: "SOME-OTHER" } }));
    await expect(userTreeFindTool({ name: "Alpha" }, LOCAL)).rejects.toThrow(/current tree changed during the read/);
    expect(fake.sent("?pids=")).toHaveLength(1);
    expect(fake.state.current).toBe(FAMILY_TREE);
  });

  it("fails, rather than answering nobody, when the selection moves during the bulk read", async () => {
    let moved = false;
    install(
      family({
        onRequest: (r) => {
          if (r.url.includes("?pids=") && !moved) {
            moved = true;
            fake.state.current = FAMILY_TREE;
          }
        },
      }),
    );
    await expect(userTreeFindTool({ name: "Alpha" }, LOCAL)).rejects.toThrow(/current tree changed during the read/);
    moved = false;
    await expect(userTreeReadTool({ personIds: ["KNDX-MKG"] }, LOCAL)).rejects.toThrow(/current tree changed during the read/);
    expect(fake.state.current).toBe(FAMILY_TREE);
  });

  it("a 204 for ids the tree has just listed is an error, and the selection is not read", async () => {
    install(family({ bulkStatus: 204 }));
    await expect(userTreeFindTool({ name: "Alpha" }, LOCAL)).rejects.toThrow(/current tree changed during the read/);
    expect(fake.sent("?pids=")).toHaveLength(1);
    expect(fake.sent(SESSION_TREE_URL).filter((r) => r.method === "GET")).toEqual([]);
    expect(fake.state.current).toBe(FAMILY_TREE);
  });

  it("selects Family Tree when the bulk read throws, whatever was selected before", async () => {
    install(family({ bulkStatus: 403 }));
    fake.state.current = "SOME-OTHER";
    await expect(userTreeFindTool({ name: "Alpha" }, LOCAL)).rejects.toThrow(/403/);
    expect(fake.sent("?pids=")).toHaveLength(1);
    expect(fake.state.current).toBe(FAMILY_TREE);
  });

  it("source_attachments called during a bulk read waits, and answers from Family Tree", async () => {
    const uri = "ark:/61903/1:1:TEST-0001";
    const key = "https://www.familysearch.org/ark:/61903/1:1:TEST-0001";
    const entry = (pid: string) => [{ persons: [{ entityId: pid, tags: [] }] }];
    let during: Promise<unknown> | undefined;
    install(
      family({
        attachments: { [FAMILY_TREE]: { [key]: entry("FT-PERSON") }, [TREE]: { [key]: entry("TREE-PERSON") } },
        onRequest: (r) => {
          if (r.url.includes("?pids=") && !during) during = sourceAttachmentsTool({ uris: [uri] }, LOCAL);
        },
      }),
    );
    await userTreeFindTool({ name: "Alpha" }, LOCAL);
    expect(await during).toEqual({ attachments: { [uri]: [{ personId: "FT-PERSON", tags: [] }] }, unattached: [] });
    const attach = fake.sent("links/sources/attachments");
    expect(attach.map((r) => r.current)).toEqual([FAMILY_TREE]);
  });

  it("a plain source_attachments runs beside a Family Tree read in progress", async () => {
    const uri = "ark:/61903/1:1:TEST-0001";
    const key = "https://www.familysearch.org/ark:/61903/1:1:TEST-0001";
    install(family({ attachments: { [FAMILY_TREE]: { [key]: [{ persons: [{ entityId: "FT-PERSON", tags: [] }] }] } } }));
    let release!: () => void;
    // tree_gaps' scan: a shared Family Tree turn, held until released.
    const scan = withSessionTree(LOCAL, FAMILY_TREE_ID, () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 5));
    let answered = false;
    const call = sourceAttachmentsTool({ uris: [uri] }, LOCAL).then((x) => ((answered = true), x));
    await new Promise((r) => setTimeout(r, 50));
    const whileScan = answered;
    release();
    await scan;
    expect(whileScan).toBe(true);
    expect((await call).attachments[uri]).toEqual([{ personId: "FT-PERSON", tags: [] }]);
  });

  it("user_tree_find answers truncated when its wait for the lock runs out, with no bulk read sent", async () => {
    const realNow = Date.now.bind(Date);
    let jump = 0;
    // The tree's person list is read, and then the clock passes the call's 40 s budget.
    install(family({ onRequest: (r) => { if (r.url.includes(`/platform/trees/${TREE}/persons`)) jump = 40_001; } }));
    let release!: () => void;
    // Another notebook read: an exclusive turn, held until released.
    const held = withSessionLock(LOCAL, () => new Promise<void>((r) => (release = r)));
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + jump);
    try {
      // Bounded, so a call that never stops waiting fails the test instead of hanging it.
      const out = await Promise.race([
        userTreeFindTool({ name: "Alpha" }, LOCAL),
        new Promise<string>((r) => setTimeout(() => r("still waiting"), 2_000)),
      ]);
      expect(out).toEqual({ rows: [], truncated: true, treeExists: true });
      expect(fake.sent("?pids=")).toEqual([]);
      expect(fake.sent(SESSION_TREE_URL)).toEqual([]);
    } finally {
      clock.mockRestore();
      release();
      await held;
    }
  });

  it("user_tree_read does not refuse a Family Tree id when the copy lookup's wait for the lock runs out", async () => {
    const realNow = Date.now.bind(Date);
    let jump = 0;
    // The tree's person list is read, and then the clock passes the call's 40 s budget.
    install(family({ onRequest: (r) => { if (r.url.includes(`/platform/trees/${TREE}/persons`)) jump = 40_001; } }));
    let release!: () => void;
    // Another notebook read: an exclusive turn, held until released.
    const held = withSessionLock(LOCAL, () => new Promise<void>((r) => (release = r)));
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + jump);
    try {
      // KNDX-MKG has a saved copy (the father): a lookup that never ran cannot say it has none.
      const out = await Promise.race([
        userTreeReadTool({ personIds: ["KNDX-MKG"] }, LOCAL).catch((e: Error) => e.message),
        new Promise<string>((r) => setTimeout(() => r("still waiting"), 2_000)),
      ]);
      expect(typeof out).toBe("object");
      const notes = (out as { notes?: string[] }).notes ?? [];
      expect(notes).toContain("Not read: KNDX-MKG, because the call ran out of time.");
      expect(notes.some((n) => n.includes("not in the researcher's AI Research tree"))).toBe(false);
      expect(fake.sent("?pids=")).toEqual([]);
    } finally {
      clock.mockRestore();
      release();
      await held;
    }
  });

  it("source_attachments with a treeId waits for a Family Tree read in progress", async () => {
    const uri = "ark:/61903/1:1:TEST-0001";
    const key = "https://www.familysearch.org/ark:/61903/1:1:TEST-0001";
    install(family({ attachments: { [TREE]: { [key]: [{ persons: [{ entityId: "TREE-PERSON", tags: [] }] }] } } }));
    let release!: () => void;
    // tree_gaps' scan: a shared Family Tree turn, held until released.
    const scan = withSessionTree(LOCAL, FAMILY_TREE_ID, () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 5));
    let answered = false;
    const call = sourceAttachmentsTool({ uris: [uri] }, LOCAL, { treeId: TREE }).then((x) => ((answered = true), x));
    await new Promise((r) => setTimeout(r, 50));
    const whileScan = answered;
    const selectedDuringScan = fake.sent(SESSION_TREE_URL).filter((r) => r.body?.treeId === TREE).length;
    release();
    await scan;
    expect(whileScan).toBe(false);
    expect(selectedDuringScan).toBe(0);
    expect((await call).attachments[uri]).toEqual([{ personId: "TREE-PERSON", tags: [] }]);
    expect(fake.state.current).toBe(FAMILY_TREE);
  });

  it("sourceAttachmentsTool with a treeId still returns, answering from that tree", async () => {
    const uri = "ark:/61903/1:1:TEST-0001";
    const key = "https://www.familysearch.org/ark:/61903/1:1:TEST-0001";
    install(family({ attachments: { [TREE]: { [key]: [{ persons: [{ entityId: "TREE-PERSON", tags: [] }] }] } } }));
    const out = await sourceAttachmentsTool({ uris: [uri] }, LOCAL, { treeId: TREE });
    expect(out.attachments[uri]).toEqual([{ personId: "TREE-PERSON", tags: [] }]);
    expect(fake.state.current).toBe(FAMILY_TREE);
  });
});

describe("in a lite e2e run (userTreeName, treeFixture)", () => {
  const RUN_TREE = "AI Research lite 0a1b2c3d lite-home-tree-x1";
  /** A starting tree that holds none of the saved people, and a Family Tree person
   *  under the linked id with a name live Family Tree does not have. */
  const startingTree = {
    persons: [
      {
        id: "KNDX-MKG",
        gender: "Male",
        living: false,
        names: [{ given: "Startingtree", surname: "Father", preferred: true }],
        facts: [],
      },
    ],
    relationships: [],
    sources: [],
  };
  const run = localPrincipal({ userTreeName: RUN_TREE, treeFixture: startingTree });

  it("finds only the run's own tree, not the researcher's AI Research tree", async () => {
    install(family({ groups: [GROUP] }));
    expect((await userTreeFindTool({ name: "Aitestperson" }, run)).treeExists).toBe(false);
    install(family({ groups: [{ ...GROUP, name: RUN_TREE }] }));
    const out = await userTreeFindTool({ name: "Aitestperson" }, run);
    expect(out.treeExists).toBe(true);
    expect(out.rows.map((r) => r.id)).toContain(father.id);
  });

  it("user_tree_read reads a saved person back from FamilySearch, not from the starting tree", async () => {
    install(family({ groups: [{ ...GROUP, name: RUN_TREE }] }));
    const out = await userTreeReadTool({ personIds: [mother.id] }, run);
    expect(out.persons[0].id).toBe(mother.id);
  });

  it("user_tree_read of a Family Tree id gives only the saved person linked to it", async () => {
    install(family({ groups: [{ ...GROUP, name: RUN_TREE }] }));
    const out = await userTreeReadTool({ personIds: ["KNDX-MKG"] }, run);
    expect(out.persons[0].id).toBe(father.id);
    expect(out.persons.map((p) => p.id)).not.toContain("KNDX-MKG");
    expect(JSON.stringify(out)).not.toContain("Startingtree");
    expect(out.notes).toContain(`KNDX-MKG is a Family Tree id; the saved person copied from it is ${father.id}.`);
  });
});
