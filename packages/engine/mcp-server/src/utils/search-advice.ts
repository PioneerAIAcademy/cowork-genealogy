// What `record_search` adds to an answer to say how to search next: the census
// block, the note on a children search held to one collection or place, the
// note on a surname search that found nobody where surnames are patronymic, the
// note on a child searched by a surname the index may not give the child, and the
// note on a relative's given name held to its exact form.
//
// Every part is computed from the call's own arguments and the answer's counts,
// so the tool and the eval mock run this one function and cannot disagree.

import { censusNote, type CensusNote, type CensusNoteInput } from "./census-note.js";
import { PATRONYMIC_ABBREVIATIONS, patronymicVariants, searchFoundNobody } from "./surname-variant-hints.js";

export interface ChildrenSearchNote {
  /** The arguments that hold the search to one source or place. */
  heldBy: string[];
  note: string;
}

export interface PatronymicSearchNote {
  /** The surname the search carried. */
  searched: string;
  note: string;
}

export interface ChildSurnameNote {
  /** The surname the search carried. */
  searched: string;
  note: string;
}

export interface ExactRelativeNameNote {
  /** The `*GivenNameExact` arguments the search set with that given name, then the
   *  parents' `*SurnameExact` arguments the tool left off. */
  flags: string[];
  /** Those of `flags` the tool did not send, because the search looks for a parent's children. */
  leftOff?: string[];
  note: string;
}

export interface SearchAdvice {
  census?: CensusNote;
  exactRelativeName?: ExactRelativeNameNote;
  childrenSearch?: ChildrenSearchNote;
  patronymicSearch?: PatronymicSearchNote;
  childSurname?: ChildSurnameNote;
}

/** The keys of `SearchAdvice`, in the order they are serialized before `results`. */
export const SEARCH_ADVICE_KEYS = ["patronymicSearch", "childSurname", "exactRelativeName", "childrenSearch", "census"] as const;

export type SearchAdviceInput = CensusNoteInput & Record<string, unknown>;

export interface SearchCounts {
  totalMatches?: unknown;
  ranked?: { subjectResolvable?: unknown } | null;
}

const EVENTS = ["birth", "death", "marriage", "residence", "any"] as const;
const PARENTS = ["father", "mother", "parent"] as const;

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

function namesAny(input: SearchAdviceInput, roles: readonly string[]): boolean {
  return roles.some((r) => text(input[`${r}GivenName`]) !== undefined || text(input[`${r}Surname`]) !== undefined);
}

/**
 * The note on a search that names a parent and no child and is held to one
 * collection, batch or place, or `undefined`. It fires whatever the search
 * returned: the children it did not return are the ones filed elsewhere.
 */
export function childrenSearchNote(input: SearchAdviceInput): ChildrenSearchNote | undefined {
  if (!namesAny(input, PARENTS) || text(input.givenName) !== undefined) return undefined;
  const heldBy = [
    ...(["collectionId", "batchNumber"] as const).filter((k) => text(input[k]) !== undefined),
    ...EVENTS.map((e) => `${e}Place`).filter((k) => text(input[k]) !== undefined),
  ];
  if (heldBy.length === 0) return undefined;
  return {
    heldBy,
    note:
      "This search names a parent and no child, and is held to " +
      heldBy.map((k) => `\`${k}\``).join(", ") +
      ". A couple's children are indexed across collections and places.",
  };
}

export const CHILD_SURNAME_NOTE =
  "This search carries `surname` and names a parent. `surname` drops every record whose searched " +
  "person has no surname, and a baptism or birth entry often gives the child only a given name, " +
  "with the family name on the parent, so those entries are not in this answer whatever it returned.";

/** The `recordType` values whose records include births and baptisms. */
const BIRTH_RECORD_TYPES: ReadonlySet<string> = new Set(["birth", "vital_record", "church"]);

/**
 * The note on a search that carries `surname` and names a parent, with no
 * `recordType` or one that holds births, or `undefined`. It fires whatever the
 * search returned: the records `surname` drops are never counted.
 */
export function childSurnameNote(input: SearchAdviceInput): ChildSurnameNote | undefined {
  const surname = text(input.surname);
  if (!surname || !namesAny(input, PARENTS)) return undefined;
  const recordType = text(input.recordType);
  if (recordType !== undefined && !BIRTH_RECORD_TYPES.has(recordType)) return undefined;
  return { searched: surname, note: CHILD_SURNAME_NOTE };
}

/** The relatives whose given name a search can hold to its exact form. */
const RELATIVES = ["father", "mother", "parent", "spouse"] as const;

export const EXACT_RELATIVE_NAME_NOTE =
  "Exact keeps only records that give this relative exactly this given name, so a record that gives " +
  "a middle name or initial as well (`Mary A.` for `Mary`) is not in this answer whatever it returned.";

export const EXACT_PARENT_NAME_LEFT_OFF_NOTE =
  "Exact would keep only records that give the parent exactly this given name, and a child's record " +
  "often gives a middle name or initial as well (`Mary A.` for `Mary`), so this answer holds the " +
  "records that give the name with or without one.";

export const EXACT_PARENT_SURNAME_LEFT_OFF_NOTE =
  "Exact would keep only records that spell the parent's family name exactly so, and a child's record " +
  "often spells it another way (a misspelling, or a patronymic indexed another way), so this answer " +
  "holds the records that spell it either way.";

