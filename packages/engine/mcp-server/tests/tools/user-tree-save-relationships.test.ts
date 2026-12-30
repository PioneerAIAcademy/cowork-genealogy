import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));
vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return {
    ...actual,
    resolveStandardPlace: vi.fn().mockResolvedValue(null),
    standardPlaceToRepId: vi.fn().mockResolvedValue(null),
    repIdToStandardPlace: vi.fn().mockResolvedValue(null),
  };
});

import { getValidToken } from "../../src/auth/refresh.js";
import { LOCAL } from "../../src/auth/principal.js";
import { userTreeSaveTool } from "../../src/tools/user-tree-save.js";
import { userTreeReadTool } from "../../src/tools/user-tree-read.js";
import type { UserTreeSaveResult } from "../../src/types/user-tree.js";
import {
  FAMILY_TREE,
  createFakeFamilySearch,
  type FakeCapr,
  type FakeCouple,
  type FakeFamilySearch,
  type FakeOptions,
  type FakePerson,
  type FakeRequest,
} from "../helpers/fake-user-tree-fs.js";

const GX = "http://gedcomx.org/";
const TREE = "9NMM-TREE";
const GROUP = { id: "9MMN-GRP", name: "AI Research", treeIds: [TREE] };

const person = (id: string, gender: FakePerson["gender"], given: string, year: string, tree = TREE): FakePerson => ({
  id,
  tree,
  gender,
  living: false,
  names: [{ id: `${id}-n`, given, surname: "Relaitest", preferred: true }],
  facts: [
    { id: `${id}-b`, type: "Birth", date: year },
    { id: `${id}-d`, type: "Death", date: "1880" },
  ],
});
const F = "PFAT-001";
const M = "PMOT-001";
const C = "PCHI-001";
const NF = "PNFA-001";
const H2 = "PHUS-002";
const W2 = "PWIF-002";
const PEOPLE = (): FakePerson[] => [
  person(F, "Male", "Frank", "1800"),
  person(M, "Female", "Mary", "1805"),
  person(C, "Male", "Carl", "1830"),
  person(NF, "Male", "Ned", "1798"),
  person(H2, "Male", "Hal", "1810"),
  person(W2, "Female", "Wilma", "1812"),
  person("KWZZ-999", "Male", "Real", "1850", FAMILY_TREE),
  person("KWZZ-998", "Female", "Realia", "1852", FAMILY_TREE),
];
const DESCRIPTIONS = [
  { id: "SRC-A", title: "Source A" },
  { id: "SRC-B", title: "Source B" },
  { id: "SRC-C", title: "Source C" },
  { id: "SRC-R", title: "A record", about: "https://familysearch.org/ark:/61903/1:1:ABCD-123" },
];
const COUPLE_FM = (extra: Partial<FakeCouple> = {}): FakeCouple => ({
  id: "CPL-FM",
  person1: F,
  person2: M,
  facts: [{ id: "cf-m", type: "Marriage", date: "1828" }],
  ...extra,
});
const REC = (extra: Partial<FakeCapr> = {}): FakeCapr => ({ id: "REC-1", child: C, parent1: F, parent2: M, ...extra });
const MARKERS: Partial<FakeCapr> = {
  parent1Facts: [{ id: "mk-f", type: "BiologicalParent" }],
  parent2Facts: [{ id: "mk-m", type: "BiologicalParent" }],
};

let fake: FakeFamilySearch;
function install(opts: FakeOptions = {}): FakeFamilySearch {
  fake = createFakeFamilySearch({ groups: [GROUP], persons: PEOPLE(), descriptions: DESCRIPTIONS, ...opts });
  vi.stubGlobal("fetch", vi.fn(fake.fetch));
  return fake;
}

const save = (input: unknown): Promise<UserTreeSaveResult> => userTreeSaveTool(input as never, LOCAL);
const read = (pid: string) => userTreeReadTool({ personIds: [pid] }, LOCAL);
const pathOf = (r: FakeRequest) => new URL(r.url).pathname;
const writes = () => fake.state.requests.filter((r) => r.method !== "GET");
const onlyGets = () => writes().length === 0;
const relCreates = () => fake.state.requests.filter((r) => r.method === "POST" && pathOf(r) === "/platform/tree/relationships");
const at = (method: string, path: string | RegExp) =>
  fake.state.requests.filter((r) => r.method === method && (typeof path === "string" ? pathOf(r) === path : path.test(pathOf(r))));
const link = async (viewer: string, id: string) => (await read(viewer)).relationships.find((r) => r.id === id);
const capr = (id: string) => fake.state.caprs.find((c) => c.id === id)!;

