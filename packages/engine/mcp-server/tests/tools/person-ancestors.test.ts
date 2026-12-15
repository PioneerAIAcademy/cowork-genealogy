import { LOCAL } from "../../src/auth/principal.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

// Place standardization runs inside the converter now; stub the network
// resolver so these tool tests stay offline and deterministic (no standard_place
// is added — that behavior is covered in gedcomx-standardize.test.ts).
vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return { ...actual, resolveStandardPlace: vi.fn().mockResolvedValue(null) };
});

import { personAncestorsTool } from "../../src/tools/person-ancestors.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { FAMILY_TREE as FAMILY_TREE_ID, LOCK_WAIT_MESSAGE, SESSION_TREE_URL, withSessionLock, withSessionTree } from "../../src/utils/session-tree.js";
import type { FSAncestryResponse } from "../../src/types/person-ancestors.js";
import { FAMILY_TREE, createFakeFamilySearch } from "../helpers/fake-user-tree-fs.js";

const mockedGetValidToken = vi.mocked(getValidToken);
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

// ─── Response mocks ─────────────────────────────────────────────────────────
//
// Answered by URL, not by call order: every call with a personId reads the
// person, selects Family Tree, then reads the ancestry. Each queue repeats its
// last answer once it runs dry, so a retry gets the same answer.

interface MockResponse {
  ok: boolean;
  status: number;
  statusText: string;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
  headers: Headers;
}

function answer(status: number, body: unknown = {}, headers = new Headers()): MockResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(status === 204 ? "" : JSON.stringify(body)),
    headers,
  };
}

interface Queue {
  items: MockResponse[];
  last?: MockResponse;
}
let ancestryQueue: Queue = { items: [] };
let currentUserQueue: Queue = { items: [] };
let personAnswer: MockResponse | undefined;

function next(queue: Queue, what: string): MockResponse {
  if (queue.items.length > 0) queue.last = queue.items.shift();
  if (!queue.last) throw new Error(`no ${what} answer queued`);
  return queue.last;
}

