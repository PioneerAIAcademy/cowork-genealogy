import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { allToolSchemas } from "../../src/tool-schemas.js";
import { moduleFacts, tsFiles } from "../helpers/import-graph.js";
import { connectedClient } from "../helpers/list-tools.js";
import {
  bannedMatches,
  judge,
  pkgRel,
  readSource,
  scanSchema,
  scanSource,
  walkImports,
  type Hit,
} from "../helpers/tool-text-scan.js";

/**
 * The lite server has no plugin, so the model gets no research method from anywhere but the text the tools
 * themselves show: a description, a parameter's description, an error, a hint in a result. That text may not
 * name an agent or a skill, use the project's vocabulary (assertions, plan items, log entries, `research.json`),
 * or name a tool the server no longer serves. This lint reads what the model reads:
 *
 *  - every tool's BUILT schema from `allToolSchemas`: its name, its description, every string inside
 *    `inputSchema` and every property name;
 *  - the string literals (comments excluded) of every source file that can show text to a caller: the files
 *    that define the tools, `src/server.ts`, `src/tool-result.ts`, `src/auth/`, and what they import at
 *    runtime. A literal with a space in it is prose; a no-space literal counts only for a file name or a
 *    hyphenated agent or skill name, so a field name used as a key does not.
 *
 * Every hit is a failure: no tool's text has an exemption.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..", "..");
const src = join(pkgRoot, "src");
const rel = (file: string): string => pkgRel(pkgRoot, file);

// ─── What the walk leaves out ───────────────────────────────────────────────

/**
 * Imports the walk does not follow, each one a file that imports project state for a reason that is not this PR's.
 * The text behind the import is still scanned, through `source_screen`, which reaches it too: only its owner
 * changes. Each edge expires when the import is gone or when it hides nothing (the tests below), and carries its
 * reason in a comment.
 */
const UNFOLLOWED_EDGES: ReadonlyArray<{ from: string; to: string }> = [
  // The external-collections store module reads and writes a project's file, and no kept tool calls those functions:
  // external_links_search and locality_survey take pure helpers (dedupeCollections, yearNum) from it, and
  // external_links_search's no-project tests record every store call and see none. The module's own text stays in
  // the scan; behind the imports sit project-io.ts and the file store.
  { from: "src/utils/external-collections-store.ts", to: "src/utils/project-io.ts" },
  { from: "src/utils/external-collections-store.ts", to: "src/store/project-store.ts" },
  // locality_survey takes one constant (VALIDATOR_ENUMS) from the validator and calls none of its checks. Behind the
  // import sit the validator's own text, results-staging.ts, person-id-refs.ts and project-io.ts.
  { from: "src/tools/locality-survey.ts", to: "src/validation/validator.ts" },
  // The image cap counts against the bound store's project when there is one: browse-budget.ts classifies a
  // projectPath and reads and appends the project's log through the store, and catches every error from either, so
  // nothing they say reaches a caller; image-store.ts reads the store's projectId, the key of the cap, and calls
  // nothing else. Behind the imports sit project-io.ts and the file store.
  { from: "src/utils/browse-budget.ts", to: "src/utils/project-io.ts" },
  { from: "src/utils/browse-budget.ts", to: "src/store/project-store.ts" },
  { from: "src/utils/image-store.ts", to: "src/store/project-store.ts" },
];

// ─── The real tree ──────────────────────────────────────────────────────────

interface World {
  /** Tool name → the file that exports its schema (`src/tools/x.ts`). */
  toolFile: Map<string, string>;
  schemas: typeof allToolSchemas;
  /** Files that can show text to a caller, each as `src/…`. */
  full: Set<string>;
  /** Where the walk starts: the tool files, `server.ts`, `tool-result.ts` and `src/auth/`. */
  rootFiles: string[];
  hits: Hit[];
}

