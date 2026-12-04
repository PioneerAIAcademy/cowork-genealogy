import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as net from "node:net";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import {
  describeFetchError,
  isFetchTimeout,
  fetchWithTimeout,
  fetchWithRetry,
  retryAfterMs,
  RETRYABLE_STATUS,
  DEFAULT_RETRY_BUDGET_MS,
  CONNECT_ATTEMPT_TIMEOUT_MS,
  MIN_REQUEST_AFTER_WAIT_MS,
  pauseWaitAllowance,
  raiseConnectAttemptTimeout,
} from "../../src/utils/http.js";
import { socketFetchFailure } from "../helpers/fetch-failed.js";
import * as fsBudget from "../../src/utils/fs-budget.js";
import { configureFsBudget, __resetFsBudgetForTests } from "../../src/utils/fs-budget.js";

beforeEach(() => {
  mockFetch.mockReset();
});

describe("fetchWithTimeout", () => {
  it("resolves normally when fetch responds before the timeout", async () => {
    const response = { ok: true, status: 200 };
    mockFetch.mockResolvedValue(response);

    const result = await fetchWithTimeout("https://example.com", {}, 1000);

    expect(result).toBe(response);
  });

  it("throws a clear timeout error when the upstream connection stalls", async () => {
    // Simulate a connection that stalls forever (Imperva/network hang) —
    // never resolves on its own — but honors the AbortSignal like a real
    // fetch implementation would, rejecting with a TimeoutError once
    // AbortSignal.timeout() fires. This is the exact failure mode that hung
    // volume_search for 236 minutes before fetchWithTimeout existed.
    mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("The operation timed out.");
          err.name = "TimeoutError";
          reject(err);
        });
      });
    });

    await expect(
      fetchWithTimeout("https://example.com/stalls", {}, 20)
    ).rejects.toThrow(/timed out after 20ms/);
  });

  it("propagates a genuine network error unchanged, not as a timeout", async () => {
    mockFetch.mockRejectedValue(new TypeError("fetch failed: ECONNRESET"));

    await expect(fetchWithTimeout("https://example.com", {}, 1000)).rejects.toThrow(
      "fetch failed: ECONNRESET"
    );
  });

  // The timeout is absolute from creation, so it can fire after the headers
  // have arrived while the body is still streaming. That rejection surfaces at
  // the call site's `.json()` / `.text()` / `.arrayBuffer()`, outside the
  // try/catch above — 40 such reads across 24 files, none of which handle it.
  describe("a timeout that fires mid-body", () => {
    function stalledBody(): Error {
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      return err;
    }

    it("translates an aborted json() read into the readable message", async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.reject(stalledBody()),
      });

      const response = await fetchWithTimeout("https://example.com/big", {}, 1000);

      await expect(response.json()).rejects.toThrow(
        "Request to https://example.com/big timed out after 1000ms while reading the response body."
      );
    });

    it("translates text() and arrayBuffer() the same way", async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        text: () => Promise.reject(stalledBody()),
        arrayBuffer: () => Promise.reject(stalledBody()),
      });

      const response = await fetchWithTimeout("https://example.com/big", {}, 1000);

      await expect(response.text()).rejects.toThrow(/while reading the response body/);
      await expect(response.arrayBuffer()).rejects.toThrow(
        /while reading the response body/
      );
    });

    it("leaves a successful body read and a non-timeout failure alone", async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ hits: 3 }),
        text: () => Promise.reject(new SyntaxError("Unexpected end of JSON input")),
      });

      const response = await fetchWithTimeout("https://example.com", {}, 1000);

      await expect(response.json()).resolves.toEqual({ hits: 3 });
      await expect(response.text()).rejects.toThrow("Unexpected end of JSON input");
    });

    it("returns the same response object, not a stand-in", async () => {
      const response = {
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      };
      mockFetch.mockResolvedValue(response);

      expect(await fetchWithTimeout("https://example.com", {}, 1000)).toBe(response);
    });
  });
});

// ─── retryAfterMs ──────────────────────────────────────────────────────────────

