import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { single } from "../helpers/narrow.js";
import { mkdtemp, writeFile, readFile, rm, access } from "fs/promises";
import { join } from "path";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { tmpdir } from "os";
import { addMissingTableRule, dropLeakedJsonTail, familySearchCollectionIdOf, researchLogAppend, unescapeJsonNotes } from "../../src/tools/research-log-append.js";
import { markFsRefusal } from "../../src/utils/fs-budget.js";
import type { CollectionCounts } from "../../src/types/collection.js";
import { stageSearchResults, STAGING_SUBDIR } from "../../src/utils/results-staging.js";
import { setProjectStore, type ProjectStore } from "../../src/store/project-store.js";
import { backingStore } from "../helpers/store-backend.js";
import { validateProject } from "../../src/validation/validator.js";
import { writeProjectFile } from "../helpers/project-files.js";

function baseResearch(log: any[] = []) {
  return {
    project: { id: "rp_001", objective: "Test", status: "active", created: "2026-01-01", updated: "2026-01-01" },
    questions: [],
    plans: [],
    log,
    sources: [],
    assertions: [],
    person_evidence: [],
    conflicts: [],
    hypotheses: [],
    timelines: [],
    proof_summaries: [],
    evaluations: [],
  };
}
const minimalTree = { persons: [], relationships: [], sources: [] };

function logEntry(n: number) {
  return {
    id: `log_${String(n).padStart(3, "0")}`,
    plan_item_id: null,
    performed: "2026-01-01T00:00:00.000Z",
    tool: "record_search",
    query: {},
    outcome: "negative",
    results_examined: 0,
    external_site: null,
    results_ref: null,
  };
}

