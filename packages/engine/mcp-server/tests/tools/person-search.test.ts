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

import {
  personSearchTool,
  buildSearchUrl,
  validateInput,
  mapEntry,
  findMatchedPerson,
} from "../../src/tools/person-search.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { TOOL_RESULT_CHAR_BUDGET } from "../../src/constants.js";
import type {
  FSTreeSearchEntry,
  FSTreeSearchResponse,
} from "../../src/types/person-search.js";

const mockedGetValidToken = vi.mocked(getValidToken);
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

beforeEach(() => {
  mockFetch.mockReset();
  mockedGetValidToken.mockReset();
  mockedGetValidToken.mockResolvedValue("test-token");
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Fixtures ───────────────────────────────────────────────────────────

function makeOkResponse(body: FSTreeSearchResponse) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => body,
  };
}

function make204Response() {
  return { ok: true, status: 204, statusText: "No Content", json: async () => ({}) };
}

function makeErrorResponse(status: number, statusText: string, body: unknown = {}) {
  return {
    ok: false,
    status,
    statusText,
    json: async () => body,
    headers: new Headers(),
  };
}

function emptyResponse(): FSTreeSearchResponse {
  return { results: 0, index: 0, entries: [] };
}

/** Matched person (Lincoln) + a relative (his father) + a relationship. */
function lincolnTreeEntry(): FSTreeSearchEntry {
  return {
    id: "LZJW-C31",
    title: "Person LZJW-C31 (President Abraham Lincoln)",
    score: 5.11,
    confidence: 3,
    content: {
      gedcomx: {
        id: "ark:/61903/4:1:LZJW-C31",
        description: "#sdp_LZJW-C31",
        persons: [
          {
            id: "LZJW-C31",
            gender: { type: "http://gedcomx.org/Male" },
            names: [
              {
                type: "http://gedcomx.org/BirthName",
                preferred: true,
                nameForms: [
                  {
                    fullText: "President Abraham Lincoln",
                    parts: [
                      { type: "http://gedcomx.org/Given", value: "Abraham" },
                      { type: "http://gedcomx.org/Surname", value: "Lincoln" },
                    ],
                  },
                ],
              },
            ],
            facts: [
              {
                type: "http://gedcomx.org/Birth",
                date: { original: "12 February 1809" },
                place: { original: "Hardin, Kentucky, United States" },
              },
              {
                type: "http://gedcomx.org/Death",
                date: { original: "15 April 1865" },
                place: { original: "Washington, District of Columbia, United States" },
              },
            ],
            identifiers: {
              "http://gedcomx.org/Persistent": [
                "https://familysearch.org/ark:/61903/4:1:LZJW-C31",
              ],
            },
            // Source references on the matched person — dangling IDs that the
            // tool should strip from the lean output.
            sources: [
              { description: "#sd_1_1_4CT4-N1ZM" },
              { description: "#sd_1_1_QK4J-2GJL" },
            ],
          },
          {
            // A relative in the cluster — must NOT appear in the lean output.
            id: "LZ99-DAD",
            gender: { type: "http://gedcomx.org/Male" },
            names: [
              {
                nameForms: [
                  {
                    parts: [
                      { type: "http://gedcomx.org/Given", value: "Thomas" },
                      { type: "http://gedcomx.org/Surname", value: "Lincoln" },
                    ],
                  },
                ],
              },
            ],
            facts: [
              { type: "http://gedcomx.org/Birth", date: { original: "1778" } },
            ],
            identifiers: {
              "http://gedcomx.org/Persistent": [
                "https://familysearch.org/ark:/61903/4:1:LZ99-DAD",
              ],
            },
          },
        ],
        relationships: [
          {
            type: "http://gedcomx.org/ParentChild",
            person1: { resource: "#LZ99-DAD" },
            person2: { resource: "#LZJW-C31" },
          },
        ],
      },
    },
  };
}

const VALID_QUERY = { surname: "Lincoln", givenName: "Abraham" };

// ─── Happy path ─────────────────────────────────────────────────────────

describe("personSearchTool happy path", () => {
  it("1. returns ranked results for surname + givenName", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({ results: 7, index: 0, entries: [lincolnTreeEntry()] }),
    );

    const result = await personSearchTool(VALID_QUERY, LOCAL);

    expect(result.totalMatches).toBe(7);
    expect(result.returned).toBe(1);
    expect(result.results[0].personId).toBe("LZJW-C31");
    expect(result.results[0].score).toBe(5.11);
    expect(result.results[0].confidence).toBe(3);
    expect(result.paginationCappedAt).toBe(4999);
  });
});

