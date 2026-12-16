import { LOCAL } from "../../src/auth/principal.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const mockGetWikiApiUrl = vi.hoisted(() => vi.fn());
vi.mock("../../src/auth/config.js", () => ({
  getWikiApiUrl: mockGetWikiApiUrl,
}));

import {
  COLLECTION_NOTICE_MAX_CHARS,
  countryTopicSlug,
  legacyNotice,
  wikiReadTool,
  wikiReadSchema,
} from "../../src/tools/wiki-read.js";
import { WIKI_PAGE_MAX_CHARS } from "../../src/types/wikiPage.js";
import { WIKI_EXTRAS_DEADLINE_MS } from "../../src/utils/wiki-page-fetch.js";
import { CLI_SPILL_CHARS } from "../helpers/cli-spill.js";
import { socketFetchFailure } from "../helpers/fetch-failed.js";
import { SHAPES, escapedBody, headingPage, oneLinePage, walkParts } from "../helpers/wiki-pages.js";
import { ENGLAND_HEAD, ENGLAND_STRIPPED, LONG_PAGE, LONG_PAGE_STRIPPED } from "../helpers/wiki-sidebar-pages.js";

const API_BASE = "http://localhost:8000";
const TEST_URL = "https://www.familysearch.org/en/wiki/Portugal_Genealogy";

beforeEach(() => {
  mockFetch.mockReset();
  mockGetWikiApiUrl.mockReset();
  mockGetWikiApiUrl.mockResolvedValue(API_BASE);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("wikiReadTool", () => {
  it("GETs /page/{slug} and returns the page content", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        title: "Portugal_Genealogy",
        content: "# Portugal Genealogy",
        source_url: "https://www.familysearch.org/en/wiki/Portugal_Genealogy",
      }),
    });

    const result = await wikiReadTool({ url: TEST_URL }, LOCAL);

    expect(mockFetch).toHaveBeenCalledWith(
      `${API_BASE}/page/Portugal_Genealogy`,
      expect.objectContaining({ method: "GET" })
    );
    expect(result.url).toBe("https://www.familysearch.org/en/wiki/Portugal_Genealogy");
    expect(result.content).toBe("# Portugal Genealogy");
  });

  it("throws a descriptive error on 404", async () => {
    // Every request 404s, the corpus search after the page's included.
    mockFetch.mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ detail: "No wiki page found" }),
    });

    const routine = await wikiReadTool({ url: TEST_URL }, LOCAL).catch((e: unknown) => e);
    expect(routine).toBeInstanceOf(RoutineAnswer);
    expect((routine as Error).message).toMatch(/No wiki page found for "Portugal_Genealogy"/);
  });

  it("throws on non-2xx, non-404 response", async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500, statusText: "Internal Server Error", headers: new Headers() });

    await expect(wikiReadTool({ url: TEST_URL }, LOCAL)).rejects.toThrow(
      "wiki-query-api error: 500"
    );
  });

  it("throws a friendly error when the server is unreachable", async () => {
    mockFetch.mockRejectedValue(new Error("ECONNREFUSED"));

    await expect(wikiReadTool({ url: TEST_URL }, LOCAL)).rejects.toThrow(
      /Could not reach wiki-query-api/
    );
  });

  it("names the socket cause, not just \"fetch failed\"", async () => {
    mockFetch.mockRejectedValue(socketFetchFailure());

    const err = await wikiReadTool({ url: TEST_URL }, LOCAL).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/Could not reach wiki-query-api.*ETIMEDOUT/s);
    expect((err as Error).message).toContain(API_BASE);
    expect((err as Error).message).not.toMatch(/Is the server running/);
  });

  it("throws when given a non-wiki URL (and never calls the server)", async () => {
    await expect(
      wikiReadTool({ url: "https://www.google.com/search?q=test" }, LOCAL)
    ).rejects.toThrow(/Not a valid FamilySearch wiki URL/);

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("handles URL-encoded slugs correctly", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        title: "Manitoba,_Canada_Genealogy",
        content: "# Manitoba",
        source_url:
          "https://www.familysearch.org/en/wiki/Manitoba,_Canada_Genealogy",
      }),
    });
    const encodedUrl =
      "https://www.familysearch.org/en/wiki/Manitoba%2C_Canada_Genealogy";

    await wikiReadTool({ url: encodedUrl }, LOCAL);

    expect(mockFetch).toHaveBeenCalledWith(
      `${API_BASE}/page/Manitoba,_Canada_Genealogy`,
      expect.objectContaining({ method: "GET" })
    );
  });

  it("extracts slug from URL with query params or fragments", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        title: "Portugal_Genealogy",
        content: "# Content",
        source_url: "https://www.familysearch.org/en/wiki/Portugal_Genealogy",
      }),
    });
    const urlWithParams =
      "https://www.familysearch.org/en/wiki/Portugal_Genealogy?section=2#top";

    await wikiReadTool({ url: urlWithParams }, LOCAL);

    expect(mockFetch).toHaveBeenCalledWith(
      `${API_BASE}/page/Portugal_Genealogy`,
      expect.objectContaining({ method: "GET" })
    );
  });

  it("propagates the LLM-instruction error when wikiApiUrl is missing", async () => {
    mockGetWikiApiUrl.mockReset();
    mockGetWikiApiUrl.mockRejectedValueOnce(
      new Error("wiki-query-api MCP is not configured.")
    );

    await expect(wikiReadTool({ url: TEST_URL }, LOCAL)).rejects.toThrow(
      /wiki-query-api MCP is not configured/
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// ── paging ───────────────────────────────────────────────────────────────────

/** The server answers every call with this page, as the real one does. */
function servePage(content: string | undefined): void {
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ title: "Portugal_Genealogy", content, source_url: TEST_URL }),
  }));
}