const exactFlagsSet = (
  input: SearchAdviceInput,
  roles: readonly string[],
  part: "GivenName" | "Surname" = "GivenName",
): string[] =>
  roles
    .filter((r) => input[`${r}${part}Exact`] === true && text(input[`${r}${part}`]) !== undefined)
    .map((r) => `${r}${part}Exact`);

/** The search names a parent and no child: it looks for that parent's children. */
const looksForChildren = (input: SearchAdviceInput): boolean =>
  namesAny(input, PARENTS) && text(input.givenName) === undefined;

/**
 * The father's, mother's and parent's `*GivenNameExact` and `*SurnameExact`
 * arguments `record_search` does not send, because the search names a parent and
 * no child; empty otherwise.
 */
export function exactFlagsLeftOff(input: SearchAdviceInput): string[] {
  return looksForChildren(input)
    ? [...exactFlagsSet(input, PARENTS), ...exactFlagsSet(input, PARENTS, "Surname")]
    : [];
}

const quoted = (flags: string[]): string => flags.map((f) => `\`${f}\``).join(", ");

/**
 * The note on a search that sets `fatherGivenNameExact`, `motherGivenNameExact`,
 * `parentGivenNameExact` or `spouseGivenNameExact` with that given name, or a
 * parent's `*SurnameExact` the tool left off, or `undefined`: which of them the
 * tool left off and which it sent, and what each means for the answer. It fires
 * whatever the search returned.
 */
export function exactRelativeNameNote(input: SearchAdviceInput): ExactRelativeNameNote | undefined {
  const leftOff = exactFlagsLeftOff(input);
  const surnamesLeftOff = leftOff.filter((f) => f.endsWith("SurnameExact"));
  const flags = [...exactFlagsSet(input, RELATIVES), ...surnamesLeftOff];
  if (flags.length === 0) return undefined;
  const sent = flags.filter((f) => !leftOff.includes(f));
  const parts: string[] = [];
  if (leftOff.length > 0) {
    parts.push(`This search names a parent and no child, so ${quoted(leftOff)} was not sent.`);
    if (leftOff.length > surnamesLeftOff.length) parts.push(EXACT_PARENT_NAME_LEFT_OFF_NOTE);
    if (surnamesLeftOff.length > 0) parts.push(EXACT_PARENT_SURNAME_LEFT_OFF_NOTE);
  }
  if (sent.length > 0) parts.push(`This search sets ${quoted(sent)}. ${EXACT_RELATIVE_NAME_NOTE}`);
  return { flags, ...(leftOff.length > 0 ? { leftOff } : {}), note: parts.join(" ") };
}

/** The surname ends in an abbreviation of -datter/-dotter after the genitive s:
 *  "Halsteinsdr", "Persdtr", "Olsd". */
function isAbbreviatedPatronymic(surname: string): boolean {
  const lower = surname.toLowerCase();
  const endings = new Set(Object.values(PATRONYMIC_ABBREVIATIONS).flat());
  return [...endings].some((a) => lower.length > a.length + 2 && lower.endsWith(`s${a}`));
}

/** Countries whose records index people under patronymics (lead, 2026-11-12). */
export const PATRONYMIC_COUNTRIES: readonly string[] = ["norway", "sweden"];

export const PATRONYMIC_SEARCH_NOTE =
  "This search carried a surname and found nobody. In these records the surname is a patronymic that " +
  "changes each generation, or a farm or emigrant name taken later, so the index may hold this person " +
  "under a surname you cannot guess.";

function searchedCountries(input: SearchAdviceInput): string[] {
  const places = [text(input.recordCountry), ...EVENTS.map((e) => text(input[`${e}Place`]))];
  return places
    .filter((p): p is string => p !== undefined)
    .map((p) => (p.split(",").pop() as string).trim().toLowerCase());
}

/**
 * The note on a search that carried a surname, found nobody, and was scoped to
 * a country in `PATRONYMIC_COUNTRIES` by `recordCountry` or by the last segment
 * of a place; `undefined` otherwise. A -datter/-dotter surname is left to
 * `surnameVariantHints`, which names the forms to try in the same field, and so
 * is one of those abbreviated forms ("Halsteinsd"): the caller is already
 * working that hint's list.
 */
export function patronymicSearchNote(input: SearchAdviceInput, out: SearchCounts): PatronymicSearchNote | undefined {
  const surname = text(input.surname);
  if (!surname || !searchFoundNobody(out)) return undefined;
  if (patronymicVariants(surname).length > 0 || isAbbreviatedPatronymic(surname)) return undefined;
  if (!searchedCountries(input).some((c) => PATRONYMIC_COUNTRIES.includes(c))) return undefined;
  return { searched: surname, note: PATRONYMIC_SEARCH_NOTE };
}

/** Everything `record_search` adds to one answer; an empty object when nothing applies. */
export function searchAdvice(input: SearchAdviceInput, out: SearchCounts = {}): SearchAdvice {
  const advice: SearchAdvice = {};
  const patronymic = patronymicSearchNote(input, out);
  if (patronymic) advice.patronymicSearch = patronymic;
  const childSurname = childSurnameNote(input);
  if (childSurname) advice.childSurname = childSurname;
  const exactRelativeName = exactRelativeNameNote(input);
  if (exactRelativeName) advice.exactRelativeName = exactRelativeName;
  const children = childrenSearchNote(input);
  if (children) advice.childrenSearch = children;
  const census = censusNote(input);
  if (census) advice.census = census;
  return advice;
}
