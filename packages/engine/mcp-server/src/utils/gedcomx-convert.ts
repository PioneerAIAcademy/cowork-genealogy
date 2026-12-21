import type {
  GedcomX,
  GedcomXFact,
  GedcomXFieldValue,
  GedcomXName,
  GedcomXNamePart,
  GedcomXNote,
  GedcomXPerson,
  GedcomXPlaceDescription,
  GedcomXQualifier,
  GedcomXRelationship,
  GedcomXSourceDescription,
  GedcomXSourceReference,
  SimplifiedFact,
  SimplifiedGedcomX,
  SimplifiedName,
  SimplifiedPerson,
  SimplifiedPlaceDescription,
  SimplifiedRelationship,
  SimplifiedSourceDescription,
  SimplifiedSourceReference,
} from "../types/gedcomx.js";
import { stdDate } from "./date-standardize.js";
import { toArk, arkToBareId } from "./ark.js";
import {
  resolveStandardPlace,
  mapWithConcurrency,
  countryConsistency,
  isNonPlacePhrase,
} from "./place-resolver.js";

const URI_PREFIX = "http://gedcomx.org/";
const CITATION_DETAIL = "http://gedcomx.org/CitationDetail";
const QUALITY_QUALIFIER = "fsmcp:quality";
const PERSISTENT_ID = "http://gedcomx.org/Persistent";
const PARENT_CHILD = "ParentChild";
const PLACE_FIELD = URI_PREFIX + "Place";
const DATE_FIELD = URI_PREFIX + "Date";
const INTERPRETED_VALUE = URI_PREFIX + "Interpreted";
const ORIGINAL_VALUE = URI_PREFIX + "Original";
const PREFERRED_QUALIFIER = "http://familysearch.org/types/qualifiers/Preferred";

type NamePartKind = "Prefix" | "Given" | "Surname" | "Suffix";
const KNOWN_NAME_PARTS: readonly NamePartKind[] = [
  "Prefix",
  "Given",
  "Surname",
  "Suffix",
];

// Parent-child relationship subtypes. The simplified short name drops the
// "Parent" suffix from the GedcomX URI because the parent-child context is
// implicit on a ParentChild relationship.
const SUBTYPE_URIS: readonly string[] = [
  URI_PREFIX + "BiologicalParent",
  URI_PREFIX + "AdoptiveParent",
  URI_PREFIX + "StepParent",
  URI_PREFIX + "FosterParent",
  URI_PREFIX + "GuardianParent",
];

/** A parent-child marker: one of the five subtype facts, `BiologicalParent` among them. */
function isSubtypeUri(uri: string): boolean {
  return SUBTYPE_URIS.includes(uri);
}

/**
 * The subtype a marker reads as. `BiologicalParent` reads as no subtype, as no marker
 * does (lead, 2026-12-11, issue #5188): `person_read` and `user_tree_read` agree.
 * `subtypeToUri` still writes `Biological` as `BiologicalParent`.
 */
function uriToSubtype(uri: string): string | undefined {
  if (!isSubtypeUri(uri) || uri === URI_PREFIX + "BiologicalParent") return undefined;
  // Strip "http://gedcomx.org/" prefix and "Parent" suffix.
  return uri.slice(URI_PREFIX.length, -"Parent".length);
}

function subtypeToUri(subtype: string): string {
  return URI_PREFIX + subtype + "Parent";
}

function stripUri(uri: string | undefined): string | undefined {
  if (typeof uri !== "string") return undefined;
  return uri.startsWith(URI_PREFIX) ? uri.slice(URI_PREFIX.length) : uri;
}

// Reduce a fact-type string to a clean short name the tree accepts:
//   "http://gedcomx.org/Birth"                  → "Birth"
//   "data:,Baptism"                             → "Baptism"
//   "data:,Military%20Draft%20Registration"     → "Military Draft Registration"
//   "data:,Military+Draft+Registration"         → "Military Draft Registration"
//   "data:,will"                                → "Will"
//   "data:,%22Presented+to+Society%22"          → "Presented to Society"
//   "data:,100%25+english"                      → "Custom 100% english"
//   "http://familysearch.org/v1/Foo"            → "Foo"
//   "Foo" (already short)                       → "Foo"
// Strips known URI prefixes, takes the trailing path segment otherwise,
// then URL-decodes the result, keeping it undecoded if decoding throws on a
// malformed percent sequence, and tidies it with `treeFactType`.
function stripFactTypeUri(uri: string | undefined): string | undefined {
  if (typeof uri !== "string") return undefined;
  let stripped: string;
  if (uri.startsWith(URI_PREFIX)) {
    stripped = uri.slice(URI_PREFIX.length);
  } else if (uri.startsWith("data:,")) {
    // A space arrives as `+` as often as `%20`: one tree held both
    // "Previous+Residence" and "Previous%20Residence". A literal plus is `%2B`.
    stripped = uri.slice("data:,".length).replace(/\+/g, " ");
  } else if (uri.includes("://")) {
    const lastSlash = uri.lastIndexOf("/");
    stripped = lastSlash >= 0 ? uri.slice(lastSlash + 1) : uri;
  } else {
    stripped = uri;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    decoded = stripped;
  }
  return treeFactType(decoded);
}

