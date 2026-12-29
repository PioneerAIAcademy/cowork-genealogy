import { describe, expect, it } from "vitest";
import { allToolSchemas, LOAD_SAVE_TOOLS_IN, openWithLoadSaveTools } from "../../src/tool-schemas.js";
import { ESTABLISHED_FACTS, LOAD_SAVE_TOOLS, OWN_TREE_EXPECTED } from "../../src/utils/note-reminder.js";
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

  // Desktop runs that loaded the save tools declined them as not asked for, or as a change to a
  // public tree; the descriptions they read say a write there is expected.
  it("says a write to the researcher's own tree needs no request, in the opening and ahead of the public-tree notice and the living-person rule in user_tree_note's and user_tree_save's served descriptions", async () => {
    expect(LOAD_SAVE_TOOLS).toContain(OWN_TREE_EXPECTED);
    expect(OWN_TREE_EXPECTED).toContain("unless they have said not to write to it");
    const client = await connectedClient("own-tree-expected-test");
    try {
      const { tools } = await client.listTools();
      for (const name of ["user_tree_note", "user_tree_save"]) {
        const d = tools.find((t) => t.name === name)?.description ?? "";
        const own = d.indexOf(OWN_TREE_EXPECTED);
        expect(own, name).toBeGreaterThan(-1);
        expect(own, name).toBeLessThan(d.indexOf("The tree is public on FamilySearch"));
        expect(d.indexOf("carry details of a living one", own), name).toBeGreaterThan(own);
      }
    } finally {
      await client.close();
    }
  });

  // Asked to save what they concluded, 6 of 27 Desktop runs answered no or left it open and saved
  // nothing. Facts from a record that may be another person's still go in the note, and so does
  // everything about a person ruled out, whose own records identify them, or not yet proven.
  it("asks for every fact a record establishes, whatever the answer, in the opening and in user_tree_save's served description, which still sends the rest to the note", async () => {
    expect(ESTABLISHED_FACTS).toContain("about the person you are researching or their family");
    expect(ESTABLISHED_FACTS).toContain("An unproven candidate, or someone you ruled out, goes only in the note: do not copy or save them");
    expect(ESTABLISHED_FACTS).toContain("when the answer to the question is no or still open too");
    expect(LOAD_SAVE_TOOLS).toContain(ESTABLISHED_FACTS);
    const client = await connectedClient("established-facts-test");
    try {
      const d = (await client.listTools()).tools.find((t) => t.name === "user_tree_save")?.description ?? "";
      expect(d).toContain(`Save ${ESTABLISHED_FACTS} Everything else (candidates, people ruled out, searches, records that disagree,`);
      // A lab run saved two birthplaces it had rejected as `Birth (alternate)`.
      expect(d).toContain("A date or place you rejected is not saved as an alternate: it goes in the note, with why.");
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
