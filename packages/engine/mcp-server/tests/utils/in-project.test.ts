// Issue #4815: a record a project source already cites is marked `inProject`.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  markRecordReadInProject,
  markSearchResultsInProject,
  projectSourceLookup,
  projectSourcesForRecord,
} from "../../src/utils/in-project.js";
import { stageSearchResults } from "../../src/utils/results-staging.js";
import { fileStoreOnly } from "../helpers/store-backend.js";

const FATHER = "MHB7-S1J";
const SON = "MHB7-S2K";
const STRANGER = "ZZZZ-999";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "in-project-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function writeResearch(research: Record<string, unknown>): Promise<void> {
  await writeFile(join(dir, "research.json"), JSON.stringify(research, null, 2), "utf-8");
}

function citing(recordId: unknown, sourceId = "src_009"): Record<string, unknown> {
  return { assertion_id: `a_${sourceId}`, source_id: sourceId, ...(recordId === undefined ? {} : { record_id: recordId }) };
}

/** A `record_read` of the father's household, staged and logged, so the son's
 *  persona ARK shares the record with the father's. */
async function logHousehold(): Promise<Record<string, unknown>> {
  const staged = await stageSearchResults({
    projectPath: dir,
    tool: "record_read",
    response: {
      query: { recordId: `ark:/61903/1:1:${FATHER}` },
      results: [
        {
          recordId: `ark:/61903/1:1:${FATHER}`,
          gedcomx: {
            persons: [
              { id: FATHER, ark: `ark:/61903/1:1:${FATHER}` },
              { id: SON, ark: `https://www.familysearch.org/ark:/61903/1:1:${SON}` },
            ],
          },
        },
      ],
    },
  });
  return { id: "log_001", tool: "record_read", query: { recordId: `ark:/61903/1:1:${FATHER}` }, results_ref: staged!.resultsRef };
}

describe("projectSourceLookup", () => {
  it.each([
    ["the canonical ark", `ark:/61903/1:1:${FATHER}`],
    ["the full https URL", `https://www.familysearch.org/ark:/61903/1:1:${FATHER}`],
    ["the URL with ?lang=en", `https://www.familysearch.org/ark:/61903/1:1:${FATHER}?lang=en`],
    ["the bare id", FATHER],
    ["the type-prefixed bare ark", `1:1:${FATHER}`],
  ])("matches a record_id stored as %s, whichever spelling asks", async (_label, stored) => {
    await writeResearch({ log: [], assertions: [citing(stored)] });
    const lookup = await projectSourceLookup(dir);
    for (const asked of [
      `ark:/61903/1:1:${FATHER}`,
      `https://www.familysearch.org/ark:/61903/1:1:${FATHER}?lang=en`,
      FATHER,
      `1:1:${FATHER}`,
    ]) {
      expect(await lookup(asked)).toBe("src_009");
    }
  });

  it("marks a household member through the record_read sidecar that lists both persona ARKs", async () => {
    await writeResearch({ log: [await logHousehold()], assertions: [citing(`ark:/61903/1:1:${FATHER}`)] });
    const lookup = await projectSourceLookup(dir);
    expect(await lookup(`ark:/61903/1:1:${SON}`)).toBe("src_009");
  });

  it("does not mark a household member that owns an uncited accepted hint, as extraction_append extracts it", async () => {
    const hint = { id: "log_002", tool: "person_record_matches", outcome: "positive", query: { recordId: `ark:/61903/1:1:${SON}` } };
    await writeResearch({ log: [await logHousehold(), hint], assertions: [citing(`ark:/61903/1:1:${FATHER}`)] });
    const lookup = await projectSourceLookup(dir);
    expect(await lookup(`ark:/61903/1:1:${SON}`)).toBeUndefined();
    expect(await lookup(`ark:/61903/1:1:${FATHER}`)).toBe("src_009");
  });

  it("does not mark a household member whose own logged read nothing cites, as extraction_append extracts it", async () => {
    const sonRead = await stageSearchResults({
      projectPath: dir,
      tool: "record_read",
      response: {
        query: { recordId: `ark:/61903/1:1:${SON}` },
        results: [{ recordId: `ark:/61903/1:1:${SON}`, gedcomx: { persons: [{ id: SON, ark: `ark:/61903/1:1:${SON}` }] } }],
      },
    });
    const own = { id: "log_003", tool: "record_read", query: { recordId: `ark:/61903/1:1:${SON}` }, results_ref: sonRead!.resultsRef };
    await writeResearch({ log: [await logHousehold(), own], assertions: [citing(`ark:/61903/1:1:${FATHER}`)] });
    const lookup = await projectSourceLookup(dir);
    expect(await lookup(`ark:/61903/1:1:${SON}`)).toBeUndefined();
    expect(await lookup(`ark:/61903/1:1:${FATHER}`)).toBe("src_009");
  });

  it("does not mark a different persona when no sidecar links it", async () => {
    await writeResearch({ log: [], assertions: [citing(`ark:/61903/1:1:${FATHER}`)] });
    const lookup = await projectSourceLookup(dir);
    expect(await lookup(`ark:/61903/1:1:${SON}`)).toBeUndefined();
    expect(await lookup(`ark:/61903/1:1:${STRANGER}`)).toBeUndefined();
  });

  it("ignores a source whose assertions carry no record_id, even when its where_within names the ark", async () => {
    await writeResearch({
      log: [],
      sources: [{ source_id: "src_009", citation_detail: { where_within: `ark:/61903/1:1:${FATHER}` } }],
      assertions: [citing(undefined)],
    });
    expect(await (await projectSourceLookup(dir))(FATHER)).toBeUndefined();
  });

  it("marks nothing, without throwing, with no research.json, no assertions, or no project", async () => {
    expect(await (await projectSourceLookup(dir))(FATHER)).toBeUndefined();
    await writeResearch({ log: [] });
    expect(await (await projectSourceLookup(dir))(FATHER)).toBeUndefined();
    await writeResearch({ log: [], assertions: [] });
    expect(await (await projectSourceLookup(dir))(FATHER)).toBeUndefined();
    expect(await (await projectSourceLookup(undefined))(FATHER)).toBeUndefined();
    expect(await (await projectSourceLookup("  "))(FATHER)).toBeUndefined();
  });

  it("marks nothing on a research.json that is not JSON", async () => {
    fileStoreOnly("a document that is not JSON: the hosted store cannot hold one");
    await writeFile(join(dir, "research.json"), "{ not json", "utf-8");
    expect(await (await projectSourceLookup(dir))(FATHER)).toBeUndefined();
  });
});

