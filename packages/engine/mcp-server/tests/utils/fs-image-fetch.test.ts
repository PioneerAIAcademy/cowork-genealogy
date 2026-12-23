import { LOCAL, bearerPrincipal } from "../../src/auth/principal.js";
import { RoutineAnswer } from "../../src/tool-result.js";
import {
  HOSTED_LOGIN_UNAVAILABLE,
  HOSTED_REAUTH_INSTRUCTION,
  REJECTED_TOKEN_MESSAGE,
} from "../../src/auth/config.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

import {
  resolveFsImageInput,
  fetchFsImageBytes,
  foldImageArkInput,
  lookUpImageId,
  receivedKeys,
  RESTRICTED_IMAGE_GUIDANCE,
  RESTRICTED_MEMORY_GUIDANCE,
  IMAGE_PARALLEL_PARTS,
  IMAGE_FIRST_PART_BYTES,
  IMAGE_MIN_PART_BYTES,
  IMAGE_PART_ATTEMPTS,
  planImageParts,
} from "../../src/utils/fs-image-fetch.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { MEMORY_LOOKUP_FAILED_GUIDANCE } from "../../src/utils/memories.js";

const mockedGetValidToken = vi.mocked(getValidToken);
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function mockImageResponse(bytes?: Uint8Array) {
  const pixel = bytes ?? new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    statusText: "OK",
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "content-type" ? "image/jpeg" : null,
    },
    arrayBuffer: async () => pixel.buffer,
  });
}

function mockHtmlResponse() {
  // What FamilySearch returns for an out-of-range i= on a single-image ARK:
  // a 200, but an HTML page instead of image bytes.
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    statusText: "OK",
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "content-type" ? "text/html" : null,
    },
    arrayBuffer: async () => new ArrayBuffer(0),
  });
}

function mockErrorResponse(status: number, statusText: string) {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status,
    statusText,
    headers: { get: () => null },
    arrayBuffer: async () => new ArrayBuffer(0),
  });
}

beforeEach(() => {
  mockFetch.mockReset();
  mockedGetValidToken.mockReset();
  mockedGetValidToken.mockResolvedValue("test-token");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveFsImageInput — ark URL query-param forwarding", () => {
  // Some 3:1:/3:2: ARKs are waypoints into a multi-image film/register — the
  // bare ARK can resolve to the wrong image within that group. FamilySearch's
  // own browser URL disambiguates with i=/cc=/groupId= query params, which
  // must be forwarded onto the resolved URL image_read
  // actually fetch. A fallback (the same ARK without those params) is offered
  // whenever params were forwarded, so fetchFsImageBytes can recover if
  // forwarding them turns out to be wrong for this particular ARK.
  it("forwards i/cc/groupId from a full page URL, and offers a fallback without them", () => {
    const url =
      "https://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X?lang=en&i=112&cc=1858355&groupId=1858355";

    const result = resolveFsImageInput({ ark: url }, "test");

    expect(result.url).toBe(
      "https://familysearch.org/ark:/61903/3:1:9392-9ZVZ-X?i=112&cc=1858355&groupId=1858355"
    );
    expect(result.fallbackUrl).toBe(
      "https://familysearch.org/ark:/61903/3:1:9392-9ZVZ-X"
    );
  });

  it("drops irrelevant query params, keeping only i/cc/groupId", () => {
    const url =
      "https://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X?lang=en&i=112";

    const result = resolveFsImageInput({ ark: url }, "test");

    expect(result.url).toBe(
      "https://familysearch.org/ark:/61903/3:1:9392-9ZVZ-X?i=112"
    );
  });

  it("adds no query string and no fallback when a full URL carries no image-context params", () => {
    const url = "https://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X?lang=en";

    const result = resolveFsImageInput({ ark: url }, "test");

    expect(result.url).toBe(
      "https://familysearch.org/ark:/61903/3:1:9392-9ZVZ-X"
    );
    expect(result.fallbackUrl).toBeUndefined();
  });

  it("adds no query string and no fallback for a bare ARK (no URL to carry context)", () => {
    const result = resolveFsImageInput(
      { ark: "ark:/61903/3:1:9392-9ZVZ-X" },
      "test"
    );

    expect(result.url).toBe(
      "https://familysearch.org/ark:/61903/3:1:9392-9ZVZ-X"
    );
    expect(result.fallbackUrl).toBeUndefined();
  });
});

// On www.familysearch.org the ARK resolver answers a 200 HTML bot check in
// place of the image (measured 2026-12-12); familysearch.org serves the
// image. Every ARK spelling is fetched from familysearch.org, and so is its
// fallback, while the viewer link stays on www.
describe("resolveFsImageInput — image ARKs are fetched from familysearch.org", () => {
  it.each([
    ["a canonical 3:1: ARK", "ark:/61903/3:1:9392-9ZVZ-X", false],
    ["a canonical 3:2: ARK", "ark:/61903/3:2:77TJ-PXCN", false],
    ["a bare 3:1: id", "3:1:9392-9ZVZ-X", false],
    ["an unprefixed id", "3QS7-89Q6-89S6-Y", false],
    ["a www resolver URL", "https://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X", false],
    ["a www resolver URL with a page query", "https://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X?i=112&cc=1858355", true],
    ["an http www resolver URL", "http://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X", false],
  ])("%s", (_label, ark, hasFallback) => {
    const result = resolveFsImageInput({ ark }, "test");
    expect(result.url).toMatch(/^https:\/\/familysearch\.org\/ark:\/61903\/3:[12]:/);
    if (hasFallback) {
      expect(result.fallbackUrl).toMatch(/^https:\/\/familysearch\.org\/ark:\/61903\/3:[12]:[^?]+$/);
    } else {
      expect(result.fallbackUrl).toBeUndefined();
    }
  });
});

