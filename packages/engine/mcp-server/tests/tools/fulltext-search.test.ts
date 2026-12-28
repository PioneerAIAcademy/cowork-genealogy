import { LOCAL } from "../../src/auth/principal.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

import { fulltextSearchTool, fulltextSearchToolSchema, rewriteQueryTerms } from "../../src/tools/fulltext-search.js";
import { NAME_FIELD_RETRY_NOTE, TOO_MANY_RESULTS_NOTE, WORD_LIST_READ_NOTE } from "../../src/utils/fulltext-advice.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { BROWSER_USER_AGENT } from "../../src/constants.js";
import type {
  FSFulltextResponse,
  FSFulltextEntry,
} from "../../src/types/fulltext-search.js";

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

// fulltext_search keeps its helpers (buildUrl/mapEntry/mapFacets/validateInput)
// module-private, so — unlike record-search.test.ts which imports them — these
// tests drive everything through the public entry point and assert the URL the
// tool built (mockFetch.mock.calls) and the mapped response it returned.

function makeOk(body: FSFulltextResponse): {
  ok: true;
  status: 200;
  statusText: "OK";
  json: () => Promise<FSFulltextResponse>;
} {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => body,
  };
}

function emptyBody(): FSFulltextResponse {
  return { results: 0, index: 0, entries: [] };
}

function flynnEntry(): FSFulltextEntry {
  return {
    id: "3:1:3Q9M-CSNL-S98H-M",
    sourceUrl: "https://www.familysearch.org/ark:/61903/3:1:3Q9M-CSNL-S98H-M",
    collectionId: "2221234",
    collectionTitle: "Ireland Catholic Parish Registers",
    groupName: "000000123",
    creators: ["Doe, J. A.", "Roe, Richard, 1801-1870", "Doe, J. A.", " ", "-"], // repeat, blank, dash -> dropped
    custodians: [" Archivo Nacional (Costa Rica) ", "Archivo Nacional (Costa Rica)", "", "Государственный архив", "."], // trimmed; repeat, blank, "." -> dropped; non-Latin kept
    volumes: ["-", "ES.4013.AHPAL-P-5914", "---", "5009"], // dash-only placeholders -> dropped
    content: {
      title: "Last Will and Testament of Patrick Flynn",
      recordDate: "1849",
      recordType: "Probate",
      recordPlace: "Tipperary, Ireland",
      textDocument: "...full transcript text...",
      entities: [
        { type: "NAME", value: "Patrick Flynn" },
        { type: "NAME", value: "Mary Flynn" },
        { type: "NAME", value: "Patrick Flynn" }, // duplicate -> deduped
        { type: "PLACE", value: "Tipperary" },
        { type: "PLACE", value: "Tipperary" }, // duplicate -> deduped
        { type: "DATE", value: "1849" },
        { type: "OTHER", value: "ignored" }, // not NAME/PLACE/DATE -> dropped
      ],
      // Bare matched terms, not marked-up snippets -- confirmed against a
      // live upstream response; the old "<em>"-wrapped assumption here
      // never matched what production actually sends.
      highlightTexts: ["Patrick", "Flynn", "Flynn Patrick"],
    },
  };
}

describe("fulltextSearchTool happy path", () => {
  it("1. returns mapped results with totals, offset, and hasMore", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOk({
        results: 87,
        index: 0,
        entries: [flynnEntry()],
        links: { next: { href: "https://...&offset=5" } },
      })
    );

    const result = await fulltextSearchTool({ keywords: "+Patrick +Flynn" }, LOCAL);

    expect(result.totalResults).toBe(87);
    expect(result.returned).toBe(1);
    expect(result.offset).toBe(0);
    expect(result.hasMore).toBe(true);
    expect(result.results[0].id).toBe("ark:/61903/3:1:3Q9M-CSNL-S98H-M");
  });

  it("2. echoes the supplied query fields, dropping undefined", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    const result = await fulltextSearchTool({
      keywords: "Flynn",
      count: 5,
      includeFacets: true,
    }, LOCAL);
    expect(result.query).toMatchObject({
      keywords: "Flynn",
      count: 5,
      includeFacets: true,
    });
    expect(result.query).not.toHaveProperty("name");
  });
});

