import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { citedPaths, pathResolves } from "./repo-paths.js";
import { isRetiredByLiteCut } from "./retired-by-lite-cut.js";

/**
 * ADR staleness lint.
 *
 * ADRs are read *at the moment of work* by Claude and by developers, who treat
 * them as authoritative. Classic ADR practice freezes the whole file, which is
 * right for an archive and wrong for us: a stale path is not a curiosity, it is
 * a wrong answer someone will act on.
 *
 * So `docs/adrs/README.md` rule 3 makes the whole file a living document —
 * rewritten in place as decisions change, rather than accreting amendments.
 * **Applies to** and **Enforcement** are the two sections that cite repo paths,
 * so they are what this lint can mechanically hold to that standard: every path
 * in them must resolve. Move the code and CI fails until the ADR is updated.
 *
 * Without this the set is trustworthy for about two months.
 *
 * Scope note: a path is any backticked token containing "/" that starts with a
 * known top-level directory. That deliberately excludes bare filenames
 * (`research.json`), tool names (`mcp__genealogy__record_read`), and prose, so
 * the lint has no false positives to train people to ignore. The extraction
 * rule lives in `./repo-paths.ts` and is shared with `doc-links.test.ts`,
 * which applies it to the process docs, the `.claude/` tooling, and every doc
 * under `docs/` except `docs/plan/` and `docs/deep-dives/`, ADRs whole. That makes the path check here a subset of
 * that one; it stays because the required-field and index checks live here.
 */

const here = dirname(fileURLToPath(import.meta.url));
const engineRoot = join(here, "..", "..", ".."); // packages/engine/
const projectRoot = join(engineRoot, "..", ".."); // repo root
const adrDir = join(projectRoot, "docs", "adrs");

/** Sections that cite repo paths, and so are the ones this lint can check. */
const LIVE_SECTIONS = ["Applies to", "Enforcement"];

const ADR_FILE = /^ADR-(\d{4})-[a-z0-9-]+\.md$/;

function adrFiles(): string[] {
  if (!existsSync(adrDir)) return [];
  return readdirSync(adrDir)
    .filter((f) => f.endsWith(".md") && f !== "README.md" && f !== "_template.md")
    .sort();
}

/**
 * Text of one `## ` section, from its heading to the next `## ` heading or the
 * end of the file. A slice rather than a regex on purpose: the obvious regex
 * fix, `(?=^## |$)` under `m`, captures the empty string and silently disarms
 * this lint for every ADR. See issue #1274.
 */
function sectionText(body: string, heading: string): string {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => l.trimEnd() === `## ${heading}`);
  if (start === -1) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith("## ")) { end = i; break; }
  }
  return lines.slice(start + 1, end).join("\n");
}

/**
 * Pull the text of the live sections: the `**Applies to:**` header line, and
 * the `## Enforcement` section up to the next `## ` or end of file.
 */
function liveSectionText(body: string): string {
  const parts: string[] = [];

  const appliesTo = body.match(/^\s*-\s*\*\*Applies to:\*\*(.*)$/m);
  if (appliesTo) parts.push(appliesTo[1]);

  const enforcement = sectionText(body, "Enforcement");
  if (enforcement) parts.push(enforcement);

  return parts.join("\n");
}

