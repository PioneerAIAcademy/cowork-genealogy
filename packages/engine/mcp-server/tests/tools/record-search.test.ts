import { LOCAL } from "../../src/auth/principal.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

// FamilySearch's matcher unless a test names the service: LOCAL reads the
// developer's own config.json, which may name the service.
const matcherSettingsMock = vi.hoisted(() => vi.fn());
// No starting-tree fixture unless a test sets one: LOCAL reads the developer's own
// config.json, which a lite run may have left one in.
const treeFixtureMock = vi.hoisted(() => vi.fn(async (): Promise<unknown> => undefined));
vi.mock("../../src/auth/config.js", async (orig) => ({
  ...(await orig<typeof import("../../src/auth/config.js")>()),
  getMatcherSettings: matcherSettingsMock,
  getTreeFixtureSetting: treeFixtureMock,
}));

// Place standardization runs inside the converter now; stub the network
// resolver so these tool tests stay offline and deterministic (no standard_place
// is added — that behavior is covered in gedcomx-standardize.test.ts).
vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return {
    ...actual,
    resolveStandardPlace: vi.fn().mockResolvedValue(null),
    // No place expansion unless a test asks for one (issue #4067), so the
    // ordered fetch mocks below keep meaning "the one search request".
    placeSearchNames: vi.fn().mockResolvedValue(null),
    // No country lookup unless a test asks for one, for the same reason.
    familySearchCountryName: vi.fn().mockResolvedValue(null),
    familySearchSubdivisionNames: vi.fn().mockResolvedValue(null),
  };
});

import {
  recordSearchTool,
  __clearSubdivisionChecksForTests,
  searchRetryOptions,
  buildSearchUrl,
  applyAltNameAutoPair,
  validateInput,
  mapEntry,
  findRepresentedPerson,
  parseUpstreamErrorBody,
  recordSearchToolSchema,
  RELATIVE_NAMED_MAX_PAGES,
  recordSearchSummaryTool,
  shapeSurvey,
  fitSurvey,
  fitRecordSearchAnswer,
} from "../../src/tools/record-search.js";
import { getValidToken } from "../../src/auth/refresh.js";
import {
  familySearchCountryName,
  familySearchSubdivisionNames,
  placeSearchNames,
} from "../../src/utils/place-resolver.js";
import { BROWSER_USER_AGENT, TOOL_RESULT_CHAR_BUDGET } from "../../src/constants.js";
import { toSimplified } from "../../src/utils/gedcomx-convert.js";
import type { GedcomX } from "../../src/types/gedcomx.js";
import type {
  FSSearchEntry,
  FSSearchResponse,
  RecordSearchSummaryResponse,
  RecordSearchResult,
  RecordSearchToolResponse,
} from "../../src/types/record-search.js";
import { compactStagedRecordSearch } from "../../src/utils/staged-compaction.js";
import { callTool } from "../helpers/call-tool.js";
import type { KinPrefix, KinTerm } from "../../src/types/relative-terms.js";
import { mkdtemp, rm, readFile, writeFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { __resetUserLimitsForTests, awaitRecordSearchSlot } from "../../src/utils/user-limits.js";
import { isFsBudgetExhausted, markFsRefusal } from "../../src/utils/fs-budget.js";

const mockedGetValidToken = vi.mocked(getValidToken);
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

beforeEach(() => {
  // The record-search budget is module state and covers LOCAL (#4707): without
  // this, the file's searches would share one budget across tests.
  __resetUserLimitsForTests();
  mockFetch.mockReset();
  mockedGetValidToken.mockReset();
  mockedGetValidToken.mockResolvedValue("test-token");
  matcherSettingsMock.mockReset();
  matcherSettingsMock.mockResolvedValue({ backend: "familysearch" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeOkResponse(body: FSSearchResponse): {
  ok: true;
  status: 200;
  statusText: "OK";
  json: () => Promise<FSSearchResponse>;
} {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => body,
  };
}

/** FamilySearch's matchTwoExamples answer: one candidate at `score`. */
function matchResponse(score: number) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => ({
      entries: [{ id: "https://familysearch.org/ark:/61903/4:1:KCWM-J9H", score }],
      results: 1,
      title: "Matches for ark:/61903/4:1:KGS8-LY1",
      updated: "2026-10-30T00:00:00.000Z",
    }),
  };
}

function emptyResponse(): FSSearchResponse {
  return { results: 0, index: 0, entries: [] };
}

function lincolnEntry(): FSSearchEntry {
  return {
    id: "QPRC-WPBZ",
    score: 5.42,
    confidence: 4,
    hints: [
      { id: "ark:/61903/4:1:GQWZ-GPX", stars: 5 },
      { id: "ark:/61903/4:1:GQWZ-AAA", stars: 3 },
    ],
    content: {
      gedcomx: {
        persons: [
          {
            principal: true,
            id: "p_1",
            display: {
              name: "Abraham Lincoln",
              gender: "Male",
              birthDate: "12 February 1809",
              birthPlace: "Hardin, Kentucky, United States",
              deathDate: "14 April 1865",
              deathPlace: "Washington, DC",
              role: "Principal",
            },
            facts: [
              {
                type: "http://gedcomx.org/Birth",
                date: { original: "12 February 1809" },
                place: { original: "Hardin, Kentucky, United States" },
              },
              {
                type: "http://gedcomx.org/Residence",
                date: { original: "1860" },
                place: { original: "Springfield, Illinois" },
              },
            ],
            identifiers: {
              "http://gedcomx.org/Persistent": [
                "https://familysearch.org/ark:/61903/1:1:QPRC-WPBZ",
              ],
            },
          },
        ],
        sourceDescriptions: [
          {
            resourceType: "http://gedcomx.org/Collection",
            about: "https://familysearch.org/collections/5000016",
            titles: [{ value: "Some Collection" }],
          },
          {
            titles: [{ value: "Entry for Abraham Lincoln" }],
            identifiers: {
              "http://gedcomx.org/Persistent": [
                "https://familysearch.org/ark:/61903/1:2:HSJG-CLNF",
              ],
            },
          },
        ],
      },
    },
  };
}

describe("recordSearchTool happy path", () => {
  it("1. returns ranked results for surname + givenName", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({ results: 432, index: 0, entries: [lincolnEntry()] })
    );

    const result = await recordSearchTool({ surname: "Lincoln", givenName: "Abraham" }, LOCAL);

    expect(result.totalMatches).toBe(432);
    expect(result.returned).toBe(1);
    expect(result.results![0].recordId).toBe("ark:/61903/1:1:QPRC-WPBZ");
    expect(result.results![0].personName).toBe("Abraham Lincoln");
    // Always 4999, so the answer drops it (staged-compaction.ts).
    expect(result).not.toHaveProperty("paginationCappedAt");
  });

  it("2. returns results for country-scoped search (recordCountry only)", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));

    const result = await recordSearchTool({
      recordCountry: "United States",
      givenName: "John",
    }, LOCAL);
    expect(result.results).toEqual([]);
    const url = mockFetch.mock.calls[0][0];
    expect(url).toContain("q.recordCountry=United%20States");
  });

  it("3. surnameAlt-only triggers UNION + auto-pairs givenNameAlt", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    await recordSearchTool({
      givenName: "Mary",
      surname: "Lincoln",
      surnameAlt: "Todd",
    }, LOCAL);
    const url = mockFetch.mock.calls[0][0] as string;
    expect(url).toContain("q.surname.1=Todd");
    expect(url).toContain("q.givenName.1=Mary");
  });

  it("4. givenNameAlt-only triggers UNION + auto-pairs surnameAlt", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    await recordSearchTool({
      givenName: "Mary",
      surname: "Lincoln",
      givenNameAlt: "May",
    }, LOCAL);
    const url = mockFetch.mock.calls[0][0] as string;
    expect(url).toContain("q.givenName.1=May");
    expect(url).toContain("q.surname.1=Lincoln");
  });
});

describe("recordSearchTool softDates", () => {
  it("20d. the search sent upstream carries the soft flag, and a *YearExact pair fetches nothing", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    await recordSearchTool({ surname: "Kelly", givenName: "Patrick", birthYearFrom: 1850, birthYearTo: 1852, softDates: true }, LOCAL);
    const sent = new URL(mockFetch.mock.calls[0][0] as string).searchParams;
    expect(sent.get("m.queryRequireDefaultExceptDate")).toBe("on");
    expect(sent.get("m.queryRequireDefault")).toBeNull();

    mockFetch.mockReset();
    const err = await recordSearchTool(
      { surname: "Kelly", birthYearFrom: 1850, birthYearTo: 1852, birthYearExact: true, softDates: true },
      LOCAL,
    ).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/softDates with birthYearExact/);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("recordSearchTool input validation", () => {
  it("5. throws when no anchor is supplied", async () => {
    const routine = await recordSearchTool({ givenName: "John", birthPlace: "Kentucky" }, LOCAL).catch((e: unknown) => e);
    expect(routine).toBeInstanceOf(RoutineAnswer);
    expect((routine as Error).message).toMatch(/at least one anchor/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // `batchNumber` anchors alone (see the anchor-rule note in the spec). This is
  // the assertion that would have caught the original rule: a batch-only call
  // is accepted upstream and is the canonical parish enumeration, but
  // validateInput rejected it, so the one strategy collection-quirks.md
  // recommends for IGI registers could not be executed.
  it("5a. accepts batchNumber as the only anchor", () => {
    expect(() => validateInput({ batchNumber: "B01883-5" })).not.toThrow();
  });

  // The error message names every anchor. It named two while accepting three,
  // which tells the model to add a field it must not add: an unmatched
  // recordCountry on a batch search silently returns 0.
  it("5b. the anchor error names batchNumber", () => {
    expect(() => validateInput({ givenName: "John" })).toThrow(/batchNumber/);
  });

  // The structural half of the batch rule. Prose survives about three
  // compactions (docs/architecture.md §3.1), and the pairing this rejects is
  // precisely what a half-remembered "every query needs surname or
  // recordCountry" produces. Rejecting is free: a MATCHING country returns an
  // identical count, so the field never buys anything on a batch search.
  it("5c. rejects batchNumber combined with recordCountry", () => {
    expect(() =>
      validateInput({ batchNumber: "B01883-5", recordCountry: "England" })
    ).toThrow(/do not combine batchNumber with recordCountry/);
  });

  // ...and the permitted narrowing still works, so 5c cannot be satisfied by
  // rejecting every companion field.
  it("5d. allows batchNumber combined with surname", () => {
    expect(() =>
      validateInput({ batchNumber: "B01883-5", surname: "Smith" })
    ).not.toThrow();
  });

  // `recordSubdivision` is the same class of record-jurisdiction filter and
  // carries the same silent-zero risk. Without it named here the invariant
  // still held — batch + subdivision with no country trips "recordSubdivision
  // requires recordCountry" — but that error points the model at the one field
  // the batch rule forbids, costing a round-trip to arrive at the same place.
  it("5e. rejects batchNumber combined with recordSubdivision", () => {
    expect(() =>
      validateInput({ batchNumber: "B01883-5", recordSubdivision: "Alabama" })
    ).toThrow(/do not combine batchNumber with recordCountry or recordSubdivision/);
  });

  it("6. throws when count > 100 or count < 1", async () => {
    await expect(
      recordSearchTool({ surname: "Lincoln", count: 200 }, LOCAL)
    ).rejects.toThrow(/count must be between 1 and 100/);
    await expect(
      recordSearchTool({ surname: "Lincoln", count: 0 }, LOCAL)
    ).rejects.toThrow(/count must be between 1 and 100/);
  });

  it("7. throws when offset + count > 4999", async () => {
    await expect(
      recordSearchTool({ surname: "Lincoln", offset: 4998, count: 3 }, LOCAL)
    ).rejects.toThrow(/offset \+ count must be <= 4999/);
  });

  it("8. throws when YearFrom is supplied without YearTo", async () => {
    await expect(
      recordSearchTool({ surname: "Lincoln", birthYearFrom: 1809 }, LOCAL)
    ).rejects.toThrow(/birthYearFrom and birthYearTo must be provided together/);
  });

  it("9. throws when YearFrom > YearTo", async () => {
    await expect(
      recordSearchTool({
        surname: "Lincoln",
        birthYearFrom: 1850,
        birthYearTo: 1849,
      }, LOCAL)
    ).rejects.toThrow(/birthYearFrom must be <= birthYearTo/);
  });

  it("10. throws when recordSubdivision is supplied without recordCountry", async () => {
    await expect(
      recordSearchTool({ surname: "Lincoln", recordSubdivision: "Alabama" }, LOCAL)
    ).rejects.toThrow(/recordSubdivision requires recordCountry/);
  });

  it("11. throws on sex outside Male/Female/Unknown", async () => {
    await expect(
      recordSearchTool({ surname: "Lincoln", sex: "M" }, LOCAL)
    ).rejects.toThrow(/sex must be 'Male', 'Female', or 'Unknown'/);
  });

  it("11b. accepts case-insensitive sex", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    await recordSearchTool({ surname: "Lincoln", sex: "male" }, LOCAL);
    const url = mockFetch.mock.calls[0][0] as string;
    expect(url).toContain("q.sex=Male");
  });

  it("12. throws on maritalStatus outside the four allowed values", async () => {
    await expect(
      recordSearchTool({ surname: "Lincoln", maritalStatus: "married" }, LOCAL)
    ).rejects.toThrow(/maritalStatus must be exactly one of/);
  });

  it("13. throws on recordType outside the eight allowed values", async () => {
    await expect(
      recordSearchTool({ surname: "Lincoln", recordType: "wedding" as never }, LOCAL)
    ).rejects.toThrow(/recordType must be one of/);
  });

  // The guard used `recordType in RECORD_TYPE_TO_INT`, and `in` walks the
  // prototype chain — so "constructor" passed validation and buildSearchUrl
  // then indexed out `Object`, sending
  // `f.recordType=function%20Object()%20{%20[native%20code]%20}` upstream.
  // All twelve Object.prototype own names reached here, not just this one —
  // "constructor" and "__proto__" are the all-lowercase pair a model is likeliest
  // to emit, and the tool schema's enum is not a runtime guard. hasOwn rejects
  // every one of the twelve; the loop below asserts that rather than one sample.
  it("13a. throws on an inherited Object.prototype key as recordType", () => {
    for (const key of Object.getOwnPropertyNames(Object.prototype)) {
      expect(() =>
        validateInput({ surname: "Lincoln", recordType: key as never })
      ).toThrow(/recordType must be one of/);
    }
  });

  it("13b. never emits a non-numeric f.recordType", () => {
    const url = buildSearchUrl({
      surname: "Lincoln",
      recordType: "constructor" as never,
    });
    expect(url).not.toMatch(/f\.recordType=(?!\d+(&|$))/);
  });

  it("rejects non-4-digit year inputs", () => {
    expect(() =>
      validateInput({
        surname: "Lincoln",
        birthYearFrom: 99,
        birthYearTo: 99,
      })
    ).toThrow(/4-digit year/);
  });
});

describe("buildSearchUrl param mapping", () => {
  it("14. maps q.* params correctly", () => {
    const url = buildSearchUrl({
      surname: "Lincoln",
      givenName: "Abraham",
      birthYearFrom: 1809,
      birthYearTo: 1809,
      birthPlace: "Kentucky",
    });
    expect(url).toContain("q.surname=Lincoln");
    expect(url).toContain("q.givenName=Abraham");
    expect(url).toContain("q.birthLikeDate.from=1809");
    expect(url).toContain("q.birthLikeDate.to=1809");
    expect(url).toContain("q.birthLikePlace=Kentucky");
  });

  // Issue #2071. A particle surname is passed through VERBATIM, percent-encoded
  // and unquoted. No unit test passed a surname containing a space before this.
  //
  // This pins the STRING THE TOOL BUILDS, which is the only half CI can see
  // (spec row 20a). That FamilySearch honours it is a separate, live claim, and
  // it is measured in section K of dev/probe-search-qualifiers.ts, not here.
  //
  // The probe is also why this test asserts the ABSENCE of quotes rather than
  // adding them: `name-search-mechanics.md` prescribes literal quotes, and the
  // server strips them before matching (bare and unbalanced-quote queries both
  // return 900,650). Quoting is inert, so emitting it would add an encoded pair
  // of `%22`s to every multi-word surname for no measured gain.
  it("15a. a particle surname is sent verbatim, space-encoded and unquoted", () => {
    const url = buildSearchUrl({ surname: "van der Linde" });
    expect(url).toContain("q.surname=van%20der%20Linde");
    expect(url).not.toContain("%22");
    // Not split into surname + surnameAlt, and not concatenated.
    expect(url).not.toContain("q.surname.1=");
    expect(url).not.toContain("vanderLinde");
  });

  it("15b. the space survives round-tripping the built URL", () => {
    const url = buildSearchUrl({ surname: "van der Linde", givenName: "Marinus" });
    const parsed = new URL(url);
    expect(parsed.searchParams.get("q.surname")).toBe("van der Linde");
    expect(parsed.searchParams.get("q.givenName")).toBe("Marinus");
  });

  it("15. surnameExact + surnameAlt emits both .exact=on and .exact.1=on", () => {
    const url = buildSearchUrl({
      surname: "Smith",
      surnameAlt: "Smyth",
      givenName: "John",
      surnameExact: true,
    });
    expect(url).toContain("q.surname.exact=on");
    expect(url).toContain("q.surname.exact.1=on");
  });

  it("16. birthYearExact emits q.birthLikeDate.exact=on", () => {
    const url = buildSearchUrl({
      surname: "Lincoln",
      birthYearFrom: 1809,
      birthYearTo: 1809,
      birthYearExact: true,
    });
    expect(url).toContain("q.birthLikeDate.exact=on");
  });

  it("17. birthPlaceExact emits q.birthLikePlace.exact=on", () => {
    const url = buildSearchUrl({
      surname: "Lincoln",
      birthPlace: "Hodgenville",
      birthPlaceExact: true,
    });
    expect(url).toContain("q.birthLikePlace.exact=on");
  });

  it("18. recordSubdivision composes into f.recordSubcountry=country,subdivision", () => {
    const url = buildSearchUrl({
      surname: "Smith",
      recordCountry: "United States",
      recordSubdivision: "Alabama",
    });
    expect(url).toContain(
      "f.recordSubcountry=United%20States%2CAlabama"
    );
    expect(url).not.toContain("q.recordSubcountry");
  });

  it("18b. a hyphenated recordSubdivision is sent as the f. facet filter", () => {
    const url = buildSearchUrl({
      surname: "Olsen",
      recordCountry: "Norway",
      recordSubdivision: "Aust-Agder",
    });
    expect(url).toContain("f.recordSubcountry=Norway%2CAust-Agder");
  });

  it("19. recordType=marriage maps to f.recordType=1", () => {
    const url = buildSearchUrl({ surname: "Smith", recordType: "marriage" });
    expect(url).toContain("f.recordType=1");
  });

  // Issue #3547: a search built straight from a plan item is not refused.
  // Issue #3547: a plan item's record_type searches where its records are
  // indexed (dev/probe-record-type-aliases.ts), one f.recordType per type.
  it.each([
    ["land", [7]],
    ["tax", [7, 3]],
    ["court", [7, 6]],
    ["vital_record", [0, 1, 2]],
    ["church", [0, 1, 2]],
    ["cemetery", [2]],
  ])("19a. plan type %s sends f.recordType %j", (type, codes) => {
    expect(() => validateInput({ surname: "Smith", recordType: type as never })).not.toThrow();
    const url = buildSearchUrl({ surname: "Smith", recordType: type as never });
    const sent = [...url.matchAll(/f\.recordType=(\d+)/g)].map((m) => Number(m[1]));
    expect(sent).toEqual(codes);
  });

  it("19b. an upstream type still sends exactly one f.recordType", () => {
    const url = buildSearchUrl({ surname: "Smith", recordType: "census" });
    expect([...url.matchAll(/f\.recordType=/g)]).toHaveLength(1);
    expect(url).toContain("f.recordType=3");
  });

  it("19c. the schema enum advertises the plan types it accepts", () => {
    const values = (recordSearchToolSchema as any).inputSchema.properties.recordType.enum;
    expect(values).toEqual(expect.arrayContaining(["vital_record", "church", "cemetery", "land", "court", "tax"]));
  });

  it("20. default flags m.queryRequireDefault=on and m.defaultFacets=off are sent", () => {
    const url = buildSearchUrl({ surname: "Lincoln" });
    expect(url).toContain("m.queryRequireDefault=on");
    expect(url).toContain("m.defaultFacets=off");
  });

  it("20b. softDates sends m.queryRequireDefaultExceptDate in place of m.queryRequireDefault", () => {
    const soft = new URL(buildSearchUrl({ surname: "Kelly", birthYearFrom: 1850, birthYearTo: 1852, softDates: true })).searchParams;
    expect(soft.get("m.queryRequireDefaultExceptDate")).toBe("on");
    expect(soft.get("m.queryRequireDefault")).toBeNull();
    for (const softDates of [undefined, false]) {
      const hard = new URL(buildSearchUrl({ surname: "Kelly", birthYearFrom: 1850, birthYearTo: 1852, softDates })).searchParams;
      expect(hard.get("m.queryRequireDefault")).toBe("on");
      expect(hard.get("m.queryRequireDefaultExceptDate")).toBeNull();
    }
  });

  it("20c. softDates is rejected with any *YearExact, and accepted without one", () => {
    for (const prefix of ["birth", "death", "marriage", "residence", "any"]) {
      const input = { surname: "Kelly", softDates: true, [`${prefix}YearFrom`]: 1850, [`${prefix}YearTo`]: 1852, [`${prefix}YearExact`]: true };
      expect(() => validateInput(input)).toThrow(new RegExp(`softDates with ${prefix}YearExact`));
    }
    expect(() => validateInput({ surname: "Kelly", softDates: true, birthYearFrom: 1850, birthYearTo: 1852 })).not.toThrow();
    expect(() => validateInput({ surname: "Kelly", softDates: true, birthYearFrom: 1850, birthYearTo: 1852, birthYearExact: false })).not.toThrow();
    expect(() => validateInput({ surname: "Kelly", softDates: false, birthYearFrom: 1850, birthYearTo: 1852, birthYearExact: true })).not.toThrow();
  });

  it("20e. the schema declares softDates as a boolean", () => {
    expect((recordSearchToolSchema as any).inputSchema.properties.softDates.type).toBe("boolean");
  });

  it("21b. imageGroupNumber maps to q.filmNumber", () => {
    const url = buildSearchUrl({ surname: "Smith", imageGroupNumber: "004010852" });
    expect(url).toContain("q.filmNumber=004010852");
  });

  it("21c. imageGroupNumber accepts split DGS format", () => {
    const url = buildSearchUrl({ surname: "Smith", imageGroupNumber: "004010852_001_M9QY-X6Y" });
    expect(url).toContain("q.filmNumber=004010852_001_M9QY-X6Y");
  });

  // The PR's one behaviour change, and it was the only one with no guard: the
  // mapping is real (buildSearchUrl emits `q.batchNumber`) but nothing asserted
  // it, so a rename would have gone unnoticed while the skill and the spec both
  // kept teaching the parameter.
  it("21d. batchNumber maps to q.batchNumber", () => {
    const url = buildSearchUrl({ surname: "Wilkins", batchNumber: "M01048-5" });
    expect(url).toContain("q.batchNumber=M01048-5");
  });

  // Batch shape is open, not a rule: the documented form has been narrowed and
  // then corrected twice (`exactly 6 digits after a letter prefix`, then `a
  // letter prefix followed by digits`), and both were too narrow. So the
  // contract asserted here is passthrough — whatever shape the caller was given
  // reaches `q.batchNumber` byte-for-byte. A wrong batch returns 0 rather than
  // erroring, so any reformatting this tool did would be indistinguishable from
  // an empty parish. Leading zeros are the case that has to survive.
  it.each([
    ["letter + 6 digits", "C050761"],
    ["dashed", "M01048-5"],
    ["all-numeric", "7501234"],
    ["leading zero", "0501234"],
  ])("21e. batchNumber passes the %s form through unaltered", (_shape, batch) => {
    // Batch only, deliberately: the batch anchors by itself, and adding
    // `recordCountry` is the one thing the docs tell callers never to do here.
    const url = buildSearchUrl({ batchNumber: batch });
    expect(url).toContain(`q.batchNumber=${batch}`);
  });
});

describe("recordSearchTool error propagation", () => {
  it("21. throws auth error when not authenticated", async () => {
    mockedGetValidToken.mockReset();
    mockedGetValidToken.mockRejectedValueOnce(
      new Error(
        "User is not logged in to FamilySearch. Call the login tool to authenticate."
      )
    );
    await expect(
      recordSearchTool({ surname: "Lincoln" }, LOCAL)
    ).rejects.toThrow(/not logged in/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("22. throws on 400 with extracted error body detail", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      json: async () => ({
        errors: [{ message: "invalid q.foo" }, { message: "bar required" }],
      }),
    });
    await expect(
      recordSearchTool({ surname: "Lincoln" }, LOCAL)
    ).rejects.toThrow(/invalid q.foo; bar required/);
  });

  it("23. falls back to generic 400 message when body isn't parseable", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      json: async () => {
        throw new Error("not json");
      },
    });
    await expect(
      recordSearchTool({ surname: "Lincoln" }, LOCAL)
    ).rejects.toThrow(/400 Bad Request/);
  });

  it("24. throws on 401 with re-login guidance", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
    });
    await expect(recordSearchTool({ surname: "Lincoln" }, LOCAL)).rejects.toThrow(
      /session not accepted; call the login tool/
    );
  });

  it("25. a 403 with the firewall's errorCode 15 body says the firewall blocked it, names no cause, and carries the body", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      text: async () => JSON.stringify({ incidentId: "1234-5678", hostName: "x", errorCode: "15", description: "This request was blocked by our security service" }),
    });
    const msg = ((await recordSearchTool({ surname: "Lincoln" }, LOCAL).catch((e: Error) => e)) as Error).message;
    expect(msg).toContain("blocked the request");
    expect(msg).toContain("1234-5678");
    expect(msg).not.toMatch(/User-Agent|unmodified build/);
  });

  // #4707: a 403 that is not the firewall's is FamilySearch refusing the search.
  // Calling it a User-Agent fault sent agents and testers after the wrong cause.
  it.each([
    ["an empty body", ""],
    ["a non-JSON body", "<html><body>Access   denied\n</body></html>"],
    ["JSON with another errorCode", JSON.stringify({ errorCode: "7" })],
  ])("25b. a 403 with %s is a refusal, not a WAF block, and carries the body", async (_label, body) => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      text: async () => body,
    });
    const err = await recordSearchTool({ surname: "Lincoln" }, LOCAL).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toMatch(/FamilySearch refused this record search \(403\)/);
    expect(msg).toMatch(/NOT an empty result — coverage is unknown/);
    expect(msg).toContain("status 403; body: ");
    expect(msg).not.toMatch(/WAF|User-Agent|unmodified build/);
    expect(msg).toContain(`body: ${body.replace(/\s+/g, " ").trim().slice(0, 120)})`);
  });

  it("25c. a 403 whose body cannot be read is still a refusal", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 403, statusText: "Forbidden" });
    await expect(recordSearchTool({ surname: "Lincoln" }, LOCAL)).rejects.toThrow(
      /refused this record search \(403\).*\(status 403; body: \)/s
    );
  });

  it("25d. caps the body snippet at 120 characters", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      text: async () => "x".repeat(500),
    });
    await expect(recordSearchTool({ surname: "Lincoln" }, LOCAL)).rejects.toThrow(
      new RegExp(`body: x{120}\\)$`)
    );
  });

  // #1316: a per-attempt AbortSignal.timeout is passed to fetch so a stalled
  // FamilySearch connection can't hang the turn.
  it("passes an AbortSignal timeout to fetch", async () => {
    mockFetch.mockResolvedValue(makeOkResponse(emptyResponse()));
    await recordSearchTool({ surname: "Lincoln" }, LOCAL);
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  // #1316: a transient blip must not be fatal — withRetry retries before failing.
  it("retries a transient network failure, then succeeds", async () => {
    mockFetch
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const result = await recordSearchTool({ surname: "Lincoln" }, LOCAL);
    expect(result.returned).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  // #1316 / #2054: 5xx is transient — retried by fetchWithRetry then, when
  // exhausted, the last Response is returned and falls through to !response.ok.
  it("retries 5xx and throws the generic API-error when exhausted", async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      headers: new Headers(),
    });
    await expect(recordSearchTool({ surname: "Lincoln" }, LOCAL)).rejects.toThrow(
      /coverage is unknown/
    );
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  // #2054: 429 then 200 → returns the successful result
  it("recovers from a transient 429 and returns the search result", async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        headers: new Headers(),
      })
      .mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const result = await recordSearchTool({ surname: "Lincoln" }, LOCAL);
    expect(result.returned).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  // #1316 / #2054: 429 is retried alongside 5xx by fetchWithRetry.
  it("retries 429 and throws when exhausted", async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      statusText: "Too Many Requests",
      headers: new Headers(),
    });
    await expect(recordSearchTool({ surname: "Lincoln" }, LOCAL)).rejects.toThrow(
      /rate limit/
    );
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  // #4707: a timeout says it timed out and was not retried. A real 25s attempt
  // outlasts the 10s retry budget, so there is no second attempt; the mock
  // rejects at once, which is why it is called more than once here.
  it("a timeout says it timed out and was not retried, not 'after retries'", async () => {
    mockFetch.mockRejectedValue(
      Object.assign(new Error("The operation timed out"), {
        name: "TimeoutError",
      })
    );
    const err = await recordSearchTool({ surname: "Lincoln" }, LOCAL).catch((e: Error) => e);
    const msg = (err as Error).message;
    expect(msg).toMatch(/record search timed out after 25s and was not retried/);
    expect(msg).toMatch(/NOT an empty result — coverage is unknown/);
    expect(msg).not.toMatch(/after retries/);
  });

  it("a network error that exhausts its retries still says 'after retries'", async () => {
    mockFetch.mockRejectedValue(new Error("fetch failed"));
    await expect(recordSearchTool({ surname: "Lincoln" }, LOCAL)).rejects.toThrow(
      /did not complete after retries \(network or transient error\).*coverage is unknown/s
    );
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  // #1316: non-retryable non-OK statuses (e.g. 404) are NOT retried and keep the
  // existing generic message — only 429/5xx became transient.
  it("does not retry a 404 and keeps the generic API-error message", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      statusText: "Not Found",
    });
    await expect(recordSearchTool({ surname: "Lincoln" }, LOCAL)).rejects.toThrow(
      /API error: 404 Not Found/
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("recordSearchTool response shape", () => {
  it("26. returns empty results when entries is empty", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const result = await recordSearchTool({ surname: "Nobody" }, LOCAL);
    expect(result.results).toEqual([]);
    expect(result.returned).toBe(0);
    expect(result.hasMore).toBe(false);
  });

  it("27. maps entry → RecordSearchResult using display first, facts fallback", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({
        results: 1,
        index: 0,
        entries: [
          {
            id: "Q24K-MK1G",
            score: 1,
            confidence: 3,
            content: {
              gedcomx: {
                persons: [
                  {
                    principal: true,
                    facts: [
                      {
                        type: "http://gedcomx.org/Birth",
                        date: { original: "1880" },
                        place: { original: "Texas" },
                      },
                    ],
                    identifiers: {
                      "http://gedcomx.org/Persistent": [
                        "https://familysearch.org/ark:/61903/1:1:Q24K-MK1G",
                      ],
                    },
                    names: [{ nameForms: [{ fullText: "John Doe" }] }],
                    gender: { type: "http://gedcomx.org/Male" },
                  },
                ],
                sourceDescriptions: [
                  {
                    resourceType: "http://gedcomx.org/Collection",
                    about: "https://familysearch.org/collections/9999",
                    titles: [{ value: "Texas Births" }],
                  },
                ],
              },
            },
          },
        ],
      })
    );
    const result = await recordSearchTool({ surname: "Doe" }, LOCAL);
    const r = result.results![0];
    expect(r.personName).toBe("John Doe");
    expect(r.sex).toBe("Male");
    expect(r.birthDate).toBe("1880");
    expect(r.birthPlace).toBe("Texas");
    expect(r.collectionId).toBe("9999");
    expect(result.collections).toEqual({ "9999": "Texas Births" });
  });

  it("28. surfaces treeMatches from entry.hints sorted by stars descending", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({ results: 1, index: 0, entries: [lincolnEntry()] })
    );
    const result = await recordSearchTool({ surname: "Lincoln" }, LOCAL);
    const matches = result.results![0].treeMatches;
    expect(matches).toEqual([
      { treePersonId: "GQWZ-GPX", stars: 5 },
      { treePersonId: "GQWZ-AAA", stars: 3 },
    ]);
  });

  it("29. resolves represented persona by ark suffix when multiple principals exist", () => {
    const entry: FSSearchEntry = {
      id: "BBBB-2222",
      content: {
        gedcomx: {
          persons: [
            {
              principal: true,
              identifiers: {
                "http://gedcomx.org/Persistent": [
                  "https://familysearch.org/ark:/61903/1:1:AAAA-1111",
                ],
              },
              display: { name: "First Person" },
            },
            {
              principal: true,
              identifiers: {
                "http://gedcomx.org/Persistent": [
                  "https://familysearch.org/ark:/61903/1:1:BBBB-2222",
                ],
              },
              display: { name: "Second Person" },
            },
          ],
        },
      },
    };
    const represented = findRepresentedPerson(entry);
    expect(represented?.person.display?.name).toBe("Second Person");
    // Matched by ark, not by the `principal` fallback — both persons here are
    // flagged principal, so only the ark match can pick the right one. #1324
    // refuses to resolve relatives on a `principal` anchor, which makes this
    // distinction load-bearing rather than cosmetic.
    expect(represented?.anchor).toBe("ark");
  });

  it("30. sets hasMore=true when links.next exists", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({
        results: 100,
        index: 0,
        entries: [lincolnEntry()],
        links: { next: { href: "https://...&offset=20" } },
      })
    );
    const result = await recordSearchTool({ surname: "Lincoln" }, LOCAL);
    expect(result.hasMore).toBe(true);
  });

  it("31. echoes totalMatches, and the query when nothing staged, but not paginationCappedAt", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({ results: 17, index: 0, entries: [] })
    );
    const result = await recordSearchTool({ surname: "Lincoln" }, LOCAL);
    expect(result.totalMatches).toBe(17);
    expect(result.query).toEqual({ surname: "Lincoln" });
    expect(result).not.toHaveProperty("paginationCappedAt");
  });
});

