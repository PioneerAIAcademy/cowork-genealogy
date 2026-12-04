import { describe, it, expect, vi, beforeEach } from "vitest";
import { externalLinksSearchTool } from "../../src/tools/external-links-search.js";
import { collectionKey, dedupeCollections } from "../../src/utils/external-collections-store.js";
import { settleWithNoProjectStore, withNoProjectStore } from "../helpers/no-project-store.js";

// The curated list a place returns: how rows are merged, ordered and capped, and
// that the tool keeps no project state. Only the network and the place resolver
// are mocked.
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockResolve = vi.hoisted(() => vi.fn());
vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return {
    resolveStandardPlaceToPlaceId: mockResolve,
    ambiguousPlaceError: real.ambiguousPlaceError,
    placeSegments: real.placeSegments,
  };
});

const PA = "Pennsylvania, United States";
const SCHUYLKILL = "Schuylkill, Pennsylvania, United States";

function response(collections: unknown[], totalResults = collections.length): Response {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => ({ totalResults, collections }),
    headers: new Headers(),
  } as unknown as Response;
}

// Pennsylvania's list, shaped like the live one: the same URL more than once with
// different link text and years (84 of PA's 350 URLs do this), an Ancestry id with
// and without a trailing slash, and a MyHeritage URL with tracking parameters.
const paRows = [
  { url: "https://www.ancestry.com/search/collections/5164", linkText: "PA Wills", place: PA, record_type: "Probate", cost: "paid", content_type: "index", startYear: "1683", endYear: "1993" },
  { url: "https://www.ancestry.com/search/collections/5164/", linkText: "Pennsylvania Wills and Probate", place: PA, record_type: "Wills", cost: "paid", content_type: "index & images", startYear: "1700", endYear: "1800" },
  { url: "https://www.hsp.org/", linkText: "Historical Society of Pennsylvania", place: PA, record_type: "Societies", cost: "free", content_type: "unknown", startYear: "", endYear: "" },
  { url: "https://www.hsp.org/", linkText: "Subject Guide: Family History & Genealogy", place: PA, record_type: "Guides", cost: "free", content_type: "unknown", startYear: "1850", endYear: "1900" },
  { url: "https://www.myheritage.com/research/collection-10724/pa-deaths?utm_source=blog", linkText: "PA Deaths", place: PA, record_type: "Death", cost: "paid", content_type: "index", startYear: "1906", endYear: "1964" },
];
const schuylkillOnly = [
  { url: "https://example.org/schuylkill-churches", linkText: "Schuylkill churches", place: SCHUYLKILL, record_type: "Church Records", cost: "free", content_type: "index", startYear: "", endYear: "" },
  { url: "https://example.org/schuylkill-mines", linkText: "Schuylkill mine deaths", place: SCHUYLKILL, record_type: "Death", cost: "free", content_type: "index", startYear: "1870", endYear: "1930" },
];

beforeEach(() => {
  mockFetch.mockReset();
  mockResolve.mockReset();
  mockResolve.mockResolvedValue({ kind: "resolved", placeId: "23" });
});

