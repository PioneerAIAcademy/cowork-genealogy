/**
 * source_screen: one verdict per attachment on a FamilySearch person, read live.
 * Every test here injects the two reads — the person and family, and each
 * attached record — so the tool sees the shape that ships: an imported tree
 * whose facts cite no source, with person-level refs, and captured records.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return { ...actual, resolveStandardPlace: vi.fn(async () => null) };
});

import { sourceScreenTool, type SourceScreenOptions, flaggedForImage, type LiveRecord } from "../../src/tools/source-screen.js";
import { arkToBareId } from "../../src/utils/ark.js";
import { extractImageArk } from "../../src/tools/record-read.js";
import { extractRecord } from "../../src/utils/record-extract.js";
import { LOCAL } from "../../src/auth/principal.js";
import { connectorToolResult, RoutineAnswer, writerToolResult, type OkFalseResult } from "../../src/tool-result.js";
import { runWithProjectStore, unboundProjectStore } from "../../src/store/project-store.js";
import { configureTranscriptionCap, withTranscriptionSlot, __resetTranscriptionSlotsForTests } from "../../src/utils/ocr.js";
import type { SourceScreenAttachment, SourceScreenResult } from "../../src/types/source-screen.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "record-extract");
const element = (n: string) => JSON.parse(readFileSync(join(FIX, `${n}.json`), "utf8")).element;

// The 1870 census: John Boyer p_260900945 (MZGS-1B7, b. 1845 PA), Anna p_260900946 (MZGS-1BW).
const CENSUS = () => element("census-1870-no-relationship-column");
// The 1880 census with a relationship column: Charles Miller head (MNH8-SHT), Theresa wife (MNH8-SHY).
const CENSUS_1880 = () => element("census-1880-with-relationship-column");

/** The captured death record, re-cut as John Boyer's: one persona, its own ARK. */
function deathOf(bare: string, given: string, surname: string, birth: { date: string; place: string }, death = { date: "1900", place: "Carbon, Pennsylvania, United States" }) {
  const el = structuredClone(element("death"));
  el.recordId = bare;
  const p = el.gedcomx.persons[0];
  p.id = `p_${bare}`;
  p.ark = `ark:/61903/1:1:${bare}`;
  p.names[0].given = given;
  p.names[0].surname = surname;
  for (const f of p.facts) {
    if (f.type === "Birth") Object.assign(f, { date: birth.date, standard_date: birth.date, place: birth.place });
    if (f.type === "Death") Object.assign(f, { date: death.date, standard_date: death.date, place: death.place });
    if (f.type === "Residence") f.place = "Carbon, Pennsylvania";
  }
  el.indexFields = { [p.id]: { age: "55" } };
  return el;
}

const url = (bare: string) => `https://familysearch.org/ark:/61903/1:1:${bare}`;

/** A Family Tree person as `readPerson` returns one: FamilySearch ids, facts and
 *  names citing no source, the attachments hanging on the person. */
const person = (id: string, given: string, surname: string, gender: string, refs: string[], facts: any[] = []) => ({
  id, gender,
  names: [{ given, surname }],
  facts: facts.map((f) => ({ ...f })),
  sources: refs.map((ref) => ({ ref })),
});
const JOHN = (refs: string[], facts = [{ type: "Birth", date: "1845", place: "Pennsylvania" }]) => person("I1", "John", "Boyer", "Male", refs, facts);

/** A matcher stub: `${pid}|${personaId}` -> score; 0.95 for anything unnamed. */
function matcher(scores: Record<string, number> = {}, calls: any[][] = []) {
  return vi.fn(async (pairs: any[]) => {
    calls.push(pairs);
    return {
      scorer: "familysearch" as const, model: null, floors: { thinSubject: 0.01, realNegative: 0.01 },
      results: pairs.map((p) => ({ score: scores[`${p.pid}|${p.personaId}`] ?? 0.95 })),
    };
  });
}

