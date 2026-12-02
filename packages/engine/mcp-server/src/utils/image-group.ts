// FamilySearch's image-group service, shared by image_search and
// image_transcribe: a group number resolved to its group id, a group's
// metadata (its name and coverage places), and an image's name and the coverage
// place of the group it belongs to.

import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fsFetch } from "./fs-fetch.js";
import { describeFetchError } from "./http.js";
import {
  arkToUrl,
  dgsImageId,
  findDocumentImageArk,
  toArk,
  IMAGE_ID_PATTERN,
  UNPREFIXED_IMAGE_ID_RE,
} from "./ark.js";
import { placeSegments } from "./place-resolver.js";
import { isFsBudgetExhausted } from "./fs-budget.js";

export const GROUP_SERVICE_BASE =
  "https://sg30p0.familysearch.org/service/records/rms/group-service";

const FS_HEADERS: Record<string, string> = {
  Accept: "application/json",
  "User-Agent": BROWSER_USER_AGENT,
  "FS-User-Agent-Chain": "chesworth",
};

/** Per-request fetch limits: the timeout of each attempt and the retry budget. */
export interface Timing {
  timeoutMs?: number;
  budgetMs?: number;
}

/** The limits a caller's `timeoutMs` has always meant here: both capped at it. */
export function timingFor(timeoutMs: number | undefined): Timing {
  return timeoutMs === undefined ? {} : { timeoutMs, budgetMs: timeoutMs };
}

export async function fsGet(url: string, principal: Principal, timing: Timing): Promise<Response> {
  try {
    return await fsFetch(
      principal,
      url,
      { headers: FS_HEADERS },
      timing.timeoutMs,
      // Cap the RETRY budget too, not just the per-request timeout. `fsFetch`
      // delegates to `fetchWithRetry`, whose default budget is 10s across 3
      // attempts, so a lowered `timeoutMs` bounded each request while the call
      // still ran to 10s. Measured 2026-09-30 with a hanging `fetch`:
      // timeoutMs=6000 alone took 10,001ms over 2 requests; with the budget
      // capped it takes 6,001ms over 1. `volume_bisect` sizes its three-leg
      // budget on this leg costing `timeoutMs` (volume-bisect-tool-spec §8).
      // Undefined leaves the default callers on the default budget.
      timing.budgetMs === undefined ? undefined : { budgetMs: timing.budgetMs },
    );
  } catch (error) {
    // The budget refusal must reach the caller marked: rewrapping it here
    // destroys the marker and every isFsBudgetExhausted guard downstream
    // silently stops firing (same reason as match-engine.ts).
    if (isFsBudgetExhausted(error)) throw error;
    throw new Error(
      `Could not reach FamilySearch image search API: ${describeFetchError(error)}.`
    );
  }
}

/** A film number's group id, or null with the status when the service refuses
 *  it. */
async function lookUpApid(
  imageGroupNumber: string,
  principal: Principal,
  timing: Timing,
): Promise<{ status: number; apid: string | null }> {
  const response = await fsGet(
    `${GROUP_SERVICE_BASE}/group/${encodeURIComponent(imageGroupNumber)}/apid`,
    principal,
    timing,
  );
  if (!response.ok) return { status: response.status, apid: null };
  return { status: response.status, apid: (await response.text()).trim() };
}

export async function fetchApid(
  imageGroupNumber: string,
  principal: Principal,
  timing: Timing,
): Promise<string> {
  const { apid } = await lookUpApid(imageGroupNumber, principal, timing);
  if (apid === null) {
    throw new Error(
      `Could not resolve image group number ${imageGroupNumber} to an image group.`
    );
  }
  return apid;
}

/** A split Natural Group name ("007621224_005_M99P-2TQ") carries its group id
 *  as its last segment; a bare film number is looked up. */
export async function resolveGroupId(
  imageGroupNumber: string,
  principal: Principal,
  timing: Timing,
): Promise<string> {
  if (imageGroupNumber.includes("_")) {
    const parts = imageGroupNumber.split("_");
    return parts[parts.length - 1];
  }
  return fetchApid(imageGroupNumber, principal, timing);
}

export interface GroupMetadata {
  groupName?: unknown;
  coverages?: { place?: unknown }[];
}

/** A group's metadata, or null with the status when the service refuses it:
 *  a restricted group answers 403 while still serving its image list. */
export async function fetchGroupMetadata(
  groupId: string,
  principal: Principal,
  timing: Timing,
): Promise<{ status: number; meta: GroupMetadata | null }> {
  const response = await fsGet(
    `${GROUP_SERVICE_BASE}/group/${encodeURIComponent(groupId)}`,
    principal,
    timing,
  );
  if (!response.ok) return { status: response.status, meta: null };
  return { status: response.status, meta: (await response.json()) as GroupMetadata };
}

// ─── The coverage place of an image's group (image_transcribe) ─────────────

/** Each request of the lookup; it runs beside the page fetch and the OCR. */
const LOOKUP_TIMING: Timing = { timeoutMs: 10_000, budgetMs: 10_000 };

/** A lookup's answer, and whether it is cached rather than asked again next
 *  time. */
interface Outcome {
  value: string | null;
  settled: boolean;
}

/** The refusals cached as no place: a restricted group (403) and an unknown id
 *  (404). Any other status, a 401 for a rejected token among them, is asked
 *  again. */
function settledStatus(status: number): boolean {
  return status === 403 || status === 404;
}

