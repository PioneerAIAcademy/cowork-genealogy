// Issue #4815: which project sources already cite a record.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { projectSourcesForRecord } from "../../src/utils/in-project.js";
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

describe("projectSourcesForRecord", () => {
  it("widens by the persona groups and reduces every spelling", () => {
    const research = { assertions: [citing(`ark:/61903/1:1:${FATHER}`)] };
    const group = new Set([FATHER, SON]);
    const groups = new Map([[FATHER, group], [SON, group]]);
    expect([...projectSourcesForRecord(research, groups, `https://familysearch.org/ark:/61903/1:1:${SON}`)]).toEqual(["src_009"]);
    expect([...projectSourcesForRecord(research, new Map(), SON)]).toEqual([]);
  });
});
