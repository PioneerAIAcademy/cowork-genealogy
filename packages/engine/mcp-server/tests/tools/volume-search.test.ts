import { LOCAL } from "../../src/auth/principal.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

// The places-API conversion now lives in the shared resolver; mock it so the
// tool no longer fetches the places API (the fetch sequence is search,fulltext).
const mockResolveStandardPlaceToPlaceId = vi.hoisted(() => vi.fn());
const mockStandardPlaceToPlaceId = vi.hoisted(() => vi.fn());
const mockPlaceIdToRepIds = vi.hoisted(() => vi.fn());
const mockSameSitePlaces = vi.hoisted(() => vi.fn());
vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return {
    resolveStandardPlaceToPlaceId: mockResolveStandardPlaceToPlaceId,
    standardPlaceToPlaceId: mockStandardPlaceToPlaceId,
    placeIdToRepIds: mockPlaceIdToRepIds,
    sameSitePlaces: mockSameSitePlaces,
    ambiguousPlaceError: real.ambiguousPlaceError,
    mapWithConcurrency: real.mapWithConcurrency,
  };
});

import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import {
  volumeSearchTool,
  volumeSearchSchema,
  fitToBudget,
  mergeCoverages,
  filterSearchableVolumes,
  RESULT_CHAR_BUDGET,
} from "../../src/tools/volume-search.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { BROWSER_USER_AGENT } from "../../src/constants.js";
import type {
  VolumeSearchInput,
  MetadataRmsSearchResponse,
  MetadataRmsGroup,
} from "../../src/types/volume-search.js";
import { socketFetchFailure } from "../helpers/fetch-failed.js";
import { callTool } from "../helpers/call-tool.js";
import { markFsRefusal, configureFsBudget, __resetFsBudgetForTests } from "../../src/utils/fs-budget.js";
import { otherItemsOnFilms } from "../../src/utils/film-items.js";

const mockedGetValidToken = vi.mocked(getValidToken);
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

