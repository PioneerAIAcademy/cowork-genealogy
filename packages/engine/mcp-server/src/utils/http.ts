// Shared fetch wrapper with a bounded timeout. Node's global fetch has no
// timeout of its own — if an upstream connection (FamilySearch behind
// Imperva, the wiki-query-api sidecar, OpenRouter) stalls after accepting the
// TCP connection instead of erroring, a bare `fetch()` call hangs forever.
// Every tool that talks to an external service should call this instead of
// the global `fetch` directly.
//
// The budget covers headers AND body. `AbortSignal.timeout` runs from the
// moment it is created and keeps running after the headers arrive, so a body
// that is still streaming when it fires is aborted mid-read. That rejection
// comes out of `response.json()` / `.text()` / `.arrayBuffer()` at the call
// site, long after this function has returned — which is why the body readers
// are wrapped below rather than only the fetch itself. Size the timeout for
// the whole transfer, not just the round-trip to first byte.

import * as net from "node:net";

import { consumeFsBudgetSlot, isFsBudgetExhausted } from "./fs-budget.js";

export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

/**
 * How long Node waits on ONE address of a host before it abandons that socket and tries
 * the next (happy eyeballs, on by default since Node 20). Its own default is 250 ms,
 * which is less than some links take to connect at all. Measured 2026-10-22 from one
 * machine: 81 of 270 connects to the hosts this engine calls took over 250 ms, all 60
 * to the wiki host among them (261 to 337 ms); the slowest of the 270 took 1.2 s, and an
 * earlier run saw one of 3.4 s. Reading a wiki page in 20 fresh processes, `fetch` failed
 * with ETIMEDOUT in 9 at Node's 250 ms and in none at 2 s: that is what two seconds is
 * shown to fix, not every slow connect. A connect as slow as that 3.4 s one still loses
 * its address at two seconds unless it is the last address Node tries, which has no timer.
 * A longer wait is paid only by an address that is black-holed, neither answering nor
 * refusing: that now costs two seconds per NEW connection, where a refused or unreachable
 * one still fails at once.
 */
export const CONNECT_ATTEMPT_TIMEOUT_MS = 2_000;

/**
 * Raise that wait to at least `minMs`. Never lowers it, so a larger value someone set,
 * for example `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=5000`, stands.
 */
export function raiseConnectAttemptTimeout(minMs: number): void {
  // The .mcpb is declared for Node 18.0 and up and these two calls arrived in 18.18 and
  // 19.8. On an older Node there is nothing to raise, and calling them would throw at import.
  if (
    typeof net.getDefaultAutoSelectFamilyAttemptTimeout !== "function" ||
    typeof net.setDefaultAutoSelectFamilyAttemptTimeout !== "function"
  ) {
    return;
  }
  if (net.getDefaultAutoSelectFamilyAttemptTimeout() < minMs) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(minMs);
  }
}

// Once, when the module loads: this is the one module that calls the global `fetch`
// (tests/packaging/no-bare-fetch.test.ts), so every `fetch` has passed through it. The
// setting is process-wide, so other sockets in the same process, such as the hosted
// server's Postgres and S3 clients, get it too.
raiseConnectAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);

// Every `Response` method that consumes the body stream, and can therefore
// reject with the abort once the timeout fires mid-transfer.
const BODY_READERS = [
  "json",
  "text",
  "arrayBuffer",
  "blob",
  "bytes",
  "formData",
] as const;

function isTimeout(err: unknown): boolean {
  return err instanceof Error && err.name === "TimeoutError";
}

// Both throw sites below replace the underlying `TimeoutError` with a readable
// message, which drops the `name` a caller could have discriminated on. This
// marker puts that back, because the difference decides whether retrying is
// cheap: a transport failure never reached the upstream and costs nothing to
// re-attempt, while a timeout has already spent the entire budget and a second
// attempt doubles the worst case. `Symbol.for` so the check still holds if two
// copies of this module are ever loaded.
const TIMED_OUT = Symbol.for("cowork-genealogy.fetchWithTimeout.timedOut");

/** True for the timeout errors this module throws — not for transport failures. */
export function isFetchTimeout(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as Record<symbol, unknown>)[TIMED_OUT] === true
  );
}