describe("retryAfterMs", () => {
  function res(headerValue: string | null): Response {
    return {
      headers: {
        get: (name: string) => (name.toLowerCase() === "retry-after" ? headerValue : null),
      },
    } as unknown as Response;
  }

  it("returns null when the header is absent", () => {
    expect(retryAfterMs(res(null))).toBeNull();
  });

  it("returns milliseconds for a numeric delay-seconds value", () => {
    expect(retryAfterMs(res("5"))).toBe(5000);
  });

  it("returns 0 for a zero-second delay", () => {
    expect(retryAfterMs(res("0"))).toBe(0);
  });

  it("returns null for an HTTP-date form", () => {
    expect(retryAfterMs(res("Thu, 01 Dec 1994 16:00:00 GMT"))).toBeNull();
  });

  it("returns null for an empty string", () => {
    expect(retryAfterMs(res(""))).toBeNull();
  });

  it("trims whitespace around the numeric value", () => {
    expect(retryAfterMs(res("  10  "))).toBe(10_000);
  });
});

// ─── RETRYABLE_STATUS ──────────────────────────────────────────────────────────

describe("RETRYABLE_STATUS", () => {
  it("contains exactly the expected set", () => {
    expect([...RETRYABLE_STATUS].sort()).toEqual([429, 500, 502, 503, 504]);
  });
});

// ─── fetchWithRetry ────────────────────────────────────────────────────────────

function mockResponse(
  status: number,
  opts?: { retryAfter?: string },
): Record<string, unknown> {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 429 ? "Too Many Requests" : status === 200 ? "OK" : `Status ${status}`,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "retry-after" ? (opts?.retryAfter ?? null) : null,
      forEach: () => {},
    },
    json: async () => ({}),
    text: async () => "",
  };
}