// Issue #1988 fault 3: the agent ran fulltext_search against an image group
// volume_search had already returned with `fulltextSearchable: false`, got the
// only possible answer, and recorded the guaranteed zero as evidence of absence.
describe("fulltextSearchTool not-full-text-searchable note", () => {
  const GROUP = "005156041_012_M9V3-BYG";
  // The searchability endpoint answers with the ids that ARE searchable.
  const searchableIds = (ids: string[]) => makeOk({ ids } as never);

  it("flags a nil on a group the endpoint omits from the searchable set", async () => {
    mockFetch
      .mockResolvedValueOnce(makeOk(emptyBody()))
      .mockResolvedValueOnce(searchableIds([]));

    const out = await fulltextSearchTool(
      { keywords: "+Dixon", imageGroupNumber: GROUP },
      LOCAL
    );
    expect(out.notFulltextSearchable).toContain("not full-text searchable");
    expect(out.notFulltextSearchable).toContain("Do not record it as a negative finding");
  });

  it("stays silent on a nil when the group IS searchable", async () => {
    mockFetch
      .mockResolvedValueOnce(makeOk(emptyBody()))
      .mockResolvedValueOnce(searchableIds([GROUP]));

    const out = await fulltextSearchTool(
      { keywords: "+Dixon", imageGroupNumber: GROUP },
      LOCAL
    );
    expect(out.notFulltextSearchable).toBeUndefined();
  });

  // `null` from the lookup is UNKNOWN. Treating it as false would label a
  // perfectly good nil as a volume problem.
  it("stays silent when the searchability lookup itself fails", async () => {
    mockFetch
      .mockResolvedValueOnce(makeOk(emptyBody()))
      .mockResolvedValueOnce({ ok: false, status: 503, statusText: "Unavailable", json: async () => ({}) });

    const out = await fulltextSearchTool(
      { keywords: "+Dixon", imageGroupNumber: GROUP },
      LOCAL
    );
    expect(out.notFulltextSearchable).toBeUndefined();
  });

  // An EMPTY imageGroupNumber is not a scoped search: `buildUrl` gates the
  // `q.groupName` filter on truthiness, so "" searches the whole corpus. Gated
  // on `!== undefined` the note fired anyway, telling the caller a full-corpus
  // nil was a fact about a volume that was never in the query.
  it("treats an empty imageGroupNumber as unscoped: no lookup, no note", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));

    const out = await fulltextSearchTool(
      { keywords: "+Dixon", imageGroupNumber: "" },
      LOCAL
    );
    expect(out.notFulltextSearchable).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(String(mockFetch.mock.calls[0][0])).not.toContain("q.groupName");
  });

  // The compounding failure: with projectPath, both notes fire and contradict.
  // `nilSearchNeedsLog` says record the negative; `notFulltextSearchable` says
  // do not. The more specific one wins and a real finding is discarded.
  it("does not call an unscoped nil (an empty imageGroupNumber) unsearchable", async () => {
    // The searchability response IS mocked, so that under the old `!== undefined`
    // gate the lookup succeeds and the note really does fire. Without it the
    // lookup would fail, return UNKNOWN, and this test would pass on the bug.
    mockFetch
      .mockResolvedValueOnce(makeOk(emptyBody()))
      .mockResolvedValueOnce(makeOk({ ids: [] } as never));

    const out = await fulltextSearchTool(
      { keywords: "+Dixon", imageGroupNumber: "" },
      LOCAL
    );
    expect(out.notFulltextSearchable).toBeUndefined();
  });

  it("does not look searchability up at all when no imageGroupNumber was given", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));

    const out = await fulltextSearchTool({ keywords: "+Dixon" }, LOCAL);
    expect(out.notFulltextSearchable).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  // The extra upstream leg is bounded to the case the note is for.
  it("does not look searchability up when the search returned rows", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOk({ results: 1, index: 0, entries: [flynnEntry()] })
    );

    const out = await fulltextSearchTool(
      { keywords: "+Flynn", imageGroupNumber: GROUP },
      LOCAL
    );
    expect(out.notFulltextSearchable).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("fulltextSearchTool param mapping", () => {
  async function urlFor(
    input: Parameters<typeof fulltextSearchTool>[0]
  ): Promise<string> {
    // This invocation's OWN first call. Not the run's last, because a nil on an
    // `imageGroupNumber` search makes a second request to the searchability
    // endpoint; and not index 0, because the mock is not reset between the two
    // urlFor calls some of these tests make.
    const before = mockFetch.mock.calls.length;
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    await fulltextSearchTool(input, LOCAL);
    return mockFetch.mock.calls[before][0] as string;
  }

  it("3. maps every q.* and f.* param", async () => {
    const url = await urlFor({
      keywords: "Flynn",
      name: "Patrick Flynn",
      place: "Tipperary",
      collectionId: "2221234",
      imageGroupNumber: "004010852",
      yearFrom: 1840,
      yearTo: 1850,
      recordType: "Probate",
      recordPlace0: "1",
      recordPlace1: "1,Ireland",
      recordPlace2: "1,Ireland,Tipperary",
      recordPlace3: "1,Ireland,Tipperary,Nenagh",
    });
    expect(url).toContain("q.text=Flynn");
    expect(url).toContain(`q.fullName=${encodeURIComponent("+Patrick +Flynn")}`);
    expect(url).toContain("q.recordPlace=Tipperary");
    expect(url).toContain("f.collectionId=2221234");
    expect(url).toContain("q.groupName=004010852");
    expect(url).toContain("q.recordYear.from=1840");
    expect(url).toContain("q.recordYear.to=1850");
    expect(url).not.toContain("recordYear0");
    expect(url).not.toContain("recordYear1");
    expect(url).toContain("f.recordType0=Probate");
    expect(url).toContain("f.recordPlace0=1");
    expect(url).toContain("f.recordPlace1=1%2CIreland");
    expect(url).toContain("f.recordPlace2=1%2CIreland%2CTipperary");
    expect(url).toContain("f.recordPlace3=1%2CIreland%2CTipperary%2CNenagh");
  });

  it("4. sends default count=5, offset=0 and m.queryRequireDefault=on", async () => {
    const url = await urlFor({ keywords: "Flynn" });
    expect(url).toContain("count=5");
    expect(url).toContain("offset=0");
    expect(url).toContain("m.queryRequireDefault=on");
  });

  it("5. count and offset overrides land in the URL", async () => {
    const url = await urlFor({ keywords: "Flynn", count: 25, offset: 50 });
    expect(url).toContain("count=25");
    expect(url).toContain("offset=50");
  });

  it("5b. count 50, the maximum, is sent as given", async () => {
    const url = await urlFor({ keywords: "Flynn", count: 50 });
    expect(url).toContain("count=50");
  });

  it("6. includeFacets adds m.defaultFacets=on; default omits it", async () => {
    const withFacets = await urlFor({ keywords: "Flynn", includeFacets: true });
    expect(withFacets).toContain("m.defaultFacets=on");
    const without = await urlFor({ keywords: "Flynn" });
    expect(without).not.toContain("m.defaultFacets");
  });

  it("7. URL-encodes Lucene operator/phrase syntax", async () => {
    const q = '+"Last Will" +Flynn';
    const url = await urlFor({ keywords: q });
    expect(url).toContain(`q.text=${encodeURIComponent(q)}`);
  });
});

