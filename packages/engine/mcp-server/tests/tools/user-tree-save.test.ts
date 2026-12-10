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
  };
});

import { getValidToken } from "../../src/auth/refresh.js";
import { LOCAL } from "../../src/auth/principal.js";
import { readFileSync } from "node:fs";
import { userTreeSaveTool, countedYear, isDeceased, GENDERS } from "../../src/tools/user-tree-save.js";
import { userTreeReadTool } from "../../src/tools/user-tree-read.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { resolveStandardPlace, standardPlaceToRepId } from "../../src/utils/place-resolver.js";
import { SESSION_TREE_URL } from "../../src/utils/session-tree.js";
import type { UserTreeSaveResult } from "../../src/types/user-tree.js";
import {
  FAMILY_TREE,
  createFakeFamilySearch,
  type FakeFamilySearch,
  type FakeOptions,
  type FakePerson,
  type FakeRequest,
} from "../helpers/fake-user-tree-fs.js";

const API = "https://api.familysearch.org";
const GX = "http://gedcomx.org/";
const TREE = "9NMM-TREE";
const GROUP = { id: "9MMN-GRP", name: "AI Research", treeIds: [TREE] };
const THIS_YEAR = new Date().getUTCFullYear();

/** A deceased man already saved in the AI Research tree. */
const john = (): FakePerson => ({
  id: "PSAV-JOHN",
  tree: TREE,
  gender: "Male",
  living: false,
  names: [
    { id: "n-pref", given: "John", surname: "Doe", preferred: true },
    { id: "n-alt", given: "Johnny", surname: "Doe" },
  ],
  facts: [
    { id: "f-birth", type: "Birth", date: "3 Feb 1801", place: "Boston" },
    { id: "f-death", type: "Death", date: "1870" },
    { id: "f-res", type: "Residence", date: "1850", place: "Boston" },
  ],
});
/** A Family Tree person: a write by id would reach them (probe). */
const familyTreePerson = (): FakePerson => ({
  id: "KWZZ-999",
  tree: FAMILY_TREE,
  gender: "Male",
  names: [{ id: "x-name", given: "Real", surname: "Person", preferred: true }],
  facts: [{ id: "x-birth", type: "Birth", date: "1850" }],
});
/** A person of another user tree of the researcher's. */
const otherTreePerson = (): FakePerson => ({
  id: "POTH-111",
  tree: "9OTH-TREE",
  gender: "Female",
  names: [{ id: "o-name", given: "Other", surname: "Tree", preferred: true }],
});

let fake: FakeFamilySearch;
function install(opts: FakeOptions): FakeFamilySearch {
  fake = createFakeFamilySearch(opts);
  vi.stubGlobal("fetch", vi.fn(fake.fetch));
  return fake;
}

const base = (extra: FakeOptions = {}): FakeOptions => ({
  groups: [GROUP],
  persons: [john(), familyTreePerson(), otherTreePerson()],
  ...extra,
});

const save = (input: unknown): Promise<UserTreeSaveResult> => userTreeSaveTool(input as never, LOCAL);
const onlyGets = () => fake.state.requests.every((r) => r.method === "GET");
const creates = () => fake.state.requests.filter((r) => r.method === "POST" && new URL(r.url).pathname === "/platform/tree/persons");
const deletes = () => fake.state.requests.filter((r) => r.method === "DELETE");
const factPosts = (pid: string) =>
  fake.state.requests.filter((r) => r.method === "POST" && new URL(r.url).pathname === `/platform/tree/persons/${pid}` && r.body?.persons?.[0]?.facts);
const person = (id: string) => fake.state.persons.get(id)!;

beforeEach(() => {
  vi.mocked(getValidToken).mockReset();
  vi.mocked(getValidToken).mockResolvedValue("test-token");
  vi.mocked(resolveStandardPlace).mockReset().mockResolvedValue(null);
  vi.mocked(standardPlaceToRepId).mockReset().mockResolvedValue(null);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ─── Named test 1: a save naming a Family Tree person sends nothing ─────────

describe("rule 1: every person the call names is read first, and must be in the AI Research tree", () => {
  it("the fake lets a write by id reach a Family Tree person, as production does", async () => {
    install(base());
    const res = await fake.fetch(`${API}/platform/tree/persons/KWZZ-999`, {
      method: "POST",
      body: JSON.stringify({ persons: [{ id: "KWZZ-999", facts: [{ type: `${GX}Occupation`, value: "Farmer" }] }] }),
    });
    expect(res.status).toBe(200);
    expect(person("KWZZ-999").facts!.some((f) => f.type === "Occupation")).toBe(true);
  });

  it.each([
    ["a change to a Family Tree person", { persons: [{ id: "KWZZ-999", facts: [{ type: "Occupation", value: "Farmer" }] }] }],
    ["the removal of a Family Tree person", { removePersonIds: ["KWZZ-999"] }],
    ["a change to a person of another tree", { persons: [{ id: "POTH-111", notes: [{ title: "A note", text: "Text" }] }] }],
    ["a person who does not exist", { persons: [{ id: "PZZZ-000", facts: [{ type: "Occupation", value: "Farmer" }] }] }],
    [
      "a saved person and a Family Tree person together",
      { persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }, { id: "KWZZ-999", gender: "Female" }] },
    ],
    ["a Family Tree person beside a new person", { persons: [{ key: "new", gender: "Male", names: [{ given: "A", surname: "B" }] }], removePersonIds: ["KWZZ-999"] }],
  ])("%s is refused with nothing but GETs sent", async (_label, input) => {
    install(base());
    const before = structuredClone([...fake.state.persons.values()]);
    await expect(save(input)).rejects.toBeInstanceOf(RoutineAnswer);
    expect(onlyGets()).toBe(true);
    expect([...fake.state.persons.values()]).toEqual(before);
  });

  it("names the people outside the tree and says nothing was sent", async () => {
    install(base());
    await expect(save({ persons: [{ id: "KWZZ-999", gender: "Female" }] })).rejects.toThrow(/KWZZ-999 is not in the researcher's AI Research tree.*Nothing was sent/s);
  });

  it.each([
    ["a fact id not on the person", { id: "PSAV-JOHN", facts: [{ id: "x-birth", date: "1851" }] }],
    ["a name id not on the person", { id: "PSAV-JOHN", names: [{ id: "x-name", given: "X" }] }],
    ["a note id not on the person", { id: "PSAV-JOHN", notes: [{ id: "note-x", text: "changed" }] }],
    ["a removal of an id not on the person", { id: "PSAV-JOHN", remove: ["x-birth"] }],
    ["a removal of the preferred name", { id: "PSAV-JOHN", remove: ["n-pref"] }],
    ["a preferred-name move beside a change to the preferred name", { id: "PSAV-JOHN", names: [{ id: "n-alt", preferred: true }, { id: "n-pref", given: "Jon" }] }],
    ["two names sent with preferred: true", { id: "PSAV-JOHN", names: [{ id: "n-alt", preferred: true }, { given: "Jack", surname: "Doe", preferred: true }] }],
    ["a fact changed and removed at once", { id: "PSAV-JOHN", facts: [{ id: "f-res", date: "1851" }], remove: ["f-res"] }],
    ["a Residence turned into a Birth", { id: "PSAV-JOHN", facts: [{ id: "f-res", type: "Birth" }] }],
  ])("%s is refused with nothing sent", async (_label, p) => {
    install(base());
    await expect(save({ persons: [p] })).rejects.toBeInstanceOf(RoutineAnswer);
    expect(onlyGets()).toBe(true);
  });

  it("with no AI Research tree, a save naming any id is refused and no tree is made", async () => {
    install({ persons: [familyTreePerson()] });
    await expect(save({ persons: [{ id: "KWZZ-999", gender: "Female" }] })).rejects.toBeInstanceOf(RoutineAnswer);
    expect(onlyGets()).toBe(true);
  });
});

describe("the advertised schema", () => {
  it("takes the genders simplified GedcomX has, and no others", () => {
    const enums = JSON.parse(readFileSync(new URL("../../../../../docs/specs/schemas/enums.schema.json", import.meta.url), "utf8"));
    expect([...GENDERS].sort()).toEqual([...enums.$defs.gender.enum].sort());
  });
});

describe("input that is refused before anything is read", () => {
  it.each([
    ["six people", { persons: Array.from({ length: 6 }, (_, i) => ({ key: `p${i}`, gender: "Male", names: [{ given: "A", surname: `B${i}` }] })) }],
    ["nothing at all", {}],
    ["a new person with no gender", { persons: [{ names: [{ given: "A", surname: "B" }] }] }],
    ["a new person with no name", { persons: [{ gender: "Male" }] }],
    ["sources on a person", { persons: [{ id: "PSAV-JOHN", sources: [{ ref: "S1" }] }] }],
    ["sources on a fact", { persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper", sources: [{ ref: "S1" }] }] }] }],
    ["a data: fact type", { persons: [{ id: "PSAV-JOHN", facts: [{ type: "data:,Will", value: "x" }] }] }],
    ["a note over 10,000 characters", { persons: [{ id: "PSAV-JOHN", notes: [{ title: "Long", text: "x".repeat(10_001) }] }] }],
    ["a note with no title", { persons: [{ id: "PSAV-JOHN", notes: [{ text: "x" }] }] }],
    ["a person changed and removed", { persons: [{ id: "PSAV-JOHN", gender: "Male" }], removePersonIds: ["PSAV-JOHN"] }],
  ])("%s", async (_label, input) => {
    install(base());
    await expect(save(input)).rejects.toBeInstanceOf(RoutineAnswer);
    expect(fake.state.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });
});

// ─── Named test 2: each create names the tree in its body ─────────────────────

describe("rule 2: each create names the AI Research tree in its body", () => {
  it("names the tree in every create and never reads or sets the session's current tree", async () => {
    install(base());
    const out = await save({
      persons: [
        { key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Birth", date: "1820" }] },
        { key: "b", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] },
        { id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] },
      ],
    });
    const made = creates();
    expect(made).toHaveLength(2);
    for (const c of made) expect(c.body.persons[0].personInfo).toEqual([{ treeId: TREE }]);
    for (const key of ["a", "b"]) expect(person(out.persons.find((p) => p.key === key)!.id).tree).toBe(TREE);
    expect(fake.state.requests.filter((r) => r.url === SESSION_TREE_URL)).toEqual([]);
    expect(fake.state.current).toBe(FAMILY_TREE);
    expect(deletes()).toEqual([]);
  });

  it("a create naming a tree FamilySearch no longer has is refused, and nobody is created", async () => {
    install({ groups: [{ id: "G", name: "AI Research", treeIds: ["9DEL-TREE"] }], deletedTrees: ["9DEL-TREE"] });
    fake.state.trees.delete("9DEL-TREE");
    const out = await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }] }] });
    expect(out.refused?.[0]).toMatchObject({ person: "a", reason: "Entity is restricted by tree access" });
    expect(fake.state.persons.size).toBe(0);
  });
});

