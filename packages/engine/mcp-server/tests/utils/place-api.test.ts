import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { searchPlace, getPlaceListing, getPlaceReps } from "../../src/utils/place-api.js";
import {
  configureFsBudget,
  __resetFsBudgetForTests,
} from "../../src/utils/fs-budget.js";

function emptyResponse() {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ entries: [] }),
  };
}

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockResolvedValue(emptyResponse());
});

describe("searchPlace", () => {
  it("phrase-quotes a multi-word name in the query", async () => {
    // Regression test: an unquoted multi-word `name:` value is parsed by
    // FamilySearch's search as an OR of tokens, so a place literally named
    // just one token (e.g. "West" in Cameroon) can outscore the real
    // multi-word place entirely. Verified live against the real API:
    // `q=name:West Bromwich` (unquoted) returns no West-Bromwich-shaped
    // result at all; `q=name:"West Bromwich"` (phrase-quoted) ranks the
    // correct England/UK entries first.
    await searchPlace("West Bromwich");

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const requestedUrl = mockFetch.mock.calls[0][0] as string;
    expect(requestedUrl).toContain(encodeURIComponent(`"West Bromwich"`));
    expect(requestedUrl).not.toContain(`name:${encodeURIComponent("West Bromwich")}&`);
    expect(requestedUrl).not.toMatch(/name:West(%20|\+)Bromwich(?!%22)/);
  });

  it("still quotes a single-word name (harmless, keeps the query construction uniform)", async () => {
    await searchPlace("Ohio");

    const requestedUrl = mockFetch.mock.calls[0][0] as string;
    expect(requestedUrl).toContain(encodeURIComponent(`"Ohio"`));
  });

  it("parses a successful response into SearchPlaceResult[]", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          entries: [
            {
              id: "rep1",
              score: 0.75,
              content: {
                gedcomx: {
                  places: [
                    {
                      display: {
                        name: "West Bromwich",
                        fullName: "West Bromwich, Staffordshire, England, United Kingdom",
                        type: "City",
                      },
                      identifiers: {
                        "http://gedcomx.org/Primary": [
                          "https://api.familysearch.org/platform/places/12345",
                        ],
                      },
                    },
                  ],
                },
              },
            },
          ],
        }),
    });

    const results = await searchPlace("West Bromwich");
    expect(results).toEqual([
      expect.objectContaining({
        placeId: "12345",
        placeRepId: "rep1",
        fullName: "West Bromwich, Staffordshire, England, United Kingdom",
        score: 0.75,
      }),
    ]);
  });
});

