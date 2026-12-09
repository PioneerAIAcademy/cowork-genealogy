// The FamilySearch session's "current tree".
//
// Some tree endpoints take no tree parameter and answer from whichever tree the
// session has selected: `POST /service/tree/links/sources/attachments` ignores
// `?treeId=` and returns Family Tree attachments until the session is switched
// to a researcher tree, then returns that tree's (probed live 2026-10-21, issue
// #3408). The selection is per session, not per request, so it is visible to
// everything else on the session — the user's open browser tabs included — and
// two calls for different trees on one session would see each other's switch.
// `withSessionTree` switches, reads the selection back, runs only when it
// matches, and always restores, one caller at a time per principal. Creating a
// person and the bulk read `?pids=` also follow the selection (measured
// 2026-12-08, `dev/probe-user-tree.ts`). `withSessionLock` is the same lock for
// a caller that answers from the current tree without switching it
// (`source_attachments`). The lock is in-process only and not re-entrant: two
// processes sharing a session can still interleave, and a caller already
// holding it uses `withSessionTreeHeld`.

import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fsFetch } from "./fs-fetch.js";

export const SESSION_TREE_URL =
  "https://www.familysearch.org/service/tree/tree-data/user/CURRENT/tree/session";

const HEADERS = {
  Accept: "application/json",
  "Content-Type": "application/json",
  "User-Agent": BROWSER_USER_AGENT,
};

const locks = new Map<string, Promise<unknown>>();

const lockKey = (principal: Principal) => (principal.kind === "bearer" ? `bearer:${principal.accessToken}` : "local");

const switched = new Map<string, () => Promise<void>>();

/** Undo any switch still in flight; for a SIGINT handler about to exit. */
export async function restoreSwitchedSessionTrees(): Promise<void> {
  await Promise.allSettled([...switched.values()].map((restore) => restore()));
}

export async function getSessionTree(principal: Principal): Promise<string> {
  const res = await fsFetch(principal, SESSION_TREE_URL, { headers: HEADERS });
  if (!res.ok) throw new Error(`Could not read the FamilySearch session's current tree: ${res.status} ${res.statusText}.`);
  const body = (await res.json()) as { treeId?: unknown };
  if (typeof body.treeId !== "string" || body.treeId === "") {
    throw new Error("FamilySearch returned no current tree for the session.");
  }
  return body.treeId;
}

/**
 * `restoring` marks the switch back: it skips the user's 429 pause (issue
 * #3999), which may have started during the call. After the call the restore
 * record is dropped, so a switch back the pause refused or held would leave the
 * session, which the user's open browser tabs share, on the other tree with
 * nothing to retry it.
 */
export async function setSessionTree(
  principal: Principal,
  treeId: string,
  opts: { restoring?: boolean } = {},
): Promise<void> {
  const res = await fsFetch(
    principal,
    SESSION_TREE_URL,
    { method: "POST", headers: HEADERS, body: JSON.stringify({ treeId }) },
    undefined,
    opts.restoring ? { ignoreUserPause: true } : undefined,
  );
  if (!res.ok) throw new Error(`Could not set the FamilySearch session's current tree to ${treeId}: ${res.status} ${res.statusText}.`);
}

/** Run `fn` holding the principal's session-tree lock, one caller at a time. */
export async function withSessionLock<T>(principal: Principal, fn: () => Promise<T>): Promise<T> {
  const key = lockKey(principal);
  const prior = locks.get(key) ?? Promise.resolve();
  const run = prior.catch(() => undefined).then(fn);
  locks.set(key, run);
  try {
    return await run;
  } finally {
    if (locks.get(key) === run) locks.delete(key);
  }
}

/** Run `fn` with the session switched to `treeId`, then switch back. */
export async function withSessionTree<T>(principal: Principal, treeId: string, fn: () => Promise<T>): Promise<T> {
  return withSessionLock(principal, () => withSessionTreeHeld(principal, treeId, fn));
}

/**
 * `withSessionTree` for a caller that already holds `withSessionLock`: the lock is
 * not re-entrant. The selection is read back after the switch and `fn` runs only
 * when it names `treeId`; otherwise the earlier tree is selected again and
 * nothing is sent.
 */
export async function withSessionTreeHeld<T>(principal: Principal, treeId: string, fn: () => Promise<T>): Promise<T> {
  const key = lockKey(principal);
  const msg = (x: unknown) => (x instanceof Error ? x.message : String(x));
  const original = await getSessionTree(principal);
  if (original === treeId) return fn();
  await setSessionTree(principal, treeId);
  const switchBack = () => setSessionTree(principal, original, { restoring: true });
  switched.set(key, switchBack);
  let result: T;
  try {
    const selected = await getSessionTree(principal);
    if (selected !== treeId) {
      throw new Error(
        `The FamilySearch session's current tree read back as ${selected}, not ${treeId}, so nothing was sent.`,
      );
    }
    result = await fn();
  } catch (e) {
    switched.delete(key);
    try {
      await switchBack();
    } catch (restore) {
      throw new Error(`${msg(e)} Restoring the session's current tree also failed: ${msg(restore)}`);
    }
    throw e;
  }
  switched.delete(key);
  await switchBack();
  return result;
}
