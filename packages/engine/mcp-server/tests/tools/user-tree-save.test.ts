import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));
vi.mock("../../src/tools/record-read.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/record-read.js")>();
  return { ...actual, fetchRecordBody: vi.fn() };
});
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
import { readFileSync } from "node:fs";
import { userTreeSaveTool, userTreeSaveSchema, countedYear, isDeceased, GENDERS, RELATIONSHIP_TYPES } from "../../src/tools/user-tree-save.js";
import { userTreeReadTool } from "../../src/tools/user-tree-read.js";
import { RecordUnavailable, fetchRecordBody } from "../../src/tools/record-read.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { repIdToStandardPlace, resolveStandardPlace, standardPlaceToRepId } from "../../src/utils/place-resolver.js";
import { LOCK_WAIT_MESSAGE, SESSION_TREE_URL, withSessionLock } from "../../src/utils/session-tree.js";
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
/** John with a further fact. */
const johnWith = (...facts: NonNullable<FakePerson["facts"]>): FakePerson => ({ ...john(), facts: [...john().facts!, ...facts] });
/** A Family Tree person: a write by id would reach them (probe). */
const familyTreePerson = (extra: Partial<FakePerson> = {}): FakePerson => ({
  id: "KWZZ-999",
  tree: FAMILY_TREE,
  gender: "Male",
  names: [{ id: "x-name", given: "Real", surname: "Person", preferred: true }],
  facts: [{ id: "x-birth", type: "Birth", date: "1850" }],
  ...extra,
});
/** A person of another user tree of the researcher's. */
const otherTreePerson = (): FakePerson => ({
  id: "POTH-111",
  tree: "9OTH-TREE",
  gender: "Female",
  names: [{ id: "o-name", given: "Other", surname: "Tree", preferred: true }],
});
/** A living person in the tree, linked to Family Tree person KWZZ-999. */
const linked = (): FakePerson => ({
  id: "PLNK-001",
  tree: TREE,
  gender: "Male",
  living: true,
  familyTreeId: "KWZZ-999",
  names: [{ id: "l", given: "Lnk", surname: "Aitest", preferred: true }],
});

/** The linked living person with a `Death (alternate)`. */
const linkedWithAlt = (): FakePerson => ({ ...linked(), facts: [{ id: "l-dalt", type: "data:,Death%20(alternate)", date: "1860" }] });
/** John with an empty Death (as the living rule leaves one) and a dated `Death (alternate)`. */
const johnEmptyDeath = (): FakePerson => ({
  ...john(),
  facts: [
    { id: "f-birth", type: "Birth", date: "3 Feb 1801", place: "Boston" },
    { id: "f-death", type: "Death" },
    { id: "f-dalt", type: "data:,Death%20(alternate)", date: "1865", place: "Salem" },
  ],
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
const pathOf = (r: FakeRequest) => new URL(r.url).pathname;
const onlyGets = () => fake.state.requests.every((r) => r.method === "GET");
const creates = () => fake.state.requests.filter((r) => r.method === "POST" && pathOf(r) === "/platform/tree/persons");
const deletes = () => fake.state.requests.filter((r) => r.method === "DELETE");
const factPosts = (pid: string) =>
  fake.state.requests.filter((r) => r.method === "POST" && pathOf(r) === `/platform/tree/persons/${pid}` && r.body?.persons?.[0]?.facts);
const namePosts = (pid: string) =>
  fake.state.requests.filter((r) => r.method === "POST" && pathOf(r) === `/platform/tree/persons/${pid}` && r.body?.persons?.[0]?.names);
const personReads = (pid: string) => fake.state.requests.filter((r) => r.method === "GET" && pathOf(r) === `/platform/tree/persons/${pid}`);
const person = (id: string) => fake.state.persons.get(id)!;
const newPersonPath = /^\/platform\/tree\/persons\/PNEW-[^/]+$/;

/** A record persona's recapi body: its collection, and the persona with its citation. */
const recordBody = (ark: string) => ({
  sourceDescriptions: [
    { id: "q", about: "https://familysearch.org/ark:/61903/1:1:OTHR-111", citations: [{ value: "another persona's citation" }] },
    { id: "r", resourceType: "http://gedcomx.org/Record", citations: [{ value: "the record's citation" }] },
    { id: "c", resourceType: "http://gedcomx.org/Collection", titles: [{ value: "United States Census, 1850" }] },
    { id: "p", about: `https://familysearch.org/${ark}`, titles: [{ value: "John Doe, 1850" }], citations: [{ value: `"United States Census, 1850", John Doe, Boston (${ark}).` }] },
  ],
});
const REC = "ark:/61903/1:1:ABCD-123";
const WXYZ = "ark:/61903/1:1:WXYZ-999";
const DESC = (id: string) => `${API}/platform/sources/descriptions/${id}`;
/** Every write of a person that carries a source reference. */
const sourcePosts = (pid?: string) =>
  fake.state.requests.filter((r) => r.method === "POST" && r.body?.persons?.[0]?.sources && (pid === undefined || pathOf(r) === `/platform/tree/persons/${pid}`));
const descriptionPosts = () => fake.state.requests.filter((r) => r.method === "POST" && pathOf(r) === "/platform/sources/descriptions");
const refOf = (pid: string, id: string) => person(pid).sources!.find((r) => r.id === id)!;
const readOne = async (pid: string) => (await userTreeReadTool({ personIds: [pid] } as never, LOCAL)).persons[0];
const factRefs = (p: { facts?: Array<{ id?: string; type: string; sources?: Array<{ ref: string }> }> }, id: string) => p.facts!.find((f) => f.id === id)!.sources ?? [];

beforeEach(() => {
  vi.mocked(getValidToken).mockReset();
  vi.mocked(getValidToken).mockResolvedValue("test-token");
  vi.mocked(resolveStandardPlace).mockReset().mockResolvedValue(null);
  vi.mocked(standardPlaceToRepId).mockReset().mockResolvedValue(null);
  vi.mocked(repIdToStandardPlace).mockReset().mockResolvedValue(null);
  vi.mocked(fetchRecordBody).mockReset().mockImplementation(async (ark: string) => ({ kind: "persona" as const, entityId: ark.split(":").pop()!, body: recordBody(ark) }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ─── Named test 1 ───────────────────────────────────────────────────────────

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
    ["a save", { persons: [{ id: "KWZZ-999", facts: [{ type: "Occupation", value: "Farmer" }] }] }],
    ["a removal", { removePersonIds: ["KWZZ-999"] }],
    [
      "a saved person and a Family Tree person together",
      { persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }, { id: "KWZZ-999", gender: "Female" }] },
    ],
    ["a Family Tree person beside a new person", { persons: [{ key: "new", gender: "Male", names: [{ given: "A", surname: "B" }] }], removePersonIds: ["KWZZ-999"] }],
  ])("a save and a removal naming a Family Tree person id send nothing, and the answer names `user_tree_find` (%s)", async (_label, input) => {
    install(base());
    const before = structuredClone([...fake.state.persons.values()]);
    const err = await save(input).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toMatch(/KWZZ-999 is a Family Tree person's id.*user_tree_find with `familyTreeId`.*Nothing was sent/s);
    expect(onlyGets()).toBe(true);
    expect([...fake.state.persons.values()]).toEqual(before);
  });

  it.each([
    ["a change to a person of another tree", { persons: [{ id: "POTH-111", facts: [{ type: "Occupation", value: "Cooper" }] }] }],
    ["a person who does not exist", { persons: [{ id: "PZZZ-000", facts: [{ type: "Occupation", value: "Farmer" }] }] }],
  ])("%s is refused with nothing but GETs sent", async (_label, input) => {
    install(base());
    const before = structuredClone([...fake.state.persons.values()]);
    await expect(save(input)).rejects.toBeInstanceOf(RoutineAnswer);
    expect(onlyGets()).toBe(true);
    expect([...fake.state.persons.values()]).toEqual(before);
  });

  it("a person of another tree, or of none, gets the general refusal, not the Family Tree one", async () => {
    install(base());
    const err = await save({ persons: [{ id: "POTH-111", gender: "Male" }], removePersonIds: ["PZZZ-000"] }).catch((e) => e);
    expect(err.message).toMatch(/POTH-111, PZZZ-000 are not in the researcher's AI Research tree.*user_tree_find lists/s);
    expect(err.message).not.toMatch(/familyTreeId/);
  });

  it.each([
    ["a fact id not on the person", { id: "PSAV-JOHN", facts: [{ id: "x-birth", date: "1851" }] }],
    ["a name id not on the person", { id: "PSAV-JOHN", names: [{ id: "x-name", given: "X" }] }],
    ["a removal of the preferred name", { id: "PSAV-JOHN", remove: ["n-pref"] }],
    ["a preferred-name move beside a change to the preferred name", { id: "PSAV-JOHN", names: [{ id: "n-alt", preferred: true }, { id: "n-pref", given: "Jon" }] }],
    ["two names sent with preferred: true", { id: "PSAV-JOHN", names: [{ id: "n-alt", preferred: true }, { given: "Jack", surname: "Doe", preferred: true }] }],
    ["a fact changed and removed at once", { id: "PSAV-JOHN", facts: [{ id: "f-res", date: "1851" }], remove: ["f-res"] }],
    ["a Residence turned into a Birth beside the Birth", { id: "PSAV-JOHN", facts: [{ id: "f-res", type: "Birth" }] }],
  ])("%s is refused with nothing sent", async (_label, p) => {
    install(base());
    await expect(save({ persons: [p] })).rejects.toBeInstanceOf(RoutineAnswer);
    expect(onlyGets()).toBe(true);
  });

  it("with no AI Research tree, a save naming any id is refused and no tree is made", async () => {
    install({ persons: [familyTreePerson()] });
    const err = await save({ persons: [{ id: "KWZZ-999", gender: "Female" }] }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toBe(
      "user_tree_save: KWZZ-999: the researcher has no AI Research tree yet, so no saved person has that id. " +
        "A Family Tree person is brought in with user_tree_copy; send someone new with no id. Nothing was sent.",
    );
    expect(onlyGets()).toBe(true);
  });
});

describe("the advertised schema", () => {
  it("takes the genders simplified GedcomX has, and no others", () => {
    const enums = JSON.parse(readFileSync(new URL("../../../../../docs/specs/schemas/enums.schema.json", import.meta.url), "utf8"));
    expect([...GENDERS].sort()).toEqual([...enums.$defs.gender.enum].sort());
  });

  it("takes the relationship types simplified GedcomX has, and no others", () => {
    const enums = JSON.parse(readFileSync(new URL("../../../../../docs/specs/schemas/enums.schema.json", import.meta.url), "utf8"));
    expect([...RELATIONSHIP_TYPES].sort()).toEqual([...enums.$defs.relationship_type.enum].sort());
  });

  it("says a new fact or name the tree already holds is refused, and to change that one by its id", () => {
    expect(userTreeSaveSchema.description).toContain(
      "A new fact or name the person or couple already holds, with the same type, date, place and value, or sent twice in one call, is refused: change the one there by its id.",
    );
  });
});

describe("input that is refused before anything is read", () => {
  it.each([
    ["six people", { persons: Array.from({ length: 6 }, (_, i) => ({ key: `p${i}`, gender: "Male", names: [{ given: "A", surname: `B${i}` }] })) }],
    ["nothing at all", {}],
    ["a new person with no gender", { persons: [{ names: [{ given: "A", surname: "B" }] }] }],
    ["a new person with no name", { persons: [{ gender: "Male" }] }],
    ["two names with preferred: true on a new person", { persons: [{ key: "a", gender: "Male", names: [{ given: "A", surname: "B", preferred: true }, { given: "Al", surname: "B", preferred: true }] }] }],
    ["a data: fact type", { persons: [{ id: "PSAV-JOHN", facts: [{ type: "data:,Will", value: "x" }] }] }],
    ["a person changed and removed", { persons: [{ id: "PSAV-JOHN", gender: "Male" }], removePersonIds: ["PSAV-JOHN"] }],
  ])("%s", async (_label, input) => {
    install(base());
    await expect(save(input)).rejects.toBeInstanceOf(RoutineAnswer);
    expect(fake.state.requests.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it.each(["relationshps", "persns"])("an unknown top-level key, `%s`, is refused by name with nothing sent", async (k) => {
    install(base());
    await expect(save({ persons: [{ id: "PSAV-JOHN", gender: "Male" }], [k]: [] })).rejects.toThrow(new RegExp(`\`${k}\`: this tool does not take it.*Nothing was sent`, "s"));
    expect(fake.state.requests).toEqual([]);
  });

  // ─── Named test 11 ─────────────────────────────────────────────────────────
  it("a save giving `family_tree_id` to a new person sends nothing", async () => {
    install(base());
    await expect(save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], family_tree_id: "KWZZ-999" }] })).rejects.toThrow(
      /new person with a `family_tree_id`.*user_tree_copy.*Nothing was sent/s,
    );
    expect(fake.state.requests).toEqual([]);
  });
});

// ─── Named test 2 ───────────────────────────────────────────────────────────

describe("rule 2: each create names the AI Research tree in its body", () => {
  it("each create of a person names the `AI Research` tree in its body, and no save sets the session's current tree", async () => {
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

// ─── Named test 3 ───────────────────────────────────────────────────────────

describe("rule 2: a new person is read right after their create", () => {
  const readSays = (mode: "another tree" | "no tree" | "404"): FakeOptions["intercept"] => async (r, next) => {
    const res = await next();
    if (r.method !== "GET" || !newPersonPath.test(pathOf(r))) return res;
    if (mode === "404") return new Response(null, { status: 404 });
    const body = await res.json();
    if (mode === "another tree") body.persons[0].personInfo = [{ treeId: "9OTH-TREE" }];
    else delete body.persons[0].personInfo;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };

  it.each([["another tree"], ["no tree"], ["404"]] as const)(
    "a create whose read names another tree stops the call, and nothing more is sent (%s)",
    async (mode) => {
      install({ persons: [familyTreePerson()], intercept: readSays(mode) });
      const out = await save({
        persons: [
          { key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }] },
          { key: "b", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] },
        ],
      });
      const first = creates()[0];
      const id = [...fake.state.persons.keys()].find((k) => k.startsWith("PNEW-"))!;
      // The group, the tree and the first create; no second create, no un-hide, no DELETE.
      expect(fake.writes().map((w) => `${w.method} ${pathOf(w)}`)).toEqual(["POST /platform/groups", "POST /platform/trees", "POST /platform/tree/persons"]);
      expect(first.body.persons[0].names[0].nameForms[0].parts[0].value).toBe("Zeb");
      expect(out.refused).toEqual([{ person: id, what: 'the new person "a"', reason: expect.stringMatching(new RegExp(`created as ${id}, but .*not known to be in the researcher's AI Research tree`)) }]);
      expect(out.notSent?.map((x) => [x.person, x.what])).toEqual([["b", "the new person"]]);
      expect(out.persons).toEqual([]);
      expect([...fake.state.trees.values()][0]).toMatchObject({ hidden: true, private: true });
      expect(out.treeCreated).toMatch(/still hidden/);
      expect(fake.state.persons.has(id)).toBe(true);
    },
  );
});

// ─── Named test 4 ───────────────────────────────────────────────────────────

describe("a save reads each person once", () => {
  const writesOf = (pid: string) => fake.state.requests.filter((r) => r.method !== "GET" && pathOf(r).startsWith(`/platform/tree/persons/${pid}`));

  it("a save that changes a person already in the tree reads that person once, before the write, and a save that creates a person reads them once, after", async () => {
    install(base());
    const out = await save({
      persons: [
        {
          id: "PSAV-JOHN",
          gender: "Male",
          names: [{ id: "n-alt", preferred: true }],
          facts: [{ type: "Occupation", value: "Cooper" }, { id: "f-res", date: "1851" }],
          remove: ["f-birth"],
        },
        { key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }, { given: "Zebulon", surname: "Aitest" }], facts: [{ type: "Birth", date: "1820" }] },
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
    expect(reqs.indexOf(zebReads[0])).toBeGreaterThan(reqs.indexOf(creates()[0]));

    // A saved person's answer holds only what this call wrote, each with its id.
    const saved = out.persons.find((p) => p.id === "PSAV-JOHN")!;
    const occ = person("PSAV-JOHN").facts!.find((f) => f.type === "Occupation")!;
    expect(saved.facts!.map((f) => [f.id, f.type]).sort()).toEqual([
      ["f-res", "Residence"],
      [occ.id, "Occupation"],
    ]);
    expect(saved.names).toEqual([
      expect.objectContaining({ id: "n-pref", given: "Johnny", preferred: true }),
      expect.objectContaining({ id: "n-alt", given: "John" }),
    ]);
    expect(saved).not.toHaveProperty("living");
    expect(saved).not.toHaveProperty("gender");
    // A new person is given whole, from the read after the create.
    const zeb = out.persons.find((p) => p.key === "a")!;
    expect(zeb).toMatchObject({ created: true, living: false, gender: "Male" });
    expect(zeb.names!.every((n) => n.id)).toBe(true);
    expect(zeb.facts!.map((f) => f.type)).toEqual(["Birth", "Death"]);
  });
});

// ─── Named test 13 ──────────────────────────────────────────────────────────

describe("a create whose answer is lost is not sent twice", () => {
  const loseCreate = (landed: boolean): FakeOptions["intercept"] => async (r, next) => {
    if (r.method === "POST" && pathOf(r) === "/platform/tree/persons") {
      if (landed) await next();
      throw new TypeError("fetch failed");
    }
    return next();
  };

  it.each([
    ["landed", true],
    ["did not land", false],
  ])("a create whose answer is lost is not sent twice (it %s)", async (_, landed) => {
    install(base({ intercept: loseCreate(landed) }));
    const before = new Set(fake.state.persons.keys());
    const out = await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }] }] });
    expect(creates()).toHaveLength(1);
    expect(out.unconfirmed).toEqual([
      { person: "a", what: "the new person", reason: expect.stringMatching(/user_tree_find.*save the rest onto that id; do not add them again/) },
    ]);
    expect(out.notSent).toBeUndefined();
    expect(out.persons).toEqual([]);
    expect(fake.writes()).toEqual(creates());
    const made = [...fake.state.persons.keys()].filter((id) => !before.has(id));
    expect(made).toHaveLength(landed ? 1 : 0);
  });
});

