// The researcher's own `AI Research` user tree on FamilySearch: finding it, its
// person list, the bulk read of its people, and its change list. Shared by the
// `user_tree_*` tools. Spec: docs/specs/user-tree-tools-spec.md, "Mapping to
// FamilySearch". Every shape here was measured on production
// (`dev/probe-user-tree.ts`, its header).
//
// Nothing here writes: finding the tree never creates it.

import type { Principal } from "../auth/principal.js";
import { getUserTreeName, rejectedTokenMessage } from "../auth/config.js";
import { AI_RESEARCH_TREE_NAME, BROWSER_USER_AGENT } from "../constants.js";
import { fsFetch } from "./fs-fetch.js";
import { SessionLockTimeout, withSessionTree, withSessionTreeHeld } from "./session-tree.js";
import type {
  FSChildAndParentsRelationship,
  FSRelationship,
} from "../types/person-read.js";
import type { FSGroup, FSTreeChange, FSUserTreePerson } from "../types/user-tree.js";

export const FS_API = "https://api.familysearch.org";
export { AI_RESEARCH_TREE_NAME };
/** How the not-found answers name the tree. */
export const AI_RESEARCH_TREE_LABEL = "the researcher's AI Research tree";

export const FS_MEDIA = "application/x-fs-v1+json";
export const GX_MEDIA = "application/x-gedcomx-v1+json";

/**
 * One call's wall-clock budget, anchored at the tool's entry, under the Cowork
 * bridge's 60 s abort, as `PERSON_READ_BUDGET_MS` is.
 */
export const USER_TREE_BUDGET_MS = 40_000;

/** "A maximum of 200 person ids are allowed." (measured 2026-12-09) */
export const BULK_READ_MAX_IDS = 200;

/** Per-request ceiling; a request also stops at the call's deadline. */
const REQUEST_TIMEOUT_MS = 30_000;

/** The call's deadline passed before the work was done. */
export class UserTreeTimeout extends Error {
  constructor() {
    super("The call ran out of time before FamilySearch answered.");
    this.name = "UserTreeTimeout";
  }
}

export interface ResearchTree {
  groupId: string;
  treeId: string;
}

/** A GET with the caller's sign-in, inside the call's deadline, asking for English place names. */
export async function treeGet(
  principal: Principal,
  url: string,
  accept: string,
  deadline: number,
): Promise<Response> {
  const left = deadline - Date.now();
  if (left <= 0) throw new UserTreeTimeout();
  const res = await fsFetch(
    principal,
    url.startsWith("http") ? url : FS_API + url,
    { headers: { Accept: accept, "Accept-Language": "en", "User-Agent": BROWSER_USER_AGENT } },
    Math.min(left, REQUEST_TIMEOUT_MS),
  );
  if (res.status === 401) throw new Error(await rejectedTokenMessage(principal));
  if (res.status === 429) throw new Error("FamilySearch rate limit reached. Wait a moment and try again.");
  return res;
}

async function jsonOf<T>(res: Response, what: string): Promise<T | null> {
  if (res.status === 204) return null;
  if (!res.ok) throw new Error(`FamilySearch answered ${res.status} ${res.statusText} reading ${what}.`);
  const text = await res.text();
  return text ? (JSON.parse(text) as T) : null;
}

/**
 * The researcher's `AI Research` tree, or null when there is none. The tree is the
 * one in the group named `AI Research` with the lowest group id; a group with no
 * tree is no tree. `GET /platform/groups` names no owner (measured), so a group the
 * researcher only belongs to is not told apart (spec, "Not yet measured").
 */
export async function findResearchTree(principal: Principal, deadline: number): Promise<ResearchTree | null> {
  const group = await findResearchGroup(principal, deadline);
  return group?.treeId ? { groupId: group.groupId, treeId: group.treeId } : null;
}

/** The `AI Research` group, with its tree when it has one ("A group of that name
 *  with no tree is given one": only a save or a copy does that). A lite e2e run looks
 *  for its own tree's name instead (`getUserTreeName`). */
