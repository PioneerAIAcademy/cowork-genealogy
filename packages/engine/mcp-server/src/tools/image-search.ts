import type { Principal } from "../auth/principal.js";
import { coerceJsonArg } from "../utils/coerce-json-arg.js";
import {
  GROUP_SERVICE_BASE,
  fetchApid,
  fetchGroupMetadata,
  fsGet,
  resolveGroupId,
  timingFor,
  type Timing,
} from "../utils/image-group.js";
import type {
  ImageSearchInput,
  ImageSearchResult,
  ImageIdRange,
  ChildrenNamesResponse,
} from "../types/image-search.js";
import { rejectedTokenMessage } from "../auth/config.js";
import { isFsBudgetExhausted } from "../utils/fs-budget.js";
import { readProjectJson } from "../utils/project-io.js";

const ARTIFACT_BASE =
  "https://sg30p0.familysearch.org/service/records/rms";

/** The item a bare film resolved to: its position, images and label. */
interface ResolvedItem {
  imageIds: string[];
  /** Entries the item's list lost to a defective response, after the retry. */
  dropped: number;
  imageGroupNumber: string;
  place: string | null;
}

async function fetchChildren(
  groupId: string,
  principal: Principal,
  timing: Timing,
): Promise<ChildrenNamesResponse> {
  const response = await fsGet(
    `${ARTIFACT_BASE}/artifact/group/${encodeURIComponent(groupId)}/children/names`,
    principal,
    timing,
  );

  if (response.status === 401) {
    throw new Error(await rejectedTokenMessage(principal, "FamilySearch session not accepted; call the login tool to re-authenticate."));
  }
  if (response.status === 403) {
    throw new Error("FamilySearch image search API error: 403 Forbidden.");
  }
  if (!response.ok) {
    throw new Error(
      `FamilySearch image search API error: ${response.status} ${response.statusText}.`
    );
  }

  return (await response.json()) as ChildrenNamesResponse;
}

/**
 * Keep only the values that are actually image IDs.
 *
 * `ChildrenNamesResponse` is asserted from `response.json()`, not checked, and
 * the endpoint does not always honour it: observed live 2026-08-25 on group
 * `M9SW-1CG` returning its full 164 keys with `null` as the value of one of
 * them (image `004514823_00672`). Unfiltered, that null reached the caller as
 * an image ID *and* took the real image off the list, so the page could not be
 * browsed at all. `dropped` is what tells the caller the response was defective
 * — it is the retry trigger below, since a defective value is not recoverable
 * from the response itself.
 */
function usableImageIds(data: ChildrenNamesResponse): {
  imageIds: string[];
  dropped: number;
} {
  const values = Object.values(data as Record<string, unknown>);
  const imageIds = values.filter(
    (value): value is string => typeof value === "string" && value.length > 0
  );
  return { imageIds, dropped: values.length - imageIds.length };
}

/**
 * One group's image list, with one re-request when the response was
 * defective. The same group returned a complete set on every other call, so a
 * retry is what recovers the lost image rather than silently serving a list
 * one page short. Bounded to a single extra call, and it can only ever improve
 * the result: a retry that is defective too, or that fails outright with a
 * 500/401/timeout, leaves the first list standing rather than failing a browse
 * the caller can still mostly use. Usable IDs are the primary comparison and
 * `dropped` only breaks a tie, so a clean-but-shorter retry can never displace
 * a longer one.
 */
async function fetchImageIds(
  groupId: string,
  principal: Principal,
  timing: () => Timing,
): Promise<{ imageIds: string[]; dropped: number }> {
  let best = usableImageIds(await fetchChildren(groupId, principal, timing()));
  if (best.dropped > 0) {
    try {
      const retry = usableImageIds(await fetchChildren(groupId, principal, timing()));
      if (
        retry.imageIds.length > best.imageIds.length ||
        (retry.imageIds.length === best.imageIds.length &&
          retry.dropped < best.dropped)
      ) {
        best = retry;
      }
    } catch (err) {
      if (isFsBudgetExhausted(err)) throw err;
      // Keep `best` — a failed retry must not lose a usable browse list.
    }
  }
  return { imageIds: best.imageIds.sort(), dropped: best.dropped };
}