describe("collection keys and dedupe", () => {
  it("keys an Ancestry id the same in every URL form, MyHeritage without its query, else the URL", () => {
    expect(collectionKey("https://www.ancestry.com/search/collections/5164")).toBe("ancestry:5164");
    expect(collectionKey("https://www.ancestry.com/search/collections/5164/")).toBe("ancestry:5164");
    expect(collectionKey("https://search.ancestry.com/cgi-bin/sse.dll?dbid=5164&h=1")).toBe("ancestry:5164");
    expect(collectionKey("https://www.myheritage.com/research/collection-10724/x?utm_source=b")).toBe(
      "https://www.myheritage.com/research/collection-10724/x",
    );
    expect(collectionKey("https://www.hsp.org/")).toBe("https://www.hsp.org/");
    expect(collectionKey("https://example.com/?dbid=5")).toBe("https://example.com/?dbid=5");
  });

  it("merges record types, spans the years, and stays undated when any variant is", () => {
    const rows = dedupeCollections(paRows);
    const wills = rows.find((r) => r.key === "ancestry:5164")!;
    expect(wills.record_types).toEqual(["Probate", "Wills"]);
    expect([wills.start_year, wills.end_year]).toEqual(["1683", "1993"]);
    // One hsp.org copy is undated, so the merged row is too: a year filter that
    // would have kept that copy keeps the row.
    const hsp = rows.find((r) => r.key === "https://www.hsp.org/")!;
    expect([hsp.start_year, hsp.end_year]).toEqual(["", ""]);
    expect(rows).toHaveLength(3);
  });

  it("takes the earliest start and latest end across copies, whichever copy sorts first", () => {
    const [row] = dedupeCollections([
      { url: "https://x.org/a", linkText: "A", place: PA, startYear: "1900", endYear: "1910" },
      { url: "https://x.org/a", linkText: "B", place: PA, startYear: "1850", endYear: "1920" },
    ]);
    expect([row.start_year, row.end_year]).toEqual(["1850", "1920"]);
  });

  it("counts a one-sided copy as that single year in the span", () => {
    const [row] = dedupeCollections([
      { url: "https://x.org/a", place: PA, startYear: "1900", endYear: "" },
      { url: "https://x.org/a", place: PA, startYear: "", endYear: "1850" },
    ]);
    expect([row.start_year, row.end_year]).toEqual(["1850", "1900"]);
  });

  it("does not treat a tracking or id query as place-scoping", () => {
    const [mh] = dedupeCollections([
      { url: "https://www.myheritage.com/research/collection-1/x", place: PA },
      { url: "https://www.myheritage.com/research/collection-1/x?s=218489221&utm_source=b", place: PA },
    ]);
    expect(mh.url).toBe("https://www.myheritage.com/research/collection-1/x");
    // Ancestry's legacy db.aspx parameters do not scope either: the bare URL, first
    // in code-unit order, is kept.
    const [anc] = dedupeCollections([
      { url: "https://search.ancestry.com/search/db.aspx?htx=List&dbid=1061&o_iid=41&geo_a=r", place: PA },
      { url: "https://search.ancestry.com/cgi-bin/sse.dll?dbid=1061", place: PA },
    ]);
    expect(anc.url).toBe("https://search.ancestry.com/cgi-bin/sse.dll?dbid=1061");
  });

  it("keeps the URL that scopes the search to the place over a bare one", () => {
    const rows = dedupeCollections([
      { url: "https://www.ancestry.com/search/collections/7488", linkText: "Passenger lists", place: PA },
      { url: "https://www.ancestry.com/search/collections/7488?arrival=_pennsylvania-usa_41", linkText: "Passenger lists", place: PA },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].url).toBe("https://www.ancestry.com/search/collections/7488?arrival=_pennsylvania-usa_41");
  });

  it("keeps an https copy over an http one, even when the http one carries legacy Ancestry parameters", () => {
    const [row] = dedupeCollections([
      { url: "http://search.ancestry.com/search/db.aspx?htx=List&dbid=1061&o_iid=41&geo_a=r", place: PA },
      { url: "https://www.ancestry.com/search/collections/1061/", place: PA },
    ]);
    expect(row.key).toBe("ancestry:1061");
    expect(row.url).toBe("https://www.ancestry.com/search/collections/1061/");
  });

  it("is independent of the API's row order", () => {
    const a = JSON.stringify(dedupeCollections(paRows));
    const b = JSON.stringify(dedupeCollections([...paRows].reverse()));
    const c = JSON.stringify(dedupeCollections([paRows[3], paRows[1], paRows[4], paRows[0], paRows[2]]));
    expect(b).toBe(a);
    expect(c).toBe(a);
  });
});