// ─── Surname-plus-one rule (test #2 in the spec table) ──────────────────

describe("personSearchTool surname-plus-one rule", () => {
  it("2a. accepts surname + givenName", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    await expect(
      personSearchTool({ surname: "Lincoln", givenName: "Abraham" }, LOCAL),
    ).resolves.toBeDefined();
  });

  it("2b. accepts surname + birthPlace", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    await expect(
      personSearchTool({ surname: "Lincoln", birthPlace: "Kentucky" }, LOCAL),
    ).resolves.toBeDefined();
  });

  it("2c. rejects surname alone", async () => {
    await expect(personSearchTool({ surname: "Lincoln" }, LOCAL)).rejects.toThrow(
      /requires a surname plus at least one other/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("2d. rejects no-surname (givenName + birthPlace)", async () => {
    await expect(
      personSearchTool({ givenName: "Abraham", birthPlace: "Kentucky" }, LOCAL),
    ).rejects.toThrow(/requires a surname/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("2e. rejects surname + sex only (sex doesn't count)", async () => {
    await expect(
      personSearchTool({ surname: "Lincoln", sex: "Male" }, LOCAL),
    ).rejects.toThrow(/requires a surname plus at least one other/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("2f. rejects surname + surnameExact only (a toggle doesn't count)", async () => {
    await expect(
      personSearchTool({ surname: "Lincoln", surnameExact: true }, LOCAL),
    ).rejects.toThrow(/requires a surname plus at least one other/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("2g. accepts surname + a relative name", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    await expect(
      personSearchTool({ surname: "Lincoln", fatherSurname: "Lincoln" }, LOCAL),
    ).resolves.toBeDefined();
  });
});

// ─── Validation ─────────────────────────────────────────────────────────

describe("personSearchTool input validation", () => {
  it("3. throws when count is out of [1,100]", async () => {
    await expect(
      personSearchTool({ ...VALID_QUERY, count: 0 }, LOCAL),
    ).rejects.toThrow(/count must be between 1 and 100/);
    await expect(
      personSearchTool({ ...VALID_QUERY, count: 101 }, LOCAL),
    ).rejects.toThrow(/count must be between 1 and 100/);
  });

  it("4. throws when offset is out of [0,4999]", async () => {
    await expect(
      personSearchTool({ ...VALID_QUERY, offset: -1 }, LOCAL),
    ).rejects.toThrow(/offset must be between 0 and 4999/);
    await expect(
      personSearchTool({ ...VALID_QUERY, offset: 5000 }, LOCAL),
    ).rejects.toThrow(/offset must be between 0 and 4999/);
  });

  it("5. throws when a year-range half is supplied without the other", () => {
    expect(() =>
      validateInput({ ...VALID_QUERY, birthYearFrom: 1809 }),
    ).toThrow(/birthYearFrom and birthYearTo must be provided together/);
  });

  it("6. throws when YearFrom > YearTo", () => {
    expect(() =>
      validateInput({ ...VALID_QUERY, birthYearFrom: 1900, birthYearTo: 1800 }),
    ).toThrow(/birthYearFrom must be <= birthYearTo/);
  });

  it("6b. throws when a year is not 4 digits", () => {
    expect(() =>
      validateInput({ ...VALID_QUERY, birthYearFrom: 99, birthYearTo: 99 }),
    ).toThrow(/must be a 4-digit year/);
  });

  it("7. throws on sex outside Male/Female/Unknown (case-insensitive accepted)", () => {
    expect(() => validateInput({ ...VALID_QUERY, sex: "X" })).toThrow(
      /sex must be 'Male', 'Female', or 'Unknown'/,
    );
    expect(() =>
      validateInput({ ...VALID_QUERY, sex: "male" }),
    ).not.toThrow();
  });
});

// ─── URL building ───────────────────────────────────────────────────────

describe("buildSearchUrl", () => {
  it("8. maps core q.* params and targets the platform endpoint", () => {
    const url = buildSearchUrl({
      surname: "Lincoln",
      givenName: "Abraham",
      sex: "Male",
    });
    expect(url).toContain("https://api.familysearch.org/platform/tree/search?");
    expect(url).toContain("q.surname=Lincoln");
    expect(url).toContain("q.givenName=Abraham");
    expect(url).toContain("q.sex=Male");
  });

  it("9. surnameExact emits q.surname.exact=on", () => {
    const url = buildSearchUrl({ ...VALID_QUERY, surnameExact: true });
    expect(url).toContain("q.surname.exact=on");
  });

  it("10. birthYearFrom/To emit q.birthLikeDate.from/.to; birthYearExact emits .exact=on", () => {
    const url = buildSearchUrl({
      ...VALID_QUERY,
      birthYearFrom: 1809,
      birthYearTo: 1810,
      birthYearExact: true,
    });
    expect(url).toContain("q.birthLikeDate.from=1809");
    expect(url).toContain("q.birthLikeDate.to=1810");
    expect(url).toContain("q.birthLikeDate.exact=on");
  });

  it("10b. places and relatives map to the right q.* params", () => {
    const url = buildSearchUrl({
      surname: "Lincoln",
      birthPlace: "Kentucky",
      residenceYearFrom: 1860,
      residenceYearTo: 1860,
      spouseGivenName: "Mary",
      spouseSurname: "Todd",
    });
    expect(url).toContain("q.birthLikePlace=Kentucky");
    expect(url).toContain("q.residenceDate.from=1860");
    expect(url).toContain("q.spouseGivenName=Mary");
    expect(url).toContain("q.spouseSurname=Todd");
  });

  it("11. fatherBirthPlace maps to q.fatherBirthLikePlace", () => {
    const url = buildSearchUrl({ ...VALID_QUERY, fatherBirthPlace: "Virginia" });
    expect(url).toContain("q.fatherBirthLikePlace=Virginia");
  });

  it("12. sends m.queryRequireDefault=on and default count/offset", () => {
    const url = buildSearchUrl(VALID_QUERY);
    expect(url).toContain("m.queryRequireDefault=on");
    expect(url).toContain("count=20");
    expect(url).toContain("offset=0");
  });
});

// ─── Headers / host contract ────────────────────────────────────────────

describe("personSearchTool request headers", () => {
  it("13. sends Accept-Language: en and the atom Accept header", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    await personSearchTool(VALID_QUERY, LOCAL);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers as HeadersInit);
    expect(headers.get("Accept-Language")).toBe("en");
    expect(headers.get("Accept")).toBe("application/x-gedcomx-atom+json");
    expect(headers.get("Authorization")).toBe("Bearer test-token");
  });

  it("14. does NOT send a User-Agent header (platform host needs none)", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    await personSearchTool(VALID_QUERY, LOCAL);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers as HeadersInit);
    expect(headers.get("User-Agent")).toBeNull();
  });
});

// ─── Mapping: lean output ───────────────────────────────────────────────

describe("mapEntry / lean output", () => {
  it("15. gedcomx carries the matched person's name, gender, ark, and facts", () => {
    const result = mapEntry(lincolnTreeEntry());
    expect(result).not.toBeNull();
    const person = result!.gedcomx.persons![0];
    expect(person.id).toBe("LZJW-C31");
    expect(person.gender).toBe("Male");
    expect(person.ark).toBe("ark:/61903/4:1:LZJW-C31");
    expect(person.names![0].given).toBe("Abraham");
    expect(person.names![0].surname).toBe("Lincoln");
    const birth = person.facts!.find((f) => f.type === "Birth");
    expect(birth?.date).toBe("12 February 1809");
    expect(birth?.standard_date).toBe("12 Feb 1809");
    expect(birth?.place).toBe("Hardin, Kentucky, United States");
  });

  it("16. resolves the matched person by entry.id even when not first in the cluster", () => {
    const entry = lincolnTreeEntry();
    // Reverse the cluster so the matched person (entry.id) is last.
    entry.content!.gedcomx!.persons!.reverse();
    const person = findMatchedPerson(entry);
    expect(person?.id).toBe("LZJW-C31");
    const result = mapEntry(entry);
    expect(result!.gedcomx.persons![0].id).toBe("LZJW-C31");
  });

  it("17. gedcomx contains only the matched person — no relatives, no relationships", () => {
    const result = mapEntry(lincolnTreeEntry());
    expect(result!.gedcomx.persons).toHaveLength(1);
    expect(result!.gedcomx.persons![0].id).toBe("LZJW-C31");
    expect(result!.gedcomx.relationships).toBeUndefined();
  });

  it("17b. carries no flat summary fields beyond personId/score/confidence/gedcomx", () => {
    const result = mapEntry(lincolnTreeEntry())!;
    expect(Object.keys(result).sort()).toEqual(
      ["confidence", "gedcomx", "personId", "score"].sort(),
    );
  });

  it("17c. strips per-person source references (dangling IDs) from the gedcomx", () => {
    // The fixture's matched person carries source references; the lean
    // output must drop them (full sources come from person_read).
    const result = mapEntry(lincolnTreeEntry())!;
    expect(result.gedcomx.persons![0].sources).toBeUndefined();
  });
});

// ─── Envelope + pagination ──────────────────────────────────────────────

describe("personSearchTool envelope", () => {
  it("18. sets hasMore: true when links.next exists and the page ends before the total", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({
        results: 100,
        index: 0,
        links: { next: { href: "https://api.familysearch.org/platform/tree/search?offset=20" } },
        entries: [lincolnTreeEntry()],
      }),
    );
    const result = await personSearchTool(VALID_QUERY, LOCAL);
    expect(result.hasMore).toBe(true);
  });

  // The tree search sends links.next on its last page too (live, 2026-12-14:
  // 5 of 5 at offset 0, and the 5th at offset 4, both carried it).
  it("18a. sets hasMore: false when links.next exists but the last page reaches the total", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({
        results: 5,
        index: 4,
        links: { next: { href: "https://api.familysearch.org/platform/tree/search?offset=24" } },
        entries: [lincolnTreeEntry()],
      }),
    );
    const result = await personSearchTool({ ...VALID_QUERY, offset: 4 }, LOCAL);
    expect(result.hasMore).toBe(false);
  });

  it("18a. sets hasMore: false when one first page holds every match, despite links.next", async () => {
    const entries = Array.from({ length: 5 }, () => lincolnTreeEntry());
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({
        results: 5,
        index: 0,
        links: { next: { href: "https://api.familysearch.org/platform/tree/search?offset=20" } },
        entries,
      }),
    );
    const result = await personSearchTool(VALID_QUERY, LOCAL);
    expect(result.hasMore).toBe(false);
  });

  it.each([
    ["no total", {}],
    ["a null total", { results: null }],
  ])("18a. keeps hasMore from links.next when the response gives %s", async (_label, total) => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({
        ...(total as object),
        index: 0,
        links: { next: { href: "https://api.familysearch.org/platform/tree/search?offset=20" } },
        entries: [lincolnTreeEntry()],
      }),
    );
    const result = await personSearchTool(VALID_QUERY, LOCAL);
    expect(result.hasMore).toBe(true);
  });

  it("18a. sets hasMore: false on an empty page, despite links.next and a larger total", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({
        results: 42,
        index: 0,
        links: { next: { href: "https://api.familysearch.org/platform/tree/search?offset=20" } },
        entries: [],
      }),
    );
    const result = await personSearchTool(VALID_QUERY, LOCAL);
    expect(result.hasMore).toBe(false);
  });

  it("18a. sets hasMore: false when the next page would start past offset 4999", async () => {
    const entries = Array.from({ length: 20 }, () => lincolnTreeEntry());
    const page = (index: number) =>
      makeOkResponse({
        results: 10000,
        index,
        links: { next: { href: "https://api.familysearch.org/platform/tree/search" } },
        entries,
      });
    mockFetch.mockResolvedValueOnce(page(4979)).mockResolvedValueOnce(page(4980));
    expect((await personSearchTool({ ...VALID_QUERY, offset: 4979 }, LOCAL)).hasMore).toBe(true);
    expect((await personSearchTool({ ...VALID_QUERY, offset: 4980 }, LOCAL)).hasMore).toBe(false);
  });

  it("19. echoes totalMatches and paginationCappedAt", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({ results: 42, index: 0, entries: [] }),
    );
    const result = await personSearchTool(VALID_QUERY, LOCAL);
    expect(result.totalMatches).toBe(42);
    expect(result.paginationCappedAt).toBe(4999);
    expect(result.hasMore).toBe(false);
  });
});

