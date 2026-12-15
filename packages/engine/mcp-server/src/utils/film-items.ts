// A film's other items: the groups of each film a volume_search page reached
// that the page itself did not return, read from FamilySearch's image-group
// service (docs/specs/volume-search-tool-spec.md, "Other items on the film").

import type { Principal } from "../auth/principal.js";
import type { MetadataRmsCoverageEntry } from "../types/volume-search.js";
import { fetchFilmGroupIds, fetchGroupMetadata, type GroupMetadata, type Timing } from "./image-group.js";
import { isFsBudgetExhausted } from "./fs-budget.js";
import { mapWithConcurrency } from "./place-resolver.js";

/** Most other items listed per page. */
export const OTHER_ITEMS_CAP = 10;
/** Most group descriptions read per page, items or not. */
export const OTHER_ITEMS_MAX_READS = 2 * OTHER_ITEMS_CAP;
/** The whole lookup's time, listing and reading together. */
export const OTHER_ITEMS_DEADLINE_MS = 15_000;
/** Most films listed per page: one round of listing calls. */
export const OTHER_ITEMS_MAX_FILMS = 6;
const REQUEST_MS = 10_000;
/** Below this, a request is not started. */
const MIN_REQUEST_MS = 1_000;
const CONCURRENCY = 6;
/** A split item's name: film number, item number, group id. */
const ITEM_NAME = /^(\d+)_(\d{3})_([A-Za-z0-9-]+)$/;

export interface FilmItem {
  imageGroupNumber: string;
  coverages: MetadataRmsCoverageEntry[];
}

export interface OtherFilmItems {
  items: FilmItem[];
  /** Groups on these films past the cap or the deadline, not listed. */
  leftOut: number;
  /** One line per film whose groups could not all be listed or read, and one
   *  when FamilySearch's request budget ran out. */
  unchecked: string[];
}

class OutOfTime extends Error {
  constructor() {
    super("ran out of time");
  }
}

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
  | { kind: "budget" }
  | { kind: "late" }
  | { kind: "failed"; error: string };

async function readGroup(
  film: string,
  groupId: string,
  principal: Principal,
  timing: () => Timing,
): Promise<Read> {
  try {
    const { status, meta } = await fetchGroupMetadata(groupId, principal, timing());
    // FamilySearch refuses a restricted group's description with 403; nothing
    // about it can be listed.
    if (status === 403) return { kind: "skip" };
    if (!meta) return { kind: "failed", error: String(status) };
    const name = meta.groupName;
    if (typeof name !== "string" || !name.startsWith(`${film}_`)) return { kind: "skip" };
    return { kind: "item", item: { imageGroupNumber: name, coverages: coverageEntries(meta) } };
  } catch (error) {
    if (isFsBudgetExhausted(error)) return { kind: "budget" };
    if (error instanceof OutOfTime) return { kind: "late" };
    return { kind: "failed", error: failure(error) };
  }
}

/**
 * For each film among `pageGroupNames` that is split into items, its groups the
 * page did not return, in page order of films and film order of groups, from
 * the page's first OTHER_ITEMS_MAX_FILMS films: up to
 * OTHER_ITEMS_CAP items, reading at most OTHER_ITEMS_MAX_READS descriptions,
 * within OTHER_ITEMS_DEADLINE_MS. Never throws: a film whose groups cannot be
 * listed, or a group whose description fails other than with a 403, becomes an
 * `unchecked` line; a spent FS budget stops the reading and becomes one line.
 */
export async function otherItemsOnFilms(
  pageGroupNames: string[],
  principal: Principal,
  now: () => number = Date.now,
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

  const deadline = now() + OTHER_ITEMS_DEADLINE_MS;
  const timing = (): Timing => {
    const left = deadline - now();
    if (left < MIN_REQUEST_MS) throw new OutOfTime();
    const ms = Math.min(REQUEST_MS, left);
    return { timeoutMs: ms, budgetMs: ms };
  };

  let budgetSpent = false;
  let budgetSpentReading = false;
  const listed = await mapWithConcurrency(films.slice(0, OTHER_ITEMS_MAX_FILMS), CONCURRENCY, async (film) => {
    try {
      return { film, groups: await fetchFilmGroupIds(film, principal, timing) };
    } catch (error) {
      if (isFsBudgetExhausted(error)) budgetSpent = true;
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
  let read = 0;
  let notListed = 0;
  while (
    !budgetSpent &&
    read < pending.length &&
    read < OTHER_ITEMS_MAX_READS &&
    result.items.length < OTHER_ITEMS_CAP
  ) {
    const batch = pending.slice(read, Math.min(read + CONCURRENCY, OTHER_ITEMS_MAX_READS));
    const reads = await mapWithConcurrency(batch, CONCURRENCY, ({ film, groupId }) =>
      readGroup(film, groupId, principal, timing),
    );
    reads.forEach((r, i) => {
      const { film, groupId } = batch[i];
      if (r.kind === "item") {
        if (result.items.length < OTHER_ITEMS_CAP) result.items.push(r.item);
        else notListed++;
      } else if (r.kind === "budget") {
        budgetSpent = budgetSpentReading = true;
        notListed++;
      } else if (r.kind === "late") {
        notListed++;
      } else if (r.kind === "failed") {
        failedByFilm.set(film, [...(failedByFilm.get(film) ?? []), `${groupId} (${r.error})`]);
      }
    });
    read += batch.length;
  }
  result.leftOut = pending.length - read + notListed;
  for (const [film, groups] of failedByFilm) {
    result.unchecked.push(`${film}: these groups could not be read: ${groups.join(", ")}`);
  }
  if (films.length > OTHER_ITEMS_MAX_FILMS) {
    const more = films.length - OTHER_ITEMS_MAX_FILMS;
    result.unchecked.push(`${more} more ${more === 1 ? "film on this page was" : "films on this page were"} not listed.`);
  }
  if (budgetSpentReading) {
    result.unchecked.push("FamilySearch's request budget ran out before every film group was read.");
  }
  return result;
}
