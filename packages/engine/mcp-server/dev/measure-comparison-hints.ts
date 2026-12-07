/**
 * For each comparison-test person: does a pending record match that FamilySearch
 * lists (a hint, confidence 4 or 5) lead to a record the test's answer key counts,
 * or to one the key says is the wrong answer?
 *
 * `measure-comparison-hints.json` is the read of 2026-12-06 over the 103 tests: 19
 * have a hint to a record the key counts, 3 only to a wrong answer, 53 only to other
 * records, and 28 have no hint. `docs/plan/mcp-browser-comparison.md` ("Both arms
 * see the same hints") quotes the 19.
 *
 * Usage:  npx tsx dev/measure-comparison-hints.ts <tests.json> <out.json> [--save-raw <file> | --raw <file>]
 *   <tests.json>  a list of { slug, pid, pos, avoid }: `pos` the record ids the key
 *                 counts, `avoid` the ones it calls wrong. The committed result is one.
 *   --save-raw    also keep every match read, with its record's personas
 *   --raw         summarise a file --save-raw wrote, reading nothing
 * Needs a logged-in token unless --raw is given. One request per person and one per
 * pending match.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { LOCAL } from "../src/auth/principal.js";
import { personRecordMatches } from "../src/tools/match-by-id.js";
import { recordReadTool } from "../src/tools/record-read.js";

type Test = { slug: string; pid: string; pos: string[]; avoid: string[] };
type Match = { pid: string; status: string; confidence: number; recordPersonas?: string[] | null };
type RawRow = { slug: string; pid: string; error: string | null; matches: Match[] };

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args.splice(at, 2)[1];
};
const saveRaw = flag("--save-raw");
const rawFile = flag("--raw");
const [input, output] = args;
if (!input || !output || (saveRaw && rawFile)) {
  console.error(
    "usage: npx tsx dev/measure-comparison-hints.ts <tests.json> <out.json> [--save-raw <file> | --raw <file>]",
  );
  process.exit(2);
}
const tests: Test[] = JSON.parse(readFileSync(input, "utf8"));

async function read(test: Test): Promise<RawRow> {
  const row: RawRow = { slug: test.slug, pid: test.pid, error: null, matches: [] };
  try {
    const result: any = await personRecordMatches({ id: test.pid, count: 50 }, LOCAL);
    for (const m of result.matches) {
      const match: Match = { pid: m.pid, status: m.status, confidence: m.confidence, recordPersonas: null };
      if (m.status === "pending") {
        const record: any = await recordReadTool({ recordId: m.ark }, LOCAL);
        match.recordPersonas = (record.persons ?? []).map((p: { ark?: string }) => p.ark).filter(Boolean);
      }
      row.matches.push(match);
    }
  } catch (error) {
    row.error = String(error instanceof Error ? error.message : error).slice(0, 300);
  }
  return row;
}

let raw: RawRow[];
if (rawFile) {
  raw = JSON.parse(readFileSync(rawFile, "utf8"));
} else {
  raw = new Array(tests.length);
  let next = 0;
  const worker = async () => {
    while (next < tests.length) {
      const i = next++;
      raw[i] = await read(tests[i]);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (saveRaw) writeFileSync(saveRaw, JSON.stringify(raw, null, 1));
}

const bySlug = new Map(raw.map((row) => [row.slug, row]));
const tally: Record<string, number> = {};
const out = tests.map((test) => {
  const row = bySlug.get(test.slug);
  const pending = (row?.matches ?? []).filter((m) => m.status === "pending");
  // A match is to a record when the record's id, or any persona on it, is the one named.
  const ids = (m: Match) => [m.pid, ...(m.recordPersonas ?? []).map((ark) => ark.split(":").pop() ?? "")];
  const answer = pending.filter((m) => ids(m).some((id) => test.pos.includes(id)));
  const wrong = pending.filter((m) => !answer.includes(m) && ids(m).some((id) => test.avoid.includes(id)));
  const kind =
    !row || row.error
      ? "read failed"
      : answer.length
        ? "answer"
        : wrong.length
          ? "wrong answer"
          : pending.length
            ? "pending, unrelated to key"
            : "no pending match";
  tally[kind] = (tally[kind] ?? 0) + 1;
  const hints = (answer.length ? answer : wrong).map((m) => ({ pid: m.pid, confidence: m.confidence }));
  return { slug: test.slug, pid: test.pid, pos: test.pos, avoid: test.avoid, kind, hints };
});
writeFileSync(output, JSON.stringify(out, null, 1));
console.log(`tests: ${out.length} | ${JSON.stringify(tally)}`);
