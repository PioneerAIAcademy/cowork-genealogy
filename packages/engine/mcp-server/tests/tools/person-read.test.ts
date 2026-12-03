import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL, bearerPrincipal } from "../../src/auth/principal.js";
import { HOSTED_REAUTH_INSTRUCTION } from "../../src/auth/config.js";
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

import { START_PROJECT_RULE } from "../../src/utils/project-io.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { personReadTool, readPerson, trimPersonReadForModel } from "../../src/tools/person-read.js";
import { getValidToken } from "../../src/auth/refresh.js";
import type { GedcomXSourceReference } from "../../src/types/gedcomx.js";
import type { FSTreeResponse, PersonReadResult } from "../../src/types/person-read.js";

// The whole read, untrimmed: what `project_create` receives. The shaping tests assert on it;
// `person_read`'s own answer is `trimPersonReadForModel` of it.
async function readFull(input: Parameters<typeof personReadTool>[0], principal: typeof LOCAL) {
  return (await readPerson(input.personId, {}, principal)).result;
}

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

/** The person TREE reads made so far: memories and portrait pages are other
 *  endpoints and are not counted. Sources are always read now, so every
 *  non-living subject also pages its memories; counting those would make each
 *  fan-out assertion depend on the memories leg. */
function treeReads(): string[] {
  return mockFetch.mock.calls
    .map((c) => String(c[0]))
    .filter((u) => /\/tree\/persons\/[^/?]+(\?|$)/.test(u));
}

// ─── Fixtures ─────────────────────────────────────────────────────────────

function mockOk(body: FSTreeResponse): void {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
    headers: new Headers(),
  });
}

function mockStatus(status: number, location?: string): void {
  const headers = new Headers();
  if (location) headers.set("location", location);
  mockFetch.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    json: () => Promise.resolve({}),
    headers,
  });
}

const PERSON_ONLY: FSTreeResponse = {
  persons: [
    {
      id: "KNDX-MKG",
      living: false,
      gender: { type: "http://gedcomx.org/Male" },
      names: [
        {
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Prefix", value: "President" },
                { type: "http://gedcomx.org/Given", value: "George" },
                { type: "http://gedcomx.org/Surname", value: "Washington" },
                { type: "http://gedcomx.org/Suffix", value: "Jr." },
              ],
            },
          ],
        },
      ],
      facts: [
        {
          type: "http://gedcomx.org/Birth",
          date: { original: "22 February 1732" },
          place: { original: "Westmoreland, Virginia" },
        },
        {
          type: "http://gedcomx.org/Occupation",
          date: { original: "1749" },
          value: "Surveyor",
        },
        { type: "data:,Elected", date: { original: "1774" }, value: "Continental Congress" },
      ],
    },
  ],
};

const WITH_RELATIVES: FSTreeResponse = {
  persons: [
    {
      id: "KNDX-MKG",
      living: false,
      gender: { type: "http://gedcomx.org/Male" },
      names: [
        {
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "George" },
                { type: "http://gedcomx.org/Surname", value: "Washington" },
              ],
            },
          ],
        },
      ],
    },
    {
      id: "KNDX-MFX",
      living: false,
      gender: { type: "http://gedcomx.org/Male" },
      names: [
        {
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "Augustine" },
                { type: "http://gedcomx.org/Surname", value: "Washington" },
                { type: "http://gedcomx.org/Suffix", value: "Sr." },
              ],
            },
          ],
        },
      ],
    },
    {
      id: "KNZC-6QV",
      living: false,
      gender: { type: "http://gedcomx.org/Female" },
      names: [
        {
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "Martha" },
                { type: "http://gedcomx.org/Surname", value: "Dandridge" },
              ],
            },
          ],
        },
      ],
    },
  ],
  // FS includes bare ParentChild entries here (no subtype facts) —
  // the tool drops these and uses the CAPR-derived synthetics instead.
  // Refs use `resourceId` (bare ID), matching the production response
  // shape — the FS tree API does not return `resource` here.
  relationships: [
    {
      type: "http://gedcomx.org/ParentChild",
      person1: { resourceId: "KNDX-MFX" },
      person2: { resourceId: "KNDX-MKG" },
    },
    {
      type: "http://gedcomx.org/Couple",
      person1: { resourceId: "KNDX-MKG" },
      person2: { resourceId: "KNZC-6QV" },
      facts: [
        {
          type: "http://gedcomx.org/Marriage",
          date: { original: "6 January 1759" },
          place: { original: "New Kent, Virginia" },
        },
      ],
    },
  ],
  childAndParentsRelationships: [
    {
      parent1: { resourceId: "KNDX-MFX" },
      child: { resourceId: "KNDX-MKG" },
      parent1Facts: [{ type: "http://gedcomx.org/BiologicalParent" }],
    },
  ],
};

const WITH_SOURCES: FSTreeResponse = {
  persons: [
    {
      id: "KNDX-MKG",
      living: false,
      gender: { type: "http://gedcomx.org/Male" },
      names: [
        {
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "George" },
                { type: "http://gedcomx.org/Surname", value: "Washington" },
              ],
            },
          ],
        },
      ],
    },
  ],
  sourceDescriptions: [
    {
      id: "7X6N-4WR",
      about: "https://familysearch.org/ark:/61903/1:1:QRHS-D1T2",
      titles: [{ value: "Revolutionary War Rosters" }],
      citations: [{ value: "FamilySearch citation text" }],
      notes: [{ value: "Note 1" }, { value: "Note 2" }],
    },
    {
      id: "SD_METADATA_1",
      about: "https://example.com/metadata",
      titles: [{ value: "Metadata entry to filter" }],
    },
    {
      id: "Q1KF-5FS",
      about: "https://www.mountvernon.org/",
      titles: [{ value: "Mount Vernon" }],
    },
  ],
};

// #2002: FS lists an AlsoKnownAs name *before* the preferred BirthName, and
// carries the tree-person ARK as a Persistent identifier resolver URL.
const MULTI_NAME: FSTreeResponse = {
  persons: [
    {
      id: "KNDX-MKG",
      living: false,
      gender: { type: "http://gedcomx.org/Male" },
      identifiers: {
        "http://gedcomx.org/Persistent": [
          "https://familysearch.org/ark:/61903/4:1:KNDX-MKG",
        ],
      },
      names: [
        {
          type: "http://gedcomx.org/AlsoKnownAs",
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "Georgie" },
                { type: "http://gedcomx.org/Surname", value: "Washington" },
              ],
            },
          ],
        },
        {
          id: "name-birth-1",
          type: "http://gedcomx.org/BirthName",
          preferred: true,
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Prefix", value: "President" },
                { type: "http://gedcomx.org/Given", value: "George" },
                { type: "http://gedcomx.org/Surname", value: "Washington" },
                { type: "http://gedcomx.org/Suffix", value: "Jr." },
              ],
            },
          ],
        },
      ],
    },
  ],
};

