// Tree persons and their attached records, shared by the tools that resolve a
// person, read what FamilySearch has attached to them, or weigh a link to one.
// A util: it imports no tool module.

import { treePidOfArk } from "./ark.js";
import type { SimplifiedPerson } from "../types/gedcomx.js";
import { RoutineAnswer } from "../tool-result.js";

/**
 * The tree person `personId` names: by tree id first, else (issue #2942) the
 * one person whose FamilySearch link (`ark`) names that id, read by
 * `treePidOfArk` (a `4:1:` ark in any spelling or a tree person URL),
 * compared case-insensitively. init-project keys imported persons `I1`, `I2`…
 * and keeps their FamilySearch id in `ark`, so a caller holding only the
 * FamilySearch id still reaches them. Two persons linked to the same id is a
 * pending merge, not a choice to make silently.
 */
export function findAnchor(persons: SimplifiedPerson[], personId: string): SimplifiedPerson {
  const byId = persons.find((p) => p.id === personId);
  if (byId) return byId;
  const linked = linkedPersons(persons, personId);
  if (linked.length === 1) return linked[0];
  if (linked.length > 1) {
    throw new Error(
      `FamilySearch id '${personId}' is linked to more than one person ` +
        `(${linked.map((p) => p.id).join(", ")}); pass one of those ids.`,
    );
  }
  throw new RoutineAnswer(`Person '${personId}' not found.`);
}

/** Every tree person whose FamilySearch link (`ark`, read by `treePidOfArk`)
 *  names `familySearchId`, compared case-insensitively, in tree order. */
export function linkedPersons<P extends { ark?: unknown }>(persons: P[], familySearchId: string): P[] {
  const wanted = familySearchId.trim().toUpperCase();
  return persons.filter((p) => treePidOfArk(p.ark)?.toUpperCase() === wanted);
}

/** The source refs on a person, its facts and its names, first-seen order,
 *  de-duplicated. Relationship-level refs are not the person's own: most name
 *  the other party (lead, 2026-10-20). */
export function collectSourceRefs(person: any): string[] {
  const refs: string[] = [];
  const take = (sources: unknown): void => {
    if (!Array.isArray(sources)) return;
    for (const s of sources) {
      const ref = s && typeof s === "object" ? (s as any).ref : undefined;
      if (typeof ref === "string" && ref !== "" && !refs.includes(ref)) refs.push(ref);
    }
  };
  take(person?.sources);
  for (const f of Array.isArray(person?.facts) ? person.facts : []) take(f?.sources);
  for (const n of Array.isArray(person?.names) ? person.names : []) take(n?.sources);
  return refs;
}

