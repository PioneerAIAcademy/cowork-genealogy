// record-index-fields — the per-persona index fields a FamilySearch record
// carries in its RAW GedcomX `fields[]`, and the persona's census place as
// FamilySearch sends it, lifted onto the staged sidecar so the code extractor
// can read them. Also `rootFieldText`, the reader for the record's ROOT
// `fields[]` that `record_search` (batch number) and `record_read` (film number)
// share.
//
// WHY THIS EXISTS. `toSimplified` drops `fields[]` entirely (it maps persons,
// names, facts, sources and places and nothing else), and `fields[]` is where a
// census keeps the two things a role rule needs: which person is the head, and
// what order the household was enumerated in. Adding them to simplified GedcomX
// was rejected — that is a tree-schema change with its own multi-site edit list
// (CLAUDE.md at the old-server tag, "Tree-schema (simplified-GedcomX) change") for
// data no tree person should ever carry. So they ride on the STAGED RESULT,
// beside `gedcomx`, the same way `record-search.ts` already lifts `batchNumber` and `role`.
//
// WHY ONLY `record_read` LIFTS THEM. A `record_search` response populates
// `fields[]` for the SEARCHED persona only — every co-resident comes back with
// names and facts and `fields: (none)`. Measured across three census collections
// in `dev/probe-census-persona-fields.ts`: 1 of 6, 1 of 8 and 1 of 4 personas
// carried fields from search, against 6/6, 8/8 and 4/4 from the raw
// `record_read` body. A search sidecar therefore cannot feed a per-person role
// rule, which is why the extractor takes a `record_read` sidecar (lead ruling
// 2026-09-28) and why there is no search-side lift.
//
// CASING: camelCase, matching its neighbours on the staged element (`recordId`,
// `primaryId`, `batchNumber`, `role`). The staged result is a tool response
// persisted verbatim, not a hand-authored project document — CLAUDE.md's
// snake_case rule covers `research.json` and simplified GedcomX, and a lone
// snake_case key among camelCase neighbours is the mistake that rule exists to
// prevent.

/** The raw-GedcomX label ids this module reads. Each is a `labelId` on a
 *  `fields[].values[]` entry hanging off a PERSON (not the root, not a fact).
 *
 *  Presence is per collection and NOT uniform — the whole reason the census
 *  year table is hard-coded rather than read. Measured presence, one household
 *  per collection (`dev/probe-census-persona-fields.ts`):
 *
 *    label                      US 1880   US 1850   E&W 1861
 *    PR_RELATIONSHIP_TO_HEAD      6/6       0/8       4/4
 *    SOURCE_PERSON_NBR_ORIG       6/6       0/8       0/4
 *    PR_EXT_LINE_NBR_ORIG         6/6       0/8       0/4
 *    SOURCE_HOUSEHOLD_ID_ORIG     6/6       8/8       4/4
 *    FS_SORT_KEY                  6/6       8/8       4/4
 */
const LABELS = {
  relationshipToHead: ["PR_RELATIONSHIP_TO_HEAD", "PR_RELATIONSHIP_TO_HEAD_ORIG"],
  sortKey: ["FS_SORT_KEY"],
  personNbr: ["SOURCE_PERSON_NBR_ORIG", "SOURCE_PERSON_NBR"],
  lineNbr: ["PR_EXT_LINE_NBR_ORIG", "PR_EXT_LINE_NBR"],
  householdId: ["SOURCE_HOUSEHOLD_ID_ORIG", "SOURCE_HOUSEHOLD_ID"],
  age: ["PR_AGE", "PR_AGE_ORIG", "SP_AGE", "SP_AGE_ORIG"],
  fatherBirthPlace: ["PR_FTHR_BIR_PLACE", "PR_FTHR_BIR_PLACE_ORIG"],
  motherBirthPlace: ["PR_MTHR_BIR_PLACE", "PR_MTHR_BIR_PLACE_ORIG"],
  yearsMarried: ["PR_CNT_YEARS_MARRIED", "PR_CNT_YEARS_MARRIED_ORIG"],
  childCount: ["PR_CNT_CHILDREN", "PR_CNT_CHILDREN_ORIG"],
  livingChildCount: ["PR_CNT_LIVING_CHILDREN", "PR_CNT_LIVING_CHILDREN_ORIG"],
} as const;

/**
 * One persona's index fields. Every field is optional: no collection carries
 * all of them, and a consumer that assumes otherwise is reading a US-1880 shape
 * onto an 1850 record.
 */