/** Film number → coverage place, and image ARK → image name. */
const groupPlaces = new Map<string, string | null>();
const arkNames = new Map<string, string | null>();

export function __clearImageGroupCacheForTests(): void {
  groupPlaces.clear();
  arkNames.clear();
}

async function cached(
  cache: Map<string, string | null>,
  key: string,
  look: () => Promise<Outcome>,
): Promise<string | null> {
  if (cache.has(key)) return cache.get(key)!;
  const { value, settled } = await look();
  if (settled) cache.set(key, value);
  return value;
}

/** An image name ("004884748_02613"), or null for anything that is not one. */
function asImageName(name: unknown): string | null {
  return typeof name === "string" && IMAGE_ID_PATTERN.test(name) ? name : null;
}

/** The film an image name carries: "004884748_02613" is film 004884748. */
function filmOf(name: string): string {
  return name.split("_")[0];
}

/**
 * The place every coverage of the group lies in: the trailing segments all of
 * their places share. A film of one parish gives the parish; one of several
 * towns in a province gives the province. Null when the group names no coverage
 * place, or its places share no segment (they lie in different countries).
 */
export function sharedCoveragePlace(meta: GroupMetadata): string | null {
  const places = (Array.isArray(meta.coverages) ? meta.coverages : [])
    .map((c) => (typeof c?.place === "string" ? placeSegments(c.place) : []))
    .filter((segs) => segs.length > 0);
  if (places.length === 0) return null;
  let shared = places[0];
  for (const segs of places.slice(1)) {
    let n = 0;
    while (n < shared.length && n < segs.length && shared[shared.length - 1 - n] === segs[segs.length - 1 - n]) n++;
    shared = shared.slice(shared.length - n);
  }
  return shared.length > 0 ? shared.join(", ") : null;
}

/** An image ARK's image name: the ARK's resolver answers JSON naming the image
 *  ("007156564_00250") when asked for it. */
async function lookUpArkName(ark: string, principal: Principal): Promise<Outcome> {
  const response = await fsGet(arkToUrl(ark), principal, LOOKUP_TIMING);
  if (!response.ok) return { value: null, settled: settledStatus(response.status) };
  let body: { name?: unknown };
  try {
    body = (await response.json()) as { name?: unknown };
  } catch {
    return { value: null, settled: false };
  }
  return { value: asImageName(body?.name), settled: true };
}

/** The image an input names: an imageId and a DGS distribution URL carry it,
 *  and an image ARK's resolver is asked once per process. */
async function nameOf(image: { imageId?: string; ark?: string }, principal: Principal): Promise<string | null> {
  if (image.imageId !== undefined) return asImageName(image.imageId);
  if (image.ark === undefined) return null;
  const given = image.ark.trim();
  const dgs = dgsImageId(given);
  if (dgs !== undefined) return asImageName(dgs);
  const ark = UNPREFIXED_IMAGE_ID_RE.test(given)
    ? `ark:/61903/3:1:${given}`
    : findDocumentImageArk(toArk(given));
  return ark !== undefined ? await cached(arkNames, ark, () => lookUpArkName(ark, principal)) : null;
}

async function lookUpGroupPlace(film: string, principal: Principal): Promise<Outcome> {
  const { status: apidStatus, apid } = await lookUpApid(film, principal, LOOKUP_TIMING);
  if (apid === null) return { value: null, settled: settledStatus(apidStatus) };
  const { status, meta } = await fetchGroupMetadata(apid, principal, LOOKUP_TIMING);
  if (!meta) return { value: null, settled: settledStatus(status) };
  return { value: sharedCoveragePlace(meta), settled: true };
}

/**
 * The image an input names (`imageId`, "004971593_00933") and the coverage
 * place of the FamilySearch image group (the film) it belongs to, the metadata
 * image_search's `item` reads: an imageId names its film, and an image ARK is
 * asked once for its image's name, which serves both. Cached per film, and per
 * ARK, for the life of the process: an answer, and a 403 or 404 at any step,
 * which gives no place. Anything else is asked again. A failure gives null for
 * what it stopped, so a group that refuses its place keeps the image's name.
 * Throws only when the FamilySearch budget is spent.
 */
export async function imageGroupLookup(
  image: { imageId?: string; ark?: string },
  principal: Principal,
): Promise<{ imageId: string | null; place: string | null }> {
  let imageId: string | null = null;
  try {
    imageId = await nameOf(image, principal);
    if (imageId === null) return { imageId, place: null };
    const film = filmOf(imageId);
    return { imageId, place: await cached(groupPlaces, film, () => lookUpGroupPlace(film, principal)) };
  } catch (err) {
    // Not "this film has no place" -- the server is rate-limited.
    if (isFsBudgetExhausted(err)) throw err;
    return { imageId, place: null };
  }
}

/** The image an input names, with no group lookup; it shares
 *  `imageGroupLookup`'s cache. Null on any failure but a spent budget. */
export async function imageName(
  image: { imageId?: string; ark?: string },
  principal: Principal,
): Promise<string | null> {
  try {
    return await nameOf(image, principal);
  } catch (err) {
    if (isFsBudgetExhausted(err)) throw err;
    return null;
  }
}

/** `imageGroupLookup`'s place alone. */
export async function imageGroupPlace(
  image: { imageId?: string; ark?: string },
  principal: Principal,
): Promise<string | null> {
  return (await imageGroupLookup(image, principal)).place;
}
