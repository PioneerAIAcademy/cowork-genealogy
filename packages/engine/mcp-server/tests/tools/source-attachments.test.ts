import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

import {
  sourceAttachmentsTool,
  ATTACHMENTS_URI_CAP,
} from "../../src/tools/source-attachments.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { LOCAL } from "../../src/auth/principal.js";
import { socketFetchFailure } from "../helpers/fetch-failed.js";

const mockedGetValidToken = vi.mocked(getValidToken);
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

beforeEach(() => {
  mockFetch.mockReset();
  mockedGetValidToken.mockReset();
  mockedGetValidToken.mockResolvedValue("test-token");
});

afterEach(() => {
  vi.restoreAllMocks();
});

const ark = (n: number) => `ark:/61903/1:1:TEST-${String(n).padStart(4, "0")}`;
const url = (n: number) => `https://www.familysearch.org/${ark(n)}`;

function okWith(map: Record<string, unknown>, headers: Headers = new Headers()) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers,
    json: async () => ({ attachedSourcesMap: map }),
  };
}

/** One attachment entry naming `personId`. */
const entryFor = (personId: string) => [
  { persons: [{ entityId: personId, tags: ["Birth"] }], sourceId: "S1" },
];

/** Every URI the mock was asked for, across all calls, in order. */
function sentBatches(): string[][] {
  return mockFetch.mock.calls.map(
    (c) => JSON.parse((c[1] as { body: string }).body).uris as string[],
  );
}

