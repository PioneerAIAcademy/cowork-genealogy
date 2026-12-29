import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn().mockResolvedValue("test-token"),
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

import { LOCAL, localPrincipal } from "../../src/auth/principal.js";
import { userTreeCopyTool } from "../../src/tools/user-tree-copy.js";
import { LOCK_WAIT_MESSAGE, withSessionLock } from "../../src/utils/session-tree.js";
import { userTreeReadTool } from "../../src/tools/user-tree-read.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { markFsRefusal } from "../../src/utils/fs-budget.js";
import { repIdToStandardPlace, resolveStandardPlace, standardPlaceToRepId } from "../../src/utils/place-resolver.js";
import type { UserTreeCopyResult } from "../../src/types/user-tree.js";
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

const API = "https://api.familysearch.org";
const GX = "http://gedcomx.org/";
const TREE = "9NMM-TREE";
const GROUP = { id: "9MMN-GRP", name: "AI Research", treeIds: [TREE] };
const BOSTON = "Boston, Suffolk, Massachusetts, United States";
const SALEM = "Salem, Essex, Massachusetts, United States";
const BOSTON_LINK = `${API}/platform/places/description/1001`;
const SALEM_LINK = `${API}/platform/places/description/1002`;

// Family Tree people. Every place is one Family Tree standardized: it carries its
// description link and its standard name, as a Family Tree read gives them.
const father = (): FakePerson => ({
  id: "KFAT-001",
  tree: FAMILY_TREE,
  gender: "Male",
  living: false,
  names: [{ id: "fn", given: "Josiah", surname: "Cartwright", preferred: true }],
  facts: [
    { id: "fb", type: "Birth", date: "12 Mar 1820", place: BOSTON, placeLink: BOSTON_LINK, standardPlace: BOSTON, reason: "Family Bible, births page" },
    { id: "fd", type: "Death", date: "1890" },
    { id: "fo", type: "Occupation", value: "Cooper" },
  ],
});
const mother = (): FakePerson => ({
  id: "KMOT-002",
  tree: FAMILY_TREE,
  gender: "Female",
  living: false,
  names: [{ id: "mn", given: "Mary", surname: "Ellis", preferred: true }],
  facts: [{ id: "mb", type: "Birth", date: "1825" }],
});
const child = (): FakePerson => ({
  id: "KCHL-003",
  tree: FAMILY_TREE,
  gender: "Male",
  living: false,
  names: [
    { id: "cn", given: "Amos", surname: "Cartwright", preferred: true },
    { id: "cn2", given: "Amos J.", surname: "Cartwright", type: "AlsoKnownAs" },
  ],
  facts: [
    { id: "cb", type: "Birth", date: "4 Jul 1850", place: SALEM, placeLink: SALEM_LINK, standardPlace: SALEM },
    { id: "cc", type: "Christening", date: "1850" },
  ],
});
/** Living in Family Tree, with a birth the living rule would call deceased. */
const livingOne = (): FakePerson => ({
  id: "KLIV-004",
  tree: FAMILY_TREE,
  gender: "Female",
  living: true,
  names: [{ id: "ln", given: "Ruth", surname: "Longlived", preferred: true }],
  facts: [{ id: "lb", type: "Birth", date: "1801" }],
});
/** Deceased in Family Tree, with no facts at all. */
const noFacts = (): FakePerson => ({
  id: "KDEC-006",
  tree: FAMILY_TREE,
  gender: "Male",
  living: false,
  names: [{ id: "dn", given: "Silas", surname: "Nofacts", preferred: true }],
  facts: [],
});
/** Two Births in Family Tree: the second is the one Family Tree marks primary. */
const twoBirths = (): FakePerson => ({
  id: "KTWO-008",
  tree: FAMILY_TREE,
  gender: "Male",
  living: false,
  names: [{ id: "tn", given: "Eli", surname: "Twice", preferred: true }],
  facts: [
    { id: "t1", type: "Birth", date: "1830" },
    { id: "t2", type: "Birth", date: "1831", primary: true },
  ],
});
const marriage = (): FakeCouple => ({
  id: "FCPL-001",
  person1: "KFAT-001",
  person2: "KMOT-002",
  facts: [{ id: "fm", type: "Marriage", date: "1848", place: SALEM, placeLink: SALEM_LINK, standardPlace: SALEM, reason: "Parish register" }],
});
const family = (): FakeCapr => ({
  id: "FCAP-001",
  child: "KCHL-003",
  parent1: "KFAT-001",
  parent2: "KMOT-002",
  parent2Facts: [{ id: "fmk", type: "AdoptiveParent" }],
});
/** A saved person, deceased, in the AI Research tree. */
const john = (): FakePerson => ({
  id: "PSAV-JOHN",
  tree: TREE,
  gender: "Male",
  living: false,
  names: [{ id: "jn", given: "John", surname: "Doe", preferred: true }],
  facts: [{ id: "jb", type: "Birth", date: "1801" }],
});
/** Saved, and linked to Family Tree person KFAT-001: the father, copied before. */
const savedFather = (): FakePerson => ({ ...father(), id: "PLNK-FAT", tree: TREE, familyTreeId: "KFAT-001", facts: [] });

let fake: FakeFamilySearch;
function install(opts: FakeOptions): FakeFamilySearch {
  fake = createFakeFamilySearch(opts);
  vi.stubGlobal("fetch", vi.fn(fake.fetch));
  return fake;
}

const familyTree = () => [father(), mother(), child(), livingOne(), noFacts(), twoBirths()];
const base = (extra: FakeOptions = {}): FakeOptions => ({
  groups: [GROUP],
  persons: [john(), ...familyTree()],
  couples: [marriage()],
  caprs: [family()],
  hiddenFromResearcher: ["KHID-005"],
  ...extra,
});

