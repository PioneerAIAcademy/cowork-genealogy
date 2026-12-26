/**
 * Probe: can a Places API lookup give Geneteka the right province for every
 * Polish place form build_external_search_url meets?
 *
 * The review on PR #5417 found older forms ("Toruń, Pomerania, Poland",
 * 1918–1945) that end "<province>, Poland" like a current place but name a
 * province that covered other ground then.
 *
 * Run 1 (2026-12-21) resolved each form to ONE placeId with
 * resolveStandardPlaceToPlaceId: 20 of 26 forms came back ambiguous (a city and
 * its district share a full name, Toruń included), and "Warszawa, Warszawa,
 * Masovia, Poland" resolved to a cemetery in Warsaw (07mz, not 71wa). So a
 * single-placeId lookup does not work.
 *
 * This run tests the rule that replaces it, on searchPlace's own results:
 *   1. a result whose fullName equals the input and is current (open-ended)
 *      → the input is a current form: the text rule is right as it is;
 *   2. only historical results equal the input → follow each one's placeId to
 *      its current representation; the code is used only if all agree;
 *   3. nothing equals the input (a non-standard spelling) → the text rule.
 *
 * The RULE lines are run 2's rule as first measured. The tool's rule went on
 * to check every place that matches (a current place and an older one can
 * share a text), to fold diacritics and "Polska" in the exact match, and to
 * read a place's name today with the country check (spec §10.2); the "tool:"
 * line is that finished rule.
 *
 * Each row then calls the tool itself (buildExternalSearchUrlTool) and
 * compares its code with the right one; the last line counts the rows that
 * agree.
 *
 * The Places API is public: no login. Usage:
 *   npx tsx dev/probe-geneteka-province.ts
 */
import { placeReps } from "../src/utils/place-resolver.js";
import { searchPlace } from "../src/utils/place-api.js";
import { buildExternalSearchUrl, buildExternalSearchUrlTool } from "../src/tools/build-external-search-url.js";

const PLACES: Array<[string, string]> = [
  // [place, what the right code is]
  ["Toruń, Pomerania, Poland", "02kp (review)"],
  ["Siedlce, Siedlce, Lublin, Poland", "07mz (review)"],
  ["Przecław, Mielec, Podkarpackie, Poland", "09pk (Lucia Skora case)"],
  ["Wrocław, Wrocław, Lower Silesia, Poland", "01ds"],
  ["Bydgoszcz, Bydgoszcz, Kuyavia-Pomerania, Poland", "02kp"],
  ["Lublin, Lublin, Poland", "03lb"],
  ["Zielona Góra, Zielona Góra, Lubusz, Poland", "04ls"],
  ["Łódź, Łódź, Łódź, Poland", "05ld"],
  ["Kraków, Kraków, Lesser Poland Voivodeship, Poland", "06mp"],
  ["Płock, Płock, Masovia, Poland", "07mz"],
  ["Warszawa, Warszawa, Masovia, Poland", "71wa"],
  ["Opole, Opole, Opole, Poland", "08op"],
  ["Rzeszów, Rzeszów, Podkarpackie, Poland", "09pk"],
  ["Białystok, Białystok, Podlaskie, Poland", "10pl"],
  ["Gdańsk, Gdańsk, Pomerania, Poland", "11pm"],
  ["Katowice, Katowice, Silesia, Poland", "12sl"],
  ["Kielce, Kielce, Świętokrzyskie, Poland", "13sk"],
  ["Olsztyn, Olsztyn, Warmia-Masuria, Poland", "14wm"],
  ["Poznań, Poznań, Greater Poland, Poland", "15wp"],
  ["Szczecin, Szczecin, West Pomerania, Poland", "16zp"],
  ["Kielce, Świętokrzyskie Voivodeship, Poland", "13sk"],
  ["Rzeszów, województwo podkarpackie, Polska", "09pk"],
  ["Mielec, Subcarpathian Voivodeship, Poland", "09pk"],
  ["Mielec, Mielec, Podkarpackie, Poland", "09pk (try script)"],
  ["Ropczyce, Ropczyce-Sędziszów, Podkarpackie, Poland", "09pk (marriage test)"],
  // Not FamilySearch's spelling of its 1975-1999 form, so the text rule
  // applies, and "Przemyśl" is no province name: it still refuses.
  ["Przemyśl, Przemyśl, Poland", "refused (1975-1999 shape, not a FamilySearch form)"],
  // More older forms, from the representations run 1 listed
  ["Mielec, Mielec County, Kraków, Poland", "09pk (1921-1939; refuses today)"],
  ["Przecław, Mielec, Rzeszów, Poland", "09pk (1945-1975; refuses today)"],
  ["Siedlce, Warsaw, Poland", "07mz (1945-1975; refuses today)"],
];

