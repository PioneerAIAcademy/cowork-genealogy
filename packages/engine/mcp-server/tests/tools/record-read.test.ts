import { LOCAL } from "../../src/auth/principal.js";
import { RoutineAnswer } from "../../src/tool-result.js";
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
  return {
    ...actual,
    resolveStandardPlace: vi.fn().mockResolvedValue(null),
    repIdToStandardPlace: vi.fn().mockResolvedValue(null),
    repIdToStandardPlaceAt: vi.fn().mockResolvedValue(null),
  };
});

vi.mock("../../src/utils/place-api.js");

import { dirname, join, sep } from "path";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { callTool } from "../helpers/call-tool.js";
import { elapseBackoff } from "../helpers/elapse-backoff.js";
import {
  RECORD_READ_RETRY,
  recordReadTool,
  recordReadMcpTool,
  readRecordLive,
  recordReadDocument,
  extractEntityId,
  extractImageArk,
  filmCitationOf,
  personaEntityId,
  recordReadSchema,
  fetchRecordBody,
  RecordUnavailable,
} from "../../src/tools/record-read.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { repIdToStandardPlace, repIdToStandardPlaceAt } from "../../src/utils/place-resolver.js";
import { getPlaceById, getPlaceReps } from "../../src/utils/place-api.js";
import { toSimplified } from "../../src/utils/gedcomx-convert.js";
import { extractRecord } from "../../src/utils/record-extract.js";
import { recordIndexFields } from "../../src/utils/record-index-fields.js";
import { findRequestedPersona } from "../../src/utils/requested-persona.js";
import type { GedcomX } from "../../src/types/gedcomx.js";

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

// ─── Fixtures ─────────────────────────────────────────────────────────────

function mockOk(body: GedcomX): void {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
    headers: new Headers(),
  });
}

function mockStatus(status: number): void {
  mockFetch.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    json: () => Promise.resolve({}),
    headers: new Headers(),
  });
}

const MINIMAL_RECORD: GedcomX = {
  persons: [
    {
      id: "QVS9-DHDB",
      gender: { type: "http://gedcomx.org/Male" },
      names: [
        {
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "John" },
                { type: "http://gedcomx.org/Surname", value: "Smith" },
              ],
            },
          ],
        },
      ],
      facts: [
        {
          type: "http://gedcomx.org/Birth",
          date: { original: "1 January 1850" },
          place: { original: "Ohio, United States" },
        },
      ],
    },
  ],
};

const WITH_RELATIONSHIPS: GedcomX = {
  persons: [
    {
      id: "QVS9-DHDB",
      gender: { type: "http://gedcomx.org/Male" },
      names: [
        {
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "John" },
                { type: "http://gedcomx.org/Surname", value: "Smith" },
              ],
            },
          ],
        },
      ],
    },
    {
      id: "QVS9-DHHH",
      gender: { type: "http://gedcomx.org/Female" },
      names: [
        {
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "Jane" },
                { type: "http://gedcomx.org/Surname", value: "Doe" },
              ],
            },
          ],
        },
      ],
    },
  ],
  relationships: [
    {
      type: "http://gedcomx.org/Couple",
      person1: { resource: "#QVS9-DHDB" },
      person2: { resource: "#QVS9-DHHH" },
    },
  ],
};

// ─── extractEntityId unit tests ───────────────────────────────────────────

describe("fetchRecordBody", () => {
  it.each([403, 404] as const)("a %i rejects with a RecordUnavailable carrying the status", async (status) => {
    mockFetch.mockResolvedValue({ ok: false, status, statusText: "", headers: new Headers(), json: () => Promise.resolve({}), text: () => Promise.resolve("") });
    const err = await fetchRecordBody("ark:/61903/1:1:QVS9-DHDB", LOCAL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecordUnavailable);
    expect((err as RecordUnavailable).status).toBe(status);
  });

  it("a deadline bounds the read: a stalled upstream fails by the deadline, not the 30 s default", async () => {
    mockFetch.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new Error("aborted")))),
    );
    const started = Date.now();
    await expect(fetchRecordBody("ark:/61903/1:1:QVS9-DHDB", LOCAL, { deadline: Date.now() + 300 })).rejects.toBeDefined();
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("extractEntityId", () => {
  it("returns a bare ID unchanged", () => {
    expect(extractEntityId("QVS9-DHDB")).toEqual({ kind: "persona", id: "QVS9-DHDB" });
  });

  it("extracts the entity ID from a full ARK", () => {
    expect(extractEntityId("ark:/61903/1:1:QVS9-DHDB")).toEqual({ kind: "persona", id: "QVS9-DHDB" });
  });

  it("handles an ARK with two-segment path after slash", () => {
    expect(extractEntityId("ark:/61903/1:1:ABCD-1234")).toEqual({ kind: "persona", id: "ABCD-1234" });
  });

  // Regression guards for the shapes that must keep working. A check anchored on
  // a literal "ark:/" prefix would silently break the resolver-URL form, which
  // works today via the old last-colon split (2 occurrences in eval/runlogs).
  it("accepts a resolver URL wrapping a persona ARK", () => {
    expect(
      extractEntityId("https://www.familysearch.org/ark:/61903/1:1:QVS9-DHDB"),
    ).toEqual({ kind: "persona", id: "QVS9-DHDB" });
  });

  it("accepts a bare type-prefixed persona id", () => {
    expect(extractEntityId("1:1:QVS9-DHDB")).toEqual({ kind: "persona", id: "QVS9-DHDB" });
  });

  // The bug this guard exists for (#2061). Once these two ARKs both collapsed
  // to "M8GR-TJY", so asking for the 1920 Detroit household returned persona
  // 1:1:M8GR-TJY — Isaac Tremble, 1880 census, Richmond, Georgia — as a clean
  // success. Captured in
  // eval/runlogs/e2e/mary-mcandrew-son/run-2026-08-05_20-48-08.json. The kind
  // now travels with the id, so the two can never meet (#5332).
  it("reads a 1:2: record ARK as a record, not a persona", () => {
    expect(extractEntityId("ark:/61903/1:2:M8GR-TJY")).toEqual({ kind: "record", id: "M8GR-TJY" });
  });

  it.each([
    "https://www.familysearch.org/ark:/61903/1:2:M8GR-TJY",
    "1:2:M8GR-TJY",
  ])("reads the 1:2: form %s as a record", (id) => {
    expect(extractEntityId(id)).toEqual({ kind: "record", id: "M8GR-TJY" });
  });

  it("does not confuse a 1:2: ARK with the persona sharing its id suffix", () => {
    // The suffixes are identical; only the kind tells them apart.
    expect(extractEntityId("ark:/61903/1:1:M8GR-TJY")).toEqual({ kind: "persona", id: "M8GR-TJY" });
    expect(extractEntityId("ark:/61903/1:2:M8GR-TJY")).toEqual({ kind: "record", id: "M8GR-TJY" });
  });

  it("personaEntityId refuses a 1:2: record ARK, so no caller glues its suffix onto 1:1:", () => {
    expect(personaEntityId("ark:/61903/1:1:M8GR-TJY")).toBe("M8GR-TJY");
    expect(() => personaEntityId("ark:/61903/1:2:M8GR-TJY")).toThrow(/1:2: record ARK/);
  });

  it("rejects a 3:1: document-image ARK and points at the image tools", () => {
    expect(() => extractEntityId("ark:/61903/3:1:3Q9M-CSNL-S98H-M")).toThrow(
      /image_read/,
    );
  });

  it("rejects a 3:2: document-image ARK", () => {
    expect(() => extractEntityId("ark:/61903/3:2:3Q9M-CSNL-S98H-M")).toThrow(
      /document-image ARK/i,
    );
  });

  // A tree-source id ("legacy-nfs:MMVZ-Z9T") read as a bare id returned
  // persona 1:1:MMVZ-Z9T, an unrelated 1900 census household.
  it.each([
    "legacy-nfs:MMVZ-Z9T",
    "capture:falk-family-bible-letter",
    "ancestry:7602:123456",
  ])("rejects the scheme-prefixed id %s as not a record persona", (id) => {
    expect(() => extractEntityId(id)).toThrow(/not a FamilySearch record persona/);
  });

  it("still accepts a bare persona id", () => {
    expect(extractEntityId("QVS9-DHDB")).toEqual({ kind: "persona", id: "QVS9-DHDB" });
  });
});

// ─── recordReadTool tests ─────────────────────────────────────────────────