const copy = (input: unknown): Promise<UserTreeCopyResult> => userTreeCopyTool(input as never, LOCAL);
const pathOf = (r: FakeRequest) => new URL(r.url).pathname;
const creates = () => fake.state.requests.filter((r) => r.method === "POST" && pathOf(r) === "/platform/tree/persons");
const created = (i = 0) => creates()[i].body.persons[0];
const refusedWith = async (p: Promise<unknown>, pattern: RegExp) => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(RoutineAnswer);
  expect((e as Error).message).toMatch(pattern);
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(resolveStandardPlace).mockClear();
  vi.mocked(standardPlaceToRepId).mockClear();
  vi.mocked(repIdToStandardPlace).mockClear();
});

describe("user_tree_copy: the named tests (issue #5176)", () => {
  it("a copy of a Family Tree id already linked creates nobody", async () => {
    install(base({ persons: [john(), savedFather(), ...familyTree()] }));
    const out = await copy({ familyTreeIds: ["KFAT-001"] });
    expect(out.persons).toEqual([{ familyTreeId: "KFAT-001", id: "PLNK-FAT", created: false }]);
    expect(fake.writes()).toEqual([]);
    expect(out.warnings).toBeUndefined();
  });

  it("two copies of one Family Tree id started together create one person, with the second finding the first's (the read is inside the lock)", async () => {
    // Each answer waits a moment, so the two calls interleave as they would on the
    // network: with every answer in the same tick, the first would finish before the
    // second began, and the test could not tell a lock from none.
    install(base({ onRequest: () => new Promise((r) => setTimeout(r, 1)) }));
    const [a, b] = await Promise.all([copy({ familyTreeIds: ["KCHL-003"] }), copy({ familyTreeIds: ["KCHL-003"] })]);
    expect(creates()).toHaveLength(1);
    expect(a.persons[0].id).toBeDefined();
    expect(b.persons[0].id).toBe(a.persons[0].id);
    expect([a, b].map((x) => x.persons[0].created).sort()).toEqual([false, true]);
  });

  it("a copy of a living Family Tree person creates them living, with their name and facts, whatever their dates", async () => {
    install(base());
    const out = await copy({ familyTreeIds: ["KLIV-004"] });
    expect(out.persons[0]).toMatchObject({ familyTreeId: "KLIV-004", created: true });
    const body = created();
    expect(body.living).toBe(true);
    expect(body.names[0].nameForms[0].fullText).toBe("Ruth Longlived");
    expect(body.facts).toEqual([{ type: `${GX}Birth`, date: { original: "1801" } }]);
    expect(fake.state.persons.get(out.persons[0].id!)).toMatchObject({ living: true, tree: TREE });
  });

  it("a copy of a deceased one with no facts creates them deceased", async () => {
    install(base());
    const out = await copy({ familyTreeIds: ["KDEC-006"] });
    expect(out.persons[0].created).toBe(true);
    expect(created().living).toBe(false);
    expect(created().facts).toEqual([]);
  });

  it("a copy of a person read with an empty name creates nobody and says why", async () => {
    install(base());
    const out = await copy({ familyTreeIds: ["KHID-005"] });
    expect(creates()).toEqual([]);
    expect(out.persons).toEqual([
      {
        familyTreeId: "KHID-005",
        created: false,
        notSent: expect.stringMatching(/Family Tree shows this researcher no name and no facts for KHID-005/),
      },
    ]);
  });

  it("a copy reads nobody after a create", async () => {
    install(base());
    const out = await copy({ familyTreeIds: ["KFAT-001", "KMOT-002", "KCHL-003"] });
    const ids = out.persons.map((p) => p.id!);
    expect(ids).toHaveLength(3);
    const firstCreate = fake.state.requests.indexOf(creates()[0]);
    const later = fake.state.requests.slice(firstCreate);
    const reads = later.filter((r) => r.method === "GET" && ids.some((id) => pathOf(r) === `/platform/tree/persons/${id}`));
    expect(reads).toEqual([]);
  });

  it("a copied vital carries no reason, and its place is Family Tree's standardized one with no lookup", async () => {
    install(base());
    await copy({ familyTreeIds: ["KFAT-001"] });
    const birth = created().facts.find((f: { type: string }) => f.type === `${GX}Birth`);
    expect(birth).toEqual({ type: `${GX}Birth`, date: { original: "12 Mar 1820" }, place: { original: BOSTON, description: BOSTON_LINK } });
    expect(birth).not.toHaveProperty("attribution");
    expect(resolveStandardPlace).not.toHaveBeenCalled();
    expect(standardPlaceToRepId).not.toHaveBeenCalled();
    expect(repIdToStandardPlace).not.toHaveBeenCalled();
    expect(fake.sent("/platform/places")).toEqual([]);
  });

  it("a copy that makes the tree makes it public, with a created person as its starting person", async () => {
    install(base({ groups: [] }));
    const out = await copy({ familyTreeIds: ["KCHL-003"] });
    const id = out.persons[0].id!;
    expect(out.persons[0].created).toBe(true);
    const made = [...fake.state.trees.values()].find((t) => t.name === "AI Research")!;
    expect(created().personInfo).toEqual([{ treeId: made.id }]);
    expect(made).toMatchObject({ hidden: false, private: false, startingPersonId: id });
    expect(out.treeCreated).toMatch(/it is public on FamilySearch/);
  });
});

