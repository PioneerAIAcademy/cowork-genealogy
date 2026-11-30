// Issue #4815: the persona-group read is bounded, so a slow store never holds
// up the search or read the mark rides on.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

vi.mock("../../src/utils/results-staging.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/results-staging.js")>();
  return { ...actual, personaGroups: vi.fn(() => new Promise<never>(() => {})) };
});

import { projectSourceLookup, PERSONA_GROUPS_BUDGET_MS } from "../../src/utils/in-project.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "in-project-budget-"));
  await writeFile(
    join(dir, "research.json"),
    JSON.stringify({ log: [], assertions: [{ assertion_id: "a_1", source_id: "src_009", record_id: "ark:/61903/1:1:MHB7-S1J" }] }),
    "utf-8",
  );
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("projectSourceLookup under a persona-group read that never finishes", () => {
  it("answers within the budget, still marking a record on its own id and on the household passed in", async () => {
    const started = Date.now();
    const lookup = await projectSourceLookup(dir, 50);
    expect(Date.now() - started).toBeLessThan(PERSONA_GROUPS_BUDGET_MS);
    expect(await lookup("MHB7-S1J")).toBe("src_009");
    expect(await lookup("MHB7-S2K", ["ark:/61903/1:1:MHB7-S1J"])).toBe("src_009");
    expect(await lookup("MHB7-S2K")).toBeUndefined();
  });
});
