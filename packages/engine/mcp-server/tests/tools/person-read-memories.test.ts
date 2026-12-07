/**
 * person_read x memories — issue #1689 Half 2 acceptance.
 *
 * Drives the real tool with the memories endpoint mocked at the fetch layer, so
 * the filter, the paging and the merge are all exercised rather than stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({ getValidToken: vi.fn() }));

import { personReadTool, readPerson } from "../../src/tools/person-read.js";

// The whole read: these fixtures carry memories with no artifact link, text or scan, which the model-facing
// answer drops with the relatives' sources.
const readFull = async (input: { personId: string; sourceDescriptions?: boolean }) =>
  (await readPerson(input.personId, {}, LOCAL)).result;
import { LOCAL } from "../../src/auth/principal.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { isMemoryArtifactUrl } from "../../src/utils/fs-image-fetch.js";

const PID = "KWCJ-RN4";

const person = (living = false) => ({
  persons: [{ id: PID, living, names: [{ nameForms: [{ fullText: "Almon Giles Clegg" }] }] }],
  relationships: [],
  sourceDescriptions: [{ id: "SD_PERSON_" + PID, titles: [{ value: "tree source" }] }],
});

const memory = (over: Record<string, unknown>) => ({
  id: "m1",
  mediaType: "image/jpeg",
  titles: [{ value: "untitled" }],
  artifactMetadata: [{ qualifiers: [{ name: "http://familysearch.org/v1/Photo" }] }],
  links: { memory: { href: "https://www.familysearch.org/memories/m1" } },
  ...over,
});

const qualifier = (k: string) => [{ qualifiers: [{ name: `http://familysearch.org/v1/${k}` }] }];

// person-read.test.ts stubs globalThis.fetch at MODULE scope and never unstubs.
// Two module-scope stubs in one worker means whichever file loads second wins,
// and its transient-429 test starts failing. So this file saves whatever is
// there, installs its own for the duration of each test, and puts the previous
// value back -- surgical, and it does not touch vitest's stub registry.
const fetchMock = vi.fn();
let previousFetch: typeof globalThis.fetch;

beforeEach(() => {
  vi.mocked(getValidToken).mockResolvedValue("tok");
  previousFetch = globalThis.fetch;
  globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
  fetchMock.mockReset();
});
afterEach(() => {
  globalThis.fetch = previousFetch;
  vi.clearAllMocks();
});

/** route by URL: the tree read, the portrait, then memories pages in order */
function routes(opts: { person?: unknown; living?: boolean; pages?: unknown[][]; memoriesStatus?: number }) {
  const pages = opts.pages ?? [[]];
  let pageIdx = 0;
  fetchMock.mockImplementation(async (url: string) => {
    if (url.includes("/portrait")) return new Response(null, { status: 404 });
    if (url.includes("/memories")) {
      if (opts.memoriesStatus && opts.memoriesStatus !== 200) {
        return new Response("boom", { status: opts.memoriesStatus });
      }
      const body = pages[pageIdx];
      const isLast = pageIdx >= pages.length - 1;
      pageIdx++;
      if (body === undefined) return new Response(null, { status: 204 });
      return new Response(
        JSON.stringify({
          sourceDescriptions: body,
          // the next href MUST keep /memories in it, or the router below sends
          // page 2 to the tree-read branch and the test silently measures one page
          links: isLast
            ? {}
            : { next: { href: `https://api.familysearch.org/platform/tree/persons/${PID}/memories?start=${pageIdx * 25}` } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify(opts.person ?? person(opts.living)), {
      status: 200, headers: { "content-type": "application/json" },
    });
  });
}

describe("person_read + memories", () => {
  it("acceptance 2: a source-style memory arrives in sources[] in the same shape as any source", async () => {
    routes({ pages: [[memory({ id: "175960782", titles: [{ value: "World War II Draft Card" }] })]] });
    const out = await readFull({ personId: PID, sourceDescriptions: true });
    expect(Object.keys(out).sort()).toEqual(["persons", "relationships", "sources"]);
    const m = out.sources.find((s) => s.id === "175960782");
    expect(m).toBeDefined();
    expect(Object.keys(m!).sort()).toEqual(["id", "title", "url"]);  // no discriminator
  });


  it("a MERGED person (301) still gets memories, addressed by the resolved id", async () => {
    // fetchAndConvert follows the 301 by recursing on the new id, so the result
    // carries NEW_PID while the caller still holds PID. The gate used to compare
    // the caller's id against the returned person, so it was false for every
    // merged subject: no memories, no note, no error -- indistinguishable from a
    // person who has none. Merges are routine on FamilySearch.
    const NEW_PID = "LZ99-ABC";
    const asked: string[] = [];
    fetchMock.mockImplementation(async (url: string) => {
      asked.push(url);
      if (url.includes("/portrait")) return new Response(null, { status: 404 });
      if (url.includes("/memories")) {
        return new Response(
          JSON.stringify({
            sourceDescriptions: [
              memory({ id: "175960782", titles: [{ value: "World War II Draft Card" }] }),
            ],
            links: {},
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes(PID)) {
        return new Response(null, {
          status: 301,
          headers: { location: `https://api.familysearch.org/platform/tree/persons/${NEW_PID}` },
        });
      }
      return new Response(
        JSON.stringify({
          persons: [{ id: NEW_PID, living: false, names: [{ nameForms: [{ fullText: "Almon Giles Clegg" }] }] }],
          relationships: [],
          sourceDescriptions: [{ id: "SD_PERSON_" + NEW_PID, titles: [{ value: "tree source" }] }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const out = await readFull({ personId: PID, sourceDescriptions: true });

    expect(out.sources.find((s) => s.id === "175960782")).toBeDefined();
    // and the memories endpoint was asked about the id that actually exists
    const memoriesCall = asked.find((u) => u.includes("/memories"));
    expect(memoriesCall).toContain(NEW_PID);
    expect(memoriesCall).not.toContain(PID);
  });

  it("carries the artifact URL, so the retry the note names is reachable", async () => {
    // `url` is the human /memories/<id> page, which image_read cannot resolve.
    // Without artifact_url the note said to retry with `memoryArtifactUrl` and the
    // response contained no such value anywhere, so following the instruction
    // threw "Unrecognized memoryArtifactUrl".
    const ART = "https://sg30p0.familysearch.org/ark:/xx/dist.jpg?ctx=1";
    routes({ pages: [[memory({
      id: "175960782",
      titles: [{ value: "World War II Draft Card" }],
      about: ART,
    })]] });
    const out = await personReadTool({ personId: PID, sourceDescriptions: true }, LOCAL);
    const m = out.sources.find((s) => s.id === "175960782");
    expect(m?.artifact_url).toBe(ART);
    // and it is accepted by the input resolver the note points the agent at
    expect(isMemoryArtifactUrl(m!.artifact_url!)).toBe(true);
    // while the page URL it would otherwise have used is not
    expect(isMemoryArtifactUrl(m!.url!)).toBe(false);
  });

  it("acceptance 3: a non-source-style memory is absent entirely", async () => {
    routes({ pages: [[
      memory({ id: "snap", titles: [{ value: "Clegg family reunion" }] }),
      memory({ id: "mp3", mediaType: "audio/mpeg", artifactMetadata: qualifier("Story"),
               titles: [{ value: "Almon Clegg mission experience" }] }),
    ]] });
    const out = await personReadTool({ personId: PID, sourceDescriptions: true }, LOCAL);
    expect(out.sources.map((s) => s.id)).toEqual(["SD_PERSON_" + PID].filter(() => false).concat(
      out.sources.filter((s) => s.id.startsWith("SD_")).map((s) => s.id)));
    expect(out.sources.find((s) => s.id === "snap")).toBeUndefined();
    expect(out.sources.find((s) => s.id === "mp3")).toBeUndefined();
  });

  it("acceptance 5: a person with no memories returns exactly what it returned before", async () => {
    routes({ pages: [[]] });
    const withFlag = await personReadTool({ personId: PID, sourceDescriptions: true }, LOCAL);
    expect(withFlag.sources.every((s) => s.id.startsWith("SD_"))).toBe(true);
  });

  it("acceptance 6: a memories endpoint that 500s still returns the tree read, and SAYS SO", async () => {
    // The status arm returns [] by `break`, so nothing throws and mergeMemories'
    // catch never runs: without the stderr line an outage is byte-identical to
    // "this person has no memories". Asserting the degradation is observed is
    // the difference between this test and the vacuous ones the PR body lists.
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      routes({ memoriesStatus: 500 });
      const out = await personReadTool({ personId: PID, sourceDescriptions: true }, LOCAL);
      expect(out.persons).toHaveLength(1);
      expect(out.sources.every((s) => s.id.startsWith("SD_"))).toBe(true);
      const written = err.mock.calls.map((c) => String(c[0])).join("");
      expect(written).toContain("500");
      expect(written).toContain(PID);
    } finally {
      err.mockRestore();
    }
  });

  it("says nothing on stderr when the person simply has no memories", async () => {
    // A quiet success must stay quiet, or the line above is noise not signal.
    // NOTE this single-page 200 is the ONE happy path with no 204 in it, so it
    // cannot catch a guard that fires on the documented last page -- the
    // multi-page case below is what pins that.
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      routes({ pages: [[]] });
      await personReadTool({ personId: PID, sourceDescriptions: true }, LOCAL);
      expect(err.mock.calls.map((c) => String(c[0])).join("")).toBe("");
    } finally {
      err.mockRestore();
    }
  });

  it("acceptance 6b: a memories fetch that THROWS still returns the tree read", async () => {
    // The 500 case above does NOT exercise the fail-soft catch: fetchMemories
    // breaks out of its loop on a non-200, it does not throw. Verified by
    // mutation -- making the catch rethrow left that test green. Only a real
    // throw reaches the catch, so this is the case that pins it.
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/memories") || url.includes("/portrait")) {
        throw new TypeError("fetch failed: ECONNRESET");
      }
      return new Response(JSON.stringify(person()), {
        status: 200, headers: { "content-type": "application/json" },
      });
    });
    const out = await personReadTool({ personId: PID, sourceDescriptions: true }, LOCAL);
    expect(out.persons).toHaveLength(1);
    expect(out.sources.every((s) => s.id.startsWith("SD_"))).toBe(true);
  });

  it("pages to completion, and survives the 204-with-empty-body last page", async () => {
    // Also the ONE happy path that can trip the outage warning, because it is
    // the only one that ends on a non-200. The warning fired here at first --
    // on every memory-rich person, saying "continuing with the tree sources
    // alone" when in fact every memory had been collected. The quiet-success
    // assertion belongs on this case, not on the single-page one.
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      routes({ pages: [
        [memory({ id: "d1", artifactMetadata: qualifier("Document") })],
        [memory({ id: "d2", artifactMetadata: qualifier("Document") })],
        undefined as unknown as unknown[],   // the real last hop: 204, empty body
      ] });
      const out = await readFull({ personId: PID, sourceDescriptions: true });
      expect(out.sources.map((s) => s.id).filter((i) => !i.startsWith("SD_"))).toEqual(["d1", "d2"]);
      expect(err.mock.calls.map((c) => String(c[0])).join("")).toBe("");
    } finally {
      err.mockRestore();
    }
  });

  it("acceptance 7: fetches memories for the SUBJECT ONLY with relatives:true", async () => {
    // Five relatives come back; the memories endpoint must still be hit once,
    // for the subject. The 63-child subject in feedback issue #1795 is the case
    // that makes a per-relative fetch unaffordable.
    const relatives = ["R1", "R2", "R3", "R4", "R5"];
    routes({
      person: {
        persons: [
          { id: PID, living: false, names: [{ nameForms: [{ fullText: "Almon Giles Clegg" }] }] },
          ...relatives.map((id) => ({
            id,
            living: false,
            names: [{ nameForms: [{ fullText: `Relative ${id}` }] }],
          })),
        ],
        relationships: relatives.map((id, i) => ({
          id: `rel${i}`,
          type: "http://gedcomx.org/Couple",
          person1: { resourceId: PID },
          person2: { resourceId: id },
        })),
        sourceDescriptions: [{ id: "SD_PERSON_" + PID, titles: [{ value: "tree source" }] }],
      },
      pages: [[memory({ id: "d1", artifactMetadata: qualifier("Document") })]],
    });

    await personReadTool(
      { personId: PID, relatives: true, sourceDescriptions: true },
      LOCAL,
    );

    const memoryCalls = fetchMock.mock.calls
      .map(([u]) => String(u))
      .filter((u) => u.includes("/memories"));
    expect(memoryCalls).toHaveLength(1);
    expect(memoryCalls[0]).toContain(PID);
    for (const id of relatives) {
      expect(memoryCalls[0]).not.toContain(id);
    }
  });

  it("still pages memories when sourceDescriptions is false (the flag is ignored)", async () => {
    routes({ pages: [[memory({ id: "d1", artifactMetadata: qualifier("Document") })]] });
    await personReadTool({ personId: PID, sourceDescriptions: false }, LOCAL);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/memories"))).toHaveLength(1);
  });

  it("makes NO memories call for a living person", async () => {
    routes({ living: true, pages: [[memory({ id: "d1", artifactMetadata: qualifier("Document") })]] });
    await personReadTool({ personId: PID, sourceDescriptions: true }, LOCAL);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes("/memories"))).toHaveLength(0);
  });

  it("titles never empty: falls back to filename, then to the memory id", async () => {
    routes({ pages: [[
      memory({ id: "f1", titles: [], artifactMetadata: [{ filename: "draftcard.jpg",
               qualifiers: [{ name: "http://familysearch.org/v1/Document" }] }] }),
      memory({ id: "f2", titles: [], artifactMetadata: qualifier("Document") }),
    ]] });
    const out = await readFull({ personId: PID, sourceDescriptions: true });
    expect(out.sources.find((s) => s.id === "f1")!.title).toBe("draftcard.jpg");
    expect(out.sources.find((s) => s.id === "f2")!.title).toBe("FamilySearch memory f2");
  });
});

/**
 * Acceptance 10 — the memories phase must not outlive person_read.
 *
 * fetchMemories and fetchPortraitId both go through fetchWithRetry, which
 * re-attempts a transient failure on a jittered timer. Under Promise.all a
 * memories rejection abandons the portrait leg mid-retry, and its next attempt
 * lands after the tool has returned -- in the suite that showed up as an
 * unrelated person-read.test.ts case failing 4 runs in 10. Dispatch is by URL,
 * not call order: the two legs are issued concurrently and race.
 */
describe("person_read memories — nothing outlives the call", () => {
  it("waits for the portrait leg even when the memories leg fails", async () => {
    let portraitSettled = false;
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.includes("/memories")) {
        // A 200 whose body read rejects. fetchWithRetry only re-attempts a
        // thrown fetch or a retryable STATUS, so this propagates immediately
        // instead of spending ~700ms in backoff -- which is what lets the
        // portrait delay below actually discriminate the two shapes.
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: () => Promise.reject(new TypeError("memories body unreadable")),
        };
      }
      if (u.includes("/portrait")) {
        return await new Promise((resolve) =>
          setTimeout(() => {
            portraitSettled = true;
            resolve(new Response(null, { status: 404 }));
          }, 150),
        );
      }
      return new Response(JSON.stringify(person()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await personReadTool(
      { personId: PID, sourceDescriptions: true },
      LOCAL,
    );

    // The assertion that pins allSettled. Under Promise.all the tool returns
    // the instant the memories leg rejects -- roughly 150ms before the portrait
    // leg settles -- so this reads false there and true here.
    expect(portraitSettled).toBe(true);
    // Fail-soft still holds: the read succeeds and carries no memory rows.
    expect(result.persons[0].id).toBe(PID);
    expect((result.sources ?? []).some((s) => s.id === "m1")).toBe(false);
  });
});
