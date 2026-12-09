import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Enum-drift lint (issue #694).
 *
 * Verifies both enums.schema.json copies (docs/specs/ and packages/schema/)
 * are byte-identical, and that the spec enum tables match the schema. The scan
 * of ∈ declarations in plugin agents, skill bodies and unit-eval rubrics went
 * with the plugin and the unit eval; the matcher's own cases stay below.
 */

const here = dirname(fileURLToPath(import.meta.url));
const engineRoot = join(here, "..", "..", ".."); // packages/engine/
const projectRoot = join(engineRoot, "..", ".."); // repo root

// ─── Schema loading ────────────────────────────────────────────────

const SCHEMA_PATHS = [
  join(projectRoot, "docs", "specs", "schemas", "enums.schema.json"),
  join(projectRoot, "packages", "schema", "schemas", "enums.schema.json"),
] as const;

type ClosedEnums = Map<string, Set<string>>;

function loadClosedEnums(schemaPath: string): ClosedEnums {
  const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
  const defs: Record<string, any> = schema.$defs ?? {};
  const result: ClosedEnums = new Map();
  for (const [name, def] of Object.entries(defs)) {
    // Closed enums have an "enum" array; open enums use "examples" and
    // a *_recommended naming convention.
    if (Array.isArray(def.enum)) {
      result.set(name, new Set(def.enum as string[]));
    }
  }

  return result;
}

// ─── Prose-declaration discovery ───────────────────────────────────

interface ProseDecl {
  /** Display-friendly relative path (e.g. "agents/record-extractor.md"). */
  relPath: string;
  enumName: string;
  /** 1-based line number where ∈ appears. */
  lineNo: number;
  /** Enum values extracted from the prose. */
  values: Set<string>;
}

/** A line that names a closed enum before ∈ but whose values wouldn't parse. */
interface UnparsedDecl {
  relPath: string;
  enumName: string;
  lineNo: number;
}

/**
 * Scan content for lines containing `∈` whose left-hand side names a closed
 * enum, then extract the value set from the right-hand side.
 *
 * Two prose patterns are handled:
 *   Pattern A (spaced pipes):  `name` ∈ `v1` | `v2` | `v3` (closed set …)
 *   Pattern B (compact pipes): `name` ∈ `v1|v2|v3` ·
 *
 * The enum name is matched by a backticked identifier immediately adjacent to
 * `∈` (allowing a bold closer and whitespace — **`enum`** ∈). Three outcomes:
 *
 *   1. Adjacent backtick names a closed enum → declaration. Extract values.
 *   2. Adjacent backtick names something else → not a declaration, skip.
 *   3. No adjacent backtick, but a closed-enum name appears somewhere before
 *      `∈` → malformed declaration → pushed to `unparsed` (asserted empty by
 *      the test below, keeping un-backticked declarations loud).
 */
function extractDeclarationsFromContent(
  content: string,
  relPath: string,
  closedNames: Set<string>,
  unparsed: UnparsedDecl[],
): ProseDecl[] {
  const lines = content.split(/\r?\n/);
  const decls: ProseDecl[] = [];
  // Sort longest-first so "date_certainty_timeline" matches before its
  // prefix "date_certainty".
  const closedNamesByLength = [...closedNames].sort(
    (a, b) => b.length - a.length,
  );

  for (let i = 0; i < lines.length; i++) {
    const elemIdx = lines[i].indexOf("\u2208"); // ∈
    if (elemIdx === -1) continue;

    const before = lines[i].slice(0, elemIdx);

    // Step A: check for adjacent backticked identifier.
    const adjacentMatch = before.match(/`([A-Za-z_][A-Za-z0-9_]*)`\**\s*$/);
    let matchedEnum: string | null = null;

    if (adjacentMatch) {
      if (closedNames.has(adjacentMatch[1])) {
        matchedEnum = adjacentMatch[1];
      } else {
        // Not a closed enum (e.g. preferred_assertion_id) — skip.
        continue;
      }
    } else {
      // Step B: no adjacent backtick — loose scan for unparsed guard.
      const looseMatch = closedNamesByLength.find(
        (name) => before.includes(name),
      );
      if (looseMatch) {
        unparsed.push({ relPath, enumName: looseMatch, lineNo: i + 1 });
      }
      continue;
    }

    // Gather a multi-line chunk starting right after ∈ — Pattern A wraps
    // values across lines. Stop at the first blank line or 10 lines.
    let chunk = lines[i].slice(elemIdx + 1);
    for (let j = i + 1; j < Math.min(i + 10, lines.length); j++) {
      if (lines[j].trim() === "") break;
      chunk += " " + lines[j];
    }

    // Trim at the first boundary that ends the value list.
    // Order doesn't matter — each trim can only shorten the chunk.
    const parenIdx = chunk.indexOf("(");
    if (parenIdx !== -1) chunk = chunk.slice(0, parenIdx);

    const midDotIdx = chunk.indexOf("\u00B7"); // ·
    if (midDotIdx !== -1) chunk = chunk.slice(0, midDotIdx);

    // Sentence-ending period right after a closing backtick.
    const periodMatch = chunk.match(/`\s*\./);
    if (periodMatch?.index !== undefined) {
      chunk = chunk.slice(0, periodMatch.index + 1); // keep the backtick
    }

    // Extract backtick-quoted content and split compact pipe forms.
    const values = new Set<string>();
    for (const [, inner] of chunk.matchAll(/`([^`]+)`/g)) {
      for (const raw of inner.split("|")) {
        const v = raw.trim();
        // Valid enum values are alphabetic identifiers (may contain _).
        if (v && /^[a-zA-Z][a-zA-Z0-9_]*$/.test(v)) {
          values.add(v);
        }
      }
    }

    if (values.size > 0) {
      decls.push({ relPath, enumName: matchedEnum, lineNo: i + 1, values });
    } else {
      unparsed.push({ relPath, enumName: matchedEnum, lineNo: i + 1 });
    }
  }

  return decls;
}


const canonical = loadClosedEnums(SCHEMA_PATHS[0]);
const closedNames = new Set(canonical.keys());

// ─── Tests ─────────────────────────────────────────────────────────

describe("enum-drift lint", () => {
  it("both enums.schema.json copies are byte-identical", () => {
    const a = readFileSync(SCHEMA_PATHS[0], "utf8");
    const b = readFileSync(SCHEMA_PATHS[1], "utf8");
    expect(a).toBe(b);
  });

  describe("anchored matcher rejects loose matches", () => {
    it("a line mentioning an enum in passing before an unrelated ∈ is not a declaration", () => {
      // Shape 1: loose misbind — date_certainty appears in prose, not as a
      // backtick-adjacent declaration.
      const fixture = "The date_certainty field is used when foo ∈ {bar, baz}";
      const unparsed: UnparsedDecl[] = [];
      const decls = extractDeclarationsFromContent(
        fixture, "fixture.md", closedNames, unparsed,
      );
      expect(decls, "must not bind as a declaration").toEqual([]);
      expect(
        unparsed.map((d) => d.enumName),
        "loose mention must land in unparsed",
      ).toEqual(["date_certainty"]);
    });

    it("an un-backticked declaration lands in unparsed", () => {
      // Shape 2: un-backticked declaration — enum name present but no backticks.
      const fixture = "record_basis ∈ stated | inferred | absent";
      const unparsed: UnparsedDecl[] = [];
      const decls = extractDeclarationsFromContent(
        fixture, "fixture.md", closedNames, unparsed,
      );
      expect(decls, "must not bind as a declaration").toEqual([]);
      expect(
        unparsed.map((d) => d.enumName),
        "un-backticked declaration must land in unparsed",
      ).toEqual(["record_basis"]);
    });
  });
});

// ─── The fourth copy: spec enum tables ───────────────────────────

interface SpecTableRow {
  file: string;
  lineNo: number;
  enumName: string;
  values: Set<string>;
}

/**
 * Extract closed-enum rows from a markdown spec file's tables.
 * Keyed on the table header: finds a header row whose cells include "Values",
 * then reads subsequent rows whose first data cell is a backticked closed-enum
 * name. Resets on leaving the table.
 */
function extractSpecTableEnums(
  content: string,
  file: string,
  closedNames: Set<string>,
): SpecTableRow[] {
  const lines = content.split(/\r?\n/);
  const rows: SpecTableRow[] = [];
  let valuesColIdx = -1; // 0-based index among data cells
  let inTable = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Not a table line → reset.
    if (!line.startsWith("|")) {
      inTable = false;
      valuesColIdx = -1;
      continue;
    }

    // Separator row (|---|---|...) → skip but stay in table.
    if (/^\|[\s-|]+$/.test(line)) continue;

    // Split by | and drop the empty first/last from leading/trailing pipes.
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());

    if (!inTable) {
      // Check if this is a header row with a "Values" column.
      const idx = cells.findIndex((c) => c === "Values");
      if (idx !== -1) {
        valuesColIdx = idx;
        inTable = true;
      }
      continue;
    }

    // Inside a table with a Values column — check if first cell is a
    // backticked closed-enum name.
    if (cells.length <= valuesColIdx) continue;
    const firstCell = cells[0];
    const nameMatch = firstCell.match(/^`([A-Za-z_][A-Za-z0-9_]*)`$/);
    if (!nameMatch || !closedNames.has(nameMatch[1])) continue;

    // Extract values from the Values cell — raw backtick spans, no identifier filter.
    const valuesCell = cells[valuesColIdx];
    const values = new Set<string>();
    for (const [, inner] of valuesCell.matchAll(/`([^`]+)`/g)) {
      values.add(inner.trim());
    }

    if (values.size > 0) {
      rows.push({
        file,
        lineNo: i + 1,
        enumName: nameMatch[1],
        values,
      });
    }
  }

  return rows;
}

// ─── Build spec-table rows ──────────────────────────────────────

const SPEC_TABLE_FILE = join(projectRoot, "docs", "specs", "simplified-gedcomx-spec.md");

const specTableRows: SpecTableRow[] = extractSpecTableEnums(
  readFileSync(SPEC_TABLE_FILE, "utf8"),
  "simplified-gedcomx-spec.md",
  closedNames,
);

/**
 * The closed enums a JSON Schema constrains a field to, read from the parsed
 * schema, never its text (a description that mentions a ref is not a use): a
 * `$ref` whose decoded pointer names `#/$defs/<name>` in enums.schema.json, or a
 * closed enum whose every value the schema pins as a string `const`/`enum`
 * (the tree schema writes `relationship_type` that way, as `ParentChild` and
 * `Couple` consts). Only the full value set counts: an inline `enum` pinning
 * some of a closed enum's values is not a use of it. Sample values under
 * `examples` and `default` are not rules, so the walk skips them. The spec that documents the tree must have a table row for
 * each. The research.json enums lost their spec when the research schema spec
 * was deleted from main (`docs/old-server.md` says which commit holds it).
 */
function closedEnumsConstrainedBy(schema: unknown, closed: ClosedEnums): string[] {
  const refs = new Set<string>();
  const pinned = new Set<string>();
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "examples" || key === "default") continue;
      if (key === "$ref" && typeof value === "string") {
        const [file, pointer = ""] = value.split("#");
        let decoded = "";
        try {
          decoded = decodeURIComponent(pointer);
        } catch {
          decoded = ""; // a malformed escape names no $def
        }
        const m = decoded.match(/^\/\$defs\/([^/]+)$/);
        if (/(^|\/)enums\.schema\.json$/.test(file) && m) refs.add(m[1]);
      } else if (key === "const" && typeof value === "string") {
        pinned.add(value);
      } else if (key === "enum" && Array.isArray(value)) {
        for (const v of value) if (typeof v === "string") pinned.add(v);
      }
      walk(value);
    }
  };
  walk(schema);
  const found = [...closed.keys()].filter(
    (name) =>
      refs.has(name) ||
      (closed.get(name)!.size > 0 && [...closed.get(name)!].every((v) => pinned.has(v))),
  );
  return found.sort();
}