export async function findResearchGroup(
  principal: Principal,
  deadline: number,
): Promise<{ groupId: string; treeId?: string } | null> {
  const body = await jsonOf<{ groups?: FSGroup[] }>(
    await treeGet(principal, "/platform/groups", FS_MEDIA, deadline),
    "the researcher's groups",
  );
  const name = await getUserTreeName(principal);
  const named = (body?.groups ?? [])
    .filter((g) => g.name === name && typeof g.id === "string")
    .sort((a, b) => (a.id! < b.id! ? -1 : a.id! > b.id! ? 1 : 0));
  const group = named[0];
  if (!group) return null;
  const treeId = group.treeIds?.find((t) => typeof t === "string" && t !== "");
  return treeId ? { groupId: group.id!, treeId } : { groupId: group.id! };
}

/** Every person id in the tree's own person list, every page followed. */
async function listTreePersonIds(principal: Principal, treeId: string, deadline: number): Promise<string[]> {
  const ids: string[] = [];
  let next: string | undefined = `/platform/trees/${encodeURIComponent(treeId)}/persons`;
  const seen = new Set<string>();
  while (next && !seen.has(next)) {
    seen.add(next);
    const page: { entries?: Array<{ id?: string }>; links?: { next?: { href?: string } } } | null = await jsonOf(
      await treeGet(principal, next, "application/json", deadline),
      "the tree's person list",
    );
    for (const e of page?.entries ?? []) if (typeof e.id === "string") ids.push(e.id);
    next = page?.links?.next?.href;
  }
  return [...new Set(ids)];
}

/**
 * The tree's people, as `user_tree_find`, `user_tree_read` and `user_tree_copy` get
 * them: the person list, and a bulk read of some or all of them. The one way the
 * tools reach the tree's people. Every call reads the tree.
 */
export interface TreePeople {
  /** Every person id in the tree's own person list. */
  ids: string[];
  /** The bulk read of `only` (those of them in the list), or of every person. */
  read(only?: readonly string[]): Promise<BulkRead>;
}

/**
 * `lockHeld`: the caller already holds the session lock (`user_tree_copy` holds it for
 * the whole call), so the bulk read selects the tree with `withSessionTreeHeld`: the
 * lock is not re-entrant, and `withSessionTree` would wait on the caller until the
 * deadline and read nobody (`complete: false`).
 */
export async function treePeople(
  principal: Principal,
  treeId: string,
  deadline: number,
  opts: { lockHeld?: boolean } = {},
): Promise<TreePeople> {
  const ids = await listTreePersonIds(principal, treeId, deadline);
  const listed = new Set(ids);
  return {
    ids,
    read: (only) =>
      bulkReadTreePersons(principal, treeId, only === undefined ? ids : only.filter((id) => listed.has(id)), deadline, opts),
  };
}

export interface BulkRead {
  persons: FSUserTreePerson[];
  relationships: FSRelationship[];
  childAndParentsRelationships: FSChildAndParentsRelationship[];
  /** False when the deadline stopped the read before every batch was read. */
  complete: boolean;
}

/**
 * The tree's people by the bulk read `?pids=`, which answers only for people of the
 * session's current tree (measured): run inside `withSessionTree`, which selects
 * the tree and then Family Tree; or `withSessionTreeHeld`, which does the same, when
 * the caller holds the lock. A wait for the session-tree lock that reaches the
 * deadline reads nobody and answers `complete: false`, as the deadline does.
 */
async function bulkReadTreePersons(
  principal: Principal,
  treeId: string,
  ids: string[],
  deadline: number,
  opts: { lockHeld?: boolean } = {},
): Promise<BulkRead> {
  const out: BulkRead = { persons: [], relationships: [], childAndParentsRelationships: [], complete: true };
  if (ids.length === 0) return out;
  if (opts.lockHeld) return withSessionTreeHeld(principal, treeId, () => bulkReadBatches(principal, ids, deadline, out));
  try {
    return await withSessionTree(principal, treeId, () => bulkReadBatches(principal, ids, deadline, out), {
      waitUntil: deadline,
    });
  } catch (e) {
    if (!(e instanceof SessionLockTimeout)) throw e;
    return { ...out, complete: false };
  }
}

