/**
 * Probe: what resolveStandardPlace returns for place texts that carry a
 * parenthetical remark. Run it on two builds of place-api.ts (with and without
 * the lowercase-remark drop) and diff the output.
 *
 *   npx tsx dev/probe-place-remark-resolve.ts > out.txt
 */
import { countryConsistency, divisionContradiction, resolveStandardPlace } from "../src/utils/place-resolver.js";
import { withoutRemarks } from "../src/utils/place-api.js";

const REMARKS = ["now Ukraine", "now Poland", "formerly Austria", "recorded as Poland", "today in Ukraine", "present day Czechia"];
const BASES = [
  "Lviv, Galicia, Austria", "Kolomyia, Galicia, Austria", "Stanislau, Galicia, Austria", "Tarnów, Galicia, Austria",
  "Galicia, Austria", "Bukovina, Austria", "Prussia", "Silesia, Prussia", "Bohemia, Austria", "Moravia, Austria",
  "Posen, Prussia", "Alsace, Germany", "Trieste, Austria", "Danzig, West Prussia", "Vilnius, Russian Empire",
  "Kyiv, Russian Empire", "Springfield, Illinois", "Paris, Texas", "Portland, Maine", "Dublin, Ireland",
];
const TEXTS: string[] = [];
for (const b of BASES) for (const r of REMARKS.slice(0, 3)) TEXTS.push(`${b} (${r})`);
TEXTS.push("Vorden (Bronckhorst)", "Wien (Vienna), Austria", "Lemberg (Lviv), Galicia", "Paris, Texas (near Dallas)", "Mill Creek, Ohio (spelled Millcreek)");
for (const b of BASES) TEXTS.push(b);

// GUARD=1 reads the answer as user_tree_save does: a resolver answer in another
// country than the text (remarks set aside) is left unlinked.
const GUARD = process.env.GUARD === "1";
for (const t of TEXTS) {
  const r = await resolveStandardPlace(t);
  const bare = withoutRemarks(t);
  const kept = r && (!GUARD || (countryConsistency(bare, r) !== "contradiction" && !divisionContradiction(bare, r)));
  console.log(`${t}\t${kept ? r : r ? `(unlinked; resolver said ${r})` : null}`);
}