describe("user_tree_copy: what a copy writes", () => {
  it("links each new person by an update after the create, never in the create", async () => {
    install(base());
    const out = await copy({ familyTreeIds: ["KCHL-003"] });
    const id = out.persons[0].id!;
    expect(created()).not.toHaveProperty("tree-person-references");
    const link = fake.state.requests.find((r) => r.method === "POST" && pathOf(r) === `/platform/tree/persons/${id}`);
    expect(link?.body).toEqual({ persons: [{ id, "tree-person-references": [{ treePerson: { resourceId: "KCHL-003" } }] }] });
    expect(fake.state.persons.get(id)?.familyTreeId).toBe("KCHL-003");
    expect(fake.state.requests.indexOf(link!)).toBeGreaterThan(fake.state.requests.indexOf(creates()[0]));
  });

  it("copies names, sex and only the birth, christening, death and burial", async () => {
    install(base());
    await copy({ familyTreeIds: ["KFAT-001", "KCHL-003"] });
    const [fat, chl] = [created(0), created(1)];
    expect(fat.gender).toEqual({ type: `${GX}Male` });
    expect(fat.facts.map((f: { type: string }) => f.type).sort()).toEqual([`${GX}Birth`, `${GX}Death`]);
    expect(chl.names.map((n: { nameForms: Array<{ fullText: string }> }) => n.nameForms[0].fullText)).toEqual(["Amos Cartwright", "Amos J. Cartwright"]);
    expect(chl.names[0].preferred).toBe(true);
    expect(chl.facts.map((f: { type: string }) => f.type).sort()).toEqual([`${GX}Birth`, `${GX}Christening`]);
  });

  it("copies a second Birth Family Tree holds as `Birth (alternate)`, the primary one as the Birth", async () => {
    install(base());
    await copy({ familyTreeIds: ["KTWO-008"] });
    expect(created().facts).toEqual([
      { type: `${GX}Birth`, date: { original: "1831" } },
      { type: "data:,Birth%20(alternate)", date: { original: "1830" } },
    ]);
  });

  // A copy keeps Family Tree as it is: user_tree_save's duplicate check is for what the model
  // sends, not for a couple's facts Family Tree holds twice.
  it("copies a couple whose Family Tree record holds the same Marriage twice, with both facts", async () => {
    const twice = { ...marriage(), facts: [marriage().facts![0], { ...marriage().facts![0], id: "fm2" }] };
    install(base({ couples: [twice] }));
    const out = await copy({ familyTreeIds: ["KFAT-001", "KMOT-002"] });
    const [fat, mot] = out.persons.map((p) => p.id!);
    const couple = fake.state.couples.find((c) => [c.person1, c.person2].sort().join() === [fat, mot].sort().join());
    expect(couple?.facts?.filter((f) => f.type === "Marriage")).toHaveLength(2);
  });

  it("adds the couple with its facts and the parent-child record with each parent's subtype among the people copied", async () => {
    install(base());
    const out = await copy({ familyTreeIds: ["KFAT-001", "KMOT-002", "KCHL-003"] });
    const [fat, mot, chl] = out.persons.map((p) => p.id!);
    const couple = fake.state.couples.find((c) => [c.person1, c.person2].sort().join() === [fat, mot].sort().join());
    expect(couple?.facts).toEqual([expect.objectContaining({ type: "Marriage", date: "1848", place: SALEM, placeLink: SALEM_LINK })]);
    expect(couple?.facts?.[0]).not.toHaveProperty("reason");
    const records = fake.state.caprs.filter((c) => c.child === chl);
    expect(records).toHaveLength(1);
    const rec = records[0];
    expect([rec.parent1, rec.parent2].sort()).toEqual([fat, mot].sort());
    const motherSlot = rec.parent1 === mot ? "parent1Facts" : "parent2Facts";
    expect(rec[motherSlot]?.map((m) => m.type)).toEqual(["AdoptiveParent"]);
    expect(out.refused ?? out.unconfirmed ?? out.notSent).toBeUndefined();
  });

  it("joins a new person to a person already copied: the child's link names the saved father", async () => {
    install(base({ persons: [john(), savedFather(), ...familyTree()] }));
    const out = await copy({ familyTreeIds: ["KCHL-003"] });
    const chl = out.persons[0].id!;
    const records = fake.state.caprs.filter((c) => c.child === chl);
    expect(records.map((r) => [r.parent1, r.parent2])).toEqual([["PLNK-FAT", undefined]]);
    // The father already copied is left unchanged: nothing is written to him.
    expect(fake.writes().filter((r) => pathOf(r).startsWith("/platform/tree/persons/PLNK-FAT"))).toEqual([]);
  });

  it("adds no relationship between two people already copied: someone already copied is left unchanged", async () => {
    const savedMother = (): FakePerson => ({ ...mother(), id: "PLNK-MOT", tree: TREE, familyTreeId: "KMOT-002", facts: [] });
    install(base({ persons: [john(), savedFather(), savedMother(), ...familyTree()] }));
    const out = await copy({ familyTreeIds: ["KFAT-001", "KCHL-003"] });
    const chl = out.persons[1].id!;
    expect(out.persons.map((p) => p.created)).toEqual([false, true]);
    // Family Tree's couple of the two already copied is not added; the new child's links to them are.
    expect(fake.state.couples.filter((c) => [c.person1, c.person2].includes("PLNK-FAT"))).toEqual([]);
    const records = fake.state.caprs.filter((c) => c.child === chl);
    expect(records.flatMap((r) => [r.parent1, r.parent2]).filter(Boolean).sort()).toEqual(["PLNK-FAT", "PLNK-MOT"]);
  });

  it("a merged-away id asked alone is copied once, linked to the id it merged into", async () => {
    install(base({ mergedInto: { "KOLD-111": "KCHL-003" } }));
    const out = await copy({ familyTreeIds: ["KOLD-111"] });
    expect(creates()).toHaveLength(1);
    const id = out.persons[0].id!;
    expect(out.persons).toEqual([{ familyTreeId: "KOLD-111", id, created: true }]);
    expect(fake.state.persons.get(id)?.familyTreeId).toBe("KCHL-003");
    expect(out.warnings).toEqual([
      `KOLD-111 is KCHL-003 in Family Tree now (FamilySearch merged them): ${id} is linked to KCHL-003, and user_tree_find with familyTreeId KCHL-003 finds them.`,
    ]);
  });

  it("compares on the id Family Tree resolves to: a merged id and its survivor are one person", async () => {
    install(base({ mergedInto: { "KOLD-111": "KCHL-003" } }));
    const out = await copy({ familyTreeIds: ["KOLD-111", "KCHL-003"] });
    expect(creates()).toHaveLength(1);
    expect(out.persons.map((p) => [p.familyTreeId, p.created])).toEqual([
      ["KOLD-111", true],
      ["KCHL-003", false],
    ]);
    expect(out.persons[0].id).toBe(out.persons[1].id);
    expect(fake.state.persons.get(out.persons[0].id!)?.familyTreeId).toBe("KCHL-003");
    expect(out.warnings).toEqual([
      `KOLD-111 is KCHL-003 in Family Tree now (FamilySearch merged them): ${out.persons[0].id} is linked to KCHL-003, and user_tree_find with familyTreeId KCHL-003 finds them.`,
    ]);
  });

  it("the copy's answer passes on what FamilySearch refused that is not a person", async () => {
    install(
      base({
        intercept: async (r, next) =>
          r.method === "POST" && pathOf(r) === "/platform/tree/relationships" && r.body?.relationships
            ? new Response(null, { status: 400, headers: { warning: '400 FamilySearch "couple refused"' } })
            : next(),
      }),
    );
    const out = await copy({ familyTreeIds: ["KFAT-001", "KMOT-002"] });
    expect(out.persons.every((p) => p.created)).toBe(true);
    expect(out.refused).toEqual([{ what: `the couple of "KFAT-001" and "KMOT-002"`, reason: "couple refused" }]);
  });
});