beforeEach(() => {
  mockFetch.mockReset();
  mockedGetValidToken.mockReset();
  mockedGetValidToken.mockResolvedValue("test-token");
  mockStandardPlaceToPlaceId.mockReset();
  mockStandardPlaceToPlaceId.mockResolvedValue("6137147");
  mockResolveStandardPlaceToPlaceId.mockReset();
  mockResolveStandardPlaceToPlaceId.mockResolvedValue({
    kind: "resolved",
    placeId: "6137147",
  });
  mockPlaceIdToRepIds.mockReset();
  mockPlaceIdToRepIds.mockResolvedValue(["2968392"]);
  mockSameSitePlaces.mockReset();
  mockSameSitePlaces.mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Fixtures ───────────────────────────────────────────────────────────

function makeGroup(overrides: Partial<MetadataRmsGroup> = {}): MetadataRmsGroup {
  return {
    id: "DGS-004452257",
    groupName: "004452257",
    languages: ["en", "la"],
    // Inline counts — returned when returnChildCounts:true is sent
    childCount: 412,
    indexedChildCount: 366,
    noIndexableDataChildCount: 0,
    coverages: [
      {
        place: "Edensor, Derbyshire, England, United Kingdom",
        datesOrig: "1726–1812",
        recordTypeOrig: "Burial Records",
      },
    ],
    ...overrides,
  };
}

function makeSearchResponse(
  groups: MetadataRmsGroup[],
  overrides: Partial<MetadataRmsSearchResponse> = {}
): MetadataRmsSearchResponse {
  return {
    groups,
    numberReturned: groups.length,
    totalCount: groups.length,
    ...overrides,
  };
}

function makeOkResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

function makeErrorResponse(status: number, statusText: string, body = "") {
  // `text` is what the non-OK arm reads. A real upstream 409 arrives with an
  // EMPTY body and an empty statusText, which is the shape that produced the
  // uninterpretable "409 ." the caller could do nothing with.
  return {
    ok: false,
    status,
    statusText,
    json: async () => ({}),
    text: async () => body,
  };
}

function makeFulltextResponse(ids: string[]) {
  return makeOkResponse({ ids });
}

// Helper: set up the standard 3-call sequence (places, search, fulltext)
function setupCalls(
  placeRepIds: number[],
  searchBody: MetadataRmsSearchResponse,
  fulltextIds: string[]
) {
  mockPlaceIdToRepIds.mockResolvedValueOnce(placeRepIds.map(String));
  mockFetch
    .mockResolvedValueOnce(makeOkResponse(searchBody))
    .mockResolvedValueOnce(makeFulltextResponse(fulltextIds));
}

// ─── Tests ───────────────────────────────────────────────────────────────

describe("volumeSearchTool", () => {
  // 1. Happy path
  it("returns results for placeId + year range", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([makeGroup()]),
      ["004452257"]
    );

    const result = await volumeSearchTool({
      standardPlace: "Edensor, Derbyshire, England, United Kingdom",
      startYear: 1730,
      endYear: 1810,
    }, LOCAL);

    expect(result.query).toEqual({
      standardPlace: "Edensor, Derbyshire, England, United Kingdom",
      startYear: 1730,
      endYear: 1810,
      pageSize: 50,
    });
    expect(result.totalResults).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0].imageGroupNumber).toBe("004452257");
    expect(result.results[0].imageCount).toBe(412);
    expect(result.results[0]).not.toHaveProperty("imagesViewable");
    expect(result.results[0].recordSearchablePercent).toBe(89);
    expect(result.results[0].fulltextSearchable).toBe(true);
    expect(result.results[0].languages).toEqual(["en", "la"]);
    expect(result.results[0].coverages).toEqual([
      {
        places: ["Edensor, Derbyshire, England, United Kingdom"],
        dateRange: "1726–1812",
        recordType: "Burial Records",
      },
    ]);
  });

  // 2. Missing placeId
  it("throws when standardPlace is missing", async () => {
    await expect(
      volumeSearchTool({ standardPlace: "" }, LOCAL)
    ).rejects.toThrow("volume_search requires a standardPlace.");
  });

  // 3. Year → ISO date string derivation
  it("derives fromDateString/toDateString from startYear/endYear", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);

    await volumeSearchTool({
      standardPlace: "Edensor, Derbyshire, England, United Kingdom",
      startYear: 1730,
      endYear: 1810,
    }, LOCAL);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.coverage.fromDateString).toBe("1730-01-01");
    expect(body.coverage.toDateString).toBe("1810-12-31");
  });

  it("omits date bounds from the request when no years are given", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);

    await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.coverage.fromDateString).toBeUndefined();
    expect(body.coverage.toDateString).toBeUndefined();
  });

  it("throws when endYear is before startYear", async () => {
    await expect(
      volumeSearchTool({
        standardPlace: "Edensor, Derbyshire, England, United Kingdom",
        startYear: 1810,
        endYear: 1730,
      }, LOCAL)
    ).rejects.toThrow("endYear must be greater than or equal to startYear.");
  });

  // 4. placeId → placeRepIds conversion
  it("converts placeId to placeRepIds in coverage.placeRepIds", async () => {
    setupCalls([2968392, 10609408], makeSearchResponse([makeGroup()]), []);

    await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);

    expect(mockResolveStandardPlaceToPlaceId).toHaveBeenCalledWith(
      "Edensor, Derbyshire, England, United Kingdom"
    );
    const searchCall = mockFetch.mock.calls[0];
    const body = JSON.parse(searchCall[1].body);
    expect(body.coverage.placeRepIds).toEqual([2968392, 10609408]);
  });

  // 5. Fixed fields
  it("sends types NATURAL, active true, pageSize 50, returnChildCounts true", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);

    await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.types).toEqual(["NATURAL"]);
    expect(body.active).toBe(true);
    expect(body.pageSize).toBe(50);
    expect(body.returnChildCounts).toBe(true);
  });

  // 6. The split group name is returned whole; no derived prefix
  it("returns a 3-segment groupName whole and no imageGroupPrefix", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([makeGroup({ groupName: "007621224_005_M99P-2TQ" })]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    expect(result.results[0].imageGroupNumber).toBe("007621224_005_M99P-2TQ");
    // record_search, fulltext_search and image_search all take the split name, so
    // the prefix was dead weight on every volume (issue #3611).
    expect(result.results[0]).not.toHaveProperty("imageGroupPrefix");
  });

  // 7. recordSearchablePercent calculation
  it("computes recordSearchablePercent correctly from inline counts", async () => {
    // 366 indexed / (412 total - 0 non-indexable) * 100 = ~88.8 → 89
    setupCalls(
      [2968392],
      makeSearchResponse([makeGroup({ childCount: 412, indexedChildCount: 366, noIndexableDataChildCount: 0 })]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    expect(result.results[0].recordSearchablePercent).toBe(89);
  });

  it("excludes non-indexable images from denominator", async () => {
    // 80 indexed / (100 - 20 non-indexable) * 100 = 100
    setupCalls(
      [2968392],
      makeSearchResponse([makeGroup({ childCount: 100, indexedChildCount: 80, noIndexableDataChildCount: 20 })]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    expect(result.results[0].recordSearchablePercent).toBe(100);
  });

  // 8. Zero denominator edge case
  it("sets recordSearchablePercent to null when denominator <= 0", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([makeGroup({ childCount: 10, indexedChildCount: 0, noIndexableDataChildCount: 10 })]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    expect(result.results[0].recordSearchablePercent).toBeNull();
  });

  // 9. Missing counts in response → null
  it("sets imageCount and recordSearchablePercent to null when counts are absent from group", async () => {
    const groupNoCount = makeGroup();
    delete (groupNoCount as Partial<MetadataRmsGroup>).childCount;
    delete (groupNoCount as Partial<MetadataRmsGroup>).indexedChildCount;
    setupCalls([2968392], makeSearchResponse([groupNoCount]), []);

    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    expect(result.results[0].imageCount).toBeNull();
    expect(result.results[0]).not.toHaveProperty("imagesViewable");
    expect(result.results[0].recordSearchablePercent).toBeNull();
  });

  // childCount counts only the images this user can view: upstream reports 0
  // for a volume whose images it refuses (probed 2026-12-14).
  it("marks a volume with no viewable images imagesViewable false and keeps it", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([
        makeGroup({ groupName: "refused", childCount: 0, indexedChildCount: 5 }),
        // Browse-only: images, none indexed. Viewable, so unmarked.
        makeGroup({ groupName: "open", indexedChildCount: 0 }),
      ]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    expect(result.results.map((g) => [g.imageGroupNumber, g.imageCount, g.imagesViewable])).toEqual([
      ["refused", 0, false],
      ["open", 412, undefined],
    ]);
    expect(result.results[1]).not.toHaveProperty("imagesViewable");
  });

  it("marks a refused volume on a later page from that page's own counts", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([makeGroup({ groupName: "page2-refused", childCount: 0, indexedChildCount: 0 })]),
      []
    );
    const result = await volumeSearchTool(
      { standardPlace: "Edensor, Derbyshire, England, United Kingdom", pageToken: "cursor-xyz" },
      LOCAL
    );
    expect(result.results[0].imagesViewable).toBe(false);
    // One search, no second permission-checked one.
    const searches = mockFetch.mock.calls.filter(([url]) => String(url).includes("/group/search"));
    expect(searches).toHaveLength(1);
    expect(JSON.parse(searches[0][1].body).permissionCheck).toBeUndefined();
  });

  // 10. fulltextSearchable true/false mapping
  it("sets fulltextSearchable true for groups in the fulltext response", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([makeGroup({ groupName: "004452257" })]),
      ["004452257"]
    );
    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    expect(result.results[0].fulltextSearchable).toBe(true);
  });

  it("sets fulltextSearchable false for groups not in the fulltext response", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([makeGroup({ groupName: "004452257" })]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    expect(result.results[0].fulltextSearchable).toBe(false);
  });

  // 11. fulltextSearchable null on fulltext call failure
  it("sets fulltextSearchable to null when fulltext call fails 3 times", async () => {
    mockFetch
      .mockResolvedValueOnce(makeOkResponse(makeSearchResponse([makeGroup()])))
      .mockRejectedValueOnce(new Error("network error"))
      .mockRejectedValueOnce(new Error("network error"))
      .mockRejectedValueOnce(new Error("network error"));

    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    expect(result.results[0].fulltextSearchable).toBeNull();
  });

  // 12. Fulltext batch URL includes all groupNames
  it("sends all groupNames in the fulltext batch call", async () => {
    const groups = [
      makeGroup({ id: "id-1", groupName: "111111111" }),
      makeGroup({ id: "id-2", groupName: "222222222" }),
    ];
    setupCalls([2968392], makeSearchResponse(groups), []);

    await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);

    // calls: [0] search, [1] fulltext
    const fulltextCall = mockFetch.mock.calls[1];
    expect(fulltextCall[0]).toContain("111111111");
    expect(fulltextCall[0]).toContain("222222222");
  });

  // 13. Coverage mapping
  it("maps coverages to places, dateRange, recordType", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([
        makeGroup({
          coverages: [
            { place: "Edensor", datesOrig: "1726–1812", recordTypeOrig: "Burial Records" },
          ],
        }),
      ]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    expect(result.results[0].coverages[0]).toEqual({
      places: ["Edensor"],
      dateRange: "1726–1812",
      recordType: "Burial Records",
    });
  });

  // 14. recordType: opaque concept ids dropped, `title:` provenance prefix stripped
  it("drops concept-id: values but keeps the type behind a title: prefix", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([
        makeGroup({
          coverages: [
            { place: "Edensor", recordTypeOrig: "concept-id:burial" },
            { place: "Edensor", recordTypeOrig: "title:Taxation" },
            { place: "Edensor", recordTypeOrig: "title: Probate records" },
            { place: "Edensor", recordTypeOrig: "Burial Records" },
            { place: "Edensor", recordTypeOrig: "title:" },
            // The same prefix lands on datesOrig, independently of the type:
            // live, `"title:1867-1908"` occurs beside a clean `"Death records"`.
            { place: "Edensor", datesOrig: "title:1683-1700", recordTypeOrig: "Court records" },
            { place: "Edensor", datesOrig: "1726-1812", recordTypeOrig: "Burial Records" },
          ],
        }),
      ]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    const coverages = result.results[0].coverages;
    // Opaque internal id — nothing a reader can use. A bare `title:` prefix
    // leaves nothing behind either, so both rows end with no type and no date
    // and merge into this first one.
    expect(coverages[0].recordType).toBeUndefined();
    expect(coverages).toHaveLength(6);
    // `title:` marks provenance, not a placeholder: the value is a real record
    // type and every live `title:`-prefixed value observed was one. Dropping
    // these hid the Swedish mantalslängder from volume_search (issue #572).
    expect(coverages[1].recordType).toBe("Taxation");
    expect(coverages[2].recordType).toBe("Probate records");
    // Unprefixed values are unaffected.
    expect(coverages[3].recordType).toBe("Burial Records");
    // dateRange carries the same provenance prefix and is stripped the same way.
    expect(coverages[4].dateRange).toBe("1683-1700");
    expect(coverages[4].recordType).toBe("Court records");
    // An unprefixed date range is untouched.
    expect(coverages[5].dateRange).toBe("1726-1812");
  });

  // 15. Empty result set
  it("handles empty totalCount:0 response", async () => {
    mockFetch
      .mockResolvedValueOnce(makeOkResponse({ totalCount: 0 }));

    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    expect(result.totalResults).toBe(0);
    expect(result.results).toHaveLength(0);
  });

  const EDENSOR_P = "Edensor, Derbyshire, England, United Kingdom";

  // 15a-15b. Structured coverage dates feed dateRange; the years are not emitted
  it("keeps datesOrig as dateRange and emits no startYear/endYear", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([
        makeGroup({
          coverages: [
            {
              place: "Edensor",
              datesOrig: "1726-1812",
              fromdateString: "1726-01-01T00:00:00",
              todateString: "1812-12-31T23:59:59.999",
            },
          ],
        }),
      ]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: EDENSOR_P }, LOCAL);
    const c = result.results[0].coverages[0];
    // datesOrig present, so dateRange stays the archival display text.
    expect(c.dateRange).toBe("1726-1812");
    // dateRange already carries the span; the structured pair repeated it on
    // every row, which was a third of an oversized page (issue #3611).
    expect(c).not.toHaveProperty("startYear");
    expect(c).not.toHaveProperty("endYear");
  });

  it("says which side of a one-sided span is open", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([
        makeGroup({
          coverages: [
            { place: "Edensor", todateString: "1812-12-31T23:59:59.999" },
            { place: "Edensor", fromdateString: "1870-01-01T00:00:00" },
          ],
        }),
      ]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: EDENSOR_P }, LOCAL);
    // With the structured years gone, dateRange is the only date on a row. A bare
    // "1870" would read as that one year, not as an open end.
    expect(result.results[0].coverages.map((c) => c.dateRange)).toEqual(["until 1812", "from 1870"]);
  });

  it("derives dateRange from the pair when datesOrig is absent", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([
        makeGroup({
          coverages: [
            {
              place: "Edensor",
              fromdateString: "1683-01-01T00:00:00",
              todateString: "1700-12-31T23:59:59.999",
            },
            // Equal years still render as a range, matching collections_search
            // exactly — one span, one format across both tools.
            {
              place: "Edensor",
              fromdateString: "1873-01-01T00:00:00",
              todateString: "1873-12-31T23:59:59.999",
            },
            // Neither year present — the field stays absent rather than "".
            { place: "Edensor" },
          ],
        }),
      ]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: EDENSOR_P }, LOCAL);
    const [span, single, none] = result.results[0].coverages;
    expect(span.dateRange).toBe("1683-1700");
    expect(single.dateRange).toBe("1873-1873");
    expect(none.dateRange).toBeUndefined();
  });

  it("falls back to the pair when datesOrig strips to nothing", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([
        makeGroup({
          coverages: [
            {
              place: "Edensor",
              // Strips to empty. Keying the fallback off presence rather than
              // emptiness would emit startYear/endYear with no dateRange.
              datesOrig: "title:",
              fromdateString: "1683-01-01T00:00:00",
              todateString: "1700-12-31T23:59:59.999",
            },
          ],
        }),
      ]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: EDENSOR_P }, LOCAL);
    expect(result.results[0].coverages[0].dateRange).toBe("1683-1700");
  });

  it("surfaces recordTypeConceptId only where recordType is missing", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([
        makeGroup({
          coverages: [
            {
              place: "Edensor",
              // Locale-specific display text with an unusable placeholder sibling:
              // the id is the only stable identifier of the two.
              recordTypeOrig: "Konfirmationslängd",
              recordTypeConceptId: 101655,
            },
            { place: "Edensor", recordTypeOrig: "concept-id:124231", recordTypeConceptId: 124231 },
          ],
        }),
      ]),
      []
    );
    const result = await volumeSearchTool({ standardPlace: EDENSOR_P }, LOCAL);
    const [named, placeholder] = result.results[0].coverages;
    expect(named.recordType).toBe("Konfirmationslängd");
    // Readable text present: the id adds nothing a reader uses, so it is left off.
    expect(named).not.toHaveProperty("recordTypeConceptId");
    // recordType is dropped as an opaque id, but the concept id still identifies it.
    expect(placeholder.recordType).toBeUndefined();
    expect(placeholder.recordTypeConceptId).toBe(124231);
  });

  // 15c-15f. Record-type group filtering

  it("expands a group to its anchor and sends it inside coverage", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);
    // Marriage carries no strays, so this isolates the anchor path.
    await volumeSearchTool({ standardPlace: EDENSOR_P, recordTypeGroups: ["Marriage"] }, LOCAL);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    // Inside `coverage`, not at the top level — at the top level it is ignored.
    expect(body.coverage.recordTypeConceptIds).toEqual([104727]);
    expect(body.recordTypeConceptIds).toBeUndefined();
  });

  it("sends a group's strays alongside its anchor", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);
    await volumeSearchTool({ standardPlace: EDENSOR_P, recordTypeGroups: ["Prison"] }, LOCAL);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    // 131448 police records, 130086 criminal records and 126416 criminal case
    // files all sit outside 123478's subtree, so containment cannot reach them.
    expect(body.coverage.recordTypeConceptIds.sort((a: number, b: number) => a - b)).toEqual(
      [123478, 131448, 130086, 126416].sort((a, b) => a - b)
    );
  });

  it("ORs multiple groups into one id array", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);
    await volumeSearchTool({
      standardPlace: EDENSOR_P,
      recordTypeGroups: ["Tax", "Census"],
    }, LOCAL);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    // Tax anchor + Tax stray + Census anchor + Census stray.
    expect(body.coverage.recordTypeConceptIds.sort((a: number, b: number) => a - b)).toEqual(
      [124410, 129065, 123363, 104611].sort((a, b) => a - b)
    );
  });

  it("sends a parent's anchor plus its descendants' strays, not their anchors", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);
    await volumeSearchTool({ standardPlace: EDENSOR_P, recordTypeGroups: ["Legal"] }, LOCAL);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    // Court, Probate, Wills and Land anchors are NOT enumerated — the API
    // expands 122797's subtree itself. Their strays are, because a stray sits
    // outside that subtree and containment cannot reach it.
    expect(body.coverage.recordTypeConceptIds.sort((a: number, b: number) => a - b)).toEqual(
      [122797, 127571, 127073, 129547].sort((a, b) => a - b)
    );
  });

  it("treats an empty recordTypeGroups array as no filter", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);
    await volumeSearchTool({ standardPlace: EDENSOR_P, recordTypeGroups: [] }, LOCAL);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    // Upstream treats an empty id list as no filter; omit it rather than send a
    // no-op that reads like a filter.
    expect(body.coverage.recordTypeConceptIds).toBeUndefined();
  });

  it("throws on an unknown group name and names the valid set", async () => {
    await expect(
      volumeSearchTool({ standardPlace: EDENSOR_P, recordTypeGroups: ["Taxation"] }, LOCAL)
    ).rejects.toThrow(/Unknown record-type group\(s\): Taxation.*Tax/s);
    // Never falls through to an unfiltered search: upstream answers an
    // unrecognised id with totalCount 0 and status 200, which is
    // indistinguishable from a genuine absence of records.
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each(["recordType", "record_type", "recordTypes"])(
    "rejects the sibling tools' %s instead of ignoring it",
    async (alias) => {
      // record_search and fulltext_search both take `recordType`; without the
      // dispatch guard the field is dropped and the search returns everything.
      const r = await callTool("volume_search", { standardPlace: EDENSOR_P, [alias]: "probate" });
      expect(r.isError).toBe(true);
      expect(r.text).toContain(
        `volume_search filters by recordTypeGroups (an array of group names), not ${alias}. Valid groups: `,
      );
      expect(mockFetch).not.toHaveBeenCalled();
    }
  );

  it("resends recordTypeGroups unchanged on the paginated follow-up call", async () => {
    // Two real invocations: page 1 returns a cursor, page 2 sends it back. The
    // point is that the filter is identical across them — omitting it mid-
    // pagination would silently widen the search rather than error.
    setupCalls(
      [2968392],
      makeSearchResponse([makeGroup()], { nextPageToken: "page-2-cursor" }),
      []
    );
    const first = await volumeSearchTool({
      standardPlace: EDENSOR_P,
      recordTypeGroups: ["Tax"],
    }, LOCAL);
    expect(first.nextPageToken).toBe("page-2-cursor");

    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);
    await volumeSearchTool({
      standardPlace: EDENSOR_P,
      recordTypeGroups: ["Tax"],
      pageToken: first.nextPageToken,
    }, LOCAL);

    // calls: [0] page-1 search, [1] page-1 fulltext, [2] page-2 search.
    const page1 = JSON.parse(mockFetch.mock.calls[0][1].body);
    const page2 = JSON.parse(mockFetch.mock.calls[2][1].body);
    expect(page2.nextPageToken).toBe("page-2-cursor");
    expect(page2.coverage.recordTypeConceptIds).toEqual(
      page1.coverage.recordTypeConceptIds
    );
    expect(page2.coverage.recordTypeConceptIds).toEqual([124410, 129065]);
  });

  it("rejects a non-array recordTypeGroups with a readable error", async () => {
    // The schema's enum is client-advisory — the server checks argument names,
    // not values — so a bare string is a reachable mistake. Without this the tool would
    // throw "filter is not a function" from inside validate().
    await expect(
      volumeSearchTool({
        standardPlace: EDENSOR_P,
        recordTypeGroups: "Tax",
      } as unknown as VolumeSearchInput, LOCAL)
    ).rejects.toThrow(/recordTypeGroups must be an array/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("echoes recordTypeGroups in query", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);
    const result = await volumeSearchTool({
      standardPlace: EDENSOR_P,
      recordTypeGroups: ["Tax"],
    }, LOCAL);
    expect(result.query.recordTypeGroups).toEqual(["Tax"]);
  });

  // 16. Pagination — nextPageToken returned and used
  it("returns nextPageToken when present in the response", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([makeGroup()], { nextPageToken: "abc123" }),
      []
    );
    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);
    expect(result.nextPageToken).toBe("abc123");
  });

  it("sends pageToken as nextPageToken in the request body", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);

    await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom", pageToken: "cursor-xyz" }, LOCAL);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.nextPageToken).toBe("cursor-xyz");
  });

  // 17. 401 error
  it("throws re-login guidance on 401", async () => {
    mockFetch
      .mockResolvedValueOnce(makeErrorResponse(401, "Unauthorized"));

    await expect(volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL)).rejects.toThrow(
      "FamilySearch session not accepted; call the login tool to re-authenticate."
    );
  });

  // 18. Network error (retried by fetchWithRetry before surfacing)
  it("throws on network error", async () => {
    mockFetch.mockRejectedValue(socketFetchFailure());

    await expect(volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL)).rejects.toThrow(
      /Could not reach FamilySearch volume search API: fetch failed <- ETIMEDOUT/
    );
  });

  // 19. Correct headers sent
  it("sends Authorization, Content-Type, User-Agent, and FS-User-Agent-Chain headers", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);

    await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);

    const searchCall = mockFetch.mock.calls[0];
    const headers = new Headers(searchCall[1].headers as HeadersInit);
    expect(headers.get("Authorization")).toBe("Bearer test-token");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(headers.get("User-Agent")).toBe(BROWSER_USER_AGENT);
    expect(headers.get("FS-User-Agent-Chain")).toBe("chesworth");
  });

  // Bonus: unresolvable place
  // The bodyless 409 from the session behind issue #1988 rendered as
  // "FamilySearch volume search API error: 409 ." -- status, space, full stop.
  // No cause is asserted here: no 409 in this path is reproducible, and a
  // guessed upstream diagnosis is worse than none.
  it("gives a bodyless 409 a recovery instruction instead of a bare status", async () => {
    mockFetch.mockResolvedValueOnce(makeErrorResponse(409, "", ""));

    const err = await volumeSearchTool(
      { standardPlace: "Pittsylvania, Virginia, United States", pageToken: "tok" },
      LOCAL
    ).then(
      () => null,
      (e: unknown) => e as Error
    );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("re-issue this search from the first page");
    expect(err?.message).toContain("omitting pageToken");
    // The defect itself: a status followed by nothing actionable.
    expect(err?.message).not.toMatch(/409 \./);
  });

  it("includes the upstream body on a 409 that has one", async () => {
    mockFetch.mockResolvedValueOnce(
      makeErrorResponse(409, "Conflict", "pageToken no longer valid")
    );

    const err = await volumeSearchTool(
      { standardPlace: "Pittsylvania, Virginia, United States", pageToken: "tok" },
      LOCAL
    ).then(
      () => null,
      (e: unknown) => e as Error
    );
    expect(err?.message).toContain("pageToken no longer valid");
    expect(err?.message).toContain("re-issue this search from the first page");
  });

  // The generic arm was reached by no test before this one. 400 rather than
  // 500 deliberately: fetchWithRetry retries 5xx and the caller then sees its
  // exhaustion message, not this one.
  it("keeps the status/statusText shape on a non-409 non-OK, plus any body", async () => {
    mockFetch.mockResolvedValueOnce(
      makeErrorResponse(400, "Bad Request", "upstream exploded")
    );

    const err = await volumeSearchTool(
      { standardPlace: "Pittsylvania, Virginia, United States" },
      LOCAL
    ).then(
      () => null,
      (e: unknown) => e as Error
    );
    expect(err?.message).toContain(
      "FamilySearch volume search API error: 400 Bad Request."
    );
    expect(err?.message).toContain("upstream exploded");
    // A 500 is not a paging problem; the pageToken advice must not leak into it.
    expect(err?.message).not.toContain("omitting pageToken");
  });

  // Shaped like a real upstream 409 body: a JSON error envelope of about 10,000
  // characters, almost all of it a Java stack trace, of which only `message` is
  // any use. The trace's lines here are invented.
  const PAGING_MESSAGE =
    "Paging state mismatch: the token does not match this query. Retry the search without setting the nextPageToken";
  const STACK =
    "org.familysearch.rms.PagingStateException: " + PAGING_MESSAGE + "\n" +
    "\tat org.familysearch.rms.group.GroupSearchService.search(GroupSearchService.java:211)\n".repeat(120);
  const errorEnvelope = (fields: Record<string, unknown>) =>
    JSON.stringify({ timestamp: "2026-10-30T14:02:11.000+00:00", status: 409, error: "Conflict", path: "/group/search", ...fields });

  async function errorFor(status: number, statusText: string, body: string) {
    mockFetch.mockResolvedValueOnce(makeErrorResponse(status, statusText, body));
    return volumeSearchTool(
      { standardPlace: "Pittsylvania, Virginia, United States", pageToken: "tok" },
      LOCAL
    ).then(
      () => null,
      (e: unknown) => e as Error
    );
  }

  it("cuts a 409's upstream body to its message, keeping the recovery", async () => {
    const body = errorEnvelope({ trace: STACK, message: PAGING_MESSAGE });
    expect(body.length).toBeGreaterThan(9_000);

    const err = await errorFor(409, "", body);

    expect(err?.message).toContain(PAGING_MESSAGE);
    expect(err?.message).toContain("re-issue this search from the first page");
    expect(err?.message).not.toContain("GroupSearchService");
    expect(err?.message).not.toContain('"timestamp"');
    expect(err!.message.length).toBeLessThan(600);
  });

  it("falls back to the first line of the trace when the body has no message", async () => {
    const err = await errorFor(409, "", errorEnvelope({ trace: STACK }));

    expect(err?.message).toContain("PagingStateException");
    expect(err?.message).not.toContain("GroupSearchService");
    expect(err!.message.length).toBeLessThan(600);
  });

  it("cuts a long plain-text body on the generic arm to 200 characters", async () => {
    const err = await errorFor(400, "Bad Request", `upstream exploded ${"x".repeat(5_000)}`);

    expect(err?.message).toContain("FamilySearch volume search API error: 400 Bad Request. upstream exploded");
    expect(err?.message).toMatch(/x…$/);
    const detail = err!.message.slice("FamilySearch volume search API error: 400 Bad Request. ".length);
    expect(detail).toHaveLength(200);
  });

  it("throws when the standard place cannot be resolved", async () => {
    mockResolveStandardPlaceToPlaceId.mockResolvedValueOnce({ kind: "unresolved" });

    const routine = await volumeSearchTool({ standardPlace: "Nowhere" }, LOCAL).catch((e: unknown) => e);
    expect(routine).toBeInstanceOf(RoutineAnswer);
    expect((routine as Error).message).toMatch(/Could not resolve "Nowhere"/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("a Places API failure behind an unresolved place is a fault, not a routine answer (#4865)", async () => {
    mockResolveStandardPlaceToPlaceId.mockResolvedValueOnce({ kind: "unresolved", fault: new Error("503") });

    const fault = await volumeSearchTool({ standardPlace: "Nowhere" }, LOCAL).catch((e: unknown) => e);
    expect((fault as Error).message).toMatch(/Could not resolve "Nowhere"/);
    expect(fault).not.toBeInstanceOf(RoutineAnswer);
  });

  // An ambiguous place used to raise the SAME "could not resolve" error as a
  // place that matches nothing, and the caller could not tell them apart. The
  // session behind issue #1988 dropped Franklin County from the research on
  // exactly that, then reported having searched it.
  it("names the candidates when the standard place is ambiguous", async () => {
    mockResolveStandardPlaceToPlaceId.mockResolvedValueOnce({
      kind: "ambiguous",
      candidates: [
        "Franklin, Virginia, United States (County)",
        "Franklin, Virginia, United States (Independent City)",
      ],
    });

    await expect(
      volumeSearchTool(
        { standardPlace: "Franklin, Virginia, United States" },
        LOCAL
      )
    ).rejects.toThrow(
      /matches more than one place: Franklin, Virginia, United States \(County\); Franklin, Virginia, United States \(Independent City\)\..*including the parenthesised type/
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // The two arms must not converge on one string: an ambiguity that reads as
  // "could not resolve" is the bug, not the fix.
  it("does not reuse the unresolvable wording for an ambiguous place", async () => {
    mockResolveStandardPlaceToPlaceId.mockResolvedValueOnce({
      kind: "ambiguous",
      candidates: ["A (County)", "B (City)"],
    });

    // Captured rather than `.rejects.not.toThrow`, which passes vacuously when
    // the promise RESOLVES -- i.e. it would still be green if the ambiguity
    // check were deleted entirely.
    const err = await volumeSearchTool(
      { standardPlace: "Franklin" },
      LOCAL
    ).then(
      () => null,
      (e: unknown) => e as Error
    );
    expect(err, "an ambiguous place must still throw").toBeInstanceOf(Error);
    expect(err?.message).not.toMatch(/Could not resolve/);
    expect(err?.message).toContain("A (County)");
  });

  // Bonus: resolved place has no representations
  it("throws when the place has no representations", async () => {
    mockPlaceIdToRepIds.mockResolvedValueOnce([]);

    await expect(
      volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL)
    ).rejects.toThrow(
      'No place representations found for "Edensor, Derbyshire, England, United Kingdom".'
    );
  });
});

// ─── Answer size (issue #3611) ───────────────────────────────────────────

// Over 50,000 characters Claude Code saves a tool result to a file the calling
// agents cannot Read. The fixture is the largest page measured in the hosted
// bundles: Freeborn, Minnesota 1870–1900, 100 volumes, a 99,517-character answer.
const FREEBORN: {
  response: MetadataRmsSearchResponse;
  fulltextIds: string[];
} = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "volume-search", "freeborn-1870-1900.json"),
    "utf8"
  )
);
const FREEBORN_P = "Freeborn, Minnesota, United States";
const HARD_LIMIT = 50_000;