// A `data:,` type is a label a FamilySearch user typed for a custom event, and
// the tree requires every fact type to start with an uppercase letter
// (tree-gedcomx.schema.json). Labels such as "will",
// "scholastic-achievement" or a quoted "Presented to Society" do not, and one
// such fact on any relative made `project_create` refuse the whole starting
// tree (KNDX-MKG, 2026-10-09). So: trim, drop one pair of wrapping quotes,
// raise a lowercase first letter, and keep a label that still cannot start
// with an uppercase letter ("100% english") whole behind a "Custom " prefix
// rather than lose the fact. No colon after "Custom": `addUri` reads a leading
// `word:` as a URI scheme, so "Custom: ..." would not round-trip under
// `http://gedcomx.org/` the way every other custom type does.
function treeFactType(label: string): string {
  let out = label.trim();
  const quoted = /^["'“‘](.*)["'”’]$/s.exec(out);
  if (quoted) out = quoted[1].trim();
  if (/^[a-z]/.test(out)) out = out[0].toUpperCase() + out.slice(1);
  if (/^[A-Z]/.test(out)) return out;
  return out === "" ? "Custom" : `Custom ${out}`;
}

function addUri(value: string | undefined): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
  return URI_PREFIX + value;
}

function stripFragment(ref: string | undefined): string | undefined {
  if (typeof ref !== "string") return undefined;
  return ref.startsWith("#") ? ref.slice(1) : ref;
}

function addFragment(id: string | undefined): string | undefined {
  if (typeof id !== "string" || id === "") return undefined;
  return id.startsWith("#") ? id : "#" + id;
}

// ─── toSimplified ─────────────────────────────────────────────────────────

export function toSimplified(gedcomx: GedcomX): SimplifiedGedcomX {
  return convert(gedcomx, null);
}

/**
 * `toSimplified` for a record read: the record-API persona body `record_read`
 * fetches. Two place rules apply only here (gedcomx-convert-spec.md, "Places on
 * facts"): a fact with no `normalized` value takes the chosen `Interpreted`
 * value of its `Place` field as `standard_place`, and the as-written text from
 * the field's `Original` value as `place`. That text is in the record's
 * language, so `placeIds` maps each such fact to the place id the value names,
 * to `place.original` and to `date.formal`: `record_read` names the place in
 * English by its id for that date, or else removes the `standard_place` and
 * puts back `place.original`. These ride beside the document, never on it: the
 * simplified format has no field for them.
 */
export function toSimplifiedRecordRead(gedcomx: GedcomX): {
  doc: SimplifiedGedcomX;
  placeIds: Map<SimplifiedFact, RecordReadPlace>;
} {
  const placeIds = new Map<SimplifiedFact, RecordReadPlace>();
  return { doc: convert(gedcomx, placeIds), placeIds };
}

/** A record-read fact's `Interpreted` standard: the place id it names,
 *  `place.original` — the fact's `place` when it keeps no `standard_place` — and
 *  the fact's `date.formal`, the date its place is named for. */
export interface RecordReadPlace {
  placeId: string;
  original?: string;
  formal?: string;
}

/** Collects a record read's place ids; `null` for every other response. */
type RecordReadPlaceIds = Map<SimplifiedFact, RecordReadPlace> | null;

function convert(gedcomx: GedcomX, recordRead: RecordReadPlaceIds): SimplifiedGedcomX {
  if (!gedcomx || typeof gedcomx !== "object") return {};

  const out: SimplifiedGedcomX = {};

  const persons = Array.isArray(gedcomx.persons) ? gedcomx.persons : [];
  if (persons.length > 0) out.persons = persons.map((p) => simplifyPerson(p, recordRead));

  const relationships = Array.isArray(gedcomx.relationships)
    ? gedcomx.relationships
    : [];
  if (relationships.length > 0) {
    out.relationships = relationships.map((r) => simplifyRelationship(r, recordRead));
  }

  const rawPlaces = Array.isArray(gedcomx.places) ? gedcomx.places : [];
  const places = rawPlaces.map(simplifyPlaceDescription);

  const sourceDescriptions = Array.isArray(gedcomx.sourceDescriptions)
    ? gedcomx.sourceDescriptions
    : [];
  if (sourceDescriptions.length > 0) {
    // A search response's `places[]` names the places its record refers to, by
    // the bare place id, often the coverage place among them. Copy that name
    // onto the coverage; no lookup, only what the response already says. A
    // record read's entries are `place_<id>`, so none is copied: record_read
    // names its coverage by the id. A coverage with no place takes no name,
    // even beside an entry with no id.
    const authorityRefs = authorityPlaceRefs(rawPlaces);
    out.sources = sourceDescriptions.map((desc) => {
      const source = simplifySourceDescription(desc, authorityRefs);
      const coverage = source.coverage;
      if (coverage?.place_rep_id !== undefined) {
        const name = places.find((place) => place.id === coverage.place_rep_id)?.name;
        if (name) coverage.standard_place = name;
      }
      return source;
    });
  }

  if (places.length > 0) out.places = places;

  return out;
}