// ─── Named test 3: each person is read once ─────────────────────────────────

describe("a save reads each person once", () => {
  const personReads = (pid: string) =>
    fake.state.requests.filter((r) => r.method === "GET" && new URL(r.url).pathname === `/platform/tree/persons/${pid}`);
  const writesOf = (pid: string) =>
    fake.state.requests.filter((r) => r.method !== "GET" && new URL(r.url).pathname.startsWith(`/platform/tree/persons/${pid}`));

  it("a save that changes a person already in the tree reads that person once, before the write, and a save that creates a person reads them once, after", async () => {
    install(base());
    const out = await save({
      persons: [
        {
          id: "PSAV-JOHN",
          gender: "Male",
          names: [{ id: "n-alt", preferred: true }],
          facts: [{ type: "Occupation", value: "Cooper" }, { id: "f-res", date: "1851" }, { type: "Death", date: "1871" }],
          notes: [{ title: "Census", text: "In Boston in 1850." }],
          remove: ["f-birth"],
        },
        { key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }, { given: "Zebulon", surname: "Aitest" }], facts: [{ type: "Birth", date: "1820" }], notes: [{ title: "N", text: "T" }] },
      ],
    });
    const reqs = fake.state.requests;
    const johnReads = personReads("PSAV-JOHN");
    expect(johnReads).toHaveLength(1);
    expect(writesOf("PSAV-JOHN").length).toBeGreaterThan(0);
    for (const w of writesOf("PSAV-JOHN")) expect(reqs.indexOf(w)).toBeGreaterThan(reqs.indexOf(johnReads[0]));
    const zebId = out.persons.find((p) => p.key === "a")!.id;
    const zebReads = personReads(zebId);
    expect(zebReads).toHaveLength(1);
    for (const w of [...creates(), ...writesOf(zebId)]) expect(reqs.indexOf(w)).toBeLessThan(reqs.indexOf(zebReads[0]));
    // Rule 1's read of the notes of a person whose removals may name a note is before any write; none after.
    const firstWrite = reqs.findIndex((r) => r.method !== "GET");
    expect(reqs.slice(firstWrite).filter((r) => r.method === "GET" && new URL(r.url).pathname.endsWith("/notes"))).toEqual([]);

    // The answer is what the tree holds, ids included, without the reads.
    const saved = out.persons.find((p) => p.id === "PSAV-JOHN")!;
    const stored = person("PSAV-JOHN");
    expect(saved.facts!.map((f) => f.id).sort()).toEqual(stored.facts!.map((f) => f.id).sort());
    expect(saved.names.map((n) => n.id).sort()).toEqual(stored.names.map((n) => n.id).sort());
    expect(saved.names[0]).toMatchObject({ given: "Johnny", preferred: true });
    expect(saved.living).toBe(false);
    expect(saved.notes).toEqual([{ id: expect.any(String), title: "Census" }]);
    const zeb = out.persons.find((p) => p.key === "a")!;
    expect(zeb.names.every((n) => n.id)).toBe(true);
    expect(zeb.facts![0].id).toBeDefined();
    expect(zeb.notes).toEqual([{ id: expect.any(String), title: "N" }]);
  });
});

// ─── Named test 3: a create whose answer is lost is not sent twice ──────────

describe("a create whose answer is lost is not sent twice", () => {
  const loseCreate = (landed: boolean): FakeOptions["intercept"] => async (r, next) => {
    if (r.method === "POST" && new URL(r.url).pathname === "/platform/tree/persons") {
      if (landed) await next();
      throw new TypeError("fetch failed");
    }
    return next();
  };

  it.each([
    ["landed", true],
    ["did not land", false],
  ])("a lost create that %s is sent once, reported unconfirmed, and nothing that depends on the person is sent", async (_, landed) => {
    install(base({ intercept: loseCreate(landed) }));
    const before = new Set(fake.state.persons.keys());
    const out = await save({
      persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], notes: [{ title: "N", text: "T" }], family_tree_id: "KWZZ-999" }],
    });
    expect(creates()).toHaveLength(1);
    expect(out.unconfirmed).toEqual([
      { person: "a", what: "the new person", reason: expect.stringMatching(/user_tree_find.*save the rest onto that id; do not add them again/) },
    ]);
    expect(out.notSent).toEqual([
      expect.objectContaining({ person: "a", what: "the link to Family Tree person KWZZ-999" }),
      expect.objectContaining({ person: "a", what: 'the note "N"' }),
    ]);
    expect(out.persons).toEqual([]);
    expect(fake.state.requests.filter((r) => new URL(r.url).pathname === `/platform/trees/${TREE}/persons`)).toEqual([]);
    expect(fake.writes()).toEqual(creates());
    const made = [...fake.state.persons.keys()].filter((id) => !before.has(id));
    expect(made).toHaveLength(landed ? 1 : 0);
    for (const id of made) {
      expect(fake.state.notes[id] ?? []).toEqual([]);
      expect(person(id).familyTreeId).toBeUndefined();
    }
  });
});