describe("source_screen", () => {
  let family: { persons: any[]; sources: any[]; relationships: any[] };
  let els: any[];
  let images: Map<any, string | undefined>;
  const setTree = (persons: any[], sources: any[], relationships: any[] = []) => {
    family = { persons, sources, relationships };
  };
  const useRecords = (records: any[]) => {
    els = records;
  };
  /** A live record read: any persona's ARK returns the whole record. */
  const elFor = (recordId: string) => {
    const want = arkToBareId(recordId);
    return els.find((e) => arkToBareId(e.recordId) === want || (e.gedcomx.persons ?? []).some((p: any) => p.ark && arkToBareId(p.ark) === want));
  };
  const readRecord = vi.fn(async (recordId: string): Promise<LiveRecord> => {
    const el = elFor(recordId);
    if (!el) throw new Error(`404 for ${recordId}`);
    const imageArk = images.has(el) ? images.get(el) : extractImageArk(el.gedcomx, arkToBareId(recordId));
    return { gedcomx: structuredClone(el.gedcomx), indexFields: el.indexFields, ...(imageArk ? { imageArk } : {}) };
  });
  const readPerson = vi.fn(async (pid: string) => ({
    result: structuredClone(family),
    resolvedId: pid,
    memoryKinds: {},
    relativeSourcesSkipped: [],
  }));
  const reads = (): SourceScreenOptions => ({ readPerson: readPerson as any, readRecord });
  const screen = async (opts: SourceScreenOptions = {}, personId = "I1") => {
    const r = await sourceScreenTool({ personId }, LOCAL, {
      ...reads(),
      imageTranscribe: vi.fn(async () => { throw new Error("no OCR in this test"); }) as any,
      ...opts,
    });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    return r as SourceScreenResult;
  };
  const row = (r: SourceScreenResult, sid: string) => r.attachments.find((a) => a.sourceId === sid) as SourceScreenAttachment;
  /** Give every record a page image, so a read is decided by the dispute alone. */
  const withImages = () => els.forEach((el) => images.set(el, `ark:/61903/3:1:TEST-IMG-${arkToBareId(el.recordId)}`));
  const imageOf = (sid: string) => images.get(elFor(family.sources.find((s) => s.id === sid).url));
  /** The tree has John born 1852; the census says 1845, so its index disputes the birth year. */
  const JOHN_1852 = (refs: string[], more: any[] = []) => JOHN(refs, [{ type: "Birth", date: "1852", place: "Pennsylvania" }, ...more]);

  const S1 = { id: "S1", title: "United States Census, 1870", url: url("MZGS-1B7") };
  const S2 = { id: "S2", title: "Ohio death", url: url("DDDD-111") };
  const DEATH_OK = () => deathOf("DDDD-111", "John", "Boyer", { date: "1845", place: "Pennsylvania" });

  beforeEach(() => {
    els = [];
    images = new Map();
    readRecord.mockClear();
    readPerson.mockClear();
    __resetTranscriptionSlotsForTests();
  });
  afterEach(() => {
    __resetTranscriptionSlotsForTests();
  });

  it("fine: two attachments that agree with the person and score clear", async () => {
    setTree([JOHN(["S1", "S2"])], [S1, S2]);
    useRecords([CENSUS(), DEATH_OK()]);
    const r = await screen({ matchPairs: matcher() });
    expect(r.personId).toBe("I1");
    expect(r.attachments.map((a) => a.verdict)).toEqual(["fine", "fine"]);
    expect(r.counts).toEqual({ fine: 2 });
    expect(row(r, "S1").recordId).toBe("ark:/61903/1:1:MZGS-1B7");
    expect(row(r, "S1").personaId).toBe("p_260900945");
    expect(r).not.toHaveProperty("notes");
  });

  it("never touches the project store", async () => {
    setTree([JOHN_1852(["S1", "S2"])], [S1, S2]);
    useRecords([CENSUS(), DEATH_OK()]);
    withImages();
    const ocr = vi.fn(async () => ({ transcription: "x", found: "FOUND" as const }));
    const r = await runWithProjectStore(unboundProjectStore("source_screen touched the project store"), () =>
      sourceScreenTool({ personId: "I1" }, LOCAL, { ...reads(), matchPairs: matcher({ "I1|p_260900945": 0.1 }), imageTranscribe: ocr as any }),
    );
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect((r as SourceScreenResult).attachments).toHaveLength(2);
    expect(ocr).toHaveBeenCalled();
  });

  it("reads each record once, four at a time, and the family once with relatives' sources and no memory text", async () => {
    const bares = ["DDDD-111", "DDDD-222", "DDDD-333", "DDDD-444", "DDDD-555", "DDDD-666"];
    const srcs = bares.map((b, i) => ({ id: `S${i + 1}`, title: "death", url: url(b) }));
    setTree([JOHN(srcs.map((x) => x.id))], srcs);
    useRecords(bares.map((b) => deathOf(b, "John", "Boyer", { date: "1845", place: "Pennsylvania" })));
    let inFlight = 0, most = 0;
    const slowRead = vi.fn(async (id: string) => {
      most = Math.max(most, ++inFlight);
      await new Promise((res) => setTimeout(res, 10));
      inFlight--;
      return readRecord(id);
    });
    await screen({ matchPairs: matcher(), readRecord: slowRead });
    expect(slowRead).toHaveBeenCalledTimes(6);
    expect(most).toBe(4);
    expect(readPerson).toHaveBeenCalledTimes(1);
    expect((readPerson.mock.calls[0] as any[])[1]).toMatchObject({ relativeSources: true, relativeSourcesFirst: true, memoryText: false });
  });

  it("a person-level and a relationship-level attachment on two personas of one record are both screened, the relative linked once", async () => {
    const S3 = { id: "S3", title: "census", url: url("MZGS-1BW") };
    setTree(
      [JOHN(["S1"]), person("I2", "Anna", "Boyer", "Female", ["S3"], [{ type: "Birth", date: "1849", place: "Pennsylvania" }])],
      [S1, S3],
      [{ type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S3" }] }],
    );
    useRecords([CENSUS()]);
    const calls: any[][] = [];
    const r = await screen({ matchPairs: matcher({}, calls) });
    expect(row(r, "S1").verdict).toBe("fine");
    expect(row(r, "S3").level).toBe("relationship");
    // g on S1 sees Anna linked once, however many of the record's personas were attached.
    expect(row(r, "S1").signals.g).toEqual({ checked: [{ personId: "I2", personaId: "p_260900946", score: 0.95 }], failing: [] });
  });

  it("misattributed: a leave-one-out score below the threshold", async () => {
    setTree([JOHN(["S1", "S2"])], [S1, S2]);
    useRecords([CENSUS(), DEATH_OK()]);
    const r = await screen({ matchPairs: matcher({ "I1|p_DDDD-111": 0.2 }) });
    expect(row(r, "S2").verdict).toBe("misattributed");
    expect(row(r, "S2").reasons.join(" ")).toMatch(/^a: leave-one-out score 0\.20/);
    expect(row(r, "S2").linkCap).toBe("speculative");
    expect(row(r, "S1").verdict).toBe("fine");
    expect(row(r, "S1")).not.toHaveProperty("linkCap");
  });

  it("misattributed: a record whose facts would bring an impossible warning (b)", async () => {
    setTree([JOHN(["S1", "S2"])], [S1, S2]);
    useRecords([CENSUS(), deathOf("DDDD-111", "John", "Boyer", { date: "1845", place: "Pennsylvania" }, { date: "1800", place: "Carbon, Pennsylvania, United States" })]);
    const r = await screen({ matchPairs: matcher() });
    expect(row(r, "S2").signals.b!.impossible.length).toBeGreaterThan(0);
    expect(row(r, "S2").verdict).toBe("misattributed");
    expect(row(r, "S1").verdict).toBe("fine");
  });

  it("weak: a score in the grey band", async () => {
    setTree([JOHN(["S1"])], [S1]);
    useRecords([CENSUS()]);
    const r = await screen({ matchPairs: matcher({ "I1|p_260900945": 0.6 }) });
    expect(row(r, "S1").verdict).toBe("weak");
    expect(row(r, "S1").signals.a).toEqual({ score: 0.6, band: "grey" });
  });

  it("scores the record against the person minus what only that record supports", async () => {
    // The death record alone supports the death fact; the birth is held by both.
    setTree([JOHN(["S1", "S2"], [
      { type: "Birth", date: "1845", place: "Pennsylvania" },
      { type: "Death", date: "1900", place: "Carbon, Pennsylvania" },
    ])], [S1, S2]);
    useRecords([CENSUS(), DEATH_OK()]);
    const calls: any[][] = [];
    await screen({ matchPairs: matcher({}, calls) });
    const forDeath = calls[0].find((p: any) => p.personaId === "p_DDDD-111");
    const forCensus = calls[0].find((p: any) => p.personaId === "p_260900945");
    const types = (p: any) => p.tree.persons.find((x: any) => x.id === "I1").facts.map((f: any) => f.type);
    expect(types(forDeath)).toEqual(["Birth"]);
    expect(types(forCensus)).toEqual(["Birth", "Death"]);
    expect(calls).toHaveLength(1);
  });

  it("contradicts: two attachments whose births disagree, each naming the other", async () => {
    setTree([JOHN(["S1", "S2"])], [S1, S2]);
    useRecords([CENSUS(), deathOf("DDDD-111", "John", "Boyer", { date: "1860", place: "Jackson Co., Ohio" })]);
    const r = await screen({ matchPairs: matcher() });
    expect(row(r, "S1")).toMatchObject({ verdict: "contradicts", contradicts: ["S2"] });
    expect(row(r, "S2")).toMatchObject({ verdict: "contradicts", contradicts: ["S1"] });
    expect(row(r, "S1").signals.h!.contradicts.map((c) => c.fact).sort()).toEqual(["birth place", "birth year"]);
    expect(row(r, "S1").reasons).toContainEqual(expect.stringMatching(/^h: .* disagrees with S2\.$/));
  });

  it("contradicts: a disagreement with a misattributed attachment is that attachment's finding only", async () => {
    setTree([JOHN(["S1", "S2"])], [S1, S2]);
    useRecords([CENSUS(), deathOf("DDDD-111", "John", "Boyer", { date: "1860", place: "Jackson Co., Ohio" })]);
    const transcribe = vi.fn(async () => { throw new Error("no OCR"); });
    const r = await sourceScreenTool({ personId: "I1" }, LOCAL, {
      ...reads(),
      matchPairs: matcher({ "I1|p_DDDD-111": 0.2 }),
      imageTranscribe: transcribe as any,
    }) as SourceScreenResult;
    expect(row(r, "S2")).toMatchObject({ verdict: "misattributed", contradicts: ["S1"] });
    expect(row(r, "S1").verdict).toBe("fine");
    expect(row(r, "S1").contradicts).toBeUndefined();
    expect(row(r, "S1").reasons).toEqual([]);
    expect(row(r, "S1").signals.h!.contradicts.map((c) => c.sourceId)).toEqual(["S2", "S2"]);
    expect(transcribe.mock.calls.map((c: any[]) => c[0].ark)).not.toContain(undefined);
    expect(transcribe).toHaveBeenCalledTimes(row(r, "S2").signals.e ? 1 : 0);
  });

  it("indexing_error: the page shows the tree's value of a fact this attachment's index disputes", async () => {
    setTree([JOHN_1852(["S1", "S2"])], [S1, S2]);
    useRecords([CENSUS(), deathOf("DDDD-111", "John", "Boyer", { date: "1852", place: "Pennsylvania" })]);
    withImages();
    const ocr = vi.fn(async (input: any) => ({ transcription: "x", found: "FOUND" as const, input }));
    const r = await screen({ matchPairs: matcher(), imageTranscribe: ocr as any });
    // h flags both; only the census disagrees with the tree, so only it is read.
    expect(ocr).toHaveBeenCalledTimes(1);
    expect(ocr.mock.calls[0][0]).toEqual({ ark: imageOf("S1"), lookingFor: "John Boyer, birth 1852" });
    expect(ocr.mock.calls[0][0]).not.toHaveProperty("projectPath");
    expect((ocr.mock.calls[0] as any[])[2].budgetMs).toBeGreaterThan(0);
    expect(row(r, "S1").verdict).toBe("indexing_error");
    expect(row(r, "S1").linkCap).toBe("possible");
    expect(row(r, "S1").signals.e).toEqual({ lookingFor: "John Boyer, birth 1852", fact: "birth year", found: "FOUND" });
    expect(row(r, "S2")).toMatchObject({ verdict: "contradicts", signals: { e: { not_run: "no_disputed_fact" } } });
  });

  it("a flagged attachment whose record has no page image is not image-read", async () => {
    setTree([JOHN_1852(["S1"])], [S1]);
    useRecords([CENSUS()]);
    images.set(els[0], undefined);
    const ocr = vi.fn(async () => ({ transcription: "x", found: "FOUND" as const }));
    const r = await screen({ matchPairs: matcher({ "I1|p_260900945": 0.1 }), imageTranscribe: ocr as any });
    expect(ocr).not.toHaveBeenCalled();
    expect(row(r, "S1").signals.e).toEqual({ not_run: "no_image: the record's source has no page image" });
  });

  it("a flag that names no vital fact the index disputes is not image-read", async () => {
    setTree([JOHN(["S1"])], [S1]);
    useRecords([CENSUS()]);
    const ocr = vi.fn(async () => ({ transcription: "x", found: "FOUND" as const }));
    const r = await screen({ matchPairs: matcher({ "I1|p_260900945": 0.1 }), imageTranscribe: ocr as any });
    expect(ocr).not.toHaveBeenCalled();
    expect(row(r, "S1")).toMatchObject({ verdict: "misattributed", signals: { e: { not_run: "no_disputed_fact" } } });
  });

  it("a place-only contradiction looks for the tree's place, not a year", async () => {
    setTree([JOHN(["S1", "S2"])], [S1, S2]);
    useRecords([CENSUS(), deathOf("DDDD-111", "John", "Boyer", { date: "1845", place: "Jackson Co., Ohio" })]);
    withImages();
    const ocr = vi.fn(async () => ({ transcription: "x", found: "NOT FOUND" as const }));
    const r = await screen({ matchPairs: matcher(), imageTranscribe: ocr as any });
    expect(ocr).toHaveBeenCalledTimes(1);
    expect((ocr.mock.calls[0] as any[])[0]).toEqual({ ark: imageOf("S2"), lookingFor: "John Boyer, birth place Pennsylvania" });
    expect(row(r, "S1").signals.e).toEqual({ not_run: "no_disputed_fact" });
    expect(row(r, "S2").verdict).toBe("contradicts");
  });

  it("a b warning's own fact is the one read: a death year, not the birth", async () => {
    setTree([JOHN(["S2"], [{ type: "Birth", date: "1845", place: "Pennsylvania" }, { type: "Death", date: "1900", place: "Carbon, Pennsylvania" }])], [S2]);
    useRecords([deathOf("DDDD-111", "John", "Boyer", { date: "1845", place: "Pennsylvania" }, { date: "1800", place: "Carbon, Pennsylvania, United States" })]);
    withImages();
    const ocr = vi.fn(async () => ({ transcription: "x", found: "NOT FOUND" as const }));
    const r = await screen({ matchPairs: matcher(), imageTranscribe: ocr as any });
    expect(row(r, "S2").signals.b!.impossible.length).toBeGreaterThan(0);
    expect((ocr.mock.calls[0] as any[])[0].lookingFor).toBe("John Boyer, death 1900");
    expect(row(r, "S2").verdict).toBe("misattributed");
  });

  it("an image that does not show the tree's value leaves the attachment misattributed", async () => {
    setTree([JOHN_1852(["S1"])], [S1]);
    useRecords([CENSUS()]);
    withImages();
    const ocr = vi.fn(async () => ({ transcription: "x", found: "NOT FOUND" as const }));
    const r = await screen({ matchPairs: matcher({ "I1|p_260900945": 0.1 }), imageTranscribe: ocr as any });
    expect(row(r, "S1").verdict).toBe("misattributed");
    expect(row(r, "S1").signals.e).toEqual({ lookingFor: "John Boyer, birth 1852", fact: "birth year", found: "NOT FOUND" });
  });

  it("checks: leaving a check out removes its signal and its verdict", async () => {
    setTree([JOHN(["S1"])], [S1]);
    useRecords([CENSUS()]);
    const all = await screen({ matchPairs: matcher({ "I1|p_260900945": 0.1 }) });
    expect(row(all, "S1").verdict).toBe("misattributed");
    const without = await screen({ matchPairs: matcher({ "I1|p_260900945": 0.1 }), checks: ["b", "c", "e", "h"] });
    expect(row(without, "S1").verdict).toBe("fine");
    expect(row(without, "S1").signals).not.toHaveProperty("a");
  });

  it("g: a record failing for another tree person it is linked to is flagged", async () => {
    const S3 = { id: "S3", title: "census", url: url("MZGS-1BW") };
    setTree(
      [JOHN(["S1"]), person("I2", "Anna", "Boyer", "Female", ["S3"], [{ type: "Birth", date: "1849", place: "Pennsylvania" }])],
      [S1, S3],
    );
    useRecords([CENSUS()]);
    const r = await screen({ matchPairs: matcher({ "I2|p_260900946": 0.1 }) });
    expect(row(r, "S1").verdict).toBe("misattributed");
    expect(row(r, "S1").signals.g!.failing).toEqual([{ personId: "I2", personaId: "p_260900946", score: 0.1 }]);
    expect(row(r, "S1").reasons).toContainEqual(expect.stringMatching(/^g: I2, also linked to this record, scores 0\.10/));
    const clear = await screen({ matchPairs: matcher() });
    expect(row(clear, "S1").signals.g).toEqual({ checked: [{ personId: "I2", personaId: "p_260900946", score: 0.95 }], failing: [] });
    expect(row(clear, "S1").verdict).toBe("fine");
  });

  it("names FamilySearch ids in the answer, not the tree's own I and S ids", async () => {
    const A = { id: "A1B2-SRC", title: "census", url: url("MZGS-1B7") };
    const B = { id: "C3D4-SRC", title: "census", url: url("MZGS-1BW") };
    setTree(
      [person("KWJ1-AAA", "John", "Boyer", "Male", ["A1B2-SRC"], [{ type: "Birth", date: "1845", place: "Pennsylvania" }]),
        person("KWJ2-BBB", "Anna", "Boyer", "Female", ["C3D4-SRC"], [{ type: "Birth", date: "1849", place: "Pennsylvania" }])],
      [A, B],
    );
    useRecords([CENSUS()]);
    const r = await screen({ matchPairs: matcher({ "I2|p_260900946": 0.1 }) }, "KWJ1-AAA");
    expect(r.personId).toBe("KWJ1-AAA");
    expect(r.attachments.map((a) => a.sourceId)).toEqual(["A1B2-SRC"]);
    expect(row(r, "A1B2-SRC").signals.g!.failing).toEqual([{ personId: "KWJ2-BBB", personaId: "p_260900946", score: 0.1 }]);
    expect(row(r, "A1B2-SRC").reasons).toContainEqual(expect.stringMatching(/^g: KWJ2-BBB, also linked/));
    expect(JSON.stringify(r)).not.toMatch(/\b[IS]\d+\b/);
  });

  it("c: a record that calls the tree's mother the subject's wife is misattributed", async () => {
    const C1 = { id: "S1", title: "1880", url: url("MNH8-SHT") };
    const C2 = { id: "S2", title: "1880", url: url("MNH8-SHY") };
    setTree(
      [
        person("I1", "Charles", "Miller", "Male", ["S1"], [{ type: "Birth", date: "1832", place: "France" }]),
        person("I2", "Theresa", "Miller", "Female", ["S2"], [{ type: "Birth", date: "1805", place: "Germany" }]),
      ],
      [C1, C2],
      [{ type: "ParentChild", parent: "I2", child: "I1" }],
    );
    useRecords([CENSUS_1880()]);
    const r = await screen({ matchPairs: matcher() });
    expect(row(r, "S1").verdict).toBe("misattributed");
    expect(row(r, "S1").signals.b).toEqual({ impossible: [], implausible: [] });
    expect(row(r, "S1").reasons).toEqual([expect.stringMatching(/^c: the record states I2 is spouse of I1/)]);
  });

  it("c: a stated 'son' or 'Son', read as a child, matches the tree's ParentChild edge, so it is no disagreement", async () => {
    for (const word of ["son", "Son"]) {
      const C1 = { id: "S1", title: "1880", url: url("MNH8-SHT") };
      const C2 = { id: "S2", title: "1880", url: url("MNH8-SHY") };
      setTree(
        [
          person("I1", "Charles", "Miller", "Male", ["S1"], [{ type: "Birth", date: "1832", place: "France" }]),
          person("I2", "Theresa", "Miller", "Female", ["S2"], [{ type: "Birth", date: "1860", place: "Germany" }]),
        ],
        [C1, C2],
        [{ type: "ParentChild", parent: "I1", child: "I2" }],
      );
      const el = CENSUS_1880();
      el.indexFields.p_395579067.relationshipToHead = word;
      useRecords([el]);
      const stated = extractRecord({ recordId: el.recordId, gedcomx: el.gedcomx, indexFields: el.indexFields }, { logEntryId: "", questionIds: [] });
      expect(stated.assertions.some((a) => a.fact_type === "relationship" && a.record_persona_id === "p_395579067" && a.structured_value?.relationship_type === "child")).toBe(true);
      const r = await screen({ matchPairs: matcher() });
      expect(row(r, "S1").signals.c!.disagreements).toEqual([]);
      expect(row(r, "S1").verdict, JSON.stringify(row(r, "S1"))).toBe("fine");
    }
  });

  it("KW8N-2TB: a census that states no relationship gives no role, so a 'Household of' title flags nothing", async () => {
    // Blanche (2) is indexed first with no relationship to head; the title names her household.
    const el = structuredClone(CENSUS());
    const [first] = el.gedcomx.persons;
    Object.assign(first.names[0], { given: "Blanche", surname: "Gibson" });
    first.gender = "Female";
    for (const f of first.facts) if (f.type === "Birth") Object.assign(f, { date: "1917", standard_date: "1917", place: "Colorado" });
    for (const f of first.facts) if (f.type === "Census") Object.assign(f, { date: "1920", standard_date: "1920" });
    const { relationshipToHead: _none, ...firstFields } = el.indexFields[first.id];
    el.indexFields[first.id] = { ...firstFields, age: "2 years" };
    el.gedcomx.sources[0].title = "Household of Blanche Gibson";
    setTree(
      [
        person("I1", "Blanche", "Gibson", "Female", ["S1"], [{ type: "Birth", date: "1918", place: "Colorado" }]),
        person("I2", "Sam", "Gibson", "Male", []),
      ],
      [S1],
      [{ type: "ParentChild", parent: "I2", child: "I1" }],
    );
    useRecords([el]);
    const stated = extractRecord({ recordId: el.recordId, gedcomx: el.gedcomx, indexFields: el.indexFields }, { logEntryId: "", questionIds: [] });
    expect(stated.assertions.some((a) => a.fact_type === "relationship")).toBe(false);
    const r = await screen({ matchPairs: matcher() });
    expect(row(r, "S1").verdict).toBe("fine");
    expect(row(r, "S1").signals.c!.disagreements).toEqual([]);
  });

  describe("not scored", () => {
    it("unindexed: an attachment that is not a 1:1 record", async () => {
      const IMG = { id: "S9", title: "image", url: "https://familysearch.org/ark:/61903/3:1:33SQ-GRZ6-P95" };
      setTree([JOHN(["S1", "S9"])], [S1, IMG]);
      useRecords([CENSUS()]);
      const r = await screen({ matchPairs: matcher() });
      expect(row(r, "S9")).toMatchObject({ verdict: "not_scored", recordId: null });
      expect(row(r, "S9").reasons[0]).toMatch(/^unindexed:/);
      expect(r.counts).toEqual({ fine: 1, not_scored: 1 });
    });

    it("unreadable: a record FamilySearch would not return", async () => {
      setTree([JOHN(["S1", "S2"])], [S1, S2]);
      useRecords([CENSUS()]);
      const r = await screen({ matchPairs: matcher() });
      expect(row(r, "S2").reasons[0]).toMatch(/^unreadable: the record could not be read from FamilySearch/);
      expect(row(r, "S1").verdict).toBe("fine");
    });

    it("reused_hint_no_persona: the record was read but no persona carries the attachment's ARK", async () => {
      const HINT = { id: "S5", title: "hint", url: url("ZZZZ-ZZZ") };
      setTree([JOHN(["S1", "S5"])], [S1, HINT]);
      useRecords([CENSUS(), { ...element("census-1850-no-relationship-column"), recordId: "ZZZZ-ZZZ" }]);
      const r = await screen({ matchPairs: matcher() });
      expect(row(r, "S5").reasons[0]).toMatch(/^reused_hint_no_persona:/);
    });

    it("ambiguous_party: a relationship-level source whose other party has no known gender", async () => {
      const C1 = { id: "S1", title: "1880", url: url("MNH8-SHT") };
      const W = { id: "S4", title: "1880", url: url("MNH8-SHY") };
      setTree(
        [person("I1", "Charles", "Miller", "Male", ["S1"], [{ type: "Birth", date: "1832", place: "France" }]), person("I2", "Theresa", "Miller", "Unknown", [])],
        [C1, W],
        [{ type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S4" }] }],
      );
      useRecords([CENSUS_1880()]);
      const r = await screen({ matchPairs: matcher() });
      expect(row(r, "S4")).toMatchObject({ level: "relationship", verdict: "not_scored" });
      expect(row(r, "S4").reasons[0]).toMatch(/^ambiguous_party: the persona of party I2 \(no_gender\)/);
    });

    it("ambiguous_party: the person's own refs cite two personas of one record", async () => {
      const S3 = { id: "S3", title: "census", url: url("MZGS-1BW") };
      setTree([JOHN(["S1", "S3"])], [S1, S3]);
      useRecords([CENSUS()]);
      const r = await screen({ matchPairs: matcher() });
      for (const sid of ["S1", "S3"]) {
        expect(row(r, sid).verdict).toBe("not_scored");
        expect(row(r, sid).reasons[0]).toMatch(/^ambiguous_party: the person's own attachments cite more than one persona/);
      }
    });
  });

  it("the person's own attachment links to the person even when another tree person also cites it", async () => {
    setTree([JOHN(["S1"]), person("I3", "John", "Boyer", "Male", ["S1"])], [S1]);
    useRecords([CENSUS()]);
    const r = await screen({ matchPairs: matcher({ "I1|p_260900945": 0.2 }) });
    expect(row(r, "S1").verdict).toBe("misattributed");
    expect(row(r, "S1").personaId).toBe("p_260900945");
  });

  describe("the family read", () => {
    it("a family read past its deadline fails the call, naming the person", async () => {
      setTree([JOHN(["S1"])], [S1]);
      const t0 = Date.now();
      const r: any = await sourceScreenTool({ personId: "I1" }, LOCAL, {
        readPerson: vi.fn(() => new Promise<any>(() => {})) as any,
        readRecord,
        personReadDeadlineMs: 200,
      });
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(r).toEqual({ ok: false, errors: ["FamilySearch did not return I1 in time; try again."] });
    });

    it("a FamilySearch failure is a fault a connector keeps as an error; a missing person is a refusal", async () => {
      const wrap = (r: unknown) => connectorToolResult(writerToolResult(r as OkFalseResult)) as any;
      const outage: any = await sourceScreenTool({ personId: "I1" }, LOCAL, {
        readPerson: vi.fn(async () => { throw new Error("FamilySearch tree API error: 503"); }) as any,
        readRecord,
      });
      expect(outage).toEqual({ ok: false, errors: ["FamilySearch tree API error: 503"] });
      expect(wrap(outage).isError).toBe(true);
      expect(wrap(outage).refused).toBeUndefined();
      const gone: any = await sourceScreenTool({ personId: "I1" }, LOCAL, {
        readPerson: vi.fn(async () => { throw new RoutineAnswer("Person I1 was not found."); }) as any,
        readRecord,
      });
      expect(JSON.stringify(wrap(gone))).toMatch(/refused/);
    });

    it("a living person is refused", async () => {
      const r: any = await sourceScreenTool({ personId: "LIVE-001" }, LOCAL, {
        readPerson: vi.fn(async () => ({ result: { persons: [{ id: "LIVE-001", living: true }], relationships: [], sources: [] }, resolvedId: "LIVE-001", memoryKinds: {} })) as any,
        readRecord,
      });
      expect(r.ok).toBe(false);
      expect(r.errors[0]).toMatch(/living person/);
    });

    it("a merged person is screened under the surviving id", async () => {
      setTree([JOHN(["S1"])], [S1]);
      useRecords([CENSUS()]);
      const r = await screen({
        matchPairs: matcher(),
        readPerson: vi.fn(async () => ({ result: structuredClone(family), resolvedId: "I1", memoryKinds: {}, relativeSourcesSkipped: [] })) as any,
      }, "OLD1-PID");
      expect(r.personId).toBe("I1");
      expect(row(r, "S1").verdict).toBe("fine");
    });

    it("what the family read skipped is named in notes", async () => {
      setTree([JOHN(["S1"])], [S1]);
      useRecords([CENSUS()]);
      const r = await screen({
        matchPairs: matcher(),
        readPerson: vi.fn(async (pid: string) => ({
          result: { ...structuredClone(family), notes: ["2 of 5 source descriptions cited by relationships could not be read, so those sources are missing from this response's relationships."] },
          resolvedId: pid, memoryKinds: {}, relativeSourcesSkipped: ["KAAA-111"],
        })) as any,
      });
      expect(r.notes).toEqual([
        "The sources of 1 relative (KAAA-111) were not read in time, so check g and the persona links could not use them.",
        "2 of 5 source descriptions cited by relationships could not be read, so those sources are missing from this screen. Those attachments are not screened.",
      ]);
    });
  });

  describe("time budget", () => {
    it("a record read unfinished at its deadline is not_scored: budget, and the call returns", async () => {
      setTree([JOHN(["S1", "S2"])], [S1, S2]);
      useRecords([CENSUS(), DEATH_OK()]);
      const hangOnDeath = vi.fn((id: string) => (arkToBareId(id) === "DDDD-111" ? new Promise<LiveRecord>(() => {}) : readRecord(id)));
      const t0 = Date.now();
      const r = await screen({ matchPairs: matcher(), readRecord: hangOnDeath, recordReadDeadlineMs: 200 });
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(row(r, "S2")).toMatchObject({ verdict: "not_scored", reasons: ["budget: the record was not read from FamilySearch in time."] });
      expect(row(r, "S1").verdict).toBe("fine");
    });

    it("an image read unfinished at the deadline is not_run: budget, and the call returns", async () => {
      setTree([JOHN_1852(["S1"])], [S1]);
      useRecords([CENSUS()]);
      withImages();
      const slow = vi.fn(() => new Promise<any>(() => {}));
      const t0 = Date.now();
      const r = await screen({ matchPairs: matcher({ "I1|p_260900945": 0.1 }), imageTranscribe: slow as any, deadlineMs: 300 });
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(row(r, "S1").signals.e).toEqual({ not_run: "budget" });
      expect(row(r, "S1").verdict).toBe("misattributed");
      const budgetMs = (slow.mock.calls[0] as any[])[2].budgetMs;
      expect(budgetMs).toBeGreaterThan(0);
      expect(budgetMs).toBeLessThanOrEqual(300);
    });

    it("a matcher unfinished at its deadline leaves a and c not_run: budget, and the call returns", async () => {
      const C1 = { id: "S1", title: "1880", url: url("MNH8-SHT") };
      const W = { id: "S4", title: "1880", url: url("MNH8-SHY") };
      setTree(
        [person("I1", "Charles", "Miller", "Male", ["S1"], [{ type: "Birth", date: "1832", place: "France" }]), person("I2", "Theresa", "Miller", "Female", [])],
        [C1, W],
        [{ type: "Couple", person1: "I1", person2: "I2", sources: [{ ref: "S4" }] }],
      );
      useRecords([CENSUS_1880()]);
      const hang = vi.fn(() => new Promise<any>(() => {}));
      const t0 = Date.now();
      const r = await screen({ matchPairs: hang as any, matcherDeadlineMs: 200 });
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(row(r, "S1").signals.a).toEqual({ not_run: "budget" });
      expect(row(r, "S1")).toMatchObject({ verdict: "not_scored", reasons: ["budget: the matcher did not finish in time, so the record was not scored against the person."] });
      expect(row(r, "S4").level).toBe("relationship");
      expect(row(r, "S4").signals.c!.parties).toEqual([{ personId: "I2", personaId: expect.any(String), score: null, not_run: "budget" }]);
    });

    it("a matcher unfinished at its deadline leaves g's pairs not_run: budget", async () => {
      const S3 = { id: "S3", title: "census", url: url("MZGS-1BW") };
      setTree(
        [JOHN(["S1"]), person("I2", "Anna", "Boyer", "Female", ["S3"], [{ type: "Birth", date: "1849", place: "Pennsylvania" }])],
        [S1, S3],
      );
      useRecords([CENSUS()]);
      const hang = vi.fn(() => new Promise<any>(() => {}));
      const r = await screen({ matchPairs: hang as any, matcherDeadlineMs: 200 });
      expect(row(r, "S1").signals.g).toEqual({ checked: [{ personId: "I2", personaId: "p_260900946", score: null, not_run: "budget" }], failing: [] });
    });

    it("image reads run two at a time", async () => {
      const bares = ["DDDD-111", "DDDD-222", "DDDD-333", "DDDD-444"];
      const srcs = bares.map((b, i) => ({ id: `S${i + 1}`, title: "death", url: url(b) }));
      setTree([JOHN_1852(srcs.map((x) => x.id))], srcs);
      useRecords(bares.map((b) => deathOf(b, "John", "Boyer", { date: "1845", place: "Pennsylvania" })));
      withImages();
      let inFlight = 0, most = 0;
      const ocr = vi.fn(async () => {
        most = Math.max(most, ++inFlight);
        await new Promise((res) => setTimeout(res, 20));
        inFlight--;
        return { transcription: "x", found: "NOT FOUND" as const };
      });
      await screen({ matchPairs: matcher(Object.fromEntries(bares.map((b) => [`I1|p_${b}`, 0.1]))), imageTranscribe: ocr as any });
      expect(ocr).toHaveBeenCalledTimes(4);
      expect(most).toBe(2);
    });

    it("a transcription slot refused is not_run with the slot reason", async () => {
      setTree([JOHN_1852(["S1", "S2"])], [S1, S2]);
      useRecords([CENSUS(), DEATH_OK()]);
      withImages();
      configureTranscriptionCap({ max: 1 });
      const ocr = vi.fn((_i: any) => withTranscriptionSlot(async () => {
        await new Promise((r) => setTimeout(r, 50));
        return { transcription: "x", found: "NOT FOUND" as const };
      }));
      const r = await screen({ matchPairs: matcher({ "I1|p_260900945": 0.1, "I1|p_DDDD-111": 0.1 }), imageTranscribe: ocr as any });
      const es = r.attachments.map((a) => a.signals.e as any);
      expect(es.filter((e) => e.found === "NOT FOUND")).toHaveLength(1);
      expect(es.filter((e) => /^slot_limit:/.test(e.not_run ?? ""))).toHaveLength(1);
    });

    it("no OpenRouter key: e is not_run with the key error and the verdict stands", async () => {
      setTree([JOHN_1852(["S1"])], [S1]);
      useRecords([CENSUS()]);
      withImages();
      const ocr = vi.fn(async () => { throw new Error("No OpenRouter API key is configured."); });
      const r = await screen({ matchPairs: matcher({ "I1|p_260900945": 0.1 }), imageTranscribe: ocr as any });
      expect(row(r, "S1").signals.e).toEqual({ not_run: "error: No OpenRouter API key is configured." });
      expect(row(r, "S1").verdict).toBe("misattributed");
    });
  });
});

describe("flaggedForImage", () => {
  it("an implausible b warning alone flags the image read; a grey-band score alone does not", () => {
    expect(flaggedForImage([], ["b: born when the mother was 8"])).toBe(true);
    expect(flaggedForImage(["b: died before born"], [])).toBe(true);
    expect(flaggedForImage(["a: leave-one-out score 0.10 is below 0.5."], [])).toBe(true);
    expect(flaggedForImage(["c: party I2 scores 0.10"], [])).toBe(true);
    expect(flaggedForImage(["g: I2, also linked to this record, scores 0.10 against persona p_1."], [])).toBe(true);
    expect(flaggedForImage([], [], ["S2"])).toBe(true);
    expect(flaggedForImage([], ["a: leave-one-out score 0.60 is in the grey band."])).toBe(false);
    expect(flaggedForImage([], [], [])).toBe(false);
  });
});