function simplifyPerson(person: GedcomXPerson, recordRead: RecordReadPlaceIds): SimplifiedPerson {
  const out: SimplifiedPerson = {};
  if (person.id !== undefined) out.id = person.id;

  // Lift the first Persistent identifier to a flat `ark` field, mirroring how
  // the spec flattens other single-dominant-value structures (date, place,
  // title). Upstream stores it as a resolver URL; per the ID standard we
  // surface the canonical `ark:/61903/...` form. Other identifier types
  // (Primary, Authority, etc.) are dropped — only Persistent is needed by
  // downstream tools.
  const persistent = person.identifiers?.[PERSISTENT_ID];
  if (Array.isArray(persistent) && typeof persistent[0] === "string" && persistent[0].length > 0) {
    out.ark = toArk(persistent[0]);
  }

  if (person.principal === true) out.principal = true;

  const gender = simplifyGender(person.gender);
  if (gender !== undefined) out.gender = gender;

  if (Array.isArray(person.names) && person.names.length > 0) {
    // #1318: uphold the simplified-format first-position convention
    // (simplified-gedcomx-spec.md §2) — a name FamilySearch marked
    // `preferred` must be names[0], even when FS lists an alternate
    // (e.g. AlsoKnownAs) before it. Stable: relative order within the
    // preferred and non-preferred groups is preserved.
    const names = person.names.map(simplifyName);
    out.names = [
      ...names.filter((n) => n.preferred === true),
      ...names.filter((n) => n.preferred !== true),
    ];
  }

  if (Array.isArray(person.facts) && person.facts.length > 0) {
    out.facts = person.facts.map((f) => simplifyFact(f, recordRead));
  }

  if (Array.isArray(person.sources) && person.sources.length > 0) {
    out.sources = person.sources.map(simplifySourceRef);
  }

  return out;
}

function simplifyGender(
  gender: GedcomXPerson["gender"],
): string | undefined {
  if (!gender || typeof gender !== "object") return undefined;
  const type = (gender as { type?: unknown }).type;
  if (typeof type !== "string") return "Unknown";
  if (type === URI_PREFIX + "Male") return "Male";
  if (type === URI_PREFIX + "Female") return "Female";
  return "Unknown";
}

function simplifyName(name: GedcomXName): SimplifiedName {
  const out: SimplifiedName = {};
  if (name.id !== undefined) out.id = name.id;
  if (name.preferred === true) out.preferred = true;

  const stripped = stripUri(name.type);
  if (stripped !== undefined) out.type = stripped;

  const form = Array.isArray(name.nameForms) ? name.nameForms[0] : undefined;
  if (form) {
    const parts = Array.isArray(form.parts) ? form.parts : [];
    if (parts.length > 0) {
      assignPartsToSimplified(parts, out);
    } else if (typeof form.fullText === "string" && form.fullText.length > 0) {
      console.warn(
        `gedcomx-convert: name has no parts; falling back to fullText split for "${form.fullText}". ` +
          `Latin double-surnames may misclassify.`,
      );
      const text = form.fullText.trim();
      const lastSpace = text.lastIndexOf(" ");
      if (lastSpace === -1) {
        out.given = "";
        out.surname = text;
      } else {
        out.given = text.slice(0, lastSpace);
        out.surname = text.slice(lastSpace + 1);
      }
    }
  }

  if (Array.isArray(name.sources) && name.sources.length > 0) {
    out.sources = name.sources.map(simplifySourceRef);
  }

  return out;
}

function assignPartsToSimplified(
  parts: GedcomXNamePart[],
  out: SimplifiedName,
): void {
  for (const part of parts) {
    const kind = stripUri(part.type);
    if (kind === undefined) continue;
    if (!isKnownNamePart(kind)) {
      console.warn(
        `gedcomx-convert: unknown namePart.type "${kind}" (full URI: "${part.type}"). ` +
          `Recognized types: ${KNOWN_NAME_PARTS.join(", ")}.`,
      );
      continue;
    }
    if (typeof part.value !== "string") continue;
    // First occurrence wins — subsequent duplicates are ignored.
    const field = kind.toLowerCase() as "prefix" | "given" | "surname" | "suffix";
    if (out[field] === undefined) out[field] = part.value;
  }
}

function isKnownNamePart(kind: string): kind is NamePartKind {
  return (KNOWN_NAME_PARTS as readonly string[]).includes(kind);
}

/**
 * Pick the standardized place name from a raw GedcomX `place.normalized` array.
 * Prefers the English entry; falls back to the first non-empty value (locale
 * fragility accepted — the read tools send `Accept-Language: en`). Returns
 * undefined when there is no normalized value.
 */
export function pickNormalizedPlace(
  normalized?: { value: string; lang?: string }[],
): string | undefined {
  if (!normalized || normalized.length === 0) return undefined;
  const en = normalized.find((n) => n.lang === "en" && n.value);
  if (en) return en.value;
  return normalized.find((n) => n.value)?.value;
}

type RawPlace = NonNullable<GedcomXFact["place"]>;

/** The text-bearing values of a place's `http://gedcomx.org/Place` field(s). */
function placeFieldValues(place: RawPlace): (GedcomXFieldValue & { text: string })[] {
  const values: (GedcomXFieldValue & { text: string })[] = [];
  for (const field of Array.isArray(place.fields) ? place.fields : []) {
    if (field?.type !== PLACE_FIELD || !Array.isArray(field.values)) continue;
    for (const value of field.values) {
      if (typeof value?.text === "string" && value.text.trim() !== "") {
        values.push(value as GedcomXFieldValue & { text: string });
      }
    }
  }
  return values;
}

/**
 * The standardized place a record read carries in its `Place` field. A record
 * read (record API) sends no `normalized` value; FamilySearch's standard full name
 * is the text of an `Interpreted` value whose `resource` is the place's
 * description (`…/places/description/<id>`). Any other value is not a
 * standard: one with no place id often just echoes the as-written text, and a
 * `#…` reference can cite an authorities place id, which read as a
 * representation id is another place. Among several candidates, the one marked
 * Preferred wins, else the one `place.description` (`#place_<id>`) names, else
 * the only one. Nothing when that choice is still in doubt: two names, one name
 * for two place ids, or `place.original`, FamilySearch's own text for the fact,
 * is another candidate's text (FVFW-Y6P's is Tobel's, while `place.description`
 * names Braunau).
 */
