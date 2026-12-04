/**
 * source_screen: one verdict per attachment, read off the project person mode
 * built. The cases that build a project through `extraction_append({ personId })`
 * went with that tool (issue #4995 restores them); what stays needs no extraction.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";

vi.mock("../../src/utils/place-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/place-resolver.js")>();
  return { ...actual, resolveStandardPlace: vi.fn(async () => null) };
});

import { sourceScreenTool, flaggedForImage } from "../../src/tools/source-screen.js";
import { LOCAL } from "../../src/auth/principal.js";
import { NO_PROJECT_REFUSAL } from "../../src/utils/project-io.js";
import { writeProjectFile } from "../helpers/project-files.js";

const url = (bare: string) => `https://familysearch.org/ark:/61903/1:1:${bare}`;
const PROJECT = {
  project: { id: "rp_001", objective: "Test", status: "active", created: "2026-01-01", updated: "2026-01-01" },
  questions: [], plans: [], log: [], sources: [], assertions: [], person_evidence: [],
  conflicts: [], hypotheses: [], timelines: [], proof_summaries: [], evaluations: [],
};

/** The import's shape: facts and names cite no source; the attachments hang on the person. */
const person = (id: string, given: string, surname: string, gender: string, refs: string[], facts: any[] = []) => ({
  id, gender,
  names: [{ id: `${id}-N1`, given, surname }],
  facts: facts.map((f, i) => ({ id: `${id}-F${i + 1}`, ...f })),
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
  let dir: string;
  const writeTree = (persons: any[], sources: any[], relationships: any[] = []) =>
    writeProjectFile(join(dir, "tree.gedcomx.json"), JSON.stringify({ persons, relationships, sources }));

  const S1 = { id: "S1", title: "United States Census, 1870", url: url("MZGS-1B7") };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "source-screen-test-"));
    await writeFile(join(dir, "research.json"), JSON.stringify(PROJECT), "utf8");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses, naming the call, when person mode has not run", async () => {
    await writeTree([JOHN(["S1"])], [S1]);
    const r: any = await sourceScreenTool({ projectPath: dir, personId: "I1" }, LOCAL, { matchPairs: matcher() });
    expect(r.ok).toBe(false);
    expect(r.errors[0]).toMatch(/extraction_append\(\{ projectPath, personId: "I1" \}\)/);
  });

  it("refuses outside a project, with the start-a-project rule", async () => {
    const empty = await mkdtemp(join(tmpdir(), "source-screen-empty-"));
    try {
      const r: any = await sourceScreenTool({ projectPath: empty, personId: "I1" }, LOCAL);
      expect(r.ok).toBe(false);
      expect(r.errors[0]).toBe(NO_PROJECT_REFUSAL);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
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
