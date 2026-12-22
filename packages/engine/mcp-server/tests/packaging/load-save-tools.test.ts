import { describe, expect, it } from "vitest";
import { allToolSchemas, LOAD_SAVE_TOOLS_IN, openWithLoadSaveTools } from "../../src/tool-schemas.js";
import { LOAD_SAVE_TOOLS } from "../../src/utils/note-reminder.js";
import { connectedClient } from "../helpers/list-tools.js";

// Where a client defers tools, the model reads person_read's description before it picks
// the rest; opening it by asking for the save tools is what gets them loaded
// (docs/specs/user-tree-tools-spec.md, "Keeping research notes").
describe("the descriptions that ask the model to load the save tools", () => {
  it("person_read's and record_search's served descriptions open with it, and no other tool's has it", async () => {
    const client = await connectedClient("load-save-tools-test");
    try {
      const { tools } = await client.listTools();
      for (const t of tools) {
        if (LOAD_SAVE_TOOLS_IN.includes(t.name)) expect(t.description!.startsWith(LOAD_SAVE_TOOLS), t.name).toBe(true);
        else expect(t.description ?? "", t.name).not.toContain(LOAD_SAVE_TOOLS.trim());
      }
      expect(tools.filter((t) => t.description?.startsWith(LOAD_SAVE_TOOLS)).map((t) => t.name).sort()).toEqual(
        ["person_read", "record_search"],
      );
    } finally {
      await client.close();
    }
  });

  it("names user_tree_copy, user_tree_note and user_tree_save, each on the tool list", () => {
    const advertised = new Set(allToolSchemas.map((s) => s.name));
    for (const n of ["user_tree_copy", "user_tree_note", "user_tree_save"]) {
      expect(LOAD_SAVE_TOOLS).toContain(n);
      expect(advertised.has(n), n).toBe(true);
    }
  });

  it.each(["user_tree_copy", "user_tree_note", "user_tree_save"])(
    "is not added while %s is not on the tool list",
    (missing) => {
      const schemas = [
        { name: "person_read", description: "Read a person." },
        { name: "record_search", description: "Search records." },
      ];
      const advertised = new Set(["person_read", "record_search", "user_tree_copy", "user_tree_note", "user_tree_save"]);
      advertised.delete(missing);
      openWithLoadSaveTools(schemas, advertised);
      expect(schemas.map((s) => s.description)).toEqual(["Read a person.", "Search records."]);
      advertised.add(missing);
      openWithLoadSaveTools(schemas, advertised);
      expect(schemas.map((s) => s.description)).toEqual([
        LOAD_SAVE_TOOLS + "Read a person.",
        LOAD_SAVE_TOOLS + "Search records.",
      ]);
    },
  );
});
