import { LOCAL, connectorPrincipal } from "../../src/auth/principal.js";
import { connectorReauthMessage, REJECTED_TOKEN_MESSAGE } from "../../src/auth/config.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

vi.mock("../../src/tools/external-links-search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/external-links-search.js")>()),
  externalLinkRows: vi.fn(),
}));

import {
  collectionsSearchTool,
  filterByQuery,
  standardPlaceToCollectionsQuery,
  fetchAllCollections,
  clearCollectionsCache,
  configureCollectionsCache,
  collectionCountsById,
  fitToBudget,
  subPlaceTerms,
  collectionCoverage,
  collectionsWithoutNewspaperLinks,
  newspaperLinksFrom,
  ANSWER_CHAR_BUDGET,
  COLLECTION_URL_TEMPLATE,
  NEWSPAPER_LINK_CAP,
} from "../../src/tools/collections-search.js";
import { externalLinkRows } from "../../src/tools/external-links-search.js";
import type { StoredCollectionRow } from "../../src/utils/external-collections-store.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { BROWSER_USER_AGENT } from "../../src/constants.js";
import type {
  Collection,
  CollectionsSearchResult,
  FSCollectionEntry,
  FSCollectionsResponse,
} from "../../src/types/collection.js";
import { callTool } from "../helpers/call-tool.js";

const mockedGetValidToken = vi.mocked(getValidToken);
const mockedLinkRows = vi.mocked(externalLinkRows);

// Mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

// Keep filterByQuery / fetchAllCollections referenced (exported for reuse/tests).
void filterByQuery;
void fetchAllCollections;

// Helper to build a GEDCOMX-wrapped entry matching the real API shape
function makeEntry(opts: {
  id: string;
  title: string;
  placeIds: number[];
  recordCount?: number;
  personCount?: number;
  imageCount?: number;
  startYear?: number;
  endYear?: number;
  typeFacet?: string;
}): FSCollectionEntry {
  return {
    content: {
      gedcomx: {
        collections: [
          {
            id: opts.id,
            title: opts.title,
            content: [
              { count: opts.recordCount ?? 0, resourceType: "http://gedcomx.org/Record" },
              { count: opts.personCount ?? 0, resourceType: "http://gedcomx.org/Person" },
              { count: opts.imageCount ?? 0, resourceType: "http://gedcomx.org/DigitalArtifact#FamilySearch" },
            ],
            searchMetadata: [
              {
                imageCount: opts.imageCount ?? 0,
                recordCount: opts.recordCount ?? 0,
                startYear: opts.startYear,
                endYear: opts.endYear,
                placeIds: opts.placeIds,
                ...(opts.typeFacet ? { typeFacet: opts.typeFacet } : {}),
              },
            ],
          },
        ],
      },
    },
  };
}

beforeEach(() => {
  mockFetch.mockReset();
  mockedGetValidToken.mockReset();
  mockedLinkRows.mockReset();
  // Every test that is not about newspaper links sees the links call fail.
  mockedLinkRows.mockRejectedValue(new Error("no curated links in this test"));
  clearCollectionsCache();
  configureCollectionsCache({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Test fixtures
const mockApiResponse: FSCollectionsResponse = {
  results: 3,
  entries: [
    makeEntry({
      id: "1234",
      title: "Alabama, County Marriages, 1809-1950",
      placeIds: [1, 33],
      recordCount: 524000,
      personCount: 1048000,
      imageCount: 120000,
      startYear: 1809,
      endYear: 1950,
    }),
    makeEntry({
      id: "5678",
      title: "England, Births and Christenings, 1538-1975",
      placeIds: [1, 325],
      recordCount: 300000,
      personCount: 300000,
      imageCount: 0,
      startYear: 1538,
      endYear: 1975,
    }),
    makeEntry({
      id: "9999",
      title: "United States Federal Census, 1790-1950",
      placeIds: [1],
      recordCount: 1000000,
      personCount: 2000000,
      imageCount: 500000,
      startYear: 1790,
      endYear: 1950,
    }),
  ],
};

describe("collectionsSearchTool with standardPlace", () => {
  it("returns collections matching a place name query", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => mockApiResponse,
    });

    const result = await collectionsSearchTool({ standardPlace: "Alabama" }, LOCAL);

    expect(result).not.toHaveProperty("query");
    expect(result.scope).toBe("Alabama");
    expect(result.totalForPlace).toBe(1);
    expect(result.results[0].id).toBe("1234");
  });

  it("converts a US standardPlace to its state before matching titles", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => mockApiResponse,
    });

    const result = await collectionsSearchTool({
      standardPlace: "Birmingham, Jefferson, Alabama, United States",
    }, LOCAL);

    // The tool derived "Alabama" (the state) from the full standardPlace and
    // matched the Alabama collection and the nationwide United States one;
    // England's is out of scope.
    expect(result.scope).toBe("Alabama");
    expect(result.totalForPlace).toBe(2);
    expect(result.results.map((c) => c.id)).toEqual(["1234", "9999"]);
  });

  it("query matching is case-insensitive", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => mockApiResponse,
    });

    const result = await collectionsSearchTool({ standardPlace: "alabama" }, LOCAL);

    expect(result.totalForPlace).toBe(1);
    expect(result.results[0].id).toBe("1234");
  });

  it("returns empty array when query matches no titles", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => mockApiResponse,
    });

    const result = await collectionsSearchTool({ standardPlace: "Narnia" }, LOCAL);

    expect(result.totalForPlace).toBe(0);
    expect(result.results).toEqual([]);
  });

  it("query matches anywhere in the title", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => mockApiResponse,
    });

    const result = await collectionsSearchTool({ standardPlace: "Census" }, LOCAL);

    expect(result.totalForPlace).toBe(1);
    expect(result.results[0].id).toBe("9999");
  });
});