async function loadWorld(): Promise<World> {
  // Which file exports which schema, by object identity: 41 tools sit in fewer files, and a hand count goes stale.
  const byObject = new Map<unknown, string>(allToolSchemas.map((s) => [s, s.name]));
  const fileOf = new Map<string, string[]>();
  for (const f of tsFiles(join(src, "tools"))) {
    const mod = (await import(pathToFileURL(f).href)) as Record<string, unknown>;
    for (const value of Object.values(mod)) {
      const name = byObject.get(value);
      if (name !== undefined) fileOf.set(name, [...new Set([...(fileOf.get(name) ?? []), rel(f)])]);
    }
  }
  const twice = [...fileOf].filter(([, files]) => files.length !== 1);
  expect(twice, "each tool's schema is exported by exactly one file under src/tools/").toEqual([]);
  expect([...byObject.values()].filter((n) => !fileOf.has(n)), "a schema no file under src/tools/ exports").toEqual([]);

  const toolFile = new Map<string, string>([...fileOf].map(([name, [file]]) => [name, file]));

  const abs = (file: string): string => join(pkgRoot, file);
  const authFiles = tsFiles(join(src, "auth")).map(rel);
  const shared = ["src/server.ts", "src/tool-result.ts", ...authFiles];

  const enter = (from: string, to: string): boolean => {
    const r = rel(to);
    if (r === "src/tool-schemas.ts") return false; // its output is scanned through `allToolSchemas`, and it imports every tool
    if (rel(from) === "src/server.ts" && r.startsWith("src/tools/")) return false; // server.ts imports every tool
    return !UNFOLLOWED_EDGES.some((e) => e.from === rel(from) && e.to === r);
  };
  const rootFiles = [...new Set(toolFile.values()), ...shared];
  const full = new Set([...walkImports(rootFiles.map(abs), enter)].map(rel));

  const hits: Hit[] = [];
  for (const schema of allToolSchemas) hits.push(...scanSchema(schema));
  for (const file of [...full].sort()) hits.push(...scanSource(readSource(abs(file)), file));
  return {
    toolFile,
    schemas: allToolSchemas,
    full,
    rootFiles,
    hits,
  };
}

let world: World;
beforeAll(async () => {
  world = await loadWorld();
}, 60_000);

const metaOf = (schema: object): object => (schema as { _meta?: object })._meta ?? {};

// ─── The lint, over the real tree ───────────────────────────────────────────

describe("tool text: what the model reads names no agent, no skill, no project vocabulary and no dropped tool", () => {
  it("scans the tools' schemas and the source files that can show them text", () => {
    // A scan that reached nothing passes silently, so name what it must have reached.
    expect(world.schemas.length, "no schema was scanned").toBeGreaterThan(30);
    for (const file of [
      "src/server.ts",
      "src/tool-result.ts",
      "src/tools/person-search.ts",
      "src/tools/source-screen.ts",
      "src/tools/wiki-place-page.ts",
      "src/auth/config.ts",
      "src/utils/search-helpers.ts",
    ]) {
      expect(world.full.has(file), `${file} is in the scan`).toBe(true);
    }
    expect(world.full.has("src/tool-schemas.ts"), "tool-schemas.ts is scanned through allToolSchemas, not read").toBe(false);
  });

  it("a schema carries no text the scan does not read: only name, description, inputSchema and two flags", () => {
    const read = new Set(["name", "description", "inputSchema", "annotations", "_meta"]);
    const unread = world.schemas.flatMap((s) => Object.keys(s).filter((k) => !read.has(k)).map((k) => `${s.name}.${k}`));
    expect(unread, "a schema field a client shows the model that scanSchema does not read: teach it").toEqual([]);
    const strings = world.schemas.flatMap((s) =>
      Object.entries({ ...(s as { annotations?: object }).annotations, ...metaOf(s) })
        .filter(([, v]) => typeof v !== "boolean")
        .map(([k]) => `${s.name}.${k}`),
    );
    expect(strings, "annotations and _meta hold flags only; text there would reach the model unscanned").toEqual([]);
  });

  it("finds no banned term", () => {
    expect(
      judge(world.hits),
      "tool text a model reads names an agent or skill, uses project vocabulary, or names a dropped tool. " +
        "Delete the sentence (do not reword it).",
    ).toEqual([]);
  });
});

describe("UNFOLLOWED_EDGES: imports the walk leaves alone", () => {
  it.each(UNFOLLOWED_EDGES.map((e) => [`${e.from} -> ${e.to}`, e] as const))("%s still exists and still hides banned text", (_name, edge) => {
    const imports = moduleFacts(join(pkgRoot, edge.from)).valueImports.map(rel);
    expect(imports, `${edge.from} no longer imports ${edge.to}: delete the entry from UNFOLLOWED_EDGES`).toContain(edge.to);
    // Following the edge would reach project state with banned text in it that no other route of the walk
    // reaches; if it would not, the entry excludes nothing.
    const others = UNFOLLOWED_EDGES.filter((e) => e !== edge);
    const walked = walkImports(world.rootFiles.map((f) => join(pkgRoot, f)), (from, to) => {
      const [f, r] = [rel(from), rel(to)];
      return (
        r !== "src/tool-schemas.ts" &&
        !(f === "src/server.ts" && r.startsWith("src/tools/")) &&
        !others.some((e) => e.from === f && e.to === r)
      );
    });
    const extra = [...walked].map(rel).filter((f) => !world.full.has(f));
    const hidden = extra.flatMap((f) => scanSource(readSource(join(pkgRoot, f)), f));
    expect(hidden, `no banned text is hidden behind ${edge.from} -> ${edge.to}: delete the entry`).not.toEqual([]);
  });
});

