import { LOCAL } from "../../src/auth/principal.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

import { imageSearchTool, listGroupImageIds } from "../../src/tools/image-search.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { BROWSER_USER_AGENT } from "../../src/constants.js";
import { socketFetchFailure } from "../helpers/fetch-failed.js";
import { callTool } from "../helpers/call-tool.js";

const mockedGetValidToken = vi.mocked(getValidToken);
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const SAMPLE_CHILDREN: Record<string, string> = {
  "TH-1951-22159-52423-62": "004884748_02613",
  "TH-1951-22159-52571-81": "004884748_02614",
  "TH-1942-22159-53144-63": "004884748_02615",
};

function okChildren(data: Record<string, string> = SAMPLE_CHILDREN) {
  return Promise.resolve({ ok: true, status: 200, json: async () => data });
}

function okApid(apid: string) {
  return Promise.resolve({ ok: true, status: 200, text: async () => apid });
}

beforeEach(() => {
  mockFetch.mockReset();
  mockedGetValidToken.mockReset();
  mockedGetValidToken.mockResolvedValue("test-token");
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Test 1 — split form uses last segment, calls children/names directly
it("split form: uses last _ segment as groupId, skips apid lookup", async () => {
  mockFetch.mockResolvedValueOnce(okChildren());

  await imageSearchTool({ imageGroupNumber: "007621224_005_M99P-2TQ" }, LOCAL);

  expect(mockFetch).toHaveBeenCalledTimes(1);
  const url = mockFetch.mock.calls[0][0] as string;
  expect(url).toContain("/artifact/group/M99P-2TQ/children/names");
});

// Test 2 — bare form calls apid then children/names
it("bare form: calls apid endpoint, then children/names with the apid", async () => {
  mockFetch
    .mockResolvedValueOnce(okApid("TH-1942-27199-5790-22"))
    .mockResolvedValueOnce(okChildren());

  await imageSearchTool({ imageGroupNumber: "007621224" }, LOCAL);

  expect(mockFetch).toHaveBeenCalledTimes(2);
  const apidUrl = mockFetch.mock.calls[0][0] as string;
  const childrenUrl = mockFetch.mock.calls[1][0] as string;
  expect(apidUrl).toContain("/group/007621224/apid");
  expect(childrenUrl).toContain(
    "/artifact/group/TH-1942-27199-5790-22/children/names"
  );
});

// Test 3 — apid body is plain text, whitespace is trimmed
it("reads apid body as plain text and trims whitespace", async () => {
  mockFetch
    .mockResolvedValueOnce(
      okApid("  TH-1942-27199-5790-22  \n")
    )
    .mockResolvedValueOnce(okChildren());

  await imageSearchTool({ imageGroupNumber: "007621224" }, LOCAL);

  const childrenUrl = mockFetch.mock.calls[1][0] as string;
  expect(childrenUrl).toContain(
    "/artifact/group/TH-1942-27199-5790-22/children/names"
  );
});

// Test 4 — returns imageId values (not apid keys), sorted ascending
it("returns imageId values sorted ascending", async () => {
  mockFetch.mockResolvedValueOnce(
    okChildren({
      "TH-A": "004884748_02615",
      "TH-B": "004884748_02613",
      "TH-C": "004884748_02614",
    })
  );

  const result = await listGroupImageIds("007621224_005_M99P-2TQ", LOCAL);

  expect(result).toEqual([
    "004884748_02613",
    "004884748_02614",
    "004884748_02615",
  ]);
});

// Test 5 — throws when imageGroupNumber is missing
it("throws when imageGroupNumber is missing", async () => {
  await expect(
    imageSearchTool({ imageGroupNumber: "" }, LOCAL)
  ).rejects.toThrow("image_search requires an imageGroupNumber.");
  expect(mockFetch).not.toHaveBeenCalled();
});

// Test 6 — throws when apid lookup fails
it("throws when apid lookup returns non-OK", async () => {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status: 404,
    statusText: "Not Found",
  });

  await expect(
    imageSearchTool({ imageGroupNumber: "007621224" }, LOCAL)
  ).rejects.toThrow(
    "Could not resolve image group number 007621224 to an image group."
  );
});

// Test 7 — empty response returns a zero count and no ranges
it("returns imageCount 0 for an empty {} response", async () => {
  mockFetch.mockResolvedValueOnce(okChildren({}));

  const result = await imageSearchTool({
    imageGroupNumber: "007621224_005_M99P-2TQ",
  }, LOCAL);

  expect(result).toEqual({ imageCount: 0, imageIdRanges: [] });
});

