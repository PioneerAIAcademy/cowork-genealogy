import { describe, it, expect } from "vitest";
import { HIDDEN_TOOLS, READ_ONLY } from "../../src/tool-schemas.js";
import { listTools } from "../helpers/list-tools.js";

// Pins the tools Claude Code may run side by side: it treats an MCP tool as
// concurrency-safe only when the tool carries annotations.readOnlyHint === true.
// Changing the set is a concurrency decision — read the tool's implementation
// against the rule stated at READ_ONLY, then update this list with it.
const PINNED = [
  "auth_status",
  "catalog_search",
  "census_children_gap",
  "collections_search",
  "convert_calendar",
  "external_links_search",
  "fulltext_search",
  "get_name_variants",
  "image_index",
  "image_read",
  "image_search",
  "locality_survey",
  "person_ancestors",
  "person_person_matches",
  "person_quality",
  "person_read",
  "person_record_matches",
  "person_search",
  "person_warnings",
  "place_distance",
  "place_population",
  "place_search",
  "place_search_all",
  "record_person_matches",
  "record_read",
  "record_record_matches",
  "record_search",
  "source_attachments",
  "source_screen",
  "tree_gaps",
  "volume_search",
  "wiki_place_page",
  "wiki_read",
  "wiki_search",
  "wikipedia_search",
];

// Never concurrency-safe, whatever the pin above says: each writes research.json
// or the tree, or leaves an effect a later call in the same batch can depend on.
const WRITERS = [
  "build_external_search_url", // writes a research.json log entry
  "login",
  "logout",
  "same_person", // records the match score in the project
  // These two write nothing, but switch the FamilySearch session's current tree for
  // their bulk read: a call beside them would answer from the researcher's tree.
  "user_tree_find",
  "user_tree_read",
  // These write the researcher's AI Research tree; the copy also switches the
  // session's current tree for its bulk read.
  "user_tree_copy",
  "user_tree_merge",
  "user_tree_note",
  "user_tree_save",
];

describe("READ_ONLY", () => {
  // A hidden tool keeps its mark, so restoring it restores the mark; tools/list omits it.
  it("is exactly the pinned set, and tools/list marks exactly those tools it lists", async () => {
    expect([...READ_ONLY].sort()).toEqual(PINNED);
    const tools = await listTools();
    const marked = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort();
    expect(marked).toEqual(PINNED.filter((n) => !HIDDEN_TOOLS.has(n)));
  });

  it("never marks a writer", async () => {
    const listed = new Map((await listTools()).map((t) => [t.name, t]));
    for (const name of WRITERS) {
      expect(listed.has(name), `${name} is not an advertised tool`).toBe(true);
      expect(listed.get(name)?.annotations?.readOnlyHint, name).not.toBe(true);
    }
  });
});
