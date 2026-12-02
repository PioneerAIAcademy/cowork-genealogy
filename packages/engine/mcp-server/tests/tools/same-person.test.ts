import { LOCAL } from "../../src/auth/principal.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { mkdtemp, rm, writeFile, readdir, readFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  samePerson,
  samePersonSchema,
} from "../../src/tools/same-person.js";
import { Mob } from "../../src/utils/mob.js";
import { having, notHaving } from "../helpers/narrow.js";
import type { SimplifiedGedcomX, SimplifiedPerson } from "../../src/types/gedcomx.js";
import type { SamePersonApiResponse } from "../../src/types/same-person.js";
import { socketFetchFailure } from "../helpers/fetch-failed.js";
import { fileStoreOnly } from "../helpers/store-backend.js";
import { findRecordedScore, readMatchScores } from "../../src/utils/match-scores.js";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const getValidTokenMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: getValidTokenMock,
}));

// The project-relative arm resolves the record side through record_read. Mocked
// so the tests choose the route: resolving returns the fetched persona document,
// throwing falls the arm through to the assertion projection. Defaults to
// throwing, so the explicit-form tests below are untouched by it.
const recordReadMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/tools/record-read.js", () => ({
  recordReadTool: recordReadMock,
}));

// FamilySearch's matcher unless a test names the service: LOCAL reads the
// developer's own config.json, which may name the service.
const matcherSettingsMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/auth/config.js", async (orig) => ({
  ...(await orig<typeof import("../../src/auth/config.js")>()),
  getMatcherSettings: matcherSettingsMock,
}));