describe("recordSearchTool gedcomx + primaryId passthrough", () => {
  it("32. mapEntry carries simplified gedcomx and the focus person's id", () => {
    const entry = lincolnEntry();
    const result = mapEntry(entry)!;
    expect(result.primaryId).toBe("p_1");
    expect(result.gedcomx).toEqual(
      toSimplified(entry.content!.gedcomx as unknown as GedcomX)
    );
  });

  it("33. primaryId identifies a person present in the carried gedcomx", () => {
    const result = mapEntry(lincolnEntry())!;
    expect(
      result.gedcomx?.persons?.some((p) => p.id === result.primaryId)
    ).toBe(true);
  });

  it("34. carries gedcomx but omits primaryId when the persona has no id", () => {
    const entry: FSSearchEntry = {
      id: "ZZZZ-9999",
      content: {
        gedcomx: {
          persons: [
            {
              principal: true,
              identifiers: {
                "http://gedcomx.org/Persistent": [
                  "https://familysearch.org/ark:/61903/1:1:ZZZZ-9999",
                ],
              },
              display: { name: "No Id Person" },
            },
          ],
        },
      },
    };
    const result = mapEntry(entry)!;
    expect(result.primaryId).toBeUndefined();
    expect(result.gedcomx).toBeDefined();
    expect(result.gedcomx?.persons?.[0]?.ark).toBe(
      "ark:/61903/1:1:ZZZZ-9999"
    );
  });
});

describe("helpers", () => {
  it("applyAltNameAutoPair fills missing givenNameAlt", () => {
    const out = applyAltNameAutoPair({
      surname: "Lincoln",
      givenName: "Mary",
      surnameAlt: "Todd",
    });
    expect(out.givenNameAlt).toBe("Mary");
  });

  it("applyAltNameAutoPair fills missing surnameAlt", () => {
    const out = applyAltNameAutoPair({
      surname: "Lincoln",
      givenName: "Mary",
      givenNameAlt: "May",
    });
    expect(out.surnameAlt).toBe("Lincoln");
  });

  it("applyAltNameAutoPair leaves both alone when both set", () => {
    const out = applyAltNameAutoPair({
      surname: "Lincoln",
      givenName: "Mary",
      surnameAlt: "Todd",
      givenNameAlt: "Polly",
    });
    expect(out.surnameAlt).toBe("Todd");
    expect(out.givenNameAlt).toBe("Polly");
  });

  it("mapEntry returns null when entry has no represented person", () => {
    const entry: FSSearchEntry = {
      id: "ZZZZ-9999",
      content: { gedcomx: { persons: [] } },
    };
    expect(mapEntry(entry)).toBeNull();
  });

  it("mapEntry attaches the simplified gedcomx and primaryId for tool chaining", () => {
    const result = mapEntry(lincolnEntry());
    expect(result).not.toBeNull();

    // primaryId points at the focus person inside gedcomx.persons[].
    expect(result!.primaryId).toBe("p_1");

    // gedcomx is the simplified shape: flat `ark` lifted from the raw
    // identifiers map, and fact types stripped of the gedcomx.org URI.
    const person = result!.gedcomx?.persons?.[0];
    expect(person?.id).toBe("p_1");
    expect(person?.ark).toBe(
      "ark:/61903/1:1:QPRC-WPBZ"
    );
    expect(person?.facts?.[0].type).toBe("Birth");

    // primaryId must match a persons[].id so same_person can
    // anchor on the focus person.
    const ids = result!.gedcomx?.persons?.map((p) => p.id) ?? [];
    expect(ids).toContain(result!.primaryId);
  });

  it("parseUpstreamErrorBody returns null for non-error bodies", () => {
    expect(parseUpstreamErrorBody({})).toBeNull();
    expect(parseUpstreamErrorBody(null)).toBeNull();
    expect(parseUpstreamErrorBody({ errors: [] })).toBeNull();
  });

  it("parseUpstreamErrorBody joins error messages", () => {
    expect(
      parseUpstreamErrorBody({
        errors: [{ message: "a" }, { message: "b" }],
      })
    ).toBe("a; b");
  });

  it("parseUpstreamErrorBody reads the Catalog's RFC7807 detail", () => {
    expect(
      parseUpstreamErrorBody({
        detail: "Validation failure",
        instance: "/v3/search",
        status: 400,
        title: "Bad Request",
      })
    ).toBe("Validation failure");
  });

  it("parseUpstreamErrorBody falls through to detail when errors yields nothing", () => {
    // PRESENT but unusable is not the same as absent. Branching on the
    // array's shape up front returned null and lost the only readable
    // explanation the body carried.
    expect(
      parseUpstreamErrorBody({
        errors: [{ code: 400 }],
        detail: "Validation failure",
      })
    ).toBe("Validation failure");
  });

  it("parseUpstreamErrorBody prefers errors[] over a generic detail", () => {
    // Pins the ORDER. `detail` is generic ("Bad Request"); errors[].message
    // names the offending parameter, which is what three callers' messages
    // were built around. Checking detail first silently swapped them.
    expect(
      parseUpstreamErrorBody({
        detail: "Bad Request",
        errors: [{ message: "q.birthLikeDate.from must precede .to" }],
      })
    ).toBe("q.birthLikeDate.from must precede .to");
  });
});

describe("recordSearchTool — User-Agent contract", () => {
  it("sends the shared BROWSER_USER_AGENT header", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));

    await recordSearchTool({ surname: "Lincoln" }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers as HeadersInit);
    expect(headers.get("User-Agent")).toBe(BROWSER_USER_AGENT);
  });
});

describe("recordSearchTool — inline compaction", () => {
  const oneResult = (): FSSearchResponse => ({
    results: 1,
    index: 0,
    entries: [lincolnEntry()],
  });

  it("strips inline results[].gedcomx and primaryId, keeping the stub", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(oneResult()));

    const out = await recordSearchTool({ surname: "Lincoln" }, LOCAL);

    expect(out.results).toHaveLength(1);
    expect(out.results![0].gedcomx).toBeUndefined();
    expect(out.results![0]).not.toHaveProperty("primaryId");
    expect(out.results![0].recordId).toBeTruthy();
  });

  it("slims the stub: no collectionUrl, title hoisted to the response", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(oneResult()));

    const out = await recordSearchTool({ surname: "Lincoln" }, LOCAL);

    const r = out.results![0];
    expect(r.collectionUrl).toBeUndefined();
    expect(r.collectionTitle).toBeUndefined();
    expect(out.collections).toEqual({ [r.collectionId!]: "Some Collection" });
    expect(r.treeMatches?.length).toBeGreaterThan(0);
  });

  it("defaults count to 20", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(oneResult()));

    await recordSearchTool({ surname: "Lincoln" }, LOCAL);

    expect(mockFetch.mock.calls[0][0]).toContain("count=20");
  });

  it("drops treeMatches only when it is empty", async () => {
    const noHints = JSON.parse(JSON.stringify(lincolnEntry()));
    delete noHints.hints;
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({ results: 1, index: 0, entries: [noHints] }),
    );

    const out = await recordSearchTool({ surname: "Lincoln" }, LOCAL);
    expect(out.results![0].treeMatches).toBeUndefined();
  });
});

// The overflow issue #4386 exists for: the Dixon 1840 Virginia census fixture is
// one 100-row page, and with per-result `gedcomx` it serializes past Claude
// Code's ~50k-character cutoff. Its rows are fed back through FamilySearch's
// raw entry shape so the page runs the tool end to end.
describe("recordSearchTool — the Dixon 100-row page", () => {
  const DIXON = new URL(
    "../fixtures/mcp/record-search-dixon-virginia-1840-census.json",
    import.meta.url,
  );

  interface DixonRow {
    recordId: string;
    personName: string;
    score: number;
    sex: string;
    role: string;
    events: Array<{ type: string; date: string; place: string }>;
    collectionId: string;
    collectionTitle: string;
    recordArk: string;
    gedcomx: { persons: Array<{ id: string }> };
  }

  const dixonEntry = (row: DixonRow): FSSearchEntry => {
    const [given, ...rest] = row.personName.split(" ");
    return {
      id: row.recordId,
      score: row.score,
      content: {
        gedcomx: {
          persons: [
            {
              principal: true,
              id: row.gedcomx.persons[0].id,
              display: { name: row.personName, gender: row.sex, role: row.role },
              gender: { type: `http://gedcomx.org/${row.sex}` },
              names: [
                {
                  nameForms: [
                    {
                      fullText: row.personName,
                      parts: [
                        { type: "http://gedcomx.org/Given", value: given },
                        { type: "http://gedcomx.org/Surname", value: rest.join(" ") },
                      ],
                    },
                  ],
                },
              ],
              facts: row.events.map((e) => ({
                type: `http://gedcomx.org/${e.type}`,
                date: { original: e.date },
                place: { original: e.place },
              })),
              identifiers: {
                "http://gedcomx.org/Persistent": [
                  `https://familysearch.org/ark:/61903/1:1:${row.recordId}`,
                ],
              },
            },
          ],
          sourceDescriptions: [
            {
              resourceType: "http://gedcomx.org/Collection",
              about: `https://familysearch.org/collections/${row.collectionId}`,
              titles: [{ value: row.collectionTitle }],
            },
            {
              identifiers: {
                "http://gedcomx.org/Persistent": [`https://familysearch.org/${row.recordArk}`],
              },
            },
          ],
        },
      },
    } as unknown as FSSearchEntry;
  };

  const dixonPage = async (): Promise<FSSearchResponse> => {
    const fixture = JSON.parse(await readFile(DIXON, "utf-8")) as {
      response: { totalMatches: number; results: DixonRow[] };
    };
    return {
      results: fixture.response.totalMatches,
      index: 0,
      entries: fixture.response.results.map(dixonEntry),
      links: { next: { href: "https://www.familysearch.org/next" } },
    } as FSSearchResponse;
  };

  const DIXON_SEARCH = {
    surname: "Dixon",
    residenceYearFrom: 1840,
    residenceYearTo: 1840,
    count: 100,
  };

  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "record-search-dixon-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("serializes the page under 40,000 characters", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(await dixonPage()));

    const out = await recordSearchTool(DIXON_SEARCH, LOCAL);

    expect(out.results).toHaveLength(100);
    // As server.ts sends it: compact JSON.
    expect(JSON.stringify(out).length).toBeLessThan(40_000);
    expect(out.results.every((r) => r.gedcomx === undefined)).toBe(true);
  });

});

// The largest replayed hosted page (issue #4386): a staged, unranked 100-row
// page of 46,837 characters AFTER the compaction main already did, so its rows
// are built in that shape (no gedcomx, collectionUrl or per-row title), not
// fed through the tool. What still made it big: primaryId, score, confidence,
// empty events, recordTitle repeating the collection, and the envelope's
// paginationCappedAt and query echo.
describe("record_search's answer — a synthetic 100-row page at the largest hosted row size", () => {
  const COLLECTION = "Virginia, Rockingham County, Personal Property Tax Lists, 1782-1850";
  const syntheticPage = (): RecordSearchToolResponse => {
    const results = Array.from({ length: 100 }, (_, i) => {
      const n = String(i).padStart(3, "0");
      const personName = `Mary Fenstermaker ${n}`;
      return {
        recordId: `ark:/61903/1:1:Q${n}-WPBZ`,
        personName,
        score: 5.4236,
        confidence: 4,
        sex: "Female",
        birthPlace: "Rockingham, Virginia, United States",
        collectionId: "1325221",
        // Nine rows in ten carry the record title FamilySearch writes most;
        // the rest a household title with the same trailing collection.
        recordTitle: i % 10 === 0
          ? `${personName} in household of John Fenstermaker, "${COLLECTION}"`
          : `Entry for ${personName}, "${COLLECTION}"`,
        recordArk: `ark:/61903/1:2:Q${n}-WPBZ`,
        primaryId: `p_${n}1736542891`,
        events: i % 4 === 0
          ? []
          : [{ type: "Residence", date: "1850", place: "Rockingham, Virginia, United States" }],
      };
    });
    return {
      query: { surname: "Fenstermaker", residencePlace: "Rockingham, Virginia, United States", count: 100, projectPath: "/p" },
      totalMatches: 1840,
      paginationCappedAt: 4999,
      returned: 100,
      offset: 0,
      hasMore: true,
      collections: { "1325221": COLLECTION },
      results,
      staged: { resultsRef: "results/.staging/x.json", returnedCount: 100 },
    } as unknown as RecordSearchToolResponse;
  };

  // 46,627 characters before (the hosted page: 46,837) and 28,560 after (29,743).
  it("is over 40,000 characters as main sends it, and under after this compaction", () => {
    const page = syntheticPage();
    const before = JSON.stringify(page).length;
    expect(before).toBeGreaterThan(40_000);
    const after = JSON.stringify(compactStagedRecordSearch(page)).length;
    expect(after).toBeLessThan(40_000);
  });
});