function serveFreeborn(groups: MetadataRmsGroup[]) {
  mockFetch
    .mockResolvedValueOnce(
      makeOkResponse({ groups, numberReturned: groups.length, totalCount: 163, nextPageToken: "tok" })
    )
    .mockResolvedValueOnce(makeFulltextResponse(FREEBORN.fulltextIds));
}

function triples(groups: { coverages?: { place?: string; datesOrig?: string; recordTypeOrig?: string }[] }[]) {
  return new Set(
    groups.flatMap((g) =>
      (g.coverages ?? []).map((c) => JSON.stringify([c.place, c.datesOrig, c.recordTypeOrig]))
    )
  );
}

function listedTriples(result: { results: { coverages: { places: string[]; dateRange?: string; recordType?: string }[] }[] }) {
  return new Set(
    result.results.flatMap((g) =>
      g.coverages.flatMap((c) => c.places.map((p) => JSON.stringify([p, c.dateRange, c.recordType])))
    )
  );
}

describe("volumeSearchTool answer size", () => {
  it("fits the real first page under the budget with no coverage cut", async () => {
    // At the default pageSize of 50 the first page is volumes 0–49, which holds
    // all seven statewide muster rolls (31–48 coverage rows each) and is the
    // worst 50-volume window of the fixture.
    serveFreeborn(FREEBORN.response.groups!.slice(0, 50));

    const result = await volumeSearchTool({ standardPlace: FREEBORN_P, startYear: 1870, endYear: 1900 }, LOCAL);

    expect(JSON.parse(mockFetch.mock.calls[0][1].body).pageSize).toBe(50);
    expect(result.results).toHaveLength(50);
    // Merging alone is what makes it fit: the budget net never fired.
    expect(result.results.filter((g) => g.coverageCount != null)).toEqual([]);
    expect(JSON.stringify(result).length).toBeLessThan(RESULT_CHAR_BUDGET);
  });

  it("loses no place, date range or record type when merging", async () => {
    const groups = FREEBORN.response.groups!.slice(0, 50);
    serveFreeborn(groups);

    const result = await volumeSearchTool({ standardPlace: FREEBORN_P }, LOCAL);

    expect(listedTriples(result)).toEqual(triples(groups));
  });

  it("lists a volume's rows wholly outside the requested years, so none of its record types is lost", async () => {
    // search-images reads every record type a volume lists to tell a film of
    // several record sets from a single-type one.
    const groups = FREEBORN.response.groups!.slice(0, 50);
    const outside = groups
      .flatMap((g) => g.coverages ?? [])
      .filter((c) => Number(c.todateString?.slice(0, 4)) < 1870 || Number(c.fromdateString?.slice(0, 4)) > 1900);
    expect(outside.length).toBeGreaterThan(0);
    serveFreeborn(groups);

    const result = await volumeSearchTool({ standardPlace: FREEBORN_P, startYear: 1870, endYear: 1900 }, LOCAL);

    expect(listedTriples(result)).toEqual(triples(groups));
    for (const g of result.results) expect(g).not.toHaveProperty("coveragesOutsideYears");
  });

  it("keeps a denser page of 50 under the limit by shortening coverages, never dropping a volume", async () => {
    // Freeborn's volumes of 31 or more coverage rows, repeated to fill a
    // 50-volume page: denser than any page measured.
    const dense = FREEBORN.response.groups!.filter((g) => (g.coverages ?? []).length >= 31);
    expect(dense.length).toBeGreaterThan(5);
    serveFreeborn(Array.from({ length: 50 }, (_, i) => dense[i % dense.length]));

    const result = await volumeSearchTool({ standardPlace: FREEBORN_P }, LOCAL);

    expect(JSON.parse(mockFetch.mock.calls[0][1].body).pageSize).toBe(50);
    expect(result.results).toHaveLength(50);
    expect(result.nextPageToken).toBe("tok");
    const size = JSON.stringify(result).length;
    expect(size).toBeLessThan(HARD_LIMIT);
    expect(size).toBeLessThanOrEqual(RESULT_CHAR_BUDGET);
    const shortened = result.results.filter((g) => g.coverageCount != null);
    expect(shortened.length).toBeGreaterThan(0);
    for (const g of shortened) expect(g.coverageCount).toBeGreaterThan(g.coverages.length);
  });
});

