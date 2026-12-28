// build_external_search_url — deterministic external-site search URL templating.
//
// Migrates the site-wide `{...}` templates the `search-external-sites` skill (now an agent)
// filled in by hand into tested code. The LLM keeps every judgment (which
// record type/event the search targets, which curated link fits, what
// conflicts[] says about a disputed field); the tool applies only the
// string-templating. Spec: docs/specs/build-external-search-url-tool-spec.md.

import { coerceJsonArg } from "../utils/coerce-json-arg.js";
import { isFsBudgetExhausted } from "../utils/fs-budget.js";
import { getPlaceReps, searchPlace, type PlaceRep, type SearchPlaceResult } from "../utils/place-api.js";
import { modernRep } from "../utils/place-resolver.js";
import { isFourDigitYear, isHttpUrl, isNonNegativeInteger } from "../utils/search-helpers.js";

export type ExternalSearchSite =
  | "ancestry"
  | "myheritage"
  | "findmypast"
  | "findagrave"
  | "newspapers"
  | "chronicling_america"
  | "digital_newspaper_archive"
  | "archives_gov"
  | "archive_org"
  | "billiongraves"
  | "digitalarkivet"
  | "antenati"
  | "library_archives_canada"
  | "american_ancestors"
  | "italian_genealogy"
  | "archion"
  | "matricula"
  | "openarch"
  | "blm_glo"
  | "geneteka"
  | "last_seen";

export interface BuildExternalSearchUrlAttributes {
  givenName?: string;
  surname?: string;
  birthYear?: number;
  birthPlace?: string;
  deathYear?: number;
  deathPlace?: string;
  marriageYear?: number;
  marriagePlace?: string;
  residenceYear?: number;
  residencePlace?: string;
  fatherGivenName?: string;
  fatherSurname?: string;
  motherGivenName?: string;
  motherSurname?: string;
  spouseGivenName?: string;
  spouseSurname?: string;
  // FindMyPast-only tuning knobs; each applies only when its slot (birthYear /
  // a place) is set.
  birthYearOffset?: number;
  placeProximityMiles?: number;
  eventYear?: number;
  // Free-text terms appended alongside the name on the sites whose search is a
  // single free-text field (see the `keywords` schema description). A caller
  // wanting an exact phrase includes its own quote marks.
  keywords?: string;
  // Newspapers.com's generic date/place slots. `searchYear` is a plain year
  // ("1892") or a hyphenated range ("1880-1905") — templated, not parsed.
  searchYear?: string;
  searchPlace?: string;
  // Chronicling America's date window and state.
  searchStartYear?: number;
  searchEndYear?: number;
  usState?: string;
}

export interface BuildExternalSearchUrlInput {
  site: string;
  baseUrl?: string;
  // Locale variant of a site with more than one country-specific domain — only
  // "ancestry" and "findmypast" have one (ancestry.co.uk, findmypast.co.uk).
  // Noted and ignored for any other site; ignored silently when `baseUrl` is
  // supplied, since a curated link already names its own host.
  locale?: "us" | "uk";
  attributes: BuildExternalSearchUrlAttributes;
}

// Sourced from the tool, not left to the model's memory of a prose table
// (spec §3.1: an alpha tester was told FindAGrave, which is free, needs a
// subscription).
export type AccessClassification = "free" | "free_bot_protected" | "subscription";

export type BuildExternalSearchUrlResult =
  | {
      ok: true;
      url: string;
      handoffLine: string;
      summaryStart: string;
      notes: string[];
      access: AccessClassification;
    }
  | { ok: false; reason: "unsupported_site"; errors: string[]; supportedSites: string[] }
  | { ok: false; reason: "base_url_required"; errors: string[] }
  | { ok: false; reason: "invalid_base_url"; errors: string[] }
  | { ok: false; reason: "outside_coverage"; errors: string[] }
  | { ok: false; reason: "place_unresolved"; errors: string[] }
  | { ok: false; reason: "no_attributes"; errors: string[] };

// The MCP tool's input and answer: the pure build. It reads and writes no
// project state (#4961): no in-flight log entry, no place or plan-item checks.
export type BuildExternalSearchUrlToolInput = BuildExternalSearchUrlInput;
export type BuildExternalSearchUrlToolResult = BuildExternalSearchUrlResult;

// ─── Value validators (spec §3.7) ────────────────────────────────────────────
//
// Each returns the templated string for a valid value and `undefined` for an
// absent or invalid one; `attributeNotes` below tells those two cases apart.

// Calendar years share `isFourDigitYear`'s [1000, 9999] with the FamilySearch
// search tools — one rule rather than two that drift; a year below 1000 is
// rejected with a note.
function numYear(n: unknown): string | undefined {
  return typeof n === "number" && isFourDigitYear(n) ? String(n) : undefined;
}

// FindMyPast's tuning knobs are a give-or-take count and a radius in miles —
// never years, never negative.
const SMALL_NUMBER_MAX = 1000;
function numSmall(n: unknown): string | undefined {
  return isNonNegativeInteger(n, SMALL_NUMBER_MAX) ? String(n) : undefined;
}

// `null`, `""` and whitespace-only are absent; a present value is returned
// trimmed, so padding never reaches the URL as an encoded `+`.
function str(s: unknown): string | undefined {
  if (typeof s !== "string") return undefined;
  const trimmed = s.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// Newspapers.com's `dr_year`: a plain year or a hyphenated range, nothing
// else — `dr_year=banana` used to ship because the field is string-typed. An
// inverted range is rejected too, for the same reason `chroniclingAmericaWindow`
// rejects one: it returns nothing, and a nil from it reads as evidence.
function yearOrRange(s: unknown): string | undefined {
  const t = str(s);
  if (t === undefined || !/^\d{4}(-\d{4})?$/.test(t)) return undefined;
  const [from, to] = t.split("-");
  // Each half goes through the SAME bound the numeric year fields use, rather
  // than resting on `\d{4}` alone: the pattern admits 0000-0999, so `dr_year`
  // took years that `birthYear` rejects. `numYear`'s own comment says "one
  // rule rather than two that drift" and this is the one that drifted
  // (review round 5).
  if (!isFourDigitYear(Number(from))) return undefined;
  if (to !== undefined && !isFourDigitYear(Number(to))) return undefined;
  return to !== undefined && Number(from) > Number(to) ? undefined : t;
}

// Joins the present parts; absent parts drop out. A `" "` separator is what
// the free-text fields want — `toQueryString` encodes it as `+` (spec §3.6).
function joinPresent(sep: string, ...parts: unknown[]): string | undefined {
  const present = parts.map(str).filter((p): p is string => p !== undefined);
  return present.length > 0 ? present.join(sep) : undefined;
}

// Ancestry's paired slots are positional (`given_surname`, `year_place`): an
// absent half keeps its underscore so the present half stays in its own slot —
// `name=_Flynn` is a surname-only search, `name=Flynn` a given-name one.
function positional(left: unknown, right: unknown): string | undefined {
  const l = str(left);
  const r = str(right);
  if (l === undefined && r === undefined) return undefined;
  return `${l ?? ""}_${r ?? ""}`;
}

// ─── Chronicling America's date window and state facet ───────────────────────

// The bare `location_state=<state>` parameter does not filter: two live
// measurements (2026-09-15) left the hit count identical with and without it
// (401,243 and 2,101), while the facet form `fa=location_state:pennsylvania`
// filtered (8,045 and 16) and is the form loc.gov's own `search.facet_limits`
// names. The facet value is the full lowercase state name — a postal
// abbreviation (`ny`) measures 0 — so one is expanded here. Multi-word names
// are verified against the facet: `fa=location_state:new+york` returned 26,358
// and 8,370 on two independent passes (2026-09-15), each well below the same
// query's unfacetted count, so the form-encoded space binds (spec §9).
// `Object.create(null)`, not a plain literal: a plain object inherits
// `constructor`, `toString` and friends, so `usState: "constructor"` looked up
// a function and shipped `location_state:function Object() { [native code] }`.
const US_STATE_NAMES: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
  al: "alabama", ak: "alaska", az: "arizona", ar: "arkansas", ca: "california",
  co: "colorado", ct: "connecticut", de: "delaware", fl: "florida", ga: "georgia",
  hi: "hawaii", id: "idaho", il: "illinois", in: "indiana", ia: "iowa", ks: "kansas",
  ky: "kentucky", la: "louisiana", me: "maine", md: "maryland", ma: "massachusetts",
  mi: "michigan", mn: "minnesota", ms: "mississippi", mo: "missouri", mt: "montana",
  ne: "nebraska", nv: "nevada", nh: "new hampshire", nj: "new jersey", nm: "new mexico",
  ny: "new york", nc: "north carolina", nd: "north dakota", oh: "ohio", ok: "oklahoma",
  or: "oregon", pa: "pennsylvania", ri: "rhode island", sc: "south carolina",
  sd: "south dakota", tn: "tennessee", tx: "texas", ut: "utah", vt: "vermont",
  va: "virginia", wa: "washington", wv: "west virginia", wi: "wisconsin", wy: "wyoming",
  dc: "district of columbia",
});

const US_STATE_FULL_NAMES = new Set(Object.values(US_STATE_NAMES));

// Accepts a state name, a postal abbreviation, or a full place string — every
// place in `research.json` is comma-qualified ("Schuylkill, Pennsylvania,
// United States"), and passing one straight through shipped
// `location_state:pennsylvania%2C+united+states`, a facet that matches nothing.
//
// Segments are tried RIGHT-TO-LEFT, because a place string runs narrow to
// broad and a finer unit can share a state's name: "Indiana, Pennsylvania,
// United States" is a borough in Pennsylvania, and "Washington, District of
// Columbia" is a city in DC — left-to-right scanning scoped both to the wrong
// state, silently. A value with no recognized state in it yields no facet and
// a note, rather than a URL whose zero hits read as evidence of absence.
function usStateFacet(v: unknown): string | undefined {
  const raw = str(v);
  if (raw === undefined) return undefined;
  for (const segment of raw.split(",").reverse()) {
    const s = segment.trim().toLowerCase();
    if (s.length === 0) continue;
    // A punctuated abbreviation is the same token as its bare form. Without
    // this, "Washington, D.C." missed on `d.c.`, fell through to the broader
    // segment, and scoped to Washington STATE — the exact silent mis-scoping
    // the right-to-left order above exists to prevent, reintroduced by a full
    // stop. `spaced` keeps multi-word full names intact ("district of
    // columbia"); `compact` closes up abbreviations written "D. C.".
    //
    // Residual, knowingly accepted: a dotted CITY initialism that collides with
    // a state's postal code now resolves to the state — "L.A." yields
    // `louisiana`. That matches what bare "LA" has always done, so it extends an
    // existing ambiguity to a second spelling rather than creating one, and the
    // trade is heavily favourable: without this, every "City, Xx." form whose
    // city shares a state name mis-scoped silently ("Washington, Pa." resolved
    // to Washington STATE). A comma-qualified place — the shape `place_search`
    // returns — is unaffected either way.
    const spaced = s.replace(/\./g, "").replace(/\s+/g, " ").trim();
    const compact = s.replace(/[.\s]/g, "");
    const expanded = US_STATE_NAMES[s] ?? US_STATE_NAMES[spaced] ?? US_STATE_NAMES[compact];
    if (expanded !== undefined) return expanded;
    if (US_STATE_FULL_NAMES.has(s)) return s;
    if (US_STATE_FULL_NAMES.has(spaced)) return spaced;
  }
  return undefined;
}

// ─── Newspapers.com place and date decomposition (spec §11.2) ────────────────

// Reverse of US_STATE_NAMES. Newspapers.com scopes by `region=us-<postal>`,
// measured as `region=us-pa` for Pennsylvania.
const US_STATE_CODES: Record<string, string> = Object.entries(US_STATE_NAMES).reduce(
  (acc, [code, name]) => {
    acc[name] = code;
    return acc;
  },
  Object.create(null) as Record<string, string>,
);