// The text rule alone, with no lookup: the record of what the tool did before.
// FamilySearch's formal range: "+1918/+1945", "+1999/", "/+1795"; absent = always.
function isCurrent(range: string | undefined): boolean {
  if (!range) return true;
  const end = range.split("/")[1];
  return end === undefined || end.trim() === "";
}

// The text rule alone: the lookup says every place is no FamilySearch form.
function codeFor(fullName: string): string {
  const r = buildExternalSearchUrl(
    { site: "geneteka", attributes: { surname: "Nowak", birthPlace: fullName } },
    new Map([[fullName, { kind: "no_match" }]]),
  );
  return r.ok ? (new URL(r.url).searchParams.get("w") ?? "(no w)") : "refused";
}

const fold = (s: string) => s.normalize("NFC").trim().toLowerCase();

async function main(): Promise<void> {
  const out: string[] = [];
  let agree = 0;
  for (const [place, expected] of PLACES) {
    const lines = [`${place}`, `   right: ${expected} | today: ${codeFor(place)}`];
    try {
      const results = await searchPlace(place, { count: 50 });
      const exact = results.filter((r) => fold(r.fullName) === fold(place));
      lines.push(
        `   search: ${results.length} results, ${exact.length} exact: ` +
          exact.map((r) => `${r.type} ${r.placeId ?? "?"} ${r.dateRange ?? "always"}`).join(" ; "),
      );
      let verdict: string;
      if (exact.some((r) => isCurrent(r.dateRange))) {
        verdict = `RULE 1 current form → ${codeFor(place)}`;
      } else if (exact.length > 0) {
        const ids = [...new Set(exact.map((r) => r.placeId).filter((x): x is string => !!x))];
        const codes: string[] = [];
        for (const id of ids) {
          const reps = await placeReps(id);
          const modern = reps.filter((r) => isCurrent(r.dateRange));
          const names = modern.map((r) => r.fullName ?? "?");
          const c = names.map(codeFor);
          lines.push(`   placeId ${id} → current: ${names.join(" | ") || "NONE"} → ${c.join(" | ") || "-"}`);
          codes.push(...c);
        }
        const distinct = [...new Set(codes)];
        verdict = distinct.length === 1 && distinct[0] !== "refused" ? `RULE 2 all agree → ${distinct[0]}` : `RULE 2 NO AGREEMENT → refuse (${distinct.join(", ") || "no current reps"})`;
      } else {
        verdict = `RULE 3 no exact match → text rule → ${codeFor(place)}`;
      }
      lines.push(`   ${verdict}`);
      const t = await buildExternalSearchUrlTool({ site: "geneteka", attributes: { surname: "Nowak", birthPlace: place } });
      const toolCode = t.ok ? (new URL(t.url).searchParams.get("w") ?? "(no w)") : "refused";
      const want = expected.startsWith("refused") ? "refused" : expected.slice(0, 4);
      if (toolCode === want) agree++;
      lines.push(`   tool: ${toolCode} ${toolCode === want ? "OK" : `MISMATCH (want ${want})`}`);
    } catch (err) {
      lines.push(`   THREW: ${String(err)}`);
    }
    out.push(lines.join("\n"));
  }
  console.log(out.join("\n\n"));
  console.log(`\n${agree} of ${PLACES.length} rows: the tool gives the expected result`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