describe("resolveFsImageInput — unprefixed image-ARK id", () => {
  it("treats an XXXX-XXXX-XXXX-X id as 3:1:", () => {
    const result = resolveFsImageInput({ ark: "3QS7-89Q6-89S6-Y" }, "test");
    expect(result.url).toBe("https://familysearch.org/ark:/61903/3:1:3QS7-89Q6-89S6-Y");
    expect(result.fallbackUrl).toBeUndefined();
  });

  it("trims whitespace around the id", () => {
    const result = resolveFsImageInput({ ark: "  3QS7-89Q6-89S6-Y\n" }, "test");
    expect(result.url).toBe("https://familysearch.org/ark:/61903/3:1:3QS7-89Q6-89S6-Y");
  });

  it("still resolves an already-prefixed 3:2: id as 3:2:", () => {
    const result = resolveFsImageInput({ ark: "3:2:3Q9M-CSNL-S98H-M" }, "test");
    expect(result.url).toBe("https://familysearch.org/ark:/61903/3:2:3Q9M-CSNL-S98H-M");
  });

  it.each([
    ["a persona-shaped XXXX-XXXX id", "QPRC-WPBZ"],
    ["a tree-shaped XXXX-XXX id", "KGS8-LY1"],
    ["a 4-3-3 id", "KGS8-LY1-XYZ"],
    ["a 4-4-3 image-shaped id", "33SQ-GYYR-9ZL"],
    ["an id under a non-image type prefix", "1:1:3QS7-89Q6-89S6-Y"],
    ["an id with a character before it", "X3QS7-89Q6-89S6-Y"],
    ["a 4:1: resolver URL", "https://www.familysearch.org/ark:/61903/4:1:3QS7-89Q6-89S6-Y"],
    ["a lowercase id", "3qs7-89q6-89s6-y"],
    ["a 2-character last group", "3QS7-89Q6-89S6-YY"],
  ])("rejects %s and says to pass the link as given", (_label, ark) => {
    expect(() => resolveFsImageInput({ ark }, "test")).toThrow(/Unrecognized ark/);
    expect(() => resolveFsImageInput({ ark }, "test")).toThrow(/exactly as the user gave it/);
    expect(() => resolveFsImageInput({ ark }, "test")).toThrow(RoutineAnswer);
  });
});

describe("foldImageArkInput — imageArk and query strings", () => {
  const ARK = "ark:/61903/3:1:3Q9M-CSNL-S98H-M";

  it("folds imageArk (record_read's field) into ark and drops the alias", () => {
    expect(foldImageArkInput({ imageArk: ARK, projectPath: "/p" }, "test")).toEqual({
      ark: ARK,
      projectPath: "/p",
    });
  });

  it("keeps an explicit ark when imageArk names the same image in another spelling", () => {
    const folded = foldImageArkInput(
      { ark: ARK, imageArk: `https://www.familysearch.org/${ARK}?lang=en` },
      "test",
    );
    expect(folded).toEqual({ ark: ARK });
  });

  it("refuses ark and imageArk that name different images", () => {
    expect(() =>
      foldImageArkInput({ ark: ARK, imageArk: "ark:/61903/3:1:3Q9M-C9PT-V9Q2-2" }, "image_read"),
    ).toThrow(
      /image_read was given both ark \('ark:\/61903\/3:1:3Q9M-CSNL-S98H-M'\) and imageArk \('ark:\/61903\/3:1:3Q9M-C9PT-V9Q2-2'\), which do not name the same image/,
    );
  });

  it("refuses two values whose image-context params select different pages", () => {
    expect(() => foldImageArkInput({ ark: `${ARK}?i=4`, imageArk: `${ARK}?i=5` }, "test")).toThrow(
      /do not name the same image/,
    );
  });

  it.each([
    ["a bare ark beside an imageArk carrying i=4", ARK, `${ARK}?i=4`, "?i=4"],
    ["an ark carrying i=4 beside a bare imageArk", `${ARK}?i=4`, ARK, "?i=4"],
    ["a bare ark beside record_read's ?cc= imageArk", ARK, `${ARK}?cc=2363041`, "?cc=2363041"],
    ["a page URL carrying i= beside a bare imageArk", `https://www.familysearch.org/${ARK}?lang=en&i=112`, ARK, "?i=112"],
    ["an unprefixed id beside a ?cc= imageArk", "3Q9M-CSNL-S98H-M", `${ARK}?cc=2363041`, "?cc=2363041"],
  ])("reads %s from the side carrying the context params", (_label, ark, imageArk, query) => {
    const resolved = resolveFsImageInput(foldImageArkInput({ ark, imageArk }, "test"), "test");
    expect(resolved.url).toBe(`https://familysearch.org/${ARK}${query}`);
    expect(resolved.fallbackUrl).toBe(`https://familysearch.org/${ARK}`);
  });

  it("refuses a pair that both carry image-context params, when those differ", () => {
    expect(() =>
      foldImageArkInput({ ark: `${ARK}?cc=2363041`, imageArk: `${ARK}?cc=2363041&i=5` }, "test"),
    ).toThrow(/do not name the same image/);
  });

  it.each([
    [123, "a number"],
    [null, "null"],
    [[ARK], "an array"],
    [{ ark: ARK }, "an object"],
  ])("refuses an ark that is not a string (%j), with or without imageArk", (ark, kind) => {
    const input = (value: object) => value as { ark?: string; imageArk?: string };
    expect(() => foldImageArkInput(input({ ark, imageArk: ARK }), "image_read")).toThrow(
      `image_read was given an ark that is not a string (${kind}).`,
    );
    expect(() => foldImageArkInput(input({ ark }), "image_read")).toThrow(
      `image_read was given an ark that is not a string (${kind}).`,
    );
  });

  it("leaves an empty imageArk in place, so the no-input error can name it", () => {
    expect(foldImageArkInput({ imageArk: "" }, "test")).toEqual({ imageArk: "" });
  });

  it.each([
    ["a bare 3:1: id", "3:1:3Q9M-CSNL-S98H-M?cc=2363041", `${ARK}?cc=2363041`],
    ["a bare 3:2: id", "3:2:3Q9M-CSNL-S98H-M?i=3", "ark:/61903/3:2:3Q9M-CSNL-S98H-M?i=3"],
    ["an unprefixed id", "3QS7-89Q6-89S6-Y?cc=2363041", "ark:/61903/3:1:3QS7-89Q6-89S6-Y?cc=2363041"],
    [
      "a DGS distribution URL",
      "https://familysearch.org/das/v2/dgs:004884748_02613/dist.jpg?cc=2363041",
      "https://familysearch.org/das/v2/dgs:004884748_02613/dist.jpg",
    ],
    [
      "a DeepZoomCloud distribution URL",
      "https://sg30p0.familysearch.org/service/records/storage/deepzoomcloud/dz/v1/3:1:3Q9M-CSNL-S98H-M/$dist?cc=1",
      "https://sg30p0.familysearch.org/service/records/storage/deepzoomcloud/dz/v1/3:1:3Q9M-CSNL-S98H-M/$dist",
    ],
  ])("respells %s whose query string would otherwise be refused", (_label, ark, expected) => {
    expect(foldImageArkInput({ ark }, "test").ark).toBe(expected);
    expect(() => resolveFsImageInput({ ark }, "test")).toThrow(/Unrecognized ark/);
    expect(() => resolveFsImageInput({ ark: expected }, "test")).not.toThrow();
  });

  it.each([
    ["a canonical ARK", `${ARK}?cc=2363041`],
    ["a resolver URL", `https://www.familysearch.org/${ARK}?lang=en&i=112`],
    ["an ARK with no query", ARK],
    ["an unrecognized value", "https://www.familysearch.org/search/film/007621224?i=586"],
  ])("leaves %s as given", (_label, ark) => {
    expect(foldImageArkInput({ ark }, "test").ark).toBe(ark);
  });

  it("forwards the query a respelled bare id carried, with the bare resolver URL as the fallback", () => {
    const { ark } = foldImageArkInput({ ark: "3:1:3Q9M-CSNL-S98H-M?i=7&cc=2363041" }, "test");
    const resolved = resolveFsImageInput({ ark }, "test");
    expect(resolved.url).toBe(`https://familysearch.org/${ARK}?i=7&cc=2363041`);
    expect(resolved.fallbackUrl).toBe(`https://familysearch.org/${ARK}`);
  });
});