export interface PersonaIndexFields {
  /** The relationship-to-head string AS INDEXED, normalized spelling preferred
   *  (`Dau` → `Daughter`; the probe observed both on one record).
   *
   *  **Presence does NOT mean the schedule had a relationship column.** The
   *  1870 US census has no such column, yet FamilySearch's index supplies
   *  `"Head"` on 8 of 8 probed records. Whether the column existed is decided
   *  by jurisdiction and year, never by reading this field — see the year table
   *  in `record-extract.ts`. */
  relationshipToHead?: string;
  /** The enumeration order key. Present on every probed record (24/24 across US
   *  1850/1860/1870), where `personNbr` and `lineNbr` are not. Ends in a
   *  zero-padded person ordinal. */
  sortKey?: string;
  /** Person number within the source page. US 1880 only, of the probed set. */
  personNbr?: string;
  /** Line number on the schedule. US 1880 only, of the probed set. */
  lineNbr?: string;
  /** Groups co-residents. A record can hold more than one household, so roles
   *  are assigned per household and not per record. */
  householdId?: string;
  age?: string;
  fatherBirthPlace?: string;
  motherBirthPlace?: string;
  /** Years married, children, and children living, as indexed: text, and `"0"`
   *  is a value, not a blank. */
  yearsMarried?: string;
  childCount?: string;
  livingChildCount?: string;
  /** The place of the persona's first census fact as FamilySearch sends it
   *  (`place.original`). Not a `fields[]` value: the census relationship-column
   *  decision reads it, because `record_read` may replace that fact's `place`
   *  and `standard_place` with texts that name the jurisdiction differently. */
  censusPlace?: string;
}

/**
 * The text of a raw GedcomX document's ROOT `fields[]` value labelled `labelId`,
 * first non-blank match wins. FamilySearch hangs the entry's indexing data here:
 * batch number (`FS_UDE_BATCH_NBR`), digital film number (`FS_DIGITAL_FILM_NBR`),
 * record group, sort key.
 *
 * Matched on `labelId` ALONE, never on the `type` URI. The type suffix of the
 * batch field is spelled BOTH `UdeBatchNbr` and `UdeBatchNumber` depending on
 * the collection (`q.batchNumber=B01883-5` and an English IGI batch return the
 * former; collection 1494474 and `q.batchNumber=8317102` the latter), with
 * nothing caller-visible to predict it from, while `labelId` was the same on
 * every record measured (`dev/probe-batch-field.ts`). Keying on a type spelling
 * misses silently: a value present upstream and unread here looks like none.
 *
 * Reads only the ROOT array: pass the document, never a person. `fields` also
 * appears on persons, names, facts and places with other content — a persona
 * carries `FS_FILM_NBR`, the old microfilm number, which `image_search` cannot
 * take and which `record_read` must never return as the film.
 */
export function rootFieldText(
  gedcomx: object | undefined,
  labelId: string,
): string | undefined {
  return readLabel(gedcomx, [labelId]);
}

/**
 * The text of one persona's own `fields[]` value labelled `labelId`, the persona
 * found on the raw record by its id (as `sourceLocatorOf` finds it). Undefined
 * when there is no id, no such persona, or no such value. US 1920 to 1950 and
 * England 1911 index each person's own `SOURCE_LINE_NBR_ORIG` here, where the
 * root carries none or only one person's.
 */
export function personaFieldText(
  rawBody: unknown,
  personaId: string | undefined,
  labelId: string,
): string | undefined {
  if (!personaId) return undefined;
  const persons = (rawBody as { persons?: unknown })?.persons;
  if (!Array.isArray(persons)) return undefined;
  const persona = persons.find((p) => (p as { id?: unknown })?.id === personaId);
  return readLabel(persona, [labelId]);
}

/** Read one label off a raw object's own `fields[]` (a person, or the document
 *  root via `rootFieldText`), first match wins. */
function readLabel(person: unknown, labels: readonly string[]): string | undefined {
  const fields = (person as { fields?: unknown })?.fields;
  if (!Array.isArray(fields)) return undefined;
  for (const label of labels) {
    for (const field of fields) {
      const values = (field as { values?: unknown })?.values;
      if (!Array.isArray(values)) continue;
      for (const value of values) {
        const v = value as { labelId?: unknown; text?: unknown };
        if (v?.labelId === label && typeof v.text === "string" && v.text.trim() !== "") {
          return v.text;
        }
      }
    }
  }
  return undefined;
}