// A page whose rows are too long for one answer reached Claude Desktop as a
// 2 KB preview with none of its rows (issue #5123: 100 rows, 56,443 characters).
describe("record_search — a page too long for one answer keeps its first rows", () => {
  const row = (i: number, pad = 300): RecordSearchResult =>
    ({
      recordId: `ark:/61903/1:1:R${String(i).padStart(3, "0")}`,
      personName: `Person ${i} ${"x".repeat(pad)}`,
      collectionId: `c${i % 3}`,
    }) as unknown as RecordSearchResult;
  const page = (rows: number, offset = 0, pad = 300): RecordSearchToolResponse =>
    ({
      totalMatches: 5000,
      returned: rows,
      offset,
      hasMore: false,
      results: Array.from({ length: rows }, (_, i) => row(i, pad)),
      collections: { c0: "Collection zero", c1: "Collection one", c2: "Collection two" },
    }) as unknown as RecordSearchToolResponse;

  it("leaves an answer under the budget as it is", () => {
    const small = page(10);
    expect(fitRecordSearchAnswer(small)).toBe(small);
  });

  it("keeps as many of the first rows as fit, and gives the offset for the rest", () => {
    const big = page(100, 200);
    const out = fitRecordSearchAnswer(big, 10_000);
    const kept = out.results.length;

    expect(JSON.stringify(out).length).toBeLessThanOrEqual(10_000);
    expect(kept).toBeGreaterThan(1);
    expect(kept).toBeLessThan(100);
    expect(out.results).toEqual(big.results.slice(0, kept));
    // One row more would not have fit.
    const oneMore = { ...out, results: big.results.slice(0, kept + 1) };
    expect(JSON.stringify(oneMore).length).toBeGreaterThan(10_000);
    expect(out.returned).toBe(kept);
    expect(out.hasMore).toBe(true);
    expect(out.resultsCut).toEqual({
      shown: kept,
      of: 100,
      nextOffset: 200 + kept,
      note:
        `Only the first ${kept} of this page's 100 rows fit in one answer. ` +
        `Send the same search with offset ${200 + kept} for the rest, or a smaller count.`,
    });
    // The note comes before the rows, which a size bound drops first.
    const keys = Object.keys(out);
    expect(keys.indexOf("resultsCut")).toBe(keys.indexOf("results") - 1);
  });

  it("keeps only the collections the kept rows name", () => {
    const out = fitRecordSearchAnswer(page(30, 0, 1000), 2_500);
    expect(out.results).toHaveLength(1);
    expect(out.collections).toEqual({ c0: "Collection zero" });
  });

  it("keeps one row however long it is, and leaves a one-row page as it is", () => {
    expect(fitRecordSearchAnswer(page(5, 0, 5000), 100).results).toHaveLength(1);
    const one = page(1, 0, 5000);
    expect(fitRecordSearchAnswer(one, 100)).toBe(one);
  });

  it("is applied to record_search's answer", async () => {
    const entries = Array.from({ length: 100 }, (_, i) => {
      const e = lincolnEntry();
      e.id = `R${String(i).padStart(3, "0")}-WPBZ`;
      const person = e.content!.gedcomx!.persons![0]!;
      person.facts = Array.from({ length: 6 }, (_, j) => ({
        type: "http://gedcomx.org/Residence",
        date: { original: `${1850 + j}` },
        place: { original: `Township ${i}-${j}, a long county name, a long state name, United States` },
      }));
      return e;
    });
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({ results: 300, index: 0, entries, links: { next: { href: "https://x/next" } } } as FSSearchResponse),
    );

    const out = await recordSearchTool({ surname: "Lincoln", count: 100 }, LOCAL);

    expect(JSON.stringify(out).length).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
    expect(out.results.length).toBeLessThan(100);
    expect(out.resultsCut?.of).toBe(100);
    expect(out.resultsCut?.nextOffset).toBe(out.results.length);
  });
});

// ─── #1324: relativeTerms ────────────────────────────────────────────────────
//
// A relative-anchored search keeps records that name no such relative, because
// FamilySearch reads the term as "must not contradict". These pin the per-result
// field that tells the two apart. The `absent` / `unknown` boundary is asserted
// from BOTH sides on purpose: two review rounds broke it in opposite directions
// — one reporting `absent` where the sex was merely unrecorded, the other making
// `absent` unreachable whenever the record named the other parent.

const GIVEN_URI = "http://gedcomx.org/Given";
const SURNAME_URI = "http://gedcomx.org/Surname";

function rawName(given: string, surname?: string) {
  const parts: { type: string; value: string }[] = [
    { type: GIVEN_URI, value: given },
  ];
  if (surname !== undefined) parts.push({ type: SURNAME_URI, value: surname });
  return { nameForms: [{ parts }] };
}

type ParentOpt = false | "male" | "female" | "no-gender" | "unknown-gender";

/**
 * A multi-person entry shaped like a real staged result: persona + ParentChild
 * parents + a Couple row. Every other fixture in this file is a lone person with
 * no relationships, on which every assertion would trivially resolve `unknown` —
 * so without this the suite cannot fail for any reason that matters.
 */
function householdEntry(opts?: {
  father?: ParentOpt;
  mother?: ParentOpt;
  spouses?: 0 | 1 | 2;
  spouseIsSelf?: boolean;
  personaHasId?: boolean;
  relationships?: "omit" | "empty";
  /** Facts put on every Couple row (#3695). */
  coupleFacts?: Record<string, unknown>[];
  /** Facts put on the persona itself. */
  personaFacts?: Record<string, unknown>[];
  /** Add a Couple between the two parents, which the persona is not part of. */
  parentsCouple?: boolean;
}): FSSearchEntry {
  const father = opts?.father ?? "male";
  const mother = opts?.mother ?? "female";
  const spouses = opts?.spouses ?? 1;
  const personaHasId = opts?.personaHasId ?? true;

  const genderFor = (o: ParentOpt) =>
    o === "male"
      ? { type: "http://gedcomx.org/Male" }
      : o === "female"
        ? { type: "http://gedcomx.org/Female" }
        : o === "unknown-gender"
          ? { type: "http://gedcomx.org/Intersex" }
          : undefined; // "no-gender" → no gender key at all

  const persons: Record<string, unknown>[] = [
    {
      principal: true,
      ...(personaHasId ? { id: "p_kid" } : {}),
      names: [rawName("Elisabetha", "Sugecz")],
      ...(opts?.personaFacts ? { facts: opts.personaFacts } : {}),
      identifiers: {
        "http://gedcomx.org/Persistent": [
          "https://familysearch.org/ark:/61903/1:1:HHHH-1111",
        ],
      },
    },
  ];
  const relationships: Record<string, unknown>[] = [];

  if (father !== false) {
    const g = genderFor(father);
    persons.push({
      id: "p_dad",
      names: [rawName("Wm.", "Neal")],
      ...(g ? { gender: g } : {}),
    });
    relationships.push({
      type: "http://gedcomx.org/ParentChild",
      person1: { resource: "#p_dad" },
      person2: { resource: "#p_kid" },
    });
  }
  if (mother !== false) {
    const g = genderFor(mother);
    persons.push({
      id: "p_mom",
      names: [rawName("Anna", "Kovacs")],
      ...(g ? { gender: g } : {}),
    });
    relationships.push({
      type: "http://gedcomx.org/ParentChild",
      person1: { resource: "#p_mom" },
      person2: { resource: "#p_kid" },
    });
  }
  for (let i = 0; i < spouses; i++) {
    const id = `p_spouse${i}`;
    persons.push({ id, names: [rawName(`Spouse${i}`, "Toth")] });
    relationships.push({
      type: "http://gedcomx.org/Couple",
      // Persona deliberately on person2: a Couple row is symmetric, and reading
      // a fixed side would report the searched person as their own spouse.
      person1: opts?.spouseIsSelf
        ? { resource: "#p_kid" }
        : { resource: `#${id}` },
      person2: { resource: "#p_kid" },
      ...(opts?.coupleFacts ? { facts: opts.coupleFacts } : {}),
    });
  }
  if (opts?.parentsCouple) {
    relationships.push({
      type: "http://gedcomx.org/Couple",
      person1: { resource: "#p_dad" },
      person2: { resource: "#p_mom" },
      ...(opts?.coupleFacts ? { facts: opts.coupleFacts } : {}),
    });
  }

  return {
    id: "HHHH-1111",
    content: {
      gedcomx: {
        persons,
        ...(opts?.relationships === "omit"
          ? {}
          : opts?.relationships === "empty"
            ? { relationships: [] }
            : { relationships }),
      },
    },
  } as unknown as FSSearchEntry;
}

/** Run an entry through mapEntry and hand back just the resolved terms.
 *
 * Accepts bare prefixes for the four role-based terms (which ignore the queried
 * names) and full `{prefix, given, surname}` objects for `other`, which has no
 * relationship role and can only be answered by comparing names.
 */
function termsFor(
  entry: FSSearchEntry,
  terms: (KinPrefix | KinTerm)[],
) {
  const normalized: KinTerm[] = terms.map((t) =>
    typeof t === "string" ? { prefix: t } : t,
  );
  return mapEntry(entry, normalized)?.relativeTerms;
}

describe("#1324 relativeTerms", () => {
  it("35. reports father absent when the record names only the mother", () => {
    // The issue's exact case. The record DOES name a parent and it is provably
    // not the father, so this is real evidence no father was indexed — not an
    // inability to tell. Degrading it to `unknown` would destroy the signal on
    // the 20 surveyed results that sit in this cell.
    expect(termsFor(householdEntry({ father: false }), ["father"])).toEqual({
      father: { status: "absent" },
    });
  });

  it("36. reports father absent when the record names no parents at all", () => {
    expect(
      termsFor(householdEntry({ father: false, mother: false }), ["father"]),
    ).toEqual({ father: { status: "absent" } });
  });

  it("37. reports father present with the parent's name", () => {
    expect(termsFor(householdEntry(), ["father"])).toEqual({
      father: { status: "present", name: "Wm. Neal" },
    });
  });

  it("38. reports unknown, not absent, when the parent carries no gender key", () => {
    expect(
      termsFor(householdEntry({ father: "no-gender" }), ["father"]),
    ).toEqual({ father: { status: "unknown" } });
  });

  it("39. reports unknown, not absent, when the parent's gender is the literal Unknown", () => {
    // `simplifyGender` emits the string "Unknown" for any non-Male/Female URI.
    // Such a parent HAS a gender, so a rule phrased as "carries no gender"
    // misses it entirely and lands on `absent`.
    expect(
      termsFor(householdEntry({ father: "unknown-gender" }), ["father"]),
    ).toEqual({ father: { status: "unknown" } });
  });

  it("40. does not let the sex gate leak into the sex-agnostic parent prefix", () => {
    // Mother removed deliberately: with her present, `parent` would resolve on
    // her whether or not the gate leaked, and this would prove nothing.
    for (const father of ["no-gender", "unknown-gender"] as const) {
      expect(
        termsFor(householdEntry({ father, mother: false }), ["parent"]),
      ).toEqual({ parent: { status: "present", name: "Wm. Neal" } });
    }
  });

  it("41. reports unknown for every prefix when the persona has no id", () => {
    // Relationships intact — otherwise the no-graph rule alone would satisfy
    // this, and an implementation missing the primaryId short-circuit passes.
    expect(
      termsFor(householdEntry({ personaHasId: false }), ["father", "spouse"]),
    ).toEqual({ father: { status: "unknown" }, spouse: { status: "unknown" } });
  });

  it("42. reports unknown for every prefix when the anchor is the principal fallback", () => {
    const entry = householdEntry();
    // Break the ark match so only the `principal === true` fallback can fire.
    (entry as unknown as { id: string }).id = "ZZZZ-9999";
    expect(termsFor(entry, ["father", "mother"])).toEqual({
      father: { status: "unknown" },
      mother: { status: "unknown" },
    });
  });

  it("43. reports unknown when relationships are missing or empty", () => {
    // An empty array is not "resolves cleanly and yields nobody" — it cannot be
    // told apart from relationships never being returned. Both shapes occur.
    for (const relationships of ["omit", "empty"] as const) {
      expect(termsFor(householdEntry({ relationships }), ["father"])).toEqual({
        father: { status: "unknown" },
      });
    }
  });

  it("44. does not satisfy mother with a male parent", () => {
    expect(termsFor(householdEntry({ mother: false }), ["mother"])).toEqual({
      mother: { status: "absent" },
    });
  });

  it("45. reports the other Couple endpoint as the spouse, not the persona", () => {
    expect(termsFor(householdEntry(), ["spouse"])).toEqual({
      spouse: { status: "present", name: "Spouse0 Toth" },
    });
  });

  it("46. reports spouse unknown when both Couple endpoints are the persona", () => {
    expect(termsFor(householdEntry({ spouseIsSelf: true }), ["spouse"])).toEqual(
      { spouse: { status: "unknown" } },
    );
  });

  it("47. reports spouse absent when there is no Couple row", () => {
    expect(termsFor(householdEntry({ spouses: 0 }), ["spouse"])).toEqual({
      spouse: { status: "absent" },
    });
  });

  it("48. joins name from given + surname and tolerates a missing surname", () => {
    const entry = householdEntry();
    const gx = entry.content!.gedcomx as unknown as {
      persons: Record<string, unknown>[];
    };
    const dad = gx.persons.find((p) => p.id === "p_dad")!;
    dad.names = [rawName("Wm.")];
    expect(termsFor(entry, ["father"])).toEqual({
      father: { status: "present", name: "Wm." },
    });
  });

  it("49. emits relativeTerms only when a relative NAME was supplied", async () => {
    mockFetch.mockResolvedValue(
      makeOkResponse({ results: 1, index: 0, entries: [householdEntry()] }),
    );

    const withTerm = await recordSearchTool({
      surname: "Sugecz",
      fatherGivenName: "Wm.",
    }, LOCAL);
    expect(withTerm.results![0].relativeTerms).toEqual({
      father: { status: "present", name: "Wm. Neal" },
    });

    const withoutTerm = await recordSearchTool({ surname: "Sugecz" }, LOCAL);
    expect(withoutTerm.results![0].relativeTerms).toBeUndefined();

    // An `*Exact` boolean alone sends no q.fatherGivenName, so no father
    // constraint was applied and there is nothing to report on.
    const exactOnly = await recordSearchTool({
      surname: "Sugecz",
      fatherGivenNameExact: true,
    }, LOCAL);
    expect(exactOnly.results![0].relativeTerms).toBeUndefined();
  });

  it("50. resolves `other` by name match against co-people on the record", async () => {
    mockFetch.mockResolvedValue(
      makeOkResponse({ results: 1, index: 0, entries: [householdEntry()] }),
    );
    const result = await recordSearchTool({
      surname: "Sugecz",
      fatherGivenName: "Wm.",
      otherGivenName: "Anna",
      otherSurname: "Kovacs",
    }, LOCAL);
    expect(result.results![0].relativeTerms).toEqual({
      father: { status: "present", name: "Wm. Neal" },
      other: { status: "present", name: "Anna Kovacs" },
    });
  });

  it("51. reports `other` unknown, not absent, when no co-person's name matches", () => {
    // We compare names exactly while FamilySearch matched fuzzily, so a miss
    // means "could not confirm", never "not on this record". Reporting `absent`
    // here would be the false disconfirmation this whole field exists to stop.
    expect(
      termsFor(householdEntry(), [{ prefix: "other", given: "Jozsef" }]),
    ).toEqual({ other: { status: "unknown" } });
  });

  it("52. matches `other` across case and punctuation", () => {
    // `Wm.` vs `wm` is the same indexed person spelled differently; an exact
    // string compare would call that a miss and downgrade a real positive.
    expect(
      termsFor(householdEntry(), [{ prefix: "other", given: "  wm ", surname: "NEAL" }]),
    ).toEqual({ other: { status: "present", name: "Wm. Neal" } });
  });

  it("53. reports `other` absent only when the record carries no co-person", () => {
    expect(
      termsFor(householdEntry({ father: false, mother: false, spouses: 0 }), [
        { prefix: "other", given: "Anna" },
      ]),
    ).toEqual({ other: { status: "absent" } });
  });

  it("54. answers `other` even when the relationship graph is missing", () => {
    // `other` reads persons[], not the relationship graph, so the no-graph
    // trigger that blinds the four role-based prefixes does not blind it.
    expect(
      termsFor(householdEntry({ relationships: "omit" }), [
        "father",
        { prefix: "other", given: "Anna", surname: "Kovacs" },
      ]),
    ).toEqual({
      father: { status: "unknown" },
      other: { status: "present", name: "Anna Kovacs" },
    });
  });

  it("55. survives the slim block", async () => {
    // The integration the whole design turns on: `gedcomx` is deleted from the
    // staged rows and relativeTerms must outlive it in BOTH copies. Asserting a
    // surviving `unknown` here would prove nothing, so this asserts `present`.
    const dir = await mkdtemp(join(tmpdir(), "rt-"));
    try {
      mockFetch.mockResolvedValue(
        makeOkResponse({ results: 1, index: 0, entries: [householdEntry()] }),
      );
      const result = await recordSearchTool({
        surname: "Sugecz",
        fatherGivenName: "Wm.",
      }, LOCAL);

      expect(result.results![0].gedcomx).toBeUndefined();
      expect(result.results![0].relativeTerms).toEqual({
        father: { status: "present", name: "Wm. Neal" },
      });

    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// #1592 — record_search drops UdeBatchNbr, so batch enumeration has no way to
// obtain a batch number. Payload shapes below are the ones measured live on
// 2026-08-13 (dev/probe-batch-field.ts), including the two type spellings.
describe("#1592 batchNumber on results", () => {
  /** An entry whose gedcomx root carries the batch, in either type spelling. */
  const entryWithBatch = (
    typeSuffix: "UdeBatchNbr" | "UdeBatchNumber",
    text = "M01048-5",
  ): FSSearchEntry => {
    const entry = lincolnEntry();
    entry.content!.gedcomx!.fields = [
      {
        type: "http://familysearch.org/types/fields/BatchLocality",
        values: [{ labelId: "FS_BATCH_LOCALITY", text: "Kirkdale, Lancashire, England" }],
      },
      {
        type: `http://familysearch.org/types/fields/${typeSuffix}`,
        values: [{ labelId: "FS_UDE_BATCH_NBR", text }],
      },
    ];
    return entry;
  };

  it("reads the batch when the type is spelled UdeBatchNbr", () => {
    const r = mapEntry(entryWithBatch("UdeBatchNbr", "B01883-5"));
    expect(r!.batchNumber).toBe("B01883-5");
  });

  // The spelling that issue #1592's own quoted payload would have missed:
  // collection 1494474 and q.batchNumber=8317102 both return this one.
  it("reads the batch when the type is spelled UdeBatchNumber", () => {
    const r = mapEntry(entryWithBatch("UdeBatchNumber", "B05338-0"));
    expect(r!.batchNumber).toBe("B05338-0");
  });

  it("keys on labelId, so an unknown type spelling still yields the batch", () => {
    const entry = lincolnEntry();
    entry.content!.gedcomx!.fields = [
      {
        type: "http://familysearch.org/types/fields/SomeFutureSpelling",
        values: [{ labelId: "FS_UDE_BATCH_NBR", text: "V01311-7" }],
      },
    ];
    // Guards the failure mode this field exists to avoid: a batch that is
    // present upstream but unreadable here looks exactly like a record with
    // none, so the miss is silent.
    expect(mapEntry(entry)!.batchNumber).toBe("V01311-7");
  });

  it("ignores person-level fields, which carry PR_AGE and Role but never a batch", () => {
    const entry = lincolnEntry();
    entry.content!.gedcomx!.persons![0].fields = [
      { type: "http://familysearch.org/types/fields/Age", values: [{ labelId: "PR_AGE", text: "3" }] },
      { type: "http://familysearch.org/types/fields/Role", values: [{ text: "Principal" }] },
    ];
    expect(mapEntry(entry)!.batchNumber).toBeUndefined();
  });

  it("omits the field entirely on a record that traces to no batch", () => {
    // The common case: 0/10 census hits and 10/17 hits inside one marriage
    // collection carried none. Absence must not be reported as a value.
    expect(mapEntry(lincolnEntry())!.batchNumber).toBeUndefined();
    expect("batchNumber" in mapEntry(lincolnEntry())!).toBe(false);
  });

  it("takes the batch even when other root fields precede it", () => {
    const entry = lincolnEntry();
    entry.content!.gedcomx!.fields = [
      { type: "http://familysearch.org/types/fields/FilmNumber", values: [{ labelId: "FS_FILM_NBR", text: "329781" }] },
      { type: "http://familysearch.org/types/fields/RecordGroup", values: [{ labelId: "FS_RECORD_GROUP", text: "Germany-EASy" }] },
      { type: "http://familysearch.org/types/fields/UdeBatchNumber", values: [{ labelId: "FS_UDE_BATCH_NBR", text: "B93070-3" }] },
      { type: "http://familysearch.org/types/fields/UniqueId", values: [{ labelId: "FS_UNIQUE_ID", text: "251586213" }] },
    ];
    expect(mapEntry(entry)!.batchNumber).toBe("B93070-3");
  });

  it("survives the slim block", async () => {
    const dir = await mkdtemp(join(tmpdir(), "record-search-batch-"));
    try {
      mockFetch.mockResolvedValueOnce(
        makeOkResponse({ results: 1, index: 0, entries: [entryWithBatch("UdeBatchNbr")] }),
      );
      const out = await recordSearchTool({ surname: "Lincoln" }, LOCAL);

      // gedcomx is stripped inline — if the batch lived only in there, the
      // enumeration loop would work solely in unlogged exploratory searches.
      expect(out.results![0].gedcomx).toBeUndefined();
      expect(out.results![0].batchNumber).toBe("M01048-5");

      // …and it reaches the sidecar the viewer and rank_search_matches read.
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("survives the slim block alongside role", async () => {
    const dir = await mkdtemp(join(tmpdir(), "record-search-role-slim-"));
    try {
      const entry = lincolnEntry();
      mockFetch.mockResolvedValueOnce(
        makeOkResponse({ results: 1, index: 0, entries: [entry] }),
      );
      const out = await recordSearchTool({ surname: "Lincoln" }, LOCAL);
      expect(out.results[0].gedcomx).toBeUndefined();
      expect(out.results[0].role).toBe("Principal");

    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

});

describe("#2367/#2336 role on results", () => {
  it("populates role from display.role", () => {
    const r = mapEntry(lincolnEntry());
    expect(r!.role).toBe("Principal");
  });

  it("omits role when display.role is absent", () => {
    const entry = lincolnEntry();
    delete entry.content!.gedcomx!.persons![0].display!.role;
    const r = mapEntry(entry);
    expect(r!.role).toBeUndefined();
    expect("role" in r!).toBe(false);
  });

  it("carries a non-Principal role through unchanged", () => {
    const entry = lincolnEntry();
    entry.content!.gedcomx!.persons![0].display!.role = "Mother";
    const r = mapEntry(entry);
    expect(r!.role).toBe("Mother");
  });
});

// Issue #5100: a children search with the father's given name exact returned
// 24 births and dropped every child whose father was indexed with a middle
// initial, the child that answered the question among them.
describe("recordSearchTool — a parent's exact given name on a children search", () => {
  it("is not sent when the search names a parent and no child", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const out = await recordSearchTool(
      { surname: "Flynn", fatherGivenName: "Patrick", fatherGivenNameExact: true, fatherSurname: "Flynn" },
      LOCAL,
    );
    const url = mockFetch.mock.calls[0][0] as string;
    expect(url).toContain("q.fatherGivenName=Patrick");
    expect(url).not.toContain("q.fatherGivenName.exact");
    expect(out.exactRelativeName?.leftOff).toEqual(["fatherGivenNameExact"]);
  });

  it("is sent when the search names the person", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const out = await recordSearchTool(
      { givenName: "Mary", surname: "Flynn", fatherGivenName: "Patrick", fatherGivenNameExact: true },
      LOCAL,
    );
    expect(mockFetch.mock.calls[0][0] as string).toContain("q.fatherGivenName.exact=on");
    expect(out.exactRelativeName?.leftOff).toBeUndefined();
  });

  it("does not send a parent's exact surname when the search names a parent and no child", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const out = await recordSearchTool(
      { recordCountry: "Sweden", fatherGivenName: "Erik", motherGivenName: "Karin", motherSurname: "Larsdotter", motherSurnameExact: true },
      LOCAL,
    );
    const url = mockFetch.mock.calls[0][0] as string;
    expect(url).toContain("q.motherSurname=Larsdotter");
    expect(url).not.toContain("q.motherSurname.exact");
    expect(out.exactRelativeName?.leftOff).toEqual(["motherSurnameExact"]);
  });

  it("sends a parent's exact surname when the search names the person", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const out = await recordSearchTool(
      { givenName: "Mary", surname: "Flynn", fatherSurname: "Flynn", fatherSurnameExact: true },
      LOCAL,
    );
    expect(mockFetch.mock.calls[0][0] as string).toContain("q.fatherSurname.exact=on");
    expect(out.exactRelativeName).toBeUndefined();
  });

  it("leaves a spouse's exact given name as it is", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    await recordSearchTool({ surname: "Flynn", spouseGivenName: "Mary", spouseGivenNameExact: true }, LOCAL);
    expect(mockFetch.mock.calls[0][0] as string).toContain("q.spouseGivenName.exact=on");
  });
});

// The rule is unit-tested in tests/utils/tree-persons.test.ts. This is the
// tool-level half: one tree search, its block before results, and no harm when
// the tree search fails or does not apply.
describe("recordSearchTool — treePersons on a death search", () => {
  const treeAnswer = {
    results: 1,
    index: 0,
    entries: [
      {
        id: "M48P-LL4",
        score: 5.1,
        confidence: 4,
        content: {
          gedcomx: {
            persons: [
              {
                id: "M48P-LL4",
                gender: { type: "http://gedcomx.org/Female" },
                names: [
                  {
                    type: "http://gedcomx.org/BirthName",
                    preferred: true,
                    nameForms: [
                      {
                        fullText: "Ida Stewart",
                        parts: [
                          { type: "http://gedcomx.org/Given", value: "Ida" },
                          { type: "http://gedcomx.org/Surname", value: "Stewart" },
                        ],
                      },
                    ],
                  },
                ],
                facts: [
                  {
                    type: "http://gedcomx.org/Death",
                    date: { original: "15 July 1919" },
                    place: { original: "Wichita, Sedgwick, Kansas, United States" },
                  },
                ],
              },
            ],
          },
        },
      },
    ],
  };
  const isTree = (url: unknown) => String(url).includes("/platform/tree/search");

  it("adds the tree people for a named person's death search, before results, from one tree search", async () => {
    mockFetch.mockImplementation(async (url: unknown) =>
      isTree(url) ? makeOkResponse(treeAnswer as never) : makeOkResponse(emptyResponse()),
    );
    const out = await recordSearchTool(
      { givenName: "Ida", surname: "Stewart", deathYearFrom: 1915, deathYearTo: 1950, deathPlace: "Sedgwick, Kansas, United States" },
      LOCAL,
    );
    expect(out.treePersons?.persons[0].personId).toBe("M48P-LL4");
    expect(out.treePersons?.persons[0].death).toContain("15 July 1919");
    const keys = Object.keys(out);
    expect(keys.indexOf("treePersons")).toBe(keys.indexOf("results") - 1);
    const treeCalls = mockFetch.mock.calls.filter(([url]) => isTree(url));
    expect(treeCalls).toHaveLength(1);
    const treeUrl = String(treeCalls[0][0]);
    expect(treeUrl).toContain("count=5");
    expect(decodeURIComponent(treeUrl)).toContain("Sedgwick, Kansas, United States");
  });

  it("answers the record search unchanged when the tree search fails", async () => {
    mockFetch.mockImplementation(async (url: unknown) =>
      isTree(url)
        ? { ok: false, status: 500, statusText: "Server Error", json: async () => ({}), text: async () => "" }
        : makeOkResponse(emptyResponse()),
    );
    const out = await recordSearchTool({ givenName: "Ida", surname: "Stewart", recordType: "death" }, LOCAL);
    expect(out.treePersons).toBeUndefined();
    expect(out.totalMatches).toBe(0);
  });

  it("makes no tree search for any other search", async () => {
    mockFetch.mockImplementation(async () => makeOkResponse(emptyResponse()));
    for (const input of [
      { givenName: "Ida", surname: "Stewart", birthYearFrom: 1855, birthYearTo: 1859 },
      { givenName: "Ida", surname: "Stewart", recordType: "marriage" as const, deathYearFrom: 1915, deathYearTo: 1950 },
      { surname: "Stewart", recordType: "death" as const },
      { givenName: "Ida", surname: "Stewart", recordType: "death" as const, offset: 20 },
    ]) {
      const out = await recordSearchTool(input, LOCAL);
      expect(out.treePersons).toBeUndefined();
    }
    expect(mockFetch.mock.calls.filter(([url]) => isTree(url))).toHaveLength(0);
  });

  it("starts the tree search before the record search has answered, not after", async () => {
    const events: string[] = [];
    mockFetch.mockImplementation(async (url: unknown) => {
      if (isTree(url)) {
        events.push("tree-start");
        return makeOkResponse(treeAnswer as never);
      }
      events.push("record-start");
      await new Promise((r) => setTimeout(r, 20));
      events.push("record-end");
      return makeOkResponse(emptyResponse());
    });
    const out = await recordSearchTool({ givenName: "Ida", surname: "Stewart", recordType: "death" }, LOCAL);
    expect(out.treePersons?.persons[0].personId).toBe("M48P-LL4");
    expect(events.indexOf("tree-start")).toBeGreaterThan(-1);
    expect(events.indexOf("tree-start")).toBeLessThan(events.indexOf("record-end"));
  });

  it("makes no tree search when the run has a starting-tree fixture, which hides the answer", async () => {
    treeFixtureMock.mockResolvedValueOnce({ persons: [], relationships: [], sources: [] });
    mockFetch.mockImplementation(async (url: unknown) =>
      isTree(url) ? makeOkResponse(treeAnswer as never) : makeOkResponse(emptyResponse()),
    );
    const out = await recordSearchTool({ givenName: "Ida", surname: "Stewart", recordType: "death" }, LOCAL);
    expect(out.treePersons).toBeUndefined();
    expect(mockFetch.mock.calls.filter(([url]) => isTree(url))).toHaveLength(0);
  });
});

// The rule for each part is unit-tested in tests/utils/search-advice.test.ts and
// census-note.test.ts. This is the tool-level half: the response carries them.
describe("recordSearchTool — search advice is attached to the response", () => {
  it("carries patronymicSearch, childSurname, exactRelativeName, childrenSearch and census, in that order, before results", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const out = await recordSearchTool(
      { surname: "Moen", fatherGivenName: "Hans", fatherGivenNameExact: true, recordCountry: "Norway", collectionId: "1401638" },
      LOCAL,
    );
    expect(out.patronymicSearch?.searched).toBe("Moen");
    expect(out.childSurname?.searched).toBe("Moen");
    expect(out.exactRelativeName?.leftOff).toEqual(["fatherGivenNameExact"]);
    expect(out.childrenSearch?.heldBy).toEqual(["collectionId"]);
    expect(out.census?.schedules[0].year).toBe(1850);
    const keys = Object.keys(out);
    const at = (k: string) => keys.indexOf(k);
    expect(at("patronymicSearch")).toBeGreaterThan(-1);
    expect([at("patronymicSearch"), at("childSurname"), at("exactRelativeName"), at("childrenSearch"), at("census")]).toEqual([
      at("results") - 5,
      at("results") - 4,
      at("results") - 3,
      at("results") - 2,
      at("results") - 1,
    ]);
  });

  it("adds none of them to a search they do not apply to", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const out = await recordSearchTool({ surname: "Lincoln", givenName: "Abraham" }, LOCAL);
    expect(out.patronymicSearch).toBeUndefined();
    expect(out.childSurname).toBeUndefined();
    expect(out.exactRelativeName).toBeUndefined();
    expect(out.childrenSearch).toBeUndefined();
    expect(out.census).toBeUndefined();
  });
});

// Issue #3054. The tool-level half of the proof the issue asks for: the hint is
// emitted for ut_search_records_023's exact inputs, and not for nils that do not
// qualify. The rule itself is unit-tested in tests/utils/surname-variant-hints.test.ts.
describe("recordSearchTool — surnameVariantHints on a search that did not find the subject", () => {
  it("emits the abbreviated forms for ut_search_records_023's inputs, with no project", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));

    const out = await recordSearchTool(
      { surname: "Halsteinsdatter", givenName: "Unna", collectionId: "1468080" },
      LOCAL,
    );

    expect(out.surnameVariantHints?.fields).toEqual([
      {
        field: "surname",
        searched: "Halsteinsdatter",
        variants: ["Halsteinsdr", "Halsteinsdtr", "Halsteinsd"],
      },
    ]);
  });

  // The bride searched as the groom's spouse, a shape the anders-monsen-ancestry e2e runs used
  // (eval/tests/e2e/anders-monsen-ancestry/README.md).
  it("emits on spouseSurname when the bride is the secondary party", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));

    const out = await recordSearchTool(
      {
        surname: "Monsen",
        givenName: "Anders",
        spouseSurname: "Halsteinsdatter",
        collectionId: "1468080",
      },
      LOCAL,
    );

    expect(out.surnameVariantHints?.fields.map((e) => e.field)).toEqual(["spouseSurname"]);
  });

  it("is serialized before results", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));

    const out = await recordSearchTool({ surname: "Halsteinsdatter" }, LOCAL);

    const keys = Object.keys(out);
    expect(keys.indexOf("surnameVariantHints")).toBeGreaterThan(-1);
    expect(keys.indexOf("surnameVariantHints")).toBe(keys.indexOf("results") - 1);
  });

  it("stays silent on a nil search whose surname is not a -datter/-dotter patronymic", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const neal = await recordSearchTool({ surname: "Neal", recordType: "marriage" }, LOCAL);
    expect(neal.surnameVariantHints).toBeUndefined();

    // -son is deliberately not covered (it ends ordinary English surnames).
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const johnson = await recordSearchTool({ surname: "Johnson" }, LOCAL);
    expect(johnson.surnameVariantHints).toBeUndefined();
  });

  it("stays silent when the search found records and no ranking ran", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({ results: 1, index: 0, entries: [lincolnEntry()] }),
    );

    const out = await recordSearchTool({ surname: "Halsteinsdatter" }, LOCAL);

    expect(out.totalMatches).toBe(1);
    expect(out.surnameVariantHints).toBeUndefined();
  });

});