beforeEach(() => {
  mockFetch.mockReset();
  getValidTokenMock.mockReset();
  getValidTokenMock.mockResolvedValue("test-token");
  recordReadMock.mockReset();
  recordReadMock.mockRejectedValue(new Error("no record_read in this test"));
  matcherSettingsMock.mockReset();
  matcherSettingsMock.mockResolvedValue({ backend: "familysearch" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const QUERY_ARK = "https://familysearch.org/ark:/61903/4:1:KGS8-LY1";
const CANDIDATE_ARK = "https://familysearch.org/ark:/61903/4:1:KCWM-J9H";

function makeGedcomx(personId: string, ark: string): SimplifiedGedcomX {
  return {
    persons: [{
      id: personId,
      ark,
      gender: "Male",
      names: [{
        preferred: true,
        type: "BirthName",
        given: "Johann Georg",
        surname: "Hufenreuter",
      }],
      facts: [{
        type: "Birth",
        date: "11Jan1758",
        place: "Biesenrode, Schsn, Prss",
      }],
    }],
  };
}

const matchResponse: SamePersonApiResponse = {
  entries: [
    { confidence: 5, id: CANDIDATE_ARK, score: 0.99983513 },
  ],
  links: { self: { href: "/match-ws/match/matchTwoExamples?minConfidence=0" } },
  results: 1,
  title: "Matches for ark:/61903/4:1:KGS8-LY1",
  updated: "2026-05-15T01:58:23.913Z",
};

const noMatchResponse: SamePersonApiResponse = {
  entries: [
    { id: "https://familysearch.org/ark:/61903/4:1:MMMM-MMM", score: 2.46e-8 },
  ],
  links: { self: { href: "/match-ws/match/matchTwoExamples?minConfidence=0" } },
  results: 1,
  title: "Matches for ark:/61903/4:1:KGS8-LY1",
  updated: "2026-05-15T02:03:48.073Z",
};

/** The explicit arm's result: the member that carries the API echo fields.
 *  `samePerson`'s declared return is a union, and the project arm's member has
 *  none of them, so a test that reads `queryArk` has to say which arm it called. */
function explicit(r: Awaited<ReturnType<typeof samePerson>>) {
  return notHaving(notHaving(r, "matchRelatives"), "recordPersona");
}

/** The project arm's single-pair result: the member that names whom it scored. */
function projectResult(r: Awaited<ReturnType<typeof samePerson>>) {
  return having(notHaving(r, "matchRelatives"), "recordPersona");
}

describe("samePerson", () => {
  describe("happy path", () => {
    it("returns the score and ARKs on a match, and no matched or confidence", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => matchResponse,
      });

      const result = explicit(await samePerson({
        gedcomx1: makeGedcomx("I1", QUERY_ARK),
        primaryId1: "I1",
        gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
        primaryId2: "I1",
      }, LOCAL));

      expect(result).not.toHaveProperty("matched");
      expect(result).not.toHaveProperty("confidence");
      expect(result.score).toBeCloseTo(0.99983513);
      expect(result.queryArk).toBe("ark:/61903/4:1:KGS8-LY1");
      expect(result.candidateArk).toBe("ark:/61903/4:1:KCWM-J9H");
      expect(result.apiTitle).toBe("Matches for ark:/61903/4:1:KGS8-LY1");
      expect(result.updated).toBe("2026-05-15T01:58:23.913Z");
    });

    it("returns the score alone when entries[0] has no confidence field", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => noMatchResponse,
      });

      const result = explicit(await samePerson({
        gedcomx1: makeGedcomx("I1", QUERY_ARK),
        primaryId1: "I1",
        gedcomx2: makeGedcomx("I1", "https://familysearch.org/ark:/61903/4:1:NONMATCH"),
        primaryId2: "I1",
      }, LOCAL));

      expect(result).not.toHaveProperty("matched");
      expect(result).not.toHaveProperty("confidence");
      expect(result.score).toBeCloseTo(2.46e-8);
      expect(result.candidateArk).toContain("MMMM-MMM");
    });

    it("POSTs to the FS production URL with the right headers", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => matchResponse,
      });

      await samePerson({
        gedcomx1: makeGedcomx("I1", QUERY_ARK),
        primaryId1: "I1",
        gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
        primaryId2: "I1",
      }, LOCAL);

      expect(mockFetch).toHaveBeenCalledOnce();
      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toBe(
        "https://www.familysearch.org/service/search/record/collections/match/matchTwoExamples",
      );
      expect(opts.method).toBe("POST");
      const headers = new Headers(opts.headers as HeadersInit);
      expect(headers.get("Authorization")).toBe("Bearer test-token");
      expect(headers.get("Accept")).toBe("application/json");
      expect(headers.get("Content-Type")).toBe("application/json");
      expect(headers.get("User-Agent")).toContain("Mozilla");
    });

    it("appends a sourceDescription with about=#<primaryId> to each entry", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => matchResponse,
      });

      await samePerson({
        gedcomx1: makeGedcomx("I1", QUERY_ARK),
        primaryId1: "I1",
        gedcomx2: makeGedcomx("I7", CANDIDATE_ARK),
        primaryId2: "I7",
      }, LOCAL);

      const body = JSON.parse((mockFetch.mock.calls[0][1] as { body: string }).body);
      const entry1Gedcomx = body.entries[0].content.gedcomx;
      const entry2Gedcomx = body.entries[1].content.gedcomx;

      expect(entry1Gedcomx.sourceDescriptions).toEqual([
        { id: "match-anchor", about: "#I1" },
      ]);
      expect(entry2Gedcomx.sourceDescriptions).toEqual([
        { id: "match-anchor", about: "#I7" },
      ]);
    });

    it("puts the focus person first, because matchTwoExamples scores persons[0]", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => matchResponse,
      });

      const household = makeGedcomx("I1", "ark:/61903/1:1:QBCD-FGH");
      household.persons!.push(
        { ...makeGedcomx("I2", "ark:/61903/1:1:QBCD-FGJ").persons![0] },
        { ...makeGedcomx("I3", "ark:/61903/1:1:QBCD-FGK").persons![0] },
      );

      await samePerson({
        gedcomx1: household,
        primaryId1: "I3",
        gedcomx2: makeGedcomx("I7", CANDIDATE_ARK),
        primaryId2: "I7",
      }, LOCAL);

      const body = JSON.parse((mockFetch.mock.calls[0][1] as { body: string }).body);
      const entry1Gedcomx = body.entries[0].content.gedcomx;
      expect(entry1Gedcomx.persons.map((p: { id: string }) => p.id)).toEqual(["I3", "I1", "I2"]);
      expect(entry1Gedcomx.sourceDescriptions).toEqual([
        { id: "match-anchor", about: "#I3" },
      ]);
      expect(household.persons!.map((p) => p.id)).toEqual(["I1", "I2", "I3"]);
    });

    it("sends the Persistent identifier as a full canonical ARK (not a bare id)", async () => {
      // matchTwoExamples rejects a bare id ("KGS8-LY1") with 400 "Invalid Feed";
      // it requires the `ark:/61903/n:n:` prefix. The tool restores it from the
      // simplified `ark` even though the shared converter emits the bare id.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => matchResponse,
      });

      await samePerson({
        gedcomx1: makeGedcomx("I1", QUERY_ARK),
        primaryId1: "I1",
        gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
        primaryId2: "I1",
      }, LOCAL);

      const body = JSON.parse((mockFetch.mock.calls[0][1] as { body: string }).body);
      const persistent =
        body.entries[0].content.gedcomx.persons[0].identifiers[
          "http://gedcomx.org/Persistent"
        ];
      expect(persistent).toEqual(["ark:/61903/4:1:KGS8-LY1"]);
    });

    it("mints a random valid FS id for an ark whose id isn't 4-char-3-char vowel-free", async () => {
      // "I1" is not a valid FS persona id (vowel + wrong shape). The tool must
      // replace it with a random conforming id, keeping the ark prefix + type.
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => matchResponse,
      });

      await samePerson({
        gedcomx1: makeGedcomx("I1", "ark:/61903/4:1:I1"),
        primaryId1: "I1",
        gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
        primaryId2: "I1",
      }, LOCAL);

      const body = JSON.parse((mockFetch.mock.calls[0][1] as { body: string }).body);
      const [persistent] =
        body.entries[0].content.gedcomx.persons[0].identifiers[
          "http://gedcomx.org/Persistent"
        ];
      // Same type prefix, but a freshly-minted 4-3 vowel-free id (not "I1").
      expect(persistent).toMatch(
        /^ark:\/61903\/4:1:[BCDFGHJKLMNPQRSTVWXYZ0-9]{4}-[BCDFGHJKLMNPQRSTVWXYZ0-9]{3}$/,
      );
      expect(persistent).not.toContain("I1");
      // The local xml:id / anchor is untouched — only the FS-facing id changes.
      expect(body.entries[0].content.gedcomx.sourceDescriptions).toEqual([
        { id: "match-anchor", about: "#I1" },
      ]);
    });
  });

  describe("validation", () => {
    it("throws when primaryId is missing from gedcomx1.persons", async () => {
      await expect(
        samePerson({
          gedcomx1: makeGedcomx("I1", QUERY_ARK),
          primaryId1: "I99",
          gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
          primaryId2: "I1",
        }, LOCAL),
      ).rejects.toThrow(/primaryId "I99" not found in gedcomx1/);
    });

    it("throws when primaryId is missing from gedcomx2.persons", async () => {
      await expect(
        samePerson({
          gedcomx1: makeGedcomx("I1", QUERY_ARK),
          primaryId1: "I1",
          gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
          primaryId2: "I99",
        }, LOCAL),
      ).rejects.toThrow(/primaryId "I99" not found in gedcomx2/);
    });

    it("throws when gedcomx1 has no persons array", async () => {
      await expect(
        samePerson({
          gedcomx1: {},
          primaryId1: "I1",
          gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
          primaryId2: "I1",
        }, LOCAL),
      ).rejects.toThrow(/gedcomx1 has no persons\[\]/);
    });

    it("lists available ids in the error message", async () => {
      await expect(
        samePerson({
          gedcomx1: {
            persons: [
              { id: "I1", gender: "Male", names: [{ preferred: true, given: "A", surname: "B" }] },
              { id: "I2", gender: "Male", names: [{ preferred: true, given: "C", surname: "D" }] },
            ],
          },
          primaryId1: "wrong",
          gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
          primaryId2: "I1",
        }, LOCAL),
      ).rejects.toThrow(/Available ids in gedcomx1: I1, I2/);
    });
  });

  describe("error handling", () => {
    it("throws a re-login error on 401", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: "Unauthorized",
        json: async () => ({}),
      });

      await expect(
        samePerson({
          gedcomx1: makeGedcomx("I1", QUERY_ARK),
          primaryId1: "I1",
          gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
          primaryId2: "I1",
        }, LOCAL),
      ).rejects.toThrow(/call the login tool/i);
    });

    it("throws a WAF error on 403 with Imperva errorCode 15", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 403,
        statusText: "Forbidden",
        text: async () => JSON.stringify({ errorCode: "15", description: "This request was blocked by our security service" }),
      });

      await expect(
        samePerson({
          gedcomx1: makeGedcomx("I1", QUERY_ARK),
          primaryId1: "I1",
          gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
          primaryId2: "I1",
        }, LOCAL),
      ).rejects.toThrow(/blocked by WAF/i);
    });

    it("throws with the API's detail message on 400", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: "Bad Request",
        json: async () => ({ detail: "Required header 'Authorization' is not present." }),
      });

      await expect(
        samePerson({
          gedcomx1: makeGedcomx("I1", QUERY_ARK),
          primaryId1: "I1",
          gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
          primaryId2: "I1",
        }, LOCAL),
      ).rejects.toThrow(/Required header 'Authorization' is not present/);
    });

    it("throws on empty entries[] in the response", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ...matchResponse, entries: [] }),
      });

      await expect(
        samePerson({
          gedcomx1: makeGedcomx("I1", QUERY_ARK),
          primaryId1: "I1",
          gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
          primaryId2: "I1",
        }, LOCAL),
      ).rejects.toThrow(/returned no entries\[\]/);
    });

    it("wraps a network failure with a helpful message", async () => {
      mockFetch.mockRejectedValueOnce(socketFetchFailure());

      await expect(
        samePerson({
          gedcomx1: makeGedcomx("I1", QUERY_ARK),
          primaryId1: "I1",
          gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
          primaryId2: "I1",
        }, LOCAL),
      ).rejects.toThrow(/Could not reach FamilySearch matchTwoExamples API: fetch failed <- ETIMEDOUT/);
    });
  });

  describe("matchRelatives mode", () => {
    // A household: focus person + three children on each side. The heuristic
    // should pair (Bob,Robert) (Mary,Mary) (John,John) → exactly 3 FS calls.
    function child(id: string, given: string, year: string) {
      return {
        id,
        gender: "Male",
        names: [{ preferred: true, given, surname: "Flynn" }],
        facts: [{ type: "Birth", standard_date: year }],
      };
    }
    function household(
      focusId: string,
      children: Array<{ id: string; given: string; year: string }>,
    ): SimplifiedGedcomX {
      return {
        persons: [
          { id: focusId, gender: "Male", names: [{ preferred: true, given: "Pat", surname: "Flynn" }] },
          ...children.map((c) => child(c.id, c.given, c.year)),
        ],
        relationships: children.map((c) => ({
          type: "ParentChild",
          parent: focusId,
          child: c.id,
        })),
      };
    }

    const side1 = household("I1", [
      { id: "t-bob", given: "Bob", year: "1810" },
      { id: "t-mary", given: "Mary", year: "1812" },
      { id: "t-john", given: "John", year: "1815" },
    ]);
    const side2 = household("I2", [
      { id: "c-robert", given: "Robert", year: "1810" },
      { id: "c-mary", given: "Mary", year: "1813" },
      { id: "c-john", given: "John", year: "1816" },
    ]);

    it("issues one FS call per heuristic-selected pair (3, not 9) and assembles matches", async () => {
      mockFetch.mockResolvedValue({ ok: true, json: async () => matchResponse });

      const result = await samePerson({
        gedcomx1: side1,
        primaryId1: "I1",
        gedcomx2: side2,
        primaryId2: "I2",
        matchRelatives: true,
      }, LOCAL);

      expect(mockFetch).toHaveBeenCalledTimes(3);
      if (!("matchRelatives" in result)) throw new Error("expected relatives result");
      expect(result.matchRelatives).toBe(true);
      expect(result.matches).toHaveLength(3);
      for (const m of result.matches) {
        expect(m.role).toBe("child");
        expect(m.score).toBeCloseTo(0.99983513);
        expect(m).not.toHaveProperty("confidence");
        expect(typeof m.preScore).toBe("number");
      }
      const pairings = result.matches
        .map((m) => [m.targetId, m.candidateId])
        .sort();
      expect(pairings).toEqual(
        [
          ["t-bob", "c-robert"],
          ["t-john", "c-john"],
          ["t-mary", "c-mary"],
        ].sort(),
      );
    });

    it("omits a pair whose FS call keeps failing without failing the batch", async () => {
      mockFetch.mockImplementation(async (_url: string, opts: { body: string }) => {
        const body = JSON.parse(opts.body);
        const about2: string =
          body.entries[1].content.gedcomx.sourceDescriptions[0].about;
        if (about2 === "#c-robert") throw new Error("transient FS failure");
        return { ok: true, json: async () => matchResponse };
      });

      const result = await samePerson({
        gedcomx1: side1,
        primaryId1: "I1",
        gedcomx2: side2,
        primaryId2: "I2",
        matchRelatives: true,
      }, LOCAL);

      if (!("matchRelatives" in result)) throw new Error("expected relatives result");
      expect(result.matches).toHaveLength(2);
      expect(result.matches.map((m) => m.candidateId).sort()).toEqual(["c-john", "c-mary"]);
    });

    it("asks FamilySearch 5 pairs at a time and retries a pair that fails once", async () => {
      const given = ["Adam", "Bert", "Carl", "Dirk", "Emil", "Finn", "Gust", "Hans"];
      const kids = (prefix: string) =>
        given.map((g, i) => ({ id: `${prefix}-${g}`, given: g, year: String(1810 + 2 * i) }));
      let inFlight = 0;
      let peak = 0;
      let failed = false;
      mockFetch.mockImplementation(async (_url: string, opts: { body: string }) => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        const about2: string =
          JSON.parse(opts.body).entries[1].content.gedcomx.sourceDescriptions[0].about;
        if (about2 === "#c-Adam" && !failed) {
          failed = true;
          throw new Error("transient FS failure");
        }
        return { ok: true, json: async () => matchResponse };
      });

      const result = await samePerson({
        gedcomx1: household("I1", kids("t")),
        primaryId1: "I1",
        gedcomx2: household("I2", kids("c")),
        primaryId2: "I2",
        matchRelatives: true,
      }, LOCAL);

      if (!("matchRelatives" in result)) throw new Error("expected relatives result");
      expect(peak).toBe(5);
      expect(result.matches).toHaveLength(8);
      expect(mockFetch).toHaveBeenCalledTimes(9);
    });

    it("still validates the focus ids in relatives mode", async () => {
      await expect(
        samePerson({
          gedcomx1: side1,
          primaryId1: "BOGUS",
          gedcomx2: side2,
          primaryId2: "I2",
          matchRelatives: true,
        }, LOCAL),
      ).rejects.toThrow(/primaryId "BOGUS" not found in gedcomx1/);
    });
  });

  describe("queryArk parsing from title", () => {
    it("returns the canonical ARK when title contains a real ARK", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => matchResponse,
      });

      const result = explicit(await samePerson({
        gedcomx1: makeGedcomx("I1", QUERY_ARK),
        primaryId1: "I1",
        gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
        primaryId2: "I1",
      }, LOCAL));

      expect(result.queryArk).toBe("ark:/61903/4:1:KGS8-LY1");
    });

    it("returns the MMMM-MMM placeholder when title contains one", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ...matchResponse,
          title: "Matches for ark:/61903/4:1:MMMM-MMM",
        }),
      });

      const result = explicit(await samePerson({
        gedcomx1: makeGedcomx("I1", QUERY_ARK),
        primaryId1: "I1",
        gedcomx2: makeGedcomx("I1", CANDIDATE_ARK),
        primaryId2: "I1",
      }, LOCAL));

      expect(result.queryArk).toBe("ark:/61903/4:1:MMMM-MMM");
    });
  });
});