// ─── Named test 14 ──────────────────────────────────────────────────────────

describe("the call's time budget", () => {
  it("a save whose time runs out sends nothing more and lists what it did not send", async () => {
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    try {
      install(
        base({
          intercept: async (r, next) => {
            const res = await next();
            if (r.method !== "GET") skew = 36_000;
            return res;
          },
        }),
      );
      const out = await save({
        persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }, { type: "Religion", value: "Quaker" }] }],
        removePersonIds: [],
      });
      expect(fake.writes()).toHaveLength(1);
      expect(out.notSent).toEqual([
        { person: "PSAV-JOHN", what: "Religion: Quaker", reason: "the call ran out of time before it was sent" },
      ]);
      expect(out.persons[0].facts!.map((f) => f.type)).toEqual(["Occupation"]);
    } finally {
      clock.mockRestore();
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
          // Both saves write to the one person's URL, so each write is told apart by the fact it sends.
          const type = String(r.body?.persons?.[0]?.facts?.[0]?.type ?? "");
          order.push(/Occupation|Religion/.test(type) ? "first" : /Residence|Cremation/.test(type) ? "second" : `other ${type}`);
          await new Promise((res) => setTimeout(res, 5));
        },
      }),
    );
    await Promise.all([
      save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }, { type: "Religion", value: "Quaker" }] }] }),
      save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Residence", date: "1860", place: "Salem" }, { type: "Cremation", date: "1870" }] }] }),
    ]);
    expect(order).toHaveLength(4);
    expect([order.join(","), order.join(",")]).toContainEqual(expect.stringMatching(/^(first,first,second,second|second,second,first,first)$/));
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

  it("matches the alternate types whatever their capitalization: `death (alternate)` is sent as `Death (alternate)`", async () => {
    install(base());
    const out = await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "death (alternate)", date: "1870" }] }] });
    expect(creates()[0].body.persons[0].facts.map((f: any) => f.type)).toEqual(["data:,Death%20(alternate)"]);
    expect(creates()[0].body.persons[0].living).toBe(false);
    expect(out.persons[0].facts!.find((f) => f.date === "1870")!.type).toBe("Death (alternate)");
  });

  // ─── Named test 5 ──────────────────────────────────────────────────────────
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

  it("links a place text with no standard_place to the place of the text's own name, not one matched through another name", async () => {
    // The real resolver over the live shapes of 2026-12-28: the university is
    // also called "Buffalo" and outscores the city.
    const actual = await vi.importActual<typeof import("../../src/utils/place-resolver.js")>("../../src/utils/place-resolver.js");
    actual.__clearPlaceResolverCachesForTests();
    vi.mocked(resolveStandardPlace).mockImplementation(actual.resolveStandardPlace);
    const CITY = "Buffalo, Erie, New York, United States";
    const SUNY = `State University of New York at Buffalo, ${CITY}`;
    vi.mocked(standardPlaceToRepId).mockImplementation(async (s) => (s === CITY ? "4608724" : s === SUNY ? "10492519" : null));
    const hit = (id: string, name: string, fullName: string, score: number) => ({ id, score, content: { gedcomx: { places: [{ id, display: { name, fullName, type: "City" } }] } } });
    install(base({
      intercept: async (r, next) =>
        r.url.includes("/platform/places/search")
          ? new Response(JSON.stringify({ entries: [hit("10492519", "State University of New York at Buffalo", SUNY, 100), hit("4608724", "Buffalo", CITY, 84)] }), { status: 200 })
          : next(),
    }));
    await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Death", date: "May 1897", place: CITY }] }] });
    const death = creates()[0].body.persons[0].facts.find((f: any) => f.type === `${GX}Death`);
    expect(death.place).toEqual({ original: CITY, description: `${API}/platform/places/description/4608724` });
  });

  it.each([
    ["agrees with `place`: it is used, with no resolver call", "Boston", 0],
    ["contradicts `place`: `place` is resolved instead", "Boston, Lincolnshire, England", 1],
  ])("a `standard_place` that %s", async (_label, place, resolverCalls) => {
    const std = "Boston, Suffolk, Massachusetts, United States";
    vi.mocked(standardPlaceToRepId).mockImplementation(async (s) => (s === std ? "1234" : null));
    install(base());
    await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Birth", date: "1801", place, standard_place: std }] }] });
    expect(resolveStandardPlace).toHaveBeenCalledTimes(resolverCalls);
    const birth = creates()[0].body.persons[0].facts[0];
    expect(birth.place).toEqual(resolverCalls === 0 ? { original: place, description: `${API}/platform/places/description/1234` } : { original: place });
  });

  it.each([
    ["names no remark", "Lviv, Galicia, Austria"],
    ["ends in a lowercase remark", "Lviv, Galicia, Austria (now Ukraine)"],
  ])("leaves a resolved place unlinked when it is in another country than a text that %s", async (_label, place) => {
    vi.mocked(resolveStandardPlace).mockResolvedValue("Galicia, Spain");
    vi.mocked(standardPlaceToRepId).mockResolvedValue("1234");
    install(base());
    await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Birth", date: "1801", place }] }] });
    expect(resolveStandardPlace).toHaveBeenCalledTimes(1);
    expect(creates()[0].body.persons[0].facts[0].place).toEqual({ original: place });
  });

  it("links a resolved place that agrees with the text once its remark is set aside", async () => {
    vi.mocked(resolveStandardPlace).mockResolvedValue("Boston, Suffolk, Massachusetts, United States");
    vi.mocked(standardPlaceToRepId).mockResolvedValue("1234");
    install(base());
    await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Birth", date: "1801", place: "Boston, Massachusetts (now part of Greater Boston)" }] }] });
    expect(creates()[0].body.persons[0].facts[0].place).toEqual({
      original: "Boston, Massachusetts (now part of Greater Boston)",
      description: `${API}/platform/places/description/1234`,
    });
  });

  it("gives a written fact's standard place as user_tree_read does, not as the write's answer names it, and asks for English", async () => {
    vi.mocked(standardPlaceToRepId).mockResolvedValue("1234");
    // live run: a write's answer named the place alone, "أوهايو" before "Ohio"; a read
    // named it "Ohio, United States".
    const asLive = async (r: FakeRequest, next: () => Promise<Response>) => {
      const res = await next();
      if (res.status !== 200) return res;
      const body = await res.json();
      const names = r.method === "POST" ? ["أوهايو", "Ohio"] : ["أوهايو", "Ohio, United States"];
      for (const p of body.persons ?? [])
        for (const f of p.facts ?? [])
          if (f.place?.description) f.place.normalized = [{ value: names[0], lang: "ar" }, { value: names[1], lang: "en" }];
      return new Response(JSON.stringify(body), { status: 200, headers: res.headers });
    };
    install(base({ intercept: asLive }));
    const ohio = { place: "Ohio", standard_place: "Ohio, United States" };
    const created = await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Burial", date: "1870", ...ohio }] }] });
    const burial = created.persons[0].facts!.find((f) => f.type === "Burial")!;
    expect(burial).toMatchObject({ place: "Ohio", standard_place: "Ohio, United States" });
    const placed = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Burial", date: "1871", ...ohio }] }] });
    expect(placed.persons[0].facts).toEqual([expect.objectContaining({ place: "Ohio", standard_place: "Ohio, United States" })]);
    const kept = await save({ persons: [{ id: created.persons[0].id, facts: [{ id: burial.id, type: "Burial", date: "1872" }] }] });
    expect(kept.persons[0].facts).toEqual([expect.objectContaining({ id: burial.id, date: "1872", place: "Ohio", standard_place: "Ohio, United States" })]);
    expect(fake.state.requests.filter((r) => r.headers["accept-language"] !== "en").map((r) => `${r.method} ${pathOf(r)}`)).toEqual([]);
  });

  it("saves a Residence with a date and neither place nor value as `data:,Residence`, which reads back as Residence", async () => {
    install(base());
    const out = await save({
      persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Birth", date: "1801" }, { type: "Residence", date: "1850" }] }],
    });
    expect(creates()[0].body.persons[0].facts.map((f: any) => f.type)).toEqual([`${GX}Birth`, "data:,Residence"]);
    expect(out.persons[0].facts?.map((f) => f.type)).toEqual(["Birth", "Residence", "Death"]);
    expect(out.notSent).toBeUndefined();
  });

  it("a person created deceased gets FamilySearch's undated Death, and a later dated Death is sent under its id", async () => {
    install(base());
    const out = await save({ persons: [{ key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Burial", date: "1870" }] }] });
    const id = out.persons[0].id;
    const placeholder = person(id).facts!.find((f) => f.type === "Death")!;
    expect(placeholder.date).toBeUndefined();
    const out2 = await save({ persons: [{ id, facts: [{ type: "Death", date: "1869" }] }] });
    expect(factPosts(id).at(-1)!.body.persons[0].facts[0]).toMatchObject({ id: placeholder.id, type: `${GX}Death`, date: { original: "1869" } });
    expect(person(id).facts!.filter((f) => f.type.includes("Death"))).toEqual([expect.objectContaining({ id: placeholder.id, type: "Death", date: "1869" })]);
    expect(deletes()).toEqual([]);
    expect(out2.persons[0].facts).toEqual([expect.objectContaining({ id: placeholder.id, type: "Death", date: "1869" })]);
  });
});

describe("the tree", () => {
  it("a tree an earlier call made stays hidden when its un-hide is refused, and `warnings` says so", async () => {
    install({
      groups: [GROUP],
      persons: [familyTreePerson()],
      trees: [{ id: TREE, name: "AI Research", hidden: true, private: true, groupIds: [GROUP.id] }],
      intercept: async (r, next) => (r.method === "POST" && pathOf(r) === `/platform/trees/${TREE}` ? new Response(null, { status: 403 }) : next()),
    });
    const out = await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    expect(out.treeCreated).toBeUndefined();
    expect(fake.state.trees.get(TREE)).toMatchObject({ hidden: true, private: true });
    expect(out.warnings).toEqual([expect.stringMatching(/^The tree was not made public: .*The next save or copy that adds a person tries again\.$/)]);
  });

  it("a `Warning` on the 2xx answer to the group's create, the tree's create or the un-hide is passed on in `warnings`", async () => {
    install({
      persons: [familyTreePerson()],
      intercept: async (r, next) => {
        const res = await next();
        const p = pathOf(r);
        if (r.method !== "POST" || !(p === "/platform/groups" || p.startsWith("/platform/trees"))) return res;
        const headers = new Headers(res.headers);
        headers.set("warning", `299 FamilySearch "Noted ${p}"`);
        const body = await res.text();
        return new Response(body === "" ? null : body, { status: res.status, headers });
      },
    });
    const out = await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    const tree = [...fake.state.trees.values()][0];
    expect(tree).toMatchObject({ hidden: false, private: false });
    expect(out.warnings).toEqual([
      `the AI Research tree's group: FamilySearch said "Noted /platform/groups".`,
      `the AI Research tree: FamilySearch said "Noted /platform/trees".`,
      `making the AI Research tree public: FamilySearch said "Noted /platform/trees/${tree.id}".`,
    ]);
  });

  it("is made when there is none: group, tree, the person in it, then un-hidden, with no read of the group", async () => {
    install({ persons: [familyTreePerson()] });
    const out = await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    const tree = [...fake.state.trees.values()][0];
    expect(fake.state.groups).toEqual([expect.objectContaining({ name: "AI Research", treeIds: [tree.id] })]);
    expect(creates()[0].body.persons[0].personInfo).toEqual([{ treeId: tree.id }]);
    expect(person(out.persons[0].id).tree).toBe(tree.id);
    expect(tree).toMatchObject({ hidden: false, private: false, startingPersonId: out.persons[0].id, name: "AI Research" });
    expect(out.treeCreated).toMatch(/public on FamilySearch/);
    expect(fake.sent("/platform/groups/")).toEqual([]);
  });

  it("stays hidden, and says so, when the call that made it confirms nobody; the next save or copy that adds a person un-hides it", async () => {
    let lose = true;
    install({
      persons: [familyTreePerson()],
      intercept: async (r, next) => {
        if (lose && r.method === "POST" && pathOf(r) === "/platform/tree/persons") {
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
    expect(out.treeCreated).toMatch(/still hidden \(no person was confirmed saved in it\): the next save or copy that adds a person makes it public/);
    const again = await save({ persons: [{ key: "b", gender: "Male", names: [{ given: "Bo", surname: "Aitest" }] }] });
    expect(again.treeCreated).toBeUndefined();
    expect(fake.state.trees.get(tree.id)).toMatchObject({ hidden: false, private: false, startingPersonId: again.persons[0].id });
  });

  it.each([
    ["/platform/groups", "the AI Research tree's group"],
    ["/platform/trees", "the AI Research tree"],
  ])("a create of %s that got no answer is unconfirmed, not sent again, and stops the save", async (path, what) => {
    install({
      persons: [familyTreePerson()],
      intercept: async (r, next) => {
        if (r.method === "POST" && pathOf(r) === path) {
          await next();
          throw new TypeError("fetch failed");
        }
        return next();
      },
    });
    const out = await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    expect(fake.state.requests.filter((r) => r.method === "POST" && pathOf(r) === path)).toHaveLength(1);
    expect(out.unconfirmed).toEqual([{ what, reason: expect.stringMatching(/^sent once with no answer .*so it was not sent again/) }]);
    expect(out.notSent).toEqual([expect.objectContaining({ person: "a", what: "the new person" })]);
    expect(JSON.stringify(out)).not.toMatch(/did not make/);
    expect(creates()).toEqual([]);
    expect(fake.sent("/platform/groups/")).toEqual([]);
  });

  it.each([
    ["once: it is sent once more, with no read, and the tree is public", 1],
    ["twice: the answer says it may already be public", 2],
  ])("an un-hide whose answer is lost %s", async (_, losses) => {
    let lost = 0;
    install({
      persons: [familyTreePerson()],
      intercept: async (r, next) => {
        if (lost < losses && r.method === "POST" && /^\/platform\/trees\/[^/]+$/.test(pathOf(r))) {
          lost++;
          await next();
          throw new TypeError("fetch failed");
        }
        return next();
      },
    });
    const out = await save({ persons: [{ key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] }] });
    const unhides = fake.state.requests.filter((r) => /^\/platform\/trees\/[^/]+$/.test(pathOf(r)));
    // One read of the tree before the un-hide, and none after.
    expect(unhides.map((r) => r.method)).toEqual(["GET", "POST", "POST"]);
    expect([...fake.state.trees.values()][0]).toMatchObject({ hidden: false, private: false });
    if (losses === 1) expect(out.treeCreated).toMatch(/it is public on FamilySearch/);
    else expect(out.treeCreated).toMatch(/It may already be public: the change that makes it public got no answer/);
  });

  it("when the tree cannot be made, each new person is listed as not sent", async () => {
    install({
      persons: [familyTreePerson()],
      intercept: async (r, next) => (r.method === "POST" && pathOf(r) === "/platform/trees" ? new Response(null, { status: 400 }) : next()),
    });
    const out = await save({
      persons: [
        { key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }] },
        { key: "b", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] },
      ],
    });
    expect(out.notSent?.map((x) => [x.person, x.what])).toEqual([
      ["a", "the new person"],
      ["b", "the new person"],
    ]);
    expect(creates()).toEqual([]);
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

describe("a saved person's facts", () => {
  it("a change by id that sends only `standard_place` keeps the place as written, and links the standard place when the two agree", async () => {
    const std = "Boston, Suffolk, Massachusetts, United States";
    vi.mocked(standardPlaceToRepId).mockImplementation(async (s) => (s === std ? "1234" : null));
    install(base());
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", standard_place: std }] }] });
    expect(factPosts("PSAV-JOHN")[0].body.persons[0].facts[0].place).toEqual({ original: "Boston", description: `${API}/platform/places/description/1234` });
    expect(resolveStandardPlace).not.toHaveBeenCalled();
    expect(person("PSAV-JOHN").facts!.find((f) => f.id === "f-res")).toMatchObject({ place: "Boston" });
  });

  it("gives a place the model named by `standard_place` as a read names it, not as the model wrote it", async () => {
    vi.mocked(standardPlaceToRepId).mockResolvedValue("1234");
    vi.mocked(repIdToStandardPlace).mockResolvedValue("Boston, Suffolk, Massachusetts, United States");
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper", place: "Boston", standard_place: "Boston, Massachusetts" }] }] });
    expect(repIdToStandardPlace).toHaveBeenCalledWith("1234");
    expect(out.persons[0].facts![0].standard_place).toBe("Boston, Suffolk, Massachusetts, United States");
  });

  it.each([
    ["a new `Death`", [{ id: "f-death", date: "1870" }, { type: "Death", date: "1871" }]],
    ["another fact's type changed to `Death`", [{ id: "f-death", date: "1870" }, { id: "f-dalt", type: "Death" }]],
  ])("an empty Death given a date by its id, with %s in the same save, is two Deaths: nothing is sent", async (_, facts) => {
    install(base({ persons: [johnEmptyDeath()] }));
    await expect(save({ persons: [{ id: "PSAV-JOHN", facts }] })).rejects.toThrow(/PSAV-JOHN has a Death \(f-death\).*change f-death by its id.*Nothing was sent/s);
    expect(onlyGets()).toBe(true);
  });

  it("an empty Death given a date by its id, and nothing else, is a change by id", async () => {
    install(base({ persons: [johnEmptyDeath()] }));
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-death", date: "1870" }] }] });
    expect(factPosts("PSAV-JOHN").map((r) => r.body.persons[0].facts[0])).toEqual([{ id: "f-death", type: `${GX}Death`, date: { original: "1870" } }]);
    expect(deletes()).toEqual([]);
    expect(person("PSAV-JOHN").facts!.find((f) => f.id === "f-dalt")).toMatchObject({ date: "1865", place: "Salem" });
  });

  it("a swap of two vitals' types is refused with a way on that works; one change into a kept vital gets only that refusal", async () => {
    const chr = { id: "f-chr", type: "Christening", date: "1801" };
    install(base({ persons: [johnWith(chr)] }));
    const swap = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-birth", type: "Christening" }, { id: "f-chr", type: "Birth" }] }] }).catch((e) => e);
    expect(swap).toBeInstanceOf(RoutineAnswer);
    expect(swap.message).toMatch(/send f-birth's as `Christening \(alternate\)` in this save, and change it to Christening by its id in the next/);
    expect(onlyGets()).toBe(true);

    // The way on it names works.
    install(base({ persons: [johnWith(chr)] }));
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-birth", type: "Christening (alternate)" }, { id: "f-chr", type: "Birth" }] }] });
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-birth", type: "Christening" }] }] });
    const facts = person("PSAV-JOHN").facts!;
    expect(facts.find((f) => f.id === "f-birth")).toMatchObject({ type: "Christening", date: "3 Feb 1801" });
    expect(facts.find((f) => f.id === "f-chr")).toMatchObject({ type: "Birth", date: "1801" });

    install(base({ persons: [johnWith({ id: "f-occ", type: "Occupation", value: "Cooper" })] }));
    const one = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-occ", type: "Birth" }] }] }).catch((e) => e);
    expect(one.message).toMatch(/PSAV-JOHN has a Birth \(f-birth/);
    expect(one.message).not.toMatch(/each take a type/);
  });

  it("a change by id with no `place` sends the stored place whole, calls no resolver, and keeps the id", async () => {
    install(base({ persons: [johnWith({ id: "f-occ", type: "Occupation", value: "Cooper", place: "Salem", placeLink: `${API}/platform/places/description/77` })] }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", date: "1851" }, { id: "f-occ", value: "Barrel maker" }] }] });
    expect(factPosts("PSAV-JOHN").map((r) => r.body.persons[0].facts[0])).toEqual([
      { id: "f-res", type: `${GX}Residence`, date: { original: "1851" }, place: { original: "Boston" } },
      { id: "f-occ", type: `${GX}Occupation`, value: "Barrel maker", place: { original: "Salem", description: `${API}/platform/places/description/77` } },
    ]);
    expect(resolveStandardPlace).not.toHaveBeenCalled();
    expect(standardPlaceToRepId).not.toHaveBeenCalled();
    expect(person("PSAV-JOHN").facts!.find((f) => f.id === "f-res")).toMatchObject({ date: "1851", place: "Boston" });
    expect(out.refused).toBeUndefined();
  });

  it("adds a fact, and the answer gives it with its id", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] });
    const added = person("PSAV-JOHN").facts!.find((f) => f.type === "Occupation")!;
    expect(out.persons[0].facts).toEqual([{ id: added.id, type: "Occupation", value: "Cooper" }]);
  });

  it("a save that removes the Birth and adds a new one sends the new birth under the old id and no DELETE", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-birth"], facts: [{ type: "Birth", date: "5 May 1802", place: "Salem" }] }] });
    expect(deletes()).toEqual([]);
    expect(factPosts("PSAV-JOHN").map((r) => r.body.persons[0].facts[0])).toEqual([{ id: "f-birth", type: `${GX}Birth`, date: { original: "5 May 1802" }, place: { original: "Salem" } }]);
    expect(person("PSAV-JOHN").facts!.filter((f) => f.type === "Birth")).toEqual([expect.objectContaining({ id: "f-birth", date: "5 May 1802" })]);
    expect(out.persons[0].facts).toEqual([expect.objectContaining({ id: "f-birth", type: "Birth", date: "5 May 1802" })]);
  });

  it("the same for Death: no DELETE, and the person is still deceased with the new date", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-death"], facts: [{ type: "Death", date: "1871" }] }] });
    expect(deletes()).toEqual([]);
    expect(factPosts("PSAV-JOHN")[0].body.persons[0].facts[0].id).toBe("f-death");
    expect(person("PSAV-JOHN").living).toBe(false);
    expect(person("PSAV-JOHN").facts!.filter((f) => f.type === "Death")).toEqual([expect.objectContaining({ id: "f-death", date: "1871" })]);
    expect(out.persons[0].facts).toEqual([expect.objectContaining({ id: "f-death", type: "Death", date: "1871" })]);
    expect(out.persons[0]).not.toHaveProperty("living");
  });

  // ─── Named test 6 ──────────────────────────────────────────────────────────
  it("a `Death` with no `id` for a person who has a dated Death sends nothing and names that Death's id; the same save changing that Death's type to `Death (alternate)` by id sends the type change first, then the new Death, and the old Death's source is tied to it by its id", async () => {
    install(base());
    await expect(save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Death", date: "1871" }] }] })).rejects.toThrow(
      /PSAV-JOHN has a Death \(f-death, 1870\).*change f-death by its id; change its type to `Death \(alternate\)` by its id.*or `remove` it/s,
    );
    expect(onlyGets()).toBe(true);

    install(
      base({
        persons: [{ ...john(), sources: [{ id: "sr-1", descriptionId: "SD-1", tags: [{ resource: `${GX}Death` }] }] }],
        descriptions: [{ id: "SD-1", title: "Burial register" }, { id: "SD-2", title: "Death certificate" }],
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Death", date: "1871", place: "Salem", sources: [{ ref: "SD-2" }] }, { id: "f-death", type: "Death (alternate)" }] }] });
    const posts = factPosts("PSAV-JOHN").map((r) => r.body.persons[0].facts);
    expect(posts).toEqual([
      [{ id: "f-death", type: "data:,Death%20(alternate)", date: { original: "1870" } }],
      [{ type: `${GX}Death`, date: { original: "1871" }, place: { original: "Salem" } }],
    ]);
    const facts = person("PSAV-JOHN").facts!;
    expect(facts.find((f) => f.id === "f-death")).toMatchObject({ type: "data:,Death%20(alternate)", date: "1870" });
    const death = facts.find((f) => f.type === "Death")!;
    expect(death).toMatchObject({ date: "1871" });
    expect(death.id).not.toBe("f-death");
    expect(person("PSAV-JOHN").living).toBe(false);
    expect(out.persons[0].facts!.map((f) => [f.id, f.type])).toEqual([
      ["f-death", "Death (alternate)"],
      [death.id, "Death"],
    ]);
    expect(out.persons[0]).not.toHaveProperty("living");
    // The old Death's source is re-tied to its id between the type change and the new Death.
    const at = (pred: (r: FakeRequest) => boolean) => fake.state.requests.findIndex(pred);
    const typeChange = at((r) => r.body?.persons?.[0]?.facts?.[0]?.id === "f-death");
    const retie = at((r) => r.body?.persons?.[0]?.sources?.[0]?.id === "sr-1");
    const newDeath = at((r) => r.body?.persons?.[0]?.facts?.[0]?.type === `${GX}Death`);
    expect(fake.state.requests[retie].body.persons[0].sources[0].tags).toEqual([{ conclusionId: "f-death" }]);
    expect(typeChange).toBeLessThan(retie);
    expect(retie).toBeLessThan(newDeath);
    expect(person("PSAV-JOHN").sources!.find((r) => r.descriptionId === "SD-2")!.tags).toEqual([{ resource: `${GX}Death` }]);
    const read = await readOne("PSAV-JOHN");
    expect(factRefs(read, "f-death")).toEqual([{ ref: "SD-1" }]);
    expect(factRefs(read, death.id)).toEqual([{ ref: "SD-2" }]);
  });

  // ─── Named test 7 ──────────────────────────────────────────────────────────
  it.each([
    ["a new person", { key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Birth", date: "1801" }, { type: "birth", date: "1802" }] }],
    ["a saved person", { id: "PSAV-JOHN", remove: ["f-birth"], facts: [{ type: "Birth", date: "1801" }, { type: "Birth", date: "1802" }] }],
  ])("two `Birth`s for one person in one save send nothing (%s)", async (_, p) => {
    install(base());
    await expect(save({ persons: [p] })).rejects.toThrow(/one Birth.*`Birth \(alternate\)`.*Nothing was sent/s);
    expect(onlyGets()).toBe(true);
  });

  it("an alternate's id sent with type `Birth`, with the Birth's type changed to `Birth (alternate)` in the same save, sends the Birth's change first", async () => {
    install(base({ persons: [johnWith({ id: "f-alt", type: "data:,Birth%20(alternate)", date: "1802" })] }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-alt", type: "Birth" }, { id: "f-birth", type: "Birth (alternate)" }] }] });
    expect(factPosts("PSAV-JOHN").map((r) => r.body.persons[0].facts.map((f: any) => [f.id, f.type]))).toEqual([
      [["f-birth", "data:,Birth%20(alternate)"]],
      [["f-alt", `${GX}Birth`]],
    ]);
    const facts = person("PSAV-JOHN").facts!;
    expect(facts.find((f) => f.id === "f-alt")).toMatchObject({ type: "Birth", date: "1802" });
    expect(facts.find((f) => f.id === "f-birth")).toMatchObject({ type: "data:,Birth%20(alternate)", date: "3 Feb 1801" });
    expect(deletes()).toEqual([]);
    expect(out.persons[0].facts!.map((f) => [f.id, f.type])).toEqual([
      ["f-birth", "Birth (alternate)"],
      ["f-alt", "Birth"],
    ]);
  });

  it("when the change that frees the Birth is refused, the change that takes it is not sent", async () => {
    install(
      base({
        persons: [johnWith({ id: "f-alt", type: "data:,Birth%20(alternate)", date: "1802" })],
        intercept: async (r, next) => (r.body?.persons?.[0]?.facts?.[0]?.id === "f-birth" ? new Response(null, { status: 400 }) : next()),
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-alt", type: "Birth" }, { id: "f-birth", type: "Birth (alternate)" }] }] });
    expect(factPosts("PSAV-JOHN")).toHaveLength(1);
    expect(out.notSent).toEqual([expect.objectContaining({ person: "PSAV-JOHN", reason: "the change that frees PSAV-JOHN's Birth was not saved" })]);
    expect(person("PSAV-JOHN").facts!.find((f) => f.id === "f-birth")).toMatchObject({ type: "Birth", date: "3 Feb 1801" });
  });

  it("a person whose only Birth is a `Birth (alternate)` gets an Occupation added: one fact POST, and no DELETE", async () => {
    install(base({ persons: [{ ...john(), facts: [{ id: "f-alt", type: "data:,Birth%20(alternate)", date: "1802" }, { id: "f-death", type: "Death", date: "1870" }] }] }));
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] });
    expect(factPosts("PSAV-JOHN").map((r) => r.body.persons[0].facts.map((f: any) => f.type))).toEqual([[`${GX}Occupation`]]);
    expect(deletes()).toEqual([]);
    expect(person("PSAV-JOHN").facts!.find((f) => f.id === "f-alt")).toMatchObject({ type: "data:,Birth%20(alternate)", date: "1802" });
  });

  it("removing the Birth with an alternate left sends one DELETE, and the alternate stays an alternate", async () => {
    install(base({ persons: [johnWith({ id: "f-alt", type: "data:,Birth%20(alternate)", date: "1802" })] }));
    await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-birth"] }] });
    expect(factPosts("PSAV-JOHN")).toEqual([]);
    expect(deletes().map((d) => pathOf(d))).toEqual(["/platform/tree/persons/PSAV-JOHN/conclusions/f-birth"]);
    expect(person("PSAV-JOHN").facts!.find((f) => f.id === "f-alt")).toMatchObject({ type: "data:,Birth%20(alternate)", date: "1802" });
  });

  // ─── Named test 8 ──────────────────────────────────────────────────────────
  it("an `Occupation` sent by its id as a `Religion` keeps its id and its source", async () => {
    install(
      base({
        persons: [{ ...johnWith({ id: "f-occ", type: "Occupation", value: "Quaker minister" }), sources: [{ id: "sr-1", descriptionId: "SD-1", tags: [{ conclusionId: "f-occ" }] }] }],
        descriptions: [{ id: "SD-1", title: "Meeting minutes, 1840" }],
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-occ", type: "Religion" }] }] });
    expect(factPosts("PSAV-JOHN")[0].body.persons[0].facts).toEqual([{ id: "f-occ", type: `${GX}Religion`, value: "Quaker minister" }]);
    expect(out.persons[0].facts).toEqual([{ id: "f-occ", type: "Religion", value: "Quaker minister" }]);
    const read = (await userTreeReadTool({ personIds: ["PSAV-JOHN"] } as never, LOCAL)).persons[0];
    expect(read.facts!.find((f) => f.id === "f-occ")).toMatchObject({ type: "Religion", value: "Quaker minister", sources: [{ ref: "SD-1" }] });
    expect(read.facts!.some((f) => f.type === "Occupation")).toBe(false);
  });

  // ─── Named test 9 ──────────────────────────────────────────────────────────
  it("a `value` saved on a death is read back on it, and is still on it after a later change to that death", async () => {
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
    expect(changed.persons[0].facts).toEqual([expect.objectContaining({ id: deathId, value: "Drowned in the harbour" })]);
  });

  // ─── Named test 10 ─────────────────────────────────────────────────────────
  it("a change to a fact whose reason the researcher wrote leaves that reason on it", async () => {
    install(base({ persons: [johnWith({ id: "f-occ", type: "Occupation", value: "Cooper", reason: "Seen in the 1850 census" })] }));
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-occ", date: "1850" }] }] });
    expect(factPosts("PSAV-JOHN")[0].body.persons[0].facts[0]).toMatchObject({ id: "f-occ", value: "Cooper", attribution: { changeMessage: "Seen in the 1850 census" } });
    expect(person("PSAV-JOHN").facts!.find((f) => f.id === "f-occ")).toMatchObject({ date: "1850", value: "Cooper", reason: "Seen in the 1850 census" });
  });

  it("an alternate's reason goes back too, and its `value` stays its own", async () => {
    install(base({ persons: [johnWith({ id: "f-alt", type: "data:,Death%20(alternate)", date: "1871", value: "Of a fever", reason: "Family Bible" })] }));
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-alt", place: "Salem" }] }] });
    expect(factPosts("PSAV-JOHN")[0].body.persons[0].facts[0]).toMatchObject({ value: "Of a fever", attribution: { changeMessage: "Family Bible" } });
  });

  it("a type change from an alternate to the vital moves its `value` into the reason", async () => {
    install(base({ persons: [johnWith({ id: "f-alt", type: "data:,Death%20(alternate)", date: "1871", value: "Of a fever" })] }));
    await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-death"], facts: [{ id: "f-alt", type: "Death" }] }] });
    expect(deletes().map(pathOf)).toEqual(["/platform/tree/persons/PSAV-JOHN/conclusions/f-death"]);
    const sent = factPosts("PSAV-JOHN")[0].body.persons[0].facts[0];
    expect(sent).toEqual({ id: "f-alt", type: `${GX}Death`, date: { original: "1871" }, attribution: { changeMessage: "Of a fever" } });
    expect(person("PSAV-JOHN").living).toBe(false);
  });

  it.each([
    ["a new death", { key: "a", gender: "Male", names: [{ given: "Zeb", surname: "Aitest" }], facts: [{ type: "Death", date: "1870", value: "x".repeat(2_001) }] }],
    ["an alternate death made the death, with the death removed", { id: "PSAV-JOHN", remove: ["f-death"], facts: [{ id: "f-alt", type: "Death" }] }],
  ])("a value over 2,000 characters on %s is refused with nothing sent", async (_, p) => {
    install(base({ persons: [johnWith({ id: "f-alt", type: "data:,Death%20(alternate)", date: "1871", value: "y".repeat(2_001) })] }));
    await expect(save({ persons: [p] })).rejects.toThrow(/2,000/);
    expect(onlyGets()).toBe(true);
  });

  it("an alternate takes a `value` longer than 2,000 characters", async () => {
    install(base());
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Death (alternate)", date: "1871", value: "z".repeat(3_000) }] }] });
    expect(person("PSAV-JOHN").facts!.find((f) => f.type === "data:,Death%20(alternate)")!.value).toHaveLength(3_000);
  });

  it("removing the only Birth deletes it", async () => {
    install(base());
    await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-birth"] }] });
    expect(deletes().map(pathOf)).toEqual(["/platform/tree/persons/PSAV-JOHN/conclusions/f-birth"]);
  });

  it("changes a saved person's gender, and the answer gives it", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", gender: "Unknown" }] });
    expect(person("PSAV-JOHN").gender).toBe("Unknown");
    expect(out.persons[0].gender).toBe("Unknown");
  });
});

describe("a saved person's names", () => {
  it("a name changed by id, or moved to preferred, keeps the prefix and suffix it was read with", async () => {
    const titled = (): FakePerson => ({
      ...john(),
      names: [
        { id: "n-pref", prefix: "Dr.", given: "John", surname: "Doe", suffix: "Jr.", preferred: true },
        { id: "n-alt", given: "Johnny", surname: "Doe", suffix: "Sr." },
      ],
    });
    install(base({ persons: [titled()] }));
    await save({ persons: [{ id: "PSAV-JOHN", names: [{ id: "n-pref", given: "Jon" }] }] });
    expect(person("PSAV-JOHN").names.find((n) => n.id === "n-pref")).toMatchObject({ prefix: "Dr.", given: "Jon", surname: "Doe", suffix: "Jr." });

    install(base({ persons: [titled()] }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", names: [{ id: "n-alt", preferred: true }] }] });
    expect(namePosts("PSAV-JOHN")).toHaveLength(1);
    const names = person("PSAV-JOHN").names;
    expect(names.find((n) => n.id === "n-pref")).toMatchObject({ given: "Johnny", suffix: "Sr.", preferred: true });
    expect(names.find((n) => n.id === "n-pref")).not.toHaveProperty("prefix");
    expect(names.find((n) => n.id === "n-alt")).toMatchObject({ prefix: "Dr.", given: "John", suffix: "Jr." });
    expect(out.persons[0].names).toContainEqual(expect.objectContaining({ id: "n-alt", prefix: "Dr.", given: "John", suffix: "Jr." }));
  });

  const withReasons = (): FakePerson => ({
    ...john(),
    names: [
      { id: "n-pref", given: "John", surname: "Doe", preferred: true, reason: "From the family Bible" },
      { id: "n-alt", given: "Johnny", surname: "Doe", type: "AlsoKnownAs", reason: "Signature on the will" },
    ],
  });

  it("changes a name by id and adds an alternate name; removes an alternate name", async () => {
    install(base());
    await save({ persons: [{ id: "PSAV-JOHN", names: [{ id: "n-pref", given: "Jonathan" }, { given: "Jack", surname: "Doe" }], remove: ["n-alt"] }] });
    const names = person("PSAV-JOHN").names;
    expect(names.find((n) => n.id === "n-pref")).toMatchObject({ given: "Jonathan", surname: "Doe", preferred: true });
    expect(names.some((n) => n.given === "Jack")).toBe(true);
    expect(names.some((n) => n.id === "n-alt")).toBe(false);
  });

  it("a name with a reason keeps it through a change", async () => {
    install(base({ persons: [withReasons()] }));
    await save({ persons: [{ id: "PSAV-JOHN", names: [{ id: "n-pref", given: "Jonathan" }] }] });
    expect(namePosts("PSAV-JOHN")[0].body.persons[0].names[0].attribution).toEqual({ changeMessage: "From the family Bible" });
    expect(person("PSAV-JOHN").names.find((n) => n.id === "n-pref")).toMatchObject({ given: "Jonathan", reason: "From the family Bible" });
  });

  it("preferred: true on an alternate name is one update: the texts, types and reasons trade places, each name keeps its id, and no DELETE", async () => {
    install(base({ persons: [withReasons()] }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", names: [{ id: "n-alt", preferred: true }] }] });
    const posts = namePosts("PSAV-JOHN");
    expect(posts).toHaveLength(1);
    expect(posts[0].body.persons[0].names.map((n: any) => [n.id, n.preferred ?? false, n.nameForms[0].parts[0].value, n.type, n.attribution?.changeMessage])).toEqual([
      ["n-pref", true, "Johnny", `${GX}AlsoKnownAs`, "Signature on the will"],
      ["n-alt", false, "John", `${GX}BirthName`, "From the family Bible"],
    ]);
    expect(deletes()).toEqual([]);
    const names = person("PSAV-JOHN").names;
    expect(names.find((n) => n.id === "n-pref")).toMatchObject({ given: "Johnny", type: "AlsoKnownAs", preferred: true, reason: "Signature on the will" });
    expect(names.find((n) => n.id === "n-alt")).toMatchObject({ given: "John", reason: "From the family Bible" });
    expect(names.find((n) => n.id === "n-alt")!.type ?? "BirthName").toBe("BirthName");
    expect(out.persons[0].names).toEqual([
      { id: "n-pref", given: "Johnny", surname: "Doe", type: "AlsoKnownAs", preferred: true },
      { id: "n-alt", given: "John", surname: "Doe", type: "BirthName" },
    ]);
  });

  it("a new name with preferred: true goes into the preferred name's id, and the former one becomes a new alternate in the same update", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", names: [{ given: "Jonathan", surname: "Doe", preferred: true }] }] });
    expect(namePosts("PSAV-JOHN")).toHaveLength(1);
    expect(namePosts("PSAV-JOHN")[0].body.persons[0].names.map((n: any) => [n.id, n.nameForms[0].parts[0].value])).toEqual([
      ["n-pref", "Jonathan"],
      [undefined, "John"],
    ]);
    expect(deletes()).toEqual([]);
    const names = person("PSAV-JOHN").names;
    expect(names.find((n) => n.preferred)).toMatchObject({ id: "n-pref", given: "Jonathan" });
    expect(names.filter((n) => !n.preferred).map((n) => n.given).sort()).toEqual(["John", "Johnny"]);
    const kept = names.find((n) => n.given === "John")!;
    expect(out.persons[0].names!.map((n) => n.id)).toEqual(["n-pref", kept.id]);
  });
});

describe("writes that fail", () => {
  it.each([
    ["a wait that would run past the call's time", "3600", 1, /waiting would have run past the call's time/],
    ["a fourth request to wait", "0", 4, /asked to wait before more changes 4 times in a row/],
  ])("a write FamilySearch answers 429 to is in `notSent`, not `refused`, after %s", async (_, retryAfter, posts, reason) => {
    install(base({ intercept: async (r, next) => (r.method === "POST" ? new Response(null, { status: 429, headers: { "retry-after": retryAfter } }) : next()) }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] });
    expect(out.refused).toBeUndefined();
    expect(out.notSent).toEqual([{ person: "PSAV-JOHN", what: "Occupation: Cooper", reason: expect.stringMatching(reason) }]);
    expect(factPosts("PSAV-JOHN")).toHaveLength(posts);
  });

  it("a saved person nothing was written to is not in `persons`", async () => {
    install(base());
    const same = await save({ persons: [{ id: "PSAV-JOHN", gender: "Male" }] });
    expect(fake.writes()).toEqual([]);
    expect(same.persons).toEqual([]);

    install(base({ intercept: async (r, next) => (r.method === "POST" ? new Response(null, { status: 400 }) : next()) }));
    const refused = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] });
    expect(refused.refused).toHaveLength(1);
    expect(refused.persons).toEqual([]);
  });

  it("a new fact whose answer is lost is sent once, is unconfirmed, and nothing is read", async () => {
    install(
      base({
        intercept: async (r, next) => {
          if (r.method === "POST" && pathOf(r) === "/platform/tree/persons/PSAV-JOHN") {
            await next();
            throw new TypeError("fetch failed");
          }
          return next();
        },
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }] });
    expect(factPosts("PSAV-JOHN")).toHaveLength(1);
    expect(out.unconfirmed).toEqual([{ person: "PSAV-JOHN", what: "Occupation: Cooper", reason: expect.stringMatching(/^sent once with no answer .*so it was not sent again/) }]);
    const firstWrite = fake.state.requests.findIndex((r) => r.method !== "GET");
    expect(fake.state.requests.slice(firstWrite).filter((r) => r.method === "GET")).toEqual([]);
    // Nothing was confirmed written to them, so they are not in `persons`.
    expect(out.persons).toEqual([]);
  });

  it.each([
    ["landed", true],
    ["did not land", false],
  ])("a change by id whose answer is lost is sent once more (it %s)", async (_, landed) => {
    let lost = false;
    install(
      base({
        intercept: async (r, next) => {
          if (!lost && r.method === "POST" && pathOf(r) === "/platform/tree/persons/PSAV-JOHN") {
            lost = true;
            if (landed) await next();
            throw new TypeError("fetch failed");
          }
          return next();
        },
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", date: "1851" }] }] });
    expect(factPosts("PSAV-JOHN")).toHaveLength(2);
    expect(out.unconfirmed).toBeUndefined();
    expect(person("PSAV-JOHN").facts!.find((f) => f.id === "f-res")!.date).toBe("1851");
    expect(personReads("PSAV-JOHN")).toHaveLength(1);
  });

  it("a change by id with no answer twice is unconfirmed", async () => {
    install(base({ intercept: async (r, next) => (r.method === "POST" && pathOf(r) === "/platform/tree/persons/PSAV-JOHN" ? Promise.reject(new TypeError("fetch failed")) : next()) }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", date: "1851" }] }] });
    expect(factPosts("PSAV-JOHN")).toHaveLength(2);
    expect(out.unconfirmed).toEqual([expect.objectContaining({ person: "PSAV-JOHN", reason: expect.stringMatching(/^sent twice with no answer either time/) })]);
  });

  it.each([
    ["a 404", 404],
    ["a 410", 410],
  ])("a lost delete is sent once more, and %s on the resend counts as done", async (_, status) => {
    let n = 0;
    install(
      base({
        intercept: async (r, next) => {
          if (r.method !== "DELETE") return next();
          if (++n === 1) {
            await next();
            throw new TypeError("fetch failed");
          }
          return new Response(null, { status });
        },
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-res"] }] });
    expect(deletes()).toHaveLength(2);
    expect(out.refused).toBeUndefined();
    expect(out.unconfirmed).toBeUndefined();
    expect(person("PSAV-JOHN").facts!.some((f) => f.id === "f-res")).toBe(false);
  });

  it("a 2xx with a Warning is saved, and its warning is passed on in `warnings`", async () => {
    install(
      base({
        intercept: async (r, next) => {
          const res = await next();
          return r.body?.persons?.[0]?.facts?.[0]?.value === "Odd"
            ? new Response(await res.text(), { status: res.status, headers: { "content-type": "application/json", warning: '299 FamilySearch "Something was not stored"' } })
            : res;
        },
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Odd" }] }] });
    expect(out.refused).toBeUndefined();
    const stored = person("PSAV-JOHN").facts!.find((f) => f.value === "Odd")!;
    expect(out.persons[0].facts).toEqual([{ id: stored.id, type: "Occupation", value: "Odd" }]);
    expect(out.warnings).toEqual(['PSAV-JOHN: Occupation: Odd: FamilySearch said "Something was not stored".']);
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
});

describe("the link to Family Tree", () => {
  it("a saved person's link is sent on an update, and replaces the old one", async () => {
    install(base({ persons: [{ ...john(), familyTreeId: "KWZZ-111" }, familyTreePerson()] }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", family_tree_id: "kwzz-999" }] });
    const link = fake.state.requests.find((r) => r.method === "POST" && pathOf(r) === "/platform/tree/persons/PSAV-JOHN");
    expect(link?.body).toEqual({ persons: [{ id: "PSAV-JOHN", "tree-person-references": [{ treePerson: { resourceId: "KWZZ-999" } }] }] });
    expect(deletes().map(pathOf)).toEqual(["/platform/tree/persons/PSAV-JOHN/tree-person-reference/tpr-PSAV-JOHN"]);
    expect(out.persons[0].family_tree_id).toBe("KWZZ-999");
    expect(person("KWZZ-999").familyTreeId).toBeUndefined();
  });

  it("a lost link is sent once, is unconfirmed, and the old link stays", async () => {
    install(
      base({
        persons: [{ ...john(), familyTreeId: "KWZZ-111" }],
        intercept: async (r, next) => (r.body?.persons?.[0]?.["tree-person-references"] ? Promise.reject(new TypeError("fetch failed")) : next()),
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", family_tree_id: "KWZZ-999" }] });
    expect(fake.writes()).toHaveLength(1);
    expect(deletes()).toEqual([]);
    expect(out.unconfirmed).toEqual([expect.objectContaining({ person: "PSAV-JOHN", what: "the link to Family Tree person KWZZ-999" })]);
    expect(person("PSAV-JOHN").familyTreeId).toBe("KWZZ-111");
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

  // ─── Named test 12 ─────────────────────────────────────────────────────────
  it.each([
    ["shows them living", { persons: [linked(), familyTreePerson({ living: true })] }],
    ["shows this researcher nothing of them", { persons: [linked(), familyTreePerson()], hiddenFromResearcher: ["KWZZ-999"] }],
  ])(
    "a save that would make a person with a `family_tree_id` deceased, whom Family Tree shows living, leaves them living, and a `Death` saved for them is sent as `Death (alternate)` (Family Tree %s)",
    async (_, opts) => {
      install({ groups: [GROUP], ...opts });
      const out = await save({ persons: [{ id: "PLNK-001", facts: [{ type: "Birth", date: "1790" }] }] });
      expect(factPosts("PLNK-001").map((r) => r.body.persons[0].facts[0].type)).toEqual([`${GX}Birth`]);
      expect(person("PLNK-001").living).toBe(true);
      expect(out.persons[0]).not.toHaveProperty("living");
      // Family Tree was read by the link.
      expect(fake.state.requests.some((r) => r.method === "GET" && pathOf(r) === "/platform/tree/persons/KWZZ-999")).toBe(true);

      const out2 = await save({ persons: [{ id: "PLNK-001", facts: [{ type: "Death", date: "1860" }] }] });
      expect(factPosts("PLNK-001").at(-1)!.body.persons[0].facts[0]).toMatchObject({ type: "data:,Death%20(alternate)", date: { original: "1860" } });
      expect(person("PLNK-001").living).toBe(true);
      expect(out2.persons[0].facts).toEqual([expect.objectContaining({ type: "Death (alternate)", date: "1860" })]);
      expect(out2.warnings).toEqual([expect.stringMatching(/PLNK-001: the Death was saved as `Death \(alternate\)`.*KWZZ-999.*shows them living or shows this researcher nothing/)]);
    },
  );

  it.each([
    ["shows them living", { persons: [linkedWithAlt(), familyTreePerson({ living: true })] }],
    ["shows this researcher nothing of them", { persons: [linkedWithAlt(), familyTreePerson()], hiddenFromResearcher: ["KWZZ-999"] }],
  ])("a fact's type changed to `Death` by id, for a linked person Family Tree %s, is kept as `Death (alternate)`, and they stay living", async (_, opts) => {
    install({ groups: [GROUP], ...opts });
    const out = await save({ persons: [{ id: "PLNK-001", facts: [{ id: "l-dalt", type: "Death", date: "1861" }] }] });
    expect(factPosts("PLNK-001").map((r) => r.body.persons[0].facts[0])).toEqual([
      expect.objectContaining({ id: "l-dalt", type: "data:,Death%20(alternate)", date: { original: "1861" } }),
    ]);
    expect(person("PLNK-001").living).toBe(true);
    expect(fake.state.requests.some((r) => r.method === "GET" && pathOf(r) === "/platform/tree/persons/KWZZ-999")).toBe(true);
    expect(out.warnings).toEqual([expect.stringMatching(/^PLNK-001: l-dalt, changed to Death, was saved as `Death \(alternate\)`.*KWZZ-999/)]);
  });

  it("a fact's type changed to `Death` by id, for a linked person Family Tree shows deceased, makes them deceased", async () => {
    install({ groups: [GROUP], persons: [linkedWithAlt(), familyTreePerson({ living: false })] });
    const out = await save({ persons: [{ id: "PLNK-001", facts: [{ id: "l-dalt", type: "Death" }] }] });
    expect(factPosts("PLNK-001").map((r) => r.body.persons[0].facts[0].type)).toEqual([`${GX}Death`]);
    expect(person("PLNK-001").living).toBe(false);
    expect(out.warnings).toBeUndefined();
  });

  it("a `Death` kept as `Death (alternate)` whose write is refused gives no warning that it was saved", async () => {
    install({
      groups: [GROUP],
      persons: [linked(), familyTreePerson({ living: true })],
      intercept: async (r, next) => (r.method === "POST" && pathOf(r) === "/platform/tree/persons/PLNK-001" ? new Response(null, { status: 400 }) : next()),
    });
    const out = await save({ persons: [{ id: "PLNK-001", facts: [{ type: "Death", date: "1860" }] }] });
    expect(out.refused).toEqual([expect.objectContaining({ person: "PLNK-001" })]);
    expect(out.warnings).toBeUndefined();
  });

  it("a linked person whom Family Tree shows deceased is given a Death with no date, as anyone else is", async () => {
    install({ groups: [GROUP], persons: [linked(), familyTreePerson({ living: false })] });
    await save({ persons: [{ id: "PLNK-001", facts: [{ type: "Birth", date: "1790" }] }] });
    expect(factPosts("PLNK-001").map((r) => r.body.persons[0].facts[0].type)).toEqual([`${GX}Birth`, `${GX}Death`]);
    expect(person("PLNK-001").living).toBe(false);
  });

  it("removing the Death of someone the rule still finds deceased replaces it with an undated one under its id, with no DELETE", async () => {
    install(base());
    await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-death"] }] });
    expect(deletes()).toEqual([]);
    expect(factPosts("PSAV-JOHN")[0].body.persons[0].facts).toEqual([{ id: "f-death", type: `${GX}Death` }]);
    expect(person("PSAV-JOHN").facts!.filter((f) => f.type === "Death")).toEqual([{ id: "f-death", type: "Death" }]);
    expect(person("PSAV-JOHN").living).toBe(false);
  });

  it("changing the type of the Death of someone the rule still finds deceased sends the type change, then a Death with no date", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-death", type: "Death (alternate)" }] }] });
    expect(factPosts("PSAV-JOHN").map((r) => [r.body.persons[0].facts[0].id, r.body.persons[0].facts[0].type, r.body.persons[0].facts[0].date])).toEqual([
      ["f-death", "data:,Death%20(alternate)", { original: "1870" }],
      [undefined, `${GX}Death`, undefined],
    ]);
    const deaths = person("PSAV-JOHN").facts!.filter((f) => f.type.includes("Death"));
    expect(deaths).toEqual([
      { id: "f-death", type: "data:,Death%20(alternate)", date: "1870" },
      { id: expect.any(String), type: "Death" },
    ]);
    expect(person("PSAV-JOHN").living).toBe(false);
    expect(out.persons[0].living).toBeUndefined();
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

describe("removals", () => {
  it("a remove id that is not a fact or name on the read is refused with nothing sent", async () => {
    install(base({ notes: { "PSAV-JOHN": [{ id: "note-2", subject: "Old", text: "Stale." }] } }));
    const err = await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-res", "note-2"] }] }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toMatch(/note-2 is not a fact, name or source on PSAV-JOHN \(a note is deleted with user_tree_note\)/);
    expect(err.message).toMatch(/Nothing was sent\.$/);
    expect(fake.writes()).toEqual([]);
    expect(fake.state.notes["PSAV-JOHN"]).toEqual([{ id: "note-2", subject: "Old", text: "Stale." }]);
  });

  it("a person's notes key is refused, naming it", async () => {
    install(base());
    const err = await save({ persons: [{ id: "PSAV-JOHN", notes: [{ title: "Parents", text: "Two candidates." }] }] }).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toBe("user_tree_save: persons[0] has a field `notes` this tool does not take. Nothing was sent.");
    expect(fake.state.requests).toEqual([]);
  });

  it("removes a person by id, last", async () => {
    install(base({ persons: [john(), { id: "PDUP-001", tree: TREE, gender: "Male", names: [{ id: "d", given: "Dup", surname: "Doe", preferred: true }] }] }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }] }], removePersonIds: ["PDUP-001"] });
    expect(out.removedPersonIds).toEqual(["PDUP-001"]);
    expect(fake.state.deleted.has("PDUP-001")).toBe(true);
    expect(deletes()[0].headers["x-reason"]).toBeTruthy();
    expect(fake.writes().at(-1)?.method).toBe("DELETE");
  });

  it("runs in the order descriptions, people, fact removals and type changes, re-ties, other facts, tags, source removals", async () => {
    install(
      base({
        persons: [
          {
            ...john(),
            sources: [
              { id: "sr-1", descriptionId: "SD-1", tags: [{ conclusionId: "f-res" }] },
              { id: "sr-2", descriptionId: "SD-2", tags: [{ resource: `${GX}Birth` }] },
            ],
          },
        ],
        descriptions: [{ id: "SD-1", title: "Directory" }, { id: "SD-2", title: "Baptism register" }],
      }),
    );
    await save({
      sources: [{ key: "bible", title: "Doe family Bible" }],
      persons: [
        {
          id: "PSAV-JOHN",
          facts: [{ type: "Occupation", value: "Cooper", sources: [{ ref: "bible" }] }, { id: "f-birth", type: "Christening" }],
          remove: ["f-res", "SD-1"],
        },
        { key: "a", gender: "Female", names: [{ given: "Ann", surname: "Aitest" }] },
      ],
    });
    const kinds = fake.writes().map((w) => {
      const path = pathOf(w);
      if (w.method === "DELETE") return path.includes("/source-references/") ? "source removal" : "fact removal";
      if (path === "/platform/sources/descriptions") return "description";
      if (path === "/platform/tree/persons") return "person";
      const ref = w.body?.persons?.[0]?.sources?.[0];
      if (ref) return ref.id ? "re-tie" : "tags";
      return "fact";
    });
    expect(kinds).toEqual(["description", "person", "fact removal", "fact", "re-tie", "fact", "tags", "source removal"]);
  });
});

describe("sources", () => {
  const withRefs = (sources: NonNullable<FakePerson["sources"]>, p: FakePerson = john()): FakePerson => ({ ...p, sources });
  const DESCS = [
    { id: "SD-1", title: "Boston directory, 1850" },
    { id: "SD-2", title: "Baptism register" },
    { id: "SD-3", title: "Tax list, 1851" },
    { id: "SD-REC", title: "1850 census, Boston", about: `https://www.familysearch.org/${REC}` },
  ];
  const newPerson = (key: string, given: string, facts: unknown[]) => ({ key, gender: "Male", names: [{ given, surname: "Aitest" }], facts });

  // ─── Issue #5188, test 1 ────────────────────────────────────────────────────
  it("a save that adds one fact with a source leaves that source's other tags, and a tag the tool did not write, in place", async () => {
    install(base({ persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ resource: `${GX}Birth` }, { resource: `${GX}Gender` }, { conclusionId: "f-res" }] }])], descriptions: DESCS }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper", sources: [{ ref: "SD-1" }] }] }] });
    const occ = person("PSAV-JOHN").facts!.find((f) => f.type === "Occupation")!;
    const tags = [{ resource: `${GX}Birth` }, { resource: `${GX}Gender` }, { conclusionId: "f-res" }, { conclusionId: occ.id }];
    expect(sourcePosts("PSAV-JOHN").map((r) => r.body.persons[0].sources)).toEqual([[{ id: "sr-1", description: DESC("SD-1"), tags }]]);
    expect(descriptionPosts()).toEqual([]);
    expect(refOf("PSAV-JOHN", "sr-1").tags).toEqual(tags);
    expect(person("PSAV-JOHN").sources).toHaveLength(1);
    expect(out.persons[0].facts).toEqual([{ id: occ.id, type: "Occupation", value: "Cooper", sources: [{ ref: "SD-1" }] }]);
    const read = await readOne("PSAV-JOHN");
    for (const id of ["f-birth", "f-res", occ.id]) expect(factRefs(read, id)).toEqual([{ ref: "SD-1" }]);
  });

  // ─── Issue #5188, test 5 ────────────────────────────────────────────────────
  it("a ref to a record already attached to the same person makes no description and no second attachment, and the same ref on two people in one save makes one description", async () => {
    install(base({ persons: [withRefs([{ id: "sr-9", descriptionId: "SD-REC" }])], descriptions: DESCS }));
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper", sources: [{ ref: REC }] }] }] });
    expect(personReads("PSAV-JOHN")[0].url).toContain("sourceDescriptions=true");
    expect(descriptionPosts()).toEqual([]);
    const occ = person("PSAV-JOHN").facts!.find((f) => f.type === "Occupation")!;
    expect(person("PSAV-JOHN").sources).toEqual([{ id: "sr-9", descriptionId: "SD-REC", tags: [{ conclusionId: occ.id }] }]);
    expect(fetchRecordBody).not.toHaveBeenCalled();

    install(base({ descriptions: DESCS }));
    await save({
      persons: [
        newPerson("a", "Zeb", [{ type: "Birth", date: "1820", sources: [{ ref: WXYZ }] }]),
        newPerson("b", "Abe", [{ type: "Occupation", value: "Cooper", sources: [{ ref: "https://www.familysearch.org/ark:/61903/1:1:WXYZ-999" }] }]),
      ],
    });
    expect(descriptionPosts().map((r) => r.body.sourceDescriptions[0].about)).toEqual([`https://www.familysearch.org/${WXYZ}`]);
    expect(fetchRecordBody).toHaveBeenCalledTimes(1);
    const made = [...fake.state.descriptions.values()].find((d) => d.about?.endsWith(WXYZ))!;
    const attaches = sourcePosts().map((r) => r.body.persons[0].sources[0]);
    expect(attaches).toHaveLength(2);
    for (const a of attaches) expect(a.description).toBe(DESC(made.id));
  });

  it("a record's description takes the collection's title and the persona's citation", async () => {
    install(base());
    await save({ persons: [newPerson("a", "Zeb", [{ type: "Birth", date: "1820", sources: [{ ref: WXYZ }] }])] });
    expect(descriptionPosts()[0].body.sourceDescriptions[0]).toEqual({
      titles: [{ value: "United States Census, 1850" }],
      citations: [{ value: `"United States Census, 1850", John Doe, Boston (${WXYZ}).` }],
      about: `https://www.familysearch.org/${WXYZ}`,
    });
    expect(descriptionPosts()[0].headers["content-type"]).toBe("application/x-gedcomx-v1+json");
  });

  it("a record ARK that is not a persona's, or a record whose body gives no title, takes the ARK as its title and no citation", async () => {
    install(base());
    const image = "ark:/61903/3:1:3Q9M-CSNL-S98H-M";
    vi.mocked(fetchRecordBody).mockResolvedValue({ kind: "persona", entityId: "X", body: {} });
    await save({ persons: [newPerson("a", "Zeb", [{ type: "Birth", date: "1820", sources: [{ ref: image }] }, { type: "Occupation", value: "Cooper", sources: [{ ref: WXYZ }] }])] });
    expect(descriptionPosts().map((r) => r.body.sourceDescriptions[0])).toEqual([
      { titles: [{ value: image }], about: `https://www.familysearch.org/${image}` },
      { titles: [{ value: WXYZ }], about: `https://www.familysearch.org/${WXYZ}` },
    ]);
    expect(fetchRecordBody).toHaveBeenCalledTimes(1);
  });

  it("a record found on one saved person's read serves another person in the same save, with no new description", async () => {
    const mary: FakePerson = { id: "PSAV-MARY", tree: TREE, gender: "Female", living: false, names: [{ id: "m", given: "Mary", surname: "Doe", preferred: true }] };
    install(base({ persons: [withRefs([{ id: "sr-9", descriptionId: "SD-REC" }]), mary], descriptions: DESCS }));
    await save({ persons: [{ id: "PSAV-JOHN", sources: [{ ref: REC }] }, { id: "PSAV-MARY", sources: [{ ref: REC }] }] });
    expect(descriptionPosts()).toEqual([]);
    expect(sourcePosts("PSAV-JOHN")).toEqual([]);
    expect(sourcePosts("PSAV-MARY").map((r) => r.body.persons[0].sources)).toEqual([[{ description: DESC("SD-REC"), tags: [] }]]);
  });

  // ─── Issue #5188, test 7 ────────────────────────────────────────────────────
  it("after a change of preferred name, each source still supports the name it supported before", async () => {
    install(
      base({
        persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ resource: `${GX}Name` }] }, { id: "sr-2", descriptionId: "SD-2", tags: [{ conclusionId: "n-alt" }] }])],
        descriptions: DESCS,
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", names: [{ id: "n-alt", preferred: true }] }] });
    expect(refOf("PSAV-JOHN", "sr-1").tags).toEqual([{ conclusionId: "n-alt" }]);
    expect(refOf("PSAV-JOHN", "sr-2").tags).toEqual([{ resource: `${GX}Name` }]);
    expect(out.refused).toBeUndefined();
    const read = await readOne("PSAV-JOHN");
    expect(read.names.find((n) => n.given === "John")!.sources).toEqual([{ ref: "SD-1" }]);
    expect(read.names.find((n) => n.given === "Johnny")!.sources).toEqual([{ ref: "SD-2" }]);
  });

  it("a name's own `sources` follow the move: on the name made preferred, a tie by type", async () => {
    install(base({ descriptions: DESCS }));
    await save({ persons: [{ id: "PSAV-JOHN", names: [{ id: "n-alt", preferred: true, sources: [{ ref: "SD-3" }] }] }] });
    expect(sourcePosts("PSAV-JOHN").map((r) => r.body.persons[0].sources[0].tags)).toEqual([[{ resource: `${GX}Name` }]]);
    const read = await readOne("PSAV-JOHN");
    expect(read.names.find((n) => n.given === "Johnny")!.sources).toEqual([{ ref: "SD-3" }]);
  });

  // ─── Issue #5188, test 9 ────────────────────────────────────────────────────
  it("a `Birth (alternate)` turned into the `Birth` by its id, on a person with no Birth: its source, tied by id, is re-tied by type", async () => {
    const onlyAlt = (): FakePerson => ({
      ...john(),
      facts: [{ id: "f-alt", type: "data:,Birth%20(alternate)", date: "1802" }, { id: "f-death", type: "Death", date: "1870" }],
      sources: [{ id: "sr-1", descriptionId: "SD-1", tags: [{ conclusionId: "f-alt" }] }],
    });
    install(base({ persons: [onlyAlt()], descriptions: DESCS }));
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-alt", type: "Birth" }] }] });
    const writes = fake.writes().map((w) => (w.body.persons[0].facts ? ["fact", w.body.persons[0].facts[0].type] : ["source", w.body.persons[0].sources[0].tags]));
    expect(writes).toEqual([
      ["fact", `${GX}Birth`],
      ["source", [{ resource: `${GX}Birth` }]],
    ]);
    expect(refOf("PSAV-JOHN", "sr-1").tags).toEqual([{ resource: `${GX}Birth` }]);
    const next = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper", sources: [{ ref: "SD-1" }] }] }] });
    expect(next.refused).toBeUndefined();
    expect(factRefs(await readOne("PSAV-JOHN"), "f-alt")).toEqual([{ ref: "SD-1" }]);
  });

  it("a Birth changed by id to a Christening takes its source's Birth tie with it", async () => {
    install(base({ persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ resource: `${GX}Birth` }] }])], descriptions: DESCS }));
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-birth", type: "Christening" }] }] });
    expect(refOf("PSAV-JOHN", "sr-1").tags).toEqual([{ resource: `${GX}Christening` }]);
    expect(factRefs(await readOne("PSAV-JOHN"), "f-birth")).toEqual([{ ref: "SD-1" }]);
  });

  it("a type change between two other types rewrites no reference, and one that is refused re-ties nothing", async () => {
    install(base({ persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ conclusionId: "f-res" }] }])], descriptions: DESCS }));
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", type: "Religion" }] }] });
    expect(sourcePosts()).toEqual([]);

    install(
      base({
        persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ resource: `${GX}Birth` }] }])],
        descriptions: DESCS,
        intercept: async (r, next) => (r.body?.persons?.[0]?.facts ? new Response(null, { status: 400 }) : next()),
      }),
    );
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-birth", type: "Christening" }] }] });
    expect(sourcePosts()).toEqual([]);
  });

  // ─── Issue #5188, test 10 ───────────────────────────────────────────────────
  it("`sources` on a changed fact adds a tag and keeps the fact's other sources, and `removeSources` takes one tag off and leaves the source on the person", async () => {
    install(
      base({
        persons: [
          withRefs([
            { id: "sr-1", descriptionId: "SD-1", tags: [{ conclusionId: "f-res" }] },
            { id: "sr-2", descriptionId: "SD-2", tags: [{ conclusionId: "f-res" }, { resource: `${GX}Birth` }] },
            { id: "sr-3", descriptionId: "SD-3", tags: [{ resource: `${GX}Gender` }] },
          ]),
        ],
        descriptions: DESCS,
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", sources: [{ ref: "SD-3" }], removeSources: ["SD-2"] }] }] });
    expect(factPosts("PSAV-JOHN")).toEqual([]);
    expect(deletes()).toEqual([]);
    expect(refOf("PSAV-JOHN", "sr-2").tags).toEqual([{ resource: `${GX}Birth` }]);
    expect(refOf("PSAV-JOHN", "sr-3").tags).toEqual([{ resource: `${GX}Gender` }, { conclusionId: "f-res" }]);
    expect(refOf("PSAV-JOHN", "sr-1").tags).toEqual([{ conclusionId: "f-res" }]);
    expect(person("PSAV-JOHN").sources!.map((r) => r.descriptionId)).toEqual(["SD-1", "SD-2", "SD-3"]);
    const read = await readOne("PSAV-JOHN");
    expect(factRefs(read, "f-res")).toEqual([{ ref: "SD-1" }, { ref: "SD-3" }]);
    expect(factRefs(read, "f-birth")).toEqual([{ ref: "SD-2" }]);
    expect(out.persons[0].facts).toEqual([expect.objectContaining({ id: "f-res", type: "Residence", sources: [{ ref: "SD-3" }] })]);
  });

  // ─── Issue #5188, test 11 ───────────────────────────────────────────────────
  it("a record cited by its ARK on two people reads back under that ARK on both", async () => {
    install(base());
    const out = await save({
      persons: [
        newPerson("a", "Zeb", [{ type: "Occupation", value: "Cooper", sources: [{ ref: WXYZ }] }]),
        newPerson("b", "Abe", [{ type: "Occupation", value: "Weaver", sources: [{ ref: WXYZ }] }]),
      ],
    });
    const ids = out.persons.map((p) => p.id);
    for (const p of out.persons) expect(p.facts!.find((f) => f.type === "Occupation")!.sources).toEqual([{ ref: WXYZ }]);
    const read = await userTreeReadTool({ personIds: ids } as never, LOCAL);
    for (const id of ids) {
      expect(read.persons.find((p) => p.id === id)!.facts!.find((f) => f.type === "Occupation")!.sources).toEqual([{ ref: WXYZ }]);
    }
    expect(read.sources.filter((x) => x.id === WXYZ)).toHaveLength(1);
  });

  // ─── Issue #5188, test 18 (its fact half) ───────────────────────────────────
  it("a reference rewritten with a tag naming a deleted fact is sent without that tag", async () => {
    install(base({ persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ conclusionId: "f-gone" }, { resource: `${GX}Birth` }] }])], descriptions: DESCS }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper", sources: [{ ref: "SD-1" }] }] }] });
    const occ = person("PSAV-JOHN").facts!.find((f) => f.type === "Occupation")!;
    expect(sourcePosts().map((r) => r.body.persons[0].sources[0].tags)).toEqual([[{ resource: `${GX}Birth` }, { conclusionId: occ.id }]]);
    expect(out.refused).toBeUndefined();
  });

  it("a tag naming a fact this save removes is dropped from a reference it rewrites, and the drop alone writes nothing", async () => {
    install(base({ persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ conclusionId: "f-res" }] }, { id: "sr-2", descriptionId: "SD-2", tags: [{ conclusionId: "f-res" }, { resource: `${GX}Birth` }] }])], descriptions: DESCS }));
    await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-res"], facts: [{ id: "f-birth", sources: [{ ref: "SD-1" }] }] }] });
    expect(sourcePosts().map((r) => [r.body.persons[0].sources[0].id, r.body.persons[0].sources[0].tags])).toEqual([["sr-1", [{ resource: `${GX}Birth` }]]]);
    expect(refOf("PSAV-JOHN", "sr-2").tags).toEqual([{ conclusionId: "f-res" }, { resource: `${GX}Birth` }]);
  });

  // ─── Issue #5188, test 19 ───────────────────────────────────────────────────
  it("an id in `persons[].remove` that is a source on the person, named by its description id and by its ARK, sends `DELETE …/source-references/{reference id}` and no note delete", async () => {
    install(base({ persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1" }, { id: "sr-2", descriptionId: "SD-REC", tags: [{ resource: `${GX}Birth` }] }])], descriptions: DESCS }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", remove: ["SD-1", `https://familysearch.org/${REC}`] }] });
    expect(deletes().map(pathOf)).toEqual(["/platform/tree/persons/PSAV-JOHN/source-references/sr-1", "/platform/tree/persons/PSAV-JOHN/source-references/sr-2"]);
    expect(deletes().every((d) => d.headers["x-reason"])).toBe(true);
    expect(fake.state.requests.some((r) => pathOf(r).includes("/notes/"))).toBe(false);
    expect(personReads("PSAV-JOHN")[0].url).toContain("sourceDescriptions=true");
    expect(person("PSAV-JOHN").sources).toEqual([]);
    expect(out.refused).toBeUndefined();
  });

  // ─── Issue #5188, test 23 (its sources half) ────────────────────────────────
  it("a save that adds a `key` source answers with the source's id in `sources`", async () => {
    install(base());
    const out = await save({
      sources: [{ key: "bible", title: "Doe family Bible", citation: "Doe family Bible, in the keeping of Ann Doe, 1990." }],
      persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper", sources: [{ ref: "bible" }] }] }],
    });
    expect(descriptionPosts().map((r) => r.body.sourceDescriptions)).toEqual([[{ titles: [{ value: "Doe family Bible" }], citations: [{ value: "Doe family Bible, in the keeping of Ann Doe, 1990." }] }]]);
    const made = [...fake.state.descriptions.values()].find((d) => d.title === "Doe family Bible")!;
    expect(out.sources).toEqual([{ key: "bible", id: made.id }]);
    expect(out.persons[0].facts).toEqual([expect.objectContaining({ type: "Occupation", sources: [{ ref: made.id }] })]);
  });

  it("a key no entry cites is made and answered all the same, and a key `url` goes in `about`", async () => {
    install(base());
    const out = await save({ sources: [{ key: "letter", title: "Letter from Ann", url: "https://example.org/letter" }], persons: [{ id: "PSAV-JOHN", gender: "Male" }] });
    expect(descriptionPosts().map((r) => r.body.sourceDescriptions[0])).toEqual([{ titles: [{ value: "Letter from Ann" }], about: "https://example.org/letter" }]);
    expect(out.sources).toEqual([{ key: "letter", id: [...fake.state.descriptions.keys()].pop() }]);
  });

  it("`sources` on a person attaches a new source tied to nothing, and sends nothing for one already attached", async () => {
    install(base({ persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ conclusionId: "f-res" }] }])], descriptions: DESCS }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", sources: [{ ref: "SD-1" }, { ref: "SD-3" }] }] });
    expect(sourcePosts().map((r) => r.body.persons[0].sources)).toEqual([[{ description: DESC("SD-3"), tags: [] }]]);
    expect(out.persons).toEqual([{ id: "PSAV-JOHN", created: false, sources: [{ ref: "SD-3" }] }]);
    expect((await readOne("PSAV-JOHN")).sources).toEqual([{ ref: "SD-3" }]);
  });

  // Guard: a new vital's type tag is untied from older sources.
  it("a new vital's type tag is untied from older sources, and stays when the new vital is refused", async () => {
    const tied = () => withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ resource: `${GX}Birth` }, { conclusionId: "f-res" }] }]);
    install(base({ persons: [tied()], descriptions: DESCS }));
    await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-birth"], facts: [{ type: "Birth", date: "1802", sources: [{ ref: "SD-2" }] }] }] });
    expect(refOf("PSAV-JOHN", "sr-1").tags).toEqual([{ conclusionId: "f-res" }]);
    const read = await readOne("PSAV-JOHN");
    expect(factRefs(read, "f-birth")).toEqual([{ ref: "SD-2" }]);

    install(base({ persons: [tied()], descriptions: DESCS, intercept: async (r, next) => (r.body?.persons?.[0]?.facts ? new Response(null, { status: 400 }) : next()) }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-birth"], facts: [{ type: "Birth", date: "1802" }] }] });
    expect(sourcePosts()).toEqual([]);
    expect(refOf("PSAV-JOHN", "sr-1").tags).toEqual([{ resource: `${GX}Birth` }, { conclusionId: "f-res" }]);
    expect(out.refused).toHaveLength(1);
  });

  it("a new person's alternate name and non-vital fact, each sourced from a `key`, are tied by the ids their read gives", async () => {
    install(base());
    const out = await save({
      sources: [{ key: "bible", title: "Aitest family Bible" }],
      persons: [
        {
          key: "a",
          gender: "Male",
          names: [{ given: "Zeb", surname: "Aitest" }, { given: "Zebulon", surname: "Aitest", type: "AlsoKnownAs", sources: [{ ref: "bible" }] }],
          facts: [
            { type: "Residence", date: "1850", place: "Boston" },
            { type: "Residence", date: "1851", place: "Boston" },
            { type: "Occupation", value: "Cooper", sources: [{ ref: "bible" }] },
            { type: "Birth", date: "1820", sources: [{ ref: "bible" }] },
          ],
        },
      ],
    });
    const p = person(out.persons[0].id);
    const occ = p.facts!.find((f) => f.type === "Occupation")!;
    const alt = p.names.find((n) => n.given === "Zebulon")!;
    expect(sourcePosts().map((r) => r.body.persons[0].sources[0].tags)).toEqual([[{ conclusionId: occ.id }, { resource: `${GX}Birth` }, { conclusionId: alt.id }]]);
    expect(out.persons[0].facts!.find((f) => f.id === occ.id)!.sources).toEqual([{ ref: out.sources![0].id }]);
    expect(out.persons[0].names!.find((n) => n.id === alt.id)!.sources).toEqual([{ ref: out.sources![0].id }]);
  });

  it.each([
    ["a `removeSources` ref not on the person", { persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", removeSources: ["SD-3"] }] }] }],
    ["`removeSources` on a new fact", { persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "x", removeSources: ["SD-1"] }] }] }],
    ["`removeSources` on a new name", { persons: [{ id: "PSAV-JOHN", names: [{ given: "Jack", surname: "Doe", removeSources: ["SD-1"] }] }] }],
    ["a key whose `url` is a FamilySearch record", { sources: [{ key: "k", title: "T", url: `https://www.familysearch.org/${REC}` }], persons: [{ id: "PSAV-JOHN", gender: "Male" }] }],
    ["a ref naming no source in the tree", { persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "x", sources: [{ ref: "SD-NONE" }] }] }] }],
    ["a tree person's ARK as a ref", { persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "x", sources: [{ ref: "ark:/61903/4:1:KWZZ-999" }] }] }] }],
    ["one ref in both `sources` and `removeSources`", { persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", sources: [{ ref: "SD-1" }], removeSources: ["SD-1"] }] }] }],
    ["a source both removed and cited", { persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "x", sources: [{ ref: "SD-1" }] }], remove: ["SD-1"] }] }],
    ["a record ARK in `remove` that is not on the person", { persons: [{ id: "PSAV-JOHN", remove: [WXYZ] }] }],
    ["a key with no title", { sources: [{ key: "k" }], persons: [{ id: "PSAV-JOHN", gender: "Male" }] }],
    ["a key used twice", { sources: [{ key: "k", title: "A" }, { key: "k", title: "B" }], persons: [{ id: "PSAV-JOHN", gender: "Male" }] }],
  ])("%s is refused with nothing sent", async (_label, input) => {
    install(base({ persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ conclusionId: "f-res" }] }])], descriptions: DESCS }));
    await expect(save(input)).rejects.toBeInstanceOf(RoutineAnswer);
    expect(onlyGets()).toBe(true);
  });

  it("a record ARK FamilySearch answers 404 for is refused, naming it, with nothing sent", async () => {
    install(base());
    vi.mocked(fetchRecordBody).mockRejectedValue(new RecordUnavailable(404, "Record WXYZ-999 was not found in FamilySearch historical records."));
    await expect(save({ persons: [newPerson("a", "Zeb", [{ type: "Birth", date: "1820", sources: [{ ref: WXYZ }] }])] })).rejects.toThrow(
      /ark:\/61903\/1:1:WXYZ-999: Record WXYZ-999 was not found.*Nothing was sent/s,
    );
    expect(onlyGets()).toBe(true);
  });

  it("a description create whose answer is lost is unconfirmed, and the attaches that need it are not sent", async () => {
    install(
      base({
        intercept: async (r, next) => {
          if (pathOf(r) === "/platform/sources/descriptions") {
            await next();
            throw new TypeError("fetch failed");
          }
          return next();
        },
      }),
    );
    const out = await save({
      sources: [{ key: "bible", title: "Doe family Bible" }],
      persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper", sources: [{ ref: "bible" }] }] }],
    });
    expect(descriptionPosts()).toHaveLength(1);
    expect(out.unconfirmed).toEqual([expect.objectContaining({ what: 'the source "bible"' })]);
    expect(out.unconfirmed![0]).not.toHaveProperty("person");
    expect(out.notSent).toEqual([{ person: "PSAV-JOHN", what: 'the source "bible" on Occupation: Cooper', reason: "its description was not confirmed saved" }]);
    expect(sourcePosts()).toEqual([]);
    expect(out.sources).toBeUndefined();
  });

  it("a source tied to a fact whose write is refused is not sent, and says why", async () => {
    install(base({ descriptions: DESCS, intercept: async (r, next) => (r.body?.persons?.[0]?.facts ? new Response(null, { status: 400 }) : next()) }));
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper", sources: [{ ref: "SD-1" }] }] }] });
    expect(sourcePosts()).toEqual([]);
    expect(out.notSent).toEqual([{ person: "PSAV-JOHN", what: "the source SD-1 on Occupation: Cooper", reason: "the fact it supports was not saved" }]);
  });

  it("a new person who is not created takes their sources with them into `notSent`", async () => {
    install(base({ intercept: async (r, next) => (pathOf(r) === "/platform/tree/persons" && r.method === "POST" ? new Response(null, { status: 400 }) : next()) }));
    const out = await save({ persons: [newPerson("a", "Zeb", [{ type: "Birth", date: "1820", sources: [{ ref: WXYZ }] }])] });
    expect(out.notSent).toEqual([{ person: "a", what: `the source ${WXYZ}`, reason: "the person was not created" }]);
  });
});

