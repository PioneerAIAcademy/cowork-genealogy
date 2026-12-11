import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { allToolSchemas } from "../../src/tool-schemas.js";

/**
 * Every name a skill writes in backticks is a name the server has.
 *
 * A skill tells the model which tool to call and which parameter to set, by name.
 * Nothing else ties those names to the server: a tool or parameter can be renamed or
 * removed with every suite green, and the skill then sends the model after a name that
 * is not there.
 *
 * Three rules, over every `.md` under `packages/engine/plugin/skills/`:
 *   - a backticked snake_case word is a tool in `allToolSchemas` (`record_search`) or a
 *     property key in the server's source (`standard_place`). A quoted string there does
 *     not count: the source still quotes names of tools it no longer serves;
 *   - in `key: value` (`recordType: marriage`), when a tool declares `key` with an
 *     `enum`, `value` is one of those values;
 *   - any other backticked word (`fatherSurname`, `relativeTerms`, a bare `church`)
 *     appears in the server's source as a property key or a quoted string, which is
 *     where a parameter, an enum value and a response field live. A word with `*`
 *     (`*Exact`) matches at least one such name. This rule reads words, not meanings: a
 *     name the server dropped still passes while the same word is a key or a string
 *     somewhere else in the source.
 * `true`, `false`, `null`, numbers and bare punctuation (`*`, `?`) are skipped.
 *
 * So backticks in a skill are for the server's own names and nothing else.
 */

const here = dirname(fileURLToPath(import.meta.url));
const mcpRoot = join(here, "..", "..");
const repoRoot = join(mcpRoot, "..", "..", "..");
const skillsDir = join(repoRoot, "packages", "engine", "plugin", "skills");

function filesUnder(dir: string, ext: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(join(dir, e.name), ext) : e.name.endsWith(ext) ? [join(dir, e.name)] : [],
  );
}

const toolNames = new Set(allToolSchemas.map((t) => t.name));

const sourceWords = new Set<string>();
const sourceKeys = new Set<string>();
for (const file of filesUnder(join(mcpRoot, "src"), ".ts")) {
  const text = readFileSync(file, "utf8");
  for (const m of text.matchAll(/(?<![\w$.])([A-Za-z_]\w*)\??\s*:/g)) {
    sourceWords.add(m[1]);
    sourceKeys.add(m[1]);
  }
  for (const m of text.matchAll(/["'`]([A-Za-z_]\w*)["'`]/g)) sourceWords.add(m[1]);
}

/** Each input parameter's allowed values, over every tool that declares it with an `enum`. */
const paramValues = new Map<string, Set<string>>();
function collectEnums(schema: unknown): void {
  if (!schema || typeof schema !== "object") return;
  const { properties, items } = schema as { properties?: Record<string, unknown>; items?: unknown };
  collectEnums(items);
  for (const [name, prop] of Object.entries(properties ?? {})) {
    const values = (prop as { enum?: unknown[] } | null)?.enum;
    if (Array.isArray(values)) {
      const known = paramValues.get(name) ?? new Set<string>();
      values.forEach((v) => known.add(String(v)));
      paramValues.set(name, known);
    }
    collectEnums(prop);
  }
}
allToolSchemas.forEach((t) => collectEnums(t.inputSchema));

const SKIPPED = new Set(["true", "false", "null"]);
const TOOL_SHAPED = /^[a-z0-9]+(_[a-z0-9]+)+$/;

/** The backticked words in `text` that the server does not have, each with the rule it broke. */
function unknownNames(text: string): string[] {
  const unknown: string[] = [];
  for (const span of text.matchAll(/`([^`\n]+)`/g)) {
    const pair = span[1].match(/^(\w+):\s*(\S+)$/);
    const allowed = pair ? paramValues.get(pair[1]) : undefined;
    if (pair && allowed && !allowed.has(pair[2])) unknown.push(`${pair[2]}: not a value of ${pair[1]}`);
    for (const [word] of (pair && allowed ? pair[1] : span[1]).matchAll(/[A-Za-z_*][\w*]*/g)) {
      if (!/[A-Za-z]/.test(word) || SKIPPED.has(word)) continue;
      if (word.includes("*")) {
        const glob = new RegExp(`^${word.split("*").join(".+")}$`);
        if (![...sourceWords].some((w) => glob.test(w))) unknown.push(`${word}: matches no name in the server's source`);
      } else if (TOOL_SHAPED.test(word)) {
        if (!toolNames.has(word) && !sourceKeys.has(word)) {
          unknown.push(`${word}: not a tool the server serves, nor a property key in its source`);
        }
      } else if (!sourceWords.has(word)) {
        unknown.push(`${word}: no parameter, value or response field of that name in the server's source`);
      }
    }
  }
  return unknown;
}

