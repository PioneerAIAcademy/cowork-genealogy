// What was taken off a Family Tree person: the relatives detached and the sources
// removed, read from the person's change log. `person_read` returns it as
// `removedFromTree`, a list of leads: a parent detached for want of a source is often
// the right parent, and the change log is the only place the tree still names them.

import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import type { RemovedFromTree } from "../types/person-read.js";
import { fsFetch } from "./fs-fetch.js";
import { TREE_PERSONS_BASE } from "./tree-person-status.js";

const CHANGES_ACCEPT = "application/x-gedcomx-atom+json";
const CHANGES_READ_TIMEOUT_MS = 10_000;

const DELETE = "http://familysearch.org/v1/Delete";
const RELATIONSHIP_MODIFIERS = new Set([
  "http://familysearch.org/v1/ChildAndParentsRelationship",
  "http://gedcomx.org/Couple",
]);
const SOURCE_REFERENCE = "http://gedcomx.org/SourceReference";
/** A link removed because a duplicate was merged: FamilySearch's own merge text, or a
 *  maker's "duplicate". The survivor is still linked, so it is no relative lost. */
const MERGE_REASON = /same person as|\bduplicate/i;

interface ResourceRef {
  resourceId?: string;
}

interface ChangeInfo {
  operation?: string;
  objectType?: string;
  objectModifier?: string;
  reason?: string;
  removed?: ResourceRef;
}

interface ChangeRelationship {
  id?: string;
  child?: ResourceRef;
  parent1?: ResourceRef;
  parent2?: ResourceRef;
  person1?: ResourceRef;
  person2?: ResourceRef;
}

interface ChangeEntry {
  title?: string;
  updated?: number;
  changeInfo?: ChangeInfo[];
  content?: {
    gedcomx?: {
      persons?: Array<{ sources?: Array<{ descriptionId?: string }> }>;
      relationships?: ChangeRelationship[];
      "child-and-parents-relationships"?: ChangeRelationship[];
    };
  };
}

export interface ChangeLog {
  entries?: ChangeEntry[];
}

/** One removal before its source is looked up: `descriptionId` in place of `source`. */
export type RemovalDraft = Omit<RemovedFromTree, "source"> & { descriptionId?: string };

const day = (ms: number | undefined): string | undefined =>
  typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : undefined;

const endsOf = (r: ChangeRelationship): string[] =>
  [r.child, r.parent1, r.parent2, r.person1, r.person2]
    .map((e) => e?.resourceId)
    .filter((id): id is string => typeof id === "string" && id !== "");

/**
 * The removals in one page of a person's change log, newest first.
 *
 * - A deleted relationship (a child-and-parents relationship, a parent taken off one, or a
 *   couple) gives the people it joined who are not in `current`, the people the tree
 *   still shows with the subject. One whose people are all still there gives nothing: a
 *   duplicate relationship tidied away, not a relative lost. Nor does one removed for a
 *   merge (`MERGE_REASON`).
 * - A deleted source reference gives its description id, to be looked up for a title.
 *
 * Pure. Anything malformed is skipped, never thrown.
 */
export function removalsFrom(log: ChangeLog, subjectId: string, current: Set<string>): RemovalDraft[] {
  const out: RemovalDraft[] = [];
  for (const entry of Array.isArray(log?.entries) ? log.entries : []) {
    for (const info of Array.isArray(entry?.changeInfo) ? entry.changeInfo : []) {
      if (info?.operation !== DELETE) continue;
      const base = {
        date: day(entry.updated),
        change: typeof entry.title === "string" ? entry.title : "Removed",
        ...(typeof info.reason === "string" && info.reason.trim() !== "" ? { reason: info.reason.trim() } : {}),
      };
      const gx = entry.content?.gedcomx;
      if (info.objectModifier !== undefined && RELATIONSHIP_MODIFIERS.has(info.objectModifier)) {
        if (base.reason !== undefined && MERGE_REASON.test(base.reason)) continue;
        const rels = [...(gx?.["child-and-parents-relationships"] ?? []), ...(gx?.relationships ?? [])];
        const removedId = info.removed?.resourceId;
        const named = rels.filter((r) => r?.id === removedId);
        const people = [...new Set((named.length > 0 ? named : rels).flatMap(endsOf))].filter(
          (id) => id !== subjectId && !current.has(id),
        );
        if (people.length > 0) out.push({ ...base, personIds: people });
      } else if (info.objectType === SOURCE_REFERENCE) {
        const ids = (gx?.persons ?? []).flatMap((p) => p?.sources ?? []).map((s) => s?.descriptionId);
        for (const id of ids) if (typeof id === "string" && id !== "") out.push({ ...base, descriptionId: id });
      }
    }
  }
  return out;
}

/** The subject's change log, or null when it cannot be read in time. Never throws. */
export async function readChangeLog(pid: string, principal: Principal, deadline: number): Promise<ChangeLog | null> {
  const left = deadline - Date.now();
  if (left <= 0) return null;
  try {
    const res = await fsFetch(
      principal,
      `${TREE_PERSONS_BASE}/${encodeURIComponent(pid)}/changes`,
      { headers: { Accept: CHANGES_ACCEPT, "Accept-Language": "en", "User-Agent": BROWSER_USER_AGENT } },
      Math.min(CHANGES_READ_TIMEOUT_MS, left),
    );
    if (!res.ok) return null;
    return (await res.json()) as ChangeLog;
  } catch {
    return null;
  }
}
