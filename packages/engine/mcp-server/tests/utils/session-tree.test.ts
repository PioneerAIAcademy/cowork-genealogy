import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Spy on the real fsFetch so a test can read the timeout and retry budget a select was given.
vi.mock("../../src/utils/fs-fetch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/fs-fetch.js")>();
  return { ...actual, fsFetch: vi.fn(actual.fsFetch) };
});

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

import {
  FAMILY_TREE,
  LOCK_WAIT_MESSAGE,
  SESSION_TREE_URL,
  SessionLockTimeout,
  restoreSwitchedSessionTrees,
  setSessionTree,
  withSessionLock,
  withSessionTree,
} from "../../src/utils/session-tree.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { fsFetch } from "../../src/utils/fs-fetch.js";
import { LOCAL, bearerPrincipal, connectorPrincipal } from "../../src/auth/principal.js";
import {
  __resetUserLimitsForTests,
  __userLimitsStateForTests,
  recordFsPause,
} from "../../src/utils/user-limits.js";

const mockedGetValidToken = vi.mocked(getValidToken);
const fsFetchSpy = vi.mocked(fsFetch);
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

/** How `p` settles within `ms`: "resolved", its error's message, or "pending". */
async function settledWithin(p: Promise<unknown>, ms: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const out = await Promise.race([
    p.then(
      () => "resolved",
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    ),
    new Promise<string>((r) => {
      timer = setTimeout(() => r("pending"), ms);
    }),
  ]);
  clearTimeout(timer);
  return out;
}

/**
 * A fake session whose current tree the POST sets. A GET is still answered and
 * logged, so a read of the selection shows in every log assertion.
 */
function fakeSession(initial: string, opts: { failSetTo?: string; tooManyOnSetTo?: string } = {}) {
  const state = { tree: initial, log: [] as string[] };
  mockFetch.mockImplementation(async (url: string, init: { method?: string; body?: string } = {}) => {
    if (url !== SESSION_TREE_URL) throw new Error(`unexpected ${url}`);
    if ((init.method ?? "GET") === "GET") {
      state.log.push(`get:${state.tree}`);
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ treeId: state.tree }) };
    }
    const to = JSON.parse(init.body!).treeId as string;
    state.log.push(`set:${to}`);
    if (to === opts.failSetTo) return { ok: false, status: 400, statusText: "Bad Request", json: async () => ({}) };
    if (to === opts.tooManyOnSetTo) {
      return {
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        headers: new Headers({ "retry-after": "60" }),
        json: async () => ({}),
        text: async () => "",
      };
    }
    state.tree = to;
    return { ok: true, status: 204, statusText: "No Content", json: async () => ({}) };
  });
  return state;
}

