import { LOCAL } from "../../src/auth/principal.js";
import { connectorPrincipal } from "../../src/auth/principal.js";
import { connectorReauthMessage } from "../../src/auth/config.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

// Spy on the real fsFetch so a test can read the timeout and retry budget it was given.
vi.mock("../../src/utils/fs-fetch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/fs-fetch.js")>();
  return { ...actual, fsFetch: vi.fn(actual.fsFetch) };
});

import {
  personRecordMatches,
  recordPersonMatches,
  personPersonMatches,
  recordRecordMatches,
} from "../../src/tools/match-by-id.js";
import { TOOL_RESULT_CHAR_BUDGET } from "../../src/constants.js";
import { rejectUnknownArgs } from "../../src/utils/unknown-args.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { fsFetch } from "../../src/utils/fs-fetch.js";
import { socketFetchFailure } from "../helpers/fetch-failed.js";

const mockedGetValidToken = vi.mocked(getValidToken);
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const EMPTY_BODY = { entries: [], results: 0, title: "x", updated: "2025-01-01T00:00:00Z" };

function mockJson(body: unknown, status = 200): void {
  mockFetch.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
    headers: new Headers({ "content-type": "application/json" }),
  });
}

const ACCEPTED_URI = "http://familysearch.org/v1/Accepted";

/**
 * Answers the two match requests a call asking for `accepted` beside another
 * status sends (#5331): each gets the rows of `body` whose status its own URL
 * asks for, and its share of `results`. A body with no `entries` (an error
 * shape, a not-found answer) goes to both unchanged.
 */
function mockMatchFeed(body: Record<string, any>, status = 200): void {
  for (let i = 0; i < 2; i++) {
    mockFetch.mockImplementationOnce(async (input: string | URL) => {
      const asked = new URL(String(input)).searchParams.getAll("status");
      let answer = body;
      if (Array.isArray(body.entries)) {
        const acceptedOnly = asked.length === 1 && asked[0] === "accepted";
        const isAccepted = (e: any) => e?.matchInfo?.[0]?.status === ACCEPTED_URI;
        const entries = body.entries.filter((e: any) => (acceptedOnly ? isAccepted(e) : !isAccepted(e)));
        const acceptedCount = body.entries.filter(isAccepted).length;
        answer = {
          ...body,
          entries,
          ...(body.results === undefined
            ? {}
            : { results: acceptedOnly ? acceptedCount : body.results - acceptedCount }),
        };
      }
      return {
        ok: status >= 200 && status < 300,
        status,
        statusText: "",
        text: () => Promise.resolve(JSON.stringify(answer)),
        json: () => Promise.resolve(answer),
        headers: new Headers({ "content-type": "application/json" }),
      };
    });
  }
}

/** The match-service URLs a call sent, accepted-only first. */
function matchUrls(): URL[] {
  return mockFetch.mock.calls
    .map(([u]) => new URL(String(u)))
    .filter((u) => u.host === "sg30p0.familysearch.org")
    .sort((a, b) => Number(b.searchParams.getAll("status").join() === "accepted") - Number(a.searchParams.getAll("status").join() === "accepted"));
}