function timeoutError(message: string): Error {
  const err = new Error(message);
  (err as unknown as Record<symbol, unknown>)[TIMED_OUT] = true;
  return err;
}

/**
 * Shadow the response's body-reading methods with versions that translate the
 * abort into the same readable message the fetch itself produces. Mutates the
 * instance rather than wrapping it in a Proxy so the response a caller gets is
 * the same object identity fetch returned — callers pass it around, and a
 * stand-in would be a second thing to reason about for no gain.
 */
function guardBodyReads(
  response: Response,
  url: string | URL,
  timeoutMs: number,
  onTimeout: (() => void) | undefined
): Response {
  for (const name of BODY_READERS) {
    const original = (response as unknown as Record<string, unknown>)[name];
    if (typeof original !== "function") continue;
    Object.defineProperty(response, name, {
      configurable: true,
      writable: true,
      value: async (...args: unknown[]) => {
        try {
          return await (original as (...a: unknown[]) => Promise<unknown>).apply(
            response,
            args
          );
        } catch (err) {
          if (isTimeout(err)) {
            notifyTimeout(onTimeout);
            throw timeoutError(
              `Request to ${url} timed out after ${timeoutMs}ms while reading the response body.`
            );
          }
          throw err;
        }
      },
    });
  }
  return response;
}

/** Runs a caller's timeout hook, which is a logging detail: one that throws
 *  must not replace the timeout error the caller is about to get. */
function notifyTimeout(onTimeout: (() => void) | undefined): void {
  try {
    onTimeout?.();
  } catch {
    // Deliberately swallowed; see above.
  }
}

/**
 * `onTimeout` is called when this request times out, whether waiting for the
 * response or while reading its body, just before the timeout error is thrown.
 * `fsFetch` uses it to log a FamilySearch call that never answered.
 */
export async function fetchWithTimeout(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS,
  onTimeout?: () => void
): Promise<Response> {
  // Before any network I/O, so a refused call never reaches the wire. Here and
  // not in `fsFetch`, because many FamilySearch calls never pass through it
  // (place-api, memories, fs-image-fetch, auth/refresh). Off unless the hosted
  // entrypoint configured it. Throws a marked error both retry loops rethrow.
  consumeFsBudgetSlot(String(url));

  let response: Response;
  try {
    // `signal` is spread last deliberately: no caller passes its own signal
    // today (grep `signal:` under src/ outside this file), and the timeout
    // must always win if one ever does — not silently drop the timeout.
    response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (isTimeout(err)) {
      notifyTimeout(onTimeout);
      throw timeoutError(`Request to ${url} timed out after ${timeoutMs}ms.`);
    }
    throw err;
  }
  return guardBodyReads(response, url, timeoutMs, onTimeout);
}

// Node's global `fetch` rejects with `TypeError: fetch failed` and hangs the
// real socket-level reason (ECONNRESET, ENOTFOUND, UND_ERR_*, a TLS error) off
// `.cause` — the bare `.message` is always the useless string "fetch failed".
// Walk that chain so a thrown "Could not reach …" carries the code that tells
// host-side from provider-side (#1594, #3031). `AggregateError.errors` is
// flattened too — a DNS attempt arrives as a bundle. Depth- and cycle-bounded
// so a self-referential cause cannot loop. `fetchWithTimeout`'s own timeout
// error already carries a full message and no `.cause`, so it passes through
// unchanged.
export function describeFetchError(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const push = (label: string) => {
    if (label && !parts.includes(label)) parts.push(label);
  };
  const labelOf = (e: unknown): string => {
    if (!(e instanceof Error)) return String(e);
    const code = (e as { code?: unknown }).code;
    return typeof code === "string" && code.length > 0
      ? `${code}: ${e.message}`
      : e.message;
  };
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 6 && current != null && !seen.has(current);
    depth++
  ) {
    seen.add(current);
    push(labelOf(current));
    const agg = (current as { errors?: unknown }).errors;
    if (Array.isArray(agg)) for (const e of agg) push(labelOf(e));
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join(" <- ") || "unknown error";
}

// ─── Retry with budget cap (issue #2054) ─────────────────────────────────────

/** HTTP statuses worth retrying: throttling and transient server faults. */
export const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