describe("user_tree_copy: who is already copied, and the lock", () => {
  it("re-copying the very id copied before, after Family Tree merged it, creates nobody", async () => {
    const savedOld = (): FakePerson => ({ ...child(), id: "PLNK-OLD", tree: TREE, familyTreeId: "KOLD-111", facts: [] });
    install(base({ persons: [john(), savedOld(), ...familyTree()], mergedInto: { "KOLD-111": "KCHL-003" } }));
    const out = await copy({ familyTreeIds: ["KOLD-111"] });
    expect(fake.writes()).toEqual([]);
    expect(out.persons).toEqual([{ familyTreeId: "KOLD-111", id: "PLNK-OLD", created: false }]);
    // The answer claims no link that is not stored: PLNK-OLD is still linked to KOLD-111.
    expect(out.warnings).toEqual([
      "KOLD-111 is KCHL-003 in Family Tree now (FamilySearch merged them). PLNK-OLD is still linked to KOLD-111: save " +
        "their family_tree_id as KCHL-003 with user_tree_save, so user_tree_find and a later copy of KCHL-003 find them.",
    ]);
  });

  it("asking for a merged id and its survivor finds the person saved under the merged id", async () => {
    const savedOld = (): FakePerson => ({ ...child(), id: "PLNK-OLD", tree: TREE, familyTreeId: "KOLD-111", facts: [] });
    install(base({ persons: [john(), savedOld(), ...familyTree()], mergedInto: { "KOLD-111": "KCHL-003" } }));
    const out = await copy({ familyTreeIds: ["KCHL-003", "KOLD-111"] });
    expect(fake.writes()).toEqual([]);
    expect(out.persons).toEqual([
      { familyTreeId: "KCHL-003", id: "PLNK-OLD", created: false },
      { familyTreeId: "KOLD-111", id: "PLNK-OLD", created: false },
    ]);
    expect(out.warnings).toEqual([expect.stringMatching(/^KOLD-111 is KCHL-003 in Family Tree now .* PLNK-OLD is still linked to KOLD-111/)]);
  });

  it("two merged-away ids asked together each find their own saved person, and the answer says to merge them", async () => {
    const savedA = (): FakePerson => ({ ...child(), id: "PLNK-A", tree: TREE, familyTreeId: "KOLD-111", facts: [] });
    const savedB = (): FakePerson => ({ ...child(), id: "PLNK-B", tree: TREE, familyTreeId: "KOLD-222", facts: [] });
    install(base({ persons: [john(), savedA(), savedB(), ...familyTree()], mergedInto: { "KOLD-111": "KCHL-003", "KOLD-222": "KCHL-003" } }));
    const out = await copy({ familyTreeIds: ["KOLD-111", "KOLD-222"] });
    expect(fake.writes()).toEqual([]);
    expect(out.persons).toEqual([
      { familyTreeId: "KOLD-111", id: "PLNK-A", created: false },
      { familyTreeId: "KOLD-222", id: "PLNK-B", created: false },
    ]);
    expect(out.warnings).toEqual([
      "PLNK-A and PLNK-B are one person in Family Tree (KCHL-003): merge them with user_tree_merge.",
      expect.stringMatching(/^KOLD-111 is KCHL-003 in Family Tree now .* PLNK-A is still linked to KOLD-111/),
      expect.stringMatching(/^KOLD-222 is KCHL-003 in Family Tree now .* PLNK-B is still linked to KOLD-222/),
    ]);
  });

  it("a merged id asked beside another that a saved person is linked to: the answer claims no link it has not seen", async () => {
    const savedB = (): FakePerson => ({ ...child(), id: "PLNK-B", tree: TREE, familyTreeId: "KOLD-222", facts: [] });
    install(base({ persons: [john(), savedB(), ...familyTree()], mergedInto: { "KOLD-111": "KCHL-003", "KOLD-222": "KCHL-003" } }));
    const out = await copy({ familyTreeIds: ["KOLD-111", "KOLD-222"] });
    expect(fake.writes()).toEqual([]);
    expect(out.persons).toEqual([
      { familyTreeId: "KOLD-111", id: "PLNK-B", created: false },
      { familyTreeId: "KOLD-222", id: "PLNK-B", created: false },
    ]);
    expect(out.warnings).toEqual([
      "KOLD-111 is KCHL-003 in Family Tree now (FamilySearch merged them).",
      expect.stringMatching(/^KOLD-222 is KCHL-003 in Family Tree now .* PLNK-B is still linked to KOLD-222/),
    ]);
  });

  it("holds the researcher's lock for the whole call: a save started beside it waits until the copy is done", async () => {
    // Each answer waits a moment, so the two calls interleave as they would on the network.
    install(base({ onRequest: () => new Promise((r) => setTimeout(r, 1)) }));
    const { userTreeSaveTool } = await import("../../src/tools/user-tree-save.js");
    const [out] = await Promise.all([
      copy({ familyTreeIds: ["KCHL-003"] }),
      userTreeSaveTool({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] } as never, LOCAL),
    ]);
    expect(out.persons[0].created).toBe(true);
    const copyReads = fake.state.requests.filter((r) => r.url.includes("KCHL-003"));
    const lastOfCopy = Math.max(...fake.writes().filter((r) => !pathOf(r).includes("PSAV-JOHN")).map((r) => fake.state.requests.indexOf(r)));
    const firstOfSave = fake.state.requests.findIndex((r) => pathOf(r).includes("PSAV-JOHN"));
    expect(copyReads.length).toBeGreaterThan(0);
    expect(firstOfSave).toBeGreaterThan(lastOfCopy);
  });

  it("a second id asked for one person reads as that person's row, what went wrong included", async () => {
    install(
      base({
        mergedInto: { "KOLD-111": "KCHL-003" },
        intercept: async (r, next) =>
          r.method === "POST" && pathOf(r) === "/platform/tree/persons"
            ? new Response(null, { status: 400, headers: { warning: '400 FamilySearch "person refused"' } })
            : next(),
      }),
    );
    const out = await copy({ familyTreeIds: ["KOLD-111", "KCHL-003"] });
    expect(out.persons).toEqual([
      { familyTreeId: "KOLD-111", created: false, refused: "the new person: person refused" },
      { familyTreeId: "KCHL-003", created: false, refused: "the new person: person refused" },
    ]);
    // Nobody was made, so the answer claims no link.
    expect(out.warnings).toEqual(["KOLD-111 is KCHL-003 in Family Tree now (FamilySearch merged them)."]);
  });
});