const read = (offset?: number) =>
  wikiReadTool({ url: TEST_URL, ...(offset === undefined ? {} : { offset }) }, LOCAL);

describe.each(SHAPES)("wikiReadTool, a page of %s", (_label, make) => {
  const page = make();
  beforeEach(() => servePage(page));

  it("is a page that would have spilled: its whole answer is over the CLI limit", () => {
    expect(JSON.stringify({ url: TEST_URL, content: page }).length).toBeGreaterThan(CLI_SPILL_CHARS);
  });

  it("(a) every part serializes under the CLI spill line, with content inside the cap", async () => {
    const parts = await walkParts(read);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(JSON.stringify(part).length).toBeLessThan(CLI_SPILL_CHARS);
      expect(escapedBody(part.content)).toBeLessThanOrEqual(WIKI_PAGE_MAX_CHARS);
    }
  });

  it("(b) joining content across the nextOffset chain rebuilds the page exactly", async () => {
    const parts = await walkParts(read);
    expect(parts.map((p) => p.content).join("")).toBe(page);
    let at = 0;
    for (const part of parts) {
      expect(part.offset ?? 0).toBe(at);
      at += part.content.length;
    }
    expect(parts[0].totalChars).toBe(page.length);
  });

  it("(c) the chain ends: the last part says truncated: false and carries no nextOffset", async () => {
    const parts = await walkParts(read);
    const last = parts[parts.length - 1];
    expect(last.truncated).toBe(false);
    expect("nextOffset" in last).toBe(false);
    for (const part of parts.slice(0, -1)) {
      expect(part.truncated).toBe(true);
      expect(part.nextOffset).toBe((part.offset ?? 0) + part.content.length);
    }
  });

  it("fetches the page again for each part, from the same address", async () => {
    const parts = await walkParts(read);
    expect(mockFetch).toHaveBeenCalledTimes(parts.length);
    for (const call of mockFetch.mock.calls) expect(call[0]).toBe(`${API_BASE}/page/Portugal_Genealogy`);
  });
});

describe("wikiReadTool, where the cut falls", () => {
  it("cuts a county-style page at a heading", async () => {
    servePage(headingPage());
    const [first, second] = await walkParts(read);
    expect(first.content.endsWith("\n")).toBe(true);
    expect(second.content.startsWith("## Heading ")).toBe(true);
    // the cut moved back at most half a part: the part is still more than half full
    expect(first.content.length).toBeGreaterThan(WIKI_PAGE_MAX_CHARS / 2);
  });

  it("cuts a page that is one huge row in the middle of the row, as nothing better exists", async () => {
    servePage(oneLinePage());
    const [first, second] = await walkParts(read);
    expect(first.content.endsWith("\n")).toBe(false);
    expect(second.content.startsWith("#")).toBe(false);
    // no wasted room: the first part is as full as the escape bound allows
    expect(escapedBody(first.content)).toBeGreaterThan(WIKI_PAGE_MAX_CHARS - 10);
  });
});