// #2002: the real `LZPL-493` payload from
// `dev/explore-preferred-name-relatives.ts` against `LHKH-XKK?relatives=true`.
// FamilySearch puts the initials-only alternate at names[0] and the preferred
// full name last — 8 of the 12 persons in that probe carry an alternate ahead
// of the primary. `LZPL-493` reaches the tool as a RELATIVE, which is the path
// that had no `preferred` coverage at all. The Couple relationship is
// scaffolding to make it a non-anchor person; the probe recorded the names and
// the ARK, not how the two are related. Clorinda's five real names are trimmed
// to two; hers is already preferred-first upstream.
const RELATIVE_INITIALS_ALTERNATE: FSTreeResponse = {
  persons: [
    {
      id: "LHKH-XKK",
      living: false,
      gender: { type: "http://gedcomx.org/Female" },
      identifiers: {
        "http://gedcomx.org/Persistent": [
          "https://familysearch.org/ark:/61903/4:1:LHKH-XKK",
        ],
      },
      names: [
        {
          preferred: true,
          type: "http://gedcomx.org/BirthName",
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "Clorinda" },
                { type: "http://gedcomx.org/Surname", value: "Sleeper" },
              ],
            },
          ],
        },
        {
          type: "http://gedcomx.org/BirthName",
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "C" },
                { type: "http://gedcomx.org/Surname", value: "Sleeper" },
              ],
            },
          ],
        },
      ],
    },
    {
      id: "LZPL-493",
      living: false,
      gender: { type: "http://gedcomx.org/Male" },
      identifiers: {
        "http://gedcomx.org/Persistent": [
          "https://familysearch.org/ark:/61903/4:1:LZPL-493",
        ],
      },
      names: [
        {
          type: "http://gedcomx.org/BirthName",
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "R B" },
                { type: "http://gedcomx.org/Surname", value: "Torrance" },
              ],
            },
          ],
        },
        {
          type: "http://gedcomx.org/BirthName",
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "Blake" },
                { type: "http://gedcomx.org/Surname", value: "Torrance" },
              ],
            },
          ],
        },
        {
          preferred: true,
          type: "http://gedcomx.org/BirthName",
          nameForms: [
            {
              parts: [
                { type: "http://gedcomx.org/Given", value: "Robert Blake" },
                { type: "http://gedcomx.org/Surname", value: "Torrance" },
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
      person1: { resourceId: "LZPL-493" },
      person2: { resourceId: "LHKH-XKK" },
    },
  ],
};

// ─── Tests ────────────────────────────────────────────────────────────────

describe("personReadTool", () => {
  // 1. Returns simplified person for valid ID
  it("returns simplified person for a valid ID", async () => {
    mockOk(PERSON_ONLY);
    const result = await readFull({ personId: "KNDX-MKG" }, LOCAL);
    expect(result.persons).toHaveLength(1);
    expect(result.persons[0].id).toBe("KNDX-MKG");
    expect(result.persons[0].gender).toBe("Male");
    expect(result.persons[0].living).toBe(false);
    expect(result.persons[0].names[0].given).toBe("George");
    expect(result.persons[0].names[0].surname).toBe("Washington");
  });

  // 2. Includes relatives in persons[] and relationships[] when flag set
  it("includes relatives when relatives flag is set", async () => {
    mockOk(WITH_RELATIVES);
    const result = await personReadTool({ personId: "KNDX-MKG", relatives: true }, LOCAL);
    expect(result.persons.length).toBeGreaterThan(1);
    expect(result.relationships.length).toBeGreaterThan(0);
    // The relatives flag must be encoded into the request URL.
    expect(String(mockFetch.mock.calls[0][0])).toContain("relatives=true");
  });

  // 3. Includes sources[] when flag set
  it("includes sources when sourceDescriptions flag is set", async () => {
    mockOk(WITH_SOURCES);
    const result = await readFull({ personId: "KNDX-MKG", sourceDescriptions: true }, LOCAL);
    expect(result.sources.length).toBeGreaterThan(0);
    // The sourceDescriptions flag must be encoded into the request URL.
    expect(String(mockFetch.mock.calls[0][0])).toContain(
      "sourceDescriptions=true",
    );
  });

  // 3b. The flags are ignored: a caller cannot suppress relatives or sources
  it.each([
    [{}],
    [{ relatives: false, sourceDescriptions: false }],
  ])("a caller cannot suppress relatives or sources (%j)", async (flags) => {
    mockOk({ ...WITH_RELATIVES, sourceDescriptions: WITH_SOURCES.sourceDescriptions });
    const result = await readFull({ personId: "KNDX-MKG", ...flags }, LOCAL);
    const url = String(mockFetch.mock.calls[0][0]);
    expect(url).toContain("relatives=true");
    expect(url).toContain("sourceDescriptions=true");
    expect(result.relationships.length).toBeGreaterThan(0);
    expect(result.sources.length).toBeGreaterThan(0);
  });

  // 4. Returns both when both flags set
  it("returns both family and sources when both flags set", async () => {
    const combined: FSTreeResponse = {
      ...WITH_RELATIVES,
      sourceDescriptions: WITH_SOURCES.sourceDescriptions,
    };
    mockOk(combined);
    const result = await readFull({
      personId: "KNDX-MKG",
      relatives: true,
      sourceDescriptions: true,
    }, LOCAL);
    expect(result.persons.length).toBeGreaterThan(1);
    expect(result.relationships.length).toBeGreaterThan(0);
    expect(result.sources.length).toBeGreaterThan(0);
  });

  // 5. Returns empty relationships/sources when flags are false
  it("returns empty relationships and sources when flags are unset", async () => {
    mockOk(PERSON_ONLY);
    const result = await personReadTool({ personId: "KNDX-MKG" }, LOCAL);
    expect(result.relationships).toEqual([]);
    expect(result.sources).toEqual([]);
  });

  // 6. Strips URI prefixes from fact types
  it("strips URI prefixes from fact types", async () => {
    mockOk(PERSON_ONLY);
    const result = await personReadTool({ personId: "KNDX-MKG" }, LOCAL);
    const facts = result.persons[0].facts ?? [];
    expect(facts.find((f) => f.type === "Birth")).toBeDefined();
    expect(facts.find((f) => f.type === "Occupation")).toBeDefined();
  });

  // 7. Handles data: prefix custom fact types
  it("strips data:, prefix from custom fact types", async () => {
    mockOk(PERSON_ONLY);
    const result = await personReadTool({ personId: "KNDX-MKG" }, LOCAL);
    const facts = result.persons[0].facts ?? [];
    expect(facts.find((f) => f.type === "Elected")).toBeDefined();
    expect(facts.find((f) => f.type.startsWith("data:,"))).toBeUndefined();
  });

  // 8. Extracts given/surname from name parts
  it("extracts given and surname from name parts", async () => {
    mockOk(PERSON_ONLY);
    const result = await personReadTool({ personId: "KNDX-MKG" }, LOCAL);
    expect(result.persons[0].names[0].given).toBe("George");
    expect(result.persons[0].names[0].surname).toBe("Washington");
  });

  // 9. Handles missing given or surname gracefully
  it("falls back to empty string when given or surname is missing", async () => {
    const onlySurname: FSTreeResponse = {
      persons: [
        {
          id: "X",
          living: false,
          gender: { type: "http://gedcomx.org/Unknown" },
          names: [
            {
              nameForms: [
                {
                  parts: [{ type: "http://gedcomx.org/Surname", value: "Flynn" }],
                },
              ],
            },
          ],
        },
      ],
    };
    mockOk(onlySurname);
    const result = await personReadTool({ personId: "X" }, LOCAL);
    expect(result.persons[0].names[0].surname).toBe("Flynn");
    expect(result.persons[0].names[0].given).toBe("");
  });

  // 10. Filters SD_* metadata from sources
  it("filters out SD_* metadata source entries", async () => {
    mockOk(WITH_SOURCES);
    const result = await readFull({
      personId: "KNDX-MKG",
      sourceDescriptions: true,
    }, LOCAL);
    const sdIds = result.sources.filter((s) => s.id.startsWith("SD_"));
    expect(sdIds).toHaveLength(0);
    expect(result.sources).toHaveLength(2);
  });

  it("filters out lowercase sd_* metadata entries too", async () => {
    mockOk({
      ...WITH_SOURCES,
      sourceDescriptions: [
        ...(WITH_SOURCES.sourceDescriptions ?? []),
        { id: "sd_metadata_2", about: "https://example.com/m2", titles: [{ value: "lowercase metadata" }] },
      ],
    });
    const result = await readFull({ personId: "KNDX-MKG", sourceDescriptions: true }, LOCAL);
    expect(result.sources.filter((s) => /^sd_/i.test(s.id))).toHaveLength(0);
    expect(result.sources).toHaveLength(2);
  });

  // 11. Flattens source title/citation/url correctly
  it("flattens source title, citation, and url", async () => {
    mockOk(WITH_SOURCES);
    const result = await readFull({
      personId: "KNDX-MKG",
      sourceDescriptions: true,
    }, LOCAL);
    const s = result.sources.find((x) => x.id === "7X6N-4WR");
    expect(s).toBeDefined();
    expect(s?.title).toBe("Revolutionary War Rosters");
    expect(s?.citation).toBe("FamilySearch citation text");
    expect(s?.url).toBe("https://familysearch.org/ark:/61903/1:1:QRHS-D1T2");
  });

  // 12. Converts childAndParentsRelationships to ParentChild
  it("converts childAndParentsRelationships to ParentChild entries", async () => {
    mockOk(WITH_RELATIVES);
    const result = await personReadTool({ personId: "KNDX-MKG", relatives: true }, LOCAL);
    const pc = result.relationships.filter((r) => r.type === "ParentChild");
    expect(pc.length).toBeGreaterThan(0);
    const aug = pc.find(
      (r) => r.parent === "KNDX-MFX" && r.child === "KNDX-MKG",
    );
    expect(aug).toBeDefined();
  });

  // 13. Converts couple relationships with marriage facts
  it("converts couple relationships with marriage facts", async () => {
    mockOk(WITH_RELATIVES);
    const result = await readFull({ personId: "KNDX-MKG", relatives: true }, LOCAL);
    const couples = result.relationships.filter((r) => r.type === "Couple");
    expect(couples).toHaveLength(1);
    expect(couples[0].person1).toBe("KNDX-MKG");
    expect(couples[0].person2).toBe("KNZC-6QV");
    expect(couples[0].facts).toBeDefined();
    expect(couples[0].facts?.[0].type).toBe("Marriage");
    expect(couples[0].facts?.[0].date).toBe("6 January 1759");
    expect(couples[0].facts?.[0].standard_date).toBe("6 Jan 1759");
  });

  // 14. Keeps all relationships (no focal-person filtering)
  it("keeps all relationships even when not involving the focal person", async () => {
    // The intent of this test is that a relationship BETWEEN OTHER RETURNED
    // PEOPLE is kept — it is not about the focal person at all. It originally
    // expressed that with two ids absent from persons[], which conflated
    // "not involving the focal person" with "dangling". Both endpoints are now
    // returned persons, so it tests the thing it names; the dangling case is
    // asserted separately below.
    const withExtra: FSTreeResponse = {
      ...WITH_RELATIVES,
      childAndParentsRelationships: [
        ...(WITH_RELATIVES.childAndParentsRelationships ?? []),
        {
          parent1: { resourceId: "KNDX-MFX" },
          child: { resourceId: "KNZC-6QV" },
        },
      ],
    };
    mockOk(withExtra);
    const result = await personReadTool({ personId: "KNDX-MKG", relatives: true }, LOCAL);
    const extraneous = result.relationships.find(
      (r) =>
        r.type === "ParentChild" &&
        r.parent === "KNDX-MFX" &&
        r.child === "KNZC-6QV",
    );
    expect(extraneous).toBeDefined();
  });

  it("drops a relationship whose endpoint is not a returned person", async () => {
    // FamilySearch's relationship arrays reach one hop further than persons[].
    // An unresolvable endpoint is a HARD validator error and project_create —
    // which never calls sanitizeTree — refuses the ENTIRE write, so the edge
    // cannot be passed through.
    const withDangling: FSTreeResponse = {
      ...WITH_RELATIVES,
      childAndParentsRelationships: [
        ...(WITH_RELATIVES.childAndParentsRelationships ?? []),
        { parent1: { resourceId: "OTHR-PRT" }, child: { resourceId: "OTHR-CHD" } },
      ],
    };
    mockOk(withDangling);
    const result = await personReadTool({ personId: "KNDX-MKG", relatives: true }, LOCAL);
    const ids = new Set(result.persons.map((p) => p.id));
    for (const r of result.relationships) {
      for (const endpoint of [r.parent, r.child, r.person1, r.person2]) {
        if (endpoint !== undefined) expect(ids.has(endpoint)).toBe(true);
      }
    }
    expect(
      result.relationships.some((r) => r.parent === "OTHR-PRT"),
    ).toBe(false);
  });

  // 15. Extracts subtype from parent facts
  it("extracts subtype from parent facts (Biological, Step, etc.)", async () => {
    mockOk(WITH_RELATIVES);
    const result = await personReadTool({ personId: "KNDX-MKG", relatives: true }, LOCAL);
    const aug = result.relationships.find(
      (r) =>
        r.type === "ParentChild" &&
        r.parent === "KNDX-MFX" &&
        r.child === "KNDX-MKG",
    );
    expect(aug?.subtype).toBe("Biological");
  });

  // 16. Omits subtype when parent facts are absent
  it("omits subtype when parent facts are absent", async () => {
    const noFacts: FSTreeResponse = {
      persons: [
        { id: "P", living: false, gender: { type: "http://gedcomx.org/Male" }, names: [{ nameForms: [{ parts: [{ type: "http://gedcomx.org/Given", value: "P" }, { type: "http://gedcomx.org/Surname", value: "X" }] }] }] },
        { id: "C", living: false, gender: { type: "http://gedcomx.org/Male" }, names: [{ nameForms: [{ parts: [{ type: "http://gedcomx.org/Given", value: "C" }, { type: "http://gedcomx.org/Surname", value: "X" }] }] }] },
      ],
      childAndParentsRelationships: [
        { parent1: { resourceId: "P" }, child: { resourceId: "C" } },
      ],
    };
    mockOk(noFacts);
    const result = await personReadTool({ personId: "C", relatives: true }, LOCAL);
    const pc = result.relationships.find((r) => r.type === "ParentChild");
    expect(pc?.subtype).toBeUndefined();
  });

  // 17. Extracts prefix and suffix from name parts
  it("extracts prefix and suffix from name parts", async () => {
    mockOk(PERSON_ONLY);
    const result = await personReadTool({ personId: "KNDX-MKG" }, LOCAL);
    expect(result.persons[0].names[0].prefix).toBe("President");
    expect(result.persons[0].names[0].suffix).toBe("Jr.");
  });

  // 18. Includes notes on sources when present
  it("collects notes onto sources when present", async () => {
    mockOk(WITH_SOURCES);
    const result = await readFull({
      personId: "KNDX-MKG",
      sourceDescriptions: true,
    }, LOCAL);
    const s = result.sources.find((x) => x.id === "7X6N-4WR");
    expect(s?.notes).toEqual(["Note 1", "Note 2"]);
    // Source without notes shouldn't have the field at all.
    const noNotes = result.sources.find((x) => x.id === "Q1KF-5FS");
    expect(noNotes?.notes).toBeUndefined();
  });

  // 19. Throws auth error when not authenticated
  it("propagates auth errors from getValidToken", async () => {
    mockedGetValidToken.mockRejectedValueOnce(
      new Error("Call the login tool to authenticate."),
    );
    await expect(personReadTool({ personId: "X" }, LOCAL)).rejects.toThrow(
      /login tool/,
    );
  });

  // 20. Throws on 404
  it("throws on 404 person-not-found", async () => {
    mockStatus(404);
    await expect(personReadTool({ personId: "ZZZZ-ZZZ" }, LOCAL)).rejects.toThrow(
      /not found in the FamilySearch Family Tree/,
    );
  });

  // 21. Throws on 410
  it("throws on 410 person-deleted", async () => {
    mockStatus(410);
    await expect(personReadTool({ personId: "X" }, LOCAL)).rejects.toThrow(
      /has been deleted/,
    );
  });

  // #4865: a person FamilySearch does not hold is an answer; a 403 (also Imperva's
  // block) and a 5xx are faults.
  it("raises 404 and 410 as RoutineAnswer, and 403 and 401 as plain errors (#4865)", async () => {
    for (const [status, routine] of [[404, true], [410, true], [403, false], [401, false]] as const) {
      mockFetch.mockReset();
      mockFetch.mockResolvedValue({ ok: false, status, statusText: "x", json: () => Promise.resolve({}), headers: new Headers() });
      const err = await personReadTool({ personId: "X" }, LOCAL).catch((e: unknown) => e);
      expect(err, String(status)).toBeInstanceOf(Error);
      expect(err instanceof RoutineAnswer, String(status)).toBe(routine);
    }
  });

  // 22. Throws on 403 restricted
  it("throws on 403 restricted person", async () => {
    mockStatus(403);
    await expect(personReadTool({ personId: "X" }, LOCAL)).rejects.toThrow(
      /restricted and cannot be viewed/,
    );
  });

  // 23. Follows 301 redirect
  it("follows 301 redirect to the new person ID", async () => {
    mockStatus(
      301,
      "https://api.familysearch.org/platform/tree/persons/GDZW-NZZ",
    );
    mockOk({
      persons: [
        {
          id: "GDZW-NZZ",
          living: false,
          gender: { type: "http://gedcomx.org/Male" },
          names: [
            {
              nameForms: [
                {
                  parts: [
                    { type: "http://gedcomx.org/Given", value: "Resolved" },
                    { type: "http://gedcomx.org/Surname", value: "Person" },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const result = await personReadTool({ personId: "K2QT-J56" }, LOCAL);
    expect(result.persons[0].id).toBe("GDZW-NZZ");
    // The 301 and the redirected read; the memories leg is another endpoint.
    expect(treeReads()).toHaveLength(2);
  });

  // 24. Returns living=true on 204 response
  it("returns a stub person with living:true on 204", async () => {
    mockStatus(204);
    const result = await personReadTool({ personId: "PQD1-2T4" }, LOCAL);
    expect(result.persons).toHaveLength(1);
    expect(result.persons[0].id).toBe("PQD1-2T4");
    expect(result.persons[0].living).toBe(true);
    expect(result.persons[0].facts).toBeUndefined();
    expect(result.relationships).toEqual([]);
    expect(result.sources).toEqual([]);
  });

  // 25. Throws on 401 with re-authentication guidance
  it("throws on 401 with login guidance", async () => {
    mockStatus(401);
    await expect(personReadTool({ personId: "X" }, LOCAL)).rejects.toThrow(/login tool/);
  });

  it("throws on 401 with the reconnect instruction in hosted mode, never login", async () => {
    mockStatus(401);
    await expect(personReadTool({ personId: "X" }, bearerPrincipal("tok"))).rejects.toThrow(HOSTED_REAUTH_INSTRUCTION);
  });

  // 25a. Recovery: 429 then 200 → returns the successful result
  it("recovers from a transient 429 and returns the person", async () => {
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
        json: () => Promise.resolve(PERSON_ONLY),
        headers: new Headers(),
      });
    const result = await personReadTool({ personId: "KNDX-MKG" }, LOCAL);
    expect(result.persons[0].id).toBe("KNDX-MKG");
    // The 429 and its retry.
    expect(treeReads()).toHaveLength(2);
  });

  // 26. Rejects an empty personId before making any request
  it("rejects an empty personId without fetching", async () => {
    await expect(personReadTool({ personId: "  " }, LOCAL)).rejects.toThrow(
      /non-empty personId/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // 27. Surfaces the canonical ARK lifted from the Persistent identifier
  it("surfaces ark from the Persistent identifier", async () => {
    mockOk(MULTI_NAME);
    const result = await readFull({ personId: "KNDX-MKG" }, LOCAL);
    expect(result.persons[0].ark).toBe("ark:/61903/4:1:KNDX-MKG");
  });

  // 28. Omits ark entirely when FS supplies no Persistent identifier
  it("omits ark when no Persistent identifier is present", async () => {
    mockOk(PERSON_ONLY);
    const result = await personReadTool({ personId: "KNDX-MKG" }, LOCAL);
    expect(result.persons[0].ark).toBeUndefined();
    expect("ark" in result.persons[0]).toBe(false);
  });

  // 29. Keeps every name FS returned, not just the first
  it("keeps all names rather than collapsing to the first", async () => {
    mockOk(MULTI_NAME);
    const result = await personReadTool({ personId: "KNDX-MKG" }, LOCAL);
    expect(result.persons[0].names).toHaveLength(2);
    expect(result.persons[0].names.map((n) => n.given)).toEqual([
      "George",
      "Georgie",
    ]);
  });

  // 30. Preferred name lands first and keeps its flag; alternates do not
  it("orders the preferred name first and flags only it", async () => {
    mockOk(MULTI_NAME);
    const [person] = (await readFull({ personId: "KNDX-MKG" }, LOCAL)).persons;
    expect(person.names[0].preferred).toBe(true);
    expect(person.names[0].type).toBe("BirthName");
    expect(person.names[1].preferred).toBeUndefined();
    expect(person.names[1].type).toBe("AlsoKnownAs");
  });

  // 31. Prefix/suffix are carried per name, not only on the first
  it("carries prefix and suffix on the name that has them", async () => {
    mockOk(MULTI_NAME);
    const [person] = (await personReadTool({ personId: "KNDX-MKG" }, LOCAL)).persons;
    expect(person.names[0].prefix).toBe("President");
    expect(person.names[0].suffix).toBe("Jr.");
    expect(person.names[1].prefix).toBeUndefined();
    expect(person.names[1].suffix).toBeUndefined();
  });

  // 32. Name id carries through (the name subschema requires it), and is
  // omitted rather than faked when FS supplies none.
  it("carries the name id through, omitting it when absent", async () => {
    mockOk(MULTI_NAME);
    const [person] = (await readFull({ personId: "KNDX-MKG" }, LOCAL)).persons;
    expect(person.names[0].id).toBe("name-birth-1");
    expect(person.names[1].id).toBeUndefined();
    expect("id" in person.names[1]).toBe(false);
  });

  // 33. names is required with minItems 1 — a nameless person keeps the stub
  it("falls back to one empty name when FS returns none", async () => {
    const nameless: FSTreeResponse = {
      persons: [
        { id: "X", living: false, gender: { type: "http://gedcomx.org/Unknown" } },
      ],
    };
    mockOk(nameless);
    const result = await personReadTool({ personId: "X" }, LOCAL);
    expect(result.persons[0].names).toEqual([{ given: "", surname: "" }]);
  });

  // 34. #2002 acceptance: a RELATIVE whose initials-only alternate precedes the
  // preferred full name keeps the full name at names[0]. Guards the #1318
  // reorder at the tool layer, which had no coverage — without it the tool
  // returns "R B Torrance", the exact symptom the alpha tester reported.
  it("keeps the preferred full name first for a relative with an initials alternate", async () => {
    mockOk(RELATIVE_INITIALS_ALTERNATE);
    const result = await readFull({
      personId: "LHKH-XKK",
      relatives: true,
    }, LOCAL);
    const rel = result.persons.find((p) => p.id === "LZPL-493");
    expect(rel).toBeDefined();
    expect(rel!.names[0].given).toBe("Robert Blake");
    expect(rel!.names[0].surname).toBe("Torrance");
    expect(rel!.names[0].preferred).toBe(true);
  });

  // 35. The alternates are kept, not discarded — including the initials form
  // the tester saw. Relative order within the non-preferred group is stable.
  it("keeps a relative's initials alternate behind the preferred name", async () => {
    mockOk(RELATIVE_INITIALS_ALTERNATE);
    const result = await readFull({
      personId: "LHKH-XKK",
      relatives: true,
    }, LOCAL);
    const rel = result.persons.find((p) => p.id === "LZPL-493")!;
    expect(rel.names).toHaveLength(3);
    expect(rel.names.map((n) => n.given)).toEqual([
      "Robert Blake",
      "R B",
      "Blake",
    ]);
    // Only the FS-preferred name carries the flag.
    expect(rel.names.filter((n) => n.preferred === true)).toHaveLength(1);
  });

  // 36. A relative carries its own ark — the only field that survives the
  // caller's re-ID to local ids still pointing at the FamilySearch person.
  it("emits ark for a relative, not just the anchor", async () => {
    mockOk(RELATIVE_INITIALS_ALTERNATE);
    const result = await readFull({
      personId: "LHKH-XKK",
      relatives: true,
    }, LOCAL);
    expect(result.persons.find((p) => p.id === "LHKH-XKK")!.ark).toBe(
      "ark:/61903/4:1:LHKH-XKK",
    );
    expect(result.persons.find((p) => p.id === "LZPL-493")!.ark).toBe(
      "ark:/61903/4:1:LZPL-493",
    );
  });

  // 37. An anchor already preferred-first is left alone — the reorder is
  // stable, not an unconditional rotation.
  it("leaves an already-preferred-first anchor in place", async () => {
    mockOk(RELATIVE_INITIALS_ALTERNATE);
    const result = await readFull({
      personId: "LHKH-XKK",
      relatives: true,
    }, LOCAL);
    const anchor = result.persons.find((p) => p.id === "LHKH-XKK")!;
    expect(anchor.names.map((n) => n.given)).toEqual(["Clorinda", "C"]);
    expect(anchor.names[0].preferred).toBe(true);
  });
});

// ─── Sibling fan-out (issue #1689 Half 1) ─────────────────────────────────

/**
 * Siblings are a SECOND hop — FamilySearch returns a person's parents but not
 * their brothers and sisters, so each parent must be read. One test per trap
 * the card names, plus the two the mapping turned up: a Couple edge fails
 * project_create the same way a ParentChild one does, and a child can have
 * more than two parents.
 *
 * Routing is by URL, never by call order: the parent reads run concurrently.
 */
describe("personReadTool — sibling fan-out", () => {
  const SUBJECT = "KNDX-MKG";
  const DAD = "DAD-001";
  const MUM = "MUM-002";

  const person = (id: string, name: string, living = false) => ({
    id,
    living,
    names: [{ nameForms: [{ fullText: name }] }],
    facts: [],
  });

  const capr = (child: string, parent1?: string, parent2?: string) => ({
    ...(parent1 ? { parent1: { resourceId: parent1 } } : {}),
    ...(parent2 ? { parent2: { resourceId: parent2 } } : {}),
    child: { resourceId: child },
  });

  /** The subject's own read: subject plus both parents. */
  const subjectBody = (parents: string[] = [DAD, MUM]): FSTreeResponse => ({
    persons: [
      person(SUBJECT, "Subject Person"),
      ...parents.map((p) => person(p, `Parent ${p}`)),
    ],
    relationships: [],
    childAndParentsRelationships: [capr(SUBJECT, parents[0], parents[1])],
  });

  /** Route by URL so concurrent parent reads cannot be order-dependent. */
  function route(bodies: Record<string, FSTreeResponse | number>) {
    mockFetch.mockImplementation((url: string) => {
      const u = String(url);
      for (const [pid, body] of Object.entries(bodies)) {
        if (!u.includes(`/${pid}`)) continue;
        if (typeof body === "number") {
          return Promise.resolve({
            ok: body >= 200 && body < 300,
            status: body,
            json: () => Promise.reject(new Error("no body")),
            headers: new Headers(),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(body),
          headers: new Headers(),
        });
      }
      return Promise.reject(new TypeError(`unrouted ${u}`));
    });
  }

  it("makes ZERO extra calls when the subject has no parents", async () => {
    mockFetch.mockImplementation(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            persons: [person(SUBJECT, "Orphan Person")],
            relationships: [],
            childAndParentsRelationships: [],
          }),
        headers: new Headers(),
      }),
    );
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    expect(out.persons.map((p) => p.id)).toEqual([SUBJECT]);
    expect(treeReads()).toHaveLength(1);
  });

  it("relatives: false does not suppress the fan-out", async () => {
    route({ [SUBJECT]: subjectBody() });
    await personReadTool({ personId: SUBJECT, relatives: false }, LOCAL);
    const reads = treeReads();
    expect(reads.some((u) => u.includes(`/${DAD}`))).toBe(true);
    expect(reads.some((u) => u.includes(`/${MUM}`))).toBe(true);
  });

  it("imports full siblings and links them to both parents", async () => {
    const sib = "SIB-100";
    route({
      [SUBJECT]: subjectBody(),
      [DAD]: {
        persons: [person(DAD, "Dad"), person(sib, "Full Sibling"), person(SUBJECT, "Subject Person")],
        relationships: [],
        childAndParentsRelationships: [capr(sib, DAD, MUM), capr(SUBJECT, DAD, MUM)],
      },
      [MUM]: {
        persons: [person(MUM, "Mum"), person(sib, "Full Sibling")],
        relationships: [],
        childAndParentsRelationships: [capr(sib, DAD, MUM)],
      },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    expect(out.persons.map((p) => p.id).sort()).toEqual([DAD, MUM, SUBJECT, sib].sort());
    const edges = out.relationships
      .filter((r) => r.type === "ParentChild" && r.child === sib)
      .map((r) => r.parent)
      .sort();
    expect(edges).toEqual([DAD, MUM].sort());
  });

  it("dedupes a sibling reachable through BOTH parents", async () => {
    const sib = "SIB-100";
    route({
      [SUBJECT]: subjectBody(),
      [DAD]: {
        persons: [person(DAD, "Dad"), person(sib, "Shared Sibling")],
        relationships: [],
        childAndParentsRelationships: [capr(sib, DAD, MUM)],
      },
      [MUM]: {
        persons: [person(MUM, "Mum"), person(sib, "Shared Sibling")],
        relationships: [],
        childAndParentsRelationships: [capr(sib, DAD, MUM)],
      },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    expect(out.persons.filter((p) => p.id === sib)).toHaveLength(1);
    expect(
      out.relationships.filter((r) => r.type === "ParentChild" && r.child === sib),
    ).toHaveLength(2); // one per parent, not four
  });

  it("does NOT import grandparents, other spouses, or step-parents", async () => {
    const gran = "GRAN-900";
    const otherWife = "WIFE2-901";
    const halfSib = "HALF-902";
    route({
      [SUBJECT]: subjectBody([DAD]),
      [DAD]: {
        persons: [
          person(DAD, "Dad"),
          person(gran, "Grandparent"),
          person(otherWife, "Dad's other wife"),
          person(halfSib, "Half Sibling"),
        ],
        relationships: [],
        childAndParentsRelationships: [
          capr(DAD, gran),                 // the grandparent link
          capr(halfSib, DAD, otherWife),   // half-sibling via a co-parent
        ],
      },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    const ids = out.persons.map((p) => p.id);
    expect(ids).toContain(halfSib);
    expect(ids).not.toContain(gran);
    expect(ids).not.toContain(otherWife);
  });

  it("links a half-sibling to the SHARED parent only, leaving no dangling edge", async () => {
    const otherWife = "WIFE2-901";
    const halfSib = "HALF-902";
    route({
      [SUBJECT]: subjectBody([DAD]),
      [DAD]: {
        persons: [person(DAD, "Dad"), person(otherWife, "Other wife"), person(halfSib, "Half Sibling")],
        relationships: [],
        childAndParentsRelationships: [capr(halfSib, DAD, otherWife)],
      },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    const ids = new Set(out.persons.map((p) => p.id));
    // THE RULE, and its exact scope: every endpoint of every edge THE FAN-OUT
    // ADDS is in persons[]. validator.ts:1751/1756 make a dangling one a hard
    // error and project_create — which never calls sanitizeTree — refuses the
    // whole write. The subject's OWN edges are not covered by this and can
    // still dangle; that is pre-existing and separately tested.
    //
    // Scoped by child id rather than by looping every relationship: the loop
    // form read as a whole-output guarantee it does not make, and every fixture
    // in this block sets `relationships: []`, so the person1/person2 half of it
    // never evaluated anything at all.
    const fanOutEdges = out.relationships.filter(
      (r) => r.child === halfSib || r.parent === halfSib,
    );
    expect(fanOutEdges.length).toBeGreaterThan(0);
    for (const r of fanOutEdges) {
      for (const endpoint of [r.parent, r.child, r.person1, r.person2]) {
        if (endpoint !== undefined) expect(ids.has(endpoint)).toBe(true);
      }
    }
    const halfEdges = out.relationships.filter(
      (r) => r.type === "ParentChild" && r.child === halfSib,
    );
    expect(halfEdges.map((r) => r.parent)).toEqual([DAD]);
  });

  it("fans out to THREE parents, not just two", async () => {
    const third = "ADOPT-003";
    const sib = "SIB-100";
    route({
      [SUBJECT]: {
        persons: [SUBJECT, DAD, MUM, third].map((id) => person(id, `P ${id}`)),
        relationships: [],
        childAndParentsRelationships: [capr(SUBJECT, DAD, MUM), capr(SUBJECT, third)],
      },
      [DAD]: { persons: [person(DAD, "Dad")], relationships: [], childAndParentsRelationships: [] },
      [MUM]: { persons: [person(MUM, "Mum")], relationships: [], childAndParentsRelationships: [] },
      [third]: {
        persons: [person(third, "Adoptive"), person(sib, "Adoptive Sibling")],
        relationships: [],
        childAndParentsRelationships: [capr(sib, third)],
      },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    expect(out.persons.map((p) => p.id)).toContain(sib);
    // 1 subject read + 3 parent reads
    expect(treeReads()).toHaveLength(4);
  });

  for (const status of [204, 403, 404, 410, 429]) {
    it(`degrades to no siblings when a parent read returns ${status}`, async () => {
      route({ [SUBJECT]: subjectBody([DAD]), [DAD]: status });
      const out = await personReadTool(
        { personId: SUBJECT, relatives: true },
        LOCAL,
      );
      expect(out.persons.map((p) => p.id).sort()).toEqual([DAD, SUBJECT].sort());
    });
  }

  it("degrades to no siblings when a parent read throws", async () => {
    mockFetch.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes(`/${DAD}`)) return Promise.reject(new TypeError("network down"));
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(subjectBody([DAD])),
        headers: new Headers(),
      });
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    expect(out.persons.map((p) => p.id)).toContain(SUBJECT);
  });

  it("drops a Couple whose partner the response never returned", async () => {
    // Every other fixture in this block sets `relationships: []`, so nothing
    // here exercised a Couple at all. This one does, and it pins the honest
    // contract rather than the one the old loop appeared to assert: the
    // fan-out does not touch the subject's Couples, so a Couple naming a
    // person FamilySearch did not return still comes back dangling.
    const spouse = "SPOUSE-700";
    route({
      [SUBJECT]: {
        persons: [person(SUBJECT, "Subject Person"), person(DAD, "Dad")],
        relationships: [
          {
            type: "http://gedcomx.org/Couple",
            person1: { resourceId: SUBJECT },
            person2: { resourceId: spouse },
          },
        ],
        childAndParentsRelationships: [capr(SUBJECT, DAD)],
      },
      [DAD]: { persons: [person(DAD, "Dad")], relationships: [], childAndParentsRelationships: [] },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    // The spouse was never returned as a person, so the Couple would dangle —
    // and a dangling Couple fails project_create exactly as a dangling
    // ParentChild does (validator.ts:1777/1782). It is dropped.
    expect(out.persons.map((p) => p.id)).not.toContain(spouse);
    expect(out.relationships.some((r) => r.person2 === spouse)).toBe(false);
  });

  it("emits ONE edge per parent-child pair when a sibling carries two CAPRs", async () => {
    // A biological record plus an adoptive one name the same parent in two
    // differently-shaped CAPRs. Deduping per CAPR is the wrong granularity:
    // synthesizeParentChild expands one CAPR into one edge PER PARENT, so
    // {DAD,MUM} and {DAD} have distinct CAPR keys and emitted DAD->SIB twice.
    const sib = "SIB-100";
    route({
      [SUBJECT]: subjectBody(),
      [DAD]: {
        persons: [person(DAD, "Dad"), person(sib, "Sibling")],
        relationships: [],
        childAndParentsRelationships: [capr(sib, DAD, MUM), capr(sib, DAD)],
      },
      [MUM]: { persons: [person(MUM, "Mum")], relationships: [], childAndParentsRelationships: [] },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    const edges = out.relationships
      .filter((r) => r.type === "ParentChild" && r.child === sib)
      .map((r) => `${r.parent}->${r.child}`);
    expect(edges.filter((e) => e === `${DAD}->${sib}`)).toHaveLength(1);
    expect(edges.sort()).toEqual([`${DAD}->${sib}`, `${MUM}->${sib}`].sort());
  });

  it("strands NO person when the dropped edge came from the subject's own read", async () => {
    // @clack391 on #2593: `parentIdsOf` stops the FAN-OUT producing an
    // unattached person, but the fan-out is not the only source. Here the
    // subject's own read carries a Couple to a partner it never returned. The
    // edge is dropped by endpoint closure, and before `dropStrandedPersons` the
    // partner's spouse stayed in persons[] attached to nothing --
    // `validate_research_schema` checks edges against persons and has no
    // persons-to-edges rule, so nothing downstream objected.
    const SPOUSE = "SPOUSE-500";
    const GHOST = "NEVER-RETURNED-9";
    mockFetch.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true, status: 200, headers: new Headers(),
        json: () => Promise.resolve({
          persons: [person(SUBJECT, "Subject Person"), person(SPOUSE, "Spouse")],
          relationships: [
            { type: "http://gedcomx.org/Couple", person1: { resourceId: SPOUSE }, person2: { resourceId: GHOST } },
          ],
          childAndParentsRelationships: [],
        }),
      }),
    );
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    const linked = new Set<string>();
    for (const r of out.relationships) {
      for (const e of [r.parent, r.child, r.person1, r.person2]) if (e) linked.add(e);
    }
    expect(
      out.persons.map((p) => p.id).filter((id) => id !== SUBJECT && !linked.has(id)),
    ).toEqual([]);
    // the SUBJECT survives even with no relationships at all: an isolated
    // person is a valid read and returning nothing for them is the worse bug
    expect(out.persons.map((p) => p.id)).toContain(SUBJECT);
  });

  it("says so in notes[] when endpoint closure drops the subject's own parentage", async () => {
    // @chesworthrm's merge condition on #2593: endpoint closure replaced a loud
    // `project_create` refusal with a quiet partial loss, and "a quiet partial
    // loss of the subject's own parentage is worse than the refusal it replaces
    // if nobody can see it happened." COP is named as Patrick's parent in the
    // CAPR and has no person record, so that edge cannot be emitted.
    const COP = "COPARENT-900";
    route({
      [SUBJECT]: {
        persons: [person(SUBJECT, "Subject Person"), person(DAD, "Dad")],
        relationships: [],
        childAndParentsRelationships: [capr(SUBJECT, DAD, COP)],
      },
      [DAD]: { persons: [person(DAD, "Dad")], relationships: [], childAndParentsRelationships: [] },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    expect(out.notes).toBeDefined();
    expect(out.notes!.join(" ")).not.toContain("Dropped");
    // the second line is the one that matters: it is the SUBJECT's parent, not
    // some distant relative's, so the caller is told the parentage is missing
    expect(out.notes!.join(" ")).toContain("parent of the requested person");
    // and the dropped edge really is absent
    expect(out.relationships.some((r) => r.parent === COP)).toBe(false);
  });

  it("omits notes[] entirely on a clean read", async () => {
    // The key is absent, not empty: every caller that never triggers a drop
    // sees the unchanged three-key shape.
    route({
      [SUBJECT]: subjectBody(),
      [DAD]: { persons: [person(DAD, "Dad")], relationships: [], childAndParentsRelationships: [] },
      [MUM]: { persons: [person(MUM, "Mum")], relationships: [], childAndParentsRelationships: [] },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    expect(out.notes).toEqual([START_PROJECT_RULE]);
    expect(Object.keys(out).sort()).toEqual(["notes", "persons", "relationships", "sources"]);
  });

  it("holds the fan-out at FOUR parent reads in flight, and still reads all five", async () => {
    // SIBLING_FANOUT_CONCURRENCY = 4 is justified by a corpus measurement (4
    // children with 3 parents, 3 with 4) and, as @aghadiayeamayanvboernest
    // said on #2593 and the self-review restated, NOTHING drove it: 4 -> 2 and
    // even 4 -> 1 passed the whole 3961-test suite. A cap cannot be caught by
    // asserting on output -- lowering it serialises the same reads and returns
    // the same tree -- so this measures the only thing a cap changes, which is
    // PEAK CONCURRENCY. Five parents, so the cap has something to bite on.
    const PARENTS = ["P-1", "P-2", "P-3", "P-4", "P-5"];
    let inFlight = 0;
    let peak = 0;
    mockFetch.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes(`/${SUBJECT}`)) {
        return Promise.resolve({
          ok: true, status: 200, headers: new Headers(),
          json: () => Promise.resolve({
            persons: [person(SUBJECT, "Subject Person"), ...PARENTS.map((x) => person(x, `P ${x}`))],
            relationships: [],
            childAndParentsRelationships: [
              capr(SUBJECT, PARENTS[0], PARENTS[1]),
              capr(SUBJECT, PARENTS[2], PARENTS[3]),
              capr(SUBJECT, PARENTS[4]),
            ],
          }),
        });
      }
      const pid = PARENTS.find((x) => u.includes(`/${x}`));
      if (!pid) {
        return Promise.resolve({
          ok: true, status: 200, headers: new Headers(),
          json: () => Promise.resolve({ persons: [], relationships: [], childAndParentsRelationships: [] }),
        });
      }
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      return new Promise((resolve) => {
        setTimeout(() => {
          inFlight -= 1;
          resolve({
            ok: true, status: 200, headers: new Headers(),
            json: () => Promise.resolve({
              persons: [person(pid, `P ${pid}`)],
              relationships: [],
              childAndParentsRelationships: [],
            }),
          });
        }, 5);
      });
    });
    await personReadTool({ personId: SUBJECT, relatives: true }, LOCAL);
    for (const pid of PARENTS) {
      expect(mockFetch.mock.calls.some(([u]) => String(u).includes(`/${pid}`))).toBe(true);
    }
    expect(peak).toBe(4);
  });

  it("adds NO person the fan-out cannot link — a co-parent with no person record", async () => {
    // Reported on #2593 review, 2026-09-21, and reproduced before fixing.
    // FamilySearch names a parent in a CAPR without returning their person
    // record. The fan-out read that parent anyway, imported their OTHER
    // children, and `pruneCaprs` then dropped every edge from them for want of
    // the parent endpoint -- while the children STAYED. `dropDanglingEdges`
    // filters relationships and never removes a person, and the validator has
    // no persons->edges rule, so real half-siblings carrying real arks landed
    // in the user's tree attached to nobody. Observed exactly:
    //   persons  ["KNDX-MKG","DAD-001","HALF-100","HALF-101"]
    //   edges    [DAD-001 -> KNDX-MKG]
    //   orphans  ["HALF-100","HALF-101"]
    const COP = "COPARENT-900";
    route({
      [SUBJECT]: {
        // DAD has a person record; COP is named in the CAPR and has none.
        persons: [person(SUBJECT, "Subject Person"), person(DAD, "Dad")],
        relationships: [],
        childAndParentsRelationships: [capr(SUBJECT, DAD, COP)],
      },
      [DAD]: { persons: [person(DAD, "Dad")], relationships: [], childAndParentsRelationships: [] },
      [COP]: {
        persons: [person(COP, "Co-parent"), person("HALF-100", "Half A"), person("HALF-101", "Half B")],
        relationships: [],
        childAndParentsRelationships: [capr("HALF-100", COP), capr("HALF-101", COP)],
      },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    const linked = new Set<string>();
    for (const r of out.relationships) {
      for (const e of [r.parent, r.child, r.person1, r.person2]) if (e) linked.add(e);
    }
    const orphans = out.persons
      .map((p) => p.id)
      .filter((id) => id !== SUBJECT && !linked.has(id));
    expect(orphans).toEqual([]);
    // and the pointless request is not made at all
    expect(mockFetch.mock.calls.some(([u]) => String(u).includes(`/${COP}`))).toBe(false);
  });

  it("does not follow a merged parent's 301 once the read's clock has run out", async () => {
    // The follow is part of the fan-out, so it keeps the fan-out's rule: with
    // nothing left on the shared clock this parent yields no siblings, rather
    // than a read that can push the whole call past the bridge's 60s abort.
    const OLD_DAD = "DAD-001";
    const NEW_DAD = "DAD-NEW-7";
    const deadline = Date.now() + 10_000;
    const clock = vi.spyOn(Date, "now");
    mockFetch.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes(`/${SUBJECT}`)) {
        return Promise.resolve({
          ok: true, status: 200, headers: new Headers(),
          json: () => Promise.resolve({
            persons: [person(SUBJECT, "Subject Person"), person(OLD_DAD, "Dad")],
            relationships: [],
            childAndParentsRelationships: [capr(SUBJECT, OLD_DAD)],
          }),
        });
      }
      if (u.includes(`/${OLD_DAD}`)) {
        clock.mockReturnValue(deadline + 1);
        return Promise.resolve({
          ok: false, status: 301,
          headers: new Headers({ location: `https://api.familysearch.org/platform/tree/persons/${NEW_DAD}` }),
          json: () => Promise.reject(new Error("no body on a 301")),
        });
      }
      return Promise.resolve({
        ok: true, status: 200, headers: new Headers(),
        json: () => Promise.resolve({ persons: [], relationships: [], childAndParentsRelationships: [] }),
      });
    });
    try {
      const { result } = await readPerson(SUBJECT, { deadline }, LOCAL);
      expect(result.persons[0].id).toBe(SUBJECT);
      expect(mockFetch.mock.calls.some(([u]) => String(u).includes(`/${NEW_DAD}`))).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("follows a merged parent's 301 instead of losing every sibling behind it", async () => {
    // The subject's own read follows 301 (`fetchAndConvert`); the fan-out
    // treated `status !== 200` as "no siblings from this parent", so a merged
    // parent -- routine, and absent from the spec's 403/404/410/429/204 list --
    // silently yielded none. #2593 review, 2026-09-21.
    const OLD_DAD = "DAD-001";
    const NEW_DAD = "DAD-NEW-7";
    const sib = "SIB-301";
    mockFetch.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes(`/${SUBJECT}`)) {
        return Promise.resolve({
          ok: true, status: 200, headers: new Headers(),
          json: () => Promise.resolve({
            persons: [person(SUBJECT, "Subject Person"), person(OLD_DAD, "Dad")],
            relationships: [],
            childAndParentsRelationships: [capr(SUBJECT, OLD_DAD)],
          }),
        });
      }
      if (u.includes(`/${NEW_DAD}`)) {
        return Promise.resolve({
          ok: true, status: 200, headers: new Headers(),
          json: () => Promise.resolve({
            persons: [person(NEW_DAD, "Dad"), person(sib, "Sibling")],
            relationships: [],
            childAndParentsRelationships: [capr(sib, NEW_DAD), capr(SUBJECT, NEW_DAD)],
          }),
        });
      }
      if (u.includes(`/${OLD_DAD}`)) {
        return Promise.resolve({
          ok: false, status: 301,
          headers: new Headers({ location: `https://api.familysearch.org/platform/tree/persons/${NEW_DAD}` }),
          json: () => Promise.reject(new Error("no body on a 301")),
        });
      }
      return Promise.resolve({
        ok: true, status: 200, headers: new Headers(),
        json: () => Promise.resolve({ persons: [], relationships: [], childAndParentsRelationships: [] }),
      });
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    // Present is not enough: the merged body's CAPRs name the SURVIVING id
    // while `known` is keyed on the id the subject's read used, so without the
    // remap the sibling arrives with its edge pruned -- i.e. as exactly the
    // orphan the test above forbids. Assert the LINK, not the person.
    expect(out.persons.map((p) => p.id)).toContain(sib);
    expect(
      out.relationships.some(
        (r) => r.type === "ParentChild" && r.parent === OLD_DAD && r.child === sib,
      ),
    ).toBe(true);
    const linked = new Set<string>();
    for (const r of out.relationships) {
      for (const e of [r.parent, r.child, r.person1, r.person2]) if (e) linked.add(e);
    }
    expect(
      out.persons.map((p) => p.id).filter((id) => id !== SUBJECT && !linked.has(id)),
    ).toEqual([]);
  });

  it("does not re-emit a SIBLING edge the subject's own read already carried", async () => {
    // `pruneCaprs` seeds its `seen` set from `edgeKeysOf(body)`. Nothing drove
    // that seeding: emptying it (`new Set<string>()`) left all 58 tests green.
    // The sibling case below is what it is actually for, and it is reachable --
    // `childAndParentsRelationships` reaches ONE HOP FURTHER than `persons[]`,
    // so the subject's own read can already name a sibling's parentage, which
    // the parent read then names again. The neighbouring test does not cover
    // it: there the echoed CAPR has `child === pid`, which the merge loop
    // skips outright, so the dedup never runs at all.
    const sib = "SIB-200";
    route({
      [SUBJECT]: {
        persons: [SUBJECT, DAD, MUM, sib].map((id) => person(id, `P ${id}`)),
        relationships: [],
        childAndParentsRelationships: [capr(SUBJECT, DAD, MUM), capr(sib, DAD, MUM)],
      },
      [DAD]: {
        persons: [person(DAD, "Dad"), person(sib, "Sibling")],
        relationships: [],
        childAndParentsRelationships: [capr(sib, DAD, MUM)],
      },
      [MUM]: { persons: [person(MUM, "Mum")], relationships: [], childAndParentsRelationships: [] },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    const edges = out.relationships
      .filter((r) => r.type === "ParentChild" && r.child === sib)
      .map((r) => `${r.parent}->${r.child}`);
    expect(edges.filter((e) => e === `${DAD}->${sib}`)).toHaveLength(1);
    expect(edges.sort()).toEqual([`${DAD}->${sib}`, `${MUM}->${sib}`].sort());
  });

  it("does not re-emit an edge the subject's own read already carried", async () => {
    route({
      [SUBJECT]: subjectBody([DAD]),
      [DAD]: {
        persons: [person(DAD, "Dad"), person(SUBJECT, "Subject Person")],
        relationships: [],
        // the subject's own parentage, echoed back by the parent's read
        childAndParentsRelationships: [capr(SUBJECT, DAD)],
      },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    expect(
      out.relationships.filter(
        (r) => r.type === "ParentChild" && r.child === SUBJECT && r.parent === DAD,
      ),
    ).toHaveLength(1);
  });

  it("harvests a child of THIS parent only — not one the other parent's read owns", async () => {
    // Discriminates isChildOf from pruneCaprs, which otherwise masks it: a
    // maternal half-sibling appears in Dad's payload as a CAPR naming Mum, and
    // Mum's own read FAILS. Harvesting them from Dad's body would claim a
    // sibling on the strength of a read that never succeeded — and the edge
    // would survive pruning, because Mum IS in persons[].
    const mumOnlyChild = "MUMKID-500";
    mockFetch.mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes(`/${MUM}`)) return Promise.resolve({
        ok: false, status: 403, json: () => Promise.reject(new Error("restricted")), headers: new Headers(),
      });
      if (u.includes(`/${DAD}`)) return Promise.resolve({
        ok: true, status: 200, headers: new Headers(),
        json: () => Promise.resolve({
          persons: [person(DAD, "Dad"), person(MUM, "Mum"), person(mumOnlyChild, "Mum's child by another")],
          relationships: [],
          // child of MUM, NOT of DAD
          childAndParentsRelationships: [capr(mumOnlyChild, MUM)],
        }),
      });
      return Promise.resolve({
        ok: true, status: 200, headers: new Headers(),
        json: () => Promise.resolve(subjectBody()),
      });
    });

    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    expect(out.persons.map((p) => p.id)).not.toContain(mumOnlyChild);
  });

  it("skips a sibling whose person record the parent response omitted", async () => {
    const ghost = "GHOST-777";
    route({
      [SUBJECT]: subjectBody([DAD]),
      [DAD]: {
        persons: [person(DAD, "Dad")], // no record for the ghost child
        relationships: [],
        childAndParentsRelationships: [capr(ghost, DAD)],
      },
    });
    const out = await personReadTool(
      { personId: SUBJECT, relatives: true },
      LOCAL,
    );
    expect(out.persons.map((p) => p.id)).not.toContain(ghost);
    expect(
      out.relationships.some((r) => r.child === ghost || r.parent === ghost),
    ).toBe(false);
  });
});


describe("personReadTool — staging the read (#2944)", () => {
  let dir: string;
  beforeEach(async () => {
    const { mkdtemp } = await import("fs/promises");
    const { tmpdir } = await import("os");
    const { join } = await import("path");
    dir = await mkdtemp(join(tmpdir(), "person-read-stage-"));
  });
  afterEach(async () => {
    const { rm } = await import("fs/promises");
    await rm(dir, { recursive: true, force: true });
  });

  async function envelopeOf(ref: string) {
    const { readFile } = await import("fs/promises");
    const { join } = await import("path");
    return JSON.parse(await readFile(join(dir, ref), "utf8"));
  }

  it("stages the read when projectPath is given, and the staged document is what was returned", async () => {
    mockOk(WITH_RELATIVES);
    const out = await personReadTool(
      { personId: " KNDX-MKG ", relatives: true, projectPath: dir },
      LOCAL,
    );
    expect(out.staged).not.toBeNull();
    expect(out.staged!.resultsRef).toMatch(/^results\/\.staging\/[0-9a-f-]+\.json$/);
    expect(out.staged!.returnedCount).toBe(1);
    expect(out.stagingError).toBeUndefined();

    const envelope = await envelopeOf(out.staged!.resultsRef);
    expect(envelope.tool).toBe("person_read");
    expect(envelope.returned_count).toBe(1);
    expect(envelope.payload.query).toEqual({
      personId: "KNDX-MKG",
      relatives: true,
      sourceDescriptions: true,
    });
    expect(envelope.payload.results).toHaveLength(1);
    expect(envelope.payload.results[0].personId).toBe("KNDX-MKG");
    const { staged: _s, stagingError: _e, ...returned } = out;
    expect(envelope.payload.results[0].gedcomx).toEqual(returned);
  });

  it("does not stage without projectPath", async () => {
    mockOk(PERSON_ONLY);
    const out = await personReadTool({ personId: "KNDX-MKG" }, LOCAL);
    expect("staged" in out).toBe(false);
    expect("stagingError" in out).toBe(false);
  });

  it.each(["", "   "])("does not stage for a blank projectPath (%j)", async (blank) => {
    mockOk(PERSON_ONLY);
    const out = await personReadTool({ personId: "KNDX-MKG", projectPath: blank }, LOCAL);
    expect("staged" in out).toBe(false);
    expect("stagingError" in out).toBe(false);
  });

  it("a staging failure is non-fatal: the person still returns, with staged: null and the reason", async () => {
    const { writeFile } = await import("fs/promises");
    const { join } = await import("path");
    await writeFile(join(dir, "results"), "not a directory");
    mockOk(PERSON_ONLY);
    const out = await personReadTool({ personId: "KNDX-MKG", projectPath: dir }, LOCAL);
    expect(out.persons[0].id).toBe("KNDX-MKG");
    expect(out.staged).toBeNull();
    expect(out.stagingError).toMatch(/ENOTDIR|not a directory|EEXIST/i);
  });

  it("a projectPath that does not exist is a staging failure, not a scaffolded folder", async () => {
    const { join } = await import("path");
    const { existsSync } = await import("fs");
    const missing = join(dir, "no-such-project");
    mockOk(PERSON_ONLY);
    const out = await personReadTool({ personId: "KNDX-MKG", projectPath: missing }, LOCAL);
    expect(out.persons[0].id).toBe("KNDX-MKG");
    expect(out.staged).toBeNull();
    expect(out.stagingError).toMatch(/does not exist/);
    expect(existsSync(missing)).toBe(false);
  });

  // Issue #3384: an over-limit result reaches the model as a preview of the head
  // of `JSON.stringify(result)` (server.ts), so the ref must be the first key.
  it("serializes `staged` first, so the ref survives a truncated preview", async () => {
    mockOk(WITH_RELATIVES);
    const out = await personReadTool({ personId: "KNDX-MKG", projectPath: dir }, LOCAL);
    expect(Object.keys(out)[0]).toBe("staged");
    expect(JSON.stringify(out)).toMatch(/^\{"staged":\{"resultsRef":"results\/\.staging\/[0-9a-f-]+\.json"/);
  });

  it("serializes a staging failure first too: staged: null, then the reason", async () => {
    const { writeFile } = await import("fs/promises");
    const { join } = await import("path");
    await writeFile(join(dir, "results"), "not a directory");
    mockOk(PERSON_ONLY);
    const out = await personReadTool({ personId: "KNDX-MKG", projectPath: dir }, LOCAL);
    expect(JSON.stringify(out)).toMatch(/^\{"staged":null,"stagingError":"/);
  });

  it("keys the staged element by the post-redirect id for a merged person", async () => {
    mockStatus(301, "https://api.familysearch.org/platform/tree/persons/GDZW-NZZ");
    mockOk({
      persons: [
        {
          id: "GDZW-NZZ",
          living: false,
          gender: { type: "http://gedcomx.org/Male" },
          names: [{ nameForms: [{ parts: [{ type: "http://gedcomx.org/Given", value: "Resolved" }] }] }],
        },
      ],
    });
    const out = await personReadTool({ personId: "K2QT-J56", projectPath: dir }, LOCAL);
    const envelope = await envelopeOf(out.staged!.resultsRef);
    expect(envelope.payload.query.personId).toBe("K2QT-J56");
    expect(envelope.payload.results[0].personId).toBe("GDZW-NZZ");
  });
});

describe("personReadTool — a tree person id with projectPath (#2942)", () => {
  let dir: string;
  beforeEach(async () => {
    const { mkdtemp, writeFile } = await import("fs/promises");
    const { tmpdir } = await import("os");
    const { join } = await import("path");
    dir = await mkdtemp(join(tmpdir(), "person-read-tree-id-"));
    await writeFile(join(dir, "research.json"), "{}");
    await writeFile(
      join(dir, "tree.gedcomx.json"),
      JSON.stringify({
        persons: [
          { id: "I1", ark: "https://familysearch.org/ark:/61903/4:1:KNDX-MKG", names: [] },
          { id: "I2", names: [] },
          { id: "I3", ark: "https://familysearch.org/ark:/61903/1:1:QPRC-WPBZ", names: [] },
        ],
        relationships: [],
      }),
    );
  });
  afterEach(async () => {
    const { rm } = await import("fs/promises");
    await rm(dir, { recursive: true, force: true });
  });

  it("reads the FamilySearch profile the tree person's ark links to", async () => {
    mockOk(PERSON_ONLY);
    const out = await personReadTool({ personId: "I1", projectPath: dir }, LOCAL);
    expect(treeReads()).toHaveLength(1);
    expect(treeReads()[0]).toMatch(/\/tree\/persons\/KNDX-MKG(\?|$)/);
    expect(out.persons[0].id).toBe("KNDX-MKG");
  });

  it("reads a FamilySearch id as given, with projectPath, even when the tree does not hold it", async () => {
    mockOk(PERSON_ONLY);
    const out = await personReadTool({ personId: "KNDX-MKG", projectPath: dir }, LOCAL);
    expect(treeReads()[0]).toMatch(/\/tree\/persons\/KNDX-MKG(\?|$)/);
    expect(out.persons[0].id).toBe("KNDX-MKG");
  });

  it.each(["I2", "I3"])("a tree person with no 4:1: ark (%s) has no profile to read, and nothing is fetched", async (id) => {
    const err = await personReadTool({ personId: id, projectPath: dir }, LOCAL).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toBe(
      `Tree person '${id}' has no FamilySearch link (no 4:1: ark in tree.gedcomx.json), so there is no FamilySearch profile to read.`,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("an id the tree does not hold is not found in tree.gedcomx.json, and nothing is fetched", async () => {
    const err = await personReadTool({ personId: "I9", projectPath: dir }, LOCAL).catch((e) => e);
    expect(err).toBeInstanceOf(RoutineAnswer);
    expect(err.message).toMatch(/^Person 'I9' not found in tree\.gedcomx\.json\./);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("a tree person id with no projectPath goes to FamilySearch as given", async () => {
    mockStatus(404);
    const err = await personReadTool({ personId: "I1" }, LOCAL).catch((e) => e);
    expect(err.message).toBe("Person I1 not found in the FamilySearch Family Tree.");
    expect(treeReads()[0]).toMatch(/\/tree\/persons\/I1(\?|$)/);
  });
});

describe("personReadTool — person-level source refs (#2696)", () => {
  const TAG = (t: string) => ({ resource: `http://gedcomx.org/${t}` });
  /** Subject + one child. The subject's refs are `#` fragments (what FS sends
   *  for descriptions in this body); the child's is a full URL to a
   *  description FS does not return, measured live 2026-09-30. */
  const body = (): FSTreeResponse =>
    ({
      persons: [
        {
          ...WITH_SOURCES.persons![0],
          sources: [
            { description: "#7X6N-4WR", descriptionId: "7X6N-4WR", tags: [TAG("Name"), TAG("Birth")] },
            { description: "#Q1KF-5FS", descriptionId: "Q1KF-5FS" },
            { description: "#SD_METADATA_1", descriptionId: "SD_METADATA_1" },
          ],
        },
        {
          id: "KID-0001",
          living: false,
          gender: { type: "http://gedcomx.org/Female" },
          names: [{ nameForms: [{ fullText: "Kid Washington" }] }],
          sources: [
            {
              description: "https://api.familysearch.org/platform/sources/descriptions/ZZZZ-999",
              descriptionId: "ZZZZ-999",
            },
          ],
        },
      ],
      childAndParentsRelationships: [
        { parent1: { resourceId: "KNDX-MKG" }, child: { resourceId: "KID-0001" } },
      ],
      sourceDescriptions: WITH_SOURCES.sourceDescriptions,
    }) as unknown as FSTreeResponse;

  it("carries the subject's person-level sources, dropping refs to descriptions not returned", async () => {
    mockOk(body());
    const out = await personReadTool({ personId: "KNDX-MKG" }, LOCAL);
    const subject = out.persons.find((p) => p.id === "KNDX-MKG")!;
    // SD_* is filtered out of sources[], so its ref would dangle: dropped.
    expect(subject.sources).toEqual([{ ref: "7X6N-4WR" }, { ref: "Q1KF-5FS" }]);
    // The child's only ref points at a description not in this body.
    const kid = out.persons.find((p) => p.id === "KID-0001")!;
    expect(kid).toBeDefined();
    expect("sources" in kid).toBe(false);
    // Every person-level ref resolves in sources[].
    const ids = new Set(out.sources.map((s) => s.id));
    for (const p of out.persons) for (const r of p.sources ?? []) expect(ids.has(r.ref)).toBe(true);
  });

  it("never carries FamilySearch's tags or attribution onto a ref", async () => {
    mockOk(body());
    const out = await personReadTool({ personId: "KNDX-MKG" }, LOCAL);
    for (const p of out.persons) {
      for (const r of p.sources ?? []) {
        expect(Object.keys(r).every((k) => ["ref", "page", "quality"].includes(k))).toBe(true);
      }
    }
  });

  it("the living 204 stub is unchanged: no sources key on the person", async () => {
    mockStatus(204);
    const out = await personReadTool({ personId: "LIVE-001" }, LOCAL);
    expect(out.persons).toHaveLength(1);
    expect("sources" in out.persons[0]).toBe(false);
    expect(out.relationships).toEqual([]);
    expect(out.sources).toEqual([]);
  });
});

// ─── Issue #1689 Half 3 — relatives' attached sources ───────────────────────
//
// A relative arrives from the tree read with source REFS but no descriptions: the ref
// is a full URL to a description the body does not contain, so
// `keepResolvableSourceRefs` drops it. Half 3 fetches those descriptions and
// keeps the refs.
//
// WHY THESE TESTS EXIST AS A SEPARATE BLOCK. `mockOk` is `mockResolvedValueOnce`, so
// the relative-sources fetch in every OTHER test in this file falls through to an
// unmocked `fetch`, fail-softs, and changes nothing — which is correct, and is why all
// 76 of them stayed green when this feature landed. Green there is not evidence the
// feature works; only a test that mocks the second endpoint is.

describe("personReadTool relatives' attached sources (#1689 Half 3)", () => {
  /** A tree body whose child carries a URL-form ref to a description not in the body. */
  function bodyWithRelativeRef() {
    return {
      persons: [
        {
          id: "SUBJ-001",
          // LIVING on purpose. The memories phase runs only for a non-living subject,
          // and it would consume the next queued mock before the relative-sources
          // fetch ever reaches it — which is what made the first draft of these tests
          // fail with "res.text is not a function". Marking the subject living skips
          // that phase so each test's extra mocks belong to the feature under test.
          living: true,
          names: [{ nameForms: [{ parts: [{ type: "http://gedcomx.org/Given", value: "Ann" }] }] }],
          sources: [{ description: "#SUBJ-SRC", descriptionId: "SUBJ-SRC" }],
        },
        {
          id: "KID-0001",
          living: false,
          gender: { type: "http://gedcomx.org/Female" },
          names: [{ nameForms: [{ fullText: "Bea Child" }] }],
          sources: [
            {
              description: "https://api.familysearch.org/platform/sources/descriptions/REL-9AA",
              descriptionId: "REL-9AA",
            },
          ],
        },
      ],
      // `childAndParentsRelationships`, not `relationships` — the converter builds
      // ParentChild edges from the former, and a child reachable by neither is dropped
      // as stranded. The first draft used the latter and the child vanished before the
      // code under test ever saw it.
      childAndParentsRelationships: [
        { parent1: { resourceId: "SUBJ-001" }, child: { resourceId: "KID-0001" } },
      ],
      sourceDescriptions: [{ id: "SUBJ-SRC", titles: [{ value: "Subject's own source" }] }],
    } as never;
  }

  /** The per-person endpoint's answer for one relative. */
  function mockRelativeSources(descriptions: unknown[]): void {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ sourceDescriptions: descriptions }),
      headers: new Headers(),
    });
  }

  it("fetches a relative's descriptions and KEEPS the ref that used to be dropped", async () => {
    mockOk(bodyWithRelativeRef());
    mockRelativeSources([
      {
        id: "REL-9AA",
        titles: [{ value: "Marriage, of Liberty, Amite, Mississippi" }],
        // REALISTIC, not minimal. Live descriptions carry these, and an earlier version
        // of this test mocked neither -- so it could not see that the entries were being
        // built with `resource_type`/`coverage`, which are not allowed tree-source
        // fields and made `project_create` refuse the whole project.
        resourceType: "http://gedcomx.org/Record",
        coverage: [{ temporal: { original: "1860" } }],
      },
    ]);
    const out = await readFull({ personId: "SUBJ-001" }, LOCAL);

    // The description arrived as an ORDINARY sources[] entry — no discriminator.
    const rel = out.sources.find((s) => s.id === "REL-9AA");
    expect(rel).toBeDefined();
    expect(rel!.title).toMatch(/Mississippi/);

    // And the child's ref now resolves, where before this change it was dropped.
    const kid = out.persons.find((p) => p.id === "KID-0001")!;
    expect(kid.sources).toEqual([{ ref: "REL-9AA" }]);

    // Every person-level ref still resolves — the invariant test 29 protects.
    const ids = new Set(out.sources.map((s) => s.id));
    for (const p of out.persons) for (const r of p.sources ?? []) expect(ids.has(r.ref)).toBe(true);
  });

  it("the top level is still exactly {persons, relationships, sources}", async () => {
    // The 2026-08-21 no-discriminator ruling. A new key here is the thing the whole
    // "ordinary entries" shape exists to prevent.
    mockOk(bodyWithRelativeRef());
    mockRelativeSources([{ id: "REL-9AA", titles: [{ value: "x" }] }]);
    const out = await readFull({ personId: "SUBJ-001" }, LOCAL);
    expect(Object.keys(out).sort()).toEqual(["persons", "relationships", "sources"]);
  });

  it("a failed relative fetch returns the tree read unchanged, and does not throw", async () => {
    // Fail-soft: the tree read survives. NOT silent — the skipped relative is named
    // in top-level `notes[]` (asserted separately). This is what test 29 has been
    // exercising since the feature landed — the fetch falls through and nothing changes.
    mockOk(bodyWithRelativeRef());
    mockFetch.mockRejectedValueOnce(new Error("upstream down"));
    const out = await readFull({ personId: "SUBJ-001" }, LOCAL);
    expect(out.sources.map((s) => s.id)).toEqual(["SUBJ-SRC"]);
    const kid = out.persons.find((p) => p.id === "KID-0001")!;
    expect("sources" in kid).toBe(false);
  });

  it("a relative with no attached sources costs no call", async () => {
    // Only persons carrying a ref are worth a request; a tree of unsourced relatives
    // must not pay one each to discover that.
    const body = bodyWithRelativeRef();
    (body as { persons: Array<{ sources?: unknown }> }).persons[1].sources = undefined;
    mockOk(body);
    await readFull({ personId: "SUBJ-001" }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("a source shared by two relatives appears once", async () => {
    // Measured on a real subject (1 of 79 on KNDX-MKG). A repeated id in sources[]
    // breaks the tree write.
    const body = bodyWithRelativeRef() as { persons: Array<Record<string, unknown>>; relationships: unknown[] };
    body.persons.push({
      id: "KID-0002",
      living: false,
      gender: { type: "http://gedcomx.org/Male" },
      names: [{ nameForms: [{ fullText: "Cal Child" }] }],
      sources: [
        {
          description: "https://api.familysearch.org/platform/sources/descriptions/REL-9AA",
          descriptionId: "REL-9AA",
        },
      ],
    });
    (body as unknown as { childAndParentsRelationships: unknown[] }).childAndParentsRelationships.push({
      parent1: { resourceId: "SUBJ-001" },
      child: { resourceId: "KID-0002" },
    });
    mockOk(body as never);
    mockRelativeSources([{ id: "REL-9AA", titles: [{ value: "shared" }] }]);
    mockRelativeSources([{ id: "REL-9AA", titles: [{ value: "shared" }] }]);
    const out = await readFull({ personId: "SUBJ-001" }, LOCAL);
    expect(out.sources.filter((s) => s.id === "REL-9AA")).toHaveLength(1);
  });

  it("the subject's own sources are not re-fetched", async () => {
    // They are already in the tree body and resolve from it (17/17, 24/24 measured).
    // One relative carries a ref, so exactly one extra call — not two.
    mockOk(bodyWithRelativeRef());
    mockRelativeSources([{ id: "REL-9AA", titles: [{ value: "x" }] }]);
    await readFull({ personId: "SUBJ-001" }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const urls = mockFetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("KID-0001/sources"))).toBe(true);
    expect(urls.some((u) => u.includes("SUBJ-001/sources"))).toBe(false);
  });
});

// The inner fail-soft, tested directly. Through `personReadTool` it is invisible:
// `mergeRelativeSources` wraps the whole call in its own try/catch, so removing
// `fetchOne`'s catch leaves every test green (mutation-checked). What the inner one
// actually buys is PARTIAL success — one unreachable relative must not cost the
// sources of the others, which the outer catch alone would throw away.
describe("fetchRelativeSources partial failure (#1689 Half 3)", () => {
  it("one relative failing does not lose the others' sources", async () => {
    mockFetch.mockRejectedValueOnce(new Error("first relative unreachable"));
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ sourceDescriptions: [{ id: "GOOD-1", titles: [{ value: "kept" }] }] }),
      headers: new Headers(),
    });
    const { fetchRelativeSources } = await import("../../src/utils/relative-sources.js");
    const out = await fetchRelativeSources(["BAD-0001", "OK-0002"], LOCAL, Date.now() + 30_000);
    expect(out.descriptions.map((d) => d.id)).toEqual(["GOOD-1"]);
    expect(out.skipped).toEqual(["BAD-0001"]);
  });

  it("a relative past the deadline is skipped, not awaited", async () => {
    const { fetchRelativeSources } = await import("../../src/utils/relative-sources.js");
    const out = await fetchRelativeSources(["A", "B"], LOCAL, Date.now() - 1);
    expect(out.descriptions).toEqual([]);
    expect(out.skipped.sort()).toEqual(["A", "B"]);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// The shape that reaches `project_create`. These exist because tests 30-37 could not see
// the defect that mattered most: relatives' descriptions were being built with
// `simplifySourceDescription` alone, which emits `resource_type` and `coverage` and may
// omit `title`. `project_create` validates WITHOUT sanitizing, so one stray key refuses
// the whole project -- 180 validation errors on a real subject, and every mock passed.
describe("relatives' sources are shaped for the tree write (#1689 Half 3)", () => {
  function relativeBody() {
    return {
      persons: [
        {
          id: "SUBJ-001",
          living: true,
          names: [{ nameForms: [{ fullText: "Ann Subject" }] }],
          sources: [{ description: "#SUBJ-SRC", descriptionId: "SUBJ-SRC" }],
        },
        {
          id: "KID-0001",
          living: false,
          gender: { type: "http://gedcomx.org/Female" },
          names: [{ nameForms: [{ fullText: "Bea Child" }] }],
          sources: [
            {
              description: "https://api.familysearch.org/platform/sources/descriptions/REL-9AA",
              descriptionId: "REL-9AA",
            },
          ],
        },
      ],
      childAndParentsRelationships: [
        { parent1: { resourceId: "SUBJ-001" }, child: { resourceId: "KID-0001" } },
      ],
      sourceDescriptions: [{ id: "SUBJ-SRC", titles: [{ value: "Subject's own source" }] }],
    } as never;
  }

  it("carries no field the tree schema forbids", async () => {
    mockOk(relativeBody());
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          sourceDescriptions: [
            {
              id: "REL-9AA",
              titles: [{ value: "Marriage" }],
              resourceType: "http://gedcomx.org/Record",
              coverage: [{ temporal: { original: "1860" } }],
              citations: [{ value: "a citation" }],
              about: "https://familysearch.org/ark:/x",
            },
          ],
        }),
      headers: new Headers(),
    });
    const out = await readFull({ personId: "SUBJ-001" }, LOCAL);
    const rel = out.sources.find((s) => s.id === "REL-9AA")!;
    expect(rel).toBeDefined();
    // Exactly the keys `shapeSources` emits. `resource_type` and `coverage` are the two
    // that broke the write; asserting the whole key set catches the next one too.
    expect(Object.keys(rel).sort()).toEqual(["citation", "id", "title", "url"]);
  });

  it("gives a title-less description the empty-string title the write requires", async () => {
    mockOk(relativeBody());
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ sourceDescriptions: [{ id: "REL-9AA" }] }),
      headers: new Headers(),
    });
    const out = await readFull({ personId: "SUBJ-001" }, LOCAL);
    expect(out.sources.find((s) => s.id === "REL-9AA")!.title).toBe("");
  });

  it("drops an SD_* metadata entry a relative's read returns", async () => {
    mockOk(relativeBody());
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          sourceDescriptions: [
            { id: "SD_METADATA_9", titles: [{ value: "FS metadata" }] },
            { id: "REL-9AA", titles: [{ value: "Marriage" }] },
          ],
        }),
      headers: new Headers(),
    });
    const out = await readFull({ personId: "SUBJ-001" }, LOCAL);
    expect(out.sources.map((s) => s.id)).not.toContain("SD_METADATA_9");
    expect(out.sources.map((s) => s.id)).toContain("REL-9AA");
  });

  it("a source the subject already carries is not added twice", async () => {
    // The common case: a marriage record attached to both the subject and the spouse.
    mockOk(relativeBody());
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          sourceDescriptions: [{ id: "SUBJ-SRC", titles: [{ value: "Subject's own source" }] }],
        }),
      headers: new Headers(),
    });
    const out = await readFull({ personId: "SUBJ-001" }, LOCAL);
    expect(out.sources.filter((s) => s.id === "SUBJ-SRC")).toHaveLength(1);
  });
});

// A NON-LIVING subject, which is the real case: the memories phase runs, and it shares
// one deadline with this one. Run in sequence, memories can consume the whole budget --
// OCR waits it out -- after which every relative is skipped and the loss shows only on
// stderr. The relative read is therefore STARTED before the memories merge is awaited,
// so the two overlap. Every other test here uses a living subject precisely to keep the
// memories phase out of the way, which is why this one exists.
describe("relatives' sources on a non-living subject (#1689 Half 3)", () => {
  it("still arrive when the memories phase also runs", async () => {
    mockOk({
      persons: [
        {
          id: "DEAD-001",
          living: false,
          gender: { type: "http://gedcomx.org/Male" },
          names: [{ nameForms: [{ fullText: "Olde Subject" }] }],
          sources: [{ description: "#OWN-1", descriptionId: "OWN-1" }],
        },
        {
          id: "KID-0001",
          living: false,
          gender: { type: "http://gedcomx.org/Female" },
          names: [{ nameForms: [{ fullText: "Bea Child" }] }],
          sources: [
            {
              description: "https://api.familysearch.org/platform/sources/descriptions/REL-9AA",
              descriptionId: "REL-9AA",
            },
          ],
        },
      ],
      childAndParentsRelationships: [
        { parent1: { resourceId: "DEAD-001" }, child: { resourceId: "KID-0001" } },
      ],
      sourceDescriptions: [{ id: "OWN-1", titles: [{ value: "His own" }] }],
    } as never);
    // The relative read is issued before the memories merge is awaited, so it is the
    // next request out.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ sourceDescriptions: [{ id: "REL-9AA", titles: [{ value: "Marriage" }] }] }),
      headers: new Headers(),
    });
    // Whatever the memories phase then does, it fails soft and must not take the
    // relatives with it.
    mockFetch.mockRejectedValue(new Error("memories unavailable"));

    const out = await readFull({ personId: "DEAD-001" }, LOCAL);
    expect(out.sources.map((s) => s.id).sort()).toEqual(["OWN-1", "REL-9AA"]);
    const kid = out.persons.find((p) => p.id === "KID-0001")!;
    expect(kid.sources).toEqual([{ ref: "REL-9AA" }]);
  });
});

// Budget expiry has to be VISIBLE, not just logged. Review measured 11 of 12 relatives
// skipped in 3 of 10 runs on one subject when the tree read and fan-out ran slow — and
// with only a stderr line, the agent sees relatives with no attached sources, which is
// indistinguishable from relatives that genuinely have none. That is the #1948 blind
// spot this half exists to close, reopened by its own failure mode.
describe("a skipped relative is reported in the response (#1689 Half 3)", () => {
  function body() {
    return {
      persons: [
        {
          id: "SUBJ-001",
          living: true,
          names: [{ nameForms: [{ fullText: "Ann Subject" }] }],
          sources: [{ description: "#OWN-1", descriptionId: "OWN-1" }],
        },
        {
          id: "KID-0001",
          living: false,
          gender: { type: "http://gedcomx.org/Female" },
          names: [{ nameForms: [{ fullText: "Bea Child" }] }],
          sources: [
            {
              description: "https://api.familysearch.org/platform/sources/descriptions/REL-9AA",
              descriptionId: "REL-9AA",
            },
          ],
        },
      ],
      childAndParentsRelationships: [
        { parent1: { resourceId: "SUBJ-001" }, child: { resourceId: "KID-0001" } },
      ],
      sourceDescriptions: [{ id: "OWN-1", titles: [{ value: "Her own" }] }],
    } as never;
  }

  it("names the count in notes[] when a relative could not be read", async () => {
    mockOk(body());
    mockFetch.mockRejectedValueOnce(new Error("unreachable"));
    const out = await readFull({ personId: "SUBJ-001" }, LOCAL);
    expect(out.notes).toBeDefined();
    expect(out.notes!.join(" ")).toMatch(/1 of 1 relatives'.*could not be read/);
  });

  it("says nothing when every relative was read", async () => {
    // `notes[]` is "present only when something was silently dropped" (spec). A note on
    // the happy path would train the reader to ignore it.
    mockOk(body());
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ sourceDescriptions: [{ id: "REL-9AA", titles: [{ value: "x" }] }] }),
      headers: new Headers(),
    });
    const out = await readFull({ personId: "SUBJ-001" }, LOCAL);
    expect((out.notes ?? []).join(" ")).not.toMatch(/could not be read/);
  });

  it("a rejecting relative fetch does not take the process down", async () => {
    // NON-LIVING subject, and that is the whole point: the unhandled window only exists
    // while `mergeMemories` is being awaited, and a living subject skips that phase
    // entirely. With a living one this test passed even with the `.catch` deleted —
    // it failed on the missing note, not on the crash.
    //
    // `relativesPending` is created before `mergeMemories` is awaited, so between those
    // points it is unhandled: a rejection ends the PROCESS, not the read.
    //
    // A `null` ELEMENT is the trigger, and the distinction matters — a rejecting `json()`
    // does NOT reproduce it, because `fetchOne` catches that and returns null for a
    // normal skip. The null element throws in `fetchRelativeSources`'s own dedupe loop,
    // outside every catch, which is the path that escapes. Mutation-checked: the
    // rejecting-`json()` version left the missing `.catch` undetected.
    const nonLiving = body() as unknown as { persons: Array<Record<string, unknown>> };
    nonLiving.persons[0].living = false;
    nonLiving.persons[0].gender = { type: "http://gedcomx.org/Female" };
    mockOk(nonLiving as never);
    // The relative read is issued BEFORE the memories merge is awaited, so it is the
    // next request out. A `null` element throws in the dedupe loop, outside every catch.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ sourceDescriptions: [null] }),
      headers: new Headers(),
    });
    // Whatever the memories phase then does fails soft.
    mockFetch.mockRejectedValue(new Error("memories unavailable"));

    const out = await readFull({ personId: "SUBJ-001" }, LOCAL);
    expect(out.sources.map((s) => s.id)).toEqual(["OWN-1"]);
    expect(out.notes!.join(" ")).toMatch(/could not be read/);
  });
});

// The subject is `persons[0]`, GUARANTEED rather than inherited from FamilySearch's
// order. source-evaluation depends on it to tell the subject's own sources from the
// relatives' — and after a 301 the id the caller passed names nobody in the response,
// so the id cannot be the discriminator.
//
// Review proved this was untested: `if (false && subjectAt > 0)` left all 2544 tool
// tests green, because every other fixture happens to list the subject first. This one
// lists it SECOND, which is the only way the reorder is exercised at all.
describe("the subject is persons[0] (#1689 Half 3)", () => {
  it("moves the subject to the front when upstream lists it second", async () => {
    mockOk({
      persons: [
        {
          id: "KID-0001",
          living: false,
          gender: { type: "http://gedcomx.org/Female" },
          names: [{ nameForms: [{ fullText: "Bea Child" }] }],
        },
        {
          id: "SUBJ-001",
          living: true,
          names: [{ nameForms: [{ fullText: "Ann Subject" }] }],
        },
      ],
      childAndParentsRelationships: [
        { parent1: { resourceId: "SUBJ-001" }, child: { resourceId: "KID-0001" } },
      ],
      sourceDescriptions: [],
    } as never);
    const out = await personReadTool({ personId: "SUBJ-001" }, LOCAL);
    expect(out.persons[0].id).toBe("SUBJ-001");
    expect(out.persons.map((p) => p.id).sort()).toEqual(["KID-0001", "SUBJ-001"]);
  });

  it("holds for a MERGED subject, where the requested id names nobody", async () => {
    // The case the guarantee exists for: after a 301 the response carries the
    // post-redirect id, so "the person whose id I asked for" matches no entry.
    mockStatus(301, "https://api.familysearch.org/platform/tree/persons/GDZW-NZZ");
    mockOk({
      persons: [
        {
          id: "KID-0002",
          living: false,
          gender: { type: "http://gedcomx.org/Male" },
          names: [{ nameForms: [{ fullText: "Cal Child" }] }],
        },
        {
          id: "GDZW-NZZ",
          living: true,
          names: [{ nameForms: [{ fullText: "Merged Subject" }] }],
        },
      ],
      childAndParentsRelationships: [
        { parent1: { resourceId: "GDZW-NZZ" }, child: { resourceId: "KID-0002" } },
      ],
      sourceDescriptions: [],
    } as never);
    const out = await personReadTool({ personId: "K2QT-J56" }, LOCAL);
    expect(out.persons[0].id).toBe("GDZW-NZZ");
  });
});

// ─── Issue #3229 — FamilySearch's relationship-level sources on the edges ──
//
// A relationship's refs arrive by `descriptionId`, beside a URL to a description the body
// does not hold, and only in a read of a person the relationship names
// (`dev/probe-relationship-sources.ts`). Three things have to happen for one to reach the
// response, and each has a test that is red without it: the ref survives conversion, the
// parents' reads supply the refs the subject's read holds none of, and the description is
// read by id so the ref resolves instead of being pruned.
//
// Routing is by URL. The description reads run beside the parent reads and the relatives'
// read, so call order is not a contract, and `mockOk`'s queue would pin one.
describe("personReadTool — relationship sources on the edges (#3229)", () => {
  const SUBJECT = "SUBJ-001";
  const DAD = "DAD-001";
  const MUM = "MUM-002";
  const SIB = "SIB-100";
  const DESCRIPTIONS = "https://api.familysearch.org/platform/sources/descriptions";

  /** A ref as FamilySearch sends it: the full URL AND the bare id (live shape). */
  const ref = (id: string): GedcomXSourceReference => ({
    description: `${DESCRIPTIONS}/${id}`,
    descriptionId: id,
  });

  // LIVING on purpose, as in the relatives' tests: the memories phase runs only for a
  // non-living subject, and none of it is under test here.
  const person = (id: string) => ({
    id,
    living: true,
    names: [{ nameForms: [{ fullText: `Person ${id}` }] }],
    facts: [],
  });

  const couple = (id: string, p1: string, p2: string, sources?: GedcomXSourceReference[]) => ({
    id,
    type: "http://gedcomx.org/Couple",
    person1: { resourceId: p1 },
    person2: { resourceId: p2 },
    ...(sources ? { sources } : {}),
  });

  const capr = (
    id: string,
    child: string,
    parent1: string,
    parent2?: string,
    sources?: GedcomXSourceReference[],
  ) => ({
    id,
    child: { resourceId: child },
    parent1: { resourceId: parent1 },
    ...(parent2 ? { parent2: { resourceId: parent2 } } : {}),
    ...(sources ? { sources } : {}),
  });

  /** What `GET /platform/sources/descriptions/{id}` answers: one description, live shape. */
  const description = (id: string) => ({
    sourceDescriptions: [
      {
        id,
        about: `https://example.org/${id}`,
        citations: [{ value: `Citation of ${id}` }],
        resourceType: "DEFAULT",
        titles: [{ value: `Title of ${id}` }],
      },
    ],
  });

  const reply = (status: number, body: unknown = {}) =>
    Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body),
      headers: new Headers(),
    });

  /** Person reads answer from `persons` by id; a description read as `descriptions` says
   *  (`"ok"`, a status, or `"reject"` for a transport failure); anything else is a 404. */
  function route(
    persons: Record<string, FSTreeResponse>,
    descriptions: Record<string, "ok" | "reject" | number> = {},
  ) {
    mockFetch.mockImplementation((url: string) => {
      const u = String(url);
      const d = u.match(/\/platform\/sources\/descriptions\/([^/?]+)/);
      if (d) {
        const id = decodeURIComponent(d[1]);
        const how = descriptions[id] ?? 404;
        if (how === "reject") return Promise.reject(new TypeError("fetch failed"));
        return how === "ok" ? reply(200, description(id)) : reply(how);
      }
      const p = u.match(/\/platform\/tree\/persons\/([^/?]+)\?/);
      if (p && persons[p[1]]) return reply(200, persons[p[1]]);
      return reply(404);
    });
  }

  const requested = () => mockFetch.mock.calls.map((c) => String(c[0]));
  const descriptionReads = () => requested().filter((u) => u.includes("/platform/sources/descriptions/"));
  const edgesTo = (out: Awaited<ReturnType<typeof personReadTool>>, child: string) =>
    out.relationships.filter((r) => r.type === "ParentChild" && r.child === child);

  it("person_read keeps the sources on edges that name the subject, and does not read the others'", async () => {
    route(
      {
        [SUBJECT]: {
          persons: [person(SUBJECT), person("CO-1"), person("KID-1"), person("CO-2"), person("KID-2")],
          relationships: [],
          childAndParentsRelationships: [
            capr("CAPR-1", "KID-1", "CO-1", SUBJECT, [ref("SRC-OWN")]),
            capr("CAPR-2", "KID-2", "CO-1", "CO-2", [ref("SRC-OTHER")]),
          ],
        },
      },
      { "SRC-OWN": "ok", "SRC-OTHER": "ok" },
    );
    const model = await personReadTool({ personId: SUBJECT }, LOCAL);
    expect(model.sources.map((s) => s.id)).toEqual(["SRC-OWN"]);
    // Only the edge that names the subject keeps its refs (the co-parent's copy of the
    // same child-and-parents group does not), and no edge names a ref that is gone.
    expect(model.relationships.filter((r) => r.sources).map((r) => [r.parent, r.child])).toEqual([[SUBJECT, "KID-1"]]);
    expect(descriptionReads()).toEqual([`${DESCRIPTIONS}/SRC-OWN`]);
  });

  it("project_create's read still holds every edge's sources (#4420)", async () => {
    route(
      {
        [SUBJECT]: {
          persons: [person(SUBJECT), person("CO-1"), person("KID-2"), person("CO-2")],
          relationships: [],
          childAndParentsRelationships: [capr("CAPR-2", "KID-2", "CO-1", "CO-2", [ref("SRC-OTHER")])],
        },
      },
      { "SRC-OTHER": "ok" },
    );
    const full = await readFull({ personId: SUBJECT }, LOCAL);
    expect(full.sources.map((s) => s.id)).toEqual(["SRC-OTHER"]);
    expect(full.relationships.filter((r) => r.sources)).toHaveLength(2);
  });
  it("keeps a Couple's ref, and reads its description by id into sources[]", async () => {
    route(
      {
        [SUBJECT]: {
          persons: [person(SUBJECT), person("SPOUSE-1")],
          relationships: [couple("COUPLE-1", SUBJECT, "SPOUSE-1", [ref("SRC-M")])],
          childAndParentsRelationships: [],
        },
      },
      { "SRC-M": "ok" },
    );
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);

    expect(out.relationships.find((r) => r.type === "Couple")!.sources).toEqual([{ ref: "SRC-M" }]);
    const src = out.sources.find((s) => s.id === "SRC-M");
    expect(src).toEqual({
      id: "SRC-M",
      title: "Title of SRC-M",
      citation: "Citation of SRC-M",
      url: "https://example.org/SRC-M",
    });
    expect(descriptionReads()).toEqual([`${DESCRIPTIONS}/SRC-M`]);
    // A read that lost nothing says nothing, and adds no top-level key.
    expect(Object.keys(out).sort()).toEqual(["notes", "persons", "relationships", "sources"]);
  });

  it("puts a child-and-parents relationship's ref on BOTH parent edges", async () => {
    // One relationship is two edges (`synthesizeParentChild`), and the sources belong to the
    // pair: the subject's edge and the co-parent's both carry them.
    route(
      {
        [SUBJECT]: {
          persons: [person(SUBJECT), person("CO-1"), person("KID-1")],
          relationships: [],
          childAndParentsRelationships: [capr("CAPR-1", "KID-1", "CO-1", SUBJECT, [ref("SRC-C")])],
        },
      },
      { "SRC-C": "ok" },
    );
    const out = await readFull({ personId: SUBJECT }, LOCAL); // project_create's read; person_read drops these (#4420)

    const edges = edgesTo(out, "KID-1");
    expect(edges.map((e) => e.parent).sort()).toEqual(["CO-1", SUBJECT]);
    for (const e of edges) expect(e.sources).toEqual([{ ref: "SRC-C" }]);
    // Two edges, one description, one read.
    expect(descriptionReads()).toEqual([`${DESCRIPTIONS}/SRC-C`]);
  });

  it("fills the parents' Couple's ref from a parent's read, with no per-relationship read", async () => {
    // The subject's read holds this Couple (it names two persons in the body) WITHOUT its
    // refs; FamilySearch sends them only in a read of a person the Couple names. The
    // sibling fan-out already reads each parent, and never merged a Couple from it.
    route(
      {
        [SUBJECT]: {
          persons: [person(SUBJECT), person(DAD), person(MUM)],
          relationships: [couple("COUPLE-P", DAD, MUM)],
          childAndParentsRelationships: [capr("CAPR-S", SUBJECT, DAD, MUM)],
        },
        [DAD]: {
          persons: [person(DAD), person(MUM)],
          relationships: [couple("COUPLE-P", DAD, MUM, [ref("SRC-P")])],
          childAndParentsRelationships: [],
        },
        [MUM]: { persons: [person(MUM)], relationships: [], childAndParentsRelationships: [] },
      },
      { "SRC-P": "ok" },
    );
    const out = await readFull({ personId: SUBJECT }, LOCAL); // project_create's read; person_read drops these (#4420)

    expect(out.relationships.find((r) => r.type === "Couple")!.sources).toEqual([{ ref: "SRC-P" }]);
    expect(out.sources.map((s) => s.id)).toEqual(["SRC-P"]);
    // The refs were already in a read the tool makes, so nothing reads a relationship.
    expect(requested().some((u) => /couple-relationships|child-and-parents-relationships/.test(u))).toBe(false);
  });

  it("fills a sibling's child-and-parents refs from the parents' reads, onto both edges", async () => {
    // The real-data path. The subject's read holds the sibling's relationship by id,
    // WITHOUT refs (29 of 29 over four parents' reads), so the fan-out's prune drops the
    // parent's copy as already emitted, refs and all. Only the fill carries them over.
    const sibCapr = capr("CAPR-SIB", SIB, DAD, MUM);
    route(
      {
        [SUBJECT]: {
          persons: [person(SUBJECT), person(DAD), person(MUM)],
          relationships: [],
          childAndParentsRelationships: [capr("CAPR-S", SUBJECT, DAD, MUM), sibCapr],
        },
        [DAD]: {
          persons: [person(DAD), person(SIB)],
          relationships: [],
          childAndParentsRelationships: [{ ...sibCapr, sources: [ref("SRC-SIB")] }],
        },
        [MUM]: {
          persons: [person(MUM), person(SIB)],
          relationships: [],
          childAndParentsRelationships: [{ ...sibCapr, sources: [ref("SRC-SIB")] }],
        },
      },
      { "SRC-SIB": "ok" },
    );
    const out = await readFull({ personId: SUBJECT }, LOCAL); // project_create's read; person_read drops these (#4420)

    const edges = edgesTo(out, SIB);
    expect(edges.map((e) => e.parent).sort()).toEqual([DAD, MUM]);
    for (const e of edges) expect(e.sources).toEqual([{ ref: "SRC-SIB" }]);
    // Read from both parents, fetched once.
    expect(descriptionReads()).toEqual([`${DESCRIPTIONS}/SRC-SIB`]);
  });

  it("carries the refs of a sibling relationship only a parent's read holds", async () => {
    // The other arm of "from a parent's read": a half-sibling's relationship the subject's
    // read does not name arrives whole through the fan-out, refs included.
    const OTHER = "OTHER-WIFE";
    const HALF = "HALF-200";
    route(
      {
        [SUBJECT]: {
          persons: [person(SUBJECT), person(DAD)],
          relationships: [],
          childAndParentsRelationships: [capr("CAPR-S", SUBJECT, DAD)],
        },
        [DAD]: {
          persons: [person(DAD), person(OTHER), person(HALF)],
          relationships: [],
          childAndParentsRelationships: [capr("CAPR-HALF", HALF, DAD, OTHER, [ref("SRC-H")])],
        },
      },
      { "SRC-H": "ok" },
    );
    const out = await readFull({ personId: SUBJECT }, LOCAL); // project_create's read; person_read drops these (#4420)

    const edges = edgesTo(out, HALF);
    expect(edges.map((e) => e.parent)).toEqual([DAD]);
    expect(edges[0].sources).toEqual([{ ref: "SRC-H" }]);
  });

  it("does not double the refs the subject's own read already holds", async () => {
    // Fill, not merge: a relationship that has refs keeps exactly those. The parent's copy
    // of a relationship naming the subject carries the same ones.
    route(
      {
        [SUBJECT]: {
          persons: [person(SUBJECT), person(DAD), person(MUM)],
          relationships: [],
          childAndParentsRelationships: [capr("CAPR-S", SUBJECT, DAD, MUM, [ref("SRC-OWN")])],
        },
        [DAD]: {
          persons: [person(DAD)],
          relationships: [],
          childAndParentsRelationships: [capr("CAPR-S", SUBJECT, DAD, MUM, [ref("SRC-OWN"), ref("SRC-OTHER")])],
        },
        [MUM]: { persons: [person(MUM)], relationships: [], childAndParentsRelationships: [] },
      },
      { "SRC-OWN": "ok", "SRC-OTHER": "ok" },
    );
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);

    for (const e of edgesTo(out, SUBJECT)) expect(e.sources).toEqual([{ ref: "SRC-OWN" }]);
    expect(descriptionReads()).toEqual([`${DESCRIPTIONS}/SRC-OWN`]);
  });

  it("prunes a ref whose description cannot be read, keeps the edge and its other refs, and counts the shortfall", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    route(
      {
        [SUBJECT]: {
          persons: [person(SUBJECT), person("SPOUSE-1"), person("SPOUSE-2")],
          relationships: [
            couple("COUPLE-1", SUBJECT, "SPOUSE-1", [ref("SRC-OK"), ref("SRC-GONE")]),
            couple("COUPLE-2", SUBJECT, "SPOUSE-2", [ref("SRC-DOWN")]),
          ],
          childAndParentsRelationships: [],
        },
      },
      { "SRC-OK": "ok", "SRC-GONE": 404, "SRC-DOWN": "reject" },
    );
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);

    const [first, second] = out.relationships;
    // The edge keeps the ref that resolved, and loses only the one that could not.
    expect(first.sources).toEqual([{ ref: "SRC-OK" }]);
    // An edge left with none has no key at all, as a person does.
    expect("sources" in second).toBe(false);
    expect(out.sources.map((s) => s.id)).toEqual(["SRC-OK"]);
    // Visible, not silent: a count in the response, the ids on stderr.
    expect(out.notes).toEqual([expect.stringMatching(/^2 of 3 source descriptions .*could not be read/), START_PROJECT_RULE]);
    const log = stderr.mock.calls.map((c) => String(c[0])).join("");
    expect(log).toContain("SRC-GONE");
    expect(log).toContain("SRC-DOWN");
    expect(log).not.toContain("SRC-OK");
  });

  it("does not read a description the body already holds, and reads one cited twice once", async () => {
    route(
      {
        [SUBJECT]: {
          persons: [person(SUBJECT), person("SPOUSE-1"), person("KID-1")],
          relationships: [couple("COUPLE-1", SUBJECT, "SPOUSE-1", [ref("OWN-1"), ref("SHARED-2")])],
          childAndParentsRelationships: [capr("CAPR-1", "KID-1", SUBJECT, undefined, [ref("SHARED-2")])],
          sourceDescriptions: [{ id: "OWN-1", titles: [{ value: "Held in the body" }] }],
        },
      },
      { "SHARED-2": "ok" },
    );
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);

    expect(descriptionReads()).toEqual([`${DESCRIPTIONS}/SHARED-2`]);
    expect(out.relationships.find((r) => r.type === "Couple")!.sources).toEqual([
      { ref: "OWN-1" },
      { ref: "SHARED-2" },
    ]);
    expect(edgesTo(out, "KID-1")[0].sources).toEqual([{ ref: "SHARED-2" }]);
    expect(out.sources.map((s) => s.id).sort()).toEqual(["OWN-1", "SHARED-2"]);
  });

  it("reads nothing for a ref that can never resolve: FamilySearch metadata, or no id at all", async () => {
    route({
      [SUBJECT]: {
        persons: [person(SUBJECT), person("SPOUSE-1")],
        relationships: [
          couple("COUPLE-1", SUBJECT, "SPOUSE-1", [ref("SD_RELATIONSHIP_1"), {}]),
        ],
        childAndParentsRelationships: [],
      },
    });
    const out = await personReadTool({ personId: SUBJECT }, LOCAL);

    expect(descriptionReads()).toEqual([]);
    // Pruned like any dangling ref, and not reported: there was nothing to read.
    expect("sources" in out.relationships[0]).toBe(false);
    expect(out.notes).toEqual([START_PROJECT_RULE]);
  });
});