describe("the inline list", () => {
  it("counts totalForPlace after dedupe, and takes text and cost from the first variant", async () => {
    mockFetch.mockResolvedValueOnce(response(paRows));
    const r = await externalLinksSearchTool({ standardPlace: PA });
    expect(r.totalForPlace).toBe(3);
    const wills = dedupeCollections(paRows).find((x) => x.key === "ancestry:5164")!;
    expect([wills.link_text, wills.cost, wills.content_type]).toEqual(["PA Wills", "paid", "index"]);
  });

  it("accepts exactly 1,000 rows as a complete list", async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ url: `https://example.org/${i}`, place: PA }));
    mockFetch.mockResolvedValueOnce(response(rows));
    const r = await externalLinksSearchTool({ standardPlace: PA });
    expect(r.totalForPlace).toBe(1000);
  });

  it("puts the county's own rows first, so the cap never drops them", async () => {
    const state = Array.from({ length: 250 }, (_, i) => ({ url: `https://example.com/s${String(i).padStart(3, "0")}`, place: PA }));
    mockFetch.mockResolvedValueOnce(response([...state, ...schuylkillOnly]));
    const r = await externalLinksSearchTool({ standardPlace: SCHUYLKILL });
    expect(r.inlineCapped).toBe(true);
    expect(r.results.slice(0, 2).map((x) => x.url).sort()).toEqual(schuylkillOnly.map((x) => x.url).sort());
  });

  it("keeps the inline copy in place-then-key order, so the cap drops the end of it", async () => {
    const rows = Array.from({ length: 260 }, (_, i) => ({ url: `https://example.com/c${String(259 - i).padStart(3, "0")}`, place: PA }));
    mockFetch.mockResolvedValueOnce(response(rows));
    const r = await externalLinksSearchTool({ standardPlace: PA });
    expect(r.results[0].url).toBe("https://example.com/c000");
    expect(r.results[199].url).toBe("https://example.com/c199");
  });
});

describe("external_links_search — no project state", () => {
  // What a caller that still sends a `projectPath` would pass.
  const STRAY = { projectPath: "/somewhere/proj_0123456789abcdef" };

  it("never calls the project store, ignores a stray projectPath, and returns only the list", async () => {
    mockFetch.mockResolvedValueOnce(response(paRows));
    const { result, calls } = await withNoProjectStore(() =>
      externalLinksSearchTool({ standardPlace: PA, ...STRAY } as never),
    );
    expect(result.totalForPlace).toBe(3);
    expect(result.returned).toBe(3);
    expect(calls).toEqual([]);
    for (const key of ["stored", "collectionsError", "staged", "stagingError", "unloggedSearches", "nilSearchNeedsLog"]) {
      expect(result).not.toHaveProperty(key);
    }
  });

  it("calls no store for a place with no links at all", async () => {
    mockFetch.mockResolvedValueOnce(response([]));
    const { result, calls } = await withNoProjectStore(() =>
      externalLinksSearchTool({ standardPlace: PA, ...STRAY } as never),
    );
    expect(result.returned).toBe(0);
    expect(calls).toEqual([]);
  });

  it("refuses a place over the 1,000-row cap without recording it, and says nothing about a project", async () => {
    mockFetch.mockResolvedValueOnce(response([{ url: "https://example.org/a" }], 1998));
    const { outcome, calls } = await settleWithNoProjectStore(() =>
      externalLinksSearchTool({ standardPlace: "United States", ...STRAY } as never),
    );
    expect(outcome.status).toBe("rejected");
    const message = outcome.status === "rejected" ? (outcome.reason as Error).message : "";
    expect(message).toMatch(/1998 curated links.*no list is returned\. For a smaller place inside it/s);
    expect(message).not.toMatch(/projectPath|stored|project/i);
    expect(calls).toEqual([]);
  });

  it("refuses a partial list without touching a store", async () => {
    mockFetch.mockResolvedValueOnce(response([{ url: "https://example.org/a" }], 999));
    const { outcome, calls } = await settleWithNoProjectStore(() =>
      externalLinksSearchTool({ standardPlace: PA, ...STRAY } as never),
    );
    expect(outcome.status).toBe("rejected");
    const message = outcome.status === "rejected" ? (outcome.reason as Error).message : "";
    expect(message).toMatch(/1 of the 999/);
    expect(message).not.toMatch(/stored|surface this/i);
    expect(calls).toEqual([]);
  });
});