describe("fitToBudget", () => {
  const coverage = (n: number) => ({ places: [`Town ${n}, Somewhere, United States`], dateRange: `${1800 + n}`, recordType: "Muster rolls" });
  const volume = (id: string, rows: number) => ({
    imageGroupNumber: id,
    imageCount: 10,
    recordSearchablePercent: null,
    fulltextSearchable: null,
    languages: ["en"],
    coverages: Array.from({ length: rows }, (_, i) => coverage(i)),
  });
  const page = (vols: ReturnType<typeof volume>[]) => ({
    query: { standardPlace: "X", pageSize: vols.length },
    totalResults: vols.length,
    results: vols,
  });

  it("returns an answer already under budget unchanged", () => {
    const input = page([volume("a", 3)]);
    expect(fitToBudget(input, 10_000)).toBe(input);
  });

  it("shortens only the volumes over the cap and marks exactly those", () => {
    const input = page([volume("big", 40), volume("small", 2)]);
    const budget = JSON.stringify(input).length - 100;

    const out = fitToBudget(input, budget);

    expect(JSON.stringify(out).length).toBeLessThanOrEqual(budget);
    expect(out.results.map((g) => g.imageGroupNumber)).toEqual(["big", "small"]);
    expect(out.results[0].coverageCount).toBe(40);
    expect(out.results[0].coverages.length).toBeLessThan(40);
    expect(out.results[1]).not.toHaveProperty("coverageCount");
    expect(out.results[1].coverages).toHaveLength(2);
  });

  it("shortens the longest volume first and leaves neighbours it has room for whole", () => {
    // Capping only "big" at 20 frees ~12,000 characters, so the 25-row neighbours
    // must keep all their rows even though they are over the first cap too.
    const input = page([volume("m1", 25), volume("big", 200), volume("m2", 25)]);
    const budget = JSON.stringify(input).length - 1_000;

    const out = fitToBudget(input, budget);

    expect(JSON.stringify(out).length).toBeLessThanOrEqual(budget);
    expect(out.results.map((g) => g.imageGroupNumber)).toEqual(["m1", "big", "m2"]);
    expect(out.results[1].coverages).toHaveLength(20);
    expect(out.results[1].coverageCount).toBe(200);
    for (const g of [out.results[0], out.results[2]]) {
      expect(g.coverages).toHaveLength(25);
      expect(g).not.toHaveProperty("coverageCount");
    }
  });

  it("keeps every volume and returns the most-shortened answer when nothing fits", () => {
    const input = page([volume("a", 5), volume("b", 5)]);
    const out = fitToBudget(input, 10);
    expect(out.results).toHaveLength(2);
    expect(out.results.every((g) => g.coverages.length === 1 && g.coverageCount === 5)).toBe(true);
  });
});

describe("mergeCoverages", () => {
  it("merges rows that differ only by place, in first-seen order without duplicates", () => {
    expect(
      mergeCoverages([
        { place: "Albert Lea", dateRange: "1881-1884", recordType: "Muster rolls" },
        { place: "Austin", dateRange: "1881-1884", recordType: "Muster rolls" },
        { place: "Albert Lea", dateRange: "1881-1884", recordType: "Muster rolls" },
        { place: "Albert Lea", dateRange: "1890", recordType: "Muster rolls" },
      ])
    ).toEqual([
      { places: ["Albert Lea", "Austin"], dateRange: "1881-1884", recordType: "Muster rolls" },
      { places: ["Albert Lea"], dateRange: "1890", recordType: "Muster rolls" },
    ]);
  });

  it("merges on the visible recordType even when the concept ids differ", () => {
    // Keyed on the id, these would print as two identical-looking rows.
    const out = mergeCoverages([
      { place: "A", dateRange: "1900", recordType: "Census", recordTypeConceptId: 1 },
      { place: "B", dateRange: "1900", recordType: "Census", recordTypeConceptId: 2 },
    ]);
    expect(out).toEqual([{ places: ["A", "B"], dateRange: "1900", recordType: "Census" }]);
  });

  it("keeps rows with no recordType apart when their concept ids differ, and shows the ids", () => {
    const out = mergeCoverages([
      { place: "A", dateRange: "1900", recordTypeConceptId: 1 },
      { place: "B", dateRange: "1900", recordTypeConceptId: 2 },
    ]);
    expect(out).toEqual([
      { places: ["A"], dateRange: "1900", recordTypeConceptId: 1 },
      { places: ["B"], dateRange: "1900", recordTypeConceptId: 2 },
    ]);
  });

  it("merges one span written with an en-dash and with a hyphen, keeping the first text", () => {
    // datesOrig writes "1881–1884"; the fallback from the structured pair writes "1881-1884".
    const out = mergeCoverages([
      { place: "A", dateRange: "1881–1884", recordType: "Muster rolls" },
      { place: "B", dateRange: "1881-1884", recordType: "Muster rolls" },
    ]);
    expect(out).toEqual([{ places: ["A", "B"], dateRange: "1881–1884", recordType: "Muster rolls" }]);
  });

  it("merges one span written with an em-dash or a spaced hyphen", () => {
    const out = mergeCoverages([
      { place: "A", dateRange: "1881—1884", recordType: "Muster rolls" },
      { place: "B", dateRange: "1881 - 1884", recordType: "Muster rolls" },
      { place: "C", dateRange: "1881-1884", recordType: "Muster rolls" },
    ]);
    expect(out).toEqual([{ places: ["A", "B", "C"], dateRange: "1881—1884", recordType: "Muster rolls" }]);
  });

  it("leaves places empty rather than listing a blank place", () => {
    expect(mergeCoverages([{ place: "", dateRange: "1900" }])).toEqual([{ places: [], dateRange: "1900" }]);
  });
});