// ─── a fetched household: the worked case behind `recordRole` ────────────────
//
// One record that names three people: a child, her father and her mother.
// Persona ids, roles, names and the shape of the child's relationship
// assertions are those of record ark:/61903/1:1:6LYF-G8RJ: a relationship
// assertion's `structured_value` names the OTHER party's role and no name, and
// every assertion carries its own party's persona id. A fetched `persons[]`
// carries no role, so a role has to come from the assertions around it.

const HH_RECORD = "ark:/61903/1:1:6LYF-G8RJ";
const HH_CHILD = "p_300287854666";
const HH_FATHER = "p_300287854667";
const HH_MOTHER = "p_300287854668";

function hhDoc(extraPersons: SimplifiedPerson[] = []): SimplifiedGedcomX {
  return {
    persons: [
      { id: HH_CHILD, gender: "Female", names: [{ given: "Maria Elisabeth", surname: "Mouchang" }] },
      { id: HH_FATHER, gender: "Male", names: [{ given: "Pierre", surname: "Mouchang" }] },
      { id: HH_MOTHER, gender: "Female", names: [{ given: "Margreta", surname: "Metzeler" }] },
      ...extraPersons,
    ],
    relationships: [
      { type: "Couple", person1: HH_FATHER, person2: HH_MOTHER },
      { type: "ParentChild", parent: HH_FATHER, child: HH_CHILD },
      { type: "ParentChild", parent: HH_MOTHER, child: HH_CHILD },
    ],
  };
}

