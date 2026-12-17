/**
 * What `record_search`'s marriage-year range keeps: the evidence behind the
 * `marriageYearFrom` description (record-search-tool-spec-v2.md, its row).
 *
 * A comparison-test MCP arm searched a surname with `spouseSurname`,
 * `relativeNamed` and a marriage range, and read the rows as marriages in the
 * range. Most were not marriages at all.
 *
 * MEASURED LIVE 2026-12-17 (surname Ritter, spouseSurname Hines; pools drift,
 * the shape reproduces):
 *   no range                         701155 matches
 *   marriage 1876-1891               256589 matches; of the first 83 rows kept by
 *                                    relativeNamed, 1 carried a Marriage event, the
 *                                    rest a census, a burial (1898), an obituary (1934)
 *   marriage 1500-1501               498 matches, the first a marriage in 1500
 *   marriage 1876-1891, recordType   3695 matches; the first 40 rows held 15 marriages
 *     "marriage"                     in the range, and of the other 25 the 6 read were
 *                                    the marriage of a child, the searched person a parent
 * So the range filters (an impossible one empties the pool), but a record with no
 * marriage date is kept when its other dates leave a marriage in the range
 * possible: `m.queryRequireDefault` keeps any record that does not contradict a
 * term. `recordType` "marriage" keeps marriage records only.
 *
 * Run: npx tsx dev/probe-marriage-year-range.ts   (from packages/engine/mcp-server)
 * Read-only: record searches only. Spends 5 calls from the record-search limit.
 */
import { LOCAL } from "../src/auth/principal.js";
import { recordSearchTool } from "../src/tools/record-search.js";

interface Row {
  events?: Array<{ type?: string; date?: string }>;
  recordTitle?: string;
  role?: string;
}

const BASE = { surname: "Ritter", spouseSurname: "Hines" };
const IN_RANGE = /\b18(7[6-9]|8\d|9[01])\b/;

async function search(extra: Record<string, unknown>): Promise<{ totalMatches?: number; results?: Row[] }> {
  const answer = (await recordSearchTool({ ...BASE, ...extra } as never, LOCAL)) as unknown;
  const content = (answer as { content?: Array<{ text: string }> })?.content;
  return content ? JSON.parse(content[0]!.text) : (answer as { totalMatches?: number; results?: Row[] });
}

const marriages = (rows: Row[]): Row[] =>
  rows.filter((r) => (r.events ?? []).some((e) => e.type === "Marriage"));

async function main(): Promise<void> {
  for (const [label, extra] of [
    ["no range", {}],
    ["marriage 1876-1891", { marriageYearFrom: 1876, marriageYearTo: 1891 }],
    ["marriage 1500-1501", { marriageYearFrom: 1500, marriageYearTo: 1501 }],
  ] as const) {
    const o = await search({ ...extra, count: 1 });
    console.log(`${label.padEnd(36)} ${o.totalMatches} matches`);
  }

  const kept = await search({ marriageYearFrom: 1876, marriageYearTo: 1891, relativeNamed: true });
  const keptRows = kept.results ?? [];
  console.log(
    `${"marriage 1876-1891, relativeNamed".padEnd(36)} ${keptRows.length} rows kept, ` +
      `${marriages(keptRows).length} with a Marriage event`,
  );

  const typed = await search({ marriageYearFrom: 1876, marriageYearTo: 1891, recordType: "marriage", relativeNamed: true, count: 40 });
  const typedRows = typed.results ?? [];
  const inRange = marriages(typedRows).filter((r) =>
    (r.events ?? []).some((e) => e.type === "Marriage" && IN_RANGE.test(e.date ?? "")),
  );
  console.log(
    `${'... recordType "marriage"'.padEnd(36)} ${typed.totalMatches} matches; first ${typedRows.length} rows: ` +
      `${inRange.length} marriages in the range`,
  );
  for (const r of typedRows.filter((x) => !marriages([x]).length).slice(0, 6)) {
    console.log(`  no Marriage event: ${r.role ?? "?"} in ${r.recordTitle ?? "?"}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