describe("recordReadTool", () => {
  // 1. Happy path: returns simplified GEDCOMX for a valid bare ID
  it("returns simplified GEDCOMX for a valid bare record ID", async () => {
    mockOk(MINIMAL_RECORD);
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.persons).toBeDefined();
    expect(result.persons!.length).toBeGreaterThan(0);
    const person = result.persons![0];
    expect(person.names?.[0]?.given).toBe("John");
    expect(person.names?.[0]?.surname).toBe("Smith");
  });

  // 2. Happy path: accepts a full ARK and resolves to the entity ID
  it("accepts a full ARK and calls the correct URL", async () => {
    mockOk(MINIMAL_RECORD);
    await recordReadTool({ recordId: "ark:/61903/1:1:QVS9-DHDB" }, LOCAL);
    const calledUrl = String(mockFetch.mock.calls[0][0]);
    expect(calledUrl).toContain("QVS9-DHDB");
    expect(calledUrl).not.toContain("ark");
  });

  // 2b. The #2061 guard at the tool boundary: a 1:2: suffix looked up as a
  // persona once came back as a well-formed record for the wrong person. A
  // 1:2: ARK is read on the record route, and the persona route is never asked.
  it("reads a 1:2: record ARK on the record route, never the persona one", async () => {
    mockOk(MINIMAL_RECORD);
    const result = await recordReadTool({ recordId: "ark:/61903/1:2:M8GR-TJY" }, LOCAL);
    expect(result.persons?.[0]?.names?.[0]?.given).toBe("John");
    const urls = mockFetch.mock.calls.map((c) => String(c[0]));
    expect(urls).toEqual(["https://www.familysearch.org/platform/records/records/M8GR-TJY"]);
    expect(urls.some((u) => u.includes("/personas/"))).toBe(false);
  });

  it("reads a 1:1: persona ARK on the persona route", async () => {
    mockOk(MINIMAL_RECORD);
    await recordReadTool({ recordId: "ark:/61903/1:1:M8GR-TJY" }, LOCAL);
    expect(mockFetch.mock.calls.map((c) => String(c[0]))).toEqual([
      "https://www.familysearch.org/platform/records/personas/M8GR-TJY",
    ]);
  });

  it("names the record in the not-found error of a 1:2: read", async () => {
    mockStatus(404);
    await expect(
      recordReadTool({ recordId: "ark:/61903/1:2:M8GR-TJY" }, LOCAL),
    ).rejects.toThrow(/Record M8GR-TJY was not found/);
  });

  // record_person_matches posts the body back as a persona's, so its fetch,
  // which passes no options, must still refuse a 1:2: ARK without fetching.
  it("fetchRecordBody refuses a 1:2: record ARK unless the caller allows it", async () => {
    await expect(fetchRecordBody("ark:/61903/1:2:M8GR-TJY", LOCAL)).rejects.toThrow(/1:2: record ARK/);
    await expect(fetchRecordBody("ark:/61903/1:2:M8GR-TJY", LOCAL)).rejects.toThrow(/recordId/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    "legacy-nfs:MMVZ-Z9T",
    "capture:falk-family-bible-letter",
    "ancestry:7602:123456",
  ])("refuses the scheme-prefixed id %s without fetching", async (id) => {
    await expect(recordReadTool({ recordId: id }, LOCAL)).rejects.toThrow(
      /not a FamilySearch record persona/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses a 3:1: document-image ARK without fetching", async () => {
    await expect(
      recordReadTool({ recordId: "ark:/61903/3:1:3Q9M-CSNL-S98H-M" }, LOCAL),
    ).rejects.toThrow(/image_read/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // 3. URL construction: bare ID is included in the path
  it("constructs the record API URL correctly for a bare ID", async () => {
    mockOk(MINIMAL_RECORD);
    await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    const calledUrl = String(mockFetch.mock.calls[0][0]);
    expect(calledUrl).toBe("https://www.familysearch.org/platform/records/personas/QVS9-DHDB");
  });

  // The recapi route sent a 100-person census record (2.1 MB) uncompressed, in
  // 12 to 120 s, past the read's 30 s timeout; this route sends it gzipped in
  // 1 to 3 s (measured 2026-12-17).
  it("never reads the uncompressed recapi route", async () => {
    mockOk(MINIMAL_RECORD);
    await recordReadTool({ recordId: "ark:/61903/1:1:QVS9-DHDB" }, LOCAL);
    mockOk(MINIMAL_RECORD);
    await recordReadTool({ recordId: "ark:/61903/1:2:M8GR-TJY" }, LOCAL);
    const urls = mockFetch.mock.calls.map((c) => String(c[0]));
    expect(urls).toHaveLength(2);
    expect(urls.some((u) => u.includes("recapi") || u.includes("sg30p0"))).toBe(false);
  });

  // 4. Auth header: Bearer token is sent
  it("sends the Bearer token in the Authorization header", async () => {
    mockedGetValidToken.mockResolvedValue("my-secret-token");
    mockOk(MINIMAL_RECORD);
    await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    const callOptions = mockFetch.mock.calls[0][1] as RequestInit;
    const headers = new Headers(callOptions.headers as HeadersInit);
    expect(headers.get("Authorization")).toBe("Bearer my-secret-token");
  });

  // 5. Relationships: simplified relationships are returned when present
  it("returns relationships when the record includes them", async () => {
    mockOk(WITH_RELATIONSHIPS);
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.relationships).toBeDefined();
    expect(result.relationships!.length).toBeGreaterThan(0);
  });

  // 6. Error: throws on empty recordId before fetching
  it("throws on empty recordId without fetching", async () => {
    await expect(recordReadTool({ recordId: "  " }, LOCAL)).rejects.toThrow(
      /non-empty recordId/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // 7. Error: 401 → login guidance
  it("throws on 401 with login guidance", async () => {
    mockStatus(401);
    await expect(recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).rejects.toThrow(
      /login tool/,
    );
  });

  // 8. Error: 403 → restricted message
  it("throws on 403 with restricted-record message", async () => {
    mockStatus(403);
    await expect(recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).rejects.toThrow(
      /restricted and cannot be viewed/,
    );
  });

  // 9. Error: 404 → not found message
  it("throws on 404 with not-found message", async () => {
    mockStatus(404);
    await expect(recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).rejects.toThrow(
      /not found in FamilySearch/,
    );
  });

  // 10a. Recovery: 429 then 200 → returns the successful result
  it("recovers from a transient 429 and returns the record", async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        json: () => Promise.resolve({}),
        headers: new Headers(),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(MINIMAL_RECORD),
        headers: new Headers(),
      });
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.persons).toBeDefined();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  // 10b. Error: 429 → retried then returned, hits dedicated rate-limit branch
  it("throws on 429 with rate-limit message after retry exhaustion", async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 429,
      statusText: "Too Many Requests",
      json: () => Promise.resolve({}),
      headers: new Headers(),
    });
    await expect(elapseBackoff(() => recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL))).rejects.toThrow(
      /rate limit/,
    );
  });

  // 11. Error: generic non-OK → includes status code (500 is retried then returned)
  it("throws on unexpected non-OK status with code in message", async () => {
    // The longest backoff jitter allows: every attempt must still fit the budget.
    vi.spyOn(Math, "random").mockReturnValue(0.999);
    mockFetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      json: () => Promise.resolve({}),
      headers: new Headers(),
    });
    await expect(elapseBackoff(() => recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL))).rejects.toThrow(
      /500/,
    );
    expect(mockFetch).toHaveBeenCalledTimes(RECORD_READ_RETRY.attempts);
  });

  // A thomas-hanrahan-marriage e2e run (2026-11-16) lost three attached records
  // to "fetch failed" spanning the default retries' one second.
  it("reads through a network blip that outlasts the default retries", async () => {
    const blip = () => new TypeError("fetch failed");
    mockFetch
      .mockRejectedValueOnce(blip())
      .mockRejectedValueOnce(blip())
      .mockRejectedValueOnce(blip())
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve(MINIMAL_RECORD),
        headers: new Headers(),
      });
    const result = await elapseBackoff(() => recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL));
    expect(result.persons).toBeDefined();
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  // 12. Error: auth failure propagates from getValidToken
  it("propagates auth errors from getValidToken", async () => {
    mockedGetValidToken.mockRejectedValueOnce(
      new Error("Call the login tool to authenticate."),
    );
    await expect(recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).rejects.toThrow(
      /login tool/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // 13. Fact type: URI prefixes stripped in simplified output
  it("strips URI prefixes from fact types", async () => {
    mockOk(MINIMAL_RECORD);
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    const facts = result.persons?.[0]?.facts ?? [];
    expect(facts.find((f) => f.type === "Birth")).toBeDefined();
    expect(facts.find((f) => f.type?.startsWith("http://"))).toBeUndefined();
  });

  // 14. Empty record: handles a response with no persons gracefully
  it("handles a record response with no persons without throwing", async () => {
    mockOk({});
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    // toSimplified returns an empty object for empty input — no throw
    expect(result).toBeDefined();
  });

  it("does not re-standardize places on a live read (uses FS's provided data only)", async () => {
    const { resolveStandardPlace } = await import("../../src/utils/place-resolver.js");
    mockOk({
      persons: [
        {
          facts: [
            { type: "Residence", date: { original: "1940" }, place: { original: "Southampton, New York" } },
          ],
        },
      ],
    } as unknown as GedcomX);
    await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    // toSimplifiedStandardized would have resolved the place name (and mis-placed
    // it — this mock response carries no `normalized` place); toSimplified must not
    // touch the resolver at all.
    expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
  });

  it("keeps the place FamilySearch chose in the record's Place field, named by its id, with no resolver call (6NG4-MVP3)", async () => {
    const { resolveStandardPlace } = await import("../../src/utils/place-resolver.js");
    vi.mocked(repIdToStandardPlaceAt).mockImplementation(async (id: string) =>
      id === "1831208" ? "Faial, Santana, Madeira, Portugal" : null,
    );
    const placeUrl = "https://www.familysearch.org/platform/places/description/1831208";
    const preferred = [{ name: "http://familysearch.org/types/qualifiers/Preferred", value: "true" }];
    mockOk({
      persons: [
        {
          id: "p_296514286894",
          facts: [
            {
              type: "http://gedcomx.org/Christening",
              date: { original: "junho de 1860", formal: "+1860-06" },
              place: {
                original: "Faial, Santana, Madeira, Portugal",
                description: "#place_1831208",
                fields: [
                  {
                    type: "http://gedcomx.org/Place",
                    values: [
                      { type: "http://gedcomx.org/Original", labelId: "EVENT_PLACE_ORIG", text: "Faial, Santana, Madeira, Portugal", resource: placeUrl },
                      { type: "http://gedcomx.org/Interpreted", labelId: "EVENT_PLACE", text: "Faial, Santana, Madeira, Portugal", resource: placeUrl },
                    ],
                  },
                ],
              },
            },
            {
              type: "http://gedcomx.org/Residence",
              place: {
                original: "Faial, Santana, Madeira, Portugal",
                fields: [
                  {
                    type: "http://gedcomx.org/Place",
                    values: [
                      { type: "http://gedcomx.org/Original", labelId: "PR_RES_PLACE_ORIG", text: "dos Mainhos" },
                      { type: "http://gedcomx.org/Interpreted", labelId: "PR_RES_PLACE", text: "Faial, Santana, Madeira, Portugal", resource: placeUrl, qualifiers: preferred },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
      places: [{ id: "place_1831208" }],
    } as unknown as GedcomX);
    const out = await recordReadTool({ recordId: "6NG4-MVP3" }, LOCAL);
    // The residence is undated, so it keeps what toSimplified gives it.
    expect(out.persons?.[0].facts?.map((f) => [f.place, f.standard_place])).toEqual([
      ["Faial, Santana, Madeira, Portugal", "Faial, Santana, Madeira, Portugal"],
      ["Faial, Santana, Madeira, Portugal", undefined],
    ]);
    expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
  });
});

// ─── Sidecar mode (resultsRef) — no network ────────────────────────────────

describe("record_read names FamilySearch's standards in English for each fact's date", () => {
  const mockedRepIdToStandardPlace = vi.mocked(repIdToStandardPlace);
  const mockedRepIdToStandardPlaceAt = vi.mocked(repIdToStandardPlaceAt);
  const placeUrl = (id: string) => `https://www.familysearch.org/platform/places/description/${id}`;
  const placeField = (asWritten: string, standard: string, placeId: string) => ({
    original: standard,
    description: `#place_${placeId}`,
    fields: [
      {
        type: "http://gedcomx.org/Place",
        values: [
          { type: "http://gedcomx.org/Original", labelId: "EVENT_PLACE_ORIG", text: asWritten },
          { type: "http://gedcomx.org/Interpreted", labelId: "EVENT_PLACE", text: standard, resource: placeUrl(placeId) },
        ],
      },
    ],
  });
  const fact = (type: string, date: { original?: string; formal?: string } | undefined, place?: object) => ({
    type: `http://gedcomx.org/${type}`,
    ...(date ? { date } : {}),
    ...(place ? { place } : {}),
  });
  const onePerson = (...facts: object[]) =>
    ({ persons: [{ id: "p1", principal: true, facts }] }) as unknown as GedcomX;
  const year = (from: number, to = from) => ({ from, to });
  // 6B9K-FXBZ: FamilySearch's standard names come in the record's language.
  const brazilianDeath = {
    persons: [
      {
        id: "p_304762108450",
        principal: true,
        facts: [
          fact("Death", { original: "September 1980", formal: "+1980-09" }, placeField("Bela Vista", "Bela Vista, São Paulo, Brasil", "10979131")),
          fact("Birth", { original: "6 January 1905", formal: "+1905-01-06" }, placeField("Liro, Piaui", "Piauí, Brasil", "5736")),
        ],
      },
    ],
    sourceDescriptions: [
      {
        id: "src_r_180229827330",
        resourceType: "http://gedcomx.org/Record",
        coverage: [
          {
            spatial: { original: "Bela Vista, São Paulo, Brasil", description: placeUrl("10979131") },
            temporal: { original: "23 de setembro de 1980", formal: "+1980-09-23" },
            recordType: "http://gedcomx.org/Death",
          },
        ],
      },
    ],
    places: [{ id: "place_10979131" }, { id: "place_5736" }],
  } as unknown as GedcomX;
  const factPlaces = (out: { persons?: { facts?: { place?: string; standard_place?: string }[] }[] }) =>
    out.persons?.[0].facts?.map((f) => [f.place, f.standard_place]);

  beforeEach(() => {
    mockedRepIdToStandardPlace.mockReset();
    mockedRepIdToStandardPlace.mockResolvedValue(null);
    mockedRepIdToStandardPlaceAt.mockReset();
    mockedRepIdToStandardPlaceAt.mockResolvedValue(null);
  });

  afterEach(() => {
    mockedRepIdToStandardPlace.mockReset();
    mockedRepIdToStandardPlace.mockResolvedValue(null);
    mockedRepIdToStandardPlaceAt.mockReset();
    mockedRepIdToStandardPlaceAt.mockResolvedValue(null);
  });

  it("names each by its place id for FamilySearch's formal date, else gives it what toSimplified gives (6B9K-FXBZ)", async () => {
    const { resolveStandardPlace } = await import("../../src/utils/place-resolver.js");
    mockedRepIdToStandardPlaceAt.mockImplementation(async (id) => (id === "5736" ? "Piauí, Brazil" : null));
    mockOk(brazilianDeath);
    const out = await recordReadTool({ recordId: "6B9K-FXBZ" }, LOCAL);
    expect(mockedRepIdToStandardPlaceAt).toHaveBeenCalledWith("10979131", year(1980), "Bela Vista");
    expect(mockedRepIdToStandardPlaceAt).toHaveBeenCalledWith("5736", year(1905), "Liro, Piaui");
    expect(factPlaces(out)).toEqual([
      ["Bela Vista, São Paulo, Brasil", undefined],
      ["Liro, Piaui", "Piauí, Brazil"],
    ]);
    expect(out.persons?.[0].facts?.[0]).toEqual(toSimplified(brazilianDeath).persons?.[0].facts?.[0]);
    expect(vi.mocked(resolveStandardPlace)).not.toHaveBeenCalled();
  });

  it("gives every fact what toSimplified gives when no name is found (6B9K-FXBZ)", async () => {
    mockOk(brazilianDeath);
    const out = await recordReadTool({ recordId: "6B9K-FXBZ" }, LOCAL);
    expect(factPlaces(out)).toEqual([
      ["Bela Vista, São Paulo, Brasil", undefined],
      ["Piauí, Brasil", undefined],
    ]);
    expect(out.persons?.[0].facts).toEqual(toSimplified(brazilianDeath).persons?.[0].facts);
  });

  it("reads the fact's formal date, not its original (WS89-MGMM's baptism written in Polish)", async () => {
    mockOk(
      onePerson(
        fact("Baptism", { original: "4 sierpnia 1794", formal: "+1794-08-04" }, placeField("Caracas", "Caracas, Distrito Federal, Venezuela", "2241910")),
        fact("Birth", { original: "28 lipca 1794", formal: "+1794-07-28" }),
        fact("Marriage", { original: "1770", formal: "+1770" }),
      ),
    );
    await recordReadTool({ recordId: "WS89-MGMM" }, LOCAL);
    expect(mockedRepIdToStandardPlaceAt.mock.calls).toEqual([["2241910", year(1794), "Caracas"]]);
  });

  it("reads the original as stdDate does when FamilySearch sends no formal date (QK9S-KLJK)", async () => {
    mockOk(onePerson(fact("Marriage", { original: "20 Aug 1922" }, placeField("Ramore, Ontario, Canada", "Ramore, Black River-Matheson Township, Cochrane, Ontario, Canada", "9159962"))));
    await recordReadTool({ recordId: "QK9S-KLJK" }, LOCAL);
    expect(mockedRepIdToStandardPlaceAt).toHaveBeenCalledWith("9159962", year(1922), "Ramore, Ontario, Canada");
  });

  it("reads a before or after date as open on that side (a fact with no formal date)", async () => {
    mockOk(
      onePerson(
        fact("Death", { original: "Bef 1900" }, placeField("Königsberg", "Königsberg, Preußen", "7786039")),
        fact("Burial", { original: "Aft 1850" }, placeField("Königsberg", "Königsberg, Preußen", "7786039")),
      ),
    );
    await recordReadTool({ recordId: "TEST-KOENIGSBERG" }, LOCAL);
    expect(mockedRepIdToStandardPlaceAt.mock.calls).toEqual([
      ["7786039", { from: -Infinity, to: 1900 }, "Königsberg"],
      ["7786039", { from: 1850, to: Infinity }, "Königsberg"],
    ]);
  });

  it("names no fact whose date it cannot read, and looks nothing up for it (65TF-GJMJ's death \"ayer\", QVJ8-W8BD's undated registration)", async () => {
    mockedRepIdToStandardPlaceAt.mockResolvedValue("San Cristóbal, Dominican Republic");
    const body = onePerson(
      fact("Death", { original: "ayer" }, placeField("San Cristóbal", "San Cristóbal, Maimón, Puerto Plata, Puerto Plata, Dominican Republic", "3165")),
      fact("Birth", { original: "1883", formal: "+1883" }),
      fact("BirthRegistration", undefined, placeField("Aguada", "Aguada, Puerto Rico, Estados Unidos de América", "384242")),
    );
    mockOk(body);
    const out = await recordReadTool({ recordId: "65TF-GJMJ" }, LOCAL);
    expect(mockedRepIdToStandardPlaceAt).not.toHaveBeenCalled();
    expect(out.persons?.[0].facts).toEqual(toSimplified(body).persons?.[0].facts);
  });

  it("names two facts at one place in different eras each for its own date (Olne 1790 and 1874)", async () => {
    mockedRepIdToStandardPlaceAt.mockImplementation(async (id, years) =>
      id !== "418460" ? null : years.to <= 1795 ? "Olne, Prince-Bishopric of Liège, Holy Roman Empire" : "Olne, Liège, Belgium",
    );
    mockOk(
      onePerson(
        fact("Baptism", { original: "1790", formal: "+1790" }, placeField("Olne", "Olne, Liège, Belgique", "418460")),
        fact("Death", { original: "3 Apr 1874", formal: "+1874-04-03" }, placeField("Olne", "Olne, Liège, Belgique", "418460")),
      ),
    );
    const out = await recordReadTool({ recordId: "6J8F-6678" }, LOCAL);
    expect(factPlaces(out)).toEqual([
      ["Olne", "Olne, Prince-Bishopric of Liège, Holy Roman Empire"],
      ["Olne", "Olne, Liège, Belgium"],
    ]);
  });

  it("names two facts at one place and date each for its own place text (Bela Vista and Echaporã in 1980)", async () => {
    mockedRepIdToStandardPlaceAt.mockImplementation(async (_id, _years, text) =>
      text === "Bela Vista" ? null : "Echaporã, São Paulo, Brazil",
    );
    mockOk(
      onePerson(
        fact("Death", { formal: "+1980-09" }, placeField("Bela Vista", "Bela Vista, São Paulo, Brasil", "10979131")),
        fact("Burial", { formal: "+1980-09" }, placeField("Echaporã", "Bela Vista, São Paulo, Brasil", "10979131")),
      ),
    );
    const out = await recordReadTool({ recordId: "6B9K-FXBZ" }, LOCAL);
    expect(factPlaces(out)).toEqual([
      ["Bela Vista, São Paulo, Brasil", undefined],
      ["Echaporã", "Echaporã, São Paulo, Brazil"],
    ]);
  });

  it("drops a name that contradicts the fact's place as written (an 1820 Olne record written as Belgium)", async () => {
    // Olne was in the Netherlands 1815-1830. The old research writer refuses a
    // standard_place naming another country than its place text, and
    // the old extraction writer then refuses the whole record.
    mockedRepIdToStandardPlaceAt.mockResolvedValue("Olne, Liège, Netherlands");
    mockOk(onePerson(fact("Death", { original: "1820", formal: "+1820" }, placeField("Olne, Liège, Belgique", "Olne, Liège", "418460"))));
    const out = await recordReadTool({ recordId: "TEST-OLNE" }, LOCAL);
    expect(mockedRepIdToStandardPlaceAt).toHaveBeenCalledWith("418460", year(1820), "Olne, Liège, Belgique");
    expect(factPlaces(out)).toEqual([["Olne, Liège", undefined]]);
  });

  it("keeps a name that only FamilySearch's own text contradicts, since the fact's place is the record's", async () => {
    mockedRepIdToStandardPlaceAt.mockResolvedValue("Olne, Liège, Netherlands");
    mockOk(onePerson(fact("Death", { original: "1820", formal: "+1820" }, placeField("Olne", "Olne, Liège, Belgique", "418460"))));
    const out = await recordReadTool({ recordId: "TEST-OLNE" }, LOCAL);
    expect(factPlaces(out)).toEqual([["Olne", "Olne, Liège, Netherlands"]]);
  });

  it("drops a name in another state or province than the one the fact's text ends with (X7N1-CP7N's St Leonard, Quebec)", async () => {
    // FamilySearch gave the 1921 census the parish of St. Leonard in Madawaska,
    // New Brunswick. The second fact is constructed: the same choice for a text
    // that ends in New Brunswick keeps it.
    mockedRepIdToStandardPlaceAt.mockResolvedValue("Saint Leonard, St. Leonard, Madawaska, New Brunswick, Canada");
    const fsText = "Saint Leonard, St. Leonard, Madawaska, Nouveau-Brunswick, Canada";
    mockOk(
      onePerson(
        fact("Census", { original: "1921", formal: "+1921" }, placeField("St Leonard, St Leonard, Quebec", fsText, "9156951")),
        fact("Census", { original: "1921", formal: "+1921" }, placeField("St Leonard, New Brunswick", fsText, "9156951")),
      ),
    );
    const out = await recordReadTool({ recordId: "X7N1-CP7N" }, LOCAL);
    expect(factPlaces(out)).toEqual([
      [fsText, undefined],
      ["St Leonard, New Brunswick", "Saint Leonard, St. Leonard, Madawaska, New Brunswick, Canada"],
    ]);
  });

  it("names every coverage place by its id's own name, whatever its dates: the volume, not the event (6J8F-6678)", async () => {
    mockedRepIdToStandardPlaceAt.mockResolvedValue("Olne, Liège, Belgium");
    mockedRepIdToStandardPlace.mockImplementation(async (id) =>
      id === "418460" ? "Olne, Prince-Bishopric of Liège, Holy Roman Empire" : id === "65" ? "Dominican Republic" : null,
    );
    mockOk({
      persons: [{ id: "p1", principal: true }],
      sourceDescriptions: [
        {
          id: "src_r_176388631086",
          resourceType: "http://gedcomx.org/Record",
          coverage: [{ spatial: { original: "Olne, Liège, Belgique", description: placeUrl("418460") }, temporal: { original: "3 Apr 1874", formal: "+1874-04-03" } }],
        },
        {
          id: "sd_da1",
          resourceType: "http://gedcomx.org/DigitalArtifact",
          coverage: [{ spatial: { original: "title:Belgium, Liège, Olne", description: placeUrl("418460") }, temporal: { original: "1871-1882", formal: "+1871-01-01T00:00:00Z/+1882-12-31T23:59:59Z" } }],
        },
        {
          id: "sd_c_1",
          resourceType: "http://gedcomx.org/Collection",
          coverage: [{ spatial: { original: "Dominican Republic", description: placeUrl("65") } }],
        },
        {
          id: "sd_c_2",
          resourceType: "http://gedcomx.org/Collection",
          coverage: [{ spatial: { description: placeUrl("77") }, temporal: { original: "en el siglo XIX" } }],
        },
      ],
    } as unknown as GedcomX);
    const out = await recordReadTool({ recordId: "6J8F-6678" }, LOCAL);
    expect(out.sources?.map((s) => s.coverage?.standard_place)).toEqual([
      "Olne, Prince-Bishopric of Liège, Holy Roman Empire",
      "Olne, Prince-Bishopric of Liège, Holy Roman Empire",
      "Dominican Republic",
      undefined,
    ]);
    expect(mockedRepIdToStandardPlaceAt).not.toHaveBeenCalled();
    expect(mockedRepIdToStandardPlace.mock.calls).toEqual([["418460"], ["418460"], ["65"], ["77"]]);
  });

  it("names only a coverage place whose reference resolves to a place description (X1SW-6LB's Finland collection, X7S5-8J2Z's Florence)", async () => {
    // Read as a representation id, Finland's authorities place id 1927095 is
    // Mingary, South Australia, and Florence's 1942949 a village in Myanmar.
    mockedRepIdToStandardPlace.mockImplementation(async (id) => `Place ${id}`);
    const covering = (id: string, description: string) => ({
      id,
      resourceType: "http://gedcomx.org/Collection",
      coverage: [{ spatial: { description } }],
    });
    mockOk({
      persons: [{ id: "p1", principal: true }],
      sourceDescriptions: [
        covering("sd_c_1778464", "#place_1927095"),
        covering("src_r_563438096", "#place_436389"),
        covering("sd_c_2", "#place_7344713"),
        covering("sd_c_3", placeUrl("422758")),
        covering("sd_c_4", "https://api.familysearch.org/authorities/v1/place/1927095"),
        covering("sd_c_5", "#place_1927178-1930189-1942949"),
        covering("sd_c_6", "#12345"),
        covering("sd_c_7", "#place_8"),
        covering("sd_c_8", "#place_1927096"),
      ],
      places: [
        { place: { resource: placeUrl("436389"), resourceId: "place_436389" } },
        { id: "place_1927095", identifiers: { "http://gedcomx.org/Primary": ["https://api.familysearch.org/authorities/v1/place/1927095"] } },
        { id: "place_7344713", identifiers: { "http://gedcomx.org/Primary": [placeUrl("7344713")] } },
        {
          id: "place_1927178-1930189-1942949",
          identifiers: { "http://gedcomx.org/Primary": ["https://api.familysearch.org/authorities/v1/place/1942949?context=1927178-1930189"] },
        },
        { id: "place_8", identifiers: { "http://gedcomx.org/Primary": [placeUrl("9")] } },
        // Constructed: an entry whose own identifier is an authorities place is
        // not named for a place description it also references.
        {
          id: "place_1927096",
          identifiers: { "http://gedcomx.org/Primary": ["https://api.familysearch.org/authorities/v1/place/1927096"] },
          place: { resource: placeUrl("1927096"), resourceId: "place_1927096" },
        },
      ],
    } as unknown as GedcomX);
    const out = await recordReadTool({ recordId: "X1SW-6LB" }, LOCAL);
    // The converter keeps no rep id from a local reference to an authorities
    // place (`authorityPlaceRefs`), so those three carry none to name.
    expect(out.sources?.map((s) => [s.coverage?.place_rep_id, s.coverage?.standard_place])).toEqual([
      [undefined, undefined],
      ["436389", "Place 436389"],
      ["7344713", "Place 7344713"],
      ["422758", "Place 422758"],
      ["1927095", undefined],
      [undefined, undefined],
      ["12345", undefined],
      ["8", undefined],
      [undefined, undefined],
    ]);
    expect(mockedRepIdToStandardPlace.mock.calls).toEqual([["436389"], ["7344713"], ["422758"]]);
  });

  it("returns exactly recordReadDocument's document, plus imageArk/viewerUrl", async () => {
    mockOk(brazilianDeath);
    const { imageArk: _imageArk, viewerUrl: _viewerUrl, ...out } = await recordReadTool({ recordId: "6B9K-FXBZ" }, LOCAL);
    expect(out).toEqual(await recordReadDocument(brazilianDeath));
  });

  it("names only a fact FamilySearch gave a place id, never from its record's same-text facts (SGTQ-PZV's 1851 census)", async () => {
    const camberwell = "Camberwell, Surrey, England, United Kingdom";
    mockedRepIdToStandardPlaceAt.mockImplementation(async (id) => (id === "2979603" ? camberwell : null));
    const census = { original: "1851", formal: "+1851" };
    const unplaced = {
      original: "Camberwell, Surrey, England",
      fields: [
        {
          type: "http://gedcomx.org/Place",
          values: [{ type: "http://gedcomx.org/Original", labelId: "PR_RES_PLACE_ORIG", text: "Camberwell, Surrey, England" }],
        },
      ],
    };
    const body = {
      persons: [
        { id: "p0", facts: [fact("Census", census, placeField("Camberwell, Surrey, England", camberwell, "2979603"))] },
        { id: "p1", facts: [fact("Census", census, unplaced)] },
      ],
    } as unknown as GedcomX;
    const out = await recordReadDocument(body);
    expect(out.persons?.map((p) => p.facts?.map((f) => [f.place, f.standard_place]))).toEqual([
      [["Camberwell, Surrey, England", camberwell]],
      [["Camberwell, Surrey, England", undefined]],
    ]);
    expect(mockedRepIdToStandardPlaceAt.mock.calls).toEqual([["2979603", year(1851), "Camberwell, Surrey, England"]]);
  });

  it("leaves a census's relationship column to FamilySearch's own place text, not the English name (VB5N-657's 1871 Scotland, X975-557's 1920 Puerto Rico)", async () => {
    const english: Record<string, string> = {
      "10588866": "Killin, Perthshire, Scotland, United Kingdom",
      "384332": "Hormigueros, Puerto Rico",
    };
    mockedRepIdToStandardPlaceAt.mockImplementation(async (id) => english[id] ?? null);
    const household = (date: string, place: object, relations: string[]) =>
      ({
        persons: relations.map((relation, i) => ({
          id: `p${i}`,
          gender: { type: `http://gedcomx.org/${i === 0 ? "Male" : "Female"}` },
          fields: [
            {
              values: [
                { labelId: "FS_SORT_KEY", text: `k_00${i}` },
                { labelId: "SOURCE_HOUSEHOLD_ID_ORIG", text: "1" },
                ...(relation ? [{ labelId: "PR_RELATIONSHIP_TO_HEAD", text: relation }] : []),
              ],
            },
          ],
          facts: [fact("Census", { original: date, formal: `+${date}` }, place)],
        })),
      }) as unknown as GedcomX;
    const decide = async (body: GedcomX) => {
      const doc = await recordReadDocument(body);
      const indexFields = recordIndexFields(body);
      const out = extractRecord(
        { recordId: "TEST-CENSUS", gedcomx: doc, ...(indexFields ? { indexFields } : {}) },
        { logEntryId: "log_001", questionIds: [] },
      );
      const census = doc.persons![0].facts![0];
      return { place: census.place, standard: census.standard_place, stated: out.censusStatesRelationships, notes: out.notes, out };
    };
    // Scotland is not in the table: FamilySearch's text decides nothing, the English name would read as England and Wales.
    const kenmore = "Kenmore, Killin, Perthshire, Scotland";
    const scotland = await decide(
      household("1871", { ...placeField(kenmore, "Killin, Perthshire, Scotland, United Kingdom", "10588866"), original: kenmore }, ["", ""]),
    );
    expect([scotland.place, scotland.standard, scotland.stated]).toEqual([
      kenmore,
      "Killin, Perthshire, Scotland, United Kingdom",
      false,
    ]);
    expect(scotland.notes.join("\n")).toContain(`place "${kenmore}"`);
    // The place read is the census fact's own persona's, though another persona sorts first.
    const unplacedFirst = household("1871", { ...placeField(kenmore, "Killin, Perthshire, Scotland, United Kingdom", "10588866"), original: kenmore }, ["", ""]);
    unplacedFirst.persons![0].facts = [fact("Birth", { original: "1840" }) as never];
    expect((await decide(unplacedFirst)).stated).toBe(false);
    // Puerto Rico in 1920: FamilySearch's text names the United States, the English name does not.
    const puertoRico = await decide(
      household("1920", placeField("Puerto Rico, Hormigueros", "Hormigueros, Puerto Rico, United States", "384332"), ["Head", "Wife"]),
    );
    expect([puertoRico.place, puertoRico.standard, puertoRico.stated]).toEqual([
      "Puerto Rico, Hormigueros",
      "Hormigueros, Puerto Rico",
      true,
    ]);
    expect(new Set(puertoRico.out.assertions.map((a) => a.record_role))).toEqual(new Set(["head_of_household", "wife"]));
    // The first census fact decides, as on main: one with no place decides nothing,
    // though a later persona's census place would name the United States.
    const placelessFirst = household("1920", placeField("Puerto Rico, Hormigueros", "Hormigueros, Puerto Rico, United States", "384332"), ["Head", "Wife"]);
    placelessFirst.persons![0].facts = [fact("Census", { original: "1920", formal: "+1920" }) as never];
    const placeless = await decide(placelessFirst);
    expect(placeless.stated).toBe(false);
    expect(placeless.notes.join("\n")).toContain("place null, year 1920");
  });

  describe("with the Places API answering as it did on 2026-10-26", () => {
    // Live answers (Accept-Language: en; types looked up 2026-10-29): place
    // 6283855 is Bela Vista 1938-1944 and Echaporã from 1944; place 1959431 is
    // Olne, Belgium from 1830.
    const reps: Record<string, { type: string; fullName: string; placeId: string; dateRange?: string }> = {
      "11261236": { type: "District", fullName: "Catequese, Campos Novos, São Paulo, Brazil", placeId: "6283855", dateRange: "+1928/+1937" },
      "11818622": { type: "Civil Registration District", fullName: "Bela Vista, Campos Novos, São Paulo, Brazil", placeId: "6283855", dateRange: "+1937/+1938" },
      "10979131": { type: "Municipality", fullName: "Bela Vista, São Paulo, Brazil", placeId: "6283855", dateRange: "+1938/+1944" },
      "3052592": { type: "Municipality", fullName: "Echaporã, São Paulo, Brazil", placeId: "6283855", dateRange: "+1944/" },
      "5736": { type: "State", fullName: "Piauí, Brazil", placeId: "1929896", dateRange: "+1889/" },
      "418460": { type: "Municipality", fullName: "Olne, Prince-Bishopric of Liège, Holy Roman Empire", placeId: "1959431", dateRange: "/+1795" },
      "12441859": { type: "Municipality", fullName: "Olne, L'Ourthe, France", placeId: "1959431", dateRange: "+1795/+1815" },
      "12441860": { type: "Municipality", fullName: "Olne, Liège, Netherlands", placeId: "1959431", dateRange: "+1815/+1830" },
      "12441861": { type: "Municipality", fullName: "Olne, Liège, Belgium", placeId: "1959431", dateRange: "+1830/" },
      "10579232": { type: "Town", fullName: "Aberayron, Cardiganshire, Wales, United Kingdom", placeId: "6256682", dateRange: "+1801/" },
      "3040252": { type: "Poor Law Union", fullName: "Aberayron, Cardiganshire, Wales", placeId: "6256682", dateRange: "/+1801" },
    };
    const placeReps: Record<string, string[]> = {
      "6283855": ["3052592", "10979131", "11818622", "11261236"],
      "1929896": ["5736"],
      "1959431": ["12441861", "12441860", "12441859", "418460"],
      "6256682": ["10579232", "3040252"],
    };

    beforeEach(async () => {
      const actual = await vi.importActual<typeof import("../../src/utils/place-resolver.js")>(
        "../../src/utils/place-resolver.js",
      );
      actual.__clearPlaceResolverCachesForTests();
      mockedRepIdToStandardPlace.mockImplementation(actual.repIdToStandardPlace);
      mockedRepIdToStandardPlaceAt.mockImplementation(actual.repIdToStandardPlaceAt);
      vi.mocked(getPlaceById).mockImplementation(async (id: string) => {
        const rep = reps[id];
        return rep
          ? ({ placeRepId: id, name: rep.fullName.split(",")[0], ...rep } as Awaited<ReturnType<typeof getPlaceById>>)
          : null;
      });
      // Each representation's names in the listing are its own name.
      vi.mocked(getPlaceReps).mockImplementation(async (pid: string) =>
        (placeReps[pid] ?? []).map((id) => ({
          placeRepId: id,
          fullName: reps[id].fullName,
          dateRange: reps[id].dateRange,
          names: [reps[id].fullName.split(",")[0]],
        })),
      );
    });

    afterEach(() => {
      vi.mocked(getPlaceById).mockReset();
      vi.mocked(getPlaceReps).mockReset();
    });

    it("keeps no standard where the place was renamed since the name the record wrote, and names its coverage by the id's own name (6B9K-FXBZ)", async () => {
      mockOk(brazilianDeath);
      const out = await recordReadTool({ recordId: "6B9K-FXBZ" }, LOCAL);
      expect(factPlaces(out)).toEqual([
        ["Bela Vista, São Paulo, Brasil", undefined],
        ["Liro, Piaui", "Piauí, Brazil"],
      ]);
      expect(out.sources?.[0].coverage?.standard_place).toBe("Bela Vista, São Paulo, Brazil");
    });

    it("keeps no standard where the record's own text names none of the place's names (Q2W9-1GVF's census, given the town of Aberayron)", async () => {
      const census = (written?: string) =>
        fact("Census", { original: "1881", formal: "+1881" }, {
          ...(written !== undefined ? { original: written } : {}),
          description: "#place_10579232",
          fields: [
            { type: "http://gedcomx.org/District", values: [{ type: "http://gedcomx.org/Original", labelId: "EVENT_DISTRICT_ORIG", text: "Aberayron" }] },
            {
              type: "http://gedcomx.org/Place",
              values: [
                ...(written !== undefined ? [{ type: "http://gedcomx.org/Original", labelId: "EVENT_PLACE_ORIG", text: written }] : []),
                { type: "http://gedcomx.org/Interpreted", labelId: "EVENT_PLACE", text: "Aberayron, Cardiganshire, Wales, United Kingdom", resource: placeUrl("10579232") },
              ],
            },
          ],
        });
      const body = onePerson(census("Llanbadarn-Tref-Eglwys, Cardiganshire, Wales"), census("Aberayron, Cardiganshire, Wales"), census());
      mockOk(body);
      const out = await recordReadTool({ recordId: "Q2W9-1GVF" }, LOCAL);
      expect(out.persons?.[0].facts?.map((f) => [f.place, f.standard_place])).toEqual([
        ["Llanbadarn-Tref-Eglwys, Cardiganshire, Wales", undefined],
        ["Aberayron, Cardiganshire, Wales", "Aberayron, Cardiganshire, Wales, United Kingdom"],
        // A fact with no place text of its own names none either.
        [undefined, undefined],
      ]);
    });

    it("names a fact for its date and its coverages by the id's own name (6J8F-6678)", async () => {
      mockOk({
        persons: [
          {
            id: "p_296982812853",
            principal: true,
            facts: [fact("DeathRegistration", { original: "3 Apr 1874", formal: "+1874-04-03" }, placeField("Olne, Liège, Belgique", "Olne, Liège, Belgique", "418460"))],
          },
        ],
        sourceDescriptions: [
          {
            id: "src_r_176388631086",
            resourceType: "http://gedcomx.org/Record",
            coverage: [{ spatial: { original: "Olne, Liège, Belgique", description: placeUrl("418460") }, temporal: { original: "3 Apr 1874", formal: "+1874-04-03" } }],
          },
          {
            id: "sd_da1",
            resourceType: "http://gedcomx.org/DigitalArtifact",
            coverage: [{ spatial: { original: "title:Belgium, Liège, Olne", description: placeUrl("418460") }, temporal: { original: "1871-1882", formal: "+1871-01-01T00:00:00Z/+1882-12-31T23:59:59Z" } }],
          },
        ],
      } as unknown as GedcomX);
      const out = await recordReadTool({ recordId: "6J8F-6678" }, LOCAL);
      expect(out.persons?.[0].facts?.[0].standard_place).toBe("Olne, Liège, Belgium");
      expect(out.sources?.map((s) => s.coverage?.standard_place)).toEqual([
        "Olne, Prince-Bishopric of Liège, Holy Roman Empire",
        "Olne, Prince-Bishopric of Liège, Holy Roman Empire",
      ]);
    });
  });
});

describe("#2367 resolveCoveragePlaces", () => {
  const mockedRepIdToStandardPlace = vi.mocked(repIdToStandardPlace);

  const recordWithCoverage: GedcomX = {
    persons: [
      {
        id: "P1",
        principal: true,
        gender: { type: "http://gedcomx.org/Male" },
        names: [{ nameForms: [{ fullText: "John Smith" }] }],
      },
    ],
    sourceDescriptions: [
      {
        id: "SD1",
        resourceType: "http://gedcomx.org/DigitalArtifact",
        titles: [{ value: "Alabama Deaths" }],
        coverage: [
          {
            spatial: { description: "https://www.familysearch.org/platform/places/description/12345" },
            temporal: { original: "1850/1860", formal: "+1850/+1860" },
            recordType: "http://gedcomx.org/Census",
          },
        ],
      },
    ],
  };

  beforeEach(() => {
    mockedRepIdToStandardPlace.mockReset();
    mockedRepIdToStandardPlace.mockResolvedValue(null);
  });

  it("resolves coverage place_rep_id to standard_place via repIdToStandardPlace", async () => {
    mockedRepIdToStandardPlace.mockResolvedValueOnce("Talladega, Alabama, United States");
    mockOk(recordWithCoverage);
    const out = await recordReadTool({ recordId: "P1" }, LOCAL);
    expect(mockedRepIdToStandardPlace).toHaveBeenCalledWith("12345");
    const sd = out.sources?.find((s: any) => s.coverage);
    expect(sd?.coverage?.standard_place).toBe("Talladega, Alabama, United States");
  });

  it("leaves standard_place absent when repIdToStandardPlace returns null", async () => {
    mockedRepIdToStandardPlace.mockResolvedValueOnce(null);
    mockOk(recordWithCoverage);
    const out = await recordReadTool({ recordId: "P1" }, LOCAL);
    const sd = out.sources?.find((s: any) => s.coverage);
    expect(sd?.coverage?.standard_place).toBeUndefined();
  });
});

// ─── extractImageArk unit tests ──────────────────────────────────────────

describe("findRequestedPersona", () => {
  const doc = { persons: [{ id: "p1", ark: "ark:/61903/1:1:M8GR-TJY" }] };
  it("finds a persona by its 1:1: ARK or bare id", () => {
    expect(findRequestedPersona(doc, "ark:/61903/1:1:M8GR-TJY")?.id).toBe("p1");
    expect(findRequestedPersona(doc, "M8GR-TJY")?.id).toBe("p1");
  });
  it("finds none for a 1:2: record ARK sharing the suffix (#2061, #5332)", () => {
    expect(findRequestedPersona(doc, "ark:/61903/1:2:M8GR-TJY")).toBeUndefined();
    expect(findRequestedPersona(doc, "https://www.familysearch.org/ark:/61903/1:2:M8GR-TJY")).toBeUndefined();
  });
});

describe("extractImageArk", () => {
  it("returns the ark from a DigitalArtifact source with a 3:1: url", () => {
    expect(
      extractImageArk({
        sources: [
          {
            id: "sd_da1",
            resource_type: "DigitalArtifact",
            url: "https://www.familysearch.org/ark:/61903/3:1:9Q97-YSRZ-GWP",
          },
        ],
      }),
    ).toBe("ark:/61903/3:1:9Q97-YSRZ-GWP");
  });

  it("returns the ark from a DigitalArtifact source with a 3:2: url", () => {
    expect(
      extractImageArk({
        sources: [
          {
            id: "sd_da1",
            resource_type: "DigitalArtifact",
            url: "https://www.familysearch.org/ark:/61903/3:2:77TJ-PXCN",
          },
        ],
      }),
    ).toBe("ark:/61903/3:2:77TJ-PXCN");
  });

  it("returns undefined when no sources are present", () => {
    expect(extractImageArk({})).toBeUndefined();
    expect(extractImageArk({ sources: [] })).toBeUndefined();
  });

  it("returns undefined when no DigitalArtifact source exists", () => {
    expect(
      extractImageArk({
        sources: [
          { id: "sd_c_1", resource_type: "Collection", url: "https://example.com" },
          { id: "src_r_1", title: "Record", url: "https://example.com/1:2:X" },
        ],
      }),
    ).toBeUndefined();
  });

  it("returns undefined when the DigitalArtifact source has no url", () => {
    expect(
      extractImageArk({
        sources: [{ id: "sd_da1", resource_type: "DigitalArtifact" }],
      }),
    ).toBeUndefined();
  });

  // The shape record_search ACTUALLY stages. `simplifySourceDescription`
  // (gedcomx-convert.ts) sets `resource_type` only when the upstream carries
  // `resourceType`, and a search-response source description does not — every
  // sd_da1 in eval/runlogs/e2e/pedro-chaves-spouse and in
  // the old-server tag's eval/fixtures/mcp/record-search-whitfield-1850-household.json is bare
  // `{ id, url }`. All 8 record_read calls in that run went through the
  // sidecar, so requiring the label dropped the ark on the one path the
  // motivating failure used.
  it("returns the ark when the source carries NO resource_type (the staged sidecar shape)", () => {
    expect(
      extractImageArk({
        sources: [
          {
            id: "sd_da1",
            url: "https://www.familysearch.org/ark:/61903/3:1:9Q97-YSRZ-GWP",
          },
        ],
      }),
    ).toBe("ark:/61903/3:1:9Q97-YSRZ-GWP");
  });

  // FamilySearch's own vocabulary variant. `replace(/.*\//, "")` leaves the
  // fragment on, so an exact !== "DigitalArtifact" test dropped it. Seen in a
  // FamilySearch collection-detail response (the retired collection_read fixture).
  it("returns the ark for the DigitalArtifact#FamilySearch vocabulary variant", () => {
    expect(
      extractImageArk({
        sources: [
          {
            id: "sd_da1",
            resource_type: "DigitalArtifact#FamilySearch",
            url: "https://www.familysearch.org/ark:/61903/3:1:9Q97-YSRZ-GWP",
          },
        ],
      }),
    ).toBe("ark:/61903/3:1:9Q97-YSRZ-GWP");
  });

  // The other direction: dropping the label requirement must not start
  // returning arks off a source that is explicitly something else.
  it("still skips a source whose resource_type names a different type", () => {
    expect(
      extractImageArk({
        sources: [
          {
            id: "sd_r_1",
            resource_type: "Record",
            url: "https://www.familysearch.org/ark:/61903/3:1:9Q97-YSRZ-GWP",
          },
        ],
      }),
    ).toBeUndefined();
  });

  // 22 of the 538 document-image source urls in the corpus carry a context
  // param (mostly cc=). toArk() strips the query, and a waypoint ark that
  // loses its context can resolve to a NEIGHBOURING page with no error — the
  // agent then OCRs the wrong scan. image_read accepts the
  // full URL and already falls back to the bare ark.
  it("preserves i=/cc=/groupId= context params from the source url", () => {
    expect(
      extractImageArk({
        sources: [
          {
            id: "sd_da1",
            url: "https://familysearch.org/ark:/61903/3:1:3QS7-89G8-388L?cc=1473014&lang=en",
          },
        ],
      }),
    ).toBe("ark:/61903/3:1:3QS7-89G8-388L?cc=1473014");
  });

  it("returns a bare ark when the source url carries no context params", () => {
    expect(
      extractImageArk({
        sources: [
          {
            id: "sd_da1",
            url: "https://familysearch.org/ark:/61903/3:1:3QS7-89G8-388L?lang=en",
          },
        ],
      }),
    ).toBe("ark:/61903/3:1:3QS7-89G8-388L");
  });

  // A household spanning two scans. The corpus carries sd_da2 (55), sd_da3
  // (26), sd_da4 and one sd_da8, so "several page images on one record" is
  // real, not hypothetical. Document-order "first" hands a co-resident on
  // page 2 the ark for page 1 — and nothing errors, so the agent OCRs a scan
  // its person is not on.
  const TWO_PAGE_HOUSEHOLD = {
    persons: [
      { id: "PAGE1-PERSON", sources: [{ ref: "sd_da1" }] },
      { id: "PAGE2-PERSON", sources: [{ ref: "sd_da2" }] },
    ],
    sources: [
      {
        id: "sd_da1",
        resource_type: "DigitalArtifact",
        url: "https://www.familysearch.org/ark:/61903/3:1:PAGE-ONE",
      },
      {
        id: "sd_da2",
        resource_type: "DigitalArtifact",
        url: "https://www.familysearch.org/ark:/61903/3:1:PAGE-TWO",
      },
    ],
  };

  it("returns the page the REQUESTED persona is on, not document-order first", () => {
    expect(extractImageArk(TWO_PAGE_HOUSEHOLD, "PAGE2-PERSON")).toBe(
      "ark:/61903/3:1:PAGE-TWO",
    );
    expect(extractImageArk(TWO_PAGE_HOUSEHOLD, "PAGE1-PERSON")).toBe(
      "ark:/61903/3:1:PAGE-ONE",
    );
  });

  it("matches the persona by ARK as well as by bare id", () => {
    expect(
      extractImageArk(TWO_PAGE_HOUSEHOLD, "ark:/61903/1:1:PAGE2-PERSON"),
    ).toBe("ark:/61903/3:1:PAGE-TWO");
  });

  it("falls back to document order when the persona has no source refs", () => {
    expect(extractImageArk(TWO_PAGE_HOUSEHOLD, "NOT-IN-THIS-RECORD")).toBe(
      "ark:/61903/3:1:PAGE-ONE",
    );
    expect(extractImageArk(TWO_PAGE_HOUSEHOLD)).toBe("ark:/61903/3:1:PAGE-ONE");
  });

  // A persona ref pointing at a NON-image source must not short-circuit the
  // search and return nothing.
  it("skips a persona ref that names a non-image source and keeps looking", () => {
    expect(
      extractImageArk(
        {
          persons: [
            { id: "P1", sources: [{ ref: "sd_r_1" }, { ref: "sd_da1" }] },
          ],
          sources: [
            {
              id: "sd_r_1",
              resource_type: "Record",
              url: "https://www.familysearch.org/ark:/61903/1:2:SOME-RECORD",
            },
            {
              id: "sd_da1",
              resource_type: "DigitalArtifact",
              url: "https://www.familysearch.org/ark:/61903/3:1:REAL-PAGE",
            },
          ],
        },
        "P1",
      ),
    ).toBe("ark:/61903/3:1:REAL-PAGE");
  });

  it("skips a DigitalArtifact whose url is not a 3:1:/3:2: ark", () => {
    expect(
      extractImageArk({
        sources: [
          {
            id: "sd_da1",
            resource_type: "DigitalArtifact",
            url: "https://www.familysearch.org/ark:/61903/1:2:HSJG-CLNF",
          },
        ],
      }),
    ).toBeUndefined();
  });

  it("returns the first matching ark when multiple DigitalArtifact sources exist", () => {
    expect(
      extractImageArk({
        sources: [
          {
            id: "sd_da1",
            resource_type: "DigitalArtifact",
            url: "https://www.familysearch.org/ark:/61903/3:1:AAAA-BBBB",
          },
          {
            id: "sd_da2",
            resource_type: "DigitalArtifact",
            url: "https://www.familysearch.org/ark:/61903/3:1:CCCC-DDDD",
          },
        ],
      }),
    ).toBe("ark:/61903/3:1:AAAA-BBBB");
  });
});

// ─── imageArk integration (live path) ────────────────────────────────────

const RECORD_WITH_IMAGE_SOURCE: GedcomX = {
  persons: [
    {
      id: "P1",
      gender: { type: "http://gedcomx.org/Male" },
      names: [{ nameForms: [{ fullText: "Pedro Chaves" }] }],
    },
  ],
  sourceDescriptions: [
    {
      id: "src_r_1",
      titles: [{ value: "Buenos Aires Church Records" }],
      about: "https://www.familysearch.org/ark:/61903/1:2:QJRM-GV8V",
    },
    {
      id: "sd_da1",
      resourceType: "http://gedcomx.org/DigitalArtifact",
      about: "https://www.familysearch.org/ark:/61903/3:1:9Q97-YSRZ-GWP",
    },
  ],
};

describe("recordReadTool — imageArk field", () => {

  it("surfaces imageArk and viewerUrl when the record has a DigitalArtifact source", async () => {
    mockOk(RECORD_WITH_IMAGE_SOURCE);
    const result = await recordReadTool({ recordId: "P1" }, LOCAL);
    expect(result.imageArk).toBe("ark:/61903/3:1:9Q97-YSRZ-GWP");
    expect(result.viewerUrl).toBe(
      "https://www.familysearch.org/ark:/61903/3:1:9Q97-YSRZ-GWP"
    );
  });

  // #5332: a 1:2: read names no persona. A persona whose id equals the 1:2:
  // suffix must not choose the page: the image comes from document order.
  // A recapi body as FamilySearch sends it: persona ids are `p_<n>`, and the
  // 1:1: ARK sits in each persona's Persistent identifier. Persona p_2's ARK
  // shares its suffix with the 1:2: record ARK (#2061's collision).
  const PERSIST = "http://gedcomx.org/Persistent";
  const COLLIDING_BODY = {
    persons: [
      {
        id: "p_1",
        principal: true,
        identifiers: { [PERSIST]: ["https://www.familysearch.org/ark:/61903/1:1:AAAA-111"] },
        names: [{ nameForms: [{ fullText: "Anna Head" }] }],
        sources: [{ description: "#sd_da1" }],
      },
      {
        id: "p_2",
        identifiers: { [PERSIST]: ["https://www.familysearch.org/ark:/61903/1:1:M8GR-TJY"] },
        names: [{ nameForms: [{ fullText: "Bert Lodger" }] }],
        sources: [{ description: "#sd_da2" }],
      },
    ],
    sourceDescriptions: [
      { id: "sd_r", about: "https://www.familysearch.org/ark:/61903/1:2:M8GR-TJY", resourceType: "http://gedcomx.org/Record", citations: [{ value: "Entry for Anna Head and Bert Lodger, 1880." }] },
      { id: "sd_p2", about: "https://www.familysearch.org/ark:/61903/1:1:M8GR-TJY", resourceType: "http://gedcomx.org/Person", citations: [{ value: "Bert Lodger in entry for Anna Head, 1880." }] },
      { id: "sd_da1", about: "https://www.familysearch.org/ark:/61903/3:1:AAAA-BBBB-CCC", resourceType: "http://gedcomx.org/DigitalArtifact" },
      { id: "sd_da2", about: "https://www.familysearch.org/ark:/61903/3:1:DDDD-EEEE-FFF", resourceType: "http://gedcomx.org/DigitalArtifact" },
    ],
  } as unknown as GedcomX;

  it("takes a 1:2: read's imageArk in document order, not from a persona sharing its suffix", async () => {
    mockOk(structuredClone(COLLIDING_BODY));
    const asRecord = await recordReadTool({ recordId: "ark:/61903/1:2:M8GR-TJY" }, LOCAL);
    expect(asRecord.imageArk).toBe("ark:/61903/3:1:AAAA-BBBB-CCC");
    // Control: the same body read as that persona takes its own page.
    mockOk(structuredClone(COLLIDING_BODY));
    const asPersona = await recordReadTool({ recordId: "ark:/61903/1:1:M8GR-TJY" }, LOCAL);
    expect(asPersona.imageArk).toBe("ark:/61903/3:1:DDDD-EEEE-FFF");
  });

  // Through the tool's own entry point, where the raw typed id reaches the
  // compactor: a 1:2: read cites the Record source, not the colliding persona's.
  it("cites the record, not a persona sharing its suffix, on a 1:2: MCP read", async () => {
    mockOk(structuredClone(COLLIDING_BODY));
    const asRecord = (await recordReadMcpTool({ recordId: "ark:/61903/1:2:M8GR-TJY" }, LOCAL)) as Record<string, unknown>;
    expect(asRecord.citation).toBe("Entry for Anna Head and Bert Lodger, 1880.");
    expect(asRecord.imageArk).toBe("ark:/61903/3:1:AAAA-BBBB-CCC");
    mockOk(structuredClone(COLLIDING_BODY));
    const asPersona = (await recordReadMcpTool({ recordId: "ark:/61903/1:1:M8GR-TJY" }, LOCAL)) as Record<string, unknown>;
    expect(asPersona.citation).toBe("Bert Lodger in entry for Anna Head, 1880.");
  });

  it("omits imageArk and viewerUrl when no DigitalArtifact source is present", async () => {
    mockOk(MINIMAL_RECORD);
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.imageArk).toBeUndefined();
    expect(result.viewerUrl).toBeUndefined();
  });
});

// ─── birthRanges (issue #4127) ─────────────────────────────────────────────

describe("recordReadTool — birthRanges from the stated age", () => {
  /** A live census read of one persona: a birth fact, a census fact in `year`,
   *  and, unless `age` is undefined, the indexed age as a raw `PR_AGE` field. */
  const census = (birth: string, age: string | undefined, year: string): GedcomX =>
    ({
      persons: [
        {
          id: "p1",
          names: [
            {
              nameForms: [
                {
                  parts: [
                    { type: "http://gedcomx.org/Given", value: "Edward" },
                    { type: "http://gedcomx.org/Surname", value: "Tallman" },
                  ],
                },
              ],
            },
          ],
          facts: [
            { type: "http://gedcomx.org/Birth", date: { original: birth } },
            { type: "http://gedcomx.org/Census", date: { original: year }, place: { original: "Vermont, United States" } },
          ],
          ...(age !== undefined ? { fields: [{ values: [{ labelId: "PR_AGE", text: age }] }] } : {}),
        },
      ],
    }) as unknown as GedcomX;

  const read = async (birth: string, age: string | undefined, year: string) => {
    mockOk(census(birth, age, year));
    return recordReadTool({ recordId: "ark:/61903/1:1:TALL-0001" }, LOCAL);
  };

  it("returns 1838–1839 for the 1850, 1865 and 1910 censuses, beside the bare 1839", async () => {
    for (const [age, year] of [["11", "1850"], ["26", "1865"], ["71", "1910"]]) {
      const out = await read("1839", age, year);
      expect(out.birthRanges).toEqual({ p1: "Bet 1838 and 1839" });
    }
  });

  it("agrees with extraction: a bare year outside the range stays, with no entry", async () => {
    expect((await read("1840", "71", "1910")).birthRanges).toBeUndefined();
    expect((await read("1841", "26", "1865")).birthRanges).toBeUndefined();
  });

  it("returns none for a full birth date or a month-and-year date", async () => {
    expect((await read("31 Jan 1839", "74", "1913")).birthRanges).toBeUndefined();
    expect((await read("Jan 1839", "11", "1850")).birthRanges).toBeUndefined();
  });

  it("returns none when the record carries no age", async () => {
    expect((await read("1839", undefined, "1850")).birthRanges).toBeUndefined();
  });
});

// ─── parentBirthplaces (#5226) ────────────────────────────────────────────

describe("recordReadTool — the parents' birthplaces as indexed (#5226)", () => {
  // MZZ6-RF1 (1880 US census, Au Sable, read live 2026-12-15) indexes
  // PR_FTHR_BIR_PLACE and PR_MTHR_BIR_PLACE as "Ireland" for Andrew Gordon. The
  // comparison-test MCP arm read them off the page image because the answer
  // left them out.
  const field = (labelId: string, text: string) => ({ values: [{ labelId, text }] });
  const withFields = (...byPersona: Array<Array<ReturnType<typeof field>>>): GedcomX => {
    const body = structuredClone(MINIMAL_RECORD) as GedcomX & { persons: Array<Record<string, unknown>> };
    const template = body.persons[0];
    body.persons = byPersona.map((fields, i) => ({
      ...structuredClone(template),
      id: `p${i + 1}`,
      ...(fields.length > 0 ? { fields } : {}),
    }));
    return body;
  };

  it("gives each persona's indexed father's and mother's birthplaces", async () => {
    mockOk(
      withFields(
        [field("PR_FTHR_BIR_PLACE", "Ireland"), field("PR_MTHR_BIR_PLACE", "Ireland")],
        [field("PR_MTHR_BIR_PLACE_ORIG", " Ireland ")],
        [field("PR_AGE", "21")],
      ),
    );
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.parentBirthplaces).toEqual({
      p1: { father: "Ireland", mother: "Ireland" },
      p2: { mother: "Ireland" },
    });
  });

  it("gives none when no persona has either, and skips blank values", async () => {
    mockOk(withFields([field("PR_FTHR_BIR_PLACE", "  ")], []));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result).not.toHaveProperty("parentBirthplaces");
  });

  it("survives the MCP-boundary compaction", async () => {
    mockOk(withFields([field("PR_FTHR_BIR_PLACE", "Ireland")]));
    const result = await recordReadMcpTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.parentBirthplaces).toEqual({ p1: { father: "Ireland" } });
  });
});

// ─── familyCounts (#5121) ─────────────────────────────────────────────────

describe("recordReadTool — years married and child counts as indexed (#5121)", () => {
  // Read live 2026-12-17: a census can index all three, with the child counts
  // only as `_ORIG`, or years married alone, only as `_ORIG`.
  const field = (labelId: string, text: string) => ({ values: [{ labelId, text }] });
  const withFields = (...byPersona: Array<Array<ReturnType<typeof field>>>): GedcomX => {
    const body = structuredClone(MINIMAL_RECORD) as GedcomX & { persons: Array<Record<string, unknown>> };
    const template = body.persons[0];
    body.persons = byPersona.map((fields, i) => ({
      ...structuredClone(template),
      id: `p${i + 1}`,
      ...(fields.length > 0 ? { fields } : {}),
    }));
    return body;
  };
  const familyCounts = async (...byPersona: Array<Array<ReturnType<typeof field>>>) => {
    mockOk(withFields(...byPersona));
    return (await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).familyCounts;
  };

  it("gives each persona's three counts, the normalized value over its _ORIG twin", async () => {
    expect(
      await familyCounts(
        [field("PR_CNT_YEARS_MARRIED_ORIG", "021"), field("PR_CNT_YEARS_MARRIED", "21")],
        [
          field("PR_CNT_YEARS_MARRIED_ORIG", "021"),
          field("PR_CNT_YEARS_MARRIED", "21"),
          field("PR_CNT_CHILDREN_ORIG", "08"),
          field("PR_CNT_CHILDREN", "8"),
          field("PR_CNT_LIVING_CHILDREN_ORIG", "05"),
          field("PR_CNT_LIVING_CHILDREN", "5"),
        ],
        [field("PR_AGE", "21")],
      ),
    ).toEqual({
      p1: { yearsMarried: "21" },
      p2: { yearsMarried: "21", children: "8", livingChildren: "5" },
    });
  });

  it("reads each count from its _ORIG form alone, trimmed", async () => {
    expect(
      await familyCounts(
        [field("PR_CNT_YEARS_MARRIED_ORIG", " 12 ")],
        [field("PR_CNT_CHILDREN_ORIG", " 8 "), field("PR_CNT_LIVING_CHILDREN_ORIG", " 5 ")],
      ),
    ).toEqual({ p1: { yearsMarried: "12" }, p2: { children: "8", livingChildren: "5" } });
  });

  it("keeps a count of 0", async () => {
    expect(
      await familyCounts([
        field("PR_CNT_YEARS_MARRIED", "0"),
        field("PR_CNT_CHILDREN_ORIG", "0"),
        field("PR_CNT_LIVING_CHILDREN_ORIG", "0"),
      ]),
    ).toEqual({ p1: { yearsMarried: "0", children: "0", livingChildren: "0" } });
  });

  it("gives none when no persona has any, and skips blank values", async () => {
    mockOk(withFields([field("PR_CNT_YEARS_MARRIED", "  "), field("PR_AGE", "21")], []));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result).not.toHaveProperty("familyCounts");
  });

  it("survives the MCP-boundary compaction", async () => {
    mockOk(withFields([field("PR_CNT_YEARS_MARRIED", "21"), field("PR_CNT_CHILDREN_ORIG", "8")]));
    const result = await recordReadMcpTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.familyCounts).toEqual({ p1: { yearsMarried: "21", children: "8" } });
  });
});

// ─── the answer is compacted at the MCP boundary only (#4415) ─────────────

const RECORD_WITH_SOURCES: GedcomX = {
  persons: [
    {
      id: "QVS9-DHDB",
      gender: { type: "http://gedcomx.org/Male" },
      names: [
        {
          id: "name-1",
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "John" },
                { type: "http://gedcomx.org/Surname", value: "Smith" },
              ],
            },
          ],
        },
      ],
      facts: [{ id: "fact-1", type: "http://gedcomx.org/Birth", date: { original: "1850" } }],
      sources: [{ description: "#src-1" }],
    },
  ],
  sourceDescriptions: [
    {
      id: "src-1",
      resourceType: "http://gedcomx.org/Record",
      about: "https://www.familysearch.org/ark:/61903/1:2:QQQQ-QQQ",
      titles: [{ value: 'Entry for John Smith, "Ohio, Births"' }],
      citations: [{ value: '"Ohio, Births", FamilySearch, Entry for John Smith.' }],
    },
  ],
} as unknown as GedcomX;

