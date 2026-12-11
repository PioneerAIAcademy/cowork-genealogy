import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { allToolSchemas } from "../../src/tool-schemas.js";

/**
 * `docs/catalog.md` drift (issue #1137).
 *
 * `docs/catalog.md` is the catalog of tools, skills, and agents. It lived in
 * `README.md` until the README became a short user page. Nothing read it, and
 * it had rotted badly: **13 of 47 tools appeared nowhere in it** —
 * the entire structured-persistence writer surface (the old research writer,
 * the old tree editor, `research_query`, …) plus both projection tools. A reader could
 * not learn those existed. Two prose counts disagreed with each other *and*
 * with the code (33 and 31, against 47 live).
 *
 * The skill and agent checks went with the plugin (#4960).
 *
 * **Presence, not description quality.** This asserts every live name appears
 * somewhere in the catalog. It cannot tell whether the description is any good —
 * that is review's job. Presence is the failure that shipped.
 *
 * The counterpart lint is `manifest.test.ts` (manifest ↔ `allToolSchemas` ↔
 * dispatch). This extends the same idea to the catalog.
 */

const here = dirname(fileURLToPath(import.meta.url));
const engineRoot = join(here, "..", "..", "..");
const projectRoot = join(engineRoot, "..", "..");

const catalog = readFileSync(join(projectRoot, "docs/catalog.md"), "utf8");

/**
 * Identifiers the catalog *names*, as opposed to words it merely contains:
 * backticked (`record_read`) or bolded (`**init-project**`, the skill
 * tables' form). Substring matching is not good enough — `research`,
 * `citation`, `timeline` and `translation` are all shipped skill names *and*
 * ordinary English words that appear throughout the prose, so a
 * `catalog.includes()` check on those can never fail.
 */
const named = new Set([
  ...[...catalog.matchAll(/`([a-z0-9_-]+)`/g)].map((m) => m[1]),
  ...[...catalog.matchAll(/\*\*([a-z0-9_-]+)\*\*/g)].map((m) => m[1]),
]);

describe("docs/catalog.md", () => {
  it("read a catalog with content (guards the reader itself)", () => {
    expect(named.size).toBeGreaterThan(20);
  });

  it("names every registered MCP tool", () => {
    const missing = allToolSchemas
      .map((s) => s.name)
      .filter((n) => !named.has(n))
      .sort();
    expect(
      missing,
      `these tools are registered but appear nowhere in docs/catalog.md, so a user ` +
        `cannot discover them: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  // NO inverse check ("the catalog names a tool that no longer exists"). It was
  // written and cut: distinguishing a stale tool name from a field name, an
  // enum value, or a directory needs a heuristic, and the first run produced
  // six false positives (`getting_started` and `online_records` are
  // `wiki_place_page` section values; `exhaustive_declaration`,
  // `narration_guidance` and `experience_level` are research.json fields;
  // `node_modules` is a directory) against zero real finds. The forward
  // direction — every live tool is named — is what caught the 13 real misses,
  // and a lint that cries wolf is a lint someone disables. If a renamed tool
  // ever survives in the catalog, that is a review miss, not a lint gap.

  it("states a tool count that matches reality, if it states one at all", () => {
    // The two prose counts that drifted said 33 and 31 against 47 live. A
    // count is optional; a *wrong* count is worse than none, because a reader
    // uses it to decide whether the tables below are complete.
    //
    // `MCP` is optional in the pattern: the headline reads "The MCP server
    // exposes 47 tools", with no `MCP` between the number and `tools`. A
    // pattern that required it left the headline — the count that had actually
    // rotted, to 33 — unguarded.
    const claims = [...catalog.matchAll(/(\d+)\s+(?:MCP\s+)?tools?\b/g)].map(
      (m) => Number(m[1]),
    );
    const wrong = claims.filter((n) => n !== allToolSchemas.length);
    expect(
      wrong,
      `docs/catalog.md claims these MCP tool counts, but ${allToolSchemas.length} ` +
        `are registered: ${wrong.join(", ")}. Update the number, or drop it ` +
        `and point at the tables.`,
    ).toEqual([]);
  });

});