describe("user_tree_copy: refused, unconfirmed and not sent", () => {
  it("a person copy could not create comes back in its row with FamilySearch's reason; the rest stay copied", async () => {
    install(
      base({
        intercept: async (r, next) =>
          r.method === "POST" && pathOf(r) === "/platform/tree/persons" && r.body.persons[0].names[0].nameForms[0].fullText === "Mary Ellis"
            ? new Response(null, { status: 400, headers: { warning: '400 FamilySearch "name refused"' } })
            : next(),
      }),
    );
    const out = await copy({ familyTreeIds: ["KFAT-001", "KMOT-002"] });
    expect(out.persons[0]).toMatchObject({ familyTreeId: "KFAT-001", created: true });
    expect(out.persons[1]).toEqual({ familyTreeId: "KMOT-002", created: false, refused: "the new person: name refused" });
  });

  it("a create whose answer is lost comes back unconfirmed, sent once, telling the model to look before copying again", async () => {
    install(
      base({
        intercept: async (r, next) => {
          if (r.method === "POST" && pathOf(r) === "/platform/tree/persons") {
            await next();
            throw new TypeError("fetch failed");
          }
          return next();
        },
      }),
    );
    const out = await copy({ familyTreeIds: ["KCHL-003"] });
    expect(creates()).toHaveLength(1);
    expect(out.persons[0].created).toBe(false);
    expect(out.persons[0].unconfirmed).toMatch(/not sent again.*with no link to Family Tree.*user_tree_find by name.*family_tree_id as KCHL-003/s);
  });

  it("a link FamilySearch refuses leaves the person created, and the row says to save the link", async () => {
    install(
      base({
        intercept: async (r, next) =>
          r.method === "POST" && /^\/platform\/tree\/persons\/PNEW-/.test(pathOf(r))
            ? new Response(null, { status: 400, headers: { warning: '400 FamilySearch "link refused"' } })
            : next(),
      }),
    );
    const out = await copy({ familyTreeIds: ["KCHL-003"] });
    expect(out.persons[0]).toMatchObject({ familyTreeId: "KCHL-003", created: true });
    expect(out.persons[0].refused).toMatch(/the link to Family Tree person KCHL-003: link refused/);
  });
});

