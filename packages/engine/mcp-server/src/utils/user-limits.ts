// Per-user FamilySearch limits. Three of them.
//
// The first two are for connector callers only (self-hosted beta E4, per-user
// half; issue #3999), both keyed by the connector caller's `users.id`:
//
// - At most USER_CALL_CAP `tools/call` requests in flight per user, taken at the
//   door (`src/http-server.ts`). A call over the cap WAITS in FIFO order; it is
//   never refused, because `locality-guide` sends ten or more calls in one turn
//   and a refused call would read as a failed source (lead, rescope 2026-11-05).
//   A running call keeps its slot until it ends, even after its client hangs
//   up: the tool is still working, and releasing early would let a client that
//   drops its connections run any number of calls at once.
// - A pause when FamilySearch answers that user 429, taken in the authenticated
//   fetch (`src/utils/fs-fetch.ts`).
//
// Neither of those two touches the worker path or `LOCAL`: `connectorUserId` is
// undefined for both, and the door never takes a slot on the worker path.
//
// The third, the record-search budget (issue #4707), covers EVERY principal:
// FamilySearch slows record searches past about 30 a minute per FamilySearch
// user, and the `.mcpb`, the harnesses and the worker hit that limit as surely
// as a connector caller. Taken in the authenticated fetch.
//
// Module state on purpose, as in `fs-budget.ts`: the limits span requests, so
// they cannot hang off a `Principal` or a request.

import { createHash } from "node:crypto";
import type { Principal } from "../auth/principal.js";
import { markFsRefusal, monotonicNow } from "./fs-budget.js";

/** A constant, not a setting (issue #3999, "Decided (review-ready,
 *  2026-11-05)"): nothing yet needs another value. */
export const USER_CALL_CAP = 4;

/** The pause when a 429 carries no usable `Retry-After`. */
export const DEFAULT_FS_PAUSE_MS = 30_000;

/** The longest pause one 429 can set, as `FS_BUDGET_MAX_PER_MINUTE` bounds its
 *  setting. `Retry-After` is any run of digits, so a header of years, or one a
 *  proxy mangled, would otherwise shut a user out of FamilySearch until the
 *  process restarts. Past the cap the user's next call reaches FamilySearch,
 *  and a limit still in force answers 429 and pauses them again. */
export const FS_PAUSE_MAX_MS = 15 * 60_000;

/** The connector caller's user id, or undefined for every other principal
 *  (`LOCAL`, the worker's bearer). */
export function connectorUserId(principal: Principal): string | undefined {
  return principal.kind === "bearer" && principal.surface === "connector" ? principal.userId : undefined;
}

// ─── 4 calls at a time ──────────────────────────────────────────────────────

interface UserCalls {
  running: number;
  /** Waiting calls, oldest first. Each is handed a slot directly on release. */
  waiting: Array<() => void>;
}

let calls = new Map<string, UserCalls>();

/** Deleted once nothing is running or waiting, so the map holds only users
 *  with a call in flight, not every user ever seen. */
function dropIfIdle(userId: string, entry: UserCalls): void {
  if (entry.running === 0 && entry.waiting.length === 0 && calls.get(userId) === entry) {
    calls.delete(userId);
  }
}

/** Give the slot to the oldest waiter, or free it. */
function releaseSlot(userId: string, entry: UserCalls): void {
  const next = entry.waiting.shift();
  if (next) {
    next();
    return;
  }
  entry.running--;
  dropIfIdle(userId, entry);
}

/** Resolves to the entry the slot was taken from and whether the call had to
 *  wait for it, or null when `signal` aborted first (the waiter has left the
 *  queue and holds nothing). */
function acquireSlot(
  userId: string,
  signal: AbortSignal,
): Promise<{ entry: UserCalls; waited: boolean } | null> {
  let entry = calls.get(userId);
  if (!entry) {
    entry = { running: 0, waiting: [] };
    calls.set(userId, entry);
  }
  const mine = entry;
  if (signal.aborted) {
    dropIfIdle(userId, mine);
    return Promise.resolve(null);
  }
  if (mine.running < USER_CALL_CAP && mine.waiting.length === 0) {
    mine.running++;
    return Promise.resolve({ entry: mine, waited: false });
  }
  return new Promise<{ entry: UserCalls; waited: boolean } | null>((resolve) => {
    const grant = () => {
      signal.removeEventListener("abort", leave);
      resolve({ entry: mine, waited: true });
    };
    const leave = () => {
      const at = mine.waiting.indexOf(grant);
      if (at !== -1) mine.waiting.splice(at, 1);
      dropIfIdle(userId, mine);
      resolve(null);
    };
    mine.waiting.push(grant);
    signal.addEventListener("abort", leave, { once: true });
  });
}