function pickInterpretedPlace(place: RawPlace): { name: string; id: string } | undefined {
  const candidates: { name: string; id: string; preferred: boolean }[] = [];
  for (const value of placeFieldValues(place)) {
    if (value.type !== INTERPRETED_VALUE || typeof value.resource !== "string") continue;
    const id = /\/places\/description\/(\d+)$/.exec(value.resource)?.[1];
    if (id === undefined) continue;
    const preferred = (Array.isArray(value.qualifiers) ? value.qualifiers : []).some(
      (q) => q?.name === PREFERRED_QUALIFIER,
    );
    candidates.push({ name: value.text.trim(), id, preferred });
  }
  const preferred = candidates.filter((c) => c.preferred);
  const chosen =
    preferred.length > 0
      ? preferred
      : place.description !== undefined
        ? candidates.filter((c) => place.description === `#place_${c.id}`)
        : candidates;
  const names = new Set(chosen.map((c) => c.name));
  const ids = new Set(chosen.map((c) => c.id));
  if (names.size !== 1 || ids.size !== 1) return undefined;
  const [{ name, id }] = chosen;
  if (candidates.some((c) => c.id !== id && c.name === place.original?.trim())) return undefined;
  return { name, id };
}

/**
 * The place as the record wrote it. Some record reads put FamilySearch's
 * standardized text in `place.original` and keep the as-written text only in
 * the `Original` value of the same `Place` field. When `place.original` equals
 * an `Interpreted` text and the field holds one `Original` text, that text is
 * the as-written place.
 */
function asWrittenPlace(place: RawPlace, original: string): string {
  const values = placeFieldValues(place);
  if (!values.some((v) => v.type === INTERPRETED_VALUE && v.text === original)) return original;
  const written = new Set(values.filter((v) => v.type === ORIGINAL_VALUE).map((v) => v.text));
  return written.size === 1 ? [...written][0] : original;
}

const FULL_DATE = /^\d{1,2} ([A-Z][a-z]{2}) (\d{3,4})$/;

/**
 * A record read's fuller date: FamilySearch's `Interpreted` value of the fact's
 * `Date` field when it gives a day, month and year and `date.original` gives
 * less. Some collections index only the year as written while the record's
 * interpreted date carries the day and month of the event (`1850` beside
 * `12 Mar 1850`). Taken only when every such value standardizes to
 * the same date, its year is the only year `date.original` names, and its month
 * is the original's month when the original standardizes to a month and year.
 */
function interpretedFullDate(date: NonNullable<GedcomXFact["date"]>, original: string): string | undefined {
  const own = stdDate(original);
  if (/^\d{1,2} /.test(own)) return undefined;
  const years = new Set(original.match(/\b\d{3,4}\b/g) ?? []);
  if (years.size !== 1) return undefined;
  const [year] = years;
  const ownMonth = /^([A-Z][a-z]{2}) \d{3,4}$/.exec(own)?.[1];
  const full = new Set<string>();
  for (const field of Array.isArray(date.fields) ? date.fields : []) {
    if (field?.type !== DATE_FIELD || !Array.isArray(field.values)) continue;
    for (const value of field.values) {
      if (value?.type !== INTERPRETED_VALUE || typeof value.text !== "string") continue;
      const standard = stdDate(value.text);
      if (FULL_DATE.test(standard)) full.add(standard);
    }
  }
  if (full.size !== 1) return undefined;
  const [chosen] = full;
  const [, month, chosenYear] = FULL_DATE.exec(chosen)!;
  if (String(Number(chosenYear)) !== String(Number(year))) return undefined;
  if (ownMonth !== undefined && ownMonth !== month) return undefined;
  return chosen;
}

