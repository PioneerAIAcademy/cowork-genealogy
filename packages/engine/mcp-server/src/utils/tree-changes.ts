// What was taken off a Family Tree person: the relatives detached and the sources
// removed, read from the person's change log. `person_read` returns it as
// `removedFromTree`, a list of leads: a parent detached for want of a source is often
// the right parent, and the change log is the only place the tree still names them.

import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import type { RemovedFromTree } from "../types/person-read.js";
import { fsFetch } from "./fs-fetch.js";
import {
  TREE_PERSONS_BASE,
  TREE_PERSON_ACCEPT,
  classifyTreePersonStatus,
  extractPersonId,
} from "./tree-person-status.js";

const CHANGES_ACCEPT = "application/x-gedcomx-atom+json";
const CHANGES_READ_TIMEOUT_MS = 10_000;
/** The log comes about 125 entries a page, newest first (`count` is ignored; measured on
 *  KNDX-MKG). Pages are followed while this much of the deadline is left for the source
 *  lookups after them, and at most this many: 25 pages is past 3,000 changes. */
const CHANGES_RESERVE_MS = 10_000;
const CHANGES_MAX_PAGES = 25;

const DELETE = "http://familysearch.org/v1/Delete";
const SOURCE_REFERENCE = "http://gedcomx.org/SourceReference";
/** What a relationship delete takes away: the relationship itself, or a person's place in
 *  it, by role (`BiologicalParent`, `AdoptiveParent`, `Parent1`, `Child`, `Spouse2` and the
 *  like). A fact, note or source deleted from a relationship is not a relative lost. */
const RELATIONSHIP_KIND = /^(ChildAndParentsRelationship|Couple|Child|Spouse\d?|Person\d|Man|Woman|Father|Mother|\w*Parent\d?)$/;
const isRelationshipRemoval = (objectType: string | undefined): boolean =>
  RELATIONSHIP_KIND.test(objectType?.split("/").pop() ?? "");
/** A link removed because a duplicate was merged, by its reason: FamilySearch's English
 *  merge text ("There is enough evidence to believe it is the same person as"), or a
 *  reason that starts "duplicate" and nowhere denies anything ("not", "no", "never",
 *  "cannot", "wrong", "-n't"). The survivor is still linked, so it is no relative lost.
 *  "Not a duplicate", "Duplicate. Not her mother", "Duplicate - cannot be her mother" and
 *  "There is not enough evidence ..." are not merges. A merge whose text is in another
 *  language is not caught here, since a reason's words cannot tell it from a correction
 *  that names the right person; `dropMergedRelatives` catches it by the person instead. */