describe("research_log_append", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-test-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeProject(research: any, tree: any = minimalTree) {
    await writeProjectFile(join(dir, "research.json"), JSON.stringify(research, null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(tree, null, 2));
  }
  const readJson = async (name: string) => JSON.parse(await readFile(join(dir, name), "utf-8"));
  const exists = async (rel: string) => access(join(dir, rel)).then(() => true, () => false);

  it("defaults `query` from the staged payload when the caller omits it", async () => {
    await writeProject(baseResearch());
    const echoed = { surname: "Stephens", residencePlace: "Shelby, Tennessee, United States" };
    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: { query: echoed, results: [{ recordId: "A" }] },
    });

    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      // no `query` — the staged payload already carries the producing tool's echo
      outcome: "positive",
      resultsExamined: 1,
      planItemId: "pli_001",
      stagedResultsRef: handle!.resultsRef,
    } as any);

    expect(result.ok).toBe(true);
    const research = await readJson("research.json");
    expect(research.log[0].query).toEqual(echoed);
  });

  describe("an omitted `tool` (feedback issue #3069)", () => {
    async function stage() {
      return stageSearchResults({
        projectPath: dir,
        tool: "record_search",
        response: { query: { surname: "Byrne" }, results: [{ recordId: "A" }, { recordId: "B" }] },
      });
    }

    it("is filled from the staged envelope, and the results are kept", async () => {
      await writeProject(baseResearch());
      const handle = await stage();
      const result = await researchLogAppend({
        projectPath: dir,
        outcome: "partial",
        resultsExamined: 2,
        planItemId: "pli_001",
        stagedResultsRef: handle!.resultsRef,
      } as any);

      expect(result.ok).toBe(true);
      const research = await readJson("research.json");
      expect(research.log[0].tool).toBe("record_search");
      expect(research.log[0].results_ref).toBe("results/log_001.json");
      expect((await validateProject(dir)).valid).toBe(true);
    });

    it("is filled per op in a batch", async () => {
      await writeProject(baseResearch());
      const handle = await stage();
      const result = await researchLogAppend({
        projectPath: dir,
        ops: [{ outcome: "partial", resultsExamined: 2, planItemId: null, stagedResultsRef: handle!.resultsRef }],
      } as any);

      expect(result.ok).toBe(true);
      expect((await readJson("research.json")).log[0].tool).toBe("record_search");
    });

    it("is refused with every missing field named at once when nothing records it", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({ projectPath: dir, outcome: "partial", planItemId: "pli_001" } as any);

      expect(result.ok).toBe(false);
      const [message] = (result as { errors: string[] }).errors;
      expect(message).toContain("missing required fields `tool`, `resultsExamined`, `query`");
      expect((await readJson("research.json")).log).toEqual([]);
    });

    it("leaves an unreadable staged ref to the staged-ref check", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        outcome: "partial",
        resultsExamined: 0,
        stagedResultsRef: `${STAGING_SUBDIR}/missing.json`,
      } as any);

      expect(result.ok).toBe(false);
      expect((result as { errors: string[] }).errors[0]).toContain("is not in results/.staging/");
    });

    it("leaves an explicit wrong `tool` refused as a mismatch", async () => {
      await writeProject(baseResearch());
      const handle = await stage();
      const result = await researchLogAppend({
        projectPath: dir,
        tool: "fulltext_search",
        outcome: "partial",
        resultsExamined: 2,
        stagedResultsRef: handle!.resultsRef,
      } as any);

      expect(result.ok).toBe(false);
      expect((result as { errors: string[] }).errors[0]).toContain(
        "staged file tool 'record_search' does not match log entry tool 'fulltext_search'",
      );
    });
  });

  describe("counts and outcome from a staged record_search (issue #3547)", () => {
    async function stage(tool = "record_search") {
      return stageSearchResults({
        projectPath: dir,
        tool,
        response: { query: { surname: "Byrne" }, totalMatches: 412, results: [{ recordId: "A" }, { recordId: "B" }] },
      });
    }

    it("fills outcome, resultsExamined and resultsAvailable when only the ref is sent", async () => {
      await writeProject(baseResearch());
      const handle = await stage();
      const result = await researchLogAppend({
        projectPath: dir,
        planItemId: "pli_001",
        stagedResultsRef: handle!.resultsRef,
      } as any);

      expect(result.ok).toBe(true);
      const [entry] = (await readJson("research.json")).log;
      expect(entry.outcome).toBe("positive");
      expect(entry.results_examined).toBe(2);
      expect(entry.results_available).toBe(412);
      expect(entry.query).toEqual({ surname: "Byrne" });
      expect((await validateProject(dir)).valid).toBe(true);
    });

    // A place expansion with a named subject stages the whole merged pool for
    // ranking and shows one page; what was examined is the page (issue #4067).
    it("fills resultsExamined from the staged `returned`, not the pool's row count", async () => {
      await writeProject(baseResearch());
      const handle = await stageSearchResults({
        projectPath: dir,
        tool: "record_search",
        response: { query: { surname: "Byrne" }, totalMatches: 412, returned: 1, results: [{ recordId: "A" }, { recordId: "B" }, { recordId: "C" }] },
      });
      const result = await researchLogAppend({ projectPath: dir, planItemId: "pli_001", stagedResultsRef: handle!.resultsRef } as any);

      expect(result.ok).toBe(true);
      expect((await readJson("research.json")).log[0].results_examined).toBe(1);
    });

    it("fills them per op in a batch", async () => {
      await writeProject(baseResearch());
      const handle = await stage();
      const result = await researchLogAppend({
        projectPath: dir,
        ops: [{ planItemId: null, stagedResultsRef: handle!.resultsRef }],
      } as any);

      expect(result.ok).toBe(true);
      const [entry] = (await readJson("research.json")).log;
      expect([entry.outcome, entry.results_examined, entry.results_available]).toEqual(["positive", 2, 412]);
    });

    it("keeps the caller's partial outcome and a lower resultsExamined", async () => {
      await writeProject(baseResearch());
      const handle = await stage();
      const result = await researchLogAppend({
        projectPath: dir,
        outcome: "partial",
        resultsExamined: 1,
        resultsAvailable: 7,
        stagedResultsRef: handle!.resultsRef,
      } as any);

      expect(result.ok).toBe(true);
      const [entry] = (await readJson("research.json")).log;
      expect([entry.outcome, entry.results_examined, entry.results_available]).toEqual(["partial", 1, 7]);
    });

    it("leaves a staged ref from another tool to the caller", async () => {
      await writeProject(baseResearch());
      const handle = await stage("fulltext_search");
      const result = await researchLogAppend({ projectPath: dir, stagedResultsRef: handle!.resultsRef } as any);

      expect(result.ok).toBe(false);
      expect((result as { errors: string[] }).errors[0]).toContain("missing required fields `outcome`, `resultsExamined`");
    });

    it("still requires outcome and query for a nil search with no ref", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({ projectPath: dir, tool: "record_search", resultsExamined: 0 } as any);

      expect(result.ok).toBe(false);
      expect((result as { errors: string[] }).errors[0]).toContain("missing required fields `outcome`, `query`");
    });

    it("records the staged ref on the log entry, not the sidecar", async () => {
      await writeProject(baseResearch());
      const handle = await stage();
      await researchLogAppend({ projectPath: dir, stagedResultsRef: handle!.resultsRef } as any);
      expect((await readJson("research.json")).log[0].staged_ref).toBe(handle!.resultsRef);
      expect((await readJson("results/log_001.json")).staged_ref).toBeUndefined();
      expect((await validateProject(dir)).valid).toBe(true);
    });

    it("keeps the refusal for an entry logged before staged_ref existed", async () => {
      await writeProject(baseResearch());
      const handle = await stage();
      await researchLogAppend({ projectPath: dir, stagedResultsRef: handle!.resultsRef } as any);
      const research = await readJson("research.json");
      delete research.log[0].staged_ref;
      await writeProjectFile(join(dir, "research.json"), JSON.stringify(research, null, 2));

      const again = await researchLogAppend({ projectPath: dir, stagedResultsRef: handle!.resultsRef } as any);
      expect(again.ok).toBe(false);
      expect((again as { errors: string[] }).errors[0]).toContain("is not in results/.staging/");
    });

    it("answers a re-sent, already-logged ref with the existing entry and writes nothing", async () => {
      await writeProject(baseResearch());
      const handle = await stage();
      await researchLogAppend({ projectPath: dir, stagedResultsRef: handle!.resultsRef } as any);
      const before = await readFile(join(dir, "research.json"), "utf-8");

      const again = await researchLogAppend({ projectPath: dir, stagedResultsRef: handle!.resultsRef } as any);

      expect(again.ok).toBe(true);
      expect((again as any).logId).toBe("log_001");
      expect((again as any).alreadyLogged).toBe(true);
      expect((again as any).validation.warnings.join(" ")).toContain("already logged as log_001");
      expect(await readFile(join(dir, "research.json"), "utf-8")).toBe(before);
    });

    it("logs the rest of a batch and returns the existing id for an already-logged op", async () => {
      await writeProject(baseResearch());
      const first = await stage();
      await researchLogAppend({ projectPath: dir, stagedResultsRef: first!.resultsRef } as any);
      const second = await stage();

      const result = await researchLogAppend({
        projectPath: dir,
        ops: [{ stagedResultsRef: first!.resultsRef }, { stagedResultsRef: second!.resultsRef }],
      } as any);

      expect(result.ok).toBe(true);
      expect((result as any).results.map((r: any) => [r.logId, r.alreadyLogged ?? false])).toEqual([
        ["log_001", true],
        ["log_002", false],
      ]);
      expect((await readJson("research.json")).log).toHaveLength(2);
    });

    it("refuses a re-send that names a different plan item or outcome, naming the entry", async () => {
      await writeProject(baseResearch());
      const handle = await stage();
      await researchLogAppend({ projectPath: dir, planItemId: "pli_001", stagedResultsRef: handle!.resultsRef } as any);
      const before = await readFile(join(dir, "research.json"), "utf-8");

      const again = await researchLogAppend({
        projectPath: dir,
        planItemId: "pli_004",
        outcome: "partial",
        stagedResultsRef: handle!.resultsRef,
      } as any);

      expect(again.ok).toBe(false);
      const [message] = (again as { errors: string[] }).errors;
      expect(message).toContain("already logged as log_001");
      expect(message).toContain("planItemId 'pli_004'");
      expect(message).toContain("outcome 'partial'");
      expect(await readFile(join(dir, "research.json"), "utf-8")).toBe(before);
    });

    it("reports a dead ref as the staged-ref error even when tool is sent and the counts are omitted", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        tool: "record_search",
        notes: "re-log after compaction",
        stagedResultsRef: `${STAGING_SUBDIR}/pruned.json`,
      } as any);

      expect(result.ok).toBe(false);
      const [message] = (result as { errors: string[] }).errors;
      expect(message).toContain("is not in results/.staging/");
      expect(message).not.toContain("missing required");
    });

    it("still refuses a ref that was never logged", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        stagedResultsRef: `${STAGING_SUBDIR}/never-staged.json`,
        outcome: "positive",
        resultsExamined: 1,
        tool: "record_search",
      } as any);
      expect(result.ok).toBe(false);
      expect((result as { errors: string[] }).errors[0]).toContain("is not in results/.staging/");
    });

    it("refuses a batch naming every bad op, not just the first", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        ops: [
          { tool: "record_search", resultsExamined: 0, query: { surname: "A" } },
          { tool: "record_search", outcome: "negative", query: { surname: "B" } },
        ],
      } as any);
      expect(result.ok).toBe(false);
      const errors = (result as { errors: string[] }).errors;
      expect(errors).toHaveLength(2);
      expect(errors[0]).toMatch(/^ops\[0\]: .*`outcome`/);
      expect(errors[1]).toMatch(/^ops\[1\]: .*`resultsExamined`/);
      expect((await readJson("research.json")).log).toEqual([]);
    });

    it("advertises no required op field the staged ref can fill", async () => {
      const { researchLogAppendSchema } = await import("../../src/tools/research-log-append.js");
      const ops = (researchLogAppendSchema as any).inputSchema.properties.ops;
      expect(ops.items.required ?? []).not.toContain("outcome");
      expect(ops.items.required ?? []).not.toContain("resultsExamined");
    });
  });

  it("finalizes a staged image_transcribe transcription — a one-element results[] — into the sidecar (#2048)", async () => {
    // The acquisition producers stage through the search channel unchanged: one
    // element, `returned_count` recomputed to 1, the staged file consumed, and the
    // log entry's `query` filled from the envelope (no re-serialization by the model).
    await writeProject(baseResearch());
    const element = {
      id: "capture:obit",
      source: { file: "uploads/obit.jpg" },
      content_type: "image/jpeg",
      size_bytes: 46767,
      model: "google/gemini-3.7-flash",
      transcription: "Obituary of David Albert Mays, b. 1851",
      found: "FOUND",
    };
    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "image_transcribe",
      response: { query: { file: "uploads/obit.jpg", lookingFor: "Mays" }, results: [element] },
    });
    expect(handle).not.toBeNull();

    const result = await researchLogAppend({
      projectPath: dir,
      tool: "image_transcribe",
      outcome: "positive",
      resultsExamined: 1,
      planItemId: "pli_001",
      stagedResultsRef: handle!.resultsRef,
    } as any);

    expect(result.ok).toBe(true);
    if (!result.ok || !("logId" in result)) throw new Error("expected a single-op success");
    expect(result.returnedCount).toBe(1);
    const research = await readJson("research.json");
    expect(research.log[0].tool).toBe("image_transcribe");
    expect(research.log[0].results_ref).toBe(`results/${result.logId}.json`);
    expect(research.log[0].query).toEqual({ file: "uploads/obit.jpg", lookingFor: "Mays" });
    const sidecar = await readJson(`results/${result.logId}.json`);
    expect(sidecar.tool).toBe("image_transcribe");
    expect(sidecar.returned_count).toBe(1);
    expect(sidecar.payload.results).toEqual([element]);
    expect(await exists(handle!.resultsRef)).toBe(false); // consumed
  });

  describe("a historical_context overview that read wiki pages and lists no sources", () => {
    const overview = (notes: string | null | undefined, extra: Record<string, unknown> = {}) => ({
      tool: "historical_context",
      query: { topic: "Irish migration", places: ["Schuylkill, Pennsylvania"] },
      outcome: "positive",
      resultsExamined: 2,
      planItemId: null,
      notes,
      ...extra,
    });
    const wikiLookup = {
      tool: "wiki_search",
      query: { query: "Irish immigration Pennsylvania" },
      outcome: "positive",
      resultsExamined: 1,
      planItemId: null,
      notes: null,
    };
    const placeLookup = {
      tool: "place_search",
      query: { placeName: "Schuylkill County, Pennsylvania" },
      outcome: "positive",
      resultsExamined: 1,
      planItemId: null,
      notes: null,
    };
    const errorsOf = (result: Awaited<ReturnType<typeof researchLogAppend>>) =>
      result.ok ? [] : result.errors;
    const list = "- [United States Emigration and Immigration](https://www.familysearch.org/en/wiki/United_States_Emigration_and_Immigration)";
    const withList = (heading: string) =>
      ["The Famine drove emigration.", heading, list, "### Search implications", "none"].join("\n\n");
    // The agent's own required closing paragraph: it says "sources consulted" with no list behind it.
    const summaryOnly =
      "The Famine drove emigration.\n\n### Search implications\n\nnone\n\n---\n\nThe sources consulted show that Irish families reached Philadelphia.";

    it("refuses an overview that read a wiki page and has no Sources consulted list", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        ops: [wikiLookup as any, overview("The Famine drove emigration. Search implications: none.") as any],
      });
      expect(result.ok).toBe(false);
      expect(errorsOf(result)[0]).toMatch(/no "Sources consulted" list/);
      expect((await readJson("research.json")).log).toEqual([]);
    });

    it("refuses it when only the summary paragraph says 'The sources consulted show'", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({ projectPath: dir, ops: [wikiLookup as any, overview(summaryOnly) as any] });
      expect(result.ok).toBe(false);
      expect(errorsOf(result)[0]).toMatch(/no "Sources consulted" list/);
    });

    it.each([null, undefined, ""])("refuses it when notes is %p", async (notes) => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({ projectPath: dir, ops: [wikiLookup as any, overview(notes) as any] });
      expect(result.ok).toBe(false);
    });

    it.each(["### Sources consulted", "## SOURCES  consulted", "**Sources consulted**", "Sources consulted:"])(
      "accepts the list under %p",
      async (heading) => {
        await writeProject(baseResearch());
        const result = await researchLogAppend({ projectPath: dir, ops: [wikiLookup as any, overview(withList(heading)) as any] });
        expect(result.ok, JSON.stringify(errorsOf(result))).toBe(true);
      },
    );

    it("accepts a list followed by the summary paragraph", async () => {
      await writeProject(baseResearch());
      const notes = withList("### Sources consulted") + "\n\n---\n\nThe sources consulted show that Irish families reached Philadelphia.";
      const result = await researchLogAppend({ projectPath: dir, ops: [wikiLookup as any, overview(notes) as any] });
      expect(result.ok).toBe(true);
    });

    it("accepts a place-only overview with no list: no wiki page was read", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        ops: [placeLookup as any, overview("Schuylkill was formed in 1811.") as any],
      });
      expect(result.ok, JSON.stringify(errorsOf(result))).toBe(true);
    });

    it("sees a wiki lookup logged by an earlier call, as the agent logs its lookups first", async () => {
      await writeProject(baseResearch());
      expect((await researchLogAppend({ projectPath: dir, ops: [wikiLookup as any] })).ok).toBe(true);
      const refused = await researchLogAppend({ projectPath: dir, ...overview("The Famine drove emigration.") });
      expect(refused.ok).toBe(false);
      const accepted = await researchLogAppend({ projectPath: dir, ...overview(withList("### Sources consulted")) });
      expect(accepted.ok).toBe(true);
    });

    it("does not count a wiki lookup that came before the previous overview", async () => {
      await writeProject(baseResearch());
      expect((await researchLogAppend({ projectPath: dir, ops: [wikiLookup as any, overview(withList("### Sources consulted")) as any] })).ok).toBe(true);
      const result = await researchLogAppend({ projectPath: dir, ...overview("A later place-only answer.") });
      expect(result.ok, JSON.stringify(errorsOf(result))).toBe(true);
    });

    it("accepts an overview that examined no page, or that is an error entry", async () => {
      await writeProject(baseResearch());
      expect((await researchLogAppend({ projectPath: dir, ops: [wikiLookup as any, overview("No tool result.", { resultsExamined: 0 }) as any] })).ok).toBe(true);
      expect((await researchLogAppend({ projectPath: dir, ops: [wikiLookup as any, overview("lookup failed", { outcome: "error" }) as any] })).ok).toBe(true);
    });
  });

  describe("an image_search browse logged negative after reading nothing (#2182)", () => {
    // The anders-monsen log_007 shape: 615 images listed, every page read refused
    // with 403, and the browse logged `negative`.
    const browse = (over: Record<string, unknown>) => ({
      projectPath: dir,
      tool: "image_search",
      query: { imageGroupNumber: "8679417" },
      outcome: "negative",
      resultsExamined: 0,
      resultsAvailable: 615,
      planItemId: null,
      ...over,
    });

    it("refuses it, naming error and partial, and writes nothing", async () => {
      await writeProject(baseResearch());
      for (const over of [{}, { resultsExamined: "0", resultsAvailable: "615" }, { tool: "mcp__genealogy__image_search" }]) {
        const result = await researchLogAppend(browse(over) as any);
        expect(result.ok, JSON.stringify(over)).toBe(false);
        const message = result.ok ? "" : result.errors[0];
        expect(message).toMatch(/read 0 of the volume's 615 images/);
        expect(message).toMatch(/outcome: "error"/);
        expect(message).toMatch(/outcome: "partial"/);
        expect(message).toMatch(/set `resultsExamined` to the number of pages read/);
      }
      expect((await readJson("research.json")).log).toEqual([]);
    });

    it("accepts the same browse as error or partial, a targeted negative, and an empty volume", async () => {
      await writeProject(baseResearch());
      for (const over of [
        { outcome: "error" },
        { outcome: "partial" },
        { resultsExamined: 20, resultsAvailable: 790 },
        { resultsAvailable: 0 },
        { resultsAvailable: null },
      ]) {
        const result = await researchLogAppend(browse(over) as any);
        expect(result.ok, `${JSON.stringify(over)}: ${JSON.stringify((result as any).errors)}`).toBe(true);
      }
    });
  });

  describe("an image-tool entry with no image call behind it (#4581)", () => {
    // The log_113 shape: the main thread read an uploaded crop itself with `Read`
    // and logged that reading as an image_transcribe call that never happened.
    const unstagedTranscribe = {
      tool: "image_transcribe",
      query: { imageArk: "ark:/61903/3:1:S3HT-6XYZ-123" },
      outcome: "positive",
      resultsExamined: 1,
      planItemId: null,
    };
    const errorsOf = (result: Awaited<ReturnType<typeof researchLogAppend>>) =>
      result.ok ? [] : result.errors;

    it("refuses an image_transcribe entry with no staged ref (the log_113 shape)", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({ projectPath: dir, ...unstagedTranscribe });
      expect(result.ok).toBe(false);
      const [message] = errorsOf(result);
      expect(message).toMatch(/needs the `stagedResultsRef` its call returned/);
      expect(message).toMatch(/tool: "user_provided"/);
      expect(message).toMatch(/staged\.resultsRef/);
      expect(message).not.toMatch(/image_read/);
      expect(message).not.toMatch(/image_search/);
      expect(message).not.toMatch(/Name the tool/);
      expect((await readJson("research.json")).log).toEqual([]);
    });

    it('refuses it when stagedResultsRef is the string "null"', async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({ projectPath: dir, ...unstagedTranscribe, stagedResultsRef: "null" });
      expect(result.ok).toBe(false);
      expect(errorsOf(result)[0]).toMatch(/needs the `stagedResultsRef` its call returned/);
    });

    it("refuses it in a batch before any op is applied, and keeps the sibling's staged file", async () => {
      await writeProject(baseResearch());
      const handle = await stageSearchResults({
        projectPath: dir,
        tool: "record_search",
        response: { query: { surname: "Tyler" }, results: [{ recordId: "A" }] },
      });
      const result = await researchLogAppend({
        projectPath: dir,
        ops: [
          { tool: "record_search", outcome: "positive", resultsExamined: 1, planItemId: null, stagedResultsRef: handle!.resultsRef } as any,
          unstagedTranscribe,
        ],
      });
      expect(result.ok).toBe(false);
      const errors = errorsOf(result);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^ops\[1\]: an `image_transcribe` entry needs/);
      expect((await readJson("research.json")).log).toEqual([]);
      expect(await exists(handle!.resultsRef)).toBe(true);
    });

    // Offer image_search, which is unchecked, only to an entry whose query itself
    // lists or spans two or more distinct pages; a single reading offered it would
    // come back relabelled. One row per case (search-result-staging-spec.md §6.1).
    const BROWSE_CASES: [string, Record<string, unknown>, number, boolean][] = [
      ["a numeric range (a cap-stopped browse)", { imageGroupNumber: "100881427", pagesAttempted: "650-712" }, 0, true],
      ["two image ids", { imageIds: ["007226375_00231", "007226375_00232"] }, 2, true],
      ["a range beside one image id", { imageId: "004516861_00257", imageRange: "00257-00279", subVolume: "_004" }, 23, true],
      ["a list of pages read", { pagesRead: ["004410623_00073", "004410623_00079"] }, 2, true],
      ["a comma list in a group", { imageGroupNumber: "007936749", imagesAttempted: "00001, 00005" }, 4, true],
      ["image ids examined", { imageIdsExamined: ["004410623_00073", "004410623_00079"] }, 2, true],
      ["an images-examined range", { imagesExamined: "00040-00075" }, 36, true],
      ["a comma list with no space", { imagesAttempted: "00001,00005" }, 2, true],
      ["a pages-attempted range", { pagesAttempted: "650-712" }, 0, true],
      ["a range with an en dash", { imageRange: "00257\u201300279" }, 23, true],
      ["a semicolon list with no space", { imagesExamined: "00040;00041" }, 2, true],
      ["a JSON-text list of two", { imageIds: JSON.stringify(["007226375_00231", "007226375_00232"]) }, 2, true],
      ["a whole group with no page named", { imageGroupNumber: "004410623_002_M9CV-5CM" }, 0, false],
      ["a space-separated list", { pagesAttempted: "40 41 42" }, 3, false],
      ["one ARK, however many claimed", { imageArk: "ark:/61903/3:1:S3HT-6XYZ-123" }, 5, false],
      ["an upload with a range beside it", { file: "uploads/crop1.jpg", imagesExamined: "1-2" }, 2, false],
      ["uploads under another key", { files: ["uploads/a.jpg", "uploads/b.jpg"] }, 2, false],
      ["a null list key", { imageArk: "ark:/61903/3:1:S3HT-6XYZ-123", imageIds: null }, 1, false],
      ["one ARK in a group", { imageGroupNumber: "004433380", imageArk: "ark:/61903/3:1:S3HT-6XYZ-123" }, 1, false],
      ["one image id in a group", { imageGroupNumber: "004433380", imageId: "004433380_00033" }, 1, false],
      ["one ark in a group", { imageGroupNumber: "004433380", ark: "ark:/61903/3:1:S3HT-6XYZ-123" }, 1, false],
      ["one image number in a group", { imageGroupNumber: "004433380", imageNumber: 33 }, 1, false],
      ["a one-element id list", { imageIds: ["007226375_00235"] }, 1, false],
      ["one id as text", { imageIds: "007226375_00235" }, 1, false],
      ["a hyphenated ARK as text", { imageIds: "ark:/61903/3:1:3QS7-L9QX-2H77" }, 1, false],
      ["a one-element JSON-text list", { imageIds: JSON.stringify(["3:1:3QS7-L9QX-2H77"]) }, 1, false],
      ["a hyphenated group id as text", { pagesRead: "004410623_002_M9CV-5CM" }, 1, false],
      ["a count in words", { imagesExamined: "1 image" }, 1, false],
      ["a page reference", { imageRange: "p. 106" }, 1, false],
      ["one page listed twice", { imageIds: ["007226375_00235", "007226375_00235"] }, 2, false],
      ["one page listed twice as JSON text", { imageIds: JSON.stringify(["007226375_00235", "007226375_00235"]) }, 2, false],
      ["an ARK with digits either side of a hyphen", { imageIds: "ark:/61903/3:1:3QS7-99CH-CY6T" }, 1, false],
      ["one image id standing for a volume check", { imageId: "004516862_00001", volume: "004516862", note: "not baptisms" }, 5, false],
      ["an empty range", { imageRange: "" }, 0, false],
      ["two uploads listed as image ids", { imageIds: ["uploads/crop1.jpg", "uploads/crop2.jpg"] }, 2, false],
      ["prose with a comma in a page key", { imageArk: "ark:/61903/3:1:S3HT-6XYZ-123", pagesRead: "page 12, line 27" }, 1, false],
      [
        "a range inside prose",
        { imageIdsExamined: "004433380_00033\u201300047 (14 of 16 pages; 00032 not attempted, 00038 hard scan)" },
        14,
        false,
      ],
      ["an id with a hyphen, not a range", { imageRange: "004410623-00073" }, 1, false],
      ["a range of one page", { imageRange: "257-257" }, 1, false],
      ["a range whose ends differ in length", { imagesExamined: "5-12" }, 8, true],
      ["a range beside a null file", { file: null, imageRange: "1-2" }, 2, true],
      ["page numbers in a list", { imageIds: [12, 13] }, 2, true],
      ["two ARKs in a list", { imageIds: ["ark:/61903/3:1:S3HT-6XYZ-123", "ark:/61903/3:1:S3HT-6XYZ-124"] }, 2, true],
      ["a DGS id range", { imageIdsExamined: "004433380_00033-00047" }, 15, true],
      ["a DGS id range with an en dash", { imageIdsExamined: "004433380_00033\u201300047" }, 15, true],
      ["a DGS id range with its prefix repeated", { imageIdsExamined: "004433380_00033-004433380_00047" }, 15, true],
      ["a comma list with a trailing comma", { imagesAttempted: "00001,00005," }, 2, true],
      ["two words", { pagesRead: "recto, verso" }, 2, false],
      ["two bare names", { imageIds: ["crop1", "crop2"] }, 2, false],
      ["two file names", { imageIds: ["crop1.jpg", "crop2.jpg"] }, 2, false],
      ["one ARK in two spellings", { imageIds: ["ark:/61903/3:1:S3HT-6XYZ-123", "3:1:s3ht-6xyz-123"] }, 2, false],
      ["one DGS id in two spellings", { imageIds: ["004433380_00033", "4433380_00033"] }, 2, false],
      ["a page id beside an upload path", { imageIds: ["uploads/a.jpg", "00033"] }, 2, false],
      ["a range followed by words", { imageRange: "33-47 of 68" }, 15, false],
      ["hyphenated words", { pagesRead: ["recto-verso", "left-right"] }, 2, false],
      ["a range across two groups", { imageIdsExamined: "004433380_00033-004433381_00047" }, 15, false],
      [
        "two ARK resolver URLs",
        {
          imageIds: [
            "https://www.familysearch.org/ark:/61903/3:1:3QS7-L9QX-2H77",
            "https://www.familysearch.org/ark:/61903/3:1:3QS7-L9QX-2H78",
          ],
        },
        2,
        true,
      ],
    ];
    for (const [label, query, resultsExamined, hint] of BROWSE_CASES) {
      it(`${hint ? "offers" : "does not offer"} image_search to ${label}`, async () => {
        await writeProject(baseResearch());
        const result = await researchLogAppend({
          projectPath: dir,
          tool: "image_transcribe",
          query,
          outcome: "partial",
          resultsExamined,
          planItemId: null,
        });
        expect(result.ok).toBe(false);
        const [message] = errorsOf(result);
        expect(message).toMatch(/tool: "user_provided"/);
        if (hint) expect(message).toMatch(/several pages, or one the image cap stopped, is logged as `tool: "image_search"`/);
        else expect(message).not.toMatch(/image_search/);
      });
    }

    it("refuses it when stagedResultsRef is a JSON null", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({ projectPath: dir, ...unstagedTranscribe, stagedResultsRef: null });
      expect(result.ok).toBe(false);
      expect(errorsOf(result)[0]).toMatch(/needs the `stagedResultsRef` its call returned/);
    });

    it("refuses it before asking for a missing required field", async () => {
      await writeProject(baseResearch());
      const { outcome: _omitted, ...rest } = unstagedTranscribe;
      const result = await researchLogAppend({ projectPath: dir, ...rest } as any);
      expect(result.ok).toBe(false);
      const [message] = errorsOf(result);
      expect(message).toMatch(/needs the `stagedResultsRef` its call returned/);
      expect(message).not.toMatch(/missing required/);
    });

    it("refuses it before asking for a missing required field in a batch too", async () => {
      await writeProject(baseResearch());
      const { outcome: _omitted, ...rest } = unstagedTranscribe;
      const result = await researchLogAppend({ projectPath: dir, ops: [rest as any] });
      expect(result.ok).toBe(false);
      const [message] = errorsOf(result);
      expect(message).toMatch(/^ops\[0\]: an `image_transcribe` entry needs/);
      expect(message).not.toMatch(/missing required/);
    });

    it("refuses it under the tool's qualified, case-folded, padded or hyphenated name", async () => {
      for (const tool of [
        "mcp__genealogy__image_transcribe",
        "mcp__remote-devices__Genealogy_Research__image_transcribe",
        "MCP__genealogy__image_transcribe",
        "mcp__image_transcribe",
        "Image_Transcribe",
        " image_transcribe ",
        "image-transcribe",
      ]) {
        await writeProject(baseResearch());
        const result = await researchLogAppend({ projectPath: dir, ...unstagedTranscribe, tool });
        expect(result.ok).toBe(false);
        expect(errorsOf(result)[0]).toMatch(/needs the `stagedResultsRef` its call returned/);
        // The staged file's tool is compared exactly, so the variant is named.
        expect(errorsOf(result)[0]).toMatch(/Name the tool `image_transcribe`: the staged file records that name/);
        expect((await readJson("research.json")).log).toEqual([]);
      }
      await writeProject(baseResearch());
      const read = await researchLogAppend({
        projectPath: dir,
        tool: "mcp__genealogy__image_read",
        query: { file: "uploads/x.jpg" },
        outcome: "positive",
        resultsExamined: 1,
        planItemId: null,
      });
      expect(read.ok).toBe(false);
      expect(errorsOf(read)[0]).toMatch(/`image_read` takes no `file`/);
    });

    it("refuses only the unstaged op when a failed call is logged beside it in one batch", async () => {
      // The error exemption is per op: it must not stand the check down for the batch.
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        ops: [{ ...unstagedTranscribe, outcome: "error", resultsExamined: 0 }, unstagedTranscribe],
      });
      expect(result.ok).toBe(false);
      const errors = errorsOf(result);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^ops\[1\]: an `image_transcribe` entry needs/);
      expect((await readJson("research.json")).log).toEqual([]);
    });

    it("refuses an image_read naming a file in a batch, and writes neither op", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        ops: [
          { tool: "record_search", query: { surname: "Tyler" }, outcome: "negative", resultsExamined: 0, planItemId: null },
          { tool: "image_read", query: { file: "uploads/x.jpg" }, outcome: "positive", resultsExamined: 1, planItemId: null },
        ],
      });
      expect(result.ok).toBe(false);
      expect(errorsOf(result)).toEqual([expect.stringMatching(/^ops\[1\]: `image_read` takes no `file`/)]);
      expect((await readJson("research.json")).log).toEqual([]);
    });

    it("sends a correction to a logged page to a new read, not to an entry with no ref", async () => {
      // Told to drop the ref, the caller would be refused here and sent back to
      // the logged ref: a loop. The message names the way out, and it works.
      await writeProject(baseResearch());
      const stagePage = () =>
        stageSearchResults({
          projectPath: dir,
          tool: "image_transcribe",
          response: { query: { ark: "ark:/61903/3:1:S3HT-6XYZ-123" }, results: [{ id: "page", transcription: "Line 27: Winston" }] },
        });
      const first = await stagePage();
      const page = { tool: "image_transcribe", outcome: "positive", resultsExamined: 1, planItemId: null };
      expect((await researchLogAppend({ projectPath: dir, ...page, stagedResultsRef: first!.resultsRef })).ok).toBe(true);

      const resend = await researchLogAppend({ projectPath: dir, ...page, outcome: "negative", stagedResultsRef: first!.resultsRef });
      expect(resend.ok).toBe(false);
      const [message] = errorsOf(resend);
      expect(message).toMatch(/call `image_transcribe` again with `projectPath` and log it with the new `staged\.resultsRef`/);
      expect(message).not.toMatch(/without the stagedResultsRef/);

      const second = await stagePage();
      const correction = await researchLogAppend({
        projectPath: dir,
        ...page,
        outcome: "negative",
        notes: "Corrects log_001: line 27 is not the subject.",
        stagedResultsRef: second!.resultsRef,
      });
      expect(correction.ok).toBe(true);
      expect((await readJson("research.json")).log).toHaveLength(2);
    });

    it("answers a re-send of a logged page under a variant of its own tool name with the logged entry", async () => {
      await writeProject(baseResearch());
      const staged = await stageSearchResults({
        projectPath: dir,
        tool: "image_transcribe",
        response: { query: { ark: "ark:/61903/3:1:S3HT-6XYZ-123" }, results: [{ id: "page", transcription: "Line 27" }] },
      });
      const page = { tool: "image_transcribe", outcome: "positive", resultsExamined: 1, planItemId: null, stagedResultsRef: staged!.resultsRef };
      const first = await researchLogAppend({ projectPath: dir, ...page });
      expect(first.ok).toBe(true);
      const again = await researchLogAppend({ projectPath: dir, ...page, tool: "mcp__genealogy__image_transcribe" });
      expect(again.ok).toBe(true);
      if (!again.ok || !("logId" in again)) throw new Error("expected a single-op success");
      expect(again.alreadyLogged).toBe(true);
      expect((await readJson("research.json")).log).toHaveLength(1);
    });

    it("gives the ordinary advice to a logged page re-sent as user_provided, and the re-read advice when the tool is omitted", async () => {
      await writeProject(baseResearch());
      const staged = await stageSearchResults({
        projectPath: dir,
        tool: "image_transcribe",
        response: { query: { ark: "ark:/61903/3:1:S3HT-6XYZ-123" }, results: [{ id: "page", transcription: "Line 27" }] },
      });
      const page = { outcome: "positive", resultsExamined: 1, planItemId: null, stagedResultsRef: staged!.resultsRef };
      expect((await researchLogAppend({ projectPath: dir, tool: "image_transcribe", ...page })).ok).toBe(true);

      const asUser = await researchLogAppend({ projectPath: dir, tool: "user_provided", ...page });
      expect(asUser.ok).toBe(false);
      expect(errorsOf(asUser)[0]).toMatch(/without the stagedResultsRef/);
      expect(errorsOf(asUser)[0]).not.toMatch(/call `image_transcribe` again/);

      const noTool = await researchLogAppend({ projectPath: dir, ...page, outcome: "negative" } as any);
      expect(noTool.ok).toBe(false);
      expect(errorsOf(noTool)[0]).toMatch(/call `image_transcribe` again with `projectPath`/);
    });

    it("gives the ordinary correction advice when a re-send claims image_transcribe for another tool's staged file", async () => {
      await writeProject(baseResearch());
      const staged = await stageSearchResults({
        projectPath: dir,
        tool: "record_read",
        response: { query: { recordId: "ark:/61903/1:1:XXXX-XXX" }, results: [{ recordId: "ark:/61903/1:1:XXXX-XXX" }] },
      });
      const read = { outcome: "positive", resultsExamined: 1, planItemId: null, stagedResultsRef: staged!.resultsRef };
      expect((await researchLogAppend({ projectPath: dir, tool: "record_read", ...read })).ok).toBe(true);
      const resend = await researchLogAppend({ projectPath: dir, tool: "image_transcribe", ...read });
      expect(resend.ok).toBe(false);
      const [message] = errorsOf(resend);
      expect(message).toMatch(/differs in tool 'image_transcribe' \(logged 'record_read'\)/);
      expect(message).toMatch(/without the stagedResultsRef/);
      expect(message).not.toMatch(/call `image_transcribe` again/);
    });

    it("accepts a failed image_transcribe call logged as an error that examined nothing", async () => {
      for (const resultsExamined of [0, "0"] as const) {
        await writeProject(baseResearch());
        const result = await researchLogAppend({
          projectPath: dir,
          ...unstagedTranscribe,
          outcome: "error",
          resultsExamined: resultsExamined as any,
          notes: "403 Forbidden: the image is restricted.",
        });
        expect(result.ok).toBe(true);
        expect((await readJson("research.json")).log[0].tool).toBe("image_transcribe");
      }
    });

    it("refuses an error entry that claims it examined a page, naming the failed-call shape", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({ projectPath: dir, ...unstagedTranscribe, outcome: "error", resultsExamined: 1 });
      expect(result.ok).toBe(false);
      expect(errorsOf(result)[0]).toMatch(/failed and read nothing is logged with `outcome: "error"` and `resultsExamined: 0`/);
    });

    it("leaves a missing resultsExamined on an error entry to the required-fields check", async () => {
      await writeProject(baseResearch());
      const { resultsExamined: _omitted, ...rest } = unstagedTranscribe;
      const result = await researchLogAppend({ projectPath: dir, ...rest, outcome: "error" } as any);
      expect(result.ok).toBe(false);
      expect(errorsOf(result)[0]).toMatch(/missing required field `resultsExamined`/);
    });

    it("refuses an image_read entry whose query names a file, as an object, a JSON string or an empty one", async () => {
      for (const query of [{ file: "uploads/x.jpg" }, JSON.stringify({ file: "uploads/x.jpg" }), { file: "" }]) {
        for (const outcome of ["positive", "error"]) {
          await writeProject(baseResearch());
          const result = await researchLogAppend({
            projectPath: dir,
            tool: "image_read",
            query,
            outcome,
            resultsExamined: outcome === "error" ? 0 : 1,
            planItemId: null,
          });
          expect(result.ok).toBe(false);
          const [message] = errorsOf(result);
          expect(message).toMatch(/`image_read` takes no `file`/);
          expect(message).toMatch(/tool: "user_provided"/);
          expect((await readJson("research.json")).log).toEqual([]);
        }
      }
    });

    it("accepts an image_read entry keyed by its image ARK, with no file or a null one", async () => {
      for (const query of [
        { imageArk: "ark:/61903/3:1:S3HT-6XYZ-123" },
        { imageArk: "ark:/61903/3:1:S3HT-6XYZ-123", file: null },
      ]) {
        await writeProject(baseResearch());
        const result = await researchLogAppend({
          projectPath: dir,
          tool: "image_read",
          query,
          outcome: "positive",
          resultsExamined: 1,
          planItemId: null,
        });
        expect(result.ok).toBe(true);
      }
    });
  });

  it("prefers an explicit `query` over the staged payload's echo", async () => {
    await writeProject(baseResearch());
    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: { query: { surname: "FromPayload" }, results: [{ recordId: "A" }] },
    });

    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "FromCaller" },
      outcome: "positive",
      resultsExamined: 1,
      planItemId: "pli_001",
      stagedResultsRef: handle!.resultsRef,
    });

    expect(result.ok).toBe(true);
    const research = await readJson("research.json");
    expect(research.log[0].query).toEqual({ surname: "FromCaller" });
  });

  it("strips projectPath/subjectId from the defaulted query — they are host plumbing", async () => {
    await writeProject(baseResearch());
    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: {
        // echoQuery copies EVERY defined input, plumbing included.
        query: { surname: "Grice", projectPath: "/private/var/folders/tv/xyz", subjectId: "I1" },
        results: [{ recordId: "A" }],
      },
    });

    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      outcome: "positive",
      resultsExamined: 1,
      planItemId: "pli_001",
      stagedResultsRef: handle!.resultsRef,
    } as any);

    expect(result.ok).toBe(true);
    const research = await readJson("research.json");
    // research.json travels between machines; an absolute host path in it is
    // meaningless anywhere else.
    expect(research.log[0].query).toEqual({ surname: "Grice" });
  });

  it("unlinks the sidecar when the single-op form throws after finalizing it", async () => {
    await writeProject(baseResearch());
    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "record_read",
      // No `query` in the payload, so nothing can default it → the op throws
      // AFTER the sidecar has been finalized.
      response: { results: [{ recordId: "A" }] },
    });

    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_read",
      outcome: "positive",
      resultsExamined: 1,
      planItemId: "pli_001",
      stagedResultsRef: handle!.resultsRef,
    } as any);

    expect(result.ok).toBe(false);
    // The sidecar must NOT survive: nothing in research.json references it, the
    // staged file it came from is already unlinked, and the next
    // validate_research_schema hard-fails on an orphan with no way to recover.
    expect(await exists("results/log_001.json")).toBe(false);
    const research = await readJson("research.json");
    expect(research.log).toEqual([]);
  });

  it("fails loudly when `query` is omitted and nothing staged supplies one", async () => {
    await writeProject(baseResearch());

    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_read",
      outcome: "positive",
      resultsExamined: 1,
      planItemId: "pli_001",
    } as any);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(" ")).toMatch(/`query` is required/);
    // nothing persisted
    const research = await readJson("research.json");
    expect(research.log).toEqual([]);
  });

  it("appends a positive search with a finalized sidecar (staging round-trip)", async () => {
    await writeProject(baseResearch());
    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: { query: { surname: "Smith" }, results: [{ recordId: "A" }, { recordId: "B" }] },
    });

    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Smith" },
      outcome: "positive",
      resultsExamined: 2,
      planItemId: "pli_001",
      stagedResultsRef: handle!.resultsRef,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(single(result).logId).toBe("log_001");
    expect(single(result).resultsRef).toBe("results/log_001.json");
    expect(single(result).returnedCount).toBe(2);
    expect(result.filesWritten).toEqual(["research.json", "results/log_001.json"]);

    // sidecar materialized; staged file consumed.
    const sidecar = await readJson("results/log_001.json");
    expect(sidecar).toMatchObject({ log_id: "log_001", returned_count: 2 });
    expect(await exists(handle!.resultsRef)).toBe(false);

    // entry persisted in snake_case.
    const research = await readJson("research.json");
    expect(research.log).toHaveLength(1);
    expect(research.log[0]).toMatchObject({
      id: "log_001",
      plan_item_id: "pli_001",
      results_examined: 2,
      results_ref: "results/log_001.json",
    });

    // project still validates.
    expect((await validateProject(dir)).valid).toBe(true);
  });

  it("logs a nil search with no sidecar", async () => {
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: {},
      outcome: "negative",
      resultsExamined: 0,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(single(result).resultsRef).toBeNull();
    expect(single(result).returnedCount).toBeNull();
    expect(result.filesWritten).toEqual(["research.json"]);
    const research = await readJson("research.json");
    expect(research.log[0].results_ref).toBeNull();
  });

  it("logs an external-site search and rejects when externalSite is missing", async () => {
    await writeProject(baseResearch());
    const ok = await researchLogAppend({
      projectPath: dir,
      tool: "external_site",
      query: { url: "https://ancestry.com/search" },
      outcome: "partial",
      resultsExamined: 3,
      externalSite: { site: "ancestry", urlGenerated: "https://ancestry.com/search", captureReceived: false },
    });
    expect(ok.ok).toBe(true);
    const research = await readJson("research.json");
    expect(research.log[0].external_site).toEqual({
      site: "ancestry",
      url_generated: "https://ancestry.com/search",
      capture_received: false,
    });

    // missing externalSite for an external_site tool → input error.
    const bad = await researchLogAppend({
      projectPath: dir,
      tool: "external_site",
      query: {},
      outcome: "negative",
      resultsExamined: 0,
    });
    expect(bad.ok).toBe(false);
  });

  it("rejects externalSite supplied for a non-external_site tool", async () => {
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: {},
      outcome: "negative",
      resultsExamined: 0,
      externalSite: { site: "ancestry", urlGenerated: "x", captureReceived: false },
    });
    expect(result.ok).toBe(false);
  });

  it("coerces a stringified externalSite and query back into objects", async () => {
    // Some models emit nested-object args as JSON strings; the tool should
    // parse them rather than fail with "externalSite.site 'undefined'".
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "external_site",
      query: JSON.stringify({ surname: "Flynn", birthplace: "Pennsylvania" }) as any,
      outcome: "partial",
      resultsExamined: 0,
      externalSite: JSON.stringify({
        site: "ancestry",
        urlGenerated: "https://ancestry.com/search?name=Flynn",
        captureReceived: false,
      }) as any,
    });
    expect(result.ok).toBe(true);
    const research = await readJson("research.json");
    expect(research.log[0].external_site).toEqual({
      site: "ancestry",
      url_generated: "https://ancestry.com/search?name=Flynn",
      capture_received: false,
    });
    expect(research.log[0].query).toEqual({ surname: "Flynn", birthplace: "Pennsylvania" });
  });

  it("returns a clear error when a stringified externalSite is not valid JSON", async () => {
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "external_site",
      query: {},
      outcome: "partial",
      resultsExamined: 0,
      externalSite: "site=ancestry" as any,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toMatch(/externalSite must be an object/);
  });

  it('coerces a literal "null" planItemId string back to null', async () => {
    // Some models emit planItemId as the string "null" instead of JSON null;
    // stored verbatim it fails id-reference validation
    // ("plan_item_id 'null' not found"). The tool should persist it as null.
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Flynn" },
      outcome: "negative",
      resultsExamined: 0,
      planItemId: "null" as any,
    });
    expect(result.ok).toBe(true);
    const research = await readJson("research.json");
    expect(research.log[0].plan_item_id).toBeNull();
    expect((await validateProject(dir)).valid).toBe(true);
  });

  it('treats a literal "null" on every nullable arg the way JSON null is treated', async () => {
    // The same models that send planItemId: "null" send it on its siblings, and
    // there the cost is higher: each of these carries a validator, so before the
    // shared mapping a single stringly-typed argument refused the WHOLE append.
    // resultsAvailable failed the non-negative-integer bound, stagedResultsRef
    // failed the staging-path check, and externalSite failed coerceObjectArg —
    // discarding the entry the caller actually wrote. Fixing planItemId alone
    // was the same class the integer bound itself had to be widened for.
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Flynn" },
      outcome: "negative",
      resultsExamined: 0,
      resultsAvailable: "null" as any,
      stagedResultsRef: "null" as any,
      externalSite: "null" as any,
    });
    expect(result.ok).toBe(true);
    const research = await readJson("research.json");
    // Identical to JSON null: the field is absent, not present-and-null. Writing
    // an explicit null would make "null" behave differently from null.
    expect(research.log[0].results_available).toBeUndefined();
    expect(research.log[0].results_ref).toBeNull();
    expect((await validateProject(dir)).valid).toBe(true);
  });

  it("still rejects a genuinely invalid resultsAvailable", async () => {
    // The other direction: the "null" mapping must not widen the bound itself.
    await writeProject(baseResearch());
    for (const bad of ["abc", -1, 1.5]) {
      const result = await researchLogAppend({
        projectPath: dir,
        tool: "record_search",
        query: { surname: "Flynn" },
        outcome: "negative",
        resultsExamined: 0,
        resultsAvailable: bad as any,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errors.join(" ")).toMatch(/resultsAvailable must be a non-negative integer/);
    }
  });

  it("rejects a non-pli_ planItemId (e.g. a question id) with an actionable error", async () => {
    // Models sometimes stuff a question id (q_...) or free text into planItemId.
    // Persisted verbatim it silently fails the JSON-Schema validator downstream
    // (hard fail). Reject it at the boundary so the caller can supply a pli_ or
    // null — do NOT silently null it (that would discard the caller's intent).
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Flynn" },
      outcome: "negative",
      resultsExamined: 0,
      planItemId: "q_001" as any,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(" ")).toMatch(/planItemId 'q_001'/);
    expect(result.errors.join(" ")).toMatch(/pli_/);
    // nothing persisted on rejection
    const research = await readJson("research.json");
    expect(research.log).toHaveLength(0);
  });

  it.each(["negative", "partial", "error"])(
    "corrects an external_links_search entry logged %s despite returning results, and says so",
    async (sent) => {
      // This entry grades the curated-links FETCH, not the search: a model
      // that recognizes none of the returned links fit the target site/record
      // type has been observed logging outcome "negative" anyway — collapsing
      // "FamilySearch curates nothing here" and "curates plenty, none
      // relevant" into the same value. The right value is decidable from the
      // call, so the tool writes it instead of refusing — never silently.
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        tool: "external_links_search",
        query: { standardPlace: "Pennsylvania, United States", host: "findagrave.com" },
        outcome: sent,
        resultsExamined: 2,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.validation.warnings.join(" ")).toMatch(
        new RegExp(`outcome set to 'positive' \\(was '${sent}'\\).*grades the fetch, not the search`),
      );
      const research = await readJson("research.json");
      expect(research.log).toHaveLength(1);
      expect(research.log[0].outcome).toBe("positive");
    },
  );

  it("corrects the outcome inside a batch too", async () => {
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      ops: [
        {
          tool: "external_links_search",
          query: { standardPlace: "Pennsylvania, United States", host: "findagrave.com" },
          outcome: "negative",
          resultsExamined: 3,
        },
        {
          tool: "external_links_search",
          query: { standardPlace: "Ohio, United States", host: "findagrave.com" },
          outcome: "negative",
          resultsExamined: 0,
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const research = await readJson("research.json");
    expect(research.log.map((e: any) => e.outcome)).toEqual(["positive", "negative"]);
    expect(result.validation.warnings.filter((w) => w.startsWith("outcome set to 'positive'"))).toHaveLength(1);
  });

  it("leaves every other tool's outcome as sent", async () => {
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Flynn" },
      outcome: "negative",
      resultsExamined: 2,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.validation.warnings.join(" ")).not.toMatch(/outcome set to/);
    const research = await readJson("research.json");
    expect(research.log[0].outcome).toBe("negative");
  });

  it("accepts an external_links_search entry logged positive when it returned results", async () => {
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "external_links_search",
      query: { standardPlace: "Pennsylvania, United States", host: "findagrave.com" },
      outcome: "positive",
      resultsExamined: 2,
    });
    expect(result.ok).toBe(true);
  });

  it("accepts an external_links_search entry logged negative when it genuinely returned nothing", async () => {
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "external_links_search",
      query: { standardPlace: "Pennsylvania, United States", host: "findagrave.com" },
      outcome: "negative",
      resultsExamined: 0,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Zero links keep the caller's outcome, with no correction note.
    expect(result.validation.warnings.join(" ")).not.toMatch(/outcome set to/);
    const research = await readJson("research.json");
    expect(research.log[0].outcome).toBe("negative");
  });

  it.each([NaN, -3, 1.5])(
    "rejects resultsExamined=%s instead of silently bypassing the outcome check (review finding)",
    async (bad) => {
      // NaN and negative values both make `resultsExamined > 0` false in JS,
      // so the outcome-consistency check above silently passed a bad
      // outcome/resultsExamined pair through — this must be caught before
      // that check ever runs.
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        tool: "external_links_search",
        query: { standardPlace: "Pennsylvania, United States", host: "findagrave.com" },
        outcome: "negative",
        resultsExamined: bad,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errors.join(" ")).toMatch(/resultsExamined must be a non-negative integer/);
      const research = await readJson("research.json");
      expect(research.log).toEqual([]);
    },
  );

  it.each([NaN, -3, 1.5])(
    "rejects resultsAvailable=%s, the same bound its sibling gets (review round 5)",
    async (bad) => {
      // The schema declares `results_available` as `integer, minimum: 0`, and
      // `validator.ts` carried it in field-name allow-lists with no type check
      // — so NaN (which persists as `null`), a negative or a fraction reached
      // the document unchallenged. Guarding `results_examined` and not this was
      // the second instance of one class; CLAUDE.md asks for one shared guard.
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        tool: "record_search",
        query: { surname: "Flynn" },
        outcome: "positive",
        resultsExamined: 3,
        resultsAvailable: bad,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errors.join(" ")).toMatch(/resultsAvailable must be a non-negative integer/);
      const research = await readJson("research.json");
      expect(research.log).toEqual([]);
    },
  );

  it("still accepts a null and an omitted resultsAvailable, which the schema allows", async () => {
    await writeProject(baseResearch());
    for (const value of [null, undefined]) {
      const result = await researchLogAppend({
        projectPath: dir,
        tool: "record_search",
        query: { surname: "Flynn" },
        outcome: "positive",
        resultsExamined: 3,
        ...(value === undefined ? {} : { resultsAvailable: value }),
      });
      expect(result.ok).toBe(true);
    }
  });

  it("coerces a stringified resultsExamined the way resultsAvailable already is, rather than rejecting it", async () => {
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Flynn" },
      outcome: "negative",
      resultsExamined: "5" as any,
    });
    expect(result.ok).toBe(true);
    const research = await readJson("research.json");
    expect(research.log[0].results_examined).toBe(5);
  });

  it("rejects an externalSite.urlGenerated that is not an absolute http(s) URL (review finding)", async () => {
    await writeProject(baseResearch());
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "external_site",
      query: { name: "Patrick Flynn" },
      outcome: "partial",
      resultsExamined: 0,
      externalSite: { site: "ancestry", urlGenerated: "javascript:alert(1)", captureReceived: false, captureFilename: null },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(" ")).toMatch(/urlGenerated .* is not an absolute http\(s\) URL/);
    const research = await readJson("research.json");
    expect(research.log).toEqual([]);
  });

  it("accepts a null planItemId (opportunistic search) and a valid pli_ id", async () => {
    await writeProject(baseResearch());
    const optOut = await researchLogAppend({
      projectPath: dir, tool: "record_search", query: { surname: "Flynn" },
      outcome: "negative", resultsExamined: 0, planItemId: null,
    });
    expect(optOut.ok).toBe(true);
    const withPli = await researchLogAppend({
      projectPath: dir, tool: "record_search", query: { surname: "Flynn" },
      outcome: "negative", resultsExamined: 0, planItemId: "pli_007",
    });
    expect(withPli.ok).toBe(true);
    const research = await readJson("research.json");
    expect(research.log.map((e: any) => e.plan_item_id)).toEqual([null, "pli_007"]);
  });

  it("assigns the next id as max + 1, not count + 1", async () => {
    // log_001..log_003 then a gap to log_009 → next is log_010.
    const log = [logEntry(1), logEntry(2), logEntry(3), logEntry(9)];
    await writeProject(baseResearch(log));
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: {},
      outcome: "negative",
      resultsExamined: 0,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(single(result).logId).toBe("log_010");
  });

  it("is append-only: existing entries are byte-unchanged", async () => {
    const log = [logEntry(1), logEntry(2)];
    await writeProject(baseResearch(log));
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: {},
      outcome: "negative",
      resultsExamined: 0,
    });
    expect(result.ok).toBe(true);
    const research = await readJson("research.json");
    expect(research.log.slice(0, 2)).toEqual(log);
    expect(research.log).toHaveLength(3);
  });

  it("a pre-existing unrelated error rides as a warning and does not block the append (#1572)", async () => {
    // subject_person_ids points at a person absent from the tree — a pre-existing
    // project error this append never touches. Before #1572 it froze the append
    // (and every other writing tool); now the append succeeds and the drift is
    // surfaced as a warning, not a block. Rollback + sidecar cleanup on a GENUINE
    // (call-introduced) failure is covered by the batch invalid-outcome test below.
    const research = baseResearch();
    (research.project as any).subject_person_ids = ["GHOST"];
    await writeProject(research);

    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: { results: [{ recordId: "A" }] },
    });

    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: {},
      outcome: "positive",
      resultsExamined: 1,
      stagedResultsRef: handle!.resultsRef,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The pre-existing drift is surfaced as a summary line (count + pointer),
    // not swallowed and not a per-error wall.
    expect(result.validation.warnings.join(" ")).toMatch(/1 pre-existing schema error/);
    expect(result.validation.warnings.join(" ")).toMatch(/validate_research_schema/);
    // ...and the entry was written with its sidecar finalized, not rolled back.
    expect((await readJson("research.json")).log).toHaveLength(1);
    expect(await exists("results/log_001.json")).toBe(true);
  });

  it("rejects a stagedResultsRef outside results/.staging/", async () => {
    await writeProject(baseResearch());
    // A staged-looking file at the project root (not under results/.staging/).
    await writeFile(join(dir, "loose.json"), "{}", "utf-8");
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: {},
      outcome: "positive",
      resultsExamined: 1,
      stagedResultsRef: "loose.json",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(" ")).toMatch(/not inside results\/\.staging/);
  });

  it("leaves an un-finalized staged file invisible to the validator orphan check", async () => {
    await writeProject(baseResearch());
    await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: { results: [{ recordId: "A" }] },
    });
    // A staged file exists under results/.staging/ but is referenced by no log
    // entry; the orphan check (top-level, non-recursive) must not flag it.
    expect(await exists(STAGING_SUBDIR)).toBe(true);
    const result = await validateProject(dir);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  // ── Batch form (`ops[]`) — mirrors materialize-facts.test.ts/tree-edit.test.ts's batch suites ──

  it("(batch) logs multiple entries in one validate-once/write-once call", async () => {
    await writeProject(baseResearch());
    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: { results: [{ recordId: "A" }] },
    });

    const result = await researchLogAppend({
      projectPath: dir,
      ops: [
        { tool: "record_search", query: { surname: "Flynn" }, outcome: "negative", resultsExamined: 0 },
        {
          tool: "record_search",
          query: { surname: "Smith" },
          outcome: "positive",
          resultsExamined: 1,
          stagedResultsRef: handle!.resultsRef,
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok || !("results" in result)) return;
    expect(result.results).toHaveLength(2);
    expect(result.results[0]).toMatchObject({ logId: "log_001", resultsRef: null });
    expect(result.results[1]).toMatchObject({ logId: "log_002", resultsRef: "results/log_002.json" });
    expect(result.filesWritten).toEqual(["research.json", "results/log_002.json"]);

    const research = await readJson("research.json");
    expect(research.log).toHaveLength(2);
    expect(research.log[1].results_ref).toBe("results/log_002.json");
    expect((await validateProject(dir)).valid).toBe(true);
  });

  it("(batch) all-or-nothing: op[1] failing writes NOTHING and cleans up op[0]'s sidecar", async () => {
    await writeProject(baseResearch());
    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: { results: [{ recordId: "A" }] },
    });
    const before = await readFile(join(dir, "research.json"), "utf-8");

    const result = await researchLogAppend({
      projectPath: dir,
      ops: [
        {
          tool: "record_search",
          query: {},
          outcome: "positive",
          resultsExamined: 1,
          stagedResultsRef: handle!.resultsRef,
        }, // op 0: stages a real sidecar
        { tool: "record_search", query: {}, outcome: "not-a-real-outcome", resultsExamined: 0 }, // op 1: invalid outcome
      ],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toMatch(/^ops\[1\]:/);
    // Nothing written to research.json...
    expect(await readFile(join(dir, "research.json"), "utf-8")).toBe(before);
    // ...and op 0's sidecar (already written to disk before op 1 ran) is cleaned up too —
    // not just "the failing op's own" sidecar.
    expect(await exists("results/log_001.json")).toBe(false);
    // op 0's STAGED file survives the refusal: it is removed only after a commit.
    expect(await exists(handle!.resultsRef)).toBe(true);

    // So the corrected re-send succeeds and only then consumes it.
    const retry = await researchLogAppend({
      projectPath: dir,
      ops: [
        { tool: "record_search", query: {}, outcome: "positive", resultsExamined: 1, stagedResultsRef: handle!.resultsRef },
        { tool: "record_search", query: {}, outcome: "negative", resultsExamined: 0 },
      ],
    });
    expect(retry.ok).toBe(true);
    expect(await exists("results/log_001.json")).toBe(true);
    expect(await exists(handle!.resultsRef)).toBe(false);
  });

  // ─── #2913: a refused call never destroys a staged search ─────────────────

  /** The file store, recording every writeJson ref; optionally failing the
   *  research.json write, which stands in for a commit that throws. */
  function recordingStore(opts: { failResearchWrite?: boolean } = {}) {
    const inner = backingStore();
    const writes: string[] = [];
    const store = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "writeJson") {
          return async (projectPath: string, ref: string, obj: unknown) => {
            writes.push(ref);
            if (opts.failResearchWrite && ref === "research.json") throw new Error("disk full");
            return target.writeJson(projectPath, ref, obj);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as unknown as ProjectStore;
    return { store, writes };
  }

  it("(batch) a consumed ref in op[1] is refused BEFORE op[0] finalizes, and op[0]'s staged file survives", async () => {
    await writeProject(baseResearch());
    const handle = await stageSearchResults({ projectPath: dir, tool: "record_search", response: { results: [{ recordId: "A" }] } });
    const before = await readFile(join(dir, "research.json"), "utf-8");
    const { store, writes } = recordingStore();
    setProjectStore(store);
    let result;
    try {
      result = await researchLogAppend({
        projectPath: dir,
        ops: [
          { tool: "record_search", query: {}, outcome: "positive", resultsExamined: 1, stagedResultsRef: handle!.resultsRef },
          { tool: "record_search", query: {}, outcome: "positive", resultsExamined: 1, stagedResultsRef: `${STAGING_SUBDIR}/already-logged.json` },
        ],
      });
    } finally {
      setProjectStore(null);
    }
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toMatch(/^ops\[1\]: stagedResultsRef '.*already-logged\.json' is not in results\/\.staging\//);
    // The pre-pass refused it: op[0] never wrote a sidecar at all.
    expect(writes.filter((w) => w.startsWith("results/log_"))).toEqual([]);
    expect(await readFile(join(dir, "research.json"), "utf-8")).toBe(before);
    expect(await exists(handle!.resultsRef)).toBe(true);

    const retry = await researchLogAppend({
      projectPath: dir,
      ops: [{ tool: "record_search", query: {}, outcome: "positive", resultsExamined: 1, stagedResultsRef: handle!.resultsRef }],
    });
    expect(retry.ok).toBe(true);
  });

  it("(single) query omitted with no payload echo is refused after finalize, and the staged file survives", async () => {
    await writeProject(baseResearch());
    // No `query` in the staged payload, so finalize has nothing to default from
    // and the query-required check throws AFTER the sidecar is written.
    const handle = await stageSearchResults({ projectPath: dir, tool: "record_search", response: { results: [{ recordId: "A" }] } });
    const before = await readFile(join(dir, "research.json"), "utf-8");

    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      outcome: "positive",
      resultsExamined: 1,
      stagedResultsRef: handle!.resultsRef,
    } as any);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(" ")).toMatch(/`query` is required/);
    expect(await readFile(join(dir, "research.json"), "utf-8")).toBe(before);
    expect(await exists("results/log_001.json")).toBe(false);
    expect(await exists(handle!.resultsRef)).toBe(true);

    const retry = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Flynn" },
      outcome: "positive",
      resultsExamined: 1,
      stagedResultsRef: handle!.resultsRef,
    });
    expect(retry.ok).toBe(true);
    expect(await exists(handle!.resultsRef)).toBe(false);
  });

  it("(batch) naming one staged ref twice is refused up front and writes nothing", async () => {
    await writeProject(baseResearch());
    const handle = await stageSearchResults({ projectPath: dir, tool: "record_search", response: { results: [{ recordId: "A" }] } });
    const before = await readFile(join(dir, "research.json"), "utf-8");
    const op = { tool: "record_search", query: {}, outcome: "positive", resultsExamined: 1 };

    const result = await researchLogAppend({
      projectPath: dir,
      // Two spellings of one path: compared resolved, the way finalize resolves.
      ops: [
        { ...op, stagedResultsRef: handle!.resultsRef },
        { ...op, stagedResultsRef: `./${handle!.resultsRef}` },
      ],
    } as any);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([`ops[1]: stagedResultsRef './${handle!.resultsRef}' is also ops[0]'s`]);
    expect(await readFile(join(dir, "research.json"), "utf-8")).toBe(before);
    expect(await exists("results/log_001.json")).toBe(false);
    expect(await exists(handle!.resultsRef)).toBe(true);

    // The corrected re-send, naming it once, succeeds and consumes it.
    const retry = await researchLogAppend({
      projectPath: dir,
      ops: [{ ...op, stagedResultsRef: handle!.resultsRef }],
    } as any);
    expect(retry.ok).toBe(true);
    expect(await exists(handle!.resultsRef)).toBe(false);
  });

  it("a staged file that exists but cannot be read is not told it was already logged", async () => {
    await writeProject(baseResearch());
    const handle = await stageSearchResults({ projectPath: dir, tool: "record_search", response: { results: [{ recordId: "A" }] } });
    const inner = backingStore();
    const store = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "readText") {
          return async (projectPath: string, ref: string) => {
            if (ref === handle!.resultsRef) throw new Error("EIO: read failed");
            return target.readText(projectPath, ref);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as unknown as ProjectStore;
    setProjectStore(store);
    let result;
    try {
      result = await researchLogAppend({
        projectPath: dir,
        tool: "record_search",
        query: {},
        outcome: "positive",
        resultsExamined: 1,
        stagedResultsRef: handle!.resultsRef,
      });
    } finally {
      setProjectStore(null);
    }
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const msg = result.errors.join(" ");
    expect(msg).toMatch(/could not be read: EIO: read failed/);
    expect(msg).not.toMatch(/each staged ref can be logged once/);
    expect(await exists(handle!.resultsRef)).toBe(true);
  });

  it("(batch) two ops with no staged ref, or a \"null\" one, are not duplicates", async () => {
    await writeProject(baseResearch());
    const op = { tool: "record_search", query: {}, outcome: "negative", resultsExamined: 0 };
    const result = await researchLogAppend({
      projectPath: dir,
      ops: [{ ...op, stagedResultsRef: "null" }, { ...op, stagedResultsRef: "null" }, { ...op }, { ...op, stagedResultsRef: null }],
    } as any);
    expect(result.ok).toBe(true);
  });

  it("a commit that throws leaves the staged file, since it is removed only after the commit", async () => {
    await writeProject(baseResearch());
    const handle = await stageSearchResults({ projectPath: dir, tool: "record_search", response: { results: [{ recordId: "A" }] } });
    const { store } = recordingStore({ failResearchWrite: true });
    setProjectStore(store);
    try {
      await expect(
        researchLogAppend({
          projectPath: dir,
          tool: "record_search",
          query: {},
          outcome: "positive",
          resultsExamined: 1,
          stagedResultsRef: handle!.resultsRef,
        }),
      ).rejects.toThrow(/disk full/);
    } finally {
      setProjectStore(null);
    }
    expect(await exists(handle!.resultsRef)).toBe(true);
  });

  it("(batch) a commit that throws leaves every op's staged file", async () => {
    await writeProject(baseResearch());
    const h1 = await stageSearchResults({ projectPath: dir, tool: "record_search", response: { results: [{ recordId: "A" }] } });
    const h2 = await stageSearchResults({ projectPath: dir, tool: "record_search", response: { results: [{ recordId: "B" }] } });
    const op = { tool: "record_search", query: {}, outcome: "positive", resultsExamined: 1 };
    const { store } = recordingStore({ failResearchWrite: true });
    setProjectStore(store);
    try {
      await expect(
        researchLogAppend({
          projectPath: dir,
          ops: [{ ...op, stagedResultsRef: h1!.resultsRef }, { ...op, stagedResultsRef: h2!.resultsRef }],
        } as any),
      ).rejects.toThrow(/disk full/);
    } finally {
      setProjectStore(null);
    }
    expect(await exists(h1!.resultsRef)).toBe(true);
    expect(await exists(h2!.resultsRef)).toBe(true);
  });

  it("a successful call consumes the staged file it finalized", async () => {
    await writeProject(baseResearch());
    const handle = await stageSearchResults({ projectPath: dir, tool: "record_search", response: { results: [{ recordId: "A" }] } });
    const result = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: {},
      outcome: "positive",
      resultsExamined: 1,
      stagedResultsRef: handle!.resultsRef,
    });
    expect(result.ok).toBe(true);
    expect(await exists("results/log_001.json")).toBe(true);
    expect(await exists(handle!.resultsRef)).toBe(false);
  });

  it("(batch) id-allocator continuity: three entries in one call get sequential ids", async () => {
    await writeProject(baseResearch([logEntry(1)]));
    const result = await researchLogAppend({
      projectPath: dir,
      ops: [
        { tool: "record_search", query: {}, outcome: "negative", resultsExamined: 0 },
        { tool: "record_search", query: {}, outcome: "negative", resultsExamined: 0 },
        { tool: "record_search", query: {}, outcome: "negative", resultsExamined: 0 },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok || !("results" in result)) return;
    expect(result.results.map((r) => r.logId)).toEqual(["log_002", "log_003", "log_004"]);
  });

  it("(batch) a JSON-stringified `ops` array is coerced", async () => {
    await writeProject(baseResearch());
    const opsArray = [{ tool: "record_search", query: {}, outcome: "negative", resultsExamined: 0 }];
    const result = await researchLogAppend({ projectPath: dir, ops: JSON.stringify(opsArray) as any });
    expect(result.ok).toBe(true);
    if (!result.ok || !("results" in result)) return;
    expect(result.results).toHaveLength(1);
  });

  it("(batch) rejects an empty ops array", async () => {
    await writeProject(baseResearch());
    const result = await researchLogAppend({ projectPath: dir, ops: [] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(" ")).toMatch(/non-empty/);
  });

  // Retention gap: a staging-capable search that HAD results and kept none.
  // Observed across 10 alpha feedback bundles (2026-08-05..08-07): 16 of 32
  // logged record_search entries had results_available > 0 and results_ref null,
  // so the verbatim response was unrecoverable at triage time.
  describe("unretained-results warning", () => {
    const warnOf = (r: any) => (r.ok ? r.validation.warnings.join(" ") : "");

    it("warns when a search reports available results but retains none", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        tool: "record_search",
        query: { surname: "Ward" },
        outcome: "positive",
        resultsExamined: 5,
        resultsAvailable: 42,
        planItemId: null,
      });

      expect(result.ok).toBe(true);
      expect(warnOf(result)).toMatch(/retained none/);
      expect(warnOf(result)).toMatch(/log_001/);
      // The entry is still written — the warning must not cost the log line.
      const research = await readJson("research.json");
      expect(research.log).toHaveLength(1);
      expect(research.log[0].results_ref).toBeNull();
    });

    it("stays silent for a nil search — nothing was available to retain", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        tool: "record_search",
        query: { surname: "Nobody" },
        outcome: "negative",
        resultsExamined: 0,
        resultsAvailable: 0,
        planItemId: null,
      });

      expect(result.ok).toBe(true);
      expect(warnOf(result)).not.toMatch(/retained none/);
    });

    it("stays silent when resultsAvailable is absent", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        tool: "record_search",
        query: { surname: "Unknown" },
        outcome: "negative",
        resultsExamined: 0,
        planItemId: null,
      });

      expect(result.ok).toBe(true);
      expect(warnOf(result)).not.toMatch(/retained none/);
    });

    it("stays silent when the results were staged and retained", async () => {
      await writeProject(baseResearch());
      const handle = await stageSearchResults({
        projectPath: dir,
        tool: "record_search",
        response: { query: { surname: "Ward" }, results: [{ recordId: "A" }] },
      });

      const result = await researchLogAppend({
        projectPath: dir,
        tool: "record_search",
        outcome: "positive",
        resultsExamined: 1,
        resultsAvailable: 42,
        planItemId: null,
        stagedResultsRef: handle!.resultsRef,
      } as any);

      expect(result.ok).toBe(true);
      expect(warnOf(result)).not.toMatch(/retained none/);
    });

    it("stays silent for a non-staging tool", async () => {
      // `record_read` was this test's example until it became a staging producer
      // (#2048); `person_read` stages nothing and never will — a tree read has
      // no sidecar.
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        tool: "person_read",
        query: { personId: "KWCJ-RN4" },
        outcome: "positive",
        resultsExamined: 1,
        resultsAvailable: 1,
        planItemId: null,
      });

      expect(result.ok).toBe(true);
      expect(warnOf(result)).not.toMatch(/retained none/);
    });

    it("does not warn for a record_read logged without a stagedResultsRef", async () => {
      // Its image_transcribe half moved to the #4581 block above: an unstaged
      // image_transcribe entry is now refused, not merely left unwarned.
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        tool: "record_read",
        query: { recordId: "ark:/61903/1:1:XXXX-XXX" },
        outcome: "positive",
        resultsExamined: 1,
        resultsAvailable: 1,
        planItemId: null,
      });
      expect(result.ok).toBe(true);
      expect(warnOf(result)).not.toMatch(/retained none/);
    });

    it("(batch) surfaces one warning per offending op", async () => {
      await writeProject(baseResearch());
      const result = await researchLogAppend({
        projectPath: dir,
        ops: [
          {
            tool: "record_search",
            query: { surname: "A" },
            outcome: "positive",
            resultsExamined: 2,
            resultsAvailable: 10,
            planItemId: null,
          },
          {
            tool: "fulltext_search",
            query: { text: "B" },
            outcome: "positive",
            resultsExamined: 3,
            resultsAvailable: 7,
            planItemId: null,
          },
          {
            tool: "record_search",
            query: { surname: "C" },
            outcome: "negative",
            resultsExamined: 0,
            resultsAvailable: 0,
            planItemId: null,
          },
        ],
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const retention = result.validation.warnings.filter((w) => /retained none/.test(w));
      expect(retention).toHaveLength(2);
      expect(retention[0]).toMatch(/log_001/);
      expect(retention[1]).toMatch(/log_002/);
    });
  });
});

