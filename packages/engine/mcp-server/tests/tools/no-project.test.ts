/**
 * No kept tool takes a project (MCP-lite, #4960, #4961, #4995). This derives,
 * from each tool's static imports, which tools still reach a project module, and
 * holds every one to a documented exemption, so a tool that starts reading or
 * writing project state again fails here.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "fs";
import { resolve, relative, dirname } from "path";
import { allToolSchemas } from "../../src/tool-schemas.js";

/** Modules whose import means the tool reads or writes project files. */
const PROJECT_MODULES = new Set([
  "utils/project-io",
  "utils/results-staging",
  "utils/image-store",
  "store/project-store",
]);

/**
 * Tools that transitively reach a project module, each with why it is exempt:
 *
 * - `image_transcribe`, and `person_read` and `person_warnings` through its
 *   memories leg: they take no project (#4961), but import browse-budget, whose
 *   image cap counts against the bound store's project when there is one.
 * - `external_links_search`: imports the external-collections store, whose module
 *   imports project-io; the list itself reads and writes no project file.
 * - `locality_survey`: stores nothing since #4961; it still imports two pure
 *   helpers (`yearNum`, a row type) from the external-collections store module.
 * - `image_read`: saves source image optionally when inside a project.
 * - `volume_bisect`: imports browse-budget, which classifies a projectPath
 *   when one is given; the bisect itself works without a project.
 * - `source_screen`: takes no projectPath; it imports person_read's and
 *   record_read's code, whose staging reaches the store, but reads everything
 *   live and is pinned to touch no store by its own test.
 */
const OPTIONAL_PROJECT_TOOLS = new Set([
  "image_transcribe",
  "person_warnings",
  "person_read",
  "external_links_search",
  "locality_survey",
  "image_read",
  "volume_bisect",
  "source_screen",
]);

const SRC_ROOT = resolve(__dirname, "../../src");

/** Extract relative-to-src import targets from a TS source file. */
function localImports(absPath: string): string[] {
  const src = readFileSync(absPath, "utf-8");
  const out: string[] = [];
  // Match value imports/re-exports only — skip `import type` and `export type`
  // which are erased at compile time and create no runtime dependency.
  for (const m of src.matchAll(/^(?!.*\b(?:import|export)\s+type\b).*\bfrom\s+["'](\.[^"']+)["']/gm)) {
    const specifier = m[1].replace(/\.js$/, "");
    const resolved = resolve(dirname(absPath), specifier);
    // Stay within src/.
    if (!resolved.startsWith(SRC_ROOT)) continue;
    // Try .ts extension.
    const tsPath = resolved + ".ts";
    if (existsSync(tsPath)) out.push(tsPath);
  }
  return out;
}

/** Return true if the transitive import closure of `startFile` reaches any PROJECT_MODULE. */
function reachesProjectModule(startFile: string): boolean {
  const visited = new Set<string>();
  const stack = [startFile];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    // Check if this file IS a project module.
    const rel = relative(SRC_ROOT, current).replace(/\\/g, "/").replace(/\.ts$/, "");
    if (PROJECT_MODULES.has(rel)) return true;
    for (const dep of localImports(current)) {
      if (!visited.has(dep)) stack.push(dep);
    }
  }
  return false;
}

/** Map each tool name in allToolSchemas to its source file(s) via tool-schemas.ts imports. */
function buildToolFileMap(): Map<string, string> {
  const schemasSrc = readFileSync(resolve(SRC_ROOT, "tool-schemas.ts"), "utf-8");
  // Parse import lines: `import { fooSchema } from "./tools/bar.js";`
  const importMap = new Map<string, string>(); // schemaVarName → absolute file path
  for (const m of schemasSrc.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](\.[^"']+)["']/g)) {
    const names = m[1].split(",").map((n) => n.trim().replace(/\s+as\s+\S+/, ""));
    const specifier = m[2].replace(/\.js$/, "");
    const absPath = resolve(SRC_ROOT, specifier + ".ts");
    for (const n of names) {
      if (n) importMap.set(n, absPath);
    }
  }
  const toolToFile = new Map<string, string>();
  // Cache each file's content once rather than re-reading per schema.
  const fileContents = new Map<string, string>();
  for (const file of new Set(importMap.values())) {
    try { fileContents.set(file, readFileSync(file, "utf-8")); } catch { /* skip */ }
  }
  for (const schema of allToolSchemas) {
    const name = (schema as any).name as string;
    for (const [file, content] of fileContents) {
      if (content.includes(`name: "${name}"`)) {
        toolToFile.set(name, file);
        break;
      }
    }
  }
  return toolToFile;
}

describe("project-module derivation (issue #2480)", () => {
  const toolFileMap = buildToolFileMap();

  it("every tool in allToolSchemas maps to a source file", () => {
    const unmapped: string[] = [];
    for (const schema of allToolSchemas) {
      const name = (schema as any).name as string;
      if (!toolFileMap.has(name)) unmapped.push(name);
    }
    expect(unmapped, "tools with no source file mapping").toEqual([]);
  });

  it("every derived project-reading tool is in OPTIONAL_PROJECT_TOOLS", () => {
    const missing: string[] = [];
    for (const [tool, file] of toolFileMap) {
      if (reachesProjectModule(file) && !OPTIONAL_PROJECT_TOOLS.has(tool)) {
        missing.push(tool);
      }
    }
    expect(
      missing,
      "these tools transitively import a project module but are absent from " +
      "OPTIONAL_PROJECT_TOOLS — remove the import, or document the exemption there",
    ).toEqual([]);
  });

  it("every OPTIONAL_PROJECT_TOOLS entry is genuinely derived as project-reading", () => {
    const notDerived: string[] = [];
    for (const tool of OPTIONAL_PROJECT_TOOLS) {
      const file = toolFileMap.get(tool);
      if (!file || !reachesProjectModule(file)) notDerived.push(tool);
    }
    expect(
      notDerived,
      "these OPTIONAL_PROJECT_TOOLS entries do not transitively reach a " +
      "project module — remove them from the exclusion set",
    ).toEqual([]);
  });

  // #4961: these tools take no projectPath.
  it.each([
    "record_search", "record_read", "person_read", "fulltext_search", "image_transcribe",
    "image_read", "same_person", "person_quality", "tree_gaps", "volume_bisect",
    "census_children_gap", "build_external_search_url", "person_warnings", "locality_survey",
    "source_screen",
  ])("%s declares no projectPath", (tool) => {
    const schema = allToolSchemas.find((s) => (s as any).name === tool) as any;
    expect(schema).toBeDefined();
    expect(schema.inputSchema.properties?.projectPath).toBeUndefined();
  });

  // #4961: these hold no project state, so no import may reach one.
  it.each(["record_search", "record_read", "fulltext_search", "same_person", "person_quality", "census_children_gap", "build_external_search_url"])("%s reaches no project module", (tool) => {
    const file = toolFileMap.get(tool)!;
    expect(file).toBeDefined();
    expect(reachesProjectModule(file)).toBe(false);
  });
});
