import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #4865 PR 2: each tool that returns a failed project read as `{ ok: false }`
// tags a store fault (`faultIfProjectRead`), so `writerToolResult` keeps
// `isError` and a connector caller gets no `refused` note. A missing file stays a
// refusal. Called directly, then wrapped exactly as the dispatcher wraps it.
import { LOCAL } from "../../src/auth/principal.js";
import { connectorToolResult, writerToolResult, type OkFalseResult } from "../../src/tool-result.js";
import { getProjectStore, setProjectStore, type ProjectStore } from "../../src/store/project-store.js";
import { seedProject } from "../helpers/seed-project.js";
import { fileStoreOnly } from "../helpers/store-backend.js";
import { extractionAppend } from "../../src/tools/extraction-append.js";
import { censusChildrenGapTool } from "../../src/tools/census-children-gap.js";
import { treeForget } from "../../src/tools/tree-forget.js";
import { researchQuery } from "../../src/tools/research-query.js";
import { mergeTreePersons } from "../../src/tools/merge-tree-persons.js";
import { treeEdit } from "../../src/tools/tree-edit.js";
import { materializeFacts } from "../../src/tools/materialize-facts.js";
import { researchAppendFromCaller } from "../../src/tools/research-append.js";
import { researchLogAppend } from "../../src/tools/research-log-append.js";

let root: string;
let projectPath: string;
let realStore: ProjectStore;
beforeAll(async () => {
  realStore = getProjectStore();
  root = await mkdtemp(join(tmpdir(), "returned-fault-tools-"));
  projectPath = join(root, "proj");
  await seedProject(realStore, projectPath, "Fault");
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
afterEach(() => setProjectStore(realStore));

const pgDown = Object.assign(new Error("connect ECONNREFUSED db.internal:5432"), { code: "ECONNREFUSED" });

/** The real store with `readText` made to reject. */
function readFails(): ProjectStore {
  return new Proxy(realStore, {
    get(target, prop, receiver) {
      if (prop === "readText") return () => Promise.reject(pgDown);
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** What a connector caller receives for `result`. */
function asConnectorSees(result: unknown): { isError: boolean; body: any } {
  const env = connectorToolResult(writerToolResult(result as OkFalseResult)) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  return { isError: env.isError ?? false, body: JSON.parse(env.content[0].text) };
}

const tools: Array<[string, (p: string) => Promise<unknown>]> = [
  ["extraction_append", (p) => extractionAppend({ projectPath: p, recordIds: ["MXYZ-123"] } as never, LOCAL)],
  [
    "census_children_gap",
    (p) =>
      censusChildrenGapTool({
        projectPath: p,
        motherId: "I1",
        censuses: [{ year: 1900, recordId: "MXYZ-123", childrenBorn: 3, childrenLiving: 2 }],
      } as never),
  ],
  ["tree_forget", (p) => treeForget({ projectPath: p, forget: [{ selector: "birth-of", personId: "I1" }], dryRun: true } as never)],
  ["research_query", (p) => researchQuery({ projectPath: p, section: "log" } as never)],
  ["merge_tree_persons", (p) => mergeTreePersons({ projectPath: p, survivorId: "I1", duplicateId: "I2" } as never)],
  ["tree_edit", (p) => treeEdit({ projectPath: p, ops: [{ operation: "update_person", personId: "I1", gender: "Female" }] } as never)],
  ["materialize_facts", (p) => materializeFacts({ projectPath: p, ops: [{ assertionId: "a_001" }] } as never)],
  [
    "research_append",
    (p) => researchAppendFromCaller({ projectPath: p, section: "objectives", op: "append", entry: { text: "x" } } as never, null),
  ],
  [
    "research_append (plan form)",
    (p) =>
      researchAppendFromCaller(
        { projectPath: p, plan: { objective_id: "obj_001", title: "x" }, planItems: [{ description: "x" }] } as never,
        null,
      ),
  ],
  ["research_log_append", (p) => researchLogAppend({ projectPath: p, ops: [{ tool: "record_search", query: { surname: "x" }, resultCount: 0 }] } as never)],
];

describe("a returned project-read fault is tagged (#4865)", () => {
  it.each(tools)("%s: a store read failure reaches a connector with isError, no refused note", async (_n, run) => {
    setProjectStore(readFails());
    const result = (await run(projectPath)) as { ok?: boolean; errors?: string[] };
    expect(result.ok).toBe(false);
    expect((result.errors ?? []).join(" ")).toMatch(/could not be read from the project store \(ECONNREFUSED\)/);
    expect(JSON.stringify(result)).not.toMatch(/db\.internal/);
    const seen = asConnectorSees(result);
    expect(seen.isError).toBe(true);
    expect(seen.body.refused).toBeUndefined();
  });

  it.each(tools)("%s: a missing project file is still a refusal", async (_n, run) => {
    const half = join(root, `half-${_n}`);
    await seedProject(realStore, half, "Half");
    const missing = /^research_/.test(_n) ? "research.json" : "tree.gedcomx.json";
    await rm(join(half, missing));
    const result = (await run(half)) as { ok?: boolean; errors?: string[] };
    expect(result.ok).toBe(false);
    expect((result.errors ?? []).join(" ")).toContain(`${missing} not found in projectPath`);
    const seen = asConnectorSees(result);
    expect(seen.isError).toBe(false);
    expect(typeof seen.body.refused).toBe("string");
  });
});

describe("a corrupt project file is a fault", () => {
  it("research_query tags invalid JSON too", async () => {
    fileStoreOnly("a document that is not JSON: Postgres jsonb cannot hold one");
    const bad = join(root, "bad-json");
    await seedProject(realStore, bad, "Bad");
    await rm(join(bad, "research.json"));
    await writeFile(join(bad, "research.json"), "{ not json", "utf-8");
    const result = (await researchQuery({ projectPath: bad, section: "log" } as never)) as { ok?: boolean; errors?: string[] };
    expect(result.ok).toBe(false);
    expect((result.errors ?? []).join(" ")).toMatch(/research\.json is not valid JSON/);
    const seen = asConnectorSees(result);
    expect(seen.isError).toBe(true);
    expect(seen.body.refused).toBeUndefined();
  });
});