describe("collectionsSearchTool date filter", () => {
  it("keeps only collections whose date range overlaps the window; totalForPlace stays pre-filter", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: 2,
        entries: [
          makeEntry({
            id: "old",
            title: "Census of 1800",
            placeIds: [1],
            startYear: 1800,
            endYear: 1810,
          }),
          makeEntry({
            id: "new",
            title: "Census of 1900",
            placeIds: [1],
            startYear: 1900,
            endYear: 1910,
          }),
        ],
      }),
    });

    const result = await collectionsSearchTool({
      standardPlace: "Census",
      startYear: 1890,
      endYear: 1920,
    }, LOCAL);

    // Both titles match "Census" (totalForPlace: 2); only the 1900 one survives
    // the 1890–1920 window.
    expect(result.totalForPlace).toBe(2);
    expect(result.results).toHaveLength(1);
    expect(result.results[0].id).toBe("new");
  });

  it("rejects endYear < startYear", async () => {
    await expect(
      collectionsSearchTool({ standardPlace: "Census", startYear: 1920, endYear: 1890 }, LOCAL)
    ).rejects.toThrow(/endYear must be greater than or equal to startYear/);
  });
});

describe("standardPlaceToCollectionsQuery", () => {
  it("US standardPlace -> state only (regardless of nesting depth)", () => {
    expect(standardPlaceToCollectionsQuery("Pennsylvania, United States")).toBe("Pennsylvania");
    expect(standardPlaceToCollectionsQuery("Schuylkill, Pennsylvania, United States")).toBe("Pennsylvania");
    expect(
      standardPlaceToCollectionsQuery("Pottsville, Schuylkill, Pennsylvania, United States")
    ).toBe("Pennsylvania");
  });

  it('Canada / Mexico -> "Country, State"', () => {
    expect(standardPlaceToCollectionsQuery("Ontario, Canada")).toBe("Canada, Ontario");
    expect(standardPlaceToCollectionsQuery("Toronto, Ontario, Canada")).toBe("Canada, Ontario");
    expect(standardPlaceToCollectionsQuery("Mérida, Yucatán, Mexico")).toBe("Mexico, Yucatán");
  });

  it("all other countries -> country only", () => {
    expect(standardPlaceToCollectionsQuery("Paris, France")).toBe("France");
    expect(standardPlaceToCollectionsQuery("France")).toBe("France");
  });

  it("a United Kingdom place -> its constituent country; the bare kingdom stays the kingdom", () => {
    expect(standardPlaceToCollectionsQuery("London, England, United Kingdom")).toBe("England");
    expect(standardPlaceToCollectionsQuery("Sheffield, Yorkshire, England, United Kingdom")).toBe("England");
    expect(standardPlaceToCollectionsQuery("Cardiff, Glamorgan, Wales, United Kingdom")).toBe("Wales");
    expect(standardPlaceToCollectionsQuery("Rosskeen, Ross-shire, Scotland, United Kingdom")).toBe("Scotland");
    expect(standardPlaceToCollectionsQuery("Belfast, Antrim, Northern Ireland, United Kingdom")).toBe("Northern Ireland");
    expect(standardPlaceToCollectionsQuery("England, United Kingdom")).toBe("England");
    expect(standardPlaceToCollectionsQuery("United Kingdom")).toBe("United Kingdom");
  });

  it("free-text (non-standardPlace) passes through unchanged", () => {
    expect(standardPlaceToCollectionsQuery("Census")).toBe("Census");
    expect(standardPlaceToCollectionsQuery("Schuylkill County Pennsylvania")).toBe(
      "Schuylkill County Pennsylvania"
    );
  });

  it("country-only US / Canada falls back to the country", () => {
    expect(standardPlaceToCollectionsQuery("United States")).toBe("United States");
    expect(standardPlaceToCollectionsQuery("Canada")).toBe("Canada");
  });
});

describe("collectionsSearchTool error handling", () => {
  it("throws auth error when not authenticated", async () => {
    mockedGetValidToken.mockRejectedValueOnce(
      new Error("User is not logged in to FamilySearch. Call the login tool to authenticate.")
    );

    await expect(collectionsSearchTool({ standardPlace: "Alabama" }, LOCAL)).rejects.toThrow(
      "User is not logged in to FamilySearch. Call the login tool to authenticate."
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("a 401 is a sign-in problem, worded for the caller: the login tool on the desktop, the link on a connector", async () => {
    const unauthorized = { ok: false, status: 401, statusText: "Unauthorized", headers: new Headers() };
    mockedGetValidToken.mockResolvedValue("test-token");
    mockFetch.mockResolvedValue(unauthorized);
    await expect(collectionsSearchTool({ standardPlace: "Alabama" }, LOCAL)).rejects.toThrow(REJECTED_TOKEN_MESSAGE);

    clearCollectionsCache();
    const connector = connectorPrincipal({
      accessToken: "dead-token",
      userId: "u_1",
      config: { webPublicUrl: "https://beta.example" },
    });
    const failure = await collectionsSearchTool({ standardPlace: "Alabama" }, connector).catch((e: Error) => e.message);
    expect(failure).toBe(connectorReauthMessage(connector));
    expect(failure).toContain("https://beta.example/auth/familysearch/login");
  });

  it("throws on non-OK API response", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      headers: new Headers(),
    });

    await expect(collectionsSearchTool({ standardPlace: "Alabama" }, LOCAL)).rejects.toThrow(
      "FamilySearch collections API error: 500 Internal Server Error"
    );
  });

  it("handles malformed API response gracefully", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({}),
    });

    const result = await collectionsSearchTool({ standardPlace: "Alabama" }, LOCAL);

    expect(result.totalForPlace).toBe(0);
    expect(result.results).toEqual([]);
  });

  it("throws when standardPlace is not provided", async () => {
    await expect(collectionsSearchTool({ standardPlace: "" }, LOCAL)).rejects.toThrow(
      /collections_search requires a standardPlace/
    );
  });

  it.each(["recordType", "record_type", "recordTypes", "recordTypeGroup", "recordTypeGroups"])(
    "refuses %s rather than returning the place's whole list unfiltered",
    async (alias) => {
      const r = await callTool("collections_search", {
        standardPlace: "New York, United States",
        [alias]: alias.endsWith("s") ? ["Probate"] : "probate",
      });

      expect(r.isError).toBe(true);
      expect(r.text).toMatch(
        new RegExp(
          `no record-type filter: it lists the place's collections by place and years only, so ${alias} ` +
            "cannot narrow it.*volume_search's recordTypeGroups.*Valid groups: Genealogies, .*Probate",
          "s"
        )
      );
      expect(mockedGetValidToken).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    }
  );
});

