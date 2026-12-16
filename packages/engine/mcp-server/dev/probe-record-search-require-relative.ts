/**
 * Probe: can FamilySearch's record search require that a relative be named on
 * the record, while keeping fuzzy name matching? (issue #5160, `relativeNamed`)
 *
 * For one father search it reports, against the live API:
 *   1. the total as the tool sends it, with `q.<father field>.require=on`, with
 *      `.require=off`, and with the `*Exact` flags;
 *   2. with `--walk`, the whole pool read page by page: how many rows name a
 *      father (`relativeTerms.father` present), at which ranks, and under which
 *      names. Pages that repeat rows already read (a throttled answer, issue
 *      #5330) are reported and dropped, and the walk waits out the tool's own
 *      record-search budget rather than failing.
 *
 * Measured 2026-12-11: `.require` accepts only `on`/`off` and changes neither
 * the total nor the rows; only `*Exact` makes the father required, and it drops
 * the surname's spelling variants.
 *
 *   npx tsx dev/probe-record-search-require-relative.ts <surname> <fatherGiven> <fatherSurname> \
 *     --country <c> [--subdivision <s>] [--type marriage] [--years <from> <to>] [--walk]
 */
import { LOCAL } from "../src/auth/principal.js";
import { fsFetch } from "../src/utils/fs-fetch.js";
import { BROWSER_USER_AGENT } from "../src/constants.js";
import { buildSearchUrl, mapEntry, suppliedKinTerms } from "../src/tools/record-search.js";
import type { FSSearchResponse, RecordSearchInput } from "../src/types/record-search.js";

const args = process.argv.slice(2);
const flag = (name: string, n = 1): string[] | undefined => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? undefined : args.slice(i + 1, i + 1 + n);
};
const [surname, fatherGivenName, fatherSurname] = args;
if (!surname || !fatherGivenName || !fatherSurname || !flag("country")) {
  console.error("Usage: <surname> <fatherGiven> <fatherSurname> --country <c> [--subdivision <s>] [--type <t>] [--years <from> <to>] [--walk]");
  process.exit(1);
}
const years = flag("years", 2)?.map(Number);
const type = flag("type")?.[0];
const base: RecordSearchInput = {
  surname,
  fatherGivenName,
  fatherSurname,
  recordCountry: flag("country")![0],
  ...(flag("subdivision") ? { recordSubdivision: flag("subdivision")![0] } : {}),
  ...(type ? { recordType: type } : {}),
  ...(years && type === "marriage" ? { marriageYearFrom: years[0], marriageYearTo: years[1] } : {}),
  count: 100,
};
const terms = suppliedKinTerms(base);
const headers = { Accept: "application/json", "Accept-Language": "en", "User-Agent": BROWSER_USER_AGENT };

async function page(input: RecordSearchInput, extra: string[] = []): Promise<FSSearchResponse> {
  const url = buildSearchUrl(input) + (extra.length ? `&${extra.join("&")}` : "");
  for (;;) {
    try {
      const res = await fsFetch(LOCAL, url, { headers });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
      return JSON.parse(body) as FSSearchResponse;
    } catch (err) {
      const wait = /about (\d+) seconds/.exec(String(err));
      if (!wait) throw err;
      await new Promise((r) => setTimeout(r, (Number(wait[1]) + 2) * 1000));
    }
  }
}

const fatherStatus = (data: FSSearchResponse): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const e of data.entries ?? []) {
    const s = mapEntry(e, terms)?.relativeTerms?.father?.status ?? "none";
    out[s] = (out[s] ?? 0) + 1;
  }
  return out;
};

for (const [label, input, extra] of [
  ["as the tool sends it", base, []],
  ["+ .require=on on both father fields", base, ["q.fatherGivenName.require=on", "q.fatherSurname.require=on"]],
  ["+ .require=off on the father surname", base, ["q.fatherSurname.require=off"]],
  ["*Exact on both father fields", { ...base, fatherGivenNameExact: true, fatherSurnameExact: true }, []],
] as [string, RecordSearchInput, string[]][]) {
  const data = await page(input, extra);
  console.log(`${label.padEnd(40)} total ${data.results}; first page father ${JSON.stringify(fatherStatus(data))}`);
}

if (args.includes("--walk")) {
  const seen = new Set<string>();
  const ranks: number[] = [];
  const names: Record<string, number> = {};
  const repeated: number[] = [];
  let total = 0;
  for (let offset = 0; offset < 4900; offset += 100) {
    const data = await page({ ...base, offset });
    total = data.results ?? 0;
    const rows = data.entries ?? [];
    if (rows.some((e) => e.id !== undefined && seen.has(e.id))) {
      repeated.push(offset);
      continue;
    }
    rows.forEach((e, i) => {
      if (e.id !== undefined) seen.add(e.id);
      const father = mapEntry(e, terms)?.relativeTerms?.father;
      if (father?.status !== "present") return;
      ranks.push(offset + i + 1);
      const name = father.name ?? "(no name)";
      names[name] = (names[name] ?? 0) + 1;
    });
    if (offset + 100 >= total || rows.length === 0) break;
  }
  console.log(`\npool ${total}; rows read ${seen.size}; pages that repeated rows (dropped): ${repeated.join(", ") || "none"}`);
  console.log(`rows naming a father: ${ranks.length}; ranks ${ranks[0] ?? "-"} to ${ranks.at(-1) ?? "-"}`);
  console.log(JSON.stringify(Object.entries(names).sort((a, b) => b[1] - a[1]).slice(0, 30)));
}