describe("fulltextSearchTool input validation", () => {
  it("8. throws when no query field is supplied and never calls fetch", async () => {
    await expect(fulltextSearchTool({}, LOCAL)).rejects.toThrow(
      /At least one of keywords, name, place, nlQuery, or imageGroupNumber/
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("9. accepts a query via any single field (imageGroupNumber alone)", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    await expect(
      fulltextSearchTool({ imageGroupNumber: "004010852" }, LOCAL)
    ).resolves.toBeDefined();
  });

  it("10. throws when count is out of 1..50 or non-integer", async () => {
    await expect(
      fulltextSearchTool({ keywords: "x", count: 0 }, LOCAL)
    ).rejects.toThrow(/count must be between 1 and 50\. For more results, page with offset/);
    await expect(
      fulltextSearchTool({ keywords: "x", count: 51 }, LOCAL)
    ).rejects.toThrow(/count must be between 1 and 50\. For more results, page with offset/);
    await expect(
      fulltextSearchTool({ keywords: "x", count: 100 }, LOCAL)
    ).rejects.toThrow(/count must be between 1 and 50/);
    await expect(
      fulltextSearchTool({ keywords: "x", count: 1.5 }, LOCAL)
    ).rejects.toThrow(/count must be between 1 and 50/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("11. throws when offset is negative or non-integer", async () => {
    await expect(
      fulltextSearchTool({ keywords: "x", offset: -1 }, LOCAL)
    ).rejects.toThrow(/offset must be non-negative/);
    await expect(
      fulltextSearchTool({ keywords: "x", offset: 2.5 }, LOCAL)
    ).rejects.toThrow(/offset must be non-negative/);
  });

  it("12. throws when yearFrom and yearTo are not supplied together", async () => {
    await expect(
      fulltextSearchTool({ keywords: "x", yearFrom: 1840 }, LOCAL)
    ).rejects.toThrow(/yearFrom and yearTo must be provided together/);
    await expect(
      fulltextSearchTool({ keywords: "x", yearTo: 1850 }, LOCAL)
    ).rejects.toThrow(/yearFrom and yearTo must be provided together/);
  });

  it("13. throws when yearFrom > yearTo", async () => {
    await expect(
      fulltextSearchTool({ keywords: "x", yearFrom: 1850, yearTo: 1840 }, LOCAL)
    ).rejects.toThrow(/yearFrom must be <= yearTo/);
  });

  it("14. accepts an equal year pair", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    await expect(
      fulltextSearchTool({ keywords: "x", yearFrom: 1849, yearTo: 1849 }, LOCAL)
    ).resolves.toBeDefined();
  });

  it("15b. refuses plain text on recordPlace1", async () => {
    await expect(
      fulltextSearchTool({ keywords: "x", recordPlace1: "New Hampshire" }, LOCAL)
    ).rejects.toThrow(/recordPlace1 value "New Hampshire" is not in the required facet form/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("15c. accepts facet-form recordPlace1", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    await expect(
      fulltextSearchTool({ keywords: "x", recordPlace1: "10,New Hampshire" }, LOCAL)
    ).resolves.toBeDefined();
    expect(String(mockFetch.mock.calls[0][0])).toContain("f.recordPlace1=10%2CNew%20Hampshire");
  });

  it("15d. refuses empty string on recordPlace1", async () => {
    await expect(
      fulltextSearchTool({ keywords: "x", recordPlace1: "" }, LOCAL)
    ).rejects.toThrow(/recordPlace1 value "" is not in the required facet form/);
  });

  it("15e. refuses comma-only on recordPlace0", async () => {
    await expect(
      fulltextSearchTool({ keywords: "x", recordPlace0: "," }, LOCAL)
    ).rejects.toThrow(/recordPlace0 value "," is not in the required facet form/);
  });

  it("15f. accepts bare numeric on recordPlace0", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    await expect(
      fulltextSearchTool({ keywords: "x", recordPlace0: "10" }, LOCAL)
    ).resolves.toBeDefined();
  });

  it("15g. refuses wrong level: recordPlace0 with comma segment", async () => {
    await expect(
      fulltextSearchTool({ keywords: "x", recordPlace0: "10,Alabama" }, LOCAL)
    ).rejects.toThrow(/recordPlace0 value "10,Alabama" is not in the required facet form/);
  });

  it("15h. refuses wrong level: recordPlace1 with no comma segment", async () => {
    await expect(
      fulltextSearchTool({ keywords: "x", recordPlace1: "10" }, LOCAL)
    ).rejects.toThrow(/recordPlace1 value "10" is not in the required facet form/);
  });
});

describe("fulltextSearchTool refuses + on terms joined by OR (#5243)", () => {
  const refused = [
    '+"Samuel D. Robinson" OR +"Samuel D Robinson" OR +"Saml D Robinson"',
    "+Robinson OR +Robison",
    "+Robinson || +Robison",
    '+"Samuel D Robinson" OR "Saml D Robinson"',
    'Robinson OR +Robison',
    '+Waskom +"Saml D Robinson" OR +Robison',
  ];
  for (const keywords of refused) {
    it(`refuses keywords ${keywords} and never calls fetch`, async () => {
      await expect(fulltextSearchTool({ keywords }, LOCAL)).rejects.toThrow(
        /keywords puts \+ on a term joined by OR\. OR does nothing beside a \+ term.*send them with no \+ at all.*run one search per spelling/
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });
  }

  it("refuses the same in place", async () => {
    await expect(fulltextSearchTool({ keywords: "+Robinson", place: "+Yazoo OR +Amite" }, LOCAL)).rejects.toThrow(
      /^place puts \+ on a term joined by OR/
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  const sent = [
    '+("John Smith" OR "Jno Smith")',
    '"Samuel D Robinson" OR "Saml D Robinson"',
    '+Waskom +("Saml D Robinson" OR Robison)',
    '+"Robinson OR Robison" +Yazoo',
    "+Patrick +Flynn",
    "Robinson or +Robison",
  ];
  for (const keywords of sent) {
    it(`sends keywords ${keywords}`, async () => {
      mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
      await expect(fulltextSearchTool({ keywords }, LOCAL)).resolves.toBeDefined();
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  }

  it("sends a name with OR, and a place OR with no +", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    await expect(fulltextSearchTool({ name: "Samuel OR Saml Robinson", place: "Yazoo OR Amite" }, LOCAL)).resolves.toBeDefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("fulltextSearchTool natural-language query", () => {
  it("15. emits the nlQuery param and the X-FS-Feature-Tag header", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    const q = "Search for John Doe born in Austria";
    await fulltextSearchTool({ nlQuery: q }, LOCAL);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain(`nlQuery=${encodeURIComponent(q)}`);
    const headers = new Headers(init.headers as HeadersInit);
    expect(headers.get("X-FS-Feature-Tag")).toBe("search_naturalLanguageSupport");
  });

  it("16. omits the feature header for a non-nlQuery search", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    await fulltextSearchTool({ keywords: "Flynn" }, LOCAL);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers as HeadersInit);
    expect(headers.get("X-FS-Feature-Tag")).toBeNull();
  });
});

describe("fulltextSearchTool error propagation", () => {
  it("17. propagates the auth error and never calls fetch", async () => {
    mockedGetValidToken.mockReset();
    mockedGetValidToken.mockRejectedValueOnce(
      new Error(
        "User is not logged in to FamilySearch. Call the login tool to authenticate."
      )
    );
    await expect(
      fulltextSearchTool({ keywords: "Flynn" }, LOCAL)
    ).rejects.toThrow(/not logged in/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("18. throws re-authenticate guidance on 401", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
    });
    await expect(fulltextSearchTool({ keywords: "Flynn" }, LOCAL)).rejects.toThrow(
      /session expired; call the login tool/
    );
  });

  it("19. a 403 with the firewall's errorCode 15 body says the firewall blocked it, names no cause, and carries the body", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      text: async () => JSON.stringify({ incidentId: "1234-5678", hostName: "x", errorCode: "15", description: "This request was blocked by our security service" }),
    });
    const msg = ((await fulltextSearchTool({ keywords: "Flynn" }, LOCAL).catch((e: Error) => e)) as Error).message;
    expect(msg).toContain("blocked the request");
    expect(msg).toContain("1234-5678");
    expect(msg).not.toMatch(/User-Agent|unmodified build/);
  });

  it("19b. any other 403 is a refusal that carries the body, not a build fault (#4707)", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      text: async () => "Access denied",
    });
    const err = await fulltextSearchTool({ keywords: "Flynn" }, LOCAL).catch((e: Error) => e);
    const msg = (err as Error).message;
    expect(msg).toMatch(/FamilySearch refused this full-text search \(403\)/);
    expect(msg).toMatch(/NOT an empty result — coverage is unknown/);
    expect(msg).toContain("(status 403; body: Access denied)");
    expect(msg).not.toMatch(/WAF|User-Agent|unmodified build/);
  });

  it("20. throws query-syntax guidance with body detail on 400", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      text: async () => "unbalanced quote",
    });
    await expect(
      fulltextSearchTool({ keywords: 'Flynn"' }, LOCAL)
    ).rejects.toThrow(/rejected the query \(400\)[\s\S]*Detail: unbalanced quote/);
  });

  it("21. falls back to a generic 400 message (no Detail clause) when the body can't be read", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      text: async () => {
        throw new Error("no body");
      },
    });
    const settled = await fulltextSearchTool({ keywords: "Flynn" }, LOCAL).catch(
      (e) => e as Error
    );
    // Assert it actually rejected before reading `.message`. Without this the
    // union `FulltextSearchResponse | Error` is never narrowed, and a run that
    // wrongly RESOLVED would compare `undefined` against the regex and pass.
    expect(settled).toBeInstanceOf(Error);
    const err = settled as Error;
    expect(err.message).toMatch(/rejected the query \(400\)/);
    expect(err.message).not.toContain("Detail:");
  });

  it("21b. a 429 that outlasts the retries says to wait and try again, and that it is not an empty result", async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      statusText: "Too Many Requests",
      headers: new Headers(),
    });
    const err = await fulltextSearchTool({ keywords: "Flynn" }, LOCAL).catch((e: Error) => e);
    expect((err as Error).message).toBe(
      "FamilySearch rate limit reached and did not clear within the retry budget. " +
        "This is NOT an empty result — coverage is unknown. Wait a minute and try again."
    );
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("22. throws a generic message for other non-OK statuses", async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      headers: new Headers(),
    });
    await expect(fulltextSearchTool({ keywords: "Flynn" }, LOCAL)).rejects.toThrow(
      /full-text search error: 500 Internal Server Error/
    );
  });
});