describe("collectionsSearchTool field mapping", () => {
  it("maps API response fields to Collection shape", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: 1,
        entries: [
          makeEntry({
            id: "1234",
            title: "Alabama, County Marriages, 1809-1950",
            placeIds: [1, 33],
            recordCount: 524000,
            personCount: 1048000,
            imageCount: 120000,
            startYear: 1809,
            endYear: 1950,
          }),
        ],
      }),
    });

    const result = await collectionsSearchTool({ standardPlace: "Alabama" }, LOCAL);

    // One lean row for every caller: no counts but personCount, no per-row url,
    // and no query echo; the link is the one top-level template.
    expect(result).toEqual({
      collectionUrl: "https://www.familysearch.org/search/collection/{id}",
      scope: "Alabama",
      totalForPlace: 1,
      results: [
        {
          id: "1234",
          title: "Alabama, County Marriages, 1809-1950",
          dateRange: "1809-1950",
          personCount: 1048000,
        },
      ],
    });
  });

  it("marks only a collection with no indexed person, or under one per thousand images, browse-only", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: 3,
        entries: [
          makeEntry({ id: "1", title: "Pennsylvania, Probate Records, 1683-1994", placeIds: [1], personCount: 52, imageCount: 3200560 }),
          makeEntry({ id: "2", title: "Pennsylvania, Orphans Court, 1700-1900", placeIds: [1], personCount: 0, imageCount: 900 }),
          makeEntry({ id: "3", title: "Pennsylvania, County Marriages, 1885-1950", placeIds: [1], personCount: 500, imageCount: 200000 }),
        ],
      }),
    });
    const result = await collectionsSearchTool({ standardPlace: "Pennsylvania" }, LOCAL);
    if (!("results" in result)) throw new Error("no results");
    expect(Object.fromEntries(result.results.map((r) => [r.id, r.availability]))).toEqual({
      "1": "browse-only",
      "2": "browse-only",
      "3": undefined,
    });
  });

  it("collectionCountsById still derives the /Record count the row no longer carries", () => {
    const counts = collectionCountsById(mockApiResponse);
    expect(counts.get("1234")).toMatchObject({ personCount: 1048000, recordCount: 524000, imageCount: expect.any(Number) });
    // The title and years ride along for the old research writer's locality fill.
    expect(typeof counts.get("1234")?.title).toBe("string");
    expect(counts.get("1234")?.title).not.toBe("");
  });
});

describe("collections_search answer budget", () => {
  const row = (id: string, title: string): Collection => ({ id, title, dateRange: "1800-1900", personCount: 1000 });
  const answerOf = (results: Collection[], totalForPlace = results.length): CollectionsSearchResult => ({
    collectionUrl: COLLECTION_URL_TEMPLATE,
    scope: "Italy",
    totalForPlace,
    results,
  });

  // A synthetic Italy-scoped catalog well past the budget: 600 national rows,
  // and one row naming Palermo at the very end of catalog order.
  function bigItaly(): FSCollectionsResponse {
    const entries: FSCollectionEntry[] = [];
    for (let i = 0; i < 600; i++) {
      entries.push(makeEntry({
        id: String(100000 + i),
        title: `Italy, Civil Registration (State Archive), 1802-1940, volume ${i} of a long series`,
        placeIds: [1],
        personCount: 12345678,
        startYear: 1802,
        endYear: 1940,
      }));
    }
    entries.push(makeEntry({
      id: "999999",
      title: "Italy, Palermo, Civil Registration (State Archive), 1820-1910",
      placeIds: [1],
      personCount: 5000,
      startYear: 1820,
      endYear: 1910,
    }));
    return { results: entries.length, entries };
  }

  it("answers an over-budget catalog within the budget, sub-place row first, with truncated and matched", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => bigItaly() });

    const result = await collectionsSearchTool({ standardPlace: "Palermo, Sicilia, Italy" }, LOCAL);

    expect(JSON.stringify(result).length).toBeLessThanOrEqual(ANSWER_CHAR_BUDGET);
    expect(result.truncated).toBe(true);
    expect(result.matched).toBe(601);
    expect(result.totalForPlace).toBe(601);
    expect(result.results.length).toBeLessThan(601);
    expect(result.results[0].id).toBe("999999");
    // The rest keep catalog order.
    expect(result.results[1].id).toBe("100000");
    expect(result.results[2].id).toBe("100001");
    expect(result.collectionUrl).toBe(COLLECTION_URL_TEMPLATE);
  });

  it("matched counts rows after the year filter, not totalForPlace and not the rows returned", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    const catalog = bigItaly();
    // 100 more Italy rows outside the window: in totalForPlace, not in matched.
    for (let i = 0; i < 100; i++) {
      catalog.entries!.push(makeEntry({ id: String(500000 + i), title: `Italy, Late Records ${i}`, placeIds: [1], startYear: 1990, endYear: 2000 }));
    }
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => catalog });

    const result = await collectionsSearchTool({ standardPlace: "Italy", startYear: 1850, endYear: 1860 }, LOCAL);

    expect(result.totalForPlace).toBe(701);
    expect(result.matched).toBe(601);
    expect(result.results.length).toBeLessThan(601);
  });

  it("keeps rows in order up to the edge: one more would not have fit", () => {
    const rows = Array.from({ length: 50 }, (_, i) => row(String(i), `Italy, Records ${i}`));
    const out = fitToBudget(answerOf(rows), "Italy", 1500);
    expect(out.truncated).toBe(true);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(1500);
    // With no sub-place in the input, the kept rows are the first in catalog order.
    expect(out.results.map((r) => r.id)).toEqual(rows.slice(0, out.results.length).map((r) => r.id));
    const next = rows[out.results.length];
    expect(JSON.stringify(out).length + JSON.stringify(next).length + 1).toBeGreaterThan(1500);
  });

  it("leaves an answer under the budget exactly as it was: catalog order, no truncated or matched", () => {
    const answer = answerOf([row("1", "Italy, Records"), row("2", "Italy, Palermo, Records")]);
    const out = fitToBudget(answer, "Palermo, Sicilia, Italy");
    expect(JSON.stringify(out)).toBe(JSON.stringify(answer));
    expect(out).not.toHaveProperty("truncated");
    expect(out).not.toHaveProperty("matched");
  });

  it("matches a sub-place as a whole word, so Rome does not pull Romeo forward", () => {
    const rows = [
      row("1", "Italy, Romeo Family Papers"),
      row("2", "Italy, Records"),
      row("3", "Italy, Rome, Catholic Church Records"),
    ];
    const out = fitToBudget(answerOf(rows), "Rome, Lazio, Italy", 260);
    expect(out.truncated).toBe(true);
    expect(out.results[0].id).toBe("3");
  });
});