describe("research_log_append — logging-without-persistence nudge (#1478)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-1478-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const write = async (research: any, tree: any = minimalTree) => {
    await writeProjectFile(join(dir, "research.json"), JSON.stringify(research, null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(tree, null, 2));
  };
  const pos = (n: number) => ({ ...logEntry(n), outcome: "positive" });
  const warnOf = (r: any) => (r.ok ? r.validation.warnings.join(" ") : "");
  const NUDGE = /logged with a positive outcome but no sources or assertions/;

  it("warns once ≥3 positive searches are logged with no sources or assertions", async () => {
    // Two positive searches already logged; this call makes the third.
    await write(baseResearch([pos(1), pos(2)]));
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Ashby" },
      outcome: "positive",
      resultsExamined: 1,
      planItemId: null,
    });
    expect(r.ok).toBe(true);
    expect(warnOf(r)).toMatch(NUDGE);
    expect(warnOf(r)).toContain("3 search(es)");
    // never blocks: the log entry still lands
    const research = JSON.parse(await readFile(join(dir, "research.json"), "utf-8"));
    expect(research.log).toHaveLength(3);
  });

  it("does not count a page image_transcribe logged itself as a positive search (#4721)", async () => {
    const read = (n: number) => ({ ...pos(n), tool: "image_transcribe", written_by: "image_transcribe" });
    await write(baseResearch([read(1), read(2), read(3)]));
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Ashby" },
      outcome: "positive",
      resultsExamined: 1,
      planItemId: null,
    });
    expect(r.ok).toBe(true);
    expect(warnOf(r)).not.toMatch(NUDGE);
  });

  it.each([
    "wiki_search",
    "wiki_read",
    "wikipedia_search",
    "historical_context",
    "source_evaluation",
    "check_warnings",
    "translation",
    "convert_dates",
    "validate_schema",
  ])(
    "does not count %s as a positive search (#3244, #3524)",
    async (tool) => {
      await write(baseResearch([]));
      const op = { tool, query: { query: "Kingsclear" }, outcome: "positive", resultsExamined: 1, planItemId: null, notes: null };
      const r = await researchLogAppend({ projectPath: dir, ops: [op, op, op] });
      expect(r.ok).toBe(true);
      expect(warnOf(r)).not.toMatch(NUDGE);
    },
  );

  it.each(["source_evaluation", "check_warnings", "translation", "validate_schema"])(
    "tells the agent to return the %s report it just logged (#3524)",
    async (tool) => {
      await write(baseResearch([]));
      const op = { tool, query: { request: "x" }, outcome: "positive", resultsExamined: 1, planItemId: null, notes: "the report" };
      const single = await researchLogAppend({ projectPath: dir, ...op });
      expect(single.ok).toBe(true);
      expect((single as any).next).toMatch(/return the report you just logged, in full/);
      const batch = await researchLogAppend({ projectPath: dir, ops: [op] });
      expect((batch as any).next).toMatch(/return the report you just logged, in full/);
    },
  );

  it("hands a convert_dates report back as `replyStart`, to paste as the reply (#4846)", async () => {
    await write(baseResearch([]));
    const op = { tool: "convert_dates", query: { dates: ["15 Feb 1749/50"] }, outcome: "positive", resultsExamined: 1, planItemId: null, notes: "  Original: 15 Feb 1749/50. Converted: 26 Feb 1750.  " };
    const single = await researchLogAppend({ projectPath: dir, ...op });
    expect(single.ok).toBe(true);
    expect((single as any).replyStart).toBe("Original: 15 Feb 1749/50. Converted: 26 Feb 1750.\n\n---");
    expect((single as any).next).toMatch(/starts with `replyStart`, pasted whole and unchanged/);
    const batch = await researchLogAppend({ projectPath: dir, ops: [op] });
    expect((batch as any).replyStart).toBe("Original: 15 Feb 1749/50. Converted: 26 Feb 1750.\n\n---");
    expect((batch as any).next).toMatch(/starts with `replyStart`, pasted whole and unchanged/);
    // No notes to echo: the older reminder, and no `replyStart`.
    const bare = await researchLogAppend({ projectPath: dir, ...op, notes: null });
    expect((bare as any).next).toMatch(/return the report you just logged, in full/);
    expect(bare).not.toHaveProperty("replyStart");
    // Another report tool is not echoed.
    const other = await researchLogAppend({ projectPath: dir, ...op, tool: "translation" });
    expect((other as any).next).toMatch(/return the report you just logged, in full/);
    expect(other).not.toHaveProperty("replyStart");
  });

  it("carries no report reminder for a record search or a reference lookup (#3524)", async () => {
    await write(baseResearch([]));
    for (const tool of ["record_search", "historical_context"]) {
      const op = { tool, query: { query: "Kingsclear" }, outcome: "negative", resultsExamined: 0, planItemId: null, notes: null };
      const single = await researchLogAppend({ projectPath: dir, ...op });
      expect(single.ok).toBe(true);
      expect(single).not.toHaveProperty("next");
      const batch = await researchLogAppend({ projectPath: dir, ops: [op] });
      expect(batch).not.toHaveProperty("next");
    }
  });

  it("does not count reference lookups (#3244), and still counts record searches", async () => {
    const wiki = (n: number) => ({ ...pos(n), tool: "wikipedia_search", query: { query: "Schuylkill County" } });
    await write(baseResearch([wiki(1), wiki(2)]));
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "wikipedia_search",
      query: { query: "Schuylkill County", title: "Schuylkill County, Pennsylvania" },
      outcome: "positive",
      resultsExamined: 1,
      planItemId: null,
      notes: "# Schuylkill County, Pennsylvania\n\nA county in eastern Pennsylvania.",
    });
    expect(r.ok).toBe(true);
    expect(warnOf(r)).not.toMatch(NUDGE);

    await write(baseResearch([pos(1), pos(2)]));
    const r2 = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Ashby" },
      outcome: "positive",
      resultsExamined: 1,
      planItemId: null,
    });
    expect(r2.ok).toBe(true);
    expect(warnOf(r2)).toMatch(NUDGE);
  });

  it("stays silent below the threshold", async () => {
    await write(baseResearch([pos(1)]));
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Ashby" },
      outcome: "positive",
      resultsExamined: 1,
      planItemId: null,
    });
    expect(r.ok).toBe(true);
    expect(warnOf(r)).not.toMatch(NUDGE);
  });

  it("stays silent once a source has been persisted", async () => {
    const validSource = {
      id: "src_001",
      gedcomx_source_description_id: "SD-001",
      citation: "1850 U.S. Census",
      citation_detail: {
        who: "Census enumerator",
        what: "1850 U.S. Census",
        when_created: "1850",
        when_accessed: "2026-01-01",
        where: "Schuylkill County, Pennsylvania",
        where_within: "dwelling 201",
      },
      source_classification: "original",
      repository: "NARA",
      access_date: "2026-01-01",
    };
    const treeWithSD = { persons: [], relationships: [], sources: [{ id: "SD-001", title: "1850 U.S. Census" }] };
    await write({ ...baseResearch([pos(1), pos(2), pos(3)]), sources: [validSource] }, treeWithSD);
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Ashby" },
      outcome: "positive",
      resultsExamined: 1,
      planItemId: null,
    });
    expect(r.ok).toBe(true);
    expect(warnOf(r)).not.toMatch(NUDGE);
  });
});