/**
 * Run `fn` holding one of `userId`'s USER_CALL_CAP slots, waiting FIFO for one
 * when they are all taken. `fn` is told whether the call waited, so the door
 * can check again what it checked before the wait. Returns false, without
 * running `fn`, when `signal` aborts first (a client that hung up while its
 * call waited). The slot is released however `fn` ends, a throw included.
 */
export async function runWithUserCallSlot(
  userId: string,
  signal: AbortSignal,
  fn: (waited: boolean) => Promise<void>,
): Promise<boolean> {
  const granted = await acquireSlot(userId, signal);
  if (granted === null) return false;
  const { entry, waited } = granted;
  // Released into the entry it was taken from, never one looked up again.
  const release = () => releaseSlot(userId, entry);
  // Granted in the same turn the client hung up: the call must still not run.
  if (signal.aborted) {
    release();
    return false;
  }
  try {
    await fn(waited);
  } finally {
    release();
  }
  return true;
}

// ─── The 429 pause ──────────────────────────────────────────────────────────
//
// What it does NOT cover: `withSessionTree`'s switch back (`ignoreUserPause`),
// which the pause must never refuse or hold; and anonymous
// FamilySearch calls, which carry no principal, so
// `utils/place-api.ts`, `utils/memories.ts`'s unauthenticated lookups and story
// text, `utils/fs-image-fetch.ts`'s public memory artifacts and
// `tools/external-links-search.ts` stay under the process-wide budget only.
//
// "Per user" assumes FamilySearch's 429s are per token. That is UNVERIFIED: if
// they are per IP address, every connector user shares this server's one
// address and pausing one user protects nobody else. (The record-search limit
// below IS measured per user, 2026-11-26; it answers with a delay, not a 429.)

/** When each paused user's pause ends, on the `monotonicNow()` clock. */
let pausedUntil = new Map<string, number>();

/**
 * Record a 429 for `userId`: paused for `retryAfterMs`, at most
 * FS_PAUSE_MAX_MS, or DEFAULT_FS_PAUSE_MS when the header was absent or
 * unparseable (`retryAfterMs` null, or not a number). A shorter pause never
 * cuts a longer one short. Never throws.
 */
export function recordFsPause(userId: string, retryAfterMs: number | null, now: number = monotonicNow()): void {
  // Expired entries go here, the one place the map grows.
  for (const [user, until] of pausedUntil) if (until <= now) pausedUntil.delete(user);
  // NaN would fail every comparison in `awaitFsPause` and loop it forever.
  const pauseMs = retryAfterMs === null || Number.isNaN(retryAfterMs) ? DEFAULT_FS_PAUSE_MS : retryAfterMs;
  const until = now + Math.min(pauseMs, FS_PAUSE_MAX_MS);
  if (!(until > now)) return;
  const current = pausedUntil.get(userId);
  if (current === undefined || until > current) pausedUntil.set(userId, until);
}

