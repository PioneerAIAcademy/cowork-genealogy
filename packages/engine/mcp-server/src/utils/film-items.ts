// A film's other items: the groups of each film a volume_search page reached
// that the page itself did not return, read from FamilySearch's image-group
// service (docs/specs/volume-search-tool-spec.md, "Other items on the film").

import type { Principal } from "../auth/principal.js";
import type { MetadataRmsCoverageEntry } from "../types/volume-search.js";
import {
  GROUP_SERVICE_BASE,
  fetchApid,
  fetchGroupMetadata,
  fsGet,
  timingFor,
  type GroupMetadata,
} from "./image-group.js";
import { mapWithConcurrency } from "./place-resolver.js";

/** Most other items listed per page. */
export const OTHER_ITEMS_CAP = 10;
/** Most group descriptions read per page, items or not. */
export const OTHER_ITEMS_MAX_READS = 2 * OTHER_ITEMS_CAP;
const CONCURRENCY = 6;
const TIMING = timingFor(10_000);
/** A split item's name: film number, item number, group id. */
const ITEM_NAME = /^(\d+)_(\d{3})_([A-Za-z0-9-]+)$/;

export interface FilmItem {
  imageGroupNumber: string;
  coverages: MetadataRmsCoverageEntry[];
}

export interface OtherFilmItems {
  items: FilmItem[];
  /** Groups on these films past the cap, not read. */
  leftOut: number;
  /** One line per film whose groups could not all be listed or read. */
  unchecked: string[];
}

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function listFilmGroups(film: string, principal: Principal): Promise<string[]> {
  const apid = await fetchApid(film, principal, TIMING);
  const response = await fsGet(
    `${GROUP_SERVICE_BASE}/group/${encodeURIComponent(apid)}/children`,
    principal,
    TIMING,
  );
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`.trim());
  const children: unknown = await response.json();
  if (!Array.isArray(children)) throw new Error("the group list was not a list");
  return children.filter((c): c is string => typeof c === "string" && c.length > 0);
}

/** The coverage fields volume_search maps, kept only when they have the right type. */
function coverageEntries(meta: GroupMetadata): MetadataRmsCoverageEntry[] {
  return (Array.isArray(meta.coverages) ? meta.coverages : []).map((c) => {
    const entry: MetadataRmsCoverageEntry = {};
    if (typeof c?.place === "string") entry.place = c.place;
    if (typeof c?.datesOrig === "string") entry.datesOrig = c.datesOrig;
    if (typeof c?.recordTypeOrig === "string") entry.recordTypeOrig = c.recordTypeOrig;
    if (typeof c?.recordTypeConceptId === "number") entry.recordTypeConceptId = c.recordTypeConceptId;
    if (typeof c?.fromdateString === "string") entry.fromdateString = c.fromdateString;
    if (typeof c?.todateString === "string") entry.todateString = c.todateString;
    return entry;
  });
}

type Read =
  | { kind: "item"; item: FilmItem }
  | { kind: "skip" }
  | { kind: "failed"; error: string };

async function readGroup(film: string, groupId: string, principal: Principal): Promise<Read> {
  try {
    const { status, meta } = await fetchGroupMetadata(groupId, principal, TIMING);
    // FamilySearch refuses a restricted group's description with 403; nothing
    // about it can be listed.
    if (status === 403) return { kind: "skip" };
    if (!meta) return { kind: "failed", error: String(status) };
    const name = meta.groupName;
    if (typeof name !== "string" || !name.startsWith(`${film}_`)) return { kind: "skip" };
    return { kind: "item", item: { imageGroupNumber: name, coverages: coverageEntries(meta) } };
  } catch (error) {
    return { kind: "failed", error: failure(error) };
  }
}

/**
 * For each film among `pageGroupNames` that is split into items, its groups the
 * page did not return, in page order of films and film order of groups: up to
 * OTHER_ITEMS_CAP items, reading at most OTHER_ITEMS_MAX_READS descriptions.
 * Never throws: a film whose groups cannot be listed, or a group whose
 * description fails other than with a 403, becomes an `unchecked` line, the
 * FS budget refusal included, so the page is never lost to this.
 */
export async function otherItemsOnFilms(
  pageGroupNames: string[],
  principal: Principal,
): Promise<OtherFilmItems> {
  const films: string[] = [];
  const onPage = new Set<string>();
  for (const name of pageGroupNames) {
    const match = ITEM_NAME.exec(name);
    if (!match) continue;
    onPage.add(match[3]);
    if (!films.includes(match[1])) films.push(match[1]);
  }
  const result: OtherFilmItems = { items: [], leftOut: 0, unchecked: [] };
  if (films.length === 0) return result;

  const listed = await mapWithConcurrency(films, CONCURRENCY, async (film) => {
    try {
      return { film, groups: await listFilmGroups(film, principal) };
    } catch (error) {
      return { film, error: failure(error) };
    }
  });

  const pending: { film: string; groupId: string }[] = [];
  for (const entry of listed) {
    if ("error" in entry) {
      result.unchecked.push(`${entry.film}: its groups could not be listed (${entry.error})`);
      continue;
    }
    for (const groupId of entry.groups) {
      if (!onPage.has(groupId)) pending.push({ film: entry.film, groupId });
    }
  }

  const failedByFilm = new Map<string, string[]>();
  let next = 0;
  while (
    next < pending.length &&
    next < OTHER_ITEMS_MAX_READS &&
    result.items.length < OTHER_ITEMS_CAP
  ) {
    const batch = pending.slice(next, Math.min(next + CONCURRENCY, OTHER_ITEMS_MAX_READS));
    const reads = await mapWithConcurrency(batch, CONCURRENCY, ({ film, groupId }) =>
      readGroup(film, groupId, principal),
    );
    for (let i = 0; i < reads.length && result.items.length < OTHER_ITEMS_CAP; i++) {
      next++;
      const read = reads[i];
      const { film, groupId } = batch[i];
      if (read.kind === "item") result.items.push(read.item);
      else if (read.kind === "failed") {
        failedByFilm.set(film, [...(failedByFilm.get(film) ?? []), `${groupId} (${read.error})`]);
      }
    }
  }
  result.leftOut = pending.length - next;
  for (const [film, groups] of failedByFilm) {
    result.unchecked.push(`${film}: these groups could not be read: ${groups.join(", ")}`);
  }
  return result;
}