describe("source_attachments", () => {
  it("rejects an empty uris array", async () => {
    await expect(sourceAttachmentsTool({ uris: [] }, LOCAL)).rejects.toThrow(
      /must not be empty/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // ─── Inputs FamilySearch cannot parse (#5327) ─────────────────────────────
  // Measured 2026-12-10: such an input gets a 200 with a Warning header, and
  // every later URI's attachments come back keyed to the input before it.

  it("refuses a mixed batch naming every bad input, and sends nothing", async () => {
    const call = sourceAttachmentsTool(
      { uris: ["not-an-ark", ark(1), "QK2S-4W7G", "https://example.com/x", "ark:/61903/1:1:"] },
      LOCAL,
      { treeId: "9NMM-TEST" },
    );

    await expect(call).rejects.toThrow(
      /Not a FamilySearch ARK or ARK URL: "not-an-ark", "QK2S-4W7G", "https:\/\/example\.com\/x", "ark:\/61903\/1:1:"\. .*a bare id must be passed as a full ARK/,
    );
    // Not even the session-tree switch a treeId call makes.
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("fails on a 200 response that carries a Warning header", async () => {
    const warning = '400 SOURCELINKS "URI invalid [not-an-ark]"';
    mockFetch.mockResolvedValueOnce(
      okWith({ [url(1)]: entryFor("KWZZ-111") }, new Headers({ Warning: warning })),
    );

    await expect(sourceAttachmentsTool({ uris: [ark(1)] }, LOCAL)).rejects.toThrow(
      /could not read every URI.*URI invalid \[not-an-ark\]/,
    );
  });

  it("fails on a Warning header in the second chunk", async () => {
    mockFetch
      .mockResolvedValueOnce(okWith({ [url(0)]: entryFor("KWZZ-AAA") }))
      .mockResolvedValueOnce(
        okWith({}, new Headers({ Warning: '199 - "Miscellaneous warning"' })),
      );
    const uris = Array.from({ length: ATTACHMENTS_URI_CAP + 1 }, (_, i) => ark(i));

    await expect(sourceAttachmentsTool({ uris }, LOCAL)).rejects.toThrow(
      /could not read every URI/,
    );
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("still accepts a tree ARK, a 1:2: ARK, a type-prefixed id and a resolver URL", async () => {
    mockFetch.mockResolvedValueOnce(okWith({}));
    const uris = [
      "ark:/61903/4:1:KGS8-LY1",
      "ark:/61903/1:2:HSJG-CLNF",
      "1:1:QK2S-4W7G",
      `https://familysearch.org/${ark(1)}`,
    ];

    const out = await sourceAttachmentsTool({ uris }, LOCAL);

    expect(sentBatches()[0]).toEqual([
      "https://www.familysearch.org/ark:/61903/4:1:KGS8-LY1",
      "https://www.familysearch.org/ark:/61903/1:2:HSJG-CLNF",
      "https://www.familysearch.org/ark:/61903/1:1:QK2S-4W7G",
      url(1),
    ]);
    expect(out.unattached).toEqual(uris);
  });

  it("sends one POST and keys the answer back to the caller's input string", async () => {
    mockFetch.mockResolvedValueOnce(okWith({ [url(1)]: entryFor("KWZZ-111") }));

    const out = await sourceAttachmentsTool({ uris: [ark(1), ark(2)] }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentBatches()[0]).toEqual([url(1), url(2)]);
    // Keyed by the ARK the caller passed, not the resolver URL the API answers with.
    expect(out.attachments[ark(1)]).toEqual([
      { personId: "KWZZ-111", tags: ["Birth"] },
    ]);
    expect(out.unattached).toEqual([ark(2)]);
  });

  it("sends a resolver URL without www in the same form as its bare ARK", async () => {
    const noWww = `https://familysearch.org/${ark(1)}`;
    mockFetch.mockResolvedValueOnce(okWith({ [url(1)]: entryFor("KWZZ-111") }));

    const out = await sourceAttachmentsTool({ uris: [noWww, `${url(2)}?lang=en`] }, LOCAL);

    expect(sentBatches()[0]).toEqual([url(1), url(2)]);
    expect(out.attachments[noWww]).toEqual([{ personId: "KWZZ-111", tags: ["Birth"] }]);
    expect(out.unattached).toEqual([`${url(2)}?lang=en`]);
  });

  // ─── The cap (#1212) ──────────────────────────────────────────────────────
  // FamilySearch rejects a batch over 100 outright: measured live 2026-09-11,
  // 100 -> 200 and 101 -> `400.002 LimitException: Limit Exceeded 100`.

  it("sends exactly one POST at the cap", async () => {
    mockFetch.mockResolvedValue(okWith({}));
    const uris = Array.from({ length: ATTACHMENTS_URI_CAP }, (_, i) => ark(i));

    await sourceAttachmentsTool({ uris }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentBatches()[0]).toHaveLength(ATTACHMENTS_URI_CAP);
  });

  it("splits one URI past the cap into two POSTs, neither over the cap", async () => {
    mockFetch.mockResolvedValue(okWith({}));
    const uris = Array.from({ length: ATTACHMENTS_URI_CAP + 1 }, (_, i) => ark(i));

    await sourceAttachmentsTool({ uris }, LOCAL);

    const batches = sentBatches();
    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(ATTACHMENTS_URI_CAP);
    expect(batches[1]).toHaveLength(1);
    // The split must partition, not sample: every URI sent exactly once.
    expect(batches.flat()).toEqual(uris.map((_, i) => url(i)));
  });

  it("merges attachments found in different chunks", async () => {
    // First chunk answers for uri 0, second for the one past the cap. A merge
    // that dropped either map would lose one of these.
    const lastIndex = ATTACHMENTS_URI_CAP;
    mockFetch
      .mockResolvedValueOnce(okWith({ [url(0)]: entryFor("KWZZ-AAA") }))
      .mockResolvedValueOnce(okWith({ [url(lastIndex)]: entryFor("KWZZ-BBB") }));

    const uris = Array.from({ length: ATTACHMENTS_URI_CAP + 1 }, (_, i) => ark(i));
    const out = await sourceAttachmentsTool({ uris }, LOCAL);

    expect(out.attachments[ark(0)]).toEqual([
      { personId: "KWZZ-AAA", tags: ["Birth"] },
    ]);
    expect(out.attachments[ark(lastIndex)]).toEqual([
      { personId: "KWZZ-BBB", tags: ["Birth"] },
    ]);
    expect(Object.keys(out.attachments)).toHaveLength(2);
    expect(out.unattached).toHaveLength(ATTACHMENTS_URI_CAP - 1);
  });

  it("chunks by DEDUPLICATED uri count, so duplicates do not force a second POST", async () => {
    mockFetch.mockResolvedValue(okWith({}));
    // Cap distinct ARKs, each repeated — 2x the cap in raw input length.
    const distinct = Array.from({ length: ATTACHMENTS_URI_CAP }, (_, i) => ark(i));

    await sourceAttachmentsTool({ uris: [...distinct, ...distinct] }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("propagates a 401 from a later chunk, not just the first", async () => {
    mockFetch
      .mockResolvedValueOnce(okWith({}))
      .mockResolvedValueOnce({ ok: false, status: 401, statusText: "Unauthorized" });
    const uris = Array.from({ length: ATTACHMENTS_URI_CAP + 1 }, (_, i) => ark(i));

    await expect(sourceAttachmentsTool({ uris }, LOCAL)).rejects.toThrow(
      /call the login tool/,
    );
  });

  it("names the socket cause of a network failure", async () => {
    mockFetch.mockRejectedValue(socketFetchFailure());

    await expect(sourceAttachmentsTool({ uris: [ark(1)] }, LOCAL)).rejects.toThrow(
      /Could not reach FamilySearch attachments API: fetch failed <- ETIMEDOUT/,
    );
  });
  it("with a treeId, reads attachments with that tree selected, then selects Family Tree", async () => {
    const SESSION = "https://www.familysearch.org/service/tree/tree-data/user/CURRENT/tree/session";
    let current = "OTHER-TREE";
    const seen: string[] = [];
    mockFetch.mockImplementation(async (u: string, init: { method?: string; body?: string } = {}) => {
      if (u === SESSION && (init.method ?? "GET") === "GET") {
        seen.push("get");
        return { ok: true, status: 200, statusText: "OK", json: async () => ({ treeId: current }) };
      }
      if (u === SESSION) {
        current = JSON.parse(init.body!).treeId;
        seen.push(`set:${current}`);
        return { ok: true, status: 204, statusText: "No Content", json: async () => ({}) };
      }
      seen.push(`attachments on ${current}`);
      return okWith(current === "9NMM-TEST" ? { [url(1)]: entryFor("RTPR-111") } : { [url(1)]: entryFor("FTCP-111") });
    });

    const r = await sourceAttachmentsTool({ uris: [ark(1)] }, LOCAL, { treeId: "9NMM-TEST" });

    expect(r.attachments[ark(1)]).toEqual([{ personId: "RTPR-111", tags: ["Birth"] }]);
    // Never read: whatever was selected before, the call ends on Family Tree.
    expect(seen).toEqual(["set:9NMM-TEST", "attachments on 9NMM-TEST", "set:PRIVATE"]);
    expect(current).toBe("PRIVATE");
  });

  it("counts a source attached only to a relationship as unattached", async () => {
    mockFetch.mockResolvedValue(
      okWith({ [url(1)]: [{ parentChildRelationships: [{ entityId: "S6LV-FSK" }], sourceId: "S1" }] }),
    );

    const r = await sourceAttachmentsTool({ uris: [ark(1)] }, LOCAL);

    expect(r).toEqual({ attachments: {}, unattached: [ark(1)] });
  });
});