beforeEach(() => {
  mockFetch.mockReset();
  mockedGetValidToken.mockReset();
  mockedGetValidToken.mockResolvedValue("test-token");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("URL construction", () => {
  it("person_record_matches builds the right URLs: accepted on their own, then the rest", async () => {
    mockMatchFeed(EMPTY_BODY);
    await personRecordMatches({ id: "KNDX-MKG" }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const [accepted, rest] = matchUrls();
    for (const url of [accepted, rest]) {
      expect(url.host).toBe("sg30p0.familysearch.org");
      expect(url.pathname).toBe("/search/match/resolutions/match/matches");
      expect(url.searchParams.get("collection")).toBe("records");
      expect(url.searchParams.get("id")).toBe("ark:/61903/4:1:KNDX-MKG");
      expect(url.searchParams.get("minConfidence")).toBe("1");
      expect(url.searchParams.get("includeSummary")).toBe("false");
      expect(url.searchParams.has("includeFlags")).toBe(false);
    }
    expect(accepted.searchParams.getAll("status")).toEqual(["accepted"]);
    expect(accepted.searchParams.get("count")).toBe("50");
    expect(rest.searchParams.getAll("status")).toEqual(["pending", "rejected"]);
    expect(rest.searchParams.get("count")).toBe("20");
  });

  it("record_record_matches: collection=records, ark prefix 1:1:", async () => {
    mockMatchFeed(EMPTY_BODY);
    await recordRecordMatches({ id: "QPTX-TMQ2" }, LOCAL);
    const urls = matchUrls();
    expect(urls.map((u) => u.searchParams.getAll("status"))).toEqual([["accepted"], ["pending", "rejected"]]);
    for (const url of urls) {
      expect(url.searchParams.get("collection")).toBe("records");
      expect(url.searchParams.get("id")).toBe("ark:/61903/1:1:QPTX-TMQ2");
      expect(url.searchParams.get("minConfidence")).toBe("2");
    }
  });

  it("sends Authorization, Accept, and User-Agent headers", async () => {
    mockMatchFeed(EMPTY_BODY);
    await personRecordMatches({ id: "KNDX-MKG" }, LOCAL);
    const [, init] = mockFetch.mock.calls[0];
    const hdrs = new Headers(init.headers as HeadersInit);
    expect(hdrs.get("Authorization")).toBe("Bearer test-token");
    expect(hdrs.get("Accept")).toBe("application/json");
    expect(typeof hdrs.get("User-Agent")).toBe("string");
    expect((hdrs.get("User-Agent") as string).length).toBeGreaterThan(10);
  });
});

describe("Input validation", () => {
  it("rejects empty id", async () => {
    await expect(personRecordMatches({ id: "" }, LOCAL)).rejects.toThrow(/non-empty id/);
  });

  it("rejects whitespace-only id", async () => {
    await expect(personRecordMatches({ id: "   " }, LOCAL)).rejects.toThrow(/non-empty id/);
  });

  it("person_record_matches rejects a 1:1: ARK with sibling hint", async () => {
    await expect(
      personRecordMatches({ id: "ark:/61903/1:1:QPTX-TMQ2" }, LOCAL),
    ).rejects.toThrow(/record_record_matches/);
  });

  it("record_person_matches rejects a 4:1: ARK with sibling hint", async () => {
    await expect(
      recordPersonMatches({ id: "ark:/61903/4:1:KNDX-MKG" }, LOCAL),
    ).rejects.toThrow(/person_person_matches/);
  });

  it("person_person_matches rejects a 1:1: ARK with sibling hint", async () => {
    await expect(
      personPersonMatches({ id: "ark:/61903/1:1:QPTX-TMQ2" }, LOCAL),
    ).rejects.toThrow(/record_person_matches/);
  });

  // record_read reads a 1:2: record ARK (#5332); this tool must not. Its query
  // is a persona, and a 1:2: suffix names an unrelated one (#2061). normalizeId's
  // prefix check refuses it before fetchRecordBody's own guard is reached.
  it("record_person_matches refuses a 1:2: record ARK without fetching", async () => {
    await expect(
      recordPersonMatches({ id: "ark:/61903/1:2:M8GR-TJY" }, LOCAL),
    ).rejects.toThrow(/1:1:/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("record_record_matches rejects a 4:1: ARK with sibling hint", async () => {
    await expect(
      recordRecordMatches({ id: "ark:/61903/4:1:KNDX-MKG" }, LOCAL),
    ).rejects.toThrow(/person_record_matches/);
  });

  it("rejects unrecognized id shape", async () => {
    await expect(personRecordMatches({ id: "not a pid" }, LOCAL)).rejects.toThrow(/Unrecognized id/);
  });

  // The id arrives in whatever spelling the caller happens to hold: a plain
  // PID, a canonical ARK, a bare type-prefixed id off a sidecar, or a URL
  // copied off a FamilySearch page. Only the first two used to be accepted.
  it.each([
    ["plain PID", "QPTX-TMQ2"],
    ["canonical ARK", "ark:/61903/1:1:QPTX-TMQ2"],
    ["bare type-prefixed id", "1:1:QPTX-TMQ2"],
    ["resolver URL", "https://familysearch.org/ark:/61903/1:1:QPTX-TMQ2"],
    ["resolver URL with www.", "https://www.familysearch.org/ark:/61903/1:1:QPTX-TMQ2"],
    ["http resolver URL", "http://www.familysearch.org/ark:/61903/1:1:QPTX-TMQ2"],
    ["surrounding whitespace", "  ark:/61903/1:1:QPTX-TMQ2  "],
  ])("accepts a record persona id as a %s", async (_label, id) => {
    mockMatchFeed(EMPTY_BODY);
    await recordRecordMatches({ id }, LOCAL);
    // Every spelling must reach the SAME upstream id — the point of the
    // normalization is that the caller's spelling stops being observable.
    const url = new URL(mockFetch.mock.calls[0][0]);
    expect(url.searchParams.get("id")).toBe("ark:/61903/1:1:QPTX-TMQ2");
  });

  it("still rejects the results sidecar's internal persona id", async () => {
    // `p_293161675629` is the shape that produced every `Unrecognized id`
    // failure in the corpus. Accepting it would be wrong, not lenient:
    // FamilySearch validates the PID's check character and answers 400 for an
    // id it did not assign, so this must fail here rather than one hop later.
    await expect(
      recordPersonMatches({ id: "p_293161675629" }, LOCAL),
    ).rejects.toThrow(/Unrecognized id/);
  });

  it("throws when the response carries a not-found link", async () => {
    // An id the service cannot resolve answers 200 with an empty `entries` —
    // identical to a genuine zero except for this link. Reporting it as
    // "no matches" would turn a bad id into a research finding.
    mockMatchFeed({
      entries: [],
      results: 0,
      title: "Matches for ark:/61903/1:1:ZZZZ-ZZZZ",
      updated: "1970-01-01T00:00:00.001Z",
      links: {
        "not-found": { href: "https://familysearch.org/ark:/61903/1:1:ZZZZ-ZZZZ" },
        "target-system": { href: "hr" },
        self: { href: "/match-ws/match/matches" },
      },
    });
    await expect(
      recordRecordMatches({ id: "ZZZZ-ZZZZ" }, LOCAL),
    ).rejects.toThrow(/no record persona at ark:\/61903\/1:1:ZZZZ-ZZZZ/);
  });

  it("record_record_matches keeps the throw, and names the record persona, with no existence check", async () => {
    mockMatchFeed(NOT_FOUND_BODY);
    const err = await recordRecordMatches({ id: "ZZZZ-ZZZZ" }, LOCAL).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain("has no record persona at");
    expect(err?.message).not.toContain("sidecar");
    // The record-persona side has no existence check: only the two match requests.
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(matchUrls()).toHaveLength(2);
  });
});

// Issue #4691: a real tree person the matcher holds no entry for carries the
// same `not-found` link as a mistyped id, and the possible-duplicates feed
// answers 204 for a merged or unknown person as it does for one with no
// duplicates. So both tree-person tools ask the tree-persons endpoint before
// reporting zero matches. Every case mocks BOTH fetches: the empty match answer
// first, then the status-only existence GET.
const NOT_FOUND_BODY = {
  entries: [],
  results: 0,
  title: "Matches for ark:/61903/4:1:KHZQ-SJY",
  updated: "1970-01-01T00:00:00.001Z",
  links: { "not-found": { href: "x" } },
};

function mockTreeStatus(status: number, headers: Record<string, string> = {}): void {
  mockFetch.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    text: () => Promise.resolve(""),
    json: () => Promise.resolve({}),
    headers: new Headers(headers),
  });
}

describe.each([
  ["person_record_matches", personRecordMatches, () => mockMatchFeed(NOT_FOUND_BODY)],
  ["person_person_matches", personPersonMatches, () => mockTreeStatus(204)],
] as const)("%s: an empty answer for a tree person", (_tool, fn, mockEmptyAnswer) => {
  it.each([
    [200, "found"],
    [204, "living"],
    [403, "restricted"],
  ])("a person the tree answers %i for exists: zero matches and no error", async (status) => {
    mockEmptyAnswer();
    mockTreeStatus(status);
    const r = await fn({ id: "KHZQ-SJY" }, LOCAL);
    expect(r.resultCount).toBe(0);
    expect(r.returned).toBe(0);
    expect(r.matches).toEqual([]);
    expect(r.queryArk).toBe("ark:/61903/4:1:KHZQ-SJY");
    expect(r).not.toHaveProperty("note");
    const [url, init] = mockFetch.mock.calls.at(-1)!;
    expect(String(url)).toBe("https://api.familysearch.org/platform/tree/persons/KHZQ-SJY");
    expect(init.redirect).toBe("manual");
  });

  it("names the survivor when the person was merged (301)", async () => {
    mockEmptyAnswer();
    mockTreeStatus(301, {
      location: "https://api.familysearch.org/platform/tree/persons/KW66-5VV",
    });
    await expect(fn({ id: "KD96-TV5" }, LOCAL)).rejects.toThrow(
      /merged KD96-TV5 into KW66-5VV\. Retry with KW66-5VV/,
    );
  });

  it("says the survivor is unknown when the tree answers 301 with no Location", async () => {
    mockEmptyAnswer();
    mockTreeStatus(301);
    await expect(fn({ id: "KD96-TV5" }, LOCAL)).rejects.toThrow(/merged KD96-TV5 into another person/);
  });

  it.each([404, 410])("keeps today's no-such-person error on %i", async (status) => {
    mockEmptyAnswer();
    mockTreeStatus(status);
    const err = await fn({ id: "ZZZZ-ZZZ" }, LOCAL).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain("FamilySearch has no tree person at ark:/61903/4:1:ZZZZ-ZZZ");
    expect(err?.message).toContain('NOT "no matches found"');
  });

  it("gives the sign-in message on 401", async () => {
    mockEmptyAnswer();
    mockTreeStatus(401);
    await expect(fn({ id: "KHZQ-SJY" }, LOCAL)).rejects.toThrow(/login|sign/i);
  });

  it("never reports no-such-person or zero matches when the check answers a status it cannot read (400)", async () => {
    mockEmptyAnswer();
    mockTreeStatus(400);
    const err = await fn({ id: "KHZQ-SJY" }, LOCAL).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/Could not confirm whether KHZQ-SJY exists/);
    expect(err?.message).toMatch(/unknown, not zero/);
    expect(err?.message).not.toMatch(/has no tree person/);
  });
});

describe("person_record_matches: the existence check runs only on a not-found link", () => {
  it("never reports no-such-person or zero matches when the check is unavailable (503)", async () => {
    mockMatchFeed(NOT_FOUND_BODY);
    // A 503 is retried; a one-millisecond budget lets the first answer stand.
    mockFetch.mockResolvedValue({
      ok: false,
      status: 503,
      statusText: "",
      text: () => Promise.resolve(""),
      json: () => Promise.resolve({}),
      headers: new Headers(),
    });
    const err = await personRecordMatches({ id: "KHZQ-SJY" }, LOCAL, { timeoutMs: 1000, budgetMs: 1 }).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/Could not confirm whether KHZQ-SJY exists/);
    expect(err?.message).toMatch(/unknown, not zero/);
    expect(err?.message).not.toMatch(/has no tree person/);
  });

  it("makes no existence check when the match answer carries no not-found link", async () => {
    mockMatchFeed(EMPTY_BODY);
    const r = await personRecordMatches({ id: "KHZQ-SJY" }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(matchUrls()).toHaveLength(2);
    expect(r).not.toHaveProperty("note");
  });
});

describe("person_record_matches: the existence check spends what the match request left of the window", () => {
  it("gives the existence check no more time than the match requests had", async () => {
    mockMatchFeed(NOT_FOUND_BODY);
    mockTreeStatus(200);
    vi.mocked(fsFetch).mockClear();
    await personRecordMatches({ id: "KHZQ-SJY" }, LOCAL, { timeoutMs: 4321, budgetMs: 8765 });
    const calls = vi.mocked(fsFetch).mock.calls;
    expect(calls).toHaveLength(3);
    for (const match of calls.slice(0, 2)) {
      expect(match[3]).toBe(4321);
      expect(match[4]).toEqual({ budgetMs: 8765 });
    }
    expect(calls[2][3]).toBeGreaterThan(0);
    expect(calls[2][3]).toBeLessThanOrEqual(4321);
    expect((calls[2][4] as { budgetMs: number }).budgetMs).toBeGreaterThan(0);
    expect((calls[2][4] as { budgetMs: number }).budgetMs).toBeLessThanOrEqual(8765);
  });

  it("subtracts the time the match request took", async () => {
    let clock = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    // The two match requests run side by side; the slower takes 1.5 s.
    mockFetch.mockImplementationOnce(async () => ({
      ok: true,
      status: 200,
      statusText: "",
      text: () => Promise.resolve(JSON.stringify(NOT_FOUND_BODY)),
      json: () => Promise.resolve(NOT_FOUND_BODY),
      headers: new Headers({ "content-type": "application/json" }),
    }));
    mockFetch.mockImplementationOnce(async () => {
      clock += 1500;
      return {
        ok: true,
        status: 200,
        statusText: "",
        text: () => Promise.resolve(JSON.stringify(NOT_FOUND_BODY)),
        json: () => Promise.resolve(NOT_FOUND_BODY),
        headers: new Headers({ "content-type": "application/json" }),
      };
    });
    mockTreeStatus(200);
    vi.mocked(fsFetch).mockClear();
    await personRecordMatches({ id: "KHZQ-SJY" }, LOCAL, { timeoutMs: 4000, budgetMs: 6000 });
    const calls = vi.mocked(fsFetch).mock.calls;
    expect(calls[2][3]).toBe(2500);
    expect(calls[2][4]).toEqual({ budgetMs: 4500 });
  });

  it("makes no second fetch, and says the matches are unknown, when the match request used the whole window", async () => {
    let clock = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    mockFetch.mockImplementationOnce(async () => ({
      ok: true,
      status: 200,
      statusText: "",
      text: () => Promise.resolve(JSON.stringify(NOT_FOUND_BODY)),
      json: () => Promise.resolve(NOT_FOUND_BODY),
      headers: new Headers({ "content-type": "application/json" }),
    }));
    mockFetch.mockImplementationOnce(async () => {
      clock += 10_000;
      return {
        ok: true,
        status: 200,
        statusText: "",
        text: () => Promise.resolve(JSON.stringify(NOT_FOUND_BODY)),
        json: () => Promise.resolve(NOT_FOUND_BODY),
        headers: new Headers({ "content-type": "application/json" }),
      };
    });
    const err = await personRecordMatches({ id: "KHZQ-SJY" }, LOCAL, { timeoutMs: 4000, budgetMs: 4000 }).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/Could not confirm whether KHZQ-SJY exists/);
    expect(err?.message).toMatch(/unknown, not zero/);
    expect(err?.message).not.toMatch(/has no tree person/);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(matchUrls()).toHaveLength(2);
  });
});

describe("match-by-id (continued)", () => {
  it("does NOT throw on a genuine zero — same empty body, no not-found link", async () => {
    // The other direction, and the one that decides whether this gate is
    // usable: a persona that really has no matches must still return 0, not an
    // error. The two bodies differ ONLY in `links`.
    mockMatchFeed({
      entries: [],
      results: 0,
      title: "Matches for ark:/61903/1:1:QPTX-TMQ2",
      updated: "2025-03-11T17:10:44.970Z",
      links: { self: { href: "/match-ws/match/matches" } },
    });
    const result = await recordRecordMatches({ id: "QPTX-TMQ2" }, LOCAL);
    expect(result.resultCount).toBe(0);
    expect(result.matches).toEqual([]);
  });

  it("still rejects a sibling-collection ARK given in URL form", async () => {
    // Widening the accepted spellings must not widen the accepted COLLECTION —
    // a 4:1: tree ARK handed to a record tool keeps its sibling-tool hint.
    await expect(
      recordPersonMatches({ id: "https://www.familysearch.org/ark:/61903/4:1:KNDX-MKG" }, LOCAL),
    ).rejects.toThrow(/person_person_matches/);
  });

  it("rejects out-of-range minConfidence", async () => {
    await expect(personRecordMatches({ id: "KNDX-MKG", minConfidence: 0 }, LOCAL)).rejects.toThrow(/minConfidence/);
    await expect(personRecordMatches({ id: "KNDX-MKG", minConfidence: 6 }, LOCAL)).rejects.toThrow(/minConfidence/);
  });

  it("rejects out-of-range count", async () => {
    await expect(personRecordMatches({ id: "KNDX-MKG", count: 0 }, LOCAL)).rejects.toThrow(/count/);
    await expect(personRecordMatches({ id: "KNDX-MKG", count: 51 }, LOCAL)).rejects.toThrow(/count/);
  });

  it("rejects unknown status value", async () => {
    await expect(
      // @ts-expect-error testing runtime guard
      personRecordMatches({ id: "KNDX-MKG", status: ["nope"] }, LOCAL),
    ).rejects.toThrow(/Unknown status/);
  });

  it("rejects empty status array", async () => {
    await expect(
      personRecordMatches({ id: "KNDX-MKG", status: [] }, LOCAL),
    ).rejects.toThrow(/non-empty array/);
  });

  it("accepts a full https:// ARK with the right prefix", async () => {
    mockMatchFeed(EMPTY_BODY);
    await personRecordMatches({ id: "https://familysearch.org/ark:/61903/4:1:KNDX-MKG" }, LOCAL);
    const url = new URL(mockFetch.mock.calls[0][0]);
    expect(url.searchParams.get("id")).toBe("ark:/61903/4:1:KNDX-MKG");
  });

  it("custom status array is dedup'd, and accepted is asked for on its own", async () => {
    mockMatchFeed(EMPTY_BODY);
    await personRecordMatches({ id: "KNDX-MKG", status: ["accepted", "accepted", "pending"] }, LOCAL);
    expect(matchUrls().map((u) => u.searchParams.getAll("status"))).toEqual([["accepted"], ["pending"]]);
  });

  it("custom count bounds the other statuses, and minConfidence goes to both requests", async () => {
    mockMatchFeed(EMPTY_BODY);
    await personRecordMatches({ id: "KNDX-MKG", count: 7, minConfidence: 4 }, LOCAL);
    const [accepted, rest] = matchUrls();
    expect(accepted.searchParams.get("count")).toBe("50");
    expect(rest.searchParams.get("count")).toBe("7");
    expect(accepted.searchParams.get("minConfidence")).toBe("4");
    expect(rest.searchParams.get("minConfidence")).toBe("4");
  });

  it("includeSummary=true is sent as the string 'true'", async () => {
    mockMatchFeed(EMPTY_BODY);
    await personRecordMatches({ id: "KNDX-MKG", includeSummary: true }, LOCAL);
    expect(matchUrls().map((u) => u.searchParams.get("includeSummary"))).toEqual(["true", "true"]);
  });

  it("never sends includeFlags", async () => {
    mockJson(EMPTY_BODY);
    await personRecordMatches({ id: "KNDX-MKG", includeSummary: true, minConfidence: 5, count: 50, status: ["accepted"] }, LOCAL);
    const url = new URL(mockFetch.mock.calls[0][0]);
    expect(url.searchParams.has("includeFlags")).toBe(false);
  });
});

describe("Response parsing", () => {
  const KNDX_RESPONSE = {
    title: "Matches for ark:/61903/4:1:KNDX-MKG",
    results: 1,
    updated: "2025-09-11T16:56:42.040Z",
    entries: [
      {
        confidence: 5,
        id: "https://familysearch.org/ark:/61903/1:1:QPZP-Y6G4",
        published: "2024-09-19T20:07:47.508Z",
        score: 0.97402465,
        title: "BillionGraves Index",
        matchInfo: [
          {
            collection: "https://familysearch.org/platform/collections/records",
            status: "http://familysearch.org/v1/Accepted",
          },
        ],
        content: { gedcomx: { sourceDescriptions: [{ titles: [{ value: "BillionGraves Index" }] }] } },
      },
    ],
  };

  it("maps the happy-path response", async () => {
    mockMatchFeed(KNDX_RESPONSE);
    const result = await personRecordMatches({ id: "KNDX-MKG" }, LOCAL);
    expect(result.queryArk).toBe("ark:/61903/4:1:KNDX-MKG");
    expect(result.resultCount).toBe(1);
    expect(result.returned).toBe(1);
    expect(result.title).toBe("Matches for ark:/61903/4:1:KNDX-MKG");
    expect(result.updated).toBe("2025-09-11T16:56:42.040Z");
    expect(result.matches).toHaveLength(1);
    const m = result.matches[0];
    expect(m.ark).toBe("ark:/61903/1:1:QPZP-Y6G4");
    expect(m.pid).toBe("QPZP-Y6G4");
    expect(m.arkType).toBe("1:1:");
    expect(m.confidence).toBe(5);
    expect(m.score).toBeCloseTo(0.974, 3);
    expect(m.title).toBe("BillionGraves Index");
    expect(m.status).toBe("accepted");
    expect(m.collection).toBe("https://familysearch.org/platform/collections/records");
    expect(m.published).toBe("2024-09-19T20:07:47.508Z");
    expect(m.summary).toBeDefined();
    expect(result).not.toHaveProperty("summariesOmitted");
  });

  it("passes a per-read time window to the request", async () => {
    mockMatchFeed(KNDX_RESPONSE);
    await personRecordMatches({ id: "KNDX-MKG" }, LOCAL, { timeoutMs: 12_345, budgetMs: 6_000 });
    const call = vi.mocked(fsFetch).mock.calls.at(-1)!;
    expect(call[3]).toBe(12_345);
    expect(call[4]).toEqual({ budgetMs: 6_000 });
  });

  it("leaves summaries off the weakest matches when the answer would pass the size budget", async () => {
    mockMatchFeed({
      ...KNDX_RESPONSE,
      results: 30,
      entries: Array.from({ length: 30 }, (_, i) => ({
        ...KNDX_RESPONSE.entries[0],
        id: `https://familysearch.org/ark:/61903/1:1:QPZP-Y${String(i).padStart(3, "0")}`,
        score: 0.97 - i / 1000,
        content: { gedcomx: { sourceDescriptions: [{ titles: [{ value: "x".repeat(2000) }] }] } },
      })),
    });
    const r = await personRecordMatches({ id: "KNDX-MKG", includeSummary: true, count: 50 }, LOCAL);
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
    expect(r.resultCount).toBe(30);
    expect(r.matches.map((m) => m.pid)).toEqual(
      Array.from({ length: 30 }, (_, i) => `QPZP-Y${String(i).padStart(3, "0")}`),
    );
    const kept = r.matches.filter((m) => m.summary !== undefined).length;
    expect(kept).toBeGreaterThan(0);
    expect(r.matches.slice(0, kept).every((m) => m.summary !== undefined)).toBe(true);
    expect(r.summariesOmitted).toBe(30 - kept);
  });

  it("omits summary when content.gedcomx is missing", async () => {
    const body = JSON.parse(JSON.stringify(KNDX_RESPONSE));
    delete body.entries[0].content;
    mockMatchFeed(body);
    const result = await personRecordMatches({ id: "KNDX-MKG" }, LOCAL);
    expect(result.matches[0].summary).toBeUndefined();
  });

  it("maps status URIs to lowercase across all three statuses", async () => {
    const body = {
      title: "x",
      results: 3,
      updated: "t",
      entries: [
        { id: "https://familysearch.org/ark:/61903/1:1:A1A1-A1A", confidence: 5, score: 0.5,
          matchInfo: [{ status: "http://familysearch.org/v1/Pending", collection: "c" }] },
        { id: "https://familysearch.org/ark:/61903/1:1:B2B2-B2B", confidence: 4, score: 0.4,
          matchInfo: [{ status: "http://familysearch.org/v1/Rejected", collection: "c" }] },
        { id: "https://familysearch.org/ark:/61903/1:1:C3C3-C3C", confidence: 3, score: 0.3,
          matchInfo: [{ status: "http://familysearch.org/v1/Accepted", collection: "c" }] },
      ],
    };
    mockMatchFeed(body);
    const result = await personRecordMatches({ id: "KNDX-MKG" }, LOCAL);
    // Accepted matches come first: they are read on their own (#5331).
    expect(result.matches.map((m) => m.status)).toEqual(["accepted", "pending", "rejected"]);
  });

  it("drops entries with unknown status URI or malformed ARK", async () => {
    const body = {
      title: "x",
      results: 3,
      updated: "t",
      entries: [
        { id: "https://familysearch.org/ark:/61903/1:1:GOOD-PID", confidence: 5, score: 0.5,
          matchInfo: [{ status: "http://familysearch.org/v1/Accepted", collection: "c" }] },
        { id: "no-ark-here", confidence: 5, score: 0.5,
          matchInfo: [{ status: "http://familysearch.org/v1/Accepted", collection: "c" }] },
        { id: "https://familysearch.org/ark:/61903/1:1:BAD-STATUS", confidence: 5, score: 0.5,
          matchInfo: [{ status: "http://example.com/Unknown", collection: "c" }] },
      ],
    };
    mockMatchFeed(body);
    const result = await personRecordMatches({ id: "KNDX-MKG" }, LOCAL);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].pid).toBe("GOOD-PID");
  });

  it("falls back to entries.length when body.results is missing", async () => {
    const body = {
      title: "x",
      updated: "t",
      entries: [
        { id: "https://familysearch.org/ark:/61903/1:1:GOOD-PID", confidence: 5, score: 0.5,
          matchInfo: [{ status: "http://familysearch.org/v1/Accepted", collection: "c" }] },
      ],
    };
    mockMatchFeed(body);
    const result = await personRecordMatches({ id: "KNDX-MKG" }, LOCAL);
    expect(result.resultCount).toBe(1);
  });
});