/**
 * The pre-1880 census check reading the staged search (issue #2735). Every
 * payload is staged by `stageSearchResults` from the real `h4k` response in
 * eval/fixtures, so the rows carry the per-row `collectionTitle` a real staged
 * sidecar has and no `collections` map. A hand-built payload with that map would
 * pass here while the trigger never fired on a real one.
 */
describe("research_log_append — census check on the staged payload (#2735)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-2735-"));
    await writeFile(join(dir, "research.json"), JSON.stringify(baseResearch(), null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(minimalTree, null, 2));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const fixture = JSON.parse(
    readFileSync(
      join(fileURLToPath(new URL(".", import.meta.url)), "../../../../../eval/fixtures/mcp/record-search-whitfield-1850-household.json"),
      "utf-8",
    ),
  );
  const H4K =
    "1 result returned: Amos Whitfield, b. 1817, Georgia, in Pike, Kentucky, 1850. " +
    "Indexed within the Household of Nancy Doss. Birth year and birthplace are exact matches to the subject.";
  const PARISH = "Parish register 1861: baptism of Sarah, in the household of William Mullen.";
  const CENSUS_REFUSAL = /relationship-to-head/;

  /** Stage the fixture response with each row retitled; one row per title. */
  async function stage(titles: string[], tool = "record_search") {
    const row = fixture.response.results[0];
    const response = {
      ...structuredClone(fixture.response),
      results: titles.map((t) => ({ ...structuredClone(row), collectionTitle: t, recordTitle: `Household of Nancy Doss, "${t}"` })),
    };
    const handle = await stageSearchResults({ projectPath: dir, tool, response });
    return handle!.resultsRef;
  }
  const append = (notes: string, stagedResultsRef: string | null, tool = "record_search") =>
    researchLogAppend({
      projectPath: dir,
      tool,
      query: { surname: "Whitfield" },
      outcome: "positive",
      resultsExamined: 1,
      planItemId: null,
      notes,
      stagedResultsRef,
    });
  const errorsOf = (r: any) => (r.ok ? "" : r.errors.join(" "));
  const sidecars = async () => {
    const { readdir } = await import("fs/promises");
    return (await readdir(join(dir, "results"))).filter((f) => f.endsWith(".json"));
  };

  it("refuses h4k's note on an 1850 US census, writing nothing and keeping the staged file", async () => {
    const ref = await stage(["United States Census, 1850"]);
    const r = await append(H4K, ref);
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(CENSUS_REFUSAL);
    expect(await sidecars()).toEqual([]);
    expect(await fileExists(dir, ref)).toBe(true);
    expect(JSON.parse(await readFile(join(dir, "research.json"), "utf-8")).log).toHaveLength(0);
  });

  it.each([
    ["a ./-prefixed", (ref: string) => `./${ref}`],
    ["an absolute", (ref: string) => join(dir, ref)],
  ])("refuses h4k's note when the staged handle is spelled as %s path", async (_label, spell) => {
    const ref = await stage(["United States Census, 1850"]);
    const r = await append(H4K, spell(ref));
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(CENSUS_REFUSAL);
    expect(await sidecars()).toEqual([]);
  });

  it("allows the same note on an England and Wales 1851 census", async () => {
    const r = await append(H4K, await stage(["England and Wales, Census, 1851"]));
    expect(r.ok).toBe(true);
  });

  it("allows the same note on a mixed 1850 and 1880 search", async () => {
    const r = await append(H4K, await stage(["United States Census, 1850", "United States Census, 1880"]));
    expect(r.ok).toBe(true);
  });

  it("allows the parish-register note on an 1850 census search", async () => {
    const r = await append(PARISH, await stage(["United States Census, 1850"]));
    expect(r.ok).toBe(true);
  });

  it("leaves a fulltext_search payload to the note alone", async () => {
    const r = await append(H4K, await stage(["United States Census, 1850"], "fulltext_search"), "fulltext_search");
    expect(r.ok).toBe(true);
  });

  it("leaves an external_links_search payload to the note alone", async () => {
    const r = await append(H4K, await stage(["United States Census, 1850"], "external_links_search"), "external_links_search");
    expect(r.ok).toBe(true);
  });

  it("leaves a nil record_search, which stages nothing, to the note alone", async () => {
    const r = await append(H4K, null);
    expect(r.ok).toBe(true);
  });

  it("reports finalize's own error for a missing staged file, not the census refusal", async () => {
    const r = await append(H4K, `${STAGING_SUBDIR}/does-not-exist.json`);
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/is not in results\/\.staging\/ — each staged ref can be logged once/);
    expect(errorsOf(r)).not.toMatch(CENSUS_REFUSAL);
  });

  it("reports finalize's error for a reused finalized sidecar, not the census refusal", async () => {
    const first = await append(`${H4K} Family structure inferred, not stated.`, await stage(["United States Census, 1850"]));
    expect(first.ok).toBe(true);
    const r = await append(H4K, (first as any).resultsRef);
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/is not inside results\/\.staging/);
    expect(errorsOf(r)).not.toMatch(CENSUS_REFUSAL);
  });

  it("refuses op 1 of a batch before op 0 consumes its staged file", async () => {
    const ok0 = await stage(["England and Wales, Census, 1851"]);
    const bad1 = await stage(["United States Census, 1850"]);
    const op = (notes: string, ref: string) => ({
      tool: "record_search",
      query: { surname: "Whitfield" },
      outcome: "positive",
      resultsExamined: 1,
      notes,
      stagedResultsRef: ref,
    });
    const r = await researchLogAppend({ projectPath: dir, ops: [op(H4K, ok0), op(H4K, bad1)] });
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/^ops\[1\]: .*relationship-to-head/);
    expect(await fileExists(dir, ok0)).toBe(true);
    expect(await fileExists(dir, bad1)).toBe(true);
    expect(await sidecars()).toEqual([]);
  });
});

describe("research_log_append — a British payload supplies the census jurisdiction (#3409)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-3409-"));
    await writeFile(join(dir, "research.json"), JSON.stringify(baseResearch(), null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(minimalTree, null, 2));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const JOB = "1851 census, Trowbridge: Job Purnell head of household, wife Ann.";
  const BRIERLEY = "Abel Brierley, b. 1858 Cheshire (1861 census, Abel's household). Father James Brierley, mother Mary.";
  const PURNELL_1841 =
    "1841 census: Household of Samuell Purnell, Thomas Street, Trowbridge. Members: Elizabeth Purnell (wife), Job Purnell (son).";
  const US_1860 = "1860 US census, Ohio: John Smith with wife Mary.";
  const CENSUS_REFUSAL = /relationship-to-head/;

  const stageSearch = async (titles: string[]) =>
    (await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: { results: titles.map((t, i) => ({ recordId: `ark:/61903/1:1:R${i}`, collectionTitle: t })) },
    }))!.resultsRef;
  const stageRead = async (collection: string) =>
    (await stageSearchResults({
      projectPath: dir,
      tool: "record_read",
      response: {
        query: { recordId: "ark:/61903/1:1:JOB1" },
        results: [
          {
            recordId: "ark:/61903/1:1:JOB1",
            gedcomx: {
              persons: [],
              sources: [
                { id: "sd_c_1493745", title: collection },
                { id: "sd_p_1", title: `Job Purnell, "${collection}"` },
              ],
            },
          },
        ],
      },
    }))!.resultsRef;
  const append = (notes: string, stagedResultsRef: string | null, tool = "record_search") =>
    researchLogAppend({
      projectPath: dir,
      tool,
      query: tool === "record_read" ? { recordId: "ark:/61903/1:1:JOB1" } : { surname: "Purnell" },
      outcome: "positive",
      resultsExamined: 1,
      planItemId: null,
      notes,
      stagedResultsRef,
    });
  const errorsOf = (r: any) => (r.ok ? "" : r.errors.join(" "));

  it("accepts an unqualified 1851 note on England 1851 rows", async () => {
    const r = await append(JOB, await stageSearch(["England and Wales, Census, 1851"]));
    expect(errorsOf(r)).toBe("");
  });

  it("accepts the Brierley note on England 1871 census + Cheshire school records rows", async () => {
    const r = await append(
      BRIERLEY,
      await stageSearch(["England and Wales, Census, 1871", "England, Cheshire, School Records, 1796-1950"]),
    );
    expect(errorsOf(r)).toBe("");
  });

  it("accepts the 1851 note on a staged record_read whose sd_c_ source is England 1851", async () => {
    const r = await append(JOB, await stageRead("England and Wales, Census, 1851"), "record_read");
    expect(errorsOf(r)).toBe("");
  });

  it("still refuses the 1851 note on a staged record_read whose sd_c_ source is US", async () => {
    const r = await append(JOB, await stageRead("United States Census, 1850"), "record_read");
    expect(errorsOf(r)).toMatch(CENSUS_REFUSAL);
  });

  it("still refuses the 1851 note with no payload", async () => {
    const r = await append(JOB, null);
    expect(errorsOf(r)).toMatch(CENSUS_REFUSAL);
  });

  it.each([
    ["US 1850 rows", ["United States Census, 1850"]],
    ["mixed England + US rows", ["England and Wales, Census, 1851", "United States Census, 1850"]],
  ])("still refuses the 1851 note on %s", async (_l, titles) => {
    const r = await append(JOB, await stageSearch(titles));
    expect(errorsOf(r)).toMatch(CENSUS_REFUSAL);
  });

  it("still refuses the 1841 note on England 1841 rows, in British words", async () => {
    const r = await append(PURNELL_1841, await stageSearch(["England and Wales, Census, 1841"]));
    expect(errorsOf(r)).toMatch(/pre-1851 British census.*relationship-to-head/);
  });

  it("still refuses an explicitly US 1860 note on England rows", async () => {
    const r = await append(US_1860, await stageSearch(["England and Wales, Census, 1851"]));
    expect(errorsOf(r)).toMatch(/pre-1880 US census.*relationship-to-head/);
  });
});

async function fileExists(dir: string, rel: string) {
  return access(join(dir, rel)).then(() => true, () => false);
}