// ─── One lock for the whole save ──────────────────────────────────────────

describe("one lock for the researcher, held for the whole save", () => {
  it("two saves started together on one person never interleave their writes", async () => {
    const order: string[] = [];
    install(
      base({
        onRequest: async (r: FakeRequest) => {
          if (r.method === "GET") return;
          order.push(r.url.includes("/notes") ? "notes" : "facts");
          await new Promise((res) => setTimeout(res, 5));
        },
      }),
    );
    await Promise.all([
      save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }, { type: "Religion", value: "Quaker" }] }] }),
      save({ persons: [{ id: "PSAV-JOHN", notes: [{ title: "One", text: "1" }, { title: "Two", text: "2" }] }] }),
    ]);
    expect(order).toHaveLength(4);
    expect([order.join(","), order.join(",")]).toContainEqual(expect.stringMatching(/^(facts,facts,notes,notes|notes,notes,facts,facts)$/));
  });

  it("a save releases the lock, so user_tree_find's bulk read runs after it", async () => {
    install(base());
    await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "John", surname: "Doe" }], facts: [{ type: "Birth", date: "1803" }] }] });
    const { userTreeFindTool } = await import("../../src/tools/user-tree-find.js");
    const found = await userTreeFindTool({ name: "Doe" }, LOCAL);
    expect(found.rows.map((r) => r.id)).toContain("PSAV-JOHN");
  });
});

// ─── People ───────────────────────────────────────────────────────────────

describe("a new person", () => {
  it("is sent with names in parts, the preferred one marked, facts typed, and a custom type as data:", async () => {
    install(base());
    await save({
      persons: [
        {
          key: "a",
          gender: "Male",
          names: [{ given: "Zeb", surname: "Aitest" }, { given: "Zebulon", surname: "Aitest", preferred: true }],
          facts: [
            { type: "birth", date: "about 1801", place: "Ohio" },
            { type: "Will", date: "12 March 1869", value: "Left the farm to his son" },
            { type: "Occupation", value: "Cooper" },
          ],
        },
      ],
    });
    const sent = creates()[0].body.persons[0];
    expect(sent.gender).toEqual({ type: `${GX}Male` });
    expect(sent.names.map((n: any) => [n.preferred ?? false, n.nameForms[0].parts.map((p: any) => p.value)])).toEqual([
      [false, ["Zeb", "Aitest"]],
      [true, ["Zebulon", "Aitest"]],
    ]);
    const byType = Object.fromEntries(sent.facts.map((f: any) => [f.type, f]));
    expect(byType[`${GX}Birth`].date).toEqual({ original: "about 1801" });
    expect(byType[`${GX}Birth`].place).toEqual({ original: "Ohio" });
    expect(byType["data:,Will"]).toMatchObject({ date: { original: "12 March 1869" }, value: "Left the farm to his son" });
    expect(byType[`${GX}Occupation`]).toMatchObject({ value: "Cooper" });
  });

  // ─── Named test 4: a date is sent as written ───────────────────────────────
  it("a date is sent as written, and a read returns it with `standard_date`", async () => {
    install(base());
    const dates = { Birth: "abt 12 Mar 1899, probably", Residence: "Mar qtr 1851", Occupation: "the winter after the fire" };
    const out = await save({
      persons: [
        {
          key: "a",
          gender: "Male",
          names: [{ given: "Zeb", surname: "Aitest" }],
          facts: [
            { type: "Birth", date: ` ${dates.Birth} ` },
            { type: "Residence", date: dates.Residence, place: "Boston" },
            { type: "Occupation", date: dates.Occupation, value: "Cooper" },
          ],
        },
        { id: "PSAV-JOHN", facts: [{ id: "f-res", date: dates.Residence }] },
      ],
    });
    const sent = creates()[0].body.persons[0].facts.map((f: any) => f.date.original);
    expect(sent).toEqual([dates.Birth, dates.Residence, dates.Occupation]);
    expect(factPosts("PSAV-JOHN")[0].body.persons[0].facts[0].date).toEqual({ original: dates.Residence });
    const id = out.persons.find((p) => p.key === "a")!.id;
    const read = (await userTreeReadTool({ personIds: [id, "PSAV-JOHN"] } as never, LOCAL)).persons;
    const byType = Object.fromEntries(read[0].facts!.map((f) => [f.type, f]));
    expect(byType.Birth).toMatchObject({ date: dates.Birth, standard_date: "Abt 12 Mar 1899" });
    expect(byType.Residence).toMatchObject({ date: dates.Residence, standard_date: "Mar 1851" });
    expect(byType.Occupation.date).toBe(dates.Occupation);
    expect(byType.Occupation).not.toHaveProperty("standard_date");
    expect(read[1].facts!.find((f) => f.id === "f-res")).toMatchObject({ date: dates.Residence, standard_date: "Mar 1851" });
  });

  it("links a resolved place by its description, giving a one-name place the person's other places", async () => {
    vi.mocked(resolveStandardPlace).mockImplementation(async (text) => (text === "Boston" ? "Boston, Suffolk, Massachusetts, United States" : null));
    vi.mocked(standardPlaceToRepId).mockResolvedValue("1234");
    install(base());
    await save({
      persons: [
        {
          key: "a",
          gender: "Male",
          names: [{ given: "Zeb", surname: "Aitest" }],
          facts: [
            { type: "Birth", date: "1801", place: "Boston" },
            { type: "Residence", date: "1850", place: "Boston, Suffolk, Massachusetts" },
          ],
        },
      ],
    });
    const birth = creates()[0].body.persons[0].facts.find((f: any) => f.type === `${GX}Birth`);
    expect(birth.place).toEqual({ original: "Boston", description: `${API}/platform/places/description/1234` });
    expect(resolveStandardPlace).toHaveBeenCalledWith("Boston", expect.objectContaining({ contextPlaces: ["Boston, Suffolk, Massachusetts"] }));
    const opts = vi.mocked(resolveStandardPlace).mock.calls[0][1]!;
    expect(opts.recordCountry).toBeUndefined();
  });

  it("does not send a Residence with a date and neither place nor value, and saves the rest", async () => {
    install(base());
    const out = await save({
      persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Birth", date: "1801" }, { type: "Residence", date: "1850" }] }],
    });
    expect(creates()[0].body.persons[0].facts.map((f: any) => f.type)).toEqual([`${GX}Birth`]);
    // Born 1801, so created deceased: FamilySearch adds an undated Death.
    expect(out.persons[0].facts?.map((f) => f.type)).toEqual(["Birth", "Death"]);
    expect(out.notSent).toEqual([expect.objectContaining({ person: "a", what: "Residence, 1850", reason: expect.stringMatching(/neither a place nor a value/) })]);
  });

  it("sends a second Birth as `Birth (alternate)`, after the main one, and preferred: true picks the main one", async () => {
    install(base());
    const out = await save({
      persons: [
        {
          key: "a",
          gender: "Male",
          names: [{ given: "Zeb", surname: "Aitest" }],
          facts: [{ type: "Birth", date: "1801" }, { type: "Birth", date: "1802", preferred: true }],
        },
      ],
    });
    const facts = creates()[0].body.persons[0].facts;
    expect(facts.map((f: any) => [f.type, f.date.original])).toEqual([
      [`${GX}Birth`, "1802"],
      ["data:,Birth%20(alternate)", "1801"],
    ]);
    expect(out.persons[0].facts?.map((f) => [f.type, f.date])).toEqual([
      ["Birth", "1802"],
      ["Birth", "1801"],
      ["Death", undefined],
    ]);
  });

  it("a person created deceased gets FamilySearch's undated Death, and a later dated Death takes its place", async () => {
    install(base());
    const out = await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Burial", date: "1870" }] }] });
    const id = out.persons[0].id;
    const placeholder = person(id).facts!.find((f) => f.type === "Death")!;
    expect(placeholder.date).toBeUndefined();
    const out2 = await save({ persons: [{ id, facts: [{ type: "Death", date: "1869" }] }] });
    expect(person(id).facts!.filter((f) => f.type.includes("Death"))).toEqual([expect.objectContaining({ id: placeholder.id, type: "Death", date: "1869" })]);
    expect(deletes()).toEqual([]);
    expect(out2.persons[0].ids).toEqual([{ kind: "fact", id: placeholder.id, what: "Death, 1869" }]);
  });

  it("links family_tree_id on an update after the create, never in the create", async () => {
    install(base());
    const out = await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], family_tree_id: "kwzz-999" }] });
    expect(creates()[0].body.persons[0]["tree-person-references"]).toBeUndefined();
    const id = out.persons[0].id;
    const link = fake.state.requests.find((r) => r.method === "POST" && r.url === `${API}/platform/tree/persons/${id}`);
    expect(link?.body).toEqual({ persons: [{ id, "tree-person-references": [{ treePerson: { resourceId: "KWZZ-999" } }] }] });
    expect(out.persons[0].family_tree_id).toBe("KWZZ-999");
    expect(person("KWZZ-999").familyTreeId).toBeUndefined();
  });

  it("saves notes in the GEDCOM X type and returns their ids", async () => {
    install(base());
    const out = await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], notes: [{ title: "Parents", text: "Two candidates." }] }] });
    const post = fake.state.requests.find((r) => r.method === "POST" && r.url.endsWith("/notes"))!;
    expect(post.headers["content-type"]).toBe("application/x-gedcomx-v1+json");
    expect(post.body).toEqual({ persons: [{ notes: [{ subject: "Parents", text: "Two candidates." }] }] });
    expect(out.persons[0].notes).toEqual([{ id: expect.any(String), title: "Parents" }]);
    expect(out.persons[0].ids).toEqual([{ kind: "note", id: out.persons[0].notes![0].id, what: "Parents" }]);
  });
});