describe("person_record_matches returns a pending match only at confidence 4 or 5", () => {
  const entry = (pid: string, confidence: number, status: "Accepted" | "Pending" | "Rejected") => ({
    id: `https://familysearch.org/ark:/61903/1:1:${pid}`,
    confidence,
    score: confidence / 10,
    matchInfo: [{ status: `http://familysearch.org/v1/${status}`, collection: "c" }],
  });
  const MIXED = {
    title: "x",
    results: 7,
    updated: "t",
    entries: [
      entry("ACC1-AAA", 1, "Accepted"),
      entry("ACC3-AAA", 3, "Accepted"),
      entry("REJ2-AAA", 2, "Rejected"),
      entry("PEN1-AAA", 1, "Pending"),
      entry("PEN3-AAA", 3, "Pending"),
      entry("PEN4-AAA", 4, "Pending"),
      entry("PEN5-AAA", 5, "Pending"),
    ],
  };
  const pids = (r: { matches: { pid: string }[] }) => r.matches.map((m) => m.pid);

  it("leaves out pending matches under 4 and keeps every accepted and rejected one", async () => {
    mockMatchFeed(MIXED);
    const result = await personRecordMatches({ id: "KNDX-MKG" }, LOCAL);
    expect(pids(result)).toEqual(["ACC1-AAA", "ACC3-AAA", "REJ2-AAA", "PEN4-AAA", "PEN5-AAA"]);
    expect(result.returned).toBe(5);
    expect(result.resultCount).toBe(5);
    expect(matchUrls().map((u) => u.searchParams.get("minConfidence"))).toEqual(["1", "1"]);
  });

  it("holds the floor when the caller asks for confidence 1, 2 or 3", async () => {
    for (const minConfidence of [1, 2, 3]) {
      mockMatchFeed(MIXED);
      const result = await personRecordMatches({ id: "KNDX-MKG", minConfidence }, LOCAL);
      expect(pids(result)).not.toContain("PEN1-AAA");
      expect(pids(result)).not.toContain("PEN3-AAA");
      expect(pids(result)).toContain("PEN4-AAA");
    }
  });

  it("asks FamilySearch for 4 and up when only pending matches are wanted", async () => {
    mockJson({ ...MIXED, results: 2, entries: [entry("PEN4-AAA", 4, "Pending"), entry("PEN5-AAA", 5, "Pending")] });
    const result = await personRecordMatches({ id: "KNDX-MKG", status: ["pending"], minConfidence: 1 }, LOCAL);
    expect(new URL(mockFetch.mock.calls[0][0]).searchParams.get("minConfidence")).toBe("4");
    expect(pids(result)).toEqual(["PEN4-AAA", "PEN5-AAA"]);
    expect(result.resultCount).toBe(2);
  });

  it("keeps a caller's higher floor", async () => {
    mockJson(EMPTY_BODY);
    await personRecordMatches({ id: "KNDX-MKG", status: ["pending"], minConfidence: 5 }, LOCAL);
    expect(new URL(mockFetch.mock.calls[0][0]).searchParams.get("minConfidence")).toBe("5");
  });

  it("does not raise the floor for accepted or rejected matches asked for alone", async () => {
    mockMatchFeed(MIXED);
    const result = await personRecordMatches({ id: "KNDX-MKG", status: ["accepted", "rejected"] }, LOCAL);
    expect(matchUrls().map((u) => u.searchParams.get("minConfidence"))).toEqual(["1", "1"]);
    expect(pids(result)).toContain("ACC1-AAA");
  });

  it("leaves record_record_matches as it was", async () => {
    mockJson(MIXED);
    const records = await recordRecordMatches({ id: "QPTX-TMQ2", status: ["pending"], minConfidence: 1 }, LOCAL);
    expect(new URL(mockFetch.mock.calls[0][0]).searchParams.get("minConfidence")).toBe("1");
    expect(pids(records)).toContain("PEN3-AAA");
    expect(records.resultCount).toBe(7);
  });
});

