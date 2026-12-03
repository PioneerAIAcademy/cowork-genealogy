import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";

// #4865 PR 2: a store failure while reading `external-collections.json` is a fault
// in every tool that checks a collection against it, and in `timeline_build`'s
// embedded write. A corrupt file stays each tool's refusal: `external_links_search`
// rebuilds it.
import { connectorToolResult, writerToolResult, type OkFalseResult } from "../../src/tool-result.js";
import { getProjectStore, setProjectStore, type ProjectStore } from "../../src/store/project-store.js";
import { ProjectReadFault } from "../../src/utils/project-io.js";
import { fileStoreOnly } from "../helpers/store-backend.js";
import { buildExternalSearchUrlTool } from "../../src/tools/build-external-search-url.js";
import { researchLogAppend } from "../../src/tools/research-log-append.js";
import { researchAppend } from "../../src/tools/research-append.js";
import { timelineBuild } from "../../src/tools/timeline-build.js";

const SCENARIOS = resolve(__dirname, "../../../../../eval/fixtures/scenarios");
const FILE = "external-collections.json";
const COLLECTION = "https://www.ancestry.com/search/collections/7163/";
const pgDown = Object.assign(new Error("connect ECONNREFUSED db.internal:5432"), { code: "ECONNREFUSED" });

let dir: string;
let realStore: ProjectStore;
beforeEach(async () => {
  realStore = getProjectStore();
  dir = await mkdtemp(join(tmpdir(), "ext-collections-fault-"));
  for (const f of ["research.json", "tree.gedcomx.json"]) {
    await copyFile(join(SCENARIOS, "mid-research-flynn", f), join(dir, f));
  }
});
afterEach(async () => {
  setProjectStore(realStore);
  await rm(dir, { recursive: true, force: true });
});

/** The real store with `method` rejecting whenever `when(ref)` holds. */
function failing(method: "exists" | "readText", when: (ref: string) => boolean): ProjectStore {
  return new Proxy(realStore, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (prop === method) {
        return (p: string, ref: string) => (when(ref) ? Promise.reject(pgDown) : (v as Function).call(target, p, ref));
      }
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** Both ways the read can fail: checking the file is there, and reading it. */
const storeFailures: Array<[string, () => Promise<ProjectStore>]> = [
  ["checking the file exists", async () => failing("exists", (ref) => ref === FILE)],
  [
    "reading the file",
    async () => {
      await writeFile(join(dir, FILE), JSON.stringify({ places: {} }), "utf-8");
      return failing("readText", (ref) => ref === FILE);
    },
  ],
];

function asConnectorSees(result: unknown): { isError: boolean; body: any } {
  const env = connectorToolResult(writerToolResult(result as OkFalseResult)) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  return { isError: env.isError ?? false, body: JSON.parse(env.content[0].text) };
}

function expectFault(result: unknown): void {
  const text = JSON.stringify(result);
  expect(text).toMatch(/external-collections\.json could not be read from the project store \(ECONNREFUSED\)/);
  expect(text).not.toMatch(/db\.internal/);
  const seen = asConnectorSees(result);
  expect(seen.isError).toBe(true);
  expect(seen.body.refused).toBeUndefined();
}

const logOp = {
  tool: "external_site" as const,
  query: { surname: "Flynn" },
  outcome: "partial",
  resultsExamined: 0,
  externalSite: { site: "ancestry", urlGenerated: COLLECTION, captureReceived: false },
};

async function planItemWithCollection() {
  return researchAppend(
    {
      projectPath: dir,
      section: "plan_items",
      op: "append",
      planId: "pl_002",
      entry: {
        sequence: 9,
        record_type: "census",
        jurisdiction: "Pennsylvania, United States",
        date_range: "1870",
        repository: "Ancestry",
        rationale: "A curated collection.",
        fallback_for: null,
        status: "planned",
        collection_url: COLLECTION,
      },
    } as never,
    undefined as never,
  );
}

describe.each(storeFailures)("a store failure %s is a fault (#4865)", (_label, make) => {
  it("build_external_search_url, with a collection baseUrl, throws it", async () => {
    setProjectStore(await make());
    const call = buildExternalSearchUrlTool({
      site: "ancestry",
      attributes: { surname: "Flynn" },
      baseUrl: COLLECTION,
      projectPath: dir,
    } as never);
    await expect(call).rejects.toBeInstanceOf(ProjectReadFault);
    await expect(call).rejects.not.toThrow(/db\.internal/);
  });

  it("build_external_search_url, site-wide, throws it", async () => {
    setProjectStore(await make());
    const call = buildExternalSearchUrlTool({
      site: "ancestry",
      attributes: { surname: "Flynn" },
      standardPlace: "Pennsylvania, United States",
      projectPath: dir,
    } as never);
    await expect(call).rejects.toThrow(/external-collections\.json could not be read from the project store \(ECONNREFUSED\)/);
  });

  it("research_log_append (single form) tags it", async () => {
    setProjectStore(await make());
    expectFault(await researchLogAppend({ projectPath: dir, ...logOp } as never));
  });

  it("research_log_append (batch form) tags it", async () => {
    setProjectStore(await make());
    expectFault(await researchLogAppend({ projectPath: dir, ops: [logOp] } as never));
  });

  it("research_append, setting a collection_url, tags it", async () => {
    setProjectStore(await make());
    expectFault(await planItemWithCollection());
  });
});

describe("a corrupt external-collections.json stays a refusal", () => {
  beforeEach(async () => {
    fileStoreOnly("a document that is not JSON: Postgres jsonb cannot hold one");
    await writeFile(join(dir, FILE), "{ not json", "utf-8");
  });

  it("build_external_search_url refuses, naming the re-fetch", async () => {
    const r = await buildExternalSearchUrlTool({
      site: "ancestry",
      attributes: { surname: "Flynn" },
      baseUrl: COLLECTION,
      projectPath: dir,
    } as never);
    expect(r.ok).toBe(false);
    expect(asConnectorSees(r).body.refused).toBeTypeOf("string");
  });

  it.each([
    ["research_log_append", () => researchLogAppend({ projectPath: dir, ...logOp } as never)],
    ["research_append", planItemWithCollection],
  ])("%s refuses", async (_n, run) => {
    const r = await run();
    expect(JSON.stringify(r)).toContain("cannot be checked");
    const seen = asConnectorSees(r);
    expect(seen.isError).toBe(false);
    expect(seen.body.refused).toBeTypeOf("string");
  });
});

describe("timeline_build keeps the tag from its embedded write", () => {
  it("a store failure inside research_append reaches a connector with isError", async () => {
    // timeline_build's own reads pass; the second read of each file, inside the
    // embedded research_append, fails.
    const seen = new Set<string>();
    setProjectStore(failing("readText", (ref) => {
      if (seen.has(ref)) return true;
      seen.add(ref);
      return false;
    }));
    const r = await timelineBuild(
      { projectPath: dir, personId: "I1" },
      {
        resolvePlace: async (t: string) =>
          ({ Ireland: "Ireland", Pennsylvania: "Pennsylvania, United States" } as Record<string, string>)[t] ?? null,
        placeCoords: async () => null,
      } as never,
    );
    expect(r.ok).toBe(false);
    const text = JSON.stringify(r);
    expect(text).toMatch(/could not be read from the project store \(ECONNREFUSED\)/);
    const conn = asConnectorSees(r);
    expect(conn.isError).toBe(true);
    expect(conn.body.refused).toBeUndefined();
  });
});