// ─── The matcher proves it can fail, and that it passes the look-alikes ─────

describe("the matcher", () => {
  const terms = (text: string, prose = true): string[] => bannedMatches(text, prose).map((m) => m.term);

  it.each([
    ["a hyphenated agent name", "Hand the result to the record-structurer when you are done.", "record-structurer"],
    ["another agent name, at the end of a sentence", "See the search-records agent.", "search-records"],
    ["a plain-word agent in its @plugin form", "Delegate to @plugin:citation.", "citation"],
    ["a plain-word agent in its plugin: form", "Delegate to plugin:timeline.", "timeline"],
    ["a plain-word agent as a slash command", "Run /translation first.", "translation"],
    ["a plain-word agent as 'x agent'", "The citation agent checks it.", "citation"],
    ["a skill name", "Then run forget-and-rederive.", "forget-and-rederive"],
    ["the research skill as 'x skill'", "Use the research skill.", "research"],
    ["the research skill in its namespaced form", "Call genealogy-research:research.", "research"],
    ["assertions", "Record each assertion you make.", "assertion"],
    ["plan items", "Mark the plan items done.", "plan item"],
    ["plan_item as an identifier", "Pass plan_item with the call.", "plan item"],
    ["planItem as an identifier", "Pass planItem with the call.", "plan item"],
    ["an identifier built on plan item", "Pass planItemId or plan_item_id.", "plan item"],
    ["an identifier built on assertion", "Pass assertionId.", "assertion"],
    ["an identifier ending in resultsRef", "Pass stagedResultsRef.", "resultsRef"],
    ["a snake-case question id", "Pass question_id.", "question id"],
    ["log entries", "Each log entry names the collection.", "log entry"],
    ["resultsRef", "Pass the resultsRef back.", "resultsRef"],
    ["subjectId", "Set subjectId to the person.", "subjectId"],
    ["question ids", "Give the question id you are answering.", "question id"],
    ["questionId", "Give questionId.", "question id"],
    ["a q_NNN id", "Answers q_007 first.", "q_NNN"],
    ["research.json", "Written to research.json.", "research.json"],
    ["tree.gedcomx.json", "Written to tree.gedcomx.json.", "tree.gedcomx.json"],
    ["projectPath", "Pass projectPath.", "projectPath"],
    ["a dropped tool", "Call tree_edit to change the tree.", "tree_edit"],
    ["another dropped tool", "Then research_append the finding.", "research_append"],
    ["a connector-only dropped tool", "Open it with show_project.", "show_project"],
    ["an agent spawn", "Spawn @plugin:search-hints.", "@plugin"],
    ["a subagent", "Ask a subagent.", "subagent"],
    ["the plugin's agents", "hand the request to the plugin agent whose work it is", "plugin agent"],
  ])("fails on %s", (_name, text, term) => {
    expect(terms(text)).toContain(term);
  });

  it.each([
    "search records by surname",
    "returns the record's citation",
    "research records in a collection",
    "results are returned",
    "the subject's name",
    "logging in",
    "plan your search",
    "a timeline of events",
    "a translation of the page",
    "Catalog entry",
    "A catalog entry for each film",
    "User-Agent",
    "familysearch.org/en/research/places",
    "https://www.familysearch.org/en/wiki/Research_Wiki",
    "Research Wiki",
    "research_tips",
    "place survey",
  ])("passes the look-alike %j", (text) => {
    expect(terms(text)).toEqual([]);
  });

  it("matches a name as a whole token only", () => {
    expect(terms("tree-edits and super-tree-edit and tree-editor")).toEqual([]);
    expect(terms("(tree-edit)")).toEqual(["tree-edit"]);
    expect(terms("tree_edited, tree_editor, my_tree_edit")).toEqual([]);
  });

  it("reports one match when two patterns read the same spot", () => {
    expect(bannedMatches("plan_item")).toHaveLength(1);
    expect(bannedMatches("a plan item").map((m) => m.text)).toEqual(["plan item"]);
  });

  it("counts an identifier-shaped term in prose only, and a file name or hyphenated agent anywhere", () => {
    expect(terms("tree_edit", false)).toEqual([]);
    expect(terms("projectPath", false)).toEqual([]);
    expect(terms("assertion", false)).toEqual([]);
    expect(terms("research.json", false)).toEqual(["research.json"]);
    expect(terms("tree.gedcomx.json", false)).toEqual(["tree.gedcomx.json"]);
    expect(terms("record-structurer", false)).toEqual(["record-structurer"]);
  });

  it("reads a literal, not a comment, and joins a phrase wrapped across two literals", () => {
    const hits = scanSource(
      [
        "// a comment may say record-structurer and research.json",
        "/* and so may a block comment: tree_edit, assertions */",
        'const a = "the log " +',
        '  "entries are written";',
        "const b = `a template ${x} naming the assertion`;",
        'const c = `${x} and tree_edit`;',
        'const KEY = "tree_edit";',
        'const SET = new Set(["tree_edit", "research_append"]);',
        'const FILE = "research.json";',
        "type T = 'assertion kind';",
      ].join("\n"),
      "src/x.ts",
    );
    expect(hits.map((h) => `${h.line}:${h.term}`)).toEqual(["3:log entry", "5:assertion", "6:tree_edit", "9:research.json"]);
  });
});