describe("Error handling", () => {
  it("translates 401 to a login-instruction error", async () => {
    mockFetch.mockResolvedValue({
      ok: false, status: 401, statusText: "Unauthorized",
      text: () => Promise.resolve(""),
      json: () => Promise.resolve({}),
      headers: new Headers(),
    });
    await expect(personRecordMatches({ id: "KNDX-MKG" }, LOCAL)).rejects.toThrow(/login tool/);
  });

  it("translates 403 to a login-instruction error", async () => {
    mockFetch.mockResolvedValue({
      ok: false, status: 403, statusText: "Forbidden",
      text: () => Promise.resolve(""),
      json: () => Promise.resolve({}),
      headers: new Headers(),
    });
    await expect(personRecordMatches({ id: "KNDX-MKG" }, LOCAL)).rejects.toThrow(/login tool/);
  });

  // Self-hosted beta E3: a connector caller has no login tool. A 401 is a
  // sign-in problem and carries the link; a 403 is a refusal of this request and
  // sends nobody to sign in.
  const connector = connectorPrincipal({
    accessToken: "fs-token",
    userId: "u_1",
    config: { webPublicUrl: "https://beta.example" },
  });
  const refuse = (status: number, statusText: string) =>
    mockFetch.mockResolvedValue({
      ok: false, status, statusText,
      text: () => Promise.resolve(""),
      json: () => Promise.resolve({}),
      headers: new Headers(),
    });

  it("a connector caller's 401 carries the sign-in link, and never the login tool", async () => {
    refuse(401, "Unauthorized");
    const failure = await personRecordMatches({ id: "KNDX-MKG" }, connector).catch((e: Error) => e.message);
    expect(failure).toBe(connectorReauthMessage(connector));
    expect(failure).toContain("https://beta.example/auth/familysearch/login");
    expect(failure).not.toMatch(/login tool/);
  });

  it("a connector caller's 403 names the refusal and sends nobody to sign in", async () => {
    refuse(403, "Forbidden");
    const failure = await personRecordMatches({ id: "KNDX-MKG" }, connector).catch((e: Error) => e.message);
    expect(failure).toBe("FamilySearch match API rejected the request: 403 Forbidden.");
  });

  it("translates 400 to a malformed-ARK message", async () => {
    mockFetch.mockResolvedValue({
      ok: false, status: 400, statusText: "Bad Request",
      text: () => Promise.resolve('{"error":"Bad Request"}'),
      json: () => Promise.resolve({}),
      headers: new Headers(),
    });
    await expect(personRecordMatches({ id: "KNDX-MKG" }, LOCAL)).rejects.toThrow(/malformed ARK/);
  });

  it("translates 500 to a generic upstream error", async () => {
    mockFetch.mockResolvedValue({
      ok: false, status: 500, statusText: "Server Error",
      text: () => Promise.resolve(""),
      json: () => Promise.resolve({}),
      headers: new Headers(),
    });
    await expect(personRecordMatches({ id: "KNDX-MKG" }, LOCAL)).rejects.toThrow(/500/);
  });

  it("translates a network error", async () => {
    mockFetch.mockRejectedValue(socketFetchFailure());
    await expect(personRecordMatches({ id: "KNDX-MKG" }, LOCAL)).rejects.toThrow(
      /Could not reach FamilySearch match API: fetch failed <- ETIMEDOUT/,
    );
  });

  it("rejects malformed JSON body", async () => {
    mockFetch.mockResolvedValue({
      ok: true, status: 200, statusText: "OK",
      text: () => Promise.resolve("not json"),
      json: () => Promise.reject(new Error("bad json")),
      headers: new Headers({ "content-type": "application/json" }),
    });
    await expect(personRecordMatches({ id: "KNDX-MKG" }, LOCAL)).rejects.toThrow(/unexpected response body/);
  });

  it("rejects body with no entries array", async () => {
    mockMatchFeed({ results: 0, title: "x", updated: "t" });
    await expect(personRecordMatches({ id: "KNDX-MKG" }, LOCAL)).rejects.toThrow(/unexpected response body/);
  });
});