describe("the tree", () => {
  it("is made when there is none: group, tree, the read until linked, then the person in it, then un-hidden", async () => {
    install({ persons: [familyTreePerson()], groupLinkAfterReads: 2 });
    const out = await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    const tree = [...fake.state.trees.values()][0];
    expect(fake.state.groups).toEqual([expect.objectContaining({ name: "AI Research", treeIds: [tree.id] })]);
    expect(creates()[0].body.persons[0].personInfo).toEqual([{ treeId: tree.id }]);
    expect(person(out.persons[0].id).tree).toBe(tree.id);
    expect(tree).toMatchObject({ hidden: false, private: false, startingPersonId: out.persons[0].id, name: "AI Research" });
    expect(out.treeCreated).toMatch(/public on FamilySearch/);
    expect(fake.sent("/platform/groups/").filter((r) => r.method === "GET").length).toBeGreaterThanOrEqual(2);
  });

  it("stays hidden, and says so, when the call that made it confirms nobody; the next save that adds a person un-hides it", async () => {
    let lose = true;
    install({
      persons: [familyTreePerson()],
      intercept: async (r, next) => {
        if (lose && r.method === "POST" && new URL(r.url).pathname === "/platform/tree/persons") {
          lose = false;
          await next();
          throw new TypeError("fetch failed");
        }
        return next();
      },
    });
    const out = await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    const tree = [...fake.state.trees.values()][0];
    expect(out.unconfirmed).toEqual([expect.objectContaining({ person: "a", what: "the new person" })]);
    expect(tree).toMatchObject({ hidden: true, private: true });
    expect(out.treeCreated).not.toMatch(/it is public/);
    expect(out.treeCreated).toMatch(/still hidden \(no person was confirmed saved in it\): the next save that adds a person makes it public/);
    const again = await save({ persons: [{ key: "b", gender: "Male", names: [{ given: "Bo", surname: "Aitest" }] }] });
    expect(again.treeCreated).toBeUndefined();
    expect(fake.state.trees.get(tree.id)).toMatchObject({ hidden: false, private: false, startingPersonId: again.persons[0].id });
  });

  it("goes on with a tree whose create got no answer once the group lists it", async () => {
    let lose = true;
    install({
      persons: [familyTreePerson()],
      intercept: async (r, next) => {
        if (lose && r.method === "POST" && new URL(r.url).pathname === "/platform/trees") {
          lose = false;
          await next();
          throw new TypeError("fetch failed");
        }
        return next();
      },
    });
    const out = await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    const trees = [...fake.state.trees.values()];
    expect(trees).toHaveLength(1);
    expect(fake.state.requests.filter((r) => r.method === "POST" && new URL(r.url).pathname === "/platform/trees")).toHaveLength(1);
    expect(person(out.persons[0].id).tree).toBe(trees[0].id);
    expect(out.treeCreated).toMatch(/public on FamilySearch/);
    expect(out.notSent).toBeUndefined();
    expect(out.unconfirmed).toBeUndefined();
  });

  it.each([
    ["/platform/groups", "the AI Research tree's group"],
    ["/platform/trees", "the AI Research tree"],
  ])("a create of %s that got no answer and is not found is unconfirmed, not sent again, and never called not made", async (path, what) => {
    install({
      persons: [familyTreePerson()],
      intercept: async (r, next) => {
        if (r.method === "POST" && new URL(r.url).pathname === path) throw new TypeError("fetch failed");
        return next();
      },
    });
    const out = await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    expect(fake.state.requests.filter((r) => r.method === "POST" && new URL(r.url).pathname === path)).toHaveLength(1);
    expect(out.unconfirmed).toEqual([{ what, reason: expect.stringMatching(/^sent once with no answer .*so it was not sent again/) }]);
    expect(out.notSent).toEqual([expect.objectContaining({ person: "a", what: "the new person" })]);
    expect(JSON.stringify(out)).not.toMatch(/did not make/);
    expect(creates()).toEqual([]);
  }, 20_000);

  it("a read of the new group that fails is taken as not linked yet: the person is saved and the tree reported", async () => {
    let bad = true;
    install({
      persons: [familyTreePerson()],
      intercept: async (r, next) => {
        if (bad && r.method === "GET" && new URL(r.url).pathname.startsWith("/platform/groups/")) {
          bad = false;
          return new Response("not json", { status: 200, headers: { "content-type": "application/json" } });
        }
        return next();
      },
    });
    const out = await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    expect(creates()).toHaveLength(1);
    expect(out.persons).toHaveLength(1);
    expect(out.treeCreated).toMatch(/public on FamilySearch/);
    expect(out.notSent).toBeUndefined();
  });

  it.each([
    ["landed: the read finds it public, and the answer says so", false],
    ["and the read that checks it fails: the answer says it may already be public", true],
  ])("an un-hide whose answer is lost is checked by a read: %s", async (_, readFails) => {
    let lost = false;
    install({
      persons: [familyTreePerson()],
      intercept: async (r, next) => {
        const path = new URL(r.url).pathname;
        if (!lost && r.method === "POST" && /^\/platform\/trees\/[^/]+$/.test(path)) {
          lost = true;
          await next();
          throw new TypeError("fetch failed");
        }
        if (lost && readFails && r.method === "GET" && /^\/platform\/trees\/[^/]+$/.test(path)) return new Response(null, { status: 400 });
        return next();
      },
    });
    const out = await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    const tree = [...fake.state.trees.values()][0];
    expect(tree).toMatchObject({ hidden: false, private: false });
    expect(fake.state.requests.filter((r) => r.method === "POST" && /^\/platform\/trees\/[^/]+$/.test(new URL(r.url).pathname))).toHaveLength(1);
    expect(out.treeCreated).not.toMatch(/still hidden/);
    if (readFails) {
      expect(out.treeCreated).toMatch(/It may already be public: the change that makes it public got no answer/);
      expect(out.notes).toEqual(expect.arrayContaining([expect.stringMatching(/may not have been made public.*makes sure/)]));
    } else {
      expect(out.treeCreated).toMatch(/it is public on FamilySearch/);
      expect((out.notes ?? []).some((n) => /made public/.test(n))).toBe(false);
    }
  });

  it("when the tree cannot be made, each new person's notes and Family Tree link are listed as not sent", async () => {
    install({
      persons: [familyTreePerson()],
      intercept: async (r, next) => {
        if (r.method === "POST" && new URL(r.url).pathname === "/platform/trees") return new Response(null, { status: 400 });
        return next();
      },
    });
    const out = await save({
      persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], family_tree_id: "KWZZ-999", notes: [{ title: "N", text: "T" }] }],
    });
    expect(out.notSent?.map((x) => x.what)).toEqual(["the new person", "the link to Family Tree person KWZZ-999", 'the note "N"']);
  });

  it("gives a group named AI Research with no tree a tree, and makes no second group", async () => {
    install({ groups: [{ id: "G-EMPTY", name: "AI Research", treeIds: [] }] });
    await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    expect(fake.state.requests.filter((r) => r.method === "POST" && r.url.endsWith("/platform/groups"))).toEqual([]);
    expect(fake.state.groups[0].treeIds).toHaveLength(1);
  });

  it("sends no tree write when the tree is already public", async () => {
    install(base());
    await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    expect(fake.state.requests.filter((r) => r.method === "POST" && r.url.includes("/platform/trees"))).toEqual([]);
  });
});