describe("#3695 Couple-relationship facts in events", () => {
  const marriage = (date: string, place?: string) => ({
    type: "http://gedcomx.org/Marriage",
    date: { original: date },
    ...(place ? { place: { original: place } } : {}),
  });
  const undatedMarriage = (place: string) => ({
    type: "http://gedcomx.org/Marriage",
    place: { original: place },
  });
  const marriagesIn = (entry: FSSearchEntry) =>
    mapEntry(entry)!.events.filter((e) => e.type === "Marriage");

  it("73. a Marriage only on the persona's Couple reaches events", () => {
    const entry = householdEntry({
      coupleFacts: [marriage("15. Februar 1867", "Arsdorf")],
    });
    expect(mapEntry(entry)!.events).toEqual([
      { type: "Marriage", date: "15. Februar 1867", place: "Arsdorf" },
    ]);
  });

  it("74. a Couple the persona is not an endpoint of contributes nothing", () => {
    const entry = householdEntry({
      spouses: 0,
      parentsCouple: true,
      coupleFacts: [marriage("3 May 1840", "Arsdorf")],
    });
    expect(mapEntry(entry)!.events).toEqual([]);
  });

  it("75. a Marriage on both the persona and the Couple appears once, keeping the Couple's place", () => {
    const entry = householdEntry({
      personaFacts: [marriage("15. Februar 1867")],
      coupleFacts: [marriage("15. Februar 1867", "Arsdorf")],
    });
    expect(marriagesIn(entry)).toEqual([
      { type: "Marriage", date: "15. Februar 1867", place: "Arsdorf" },
    ]);
  });

  it("76. a Couple Marriage with a different date is kept beside the persona's", () => {
    const entry = householdEntry({
      personaFacts: [marriage("1860")],
      coupleFacts: [marriage("15. Februar 1867", "Arsdorf")],
    });
    expect(marriagesIn(entry)).toEqual([
      { type: "Marriage", date: "1860" },
      { type: "Marriage", date: "15. Februar 1867", place: "Arsdorf" },
    ]);
  });

  it("77. a search keeps the Couple-derived event on the slim row", async () => {
    // Compaction deletes `gedcomx` from the inline rows, so there the
    // Couple's Marriage survives only if it was lifted into `events`.
    const dir = await mkdtemp(join(tmpdir(), "record-search-couple-"));
    try {
      mockFetch.mockResolvedValueOnce(
        makeOkResponse({
          results: 1,
          index: 0,
          entries: [householdEntry({ coupleFacts: [marriage("15. Februar 1867", "Arsdorf")] })],
        }),
      );
      const out = await recordSearchTool({ surname: "Sugecz" }, LOCAL);
      const expected = [{ type: "Marriage", date: "15. Februar 1867", place: "Arsdorf" }];

      expect(out.results![0].gedcomx).toBeUndefined();
      expect(out.results![0].events).toEqual(expected);

    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("78. a persona with no id gets no Couple events, even from a ref-less Couple", () => {
    const entry = householdEntry({
      personaHasId: false,
      coupleFacts: [marriage("15. Februar 1867", "Arsdorf")],
    });
    // A missing `resource` must not compare equal to a missing persona id.
    const rels = entry.content!.gedcomx!.relationships!;
    for (const rel of rels) delete rel.person2;
    expect(mapEntry(entry)!.events).toEqual([]);
  });

  it("79. undated Marriages on two Couples at different places are both kept", () => {
    const entry = householdEntry({ spouses: 2 });
    const [first, second] = entry.content!.gedcomx!.relationships!.filter((r) =>
      r.type!.endsWith("/Couple"),
    );
    first.facts = [undatedMarriage("Arsdorf")];
    second.facts = [undatedMarriage("Wiltz")];
    expect(marriagesIn(entry)).toEqual([
      { type: "Marriage", place: "Arsdorf" },
      { type: "Marriage", place: "Wiltz" },
    ]);
  });

  it("80. an undated Marriage on both the persona and the Couple appears once", () => {
    const entry = householdEntry({
      personaFacts: [undatedMarriage("Arsdorf")],
      coupleFacts: [undatedMarriage("Arsdorf")],
    });
    expect(marriagesIn(entry)).toEqual([{ type: "Marriage", place: "Arsdorf" }]);
  });

  it("81. a repeated persona fact gets the Couple's place on every copy, so compaction collapses it", () => {
    const entry = householdEntry({
      personaFacts: [marriage("1867"), marriage("1867")],
      coupleFacts: [marriage("1867", "Arsdorf")],
    });
    const out = compactStagedRecordSearch({
      results: [mapEntry(entry)!],
    } as RecordSearchToolResponse);
    expect(out.results[0].events).toEqual([
      { type: "Marriage", date: "1867", place: "Arsdorf" },
    ]);
  });

  it("82. the persona on person1 of its Couple is matched too", () => {
    const entry = householdEntry({ coupleFacts: [marriage("15. Februar 1867", "Arsdorf")] });
    for (const rel of entry.content!.gedcomx!.relationships!) {
      if (!rel.type!.endsWith("/Couple")) continue;
      [rel.person1, rel.person2] = [rel.person2, rel.person1];
    }
    expect(marriagesIn(entry)).toEqual([
      { type: "Marriage", date: "15. Februar 1867", place: "Arsdorf" },
    ]);
  });

  it("83. a duplicate Couple fact fills the kept copy's missing value", () => {
    const entry = householdEntry({
      personaFacts: [marriage("1867")],
      coupleFacts: [{ ...marriage("1867"), value: "civil" }],
    });
    expect(marriagesIn(entry)).toEqual([
      { type: "Marriage", date: "1867", value: "civil" },
    ]);
  });

  it("84. a fact on the persona's ParentChild row is not an event", () => {
    const entry = householdEntry({ spouses: 0 });
    for (const rel of entry.content!.gedcomx!.relationships!) {
      if (rel.type!.endsWith("/ParentChild")) rel.facts = [marriage("1840", "Arsdorf")];
    }
    expect(mapEntry(entry)!.events).toEqual([]);
  });
});

// ─── Place expansion (issue #4067) ───────────────────────────────────────────
//
// A fake FamilySearch that answers each record search by the place it was
// given, and the Places API with Rieti's real representation listing (place
// 4662032, read live 2026-11-09). The resolver is the real one; only
// `placeSearchNames`' default "no expansion" mock is swapped for the actual
// function, so these tests run the whole path the live tool runs.
describe("recordSearchTool — searches every name of the place (issue #4067)", () => {
  const PERIOD = "Rieti, Perugia, Umbria, Italy";
  const MODERN = "Rieti, Rieti, Lazio, Italy";
  const PARENT = "Rieti, Lazio, Italy";
  const TARGET = "Q2HC-CWMP";

  function persona(id: string, given = "Anna"): FSSearchEntry {
    return {
      id,
      score: 1,
      content: {
        gedcomx: {
          persons: [
            {
              principal: true,
              id: `p_${id}`,
              display: { name: `${given} Marchetti`, gender: "Female", deathDate: "1913", role: "Principal" },
              facts: [{ type: "http://gedcomx.org/Death", date: { original: "1913" }, place: { original: `Rieti ${id}` } }],
              identifiers: { "http://gedcomx.org/Persistent": [`https://familysearch.org/ark:/61903/1:1:${id}`] },
            },
          ],
          sourceDescriptions: [
            { resourceType: "http://gedcomx.org/Collection", about: "https://familysearch.org/collections/2146202", titles: [{ value: "Italia, Rieti" }] },
          ],
        },
      },
    };
  }

  const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(2, "0")}-AAAA`);

  /** Rows each search place returns, best first. Unlisted places return none. */
  let byPlace: Record<string, string[]>;
  let searchUrls: URL[];
  let placesCalls: number;
  let failPlace: string | undefined;
  let rejectPlace: string | undefined;
  /** A place whose deeper pages come back as page one, as FamilySearch answers
   *  while the user is over its record-search limit (#5330). */
  let resetPlace: string | undefined;

  const ok = (body: unknown) => ({ ok: true, status: 200, statusText: "OK", json: async () => body, text: async () => JSON.stringify(body) });

  function placesApi(url: string) {
    placesCalls++;
    if (url.includes("/places/search")) {
      return ok({
        entries: [{
          id: "11077059",
          score: 0.9,
          content: { gedcomx: { places: [{
            identifiers: { "http://gedcomx.org/Primary": ["https://api.familysearch.org/platform/places/4662032"] },
            display: { name: "Rieti", fullName: PERIOD, type: "Municipality" },
          }] } },
        }],
      });
    }
    if (url.endsWith("/places/4662032")) {
      const rep = (id: string, fullName: string, formal?: string) => ({
        id, place: { resourceId: "4662032" }, display: { fullName }, names: [{ value: "Rieti" }],
        ...(formal ? { temporalDescription: { formal } } : {}),
      });
      return ok({ places: [
        { id: "4662032" },
        rep("7065321", MODERN, "+1927/"),
        rep("7065322", "Rieti, Roma, Lazio, Italy", "+1923/+1927"),
        rep("11077059", PERIOD, "+1882/+1923"),
        rep("11077060", "Rieti, Umbria, Umbria, Italy", "+1861/+1882"),
        rep("13760867", "Rieti, Perugia, Umbria, Papal States", "+1370/+1860"),
        rep("12885240", "Rieti, Umbria, Papal States", "/+1860"),
      ] });
    }
    if (url.endsWith("/description/7065321")) {
      return ok({ places: [{ id: "7065321", identifiers: { "http://gedcomx.org/Primary": ["https://api.familysearch.org/platform/places/4662032"] }, display: { name: "Rieti", fullName: MODERN, type: "Municipality" }, jurisdiction: { resourceId: "425995" } }] });
    }
    if (url.endsWith("/description/425995")) {
      return ok({ places: [{ id: "425995", display: { name: "Rieti", fullName: PARENT, type: "Province" } }] });
    }
    return { ok: false, status: 404, statusText: "Not Found", json: async () => ({}), text: async () => "" };
  }

  function recordSearch(url: URL) {
    searchUrls.push(url);
    const place = url.searchParams.get("q.deathLikePlace") ?? "";
    const birth = url.searchParams.get("q.birthLikePlace");
    if (place === failPlace) return { ok: false, status: 503, statusText: "Service Unavailable", json: async () => ({}) };
    if (place === rejectPlace) return { ok: false, status: 401, statusText: "Unauthorized", json: async () => ({}) };
    const rows = byPlace[birth === null ? place : `${place} | ${birth}`] ?? byPlace[place] ?? [];
    const asked = Number(url.searchParams.get("offset") ?? 0);
    const offset = place === resetPlace ? 0 : asked;
    const count = Number(url.searchParams.get("count") ?? 20);
    const page = rows.slice(offset, offset + count);
    return ok({
      results: rows.length,
      index: offset,
      entries: page.map((id) => persona(id, id === TARGET ? "Giuseppa" : "Anna")),
      ...(offset + count < rows.length ? { links: { next: { href: "next" } } } : {}),
    });
  }

  beforeEach(async () => {
    byPlace = {};
    searchUrls = [];
    placesCalls = 0;
    failPlace = undefined;
    rejectPlace = undefined;
    resetPlace = undefined;
    const resolver = await vi.importActual<typeof import("../../src/utils/place-resolver.js")>("../../src/utils/place-resolver.js");
    resolver.__clearPlaceResolverCachesForTests();
    vi.mocked(placeSearchNames).mockImplementation(resolver.placeSearchNames);
    mockFetch.mockImplementation(async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith("https://api.familysearch.org/platform/places")) return placesApi(url);
      if (url.startsWith("https://www.familysearch.org/service/search/hr/v2/personas")) return recordSearch(new URL(url));
      return matchResponse(0.1);
    });
  });
  afterEach(() => {
    vi.mocked(placeSearchNames).mockReset();
    vi.mocked(placeSearchNames).mockResolvedValue(null);
  });

  // Rieti has 6 names. A place with 4 lets a test page twice per name inside
  // the 8-request cap (4 x 2 = 8; #4707), which 6 names cannot (6 x 2 = 12).
  const FOUR_NAMES = [PERIOD, MODERN, "Rieti, Umbria, Umbria, Italy", "Rieti, Umbria, Papal States"];
  const fourNamePlace = () => vi.mocked(placeSearchNames).mockResolvedValue(FOUR_NAMES);
  const MARCHETTI = { surname: "Marchetti", collectionId: "2146202", recordType: "death" as const, deathYearFrom: 1913, deathYearTo: 1913 };

  it("finds Giuseppa Marchetti's death from the period place name, which alone misses her", async () => {
    // The live sets of 2026-11-09: the period name's 33 do not hold her; the
    // modern name's 443 hold her first.
    byPlace[PERIOD] = ids("PER", 33);
    byPlace[MODERN] = [TARGET, ...ids("MOD", 40)];

    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL);

    expect(out.results.map((r) => r.recordId)).toContain(`ark:/61903/1:1:${TARGET}`);
    const searched = new Set(searchUrls.map((u) => u.searchParams.get("q.deathLikePlace")));
    expect(searched).toEqual(new Set([
      PERIOD, MODERN, "Rieti, Roma, Lazio, Italy", "Rieti, Umbria, Umbria, Italy",
      "Rieti, Perugia, Umbria, Papal States", "Rieti, Umbria, Papal States",
    ]));
    const expansion = out.placeExpansion!;
    expect(expansion.searches[0]).toMatchObject({ places: { deathPlace: PERIOD }, totalMatches: 33 });
    expect(expansion.searches[1]).toMatchObject({ places: { deathPlace: MODERN }, totalMatches: 41 });
    expect(out.totalMatches).toBe(41);
    expect(out.query!.deathPlace).toBe(PERIOD);
  });

  it("20f. softDates reaches every search of an expanded place", async () => {
    byPlace[PERIOD] = ids("PER", 3);
    byPlace[MODERN] = [TARGET];
    await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, softDates: true }, LOCAL);
    expect(searchUrls.length).toBeGreaterThan(1);
    for (const u of searchUrls) {
      expect(u.searchParams.get("m.queryRequireDefaultExceptDate")).toBe("on");
      expect(u.searchParams.get("m.queryRequireDefault")).toBeNull();
    }
  });

  it("interleaves by each search's rank, typed first, de-duplicated by record", async () => {
    byPlace[PERIOD] = ["A1AA-AAAA", "SHRD-AAAA", "A3AA-AAAA"];
    byPlace[MODERN] = ["SHRD-AAAA", "B2BB-BBBB"];

    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL);

    expect(out.results.map((r) => r.recordId.split(":").pop())).toEqual(["A1AA-AAAA", "SHRD-AAAA", "B2BB-BBBB", "A3AA-AAAA"]);
    expect(out.placeExpansion?.mergedCount).toBe(4);
    expect(out.returned).toBe(4);
    expect(out.hasMore).toBe(false);
  });

  it("pages the one merged list: two pages concatenate with no gap and no repeat", async () => {
    byPlace[PERIOD] = ids("PER", 15);
    byPlace[MODERN] = [...ids("PER", 5), ...ids("MOD", 15)];
    const page1 = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 10 }, LOCAL);
    const page2 = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 10, offset: 10 }, LOCAL);
    const page3 = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 10, offset: 20 }, LOCAL);
    const all = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 30 }, LOCAL);

    const got = [...page1.results, ...page2.results, ...page3.results].map((r) => r.recordId);
    expect(new Set(got).size).toBe(got.length);
    expect(got).toEqual(all.results.map((r) => r.recordId));
    expect(got).toHaveLength(30);
    expect(page1.hasMore).toBe(true);
    expect(page2.offset).toBe(10);
    expect(page3.hasMore).toBe(false);
  });

  it("returns exactly the page asked for on an expansion, starting at the merged offset", async () => {
    byPlace[PERIOD] = ids("PER", 15);
    byPlace[MODERN] = ids("MOD", 15);
    const all = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 30 }, LOCAL);
    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 10, offset: 10 }, LOCAL);
    expect(out.results.map((r) => r.recordId)).toEqual(all.results.slice(10, 20).map((r) => r.recordId));
    expect(out.returned).toBe(10);
  });

  it("standardizes only the rows shown on an unranked expansion", async () => {
    byPlace[PERIOD] = ids("PER", 15);
    byPlace[MODERN] = ids("MOD", 15);
    const resolve = vi.mocked((await import("../../src/utils/place-resolver.js")).resolveStandardPlace);
    resolve.mockClear();
    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 5, offset: 5 }, LOCAL);
    const asked = new Set(resolve.mock.calls.map((c) => c[0]));
    expect(asked).toEqual(new Set(out.results.map((r) => `Rieti ${r.recordId.split(":").pop()}`)));
  });

  it("stops a further name's reads at the time limit and gives each request only the time left", async () => {
    byPlace[PERIOD] = [TARGET];
    byPlace[MODERN] = ids("MOD", 150);
    let now = 1_000_000;
    // The typed search and the first page of the modern one run at t=0; the
    // clock then jumps past the deadline before the modern search's second page.
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    fourNamePlace();
    const base = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const res = await base(input, init);
      if (String(input).includes("personas") && String(input).includes(encodeURIComponent(MODERN))) now += 29_000;
      return res;
    });
    try {
      const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 100, offset: 50 }, LOCAL);
      const modern = out.placeExpansion!.searches.find((s) => s.places.deathPlace === MODERN)!;
      expect(modern.returned).toBe(100);
      expect(modern.error).toMatch(/time limit for this call ran out after 100 rows/);
      expect(searchUrls.filter((u) => u.searchParams.get("q.deathLikePlace") === MODERN)).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("reads each search in pages of at most 100 when offset + count passes 100", async () => {
    byPlace[MODERN] = ids("MOD", 99).concat(ids("MOE", 60));
    fourNamePlace();
    await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 50, offset: 100 }, LOCAL);
    const modern = searchUrls.filter((u) => u.searchParams.get("q.deathLikePlace") === MODERN);
    expect(modern.map((u) => [u.searchParams.get("offset"), u.searchParams.get("count")])).toEqual([["0", "100"], ["100", "50"]]);
    expect(searchUrls.every((u) => Number(u.searchParams.get("count")) <= 100)).toBe(true);
  });

  it("refuses a page too deep to read every name, rather than switching orderings mid-paging", async () => {
    byPlace[PERIOD] = ids("PER", 3);
    // 6 names x 2 pages of 100 = 12 requests, past the 8 allowed.
    await expect(
      recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 100, offset: 100 }, LOCAL),
    ).rejects.toThrow(/too deep to search every name of the place: 6 names, .* more than 8 requests/);
    expect(searchUrls).toHaveLength(0);
    // 4 names x 2 pages = 8 is still allowed.
    fourNamePlace();
    await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 100, offset: 100 }, LOCAL);
    expect(searchUrls.length).toBeGreaterThan(0);
  });

  it("refuses a one-year (census) search too deep for its names with the fact alone, no advice (#4707)", async () => {
    // A 2-name county: offset 400 reads 5 pages per name, 10 requests, past 8.
    const DENVER = "Denver, Denver, Colorado, United States";
    vi.mocked(placeSearchNames).mockResolvedValue([DENVER, "Denver, Arapahoe, Colorado, United States"]);
    const census = {
      surname: "Flynn", recordType: "census" as const, residencePlace: DENVER,
      residenceYearFrom: 1900, residenceYearTo: 1900, count: 100,
    };
    const err = (await recordSearchTool({ ...census, offset: 400 }, LOCAL).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe(
      "This page is too deep to search every name of the place: 2 names, each read from the start " +
        "to offset + count = 500, would take more than 8 requests.",
    );
    expect(searchUrls).toHaveLength(0);
    // Offset 300 (4 pages x 2 names = 8) still runs.
    await recordSearchTool({ ...census, offset: 300 }, LOCAL);
    expect(searchUrls.length).toBeGreaterThan(0);
  });

  it("does not report 'found nothing' when a name it could not search might hold the record", async () => {
    failPlace = MODERN;
    await expect(recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL)).rejects.toThrow(
      /did not complete for every name of the place \(Rieti, Rieti, Lazio, Italy: .*NOT an empty result/,
    );
  });

  it("stops starting further names past the time limit, and still answers from what it searched", async () => {
    byPlace[PERIOD] = [TARGET];
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 11_000));
    try {
      const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL);
      expect(out.results.map((r) => r.recordId)).toEqual([`ark:/61903/1:1:${TARGET}`]);
      const errors = (out.placeExpansion?.searches ?? []).filter((s) => s.error).map((s) => s.error);
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.every((e) => /time limit/.test(e!))).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("starts no further search once the typed search has failed", async () => {
    failPlace = PERIOD;
    await expect(recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL)).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    // The typed search plus at most the two that started beside it.
    expect(searchUrls.length).toBeLessThanOrEqual(3);
  });

  it("reports hasMore false when the rows past the page all fail mapping", async () => {
    byPlace[PERIOD] = ids("PER", 3);
    byPlace[MODERN] = ["NOID"];
    const base = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (input: string | URL, init?: RequestInit) => {
      const res = await base(input, init);
      if (!String(input).includes(encodeURIComponent(MODERN).replace(/%20/g, "+")) && !String(input).includes(encodeURIComponent(MODERN))) return res;
      const body = await (res as { json: () => Promise<FSSearchResponse> }).json();
      // A row with no represented person: mapEntry drops it.
      body.entries = [{ id: "NOID", content: { gedcomx: { persons: [] } } } as unknown as FSSearchEntry];
      return { ...res, json: async () => body };
    });
    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 3 }, LOCAL);
    expect(out.results).toHaveLength(3);
    expect(out.hasMore).toBe(false);
  });

  it("adds the modern parent under *PlaceExact and keeps .exact on every search", async () => {
    byPlace[PARENT] = [TARGET];
    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, deathPlaceExact: true }, LOCAL);
    expect(searchUrls.map((u) => u.searchParams.get("q.deathLikePlace"))).toContain(PARENT);
    expect(searchUrls.every((u) => u.searchParams.get("q.deathLikePlace.exact") === "on")).toBe(true);
    expect(out.results.map((r) => r.recordId)).toContain(`ark:/61903/1:1:${TARGET}`);
    const marked = out.placeExpansion!.searches.filter((s) => s.parentJurisdiction);
    expect(marked.map((s) => s.places.deathPlace)).toEqual([PARENT]);
    expect(out.placeExpansion!.note).toMatch(/marked parentJurisdiction ran on the place's parent jurisdiction/);
  });

  it("marks no search parentJurisdiction, and says nothing of a parent, without *PlaceExact", async () => {
    byPlace[MODERN] = [TARGET];
    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL);
    expect(out.placeExpansion!.searches.some((s) => s.parentJurisdiction)).toBe(false);
    expect(out.placeExpansion!.note).not.toMatch(/parentJurisdiction/);
  });

  it("keeps the merge when a further name's search fails, and reports it", async () => {
    byPlace[MODERN] = [TARGET];
    failPlace = "Rieti, Umbria, Papal States";
    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL);
    expect(out.results.map((r) => r.recordId)).toContain(`ark:/61903/1:1:${TARGET}`);
    const failed = out.placeExpansion!.searches
      .filter((s) => s.error !== undefined);
    expect(failed.map((s) => s.places.deathPlace)).toEqual(["Rieti, Umbria, Papal States"]);
  });

  it("reports a further name whose deeper page came back as page one, and keeps the merge (#5330)", async () => {
    byPlace[MODERN] = ids("MOD", 99).concat(ids("MOE", 60));
    byPlace[PERIOD] = [TARGET];
    fourNamePlace();
    resetPlace = MODERN;
    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 50, offset: 100 }, LOCAL);
    const failed = out.placeExpansion!.searches.filter((s) => s.error !== undefined);
    expect(failed.map((s) => s.places.deathPlace)).toEqual([MODERN]);
    expect(failed[0]!.error).toMatch(/returned the first page \(index 0\) instead of offset 100.*NOT an empty result/);
  });

  it("fails the call when the typed search's deeper page came back as page one (#5330)", async () => {
    byPlace[PERIOD] = ids("PER", 159);
    fourNamePlace();
    resetPlace = PERIOD;
    await expect(
      recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, count: 50, offset: 100 }, LOCAL),
    ).rejects.toThrow(/instead of offset 100/);
  });

  it("fails the call when a further name's search is refused for the session (401)", async () => {
    byPlace[PERIOD] = [TARGET];
    rejectPlace = MODERN;
    await expect(recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL)).rejects.toThrow(/session not accepted/);
  });

  it("searches every combination of two expanded place fields", async () => {
    byPlace[`${MODERN} | ${MODERN}`] = [TARGET];
    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, birthPlace: PERIOD }, LOCAL);
    // 6 x 6 = 36 is past the 8-search cap: the longer list loses names from
    // its end until the product fits, which first happens at 2 x 3 = 6 (the
    // step before is 3 x 3 = 9), keeping typed and modern.
    const pairs = searchUrls.map((u) => [u.searchParams.get("q.deathLikePlace"), u.searchParams.get("q.birthLikePlace")]);
    expect(pairs).toHaveLength(6);
    expect(new Set(pairs.map((p) => p.join(" | "))).size).toBe(6);
    expect(pairs[0]).toEqual([PERIOD, PERIOD]);
    expect(pairs).toContainEqual([MODERN, MODERN]);
    const birthNames = new Set(pairs.map((p) => p[1]));
    const deathNames = new Set(pairs.map((p) => p[0]));
    expect(birthNames.size * deathNames.size).toBe(6);
    expect(deathNames.has("Rieti, Umbria, Papal States") || birthNames.has("Rieti, Umbria, Papal States")).toBe(false);
    expect(out.placeExpansion?.truncated).toBe(true);
    expect(out.results.map((r) => r.recordId)).toContain(`ark:/61903/1:1:${TARGET}`);
  });

  it("refuses, before sending anything, an expansion that will not fit the user's record-search budget (#4707)", async () => {
    // 20 of LOCAL's 25 spent this minute; Rieti's 6 searches need 6.
    for (let i = 0; i < 20; i++) await awaitRecordSearchSlot("local", 1, 0);
    const err = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/slows record searches .* try again in about \d+ seconds\.$/);
    expect(isFsBudgetExhausted(err)).toBe(true);
    expect(searchUrls).toHaveLength(0);
    // With 6 left it runs.
    __resetUserLimitsForTests();
    for (let i = 0; i < 19; i++) await awaitRecordSearchSlot("local", 1, 0);
    await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL);
    expect(searchUrls).toHaveLength(6);
  });

  it("gives a short-deadline search a retry span no longer than its timeout (#4707)", () => {
    // fs-fetch.test.ts shows that this span makes a budget wait come out of
    // the request's time; this pins that record_search asks for it.
    expect(searchRetryOptions(4_000)).toEqual({ budgetMs: 4_000 });
    expect(searchRetryOptions(25_000)).toEqual({ budgetMs: 10_000 });
  });

  it("cuts a place with more than 8 names to 8 searches and reports it truncated (#4707)", async () => {
    const nine = Array.from({ length: 9 }, (_, i) => (i === 0 ? PERIOD : `Rieti name ${i}, Italy`));
    vi.mocked(placeSearchNames).mockResolvedValue(nine);
    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL);
    const searched = searchUrls.map((u) => u.searchParams.get("q.deathLikePlace"));
    expect(searched).toHaveLength(8);
    expect(searched).toEqual(nine.slice(0, 8));
    expect(out.placeExpansion?.truncated).toBe(true);
  });

  it("searches the full product with no truncation when it fits", async () => {
    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD, birthPlace: "Italy" }, LOCAL);
    // A country-only birth place does not expand: 6 x 1 = 6 searches.
    expect(searchUrls).toHaveLength(6);
    expect(new Set(searchUrls.map((u) => u.searchParams.get("q.birthLikePlace")))).toEqual(new Set(["Italy"]));
    expect(out.placeExpansion?.truncated).toBeUndefined();
  });

  it("fails the call as today when the typed place's own search fails", async () => {
    failPlace = PERIOD;
    await expect(recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL)).rejects.toThrow(/transient failure, NOT an empty result/);
  });

  it("makes no Places API call for a repeat search (resolver caches)", async () => {
    await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL);
    const first = placesCalls;
    expect(first).toBeGreaterThan(0);
    await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL);
    expect(placesCalls).toBe(first);
  });

  it("issues exactly one search URL with no place, a country-only place, or expandPlaces: false", async () => {
    await recordSearchTool({ ...MARCHETTI }, LOCAL);
    await recordSearchTool({ ...MARCHETTI, deathPlace: "Italy" }, LOCAL);
    const out = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL, { expandPlaces: false });
    expect(searchUrls).toHaveLength(3);
    expect(out.placeExpansion).toBeUndefined();
  });

  it("reports a nil search only when every name came back empty", async () => {
    const nil = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL);
    expect(nil.totalMatches).toBe(0);
    byPlace["Rieti, Umbria, Papal States"] = [TARGET];
    const hit = await recordSearchTool({ ...MARCHETTI, deathPlace: PERIOD }, LOCAL);
    expect(hit.totalMatches).toBe(1);
  });

});

describe("#4961 record_search holds no project state", () => {
  const stale = { projectPath: "/tmp/old-project", subjectId: "I1", planItemId: "pli_001" } as never;

  it.each([
    ["a search with rows", { results: 1, index: 0, entries: [lincolnEntry()] }],
    ["a nil search", { results: 0, index: 0, entries: [] }],
  ])("%s with stale project arguments returns no project fields", async (_label, page) => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(page as FSSearchResponse));

    const out = await recordSearchTool({ surname: "Lincoln", ...(stale as object) }, LOCAL);

    for (const key of ["staged", "ranked", "logId", "rankingSkipped", "unloggedSearches", "jurisdictionHints"]) {
      expect(out).not.toHaveProperty(key);
    }
  });

  it("keeps FamilySearch's row order", async () => {
    const a = lincolnEntry();
    const b = JSON.parse(JSON.stringify(lincolnEntry()));
    b.id = "BBBB-2222";
    b.content.gedcomx.persons[0].identifiers["http://gedcomx.org/Persistent"] = [
      "https://familysearch.org/ark:/61903/1:1:BBBB-2222",
    ];
    mockFetch.mockResolvedValueOnce(makeOkResponse({ results: 2, index: 0, entries: [b, a] }));

    const out = await recordSearchTool({ surname: "Lincoln", ...(stale as object) }, LOCAL);

    expect(out.results.map((r) => r.recordId)).toEqual([mapEntry(b)!.recordId, mapEntry(a)!.recordId]);
    expect(mapEntry(b)!.recordId).not.toBe(mapEntry(a)!.recordId);
    expect(out.results[0].matchRank).toBeUndefined();
  });

  it("declares no project inputs", () => {
    const props = Object.keys(recordSearchToolSchema.inputSchema.properties);
    for (const key of ["projectPath", "subjectId", "planItemId", "note"]) {
      expect(props).not.toContain(key);
    }
  });
});

describe("#4922 parents on a parent-anchored search", () => {
  it("lists every parent the record names on a father search", () => {
    const r = mapEntry(householdEntry(), [{ prefix: "father", given: "Wm." }]);
    expect(r!.parents).toEqual([
      { name: "Wm. Neal", sex: "Male" },
      { name: "Anna Kovacs", sex: "Female" },
    ]);
  });

  it("lists both on a mother search and on a sex-unknown parent search", () => {
    for (const prefix of ["mother", "parent"] as const) {
      const r = mapEntry(householdEntry(), [{ prefix, given: "Anna" }]);
      expect(r!.parents?.map((p) => p.name)).toEqual(["Wm. Neal", "Anna Kovacs"]);
    }
  });

  it("is an empty list when the record names no parent", () => {
    const r = mapEntry(householdEntry({ father: false, mother: false }), [{ prefix: "father", given: "Wm." }]);
    expect(r!.parents).toEqual([]);
  });

  it("is omitted with no parent search, a spouse search, or a principal-only anchor", () => {
    expect(mapEntry(householdEntry())!.parents).toBeUndefined();
    expect(mapEntry(householdEntry(), [{ prefix: "spouse", given: "Spouse0" }])!.parents).toBeUndefined();
    const noArk = householdEntry();
    delete (noArk.content!.gedcomx!.persons![0] as { identifiers?: unknown }).identifiers;
    noArk.id = "ZZZZ-9999";
    expect(mapEntry(noArk, [{ prefix: "father", given: "Wm." }])!.parents).toBeUndefined();
  });

  it("is omitted when the record carries no relationship graph", () => {
    const r = mapEntry(householdEntry({ relationships: "empty" }), [{ prefix: "father", given: "Wm." }]);
    expect(r!.parents).toBeUndefined();
  });

  it("survives the slim block on the tool's answer", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse({ results: 1, index: 0, entries: [householdEntry()] }));
    const out = await recordSearchTool({ surname: "Sugecz", fatherGivenName: "Wm." }, LOCAL);
    expect(out.results[0].gedcomx).toBeUndefined();
    expect(out.results[0].parents?.map((p) => p.name)).toEqual(["Wm. Neal", "Anna Kovacs"]);
  });

  it("keeps a 100-row parent-anchored page under 40,000 characters", async () => {
    const entries = Array.from({ length: 100 }, (_, i) => {
      const e = householdEntry({ spouses: 2, parentsCouple: true });
      const id = `H${String(i).padStart(3, "0")}-1111`;
      e.id = id;
      (e.content!.gedcomx!.persons![0] as { identifiers: Record<string, string[]> }).identifiers = {
        "http://gedcomx.org/Persistent": [`https://familysearch.org/ark:/61903/1:1:${id}`],
      };
      return e;
    });
    mockFetch.mockResolvedValueOnce(makeOkResponse({ results: 100, index: 0, entries }));

    const out = await recordSearchTool({ surname: "Sugecz", fatherGivenName: "Wm.", motherGivenName: "Anna", count: 100 }, LOCAL);

    expect(out.results).toHaveLength(100);
    expect(out.results.every((r) => r.parents?.length === 2 && r.relativeTerms)).toBe(true);
    expect(JSON.stringify(out).length).toBeLessThan(40_000);
  });
});