function pausedError(waitMs: number): Error {
  const seconds = Math.max(1, Math.ceil(waitMs / 1000));
  return markFsRefusal(
    new Error(
      `FamilySearch asked this account to wait; try again in about ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
    ),
  );
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Before a FamilySearch call from `userId`: return at once when not paused;
 * wait the pause out when it ends within `budgetMs`; otherwise throw, before
 * any network I/O, a refusal marked for `isFsBudgetExhausted`, so both retry
 * loops (`fetchWithRetry`, `place-resolver.ts`'s `withRetry`) rethrow it rather
 * than retry it.
 *
 * Waiting past the budget was rejected (issue #3999, "Decided (review-ready,
 * 2026-11-05)"): a 300 s `Retry-After` would outlast Claude's per-call timeout
 * and look like a hang. The deadline is fixed on entry, so a pause another call
 * extends mid-wait cannot buy a second full budget.
 */
export async function awaitFsPause(
  userId: string,
  budgetMs: number,
  clock: () => number = monotonicNow,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<void> {
  const deadline = clock() + budgetMs;
  for (;;) {
    const until = pausedUntil.get(userId);
    if (until === undefined) return;
    const now = clock();
    if (until <= now) {
      if (pausedUntil.get(userId) === until) pausedUntil.delete(userId);
      return;
    }
    if (until > deadline) throw pausedError(until - now);
    await sleep(until - now);
  }
}

// ─── The record-search budget ───────────────────────────────────────────────
//
// Measured 2026-11-26 (issue #4707; docs/specs/record-search-tool-spec-v2.md,
// "FamilySearch's per-user record-search limit"): about 30 record searches per
// FamilySearch user per 60 s. Past that FamilySearch holds every request 3-11 s
// and then answers 200, with no 429 and no Retry-After, and each request made
// while over the limit restarts the minute. A deep page counts as three.
//
// So the budget keeps each user at RECORD_SEARCH_BUDGET requests in any rolling
// RECORD_SEARCH_WINDOW_MS, below the limit. Every attempt counts, retries
// included: the limit is what FamilySearch sees.
//
// Waiters are served in arrival order, so a deep page (cost 3) is not starved
// by single requests arriving after it. Per process: two processes on one
// account each get the full budget.

export const RECORD_SEARCH_BUDGET = 25;
export const RECORD_SEARCH_WINDOW_MS = 60_000;

const RECORD_SEARCH_PATH = "/service/search/hr/v2/personas";

/** What one request to `url` costs against the record-search budget: 0 for
 *  anything but a FamilySearch record search, 0 for a count-only search
 *  (`count=0`, which FamilySearch leaves outside its limit: probe section M),
 *  3 for a deep page (`count` 100 or more with `offset` past 999, the measured
 *  definition), else 1. A URL with no `count` costs 1: `Number(null)` is 0. */
export function recordSearchCost(url: string): number {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 0;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "familysearch.org" && !host.endsWith(".familysearch.org")) return 0;
  if (!parsed.pathname.startsWith(RECORD_SEARCH_PATH)) return 0;
  if (parsed.searchParams.get("count") === "0") return 0;
  const count = Number(parsed.searchParams.get("count"));
  const offset = Number(parsed.searchParams.get("offset"));
  return count >= 100 && offset > 999 ? 3 : 1;
}

/** Whose budget a request spends: the connector user, the worker's bearer
 *  (hashed, so the map never holds a token), or the one `LOCAL` user. The
 *  worker's bearer is the project owner's grant, re-read at every attempt and
 *  replaced only when the web tier refreshes it, so its key changes at refresh. */
export function budgetKey(principal: Principal): string {
  if (principal.kind === "local") return "local";
  const userId = connectorUserId(principal);
  if (userId !== undefined) return `connector:${userId}`;
  return `worker:${createHash("sha256").update(principal.accessToken).digest("hex")}`;
}

interface Waiter {
  cost: number;
}

interface SearchBudget {
  /** One timestamp per request counted in the window, oldest first. */
  sent: number[];
  /** Requests waiting for room, oldest first. */
  queue: Waiter[];
}

let budgets = new Map<string, SearchBudget>();

/** Drop every key's expired timestamps, and the keys left with nothing. All
 *  keys, not just the one asked about, so a worker key from a token since
 *  refreshed does not stay in the map. */
function sweepBudgets(now: number): void {
  const cutoff = now - RECORD_SEARCH_WINDOW_MS;
  for (const [key, b] of budgets) {
    while (b.sent.length > 0 && b.sent[0]! <= cutoff) b.sent.shift();
    if (b.sent.length === 0 && b.queue.length === 0) budgets.delete(key);
  }
}

/** When `ahead + cost` more requests fit, counting `ahead` as already sent:
 *  `now` when they fit already, else when enough of the oldest expire. */
function freeAt(b: SearchBudget | undefined, ahead: number, cost: number, now: number): number {
  const used = (b?.sent.length ?? 0) + ahead;
  const over = used + cost - RECORD_SEARCH_BUDGET;
  if (over <= 0) return now;
  // More than the window holds can only fit once every request now in it has
  // expired and the ones queued ahead have gone out and expired too: the
  // latest moment we can name is a full window from now.
  const sent = b?.sent ?? [];
  if (over > sent.length) return now + RECORD_SEARCH_WINDOW_MS;
  return sent[over - 1]! + RECORD_SEARCH_WINDOW_MS;
}

function budgetSpentError(waitMs: number): Error {
  const seconds = Math.max(1, Math.ceil(waitMs / 1000));
  return markFsRefusal(
    new Error(
      "FamilySearch slows record searches past about 30 a minute per account, and this account has used " +
        `its share; try again in about ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
    ),
  );
}