describe("fulltextSearchTool response shaping", () => {
  it("23. normalizes the record id and partitions/dedupes entities", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOk({ results: 1, index: 0, entries: [flynnEntry()] })
    );
    const result = await fulltextSearchTool({ keywords: "Flynn" }, LOCAL);
    const r = result.results[0];
    expect(r.id).toBe("ark:/61903/3:1:3Q9M-CSNL-S98H-M");
    expect(r.names).toEqual(["Patrick Flynn", "Mary Flynn"]); // deduped, OTHER dropped
    expect(r.places).toEqual(["Tipperary"]);
    expect(r.dates).toEqual(["1849"]);
    expect(r.highlightTerms).toEqual(["Patrick", "Flynn", "Flynn Patrick"]);
    // Exactly the FamilySearch origin plus the id, so it is dropped.
    expect(r.sourceUrl).toBeUndefined();
    expect(r.collectionId).toBe("2221234");
    expect(r.collectionTitle).toBe("Ireland Catholic Parish Registers");
    expect(r.imageGroupNumber).toBe("000000123");
    expect(r.creators).toEqual(["Doe, J. A.", "Roe, Richard, 1801-1870"]);
    expect(r.custodians).toEqual(["Archivo Nacional (Costa Rica)", "Государственный архив"]);
    expect(r.volumes).toEqual(["ES.4013.AHPAL-P-5914", "5009"]);
    expect("groupName" in r).toBe(false);
    expect("collections" in result).toBe(false);
    expect(r.title).toBe("Last Will and Testament of Patrick Flynn");
    expect(r.recordDate).toBe("1849");
    expect(r.recordType).toBe("Probate");
    expect(r.recordPlace).toBe("Tipperary, Ireland");
  });

  it("23b. leaves out imageGroupNumber, creators, custodians and volumes when upstream sends none, a wrong shape or only placeholders", async () => {
    const bare: FSFulltextEntry = { id: "3:1:AAAA-BBBB-CCCC" };
    const odd = {
      id: "3:1:AAAA-BBBB-DDDD",
      groupName: 123,
      creators: "Doe, J. A.",
      custodians: "Archivo Nacional (Costa Rica)",
      volumes: 5009,
    } as unknown as FSFulltextEntry;
    const placeholders = {
      id: "3:1:AAAA-BBBB-EEEE",
      creators: ["-", " "],
      custodians: ["---", "", 7],
      volumes: ["-", "---", " ", ".", "--", "?"],
    } as unknown as FSFulltextEntry;
    mockFetch.mockResolvedValueOnce(makeOk({ results: 3, index: 0, entries: [bare, odd, placeholders] }));
    const result = await fulltextSearchTool({ keywords: "Flynn" }, LOCAL);
    expect(result.results).toHaveLength(3);
    for (const r of result.results) {
      expect("imageGroupNumber" in r).toBe(false);
      expect("creators" in r).toBe(false);
      expect("custodians" in r).toBe(false);
      expect("volumes" in r).toBe(false);
    }
  });

  it("24. normalizes a resolver-URL id to the bare ARK form", async () => {
    const entry: FSFulltextEntry = {
      id: "https://www.familysearch.org/ark:/61903/3:2:ABCD-1234",
    };
    mockFetch.mockResolvedValueOnce(makeOk({ results: 1, entries: [entry] }));
    const r = (await fulltextSearchTool({ keywords: "x" }, LOCAL)).results[0];
    expect(r.id).toBe("ark:/61903/3:2:ABCD-1234");
  });

  it("25. omits empty entity arrays and absent optional fields", async () => {
    const entry: FSFulltextEntry = {
      id: "3:1:BARE-ONLY",
      content: { entities: [], highlightTexts: [] },
    };
    mockFetch.mockResolvedValueOnce(makeOk({ results: 1, entries: [entry] }));
    const r = (await fulltextSearchTool({ keywords: "x" }, LOCAL)).results[0];
    expect(r.id).toBe("ark:/61903/3:1:BARE-ONLY");
    expect(r.names).toBeUndefined();
    expect(r.places).toBeUndefined();
    expect(r.dates).toBeUndefined();
    expect(r.highlightTerms).toBeUndefined();
    expect(r.title).toBeUndefined();
  });

  it("26. drops entries without an id and counts only the survivors", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOk({
        results: 2,
        index: 0,
        entries: [{ content: {} }, flynnEntry()],
      })
    );
    const result = await fulltextSearchTool({ keywords: "Flynn" }, LOCAL);
    expect(result.returned).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0].id).toBe("ark:/61903/3:1:3Q9M-CSNL-S98H-M");
  });

  it("27. returns an empty result set with hasMore=false", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    const result = await fulltextSearchTool({ keywords: "Nobody" }, LOCAL);
    expect(result.results).toEqual([]);
    expect(result.returned).toBe(0);
    expect(result.hasMore).toBe(false);
    expect(result.totalResults).toBe(0);
  });

  it("28. falls back to input.offset when the response omits index", async () => {
    mockFetch.mockResolvedValueOnce(makeOk({ results: 5, entries: [] }));
    const result = await fulltextSearchTool({ keywords: "Flynn", offset: 20 }, LOCAL);
    expect(result.offset).toBe(20);
  });

  it("29. uses the response index over input.offset when present", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOk({ results: 5, index: 10, entries: [] })
    );
    const result = await fulltextSearchTool({ keywords: "Flynn", offset: 20 }, LOCAL);
    expect(result.offset).toBe(10);
  });
});