// ─── The scan, end to end, over files this test writes ──────────────────────

describe("the pipeline", () => {
  const scratch = mkdtempSync(join(tmpdir(), "tool-text-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const write = (rel: string, text: string): string => {
    const f = join(scratch, rel);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, text);
    return f;
  };

  it("scans a tool file, and names the file, the line and the text", () => {
    const f = write(
      "src/tools/planted.ts",
      [
        "export const description =",
        '  "Searches the catalog. " +',
        '  "Then log it with research_log_append so the plan item is closed.";',
      ].join("\n"),
    );
    const hits = scanSource(readSource(f), "src/tools/planted.ts");
    const failures = judge(hits);
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain('src/tools/planted.ts:3: dropped-tool term "research_log_append" matched "research_log_append"');
    expect(failures[1]).toContain('src/tools/planted.ts:3: vocabulary term "plan item" matched "plan item"');
  });

  it("scans a built schema: name, description, a nested description, an enum value and a property name", () => {
    const hits = scanSchema({
      name: "planted_tool",
      description: "Searches. Then call research_query.",
      inputSchema: {
        type: "object",
        properties: {
          q: { type: "string", description: "The assertion to look for" },
          kind: { type: "string", enum: ["plan item", "other"] },
          resultsRef: { type: "string" },
        },
        required: ["q"],
      },
    });
    expect(hits.map((h) => `${h.path}:${h.term}`)).toEqual([
      "description:research_query",
      "inputSchema.properties.q.description:assertion",
      "inputSchema.properties.kind.enum[0]:plan item",
      "inputSchema.properties.resultsRef<name>:resultsRef",
    ]);
    expect(judge(hits)[0]).toContain("schema:planted_tool description: dropped-tool term");
  });

  it("skips nothing: the opening of a description, a projectPath property and its `required` entry are all read", () => {
    const hits = scanSchema({
      name: "planted_tool",
      description: "Agents only: hand the request to the plugin agent. Searches.",
      inputSchema: {
        type: "object",
        properties: { q: { type: "string" }, projectPath: { type: "string", description: "The project folder" } },
        required: ["q", "projectPath"],
      },
    });
    expect(hits.map((h) => `${h.path}:${h.term}`)).toEqual([
      "description:plugin agent",
      "inputSchema.properties.projectPath<name>:projectPath",
      "inputSchema.required[1]:projectPath",
    ]);
  });

  it("walks runtime imports only, and leaves out what `enter` refuses", () => {
    write("src/a.ts", 'import "./b.js";\nimport type { T } from "./type-only.js";\nimport { c } from "./c.js";\nimport data from "./d.json";\nexport const a = c;\n');
    write("src/b.ts", 'export const b = 1;\n');
    write("src/c.ts", 'import { skip } from "./skip.js";\nexport const c = skip;\n');
    write("src/skip.ts", 'export const skip = 1;\n');
    write("src/type-only.ts", 'export type T = 1;\n');
    write("src/d.json", "{}");
    const names = (set: Set<string>): string[] => [...set].map((f) => f.slice(scratch.length + 1)).sort();
    const root = join(scratch, "src/a.ts");
    expect(names(walkImports([root], () => true))).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/skip.ts"]);
    expect(names(walkImports([root], (_from, to) => !to.endsWith("skip.ts")))).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  });
});

// ─── The server sends no MCP instructions ───────────────────────────────────

describe("MCP instructions", () => {
  it("the server sends none: a client's getInstructions() is undefined", async () => {
    // `instructions` in the initialize result is text every client puts in front of the model, outside any
    // tool description, so the lint above cannot see it. The server sends none; this pins it.
    const client = await connectedClient("tool-text-test");
    try {
      expect(client.getInstructions()).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  it("sends none to a connector caller either", async () => {
    const client = await connectedClient("tool-text-test", {
      kind: "bearer",
      accessToken: "token",
      config: {},
      surface: "connector",
    });
    try {
      expect(client.getInstructions()).toBeUndefined();
    } finally {
      await client.close();
    }
  });
});