// ─── Answer size ────────────────────────────────────────────────────────

describe("personSearchTool answer size", () => {
  const QUERY = { surname: "Testerman", birthPlace: "Exampleland", count: 100 };

  /** One tree person whose row serializes to roughly `facts` × 100 characters. */
  function treeEntry(i: number, facts = 6, pad = ""): FSTreeSearchEntry {
    const id = `T${String(i).padStart(4, "0")}-XYZ`;
    return {
      id,
      score: 5,
      confidence: 3,
      content: {
        gedcomx: {
          persons: [
            {
              id,
              gender: { type: "http://gedcomx.org/Male" },
              names: [
                {
                  type: "http://gedcomx.org/BirthName",
                  preferred: true,
                  nameForms: [
                    {
                      parts: [
                        { type: "http://gedcomx.org/Given", value: `Given${i}` },
                        { type: "http://gedcomx.org/Surname", value: "Testerman" },
                      ],
                    },
                  ],
                },
              ],
              facts: Array.from({ length: facts }, (_, j) => ({
                type: "http://gedcomx.org/Residence",
                date: { original: `${1800 + j}` },
                place: { original: `Township ${i}-${j}, a long county name, a long state name${pad}` },
              })),
            },
          ],
        },
      },
    } as unknown as FSTreeSearchEntry;
  }

  /** FamilySearch's tree search over `pool`, honouring the offset and count sent. */
  function servePool(pool: FSTreeSearchEntry[], poolStart = 0) {
    mockFetch.mockImplementation(async (url: unknown) => {
      const params = new URL(String(url)).searchParams;
      const offset = Number(params.get("offset"));
      const count = Number(params.get("count"));
      return makeOkResponse({
        results: poolStart + pool.length,
        index: offset,
        links: { next: { href: "https://api.familysearch.org/platform/tree/search" } },
        entries: pool.slice(offset - poolStart, offset - poolStart + count),
      });
    });
  }

  const pool = (n: number, facts = 6) => Array.from({ length: n }, (_, i) => treeEntry(i, facts));
  const ids = (rows: { personId: string }[]) => rows.map((r) => r.personId);

  it("23. keeps a 100-row page of long rows within the budget and says it was cut", async () => {
    servePool(pool(100));
    const out = await personSearchTool(QUERY, LOCAL);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
    expect(out.results.length).toBeGreaterThan(1);
    expect(out.results.length).toBeLessThan(100);
    expect(out.returned).toBe(out.results.length);
    // The page reached the total, so only the cut makes more rows available.
    expect(out.hasMore).toBe(true);
    const kept = out.results.length;
    expect(out.resultsCut).toEqual({
      shown: kept,
      of: 100,
      nextOffset: kept,
      note:
        `Only the first ${kept} of this page's 100 rows fit in one answer. ` +
        `Send the same search with offset ${kept} for the rest, or a smaller count.`,
    });
  });

  it("24. keeps the page's first rows, whole and in order", async () => {
    const entries = pool(100);
    servePool(entries);
    const out = await personSearchTool(QUERY, LOCAL);
    expect(out.results).toEqual(entries.slice(0, out.results.length).map((e) => mapEntry(e)));
  });

  it("25. cuts no more than it must: one more row would not fit", async () => {
    const entries = pool(100);
    servePool(entries);
    const out = await personSearchTool(QUERY, LOCAL);
    const oneMore = { ...out, results: [...out.results, mapEntry(entries[out.results.length]!)] };
    expect(JSON.stringify(oneMore).length).toBeGreaterThan(TOOL_RESULT_CHAR_BUDGET);
  });

  it.each([
    ["from the start", 0, []],
    ["from a later offset", 30, []],
    ["past entries the tool cannot map", 0, [3, 10, 11]],
    ["past unmappable entries at the cut", 7, Array.from({ length: 40 }, (_, i) => 20 + 2 * i)],
  ])("26. paging by nextOffset returns every row once, %s", async (_label, start, unmappable) => {
    const entries = pool(160);
    for (const i of unmappable as number[]) delete entries[i]!.id;
    servePool(entries);
    const seen: string[] = [];
    let offset: number | undefined = start as number;
    let cuts = 0;
    for (let guard = 0; offset !== undefined && guard < 20; guard++) {
      const out = await personSearchTool({ ...QUERY, offset }, LOCAL);
      seen.push(...ids(out.results));
      if (out.resultsCut) cuts++;
      offset = out.resultsCut?.nextOffset ?? (out.hasMore ? offset + QUERY.count : undefined);
    }
    expect(cuts).toBeGreaterThan(0);
    expect(seen).toEqual(entries.slice(start as number).flatMap((e) => (e.id ? [e.id] : [])));
  });

  it("27. leaves an answer that fits as it was, with no resultsCut", async () => {
    const entries = pool(20);
    servePool(entries);
    const out = await personSearchTool({ ...QUERY, count: 20 }, LOCAL);
    expect(out).toEqual({
      query: { ...QUERY, count: 20 },
      totalMatches: 20,
      paginationCappedAt: 4999,
      returned: 20,
      offset: 0,
      hasMore: false,
      results: entries.map((e) => mapEntry(e)),
    });
    expect("resultsCut" in out).toBe(false);
  });

  it("28. keeps one row however long it is, and leaves a one-row page as it is", async () => {
    const huge = (i: number) => treeEntry(i, 1, "x".repeat(TOOL_RESULT_CHAR_BUDGET));
    servePool([huge(0), huge(1), huge(2)]);
    const cut = await personSearchTool(QUERY, LOCAL);
    expect(ids(cut.results)).toEqual(["T0000-XYZ"]);
    expect(cut.resultsCut).toMatchObject({ shown: 1, of: 3, nextOffset: 1 });

    servePool([huge(0)]);
    const one = await personSearchTool(QUERY, LOCAL);
    expect(one.results).toHaveLength(1);
    expect(one.resultsCut).toBeUndefined();
    expect(one.hasMore).toBe(false);
  });

  it("29. puts resultsCut just before results", async () => {
    servePool(pool(100));
    const keys = Object.keys(await personSearchTool(QUERY, LOCAL));
    expect(keys).toContain("resultsCut");
    expect(keys.indexOf("resultsCut")).toBe(keys.indexOf("results") - 1);
  });

  it("30. offers no offset the tool would refuse", async () => {
    servePool(pool(100), 4990);
    const past = await personSearchTool({ ...QUERY, offset: 4990 }, LOCAL);
    expect(past.results.length).toBeGreaterThan(10);
    expect(past.resultsCut).toMatchObject({ shown: past.results.length, of: 100 });
    expect("nextOffset" in past.resultsCut!).toBe(false);
    expect(past.resultsCut!.note).toMatch(/past offset 4999.*[Nn]arrow the search/);
    expect(past.hasMore).toBe(false);

    // The deepest offset the tool accepts is still offered.
    const shown = past.results.length;
    servePool(pool(100), 4999 - shown);
    const at = await personSearchTool({ ...QUERY, offset: 4999 - shown }, LOCAL);
    expect(at.resultsCut?.nextOffset).toBe(4999 - shown + at.results.length);
    expect(at.resultsCut!.nextOffset).toBeLessThanOrEqual(4999);
    expect(at.hasMore).toBe(true);
  });
});