describe("sources, from code review", () => {
  const DESCS = [{ id: "SD-1", title: "Directory" }, { id: "SD-2", title: "Register" }];
  const withRefs = (sources: NonNullable<FakePerson["sources"]>, p: FakePerson = john()): FakePerson => ({ ...p, sources });

  it("a source tied to a living person's fact, with no other change to the fact, does not run the living rule", async () => {
    install(base({ persons: [{ ...john(), living: true, facts: [{ id: "f-birth", type: "Birth", date: "1801" }, { id: "f-res", type: "Residence", date: "1850" }] }], descriptions: DESCS }));
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", sources: [{ ref: "SD-1" }] }] }] });
    expect(person("PSAV-JOHN").facts!.some((f) => f.type === "Death")).toBe(false);
    expect(person("PSAV-JOHN").living).toBe(true);
    expect(factPosts("PSAV-JOHN")).toEqual([]);
  });

  it.each([
    ["Birth", "Birth", "Birth%20(alternate)"],
    ["Christening", "Christening", "Christening%20(alternate)"],
  ])("a removed %s's source does not support the alternate promoted into it by id", async (_label, vital, alt) => {
    const facts = [{ id: "f-v", type: vital, date: "1801" }, { id: "f-alt", type: `data:,${alt}`, date: "1802" }, { id: "f-res", type: "Residence", date: "1850" }];
    const p = withRefs(
      [{ id: "sr-v", descriptionId: "SD-1", tags: [{ resource: `${GX}${vital}` }, { conclusionId: "f-res" }] }, { id: "sr-a", descriptionId: "SD-2", tags: [{ conclusionId: "f-alt" }] }],
      { ...john(), facts },
    );
    install(base({ persons: [p], descriptions: DESCS }));
    await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-v"], facts: [{ id: "f-alt", type: vital }] }] });
    expect(refOf("PSAV-JOHN", "sr-v").tags).toEqual([{ conclusionId: "f-res" }]);
    expect(refOf("PSAV-JOHN", "sr-a").tags).toEqual([{ resource: `${GX}${vital}` }]);
    expect(factRefs(await readOne("PSAV-JOHN"), "f-alt")).toEqual([{ ref: "SD-2" }]);
  });

  it("a re-tie whose answer is lost is applied again in the tags step, not undone by it", async () => {
    install(
      base({
        persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ resource: `${GX}Birth` }] }])],
        descriptions: DESCS,
        intercept: async (r, next) => {
          const t = JSON.stringify(r.body?.persons?.[0]?.sources?.[0]?.tags ?? null);
          if (t.includes("Christening") && !t.includes("conclusionId")) {
            await next();
            throw new TypeError("fetch failed");
          }
          return next();
        },
      }),
    );
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-birth", type: "Christening" }, { type: "Occupation", value: "Cooper", sources: [{ ref: "SD-1" }] }] }] });
    const occ = person("PSAV-JOHN").facts!.find((f) => f.type === "Occupation")!;
    expect(refOf("PSAV-JOHN", "sr-1").tags).toEqual([{ resource: `${GX}Christening` }, { conclusionId: occ.id }]);
    expect(out.unconfirmed).toEqual([expect.objectContaining({ person: "PSAV-JOHN" })]);
  });

  it("a re-tie rate-limited until it is not sent is applied again in the tags step", async () => {
    install(
      base({
        persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ resource: `${GX}Birth` }] }])],
        descriptions: DESCS,
        intercept: async (r, next) => {
          const t = JSON.stringify(r.body?.persons?.[0]?.sources?.[0]?.tags ?? null);
          return t.includes("Christening") && !t.includes("conclusionId") ? new Response(null, { status: 429, headers: { "retry-after": "0" } }) : next();
        },
      }),
    );
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-birth", type: "Christening" }, { type: "Occupation", value: "Cooper", sources: [{ ref: "SD-1" }] }] }] });
    const occ = person("PSAV-JOHN").facts!.find((f) => f.type === "Occupation")!;
    expect(refOf("PSAV-JOHN", "sr-1").tags).toEqual([{ resource: `${GX}Christening` }, { conclusionId: occ.id }]);
  });

  it("a re-tie FamilySearch refuses is not sent again in the tags step", async () => {
    install(
      base({
        persons: [withRefs([{ id: "sr-1", descriptionId: "SD-1", tags: [{ resource: `${GX}Birth` }] }])],
        descriptions: DESCS,
        intercept: async (r, next) => {
          const t = JSON.stringify(r.body?.persons?.[0]?.sources?.[0]?.tags ?? null);
          return t.includes("Christening") ? new Response(null, { status: 400 }) : next();
        },
      }),
    );
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-birth", type: "Christening" }, { type: "Occupation", value: "Cooper", sources: [{ ref: "SD-1" }] }] }] });
    const sent = sourcePosts("PSAV-JOHN").map((r) => JSON.stringify(r.body.persons[0].sources[0].tags));
    expect(sent.filter((t) => t.includes("Christening"))).toHaveLength(1);
  });
});