/**
 * Whether a raw record is a census household: two or more personas, any of
 * them carrying a household field (relationship to head, or household id).
 * Where its personas carry no line of their own, its ROOT
 * `SOURCE_LINE_NBR_ORIG` is one line for the whole record, the same whichever
 * persona is read, so it is not each persona's line. Measured 2026-12-17: a
 * 1900 household of four on lines 40 to 43 gave 41 for all four, and a
 * 100-person lodging-house record gave 100 for a lodger on line 2. A register
 * entry (a baptism: child and parents) carries neither field, and its root line
 * is the entry's; so is a one-person record's, whatever fields it carries.
 */
export function recordHasHousehold(rawBody: unknown): boolean {
  const persons = (rawBody as { persons?: unknown })?.persons;
  if (!Array.isArray(persons) || persons.length < 2) return false;
  const labels = [...LABELS.relationshipToHead, ...LABELS.householdId];
  return persons.some((p) => readLabel(p, labels) !== undefined);
}

/** Where a record sits in its original publication, as FamilySearch indexed it:
 *  what a citation needs beside the film (`record-read-tool-spec.md` §4). */
export interface SourceLocator {
  /** The microfilm publication's number (`EXT_PUB_NBR_ORIG`): a US census's NARA
   *  `T9`, `M593`. */
  publication?: string;
  /** The roll within that publication (`EXT_FILM_NBR_ORIG`), leading zeros
   *  dropped (`0708` is roll `708`). Only with `publication`: without one the
   *  label is some other original film number, which no citation calls a roll. */
  roll?: string;
  /** The sheet: `SOURCE_SHEET_NBR_ORIG` with the letter `SOURCE_SHEET_LTR_ORIG`
   *  after it (`297` and `C` give `297C`), as the 1880 census numbers its sheets. */
  sheet?: string;
  /** The register or index volume, as indexed (`4A`, `10B`, `16`): `VOLUME_LABELS`. */
  volume?: string;
  /** The page (`PAGE_LABELS`). */
  page?: string;
  /** The registration quarter of a civil registration index entry, as indexed
   *  (`Oct-Nov-Dec`): `registrationQuarter`. */
  quarter?: string;
}

/** The labels one index volume goes under. The England and Wales marriage index
 *  alone uses three of them, and the Irish index a fourth (read live 2026-12-16). */
const VOLUME_LABELS = [
  "SOURCE_VOLUME_ORIG",
  "SOURCE_VOLUME_NBR_LTR_ORIG",
  "SOURCE_VOLUME_NBR_ORIG",
  "SOURCE_VOLUME",
] as const;

const PAGE_LABELS = ["SOURCE_PAGE_NBR_ORIG", "SOURCE_PAGE"] as const;

/** The root's `EVENT_REG_QTR`: its own label on some entries, and on others a key
 *  of the JSON object in an `FS_UNSUPPORTED` value, which a field can hold more
 *  than one of. Text that is not such an object is passed over. */
function registrationQuarter(rawBody: unknown): string | undefined {
  const own = readLabel(rawBody, ["EVENT_REG_QTR"])?.trim();
  if (own) return own;
  const fields = (rawBody as { fields?: unknown })?.fields;
  if (!Array.isArray(fields)) return undefined;
  for (const field of fields) {
    const values = (field as { values?: unknown })?.values;
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      const v = value as { labelId?: unknown; text?: unknown };
      if (v?.labelId !== "FS_UNSUPPORTED" || typeof v.text !== "string") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(v.text);
      } catch {
        continue;
      }
      const quarter = (parsed as { EVENT_REG_QTR?: unknown } | null)?.EVENT_REG_QTR;
      if (typeof quarter === "string" && quarter.trim()) return quarter.trim();
    }
  }
  return undefined;
}

/**
 * The publication, roll, sheet, volume, page and quarter a record's index
 * carries, for a citation. `publication`, `roll` and `quarter` are on the ROOT
 * `fields[]`; `sheet`, `volume` and `page` are on a persona in a census and on the root in a register, so they are
 * read from the requested persona first, then the root, then the other
 * personas in order (a volume only from the page's source, the root, or the
 * requested persona when the page is the root's): a household can run onto a second sheet, and the persona
 * asked for is the one whose own sheet counts. A persona's own `fields[]` that
 * names none falls through to the next, and a blank value is none.
 *
 * Returns `undefined` when the record indexes none of them, which is most
 * collections (measured 2026-12-15 on 20 live records: only the NARA censuses
 * carried a publication, and a register carried a page or nothing).
 */