describe("filterSearchableVolumes", () => {
  const indexed = (overrides: Record<string, unknown> = {}) => ({
    imageGroupNumber: "i1",
    imageCount: 10,
    recordSearchablePercent: 95,
    fulltextSearchable: false,
    languages: ["en"],
    coverages: [{ places: ["Edensor"], dateRange: "1870-1880", recordType: "Marriage Records" }],
    ...overrides,
  });
  const browseOnly = (overrides: Record<string, unknown> = {}) => ({
    imageGroupNumber: "b1",
    imageCount: 10,
    recordSearchablePercent: 10,
    fulltextSearchable: false,
    languages: ["en"],
    coverages: [{ places: ["Edensor"], dateRange: "1870-1880", recordType: "Death Records" }],
    ...overrides,
  });
  const page = (results: ReturnType<typeof indexed>[]) => ({
    query: { standardPlace: "X", pageSize: results.length },
    totalResults: results.length,
    results,
  });

  it("omits a volume at or above 50% recordSearchablePercent, labelled indexed", () => {
    const out = filterSearchableVolumes(page([indexed({ recordSearchablePercent: 50 })]));
    expect(out.results).toEqual([]);
    expect(out.searchableOmitted).toEqual(["indexed | Marriage Records | 1870-1880 | Edensor"]);
  });

  it("omits a fulltext-searchable volume below 50% recordSearchablePercent, labelled full-text", () => {
    const out = filterSearchableVolumes(
      page([indexed({ recordSearchablePercent: 4, fulltextSearchable: true })])
    );
    expect(out.searchableOmitted).toEqual(["full-text | Marriage Records | 1870-1880 | Edensor"]);
  });

  it("labels a volume that is both indexed and fulltext-searchable as indexed", () => {
    const out = filterSearchableVolumes(
      page([indexed({ recordSearchablePercent: 95, fulltextSearchable: true })])
    );
    expect(out.searchableOmitted).toEqual(["indexed | Marriage Records | 1870-1880 | Edensor"]);
  });

  it("keeps a volume whose signals are both null", () => {
    const out = filterSearchableVolumes(
      page([indexed({ recordSearchablePercent: null, fulltextSearchable: null })])
    );
    expect(out.results).toHaveLength(1);
    expect(out.searchableOmitted).toEqual([]);
  });

  it("keeps a volume below the bar with an unknown fulltext status", () => {
    const out = filterSearchableVolumes(
      page([indexed({ recordSearchablePercent: 30, fulltextSearchable: null })])
    );
    expect(out.results).toHaveLength(1);
  });

  it("omits a volume at or above the bar even when fulltextSearchable is null", () => {
    // Decided in review: a null fulltext check must not rescue a volume a
    // known signal already qualifies -- that would disable the filter on
    // every page where the full-text sub-fetch failed (it sets
    // fulltextSearchable: null on every volume).
    const out = filterSearchableVolumes(
      page([indexed({ recordSearchablePercent: 95, fulltextSearchable: null })])
    );
    expect(out.results).toEqual([]);
    expect(out.searchableOmitted).toEqual(["indexed | Marriage Records | 1870-1880 | Edensor"]);
  });

  it("carries a coverage's concept id in place of a missing recordType", () => {
    const out = filterSearchableVolumes(
      page([
        indexed({
          coverages: [{ places: ["Edensor"], dateRange: "1870-1880", recordTypeConceptId: 124443 }],
        }),
      ])
    );
    expect(out.searchableOmitted).toEqual(["indexed | concept-id:124443 | 1870-1880 | Edensor"]);
  });

  it("joins multiple places with a semicolon, not a comma, since place names already carry commas", () => {
    const out = filterSearchableVolumes(
      page([
        indexed({
          coverages: [
            {
              places: ["Edensor, Derbyshire, England", "Bakewell, Derbyshire, England"],
              dateRange: "1870-1880",
              recordType: "Marriage Records",
            },
          ],
        }),
      ])
    );
    expect(out.searchableOmitted).toEqual([
      "indexed | Marriage Records | 1870-1880 | Edensor, Derbyshire, England; Bakewell, Derbyshire, England",
    ]);
  });

  it("still emits one line for an omitted volume with no coverage rows", () => {
    const out = filterSearchableVolumes(page([indexed({ coverages: [] })]));
    expect(out.searchableOmitted).toEqual(["indexed |  |  | "]);
  });

  it("dedupes identical lines across different volumes", () => {
    const out = filterSearchableVolumes(page([indexed(), indexed({ imageGroupNumber: "i2" })]));
    expect(out.searchableOmitted).toEqual(["indexed | Marriage Records | 1870-1880 | Edensor"]);
  });

  it("keeps browse-only volumes in results beside omitted ones", () => {
    const out = filterSearchableVolumes(page([indexed(), browseOnly()]));
    expect(out.results).toEqual([browseOnly()]);
    expect(out.searchableOmitted).toEqual(["indexed | Marriage Records | 1870-1880 | Edensor"]);
  });

  it("leaves an already-under-budget answer's other fields untouched", () => {
    const input = page([browseOnly()]);
    const out = filterSearchableVolumes(input);
    expect(out.query).toBe(input.query);
    expect(out.totalResults).toBe(input.totalResults);
  });
});

describe("pageSize", () => {
  it("sends a caller's pageSize and echoes it in query", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);
    const result = await volumeSearchTool(
      { standardPlace: "Edensor, Derbyshire, England, United Kingdom", pageSize: 20 },
      LOCAL
    );
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).pageSize).toBe(20);
    expect(result.query.pageSize).toBe(20);
  });

  it.each([0, 51, 100, 2.5, "50", -1, Number.NaN])("refuses pageSize %s before any request", async (pageSize) => {
    await expect(
      volumeSearchTool(
        { standardPlace: "Edensor, Derbyshire, England, United Kingdom", pageSize: pageSize as number },
        LOCAL
      )
    ).rejects.toThrow("pageSize must be a whole number from 1 to 50.");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("accepts the bounds 1 and 50", async () => {
    for (const pageSize of [1, 50]) {
      setupCalls([2968392], makeSearchResponse([makeGroup()]), []);
      await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom", pageSize }, LOCAL);
    }
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).pageSize).toBe(1);
    expect(JSON.parse(mockFetch.mock.calls[2][1].body).pageSize).toBe(50);
  });

  it("advertises the same maximum it enforces", () => {
    expect(volumeSearchSchema.inputSchema.properties.pageSize.maximum).toBe(50);
  });

  it("names pageSize in the 409 recovery instruction", async () => {
    mockFetch.mockResolvedValueOnce(makeErrorResponse(409, "", ""));
    await expect(
      volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom", pageToken: "stale" }, LOCAL)
    ).rejects.toThrow(/recordTypeGroups and pageSize/);
  });
});

