import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { allToolSchemas, everyToolSchema, HIDDEN_TOOLS } from "../../src/tool-schemas.js";
import { NOTE_INSTRUCTIONS } from "../../src/utils/note-reminder.js";
import { tsFiles } from "../helpers/import-graph.js";
import { connectedClient } from "../helpers/list-tools.js";
import {
  bannedMatches,
  judge,
  literals,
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
 *  - every tool's BUILT schema from `everyToolSchema` (hidden tools included): its name, its description, every string inside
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

// ─── The real tree ──────────────────────────────────────────────────────────

interface World {
  /** Tool name → the file that exports its schema (`src/tools/x.ts`). */
  toolFile: Map<string, string>;
  schemas: typeof everyToolSchema;
  /** Files that can show text to a caller, each as `src/…`. */
  full: Set<string>;
  /** Where the walk starts: the tool files, `server.ts`, `tool-result.ts` and `src/auth/`. */
  rootFiles: string[];
  hits: Hit[];
}

async function loadWorld(): Promise<World> {
  // Which file exports which schema, by object identity: the tools sit in fewer files, and a hand count goes stale.
  const byObject = new Map<unknown, string>(everyToolSchema.map((s) => [s, s.name]));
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
    if (r === "src/tool-schemas.ts") return false; // its output is scanned through `everyToolSchema`, and it imports every tool
    return !(rel(from) === "src/server.ts" && r.startsWith("src/tools/")); // server.ts imports every tool
  };
  const rootFiles = [...new Set(toolFile.values()), ...shared];
  const full = new Set([...walkImports(rootFiles.map(abs), enter)].map(rel));

  const hits: Hit[] = [];
  for (const schema of everyToolSchema) hits.push(...scanSchema(schema));
  for (const file of [...full].sort()) hits.push(...scanSource(readSource(abs(file)), file));
  return {
    toolFile,
    schemas: everyToolSchema,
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
    expect(world.full.has("src/tool-schemas.ts"), "tool-schemas.ts is scanned through everyToolSchema, not read").toBe(false);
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

  it("names no hidden tool outside that tool's own schema and file", () => {
    const name = new RegExp(`(?<![A-Za-z0-9_])(?:${[...HIDDEN_TOOLS].join("|")})(?![A-Za-z0-9_])`);
    const own = new Set([...HIDDEN_TOOLS].map((n) => world.toolFile.get(n)));
    const found = [
      ...allToolSchemas.filter((s) => name.test(JSON.stringify(s))).map((s) => `schema:${s.name}`),
      ...[...world.full]
        .filter((f) => !own.has(f))
        .flatMap((f) =>
          literals(readSource(join(pkgRoot, f)), f)
            .filter((l) => l.prose && name.test(l.text))
            .map((l) => `${f}:${l.pieces[0].line}`),
        ),
    ];
    expect(found, "a listed tool's text sends the model to a hidden tool, which every surface refuses").toEqual([]);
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
    const names = (set: Set<string>): string[] =>
      [...set].map((f) => relative(scratch, f).split(sep).join("/")).sort();
    const root = join(scratch, "src/a.ts");
    expect(names(walkImports([root], () => true))).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/skip.ts"]);
    expect(names(walkImports([root], (_from, to) => !to.endsWith("skip.ts")))).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  });
});

// ─── The server's MCP instructions follow user_tree_note ──────────────────

describe("MCP instructions", () => {
  // `instructions` in the initialize result is text every client puts in front of the model, outside any
  // tool description, so the lint above cannot see it. The server sends them only while user_tree_note is
  // in allToolSchemas (user-tree-tools-spec.md, "Keeping research notes"): before that they would name a tool
  // the model does not have. Asserted against the list as it is, so this holds before and after the tool is
  // advertised; tests/tools/user-tree-note.test.ts checks both states with the list mocked.
  const expected = allToolSchemas.some((s) => s.name === "user_tree_note") ? NOTE_INSTRUCTIONS : undefined;

  it("instructions only while user_tree_note is in allToolSchemas", async () => {
    const client = await connectedClient("tool-text-test");
    try {
      expect(client.getInstructions()).toBe(expected);
    } finally {
      await client.close();
    }
  });

  it("the same to a connector caller", async () => {
    const client = await connectedClient("tool-text-test", {
      kind: "bearer",
      accessToken: "token",
      config: {},
      surface: "connector",
    });
    try {
      expect(client.getInstructions()).toBe(expected);
    } finally {
      await client.close();
    }
  });
});