// ─── Issue #4384 — the model-facing answer is trimmed ───────────────────────

describe("person_read's answer is trimmed for the model (#4384)", () => {
  const body = () =>
    ({
      persons: [
        {
          id: "SUBJ-001",
          living: true,
          gender: { type: "http://gedcomx.org/Male" },
          names: [{ id: "n-1", nameForms: [{ fullText: "Sam Subject" }], preferred: true }],
          facts: [
            {
              id: "f-1",
              type: "http://gedcomx.org/Birth",
              place: { original: "Peru, Clinton, New York, United States", normalized: [{ value: "Peru, Clinton, New York, United States" }] },
            },
          ],
          sources: [{ description: "#SUBJ-SRC", descriptionId: "SUBJ-SRC" }],
        },
        {
          id: "KID-0001",
          living: false,
          gender: { type: "http://gedcomx.org/Female" },
          names: [{ id: "n-2", nameForms: [{ fullText: "Bea Child" }] }],
          sources: [
            {
              description: "https://api.familysearch.org/platform/sources/descriptions/REL-9AA",
              descriptionId: "REL-9AA",
            },
          ],
        },
      ],
      childAndParentsRelationships: [
        { parent1: { resourceId: "SUBJ-001" }, child: { resourceId: "KID-0001" } },
      ],
      sourceDescriptions: [
        {
          id: "SUBJ-SRC",
          titles: [{ value: "Subject's own source" }],
          citations: [{ value: "A long formatted citation" }],
          about: "https://www.familysearch.org/ark:/61903/1:1:AAAA-111",
        },
      ],
    }) as unknown as FSTreeResponse;

  it("keeps the subject's sources and links, and drops citation and the internal ids", async () => {
    mockOk(body());
    const out = await personReadTool({ personId: "SUBJ-001" }, LOCAL);
    const subject = out.persons[0];
    expect(subject.id).toBe("SUBJ-001");
    expect(subject.sources).toEqual([{ ref: "SUBJ-SRC" }]);
    expect(out.sources).toEqual([
      { id: "SUBJ-SRC", title: "Subject's own source", url: "https://www.familysearch.org/ark:/61903/1:1:AAAA-111" },
    ]);
    expect(subject.names.every((n) => !("id" in n))).toBe(true);
    expect(subject.names[0].given + subject.names[0].surname).not.toBe("");
    expect(subject.facts!.length).toBeGreaterThan(0);
    expect(subject.facts!.every((f) => !("id" in f))).toBe(true);
  });

  it("drops a fact's place when it equals standard_place, and keeps it when it differs", () => {
    const out = trimPersonReadForModel({
      persons: [
        {
          id: "A",
          gender: "Male",
          living: false,
          names: [{ given: "A", surname: "B" }],
          facts: [
            { id: "1", type: "Birth", place: "X, Y", standard_place: "X, Y" },
            { id: "2", type: "Death", place: "x y", standard_place: "X, Y" },
            { id: "3", type: "Residence", place: "Only As Entered" },
          ],
        },
      ],
      relationships: [],
      sources: [],
    });
    expect(out.persons[0].facts).toEqual([
      { type: "Birth", standard_place: "X, Y" },
      { type: "Death", place: "x y", standard_place: "X, Y" },
      { type: "Residence", place: "Only As Entered" },
    ]);
  });

  it("returns relatives with no sources, and makes no request to read them", async () => {
    mockOk(body());
    const out = await personReadTool({ personId: "SUBJ-001" }, LOCAL);
    const kid = out.persons.find((p) => p.id === "KID-0001")!;
    expect("sources" in kid).toBe(false);
    expect(out.sources.map((s) => s.id)).toEqual(["SUBJ-SRC"]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(out.notes).toEqual([START_PROJECT_RULE]);
  });

  it("cuts a relative's residence from the answer, but not from project_create's read (#4420)", async () => {
    const withResidence = () => {
      const b = body() as unknown as { persons: Array<Record<string, unknown>> };
      b.persons[1].facts = [
        { id: "f-9", type: "http://gedcomx.org/Residence", place: { original: "Peru, New York" } },
        { id: "f-8", type: "http://gedcomx.org/Birth", date: { original: "1 Jan 1900" } },
      ];
      return b as unknown as FSTreeResponse;
    };
    mockOk(withResidence());
    const answer = await personReadTool({ personId: "SUBJ-001" }, LOCAL);
    expect(answer.persons.find((p) => p.id === "KID-0001")!.facts?.map((f) => f.type)).toEqual(["Birth"]);

    mockFetch.mockReset();
    mockOk(withResidence());
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ sourceDescriptions: [] }), headers: new Headers() });
    const { result } = await readPerson("SUBJ-001", {}, LOCAL);
    expect(result.persons.find((p) => p.id === "KID-0001")!.facts?.map((f) => f.type)).toEqual(["Residence", "Birth"]);
  });

  it("readPerson with relativeSources: false makes no relative fetch and adds no note, even when one would fail", async () => {
    mockOk(body());
    mockFetch.mockRejectedValue(new Error("must not be called"));
    const { result } = await readPerson("SUBJ-001", { relativeSources: false }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.notes).toBeUndefined();
  });

  it("readPerson by default still fetches relatives' sources (project_create's read)", async () => {
    mockOk(body());
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          sourceDescriptions: [{ id: "REL-9AA", titles: [{ value: "Rel src" }], citations: [{ value: "cite" }] }],
        }),
      headers: new Headers(),
    });
    const { result } = await readPerson("SUBJ-001", {}, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result.persons.find((p) => p.id === "KID-0001")!.sources).toEqual([{ ref: "REL-9AA" }]);
    expect(result.sources.find((s) => s.id === "REL-9AA")!.citation).toBe("cite");
  });

  it("does not mutate its input, and keeps a memory source that no ref points at", () => {
    const input = {
      persons: [
        { id: "A", gender: "Male", living: false, names: [{ id: "n", given: "A", surname: "B" }], sources: [{ ref: "S1" }] },
      ],
      relationships: [{ type: "ParentChild" as const, parent: "A", child: "B", sources: [{ ref: "S3" }] }],
      sources: [
        { id: "S1", title: "t", citation: "c", url: "https://x/ark:/61903/1:1:AAAA-111" },
        { id: "S2", title: "orphan", citation: "c" },
        { id: "M1", title: "memory", artifact_url: "https://x/y" },
        { id: "M2", title: "story", text: "words", artifact_url: "https://x/z", image_ref: "images/M2.jpg", notes: ["Story text unavailable."] },
        { id: "S3", title: "edge", citation: "c", url: "https://x/ark:/61903/1:1:BBBB-222" },
        { id: "S4", title: "other edge", citation: "c" },
        { id: "S5", title: "upload", citation: "uploaded by a cousin", url: "https://example.org/doc" },
      ],
    };
    input.persons[0].sources.push({ ref: "S5" });
    input.relationships.push({ type: "ParentChild" as const, parent: "B", child: "C", sources: [{ ref: "S4" }] });
    const before = JSON.stringify(input);
    const out = trimPersonReadForModel(input);
    expect(JSON.stringify(input)).toBe(before);
    expect(out.sources.map((s) => s.id)).toEqual(["S1", "M1", "M2", "S3", "S5"]);
    // `citation` goes where the url carries a 1:1 ARK (`record_read` returns it) and stays
    // where it does not: it is all an agent has of a source it cannot read.
    expect(out.sources.map((s) => "citation" in s)).toEqual([false, false, false, false, true]);
    expect(out.relationships[0].sources).toEqual([{ ref: "S3" }]);
    expect(out.sources.find((s) => s.id === "M2")).toEqual({ id: "M2", title: "story", artifact_url: "https://x/z" });
    // An edge that does not name the subject loses its refs, and a source only it cited goes (#4420).
    expect(out.relationships[1].sources).toBeUndefined();
  });

  // The captured live read of Edward Tallman (KPQ5-V9F): 21 people, 320 sources, ~163k
  // characters, past Claude Code's ~50k cutoff, where the agent got a "too large" error
  // and none of the profile.
  describe("the Tallman capture", () => {
    const fixture = JSON.parse(
      readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "../../../../../eval/fixtures/mcp/person-read-tallman-attached-sources.json"),
        "utf-8",
      ),
    ).response as PersonReadResult;
    const size = (r: unknown) => JSON.stringify(r).length;

    it("is over the cutoff untrimmed and under 25,000 characters trimmed", () => {
      expect(size(fixture)).toBeGreaterThan(150_000);
      const out = trimPersonReadForModel(fixture);
      expect(size(out)).toBeLessThan(25_000);
      expect(out.persons).toHaveLength(fixture.persons.length);
      expect(out.persons[0].id).toBe("KPQ5-V9F");
      expect(out.persons.slice(1).every((p) => !("sources" in p))).toBe(true);
      const arks = out.sources.filter((s) => s.url?.includes("1:1:"));
      expect(arks.length).toBeGreaterThan(0);
      expect(arks.every((s) => !("citation" in s))).toBe(true);
      expect(out.sources.some((s) => !s.url?.includes("1:1:") && "citation" in s)).toBe(true);
    });

    it("leaves a relative its names and vital facts only, and drops ark, living: false and the edges' sources", () => {
      const out = trimPersonReadForModel(fixture);
      const vital = new Set(["Birth", "Death", "Christening", "Burial", "Baptism"]);
      for (const rel of out.persons.slice(1)) {
        expect(rel.ark).toBeUndefined();
        expect(rel.living).toBeUndefined();
        expect((rel.facts ?? []).every((f) => vital.has(f.type))).toBe(true);
      }
      const subject = out.persons[0];
      expect(subject.ark).toBeUndefined();
      expect("preferred" in subject.names[0]).toBe(false);
      const subjectId = subject.id;
      for (const r of out.relationships) {
        if (![r.parent, r.child, r.person1, r.person2].includes(subjectId)) expect(r.sources).toBeUndefined();
      }
      // A marriage lives on the Couple edge, which stays whole.
      expect(out.relationships.some((r) => r.type === "Couple" && r.facts?.some((f) => f.type === "Marriage"))).toBe(true);
    });

    it("keeps every source link the subject's refs point at", () => {
      const out = trimPersonReadForModel(fixture);
      const byId = new Map(fixture.sources.map((s) => [s.id, s]));
      expect((out.persons[0].sources ?? []).length).toBeGreaterThan(0);
      for (const { ref } of out.persons[0].sources ?? []) {
        expect(out.sources.find((s) => s.id === ref)?.url).toBe(byId.get(ref)?.url);
      }
    });
  });
});