// Test 8 — auth error propagates
it("throws auth error when not authenticated", async () => {
  mockedGetValidToken.mockRejectedValueOnce(
    new Error(
      "User is not logged in to FamilySearch. Call the login tool to authenticate."
    )
  );

  await expect(
    imageSearchTool({ imageGroupNumber: "007621224" }, LOCAL)
  ).rejects.toThrow(/not logged in/);
  expect(mockFetch).not.toHaveBeenCalled();
});

// Test 9 — 401 on children/names
it("throws on 401 with re-login guidance", async () => {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status: 401,
    statusText: "Unauthorized",
  });

  await expect(
    imageSearchTool({ imageGroupNumber: "007621224_005_M99P-2TQ" }, LOCAL)
  ).rejects.toThrow(
    "FamilySearch session not accepted; call the login tool to re-authenticate."
  );
});

// Test 10 — network error (retried by fetchWithRetry before surfacing)
it("throws on network error", async () => {
  mockFetch.mockRejectedValue(socketFetchFailure());

  await expect(
    imageSearchTool({ imageGroupNumber: "007621224_005_M99P-2TQ" }, LOCAL)
  ).rejects.toThrow(
    /Could not reach FamilySearch image search API: fetch failed <- ETIMEDOUT/
  );
});

// Test 11 — header contract on children/names call
it("sends correct headers on children/names call", async () => {
  mockFetch.mockResolvedValueOnce(okChildren());

  await imageSearchTool({ imageGroupNumber: "007621224_005_M99P-2TQ" }, LOCAL);

  const init = mockFetch.mock.calls[0][1] as RequestInit;
  const hdrs = new Headers(init.headers as HeadersInit);
  expect(hdrs.get("Authorization")).toBe("Bearer test-token");
  expect(hdrs.get("Accept")).toBe("application/json");
  expect(hdrs.get("User-Agent")).toBe(BROWSER_USER_AGENT);
  expect(hdrs.get("FS-User-Agent-Chain")).toBe("chesworth");
});

// ---------------------------------------------------------------------------
// Defective children/names responses.
//
// Observed live 2026-08-25 on group M9SW-1CG (Barsebäck, 004514823_003): the
// endpoint returned its full 164 keys but sent `null` as the VALUE of one of
// them, for image 004514823_00672. `Record<string, string>` is asserted, not
// checked, so the null reached the id list — and the real image vanished from
// the list, making that page unreachable for the rest of the run. Nine other
// calls to the same group were clean, so this is upstream flakiness the tool
// has to absorb rather than trust away.
// ---------------------------------------------------------------------------

const DEFECTIVE_CHILDREN = {
  "TH-A": "004514823_00671",
  "TH-B": null,
  "TH-C": "004514823_00673",
} as unknown as Record<string, string>;

const REPAIRED_CHILDREN: Record<string, string> = {
  "TH-A": "004514823_00671",
  "TH-B": "004514823_00672",
  "TH-C": "004514823_00673",
};

// Test 12 — a null value never reaches the caller
it("drops non-string values instead of emitting them as image IDs", async () => {
  mockFetch
    .mockResolvedValueOnce(okChildren(DEFECTIVE_CHILDREN))
    .mockResolvedValueOnce(okChildren(DEFECTIVE_CHILDREN));

  const result = await listGroupImageIds("004514823_003_M9SW-1CG", LOCAL);

  expect(result).not.toContain(null);
  expect(result.every((id) => typeof id === "string")).toBe(true);
});

// Test 13 — a defective response is re-requested once, recovering the lost image
it("re-requests once on a defective response and recovers the dropped image", async () => {
  mockFetch
    .mockResolvedValueOnce(okChildren(DEFECTIVE_CHILDREN))
    .mockResolvedValueOnce(okChildren(REPAIRED_CHILDREN));

  const result = await listGroupImageIds("004514823_003_M9SW-1CG", LOCAL);

  expect(mockFetch).toHaveBeenCalledTimes(2);
  expect(result).toEqual([
    "004514823_00671",
    "004514823_00672",
    "004514823_00673",
  ]);
});