// Cap: 10 seconds for retry sleeps and for any attempt after the first,
// whose timeout is clamped to what remains. Total wall clock stays
// under timeoutMs + budget. Chosen so every
// tool's existing per-attempt timeout stays valid inside the Cowork bridge's
// 60s abort window. Configurable per call and in tests via `budgetMs`.
export const DEFAULT_RETRY_BUDGET_MS = 10_000;

/**
 * Retry-After in milliseconds, or null when the header is absent or not a
 * bare integer. Only the numeric (delay-seconds) form is honoured; the
 * HTTP-date form needs clock-skew handling and is treated as absent.
 */
export function retryAfterMs(res: Response): number | null {
  const header = res.headers.get("retry-after");
  if (header === null) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return Number(trimmed) * 1000;
}

export interface RetryBudgetOptions {
  /** Max attempts (including the first try). Default 3. */
  attempts?: number;
  /** Total wall-clock budget in ms for all attempts + sleeps. Default 10_000. */
  budgetMs?: number;
  /** Base delay for exponential backoff when no Retry-After. Default 200. */
  baseMs?: number;
  /**
   * Called with every retryable response (429, 5xx) as it arrives, BEFORE the
   * loop decides to retry it, return it or throw. A `Retry-After` longer than
   * the budget makes this loop throw rather than return, so a caller checking
   * the response after `fetchWithRetry` never sees that 429. `fsFetch` records
   * a connector user's 429 pause here (issue #3999).
   */
  onRetryableResponse?: (status: number, retryAfterMs: number | null) => void;
  /** Passed to every attempt's `fetchWithTimeout`: called each time one times
   *  out, a retried attempt included. */
  onTimeout?: () => void;
  /**
   * Awaited before every attempt, the first included, with how long it may
   * wait in ms (`pauseWaitAllowance`: inside the budget left, and leaving the
   * attempt's request time to run). It may wait inside that, or throw a
   * refusal marked for `isFsBudgetExhausted`, which the loop rethrows without
   * retrying. The wait comes out of the attempt's own time, never on top of
   * it, so a caller that sized `timeoutMs` and `budgetMs` to fit a ceiling
   * still fits it. `fsFetch` holds a paused connector user here (issue #3999).
   */
  beforeAttempt?: (maxWaitMs: number) => Promise<void>;
}

const retrySleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

/** The least a request keeps for itself when a pause wait comes out of its
 *  time, or half that time when it is shorter. A wait that left less would end
 *  in "timed out after 0ms", an unmarked failure that reads as the network
 *  rather than "try again in about N seconds". */
export const MIN_REQUEST_AFTER_WAIT_MS = 2_000;

/**
 * How long a pause may be waited out before a request whose time is `spanMs`,
 * with `leftMs` of the retry budget left: inside the budget, and leaving the
 * request at least MIN_REQUEST_AFTER_WAIT_MS (or half of `spanMs`). Past that,
 * the caller refuses instead of waiting.
 */
export function pauseWaitAllowance(spanMs: number, leftMs: number): number {
  const keep = Math.min(MIN_REQUEST_AFTER_WAIT_MS, spanMs / 2);
  return Math.max(0, Math.min(leftMs, spanMs - keep));
}

/**
 * `fetchWithTimeout` + automatic retry of transient failures.
 *
 * Retries on RETRYABLE_STATUS (429, 5xx), network errors, and per-attempt
 * timeouts. Returns the Response immediately for 2xx and permanent 4xx
 * (400/401/403/404). On exhaustion:
 *   - retryable HTTP status -> returns the last Response (caller's !response.ok
 *     block handles it, so existing error messaging is preserved)
 *   - thrown error (network/timeout) -> re-throws the last error
 *
 * Parses Retry-After when present and uses it as the next delay if it fits
 * inside the remaining budget; otherwise throws a descriptive error naming the
 * requested wait so the agent can tell the user how long to wait.
 */