describe("volumeSearchTool — summary", () => {
  // The page call and the rollup's own 1,000-a-page call run together, so the
  // fetch mock answers by request body rather than by call order.
  function routeFetch(rollupSearch: () => unknown) {
    mockFetch.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url.includes("/fulltext/")) return makeFulltextResponse([]);
      const body = JSON.parse(init?.body ?? "{}");
      if (body.pageSize === 1000) return rollupSearch();
      return makeOkResponse(makeSearchResponse([makeGroup()]));
    });
  }

  it("refuses summary alongside pageToken, before any call", async () => {
    await expect(
      volumeSearchTool({ standardPlace: "Edensor", summary: true, pageToken: "abc" }, LOCAL)
    ).rejects.toThrow(/first page only/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("adds the rollup when asked", async () => {
    routeFetch(() =>
      makeOkResponse(
        makeSearchResponse([
          makeGroup({ coverages: [{ recordTypeConceptId: 123363, recordTypeConceptIdHierarchy: [123363] }] }),
          makeGroup({ groupName: "refused", childCount: 0, coverages: [{ recordTypeConceptId: 123363, recordTypeConceptIdHierarchy: [123363] }] }),
        ])
      )
    );
    const result = await volumeSearchTool({ standardPlace: "Edensor", summary: true }, LOCAL);
    expect(result.results).toHaveLength(1);
    expect(result.summary).toMatchObject({
      totalVolumes: 2,
      complete: true,
      notViewable: 1,
      byRecordType: [{ group: "Census", volumes: 2, browseOnly: 0 }],
    });
    expect(result.summaryError).toBeUndefined();
  });

  it("still returns the page, with summaryError, when the rollup fails", async () => {
    routeFetch(() => makeErrorResponse(400, "Bad Request", "pageSize too large"));
    const result = await volumeSearchTool({ standardPlace: "Edensor", summary: true }, LOCAL);
    expect(result.results).toHaveLength(1);
    expect(result.summary).toBeUndefined();
    expect(result.summaryError).toMatch(/400.*pageSize too large/);
  });

  it("defaults the page to 10 volumes with summary and echoes it", async () => {
    routeFetch(() => makeOkResponse(makeSearchResponse([makeGroup()])));
    const result = await volumeSearchTool({ standardPlace: "Edensor", summary: true }, LOCAL);
    const pageSizes = mockFetch.mock.calls
      .filter(([url]) => !String(url).includes("/fulltext/"))
      .map(([, init]) => JSON.parse(init.body).pageSize);
    expect(pageSizes).toContain(10);
    expect(pageSizes).not.toContain(50);
    expect(result.query.pageSize).toBe(10);
  });

  it("keeps a caller's pageSize with summary", async () => {
    routeFetch(() => makeOkResponse(makeSearchResponse([makeGroup()])));
    const result = await volumeSearchTool({ standardPlace: "Edensor", summary: true, pageSize: 30 }, LOCAL);
    expect(result.query.pageSize).toBe(30);
  });

  it("makes no rollup call when summary is not asked for", async () => {
    routeFetch(() => {
      throw new Error("rollup must not run");
    });
    const result = await volumeSearchTool({ standardPlace: "Edensor" }, LOCAL);
    expect(result.summary).toBeUndefined();
    expect(result.summaryError).toBeUndefined();
  });
});

describe("volumeSearchTool — omitSearchable (issue #4414)", () => {
  function mixedPage() {
    const searchable = Array.from({ length: 40 }, (_, i) =>
      makeGroup({
        groupName: `searchable-${i}`,
        childCount: 100,
        indexedChildCount: 90,
        noIndexableDataChildCount: 0,
        coverages: [
          {
            place: `Town ${i}, Somewhere, United States`,
            datesOrig: `${1800 + i}-${1810 + i}`,
            recordTypeOrig: "Census",
          },
        ],
      })
    );
    const browseOnly = Array.from({ length: 10 }, (_, i) =>
      makeGroup({
        groupName: `browse-${i}`,
        childCount: 100,
        indexedChildCount: 5,
        noIndexableDataChildCount: 0,
        coverages: [
          {
            place: `Hamlet ${i}, Somewhere, United States`,
            datesOrig: `${1850 + i}-${1860 + i}`,
            recordTypeOrig: "Probate Records",
          },
        ],
      })
    );
    return [...searchable, ...browseOnly];
  }

  it("leaves a refused full-text volume in results, marked, and still omits a viewable one", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([
        makeGroup({ groupName: "refused-ft", childCount: 0, indexedChildCount: 0 }),
        makeGroup({ groupName: "open-ft", indexedChildCount: 0 }),
      ]),
      ["refused-ft", "open-ft"]
    );
    const result = await volumeSearchTool(
      { standardPlace: "Edensor, Derbyshire, England, United Kingdom", omitSearchable: true },
      LOCAL
    );
    expect(result.results.map((g) => [g.imageGroupNumber, g.imagesViewable])).toEqual([["refused-ft", false]]);
    expect(result.searchableOmitted).toEqual([
      "full-text | Burial Records | 1726–1812 | Edensor, Derbyshire, England, United Kingdom",
    ]);
  });

  it("collapses a page's searchable volumes to lines, keeps only browse-only volumes in results, at under half the flag-off size", async () => {
    const groups = mixedPage();

    setupCalls([2968392], makeSearchResponse(groups), []);
    const withoutFlag = await volumeSearchTool(
      { standardPlace: "Edensor, Derbyshire, England, United Kingdom" },
      LOCAL
    );

    setupCalls([2968392], makeSearchResponse(groups), []);
    const withFlag = await volumeSearchTool(
      { standardPlace: "Edensor, Derbyshire, England, United Kingdom", omitSearchable: true },
      LOCAL
    );

    expect(withFlag.results).toHaveLength(10);
    expect(withFlag.results.every((g) => g.imageGroupNumber.startsWith("browse-"))).toBe(true);
    expect(withFlag.searchableOmitted).toHaveLength(40);
    expect(withFlag.totalResults).toBe(withoutFlag.totalResults);
    expect(JSON.stringify(withFlag).length).toBeLessThan(JSON.stringify(withoutFlag).length / 2);
  });

  it("keeps a volume whose signals are both null, and omits one at or above the bar despite an unknown fulltext status", async () => {
    const groups = [
      makeGroup({ groupName: "both-null" }),
      makeGroup({ groupName: "high-with-null-fulltext" }),
    ];
    delete (groups[0] as Partial<MetadataRmsGroup>).childCount;
    delete (groups[0] as Partial<MetadataRmsGroup>).indexedChildCount;
    // groups[1] keeps makeGroup's default 366/412 (~89%, >= the 50% bar). The
    // fulltext call fails all 3 retries, so both volumes' fulltextSearchable
    // comes back null -- the real-world shape of a failed full-text sub-fetch
    // (volume-search.ts mapGroup), which must not rescue a volume a known
    // signal already qualifies.
    mockFetch
      .mockResolvedValueOnce(makeOkResponse(makeSearchResponse(groups)))
      .mockRejectedValueOnce(new Error("network error"))
      .mockRejectedValueOnce(new Error("network error"))
      .mockRejectedValueOnce(new Error("network error"));

    const result = await volumeSearchTool(
      { standardPlace: "Edensor, Derbyshire, England, United Kingdom", omitSearchable: true },
      LOCAL
    );

    expect(result.results.map((g) => g.imageGroupNumber)).toEqual(["both-null"]);
    expect(result.searchableOmitted).toHaveLength(1);
  });

  it("is byte-identical to today's answer when the flag is false or absent", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), ["004452257"]);
    const base = await volumeSearchTool(
      { standardPlace: "Edensor, Derbyshire, England, United Kingdom" },
      LOCAL
    );

    setupCalls([2968392], makeSearchResponse([makeGroup()]), ["004452257"]);
    const explicitFalse = await volumeSearchTool(
      { standardPlace: "Edensor, Derbyshire, England, United Kingdom", omitSearchable: false },
      LOCAL
    );

    expect(JSON.stringify(explicitFalse)).toBe(JSON.stringify(base));
    expect(base).not.toHaveProperty("searchableOmitted");
    expect(explicitFalse).not.toHaveProperty("searchableOmitted");
  });

  it("totalResults stays upstream's count even when every volume on the page is omitted", async () => {
    setupCalls(
      [2968392],
      makeSearchResponse([makeGroup()], { totalCount: 5000, nextPageToken: "tok" }),
      ["004452257"]
    );
    const result = await volumeSearchTool(
      { standardPlace: "Edensor, Derbyshire, England, United Kingdom", omitSearchable: true },
      LOCAL
    );
    expect(result.results).toEqual([]);
    expect(result.searchableOmitted).toHaveLength(1);
    expect(result.totalResults).toBe(5000);
    expect(result.nextPageToken).toBe("tok");
  });

  it("advertises omitSearchable on the schema", () => {
    expect(volumeSearchSchema.inputSchema.properties).toHaveProperty("omitSearchable");
  });
});

describe("volumeSearchSchema — registers catalogued above the searched place", () => {
  // A search for a town returns volumes catalogued at the town, not those at the
  // municipality above it. A model that reads only the town's
  // answer reports a register as absent when it is catalogued one level up.
  it("tells the caller to search the place above as well", () => {
    expect(volumeSearchSchema.description).toMatch(/not\s+those\s+catalogued at the county, municipality or department above it/);
    expect(volumeSearchSchema.description).toMatch(/search the place above as well/);
  });
});

// ─── The same town's other places, and a film's other items (#5118) ─────────

// Real ids: film 005219332 holds four items; the Slovak place "Bojnice,
// Prievidza, Slovakia" (placeId 4280589) has its pre-1918 volumes filed under
// "Bajmócz, Nyitra, Hungary" (placeId 6444417, rep 3411409).
const FILM = "005219332";
const FILM_APID = "TH-1971-25975-10954-2";
const FILM_CHILDREN = ["M99X-H7F", "M99X-H7N", "M99X-H7V", "M99X-H72", "MMFY-G9F", "MMFY-L1X"];

function itemMeta(item: string, groupId: string, coverages: Record<string, unknown>[]) {
  return { groupName: `${FILM}_${item}_${groupId}`, types: ["NATURAL"], coverages };
}

const ITEM_META: Record<string, unknown> = {
  "M99X-H7F": itemMeta("001", "M99X-H7F", [
    { place: "Komárom, Komárom, Hungary", datesOrig: "1866-1868", recordTypeConceptId: 127577 },
  ]),
  "M99X-H7N": itemMeta("002", "M99X-H7N", [
    { place: "Komárno, Slovakia", datesOrig: "1834-1876", recordTypeOrig: "Death Registers" },
  ]),
  "M99X-H7V": itemMeta("003", "M99X-H7V", [
    {
      place: "Bajmócz, Nyitra, Hungary",
      fromdateString: "1877-01-01T00:00:00",
      todateString: "1900-12-31T23:59:59.999",
      recordTypeConceptId: 114490,
    },
  ]),
  "M99X-H72": itemMeta("004", "M99X-H72", [
    { place: "Bojnice, Prievidza, Slovakia", datesOrig: "1834-1876", recordTypeOrig: "Zoznam úmrtí" },
  ]),
};

function textResponse(status: number, body: string) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

/** Serve one page of `groups` and the film service by URL. An `overrides` key is
 *  a URL ending, answered first. */
function serveFilmPage(
  groups: MetadataRmsGroup[],
  {
    children = FILM_CHILDREN,
    meta = ITEM_META,
    overrides = {},
  }: {
    children?: string[];
    meta?: Record<string, unknown>;
    overrides?: Record<string, () => unknown>;
  } = {},
) {
  mockFetch.mockImplementation(async (url: string) => {
    for (const [ending, answer] of Object.entries(overrides)) {
      if (url.endsWith(ending)) return answer();
    }
    if (url.endsWith("/group/search")) return makeOkResponse(makeSearchResponse(groups));
    if (url.includes("/fulltext/")) return makeFulltextResponse([]);
    if (url.endsWith(`/group/${FILM}/apid`)) return textResponse(200, FILM_APID);
    if (url.endsWith(`/group/${FILM_APID}/children`)) return textResponse(200, JSON.stringify(children));
    const id = decodeURIComponent(url.split("/group/")[1] ?? "");
    if (id in meta) return textResponse(200, JSON.stringify(meta[id]));
    return textResponse(403, "");
  });
}

const BOJNICE = "Bojnice, Prievidza, Slovakia";
const ITEM_4 = makeGroup({ groupName: `${FILM}_004_M99X-H72`, id: "M99X-H72" });

function filmCalls(): string[] {
  return mockFetch.mock.calls
    .map((c) => String(c[0]))
    .filter((u) => u.includes("/group/") && !u.endsWith("/group/search"));
}

