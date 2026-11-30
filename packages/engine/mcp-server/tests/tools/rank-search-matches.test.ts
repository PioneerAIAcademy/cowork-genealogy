import { LOCAL } from "../../src/auth/principal.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  configureFsBudget,
  consumeFsBudgetSlot,
  isFsBudgetExhausted,
  __resetFsBudgetForTests,
} from "../../src/utils/fs-budget.js";
import { mkdtemp, writeFile, readFile, rm, mkdir, access } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";

// Mock the FS token and the pair scorer — this is a pure unit test of the
// re-ranker's read/score/rank/log orchestration, not of matchTwoExamples.
vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));
vi.mock("../../src/utils/match-engine.js", () => ({
  scorePair: vi.fn(),
}));
vi.mock("../../src/tools/source-attachments.js", () => ({
  sourceAttachmentsTool: vi.fn(),
}));
// FamilySearch's matcher unless a test names the service: LOCAL reads the
// developer's own config.json, which may name the service.
const matcherSettingsMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/auth/config.js", async (orig) => ({
  ...(await orig<typeof import("../../src/auth/config.js")>()),
  getMatcherSettings: matcherSettingsMock,
}));

import { rankSearchMatches, SURNAME_NOT_ON_SUBJECT_NOTE } from "../../src/tools/rank-search-matches.js";
import { connectorReauthMessage, REJECTED_TOKEN_MESSAGE } from "../../src/auth/config.js";
import { connectorPrincipal } from "../../src/auth/principal.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { scorePair } from "../../src/utils/match-engine.js";
import { sourceAttachmentsTool } from "../../src/tools/source-attachments.js";
import {
  stageSearchResults,
  finalizeStagedResults,
  STAGING_SUBDIR,
} from "../../src/utils/results-staging.js";
import type { FamilySearchMatch } from "../../src/types/same-person.js";
import { fileStoreOnly } from "../helpers/store-backend.js";

const getValidTokenMock = vi.mocked(getValidToken);
const scorePairMock = vi.mocked(scorePair);
const sourceAttachmentsMock = vi.mocked(sourceAttachmentsTool);