describe("fulltextSearchTool facets", () => {
  function facetBody(): FSFulltextResponse {
    return {
      results: 1,
      index: 0,
      entries: [],
      facets: [
        {
          count: 3,
          displayName: "Collection",
          facets: [
            { count: 10, displayName: "Ireland Wills", params: "c.collectionId=on&f.collectionId=111" },
            { count: 5, displayName: "" }, // no displayName -> filtered out
            { count: 2 }, // no displayName -> filtered out
          ],
        },
        {
          count: 0,
          displayName: "Empty Group",
          facets: [], // empty nested -> whole group filtered out
        },
        {
          count: 1,
          facets: [{ count: 1, displayName: "x" }], // group has no displayName -> filtered out
        },
      ],
    };
  }

  it("30. shapes facets, filtering groups and items without a displayName", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(facetBody()));
    const result = await fulltextSearchTool({
      keywords: "Flynn",
      includeFacets: true,
    }, LOCAL);
    expect(result.facets).toHaveLength(1);
    const group = result.facets![0];
    expect(group.name).toBe("Collection");
    expect(group.count).toBe(3);
    expect(group.items).toEqual([
      { name: "Ireland Wills", count: 10, filterParam: "111" },
    ]);
  });

  it("31. excludes facet items with no params from the output", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOk({
        results: 1,
        entries: [],
        facets: [
          { count: 1, displayName: "Year", facets: [{ count: 1, displayName: "1849" }] },
        ],
      })
    );
    const result = await fulltextSearchTool({
      keywords: "Flynn",
      includeFacets: true,
    }, LOCAL);
    expect(result.facets![0].items).toHaveLength(0);
  });

  it("32. caps facet items to 20", async () => {
    const items = Array.from({ length: 25 }, (_, i) => ({
      count: i,
      displayName: `c${i}`,
      params: `f.c=${i}`,
    }));
    mockFetch.mockResolvedValueOnce(
      makeOk({
        results: 1,
        entries: [],
        facets: [{ count: 25, displayName: "Place", facets: items }],
      })
    );
    const result = await fulltextSearchTool({
      keywords: "Flynn",
      includeFacets: true,
    }, LOCAL);
    expect(result.facets![0].items).toHaveLength(20);
  });

  it("33. omits facets entirely when includeFacets is not set", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(facetBody()));
    const result = await fulltextSearchTool({ keywords: "Flynn" }, LOCAL);
    expect(result.facets).toBeUndefined();
  });

  it("33b. extracts the f.* value from compound Place facet params", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOk({
        results: 1,
        entries: [],
        facets: [
          {
            count: 1,
            displayName: "Place",
            facets: [
              { count: 42, displayName: "Alabama", params: "c.recordPlace1=on&f.recordPlace0=10" },
            ],
          },
        ],
      })
    );
    const result = await fulltextSearchTool({
      keywords: "Flynn",
      includeFacets: true,
    }, LOCAL);
    expect(result.facets![0].items).toEqual([
      { name: "Alabama", count: 42, filterParam: "10" },
    ]);
  });
});

