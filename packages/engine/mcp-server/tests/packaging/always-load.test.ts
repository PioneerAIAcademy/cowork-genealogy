import { describe, it, expect } from "vitest";
import { ALWAYS_LOAD } from "../../src/tool-schemas.js";
import { listTools } from "../helpers/list-tools.js";

// Pins the tools exempt from ToolSearch deferral. Changing the set is a
// cost decision: re-measure against the e2e corpus and update this list with it.
const PINNED = ["record_read", "user_tree_note"];

const KEY = "anthropic/alwaysLoad";

describe("ALWAYS_LOAD", () => {
  it("is exactly the pinned set", () => {
    expect([...ALWAYS_LOAD].sort()).toEqual(PINNED);
  });

  it("reaches tools/list as a top-level _meta key on exactly the pinned tools", async () => {
    const tools = await listTools();
    const flagged = tools.filter((t) => t._meta?.[KEY] === true).map((t) => t.name).sort();
    expect(flagged).toEqual(PINNED);
    for (const t of tools) {
      if (!PINNED.includes(t.name)) expect(t._meta, t.name).toBeUndefined();
      expect(JSON.stringify(t.inputSchema), t.name).not.toContain(KEY);
    }
  });
});