describe("record_read compacts its answer at the MCP boundary only (#4415)", () => {
  it("the handler keeps sources and ids for in-process readers", async () => {
    mockOk(RECORD_WITH_SOURCES);
    const live = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(live.sources?.length).toBeGreaterThan(0);
    expect(live.persons?.[0]?.names?.[0]?.id).toBeDefined();
    expect(live.persons?.[0]?.facts?.[0]?.id).toBeDefined();
  });

  it("the record_read tool call answers with the compacted shape", async () => {
    mockOk(RECORD_WITH_SOURCES);
    const { isError, text } = await callTool("record_read", { recordId: "QVS9-DHDB" });
    expect(isError).toBe(false);
    const answer = JSON.parse(text);
    expect(answer.sources).toBeUndefined();
    expect(answer.citation).toBe('"Ohio, Births", FamilySearch, Entry for John Smith.');
    expect(answer.recordUrl).toBe("https://www.familysearch.org/ark:/61903/1:2:QQQQ-QQQ");
    expect(answer.persons[0].id).toBe("QVS9-DHDB");
    expect(answer.persons[0].names[0].id).toBeUndefined();
    expect(answer.persons[0].facts[0].id).toBeUndefined();
  });

  it("only the record_read tool call compacts, so same_person keeps the full document", () => {
    const srcDir = join(dirname(fileURLToPath(import.meta.url)), "../../src");
    const importers = (symbol: string) =>
      readdirSync(srcDir, { recursive: true, encoding: "utf-8" })
        .filter((f) => f.endsWith(".ts"))
        .filter((f) =>
          new RegExp(`import\\s*\\{[^}]*\\b${symbol}\\b[^}]*\\}\\s*from`).test(
            readFileSync(join(srcDir, f), { encoding: "utf-8" }),
          ),
        )
        .map((f) => f.split(sep).join("/"))
        .sort();
    expect(importers("compactRecordReadAnswer")).toEqual(["tools/record-read.ts"]);
    expect(importers("recordReadMcpTool")).toEqual(["server.ts"]);
  });
});