describe("subPlaceTerms", () => {
  it("names the parts below the derived scope", () => {
    expect(subPlaceTerms("Palermo, Sicilia, Italy")).toEqual(["Palermo", "Sicilia"]);
    expect(subPlaceTerms("Schuylkill, Pennsylvania, United States")).toEqual(["Schuylkill"]);
    expect(subPlaceTerms("Toronto, Ontario, Canada")).toEqual(["Toronto"]);
    expect(subPlaceTerms("Italy")).toEqual([]);
    expect(subPlaceTerms("Pennsylvania, United States")).toEqual([]);
  });

  it("has none for free text that is its own scope", () => {
    expect(subPlaceTerms("Census")).toEqual([]);
  });

  it("drops both the constituent country and the kingdom from a United Kingdom place", () => {
    expect(subPlaceTerms("Sheffield, Yorkshire, England, United Kingdom")).toEqual(["Sheffield", "Yorkshire"]);
    expect(subPlaceTerms("United Kingdom")).toEqual([]);
  });
});

describe("a United Kingdom place: titles led by its constituent country", () => {
  const UK_CATALOG: FSCollectionsResponse = {
    results: 12,
    entries: [
      makeEntry({ id: "ew1901", title: "England and Wales, Census, 1901", placeIds: [1986340], startYear: 1901, endYear: 1901, typeFacet: "CENSUS" }),
      makeEntry({ id: "engmar", title: "England Marriages, 1538–1973", placeIds: [1986340], startYear: 1538, endYear: 1973 }),
      makeEntry({ id: "yorks", title: "England, Yorkshire, Parish Registers, 1538-2016", placeIds: [1986340], startYear: 1538, endYear: 2016 }),
      makeEntry({ id: "uknavy", title: "United Kingdom, Merchant Navy Seamen Records, 1835-1941", placeIds: [1], startYear: 1835, endYear: 1941 }),
      makeEntry({ id: "gbdeath", title: "Great Britain, Deaths and Burials, 1778-1988", placeIds: [1], startYear: 1778, endYear: 1988 }),
      makeEntry({ id: "newengl", title: "United States, New England Passenger and Crew Lists, 1911-1954", placeIds: [1], startYear: 1911, endYear: 1954 }),
      makeEntry({ id: "jamaica", title: "Jamaica, Church of England Parish Register Transcripts, 1664-1880", placeIds: [1], startYear: 1664, endYear: 1880 }),
      makeEntry({ id: "nsw", title: "Australia, New South Wales, Census, 1891", placeIds: [1], startYear: 1891, endYear: 1891 }),
      makeEntry({ id: "walesprob", title: "Wales, Probate Abstracts, 1544-1858", placeIds: [1], startYear: 1544, endYear: 1858 }),
      makeEntry({ id: "scotbap", title: "Scotland, Births and Baptisms, 1564-1950", placeIds: [1], startYear: 1564, endYear: 1950 }),
      makeEntry({ id: "irlciv", title: "Ireland, Civil Registration Indexes, 1845-1958", placeIds: [1], startYear: 1845, endYear: 1958 }),
      makeEntry({ id: "niprob", title: "Northern Ireland, Probate Calendars, 1858-1965", placeIds: [1], startYear: 1858, endYear: 1965 }),
    ],
  };
  const search = async (standardPlace: string, startYear?: number, endYear?: number) => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => UK_CATALOG });
    return collectionsSearchTool({ standardPlace, ...(startYear ? { startYear } : {}), ...(endYear ? { endYear } : {}) }, LOCAL);
  };
  const ids = (r: CollectionsSearchResult) => r.results.map((c) => c.id);

  it("an English place gets the England and Wales census for its year, at scope England", async () => {
    const r = await search("Sheffield, Yorkshire, England, United Kingdom", 1901, 1901);
    expect(r.scope).toBe("England");
    expect(r.results.map((c) => c.title)).toContain("England and Wales, Census, 1901");
  });

  it("an English place gets titles that START with England, the United Kingdom or Great Britain, and none that only hold the word", async () => {
    const r = await search("Sheffield, Yorkshire, England, United Kingdom");
    expect(ids(r)).toEqual(["ew1901", "engmar", "yorks", "uknavy", "gbdeath"]);
    expect(r.totalForPlace).toBe(5);
  });

  it("a Welsh place gets the Wales and England and Wales titles, and no New South Wales or England-only title", async () => {
    const r = await search("Cardiff, Glamorgan, Wales, United Kingdom");
    expect(r.scope).toBe("Wales");
    expect(ids(r)).toEqual(["ew1901", "uknavy", "gbdeath", "walesprob"]);
  });

  it("a Northern Irish place gets the all-Ireland titles; a Scottish place gets its own and none of Ireland's", async () => {
    expect(ids(await search("Belfast, Antrim, Northern Ireland, United Kingdom"))).toEqual(["uknavy", "gbdeath", "irlciv", "niprob"]);
    expect(ids(await search("Rosskeen, Ross-shire, Scotland, United Kingdom"))).toEqual(["uknavy", "gbdeath", "scotbap"]);
  });

  it("the bare kingdom gets only the kingdom-wide titles", async () => {
    const r = await search("United Kingdom");
    expect(r.scope).toBe("United Kingdom");
    expect(ids(r)).toEqual(["uknavy", "gbdeath"]);
  });

  it("free text passes through as before: England alone matches any title holding the word", async () => {
    const r = await search("England");
    expect(r.scope).toBe("England");
    expect(ids(r)).toEqual(["ew1901", "engmar", "yorks", "newengl", "jamaica"]);
  });

  it("tree_gaps' coverage of an English place counts the England and Wales census year", () => {
    const c = collectionCoverage(UK_CATALOG.entries ?? [], "Sheffield, Yorkshire, England, United Kingdom", 1891, 1911);
    expect(c.censusYears).toEqual([1901]);
  });
});