// Test 14 — a clean response is never re-requested
it("does not re-request when the first response is clean", async () => {
  mockFetch.mockResolvedValueOnce(okChildren(REPAIRED_CHILDREN));

  await imageSearchTool({ imageGroupNumber: "004514823_003_M9SW-1CG" }, LOCAL);

  expect(mockFetch).toHaveBeenCalledTimes(1);
});

// Test 15 — still defective on retry: return what is there, do not throw
it("returns the surviving IDs when the retry is also defective", async () => {
  mockFetch
    .mockResolvedValueOnce(okChildren(DEFECTIVE_CHILDREN))
    .mockResolvedValueOnce(okChildren(DEFECTIVE_CHILDREN));

  const result = await listGroupImageIds("004514823_003_M9SW-1CG", LOCAL);

  expect(result).toEqual([
    "004514823_00671",
    "004514823_00673",
  ]);
});

// Test 16 — a retry that REJECTS must not lose the usable IDs from attempt one.
// Reviewed catch on #1921: the re-request was unwrapped, so a 500/timeout/401 on
// the second call threw and the caller got nothing — strictly worse than the
// pre-filter behaviour, which at least returned the 163 survivors.
it("keeps the surviving IDs when the retry rejects", async () => {
  // First fetchChildren succeeds (defective), all subsequent calls reject
  // (fetchWithRetry retries the rejection before re-throwing).
  mockFetch
    .mockResolvedValueOnce(okChildren(DEFECTIVE_CHILDREN))
    .mockRejectedValue(new Error("ECONNRESET"));

  const result = await listGroupImageIds("004514823_003_M9SW-1CG", LOCAL);

  expect(result).toEqual([
    "004514823_00671",
    "004514823_00673",
  ]);
});

// Test 17 — same guarantee when the retry is a non-OK HTTP response.
it("keeps the surviving IDs when the retry returns a server error", async () => {
  // First fetchChildren succeeds (defective), all subsequent calls return 500
  // (fetchWithRetry retries the 500 before returning the last response).
  mockFetch
    .mockResolvedValueOnce(okChildren(DEFECTIVE_CHILDREN))
    .mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      headers: new Headers(),
    });

  const result = await listGroupImageIds("004514823_003_M9SW-1CG", LOCAL);

  expect(result).toEqual([
    "004514823_00671",
    "004514823_00673",
  ]);
});

// Test 18 — usable IDs win over a lower dropped count. A clean but shorter
// retry must not displace a longer defective one: 2 clean IDs are worse than
// 3 usable ones, whatever `dropped` says.
it("does not let a clean but shorter retry displace more usable IDs", async () => {
  mockFetch
    .mockResolvedValueOnce(
      okChildren({
        "TH-A": "004514823_00671",
        "TH-B": "004514823_00672",
        "TH-C": "004514823_00673",
        "TH-D": null,
      } as unknown as Record<string, string>)
    )
    .mockResolvedValueOnce(
      okChildren({
        "TH-A": "004514823_00671",
        "TH-B": "004514823_00672",
      })
    );

  const result = await listGroupImageIds("004514823_003_M9SW-1CG", LOCAL);

  expect(result).toEqual([
    "004514823_00671",
    "004514823_00672",
    "004514823_00673",
  ]);
});

// ─── Within-item addressing (item / itemImage) ──────────────────────────────
// A fake film shaped like the live 004528134 (probed 2026-10-02): image-bearing
// groups in film order, then image-less ones; group 5's metadata is refused.

interface FakeGroup {
  id: string;
  images?: (string | null)[];
  status?: number;
  meta?: { groupName?: string; coverages?: { place?: string }[] } | number;
}

function filmGroups(): FakeGroup[] {
  const span = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `004528134_${String(from + i).padStart(5, "0")}`);
  const named = (id: string, n: number, place: string, from: number, to: number): FakeGroup => ({
    id,
    images: span(from, to),
    meta: { groupName: `004528134_${String(n).padStart(3, "0")}_${id}`, coverages: [{ place }] },
  });
  return [
    named("G1", 1, "Strijen", 1, 389),
    named("G2", 2, "Tienhoven", 390, 440),
    named("G3", 3, "Nieuwe-Tonge", 441, 537),
    named("G4", 4, "Oude-Tonge", 538, 622),
    { id: "M92M-53P", images: span(623, 644), meta: 403 },
    named("G6", 6, "Oude-Tonge", 645, 700),
    { id: "MMXT-1", images: [] , meta: 403 },
    { id: "MMXT-2", images: [] , meta: 403 },
  ];
}