describe("user_tree_copy: refused, unconfirmed and not sent, part way", () => {
  it("a link whose answer is lost leaves the person created, and the row says to check the link", async () => {
    install(
      base({
        intercept: async (r, next) => {
          if (r.method === "POST" && /^\/platform\/tree\/persons\/PNEW-/.test(pathOf(r))) {
            await next();
            throw new TypeError("fetch failed");
          }
          return next();
        },
      }),
    );
    const out = await copy({ familyTreeIds: ["KCHL-003"] });
    const id = out.persons[0].id!;
    expect(out.persons[0]).toMatchObject({ familyTreeId: "KCHL-003", created: true });
    expect(out.persons[0].unconfirmed).toMatch(
      new RegExp(`the link to Family Tree person KCHL-003: .*${id} is saved and may have no link: read them with user_tree_read`),
    );
    expect(fake.state.requests.filter((r) => r.method === "POST" && pathOf(r) === `/platform/tree/persons/${id}`)).toHaveLength(1);
  });

  it("a call whose time runs out before the creates sends none, and each row says so", async () => {
    let shift = 0;
    const realNow = Date.now.bind(Date);
    const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
    try {
      install(
        base({
          intercept: async (r, next) => {
            // The bulk read is the last read before the writes: the call's time is gone after it.
            if (r.url.includes("pids=")) shift = 60_000;
            return next();
          },
        }),
      );
      const out = await copy({ familyTreeIds: ["KFAT-001", "KMOT-002"] });
      expect(creates()).toEqual([]);
      for (const row of out.persons) {
        expect(row).toEqual({ familyTreeId: row.familyTreeId, created: false, notSent: "the new person: the call ran out of time before it was sent" });
      }
    } finally {
      now.mockRestore();
    }
  });

  it("a group read that fails throws, with nothing sent", async () => {
    install(base({ intercept: async (r, next) => (r.method === "GET" && pathOf(r) === "/platform/groups" ? new Response(null, { status: 403 }) : next()) }));
    await expect(copy({ familyTreeIds: ["KCHL-003"] })).rejects.toThrow(/403.*the researcher's groups/);
    expect(fake.writes()).toEqual([]);
  });

  it("a Family Tree read that fails with no routine answer throws, with nothing sent", async () => {
    install(base({ intercept: async (r, next) => (r.method === "GET" && pathOf(r) === "/platform/tree/persons/KMOT-002" ? new Response(null, { status: 403 }) : next()) }));
    await expect(copy({ familyTreeIds: ["KFAT-001", "KMOT-002"] })).rejects.toThrow(/KMOT-002 is restricted/);
    expect(fake.writes()).toEqual([]);
  });

  it("a copy that makes the tree and creates nobody says it is still hidden until a save or copy adds a person", async () => {
    install(
      base({
        groups: [],
        intercept: async (r, next) =>
          r.method === "POST" && pathOf(r) === "/platform/tree/persons"
            ? new Response(null, { status: 400, headers: { warning: '400 FamilySearch "person refused"' } })
            : next(),
      }),
    );
    const out = await copy({ familyTreeIds: ["KCHL-003"] });
    expect(out.treeCreated).toMatch(/still hidden \(no person was confirmed saved in it\): the next save or copy that adds a person makes it public/);
  });
});

describe("user_tree_copy: a copy that stops part way", () => {
  it("says the copy stopped, and leaves the tree it made hidden for the next save or copy", async () => {
    let made = 0;
    install(
      base({
        groups: [],
        intercept: async (r, next) => {
          if (r.method === "POST" && pathOf(r) === "/platform/tree/persons" && ++made === 2) throw new Error("the connection broke");
          return next();
        },
      }),
    );
    const out = await copy({ familyTreeIds: ["KFAT-001", "KMOT-002"] });
    expect(out.persons[0]).toMatchObject({ familyTreeId: "KFAT-001", created: true });
    expect(out.persons[1]).toMatchObject({ familyTreeId: "KMOT-002", created: false, notSent: expect.stringMatching(/the connection broke/) });
    expect(out.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^The copy stopped: the connection broke/)]));
    expect(out.treeCreated).toMatch(/still hidden \(the copy stopped before it was made public\): the next save or copy that adds a person makes it public/);
  });
});

