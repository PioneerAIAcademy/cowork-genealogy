/**
 * The two search tools' post-staging compaction, tested directly rather than
 * only through the tools.
 *
 * The tool suites already pin what each transformation does on a fresh
 * response. What they cannot cover is the property the old eval harness
 * depended on: **idempotency**. Its `mock_mcp.py` (at the old-server tag)
 * applied these functions to canned fixture responses. Every fixture is in the full shape today — measured, not
 * assumed — so nothing applies them twice yet. This pins the property before
 * the first fixture re-recorded from a live call arrives already compacted, at
 * which point a destructive second pass would reach the agent damaged with no
 * tool test seeing it.
 */

import { describe, it, expect } from "vitest";
import {
  compactStagedRecordSearch,
  compactStagedFulltextSearch,
  compactRecordReadAnswer,
  RECORD_READ_FULL_PERSONAS,
  RECORD_READ_STUB_PERSONAS,
} from "../../src/utils/staged-compaction.js";
import type { RecordReadResult } from "../../src/types/record-read.js";
import {
  loadRecordReadFixture,
  loadRecordReadFixtures,
  syntheticHousehold,
} from "../helpers/record-read-fixtures.js";
import type { RecordSearchToolResponse } from "../../src/types/record-search.js";
import type { FulltextResult, FulltextSearchResponse } from "../../src/types/fulltext-search.js";

function fullRecordSearchResponse(): RecordSearchToolResponse {
  return {
    query: {},
    totalMatches: 2,
    paginationCappedAt: 4999,
    returned: 1,
    offset: 0,
    hasMore: true,
    results: [
      {
        id: "ark:/61903/1:1:ABCD",
        gedcomx: { persons: [] },
        collectionId: "1234",
        collectionUrl: "https://familysearch.org/search/collection/1234",
        collectionTitle: "1850 United States Census",
        treeMatches: [],
        events: [
          { type: "Census", date: "1850", place: "Ohio" },
          { type: "Census", date: "1850", place: "Ohio" },
          { type: "Residence", date: "1850", place: "Ohio" },
        ],
      },
    ],
  } as unknown as RecordSearchToolResponse;
}