describe("wikiReadTool, a page under the cap", () => {
  it("(d) returns exactly today's object for a 9,000-character page, with no extra keys", async () => {
    const head = "# Small page\n";
    const content = head + "x".repeat(9_000 - head.length);
    expect(content.length).toBe(9_000);
    servePage(content);
    const result = await read();
    expect(result).toStrictEqual({ url: TEST_URL, content });
    expect(Object.keys(result)).toEqual(["url", "content"]);
  });

  it("returns a page whose escaped body is exactly the cap whole, and pages one unit more", async () => {
    servePage("x".repeat(WIKI_PAGE_MAX_CHARS));
    expect(Object.keys(await read())).toEqual(["url", "content"]);
    servePage("x".repeat(WIKI_PAGE_MAX_CHARS + 1));
    const parts = await walkParts(read);
    expect(parts.map((p) => p.content.length)).toEqual([WIKI_PAGE_MAX_CHARS, 1]);
  });

  it("pages a page that is under the cap in length but over it once its line breaks are escaped", async () => {
    const content = "a\n".repeat(WIKI_PAGE_MAX_CHARS / 2); // 40,000 characters, 60,000 escaped
    expect(content.length).toBe(WIKI_PAGE_MAX_CHARS);
    servePage(content);
    const parts = await walkParts(read);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((p) => p.content).join("")).toBe(content);
  });

  it("adds the paging fields, and only those, when offset is passed on a page that fits", async () => {
    servePage("# Small");
    const result = await read(0);
    expect(result).toStrictEqual({ url: TEST_URL, content: "# Small", totalChars: 7, offset: 0, truncated: false });
  });

  it("starts at the offset it is given", async () => {
    const page = headingPage();
    servePage(page);
    const part = await read(5_000);
    expect(part.offset).toBe(5_000);
    expect(part.content).toBe(page.slice(5_000, 5_000 + part.content.length));
  });

  it("reads an offset past the end as an empty part that is not truncated", async () => {
    servePage("# Small");
    expect(await read(7)).toStrictEqual({ url: TEST_URL, content: "", totalChars: 7, offset: 7, truncated: false });
    expect(await read(1_000_000)).toStrictEqual({ url: TEST_URL, content: "", totalChars: 7, offset: 7, truncated: false });
  });

  it("passes a body with no text through as it always did", async () => {
    servePage(undefined);
    expect(await read()).toStrictEqual({ url: TEST_URL, content: undefined });
  });
});

describe("wikiReadTool, the sidebar", () => {
  it("removes it from a page that fits, which still comes back as just { url, content }", async () => {
    servePage(ENGLAND_HEAD);
    expect(await read()).toStrictEqual({ url: TEST_URL, content: ENGLAND_STRIPPED });
  });

  it("removes it before the cut: the parts join to the page without it, and totalChars is that page's length", async () => {
    servePage(LONG_PAGE);
    const stripped = LONG_PAGE_STRIPPED;
    const parts = await walkParts(read);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((p) => p.content).join("")).toBe(stripped);
    for (const part of parts) {
      expect(part.totalChars).toBe(stripped.length);
      expect(part.content).not.toContain("Wiki Topics");
    }
  });
});

describe("wikiReadTool, offset validation", () => {
  it.each([
    ["a string", "5", '"5"'],
    ["a negative number", -1, "-1"],
    ["a fraction", 1.5, "1.5"],
    ["NaN", Number.NaN, "NaN"],
    ["Infinity", Number.POSITIVE_INFINITY, "Infinity"],
    ["null", null, "null"],
  ])("(e) rejects an offset of %s with the requireWholeNumber error, before any request", async (_label, value, got) => {
    servePage("# Small");
    await expect(wikiReadTool({ url: TEST_URL, offset: value as unknown as number }, LOCAL)).rejects.toThrow(
      `offset must be a whole number ≥ 0 (got ${got}). Send it as a number, not a string.`,
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockGetWikiApiUrl).not.toHaveBeenCalled();
  });
});