// The two tools that return tree persons read FamilySearch's tree-match feeds:
// possible duplicates of a person by GET, the persons a record matches by
// POSTing the record itself. Both feeds name each match by a bare person id,
// title it "Person <id>", date it in epoch milliseconds and answer 204 for none.
const treeName = (given: string, surname: string) => ({
  type: "http://gedcomx.org/BirthName",
  preferred: true,
  nameForms: [
    {
      fullText: `${given} ${surname}`,
      parts: [
        { type: "http://gedcomx.org/Given", value: given },
        { type: "http://gedcomx.org/Surname", value: surname },
      ],
    },
  ],
});
const treePersonExtras = (pid: string) => ({
  identifiers: { "http://gedcomx.org/Persistent": [`https://familysearch.org/ark:/61903/4:1:${pid}`] },
  links: { portrait: { href: `https://api.familysearch.org/platform/tree/persons/${pid}/portrait?flag=fsh` } },
  living: false,
});

// A feed of `n` matches, strongest first, each summary the matched person and
// 12 relatives: about 2,000 characters a match in the simplified form.
function bigFeed(n: number) {
  const three = (k: number) => String(k).padStart(3, "0");
  return {
    title: "Possible matches of person LZZ9-YL3",
    results: n,
    updated: 1782383203196,
    entries: Array.from({ length: n }, (_, i) => {
      const id = `B${three(i)}-AAA`;
      return {
        id,
        confidence: 3,
        score: 0.9 - i / 1000,
        title: `Person ${id}`,
        content: {
          gedcomx: {
            persons: [
              {
                id,
                principal: true,
                display: { name: `Match ${String(i).padStart(2, "0")}` },
                names: [treeName("Match", "Person")],
                ...treePersonExtras(id),
              },
              ...Array.from({ length: 12 }, (_, r) => ({
                id: `R${three(i)}-${three(r)}`,
                display: { name: "A Relative" },
                names: [treeName("A", "Relative")],
                ...treePersonExtras(`R${three(i)}-${three(r)}`),
              })),
            ],
          },
        },
      };
    }),
  };
}