/** The nil-escalation note (issue #2735, merged from #2789). */
describe("research_log_append — nil-escalation note (#2735)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-escalate-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function project(log: any[], opts: { recordType?: string; status?: string } = {}) {
    return {
      ...baseResearch(log),
      questions: [
        {
          id: "q_001",
          question: "Who were the parents of Patrick Flynn (b. ~1845)?",
          rationale: "Primary research objective.",
          selection_basis: "objective_decomposition",
          priority: "high",
          status: opts.status ?? "in_progress",
          depends_on: [],
          unblocks: [],
          created: "2026-05-04",
          resolved: null,
          resolution_assertion_ids: [],
          search_stop: { stopped_because: null, justification: null, log_entry_ids: [], stop_criteria: null, not_reached: [] },
        },
      ],
      plans: [
        {
          id: "pl_001",
          question_id: "q_001",
          status: "active",
          created: "2026-05-04",
          items: [
            {
              id: "pli_001",
              sequence: 1,
              record_type: opts.recordType ?? "census",
              jurisdiction: "Schuylkill County, Pennsylvania",
              date_range: "1850",
              repository: "FamilySearch",
              rationale: "The 1850 census places Patrick in a household.",
              fallback_for: null,
              status: "in_progress",
            },
          ],
        },
      ],
    };
  }
  const nil = (n: number, extra: any = {}) => ({ ...logEntry(n), plan_item_id: "pli_001", ...extra });
  async function write(research: any) {
    await writeFile(join(dir, "research.json"), JSON.stringify(research, null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(minimalTree, null, 2));
  }
  const nilOp = (surname = "Flynn", tool = "record_search") => ({
    tool,
    query: { surname, givenName: "Patrick" },
    outcome: "negative",
    resultsExamined: 0,
    planItemId: "pli_001",
  });
  const logNil = (op: any = nilOp()) => researchLogAppend({ projectPath: dir, ...op });
  const ESCALATE = /escalation trigger has fired/;

  it("fires on the third nil against a census plan item with its question open", async () => {
    await write(project([nil(1), nil(2)]));
    const r: any = await logNil();
    expect(r.ok).toBe(true);
    expect(r.escalationDue).toMatch(ESCALATE);
    expect(r.escalationDue).toContain("3 FamilySearch searches for census plan item pli_001");
    expect(r.escalationDue).toContain("not a sign of an expired session");
  });

  it("fires on a batch that logs the three nils at once", async () => {
    await write(project([]));
    const r: any = await researchLogAppend({
      projectPath: dir,
      ops: [nilOp("Flynn"), nilOp("Flinn"), nilOp("Flyn", "fulltext_search")],
    });
    expect(r.ok).toBe(true);
    expect(r.escalationDue).toMatch(ESCALATE);
  });

  it("matches the census record type whatever its case", async () => {
    await write(project([nil(1), nil(2)], { recordType: " Census" }));
    expect(((await logNil()) as any).escalationDue).toMatch(ESCALATE);
  });

  it("is not silenced by a page image_transcribe logged itself (#4721)", async () => {
    const read = nil(3, { tool: "image_transcribe", written_by: "image_transcribe", outcome: "positive", results_examined: 1 });
    await write(project([nil(1), nil(2), read]));
    expect(((await logNil()) as any).escalationDue).toMatch(ESCALATE);
  });

  it("does not count a search that had results it left unexamined", async () => {
    await write(project([nil(1), nil(2, { results_available: 450 })]));
    expect(((await logNil()) as any).escalationDue).toBeUndefined();
  });

  it("names every census plan item a batch brings to the threshold", async () => {
    const research: any = project([nil(1), nil(2), nil(3, { plan_item_id: "pli_002" }), nil(4, { plan_item_id: "pli_002" })]);
    research.plans[0].items.push({ ...research.plans[0].items[0], id: "pli_002", sequence: 2 });
    await write(research);
    const r: any = await researchLogAppend({
      projectPath: dir,
      ops: [nilOp("Flinn"), { ...nilOp("Flyn"), planItemId: "pli_002" }],
    });
    expect(r.ok).toBe(true);
    expect(r.escalationDue).toContain("census plan item pli_001");
    expect(r.escalationDue).toContain("census plan item pli_002");
  });

  describe("the tool-written nil dedupe (issue #4527)", () => {
    // The entry record_search wrote for itself: same query and plan item as nilOp().
    const written = (extra: any = {}) =>
      nil(1, { written_by: "record_search", query: { surname: "Flynn", givenName: "Patrick" }, ...extra });

    it("answers an identical hand-logged nil with the entry the tool wrote", async () => {
      await write(project([written()]));
      const r: any = await logNil();
      expect(r.ok).toBe(true);
      expect(r.logId).toBe("log_001");
      expect(r.alreadyLogged).toBe(true);
    });

    it("names the nil search, not a stagedResultsRef the op never sent", async () => {
      await write(project([written()]));
      const r: any = await logNil();
      const warning = r.validation.warnings.join(" ");
      expect(warning).toContain("record_search already logged this nil search as log_001");
      expect(warning).not.toContain("stagedResultsRef");
    });

    // A query plus a plan item names a SHAPE that is deliberately re-run, not one
    // search. So a re-send claiming a different result is a second search event
    // and must be written; swallowing it files a positive under the old negative.
    it("writes a later positive on the same query instead of returning the nil", async () => {
      await write(project([written()]));
      const r: any = await logNil({ ...nilOp(), outcome: "positive", resultsExamined: 12 });
      expect(r.ok).toBe(true);
      expect(r.logId).toBe("log_002");
      expect(r.alreadyLogged ?? false).toBe(false);
    });

    it("writes a re-send that examined rows even if it still calls itself negative", async () => {
      await write(project([written()]));
      const r: any = await logNil({ ...nilOp(), resultsExamined: 3 });
      expect(r.ok).toBe(true);
      expect(r.logId).toBe("log_002");
    });

    // The tool writes at the moment of the nil, before the agent knows the
    // variants are exhausted. That conclusion arrives only on a later hand-log.
    it("writes a re-log carrying notes the tool's entry does not have", async () => {
      await write(project([written()]));
      const notes = "FamilySearch spelling variants exhausted; escalate to Ancestry.";
      const r: any = await logNil({ ...nilOp(), notes });
      expect(r.ok).toBe(true);
      expect(r.logId).toBe("log_002");
      const after = JSON.parse(await readFile(join(dir, "research.json"), "utf-8"));
      expect(after.log.at(-1).notes).toBe(notes);
    });

    it("still dedupes when the note only repeats what the entry already says", async () => {
      const notes = "Checking the 1850 census.";
      await write(project([written({ notes })]));
      const r: any = await logNil({ ...nilOp(), notes });
      expect(r.logId).toBe("log_001");
      expect(r.alreadyLogged).toBe(true);
    });

    it("does not dedupe a different query on the same plan item", async () => {
      await write(project([written()]));
      const r: any = await logNil(nilOp("Flinn"));
      expect(r.logId).toBe("log_002");
    });

    it("refuses a batch op's forged `writtenBy` rather than stamping it", async () => {
      await write(project([]));
      const r: any = await researchLogAppend({
        projectPath: dir,
        ops: [{ ...nilOp(), writtenBy: "record_search" } as any],
      });
      expect(r.ok).toBe(true);
      const after = JSON.parse(await readFile(join(dir, "research.json"), "utf-8"));
      expect(after.log.at(-1).written_by).toBeUndefined();
    });

    // A forged stamp is not merely a false provenance line: it makes the entry a
    // dedupe target, so the agent's own next genuine nil is answered with it and
    // never written — the swallowed negative the dedupe exists to avoid.
    it("leaves a later genuine nil writable after a forged stamp attempt", async () => {
      await write(project([]));
      await researchLogAppend({
        projectPath: dir,
        ops: [{ ...nilOp(), writtenBy: "record_search" } as any],
      });
      const r: any = await logNil();
      expect(r.ok).toBe(true);
      expect(r.alreadyLogged ?? false).toBe(false);
      expect(r.logId).toBe("log_002");
    });
  });

  describe("planRationale, on the first nil for a plan item", () => {
    const RATIONALE = "The 1850 census places Patrick in a household.";

    it("quotes the plan item's rationale and says to search what it names first", async () => {
      await write(project([]));
      const r: any = await logNil();
      expect(r.ok).toBe(true);
      expect(r.planRationale).toContain("first search for plan item pli_001 to find nothing");
      expect(r.planRationale).toContain(`"${RATIONALE}"`);
      expect(r.planRationale).toContain("search that next, before any other retry");
      expect(r.planRationale).toContain("does not end the search");
      expect(r.escalationDue).toBeUndefined();
    });

    it("quotes a rationale holding replacement patterns as written", async () => {
      const research: any = project([]);
      const odd = "Paid $& and $' and $` and $$ and $1 for the bounty land.";
      research.plans[0].items[0].rationale = odd;
      await write(research);
      expect(((await logNil()) as any).planRationale).toContain(`"${odd}"`);
    });

    it("fires for any record type, not only a census", async () => {
      await write(project([], { recordType: "probate" }));
      expect(((await logNil()) as any).planRationale).toContain(RATIONALE);
    });

    it("fires once for a batch whose nils are the item's first", async () => {
      await write(project([]));
      const r: any = await researchLogAppend({ projectPath: dir, ops: [nilOp("Flynn"), nilOp("Flinn")] });
      expect(r.ok).toBe(true);
      expect(r.planRationale.match(/first search for plan item/g)).toHaveLength(1);
    });

    it("stays silent once the plan item already has a nil", async () => {
      await write(project([nil(1)]));
      expect(((await logNil()) as any).planRationale).toBeUndefined();
    });

    it("stays silent when the plan item has already found something", async () => {
      await write(project([nil(1, { outcome: "positive", results_examined: 1 })]));
      expect(((await logNil()) as any).planRationale).toBeUndefined();
    });

    it("is not silenced by a page image_transcribe logged itself (#4721)", async () => {
      await write(project([nil(1, { tool: "image_transcribe", written_by: "image_transcribe", outcome: "positive", results_examined: 1 })]));
      expect(((await logNil()) as any).planRationale).toContain(RATIONALE);
    });

    it("stays silent for a search that had results it left unexamined", async () => {
      await write(project([]));
      const r: any = await researchLogAppend({ projectPath: dir, ...nilOp(), resultsAvailable: 450 });
      expect(r.ok).toBe(true);
      expect(r.planRationale).toBeUndefined();
    });

    it("stays silent when the rationale is blank", async () => {
      const research: any = project([]);
      research.plans[0].items[0].rationale = "   ";
      await write(research);
      const r: any = await logNil();
      expect(r.ok).toBe(true);
      expect(r.planRationale).toBeUndefined();
    });

    it("stays silent when the search serves no plan item", async () => {
      await write(project([]));
      const adhoc: any = await researchLogAppend({ projectPath: dir, ...nilOp(), planItemId: null });
      expect(adhoc.ok).toBe(true);
      expect(adhoc.planRationale).toBeUndefined();
    });
  });

  it("stays silent at the second nil", async () => {
    await write(project([nil(1)]));
    const r: any = await logNil();
    expect(r.ok).toBe(true);
    expect(r.escalationDue).toBeUndefined();
  });

  it("stays silent for a probate plan item, whose nil is an index-coverage gap", async () => {
    await write(project([nil(1), nil(2)], { recordType: "probate" }));
    expect(((await logNil()) as any).escalationDue).toBeUndefined();
  });

  it("stays silent once a search against the plan item found something", async () => {
    await write(project([nil(1), nil(2), nil(3, { outcome: "positive", results_examined: 1 })]));
    expect(((await logNil()) as any).escalationDue).toBeUndefined();
  });

  it("stays silent once the plan item has been escalated to an external site", async () => {
    const external = nil(3, {
      tool: "external_site",
      outcome: "partial",
      external_site: { site: "ancestry", url_generated: "https://www.ancestry.com/search/", capture_received: false },
    });
    await write(project([nil(1), nil(2), external]));
    expect(((await logNil()) as any).escalationDue).toBeUndefined();
  });

  it.each(["resolved", "exhaustive_declared"])("stays silent when the question is %s", async (status) => {
    await write(project([nil(1), nil(2)], { status }));
    expect(((await logNil()) as any).escalationDue).toBeUndefined();
  });

  it("stays silent for an ad-hoc search with no plan item", async () => {
    await write(project([nil(1, { plan_item_id: null }), nil(2, { plan_item_id: null })]));
    expect(((await logNil({ ...nilOp(), planItemId: null })) as any).escalationDue).toBeUndefined();
  });

  it("does not count nil external_links_search fetches toward the trigger", async () => {
    await write(project([nil(1, { tool: "external_links_search" }), nil(2, { tool: "external_links_search" })]));
    expect(((await logNil()) as any).escalationDue).toBeUndefined();
  });

  it("stays silent when this call logs no nil, even past the threshold", async () => {
    await write(project([nil(1), nil(2), nil(3)]));
    const r: any = await logNil({ ...nilOp(), tool: "record_read", query: { recordId: "ark:/61903/1:1:X" } });
    expect(r.ok).toBe(true);
    expect(r.escalationDue).toBeUndefined();
  });
});

describe("research_log_append — a query may not claim a filter its search never sent (#1779)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-1779-"));
    await writeFile(join(dir, "research.json"), JSON.stringify(baseResearch(), null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(minimalTree, null, 2));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // What record_search's echoQuery stages for a surname + place call, plumbing included.
  const SENT = {
    surname: "Flynn",
    givenName: "Mary",
    marriagePlace: "Pennsylvania",
    projectPath: "/tmp/p",
    subjectId: "I1",
  };
  // `null` stages a payload with no `query` at all.
  async function stage(query: Record<string, unknown> | null = SENT, tool = "record_search") {
    const response: Record<string, unknown> = { results: [{ recordId: "R1" }] };
    if (query !== null) response.query = query;
    const handle = await stageSearchResults({ projectPath: dir, tool, response });
    return handle!.resultsRef;
  }
  const op = (query: unknown, stagedResultsRef: string | null, tool = "record_search") => ({
    tool,
    query,
    outcome: "positive",
    resultsExamined: 1,
    resultsAvailable: 1,
    planItemId: null,
    stagedResultsRef,
  });
  const append = (query: unknown, ref: string | null, tool = "record_search") =>
    researchLogAppend({ projectPath: dir, ...op(query, ref, tool) } as any);
  const errorsOf = (r: any) => (r.ok ? "" : r.errors.join(" "));
  const logOf = async () => JSON.parse(await readFile(join(dir, "research.json"), "utf-8")).log;
  const sidecars = async () => {
    const { readdir } = await import("fs/promises");
    try {
      return (await readdir(join(dir, "results"))).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
  };

  it("refuses a recordType the staged record_search never sent, writing nothing and keeping the staged file", async () => {
    const ref = await stage();
    const r = await append({ surname: "Flynn", givenName: "Mary", recordType: "marriage" }, ref);
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toContain('`recordType: "marriage"`');
    expect(errorsOf(r)).toMatch(/sent no `recordType` filter/);
    expect(await fileExists(dir, ref)).toBe(true);
    expect(await sidecars()).toEqual([]);
    expect(await logOf()).toHaveLength(0);
  });

  it("names every never-sent key in one refusal", async () => {
    const r = await append({ surname: "Flynn", recordType: "marriage", recordCountry: "United States" }, await stage());
    expect(errorsOf(r)).toContain('`recordType: "marriage"`');
    expect(errorsOf(r)).toContain('`recordCountry: "United States"`');
    expect(errorsOf(r)).toMatch(/drop those keys/);
  });

  it("refuses a stringified query the same way", async () => {
    const r = await append(JSON.stringify({ surname: "Flynn", recordType: "marriage" }), await stage());
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/sent no `recordType` filter/);
  });

  it("refuses in a batch before any op is applied, so no op's staged file is consumed", async () => {
    const good = await stage();
    const bad = await stage();
    const r: any = await researchLogAppend({
      projectPath: dir,
      ops: [op({ surname: "Flynn" }, good), op({ surname: "Flynn", recordType: "marriage" }, bad)],
    } as any);
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/^ops\[1\]: query claims/);
    expect(await fileExists(dir, good)).toBe(true);
    expect(await fileExists(dir, bad)).toBe(true);
    expect(await logOf()).toHaveLength(0);
  });

  it("refuses a fulltext_search key the staged fulltext_search never sent", async () => {
    const ref = await stage({ keywords: "Flynn Doyle" }, "fulltext_search");
    const r = await append({ keywords: "Flynn Doyle", place: "Pennsylvania" }, ref, "fulltext_search");
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/fulltext_search call that staged this response sent no `place` filter/);
  });

  it.each([
    ["a key sent with a different value", { surname: "Flynn", marriagePlace: "Pennsylvania, United States" }],
    ["a descriptive key the tool has no parameter for", { surname: "Flynn", collection: "PA marriages", name: "Mary Flynn" }],
    ["host plumbing", { surname: "Flynn", projectPath: "/elsewhere", subjectId: "I9" }],
    ["paging controls the call left at their defaults", { surname: "Flynn", offset: 0, count: 50 }],
    ["an exact-match flag left at its false default", { surname: "Flynn", surnameExact: false, birthYearExact: false }],
    ["a null value", { surname: "Flynn", recordType: null }],
    ["an empty-string value", { surname: "Flynn", recordType: "" }],
    ["an empty query", {}],
    ["a query that echoes the call", { surname: "Flynn", givenName: "Mary", marriagePlace: "Pennsylvania" }],
  ])("accepts %s", async (_label, query) => {
    const r = await append(query, await stage());
    expect(errorsOf(r)).toBe("");
    expect(r.ok).toBe(true);
    expect((await logOf())[0].query).toEqual(query);
  });

  it("accepts the alternate-name half record_search auto-paired, which it did send", async () => {
    const ref = await stage({ surname: "Smith", givenName: "John", surnameAlt: "Smyth" });
    const r = await append({ surname: "Smith", givenName: "John", surnameAlt: "Smyth", givenNameAlt: "John" }, ref);
    expect(errorsOf(r)).toBe("");
  });

  it("still refuses an exact-match flag claimed true that the call never sent", async () => {
    const r = await append({ surname: "Flynn", surnameExact: true }, await stage());
    expect(errorsOf(r)).toMatch(/sent no `surnameExact` filter/);
  });

  it("accepts an omitted query and fills it from the staged search, plumbing stripped", async () => {
    const r = await append(undefined, await stage());
    expect(r.ok).toBe(true);
    expect((await logOf())[0].query).toEqual({ surname: "Flynn", givenName: "Mary", marriagePlace: "Pennsylvania" });
  });

  it("does not judge an entry with no staged handle — a nil search stages nothing", async () => {
    const r = await researchLogAppend({
      projectPath: dir,
      ...op({ surname: "Flynn", recordType: "marriage" }, null),
      outcome: "negative",
      resultsExamined: 0,
      resultsAvailable: 0,
    } as any);
    expect(r.ok).toBe(true);
  });

  it("does not judge a staged payload that carries no query", async () => {
    const r = await append({ surname: "Flynn", recordType: "marriage" }, await stage(null));
    expect(errorsOf(r)).toBe("");
    expect(r.ok).toBe(true);
  });

  it("does not judge a producer that stages no echoed inputs", async () => {
    const ref = await stage({ standardPlace: "Schuylkill" }, "external_links_search");
    const r = await append({ standardPlace: "Schuylkill", host: "ancestry.com" }, ref, "external_links_search");
    expect(errorsOf(r)).toBe("");
  });
});

describe("research_log_append — a mis-copied stagedResultsRef (resolveStagedRef)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-ref-"));
    await writeFile(join(dir, "research.json"), JSON.stringify(baseResearch(), null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(minimalTree, null, 2));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const exists = async (rel: string) => access(join(dir, rel)).then(() => true, () => false);
  const stage = async (surname: string) =>
    (await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: { query: { surname }, results: [{ recordId: surname }] },
    }))!.resultsRef;
  // One character dropped from the UUID, the shape the corpus scan found most.
  const slip = (ref: string) => ref.replace(/(-[0-9a-f]{4})([0-9a-f])/, "$1");

  it("logs the one staged file a near-copy names, says so, and consumes it", async () => {
    const good = await stage("Flynn");
    const bad = slip(good);
    expect(bad).not.toBe(good);
    const result: any = await researchLogAppend({
      projectPath: dir, tool: "record_search", outcome: "positive", resultsExamined: 1, stagedResultsRef: bad,
    } as any);
    expect(result.ok).toBe(true);
    expect(result.validation.warnings.join(" ")).toContain(`stagedResultsRef '${bad}' matched no staged file; used '${good}'`);
    expect(await exists(good)).toBe(false);
    expect(await exists(result.resultsRef)).toBe(true);
  });

  it("corrects inside a batch, where 10 of the 11 corpus slips happened", async () => {
    const a = await stage("Flynn");
    const b = await stage("Kelly");
    const bare = b.split("/").pop()!;
    const result: any = await researchLogAppend({
      projectPath: dir,
      ops: [
        { tool: "record_search", outcome: "positive", resultsExamined: 1, stagedResultsRef: a },
        { tool: "record_search", outcome: "positive", resultsExamined: 1, stagedResultsRef: bare },
      ],
    } as any);
    expect(result.ok).toBe(true);
    expect(result.validation.warnings.join(" ")).toContain(`ops[1].stagedResultsRef '${bare}' matched no staged file; used '${b}'`);
    expect(await exists(a)).toBe(false);
    expect(await exists(b)).toBe(false);
  });

  it("still refuses two ops that resolve to the same staged file", async () => {
    const good = await stage("Flynn");
    const result: any = await researchLogAppend({
      projectPath: dir,
      ops: [
        { tool: "record_search", outcome: "positive", resultsExamined: 1, stagedResultsRef: good },
        { tool: "record_search", outcome: "positive", resultsExamined: 1, stagedResultsRef: slip(good) },
      ],
    } as any);
    expect(result.ok).toBe(false);
    expect(await exists(good)).toBe(true);
  });
});

/** A log entry against a superseded plan's item is refused (issue #2155). */
describe("research_log_append — superseded plan items (#2155)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-superseded-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const item = (id: string, sequence: number, status: string, record_type = "census") => ({
    id,
    sequence,
    record_type,
    jurisdiction: "Schuylkill County, Pennsylvania",
    date_range: "1850-1880",
    repository: "FamilySearch",
    rationale: "Places Patrick in a household.",
    fallback_for: null,
    status,
  });
  const plan = (id: string, status: string, items: any[], question_id = "q_001") => ({
    id,
    question_id,
    status,
    created: "2026-05-04",
    items,
  });
  function project(plans: any[]) {
    return {
      ...baseResearch(),
      questions: [
        {
          id: "q_001",
          question: "Who were the parents of Patrick Flynn (b. ~1845)?",
          rationale: "Primary research objective.",
          selection_basis: "objective_decomposition",
          priority: "high",
          status: "in_progress",
          depends_on: [],
          unblocks: [],
          created: "2026-05-04",
          resolved: null,
          resolution_assertion_ids: [],
          search_stop: { stopped_because: null, justification: null, log_entry_ids: [], stop_criteria: null, not_reached: [] },
        },
      ],
      plans,
    };
  }
  const replanned = () =>
    project([
      plan("pl_001", "superseded", [item("pli_001", 1, "planned")]),
      plan("pl_002", "active", [
        item("pli_002", 1, "completed"),
        item("pli_003", 2, "planned", "probate"),
      ]),
    ]);
  async function write(research: any) {
    await writeFile(join(dir, "research.json"), JSON.stringify(research, null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(minimalTree, null, 2));
  }
  const op = (planItemId: string | null) => ({
    tool: "record_search",
    query: { surname: "Flynn", givenName: "Patrick" },
    outcome: "negative",
    resultsExamined: 0,
    planItemId,
  });
  const logged = async () => JSON.parse(await readFile(join(dir, "research.json"), "utf-8")).log;

  it("refuses an item on a superseded plan and names the active plan's next item", async () => {
    await write(replanned());
    const r: any = await researchLogAppend({ projectPath: dir, ...op("pli_001") } as any);
    expect(r.ok).toBe(false);
    const msg = r.errors.join("\n");
    expect(msg).toContain("planItemId 'pli_001' belongs to plan pl_001, which is superseded");
    expect(msg).toContain("The active plan for question q_001 is pl_002");
    expect(msg).toContain("its next open item is 'pli_003' (probate)");
    expect(await logged()).toEqual([]);
  });

  it("still accepts the active plan's own item", async () => {
    await write(replanned());
    const r: any = await researchLogAppend({ projectPath: dir, ...op("pli_003") } as any);
    expect(r.ok).toBe(true);
    expect((await logged()).map((e: any) => e.plan_item_id)).toEqual(["pli_003"]);
  });

  it("accepts a completed plan's item, the case the corpus replay found with no active plan", async () => {
    await write(project([plan("pl_001", "completed", [item("pli_001", 1, "completed")])]));
    const r: any = await researchLogAppend({ projectPath: dir, ...op("pli_001") } as any);
    expect(r.ok).toBe(true);
  });

  it("accepts a null planItemId on a replanned project", async () => {
    await write(replanned());
    const r: any = await researchLogAppend({ projectPath: dir, ...op(null) } as any);
    expect(r.ok).toBe(true);
  });

  it("names an in-progress item ahead of a planned one", async () => {
    const research = replanned();
    research.plans[1].items.push(item("pli_004", 3, "in_progress", "land"));
    await write(research);
    const r: any = await researchLogAppend({ projectPath: dir, ...op("pli_001") } as any);
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toContain("its next open item is 'pli_004' (land)");
  });

  it("says so when the question has no active plan", async () => {
    await write(project([plan("pl_001", "superseded", [item("pli_001", 1, "planned")])]));
    const r: any = await researchLogAppend({ projectPath: dir, ...op("pli_001") } as any);
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toContain("Question q_001 has no active plan");
  });

  it("says so when the active plan has no open item", async () => {
    const research = replanned();
    research.plans[1].items[1].status = "completed";
    await write(research);
    const r: any = await researchLogAppend({ projectPath: dir, ...op("pli_001") } as any);
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toContain("none of its items is planned or in progress");
  });

  it("refuses the whole batch when one op targets a superseded item", async () => {
    await write(replanned());
    const r: any = await researchLogAppend({ projectPath: dir, ops: [op("pli_003"), op("pli_001")] } as any);
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/ops\[1\].*pli_001.*superseded/s);
    expect(await logged()).toEqual([]);
  });
});