beforeEach(() => {
  mockFetch.mockReset();
  mockedGetValidToken.mockReset();
  mockedGetValidToken.mockResolvedValue("test-token");
  ancestryQueue = { items: [] };
  currentUserQueue = { items: [] };
  personAnswer = undefined;
  mockFetch.mockImplementation(async (url: string) => {
    if (url === SESSION_TREE_URL) return answer(204);
    const person = url.match(/\/platform\/tree\/persons\/([^/?]+)/);
    if (person) return personAnswer ?? answer(200, { persons: [{ id: person[1] }] });
    if (url.includes("/platform/users/current")) return next(currentUserQueue, "users/current");
    if (url.includes("/platform/tree/ancestry")) return next(ancestryQueue, "ancestry");
    throw new Error(`unexpected request ${url}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mockOk(body: FSAncestryResponse): void {
  ancestryQueue.items.push(answer(200, body));
}

function mockStatus(status: number, location?: string, body: unknown = {}): void {
  const headers = new Headers();
  if (location) headers.set("location", location);
  ancestryQueue.items.push(answer(status, body, headers));
}

function mockCurrentUser(personId?: string): void {
  currentUserQueue.items.push(answer(200, { users: [personId ? { personId } : {}] }));
}

function mockCurrentUserStatus(status: number): void {
  currentUserQueue.items.push(answer(status));
}

/** The person read's answer, for every call until the next test. */
function mockPersonRead(status: number, body: unknown = {}): void {
  personAnswer = answer(status, body);
}

/** Every URL sent, in order. */
function urls(): string[] {
  return mockFetch.mock.calls.map((c) => String(c[0]));
}

const kind = (u: string): string =>
  u === SESSION_TREE_URL
    ? "session"
    : u.includes("/platform/tree/persons/")
      ? "person"
      : u.includes("/platform/users/current")
        ? "users/current"
        : u.includes("/platform/tree/ancestry")
          ? "ancestry"
          : u;

function lastCall(): [string, { headers: Record<string, string> }] {
  const call = mockFetch.mock.calls.at(-1);
  return call as [string, { headers: Record<string, string> }];
}
function lastUrl(): string {
  return lastCall()[0];
}
function lastHeaders(): Record<string, string> {
  return lastCall()[1].headers;
}

// ─── Fixtures (verified against the live LZJW-C31 ancestry, probe 2026-06-02) ─

const G = "http://gedcomx.org/";

function names(prefix: string | null, given: string, surname: string) {
  const parts: { type: string; value: string }[] = [];
  if (prefix) parts.push({ type: G + "Prefix", value: prefix });
  parts.push({ type: G + "Given", value: given });
  parts.push({ type: G + "Surname", value: surname });
  return [{ preferred: true, nameForms: [{ parts }] }];
}

function rawPerson(
  id: string,
  asc: string,
  prefix: string | null,
  given: string,
  surname: string,
  genderType: string,
  extra: Record<string, unknown> = {},
): NonNullable<FSAncestryResponse["persons"]>[number] {
  // `persons` is optional, so the old
  // `FSAncestryResponse["persons"] extends (infer P)[] ? P : never` distributed
  // over `FSAncestryPerson[] | undefined` and collapsed to `never` on the
  // undefined arm — making every return value unassignable. NonNullable +
  // indexed access says "an element of persons" without that trap.
  return {
    id,
    living: false,
    gender: { type: genderType },
    names: names(prefix, given, surname),
    display: { ascendancyNumber: asc, name: `${given} ${surname}` },
    ...extra,
  };
}

function leanResponse(): FSAncestryResponse {
  return {
    persons: [
      rawPerson("LZJW-C31", "1", "President", "Abraham", "Lincoln", G + "Male"),
      rawPerson("LCHV-P5R", "1-S", null, "Mary Ann", "Todd", G + "Female"),
      rawPerson("9VMF-H1F", "2", null, "Thomas Herring", "Lincoln", G + "Male"),
      rawPerson("KN6W-CSY", "3", null, "Nancy Elizabeth", "Hanks", G + "Female"),
    ],
  };
}

const THOMAS_FACTS = [
  {
    type: G + "Birth",
    date: { original: "6 January 1778" },
    place: { original: "Rockingham, Virginia, United States" },
  },
];
// Dangling source refs (no top-level sourceDescriptions in an ancestry response).
const THOMAS_SOURCES = [
  {
    id: "feaaf802-7bd2-4745-ab37-e39abf488271",
    description:
      "https://api.familysearch.org/platform/sources/descriptions/7SDM-WXR",
    descriptionId: "7SDM-WXR",
  },
];

function detailedResponse(): FSAncestryResponse {
  const r = leanResponse();
  const thomas = r.persons!.find((p) => p.id === "9VMF-H1F")!;
  (thomas as Record<string, unknown>).facts = THOMAS_FACTS;
  (thomas as Record<string, unknown>).sources = THOMAS_SOURCES;
  return r;
}

const RELATIONSHIPS = [
  {
    id: "93NL-RJ2",
    type: G + "Couple",
    person1: {
      resource: "https://api.familysearch.org/platform/tree/persons/9VMF-H1F",
      resourceId: "9VMF-H1F",
    },
    person2: {
      resource: "https://api.familysearch.org/platform/tree/persons/KN6W-CSY",
      resourceId: "KN6W-CSY",
    },
    facts: [
      {
        type: G + "Marriage",
        date: { original: "12 June 1806" },
        place: { original: "Washington, Kentucky, United States" },
      },
    ],
  },
];

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("person_ancestors", () => {
  // 1
  it("returns { persons } for a valid personId (default generations)", async () => {
    mockOk(leanResponse());
    const r = await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
    expect(Array.isArray(r.persons)).toBe(true);
    expect(r.persons.length).toBe(4);
  });

  // 2
  it("re-attaches ascendancyNumber and carries name prefixes", async () => {
    mockOk(leanResponse());
    const r = await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
    const byId = Object.fromEntries(r.persons.map((p) => [p.id, p.ascendancyNumber]));
    expect(byId["LZJW-C31"]).toBe("1");
    expect(byId["LCHV-P5R"]).toBe("1-S");
    expect(byId["9VMF-H1F"]).toBe("2");
    expect(byId["KN6W-CSY"]).toBe("3");
    const root = r.persons.find((p) => p.id === "LZJW-C31");
    expect(root?.names?.[0]?.prefix).toBe("President");
    expect(root?.names?.[0]?.given).toBe("Abraham");
  });

  // 3
  it("returns the simplified graph directly with no envelope", async () => {
    mockOk(leanResponse());
    const r = await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
    expect(Object.keys(r)).toEqual(["persons"]);
    expect(r).not.toHaveProperty("personId");
    expect(r).not.toHaveProperty("generations");
    expect(r).not.toHaveProperty("ancestorCount");
    expect(r.persons.length).toBe(4);
  });

  // 4 — current-user default
  it("with no personId, looks up the current user then fetches their ancestry", async () => {
    mockCurrentUser("LZJW-C31"); // GET /platform/users/current
    mockOk(leanResponse()); // ancestry on the resolved id
    const r = await personAncestorsTool({}, LOCAL);
    expect(r.persons.length).toBe(4);
    // The account's own person is a Family Tree person: no person read.
    expect(urls().map(kind)).toEqual(["users/current", "session", "ancestry"]);
    expect(urls()[2]).toContain("person=LZJW-C31");
  });

  it("treats empty/whitespace personId as 'use current user'", async () => {
    mockCurrentUser("LZJW-C31");
    mockOk(leanResponse());
    await personAncestorsTool({ personId: "   " }, LOCAL);
    expect(mockFetch.mock.calls[0][0] as string).toContain(
      "/platform/users/current",
    );
  });

  // 4b — no needless lookup
  it("with a provided personId, reads the person, selects Family Tree, then reads the ancestry", async () => {
    mockOk(leanResponse());
    await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
    expect(urls().map(kind)).toEqual(["person", "session", "ancestry"]);
    expect(urls()[0]).toContain("/platform/tree/persons/LZJW-C31");
    expect(JSON.parse(String(mockFetch.mock.calls[1][1].body))).toEqual({ treeId: "PRIVATE" });
    expect(mockFetch.mock.calls[1][1].method).toBe("POST");
  });

  it("refuses a user-tree person's id before anything else is sent, naming user_tree_read", async () => {
    mockPersonRead(200, { persons: [{ id: "PJPP-SAVE", personInfo: [{ treeId: "9NMM-TREE" }] }] });
    mockOk(leanResponse());
    const err = await personAncestorsTool({ personId: "PJPP-SAVE" }, LOCAL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect((err as Error).message).toMatch(/PJPP-SAVE is a person in the researcher's own tree/);
    expect((err as Error).message).toMatch(/user_tree_read/);
    expect((err as Error).message).toMatch(/family_tree_id/);
    expect(urls().map(kind)).toEqual(["person"]);
  });

  it("runs while a Family Tree scan holds its turn", async () => {
    mockOk(leanResponse());
    let release!: () => void;
    // tree_gaps' scan: a shared Family Tree turn, held until released.
    const scan = withSessionTree(LOCAL, FAMILY_TREE_ID, () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 5));
    const call = personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
    let done = false;
    void call.then(() => (done = true), () => (done = true));
    await new Promise((r) => setTimeout(r, 50));
    const whileScan = done;
    release();
    await scan;
    await call;
    expect(whileScan).toBe(true);
  });

  it("stops waiting for the lock at its 40 s budget, with the ancestry read never sent", async () => {
    mockOk(leanResponse());
    let release!: () => void;
    // A notebook read: an exclusive turn, held until released.
    const held = withSessionLock(LOCAL, () => new Promise<void>((r) => (release = r)));
    const realNow = Date.now.bind(Date);
    let jump = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + jump);
    const base = mockFetch.getMockImplementation()!;
    // The person read is answered, and then the clock passes the 40 s budget.
    mockFetch.mockImplementation(async (url: string, init?: unknown) => {
      const r = await base(url, init as never);
      if (String(url).includes("/platform/tree/persons/")) jump = 40_001;
      return r;
    });
    try {
      // Bounded, so a call that never stops waiting fails the test instead of hanging it.
      const outcome = await Promise.race([
        personAncestorsTool({ personId: "LZJW-C31" }, LOCAL).then(() => "resolved", (e: Error) => e.message),
        new Promise<string>((r) => setTimeout(() => r("still waiting"), 2_000)),
      ]);
      expect(outcome).toBe(LOCK_WAIT_MESSAGE);
      expect(urls().map(kind)).toEqual(["person"]);
    } finally {
      clock.mockRestore();
      release();
      await held;
    }
  });

  it("fails, with nothing more sent, when the person read fails another way (a 5xx after its retries)", async () => {
    mockPersonRead(500);
    mockOk(leanResponse());
    const err = await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err instanceof RoutineAnswer).toBe(false);
    expect((err as Error).message).toMatch(/^FamilySearch answered 500\b.*reading person LZJW-C31\.$/);
    expect(urls().length).toBeGreaterThan(0);
    expect(urls().map(kind).every((k) => k === "person")).toBe(true);
  });

  it("a person read with no person, or a 403, refuses nothing", async () => {
    for (const status of [204, 404, 410, 403]) {
      mockFetch.mockClear();
      mockPersonRead(status);
      mockOk(leanResponse());
      const r = await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
      expect(r.persons.length, String(status)).toBe(4);
      expect(urls().map(kind), String(status)).toEqual(["person", "session", "ancestry"]);
    }
  });

  // 4c — lookup error handling
  it("surfaces current-user lookup errors", async () => {
    mockCurrentUserStatus(401);
    await expect(personAncestorsTool({}, LOCAL)).rejects.toThrow(/401|re-authenticate/i);

    mockCurrentUser(undefined); // 200 but no users[0].personId
    await expect(personAncestorsTool({}, LOCAL)).rejects.toThrow(
      /pass a personId explicitly/i,
    );

    // 500 is retried by fetchWithRetry — mock must return 500 on all attempts
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      json: () => Promise.resolve({}),
      headers: new Headers(),
    });
    await expect(personAncestorsTool({}, LOCAL)).rejects.toThrow(
      /could not read your current user/i,
    );
  });

  it("raises 404 and 410 as RoutineAnswer, and 403 and 401 as plain errors (#4865)", async () => {
    for (const [status, routine] of [[404, true], [410, true], [403, false], [401, false]] as const) {
      // The status on the person read as well as on the ancestry read. A person
      // read that throws leaves its ancestry answer unread, so start each case clean.
      ancestryQueue = { items: [] };
      mockPersonRead(status);
      mockStatus(status);
      const err = await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL).catch((e: unknown) => e);
      expect(err, String(status)).toBeInstanceOf(Error);
      expect(err instanceof RoutineAnswer, String(status)).toBe(routine);
    }
  });

  // 5
  it("throws when generations is 0, 9, or non-integer (no fetch)", async () => {
    for (const g of [0, 9, 3.5]) {
      await expect(
        personAncestorsTool({ personId: "LZJW-C31", generations: g }, LOCAL),
      ).rejects.toThrow(/between 1 and 8/);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // 6
  it("maps every input to its API parameter, omitting absent ones", async () => {
    mockOk(leanResponse());
    await personAncestorsTool({
      personId: "LZJW-C31",
      generations: 4,
      spouse: "LCHV-P5R",
      personDetails: true,
      marriageDetails: true,
      descendants: true,
    }, LOCAL);
    const url = lastUrl();
    expect(url).toContain("person=LZJW-C31");
    expect(url).toContain("generations=4");
    expect(url).toContain("spouse=LCHV-P5R");
    expect(url).toContain("personDetails=true");
    expect(url).toContain("marriageDetails=true");
    expect(url).toContain("descendants=true");

    mockOk(leanResponse());
    await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
    const lean = lastUrl();
    expect(lean).not.toContain("spouse=");
    expect(lean).not.toContain("personDetails=");
    expect(lean).not.toContain("marriageDetails=");
    expect(lean).not.toContain("descendants=");
  });

  // 7
  it("defaults generations to 3 in the URL when not supplied", async () => {
    mockOk(leanResponse());
    await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
    expect(lastUrl()).toContain("generations=3");
  });

  // 8
  it("sends Accept fs-v1 + Authorization, and no User-Agent / Accept-Language", async () => {
    mockOk(leanResponse());
    await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
    const rawHeaders = lastHeaders();
    const headers = new Headers(rawHeaders as HeadersInit);
    expect(headers.get("Accept")).toBe("application/x-fs-v1+json");
    expect(headers.get("Authorization")).toBe("Bearer test-token");
    expect(headers.get("User-Agent")).toBeNull();
    expect(headers.get("Accept-Language")).toBeNull();
  });

  // 9
  it("includes facts only when the response carries them (personDetails)", async () => {
    mockOk(leanResponse());
    const lean = await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
    expect(lean.persons.find((p) => p.id === "9VMF-H1F")?.facts).toBeUndefined();

    mockOk(detailedResponse());
    const rich = await personAncestorsTool({
      personId: "LZJW-C31",
      personDetails: true,
    }, LOCAL);
    const thomas = rich.persons.find((p) => p.id === "9VMF-H1F");
    expect(thomas?.facts?.some((f) => f.type === "Birth")).toBe(true);
  });

  // 10
  it("strips dangling per-person sources", async () => {
    mockOk(detailedResponse());
    const r = await personAncestorsTool({
      personId: "LZJW-C31",
      personDetails: true,
    }, LOCAL);
    for (const p of r.persons) expect(p.sources).toBeUndefined();
  });

  // 11
  it("shapes Couple relationships with bare IDs under marriageDetails; omits otherwise", async () => {
    mockOk({ ...detailedResponse(), relationships: RELATIONSHIPS });
    const r = await personAncestorsTool({
      personId: "LZJW-C31",
      marriageDetails: true,
    }, LOCAL);
    expect(r.relationships?.length).toBe(1);
    const rel = r.relationships![0];
    expect(rel.type).toBe("Couple");
    expect(rel.person1).toBe("9VMF-H1F");
    expect(rel.person2).toBe("KN6W-CSY");
    expect(rel.facts?.some((f) => f.type === "Marriage")).toBe(true);
    // #2747 row 5: both endpoints are returned persons, so endpoint closure
    // keeps the edge AND reports nothing. The legitimate direction of the
    // guard — a check that only ever drops is a check nobody can trust.
    expect(r).not.toHaveProperty("notes");

    mockOk(leanResponse());
    const r2 = await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
    expect(r2).not.toHaveProperty("relationships");
  });

  // 12
  it("preserves real FamilySearch IDs (no I1/N1 renumbering)", async () => {
    mockOk(leanResponse());
    const r = await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
    expect(r.persons.map((p) => p.id)).toContain("9VMF-H1F");
    expect(r.persons.every((p) => !/^[INF]\d+$/.test(p.id!))).toBe(true);
  });

  // 13
  it("returns { persons: [] } on 204", async () => {
    mockStatus(204);
    const r = await personAncestorsTool({ personId: "LZJW-C31" }, LOCAL);
    expect(r).toEqual({ persons: [] });
  });

  // 14a
  it("follows a 301 to the merged-to person", async () => {
    mockStatus(
      301,
      "https://api.familysearch.org/platform/tree/ancestry?person=WXYZ-789&generations=3",
    );
    mockOk(leanResponse());
    const r = await personAncestorsTool({ personId: "ABCD-123" }, LOCAL);
    expect(r.persons.length).toBe(4);
    // The follow-up read runs under the same select.
    expect(urls().map(kind)).toEqual(["person", "session", "ancestry", "ancestry"]);
    expect(urls()[3]).toContain("person=WXYZ-789");
  });

  // 14b
  it("throws on a redirect loop (second 301)", async () => {
    mockStatus(301, "https://x/platform/tree/ancestry?person=A-1");
    mockStatus(301, "https://x/platform/tree/ancestry?person=B-2");
    await expect(
      personAncestorsTool({ personId: "ABCD-123" }, LOCAL),
    ).rejects.toThrow(/redirect loop/);
  });

  // 15
  it("propagates the auth error when not authenticated (no fetch)", async () => {
    mockedGetValidToken.mockReset();
    mockedGetValidToken.mockRejectedValueOnce(
      new Error("Call the login tool to authenticate."),
    );
    await expect(
      personAncestorsTool({ personId: "LZJW-C31" }, LOCAL),
    ).rejects.toThrow(/login tool/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // 16
  it("throws specific messages for 401/403/404/410/429", async () => {
    const cases: [number, RegExp][] = [
      [401, /401|re-authenticate/i],
      [403, /restricted/i],
      [404, /not found/i],
      [410, /deleted/i],
      [429, /rate limit/i],
    ];
    for (const [status, re] of cases) {
      // The status on the person read as well as on the ancestry read. A person
      // read that throws leaves its ancestry answer unread, so start each case clean.
      ancestryQueue = { items: [] };
      mockPersonRead(status);
      mockStatus(status);
      await expect(
        personAncestorsTool({ personId: "LZJW-C31" }, LOCAL),
      ).rejects.toThrow(re);
    }
  });

  // 17
  it("surfaces the upstream 400 errors[0].message", async () => {
    mockStatus(400, undefined, {
      errors: [
        {
          code: 400,
          message: "readAncestry.generations: must be less than or equal to 8",
        },
      ],
    });
    await expect(
      personAncestorsTool({ personId: "LZJW-C31", generations: 8 }, LOCAL),
    ).rejects.toThrow(/must be less than or equal to 8/);
  });

  // ─── #2747 endpoint closure ────────────────────────────────────────────────
  // Measured on live data 2026-09-23: 11 of 27 emitted relationships on
  // LZJW-C31 named a spouse absent from persons[] (13 of 28 with
  // --descendants). Each would fail the project_create write outright, which
  // refuses the ENTIRE project rather than the edge.

  // Row 1 — the measured shape: an absolute-URL Couple naming an absent person.
  it("(#2747) drops a Couple whose endpoint is not a returned person, and says so", async () => {
    mockOk({
      ...leanResponse(),
      relationships: [
        {
          id: "REL-GHOST",
          type: G + "Couple",
          person1: { resource: "https://api.familysearch.org/platform/tree/persons/9VMF-H1F" },
          person2: { resource: "https://api.familysearch.org/platform/tree/persons/GHOST-999" },
        },
      ],
    });
    const r = await personAncestorsTool({ personId: "LZJW-C31", marriageDetails: true }, LOCAL);
    expect(r.relationships).toEqual([]);
    expect(r.notes?.[0]).toMatch(/Dropped 1 relationship\(s\)/);
    expect(r.notes?.[0]).toMatch(/1 Couple/);
    expect(r.notes?.[0]).not.toMatch(/project_create/);
  });

  // Row 2 — a bare id absent from persons[] entirely.
  it("(#2747) drops a Couple whose bare endpoint is absent from persons[]", async () => {
    mockOk({
      ...leanResponse(),
      relationships: [
        {
          id: "REL-BARE",
          type: G + "Couple",
          person1: { resource: "#9VMF-H1F" },
          person2: { resource: "#NOBODY-1" },
        },
      ],
    });
    const r = await personAncestorsTool({ personId: "LZJW-C31", marriageDetails: true }, LOCAL);
    expect(r.relationships).toEqual([]);
    expect(r.notes).toBeDefined();
  });

  // Row 3 — the path the card was filed for: the person is IN the raw response
  // but the ascendancy filter removed them, so checking rawPersons would have
  // wrongly kept this edge.
  it("(#2747) drops an edge whose person the ascendancy filter removed", async () => {
    const body = leanResponse();
    // A person with no ascendancyNumber: present in body.persons, filtered out
    // of the emitted persons[].
    body.persons!.push({ id: "NOASC-1", display: {} } as never);
    mockOk({
      ...body,
      relationships: [
        {
          id: "REL-FILTERED",
          type: G + "Couple",
          person1: { resource: "#9VMF-H1F" },
          person2: { resource: "#NOASC-1" },
        },
      ],
    });
    const r = await personAncestorsTool({ personId: "LZJW-C31", marriageDetails: true }, LOCAL);
    expect(r.persons.some((p) => p.id === "NOASC-1")).toBe(false);
    expect(r.relationships).toEqual([]);
    expect(r.notes).toBeDefined();
  });

  // Row 4 — the ACCEPT side for the parent/child baring. Defensive: no probed
  // ancestry response carries a ParentChild (all Couple, measured 2026-09-23),
  // so this guards a shape the endpoint is not known to return. Without baring
  // parent/child, the absolute URL would not match the bare id and this edge
  // would be dropped even though its person IS returned.
  it("(#2747) keeps a ParentChild whose absolute-URL endpoint IS a returned person", async () => {
    mockOk({
      ...leanResponse(),
      relationships: [
        {
          id: "REL-PC",
          type: G + "ParentChild",
          person1: { resource: "https://api.familysearch.org/platform/tree/persons/9VMF-H1F" },
          person2: { resource: "https://api.familysearch.org/platform/tree/persons/KN6W-CSY" },
        },
      ],
    });
    const r = await personAncestorsTool({ personId: "LZJW-C31", marriageDetails: true }, LOCAL);
    expect(r.relationships?.length).toBe(1);
    expect(r.relationships![0].parent).toBe("9VMF-H1F");
    expect(r.relationships![0].child).toBe("KN6W-CSY");
    expect(r).not.toHaveProperty("notes");
  });

});

// ─── Against the fake FamilySearch: the session's current tree ─────────────

describe("person_ancestors and the session's current tree", () => {
  const TREE = "9NMM-TREE";
  const people = () =>
    createFakeFamilySearch({
      groups: [{ id: "9MMN-GRP", name: "AI Research", treeIds: [TREE] }],
      persons: [
        {
          id: "KFT-ROOT",
          tree: FAMILY_TREE,
          gender: "Male",
          names: [{ id: "n1", given: "Root", surname: "Person", preferred: true }],
          facts: [
            { id: "f1", type: "Birth", date: "3 Feb 1801", place: "Boston, Massachusetts" },
            { id: "f2", type: "Death", date: "1870" },
          ],
        },
        {
          id: "KFT-DAD1",
          tree: FAMILY_TREE,
          gender: "Male",
          names: [{ id: "n2", given: "Dad", surname: "Person", preferred: true }],
          facts: [{ id: "f3", type: "Birth", date: "1770" }],
        },
        {
          id: "PJPP-SAVE",
          tree: TREE,
          gender: "Male",
          familyTreeId: "KFT-ROOT",
          names: [{ id: "n3", given: "Root", surname: "Person", preferred: true }],
          facts: [{ id: "f4", type: "Birth", date: "1801" }],
        },
      ],
      caprs: [{ id: "CAPR-1", child: "KFT-ROOT", parent1: "KFT-DAD1" }],
    });

  it("given a user-tree person's id, sends no ancestry read and names user_tree_read", async () => {
    const fake = people();
    mockFetch.mockImplementation(fake.fetch);
    await expect(personAncestorsTool({ personId: "PJPP-SAVE", personDetails: true }, LOCAL)).rejects.toThrow(
      /user_tree_read/,
    );
    expect(fake.sent("/platform/tree/ancestry")).toEqual([]);
    expect(fake.posts()).toEqual([]);
  });

  it("given a Family Tree person's id while the AI Research tree is selected, selects Family Tree, returns their facts and leaves Family Tree selected", async () => {
    const fake = people();
    fake.state.current = TREE;
    mockFetch.mockImplementation(fake.fetch);
    const r = await personAncestorsTool({ personId: "KFT-ROOT", personDetails: true }, LOCAL);
    const root = r.persons.find((p) => p.id === "KFT-ROOT");
    expect(root?.facts?.map((f) => f.type)).toEqual(["Birth", "Death"]);
    expect(r.persons.find((p) => p.id === "KFT-DAD1")?.facts?.map((f) => f.type)).toEqual(["Birth"]);
    const ancestry = fake.sent("/platform/tree/ancestry");
    expect(ancestry.map((x) => x.current)).toEqual([FAMILY_TREE]);
    const session = fake.sent(SESSION_TREE_URL);
    expect(session.map((x) => x.method)).toEqual(["POST"]);
    expect(fake.state.current).toBe(FAMILY_TREE);
  });
});