describe("volumeSearchTool — the same town's other places (#5118)", () => {
  it("searches the other places' representations after the place's own and names them in alsoSearched", async () => {
    mockPlaceIdToRepIds.mockResolvedValueOnce(["7107151", "7107154"]);
    mockSameSitePlaces.mockResolvedValueOnce([
      { placeId: "6444417", fullNames: ["Bajmócz, Nyitra, Hungary"], repIds: ["3411409", "7107154"] },
    ]);
    serveFilmPage([ITEM_4]);

    const result = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.coverage.placeRepIds).toEqual([7107151, 7107154, 3411409]);
    expect(result.alsoSearched).toEqual(["Bajmócz, Nyitra, Hungary"]);
    expect(mockSameSitePlaces).toHaveBeenCalledWith("6137147");
  });

  it("names a district kept by its full name with its type, and a town without one", async () => {
    mockPlaceIdToRepIds.mockResolvedValueOnce(["10608926"]);
    mockSameSitePlaces.mockResolvedValueOnce([
      { placeId: "6256026", fullNames: ["Ormskirk, Lancashire, England, United Kingdom"], repIds: ["3041305"], type: "Civil Registration District" },
      { placeId: "6444417", fullNames: ["Bajmócz, Nyitra, Hungary"], repIds: ["3411409"] },
    ]);
    serveFilmPage([ITEM_4]);

    const result = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);

    expect(result.alsoSearched).toEqual([
      "Ormskirk, Lancashire, England, United Kingdom (Civil Registration District)",
      "Bajmócz, Nyitra, Hungary",
    ]);
  });

  it("leaves alsoSearched off and the request unchanged when there is no other place", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);

    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);

    expect(JSON.parse(mockFetch.mock.calls[0][1].body).coverage.placeRepIds).toEqual([2968392]);
    expect(result).not.toHaveProperty("alsoSearched");
  });

  it("still searches the place itself when the lookup of its other places fails", async () => {
    mockSameSitePlaces.mockRejectedValueOnce(new Error("Places API down"));
    setupCalls([2968392], makeSearchResponse([makeGroup()]), []);

    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);

    expect(JSON.parse(mockFetch.mock.calls[0][1].body).coverage.placeRepIds).toEqual([2968392]);
    expect(result.results).toHaveLength(1);
    expect(result).not.toHaveProperty("alsoSearched");
  });

  it("lets a spent FamilySearch budget through instead of searching without the other places", async () => {
    mockSameSitePlaces.mockRejectedValueOnce(markFsRefusal(new Error("budget spent")));

    await expect(volumeSearchTool({ standardPlace: BOJNICE }, LOCAL)).rejects.toThrow("budget spent");
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("volumeSearchTool — a film's other items (#5118)", () => {
  it("lists the film's items the page did not return, in film order, with their coverage, skipping refused groups", async () => {
    serveFilmPage([ITEM_4]);

    const result = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);

    expect(result.otherItemsOnFilm).toEqual([
      {
        imageGroupNumber: `${FILM}_001_M99X-H7F`,
        coverages: [{ places: ["Komárom, Komárom, Hungary"], dateRange: "1866-1868", recordTypeConceptId: 127577 }],
      },
      {
        imageGroupNumber: `${FILM}_002_M99X-H7N`,
        coverages: [{ places: ["Komárno, Slovakia"], dateRange: "1834-1876", recordType: "Death Registers" }],
      },
      {
        imageGroupNumber: `${FILM}_003_M99X-H7V`,
        coverages: [{ places: ["Bajmócz, Nyitra, Hungary"], dateRange: "1877-1900", recordTypeConceptId: 114490 }],
      },
    ]);
    // The two MMFY groups answer 403: nothing about them can be listed, and a
    // refusal is not a failure.
    expect(result).not.toHaveProperty("otherItemsOnFilmUnchecked");
    expect(result).not.toHaveProperty("otherItemsOnFilmLeftOut");
    expect(result.results.map((g) => g.imageGroupNumber)).toEqual([`${FILM}_004_M99X-H72`]);
  });

  it("never lists a group the page already returned, and lists each film once", async () => {
    const item3 = makeGroup({ groupName: `${FILM}_003_M99X-H7V`, id: "M99X-H7V" });
    serveFilmPage([ITEM_4, item3]);

    const result = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);

    expect(result.otherItemsOnFilm?.map((i) => i.imageGroupNumber)).toEqual([
      `${FILM}_001_M99X-H7F`,
      `${FILM}_002_M99X-H7N`,
    ]);
    expect(filmCalls().filter((u) => u.endsWith("/apid"))).toHaveLength(1);
  });

  it("stops at 10 items a page and counts the groups it did not reach", async () => {
    const ids = Array.from({ length: 16 }, (_, i) => `M00X-${String(i).padStart(3, "0")}`);
    const meta = Object.fromEntries(
      ids.map((id, i) => [
        id,
        itemMeta(String(i + 1).padStart(3, "0"), id, [{ place: "Somewhere", datesOrig: "1850" }]),
      ]),
    );
    const onPage = makeGroup({ groupName: `${FILM}_001_${ids[0]}`, id: ids[0] });
    serveFilmPage([onPage], { children: ids, meta });

    const result = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);

    expect(result.otherItemsOnFilm).toHaveLength(10);
    expect(result.otherItemsOnFilm![0].imageGroupNumber).toBe(`${FILM}_002_${ids[1]}`);
    expect(result.otherItemsOnFilm![9].imageGroupNumber).toBe(`${FILM}_011_${ids[10]}`);
    expect(result.otherItemsOnFilmLeftOut).toBe(5);
    // Read in batches of six: 12 descriptions, not all 15.
    expect(filmCalls().filter((u) => /\/group\/M00X-/.test(u))).toHaveLength(12);
  });

  it("reads at most 20 descriptions a page, counting the rest as left out", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `M00X-${String(i).padStart(3, "0")}`);
    const onPage = makeGroup({ groupName: `${FILM}_001_M00X-999`, id: "M00X-999" });
    // Every group refuses its description (403), so none is an item.
    serveFilmPage([onPage], { children: ids, meta: {} });

    const result = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);

    expect(result).not.toHaveProperty("otherItemsOnFilm");
    expect(result.otherItemsOnFilmLeftOut).toBe(10);
    expect(filmCalls().filter((u) => /\/group\/M00X-/.test(u))).toHaveLength(20);
  });

  it("cuts an item's coverage to three rows and says how many there were", async () => {
    const meta = {
      ...ITEM_META,
      "M99X-H7F": itemMeta(
        "001",
        "M99X-H7F",
        [1840, 1850, 1860, 1870, 1880].map((y) => ({ place: "P", datesOrig: String(y) })),
      ),
    };
    serveFilmPage([ITEM_4], { meta });

    const result = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);

    const first = result.otherItemsOnFilm![0];
    expect(first.coverages.map((c) => c.dateRange)).toEqual(["1840", "1850", "1860"]);
    expect(first.coverageCount).toBe(5);
    expect(result.otherItemsOnFilm![1]).not.toHaveProperty("coverageCount");
  });

  it("names a film whose groups cannot be listed, and still returns the page", async () => {
    serveFilmPage([ITEM_4], { overrides: { [`/group/${FILM}/apid`]: () => textResponse(404, "") } });

    const result = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);

    expect(result.results).toHaveLength(1);
    expect(result).not.toHaveProperty("otherItemsOnFilm");
    expect(result.otherItemsOnFilmUnchecked).toEqual([
      `${FILM}: its groups could not be listed (Could not resolve image group number ${FILM} to an image group.)`,
    ]);
  });

  it("names the groups whose description failed other than with a refusal", async () => {
    serveFilmPage([ITEM_4], { overrides: { "/group/M99X-H7N": () => textResponse(404, "") } });

    const result = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);

    expect(result.otherItemsOnFilm?.map((i) => i.imageGroupNumber)).toEqual([
      `${FILM}_001_M99X-H7F`,
      `${FILM}_003_M99X-H7V`,
    ]);
    expect(result.otherItemsOnFilmUnchecked).toEqual([
      `${FILM}: these groups could not be read: M99X-H7N (404)`,
    ]);
  });

  it("names the film, and still returns the page, when the FamilySearch budget runs out on the film lookup", async () => {
    // Two calls: the search and the full-text check. The film lookup is refused.
    configureFsBudget({ perMinute: 2 });
    try {
      serveFilmPage([ITEM_4]);
      const result = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);
      expect(result.results).toHaveLength(1);
      expect(result.otherItemsOnFilmUnchecked).toHaveLength(1);
      expect(result.otherItemsOnFilmUnchecked![0]).toMatch(
        new RegExp(`^${FILM}: its groups could not be listed \\(.*budget`),
      );
    } finally {
      __resetFsBudgetForTests();
    }
  });

  it("makes no film call for a volume that is a whole film", async () => {
    setupCalls([2968392], makeSearchResponse([makeGroup({ groupName: "004452257" })]), []);

    const result = await volumeSearchTool({ standardPlace: "Edensor, Derbyshire, England, United Kingdom" }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result).not.toHaveProperty("otherItemsOnFilm");
    expect(result).not.toHaveProperty("otherItemsOnFilmUnchecked");
  });

  it("lists the film's other items for a volume omitSearchable takes out of results", async () => {
    const indexed = makeGroup({
      groupName: `${FILM}_004_M99X-H72`,
      id: "M99X-H72",
      childCount: 100,
      indexedChildCount: 90,
    });
    serveFilmPage([indexed]);

    const result = await volumeSearchTool({ standardPlace: BOJNICE, omitSearchable: true }, LOCAL);

    expect(result.results).toEqual([]);
    expect(result.otherItemsOnFilm).toHaveLength(3);
  });
});

describe("volume_search description (#5118)", () => {
  it("names the new fields and warns that a volume's labels can be wrong", () => {
    const d = volumeSearchSchema.description;
    for (const field of ["alsoSearched", "otherItemsOnFilm", "otherItemsOnFilmLeftOut", "otherItemsOnFilmUnchecked"]) {
      expect(d).toContain(field);
    }
    expect(d).toContain("can be wrong, so check the volume's first images");
  });
});