function hhAssertion(
  id: string,
  role: string,
  personaId: string | null,
  type: string,
  value: string,
  structured: Record<string, unknown> | null = null,
): Record<string, unknown> {
  return {
    id, record_id: HH_RECORD, record_role: role, record_persona_id: personaId,
    fact_type: type, value, structured_value: structured,
    record_basis: "stated", log_entry_id: "log_rr",
  };
}

/** The assertions an extraction of that record leaves: a name per party, and
 *  two relationship assertions on the child. */
function hhResearch(): any {
  return {
    log: [{ id: "log_rr", tool: "record_read", results_ref: "results/log_rr.json" }],
    assertions: [
      hhAssertion("a_031", "child", HH_CHILD, "name", "Maria Elisabeth Mouchang",
        { given: "Maria Elisabeth", surname: "Mouchang" }),
      hhAssertion("a_034", "father", HH_FATHER, "name", "Pierre Mouchang",
        { given: "Pierre", surname: "Mouchang" }),
      hhAssertion("a_036", "mother", HH_MOTHER, "name", "Margreta Metzeler",
        { given: "Margreta", surname: "Metzeler" }),
      hhAssertion("a_038", "child", HH_CHILD, "relationship", "child of Pierre Mouchang",
        { relationship_type: "child", related_person_role: "father" }),
      hhAssertion("a_039", "child", HH_CHILD, "relationship", "child of Margreta Metzeler",
        { relationship_type: "child", related_person_role: "mother" }),
    ],
  };
}