describe("research_log_append — wholly JSON-escaped notes are decoded (#3414)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-3414-"));
    await writeFile(join(dir, "research.json"), JSON.stringify(baseResearch(), null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(minimalTree, null, 2));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const TABLE = [
    "| Name | Age | Born |",
    "|---|---|---|",
    "| Amos Whitfield | 33 | Georgia |",
    "| Nancy Whitfield | 30 | Kentucky |",
    "",
    "1850 US census, Pike County: Amos Whitfield household with wife Nancy.",
  ].join("\n");
  const HEDGE = "Family structure inferred from listing order, not stated.";
  /** What the model sent: the string body of JSON.stringify, so `\n` is two characters. */
  const escaped = (s: string) => JSON.stringify(s).slice(1, -1);
  const append = (notes: string | null | undefined) =>
    researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      query: { surname: "Whitfield" },
      outcome: "positive",
      resultsExamined: 2,
      planItemId: null,
      notes,
    });
  const storedNotes = async () =>
    JSON.parse(await readFile(join(dir, "research.json"), "utf-8")).log.map((e: any) => e.notes);

  describe("unescapeJsonNotes", () => {
    it.each([
      ["\\n escapes", String.raw`| a |\n| b |\n| c |`, "| a |\n| b |\n| c |"],
      ["\\\" escapes", String.raw`| \"Jack\" |\n| b |\n| c |`, '| "Jack" |\n| b |\n| c |'],
      ["\\t escapes", String.raw`| a\tx |\n| b |\n| c |`, "| a\tx |\n| b |\n| c |"],
      ["a \\u2014 em dash", String.raw`## Pike \u2014 1850\n| a |\n| b |`, "## Pike \u2014 1850\n| a |\n| b |"],
      ["a whole household table", escaped(`${TABLE}\n${HEDGE}`), `${TABLE}\n${HEDGE}`],
      // Partly escaped: the newlines are escaped, something else is not.
      ["a raw unescaped quote", String.raw`| Name |\n|---|\n| John "Jack" Smith |`, '| Name |\n|---|\n| John "Jack" Smith |'],
      ["a raw tab", String.raw`| Name |\n|---|\n| A` + "\t" + "B |", "| Name |\n|---|\n| A\tB |"],
      ["a markdown \\| escape, kept", String.raw`| a |\n|---|\n| x \| y |`, "| a |\n|---|\n| x \\| y |"],
      ["a \\' escape, kept", String.raw`| a |\n|---|\n| O\'Brien |`, "| a |\n|---|\n| O\\'Brien |"],
      ["\\* and \\_ escapes, kept", String.raw`| a |\n|---|\n| \*illegible\* John\_Smith |`, "| a |\n|---|\n| \\*illegible\\* John\\_Smith |"],
      ["a lone trailing backslash, kept", String.raw`| a |\n| b |\n| c |` + "\\", "| a |\n| b |\n| c |\\"],
      ["an escaped backslash, decoded once", String.raw`| C:\\notes |\n| b |\n| c |`, "| C:\\notes |\n| b |\n| c |"],
      ["a table escaped twice", String.raw`| a |\\n| b |\\n| c |`, "| a |\n| b |\n| c |"],
      ["the string's own closing quote, dropped", String.raw`| a |\n| \"b\" |\n${HEDGE}"`, `| a |\n| "b" |\n${HEDGE}`],
      ["a raw quote pair at the end, kept", String.raw`| a |\n|---|\n| John "Jack"`, '| a |\n|---|\n| John "Jack"'],
      ["a table with one real trailing newline", String.raw`| a |\n| b |\n| c |` + "\n", "| a |\n| b |\n| c |\n"],
      ["a table with one real leading newline", "\n" + String.raw`| a |\n| b |\n| c |`, "\n| a |\n| b |\n| c |"],
      ["an escaped heading-only note", String.raw`# Dixon, Virginia\n## 1850\nOne household.`, "# Dixon, Virginia\n## 1850\nOne household."],
    ])("decodes %s", (_label, input, want) => {
      expect(unescapeJsonNotes(input)).toBe(want);
    });

    it.each([
      // Without the real-newline guard the two `\n|` / `\n#` here would decode.
      ["a note with real newlines and literal \\n| inside", "| a |\n| b |\n" + String.raw`split on \n| then \n# here`],
      ["no escapes at all", "Amos Whitfield, b. 1817, Georgia."],
      ["a Windows path with \\n \\f \\t segments", String.raw`Image saved at C:\new\folder\table.png`],
      ["another Windows path", String.raw`See C:\temp\new\b.txt`],
      ["prose naming the \\n sequence", String.raw`The transcription marks line breaks as \n in the source text`],
      ["prose naming \\n and \\t", String.raw`Split on the pattern \n and \t only`],
      ["escaped prose with no table or heading", String.raw`a\nb\nc`],
      ["a single literal \\n before a pipe", String.raw`Rows were split on \n| in the export`],
      ["an escaped tab with no \\n", String.raw`a\tb`],
      // Its only quote mark ends it, so only the escaped-table check stops the trailing-quote drop.
      ["a plain note ending in its only quote mark", 'Edmund Dixon, height recorded as 5 ft 11"'],
      ["the empty string", ""],
    ])("leaves %s unchanged", (_label, input) => {
      expect(unescapeJsonNotes(input)).toBe(input);
    });

    it("passes null and undefined through", () => {
      expect(unescapeJsonNotes(null)).toBeNull();
      expect(unescapeJsonNotes(undefined)).toBeUndefined();
    });
  });

  it("stores the decoded table, with real newlines, from a single call", async () => {
    const r = await append(escaped(`${TABLE}\n${HEDGE}`));
    expect(r.ok).toBe(true);
    const [notes] = await storedNotes();
    expect(notes).toBe(`${TABLE}\n${HEDGE}`);
    expect(notes).not.toContain("\\n");
    expect(notes.split("\n")).toHaveLength(7);
  });

  it("decodes each op's notes in a batch", async () => {
    const op = (notes: string) => ({
      tool: "record_search",
      query: { surname: "Whitfield" },
      outcome: "positive",
      resultsExamined: 2,
      notes,
    });
    const r = await researchLogAppend({
      projectPath: dir,
      ops: [op(escaped(`${TABLE}\n${HEDGE}`)), op("Plain note, left as sent.")],
    });
    expect(r.ok).toBe(true);
    expect(await storedNotes()).toEqual([`${TABLE}\n${HEDGE}`, "Plain note, left as sent."]);
  });

  it("lets the census gate judge the decoded text: a hedged table passes and is stored decoded", async () => {
    const lineStart = `${TABLE.replace("\n\n1850", "\n1850")}\n${HEDGE}`;
    const r = await append(escaped(lineStart));
    expect(r.ok).toBe(true);
    expect(await storedNotes()).toEqual([lineStart]);
  });

  it("lets the census gate judge the decoded text: an unhedged table is refused", async () => {
    // Escaped, `\n1850` reads as `n1850`, so the year binds to no census and
    // the note-only gate skips. Decoded first, the gate sees the line start.
    const lineStart = TABLE.replace("\n\n1850", "\n1850");
    const r = await append(escaped(lineStart));
    expect(r.ok).toBe(false);
    expect((r as any).errors.join(" ")).toMatch(/relationship-to-head/);
    expect(await storedNotes()).toEqual([]);
  });

  it("lets the census gate judge the decoded text: an unhedged table with a real trailing newline is refused", async () => {
    const lineStart = TABLE.replace("\n\n1850", "\n1850");
    const r = await append(escaped(lineStart) + "\n");
    expect(r.ok).toBe(false);
    expect((r as any).errors.join(" ")).toMatch(/relationship-to-head/);
    expect(await storedNotes()).toEqual([]);
  });

  it("stores a note with real newlines exactly as sent", async () => {
    const note = `${TABLE}\n${HEDGE}\n` + String.raw`Image saved to C:\new\scan.jpg`;
    const r = await append(note);
    expect(r.ok).toBe(true);
    expect(await storedNotes()).toEqual([note]);
  });

  describe("dropLeakedJsonTail", () => {
    it.each([
      ['a `","` after the hedge (survey-surname d1)', `${TABLE}\n${HEDGE}","`, `${TABLE}\n${HEDGE}`],
      ['a `">` after the hedge', `${TABLE}\n${HEDGE}">`, `${TABLE}\n${HEDGE}`],
      ['a `"}`', 'Image: https://www.familysearch.org/ark:/61903/1:2:M46J-482."}', "Image: https://www.familysearch.org/ark:/61903/1:2:M46J-482."],
      ['a `"}]`', 'Nothing found."}]', "Nothing found."],
      ['a `"},`', 'Nothing found."},', "Nothing found."],
      ['a `",`', 'Nothing found.",', "Nothing found."],
      ['a `", "` with spaces', 'Nothing found.", "', "Nothing found."],
      ["the closing quote after a full stop", 'Full-text search or image browsing required."', "Full-text search or image browsing required."],
      ["the closing quote after a full stop, then a newline", 'Full-text search required."\n', "Full-text search required."],
      ["a leak followed by whitespace and a newline", `Nothing found.","  \n`, "Nothing found."],
      ["whitespace between the full stop and the quote", 'Nothing found. ","', "Nothing found."],
      ["whitespace between the quote and the brace", 'Nothing found." }', "Nothing found."],
      ["a doubled closing quote", 'Nothing found."","', "Nothing found."],
      ["a quote after a newline", `${HEDGE}\n"`, HEDGE],
      ["a table whose quotes are paired", `| John "Jack" Smith |\n${HEDGE}","`, `| John "Jack" Smith |\n${HEDGE}`],
      ["a leak after a low-opened pair", 'Occupation „sjálfs sín“. Nothing else found.","', "Occupation „sjálfs sín“. Nothing else found."],
      ["a leak after a guillemet pair", 'Profession « cultivateur ». Nothing else found.","', "Profession « cultivateur ». Nothing else found."],
      ["a leak after a reversed guillemet pair", 'Er wohnte in »Berlin«. Nothing else found.","', "Er wohnte in »Berlin«. Nothing else found."],
      ["a leak after a lone » used as a separator", 'Searched England » Yorkshire. Nothing found.","', "Searched England » Yorkshire. Nothing found."],
      ["a leak after an apostrophe", "Surname O'Brien. Nothing found.\",\"", "Surname O'Brien. Nothing found."],
      ["a leak after a curly apostrophe", 'Surname O’Brien. Nothing found.","', "Surname O’Brien. Nothing found."],
      ["a leak after a leading apostrophe written ‘", '‘Twas recorded so. Nothing found.","', "‘Twas recorded so. Nothing found."],
      ["a leak after a single low pair", 'Er hieß ‚Hans‘. Nothing found.","', "Er hieß ‚Hans‘. Nothing found."],
      ["a leak after a single guillemet pair", 'Called ‹Bauer›. Nothing found.","', "Called ‹Bauer›. Nothing found."],
      ["a leak after a lone › used as a separator", 'Searched England › Yorkshire. Nothing found.","', "Searched England › Yorkshire. Nothing found."],
      ["a closing quote after one stray „ ditto (known cost)", '| 2 | „ |\nThe register reads "born at Leeds."', '| 2 | „ |\nThe register reads "born at Leeds.'],
      ["a leak after paragraphs each opened with «", '« Le père est cultivateur.\n« La mère est ménagère. »\nRien d\'autre.","', "« Le père est cultivateur.\n« La mère est ménagère. »\nRien d'autre."],
      // The cost: guillemets pair only with each other, so one closed by a straight quote loses it.
      ["a quote opened with « and closed straight (known cost)", 'The register reads «born at Leeds."', "The register reads «born at Leeds."],
      ["two quotes with a backslash before each", String.raw`said \"no\"` + '.","', String.raw`said \"no\".`],
      // The cost: one stray quote before a quoted closing sentence makes the count even.
      ["a closing quote after an inch mark earlier in the note (known cost)", 'Height 5 ft 11". The register reads "born at Leeds."', 'Height 5 ft 11". The register reads "born at Leeds.'],
    ])("drops %s", (_label, input, want) => {
      expect(dropLeakedJsonTail(input)).toBe(want);
    });

    it.each([
      ["an inch mark", 'Edmund Dixon, height recorded as 5 ft 11"'],
      ["an inch mark, then a comma", 'Height 5 ft 11",'],
      ["inch marks in a list", 'Ages: 10", 12", 14",'],
      ["an inch mark, then a brace", "dims {h: 5'11\"}"],
      ["a quoted value that ends the note, after an inch mark", 'Height 5 ft 11". Query: {"surname":"Smith"}'],
      ["a quote the note opened, after a full stop", 'The record does not supply a locality more specific than "Prussia."'],
      ["a curly opening quote closed by a straight one", "The register reads “born at Leeds.\""],
      ["a curly pair, then a quote the note opened", "Called “Jack”. The register reads \"born at Leeds.\""],
      ["a low-opened pair, then a quote the note opened", 'Occupation „sjálfs sín“. The register reads "born at Leeds."'],
      ["a quote the note opened with ”", 'The register reads ”born at Leeds."'],
      ["a lone » used as a separator, then a quote the note opened", 'Searched England » Yorkshire. The register reads "born at Leeds."'],
      ["a quote the note opened with „", 'The register reads „born at Leeds."'],
      ["a quote the note opened with ‟", 'The register reads ‟born at Leeds."'],
      ["a prime before a quoted closing sentence", 'Height 5 ft 11″. The register reads "born at Leeds."'],
      ["a leak after one stray „ ditto (known cost)", '| 2 | Anna | „ |\nNothing else stated.","'],
      ["a leak after one stray ditto quote (known cost)", '| 2 | Anna | " |\nNothing else stated.","'],
      ["a quote the note opened, then a comma", 'He was known as "Jack",'],
      ['a quote the note opened, then `">`', 'See <a href="https://x.org">'],
      ['a bracket after a quote', 'Surname indexed as [sic "Dixen"]'],
      ["a quote after a letter", "Image saved as images/scan.jpg\""],
      ["a `,\"` with no quote before the comma", 'Nothing found,"'],
      ["the leak and nothing else", '","'],
      ["one quote with a backslash before it, then the leak", String.raw`said \"no` + '.","'],
      ["a leak with a backslash before its quote", String.raw`Not stated.\",\"`],
      ["a `\",\"` in the middle", 'The index splits on "," between names, then stops.'],
      ["no quote at all", "Amos Whitfield, b. 1817, Georgia."],
      ["the empty string", ""],
    ])("leaves %s unchanged", (_label, input) => {
      expect(dropLeakedJsonTail(input)).toBe(input);
    });

    it("passes null and undefined through", () => {
      expect(dropLeakedJsonTail(null)).toBeNull();
      expect(dropLeakedJsonTail(undefined)).toBeUndefined();
    });

    it.each([
      ["a long run of `\",` after no full stop", '",'.repeat(50_000) + "x"],
      ["a long run of `.\"`", '."'.repeat(50_000) + "x"],
      ["one full stop, then a long run of `\",`", "." + '",'.repeat(50_000) + "x"],
    ])("reads %s in linear time", (_label, input) => {
      const started = Date.now();
      expect(dropLeakedJsonTail(input)).toBe(input);
      expect(Date.now() - started).toBeLessThan(1_000);
    });
  });

  describe("addMissingTableRule", () => {
    const HEAD = "| Census year | Place as indexed | Head of household | Members | Record ARK | Ruled out |";
    const RULE = "| --- | --- | --- | --- | --- | --- |";
    const ROW_A = "| 1850 | Au Sable, Clinton | Joseph Tollman | Polly; Harvey; Lucinda | ark:/61903/1:2:XTLM-AS1850 | no |";
    const ROW_B = "| 1850 | Peru, Clinton | Nathan Tollman | Abigail | ark:/61903/1:2:XTLM-PE1850 | no |";

    it.each([
      ["a header written straight onto its rows (survey-surname d6)", `Tollman, Clinton County, 1850.\n\n${HEAD}\n${ROW_A}\n${ROW_B}\n\n${HEDGE}`, `Tollman, Clinton County, 1850.\n\n${HEAD}\n${RULE}\n${ROW_A}\n${ROW_B}\n\n${HEDGE}`],
      ["a note that starts with the header", `${HEAD}\n${ROW_A}`, `${HEAD}\n${RULE}\n${ROW_A}`],
      ["two such tables", `## 1850\n${HEAD}\n${ROW_A}\n\n## 1860\n${HEAD}\n${ROW_B}`, `## 1850\n${HEAD}\n${RULE}\n${ROW_A}\n\n## 1860\n${HEAD}\n${RULE}\n${ROW_B}`],
      ["indented rows, with the rule indented like the header", `  ${HEAD}\n  ${ROW_A}`, `  ${HEAD}\n  ${RULE}\n  ${ROW_A}`],
      ["an indented header over unindented rows", "  | Name | Age |\n| Amos | 33 |", "  | Name | Age |\n  | --- | --- |\n| Amos | 33 |"],
      // The cost: a pipe caption glued onto an unframed table reads as its header.
      ["a pipe caption glued above an unframed table (known cost)", "Sources: FamilySearch | Ancestry\nName | Age\nAmos | 33", "Sources: FamilySearch | Ancestry\n| --- | --- |\nName | Age\nAmos | 33"],
      ["a note with CRLF line ends", "| Name | Age |\r\n| Amos | 33 |\r\n", "| Name | Age |\r\n| --- | --- |\r\n| Amos | 33 |\r\n"],
      ["a cell holding an escaped pipe", "| a \\| b | c |\n| d | e |", "| a \\| b | c |\n| --- | --- |\n| d | e |"],
      ["d6 run 0 as the agent logged it on Haiku low", "Tollman household survey, Clinton County, New York, 1850 census (United States Census, 1850; collection 1401638). 2 households, 6 people.\n\nCensus year 1850 — Au Sable, Clinton (2 people in one dwelling? no: 4 people)\n| Census year | Place as indexed | Head of household | Members | Record ARK | Ruled out |\n| 1850 | Au Sable, Clinton | Joseph Tollman, b. 1798, Vermont | Polly, b. 1802, Vermont; Harvey, b. 1829, New York; Lucinda, b. 1834, New York | ark:/61903/1:2:XTLM-AS1850 | — |\n| 1850 | Peru, Clinton | Nathan Tollman, b. 1824, New York | Abigail, b. 1826, New York | ark:/61903/1:2:XTLM-PE1850 | — |\n\nCensuses before 1880 have no relationship column: the first person listed in a dwelling is shown as head, and relationships are not stated.", "Tollman household survey, Clinton County, New York, 1850 census (United States Census, 1850; collection 1401638). 2 households, 6 people.\n\nCensus year 1850 — Au Sable, Clinton (2 people in one dwelling? no: 4 people)\n| Census year | Place as indexed | Head of household | Members | Record ARK | Ruled out |\n| --- | --- | --- | --- | --- | --- |\n| 1850 | Au Sable, Clinton | Joseph Tollman, b. 1798, Vermont | Polly, b. 1802, Vermont; Harvey, b. 1829, New York; Lucinda, b. 1834, New York | ark:/61903/1:2:XTLM-AS1850 | — |\n| 1850 | Peru, Clinton | Nathan Tollman, b. 1824, New York | Abigail, b. 1826, New York | ark:/61903/1:2:XTLM-PE1850 | — |\n\nCensuses before 1880 have no relationship column: the first person listed in a dwelling is shown as head, and relationships are not stated."],
      ["d6 run 2 as the agent logged it on Haiku low", "Census year 1850, United States Census, 1850 (collection 1401638). Clinton County, New York. 2 households.\n\nCensus year | Place as indexed | Head of household | Members | Record ARK | Ruled out\n1850 | Au Sable, Clinton | Joseph Tollman, 1798, Vermont | Polly Tollman, 1802, Vermont; Harvey Tollman, 1829, New York; Lucinda Tollman, 1834, New York | ark:/61903/1:2:XTLM-AS1850 |\n1850 | Peru, Clinton | Nathan Tollman, 1824, New York | Abigail Tollman, 1826, New York | ark:/61903/1:2:XTLM-PE1850 |\n\nCensuses before 1880 have no relationship column: the first person listed in a dwelling is shown as head, and relationships are not stated.", "Census year 1850, United States Census, 1850 (collection 1401638). Clinton County, New York. 2 households.\n\nCensus year | Place as indexed | Head of household | Members | Record ARK | Ruled out\n| --- | --- | --- | --- | --- | --- |\n1850 | Au Sable, Clinton | Joseph Tollman, 1798, Vermont | Polly Tollman, 1802, Vermont; Harvey Tollman, 1829, New York; Lucinda Tollman, 1834, New York | ark:/61903/1:2:XTLM-AS1850 |\n1850 | Peru, Clinton | Nathan Tollman, 1824, New York | Abigail Tollman, 1826, New York | ark:/61903/1:2:XTLM-PE1850 |\n\nCensuses before 1880 have no relationship column: the first person listed in a dwelling is shown as head, and relationships are not stated."],
      ["a two-column table", "| Name | Age |\n| Amos | 33 |", "| Name | Age |\n| --- | --- |\n| Amos | 33 |"],
      ["an unframed table (survey-surname d6)", `Census year | Place as indexed | Head of household | Members | Record ARK | Ruled out\n1850 | Au Sable, Clinton | Joseph Tollman | Polly | ark:/61903/1:2:XTLM-AS1850 | no\n\n${HEDGE}`, `Census year | Place as indexed | Head of household | Members | Record ARK | Ruled out\n| --- | --- | --- | --- | --- | --- |\n1850 | Au Sable, Clinton | Joseph Tollman | Polly | ark:/61903/1:2:XTLM-AS1850 | no\n\n${HEDGE}`],
      ["unframed rows", "Name | Age\nAmos | 33", "Name | Age\n| --- | --- |\nAmos | 33"],
      ["rows that leave the last cell off (survey-surname d6)", "Census year | Place as indexed | Ruled out\n1850 | Peru, Clinton |\n1850 | Au Sable, Clinton |", "Census year | Place as indexed | Ruled out\n| --- | --- | --- |\n1850 | Peru, Clinton |\n1850 | Au Sable, Clinton |"],
    ])("adds the rule row to %s", (_label, input, want) => {
      expect(addMissingTableRule(input)).toBe(want);
    });

    it.each([
      ["a table with its rule row", `${HEAD}\n${RULE}\n${ROW_A}`],
      ["a table with a colon-aligned rule row", `| Name | Age |\n|:---|---:|\n| Amos | 33 |`],
      ["a block with a rule row lower down", `${HEAD}\n${ROW_A}\n${RULE}\n${ROW_B}`],
      ["a one-row pipe block", `Columns: ${HEAD}\n\n${HEAD}\n\nNothing found.`],
      ["a second row wider than the first", `| Name | Age |\n| Amos | 33 | Georgia |`],
      ["pipe text on one line", "Searched a | b, then c | d."],
      ["an unframed table with its rule row", "Name | Age\n--- | ---\nAmos | 33"],
      ["pipe text whose second line is wider", "Searched Ohio | Indiana.\nThen Kentucky | Tennessee | Virginia."],
      ["a table inside a blockquote, with its rule row", "> | Name | Age |\n> | --- | --- |\n> | Amos | 33 |"],
      ["a table inside a blockquote, without one", "> | Name | Age |\n> | Amos | 33 |"],
      ["a fenced code block holding pipes", "Query:\n```\nname=Amos | place=Ohio\nname=Nancy | place=Kentucky\n```"],
      ["an indented code block holding pipes", "Query:\n\n    name=Amos | place=Ohio\n    name=Nancy | place=Kentucky\n"],
      ["a tab-indented code block holding pipes", "Query:\n\n\tname=Amos | place=Ohio\n\tname=Nancy | place=Kentucky\n"],
      ["a heading holding a pipe", "## Ohio | Indiana\nKentucky | Tennessee"],
      ["a prose line glued above a framed table", "See: a | b | c\n| Name | Age |\n| Amos | 33 |"],
      ["a bullet list whose items hold pipes", "- hypothesis-tracking: emigrated 1845 | 1852\n- research-plan: pull the manifest | the index"],
      ["a numbered list whose items hold pipes", "1. Ohio | Indiana\n2. Kentucky | Tennessee"],
      ["a single cell between pipes", "| note |\n| more |"],
      ["no pipe at all", "Amos Whitfield, b. 1817, Georgia."],
      ["the empty string", ""],
    ])("leaves %s unchanged", (_label, input) => {
      expect(addMissingTableRule(input)).toBe(input);
    });

    it("reads a long run of `|-` on two lines in linear time", () => {
      const started = Date.now();
      expect(typeof addMissingTableRule(("|-".repeat(50_000) + "x\n").repeat(2))).toBe("string");
      expect(Date.now() - started).toBeLessThan(1_000);
    });

    it("passes null and undefined through", () => {
      expect(addMissingTableRule(null)).toBeNull();
      expect(addMissingTableRule(undefined)).toBeUndefined();
    });
  });

  it("stores a table whose header had no rule row with one added, from a single call", async () => {
    const head = "| Name | Age | Born |";
    const r = await append(`${head}\n| Amos Whitfield | 33 | Georgia |\n\n1850 US census, Pike County: Amos Whitfield household.\n${HEDGE}`);
    expect(r.ok).toBe(true);
    expect(await storedNotes()).toEqual([`${head}\n| --- | --- | --- |\n| Amos Whitfield | 33 | Georgia |\n\n1850 US census, Pike County: Amos Whitfield household.\n${HEDGE}`]);
  });

  it("decodes a JSON-escaped table whose header had no rule row, then adds it", async () => {
    const head = "| Name | Age | Born |";
    const body = `${head}\n| Amos Whitfield | 33 | Georgia |\n| Nancy Whitfield | 30 | Kentucky |\n${HEDGE}`;
    const r = await append(escaped(body));
    expect(r.ok).toBe(true);
    expect(await storedNotes()).toEqual([body.replace(`${head}\n`, `${head}\n| --- | --- | --- |\n`)]);
  });

  it('stores the table without the leaked `","` after the hedge, from a single call', async () => {
    const r = await append(`${TABLE}\n${HEDGE}","`);
    expect(r.ok).toBe(true);
    expect(await storedNotes()).toEqual([`${TABLE}\n${HEDGE}`]);
  });

  it('stores the table without the leaked `">` after the hedge, from a single call', async () => {
    const r = await append(`${TABLE}\n${HEDGE}">`);
    expect(r.ok).toBe(true);
    expect(await storedNotes()).toEqual([`${TABLE}\n${HEDGE}`]);
  });

  it("drops each op's leaked tail in a batch, and leaves an inch mark", async () => {
    const op = (notes: string) => ({
      tool: "record_search",
      query: { surname: "Whitfield" },
      outcome: "positive",
      resultsExamined: 2,
      notes,
    });
    const r = await researchLogAppend({
      projectPath: dir,
      ops: [op('Plain note."}'), op('Edmund Dixon, height 5 ft 11"')],
    });
    expect(r.ok).toBe(true);
    expect(await storedNotes()).toEqual(["Plain note.", 'Edmund Dixon, height 5 ft 11"']);
  });

  it('decodes a JSON-escaped table and drops its leaked `","`', async () => {
    const r = await append(escaped(`${TABLE}\n${HEDGE}`) + '","');
    expect(r.ok).toBe(true);
    expect(await storedNotes()).toEqual([`${TABLE}\n${HEDGE}`]);
  });

  it('decodes a JSON-escaped table whose `","` was escaped with it, then drops it', async () => {
    const r = await append(escaped(`${TABLE}\n${HEDGE}","`));
    expect(r.ok).toBe(true);
    expect(await storedNotes()).toEqual([`${TABLE}\n${HEDGE}`]);
  });
});