// Reuses `usStateFacet`'s right-to-left segment scan, so the same
// "Indiana, Pennsylvania" mis-scoping it guards against is guarded here.
function newspapersRegion(v: unknown): string | undefined {
  const code = usStateCode(v);
  return code === undefined ? undefined : `us-${code}`;
}

// The bare county name — measured `county=Schuylkill`, not "Schuylkill County".
// A place string runs narrow to broad ("Schuylkill, Pennsylvania, United
// States"), so the county is the segment immediately BEFORE the one that
// resolved to a state. Emitted only when a region was too: a county without its
// state is ambiguous across the 31 states that have a Washington County.
function newspapersCounty(v: unknown): string | undefined {
  const raw = str(v);
  if (raw === undefined) return undefined;
  const segments = raw.split(",").map((s) => s.trim());
  for (let i = segments.length - 1; i >= 1; i--) {
    if (usStateFacet(segments[i]) === undefined) continue;
    const candidate = segments[i - 1].replace(/\s*\bcounty\b\s*/i, " ").trim();
    return candidate.length > 0 ? candidate : undefined;
  }
  return undefined;
}

// `searchYear` is one attribute; the site takes two parameters. A range splits;
// a single year sets both ends to it — the range form is what was measured
// (`date-start=1880&date-end=1905`), the single-year collapse is not, but it is
// the same shape with from === to and cannot widen the search.
function newspapersYearWindow(v: unknown): { start: string; end: string } | undefined {
  const t = yearOrRange(v);
  if (t === undefined) return undefined;
  const [from, to] = t.split("-");
  return { start: from, end: to ?? from };
}

// The Library of Congress page corpus; a window entirely outside it cannot
// return a page, and a URL for it would log a nil as evidence of absence.
const CHRONICLING_AMERICA_COVERAGE = { first: 1798, last: 1963 } as const;

interface YearWindow {
  start?: number;
  end?: number;
  dates?: string;
  halfWindow: boolean;
  inverted: boolean;
}

// Both ends must be valid years, and ordered, for `dates=YYYY/YYYY` to apply.
// `{ searchStartYear: null, searchEndYear: 1910 }` and `{ 1880, 99999 }` both
// look two-ended to a presence check yet template no window at all.
function chroniclingAmericaWindow(a: BuildExternalSearchUrlAttributes): YearWindow {
  const start = numYear(a.searchStartYear);
  const end = numYear(a.searchEndYear);
  const halfWindow = (start !== undefined) !== (end !== undefined);
  if (start === undefined || end === undefined) return { halfWindow, inverted: false };
  const s = Number(start);
  const e = Number(end);
  if (s > e) return { halfWindow: false, inverted: true };
  return { start: s, end: e, dates: `${start}/${end}`, halfWindow: false, inverted: false };
}

// ─── BLM General Land Office (spec §10, #4402) ───────────────────────────────

// The 30 public-land states, as `US_STATE_CODES` values (lowercase). Every
// other state — the 13 original states, TX, KY, TN, VT, ME, WV, HI — and DC
// granted its own land, so BLM GLO holds no patent there and a search could
// only log a nil as evidence of absence.
const BLM_PUBLIC_LAND_STATES: ReadonlySet<string> = new Set([
  "al", "ak", "az", "ar", "ca", "co", "fl", "id", "il", "in", "ia", "ks", "la", "mi", "mn",
  "ms", "mo", "mt", "ne", "nv", "nm", "nd", "oh", "ok", "or", "sd", "ut", "wa", "wi", "wy",
]);

// Lowercase postal code for a state name, code or comma-qualified place, via
// `usStateFacet`'s right-to-left scan. Shared by blm_glo and newspapersRegion.
function usStateCode(v: unknown): string | undefined {
  const full = usStateFacet(v);
  return full === undefined ? undefined : US_STATE_CODES[full];
}

// ─── OpenArch's one-event slot ───────────────────────────────────────────────

// OpenArch (openarchieven.nl): `name` is the ONLY parameter this tool sends.
// The year is not its own parameter — a trailing "YYYY-YYYY" inside `name` is
// parsed as a period filter, echoed back as "from the period 1827-1827"
// (measured 2026-10-22; a single year passes as both ends, the same collapse
// digitalarkivet's range fields use). The site's `eventtype` and `eventplace`
// URL filters are deliberately NOT sent — both hide records that exist, and a
// zero from them reads as evidence of absence (all measured 2026-10-22):
//   - `eventtype` matches record-level type values, which church-book (DTB)
//     records carry differently per archive ("Doop" vs "DTB Dopen"): a 1800
//     Rijnsburg baptism returns 2 rows without `eventtype=Geboorte` and none
//     with it, and post-1811 baptisms often have no civil-birth row at all.
//   - `eventplace` matches the place as each record spells it: the full
//     comma-qualified FamilySearch form returns nothing, and no transform is
//     safe (The Hague vs 's-Gravenhage, Katwijk aan Zee vs Katwijk).
// The user applies both as facets on the results page instead — `siteNotes`
// says so on every call that supplied an event. One event is still chosen,
// because its year scopes the period. Marriage first: Dutch civil marriage
// acts carry the most identifying detail, and a marriage hunt is the search
// that motivated the site. The losing events' attributes are reported by
// `siteNotes`, not silently dropped.
interface ChosenEvent {
  key: "marriage" | "birth" | "death";
  year?: string;
  place?: string;
}

function chosenEvent(a: BuildExternalSearchUrlAttributes): ChosenEvent | undefined {
  const candidates: ChosenEvent[] = [
    { key: "marriage", year: numYear(a.marriageYear), place: str(a.marriagePlace) },
    { key: "birth", year: numYear(a.birthYear), place: str(a.birthPlace) },
    { key: "death", year: numYear(a.deathYear), place: str(a.deathPlace) },
  ];
  return candidates.find((c) => c.year !== undefined || c.place !== undefined);
}

// ─── Geneteka's province code (spec §10.2) ───────────────────────────────────

// Geneteka (geneteka.genealodzy.pl) searches one province at a time, chosen by
// the `w` code from its own search form. Measured 2026-12-10: no `w`, or a
// wrong one, returns 0 rows for a search that has hits, so a URL is built only
// when the province is certain. The rule is anchored: the place must END
// "<province>, Poland" — the shape of FamilySearch's current (+1999) standard
// places — or end with Ukraine, Belarus or Lithuania. A free scan of every
// segment would read "Breslau, Silesia, Prussia" as the Polish province of
// Silesia (12sl) when Wrocław is in Lower Silesia (01ds): historical province
// names are reused by current ones. Matching is whole-segment equality, so
// "Pomerania", "West Pomerania" and "Kuyavia-Pomerania" never collide.
const GENETEKA_PROVINCE_ALIASES: Record<string, string[]> = {
  "01ds": ["lower silesia", "lower silesian", "dolnoslaskie"],
  "02kp": ["kuyavia-pomerania", "kuyavian-pomeranian", "kujawsko-pomorskie"],
  "03lb": ["lublin", "lubelskie"],
  "04ls": ["lubusz", "lubuskie"],
  "05ld": ["lodz", "lodzkie"],
  "06mp": ["lesser poland", "malopolska", "malopolskie"],
  "07mz": ["masovia", "masovian", "mazovia", "mazowieckie"],
  "08op": ["opole", "opolskie"],
  "09pk": ["podkarpackie", "subcarpathia", "subcarpathian"],
  "10pl": ["podlaskie", "podlasie"],
  "11pm": ["pomerania", "pomeranian", "pomorskie"],
  "12sl": ["silesia", "silesian", "slaskie"],
  "13sk": ["swietokrzyskie", "holy cross"],
  "14wm": ["warmia-masuria", "warmian-masurian", "warminsko-mazurskie"],
  "15wp": ["greater poland", "wielkopolska", "wielkopolskie"],
  "16zp": ["west pomerania", "west pomeranian", "zachodniopomorskie"],
};
const GENETEKA_COUNTRY_CODES: Record<string, string> = {
  ukraine: "21uk",
  ukraina: "21uk",
  belarus: "22br",
  bialorus: "22br",
  lithuania: "23lt",
  litwa: "23lt",
};
// Warsaw's parishes are their own code on the site, apart from Masovia.
const GENETEKA_WARSAW = new Set(["warszawa", "warsaw"]);