const TREE_FEED = {
  title: "Possible matches of person LZZ9-YL3",
  results: 2,
  updated: 1782383203196,
  links: { self: { href: "x" } },
  entries: [
    {
      id: "97MR-J6B",
      confidence: 5,
      score: 0.97692424,
      title: "Person 97MR-J6B",
      published: 1588296721003,
      links: { person: { href: "x" }, merge: { href: "x" } },
      matchInfo: [
        {
          collection: "https://familysearch.org/platform/collections/tree",
          status: "http://familysearch.org/v1/Pending",
        },
      ],
      content: {
        gedcomx: {
          persons: [
            {
              id: "97MR-J6B",
              principal: true,
              gender: { type: "http://gedcomx.org/Female" },
              display: { name: "Frances Maria Fisher", gender: "Female", birthDate: "1872" },
              names: [treeName("Frances Maria", "Fisher")],
              facts: [
                {
                  type: "http://gedcomx.org/Birth",
                  date: { formal: "+1872", normalized: [{ lang: "en", value: "1872" }], original: "1872" },
                },
              ],
              ...treePersonExtras("97MR-J6B"),
            },
            {
              id: "LZNN-6FY",
              gender: { type: "http://gedcomx.org/Male" },
              display: { name: "Arthur George Holding", gender: "Male" },
              names: [treeName("Arthur George", "Holding")],
              ...treePersonExtras("LZNN-6FY"),
            },
          ],
          places: [{ id: "place_2855", latitude: -42, longitude: 147, names: [{ lang: "en", value: "Tasmania, Australia" }] }],
          relationships: [
            {
              type: "http://gedcomx.org/Couple",
              person1: {
                resource: "https://api.familysearch.org/platform/tree/persons/LZNN-6FY",
                resourceId: "LZNN-6FY",
              },
              person2: {
                resource: "https://api.familysearch.org/platform/tree/persons/97MR-J6B",
                resourceId: "97MR-J6B",
              },
            },
          ],
        },
      },
    },
    {
      id: "LZNN-6FY",
      confidence: 3,
      score: 0.61,
      title: "Person LZNN-6FY",
      published: 1588296721003,
      content: {
        gedcomx: {
          persons: [
            {
              id: "LZNN-6FY",
              display: {
                name: "Arthur George Holding",
                birthDate: "20 December 1870",
                birthPlace: "Hobart, Tasmania, Australia",
                deathDate: "25 May 1901",
              },
            },
          ],
        },
      },
    },
  ],
};

const treeEntry = (over: Record<string, unknown>) => ({ ...TREE_FEED.entries[1], ...over });