export async function fetchWithRetry(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS,
  retryOpts: RetryBudgetOptions = {},
): Promise<Response> {
  const {
    attempts = 3,
    budgetMs = DEFAULT_RETRY_BUDGET_MS,
    baseMs = 200,
    onRetryableResponse,
    onTimeout,
    beforeAttempt,
  } = retryOpts;
  const deadline = Date.now() + budgetMs;
  let lastErr: unknown;
  let lastSocketErr: unknown;
  let lastResponse: Response | undefined;

  for (let attempt = 0; attempt < attempts; attempt++) {
    // Budget check before starting a new attempt (first attempt always runs).
    if (attempt > 0 && Date.now() >= deadline) break;

    let response: Response;
    try {
      // Inside the `try`, so a marked refusal takes the rethrow below. A wait
      // comes out of the call's time, never on top of it. `span` is how long
      // this attempt may run: the first until its own timeout, or until the
      // deadline when that is later and retries remain; a later one until the
      // deadline.
      const before = Date.now();
      const left = Math.max(0, deadline - before);
      const span = attempt > 0 ? left : attempts > 1 ? Math.max(timeoutMs, left) : timeoutMs;
      let waited = 0;
      if (beforeAttempt) {
        await beforeAttempt(pauseWaitAllowance(span, left));
        waited = Date.now() - before;
      }
      const attemptTimeout =
        attempt === 0
          ? Math.max(0, Math.min(timeoutMs, span - waited))
          : Math.min(timeoutMs, Math.max(0, deadline - Date.now()));
      response = await fetchWithTimeout(url, init, attemptTimeout, onTimeout);
    } catch (err) {
      // A spent budget is a LOCAL refusal, not a transport failure: nothing
      // reached the upstream, and retrying spends the next three attempts on
      // the same refusal plus two backoff sleeps. Rethrown even when a
      // retryable Response is already in hand (the `lastResponse` return
      // below) — handing back a stale 429 would name the wrong cause.
      if (isFsBudgetExhausted(err)) {
        // `lastResponse` holds a retryable Response (a 429/5xx from an earlier
        // attempt) that nothing will read now. An unconsumed undici body holds
        // its socket until GC (catalog-search.ts:793), and under a spent
        // process-wide budget this path runs for every caller.
        await lastResponse?.text().catch(() => "");
        throw err;
      }
      // Network error or per-attempt timeout — retryable.
      lastErr = err;
      if (!isFetchTimeout(err)) lastSocketErr = err;
      if (attempt >= attempts - 1) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const backoff = baseMs * 2 ** attempt;
      const delay = backoff + backoff * 0.5 * Math.random();
      // A backoff that would spend the rest of the budget leaves the next
      // attempt nothing to run on, so stop instead of sleeping into it.
      if (delay >= remaining) break;
      await retrySleep(delay);
      continue;
    }

    if (!RETRYABLE_STATUS.has(response.status)) {
      return response; // 2xx or permanent 4xx — done.
    }

    // Retryable HTTP status (429/5xx).
    onRetryableResponse?.(response.status, retryAfterMs(response));
    lastResponse = response;
    lastErr = new Error(
      `HTTP ${response.status} ${response.statusText}`,
    );

    if (attempt >= attempts - 1) break;

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    const ra = retryAfterMs(response);
    if (ra !== null && ra > remaining) {
      // Nothing reads this response once the loop throws, and an unread undici
      // body holds its socket until GC (the same reason as the drain above).
      await response.text().catch(() => "");
      throw new Error(
        `Server requested a ${Math.ceil(ra / 1000)}s wait (Retry-After: ${response.headers.get("retry-after")}), ` +
          `but only ${Math.ceil(remaining / 1000)}s of the ${Math.ceil(budgetMs / 1000)}s retry budget remains. ` +
          `The request may succeed if retried later.`,
      );
    }

    if (ra === null) {
      const backoff = baseMs * 2 ** attempt;
      const delay = backoff + backoff * 0.5 * Math.random();
      if (delay >= remaining) break;
      await retrySleep(delay);
    } else if (ra > 0) {
      await retrySleep(ra);
    }
  }

  // Exhausted: return the last retryable Response if we have one (so the
  // caller's !response.ok block can produce an LLM-actionable error), or
  // re-throw the last error (network/timeout).
  if (lastResponse !== undefined) return lastResponse;
  // A retry runs on what is left of the budget, so a late attempt can time
  // out after an earlier one failed with a real socket code. Hang that code
  // off the timeout so `describeFetchError` still names it (#3031).
  if (
    isFetchTimeout(lastErr) &&
    lastSocketErr !== undefined &&
    (lastErr as { cause?: unknown }).cause === undefined
  ) {
    (lastErr as { cause?: unknown }).cause = lastSocketErr;
  }
  throw lastErr;
}