export function sourceLocatorOf(
  rawBody: unknown,
  requestedPersonaId?: string,
): SourceLocator | undefined {
  const persons = ((rawBody as { persons?: unknown })?.persons ?? []) as unknown[];
  const list = Array.isArray(persons) ? persons : [];
  const requested = requestedPersonaId
    ? list.find((p) => (p as { id?: unknown })?.id === requestedPersonaId)
    : undefined;
  const sources = [requested, rawBody, ...list.filter((p) => p !== requested)];
  const first = (from: unknown[], labels: readonly string[]): string | undefined => {
    for (const source of from) {
      const text = readLabel(source, labels)?.trim();
      if (text) return text;
    }
    return undefined;
  };

  const publication = readLabel(rawBody, ["EXT_PUB_NBR_ORIG"])?.trim();
  const rollText = publication ? readLabel(rawBody, ["EXT_FILM_NBR_ORIG"])?.trim() : undefined;
  const roll = rollText && /^\d+$/.test(rollText) ? rollText.replace(/^0+(?=\d)/, "") : rollText;
  // The letter comes from the same source as the number: two personas on
  // different sheets must not lend each other a letter.
  const sheetSource = sources.find((s) => readLabel(s, ["SOURCE_SHEET_NBR_ORIG"])?.trim());
  const sheetNumber = readLabel(sheetSource, ["SOURCE_SHEET_NBR_ORIG"])?.trim();
  const sheetLetter = readLabel(sheetSource, ["SOURCE_SHEET_LTR_ORIG"])?.trim();
  // One label through every source before the next, so `SOURCE_PAGE` never
  // displaces a `SOURCE_PAGE_NBR_ORIG`.
  const pageLabel = PAGE_LABELS.find((label) => first(sources, [label]));
  const pageSource = pageLabel && sources.find((s) => readLabel(s, [pageLabel])?.trim());
  const page = pageLabel && first([pageSource], [pageLabel]);
  // The volume goes with that page: from the same source, or between the root and
  // the persona. Two personas must not lend each other one.
  const volumeSources = !page ? sources : pageSource === rawBody ? [rawBody, requested] : [pageSource, rawBody];
  const volume = first(volumeSources, VOLUME_LABELS);
  const quarter = registrationQuarter(rawBody);

  const out: SourceLocator = {
    ...(publication ? { publication } : {}),
    ...(roll ? { roll } : {}),
    ...(sheetNumber ? { sheet: `${sheetNumber}${sheetLetter ?? ""}` } : {}),
    ...(volume ? { volume } : {}),
    ...(page ? { page } : {}),
    ...(quarter ? { quarter } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Lift one raw person's index fields, or `undefined` when it carries none.
 *  Returning `undefined` rather than `{}` keeps the staged envelope free of
 *  empty objects for the persona-less majority of record types. */
export function personaIndexFields(person: unknown): PersonaIndexFields | undefined {
  const out: PersonaIndexFields = {};
  let any = false;
  for (const [key, labels] of Object.entries(LABELS)) {
    const v = readLabel(person, labels);
    if (v !== undefined) {
      (out as Record<string, string>)[key] = v;
      any = true;
    }
  }
  const facts = (person as { facts?: unknown })?.facts;
  const census = (Array.isArray(facts) ? facts : []).find((f) =>
    /census/i.test(String((f as { type?: unknown })?.type ?? "")),
  ) as { place?: { original?: unknown } } | undefined;
  const censusPlace = census?.place?.original;
  if (typeof censusPlace === "string" && censusPlace.trim() !== "") {
    out.censusPlace = censusPlace;
    any = true;
  }
  return any ? out : undefined;
}

/**
 * Lift every persona's index fields off a RAW GedcomX body, keyed by the
 * person's `id` so the result joins straight onto `gedcomx.persons[].id` in the
 * simplified document staged beside it.
 *
 * Returns `undefined` when no person carried anything, so a record type with no
 * index fields stages exactly what it staged before this existed.
 */
export function recordIndexFields(
  rawBody: unknown,
): Record<string, PersonaIndexFields> | undefined {
  const persons = (rawBody as { persons?: unknown })?.persons;
  if (!Array.isArray(persons)) return undefined;
  const out: Record<string, PersonaIndexFields> = {};
  let any = false;
  for (const p of persons) {
    const id = (p as { id?: unknown })?.id;
    if (typeof id !== "string" || id === "") continue;
    const fields = personaIndexFields(p);
    if (fields) {
      out[id] = fields;
      any = true;
    }
  }
  return any ? out : undefined;
}
