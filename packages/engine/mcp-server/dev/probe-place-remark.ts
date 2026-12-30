/**
 * Probe: what does a parenthetical remark in a place text do to the phrase
 * query `name:"<text>"`, and does the text without the remark resolve to the
 * place its leading segments name?
 *
 *   npx tsx dev/probe-place-remark.ts
 *
 * Each case prints the top three hits for the text as written and for the
 * text with its parenthetical remarks removed.
 */
import { searchPlace } from "../src/utils/place-api.js";
import { resolveStandardPlace } from "../src/utils/place-resolver.js";

const CASES = [
  "Galicia, Austria (now western Ukraine)",
  "Galicia, Austria (now Ukraine)",
  "Galicia, Austria (recorded as Poland)",
  "Galicia, Austria (today western Ukraine)",
  "Galicia, Austria (present day western Ukraine)",
  "Lviv, Galicia, Austria (now western Ukraine)",
  "Lviv, Galicia, Austria (now Ukraine)",
  "Springfield, Illinois (now Springfield Township)",
  "Vorden (Bronckhorst)",
  "Vorden, Gelderland, Netherlands (formerly Vorden municipality)",
  "Bohemia (now Czech Republic)",
  "Prussia (now Poland)",
];

const strip = (s: string) => s.replace(/\s*\([^)]*\)/g, "").replace(/\s+/g, " ").trim();

async function top(text: string): Promise<string> {
  const hits = await searchPlace(text);
  return hits.slice(0, 3).map((h) => h.fullName).join(" | ") || "(none)";
}

for (const text of CASES) {
  const bare = strip(text);
  console.log(`\n${text}`);
  console.log(`  as written : top  ${await top(text)}`);
  console.log(`               std  ${await resolveStandardPlace(text)}`);
  if (bare !== text) {
    console.log(`  remark off : top  ${await top(bare)}   [${bare}]`);
    console.log(`               std  ${await resolveStandardPlace(bare)}`);
  }
}