describe("wikiReadSchema, paging", () => {
  it("declares offset as a number and still requires only url", () => {
    expect(wikiReadSchema.inputSchema.properties.offset.type).toBe("number");
    expect(wikiReadSchema.inputSchema.required).toEqual(["url"]);
  });

  it("tells the agent how to continue", () => {
    expect(wikiReadSchema.description).toContain(
      "when `truncated` is true, call again with `offset: nextOffset` until it is false",
    );
    expect(wikiReadSchema.inputSchema.properties.offset.description).toContain("`nextOffset`");
  });
});

// A missing page's lookups (the country's page, the corpus search) run together, so these
// tests answer each request by its address, never by call order.
const notFound = { ok: false, status: 404, json: async () => ({}) };
const plainFor = (slug: string) => `No wiki page found for "${slug}". The page may not exist in the corpus.`;
const SEARCH_HINT = " Pages the corpus search finds for this title, best match first: ";
const searchRanks = (...titles: string[]) => ({
  ok: true,
  status: 200,
  json: async () => ({ results: titles.map((page_title) => ({ page_title })) }),
});
const pageFound = (title: string) => ({ ok: true, status: 200, json: async () => ({ title, content: "# P", source_url: "" }) });

/** Answers each page GET from `pages` by slug (any other page is missing) and every search with `search`. */
function servePages(pages: Record<string, unknown>, search: unknown = searchRanks()): void {
  mockFetch.mockImplementation(async (url: string) => {
    if (url === `${API_BASE}/search`) return search;
    return pages[decodeURIComponent(url.slice(`${API_BASE}/page/`.length))] ?? notFound;
  });
}

/** The routine answer's message for a page that is missing. */
async function notFoundAnswer(url: string): Promise<string> {
  const answer = await wikiReadTool({ url }, LOCAL).then(
    () => null,
    (e: unknown) => e
  );
  expect(answer).toBeInstanceOf(RoutineAnswer);
  return (answer as Error).message;
}

describe("wikiReadTool, a missing regional record-type page (issue #4516)", () => {
  it("derives the country's slug from a regional record-type slug", () => {
    expect(countryTopicSlug("Württemberg,_Germany_Naming_Customs")).toBe("Germany_Naming_Customs");
    expect(countryTopicSlug("Bavaria_(Bayern),_German_Empire_Church_Records")).toBe("German_Empire_Church_Records");
    expect(countryTopicSlug("Lincolnshire,_England_Census")).toBe("England_Census");
    expect(countryTopicSlug("Norway_Church_Records")).toBeNull();
    expect(countryTopicSlug("Hamre,_Hordaland,_Norway_Genealogy")).toBeNull();
  });

  it("names the country's page when it exists", async () => {
    servePages({ Germany_Naming_Customs: pageFound("Germany_Naming_Customs") });
    expect(await notFoundAnswer("https://www.familysearch.org/en/wiki/W%C3%BCrttemberg,_Germany_Naming_Customs")).toBe(
      `${plainFor("Württemberg,_Germany_Naming_Customs")} The country's page exists: ` +
        "https://www.familysearch.org/en/wiki/Germany_Naming_Customs"
    );
    expect(mockFetch).toHaveBeenCalledWith(
      `${API_BASE}/page/Germany_Naming_Customs`,
      expect.objectContaining({ method: "GET" })
    );
  });

  it("keeps the plain message when the country's page is missing too", async () => {
    servePages({});
    expect(await notFoundAnswer("https://www.familysearch.org/en/wiki/Hordaland,_Norway_Census")).toBe(
      plainFor("Hordaland,_Norway_Census")
    );
  });

  it("keeps the plain message when the country lookup fails", async () => {
    servePages({ Norway_Census: { ok: false, status: 503, json: async () => ({}) } });
    expect(await notFoundAnswer("https://www.familysearch.org/en/wiki/Hordaland,_Norway_Census")).toBe(
      plainFor("Hordaland,_Norway_Census")
    );
  });

  it("makes no country lookup for a missing page that is not a regional record-type page", async () => {
    servePages({});
    expect(await notFoundAnswer(TEST_URL)).toBe(plainFor("Portugal_Genealogy"));
    // The one request after the page's own is the search.
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([`${API_BASE}/page/Portugal_Genealogy`, `${API_BASE}/search`]);
  });
});