beforeEach(() => {
  getValidTokenMock.mockReset();
  getValidTokenMock.mockResolvedValue("test-token");
  scorePairMock.mockReset();
  sourceAttachmentsMock.mockReset();
  matcherSettingsMock.mockReset();
  matcherSettingsMock.mockResolvedValue({ backend: "familysearch" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Fixtures ────────────────────────────────────────────────────────────────

const SUBJECT_ID = "KNS4-P6W";

const subjectTree = {
  persons: [
    {
      id: SUBJECT_ID,
      names: [{ preferred: true, given: "Kenneth Werner", surname: "Quass" }],
      facts: [{ type: "Birth", date: "4 Dec 1917" }],
    },
  ],
  relationships: [],
  sources: [],
};

function scoreResult(score: number): FamilySearchMatch {
  return {
    score,
    queryArk: "ark:/61903/1:1:QUERY",
    candidateArk: "ark:/61903/1:1:CAND",
    apiTitle: "Matches for ark:/61903/1:1:QUERY",
    updated: "2026-07-06T00:00:00.000Z",
  };
}

interface CandOpts {
  recordId: string;
  primaryId?: string;
  hasGedcomx?: boolean;
  personName?: string;
  birthDate?: string;
  deathDate?: string;
  collectionTitle?: string;
  recordArk?: string;
}

function candidate(opts: CandOpts): Record<string, unknown> {
  const r: Record<string, unknown> = {
    recordId: opts.recordId,
    events: [],
    treeMatches: [],
  };
  if (opts.hasGedcomx !== false) {
    r.gedcomx = {
      persons: [
        {
          id: opts.primaryId ?? "p",
          names: [{ preferred: true, given: "A", surname: "B" }],
        },
      ],
    };
  }
  if (opts.primaryId) r.primaryId = opts.primaryId;
  if (opts.personName) r.personName = opts.personName;
  if (opts.birthDate) r.birthDate = opts.birthDate;
  if (opts.deathDate) r.deathDate = opts.deathDate;
  if (opts.collectionTitle) r.collectionTitle = opts.collectionTitle;
  if (opts.recordArk) r.recordArk = opts.recordArk;
  return r;
}

describe("rank_search_matches", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "rank-search-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeTree(tree: unknown = subjectTree): Promise<void> {
    await writeFile(
      join(dir, "tree.gedcomx.json"),
      JSON.stringify(tree, null, 2),
      "utf-8",
    );
  }

  async function stage(results: unknown[]): Promise<string> {
    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: { results },
    });
    if (!handle) throw new Error("expected a staged handle");
    return handle.resultsRef;
  }

  const readScoreLog = async (): Promise<Record<string, unknown>[]> => {
    const text = await readFile(
      join(dir, "results/match-scores.jsonl"),
      "utf-8",
    );
    return text
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l));
  };

  // ── C2: subject enrichment + honest degradation ────────────────────────────

  async function writeResearch(doc: unknown): Promise<void> {
    await writeFile(join(dir, "research.json"), JSON.stringify(doc, null, 2), "utf-8");
  }

  /** A tree person with a name and nothing else — the ark-less `I*` stub that
   *  scores uniformly near-zero against every candidate. */
  const starvedTree = {
    persons: [{ id: "I1", names: [{ preferred: true, given: "James", surname: "Stephens" }] }],
    relationships: [],
    sources: [],
  };

  it("enriches the subject from assertions linked through person_evidence", async () => {
    await writeTree(starvedTree);
    await writeResearch({
      person_evidence: [
        { id: "pe_001", person_id: "I1", assertion_id: "a_001" },
        { id: "pe_002", person_id: "I1", assertion_id: "a_002" },
        // a different person's evidence must not leak onto the subject
        { id: "pe_003", person_id: "I9", assertion_id: "a_003" },
      ],
      assertions: [
        { id: "a_001", fact_type: "birth", value: "born 15 August 1858, Memphis" },
        { id: "a_002", fact_type: "residence", structured_value: { place: "Acme, New Mexico" } },
        { id: "a_003", fact_type: "birth", structured_value: { year: "1799" } },
      ],
    });
    scorePairMock.mockResolvedValue(scoreResult(0.9));
    const ref = await stage([candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" })]);

    const out = await rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: "I1" }, LOCAL);

    expect(out.subjectEnrichedFacts).toBe(2);
    const sentSubject = scorePairMock.mock.calls[0][2] as any;
    const facts = sentSubject.persons[0].facts;
    // free-text year recovered; structured place carried through
    expect(facts).toContainEqual({ type: "Birth", date: "1858" });
    expect(facts).toContainEqual({ type: "Residence", place: "Acme, New Mexico" });
    // the other person's assertion did not leak in
    expect(JSON.stringify(facts)).not.toContain("1799");
  });

  // A superseded link is usually one already shown to belong to a namesake, and
  // negative evidence places the person where they were NOT; enriching from
  // either pulls the ranking toward the wrong human.
  it.each([
    ["a superseded person_evidence link", { superseded_by: "pe_009" }, {}],
    ["negative evidence", {}, { record_basis: "absent" }],
  ])("does not enrich from %s", async (_label, peExtra, aExtra) => {
    await writeTree(starvedTree);
    await writeResearch({
      person_evidence: [
        { id: "pe_001", person_id: "I1", assertion_id: "a_001", ...peExtra },
        { id: "pe_002", person_id: "I1", assertion_id: "a_002" },
      ],
      assertions: [
        { id: "a_001", fact_type: "residence", structured_value: { place: "Wrong Town" }, ...aExtra },
        { id: "a_002", fact_type: "residence", structured_value: { place: "Acme, New Mexico" } },
      ],
    });
    scorePairMock.mockResolvedValue(scoreResult(0.9));
    const ref = await stage([candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" })]);

    const out = await rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: "I1" }, LOCAL);

    expect(out.subjectEnrichedFacts).toBe(1);
    const facts = (scorePairMock.mock.calls[0][2] as any).persons[0].facts;
    expect(facts).toEqual([{ type: "Residence", place: "Acme, New Mexico" }]);
  });

  // `fact_type` is an OPEN enum, so an assertion carrying "constructor" is
  // schema-valid. `ASSERTION_FACT_TYPE_TO_TREE[fact_type]` then indexed out the
  // `Object` function, which is truthy — so the `!treeType` drop-the-unmapped
  // guard could not fire, and the fact it pushed lost its `type` on the JSON
  // round-trip into the scorer.
  it("drops an assertion whose fact_type is an inherited Object.prototype key", async () => {
    await writeTree(starvedTree);
    const protoKeys = Object.getOwnPropertyNames(Object.prototype);
    await writeResearch({
      person_evidence: protoKeys.map((k, i) => ({
        id: `pe_${i}`,
        person_id: "I1",
        assertion_id: `a_${i}`,
      })),
      assertions: protoKeys.map((k, i) => ({
        id: `a_${i}`,
        fact_type: k,
        structured_value: { year: "1858", place: "Memphis, Tennessee" },
      })),
    });
    scorePairMock.mockResolvedValue(scoreResult(0.9));
    const ref = await stage([candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" })]);

    await rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: "I1" }, LOCAL);

    const sentSubject = scorePairMock.mock.calls[0][2] as any;
    const facts = sentSubject.persons[0].facts ?? [];
    expect(facts.filter((f: any) => typeof f.type !== "string")).toEqual([]);
    expect(facts).toEqual([]);
  });

  // A household record's spouse and children can only count when the subject's
  // family is sent with them: alone, the right 1865 household in
  // thomas-hanrahan-marriage scored under the floor and its page read as a real
  // negative.
  it("sends FamilySearch's matcher the enriched subject with their family", async () => {
    await writeTree({
      persons: [
        { id: "I1", gender: "Male", names: [{ preferred: true, given: "Thomas", surname: "Hanrahan" }], facts: [{ type: "Birth", date: "1840", place: "Ireland" }] },
        { id: "I2", gender: "Female", names: [{ preferred: true, given: "Johanna", surname: "Ryan" }] },
        { id: "I3", gender: "Female", names: [{ preferred: true, given: "Mary", surname: "Hanrahan" }] },
        { id: "I9", names: [{ preferred: true, given: "Unrelated", surname: "Person" }] },
      ],
      relationships: [
        { id: "R1", type: "Couple", person1: "I1", person2: "I2" },
        { id: "R2", type: "ParentChild", parent: "I1", child: "I3" },
        { id: "R3", type: "ParentChild", parent: "I2", child: "I3" },
      ],
      sources: [],
    });
    await writeResearch({
      person_evidence: [{ id: "pe_001", person_id: "I1", assertion_id: "a_001" }],
      assertions: [{ id: "a_001", fact_type: "residence", structured_value: { year: "1880", place: "Saratoga, New York" } }],
    });
    scorePairMock.mockResolvedValue(scoreResult(0.2));
    const ref = await stage([candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" })]);

    await rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: "I1" }, LOCAL);

    const [, , sent, sentId] = scorePairMock.mock.calls[0] as any[];
    expect(sentId).toBe("I1");
    expect(sent.persons.map((p: any) => p.id)).toEqual(["I1", "I2", "I3"]);
    expect(sent.relationships.map((r: any) => r.id).sort()).toEqual(["R1", "R2", "R3"]);
    // the subject sent is the enriched one, not the bare tree person
    expect(sent.persons[0].facts).toContainEqual({ type: "Residence", date: "1880", place: "Saratoga, New York" });
  });

  it("sends a subject the tree relates to no one alone", async () => {
    await writeTree();
    scorePairMock.mockResolvedValue(scoreResult(0.9));
    const ref = await stage([candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" })]);

    await rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: SUBJECT_ID }, LOCAL);

    const sent = scorePairMock.mock.calls[0][2] as any;
    expect(sent.persons.map((p: any) => p.id)).toEqual([SUBJECT_ID]);
    expect(sent.relationships ?? []).toEqual([]);
  });

  it("withholds the ranking when the subject has no dated or placed fact", async () => {
    await writeTree(starvedTree);
    scorePairMock.mockResolvedValue(scoreResult(0.001));
    const ref = await stage([
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" }),
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA2", primaryId: "p2" }),
    ]);

    const out = await rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: "I1" }, LOCAL);

    // Empty ON PURPOSE — a ranked-looking list here would be search order.
    expect(out.matches).toEqual([]);
    expect(out.returnedCount).toBe(0);
    expect(out.subjectResolvable).toBe(false);
    expect(out.diagnostic).toMatch(/no fact with a date or place/);
    // the scoring still happened, so the calibration log is intact
    expect(out.scoredCount).toBe(2);
  });

  it("keeps a real negative distinguishable from a starved subject", async () => {
    await writeTree(); // subjectTree HAS a Birth date → scoreable
    scorePairMock.mockResolvedValue(scoreResult(0.001));
    const ref = await stage([candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" })]);

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.subjectResolvable).toBe(false);
    expect(out.diagnostic).toMatch(/real negative/);
    // subject was fine, so the caller still sees what was scored
    expect(out.matches.length).toBe(1);
  });

  it("falls back to the bare tree person when research.json is absent", async () => {
    await writeTree();
    scorePairMock.mockResolvedValue(scoreResult(0.8));
    const ref = await stage([candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" })]);

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.subjectEnrichedFacts).toBeUndefined();
    expect(out.matches).toHaveLength(1);
  });

  it("reports candidate thinness without thresholding on it", async () => {
    await writeTree();
    scorePairMock.mockResolvedValue(scoreResult(0.8));
    const thin = candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" });
    const rich = candidate({ recordId: "ark:/61903/1:1:AAAA-AA2", primaryId: "p2", birthDate: "1858" });
    (rich as any).events = [{ type: "Census", date: "1900", place: "Jackson, TN" }];
    const ref = await stage([thin, rich]);

    const out = await rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: SUBJECT_ID }, LOCAL);

    const byId = Object.fromEntries(out.matches.map((m) => [m.recordId, m.candidateFactCount]));
    expect(byId["ark:/61903/1:1:AAAA-AA1"]).toBe(0);
    expect(byId["ark:/61903/1:1:AAAA-AA2"]).toBe(2);
    // both are still returned — thinness is reported, never filtered
    expect(out.matches).toHaveLength(2);
  });

  // ── Birth-year conflict flag (#3658) ───────────────────────────────────────

  describe("birth-year conflict flag", () => {
    // The default subject was born 4 Dec 1917.
    const rank = async (candidates: unknown[], tree?: unknown) => {
      await writeTree(tree);
      scorePairMock.mockResolvedValue(scoreResult(0.86));
      const ref = await stage(candidates);
      return rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: SUBJECT_ID }, LOCAL);
    };
    const byId = (out: { matches: { recordId: string }[] }, id: string) =>
      out.matches.find((m) => m.recordId === id) as Record<string, unknown>;

    it("flags a candidate three years off the subject, with the signed gap", async () => {
      const older = candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1", birthDate: "1914" });
      const younger = candidate({ recordId: "ark:/61903/1:1:AAAA-AA2", primaryId: "p2", birthDate: "abt 1921" });
      const out = await rank([older, younger]);
      expect(byId(out, "ark:/61903/1:1:AAAA-AA1")).toMatchObject({ birthYearConflict: true, birthYearGap: -3 });
      expect(byId(out, "ark:/61903/1:1:AAAA-AA2")).toMatchObject({ birthYearConflict: true, birthYearGap: 4 });
    });

    it("does not flag a candidate one or two years off (the threshold is MORE than two)", async () => {
      const one = candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1", birthDate: "1916" });
      const two = candidate({ recordId: "ark:/61903/1:1:AAAA-AA2", primaryId: "p2", birthDate: "1919" });
      const same = candidate({ recordId: "ark:/61903/1:1:AAAA-AA3", primaryId: "p3", birthDate: "4 Dec 1917" });
      const out = await rank([one, two, same]);
      for (const id of ["AA1", "AA2", "AA3"]) {
        const m = byId(out, `ark:/61903/1:1:AAAA-${id}`);
        expect(m).not.toHaveProperty("birthYearConflict");
        expect(m).not.toHaveProperty("birthYearGap");
      }
    });

    it("reads a christening-only candidate's year from its Christening or Baptism event", async () => {
      const chr = candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" });
      (chr as any).events = [{ type: "Christening", date: "5 Mar 1913" }];
      const bap = candidate({ recordId: "ark:/61903/1:1:AAAA-AA2", primaryId: "p2" });
      (bap as any).events = [{ type: "baptism", date: "1917" }];
      const out = await rank([chr, bap]);
      expect(byId(out, "ark:/61903/1:1:AAAA-AA1")).toMatchObject({ birthYearConflict: true, birthYearGap: -4 });
      expect(byId(out, "ark:/61903/1:1:AAAA-AA2")).not.toHaveProperty("birthYearConflict");
    });

    it("prefers birthDate over a christening event when both are present", async () => {
      const both = candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1", birthDate: "1917" });
      (both as any).events = [{ type: "Christening", date: "1900" }];
      const out = await rank([both]);
      expect(byId(out, "ark:/61903/1:1:AAAA-AA1")).not.toHaveProperty("birthYearConflict");
    });

    it("never flags when the candidate has no birth year", async () => {
      const dateless = candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" });
      const out = await rank([dateless]);
      expect(byId(out, "ark:/61903/1:1:AAAA-AA1")).not.toHaveProperty("birthYearConflict");
    });

    it("never flags when the subject has no birth year", async () => {
      const noBirth = { persons: [{ id: SUBJECT_ID, names: [{ preferred: true, given: "K", surname: "Q" }], facts: [{ type: "Residence", date: "1950", place: "Ohio" }] }], relationships: [], sources: [] };
      const far = candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1", birthDate: "1850" });
      const out = await rank([far], noBirth);
      expect(byId(out, "ark:/61903/1:1:AAAA-AA1")).not.toHaveProperty("birthYearConflict");
    });

    it("falls back to a baptism year when the subject has no birth fact", async () => {
      const bapt = { persons: [{ id: SUBJECT_ID, names: [{ preferred: true, given: "K", surname: "Q" }], facts: [{ type: "Baptism", date: "1826" }] }], relationships: [], sources: [] };
      const far = candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1", birthDate: "1821" });
      const out = await rank([far], bapt);
      expect(byId(out, "ark:/61903/1:1:AAAA-AA1")).toMatchObject({ birthYearConflict: true, birthYearGap: -5 });
    });

    it("keeps the high score and rank untouched: the flag is advice, not a scoring change", async () => {
      const far = candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1", birthDate: "1912" });
      const out = await rank([far]);
      const m = byId(out, "ark:/61903/1:1:AAAA-AA1");
      expect(m.matchScore).toBe(0.86);
      expect(m.matchRank).toBe(1);
    });
  });

  // ── Surname not on the subject (#2213 d33) ─────────────────────────────────

  describe("surname-not-on-subject flag", () => {
    const juanita = (extra: Record<string, unknown> = {}) => ({
      id: "I1",
      gender: "Female",
      names: [{ preferred: true, given: "Juanita Ruth", surname: "Kimbrell" }],
      facts: [{ type: "Birth", date: "1921" }],
      ...extra,
    });
    const treeWith = (persons: unknown[], relationships: unknown[] = []) => ({
      persons: [juanita(), ...persons],
      relationships,
      sources: [],
    });
    const hit = (recordId: string, surname: string, given = "Juanita") => {
      const c = candidate({ recordId, primaryId: "p1", personName: `${given} ${surname}`, birthDate: "1921" });
      (c as any).gedcomx.persons[0].names = [{ preferred: true, given, surname }];
      return c;
    };
    const rank = async (candidates: unknown[], tree: unknown = treeWith([])) => {
      await writeTree(tree);
      scorePairMock.mockResolvedValue(scoreResult(0.71));
      const ref = await stage(candidates);
      return rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: "I1" }, LOCAL);
    };
    const only = (out: { matches: unknown[] }) => out.matches[0] as Record<string, unknown>;

    it("flags a hit under a surname the subject bears nowhere, and says so in a note", async () => {
      const out = await rank([hit("ark:/61903/1:1:6XJ4-K2F", "Fenstermaker")]);
      expect(only(out)).toMatchObject({ surnameNotOnSubject: true, candidateSurname: "Fenstermaker" });
      expect(out.surnameNote).toBe(SURNAME_NOT_ON_SUBJECT_NOTE);
    });

    it("keeps the score and rank untouched: the flag is advice, not a scoring change", async () => {
      const out = await rank([hit("ark:/61903/1:1:6XJ4-K2F", "Fenstermaker")]);
      expect(only(out)).toMatchObject({ matchScore: 0.71, matchRank: 1 });
    });

    it("does not flag a spelling variant of her own surname", async () => {
      const out = await rank([hit("ark:/61903/1:1:AAAA-AA1", "Kimbrel"), hit("ark:/61903/1:1:AAAA-AA2", "KIMBRELL")]);
      for (const m of out.matches) expect(m).not.toHaveProperty("surnameNotOnSubject");
      expect(out).not.toHaveProperty("surnameNote");
    });

    it("does not flag a one-letter variant (Flyn / Flynn)", async () => {
      const flynn = { persons: [juanita({ names: [{ preferred: true, given: "Mary", surname: "Flynn" }] })], relationships: [], sources: [] };
      const out = await rank([hit("ark:/61903/1:1:AAAA-AA1", "Flyn", "Mary")], flynn);
      expect(only(out)).not.toHaveProperty("surnameNotOnSubject");
    });

    it("does not flag the surname of a tree spouse", async () => {
      const tree = treeWith(
        [{ id: "I4", names: [{ preferred: true, given: "Robert", surname: "Fenstermaker" }] }],
        [{ id: "R9", type: "Couple", person1: "I1", person2: "I4" }],
      );
      const out = await rank([hit("ark:/61903/1:1:6XJ4-K2F", "Fenstermaker")], tree);
      expect(only(out)).not.toHaveProperty("surnameNotOnSubject");
    });

    it("does not flag a maiden-name record when her parent carries that surname", async () => {
      const tree = {
        persons: [
          juanita({ names: [{ preferred: true, given: "Mary", surname: "Jones" }] }),
          { id: "I2", names: [{ preferred: true, given: "John", surname: "Smith" }] },
        ],
        relationships: [{ id: "R1", type: "ParentChild", parent: "I2", child: "I1" }],
        sources: [],
      };
      const out = await rank([hit("ark:/61903/1:1:AAAA-AA1", "Smith", "Mary")], tree);
      expect(only(out)).not.toHaveProperty("surnameNotOnSubject");
    });

    it("does not flag the surname of a tree child", async () => {
      const tree = treeWith(
        [{ id: "I5", names: [{ preferred: true, given: "Carol", surname: "Fenstermaker" }] }],
        [{ id: "R1", type: "ParentChild", parent: "I1", child: "I5" }],
      );
      const out = await rank([hit("ark:/61903/1:1:6XJ4-K2F", "Fenstermaker")], tree);
      expect(only(out)).not.toHaveProperty("surnameNotOnSubject");
    });

    it("does not flag a surname from a linked name assertion", async () => {
      await writeResearch({
        assertions: [
          { id: "a_001", fact_type: "name", value: "Juanita Fenstermaker", structured_value: { given: "Juanita", surname: "Fenstermaker" } },
        ],
        person_evidence: [{ id: "pe_001", assertion_id: "a_001", person_id: "I1", confidence: "probable" }],
      });
      const out = await rank([hit("ark:/61903/1:1:6XJ4-K2F", "Fenstermaker")]);
      expect(only(out)).not.toHaveProperty("surnameNotOnSubject");
    });

    it("compares compound surnames token by token", async () => {
      const garcia = { persons: [juanita({ names: [{ preferred: true, given: "María", surname: "García López" }] })], relationships: [], sources: [] };
      const out = await rank([hit("ark:/61903/1:1:AAAA-AA1", "García", "María")], garcia);
      expect(only(out)).not.toHaveProperty("surnameNotOnSubject");
    });

    it("ignores a shared particle: van Dyke vs Van Buren is still flagged", async () => {
      const vd = { persons: [juanita({ names: [{ preferred: true, given: "Anna", surname: "van Dyke" }] })], relationships: [], sources: [] };
      const out = await rank([hit("ark:/61903/1:1:AAAA-AA1", "Van Buren", "Anna")], vd);
      expect(only(out)).toMatchObject({ surnameNotOnSubject: true, candidateSurname: "Van Buren" });
    });

    describe("a particle spaced differently from the tree's", () => {
      const withSurname = (surname: string) => ({
        persons: [juanita({ names: [{ preferred: true, given: "Anna", surname }] })],
        relationships: [],
        sources: [],
      });
      const flagged = async (tree: string, record: string) =>
        only(await rank([hit("ark:/61903/1:1:AAAA-AA1", record, "Anna")], withSurname(tree)));

      it.each([
        ["VanBuren", "Van Buren"],
        ["Van Buren", "VanBuren"],
        ["McWilliams", "Mc Williams"],
        ["McAndrew", "Mc Andrew"],
        ["Mc Andrew", "McAndrew"],
        ["Vanderlinde", "Van der Linde"],
        ["StClair", "St. Clair"],
        ["De La Cruz", "Delacruz"],
        ["McAndrew", "Mc Andrews"],
        ["Vanderlinden", "Van der Linde"],
        ["St.Clair", "St Claire"],
        ["Van-Buren", "VanBuran"],
        ["O'Brien", "O Brien"],
        ["Van Der", "Vander"],
        ["Le Roy", "LeRoy"],
        ["Van Os", "Vanos"],
      ])("does not flag %s vs %s", async (tree, record) => {
        expect(await flagged(tree, record)).not.toHaveProperty("surnameNotOnSubject");
      });

      it.each([
        ["Van Buren", "van Dyke"],
        ["van Dyke", "Van Deusen"],
        ["McWilliams", "Mc Lean"],
        ["VanBuren", "Van Bergen"],
      ])("still flags %s vs %s (joined tokens are not compared by Soundex)", async (tree, record) => {
        expect(await flagged(tree, record)).toMatchObject({ surnameNotOnSubject: true });
      });

      it.each([
        ["Linde, van der", "Berg, van der"],
        ["Rosa, de la", "Cruz, de la"],
        ["Linde, van der", "Vander"],
      ])("still flags %s vs %s (a particle run after the last word is not a word)", async (tree, record) => {
        expect(await flagged(tree, record)).toMatchObject({ surnameNotOnSubject: true });
      });

      it.each([
        ["da Silva", "da Costa"],
        ["dos Santos", "dos Reis"],
        ["Garcia y Lopez", "Martinez y Ruiz"],
        ["van 't Hof", "van 't Veer"],
      ])("still flags %s vs %s (a shared word of three letters or fewer is not a match)", async (tree, record) => {
        expect(await flagged(tree, record)).toMatchObject({ surnameNotOnSubject: true });
      });

      it("still matches a tree Van Buren against a record indexed Buren", async () => {
        expect(await flagged("Van Buren", "Buren")).not.toHaveProperty("surnameNotOnSubject");
      });

      it("still matches O'Hare against OHare", async () => {
        expect(await flagged("O'Hare", "OHare")).not.toHaveProperty("surnameNotOnSubject");
      });
    });

    it("falls back to the last word of personName when the row has no gedcomx", async () => {
      const bare = candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", hasGedcomx: false, personName: "Juanita Fenstermaker" });
      const out = await rank([bare]);
      expect(only(out)).toMatchObject({ surnameNotOnSubject: true, candidateSurname: "Fenstermaker" });
    });

    it("flags distinct surnames that share a suffix (Olson vs Nelson, Henderson vs Anderson)", async () => {
      const nelson = { persons: [juanita({ names: [{ preferred: true, given: "Mary", surname: "Nelson" }] })], relationships: [], sources: [] };
      const out = await rank([hit("ark:/61903/1:1:AAAA-AA1", "Olson", "Mary")], nelson);
      expect(only(out)).toMatchObject({ surnameNotOnSubject: true, candidateSurname: "Olson" });
      const anderson = { persons: [juanita({ names: [{ preferred: true, given: "Mary", surname: "Anderson" }] })], relationships: [], sources: [] };
      const out2 = await rank([hit("ark:/61903/1:1:AAAA-AA2", "Henderson", "Mary")], anderson);
      expect(only(out2)).toMatchObject({ surnameNotOnSubject: true, candidateSurname: "Henderson" });
    });

    it("does not flag a one-edit spelling (Smith / Smyth)", async () => {
      const smith = { persons: [juanita({ names: [{ preferred: true, given: "Mary", surname: "Smith" }] })], relationships: [], sources: [] };
      const out = await rank([hit("ark:/61903/1:1:AAAA-AA1", "Smyth", "Mary")], smith);
      expect(only(out)).not.toHaveProperty("surnameNotOnSubject");
    });

    it.each([
      ["Stephens", "Stevens"],
      ["Reilly", "Riley"],
      ["Christensen", "Christiansen"],
      ["Johansson", "Johnson"],
    ])("does not flag a fuzzy-search variant more than one edit apart (%s / %s)", async (own, indexed) => {
      const tree = { persons: [juanita({ names: [{ preferred: true, given: "Mary", surname: own }] })], relationships: [], sources: [] };
      const out = await rank([hit("ark:/61903/1:1:AAAA-AA1", indexed, "Mary")], tree);
      expect(only(out)).not.toHaveProperty("surnameNotOnSubject");
      expect(out).not.toHaveProperty("surnameNote");
    });

    it("flags a different non-Latin surname, which has no Soundex code (Иванов / Петров)", async () => {
      const tree = { persons: [juanita({ names: [{ preferred: true, given: "Мария", surname: "Иванов" }] })], relationships: [], sources: [] };
      const out = await rank([hit("ark:/61903/1:1:AAAA-AA1", "Петров", "Мария")], tree);
      expect(only(out)).toMatchObject({ surnameNotOnSubject: true, candidateSurname: "Петров" });
    });

    it("does not flag a record whose persona also carries her own surname", async () => {
      const both = hit("ark:/61903/1:1:6XJ4-K2F", "Fenstermaker");
      (both as any).gedcomx.persons[0].names.push({ given: "Juanita", surname: "Kimbrell", type: "BirthName" });
      const out = await rank([both]);
      expect(only(out)).not.toHaveProperty("surnameNotOnSubject");
    });

    it("skips a generational suffix in the personName fallback", async () => {
      const smith = { persons: [juanita({ names: [{ preferred: true, given: "John", surname: "Smith" }] })], relationships: [], sources: [] };
      const bare = candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", hasGedcomx: false, personName: "John Smith Jr." });
      const out = await rank([bare], smith);
      expect(only(out)).not.toHaveProperty("surnameNotOnSubject");
    });

    it("flags against the tree family's surnames when the subject has a given name only", async () => {
      const tree = {
        persons: [
          juanita({ names: [{ preferred: true, given: "Juanita" }] }),
          { id: "I2", names: [{ preferred: true, given: "Oscar", surname: "Kimbrell" }] },
        ],
        relationships: [{ id: "R1", type: "ParentChild", parent: "I2", child: "I1" }],
        sources: [],
      };
      const out = await rank([hit("ark:/61903/1:1:6XJ4-K2F", "Fenstermaker")], tree);
      expect(only(out)).toMatchObject({ surnameNotOnSubject: true, candidateSurname: "Fenstermaker" });
    });

    it("never flags when neither the subject nor their tree family has a surname", async () => {
      const noSurname = { persons: [juanita({ names: [{ preferred: true, given: "Juanita" }] })], relationships: [], sources: [] };
      const out = await rank([hit("ark:/61903/1:1:6XJ4-K2F", "Fenstermaker")], noSurname);
      expect(only(out)).not.toHaveProperty("surnameNotOnSubject");
      expect(out).not.toHaveProperty("surnameNote");
    });

    it("emits no note when the ranking was withheld", async () => {
      const starved = { persons: [{ id: "I1", names: [{ preferred: true, given: "Juanita", surname: "Kimbrell" }] }], relationships: [], sources: [] };
      await writeTree(starved);
      scorePairMock.mockResolvedValue(scoreResult(0.001));
      const ref = await stage([hit("ark:/61903/1:1:6XJ4-K2F", "Fenstermaker")]);
      const out = await rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: "I1" }, LOCAL);
      expect(out.matches).toEqual([]);
      expect(out).not.toHaveProperty("surnameNote");
    });
  });

  // ── Return shape / ordering / top-N ────────────────────────────────────────

  it("returns top-N stubs sorted by matchScore desc (nulls last), searchRank preserved", async () => {
    await writeTree();
    // c5 has no gedcomx → skipped, scored null with no FS call (fast).
    const ref = await stage([
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1", personName: "Best" }),
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA2", primaryId: "p2", personName: "Low" }),
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA3", primaryId: "p3", personName: "Mid" }),
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA5", hasGedcomx: false, personName: "NoDoc" }),
    ]);

    const scores: Record<string, number> = { p1: 0.99, p2: 0.3, p3: 0.72 };
    scorePairMock.mockImplementation(async (_g1, id1) =>
      scoreResult(scores[id1]),
    );

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.subjectId).toBe(SUBJECT_ID);
    expect(out.scoredCount).toBe(4);
    expect(out.returnedCount).toBe(4);
    expect(out.scoringErrors).toBe(0);
    expect(out.scoreLogError).toBeNull();

    // Sorted: p1(0.99) → p3(0.72) → p2(0.30) → the no-gedcomx null last.
    expect(out.matches.map((m) => m.recordId)).toEqual([
      "ark:/61903/1:1:AAAA-AA1",
      "ark:/61903/1:1:AAAA-AA3",
      "ark:/61903/1:1:AAAA-AA2",
      "ark:/61903/1:1:AAAA-AA5",
    ]);
    expect(out.matches.map((m) => m.matchRank)).toEqual([1, 2, 3, 4]);
    // searchRank carries the original staged position (1-based).
    expect(out.matches.map((m) => m.searchRank)).toEqual([1, 3, 2, 4]);
    expect(out.matches[0].matchScore).toBeCloseTo(0.99);
    expect(out.matches[0]).not.toHaveProperty("matchConfidence");
    expect(out.matches[3].matchScore).toBeNull();
    // The no-gedcomx candidate never hit the scorer.
    expect(scorePairMock).toHaveBeenCalledTimes(3);
  });

  it("returns exactly `top` stubs when top < scoredCount", async () => {
    await writeTree();
    const ref = await stage([
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" }),
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA2", primaryId: "p2" }),
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA3", primaryId: "p3" }),
    ]);
    const scores: Record<string, number> = { p1: 0.9, p2: 0.4, p3: 0.7 };
    scorePairMock.mockImplementation(async (_g1, id1) => scoreResult(scores[id1]));

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
      top: 2,
    }, LOCAL);

    expect(out.scoredCount).toBe(3);
    expect(out.returnedCount).toBe(2);
    expect(out.matches).toHaveLength(2);
    expect(out.matches.map((m) => m.recordId)).toEqual([
      "ark:/61903/1:1:AAAA-AA1",
      "ark:/61903/1:1:AAAA-AA3",
    ]);
  });

  // ── Full-set score-log append + best-effort scoreLogError ──────────────────

  it("appends the FULL scored set (not just top) to results/match-scores.jsonl", async () => {
    await writeTree();
    const ref = await stage([
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1", personName: "Best", birthDate: "1917", collectionTitle: "Find A Grave Index" }),
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA2", primaryId: "p2" }),
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA3", primaryId: "p3" }),
    ]);
    const scores: Record<string, number> = { p1: 0.99, p2: 0.2, p3: 0.6 };
    scorePairMock.mockImplementation(async (_g1, id1) =>
      scoreResult(scores[id1]),
    );

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
      top: 1, // only 1 returned, but all 3 must be logged
    }, LOCAL);

    expect(out.returnedCount).toBe(1);

    const log = await readScoreLog();
    expect(log).toHaveLength(3);
    // Ordered by match_rank ascending; snake_case; verbatim ARK record_id.
    expect(log.map((l) => l.match_rank)).toEqual([1, 2, 3]);
    expect(log.map((l) => l.record_id)).toEqual([
      "ark:/61903/1:1:AAAA-AA1",
      "ark:/61903/1:1:AAAA-AA3",
      "ark:/61903/1:1:AAAA-AA2",
    ]);
    expect(log[0]).toMatchObject({
      subject_id: SUBJECT_ID,
      staged_results_ref: ref,
      search_rank: 1,
      person_name: "Best",
      birth_date: "1917",
      collection_title: "Find A Grave Index",
      match_score: 0.99,
      scorer: "familysearch",
      model: null,
    });
    expect(log[0]).not.toHaveProperty("match_confidence");
    expect(typeof log[0].performed).toBe("string");
  });

  it("surfaces scoreLogError (and still succeeds) when the log append fails", async () => {
    await writeTree();
    const ref = await stage([
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" }),
    ]);
    scorePairMock.mockResolvedValue(scoreResult(0.9));

    // Force EISDIR: pre-create the score-log path as a directory.
    await mkdir(join(dir, "results/match-scores.jsonl"), { recursive: true });

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.scoreLogError).toBeTruthy();
    expect(typeof out.scoreLogError).toBe("string");
    // The rank call itself still returned its matches.
    expect(out.returnedCount).toBe(1);
    expect(out.matches[0].matchScore).toBeCloseTo(0.9);
  });

  // ── Null-score handling (never dropped) ────────────────────────────────────

  it("keeps a persistently-failing pair with matchScore null and counts scoringErrors", async () => {
    await writeTree();
    const ref = await stage([
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" }),
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA4", primaryId: "pfail" }),
    ]);
    scorePairMock.mockImplementation(async (_g1, id1) => {
      if (id1 === "pfail") throw new Error("transient FS failure");
      return scoreResult(0.95);
    });

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.scoredCount).toBe(2);
    expect(out.scoringErrors).toBe(1);
    // The failing pair is present (nulls last), never dropped.
    const failed = out.matches.find((m) => m.recordId === "ark:/61903/1:1:AAAA-AA4");
    expect(failed).toBeDefined();
    expect(failed!.matchScore).toBeNull();
    expect(out.matches).toHaveLength(2);
  });

  it("does NOT count a skipped (no gedcomx / no primaryId) candidate as a scoringError", async () => {
    await writeTree();
    const ref = await stage([
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" }),
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA5", hasGedcomx: false }),
    ]);
    scorePairMock.mockResolvedValue(scoreResult(0.9));

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.scoringErrors).toBe(0);
    expect(out.scoredCount).toBe(2);
    const skipped = out.matches.find((m) => m.recordId === "ark:/61903/1:1:AAAA-AA5");
    expect(skipped!.matchScore).toBeNull();
    expect(scorePairMock).toHaveBeenCalledTimes(1);
  });

  // ── subjectResolvable: false ───────────────────────────────────────────────

  it("sets subjectResolvable:false when every score sits at/below the degenerate floor", async () => {
    await writeTree();
    const ref = await stage([
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" }),
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA2", primaryId: "p2" }),
    ]);
    scorePairMock.mockResolvedValue(scoreResult(0.001)); // near-zero

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.subjectResolvable).toBe(false);
  });

  it("omits subjectResolvable when at least one score clears the floor", async () => {
    await writeTree();
    const ref = await stage([
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" }),
    ]);
    scorePairMock.mockResolvedValue(scoreResult(0.8));

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.subjectResolvable).toBeUndefined();
  });

  // ── Attachments: the subject's FamilySearch id, not its tree id ───────────

  describe("checkAttachments", () => {
    const ATTACHED = "ark:/61903/1:1:AAAA-AA1";
    const ELSEWHERE = "ark:/61903/1:1:AAAA-AA2";

    const treeOf = (person: Record<string, unknown>) => ({
      persons: [
        {
          names: [{ preferred: true, given: "Kenneth Werner", surname: "Quass" }],
          facts: [{ type: "Birth", date: "4 Dec 1917" }],
          ...person,
        },
      ],
      relationships: [],
      sources: [],
    });

    async function rankWithAttachments(
      subjectId: string,
    ): Promise<Awaited<ReturnType<typeof rankSearchMatches>>> {
      const ref = await stage([
        candidate({ recordId: ATTACHED, primaryId: "p1" }),
        candidate({ recordId: ELSEWHERE, primaryId: "p2" }),
      ]);
      scorePairMock.mockResolvedValue(scoreResult(0.8));
      sourceAttachmentsMock.mockResolvedValue({
        attachments: {
          [ATTACHED]: [{ personId: SUBJECT_ID, tags: [] }],
          [ELSEWHERE]: [{ personId: "LZZZ-ZZZ", tags: [] }],
        },
        unattached: [],
      });
      return rankSearchMatches(
        { projectPath: dir, stagedResultsRef: ref, subjectId, checkAttachments: true },
        LOCAL,
      );
    }

    const flags = (out: Awaited<ReturnType<typeof rankSearchMatches>>, id: string) => {
      const m = out.matches.find((x) => x.recordId === id)!;
      return { attachedToSubject: m.attachedToSubject, attachedToOther: m.attachedToOther };
    };

    it("reads an I-numbered subject's FamilySearch id from its ark", async () => {
      await writeTree(treeOf({ id: "I1", ark: `ark:/61903/4:1:${SUBJECT_ID}` }));
      const out = await rankWithAttachments("I1");

      expect(flags(out, ATTACHED)).toEqual({ attachedToSubject: true, attachedToOther: false });
      expect(flags(out, ELSEWHERE)).toEqual({ attachedToSubject: false, attachedToOther: true });
    });

    it("reads a resolver-URL ark in any case", async () => {
      await writeTree(
        treeOf({ id: "I1", ark: `https://familysearch.org/ark:/61903/4:1:${SUBJECT_ID.toLowerCase()}` }),
      );
      const out = await rankWithAttachments("I1");

      expect(flags(out, ATTACHED)).toEqual({ attachedToSubject: true, attachedToOther: false });
    });

    it("falls back to a tree id shaped like a FamilySearch id when there is no ark", async () => {
      await writeTree(treeOf({ id: SUBJECT_ID }));
      const out = await rankWithAttachments(SUBJECT_ID);

      expect(flags(out, ATTACHED)).toEqual({ attachedToSubject: true, attachedToOther: false });
      expect(flags(out, ELSEWHERE)).toEqual({ attachedToSubject: false, attachedToOther: true });
    });

    it("leaves both flags unset, and asks nothing, when the subject has no FamilySearch id", async () => {
      await writeTree(treeOf({ id: "I1" }));
      const out = await rankWithAttachments("I1");

      expect(sourceAttachmentsMock).not.toHaveBeenCalled();
      for (const m of out.matches) {
        expect(m).not.toHaveProperty("attachedToSubject");
        expect(m).not.toHaveProperty("attachedToOther");
      }
      expect(out.attachmentsChecked).toBe(false);
    });

    it("sets attachmentsChecked: false when the attachments call fails, and leaves it off on success", async () => {
      await writeTree(treeOf({ id: SUBJECT_ID }));
      const ok = await rankWithAttachments(SUBJECT_ID);
      expect(ok).not.toHaveProperty("attachmentsChecked");

      const ref = await stage([candidate({ recordId: ATTACHED, primaryId: "p1" })]);
      scorePairMock.mockResolvedValue(scoreResult(0.8));
      sourceAttachmentsMock.mockRejectedValue(new Error("FamilySearch source-attachments API error: 500"));
      const failed = await rankSearchMatches(
        { projectPath: dir, stagedResultsRef: ref, subjectId: SUBJECT_ID, checkAttachments: true },
        LOCAL,
      );
      expect(failed.attachmentsChecked).toBe(false);
    });

    it("carries the active matcher's realNegative floor on the result", async () => {
      await writeTree(treeOf({ id: SUBJECT_ID }));
      const out = await rankWithAttachments(SUBJECT_ID);
      expect(out.realNegativeFloor).toBe(0.01);
    });

    describe("when the attachments read fails (self-hosted beta E3)", () => {
      const connector = connectorPrincipal({
        accessToken: "dead-token",
        userId: "u_1",
        config: { webPublicUrl: "https://beta.example" },
      });
      async function rankAs(who: Parameters<typeof rankSearchMatches>[1], failure: Error) {
        await writeTree(treeOf({ id: SUBJECT_ID }));
        const ref = await stage([candidate({ recordId: ATTACHED, primaryId: "p1" })]);
        scorePairMock.mockResolvedValue(scoreResult(0.8));
        sourceAttachmentsMock.mockRejectedValue(failure);
        return rankSearchMatches(
          { projectPath: dir, stagedResultsRef: ref, subjectId: SUBJECT_ID, checkAttachments: true },
          who,
        );
      }

      it("a connector caller whose FamilySearch session ended gets the sign-in link, not a ranking without it", async () => {
        await expect(rankAs(connector, new Error(connectorReauthMessage(connector)))).rejects.toThrow(
          'FamilySearch session not accepted. Sign in again at https://beta.example/auth/familysearch/login, ' +
            'then come back here and say "continue". Nothing is lost.',
        );
      });

      it("any other failure still leaves a connector caller's ranking standing, flags unset", async () => {
        const out = await rankAs(connector, new Error("FamilySearch source-attachments API error: 500"));
        expect(out.matches).toHaveLength(1);
        expect(out.matches[0]).not.toHaveProperty("attachedToSubject");
      });

      it("the desktop is as before: a rejected session in this step does not fail the ranking", async () => {
        const out = await rankAs(LOCAL, new Error(REJECTED_TOKEN_MESSAGE));
        expect(out.matches).toHaveLength(1);
        expect(out.matches[0]).not.toHaveProperty("attachedToSubject");
      });
    });
  });

  // ── Empty staged results (not an error) ────────────────────────────────────

  it("returns an empty shape for an empty staged set without erroring or logging", async () => {
    await writeTree();
    await mkdir(join(dir, STAGING_SUBDIR), { recursive: true });
    const rel = `${STAGING_SUBDIR}/empty.json`;
    await writeFile(
      join(dir, rel),
      JSON.stringify({ tool: "record_search", payload: { results: [] } }),
      "utf-8",
    );

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: rel,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out).toMatchObject({ scoredCount: 0, returnedCount: 0, matches: [] });
    expect(out.scoreLogError).toBeNull();
    // No scoring, no token needed, no log written.
    expect(scorePairMock).not.toHaveBeenCalled();
    await expect(access(join(dir, "results/match-scores.jsonl"))).rejects.toThrow();
  });

  // ── Guard rejections ───────────────────────────────────────────────────────

  it("rejects a path-traversal ref", async () => {
    await writeTree();
    await expect(
      rankSearchMatches({
        projectPath: dir,
        stagedResultsRef: "../evil.json",
        subjectId: SUBJECT_ID,
      }, LOCAL),
    ).rejects.toThrow(/escapes the project directory/);
  });

  it("rejects a ref that is neither a staged handle nor a top-level results sidecar", async () => {
    await writeTree();
    await expect(
      rankSearchMatches({
        projectPath: dir,
        stagedResultsRef: "notresults/x.json",
        subjectId: SUBJECT_ID,
      }, LOCAL),
    ).rejects.toThrow(/must be a staged handle/);
  });

  it("rejects a missing staged file", async () => {
    await writeTree();
    await expect(
      rankSearchMatches({
        projectPath: dir,
        stagedResultsRef: `${STAGING_SUBDIR}/missing.json`,
        subjectId: SUBJECT_ID,
      }, LOCAL),
    ).rejects.toThrow(RoutineAnswer);
  });

  it("a staged ref that cannot be read (not a clean miss) is a fault, not a routine answer", async () => {
    fileStoreOnly("a directory where a file was expected has no Postgres form");
    await writeTree();
    await mkdir(join(dir, STAGING_SUBDIR, "a-directory.json"), { recursive: true });
    const fault = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: `${STAGING_SUBDIR}/a-directory.json`,
      subjectId: SUBJECT_ID,
    }, LOCAL).catch((e: unknown) => e);
    expect((fault as Error).message).toMatch(/could not be read/);
    expect(fault).not.toBeInstanceOf(RoutineAnswer);
  });

  it("a staged file that is not JSON is a fault, not a routine answer", async () => {
    await writeTree();
    await mkdir(join(dir, STAGING_SUBDIR), { recursive: true });
    await writeFile(join(dir, STAGING_SUBDIR, "broken.json"), "{not json", "utf8");
    const call = rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: `${STAGING_SUBDIR}/broken.json`,
      subjectId: SUBJECT_ID,
    }, LOCAL);
    await expect(call).rejects.toThrow(/is invalid JSON/);
    await expect(call).rejects.not.toThrow(RoutineAnswer);
  });

  it("rejects an envelope with no payload.results array", async () => {
    await writeTree();
    await mkdir(join(dir, STAGING_SUBDIR), { recursive: true });
    const rel = `${STAGING_SUBDIR}/malformed.json`;
    await writeFile(join(dir, rel), JSON.stringify({ tool: "record_search", payload: {} }), "utf-8");

    await expect(
      rankSearchMatches({
        projectPath: dir,
        stagedResultsRef: rel,
        subjectId: SUBJECT_ID,
      }, LOCAL),
    ).rejects.toThrow(/no payload\.results array/);
  });

  it("rejects a subjectId absent from tree.gedcomx.json, naming the id", async () => {
    await writeTree();
    const ref = await stage([
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" }),
    ]);
    await expect(
      rankSearchMatches({
        projectPath: dir,
        stagedResultsRef: ref,
        subjectId: "NOPE-XYZ",
      }, LOCAL),
    ).rejects.toThrow(/NOPE-XYZ/);
  });

  // ── Read-only + finalizable ────────────────────────────────────────────────

  it("never unlinks the staged file — it remains finalizable after ranking", async () => {
    await writeTree();
    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: {
        results: [candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" })],
      },
    });
    if (!handle) throw new Error("expected a staged handle");
    scorePairMock.mockResolvedValue(scoreResult(0.9));

    await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: handle.resultsRef,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    // Still on disk after the read-only rank call.
    await expect(access(join(dir, handle.resultsRef))).resolves.toBeUndefined();

    // And research_log_append's finalize path still works against it.
    const final = await finalizeStagedResults({
      projectPath: dir,
      stagedResultsRef: handle.resultsRef,
      logId: "log_001",
      expectedTool: "record_search",
    });
    expect(final.resultsRef).toBe("results/log_001.json");
    await expect(access(join(dir, "results/log_001.json"))).resolves.toBeUndefined();
  });

  // ── Finalized-ref acceptance ───────────────────────────────────────────────

  it("also accepts a finalized top-level results/<log_id>.json ref", async () => {
    await writeTree();
    await mkdir(join(dir, "results"), { recursive: true });
    const rel = "results/log_007.json";
    await writeFile(
      join(dir, rel),
      JSON.stringify({
        log_id: "log_007",
        tool: "record_search",
        payload: {
          results: [candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" })],
        },
      }),
      "utf-8",
    );
    scorePairMock.mockResolvedValue(scoreResult(0.9));

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: rel,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.scoredCount).toBe(1);
    expect(out.matches[0].recordId).toBe("ark:/61903/1:1:AAAA-AA1");
  });

  // ── #1324: relativeTerms reaches the ranked stub ───────────────────────────

  it("carries relativeTerms from the staged row onto the ranked stub", async () => {
    // The top-ranked stub is exactly where a father-absent hit looks most
    // confirmed, so the finding has to survive `toStub`'s projection. The ranker
    // only copies it — it neither recomputes nor scores it.
    await writeTree();
    scorePairMock.mockResolvedValue(scoreResult(0.9));
    const staged = candidate({
      recordId: "ark:/61903/1:1:AAAA-AA1",
      primaryId: "p1",
    }) as Record<string, unknown>;
    staged.relativeTerms = {
      father: { status: "absent" },
      mother: { status: "present", name: "Anna Kovacs" },
    };
    const ref = await stage([staged]);

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.matches[0].relativeTerms).toEqual({
      father: { status: "absent" },
      mother: { status: "present", name: "Anna Kovacs" },
    });
  });

  // ── #1592: batchNumber reaches the ranked stub ─────────────────────────────

  it("carries batchNumber from the staged row onto the ranked stub", async () => {
    // A search that names a subjectId returns `ranked`, and that is what the
    // caller reads — so a batch number that stops at `results` is invisible on
    // the most common call shape, and the enumerate-the-batch loop dead-ends.
    await writeTree();
    scorePairMock.mockResolvedValue(scoreResult(0.9));
    const staged = candidate({
      recordId: "ark:/61903/1:1:AAAA-AA1",
      primaryId: "p1",
    }) as Record<string, unknown>;
    staged.batchNumber = "M01048-5";
    const ref = await stage([staged]);

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.matches[0].batchNumber).toBe("M01048-5");
  });

  it("omits batchNumber on a staged row that has none", async () => {
    // Most records trace to no batch. Absence is not a finding and must not be
    // reported as an empty value the caller could pass back as a query.
    await writeTree();
    scorePairMock.mockResolvedValue(scoreResult(0.9));
    const ref = await stage([
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" }),
    ]);

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect("batchNumber" in out.matches[0]).toBe(false);
  });

  it("warns when returned matches do not carry the relative that was searched for", async () => {
    // The score cannot say this: it measures name/date/place agreement and is
    // blind to whether the record names the father. A top-ranked hit with
    // `father: absent` looks more confirmed than anything else on the page.
    await writeTree();
    scorePairMock.mockResolvedValue(scoreResult(0.9));
    const rows = ["AA1", "AA2", "AA3"].map((suffix, i) => {
      const r = candidate({
        recordId: `ark:/61903/1:1:AAAA-${suffix}`,
        primaryId: `p${i + 1}`,
      }) as Record<string, unknown>;
      r.relativeTerms =
        i === 0
          ? { father: { status: "present", name: "Wm. Neal" } }
          : { father: { status: "absent" } };
      return r;
    });
    const ref = await stage(rows);

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.relativeTermNote).toContain("2 name no father");
    expect(out.relativeTermNote).toContain("not evidence of them");
  });

  it("emits no note when the ranking was withheld — nothing was returned to warn about", async () => {
    // The note is built from `out.matches`, after the withheld branch empties
    // it. Built from the pre-branch `matches` instead, this response would say
    // `returnedCount: 0` and "Of the 2 matches returned" in the same object —
    // a claim about records it did not return, which is the exact false
    // confirmation `relativeTerms` exists to prevent.
    //
    // Reachable in the likeliest case there is: you anchor a search on a
    // relative's name precisely BECAUSE the subject is too thin to search on
    // directly. It reaches `record_search` too, which folds this ranking in
    // whenever `subjectId` and `projectPath` are both supplied.
    await writeTree(starvedTree);
    scorePairMock.mockResolvedValue(scoreResult(0.001));
    const rows = ["AA1", "AA2"].map((suffix, i) => {
      const r = candidate({
        recordId: `ark:/61903/1:1:AAAA-${suffix}`,
        primaryId: `p${i + 1}`,
      }) as Record<string, unknown>;
      r.relativeTerms = { father: { status: "absent" } };
      return r;
    });
    const ref = await stage(rows);

    const out = await rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: "I1" }, LOCAL);

    expect(out.matches).toEqual([]);
    expect(out.returnedCount).toBe(0);
    expect(out.relativeTermNote).toBeUndefined();
    // The withhold itself still reports, so the caller is not left guessing.
    expect(out.diagnostic).toMatch(/no fact with a date or place/);
  });

  it("does not warn on unknown — only on absent", async () => {
    // "We could not tell" is not a finding to warn about, and warning on it
    // would train the caller to ignore the note.
    await writeTree();
    scorePairMock.mockResolvedValue(scoreResult(0.9));
    const row = candidate({
      recordId: "ark:/61903/1:1:AAAA-AA1",
      primaryId: "p1",
    }) as Record<string, unknown>;
    row.relativeTerms = { father: { status: "unknown" } };
    const ref = await stage([row]);

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.relativeTermNote).toBeUndefined();
  });

  it("omits relativeTerms on the stub when the staged row has none", async () => {
    await writeTree();
    scorePairMock.mockResolvedValue(scoreResult(0.9));
    const ref = await stage([
      candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" }),
    ]);

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.matches[0].relativeTerms).toBeUndefined();
  });

  // ─── #1212: return every scored candidate, not a fixed top-10 ─────────────

  /** `n` scorable candidates, descending score, so rank order is predictable. */
  async function stageN(n: number): Promise<string> {
    return stage(
      Array.from({ length: n }, (_, i) =>
        candidate({
          recordId: `ark:/61903/1:1:POOL-${String(i).padStart(3, "0")}`,
          primaryId: `pool${i}`,
          personName: `Cand ${i}`,
        }),
      ),
    );
  }

  function scoreByIndex() {
    // Descending with index, all well above DEGENERATE_FLOOR so the pool is
    // genuinely rankable and `subjectResolvable` stays true.
    scorePairMock.mockImplementation(async (_g1, id1: string) => {
      const i = Number(String(id1).replace("pool", ""));
      return scoreResult(0.99 - i * 0.001);
    });
  }

  it("returns every scored candidate when `top` is omitted, past the old cap of 10", async () => {
    await writeTree();
    const ref = await stageN(12);
    scoreByIndex();

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    // 12, not 10: the pool must exceed the retired default or this cannot fail.
    expect(out.scoredCount).toBe(12);
    expect(out.returnedCount).toBe(12);
    expect(out.matches).toHaveLength(12);
    // Ranks stay dense and 1-based across the whole pool, not just the first 10.
    expect(out.matches.map((m) => m.matchRank)).toEqual(
      Array.from({ length: 12 }, (_, i) => i + 1),
    );
  });

  it("`top` still narrows when the caller asks (regression guard, green on revert)", async () => {
    await writeTree();
    const ref = await stageN(12);
    scoreByIndex();

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
      top: 3,
    }, LOCAL);

    expect(out.scoredCount).toBe(12);
    expect(out.returnedCount).toBe(3);
  });

  it("does NOT carry the row's own fields — the row is annotated instead", async () => {
    // Under the #1212 ruling the search row IS the row, annotated in place, so
    // duplicating events/collectionId/recordTitle/treeMatches onto the stub is
    // the duplication the ruling removed. The stub carries the SCORE.
    await writeTree();
    const ref = await stage([
      {
        ...candidate({ recordId: "ark:/61903/1:1:RICH-001", primaryId: "p1" }),
        events: [{ type: "Birth", date: "1850", place: "Ohio" }],
        collectionId: "2000123",
        recordTitle: "Ohio Births and Christenings",
        treeMatches: [{ id: "KWZZ-XYZ", name: "A B" }],
      },
    ]);
    scorePairMock.mockImplementation(async () => scoreResult(0.9));
  
    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);
  
    const m = out.matches[0];
    for (const f of ["events", "collectionId", "recordTitle", "treeMatches"]) {
      expect(m).not.toHaveProperty(f);
    }
    // What it does carry: the score, and the auditable original position.
    expect(m.matchScore).toBe(0.9);
    expect(m.searchRank).toBe(1);
    // FamilySearch's own relevance is deliberately NOT carried — matchScore
    // supersedes it, and shipping both invites triage on the weaker number.
    expect(m).not.toHaveProperty("score");
    expect(m).not.toHaveProperty("confidence");
  });

  it("omits the triage fields rather than shipping empty ones", async () => {
    await writeTree();
    // candidate() defaults events/treeMatches to [] — the compaction elsewhere
    // strips empties, and an empty array here would be bytes saying "none".
    const ref = await stageN(1);
    scoreByIndex();

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    expect(out.matches[0]).not.toHaveProperty("events");
    expect(out.matches[0]).not.toHaveProperty("treeMatches");
  });

  it("the relative-term note counts the whole returned pool, not the old top-10", async () => {
    await writeTree();
    const ref = await stage(
      Array.from({ length: 12 }, (_, i) => ({
        ...candidate({
          recordId: `ark:/61903/1:1:REL-${String(i).padStart(3, "0")}`,
          primaryId: `pool${i}`,
        }),
        relativeTerms: { father: { status: "absent" } },
      })),
    );
    scoreByIndex();

    const out = await rankSearchMatches({
      projectPath: dir,
      stagedResultsRef: ref,
      subjectId: SUBJECT_ID,
    }, LOCAL);

    // Denominator follows the returned count; "of the 10" would be a lie now.
    expect(out.relativeTermNote).toMatch(/\b12\b/);
    expect(out.relativeTermNote).not.toMatch(/\b10\b/);
  });


  // ── #2811: subjectTooThin — the namesake gate flag ─────────────────────────

  describe("subjectTooThin (#2811)", () => {
    const UGO = { given: "Ugo", surname: "Stella" };

    async function rankFlag(tree: unknown): Promise<boolean | undefined> {
      await writeTree(tree);
      scorePairMock.mockResolvedValue(scoreResult(0.5));
      const ref = await stage([candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" })]);
      const out = await rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: "I1" }, LOCAL);
      return out.subjectTooThin;
    }

    const solo = (facts: unknown[]) => ({
      persons: [{ id: "I1", names: [UGO], facts }],
      relationships: [],
      sources: [],
    });

    it("flags {name + city} — no narrow date, no relatives", async () => {
      expect(await rankFlag(solo([{ type: "Residence", place: "Milan" }]))).toBe(true);
    });

    it("flags {name + year + country} — year-only does not count as narrower", async () => {
      expect(await rankFlag(solo([{ type: "Birth", date: "1910", place: "Italy" }]))).toBe(true);
    });

    it("carries subjectTooThinNote with the flag and omits it without", async () => {
      const rank = async (tree: unknown) => {
        await writeTree(tree);
        scorePairMock.mockResolvedValue(scoreResult(0.5));
        const ref = await stage([candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" })]);
        return rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: "I1" }, LOCAL);
      };
      const thin = await rank(solo([{ type: "Birth", date: "1910", place: "Italy" }]));
      expect(thin.subjectTooThin).toBe(true);
      expect(thin.subjectTooThinNote).toMatch(/^Nothing in the project separates this person from a namesake/);
      expect(thin.subjectTooThinNote).toContain("`needs-review — possible namesake`");
      const anchored = await rank(solo([{ type: "Birth", date: "12 Mar 1910", place: "Italy" }]));
      expect("subjectTooThin" in anchored).toBe(false);
      expect("subjectTooThinNote" in anchored).toBe(false);
    });

    it.each([
      ["abt 1829"],
      ["Abt 1829"],
      ["Bef 1855"],
      ["Bet 1917 and 1918"],
      ["1829-1830"],
      ["1829?"],
      ["1829 "],
      ["1820s"],
      ["sometime"],
    ])("flags a qualified, ranged or unparseable year %j as not narrower than a year", async (date) => {
      expect(await rankFlag(solo([{ type: "Birth", date, place: "Italy" }]))).toBe(true);
    });

    it("reads standard_date when present", async () => {
      expect(
        await rankFlag(solo([{ type: "Birth", date: "about 1829", standard_date: "Abt 1829" }])),
      ).toBe(true);
      expect(
        await rankFlag(solo([{ type: "Birth", date: "winter 1917", standard_date: "4 Dec 1917" }])),
      ).toBeUndefined();
    });

    it.each([["4 Dec 1917"], ["Dec 1917"], ["Q1 1917"], ["+1917-12-04"]])(
      "omits the flag for a month-, quarter- or day-precise date %j",
      async (date) => {
        expect(await rankFlag(solo([{ type: "Birth", date }]))).toBeUndefined();
      },
    );

    it("omits the flag for {name + full date + place} — a narrow date separates namesakes", async () => {
      const tree = {
        persons: [{ id: "I1", names: [{ given: "Kenneth", surname: "Quass" }], facts: [{ type: "Birth", date: "4 Dec 1917", place: "Sumner, Bremer, Iowa" }] }],
        relationships: [],
        sources: [],
      };
      expect(await rankFlag(tree)).toBeUndefined();
    });

    it.each([
      ["spouse", { type: "Couple", person1: "I1", person2: "I2" }],
      ["spouse (subject as person2)", { type: "Couple", person1: "I2", person2: "I1" }],
      ["parent", { type: "ParentChild", parent: "I2", child: "I1" }],
      ["child", { type: "ParentChild", parent: "I1", child: "I2" }],
    ])("omits the flag for {name + named %s}", async (_role, rel) => {
      const tree = {
        persons: [
          { id: "I1", names: [UGO] },
          { id: "I2", names: [{ given: "Anna", surname: "Rossi" }] },
        ],
        relationships: [rel],
        sources: [],
      };
      expect(await rankFlag(tree)).toBeUndefined();
    });

    it.each([
      ["surname-only stub", { surname: "Stella" }],
      ["'Unknown'", { given: "Unknown", surname: "Stella" }],
      ["'?'", { given: "?", surname: "Rossi" }],
      ["'Mrs.'", { given: "Mrs.", surname: "Stella" }],
    ])("still flags a subject whose only relative is a %s", async (_label, name) => {
      const tree = {
        persons: [
          { id: "I1", names: [UGO] },
          { id: "I2", names: [name] },
        ],
        relationships: [{ type: "ParentChild", parent: "I2", child: "I1" }],
        sources: [],
      };
      expect(await rankFlag(tree)).toBe(true);
    });

    it("still flags when the relationship points at a person missing from persons[]", async () => {
      const tree = {
        persons: [{ id: "I1", names: [UGO] }],
        relationships: [{ type: "Couple", person1: "I1", person2: "I404" }],
        sources: [],
      };
      expect(await rankFlag(tree)).toBe(true);
    });

    it("omits the flag when a day-precise marriage date sits on the Couple relationship, spouse unnamed", async () => {
      const tree = {
        persons: [
          { id: "I1", names: [UGO] },
          { id: "I2", names: [] },
        ],
        relationships: [
          { type: "Couple", person1: "I1", person2: "I2", facts: [{ type: "Marriage", date: "4 Dec 1917" }] },
        ],
        sources: [],
      };
      expect(await rankFlag(tree)).toBeUndefined();
    });

    it("ignores a narrow date on a relationship the subject is not in", async () => {
      const tree = {
        persons: [
          { id: "I1", names: [UGO] },
          { id: "I2", names: [{ surname: "Rossi" }] },
          { id: "I3", names: [{ surname: "Bianchi" }] },
        ],
        relationships: [
          { type: "Couple", person1: "I2", person2: "I3", facts: [{ type: "Marriage", date: "4 Dec 1917" }] },
        ],
        sources: [],
      };
      expect(await rankFlag(tree)).toBe(true);
    });

    it("omits the flag when research.json enrichment supplies the narrow date", async () => {
      await writeResearch({
        person_evidence: [{ id: "pe_001", person_id: "I1", assertion_id: "a_001" }],
        assertions: [
          { id: "a_001", fact_type: "birth", structured_value: { date: "4 Dec 1917", place: "Milan" } },
        ],
      });
      expect(await rankFlag(solo([{ type: "Residence", place: "Milan" }]))).toBeUndefined();
    });

    const linked = (assertions: Record<string, unknown>[]) =>
      writeResearch({
        person_evidence: assertions.map((a, i) => ({ id: `pe_${i}`, person_id: "I1", assertion_id: a.id })),
        assertions,
      });

    it.each([
      ["an unmapped fact_type", { id: "a_001", fact_type: "emigration", value: "emigrated", structured_value: { date: "4 Dec 1917" } }],
      ["a date only in prose", { id: "a_001", fact_type: "birth", value: "born 4 Dec 1917", structured_value: {} }],
      ["a US-order date in prose", { id: "a_001", fact_type: "religion", value: "baptized March 3, 1850" }],
      ["the assertion's own date field", { id: "a_001", fact_type: "other", value: "x", date: "Dec 1917" }],
    ])("omits the flag when a linked assertion carries a narrow date as %s", async (_label, a) => {
      await linked([a]);
      expect(await rankFlag(solo([{ type: "Residence", place: "Milan" }]))).toBeUndefined();
    });

    it.each([
      ["a year in prose", { id: "a_001", fact_type: "birth", value: "born 1917" }],
      ["a word that starts like a month", { id: "a_001", fact_type: "marriage", value: "married 1917" }],
      ["an unlinked assertion", { id: "a_999", fact_type: "birth", value: "born 4 Dec 1917" }],
    ])("still flags when the only evidence date is %s", async (_label, a) => {
      await writeResearch({
        person_evidence: [{ id: "pe_0", person_id: "I1", assertion_id: "a_001" }],
        assertions: [a],
      });
      expect(await rankFlag(solo([{ type: "Residence", place: "Milan" }]))).toBe(true);
    });

    it.each([
      ["a relationship value in the house form", { id: "a_001", fact_type: "relationship", value: "son of Giovanni Stella", structured_value: { relationship_type: "son", related_person_role: "father" } }],
      ["an _inferred relationship", { id: "a_001", fact_type: "relationship", value: "child of Anna Rossi", structured_value: { relationship_type: "child_inferred", related_person_role: "head_of_household" } }],
      ["a marriage spouse_given", { id: "a_001", fact_type: "marriage", value: "married", structured_value: { spouse_given: "Anna", spouse_surname: "Rossi" } }],
      ["a related_person_name key", { id: "a_001", fact_type: "relationship", value: "x", structured_value: { relationship_type: "child", related_person_name: "Anna Rossi" } }],
    ])("omits the flag when linked evidence names a relative through %s", async (_label, a) => {
      await linked([a]);
      expect(await rankFlag(solo([{ type: "Residence", place: "Milan" }]))).toBeUndefined();
    });

    it.each([
      ["a sibling", { id: "a_001", fact_type: "relationship", value: "sibling of Anna Stella", structured_value: { relationship_type: "sibling" } }],
      ["a godparent role", { id: "a_001", fact_type: "relationship", value: "godfather of Anna Stella", structured_value: { relationship_type: "godparent" } }],
      ["a placeholder name", { id: "a_001", fact_type: "relationship", value: "child of Unknown Stella", structured_value: { relationship_type: "child" } }],
      ["a lower-case 'of' phrase", { id: "a_001", fact_type: "relationship", value: "child of the household", structured_value: { relationship_type: "child" } }],
    ])("still flags when the only evidence relative is %s", async (_label, a) => {
      await linked([a]);
      expect(await rankFlag(solo([{ type: "Residence", place: "Milan" }]))).toBe(true);
    });

    it.each([["Infant"], ["Wife"], ["Baby"], ["Son"], ["Stillborn"], ["N.N"], ["N. N."], ["nn"]])(
      "treats %j as a placeholder given name",
      async (given) => {
        const tree = {
          persons: [{ id: "I1", names: [UGO] }, { id: "I2", names: [{ given, surname: "Stella" }] }],
          relationships: [{ type: "ParentChild", parent: "I1", child: "I2" }],
          sources: [],
        };
        expect(await rankFlag(tree)).toBe(true);
      },
    );

    it.each([["Anna"], ["Nn. Maria"], ["Ännchen"]])("counts %j as a real given name", async (given) => {
      const tree = {
        persons: [{ id: "I1", names: [UGO] }, { id: "I2", names: [{ given, surname: "Stella" }] }],
        relationships: [{ type: "ParentChild", parent: "I1", child: "I2" }],
        sources: [],
      };
      expect(await rankFlag(tree)).toBeUndefined();
    });

    it.each([[""], [42], [null]])(
      "falls back to date when standard_date is %j",
      async (standard_date) => {
        expect(await rankFlag(solo([{ type: "Birth", date: "4 Dec 1917", standard_date }]))).toBeUndefined();
      },
    );

    it.each([["/+1917-12-04"], ["+1917-12-04/"]])(
      "flags a formal date %j that is open on one side",
      async (date) => {
        expect(await rankFlag(solo([{ type: "Birth", date }]))).toBe(true);
      },
    );

    const city = () => solo([{ type: "Residence", place: "Milan" }]);
    const prose = (value: string, extra: Record<string, unknown> = {}) =>
      linked([{ id: "a_001", fact_type: "birth", value, ...extra }]);

    it.each([
      ["born abt. Dec 1917"],
      ["born before 4 Dec 1917"],
      ["born between 4 Dec 1917 and 1918"],
      ["died about March 1850"],
      ["born c. 4 Dec 1917"],
      ["born 4 Dec 1917 or 5 Jan 1919"],
      ["Mary May 1850"],
    ])("still flags a qualified, ranged or ambiguous prose date %j", async (value) => {
      await prose(value);
      expect(await rankFlag(city())).toBe(true);
    });

    it.each([
      ["born December 4th, 1917"],
      ["born 1917-12-04"],
      ["born 4 May 1850"],
      ["born 4 août 1850"],
      ["born 4 Dec 1917 and baptized in Milan"],
      ["calc. 4 Dec 1917"],
    ])("omits the flag for an unqualified or calculated prose date %j", async (value) => {
      await prose(value);
      expect(await rankFlag(city())).toBeUndefined();
    });

    it.each([["approximate"], ["estimated"], ["before"], ["after"]])(
      "reads date_certainty %j as widening the assertion's date",
      async (date_certainty) => {
        await prose("x", { date: "4 Dec 1917", date_certainty });
        expect(await rankFlag(city())).toBe(true);
      },
    );

    it.each([["exact"], ["calculated"], [null]])(
      "keeps a date_certainty %j date day-precise",
      async (date_certainty) => {
        await prose("x", { date: "4 Dec 1917", date_certainty });
        expect(await rankFlag(city())).toBeUndefined();
      },
    );

    it("ignores a superseded person_evidence link", async () => {
      await writeResearch({
        person_evidence: [{ id: "pe_0", person_id: "I1", assertion_id: "a_001", superseded_by: "pe_9" }],
        assertions: [{ id: "a_001", fact_type: "birth", value: "x", date: "4 Dec 1917" }],
      });
      expect(await rankFlag(city())).toBe(true);
    });

    it("ignores negative evidence", async () => {
      await prose("not found", { date: "4 Dec 1917", record_basis: "absent" });
      expect(await rankFlag(city())).toBe(true);
    });

    it("reads 'Int.' before a burial date as interred, not estimated", async () => {
      await prose("Int. 4 Dec 1917, Oak Hill Cemetery");
      expect(await rankFlag(city())).toBeUndefined();
    });

    // One relationship assertion is linked to both parties, so "child of
    // Ugo Stella" is also linked to Ugo — it must not count as his own relative.
    it.each([
      ["the house-form value", { fact_type: "relationship", value: "Infant child of Ugo Stella", structured_value: { relationship_type: "child" } }],
      ["a structured father key", { fact_type: "relationship", value: "x", structured_value: { relationship_type: "child", father: "Ugo Stella" } }],
      ["a marriage spouse_given", { fact_type: "marriage", value: "x", structured_value: { spouse_given: "Ugo", spouse_surname: "Stella" } }],
      ["an accented, dotted spelling", { fact_type: "relationship", value: "child of UGO. Stella", structured_value: { relationship_type: "child" } }],
    ])("does not count the subject's own name in %s as a relative", async (_label, a) => {
      await linked([{ id: "a_001", ...a }]);
      expect(await rankFlag(city())).toBe(true);
    });

    it("still counts a relative who shares the subject's surname", async () => {
      await linked([{ id: "a_001", fact_type: "relationship", value: "son of Giovanni Stella", structured_value: { relationship_type: "son" } }]);
      expect(await rankFlag(city())).toBeUndefined();
    });

    it.each([
      ["structured_value.date", { id: "a_001", fact_type: "birth", value: "x", structured_value: { date: "1871-03" }, date_certainty: "approximate" }],
      ["a prose date", { id: "a_001", fact_type: "birth", value: "born 4 Dec 1917", date_certainty: "approximate" }],
    ])("qualifies %s with date_certainty when reading the thinness flag", async (_label, a) => {
      await linked([a]);
      expect(await rankFlag(city())).toBe(true);
    });

    it("qualifies enriched facts with date_certainty before the thinness check reads them", async () => {
      await writeResearch({
        person_evidence: [{ id: "pe_0", person_id: "I1", assertion_id: "a_001" }],
        assertions: [
          { id: "a_001", fact_type: "birth", value: "x", structured_value: { date: "1917-03", place: "Milan" }, date_certainty: "approximate" },
        ],
      });
      expect(await rankFlag(solo([]))).toBe(true);
    });

    it.each([
      ["a parent's death date", "son of Mario (d. 4 Dec 1890)"],
      ["a spouse's marriage date", "wife of John; m. 3 Mar 1920"],
    ])("ignores %s in a relationship assertion's prose — it describes a kin, not the subject", async (_label, value) => {
      await linked([{ id: "a_001", fact_type: "relationship", value, structured_value: { relationship_type: "son" } }]);
      expect(await rankFlag(city())).toBe(true);
    });

    it.each([
      ["son of Jan 1850"],
      ["living with June, 1880"],
      ["aged 4, March 1850"],
    ])("still flags the prose fragment %j — not a date in context", async (value) => {
      await prose(value);
      expect(await rankFlag(city())).toBe(true);
    });

    it.each([
      ["'Mrs. Ugo' (title + subject's own given)", { given: "Mrs. Ugo", surname: "Rossi" }],
      ["'[Unknown]'", { given: "[Unknown]", surname: "Rossi" }],
      ["'Unnamed'", { given: "Unnamed", surname: "Rossi" }],
      ["'Ignoto'", { given: "Ignoto", surname: "Rossi" }],
      ["'Ignota'", { given: "Ignota", surname: "Rossi" }],
    ])("still flags a subject whose only relative is a %s", async (_label, name) => {
      const tree = {
        persons: [
          { id: "I1", names: [UGO] },
          { id: "I2", names: [name] },
        ],
        relationships: [{ type: "Couple", person1: "I1", person2: "I2" }],
        sources: [],
      };
      expect(await rankFlag(tree)).toBe(true);
    });

    it.each([
      ["child of [Unknown] Rossi (bracketed given)", "[Unknown] Rossi"],
      ["father key '[Unknown] Rossi'", null],
    ])("still flags evidence that names a bracketed placeholder in %s", async (_label, name) => {
      const a = name
        ? { id: "a_001", fact_type: "relationship", value: `child of ${name}`, structured_value: { relationship_type: "child" } }
        : { id: "a_001", fact_type: "relationship", value: "x", structured_value: { relationship_type: "child", father: "[Unknown] Rossi" } };
      await linked([a]);
      expect(await rankFlag(city())).toBe(true);
    });

    it.each([
      ["Junior", "Ugo Stella Junior"],
      ["Jr.", "Ugo Stella Jr."],
      ["Sr", "Ugo Stella Sr"],
      ["III", "Ugo Stella III"],
    ])("does not count the subject's own name with a %s suffix as a relative", async (_label, name) => {
      await linked([{ id: "a_001", fact_type: "relationship", value: `child of ${name}`, structured_value: { relationship_type: "child" } }]);
      expect(await rankFlag(city())).toBe(true);
    });

    it.each([
      ["ParentChild", { relationship_type: "ParentChild", related_person_name: "Anna Rossi" }],
      ["parent_child", { relationship_type: "parent_child", related_person_name: "Anna Rossi" }],
      ["couple", { relationship_type: "couple", related_person_name: "Anna Rossi" }],
      ["widow", { relationship_type: "widow", related_person_name: "Anna Rossi" }],
      ["step_father", { relationship_type: "step_father", related_person_name: "Anna Rossi" }],
    ])("counts %s as a near relationship type", async (_label, structured_value) => {
      await linked([{ id: "a_001", fact_type: "relationship", value: "x", structured_value }]);
      expect(await rankFlag(city())).toBeUndefined();
    });

    it("one malformed assertion does not hide a later narrow date", async () => {
      await writeResearch({
        person_evidence: [
          null,
          { id: "pe_0", person_id: "I1", assertion_id: "a_000" },
          { id: "pe_1", person_id: "I1", assertion_id: "a_001" },
        ],
        assertions: [
          null,
          42,
          { id: "a_000", fact_type: "relationship", value: 7, date: {}, structured_value: "x" },
          { id: "a_001", fact_type: "birth", value: "x", date: "4 Dec 1917" },
        ],
      });
      expect(await rankFlag(city())).toBeUndefined();
    });

    it.each([
      ["'N. N.' before a surname", { value: "child of N. N. Blyeberg", structured_value: { relationship_type: "child" } }],
      ["a surname-only value", { value: "child of Blyeberg", structured_value: { relationship_type: "child" } }],
      ["a surname-only father key", { value: "x", structured_value: { relationship_type: "child", father: "Blyeberg" } }],
      ["a sibling with a related_person_name", { value: "x", structured_value: { relationship_type: "sibling", related_person_name: "Anna Smith" } }],
      ["a placeholder multi-word given", { value: "son of Infant Son Smith", structured_value: { relationship_type: "son" } }],
    ])("still flags evidence that names %s", async (_label, a) => {
      await linked([{ id: "a_001", fact_type: "relationship", ...a }]);
      expect(await rankFlag(city())).toBe(true);
    });

    it("counts a bracketed surname in the house form", async () => {
      await linked([{ id: "a_001", fact_type: "relationship", value: "child of Dorothea [Gajdosch]", structured_value: { relationship_type: "child" } }]);
      expect(await rankFlag(city())).toBeUndefined();
    });

    it.each([["Infant Son"], ["Baby Girl"], ["Unknown Male"], ["Stillborn Daughter"]])(
      "treats the multi-word placeholder %j as no given name",
      async (given) => {
        const tree = {
          persons: [{ id: "I1", names: [UGO] }, { id: "I2", names: [{ given, surname: "Stella" }] }],
          relationships: [{ type: "ParentChild", parent: "I1", child: "I2" }],
          sources: [],
        };
        expect(await rankFlag(tree)).toBe(true);
      },
    );

    it.each([["+1917-12-04/+1917-12-10"], ["Dec 1917 or Jan 1918"]])(
      "omits the flag for the closed narrow range %j",
      async (date) => {
        expect(await rankFlag(solo([{ type: "Birth", date }]))).toBeUndefined();
      },
    );

    it.each([["+1917/+1919"], ["1917 or 1918"]])("still flags the wide range %j", async (date) => {
      expect(await rankFlag(solo([{ type: "Birth", date }]))).toBe(true);
    });

    it("still ranks a tree with malformed relative names and relationships", async () => {
      const tree = {
        persons: [
          { id: "I1", names: [UGO], facts: [{ type: "Residence", place: "Milan" }] },
          { id: "I2", names: [null, { given: 123 }] },
          null,
        ],
        relationships: [null, { type: "ParentChild", parent: "I2", child: "I1", facts: "x" }],
        sources: [],
      };
      expect(await rankFlag(tree)).toBe(true);
    });

    it("carries the flag on an empty staged set", async () => {
      await writeTree(solo([{ type: "Residence", place: "Milan" }]));
      await mkdir(join(dir, STAGING_SUBDIR), { recursive: true });
      const rel = `${STAGING_SUBDIR}/empty.json`;
      await writeFile(
        join(dir, rel),
        JSON.stringify({ tool: "record_search", payload: { results: [] } }),
        "utf-8",
      );
      const out = await rankSearchMatches({ projectPath: dir, stagedResultsRef: rel, subjectId: "I1" }, LOCAL);
      expect(out.scoredCount).toBe(0);
      expect(out.subjectTooThin).toBe(true);
    });

    it("the withholding branch still fires only on zero dated/placed facts, not on subjectTooThin", async () => {
      // A subject with a city residence (one placed fact) but no narrow date
      // and no relative is subjectTooThin but NOT noDatedOrPlacedFact, so
      // withholding must NOT fire even when every score is degenerate.
      const tree = {
        persons: [{ id: "I1", names: [{ given: "Ugo", surname: "Stella" }], facts: [{ type: "Residence", place: "Milan" }] }],
        relationships: [],
        sources: [],
      };
      await writeTree(tree);
      scorePairMock.mockResolvedValue(scoreResult(0.001));
      const ref = await stage([candidate({ recordId: "ark:/61903/1:1:AAAA-AA1", primaryId: "p1" })]);

      const out = await rankSearchMatches({ projectPath: dir, stagedResultsRef: ref, subjectId: "I1" }, LOCAL);

      expect(out.subjectTooThin).toBe(true);
      // Withholding did NOT fire — matches are still returned (real negative path)
      expect(out.matches.length).toBe(1);
      expect(out.subjectResolvable).toBe(false);
      expect(out.diagnostic).toMatch(/real negative/);
    });
  });

  // Carried over from the #1212 ruling: the standalone tool is advertised in the
  // manifest and dispatched with an unchecked cast, so it must range-check `top`
  // itself. Since #2657 removed `top` from record_search there is nowhere else
  // it could be checked, which makes this the only guard rather than the second.
  describe("top — range checked on this tool, the only tool that takes it", () => {
    it.each([-1, 0, 1.5, Number.NaN])("rejects top: %s", async (bad) => {
      await expect(
        rankSearchMatches(
          {
            projectPath: "/tmp/p",
            stagedResultsRef: "results/.staging/x.json",
            subjectId: "I1",
            top: bad as number,
          },
          LOCAL,
        ),
      ).rejects.toThrow(/top must be a positive integer/);
    });

    it("rejects BEFORE reading the staged file, so a bad top cannot do work", async () => {
      // If the guard sat after the read, an unreadable ref would mask it.
      await expect(
        rankSearchMatches(
          {
            projectPath: "/nonexistent-project",
            stagedResultsRef: "results/.staging/missing.json",
            subjectId: "I1",
            top: -1,
          },
          LOCAL,
        ),
      ).rejects.toThrow(/top must be a positive integer/);
    });
  });

  // ── The matcher shim: the service backend and each backend's floors ────────

  describe("the matcher shim", () => {
    const SERVICE = { backend: "service", url: "http://matcher.test", apiKey: "k".repeat(32) };
    let serviceFetch: ReturnType<typeof vi.fn>;

    /** The matcher service, answering each pair by its record persona: a
     *  number is its score, a string its error code. */
    function useService(byPersona: Record<string, number | string>): void {
      matcherSettingsMock.mockResolvedValue(SERVICE);
      serviceFetch = vi.fn(async (_url: string | URL, init: RequestInit = {}) => {
        const pairs = JSON.parse(String(init.body)).pairs as Array<{ id: string; personaId: string }>;
        return new Response(
          JSON.stringify({
            model: { version: "m16", cutoffs: { floors: { thin_subject: 0.3, real_negative: 0.05 } } },
            results: pairs.map((p) => {
              const v = byPersona[p.personaId];
              return typeof v === "number"
                ? { id: p.id, score: v, local: v, jev: "off", veto: false }
                : { id: p.id, error: { code: v } };
            }),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      vi.stubGlobal("fetch", serviceFetch);
    }

    /** FamilySearch's matcher, answering by record persona: a number is its
     *  score, null a pair that throws on every attempt. */
    function useFamilySearch(byPersona: Record<string, number | null>): void {
      scorePairMock.mockImplementation(async (_g1, id1) => {
        const v = byPersona[id1];
        if (v === null) throw new Error("FamilySearch matchTwoExamples API error: 500 Internal.");
        return scoreResult(v);
      });
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i + 1}`);
    const page = (n: number) =>
      stage(ids(n).map((id, i) => candidate({ recordId: `ark:/61903/1:1:AAAA-AB${i}`, primaryId: id })));
    const rank = async (subjectId: string, n: number) =>
      rankSearchMatches({ projectPath: dir, stagedResultsRef: await page(n), subjectId }, LOCAL);

    const placedTree = subjectTree;
    const thinTree = {
      persons: [{ id: "I1", names: [{ preferred: true, given: "James", surname: "Stephens" }] }],
      relationships: [],
      sources: [],
    };

    // A spent budget is a refusal, not "unscoreable". Before this, every
    // candidate came back errored and the tool answered "N of the N candidates
    // could not be scored" -- the wrong cause, with the wait time dropped.
    // same_person rethrows the same error, so the two tools used to disagree.
    it("surfaces a spent FamilySearch budget instead of counting it as a scoring error", async () => {
      await writeTree();
      matcherSettingsMock.mockResolvedValue({ backend: "familysearch" });
      let refusal: unknown;
      try {
        configureFsBudget({ perMinute: 1 });
        consumeFsBudgetSlot("https://www.familysearch.org/service/tree/x");
        try {
          consumeFsBudgetSlot("https://www.familysearch.org/service/tree/x");
        } catch (e) {
          refusal = e;
        }
        expect(isFsBudgetExhausted(refusal)).toBe(true);
        scorePairMock.mockRejectedValue(refusal);

        const err = await rank(SUBJECT_ID, 3).then(
          () => null,
          (e) => e,
        );
        expect(isFsBudgetExhausted(err)).toBe(true);
        expect(String(err)).toMatch(/try again in about/);
      } finally {
        __resetFsBudgetForTests();
      }
    });

    it("sends the whole page in one call, and never asks FamilySearch", async () => {
      await writeTree();
      useService({ p1: 0.9, p2: 0.4, p3: 0.7 });
      const out = await rank(SUBJECT_ID, 3);

      expect(serviceFetch).toHaveBeenCalledTimes(1);
      const sent = JSON.parse(String(serviceFetch.mock.calls[0][1].body)).pairs;
      expect(sent.map((p: { personaId: string }) => p.personaId)).toEqual(["p1", "p2", "p3"]);
      expect(out.matches.map((m) => m.matchScore)).toEqual([0.9, 0.7, 0.4]);
      expect(scorePairMock).not.toHaveBeenCalled();
    });

    it("sends the subject's family from the project tree, with the enriched subject", async () => {
      await writeTree({
        persons: [
          { id: "I1", gender: "Male", names: [{ given: "James", surname: "Stephens" }], facts: [{ type: "Birth", date: "1858" }] },
          { id: "I2", gender: "Male", names: [{ given: "Thomas", surname: "Stephens" }] },
          { id: "I3", gender: "Male", names: [{ given: "William", surname: "Stephens" }] },
        ],
        relationships: [
          { type: "ParentChild", parent: "I2", child: "I1" },
          { type: "ParentChild", parent: "I3", child: "I2" },
        ],
        sources: [],
      });
      await writeResearch({
        person_evidence: [{ id: "pe_001", person_id: "I1", assertion_id: "a_001" }],
        assertions: [{ id: "a_001", fact_type: "residence", structured_value: { place: "Acme, New Mexico" } }],
      });
      useService({ p1: 0.9, p2: 0.8 });
      await rank("I1", 2);

      const pairs = JSON.parse(String(serviceFetch.mock.calls[0][1].body)).pairs;
      for (const pair of pairs) {
        const persons = pair.tree.persons as Array<{ id: string; facts?: unknown[] }>;
        expect(persons.map((p) => p.id).sort()).toEqual(["I1", "I2"]);
        expect(persons.find((p) => p.id === "I1")?.facts).toContainEqual({ type: "Residence", place: "Acme, New Mexico" });
        expect(pair.pid).toBe("I1");
      }
    });

    it("withholds a thin subject's ranking under the service's 0.3 floor, not under FamilySearch's 0.01", async () => {
      await writeTree(thinTree);
      useService({ p1: 0.25, p2: 0.04 });
      const service = await rank("I1", 2);
      expect(service.matches).toEqual([]);
      expect(service.subjectResolvable).toBe(false);
      expect(service.diagnostic).toMatch(/the matcher service cannot discriminate/);
      expect(service.diagnostic).toMatch(/at or below 0\.3\./);

      vi.unstubAllGlobals();
      matcherSettingsMock.mockResolvedValue({ backend: "familysearch" });
      useFamilySearch({ p1: 0.25, p2: 0.04 });
      const fs = await rank("I1", 2);
      expect(fs.matches).toHaveLength(2);
      expect(fs.subjectResolvable).toBeUndefined();
      expect(fs.diagnostic).toBeUndefined();
    });

    it("reports a real negative under the service's 0.05 floor, not under FamilySearch's 0.01", async () => {
      await writeTree(placedTree);
      useService({ p1: 0.04, p2: 0.02 });
      const service = await rank(SUBJECT_ID, 2);
      expect(service.matches).toHaveLength(2);
      expect(service.subjectResolvable).toBe(false);
      expect(service.diagnostic).toMatch(/scored above 0\.05\. Treat that as a real negative/);

      vi.unstubAllGlobals();
      matcherSettingsMock.mockResolvedValue({ backend: "familysearch" });
      useFamilySearch({ p1: 0.04, p2: 0.02 });
      const fs = await rank(SUBJECT_ID, 2);
      expect(fs.subjectResolvable).toBeUndefined();
      expect(fs.diagnostic).toBeUndefined();
    });

    it("gives a placed subject at 0.25 no diagnostic under either matcher", async () => {
      await writeTree(placedTree);
      useService({ p1: 0.25 });
      const service = await rank(SUBJECT_ID, 1);
      expect(service.subjectResolvable).toBeUndefined();
      expect(service.diagnostic).toBeUndefined();

      vi.unstubAllGlobals();
      matcherSettingsMock.mockResolvedValue({ backend: "familysearch" });
      useFamilySearch({ p1: 0.25 });
      const fs = await rank(SUBJECT_ID, 1);
      expect(fs.subjectResolvable).toBeUndefined();
      expect(fs.diagnostic).toBeUndefined();
    });

    describe("a page with unscored candidates claims no negative", () => {
      it.each([
        ["the service", () => useService({ p1: "deadline", p2: "deadline", p3: "deadline", p4: 0.02, p5: 0.02 })],
        ["FamilySearch", () => useFamilySearch({ p1: null, p2: null, p3: null, p4: 0.005, p5: 0.005 })],
      ])("under %s, for a placed subject: no real negative, every row back", async (_label, use) => {
        await writeTree(placedTree);
        use();
        const out = await rank(SUBJECT_ID, 5);
        expect(out.scoringErrors).toBe(3);
        expect(out.matches).toHaveLength(5);
        expect(out.subjectResolvable).toBeUndefined();
        expect(out.diagnostic).toMatch(/^3 of the 5 candidates could not be scored/);
        expect(out.diagnostic).not.toMatch(/real negative for this query/);
      });

      it.each([
        ["the service", () => useService({ p1: "deadline", p2: "deadline", p3: 0.2, p4: 0.2, p5: 0.2 })],
        ["FamilySearch", () => useFamilySearch({ p1: null, p2: null, p3: 0.005, p4: 0.005, p5: 0.005 })],
      ])("under %s, for a thin subject: still withheld, but not unresolvable", async (_label, use) => {
        await writeTree(thinTree);
        use();
        const out = await rank("I1", 5);
        expect(out.scoringErrors).toBe(2);
        expect(out.matches).toEqual([]);
        expect(out.subjectResolvable).toBeUndefined();
        expect(out.diagnostic).toMatch(/carries no fact with a date or place/);
        expect(out.diagnostic).toMatch(/2 of the 5 could not be scored/);
      });
    });

    it("FamilySearch: scores 10 at a time and retries a pair that fails once", async () => {
      await writeTree();
      let inFlight = 0;
      let peak = 0;
      let failed = false;
      scorePairMock.mockImplementation(async (_g1, id1) => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        if (id1 === "p1" && !failed) {
          failed = true;
          throw new Error("FamilySearch matchTwoExamples API error: 503 Service Unavailable.");
        }
        return scoreResult(0.9);
      });
      const out = await rank(SUBJECT_ID, 20);
      expect(peak).toBe(10);
      expect(out.scoringErrors).toBe(0);
      expect(scorePairMock).toHaveBeenCalledTimes(21);
    });

    it("logs which matcher and model made each score", async () => {
      await writeTree();
      useService({ p1: 0.9, p2: "deadline" });
      await rank(SUBJECT_ID, 2);
      const log = await readScoreLog();
      expect(log).toHaveLength(2);
      for (const line of log) {
        expect(line).toMatchObject({ scorer: "service", model: "m16" });
        expect(line).not.toHaveProperty("match_confidence");
      }
    });

    it("throws when the service scores no candidate, and does not re-score with FamilySearch", async () => {
      await writeTree();
      matcherSettingsMock.mockResolvedValue(SERVICE);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(JSON.stringify({ error: { code: "unauthorized" } }), { status: 401 })),
      );
      await expect(rank(SUBJECT_ID, 2)).rejects.toThrow(/matcher service rejected/);
      expect(scorePairMock).not.toHaveBeenCalled();
    });
  });
});