// A relative's trimmed answer is still too big for a family this large (issue #4420): the
// subject's children and siblings lose their facts, then the siblings go.
describe("person_read's size bound (#4420)", () => {
  const longPlace = "Some Long Township Name, Some Long County Name, Some State Name, United States of America";
  const vitalFacts = () =>
    ["Birth", "Death", "Christening", "Burial", "Baptism"].map((type) => ({
      type,
      standard_date: "1 Jan 1800",
      standard_place: longPlace,
    }));
  const kin = (id: string) => ({
    id,
    gender: "Male",
    living: false,
    names: [{ given: "Given" + id, surname: "Surname" }],
    facts: vitalFacts(),
  });
  const family = (kids: number, sibs: number): PersonReadResult => {
    const persons = [kin("SUBJ"), kin("DAD"), kin("MUM")];
    const relationships: PersonReadResult["relationships"] = [
      { type: "ParentChild", parent: "DAD", child: "SUBJ" },
      { type: "ParentChild", parent: "MUM", child: "SUBJ" },
      { type: "Couple", person1: "DAD", person2: "MUM" },
    ];
    for (let i = 0; i < kids; i++) {
      persons.push(kin("KID" + i));
      relationships.push({ type: "ParentChild", parent: "SUBJ", child: "KID" + i });
    }
    for (let i = 0; i < sibs; i++) {
      persons.push(kin("SIB" + i));
      for (const parent of ["DAD", "MUM"]) relationships.push({ type: "ParentChild", parent, child: "SIB" + i });
    }
    return { persons, relationships, sources: [] };
  };
  const size = (r: unknown) => JSON.stringify(r).length;

  it("leaves a family under the bound whole", () => {
    const out = trimPersonReadForModel(family(3, 3));
    expect(out.persons).toHaveLength(9);
    expect(out.persons.find((p) => p.id === "SIB0")!.facts).toHaveLength(5);
  });

  it("drops children's and siblings' facts first, keeping every person and the parents' facts", () => {
    const input = family(40, 40);
    const out = trimPersonReadForModel(input);
    expect(size(trimPersonReadForModel(family(3, 3)))).toBeLessThan(40_000);
    expect(size(out)).toBeLessThan(40_000);
    expect(out.persons).toHaveLength(input.persons.length);
    expect(out.persons.find((p) => p.id === "KID0")!.facts).toBeUndefined();
    expect(out.persons.find((p) => p.id === "SIB0")!.facts).toBeUndefined();
    expect(out.persons.find((p) => p.id === "DAD")!.facts).toHaveLength(5);
    expect(out.persons[0].facts).toHaveLength(5);
  });

  it("drops the siblings, and their edges, when the facts were not enough", () => {
    const out = trimPersonReadForModel(family(40, 700));
    expect(size(out)).toBeLessThan(40_000);
    expect(out.persons.some((p) => p.id.startsWith("SIB"))).toBe(false);
    expect(out.relationships.some((r) => String(r.child).startsWith("SIB"))).toBe(false);
    expect(out.persons.filter((p) => p.id.startsWith("KID"))).toHaveLength(40);
    expect(out.persons.map((p) => p.id)).toEqual(expect.arrayContaining(["SUBJ", "DAD", "MUM"]));
  });
});