describe("other places whose titles lead with another name than their standard country", () => {
  const CATALOG: FSCollectionsResponse = {
    results: 12,
    entries: [
      makeEntry({ id: "guad", title: "Guadeloupe, Civil Registration Records, 1792-1872", placeIds: [1] }),
      makeEntry({ id: "mart", title: "Martinique, Church Records, 1662-1847", placeIds: [1] }),
      makeEntry({ id: "frbap", title: "France, Births and Baptisms, 1546-1896", placeIds: [1] }),
      makeEntry({ id: "maur", title: "Mauritius (Île de France), ANOM, Civil Registration, 1700-1820", placeIds: [1] }),
      makeEntry({ id: "czech", title: "Czech Republic, Church Books, 1552-1963", placeIds: [1] }),
      makeEntry({ id: "fsm", title: "Micronesia, Civil Registration, 1883-1986", placeIds: [1] }),
      makeEntry({ id: "usvi1", title: "Virgin Islands (U.S.), Church Records, 1765-2010", placeIds: [1] }),
      makeEntry({ id: "usvi2", title: "United States Virgin Islands, Census Records, 1841-1911", placeIds: [1] }),
      makeEntry({ id: "lucia", title: "St. Lucia, Church Records, 1751-1793", placeIds: [1] }),
      makeEntry({ id: "verde", title: "Cape Verde, Catholic Church Records, 1787-1957", placeIds: [1] }),
      makeEntry({ id: "chan", title: "Channel Islands, Births and Baptisms, 1820-1907", placeIds: [1] }),
      makeEntry({ id: "nj", title: "New Jersey, County Marriages, 1682-1956", placeIds: [1] }),
    ],
  };
  const ids = async (standardPlace: string) => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => CATALOG });
    return (await collectionsSearchTool({ standardPlace }, LOCAL)).results.map((c) => c.id);
  };

  it("a French overseas department is its own scope and keeps France's titles", async () => {
    expect(standardPlaceToCollectionsQuery("Pointe-à-Pitre, Guadeloupe, France")).toBe("Guadeloupe");
    expect(await ids("Pointe-à-Pitre, Guadeloupe, France")).toEqual(["guad", "frbap"]);
    expect(await ids("Fort-de-France, Martinique, France")).toEqual(["mart", "frbap"]);
  });

  it("metropolitan France keeps its substring match", async () => {
    expect(standardPlaceToCollectionsQuery("Paris, France")).toBe("France");
    expect(await ids("Paris, France")).toEqual(["frbap", "maur"]);
  });

  it("a renamed country gets the titles the catalog names it by", async () => {
    expect(await ids("Praha, Czechia")).toEqual(["czech"]);
    expect(await ids("Pohnpei, Federated States of Micronesia")).toEqual(["fsm"]);
    expect(await ids("Saint Thomas, United States Virgin Islands")).toEqual(["usvi1", "usvi2"]);
    expect(await ids("Castries, Saint Lucia")).toEqual(["lucia"]);
    expect(await ids("Praia, Santiago, Cabo Verde")).toEqual(["verde"]);
  });

  it("Jersey and Guernsey get the Channel Islands title, and Jersey no New Jersey one", async () => {
    expect(await ids("Jersey")).toEqual(["chan"]);
    expect(await ids("Sark, Guernsey")).toEqual(["chan"]);
  });
});