// A zero-hit `fulltext_search` that set a post-search filter does not rule the
// record out — the filter may be excluding it. research_log_append refuses such
// an op unless an unfiltered retry (same keywords/nlQuery, strict-subset
// filters) is in the same batch or already in log[] (issue #3432, §8.4).
describe("research_log_append — filtered zero-hit fulltext names its unfiltered retry (issue #3432)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-fnr-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const writeProject = async (research: any) => {
    await writeFile(join(dir, "research.json"), JSON.stringify(research, null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(minimalTree, null, 2));
  };
  const readJson = async (name: string) => JSON.parse(await readFile(join(dir, name), "utf-8"));
  const stageFulltext = (query: any, n: number) =>
    stageSearchResults({
      projectPath: dir,
      tool: "fulltext_search",
      response: { query, results: Array.from({ length: n }, (_v, i) => ({ id: `r${i}` })) },
    });

  it("refuses a filtered nil logged with no staged ref (the reachable path)", async () => {
    await writeProject(baseResearch());
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "fulltext_search",
      outcome: "negative",
      resultsExamined: 0,
      resultsAvailable: 0,
      query: { keywords: "+Flynn +Patrick", place: "Schuylkill County, Pennsylvania" },
      planItemId: null,
    } as any);
    expect(r.ok).toBe(false);
    expect((r as any).errors.join(" ")).toMatch(/0 results with the filter.*place.*unfiltered retry/s);
    expect((r as any).errors.join(" ")).toContain('fulltext_search({keywords: "+Flynn +Patrick"})');
    expect((await readJson("research.json")).log).toHaveLength(0);
  });

  it("refuses a filtered op whose staged payload recomputes to a zero count (defensive branch)", async () => {
    await writeProject(baseResearch());
    // A real zero-hit fulltext_search stages nothing (stageSearchResults returns
    // null on empty results), so this count-0 envelope is hand-written via the
    // active store — the branch that fires if a ref ever carries a 0 count.
    const ref = `${STAGING_SUBDIR}/zero-hit.json`;
    await backingStore().writeJson(dir, ref, {
      tool: "fulltext_search",
      retrieved: "2026-01-01T00:00:00.000Z",
      returned_count: 0,
      payload: { query: { keywords: "+Flynn +Patrick", recordPlace0: "10" }, results: [] },
    });
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "fulltext_search",
      outcome: "negative",
      resultsExamined: 0,
      // query omitted — read from the staged echo, as production fills it
      stagedResultsRef: ref,
      planItemId: null,
    } as any);
    expect(r.ok).toBe(false);
    expect((r as any).errors.join(" ")).toMatch(/0 results with the filter.*recordPlace0/s);
    expect((await readJson("research.json")).log).toHaveLength(0);
  });

  it("does not treat an errored search (0 results) as a filtered nil", async () => {
    await writeProject(baseResearch());
    // outcome "error" (fixture_not_found, upstream error) with 0 examined is not a
    // filtered nil — the filter never ran, so no unfiltered retry is demanded. It
    // logs as usual. #3592 (this is why _014, a fixture_not_found, left the row).
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "fulltext_search",
      outcome: "error",
      resultsExamined: 0,
      resultsAvailable: 0,
      query: { keywords: "+Flynn +Patrick", place: "Schuylkill County, Pennsylvania" },
      planItemId: null,
    } as any);
    expect(r.ok).toBe(true);
    expect((await readJson("research.json")).log).toHaveLength(1);
  });

  it("allows it when the unfiltered retry is in the same batch", async () => {
    await writeProject(baseResearch());
    const r = await researchLogAppend({
      projectPath: dir,
      ops: [
        {
          tool: "fulltext_search",
          outcome: "negative",
          resultsExamined: 0,
          resultsAvailable: 0,
          query: { keywords: "+Flynn +Patrick", place: "Schuylkill County, Pennsylvania" },
          planItemId: null,
        },
        {
          tool: "fulltext_search",
          outcome: "negative",
          resultsExamined: 0,
          resultsAvailable: 0,
          query: { keywords: "+Flynn +Patrick" },
          planItemId: null,
        },
      ],
    } as any);
    expect(r.ok).toBe(true);
    expect((await readJson("research.json")).log).toHaveLength(2);
  });

  it("names every refused op in a batch, not just the first", async () => {
    await writeProject(baseResearch());
    const nil = (keywords: string) => ({
      tool: "fulltext_search",
      outcome: "negative",
      resultsExamined: 0,
      resultsAvailable: 0,
      query: { keywords, place: "Schuylkill County, Pennsylvania" },
      planItemId: null,
    });
    const r = await researchLogAppend({ projectPath: dir, ops: [nil("+Flynn +Patrick"), nil("+Flynn +Thomas")] } as any);
    expect(r.ok).toBe(false);
    const errs = (r as any).errors as string[];
    expect(errs.some((e) => e.startsWith("ops[0]:"))).toBe(true);
    expect(errs.some((e) => e.startsWith("ops[1]:"))).toBe(true);
  });

  it("allows it when the unfiltered retry is already in log[]", async () => {
    await writeProject(
      baseResearch([
        {
          id: "log_001",
          plan_item_id: null,
          performed: "2026-01-01T00:00:00.000Z",
          tool: "fulltext_search",
          query: { keywords: "+Flynn +Patrick" },
          outcome: "negative",
          results_examined: 0,
          external_site: null,
          results_ref: null,
        },
      ]),
    );
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "fulltext_search",
      outcome: "negative",
      resultsExamined: 0,
      resultsAvailable: 0,
      query: { keywords: "+Flynn +Patrick", place: "Schuylkill County, Pennsylvania" },
      planItemId: null,
    } as any);
    expect(r.ok).toBe(true);
    expect((await readJson("research.json")).log).toHaveLength(2);
  });

  it("exempts a name-field query (no stable sibling key)", async () => {
    await writeProject(baseResearch());
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "fulltext_search",
      outcome: "negative",
      resultsExamined: 0,
      resultsAvailable: 0,
      query: { name: "Patrick Flynn", place: "Schuylkill County, Pennsylvania" },
      planItemId: null,
    } as any);
    expect(r.ok).toBe(true);
    expect((await readJson("research.json")).log).toHaveLength(1);
  });

  it("allows a filtered search that had hits but was logged negative (keyed on hits, not outcome)", async () => {
    await writeProject(baseResearch());
    const handle = await stageFulltext(
      { keywords: "+Flynn +Patrick", place: "Schuylkill County, Pennsylvania" },
      3,
    );
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "fulltext_search",
      outcome: "negative",
      resultsExamined: 3,
      resultsAvailable: 3,
      stagedResultsRef: handle!.resultsRef,
      planItemId: null,
    } as any);
    expect(r.ok).toBe(true);
  });

  it("allows a positive filtered search with hits", async () => {
    await writeProject(baseResearch());
    const handle = await stageFulltext({ keywords: "+Flynn +Patrick", recordType: "probate" }, 2);
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "fulltext_search",
      outcome: "positive",
      resultsExamined: 2,
      resultsAvailable: 2,
      stagedResultsRef: handle!.resultsRef,
      planItemId: null,
    } as any);
    expect(r.ok).toBe(true);
  });

  it("allows a lossy no-ref log of a search that had hits (resultsAvailable > 0 is not a nil)", async () => {
    await writeProject(baseResearch());
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "fulltext_search",
      outcome: "negative",
      resultsExamined: 0,
      resultsAvailable: 5,
      query: { keywords: "+Flynn +Patrick", place: "Schuylkill County, Pennsylvania" },
      planItemId: null,
    } as any);
    expect(r.ok).toBe(true);
    expect((await readJson("research.json")).log).toHaveLength(1);
  });
});

describe("research_log_append — pinned zero-hit record_search names its unpinned retry (issue #3854)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-pnr-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const writeProject = async (research: any) => {
    await writeFile(join(dir, "research.json"), JSON.stringify(research, null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(minimalTree, null, 2));
  };
  const readJson = async (name: string) => JSON.parse(await readFile(join(dir, name), "utf-8"));
  const PINNED = { surname: "Heydöcker", givenName: "Simon", recordType: "death", collectionId: "1394580" };
  const UNPINNED = { surname: "Heydöcker", givenName: "Simon", recordType: "death" };
  const nil = (query: any) => ({
    tool: "record_search",
    outcome: "negative",
    resultsExamined: 0,
    resultsAvailable: 0,
    query,
    planItemId: null,
  });
  const logEntry = (id: string, query: any) => ({
    id,
    plan_item_id: null,
    performed: "2026-01-01T00:00:00.000Z",
    tool: "record_search",
    query,
    outcome: "negative",
    results_examined: 0,
    external_site: null,
    results_ref: null,
  });

  it("refuses a pinned nil with no unpinned sibling, naming the exact retry", async () => {
    await writeProject(baseResearch());
    const r = await researchLogAppend({ projectPath: dir, ...nil(PINNED) } as any);
    expect(r.ok).toBe(false);
    const msg = (r as any).errors.join(" ");
    expect(msg).toMatch(/0 results pinned to `collectionId: "1394580"`/);
    expect(msg).toContain(`record_search(${JSON.stringify(UNPINNED)})`);
    expect(msg).toContain("one research_log_append batch");
    expect((await readJson("research.json")).log).toHaveLength(0);
  });

  it("names a retry carrying only real record_search inputs, not keys the agent invented", async () => {
    await writeProject(baseResearch());
    const r = await researchLogAppend({
      projectPath: dir,
      ...nil({ ...PINNED, note: "also tried Heidecker", variants_also_tried: ["Heyd*"] }),
    } as any);
    expect(r.ok).toBe(false);
    const msg = (r as any).errors.join(" ");
    expect(msg).toContain(`record_search(${JSON.stringify(UNPINNED)})`);
    expect(msg).not.toMatch(/note|variants_also_tried/);
  });

  it("allows it when the unpinned retry is in the same batch, listed AFTER the pinned op", async () => {
    await writeProject(baseResearch());
    const r = await researchLogAppend({ projectPath: dir, ops: [nil(PINNED), nil(UNPINNED)] } as any);
    expect(r.ok).toBe(true);
    expect((await readJson("research.json")).log).toHaveLength(2);
  });

  it("allows it when the unpinned retry is already in log[]", async () => {
    await writeProject(baseResearch([logEntry("log_001", UNPINNED)]));
    const r = await researchLogAppend({ projectPath: dir, ...nil(PINNED) } as any);
    expect(r.ok).toBe(true);
    expect((await readJson("research.json")).log).toHaveLength(2);
  });

  it("allows an unpinned retry that also widened other filters (names are the terms)", async () => {
    await writeProject(baseResearch());
    const widened = { surname: " Heydöcker ", givenName: "Simon", recordCountry: "Austria" };
    const r = await researchLogAppend({ projectPath: dir, ops: [nil(PINNED), nil(widened)] } as any);
    expect(r.ok).toBe(true);
  });

  it("allows a pinned search that had hits (keyed on hits, not outcome)", async () => {
    await writeProject(baseResearch());
    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "record_search",
      response: { query: PINNED, results: [{ recordId: "A" }, { recordId: "B" }] },
    });
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      outcome: "negative",
      resultsExamined: 2,
      stagedResultsRef: handle!.resultsRef,
      planItemId: null,
    } as any);
    expect(r.ok).toBe(true);
  });

  it('does not treat an errored search (outcome "error") as a pinned nil', async () => {
    await writeProject(baseResearch());
    const r = await researchLogAppend({ projectPath: dir, ...nil(PINNED), outcome: "error" } as any);
    expect(r.ok).toBe(true);
    expect((await readJson("research.json")).log).toHaveLength(1);
  });

  it("refuses when the only unpinned sibling is a different surname variant", async () => {
    await writeProject(baseResearch());
    const variant = { ...UNPINNED, surname: "Heidecker" };
    const r = await researchLogAppend({ projectPath: dir, ops: [nil(PINNED), nil(variant)] } as any);
    expect(r.ok).toBe(false);
    expect((r as any).errors.join(" ")).toMatch(/^ops\[0\]: record_search returned 0 results pinned/);
    expect((await readJson("research.json")).log).toHaveLength(0);
  });

  it("refuses when the only sibling is pinned to another collection", async () => {
    await writeProject(baseResearch([logEntry("log_001", { ...UNPINNED, collectionId: "1520587" })]));
    const r = await researchLogAppend({ projectPath: dir, ...nil(PINNED) } as any);
    expect(r.ok).toBe(false);
  });

  it("refuses when the only unpinned sibling is a wildcard (Heyd*)", async () => {
    await writeProject(baseResearch([logEntry("log_001", { ...UNPINNED, surname: "Heyd*" })]));
    const r = await researchLogAppend({ projectPath: dir, ...nil(PINNED) } as any);
    expect(r.ok).toBe(false);
  });

  it("refuses a pinned nil whose staged payload recomputes to a zero count (defensive branch)", async () => {
    await writeProject(baseResearch());
    const ref = `${STAGING_SUBDIR}/zero-hit-record.json`;
    await backingStore().writeJson(dir, ref, {
      tool: "record_search",
      retrieved: "2026-01-01T00:00:00.000Z",
      returned_count: 0,
      payload: { query: PINNED, results: [] },
    });
    const r = await researchLogAppend({
      projectPath: dir,
      tool: "record_search",
      outcome: "negative",
      resultsExamined: 0,
      stagedResultsRef: ref,
      planItemId: null,
    } as any);
    expect(r.ok).toBe(false);
    expect((r as any).errors.join(" ")).toMatch(/pinned to `collectionId: "1394580"`/);
  });

  it("treats alternate names as names, compared after auto-pairing", async () => {
    await writeProject(baseResearch());
    // Pinned op written already paired; its sibling's echo is the raw input.
    const pinnedPaired = { ...PINNED, surnameAlt: "Heidegger", givenNameAlt: "Simon" };
    const rawSibling = { ...UNPINNED, surnameAlt: "Heidegger" };
    const ok = await researchLogAppend({ projectPath: dir, ops: [nil(pinnedPaired), nil(rawSibling)] } as any);
    expect(ok.ok).toBe(true);
  });

  it("refuses when the only unpinned sibling has a different alternate surname", async () => {
    await writeProject(baseResearch());
    const differs = { ...UNPINNED, surnameAlt: "Heydecker" };
    const bad = await researchLogAppend({
      projectPath: dir,
      ops: [nil({ ...PINNED, surnameAlt: "Heidegger" }), nil(differs)],
    } as any);
    expect(bad.ok).toBe(false);
  });

  it("exempts a pinned query that names no one", async () => {
    await writeProject(baseResearch());
    const r = await researchLogAppend({
      projectPath: dir,
      ...nil({ recordCountry: "Austria", collectionId: "1394580" }),
    } as any);
    expect(r.ok).toBe(true);
  });

  it("leaves an unpinned nil alone", async () => {
    await writeProject(baseResearch());
    const r = await researchLogAppend({ projectPath: dir, ...nil(UNPINNED) } as any);
    expect(r.ok).toBe(true);
  });

  it("allows an unpinned retry whose names differ only in case (the search ignores case)", async () => {
    await writeProject(baseResearch([logEntry("log_001", { surname: "heydöcker", givenName: "SIMON" })]));
    const r = await researchLogAppend({ projectPath: dir, ...nil(PINNED) } as any);
    expect(r.ok).toBe(true);
  });

  it("refuses when the only unpinned sibling in log[] was logged error (it never ran)", async () => {
    await writeProject(baseResearch([{ ...logEntry("log_001", UNPINNED), outcome: "error" }]));
    const r = await researchLogAppend({ projectPath: dir, ...nil(PINNED) } as any);
    expect(r.ok).toBe(false);
    expect((r as any).errors.join(" ")).toContain(`record_search(${JSON.stringify(UNPINNED)})`);
    expect((await readJson("research.json")).log).toHaveLength(1);
  });

  it("names a retry without the pinned search's paging (offset, count)", async () => {
    await writeProject(baseResearch());
    const r = await researchLogAppend({
      projectPath: dir,
      ...nil({ ...PINNED, offset: 40, count: 20 }),
    } as any);
    expect(r.ok).toBe(false);
    const msg = (r as any).errors.join(" ");
    expect(msg).toContain(`record_search(${JSON.stringify(UNPINNED)})`);
    expect(msg).not.toMatch(/"offset"|"count"/);
  });

  it("allows an unpinned retry whose names differ only in Unicode form (NFC vs NFD)", async () => {
    const nfc = "Heydöcker";
    const nfd = "Heydöcker";
    expect(nfc).not.toBe(nfd);
    await writeProject(baseResearch([logEntry("log_001", { ...UNPINNED, surname: nfd })]));
    const r = await researchLogAppend({ projectPath: dir, ...nil({ ...PINNED, surname: nfc }) } as any);
    expect(r.ok).toBe(true);
  });

  it("still refuses when the Unicode-normalized names differ", async () => {
    await writeProject(baseResearch([logEntry("log_001", { ...UNPINNED, surname: "Heydökker" })]));
    const r = await researchLogAppend({ projectPath: dir, ...nil({ ...PINNED, surname: "Heydöcker" }) } as any);
    expect(r.ok).toBe(false);
  });

  /** The file store, counting every readText of one ref. */
  function readCountingStore(ref: string) {
    const inner = backingStore();
    let reads = 0;
    const store = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "readText") {
          return async (projectPath: string, r: string) => {
            if (r === ref) reads++;
            return target.readText(projectPath, r);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }) as unknown as ProjectStore;
    return { store, reads: () => reads };
  }

  for (const form of ["single", "batch"] as const) {
    it(`(${form}) the nil-retry check reuses the staged read the staged-ref check made`, async () => {
      await writeProject(baseResearch());
      const handle = await stageSearchResults({
        projectPath: dir,
        tool: "record_search",
        response: { query: UNPINNED, results: [{ recordId: "A" }] },
      });
      const ref = handle!.resultsRef;
      const op = { tool: "record_search", outcome: "positive", resultsExamined: 1, stagedResultsRef: ref, planItemId: null };
      const { store, reads } = readCountingStore(ref);
      setProjectStore(store);
      let r;
      try {
        r = await researchLogAppend(
          (form === "single" ? { projectPath: dir, ...op } : { projectPath: dir, ops: [op] }) as any,
        );
      } finally {
        setProjectStore(null);
      }
      expect(r.ok).toBe(true);
      // preflightStagedRef, preflightCensusHedge's row read, and the write that
      // finalizes it: three. The nil-retry check reuses the first (4 before #3854's
      // review fix).
      expect(reads()).toBe(3);
    });
  }
});