describe("fulltextSearchTool holds no project state, and compacts every answer (#4961)", () => {
  it("returns no staging fields, even given a stale projectPath", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    const result = await fulltextSearchTool(
      { keywords: "+Flynn", ...({ projectPath: "/tmp/old-project" } as object) },
      LOCAL,
    );
    for (const key of ["staged", "stagingError", "unloggedSearches", "nilSearchNeedsLog"]) {
      expect(result).not.toHaveProperty(key);
    }
  });

  it("tells the caller to quote a full name, and shows no example that splits one", () => {
    const props = fulltextSearchToolSchema.inputSchema.properties as Record<string, { description?: string }>;
    const text = props.keywords?.description ?? "";
    expect(text).toContain("so quote a full name");
    expect(text).toContain('+"Patrick Flynn"');
    expect(text).not.toMatch(/\+Patrick\s+\+Flynn/);
  });

  it("says a result naming another collection is still in the collection filtered for", () => {
    const props = fulltextSearchToolSchema.inputSchema.properties as Record<string, { description?: string }>;
    const text = props.collectionId?.description ?? "";
    expect(text).toContain("A page is filed in several collections");
    expect(text).toContain("still in the one filtered for");
    expect(text).toContain("includeFacets: true lists the collections");
    expect(text).not.toContain("every collection");
  });

  it("says a hit is judged by opening it, not by its triage stub alone", () => {
    const text = fulltextSearchToolSchema.description;
    expect(text).toContain("triage stub");
    expect(text).toContain("judge a hit by opening it with image_read");
    expect(text).toContain("not by its title, names or places alone");
    expect(text).toContain("not thereby a different person");
  });

  it("declares no project input of its own", () => {
    const props = fulltextSearchToolSchema.inputSchema.properties as Record<string, { description?: string }>;
    expect(props.projectPath).toBeUndefined();
  });

  it("34b. strips inline textDocument, keeping triage stubs", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOk({ results: 1, index: 0, entries: [flynnEntry()] })
    );
    const result = await fulltextSearchTool({ keywords: "Flynn" }, LOCAL);
    // The 79–136 KB overflow driver is gone from the inline copy...
    expect(result.results[0]?.textDocument).toBeUndefined();
    // ...but the light triage fields survive for in-context ranking.
    expect(result.results[0]?.names).toContain("Patrick Flynn");
    expect(result.results[0]?.title).toBe(
      "Last Will and Testament of Patrick Flynn"
    );
    expect(result.results[0]?.recordType).toBe("Probate");
  });

  it("34c. compacts a page of long transcripts", async () => {
    // Two long deed transcripts with no project came to 51k live.
    const entries = [0, 1].map((i) => {
      const e = flynnEntry();
      e.id = `3:1:LONG-DEED-${i}`;
      e.content!.textDocument = "witness whereof ".repeat(2300);
      e.content!.entities = Array.from({ length: 80 }, (_, k) => ({
        type: "NAME",
        value: `Given${k} Surname${k}`,
      }));
      return e;
    });
    mockFetch.mockResolvedValueOnce(makeOk({ results: 2, index: 0, entries }));
    const result = await fulltextSearchTool({ keywords: "Flynn", count: 2 }, LOCAL);
    expect(result.staged).toBeUndefined();
    for (const r of result.results) {
      expect(r.textDocument).toBeUndefined();
      expect(r.names).toHaveLength(60);
      expect(r.namesCount).toBe(80);
    }
    expect(JSON.stringify(result).length).toBeLessThan(10_000);
  });

  it("36. returns no staged handle when projectPath is omitted", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOk({ results: 1, index: 0, entries: [flynnEntry()] })
    );
    const result = await fulltextSearchTool({ keywords: "Flynn" }, LOCAL);
    expect(result.staged).toBeUndefined();
  });
});