function simplifyFact(fact: GedcomXFact, recordRead: RecordReadPlaceIds): SimplifiedFact {
  const out: SimplifiedFact = {};
  if (fact.id !== undefined) out.id = fact.id;

  const stripped = stripFactTypeUri(fact.type);
  if (stripped !== undefined) out.type = stripped;

  if (fact.primary === true) out.primary = true;

  if (fact.date && typeof fact.date.original === "string") {
    out.date = fact.date.original;
    // Emit a canonical GEDCOM-form sidecar (e.g. "12 Mar 1908", "Abt 1850",
    // "Bef Oct 1855") so downstream tools can compare dates without each
    // re-parsing the original. Omitted when stdDate can't parse the input.
    const standardized = stdDate(fact.date.original);
    if (standardized.length > 0) out.standard_date = standardized;
    const fuller = recordRead ? interpretedFullDate(fact.date, fact.date.original) : undefined;
    if (fuller !== undefined) out.standard_date = fuller;
  }

  if (fact.place) {
    const original = typeof fact.place.original === "string" ? fact.place.original : undefined;
    // Standardized-place sidecar (cf. standard_date): take FamilySearch's own
    // standardized name from the raw response — `normalized` (search, tree),
    // else on a record read the chosen `Interpreted` place value — pure, no
    // network. Free-text places that carry neither are filled later by the
    // document-level standardization pass (toSimplifiedStandardized).
    const normalized = pickNormalizedPlace(fact.place.normalized);
    const interpreted = recordRead ? pickInterpretedPlace(fact.place) : undefined;
    const standard = normalized ?? interpreted?.name;
    // A record read can keep the as-written text only in the Place field's
    // `Original` value. It replaces `place` only when the fact keeps a
    // standard_place, so the standardized text it displaces is never lost.
    const written =
      recordRead && original !== undefined ? asWrittenPlace(fact.place, original) : original;
    // A non-place phrase ("Same House") keeps no standard form, even one
    // FamilySearch supplies.
    const keepsStandard = standard !== undefined && !isNonPlacePhrase(written ?? "");
    const place = keepsStandard ? written : original;
    if (place !== undefined) out.place = place;
    if (keepsStandard) {
      out.standard_place = standard;
      if (normalized === undefined && interpreted !== undefined) {
        const formal = typeof fact.date?.formal === "string" ? fact.date.formal : undefined;
        recordRead?.set(out, {
          placeId: interpreted.id,
          ...(original !== undefined ? { original } : {}),
          ...(formal !== undefined ? { formal } : {}),
        });
      }
    }
  }

  // Preserve the fact-level value (the qualifier carrying the meaning of
  // the fact for types like Occupation, Citizenship, data:,Elected, etc.).
  if (typeof fact.value === "string" && fact.value.length > 0) {
    out.value = fact.value;
  }

  if (Array.isArray(fact.sources) && fact.sources.length > 0) {
    out.sources = fact.sources.map(simplifySourceRef);
  }

  return out;
}

function simplifyRelationship(
  rel: GedcomXRelationship,
  recordRead: RecordReadPlaceIds,
): SimplifiedRelationship {
  const out: SimplifiedRelationship = {};
  if (rel.id !== undefined) out.id = rel.id;

  const stripped = stripUri(rel.type);
  if (stripped !== undefined) out.type = stripped;

  const p1 = stripFragment(rel.person1?.resource);
  const p2 = stripFragment(rel.person2?.resource);

  if (stripped === PARENT_CHILD) {
    if (p1 !== undefined) out.parent = p1;
    if (p2 !== undefined) out.child = p2;
  } else {
    if (p1 !== undefined) out.person1 = p1;
    if (p2 !== undefined) out.person2 = p2;
  }

  // For ParentChild only: lift every recognized subtype-fact out of facts[], and
  // surface the first that names a subtype on `subtype`. Other facts pass through.
  const inputFacts = Array.isArray(rel.facts) ? rel.facts : [];
  let remainingFacts: GedcomXFact[] = inputFacts;
  if (stripped === PARENT_CHILD && inputFacts.length > 0) {
    const isMarker = (f: GedcomXFact) => typeof f.type === "string" && isSubtypeUri(f.type);
    const named = inputFacts.find((f) => isMarker(f) && uriToSubtype(f.type as string) !== undefined);
    if (named) out.subtype = uriToSubtype(named.type as string);
    remainingFacts = inputFacts.filter((f) => !isMarker(f));
  }
  if (remainingFacts.length > 0) {
    out.facts = remainingFacts.map((f) => simplifyFact(f, recordRead));
  }

  const notes = simplifyNotes(rel.notes);
  if (notes !== undefined) out.notes = notes;

  if (Array.isArray(rel.sources) && rel.sources.length > 0) {
    out.sources = rel.sources.map(simplifySourceRef);
  }

  return out;
}

function simplifyNotes(notes: GedcomXNote[] | undefined): string[] | undefined {
  if (!Array.isArray(notes) || notes.length === 0) return undefined;
  const out: string[] = [];
  for (const note of notes) {
    if (typeof note?.text === "string") out.push(note.text);
  }
  return out.length > 0 ? out : undefined;
}

function simplifySourceRef(
  ref: GedcomXSourceReference,
): SimplifiedSourceReference {
  const out: SimplifiedSourceReference = {};
  // `descriptionId` first, `description` second. They agree wherever both appear,
  // but `description` is a full URL on a RELATIVE's ref -- a URL never equals the
  // bare id a fetched description carries, so `keepResolvableSourceRefs`
  // (exact string match) would drop every relative source however many we fetch.
  // Preferring the id upstream already sends is what makes issue #1689 Half 3
  // work at all, and it cannot drift from the id it names the way parsing the
  // URL's last segment could. Subject refs are `#<id>` fragments and are
  // unaffected -- `stripFragment` already produced the same bare id for them.
  const refId = ref.descriptionId ?? stripFragment(ref.description);
  if (refId !== undefined) out.ref = refId;

  const qualifiers = Array.isArray(ref.qualifiers) ? ref.qualifiers : [];
  const citationDetail = qualifiers.find((q) => q.name === CITATION_DETAIL);
  if (typeof citationDetail?.value === "string") {
    out.page = citationDetail.value;
  }

  // The qualifier carries QUAY as a string (qualifier values are strings);
  // the simplified format wants the integer the tree schema requires. A
  // value outside the QUAY range 0-3 (or that isn't an integer at all) is
  // dropped, like any other unrecognized qualifier content — emitting it
  // would produce a document every validity gate rejects.
  const quality = qualifiers.find((q) => q.name === QUALITY_QUALIFIER);
  if (quality && typeof quality.value === "string" && /^[0-3]$/.test(quality.value.trim())) {
    out.quality = Number(quality.value.trim());
  }

  return out;
}