/**
 * When `cost` record-search requests will fit `key`'s budget, behind every
 * request already waiting for it: `now` when they fit already. Takes nothing.
 * For a caller that must decide before it starts several requests whether they
 * will fit (a place expansion).
 */
export function recordSearchSlotsFreeAt(key: string, cost: number, clock: () => number = monotonicNow): number {
  const now = clock();
  sweepBudgets(now);
  const b = budgets.get(key);
  const queued = b?.queue.reduce((n, w) => n + w.cost, 0) ?? 0;
  return freeAt(b, queued, cost, now);
}

/** The refusal `recordSearchSlotsFreeAt` callers throw when the room comes too
 *  late. */
export function recordSearchBudgetRefusal(waitMs: number): Error {
  return budgetSpentError(waitMs);
}

/**
 * Before a FamilySearch record search: take `cost` slots of `key`'s budget,
 * waiting in arrival order for room when it frees within `maxWaitMs`;
 * otherwise throw, before any network I/O, a refusal marked for
 * `isFsBudgetExhausted`, which both retry loops rethrow rather than retry. The
 * deadline is fixed on entry. A cost of 0 takes nothing.
 */
export async function awaitRecordSearchSlot(
  key: string,
  cost: number,
  maxWaitMs: number,
  clock: () => number = monotonicNow,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<void> {
  if (cost <= 0) return;
  const start = clock();
  const deadline = start + maxWaitMs;
  sweepBudgets(start);
  let b = budgets.get(key);
  if (!b) {
    b = { sent: [], queue: [] };
    budgets.set(key, b);
  }
  const mine = b;
  const me: Waiter = { cost };
  mine.queue.push(me);
  const leave = () => {
    const at = mine.queue.indexOf(me);
    if (at !== -1) mine.queue.splice(at, 1);
  };
  for (;;) {
    const now = clock();
    sweepBudgets(now);
    // The sweep may have dropped an emptied entry; ours still holds our waiter,
    // so it is never empty while we are in its queue. Put it back if it went.
    if (budgets.get(key) !== mine) budgets.set(key, mine);
    const at = mine.queue.indexOf(me);
    const ahead = mine.queue.slice(0, at).reduce((n, w) => n + w.cost, 0);
    const when = freeAt(mine, ahead, cost, now);
    if (at === 0 && when <= now) {
      // No await between this check and the push: nothing else runs here.
      leave();
      for (let i = 0; i < cost; i++) mine.sent.push(now);
      return;
    }
    if (when > deadline) {
      leave();
      throw budgetSpentError(when - now);
    }
    // At the head, `when` is the next moment room can open. Behind the head,
    // `when` already counts the costs queued ahead, so this is no busy loop:
    // it sleeps until the room it is waiting for can exist.
    await sleep(Math.max(1, when - now));
  }
}

// ─── Tests ──────────────────────────────────────────────────────────────────

/** Test-only reset (a restart, as far as the limits can tell). */
export function __resetUserLimitsForTests(): void {
  calls = new Map();
  pausedUntil = new Map();
  budgets = new Map();
}

/** Test-only view: how many users the slot map tracks, one user's running and
 *  waiting counts, and how many users are paused. */
export function __userLimitsStateForTests(userId?: string): {
  users: number;
  running: number;
  waiting: number;
  pausedUsers: number;
  budgetKeys: string[];
} {
  const entry = userId === undefined ? undefined : calls.get(userId);
  return {
    users: calls.size,
    running: entry?.running ?? 0,
    waiting: entry?.waiting.length ?? 0,
    pausedUsers: pausedUntil.size,
    budgetKeys: [...budgets.keys()],
  };
}

/** Test-only view of one key's record-search budget. */
export function __recordSearchBudgetForTests(key: string): { sent: number; queued: number } {
  const b = budgets.get(key);
  return { sent: b?.sent.length ?? 0, queued: b?.queue.length ?? 0 };
}
