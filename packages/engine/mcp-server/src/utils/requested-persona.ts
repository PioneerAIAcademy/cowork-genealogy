// The persona a record_read caller asked for. One spelling, shared by
// record_read's page-image choice and the answer compactor. Imports only
// ./ark.js: staged-compaction.ts uses it, and the eval harness imports that
// module's compiled output in a bare node process, so nothing here may have a
// side effect at import.

import type { SimplifiedGedcomX, SimplifiedPerson } from "../types/gedcomx.js";
import { arkToBareId, toArk } from "./ark.js";

/** The persona whose `id`, or `ark` reduced to its bare id, equals the bare id
 *  of `requestedId`. Undefined when none does, and always for a typed ARK other
 *  than `1:1:`: a `1:2:` record ARK names no persona, and its suffix can equal an
 *  unrelated persona's (#2061, #5332). */
export function findRequestedPersona(
  doc: Pick<SimplifiedGedcomX, "persons">,
  requestedId: string | undefined,
): SimplifiedPerson | undefined {
  if (typeof requestedId !== "string" || requestedId === "") return undefined;
  if (!Array.isArray(doc.persons)) return undefined;
  const type = /^ark:\/61903\/(\d:\d):/.exec(toArk(requestedId))?.[1];
  if (type !== undefined && type !== "1:1") return undefined;
  const wanted = arkToBareId(requestedId);
  return doc.persons.find(
    (pp) =>
      pp?.id === wanted ||
      (typeof pp?.ark === "string" && arkToBareId(pp.ark) === wanted),
  );
}