/** One assertion of an `hhResearch()`, by id. */
function hhRow(research: any, id: string): any {
  return (research.assertions as any[]).find((a) => a.id === id);
}

/** A fetched persons[] of personas known only by the names given. */
function docWithNames(...names: Array<[id: string, given: string, surname: string]>): SimplifiedGedcomX {
  return { persons: names.map(([id, given, surname]) => ({ id, names: [{ given, surname }] })) };
}

/** One tree person per persona. */
const HH_TREE: SimplifiedGedcomX = {
  persons: [
    { id: "I1", gender: "Male", names: [{ given: "Pierre", surname: "Mouchang", preferred: true }] },
    { id: "I2", gender: "Female", names: [{ given: "Margreta", surname: "Metzeler", preferred: true }] },
    { id: "I3", gender: "Female", names: [{ given: "Maria Elisabeth", surname: "Mouchang", preferred: true }] },
  ],
  relationships: [
    { type: "Couple", person1: "I1", person2: "I2" },
    { type: "ParentChild", parent: "I1", child: "I3" },
    { type: "ParentChild", parent: "I2", child: "I3" },
  ],
};

// ─── the project-relative arm (issue #1731 steps 1 + 2) ──────────────────────

// ─── the score a production call records answers the writer's persona arm (#3552)
//
// The writer shares a score across a persona's facts only when the entry names
// the persona it compared, carries `party_resolved`, and a role the record gives
// that persona. These run the real project arm (record_read and the match API
// mocked) on the shape extraction now writes for an accepted hint, and check the
// entry it records against the lookup research_append makes.