describe("receivedKeys", () => {
  it("names every key, marking an empty or non-string value", () => {
    expect(receivedKeys({ imageUrl: "x", ark: "", page: 3 })).toBe(
      "Received keys: imageUrl, ark (empty), page (not a string).",
    );
  });

  it("says so when there are none", () => {
    expect(receivedKeys({})).toBe("Received no keys.");
    expect(receivedKeys(undefined)).toBe("Received no keys.");
  });
});

describe("fetchFsImageBytes — fallback retry", () => {
  // Regression coverage for the review finding on #1203: forwarding i=/cc=/
  // groupId= unconditionally broke single-image documents where i= is out of
  // range — FamilySearch returns HTML (200, wrong content-type), not an
  // error, so the only way to recover is to retry without the params.
  it("retries the fallback URL when the primary URL returns a non-image response", async () => {
    mockHtmlResponse(); // primary: i= out of range -> HTML
    mockImageResponse(); // fallback: bare ARK -> real image

    const primary =
      "https://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X?i=999";
    const fallback = "https://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X";

    const result = await fetchFsImageBytes(primary, fallback, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][0]).toBe(primary);
    expect(mockFetch.mock.calls[1][0]).toBe(fallback);
    expect(result.contentType).toBe("image/jpeg");
  });

  it("throws when both the primary and fallback URLs fail", async () => {
    mockHtmlResponse();
    mockErrorResponse(404, "Not Found");

    await expect(
      fetchFsImageBytes(
        "https://www.familysearch.org/ark:/61903/3:1:BAD?i=999",
        "https://www.familysearch.org/ark:/61903/3:1:BAD",
        LOCAL
      )
    ).rejects.toThrow(/FamilySearch image fetch failed.*may not be a valid/);

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  // A primary 401/403 names the real cause; a failing fallback must not swap it
  // for a 404 whose guidance sends the agent back to record_read.
  it("keeps a primary 403 when the fallback also fails", async () => {
    mockErrorResponse(403, "Forbidden");
    mockErrorResponse(404, "Not Found");

    await expect(
      fetchFsImageBytes(
        "https://www.familysearch.org/ark:/61903/3:1:X?i=3",
        "https://www.familysearch.org/ark:/61903/3:1:X",
        LOCAL
      )
    ).rejects.toHaveProperty(
      "message",
      `FamilySearch image fetch failed: 403 Forbidden. ${RESTRICTED_IMAGE_GUIDANCE}`
    );
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("keeps a primary bearer 401 when the fallback returns HTML", async () => {
    mockErrorResponse(401, "Unauthorized");
    mockHtmlResponse();

    await expect(
      fetchFsImageBytes(
        "https://www.familysearch.org/ark:/61903/3:1:X?i=3",
        "https://www.familysearch.org/ark:/61903/3:1:X",
        bearerPrincipal("tok")
      )
    ).rejects.toThrow(HOSTED_REAUTH_INSTRUCTION);
  });

  it("still uses the fallback's image after a primary 403", async () => {
    mockErrorResponse(403, "Forbidden");
    mockImageResponse();

    const result = await fetchFsImageBytes(
      "https://www.familysearch.org/ark:/61903/3:1:X?i=3",
      "https://www.familysearch.org/ark:/61903/3:1:X",
      LOCAL
    );
    expect(result.resolvedUrl).toBe("https://www.familysearch.org/ark:/61903/3:1:X");
  });

  it("does not retry when no fallback URL is given", async () => {
    mockHtmlResponse();

    await expect(
      fetchFsImageBytes("https://www.familysearch.org/ark:/61903/3:1:X?i=999", undefined, LOCAL)
    ).rejects.toThrow(/Expected an image response/);

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("does not use the fallback when the primary URL already returns an image", async () => {
    mockImageResponse();

    const result = await fetchFsImageBytes(
      "https://www.familysearch.org/ark:/61903/3:1:X?i=1",
      "https://www.familysearch.org/ark:/61903/3:1:X",
      LOCAL
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.contentType).toBe("image/jpeg");
  });
});

/**
 * Memory-artifact shape — issue #1689.
 *
 * Measured 2026-09-15 over the 221-memory probe corpus: every `about` URL is on
 * sg30p0.familysearch.org ending /dist.<ext>, the bytes serve with no auth at
 * all, and 29 of the 221 are application/pdf — which the OCR model reads
 * directly, so the fetcher must carry them rather than reject on content-type.
 */
describe("fs-image-fetch — memory artifacts", () => {
  const ARTIFACT =
    "https://sg30p0.familysearch.org/ark:/61903/3:1:ABCD/v2/12345/dist.jpg?ctx=x";

  function mockTypedResponse(contentType: string) {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: {
        get: (name: string) =>
          name.toLowerCase() === "content-type" ? contentType : null,
      },
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    });
  }

  it("resolves a memory artifact URL as-is and flags the shape", () => {
    const out = resolveFsImageInput({ memoryArtifactUrl: ARTIFACT }, "t");
    expect(out.url).toBe(ARTIFACT);
    expect(out.memoryShape).toBe(true);
    expect(out.fallbackUrl).toBeUndefined();
  });

  it("refuses an artifact URL on any other host", () => {
    for (const bad of [
      "https://evil.example.com/a/v2/1/dist.jpg",
      "https://sg30p0.familysearch.org.evil.com/v2/1/dist.jpg",
      "http://sg30p0.familysearch.org/v2/1/dist.jpg",
      "https://sg30p0.familysearch.org/v2/1/notdist.exe",
    ]) {
      expect(() =>
        resolveFsImageInput({ memoryArtifactUrl: bad }, "t"),
      ).toThrow(/Unrecognized memoryArtifactUrl/);
    }
  });

  it("sends NO Authorization header for a memory artifact", async () => {
    mockTypedResponse("image/jpeg");
    await fetchFsImageBytes(ARTIFACT, undefined, LOCAL, true);
    const headers = new Headers(mockFetch.mock.calls[0][1].headers as HeadersInit);
    expect(headers.get("Authorization")).toBeNull();
    // and it never even asks for a token, so an unauthenticated caller works
    expect(mockedGetValidToken).not.toHaveBeenCalled();
  });

  it("sends NO Authorization header for a url the Memories RESOLVER produced", async () => {
    // The shape dev/probe-memory-page.ts saw live on all 5 artifacts, which is
    // not the shape ARTIFACT above invents. A page url reaches the fetcher only
    // after resolveMemoryPageUrl, and the bearer used for THAT lookup must not
    // follow the url it returned — that url arrived inside a response body.
    const RESOLVED =
      "https://sg30p0.familysearch.org/service/records/storage/dascloud/patron/v2/TH-7768-103723-9979-62/dist.jpg?ctx=ArtCtxPublic";
    mockTypedResponse("image/jpeg");
    await fetchFsImageBytes(RESOLVED, undefined, LOCAL, true);
    const headers = new Headers(mockFetch.mock.calls[0][1].headers as HeadersInit);
    expect(headers.get("Authorization")).toBeNull();
    expect(mockedGetValidToken).not.toHaveBeenCalled();
  });

  it("still sends Authorization for a page scan", async () => {
    mockedGetValidToken.mockResolvedValue("tok");
    mockTypedResponse("image/jpeg");
    await fetchFsImageBytes("https://example.org/x", undefined, LOCAL);
    const headers = new Headers(mockFetch.mock.calls[0][1].headers as HeadersInit);
    expect(headers.get("Authorization")).toBe("Bearer tok");
  });

  it("accepts application/pdf for a memory artifact", async () => {
    mockTypedResponse("application/pdf");
    const out = await fetchFsImageBytes(ARTIFACT, undefined, LOCAL, true);
    expect(out.contentType).toBe("application/pdf");
  });

  it("still rejects application/pdf for a page scan", async () => {
    mockedGetValidToken.mockResolvedValue("tok");
    mockTypedResponse("application/pdf");
    await expect(
      fetchFsImageBytes("https://example.org/x", undefined, LOCAL),
    ).rejects.toThrow(/Expected an image response/);
  });

  // No bearer was sent, so a 401 here is not a token the user can fix.
  it("keeps the bare message on a memory artifact 401", async () => {
    mockErrorResponse(401, "Unauthorized");
    await expect(
      fetchFsImageBytes(ARTIFACT, undefined, LOCAL, true),
    ).rejects.toThrow(/^FamilySearch image fetch failed: 401 Unauthorized$/);
  });

  // The artifact is fetched with no account, so the text cannot blame one,
  // and a memory is never a FamilySearch Center film.
  it("gives a memory artifact 403 its own text", async () => {
    mockErrorResponse(403, "Forbidden");
    const err = await fetchFsImageBytes(ARTIFACT, undefined, LOCAL, true).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toBe(
      `FamilySearch image fetch failed: 403 Forbidden. ${RESTRICTED_MEMORY_GUIDANCE}`
    );
    expect(err?.message).not.toContain("FamilySearch Center");
  });

  // Detection is by URL shape as well as the flag. Real callers do not reach
  // this with memoryShape false: a memory URL passed as `ark` resolves to a
  // plain www.familysearch.org ark first. This pins the shape check only.
  it("detects a memory URL by its shape when memoryShape is false", async () => {
    mockErrorResponse(403, "Forbidden");
    await expect(
      fetchFsImageBytes(ARTIFACT, undefined, LOCAL),
    ).rejects.toHaveProperty(
      "message",
      `FamilySearch image fetch failed: 403 Forbidden. ${RESTRICTED_MEMORY_GUIDANCE}`
    );
  });

  it("rejects an audio artifact even in the memory shape", async () => {
    mockTypedResponse("audio/mpeg");
    await expect(
      fetchFsImageBytes(ARTIFACT, undefined, LOCAL, true),
    ).rejects.toThrow(/Expected an image, PDF or text response/);
  });

  it("accepts a text story in the memory shape, and not outside it", async () => {
    mockTypedResponse("text/plain; charset=UTF-8");
    await expect(fetchFsImageBytes(ARTIFACT, undefined, LOCAL, true)).resolves.toMatchObject({
      contentType: "text/plain",
    });
    mockTypedResponse("text/plain");
    await expect(
      fetchFsImageBytes("https://www.familysearch.org/ark:/61903/3:1:3Q9M-CS7M-Q841", undefined, LOCAL),
    ).rejects.toThrow(/Expected an image response/);
  });

  it("refuses more than one input shape", () => {
    expect(() =>
      resolveFsImageInput(
        { imageId: "1_2", memoryArtifactUrl: ARTIFACT },
        "t",
      ),
    ).toThrow(/exactly one of/);
  });
});

// ─── Bad-identifier ark guidance (400/404 only) ───────────────────────────

// The guidance ("that ark may not be a valid document-image identifier — get
// one from record_read's imageArk or image_search") is only true when the ark
// itself is wrong. It fires on 400 and 404 and nothing else: 403 is a
// rights-restricted image, with its own text, and 429 a rate limit, where
// the ark is real and re-fetching it from record_read hands back the same
// one. A 401 on a fetch that sent a bearer is a rejected token, answered by
// rejectedTokenMessage. Memory artifacts
// carry a 3:1: ark too (person_read's artifact_url) that neither named tool
// can ever return, so they are excluded whatever the status.
//
// Every generic-message assertion below is ANCHORED. A substring matcher
// cannot fail here: the guidance message BEGINS with the generic text, so
// `.toThrow("FamilySearch image fetch failed: 400 Bad Request")` passes even
// when the guidance leaks into the case the test exists to keep it out of.
describe("fetchFsImageBytes — bad-identifier ark guidance", () => {
  const ARK_URL_31 = "https://www.familysearch.org/ark:/61903/3:1:QJRM-GV8V";
  const GENERIC_400 = /^FamilySearch image fetch failed: 400 Bad Request$/;

  it("names the ark and directs to imageArk on a 400 for a 3:1: ark URL", async () => {
    mockErrorResponse(400, "Bad Request");

    await expect(
      fetchFsImageBytes(ARK_URL_31, undefined, LOCAL)
    ).rejects.toThrow(
      /3:1:QJRM-GV8V may not be a valid document-image identifier.*imageArk/
    );
  });

  it("names the ark on a 400 for a 3:2: ark URL", async () => {
    mockErrorResponse(400, "Bad Request");

    await expect(
      fetchFsImageBytes(
        "https://www.familysearch.org/ark:/61903/3:2:77TJ-PXCN",
        undefined,
        LOCAL
      )
    ).rejects.toThrow(/3:2:77TJ-PXCN may not be a valid/);
  });

  it("names the ark on a 404 for a 3:1: ark URL", async () => {
    mockErrorResponse(404, "Not Found");

    await expect(
      fetchFsImageBytes(ARK_URL_31, undefined, LOCAL)
    ).rejects.toThrow(/3:1:QJRM-GV8V may not be a valid/);
  });

  // An image id is a place on a film, and image_read hands out the ids one
  // before and one after a page (#5219): past the film's end that is a 404.
  it("says a 404 on an image id may be past the film's end, and names image_search", async () => {
    mockErrorResponse(404, "Not Found");

    await expect(
      fetchFsImageBytes("https://familysearch.org/das/v2/dgs:004995614_09999/dist.jpg", undefined, LOCAL)
    ).rejects.toThrow(
      "FamilySearch image fetch failed: 404 Not Found. No image 004995614_09999: it may be before the " +
        "first image of film 004995614, after its last, or in a gap. image_search with imageGroupNumber " +
        "004995614 gives the film's image ids."
    );
  });

  it("keeps the restricted-image text on a 403 for an image id", async () => {
    mockErrorResponse(403, "Forbidden");

    await expect(
      fetchFsImageBytes("https://familysearch.org/das/v2/dgs:004995614_09999/dist.jpg", undefined, LOCAL)
    ).rejects.toThrow(`FamilySearch image fetch failed: 403 Forbidden. ${RESTRICTED_IMAGE_GUIDANCE}`);
  });

  it("keeps the ark guidance, not the film text, on a 404 for an ark URL", async () => {
    mockErrorResponse(404, "Not Found");

    const failure = await fetchFsImageBytes(ARK_URL_31, undefined, LOCAL).catch((e: Error) => e.message);

    expect(failure).toMatch(/may not be a valid document-image/);
    expect(failure).not.toMatch(/of film/);
  });

  it("uses the generic message on a 400 for a non-ark URL", async () => {
    mockErrorResponse(400, "Bad Request");

    await expect(
      fetchFsImageBytes(
        "https://familysearch.org/das/v2/dgs:004884748_02613/dist.jpg",
        undefined,
        LOCAL
      )
    ).rejects.toThrow(GENERIC_400);
  });

  it("uses the generic message on a 5xx (not 4xx) even for an ark URL", async () => {
    mockErrorResponse(500, "Internal Server Error");

    await expect(
      fetchFsImageBytes(ARK_URL_31, undefined, LOCAL)
    ).rejects.toThrow(
      /^FamilySearch image fetch failed: 500 Internal Server Error$/
    );
  });

  // Every ark failure in creszentia-haas-birth's committed runlog is a 403 on
  // a real, rights-restricted image — issue #2392 carved that cause out in the
  // same words. Telling the agent the ark may be invalid and to re-fetch it
  // from record_read sends it round the same loop. The bare status was read as
  // a sign-in failure instead (lucia-skora-parents, maria-stockburger-son), so
  // a 403 says it is restricted. Exact, so the ark guidance cannot leak in.
  it("says a 403 is a restricted image, not an invalid ark", async () => {
    mockErrorResponse(403, "Forbidden");

    await expect(
      fetchFsImageBytes(ARK_URL_31, undefined, LOCAL)
    ).rejects.toHaveProperty(
      "message",
      `FamilySearch image fetch failed: 403 Forbidden. ${RESTRICTED_IMAGE_GUIDANCE}`
    );
  });

  // FamilySearch's edge also answers 403 to a blocked or rate-limited request
  // (catalog-search.ts), so the text may not state the restriction as certain.
  it("hedges the restricted-image text and says when to retry", () => {
    expect(RESTRICTED_IMAGE_GUIDANCE).toMatch(/most likely restricted/);
    expect(RESTRICTED_IMAGE_GUIDANCE).toMatch(/other images in the same film open/);
    expect(RESTRICTED_IMAGE_GUIDANCE).toMatch(/try this one again later/);
    expect(RESTRICTED_IMAGE_GUIDANCE).not.toMatch(/Treat the image as access-restricted/);
  });

  // A run that met only restricted pages stopped at "probable" and never
  // looked past FamilySearch, though another site indexed the register
  // (comparison test #5113): the refusal names the tools that find one.
  it("points a restricted image at other sites' copies of the register", () => {
    expect(RESTRICTED_IMAGE_GUIDANCE).toMatch(/external_links_search for the place/);
    expect(RESTRICTED_IMAGE_GUIDANCE).toMatch(/build_external_search_url/);
  });

  // One refused census image must not read as "images are closed to you":
  // a run that took it that way never opened the parish register.
  // It claims nothing about the refused film itself: single images are
  // refused inside films whose other pages open.
  it("says a refusal says nothing about other films, which may still open", () => {
    expect(RESTRICTED_IMAGE_GUIDANCE).toMatch(/says nothing about other films/);
    expect(RESTRICTED_IMAGE_GUIDANCE).toMatch(/other films, such as a parish register, may still open/);
    expect(RESTRICTED_IMAGE_GUIDANCE).not.toMatch(/film only|whole film/);
  });

  it("gives a bearer 403 the restricted text, not the reconnect instruction", async () => {
    mockErrorResponse(403, "Forbidden");

    await expect(
      fetchFsImageBytes(ARK_URL_31, undefined, bearerPrincipal("tok"))
    ).rejects.toHaveProperty(
      "message",
      `FamilySearch image fetch failed: 403 Forbidden. ${RESTRICTED_IMAGE_GUIDANCE}`
    );
  });

  it("leaves no stray space on a 403 with an empty statusText", async () => {
    mockErrorResponse(403, "");

    await expect(
      fetchFsImageBytes(ARK_URL_31, undefined, LOCAL)
    ).rejects.toHaveProperty(
      "message",
      `FamilySearch image fetch failed: 403. ${RESTRICTED_IMAGE_GUIDANCE}`
    );
  });

  // A 401 on a fetch that sent a bearer is a rejected token, not a restricted
  // image: the committed corpus has 403 x46 and 401 x0 (#3905).
  it("tells the desktop user to log in on a 401", async () => {
    mockErrorResponse(401, "Unauthorized");

    await expect(
      fetchFsImageBytes(ARK_URL_31, undefined, LOCAL)
    ).rejects.toThrow(REJECTED_TOKEN_MESSAGE);
  });

  it("gives the hosted reconnect instruction on a bearer 401", async () => {
    mockErrorResponse(401, "Unauthorized");

    await expect(
      fetchFsImageBytes(ARK_URL_31, undefined, bearerPrincipal("tok"))
    ).rejects.toThrow(HOSTED_REAUTH_INSTRUCTION);
  });

  it("uses the generic message on a 429 for an ark URL", async () => {
    mockErrorResponse(429, "Too Many Requests");

    await expect(
      fetchFsImageBytes(ARK_URL_31, undefined, LOCAL)
    ).rejects.toThrow(
      /^FamilySearch image fetch failed: 429 Too Many Requests$/
    );
  });

  // The live 400 this whole guidance exists for carries an EMPTY statusText:
  // eval/runlogs/e2e/pedro-chaves-spouse records it as "FamilySearch image
  // fetch failed: 400 " with nothing after the code. Interpolating it blindly
  // and then appending a sentence produced "400 . The ark ...".
  it("renders no stray separator when statusText is empty (the live 400 shape)", async () => {
    mockErrorResponse(400, "");

    await expect(
      fetchFsImageBytes(ARK_URL_31, undefined, LOCAL)
    ).rejects.toThrow(/^FamilySearch image fetch failed: 400\. The ark /);
  });

  it("renders no stray separator on a generic empty-statusText failure", async () => {
    mockErrorResponse(503, "");

    await expect(
      fetchFsImageBytes("https://familysearch.org/das/v2/dgs:1_2/dist.jpg", undefined, LOCAL)
    ).rejects.toThrow(/^FamilySearch image fetch failed: 503$/);
  });

  // image_search takes an imageGroupNumber from volume_search and returns
  // image IDs — it has no way to return an ark, so an agent told to get one
  // there has nowhere to go.
  it("does not tell the agent an image ark comes from image_search", async () => {
    mockErrorResponse(400, "Bad Request");

    const err = await fetchFsImageBytes(ARK_URL_31, undefined, LOCAL).then(
      () => {
        throw new Error("expected the fetch to reject");
      },
      (e: unknown) => e as Error,
    );
    expect(err.message).not.toMatch(/ark comes from .*image_search/);
    expect(err.message).toMatch(/image_search returns image ids, not arks/);
    expect(err.message).toMatch(/imageGroupNumber from volume_search/);
  });

  // A waypoint ark into a multi-image film needs its i=/cc=/groupId= context;
  // without it FamilySearch may not resolve the document at all. Telling the
  // agent only to re-fetch the ark loops it through the same bare form.
  it("names the i=/cc=/groupId= remedy, not just the ark", async () => {
    mockErrorResponse(404, "Not Found");

    await expect(
      fetchFsImageBytes(ARK_URL_31, undefined, LOCAL)
    ).rejects.toThrow(/i=\/cc=\/groupId=/);
  });

  // A memory artifact reaches the fetcher with memoryShape FALSE whenever it
  // arrives through `ark` rather than `memoryArtifactUrl`: it fails
  // ARK_PATTERN, so arkToImageUrl resolves the 3:1: ark embedded in its path.
  // Keying the carve-out on the flag alone missed this arm entirely.
  it("uses the generic message for a memory artifact URL passed via ark", async () => {
    mockErrorResponse(404, "Not Found");

    await expect(
      fetchFsImageBytes(
        "https://sg30p0.familysearch.org/ark:/61903/3:1:175960782/v2/175960782/dist.jpg",
        undefined,
        LOCAL,
        false,
      )
    ).rejects.toThrow(/^FamilySearch image fetch failed: 404 Not Found$/);
  });

  // A memory artifact URL carries a 3:1: ark of its own — see
  // eval/fixtures/mcp/person-read-flynn-family.json (at the old-server tag), whose artifact_url is
  // https://sg30p0.familysearch.org/ark:/61903/3:1:175960782/v2/175960782/dist.jpg.
  // That ark comes from person_read and appears in neither record_read's
  // imageArk nor image_search, so the guidance would name two dead ends.
  it("uses the generic message for a memory artifact, ark in the URL or not", async () => {
    const artifact =
      "https://sg30p0.familysearch.org/ark:/61903/3:1:175960782/v2/175960782/dist.jpg";

    for (const [status, text, expected] of [
      [404, "Not Found", /^FamilySearch image fetch failed: 404 Not Found$/],
      [400, "Bad Request", GENERIC_400],
    ] as const) {
      mockErrorResponse(status, text);
      await expect(
        fetchFsImageBytes(artifact, undefined, LOCAL, true)
      ).rejects.toThrow(expected);
    }
  });
});

// ─── No reauth anchor in a not-a-sign-in-problem message ──────────────────

// A tool result that reads as a sign-in failure sends the agent to log in again.
// A restricted image or a hosted login answer that matched would repeat the
// misdiagnosis these texts exist to stop. REAUTH_HITS names the anchors that
// read as one: the login instructions, "unauthorized" and a bare 401.
describe("restricted and login texts carry no reauth anchor", () => {
  const REAUTH_HITS_SOURCE = String.raw`Call the login tool|Reconnect FamilySearch|unauthori[sz]ed|\b401\b`;
  const REAUTH_HITS = new RegExp(REAUTH_HITS_SOURCE, "i");

  it.each([
    ["restricted image", RESTRICTED_IMAGE_GUIDANCE],
    ["restricted memory", RESTRICTED_MEMORY_GUIDANCE],
    ["hosted login", HOSTED_LOGIN_UNAVAILABLE],
    ["memory lookup", MEMORY_LOOKUP_FAILED_GUIDANCE],
  ])("the %s text matches no reauth anchor", (_name, text) => {
    expect(text).not.toMatch(REAUTH_HITS);
  });
});

describe("fetchFsImageBytes — parallel range download", () => {
  const RESOLVER = "https://www.familysearch.org/ark:/61903/3:1:AAAA-BBBB-CCC";
  const STORAGE = "https://storage.example.com/signed/dist.jpg?signature=abc";

  function fileOf(size: number): Uint8Array {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) % 251;
    return bytes;
  }

  function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    return Buffer.from(a).equals(Buffer.from(b));
  }

  function headersOf(init: RequestInit | undefined): Headers {
    return new Headers(init?.headers as HeadersInit);
  }

  /** A server that honours Range: the resolver redirects (response.url) to
   *  the storage link, which serves the byte ranges asked for. */
  function rangedServer(
    file: Uint8Array,
    opts: { failOnce?: Set<number>; shortAlways?: number; dropTimes?: Map<number, number> } = {}
  ) {
    let inFlight = 0;
    let maxInFlight = 0;
    const failed = new Set<number>();
    const dropped = new Map<number, number>();
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      const range = /bytes=(\d+)-(\d+)/.exec(headersOf(init).get("Range") ?? "");
      if (!range) throw new Error("test server: every request should carry a Range");
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]), file.length - 1);
      // A dropped connection, as Node's fetch reports it.
      if ((dropped.get(start) ?? 0) < (opts.dropTimes?.get(start) ?? 0)) {
        dropped.set(start, (dropped.get(start) ?? 0) + 1);
        throw new TypeError("fetch failed");
      }
      if (opts.failOnce?.has(start) && !failed.has(start)) {
        failed.add(start);
        return { ok: false, status: 500, statusText: "Server Error", url: STORAGE, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
      }
      let body = file.slice(start, end + 1);
      if (opts.shortAlways === start) body = body.slice(1);
      return {
        ok: true,
        status: 206,
        statusText: "Partial Content",
        url: STORAGE,
        headers: new Headers({ "content-type": "image/jpeg", "content-range": `bytes ${start}-${end}/${file.length}` }),
        arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
      };
    });
    return { maxInFlight: () => maxInFlight };
  }

  it("asks for the first part, then fetches the rest in parallel parts from the redirected link", async () => {
    const file = fileOf(3 * 1024 * 1024 + 12345);
    const server = rangedServer(file);

    const result = await fetchFsImageBytes(RESOLVER, undefined, LOCAL);

    expect(sameBytes(result.bytes, file)).toBe(true);
    expect(result.sizeBytes).toBe(file.length);
    expect(result.contentType).toBe("image/jpeg");
    expect(mockFetch).toHaveBeenCalledTimes(1 + IMAGE_PARALLEL_PARTS);
    expect(mockFetch.mock.calls[0][0]).toBe(RESOLVER);
    expect(headersOf(mockFetch.mock.calls[0][1]).get("Range")).toBe(`bytes=0-${IMAGE_FIRST_PART_BYTES - 1}`);
    expect(headersOf(mockFetch.mock.calls[0][1]).get("Authorization")).toBe("Bearer test-token");
    for (const call of mockFetch.mock.calls.slice(1)) {
      expect(call[0]).toBe(STORAGE);
      // The signed storage link gets no FamilySearch credential.
      expect(headersOf(call[1]).get("Authorization")).toBeNull();
    }
    expect(server.maxInFlight()).toBeLessThanOrEqual(IMAGE_PARALLEL_PARTS);
  });

  it("reads a file no bigger than the first part in one request", async () => {
    const file = fileOf(1000);
    rangedServer(file);

    const result = await fetchFsImageBytes(RESOLVER, undefined, LOCAL);

    expect(sameBytes(result.bytes, file)).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the whole file when the server ignores Range and answers 200", async () => {
    const file = fileOf(2 * 1024 * 1024);
    mockImageResponse(file);

    const result = await fetchFsImageBytes(RESOLVER, undefined, LOCAL);

    expect(sameBytes(result.bytes, file)).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("retries a part that fails once", async () => {
    const file = fileOf(2 * 1024 * 1024);
    const second = planImageParts(IMAGE_FIRST_PART_BYTES, file.length)[1][0];
    rangedServer(file, { failOnce: new Set([second]) });

    const result = await fetchFsImageBytes(RESOLVER, undefined, LOCAL);

    expect(sameBytes(result.bytes, file)).toBe(true);
    const asked = mockFetch.mock.calls.filter((c) => headersOf(c[1]).get("Range")?.startsWith(`bytes=${second}-`));
    expect(asked).toHaveLength(2);
  });

  it("fails, naming the bytes, when a part keeps coming back the wrong length", async () => {
    const file = fileOf(2 * 1024 * 1024);
    const first = planImageParts(IMAGE_FIRST_PART_BYTES, file.length)[0];
    rangedServer(file, { shortAlways: first[0] });

    await expect(fetchFsImageBytes(RESOLVER, undefined, LOCAL, false, { retryPauseMs: 1 })).rejects.toThrow(
      new RegExp(`bytes ${first[0]} to ${first[1]} of the image could not be read`)
    );
    const asked = mockFetch.mock.calls.filter((c) => headersOf(c[1]).get("Range")?.startsWith(`bytes=${first[0]}-`));
    expect(asked).toHaveLength(IMAGE_PART_ATTEMPTS);
  });

  // A 1910 census page failed on two dropped connections in a row with most of
  // the budget left, and read fine when repeated (2026-12-11).
  it("reads a part whose connection drops three times, pausing longer before each retry", async () => {
    const file = fileOf(2 * 1024 * 1024);
    const second = planImageParts(IMAGE_FIRST_PART_BYTES, file.length)[1][0];
    rangedServer(file, { dropTimes: new Map([[second, IMAGE_PART_ATTEMPTS - 1]]) });

    const started = Date.now();
    const result = await fetchFsImageBytes(RESOLVER, undefined, LOCAL, false, { retryPauseMs: 40 });

    expect(sameBytes(result.bytes, file)).toBe(true);
    const asked = mockFetch.mock.calls.filter((c) => headersOf(c[1]).get("Range")?.startsWith(`bytes=${second}-`));
    expect(asked).toHaveLength(IMAGE_PART_ATTEMPTS);
    // 40 + 80 + 160 ms of pauses.
    expect(Date.now() - started).toBeGreaterThanOrEqual(270);
  });

  it("fails the part, not as out of time, when the next pause would pass the deadline", async () => {
    const file = fileOf(2 * 1024 * 1024);
    const second = planImageParts(IMAGE_FIRST_PART_BYTES, file.length)[1];
    rangedServer(file, { dropTimes: new Map([[second[0], IMAGE_PART_ATTEMPTS]]) });

    await expect(
      fetchFsImageBytes(RESOLVER, undefined, LOCAL, false, { timeoutMs: 1_000, retryPauseMs: 5_000 })
    ).rejects.toThrow(`bytes ${second[0]} to ${second[1]} of the image could not be read (fetch failed)`);
    const asked = mockFetch.mock.calls.filter((c) => headersOf(c[1]).get("Range")?.startsWith(`bytes=${second[0]}-`));
    expect(asked).toHaveLength(1);
  });

  it("names the image and what arrived when the time budget runs out", async () => {
    const file = fileOf(2 * 1024 * 1024);
    mockFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
      const range = /bytes=(\d+)-(\d+)/.exec(headersOf(init).get("Range") ?? "")!;
      if (range[1] !== "0") {
        // A part that never finishes: it ends only when its timeout aborts it.
        return new Promise((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        });
      }
      const end = Number(range[2]);
      const body = file.slice(0, end + 1);
      return {
        ok: true,
        status: 206,
        statusText: "Partial Content",
        url: STORAGE,
        headers: new Headers({ "content-type": "image/jpeg", "content-range": `bytes 0-${end}/${file.length}` }),
        arrayBuffer: async () => body.buffer,
      };
    });

    await expect(fetchFsImageBytes(RESOLVER, undefined, LOCAL, false, { timeoutMs: 200 })).rejects.toThrow(
      `Reading the FamilySearch image ark:/61903/3:1:AAAA-BBBB-CCC ran out of time after 0 s: ` +
        `FamilySearch's image storage sent it too slowly. ${IMAGE_FIRST_PART_BYTES} of its ${file.length} bytes had arrived.`
    );
  });

  it("says no part arrived when the first request runs out of time", async () => {
    mockFetch.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        })
    );

    await expect(fetchFsImageBytes(RESOLVER, undefined, LOCAL, false, { timeoutMs: 100 })).rejects.toThrow(
      /ark:\/61903\/3:1:AAAA-BBBB-CCC ran out of time.*No part of it had arrived/
    );
  });
});

