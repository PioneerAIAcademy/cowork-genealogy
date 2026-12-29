import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  searchPlace,
  getPlaceById,
  getPlaceRepIds,
  getPlaceWikipediaUrl,
  placeSearch,
  placeSearchTool,
  placeSearchAllTool,
  __clearPlaceSearchCacheForTests,
} from "../../src/tools/place-search.js";
import { getPlaceReps } from "../../src/utils/place-api.js";
import type {
  FSPlaceSearchResponse,
  FSPlaceDescriptionResponse,
} from "../../src/types/place.js";
import { __clearPlaceResolverCachesForTests } from "../../src/utils/place-resolver.js";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

// A 500 the retry layer can read: fetchWithRetry checks Retry-After on it.
const serverError = () => ({
  ok: false,
  status: 500,
  statusText: "Internal Server Error",
  headers: new Headers(),
});

beforeEach(() => {
  mockFetch.mockReset();
  __clearPlaceSearchCacheForTests();
  __clearPlaceResolverCachesForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Shared fixtures
//
// Real FamilySearch responses carry both a rep ID (echoed at `entry.id` and
// `place.id`) and a Primary identifier (under
// `identifiers["http://gedcomx.org/Primary"]` as a URL). The Primary IDs below
// are illustrative — the real values come from the live API.
// ---------------------------------------------------------------------------

const mockSearchResponse: FSPlaceSearchResponse = {
  entries: [
    {
      id: "267",
      score: 100.0,
      content: {
        gedcomx: {
          places: [
            {
              id: "267",
              display: {
                name: "England",
                fullName: "England, United Kingdom",
                type: "Country",
              },
              latitude: 52.0,
              longitude: -1.0,
              temporalDescription: { formal: "+1801/" },
              identifiers: {
                "http://gedcomx.org/Primary": [
                  "https://api.familysearch.org/platform/places/10026773",
                ],
              },
            },
          ],
        },
      },
      links: {
        description: {
          href: "https://api.familysearch.org/platform/places/description/267",
        },
      },
    },
    {
      id: "12345",
      score: 64.0,
      content: {
        gedcomx: {
          places: [
            {
              id: "12345",
              display: {
                name: "New England",
                fullName: "New England, United States",
                type: "Region",
              },
              latitude: 43.0,
              longitude: -71.0,
              identifiers: {
                "http://gedcomx.org/Primary": [
                  "https://api.familysearch.org/platform/places/10054321",
                ],
              },
            },
          ],
        },
      },
    },
  ],
};

const mockPlaceDescriptionResponse: FSPlaceDescriptionResponse = {
  places: [
    {
      id: "267",
      display: {
        name: "England",
        fullName: "England, United Kingdom",
        type: "Country",
      },
      latitude: 52.0,
      longitude: -1.0,
      temporalDescription: { formal: "+1801/" },
      jurisdiction: { resourceId: "10" },
      identifiers: {
        "http://gedcomx.org/Primary": [
          "https://api.familysearch.org/platform/places/10026773",
        ],
      },
    },
  ],
};

// ---------------------------------------------------------------------------
// Paris fixtures — used by the multi-call placeSearch / placeSearchAll tests.
// Routed by URL substring (see `routeByUrl`) so call ordering doesn't matter.
// ---------------------------------------------------------------------------

const parisSearchResponse: FSPlaceSearchResponse = {
  entries: [
    {
      id: "100",
      score: 100.0,
      content: {
        gedcomx: {
          places: [
            {
              id: "100",
              display: {
                name: "Paris",
                fullName: "Paris, Bear Lake, Idaho, United States",
                type: "City",
              },
              identifiers: {
                "http://gedcomx.org/Primary": [
                  "https://api.familysearch.org/platform/places/9001",
                ],
              },
            },
          ],
        },
      },
    },
    {
      id: "200",
      score: 90.0,
      content: {
        gedcomx: {
          places: [
            {
              id: "200",
              display: {
                name: "Paris",
                fullName: "Paris, Île-de-France, France",
                type: "City",
              },
              identifiers: {
                "http://gedcomx.org/Primary": [
                  "https://api.familysearch.org/platform/places/9002",
                ],
              },
            },
          ],
        },
      },
    },
  ],
};

// ---------------------------------------------------------------------------
// Bristol fixtures — #609: a bare name search ranks Bristol, Virginia above
// Bristol, England. Deriving "England" from the comma-qualified placeName must
// narrow to the England hit even though Virginia scores higher.
// ---------------------------------------------------------------------------

const bristolSearchResponse: FSPlaceSearchResponse = {
  entries: [
    {
      id: "400",
      score: 100.0,
      content: {
        gedcomx: {
          places: [
            {
              id: "400",
              display: {
                name: "Bristol",
                fullName: "Bristol, Virginia, United States",
                type: "City",
              },
              identifiers: {
                "http://gedcomx.org/Primary": [
                  "https://api.familysearch.org/platform/places/8400",
                ],
              },
            },
          ],
        },
      },
    },
    {
      id: "300",
      score: 80.0,
      content: {
        gedcomx: {
          places: [
            {
              id: "300",
              display: {
                name: "Bristol",
                fullName: "Bristol, England, United Kingdom",
                type: "City",
              },
              identifiers: {
                "http://gedcomx.org/Primary": [
                  "https://api.familysearch.org/platform/places/8300",
                ],
              },
            },
          ],
        },
      },
    },
  ],
};

function description(
  id: string,
  fullName: string,
  primaryId: string
): FSPlaceDescriptionResponse {
  return {
    places: [
      {
        id,
        display: { name: "Paris", fullName, type: "City" },
        latitude: 1.0,
        longitude: 2.0,
        temporalDescription: { formal: "+1900/" },
        identifiers: {
          "http://gedcomx.org/Primary": [
            `https://api.familysearch.org/platform/places/${primaryId}`,
          ],
        },
      },
    ],
  };
}

/** FamilySearch place attributes response carrying a WIKIPEDIA_LINK attribute. */
function attributes(wikipediaUrl: string) {
  return {
    attributes: [
      {
        type: { code: "FS_WIKI_LINK" },
        url: "https://www.familysearch.org/wiki/en/Idaho,_United_States_Genealogy",
      },
      { type: { code: "WIKIPEDIA_LINK" }, url: wikipediaUrl },
    ],
  };
}

interface Route {
  match: string;
  ok?: boolean;
  status?: number;
  json?: unknown;
  text?: string;
}

/** Route fetch calls by URL substring so test order is call-order-independent. */
function routeByUrl(routes: Route[]): void {
  mockFetch.mockImplementation(async (url: string) => {
    const route = routes.find((r) => url.includes(r.match));
    if (!route) {
      throw new Error(`Unexpected fetch in test: ${url}`);
    }
    if (route.ok === false) {
      return { ok: false, status: route.status ?? 500, statusText: "Error" };
    }
    return {
      ok: true,
      json: async () => route.json,
      text: async () => route.text ?? JSON.stringify(route.json),
    };
  });
}

// ---------------------------------------------------------------------------
// Helper unit tests
// ---------------------------------------------------------------------------

/**
 * Routes for an explicit contextName: its search, which names one place with
 * rep id `repId`, and, when `under` is given, the search inside that place
 * (`+parentId:{repId}~`). Put them first: routeByUrl takes the first match,
 * and a bare search's route also matches the search under the context.
 */
function contextRoutes(
  context: string,
  repId: string,
  fullName: string,
  under?: FSPlaceSearchResponse,
): Route[] {
  return [
    {
      match: `search?q=name:${encodeURIComponent(`"${context}"`)}&`,
      json: {
        entries: [
          { id: repId, score: 100, content: { gedcomx: { places: [{ id: repId, display: { name: context, fullName, type: "State" } }] } } },
        ],
      },
    },
    ...(under ? [{ match: `%2BparentId%3A${repId}~`, json: under }] : []),
  ];
}

const IDAHO = contextRoutes("Idaho", "351", "Idaho, United States", {
  entries: [parisSearchResponse.entries![0]],
});

describe("searchPlace", () => {
  it("returns Primary as placeId, rep as placeRepId, with all matches and scores preserved", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      text: async () => JSON.stringify(mockSearchResponse),
    });

    const result = await searchPlace("England");

    expect(mockFetch).toHaveBeenCalledWith(
      "https://api.familysearch.org/platform/places/search?q=name:%22England%22",
      expect.objectContaining({
        headers: expect.objectContaining({
          Accept: "application/x-gedcomx-atom+json",
        }),
      })
    );
    expect(result).toEqual([
      {
        placeId: "10026773",
        placeRepId: "267",
        name: "England",
        fullName: "England, United Kingdom",
        type: "Country",
        latitude: 52.0,
        longitude: -1.0,
        dateRange: "+1801/",
        score: 100.0,
      },
      {
        placeId: "10054321",
        placeRepId: "12345",
        name: "New England",
        fullName: "New England, United States",
        type: "Region",
        latitude: 43.0,
        longitude: -71.0,
        score: 64.0,
      },
    ]);
  });

  it("returns empty array when no results found (empty entries)", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      text: async () => JSON.stringify({ entries: [] }),
    });
    expect(await searchPlace("NonexistentPlace12345")).toEqual([]);
  });

  it("returns empty array when response body is empty", async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, text: async () => "" });
    expect(await searchPlace("NonexistentPlace12345")).toEqual([]);
  });

  it("retries a server error, then throws once the retries are spent", async () => {
    mockFetch.mockResolvedValue(serverError());
    await expect(searchPlace("England")).rejects.toThrow(
      "FamilySearch API error: 500 Internal Server Error"
    );
    expect(mockFetch.mock.calls.length).toBeGreaterThan(1);
  });

  it("does not retry a 400", async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 400, statusText: "Bad Request", headers: new Headers() });
    await expect(searchPlace("England")).rejects.toThrow("FamilySearch API error: 400 Bad Request");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("getPlaceById", () => {
  it("returns Primary as placeId, rep as placeRepId, parent rep as parentPlaceRepId", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => mockPlaceDescriptionResponse,
    });

    const result = await getPlaceById("267");

    expect(mockFetch).toHaveBeenCalledWith(
      "https://api.familysearch.org/platform/places/description/267",
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: "application/json" }),
      })
    );
    expect(result).toEqual({
      placeId: "10026773",
      placeRepId: "267",
      name: "England",
      fullName: "England, United Kingdom",
      type: "Country",
      latitude: 52.0,
      longitude: -1.0,
      dateRange: "+1801/",
      parentPlaceRepId: "10",
    });
  });

  it("returns null for invalid ID (404)", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      statusText: "Not Found",
    });
    expect(await getPlaceById("invalid-id")).toBeNull();
  });

  it("retries a server error, then throws once the retries are spent", async () => {
    mockFetch.mockResolvedValue(serverError());
    await expect(getPlaceById("267")).rejects.toThrow(
      "FamilySearch API error: 500 Internal Server Error"
    );
    expect(mockFetch.mock.calls.length).toBeGreaterThan(1);
  });
});