describe("user_tree_copy: refused with nothing sent", () => {
  it("refuses an id whose read names the AI Research tree, sending nothing", async () => {
    install(base());
    await refusedWith(copy({ familyTreeIds: ["PSAV-JOHN"] }), /PSAV-JOHN is already in the researcher's AI Research tree.*user_tree_read/);
    expect(fake.writes()).toEqual([]);
  });

  it("refuses an id Family Tree does not hold, sending nothing", async () => {
    install(base());
    await refusedWith(copy({ familyTreeIds: ["KFAT-001", "KNOP-999"] }), /KNOP-999.*not found/);
    expect(fake.writes()).toEqual([]);
  });

  it("a bulk read that answers 204 for ids the tree has just listed stops the copy with nothing sent", async () => {
    install(base({ bulkStatus: 204 }));
    // The shared bulk read takes a 204 as the selection having moved (#5399), so the copy stops there.
    await expect(copy({ familyTreeIds: ["KCHL-003"] })).rejects.toThrow(/current tree changed during the read/);
    expect(fake.writes()).toEqual([]);
  });
  it("a wait for the lock past the call's deadline rejects with the lock message and sends nothing", async () => {
    install(base());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let release!: () => void;
    const held = withSessionLock(LOCAL, () => new Promise<void>((r) => (release = r)));
    try {
      let outcome = "pending";
      void copy({ familyTreeIds: ["KCHL-003"] }).then(
        () => (outcome = "resolved"),
        (e: Error) => (outcome = e.message),
      );
      await vi.advanceTimersByTimeAsync(39_000);
      expect(outcome).toBe("pending");
      expect(fake.state.requests).toEqual([]);
      // Read without awaiting the call: a call that never stops must not hang the test.
      await vi.advanceTimersByTimeAsync(1_001);
      expect(outcome).toBe(LOCK_WAIT_MESSAGE);
      expect(fake.state.requests).toEqual([]);
    } finally {
      release();
      await held;
      vi.useRealTimers();
    }
  });


  it("a person the tree still lists but FamilySearch no longer has is taken as removed, and the copy goes on", async () => {
    install(
      base({
        listAlso: ["PDEL-001", "PDEL-002"],
        // One removed person reads 404 by id (the fake has no such person), the other 410.
        intercept: async (r, next) => (r.method === "GET" && pathOf(r) === "/platform/tree/persons/PDEL-002" ? new Response(null, { status: 410 }) : next()),
      }),
    );
    const out = await copy({ familyTreeIds: ["KCHL-003"] });
    expect(out.persons[0]).toMatchObject({ familyTreeId: "KCHL-003", created: true });
    expect(fake.sent("/platform/tree/persons/PDEL-001")).toHaveLength(1);
    expect(fake.sent("/platform/tree/persons/PDEL-002")).toHaveLength(1);
  });

  it("a person the bulk read left out who answers 204 by id stops the copy: only a 404 or a 410 says they are gone", async () => {
    install(base({ persons: [john(), savedFather(), ...familyTree()], listAlso: ["PLNK-FAT"], hiddenFromResearcher: ["KHID-005", "PLNK-FAT"] }));
    await expect(copy({ familyTreeIds: ["KFAT-001"] })).rejects.toThrow(/left out PLNK-FAT, and a read of them by id did not say they are gone \(FamilySearch answered 204\).*Nothing was sent/);
    expect(fake.writes()).toEqual([]);
  });

  it("a call whose time runs out before the bulk read of the tree says so, with nothing sent", async () => {
    let shift = 0;
    const realNow = Date.now.bind(Date);
    const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
    try {
      install(base({ intercept: async (r, next) => (pathOf(r) === `/platform/trees/${TREE}/persons` ? ((shift = 60_000), next()) : next()) }));
      await expect(copy({ familyTreeIds: ["KCHL-003"] })).rejects.toThrow(/time ran out before the bulk read of the researcher's AI Research tree read the 1 person it lists.*Nothing was sent/);
      expect(fake.writes()).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it("a call whose time runs out reading the left-out people by id says so, with nothing sent", async () => {
    let shift = 0;
    const realNow = Date.now.bind(Date);
    const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
    const gone = Array.from({ length: 10 }, (_, i) => `PDX-${String(i).padStart(3, "0")}`);
    try {
      install(
        base({
          listAlso: gone,
          intercept: async (r, next) => {
            if (r.method === "GET" && pathOf(r).startsWith("/platform/tree/persons/PDX-")) {
              shift = 60_000;
              return new Response(null, { status: 410 });
            }
            return next();
          },
        }),
      );
      await expect(copy({ familyTreeIds: ["KCHL-003"] })).rejects.toThrow(/time ran out reading by id the 10 people .* bulk read left out.*Nothing was sent/);
      expect(fake.writes()).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it("no new read by id starts once one has failed, and none runs after the copy answers", async () => {
    const gone = Array.from({ length: 30 }, (_, i) => `PDX-${String(i).padStart(3, "0")}`);
    install(
      base({
        listAlso: gone,
        intercept: async (r, next) => {
          // The server's shared request budget refusing a read: not retried, so it fails at once.
          if (r.method === "GET" && pathOf(r) === "/platform/tree/persons/PDX-000") throw markFsRefusal(new Error("the request budget is spent"));
          if (r.method === "GET" && pathOf(r).startsWith("/platform/tree/persons/PDX-")) {
            await new Promise((x) => setTimeout(x, 20));
            return new Response(null, { status: 410 });
          }
          return next();
        },
      }),
    );
    await expect(copy({ familyTreeIds: ["KCHL-003"] })).rejects.toThrow(/the request budget is spent/);
    const atAnswer = fake.sent("/platform/tree/persons/PDX-").length;
    await new Promise((x) => setTimeout(x, 100));
    expect(atAnswer).toBeLessThanOrEqual(8);
    expect(fake.sent("/platform/tree/persons/PDX-")).toHaveLength(atAnswer);
    expect(fake.writes()).toEqual([]);
  });

  it("no new read by id starts once one person is found still in the tree", async () => {
    const saved = Array.from({ length: 30 }, (_, i): FakePerson => ({ ...john(), id: `PSAV-${String(i).padStart(3, "0")}` }));
    // A bulk read that answers 200 and leaves every listed person out.
    const bulkLeavesAllOut = async (r: FakeRequest, next: () => Promise<Response>) =>
      r.method === "GET" && pathOf(r) === "/platform/tree/persons" && new URL(r.url).searchParams.has("pids")
        ? new Response(JSON.stringify({ persons: [] }), { status: 200 })
        : next();
    install(base({ persons: [...saved, ...familyTree()], intercept: bulkLeavesAllOut }));
    await expect(copy({ familyTreeIds: ["KCHL-003"] })).rejects.toThrow(/did not say they are gone \(FamilySearch answered 200\)/);
    expect(fake.sent("/platform/tree/persons/PSAV-").length).toBeLessThanOrEqual(8);
  });

  it("refuses more than 5 ids, none, a blank one and a key it does not take", async () => {
    install(base());
    await refusedWith(copy({ familyTreeIds: ["A", "B", "C", "D", "E", "F"] }), /at most 5 people a call, and this call has 6/);
    await refusedWith(copy({ familyTreeIds: [] }), /familyTreeIds.*1 to 5/);
    await refusedWith(copy({}), /familyTreeIds.*1 to 5/);
    await refusedWith(copy({ familyTreeIds: ["KFAT-001", " "] }), /familyTreeIds\[1\] must be a Family Tree person id/);
    await refusedWith(copy({ familyTreeIds: ["KFAT-001"], personIds: ["x"] }), /`personIds`: this tool does not take it/);
    expect(fake.state.requests).toEqual([]);
  });
});

describe("user_tree_copy through the server", () => {
  afterEach(() => {
    vi.doUnmock("../../src/tool-schemas.js");
    vi.resetModules();
  });

  it("the answer carries no reminder while user_tree_note is not on the tool list", async () => {
    install(base());
    vi.resetModules();
    vi.doMock("../../src/tool-schemas.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../src/tool-schemas.js")>();
      return { ...actual, allToolSchemas: actual.allToolSchemas.filter((x) => x.name !== "user_tree_note") };
    });
    const { callTool } = await import("../helpers/call-tool.js");
    const out = await callTool("user_tree_copy", { familyTreeIds: ["KCHL-003"] });
    expect(out.isError).toBe(false);
    const body = JSON.parse(out.text);
    expect(body).not.toHaveProperty("reminder");
    expect(body.persons[0]).toMatchObject({ familyTreeId: "KCHL-003", created: true });
  });

  it("the answer begins with the copy's reminder", async () => {
    install(base());
    const { callTool } = await import("../helpers/call-tool.js");
    const { COPY_REMINDER } = await import("../../src/utils/note-reminder.js");
    const out = await callTool("user_tree_copy", { familyTreeIds: ["KCHL-003"] });
    expect(out.isError).toBe(false);
    const body = JSON.parse(out.text);
    expect(Object.keys(body)[0]).toBe("reminder");
    expect(body.reminder).toBe(COPY_REMINDER);
    expect(body.persons[0]).toMatchObject({ familyTreeId: "KCHL-003", created: true });
  });

  // Someone the tree held before the call: a new note would sit beside the one already on them.
  it("the answer for someone already in the tree tells the model to read their notes first", async () => {
    install(base({ persons: [john(), savedFather(), ...familyTree()] }));
    const { callTool } = await import("../helpers/call-tool.js");
    const { COPY_EXISTING_REMINDER } = await import("../../src/utils/note-reminder.js");
    const out = await callTool("user_tree_copy", { familyTreeIds: ["KFAT-001"] });
    const body = JSON.parse(out.text);
    expect(body.persons).toEqual([{ familyTreeId: "KFAT-001", id: "PLNK-FAT", created: false }]);
    expect(body.reminder).toBe(COPY_EXISTING_REMINDER);
  });

  it("a copy that makes one person and finds another already saved gets the already-in-tree reminder", async () => {
    install(base({ persons: [john(), savedFather(), ...familyTree()] }));
    const { callTool } = await import("../helpers/call-tool.js");
    const { COPY_EXISTING_REMINDER } = await import("../../src/utils/note-reminder.js");
    const out = await callTool("user_tree_copy", { familyTreeIds: ["KCHL-003", "KFAT-001"] });
    const body = JSON.parse(out.text);
    expect(body.persons.map((r: { created: boolean }) => r.created)).toEqual([true, false]);
    expect(body.reminder).toBe(COPY_EXISTING_REMINDER);
  });

  // A merged id and its survivor are one person: the second row repeats the first, created: false.
  it("a new person asked for by a merged id and its survivor is not taken for someone already saved", async () => {
    install(base({ mergedInto: { "KOLD-111": "KCHL-003" } }));
    const { callTool } = await import("../helpers/call-tool.js");
    const { COPY_REMINDER } = await import("../../src/utils/note-reminder.js");
    const out = await callTool("user_tree_copy", { familyTreeIds: ["KCHL-003", "KOLD-111"] });
    const body = JSON.parse(out.text);
    expect(body.persons).toHaveLength(2);
    expect(body.persons[0]).toMatchObject({ familyTreeId: "KCHL-003", created: true });
    expect(body.persons[1]).toEqual({ familyTreeId: "KOLD-111", id: body.persons[0].id, created: false });
    expect(body.reminder).toBe(COPY_REMINDER);
  });

  it("while user_tree_read is not on the tool list, someone already saved gets the plain copy reminder", async () => {
    install(base({ persons: [john(), savedFather(), ...familyTree()] }));
    vi.resetModules();
    vi.doMock("../../src/tool-schemas.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../src/tool-schemas.js")>();
      return { ...actual, allToolSchemas: actual.allToolSchemas.filter((x) => x.name !== "user_tree_read") };
    });
    const { callTool } = await import("../helpers/call-tool.js");
    const { COPY_REMINDER } = await import("../../src/utils/note-reminder.js");
    const out = await callTool("user_tree_copy", { familyTreeIds: ["KFAT-001"] });
    const body = JSON.parse(out.text);
    expect(body.persons[0]).toMatchObject({ familyTreeId: "KFAT-001", created: false });
    expect(body.reminder).toBe(COPY_REMINDER);
  });

  it("a copied person reads back through user_tree_read by their Family Tree id, with their relationships", async () => {
    install(base());
    const out = await copy({ familyTreeIds: ["KFAT-001", "KMOT-002", "KCHL-003"] });
    const read = await userTreeReadTool({ personIds: ["KCHL-003"] }, LOCAL);
    expect(read.persons[0]).toMatchObject({ id: out.persons[2].id, family_tree_id: "KCHL-003" });
    const parents = read.relationships.filter((r) => r.type === "ParentChild" && r.child === out.persons[2].id).map((r) => r.parent);
    expect(parents.sort()).toEqual([out.persons[0].id, out.persons[1].id].sort());
  });
});

describe("user_tree_copy in a lite e2e run (userTreeName, treeFixture)", () => {
  const RUN_TREE = "AI Research lite 0a1b2c3d lite-home-tree-x1";
  const groupPosts = () =>
    fake.state.requests.filter((r) => r.method === "POST" && pathOf(r) === "/platform/groups").map((r) => r.body.groups[0].name);
  const treePosts = () =>
    fake.state.requests.filter((r) => r.method === "POST" && pathOf(r) === "/platform/trees").map((r) => r.body.trees[0].name);

  it("makes the run's own tree beside the researcher's AI Research tree, and writes nothing to theirs", async () => {
    install(base());
    await userTreeCopyTool({ familyTreeIds: ["KMOT-002"] } as never, localPrincipal({ userTreeName: RUN_TREE }));
    expect(groupPosts()).toEqual([RUN_TREE]);
    expect(treePosts()).toEqual([RUN_TREE]);
    expect(creates()).toHaveLength(1);
    expect(created().personInfo[0].treeId).not.toBe(TREE);
  });

  it("copies the person the run's starting tree holds, not live Family Tree's", async () => {
    install(base());
    const startingTree = {
      persons: [
        {
          id: "KMOT-002",
          gender: "Female",
          living: false,
          names: [{ given: "Startingtree", surname: "Mother", preferred: true }],
          facts: [{ type: "Birth", date: "1825", standard_date: "1825" }],
        },
      ],
      relationships: [],
      sources: [],
    };
    await userTreeCopyTool(
      { familyTreeIds: ["KMOT-002"] } as never,
      localPrincipal({ userTreeName: RUN_TREE, treeFixture: startingTree }),
    );
    expect(JSON.stringify(created().names)).toContain("Startingtree");
    expect(JSON.stringify(created().names)).not.toContain("Ellis");
  });
});