const isMergeReason = (reason: string): boolean =>
  /\bthere is enough evidence to believe it is the same person as\b/i.test(reason) ||
  (/^\s*duplicates?\b/i.test(reason) && !/\b(?:not|no|never|cannot|wrong)\b|n't\b/i.test(reason));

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
  sources?: Array<{ descriptionId?: string }>;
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
  links?: { next?: { href?: string } };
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
 * The removals in a person's change log, newest first.
 *
 * - A deleted relationship (a child-and-parents relationship, a parent taken off one, or a
 *   couple) gives the people it joined who are not in `current`, the people the tree
 *   still shows with the subject. One whose people are all still there gives nothing: a
 *   duplicate relationship tidied away, not a relative lost. Nor does one removed for a
 *   merge (`isMergeReason`). Each relative is listed once, under the newest removal that
 *   names them, so a parent is not listed again under the other parent's reason.
 * - A deleted source reference, on the subject or on a relationship, gives its description
 *   id, to be looked up for a title: once, and not when `currentSources` (the read's own
 *   sources) still holds it, a source re-attached since.
 *
 * Pure. Anything malformed is skipped, never thrown.
 */
export function removalsFrom(
  log: ChangeLog,
  subjectId: string,
  current: Set<string>,
  currentSources: Set<string> = new Set(),
): RemovalDraft[] {
  const out: RemovalDraft[] = [];
  const sourcesListed = new Set<string>();
  const peopleListed = new Set<string>();
  for (const entry of Array.isArray(log?.entries) ? log.entries : []) {
    for (const info of Array.isArray(entry?.changeInfo) ? entry.changeInfo : []) {
      if (info?.operation !== DELETE) continue;
      const base = {
        date: day(entry.updated),
        change: typeof entry.title === "string" ? entry.title : "Removed",
        ...(typeof info.reason === "string" && info.reason.trim() !== "" ? { reason: info.reason.trim() } : {}),
      };
      const gx = entry.content?.gedcomx;
      if (info.objectType === SOURCE_REFERENCE) {
        const holders = [
          ...(gx?.persons ?? []),
          ...(gx?.["child-and-parents-relationships"] ?? []),
          ...(gx?.relationships ?? []),
        ];
        for (const s of holders.flatMap((h) => h?.sources ?? [])) {
          const id = s?.descriptionId;
          if (typeof id !== "string" || id === "" || currentSources.has(id) || sourcesListed.has(id)) continue;
          sourcesListed.add(id);
          out.push({ ...base, descriptionId: id });
        }
      } else if (isRelationshipRemoval(info.objectType)) {
        const rels = [...(gx?.["child-and-parents-relationships"] ?? []), ...(gx?.relationships ?? [])];
        const removedId = info.removed?.resourceId;
        const named = rels.filter((r) => r?.id === removedId);
        if (base.reason !== undefined && isMergeReason(base.reason)) continue;
        const people = [...new Set((named.length > 0 ? named : rels).flatMap(endsOf))].filter(
          (id) => id !== subjectId && !current.has(id) && !peopleListed.has(id),
        );
        for (const id of people) peopleListed.add(id);
        if (people.length > 0) out.push({ ...base, personIds: people });
      }
    }
  }
  return out;
}

/**
 * Drop the relatives merged away into someone the subject still shows (`current`) or a
 * relative listed under another removal: the duplicate a merge tidied away, whatever
 * language its reason is in. `survivors` maps each merged-away id to the person it was
 * merged into; an id not in it is kept. A removal left with no relative is dropped.
 * Measured on LZ7C-JLQ: three of four listed relatives were merged into the two parents
 * the fourth names. Pure.
 */
export function dropMergedRelatives(
  drafts: RemovalDraft[],
  survivors: Map<string, string>,
  current: Set<string>,
): RemovalDraft[] {
  const listed = new Set(drafts.flatMap((d) => d.personIds ?? []));
  const out: RemovalDraft[] = [];
  for (const d of drafts) {
    if (!d.personIds) {
      out.push(d);
      continue;
    }
    const kept = d.personIds.filter((id) => {
      const s = survivors.get(id);
      return s === undefined || !(current.has(s) || listed.has(s));
    });
    if (kept.length > 0) out.push({ ...d, personIds: kept });
  }
  return out;
}

/** The person `pid` was merged into, from a tree-persons 301; null when it was not
 *  merged, or the status cannot be read in time. Never throws. */
export async function mergedInto(pid: string, principal: Principal, deadline: number): Promise<string | null> {
  const left = deadline - Date.now();
  if (left <= 0) return null;
  try {
    const res = await fsFetch(
      principal,
      `${TREE_PERSONS_BASE}/${encodeURIComponent(pid)}`,
      {
        method: "HEAD",
        redirect: "manual",
        headers: { Accept: TREE_PERSON_ACCEPT, "User-Agent": BROWSER_USER_AGENT },
      },
      Math.min(CHANGES_READ_TIMEOUT_MS, left),
    );
    if (classifyTreePersonStatus(res) !== "merged") return null;
    const survivor = extractPersonId(res.headers.get("location") ?? "");
    return survivor && survivor !== pid ? survivor : null;
  } catch {
    return null;
  }
}

/** One page of the log, or null. Never throws. */
async function readPage(url: string, principal: Principal, timeout: number): Promise<ChangeLog | null> {
  try {
    const res = await fsFetch(
      principal,
      url,
      { headers: { Accept: CHANGES_ACCEPT, "Accept-Language": "en", "User-Agent": BROWSER_USER_AGENT } },
      timeout,
    );
    return res.ok ? ((await res.json()) as ChangeLog) : null;
  } catch {
    return null;
  }
}

/**
 * The subject's change log, every page its `next` links lead to, as one list of entries
 * newest first; null when the first page cannot be read in time. A later page that fails
 * or runs past the deadline ends the read with what is in hand. A `next` link is followed
 * only on the API's own host, and never twice. Never throws.
 */
export async function readChangeLog(pid: string, principal: Principal, deadline: number): Promise<ChangeLog | null> {
  const host = new URL(TREE_PERSONS_BASE).host;
  const entries: ChangeEntry[] = [];
  const seen = new Set<string>();
  let url: string | undefined = `${TREE_PERSONS_BASE}/${encodeURIComponent(pid)}/changes`;
  for (let page = 0; url !== undefined && page < CHANGES_MAX_PAGES; page++) {
    // The first page may use the whole deadline; a later one only what the lookups spare.
    const left = deadline - Date.now() - (page === 0 ? 0 : CHANGES_RESERVE_MS);
    if (left <= 0) break;
    seen.add(url);
    const got = await readPage(url, principal, Math.min(CHANGES_READ_TIMEOUT_MS, left));
    if (!got) {
      if (page === 0) return null;
      break;
    }
    if (Array.isArray(got.entries)) entries.push(...got.entries);
    const next: string | undefined = got.links?.next?.href;
    url = undefined;
    if (typeof next === "string") {
      try {
        const u = new URL(next);
        if (u.protocol === "https:" && u.host === host && !seen.has(u.href)) url = u.href;
      } catch {
        // A malformed link ends the read.
      }
    }
  }
  return { entries };
}
