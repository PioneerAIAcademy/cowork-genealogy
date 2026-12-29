/**
 * Probe: does dropping a lowercase parenthetical remark from the place query
 * (sanitizeForNameQuery) break a lookup of FamilySearch's OWN standard names,
 * some of which carry such a remark ("Hammerfeld (now Štíty), Šumperk,
 * Czechia")? Part A collects those names live and asks, for each, whether the
 * query built with and without the drop still returns that very place. Part B
 * compares the top hit with and without the drop on place texts a researcher
 * would write.
 *
 *   npx tsx dev/probe-place-remark-roundtrip.ts
 */
import { fetchWithRetry } from "../src/utils/http.js";
import { sanitizeForNameQuery } from "../src/utils/place-api.js";

const BASE = "https://api.familysearch.org/platform/places/search?q=";
const LOWER_REMARK = /\(\s*\p{Ll}[^()]*\)/u;

// The sanitiser as it was before the drop: the same steps, no remark removal.
const before = (s: string) =>
  s.replace(/&/g, " and ").replace(/[?*#~]/g, " ").replace(/\s+/g, " ").trim();

async function search(query: string, count = 100): Promise<string[]> {
  const url = `${BASE}name:${encodeURIComponent(`"${query}"`)}&count=${count}`;
  const res = await fetchWithRetry(url, {
    headers: { Accept: "application/x-gedcomx-atom+json", "Accept-Language": "en" },
  });
  if (!res.ok) return [];
  const body = JSON.parse(await res.text());
  return ((body.entries ?? []) as any[]).map((e) => e.content.gedcomx.places[0].display.fullName as string);
}

const SEEDS = [
  "now Poland", "now Czechia", "now Ukraine", "now Slovakia", "now Romania", "now Lithuania",
  "now Russia", "now Germany", "now Slovenia", "now Croatia", "now Serbia", "now Belarus",
  "now Latvia", "now Hungary", "formerly", "today", "present day", "also called", "now part of",
];

const names = new Set<string>();
for (const seed of SEEDS) {
  for (const n of await search(seed)) if (LOWER_REMARK.test(n)) names.add(n);
}
console.log(`Part A: ${names.size} standard names with a lowercase remark\n`);

let okBefore = 0, okAfter = 0, lostByDrop = 0, gainedByDrop = 0;
for (const n of names) {
  const b = (await search(before(n), 10)).includes(n);
  const a = (await search(sanitizeForNameQuery(n), 10)).includes(n);
  if (b) okBefore++;
  if (a) okAfter++;
  if (b && !a) { lostByDrop++; console.log(`  LOST   ${n}`); }
  if (!b && a) { gainedByDrop++; console.log(`  GAINED ${n}`); }
}
console.log(`\n  found its own place in the top 10: before ${okBefore}/${names.size}, after ${okAfter}/${names.size}; lost ${lostByDrop}, gained ${gainedByDrop}\n`);

const TEXTS = [
  "Galicia, Austria (now western Ukraine)", "Galicia, Austria (now Ukraine)",
  "Lviv, Galicia, Austria (now Ukraine)", "Kraków, Galicia, Austria (now Poland)",
  "Bukovina (now Romania and Ukraine)", "Prussia (now Poland)", "Bohemia (now Czech Republic)",
  "Poland (formerly Austria)", "Ukraine (then Poland)", "Kolomyia, Galicia (now Ukraine)",
  "Brno, Moravia (now Czechia)", "Pressburg, Hungary (now Bratislava, Slovakia)",
  "Danzig, West Prussia (now Gdańsk, Poland)", "Königsberg, East Prussia (now Kaliningrad, Russia)",
  "Springfield, Illinois (now Springfield Township)", "Paris, Texas (near Dallas)",
  "Mill Creek, Ohio (spelled Millcreek)", "Warsaw, Russian Empire (now Poland)",
  "Vorden (Bronckhorst)", "Wien (Vienna), Austria", "Lemberg (Lviv), Galicia",
];
console.log("Part B: top hit before the drop -> after the drop\n");
let changed = 0;
for (const t of TEXTS) {
  const b = (await search(before(t), 3))[0] ?? "(none)";
  const a = (await search(sanitizeForNameQuery(t), 3))[0] ?? "(none)";
  if (b !== a) changed++;
  console.log(`${t}\n    ${b === a ? "same:  " + a : `before: ${b}\n    after:  ${a}`}`);
}
console.log(`\n  ${changed} of ${TEXTS.length} texts changed their top hit`);