// ─── imageGroupNumber / externalImageUrl (issue #4678) ─────────────────────

describe("recordReadTool — film number and external image url of a record with no imageArk (#4678)", () => {
  // Raw recapi body recorded live 2026-11-17: root FS_DIGITAL_FILM_NBR =
  // 005155907, persona FS_FILM_NBR = 0017145 (the old microfilm number), and a
  // 3:1: page-image source sd_da1.
  const PERU = JSON.parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../fixtures/image-index/peru-records.json"),
      { encoding: "utf-8" },
    ),
  )["1TVW-1PV"] as GedcomX & { fields?: Array<{ type?: string }> };
  const PERSONA = "XHPP-F3V";

  const peru = (opts: { image?: boolean; rootFilm?: boolean } = {}): GedcomX => {
    const body = structuredClone(PERU);
    if (opts.image === false) {
      body.sourceDescriptions = body.sourceDescriptions?.filter((sd) => sd.id !== "sd_da1");
    }
    if (opts.rootFilm === false) {
      body.fields = body.fields?.filter((f) => !f.type?.endsWith("/DigitalFilmNbr"));
    }
    return body;
  };

  const withSource = (resourceType: string | undefined, about: string): GedcomX => ({
    ...structuredClone(MINIMAL_RECORD),
    sourceDescriptions: [
      {
        id: "src_r_1",
        resourceType: "http://gedcomx.org/Record",
        titles: [{ value: "Utah, Mormon Pioneer Overland Travel" }],
        about: "https://www.familysearch.org/ark:/61903/1:2:QQQQ-QQQ",
      },
      { id: "sd_da1", ...(resourceType ? { resourceType } : {}), about },
    ],
  });
  const CHURCH_HISTORY = "https://history.churchofjesuschrist.org/chd/individual/20437";

  it("gives the root FS_DIGITAL_FILM_NBR as imageGroupNumber when the record has no page image", async () => {
    mockOk(peru({ image: false }));
    const result = await recordReadTool({ recordId: PERSONA }, LOCAL);
    expect(result.imageArk).toBeUndefined();
    expect(result.imageGroupNumber).toBe("005155907");
  });

  it("gives no imageGroupNumber when the record has a page image", async () => {
    mockOk(peru());
    const result = await recordReadTool({ recordId: PERSONA }, LOCAL);
    expect(result.imageArk).toBe("ark:/61903/3:1:33SQ-GYY1-B2G");
    expect(result.imageGroupNumber).toBeUndefined();
  });

  it("never reads the persona's FS_FILM_NBR as the film", async () => {
    mockOk(peru({ image: false, rootFilm: false }));
    const result = await recordReadTool({ recordId: PERSONA }, LOCAL);
    expect(result.imageGroupNumber).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("0017145");
  });

  it("gives an off-FamilySearch DigitalArtifact url as externalImageUrl", async () => {
    mockOk(withSource("http://gedcomx.org/DigitalArtifact", CHURCH_HISTORY));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.imageArk).toBeUndefined();
    expect(result.externalImageUrl).toBe(CHURCH_HISTORY);
  });

  it.each([
    ["a DigitalArtifact on familysearch.org", "http://gedcomx.org/DigitalArtifact", "https://www.familysearch.org/search/film/005470638"],
    ["a DigitalArtifact on a bare familysearch.org host", "http://gedcomx.org/DigitalArtifact", "https://familysearch.org/x/1"],
    ["a source of another type off FamilySearch", "http://gedcomx.org/Record", CHURCH_HISTORY],
    ["a source with no resource type", undefined, CHURCH_HISTORY],
    ["a DigitalArtifact whose url is not http(s)", "http://gedcomx.org/DigitalArtifact", "ftp://history.churchofjesuschrist.org/x"],
  ])("gives no externalImageUrl for %s", async (_label, resourceType, about) => {
    mockOk(withSource(resourceType, about));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.externalImageUrl).toBeUndefined();
  });

  it("gives no externalImageUrl when the record also has a page image", async () => {
    const body = withSource("http://gedcomx.org/DigitalArtifact", CHURCH_HISTORY);
    body.sourceDescriptions!.push({
      id: "sd_da2",
      resourceType: "http://gedcomx.org/DigitalArtifact",
      about: "https://www.familysearch.org/ark:/61903/3:1:9Q97-YSRZ-GWP",
    });
    mockOk(body);
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.imageArk).toBe("ark:/61903/3:1:9Q97-YSRZ-GWP");
    expect(result.externalImageUrl).toBeUndefined();
  });

  it("the compacted record_read answer keeps both fields", async () => {
    mockOk(peru({ image: false }));
    const film = await callTool("record_read", { recordId: PERSONA });
    expect(film.isError).toBe(false);
    expect(JSON.parse(film.text).imageGroupNumber).toBe("005155907");

    mockOk(withSource("http://gedcomx.org/DigitalArtifact", CHURCH_HISTORY));
    const ext = await callTool("record_read", { recordId: "QVS9-DHDB" });
    expect(ext.isError).toBe(false);
    expect(JSON.parse(ext.text).externalImageUrl).toBe(CHURCH_HISTORY);
  });
});