beforeEach(() => {
  vi.mocked(getValidToken).mockReset();
  vi.mocked(getValidToken).mockResolvedValue("test-token");
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("user_tree_save relationships", () => {
  // ─── Named test 2 ──────────────────────────────────────────────────────────
  it("a change or removal naming a Family Tree relationship sends nothing and names user_tree_find", async () => {
    const ft = {
      couples: [{ id: "CPL-FT", person1: "KWZZ-999", person2: "KWZZ-998" }],
      caprs: [{ id: "REC-FT", child: "KWZZ-998", parent1: "KWZZ-999" }],
    };
    install(ft);
    await expect(save({ relationships: [{ id: "CPL-FT", facts: [{ type: "Marriage", date: "1870" }] }] })).rejects.toThrow(/Family Tree.*user_tree_find.*Nothing was sent/s);
    expect(onlyGets()).toBe(true);
    install(ft);
    await expect(save({ removeRelationshipIds: ["REC-FT.KWZZ-999"] })).rejects.toThrow(/Family Tree.*user_tree_find.*Nothing was sent/s);
    expect(onlyGets()).toBe(true);
  });

  // ─── Ruling 2 ──────────────────────────────────────────────────────────────
  it("a change entry naming another parent than its id's refuses the call with nothing sent", async () => {
    install({ caprs: [REC()] });
    await expect(save({ relationships: [{ id: `REC-1.${F}`, parent: NF, subtype: "Step" }] })).rejects.toThrow(/never replaced in place.*Nothing was sent/s);
    expect(onlyGets()).toBe(true);
  });

  it("a ParentChild id whose parent is in neither slot is refused", async () => {
    install({ caprs: [REC()] });
    await expect(save({ relationships: [{ id: `REC-1.${NF}`, subtype: "Step" }] })).rejects.toThrow(/not a relationship in .*user_tree_read/s);
    expect(onlyGets()).toBe(true);
  });

  // ─── Named test 3 + plan §9 extra (create sends only stored facts) ─────────
  it("a new couple's Engagement is one note, the create carries only its Marriage, and a change by the note's id posts to it", async () => {
    install();
    const out = await save({
      relationships: [{ type: "Couple", person1: H2, person2: W2, facts: [{ type: "Marriage", date: "1832" }, { type: "Engagement", date: "1831" }] }],
    });
    const create = relCreates();
    expect(create).toHaveLength(1);
    expect(create[0].body.relationships[0].facts.map((f: { type: string }) => f.type)).toEqual([`${GX}Marriage`]);
    const id = out.relationships![0].id!;
    const notes = at("POST", `/platform/tree/couple-relationships/${id}/notes`);
    expect(notes).toHaveLength(1);
    expect(notes[0].body.relationships[0].notes[0]).toEqual({ subject: "Engagement", text: "Date: 1831" });
    expect(out.relationships![0].facts?.map((f) => f.type).sort()).toEqual(["Engagement", "Marriage"]);

    install({ couples: [COUPLE_FM()], notes: { "CPL-FM": [{ id: "cn-1", subject: "Engagement", text: "Date: 1827" }] } });
    await save({ relationships: [{ id: "CPL-FM", facts: [{ id: "cn-1", date: "1826" }] }] });
    expect(at("POST", "/platform/tree/couple-relationships/CPL-FM/notes/cn-1")).toHaveLength(1);
    expect(at("POST", "/platform/tree/couple-relationships/CPL-FM")).toHaveLength(0);
    expect(fake.state.notes["CPL-FM"][0]).toEqual({ id: "cn-1", subject: "Engagement", text: "Date: 1826" });
  });

  // ─── Named test 4 ──────────────────────────────────────────────────────────
  it("a source on an Engagement is attached to the couple and named on the note's Sources line, and reads on the fact", async () => {
    install();
    const out = await save({
      relationships: [{ type: "Couple", person1: H2, person2: W2, facts: [{ type: "Engagement", date: "1831", sources: [{ ref: "SRC-A" }] }] }],
    });
    const id = out.relationships![0].id!;
    const attach = at("POST", `/platform/tree/couple-relationships/${id}/source-references`);
    expect(attach).toHaveLength(1);
    expect(attach[0].body.relationships[0].sources[0].tags).toEqual([]);
    expect(fake.state.notes[id][0].text).toBe("Date: 1831\nSources: SRC-A");
    const couple = (await read(H2)).relationships.find((r) => r.id === id)!;
    expect(couple.facts?.find((f) => f.type === "Engagement")?.sources).toEqual([{ ref: "SRC-A" }]);
    expect(couple.sources).toBeUndefined();
  });

  // ─── Named test 24 (M1: an empty note is stored) ───────────────────────────
  it("an Engagement with nothing in it is one note with text \"\", the rest of the save is sent, and it reads back with no fields", async () => {
    install();
    const out = await save({
      persons: [{ id: H2, facts: [{ type: "Residence", date: "1850", place: "Salem" }] }],
      relationships: [{ type: "Couple", person1: H2, person2: W2, facts: [{ type: "Engagement" }] }],
    });
    const id = out.relationships![0].id!;
    const notes = at("POST", `/platform/tree/couple-relationships/${id}/notes`);
    expect(notes.map((n) => n.body.relationships[0].notes[0])).toEqual([{ subject: "Engagement", text: "" }]);
    expect(out.notSent).toBeUndefined();
    expect(out.persons.find((p) => p.id === H2)?.facts?.map((f) => f.type)).toContain("Residence");
    const couple = (await read(H2)).relationships.find((r) => r.id === id)!;
    const eng = couple.facts!.find((f) => f.type === "Engagement")!;
    expect(eng).toEqual({ id: eng.id, type: "Engagement" });
  });

  // ─── R1 ────────────────────────────────────────────────────────────────────
  it("a couple's stored types are sent by their FamilySearch type, never as data:", async () => {
    install();
    await save({ relationships: [{ type: "Couple", person1: H2, person2: W2, facts: [{ type: "marriage", date: "1832" }, { type: "LivedTogether", date: "1833" }] }] });
    const types = relCreates()[0].body.relationships[0].facts.map((f: { type: string }) => f.type);
    expect(types).toEqual([`${GX}Marriage`, "http://familysearch.org/v1/LivedTogether"]);
    expect(fake.state.couples.at(-1)!.facts).toHaveLength(2);
  });

  // ─── Named test 22 ─────────────────────────────────────────────────────────
  it("a new couple of two people who already have one is not sent: notSent gives its id, and the rest is sent", async () => {
    install({ couples: [COUPLE_FM()] });
    const out = await save({
      persons: [{ id: F, facts: [{ type: "Residence", date: "1840", place: "Boston" }] }],
      relationships: [{ type: "Couple", person1: M, person2: F, facts: [{ type: "Marriage", date: "1828" }] }],
    });
    expect(relCreates()).toHaveLength(0);
    expect(out.notSent).toEqual([{ what: `the couple of ${M} and ${F}`, reason: "already in the tree as CPL-FM: send its facts and sources by that id" }]);
    expect(at("POST", `/platform/tree/persons/${F}`)).toHaveLength(1);
  });

  it("a new link the tree already holds is not sent: notSent gives its ParentChild id", async () => {
    install({ caprs: [REC()] });
    const out = await save({ relationships: [{ type: "ParentChild", parent: M, child: C }] });
    expect(onlyGets()).toBe(true);
    expect(out.notSent?.[0].reason).toBe(`already in the tree as REC-1.${M}: send its subtype and sources by that id`);
  });

  // ─── Named test 23c ────────────────────────────────────────────────────────
  it("a save adding a couple and a key source answers the couple's id and the source's id", async () => {
    install();
    const out = await save({
      sources: [{ key: "bible", title: "Family Bible" }],
      relationships: [{ type: "Couple", person1: H2, person2: W2, sources: [{ ref: "bible" }] }],
    });
    const made = fake.state.couples.at(-1)!;
    expect(out.relationships).toEqual([{ id: made.id, type: "Couple", person1: H2, person2: W2, sources: [{ ref: out.sources![0].id }] }]);
    expect(out.sources).toEqual([{ key: "bible", id: expect.any(String) }]);
  });

  // ─── Named test 6 ──────────────────────────────────────────────────────────
  it("a second parent joins the child's record in its empty slot, and a third starts a second record", async () => {
    install({ couples: [COUPLE_FM()], caprs: [{ id: "REC-H", child: C, parent1: F }] });
    const out = await save({ relationships: [{ type: "ParentChild", parent: M, child: C }] });
    expect(relCreates()).toHaveLength(0);
    const join = at("POST", "/platform/tree/child-and-parents-relationships/REC-H");
    expect(join.map((r) => r.body)).toEqual([{ childAndParentsRelationships: [{ parent2: { resource: M } }] }]);
    expect(out.relationships).toEqual([{ id: `REC-H.${M}`, type: "ParentChild", parent: M, child: C }]);
    expect(capr("REC-H")).toMatchObject({ parent1: F, parent2: M });

    fake.state.requests.length = 0;
    await save({ relationships: [{ type: "ParentChild", parent: NF, child: C }] });
    expect(relCreates()).toHaveLength(1);
    expect(at("POST", /child-and-parents-relationships\/REC-H$/)).toHaveLength(0);
    expect(fake.state.caprs.filter((r) => r.child === C)).toHaveLength(2);
  });

  it("two new parents of a new child, a couple in the same save, are one record", async () => {
    install();
    const out = await save({
      persons: [{ key: "kid", gender: "Female", names: [{ given: "Kay", surname: "Relaitest" }], facts: [{ type: "Birth", date: "1835" }] }],
      relationships: [
        { type: "Couple", person1: H2, person2: W2 },
        { type: "ParentChild", parent: H2, child: "kid" },
        { type: "ParentChild", parent: W2, child: "kid", subtype: "Adoptive" },
      ],
    });
    const records = relCreates().filter((r) => r.body.childAndParentsRelationships);
    expect(records).toHaveLength(1);
    expect(records[0].body.childAndParentsRelationships[0].parent2Facts).toEqual([{ type: `${GX}AdoptiveParent` }]);
    const kid = out.persons.find((p) => p.key === "kid")!.id;
    const links = out.relationships!.filter((r) => r.type === "ParentChild");
    expect(links.map((l) => [l.parent, l.child, l.subtype])).toEqual([
      [H2, kid, undefined],
      [W2, kid, "Adoptive"],
    ]);
  });

  it("a family of five in one save (dev/try-user-tree.ts save 1): a couple, two records, each link's source on that link alone", async () => {
    install();
    const ARKLESS = [{ ref: "SRC-A" }];
    const out = await save({
      persons: ["a", "b", "c", "d", "e"].map((key, i) => ({
        key,
        gender: i === 1 ? "Female" : "Male",
        names: [{ given: key.toUpperCase(), surname: "Relaitest" }],
        facts: [{ type: "Birth", date: String(1800 + i * 10) }],
      })),
      relationships: [
        { type: "Couple", person1: "a", person2: "b", facts: [{ type: "Marriage", date: "1828" }, { type: "Engagement", date: "1827", sources: ARKLESS }] },
        { type: "ParentChild", parent: "a", child: "c", sources: ARKLESS },
        { type: "ParentChild", parent: "b", child: "c", sources: [{ ref: "SRC-B" }] },
        { type: "ParentChild", parent: "a", child: "e", subtype: "Step" },
        { type: "ParentChild", parent: "b", child: "e", subtype: "Adoptive" },
      ],
    });
    expect(out.refused ?? out.unconfirmed ?? out.notSent).toBeUndefined();
    expect(out.relationships).toHaveLength(5);
    const id = (k: string) => out.persons.find((p) => p.key === k)!.id;
    const rels = (await read(id("c"))).relationships;
    const ac = rels.find((r) => r.parent === id("a") && r.child === id("c"))!;
    const bc = rels.find((r) => r.parent === id("b") && r.child === id("c"))!;
    expect(ac.id!.split(".")[0]).toBe(bc.id!.split(".")[0]);
    expect(ac.sources).toEqual([{ ref: "SRC-A" }]);
    expect(bc.sources).toEqual([{ ref: "SRC-B" }]);
    const eRels = (await read(id("e"))).relationships;
    expect(eRels.filter((r) => r.type === "ParentChild" && r.child === id("e")).map((r) => r.subtype).sort()).toEqual(["Adoptive", "Step"]);
    const couple = (await read(id("a"))).relationships.find((r) => r.type === "Couple")!;
    expect(couple.facts?.find((f) => f.type === "Engagement")?.sources).toEqual([{ ref: "SRC-A" }]);
    expect(couple.sources).toBeUndefined();
  });

  // ─── Named tests 12 (R6) and 13 ────────────────────────────────────────────
  it("a father removed and another added: one record, the removal first, and each link's id names its parent", async () => {
    install({ caprs: [REC()] });
    expect((await link(M, `REC-1.${M}`))?.parent).toBe(M);
    const out = await save({ removeRelationshipIds: [`REC-1.${F}`], relationships: [{ type: "ParentChild", parent: NF, child: C }] });
    const order = writes().map((r) => `${r.method} ${pathOf(r)}`);
    expect(order).toEqual(["DELETE /platform/tree/child-and-parents-relationships/REC-1/parent1", "POST /platform/tree/child-and-parents-relationships/REC-1"]);
    expect(fake.state.caprs.filter((r) => r.child === C)).toEqual([expect.objectContaining({ id: "REC-1", parent1: NF, parent2: M })]);
    expect(out.removedRelationshipIds).toEqual([`REC-1.${F}`]);
    expect(out.relationships?.[0].id).toBe(`REC-1.${NF}`);
    expect(`REC-1.${NF}`).not.toBe(`REC-1.${F}`);
    expect((await link(M, `REC-1.${M}`))?.parent).toBe(M);
    expect((await link(NF, `REC-1.${NF}`))?.parent).toBe(NF);
  });

  it("removing a record's only parent deletes the record", async () => {
    install({ caprs: [{ id: "REC-1", child: C, parent1: F }] });
    const out = await save({ removeRelationshipIds: [`REC-1.${F}`] });
    expect(writes().map((r) => `${r.method} ${pathOf(r)}`)).toEqual(["DELETE /platform/tree/child-and-parents-relationships/REC-1"]);
    expect(out.removedRelationshipIds).toEqual([`REC-1.${F}`]);
  });

  it("a couple removed by id is deleted", async () => {
    install({ couples: [COUPLE_FM()] });
    const out = await save({ removeRelationshipIds: ["CPL-FM"] });
    expect(writes().map((r) => `${r.method} ${pathOf(r)}`)).toEqual(["DELETE /platform/tree/couple-relationships/CPL-FM"]);
    expect(out.removedRelationshipIds).toEqual(["CPL-FM"]);
  });

  // ─── Named test 14 ─────────────────────────────────────────────────────────
  it("a subtype and a source on one parent's link read back on that link only", async () => {
    install({ caprs: [REC()] });
    const out = await save({ relationships: [{ id: `REC-1.${M}`, subtype: "Step", sources: [{ ref: "SRC-A" }] }] });
    expect(out.relationships).toEqual([{ id: `REC-1.${M}`, type: "ParentChild", parent: M, child: C, subtype: "Step", sources: [{ ref: "SRC-A" }] }]);
    const mother = await link(C, `REC-1.${M}`);
    const father = await link(C, `REC-1.${F}`);
    expect(mother).toMatchObject({ subtype: "Step", sources: [{ ref: "SRC-A" }] });
    expect(father?.subtype).toBeUndefined();
    expect(father?.sources).toBeUndefined();
  });

  // ─── Named test 15 ─────────────────────────────────────────────────────────
  it("removeSources on one parent: a shared source stays on the other, one only they had leaves, an untagged one moves to the other", async () => {
    install({
      caprs: [
        REC({
          ...MARKERS,
          sources: [
            { id: "r-shared", descriptionId: "SRC-A", tags: [{ conclusionId: "mk-f" }, { conclusionId: "mk-m" }] },
            { id: "r-fonly", descriptionId: "SRC-B", tags: [{ conclusionId: "mk-f" }] },
            { id: "r-none", descriptionId: "SRC-C" },
          ],
        }),
      ],
    });
    await save({ relationships: [{ id: `REC-1.${F}`, removeSources: ["SRC-A", "SRC-B", "SRC-C"] }] });
    expect(at("DELETE", /source-references/).map(pathOf)).toEqual(["/platform/tree/child-and-parents-relationships/REC-1/source-references/r-fonly"]);
    expect(capr("REC-1").sources).toEqual([
      { id: "r-shared", descriptionId: "SRC-A", tags: [{ conclusionId: "mk-m" }] },
      { id: "r-none", descriptionId: "SRC-C", tags: [{ conclusionId: "mk-m" }] },
    ]);
    expect((await link(C, `REC-1.${F}`))?.sources).toBeUndefined();
    expect((await link(C, `REC-1.${M}`))?.sources).toEqual([{ ref: "SRC-A" }, { ref: "SRC-C" }]);
  });

  it("a record source on a link is named by its ARK: its description is read once, and only for an entry that names a source", async () => {
    const ARK = "ark:/61903/1:1:ABCD-123";
    install({ caprs: [REC({ ...MARKERS, sources: [{ id: "r-rec", descriptionId: "SRC-R", tags: [{ conclusionId: "mk-f" }, { conclusionId: "mk-m" }] }] })] });
    await save({ relationships: [{ id: `REC-1.${F}`, removeSources: [ARK] }] });
    expect(at("GET", "/platform/sources/descriptions/SRC-R")).toHaveLength(1);
    expect(capr("REC-1").sources).toEqual([{ id: "r-rec", descriptionId: "SRC-R", tags: [{ conclusionId: "mk-m" }] }]);
    expect((await link(C, `REC-1.${M}`))?.sources).toEqual([{ ref: ARK }]);

    install({ caprs: [REC({ ...MARKERS, sources: [{ id: "r-rec", descriptionId: "SRC-R", tags: [{ conclusionId: "mk-f" }] }] })] });
    await save({ relationships: [{ id: `REC-1.${F}`, subtype: "Step" }] });
    expect(at("GET", /\/platform\/sources\/descriptions\//)).toHaveLength(0);
  });

  // ─── Named test 20 ─────────────────────────────────────────────────────────
  it("`remove` on one parent naming a source the other shares sends no DELETE and leaves it on the other's link", async () => {
    install({ caprs: [REC({ ...MARKERS, sources: [{ id: "r-shared", descriptionId: "SRC-A", tags: [{ conclusionId: "mk-f" }, { conclusionId: "mk-m" }] }] })] });
    await save({ relationships: [{ id: `REC-1.${F}`, remove: ["SRC-A"] }] });
    expect(at("DELETE", /./)).toHaveLength(0);
    expect((await link(C, `REC-1.${M}`))?.sources).toEqual([{ ref: "SRC-A" }]);
    expect((await link(C, `REC-1.${F}`))?.sources).toBeUndefined();
  });

  // ─── Named test 16 + the removal clean-up ──────────────────────────────────
  it("a parent removed and another put in the slot: the new one carries none of the removed one's sources, and the clean-up deletes or rewrites", async () => {
    install({
      caprs: [
        REC({
          ...MARKERS,
          sources: [
            { id: "r-fonly", descriptionId: "SRC-B", tags: [{ conclusionId: "mk-f" }] },
            { id: "r-shared", descriptionId: "SRC-A", tags: [{ conclusionId: "mk-f" }, { conclusionId: "mk-m" }] },
            { id: "r-monly", descriptionId: "SRC-C", tags: [{ conclusionId: "mk-m" }] },
          ],
        }),
      ],
    });
    await save({ removeRelationshipIds: [`REC-1.${F}`], relationships: [{ type: "ParentChild", parent: NF, child: C }] });
    expect(at("DELETE", /./).map(pathOf)).toEqual([
      "/platform/tree/child-and-parents-relationships/REC-1/parent1",
      "/platform/tree/child-and-parents-relationships/REC-1/source-references/r-fonly",
    ]);
    expect(capr("REC-1").sources).toEqual([
      { id: "r-shared", descriptionId: "SRC-A", tags: [{ conclusionId: "mk-m" }] },
      { id: "r-monly", descriptionId: "SRC-C", tags: [{ conclusionId: "mk-m" }] },
    ]);
    expect((await link(C, `REC-1.${NF}`))?.sources).toBeUndefined();
    expect((await link(C, `REC-1.${M}`))?.sources).toEqual([{ ref: "SRC-A" }, { ref: "SRC-C" }]);
  });

  // ─── R2 ────────────────────────────────────────────────────────────────────
  it("when the parent's removal is refused, its clean-up and the join into its slot are not sent", async () => {
    install({
      caprs: [REC({ ...MARKERS, sources: [{ id: "r-fonly", descriptionId: "SRC-B", tags: [{ conclusionId: "mk-f" }] }] })],
      intercept: async (r, next) => (r.method === "DELETE" && pathOf(r).endsWith("/parent1") ? new Response(null, { status: 400 }) : next()),
    });
    const out = await save({ removeRelationshipIds: [`REC-1.${F}`], relationships: [{ type: "ParentChild", parent: NF, child: C }] });
    expect(at("DELETE", /source-references/)).toHaveLength(0);
    expect(at("POST", /child-and-parents-relationships/)).toHaveLength(0);
    expect(out.refused?.map((p) => p.what)).toEqual([`the removal of REC-1.${F}`]);
    expect(out.notSent?.map((p) => p.reason)).toEqual([
      `it depends on the removal of REC-1.${F}, which was not saved`,
      `it fills the slot the removal of REC-1.${F} empties, which was not saved`,
    ]);
  });

  // ─── R4 ────────────────────────────────────────────────────────────────────
  it("a source the removed father had, which the new father's entry names, is rewritten onto the new father, not deleted", async () => {
    install({ caprs: [REC({ ...MARKERS, sources: [{ id: "r-fonly", descriptionId: "SRC-B", tags: [{ conclusionId: "mk-f" }] }] })] });
    await save({ removeRelationshipIds: [`REC-1.${F}`], relationships: [{ type: "ParentChild", parent: NF, child: C, sources: [{ ref: "SRC-B" }] }] });
    expect(at("DELETE", /source-references/)).toHaveLength(0);
    expect(at("POST", "/platform/tree/child-and-parents-relationships/REC-1/source-references")).toHaveLength(1);
    expect((await link(C, `REC-1.${NF}`))?.sources).toEqual([{ ref: "SRC-B" }]);
    expect((await link(C, `REC-1.${M}`))?.sources).toBeUndefined();
  });

  // ─── Named test 17 ─────────────────────────────────────────────────────────
  it("`sources` naming a reference with no tag sends nothing, and it still reads on both parents", async () => {
    install({ caprs: [REC({ ...MARKERS, sources: [{ id: "r-none", descriptionId: "SRC-C" }] })] });
    await save({ relationships: [{ id: `REC-1.${F}`, sources: [{ ref: "SRC-C" }] }] });
    expect(onlyGets()).toBe(true);
    expect((await link(C, `REC-1.${F}`))?.sources).toEqual([{ ref: "SRC-C" }]);
    expect((await link(C, `REC-1.${M}`))?.sources).toEqual([{ ref: "SRC-C" }]);
  });

  // ─── Named test 18b ────────────────────────────────────────────────────────
  it("a source whose only tag names a marker the record no longer has reads on no parent's link", async () => {
    install({ caprs: [REC({ ...MARKERS, sources: [{ id: "r-dead", descriptionId: "SRC-A", tags: [{ conclusionId: "mk-gone" }] }] })] });
    expect((await link(C, `REC-1.${F}`))?.sources).toBeUndefined();
    expect((await link(C, `REC-1.${M}`))?.sources).toBeUndefined();
  });

  // ─── Named test 21 ─────────────────────────────────────────────────────────
  it("a parent with no marker given a source gets a BiologicalParent marker with no id, the source tagged by its id, and reads no subtype", async () => {
    install({ caprs: [REC()] });
    await save({ relationships: [{ id: `REC-1.${F}`, sources: [{ ref: "SRC-A" }] }] });
    const marker = at("POST", "/platform/tree/child-and-parents-relationships/REC-1");
    expect(marker.map((r) => r.body)).toEqual([{ childAndParentsRelationships: [{ parent1Facts: [{ type: `${GX}BiologicalParent` }] }] }]);
    const mk = capr("REC-1").parent1Facts![0].id;
    expect(capr("REC-1").sources).toEqual([{ id: expect.any(String), descriptionId: "SRC-A", tags: [{ conclusionId: mk }] }]);
    const father = await link(C, `REC-1.${F}`);
    expect(father?.subtype).toBeUndefined();
    expect(father?.sources).toEqual([{ ref: "SRC-A" }]);
    expect((await link(C, `REC-1.${M}`))?.sources).toBeUndefined();
  });

  it("`subtype: \"Biological\"` sends the subtype's marker by its id as BiologicalParent, and reads no subtype", async () => {
    install({ caprs: [REC({ parent1Facts: [{ id: "mk-f", type: "StepParent" }] })] });
    await save({ relationships: [{ id: `REC-1.${F}`, subtype: "Biological" }] });
    expect(at("POST", "/platform/tree/child-and-parents-relationships/REC-1").map((r) => r.body)).toEqual([
      { childAndParentsRelationships: [{ parent1Facts: [{ id: "mk-f", type: `${GX}BiologicalParent` }] }] },
    ]);
    expect(capr("REC-1").parent1Facts).toEqual([{ id: "mk-f", type: "BiologicalParent" }]);
    expect((await link(C, `REC-1.${F}`))?.subtype).toBeUndefined();
  });

  // ─── R3 ────────────────────────────────────────────────────────────────────
  it("a stored couple fact becoming a note keeps its source: on the note's line, untied from the deleted fact", async () => {
    install({ couples: [COUPLE_FM({ sources: [{ id: "cr1", descriptionId: "SRC-A", tags: [{ conclusionId: "cf-m" }] }] })] });
    const out = await save({ relationships: [{ id: "CPL-FM", facts: [{ id: "cf-m", type: "Engagement" }] }] });
    const eng = out.relationships![0].facts!.find((f) => f.type === "Engagement")!;
    expect(eng.id).not.toBe("cf-m");
    expect(at("DELETE", "/platform/tree/couple-relationships/CPL-FM/conclusions/cf-m")).toHaveLength(1);
    const couple = (await read(F)).relationships.find((r) => r.id === "CPL-FM")!;
    expect(couple.facts?.map((f) => [f.type, f.sources])).toEqual([["Engagement", [{ ref: "SRC-A" }]]]);
    expect(couple.sources).toBeUndefined();
  });

  it("a note becoming a stored couple fact keeps its source: tagged to the new fact by its id", async () => {
    install({
      couples: [COUPLE_FM({ facts: [], sources: [{ id: "cr1", descriptionId: "SRC-A" }] })],
      notes: { "CPL-FM": [{ id: "cn-1", subject: "Engagement", text: "Date: 1827\nSources: SRC-A" }] },
    });
    const out = await save({ relationships: [{ id: "CPL-FM", facts: [{ id: "cn-1", type: "Marriage" }] }] });
    const marr = out.relationships![0].facts!.find((f) => f.type === "Marriage")!;
    expect(marr).toMatchObject({ date: "1827", sources: [{ ref: "SRC-A" }] });
    expect(at("DELETE", "/platform/tree/couple-relationships/CPL-FM/notes/cn-1")).toHaveLength(1);
    const couple = (await read(F)).relationships.find((r) => r.id === "CPL-FM")!;
    expect(couple.facts?.map((f) => [f.id, f.type, f.sources])).toEqual([[marr.id, "Marriage", [{ ref: "SRC-A" }]]]);
    expect(couple.sources).toBeUndefined();
  });

  it("a couple's Marriage changed to a Divorce by id keeps its id", async () => {
    install({ couples: [COUPLE_FM()] });
    const out = await save({ relationships: [{ id: "CPL-FM", facts: [{ id: "cf-m", type: "Divorce", date: "1840" }] }] });
    expect(at("POST", "/platform/tree/couple-relationships/CPL-FM")[0].body.relationships[0].facts[0]).toMatchObject({ id: "cf-m", type: `${GX}Divorce` });
    expect(out.relationships![0].facts).toEqual([expect.objectContaining({ id: "cf-m", type: "Divorce", date: "1840" })]);
    expect(at("DELETE", /./)).toHaveLength(0);
  });

  // ─── Living, relationship arm ──────────────────────────────────────────────
  it("an undated new child of a new father born 1700 is created deceased", async () => {
    install();
    const out = await save({
      persons: [
        { key: "dad", gender: "Male", names: [{ given: "Old", surname: "Relaitest" }], facts: [{ type: "Birth", date: "1700" }] },
        { key: "kid", gender: "Male", names: [{ given: "Young", surname: "Relaitest" }] },
      ],
      relationships: [{ type: "ParentChild", parent: "dad", child: "kid" }],
    });
    expect(out.persons.find((p) => p.key === "kid")?.living).toBe(false);
  });

  it("a duplicate couple adds no relative to the living rule", async () => {
    const liv: FakePerson = { id: "PLIV-001", tree: TREE, gender: "Female", living: true, names: [{ id: "lv", given: "Liv", surname: "Relaitest", preferred: true }] };
    install({ persons: [...PEOPLE(), liv, person("POLD-001", "Male", "Olaf", "1700")], couples: [{ id: "CPL-OLD", person1: "POLD-001", person2: liv.id }] });
    const out = await save({
      persons: [{ id: liv.id, facts: [{ type: "Occupation", value: "Weaver" }] }],
      relationships: [{ type: "Couple", person1: liv.id, person2: "POLD-001" }],
    });
    expect(out.notSent?.map((p) => p.reason)).toEqual(["already in the tree as CPL-OLD: send its facts and sources by that id"]);
    expect(fake.state.persons.get(liv.id)!.facts?.map((f) => f.type)).toEqual(["Occupation"]);
  });

  // ─── Review regressions ────────────────────────────────────────────────────
  it("an untagged source taken off one parent is not deleted when the other parent's removal was refused", async () => {
    install({
      caprs: [REC({ ...MARKERS, sources: [{ id: "r-none", descriptionId: "SRC-C" }] })],
      intercept: async (r, next) => (r.method === "DELETE" && pathOf(r).endsWith("/parent2") ? new Response(null, { status: 400 }) : next()),
    });
    const out = await save({ removeRelationshipIds: [`REC-1.${M}`], relationships: [{ id: `REC-1.${F}`, removeSources: ["SRC-C"] }] });
    expect(at("DELETE", /source-references/)).toHaveLength(0);
    expect(capr("REC-1")).toMatchObject({ parent2: M, sources: [{ id: "r-none", descriptionId: "SRC-C" }] });
    expect(out.notSent).toEqual([{ what: `the removal of source SRC-C from the link REC-1.${F}`, reason: `it depends on the removal of REC-1.${M}, which was not saved` }]);
  });

  it("a couple re-added after its removal is sent only when the removal was saved", async () => {
    install({
      couples: [COUPLE_FM()],
      intercept: async (r, next) => (r.method === "DELETE" && pathOf(r) === "/platform/tree/couple-relationships/CPL-FM" ? new Response(null, { status: 400 }) : next()),
    });
    const out = await save({ removeRelationshipIds: ["CPL-FM"], relationships: [{ type: "Couple", person1: F, person2: M, facts: [{ type: "Engagement" }] }] });
    expect(relCreates()).toHaveLength(0);
    expect(out.notSent).toEqual([{ what: `the couple of ${F} and ${M}`, reason: "it depends on the removal of CPL-FM, which was not saved" }]);

    install({ couples: [COUPLE_FM()] });
    const ok = await save({ removeRelationshipIds: ["CPL-FM"], relationships: [{ type: "Couple", person1: F, person2: M }] });
    expect(relCreates()).toHaveLength(1);
    expect(ok.removedRelationshipIds).toEqual(["CPL-FM"]);
  });

  it("a link re-added after its removal is sent only when the removal was saved", async () => {
    install({
      caprs: [{ id: "REC-1", child: C, parent1: F }],
      intercept: async (r, next) => (r.method === "DELETE" && pathOf(r) === "/platform/tree/child-and-parents-relationships/REC-1" ? new Response(null, { status: 400 }) : next()),
    });
    const out = await save({ removeRelationshipIds: [`REC-1.${F}`], relationships: [{ type: "ParentChild", parent: F, child: C, subtype: "Adoptive" }] });
    expect(relCreates()).toHaveLength(0);
    expect(out.notSent).toEqual([{ what: `the link of parent ${F} to child ${C}`, reason: `it depends on the removal of REC-1.${F}, which was not saved` }]);
  });

  it("a join carrying a new marker whose answer is lost is not sent again", async () => {
    let n = 0;
    install({
      caprs: [{ id: "REC-1", child: C, parent1: F, parent1Facts: [{ id: "mk-f", type: "BiologicalParent" }] }],
      intercept: async (r, next) => {
        if (r.method === "POST" && pathOf(r) === "/platform/tree/child-and-parents-relationships/REC-1" && n++ === 0) {
          await next();
          return new Response(null, { status: 502 });
        }
        return next();
      },
    });
    const out = await save({ relationships: [{ type: "ParentChild", parent: M, child: C, subtype: "Step" }] });
    expect(at("POST", "/platform/tree/child-and-parents-relationships/REC-1")).toHaveLength(1);
    expect(capr("REC-1").parent2Facts).toHaveLength(1);
    expect(out.unconfirmed?.map((p) => p.what)).toEqual([`the link of parent ${M} to child ${C}`]);
  });

  it.each([
    [{ relationships: [{ id: `REC-1.${F}`, subtype: "Step" }], removePersonIds: [F] }],
    [{ relationships: [{ id: `REC-1.${M}`, subtype: "Step" }], removePersonIds: [C] }],
    [{ relationships: [{ id: "CPL-FM", facts: [{ type: "Divorce", date: "1840" }] }], removePersonIds: [M] }],
  ])("a change to a relationship of a person removed in the same call is refused with nothing sent (%#)", async (input) => {
    install({ couples: [COUPLE_FM()], caprs: [REC(MARKERS)] });
    await expect(save(input)).rejects.toThrow(/removed in this call.*Nothing was sent/s);
    expect(onlyGets()).toBe(true);
  });

  it("a parent in two records of one child reads with a link in each, each with its own subtype and sources", async () => {
    install({
      caprs: [
        REC({ ...MARKERS }),
        { id: "REC-2", child: C, parent1: F, parent2: W2, parent1Facts: [{ id: "mk-f2", type: "StepParent" }], sources: [{ id: "r2", descriptionId: "SRC-A", tags: [{ conclusionId: "mk-f2" }] }] },
      ],
    });
    const links = (await read(C)).relationships.filter((x) => x.type === "ParentChild" && x.child === C);
    expect(links.map((x) => [x.id, x.subtype, x.sources]).sort()).toEqual([
      [`REC-1.${F}`, undefined, undefined],
      [`REC-1.${M}`, undefined, undefined],
      [`REC-2.${F}`, "Step", [{ ref: "SRC-A" }]],
      [`REC-2.${W2}`, undefined, undefined],
    ]);
  });

  it("removeSources on a couple fact that changes kind unties that source, both ways", async () => {
    install({
      couples: [COUPLE_FM({ sources: [{ id: "cr1", descriptionId: "SRC-A", tags: [{ conclusionId: "cf-m" }] }, { id: "cr2", descriptionId: "SRC-B", tags: [{ conclusionId: "cf-m" }] }] })],
    });
    await save({ relationships: [{ id: "CPL-FM", facts: [{ id: "cf-m", type: "Engagement", removeSources: ["SRC-A"] }] }] });
    const eng = (await read(F)).relationships.find((r) => r.id === "CPL-FM")!;
    expect(eng.facts?.map((f) => [f.type, f.sources])).toEqual([["Engagement", [{ ref: "SRC-B" }]]]);
    expect(eng.sources).toEqual([{ ref: "SRC-A" }]);

    install({
      couples: [COUPLE_FM({ facts: [], sources: [{ id: "cr1", descriptionId: "SRC-A" }, { id: "cr2", descriptionId: "SRC-B" }] })],
      notes: { "CPL-FM": [{ id: "cn-1", subject: "Engagement", text: "Date: 1827\nSources: SRC-A, SRC-B" }] },
    });
    await save({ relationships: [{ id: "CPL-FM", facts: [{ id: "cn-1", type: "Marriage", removeSources: ["SRC-A"] }] }] });
    const marr = (await read(F)).relationships.find((r) => r.id === "CPL-FM")!;
    expect(marr.facts?.map((f) => [f.type, f.sources])).toEqual([["Marriage", [{ ref: "SRC-B" }]]]);
    expect(marr.sources).toEqual([{ ref: "SRC-A" }]);
  });

  it("a parent's removal whose joining successor's fill failed still takes the removed parent's tag off", async () => {
    install({
      caprs: [REC({ ...MARKERS, sources: [{ id: "r-fonly", descriptionId: "SRC-B", tags: [{ conclusionId: "mk-f" }] }] })],
      intercept: async (r, next) => (r.method === "POST" && pathOf(r) === "/platform/tree/child-and-parents-relationships/REC-1" ? new Response(null, { status: 400 }) : next()),
    });
    await save({ removeRelationshipIds: [`REC-1.${F}`], relationships: [{ type: "ParentChild", parent: NF, child: C, sources: [{ ref: "SRC-B" }] }] });
    expect(capr("REC-1").sources ?? []).toEqual([]);
  });

  it("removeSources on a couple takes off a source on the couple itself, and refuses one that supports a fact", async () => {
    install({ couples: [COUPLE_FM({ sources: [{ id: "cr0", descriptionId: "SRC-C" }, { id: "cr1", descriptionId: "SRC-A", tags: [{ conclusionId: "cf-m" }] }] })] });
    await save({ relationships: [{ id: "CPL-FM", removeSources: ["SRC-C"] }] });
    expect(at("DELETE", /./).map(pathOf)).toEqual(["/platform/tree/couple-relationships/CPL-FM/source-references/cr0"]);
    expect((await read(F)).relationships.find((r) => r.id === "CPL-FM")?.sources).toBeUndefined();

    install({ couples: [COUPLE_FM({ sources: [{ id: "cr1", descriptionId: "SRC-A", tags: [{ conclusionId: "cf-m" }] }] })] });
    await expect(save({ relationships: [{ id: "CPL-FM", removeSources: ["SRC-A"] }] })).rejects.toThrow(/not on couple CPL-FM itself.*Nothing was sent/s);
    expect(onlyGets()).toBe(true);
  });

  it("a couple this save removes does not make two people spouses for a join", async () => {
    install({ couples: [COUPLE_FM()], caprs: [{ id: "REC-H", child: C, parent1: F }] });
    await save({ removeRelationshipIds: ["CPL-FM"], relationships: [{ type: "ParentChild", parent: M, child: C }, { type: "ParentChild", parent: NF, child: C }] });
    expect(at("POST", "/platform/tree/child-and-parents-relationships/REC-H")).toHaveLength(0);
    expect(capr("REC-H").parent2).toBeUndefined();
  });

  it("a note made a stored fact whose id the read after it did not give: the old note is kept, and the reason says so", async () => {
    install({
      couples: [COUPLE_FM({ facts: [] })],
      notes: { "CPL-FM": [{ id: "cn-1", subject: "Engagement", text: "Date: 1827" }] },
      intercept: async (r, next) => {
        const res = await next();
        if (r.method !== "GET" || pathOf(r) !== "/platform/tree/couple-relationships/CPL-FM") return res;
        const body = await res.json();
        body.relationships[0].facts = [];
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const out = await save({ relationships: [{ id: "CPL-FM", facts: [{ id: "cn-1", type: "Marriage" }] }] });
    expect(at("DELETE", /./)).toHaveLength(0);
    expect(out.notSent?.map((p) => p.reason)).toEqual(["its new half was saved, but the read after it did not give its id: user_tree_read gives both"]);
  });

  // ─── Self-review regressions ───────────────────────────────────────────────
  it("a tie to the joining parent whose write was lost is not followed by the clean-up's DELETE", async () => {
    install({
      caprs: [REC({ ...MARKERS, sources: [{ id: "r-fonly", descriptionId: "SRC-B", tags: [{ conclusionId: "mk-f" }] }] })],
      intercept: async (r, next) => {
        if (r.method === "POST" && pathOf(r).endsWith("/source-references")) {
          await next();
          return new Response(null, { status: 502 });
        }
        return next();
      },
    });
    const out = await save({ removeRelationshipIds: [`REC-1.${F}`], relationships: [{ type: "ParentChild", parent: NF, child: C, sources: [{ ref: "SRC-B" }] }] });
    expect(at("DELETE", /source-references/)).toHaveLength(0);
    expect(capr("REC-1").sources?.map((x) => x.id)).toEqual(["r-fonly"]);
    expect(out.unconfirmed?.map((p) => p.what)).toEqual([`the ties of source SRC-B (the link of parent ${NF} to child ${C})`]);
  });

  it.each([[2], [99]])("a clean-up DELETE whose answer was lost (%s lost answers) is not sent again after the tags step", async (lost) => {
    let n = 0;
    install({
      caprs: [REC({ ...MARKERS, sources: [{ id: "r-fonly", descriptionId: "SRC-B", tags: [{ conclusionId: "mk-f" }] }] })],
      intercept: async (r, next) => {
        if (r.method === "DELETE" && pathOf(r).includes("/source-references/") && n++ < lost) {
          await next();
          return new Response(null, { status: 502 });
        }
        return next();
      },
    });
    const out = await save({ removeRelationshipIds: [`REC-1.${F}`] });
    expect(at("DELETE", /source-references/)).toHaveLength(2);
    expect(out.refused).toBeUndefined();
    expect(out.unconfirmed).toHaveLength(1);
  });

  it("a record naming a parent the read returned no person for gives no link to them", async () => {
    install({ caprs: [{ id: "REC-1", child: C, parent1: F, parent2: "PGHO-001" }] });
    const out = await read(C);
    expect(out.relationships.filter((r) => r.type === "ParentChild").map((r) => r.id)).toEqual([`REC-1.${F}`]);
  });

  it("two couples of one pair, one removed: a new couple is not sent, and notSent names the one kept", async () => {
    install({ couples: [COUPLE_FM(), COUPLE_FM({ id: "CPL-FM2", facts: [] })] });
    const out = await save({ removeRelationshipIds: ["CPL-FM"], relationships: [{ type: "Couple", person1: F, person2: M }] });
    expect(relCreates()).toHaveLength(0);
    expect(out.notSent).toEqual([{ what: `the couple of ${F} and ${M}`, reason: "already in the tree as CPL-FM2: send its facts and sources by that id" }]);
  });

  it("a link re-added after its removal from two records waits on both removals", async () => {
    install({
      caprs: [REC(), { id: "REC-2", child: C, parent1: F }],
      intercept: async (r, next) => (r.method === "DELETE" && pathOf(r) === "/platform/tree/child-and-parents-relationships/REC-2" ? new Response(null, { status: 400 }) : next()),
    });
    const out = await save({ removeRelationshipIds: [`REC-1.${F}`, `REC-2.${F}`], relationships: [{ type: "ParentChild", parent: F, child: C }] });
    expect(relCreates()).toHaveLength(0);
    expect(at("POST", /child-and-parents-relationships/)).toHaveLength(0);
    expect(out.notSent).toEqual([{ what: `the link of parent ${F} to child ${C}`, reason: `it depends on the removal of REC-2.${F}, which was not saved` }]);
  });

  it("removeSources by a description id unties a source a note's Sources line names by its ARK", async () => {
    const ARK = "ark:/61903/1:1:ABCD-123";
    install({
      couples: [COUPLE_FM({ facts: [], sources: [{ id: "cr1", descriptionId: "SRC-R" }] })],
      notes: { "CPL-FM": [{ id: "cn-1", subject: "Engagement", text: `Date: 1827\nSources: ${ARK}` }] },
    });
    await save({ relationships: [{ id: "CPL-FM", facts: [{ id: "cn-1", type: "Marriage", removeSources: ["SRC-R"] }] }] });
    const couple = (await read(F)).relationships.find((r) => r.id === "CPL-FM")!;
    expect(couple.facts?.map((f) => [f.type, f.sources])).toEqual([["Marriage", undefined]]);
    expect(couple.sources).toEqual([{ ref: ARK }]);
  });

  // ─── Parsing ───────────────────────────────────────────────────────────────
  it.each([
    [{ relationships: [{ type: "Couple", person1: F, person2: F }] }, /couple of one person with themself/],
    [{ relationships: [{ type: "ParentChild", parent: C, child: C }] }, /their own parent/],
    [{ relationships: [{ type: "Couple", person1: F }] }, /needs `person1` and `person2`/],
    [{ relationships: [{ id: "CPL-FM" }, { id: "CPL-FM" }] }, /named twice/],
    [{ relationships: [{ id: "CPL-FM" }], removeRelationshipIds: ["CPL-FM"] }, /both changed and removed/],
    [{ relationships: [{ type: "Couple", person1: F, person2: M }], removePersonIds: [F] }, /removed in this call/],
    [{ relationships: [{ type: "Kin", person1: F, person2: M }] }, /Couple or ParentChild/],
  ])("refuses a malformed relationship with nothing sent (%#)", async (input, why) => {
    install({ couples: [COUPLE_FM()] });
    await expect(save(input)).rejects.toThrow(why);
    expect(onlyGets()).toBe(true);
  });

  // A copy brings a couple's facts in; a save adding the same Marriage again would hold it twice.
  it("a new couple fact matching one the couple holds is refused with its id; one with another date is saved; the same fact twice in one call is refused", async () => {
    install({ couples: [COUPLE_FM()] });
    const dup = await save({ relationships: [{ id: "CPL-FM", facts: [{ type: "Marriage", date: "1828" }] }] }).catch((e) => e);
    expect(dup.message).toMatch(/couple CPL-FM already has this Marriage \(cf-m, 1828\): leave it out, or change cf-m by its id/);
    expect(onlyGets()).toBe(true);

    install({ couples: [COUPLE_FM()] });
    const other = await save({ relationships: [{ id: "CPL-FM", facts: [{ type: "Marriage", date: "1829" }] }] });
    expect(other.refused).toBeUndefined();
    expect(onlyGets()).toBe(false);

    install({ couples: [COUPLE_FM()] });
    const twice = await save({
      relationships: [{ type: "Couple", person1: H2, person2: W2, facts: [{ type: "Marriage", date: "1832" }, { type: "marriage", date: "1832" }] }],
    }).catch((e) => e);
    expect(twice.message).toMatch(/is sent the same Marriage twice in this call: send it once/);
    expect(onlyGets()).toBe(true);
  });

  it("a new couple fact kept as a note is compared with the couple's notes; one with another date is saved", async () => {
    const notes = { "CPL-FM": [{ id: "cn-1", subject: "Engagement", text: "Date: 1827" }] };
    install({ couples: [COUPLE_FM()], notes });
    const dup = await save({ relationships: [{ id: "CPL-FM", facts: [{ type: "Engagement", date: "1827" }] }] }).catch((e) => e);
    expect(dup.message).toMatch(/couple CPL-FM already has this Engagement \(cn-1, 1827\): leave it out, or change cn-1 by its id/);
    expect(onlyGets()).toBe(true);
    install({ couples: [COUPLE_FM()], notes });
    const other = await save({ relationships: [{ id: "CPL-FM", facts: [{ type: "Engagement", date: "1826" }] }] });
    expect(other.refused).toBeUndefined();
    expect(onlyGets()).toBe(false);
  });
});