describe("a United States place: the state's titles and the nationwide ones", () => {
  const e = (id: string, title: string, years?: [number, number], typeFacet?: string) =>
    makeEntry({
      id,
      title,
      placeIds: [1],
      ...(years ? { startYear: years[0], endYear: years[1] } : {}),
      ...(typeFacet ? { typeFacet } : {}),
    });
  const US_CATALOG: FSCollectionsResponse = {
    results: 22,
    entries: [
      e("ks65", "Kansas, State Census, 1865", [1865, 1865], "CENSUS"),
      e("ark", "Arkansas, County Marriages, 1837-1957"),
      e("va", "Virginia, Births and Christenings, 1853-1917"),
      e("wva", "West Virginia, Births and Deaths, 1853-1930"),
      e("uscen1900", "United States, Census, 1900", [1900, 1900], "CENSUS"),
      e("uscen1910", "United States, Census, 1910", [1910, 1910], "CENSUS"),
      e("usmort", "United States Census (Mortality Schedule), 1850-1880", [1850, 1880], "CENSUS"),
      e("kyag", "United States, Kentucky, Agricultural Schedules, 1850-1880"),
      e("mdde", "United States, Maryland and Delaware, Freedmen's Bureau Field Office Records, 1865-1872"),
      e("txaz", "United States, Texas and Arizona, Arrivals, 1903-1910"),
      e("revwar", "United States, Revolutionary War, Virginia Pension Application Files, 1830-1875", [1830, 1875]),
      e("usvi", "United States Virgin Islands, Census Records, 1841-1911"),
      e("usdir", "United States City and Business Directories, ca. 1749 - ca. 1990", [1749, 1990]),
      e("mo", "United States, Missouri, Naturalization Records, 1816-1955"),
      e("nddk", "North Dakota and South Dakota Naturalization Records, 1900-1950"),
      e("mnduluth", "Minnesota, Duluth and Wisconsin, Superior Crew Lists, 1922-1958"),
      e("wi", "Wisconsin, Births and Christenings, 1826-1926"),
      e("gawash", "Georgia, Washington County, Federal Census, 1890"),
      e("wash", "Washington, Birth Records, 1869-1950"),
      e("dc", "District of Columbia, Marriages, 1811-1950"),
      e("ohcen", "Ohio Census, 1920", [1920, 1920], "CENSUS"),
      e("fr", "France, Births and Baptisms, 1546-1896"),
      e("ukcen", "United Kingdom, Census, 1881", [1881, 1881], "CENSUS"),
    ],
  };
  const search = async (standardPlace: string) => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => US_CATALOG });
    return collectionsSearchTool({ standardPlace }, LOCAL);
  };
  const ids = async (standardPlace: string) => (await search(standardPlace)).results.map((c) => c.id);
  const NATIONWIDE = ["uscen1900", "uscen1910", "usmort", "revwar", "usdir"];

  it("Kansas keeps its own titles, gains the nationwide ones, and loses Arkansas", async () => {
    expect(await ids("Kansas, United States")).toEqual(["ks65", ...NATIONWIDE]);
  });

  it("a county or town in Kansas is matched at the state, and scope stays the state", async () => {
    const r = await search("Wichita, Sedgwick, Kansas, United States");
    expect(r.scope).toBe("Kansas");
    expect(r.results.map((c) => c.id)).toEqual(["ks65", ...NATIONWIDE]);
    expect(r.totalForPlace).toBe(6);
  });

  it("Virginia loses West Virginia's titles and gains the nationwide Revolutionary War one", async () => {
    expect(await ids("Virginia, United States")).toEqual(["va", ...NATIONWIDE]);
  });

  it("a title that names a state after United States stays with that state, not nationwide", async () => {
    expect(await ids("Kentucky, United States")).toEqual(["uscen1900", "uscen1910", "usmort", "kyag", "revwar", "usdir"]);
    expect(await ids("Missouri, United States")).toContain("mo");
    expect(await ids("Kansas, United States")).not.toContain("kyag");
    expect(await ids("Kansas, United States")).not.toContain("mo");
  });

  it("a title naming two states, joined by and, is in both states' scope and no other's", async () => {
    for (const place of ["Maryland, United States", "Delaware, United States"]) expect(await ids(place)).toContain("mdde");
    for (const place of ["Texas, United States", "Arizona, United States"]) expect(await ids(place)).toContain("txaz");
    for (const place of ["Kansas, United States", "Ohio, United States", "Virginia, United States"]) {
      const got = await ids(place);
      expect(got).not.toContain("mdde");
      expect(got).not.toContain("txaz");
    }
    for (const place of ["North Dakota, United States", "South Dakota, United States"]) expect(await ids(place)).toContain("nddk");
  });

  it("no state gains United States Virgin Islands titles", async () => {
    for (const place of ["Kansas, United States", "Virginia, United States", "Ohio, United States", "Kentucky, United States"]) {
      expect(await ids(place)).not.toContain("usvi");
    }
  });

  it("a title is led by its first place, so a later state or a county named like a state does not count", async () => {
    expect(await ids("Wisconsin, United States")).toEqual([...NATIONWIDE, "wi"]);
    expect(await ids("Minnesota, United States")).toContain("mnduluth");
    expect(await ids("Washington, United States")).toEqual([...NATIONWIDE, "wash"]);
    expect(await ids("Georgia, United States")).toContain("gawash");
  });

  it("the District of Columbia is a state-level place", async () => {
    expect(await ids("Washington, District of Columbia, United States")).toEqual([...NATIONWIDE, "dc"]);
  });

  it("a title that leads with the place's own name and a non-letter stays in scope", async () => {
    expect(await ids("Dayton, Montgomery, Ohio, United States")).toEqual([...NATIONWIDE, "ohcen"]);
  });

  it("another country's titles never come in", async () => {
    for (const place of ["Kansas, United States", "Ohio, United States"]) {
      const got = await ids(place);
      expect(got).not.toContain("fr");
      expect(got).not.toContain("ukcen");
    }
  });

  it("the date filter applies to the nationwide titles too, and totalForPlace stays the count before it", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => US_CATALOG });
    const r = await collectionsSearchTool({ standardPlace: "Kansas, United States", startYear: 1900, endYear: 1910 }, LOCAL);
    expect(r.results.map((c) => c.id)).toEqual(["uscen1900", "uscen1910", "usdir"]);
    expect(r.totalForPlace).toBe(6);
  });

  it("every state, and the District of Columbia, gets its own titles and the nationwide ones, and no other state's", async () => {
    // Written out here on purpose, not imported: a misspelling in the source list must not be mirrored.
    const STATES = [
      "Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado", "Connecticut", "Delaware",
      "District of Columbia", "Florida", "Georgia", "Hawaii", "Idaho", "Illinois", "Indiana", "Iowa",
      "Kansas", "Kentucky", "Louisiana", "Maine", "Maryland", "Massachusetts", "Michigan", "Minnesota",
      "Mississippi", "Missouri", "Montana", "Nebraska", "Nevada", "New Hampshire", "New Jersey",
      "New Mexico", "New York", "North Carolina", "North Dakota", "Ohio", "Oklahoma", "Oregon",
      "Pennsylvania", "Rhode Island", "South Carolina", "South Dakota", "Tennessee", "Texas", "Utah",
      "Vermont", "Virginia", "Washington", "West Virginia", "Wisconsin", "Wyoming",
    ];
    expect(STATES).toHaveLength(51);
    const catalog: FSCollectionsResponse = {
      results: STATES.length + 1,
      entries: [
        ...STATES.map((s) => e(`own:${s}`, `${s}, Births and Christenings, 1850-1950`)),
        e("nation", "United States, Census, 1900", [1900, 1900], "CENSUS"),
      ],
    };
    for (const state of STATES) {
      mockedGetValidToken.mockResolvedValueOnce("test-token");
      mockFetch.mockResolvedValueOnce({ ok: true, json: async () => catalog });
      const r = await collectionsSearchTool({ standardPlace: `${state}, United States` }, LOCAL);
      expect(r.results.map((c) => c.id), state).toEqual([`own:${state}`, "nation"]);
    }
  });

  it("a title that only mentions United States later on, or a non-US place named like a state, is not nationwide", async () => {
    const catalog: FSCollectionsResponse = {
      results: 3,
      entries: [
        e("lds", "The Church of Jesus Christ of Latter-day Saints, Military Servicemen in World War I Records (United States), 1919"),
        e("nation", "United States, Census, 1900", [1900, 1900], "CENSUS"),
        e("mexks", "Mexico, Kansas, Civil Registration, 1900-1950"),
      ],
    };
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => catalog });
    expect((await collectionsSearchTool({ standardPlace: "Kansas, United States" }, LOCAL)).results.map((c) => c.id)).toEqual(["nation"]);
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => catalog });
    const r = await collectionsSearchTool({ standardPlace: "Kansas, Mexico" }, LOCAL);
    expect(r.scope).toBe("Mexico, Kansas");
    expect(r.results.map((c) => c.id)).toEqual(["mexks"]);
  });

  it("tree_gaps' coverage of a Kansas place counts the federal census years", () => {
    const c = collectionCoverage(US_CATALOG.entries ?? [], "Wichita, Sedgwick, Kansas, United States", 1890, 1915);
    expect(c.censusYears).toEqual([1900, 1910]);
  });
});