describe("recordSearchTool: a recordCountry FamilySearch's index does not use", () => {
  const countryName = vi.mocked(familySearchCountryName);
  beforeEach(() => {
    countryName.mockReset();
    countryName.mockResolvedValue(null);
  });

  it("searches again under FamilySearch's name when the first search found nothing, and says so", async () => {
    countryName.mockResolvedValue({ kind: "renamed", name: "Czechia" });
    mockFetch
      .mockResolvedValueOnce(makeOkResponse(emptyResponse()))
      .mockResolvedValueOnce(makeOkResponse({ results: 1, index: 0, entries: [lincolnEntry()] }));
    const result = await recordSearchTool({ surname: "Novák", recordCountry: "Czech Republic" }, LOCAL);
    expect(countryName).toHaveBeenCalledWith("Czech Republic");
    expect(mockFetch.mock.calls[0]![0]).toContain("q.recordCountry=Czech%20Republic");
    expect(mockFetch.mock.calls[1]![0]).toContain("q.recordCountry=Czechia");
    expect(result.totalMatches).toBe(1);
    expect(result.results).toHaveLength(1);
    expect(result.countryName).toMatchObject({ asked: "Czech Republic", searchedAs: "Czechia" });
    expect(result.countryName!.note).toContain('"Czechia"');
    expect(Object.keys(result).indexOf("countryName")).toBe(Object.keys(result).indexOf("results") - 1);
  });

  it("says the 0 is no answer when no country goes by the name, and searches once", async () => {
    countryName.mockResolvedValue({ kind: "unknown" });
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    const result = await recordSearchTool({ surname: "Novák", recordCountry: "Czech Repulic" }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.totalMatches).toBe(0);
    expect(result.countryName).toMatchObject({ asked: "Czech Repulic" });
    expect(result.countryName!.searchedAs).toBeUndefined();
    expect(result.countryName!.note).toContain("place_search");
  });

  it("leaves a 0 as it is when the country is FamilySearch's own name or the lookup failed", async () => {
    for (const verdict of [{ kind: "standard" as const }, null]) {
      mockFetch.mockReset();
      countryName.mockResolvedValue(verdict);
      mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
      const result = await recordSearchTool({ surname: "Novák", recordCountry: "Czechia" }, LOCAL);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(result.totalMatches).toBe(0);
      expect(result.countryName).toBeUndefined();
    }
  });

  it("does not look the country up when the search found records, or when no country was sent", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse({ results: 1, index: 0, entries: [lincolnEntry()] }));
    await recordSearchTool({ surname: "Lincoln", recordCountry: "United States" }, LOCAL);
    mockFetch.mockResolvedValueOnce(makeOkResponse(emptyResponse()));
    await recordSearchTool({ surname: "Lincoln" }, LOCAL);
    expect(countryName).not.toHaveBeenCalled();
  });
});