describe("fulltextSearchTool request headers", () => {
  it("41. entries that fail mapping leave results empty while totalResults keeps the matches", async () => {
    // `mapEntry` returns null on a missing `entry.id`. An empty `results` then
    // means nothing survived mapping, not that the search found nothing —
    // `totalResults` is independent and non-zero here.
    mockFetch.mockResolvedValueOnce(
      makeOk({ results: 812, index: 0, entries: [{} as FSFulltextEntry] })
    );

    const result = await fulltextSearchTool({ keywords: "Flynn" }, LOCAL);

    expect(result.results).toHaveLength(0);
    expect(result.totalResults).toBe(812);
  });

  it("42. a filter-free keywords nil carries nameFieldRetry; a filtered one does not", async () => {
    mockFetch.mockResolvedValueOnce(makeOk({ results: 0, index: 0, entries: [] }));
    const bare = await fulltextSearchTool({ keywords: "+Flynn +Schuylkill" }, LOCAL);
    expect(bare.nameFieldRetry).toBe(NAME_FIELD_RETRY_NOTE);
    expect(bare.tooManyResults).toBeUndefined();

    mockFetch.mockResolvedValueOnce(makeOk({ results: 0, index: 0, entries: [] }));
    const filtered = await fulltextSearchTool({ keywords: "+Flynn", place: "Schuylkill, Pennsylvania" }, LOCAL);
    expect(filtered.nameFieldRetry).toBeUndefined();
  });

  it("43. over 500 results carries tooManyResults before results", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOk({ results: 847, index: 0, entries: [flynnEntry()] })
    );

    const result = await fulltextSearchTool({ keywords: "+Flynn" }, LOCAL);

    expect(result.tooManyResults).toBe(TOO_MANY_RESULTS_NOTE);
    const keys = Object.keys(result);
    expect(keys.indexOf("tooManyResults")).toBeLessThan(keys.indexOf("results"));
    expect(result.totalResults).toBe(847);
  });

  it("44. an accented query carries wordListRead before results", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOk({ results: 1, index: 0, entries: [flynnEntry()] })
    );

    const result = await fulltextSearchTool({ keywords: '+"José María García"' }, LOCAL);

    expect(result.wordListRead).toBe(WORD_LIST_READ_NOTE);
    const keys = Object.keys(result);
    expect(keys.indexOf("wordListRead")).toBeLessThan(keys.indexOf("results"));
  });

  it("37. sends Bearer auth, JSON Accept, and the browser User-Agent", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    await fulltextSearchTool({ keywords: "Flynn" }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers as HeadersInit);
    expect(headers.get("Authorization")).toBe("Bearer test-token");
    expect(headers.get("Accept")).toBe("application/json");
    expect(headers.get("User-Agent")).toBe(BROWSER_USER_AGENT);
  });
});

