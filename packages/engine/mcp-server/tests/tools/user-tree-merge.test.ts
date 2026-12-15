import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn().mockResolvedValue("test-token"),
}));

import { LOCAL } from "../../src/auth/principal.js";
import { userTreeMergeTool } from "../../src/tools/user-tree-merge.js";
import { userTreeFindTool } from "../../src/tools/user-tree-find.js";
import { userTreeReadTool } from "../../src/tools/user-tree-read.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { LOCK_WAIT_MESSAGE, SESSION_TREE_URL, withSessionLock } from "../../src/utils/session-tree.js";
import type { UserTreeMergeResult } from "../../src/types/user-tree.js";
import {
  FAMILY_TREE,
  createFakeFamilySearch,
  type FakeFamilySearch,
  type FakeOptions,
  type FakePerson,
  type FakeRequest,
} from "../helpers/fake-user-tree-fs.js";

const TREE = "9NMM-TREE";
const GROUP = { id: "9MMN-GRP", name: "AI Research", treeIds: [TREE] };

/** The person who survives: a Birth and a Death. */
const keep = (extra: Partial<FakePerson> = {}): FakePerson => ({
  id: "PKEE-001",
  tree: TREE,
  gender: "Male",
  living: false,
  names: [{ id: "kn", given: "Josiah", surname: "Cartwright", preferred: true }],
  facts: [
    { id: "kb", type: "Birth", date: "1820", place: "Boston" },
    { id: "kd", type: "Death", date: "1890" },
  ],
  ...extra,
});
/** The duplicate: a Birth that disagrees, the Death keep holds, and a Burial and a Residence keep lacks. */
const dup = (extra: Partial<FakePerson> = {}): FakePerson => ({
  id: "PDUP-002",
  tree: TREE,
  gender: "Male",
  living: false,
  names: [{ id: "dn", given: "Josiah", surname: "Cartwright", preferred: true }],
  facts: [
    { id: "db", type: "Birth", date: "1821", place: "Salem" },
    { id: "dd", type: "Death", date: "1890" },
    { id: "dbu", type: "Burial", date: "1890", place: "Boston" },
    { id: "dr", type: "Residence", date: "1850", place: "Ohio" },
  ],
  ...extra,
});
const familyTreePerson = (): FakePerson => ({
  id: "KWZZ-999",
  tree: FAMILY_TREE,
  gender: "Male",
  names: [{ id: "x", given: "Real", surname: "Person", preferred: true }],
  facts: [{ id: "xb", type: "Birth", date: "1850" }],
});

let fake: FakeFamilySearch;
function install(opts: FakeOptions): FakeFamilySearch {
  fake = createFakeFamilySearch(opts);
  vi.stubGlobal("fetch", vi.fn(fake.fetch));
  return fake;
}
const base = (extra: FakeOptions = {}): FakeOptions => ({
  groups: [GROUP],
  persons: [keep(), dup(), familyTreePerson()],
  notes: { "PDUP-002": [{ id: "note-d", subject: "Who were Josiah's parents?", text: "Conclusion:\nNot yet known." }] },
  ...extra,
});

const merge = (input: unknown): Promise<UserTreeMergeResult> => userTreeMergeTool(input as never, LOCAL);
const pathOf = (r: FakeRequest) => new URL(r.url).pathname;
const MERGE_PATH = "/platform/tree/persons/PKEE-001/merges/PDUP-002";
const mergePosts = () => fake.state.requests.filter((r) => r.method === "POST" && pathOf(r) === MERGE_PATH);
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
});

describe("user_tree_merge: the named tests (issue #5176)", () => {
  it("a merge naming a Family Tree person id sends nothing (not the analysis read either)", async () => {
    install(base());
    await refusedWith(
      merge({ keep: "PKEE-001", duplicate: "KWZZ-999" }),
      /user_tree_merge: KWZZ-999 is a Family Tree person's id.*user_tree_find with `familyTreeId`.*Nothing was sent/s,
    );
    expect(fake.sent("/merges/")).toEqual([]);
    expect(fake.writes()).toEqual([]);
  });

  it("a merge of a person with themselves sends nothing", async () => {
    install(base());
    await refusedWith(merge({ keep: "PKEE-001", duplicate: " pkee-001 " }), /PKEE-001 is both `keep` and `duplicate`.*Nothing was sent/);
    expect(fake.state.requests).toEqual([]);
  });

  it("a merge whose answer is lost is not sent twice", async () => {
    install(
      base({
        intercept: async (r, next) => {
          if (r.method === "POST" && pathOf(r) === MERGE_PATH) {
            await next();
            throw new TypeError("fetch failed");
          }
          return next();
        },
      }),
    );
    const out = await merge({ keep: "PKEE-001", duplicate: "PDUP-002" });
    expect(mergePosts()).toHaveLength(1);
    expect(out).toMatchObject({ id: "PKEE-001", duplicate: "PDUP-002" });
    expect(out).not.toHaveProperty("merged");
    expect(out.unconfirmed).toMatch(/sent once with no answer.*not sent again.*user_tree_read/s);
    // No read of the tree's person list to see whether it landed.
    const sentAt = fake.state.requests.indexOf(mergePosts()[0]);
    expect(fake.state.requests.slice(sentAt + 1)).toEqual([]);
  });
});