describe("fetchWithRetry", () => {
  // Use small budgets so tests finish fast.
  const fastOpts = { budgetMs: 5000, baseMs: 1 };

  it("returns 200 immediately without retry", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse(200));

    const res = await fetchWithRetry("https://example.com", {}, 1000, fastOpts);

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("retries a 429 then returns 200 on success", async () => {
    mockFetch
      .mockResolvedValueOnce(mockResponse(429))
      .mockResolvedValueOnce(mockResponse(200));

    const res = await fetchWithRetry("https://example.com", {}, 1000, fastOpts);

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("retries a 503 then returns 200 on success", async () => {
    mockFetch
      .mockResolvedValueOnce(mockResponse(503))
      .mockResolvedValueOnce(mockResponse(200));

    const res = await fetchWithRetry("https://example.com", {}, 1000, fastOpts);

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("retries a thrown timeout error then returns 200", async () => {
    const err = new Error("timed out");
    (err as unknown as Record<symbol, unknown>)[Symbol.for("cowork-genealogy.fetchWithTimeout.timedOut")] = true;
    mockFetch
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce(mockResponse(200));

    const res = await fetchWithRetry("https://example.com", {}, 1000, fastOpts);

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("keeps an earlier socket code when a later retry times out (#3031)", async () => {
    const stall = (_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("The operation timed out.");
          err.name = "TimeoutError";
          reject(err);
        });
      });
    mockFetch.mockRejectedValueOnce(socketFetchFailure()).mockImplementation(stall);

    const err = await fetchWithRetry("https://example.com", {}, 20, fastOpts).catch((e) => e);

    expect(isFetchTimeout(err)).toBe(true);
    expect(describeFetchError(err)).toMatch(/timed out after \d+ms\..*ETIMEDOUT/s);
  });

  it("retries a thrown network error then returns 200", async () => {
    mockFetch
      .mockRejectedValueOnce(new TypeError("fetch failed: ECONNRESET"))
      .mockResolvedValueOnce(mockResponse(200));

    const res = await fetchWithRetry("https://example.com", {}, 1000, fastOpts);

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("returns 404 immediately (no retry)", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse(404));

    const res = await fetchWithRetry("https://example.com", {}, 1000, fastOpts);

    expect(res.status).toBe(404);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("returns 401 immediately (no retry)", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse(401));

    const res = await fetchWithRetry("https://example.com", {}, 1000, fastOpts);

    expect(res.status).toBe(401);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("returns 400 immediately (no retry)", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse(400));

    const res = await fetchWithRetry("https://example.com", {}, 1000, fastOpts);

    expect(res.status).toBe(400);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("returns the last retryable Response when all attempts are exhausted", async () => {
    mockFetch.mockResolvedValue(mockResponse(429));

    const res = await fetchWithRetry("https://example.com", {}, 1000, {
      ...fastOpts,
      attempts: 3,
    });

    expect(res.status).toBe(429);
    expect(mockFetch.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("re-throws the last error when all attempts are exhausted with thrown errors", async () => {
    mockFetch.mockRejectedValue(new TypeError("fetch failed"));

    await expect(
      fetchWithRetry("https://example.com", {}, 1000, {
        ...fastOpts,
        attempts: 3,
      }),
    ).rejects.toThrow("fetch failed");

    expect(mockFetch.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("does not start new attempts after budget is exhausted", async () => {
    // Each 429 costs 50ms of an 80ms budget, so the second attempt leaves none
    // and the budget — not the attempt cap of 3 — stops the loop. The clock is
    // advanced by the mock, not by a real 50ms timer: under the full engine
    // suite's parallel load a real timer fired late, the first attempt alone
    // spent the budget, and the loop stopped at 1 call.
    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    mockFetch.mockImplementation(async () => {
      clock += 50;
      return mockResponse(429);
    });

    try {
      const res = await fetchWithRetry("https://example.com", {}, 1000, {
        budgetMs: 80,
        attempts: 3,
        baseMs: 1,
      });

      expect(res.status).toBe(429);
      // Budget expires before the third attempt can start.
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("stops instead of sleeping when the backoff would spend the rest of the budget (network error)", async () => {
    // A 40ms budget against a 200ms backoff: sleeping the remainder and then
    // retrying on ~0ms is what made probe-retry-budget.test.ts flaky (a timer
    // can wake a millisecond before Date.now() reaches the deadline).
    // A scheduled timer is the sleep itself; a wall-clock bound failed under
    // the full engine suite's load whether or not the code slept.
    mockFetch.mockRejectedValue(new TypeError("fetch failed"));
    const sleeps = vi.spyOn(globalThis, "setTimeout");

    try {
      await expect(
        fetchWithRetry("https://example.com", {}, 1000, {
          budgetMs: 40,
          attempts: 3,
          baseMs: 200,
        }),
      ).rejects.toThrow(/fetch failed/);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(sleeps).not.toHaveBeenCalled();
    } finally {
      sleeps.mockRestore();
    }
  });

  it("stops instead of sleeping when the backoff would spend the rest of the budget (retryable status)", async () => {
    mockFetch.mockResolvedValue(mockResponse(503));
    const sleeps = vi.spyOn(globalThis, "setTimeout");

    try {
      const res = await fetchWithRetry("https://example.com", {}, 1000, {
        budgetMs: 40,
        attempts: 3,
        baseMs: 200,
      });

      expect(res.status).toBe(503);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(sleeps).not.toHaveBeenCalled();
    } finally {
      sleeps.mockRestore();
    }
  });

  it("throws when Retry-After exceeds remaining budget", async () => {
    mockFetch.mockResolvedValue(mockResponse(429, { retryAfter: "60" }));

    await expect(
      fetchWithRetry("https://example.com", {}, 1000, {
        budgetMs: 5000,
        attempts: 3,
        baseMs: 1,
      }),
    ).rejects.toThrow(/Server requested a 60s wait/);
  });

  it("reads the body of the response it holds before throwing for a Retry-After past the budget", async () => {
    // An unread undici body keeps its socket until GC, and nothing else will
    // read this one once the loop throws.
    // fetchWithTimeout wraps each body reader on the response, so keep the spy
    // itself rather than reading it back off the response.
    const text = vi.fn(async () => "slow down");
    mockFetch.mockResolvedValueOnce({ ...mockResponse(429, { retryAfter: "60" }), text });
    await expect(
      fetchWithRetry("https://example.com", {}, 1000, { budgetMs: 5000, baseMs: 1 }),
    ).rejects.toThrow(/Server requested a 60s wait/);
    expect(text).toHaveBeenCalledTimes(1);
  });

  it("honours Retry-After within budget", async () => {
    mockFetch
      .mockResolvedValueOnce(mockResponse(429, { retryAfter: "1" }))
      .mockResolvedValueOnce(mockResponse(200));

    const start = Date.now();
    const res = await fetchWithRetry("https://example.com", {}, 1000, {
      budgetMs: 5000,
      attempts: 3,
      baseMs: 1,
    });
    const elapsed = Date.now() - start;

    expect(res.status).toBe(200);
    // Should have waited ~1000ms for the Retry-After
    expect(elapsed).toBeGreaterThanOrEqual(800);
  });

  it("uses the 10s default budget when the caller passes no retryOpts", async () => {
    vi.useFakeTimers();
    try {
      mockFetch.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve(mockResponse(429)), 6000)),
      );
      const p = fetchWithRetry("https://example.com", {}, 30_000);
      await vi.advanceTimersByTimeAsync(120_000);
      const res = await p;
      expect(res.status).toBe(429);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("describeFetchError", () => {
  it("walks .cause and AggregateError.errors down to the socket code (#3031)", () => {
    expect(describeFetchError(socketFetchFailure())).toBe(
      "fetch failed <- ETIMEDOUT: connect ETIMEDOUT 208.111.35.209:443",
    );
  });

  it("returns a plain error's message unchanged", () => {
    expect(describeFetchError(new Error("ECONNREFUSED"))).toBe("ECONNREFUSED");
  });

  it("stops on a cause that points back at itself", () => {
    const loop = new Error("loop") as Error & { cause?: unknown };
    loop.cause = loop;
    expect(describeFetchError(loop)).toBe("loop");
  });
});

// Node abandons an address after 250 ms by default, which is less than the connect time to
// the wiki host from the machine this was measured on (docs/architecture.md, the bullet on
// fetchWithRetry). The setting is process-wide, so every test puts it back.
describe("raiseConnectAttemptTimeout", () => {
  const original = net.getDefaultAutoSelectFamilyAttemptTimeout();
  afterEach(() => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(original);
    vi.doUnmock("node:net");
    vi.resetModules();
  });

  it("raises a lower default to the minimum", () => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(250);
    raiseConnectAttemptTimeout(2_000);
    expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(2_000);
  });

  it("leaves a higher default alone, such as one set through NODE_OPTIONS", () => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(5_000);
    raiseConnectAttemptTimeout(2_000);
    expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(5_000);
  });

  it("leaves a default equal to the minimum as it is", () => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(2_000);
    raiseConnectAttemptTimeout(2_000);
    expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(2_000);
  });

  it("is applied when the module loads: a process still on Node's own 250 ms comes out at the constant", async () => {
    net.setDefaultAutoSelectFamilyAttemptTimeout(250);
    vi.resetModules();
    const fresh = await import("../../src/utils/http.js");
    expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(fresh.CONNECT_ATTEMPT_TIMEOUT_MS);
  });

  it("is at least two seconds, the value the live trials passed at", () => {
    // 20 fresh processes reading a wiki page: 11 connected at Node's 250 ms, all 20 at 2,000 ms.
    // The slowest of 270 timed connects was 1,230 ms, so a floor of 1,000 would let the constant
    // fall to a value no trial passed at. The constant checked against itself would pass at 250,
    // so the floor is a literal.
    expect(CONNECT_ATTEMPT_TIMEOUT_MS).toBeGreaterThanOrEqual(2_000);
  });

  it("does nothing, and does not throw at import, on a Node without the setting", async () => {
    // The .mcpb is declared for Node 18.0 and up; the two calls arrived in 18.18 and 19.8.
    vi.doMock("node:net", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:net")>();
      return {
        ...actual,
        getDefaultAutoSelectFamilyAttemptTimeout: undefined,
        setDefaultAutoSelectFamilyAttemptTimeout: undefined,
      };
    });
    vi.resetModules();
    await expect(import("../../src/utils/http.js")).resolves.toHaveProperty("raiseConnectAttemptTimeout");
  });
});

// ---------------------------------------------------------------------------
// The two optional hooks `fsFetch` uses for a connector user's 429 pause
// (self-hosted beta E4, issue #3999). No caller that passes neither sees any
// change; the cases above all pass none.

describe("fetchWithRetry's onRetryableResponse and beforeAttempt hooks", () => {
  it("onRetryableResponse sees a 429 whose Retry-After is past the budget BEFORE the loop throws", async () => {
    const seen: Array<[number, number | null]> = [];
    mockFetch.mockResolvedValue(mockResponse(429, { retryAfter: "60" }));
    await expect(
      fetchWithRetry("https://example.com", {}, 1000, {
        budgetMs: 5000,
        baseMs: 1,
        onRetryableResponse: (status, ra) => seen.push([status, ra]),
      }),
    ).rejects.toThrow(/Server requested a 60s wait/);
    expect(seen).toEqual([[429, 60_000]]);
  });

  it("onRetryableResponse sees every retryable response, a 5xx and a header-less 429 included, and no 200", async () => {
    const seen: Array<[number, number | null]> = [];
    mockFetch
      .mockResolvedValueOnce(mockResponse(503))
      .mockResolvedValueOnce(mockResponse(429))
      .mockResolvedValueOnce(mockResponse(200));
    const res = await fetchWithRetry("https://example.com", {}, 1000, {
      budgetMs: 5000,
      baseMs: 1,
      onRetryableResponse: (status, ra) => seen.push([status, ra]),
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual([
      [503, null],
      [429, null],
    ]);
  });

  it("beforeAttempt runs before every attempt, and may wait only while the request keeps time to run", async () => {
    const maxWait: number[] = [];
    let firstStart = 0;
    let firstEnd = 0;
    let firstHook = 0;
    mockFetch
      .mockImplementationOnce(() => {
        firstStart = Date.now();
        return new Promise((resolve) =>
          setTimeout(() => {
            firstEnd = Date.now();
            resolve(mockResponse(503));
          }, 100),
        );
      })
      .mockResolvedValueOnce(mockResponse(200));
    const callStart = Date.now();
    const res = await fetchWithRetry("https://example.com", {}, 1000, {
      budgetMs: 5000,
      baseMs: 1,
      beforeAttempt: async (ms) => {
        if (maxWait.length === 0) firstHook = Date.now();
        maxWait.push(ms);
      },
    });
    expect(res.status).toBe(200);
    expect(maxWait).toHaveLength(2);
    // With retries left, the first attempt's time runs to the 5 s deadline,
    // which is later than its 1 s timeout; it keeps 2 s of that. The deadline is
    // set when the call starts, so the clock may tick between that and the first
    // hook: the wait is 3 s less exactly that time, measured by the same clock.
    expect(maxWait[0]).toBeLessThanOrEqual(3_000);
    expect(maxWait[0]).toBeGreaterThanOrEqual(3_000 - (firstHook - callStart));
    // A later one runs until the deadline, less the 2 s it keeps, so it loses at
    // least the time the first attempt took. Measured by the same clock rather
    // than assumed to be 100 ms: Node can fire a 100 ms timer a millisecond early.
    expect(maxWait[1]).toBeLessThanOrEqual(3_000 - (firstEnd - firstStart));
    expect(firstEnd - firstStart).toBeGreaterThanOrEqual(90);
    expect(maxWait[1]).toBeGreaterThan(2_000);
  });

  it("a first attempt with retries left still runs no longer than its own timeout, hook or no hook", async () => {
    // The first request hangs until its timeout fires; the retry answers at once.
    const hangThenOk = () => {
      const starts: number[] = [];
      const aborts: number[] = [];
      mockFetch.mockImplementationOnce((_url: string, init?: RequestInit) => {
        starts.push(Date.now());
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborts.push(Date.now());
            const err = new Error("The operation timed out.");
            err.name = "TimeoutError";
            reject(err);
          });
        });
      });
      mockFetch.mockResolvedValueOnce(mockResponse(200));
      return { firstRequestMs: () => aborts[0]! - starts[0]! };
    };

    // No hook: exactly the 1 s timeout, though the 5 s budget runs later.
    const plain = hangThenOk();
    expect((await fetchWithRetry("https://example.com", {}, 1000, { attempts: 2, budgetMs: 5000, baseMs: 1 })).status).toBe(200);
    expect(plain.firstRequestMs()).toBeGreaterThanOrEqual(950);
    expect(plain.firstRequestMs()).toBeLessThan(1_200);

    // A 200 ms wait in the hook may come out of the budget here, but the
    // request still gets no more than its own 1 s.
    const hooked = hangThenOk();
    const res = await fetchWithRetry("https://example.com", {}, 1000, {
      attempts: 2,
      budgetMs: 5000,
      baseMs: 1,
      beforeAttempt: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 200))),
    });
    expect(res.status).toBe(200);
    expect(hooked.firstRequestMs()).toBeGreaterThanOrEqual(950);
    expect(hooked.firstRequestMs()).toBeLessThan(1_200);
  });

  it("pauseWaitAllowance leaves the request at least 2 s, or half its time, and stays inside the budget", () => {
    expect(MIN_REQUEST_AFTER_WAIT_MS).toBe(2_000);
    expect(pauseWaitAllowance(30_000, 10_000)).toBe(10_000);
    expect(pauseWaitAllowance(10_000, 10_000)).toBe(8_000);
    expect(pauseWaitAllowance(1_000, 10_000)).toBe(500);
    expect(pauseWaitAllowance(5_000, 0)).toBe(0);
    expect(pauseWaitAllowance(0, 10_000)).toBe(0);
  });

  it("a wait in beforeAttempt comes out of the first attempt's timeout, never on top of it", async () => {
    // A connection that stalls until its timeout fires, as above.
    mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("The operation timed out.");
          err.name = "TimeoutError";
          reject(err);
        });
      });
    });
    const started = Date.now();
    const err = (await fetchWithRetry("https://example.com/stalls", {}, 1000, {
      attempts: 1,
      budgetMs: 5000,
      beforeAttempt: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 450))),
    }).catch((e: unknown) => e)) as Error;
    const elapsed = Date.now() - started;
    // The 450 ms wait left about 550 ms for the request: about 1 s in all, not 1.45 s.
    const timedOutAfter = Number(/timed out after (\d+)ms/.exec(err.message)?.[1]);
    expect(timedOutAfter).toBeGreaterThan(450);
    expect(timedOutAfter).toBeLessThanOrEqual(555);
    expect(elapsed).toBeLessThan(1_250);
  });

  it("a marked refusal from beforeAttempt is rethrown at once: no fetch, no retry", async () => {
    const refusal = fsBudget.markFsRefusal(new Error("FamilySearch asked this account to wait; try again in about 60 seconds."));
    let calls = 0;
    await expect(
      fetchWithRetry("https://example.com", {}, 1000, {
        budgetMs: 5000,
        baseMs: 1,
        beforeAttempt: async () => {
          calls++;
          throw refusal;
        },
      }),
    ).rejects.toBe(refusal);
    expect(calls).toBe(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("a marked refusal on a retry drops the 429 in hand and names the refusal, not the 429", async () => {
    const refusal = fsBudget.markFsRefusal(new Error("paused"));
    mockFetch.mockResolvedValueOnce(mockResponse(429));
    let calls = 0;
    await expect(
      fetchWithRetry("https://example.com", {}, 1000, {
        budgetMs: 5000,
        baseMs: 1,
        beforeAttempt: async () => {
          if (calls++ > 0) throw refusal;
        },
      }),
    ).rejects.toBe(refusal);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// The process-wide FamilySearch budget (self-hosted beta E4), which lives in
// fetchWithTimeout -- not fsFetch, because place-api.ts, memories.ts,
// fs-image-fetch.ts and auth/refresh.ts all reach FamilySearch without it.

describe("the FamilySearch budget inside fetchWithTimeout", () => {
  const FS = "https://www.familysearch.org/x";

  afterEach(() => {
    __resetFsBudgetForTests();
  });

  it("admits a call under the limit, and lets it reach the wire", async () => {
    configureFsBudget({ perMinute: 2 });
    mockFetch.mockResolvedValueOnce(mockResponse(200));

    const res = await fetchWithTimeout(FS);

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  // The card's own assertion: a refused call never reaches the network.
  it("refuses past the limit BEFORE any network I/O -- 0 fetch calls", async () => {
    configureFsBudget({ perMinute: 1 });
    mockFetch.mockResolvedValue(mockResponse(200));
    await fetchWithTimeout(FS);
    mockFetch.mockClear();

    await expect(fetchWithTimeout(FS)).rejects.toThrow(/budget is spent/);

    expect(mockFetch).toHaveBeenCalledTimes(0);
  });

  it("never counts a non-FamilySearch host, even at a limit of 1", async () => {
    configureFsBudget({ perMinute: 1 });
    mockFetch.mockResolvedValue(mockResponse(200));
    // OpenRouter and the wiki sidecar go through the same wrapper.
    await fetchWithTimeout("https://openrouter.ai/api/v1/chat/completions");
    await fetchWithTimeout("https://wiki.example.ts.net/search");

    await expect(fetchWithTimeout(FS)).resolves.toHaveProperty("status", 200);
  });

  it("does nothing when unconfigured, however many calls are made", async () => {
    mockFetch.mockResolvedValue(mockResponse(200));
    for (let i = 0; i < 25; i++) {
      await expect(fetchWithTimeout(FS)).resolves.toHaveProperty("status", 200);
    }
    expect(mockFetch).toHaveBeenCalledTimes(25);
  });
});

describe("fetchWithRetry does not retry a budget refusal", () => {
  const FS = "https://www.familysearch.org/x";
  const fastOpts = { budgetMs: 5000, baseMs: 1 };

  afterEach(() => {
    __resetFsBudgetForTests();
  });

  // The card's "worst plausible wrong PR": a plain Error on refusal, retried
  // three times. fetchWithRetry's catch treats every throw as a retryable
  // transport failure, so only the marker keeps one refusal from becoming
  // three -- each with a backoff sleep -- reported as unreachable.
  it("rethrows at once: one consume attempt, not three, and 0 fetch calls", async () => {
    configureFsBudget({ perMinute: 1 });
    mockFetch.mockResolvedValue(mockResponse(200));
    await fetchWithRetry(FS, {}, 1000, fastOpts); // spends the one slot
    mockFetch.mockClear();

    const spy = vi.spyOn(fsBudget, "consumeFsBudgetSlot");
    await expect(fetchWithRetry(FS, {}, 1000, fastOpts)).rejects.toThrow(/budget is spent/);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(0);
    spy.mockRestore();
  });

  // The exhaustion contract (http.ts: "return lastResponse so the caller's
  // !response.ok block can produce an LLM-actionable error") changes here: a
  // budget refusal throws even with a retryable Response in hand, because
  // handing back a stale 429 would name the wrong cause.
  it("throws rather than returning a retryable Response held from an earlier attempt", async () => {
    configureFsBudget({ perMinute: 2 });
    // First attempt spends a slot and comes back 429 (retryable); the retry is
    // then refused by the budget rather than returning that 429.
    mockFetch.mockResolvedValueOnce(mockResponse(429));
    mockFetch.mockResolvedValueOnce(mockResponse(429));

    await expect(fetchWithRetry(FS, {}, 1000, fastOpts)).rejects.toThrow(/budget is spent/);
  });

  // EVERY ATTEMPT counts, retries included -- the budget is what the upstream
  // sees, not what the caller meant to send. This belongs here and not in
  // fs-budget.test.ts, which cannot drive a retry: a version of this assertion
  // written there was three bare consume calls and could not fail.
  it("spends one slot PER ATTEMPT, so a retried call costs two", async () => {
    configureFsBudget({ perMinute: 2 });
    // Attempt 1 fails at the socket (retryable), attempt 2 succeeds. Two
    // attempts, so both slots are gone.
    mockFetch.mockRejectedValueOnce(socketFetchFailure());
    mockFetch.mockResolvedValueOnce(mockResponse(200));

    const res = await fetchWithRetry(FS, {}, 1000, fastOpts);
    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // A third call has no slot left -- which is only true if the FAILED
    // attempt consumed one.
    await expect(fetchWithTimeout(FS)).rejects.toThrow(/budget is spent/);
  });

  it("still retries an ordinary transport failure when the budget is off", async () => {
    mockFetch.mockRejectedValueOnce(socketFetchFailure());
    mockFetch.mockResolvedValueOnce(mockResponse(200));

    const res = await fetchWithRetry(FS, {}, 1000, fastOpts);

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