// ─── the matcher service backend ─────────────────────────────────────────────

describe("samePerson — scored by the matcher service", () => {
  let dir: string;
  const RECORD = "https://www.familysearch.org/ark:/61903/1:1:FLYN-1870";
  const OTHER = "https://www.familysearch.org/ark:/61903/1:1:CENS-1880";

  /** I1's family: parent I0 and grandparent I9, spouse I2, child I3, and I3's
   *  child I4. Some of I1's and I2's facts and names cite only RECORD's source. */
  const TREE: SimplifiedGedcomX = {
    persons: [
      {
        id: "I1", gender: "Male",
        names: [
          { given: "Thomas", surname: "Flynn" },
          { given: "Thomas", surname: "Flinn", sources: [{ ref: "S50" }] },
        ],
        facts: [
          { type: "Residence", date: "1875", sources: [{ ref: "S50" }] },
          { type: "Residence", date: "1880", sources: [{ ref: "S60" }] },
          { type: "Birth", date: "1844", sources: [{ ref: "#S50" }, { ref: "S60" }] },
        ],
      },
      {
        id: "I2", gender: "Female",
        names: [{ given: "Mary", surname: "Doyle", sources: [{ ref: "S50" }] }],
        facts: [{ type: "Residence", date: "1877", sources: [{ ref: "S50" }] }],
      },
      { id: "I3", gender: "Male", names: [{ given: "John", surname: "Flynn" }], facts: [{ type: "Birth", date: "1870" }] },
      { id: "I4", gender: "Male", names: [{ given: "Peter", surname: "Flynn" }], facts: [{ type: "Birth", date: "1895" }] },
      { id: "I0", gender: "Male", names: [{ given: "Michael", surname: "Flynn" }] },
      { id: "I9", gender: "Male", names: [{ given: "Patrick", surname: "Flynn" }] },
    ],
    relationships: [
      { type: "Couple", person1: "I1", person2: "I2" },
      { type: "ParentChild", parent: "I1", child: "I3" },
      { type: "ParentChild", parent: "I2", child: "I3" },
      { type: "ParentChild", parent: "I3", child: "I4" },
      { type: "ParentChild", parent: "I0", child: "I1" },
      { type: "ParentChild", parent: "I9", child: "I0" },
    ],
  };

  const RESEARCH = {
    log: [{ id: "log_1", tool: "record_search", results_ref: "results/log_1.json" }],
    sources: [
      { id: "src_001", gedcomx_source_description_id: "S50" },
      { id: "src_002", gedcomx_source_description_id: "S60" },
    ],
    assertions: [
      {
        id: "a_005", record_id: RECORD, record_role: "principal", source_id: "src_001",
        fact_type: "name", value: "Thomas Flynn", record_persona_id: null,
        record_basis: "stated", log_entry_id: "log_1",
      },
      {
        id: "a_020", record_id: OTHER, record_role: "head", source_id: "src_002",
        fact_type: "residence", value: null, record_basis: "stated", log_entry_id: "log_1",
      },
    ],
  };

  /** The fetched record: a household of three. */
  const HOUSEHOLD: SimplifiedGedcomX = {
    persons: [
      { id: "MP1", gender: "Male", names: [{ given: "Thomas", surname: "Flynn" }] },
      { id: "MP2", gender: "Female", names: [{ given: "Mary", surname: "Doyle" }] },
      { id: "MP3", gender: "Male", names: [{ given: "John", surname: "Flynn" }], facts: [{ type: "Birth", date: "1870" }] },
    ],
    relationships: [
      { type: "Couple", person1: "MP1", person2: "MP2" },
      { type: "ParentChild", parent: "MP1", child: "MP3" },
      { type: "ParentChild", parent: "MP2", child: "MP3" },
    ],
  };

  function useService(score = 0.77): void {
    matcherSettingsMock.mockResolvedValue({ backend: "service", url: "http://matcher.test", apiKey: "k".repeat(32) });
    mockFetch.mockImplementation(async (_url: string, init: { body: string }) => {
      const pairs = JSON.parse(init.body).pairs as Array<{ id: string }>;
      return new Response(
        JSON.stringify({
          model: { version: "m16", cutoffs: { floors: { thin_subject: 0.3, real_negative: 0.05 } } },
          results: pairs.map((p) => ({ id: p.id, score, local: score, jev: "off", veto: false })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
  }

  const posted = (call = 0) => JSON.parse(mockFetch.mock.calls[call][1].body).pairs;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "same-person-service-"));
    await writeFile(join(dir, "research.json"), JSON.stringify(RESEARCH), "utf8");
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(TREE), "utf8");
    recordReadMock.mockResolvedValue(HOUSEHOLD);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("explicit arm: scores two records as record_record and returns the score alone", async () => {
    useService(0.42);
    const other: SimplifiedGedcomX = {
      persons: [{ id: "Q1", gender: "Male", names: [{ given: "Thos", surname: "Flynn" }] }],
    };
    const result = await samePerson({ gedcomx1: HOUSEHOLD, primaryId1: "MP1", gedcomx2: other, primaryId2: "Q1" }, LOCAL);

    expect(posted()).toEqual([
      { id: "0", kind: "record_record", rec: HOUSEHOLD, personaId: "MP1", rec2: other, personaId2: "Q1" },
    ]);
    expect(result).toEqual({ score: 0.42 });
  });

  it("explicit arm: throws the pair's own error when the service could not score it", async () => {
    matcherSettingsMock.mockResolvedValue({ backend: "service", url: "http://matcher.test", apiKey: "k".repeat(32) });
    mockFetch.mockImplementation(async (_url: string, init: { body: string }) => {
      const [p] = JSON.parse(init.body).pairs;
      return new Response(
        JSON.stringify({
          model: { version: "m16", cutoffs: { floors: { thin_subject: 0.3, real_negative: 0.05 } } },
          results: [{ id: p.id, error: { code: "persona_not_in_record" } }],
        }),
        { status: 200 },
      );
    });
    await expect(
      samePerson({ gedcomx1: HOUSEHOLD, primaryId1: "MP1", gedcomx2: HOUSEHOLD, primaryId2: "MP2" }, LOCAL),
    ).rejects.toThrow(/persona_not_in_record/);
  });
});

describe("samePersonSchema", () => {
  it("declares only the two-document form, with no project input of its own (#4961)", () => {
    const props = samePersonSchema.inputSchema.properties as Record<string, { description?: string }>;
    // Until #4960, tool-schemas.ts may inject a generic projectPath; the tool must not declare one.
    if (props.projectPath) {
      expect(props.projectPath.description).toBe("Absolute path of the project directory. Required.");
    }
    expect(Object.keys(props).filter((k) => k !== "projectPath").sort()).toEqual(
      ["gedcomx1", "gedcomx2", "matchRelatives", "primaryId1", "primaryId2"],
    );
  });

  it("describes no confidence and no matched", () => {
    expect(samePersonSchema.description).not.toContain("confidence (integer");
    expect(samePersonSchema.description).not.toContain("`matched`");
    expect(samePersonSchema.description).not.toContain("confidence?");
  });
});

// ─── buildRecordedScore (#1731 PR B) ────────────────────────────────────────
//
// Extracted so the eval harness can write a truthful attestation on a
// fixture-served call: `same_person` is not in the unit harness's LIVE_TOOLS,
// so this file never runs there and `results/.scores/` never exists, which
// makes any writer-side gate that reads one untestable.
//
// `record_source` is the field that cannot be copied from the fetch, because a
// mock performs none, so it is derived from the same routes `personaReachable`
// encodes. These pin that derivation: a mutation making it constant passed the
// whole pre-existing suite.

// ─── resolvePartyBySiblings: the lookup both callers share ──────────────────

// ─── describeScoredPair: whom a project-arm call is about, from the documents ─