// ─── Within-item addressing (spec § Within-item addressing) ─────────────────

/** Cowork's call ceiling is ~60s (volume-bisect-tool-spec.md §8). */
const ITEM_DEADLINE_MS = 45_000;
const ITEM_LIST_CONCURRENCY = 6;
const PER_REQUEST_TIMEOUT_MS = 30_000;
/** A request started with less than this left would only report a timeout. */
const MIN_REQUEST_MS = 1_000;

function readPositiveInteger(name: string, raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const value = coerceJsonArg(raw);
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(
      `image_search: \`${name}\` must be an integer of 1 or more; got ${JSON.stringify(raw)}.`,
    );
  }
  return value;
}

/**
 * One deadline shared by every request on the item path. A request is not
 * started with under MIN_REQUEST_MS left, and a failure that lands after the
 * deadline is reported as the deadline, not as the request that ran out.
 */
interface Clock {
  ms: number;
  timing: () => Timing;
  expired: () => boolean;
}

function deadline(ms: number): Clock {
  const end = Date.now() + ms;
  return {
    ms,
    timing: () => {
      const remaining = end - Date.now();
      if (remaining < MIN_REQUEST_MS) throw new ItemDeadlineError(ms);
      return { timeoutMs: Math.min(PER_REQUEST_TIMEOUT_MS, remaining), budgetMs: remaining };
    },
    expired: () => end - Date.now() < MIN_REQUEST_MS,
  };
}

class ItemDeadlineError extends Error {
  constructor(ms: number) {
    super(`image_search gave up resolving the item after ${ms / 1000}s; try again.`);
  }
}

type ChildList =
  | { ok: true; imageIds: string[]; dropped: number }
  | { ok: false; deadline: boolean; error: string };

/**
 * The `item`-th image-bearing child of a bare film. Image lists are fetched
 * six at a time and read in film order, so the walk stops at the target. A
 * child at or before the target whose list was refused, failed, or came back
 * all-null makes every later position unknown, so it throws rather than being
 * counted out; a child after the target is never read.
 */
