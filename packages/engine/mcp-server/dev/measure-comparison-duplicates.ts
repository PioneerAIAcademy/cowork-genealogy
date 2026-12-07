/**
 * The possible duplicates FamilySearch lists for each comparison-test person, at every
 * confidence. The feed's own floor is 5, so the request asks for 1.
 *
 * `measure-comparison-duplicates.json` is the run of 2026-12-06 over the persons of
 * the record-hint tests: 88 persons, 264 possible duplicates, 63 of them at confidence
 * 1 or 2. `docs/specs/match-by-id-tools-spec.md` (`minConfidence`) quotes those
 * figures for `person_person_matches`' default floor of 3.
 *
 * Usage:  npx tsx dev/measure-comparison-duplicates.ts <persons.json> <out.json>
 *   <persons.json>  a list of { slug, pid }. The committed result is one.
 * Needs a logged-in token. One request per person.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { LOCAL } from "../src/auth/principal.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { fsFetch } from "../src/utils/fs-fetch.js";

type Duplicate = { pid: string; confidence: number; score: number; title: string };
type Row = { slug: string; pid: string; status?: number; duplicates?: Duplicate[]; error?: string };

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error("usage: npx tsx dev/measure-comparison-duplicates.ts <persons.json> <out.json>");
  process.exit(2);
}
const persons: { slug: string; pid: string }[] = JSON.parse(readFileSync(input, "utf8"));

const out: Row[] = [];
for (const { slug, pid } of persons) {
  try {
    const response = await fsFetch(
      LOCAL,
      `https://api.familysearch.org/platform/tree/persons/${pid}/matches?count=50&confidence=1&includeSummary=false`,
      { headers: { Accept: "application/x-gedcomx-atom+json", "User-Agent": BROWSER_USER_AGENT } },
    );
    const text = await response.text();
    const entries: { id: string; confidence: number; score: number; title: string }[] = text
      ? (JSON.parse(text).entries ?? [])
      : [];
    out.push({
      slug,
      pid,
      status: response.status,
      duplicates: entries.map((e) => ({ pid: e.id, confidence: e.confidence, score: e.score, title: e.title })),
    });
  } catch (error) {
    out.push({ slug, pid, error: String(error instanceof Error ? error.message : error).slice(0, 120) });
  }
}
writeFileSync(output, JSON.stringify(out, null, 1));

const listed = out.flatMap((row) => row.duplicates ?? []);
console.log(
  `persons read: ${out.length} | errors: ${out.filter((row) => row.error).length}` +
    ` | with a possible duplicate: ${out.filter((row) => row.duplicates?.length).length}` +
    ` | possible duplicates listed: ${listed.length}` +
    ` | at confidence 1 or 2: ${listed.filter((d) => d.confidence <= 2).length}`,
);