describe("a saved person's facts and names", () => {
  it("changes a fact by id, keeping its id, with only the fields sent", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", date: "1851" }] }] });
    expect(factPosts("PSAV-JOHN")[0].body.persons[0].facts).toEqual([{ id: "f-res", type: `${GX}Residence`, date: { original: "1851" }, place: { original: "Boston" } }]);
    expect(person("PSAV-JOHN").facts!.find((f) => f.id === "f-res")).toMatchObject({ date: "1851", place: "Boston" });
    expect(out.refused).toBeUndefined();
  });

  it("adds a fact and gives its id", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] });
    const added = person("PSAV-JOHN").facts!.find((f) => f.type === "Occupation")!;
    expect(out.persons[0].ids).toEqual([{ kind: "fact", id: added.id, what: "Occupation: Cooper" }]);
  });

  it("a save that removes the Birth and adds a new one sends the new birth and no DELETE, and the new birth keeps the old id", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-birth"], facts: [{ type: "Birth", date: "5 May 1802", place: "Salem" }] }] });
    expect(deletes()).toEqual([]);
    expect(factPosts("PSAV-JOHN").map((r) => r.body.persons[0].facts[0])).toEqual([{ type: `${GX}Birth`, date: { original: "5 May 1802" }, place: { original: "Salem" } }]);
    const births = person("PSAV-JOHN").facts!.filter((f) => f.type === "Birth");
    expect(births).toEqual([expect.objectContaining({ id: "f-birth", date: "5 May 1802" })]);
    expect(out.persons[0].ids).toEqual([{ kind: "fact", id: "f-birth", what: "Birth, 5 May 1802, Salem" }]);
  });

  it("the same for Death: no DELETE, and the person is still deceased with the new date", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-death"], facts: [{ type: "Death", date: "1871" }] }] });
    expect(deletes()).toEqual([]);
    expect(person("PSAV-JOHN").living).toBe(false);
    expect(person("PSAV-JOHN").facts!.filter((f) => f.type === "Death")).toEqual([expect.objectContaining({ id: "f-death", date: "1871" })]);
    expect(out.persons[0].living).toBe(false);
  });

  it("a new Birth beside the main one is an alternate; the main one is not touched", async () => {
    install(base());
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Birth", date: "1802" }] }] });
    expect(factPosts("PSAV-JOHN").map((r) => r.body.persons[0].facts[0].type)).toEqual(["data:,Birth%20(alternate)"]);
    expect(person("PSAV-JOHN").facts!.find((f) => f.id === "f-birth")!.date).toBe("3 Feb 1801");
  });

  it("preferred: true on a new Birth is one update: the main one first as an alternate, keeping its id, then the new one", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Birth", date: "1802", preferred: true }] }] });
    expect(factPosts("PSAV-JOHN").map((r) => r.body.persons[0].facts.map((f: any) => [f.id, f.type, f.date.original]))).toEqual([
      [
        ["f-birth", "data:,Birth%20(alternate)", "3 Feb 1801"],
        [undefined, `${GX}Birth`, "1802"],
      ],
    ]);
    const facts = person("PSAV-JOHN").facts!;
    expect(facts.find((f) => f.id === "f-birth")).toMatchObject({ type: "data:,Birth%20(alternate)", date: "3 Feb 1801" });
    const born = facts.find((f) => f.type === "Birth")!;
    expect(born.date).toBe("1802");
    expect(out.persons[0].facts!.filter((f) => f.type === "Birth").map((f) => [f.id, f.preferred])).toEqual([[born.id, true], ["f-birth", undefined]]);
  });

  it("removing the main Birth with an alternate left is the same update, then a DELETE of the former main one", async () => {
    install(base({ persons: [{ ...john(), facts: [...john().facts!, { id: "f-alt", type: "data:,Birth%20(alternate)", date: "1802" }] }] }));
    await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-birth"] }] });
    expect(factPosts("PSAV-JOHN").map((r) => r.body.persons[0].facts.map((f: any) => [f.id, f.type]))).toEqual([
      [
        ["f-birth", "data:,Birth%20(alternate)"],
        ["f-alt", `${GX}Birth`],
      ],
    ]);
    expect(deletes().map((d) => new URL(d.url).pathname)).toEqual(["/platform/tree/persons/PSAV-JOHN/conclusions/f-birth"]);
    const facts = person("PSAV-JOHN").facts!;
    expect(facts.filter((f) => f.type === "Birth")).toEqual([expect.objectContaining({ id: "f-alt", date: "1802" })]);
    expect(facts.some((f) => f.type.startsWith("data:,Birth"))).toBe(false);
  });

  it("a person whose only Birth is an alternate keeps it as it is when a save adds something else", async () => {
    const facts = [...john().facts!.filter((f) => f.type !== "Birth"), { id: "f-alt", type: "data:,Birth%20(alternate)", date: "1802" }];
    install(base({ persons: [{ ...john(), facts }] }));
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] });
    expect(factPosts("PSAV-JOHN")).toHaveLength(1);
    expect(factPosts("PSAV-JOHN")[0].body.persons[0].facts.map((f: { type: string }) => f.type)).toEqual(["http://gedcomx.org/Occupation"]);
    expect(deletes()).toEqual([]);
    expect(person("PSAV-JOHN").facts!.find((f) => f.id === "f-alt")).toMatchObject({ type: "data:,Birth%20(alternate)", date: "1802" });
  });

  it.each([["refused", false], ["lost, with a check read that fails", true]])(
    "when the change of the main Birth is %s, changes to other alternates still go out",
    async (_, lost) => {
      let posts = 0;
      let failRead = false;
      install(
        base({
          persons: [{ ...john(), facts: [...john().facts!, { id: "f-alt", type: "data:,Birth%20(alternate)", date: "1802" }, { id: "f-alt2", type: "data:,Birth%20(alternate)", date: "1804" }] }],
          intercept: async (r, next) => {
            const path = new URL(r.url).pathname;
            if (r.method === "POST" && path === "/platform/tree/persons/PSAV-JOHN" && ++posts === 1) {
              if (!lost) return new Response(null, { status: 400 });
              failRead = true;
              await next();
              throw new TypeError("fetch failed");
            }
            if (failRead && r.method === "GET" && path === "/platform/tree/persons/PSAV-JOHN") {
              failRead = false;
              return new Response(null, { status: 400 });
            }
            return next();
          },
        }),
      );
      const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Birth", date: "1805", preferred: true }, { id: "f-alt", date: "1803" }], remove: ["f-alt2"] }] });
      const facts = person("PSAV-JOHN").facts!;
      if (!lost) expect(facts.find((f) => f.id === "f-birth")).toMatchObject({ type: "Birth", date: "3 Feb 1801" });
      expect(facts.find((f) => f.id === "f-alt")).toMatchObject({ date: "1803" });
      expect(facts.find((f) => f.id === "f-alt2")).toBeUndefined();
      expect(lost ? out.unconfirmed : out.refused).toEqual([expect.objectContaining({ person: "PSAV-JOHN", what: expect.stringMatching(/^Birth, 1805/) })]);
    },
  );

  // ─── Named test 5: a swap is one update ────────────────────────────────────
  it("`preferred: true` on an alternate death sends one update, both facts keep their ids, and the person stays deceased", async () => {
    install(base({ persons: [{ ...john(), facts: [...john().facts!, { id: "f-alt", type: "data:,Death%20(alternate)", date: "1871", place: "Salem" }] }] }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-alt", preferred: true }] }] });
    const posts = factPosts("PSAV-JOHN");
    expect(posts).toHaveLength(1);
    expect(posts[0].body.persons[0].facts).toEqual([
      { id: "f-death", type: "data:,Death%20(alternate)", date: { original: "1870" } },
      { id: "f-alt", type: `${GX}Death`, date: { original: "1871" }, place: { original: "Salem" } },
    ]);
    expect(deletes()).toEqual([]);
    const p = person("PSAV-JOHN");
    expect(p.facts!.find((f) => f.id === "f-alt")).toMatchObject({ type: "Death", date: "1871", place: "Salem" });
    expect(p.facts!.find((f) => f.id === "f-death")).toMatchObject({ type: "data:,Death%20(alternate)", date: "1870" });
    expect(p.living).toBe(false);
    expect(out.persons[0].living).toBe(false);
    expect(out.persons[0].ids ?? []).toEqual([]);
    expect(out.persons[0].facts!.filter((f) => f.type === "Death").map((f) => [f.id, f.preferred])).toEqual([["f-alt", true], ["f-death", undefined]]);
  });

  // ─── Named test 6: a swap refused half done is put back ────────────────────
  it.each([
    ["put back", (f: { id: string; type: string }) => (f.id === "f-alt" && f.type === "Death" ? "refused" : undefined)],
    ["not put back", (f: { id: string; type: string }) => (f.type === "Death" ? "refused" : undefined)],
  ])("a swap of two deaths refused after its first change leaves the person deceased, with the main death they had (%s)", async (label, refuseFact) => {
    install(base({ persons: [{ ...john(), facts: [...john().facts!, { id: "f-alt", type: "data:,Death%20(alternate)", date: "1871" }] }], refuseFact }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-alt", preferred: true }] }] });
    expect(out.refused).toEqual(expect.arrayContaining([expect.objectContaining({ person: "PSAV-JOHN", what: expect.stringMatching(/^Death, 1871 \(made the main one/) })]));
    const p = person("PSAV-JOHN");
    if (label === "put back") {
      expect(out.refused).toHaveLength(1);
      expect(p.facts!.find((f) => f.id === "f-death")).toMatchObject({ type: "Death", date: "1870" });
      expect(p.facts!.find((f) => f.id === "f-alt")).toMatchObject({ type: "data:,Death%20(alternate)", date: "1871" });
      expect(p.living).toBe(false);
      expect(out.persons[0].living).toBe(false);
      expect(out.persons[0].facts!.find((f) => f.preferred)).toMatchObject({ id: "f-death", type: "Death" });
    } else {
      expect(out.notes).toEqual(expect.arrayContaining([expect.stringMatching(/f-death and f-alt are both alternates.*reads as living/)]));
      expect(out.persons[0].living).toBe(true);
    }
  });

  // ─── Named test 7: a main vital's value is kept in its reason ──────────────
  it("a `value` saved on a death is read back on it, and is still on it after a later change to that death and after a swap with an alternate", async () => {
    install(base());
    const made = await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Death", date: "1870", value: "Drowned in the harbour" }] }] });
    const id = made.persons[0].id;
    const sent = creates()[0].body.persons[0].facts[0];
    expect(sent).toMatchObject({ attribution: { changeMessage: "Drowned in the harbour" } });
    expect(sent).not.toHaveProperty("value");
    const deathId = made.persons[0].facts!.find((f) => f.type === "Death")!.id!;
    expect(made.persons[0].facts!.find((f) => f.id === deathId)).toMatchObject({ value: "Drowned in the harbour" });
    const deathOf = async () => (await userTreeReadTool({ personIds: [id] } as never, LOCAL)).persons[0].facts!.find((f) => f.id === deathId);
    expect(await deathOf()).toMatchObject({ type: "Death", date: "1870", value: "Drowned in the harbour" });

    const changed = await save({ persons: [{ id, facts: [{ id: deathId, date: "12 Jan 1870" }] }] });
    expect(await deathOf()).toMatchObject({ date: "12 Jan 1870", value: "Drowned in the harbour" });
    expect(changed.persons[0].facts!.find((f) => f.id === deathId)).toMatchObject({ value: "Drowned in the harbour" });

    const added = await save({ persons: [{ id, facts: [{ type: "Death", date: "1871", value: "Of a fever" }] }] });
    const altId = added.persons[0].ids!.find((x) => x.kind === "fact")!.id;
    await save({ persons: [{ id, facts: [{ id: altId, preferred: true }] }] });
    const facts = (await userTreeReadTool({ personIds: [id] } as never, LOCAL)).persons[0].facts!;
    expect(facts.find((f) => f.id === deathId)).toMatchObject({ type: "Death", date: "12 Jan 1870", value: "Drowned in the harbour" });
    expect(facts.find((f) => f.id === deathId)).not.toHaveProperty("preferred");
    expect(facts.find((f) => f.id === altId)).toMatchObject({ type: "Death", date: "1871", value: "Of a fever", preferred: true });
  });

  it.each([
    ["a new death", { key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Death", date: "1870", value: "x".repeat(2_001) }] }],
    ["a change to an alternate birth", { id: "PSAV-JOHN", facts: [{ id: "f-alt", value: "x".repeat(2_001) }] }],
  ])("a value over 2,000 characters on %s is refused with nothing sent", async (_, p) => {
    install(base({ persons: [{ ...john(), facts: [...john().facts!, { id: "f-alt", type: "data:,Birth%20(alternate)", date: "1802" }] }] }));
    await expect(save({ persons: [p] })).rejects.toThrow(/2,000/);
    expect(onlyGets()).toBe(true);
  });

  it("an alternate with a value over 2,000 characters is not made the main one, and nothing is sent", async () => {
    install(base({ persons: [{ ...john(), facts: [...john().facts!, { id: "f-alt", type: "data:,Death%20(alternate)", date: "1871", value: "y".repeat(2_001) }] }] }));
    await expect(save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-alt", preferred: true }] }] })).rejects.toThrow(/would become the main Death/);
    expect(onlyGets()).toBe(true);
  });

  it("removing the only Birth deletes it", async () => {
    install(base());
    await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-birth"] }] });
    expect(deletes().map((d) => new URL(d.url).pathname)).toEqual(["/platform/tree/persons/PSAV-JOHN/conclusions/f-birth"]);
  });

  it("changes a name by id and adds an alternate name; removes an alternate name", async () => {
    install(base());
    await save({ persons: [{ id: "PSAV-JOHN", names: [{ id: "n-pref", given: "Jonathan" }, { given: "Jack", surname: "Doe" }], remove: ["n-alt"] }] });
    const names = person("PSAV-JOHN").names;
    expect(names.find((n) => n.id === "n-pref")).toMatchObject({ given: "Jonathan", surname: "Doe", preferred: true });
    expect(names.some((n) => n.given === "Jack")).toBe(true);
    expect(names.some((n) => n.id === "n-alt")).toBe(false);
  });

  it("preferred: true on an alternate name moves its text into the preferred name, keeps the former one as an alternate, and deletes the old alternate", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", names: [{ id: "n-alt", preferred: true }] }] });
    const names = person("PSAV-JOHN").names;
    expect(names.find((n) => n.preferred)).toMatchObject({ id: "n-pref", given: "Johnny", surname: "Doe" });
    expect(names.some((n) => n.id === "n-alt")).toBe(false);
    const kept = names.find((n) => !n.preferred)!;
    expect(kept).toMatchObject({ given: "John", surname: "Doe" });
    expect(deletes().map((d) => new URL(d.url).pathname)).toEqual(["/platform/tree/persons/PSAV-JOHN/conclusions/n-alt"]);
    expect(out.persons[0].ids).toEqual([
      { kind: "name", id: "n-pref", what: "Johnny Doe (now the preferred name; it was n-alt)" },
      { kind: "name", id: kept.id, what: "John Doe (the former preferred name, kept as an alternate)" },
    ]);
  });

  it("when the former preferred name cannot be kept as an alternate, the preferred name and the old alternate are left as they were", async () => {
    install(
      base({
        intercept: async (r, next) => {
          const n = r.body?.persons?.[0]?.names?.[0];
          return r.method === "POST" && n && !n.id ? new Response(null, { status: 400 }) : next();
        },
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", names: [{ id: "n-alt", preferred: true }] }] });
    const names = person("PSAV-JOHN").names;
    expect(names.find((n) => n.preferred)).toMatchObject({ id: "n-pref", given: "John", surname: "Doe" });
    expect(names.find((n) => n.id === "n-alt")).toMatchObject({ given: "Johnny", surname: "Doe" });
    expect(deletes()).toEqual([]);
    expect(out.refused).toEqual([expect.objectContaining({ person: "PSAV-JOHN", what: "the former preferred name John Doe, kept as an alternate" })]);
    expect(out.notSent).toEqual([expect.objectContaining({ person: "PSAV-JOHN", what: "the name Johnny Doe, made the preferred one" })]);
  });

  it("a new name with preferred: true takes the preferred name's place, and the former one stays as an alternate", async () => {
    install(base());
    await save({ persons: [{ id: "PSAV-JOHN", names: [{ given: "Jonathan", surname: "Doe", preferred: true }] }] });
    const names = person("PSAV-JOHN").names;
    expect(names.find((n) => n.preferred)).toMatchObject({ id: "n-pref", given: "Jonathan" });
    expect(names.filter((n) => !n.preferred).map((n) => n.given).sort()).toEqual(["John", "Johnny"]);
  });

  it("a new person FamilySearch returns nothing for after the save is listed by id alone, with a note saying why", async () => {
    const newPerson = /^\/platform\/tree\/persons\/(?!PSAV-|KWZZ-|POTH-)[^/]+$/;
    install(
      base({
        intercept: async (r, next) => (r.method === "GET" && newPerson.test(new URL(r.url).pathname) ? new Response(null, { status: 404 }) : next()),
      }),
    );
    const out = await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }] }] });
    const id = out.persons[0].id;
    expect(out.persons).toEqual([expect.objectContaining({ id, key: "a", created: true, names: [] })]);
    expect(out.notes).toEqual(expect.arrayContaining([expect.stringContaining(`${id} was not read back after the save`)]));
  });

  it("changes a saved person's gender", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", gender: "Unknown" }] });
    expect(person("PSAV-JOHN").gender).toBe("Unknown");
    expect(out.persons[0].gender).toBe("Unknown");
  });

  it("a 2xx with a Warning is refused with FamilySearch's words, but a place sent as text alone is saved", async () => {
    install(
      base({
        intercept: async (r, next) =>
          r.body?.persons?.[0]?.facts?.[0]?.value === "Bad"
            ? new Response(null, { status: 204, headers: { warning: '299 FamilySearch "Something was not stored"' } })
            : next(),
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Bad" }, { type: "Residence", date: "1860", place: "Ohio" }] }] });
    expect(out.refused).toEqual([{ person: "PSAV-JOHN", what: "Occupation: Bad", reason: "Something was not stored" }]);
    expect(person("PSAV-JOHN").facts!.some((f) => f.type === "Residence" && f.date === "1860")).toBe(true);
  });

  it("waits as a 429 with Retry-After asks, then sends the write again", async () => {
    let first = true;
    install(
      base({
        intercept: async (r, next) => {
          if (r.method === "POST" && first) {
            first = false;
            return new Response(null, { status: 429, headers: { "retry-after": "0" } });
          }
          return next();
        },
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] });
    expect(factPosts("PSAV-JOHN")).toHaveLength(2);
    expect(out.refused).toBeUndefined();
    expect(person("PSAV-JOHN").facts!.filter((f) => f.type === "Occupation")).toHaveLength(1);
  });

  it("a write lost after it landed is read, found, and not sent again", async () => {
    let lost = false;
    install(
      base({
        intercept: async (r, next) => {
          const res = await next();
          if (r.method === "POST" && !lost) {
            lost = true;
            throw new TypeError("fetch failed");
          }
          return res;
        },
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] });
    expect(factPosts("PSAV-JOHN")).toHaveLength(1);
    expect(out.unconfirmed).toBeUndefined();
    expect(out.refused).toBeUndefined();
  });

  it("a write lost near the end of the call, read as not landed, and then out of time is unconfirmed, not 'not sent'", async () => {
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    try {
      let lost = false;
      install(
        base({
          intercept: async (r, next) => {
            if (!lost && r.method === "POST" && new URL(r.url).pathname === "/platform/tree/persons/PSAV-JOHN") {
              lost = true;
              skew = 38_000;
              throw new TypeError("fetch failed");
            }
            return next();
          },
        }),
      );
      const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] });
      expect(factPosts("PSAV-JOHN")).toHaveLength(1);
      expect(out.unconfirmed).toEqual([
        { person: "PSAV-JOHN", what: "Occupation: Cooper", reason: expect.stringMatching(/a read showed it had not landed, and the call then ran out of time/) },
      ]);
      expect(out.notSent).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it("a write read as not landed whose resend then fails outright is unconfirmed, not 'not sent'", async () => {
    let posts = 0;
    install(
      base({
        intercept: async (r, next) => {
          if (r.method === "POST" && new URL(r.url).pathname === "/platform/tree/persons/PSAV-JOHN") {
            posts++;
            if (posts === 1) throw new TypeError("fetch failed");
            return new Response(null, { status: 401 });
          }
          return next();
        },
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] });
    expect(posts).toBe(2);
    expect(out.unconfirmed).toEqual([
      { person: "PSAV-JOHN", what: "Occupation: Cooper", reason: expect.stringMatching(/a read showed it had not landed, and sending it again failed/) },
    ]);
    expect((out.notSent ?? []).some((x) => x.what === "Occupation: Cooper")).toBe(false);
  });

  it("a write lost after it landed, whose check read then fails, is unconfirmed and not sent again", async () => {
    let posted = false;
    install(
      base({
        intercept: async (r, next) => {
          const path = new URL(r.url).pathname;
          if (r.method === "POST" && path === "/platform/tree/persons/PSAV-JOHN" && !posted) {
            posted = true;
            await next();
            throw new TypeError("fetch failed");
          }
          if (posted && r.method === "GET" && path === "/platform/tree/persons/PSAV-JOHN") return new Response(null, { status: 400 });
          return next();
        },
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] });
    expect(factPosts("PSAV-JOHN")).toHaveLength(1);
    expect(person("PSAV-JOHN").facts!.filter((f) => f.value === "Cooper")).toHaveLength(1);
    expect(out.unconfirmed).toEqual([
      { person: "PSAV-JOHN", what: "Occupation: Cooper", reason: expect.stringMatching(/the read that checks whether it landed failed .*so it was not sent again/) },
    ]);
    expect(out.notSent).toBeUndefined();
  });
});

describe("living", () => {
  it("a new person is created deceased when the rule finds them so, and living otherwise", async () => {
    install(base());
    await save({
      persons: [
        { key: "old", gender: "Male", names: [{ given: "Old", surname: "Aitest" }], facts: [{ type: "Birth", date: "1800" }] },
        { key: "young", gender: "Male", names: [{ given: "Young", surname: "Aitest" }], facts: [{ type: "Birth", date: `${THIS_YEAR - 30}` }] },
        { key: "buried", gender: "Male", names: [{ given: "Buried", surname: "Aitest" }], facts: [{ type: "Burial" }] },
      ],
    });
    expect(creates().map((c) => [c.body.persons[0].names[0].nameForms[0].parts[0].value, c.body.persons[0].living])).toEqual([
      ["Old", false],
      ["Young", true],
      ["Buried", false],
    ]);
  });

  it("a living saved person whose facts now show them deceased is given a Death with no date", async () => {
    install(base({ persons: [{ id: "PLIV-001", tree: TREE, gender: "Male", living: true, names: [{ id: "l", given: "Liv", surname: "Aitest", preferred: true }] }] }));
    const out = await save({ persons: [{ id: "PLIV-001", facts: [{ type: "Birth", date: "1790" }] }] });
    const sent = factPosts("PLIV-001").map((r) => r.body.persons[0].facts[0]);
    expect(sent).toEqual([{ type: `${GX}Birth`, date: { original: "1790" } }, { type: `${GX}Death` }]);
    expect(person("PLIV-001").living).toBe(false);
    expect(out.persons[0].living).toBe(false);
  });

  it("reads no relative from the tree: a father born 1700 leaves an undated child as they are, and the read asks for no relatives", async () => {
    install({
      groups: [GROUP],
      persons: [
        { id: "PFAT-001", tree: TREE, gender: "Male", living: false, names: [{ id: "f", given: "Fa", surname: "Aitest", preferred: true }], facts: [{ id: "fb", type: "Birth", date: "1700" }] },
        { id: "PKID-001", tree: TREE, gender: "Female", living: true, names: [{ id: "k", given: "Kid", surname: "Aitest", preferred: true }] },
      ],
      caprs: [{ id: "CAPR", child: "PKID-001", parent1: "PFAT-001" }],
    });
    await save({ persons: [{ id: "PKID-001", facts: [{ type: "Occupation", value: "Spinster" }] }] });
    expect(person("PKID-001").living).toBe(true);
    expect(factPosts("PKID-001")).toHaveLength(1);
    expect(fake.state.requests.filter((r) => r.url.includes("relatives="))).toEqual([]);
    expect(fake.state.requests.filter((r) => r.method === "GET" && r.url.includes("PFAT-001"))).toEqual([]);
  });

  it("counts the dated facts of a couple the person is in, from the person's own read", async () => {
    install({
      groups: [GROUP],
      persons: [
        { id: "PHUS-001", tree: TREE, gender: "Male", living: true, names: [{ id: "h", given: "Hus", surname: "Aitest", preferred: true }] },
        { id: "PWIF-001", tree: TREE, gender: "Female", living: true, names: [{ id: "w", given: "Wif", surname: "Aitest", preferred: true }] },
      ],
      couples: [{ id: "CPL", person1: "PHUS-001", person2: "PWIF-001", facts: [{ id: "m", type: "Marriage", date: "1820" }] }],
    });
    await save({ persons: [{ id: "PHUS-001", facts: [{ type: "Occupation", value: "Cooper" }] }] });
    expect(person("PHUS-001").living).toBe(false);
  });

  it("a person linked to Family Tree keeps Family Tree's living, whatever their facts", async () => {
    install(base({ persons: [{ id: "PLNK-001", tree: TREE, gender: "Male", living: true, familyTreeId: "KWZZ-999", names: [{ id: "l", given: "Lnk", surname: "Aitest", preferred: true }] }] }));
    await save({ persons: [{ id: "PLNK-001", facts: [{ type: "Birth", date: "1790" }] }] });
    expect(factPosts("PLNK-001")).toHaveLength(1);
    expect(person("PLNK-001").living).toBe(true);
  });

  it("removing the Death of someone the rule still finds deceased replaces it with an undated one, with no DELETE", async () => {
    install(base());
    await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-death"] }] });
    expect(deletes()).toEqual([]);
    expect(person("PSAV-JOHN").facts!.filter((f) => f.type === "Death")).toEqual([{ id: "f-death", type: "Death" }]);
    expect(person("PSAV-JOHN").living).toBe(false);
  });

  it("counts a range at its last year, `about` 5 years on, and `after` as no limit", () => {
    expect(countedYear("between 1838 and 1840")).toBe(1840);
    expect(countedYear("about 1801")).toBe(1806);
    expect(countedYear("after 1801")).toBeUndefined();
    expect(countedYear("before 1810")).toBe(1810);
    expect(isDeceased([{ label: "Residence", date: `${THIS_YEAR - 111}` }], [], THIS_YEAR)).toBe(true);
    expect(isDeceased([{ label: "Residence", date: `${THIS_YEAR - 110}` }], [], THIS_YEAR)).toBe(false);
    expect(isDeceased([], [THIS_YEAR - 111], THIS_YEAR)).toBe(true);
    expect(isDeceased([], [THIS_YEAR - 110], THIS_YEAR)).toBe(false);
  });
});

describe("notes and removals", () => {
  it("changes a note by id with only the fields sent, and removes another", async () => {
    install(base({ notes: { "PSAV-JOHN": [{ id: "note-1", subject: "Parents", text: "Two candidates." }, { id: "note-2", subject: "Old", text: "Stale." }] } }));
    await save({ persons: [{ id: "PSAV-JOHN", notes: [{ id: "note-1", text: "Omega confirmed." }], remove: ["note-2"] }] });
    expect(fake.state.notes["PSAV-JOHN"]).toEqual([{ id: "note-1", subject: "Parents", text: "Omega confirmed." }]);
    const del = deletes()[0];
    expect(new URL(del.url).pathname).toBe("/platform/tree/persons/PSAV-JOHN/notes/note-2");
  });

  it("removes a person by id, last", async () => {
    install(base({ persons: [john(), { id: "PDUP-001", tree: TREE, gender: "Male", names: [{ id: "d", given: "Dup", surname: "Doe", preferred: true }] }] }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }], removePersonIds: ["PDUP-001"] });
    expect(out.removedPersonIds).toEqual(["PDUP-001"]);
    expect(fake.state.deleted.has("PDUP-001")).toBe(true);
    expect(deletes()[0].headers["x-reason"]).toBeTruthy();
    expect(fake.writes().at(-1)?.method).toBe("DELETE");
  });

  it("runs in the order people, facts and names, notes, removals", async () => {
    install(base({ notes: { "PSAV-JOHN": [{ id: "note-2", subject: "Old", text: "Stale." }] } }));
    await save({
      persons: [
        { id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }], notes: [{ title: "New", text: "x" }], remove: ["f-res", "note-2"] },
        { key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] },
      ],
    });
    const kinds = fake.writes().map((w) => {
      const path = new URL(w.url).pathname;
      if (w.method === "DELETE") return "remove";
      if (path === "/platform/tree/persons") return "person";
      if (path.endsWith("/notes")) return "note";
      return "fact";
    });
    expect(kinds).toEqual(["person", "fact", "note", "remove", "remove"]);
  });
});

describe("faults", () => {
  it("a FamilySearch fault before anything is sent is a plain error, not a routine answer", async () => {
    install(base({ intercept: async (r, next) => (r.url.endsWith("/platform/groups") ? new Response(null, { status: 500 }) : next()) }));
    const err = await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }] }] }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RoutineAnswer);
  });

  it("a sign-in rejected part-way returns what was saved and what was not sent", async () => {
    let posts = 0;
    install(base({ intercept: async (r, next) => (r.method === "POST" && ++posts === 2 ? new Response(null, { status: 401 }) : next()) }));
    vi.mocked(getValidToken).mockResolvedValue("test-token");
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }, { type: "Religion", value: "Quaker" }], notes: [{ title: "N", text: "T" }] }] });
    expect(person("PSAV-JOHN").facts!.some((f) => f.type === "Occupation")).toBe(true);
    expect(out.notSent?.map((x) => x.what)).toEqual(["Religion: Quaker", 'the note "N"']);
    expect(out.notes?.[0]).toMatch(/The save stopped/);
  });
});