async function resolveItem(
  imageGroupNumber: string,
  item: number,
  principal: Principal,
  clock: Clock,
): Promise<ResolvedItem> {
  const timing = clock.timing;
  const gaveUpBeforeListing = () =>
    new Error(
      `image_search gave up on film ${imageGroupNumber} after ${clock.ms / 1000}s, ` +
        "before listing its groups; try again.",
    );
  let childIds: string[];
  try {
    const apid = await fetchApid(imageGroupNumber, principal, timing());
    const response = await fsGet(
      `${GROUP_SERVICE_BASE}/group/${encodeURIComponent(apid)}/children`,
      principal,
      timing(),
    );
    if (response.status === 401) {
      throw new Error(await rejectedTokenMessage(principal, "FamilySearch session not accepted; call the login tool to re-authenticate."));
    }
    if (!response.ok) {
      throw new Error(
        `Could not list the items of film ${imageGroupNumber}: ${response.status} ${response.statusText}.`,
      );
    }
    let children: unknown;
    try {
      children = await response.json();
    } catch {
      throw new Error(
        `Could not list the items of film ${imageGroupNumber}: the response was not JSON.`,
      );
    }
    childIds = Array.isArray(children)
      ? children.filter((c): c is string => typeof c === "string" && c.length > 0)
      : [];
  } catch (error) {
    if (error instanceof ItemDeadlineError || clock.expired()) throw gaveUpBeforeListing();
    throw error;
  }

  const readList = async (groupId: string): Promise<ChildList> => {
    try {
      return { ok: true, ...(await fetchImageIds(groupId, principal, timing)) };
    } catch (error) {
      return {
        ok: false,
        deadline: error instanceof ItemDeadlineError || clock.expired(),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  // A rolling pool of ITEM_LIST_CONCURRENCY requests, read back in film order:
  // a slot refills as soon as any request finishes, so one slow group delays
  // only itself, and no new request starts once the target is found.
  const results: (ChildList | undefined)[] = new Array(childIds.length);
  const inFlight = new Map<number, Promise<void>>();
  let next = 0;
  let scanned = 0;
  let position = 0;
  const launch = () => {
    const index = next++;
    inFlight.set(
      index,
      readList(childIds[index]).then((list) => {
        results[index] = list;
        inFlight.delete(index);
      }),
    );
  };

  for (;;) {
    while (scanned < childIds.length && results[scanned] !== undefined) {
      const index = scanned++;
      const list = results[index]!;
      const childId = childIds[index];
      if (!list.ok) {
        if (list.deadline) {
          throw new Error(
            `image_search gave up on film ${imageGroupNumber} after ${clock.ms / 1000}s, ` +
              `having read ${index} of its ${childIds.length} groups; try again.`,
          );
        }
        throw new Error(
          `Could not count the items of film ${imageGroupNumber}: group ${childId} ` +
            `(${index + 1} of ${childIds.length}) could not be read (${list.error}), so the ` +
            `position of every later item is unknown.`,
        );
      }
      if (list.imageIds.length === 0 && list.dropped > 0) {
        throw new Error(
          `Could not count the items of film ${imageGroupNumber}: group ${childId} ` +
            `(${index + 1} of ${childIds.length}) returned a defective image list, so the ` +
            `position of every later item is unknown.`,
        );
      }
      if (list.imageIds.length === 0) continue;
      position += 1;
      if (position === item) {
        return {
          imageIds: list.imageIds,
          dropped: list.dropped,
          ...(await itemLabel(imageGroupNumber, childId, position, principal, timing)),
        };
      }
    }
    if (scanned >= childIds.length) break;
    while (next < childIds.length && inFlight.size < ITEM_LIST_CONCURRENCY) launch();
    await Promise.race(inFlight.values());
  }

  if (position === 0) {
    throw new Error(
      `film ${imageGroupNumber} is not split into items; call image_search without item.`,
    );
  }
  throw new Error(
    `film ${imageGroupNumber} has ${position} items with images; item must be 1–${position}.`,
  );
}

/**
 * The item's own name and place when its metadata is readable. Restricted
 * groups answer 403 here while still serving their image list, so the name is
 * then composed from the position: the id comes from the live children list,
 * and `resolveGroupId` reads only the last segment, so it round-trips. A
 * failed lookup never fails the call.
 */
async function itemLabel(
  imageGroupNumber: string,
  groupId: string,
  position: number,
  principal: Principal,
  timing: () => Timing,
): Promise<Pick<ResolvedItem, "imageGroupNumber" | "place">> {
  const composed = {
    imageGroupNumber: `${imageGroupNumber}_${String(position).padStart(3, "0")}_${groupId}`,
    place: null,
  };
  try {
    const { meta } = await fetchGroupMetadata(groupId, principal, timing());
    if (!meta) return composed;
    const place = typeof meta.coverages?.[0]?.place === "string" ? meta.coverages[0].place : null;
    const name = meta.groupName;
    if (typeof name === "string" && name.startsWith(`${imageGroupNumber}_`)) {
      return { imageGroupNumber: name, place };
    }
    return { ...composed, place };
  } catch (err) {
    if (isFsBudgetExhausted(err)) throw err;
    return composed;
  }
}

// ─── The answer: a count and id ranges (spec § Output) ─────────────────────

/** Past this many runs the range list is cut and `truncated: true` is set. */
export const MAX_IMAGE_ID_RANGES = 500;

const IMAGE_ID = /^(\d{9})_(\d{5})$/;

/**
 * Sorted ids as one inclusive `[firstId, lastId]` pair per run: the same 9-digit
 * film prefix with the 5-digit suffix rising by exactly 1. An id of any other
 * form is its own pair. `imageCount` is always the full count.
 */
export function toImageIdRanges(
  imageIds: string[],
): Pick<ImageSearchResult, "imageCount" | "imageIdRanges" | "truncated"> {
  const ranges: ImageIdRange[] = [];
  let previous: RegExpExecArray | null = null;
  for (const id of imageIds) {
    const parts = IMAGE_ID.exec(id);
    const continuesRun =
      parts !== null &&
      previous !== null &&
      parts[1] === previous[1] &&
      Number(parts[2]) === Number(previous[2]) + 1;
    if (continuesRun) ranges[ranges.length - 1][1] = id;
    else ranges.push([id, id]);
    previous = parts;
  }
  return {
    imageCount: imageIds.length,
    imageIdRanges: ranges.slice(0, MAX_IMAGE_ID_RANGES),
    ...(ranges.length > MAX_IMAGE_ID_RANGES ? { truncated: true as const } : {}),
  };
}

/**
 * Every image id in one group, sorted. The one source of a group's full list:
 * `image_search` builds its ranges from it, and `volume_bisect` indexes its
 * positions against it in-process.
 */
export async function listGroupImageIds(
  imageGroupNumber: string,
  principal: Principal,
  /** Lower the per-attempt fetch budget (volume-bisect-tool-spec.md §8). */
  opts: { timeoutMs?: number } = {},
): Promise<string[]> {
  const timing = timingFor(opts.timeoutMs);
  const groupId = await resolveGroupId(imageGroupNumber, principal, timing);
  const { imageIds } = await fetchImageIds(groupId, principal, () => timing);
  return imageIds;
}

/** The note a project's browse carries until a log entry names its group. Listing
 *  a volume is the browse search-images logs, and nothing is staged for it, so no
 *  later call can see it went unlogged (issue #2068). */
export function browseNeedsLogNote(group: string): string {
  return (
    `Listing image group ${group} is a browse, and nothing is staged for it: log it with ` +
    `\`research_log_append\`, \`tool: "image_search"\`, \`query.imageGroupNumber: "${group}"\`, ` +
    "the outcome of what you read and no `stagedResultsRef`, even when the pages are read later or " +
    "by the user."
  );
}

/** Whether a log entry already names `group` as its `query.imageGroupNumber`. */
function groupLogged(research: any, group: string): boolean {
  const log: any[] = Array.isArray(research?.log) ? research.log : [];
  return log.some((e) => typeof e?.query?.imageGroupNumber === "string" && e.query.imageGroupNumber.trim() === group);
}

export async function imageSearchTool(
  input: ImageSearchInput,
  principal: Principal,
  /** Lower the per-attempt fetch budget. The 30s default, doubled by the
   *  defect-retry path, would spend Cowork's whole 60s call ceiling on the
   *  resolve alone (volume-bisect-tool-spec.md §8). With `item` it lowers the
   *  whole item path's deadline instead, below its 45s default. */
  opts: { timeoutMs?: number } = {}
): Promise<ImageSearchResult> {
  const result = await listImages(input, principal, opts);
  if (typeof input.projectPath !== "string" || input.projectPath.trim() === "") return result;
  const groups = [input.imageGroupNumber.trim(), result.imageGroupNumber].filter(
    (g): g is string => typeof g === "string" && g !== "",
  );
  let research: any = null;
  try {
    research = await readProjectJson(input.projectPath, "research.json");
  } catch {
    // An unreadable document still owes the log: the note stays.
  }
  if (groups.some((g) => groupLogged(research, g))) return result;
  return { ...result, browseNeedsLog: browseNeedsLogNote(groups[groups.length - 1]) };
}

async function listImages(
  input: ImageSearchInput,
  principal: Principal,
  opts: { timeoutMs?: number },
): Promise<ImageSearchResult> {
  if (!input.imageGroupNumber) {
    throw new Error("image_search requires an imageGroupNumber.");
  }
  const item = readPositiveInteger("item", input.item);
  const itemImage = readPositiveInteger("itemImage", input.itemImage);
  if (itemImage !== undefined && item === undefined) {
    throw new Error("image_search: `itemImage` needs `item` — the image is counted within that item.");
  }

  if (item === undefined) {
    return toImageIdRanges(await listGroupImageIds(input.imageGroupNumber, principal, opts));
  }

  if (input.imageGroupNumber.includes("_")) {
    throw new Error(
      `image_search: \`item\` needs a bare film number; ${input.imageGroupNumber} is already one item — ` +
        "list it without item.",
    );
  }
  const itemDeadlineMs = Math.min(ITEM_DEADLINE_MS, opts.timeoutMs ?? ITEM_DEADLINE_MS);
  const resolved = await resolveItem(input.imageGroupNumber, item, principal, deadline(itemDeadlineMs));
  if (itemImage !== undefined && resolved.dropped > 0) {
    // A list missing an image shifts every image after the gap, so a count
    // within the item cannot be trusted; the browse without itemImage can.
    throw new Error(
      `item ${item} of film ${input.imageGroupNumber} came back with ${resolved.dropped} unreadable ` +
        "image entr" + (resolved.dropped === 1 ? "y" : "ies") + ", so image counts within it are unknown; try again.",
    );
  }
  const result: ImageSearchResult = {
    ...toImageIdRanges(resolved.imageIds),
    imageGroupNumber: resolved.imageGroupNumber,
    place: resolved.place,
  };
  if (itemImage !== undefined) {
    if (itemImage > resolved.imageIds.length) {
      throw new Error(
        `item ${item} has ${resolved.imageIds.length} images; itemImage must be 1–${resolved.imageIds.length}.`,
      );
    }
    result.imageId = resolved.imageIds[itemImage - 1];
  }
  return result;
}

export const imageSearchSchema = {
  name: "image_search",
  description:
    "Count the images in a single FamilySearch image group (a digitized " +
    "volume — one microfilm roll or book scan) and return their ids as ranges. " +
    "Provide an imageGroupNumber (from volume_search) and get back imageCount " +
    "and imageIdRanges: one inclusive [firstId, lastId] pair per unbroken run " +
    "of ids, each id of the form '004884748_02613'. The image at offset k " +
    "within a run is firstId with its 5-digit suffix raised by k, zero-padded. " +
    "Past 500 runs the list is cut and truncated: true is set; imageCount stays " +
    "the full count. To read an image, pass its id to image_transcribe or " +
    "image_read. Use volume_search first to find which image groups cover a " +
    "place and year range. " +
    "For a citation like 'DGS 004528134, Item 5, Image 10', pass the bare " +
    "film number with item and itemImage: you get that image's imageId " +
    "(and the item's imageCount, imageIdRanges, imageGroupNumber and place) " +
    "without paging through the film. " +
    "While no log entry names the group, the answer carries browseNeedsLog: log the browse as it says. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      imageGroupNumber: {
        type: "string",
        description:
          "The image group number to list, from volume_search — either a " +
          "split Natural Group name like '007621224_005_M99P-2TQ' or a bare " +
          "number like '007621224'.",
      },
      item: {
        type: "integer",
        minimum: 1,
        description:
          "Bare film only: the film's Nth item, counted as FamilySearch's image " +
          "groups in film order (1 = the first). This is not always the " +
          "Catalog's item number; check the returned place against the citation. " +
          "When place is null the item could not be checked: tell the user it was " +
          "counted by image group and may not be the Catalog's item.",
      },
      itemImage: {
        type: "integer",
        minimum: 1,
        description:
          "With item: the image counted within that item (1 = the item's first " +
          "image). Returned as imageId, ready for image_read or image_transcribe.",
      },
    },
    required: ["imageGroupNumber"],
  },
};