describe("recordReadTool — filmCitation: the film, item and image of a record with a page image", () => {
  // The Peru body recorded live 2026-11-17: root FS_DIGITAL_FILM_NBR 005155907,
  // FS_IMAGE_NBR 688, persona FS_FILM_NBR 0017145, and a 3:1: page-image source.
  const PERU = JSON.parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../fixtures/image-index/peru-records.json"),
      { encoding: "utf-8" },
    ),
  )["1TVW-1PV"] as GedcomX & { fields?: Array<{ type?: string; values?: Array<{ labelId?: string; text?: string }> }> };
  const PERSONA = "XHPP-F3V";
  const peru = (root: { film?: string | null; image?: string | null } = {}, image = true): GedcomX => {
    const body = structuredClone(PERU);
    for (const [label, text] of [["FS_DIGITAL_FILM_NBR", root.film], ["FS_IMAGE_NBR", root.image]] as const) {
      if (text === undefined) continue;
      body.fields = body.fields?.flatMap((f) => {
        if (!f.values?.some((v) => v.labelId === label)) return [f];
        return text === null ? [] : [{ ...f, values: f.values.map((v) => ({ ...v, text })) }];
      });
    }
    if (!image) body.sourceDescriptions = body.sourceDescriptions?.filter((sd) => sd.id !== "sd_da1");
    return body;
  };

  it("gives the film and image of an unsplit film beside imageArk, and no imageGroupNumber", async () => {
    mockOk(peru());
    const result = await recordReadTool({ recordId: PERSONA }, LOCAL);
    expect(result.imageArk).toBe("ark:/61903/3:1:33SQ-GYY1-B2G");
    expect(result.filmCitation).toEqual({ film: "005155907", image: 688 });
    expect(result.imageGroupNumber).toBeUndefined();
  });

  it("splits a film's item off its digital film number", async () => {
    mockOk(peru({ film: "004518800_004_M9S4-498", image: "43" }));
    const result = await recordReadTool({ recordId: PERSONA }, LOCAL);
    expect(result.filmCitation).toEqual({ film: "004518800", item: 4, image: 43 });
  });

  it("gives no filmCitation without a page image, where imageGroupNumber stays", async () => {
    mockOk(peru({}, false));
    const result = await recordReadTool({ recordId: PERSONA }, LOCAL);
    expect(result.filmCitation).toBeUndefined();
    expect(result.imageGroupNumber).toBe("005155907");
  });

  it("never takes the persona's FS_FILM_NBR as the film", async () => {
    mockOk(peru({ film: null }));
    const result = await recordReadTool({ recordId: PERSONA }, LOCAL);
    expect(result.imageArk).toBeDefined();
    expect(result.filmCitation).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("0017145");
  });

  it.each([
    ["a film number that is not digits", { film: "M9S4-498", image: "43" }, undefined],
    ["no image number", { film: "004518800_004_M9S4-498", image: null }, { film: "004518800", item: 4 }],
    ["an image number that is not a whole number", { film: "004518800", image: "43a" }, { film: "004518800" }],
    ["an image number of 0", { film: "004518800", image: "0" }, { film: "004518800" }],
    ["an image number with a decimal point", { film: "004518800", image: "43.5" }, { film: "004518800" }],
    ["an item that is not digits", { film: "004518800_X_M9S4-498", image: "43" }, { film: "004518800", image: 43 }],
    ["spaces around the values", { film: " 004518800_004_M9S4-498 ", image: " 43 " }, { film: "004518800", item: 4, image: 43 }],
  ])("reads %s", (_label, root, expected) => {
    expect(filmCitationOf(peru(root), 1)).toEqual(expected);
  });

  it("leaves the image out when the record has more than one page image", async () => {
    const twoScans = (url: string): GedcomX => {
      const body = peru({ film: "004518800_004_M9S4-498", image: "43" });
      body.sourceDescriptions!.push({
        id: "sd_da2",
        resourceType: "http://gedcomx.org/DigitalArtifact",
        about: url,
      });
      return body;
    };
    mockOk(twoScans("https://www.familysearch.org/ark:/61903/3:1:9Q97-YSRZ-G7Y"));
    const two = await recordReadTool({ recordId: PERSONA }, LOCAL);
    expect(two.imageArk).toBeDefined();
    expect(two.filmCitation).toEqual({ film: "004518800", item: 4 });

    mockOk(twoScans("https://www.familysearch.org/ark:/61903/3:1:33SQ-GYY1-B2G"));
    const sameScanTwice = await recordReadTool({ recordId: PERSONA }, LOCAL);
    expect(sameScanTwice.filmCitation).toEqual({ film: "004518800", item: 4, image: 43 });
  });

  it("the compacted record_read answer keeps filmCitation, and the description says it is for a citation only", async () => {
    mockOk(peru({ film: "004518800_004_M9S4-498", image: "43" }));
    const answer = await callTool("record_read", { recordId: PERSONA });
    expect(answer.isError).toBe(false);
    expect(JSON.parse(answer.text).filmCitation).toEqual({ film: "004518800", item: 4, image: 43 });
    expect(recordReadSchema.description).toMatch(/filmCitation[^.]*for a citation only/);
    expect(recordReadSchema.description).toContain("do not browse the film");
  });
});