describe("user_tree_merge: the merge", () => {
  it("reads the analysis, sends its duplicateResources to copy once, and lists the duplicate's facts not carried", async () => {
    install(base());
    const out = await merge({ keep: "PKEE-001", duplicate: "PDUP-002" });
    const analysis = fake.sent("/merges/").find((r) => r.method === "GET");
    const post = mergePosts();
    expect(analysis).toBeDefined();
    expect(post).toHaveLength(1);
    expect(fake.state.requests.indexOf(analysis!)).toBeLessThan(fake.state.requests.indexOf(post[0]));
    const copied = post[0].body.merges[0].resourcesToCopy.map((r: { resourceId: string }) => r.resourceId);
    expect(copied).toEqual(["dbu", "dr", "note-d"]);
    expect(post[0].body.merges[0].resourcesToDelete).toEqual([]);
    expect(post[0].headers["x-reason"]).toMatch(/same person/);
    expect(out).toEqual({
      id: "PKEE-001",
      duplicate: "PDUP-002",
      merged: true,
      notCarried: [{ type: "Birth", date: "1821", place: "Salem", standard_date: "1821" }],
    });
    // The survivor holds the facts it lacked and the duplicate's note; the duplicate left the tree's list.
    expect(fake.state.persons.get("PKEE-001")!.facts!.map((f) => f.id)).toEqual(["kb", "kd", "dbu", "dr"]);
    expect(fake.state.notes["PKEE-001"]?.map((n) => n.id)).toEqual(["note-d"]);
    expect(fake.state.persons.has("PDUP-002")).toBe(false);
    expect(fake.sent(SESSION_TREE_URL)).toEqual([]);
  });

  it("after a merge in which both people were linked, a read gives the survivor's own family_tree_id and a find matches either link", async () => {
    install(base({ persons: [keep({ familyTreeId: "KAAA-111" }), dup({ familyTreeId: "KBBB-222" }), familyTreePerson()] }));
    const out = await merge({ keep: "PKEE-001", duplicate: "PDUP-002" });
    expect(out.merged).toBe(true);
    const read = await userTreeReadTool({ personIds: ["PKEE-001"] }, LOCAL);
    expect(read.persons[0].family_tree_id).toBe("KAAA-111");
    for (const ft of ["KAAA-111", "KBBB-222"]) {
      const found = await userTreeFindTool({ familyTreeId: ft }, LOCAL);
      expect(found.rows.map((r) => r.id)).toEqual(["PKEE-001"]);
    }
  });

  it("reads an analysis whose entries are URLs alone, or nested, the same way", async () => {
    const reshape = (shape: "url" | "nested") =>
      base({
        intercept: async (r, next) => {
          const res = await next();
          if (r.method !== "GET" || !pathOf(r).includes("/merges/")) return res;
          const body = await res.json();
          const a = body.mergeAnalyses[0];
          const strip = (e: { resource: string }) => ({ resource: e.resource });
          a.duplicateResources = a.duplicateResources.map((e: { resource: string }) => (shape === "url" ? strip(e) : { duplicateResource: strip(e) }));
          a.conflictingResources = a.conflictingResources.map((c: { survivorResource: { resource: string }; duplicateResource: { resource: string } }) => ({
            survivorResource: strip(c.survivorResource),
            duplicateResource: strip(c.duplicateResource),
          }));
          return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
        },
      });
    for (const shape of ["url", "nested"] as const) {
      install(reshape(shape));
      const out = await merge({ keep: "PKEE-001", duplicate: "PDUP-002" });
      expect(out.notCarried?.map((f) => f.date)).toEqual(["1821"]);
    }
  });

  it("an analysis that names none of the duplicate's facts leaves notCarried out and says it is not known", async () => {
    install(
      base({
        intercept: async (r, next) => {
          const res = await next();
          if (r.method !== "GET" || !pathOf(r).includes("/merges/")) return res;
          const body = await res.json();
          body.mergeAnalyses[0].duplicateResources = [];
          body.mergeAnalyses[0].conflictingResources = [];
          return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
        },
      }),
    );
    const out = await merge({ keep: "PKEE-001", duplicate: "PDUP-002" });
    expect(out.merged).toBe(true);
    expect(out).not.toHaveProperty("notCarried");
    expect(out.warnings).toEqual([expect.stringMatching(/named none of PDUP-002's facts.*read PKEE-001 with user_tree_read/)]);
  });

  it("holds the researcher's lock for the whole call: a save started beside it waits until the merge is sent", async () => {
    // Each answer waits a moment, so the two calls interleave as they would on the network.
    install(base({ onRequest: () => new Promise((r) => setTimeout(r, 1)) }));
    const { userTreeSaveTool } = await import("../../src/tools/user-tree-save.js");
    const [merged] = await Promise.all([
      merge({ keep: "PKEE-001", duplicate: "PDUP-002" }),
      userTreeSaveTool({ persons: [{ id: "PKEE-001", facts: [{ type: "Occupation", value: "Cooper" }] }] } as never, LOCAL),
    ]);
    expect(merged.merged).toBe(true);
    const mergedAt = fake.state.requests.indexOf(mergePosts()[0]);
    const saveWrite = fake.state.requests.findIndex((r) => r.method === "POST" && pathOf(r) === "/platform/tree/persons/PKEE-001");
    expect(saveWrite).toBeGreaterThan(mergedAt);
  });

  it("a duplicate whose every fact keep already holds: nothing listed as not carried, and no warning", async () => {
    install(base({ persons: [keep(), dup({ facts: [{ id: "dd", type: "Death", date: "1890" }] }), familyTreePerson()] }));
    const out = await merge({ keep: "PKEE-001", duplicate: "PDUP-002" });
    expect(out).toEqual({ id: "PKEE-001", duplicate: "PDUP-002", merged: true });
  });

  it("a merge whose call runs out of time after the analysis is not sent, and says so", async () => {
    let shift = 0;
    const realNow = Date.now.bind(Date);
    const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
    try {
      install(
        base({
          intercept: async (r, next) => {
            if (r.method === "GET" && pathOf(r).includes("/merges/")) shift = 60_000;
            return next();
          },
        }),
      );
      const out = await merge({ keep: "PKEE-001", duplicate: "PDUP-002" });
      expect(out).toEqual({ id: "PKEE-001", duplicate: "PDUP-002", notSent: "the call ran out of time before it was sent" });
      expect(mergePosts()).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it("a merge FamilySearch refuses is answered with its reason, sent once", async () => {
    install(
      base({
        intercept: async (r, next) =>
          r.method === "POST" && pathOf(r) === MERGE_PATH
            ? new Response(null, { status: 400, headers: { warning: '400 FamilySearch "merge refused"' } })
            : next(),
      }),
    );
    const out = await merge({ keep: "PKEE-001", duplicate: "PDUP-002" });
    expect(out).toEqual({ id: "PKEE-001", duplicate: "PDUP-002", refused: "merge refused" });
    expect(mergePosts()).toHaveLength(1);
    expect(fake.state.persons.has("PDUP-002")).toBe(true);
  });

  it("an analysis FamilySearch will not give throws with nothing sent", async () => {
    install(
      base({
        intercept: async (r, next) => (r.method === "GET" && pathOf(r).includes("/merges/") ? new Response(null, { status: 403 }) : next()),
      }),
    );
    await expect(merge({ keep: "PKEE-001", duplicate: "PDUP-002" })).rejects.toThrow(/merge analysis.*403.*Nothing was sent/);
    expect(fake.writes()).toEqual([]);
  });
});

describe("user_tree_merge: refused with nothing sent", () => {
  it("a wait for the lock past the call's deadline rejects with the lock message and sends nothing", async () => {
    install(base());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let release!: () => void;
    const held = withSessionLock(LOCAL, () => new Promise<void>((r) => (release = r)));
    try {
      let outcome = "pending";
      void merge({ keep: "PKEE-001", duplicate: "PDUP-002" }).then(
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

  it("refuses a person outside the AI Research tree, and a missing keep or duplicate or an unknown key", async () => {
    install(base({ persons: [keep(), dup(), { ...dup(), id: "POTH-111", tree: "9OTH-TREE" }] }));
    await refusedWith(merge({ keep: "PKEE-001", duplicate: "POTH-111" }), /POTH-111 is not in the researcher's AI Research tree/);
    await refusedWith(merge({ keep: "PKEE-001" }), /`keep` and `duplicate` are both required/);
    await refusedWith(merge({ keep: "PKEE-001", duplicate: "PDUP-002", reason: "same" }), /`reason`: this tool does not take it/);
    expect(fake.sent("/merges/")).toEqual([]);
  });

  it("refuses when the researcher has no AI Research tree", async () => {
    install(base({ groups: [] }));
    await refusedWith(merge({ keep: "PKEE-001", duplicate: "PDUP-002" }), /no AI Research tree yet/);
    expect(fake.writes()).toEqual([]);
  });
});