function serveFilm(groups: FakeGroup[], apid = "TH-FILM") {
  mockFetch.mockImplementation(async (url: string) => {
    if (url.endsWith("/group/004528134/apid")) return { ok: true, status: 200, text: async () => apid };
    if (url.endsWith(`/group/${apid}/children`)) {
      return { ok: true, status: 200, json: async () => groups.map((g) => g.id) };
    }
    for (const g of groups) {
      if (url.endsWith(`/artifact/group/${g.id}/children/names`)) {
        const status = g.status ?? 200;
        const images = g.images ?? [];
        return {
          ok: status === 200,
          status,
          statusText: status === 200 ? "OK" : "Forbidden",
          json: async () => Object.fromEntries(images.map((v, i) => [`apid-${g.id}-${i}`, v])),
        };
      }
      if (url.endsWith(`/group-service/group/${g.id}`)) {
        if (typeof g.meta === "number" || g.meta === undefined) {
          return { ok: false, status: typeof g.meta === "number" ? g.meta : 404, statusText: "Forbidden" };
        }
        const meta = g.meta;
        return { ok: true, status: 200, json: async () => meta };
      }
    }
    throw new Error(`unexpected URL ${url}`);
  });
}

describe("image_search — item / itemImage", () => {
  it("item 5, itemImage 10 resolves the tester's citation to 004528134_00632", async () => {
    serveFilm(filmGroups());
    const r = await imageSearchTool({ imageGroupNumber: "004528134", item: 5, itemImage: 10 }, LOCAL);
    expect(r.imageId).toBe("004528134_00632");
    expect(r.imageCount).toBe(22);
    expect(r.imageIdRanges).toEqual([["004528134_00623", "004528134_00644"]]);
    // Group 5's metadata is refused, so its name is composed from the position.
    expect(r.imageGroupNumber).toBe("004528134_005_M92M-53P");
    expect(r.place).toBeNull();
  });

  it("uses the group's own name and place when they are readable", async () => {
    serveFilm(filmGroups());
    const r = await imageSearchTool({ imageGroupNumber: "004528134", item: 4 }, LOCAL);
    expect(r.imageGroupNumber).toBe("004528134_004_G4");
    expect(r.place).toBe("Oude-Tonge");
    expect(r.imageId).toBeUndefined();
  });

  it("ignores a failure after the target and starts no request once the target is found", async () => {
    const groups = filmGroups();
    // G3 is already in flight when item 2 resolves; its failure must not count.
    groups[2] = { id: "G3", status: 500 };
    groups[6] = { id: "MMXT-1", status: 500 };
    groups.push(...Array.from({ length: 10 }, (_, i) => ({ id: `LATE-${i}`, status: 500 })));
    serveFilm(groups);
    const r = await imageSearchTool({ imageGroupNumber: "004528134", item: 2 }, LOCAL);
    expect(r.imageIdRanges[0][0]).toBe("004528134_00390");
    const urls = mockFetch.mock.calls.map((c) => c[0] as string);
    expect(urls.some((u) => u.includes("LATE-"))).toBe(false);
  });

  it("counts image-less groups out and names the range when item is too large", async () => {
    serveFilm(filmGroups());
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134", item: 7 }, LOCAL),
    ).rejects.toThrow("film 004528134 has 6 items with images; item must be 1–6.");
  });

  it("names the range when itemImage is past the item's last image", async () => {
    serveFilm(filmGroups());
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134", item: 5, itemImage: 23 }, LOCAL),
    ).rejects.toThrow("item 5 has 22 images; itemImage must be 1–22.");
  });

  it("says the film is not split when no child holds images", async () => {
    serveFilm([{ id: "MMXG-HLW", images: [], meta: 403 }]);
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134", item: 1 }, LOCAL),
    ).rejects.toThrow("film 004528134 is not split into items; call image_search without item.");
  });

  it("throws, rather than shifting, when a group before the target is refused", async () => {
    const groups = filmGroups();
    groups[1] = { id: "G2", status: 403 };
    serveFilm(groups);
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134", item: 5 }, LOCAL),
    ).rejects.toThrow(/group G2 \(2 of 8\) could not be read.*every later item is unknown/);
  });

  it("throws, rather than resolving item 6, when a group before the target lists only nulls", async () => {
    const groups = filmGroups();
    groups[1] = { id: "G2", images: [null, null, null] };
    serveFilm(groups);
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134", item: 5 }, LOCAL),
    ).rejects.toThrow(/group G2 \(2 of 8\) returned a defective image list/);
  });

  it("refuses to count within an item whose list stays one image short, but still browses it", async () => {
    const groups = filmGroups();
    const target = groups[4];
    target.images = [...(target.images as string[]).slice(0, 5), null, ...(target.images as string[]).slice(6)];
    serveFilm(groups);
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134", item: 5, itemImage: 10 }, LOCAL),
    ).rejects.toThrow(/item 5 of film 004528134 came back with 1 unreadable image entry/);
    const browse = await imageSearchTool({ imageGroupNumber: "004528134", item: 5 }, LOCAL);
    expect(browse.imageCount).toBe(21);
    expect(browse.imageIdRanges).toEqual([
      ["004528134_00623", "004528134_00627"],
      ["004528134_00629", "004528134_00644"],
    ]);
  });

  it("reports a request that runs out of time as the deadline, not as a bad group", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      serveFilm(filmGroups());
      const inner = mockFetch.getMockImplementation()!;
      mockFetch.mockImplementation(async (url: string, init: unknown) => {
        if (url.endsWith("/artifact/group/G2/children/names")) {
          vi.setSystemTime(start + 45_500);
          throw new DOMException("The operation timed out.", "TimeoutError");
        }
        return inner(url, init);
      });
      await expect(
        imageSearchTool({ imageGroupNumber: "004528134", item: 5 }, LOCAL),
      ).rejects.toThrow(/gave up on film 004528134 after 45s/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a film lookup that runs past the deadline as the deadline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      mockFetch.mockImplementation(async () => {
        vi.setSystemTime(start + 45_500);
        throw new DOMException("The operation timed out.", "TimeoutError");
      });
      await expect(
        imageSearchTool({ imageGroupNumber: "004528134", item: 5 }, LOCAL),
      ).rejects.toThrow(/gave up on film 004528134 after 45s, before listing its groups/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the film when its group list is not JSON", async () => {
    serveFilm(filmGroups());
    const inner = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url: string, init: unknown) => {
      if (url.endsWith("/group/TH-FILM/children")) {
        return { ok: true, status: 200, json: async () => JSON.parse("<html>blocked</html>") };
      }
      return inner(url, init);
    });
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134", item: 5 }, LOCAL),
    ).rejects.toThrow("Could not list the items of film 004528134: the response was not JSON.");
  });

  it("names the film when its group list is refused", async () => {
    serveFilm(filmGroups());
    const inner = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url: string, init: unknown) => {
      if (url.endsWith("/group/TH-FILM/children")) return { ok: false, status: 403, statusText: "Forbidden" };
      return inner(url, init);
    });
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134", item: 5 }, LOCAL),
    ).rejects.toThrow("Could not list the items of film 004528134: 403 Forbidden.");
  });

  it("lowers the item path's deadline to opts.timeoutMs and says so", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.now();
      mockFetch.mockImplementation(async () => {
        vi.setSystemTime(start + 6_500);
        throw new DOMException("The operation timed out.", "TimeoutError");
      });
      await expect(
        imageSearchTool({ imageGroupNumber: "004528134", item: 5 }, LOCAL, { timeoutMs: 6_000 }),
      ).rejects.toThrow(/gave up on film 004528134 after 6s, before listing its groups/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the re-login guidance when the group list answers 401", async () => {
    serveFilm(filmGroups());
    const inner = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url: string, init: unknown) => {
      if (url.endsWith("/group/TH-FILM/children")) return { ok: false, status: 401, statusText: "Unauthorized" };
      return inner(url, init);
    });
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134", item: 5 }, LOCAL),
    ).rejects.toThrow(/call the login tool to re-authenticate/);
  });

  it("keeps six requests in flight, so one slow group does not hold back the rest", async () => {
    const groups = filmGroups();
    groups.push(...Array.from({ length: 6 }, (_, i) => ({ id: `MORE-${i}`, images: [] as string[] })));
    serveFilm(groups);
    const inner = mockFetch.getMockImplementation()!;
    let releaseG1!: () => void;
    const g1Held = new Promise<void>((resolve) => (releaseG1 = resolve));
    let seventhRequestedWhileG1Held = false;
    let g1Done = false;
    mockFetch.mockImplementation(async (url: string, init: unknown) => {
      if (url.endsWith("/artifact/group/G1/children/names")) {
        await g1Held;
        g1Done = true;
      }
      if (url.endsWith("/artifact/group/MMXT-1/children/names") && !g1Done) {
        seventhRequestedWhileG1Held = true;
        releaseG1();
      }
      return inner(url, init);
    });
    setTimeout(() => releaseG1(), 2_000);
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134", item: 99 }, LOCAL),
    ).rejects.toThrow("film 004528134 has 6 items with images; item must be 1–6.");
    expect(seventhRequestedWhileG1Held).toBe(true);
  });

  it("coerces a numeric string", async () => {
    serveFilm(filmGroups());
    const r = await imageSearchTool(
      { imageGroupNumber: "004528134", item: "5", itemImage: "10" } as never,
      LOCAL,
    );
    expect(r.imageId).toBe("004528134_00632");
  });

  it.each([0, -1, 1.5, "five", true])("rejects item %j before any fetch", async (item) => {
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134", item } as never, LOCAL),
    ).rejects.toThrow(/`item` must be an integer of 1 or more/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects itemImage without item", async () => {
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134", itemImage: 10 }, LOCAL),
    ).rejects.toThrow(/`itemImage` needs `item`/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects item on a split group name", async () => {
    await expect(
      imageSearchTool({ imageGroupNumber: "004528134_005_M92M-53P", item: 1 }, LOCAL),
    ).rejects.toThrow(/needs a bare film number/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["itemNumber", 5],
    ["item_number", 5],
    ["imageNumber", 10],
    ["page", 10],
    ["frame", "632"],
  ])("rejects the misspelled address %s instead of serving the whole film", async (key, value) => {
    const r = await callTool("image_search", { imageGroupNumber: "004528134", [key]: value });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(
      `image_search has no parameter \`${key}\`; to address one item use \`item\` / \`itemImage\`, or drop it to get the whole group's image ranges.`,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses an unrelated text key too, naming the nearest parameters", async () => {
    const r = await callTool("image_search", { imageGroupNumber: "004528134", lookingFor: "Flynn family" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("image_search has no parameter `lookingFor`; the nearest are");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("gives up with a readable error when the deadline passes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const groups = filmGroups();
      const start = Date.now();
      serveFilm(groups);
      const inner = mockFetch.getMockImplementation()!;
      mockFetch.mockImplementation(async (url: string, init: unknown) => {
        // The film's children list answers after 46s: every list after it is out of time.
        if (url.endsWith("/group/TH-FILM/children")) vi.setSystemTime(start + 46_000);
        return inner(url, init);
      });
      await expect(
        imageSearchTool({ imageGroupNumber: "004528134", item: 5 }, LOCAL),
      ).rejects.toThrow(/gave up on film 004528134 after 45s/);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── The answer is ranges, not every id (#4413) ─────────────────────────────

describe("image_search — id ranges", () => {
  const FILM = "004884748";
  const idAt = (n: number, film = FILM) => `${film}_${String(n).padStart(5, "0")}`;
  const serveIds = (ids: string[]) =>
    mockFetch.mockResolvedValueOnce(okChildren(Object.fromEntries(ids.map((id, i) => [`TH-${i}`, id]))));
  const browse = () => imageSearchTool({ imageGroupNumber: "004884748_001_M9AB-CDE" }, LOCAL);

  it("answers a 6,295-image group in 100 characters or fewer", async () => {
    serveIds(Array.from({ length: 6295 }, (_, i) => idAt(i + 1)));
    const result = await browse();
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(100);
    expect(result).toEqual({ imageCount: 6295, imageIdRanges: [[idAt(1), idAt(6295)]] });
  });

  it("cuts the worst case, every other page missing, at 500 pairs and says so", async () => {
    serveIds(Array.from({ length: 6295 }, (_, i) => idAt(2 * i + 1)));
    const result = await browse();
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(19_100);
    expect(result.truncated).toBe(true);
    expect(result.imageCount).toBe(6295);
    expect(result.imageIdRanges).toHaveLength(500);
    expect(result.imageIdRanges.every(([a, b]) => a === b)).toBe(true);
    expect(result.imageIdRanges[499]).toEqual([idAt(999), idAt(999)]);
  });

  it("starts a new run at a gap and at a film-prefix change; a lone image is [id, id]", async () => {
    serveIds([idAt(1), idAt(2), idAt(3), idAt(5), idAt(7), idAt(8), idAt(9, "004884749"), idAt(10, "004884749")]);
    const result = await browse();
    expect(result).toEqual({
      imageCount: 8,
      imageIdRanges: [
        [idAt(1), idAt(3)],
        [idAt(5), idAt(5)],
        [idAt(7), idAt(8)],
        [idAt(9, "004884749"), idAt(10, "004884749")],
      ],
    });
  });

  it("keeps an id that is not {9 digits}_{5 digits} as its own pair", async () => {
    serveIds([idAt(1), `${FILM}_2`, idAt(3)]);
    const result = await browse();
    expect(result.imageIdRanges).toEqual([[idAt(1), idAt(1)], [idAt(3), idAt(3)], [`${FILM}_2`, `${FILM}_2`]]);
  });

  it("does not mark exactly 500 runs truncated, and marks 501", async () => {
    serveIds(Array.from({ length: 500 }, (_, i) => idAt(2 * i + 1)));
    const at = await browse();
    expect(at.imageIdRanges).toHaveLength(500);
    expect("truncated" in at).toBe(false);

    serveIds(Array.from({ length: 501 }, (_, i) => idAt(2 * i + 1)));
    const over = await browse();
    expect(over.imageIdRanges).toHaveLength(500);
    expect(over.truncated).toBe(true);
    expect(over.imageCount).toBe(501);
  });

  it("answers an empty group with a zero count and no ranges", async () => {
    mockFetch.mockResolvedValueOnce(okChildren({}));
    expect(await browse()).toEqual({ imageCount: 0, imageIdRanges: [] });
  });

  it("returns exactly imageCount and imageIdRanges without item", async () => {
    mockFetch.mockResolvedValueOnce(okChildren());
    const result = await browse();
    expect(Object.keys(result).sort()).toEqual(["imageCount", "imageIdRanges"]);
  });
});

describe("image_search — browseNeedsLog (issue #2068)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "image-search-log-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const GROUP = "007621224_005_M99P-2TQ";
  const seed = (log: unknown[]) =>
    writeFile(join(dir, "research.json"), JSON.stringify({ log }), "utf-8");

  it("tells a project's browse to log itself while no entry names the group", async () => {
    await seed([{ id: "log_001", tool: "image_search", query: { imageGroupNumber: "004884748" } }]);
    mockFetch.mockResolvedValueOnce(okChildren());
    const r = await imageSearchTool({ imageGroupNumber: GROUP, projectPath: dir }, LOCAL);
    expect(r.imageCount).toBe(3);
    expect(r.browseNeedsLog).toContain(`query.imageGroupNumber: "${GROUP}"`);
    expect(r.browseNeedsLog).toContain('tool: "image_search"');
  });

  it("says nothing once an entry names the group, or with no project", async () => {
    await seed([{ id: "log_001", tool: "image_search", query: { imageGroupNumber: ` ${GROUP} ` } }]);
    mockFetch.mockResolvedValueOnce(okChildren());
    const logged = await imageSearchTool({ imageGroupNumber: GROUP, projectPath: dir }, LOCAL);
    expect(logged).not.toHaveProperty("browseNeedsLog");
    mockFetch.mockResolvedValueOnce(okChildren());
    const bare = await imageSearchTool({ imageGroupNumber: GROUP }, LOCAL);
    expect(bare).not.toHaveProperty("browseNeedsLog");
  });

  it("on the item route, names the item's own group and counts a log that names it", async () => {
    await seed([]);
    serveFilm(filmGroups());
    const first = await imageSearchTool({ imageGroupNumber: "004528134", item: 4, projectPath: dir }, LOCAL);
    expect(first.browseNeedsLog).toContain('query.imageGroupNumber: "004528134_004_G4"');
    await seed([{ id: "log_001", tool: "image_search", query: { imageGroupNumber: "004528134_004_G4" } }]);
    serveFilm(filmGroups());
    const logged = await imageSearchTool({ imageGroupNumber: "004528134", item: 4, projectPath: dir }, LOCAL);
    expect(logged).not.toHaveProperty("browseNeedsLog");
  });

  it("keeps the note when research.json cannot be read", async () => {
    mockFetch.mockResolvedValueOnce(okChildren());
    const r = await imageSearchTool({ imageGroupNumber: GROUP, projectPath: dir }, LOCAL);
    expect(r.browseNeedsLog).toContain(GROUP);
  });
});
