// FamilySearch's image-group service, as image_search reads it: a group number
// resolved to its group id, and a group's metadata (its name and coverage places).

import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fsFetch } from "./fs-fetch.js";
import { describeFetchError } from "./http.js";
import { isFsBudgetExhausted } from "./fs-budget.js";
import { rejectedTokenMessage } from "../auth/config.js";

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
      // capped it takes 6,001ms over 1. Undefined leaves the default callers on the default budget.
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

/** A film's group ids in film order: the film's own group (`/apid`), then
 *  that group's children. `timing` is called once for each request. A
 *  response that is not a list gives no ids. */
export async function fetchFilmGroupIds(
  film: string,
  principal: Principal,
  timing: () => Timing,
): Promise<string[]> {
  const apid = await fetchApid(film, principal, timing());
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
      `Could not list the items of film ${film}: ${response.status} ${response.statusText}.`,
    );
  }
  let children: unknown;
  try {
    children = await response.json();
  } catch {
    throw new Error(`Could not list the items of film ${film}: the response was not JSON.`);
  }
  return Array.isArray(children)
    ? children.filter((c): c is string => typeof c === "string" && c.length > 0)
    : [];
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
  coverages?: {
    place?: unknown;
    datesOrig?: unknown;
    recordTypeOrig?: unknown;
    recordTypeConceptId?: unknown;
    fromdateString?: unknown;
    todateString?: unknown;
  }[];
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