const skillFiles = filesUnder(skillsDir, ".md");

describe("names in skills", () => {
  it("read the skills and the server (guards the reader itself)", () => {
    expect(skillFiles.some((f) => f.endsWith(join("search-records", "SKILL.md")))).toBe(true);
    expect(toolNames.has("record_search")).toBe(true);
    expect(paramValues.get("recordType")?.has("marriage")).toBe(true);
    expect(sourceKeys.has("standard_place") && !sourceKeys.has("research_append")).toBe(true);
    for (const word of ["surname", "fatherSurname", "marriage", "relativeTerms", "marriagePlaceExact"]) {
      expect(sourceWords.has(word), word).toBe(true);
    }
    const names = skillFiles.flatMap((f) => [...readFileSync(f, "utf8").matchAll(/`([^`\n]+)`/g)]);
    expect(names.length).toBeGreaterThan(50);
  });

  it("every backticked name in a skill is one the server has", () => {
    const broken = skillFiles.flatMap((f) =>
      unknownNames(readFileSync(f, "utf8")).map((u) => `${relative(repoRoot, f)}: ${u}`),
    );
    expect(
      broken,
      "Backticks in a skill are for the server's own names. Fix each name to the server's, " +
        "or write the word without backticks.",
    ).toEqual([]);
  });

  it("accepts the ways a skill writes a real name", () => {
    const text = [
      "Run `record_search` with `fatherGivenName` and `fatherSurname`, then `record_read`.",
      "`recordType: marriage`, `isPrincipal: true`, `isPrincipal: false`, `count: 100`.",
      "`birthYearFrom`/`birthYearTo`, every `*Exact` toggle, wildcards `*` and `?`.",
      "Read `relativeTerms`: `present`, `absent` or `unknown`.",
      "A fact's `standard_place`, a gap of `missing_parents`, the site `chronicling_america`.",
    ].join("\n");
    expect(unknownNames(text)).toEqual([]);
  });

  it.each([
    ["a misspelt tool", "`record_serach`", "record_serach: not a tool the server serves"],
    ["a tool the server no longer serves", "`project_create`", "project_create: not a tool the server serves"],
    ["an old tool the source still quotes", "`research_append`", "research_append: not a tool the server serves"],
    ["a misspelt snake_case field", "`standard_plac`", "standard_plac: not a tool the server serves, nor a property key"],
    ["a misspelt parameter", "`fatherSurnam`", "fatherSurnam: no parameter"],
    ["a misspelt key before a value", "`recodType: marriage`", "recodType: no parameter"],
    ["a misspelt value after a key", "`recordType: mariage`", "mariage: not a value of recordType"],
    ["a real word that is not a value of its key", "`recordType: surname`", "surname: not a value of recordType"],
    ["a misspelt response field", "Read `relativeTerm`.", "relativeTerm: no parameter"],
    ["a pattern that matches nothing", "every `*Exactly` toggle", "*Exactly: matches no name"],
    ["one bad name among good ones", "`record_search` with `surname` and `surnam`", "surnam: no parameter"],
  ])("names %s", (_what, text, says) => {
    const unknown = unknownNames(text);
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toContain(says);
  });
});
