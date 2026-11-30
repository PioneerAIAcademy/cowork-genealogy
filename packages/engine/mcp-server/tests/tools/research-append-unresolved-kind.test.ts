import { describe, it, expect } from "vitest";
import { join } from "path";
import { cp, mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { researchAppend } from "../../src/tools/research-append.js";

// A write that names how a conflict was settled but leaves it unresolved is a
// resolve missing its status. Accepted, it counted as a weighing, and the
// resolve sent next was refused as a second one while c_001 sat bare
// (test 002, flynn-multi-conflict, 2026-11-25).

const SCENARIOS = join(__dirname, "../../../../../eval/fixtures/scenarios");

async function withScenario(body: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "unresolved-kind-"));
  try {
    for (const f of ["research.json", "tree.gedcomx.json"]) {
      await cp(join(SCENARIOS, "flynn-multi-conflict", f), join(dir, f));
    }
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const weighing = {
  independence_analysis: "The 1850 and 1860 censuses are separate enumerations; the death certificate is independent of both.",
  weighing_analysis: "The same household in 1850 and 1860, ages agreeing, and the certificate names Thomas as father.",
  resolution_rationale: "The household 84 Patrick (a_001) is the man who died in 1908; the household 197 rival has no record on file.",
  preferred_assertion_id: "a_001",
};
const update = (fields: Record<string, unknown>) => ({ section: "conflicts", op: "update", entryId: "c_002", fields });
const run = (dir: string, op: object) => researchAppend({ projectPath: dir, ...op } as any) as Promise<any>;
const errors = (r: any) => JSON.stringify(r.errors ?? []);

describe("a conflict left unresolved that names a resolution_kind", () => {
  it("is refused, writes nothing, and the resolve sent next is accepted", async () => {
    await withScenario(async (dir) => {
      const before = await readFile(join(dir, "research.json"), "utf-8");
      const r = await run(dir, update({ ...weighing, resolution_kind: "competitor" }));
      expect(r.ok).toBe(false);
      expect(errors(r)).toContain("is left unresolved but names resolution_kind");
      expect(errors(r)).toContain("add status 'resolved'");
      expect(await readFile(join(dir, "research.json"), "utf-8")).toBe(before);

      const again = await run(dir, update({ ...weighing, resolution_kind: "competitor", status: "resolved" }));
      expect(again.ok, errors(again)).toBe(true);
    });
  });

  it("is refused on an append", async () => {
    await withScenario(async (dir) => {
      const r = await run(dir, {
        section: "conflicts",
        op: "append",
        entry: {
          conflict_type: "fact",
          disputed_attribute: "birthplace",
          description: "Patrick's birthplace",
          competing_assertion_ids: ["a_001", "a_013"],
          blocks_question_ids: ["q_001"],
          status: "unresolved",
          resolution_kind: "competitor",
        },
      });
      expect(r.ok).toBe(false);
      expect(errors(r)).toContain("is left unresolved but names resolution_kind");
    });
  });

  it("is refused the same way when the op is sent flat", async () => {
    await withScenario(async (dir) => {
      const flatUpdate = await run(dir, { ops: [{ section: "conflicts", op: "update", entryId: "c_002", ...weighing, resolution_kind: "competitor" }] });
      expect(flatUpdate.ok).toBe(false);
      expect(errors(flatUpdate)).toContain("is left unresolved but names resolution_kind");
      const flatResolve = await run(dir, { ops: [{ section: "conflicts", op: "update", entryId: "c_002", ...weighing, resolution_kind: "competitor", status: "resolved" }] });
      expect(flatResolve.ok, errors(flatResolve)).toBe(true);
    });
  });

  it("still accepts a weighing left open, with or without a leaning, and an explicit null kind", async () => {
    for (const fields of [
      { ...weighing, preferred_assertion_id: null },
      { ...weighing },
      { ...weighing, preferred_assertion_id: null, resolution_kind: null, status: "unresolved" },
    ]) {
      await withScenario(async (dir) => {
        const r = await run(dir, update(fields));
        expect(r.ok, `${JSON.stringify(fields).slice(0, 80)}: ${errors(r)}`).toBe(true);
      });
    }
  });

  it("is refused on a re-open that keeps the old kind, and accepted when the re-open clears it", async () => {
    await withScenario(async (dir) => {
      const resolved = await run(dir, update({ ...weighing, resolution_kind: "competitor", status: "resolved" }));
      expect(resolved.ok, errors(resolved)).toBe(true);
      const keeps = await run(dir, update({ status: "unresolved" }));
      expect(keeps.ok).toBe(false);
      expect(errors(keeps)).toContain("is left unresolved but names resolution_kind");
      const clears = await run(dir, update({ status: "unresolved", resolution_kind: null, preferred_assertion_id: null }));
      expect(clears.ok, errors(clears)).toBe(true);
    });
  });
});