// Issue #4815: a record the project already cites carries `inProject`, in both
// read modes, and never in a staged sidecar.
describe("record_read holds no project state at the MCP boundary (#4961)", () => {
  it("reads live with stale projectPath and resultsRef", async () => {
    mockOk(MINIMAL_RECORD);

    const out = (await recordReadMcpTool(
      { recordId: "ark:/61903/1:1:QVS9-DHDB", ...({ projectPath: "/tmp/old", resultsRef: "results/.staging/x.json" } as object) },
      LOCAL,
    )) as Record<string, unknown>;

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(out).not.toHaveProperty("staged");
    expect(out).not.toHaveProperty("inProject");
    expect(out.persons).toBeDefined();
  });

  it("declares no project inputs of its own", () => {
    const props = recordReadSchema.inputSchema.properties as Record<string, { description?: string }>;
    expect(Object.keys(props)).toEqual(["recordId"]);
  });
});

describe("readRecordLive (#4961, for in-process callers)", () => {
  it("returns the record document, its raw indexFields and its page image, staging nothing", async () => {
    mockOk({
      persons: [
        {
          id: "p1",
          names: [{ nameForms: [{ parts: [{ type: "http://gedcomx.org/Given", value: "Edward" }] }] }],
          facts: [{ type: "http://gedcomx.org/Census", date: { original: "1850" } }],
          fields: [{ values: [{ labelId: "PR_AGE", text: "11" }] }],
        },
      ],
    } as unknown as GedcomX);
    const out = await readRecordLive("ark:/61903/1:1:TALL-0001", LOCAL);
    expect(out.gedcomx.persons?.[0]?.id).toBe("p1");
    expect(out.indexFields?.p1?.age).toBe("11");
    expect(out).not.toHaveProperty("staged");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("refuses an empty record id", async () => {
    await expect(readRecordLive("  ", LOCAL)).rejects.toThrow(/non-empty recordId/);
  });
});

// ─── lineNumber (#5126) ───────────────────────────────────────────────────

describe("recordReadTool — the entry's line number (#5126)", () => {
  // VJRW-GQY (recorded live 2026-12-10) carries SOURCE_LINE_NBR_ORIG 44 and
  // FS_IMAGE_NBR 113 on its ROOT fields: entry #44 of a Bikács baptism
  // register. The comparison-test MCP arm reached the entry only by reading the
  // page image. The image number is not given here: it belongs with the film
  // and item of a citation (PR #5363).
  const rootField = (labelId: string, text: string) => ({
    type: `http://familysearch.org/types/fields/${labelId}`,
    values: [{ type: "http://gedcomx.org/Original", labelId, text }],
  });
  const withRootFields = (...fields: ReturnType<typeof rootField>[]): GedcomX =>
    ({ ...structuredClone(MINIMAL_RECORD), fields } as GedcomX);

  it("gives SOURCE_LINE_NBR_ORIG as lineNumber, and no top-level image number", async () => {
    mockOk(withRootFields(rootField("SOURCE_LINE_NBR_ORIG", "44"), rootField("FS_IMAGE_NBR", "113")));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.lineNumber).toBe("44");
    expect(result).not.toHaveProperty("imageNumber");
  });

  it("gives none when the record carries none", async () => {
    mockOk(structuredClone(MINIMAL_RECORD));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result).not.toHaveProperty("lineNumber");
  });

  it("gives no blank value", async () => {
    mockOk(withRootFields(rootField("SOURCE_LINE_NBR_ORIG", "  ")));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result).not.toHaveProperty("lineNumber");
  });

  // A census household's root line is one line for the whole record: a 1900
  // household of four on lines 40 to 43 gave 41 whichever persona was read,
  // and a 100-person lodging-house record gave 100 for a lodger on line 2.
  // US 1920 to 1950 and England 1911 index each person's own line on the
  // persona instead (MDTX-BRS 86 to 89; K72G-LZS 13 to 18, its root only the
  // last person's 18). Measured 2026-12-17.
  const personaField = (labelId: string, text: string) => ({
    values: [{ type: "http://gedcomx.org/Original", labelId, text }],
  });
  type MutableRecord = GedcomX & { persons: Array<Record<string, unknown>> };
  /** The record read (QVS9-DHDB) and a second persona, p_2. */
  const twoPersonas = (root: ReturnType<typeof rootField>[], own: unknown[], other: unknown[]): MutableRecord => {
    const body = withRootFields(...root) as MutableRecord;
    body.persons[0].fields = own;
    body.persons.push({ ...structuredClone(body.persons[0]), id: "p_2", fields: other });
    return body;
  };

  it("reads the persona's own line in a household, before the root's", async () => {
    mockOk(twoPersonas(
      [rootField("SOURCE_LINE_NBR_ORIG", "18")],
      [personaField("PR_RELATIONSHIP_TO_HEAD", "Son"), personaField("SOURCE_LINE_NBR_ORIG", " 17 ")],
      [personaField("PR_RELATIONSHIP_TO_HEAD", "Daughter"), personaField("SOURCE_LINE_NBR_ORIG", "18")],
    ));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.lineNumber).toBe("17");
  });

  it("reads the persona's own line when the record has no root line", async () => {
    mockOk(twoPersonas(
      [],
      [personaField("SOURCE_LINE_NBR_ORIG", "86"), personaField("SOURCE_HOUSEHOLD_ID_ORIG", "103")],
      [personaField("SOURCE_LINE_NBR_ORIG", "87"), personaField("SOURCE_HOUSEHOLD_ID_ORIG", "103")],
    ));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.lineNumber).toBe("86");
  });

  it("never gives another persona's own line", async () => {
    mockOk(twoPersonas([], [], [personaField("SOURCE_LINE_NBR_ORIG", "87")]));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result).not.toHaveProperty("lineNumber");
  });

  it.each([
    ["PR_RELATIONSHIP_TO_HEAD", "Wife"],
    ["PR_RELATIONSHIP_TO_HEAD_ORIG", "Lodger"],
    ["SOURCE_HOUSEHOLD_ID_ORIG", "1442"],
  ])("gives no root line for a household, whose persona carries %s", async (labelId, text) => {
    mockOk(twoPersonas([rootField("SOURCE_LINE_NBR_ORIG", "41")], [personaField(labelId, text)], []));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result).not.toHaveProperty("lineNumber");
  });

  it("gives no root line when another persona of the record, not the one read, is in a household", async () => {
    mockOk(twoPersonas([rootField("SOURCE_LINE_NBR_ORIG", "100")], [], [personaField("PR_RELATIONSHIP_TO_HEAD", "Head")]));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result).not.toHaveProperty("lineNumber");
  });

  it("keeps the root line of a one-person record whose persona carries a relationship field", async () => {
    const body = withRootFields(rootField("SOURCE_LINE_NBR_ORIG", "1112")) as MutableRecord;
    body.persons[0].fields = [personaField("PR_RELATIONSHIP_TO_HEAD", "Head")];
    mockOk(body);
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.lineNumber).toBe("1112");
  });

  it("keeps the line of a register entry whose personas carry other fields", async () => {
    mockOk(twoPersonas([rootField("SOURCE_LINE_NBR_ORIG", "44")], [personaField("FS_SORT_KEY", "0001")], [personaField("FS_SORT_KEY", "0002")]));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.lineNumber).toBe("44");
  });

  it("the compacted record_read answer keeps lineNumber", async () => {
    mockOk(withRootFields(rootField("SOURCE_LINE_NBR_ORIG", "44"), rootField("FS_IMAGE_NBR", "113")));
    const answer = await callTool("record_read", { recordId: "QVS9-DHDB" });
    expect(answer.isError).toBe(false);
    const parsed = JSON.parse(answer.text);
    expect(parsed).toMatchObject({ lineNumber: "44" });
    expect(parsed).not.toHaveProperty("imageNumber");
  });
});

