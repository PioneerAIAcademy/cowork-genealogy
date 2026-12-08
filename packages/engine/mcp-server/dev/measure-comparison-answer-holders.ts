/**
 * For the comparison tests whose answer sits on another Family Tree person, and the
 * tests the drift check dropped: is the test's person still there, and where among
 * its possible duplicates does FamilySearch list the person holding the answer?
 *
 * `measure-comparison-answer-holders.json` is the run of 2026-12-06. The tables under
 * "Check the record-hint tests for drift" in `docs/plan/mcp-browser-comparison.md`
 * rest on it: a `personStatus` of 301 is a person merged into another, and
 * `answerHolder` gives the confidence the answer's holder is listed at, or NOT LISTED.
 *
 * Usage:  npx tsx dev/measure-comparison-answer-holders.ts <out.json>
 * Needs a logged-in token. Two requests per test.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL } from "../src/auth/principal.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { fsFetch } from "../src/utils/fs-fetch.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../../../../eval/tests/e2e");
const TREE = "https://api.familysearch.org/platform/tree/persons";
const UA = { "User-Agent": BROWSER_USER_AGENT };

// Test -> the other Family Tree persons a finding its key counts sits on.
const ANSWER_HOLDERS: Record<string, string[]> = {
  "pedro-chaves-spouse": ["9JJ7-MC1", "G5TR-NXC", "G5TR-Z1F"],
  "pierre-desobry-spouse": ["KNH9-PBT"],
  "adelaida-martinez-mother": ["9NDQ-JQ7"],
  "elsa-heikkinen-birth": ["L83R-7VP"],
  "manuela-abarca-son": ["GSJN-6X7"],
  "paerai-teupooihi-spouse": ["97XW-7VN"],
  "victoriano-macatangay-parents": ["PM25-VHQ"],
  "william-mcallister-son": ["GQ96-96N"],
  "francis-fisher-spouse": ["97MR-J6B"],
  "asgeir-brinjolfsson-birth": ["M34K-4QG"],
  "claudia-almada-birth": ["987T-ZWB"],
  "heinrich-dewus-children-death": ["KLDD-NVT"],
  "nicolas-uhres-birth": ["L6QP-CY5"],
  "pierre-tullier-son": ["G8QK-JD5"],
  "rafael-reyes-daughter": ["9SQQ-MPM"],
};
// Dropped: the person was merged into another.
const MERGED = [
  "gust-huhtala-spouse",
  "ignacio-alvarado-daughter",
  "katherine-smith-birth",
  "mari-nagy-marriage",
  "maria-stockburger-son",
  "susanna-dawson-marriage",
];
// Dropped: the person's own page now holds the answer, or the wrong one.
const ON_THE_PERSON = [
  "joao-sousa-death",
  "nancy-davis-marriage",
  "robert-lord-children",
  "thomas-hanrahan-marriage",
  "marie-badoux-daughter",
];

const [output] = process.argv.slice(2);
if (!output) {
  console.error("usage: npx tsx dev/measure-comparison-answer-holders.ts <out.json>");
  process.exit(2);
}

const out: Record<string, unknown>[] = [];
for (const slug of [...Object.keys(ANSWER_HOLDERS), ...MERGED, ...ON_THE_PERSON]) {
  const fixture = JSON.parse(readFileSync(join(FIXTURES, slug, "fixture.json"), "utf8"));
  const pid: string = fixture.source_pid;
  const person = await fsFetch(LOCAL, `${TREE}/${pid}`, {
    headers: { Accept: "application/x-fs-v1+json", ...UA },
    redirect: "manual",
  });
  const survivor =
    person.status === 301 ? (person.headers.get("location") ?? "").match(/persons\/([^/?#]+)/)?.[1] : undefined;
  await person.text().catch(() => "");
  const matches = await fsFetch(
    LOCAL,
    `${TREE}/${survivor ?? pid}/matches?confidence=1&count=50&includeSummary=false`,
    { headers: { Accept: "application/x-gedcomx-atom+json", ...UA } },
  );
  const text = await matches.text();
  const entries: { id: string; confidence: number }[] = text ? (JSON.parse(text).entries ?? []) : [];
  const answerHolder = (ANSWER_HOLDERS[slug] ?? []).map((holder) => {
    const at = entries.findIndex((e) => e.id === holder);
    return at < 0
      ? `${holder}: NOT LISTED`
      : `${holder}: confidence ${entries[at].confidence}, place ${at + 1} of ${entries.length}`;
  });
  const byConfidence = [5, 4, 3, 2, 1].map((c) => `${c}:${entries.filter((e) => e.confidence === c).length}`).join(" ");
  out.push({
    slug,
    pid,
    identity: fixture.hint?.identity,
    personStatus: person.status,
    survivor,
    duplicatesListed: entries.length,
    byConfidence,
    answerHolder,
  });
  console.log(
    `${slug} (${pid}) | person ${person.status}${survivor ? ` -> ${survivor}` : ""}` +
      ` | listed ${entries.length} [${byConfidence}] | ${answerHolder.join(" ; ") || "-"}`,
  );
}
writeFileSync(output, JSON.stringify(out, null, 1));
