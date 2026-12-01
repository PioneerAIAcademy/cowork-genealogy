// Which party of a record a two-party assertion's link is about. Lifted out of
// research-append.ts so the evidence view reads a relationship's direction with
// the same rule the namesake cap reads it.

import type { PersonLink } from "./attached-births.js";

/** How a gate reads an assertion's record and party, and whether it names a
 *  second person. */
export interface PartyKeys {
  recordOf: (a: any) => unknown;
  partyOf: (a: any) => unknown;
  twoParty: (a: any) => boolean;
}

/** Whether `linked`, a two-party assertion, is about its OWN party when linked
 *  to `entry.person_id`: true when some other link ties a one-party assertion of
 *  the same record and the same party to that same person. `keys` says how
 *  record and party are read. */
export function ownPartyLinkedTo(
  linked: any,
  entry: any,
  recordId: unknown,
  assertionById: ReadonlyMap<string, any>,
  personLinks: ReadonlyArray<PersonLink> | undefined,
  keys: PartyKeys,
): boolean {
  if (!personLinks || personLinks.length === 0) return false;
  const party = keys.partyOf(linked);
  if (party === null) return false;
  return personLinks.some((l) => {
    if (l.person_id !== entry.person_id || l.assertion_id === entry.assertion_id) return false;
    const other = assertionById.get(l.assertion_id);
    if (!other) return false;
    if (keys.twoParty(other)) return false;
    return keys.recordOf(other) === recordId && keys.partyOf(other) === party;
  });
}