beforeEach(() => {
  mockFetch.mockReset();
  mockedGetValidToken.mockReset();
  mockedGetValidToken.mockResolvedValue("test-token");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("withSessionTree", () => {
  it("selects the tree for the call, then Family Tree, and never reads the selection", async () => {
    const s = fakeSession("TREE-OLD");
    const seen = await withSessionTree(LOCAL, "9NMM-TEST", async () => s.tree);
    expect(seen).toBe("9NMM-TEST");
    expect(s.tree).toBe("PRIVATE");
    expect(s.log).toEqual(["set:9NMM-TEST", "set:PRIVATE"]);
  });

  it("asked for Family Tree, sends that one select and no closing one", async () => {
    const s = fakeSession("TREE-OLD");
    const seen = await withSessionTree(LOCAL, FAMILY_TREE, async () => s.tree);
    expect(seen).toBe("PRIVATE");
    expect(s.log).toEqual(["set:PRIVATE"]);
  });

  it("asked for Family Tree, sends no closing select when the call throws", async () => {
    const s = fakeSession("TREE-OLD");
    await expect(withSessionTree(LOCAL, FAMILY_TREE, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(s.log).toEqual(["set:PRIVATE"]);
  });

  it("sizes the opening select from the window, and sends nothing when the window throws", async () => {
    const s = fakeSession("TREE-OLD");
    fsFetchSpy.mockClear();
    await withSessionTree(LOCAL, FAMILY_TREE, async () => null, {
      window: () => ({ timeoutMs: 12_345, budgetMs: 12_345 }),
    });
    expect(fsFetchSpy).toHaveBeenCalledTimes(1);
    expect(fsFetchSpy.mock.calls[0][3]).toBe(12_345);
    expect(fsFetchSpy.mock.calls[0][4]).toEqual({ budgetMs: 12_345 });

    s.log.length = 0;
    let ran = false;
    await expect(
      withSessionTree(LOCAL, "9NMM-TEST", async () => { ran = true; }, {
        window: () => { throw new Error("out of time"); },
      }),
    ).rejects.toThrow("out of time");
    expect(ran).toBe(false);
    expect(s.log).toEqual([]);
  });

  it("reads the window only once the lock is taken", async () => {
    fakeSession("TREE-OLD");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = withSessionTree(LOCAL, "TREE-AAA", () => gate);
    const window = vi.fn(() => ({ timeoutMs: 7_000, budgetMs: 7_000 }));
    const b = withSessionTree(LOCAL, FAMILY_TREE, async () => null, { window });
    await new Promise((r) => setTimeout(r, 5));
    const whileWaiting = window.mock.calls.length;
    fsFetchSpy.mockClear();
    // Released before any assertion, so a failure here cannot hold the lock for later tests.
    release();
    await Promise.all([a, b]);
    expect(whileWaiting).toBe(0);
    expect(window).toHaveBeenCalledTimes(1);
    // a's closing select, then b's opening one, sized from b's window.
    const selects = fsFetchSpy.mock.calls.map((c) => [JSON.parse(String(c[2]?.body)).treeId, c[3]]);
    expect(selects).toEqual([
      ["PRIVATE", undefined],
      ["PRIVATE", 7_000],
    ]);
  });

  it("stops waiting for the lock at waitUntil, and never runs the call", async () => {
    const s = fakeSession("TREE-OLD");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = withSessionTree(LOCAL, "TREE-AAA", () => gate);
    let ran = false;
    const b = withSessionTree(LOCAL, FAMILY_TREE, async () => { ran = true; }, { waitUntil: Date.now() + 20 });
    const whileHeld = await settledWithin(b, 500);
    s.log.length = 0;
    // Released before any assertion, so a failure here cannot hold the lock for later tests.
    release();
    await a;
    await b.catch(() => undefined);
    expect(whileHeld).toBe(LOCK_WAIT_MESSAGE);
    await new Promise((r) => setTimeout(r, 5));
    expect(ran).toBe(false);
    // Only a's closing select: b sent nothing after the lock came free.
    expect(s.log).toEqual(["set:PRIVATE"]);
    // The lock is free again for the next caller.
    await expect(withSessionLock(LOCAL, async () => "next")).resolves.toBe("next");
  });

  it("Family Tree readers share a turn: they run side by side", async () => {
    fakeSession("TREE-OLD");
    const seen: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = withSessionTree(LOCAL, FAMILY_TREE, async () => { seen.push("a in"); await gate; seen.push("a out"); });
    await new Promise((r) => setTimeout(r, 5));
    const b = withSessionTree(LOCAL, FAMILY_TREE, async () => { seen.push("b ran"); });
    const plain = withSessionLock(LOCAL, async () => { seen.push("shared plain ran"); }, { shared: true });
    const whileA = await settledWithin(Promise.all([b, plain]), 500);
    release();
    await Promise.all([a, b, plain]);
    expect(whileA).toBe("resolved");
    // Both ran while a held its turn; b first sends its select, so their order is not fixed.
    expect(seen[0]).toBe("a in");
    expect(seen.slice(1, 3).sort()).toEqual(["b ran", "shared plain ran"]);
    expect(seen[3]).toBe("a out");
  });

  it("a notebook select waits for the readers before it, and a reader after it waits for it", async () => {
    const s = fakeSession("TREE-OLD");
    const seen: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = withSessionTree(LOCAL, FAMILY_TREE, async () => { seen.push(`a in on ${s.tree}`); await gate; seen.push("a out"); });
    await new Promise((r) => setTimeout(r, 5));
    const b = withSessionTree(LOCAL, "TREE-AAA", async () => { seen.push(`b on ${s.tree}`); });
    const c = withSessionTree(LOCAL, FAMILY_TREE, async () => { seen.push(`c on ${s.tree}`); });
    await new Promise((r) => setTimeout(r, 5));
    const whileA = [...seen];
    release();
    await Promise.all([a, b, c]);
    // c asked after b, so it does not pass b by joining a's shared turn.
    expect(whileA).toEqual(["a in on PRIVATE"]);
    expect(seen).toEqual(["a in on PRIVATE", "a out", "b on TREE-AAA", "c on PRIVATE"]);
  });

  it("a waiter that leaves lets the shared turns behind it start", async () => {
    fakeSession("TREE-OLD");
    const seen: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = withSessionTree(LOCAL, FAMILY_TREE, async () => { seen.push("a in"); await gate; seen.push("a out"); });
    await new Promise((r) => setTimeout(r, 5));
    const b = withSessionTree(LOCAL, "TREE-AAA", async () => { seen.push("b ran"); }, { waitUntil: Date.now() + 10 });
    const c = withSessionTree(LOCAL, FAMILY_TREE, async () => { seen.push("c ran"); });
    const bOutcome = await settledWithin(b, 500);
    const cWhileA = await settledWithin(c, 500);
    release();
    await Promise.all([a, c]);
    expect(bOutcome).toBe(LOCK_WAIT_MESSAGE);
    expect(cWhileA).toBe("resolved");
    expect(seen).toEqual(["a in", "c ran", "a out"]);
  });

  it("a shared turn behind a timed-out exclusive waiter does not start while another exclusive turn runs", async () => {
    const order: string[] = [];
    let releaseE!: () => void;
    const e = withSessionLock(LOCAL, () => new Promise<void>((r) => {
      order.push("E start");
      releaseE = () => { order.push("E end"); r(); };
    }));
    await Promise.resolve();
    const x = withSessionLock(LOCAL, async () => { order.push("X ran"); }, { waitUntil: Date.now() + 20 })
      .catch((err) => { order.push(err instanceof SessionLockTimeout ? "X timed out" : "X error"); });
    const s = withSessionLock(LOCAL, async () => { order.push("S start"); }, { shared: true });
    await new Promise((r) => setTimeout(r, 60)); // X has timed out by now
    releaseE();
    await Promise.all([e, x, s]);
    expect(order).toContain("X timed out");
    expect(order).not.toContain("X ran");
    expect(order.indexOf("S start")).toBeGreaterThan(order.indexOf("E end"));
  });

  it("with waitUntil and the lock free, runs the call", async () => {
    const s = fakeSession("TREE-OLD");
    await expect(
      withSessionTree(LOCAL, FAMILY_TREE, async () => s.tree, { waitUntil: Date.now() + 1_000 }),
    ).resolves.toBe("PRIVATE");
  });

  it("a caller queued behind one that stopped waiting still runs, in order", async () => {
    fakeSession("TREE-OLD");
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = withSessionLock(LOCAL, async () => { order.push("a"); await gate; });
    const b = withSessionLock(LOCAL, async () => { order.push("b"); }, { waitUntil: Date.now() + 10 });
    const c = withSessionLock(LOCAL, async () => { order.push("c"); });
    const whileHeld = await settledWithin(b, 500);
    const before = [...order];
    release();
    await Promise.all([a, b.catch(() => undefined), c]);
    expect(whileHeld).toBe(LOCK_WAIT_MESSAGE);
    expect(before).toEqual(["a"]);
    expect(order).toEqual(["a", "c"]);
  });

  it("withSessionLock holds a switch's other callers until it is done", async () => {
    const s = fakeSession("PRIVATE");
    const seen: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const switched = withSessionTree(LOCAL, "9NMM-TEST", async () => {
      seen.push(`switched on ${s.tree}`);
      await held;
    });
    await new Promise((r) => setTimeout(r, 5));
    const plain = withSessionLock(LOCAL, async () => {
      seen.push(`plain on ${s.tree}`);
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(seen).toEqual(["switched on 9NMM-TEST"]);
    release();
    await Promise.all([switched, plain]);
    expect(seen).toEqual(["switched on 9NMM-TEST", "plain on PRIVATE"]);
  });

  it("selects Family Tree when the call throws, and rethrows", async () => {
    const s = fakeSession("TREE-OLD");
    await expect(withSessionTree(LOCAL, "9NMM-TEST", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(s.tree).toBe("PRIVATE");
    expect(s.log).toEqual(["set:9NMM-TEST", "set:PRIVATE"]);
  });

  it("selects the tree even when it is already selected", async () => {
    const s = fakeSession("9NMM-TEST");
    await withSessionTree(LOCAL, "9NMM-TEST", async () => null);
    expect(s.log).toEqual(["set:9NMM-TEST", "set:PRIVATE"]);
  });

  it("surfaces a failed closing select rather than leaving the session switched silently", async () => {
    fakeSession("PRIVATE", { failSetTo: "PRIVATE" });
    await expect(withSessionTree(LOCAL, "9NMM-TEST", async () => "ok")).rejects.toThrow(/PRIVATE: 400/);
    fakeSession("PRIVATE", { failSetTo: "PRIVATE" });
    await expect(withSessionTree(LOCAL, "9NMM-TEST", async () => { throw new Error("boom"); })).rejects.toThrow(/boom Selecting Family Tree again also failed/);
  });

  it("runs one caller at a time per principal, so two trees never interleave", async () => {
    const s = fakeSession("PRIVATE");
    const seen: string[] = [];
    const slow = (label: string) => async () => {
      seen.push(`${label} start on ${s.tree}`);
      await new Promise((r) => setTimeout(r, 5));
      seen.push(`${label} end on ${s.tree}`);
    };
    await Promise.all([withSessionTree(LOCAL, "TREE-AAA", slow("a")), withSessionTree(LOCAL, "TREE-BBB", slow("b"))]);
    expect(seen).toEqual(["a start on TREE-AAA", "a end on TREE-AAA", "b start on TREE-BBB", "b end on TREE-BBB"]);
    expect(s.tree).toBe("PRIVATE");
  });

  it("does not hold one principal's caller behind another's", async () => {
    fakeSession("PRIVATE");
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const a = withSessionTree(bearerPrincipal("token-a"), "TREE-AAA", async () => { order.push("a start"); await held; order.push("a end"); });
    await new Promise((r) => setTimeout(r, 5));
    await withSessionTree(bearerPrincipal("token-b"), "TREE-AAA", async () => { order.push("b ran"); });
    release();
    await a;
    expect(order).toEqual(["a start", "b ran", "a end"]);
  });

  it("a caller after a failed one still runs", async () => {
    fakeSession("PRIVATE");
    const first = withSessionTree(LOCAL, "TREE-AAA", async () => { throw new Error("first"); });
    const second = withSessionTree(LOCAL, "TREE-AAA", async () => "second");
    await expect(first).rejects.toThrow("first");
    await expect(second).resolves.toBe("second");
  });
});

describe("restoreSwitchedSessionTrees", () => {
  it("selects Family Tree for a switch still in flight", async () => {
    const s = fakeSession("TREE-OLD");
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const call = withSessionTree(LOCAL, "TREE-AAA", () => new Promise<void>((r) => { release = r; entered(); }));
    await inside;
    expect(s.tree).toBe("TREE-AAA");
    await restoreSwitchedSessionTrees();
    expect(s.tree).toBe("PRIVATE");
    release();
    await call;
  });

  it("does nothing once the call has selected Family Tree", async () => {
    const s = fakeSession("PRIVATE");
    await withSessionTree(LOCAL, "TREE-AAA", async () => null);
    s.log.length = 0;
    await restoreSwitchedSessionTrees();
    expect(s.log).toEqual([]);
  });

  it("has nothing to undo for a Family Tree read in flight", async () => {
    const s = fakeSession("TREE-OLD");
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const call = withSessionTree(LOCAL, FAMILY_TREE, () => new Promise<void>((r) => { release = r; entered(); }));
    await inside;
    s.log.length = 0;
    await restoreSwitchedSessionTrees();
    expect(s.log).toEqual([]);
    release();
    await call;
  });
});

// The per-user 429 pause (self-hosted beta E4, issue #3999) gates a connector
// user's FamilySearch calls. The closing select of Family Tree is the one call it
// must never hold or refuse: the record of the switch is already dropped by then,
// nothing tries it again, and the tools' session would stay on the researcher's
// tree, where every Family Tree read that follows comes back without facts.
describe("the per-user 429 pause never holds or refuses the closing select (#3999)", () => {
  const user = connectorPrincipal({ accessToken: "fs-A", userId: "u_A" });

  afterEach(() => {
    __resetUserLimitsForTests();
  });

  it("a user paused during the call still gets the session switched back", async () => {
    const s = fakeSession("PRIVATE");
    const seen = await withSessionTree(user, "TREE-AAA", async () => {
      // A 429 inside the call paused this user for a minute.
      recordFsPause("u_A", 60_000);
      return s.tree;
    });
    expect(seen).toBe("TREE-AAA");
    expect(s.tree).toBe("PRIVATE");
    expect(s.log).toEqual(["set:TREE-AAA", "set:PRIVATE"]);
  });

  it("on the error path too, and the call's own error is the one thrown", async () => {
    const s = fakeSession("PRIVATE");
    const err = await withSessionTree(user, "TREE-AAA", async () => {
      recordFsPause("u_A", 60_000);
      throw new Error("boom");
    }).catch((e: unknown) => e as Error);
    expect(err.message).toBe("boom");
    expect(s.tree).toBe("PRIVATE");
  });

  it("a pause short enough to wait out does not hold the closing select", async () => {
    const s = fakeSession("PRIVATE");
    const started = performance.now();
    await withSessionTree(user, "TREE-AAA", async () => {
      recordFsPause("u_A", 3_000);
    });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(s.tree).toBe("PRIVATE");
  });

  it("restoreSwitchedSessionTrees reaches FamilySearch for a paused user", async () => {
    const s = fakeSession("PRIVATE");
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    const call = withSessionTree(user, "TREE-AAA", () => new Promise<void>((r) => { release = r; entered(); }));
    let restored: string;
    try {
      await inside;
      recordFsPause("u_A", 60_000);
      await restoreSwitchedSessionTrees();
      restored = s.tree;
    } finally {
      // Always let the held call finish, so its lock cannot hold later cases.
      release();
      await call.catch(() => undefined);
    }
    expect(restored).toBe("PRIVATE");
    expect(s.tree).toBe("PRIVATE");
  });

  it("the pause still refuses the opening select, before anything is sent", async () => {
    const s = fakeSession("PRIVATE");
    recordFsPause("u_A", 60_000);
    await expect(withSessionTree(user, "TREE-AAA", async () => "ran")).rejects.toThrow(
      "FamilySearch asked this account to wait",
    );
    expect(s.log).toEqual([]);
    expect(s.tree).toBe("PRIVATE");
  });

  it("asked for Family Tree, a paused user's one select is refused and the call does not run", async () => {
    const s = fakeSession("TREE-OLD");
    recordFsPause("u_A", 60_000);
    let ran = false;
    await expect(withSessionTree(user, FAMILY_TREE, async () => { ran = true; })).rejects.toThrow(
      "FamilySearch asked this account to wait",
    );
    expect(ran).toBe(false);
    expect(s.log).toEqual([]);
  });

  it("only the closing select skips the pause: a plain select is refused before it reaches FamilySearch", async () => {
    const s = fakeSession("PRIVATE");
    recordFsPause("u_A", 60_000);
    await expect(setSessionTree(user, "TREE-AAA")).rejects.toThrow("FamilySearch asked this account to wait");
    expect(s.log).toEqual([]);
    await setSessionTree(user, "TREE-AAA", { restoring: true });
    expect(s.log).toEqual(["set:TREE-AAA"]);
  });

  it("a 429 on the closing select still pauses the user", async () => {
    fakeSession("PRIVATE", { tooManyOnSetTo: "PRIVATE" });
    await expect(withSessionTree(user, "TREE-AAA", async () => "ok")).rejects.toThrow(/Server requested a 60s wait/);
    expect(__userLimitsStateForTests().pausedUsers).toBe(1);
  });
});