const TREE_SCHEMA_PATH = join(projectRoot, "docs", "specs", "schemas", "tree-gedcomx.schema.json");
const treeClosedEnums = closedEnumsConstrainedBy(
  JSON.parse(readFileSync(TREE_SCHEMA_PATH, "utf8")),
  canonical,
);

describe("spec enum-table values match schema", () => {
  it("the tree schema uses at least one closed enum, so the check below covers something", () => {
    expect(treeClosedEnums.length).toBeGreaterThan(0);
  });

  it("every closed enum the tree schema uses has a spec-table row", () => {
    const found = new Set(specTableRows.map((r) => r.enumName));
    const missing = treeClosedEnums.filter((n) => !found.has(n));
    expect(
      missing,
      `closed enums the tree schema uses with no row in simplified-gedcomx-spec.md's enum tables: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  describe("values match the schema", () => {
    for (const row of specTableRows) {
      it(`${row.file}:${row.lineNo} — ${row.enumName}`, () => {
        const schemaValues = canonical.get(row.enumName)!;
        const stale = [...row.values]
          .filter((v) => !schemaValues.has(v))
          .sort();
        const missing = [...schemaValues]
          .filter((v) => !row.values.has(v))
          .sort();

        if (stale.length > 0 || missing.length > 0) {
          const parts: string[] = [];
          if (stale.length > 0) {
            parts.push(`stale (in spec table, not in schema): ${stale.join(", ")}`);
          }
          if (missing.length > 0) {
            parts.push(
              `missing (in schema, not in spec table): ${missing.join(", ")}`,
            );
          }
          expect.fail(
            `${row.enumName} drift at ${row.file}:${row.lineNo}\n${parts.join("\n")}`,
          );
        }
      });
    }
  });

  describe("extractor rejects bad input (prove it fails)", () => {
    it("detects a stale value added to a spec row", () => {
      const fixture = [
        "| Enum name | Values | Used by |",
        "|-----------|--------|---------|",
        "| `record_basis` | `stated`, `inferred`, `absent`, `bogus` | assertions |",
      ].join("\n");
      const rows = extractSpecTableEnums(fixture, "fixture.md", closedNames);
      expect(rows).toHaveLength(1);
      const stale = [...rows[0].values].filter((v) => !canonical.get("record_basis")!.has(v));
      expect(stale, "must detect the stale value").toEqual(["bogus"]);
    });

    it("detects a missing value deleted from a spec row", () => {
      const fixture = [
        "| Enum name | Values | Used by |",
        "|-----------|--------|---------|",
        "| `record_basis` | `stated`, `inferred` | assertions |",
      ].join("\n");
      const rows = extractSpecTableEnums(fixture, "fixture.md", closedNames);
      expect(rows).toHaveLength(1);
      const missing = [...canonical.get("record_basis")!].filter((v) => !rows[0].values.has(v));
      expect(missing, "must detect the missing value").toContain("absent");
    });

    it("detects a missing enum when its row is deleted", () => {
      // Table with one row present, one deleted — the deleted enum must be
      // absent from the extractor's output so the coverage test catches it.
      const fixture = [
        "| Enum name | Values | Used by |",
        "|-----------|--------|---------|",
        "| `record_basis` | `stated`, `inferred`, `absent` | assertions |",
        // proof_tier row deliberately deleted
      ].join("\n");
      const rows = extractSpecTableEnums(fixture, "fixture.md", closedNames);
      expect(rows).toHaveLength(1);
      const found = new Set(rows.map((r) => r.enumName));
      expect(found.has("record_basis"), "present row is found").toBe(true);
      expect(
        found.has("proof_tier"),
        "deleted row must not be found — the coverage test catches it",
      ).toBe(false);
    });
  });

  describe("extractor accepts legitimate non-enum tables", () => {
    it("field tables with no Values header are ignored", () => {
      // Simulates a spec's field tables that reuse enum names as field
      // names / types.
      const fixture = [
        "| Field | Type | Required | Description |",
        "|-------|------|----------|-------------|",
        "| `source_classification` | `source_classification` | yes | classification |",
        "| `record_basis` | `record_basis` | yes | basis |",
      ].join("\n");
      const rows = extractSpecTableEnums(fixture, "fixture.md", closedNames);
      expect(rows, "field table must not yield enum rows").toEqual([]);
    });

    it("open-enum tables with Recommended values header are ignored", () => {
      const fixture = [
        "| Enum | Schema name | Recommended values | Used by |",
        "|------|-------------|-------------------|---------|",
        "| `fact_type` | `gedcomx_fact_type_recommended` | `Birth`, `Death` | facts |",
      ].join("\n");
      const rows = extractSpecTableEnums(fixture, "fixture.md", closedNames);
      expect(rows, "open-enum table must not yield rows").toEqual([]);
    });
  });
});

describe("which closed enums the tree schema constrains", () => {
  it("counts a $ref into enums.schema.json, decoding the JSON pointer", () => {
    const schema = { properties: { g: { $ref: "enums.schema.json#/%24defs/gender" } } };
    expect(closedEnumsConstrainedBy(schema, canonical)).toEqual(["gender"]);
  });

  it("counts a closed enum whose every value the schema pins with const", () => {
    const schema = { oneOf: [{ properties: { type: { const: "ParentChild" } } }, { properties: { type: { const: "Couple" } } }] };
    expect(closedEnumsConstrainedBy(schema, canonical)).toEqual(["relationship_type"]);
  });

  it("does not count a ref named only in prose", () => {
    const schema = { properties: { id: { type: "string", description: "unlike enums.schema.json#/$defs/record_basis" } } };
    expect(closedEnumsConstrainedBy(schema, canonical)).toEqual([]);
  });

  it("counts nothing, and does not throw, for a malformed escape in a $ref", () => {
    const schema = { properties: { g: { $ref: "enums.schema.json#/%E0%A4%A/gender" } } };
    expect(closedEnumsConstrainedBy(schema, canonical)).toEqual([]);
  });

  it("does not count a $ref into a different file that ends the same way", () => {
    const schema = { properties: { g: { $ref: "notenums.schema.json#/$defs/gender" } } };
    expect(closedEnumsConstrainedBy(schema, canonical)).toEqual([]);
  });

  it("does not count values under examples or default", () => {
    const schema = {
      properties: {
        type: { type: "string", examples: [{ const: "ParentChild" }, { const: "Couple" }] },
        g: { default: { $ref: "enums.schema.json#/$defs/gender" } },
      },
    };
    expect(closedEnumsConstrainedBy(schema, canonical)).toEqual([]);
  });

  it("does not count a $ref to an open enum", () => {
    const schema = { properties: { t: { $ref: "enums.schema.json#/$defs/gedcomx_fact_type_recommended" } } };
    expect(closedEnumsConstrainedBy(schema, canonical)).toEqual([]);
  });

  it("finds gender and relationship_type in the real tree schema", () => {
    expect(treeClosedEnums).toEqual(expect.arrayContaining(["gender", "relationship_type"]));
  });
});

// ─── No closed enum hides inline in research.schema.json ────────────

describe("research.schema.json declares no inline enum", () => {
  it("every closed enum is a $def in enums.schema.json", () => {
    // An inline `enum` array is invisible to every check above and to the
    // generated TS unions; #1015 and #1270 moved the last six out.
    const research = JSON.parse(
      readFileSync(join(projectRoot, "docs", "specs", "schemas", "research.schema.json"), "utf8"),
    );
    const found: string[] = [];
    const walk = (node: any, path: string) => {
      if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`));
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node.enum)) found.push(path);
      for (const [k, v] of Object.entries(node)) {
        if (k === "enum") continue;
        walk(v, path === "" ? k : `${path}.${k}`);
      }
    };
    walk(research.$defs, "");
    expect(found, "inline enum in research.schema.json — move it into enums.schema.json and $ref it").toEqual([]);
  });
});