describe("a name's prefix and suffix", () => {
  it("a new name with a prefix and suffix round-trips, and a change by id with `prefix: \"\"` sends no Prefix part", async () => {
    install(base());
    const out = await save({ persons: [{ key: "a", gender: "Male", names: [{ prefix: "Rev.", given: "Zeb", surname: "Aitest", suffix: "Jr." }] }] });
    const parts = creates()[0].body.persons[0].names[0].nameForms[0].parts;
    expect(parts.map((x: any) => [x.type, x.value])).toEqual([
      [`${GX}Prefix`, "Rev."],
      [`${GX}Given`, "Zeb"],
      [`${GX}Surname`, "Aitest"],
      [`${GX}Suffix`, "Jr."],
    ]);
    expect((await readOne(out.persons[0].id)).names[0]).toMatchObject({ prefix: "Rev.", given: "Zeb", surname: "Aitest", suffix: "Jr." });

    install(base({ persons: [{ ...john(), names: [{ id: "n-pref", prefix: "Dr.", given: "John", surname: "Doe", suffix: "Jr.", preferred: true }] }] }));
    await save({ persons: [{ id: "PSAV-JOHN", names: [{ id: "n-pref", prefix: "", suffix: "Sr." }] }] });
    const sent = namePosts("PSAV-JOHN")[0].body.persons[0].names[0].nameForms[0].parts;
    expect(sent.map((x: any) => x.type)).not.toContain(`${GX}Prefix`);
    expect(person("PSAV-JOHN").names[0]).toMatchObject({ given: "John", suffix: "Sr." });
    expect(person("PSAV-JOHN").names[0]).not.toHaveProperty("prefix");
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
    const out = await save({
      persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }, { type: "Religion", value: "Quaker" }, { type: "Cremation", date: "1870" }] }],
    });
    expect(person("PSAV-JOHN").facts!.some((f) => f.type === "Occupation")).toBe(true);
    expect(out.notSent?.map((x) => x.what)).toEqual(["Religion: Quaker", "Cremation, 1870"]);
    expect(out.warnings?.[0]).toMatch(/The save stopped/);
  });
});