describe("planImageParts", () => {
  it("splits a large remainder into IMAGE_PARALLEL_PARTS contiguous parts", () => {
    const parts = planImageParts(IMAGE_FIRST_PART_BYTES, 5_000_000);
    expect(parts).toHaveLength(IMAGE_PARALLEL_PARTS);
    expect(parts[0][0]).toBe(IMAGE_FIRST_PART_BYTES);
    expect(parts.at(-1)![1]).toBe(4_999_999);
    for (let i = 1; i < parts.length; i++) expect(parts[i][0]).toBe(parts[i - 1][1] + 1);
  });

  it("uses fewer parts than that for a small remainder, never smaller than IMAGE_MIN_PART_BYTES but the last", () => {
    const parts = planImageParts(0, IMAGE_MIN_PART_BYTES * 2 + 10);
    expect(parts).toHaveLength(2);
    expect(parts[0][1] - parts[0][0] + 1).toBeGreaterThanOrEqual(IMAGE_MIN_PART_BYTES);
    expect(planImageParts(0, 100)).toEqual([[0, 99]]);
    expect(planImageParts(100, 100)).toEqual([]);
  });
});

// ─── lookUpImageId: which URLs are asked (#5219) ───────────────────────────
//
// The lookup sends the user's FamilySearch token, so it asks one kind of URL
// only: a document-image ARK's resolver URL on familysearch.org. image_read
// reaches it with nothing else; these pin the rule itself.
describe("lookUpImageId — only an ARK's resolver URL is asked", () => {
  const STORED = "https://storage.example.test/das/TH-1-2-3-4/dist.jpg";

  function mockNode() {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
      json: async () => ({ name: "004995614_02061", apid: "TH-1-2-3-4", childCount: 0 }),
      text: async () => "",
    });
  }

  it.each([
    ["with www", "https://www.familysearch.org/ark:/61903/3:1:33S7-9R5N-9TMG"],
    ["without www", "https://familysearch.org/ark:/61903/3:1:33S7-9R5N-9TMG"],
    ["a 3:2: ARK", "https://www.familysearch.org/ark:/61903/3:2:77TV-NWX2"],
    ["carrying a page query", "https://www.familysearch.org/ark:/61903/3:1:33S7-9R5N-9TMG?i=5&cc=1951777"],
  ])("asks an ARK's resolver URL %s", async (_label, url) => {
    mockNode();

    expect(await lookUpImageId(url, STORED, LOCAL)).toBe("004995614_02061");
    expect(mockFetch.mock.calls[0][0]).toBe(url);
  });

  it.each([
    ["an ARK path on another host", "https://example.test/ark:/61903/3:1:33S7-9R5N-9TMG"],
    ["an ARK path on a familysearch.org look-alike", "https://www.familysearch.org.example.test/ark:/61903/3:1:33S7-9R5N-9TMG"],
    ["a film viewer page", "https://www.familysearch.org/search/film/004995614?i=2060"],
    ["a record ARK", "https://www.familysearch.org/ark:/61903/1:1:QVMV-ZJ92"],
    ["an ARK with more path after it", "https://www.familysearch.org/ark:/61903/3:1:33S7-9R5N-9TMG/extra"],
    ["a dgs: URL", "https://familysearch.org/das/v2/dgs:004995614_02061/dist.jpg"],
    ["text that is not a URL", "ark:/61903/3:1:33S7-9R5N-9TMG"],
  ])("never asks %s", async (_label, url) => {
    mockNode();

    expect(await lookUpImageId(url, STORED, LOCAL)).toBeUndefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("never asks when the bytes' final URL is unknown", async () => {
    mockNode();

    expect(
      await lookUpImageId("https://www.familysearch.org/ark:/61903/3:1:33S7-9R5N-9TMG", undefined, LOCAL)
    ).toBeUndefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