// ─── Zero-match handling ────────────────────────────────────────────────

describe("personSearchTool zero matches", () => {
  it("20a. returns empty results on 200 with empty entries", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({ results: 0, index: 0, entries: [] }),
    );
    const result = await personSearchTool(VALID_QUERY, LOCAL);
    expect(result.results).toEqual([]);
    expect(result.returned).toBe(0);
  });

  it("20b. returns empty results on 204 No Content", async () => {
    mockFetch.mockResolvedValueOnce(make204Response());
    const result = await personSearchTool(VALID_QUERY, LOCAL);
    expect(result.results).toEqual([]);
    expect(result.returned).toBe(0);
    expect(result.totalMatches).toBe(0);
  });
});

// ─── Errors ─────────────────────────────────────────────────────────────

describe("personSearchTool errors", () => {
  it("21. propagates the auth error when not authenticated", async () => {
    mockedGetValidToken.mockRejectedValueOnce(
      new Error("User is not logged in to FamilySearch. Call the login tool to authenticate."),
    );
    await expect(personSearchTool(VALID_QUERY, LOCAL)).rejects.toThrow(/not logged in/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("22a. throws on 401 with re-login guidance", async () => {
    mockFetch.mockResolvedValueOnce(makeErrorResponse(401, "Unauthorized"));
    await expect(personSearchTool(VALID_QUERY, LOCAL)).rejects.toThrow(
      /session not accepted; call the login tool/,
    );
  });

  it("22b. throws on 400 with extracted error detail", async () => {
    mockFetch.mockResolvedValueOnce(
      makeErrorResponse(400, "Bad Request", {
        errors: [{ message: "invalid date" }],
      }),
    );
    await expect(personSearchTool(VALID_QUERY, LOCAL)).rejects.toThrow(
      /rejected the query: invalid date/,
    );
  });

  it("22c. throws a generic error on other non-OK status", async () => {
    mockFetch.mockResolvedValue(makeErrorResponse(500, "Server Error"));
    await expect(personSearchTool(VALID_QUERY, LOCAL)).rejects.toThrow(
      /tree search API error: 500/,
    );
  });

  it("22d. recovers from a transient 429 and returns the search result", async () => {
    mockFetch
      .mockResolvedValueOnce(makeErrorResponse(429, "Too Many Requests"))
      .mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const result = await personSearchTool(VALID_QUERY, LOCAL);
    expect(result.returned).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