describe("getPlaceWikipediaUrl", () => {
  it("returns the WIKIPEDIA_LINK attribute url (ignoring FS_WIKI_LINK)", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => attributes("https://en.wikipedia.org/wiki/Paris,_Idaho"),
    });

    const result = await getPlaceWikipediaUrl("3988097");

    expect(mockFetch).toHaveBeenCalledWith(
      "https://www.familysearch.org/service/standards/place/ws-ui/places/reps/3988097/attributes/",
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: "application/json" }),
      })
    );
    expect(result).toBe("https://en.wikipedia.org/wiki/Paris,_Idaho");
  });

  it("returns null when the place has no WIKIPEDIA_LINK attribute", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        attributes: [
          {
            type: { code: "FS_WIKI_LINK" },
            url: "https://www.familysearch.org/wiki/en/Whatever",
          },
        ],
      }),
    });

    expect(await getPlaceWikipediaUrl("3988097")).toBeNull();
  });

  it("returns null on a non-OK response (graceful degradation)", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404, statusText: "Not Found" });
    expect(await getPlaceWikipediaUrl("0000")).toBeNull();
  });

  it("returns null on network error", async () => {
    mockFetch.mockRejectedValueOnce(new Error("boom"));
    expect(await getPlaceWikipediaUrl("3988097")).toBeNull();
  });
});

describe("getPlaceRepIds", () => {
  it("returns distinct rep IDs whose place.resourceId points back to the pid", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        places: [
          { id: "9001", display: undefined },
          { id: "100", place: { resourceId: "9001" } },
          { id: "101", place: { resourceId: "9001" } },
          { id: "999", place: { resourceId: "9999" } },
          { id: "100", place: { resourceId: "9001" } },
        ],
      }),
    });

    const result = await getPlaceRepIds("9001");

    expect(mockFetch).toHaveBeenCalledWith(
      "https://api.familysearch.org/platform/places/9001",
      expect.objectContaining({
        headers: expect.objectContaining({ Accept: "application/json" }),
      })
    );
    expect(result).toEqual(["100", "101"]);
  });

  it("returns empty array on 404", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404, statusText: "Not Found" });
    expect(await getPlaceRepIds("0000")).toEqual([]);
  });

  it("getPlaceReps gives each representation's English name, date range and names from the same listing (Olne, live 2026-10-26)", async () => {
    const rep = (
      id: string,
      fullName: string | undefined,
      formal: string | undefined,
      names: { lang?: string; value?: string }[] | undefined,
      pid = "1959431",
    ) => ({
      id,
      ...(fullName ? { display: { fullName, name: "Olne", type: "Municipality" } } : {}),
      ...(formal ? { temporalDescription: { formal } } : {}),
      ...(names ? { names } : {}),
      place: { resource: `https://api.familysearch.org/platform/places/${pid}`, resourceId: pid },
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        places: [
          { id: "1959431", names: [{ lang: "wa", value: "ône" }, { lang: "fr", value: "Olne" }, { lang: "fr", value: "Aulne" }] },
          rep("12441861", "Olne, Liège, Belgium", "+1830/", [{ lang: "fr", value: "Olne" }]),
          // Constructed: a second language, and a name with no value.
          rep("418460", "Olne, Prince-Bishopric of Liège, Holy Roman Empire", "/+1795", [
            { lang: "fr", value: "Olne" },
            { lang: "wa" },
            { lang: "de", value: "Olne-Lüttich" },
          ]),
          rep("418460", "Olne, Duplicate", "+1900/", [{ lang: "fr", value: "Duplicate" }]),
          rep("7", undefined, undefined, undefined),
          rep("999", "Elsewhere", "+1800/", [{ lang: "en", value: "Elsewhere" }], "9999"),
        ],
      }),
    });
    expect(await getPlaceReps("1959431")).toEqual([
      { placeRepId: "12441861", fullName: "Olne, Liège, Belgium", dateRange: "+1830/", names: ["Olne"] },
      {
        placeRepId: "418460",
        fullName: "Olne, Prince-Bishopric of Liège, Holy Roman Empire",
        dateRange: "/+1795",
        names: ["Olne", "Olne-Lüttich"],
      },
      { placeRepId: "7", names: [] },
    ]);
    expect(mockFetch).toHaveBeenCalledWith(
      "https://api.familysearch.org/platform/places/1959431",
      expect.objectContaining({ headers: expect.objectContaining({ "Accept-Language": "en" }) }),
    );
  });

  it("reads past a names list that is not a list, or holds a null entry, so place_search_all's getPlaceRepIds does not throw", async () => {
    // Constructed: no live listing has these shapes.
    const listing = {
      ok: true,
      json: async () => ({
        places: [
          { id: "100", place: { resourceId: "9001" }, names: "Olne" },
          { id: "101", place: { resourceId: "9001" }, names: [null, { lang: "fr", value: "Olne" }] },
          { id: "102", place: { resourceId: "9001" }, names: { lang: "fr", value: "Olne" } },
        ],
      }),
    };
    mockFetch.mockResolvedValueOnce(listing);
    expect(await getPlaceReps("9001")).toEqual([
      { placeRepId: "100", names: [] },
      { placeRepId: "101", names: ["Olne"] },
      { placeRepId: "102", names: [] },
    ]);
    mockFetch.mockResolvedValueOnce(listing);
    expect(await getPlaceRepIds("9001")).toEqual(["100", "101", "102"]);
  });

  it("retries a server error, then throws once the retries are spent", async () => {
    mockFetch.mockResolvedValue(serverError());
    await expect(getPlaceRepIds("9001")).rejects.toThrow(
      "FamilySearch API error: 500 Internal Server Error"
    );
    expect(mockFetch.mock.calls.length).toBeGreaterThan(1);
  });
});

