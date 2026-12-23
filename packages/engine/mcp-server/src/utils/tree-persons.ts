// `treePersons` — the Family Tree people a `record_search` for a named person's
// death or burial matches, from one `person_search` call the tool makes itself.
//
// The tree can hold one person twice: under the name a family knew her by, and,
// added from her death record, under the surname she died with. A widow who
// married again is indexed at her death under her last husband's surname, so a
// record search under the name she is known by does not reach it; the second
// tree person, found by the same name, birth and death, does, and holds the
// death. Measured on a comparison test (2026-12-21): four record searches its
// runs sent put the second tree person 1st to 3rd in the tree search below.
// The same fact written in two skills, and as an advice note on this tool,
// changed no run: 0 of 3 each time.

import type { PersonSearchInput, PersonSearchToolResponse } from "../types/person-search.js";

export const TREE_PERSONS_COUNT = 5;

export const TREE_PERSONS_NOTE =
  "Family Tree people with this search's name, birth and death, from the tree, not the records. " +
  "The tree can hold one person under two IDs.";

export interface TreePerson {
  personId: string;
  name?: string;
  birth?: string;
  death?: string;
}

export interface TreePersons {
  note: string;
  persons: TreePerson[];
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const year = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** The `recordType` values that hold deaths and burials. */
const DEATH_RECORD_TYPES: ReadonlySet<string> = new Set(["death", "cemetery"]);

/**
 * The `person_search` input for a record search's tree people, or `undefined`
 * when it gets none: the search must name a person (`givenName` and `surname`)
 * and look for a death or burial, by a death or cemetery `recordType`, or, with
 * no `recordType`, by a death year or place. The tree search keeps the name, the
 * sex, the birth years and place, and the death years and place; a search held
 * to a state by `recordSubdivision` and `recordCountry` gives that as the death
 * place. A later page (`offset` above 0) gets none.
 */
export function treePersonsSearchInput(input: Record<string, unknown>): PersonSearchInput | undefined {
  const givenName = text(input.givenName);
  const surname = text(input.surname);
  if (!givenName || !surname) return undefined;
  if ((year(input.offset) ?? 0) > 0) return undefined;
  const recordType = text(input.recordType);
  const deathYearFrom = year(input.deathYearFrom);
  const deathYearTo = year(input.deathYearTo);
  const subdivision = text(input.recordSubdivision);
  const country = text(input.recordCountry);
  const deathPlace = text(input.deathPlace) ?? (subdivision && country ? `${subdivision}, ${country}` : undefined);
  const forDeath =
    recordType !== undefined
      ? DEATH_RECORD_TYPES.has(recordType)
      : deathYearFrom !== undefined || deathYearTo !== undefined || text(input.deathPlace) !== undefined;
  if (!forDeath) return undefined;

  const out: PersonSearchInput = { givenName, surname, count: TREE_PERSONS_COUNT };
  const sex = text(input.sex);
  if (sex) out.sex = sex;
  const birthYearFrom = year(input.birthYearFrom);
  const birthYearTo = year(input.birthYearTo);
  if (birthYearFrom !== undefined && birthYearTo !== undefined) {
    out.birthYearFrom = birthYearFrom;
    out.birthYearTo = birthYearTo;
  }
  const birthPlace = text(input.birthPlace);
  if (birthPlace) out.birthPlace = birthPlace;
  if (deathYearFrom !== undefined && deathYearTo !== undefined) {
    out.deathYearFrom = deathYearFrom;
    out.deathYearTo = deathYearTo;
  }
  if (deathPlace) out.deathPlace = deathPlace;
  return out;
}

interface FactLike {
  type?: unknown;
  date?: unknown;
  place?: unknown;
  standard_date?: unknown;
  standard_place?: unknown;
}

function factText(facts: FactLike[], type: string): string | undefined {
  const fact = facts.find((f) => f.type === type);
  if (!fact) return undefined;
  const parts = [text(fact.date) ?? text(fact.standard_date), text(fact.standard_place) ?? text(fact.place)].filter(
    (p): p is string => p !== undefined,
  );
  return parts.length > 0 ? parts.join(", ") : undefined;
}

/** The `treePersons` block for a `person_search` answer, or `undefined` when it holds nobody. */
export function treePersonsBlock(answer: Pick<PersonSearchToolResponse, "results">): TreePersons | undefined {
  const persons: TreePerson[] = [];
  for (const row of answer.results ?? []) {
    if (!text(row.personId)) continue;
    const person = (row.gedcomx?.persons ?? []).find((p) => p.id === row.personId) ?? row.gedcomx?.persons?.[0];
    const names = (person?.names ?? []) as { preferred?: boolean; given?: string; surname?: string; full?: string }[];
    const preferred = names.find((n) => n.preferred) ?? names[0];
    const name =
      text(preferred?.full) ?? ([text(preferred?.given), text(preferred?.surname)].filter(Boolean).join(" ") || undefined);
    const facts = (person?.facts ?? []) as FactLike[];
    const entry: TreePerson = { personId: row.personId };
    if (name) entry.name = name;
    const birth = factText(facts, "Birth");
    if (birth) entry.birth = birth;
    const death = factText(facts, "Death");
    if (death) entry.death = death;
    persons.push(entry);
  }
  return persons.length > 0 ? { note: TREE_PERSONS_NOTE, persons } : undefined;
}