describe("fulltextSearchTool name field", () => {
  it("38. requires every name term in q.fullName", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    await fulltextSearchTool({ name: "Elizabeth Martin" }, LOCAL);
    const url = mockFetch.mock.calls[0][0] as string;
    const fullNameParam = decodeURIComponent(
      url.match(/q\.fullName=([^&]+)/)?.[1] ?? ""
    );
    expect(fullNameParam).toBe("+Elizabeth +Martin");
    expect(url).not.toContain("q.fullName.boost");
    expect(url).toContain("m.queryRequireDefault=on");
  });

  it("38b. name coexists with other parameters", async () => {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    await fulltextSearchTool({
      name: "Elizabeth Martin",
      keywords: "will testament",
      place: "Tipperary",
    }, LOCAL);
    const url = mockFetch.mock.calls[0][0] as string;
    expect(url).toContain("q.text=will%20testament");
    expect(url).toContain("q.recordPlace=Tipperary");
    const fullNameParam = decodeURIComponent(
      url.match(/q\.fullName=([^&]+)/)?.[1] ?? ""
    );
    expect(fullNameParam).toBe("+Elizabeth +Martin");
  });
});

describe("fulltextSearchTool query rewriting", () => {
  async function paramsFor(input: Parameters<typeof fulltextSearchTool>[0]): Promise<URLSearchParams> {
    mockFetch.mockResolvedValueOnce(makeOk(emptyBody()));
    await fulltextSearchTool(input, LOCAL);
    return new URL(mockFetch.mock.calls[0][0] as string).searchParams;
  }

  it("quotes a hyphenated place, keeping its operator outside the quotes", async () => {
    const p = await paramsFor({ keywords: "+Wilkes-Barre", place: "Wilkes-Barre" });
    expect(p.get("q.text")).toBe('+"Wilkes-Barre"');
    expect(p.get("q.recordPlace")).toBe('"Wilkes-Barre"');
  });

  it("keeps a leading exclude on a hyphenated word", async () => {
    const p = await paramsFor({ keywords: "+Flynn -Wilkes-Barre" });
    expect(p.get("q.text")).toBe('+Flynn -"Wilkes-Barre"');
  });

  it("quotes a hyphenated given name and requires each name term", async () => {
    const p = await paramsFor({ name: "Mary-Ann Flynn" });
    expect(p.get("q.fullName")).toBe('+"Mary-Ann" +Flynn');
  });

  it("requires a two-word name", async () => {
    const p = await paramsFor({ name: "Patrick Flynn" });
    expect(p.get("q.fullName")).toBe("+Patrick +Flynn");
  });

  it("leaves a bare initial optional", async () => {
    const p = await paramsFor({ name: "Virginia A. Blackman" });
    expect(p.get("q.fullName")).toBe("+Virginia A. +Blackman");
  });

  it("leaves an already-quoted phrase as it is, and requires it in name", async () => {
    const p = await paramsFor({ keywords: '+"Mary-Ann" Flynn', name: '"Mary-Ann" Flynn' });
    expect(p.get("q.text")).toBe('+"Mary-Ann" Flynn');
    expect(p.get("q.fullName")).toBe('+"Mary-Ann" +Flynn');
  });

  it("sends nlQuery unchanged, including a tree person ID", async () => {
    const p = await paramsFor({ nlQuery: "KD96-TV2" });
    expect(p.get("nlQuery")).toBe("KD96-TV2");
  });

  it("does not quote a wildcard, an edge hyphen, or the rest of a string after a stray quote", () => {
    expect(rewriteQueryTerms("Mary-An* Flynn-", { requireEach: false })).toBe("Mary-An* Flynn-");
    expect(rewriteQueryTerms('+Flynn "Wilkes-Barre', { requireEach: false })).toBe('+Flynn "Wilkes-Barre');
    expect(rewriteQueryTerms('Flynn"', { requireEach: false })).toBe('Flynn"');
  });

  it("does not add + to a name term that already has an operator", () => {
    expect(rewriteQueryTerms("+Patrick -Flynn Mary", { requireEach: true })).toBe("+Patrick -Flynn +Mary");
  });

  it("sends a hyphenated collectionId, imageGroupNumber and recordPlace3 unchanged", async () => {
    const p = await paramsFor({
      keywords: "+Flynn",
      collectionId: "M9J1-3V7",
      imageGroupNumber: "004605080_007_M946-781",
      recordPlace3: "10,Pennsylvania,Luzerne,Wilkes-Barre",
    });
    expect(p.get("f.collectionId")).toBe("M9J1-3V7");
    expect(p.get("q.groupName")).toBe("004605080_007_M946-781");
    expect(p.get("f.recordPlace3")).toBe("10,Pennsylvania,Luzerne,Wilkes-Barre");
  });

  it("leaves the rest of the string as typed after a stray quote inside a word", () => {
    expect(rewriteQueryTerms('Wilkes-Barre" Flynn', { requireEach: true })).toBe('Wilkes-Barre" Flynn');
  });

  it("keeps the operator on an unclosed phrase", () => {
    expect(rewriteQueryTerms('+"Wilkes-Barre', { requireEach: false })).toBe('+"Wilkes-Barre');
  });

  it("quotes a word with an inner +", () => {
    expect(rewriteQueryTerms("A+B", { requireEach: false })).toBe('"A+B"');
  });

  it("leaves an initial without a dot optional", () => {
    expect(rewriteQueryTerms("John Q Adams", { requireEach: true })).toBe("+John Q +Adams");
  });

  it("does not require a token with no letter or digit", () => {
    expect(rewriteQueryTerms("Thomas McKee & wife", { requireEach: true })).toBe("+Thomas +McKee & +wife");
  });
});