describe("research_log_append — a negative search whose rows include a record the tree cites on its subject (#4667)", () => {
  let dir: string;
  // The Phipps session: I1 cites S4, Benj Phillips in the 1860 census.
  const CITED = "ark:/61903/1:1:MHR9-JWT";
  const CENSUS_1860 = {
    recordId: CITED,
    collectionId: "1473181",
    events: [
      { type: "Race", value: "White" },
      { type: "Census", date: "1860", place: "Thompson, Windham, Connecticut, United States" },
    ],
  };
  const OTHER_ROW = {
    recordId: "ark:/61903/1:1:MH51-GM3",
    collectionId: "1473181",
    events: [{ type: "Census", date: "1860", place: "Pomfret, Windham, Connecticut, United States" }],
  };
  const SENT_1860 = {
    surname: "Phipps",
    givenName: "Benjamin",
    residenceYearFrom: 1860,
    residenceYearTo: 1860,
    residencePlace: "Thompson, Windham, Connecticut, United States",
    recordType: "census",
    projectPath: "/project",
    subjectId: "I1",
  };
  function treeWith(
    personSources: any[] = [{ ref: "S4" }],
    factSources: any[] = [],
    url = `https://familysearch.org/${CITED}`,
  ) {
    return {
      persons: [
        {
          id: "I1",
          names: [{ given: "Benjamin Fairbanks", surname: "Phipps" }],
          facts: [{ type: "Residence", date: "1860", place: "Thompson", sources: factSources }],
          sources: personSources,
        },
      ],
      relationships: [],
      sources: [{ id: "S4", title: "Benj Phillips, United States Census, 1860", url }],
    };
  }
  async function setup(tree: any = treeWith()) {
    dir = await mkdtemp(join(tmpdir(), "log-append-4667-"));
    await writeFile(join(dir, "research.json"), JSON.stringify(baseResearch(), null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(tree, null, 2));
  }
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  async function stage(query: Record<string, unknown> = SENT_1860, results: any[] = [CENSUS_1860, OTHER_ROW]) {
    const handle = await stageSearchResults({ projectPath: dir, tool: "record_search", response: { query, results } });
    return handle!.resultsRef;
  }
  const op = (ref: string | null, outcome = "negative", extra: Record<string, unknown> = {}) => ({
    tool: "record_search",
    outcome,
    resultsExamined: 2,
    resultsAvailable: 2,
    planItemId: null,
    stagedResultsRef: ref,
    ...extra,
  });
  const errorsOf = (r: any) => (r.ok ? "" : r.errors.join(" "));
  const logOf = async () => JSON.parse(await readFile(join(dir, "research.json"), "utf-8")).log;
  const { residenceYearFrom: _f, residenceYearTo: _t, ...NO_WINDOW } = SENT_1860;

  it("refuses the Phipps shape, naming the record and the tree source, and writes nothing", async () => {
    await setup();
    const ref = await stage();
    const r = await researchLogAppend({ projectPath: dir, ...op(ref) } as any);
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toContain(CITED);
    expect(errorsOf(r)).toContain("`S4`");
    expect(errorsOf(r)).toContain("`I1`");
    expect(errorsOf(r)).toMatch(/Log this search `positive` or `partial`/);
    expect(errorsOf(r)).not.toMatch(/outcome other than/);
    expect(errorsOf(r)).toMatch(/as the record the project tree already cites for the subject/);
    expect(errorsOf(r)).toMatch(/indexed differently does not leave the record unfound/);
    // A tree citation does not show whose record it is (an unverified attachment, or a relative's entry).
    expect(errorsOf(r)).not.toMatch(/someone else|as the subject's record|this person's record/);
    expect(errorsOf(r)).toMatch(/record_read/);
    expect(await logOf()).toHaveLength(0);
    expect(await fileExists(dir, ref)).toBe(true);
  });

  it("refuses the whole batch when one op is the Phipps shape", async () => {
    await setup();
    const good = await stage(SENT_1860, [OTHER_ROW]);
    const bad = await stage();
    const r = await researchLogAppend({ projectPath: dir, ops: [op(good), op(bad)] } as any);
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toMatch(/^ops\[1\]: /);
    expect(errorsOf(r)).not.toMatch(/ops\[0\]/);
    expect(await logOf()).toHaveLength(0);
  });

  it("refuses on a matching collectionId when the search sent no year window", async () => {
    await setup();
    const r = await researchLogAppend({ projectPath: dir, ...op(await stage({ ...NO_WINDOW, collectionId: "1473181" })) } as any);
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toContain(CITED);
  });

  it("refuses when an anyYear window holds the row's event year", async () => {
    await setup();
    const r = await researchLogAppend({
      projectPath: dir,
      ...op(await stage({ ...NO_WINDOW, anyYearFrom: 1849, anyYearTo: 1878 })),
    } as any);
    expect(r.ok).toBe(false);
  });

  it("refuses when the subject cites the source on a fact rather than at the person level", async () => {
    await setup(treeWith([], [{ ref: "S4" }]));
    const r = await researchLogAppend({ projectPath: dir, ...op(await stage()) } as any);
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toContain("`S4`");
  });

  it("accepts a death search that returns the subject's cited census", async () => {
    await setup();
    const ref = await stage({
      surname: "Phipps",
      givenName: "Benjamin",
      deathYearFrom: 1893,
      deathYearTo: 1893,
      deathPlace: "Thompson, Windham, Connecticut, United States",
      projectPath: "/project",
      subjectId: "I1",
    });
    const r = await researchLogAppend({ projectPath: dir, ...op(ref) } as any);
    expect(r.ok).toBe(true);
    expect(await logOf()).toHaveLength(1);
  });

  it("accepts a residence window that misses the cited row's year", async () => {
    await setup();
    const r = await researchLogAppend({
      projectPath: dir,
      ...op(await stage({ ...SENT_1860, residenceYearFrom: 1850, residenceYearTo: 1850 })),
    } as any);
    expect(r.ok).toBe(true);
  });

  // The committed umbelina-azevedo-death / joao-sousa-death / ciriaco-bardales-spouse
  // e2e shape: a vital-event search pinned to a collection that returns the
  // subject's cited record in another role or of another type, rightly negative.
  for (const window of [
    { deathYearFrom: 1920, deathYearTo: 1990 },
    { marriageYearFrom: 1850, marriageYearTo: 1870 },
    { birthYearFrom: 1814 },
  ]) {
    it(`accepts a same-collection cited row when the search sent ${Object.keys(window)[0].replace(/From|To/, "")}`, async () => {
      await setup();
      const r = await researchLogAppend({
        projectPath: dir,
        ...op(await stage({ ...NO_WINDOW, ...window, collectionId: "1473181" })),
      } as any);
      expect(r.ok).toBe(true);
    });
  }

  it("refuses the Phipps shape logged error: a search that staged rows did not error", async () => {
    await setup();
    const r = await researchLogAppend({ projectPath: dir, ...op(await stage(), "error") } as any);
    expect(r.ok).toBe(false);
    expect(errorsOf(r)).toContain("logged `error`");
    expect(errorsOf(r)).toContain(CITED);
  });

  it("refuses a same-collection cited row when the search named recordType census", async () => {
    await setup();
    const r = await researchLogAppend({
      projectPath: dir,
      ...op(await stage({ ...NO_WINDOW, recordType: "Census", collectionId: "1473181" })),
    } as any);
    expect(r.ok).toBe(false);
  });

  // A death or marriage search pinned to a mixed collection, with no year window:
  // the subject's cited record in that collection is not what it was for.
  for (const recordType of ["death", "marriage", "cemetery"]) {
    it(`accepts a same-collection cited row when the search named recordType ${recordType} and no window`, async () => {
      await setup();
      const r = await researchLogAppend({
        projectPath: dir,
        ...op(await stage({ ...NO_WINDOW, recordType, collectionId: "1473181" })),
      } as any);
      expect(r.ok).toBe(true);
    });
  }

  it("accepts a different collectionId with no year window", async () => {
    await setup();
    const r = await researchLogAppend({ projectPath: dir, ...op(await stage({ ...NO_WINDOW, collectionId: "1438024" })) } as any);
    expect(r.ok).toBe(true);
  });

  it("accepts the Phipps shape when the staged query names no subjectId", async () => {
    await setup();
    const { subjectId: _s, ...noSubject } = SENT_1860;
    const r = await researchLogAppend({ projectPath: dir, ...op(await stage(noSubject)) } as any);
    expect(r.ok).toBe(true);
  });

  it("accepts a hand-typed negative with no stagedResultsRef", async () => {
    await setup();
    const r = await researchLogAppend({
      projectPath: dir,
      ...op(null, "negative", { query: { surname: "Phipps", residenceYearFrom: 1860, residenceYearTo: 1860 } }),
    } as any);
    expect(r.ok).toBe(true);
  });

  for (const outcome of ["positive", "partial"]) {
    it(`accepts the Phipps shape logged ${outcome}`, async () => {
      await setup();
      const r = await researchLogAppend({ projectPath: dir, ...op(await stage(), outcome) } as any);
      expect(r.ok).toBe(true);
    });
  }

  it("accepts when the subjectId is not a tree person", async () => {
    await setup();
    const r = await researchLogAppend({ projectPath: dir, ...op(await stage({ ...SENT_1860, subjectId: "I99" })) } as any);
    expect(r.ok).toBe(true);
  });

  for (const [label, url] of [
    ["no url", ""],
    ["a url that is not an ARK", "https://example.com/census/MHR9-JWT"],
  ]) {
    it(`accepts when the cited source has ${label}`, async () => {
      await setup(treeWith([{ ref: "S4" }], [], url));
      const r = await researchLogAppend({ projectPath: dir, ...op(await stage()) } as any);
      expect(r.ok).toBe(true);
    });
  }
});

describe("research_log_append — a page image_transcribe logged itself (#4721)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-4721-"));
    await writeProjectFile(join(dir, "research.json"), JSON.stringify(baseResearch(), null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(minimalTree, null, 2));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const log = async () => JSON.parse(await readFile(join(dir, "research.json"), "utf-8")).log as any[];

  /** The entry image_transcribe writes for its own read: positive, no plan item. */
  async function toolLoggedPage(writtenBy: string | null = "image_transcribe") {
    const handle = await stageSearchResults({
      projectPath: dir,
      tool: "image_transcribe",
      response: { query: { imageId: "004884748_02613" }, results: [{ id: "004884748_02613", transcription: "page" }] },
    });
    const first = await researchLogAppend({
      projectPath: dir, tool: "image_transcribe", stagedResultsRef: handle!.resultsRef,
      planItemId: null, outcome: "positive", resultsExamined: 1,
      ...(writtenBy ? { writtenBy } : {}),
    });
    expect(first.ok).toBe(true);
    return { ref: handle!.resultsRef, logId: (first as any).logId as string };
  }

  it("a hand-log naming another outcome and plan item returns the tool's entry and writes nothing", async () => {
    const { ref, logId } = await toolLoggedPage();
    const again = await researchLogAppend({
      projectPath: dir, tool: "image_transcribe", stagedResultsRef: ref,
      planItemId: "pli_007", outcome: "negative", resultsExamined: 1,
    });
    expect(again.ok).toBe(true);
    expect((again as any).alreadyLogged).toBe(true);
    expect((again as any).logId).toBe(logId);
    expect((again as any).validation.warnings.join(" ")).toMatch(/logged by image_transcribe itself.*outcome 'negative'/);
    expect(await log()).toHaveLength(1);
  });

  it("carries back a note it could not store, rather than dropping it behind ok", async () => {
    const { ref } = await toolLoggedPage();
    const again = await researchLogAppend({
      projectPath: dir, tool: "image_transcribe", stagedResultsRef: ref,
      outcome: "positive", resultsExamined: 1, notes: "Mary E. named as daughter of Benjamin F.",
    });
    expect(again.ok).toBe(true);
    expect((again as any).validation.warnings.join(" ")).toContain('this note was not stored: "Mary E. named as daughter of Benjamin F."');
    expect(await log()).toHaveLength(1);
  });

  it("does the same inside a batch", async () => {
    const { ref, logId } = await toolLoggedPage();
    const again = await researchLogAppend({
      projectPath: dir,
      ops: [{ tool: "image_transcribe", stagedResultsRef: ref, planItemId: "pli_007", outcome: "negative", resultsExamined: 1 } as any],
    });
    expect(again.ok).toBe(true);
    expect((again as any).results[0]).toMatchObject({ logId, alreadyLogged: true });
    expect(await log()).toHaveLength(1);
  });

  it("still refuses a re-send under another tool", async () => {
    const { ref } = await toolLoggedPage();
    const again = await researchLogAppend({
      projectPath: dir, tool: "record_read", stagedResultsRef: ref, outcome: "negative", resultsExamined: 1,
    });
    expect(again.ok).toBe(false);
    expect(await log()).toHaveLength(1);
  });

  it("still refuses a differing re-send of a page an agent logged by hand", async () => {
    const { ref } = await toolLoggedPage(null);
    const again = await researchLogAppend({
      projectPath: dir, tool: "image_transcribe", stagedResultsRef: ref,
      planItemId: "pli_007", outcome: "negative", resultsExamined: 1,
    });
    expect(again.ok).toBe(false);
    expect((again as any).errors.join(" ")).toMatch(/already logged as log_001/);
  });
});

describe("research_log_append — a name search in a browse-only collection is not a negative (§8.7)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "log-append-bo-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const writeProject = async (research: any) => {
    await writeFile(join(dir, "research.json"), JSON.stringify(research, null, 2));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify(minimalTree, null, 2));
  };
  const readJson = async (name: string) => JSON.parse(await readFile(join(dir, name), "utf-8"));

  // Live catalog figures, 2026-11-23 (`dev/probe-browse-only-collections.ts`).
  const CATALOG = new Map<string, CollectionCounts>([
    ["2036959", { personCount: 6, recordCount: 0, imageCount: 4302124, title: "Mississippi, Probate Records, 1781-1930" }],
    ["1680835", { personCount: 854756, recordCount: 425101, imageCount: 0, title: "Mississippi, Marriages, 1800-1911" }],
    ["1675510", { personCount: 3, recordCount: 2719982, imageCount: 0, title: "North Carolina, Deaths and Burials, 1898-1994" }],
    ["2228170", { personCount: 17694080, recordCount: 0, imageCount: 660318, title: "England, London, Electoral Registers, 1847-1913" }],
  ]);
  const loader = () => async () => CATALOG;
  const NAMES = { surname: "Holliday", givenName: "Eliza" };
  const pinned = (collectionId: unknown) => ({ ...NAMES, residencePlace: "Amite, Mississippi, United States", collectionId });
  // The unpinned same-name retry, already logged, clears the pinned-nil rule:
  // the path that wrote the tester's negatives.
  const retryLogged = () =>
    baseResearch([
      {
        id: "log_001",
        plan_item_id: null,
        performed: "2026-01-01T00:00:00.000Z",
        tool: "record_search",
        query: { ...NAMES },
        outcome: "negative",
        results_examined: 0,
        external_site: null,
        results_ref: null,
      },
    ]);
  const searchOp = (query: unknown, outcome = "negative") => ({
    tool: "record_search",
    query,
    outcome,
    resultsExamined: 0,
    resultsAvailable: 0,
    planItemId: null,
  });
  const captureOp = (url: string, outcome = "negative") => ({
    tool: "external_site",
    query: { url },
    outcome,
    resultsExamined: 0,
    planItemId: null,
    externalSite: { site: "familysearch_web", urlGenerated: url, captureReceived: true, captureFilename: "Holliday.pdf" },
  });
  const refusedAsBrowseOnly = async (r: any) => {
    expect(r.ok).toBe(false);
    const msg = (r.errors as string[]).join(" ");
    expect(msg).toContain("browse-only");
    expect(msg).toContain("Mississippi, Probate Records, 1781-1930 (collection 2036959)");
    expect(msg).toContain("image_search");
    expect((await readJson("research.json")).log).toHaveLength(1);
  };
  const written = async (r: any, n = 2) => {
    expect(r.ok).toBe(true);
    expect((await readJson("research.json")).log).toHaveLength(n);
  };

  describe("refused", () => {
    it("a record_search pinned to a browse-only collection, logged negative", async () => {
      await writeProject(retryLogged());
      await refusedAsBrowseOnly(
        await researchLogAppend({ projectPath: dir, ...searchOp(pinned("2036959")) } as any, { loadCatalog: loader() }),
      );
    });

    it("the same search logged partial", async () => {
      await writeProject(retryLogged());
      await refusedAsBrowseOnly(
        await researchLogAppend({ projectPath: dir, ...searchOp(pinned("2036959"), "partial") } as any, {
          loadCatalog: loader(),
        }),
      );
    });

    it("a stringified query", async () => {
      await writeProject(retryLogged());
      await refusedAsBrowseOnly(
        await researchLogAppend({ projectPath: dir, ...searchOp(JSON.stringify(pinned("2036959"))) } as any, {
          loadCatalog: loader(),
        }),
      );
    });

    it("a collectionId sent as a number", async () => {
      await writeProject(retryLogged());
      await refusedAsBrowseOnly(
        await researchLogAppend({ projectPath: dir, ...searchOp(pinned(2036959)) } as any, { loadCatalog: loader() }),
      );
    });

    it("a staged record_search whose staged query is pinned there", async () => {
      await writeProject(retryLogged());
      const handle = await stageSearchResults({
        projectPath: dir,
        tool: "record_search",
        response: { query: pinned("2036959"), results: [{ recordId: "A" }] },
      });
      await refusedAsBrowseOnly(
        await researchLogAppend(
          {
            projectPath: dir,
            tool: "record_search",
            outcome: "partial",
            stagedResultsRef: handle!.resultsRef,
            planItemId: null,
          } as any,
          { loadCatalog: loader() },
        ),
      );
    });

    it("a capture of a hand-written FamilySearch URL with f.collectionId", async () => {
      await writeProject(retryLogged());
      await refusedAsBrowseOnly(
        await researchLogAppend(
          {
            projectPath: dir,
            ...captureOp(
              "https://www.familysearch.org/search/record/results?q.surname=Holliday&q.residencePlace=Amite%2C%20Mississippi&f.collectionId=2036959",
            ),
          } as any,
          { loadCatalog: loader() },
        ),
      );
    });

    it("the same collection in the /search/collection/<id> shape", async () => {
      await writeProject(retryLogged());
      await refusedAsBrowseOnly(
        await researchLogAppend(
          {
            projectPath: dir,
            ...captureOp("https://www.familysearch.org/search/collection/2036959?q.surname=Holliday"),
          } as any,
          { loadCatalog: loader() },
        ),
      );
    });

    it("stays refused when batched with its unpinned retry, and names only that op", async () => {
      await writeProject(baseResearch());
      const r: any = await researchLogAppend(
        { projectPath: dir, ops: [searchOp(pinned("2036959")), searchOp({ ...NAMES })] } as any,
        { loadCatalog: loader() },
      );
      expect(r.ok).toBe(false);
      expect(r.errors).toHaveLength(1);
      expect(r.errors[0]).toMatch(/^ops\[0\]: .*browse-only/);
      expect((await readJson("research.json")).log).toHaveLength(0);
    });

    it("returns both messages when the pinned-nil rule also fires", async () => {
      await writeProject(baseResearch());
      const r: any = await researchLogAppend({ projectPath: dir, ...searchOp(pinned("2036959")) } as any, {
        loadCatalog: loader(),
      });
      expect(r.ok).toBe(false);
      expect(r.errors).toHaveLength(2);
      expect(r.errors[0]).toContain("browse-only");
      expect(r.errors[1]).toMatch(/0 results pinned to `collectionId: "2036959"`/);
    });
  });

  describe("accepted", () => {
    for (const [id, why] of [
      ["1680835", "a name-searchable collection"],
      ["1675510", "3 persons but no page images: the person count alone decides"],
      ["2228170", "no records counted but millions of persons"],
    ] as const) {
      it(`${id}: ${why}`, async () => {
        await writeProject(retryLogged());
        await written(
          await researchLogAppend({ projectPath: dir, ...searchOp(pinned(id)) } as any, { loadCatalog: loader() }),
        );
      });
    }

    for (const outcome of ["positive", "error"]) {
      it(`the browse-only collection logged ${outcome}`, async () => {
        await writeProject(retryLogged());
        await written(
          await researchLogAppend(
            { projectPath: dir, ...searchOp(pinned("2036959"), outcome), resultsExamined: outcome === "positive" ? 1 : 0, resultsAvailable: outcome === "positive" ? 1 : 0 } as any,
            { loadCatalog: loader() },
          ),
        );
      });
    }

    it("the collection's bare landing page, where a browse starts", async () => {
      await writeProject(retryLogged());
      await written(
        await researchLogAppend(
          { projectPath: dir, ...captureOp("https://www.familysearch.org/search/collection/2036959") } as any,
          { loadCatalog: loader() },
        ),
      );
    });

    it("a URL on another host carrying the same parameter", async () => {
      await writeProject(retryLogged());
      await written(
        await researchLogAppend(
          {
            projectPath: dir,
            ...captureOp("https://www.ancestry.com/search/?q.surname=Holliday&f.collectionId=2036959"),
            externalSite: {
              site: "ancestry",
              urlGenerated: "https://www.ancestry.com/search/?q.surname=Holliday&f.collectionId=2036959",
              captureReceived: true,
              captureFilename: "Holliday.pdf",
            },
          } as any,
          { loadCatalog: loader() },
        ),
      );
    });

    it("no loader: the check does not run", async () => {
      await writeProject(retryLogged());
      await written(await researchLogAppend({ projectPath: dir, ...searchOp(pinned("2036959")) } as any));
    });

    for (const [label, load] of [
      ["a loader that throws", async () => {
        throw new Error("network down");
      }],
      ["a spent FamilySearch budget", async () => {
        throw markFsRefusal(new Error("FamilySearch budget spent"));
      }],
    ] as const) {
      it(`${label}: writes, and warns that the check did not run`, async () => {
        await writeProject(retryLogged());
        const r: any = await researchLogAppend({ projectPath: dir, ...searchOp(pinned("2036959")) } as any, {
          loadCatalog: load as any,
        });
        await written(r);
        expect(r.validation.warnings.join(" ")).toMatch(/browse-only check did not run on ops\[0\] \(collection 2036959\)/);
      });
    }
  });

  describe("familySearchCollectionIdOf", () => {
    it.each([
      ["https://www.familysearch.org/search/record/results?q.surname=X&f.collectionId=2036959", "2036959"],
      ["https://familysearch.org/search/collection/2036959?q.givenName=Eliza", "2036959"],
      ["https://www.familysearch.org/search/collection/2036959/?q.surname=X", "2036959"],
    ])("reads %s", (url, id) => {
      expect(familySearchCollectionIdOf(url)).toBe(id);
    });
    it.each([
      ["a landing page", "https://www.familysearch.org/search/collection/2036959"],
      ["a full-text search", "https://www.familysearch.org/search/full-text/results?q.text=Holliday&f.collectionId=2036959"],
      ["another host", "https://www.ancestry.com/search/?q.surname=X&f.collectionId=2036959"],
      ["a look-alike host", "https://familysearch.org.example.com/search/collection/2036959?q.surname=X"],
      ["not a URL", "familysearch 2036959"],
      ["a search with no collection", "https://www.familysearch.org/search/record/results?q.surname=X"],
    ])("ignores %s", (_label, url) => {
      expect(familySearchCollectionIdOf(url)).toBeUndefined();
    });
  });
});