// Lower case, diacritics off (ł has no decomposition, so it is mapped by hand),
// and the generic words a province name may carry dropped.
function genetekaNormalize(segment: string): string {
  return segment
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ł/gi, "l")
    .toLowerCase()
    .replace(/\b(voivodeship|wojewodztwo|province)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const GENETEKA_PLACE_RULE =
  "geneteka searches one province at a time and needs the event place as a FamilySearch standard place ending " +
  "\"<province>, Poland\" (from place_search, e.g. \"<town>, <county>, Podkarpackie, Poland\"), or ending Ukraine, " +
  "Belarus or Lithuania; a Galician, Prussian or Russian Empire form, or a place with no province, names none — " +
  "look up the place's current standard place and pass that";

function genetekaSegments(place: string): string[] {
  return place.split(",").map(genetekaNormalize).filter((s) => s.length > 0);
}

// The text gate, before any lookup: a place ending Ukraine, Belarus or
// Lithuania is that country's code; one ending "<something>, Poland" is
// Polish and is looked up (genetekaVerdict); anything else names no province.
function genetekaGate(place: string | undefined): { country: string } | "poland" | undefined {
  if (place === undefined) return undefined;
  const segments = genetekaSegments(place);
  const last = segments[segments.length - 1];
  if (last === undefined) return undefined;
  if (GENETEKA_COUNTRY_CODES[last] !== undefined) return { country: GENETEKA_COUNTRY_CODES[last] };
  if ((last === "poland" || last === "polska") && segments.length >= 2) return "poland";
  return undefined;
}

// The province named by a Polish place's text: the segment before "Poland".
// Right only for a current form, which is why genetekaVerdict decides when to
// trust it.
function genetekaTextProvince(place: string): string | undefined {
  const segments = genetekaSegments(place);
  const province = segments[segments.length - 2];
  if (province === undefined) return undefined;
  const code = Object.keys(GENETEKA_PROVINCE_ALIASES).find((c) => GENETEKA_PROVINCE_ALIASES[c].includes(province));
  if (code === "07mz" && GENETEKA_WARSAW.has(segments[0])) return "71wa";
  return code;
}

// What FamilySearch's place search says about a Polish place's text (spec
// §10.2): `current`, every place that matches it exactly is a current place;
// `historical`, at least one matching place is an older form, with each
// matching place's name today (the text itself for a current one, null for one
// with no current form); `no_match`, nothing matches exactly, so the text is no
// FamilySearch form, old or current; `fault`, the lookup failed.
export type GenetekaPlaceLookup =
  | { kind: "current" }
  | { kind: "historical"; currentNames: Array<string | null> }
  | { kind: "no_match" }
  | { kind: "fault" };

// Keyed by the place text exactly as the attribute carries it, trimmed.
export type GenetekaLookups = ReadonlyMap<string, GenetekaPlaceLookup>;

// A place's code read from its text: a Ukrainian, Belarusian or Lithuanian
// place is that country's code, a Polish one its province, anything else none.
// Used on a place's name today, which may lie outside Poland (Lwów → Lviv).
function genetekaTextCode(place: string): string | undefined {
  const gate = genetekaGate(place);
  if (gate === undefined) return undefined;
  return gate === "poland" ? genetekaTextProvince(place) : gate.country;
}

// "Toruń, Pomerania, Poland" is a 1918–1945 form whose Pomerania is not
// today's: Toruń is in Kuyavia-Pomerania (02kp). The text cannot tell the two
// apart, so a Polish place's province is read from its text only when the
// place search says every place matching it is current, or that no
// FamilySearch place matches it; an older form is read from the places it
// means today, and they must all agree. A place not looked up names no
// province: no path trusts the text unchecked.
//
// `stop`: the place was looked up and its province is unknown (a failed
// lookup, or places that disagree). The call refuses rather than take another
// event's place, which may lie in another province.
type GenetekaVerdict = { code: string } | { stop: true } | undefined;

function genetekaVerdict(place: string | undefined, lookups: GenetekaLookups | undefined): GenetekaVerdict {
  const gate = genetekaGate(place);
  if (gate === undefined || place === undefined) return undefined;
  if (gate !== "poland") return { code: gate.country };
  const lookup = lookups?.get(place);
  if (lookup === undefined) return undefined;
  if (lookup.kind === "fault") return { stop: true };
  if (lookup.kind === "current" || lookup.kind === "no_match") {
    const code = genetekaTextProvince(place);
    return code === undefined ? undefined : { code };
  }
  const codes = lookup.currentNames.map((name) => (name === null ? undefined : genetekaTextCode(name)));
  const first = codes[0];
  return first !== undefined && codes.every((c) => c === first) ? { code: first } : { stop: true };
}

// Why a Polish place named no province, for the refusal: one line per place.
function genetekaLookupError(place: string, lookups: GenetekaLookups | undefined): string {
  const lookup = lookups?.get(place);
  if (lookup?.kind === "fault") {
    return `could not look "${place}" up in FamilySearch's place list to find its province — try again`;
  }
  if (lookup?.kind === "historical") {
    const now = lookup.currentNames.filter((n): n is string => n !== null);
    return (
      `"${place}" is an older FamilySearch form, and the places it can mean ` +
      (now.length > 0 ? `lie today in ${[...new Set(now)].map((n) => `"${n}"`).join(", ")}` : "have no current form") +
      ", which name no one geneteka province — pass the event town's current standard place from place_search"
    );
  }
  return `"${place}" names no province geneteka knows`;
}

const GENETEKA_EVENT_LETTER: Record<ChosenEvent["key"], string> = { birth: "B", marriage: "S", death: "D" };

// The years on either side of the event year the search covers: a year worked
// out from an age is often one or two off the act itself.
const GENETEKA_YEAR_SLACK = 2;

// Every place the call carries, chosen event first, then marriage, birth,
// death; the first that resolves sets the province.
function genetekaPlaces(
  a: BuildExternalSearchUrlAttributes,
): Array<[keyof BuildExternalSearchUrlAttributes, string | undefined]> {
  const event = chosenEvent(a);
  const all: Array<[keyof BuildExternalSearchUrlAttributes, string | undefined]> = [
    ["marriagePlace", str(a.marriagePlace)],
    ["birthPlace", str(a.birthPlace)],
    ["deathPlace", str(a.deathPlace)],
  ];
  const own = event === undefined ? undefined : `${event.key}Place`;
  return [...all.filter(([k]) => k === own), ...all.filter(([k]) => k !== own)];
}

// The first place, chosen event first, that names a province. A place whose
// lookup ends in `stop` ends the search with none: the call refuses.
function genetekaResolvedPlace(
  a: BuildExternalSearchUrlAttributes,
  lookups: GenetekaLookups | undefined,
): { key: keyof BuildExternalSearchUrlAttributes; code: string } | undefined {
  for (const [key, place] of genetekaPlaces(a)) {
    const verdict = genetekaVerdict(place, lookups);
    if (verdict === undefined) continue;
    if ("stop" in verdict) return undefined;
    return { key, code: verdict.code };
  }
  return undefined;
}

// The place search for one Polish place (spec §10.2). An exact match is a
// result whose full name equals the text once both are folded the way the
// province match folds them (no diacritics, any case, "Polska" read as
// "Poland"). Every distinct place that matches counts: one whose matching name
// is current stands for the text itself, and an older one is followed to its
// name today. Throws only the FS budget refusal.
const GENETEKA_PLACE_SEARCH_COUNT = 50;
const genetekaFold = (s: string) =>
  genetekaSegments(s)
    .map((seg) => (seg === "polska" ? "poland" : seg))
    .join(",");

export async function lookupGenetekaPlace(place: string): Promise<GenetekaPlaceLookup> {
  let results: SearchPlaceResult[];
  try {
    results = await searchPlace(place, { count: GENETEKA_PLACE_SEARCH_COUNT });
  } catch (err) {
    if (isFsBudgetExhausted(err)) throw err;
    return { kind: "fault" };
  }
  const key = genetekaFold(place);
  const exact = results.filter((r) => genetekaFold(r.fullName) === key);
  if (exact.length === 0) return { kind: "no_match" };
  // One group per place; a match with no placeId is a place of its own.
  const groups = new Map<string, SearchPlaceResult[]>();
  exact.forEach((r, i) => {
    const id = r.placeId ?? `#${i}`;
    groups.set(id, [...(groups.get(id) ?? []), r]);
  });
  const currentNames: Array<string | null> = [];
  let historical = false;
  for (const [id, matches] of groups) {
    if (modernRep(matches) !== undefined) {
      currentNames.push(place);
      continue;
    }
    historical = true;
    if (id.startsWith("#")) {
      currentNames.push(null);
      continue;
    }
    let reps: PlaceRep[];
    try {
      reps = await getPlaceReps(id);
    } catch (err) {
      if (isFsBudgetExhausted(err)) throw err;
      return { kind: "fault" };
    }
    currentNames.push(modernRep(reps)?.fullName ?? null);
  }
  return historical ? { kind: "historical", currentNames } : { kind: "current" };
}

// The lookups a geneteka call needs: its Polish places, chosen event first,
// stopping at the first that settles the province (a code, or a stop).
async function genetekaLookups(a: BuildExternalSearchUrlAttributes): Promise<GenetekaLookups> {
  const lookups = new Map<string, GenetekaPlaceLookup>();
  for (const [, place] of genetekaPlaces(a)) {
    if (place === undefined || lookups.has(place)) continue;
    const gate = genetekaGate(place);
    if (gate === undefined) continue;
    if (gate !== "poland") break;
    lookups.set(place, await lookupGenetekaPlace(place));
    if (genetekaVerdict(place, lookups) !== undefined) break;
  }
  return lookups;
}

// A hyphen inside a name part is the site's EXCLUDE operator:
// "Johanna-Willemina" excludes Willemina (measured 2026-10-22 — 542 unrelated
// rows, against the 1 right baptism when sent with a space). Hyphens become
// spaces here; the period's own hyphen is composed in the case arm and never
// passes through.
function openarchNamePart(v: unknown): string | undefined {
  const s = str(v);
  if (s === undefined) return undefined;
  const cleaned = s.replace(/-/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

// ─── Per-site parameter tables (spec §4) ─────────────────────────────────────

// Each case is a straight port of the site-wide template it replaces. Every
// attribute a case uses is read unconditionally into a local first:
// RECOGNIZED_KEYS below is derived by running these cases against a recording
// proxy, so a read hidden behind a short-circuit would drop that attribute
// from the site's recognized set.
function siteWideParams(
  site: ExternalSearchSite,
  a: BuildExternalSearchUrlAttributes,
  lookups?: GenetekaLookups,
): Record<string, string | undefined> {
  switch (site) {
    case "ancestry":
      return {
        name: positional(a.givenName, a.surname),
        birth: numYear(a.birthYear),
        birthplace: str(a.birthPlace),
        death: numYear(a.deathYear),
        deathplace: str(a.deathPlace),
        marriage: numYear(a.marriageYear),
        residence: positional(numYear(a.residenceYear), a.residencePlace),
        father: positional(a.fatherGivenName, a.fatherSurname),
        mother: positional(a.motherGivenName, a.motherSurname),
        spouse: positional(a.spouseGivenName, a.spouseSurname),
      };
    case "myheritage": {
      // Measured 2026-09-24/25 (spec §11.1). The twelve flat parameters this
      // tool used to emit appear NOWHERE in the site's vocabulary — that URL
      // rendered an unfilled search form, never a search. The live site
      // serializes FORM STATE: a composite `qname`, and events in positional
      // slots whose names encode insertion order.
      //
      // Only one event ships, in slot `qevents-event1` — the one slot name
      // seen in both captures. The second slot is `qevents-any/1event_1`,
      // whose `/` `encodeURIComponent` would emit as `%2F`; whether the site
      // accepts that was never measured, so it is not emitted. A year and a
      // place are always separate entries on this site (the year under its own
      // `et.<type>`, the place under `et.any`), so a year displaces a place
      // rather than joining it.
      //
      // Not emitted at all, and reported unused: `marriageYear` (`et.marriage`
      // was never loaded) and the four parent fields, whose `qrelatives-*` form
      // needs a pointer into a second parameter and whose only-one-parent
      // branch was never measured. Guessing either is what produced this bug.
      const given = str(a.givenName);
      const surname = str(a.surname);
      const nameParts = [
        ...(given !== undefined ? [`fn.${given}`, "fnmo.1"] : []),
        ...(surname !== undefined ? [`ln.${surname}`, "lnmsrs.false"] : []),
      ];
      const birth = numYear(a.birthYear);
      const death = numYear(a.deathYear);
      const place = str(a.birthPlace) ?? str(a.deathPlace) ?? str(a.marriagePlace);
      const event =
        birth !== undefined
          ? `Event et.birth ey.${birth}`
          : death !== undefined
            ? `Event et.death ey.${death}`
            : place !== undefined
              ? `Event et.any ep.${place} epmo.similar`
              : undefined;
      return {
        qname: nameParts.length > 0 ? `Name ${nameParts.join(" ")}` : undefined,
        "qevents-event1": event,
        qevents: event !== undefined ? "List" : undefined,
      };
    }
    case "findmypast": {
      const yearOfBirth = numYear(a.birthYear);
      const offset = numSmall(a.birthYearOffset);
      // `keywordsplace` is the site's one generic place field: birth first,
      // then whichever event place the search carries, so a marriage or death
      // search scoped by `eventYear` can still name its place.
      const birthPlace = str(a.birthPlace);
      const marriagePlace = str(a.marriagePlace);
      const deathPlace = str(a.deathPlace);
      const residencePlace = str(a.residencePlace);
      const place = birthPlace ?? marriagePlace ?? deathPlace ?? residencePlace;
      const proximity = numSmall(a.placeProximityMiles);
      return {
        firstname: str(a.givenName),
        lastname: str(a.surname),
        yearofbirth: yearOfBirth,
        // A knob without its slot does nothing on the site and must not count
        // as a search term.
        yearofbirth_offset: yearOfBirth !== undefined ? offset : undefined,
        keywordsplace: place,
        keywordsplace_proximity: place !== undefined ? proximity : undefined,
        eventyear: numYear(a.eventYear),
        fatherfirstname: str(a.fatherGivenName),
        motherfirstname: str(a.motherGivenName),
      };
    }
    case "findagrave":
      // No place parameter: the visible `location` box keys off a hidden
      // `locationId` the client resolves from a dropdown, not the text —
      // four different `location=` values returned byte-identical results.
      return {
        firstname: str(a.givenName),
        lastname: str(a.surname),
        birthyear: numYear(a.birthYear),
        deathyear: numYear(a.deathYear),
      };
    case "newspapers": {
      // Measured 2026-09-24 (spec §11.2). `dr_year` and `dr_place` were
      // discarded by the live site, which returned the term search unscoped —
      // 391,309 hits for a search that returns 132 once its year and county
      // really apply. The site takes a date as TWO parameters and a place as a
      // region/county pair, on `/search/results/`.
      const window = newspapersYearWindow(a.searchYear);
      return {
        keyword: joinPresent(" ", a.givenName, a.surname, a.keywords),
        "date-start": window?.start,
        "date-end": window?.end,
        region: newspapersRegion(a.searchPlace),
        county: newspapersCounty(a.searchPlace),
      };
    }
    case "chronicling_america": {
      const window = chroniclingAmericaWindow(a);
      const state = usStateFacet(a.usState);
      return {
        // `q` filters; `qs` is dead on the live site (a nonsense value returns
        // the whole corpus). `dates=YYYY/YYYY` replaced the dead
        // start_date/end_date pair, and `fa=location_state:<name>` the dead
        // bare `location_state=` parameter. Spec §9 has each measurement.
        q: joinPresent(" ", a.givenName, a.surname, a.keywords),
        dates: window.dates,
        fa: state !== undefined ? `location_state:${state}` : undefined,
      };
    }
    case "last_seen":
      // Omeka's simple search reads `search` only; `q` returns the unfiltered
      // list (spec §10.3). No year or place parameter is known to bind.
      return { search: joinPresent(" ", a.givenName, a.surname, a.keywords) };
    case "digital_newspaper_archive":
      // No fixed URL (SITE_BASE_URL is null, so `baseUrl` is required). Only
      // `q` is appended: an invented facet or date parameter is silently
      // ignored or errors the page on these archives.
      return { q: joinPresent(" ", a.givenName, a.surname, a.keywords) };
    case "archives_gov":
      // `personOrOrg` (with the fixed `dataSource=authority`) is the catalog's
      // person-name field; `q` is free text only. From the catalog's own live
      // JS field registry (spec live-check section).
      //
      // No place parameter — `geographicReference` was REMOVED by live
      // verification (review round 5, 2026-09-15), the same way findagrave's
      // `location` was: it does not narrow the search, it empties it. Measured
      // against the catalog's own backend, `personOrOrg=Flynn` returns 43 under
      // `description` and 19 under the shipped `authority`, and ADDING
      // `geographicReference=Pennsylvania` returns 0 in BOTH. Alone the field
      // does filter under `description` (164,604, nonsense 0) but is dead under
      // `authority` (0 for a real value). A place therefore cost the researcher
      // the whole result set, and the nil read as evidence of absence. Spec §4
      // and §9 carry the measurement.
      return {
        personOrOrg: joinPresent(" ", a.givenName, a.surname),
        q: str(a.keywords),
      };
    case "archive_org":
      // Dublin-Core metadata, no vital-records fields; `query` is the one
      // real parameter and a name is only a free-text term here.
      return {
        query: joinPresent(" ", a.givenName, a.surname, a.keywords),
      };
    case "billiongraves":
      return {
        GivenNames: str(a.givenName),
        FamilyName: str(a.surname),
        EventBirthYear: numYear(a.birthYear),
        EventDeathYear: numYear(a.deathYear),
      };
    case "digitalarkivet":
      // A single known birth year is passed as both ends of the range field;
      // `domicile` is the site's own name for a residence place.
      return {
        firstname: str(a.givenName),
        lastname: str(a.surname),
        birth_year_from: numYear(a.birthYear),
        birth_year_to: numYear(a.birthYear),
        birth_place: str(a.birthPlace),
        domicile: str(a.residencePlace),
      };
    case "antenati": {
      // One year and one place field for whichever act matched (the site
      // indexes acts, not persons); birth is preferred when both are known.
      const birthYear = numYear(a.birthYear);
      const deathYear = numYear(a.deathYear);
      const birthPlace = str(a.birthPlace);
      const deathPlace = str(a.deathPlace);
      return {
        nome: str(a.givenName),
        cognome: str(a.surname),
        anno: birthYear ?? deathYear,
        localita: birthPlace ?? deathPlace,
      };
    }
    case "library_archives_canada":
      // ProvinceCode/GenderCode/MaritalStatusCode are coded <select> values
      // this tool has no verified mapping for, so they are deliberately not
      // templated; the two fixed params select the census/genealogy dataset.
      return {
        FirstName: str(a.givenName),
        LastName: str(a.surname),
        YearOfBirth: numYear(a.birthYear),
      };
    case "american_ancestors": {
      // `Name.First`/`Name.Last` do not bind on this site (confirmed by GET
      // round-trip); `Keywords` is the one free-text field that does, so the
      // name travels through it. A single year is both ends of the range.
      const birthPlace = str(a.birthPlace);
      const deathPlace = str(a.deathPlace);
      return {
        Keywords: joinPresent(" ", a.givenName, a.surname, a.keywords),
        Location: birthPlace ?? deathPlace,
        FromYear: numYear(a.birthYear),
        ToYear: numYear(a.birthYear),
      };
    }
    case "italian_genealogy":
      // A phpBB forum: `keywords` is the only field.
      return {
        keywords: joinPresent(" ", a.givenName, a.surname, a.keywords),
      };
    case "openarch": {
      // Given name, surname and the chosen event's "YYYY-YYYY" period,
      // space-joined into the one `name` field (hyphens in the name parts
      // become spaces — the site's exclude operator; `openarchNamePart`).
      // `eventtype`/`eventplace` are deliberately absent: `chosenEvent`.
      // Every read, including `chosenEvent`, stays ABOVE the no-name
      // return — RECOGNIZED_KEYS records these reads, and a read only behind
      // the return would report the event year "supplied but ignored". With
      // no name part nothing is emitted at all: a bare "1827-1827" is not a
      // person search, and returning {} lets the `no_attributes` gate refuse
      // with the note `siteNotes` adds.
      const givenName = openarchNamePart(a.givenName);
      const surname = openarchNamePart(a.surname);
      const event = chosenEvent(a);
      if (givenName === undefined && surname === undefined) return {};
      return {
        name: joinPresent(
          " ",
          givenName,
          surname,
          event?.year === undefined ? undefined : `${event.year}-${event.year}`,
        ),
      };
    }
    case "blm_glo": {
      // The portal's search is an embedded app whose route rides in ONE outer
      // parameter, `searchTerm`, holding the app's own query (spec §10): a
      // free-text `q` plus facet keys. The `#/search?…` form the UI shows after
      // filtering is a fragment this tool cannot build; facets inside
      // `searchTerm` were verified to bind instead. The inner query is
      // form-encoded here and the outer append encodes it again, which is the
      // double encoding the verified URL carries. Both reads stay above the
      // no-name return so RECOGNIZED_KEYS records them.
      const q = joinPresent(" ", a.surname, a.givenName);
      const state = usStateCode(a.usState);
      if (q === undefined) return { searchTerm: undefined };
      const inner: Array<[string, string]> = [["q", q]];
      if (state !== undefined) inner.push(["geostatecodes", state.toUpperCase()]);
      inner.push(["documenttype", "Patent"], ["page", "1"], ["pageSize", "25"]);
      return { searchTerm: `/search?${toQueryString(inner)}` };
    }
    case "geneteka": {
      // Every read sits above the no-surname return (RECOGNIZED_KEYS). With a
      // surname and no province, `w` is undefined here and buildExternalSearchUrl
      // refuses after the surname check, so no URL ships without one. Spouse names fill
      // the second-person fields only on a marriage search; on another event
      // `siteNotes` reports them unused. A given name alone runs no search on
      // the site (measured), so with no surname nothing is emitted.
      const surname = str(a.surname);
      const givenName = str(a.givenName);
      const spouseSurname = str(a.spouseSurname);
      const spouseGivenName = str(a.spouseGivenName);
      const event = chosenEvent(a);
      const resolved = genetekaResolvedPlace(a, lookups);
      if (surname === undefined) return {};
      const letter = GENETEKA_EVENT_LETTER[event?.key ?? "birth"];
      const year = event?.year === undefined ? undefined : Number(event.year);
      const marriage = event?.key === "marriage";
      return {
        bdm: letter,
        w: resolved?.code,
        rid: letter,
        search_lastname: surname,
        search_name: givenName,
        search_lastname2: marriage ? spouseSurname : undefined,
        search_name2: marriage ? spouseGivenName : undefined,
        from_date: year === undefined ? undefined : String(year - GENETEKA_YEAR_SLACK),
        to_date: year === undefined ? undefined : String(year + GENETEKA_YEAR_SLACK),
      };
    }
    case "archion":
    case "matricula":
      // Browse sites (spec §3.11): church books are reached parish → register
      // → volume → image, with no name search to template. The parish page
      // comes from the caller's `baseUrl`, so nothing is appended and no
      // attribute is read.
      return {};
  }
}

// `null`: no fixed site-wide URL — the caller's `baseUrl` names the specific
// archive (spec §3.3). `digital_newspaper_archive` is last so the advertised
// enum order is stable.
const SITE_BASE_URL: Record<ExternalSearchSite, string | null> = {
  ancestry: "https://www.ancestry.com/search/",
  myheritage: "https://www.myheritage.com/research",
  findmypast: "https://www.findmypast.com/search/results",
  findagrave: "https://www.findagrave.com/memorial/search",
  // `/search/results/`, not `/search/` — the path the live site's own search
  // produces (spec §11.2). The legacy `/search/?query=` path still serves, but
  // only its term parameter binds.
  newspapers: "https://www.newspapers.com/search/results/",
  chronicling_america: "https://www.loc.gov/collections/chronicling-america/",
  archives_gov: "https://catalog.archives.gov/search",
  archive_org: "https://archive.org/search",
  billiongraves: "https://billiongraves.com/search/results",
  digitalarkivet: "https://www.digitalarkivet.no/en/search/persons/advanced",
  antenati: "https://antenati.cultura.gov.it/search-nominative/",
  library_archives_canada: "https://recherche-collection-search.bac-lac.gc.ca/eng/Home/Result",
  american_ancestors: "https://app.americanancestors.org/SearchResults/AdvancedSearch",
  italian_genealogy: "https://www.italiangenealogy.com/forum/search",
  // Open Archieven, the Dutch archives aggregator. The English UI
  // (openarch.nl) submits its search form to this same endpoint, so one host
  // serves both; `SITE_FIXED_PARAMS` keeps the hand-off on the English UI.
  openarch: "https://www.openarchieven.nl/search.php",
  // BLM's GLO Portal (the legacy glorecords.blm.gov/search/ URLs 301 here and
  // drop every parameter — spec §10).
  blm_glo: "https://glorecords.blm.gov/s/advanced-search",
  // The Polish Genealogical Society's parish-register index (spec §10.2).
  geneteka: "https://geneteka.genealodzy.pl/index.php",
  // Last Seen: Finding Family After Slavery, an Omeka site of "Information
  // Wanted" notices. Its search page reads `search`; `q` is ignored (spec §10.3).
  last_seen: "https://informationwanted.org/items/browse",
  // Browse sites: the site root, returned only when no parish `baseUrl` was
  // supplied (spec §3.11).
  archion: "https://www.archion.de/de/",
  matricula: "https://data.matricula-online.eu/de/",
  digital_newspaper_archive: null,
};

// The sites this tool can build a URL for — exactly `SITE_BASE_URL`'s keys,
// which a closed `Record` ties to the union and therefore to
// `siteWideParams`'s switch. Deliberately NOT derived from the shared
// `external_site` enum: that enum also carries a value this tool has no
// template for (`familysearch_web`), and advertising a site with no case
// crashed on first use. Six sites named in the launch scope have no template
// for the live-checked reasons in spec §3.10.
const SUPPORTED_SITES: ExternalSearchSite[] = Object.keys(SITE_BASE_URL) as ExternalSearchSite[];

// Sites browsed rather than searched (spec §3.11). They append no parameters,
// so a call with no attributes is the normal case, not a `no_attributes` error.
const BROWSE_SITES: ReadonlySet<ExternalSearchSite> = new Set(["archion", "matricula"]);

// A browse site's front page passed as baseUrl (external_links_search returns
// it) is not a parish page, so it gets the same route note as no baseUrl.
function isBrowseSiteRoot(site: ExternalSearchSite, url: string): boolean {
  const root = SITE_BASE_URL[site];
  if (!root) return false;
  try {
    const u = new URL(url);
    return u.hostname === new URL(root).hostname && /^\/((de|en)\/?)?$/.test(u.pathname);
  } catch {
    return false;
  }
}

// A Last Seen page other than its search page: the home page `external_links_search`
// returns, an item page, an exhibit. None of them reads `search` (spec §3.2, §10.3).
function isLastSeenNonSearchPage(site: ExternalSearchSite, url: string): boolean {
  if (site !== "last_seen") return false;
  try {
    const u = new URL(url);
    return (
      u.hostname.replace(/^www\./, "") === "informationwanted.org" &&
      !/^\/items\/browse\/?$/.test(u.pathname)
    );
  } catch {
    return false;
  }
}

// The route from the site root to a parish, measured live 2026-11-13 (spec
// §3.11). Only the no-baseUrl note carries it: SITE_NOTES rides every call,
// including one that already holds the parish page.
const BROWSE_SITE_ROOT_STEPS: Partial<Record<ExternalSearchSite, string>> = {
  archion:
    "type the town into the place search on this page (\"Ortsname eingeben…\", then \"Jetzt nach Ort " +
    "suchen\"), then confirm the parish from the archive / Dekanat / parish path shown under each " +
    "register",
  matricula:
    "open the place search (Suchen → Ortssuche, https://data.matricula-online.eu/de/suchen/), type the " +
    "town as Ort, then confirm the diocese in the parish result before opening it",
};

function isSupportedSite(site: string): site is ExternalSearchSite {
  return (SUPPORTED_SITES as string[]).includes(site);
}

// Which attributes each site's case reads, recorded by running the case
// against a proxy that logs every property access — so this cannot drift from
// `siteWideParams`. A supplied attribute outside its site's set is flagged
// in `notes` rather than vanishing silently.
function recordedKeys(site: ExternalSearchSite): ReadonlySet<keyof BuildExternalSearchUrlAttributes> {
  const read = new Set<keyof BuildExternalSearchUrlAttributes>();
  const recorder = new Proxy({} as BuildExternalSearchUrlAttributes, {
    get(_target, key) {
      if (typeof key === "string") read.add(key as keyof BuildExternalSearchUrlAttributes);
      return undefined;
    },
  });
  siteWideParams(site, recorder);
  return read;
}

const RECOGNIZED_KEYS = SUPPORTED_SITES.reduce(
  (acc, site) => {
    acc[site] = recordedKeys(site);
    return acc;
  },
  {} as Record<ExternalSearchSite, ReadonlySet<keyof BuildExternalSearchUrlAttributes>>,
);

// Exhaustive over the union (a new site with no entry is a compile error);
// unreachable at runtime for an unimplemented site because `SITE_BASE_URL`
// gates that first.
const SITE_ACCESS: Record<ExternalSearchSite, AccessClassification> = {
  ancestry: "subscription",
  myheritage: "subscription",
  findmypast: "subscription",
  findagrave: "free",
  newspapers: "subscription",
  chronicling_america: "free_bot_protected",
  digital_newspaper_archive: "free_bot_protected",
  archives_gov: "free",
  archive_org: "free",
  billiongraves: "free",
  digitalarkivet: "free",
  antenati: "free",
  // Free to search, but Cloudflare challenges an automated fetch: measured
  // 2026-09-15, the results URL, /eng and / all return HTTP 403 with
  // `cf-mitigated: challenge` and a "Just a moment..." interstitial, under
  // three different user agents including none. That is the same measurement
  // that puts chronicling_america in this tier, and the tier's whole purpose is
  // that a blocked capture is narrated as expected rather than as a nil.
  // Measured from one network vantage; a second vantage would settle it.
  library_archives_canada: "free_bot_protected",
  // The search is free; viewing full results may need a subscription — the
  // permanent note in SITE_NOTES carries what the 3-value enum cannot.
  american_ancestors: "free",
  italian_genealogy: "free",
  // Viewing Archion's scans needs a paid pass. Matricula is free; measured
  // 2026-10-01, a parish page and the root both return HTTP 200 with no
  // `cf-mitigated` header, with and without a user agent.
  archion: "subscription",
  matricula: "free",
  // Free to search, and no challenge: measured 2026-10-22, the results URL
  // returns HTTP 200 with full result content from four check-host.net
  // regions (plain client, no browser UA) and through a rendering proxy, with
  // no `cf-mitigated` header — the site is not behind Cloudflare. But two
  // further vantages (a residential ISP and a cloud fetcher) had the TCP
  // connection dropped outright: an IP-range block, stronger than a
  // challenge. Classified into this tier for the tier's stated purpose — a
  // capture blocked from such a range must narrate as expected, not as a nil.
  openarch: "free_bot_protected",
  // Measured 2026-11-11 in an ordinary browser and a private window: results
  // with no login and no challenge page (spec §10). The embedded search app's
  // host (glo-entry-prod.blm.gov) is Cloudflare-fronted; a headless browser
  // got no results there, a real one did.
  blm_glo: "free",
  // Measured 2026-12-10: the search page and its results API answer a plain
  // client with HTTP 200 and no challenge.
  geneteka: "free",
  // Measured 2026-12-21 from one vantage: every scripted curl request got HTTP
  // 403 from "BitNinja Captcha Server", a human-only CAPTCHA, while Claude's
  // WebFetch reached an item page on another run (spec §10.3).
  last_seen: "free_bot_protected",
};

// US/UK variants share one parameter table (spec §3.9) — confirmed to use the
// identical path and parameter names as the .com sites.
const UK_BASE_URL: Partial<Record<ExternalSearchSite, string>> = {
  ancestry: "https://www.ancestry.co.uk/search/",
  findmypast: "https://www.findmypast.co.uk/search/results",
};

// Applied on every call, with or without `baseUrl` (spec §3.4).
const SITE_FIXED_PARAMS: Partial<Record<ExternalSearchSite, Record<string, string>>> = {
  // The scaffolding the live search form emits alongside the query (spec
  // §11.1). `exactSearch` is genuinely empty in the measured URL.
  myheritage: {
    s: "1",
    formId: "master",
    formMode: "1",
    useTranslation: "1",
    exactSearch: "",
    p: "1",
    action: "query",
    view_mode: "card",
  },
  // Without it the search returns newspaper titles, not digitised pages.
  chronicling_america: { dl: "page" },
  // Scopes the catalog to person/org name-authority records, matching
  // `personOrOrg`.
  archives_gov: { dataSource: "authority", availableOnline: "false" },
  // Required by the search form's own client JS to select the dataset.
  library_archives_canada: { DataSource: "Genealogy|Census", ST: "SCTB" },
  // The exact fields on the one confirmed-working search URL.
  italian_genealogy: { terms: "all", sf: "all", sr: "posts" },
  // The English UI's own hidden field (measured 2026-10-22); without it the
  // hand-off lands on the Dutch UI.
  openarch: { lang: "en" },
  // The search form's own hidden fields: `op=gt` runs the search, `lang=eng`
  // keeps the English UI.
  geneteka: { op: "gt", lang: "eng" },
};

const USER_CONTRIBUTED_NOTE =
  "entries are user-contributed — a lead, not proof; photographed evidence outweighs " +
  "contributor-entered text once a capture comes back";

// A note every call for the site carries (spec §3.1): a fact the caller must
// relay that the URL itself cannot express, kept here rather than as a
// per-site list in SKILL.md prose the model has to remember to apply.
const SITE_NOTES: Partial<Record<ExternalSearchSite, string>> = {
  american_ancestors: "search is free; a subscription may still be required to view full results",
  // The shipped `dataSource=authority` scope is the catalog's name-authority
  // index of record CREATORS, not the archival descriptions that hold records:
  // measured 2026-09-15, `personOrOrg` returns 19 there against 43 under
  // `description` for Flynn, and 89 against 10,420 for Lincoln. A nil is
  // therefore expected for an ordinary person and must not be logged as
  // evidence of absence.
  archives_gov:
    "this searches the catalog's name-authority index (record creators), not the archival " +
    "descriptions — a nil here is expected for an ordinary person and is not evidence the " +
    "record does not exist; it also has no place filter, so scope by place in the site's own UI",
  // This site RANKS, it does not filter (spec §11.1): adding a birth year and a
  // place to a name search moved the count 173,496 -> 173,502, reordering the
  // hits toward the criteria without narrowing the pool. A researcher who reads
  // a six-figure count as "the filter did not apply" will re-run the search
  // forever, so the note has to say what the number means.
  myheritage:
    "this site ranks rather than filters — a year or place reorders the results toward your " +
    "criteria without shrinking the count, so a large number of hits is expected and is not a " +
    "failed search; marriage year and parent names cannot be expressed in the URL at all and " +
    "must be entered in the site's own form",
  findagrave: USER_CONTRIBUTED_NOTE,
  billiongraves: USER_CONTRIBUTED_NOTE,
  chronicling_america:
    `digitised page coverage runs ${CHRONICLING_AMERICA_COVERAGE.first}–${CHRONICLING_AMERICA_COVERAGE.last}, ` +
    "title-by-title and complete for no state — a nil result never means no newspaper covered the event",
  // The `access` value for this site is the class default, not a fact about
  // the archive in `baseUrl`. A baseUrl on another SUPPORTED site's domain is
  // refused (baseUrlHostError), but every other host falls through, so a paid
  // archive outside the supported sites still reports `free_bot_protected` — measured
  // 2026-09-15 for genealogybank.com, newspaperarchive.com, newsbank.com and
  // britishnewspaperarchive.co.uk. SKILL.md tells the model never to raise
  // access for a site reported free, so the hedge has to travel with the value.
  archion:
    "browse, not search: open the parish page, pick the register type (Taufen, Ehen, Tote, " +
    "Familienregister) and the volume covering the year, then page to the image — viewing the " +
    "scans needs an Archion pass",
  matricula:
    "browse, not search: open the parish page, pick the register type (Taufen, Trauungen, " +
    "Sterbefälle) and the volume covering the year, then page to the image — free to view",
  // Measured 2026-10-22: HTTP 200 with no challenge from four regions, but two
  // other vantages (a residential ISP and a cloud fetcher) had the TCP
  // connection dropped outright. Without the note, a timeout reads as a nil.
  openarch:
    "some networks are refused by this site outright (connection drop, no challenge page) — a page " +
    "that never loads is the network being blocked, not evidence the record is missing",
  last_seen:
    "notices placed by people looking for family separated by slavery: a notice names the person who " +
    "placed it and the relatives sought, often by given name only, so search each relative's name too, " +
    "a sister's married name included; the search matches words, not a person",
  blm_glo:
    "federal land only: patents for the 30 public-land states — the 13 original states and TX, KY, TN, " +
    "VT, ME, WV and HI granted their own land; this search is limited to land patents — for land-status records, survey plats or " +
    "warrant files, change the Document Category filter on the site; the names go in one free-text " +
    "search, so a patent indexed under initials or a middle name may not match the full given name",
  geneteka:
    "searches one province at a time, and only the parishes and years indexed for it (the parish list on the page " +
    "shows each parish's indexed years) — a nil is not evidence of absence; names are indexed in Polish forms, and " +
    "Latin forms usually match too, but retry another spelling before reading a nil; the Births, Marriages and " +
    "Deaths tabs on the page switch the record type",
  digital_newspaper_archive:
    "this archive's URL carries no date filter — tell the user which date range to set in the site's own UI. " +
    "The access classification is this class's default, NOT checked against this archive: if it turns out to " +
    "need a subscription, say so rather than treating it as settled",
};

// ─── baseUrl host agreement (spec §3.2) ──────────────────────────────────────

// A curated `baseUrl` must belong to the requested site: a MyHeritage link
// with `site: "ancestry"` would carry Ancestry's parameter names to a host
// that ignores them. Compared on the site host's registrable domain, so a
// sibling subdomain (`app.americanancestors.org` ~ `www.americanancestors.org`)
// and the UK variant pass while a bare registry suffix (`gc.ca` for
// `recherche-collection-search.bac-lac.gc.ca`) does not.
function hostOf(url: string): string {
  return new URL(url).hostname.toLowerCase();
}

// Two-label public suffixes that occur among the supported hosts; every other
// host is treated as <name>.<tld>.
const TWO_LABEL_SUFFIXES = new Set(["co.uk", "gc.ca", "gov.it"]);

function registrableDomain(host: string): string {
  const labels = host.split(".");
  const keep = TWO_LABEL_SUFFIXES.has(labels.slice(-2).join(".")) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

function inDomainOf(host: string, siteHost: string): boolean {
  const reg = registrableDomain(siteHost);
  return host === reg || host.endsWith(`.${reg}`);
}

// The site, if any, whose own domain a host belongs to.
function siteOwningHost(host: string): ExternalSearchSite | undefined {
  for (const site of SUPPORTED_SITES) {
    for (const u of [SITE_BASE_URL[site], UK_BASE_URL[site]]) {
      if (u !== null && u !== undefined && inDomainOf(host, hostOf(u))) return site;
    }
  }
  return undefined;
}

// Hosts a site has retired: the page still loads, but the parameters this
// tool appends are ignored and the search runs unscoped.
const RETIRED_HOSTS: Partial<Record<ExternalSearchSite, string[]>> = {
  chronicling_america: ["chroniclingamerica.loc.gov"],
};

function baseUrlHostError(site: ExternalSearchSite, baseUrl: string): string | undefined {
  const siteUrl = SITE_BASE_URL[site];
  const host = hostOf(baseUrl);
  if (siteUrl === null) {
    // No fixed host of its own — but a supported site's own domain passed
    // here would carry that site's `access` wrongly (newspapers.com is a
    // subscription site; this class is `free_bot_protected`) and persist the
    // wrong `site` into the log. Route it to its own table instead.
    const owner = siteOwningHost(host);
    if (owner !== undefined) {
      return (
        `baseUrl host "${host}" is ${owner}'s own domain — pass site: "${owner}" so its parameter ` +
        `table and access classification apply`
      );
    }
    return undefined;
  }
  if (RETIRED_HOSTS[site]?.includes(host.replace(/^www\./, ""))) {
    return (
      `baseUrl host "${host}" is retired for ${site} — its parameters are ignored and the ` +
      `search runs unscoped; use ${siteUrl}`
    );
  }
  const allowed = [siteUrl, UK_BASE_URL[site]].filter((u): u is string => u !== undefined).map(hostOf);
  if (!allowed.some((h) => inDomainOf(host, h))) {
    return `baseUrl host "${host}" does not belong to ${site} (expected ${allowed.map(registrableDomain).join(" or ")})`;
  }
  // The GLO Portal kept its host but retired its paths: the legacy
  // /search/default.aspx and /results/default.aspx 301 to /s/ and drop every
  // parameter (spec §10.1), and only /s/advanced-search reads `searchTerm`.
  if (site === "blm_glo" && new URL(baseUrl).pathname.replace(/\/+$/, "") !== "/s/advanced-search") {
    return (
      `baseUrl path "${new URL(baseUrl).pathname}" does not take a search on ${site} — the legacy paths ` +
      `redirect and drop every parameter, so the search would run unscoped; use ${siteUrl}`
    );
  }
  return undefined;
}

// ─── Encoding and append (spec §3.2, §3.6) ───────────────────────────────────

// application/x-www-form-urlencoded: a space becomes `+`, everything else is
// percent-encoded. `encodeURIComponent` alone would turn a literal `+` into
// `%2B`, which is why joins use a real space rather than inserting `+`.
// `:` stays literal — RFC 3986 permits it in a query, and loc.gov's facet form
// (`fa=location_state:pennsylvania`) was measured in exactly that shape.
function encodeFormValue(v: string): string {
  return encodeURIComponent(v).replace(/%20/g, "+").replace(/%3A/g, ":");
}

function toQueryString(entries: Array<[string, string]>): string {
  return entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeFormValue(v)}`).join("&");
}

// Raw-substring append: the existing query is never re-parsed, re-split or
// re-encoded (a `#fragment` is split off first and reattached last; `?a=1?b=2`
// stays whole; `Smith%2C%20John` keeps its bytes; a bare `?flag` stays
// valueless). `sid` is always stripped. A key this call sets replaces the same
// key already present (exact, case-sensitive match) rather than duplicating it
// — a duplicate's outcome is parser-dependent, and a stale `dl=title` beside
// the required `dl=page` would silently coexist. Only keys with a defined
// value count: every site's table declares every key it could emit, so
// `Object.keys` alone deleted a curated value the call never supplied.
function appendToBaseUrl(
  baseUrl: string,
  params: Record<string, string | undefined>,
): { url: string; overridden: string[] } {
  const hashIndex = baseUrl.indexOf("#");
  const fragment = hashIndex === -1 ? "" : baseUrl.slice(hashIndex);
  const withoutFragment = hashIndex === -1 ? baseUrl : baseUrl.slice(0, hashIndex);

  const qIndex = withoutFragment.indexOf("?");
  const path = qIndex === -1 ? withoutFragment : withoutFragment.slice(0, qIndex);
  const existingQuery = qIndex === -1 ? "" : withoutFragment.slice(qIndex + 1);

  const defined = Object.entries(params).filter((entry): entry is [string, string] => entry[1] !== undefined);
  const overriddenKeys = new Set(defined.map(([k]) => k));
  const overridden: string[] = [];
  const existingTokens = existingQuery.length > 0 ? existingQuery.split("&") : [];
  const preservedTokens: string[] = [];
  for (const token of existingTokens) {
    // A `;`-joined group (`birth=1800;name=X`) is one token here. Treating its
    // first key as the whole token's key destroyed every other parameter in
    // the group — including when that first key was `sid`, which sent the
    // whole group through the strip below. Only the `sid` members are
    // removed; the rest is preserved whole, since `;` is not a separator this
    // tool may assume the site honours.
    if (token.includes(";")) {
      const kept: string[] = [];
      for (const sub of token.split(";")) {
        const subKey = decodeKey(sub.split("=", 1)[0]);
        if (subKey.toLowerCase() === "sid") continue;
        // A member this call also emits is dropped, exactly as the `&`-joined
        // branch below drops its collision — otherwise the same curated URL
        // behaved two ways depending only on which separator it happened to
        // use: `?name=Smith&dbid=8054` had `name` replaced, while
        // `?name=Smith;dbid=8054` kept it and shipped `name` twice. A
        // duplicate is parser-dependent, and on a first-wins site the search
        // runs the CURATED value while the log records this call's — the
        // researcher gets someone else's results under this person's entry.
        if (overriddenKeys.has(subKey)) {
          if (!overridden.includes(subKey)) overridden.push(subKey);
          continue;
        }
        kept.push(sub);
      }
      if (kept.length === 0) continue;
      preservedTokens.push(kept.join(";"));
      continue;
    }
    // Compared decoded: `birt%68` is the same key as `birth`.
    const key = decodeKey(token.split("=", 1)[0]);
    if (key.toLowerCase() === "sid") continue;
    if (overriddenKeys.has(key)) {
      if (!overridden.includes(key)) overridden.push(key);
      continue;
    }
    preservedTokens.push(token);
  }

  const appended = toQueryString(defined);
  const combinedQuery = [preservedTokens.join("&"), appended].filter((s) => s.length > 0).join("&");
  const query = combinedQuery.length > 0 ? `?${combinedQuery}` : "";
  return { url: `${path}${query}${fragment}`, overridden };
}

function decodeKey(k: string): string {
  try {
    return decodeURIComponent(k);
  } catch {
    return k;
  }
}

// ─── Attribute kinds and notes (spec §3.1, §3.7) ─────────────────────────────

type AttributeKind = "string" | "yearRange" | "year" | "smallNumber";

// One kind per attribute, exhaustive over the interface (`-?`), and the
// conditional type ties each kind to the field's declared type — a new
// attribute with no entry, or a year field marked "string", fails `tsc`.
const ATTRIBUTE_KIND: {
  [K in keyof BuildExternalSearchUrlAttributes]-?: NonNullable<BuildExternalSearchUrlAttributes[K]> extends string
    ? "string" | "yearRange"
    : "year" | "smallNumber";
} = {
  givenName: "string",
  surname: "string",
  birthYear: "year",
  birthPlace: "string",
  deathYear: "year",
  deathPlace: "string",
  marriageYear: "year",
  marriagePlace: "string",
  residenceYear: "year",
  residencePlace: "string",
  fatherGivenName: "string",
  fatherSurname: "string",
  motherGivenName: "string",
  motherSurname: "string",
  spouseGivenName: "string",
  spouseSurname: "string",
  birthYearOffset: "smallNumber",
  placeProximityMiles: "smallNumber",
  eventYear: "year",
  keywords: "string",
  searchYear: "yearRange",
  searchPlace: "string",
  searchStartYear: "year",
  searchEndYear: "year",
  usState: "string",
};

const VALIDATE_BY_KIND: Record<AttributeKind, (v: unknown) => string | undefined> = {
  string: str,
  yearRange: yearOrRange,
  year: numYear,
  smallNumber: numSmall,
};

const KIND_LABEL: Record<AttributeKind, string> = {
  string: "usable string",
  yearRange: "plain year or ordered hyphenated range (YYYY or YYYY-YYYY)",
  year: "valid year",
  smallNumber: "valid number",
};

function describeType(v: unknown): string {
  return v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
}

function isSuppliedValue(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  return typeof v === "string" ? v.trim().length > 0 : true;
}

// A model that stringifies a number (`birthYear: "1845"`) meant the number —
// the same slip research_log_append coerces on `resultsExamined`. Only the
// year/number attributes are coerced, and only a plain decimal literal:
// `Number()` would also read `"0x733"` as 1843 or `"1e3"` as 1000, neither of
// which a model means as a year. A number in a string attribute stays a
// wrong-typed value and gets its note.
function coerceNumericAttributes(a: BuildExternalSearchUrlAttributes): BuildExternalSearchUrlAttributes {
  const out: Record<string, unknown> = { ...a };
  for (const key of Object.keys(out) as Array<keyof BuildExternalSearchUrlAttributes>) {
    const kind = ATTRIBUTE_KIND[key];
    const v = out[key];
    if ((kind === "year" || kind === "smallNumber") && typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) {
      out[key] = Number(v);
    }
    // The mirror direction, for the one `yearRange` field. `searchYear: 1880`
    // means the year 1880, but `yearOrRange` reads through `str()` and a number
    // is not a string — so without this the whole `dr_year` window vanishes and
    // the search runs unscoped, which is the same silent-widening failure the
    // inverted-range rejection exists to prevent. Only an in-band integer is
    // coerced; a float, a negative or 99999 stays wrong-typed and keeps its note.
    if (kind === "yearRange" && typeof v === "number" && isFourDigitYear(v)) {
      out[key] = String(v);
    }
  }
  return out as BuildExternalSearchUrlAttributes;
}

// One pass over every supplied attribute. Unrecognized by this site → "not
// used" (a caller may believe a death event scoped a search that ran
// whole-corpus). Recognized but rejected by its validator → "wrong type / out
// of range". `null`, `""` and whitespace count as absent on both branches, the
// convention `str()` sets: `deathYear: null` says "I have no death year", not
// "scope by this", so there is nothing lost to warn about.
function attributeNotes(
  a: BuildExternalSearchUrlAttributes,
  recognized: ReadonlySet<keyof BuildExternalSearchUrlAttributes>,
  site: ExternalSearchSite,
): string[] {
  const notes: string[] = [];
  for (const key of Object.keys(a) as Array<keyof BuildExternalSearchUrlAttributes>) {
    const value = a[key];
    if (!isSuppliedValue(value)) continue;
    if (!recognized.has(key)) {
      notes.push(`'${key}' is not used by ${site} — supplied but ignored`);
      continue;
    }
    const kind = ATTRIBUTE_KIND[key];
    if (VALIDATE_BY_KIND[kind](value) === undefined) {
      notes.push(`'${key}' was supplied but is not a ${KIND_LABEL[kind]} for ${site} — ignored`);
    }
  }
  return notes;
}

// A site with one field for several attributes takes the first valid one; the
// rest would vanish silently without this.
function shadowedNotes(
  site: ExternalSearchSite,
  field: string,
  candidates: Array<[keyof BuildExternalSearchUrlAttributes, unknown]>,
  validate: (v: unknown) => string | undefined,
): string[] {
  const valid = candidates.filter(([, v]) => validate(v) !== undefined);
  if (valid.length < 2) return [];
  const [winner, ...shadowed] = valid;
  return shadowed.map(
    ([key]) => `'${key}' is not used by ${site} when ${winner[0]} is supplied — the site has one ${field} field`,
  );
}

// Per-site observations about how this call's attributes landed in `params`.
function siteNotes(
  site: ExternalSearchSite,
  a: BuildExternalSearchUrlAttributes,
  params: Record<string, string | undefined>,
  lookups?: GenetekaLookups,
): string[] {
  const notes: string[] = [];
  switch (site) {
    case "findmypast":
      // Tested on the templated params, not on presence: an out-of-range
      // `eventYear` must warn exactly like an absent one.
      if (params.yearofbirth === undefined && params.eventyear === undefined) {
        notes.push("no yearofbirth or eventyear supplied — search is unscoped by year");
      }
      if (params.yearofbirth === undefined && numSmall(a.birthYearOffset) !== undefined) {
        notes.push("'birthYearOffset' has no effect without birthYear — ignored");
      }
      if (params.keywordsplace === undefined && numSmall(a.placeProximityMiles) !== undefined) {
        notes.push("'placeProximityMiles' has no effect without a place — ignored");
      }
      notes.push(
        ...shadowedNotes(
          site,
          "keywordsplace",
          [
            ["birthPlace", a.birthPlace],
            ["marriagePlace", a.marriagePlace],
            ["deathPlace", a.deathPlace],
            ["residencePlace", a.residencePlace],
          ],
          str,
        ),
      );
      break;
    case "newspapers":
      // The site scopes place as `region` + `county`, so a place string with no
      // recognizable US state cannot be expressed at all. Say so: dropping it
      // silently is the failure this site's measurement (§11.2) exists to end.
      if (str(a.searchPlace) !== undefined && newspapersRegion(a.searchPlace) === undefined) {
        notes.push(
          "'searchPlace' names no US state this site can scope to — it scopes by state and county, so " +
            "no place filter was applied; qualify the place (\"Schuylkill, Pennsylvania\") or set the " +
            "location in the site's own UI",
        );
      }
      break;
    case "chronicling_america": {
      const window = chroniclingAmericaWindow(a);
      if (window.halfWindow) {
        notes.push(
          "searchStartYear/searchEndYear must both be supplied for a dates window — only one produced a " +
            "valid year, so no date window was applied",
        );
      }
      if (window.inverted) {
        notes.push("searchStartYear is after searchEndYear — no date window was applied");
      }
      if (str(a.usState) !== undefined && usStateFacet(a.usState) === undefined) {
        notes.push("'usState' names no US state this site can facet on — no state filter was applied");
      }
      const { first, last } = CHRONICLING_AMERICA_COVERAGE;
      if (window.start !== undefined && window.end !== undefined && (window.start < first || window.end > last)) {
        notes.push(
          `the ${window.start}–${window.end} window extends past the ${first}–${last} page corpus — only the ` +
            "overlap can return pages",
        );
      }
      break;
    }
    case "antenati":
      notes.push(...shadowedNotes(site, "anno", [["birthYear", a.birthYear], ["deathYear", a.deathYear]], numYear));
      notes.push(
        ...shadowedNotes(site, "localita", [["birthPlace", a.birthPlace], ["deathPlace", a.deathPlace]], str),
      );
      break;
    case "myheritage": {
      // One event slot ships (the case arm in siteWideParams has the
      // measurements): the first valid of a birth year, a death year, then a
      // place fills it and the rest are dropped. Silence would read as a search
      // scoped by them, and a caller then logs a place the search never used.
      const slot: Array<[keyof BuildExternalSearchUrlAttributes, unknown, (v: unknown) => unknown]> = [
        ["birthYear", a.birthYear, numYear],
        ["deathYear", a.deathYear, numYear],
        ["birthPlace", a.birthPlace, str],
        ["deathPlace", a.deathPlace, str],
        ["marriagePlace", a.marriagePlace, str],
      ];
      const filled = slot.filter(([, value, validate]) => validate(value) !== undefined);
      for (const [key] of filled.slice(1)) {
        notes.push(`'${key}' is not used by ${site} when ${filled[0][0]} is supplied — the site's search takes one event`);
      }
      break;
    }
    case "openarch": {
      const given = openarchNamePart(a.givenName);
      const surname = openarchNamePart(a.surname);
      const chosen = chosenEvent(a);
      if (given === undefined && surname === undefined) {
        // The case arm emitted no parameter, so this rides into the
        // `no_attributes` errors — the caller learns WHY a year/place-only
        // call refused rather than seeing a bare "no attributes".
        if (chosen !== undefined) {
          notes.push(
            `${site} takes only the name field — a year or place with no givenName/surname builds no search`,
          );
        }
        break;
      }
      if (chosen === undefined) break;
      // The URL deliberately carries no eventtype/eventplace filters
      // (`chosenEvent` has the measurements) — the user narrows on
      // the results page, and the note must say so or the caller believes
      // the supplied place scoped the search.
      notes.push(
        `event type and place are not sent as URL filters on ${site} — they match record-level values ` +
          `(church-book register types, places as each record spells them) and hide records that exist — ` +
          `narrow by event type${chosen.place === undefined ? " and place" : ` and the place (${chosen.place})`} ` +
          `on the results page instead`,
      );
      // One event per search: a valid attribute belonging to a losing event is
      // dropped whole — not shadowed into a shared field like antenati's — and
      // silence would read as a search scoped by it. `shadowedNotes` can't say
      // this: it reports only when two candidates compete for one field, and a
      // lone `birthYear` beside a `marriagePlace` has no competitor, it is
      // just unused.
      const eventAttrs: Array<
        [keyof BuildExternalSearchUrlAttributes, unknown, (v: unknown) => string | undefined]
      > = [
        ["marriageYear", a.marriageYear, numYear],
        ["marriagePlace", a.marriagePlace, str],
        ["birthYear", a.birthYear, numYear],
        ["birthPlace", a.birthPlace, str],
        ["deathYear", a.deathYear, numYear],
        ["deathPlace", a.deathPlace, str],
      ];
      for (const [key, value, validate] of eventAttrs) {
        if (!key.startsWith(chosen.key) && validate(value) !== undefined) {
          notes.push(
            `'${key}' is not used by ${site} when ${chosen.key} attributes are supplied — one event's year scopes the name-field period`,
          );
        }
      }
      break;
    }
    case "geneteka": {
      if (params.search_lastname === undefined) {
        notes.push(`${site} needs a surname — a given name alone runs no search on the site`);
        break;
      }
      const chosen = chosenEvent(a);
      const resolved = genetekaResolvedPlace(a, lookups);
      if (resolved !== undefined && chosen !== undefined && resolved.key !== `${chosen.key}Place`) {
        notes.push(`the province came from '${resolved.key}' — the ${chosen.key} place named none`);
      }
      if (params.from_date !== undefined) {
        notes.push(
          `the search covers ${params.from_date}–${params.to_date}, ${GENETEKA_YEAR_SLACK} years either side of the ` +
            `${chosen?.key} year`,
        );
      }
      if (chosen?.key !== "marriage") {
        for (const key of ["spouseGivenName", "spouseSurname"] as const) {
          if (str(a[key]) !== undefined) {
            notes.push(`'${key}' is not used by ${site} on a ${chosen?.key ?? "birth"} search — only a marriage search takes the spouse`);
          }
        }
      }
      // One event per search, as openarch: the losing events' years and
      // places do not scope it. A place that only set the province is not
      // reported — it did its job.
      if (chosen === undefined) break;
      const eventAttrs: Array<
        [keyof BuildExternalSearchUrlAttributes, unknown, (v: unknown) => string | undefined]
      > = [
        ["marriageYear", a.marriageYear, numYear],
        ["marriagePlace", a.marriagePlace, str],
        ["birthYear", a.birthYear, numYear],
        ["birthPlace", a.birthPlace, str],
        ["deathYear", a.deathYear, numYear],
        ["deathPlace", a.deathPlace, str],
      ];
      for (const [key, value, validate] of eventAttrs) {
        if (key.startsWith(chosen.key) || key === resolved?.key) continue;
        if (validate(value) !== undefined) {
          notes.push(`'${key}' is not used by ${site} when ${chosen.key} attributes are supplied — one event per search`);
        }
      }
      break;
    }
    // `archives_gov` has no shadowed-field arm: its one place parameter was
    // removed (see siteWideParams), so a supplied birthPlace/deathPlace is
    // simply unrecognized and `unusedAttributeNotes` reports it.
    case "american_ancestors":
      notes.push(
        ...shadowedNotes(site, "Location", [["birthPlace", a.birthPlace], ["deathPlace", a.deathPlace]], str),
      );
      break;
    case "blm_glo":
      if (str(a.usState) === undefined) {
        notes.push("no usState supplied — the search covers every public-land state");
      } else if (usStateCode(a.usState) === undefined) {
        notes.push("'usState' names no US state this site can facet on — no state filter was applied");
      }
      if (params.searchTerm === undefined) {
        notes.push("blm_glo needs a surname or given name — a state alone is not a person search");
      }
      break;
  }
  return notes;
}

// ─── Entry point ─────────────────────────────────────────────────────────────

// `attributes` is a nested object — the shape a model most often stringifies —
// so it is JSON-coerced like research_log_append's object arguments before
// anything reads it.
function readAttributes(input: BuildExternalSearchUrlInput | undefined): {
  a: BuildExternalSearchUrlAttributes;
  attributesIsObject: boolean;
} {
  const coercedAttributes = coerceJsonArg(input?.attributes);
  const attributesIsObject =
    coercedAttributes !== null && typeof coercedAttributes === "object" && !Array.isArray(coercedAttributes);
  const a = coerceNumericAttributes(attributesIsObject ? (coercedAttributes as BuildExternalSearchUrlAttributes) : {});
  return { a, attributesIsObject };
}

/**
 * The pure build. `lookups` carries the place search for each Polish place a
 * geneteka call names (buildExternalSearchUrlTool runs them); a Polish place
 * without one names no province, so a direct call with none refuses it.
 */
export function buildExternalSearchUrl(
  input: BuildExternalSearchUrlInput,
  lookups?: GenetekaLookups,
): BuildExternalSearchUrlResult {
  const { site, baseUrl: rawBaseUrl, locale } = input ?? ({} as BuildExternalSearchUrlInput);
  const { a, attributesIsObject } = readAttributes(input);

  if (rawBaseUrl !== undefined && rawBaseUrl !== null && typeof rawBaseUrl !== "string") {
    return {
      ok: false,
      reason: "invalid_base_url",
      errors: [`baseUrl must be a string; got ${describeType(rawBaseUrl)}`],
    };
  }
  // The TRIMMED value is used, not merely checked: `new URL()` strips padding
  // itself, so a padded URL passes `isHttpUrl` while the raw string would
  // reach the substring append and ship a leading space. "" and
  // whitespace-only are absent (spec §3.7).
  const trimmedBaseUrl = typeof rawBaseUrl === "string" ? rawBaseUrl.trim() : "";
  let baseUrl = trimmedBaseUrl.length > 0 ? trimmedBaseUrl : undefined;

  // Anything but an absolute http(s) URL is a caller error — a plain label or
  // a `javascript:`/`data:` value must never come back as `{ ok: true }`.
  if (baseUrl && !isHttpUrl(baseUrl)) {
    return {
      ok: false,
      reason: "invalid_base_url",
      errors: [`baseUrl ${JSON.stringify(baseUrl)} is not an absolute http(s) URL`],
    };
  }

  if (!isSupportedSite(site)) {
    return {
      ok: false,
      reason: "unsupported_site",
      errors: [`"${site}" is not a supported site`],
      supportedSites: [...SUPPORTED_SITES],
    };
  }

  if (baseUrl) {
    const hostError = baseUrlHostError(site, baseUrl);
    if (hostError) return { ok: false, reason: "invalid_base_url", errors: [hostError] };
  }
  // `external_links_search` lists Last Seen by its home page, and no page of the
  // site but `items/browse` reads `search`; the swap replaces `baseUrl` itself so
  // no later check reads the page it replaced.
  const swappedSiteRoot = baseUrl !== undefined && isLastSeenNonSearchPage(site, baseUrl);
  if (swappedSiteRoot) baseUrl = SITE_BASE_URL.last_seen as string;

  const siteWideUrl = SITE_BASE_URL[site];
  if (!baseUrl && siteWideUrl === null) {
    return {
      ok: false,
      reason: "base_url_required",
      errors: [`${site} has no fixed site-wide URL — pass the specific archive's own search endpoint as baseUrl`],
    };
  }

  if (site === "chronicling_america") {
    const window = chroniclingAmericaWindow(a);
    const { first, last } = CHRONICLING_AMERICA_COVERAGE;
    if (window.start !== undefined && window.end !== undefined && (window.end < first || window.start > last)) {
      return {
        ok: false,
        reason: "outside_coverage",
        errors: [
          `searchStartYear/searchEndYear ${window.start}–${window.end} lie entirely outside Chronicling America's ` +
            `${first}–${last} digitised page corpus`,
        ],
      };
    }
  }

  if (site === "blm_glo") {
    const code = usStateCode(a.usState);
    if (code !== undefined && !BLM_PUBLIC_LAND_STATES.has(code)) {
      return {
        ok: false,
        reason: "outside_coverage",
        errors: [
          `${US_STATE_NAMES[code].replace(/\b(?!of\b)\w/g, (c) => c.toUpperCase())} is not a public-land state — BLM GLO holds no federal land patents there, ` +
            "so a search could only return a nil that is not evidence of absence",
        ],
      };
    }
  }

  // No province, no URL: a search without the right `w` returns 0 rows on a
  // site that has the record (spec §10.2), and that nil would be logged as
  // evidence of absence. The text gate runs before the surname check, so a
  // call with neither learns the place rule first; the province itself, which
  // may need a place lookup, is checked after it.
  if (site === "geneteka" && !genetekaPlaces(a).some(([, place]) => genetekaGate(place) !== undefined)) {
    return { ok: false, reason: "place_unresolved", errors: [GENETEKA_PLACE_RULE] };
  }

  const params = siteWideParams(site, a, lookups);
  const notes = attributeNotes(a, RECOGNIZED_KEYS[site], site);
  // Built BEFORE the early return, not after it. These carry the per-site
  // diagnostics — an inverted Chronicling America window, a `usState` no
  // segment resolved, a FindMyPast knob supplied without its slot — which are
  // the reasons a supplied attribute failed to land. Pushed after the return,
  // the branch below promised notes in `errors` and shipped only half of them,
  // so the caller got "no attributes supplied" for a call that supplied
  // several. A few are standing cautions rather than reasons (findmypast's
  // unscoped-year note on a zero-attribute call restates the error), which is
  // mild noise; `SITE_NOTES[site]` stays out of this path deliberately, since
  // a site's permanent caution is never why THIS call landed nothing.
  notes.push(...siteNotes(site, a, params, lookups));
  if (!BROWSE_SITES.has(site) && !Object.values(params).some((v) => v !== undefined)) {
    // The notes ride in `errors` so the caller learns WHY nothing landed —
    // "no attributes" alone reads as "you sent none" when it sent invalid ones.
    return {
      ok: false,
      reason: "no_attributes",
      errors: [
        `no attributes supplied for ${site} produced any parameter`,
        ...(attributesIsObject ? [] : [`attributes must be an object; got ${describeType(input?.attributes)}`]),
        ...notes,
      ],
    };
  }
  if (site === "geneteka" && genetekaResolvedPlace(a, lookups) === undefined) {
    const polish = [
      ...new Set(genetekaPlaces(a).flatMap(([, place]) => (place !== undefined && genetekaGate(place) === "poland" ? [place] : []))),
    ];
    return {
      ok: false,
      reason: "place_unresolved",
      errors: [...polish.map((place) => genetekaLookupError(place, lookups)), GENETEKA_PLACE_RULE],
    };
  }
  const siteNote = SITE_NOTES[site];
  if (siteNote) notes.push(siteNote);
  if (swappedSiteRoot) {
    notes.push(`baseUrl was not ${site}'s search page, and no other page of the site searches — used its search page instead`);
  }
  if (BROWSE_SITES.has(site) && (!baseUrl || isBrowseSiteRoot(site, baseUrl))) {
    notes.push(
      `no parish URL supplied — this is ${site}'s site root; ${BROWSE_SITE_ROOT_STEPS[site]}`,
    );
  }

  // `locale` applies only to the site-wide fallback — a curated `baseUrl`
  // names its own host. A locale with no variant is noted, not ignored.
  let resolvedSiteUrl = siteWideUrl;
  if (!baseUrl && locale === "uk") {
    const ukUrl = UK_BASE_URL[site];
    if (ukUrl) {
      resolvedSiteUrl = ukUrl;
    } else {
      notes.push(`locale "uk" has no variant for ${site} — used the default site instead`);
    }
  }

  const combinedParams = { ...(SITE_FIXED_PARAMS[site] ?? {}), ...params };
  const { url, overridden } = appendToBaseUrl(baseUrl ?? (resolvedSiteUrl as string), combinedParams);
  for (const key of overridden) {
    notes.push(`'${key}' already in baseUrl was replaced by this call's own value`);
  }
  if (baseUrl !== undefined && new URL(baseUrl).protocol === "http:") {
    notes.push("baseUrl uses http:, which the desktop viewer does not open — prefer the https form of this link");
  }

  // A browse site's root is no use without the route to the parish, so the
  // line the agent pastes carries it: a route left in `notes` was retold from
  // memory or dropped (ut_search_external_sites_mcc, 2 of 10 on Haiku).
  const route =
    BROWSE_SITES.has(site) && (!baseUrl || isBrowseSiteRoot(site, baseUrl)) ? BROWSE_SITE_ROOT_STEPS[site] : undefined;
  const handoffLine = handoffLineFor(url, route);
  return {
    ok: true,
    url,
    handoffLine,
    summaryStart: summaryStartFor(handoffLine),
    notes,
    access: SITE_ACCESS[site],
  };
}

// The hand-off as the researcher reads it, built here from the same `url` the
// tool logs, so the agent pastes it rather than retyping a long URL — the
// retyped copy is what drifted from the logged one (spec §6).
export function handoffLineFor(url: string, route?: string): string {
  const line = `Open this search:\n${url}`;
  return route === undefined ? line : `${line}\nFrom there, ${route}.`;
}

// The first lines of search-external-sites' researcher part: the dividing
// line and the hand-off under it, pasted as one piece, so the link cannot land
// above a divider the agent drew itself (6 of 81 runs on Haiku).
export function summaryStartFor(handoffLine: string): string {
  return `---\n${handoffLine}`;
}

// ─── The tool: build, then log the hand-off (spec §6) ─────────────────────────

/**
 * The `build_external_search_url` tool call: the build of its arguments. A
 * geneteka call with a surname first looks its Polish places up in
 * FamilySearch's Places API (public, no sign-in; spec §10.2); every other call
 * makes no network call.
 */
export async function buildExternalSearchUrlTool(
  input: BuildExternalSearchUrlToolInput,
): Promise<BuildExternalSearchUrlToolResult> {
  if (input?.site !== "geneteka") return buildExternalSearchUrl(input);
  const { a } = readAttributes(input);
  if (str(a.surname) === undefined) return buildExternalSearchUrl(input);
  return buildExternalSearchUrl(input, await genetekaLookups(a));
}

// ─── MCP schema ──────────────────────────────────────────────────────────────

export const buildExternalSearchUrlSchema = {
  name: "build_external_search_url",
  description:
    "Build a pre-filled search URL for one of the supported external genealogy " +
    "sites (see the `site` enum) from structured search attributes. Pass " +
    "`baseUrl` (a FamilySearch-curated collection link) to append parameters " +
    "onto it instead of building a fresh site-wide search — required for " +
    "digital_newspaper_archive, which has no fixed site-wide URL. archion and " +
    "matricula are browse sites: pass the parish page as `baseUrl` and it comes back unchanged with the browse path in " +
    "`notes`. blm_glo (BLM General Land Office) searches federal land patents by " +
    "surname, given name and `usState`, and refuses a state that is not a " +
    "public-land state as `outside_coverage`. geneteka searches the Polish " +
    "Genealogical Society's index of parish registers for Poland and former Polish " +
    "lands now in Ukraine, Belarus and Lithuania — records FamilySearch has often " +
    "not indexed; it needs a surname and the event place as a FamilySearch standard place " +
    "(ending \"<province>, Poland\"), looks that place up in FamilySearch's place list to find its " +
    "current province, and refuses as `place_unresolved` without one. Pass `locale: " +
    "\"uk\"` for the .co.uk variant of ancestry or findmypast (ignored, with a " +
    "note, for any other site). You decide which record type/event the search " +
    "targets and how to resolve any conflicts[] entry on a disputed field; the " +
    "tool only templates the URL. On success the response's `access` field " +
    "classifies the site as `free`, `free_bot_protected`, or `subscription`. `handoffLine` is the finished hand-off line for the " +
    "researcher, carrying the same URL (and, for a browse site's root, the route to the parish). " +
    "`summaryStart` is a `---` line with `handoffLine` under it. " +
    "It writes nothing, and makes no network call except a geneteka call's place lookup.",
  inputSchema: {
    type: "object" as const,
    properties: {
      site: {
        type: "string",
        // A spread, so a caller mutating a returned array can never rewrite
        // the advertised enum.
        enum: [...SUPPORTED_SITES],
        description:
          "Which site to build a search URL for. A newspaper archive not in this list (GenealogyBank, " +
          "NewspaperArchive, a library's own): digital_newspaper_archive, with that archive's search page as `baseUrl`. " +
          "Last Seen (informationwanted.org, notices seeking family separated by slavery): last_seen, never " +
          "digital_newspaper_archive; its home page as listed by external_links_search may be passed as `baseUrl`.",
      },
      baseUrl: {
        type: "string",
        description:
          "A FamilySearch-curated collection URL to append parameters onto, instead of " +
          "a fresh site-wide search. Required for digital_newspaper_archive. For archion and " +
          "matricula, the parish page URL.",
      },
      locale: {
        type: "string",
        enum: ["us", "uk"],
        description:
          "Country-domain variant. \"uk\" builds against ancestry.co.uk or " +
          "findmypast.co.uk instead of the .com default; has no effect on any " +
          "other site, or when `baseUrl` is supplied.",
      },
      attributes: {
        type: "object",
        description: "Search attributes, filled from whatever is known and relevant to this search.",
        properties: {
          givenName: { type: "string" },
          surname: { type: "string" },
          birthYear: { type: "number" },
          birthPlace: { type: "string" },
          deathYear: { type: "number" },
          deathPlace: { type: "string" },
          marriageYear: { type: "number" },
          marriagePlace: { type: "string" },
          residenceYear: { type: "number" },
          residencePlace: { type: "string" },
          fatherGivenName: { type: "string" },
          fatherSurname: { type: "string" },
          motherGivenName: { type: "string" },
          motherSurname: { type: "string" },
          spouseGivenName: { type: "string" },
          spouseSurname: { type: "string" },
          birthYearOffset: {
            type: "number",
            description: "FindMyPast only: the give-or-take on the birth year (site default 2).",
          },
          placeProximityMiles: {
            type: "number",
            description: "FindMyPast only: the place radius in miles (site default 5).",
          },
          eventYear: {
            type: "number",
            description:
              "FindMyPast only: the event year when the search targets an event other than birth (e.g. a marriage or death search).",
          },
          keywords: {
            type: "string",
            description:
              "Additional free-text search terms (a record type like 'obituary', a nickname, or an " +
              "exact phrase in your own quote marks) appended alongside the name. Used by every site " +
              "with a free-text query field: newspapers, chronicling_america, digital_newspaper_archive, last_seen, " +
              "archives_gov (its q field), archive_org, american_ancestors, and italian_genealogy — for " +
              "archive_org and italian_genealogy this is the only field available for a record-type term.",
          },
          searchYear: {
            type: "string",
            description:
              "Newspapers.com only: the year to search around, or a hyphenated range (e.g. '1880-1905') " +
              "when the event's year isn't known exactly — whichever event the search targets.",
          },
          searchPlace: {
            type: "string",
            description: "Newspapers.com only: the place to search around — whichever event the search targets.",
          },
          searchStartYear: {
            type: "number",
            description: "Chronicling America only: the start of the date window.",
          },
          searchEndYear: {
            type: "number",
            description: "Chronicling America only: the end of the date window.",
          },
          usState: {
            type: "string",
            description:
              "Chronicling America and blm_glo only: the US state to scope the search to — a name " +
              "(\"Montana\"), a postal code (\"MT\") or a comma-qualified place (\"Broadwater, Montana, " +
              "United States\").",
          },
        },
      },
    },
    required: ["site", "attributes"],
  },
};