// ─── Waiting for the session-tree lock ─────────────────────────────────────

describe("waiting for the session-tree lock", () => {
  it("a wait past the call's deadline rejects with the lock message and sends nothing", async () => {
    install(base());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let release!: () => void;
    const held = withSessionLock(LOCAL, () => new Promise<void>((r) => (release = r)));
    try {
      let outcome = "pending";
      void save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Farmer" }] }] }).then(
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
});

// More saves must not mean the same fact saved twice: the one-of-each-vital rule covers only
// Birth, Christening, Death and Burial, and a copy may already have brought a fact in.
describe("a fact or name the tree already holds", () => {
  it("a new fact matching one the person holds, by type, date, place and value, is refused with its id, and nothing is sent", async () => {
    for (const dup of [
      { type: "Residence", date: "1850", place: "Boston" },
      { type: "residence", date: " 1850 ", place: "boston," },
    ]) {
      install(base());
      const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [dup] }] }).catch((e) => e);
      expect(out).toBeInstanceOf(RoutineAnswer);
      expect(out.message).toMatch(/PSAV-JOHN already has this Residence \(f-res, 1850, Boston\): leave it out, or change f-res by its id/);
      expect(onlyGets()).toBe(true);
    }
    install(base({ persons: [johnWith({ id: "f-occ", type: "Occupation", value: "Cooper" })] }));
    const occ = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "cooper" }] }] }).catch((e) => e);
    expect(occ.message).toMatch(/PSAV-JOHN already has this Occupation \(f-occ/);
    expect(onlyGets()).toBe(true);
  });

  it("a new fact that differs in date, place, value or type is saved", async () => {
    for (const f of [
      { type: "Residence", date: "1851", place: "Boston" },
      { type: "Residence", date: "1850", place: "Salem" },
      { type: "Residence", date: "1850" },
      { type: "Census", date: "1850", place: "Boston" },
    ]) {
      install(base());
      const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [f] }] });
      expect(out.refused).toBeUndefined();
      expect(factPosts("PSAV-JOHN")).toHaveLength(1);
    }
    install(base({ persons: [johnWith({ id: "f-occ", type: "Occupation", value: "Cooper" })] }));
    await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Barrel maker" }] }] });
    expect(factPosts("PSAV-JOHN")).toHaveLength(1);
  });

  it("a fact removed in the same call may be sent again new, and a change by id is not a duplicate", async () => {
    install(base());
    await save({ persons: [{ id: "PSAV-JOHN", remove: ["f-res"], facts: [{ type: "Residence", date: "1850", place: "Boston" }] }] });
    expect(factPosts("PSAV-JOHN")).toHaveLength(1);
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", date: "1850", place: "Boston" }] }] });
    expect(out.refused).toBeUndefined();
  });

  it("the same new fact twice in one call is refused, and nothing is sent", async () => {
    install(base());
    const out = await save({
      persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "Cooper" }, { type: "Occupation", value: "Cooper " }] }],
    }).catch((e) => e);
    expect(out).toBeInstanceOf(RoutineAnswer);
    expect(out.message).toMatch(/PSAV-JOHN is sent the same Occupation twice in this call: send it once/);
    expect(onlyGets()).toBe(true);
  });

  it("a new name matching one the person holds, by its parts and type, is refused with its id; a name of another type or spelling is saved", async () => {
    for (const dup of [
      { given: "Johnny", surname: "Doe" },
      { given: " johnny", surname: "DOE" },
      { given: "Johnny", surname: "Doe", type: "BirthName" },
    ]) {
      install(base());
      const out = await save({ persons: [{ id: "PSAV-JOHN", names: [dup] }] }).catch((e) => e);
      expect(out).toBeInstanceOf(RoutineAnswer);
      expect(out.message).toMatch(/PSAV-JOHN already has the name Johnny Doe \(n-alt\): leave it out, or change n-alt by its id/);
      expect(onlyGets()).toBe(true);
    }
    for (const n of [{ given: "Johnny", surname: "Doe", type: "Nickname" }, { given: "Jonathan", surname: "Doe" }]) {
      install(base());
      const out = await save({ persons: [{ id: "PSAV-JOHN", names: [n] }] });
      expect(out.refused).toBeUndefined();
      expect(onlyGets()).toBe(false);
    }
  });

  it("a fact or name changed by id in the same call is held as it will be after the save", async () => {
    install(base());
    const moved = await save({
      persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", date: "1860" }, { type: "Residence", date: "1850", place: "Boston" }] }],
    });
    expect(moved.refused).toBeUndefined();
    expect(factPosts("PSAV-JOHN").length).toBeGreaterThan(0);
    install(base());
    const onto = await save({
      persons: [{ id: "PSAV-JOHN", facts: [{ id: "f-res", date: "1860" }, { type: "Residence", date: "1860", place: "Boston" }] }],
    }).catch((e) => e);
    expect(onto.message).toMatch(/PSAV-JOHN already has this Residence \(f-res, 1860, Boston\): leave it out, or change f-res by its id/);
    expect(onlyGets()).toBe(true);
    install(base());
    const renamed = await save({ persons: [{ id: "PSAV-JOHN", names: [{ id: "n-alt", given: "Jack" }, { given: "Johnny", surname: "Doe" }] }] });
    expect(renamed.refused).toBeUndefined();
    expect(onlyGets()).toBe(false);
  });

  it("a new fact sent with only standard_place is compared by that place", async () => {
    install(base());
    const out = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Residence", date: "1850", standard_place: "Boston" }] }] }).catch((e) => e);
    expect(out.message).toMatch(/PSAV-JOHN already has this Residence \(f-res, 1850, Boston\)/);
    expect(onlyGets()).toBe(true);
  });

  it("dates whose numbers differ in order are not the same; separators of another kind are", async () => {
    install(base({ persons: [johnWith({ id: "f-cen", type: "Census", date: "1/11/1850", place: "Boston" })] }));
    const other = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Census", date: "11/1/1850", place: "Boston" }] }] });
    expect(other.refused).toBeUndefined();
    expect(factPosts("PSAV-JOHN")).toHaveLength(1);
    install(base({ persons: [johnWith({ id: "f-cen", type: "Census", date: "1/11/1850", place: "Boston" })] }));
    const same = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Census", date: "1-11-1850", place: "Boston" }] }] }).catch((e) => e);
    expect(same.message).toMatch(/PSAV-JOHN already has this Census \(f-cen/);
    expect(onlyGets()).toBe(true);
  });

  it("a combining mark is part of the text: a value differing only in a vowel sign is saved, the same value is refused", async () => {
    install(base({ persons: [johnWith({ id: "f-occ", type: "Occupation", value: "किसान" })] }));
    const other = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "कुसान" }] }] });
    expect(other.refused).toBeUndefined();
    expect(factPosts("PSAV-JOHN")).toHaveLength(1);
    install(base({ persons: [johnWith({ id: "f-occ", type: "Occupation", value: "किसान" })] }));
    const same = await save({ persons: [{ id: "PSAV-JOHN", facts: [{ type: "Occupation", value: "किसान" }] }] }).catch((e) => e);
    expect(same.message).toMatch(/PSAV-JOHN already has this Occupation \(f-occ/);
    expect(onlyGets()).toBe(true);
  });

  it("a new Death the living rule keeps as `Death (alternate)` is refused when the person holds that alternate, and a different one is saved", async () => {
    install({ groups: [GROUP], persons: [linkedWithAlt(), familyTreePerson({ living: true })] });
    const same = await save({ persons: [{ id: "PLNK-001", facts: [{ type: "Death", date: "1860" }] }] }).catch((e) => e);
    expect(same).toBeInstanceOf(RoutineAnswer);
    expect(same.message).toMatch(/PLNK-001 already has this Death \(alternate\) \(l-dalt, 1860\), which their new Death would be saved as: leave it out, or change l-dalt by its id/);
    expect(onlyGets()).toBe(true);
    install({ groups: [GROUP], persons: [linkedWithAlt(), familyTreePerson({ living: true })] });
    const other = await save({ persons: [{ id: "PLNK-001", facts: [{ type: "Death", date: "1861" }] }] });
    expect(factPosts("PLNK-001").map((r) => r.body.persons[0].facts[0])).toEqual([
      expect.objectContaining({ type: "data:,Death%20(alternate)", date: { original: "1861" } }),
    ]);
    expect(other.persons[0].facts).toEqual([expect.objectContaining({ type: "Death (alternate)", date: "1861" })]);
  });

  it("a new Death the living rule keeps as `Death (alternate)` is refused when the same call sends that alternate new too", async () => {
    install({ groups: [GROUP], persons: [linked(), familyTreePerson({ living: true })] });
    const pair = await save({
      persons: [{ id: "PLNK-001", facts: [{ type: "Death", date: "1862" }, { type: "Death (alternate)", date: "1862" }] }],
    }).catch((e) => e);
    expect(pair).toBeInstanceOf(RoutineAnswer);
    expect(pair.message).toMatch(/PLNK-001 is sent the same Death \(alternate\) twice in this call, the new Death being saved as one: send it once/);
    expect(onlyGets()).toBe(true);
    install({ groups: [GROUP], persons: [linked(), familyTreePerson({ living: true })] });
    await save({ persons: [{ id: "PLNK-001", facts: [{ type: "Death", date: "1862" }, { type: "Death (alternate)", date: "1863" }] }] });
    expect(factPosts("PLNK-001").flatMap((r) => r.body.persons[0].facts).map((f: { date?: { original?: string } }) => f.date?.original).sort()).toEqual(["1862", "1863"]);
  });

  it("a fact's type changed to `Death` by id, which the living rule keeps as `Death (alternate)`, is refused when the same call sends that alternate new", async () => {
    const withRes = (): FakePerson => ({ ...linked(), facts: [{ id: "l-res", type: "Residence", date: "1860" }] });
    install({ groups: [GROUP], persons: [withRes(), familyTreePerson({ living: true })] });
    const pair = await save({
      persons: [{ id: "PLNK-001", facts: [{ id: "l-res", type: "Death" }, { type: "Death (alternate)", date: "1860" }] }],
    }).catch((e) => e);
    expect(pair).toBeInstanceOf(RoutineAnswer);
    expect(pair.message).toMatch(/PLNK-001's fact l-res, changed to Death, is saved as Death \(alternate\) \(l-res, 1860\), the same as a new fact this call sends: leave the new one out/);
    expect(onlyGets()).toBe(true);
    install({ groups: [GROUP], persons: [withRes(), familyTreePerson({ living: true })] });
    await save({ persons: [{ id: "PLNK-001", facts: [{ id: "l-res", type: "Death" }, { type: "Death (alternate)", date: "1861" }] }] });
    const written = factPosts("PLNK-001").flatMap((r) => r.body.persons[0].facts);
    expect(written.map((f: { type: string; date?: { original?: string } }) => `${f.type} ${f.date?.original}`).sort()).toEqual([
      "data:,Death%20(alternate) 1860",
      "data:,Death%20(alternate) 1861",
    ]);
  });

  it("a new person sent the same fact or name twice is refused, and nothing is sent", async () => {
    install(base());
    const facts = await save({
      persons: [{ gender: "Male", names: [{ given: "Ezra", surname: "Pine" }], facts: [{ type: "Occupation", value: "Cooper" }, { type: "occupation", value: "cooper" }] }],
    }).catch((e) => e);
    expect(facts.message).toMatch(/persons\[0\] has the same Occupation twice: send it once/);
    expect(onlyGets()).toBe(true);
    install(base());
    const names = await save({
      persons: [{ gender: "Male", names: [{ given: "Ezra", surname: "Pine" }, { given: "ezra", surname: "PINE" }] }],
    }).catch((e) => e);
    expect(names.message).toMatch(/persons\[0\] has the name Ezra Pine twice: send it once/);
    expect(onlyGets()).toBe(true);
  });
});