describe("volumeSearchTool — a later page searches what page 1 did (#5118)", () => {
  const EXTRA = [{ placeId: "6444417", fullNames: ["Bajmócz, Nyitra, Hungary"], repIds: ["3411409"] }];

  function servePage(token?: string) {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/group/search")) {
        return makeOkResponse(makeSearchResponse([makeGroup()], token ? { nextPageToken: token } : {}));
      }
      return makeFulltextResponse([]);
    });
  }

  it("carries the other places in nextPageToken, and the next page sends them without looking them up", async () => {
    mockPlaceIdToRepIds.mockResolvedValue(["7107151", "7107154"]);
    mockSameSitePlaces.mockResolvedValueOnce(EXTRA);
    servePage("UPSTREAM-1");

    const first = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);

    expect(first.nextPageToken).toMatch(/^vs1\./);
    servePage("UPSTREAM-2");
    const second = await volumeSearchTool({ standardPlace: BOJNICE, pageToken: first.nextPageToken }, LOCAL);

    expect(mockSameSitePlaces).toHaveBeenCalledTimes(1);
    const searches = mockFetch.mock.calls.filter((c) => String(c[0]).endsWith("/group/search"));
    const body = JSON.parse(searches[searches.length - 1][1].body);
    expect(body.nextPageToken).toBe("UPSTREAM-1");
    expect(body.coverage.placeRepIds).toEqual([7107151, 7107154, 3411409]);
    expect(second.alsoSearched).toEqual(["Bajmócz, Nyitra, Hungary"]);
    expect(second.nextPageToken).toMatch(/^vs1\./);
  });

  it("keeps upstream's token as it is when no other place was searched, and adds none on the next page", async () => {
    servePage("UPSTREAM-1");
    const first = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);
    expect(first.nextPageToken).toBe("UPSTREAM-1");

    // Even if the lookup would now find one, page 2 searches what page 1 did.
    mockSameSitePlaces.mockResolvedValue(EXTRA);
    servePage();
    const second = await volumeSearchTool({ standardPlace: BOJNICE, pageToken: "UPSTREAM-1" }, LOCAL);

    const searches = mockFetch.mock.calls.filter((c) => String(c[0]).endsWith("/group/search"));
    expect(searches).toHaveLength(2);
    const body = JSON.parse(searches[1][1].body);
    expect(body.nextPageToken).toBe("UPSTREAM-1");
    expect(body.coverage.placeRepIds).toEqual([2968392]);
    expect(second).not.toHaveProperty("alsoSearched");
  });

  it("refuses a damaged token of its own before any request", async () => {
    await expect(
      volumeSearchTool({ standardPlace: BOJNICE, pageToken: "vs1.not-json" }, LOCAL),
    ).rejects.toThrow("pageToken is not one this tool returned");
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("otherItemsOnFilms — limits (#5118)", () => {
  it("lists only the page's first six films and counts the rest in one line", async () => {
    const films = Array.from({ length: 30 }, (_, i) => `00600${String(i).padStart(4, "0")}`);
    mockFetch.mockImplementation(async (url: string) => {
      const id = decodeURIComponent(url.split("/group/")[1] ?? "");
      const film = films.find((f) => id.startsWith(f) || id.startsWith(`APID-${f}`));
      if (id === `${film}/apid`) return textResponse(200, `APID-${film}`);
      if (id === `APID-${film}/children`) return textResponse(200, JSON.stringify([`T${film}-ON`, `T${film}-IT`]));
      const other = films.find((f) => id === `T${f}-IT`);
      if (other) return textResponse(200, JSON.stringify({ groupName: `${other}_002_${id}`, coverages: [] }));
      return textResponse(403, "");
    });

    const out = await otherItemsOnFilms(films.map((f) => `${f}_001_T${f}-ON`), LOCAL);

    const listing = mockFetch.mock.calls.map((c) => String(c[0])).filter((u) => /\/(apid|children)$/.test(u));
    expect(listing).toHaveLength(12);
    expect(out.items.map((i) => i.imageGroupNumber)).toEqual(films.slice(0, 6).map((f) => `${f}_002_T${f}-IT`));
    expect(out.leftOut).toBe(0);
    expect(out.unchecked).toEqual(["24 more films on this page were not listed."]);
  });

  it("stops starting requests at its deadline and counts the groups it did not reach", async () => {
    let clock = 0;
    const ids = Array.from({ length: 15 }, (_, i) => `M00X-${String(i).padStart(3, "0")}`);
    const meta = Object.fromEntries(ids.map((id, i) => [id, itemMeta(String(i + 2).padStart(3, "0"), id, [])]));
    serveFilmPage([], { children: ids, meta });
    const served = mockFetch.getMockImplementation()!;
    // Every request takes 6 s of the 15 s.
    mockFetch.mockImplementation(async (url: string) => {
      clock += 6_000;
      return served(url);
    });

    const out = await otherItemsOnFilms([`${FILM}_001_M00X-999`], LOCAL, () => clock);

    // Listing took 12 s; one batch of six started with 3 s left; none after.
    expect(out.items).toHaveLength(6);
    expect(out.leftOut).toBe(9);
    expect(out.unchecked).toEqual([]);
  });

  it("stops reading at a spent FamilySearch budget and says so once", async () => {
    // Search, full-text, the film's apid and children, then three descriptions.
    configureFsBudget({ perMinute: 7 });
    try {
      serveFilmPage([ITEM_4]);
      const result = await volumeSearchTool({ standardPlace: BOJNICE }, LOCAL);
      expect(result.otherItemsOnFilm).toHaveLength(3);
      expect(result.otherItemsOnFilmLeftOut).toBe(2);
      expect(result.otherItemsOnFilmUnchecked).toEqual([
        "FamilySearch's request budget ran out before every film group was read.",
      ]);
    } finally {
      __resetFsBudgetForTests();
    }
  });

  it("reads no description once the budget has refused a film's listing", async () => {
    const other = "005219330";
    serveFilmPage([], {
      overrides: { [`/group/${other}/apid`]: () => Promise.reject(markFsRefusal(new Error("budget spent"))) },
    });

    const out = await otherItemsOnFilms([`${FILM}_004_M99X-H72`, `${other}_020_M9PR-J54`], LOCAL);

    expect(out.items).toEqual([]);
    expect(out.leftOut).toBe(5);
    expect(out.unchecked).toEqual([`${other}: its groups could not be listed (budget spent)`]);
    expect(filmCalls().filter((u) => /\/group\/(M99X|MMFY)-/.test(u))).toEqual([]);
  });

  it("still reports a failure read in the batch where the cap was reached", async () => {
    const ids = Array.from({ length: 15 }, (_, i) => `M00X-${String(i).padStart(3, "0")}`);
    const meta = Object.fromEntries(ids.map((id, i) => [id, itemMeta(String(i + 2).padStart(3, "0"), id, [])]));
    serveFilmPage([], { children: ids, meta, overrides: { [`/group/${ids[11]}`]: () => textResponse(404, "") } });

    const out = await otherItemsOnFilms([`${FILM}_001_M00X-999`], LOCAL);

    expect(out.items).toHaveLength(10);
    // Read 12: 10 listed, one item past the cap, one failure; 3 never read.
    expect(out.leftOut).toBe(4);
    expect(out.unchecked).toEqual([`${FILM}: these groups could not be read: ${ids[11]} (404)`]);
  });
});

describe("volumeSearchTool — titleContains (#5276)", () => {
  // Every volume of a national census sits at the country; only the title names
  // the parish. The tool reads them all (1,000 a page) and keeps the title matches.
  const census = (name: string, title: string) =>
    makeGroup({ groupName: name, title, indexedChildCount: 0, coverages: [{ place: "Norway", datesOrig: "1910/1910" }] });

  function routeFetch(groups: MetadataRmsGroup[]) {
    const bodies: Array<Record<string, unknown>> = [];
    mockFetch.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url.includes("/fulltext/")) return makeFulltextResponse([]);
      if (url.includes("group-service/group/search")) {
        bodies.push(JSON.parse(init?.body ?? "{}"));
        return makeOkResponse(makeSearchResponse(groups));
      }
      return makeOkResponse({});
    });
    return bodies;
  }

  const base: VolumeSearchInput = { standardPlace: "Norway", startYear: 1910, endYear: 1910 };

  it("returns only the volumes whose title names the place, including a spelling one letter off", async () => {
    const bodies = routeFetch([
      census("111", "Hjelmeland, Norge, Folketelling"),
      census("222", "Nerstrand, Norge, Folketelling"),
      census("333", "Bergen, Norge, Folketelling"),
    ]);
    const result = await volumeSearchTool({ ...base, titleContains: ["Nedstrand"] }, LOCAL);
    expect(result.results.map((g) => g.imageGroupNumber)).toEqual(["222"]);
    expect(result.totalResults).toBe(1);
    expect(result.titleSearch).toEqual({ volumesMatched: 3, volumesRead: 3 });
    expect(result.titleMatchesLeftOut).toBeUndefined();
    expect(result.nextPageToken).toBeUndefined();
    expect(result.query.titleContains).toEqual(["Nedstrand"]);
    expect(bodies[0].pageSize).toBe(1000);
  });

  it("answers no match as an empty page, still saying how many volumes were read", async () => {
    routeFetch([census("111", "Hjelmeland, Norge, Folketelling")]);
    const result = await volumeSearchTool({ ...base, titleContains: ["Tysvær"] }, LOCAL);
    expect(result.results).toEqual([]);
    expect(result.totalResults).toBe(0);
    expect(result.titleSearch).toEqual({ volumesMatched: 1, volumesRead: 1 });
  });

  it("pages through the matches with a token that needs the same titleContains", async () => {
    routeFetch([
      census("1", "Bergen, Norge, Folketelling"),
      census("2", "Bergen, Norge, Folketelling"),
      census("3", "Voss, Norge, Folketelling"),
      census("4", "Bergen, Norge, Folketelling"),
    ]);
    const first = await volumeSearchTool({ ...base, titleContains: ["Bergen"], pageSize: 2 }, LOCAL);
    expect(first.results.map((g) => g.imageGroupNumber)).toEqual(["1", "2"]);
    expect(first.titleMatchesLeftOut).toBe(1);
    expect(first.nextPageToken).toMatch(/^vt1\./);

    const second = await volumeSearchTool(
      { ...base, titleContains: ["Bergen"], pageSize: 2, pageToken: first.nextPageToken },
      LOCAL
    );
    expect(second.results.map((g) => g.imageGroupNumber)).toEqual(["4"]);
    expect(second.titleMatchesLeftOut).toBeUndefined();
    expect(second.nextPageToken).toBeUndefined();

    await expect(
      volumeSearchTool({ ...base, pageSize: 2, pageToken: first.nextPageToken }, LOCAL)
    ).rejects.toThrow(/same titleContains/);
  });

  it("pages by group number, so a read in another order neither repeats nor skips a match", async () => {
    const volumes = ["30", "4", "200", "1"].map((n) => census(n, "Bergen, Norge, Folketelling"));
    let read = 0;
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes("/fulltext/")) return makeFulltextResponse([]);
      if (url.includes("group-service/group/search")) {
        read++;
        return makeOkResponse(makeSearchResponse(read === 1 ? volumes : [...volumes].reverse()));
      }
      return makeOkResponse({});
    });
    const q = { ...base, titleContains: ["Bergen"], pageSize: 2 };
    const first = await volumeSearchTool(q, LOCAL);
    const second = await volumeSearchTool({ ...q, pageToken: first.nextPageToken }, LOCAL);
    expect(first.results.map((g) => g.imageGroupNumber)).toEqual(["1", "4"]);
    expect(second.results.map((g) => g.imageGroupNumber)).toEqual(["30", "200"]);
  });

  it("refuses an ordinary pageToken with titleContains", async () => {
    routeFetch([]);
    await expect(
      volumeSearchTool({ ...base, titleContains: ["Bergen"], pageToken: "upstream-token" }, LOCAL)
    ).rejects.toThrow(/not one a titleContains search returned/);
  });

  it("says how many volumes went unread when the place matches more than the read limit", async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes("/fulltext/")) return makeFulltextResponse([]);
      return makeOkResponse(
        makeSearchResponse([census("222", "Nerstrand, Norge, Folketelling")], { totalCount: 25000 })
      );
    });
    const result = await volumeSearchTool({ ...base, titleContains: ["Nedstrand"] }, LOCAL);
    expect(result.titleSearch!.volumesMatched).toBe(25000);
    expect(result.titleSearch!.volumesRead).toBeLessThan(25000);
  });

  it.each([
    [[], /1 to 10 words/],
    [["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"], /1 to 10 words/],
    [["  "], /at least 3 letters/],
    [["ab"], /at least 3 letters/],
    [[42], /1 to 10 words/],
  ])("refuses titleContains %j before any call", async (terms, message) => {
    await expect(
      volumeSearchTool({ ...base, titleContains: terms as string[] }, LOCAL)
    ).rejects.toThrow(message);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses titleContains with summary", async () => {
    await expect(
      volumeSearchTool({ ...base, titleContains: ["Bergen"], summary: true }, LOCAL)
    ).rejects.toThrow(/omit summary or titleContains/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("leaves a search without titleContains on one upstream page", async () => {
    const bodies = routeFetch([census("222", "Nerstrand, Norge, Folketelling")]);
    const result = await volumeSearchTool(base, LOCAL);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].pageSize).toBe(50);
    expect(result.titleSearch).toBeUndefined();
    expect(result.query.titleContains).toBeUndefined();
  });

  it("is described in the schema", () => {
    const props = volumeSearchSchema.inputSchema.properties as Record<string, unknown>;
    expect(props.titleContains).toBeDefined();
    expect(volumeSearchSchema.description).toContain("titleContains");
  });
});