describe("person_person_matches reads the possible-duplicates feed", () => {
  it("asks the tree-persons endpoint for the person's matches, at confidence 3 and up", async () => {
    mockJson(TREE_FEED);
    await personPersonMatches({ id: "LZZ9-YL3" }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [raw, init] = mockFetch.mock.calls[0];
    const url = new URL(raw);
    expect(url.origin + url.pathname).toBe("https://api.familysearch.org/platform/tree/persons/LZZ9-YL3/matches");
    expect(Object.fromEntries(url.searchParams)).toEqual({ confidence: "3", count: "20" });
    expect(init.method).toBeUndefined();
    const hdrs = new Headers(init.headers as HeadersInit);
    expect(hdrs.get("Accept")).toBe("application/x-gedcomx-atom+json");
    expect(hdrs.get("Authorization")).toBe("Bearer test-token");
    expect((hdrs.get("User-Agent") as string).length).toBeGreaterThan(10);
  });

  it.each([
    ["canonical ARK", "ark:/61903/4:1:LZZ9-YL3"],
    ["resolver URL", "https://www.familysearch.org/ark:/61903/4:1:LZZ9-YL3"],
    ["surrounding whitespace", "  LZZ9-YL3 "],
  ])("reads the same person from a %s", async (_label, id) => {
    mockJson(TREE_FEED);
    const r = await personPersonMatches({ id }, LOCAL);
    expect(new URL(mockFetch.mock.calls[0][0]).pathname).toBe("/platform/tree/persons/LZZ9-YL3/matches");
    expect(r.queryArk).toBe("ark:/61903/4:1:LZZ9-YL3");
  });

  it("sends the caller's floor and count, and never asks FamilySearch to leave the summaries out", async () => {
    for (const includeSummary of [true, false]) {
      mockJson(TREE_FEED);
      await personPersonMatches({ id: "LZZ9-YL3", minConfidence: 5, count: 7, includeSummary }, LOCAL);
      const url = new URL(mockFetch.mock.calls.at(-1)![0]);
      expect(Object.fromEntries(url.searchParams)).toEqual({ confidence: "5", count: "7" });
    }
  });

  it("maps each entry to a tree person, with a title read from the summary", async () => {
    mockJson(TREE_FEED);
    const r = await personPersonMatches({ id: "LZZ9-YL3" }, LOCAL);
    expect(r).toEqual({
      queryArk: "ark:/61903/4:1:LZZ9-YL3",
      resultCount: 2,
      returned: 2,
      title: "Possible matches of person LZZ9-YL3",
      updated: "2026-06-25T10:26:43.196Z",
      matches: [
        {
          ark: "ark:/61903/4:1:97MR-J6B",
          pid: "97MR-J6B",
          arkType: "4:1:",
          confidence: 5,
          score: 0.97692424,
          title: "Frances Maria Fisher (born 1872)",
        },
        {
          ark: "ark:/61903/4:1:LZNN-6FY",
          pid: "LZNN-6FY",
          arkType: "4:1:",
          confidence: 3,
          score: 0.61,
          title: "Arthur George Holding (born 20 December 1870, Hobart, Tasmania, Australia; died 25 May 1901)",
        },
      ],
    });
  });

  it.each([
    ["a name alone", { name: "John Nilsen" }, "John Nilsen"],
    ["a birthplace alone", { name: "Henry Dewus", birthPlace: "Germany" }, "Henry Dewus (born Germany)"],
    ["a death alone", { name: "Ann Lee", deathDate: "1901", deathPlace: "Hobart" }, "Ann Lee (died 1901, Hobart)"],
  ])("titles a person the tree holds %s for", async (_label, display, title) => {
    mockJson({ ...TREE_FEED, entries: [treeEntry({ content: { gedcomx: { persons: [{ id: "LZNN-6FY", display }] } } })] });
    const r = await personPersonMatches({ id: "LZZ9-YL3" }, LOCAL);
    expect(r.matches[0].title).toBe(title);
  });

  it.each([
    ["no summary", {}],
    ["a summary that leaves the matched person out", { content: { gedcomx: { persons: [{ id: "XXXX-XXX", display: { name: "Someone Else" } }] } } }],
    ["a matched person with no display name", { content: { gedcomx: { persons: [{ id: "LZNN-6FY", display: { birthDate: "1870" } }] } } }],
  ])("keeps FamilySearch's own title for an entry with %s", async (_label, over) => {
    const { content: _content, ...bare } = TREE_FEED.entries[1];
    mockJson({ ...TREE_FEED, entries: [{ ...bare, ...over }] });
    const r = await personPersonMatches({ id: "LZZ9-YL3", includeSummary: true }, LOCAL);
    expect(r.matches[0].title).toBe("Person LZNN-6FY");
  });

  it("attaches the summary only when asked, in the simplified form with relatives named by id", async () => {
    mockJson(TREE_FEED);
    const without = await personPersonMatches({ id: "LZZ9-YL3" }, LOCAL);
    expect(without.matches.every((m) => !("summary" in m))).toBe(true);

    mockJson(TREE_FEED);
    const withSummary = await personPersonMatches({ id: "LZZ9-YL3", includeSummary: true }, LOCAL);
    const summary = withSummary.matches[0].summary!;
    expect(summary.persons?.map((p) => p.id)).toEqual(["97MR-J6B", "LZNN-6FY"]);
    expect(summary.persons?.[0]).toEqual({
      id: "97MR-J6B",
      ark: "ark:/61903/4:1:97MR-J6B",
      principal: true,
      gender: "Female",
      names: [{ preferred: true, type: "BirthName", given: "Frances Maria", surname: "Fisher" }],
      facts: [{ type: "Birth", date: "1872", standard_date: "1872" }],
    });
    expect(summary.relationships).toEqual([{ type: "Couple", person1: "LZNN-6FY", person2: "97MR-J6B" }]);
    expect(summary).not.toHaveProperty("places");
    expect(JSON.stringify(summary)).not.toContain("api.familysearch.org");
    expect(withSummary).not.toHaveProperty("summariesOmitted");
  });

  it("drops an entry whose id is not a person id or whose confidence is out of range", async () => {
    mockJson({
      ...TREE_FEED,
      entries: [
        treeEntry({ id: "GOOD-PID" }),
        treeEntry({ id: "not a pid" }),
        treeEntry({ id: undefined }),
        treeEntry({ id: "ZERO-CNF", confidence: 0 }),
        treeEntry({ id: "HALF-CNF", confidence: 2.5 }),
        treeEntry({ id: "NONE-CNF", confidence: undefined }),
      ],
    });
    const r = await personPersonMatches({ id: "LZZ9-YL3" }, LOCAL);
    expect(r.matches.map((m) => m.pid)).toEqual(["GOOD-PID"]);
    expect(r.resultCount).toBe(1);
    expect(r.returned).toBe(1);
  });

  it("does not check the tree when the feed lists a match", async () => {
    mockJson(TREE_FEED);
    await personPersonMatches({ id: "LZZ9-YL3" }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("gives an empty result its own title and no date", async () => {
    mockTreeStatus(204);
    mockTreeStatus(200);
    const r = await personPersonMatches({ id: "LZZ9-YL3" }, LOCAL);
    expect(r).toEqual({
      queryArk: "ark:/61903/4:1:LZZ9-YL3",
      resultCount: 0,
      returned: 0,
      title: "Matches for ark:/61903/4:1:LZZ9-YL3",
      updated: "",
      matches: [],
    });
  });

  it("leaves summaries off the weakest matches when the answer would pass the size budget", async () => {
    mockJson(bigFeed(30));
    const r = await personPersonMatches({ id: "LZZ9-YL3", includeSummary: true, count: 50 }, LOCAL);
    const size = JSON.stringify(r).length;
    expect(size).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
    // Every match stays listed, in FamilySearch's order.
    expect(r.returned).toBe(30);
    expect(r.matches.map((m) => m.title)).toEqual(
      Array.from({ length: 30 }, (_, i) => `Match ${String(i).padStart(2, "0")}`),
    );
    // The strongest keep their summaries, and the rest are counted.
    const kept = r.matches.filter((m) => m.summary).length;
    expect(kept).toBeGreaterThan(0);
    expect(r.matches.slice(0, kept).every((m) => m.summary)).toBe(true);
    expect(r.summariesOmitted).toBe(30 - kept);
    // No more came off than the budget needed: one more summary would not fit.
    const oneMore = ',"summary":'.length + JSON.stringify(r.matches[0].summary).length;
    expect(size + oneMore).toBeGreaterThan(TOOL_RESULT_CHAR_BUDGET);
  });

  it("counts no summary as omitted when none was asked for", async () => {
    mockJson(bigFeed(30));
    const r = await personPersonMatches({ id: "LZZ9-YL3", count: 50 }, LOCAL);
    expect(r.returned).toBe(30);
    expect(r).not.toHaveProperty("summariesOmitted");
  });

  it("validates minConfidence and count as the other tools do", async () => {
    await expect(personPersonMatches({ id: "LZZ9-YL3", minConfidence: 6 }, LOCAL)).rejects.toThrow(/minConfidence/);
    await expect(personPersonMatches({ id: "LZZ9-YL3", count: 51 }, LOCAL)).rejects.toThrow(/count/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("translates 400, 401 and a network failure", async () => {
    mockTreeStatus(400);
    await expect(personPersonMatches({ id: "LZZ9-YL3" }, LOCAL)).rejects.toThrow(/malformed ARK/);
    mockTreeStatus(401);
    await expect(personPersonMatches({ id: "LZZ9-YL3" }, LOCAL)).rejects.toThrow(/login tool/);
    mockFetch.mockRejectedValue(socketFetchFailure());
    await expect(personPersonMatches({ id: "LZZ9-YL3" }, LOCAL)).rejects.toThrow(
      /Could not reach FamilySearch match API: fetch failed <- ETIMEDOUT/,
    );
  });

  it("rejects a 200 with no entries array", async () => {
    mockJson({ results: 0, title: "x" });
    await expect(personPersonMatches({ id: "LZZ9-YL3" }, LOCAL)).rejects.toThrow(/unexpected response body/);
  });
});

describe("record_person_matches posts the record to the tree-match feed", () => {
  // What the record read returns: the whole record, its top-level `description`
  // naming the persona that was asked for.
  const RECORD = {
    description: "#sd_p_102182549264",
    persons: [
      { id: "p_102182549264", principal: true, names: [{ nameForms: [{ fullText: "Frances Maria Fisher" }] }] },
      { id: "p_102182549265", names: [{ nameForms: [{ fullText: "Alfred George Holding" }] }] },
    ],
    sourceDescriptions: [{ id: "sd_p_102182549264", about: "#p_102182549264" }],
  };
  const FEED = { ...TREE_FEED, title: "Person Match Results" };

  it("reads the record, then posts it unchanged", async () => {
    mockJson(RECORD);
    mockJson(FEED);
    await recordPersonMatches({ id: "Q279-HRRX" }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(String(mockFetch.mock.calls[0][0])).toBe(
      "https://sg30p0.familysearch.org/service/cds/recapi/records/persona/Q279-HRRX.json",
    );
    const [raw, init] = mockFetch.mock.calls[1];
    const url = new URL(raw);
    expect(url.origin + url.pathname).toBe("https://api.familysearch.org/platform/tree/matches");
    expect(Object.fromEntries(url.searchParams)).toEqual({ confidence: "2", count: "20" });
    expect(init.method).toBe("POST");
    const hdrs = new Headers(init.headers as HeadersInit);
    expect(hdrs.get("Content-Type")).toBe("application/x-gedcomx-v1+json");
    expect(hdrs.get("Accept")).toBe("application/x-gedcomx-atom+json");
    expect(hdrs.get("Authorization")).toBe("Bearer test-token");
    expect(JSON.parse(init.body as string)).toEqual(RECORD);
  });

  it.each([
    ["plain id", "Q279-HRRX"],
    ["canonical ARK", "ark:/61903/1:1:Q279-HRRX"],
    ["bare type-prefixed id", "1:1:Q279-HRRX"],
    ["resolver URL with www.", "https://www.familysearch.org/ark:/61903/1:1:Q279-HRRX"],
    ["surrounding whitespace", "  ark:/61903/1:1:Q279-HRRX  "],
  ])("reads the same record from a %s", async (_label, id) => {
    mockJson(RECORD);
    mockJson(FEED);
    const r = await recordPersonMatches({ id }, LOCAL);
    expect(String(mockFetch.mock.calls[0][0])).toMatch(/\/records\/persona\/Q279-HRRX\.json$/);
    expect(r.queryArk).toBe("ark:/61903/1:1:Q279-HRRX");
  });

  it("sends the caller's floor and count", async () => {
    mockJson(RECORD);
    mockJson(FEED);
    await recordPersonMatches({ id: "Q279-HRRX", minConfidence: 4, count: 3, includeSummary: true }, LOCAL);
    expect(Object.fromEntries(new URL(mockFetch.mock.calls[1][0]).searchParams)).toEqual({ confidence: "4", count: "3" });
  });

  it("maps the feed to tree persons", async () => {
    mockJson(RECORD);
    mockJson(FEED);
    const r = await recordPersonMatches({ id: "Q279-HRRX" }, LOCAL);
    expect(r.queryArk).toBe("ark:/61903/1:1:Q279-HRRX");
    expect(r.title).toBe("Person Match Results");
    expect(r.resultCount).toBe(2);
    expect(r.matches[0]).toEqual({
      ark: "ark:/61903/4:1:97MR-J6B",
      pid: "97MR-J6B",
      arkType: "4:1:",
      confidence: 5,
      score: 0.97692424,
      title: "Frances Maria Fisher (born 1872)",
    });
  });

  it("attaches the simplified summary when asked", async () => {
    mockJson(RECORD);
    mockJson(FEED);
    const r = await recordPersonMatches({ id: "Q279-HRRX", includeSummary: true }, LOCAL);
    expect(r.matches[0].summary?.relationships).toEqual([{ type: "Couple", person1: "LZNN-6FY", person2: "97MR-J6B" }]);
  });

  it("returns zero matches on 204, with no further request", async () => {
    mockJson(RECORD);
    mockTreeStatus(204);
    const r = await recordPersonMatches({ id: "Q279-HRRX" }, LOCAL);
    expect(r).toEqual({
      queryArk: "ark:/61903/1:1:Q279-HRRX",
      resultCount: 0,
      returned: 0,
      title: "Matches for ark:/61903/1:1:Q279-HRRX",
      updated: "",
      matches: [],
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("says a record FamilySearch does not hold was not found, and posts nothing", async () => {
    mockTreeStatus(404);
    await expect(recordPersonMatches({ id: "ZZZZ-ZZZZ" }, LOCAL)).rejects.toThrow(
      /Record ZZZZ-ZZZZ was not found in FamilySearch historical records/,
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("passes on what FamilySearch said when it refuses the record (400)", async () => {
    mockJson(RECORD);
    mockJson({ errors: [{ code: 400, message: "The gedcomx must contain a descriptionRef." }] }, 400);
    const err = await recordPersonMatches({ id: "Q279-HRRX" }, LOCAL).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain("could not match ark:/61903/1:1:Q279-HRRX against the Family Tree");
    expect(err?.message).toContain("The gedcomx must contain a descriptionRef.");
    expect(err?.message).not.toMatch(/malformed ARK/);
  });

  it("gives the sign-in message when the match request answers 401", async () => {
    mockJson(RECORD);
    mockTreeStatus(401);
    await expect(recordPersonMatches({ id: "Q279-HRRX" }, LOCAL)).rejects.toThrow(/login tool/);
  });

  it("holds an answer with summaries to the size budget too", async () => {
    mockJson(RECORD);
    mockJson(bigFeed(30));
    const r = await recordPersonMatches({ id: "Q279-HRRX", includeSummary: true, count: 50 }, LOCAL);
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
    expect(r.returned).toBe(30);
    expect(r.summariesOmitted).toBeGreaterThan(0);
  });
});

// `status` is a parameter of the two tools that return records. The server
// refuses an argument a tool does not take before the tool runs.
describe("status is a parameter of the record-returning tools only", () => {
  it.each(["person_person_matches", "record_person_matches"])("the server refuses a status passed to %s", (tool) => {
    const refusal = rejectUnknownArgs(tool, { id: "LZZ9-YL3", status: ["pending"] });
    expect(refusal).toContain(`${tool} has no parameter \`status\``);
    expect(refusal).toContain("Nothing was run");
  });

  it.each(["person_record_matches", "record_record_matches"])("%s takes one", (tool) => {
    expect(rejectUnknownArgs(tool, { id: "KNDX-MKG", status: ["pending"] })).toBeNull();
  });
});

// #5331: asked for every status, FamilySearch fills one page and the accepted
// matches ranked past it were cut, so a person's attached records went
// missing (LZJW-C31, 2026-12-10: 20 rows, 0 accepted; accepted alone: 3).
describe("accepted matches are read on their own when another status is asked for too", () => {
  const row = (pid: string, status: "Accepted" | "Pending" | "Rejected", confidence = 5) => ({
    id: `https://familysearch.org/ark:/61903/1:1:${pid}`,
    confidence,
    score: confidence / 10,
    matchInfo: [{ status: `http://familysearch.org/v1/${status}`, collection: "c" }],
  });
  const OTHERS = Array.from({ length: 20 }, (_, i) =>
    row(`OTH${String(i).padStart(2, "0")}-AAA`, i % 2 === 0 ? "Pending" : "Rejected"),
  );
  const ACCEPTED = [row("ACC1-AAA", "Accepted", 2), row("ACC2-AAA", "Accepted", 3), row("ACC3-AAA", "Accepted", 1)];

  /** FamilySearch as measured: the accepted rows sit past the first page of others. */
  function upstream(): void {
    mockFetch.mockImplementation(async (input: string | URL) => {
      const url = new URL(String(input));
      const statuses = url.searchParams.getAll("status");
      const count = Number(url.searchParams.get("count"));
      const pool = [...OTHERS, ...ACCEPTED].filter((e) =>
        statuses.includes(e.matchInfo[0].status.split("/").pop()!.toLowerCase()),
      );
      const body = { title: "t", updated: "u", results: pool.length, entries: pool.slice(0, count) };
      return {
        ok: true, status: 200, statusText: "",
        text: () => Promise.resolve(JSON.stringify(body)),
        json: () => Promise.resolve(body),
        headers: new Headers({ "content-type": "application/json" }),
      };
    });
  }
  const pids = (r: { matches: { pid: string }[] }) => r.matches.map((m) => m.pid);

  it("person_record_matches lists every accepted match first, past a full page of others", async () => {
    upstream();
    const r = await personRecordMatches({ id: "KNDX-MKG" }, LOCAL);
    expect(pids(r).slice(0, 3)).toEqual(["ACC1-AAA", "ACC2-AAA", "ACC3-AAA"]);
    expect(r.matches.filter((m) => m.status === "accepted")).toHaveLength(3);
    // Ten pending rows at confidence 5 and ten rejected: count bounds these.
    expect(r.returned).toBe(23);
    expect(r.resultCount).toBe(23);
  });

  it("record_record_matches splits the same way", async () => {
    upstream();
    const r = await recordRecordMatches({ id: "QPTX-TMQ2" }, LOCAL);
    expect(pids(r).slice(0, 3)).toEqual(["ACC1-AAA", "ACC2-AAA", "ACC3-AAA"]);
    expect(matchUrls().map((u) => u.searchParams.getAll("status"))).toEqual([["accepted"], ["pending", "rejected"]]);
  });

  it("never cuts the accepted matches to the caller's count", async () => {
    upstream();
    const r = await personRecordMatches({ id: "KNDX-MKG", count: 2 }, LOCAL);
    expect(r.matches.filter((m) => m.status === "accepted")).toHaveLength(3);
    expect(r.matches.filter((m) => m.status !== "accepted")).toHaveLength(2);
    const [accepted, rest] = matchUrls();
    expect(accepted.searchParams.get("count")).toBe("50");
    expect(rest.searchParams.get("count")).toBe("2");
  });

  it("counts every match FamilySearch holds, less the pending ones under the floor", async () => {
    upstream();
    const r = await personRecordMatches({ id: "KNDX-MKG", count: 2 }, LOCAL);
    // 3 accepted + 20 others; none under the pending floor of 4.
    expect(r.resultCount).toBe(23);
    expect(r.returned).toBe(5);
  });

  it.each([
    [["accepted"]],
    [["pending"]],
    [["rejected"]],
    [["pending", "rejected"]],
  ] as const)("asks once when %j is asked for", async (status) => {
    upstream();
    await personRecordMatches({ id: "KNDX-MKG", status: [...status] }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(matchUrls()[0].searchParams.getAll("status")).toEqual([...status]);
  });

  it("raises the pending floor on the other request when pending is all that is left", async () => {
    upstream();
    await personRecordMatches({ id: "KNDX-MKG", status: ["accepted", "pending"] }, LOCAL);
    const [accepted, rest] = matchUrls();
    expect(accepted.searchParams.get("minConfidence")).toBe("1");
    expect(rest.searchParams.get("minConfidence")).toBe("4");
  });
});