describe("ADR hygiene", () => {
  const files = adrFiles();

  it("has a template and a README explaining the convention", () => {
    expect(existsSync(join(adrDir, "_template.md"))).toBe(true);
    expect(existsSync(join(adrDir, "README.md"))).toBe(true);
  });

  it("names every ADR ADR-NNNN-slug.md with a unique, zero-padded number", () => {
    const seen = new Map<string, string>();
    for (const f of files) {
      expect(f, `${f} must match ADR-NNNN-slug.md`).toMatch(ADR_FILE);
      const num = f.match(ADR_FILE)![1];
      expect(
        seen.has(num),
        `ADR number ${num} is used by both ${seen.get(num)} and ${f} — numbers are never reused`,
      ).toBe(false);
      seen.set(num, f);
    }
  });

  it.each(files)("%s carries every required field", (file) => {
    const body = readFileSync(join(adrDir, file), "utf8");

    for (const field of [
      "Read before you:",
      "**Status:**",
      "**Decided:**",
      "**Last updated:**",
      "**Applies to:**",
    ]) {
      expect(body, `${file} is missing "${field}"`).toContain(field);
    }

    for (const heading of [
      "## Context",
      "## Decision",
      "## Alternatives considered",
      "## Consequences",
      "## Enforcement",
      "## Revisit when",
    ]) {
      expect(body, `${file} is missing "${heading}"`).toContain(heading);
    }

    // An ADR is a decision with a rejected alternative. Require at least one
    // real table row rather than an empty section.
    const rows = sectionText(body, "Alternatives considered")
      .split("\n")
      .filter((l) => l.trim().startsWith("|") && !/^\|[\s|:-]+\|$/.test(l.trim()));
    expect(
      rows.length,
      `${file} lists no rejected alternative. If nothing was rejected it is not a decision — put it in docs/architecture.md instead.`,
    ).toBeGreaterThanOrEqual(2); // header row + at least one option

    // Costs are not optional; an ADR with no cost was not a tradeoff.
    expect(
      body,
      `${file} must state "Costs, knowingly accepted" — if nothing was given up, reconsider whether this is an ADR`,
    ).toContain("Costs, knowingly accepted");
  });

  it.each(files)("%s cites only paths that still exist", (file) => {
    const body = readFileSync(join(adrDir, file), "utf8");
    const missing = citedPaths(liveSectionText(body)).filter(
      (p) => !pathResolves(projectRoot, p) && !isRetiredByLiteCut(`docs/adrs/${file}`, "path", p),
    );

    expect(
      missing,
      `${file} cites paths that no longer exist: ${missing.join(", ")}\n` +
        `Fix the "Applies to" / "Enforcement" pointers in the same PR that moved the code. ` +
        `ADRs are living documents (docs/adrs/README.md rule 3) — edit the whole file freely ` +
        `to describe what is true now; only "Alternatives considered" rows are never deleted.`,
    ).toEqual([]);
  });

  it("is indexed in docs/architecture.md", () => {
    const guide = join(projectRoot, "docs", "architecture.md");
    if (!existsSync(guide)) return; // guide lands on its own branch
    const text = readFileSync(guide, "utf8");
    const index = text.match(
      /<!-- ADR-INDEX-START -->([\s\S]*?)<!-- ADR-INDEX-END -->/,
    );
    expect(index, "docs/architecture.md has lost its ADR-INDEX markers").not.toBeNull();

    const missing = files.filter((f) => !index![1].includes(f));
    expect(
      missing,
      `these ADRs are not in the docs/architecture.md index, so nobody will find them: ${missing.join(", ")}`,
    ).toEqual([]);
  });
});

describe("section extraction", () => {
  it("extracts Enforcement when it is the last section and body has no capital Z", () => {
    const body = [
      "## Enforcement",
      "",
      "- `docs/specs/foo-spec.md` — the spec",
      "- `packages/engine/mcp-server/src/tools/bar.ts` — the tool",
      "",
    ].join("\n");
    const text = sectionText(body, "Enforcement");
    expect(text).toContain("docs/specs/foo-spec.md");
    expect(text).toContain("packages/engine/mcp-server/src/tools/bar.ts");
  });

  it("extracts paths after a capital Z when Enforcement is the last section", () => {
    const body = [
      "## Enforcement",
      "",
      "Zone check in `docs/specs/foo-spec.md`.",
      "Also `packages/engine/mcp-server/src/tools/bar.ts`.",
      "",
    ].join("\n");
    const text = sectionText(body, "Enforcement");
    expect(text).toContain("docs/specs/foo-spec.md");
    expect(text).toContain("packages/engine/mcp-server/src/tools/bar.ts");
  });

  it("extracts Enforcement followed by another ## section (regression pin)", () => {
    const body = [
      "## Enforcement",
      "",
      "- `docs/specs/foo-spec.md`",
      "",
      "## Revisit when",
      "",
      "Never.",
      "",
    ].join("\n");
    const text = sectionText(body, "Enforcement");
    expect(text).toContain("docs/specs/foo-spec.md");
    expect(text).not.toContain("Never.");
  });

  it("does not terminate at a ### sub-heading", () => {
    const body = [
      "## Enforcement",
      "",
      "- `docs/specs/foo-spec.md`",
      "",
      "### Details",
      "",
      "- `packages/engine/mcp-server/src/tools/bar.ts`",
      "",
    ].join("\n");
    const text = sectionText(body, "Enforcement");
    expect(text).toContain("docs/specs/foo-spec.md");
    expect(text).toContain("packages/engine/mcp-server/src/tools/bar.ts");
  });

  it("handles CRLF line endings", () => {
    const body = [
      "## Enforcement",
      "",
      "- `docs/specs/foo-spec.md`",
      "",
      "## Revisit when",
      "",
      "Never.",
      "",
    ].join("\r\n");
    const text = sectionText(body, "Enforcement");
    expect(text).toContain("docs/specs/foo-spec.md");
    expect(text).not.toContain("Never.");
  });

  it("extracts non-empty Enforcement from every real ADR that has one", () => {
    const files = adrFiles();
    for (const file of files) {
      const body = readFileSync(join(adrDir, file), "utf8");
      if (!body.includes("## Enforcement")) continue;
      const text = sectionText(body, "Enforcement");
      expect(
        text.trim().length,
        `${file}: ## Enforcement section extracted as empty`,
      ).toBeGreaterThan(0);
    }
  });
});
