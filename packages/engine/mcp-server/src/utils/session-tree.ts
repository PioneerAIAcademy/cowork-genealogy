// The FamilySearch session's "current tree".
//
// Some tree endpoints take no tree parameter and answer from whichever tree the
// session has selected: `POST /service/tree/links/sources/attachments` ignores
// `?treeId=` and returns Family Tree attachments until the session is switched
// to a researcher tree, then returns that tree's (probed live 2026-10-21, issue
// #3408). Creating a person and the bulk read `?pids=` also follow the
// selection (measured 2026-12-08, `dev/probe-user-tree.ts`), and the ancestry
// and descendancy reads return facts only for the selected tree's people
// (measured 2026-12-10). The selection is per sign-in, not per request, so two
// calls for different trees on one sign-in would see each other's select. A
// browser signed in apart from the tools is its own session and does not share
// it (measured both ways, 2026-12-10).
//
// `withSessionTree` selects the tree asked for, runs the call, then selects
// Family Tree (`FAMILY_TREE`), one caller at a time per principal. It never
// reads the selection: there is nothing to put back. Asked for Family Tree, it
// sends that one select and no closing one. `withSessionLock` is the same lock
// for a caller that answers from the current tree without selecting one
// (`source_attachments` with no `treeId`). The lock is in-process only and not
// re-entrant: two processes sharing a sign-in can still interleave, and a
// caller already holding it uses `withSessionTreeHeld`.

import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fsFetch } from "./fs-fetch.js";

export const SESSION_TREE_URL =
  "https://www.familysearch.org/service/tree/tree-data/user/CURRENT/tree/session";

/** Family Tree, as the session service names it (the platform calls it `GLOBAL`). */
export const FAMILY_TREE = "PRIVATE";

/** One request's timeout and retry budget, as `tree_gaps` sizes each read. */
export interface SessionWindow {
  timeoutMs: number;
  budgetMs: number;
}

const HEADERS = {
  Accept: "application/json",
  "Content-Type": "application/json",
  "User-Agent": BROWSER_USER_AGENT,
};

const locks = new Map<string, Promise<unknown>>();

const lockKey = (principal: Principal) => (principal.kind === "bearer" ? `bearer:${principal.accessToken}` : "local");

const switched = new Map<string, () => Promise<void>>();

/** Select Family Tree for any switch still in flight; for a SIGINT handler about to exit. */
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
 * `restoring` marks the closing select of Family Tree: it skips the user's 429
 * pause (issue #3999), which may have started during the call. After the call
 * the record of the switch is dropped, so a closing select the pause refused or
 * held would leave the tools' session on the other tree with nothing to retry
 * it. `timeoutMs` and `budgetMs` size the request; left out, `fsFetch`'s
 * defaults apply.
 */
export async function setSessionTree(
  principal: Principal,
  treeId: string,
  opts: { restoring?: boolean; timeoutMs?: number; budgetMs?: number } = {},
): Promise<void> {
  const retry = opts.restoring
    ? { ignoreUserPause: true }
    : opts.budgetMs !== undefined
      ? { budgetMs: opts.budgetMs }
      : undefined;
  const res = await fsFetch(
    principal,
    SESSION_TREE_URL,
    { method: "POST", headers: HEADERS, body: JSON.stringify({ treeId }) },
    opts.timeoutMs,
    retry,
  );
  if (!res.ok) throw new Error(`Could not set the FamilySearch session's current tree to ${treeId}: ${res.status} ${res.statusText}.`);
}

export const LOCK_WAIT_MESSAGE =
  "The time limit was reached while another call on this FamilySearch sign-in held the session's current tree, " +
  "so nothing was read. Try again.";

/**
 * Run `fn` holding the principal's session-tree lock, one caller at a time.
 * With `waitUntil` (epoch ms), a caller still waiting for the lock then stops
 * waiting and rejects with `LOCK_WAIT_MESSAGE`; its `fn` never runs, and the
 * callers queued after it keep their order.
 */
export async function withSessionLock<T>(
  principal: Principal,
  fn: () => Promise<T>,
  waitUntil?: number,
): Promise<T> {
  const key = lockKey(principal);
  const prior = locks.get(key) ?? Promise.resolve();
  let abandoned = false;
  const run = prior
    .catch(() => undefined)
    .then(() => {
      if (abandoned) throw new Error(LOCK_WAIT_MESSAGE);
      return fn();
    });
  locks.set(key, run);
  const release = () => {
    if (locks.get(key) === run) locks.delete(key);
  };
  if (waitUntil === undefined) {
    try {
      return await run;
    } finally {
      release();
    }
  }
  // Handles `run`'s rejection too, so an abandoned caller's is never unhandled.
  run.then(release, release);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const held = await Promise.race([
    prior.then(
      () => true,
      () => true,
    ),
    new Promise<false>((resolve) => {
      // Set here, not after the await: the holder may finish in the same
      // microtask flush, and `fn` must not start once this caller has left.
      timer = setTimeout(() => {
        abandoned = true;
        resolve(false);
      }, Math.max(0, waitUntil - Date.now()));
    }),
  ]);
  clearTimeout(timer);
  if (!held) throw new Error(LOCK_WAIT_MESSAGE);
  return run;
}

/**
 * Run `fn` with the session on `treeId`, then on Family Tree. `window`, when
 * given, is read once the lock is held and sizes the opening select; it throws
 * to send nothing. `waitUntil` is `withSessionLock`'s.
 */
export async function withSessionTree<T>(
  principal: Principal,
  treeId: string,
  fn: () => Promise<T>,
  limits: { window?: () => SessionWindow; waitUntil?: number } = {},
): Promise<T> {
  return withSessionLock(principal, () => withSessionTreeHeld(principal, treeId, fn, limits.window), limits.waitUntil);
}

/**
 * `withSessionTree` for a caller that already holds `withSessionLock`: the lock
 * is not re-entrant. Selects `treeId`, runs `fn`, then selects Family Tree
 * whether `fn` answered or threw. Asked for Family Tree, it sends that one select
 * and no closing one. The selection is never read.
 */
export async function withSessionTreeHeld<T>(
  principal: Principal,
  treeId: string,
  fn: () => Promise<T>,
  window?: () => SessionWindow,
): Promise<T> {
  const key = lockKey(principal);
  const msg = (x: unknown) => (x instanceof Error ? x.message : String(x));
  const size = window?.();
  await setSessionTree(principal, treeId, size ? { timeoutMs: size.timeoutMs, budgetMs: size.budgetMs } : {});
  if (treeId === FAMILY_TREE) return fn();
  const toFamilyTree = () => setSessionTree(principal, FAMILY_TREE, { restoring: true });
  switched.set(key, toFamilyTree);
  let result: T;
  try {
    result = await fn();
  } catch (e) {
    switched.delete(key);
    try {
      await toFamilyTree();
    } catch (back) {
      throw new Error(`${msg(e)} Selecting Family Tree again also failed: ${msg(back)}`);
    }
    throw e;
  }
  switched.delete(key);
  await toFamilyTree();
  return result;
}