// ---------------------------------------------------------------------------
// Internal placeSearch
// ---------------------------------------------------------------------------

describe("placeSearch (internal)", () => {
  it("throws when placeName is missing", async () => {
    await expect(placeSearch("" as any)).rejects.toThrow("placeName is required");
    await expect(placeSearch(undefined as any)).rejects.toThrow("placeName is required");
    await expect(placeSearch("   " as any)).rejects.toThrow("placeName is required");
  });

  it("narrows to the places FamilySearch finds inside the context", async () => {
    routeByUrl([
      ...IDAHO,
      { match: "search?q=name:%22Paris%22", json: parisSearchResponse },
      {
        match: "description/100",
        json: description("100", "Paris, Bear Lake, Idaho, United States", "9001"),
      },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearch("Paris", "Idaho");

    expect(result.results).toHaveLength(1);
    expect(result.results[0].placeId).toBe("9001");
    expect(result.results[0].fullName).toBe("Paris, Bear Lake, Idaho, United States");
    expect(mockFetch).not.toHaveBeenCalledWith(
      expect.stringContaining("description/200"),
      expect.anything()
    );
  });

  it("refuses a context no place is named, and searches nothing under it", async () => {
    routeByUrl([
      { match: "search?q=name:%22Nowhereland%22", json: { entries: [] } },
      // Places whose names only contain the context do not count.
      { match: "search?q=name:%22Kentuck%22", json: searchEntries([["354", "Kentucky", "Kentucky, United States"]]) },
      { match: "search?q=name:%22Paris%22", json: parisSearchResponse },
    ]);

    await expect(placeSearch("Paris", "Nowhereland")).rejects.toThrow(
      "No FamilySearch place is named 'Nowhereland', so it cannot narrow the search. " +
        "Pass the jurisdiction's own name as contextName (e.g. 'Kentucky', not 'Ky'), or leave it out.",
    );
    await expect(placeSearch("Paris", "Kentuck")).rejects.toThrow("No FamilySearch place is named 'Kentuck'");
    expect(mockFetch.mock.calls.some(([url]) => String(url).includes("%22Paris%22"))).toBe(false);
  });

  it("searches under the context's rep id and returns what FamilySearch finds there (Paris, Maine)", async () => {
    // Live 2026-12-10: Paris, Oxford, Maine is not in a bare "Paris" search's
    // top 100, so only the server filter finds it.
    routeByUrl([
      ...contextRoutes("Maine", "333", "Maine, United States", searchEntries([
        ["5001", "Paris", "Paris, Oxford, Maine, United States"],
        ["5002", "South Paris", "South Paris, Oxford, Maine, United States"],
      ])),
      { match: "search?q=name:%22Paris%22", json: parisSearchResponse },
      { match: "description/", ok: false, status: 404 },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearch("Paris", "Maine");

    expect(result.results.map((r) => r.fullName)).toEqual([
      "Paris, Oxford, Maine, United States",
      "South Paris, Oxford, Maine, United States",
    ]);
    const searches = mockFetch.mock.calls.map(([url]) => decodeURIComponent(String(url))).filter((u) => u.includes("/search?"));
    expect(searches).toEqual([
      'https://api.familysearch.org/platform/places/search?q=name:"Maine"&count=100',
      'https://api.familysearch.org/platform/places/search?q=name:"Paris" +parentId:333~&count=100',
    ]);
  });

  it("does not keep a place whose jurisdiction only contains the context (Kent is not Kentucky)", async () => {
    routeByUrl([
      {
        match: "search?q=name:%22Kent%22",
        json: searchEntries([
          ["354", "Kentucky", "Kentucky, United States"],
          ["4551", "Kent", "Kent, England, United Kingdom"],
        ]),
      },
      { match: "%2BparentId%3A4551~", json: { entries: [] } },
      { match: "search?q=name:%22Paris%22", json: searchEntries([["7001", "Paris", "Paris, Bourbon, Kentucky, United States"]]) },
    ]);

    await expect(placeSearch("Paris", "Kent")).rejects.toThrow(
      "No place named 'Paris' was found inside Kent, England, United Kingdom, the places named 'Kent'.",
    );
    expect(mockFetch.mock.calls.some(([url]) => String(url).includes("parentId%3A354"))).toBe(false);
  });

  it("searches under the county FamilySearch names 'County Armagh' when the context is 'Armagh'", async () => {
    // Live 2026-12-16: a search for "Armagh" ranks County Armagh first; its own
    // name is "County Armagh". Read as the city alone, Ratarnet was refused (#5250).
    routeByUrl([
      { match: "%2BparentId%3A260460~", json: searchEntries([["13785666", "Ratarnet", RATARNET]]) },
      { match: "%2BparentId%3A10896820~", json: { entries: [] } },
      {
        match: "search?q=name:%22Armagh%22",
        json: searchEntries([
          ["260460", "County Armagh", "County Armagh, Ireland"],
          ["10896820", "Armagh", "Armagh, County Armagh, Ireland"],
          ["3406479", "Diocese of Armagh", "Diocese of Armagh, Ireland"],
        ]),
      },
      { match: "description/", ok: false, status: 404 },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearch("Ratarnet", "Armagh");

    expect(result.results.map((r) => r.fullName)).toEqual([RATARNET]);
    const parents = mockFetch.mock.calls
      .map(([url]) => decodeURIComponent(String(url)))
      .filter((u) => u.includes("parentId:"))
      .map((u) => /parentId:(\d+)~/.exec(u)?.[1]);
    expect(parents).toEqual(["260460", "10896820"]);
  });

  it("reads a later context part 'Armagh' as County Armagh too", async () => {
    routeByUrl([
      { match: "%2BparentId%3A4242~", json: searchEntries([["13785666", "Ratarnet", RATARNET]]) },
      {
        match: "search?q=name:%22Mullaghbrack%2C%20Armagh%22",
        json: searchEntries([["4242", "Mullaghbrack", "Mullaghbrack, County Armagh, Ireland"]]),
      },
      { match: "description/", ok: false, status: 404 },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearch("Ratarnet", "Mullaghbrack, Armagh");

    expect(result.results.map((r) => r.fullName)).toEqual([RATARNET]);
  });

  it("refuses a context whose places hold no match, naming them (USA is Usa, Palau)", async () => {
    // Live 2026-12-11: "USA" names Usa, Palau and Usa, Oita, Japan, so a search
    // under them for Boston finds nothing; an empty list would blame "Boston".
    routeByUrl([
      {
        match: "search?q=name:%22USA%22",
        json: searchEntries([
          ["8001", "Usa", "Usa, Palau"],
          ["8002", "Usa", "Usa, Ōita, Japan"],
        ]),
      },
      { match: "%2BparentId%3A8001~", json: { entries: [] } },
      { match: "%2BparentId%3A8002~", json: { entries: [] } },
      { match: "search?q=name:%22Boston%22", json: searchEntries([["9001", "Boston", "Boston, Suffolk, Massachusetts, United States"]]) },
    ]);

    await expect(placeSearch("Boston", "USA")).rejects.toThrow(
      "No place named 'Boston' was found inside Usa, Palau; Usa, Ōita, Japan, the places named 'USA'. " +
        "If you meant another jurisdiction, pass its own name as contextName (e.g. 'United States', not 'USA'), or leave it out.",
    );
    const searches = mockFetch.mock.calls.map(([url]) => decodeURIComponent(String(url))).filter((u) => u.includes("/search?"));
    expect(searches.filter((u) => u.includes('name:"Boston"'))).toEqual([
      'https://api.familysearch.org/platform/places/search?q=name:"Boston" +parentId:8001~&count=100',
      'https://api.familysearch.org/platform/places/search?q=name:"Boston" +parentId:8002~&count=100',
    ]);
  });

  it("searches under at most three places of the context's name and merges them in rank order without duplicates", async () => {
    routeByUrl([
      {
        match: "search?q=name:%22Kentucky%22",
        json: searchEntries([
          ["354", "Kentucky", "Kentucky, United States"],
          ["3038294", "Kentucky", "Kentucky, Virginia, United States"],
          ["99", "Kentucky Lake", "Kentucky Lake, Tennessee, United States"],
          ["3613649", "Kentucky", "Kentucky, Saline, Arkansas, United States"],
          ["4000", "Kentucky", "Kentucky, Somewhere, United States"],
        ]),
      },
      { match: "parentId%3A354~", json: searchEntries([["7001", "Paris", "Paris, Bourbon, Kentucky, United States"], ["7002", "Paris", "Paris Cemetery, Kentucky, United States"]]) },
      { match: "parentId%3A3038294~", json: searchEntries([["7002", "Paris", "Paris Cemetery, Kentucky, United States"], ["7003", "Paris", "Paris, Kentucky, Virginia, United States"]]) },
      { match: "parentId%3A3613649~", json: searchEntries([["7004", "Paris", "Paris, Kentucky, Saline, Arkansas, United States"]]) },
      { match: "description/", ok: false, status: 404 },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearch("Paris", "Kentucky");

    expect(result.results.map((r) => r.placeRepId)).toEqual(["7001", "7002", "7003", "7004"]);
    expect(mockFetch.mock.calls.some(([url]) => String(url).includes("parentId%3A4000"))).toBe(false);
    expect(mockFetch.mock.calls.some(([url]) => String(url).includes("parentId%3A99"))).toBe(false);
  });

  it("describes at most 10 entries of a bare search, which asks for 100", async () => {
    const rows = Array.from({ length: 15 }, (_, i): [string, string, string] => [`${800 + i}`, "Paris", `Paris ${i}, France`]);
    routeByUrl([
      { match: "search?q=name:%22Paris%22&count=100", json: searchEntries(rows) },
      { match: "description/", ok: false, status: 404 },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearch("Paris");

    expect(result.results.map((r) => r.placeRepId)).toEqual(rows.slice(0, 10).map(([id]) => id));
    const described = mockFetch.mock.calls.filter(([url]) => String(url).includes("description/"));
    expect(described).toHaveLength(10);
  });

  it("caches results so a repeat call does not re-fetch", async () => {
    routeByUrl([
      ...IDAHO,
      { match: "search?q=name:%22Paris%22", json: parisSearchResponse },
      {
        match: "description/100",
        json: description("100", "Paris, Bear Lake, Idaho, United States", "9001"),
      },
      { match: "attributes", ok: false, status: 404 },
    ]);

    await placeSearch("Paris", "Idaho");
    const callsAfterFirst = mockFetch.mock.calls.length;
    const second = await placeSearch("Paris", "Idaho");

    expect(mockFetch.mock.calls.length).toBe(callsAfterFirst);
    expect(second.results[0].placeId).toBe("9001");
  });

  it("falls back to search-entry data when a description 404s", async () => {
    routeByUrl([
      ...IDAHO,
      { match: "search?q=name:%22Paris%22", json: parisSearchResponse },
      { match: "description/100", ok: false, status: 404 },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearch("Paris", "Idaho");

    expect(result.results).toHaveLength(1);
    expect(result.results[0].placeId).toBe("9001");
    expect(result.results[0].fullName).toBe("Paris, Bear Lake, Idaho, United States");
  });

  // #609: with no explicit contextName, derive one from a comma-qualified
  // placeName so the wrong same-name jurisdiction (the higher-scored hit) is
  // dropped rather than returned first.
  it("derives context from a comma-qualified placeName (Bristol, England not Virginia)", async () => {
    routeByUrl([
      { match: "search?q=name:", json: bristolSearchResponse },
      {
        match: "description/300",
        json: description("300", "Bristol, England, United Kingdom", "8300"),
      },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearch("Bristol, England");

    expect(result.results).toHaveLength(1);
    expect(result.results[0].fullName).toBe("Bristol, England, United Kingdom");
    // The higher-scored Virginia hit must never be fetched or returned.
    expect(mockFetch).not.toHaveBeenCalledWith(
      expect.stringContaining("description/400"),
      expect.anything()
    );
  });
});

// ---------------------------------------------------------------------------
// The exact query matched only a qualifier. The Places API no longer does
// fuzzy matching (name:Brixtol~ returns 204, measured 2026-12-10), so the tool
// keeps the coarser answer and says why. Shapes from the live probe,
// dev/probe-place-fuzzy-trigger.ts.
// ---------------------------------------------------------------------------

/** A search response whose entries are [id, name, fullName]. */
const RATARNET = "Ratarnet, Mullaghbrack, County Armagh, Ireland";

function searchEntries(rows: Array<[string, string, string]>): FSPlaceSearchResponse {
  return {
    entries: rows.map(([id, name, fullName], i) => ({
      id,
      score: 100 - i,
      content: { gedcomx: { places: [{ id, display: { name, fullName, type: "Place" } }] } },
    })),
  };
}

/** The exact route, and 404s for the per-entry fetches. */
function qualifierRoutes(exactMatch: string, exact: FSPlaceSearchResponse): Route[] {
  return [
    { match: exactMatch, json: exact },
    { match: "description/", ok: false, status: 404 },
    { match: "attributes", ok: false, status: 404 },
  ];
}

const tildeFetches = () =>
  mockFetch.mock.calls.filter(([url]) => decodeURIComponent(String(url)).includes("~")).length;

const germanyOnly = searchEntries([
  ["10", "Germany", "Germany"],
  ["11", "Europe", "Europe"],
  ["12", "Germany", "Germany, Pruzhany, Grodno, Russian Empire"],
]);

describe("exact query that matched only a qualifier", () => {
  it("keeps the coarser answer, flags it, and sends no fuzzy query", async () => {
    routeByUrl(qualifierRoutes("%22Sierkopas%2C%20Germany%22", germanyOnly));

    const result = await placeSearch("Sierkopas, Germany");

    expect(result.matchType).toBe("exact");
    expect(result.qualifierOnly).toBe(true);
    expect(result.results[0].fullName).toBe("Germany");
    expect(tildeFetches()).toBe(0);
  });

  it("returns an empty exact outcome on zero hits, with no fuzzy retry", async () => {
    routeByUrl([{ match: "search?q=name:", json: { entries: [] } }]);

    const result = await placeSearch("Sierkopas");

    expect(result).toMatchObject({ results: [], matchType: "exact", qualifierOnly: false });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(tildeFetches()).toBe(0);
  });

  it("flags a leaf that is not a place name", async () => {
    routeByUrl(
      qualifierRoutes(
        "%22Hospital%2C%20Cincinnati%2C%20Ohio%22",
        searchEntries([["20", "Cincinnati", "Cincinnati, Hamilton, Ohio, United States"]]),
      ),
    );

    const result = await placeSearch("Hospital, Cincinnati, Ohio");

    expect(result.qualifierOnly).toBe(true);
    expect(result.results.map((r) => r.fullName)).toEqual(["Cincinnati, Hamilton, Ohio, United States"]);
  });

  it("flags a top hit that is a later qualifier", async () => {
    routeByUrl(
      qualifierRoutes(
        "%22Tulpehockan%2C%20Berks%2C%20Pennsylvania%22",
        searchEntries([["70", "Pennsylvania", "Pennsylvania, United States"]]),
      ),
    );

    expect((await placeSearch("Tulpehockan, Berks, Pennsylvania")).qualifierOnly).toBe(true);
  });

  it("does not flag a top hit whose name only contains a qualifier", async () => {
    // "india" is a substring of "Indiana"; only a whole segment counts.
    routeByUrl(
      qualifierRoutes(
        "%22Hospital%2C%20India%22",
        searchEntries([["51", "Indiana", "Indiana, United States"]]),
      ),
    );

    expect((await placeSearch("Hospital, India")).qualifierOnly).toBe(false);
  });

  it("does not flag an exact hit named after the leaf, even when a qualifier ranks first", async () => {
    routeByUrl(
      qualifierRoutes(
        "%22Rehrersburg%2C%20Pennsylvania%22",
        searchEntries([
          ["60", "Pennsylvania", "Pennsylvania, United States"],
          ["61", "Rehrersburg", "Rehrersburg, Tulpehocken Township, Berks, Pennsylvania, United States"],
        ]),
      ),
    );

    expect((await placeSearch("Rehrersburg, Pennsylvania")).qualifierOnly).toBe(false);
  });

  it("does not flag a leaf FamilySearch has outside the derived context", async () => {
    routeByUrl(
      qualifierRoutes(
        "search?q=name:%22Sierkopas%2C%20Germany%22",
        searchEntries([
          ["10", "Germany", "Germany"],
          ["13", "Sierkopas", "Sierkopas, Lithuania"],
        ]),
      ),
    );
    const result = await placeSearch("Sierkopas, Germany");
    expect(result.results.map((r) => r.fullName)).toEqual(["Germany"]);
    expect(result.qualifierOnly).toBe(false);
  });

  it("flags a multi-word leaf too", async () => {
    routeByUrl(qualifierRoutes("%22Klein%20Kozlau%2C%20Germany%22", germanyOnly));

    const result = await placeSearch("Klein Kozlau, Germany");

    expect(result.qualifierOnly).toBe(true);
    expect(tildeFetches()).toBe(0);
  });

  it("keeps the flag on a cache hit without re-fetching", async () => {
    routeByUrl(qualifierRoutes("%22Sierkopas%2C%20Germany%22", germanyOnly));

    await placeSearch("Sierkopas, Germany");
    const calls = mockFetch.mock.calls.length;
    const again = await placeSearch("Sierkopas, Germany");

    expect(again.qualifierOnly).toBe(true);
    expect(mockFetch.mock.calls.length).toBe(calls);
  });

  it.each([
    ["a renamed place", "Pressburg, Hungary", "%22Pressburg%2C%20Hungary%22", [["40", "Pozsony", "Pozsony, Hungary"]]],
    ["a city/county homonym", "Cork, Cork, Ireland", "%22Cork%2C%20Cork%2C%20Ireland%22", [["41", "Cork", "Cork, County Cork, Ireland"]]],
    ["the leaf being the jurisdiction itself", "Berks, Pennsylvania", "%22Berks%2C%20Pennsylvania%22", [["42", "Berks", "Berks, Pennsylvania, United States"]]],
    ["an accented hit named like the leaf", "Munchen, Germany", "%22Munchen%2C%20Germany%22", [["43", "München", "München, Bavaria, Germany"]]],
  ] as Array<[string, string, string, Array<[string, string, string]>]>)(
    "does not flag %s",
    async (_label, query, exactMatch, rows) => {
      routeByUrl(qualifierRoutes(exactMatch, searchEntries(rows)));

      const result = await placeSearch(query);

      expect(result.qualifierOnly).toBe(false);
      expect(result.results[0].fullName).toBe(rows[0][2]);
    },
  );
});

// ---------------------------------------------------------------------------
// place_search tool — simplified, ID-free output
// ---------------------------------------------------------------------------

describe("placeSearchTool", () => {
  it("throws when placeName is missing", async () => {
    await expect(placeSearchTool({ placeName: "" } as any)).rejects.toThrow("placeName is required");
  });

  it("returns simplified fields with the FamilySearch WIKIPEDIA_LINK and no identifiers", async () => {
    routeByUrl([
      ...IDAHO,
      { match: "search?q=name:%22Paris%22", json: parisSearchResponse },
      {
        match: "description/100",
        json: description("100", "Paris, Bear Lake, Idaho, United States", "9001"),
      },
      {
        match: "attributes",
        json: attributes("https://en.wikipedia.org/wiki/Paris,_Idaho"),
      },
    ]);

    const result = await placeSearchTool({
      placeName: "Paris",
      contextName: "Idaho",
    });

    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toEqual({
      standardPlace: "Paris, Bear Lake, Idaho, United States",
      type: "City",
      dateRange: "+1900/",
      latitude: 1.0,
      longitude: 2.0,
      familysearchUrl:
        "https://www.familysearch.org/en/research/places/?text=Paris&focusedId=100",
      wikipediaUrl: "https://en.wikipedia.org/wiki/Paris,_Idaho",
    });

    const keys = Object.keys(result.results[0]);
    for (const banned of [
      "placeId",
      "placeRepId",
      "score",
      "name",
      "parentPlaceRepId",
      "wikipedia",
    ]) {
      expect(keys).not.toContain(banned);
    }
  });

  it("omits wikipediaUrl when the place has no WIKIPEDIA_LINK attribute", async () => {
    routeByUrl([
      ...IDAHO,
      { match: "search?q=name:%22Paris%22", json: parisSearchResponse },
      {
        match: "description/100",
        json: description("100", "Paris, Bear Lake, Idaho, United States", "9001"),
      },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearchTool({
      placeName: "Paris",
      contextName: "Idaho",
    });

    expect(result.results[0].wikipediaUrl).toBeUndefined();
  });

  it("returns an empty results array when the search has no matches", async () => {
    routeByUrl([{ match: "search?q=name:", json: { entries: [] } }]);

    const result = await placeSearchTool({ placeName: "NonexistentPlace12345" });

    expect(result.results).toEqual([]);
  });

  describe("verdict: the standard place for the query text", () => {
    const ONE_PART =
      "the engine leaves a one-part place unstandardized unless it can tell which place it is; " +
      'write its parent jurisdictions into the place text (e.g. "Springfield, Illinois")';
    const shenandoah = (id: string, fullName: string, type: string): FSPlaceSearchResponse => ({
      entries: [{ id, score: 90.0, content: { gedcomx: { places: [{ id, display: { name: "Shenandoah", fullName, type } }] } } }],
    });

    it("names the standard place for the query text", async () => {
      routeByUrl([
        { match: "search?q=name:", json: bristolSearchResponse },
        { match: "description/300", json: description("300", "Bristol, England, United Kingdom", "8300") },
        { match: "attributes", ok: false, status: 404 },
      ]);
      const result = await placeSearchTool({ placeName: "Bristol, England" });
      expect(result.verdict).toEqual({ standardPlace: "Bristol, England, United Kingdom" });
    });

    it("reads a one-part place against contextName", async () => {
      const SCHUYLKILL = "Shenandoah, Schuylkill, Pennsylvania, United States";
      routeByUrl([
        { match: "search?q=name:%22Shenandoah%2C%20Schuylkill", json: shenandoah("500", SCHUYLKILL, "Borough") },
        { match: "search?q=name:%22Shenandoah%22", json: shenandoah("600", "Shenandoah, Page, Virginia, United States", "Town") },
        { match: "description/600", json: description("600", "Shenandoah, Page, Virginia, United States", "8600") },
        { match: "attributes", ok: false, status: 404 },
      ]);
      const sibling = "Shenandoah, Schuylkill, Pennsylvania";
      const withContext = await placeSearchTool({ placeName: "Shenandoah", contextName: sibling });
      expect(withContext.verdict).toEqual({ standardPlace: SCHUYLKILL });
      const bare = await placeSearchTool({ placeName: "Shenandoah" });
      expect(bare.verdict).toEqual({ standardPlace: null, reason: ONE_PART });
    });

    describe("a one-part place with contextName is read inside the context (#5337)", () => {
      const KENT_DE = "Kent, Delaware, United States";
      const KENT_EN = "Kent, England, United Kingdom";
      const kentRoutes = (): Route[] => [
        { match: "name:%22Delaware%22", json: searchEntries([["20", "Delaware", "Delaware, United States"]]) },
        { match: "name:%22England%22", json: searchEntries([["21", "England", "England, United Kingdom"]]) },
        { match: "name:%22Narnia%22", json: { entries: [] } },
        { match: "%2BparentId%3A20~", json: searchEntries([["30", "Kent", KENT_DE]]) },
        { match: "%2BparentId%3A21~", json: searchEntries([["31", "Kent", KENT_EN]]) },
        { match: "name:%22Kent%2C%20Delaware%22", json: searchEntries([["30", "Kent", KENT_DE]]) },
        { match: "name:%22Kent%2C%20England%22", json: searchEntries([["31", "Kent", KENT_EN]]) },
        { match: "description/30", json: description("30", KENT_DE, "8030") },
        { match: "description/31", json: description("31", KENT_EN, "8031") },
        { match: "attributes", ok: false, status: 404 },
        { match: "places/", ok: false, status: 404 },
      ];

      it("gives Kent, Delaware for Kent in Delaware, never the one-word list's Kent, England", async () => {
        routeByUrl(kentRoutes());
        const result = await placeSearchTool({ placeName: "Kent", contextName: "Delaware" });
        expect(result.verdict).toEqual({ standardPlace: KENT_DE });
      });

      it("gives Kent, England for Kent in England", async () => {
        routeByUrl(kentRoutes());
        const result = await placeSearchTool({ placeName: "Kent", contextName: "England" });
        expect(result.verdict).toEqual({ standardPlace: KENT_EN });
      });

      it("does not carry one context's answer to the next call with no cache reset", async () => {
        routeByUrl(kentRoutes());
        const delaware = await placeSearchTool({ placeName: "Kent", contextName: "Delaware" });
        const england = await placeSearchTool({ placeName: "Kent", contextName: "England" });
        expect(delaware.verdict).toEqual({ standardPlace: KENT_DE });
        expect(england.verdict).toEqual({ standardPlace: KENT_EN });
      });

      it("refuses a context no place is named, and never answers Kent, England", async () => {
        routeByUrl(kentRoutes());
        await expect(placeSearchTool({ placeName: "Kent", contextName: "Narnia" })).rejects.toThrow(
          "No FamilySearch place is named 'Narnia'",
        );
        expect(mockFetch.mock.calls.some(([url]) => String(url).includes("name:%22Kent"))).toBe(false);
      });

      it("is none when the lookup's answer does not lie in the context", async () => {
        routeByUrl([
          { match: "name:%22Delaware%22", json: searchEntries([["20", "Delaware", "Delaware, United States"]]) },
          // The search under Delaware finds a Kent there, but the lookup for the
          // text itself answers a place outside it.
          { match: "%2BparentId%3A20~", json: searchEntries([["30", "Kent", KENT_DE]]) },
          { match: "name:%22Kent%2C%20Delaware%22", json: searchEntries([["31", "Kent", KENT_EN]]) },
          { match: "description/30", json: description("30", KENT_DE, "8030") },
          { match: "attributes", ok: false, status: 404 },
          { match: "places/", ok: false, status: 404 },
        ]);
        const result = await placeSearchTool({ placeName: "Kent", contextName: "Delaware" });
        expect(result.results.map((r) => r.standardPlace)).toEqual([KENT_DE]);
        expect(result.verdict).toEqual({ standardPlace: null, reason: `${KENT_EN} does not lie in Delaware` });
      });

      it("is none for a two-part place whose answer lies outside the context", async () => {
        const BRISTOL_VA = "Bristol, Virginia, United States";
        routeByUrl([
          { match: "name:%22Virginia%22", json: searchEntries([["22", "Virginia", "Virginia, United States"]]) },
          { match: "%2BparentId%3A22~", json: searchEntries([["40", "Bristol", BRISTOL_VA]]) },
          { match: "name:%22Bristol%2C%20England%22", json: searchEntries([["41", "Bristol", "Bristol, England, United Kingdom"]]) },
          { match: "description/40", json: description("40", BRISTOL_VA, "8040") },
          { match: "attributes", ok: false, status: 404 },
          { match: "places/", ok: false, status: 404 },
        ]);
        const result = await placeSearchTool({ placeName: "Bristol, England", contextName: "Virginia" });
        expect(result.verdict).toEqual({
          standardPlace: null,
          reason: "Bristol, England, United Kingdom does not lie in Virginia",
        });
      });

      it("gives a townland of County Armagh for the context 'Armagh'", async () => {
        routeByUrl([
          { match: "%2BparentId%3A260460~", json: searchEntries([["60", "Ratarnet", RATARNET]]) },
          { match: "name:%22Armagh%22", json: searchEntries([["260460", "County Armagh", "County Armagh, Ireland"]]) },
          { match: "name:%22Ratarnet%2C%20Armagh%22", json: searchEntries([["60", "Ratarnet", RATARNET]]) },
          { match: "description/60", json: description("60", RATARNET, "8060") },
          { match: "attributes", ok: false, status: 404 },
          { match: "places/", ok: false, status: 404 },
        ]);
        const result = await placeSearchTool({ placeName: "Ratarnet", contextName: "Armagh" });
        expect(result.verdict).toEqual({ standardPlace: RATARNET });
      });

      it("does not take Kentucky for a place in Kent", async () => {
        routeByUrl([
          { match: "%2BparentId%3A23~", json: searchEntries([["50", "Paris", "Paris, Kent, England, United Kingdom"]]) },
          { match: "name:%22Kent%22", json: searchEntries([["23", "Kent", "Kent, England, United Kingdom"]]) },
          { match: "name:%22Paris%2C%20Kent%22", json: searchEntries([["51", "Paris", "Paris, Bourbon, Kentucky, United States"]]) },
          { match: "description/50", json: description("50", "Paris, Kent, England, United Kingdom", "8050") },
          { match: "attributes", ok: false, status: 404 },
          { match: "places/", ok: false, status: 404 },
        ]);
        const result = await placeSearchTool({ placeName: "Paris", contextName: "Kent" });
        expect(result.verdict).toEqual({
          standardPlace: null,
          reason: "Paris, Bourbon, Kentucky, United States does not lie in Kent",
        });
      });
    });

    it("is none for a phrase that names no place, which is never looked up", async () => {
      routeByUrl([{ match: "search?q=name:", json: { entries: [] } }]);
      const result = await placeSearchTool({ placeName: "Same House" });
      expect(result.verdict).toEqual({ standardPlace: null, reason: "'Same House' names no place" });
      expect(mockFetch.mock.calls.filter(([url]) => String(url).includes("name:%22Same"))).toHaveLength(1);
    });

    it("is none when the lookup's answer names a different country than the text", async () => {
      const cameroon: FSPlaceSearchResponse = {
        entries: [
          {
            id: "700",
            score: 90.0,
            content: { gedcomx: { places: [{ id: "700", display: { name: "West", fullName: "West, Cameroon", type: "City" } }] } },
          },
        ],
      };
      routeByUrl([
        { match: "search?q=name:", json: cameroon },
        { match: "description/700", json: description("700", "West, Cameroon", "8700") },
        { match: "attributes", ok: false, status: 404 },
      ]);
      const result = await placeSearchTool({ placeName: "West Bromwich, England" });
      expect(result.verdict).toEqual({
        standardPlace: null,
        reason: "'West, Cameroon' names a different country than the text",
      });
    });

    it("names the lookup's answer for a text written as a name, and none a prose text does not confirm", async () => {
      const hit = (id: string, name: string, fullName: string): FSPlaceSearchResponse => ({
        entries: [{ id, score: 90.0, content: { gedcomx: { places: [{ id, display: { name, fullName, type: "City" } }] } } }],
      });
      routeByUrl([
        { match: "search?q=name:%22at%20the%20home", json: hit("800", "Of", "Of, Trabzon, Türkiye") },
        { match: "search?q=name:%22412%20Vine", json: hit("900", "Cincinnati", "Cincinnati, Hamilton, Ohio, United States") },
        { match: "search?q=name:%22West%20Topsham", json: hit("950", "Topsham", "Topsham, Orange, Vermont, United States") },
        { match: "description/800", json: description("800", "Of, Trabzon, Türkiye", "8800") },
        { match: "description/900", json: description("900", "Cincinnati, Hamilton, Ohio, United States", "8900") },
        { match: "description/950", json: description("950", "Topsham, Orange, Vermont, United States", "8950") },
        { match: "attributes", ok: false, status: 404 },
      ]);
      // A prose text (its first part has no capital) takes the lookup's answer
      // only when it names it; a text written as a name takes it whatever it names.
      const phrase = await placeSearchTool({ placeName: "at the home of her daughter, Mrs. John Smith" });
      expect(phrase.verdict).toEqual({
        standardPlace: null,
        reason:
          "the engine's place lookup answer 'Of, Trabzon, Türkiye' could not be confirmed, as the text names neither " +
          "a country nor that place",
      });
      const named = await placeSearchTool({ placeName: "412 Vine St, Cincinnati" });
      expect(named.verdict).toEqual({
        standardPlace: "Cincinnati, Hamilton, Ohio, United States",
        reason: "FamilySearch found no place named '412 Vine St'; this answer is the place the rest of the text names",
      });
      const unnamed = await placeSearchTool({ placeName: "West Topsham, Orange, Vermont" });
      expect(unnamed.verdict).toEqual({ standardPlace: "Topsham, Orange, Vermont, United States" });
    });

    it("keeps the coarser place for a leaf FamilySearch does not have, with a reason", async () => {
      routeByUrl([
        { match: "search?q=name:", json: searchEntries([["10", "Germany", "Germany"]]) },
        { match: "description/10", json: description("10", "Germany", "8010") },
        { match: "attributes", ok: false, status: 404 },
      ]);
      const result = await placeSearchTool({ placeName: "Sierkopas, Germany" });
      expect(result.verdict).toEqual({
        standardPlace: "Germany",
        reason: "FamilySearch found no place named 'Sierkopas'; this answer is the place the rest of the text names",
      });
    });

    it("names the whole leaf in the reason when a remark in it holds a comma", async () => {
      routeByUrl([
        { match: "search?q=name:", json: searchEntries([["10", "Germany", "Germany"]]) },
        { match: "description/10", json: description("10", "Germany", "8010") },
        { match: "attributes", ok: false, status: 404 },
      ]);
      const result = await placeSearchTool({ placeName: "Sierkopas (Spelling unclear, 1880), Germany" });
      expect(result.verdict).toEqual({
        standardPlace: "Germany",
        reason:
          "FamilySearch found no place named 'Sierkopas (Spelling unclear, 1880)'; this answer is the place the rest of the text names",
      });
    });

    it("leaves a lowercase remark out of the leaf the reason names", async () => {
      routeByUrl([
        { match: "search?q=name:", json: searchEntries([["10", "Germany", "Germany"]]) },
        { match: "description/10", json: description("10", "Germany", "8010") },
        { match: "attributes", ok: false, status: 404 },
      ]);
      const result = await placeSearchTool({ placeName: "Sierkopas (spelling unclear, 1880), Germany" });
      expect(result.verdict).toEqual({
        standardPlace: "Germany",
        reason: "FamilySearch found no place named 'Sierkopas'; this answer is the place the rest of the text names",
      });
    });

    it.each([
      ["Pressburg, Hungary", "40", "Pozsony", "Pozsony, Hungary"],
      ["Cork, Cork, Ireland", "41", "Cork", "Cork, County Cork, Ireland"],
      ["Berks, Pennsylvania", "42", "Berks", "Berks, Pennsylvania, United States"],
    ])("gives no reason when the exact query found the place itself (%s)", async (query, id, name, fullName) => {
      routeByUrl([
        { match: "search?q=name:", json: searchEntries([[id, name, fullName]]) },
        { match: `description/${id}`, json: description(id, fullName, `8${id}`) },
        { match: "attributes", ok: false, status: 404 },
        { match: "places/", ok: false, status: 404 },
      ]);
      const result = await placeSearchTool({ placeName: query });
      expect(result.verdict?.reason).toBeUndefined();
      expect(result.verdict?.standardPlace).toBe(fullName);
    });

    it("is none when nothing is found for a text of several parts", async () => {
      routeByUrl([{ match: "search?q=name:", json: { entries: [] } }]);
      const result = await placeSearchTool({ placeName: "Nowhereville, Kansas" });
      expect(result.verdict).toEqual({
        standardPlace: null,
        reason: "the engine's place lookup found no place for this text, or failed",
      });
    });
  });
});

// ---------------------------------------------------------------------------
// place_search_all tool — all jurisdictions over time
// ---------------------------------------------------------------------------

describe("placeSearchAllTool", () => {
  it("throws when placeName is missing", async () => {
    await expect(placeSearchAllTool({ placeName: "" } as any)).rejects.toThrow("placeName is required");
  });

  it("expands each pid to all rep IDs and returns simplified, ID-free results", async () => {
    routeByUrl([
      ...IDAHO,
      { match: "search?q=name:%22Paris%22", json: parisSearchResponse },
      {
        match: "description/100",
        json: description("100", "Paris, Bear Lake, Idaho, United States", "9001"),
      },
      {
        match: "places/9001",
        json: {
          places: [
            { id: "9001" },
            { id: "100", place: { resourceId: "9001" } },
            { id: "150", place: { resourceId: "9001" } },
          ],
        },
      },
      {
        match: "description/150",
        json: description("150", "Paris, Oneida, Idaho Territory", "9001"),
      },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearchAllTool({
      placeName: "Paris",
      contextName: "Idaho",
    });

    expect(result.results.map((r) => r.standardPlace).sort()).toEqual([
      "Paris, Bear Lake, Idaho, United States",
      "Paris, Oneida, Idaho Territory",
    ]);
    for (const r of result.results) {
      expect(Object.keys(r)).not.toContain("placeId");
      expect(Object.keys(r)).not.toContain("placeRepId");
    }
  });

  it("drops rep IDs whose description lookup 404s", async () => {
    routeByUrl([
      ...IDAHO,
      { match: "search?q=name:%22Paris%22", json: parisSearchResponse },
      {
        match: "description/100",
        json: description("100", "Paris, Bear Lake, Idaho, United States", "9001"),
      },
      {
        match: "places/9001",
        json: {
          places: [
            { id: "9001" },
            { id: "100", place: { resourceId: "9001" } },
            { id: "150", place: { resourceId: "9001" } },
          ],
        },
      },
      { match: "description/150", ok: false, status: 404 },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearchAllTool({
      placeName: "Paris",
      contextName: "Idaho",
    });

    expect(result.results.map((r) => r.standardPlace)).toEqual([
      "Paris, Bear Lake, Idaho, United States",
    ]);
  });
});

// ---------------------------------------------------------------------------
// matchedName: the place's other name an exact query matched
//
// Shapes from the live API, 2026-11-11: `name:"Ueschdref"` returns reps
// 11970028 and 11970025 (Primary 10355380) and 6720808 (Primary 3932015), all
// displayed "Arsdorf"; only 10355380's bare listing entry carries lb "Ueschdref".
// ---------------------------------------------------------------------------

describe("matchedName", () => {
  function entry(id: string, name: string, fullName: string, pid: string) {
    return {
      id,
      score: 90,
      content: {
        gedcomx: {
          places: [
            {
              id,
              display: { name, fullName, type: "Village" },
              identifiers: {
                "http://gedcomx.org/Primary": [`https://api.familysearch.org/platform/places/${pid}`],
              },
            },
          ],
        },
      },
    };
  }

  function placeDescription(id: string, name: string, fullName: string, pid: string) {
    return {
      places: [
        {
          id,
          display: { name, fullName, type: "Village" },
          identifiers: {
            "http://gedcomx.org/Primary": [`https://api.familysearch.org/platform/places/${pid}`],
          },
        },
      ],
    };
  }

  function listing(pid: string, names: Array<[string, string]>, repIds: string[]) {
    return {
      places: [
        { id: pid, names: names.map(([lang, value]) => ({ lang, value })) },
        ...repIds.map((id) => ({
          id,
          place: { resourceId: pid },
          display: { name: "Arsdorf", fullName: `Arsdorf ${id}`, type: "Village" },
          names: [{ lang: "fr", value: "Arsdorf" }],
        })),
      ],
    };
  }

  const ARSDORF_A = "Arsdorf, Rambrouch, Redange, Luxembourg";
  const ARSDORF_B = "Arsdorf, Arsdorf, Redange, Luxembourg";
  const ARSDORF_C = "Arsdorf, Redange, Luxembourg";

  function ueschdrefRoutes(listing10355380: Route): Route[] {
    return [
      ...contextRoutes("Luxembourg", "9101", "Luxembourg"),
      {
        match: "search?q=name:%22Ueschdref%22",
        json: {
          entries: [
            entry("11970028", "Arsdorf", ARSDORF_A, "10355380"),
            entry("6720808", "Arsdorf", ARSDORF_C, "3932015"),
            entry("11970025", "Arsdorf", ARSDORF_B, "10355380"),
          ],
        },
      },
      { match: "description/11970028", json: placeDescription("11970028", "Arsdorf", ARSDORF_A, "10355380") },
      { match: "description/11970025", json: placeDescription("11970025", "Arsdorf", ARSDORF_B, "10355380") },
      { match: "description/6720808", json: placeDescription("6720808", "Arsdorf", ARSDORF_C, "3932015") },
      listing10355380,
      { match: "places/3932015", json: listing("3932015", [["fr", "Arsdorf"]], ["6720808"]) },
      { match: "attributes", ok: false, status: 404 },
    ];
  }

  const ARSDORF_LISTING: Route = {
    match: "places/10355380",
    json: listing(
      "10355380",
      [["fr", "Arsdorf"], ["lb", "Ueschdref"], ["fr", "Aresdorf"]],
      ["11970028", "11970025"],
    ),
  };

  /** Place_resource listing fetches of `pid` (not description or search calls). */
  const listingFetches = (pid: string) =>
    mockFetch.mock.calls.filter(([url]) => String(url).endsWith(`/places/${pid}`)).length;
  const anyListingFetches = () =>
    mockFetch.mock.calls.filter(([url]) => /\/places\/\d+$/.test(String(url))).length;

  it("names the other-language name an exact hit matched, once per Primary id", async () => {
    routeByUrl(ueschdrefRoutes(ARSDORF_LISTING));

    const result = await placeSearch("Ueschdref", "Luxembourg");

    expect(result.matchType).toBe("exact");
    const byName = new Map(result.results.map((r) => [r.fullName, r.matchedName]));
    expect(byName.get(ARSDORF_A)).toEqual({ name: "Ueschdref", lang: "lb" });
    expect(byName.get(ARSDORF_B)).toEqual({ name: "Ueschdref", lang: "lb" });
    // 3932015's own names do not include Ueschdref.
    expect(byName.get(ARSDORF_C)).toBeUndefined();
    expect(listingFetches("10355380")).toBe(1);
    expect(listingFetches("3932015")).toBe(1);
  });

  it("place_search returns matchType \"exact\" and the matchedName on each simplified result", async () => {
    routeByUrl(ueschdrefRoutes(ARSDORF_LISTING));

    const result = await placeSearchTool({ placeName: "Ueschdref", contextName: "Luxembourg" });

    expect(result.matchType).toBe("exact");
    const hit = result.results.find((r) => r.standardPlace === ARSDORF_A);
    expect(hit?.matchedName).toEqual({ name: "Ueschdref", lang: "lb" });
    expect(listingFetches("10355380")).toBe(1);
    expect(listingFetches("3932015")).toBe(1);
  });

  it("place_search_all names it on every representation, reusing the listing the search fetched", async () => {
    routeByUrl(ueschdrefRoutes(ARSDORF_LISTING));

    const result = await placeSearchAllTool({ placeName: "Ueschdref", contextName: "Luxembourg" });

    expect(result.matchType).toBe("exact");
    const byName = new Map(result.results.map((r) => [r.standardPlace, r.matchedName]));
    expect(byName.get(ARSDORF_A)).toEqual({ name: "Ueschdref", lang: "lb" });
    expect(byName.get(ARSDORF_B)).toEqual({ name: "Ueschdref", lang: "lb" });
    expect(byName.get(ARSDORF_C)).toBeUndefined();
    expect(listingFetches("10355380")).toBe(1);
    expect(listingFetches("3932015")).toBe(1);
  });

  it("place_search_all names nothing on a result named after the leaf, though it fetches the listing (Paris)", async () => {
    routeByUrl([
      ...IDAHO,
      {
        match: "search?q=name:%22Paris%22",
        json: { entries: [entry("100", "Paris", "Paris, Bear Lake, Idaho, United States", "9001")] },
      },
      {
        match: "description/100",
        json: placeDescription("100", "Paris", "Paris, Bear Lake, Idaho, United States", "9001"),
      },
      { match: "places/9001", json: listing("9001", [["en", "Paris"], ["fr", "Paris"]], ["100"]) },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearchAllTool({ placeName: "Paris", contextName: "Idaho" });

    expect(result.matchType).toBe("exact");
    expect(result.results[0].matchedName).toBeUndefined();
  });

  it("costs no extra request when every result is named after the leaf (Paris)", async () => {
    routeByUrl([
      ...IDAHO,
      {
        match: "search?q=name:%22Paris%22",
        json: { entries: [entry("100", "Paris", "Paris, Bear Lake, Idaho, United States", "9001")] },
      },
      {
        match: "description/100",
        json: placeDescription("100", "Paris", "Paris, Bear Lake, Idaho, United States", "9001"),
      },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearch("Paris", "Idaho");

    expect(result.matchType).toBe("exact");
    expect(result.results[0].matchedName).toBeUndefined();
    expect(anyListingFetches()).toBe(0);
  });

  it("names nothing when the exact query matched only a qualifier", async () => {
    routeByUrl([
      { match: "search?q=name:Xqzwvillage~", json: { entries: [] } },
      {
        match: "search?q=name:%22Xqzwvillage%2C%20Germany%22",
        json: { entries: [entry("267", "Germany", "Germany", "10026773")] },
      },
      { match: "description/267", json: placeDescription("267", "Germany", "Germany", "10026773") },
      {
        match: "places/10026773",
        json: { places: [{ id: "10026773", names: [{ lang: "de", value: "Deutschland" }] }] },
      },
      { match: "attributes", ok: false, status: 404 },
    ]);

    const result = await placeSearch("Xqzwvillage, Germany");

    expect(result.matchType).toBe("exact");
    expect(result.results.map((r) => r.fullName)).toEqual(["Germany"]);
    expect(result.results[0].matchedName).toBeUndefined();
    expect(listingFetches("10026773")).toBe(1);
  });

  it("returns the results unnamed when the listing fetch fails, and place_search_all fetches it again", async () => {
    routeByUrl(ueschdrefRoutes({ match: "places/10355380", ok: false, status: 400 }));

    const result = await placeSearch("Ueschdref", "Luxembourg");

    expect(result.matchType).toBe("exact");
    expect(result.results.map((r) => r.fullName)).toContain(ARSDORF_A);
    expect(result.results.find((r) => r.fullName === ARSDORF_A)?.matchedName).toBeUndefined();

    // The failure was not cached as an empty listing: the expansion re-fetches
    // it and keeps the place.
    routeByUrl(ueschdrefRoutes(ARSDORF_LISTING));
    const all = await placeSearchAllTool({ placeName: "Ueschdref", contextName: "Luxembourg" });
    expect(all.results.map((r) => r.standardPlace)).toEqual(
      expect.arrayContaining([ARSDORF_A, ARSDORF_B]),
    );
    // The failed fetch, then the expansion's own.
    expect(listingFetches("10355380")).toBe(2);
  });
});

// Shapes from the live API, 2026-12-28: name:"Buffalo, Erie, New York, United
// States" scores State University of New York at Buffalo 100 and the city 84;
// the university's listing names it "Buffalo" among its own names.
describe("place_search verdict: a place of the text's own name beats one matched through another name", () => {
  const TEXT = "Buffalo, Erie, New York, United States";
  const SUNY = "State University of New York at Buffalo, Buffalo, Erie, New York, United States";
  const place = (id: string, name: string, fullName: string, type: string, pid: string) => ({
    id,
    display: { name, fullName, type },
    identifiers: { "http://gedcomx.org/Primary": [`https://api.familysearch.org/platform/places/${pid}`] },
  });
  const suny = place("10492519r", "State University of New York at Buffalo", SUNY, "School", "10492519");
  const city = place("4608724", "Buffalo", TEXT, "City", "904814");

  it("names the city, while the results keep FamilySearch's order and the university's matchedName", async () => {
    routeByUrl([
      {
        match: "search?q=name:",
        json: {
          entries: [
            { id: suny.id, score: 100, content: { gedcomx: { places: [suny] } } },
            { id: city.id, score: 84, content: { gedcomx: { places: [city] } } },
          ],
        },
      },
      { match: `description/${suny.id}`, json: { places: [suny] } },
      { match: `description/${city.id}`, json: { places: [city] } },
      { match: "attributes", ok: false, status: 404 },
      {
        match: "places/10492519",
        json: {
          places: [
            { id: "10492519", names: [{ lang: "en", value: "State University of New York at Buffalo" }, { lang: "en", value: "Buffalo" }] },
          ],
        },
      },
    ]);

    const result = await placeSearchTool({ placeName: TEXT });

    expect(result.verdict).toEqual({ standardPlace: TEXT });
    expect(result.results.map((r) => r.standardPlace)).toEqual([SUNY, TEXT]);
    expect(result.results[0].matchedName).toEqual({ name: "Buffalo", lang: "en" });
    expect(result.results[1].matchedName).toBeUndefined();
  });
});