/** The batches of the bulk read, with the tree selected. */
async function bulkReadBatches(principal: Principal, ids: string[], deadline: number, out: BulkRead): Promise<BulkRead> {
  const relIds = new Set<string>();
  const caprIds = new Set<string>();
  for (let i = 0; i < ids.length; i += BULK_READ_MAX_IDS) {
    if (deadline - Date.now() <= 0) {
      out.complete = false;
      break;
    }
    const batch = ids.slice(i, i + BULK_READ_MAX_IDS);
    let body: {
      persons?: FSUserTreePerson[];
      relationships?: FSRelationship[];
      childAndParentsRelationships?: FSChildAndParentsRelationship[];
    } | null;
    try {
      const res = await treeGet(
        principal,
        `/platform/tree/persons?pids=${batch.map(encodeURIComponent).join(",")}`,
        FS_MEDIA,
        deadline,
      );
      // The bulk read answers 204 when another tree is selected (measured). Every
      // id in the batch is one the tree has just listed, so a 204 is never
      // "nobody": the selection moved.
      if (res.status === 204) {
        throw new Error(
          "The FamilySearch session's current tree changed during the read (another program using the " +
            "researcher's FamilySearch sign-in selected another tree), so the tree's people were not read. " +
            "Try again.",
        );
      }
      body = await jsonOf(res, "the tree's people");
    } catch (e) {
      if (e instanceof UserTreeTimeout) {
        out.complete = false;
        break;
      }
      throw e;
    }
    out.persons.push(...(body?.persons ?? []));
    for (const r of body?.relationships ?? []) {
      if (r.id && relIds.has(r.id)) continue;
      if (r.id) relIds.add(r.id);
      out.relationships.push(r);
    }
    for (const c of body?.childAndParentsRelationships ?? []) {
      if (c.id && caprIds.has(c.id)) continue;
      if (c.id) caprIds.add(c.id);
      out.childAndParentsRelationships.push(c);
    }
  }
  return out;
}

/** A person's id from a reference: `resourceId`, or the last part of `resource` (`#id`, a URL, or `prefix:id`). */
export const refId = (r: { resourceId?: string; resource?: string } | undefined): string | undefined =>
  r?.resourceId ?? (typeof r?.resource === "string" ? r.resource.replace(/^#/, "").split(/[/:]/).pop() : undefined);

/**
 * The person ids a change entry names. A change to a person names them in
 * `persons` (`<pid>.resulting`, `.previous` or `.removed`); a change to a couple
 * names its people only in `relationships`, and one to a child-and-parents record
 * only in `child-and-parents-relationships` (measured 2026-12-10).
 */
export function changedPersonIds(entry: FSTreeChange): string[] {
  const g = entry.content?.gedcomx;
  const ids = [
    ...(g?.persons ?? []).map((p) => (typeof p.id === "string" ? p.id.split(".")[0] : undefined)),
    ...(g?.relationships ?? []).flatMap((r) => [refId(r.person1), refId(r.person2)]),
    ...(g?.["child-and-parents-relationships"] ?? []).flatMap((r) => [refId(r.child), refId(r.parent1), refId(r.parent2)]),
  ].filter((id): id is string => typeof id === "string" && id !== "");
  return [...new Set(ids)];
}

/** Windows the change list is read back over, newest first; the last reads it all. */
const CHANGE_WINDOWS_MS: Array<number | undefined> = [7 * 86_400_000, 90 * 86_400_000, undefined];

/**
 * The people changed most recently, newest first, at most `limit`. The change list
 * runs oldest first in pages, and `timestamp` starts it at a moment (measured), so
 * it is read from a week back, then three months, then from the start, until it
 * names `limit` people. `complete` is false when the deadline cut it short.
 */
export async function recentlyChangedPersonIds(
  principal: Principal,
  treeId: string,
  limit: number,
  deadline: number,
): Promise<{ ids: string[]; complete: boolean }> {
  let latest = new Map<string, number>();
  for (const window of CHANGE_WINDOWS_MS) {
    const found = new Map<string, number>();
    let next: string | undefined =
      `/platform/trees/${encodeURIComponent(treeId)}/changes` +
      (window === undefined ? "" : `?timestamp=${Date.now() - window}`);
    const seen = new Set<string>();
    let complete = true;
    while (next && !seen.has(next)) {
      seen.add(next);
      let page: { entries?: FSTreeChange[]; links?: { next?: { href?: string } } } | null;
      try {
        page = await jsonOf(await treeGet(principal, next, "application/json", deadline), "the tree's changes");
      } catch (e) {
        if (e instanceof UserTreeTimeout) {
          complete = false;
          break;
        }
        throw e;
      }
      for (const entry of page?.entries ?? []) {
        const at = typeof entry.updated === "number" ? entry.updated : 0;
        for (const id of changedPersonIds(entry)) found.set(id, Math.max(found.get(id) ?? 0, at));
      }
      next = page?.links?.next?.href;
    }
    if (found.size >= latest.size) latest = found;
    if (!complete) return { ids: newestFirst(latest, limit), complete: false };
    if (latest.size >= limit) break;
  }
  return { ids: newestFirst(latest, limit), complete: true };
}

function newestFirst(latest: Map<string, number>, limit: number): string[] {
  return [...latest.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id]) => id);
}