// Each of these fails on main. The suite was previously invariant to whether
// the sanitiser, the header and the qualifier worked at all: reverting
// place-api.ts wholesale left every test green, which is why they exist.
describe("searchPlace query sanitisation", () => {
  // Read the decoded `q` VALUE, not the whole URL: the URL always contains a
  // literal "?" as its query separator, so asserting on the raw string would
  // pass or fail for the wrong reason.
  const q = (i = 0) =>
    new URL(mockFetch.mock.calls[i][0] as string).searchParams.get("q") ?? "";
  const decoded = () => q(0);

  it("maps & to the word 'and' rather than dropping it", async () => {
    // Dropping the & deletes a token from the phrase and a shorter parent name
    // outscores the real place: live, "Manila American Cemetery & Memorial, ..."
    // returns the cemetery at 88 with the word and only the CITY of Manila at
    // 72 with the & removed.
    await searchPlace("Great & Little Singleton, Kirkham, Lancashire");
    expect(decoded()).toContain("Great and Little Singleton");
    expect(decoded()).not.toContain("&");
  });

  it("drops the documented wildcard and fuzzy operators", async () => {
    await searchPlace("Marshall Sal*, Missouri");
    expect(q(0)).not.toContain("*");
    await searchPlace("Alverson Cemetery #1, Owen, Indiana");
    expect(q(1)).not.toContain("#");
    await searchPlace("??Gren");
    expect(q(2)).not.toContain("?");
    expect(q(2)).toContain('name:"Gren"');
    await searchPlace("Wanrooij~, Noord-Brabant");
    expect(q(3)).not.toContain("~");
  });

  it("leaves characters that were never measured as harmful alone", async () => {
    // Hyphens are load-bearing in real names; parens and colons measured benign.
    await searchPlace("Bambecque, Nord, Hauts-de-France, France");
    expect(decoded()).toContain("Hauts-de-France");
  });

  it("leaves a lowercase parenthetical remark out of the query", async () => {
    // Its words are searched as place names: live, "Galicia, Austria (now
    // western Ukraine)" returned "Indian Territory" first, since a place is
    // called "Now", and "(present day …)" returned "Day, South Dakota".
    await searchPlace("Galicia, Austria (now western Ukraine)");
    expect(q(0)).toBe('name:"Galicia, Austria"');
    await searchPlace("Prussia (recorded as Poland, 1931)");
    expect(q(1)).toBe('name:"Prussia"');
    await searchPlace("Bohemia (now Czech Republic), Austria");
    expect(q(2)).toBe('name:"Bohemia, Austria"');
  });

  it("keeps a parenthesis that opens with a capital letter or a digit", async () => {
    await searchPlace("Vorden (Bronckhorst)");
    expect(q(0)).toBe('name:"Vorden (Bronckhorst)"');
    await searchPlace("Station (1st Ward), Ohio");
    expect(q(1)).toBe('name:"Station (1st Ward), Ohio"');
  });

  it.each([
    "Neustadt (bei Coburg), Bayern, Germany",
    "Neustadt (an der Waldnaab), Bayern, Germany",
    "Frankfurt (am Main), Hessen, Germany",
    "Freiburg (im Breisgau), Baden-Württemberg, Germany",
    "Nowe Miasto (nad Pilicą), Mazowieckie, Poland",
  ])("keeps the phrase in brackets that tells two towns apart (%s)", async (place) => {
    // Dropped, "Neustadt (an der Waldnaab)" resolved to Neustadt an der Aisch:
    // a different town in the same state, which the country check passes.
    await searchPlace(place);
    expect(q(0)).toBe(`name:"${place}"`);
  });

  it("keeps a remark that is the whole text, and an unclosed one", async () => {
    await searchPlace("(now Ukraine)");
    expect(q(0)).toBe('name:"(now Ukraine)"');
    await searchPlace("Galicia (now Ukraine");
    expect(q(1)).toBe('name:"Galicia (now Ukraine"');
  });

  it("returns [] without calling the API when sanitising empties the name", async () => {
    const results = await searchPlace("???");
    expect(results).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("pins Accept-Language so the persisted spelling cannot drift", async () => {
    await searchPlace("Bayern, Deutschland");
    const init = mockFetch.mock.calls[0][1] as { headers: Record<string, string> };
    expect(init.headers["Accept-Language"]).toBe("en");
  });
});

describe("searchPlace sends no fuzzy suffix", () => {
  it("sends a phrase-quoted, tilde-free query even when the caller text has a ~", async () => {
    await searchPlace("Wanrooij~");
    const q = new URL(mockFetch.mock.calls[0][0] as string).searchParams.get("q") ?? "";
    expect(q).toBe('name:"Wanrooij"');
  });
});

describe("searchPlace date qualifier", () => {
  it("omits +date: entirely when no date is given", async () => {
    await searchPlace("Rochdale, England");
    const sent = new URL(mockFetch.mock.calls[0][0] as string).searchParams.get("q") ?? "";
    expect(sent).not.toContain("+date:");
  });

  it("appends +date:+YYYY when a year is given", async () => {
    await searchPlace("Rochdale, England", { date: 1880 });
    // Undated this resolves to Greater Manchester, a county created in 1974.
    const sent = new URL(mockFetch.mock.calls[0][0] as string).searchParams.get("q") ?? "";
    expect(sent).toContain("+date:+1880");
  });

  it("keeps the qualifier outside the phrase-quoted name", async () => {
    await searchPlace("Rochdale, England", { date: 1880 });
    const sent = new URL(mockFetch.mock.calls[0][0] as string).searchParams.get("q") ?? "";
    expect(sent).toBe('name:"Rochdale, England" +date:+1880');
  });
});

describe("searchPlace parent filter and count", () => {
  const sentUrl = () => new URL(mockFetch.mock.calls[0][0] as string);

  it("sends neither when no option is given", async () => {
    await searchPlace("Paris");
    expect(sentUrl().searchParams.get("q")).toBe('name:"Paris"');
    expect(sentUrl().searchParams.has("count")).toBe(false);
  });

  it("filters by the parent's rep id with +parentId:{repId}~, outside the phrase", async () => {
    // The rep id (333, Maine), not the Primary id (16): measured 2026-12-10,
    // +parentId:16~ returns 204.
    await searchPlace("Paris", { parentRepId: "333" });
    expect(sentUrl().searchParams.get("q")).toBe('name:"Paris" +parentId:333~');
  });

  it("sends count as its own parameter", async () => {
    await searchPlace("Paris", { count: 100, parentRepId: "333", date: 1880 });
    expect(sentUrl().searchParams.get("count")).toBe("100");
    expect(sentUrl().searchParams.get("q")).toBe('name:"Paris" +date:+1880 +parentId:333~');
  });
});

// The budget lives in fetchWithTimeout, NOT fsFetch. place-api.ts reaches
// FamilySearch through fetchWithRetry directly -- 6 call sites, none through
// fsFetch -- so a budget hooked into fsFetch would leave every Places lookup
// uncounted while CI stayed green. Same for memories.ts, fs-image-fetch.ts and
// auth/refresh.ts.
describe("the FamilySearch budget covers place-api, which never calls fsFetch", () => {
  afterEach(() => {
    __resetFsBudgetForTests();
  });

  it("counts a Places lookup against the shared budget", async () => {
    configureFsBudget({ perMinute: 1 });

    await searchPlace("West Bromwich");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    mockFetch.mockClear();

    await expect(searchPlace("West Bromwich")).rejects.toThrow(/budget is spent/);
    // Refused before any network I/O.
    expect(mockFetch).toHaveBeenCalledTimes(0);
  });

  it("is unaffected when the budget is off", async () => {
    for (let i = 0; i < 10; i++) await searchPlace("West Bromwich");
    expect(mockFetch).toHaveBeenCalledTimes(10);
  });
});

describe("getPlaceListing", () => {
  // Arsdorf (Primary 10355380), live 2026-11-11: only the bare entry lists the
  // Luxembourgish name; the reps list "Arsdorf" alone.
  const arsdorf = {
    places: [
      {
        id: "10355380",
        names: [
          { lang: "fr", value: "Arsdorf" },
          { lang: "lb", value: "Ueschdref" },
          null,
          { value: "No language" },
        ],
      },
      {
        id: "11970028",
        place: { resourceId: "10355380" },
        display: { name: "Arsdorf", fullName: "Arsdorf, Rambrouch, Redange, Luxembourg", type: "Village" },
        names: [{ lang: "fr", value: "Arsdorf" }],
      },
      {
        id: "11970025",
        place: { resourceId: "10355380" },
        display: { name: "Arsdorf", fullName: "Arsdorf, Arsdorf, Redange, Luxembourg", type: "Village" },
        names: [{ lang: "fr", value: "Arsdorf" }],
      },
    ],
  };
  const ok = () => ({ ok: true, status: 200, json: async () => arsdorf });

  it("returns the bare entry's names with their languages, and the reps", async () => {
    mockFetch.mockResolvedValue(ok());

    const listing = await getPlaceListing("10355380");

    expect(listing.names).toEqual([
      { lang: "fr", name: "Arsdorf" },
      { lang: "lb", name: "Ueschdref" },
    ]);
    expect(listing.reps.map((r) => r.placeRepId)).toEqual(["11970028", "11970025"]);
  });

  it("leaves getPlaceReps returning the reps alone", async () => {
    mockFetch.mockResolvedValue(ok());

    const reps = await getPlaceReps("10355380");

    expect(reps).toEqual([
      { placeRepId: "11970028", fullName: "Arsdorf, Rambrouch, Redange, Luxembourg", names: ["Arsdorf"] },
      { placeRepId: "11970025", fullName: "Arsdorf, Arsdorf, Redange, Luxembourg", names: ["Arsdorf"] },
    ]);
  });

  it("returns an empty listing on a 404", async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 404, statusText: "Not Found" });

    expect(await getPlaceListing("1")).toEqual({ reps: [], names: [] });
  });
});