describe("compactStagedRecordSearch", () => {
  it("strips, hoists and de-duplicates on a full response", () => {
    const out = compactStagedRecordSearch(fullRecordSearchResponse());
    const row = out.results![0];

    expect(row.gedcomx).toBeUndefined();
    expect(row.collectionUrl).toBeUndefined();
    expect(row.collectionTitle).toBeUndefined();
    expect(row.treeMatches).toBeUndefined();
    expect(row.events).toHaveLength(2);
    expect(out.collections).toEqual({ "1234": "1850 United States Census" });
    // Kept deliberately — rank_search_matches skips a candidate without it.
    expect(row.collectionId).toBe("1234");
  });

  it("is idempotent — a second pass changes nothing", () => {
    const once = compactStagedRecordSearch(fullRecordSearchResponse());
    const snapshot = JSON.parse(JSON.stringify(once));
    const twice = compactStagedRecordSearch(once);
    expect(JSON.parse(JSON.stringify(twice))).toEqual(snapshot);
  });

  it("does not blank an existing collections map when no row carries a title", () => {
    // The shape an already-compacted fixture has: response-level `collections`,
    // no per-row `collectionTitle`. A naive re-run would overwrite it with {}.
    const alreadyCompacted = {
      query: {},
      totalMatches: 1,
      paginationCappedAt: 4999,
      returned: 1,
      offset: 0,
      hasMore: false,
      collections: { "1234": "1850 United States Census" },
      results: [{ id: "ark:/61903/1:1:ABCD", collectionId: "1234" }],
    } as unknown as RecordSearchToolResponse;

    const out = compactStagedRecordSearch(alreadyCompacted);
    expect(out.collections).toEqual({ "1234": "1850 United States Census" });
  });

  it("preserves flat top-level fields (role, relativeTerms, batchNumber) after gedcomx is stripped", () => {
    const resp = fullRecordSearchResponse();
    (resp.results[0] as any).role = "Principal";
    (resp.results[0] as any).batchNumber = "M01048-5";
    (resp.results[0] as any).relativeTerms = { father: { present: true } };

    const out = compactStagedRecordSearch(resp);
    const row = out.results[0] as any;
    expect(row.gedcomx).toBeUndefined();
    expect(row.role).toBe("Principal");
    expect(row.batchNumber).toBe("M01048-5");
    expect(row.relativeTerms).toEqual({ father: { present: true } });
  });

  describe("fields no caller reads off the answer", () => {
    const TITLE = "1850 United States Census";
    const page = (rows: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
      ({
        query: { surname: "Flynn" },
        totalMatches: rows.length,
        paginationCappedAt: 4999,
        returned: rows.length,
        offset: 0,
        hasMore: false,
        results: rows.map((r) => ({ collectionId: "1234", collectionTitle: TITLE, events: [], ...r })),
        ...extra,
      }) as unknown as RecordSearchToolResponse;

    it("drops primaryId, score, confidence, an empty events and paginationCappedAt", () => {
      const out = compactStagedRecordSearch(page([
        { recordId: "R1", primaryId: "p_1", score: 5.4, confidence: 4 },
        { recordId: "R2", events: [{ type: "Census", date: "1850" }] },
      ]));
      expect(out.results[0]).not.toHaveProperty("primaryId");
      expect(out.results[0]).not.toHaveProperty("score");
      expect(out.results[0]).not.toHaveProperty("confidence");
      expect(out.results[0]).not.toHaveProperty("events");
      expect(out.results[1].events).toEqual([{ type: "Census", date: "1850" }]);
      expect(out).not.toHaveProperty("paginationCappedAt");
    });

    it("drops an `Entry for <personName>` title and strips the collection from any other", () => {
      const out = compactStagedRecordSearch(page([
        { recordId: "R1", personName: "Patrick Flynn", recordTitle: `Entry for Patrick Flynn, "${TITLE}"` },
        { recordId: "R2", personName: "Mary Flynn", recordTitle: `Mary Flynn in household of Patrick Flynn, "${TITLE}"` },
        { recordId: "R3", personName: "Ann Flynn", recordTitle: `Entry for Ann Flinn, "${TITLE}"` },
        { recordId: "R4", personName: "John Flynn", recordTitle: "John Flynn in household of Thomas Flynn" },
      ]));
      expect(out.results[0]).not.toHaveProperty("recordTitle");
      expect(out.results[1].recordTitle).toBe("Mary Flynn in household of Patrick Flynn");
      // A different name in the title is information: only the collection goes.
      expect(out.results[2].recordTitle).toBe("Entry for Ann Flinn");
      expect(out.results[3].recordTitle).toBe("John Flynn in household of Thomas Flynn");
    });

    it("strips the title on a second pass from the collections map, then leaves it alone", () => {
      const out = compactStagedRecordSearch(page([
        { recordId: "R1", personName: "Mary Flynn", recordTitle: `Mary Flynn in household of Patrick Flynn, "${TITLE}"` },
      ]));
      const snapshot = JSON.parse(JSON.stringify(out));
      expect(JSON.parse(JSON.stringify(compactStagedRecordSearch(out)))).toEqual(snapshot);

      // An already-hoisted fixture: no per-row title, the map holds it.
      const hoisted = {
        collections: { "1234": TITLE },
        results: [{ recordId: "R1", collectionId: "1234", personName: "Ann Flynn", recordTitle: `Entry for Ann Flynn, "${TITLE}"` }],
      } as unknown as RecordSearchToolResponse;
      expect(compactStagedRecordSearch(hoisted).results[0]).not.toHaveProperty("recordTitle");
    });

    it("drops the query echo only from a staged answer", () => {
      const staged = compactStagedRecordSearch(page([{ recordId: "R1" }], { staged: { resultsRef: "results/.staging/a.json" } }));
      expect(staged).not.toHaveProperty("query");

      // The eval mock compacts before it attaches `staged`, so it says so.
      expect(compactStagedRecordSearch(page([{ recordId: "R1" }]), { staged: true })).not.toHaveProperty("query");

      // No project, or staging failed: the echo is the only copy of the query.
      expect(compactStagedRecordSearch(page([{ recordId: "R1" }])).query).toEqual({ surname: "Flynn" });
      expect(compactStagedRecordSearch(page([{ recordId: "R1" }], { staged: null })).query).toEqual({ surname: "Flynn" });
    });
  });

  it("leaves a nil result set alone", () => {
    const nil = {
      query: {},
      totalMatches: 0,
      paginationCappedAt: 4999,
      returned: 0,
      offset: 0,
      hasMore: false,
      results: [],
    } as unknown as RecordSearchToolResponse;

    const out = compactStagedRecordSearch(nil);
    expect(out.results).toEqual([]);
    expect(out.collections).toBeUndefined();
  });
});

describe("compactStagedFulltextSearch", () => {
  it("drops textDocument from every row", () => {
    const full = {
      query: {},
      totalResults: 1,
      returned: 1,
      offset: 0,
      hasMore: false,
      results: [
        { id: "ark:/61903/3:1:ABCD", textDocument: "x".repeat(5000), title: "Deed Book A" },
      ],
    } as unknown as FulltextSearchResponse;

    const out = compactStagedFulltextSearch(full);
    expect(out.results![0].textDocument).toBeUndefined();
    // The triage stubs survive — this is what search-full-text reads.
    expect(out.results![0].title).toBe("Deed Book A");
  });

  it("is idempotent — a second pass changes nothing", () => {
    const once = compactStagedFulltextSearch({
      query: {},
      totalResults: 1,
      returned: 1,
      offset: 0,
      hasMore: false,
      results: [{ id: "ark:/61903/3:1:ABCD", textDocument: "page text" }],
    } as unknown as FulltextSearchResponse);
    const snapshot = JSON.parse(JSON.stringify(once));
    const twice = compactStagedFulltextSearch(once);
    expect(JSON.parse(JSON.stringify(twice))).toEqual(snapshot);
  });

  const page = (results: FulltextResult[]): FulltextSearchResponse => ({
    query: {},
    totalResults: results.length,
    returned: results.length,
    offset: 0,
    hasMore: false,
    results,
  });
  const nameAt = (k: number) => `Given${k} Surname${k % 97}`;

  it("caps names, places and dates at 60/15/10 with the full count beside each", () => {
    const names = Array.from({ length: 100 }, (_, k) => nameAt(k));
    names[70] = "Patrick Flynn";
    names[72] = "Mary Flynn";
    const out = compactStagedFulltextSearch(
      page([
        {
          id: "ark:/61903/3:1:LONG",
          names,
          places: Array.from({ length: 20 }, (_, k) => `Town${k}`),
          dates: Array.from({ length: 12 }, (_, k) => String(1800 + k)),
          highlightTerms: ["Patrick", "Flynn", "Flynn Patrick"],
        },
      ]),
    );
    const r = out.results[0];
    expect(r.names).toHaveLength(60);
    expect(r.namesCount).toBe(100);
    expect(r.places).toHaveLength(15);
    expect(r.placesCount).toBe(20);
    expect(r.dates).toHaveLength(10);
    expect(r.datesCount).toBe(12);
    // The matched names and the 58 nearest them, in page order: index 40..99.
    expect(r.names).toEqual(names.slice(40, 100));
    expect(r.names).toContain("Patrick Flynn");
    expect(r.names).not.toContain(nameAt(0));
  });

  it("ranks by how many highlight words a name shares, not whether it shares one", () => {
    const names = Array.from({ length: 200 }, (_, k) => `Person${k} Flynn`);
    names[150] = "Patrick Flynn";
    const r = compactStagedFulltextSearch(
      page([{ id: "ark:/61903/3:1:DIR", names, highlightTerms: ["Patrick", "Flynn"] }]),
    ).results[0];
    expect(r.names).toHaveLength(60);
    expect(r.names).toContain("Patrick Flynn");
  });

  it("keeps the page order and sets no count when nothing is over its cap", () => {
    const r = compactStagedFulltextSearch(
      page([
        {
          id: "ark:/61903/3:1:SHORT",
          names: [" Patrick  Flynn ", "Mary Flynn", "patrick flynn", "John Kelly"],
          places: ["Tipperary", "TIPPERARY"],
          highlightTerms: ["Flynn"],
        },
      ]),
    ).results[0];
    expect(r.names).toEqual(["Patrick Flynn", "Mary Flynn", "John Kelly"]);
    expect(r.places).toEqual(["Tipperary"]);
    expect(r.namesCount).toBeUndefined();
    expect(r.placesCount).toBeUndefined();
    expect(r.datesCount).toBeUndefined();
  });

  it("drops sourceUrl only where it is the FamilySearch origin plus the id", () => {
    const out = compactStagedFulltextSearch(
      page([
        { id: "ark:/61903/3:1:AAAA", sourceUrl: "https://www.familysearch.org/ark:/61903/3:1:AAAA" },
        { id: "ark:/61903/3:1:BBBB", sourceUrl: "https://www.familysearch.org/ark:/61903/3:1:BBBB?lang=es" },
      ]),
    );
    expect(out.results[0].sourceUrl).toBeUndefined();
    expect(out.results[1].sourceUrl).toBe("https://www.familysearch.org/ark:/61903/3:1:BBBB?lang=es");
  });

  it("keeps collectionTitle on each row and adds no collections map", () => {
    const out = compactStagedFulltextSearch(
      page([
        { id: "ark:/61903/3:1:A", collectionId: "111", collectionTitle: "Deeds" },
        { id: "ark:/61903/3:1:B", collectionId: "111", collectionTitle: "Deeds" },
        { id: "ark:/61903/3:1:C", collectionId: "222", collectionTitle: "Wills" },
        { id: "ark:/61903/3:1:D", collectionTitle: "No id" },
      ]),
    );
    expect("collections" in out).toBe(false);
    expect(out.results.map((r) => r.collectionTitle)).toEqual(["Deeds", "Deeds", "Wills", "No id"]);
  });

  it("keeps a 50-row page of long newspaper rows under 40,000 characters", () => {
    const row = (i: number): FulltextResult => {
      const names = Array.from({ length: 400 }, (_, k) => nameAt(k));
      names[300] = "Patrick Flynn";
      return {
        id: `ark:/61903/3:1:NEWS-${i}`,
        sourceUrl: `https://www.familysearch.org/ark:/61903/3:1:NEWS-${i}`,
        collectionId: "333",
        collectionTitle: "United States, Newspapers",
        imageGroupNumber: "000000123",
        // Never cut: a film of several volumes names each one's author.
        creators: [
          "Doe, John Arthur (John Arthur), 1850-1905",
          "Roe, Richard A.",
          "Smith, Jane Ann, 1831-1899",
          "Brown, J. H.",
        ],
        // Never cut either: the archive and the volume a citation needs.
        custodians: ["Archivo Histórico Provincial de Almería (Almería, Almería)"],
        volumes: ["ES.4013.AHPAL-P-5914"],
        title: "Springfield, Illinois Newspaper 1885",
        recordDate: "1885",
        recordType: "Newspaper",
        recordPlace: "Springfield, Illinois",
        textDocument: "column text ".repeat(800),
        names,
        places: Array.from({ length: 150 }, (_, k) => `Township${k}, County${k % 13}`),
        dates: Array.from({ length: 150 }, (_, k) => String(1700 + k)),
        highlightTerms: ["Patrick", "Flynn", "Flynn Patrick"],
      };
    };
    const full = page(Array.from({ length: 50 }, (_, i) => row(i)));
    expect(JSON.stringify(full).length).toBeGreaterThan(500_000);

    const out = compactStagedFulltextSearch(full);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(40_000);
    expect(out.results).toHaveLength(50);
    for (const r of out.results) {
      expect(r.namesCount).toBe(400);
      expect(r.names).toContain("Patrick Flynn");
      expect(r.creators).toHaveLength(4);
      expect(r.custodians).toEqual(["Archivo Histórico Provincial de Almería (Almería, Almería)"]);
      expect(r.volumes).toEqual(["ES.4013.AHPAL-P-5914"]);
    }
  });

  it("is idempotent on a capped row and never overwrites a count", () => {
    const once = compactStagedFulltextSearch(
      page([
        {
          id: "ark:/61903/3:1:LONG",
          collectionId: "111",
          collectionTitle: "Deeds",
          names: Array.from({ length: 100 }, (_, k) => nameAt(k)),
          highlightTerms: ["Given50"],
        },
      ]),
    );
    expect(once.results[0].namesCount).toBe(100);
    const snapshot = JSON.parse(JSON.stringify(once));
    const twice = compactStagedFulltextSearch(once);
    expect(JSON.parse(JSON.stringify(twice))).toEqual(snapshot);
  });
});

// ────────────────────────────────────────────────────────────────────
// compactRecordReadAnswer (issue #4415)
// ────────────────────────────────────────────────────────────────────

describe("compactRecordReadAnswer", () => {
  const fixtures = loadRecordReadFixtures();
  const size = (v: unknown) => JSON.stringify(v).length;
  const compact = (r: RecordReadResult, id: string) =>
    compactRecordReadAnswer(structuredClone(r), id) as Record<string, any>;

  it("the committed record_read fixtures compact to at most 55% of their size", () => {
    // A glob that silently matched nothing would pass the ratio vacuously.
    expect(fixtures.length).toBeGreaterThanOrEqual(91);
    let before = 0;
    let after = 0;
    for (const f of fixtures) {
      before += size(f.response);
      after += size(compact(f.response, f.recordId));
    }
    expect(after).toBeLessThanOrEqual(0.55 * before);
  });

  it("a 150-persona household compacts to at most 39,000 characters", () => {
    const out = compact(syntheticHousehold(150), "AB75-XYZ");
    expect(size(out)).toBeLessThanOrEqual(39_000);
    expect(out.persons).toHaveLength(RECORD_READ_FULL_PERSONAS + RECORD_READ_STUB_PERSONAS);
    expect(out.personsOmitted).toBe(150 - RECORD_READ_FULL_PERSONAS - RECORD_READ_STUB_PERSONAS);
    const ids = new Set(out.persons.map((p: any) => p.id));
    for (const r of out.relationships) {
      for (const e of [r.parent, r.child, r.person1, r.person2].filter(Boolean)) {
        expect(ids.has(e)).toBe(true);
      }
    }
    for (const id of Object.keys(out.birthRanges)) expect(ids.has(id)).toBe(true);
    expect(Object.keys(out.parentBirthplaces).sort()).toEqual([...ids].sort());
    const stubs = out.persons.filter((p: any) => p.facts === undefined);
    expect(stubs).toHaveLength(RECORD_READ_STUB_PERSONAS);
    for (const s of stubs) expect(Object.keys(s).sort()).toEqual(["ark", "gender", "id", "names"]);
  });

  // Ids of the personas the cap kept whole, and those of them that had counts.
  const wholeIds = (out: Record<string, any>): string[] =>
    out.persons.filter((p: any) => p.facts !== undefined).map((p: any) => p.id);

  it.each([
    ["omits personas", 150, 150 - RECORD_READ_FULL_PERSONAS - RECORD_READ_STUB_PERSONAS],
    ["has stubs and omits nobody", 60, undefined],
  ])("keeps familyCounts only for whole personas when the cap %s", (_name, n, omitted) => {
    const input = syntheticHousehold(n);
    const counts = input.familyCounts ?? {};
    const out = compact(input, "AB75-XYZ");
    const whole = wholeIds(out);
    expect(whole).toHaveLength(RECORD_READ_FULL_PERSONAS);
    expect(out.personsOmitted).toBe(omitted);
    const stubs = out.persons.map((p: any) => p.id).filter((id: string) => !whole.includes(id));
    // Not vacuous: some stubs had counts to lose, and some whole personas keep theirs.
    expect(stubs.some((id: string) => id in counts)).toBe(true);
    const kept = whole.filter((id) => id in counts);
    expect(kept.length).toBeGreaterThan(0);
    expect(out.familyCounts).toEqual(Object.fromEntries(kept.map((id) => [id, counts[id]])));
  });

  it("gives a stub's familyCounts when it is read by its own ark", () => {
    const input = syntheticHousehold(60);
    const counts = input.familyCounts ?? {};
    const whole = wholeIds(compact(input, "AB75-XYZ"));
    const stub = (input.persons ?? []).find((p: any) => p.id in counts && !whole.includes(p.id)) as any;
    expect(stub).toBeDefined();
    const out = compact(input, stub.ark);
    expect(out.familyCounts[stub.id]).toEqual(counts[stub.id]);
    expect(out.persons.find((p: any) => p.id === stub.id).facts).toBeDefined();
  });

  it("drops familyCounts when only stubs and omitted personas had counts", () => {
    const whole = new Set(wholeIds(compact(syntheticHousehold(150), "AB75-XYZ")));
    const input = syntheticHousehold(150);
    input.familyCounts = Object.fromEntries(
      Object.entries(input.familyCounts ?? {}).filter(([id]) => !whole.has(id)),
    );
    expect(Object.keys(input.familyCounts).length).toBeGreaterThan(0);
    expect(compact(input, "AB75-XYZ")).not.toHaveProperty("familyCounts");
  });

  it("is idempotent over every fixture and the large household", () => {
    const cases = [
      ...fixtures.map((f) => [f.response, f.recordId] as const),
      [syntheticHousehold(150), "AB75-XYZ"] as const,
    ];
    for (const [r, id] of cases) {
      const once = compact(r, id);
      const twice = compactRecordReadAnswer(structuredClone(once) as RecordReadResult, id);
      expect(twice).toEqual(once);
    }
  });

  it("cites the requested persona's own Person source, found by ark or by bare id", () => {
    const f = loadRecordReadFixture("record-read-tallman-2v7m-6qm.json");
    const edward = "Edward Tallman in entry for Orrin Tallman";
    for (const id of ["2V7M-6QM", "ark:/61903/1:1:2V7M-6QM", "p_15021461820"]) {
      expect(compact(f.response, id).citation).toContain(edward);
    }
    // Unknown persona: the Record source's citation.
    expect(compact(f.response, "ZZZZ-ZZZ").citation).toContain("Entry for Orrin Tallman and Edward Tallman");
  });

  it("flattens sources and drops ids, places and the redundant fields", () => {
    const f = loadRecordReadFixture("record-read-tallman-2v7m-6qm.json");
    const out = compact(f.response, f.recordId);
    expect(out.sources).toBeUndefined();
    expect(out.places).toBeUndefined();
    expect(out.recordUrl).toBe("https://www.familysearch.org/ark:/61903/1:2:99FF-4NZ4");
    // The citation already names the collection.
    expect(out.collectionTitle).toBeUndefined();
    expect(out.imageArk).toBe(f.response.imageArk);
    expect(out.viewerUrl).toBe(f.response.viewerUrl);
    for (const p of out.persons) {
      expect(p.id).toBeDefined();
      expect(p.ark).toBeDefined();
      expect(p.sources).toBeUndefined();
      for (const n of p.names ?? []) {
        expect(n.id).toBeUndefined();
        expect(n.type).toBeUndefined();
      }
      for (const fact of p.facts ?? []) {
        expect(fact.id).toBeUndefined();
        expect(fact.sources).toBeUndefined();
        if (fact.standard_place !== undefined) expect(fact.place).not.toBe(fact.standard_place);
      }
    }
    for (const r of out.relationships) expect(r.id).toBeUndefined();
    expect(out.persons[0].principal).toBe(true);
    expect(out.persons[0].facts[0].place).toBe("Burlington, Vermont, United States");
  });

  it("keeps a collection title the citation lacks, and a title when no source has a citation", () => {
    const withCollection = compactRecordReadAnswer(
      {
        persons: [{ id: "p1", names: [{ given: "A", surname: "B" }] }],
        sources: [
          { id: "s1", resource_type: "Record", citation: "Entry for A B.", url: "https://x/ark:/61903/1:2:Q" },
          { id: "s2", resource_type: "Collection", title: "Ohio, Deaths" },
        ],
      },
      "p1",
    );
    expect(withCollection).toMatchObject({ citation: "Entry for A B.", collectionTitle: "Ohio, Deaths" });
    const titleOnly = compactRecordReadAnswer(
      { persons: [{ id: "p1" }], sources: [{ id: "S1", title: "United States Census, 1850" }] },
      "p1",
    );
    expect(titleOnly.citation).toBeUndefined();
    expect(titleOnly.collectionTitle).toBe("United States Census, 1850");
  });

  it("keeps the register volume from the page image's coverage, the imageArk's page first", () => {
    const page = (id: string, place: string) => ({
      id,
      resource_type: "DigitalArtifact",
      url: `https://www.familysearch.org/ark:/61903/3:1:${id}`,
      coverage: { place_rep_id: "1", date_range: "Jan 1981–May 1984", record_type: "Death", standard_place: place },
    });
    const out = compactRecordReadAnswer(
      {
        persons: [{ id: "p1", names: [{ given: "A", surname: "B" }] }],
        imageArk: "ark:/61903/3:1:PAGE-TWO",
        sources: [
          {
            id: "s1",
            resource_type: "Record",
            citation: "Entry for A B.",
            coverage: { date_range: "30 Jun 1981", record_type: "Death", standard_place: "Province, Country" },
          },
          { id: "s2", resource_type: "Collection", title: "C", coverage: { standard_place: "Country" } },
          page("PAGE-ONE", "Other Town, Province, Country"),
          page("PAGE-TWO", "Town, Province, Country"),
        ],
      } as RecordReadResult,
      "p1",
    );
    expect(out.volume).toEqual({ place: "Town, Province, Country", dateRange: "Jan 1981–May 1984" });
    expect(compactRecordReadAnswer(structuredClone(out) as RecordReadResult, "p1")).toEqual(out);

    const noImageArk = compactRecordReadAnswer(
      { persons: [{ id: "p1" }], sources: [page("PAGE-ONE", "Other Town, Province, Country")] } as RecordReadResult,
      "p1",
    );
    expect(noImageArk.volume?.place).toBe("Other Town, Province, Country");
  });

  it("adds no volume when no page-image source has a coverage", () => {
    const out = compactRecordReadAnswer(
      {
        persons: [{ id: "p1" }],
        sources: [
          { id: "s1", resource_type: "Record", citation: "Entry.", coverage: { standard_place: "Province, Country" } },
          { id: "s2", resource_type: "DigitalArtifact", url: "https://x/ark:/61903/3:1:P" },
        ],
      } as RecordReadResult,
      "p1",
    );
    expect(out.volume).toBeUndefined();
  });

  describe("recordPlace", () => {
    const read = (coverage: string | undefined, facts: Array<Record<string, string>>, relFacts: Array<Record<string, string>> = []) =>
      compactRecordReadAnswer(
        {
          persons: [{ id: "p1", facts: facts.map((f) => ({ type: "Burial", ...f })) }],
          relationships: relFacts.length ? [{ type: "Couple", person1: "p1", person2: "p2", facts: relFacts.map((f) => ({ type: "Marriage", ...f })) }] : undefined,
          sources: [
            {
              id: "s1",
              resource_type: "Record",
              citation: "Entry.",
              coverage: coverage === undefined ? { date_range: "1909" } : { standard_place: coverage, date_range: "1909" },
            },
          ],
        } as RecordReadResult,
        "p1",
      ) as Record<string, any>;

    it("keeps the record's place when it names a place inside a fact's, such as a cemetery inside the town", () => {
      const out = read("Oak Hill Cemetery, Millbrook, Dane, Ohio, United States", [
        { place: "Millbrook, Dane, Ohio, United States of America" },
      ]);
      expect(out.recordPlace).toBe("Oak Hill Cemetery, Millbrook, Dane, Ohio, United States");
      expect(compactRecordReadAnswer(structuredClone(out) as RecordReadResult, "p1")).toEqual(out);
    });

    it("matches a relationship fact's place and a fact's standard_place, without case", () => {
      expect(read("Millbrook, Dane, Ohio, United States", [], [{ place: "dane, ohio, united states" }]).recordPlace).toBe(
        "Millbrook, Dane, Ohio, United States",
      );
      expect(
        read("Millbrook, Dane, Ohio, United States", [{ place: "Dane Co.", standard_place: "Dane, Ohio, United States" }]).recordPlace,
      ).toBe("Millbrook, Dane, Ohio, United States");
    });

    it("adds nothing when a fact already gives the same place", () => {
      expect(read("Millbrook, Dane, Ohio, United States", [{ place: "Millbrook, Dane, Ohio, United States of America" }]).recordPlace).toBeUndefined();
      expect(
        read("Millbrook, Dane, Ohio, United States", [
          { place: "Ohio, United States" },
          { standard_place: "Millbrook, Dane, Ohio, United States" },
        ]).recordPlace,
      ).toBeUndefined();
    });

    it("adds nothing when the record's place ends in no fact's place, as a same-named place elsewhere does", () => {
      expect(read("Ohio, Fulton, Illinois, United States", [{ place: "Ohio, United States" }]).recordPlace).toBeUndefined();
      expect(read("Millbrook, Dane, Ohio, United States", [{ place: "Millbrook" }]).recordPlace).toBeUndefined();
      expect(
        read("Ohio, Fulton, Illinois, United States", [{ place: "Ohio, United States" }, { place: "United States" }]).recordPlace,
      ).toBeUndefined();
    });

    it("adds nothing with no fact place, no coverage place or no Record source", () => {
      expect(read("Millbrook, Dane, Ohio, United States", [{ date: "1909" }]).recordPlace).toBeUndefined();
      expect(read(undefined, [{ place: "Ohio, United States" }]).recordPlace).toBeUndefined();
      const noRecord = compactRecordReadAnswer(
        { persons: [{ id: "p1", facts: [{ type: "Burial", place: "Ohio, United States" }] }], sources: [] } as unknown as RecordReadResult,
        "p1",
      );
      expect(noRecord.recordPlace).toBeUndefined();
    });
  });

  it("leaves out the volume's catalog record type, which a mixed parish book gets wrong", () => {
    const out = compactRecordReadAnswer(
      {
        persons: [{ id: "p1", facts: [{ type: "Baptism", date: "05 Mar 1850" }] }],
        sources: [
          {
            id: "s1",
            resource_type: "DigitalArtifact",
            url: "https://x/ark:/61903/3:1:P",
            coverage: { record_type: "ReligiousDeathRegister" },
          },
        ],
      } as RecordReadResult,
      "p1",
    );
    expect(out.volume).toBeUndefined();
    expect(JSON.stringify(out)).not.toContain("ReligiousDeathRegister");
  });

  it("strips FamilySearch's relationship-type prefix", () => {
    const out = compactRecordReadAnswer(
      {
        persons: [{ id: "a" }, { id: "b" }],
        relationships: [
          { id: "r1", type: "http://familysearch.org/types/relationships/Sibling", person1: "a", person2: "b" },
        ],
      },
      "a",
    );
    expect(out.relationships).toEqual([{ type: "Sibling", person1: "a", person2: "b" }]);
  });

  it("keeps the requested persona, its relatives and the principal whole when they sit past slot 40", () => {
    const doc = syntheticHousehold(150);
    // Persona 120 is asked for; the chain makes 119 and 121 its relatives.
    // The principal is persona 0; move the flag to persona 140.
    delete (doc.persons![0] as any).principal;
    (doc.persons![140] as any).principal = true;
    const out = compact(doc, "ark:/61903/1:1:AB120-XYZ");
    const byId = new Map(out.persons.map((p: any) => [p.id, p]));
    for (const i of [119, 120, 121, 140]) {
      const p: any = byId.get(`p_${1000 + i}`);
      expect(p, `persona ${i}`).toBeDefined();
      expect(p.facts, `persona ${i}`).toHaveLength(3);
    }
    // The remaining full slots fill in document order.
    expect((byId.get("p_1000") as any).facts).toHaveLength(3);
    expect((byId.get("p_1035") as any).facts).toHaveLength(3);
    expect((byId.get("p_1036") as any).facts).toBeUndefined();
  });

  // #5332: a 1:2: record ARK names no persona. Its suffix equal to a persona's
  // ark suffix must not pull that persona first (the #2061 id-space collision).
  it("a 1:2: record ARK asks for no persona, even when a persona's ark shares its suffix", () => {
    const doc = syntheticHousehold(150);
    delete (doc.persons![0] as any).principal;
    (doc.persons![140] as any).principal = true;
    const byId = (out: Record<string, any>) => new Map(out.persons.map((p: any) => [p.id, p]));

    const asRecord = byId(compact(doc, "ark:/61903/1:2:AB120-XYZ"));
    expect((asRecord.get("p_1140") as any).facts).toHaveLength(3);
    expect((asRecord.get("p_1120") as any)?.facts).toBeUndefined();

    // The same suffix as a persona ARK does pull it first.
    const asPersona = byId(compact(doc, "ark:/61903/1:1:AB120-XYZ"));
    expect((asPersona.get("p_1120") as any).facts).toHaveLength(3);
  });

  it("cites the Record source for a 1:2: record ARK, not a persona sharing its suffix", () => {
    const f = loadRecordReadFixture("record-read-tallman-2v7m-6qm.json");
    expect(compact(f.response, "ark:/61903/1:2:2V7M-6QM").citation).toContain(
      "Entry for Orrin Tallman and Edward Tallman",
    );
  });

  it("leaves an answer with no persons array untouched", () => {
    const odd = { error: "x" } as unknown as RecordReadResult;
    expect(compactRecordReadAnswer(odd, "p1")).toEqual({ error: "x" });
  });
});