describe("wikiReadTool, a missing page names the titles the corpus search ranks first", () => {
  const WIKI = "https://www.familysearch.org/en/wiki";
  const searchCalls = () => mockFetch.mock.calls.filter(([url]) => url === `${API_BASE}/search`);

  it("names the first three distinct titles as wiki URLs, best first, from a search for the missing title", async () => {
    servePages(
      {},
      searchRanks(
        "Friesland, Netherlands Genealogy",
        "Friesland, Netherlands Genealogy",
        "Netherlands Archive Spotlight: Friesland",
        "Netherlands Genealogy",
        "Netherlands Online Genealogy Records"
      )
    );
    expect(await notFoundAnswer(`${WIKI}/Friesland,_The_Netherlands_Genealogy`)).toBe(
      plainFor("Friesland,_The_Netherlands_Genealogy") +
        SEARCH_HINT +
        `${WIKI}/Friesland,_Netherlands_Genealogy; ${WIKI}/Netherlands_Archive_Spotlight:_Friesland; ${WIKI}/Netherlands_Genealogy`
    );
    expect(searchCalls()).toHaveLength(1);
    const init = searchCalls()[0][1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ query: "Friesland, The Netherlands Genealogy" });
  });

  it("decodes a percent-encoded title, names a page once however its title is written, and leaves out the missing title", async () => {
    servePages(
      {},
      searchRanks(
        "Michoacan, Mexico Genealogy",
        "Michoac%C3%A1n, Mexico Genealogy",
        "Michoacán, Mexico Genealogy",
        "Mexico Genealogy"
      )
    );
    expect(await notFoundAnswer(`${WIKI}/Michoacan,_Mexico_Genealogy`)).toBe(
      plainFor("Michoacan,_Mexico_Genealogy") + SEARCH_HINT + `${WIKI}/Michoacán,_Mexico_Genealogy; ${WIKI}/Mexico_Genealogy`
    );
  });

  it("names the country's page once: the search's titles follow, without it", async () => {
    servePages(
      { Germany_Naming_Customs: pageFound("Germany_Naming_Customs") },
      searchRanks("Germany Naming Customs", "Württemberg, Germany Genealogy")
    );
    expect(await notFoundAnswer(`${WIKI}/W%C3%BCrttemberg,_Germany_Naming_Customs`)).toBe(
      `${plainFor("Württemberg,_Germany_Naming_Customs")} The country's page exists: ${WIKI}/Germany_Naming_Customs` +
        SEARCH_HINT +
        `${WIKI}/Württemberg,_Germany_Genealogy`
    );
  });

  it("keeps the plain message when the search finds nothing", async () => {
    servePages({}, searchRanks());
    expect(await notFoundAnswer(`${WIKI}/Friesland,_The_Netherlands_Genealogy`)).toBe(
      plainFor("Friesland,_The_Netherlands_Genealogy")
    );
  });

  it("keeps the plain message when the search fails", async () => {
    servePages({}, { ok: false, status: 503, json: async () => ({}) });
    expect(await notFoundAnswer(`${WIKI}/Friesland,_The_Netherlands_Genealogy`)).toBe(
      plainFor("Friesland,_The_Netherlands_Genealogy")
    );
  });

  it("returns by the extras deadline when the search answers slowly", async () => {
    // The page answers 404 at once and the search 60 s later, past the 50 s extras deadline.
    const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      mockFetch.mockImplementation((url: string) =>
        url === `${API_BASE}/search`
          ? after(60_000, searchRanks("Friesland, Netherlands Genealogy"))
          : Promise.resolve(notFound)
      );
      let settled = false;
      const call = wikiReadTool({ url: `${WIKI}/Friesland,_The_Netherlands_Genealogy` }, LOCAL)
        .catch((e: unknown) => e)
        .finally(() => {
          settled = true;
        });
      await vi.advanceTimersByTimeAsync(WIKI_EXTRAS_DEADLINE_MS);
      expect(settled).toBe(true);
      const answer = await call;
      expect(answer).toBeInstanceOf(RoutineAnswer);
      expect((answer as Error).message).toBe(plainFor("Friesland,_The_Netherlands_Genealogy"));
      await vi.advanceTimersByTimeAsync(30_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("wikiReadTool, collection notices", () => {
  const WIKI = "https://www.familysearch.org/en/wiki";
  const legacyLine =
    "| [Information icon.png](https://x/icon.png) | **This is a Legacy Collection** This collection is a partial index " +
    'of records for this locality. *As no additional records will be added, this is considered to be a ["Legacy" ' +
    "collection](https://x/Legacy)*. **Verify with original records.** |";
  const LEGACY_TEXT =
    "This is a Legacy Collection This collection is a partial index of records for this locality. " +
    'As no additional records will be added, this is considered to be a "Legacy" collection. Verify with original records.';
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  const collectionLink = (slug: string, anchor = "") =>
    `[How to Use this Collection](${WIKI}/${slug}_-_FamilySearch_Historical_Records${anchor})`;

  function serve(pages: Record<string, { status: number; content?: string; title?: string }>) {
    mockFetch.mockImplementation(async (url: string) => {
      const slug = decodeURIComponent(url.slice(`${API_BASE}/page/`.length));
      const page = pages[slug];
      if (!page) return { ok: false, status: 404, json: async () => ({}) };
      if (page.status !== 200) return { ok: false, status: page.status, json: async () => ({}) };
      return ok({ title: page.title ?? slug, content: page.content ?? "", source_url: "" });
    });
  }

  it("lists a linked collection page that carries the Legacy notice, as plain text", async () => {
    serve({
      Region_Church_Records: { status: 200, content: `### Baptisms\n* ${collectionLink("Region,_Births")}` },
      "Region,_Births_-_FamilySearch_Historical_Records": {
        status: 200,
        title: "Region, Births - FamilySearch Historical Records",
        content: `# Region, Births\n${legacyLine}\n## What is in This Collection?`,
      },
    });
    const result = await wikiReadTool({ url: `${WIKI}/Region_Church_Records` }, LOCAL);
    expect(result.collectionNotices).toEqual([
      {
        title: "Region, Births - FamilySearch Historical Records",
        url: `${WIKI}/Region,_Births_-_FamilySearch_Historical_Records`,
        notice: LEGACY_TEXT,
      },
    ]);
  });

  it("leaves out linked pages with no notice, missing pages and failed lookups, and still returns the page", async () => {
    serve({
      Region_Church_Records: {
        status: 200,
        content: [collectionLink("Plain"), collectionLink("Missing"), collectionLink("Broken")].join("\n"),
      },
      "Plain_-_FamilySearch_Historical_Records": { status: 200, content: "# Plain\nNo notice here." },
      "Broken_-_FamilySearch_Historical_Records": { status: 400 },
    });
    const result = await wikiReadTool({ url: `${WIKI}/Region_Church_Records` }, LOCAL);
    expect(result.content).toContain("Plain");
    expect(result).not.toHaveProperty("collectionNotices");
  });

  it("checks each linked page once, ignoring anchors", async () => {
    serve({
      Region_Church_Records: {
        status: 200,
        content: [collectionLink("Region,_Births"), collectionLink("Region,_Births", "#Collection_Content")].join("\n"),
      },
      "Region,_Births_-_FamilySearch_Historical_Records": { status: 200, content: legacyLine },
    });
    const result = await wikiReadTool({ url: `${WIKI}/Region_Church_Records` }, LOCAL);
    expect(result.collectionNotices).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("checks at most 10 linked pages, all at once", async () => {
    const slugs = Array.from({ length: 12 }, (_, i) => `C${i}`);
    let inFlight = 0;
    let peak = 0;
    mockFetch.mockImplementation(async (url: string) => {
      const slug = decodeURIComponent(url.slice(`${API_BASE}/page/`.length));
      if (slug === "Region_Church_Records") {
        return ok({ title: slug, content: slugs.map((s) => collectionLink(s)).join("\n"), source_url: "" });
      }
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return ok({ title: slug, content: legacyLine, source_url: "" });
    });
    const result = await wikiReadTool({ url: `${WIKI}/Region_Church_Records` }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(11);
    expect(peak).toBe(10);
    expect(result.collectionNotices?.map((n) => n.url)).toEqual(
      slugs.slice(0, 10).map((s) => `${WIKI}/${s}_-_FamilySearch_Historical_Records`)
    );
  });

  it("makes no lookup on a later part", async () => {
    serve({
      Region_Church_Records: { status: 200, content: `${collectionLink("Region,_Births")}\n` + "x".repeat(10) },
      "Region,_Births_-_FamilySearch_Historical_Records": { status: 200, content: legacyLine },
    });
    const result = await wikiReadTool({ url: `${WIKI}/Region_Church_Records`, offset: 5 }, LOCAL);
    expect(result).not.toHaveProperty("collectionNotices");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("cuts a long notice at the last sentence end within the cap", () => {
    const sentence = "This sentence is forty characters long. ";
    const notice = legacyNotice(`**This is a Legacy Collection** ${sentence.repeat(30)}|`);
    expect(notice!.length).toBeLessThanOrEqual(COLLECTION_NOTICE_MAX_CHARS);
    expect(notice!.endsWith(".")).toBe(true);
    expect(notice!.startsWith("This is a Legacy Collection This sentence")).toBe(true);
  });

  it("returns by the extras deadline when a collection page answers slowly", async () => {
    // The page answers in 25 s and its linked collection page 29 s after that: about 54 s in all,
    // past the 50 s extras deadline and close to the bridge's 60 s abort.
    const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      mockFetch.mockImplementation((url: string) => {
        const slug = decodeURIComponent(url.slice(`${API_BASE}/page/`.length));
        if (slug === "Region_Church_Records") {
          return after(25_000, ok({ title: slug, content: `* ${collectionLink("Region,_Births")}`, source_url: "" }));
        }
        if (slug === "Region,_Births_-_FamilySearch_Historical_Records") {
          return after(29_000, ok({ title: slug, content: legacyLine, source_url: "" }));
        }
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      });
      let settled = false;
      const call = wikiReadTool({ url: `${WIKI}/Region_Church_Records` }, LOCAL).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(WIKI_EXTRAS_DEADLINE_MS);
      expect(settled).toBe(true);
      const result = await call;
      expect(result.content).toContain("How to Use this Collection");
      expect(result).not.toHaveProperty("collectionNotices");
      await vi.advanceTimersByTimeAsync(30_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a sentence whose period is the cap's last character", () => {
    const prefix = "This is a Legacy Collection ";
    const first = `${"a".repeat(200)}. `;
    const second = `${"b".repeat(COLLECTION_NOTICE_MAX_CHARS - prefix.length - first.length - 1)}.`;
    const notice = legacyNotice(`**This is a Legacy Collection** ${first}${second} And more after it.|`);
    expect(notice).toBe(`${prefix}${first}${second}`);
    expect(notice!.length).toBe(COLLECTION_NOTICE_MAX_CHARS);
  });

  it("keeps a full part with ten long notices under the CLI spill line", async () => {
    const slugs = Array.from({ length: 10 }, (_, i) => `Collection_number_${i}`);
    const longNotice = `**This is a Legacy Collection** ${"A sentence that runs on and on. ".repeat(200)}|`;
    mockFetch.mockImplementation(async (url: string) => {
      const slug = decodeURIComponent(url.slice(`${API_BASE}/page/`.length));
      const content =
        slug === "Region_Church_Records"
          ? slugs.map((s) => collectionLink(s)).join("\n") + "\n" + "word ".repeat(30_000)
          : longNotice;
      return ok({ title: slug, content, source_url: "" });
    });
    const result = await wikiReadTool({ url: `${WIKI}/Region_Church_Records` }, LOCAL);
    expect(result.truncated).toBe(true);
    expect(result.collectionNotices).toHaveLength(10);
    expect(JSON.stringify(result).length).toBeLessThan(CLI_SPILL_CHARS);
  });

  it("names the field in its description", () => {
    expect(wikiReadSchema.description).toContain("collectionNotices");
  });
});