/** The Family Tree person a saved person was copied from or linked to, if any. */
export function familyTreeIdOf(person: { "tree-person-references"?: FSUserTreePerson["tree-person-references"] }): string | undefined {
  for (const ref of person["tree-person-references"] ?? []) {
    const id = ref.treePerson?.resourceId;
    if (typeof id === "string" && id !== "") return id;
  }
  return undefined;
}

// ─── Matching ─────────────────────────────────────────────────────────────
// `user_tree_find`'s criteria: a name, a Family Tree link, a birth within
// `BIRTH_YEAR_SLACK` years, a place.

/** A birth matches this many years either side. */
export const BIRTH_YEAR_SLACK = 5;
const GX = "http://gedcomx.org/";

export interface UserTreeCriteria {
  nameTokens?: string[];
  familyTreeId?: string;
  birthYear?: number;
  place?: string;
}

/** Lower case, accents off, so "José" finds "jose". */
export function fold(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

export function matches(p: FSUserTreePerson, c: UserTreeCriteria): boolean {
  if (c.familyTreeId !== undefined) {
    const linked = (p["tree-person-references"] ?? []).some(
      (r) => typeof r.treePerson?.resourceId === "string" && normalizePersonId(r.treePerson.resourceId) === c.familyTreeId,
    );
    if (!linked) return false;
  }
  if (c.nameTokens !== undefined) {
    const texts = nameTexts(p).map(fold);
    if (!texts.some((t) => c.nameTokens!.every((tok) => t.includes(tok)))) return false;
  }
  if (c.birthYear !== undefined) {
    const y = birthYear(p);
    if (y === undefined || Math.abs(y - c.birthYear) > BIRTH_YEAR_SLACK) return false;
  }
  if (c.place !== undefined) {
    const places = (p.facts ?? []).flatMap((f) => [f.place?.original, ...(f.place?.normalized ?? []).map((n) => n.value)]);
    if (!places.some((pl) => typeof pl === "string" && fold(pl).includes(c.place!))) return false;
  }
  return true;
}

/** Every name the person carries, each as one text: its full form and its parts. */
function nameTexts(p: FSUserTreePerson): string[] {
  const out: string[] = [];
  for (const n of p.names ?? []) {
    for (const form of n.nameForms ?? []) {
      const parts = (form.parts ?? []).map((part) => part.value ?? "").join(" ");
      out.push(`${form.fullText ?? ""} ${parts}`);
    }
  }
  return out;
}

function yearOf(date: { original?: string; formal?: string } | undefined): number | undefined {
  const formal = date?.formal?.match(/[+-](\d{4})/);
  if (formal) return Number(formal[1]);
  const original = date?.original?.match(/\b(\d{3,4})\b/);
  return original ? Number(original[1]) : undefined;
}

function birthYear(p: FSUserTreePerson): number | undefined {
  const birth = (p.facts ?? []).find((f) => f.type === `${GX}Birth`);
  return yearOf(birth?.date) ?? yearOf({ original: p.display?.birthDate });
}

/** A FamilySearch person id as FamilySearch writes it. */
export function normalizePersonId(id: string): string {
  return id.trim().toUpperCase();
}