describe("projectSourcesForRecord", () => {
  it("widens by the persona groups and reduces every spelling", () => {
    const research = { assertions: [citing(`ark:/61903/1:1:${FATHER}`)] };
    const group = new Set([FATHER, SON]);
    const groups = new Map([[FATHER, group], [SON, group]]);
    expect([...projectSourcesForRecord(research, groups, `https://familysearch.org/ark:/61903/1:1:${SON}`)]).toEqual(["src_009"]);
    expect([...projectSourcesForRecord(research, new Map(), SON)]).toEqual([]);
  });
});

describe("markSearchResultsInProject", () => {
  it("marks the cited row with its source id, leaves the other row with no key, and copies", async () => {
    await writeResearch({ log: [], assertions: [citing(`ark:/61903/1:1:${FATHER}`)] });
    const answer = {
      totalMatches: 2,
      results: [{ recordId: `ark:/61903/1:1:${FATHER}` }, { recordId: `ark:/61903/1:1:${STRANGER}` }],
    };
    const out = await markSearchResultsInProject(dir, answer);
    expect(out.results[0]).toEqual({ recordId: `ark:/61903/1:1:${FATHER}`, inProject: "src_009" });
    expect(out.results[1]).not.toHaveProperty("inProject");
    expect(answer.results[0]).not.toHaveProperty("inProject");
    expect(out.totalMatches).toBe(2);
  });

  it("returns the same answer when nothing matches or there are no rows", async () => {
    await writeResearch({ log: [], assertions: [citing(`ark:/61903/1:1:${FATHER}`)] });
    const miss = { results: [{ recordId: STRANGER }] };
    expect(await markSearchResultsInProject(dir, miss)).toBe(miss);
    const nil = { results: [] };
    expect(await markSearchResultsInProject(dir, nil)).toBe(nil);
  });
});

describe("markRecordReadInProject", () => {
  it("marks the answer for the caller's id and copies it", async () => {
    await writeResearch({ log: [], assertions: [citing(`ark:/61903/1:1:${FATHER}`)] });
    const answer = { persons: [] };
    const out = await markRecordReadInProject(dir, answer, FATHER);
    expect(out).toEqual({ persons: [], inProject: "src_009" });
    expect(answer).not.toHaveProperty("inProject");
    expect(await markRecordReadInProject(dir, answer, STRANGER)).toBe(answer);
    const household = { persons: [{ id: SON, ark: `ark:/61903/1:1:${SON}` }, { id: FATHER, ark: `ark:/61903/1:1:${FATHER}` }] };
    expect(await markRecordReadInProject(dir, household, SON)).toBe(household);
    expect(await markRecordReadInProject(undefined, answer, FATHER)).toBe(answer);
  });
});