/** The local references ("#place_1927074") to places the document identifies
 *  only by an authority place id (`…/authorities/v1/place/1927074`). A coverage
 *  naming one carries a place id, not a rep id: read as a rep, 1927074 is Minto,
 *  New South Wales, Australia. In matcher-lab m13's 20,388 record reads, 1,407
 *  coverages were such references, all on collection sources; the 1,221 local
 *  references on record sources carry no identifier, and each is the rep id of
 *  one of the record's own facts. */
function authorityPlaceRefs(places: GedcomXPlaceDescription[]): Set<string> {
  const refs = new Set<string>();
  for (const p of places) {
    const primary = p.identifiers?.["http://gedcomx.org/Primary"]?.[0];
    if (p.id && primary?.includes("/authorities/")) refs.add(`#${p.id}`);
  }
  return refs;
}

/** Exported for `person-read`, which converts the descriptions a relative's own
 *  `/sources` read returns before shaping them. Same GedcomX shape as the tree body's,
 *  so converting them any other way would be a parallel copy of this that drifts.
 *  `authorityRefs` (`authorityPlaceRefs`) are the coverage places that carry no
 *  rep id. */
export function simplifySourceDescription(
  desc: GedcomXSourceDescription,
  authorityRefs: ReadonlySet<string> = new Set(),
): SimplifiedSourceDescription {
  const out: SimplifiedSourceDescription = {};
  if (desc.id !== undefined) out.id = desc.id;

  if (typeof desc.resourceType === "string") {
    out.resource_type = desc.resourceType.replace(/.*\//, "");
  }

  if (Array.isArray(desc.titles) && desc.titles.length > 0) {
    out.title = desc.titles[0].value;
  }

  if (Array.isArray(desc.citations) && desc.citations.length > 0) {
    out.citation = desc.citations[0].value;
  }

  if (typeof desc.about === "string") out.url = desc.about;

  if (Array.isArray(desc.coverage) && desc.coverage.length > 0) {
    const cov = desc.coverage[0];
    const simplified: SimplifiedSourceDescription["coverage"] = {};
    let hasCoverage = false;

    if (cov.spatial?.description && !authorityRefs.has(cov.spatial.description)) {
      const placeIdMatch = cov.spatial.description.match(/(\d+)$/);
      if (placeIdMatch) {
        simplified.place_rep_id = placeIdMatch[1];
        hasCoverage = true;
      }
    }

    if (cov.temporal?.original) {
      simplified.date_range = cov.temporal.original;
      hasCoverage = true;
    } else if (cov.temporal?.formal) {
      simplified.date_range = cov.temporal.formal;
      hasCoverage = true;
    }

    if (cov.recordType) {
      simplified.record_type = cov.recordType.replace(/.*\//, "");
      hasCoverage = true;
    }

    if (hasCoverage) out.coverage = simplified;
  }

  return out;
}

function simplifyPlaceDescription(
  place: GedcomXPlaceDescription,
): SimplifiedPlaceDescription {
  const out: SimplifiedPlaceDescription = {};
  if (place.id !== undefined) out.id = place.id;

  if (Array.isArray(place.names) && place.names.length > 0) {
    out.name = place.names[0].value;
  }

  if (typeof place.latitude === "number") out.latitude = place.latitude;
  if (typeof place.longitude === "number") out.longitude = place.longitude;

  return out;
}

// ─── toGedcomX ────────────────────────────────────────────────────────────

export interface ToGedcomXOptions {
  /**
   * A fact `type` as the target stores it. Default: `http://gedcomx.org/<type>`
   * for a bare name, a URI kept as it is. A FamilySearch tree write passes
   * `userTreeFactType` (src/utils/user-tree-write.ts), which turns a type the tree
   * does not store, such as `Will`, into the custom fact `data:,Will`.
   */
  factType?: (type: string) => string | undefined;
}

export function toGedcomX(simplified: SimplifiedGedcomX, opts: ToGedcomXOptions = {}): GedcomX {
  if (!simplified || typeof simplified !== "object") return {};

  const out: GedcomX = {};
  const factType = opts.factType ?? addUri;

  const persons = Array.isArray(simplified.persons) ? simplified.persons : [];
  if (persons.length > 0) out.persons = persons.map((p) => expandPerson(p, factType));

  const relationships = Array.isArray(simplified.relationships)
    ? simplified.relationships
    : [];
  if (relationships.length > 0) {
    out.relationships = relationships.map((r) => expandRelationship(r, factType));
  }

  const sources = Array.isArray(simplified.sources) ? simplified.sources : [];
  if (sources.length > 0) {
    out.sourceDescriptions = sources.map(expandSourceDescription);
  }

  const places = Array.isArray(simplified.places) ? simplified.places : [];
  if (places.length > 0) out.places = places.map(expandPlaceDescription);

  return out;
}

type FactTypeUri = (type: string) => string | undefined;

function expandPerson(person: SimplifiedPerson, factType: FactTypeUri): GedcomXPerson {
  const out: GedcomXPerson = {};
  if (person.id !== undefined) out.id = person.id;

  // Rebuild the GedcomX identifiers map from the flat `ark` field. FamilySearch
  // APIs that consume the round-tripped GedcomX (e.g. matchTwoExamples) want the
  // bare 8-character persona id (e.g. "KGS8-LY1"), so reduce the ARK to its id.
  // This direction is intentionally lossy: the `n:n:` type prefix is dropped
  // and the ARK form is not recoverable from the result.
  if (typeof person.ark === "string" && person.ark.length > 0) {
    out.identifiers = { [PERSISTENT_ID]: [arkToBareId(person.ark)] };
  }

  const gender = expandGender(person.gender);
  if (gender) out.gender = gender;

  if (Array.isArray(person.names) && person.names.length > 0) {
    out.names = person.names.map(expandName);
  }

  if (Array.isArray(person.facts) && person.facts.length > 0) {
    out.facts = person.facts.map((f) => expandFact(f, factType));
  }

  if (Array.isArray(person.sources) && person.sources.length > 0) {
    out.sources = person.sources.map(expandSourceRef);
  }

  return out;
}

function expandGender(
  gender: string | undefined,
): GedcomXPerson["gender"] | undefined {
  if (!gender || gender === "Unknown") return undefined;
  return { type: URI_PREFIX + gender };
}

function expandName(name: SimplifiedName): GedcomXName {
  const out: GedcomXName = {};
  if (name.id !== undefined) out.id = name.id;
  if (name.preferred === true) out.preferred = true;

  const typeUri = addUri(name.type);
  if (typeUri !== undefined) out.type = typeUri;

  const orderedFields: NamePartKind[] = ["Prefix", "Given", "Surname", "Suffix"];
  const partsToEmit: { type: string; value: string }[] = [];
  const textPieces: string[] = [];

  for (const kind of orderedFields) {
    const field = kind.toLowerCase() as "prefix" | "given" | "surname" | "suffix";
    const value = name[field];
    if (typeof value !== "string" || value.length === 0) continue;
    partsToEmit.push({ type: URI_PREFIX + kind, value });
    textPieces.push(value);
  }

  if (partsToEmit.length > 0) {
    out.nameForms = [
      {
        fullText: textPieces.join(" "),
        parts: partsToEmit,
      },
    ];
  }

  if (Array.isArray(name.sources) && name.sources.length > 0) {
    out.sources = name.sources.map(expandSourceRef);
  }

  return out;
}

function expandFact(fact: SimplifiedFact, factType: FactTypeUri): GedcomXFact {
  const out: GedcomXFact = {};
  if (fact.id !== undefined) out.id = fact.id;

  const typeUri = typeof fact.type === "string" && fact.type !== "" ? factType(fact.type) : undefined;
  if (typeUri !== undefined) out.type = typeUri;

  if (fact.primary === true) out.primary = true;

  if (typeof fact.date === "string") out.date = { original: fact.date };
  if (typeof fact.place === "string") out.place = { original: fact.place };
  if (typeof fact.value === "string" && fact.value.length > 0) out.value = fact.value;

  if (Array.isArray(fact.sources) && fact.sources.length > 0) {
    out.sources = fact.sources.map(expandSourceRef);
  }

  return out;
}

function expandRelationship(
  rel: SimplifiedRelationship,
  factType: FactTypeUri,
): GedcomXRelationship {
  const out: GedcomXRelationship = {};
  if (rel.id !== undefined) out.id = rel.id;
  const typeUri = addUri(rel.type);
  if (typeUri !== undefined) out.type = typeUri;

  if (rel.type === PARENT_CHILD) {
    const p1 = addFragment(rel.parent);
    const p2 = addFragment(rel.child);
    if (p1 !== undefined) out.person1 = { resource: p1 };
    if (p2 !== undefined) out.person2 = { resource: p2 };
  } else {
    const p1 = addFragment(rel.person1);
    const p2 = addFragment(rel.person2);
    if (p1 !== undefined) out.person1 = { resource: p1 };
    if (p2 !== undefined) out.person2 = { resource: p2 };
  }

  // For ParentChild only: if a subtype is set, prepend a subtype-fact to
  // the GedcomX facts[] array. Other facts retain their original order.
  const expandedFacts: GedcomXFact[] = [];
  if (rel.type === PARENT_CHILD && typeof rel.subtype === "string") {
    expandedFacts.push({ type: subtypeToUri(rel.subtype) });
  }
  if (Array.isArray(rel.facts) && rel.facts.length > 0) {
    for (const f of rel.facts) expandedFacts.push(expandFact(f, factType));
  }
  if (expandedFacts.length > 0) out.facts = expandedFacts;

  if (Array.isArray(rel.notes) && rel.notes.length > 0) {
    out.notes = rel.notes.map((text) => ({ text }));
  }

  if (Array.isArray(rel.sources) && rel.sources.length > 0) {
    out.sources = rel.sources.map(expandSourceRef);
  }

  return out;
}

function expandSourceRef(
  ref: SimplifiedSourceReference,
): GedcomXSourceReference {
  const out: GedcomXSourceReference = {};
  const desc = addFragment(ref.ref);
  if (desc !== undefined) out.description = desc;

  const qualifiers: GedcomXQualifier[] = [];
  if (typeof ref.page === "string") {
    qualifiers.push({ name: CITATION_DETAIL, value: ref.page });
  }
  if (Number.isInteger(ref.quality) && (ref.quality as number) >= 0 && (ref.quality as number) <= 3) {
    qualifiers.push({ name: QUALITY_QUALIFIER, value: String(ref.quality) });
  }
  if (qualifiers.length > 0) out.qualifiers = qualifiers;

  return out;
}

function expandSourceDescription(
  desc: SimplifiedSourceDescription,
): GedcomXSourceDescription {
  const out: GedcomXSourceDescription = {};
  if (desc.id !== undefined) out.id = desc.id;

  if (typeof desc.title === "string") out.titles = [{ value: desc.title }];
  if (typeof desc.citation === "string") {
    out.citations = [{ value: desc.citation }];
  }
  if (typeof desc.url === "string") out.about = desc.url;

  return out;
}

function expandPlaceDescription(
  place: SimplifiedPlaceDescription,
): GedcomXPlaceDescription {
  const out: GedcomXPlaceDescription = {};
  if (place.id !== undefined) out.id = place.id;

  if (typeof place.name === "string") out.names = [{ value: place.name }];
  if (typeof place.latitude === "number") out.latitude = place.latitude;
  if (typeof place.longitude === "number") out.longitude = place.longitude;

  return out;
}

// ─── Place standardization (network) ─────────────────────────────────────────
// `toSimplified` populates `standard_place` from FamilySearch's own standardized
// value — raw `place.normalized`, and on a record read the chosen `Interpreted`
// place value (pure). Free-text places that carry neither are standardized
// here, by resolving the place name through the shared place resolver. This is
// the only part of the converter that touches the network; it is best-effort.

const STANDARDIZE_CONCURRENCY = 8;
const STANDARDIZE_SOFT_CAP = 100;

/** Gather every fact (person + relationship) from a simplified document. */
export function collectFacts(doc: SimplifiedGedcomX): SimplifiedFact[] {
  const facts: SimplifiedFact[] = [];
  for (const p of doc.persons ?? []) {
    for (const f of p.facts ?? []) facts.push(f);
  }
  for (const r of doc.relationships ?? []) {
    for (const f of r.facts ?? []) facts.push(f);
  }
  return facts;
}

/**
 * Fill `standard_place` on any fact that has a free-text `place` but no
 * standardized form yet, resolving the place name through the shared resolver.
 * Operates in place. Best-effort:
 *  - dedups identical place strings so each is resolved once ("Ky" ×10 → 1),
 *  - resolves up to 8 distinct places in parallel,
 *  - never throws (a resolver failure just leaves `standard_place` empty),
 *  - caps the distinct places resolved per call and logs the overflow.
 * Pass the facts from across a whole tool response (e.g. all of record_search's
 * entries) so the dedup spans the entire response.
 */
export async function standardizePlaces(
  facts: SimplifiedFact[],
): Promise<void> {
  const needing = facts.filter((f) => f.place && !f.standard_place);
  if (needing.length === 0) return;

  // Dedup by normalized place string -> the facts that share it.
  const groups = new Map<
    string,
    { original: string; facts: SimplifiedFact[] }
  >();
  for (const f of needing) {
    const key = f.place!.trim().toLowerCase().replace(/\s+/g, " ");
    const group = groups.get(key);
    if (group) group.facts.push(f);
    else groups.set(key, { original: f.place!, facts: [f] });
  }

  let distinct = [...groups.values()];
  if (distinct.length > STANDARDIZE_SOFT_CAP) {
    const dropped = distinct.length - STANDARDIZE_SOFT_CAP;
    distinct = distinct.slice(0, STANDARDIZE_SOFT_CAP);
    console.error(
      `[standardizePlaces] ${dropped} distinct place(s) over the soft cap of ` +
        `${STANDARDIZE_SOFT_CAP} left unstandardized`,
    );
  }

  await mapWithConcurrency(
    distinct,
    STANDARDIZE_CONCURRENCY,
    async (group) => {
      let standard: string | null = null;
      try {
        standard = await resolveStandardPlace(group.original);
      } catch {
        standard = null; // resolver is best-effort; never fail the conversion
      }
      if (standard) {
        for (const f of group.facts) {
          // Country-contradiction guard, same check the write paths run
          // (the old research writer errored, the old tree editor cleared and warned). This is a READ
          // path with no warning channel back to the model, so the only option
          // is to omit the value — which matches record_read's rule: leaving
          // standard_place unset is correct, never fabricate a wrong one.
          //
          // Until this existed, the four highest-volume standardisation
          // consumers — record_search, person_read, person_search,
          // person_ancestors — wrote every resolved place unchecked, while both
          // write paths checked. Measured firing rate is low (contradictions are
          // 1.3% of distinct corpus pairs, 0.4% of occurrences, and the ones on
          // record predate the phrase-quote fix), so this is a guard against a
          // class of failure rather than a fix for a live one.
          //
          // This checks only resolver-filled values. A standard_place
          // FamilySearch supplies (pickNormalizedPlace) is deliberately left
          // unchecked and carried through: person_warnings'
          // hasPlaceStandardOtherCountry tag reports that pair to the user
          // instead. Stripping it here would delete the pair the warning
          // surfaces and hide FamilySearch's own error (issue #3976).
          if (
            f.place &&
            countryConsistency(f.place, standard) === "contradiction"
          ) {
            continue;
          }
          f.standard_place = standard;
        }
      }
    },
  );
}

/**
 * `toSimplified` plus a document-level place-standardization pass. Tools that
 * return facts to the model call this (instead of bare `toSimplified`) so the
 * LLM always sees a `standard_place`. Search tools that produce many documents
 * should instead run `standardizePlaces` once over the flattened fact set
 * (`collectFacts` per doc) so dedup spans the whole response.
 */
export async function toSimplifiedStandardized(
  gedcomx: GedcomX,
): Promise<SimplifiedGedcomX> {
  const simplified = toSimplified(gedcomx);
  await standardizePlaces(collectFacts(simplified));
  return simplified;
}