// ─── sourceLocator (#5237) ────────────────────────────────────────────────

describe("recordReadTool — the publication, roll, sheet and page a citation names (#5237)", () => {
  // An 1880 US census record (read live 2026-12-15) indexes, on the ROOT,
  // EXT_PUB_NBR_ORIG "T9" and EXT_FILM_NBR_ORIG "0708", and on each persona
  // SOURCE_SHEET_NBR_ORIG "297" with SOURCE_SHEET_LTR_ORIG "C". A record read
  // gave film and image only, so the comparison-test MCP arm could not write
  // "roll 708, sheet 297C" and the browser arm could. A register indexes a page.
  const labelled = (labelId: string, text: string) => ({ values: [{ labelId, text }] });
  type Labelled = ReturnType<typeof labelled>;
  const withFields = (root: Labelled[], ...personas: Array<{ id: string; fields: Labelled[] }>): GedcomX => {
    const body = structuredClone(MINIMAL_RECORD) as GedcomX & { persons: Array<Record<string, unknown>> };
    const template = body.persons[0];
    body.persons = personas.map(({ id, fields }) => ({ ...structuredClone(template), id, fields }));
    return { ...body, fields: root } as GedcomX;
  };
  const census = (id: string, sheet: string, letter?: string) => ({
    id,
    fields: [labelled("SOURCE_SHEET_NBR_ORIG", sheet), ...(letter ? [labelled("SOURCE_SHEET_LTR_ORIG", letter)] : [])],
  });
  const NARA_ROOT = [labelled("EXT_PUB_NBR_ORIG", "T9"), labelled("EXT_FILM_NBR_ORIG", "0708")];

  it("gives the publication, the roll without its leading zero, and the sheet with its letter", async () => {
    mockOk(withFields(NARA_ROOT, census("QVS9-DHDB", "297", "C")));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.sourceLocator).toEqual({ publication: "T9", roll: "708", sheet: "297C" });
  });

  it("gives a persona's page, and a register's page off the root", async () => {
    mockOk(withFields([labelled("EXT_PUB_NBR_ORIG", "M593"), labelled("EXT_FILM_NBR_ORIG", "125")], {
      id: "QVS9-DHDB",
      fields: [labelled("SOURCE_PAGE_NBR_ORIG", "11")],
    }));
    expect((await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).sourceLocator).toEqual({
      publication: "M593",
      roll: "125",
      page: "11",
    });
    mockOk(withFields([labelled("SOURCE_PAGE_NBR_ORIG", "9")], { id: "QVS9-DHDB", fields: [] }));
    expect((await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).sourceLocator).toEqual({ page: "9" });
  });

  it("gives a sheet number alone when no letter is indexed", async () => {
    mockOk(withFields([], census("QVS9-DHDB", "12")));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.sourceLocator).toEqual({ sheet: "12" });
  });

  it("gives no roll without a publication: the label is then another film number", async () => {
    mockOk(withFields([labelled("EXT_FILM_NBR_ORIG", "0708")], { id: "QVS9-DHDB", fields: [] }));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result).not.toHaveProperty("sourceLocator");
  });

  it("keeps a roll that is not all digits as indexed", async () => {
    mockOk(withFields([labelled("EXT_PUB_NBR_ORIG", "T9"), labelled("EXT_FILM_NBR_ORIG", "0708A")], { id: "QVS9-DHDB", fields: [] }));
    const result = await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL);
    expect(result.sourceLocator).toEqual({ publication: "T9", roll: "0708A" });
  });

  it("takes the requested persona's own sheet, with that persona's own letter", async () => {
    // A household that runs onto a second sheet: the persona asked for is on 298.
    const body = withFields(NARA_ROOT, census("p1", "297", "C"), census("p2", "298"));
    mockOk(body);
    const second = await recordReadTool({ recordId: "p2" }, LOCAL);
    expect(second.sourceLocator).toEqual({ publication: "T9", roll: "708", sheet: "298" });
    mockOk(body);
    const first = await recordReadTool({ recordId: "p1" }, LOCAL);
    expect(first.sourceLocator?.sheet).toBe("297C");
  });

  it("falls back to the first persona that has one when none is asked for", async () => {
    mockOk(withFields(NARA_ROOT, { id: "p1", fields: [] }, census("p2", "300", "A")));
    const result = await recordReadTool({ recordId: "ark:/61903/1:2:MH6F-Y7S" }, LOCAL);
    expect(result.sourceLocator?.sheet).toBe("300A");
  });

  // An England and Wales marriage index entry (2D1Z-CVG, read live 2026-12-16)
  // indexes volume 4A and its quarter beside the page, and only the page came back
  // (#5242). The volume's label differs between entries of one index.
  it.each([
    "SOURCE_VOLUME_ORIG",
    "SOURCE_VOLUME_NBR_LTR_ORIG",
    "SOURCE_VOLUME_NBR_ORIG",
    "SOURCE_VOLUME",
  ])("gives an index entry's volume from %s", async (label) => {
    mockOk(withFields([labelled("SOURCE_PAGE_NBR_ORIG", "1392"), labelled(label, "4A")], { id: "QVS9-DHDB", fields: [] }));
    expect((await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).sourceLocator).toEqual({ volume: "4A", page: "1392" });
  });

  it("gives the quarter and the page from their own labels", async () => {
    mockOk(withFields([labelled("SOURCE_PAGE", "297"), labelled("EVENT_REG_QTR", "Jul-Aug-Sep")], { id: "QVS9-DHDB", fields: [] }));
    expect((await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).sourceLocator).toEqual({ page: "297", quarter: "Jul-Aug-Sep" });
  });

  it("gives the quarter out of FS_UNSUPPORTED, past a value that holds none", async () => {
    const unsupported = {
      values: [
        { labelId: "FS_UNSUPPORTED", text: '{"EVENT_YEAR":"1895"}' },
        { labelId: "FS_UNSUPPORTED", text: '{"EVENT_REG_QTR":"Oct-Nov-Dec","EVQUARTER":"4"}' },
      ],
    };
    mockOk(withFields([unsupported], { id: "QVS9-DHDB", fields: [] }));
    expect((await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).sourceLocator).toEqual({ quarter: "Oct-Nov-Dec" });
  });

  it.each(["not json", "null", "[]", '"Oct-Nov-Dec"', '{"EVENT_REG_QTR":4}', '{"EVENT_REG_QTR":" "}'])(
    "gives no quarter from FS_UNSUPPORTED text %s",
    async (text) => {
      mockOk(withFields([labelled("FS_UNSUPPORTED", text)], { id: "QVS9-DHDB", fields: [] }));
      expect(await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).not.toHaveProperty("sourceLocator");
    },
  );

  it("never pairs one persona's page with another persona's volume", async () => {
    const other = { id: "p2", fields: [labelled("SOURCE_VOLUME_NBR_ORIG", "16"), labelled("SOURCE_PAGE_NBR_ORIG", "300")] };
    mockOk(withFields([], { id: "p1", fields: [labelled("SOURCE_PAGE_NBR_ORIG", "12")] }, other));
    expect((await recordReadTool({ recordId: "p1" }, LOCAL)).sourceLocator).toEqual({ page: "12" });
    // The root speaks for the whole record, so its volume goes with a persona's page.
    mockOk(withFields([labelled("SOURCE_VOLUME_ORIG", "4A")], { id: "p1", fields: [labelled("SOURCE_PAGE_NBR_ORIG", "12")] }, other));
    expect((await recordReadTool({ recordId: "p1" }, LOCAL)).sourceLocator).toEqual({ volume: "4A", page: "12" });
    // And the persona asked for may hold the volume of a page on the root.
    mockOk(withFields([labelled("SOURCE_PAGE_NBR_ORIG", "9")], { id: "p1", fields: [labelled("SOURCE_VOLUME_ORIG", "4B")] }, other));
    expect((await recordReadTool({ recordId: "p1" }, LOCAL)).sourceLocator).toEqual({ volume: "4B", page: "9" });
  });

  it("gives a volume alone when no page is indexed", async () => {
    mockOk(withFields([labelled("SOURCE_VOLUME_ORIG", "4A")], { id: "QVS9-DHDB", fields: [] }));
    expect((await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).sourceLocator).toEqual({ volume: "4A" });
  });

  it("takes SOURCE_PAGE only when no SOURCE_PAGE_NBR_ORIG is indexed anywhere", async () => {
    mockOk(withFields([labelled("SOURCE_PAGE_NBR_ORIG", "9")], { id: "QVS9-DHDB", fields: [labelled("SOURCE_PAGE", "3")] }));
    expect((await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).sourceLocator).toEqual({ page: "9" });
  });

  it("gives none when the record indexes none, and skips blank values", async () => {
    mockOk(structuredClone(MINIMAL_RECORD));
    expect(await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).not.toHaveProperty("sourceLocator");
    mockOk(withFields([labelled("EXT_PUB_NBR_ORIG", "  ")], census("QVS9-DHDB", "  "), { id: "p2", fields: [labelled("SOURCE_PAGE_NBR_ORIG", "")] }));
    expect(await recordReadTool({ recordId: "QVS9-DHDB" }, LOCAL)).not.toHaveProperty("sourceLocator");
  });

  it("survives the MCP-boundary compaction, and the description says it is for a citation only", async () => {
    mockOk(withFields(NARA_ROOT, census("QVS9-DHDB", "297", "C")));
    const answer = await callTool("record_read", { recordId: "QVS9-DHDB" });
    expect(answer.isError).toBe(false);
    expect(JSON.parse(answer.text).sourceLocator).toEqual({ publication: "T9", roll: "708", sheet: "297C" });
    expect(recordReadSchema.description).toMatch(/sourceLocator[^.]*for a citation only/);
  });
});