describe("recordSearchTool: a recordSubdivision FamilySearch's index has no records under", () => {
  const subdivisionNames = vi.mocked(familySearchSubdivisionNames);
  const found = () => makeOkResponse({ results: 1, index: 0, entries: [lincolnEntry()] });
  const none = () => makeOkResponse(emptyResponse());
  const input = { givenName: "Pedro", surname: "Chaves", recordCountry: "Argentina", recordSubdivision: "Buenos Aires" };
  const sub = (name: string) => `f.recordSubcountry=${encodeURIComponent(`Argentina,${name}`)}`;
  beforeEach(() => {
    __clearSubdivisionChecksForTests();
    subdivisionNames.mockReset();
    subdivisionNames.mockResolvedValue(null);
  });

  it("searches again under the first name that has records, and says so", async () => {
    subdivisionNames.mockResolvedValue(["Buenos Aires Norte", "Buenos Aires City"]);
    mockFetch
      .mockResolvedValueOnce(none()) // the search
      .mockResolvedValueOnce(none()) // the subdivision alone
      .mockResolvedValueOnce(none()) // the first name alone
      .mockResolvedValueOnce(found()) // the second name alone
      .mockResolvedValueOnce(found()); // the search under it
    const result = await recordSearchTool(input, LOCAL);
    expect(subdivisionNames).toHaveBeenCalledWith("Buenos Aires", "Argentina");
    const urls = mockFetch.mock.calls.map((c) => String(c[0]));
    expect(urls).toHaveLength(5);
    expect(urls[1]).toContain(sub("Buenos Aires"));
    expect(urls[1]).not.toContain("q.surname");
    expect(urls[1]).toContain("count=1");
    expect(urls[2]).toContain(sub("Buenos Aires Norte"));
    expect(urls[3]).toContain(sub("Buenos Aires City"));
    expect(urls[4]).toContain(sub("Buenos Aires City"));
    expect(urls[4]).toContain("q.surname=Chaves");
    expect(result.totalMatches).toBe(1);
    expect(result.subdivisionName).toMatchObject({ asked: "Buenos Aires", searchedAs: "Buenos Aires City" });
    expect(result.subdivisionName!.note).toContain("\"Buenos Aires City\"");
    expect(result.subdivisionName!.note).toContain(
      'may say only "Buenos Aires" for a record the index files under "Buenos Aires City"',
    );
    expect(Object.keys(result).indexOf("subdivisionName")).toBe(Object.keys(result).indexOf("results") - 1);
  });

  it("cuts the retry's answer to fit too, keeping its subdivisionName", async () => {
    subdivisionNames.mockResolvedValue(["Buenos Aires City"]);
    const entries = Array.from({ length: 100 }, (_, i) => {
      const e = lincolnEntry();
      e.id = `R${String(i).padStart(3, "0")}-WPBZ`;
      e.content!.gedcomx!.persons![0]!.facts = Array.from({ length: 6 }, (_, j) => ({
        type: "http://gedcomx.org/Residence",
        date: { original: `${1850 + j}` },
        place: { original: `Township ${i}-${j}, a long county name, a long state name, Argentina` },
      }));
      return e;
    });
    mockFetch
      .mockResolvedValueOnce(none()) // the search
      .mockResolvedValueOnce(none()) // the subdivision alone
      .mockResolvedValueOnce(found()) // the name alone
      .mockResolvedValueOnce(makeOkResponse({ results: 300, index: 0, entries, links: { next: { href: "https://x/next" } } } as FSSearchResponse));
    const result = await recordSearchTool({ ...input, count: 100 }, LOCAL);
    expect(result.subdivisionName).toMatchObject({ searchedAs: "Buenos Aires City" });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
    expect(result.resultsCut?.of).toBe(100);
  });

  it("says the 0 is no answer when no name has records, or the lookup failed", async () => {
    for (const names of [["Buenos Aires City"], [], null]) {
      mockFetch.mockReset();
      subdivisionNames.mockResolvedValue(names);
      mockFetch.mockResolvedValue(none());
      const result = await recordSearchTool(input, LOCAL);
      expect(mockFetch).toHaveBeenCalledTimes(2 + (names?.length ?? 0));
      expect(result.totalMatches).toBe(0);
      expect(result.subdivisionName).toMatchObject({ asked: "Buenos Aires" });
      expect(result.subdivisionName!.searchedAs).toBeUndefined();
      expect(result.subdivisionName!.note).toContain("without recordSubdivision");
    }
  });

  it("leaves a 0 as it is when the subdivision has records", async () => {
    mockFetch.mockResolvedValueOnce(none()).mockResolvedValueOnce(found());
    const result = await recordSearchTool(input, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(subdivisionNames).not.toHaveBeenCalled();
    expect(result.totalMatches).toBe(0);
    expect(result.subdivisionName).toBeUndefined();
  });

  it("checks a subdivision found to have records only once, whatever its case or spacing", async () => {
    mockFetch.mockResolvedValueOnce(none()).mockResolvedValueOnce(found());
    await recordSearchTool(input, LOCAL);
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(none());
    const again = await recordSearchTool({ ...input, recordCountry: "ARGENTINA", recordSubdivision: "buenos  aires" }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(again.subdivisionName).toBeUndefined();
  });

  it("checks a subdivision found to have no records again", async () => {
    mockFetch.mockResolvedValue(none());
    await recordSearchTool(input, LOCAL);
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(none()).mockResolvedValueOnce(found());
    const again = await recordSearchTool(input, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(again.subdivisionName).toBeUndefined();
  });

  it("checks nothing when the search found records, or sent no subdivision", async () => {
    mockFetch.mockResolvedValueOnce(found());
    await recordSearchTool(input, LOCAL);
    mockFetch.mockResolvedValueOnce(none());
    await recordSearchTool({ surname: "Chaves", recordCountry: "Argentina" }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(subdivisionNames).not.toHaveBeenCalled();
  });

  it("adds nothing when the subdivision's check fails, and skips a name whose check fails", async () => {
    const failed = () => ({ ok: false, status: 400, statusText: "Bad Request", json: async () => ({}) });
    mockFetch.mockResolvedValueOnce(none()).mockResolvedValueOnce(failed());
    const result = await recordSearchTool(input, LOCAL);
    expect(result.totalMatches).toBe(0);
    expect(result.subdivisionName).toBeUndefined();
    expect(subdivisionNames).not.toHaveBeenCalled();

    mockFetch.mockReset();
    subdivisionNames.mockResolvedValue(["Buenos Aires Norte", "Buenos Aires City"]);
    mockFetch
      .mockResolvedValueOnce(none())
      .mockResolvedValueOnce(none())
      .mockResolvedValueOnce(failed())
      .mockResolvedValueOnce(found())
      .mockResolvedValueOnce(found());
    const skipped = await recordSearchTool(input, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(5);
    expect(skipped.subdivisionName!.searchedAs).toBe("Buenos Aires City");
  });

  it("keeps the 0 when the budget is spent before the subdivision's check, and says it says nothing after", async () => {
    const spent = () => markFsRefusal(new Error("budget spent"));
    mockFetch.mockResolvedValueOnce(none()).mockRejectedValueOnce(spent());
    const before = await recordSearchTool(input, LOCAL);
    expect(before.totalMatches).toBe(0);
    expect(before.subdivisionName).toBeUndefined();

    mockFetch.mockReset();
    subdivisionNames.mockResolvedValue(["Buenos Aires City"]);
    mockFetch.mockResolvedValueOnce(none()).mockResolvedValueOnce(none()).mockRejectedValueOnce(spent());
    const during = await recordSearchTool(input, LOCAL);
    expect(during.subdivisionName!.searchedAs).toBeUndefined();
    expect(during.subdivisionName!.note).toContain("without recordSubdivision");

    mockFetch.mockReset();
    mockFetch
      .mockResolvedValueOnce(none())
      .mockResolvedValueOnce(none())
      .mockResolvedValueOnce(found())
      .mockRejectedValueOnce(spent());
    const rerun = await recordSearchTool(input, LOCAL);
    expect(rerun.totalMatches).toBe(0);
    expect(rerun.subdivisionName!.searchedAs).toBeUndefined();
    expect(rerun.subdivisionName!.note).toContain('recordSubdivision "Buenos Aires City"');
  });

  it("passes a rejected session through", async () => {
    subdivisionNames.mockResolvedValue(["Buenos Aires City"]);
    mockFetch
      .mockResolvedValueOnce(none())
      .mockResolvedValueOnce({ ok: false, status: 401, statusText: "Unauthorized", json: async () => ({}) });
    await expect(recordSearchTool(input, LOCAL)).rejects.toThrow(/session not accepted/);
    expect(subdivisionNames).not.toHaveBeenCalled();
  });

  it("starts no check and no rerun once the call has run 15 s", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const late = (body: ReturnType<typeof none>) => async () => {
      now += 16_000;
      return body;
    };
    mockFetch.mockImplementationOnce(late(none()));
    const atOnce = await recordSearchTool(input, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(atOnce.subdivisionName).toBeUndefined();

    mockFetch.mockReset();
    subdivisionNames.mockResolvedValue(["Buenos Aires City"]);
    mockFetch.mockResolvedValueOnce(none()).mockImplementationOnce(late(none()));
    const afterCheck = await recordSearchTool(input, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(subdivisionNames).not.toHaveBeenCalled();
    expect(afterCheck.subdivisionName!.note).toContain("without recordSubdivision");

    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(none()).mockResolvedValueOnce(none()).mockImplementationOnce(late(found()));
    const beforeRerun = await recordSearchTool(input, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(beforeRerun.subdivisionName!.note).toContain('recordSubdivision "Buenos Aires City"');
  });

  it("keeps the countryName note when both the country and the subdivision are searched again", async () => {
    vi.mocked(familySearchCountryName).mockResolvedValueOnce({ kind: "renamed", name: "Argentina" });
    subdivisionNames.mockResolvedValue(["Buenos Aires City"]);
    mockFetch
      .mockResolvedValueOnce(none())
      .mockResolvedValueOnce(none())
      .mockResolvedValueOnce(none())
      .mockResolvedValueOnce(found())
      .mockResolvedValueOnce(found());
    const result = await recordSearchTool({ ...input, recordCountry: "Argentine Republic" }, LOCAL);
    expect(result.totalMatches).toBe(1);
    expect(result.countryName).toMatchObject({ asked: "Argentine Republic", searchedAs: "Argentina" });
    expect(result.subdivisionName).toMatchObject({ searchedAs: "Buenos Aires City" });
    const keys = Object.keys(result);
    expect(keys.slice(keys.indexOf("results") - 2, keys.indexOf("results"))).toEqual(["countryName", "subdivisionName"]);
  });

  it("checks the subdivision under the country FamilySearch searched", async () => {
    vi.mocked(familySearchCountryName).mockResolvedValueOnce({ kind: "renamed", name: "Argentina" });
    mockFetch.mockResolvedValueOnce(none()).mockResolvedValueOnce(none()).mockResolvedValueOnce(found());
    const result = await recordSearchTool({ ...input, recordCountry: "Argentine Republic" }, LOCAL);
    expect(String(mockFetch.mock.calls[2]![0])).toContain(sub("Buenos Aires"));
    expect(result.countryName).toBeDefined();
    expect(result.subdivisionName).toBeUndefined();
  });
});

describe("record_search — who a relative persona's record is about", () => {
  const ARK = "http://gedcomx.org/Persistent";
  const name = (fullText: string) => ({ nameForms: [{ fullText }] });

  /** A synthetic marriage-style record: groom and bride are principals; the
   *  matched persona is the groom's father, married to the groom's mother. */
  function relativeEntry(opts?: {
    matched?: "father" | "groom";
    groomBirth?: "display" | "fact" | "none";
    fatherHasSpouse?: boolean;
    linkFatherToGroom?: boolean;
  }): FSSearchEntry {
    const matched = opts?.matched ?? "father";
    const groomBirth = opts?.groomBirth ?? "display";
    const entryId = matched === "father" ? "RELA-0001" : "RELA-0002";
    const persona = (id: string, ark: string, extra: Record<string, unknown>) => ({
      id,
      identifiers: { [ARK]: [`https://familysearch.org/ark:/61903/1:1:${ark}`] },
      ...extra,
    });
    const persons = [
      persona("p_groom", "RELA-0002", {
        principal: true,
        names: [name("Tobias Quillfeather")],
        display: {
          name: "Tobias Quillfeather",
          role: "Principal",
          ...(groomBirth === "display" ? { birthDate: "1849" } : {}),
        },
        ...(groomBirth === "fact"
          ? { facts: [{ type: "http://gedcomx.org/Birth", date: { original: "12 Mar 1849" } }] }
          : {}),
      }),
      persona("p_bride", "RELA-0003", {
        principal: true,
        names: [name("Marisol Brackwater")],
        display: { name: "Marisol Brackwater", role: "Principal", birthDate: "1852" },
      }),
      persona("p_father", "RELA-0001", {
        principal: false,
        names: [name("Edgar Quillfeather")],
        display: { name: "Edgar Quillfeather", role: "Father" },
      }),
      persona("p_mother", "RELA-0004", {
        principal: false,
        names: [name("Hannelore Quillfeather")],
        display: { name: "Hannelore Quillfeather", role: "Mother" },
      }),
    ];
    const relationships = [
      {
        type: "http://gedcomx.org/Couple",
        person1: { resource: "#p_groom" },
        person2: { resource: "#p_bride" },
      },
      ...(opts?.linkFatherToGroom === false
        ? []
        : [{
            type: "http://gedcomx.org/ParentChild",
            person1: { resource: "#p_father" },
            person2: { resource: "#p_groom" },
          }]),
      ...(opts?.fatherHasSpouse === false
        ? []
        : [{
            type: "http://gedcomx.org/Couple",
            // Persona on person2: the spouse is read off whichever side is not it.
            person1: { resource: "#p_mother" },
            person2: { resource: "#p_father" },
          }]),
    ];
    return {
      id: entryId,
      content: { gedcomx: { persons, relationships } },
    } as unknown as FSSearchEntry;
  }

  it("gives the principal's name and birth date and the persona's spouse for a relative persona", () => {
    const r = mapEntry(relativeEntry())!;
    expect(r.role).toBe("Father");
    expect(r.principalName).toBe("Tobias Quillfeather");
    expect(r.principalBirthDate).toBe("1849");
    expect(r.spouseName).toBe("Hannelore Quillfeather");
  });

  it("reads the principal's birth date off its Birth fact when display has none", () => {
    expect(mapEntry(relativeEntry({ groomBirth: "fact" }))!.principalBirthDate).toBe("12 Mar 1849");
  });

  it("adds none of the fields for a principal persona", () => {
    const r = mapEntry(relativeEntry({ matched: "groom" }))!;
    expect(r.role).toBe("Principal");
    expect(r).not.toHaveProperty("principalName");
    expect(r).not.toHaveProperty("principalBirthDate");
    expect(r).not.toHaveProperty("spouseName");
  });

  it("omits each field the record does not give, and never picks between two unlinked principals", () => {
    const r = mapEntry(
      relativeEntry({ groomBirth: "none", fatherHasSpouse: false, linkFatherToGroom: false }),
    )!;
    expect(r.role).toBe("Father");
    expect(r).not.toHaveProperty("principalName");
    expect(r).not.toHaveProperty("principalBirthDate");
    expect(r).not.toHaveProperty("spouseName");
  });

  /** A synthetic marriage from an index that flags only the groom as principal.
   *  `persona` is the bride's `parent` or her `child` by someone else; neither
   *  is tied to the groom. */
  function groomOnlyEntry(persona: "parent" | "child"): FSSearchEntry {
    const ids = (ark: string) => ({ [ARK]: [`https://familysearch.org/ark:/61903/1:1:${ark}`] });
    const ends = persona === "parent" ? ["p_persona", "p_bride"] : ["p_bride", "p_persona"];
    return {
      id: "RELA-0011",
      content: {
        gedcomx: {
          persons: [
            {
              id: "p_groom",
              principal: true,
              identifiers: ids("RELA-0012"),
              display: { name: "Tobias Quillfeather", role: "Groom", birthDate: "1849" },
            },
            {
              id: "p_bride",
              principal: false,
              identifiers: ids("RELA-0013"),
              display: { name: "Marisol Brackwater", role: "Bride", birthDate: "1852" },
            },
            {
              id: "p_persona",
              principal: false,
              identifiers: ids("RELA-0011"),
              display: {
                name: "Osric Brackwater",
                role: persona === "parent" ? "Father Of Bride" : "Other",
              },
            },
          ],
          relationships: [
            {
              type: "http://gedcomx.org/Couple",
              person1: { resource: "#p_groom" },
              person2: { resource: "#p_bride" },
            },
            {
              type: "http://gedcomx.org/ParentChild",
              person1: { resource: `#${ends[0]}` },
              person2: { resource: `#${ends[1]}` },
            },
          ],
        },
      },
    } as unknown as FSSearchEntry;
  }

  it("gives the bride, not the groom, for the bride's parent when only the groom is flagged principal", () => {
    const r = mapEntry(groomOnlyEntry("parent"))!;
    expect(r.principalName).toBe("Marisol Brackwater");
    expect(r.principalBirthDate).toBe("1852");
  });

  it("gives the record's only principal to a persona tied to neither him nor a child married to him", () => {
    const r = mapEntry(groomOnlyEntry("child"))!;
    expect(r.principalName).toBe("Tobias Quillfeather");
    expect(r.principalBirthDate).toBe("1849");
  });

  it("omits the birth date alone when only the principal's birth is missing", () => {
    const r = mapEntry(relativeEntry({ groomBirth: "none" }))!;
    expect(r.principalName).toBe("Tobias Quillfeather");
    expect(r).not.toHaveProperty("principalBirthDate");
  });

  it("keeps the fields through the answer's compaction", () => {
    const row = mapEntry(relativeEntry())!;
    const out = {
      query: {},
      totalMatches: 1,
      paginationCappedAt: 4999,
      returned: 1,
      offset: 0,
      hasMore: false,
      results: [row],
    } as unknown as RecordSearchToolResponse;
    compactStagedRecordSearch(out);
    expect(out.results[0]).toMatchObject({
      principalName: "Tobias Quillfeather",
      principalBirthDate: "1849",
      spouseName: "Hannelore Quillfeather",
    });
    expect(out.results[0]).not.toHaveProperty("gedcomx");
  });

  it("gives the principal's birth place, from display or else its Birth fact", () => {
    const fromDisplay = relativeEntry();
    const groom = fromDisplay.content!.gedcomx!.persons![0]!;
    groom.display = { ...groom.display, birthPlace: "Hollowmere, Westvale" };
    expect(mapEntry(fromDisplay)!.principalBirthPlace).toBe("Hollowmere, Westvale");

    const fromFact = relativeEntry({ groomBirth: "fact" });
    fromFact.content!.gedcomx!.persons![0]!.facts![0]!.place = { original: "Hollowmere" };
    expect(mapEntry(fromFact)!.principalBirthPlace).toBe("Hollowmere");

    expect(mapEntry(relativeEntry())!).not.toHaveProperty("principalBirthPlace");
  });

  /** The shape of a "Famiglia di …" birth entry in the Italian Tribunale civil
   *  registration (live, XQ78-L5JV, 2026-12-14): the child and both parents are
   *  flagged principal, and only the child holds the record's main event. */
  function familyBirthEntry(opts: {
    matched: "mother" | "father" | "child";
    secondMainEvent?: boolean;
    motherOwnMainEvent?: boolean;
    motherRoleOnly?: boolean;
    motherNotParent?: boolean;
  }): FSSearchEntry {
    const ids = (ark: string) => ({ [ARK]: [`https://familysearch.org/ark:/61903/1:1:${ark}`] });
    const ark = { mother: "XQ78-L5JV", father: "XQ78-L5JJ", child: "XQ78-L5JN" }[opts.matched];
    const birth = (date: string, place: string) => ({
      type: "http://gedcomx.org/Birth",
      primary: true,
      date: { original: date },
      place: { original: place },
    });
    return {
      id: ark,
      content: {
        gedcomx: {
          persons: [
            {
              id: "p_child",
              principal: true,
              identifiers: ids("XQ78-L5JN"),
              names: [name("Angela Dalprato")],
              display: { name: "Angela Dalprato", role: "Principal" },
              facts: [birth("10 Nov 1903", "Castel Bolognese, Ravenna, Emilia-Romagna, Italia")],
            },
            {
              id: "p_father",
              principal: true,
              identifiers: ids("XQ78-L5JJ"),
              names: [name("Giovanni Dalprato")],
              display: { name: "Giovanni Dalprato", role: "Principal" },
              ...(opts.secondMainEvent ? { facts: [birth("1870", "Faenza")] } : {}),
            },
            {
              id: "p_mother",
              ...(opts.motherRoleOnly ? {} : { principal: true }),
              identifiers: ids("XQ78-L5JV"),
              names: [name("Rosa Mingazzini")],
              display: { name: "Rosa Mingazzini", role: "Principal" },
              ...(opts.motherOwnMainEvent ? { facts: [birth("1875", "Solarolo")] } : {}),
            },
          ],
          relationships: [
            {
              type: "http://gedcomx.org/Couple",
              person1: { resource: "#p_father" },
              person2: { resource: "#p_mother" },
            },
            {
              type: "http://gedcomx.org/ParentChild",
              person1: { resource: "#p_father" },
              person2: { resource: "#p_child" },
            },
            ...(opts.motherNotParent
              ? []
              : [{
                  type: "http://gedcomx.org/ParentChild",
                  person1: { resource: "#p_mother" },
                  person2: { resource: "#p_child" },
                }]),
          ],
        },
      },
    } as unknown as FSSearchEntry;
  }

  it("gives the child to a parent marked Principal by role alone", () => {
    const r = mapEntry(familyBirthEntry({ matched: "mother", motherRoleOnly: true }))!;
    expect(r.principalName).toBe("Angela Dalprato");
  });

  it("gives nothing when the one holder of the main event is not the persona's child", () => {
    const r = mapEntry(familyBirthEntry({ matched: "mother", motherNotParent: true }))!;
    expect(r).not.toHaveProperty("principalName");
    expect(r).not.toHaveProperty("principalBirthPlace");
  });

  it("does not give a bride without the marriage's main event the groom who holds it", () => {
    const ids = (ark: string) => ({ [ARK]: [`https://familysearch.org/ark:/61903/1:1:${ark}`] });
    const entry = {
      id: "RELA-0022",
      content: {
        gedcomx: {
          persons: [
            {
              id: "p_groom",
              principal: true,
              identifiers: ids("RELA-0021"),
              display: { name: "Tobias Quillfeather", role: "Principal", birthDate: "1849" },
              facts: [{ type: "http://gedcomx.org/Marriage", primary: true, date: { original: "1871" } }],
            },
            {
              id: "p_bride",
              principal: true,
              identifiers: ids("RELA-0022"),
              display: { name: "Marisol Brackwater", role: "Principal" },
            },
          ],
          relationships: [
            {
              type: "http://gedcomx.org/Couple",
              person1: { resource: "#p_groom" },
              person2: { resource: "#p_bride" },
            },
          ],
        },
      },
    } as unknown as FSSearchEntry;
    const r = mapEntry(entry)!;
    expect(r.role).toBe("Principal");
    expect(r).not.toHaveProperty("principalName");
    expect(r).not.toHaveProperty("principalBirthDate");
  });

  it.each(["mother", "father"] as const)(
    "gives a principal-flagged %s with no main event the child whose birth it is, with its date and place, and no spouse",
    (matched) => {
      const r = mapEntry(familyBirthEntry({ matched }))!;
      expect(r.role).toBe("Principal");
      expect(r.principalName).toBe("Angela Dalprato");
      expect(r.principalBirthDate).toBe("10 Nov 1903");
      expect(r.principalBirthPlace).toBe("Castel Bolognese, Ravenna, Emilia-Romagna, Italia");
      expect(r).not.toHaveProperty("spouseName");
    },
  );

  it("gives the child's own row none of the principal fields", () => {
    const r = mapEntry(familyBirthEntry({ matched: "child" }))!;
    expect(r.birthDate).toBe("10 Nov 1903");
    expect(r).not.toHaveProperty("principalName");
    expect(r).not.toHaveProperty("principalBirthDate");
    expect(r).not.toHaveProperty("principalBirthPlace");
  });

  it("gives nothing when two other personas hold a main event", () => {
    const r = mapEntry(familyBirthEntry({ matched: "mother", secondMainEvent: true }))!;
    expect(r).not.toHaveProperty("principalName");
    expect(r).not.toHaveProperty("principalBirthPlace");
  });

  it("gives nothing when the principal persona holds a main event of its own", () => {
    const r = mapEntry(familyBirthEntry({ matched: "mother", motherOwnMainEvent: true }))!;
    expect(r).not.toHaveProperty("principalName");
  });

  it("keeps the principal fields of a principal-flagged parent through the answer's compaction", () => {
    const out = {
      query: {},
      totalMatches: 1,
      paginationCappedAt: 4999,
      returned: 1,
      offset: 0,
      hasMore: false,
      results: [mapEntry(familyBirthEntry({ matched: "mother" }))!],
    } as unknown as RecordSearchToolResponse;
    compactStagedRecordSearch(out);
    expect(out.results[0]).toMatchObject({
      principalName: "Angela Dalprato",
      principalBirthDate: "10 Nov 1903",
      principalBirthPlace: "Castel Bolognese, Ravenna, Emilia-Romagna, Italia",
    });
  });
});

// ─── summary: a count-only survey ───────────────────────────────────────────
//
// The response shape is FamilySearch's, as dev/probe-record-search-survey.ts
// recorded it: one facet group per facet, each holding its buckets, a bucket's
// filter in its params and its title (or record type number) in displayName.

function facetGroup(facet: string, buckets: Array<[string, string, number]>) {
  const total = buckets.reduce((n, [, , c]) => n + c, 0);
  return {
    count: total,
    displayName: facet === "collectionId" ? "Collection" : "recordType",
    params: `c.${facet}=on`,
    facets: buckets.map(([value, name, count]) => ({
      count,
      displayCount: String(count),
      displayName: name,
      facets: [],
      params: `c.${facet}=on&f.${facet}=${value}`,
    })),
  };
}

function surveyResponse(
  collections: Array<[string, string, number]>,
  recordTypes: Array<[string, number]>,
): FSSearchResponse {
  const total = recordTypes.reduce((n, [, c]) => n + c, 0);
  return {
    results: total,
    index: 0,
    entries: [],
    facets: [
      facetGroup("collectionId", collections),
      facetGroup("recordType", recordTypes.map(([n, c]) => [n, n, c])),
    ],
  } as FSSearchResponse;
}

const BOCHENEK = surveyResponse(
  [
    ["2026973", "BillionGraves Index", 3],
    ["1582573", "Brazil, Civil Registration, 1870-2023", 1200],
    ["2820768", "Brazil, Alagoas, Church Records, 1802-2016", 40],
  ],
  [["0", 500], ["1", 300], ["2", 442], ["4", 1]],
);

describe("record_search summary — the request", () => {
  it("asks for no rows and both facets, after the usual parameters", () => {
    const url = buildSearchUrl({ surname: "Bochenek", recordCountry: "Brazil", summary: true });
    expect(url).toBe(
      "https://www.familysearch.org/service/search/hr/v2/personas?q.surname=Bochenek&q.recordCountry=Brazil" +
        "&count=0&offset=0&m.queryRequireDefault=on&m.defaultFacets=off&c.collectionId=on&c.recordType=on",
    );
  });

  it("leaves an ordinary search's URL as it was", () => {
    for (const summary of [undefined, false]) {
      const url = buildSearchUrl({ surname: "Bochenek", recordCountry: "Brazil", summary });
      expect(url).toBe(
        "https://www.familysearch.org/service/search/hr/v2/personas?q.surname=Bochenek&q.recordCountry=Brazil" +
          "&count=20&offset=0&m.queryRequireDefault=on&m.defaultFacets=off",
      );
    }
  });

  it("refuses count or offset with summary, and a summary that is not a boolean", () => {
    expect(() => validateInput({ surname: "Bochenek", summary: true, count: 20 })).toThrow(
      /summary answers counts, not rows, so it takes no count or offset/,
    );
    expect(() => validateInput({ surname: "Bochenek", summary: true, offset: 0 })).toThrow(/takes no count or offset/);
    expect(() => validateInput({ surname: "Bochenek", summary: "yes" as unknown as boolean })).toThrow(
      "summary must be true or false.",
    );
    expect(() => validateInput({ surname: "Bochenek", summary: false, count: 20 })).not.toThrow();
  });

  it("is on the schema, so the server does not refuse it as an unknown key", () => {
    const props = (recordSearchToolSchema.inputSchema as { properties: Record<string, { type: string; description: string }> }).properties;
    expect(props.summary.type).toBe("boolean");
    expect(props.summary.description).toMatch(/does not count against FamilySearch's search limit/);
  });

  it("reaches the survey through the server", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(BOCHENEK));

    const r = await callTool("record_search", { surname: "Bochenek", recordCountry: "Brazil", summary: true });

    expect(r.isError).toBe(false);
    const out = JSON.parse(r.text) as RecordSearchSummaryResponse;
    expect(out.totalMatches).toBe(1243);
    expect(out.collections).toHaveLength(3);
  });

  it("is refused by recordSearchTool, which answers rows", async () => {
    await expect(recordSearchTool({ surname: "Bochenek", summary: true }, LOCAL)).rejects.toThrow(
      /recordSearchSummaryTool/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("record_search summary — the counts", () => {
  it("lists each collection's id, title and count, and each record type by name, largest first", () => {
    const out = shapeSurvey(BOCHENEK);
    expect(out.totalMatches).toBe(1243);
    expect(out.collections).toEqual([
      { collectionId: "1582573", title: "Brazil, Civil Registration, 1870-2023", count: 1200 },
      { collectionId: "2820768", title: "Brazil, Alagoas, Church Records, 1802-2016", count: 40 },
      { collectionId: "2026973", title: "BillionGraves Index", count: 3 },
    ]);
    expect(out.recordTypes).toEqual([
      { recordType: "birth", count: 500 },
      { recordType: "death", count: 442 },
      { recordType: "marriage", count: 300 },
      { recordType: "immigration", count: 1 },
    ]);
  });

  it("keeps a record type number it has no name for", () => {
    const out = shapeSurvey(surveyResponse([], [["9", 2]]));
    expect(out.recordTypes).toEqual([{ recordType: "9", count: 2 }]);
  });

  it("finds each facet by its params, whatever order the groups come in", () => {
    const reversed = { ...BOCHENEK, facets: [...BOCHENEK.facets!].reverse() };
    expect(shapeSurvey(reversed)).toEqual(shapeSurvey(BOCHENEK));
  });

  it("answers a survey that found nothing with empty lists", () => {
    expect(shapeSurvey({ results: 0, index: 0, entries: [] })).toEqual({
      totalMatches: 0,
      collections: [],
      recordTypes: [],
    });
  });

  it("refuses a total that came without its counts, rather than report empty lists", () => {
    expect(() => shapeSurvey({ results: 12, index: 0, entries: [] })).toThrow(
      /a total but without its counts per collection and record type\. This is a transient failure/,
    );
  });
});

describe("record_search summary — the tool", () => {
  it("sends one count-only request and answers the counts with no rows", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse(BOCHENEK));

    const out = await recordSearchSummaryTool({ surname: "Bochenek", recordCountry: "Brazil", summary: true }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const url = new URL(String(mockFetch.mock.calls[0][0]));
    expect(url.searchParams.get("count")).toBe("0");
    expect(url.searchParams.get("c.collectionId")).toBe("on");
    expect(Object.keys(out)).toEqual(["query", "totalMatches", "collections", "recordTypes"]);
    expect(out.query).toEqual({ surname: "Bochenek", recordCountry: "Brazil", summary: true });
    expect(out.totalMatches).toBe(1243);
    expect(out.recordTypes!.reduce((n, t) => n + t.count, 0)).toBe(out.totalMatches);
  });

  it("keeps its answer within the tool result budget", async () => {
    const many = Array.from({ length: 2000 }, (_, i): [string, string, number] => [
      String(100000 + i),
      `A collection with a fairly long title, number ${i}`,
      5000 - i,
    ]);
    mockFetch.mockResolvedValueOnce(makeOkResponse(surveyResponse(many, [["0", 100]])));

    const out = await recordSearchSummaryTool({ surname: "Smith", summary: true }, LOCAL);

    expect(JSON.stringify(out).length).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
    expect(out.collections!.length + out.collectionsOmitted!.collections).toBe(2000);
  });

  it("is not held back by a spent record-search budget, since it costs nothing", async () => {
    for (let i = 0; i < 25; i++) await awaitRecordSearchSlot("local", 1, 0);
    mockFetch.mockResolvedValueOnce(makeOkResponse(BOCHENEK));

    const out = await recordSearchSummaryTool({ surname: "Bochenek", summary: true }, LOCAL);

    expect(out.totalMatches).toBe(1243);
  });

  it("surveys again under FamilySearch's name for a country that matched nothing", async () => {
    vi.mocked(familySearchCountryName).mockResolvedValueOnce({ kind: "renamed", name: "Czechia" });
    mockFetch
      .mockResolvedValueOnce(makeOkResponse({ results: 0, index: 0, entries: [], facets: [] } as FSSearchResponse))
      .mockResolvedValueOnce(makeOkResponse(BOCHENEK));

    const out = await recordSearchSummaryTool({ surname: "Bochenek", recordCountry: "Czech Republic", summary: true }, LOCAL);

    expect(new URL(String(mockFetch.mock.calls[1][0])).searchParams.get("q.recordCountry")).toBe("Czechia");
    expect(out.countryName).toMatchObject({ asked: "Czech Republic", searchedAs: "Czechia" });
    expect(Object.keys(out).slice(0, 3)).toEqual(["query", "totalMatches", "countryName"]);
    expect(out.totalMatches).toBe(1243);
  });

  it("surveys again under the subdivision name that has records, checking each name count-only", async () => {
    __clearSubdivisionChecksForTests();
    vi.mocked(familySearchSubdivisionNames).mockResolvedValueOnce(["Buenos Aires Norte", "Buenos Aires City"]);
    for (let i = 0; i < 25; i++) await awaitRecordSearchSlot("local", 1, 0);
    const none = () => makeOkResponse({ results: 0, index: 0, entries: [], facets: [] } as FSSearchResponse);
    mockFetch
      .mockResolvedValueOnce(none()) // the survey
      .mockResolvedValueOnce(none()) // the subdivision alone
      .mockResolvedValueOnce(none()) // the first name alone
      .mockResolvedValueOnce(makeOkResponse(BOCHENEK)) // the second name alone
      .mockResolvedValueOnce(makeOkResponse(BOCHENEK)); // the survey under it

    const out = await recordSearchSummaryTool(
      { surname: "Chaves", recordCountry: "Argentina", recordSubdivision: "Buenos Aires", summary: true },
      LOCAL,
    );

    const urls = mockFetch.mock.calls.map((c) => new URL(String(c[0])));
    expect(urls).toHaveLength(5);
    for (const url of urls) expect(url.searchParams.get("count")).toBe("0");
    for (const url of urls.slice(1, 4)) expect(url.searchParams.get("q.surname")).toBeNull();
    expect(urls[4].searchParams.get("f.recordSubcountry")).toBe("Argentina,Buenos Aires City");
    expect(urls[4].searchParams.get("q.surname")).toBe("Chaves");
    expect(out.totalMatches).toBe(1243);
    expect(out.collections).toHaveLength(3);
    expect(out.subdivisionName).toMatchObject({ asked: "Buenos Aires", searchedAs: "Buenos Aires City" });
    expect(Object.keys(out).slice(0, 3)).toEqual(["query", "totalMatches", "subdivisionName"]);
  });

  describe("a place with more than one name", () => {
    const NAMES = ["Rieti, Perugia, Umbria, Italy", "Rieti, Rieti, Lazio, Italy"];
    beforeEach(() => {
      vi.mocked(placeSearchNames).mockResolvedValue(NAMES);
    });
    afterEach(() => {
      vi.mocked(placeSearchNames).mockReset();
      vi.mocked(placeSearchNames).mockResolvedValue(null);
    });
    const byName = (place: string | null): FSSearchResponse =>
      place === NAMES[0]
        ? surveyResponse([["1", "Italy, Rieti, Civil Registration", 30]], [["2", 30]])
        : surveyResponse([["1", "Italy, Rieti, Civil Registration", 25], ["2", "Italy, Deaths", 20]], [["2", 45]]);

    it("surveys each name apart, even with the budget spent, and never adds them up", async () => {
      for (let i = 0; i < 25; i++) await awaitRecordSearchSlot("local", 1, 0);
      mockFetch.mockImplementation(async (input: string) =>
        makeOkResponse(byName(new URL(String(input)).searchParams.get("q.deathLikePlace"))),
      );

      const out = await recordSearchSummaryTool({ surname: "Marchetti", deathPlace: NAMES[0], summary: true }, LOCAL);

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(out.totalMatches).toBe(45);
      expect(out.collections).toBeUndefined();
      expect(out.recordTypes).toBeUndefined();
      expect(out.placeExpansion!.searches).toEqual([
        { places: { deathPlace: NAMES[0] }, ...shapeSurvey(byName(NAMES[0])) },
        { places: { deathPlace: NAMES[1] }, ...shapeSurvey(byName(NAMES[1])) },
      ]);
      expect(out.placeExpansion!.note).toMatch(/counts are listed apart and not added up/);
    });

    it("reports a further name's failure and keeps the others", async () => {
      mockFetch.mockImplementation(async (input: string) => {
        const place = new URL(String(input)).searchParams.get("q.deathLikePlace");
        if (place === NAMES[1]) return { ok: false, status: 400, statusText: "Bad Request", json: async () => ({}) };
        return makeOkResponse(byName(place));
      });

      const out = await recordSearchSummaryTool({ surname: "Marchetti", deathPlace: NAMES[0], summary: true }, LOCAL);

      expect(out.totalMatches).toBe(30);
      expect(out.placeExpansion!.searches[1]).toMatchObject({
        places: { deathPlace: NAMES[1] },
        totalMatches: 0,
        error: expect.stringMatching(/rejected the query/),
      });
    });
  });
});

describe("record_search summary — an answer too long for one answer", () => {
  const collections = (n: number, prefix = "c") =>
    Array.from({ length: n }, (_, i) => ({
      collectionId: `${prefix}${i}`,
      title: `A collection with a fairly long title, number ${i}`,
      count: 1000 - i,
    }));

  it("leaves an answer under the budget as it is", () => {
    const small: RecordSearchSummaryResponse = { query: {}, totalMatches: 10, collections: collections(3), recordTypes: [] };
    expect(fitSurvey(small)).toBe(small);
  });

  it("leaves out the smallest collections, counts them, and says how to list them", () => {
    const all = collections(200);
    const big: RecordSearchSummaryResponse = {
      query: { surname: "Smith", summary: true },
      totalMatches: all.reduce((n, c) => n + c.count, 0),
      collections: all,
      recordTypes: [{ recordType: "birth", count: 5 }],
    };

    const out = fitSurvey(big, 5_000);
    const kept = out.collections!.length;

    expect(JSON.stringify(out).length).toBeLessThanOrEqual(5_000);
    expect(kept).toBeGreaterThan(0);
    expect(out.collections).toEqual(all.slice(0, kept));
    expect(out.collectionsOmitted).toEqual({
      collections: 200 - kept,
      records: all.slice(kept).reduce((n, c) => n + c.count, 0),
    });
    expect(Object.keys(out)).toEqual(["query", "totalMatches", "note", "collections", "collectionsOmitted", "recordTypes"]);
    expect(out.note).toMatch(/collectionsOmitted counts the collections left out/);
    // One collection more would not have fit.
    const oneMore = { ...out, collections: all.slice(0, kept + 1) };
    expect(JSON.stringify(oneMore).length).toBeGreaterThan(5_000);
  });

  it("under a place expansion, takes from the longest list first", () => {
    const big: RecordSearchSummaryResponse = {
      query: {},
      totalMatches: 1,
      placeExpansion: {
        searches: [
          { places: { deathPlace: "B" }, totalMatches: 1, collections: collections(10, "b"), recordTypes: [] },
          { places: { deathPlace: "A" }, totalMatches: 1, collections: collections(100, "a"), recordTypes: [] },
        ],
        note: "n",
      },
    };

    const out = fitSurvey(big, 6_000);
    const [b, a] = out.placeExpansion!.searches;

    expect(JSON.stringify(out).length).toBeLessThanOrEqual(6_000);
    expect(b!.collections).toHaveLength(10);
    expect(b!.collectionsOmitted).toBeUndefined();
    expect(a!.collections.length).toBeLessThan(100);
    expect(a!.collectionsOmitted!.collections).toBe(100 - a!.collections.length);
    expect(Object.keys(a!)).toEqual(["places", "totalMatches", "collections", "collectionsOmitted", "recordTypes"]);
    expect(out.note).toMatch(/collectionsOmitted/);
  });
});

describe("recordSearchTool — a deep page answered from another offset (#5330)", () => {
  it("refuses a page with rows whose index is not the offset asked for", async () => {
    mockFetch.mockResolvedValueOnce(
      makeOkResponse({ results: 1894, index: 0, entries: [lincolnEntry()], links: { next: { href: "next" } } }),
    );
    await expect(
      recordSearchTool({ surname: "Lincoln", offset: 1200 }, LOCAL),
    ).rejects.toThrow(/returned the first page \(index 0\) instead of offset 1200, .*Try again in a minute\. This is a transient failure, NOT an empty result — coverage is unknown\./);
  });

  it("names the index it got when that is not page one", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse({ results: 1894, index: 40, entries: [lincolnEntry()] }));
    await expect(
      recordSearchTool({ surname: "Lincoln", offset: 1200 }, LOCAL),
    ).rejects.toThrow(/returned the page at index 40 instead of offset 1200/);
  });

  it("takes a page with no index, which FamilySearch may leave out", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse({ results: 1894, entries: [lincolnEntry()] }));
    const out = await recordSearchTool({ surname: "Lincoln", offset: 1200 }, LOCAL);
    expect(out.returned).toBe(1);
    expect(out.offset).toBe(1200);
  });

  it("takes an empty page whatever its index: past the end is not a reset", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse({ results: 1178, index: 0, entries: [] }));
    const out = await recordSearchTool({ surname: "Lincoln", offset: 1200 }, LOCAL);
    expect(out.returned).toBe(0);
    expect(out.results).toEqual([]);
  });

  it("takes a page whose index is the offset asked for", async () => {
    mockFetch.mockResolvedValueOnce(makeOkResponse({ results: 1894, index: 1200, entries: [lincolnEntry()] }));
    const out = await recordSearchTool({ surname: "Lincoln", offset: 1200 }, LOCAL);
    expect(out.returned).toBe(1);
    expect(out.offset).toBe(1200);
  });
});

// ─── #5160: relativeNamed ────────────────────────────────────────────────────
//
// FamilySearch keeps a record that names no searched relative ("must not
// contradict"), and `q.<field>.require=on` changes nothing, so the tool filters
// on `relativeTerms` itself and reads further pages to fill `count`.

describe("#5160 relativeNamed", () => {
  type Kind = "named" | "none" | "unknown";
  const SEARCH = { surname: "Sugecz", fatherGivenName: "Wm.", fatherSurname: "Neal", relativeNamed: true };

  /** A row with its own id: a father on the record, only a mother, or no
   *  relationships to read at all. */
  function row(id: string, kind: Kind): FSSearchEntry {
    const base =
      kind === "named"
        ? householdEntry({ father: "male", mother: false, spouses: 0 })
        : kind === "none"
          ? householdEntry({ father: false, mother: "female", spouses: 0 })
          : householdEntry({ relationships: "omit" });
    return JSON.parse(JSON.stringify(base).replaceAll("HHHH-1111", id)) as FSSearchEntry;
  }

  /** `size` rows starting at `offset`; `named` lists the offsets that name the
   *  father, and every third other row has no relationships at all. */
  function rows(offset: number, size: number, named: number[]): FSSearchEntry[] {
    return Array.from({ length: size }, (_, i) => {
      const at = offset + i;
      return row(`R${at}`, named.includes(at) ? "named" : at % 3 === 0 ? "unknown" : "none");
    });
  }

  function pageOf(entries: FSSearchEntry[], index: number, total: number, next = true) {
    return makeOkResponse({ results: total, index, entries, ...(next ? { links: { next: { href: "next" } } } : {}) });
  }

  const sentUrls = () => mockFetch.mock.calls.map((c) => new URL(String(c[0])));

  it("keeps only rows that name the father, reading on until the page is full", async () => {
    mockFetch
      .mockResolvedValueOnce(pageOf(rows(0, 100, [0, 50]), 0, 1894))
      .mockResolvedValueOnce(pageOf(rows(100, 100, [110, 160]), 100, 1894));
    const out = await recordSearchTool({ ...SEARCH, count: 3 }, LOCAL);

    expect(out.results.map((r) => r.recordId)).toEqual([
      "ark:/61903/1:1:R0", "ark:/61903/1:1:R50", "ark:/61903/1:1:R110",
    ]);
    expect(out.returned).toBe(3);
    expect(out.offset).toBe(0);
    expect(out.hasMore).toBe(true);
    expect(out.totalMatches).toBe(1894);
    expect(sentUrls().map((u) => [u.searchParams.get("offset"), u.searchParams.get("count")])).toEqual([
      ["0", "100"], ["100", "100"],
    ]);
    expect(out.relativeNamed).toMatchObject({
      scanned: 111, kept: 3, nextOffset: 111, poolExhausted: false, stoppedBy: "count",
    });
    const scan = out.relativeNamed!;
    expect(scan.droppedAbsent + scan.droppedUnknown).toBe(108);
    expect(scan.droppedUnknown).toBe(36);
    expect(scan.note).toMatch(/offset 111 and relativeNamed/);
    // Serialized ahead of the rows, like every other advisory block.
    const keys = Object.keys(out);
    expect(keys.indexOf("relativeNamed")).toBe(keys.indexOf("results") - 1);
  });

  it("sends the ordinary request, so fuzzy matching of the father's name is unchanged", async () => {
    mockFetch.mockResolvedValueOnce(pageOf(rows(0, 10, [1]), 0, 10, false));
    await recordSearchTool(SEARCH, LOCAL);
    const [url] = sentUrls();
    expect(url!.searchParams.get("q.fatherSurname")).toBe("Neal");
    expect(url!.searchParams.has("q.fatherSurname.exact")).toBe(false);
    expect(url!.searchParams.has("q.fatherGivenName.exact")).toBe(false);
    expect([...url!.searchParams.keys()].some((k) => /relativeNamed|require/.test(k))).toBe(false);
  });

  it("stops at the end of the pool and says no other record names the father", async () => {
    mockFetch.mockResolvedValueOnce(pageOf(rows(0, 40, [3, 7]), 0, 40, false));
    const out = await recordSearchTool(SEARCH, LOCAL);
    expect(out.returned).toBe(2);
    expect(out.hasMore).toBe(false);
    expect(out.relativeNamed).toMatchObject({ scanned: 40, kept: 2, nextOffset: 40, poolExhausted: true, stoppedBy: "end" });
    expect(out.relativeNamed!.note).toMatch(/end of the pool/);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("fills a page of 100 when the caller gives no count, and 20 without the flag", async () => {
    mockFetch.mockResolvedValueOnce(pageOf(rows(0, 100, []), 0, 1894));
    for (let p = 1; p < 5; p++) {
      mockFetch.mockResolvedValueOnce(pageOf(rows(p * 100, 100, p === 1 ? Array.from({ length: 100 }, (_, i) => 100 + i) : []), p * 100, 1894));
    }
    const out = await recordSearchTool(SEARCH, LOCAL);
    expect(out.returned).toBe(100);
    expect(out.relativeNamed).toMatchObject({ kept: 100, nextOffset: 200, stoppedBy: "count" });
    // Near the depth limit the default shrinks to what is left, so a resume
    // there is not refused; a count the caller gives is still checked.
    expect(() => validateInput({ ...SEARCH, offset: 4950 })).not.toThrow();
    expect(() => validateInput({ ...SEARCH, offset: 4950, count: 100 })).toThrow(/4999/);
    expect(() => validateInput({ ...SEARCH, relativeNamed: undefined, offset: 4980 })).toThrow(/4999/);

    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(pageOf(rows(0, 20, [1]), 0, 1894));
    await recordSearchTool({ ...SEARCH, relativeNamed: undefined }, LOCAL);
    expect(sentUrls()[0]!.searchParams.get("count")).toBe("20");
  });

  it(`reads no more than ${RELATIVE_NAMED_MAX_PAGES} pages in one call`, async () => {
    for (let p = 0; p < 7; p++) mockFetch.mockResolvedValueOnce(pageOf(rows(p * 100, 100, []), p * 100, 1894));
    const out = await recordSearchTool(SEARCH, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(RELATIVE_NAMED_MAX_PAGES);
    expect(out.returned).toBe(0);
    expect(out.hasMore).toBe(true);
    expect(out.relativeNamed).toMatchObject({ scanned: 500, kept: 0, nextOffset: 500, poolExhausted: false, stoppedBy: "pageLimit" });
  });

  it("starts at the offset sent and stops before FamilySearch's depth limit", async () => {
    mockFetch.mockResolvedValueOnce(pageOf(rows(4900, 99, [4950]), 4900, 9000));
    const out = await recordSearchTool({ ...SEARCH, offset: 4900 }, LOCAL);
    expect(sentUrls()[0]!.searchParams.get("count")).toBe("99");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(out.offset).toBe(4900);
    expect(out.relativeNamed).toMatchObject({ scanned: 99, kept: 1, nextOffset: 4999, stoppedBy: "depthLimit" });
  });

  it("stops as throttled when a page repeats rows already read, and keeps what it read (#5330)", async () => {
    const first = rows(0, 100, [5]);
    mockFetch.mockResolvedValueOnce(pageOf(first, 0, 1894)).mockResolvedValueOnce(pageOf(first, 100, 1894));
    const out = await recordSearchTool(SEARCH, LOCAL);
    expect(out.results.map((r) => r.recordId)).toEqual(["ark:/61903/1:1:R5"]);
    expect(out.hasMore).toBe(true);
    expect(out.relativeNamed).toMatchObject({ scanned: 100, kept: 1, nextOffset: 100, poolExhausted: false, stoppedBy: "throttled" });
    expect(out.relativeNamed!.note).toMatch(/unread, NOT empty/);
  });

  it("stops as throttled when a later page comes back from another offset", async () => {
    mockFetch
      .mockResolvedValueOnce(pageOf(rows(1200, 100, [1201]), 1200, 1894))
      .mockResolvedValueOnce(pageOf(rows(0, 100, [0]), 0, 1894));
    const out = await recordSearchTool({ ...SEARCH, offset: 1200 }, LOCAL);
    expect(out.results.map((r) => r.recordId)).toEqual(["ark:/61903/1:1:R1201"]);
    expect(out.relativeNamed).toMatchObject({ scanned: 100, nextOffset: 1300, stoppedBy: "throttled" });
  });

  it("fails when the first page comes back from another offset, rather than return page one as its rows", async () => {
    mockFetch.mockResolvedValueOnce(pageOf(rows(0, 100, [0]), 0, 1894));
    await expect(recordSearchTool({ ...SEARCH, offset: 1200 }, LOCAL)).rejects.toThrow(
      /instead of offset 1200.*NOT an empty result/,
    );
  });

  it("returns what it read when the record-search budget runs out after the first page", async () => {
    // 24 of LOCAL's 25 this minute: the first page takes the last slot.
    for (let i = 0; i < 24; i++) await awaitRecordSearchSlot("local", 1, 0);
    mockFetch.mockResolvedValueOnce(pageOf(rows(0, 100, [9]), 0, 1894));
    const out = await recordSearchTool(SEARCH, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(out.returned).toBe(1);
    expect(out.relativeNamed).toMatchObject({ scanned: 100, nextOffset: 100, stoppedBy: "budget" });
  });

  it("fails, rather than answer with no rows, when the budget is spent before the first page", async () => {
    for (let i = 0; i < 25; i++) await awaitRecordSearchSlot("local", 1, 0);
    mockFetch.mockResolvedValue(pageOf(rows(0, 100, [9]), 0, 1894));
    await expect(recordSearchTool(SEARCH, LOCAL)).rejects.toThrow();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("keeps only rows naming every relative searched for, not just the first", async () => {
    const both = (id: string) =>
      JSON.parse(
        JSON.stringify(householdEntry({ father: "male", mother: "female", spouses: 0 })).replaceAll("HHHH-1111", id),
      ) as FSSearchEntry;
    mockFetch.mockResolvedValueOnce(pageOf([both("B0"), row("F1", "named"), both("B2")], 0, 3, false));
    const out = await recordSearchTool({ ...SEARCH, motherGivenName: "Anna", motherSurname: "Kis" }, LOCAL);
    expect(out.results.map((r) => r.recordId)).toEqual(["ark:/61903/1:1:B0", "ark:/61903/1:1:B2"]);
    expect(out.relativeNamed).toMatchObject({ scanned: 3, kept: 2, droppedAbsent: 1 });
  });

  it("says the pool is exhausted when the page fills on its last row", async () => {
    mockFetch.mockResolvedValueOnce(pageOf(rows(0, 40, [3, 39]), 0, 40, false));
    const out = await recordSearchTool({ ...SEARCH, count: 2 }, LOCAL);
    expect(out.returned).toBe(2);
    expect(out.hasMore).toBe(false);
    expect(out.relativeNamed).toMatchObject({ kept: 2, nextOffset: 40, poolExhausted: true, stoppedBy: "count" });
  });

  it("resumes a page cut to fit one answer just past the last kept row shown", async () => {
    mockFetch.mockResolvedValueOnce(pageOf(rows(0, 100, [5, 20, 60, 90]), 0, 1894));
    const out = await recordSearchTool({ ...SEARCH, count: 4 }, LOCAL);
    expect(out.relativeNamed).toMatchObject({ kept: 4, nextOffset: 91 });
    // Cut to one row short of the page; the cut keeps as many as then fit.
    const cut = fitRecordSearchAnswer(out, JSON.stringify(out).length - JSON.stringify(out.results[3]).length);
    const shown = cut.resultsCut!.shown;
    expect(shown).toBeGreaterThanOrEqual(1);
    expect(shown).toBeLessThan(4);
    const next = [6, 21, 61][shown - 1]!;
    expect(cut.results.map((r) => r.recordId)).toEqual(["R5", "R20", "R60"].slice(0, shown).map((id) => `ark:/61903/1:1:${id}`));
    expect(cut.resultsCut).toMatchObject({ of: 4, nextOffset: next });
    expect(cut.resultsCut!.note).toMatch(new RegExp(`offset ${next} and relativeNamed`));
    expect(cut.relativeNamed).toMatchObject({ nextOffset: next, poolExhausted: false });
    expect(cut.relativeNamed!.note).toMatch(new RegExp(`offset ${next} and relativeNamed`));
    // Never serialized.
    expect(JSON.stringify(cut)).not.toMatch(/positions|verdicts/);
  });

  it("counts only the rows shown when a page is cut to fit one answer", async () => {
    mockFetch.mockResolvedValueOnce(pageOf(rows(0, 100, [5, 20, 60, 90]), 0, 1894));
    const out = await recordSearchTool({ ...SEARCH, count: 4 }, LOCAL);
    expect(out.relativeNamed).toMatchObject({ scanned: 91, kept: 4 });
    const cut = fitRecordSearchAnswer(out, JSON.stringify(out).length - JSON.stringify(out.results[3]).length);
    const shown = cut.resultsCut!.shown;
    const next = [6, 21, 61][shown - 1]!;
    // Rows 0 to next - 1 not kept: every third (0, 3, ...) cannot show the relative, the rest name none.
    const unknown = Array.from({ length: next }, (_, i) => i).filter((i) => i % 3 === 0 && ![5, 20, 60].includes(i)).length;
    expect(cut.relativeNamed).toMatchObject({
      scanned: next,
      kept: shown,
      droppedUnknown: unknown,
      droppedAbsent: next - shown - unknown,
      nextOffset: next,
      stoppedBy: "count",
    });
    expect(cut.relativeNamed!.note).toContain(`Read ${next} rows of FamilySearch's pool and kept the ${shown} `);
  });

  it("counts only the rows shown when a page where every row is kept is cut", async () => {
    mockFetch.mockResolvedValueOnce(pageOf(rows(0, 100, [0, 1, 2, 3]), 0, 1894));
    const out = await recordSearchTool({ ...SEARCH, count: 4 }, LOCAL);
    const cut = fitRecordSearchAnswer(out, JSON.stringify(out).length - JSON.stringify(out.results[3]).length);
    const shown = cut.resultsCut!.shown;
    expect(cut.relativeNamed).toMatchObject({ scanned: shown, kept: shown, droppedAbsent: 0, droppedUnknown: 0, nextOffset: shown });
    expect(cut.relativeNamed!.note).toContain(`kept the ${shown} `);
  });

  it("says the page is full, not that the pool ended, when a scan that reached the end or the depth limit is cut", async () => {
    const cases = [
      { page: pageOf(rows(0, 6, [0, 1, 2, 3, 4, 5]), 0, 6, false), input: SEARCH, stop: "end" },
      { page: pageOf(rows(4900, 99, [4900, 4910, 4950]), 4900, 9000), input: { ...SEARCH, offset: 4900 }, stop: "depthLimit" },
    ];
    for (const { page, input, stop } of cases) {
      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(page);
      const out = await recordSearchTool(input, LOCAL);
      expect(out.relativeNamed!.stoppedBy).toBe(stop);
      const last = out.results[out.results.length - 1];
      const cut = fitRecordSearchAnswer(out, JSON.stringify(out).length - JSON.stringify(last).length);
      expect(cut.resultsCut).toBeDefined();
      expect(cut.relativeNamed!.stoppedBy).toBe("count");
      expect(cut.relativeNamed!.note).toContain("The page is full");
      expect(cut.relativeNamed!.note).not.toContain("end of the pool");
      expect(cut.relativeNamed!.note).not.toContain("serves no row past");
    }
  });

  /** A row naming the father and a mother called `mother` (given and surname). */
  function withMother(id: string, given: string, surname: string): FSSearchEntry {
    const base = householdEntry({ father: "male", mother: "female", spouses: 0 });
    return JSON.parse(
      JSON.stringify(base).replaceAll("HHHH-1111", id).replaceAll('"Anna"', JSON.stringify(given)).replaceAll('"Kovacs"', JSON.stringify(surname)),
    ) as FSSearchEntry;
  }

  it("sums up the other parent named on the kept rows, a different one on its own line", async () => {
    const entries = [
      withMother("A0", "Anna", "Kovacs"),
      row("D1", "none"),
      withMother("A2", "Anna", "Kovacs"),
      row("N3", "named"),
      withMother("M4", "Maria", "Sloane"),
      withMother("A5", "Anna", "Kovacs"),
      row("N6", "named"),
      withMother("A7", "Anna", "Kovacs"),
    ];
    mockFetch.mockResolvedValueOnce(pageOf(entries, 0, 8, false));
    const out = await recordSearchTool(SEARCH, LOCAL);
    const id = (x: string) => `ark:/61903/1:1:${x}`;
    expect(out.relativeNamed!.otherParents).toEqual([
      { name: "Anna Kovacs", count: 4, records: [id("A0"), id("A2"), id("A5")] },
      { name: null, count: 2, records: [id("N3"), id("N6")] },
      { name: "Maria Sloane", count: 1, records: [id("M4")] },
    ]);
    expect(Object.keys(out.relativeNamed!).slice(-2)).toEqual(["otherParents", "note"]);
  });

  it("sums up the fathers on a mother search", async () => {
    mockFetch.mockResolvedValueOnce(pageOf([withMother("A0", "Anna", "Kovacs")], 0, 1, false));
    const out = await recordSearchTool(
      { surname: "Sugecz", motherGivenName: "Anna", motherSurname: "Kovacs", relativeNamed: true },
      LOCAL,
    );
    expect(out.relativeNamed!.otherParents).toEqual([{ name: "Wm. Neal", count: 1, records: ["ark:/61903/1:1:A0"] }]);
  });

  it("gives no other parent when both parents, or no parent, are searched", async () => {
    mockFetch.mockResolvedValueOnce(pageOf([withMother("A0", "Anna", "Kovacs")], 0, 1, false));
    const both = await recordSearchTool({ ...SEARCH, motherGivenName: "Anna", motherSurname: "Kovacs" }, LOCAL);
    expect(both.relativeNamed!.otherParents).toBeUndefined();
    mockFetch.mockResolvedValueOnce(pageOf([withMother("A0", "Anna", "Kovacs")], 0, 1, false));
    const spouse = await recordSearchTool(
      { surname: "Sugecz", spouseGivenName: "Anna", spouseSurname: "Kovacs", relativeNamed: true },
      LOCAL,
    );
    expect(spouse.relativeNamed!.otherParents).toBeUndefined();
  });

  it("sums up only the rows shown when a page is cut to fit one answer", async () => {
    const entries = [
      withMother("A0", "Anna", "Kovacs"),
      withMother("A1", "Anna", "Kovacs"),
      withMother("B2", "Berta", "Szabo"),
      withMother("M3", "Maria", "Sloane"),
    ];
    mockFetch.mockResolvedValueOnce(pageOf(entries, 0, 4, false));
    const out = await recordSearchTool({ ...SEARCH, count: 4 }, LOCAL);
    expect(out.relativeNamed!.otherParents!.map((l) => l.name)).toEqual(["Anna Kovacs", "Berta Szabo", "Maria Sloane"]);
    const cut = fitRecordSearchAnswer(out, JSON.stringify(out).length - JSON.stringify(out.results[3]).length);
    const shown = cut.resultsCut!.shown;
    expect(shown).toBeLessThan(4);
    const lines = cut.relativeNamed!.otherParents!;
    expect(lines.reduce((n, l) => n + l.count, 0)).toBe(shown);
    expect(lines.map((l) => l.name)).not.toContain("Maria Sloane");
  });

  it("is refused without a relative's name to look for", () => {
    expect(() => validateInput({ surname: "Sugecz", relativeNamed: true })).toThrow(/needs at least one/);
    expect(() => validateInput({ surname: "Sugecz", fatherSurnameExact: true, relativeNamed: true })).toThrow(
      /needs at least one/,
    );
    expect(() => validateInput({ surname: "Sugecz", spouseGivenName: "Anna", relativeNamed: true })).not.toThrow();
  });

  it("is refused with an other person's name, which counts only on an exact match", () => {
    expect(() => validateInput({ surname: "Sugecz", otherSurname: "Sloan", relativeNamed: true })).toThrow(
      /cannot be sent with otherGivenName or otherSurname/,
    );
    expect(() => validateInput({ ...SEARCH, otherGivenName: "William" })).toThrow(/cannot be sent with otherGivenName/);
    expect(() => validateInput({ surname: "Sugecz", otherSurname: "Sloan" })).not.toThrow();
  });

  it("is refused with summary, which answers counts and no rows to filter", () => {
    expect(() => validateInput({ ...SEARCH, summary: true })).toThrow(/cannot be sent with it/);
    expect(() => validateInput({ ...SEARCH, summary: true, relativeNamed: false })).not.toThrow();
    expect(() => validateInput({ ...SEARCH, relativeNamed: true })).not.toThrow();
  });

  it("leaves a search without the flag unfiltered and unannotated", async () => {
    mockFetch.mockResolvedValueOnce(pageOf(rows(0, 10, [1]), 0, 10, false));
    const out = await recordSearchTool({ ...SEARCH, relativeNamed: undefined }, LOCAL);
    expect(out.returned).toBe(10);
    expect(out).not.toHaveProperty("relativeNamed");
  });

  it("filters only the page's rows when the place is searched under several names", async () => {
    vi.mocked(placeSearchNames).mockResolvedValue(["Alpha, Somewhere", "Beta, Somewhere"]);
    try {
      mockFetch.mockImplementation(async (input: string | URL) => {
        const url = new URL(String(input));
        const place = url.searchParams.get("q.marriageLikePlace");
        const entries = place === "Alpha, Somewhere" ? [row("A1", "named"), row("A2", "none")] : [row("B1", "named")];
        return pageOf(entries, Number(url.searchParams.get("offset")), entries.length, false);
      });
      const out = await recordSearchTool({ ...SEARCH, marriagePlace: "Alpha, Somewhere" }, LOCAL);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(out.results.map((r) => r.recordId).sort()).toEqual(["ark:/61903/1:1:A1", "ark:/61903/1:1:B1"]);
      expect(out.returned).toBe(2);
      expect(out.relativeNamed).toMatchObject({ scanned: 3, kept: 2, droppedAbsent: 1, stoppedBy: "placeExpansion" });
      expect(out.relativeNamed!.note).toMatch(/end of the pool/);
    } finally {
      vi.mocked(placeSearchNames).mockReset();
      vi.mocked(placeSearchNames).mockResolvedValue(null);
    }
  });

  it("under a place expansion, says how to read on when the next page would be refused as too deep", async () => {
    vi.mocked(placeSearchNames).mockResolvedValue(["Alpha, Somewhere", "Beta, Somewhere", "Gamma, Somewhere"]);
    try {
      mockFetch.mockImplementation(async (input: string | URL) => {
        const url = new URL(String(input));
        const at = Number(url.searchParams.get("offset"));
        const size = Number(url.searchParams.get("count"));
        const tag = url.searchParams.get("q.marriageLikePlace")!.slice(0, 1);
        const entries = Array.from({ length: size }, (_, i) => row(`${tag}${at + i}`, (at + i) % 2 ? "named" : "none"));
        return pageOf(entries, at, 5000);
      });
      // Offset 0: the next page, at 100, still fits 3 names x 2 requests.
      const first = await recordSearchTool({ ...SEARCH, marriagePlace: "Alpha, Somewhere" }, LOCAL);
      expect(first.relativeNamed).toMatchObject({ nextOffset: 100, stoppedBy: "placeExpansion" });
      expect(first.relativeNamed!.note).toMatch(/for the next page, send the same search with offset 100 and relativeNamed/);
      // Offset 100: the next page, at 200, needs 3 x 3 = 9 requests, past the 8 allowed.
      const second = await recordSearchTool({ ...SEARCH, marriagePlace: "Alpha, Somewhere", offset: 100 }, LOCAL);
      expect(second.relativeNamed!.note).toMatch(/would be refused/);
      expect(second.relativeNamed!.note).toMatch(/recordCountry.*in place of marriagePlace/);
      expect(second.relativeNamed!.note).not.toMatch(/offset 200/);
      await expect(
        recordSearchTool({ ...SEARCH, marriagePlace: "Alpha, Somewhere", offset: 200 }, LOCAL),
      ).rejects.toThrow(/too deep to search every name of the place/);
    } finally {
      vi.mocked(placeSearchNames).mockReset();
      vi.mocked(placeSearchNames).mockResolvedValue(null);
    }
  });
});