describe("collectionsSearchTool — User-Agent contract", () => {
  it("sends the shared BROWSER_USER_AGENT header", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => mockApiResponse,
    });

    await collectionsSearchTool({ standardPlace: "Alabama" }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers as HeadersInit);
    expect(headers.get("User-Agent")).toBe(BROWSER_USER_AGENT);
  });
});

describe("fetchAllCollections cache", () => {
  const ok = () => ({ ok: true, json: async () => mockApiResponse });
  const forbidden = () => ({ ok: false, status: 403, statusText: "Forbidden", headers: new Headers() });

  beforeEach(() => {
    mockedGetValidToken.mockResolvedValue("fs-token");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("setting unset (today's behaviour)", () => {
    it("serves the same token from cache, and refetches for another token", async () => {
      mockFetch.mockResolvedValue(ok());
      await fetchAllCollections("token-a", LOCAL);
      await fetchAllCollections("token-a", LOCAL);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await fetchAllCollections("token-b", LOCAL);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("keeps one slot: the second token's fetch replaces the first's", async () => {
      mockFetch.mockResolvedValue(ok());
      await fetchAllCollections("token-a", LOCAL);
      await fetchAllCollections("token-b", LOCAL);
      await fetchAllCollections("token-a", LOCAL);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it("is what an explicit shared: false gives", async () => {
      configureCollectionsCache({ shared: false });
      mockFetch.mockResolvedValue(ok());
      await fetchAllCollections("token-a", LOCAL);
      await fetchAllCollections("token-b", LOCAL);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe("shared", () => {
    beforeEach(() => configureCollectionsCache({ shared: true }));

    it("serves one patron's cached catalog to another patron's call", async () => {
      mockFetch.mockResolvedValue(ok());
      const a = await fetchAllCollections("token-a", LOCAL);
      const b = await fetchAllCollections("token-b", LOCAL);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(b).toBe(a);
    });

    it("never hands one patron's failed fetch to another: the next call fetches for itself", async () => {
      mockFetch.mockResolvedValueOnce(forbidden()).mockResolvedValueOnce(ok());
      await expect(fetchAllCollections("token-a", LOCAL)).rejects.toThrow(
        "FamilySearch collections API error: 403 Forbidden",
      );
      await expect(fetchAllCollections("token-b", LOCAL)).resolves.toEqual(mockApiResponse);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("does not share an in-flight fetch: two cold calls each fetch, and one failing leaves the other whole", async () => {
      let release!: (v: unknown) => void;
      mockFetch
        .mockImplementationOnce(() => new Promise((r) => { release = r; }))
        .mockResolvedValueOnce(ok());
      const a = fetchAllCollections("token-a", LOCAL);
      const b = fetchAllCollections("token-b", LOCAL);
      await expect(b).resolves.toEqual(mockApiResponse);
      release(forbidden());
      await expect(a).rejects.toThrow("403 Forbidden");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("still expires after an hour", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-02T00:00:00Z"));
      mockFetch.mockResolvedValue(ok());
      await fetchAllCollections("token-a", LOCAL);
      vi.setSystemTime(new Date("2026-11-02T00:59:59Z"));
      await fetchAllCollections("token-b", LOCAL);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date("2026-11-02T01:00:01Z"));
      await fetchAllCollections("token-b", LOCAL);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("turned back off, keys on the token again", async () => {
      mockFetch.mockResolvedValue(ok());
      await fetchAllCollections("token-a", LOCAL);
      configureCollectionsCache({});
      await fetchAllCollections("token-b", LOCAL);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });
});

function linkRow(over: Partial<StoredCollectionRow> & { url: string }): StoredCollectionRow {
  return {
    key: over.url,
    link_text: "A site",
    record_types: ["Newspapers"],
    place: "New York, United States",
    cost: "free",
    content_type: "",
    start_year: "",
    end_year: "",
    ...over,
  };
}

describe("newspaperLinksFrom", () => {
  it("keeps newspaper and obituary rows, by record type or link text, and drops the rest", () => {
    const rows = [
      linkRow({ url: "https://a.example/papers" }),
      linkRow({ url: "https://b.example/obits", record_types: ["Obituaries"] }),
      linkRow({ url: "https://c.example/extracts", link_text: "Death Newspaper Extracts", record_types: ["Deaths"] }),
      linkRow({ url: "https://d.example/census", link_text: "State Census", record_types: ["Census"] }),
    ];
    const { links, matched } = newspaperLinksFrom(rows);
    expect(matched).toBe(3);
    expect(links.map((l) => l.url)).toEqual(["https://a.example/papers", "https://b.example/obits", "https://c.example/extracts"]);
  });

  it("keeps dated rows overlapping the window and every undated row", () => {
    const rows = [
      linkRow({ url: "https://in.example", start_year: "1836", end_year: "1931" }),
      linkRow({ url: "https://before.example", start_year: "1801", end_year: "1890" }),
      linkRow({ url: "https://undated.example" }),
    ];
    const { links } = newspaperLinksFrom(rows, 1897, 1897);
    expect(links.map((l) => l.url)).toEqual(["https://in.example", "https://undated.example"]);
    expect(links[0]).toEqual({ url: "https://in.example", linkText: "A site", cost: "free", startYear: 1836, endYear: 1931 });
    expect(links[1]).not.toHaveProperty("startYear");
  });

  it("ranks a more specific place, then free, then dated, then newspaper-tagged rows first", () => {
    const rows = [
      linkRow({ url: "https://paid.example", cost: "paid" }),
      linkRow({ url: "https://obit-only.example", record_types: ["Obituaries"] }),
      linkRow({ url: "https://undated.example" }),
      linkRow({ url: "https://dated.example", start_year: "1890", end_year: "1900" }),
      linkRow({ url: "https://county.example", cost: "paid", place: "Erie, New York, United States" }),
    ];
    const { links } = newspaperLinksFrom(rows, 1897, 1897);
    expect(links.map((l) => l.url)).toEqual([
      "https://county.example",
      "https://dated.example",
      "https://undated.example",
      "https://obit-only.example",
      "https://paid.example",
    ]);
  });

  it("holds the answer to the cap and counts every match", () => {
    const rows = Array.from({ length: NEWSPAPER_LINK_CAP + 5 }, (_, i) => linkRow({ url: `https://s${i}.example` }));
    const { links, matched } = newspaperLinksFrom(rows);
    expect(links).toHaveLength(NEWSPAPER_LINK_CAP);
    expect(matched).toBe(NEWSPAPER_LINK_CAP + 5);
  });
});

describe("collections_search newspaperLinks", () => {
  const ok = () => mockFetch.mockResolvedValueOnce({ ok: true, json: async () => mockApiResponse });

  it("puts the place's newspaper links first in the answer", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    ok();
    mockedLinkRows.mockResolvedValueOnce({ rows: [linkRow({ url: "https://papers.example", link_text: "Old papers" })] });

    const result = await collectionsSearchTool({ standardPlace: "Alabama", startYear: 1897, endYear: 1897 }, LOCAL);

    expect(mockedLinkRows).toHaveBeenCalledWith("Alabama");
    expect(Object.keys(result)[0]).toBe("newspaperLinks");
    expect(result.newspaperLinks).toEqual([{ url: "https://papers.example", linkText: "Old papers", cost: "free" }]);
    expect(result).not.toHaveProperty("newspaperLinksMatched");
    expect(result.results[0].id).toBe("1234");
  });

  it("gives newspaperLinksMatched only when the cap cut the list", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    ok();
    const rows = Array.from({ length: NEWSPAPER_LINK_CAP + 2 }, (_, i) => linkRow({ url: `https://s${i}.example` }));
    mockedLinkRows.mockResolvedValueOnce({ rows });

    const result = await collectionsSearchTool({ standardPlace: "Alabama" }, LOCAL);

    expect(result.newspaperLinks).toHaveLength(NEWSPAPER_LINK_CAP);
    expect(result.newspaperLinksMatched).toBe(NEWSPAPER_LINK_CAP + 2);
  });

  it.each([
    ["the links call throws", () => mockedLinkRows.mockRejectedValueOnce(new Error("403"))],
    ["the place has too many links", () => mockedLinkRows.mockResolvedValueOnce({ tooLarge: 1500 })],
    ["no row is a newspaper", () => mockedLinkRows.mockResolvedValueOnce({ rows: [linkRow({ url: "https://c.example", record_types: ["Census"], link_text: "Census" })] })],
    ["no row overlaps the window", () => mockedLinkRows.mockResolvedValueOnce({ rows: [linkRow({ url: "https://old.example", start_year: "1700", end_year: "1750" })] })],
  ])("leaves newspaperLinks out and the collections unchanged when %s", async (_label, arrange) => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    ok();
    arrange();

    const result = await collectionsSearchTool({ standardPlace: "Alabama", startYear: 1897, endYear: 1897 }, LOCAL);

    expect(result).not.toHaveProperty("newspaperLinks");
    expect(result).not.toHaveProperty("newspaperLinksMatched");
    expect(result.results.map((c) => c.id)).toEqual(["1234"]);
  });

  it("is not made by the variant locality_survey calls", async () => {
    mockedGetValidToken.mockResolvedValueOnce("test-token");
    ok();
    mockedLinkRows.mockResolvedValue({ rows: [linkRow({ url: "https://papers.example" })] });

    const result = await collectionsWithoutNewspaperLinks({ standardPlace: "Alabama" }, LOCAL);

    expect(mockedLinkRows).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty("newspaperLinks");
  });

  it("keeps newspaperLinks when the budget cuts collection rows", () => {
    const links = [{ url: "https://papers.example", linkText: "Old papers" }];
    const rows: Collection[] = Array.from({ length: 50 }, (_, i) => ({
      id: String(i), title: `Alabama, Records ${i}`, dateRange: "1800-1900", personCount: 1,
    }));
    const full: CollectionsSearchResult = {
      newspaperLinks: links, newspaperLinksMatched: 12,
      collectionUrl: COLLECTION_URL_TEMPLATE, scope: "Alabama", totalForPlace: 50, results: rows,
    };
    const budget = JSON.stringify({ ...full, results: rows.slice(0, 10) }).length + 30;

    const out = fitToBudget(full, "Alabama", budget);

    expect(out.truncated).toBe(true);
    expect(Object.keys(out)[0]).toBe("newspaperLinks");
    expect(out.newspaperLinks).toEqual(links);
    expect(out.newspaperLinksMatched).toBe(12);
    expect(out.results.length).toBeLessThan(50);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(budget);
  });
});
