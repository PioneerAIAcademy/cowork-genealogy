import { LOCAL, connectorPrincipal } from "../../src/auth/principal.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { constants, deflateRawSync, deflateSync } from "node:zlib";
import jpeg from "jpeg-js";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

// The film-listing lookup has its own tests (tests/utils/film-image-ark.test.ts);
// here it answers nothing unless a test says otherwise, so the fetch queue
// below holds only the image's own requests.
vi.mock("../../src/utils/film-image-ark.js", () => ({
  lookUpFilmImageArk: vi.fn(),
}));

import { imageReadTool, IMAGE_ARK_WAIT_MS, type ImageReadInput } from "../../src/tools/image-read.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { lookUpFilmImageArk } from "../../src/utils/film-image-ark.js";
import { BROWSER_USER_AGENT, TOOL_RESULT_CHAR_BUDGET } from "../../src/constants.js";
import { MAX_INLINE_IMAGE_BYTES, fitToLimits } from "../../src/utils/image-fit.js";
import { DECODE_BUDGET, decodedBytes } from "../../src/utils/pdf-decode.js";
import { NAME_BUDGET, pageTrimmer } from "../../src/utils/pdf-trim.js";
import { PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream, type PDFNumber, type PDFRef } from "pdf-lib";

const mockedGetValidToken = vi.mocked(getValidToken);
const mockedLookUpFilmImageArk = vi.mocked(lookUpFilmImageArk);
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

/** A real w×h JPEG: light grey with a dark square in its top-left quarter. */
function jpegOf(w: number, h: number, quality = 90): Uint8Array {
  const data = Buffer.alloc(w * h * 4, 200);
  for (let y = 0; y < h / 2; y++) for (let x = 0; x < w / 2; x++) data.fill(20, (y * w + x) * 4, (y * w + x) * 4 + 3);
  return new Uint8Array(jpeg.encode({ data, width: w, height: h }, quality).data);
}
const SMALL = jpegOf(4, 4);

function mockImageResponse(bytes?: Uint8Array, contentType = "image/jpeg") {
  const pixel = bytes ?? SMALL;
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    statusText: "OK",
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "content-type" ? contentType : null,
    },
    arrayBuffer: async () => pixel.buffer.slice(pixel.byteOffset, pixel.byteOffset + pixel.byteLength),
  });
}

type Content = Awaited<ReturnType<typeof imageReadTool>>;
const meta = (c: Content) => JSON.parse((c.find((x) => x.type === "text") as { text: string }).text);
const imageOf = (c: Content) => c.find((x) => x.type === "image") as { data: string; mimeType: string };

beforeEach(() => {
  mockFetch.mockReset();
  mockedGetValidToken.mockReset();
  mockedGetValidToken.mockResolvedValue("test-token");
  mockedLookUpFilmImageArk.mockReset();
  mockedLookUpFilmImageArk.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("imageReadTool — imageId input", () => {
  it("builds the DGS URL from imageId and fetches it", async () => {
    mockImageResponse();

    const result = await imageReadTool({ imageId: "004884748_02613" }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://familysearch.org/das/v2/dgs:004884748_02613/dist.jpg"
    );
    expect(meta(result).url).toBe(
      "https://familysearch.org/das/v2/dgs:004884748_02613/dist.jpg"
    );
    expect(meta(result).viewerUrl).toBe(
      "https://www.familysearch.org/search/film/004884748?i=2612"
    );
    expect(meta(result).mimeType).toBe("image/jpeg");
  });

  it("returns the page's image ARK and an ARK viewer link when the film listing names it", async () => {
    mockImageResponse();
    mockedLookUpFilmImageArk.mockResolvedValueOnce("ark:/61903/3:1:ABCD-EFGH-JKLM");

    const result = await imageReadTool({ imageId: "000000001_00042" }, LOCAL);

    expect(mockedLookUpFilmImageArk).toHaveBeenCalledWith("000000001_00042", LOCAL);
    expect(meta(result).imageArk).toBe("ark:/61903/3:1:ABCD-EFGH-JKLM");
    expect(meta(result).viewerUrl).toBe("https://www.familysearch.org/ark:/61903/3:1:ABCD-EFGH-JKLM");
    expect(meta(result).imageId).toBe("000000001_00042");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the film viewer link and no imageArk when the lookup finds none", async () => {
    mockImageResponse();

    const result = await imageReadTool({ imageId: "000000001_00042" }, LOCAL);

    expect(meta(result)).not.toHaveProperty("imageArk");
    expect(meta(result).viewerUrl).toBe("https://www.familysearch.org/search/film/000000001?i=41");
  });

  it("waits at most IMAGE_ARK_WAIT_MS for a slow lookup, then answers without imageArk", async () => {
    mockImageResponse();
    mockedLookUpFilmImageArk.mockReturnValueOnce(new Promise<string | undefined>(() => {}));

    const started = Date.now();
    const result = await imageReadTool({ imageId: "000000001_00042" }, LOCAL);
    const took = Date.now() - started;

    expect(meta(result)).not.toHaveProperty("imageArk");
    expect(meta(result).viewerUrl).toBe("https://www.familysearch.org/search/film/000000001?i=41");
    expect(took).toBeGreaterThanOrEqual(IMAGE_ARK_WAIT_MS - 50);
    expect(took).toBeLessThan(IMAGE_ARK_WAIT_MS + 2_000);
  });

  it("does not look up a film listing for an ark", async () => {
    mockImageResponse();

    const result = await imageReadTool(
      { ark: "https://familysearch.org/das/v2/dgs:000000001_00042/dist.jpg" },
      LOCAL,
    );

    expect(mockedLookUpFilmImageArk).not.toHaveBeenCalled();
    expect(meta(result)).not.toHaveProperty("imageArk");
  });

  it("sends the shared BROWSER_USER_AGENT header", async () => {
    mockImageResponse();

    await imageReadTool({ imageId: "004884748_02613" }, LOCAL);

    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers as HeadersInit);
    expect(headers.get("User-Agent")).toBe(BROWSER_USER_AGENT);
  });

  it("given a stale projectPath, returns no imageRef (#4961)", async () => {
    mockImageResponse();
    const result = await imageReadTool({ imageId: "004884748_02613", ...({ projectPath: "/tmp/old-project" } as object) }, LOCAL);
    expect(meta(result)).not.toHaveProperty("imageRef");
  });

  it.each([
    ["abc", "non-numeric"],
    ["123", "missing underscore"],
    ["123_", "missing second number"],
    ["_456", "missing first number"],
    ["123_456_789", "extra segment"],
    [
      "https://familysearch.org/das/v2/dgs:004884748_02613/dist.jpg",
      "a full URL",
    ],
    [
      "https://sg30p0.familysearch.org/service/records/storage/deepzoomcloud/dz/v1/abc/$dist",
      "an ARK URL",
    ],
  ])("rejects %j (%s) without fetching", async (imageId) => {
    await expect(imageReadTool({ imageId }, LOCAL)).rejects.toThrow(
      /Unrecognized.*imageId/i
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("imageReadTool — ark input", () => {
  it("fetches an ARK URL (ending in /$dist) directly", async () => {
    mockImageResponse();
    const ark =
      "https://sg30p0.familysearch.org/service/records/storage/deepzoomcloud/dz/v1/3:1:3Q9M-CSNL-S98H-M/$dist";

    const result = await imageReadTool({ ark }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(ark);
    expect(meta(result).url).toBe(ark);
    expect(meta(result).viewerUrl).toBeUndefined();
  });

  it("fetches a DGS distribution URL directly", async () => {
    mockImageResponse();
    const url = "https://familysearch.org/das/v2/dgs:004884748_02613/dist.jpg";

    await imageReadTool({ ark: url }, LOCAL);

    const [fetchedUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(fetchedUrl).toBe(url);
  });

  it("expands a canonical document-image ARK (3:1:) to a resolver URL", async () => {
    mockImageResponse();

    const result = await imageReadTool({ ark: "ark:/61903/3:1:3Q9M-CSNL-S98H-M" }, LOCAL);

    const [fetchedUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(fetchedUrl).toBe(
      "https://familysearch.org/ark:/61903/3:1:3Q9M-CSNL-S98H-M"
    );
    expect(meta(result).viewerUrl).toBe(
      "https://www.familysearch.org/ark:/61903/3:1:3Q9M-CSNL-S98H-M"
    );
  });

  it("rejects a record ARK (1:2:, e.g. record_search's recordArk) without fetching", async () => {
    // Verified live (2026-07-07): a 1:2: ARK's resolver returns an HTML
    // shell, not the image, so this shape is deliberately unsupported —
    // only 3:1:/3:2: document-image ARKs resolve to bytes.
    await expect(
      imageReadTool({ ark: "ark:/61903/1:2:HSJG-CLNF" }, LOCAL)
    ).rejects.toThrow(/Unrecognized ark/i);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("expands a bare n:n:id ARK to a resolver URL", async () => {
    mockImageResponse();

    await imageReadTool({ ark: "3:2:3Q9M-CSNL-S98H-M" }, LOCAL);

    const [fetchedUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(fetchedUrl).toBe(
      "https://familysearch.org/ark:/61903/3:2:3Q9M-CSNL-S98H-M"
    );
  });

  // www.familysearch.org answers an image ARK with an HTML bot check in place
  // of the image (2026-12-12); familysearch.org serves the image.
  it("fetches a www resolver URL from familysearch.org", async () => {
    mockImageResponse();
    const url = "https://www.familysearch.org/ark:/61903/3:1:3Q9M-CSNL-S98H-M";

    await imageReadTool({ ark: url }, LOCAL);

    const [fetchedUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(fetchedUrl).toBe("https://familysearch.org/ark:/61903/3:1:3Q9M-CSNL-S98H-M");
  });

  it("forwards i/cc/groupId from a full page URL, and recovers via the fallback when that URL isn't an image", async () => {
    // Wiring test: the URL-computation logic itself (forwarding params,
    // dropping irrelevant ones, offering a fallback) is covered directly
    // against resolveFsImageInput in tests/utils/fs-image-fetch.test.ts.
    // This confirms imageReadTool actually threads url + fallbackUrl through
    // to fetchFsImageBytes end to end — the regression from unconditionally
    // forwarding i=/cc=/groupId= (#1203 review) was exactly a wiring gap: a
    // non-image response with no fallback attempted.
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
    mockImageResponse();
    const url =
      "https://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X?lang=en&i=999&cc=1858355&groupId=1858355";

    const result = await imageReadTool({ ark: url }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][0]).toBe(
      "https://familysearch.org/ark:/61903/3:1:9392-9ZVZ-X?i=999&cc=1858355&groupId=1858355"
    );
    expect(mockFetch.mock.calls[1][0]).toBe(
      "https://familysearch.org/ark:/61903/3:1:9392-9ZVZ-X"
    );
    expect(meta(result).mimeType).toBe("image/jpeg");
    // metadata.url reports the URL that actually worked, not the failed primary.
    expect(meta(result).url).toBe(
      "https://familysearch.org/ark:/61903/3:1:9392-9ZVZ-X"
    );
  });

  it("rejects an unrecognized ark value without fetching", async () => {
    await expect(imageReadTool({ ark: "not-an-ark" }, LOCAL)).rejects.toThrow(
      /Unrecognized ark/i
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects a persona-shaped unprefixed id without fetching", async () => {
    await expect(imageReadTool({ ark: "QPRC-WPBZ" }, LOCAL)).rejects.toThrow(
      /exactly as the user gave it/
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("fetches an unprefixed XXXX-XXXX-XXXX-X id as 3:1:", async () => {
    mockImageResponse();

    await imageReadTool({ ark: "3QS7-89Q6-89S6-Y" }, LOCAL);

    const [fetchedUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(fetchedUrl).toBe("https://familysearch.org/ark:/61903/3:1:3QS7-89Q6-89S6-Y");
  });

  it("surfaces a non-image resolver response as an error rather than misinterpreting it", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "text/html" : null) },
      arrayBuffer: async () => new ArrayBuffer(0),
    });

    await expect(
      imageReadTool({ ark: "ark:/61903/3:1:3Q9M-CSNL-S98H-M" }, LOCAL)
    ).rejects.toThrow(/Expected an image response/i);
  });
});

describe("imageReadTool — input validation", () => {
  it("rejects when both imageId and ark are provided", async () => {
    await expect(
      imageReadTool({ imageId: "004884748_02613", ark: "ark:/61903/1:2:HSJG-CLNF" }, LOCAL)
    ).rejects.toThrow(/exactly one of imageId, ark, or memoryArtifactUrl\./i);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects when neither imageId nor ark is provided", async () => {
    await expect(imageReadTool({}, LOCAL)).rejects.toThrow(
      /requires one of imageId, ark, or memoryArtifactUrl\. Received no keys\./i
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("names the keys it received when none of them is an image input", async () => {
    await expect(
      imageReadTool({ imageUrl: "https://x.example/a.jpg", projectPath: "/p" } as unknown as ImageReadInput, LOCAL)
    ).rejects.toThrow(/requires one of imageId, ark, or memoryArtifactUrl\. Received keys: imageUrl, projectPath\./);
    // A call with no arguments at all arrives as undefined.
    await expect(imageReadTool(undefined as unknown as ImageReadInput, LOCAL)).rejects.toThrow(
      /Received no keys\./
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("imageReadTool — imageArk and query strings", () => {
  const ARK = "ark:/61903/3:1:3Q9M-CSNL-S98H-M";

  it("reads imageArk (record_read's field) as ark", async () => {
    mockImageResponse();

    const result = await imageReadTool({ imageArk: ARK }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe(`https://familysearch.org/${ARK}`);
    expect(meta(result).viewerUrl).toBe(`https://www.familysearch.org/${ARK}`);
  });

  it("reads record_read's imageArk with its ?cc= exactly as the same value under ark", async () => {
    mockImageResponse();
    await imageReadTool({ imageArk: "ark:/61903/3:1:3Q9M-C9PT-V9Q2-2?cc=2363041" }, LOCAL);
    mockImageResponse();
    await imageReadTool({ ark: "ark:/61903/3:1:3Q9M-C9PT-V9Q2-2?cc=2363041" }, LOCAL);

    expect(mockFetch.mock.calls[0][0]).toBe(
      "https://familysearch.org/ark:/61903/3:1:3Q9M-C9PT-V9Q2-2?cc=2363041"
    );
    expect(mockFetch.mock.calls[1][0]).toBe(mockFetch.mock.calls[0][0]);
  });

  it("keeps an explicit ark when imageArk names the same image", async () => {
    mockImageResponse();
    await imageReadTool({ ark: ARK, imageArk: `https://www.familysearch.org/${ARK}` }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("reads the page imageArk's i= selects when ark is the same ARK bare", async () => {
    mockImageResponse();
    await imageReadTool({ ark: ARK, imageArk: `${ARK}?i=4` }, LOCAL);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe(`https://familysearch.org/${ARK}?i=4`);
  });

  it("refuses an ark that is not a string rather than reading imageArk in its place", async () => {
    await expect(
      imageReadTool({ ark: 123, imageArk: ARK } as unknown as ImageReadInput, LOCAL)
    ).rejects.toThrow(/image_read was given an ark that is not a string \(a number\)/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses ark and imageArk that name different images, without fetching", async () => {
    await expect(
      imageReadTool({ ark: ARK, imageArk: "ark:/61903/3:1:3Q9M-C9PT-V9Q2-2" }, LOCAL)
    ).rejects.toThrow(/both ark .* and imageArk .*, which do not name the same image/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a DGS distribution URL",
      "https://familysearch.org/das/v2/dgs:004884748_02613/dist.jpg?cc=2363041",
      "https://familysearch.org/das/v2/dgs:004884748_02613/dist.jpg",
    ],
    [
      "a DeepZoomCloud distribution URL",
      "https://sg30p0.familysearch.org/service/records/storage/deepzoomcloud/dz/v1/3:1:3Q9M-CSNL-S98H-M/$dist?cc=2363041",
      "https://sg30p0.familysearch.org/service/records/storage/deepzoomcloud/dz/v1/3:1:3Q9M-CSNL-S98H-M/$dist",
    ],
  ])("strips the query string from %s", async (_label, ark, fetched) => {
    mockImageResponse();
    await imageReadTool({ ark }, LOCAL);
    expect(mockFetch.mock.calls[0][0]).toBe(fetched);
  });

  it.each([
    ["a bare 3:1: id", "3:1:3Q9M-CSNL-S98H-M?cc=2363041", `https://familysearch.org/${ARK}?cc=2363041`],
    [
      "an unprefixed id",
      "3QS7-89Q6-89S6-Y?cc=2363041",
      "https://familysearch.org/ark:/61903/3:1:3QS7-89Q6-89S6-Y?cc=2363041",
    ],
  ])("reads %s carrying a query string", async (_label, ark, fetched) => {
    mockImageResponse();
    await imageReadTool({ ark }, LOCAL);
    expect(mockFetch.mock.calls[0][0]).toBe(fetched);
  });
});

describe("imageReadTool — memoryArtifactUrl input", () => {
  // `ImageReadInput extends FsImageInput`, so `memoryArtifactUrl` is accepted
  // here and `resolveFsImageInput` returns `memoryShape: true` for it. The tool
  // destructured only {url, label, fallbackUrl} and called fetchFsImageBytes
  // with three arguments, so the flag fell back to its `= false` default: the
  // FamilySearch bearer went to a URL that needs no credential. The schema has
  // no `additionalProperties: false` and index.ts casts without validating, so
  // this call shape is reachable in production.
  const ART = "https://sg30p0.familysearch.org/ark:/61903/dist.jpg?ctx=1";

  it("sends NO Authorization header, and never asks for a token", async () => {
    mockImageResponse();
    await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    const headers = new Headers(mockFetch.mock.calls[0][1]?.headers as HeadersInit);
    expect(headers.get("Authorization")).toBeNull();
  });

  it("omits viewerUrl for memory artifact input (issue #2854)", async () => {
    mockImageResponse();
    const result = await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    expect(meta(result).viewerUrl).toBeUndefined();
  });

  it("still sends the bearer for an ordinary imageId, so the flag is not stuck on", async () => {
    // The other direction: a fix that simply stopped sending the token would
    // pass the test above and break every non-memory read.
    mockImageResponse();
    await imageReadTool({ imageId: "004884748_02613" }, LOCAL);
    expect(mockedGetValidToken).toHaveBeenCalled();
    const headers = new Headers(mockFetch.mock.calls[0][1]?.headers as HeadersInit);
    expect(headers.get("Authorization")).toBe("Bearer test-token");
  });

  it("refuses an artifact URL on any other host", async () => {
    await expect(
      imageReadTool({ memoryArtifactUrl: "https://evil.example.com/a/dist.jpg" }, LOCAL),
    ).rejects.toThrow(/Unrecognized memoryArtifactUrl/);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("imageReadTool — shrinking and cropping", () => {
  it("returns an image that already fits as fetched, with its pixel size", async () => {
    mockImageResponse();
    const result = await imageReadTool({ imageId: "004884748_02613" }, LOCAL);
    expect(Buffer.from(imageOf(result).data, "base64")).toEqual(Buffer.from(SMALL));
    expect(meta(result)).toMatchObject({ pageWidth: 4, pageHeight: 4, width: 4, height: 4, sizeBytes: SMALL.length });
    expect(meta(result).region).toEqual({ left: 0, top: 0, right: 1, bottom: 1 });
  });

  it("shrinks a page past the model's limits to fit both", async () => {
    mockImageResponse(jpegOf(3000, 3200, 50));
    const m = meta(await imageReadTool({ imageId: "004884748_02613" }, LOCAL));
    expect(m).toMatchObject({ pageWidth: 3000, pageHeight: 3200, mimeType: "image/jpeg" });
    expect(Math.max(m.width, m.height)).toBeLessThanOrEqual(2576);
    expect(Math.ceil(m.width / 28) * Math.ceil(m.height / 28)).toBeLessThanOrEqual(4784);
  });

  it("returns the crop asked for, widened, and says which part of the page it covers", async () => {
    // The page is dark in its top-left quarter: a crop around the centre is dark top-left, light bottom-right.
    mockImageResponse(jpegOf(1000, 1000));
    const result = await imageReadTool(
      { imageId: "004884748_02613", crop: { left: 0.4, top: 0.4, right: 0.6, bottom: 0.6 } },
      LOCAL,
    );
    const m = meta(result);
    for (const [side, want] of Object.entries({ left: 0.39, top: 0.39, right: 0.61, bottom: 0.61 })) {
      expect(m.region[side]).toBeCloseTo(want, 2);
    }
    expect(m.width).toBeGreaterThanOrEqual(220);
    const px = jpeg.decode(Buffer.from(imageOf(result).data, "base64"), { useTArray: true });
    const at = (x: number, y: number) => px.data[(y * px.width + x) * 4];
    expect(at(20, 20)).toBeLessThan(60);
    expect(at(px.width - 20, px.height - 20)).toBeGreaterThan(160);
    expect(at(px.width - 20, 20)).toBeGreaterThan(160);
    expect(at(20, px.height - 20)).toBeGreaterThan(160);
  });

  it.each([
    [{ left: 0.5, top: 0, right: 0.4, bottom: 1 }, "left past right"],
    [{ left: 0, top: 0, right: 1.5, bottom: 1 }, "past the page"],
    [{ left: 0, top: 0, right: 1 }, "a side missing"],
    [{ left: "0", top: 0, right: 1, bottom: 1 }, "a side as text"],
  ] as Array<[unknown, string]>)("refuses the crop %j (%s) without fetching", async (crop) => {
    await expect(
      imageReadTool({ imageId: "004884748_02613", crop: crop as never }, LOCAL),
    ).rejects.toThrow(/crop needs left, top, right and bottom/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses an image it cannot read, naming the image", async () => {
    mockImageResponse(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    await expect(imageReadTool({ imageId: "004884748_02613" }, LOCAL)).rejects.toThrow(
      /could not be read/,
    );
  });

  it("is served to a connector caller", async () => {
    mockImageResponse();
    const principal = connectorPrincipal({ accessToken: "tok", userId: "user-a" });
    const result = await imageReadTool({ imageId: "004884748_02613" }, principal);
    expect(imageOf(result).mimeType).toBe("image/jpeg");
  });
});

describe("imageReadTool — a PDF Memory", () => {
  const ART = "https://sg30p0.familysearch.org/service/records/storage/a/dist.pdf";
  const PDF = new TextEncoder().encode("%PDF-1.4 tiny");

  it("comes back as the PDF, as an embedded resource", async () => {
    mockImageResponse(PDF, "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    const res = result.find((x) => x.type === "resource") as { resource: { mimeType: string; blob: string; uri: string } };
    expect(res.resource.mimeType).toBe("application/pdf");
    expect(Buffer.from(res.resource.blob, "base64").toString()).toBe("%PDF-1.4 tiny");
    expect(meta(result)).toMatchObject({ mimeType: "application/pdf", sizeBytes: PDF.length });
  });

  it("refuses a crop of a PDF", async () => {
    mockImageResponse(PDF, "application/pdf");
    await expect(
      imageReadTool({ memoryArtifactUrl: ART, crop: { left: 0, top: 0, right: 0.5, bottom: 0.5 } }, LOCAL),
    ).rejects.toThrow(/PDF, which cannot be cropped/);
  });
});

describe("imageReadTool — a text Memory", () => {
  const ART = "https://sg30p0.familysearch.org/service/records/storage/a/dist.txt";
  const STORY = "Amend Newspaper Clippings\n\nThe Salina Daily Union 27 Nov. 1922 – James H. Amend passed away";

  it("comes back as its text, then the metadata", async () => {
    mockImageResponse(new TextEncoder().encode(STORY), "text/plain");
    const result = await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ type: "text", text: STORY });
    expect(result.some((x) => x.type === "image" || x.type === "resource")).toBe(false);
    expect(JSON.parse((result[1] as { text: string }).text)).toEqual({
      url: ART,
      mimeType: "text/plain",
      sizeBytes: new TextEncoder().encode(STORY).length,
    });
  });

  it("refuses a crop of a text Memory", async () => {
    mockImageResponse(new TextEncoder().encode(STORY), "text/plain");
    await expect(
      imageReadTool({ memoryArtifactUrl: ART, crop: { left: 0, top: 0, right: 0.5, bottom: 0.5 } }, LOCAL),
    ).rejects.toThrow(/text Memory, which cannot be cropped/);
  });

  // 120,000+ characters, with quotes, backslashes and a tab that each escape to
  // more than one character, and a surrogate pair on every line.
  const LONG = Array.from(
    { length: 1500 },
    (_, i) => `Line ${i}: "Obituary" of J. H. Amend\t— C:\\clippings 𝄞 continued.\n`,
  ).join("");

  it("comes back a part at a time when it is over the budget, and walking nextOffset returns all of it", async () => {
    expect(LONG.length).toBeGreaterThan(TOOL_RESULT_CHAR_BUDGET * 2);
    const parts: string[] = [];
    let offset: number | undefined;
    for (let call = 0; call < 20; call++) {
      mockImageResponse(new TextEncoder().encode(LONG), "text/plain");
      const result = await imageReadTool({ memoryArtifactUrl: ART, ...(offset === undefined ? {} : { offset }) }, LOCAL);
      expect(JSON.stringify(result).length).toBeLessThanOrEqual(TOOL_RESULT_CHAR_BUDGET);
      parts.push((result[0] as { text: string }).text);
      const m = JSON.parse((result[1] as { text: string }).text) as { totalChars: number; offset: number; truncated: boolean; nextOffset?: number };
      expect(m.totalChars).toBe(LONG.length);
      expect(m.offset).toBe(offset ?? 0);
      if (!m.truncated) {
        expect(m.nextOffset).toBeUndefined();
        break;
      }
      expect(m.nextOffset).toBe(m.offset + parts[parts.length - 1].length);
      offset = m.nextOffset;
    }
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.join("")).toBe(LONG);
  });

  it("refuses offset on a Memory that is not text, and a non-whole offset before any fetch", async () => {
    mockImageResponse(undefined, "image/jpeg");
    await expect(imageReadTool({ memoryArtifactUrl: ART, offset: 0 }, LOCAL)).rejects.toThrow(
      /not a text Memory: offset is only for a text Memory/,
    );
    mockFetch.mockClear();
    await expect(
      imageReadTool({ memoryArtifactUrl: ART, offset: "50" as unknown as number }, LOCAL),
    ).rejects.toThrow(/offset must be a whole number/);
    await expect(imageReadTool({ memoryArtifactUrl: ART, offset: -1 }, LOCAL)).rejects.toThrow(
      /offset must be a whole number/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("decodes in the charset the response names, and as UTF-8 when it names one TextDecoder does not know", async () => {
    mockImageResponse(new Uint8Array([0x43, 0x61, 0x66, 0xe9]), "text/plain; charset=windows-1252");
    expect(((await imageReadTool({ memoryArtifactUrl: ART }, LOCAL))[0] as { text: string }).text).toBe("Café");
    mockImageResponse(new TextEncoder().encode("Café"), "text/plain; charset=x-no-such-charset");
    expect(((await imageReadTool({ memoryArtifactUrl: ART }, LOCAL))[0] as { text: string }).text).toBe("Café");
  });
});

// ── A PDF Memory a run of pages at a time (#5233) ───────────────────────────
//
// A PDF too large for one answer comes back as the longest run of pages that
// fits under MAX_INLINE_IMAGE_BYTES, copied into a smaller PDF with pdf-lib. A
// cut still over the cap leaves out its embedded fonts, and a one-page cut still
// over re-encodes its JPEG images smaller.

describe("imageReadTool — a PDF Memory by pages", () => {
  const ART = "https://sg30p0.familysearch.org/service/records/storage/a/dist.pdf";
  const CAP = MAX_INLINE_IMAGE_BYTES;

  /** `n` bytes from a fixed xorshift sequence: noise no compressor shrinks. */
  function noise(n: number, seed = 0x9e3779b9): Uint8Array {
    const out = new Uint8Array(n);
    let x = seed | 0;
    for (let i = 0; i < n; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      out[i] = x & 0xff;
    }
    return out;
  }

  const jpegs = new Map<number, Uint8Array>();
  /** A JPEG of random pixels, at least `bytes` long: about 1.6 bytes a pixel at quality 90. */
  function noiseJpeg(bytes: number): Uint8Array {
    const cached = jpegs.get(bytes);
    if (cached) return cached;
    let side = Math.ceil(Math.sqrt(bytes / 1.6));
    for (;;) {
      const out = new Uint8Array(jpeg.encode({ data: noise(side * side * 4, side), width: side, height: side }, 90).data);
      if (out.length >= bytes) {
        jpegs.set(bytes, out);
        return out;
      }
      side = Math.ceil(side * 1.1);
    }
  }

  /** A PDF with one page per entry: a JPEG of about that many bytes, or 0 for a blank page. */
  async function pdfOf(pageJpegBytes: number[], sharedFontBytes = 0): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    let fontRef: PDFRef | undefined;
    if (sharedFontBytes > 0) {
      const program = noise(sharedFontBytes, 7);
      const file = doc.context.register(doc.context.stream(program, { Length1: sharedFontBytes }));
      const descriptor = doc.context.register(
        doc.context.obj({ Type: "FontDescriptor", FontName: "TimesNewRoman,Bold", Flags: 32, FontFile2: file }),
      );
      fontRef = doc.context.register(
        doc.context.obj({ Type: "Font", Subtype: "TrueType", BaseFont: "TimesNewRoman,Bold", FontDescriptor: descriptor }),
      );
    }
    for (const size of pageJpegBytes) {
      const page = doc.addPage([600, 800]);
      if (size > 0) {
        const image = await doc.embedJpg(noiseJpeg(size));
        page.drawImage(image, { x: 0, y: 0, width: 600, height: 800 });
      }
      if (fontRef) {
        const fonts = doc.context.obj({ F9: fontRef });
        if (!page.node.Resources()) page.node.set(PDFName.of("Resources"), doc.context.obj({}));
        page.node.Resources()!.set(PDFName.of("Font"), fonts);
      }
    }
    return doc.save({ useObjectStreams: true });
  }

  /** The length of each embedded font program in `doc`. */
  function fontPrograms(doc: PDFDocument): number[] {
    return [...doc.context.enumerateIndirectObjects()]
      .map(([, o]) => o)
      .filter((o): o is PDFDict => o instanceof PDFDict && o.get(PDFName.of("FontName")) !== undefined)
      .flatMap((d) => ["FontFile", "FontFile2", "FontFile3"].map((k) => d.lookup(PDFName.of(k))))
      .filter((f): f is PDFRawStream => f instanceof PDFRawStream)
      .map((f) => f.contents.length);
  }

  async function returnedPdf(result: Content): Promise<PDFDocument> {
    const res = result.find((x) => x.type === "resource") as { resource: { blob: string } };
    return PDFDocument.load(Buffer.from(res.resource.blob, "base64"));
  }

  it("returns a PDF that fits whole, with its pageCount", async () => {
    mockImageResponse(await pdfOf([0, 0, 0]), "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    expect(meta(result)).toMatchObject({ pageCount: 3 });
    expect(meta(result).pages).toBeUndefined();
    expect((await returnedPdf(result)).getPageCount()).toBe(3);
  });

  it("returns only the pages asked for, even from a PDF that fits whole", async () => {
    mockImageResponse(await pdfOf([0, 0, 0]), "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 2, last: 2 } }, LOCAL);
    expect(meta(result)).toMatchObject({ pageCount: 3, pages: { first: 2, last: 2 } });
    expect(meta(result).nextPage).toBeUndefined();
    expect((await returnedPdf(result)).getPageCount()).toBe(1);
    const res = result.find((x) => x.type === "resource") as { resource: { uri: string } };
    expect(res.resource.uri).toBe(`${ART}#pages=2-2`);
  });

  it("returns the longest run from page 1 that fits a PDF too large whole, and where to continue", async () => {
    const pdf = await pdfOf(Array<number>(12).fill(100_000));
    expect(pdf.length).toBeGreaterThan(CAP);
    mockImageResponse(pdf, "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    const m = meta(result);
    expect(m.pageCount).toBe(12);
    expect(m.pages.first).toBe(1);
    expect(m.pages.last).toBeGreaterThanOrEqual(2);
    expect(m.pages.last).toBeLessThan(12);
    expect(m.nextPage).toBe(m.pages.last + 1);
    expect(m.sizeBytes).toBeLessThanOrEqual(CAP);
    expect((await returnedPdf(result)).getPageCount()).toBe(m.pages.last);
    // One page more would not have fitted.
    const source = await PDFDocument.load(pdf);
    const longer = await PDFDocument.create();
    const indices = Array.from({ length: m.pages.last + 1 }, (_, i) => i);
    for (const page of await longer.copyPages(source, indices)) longer.addPage(page);
    expect((await longer.save({ useObjectStreams: true })).length).toBeGreaterThan(CAP);
  });

  it("stops at pages.last and gives no nextPage when the run asked for fits", async () => {
    mockImageResponse(await pdfOf([200_000, 200_000, 200_000, 200_000, 200_000, 200_000]), "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 5, last: 6 } }, LOCAL);
    expect(meta(result)).toMatchObject({ pageCount: 6, pages: { first: 5, last: 6 } });
    expect(meta(result).nextPage).toBeUndefined();
  });

  it("follows nextPage to the last page, every page returned once", async () => {
    const pdf = await pdfOf([250_000, 250_000, 250_000, 250_000, 250_000]);
    const seen: number[] = [];
    let first: number | undefined = 1;
    while (first !== undefined) {
      mockImageResponse(pdf, "application/pdf");
      const m = meta(await imageReadTool({ memoryArtifactUrl: ART, pages: { first } }, LOCAL));
      for (let p = m.pages.first; p <= m.pages.last; p++) seen.push(p);
      first = m.nextPage;
    }
    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });

  it("leaves out the program of a simple font that alone puts one page over the cap", async () => {
    const pdf = await pdfOf([0, 0], CAP + 50_000);
    mockImageResponse(pdf, "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL);
    const m = meta(result);
    expect(m).toMatchObject({ pageCount: 2, pages: { first: 1, last: 2 }, fontsLeftOut: true });
    expect(m.sizeBytes).toBeLessThanOrEqual(CAP);
    expect(fontPrograms(await returnedPdf(result))).toEqual([]);
  });

  it("keeps the programs of symbolic and composite fonts, whose glyphs need them", async () => {
    const doc = await PDFDocument.create();
    const font = (subtype: string, flags: number, bytes: number, seed: number, typed = true) => {
      const file = doc.context.register(doc.context.stream(noise(bytes, seed), { Length1: bytes }));
      const descriptor = doc.context.register(
        doc.context.obj({ ...(typed ? { Type: "FontDescriptor" } : {}), FontName: `F${seed}`, Flags: flags, FontFile2: file }),
      );
      return doc.context.register(doc.context.obj({ Type: "Font", Subtype: subtype, BaseFont: `F${seed}`, FontDescriptor: descriptor }));
    };
    // The large simple font's descriptor has no /Type, as some producers write it.
    const fonts = doc.context.obj({
      F1: font("TrueType", 32, CAP + 50_000, 21, false),
      F2: font("TrueType", 4, 3_000, 22),
      F3: font("CIDFontType2", 32, 4_000, 23),
    });
    for (let i = 0; i < 2; i++) doc.addPage([600, 800]).node.set(PDFName.of("Resources"), doc.context.obj({ Font: fonts }));
    mockImageResponse(await doc.save(), "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1, last: 1 } }, LOCAL);
    expect(meta(result)).toMatchObject({ pages: { first: 1, last: 1 }, fontsLeftOut: true });
    expect(fontPrograms(await returnedPdf(result)).sort()).toEqual([3_000, 4_000]);
  });

  it("keeps the embedded fonts of a cut that fits with them", async () => {
    mockImageResponse(await pdfOf([0, 0], 10_000), "application/pdf");
    const m = meta(await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL));
    expect(m.fontsLeftOut).toBeUndefined();
  });

  it("shrinks the JPEG of a single page too large to return as it is", async () => {
    const pdf = await pdfOf([CAP + 200_000, 0]);
    mockImageResponse(pdf, "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    const m = meta(result);
    expect(m).toMatchObject({ pageCount: 2, pages: { first: 1, last: 1 }, nextPage: 2, imagesShrunk: 1 });
    expect(m.sizeBytes).toBeLessThanOrEqual(CAP);
    const images = [...(await returnedPdf(result)).context.enumerateIndirectObjects()]
      .map(([, o]) => o)
      .filter((o): o is PDFRawStream => o instanceof PDFRawStream && o.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"));
    expect(images).toHaveLength(1);
    expect(images[0].dict.get(PDFName.of("Filter"))).toBe(PDFName.of("DCTDecode"));
  });

  /** The images in `doc`, by width. */
  function imageWidths(doc: PDFDocument): number[] {
    return [...doc.context.enumerateIndirectObjects()]
      .map(([, o]) => o)
      .filter((o): o is PDFRawStream => o instanceof PDFRawStream && o.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"))
      .map((o) => (o.dict.get(PDFName.of("Width")) as PDFNumber).asNumber())
      .sort((a, b) => a - b);
  }

  it.each([
    ["no form", {}, ""],
    ["a form each page draws", { Resources: {} }, " /Fm0 Do"],
    ["a form that draws from the same dictionary", { Resources: "shared" }, " /Fm0 Do"],
    ["a form with no Resources of its own", {}, " /Fm0 Do"],
  ])("returns a page with its own image only, when one dictionary names every page's: %s", async (_, form, draw) => {
    const doc = await PDFDocument.create();
    const images = [];
    for (let i = 0; i < 3; i++) {
      const image = await doc.embedJpg(noiseJpeg(400_000 + i * 20_000));
      await image.embed();
      images.push(image);
    }
    const shared = doc.context.nextRef();
    const { Resources } = form as { Resources?: unknown };
    const fm = doc.context.register(
      doc.context.stream("0 0 m 1 1 l S", {
        Type: "XObject",
        Subtype: "Form",
        BBox: [0, 0, 10, 10],
        ...(Resources === undefined ? {} : { Resources: Resources === "shared" ? shared : {} }),
      }),
    );
    doc.context.assign(shared, doc.context.obj({ XObject: { Im0: images[0].ref, Im1: images[1].ref, Im2: images[2].ref, Fm0: fm } }));
    images.forEach((_image, i) => {
      const page = doc.addPage([600, 800]).node;
      page.set(PDFName.of("Resources"), shared);
      page.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(`q 600 0 0 800 0 0 cm /Im${i} Do Q${draw}`)));
    });
    mockImageResponse(await doc.save(), "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 2 } }, LOCAL);
    const m = meta(result);
    expect(m).toMatchObject({ pageCount: 3, pages: { first: 2, last: 2 }, nextPage: 3 });
    expect(m.imagesShrunk).toBeUndefined();
    expect(imageWidths(await returnedPdf(result))).toEqual([images[1].width]);
  });

  /**
   * Page 1 of a PDF whose Resources names images Im1 to Im4 (1 to 4 wide). Its content
   * draws Im1 and then `draw`; `more` gives the rest of its Resources and dictionary.
   */
  async function widthsKept(
    draw: string,
    more: (doc: PDFDocument, images: Record<string, PDFRef>) => { drop?: string; xobjects?: object; resources?: object; page?: object; contents?: PDFRef },
  ): Promise<number[]> {
    const doc = await PDFDocument.create();
    const images: Record<string, PDFRef> = {};
    for (let w = 1; w <= 4; w++) {
      images[`Im${w}`] = doc.context.register(
        doc.context.stream(new Uint8Array(w), { Type: "XObject", Subtype: "Image", Width: w, Height: 1, BitsPerComponent: 8, ColorSpace: "DeviceGray" }),
      );
    }
    const { drop, xobjects, resources, page, contents } = more(doc, { ...images });
    if (drop) delete images[drop];
    const node = doc.addPage([600, 800]).node;
    node.set(PDFName.of("Resources"), doc.context.obj({ XObject: { ...images, ...xobjects }, ...resources } as never));
    node.set(PDFName.of("Contents"), contents ?? doc.context.register(doc.context.flateStream(`/Im1 Do ${draw}`)));
    for (const [k, v] of Object.entries(page ?? {})) node.set(PDFName.of(k), doc.context.obj(v));
    doc.addPage([600, 800]);
    mockImageResponse(await doc.save(), "application/pdf");
    return imageWidths(await returnedPdf(await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1, last: 1 } }, LOCAL)));
  }

  /** A content stream with `dict`'s keys. */
  const content = (doc: PDFDocument, text: string, dict: object = {}): PDFRef => doc.context.register(doc.context.flateStream(text, dict as never));
  const FORM = { Type: "XObject", Subtype: "Form", BBox: [0, 0, 10, 10] };

  it.each<[string, string, Parameters<typeof widthsKept>[1]]>([
    ["nothing else", "", () => ({})],
    ["a form it never draws", "", (doc, { Im3 }) => ({ xobjects: { Fm0: content(doc, "/Im3 Do", { ...FORM, Resources: { XObject: { Im3 } } }) } })],
  ])("drops every image a page does not draw: %s", async (_, draw, more) => {
    expect(await widthsKept(draw, more)).toEqual([1]);
  });

  it.each<[string, string, Parameters<typeof widthsKept>[1]]>([
    ["by a form inside a form", "/Fm0 Do", (doc, { Im2, Im3 }) => {
      const inner = content(doc, "/Im2 Do", { ...FORM, Resources: { XObject: { Im2, Im3 } } });
      return { xobjects: { Fm0: content(doc, "/Fm1 Do", { ...FORM, Resources: { XObject: { Fm1: inner, Im3 } } }) } };
    }],
    ["by a form with no Resources, from the page's", "/Fm0 Do", (doc) => ({ xobjects: { Fm0: content(doc, "/Im2 Do", FORM) } })],
    ["by a form with no Resources inside one that has them", "/Fm0 Do", (doc) => {
      const inner = content(doc, "/Im2 Do", FORM);
      return { xobjects: { Fm0: content(doc, "/Fm1 Do", { ...FORM, Resources: { XObject: { Fm1: inner } } }) } };
    }],
    ["by a tiling pattern", "/Pattern cs /P0 scn 0 0 9 9 re f", (doc, { Im2, Im3 }) => ({
      resources: {
        Pattern: {
          P0: content(doc, "/Im2 Do", { Type: "Pattern", PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 9, 9], XStep: 9, YStep: 9, Resources: { XObject: { Im2, Im3 } } }),
        },
      },
    })],
    ["by a tiling pattern with no Resources", "/Pattern cs /P0 scn 0 0 9 9 re f", (doc) => ({
      resources: { Pattern: { P0: content(doc, "/Im2 Do", { Type: "Pattern", PatternType: 1, BBox: [0, 0, 9, 9], XStep: 9, YStep: 9 }) } },
    })],
    ["by a soft mask", "/G0 gs", (doc, { Im2, Im3 }) => ({
      resources: { ExtGState: { G0: { SMask: { S: "Luminosity", G: content(doc, "/Im2 Do", { ...FORM, Resources: { XObject: { Im2, Im3 } } }) } } } },
    })],
    ["by a soft mask with no Resources", "/G0 gs", (doc) => ({
      resources: { ExtGState: { G0: { SMask: { S: "Luminosity", G: content(doc, "/Im2 Do", FORM) } } } },
    })],
    ["by a glyph of a Type 3 font", "BT /F0 9 Tf (a) Tj ET", (doc, { Im2, Im3 }) => ({
      resources: { Font: { F0: { Type: "Font", Subtype: "Type3", CharProcs: { a: content(doc, "/Im2 Do") }, Resources: { XObject: { Im2, Im3 } } } } },
    })],
    ["by a glyph of a Type 3 font with no Resources", "BT /F0 9 Tf (a) Tj ET", (doc) => ({
      resources: { Font: { F0: { Type: "Font", Subtype: "Type3", CharProcs: { a: content(doc, "/Im2 Do") } } } },
    })],
    ["by an annotation", "", (doc, { Im2, Im3 }) => ({
      page: { Annots: [{ Type: "Annot", Subtype: "Stamp", Rect: [0, 0, 9, 9], AP: { N: { On: content(doc, "/Im2 Do", { ...FORM, Resources: { XObject: { Im2, Im3 } } }) } } }] },
    })],
    ["by an annotation with no Resources", "", (doc) => ({
      page: { Annots: [{ Type: "Annot", Subtype: "Stamp", Rect: [0, 0, 9, 9], AP: { N: content(doc, "/Im2 Do", FORM) } }] },
    })],
    ["under a name written with an escape", "/#49m2 Do", () => ({})],
    ["under a name written with a lower-case escape", "/I#6d2 Do", () => ({})],
    ["under a key written with a lower-case escape", "/I#6d2 Do", (doc, { Im2 }) => ({ drop: "Im2", xobjects: { "I#6d2": Im2 } })],
    ["under a key with an escape the content writes out", "/Im2 Do", (doc, { Im2 }) => ({ drop: "Im2", xobjects: { "I#6d2": Im2 } })],
    ["by a form whose own Resources do not name it", "/Fm0 Do", (doc) => ({ xobjects: { Fm0: content(doc, "/Im2 Do", { ...FORM, Resources: {} }) } })],
    ["by a form, under a name the page gives another image", "/Fm0 Do", (doc, { Im2 }) => ({
      xobjects: { Fm0: content(doc, "/Im3 Do", { ...FORM, Resources: { XObject: { Im3: Im2 } } }) },
    })],
    ["by a form two deep, whose Resources do not name it", "/Fm0 Do", (doc) => {
      const inner = content(doc, "/Im2 Do", { ...FORM, Resources: {} });
      return { xobjects: { Fm0: content(doc, "/Fm1 Do", { ...FORM, Resources: { XObject: { Fm1: inner } } }) } };
    }],
    ["from the form around it, by one that does not name it", "/Fm0 Do", (doc, { Im2, Im3 }) => {
      const inner = content(doc, "/Deep Do", { ...FORM, Resources: {} });
      return { xobjects: { Fm0: content(doc, "/Fm1 Do", { ...FORM, Resources: { XObject: { Fm1: inner, Deep: Im2, Im3 } } }) } };
    }],
    ["from a form around it met after it", "/Fm1 Do /Fm0 Do", (doc, { Im2, Im3 }) => {
      const inner = content(doc, "/Deep Do", { ...FORM, Resources: {} });
      return { xobjects: { Fm1: inner, Fm0: content(doc, "/Fm1 Do", { ...FORM, Resources: { XObject: { Fm1: inner, Deep: Im2, Im3 } } }) } };
    }],
    ["by a form only an inner form names", "/Fm0 Do", (doc, { Im2, Im3 }) => ({
      xobjects: {
        Fm0: content(doc, "/Fm1 Do", { ...FORM, Resources: {} }),
        Fm1: content(doc, "/Im2 Do", { ...FORM, Resources: { XObject: { Im2, Im3 } } }),
      },
    })],
    ["by content in two filters", "", (doc) => {
      const hex = Buffer.from(deflateSync("/Im1 Do /Im2 Do")).toString("hex") + ">";
      return { contents: doc.context.register(doc.context.stream(hex, { Filter: ["ASCIIHexDecode", "FlateDecode"] })) };
    }],
    ["by content whose checksum is wrong", "", (doc) => {
      const bytes = new Uint8Array(deflateSync("/Im1 Do /Im2 Do"));
      bytes[bytes.length - 1] ^= 0xff;
      return { contents: doc.context.register(doc.context.stream(bytes, { Filter: "FlateDecode" })) };
    }],
    ["beside an empty stream that names a filter", "", (doc) => {
      const empty = doc.context.register(doc.context.stream(new Uint8Array(0), { Filter: "FlateDecode" }));
      return { contents: doc.context.register(doc.context.obj([content(doc, "/Im1 Do /Im2 Do"), empty])) };
    }],
    ["as the soft mask of another image", "", (doc, { Im1, Im2 }) => {
      (doc.context.lookup(Im1) as PDFRawStream).dict.set(PDFName.of("SMask"), Im2);
      return {};
    }],
  ])("keeps an image a page draws only indirectly, and drops the rest: %s", async (_, draw, more) => {
    expect(await widthsKept(draw, more)).toEqual([1, 2]);
  });

  it.each<[string, string, Parameters<typeof widthsKept>[1]]>([
    ["by a filter pdf-lib does not have", "", (doc) => ({ contents: doc.context.register(doc.context.stream("/Im1 Do", { Filter: "Crypt" })) })],
    ["by a predictor", "", (doc) => ({ contents: content(doc, "/Im1 Do", { DecodeParms: { Predictor: 12, Columns: 7 } }) })],
    ["by content that is cut off", "", (doc) => ({
      contents: doc.context.register(doc.context.stream(new Uint8Array(deflateSync("/Im1 Do /Im2 Do", { level: 1 })).subarray(0, 12), { Filter: "FlateDecode" })),
    })],
    ["by content that decodes to more than the budget", "", (doc) => ({
      contents: content(doc, "/Im1 Do " + " ".repeat(DECODE_BUDGET)),
    })],
    ["by content in another filter that decodes to more than the budget", "", (doc) => ({
      // RunLength: 0x81 0x20 is 128 spaces.
      contents: doc.context.register(doc.context.stream(new Uint8Array(DECODE_BUDGET / 64 + 2).map((_v, i) => (i % 2 ? 0x20 : 0x81)), { Filter: "RunLengthDecode" })),
    })],
    ["in a form it draws", "/Fm0 Do", (doc) => ({
      xobjects: { Fm0: doc.context.register(doc.context.stream("/Im1 Do", { ...FORM, Resources: {}, Filter: "Crypt" })) },
    })],
  ])("keeps every image of a page whose content cannot be read: %s", async (_, draw, more) => {
    expect(await widthsKept(draw, more)).toEqual([1, 2, 3, 4]);
  });

  /** A one-image PDF: `image` filling page 1, its dictionary changed by `edit`. */
  async function scanPdf(image: Uint8Array, edit: (doc: PDFDocument, dict: PDFDict) => void = () => {}): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    const embedded = await doc.embedJpg(image);
    doc.addPage([600, 800]).drawImage(embedded, { x: 0, y: 0, width: 600, height: 800 });
    await embedded.embed();
    edit(doc, (doc.context.lookup(embedded.ref) as PDFRawStream).dict);
    doc.addPage([600, 800]);
    return doc.save();
  }

  it("fits a scan larger than a model can use to the model's limits before it lowers its quality", async () => {
    const [w, h] = [3000, 1000];
    const faint = noise(w * h * 4, 41).map((v) => 200 + (v >> 4));
    const scan = new Uint8Array(jpeg.encode({ data: faint, width: w, height: h }, 100).data);
    expect(scan.length).toBeGreaterThan(CAP);
    mockImageResponse(await scanPdf(scan), "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    expect(meta(result)).toMatchObject({ imagesShrunk: 1 });
    const fit = fitToLimits(w, h);
    expect(fit.width).toBeLessThan(w);
    expect(imageWidths(await returnedPdf(result))).toEqual([fit.width]);
  });

  const icc = (n: number, size = 500) => (doc: PDFDocument, dict: PDFDict) =>
    dict.set(PDFName.of("ColorSpace"), doc.context.obj(["ICCBased", doc.context.register(doc.context.stream(noise(size), { N: n }))]));

  it.each([1, 3])("shrinks a JPEG whose colour space is an ICC profile of %i components", async (n) => {
    mockImageResponse(await scanPdf(noiseJpeg(CAP + 200_000), icc(n)), "application/pdf");
    expect(meta(await imageReadTool({ memoryArtifactUrl: ART }, LOCAL))).toMatchObject({ imagesShrunk: 1 });
  });

  it("does not shrink a JPEG whose ICC profile has four components", async () => {
    mockImageResponse(await scanPdf(noiseJpeg(CAP + 200_000), icc(4)), "application/pdf");
    await expect(imageReadTool({ memoryArtifactUrl: ART }, LOCAL)).rejects.toThrow(/Page 1 of .* is \d+ KB even/);
  });

  const decode = (space: string, values: number[]) => (doc: PDFDocument, dict: PDFDict) => {
    dict.set(PDFName.of("ColorSpace"), PDFName.of(space));
    dict.set(PDFName.of("Decode"), doc.context.obj(values));
  };

  it.each([
    ["DeviceRGB", [0, 1, 0, 1, 0, 1]],
    ["DeviceGray", [0, 1]],
  ])("shrinks a JPEG in %s whose Decode restates the default", async (space, values) => {
    mockImageResponse(await scanPdf(noiseJpeg(CAP + 200_000), decode(space, values)), "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    expect(meta(result)).toMatchObject({ imagesShrunk: 1 });
    const image = [...(await returnedPdf(result)).context.enumerateIndirectObjects()]
      .map(([, o]) => o)
      .find((o): o is PDFRawStream => o instanceof PDFRawStream && o.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"))!;
    // It comes back RGB, so a grey image's one pair would no longer fit it.
    expect(image.dict.get(PDFName.of("Decode"))).toBeUndefined();
  });

  it.each([
    ["inverts", "DeviceRGB", [1, 0, 1, 0, 1, 0]],
    ["inverts one component", "DeviceRGB", [0, 1, 0, 1, 1, 0]],
    ["narrows the range", "DeviceRGB", [0, 1, 0, 1, 0, 0.5]],
    ["has too few pairs", "DeviceRGB", [0, 1]],
    ["has too many pairs", "DeviceGray", [0, 1, 0, 1, 0, 1]],
    ["is empty", "DeviceRGB", []],
  ])("does not shrink a JPEG whose Decode %s", async (_, space, values) => {
    mockImageResponse(await scanPdf(noiseJpeg(CAP + 200_000), decode(space, values)), "application/pdf");
    await expect(imageReadTool({ memoryArtifactUrl: ART }, LOCAL)).rejects.toThrow(/Page 1 of .* is \d+ KB even/);
  });

  it("keeps both the page's image and the form's when a form with no Resources inside it could mean either", async () => {
    const kept = await widthsKept("/Fm0 Do", (doc, { Im2, Im4 }) => {
      const inner = content(doc, "/Im3 Do", FORM);
      return { xobjects: { Fm0: content(doc, "/Fm1 Do", { ...FORM, Resources: { XObject: { Fm1: inner, Im3: Im2, Im4 } } }) } };
    });
    expect(kept).toEqual([1, 2, 3]);
  });

  it("keeps what a chain of forms draws, however long, without taking its cube in time", async () => {
    const started = Date.now();
    const kept = await widthsKept("/Fm0 Do", (doc) => ({
      xobjects: Object.fromEntries(
        Array.from({ length: 2_000 }, (_v, i) => [`Fm${i}`, content(doc, i < 1_999 ? `/Fm${i + 1} Do` : "/Im2 Do", { ...FORM, Resources: {} })]),
      ),
    }));
    expect(kept).toEqual([1, 2]);
    // Most of it is making the PDF; looking every name up again at each step took minutes.
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);

  it("keeps all a page names once reading its forms has taken too many names", async () => {
    const names = Array.from({ length: 3_000 }, (_v, i) => `/N${i}`).join(" ");
    const kept = await widthsKept("/Fm0 Do", (doc) => {
      const same = content(doc, names, FORM);
      const forms = Object.fromEntries(Array.from({ length: Math.ceil(NAME_BUDGET / 3_000) + 1 }, (_v, i) => [`Fm${i}`, same]));
      return { xobjects: forms, contents: content(doc, `/Im1 Do ${Object.keys(forms).map((n) => `/${n} Do`).join(" ")}`) };
    });
    expect(kept).toEqual([1, 2, 3, 4]);
  });

  it("keeps all a page names once the pages before it have taken too many names", async () => {
    const doc = await PDFDocument.create();
    const im = (w: number) => doc.context.register(doc.context.stream(new Uint8Array(w), { Type: "XObject", Subtype: "Image", Width: w, Height: 1 }));
    const xobjects = { Im1: im(1), Im2: im(2) };
    const names = content(doc, Array.from({ length: 3_000 }, (_v, i) => `/N${i}`).join(" "), FORM);
    const forms = Object.fromEntries(Array.from({ length: Math.ceil(NAME_BUDGET / 3_000) + 1 }, (_v, i) => [`Fm${i}`, names]));
    const [busy, plain] = [doc.addPage().node, doc.addPage().node];
    busy.set(PDFName.of("Resources"), doc.context.obj({ XObject: forms }));
    busy.set(PDFName.of("Contents"), content(doc, Object.keys(forms).map((n) => `/${n} Do`).join(" ")));
    plain.set(PDFName.of("Resources"), doc.context.obj({ XObject: xobjects }));
    plain.set(PDFName.of("Contents"), content(doc, "/Im1 Do"));
    const loaded = await PDFDocument.load(await doc.save());
    const named = (d: PDFDocument): number => d.getPage(1).node.Resources()!.lookup(PDFName.of("XObject"), PDFDict).keys().length;
    pageTrimmer(loaded)(1);
    expect(named(loaded)).toBe(1);
    const after = await PDFDocument.load(await doc.save());
    const both = pageTrimmer(after);
    both(0);
    both(1);
    expect(named(after)).toBe(2);
  });

  it("reads a name of nested escapes without failing", async () => {
    expect(await widthsKept(`/#${"23".repeat(20_000)} Do`, () => ({}))).toEqual([1]);
  });

  it.each([
    [1, "DeviceGray"],
    [3, "DeviceRGB"],
  ])("leaves a scan's bytes as they are when it fits once its profile of %i components has gone", async (n, space) => {
    const scan = noiseJpeg(380_000);
    mockImageResponse(await scanPdf(scan, icc(n, 400_000)), "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    expect(meta(result)).toMatchObject({ pages: { first: 1, last: 1 } });
    expect(meta(result).imagesShrunk).toBeUndefined();
    const streams = [...(await returnedPdf(result)).context.enumerateIndirectObjects()].map(([, o]) => o).filter((o) => o instanceof PDFRawStream);
    const image = streams.find((o) => o.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"))!;
    expect(image.contents.length).toBe(scan.length);
    expect(image.dict.get(PDFName.of("ColorSpace"))).toBe(PDFName.of(space));
  });

  it("leaves out a profile no image uses once its scan is re-encoded, and gives its room to the scan", async () => {
    const image = await scanPdf(noiseJpeg(CAP - 50_000), (doc, dict) =>
      // Named through an object of its own, as most producers write it.
      dict.set(
        PDFName.of("ColorSpace"),
        doc.context.register(doc.context.obj(["ICCBased", doc.context.register(doc.context.stream(noise(CAP + 10_000), { N: 3 }))])),
      ),
    );
    mockImageResponse(image, "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    expect(meta(result)).toMatchObject({ imagesShrunk: 1 });
    expect(meta(result).sizeBytes).toBeGreaterThan(CAP / 3);
    const streams = [...(await returnedPdf(result)).context.enumerateIndirectObjects()].map(([, o]) => o).filter((o) => o instanceof PDFRawStream);
    expect(streams.some((o) => o.dict.get(PDFName.of("N")) !== undefined)).toBe(false);
  });

  /** A grainy JPEG over the cap whose three stored components are about (198, 100, 100): red when read as RGB, green as YCbCr. */
  function redStoredAsRgb(adobe: boolean, jfif = true): Uint8Array {
    const side = 1200;
    const grain = noise(side * side, 51);
    const data = new Uint8Array(side * side * 4);
    for (let i = 0; i < side * side; i++) {
      // jpeg-js stores YCbCr, so it is given the RGB that converts to those components.
      const [y, cb, cr] = [190 + (grain[i] >> 4), 100, 100];
      data[i * 4] = y + 1.402 * (cr - 128);
      data[i * 4 + 1] = y - 0.344136 * (cb - 128) - 0.714136 * (cr - 128);
      data[i * 4 + 2] = y + 1.772 * (cb - 128);
    }
    const out = new Uint8Array(jpeg.encode({ data, width: side, height: side }, 100).data);
    if (!adobe) return out;
    const rest = 4 + ((out[4] << 8) | out[5]);
    const marker = [0xff, 0xee, 0, 14, 0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 0];
    return Uint8Array.from([...out.subarray(0, 2), ...marker, ...out.subarray(jfif ? 2 : rest)]);
  }

  it.each([
    ["its Adobe marker says", true, undefined, true],
    ["its DecodeParms say", false, { ColorTransform: 0 }, true],
    ["its DecodeParms say, in an array", false, [{ ColorTransform: 0 }], true],
    ["nothing says, so it is read as YCbCr", false, undefined, false],
  ])("keeps the colours of a shrunk JPEG stored as RGB when %s", async (_, adobe, parms, rgb) => {
    const scan = redStoredAsRgb(adobe);
    expect(scan.length).toBeGreaterThan(CAP);
    mockImageResponse(await scanPdf(scan, (doc, dict) => parms && dict.set(PDFName.of("DecodeParms"), doc.context.obj(parms as never))), "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    expect(meta(result)).toMatchObject({ imagesShrunk: 1 });
    const image = [...(await returnedPdf(result)).context.enumerateIndirectObjects()]
      .map(([, o]) => o)
      .find((o): o is PDFRawStream => o instanceof PDFRawStream && o.dict.get(PDFName.of("Subtype")) === PDFName.of("Image"))!;
    const [r, g] = jpeg.decode(image.contents, { useTArray: true, formatAsRGBA: false }).data;
    expect(r > g).toBe(rgb);
  });

  it.each([
    ["RGB when its Adobe marker says", false, true],
    ["YCbCr when it has a JFIF marker too", true, false],
  ])("reads a page image as %s", async (_, jfif, rgb) => {
    mockImageResponse(redStoredAsRgb(true, jfif));
    const result = await imageReadTool({ imageId: "004884748_02613" }, LOCAL);
    const image = result.find((x) => x.type === "image") as { data: string };
    const [r, g] = jpeg.decode(Buffer.from(image.data, "base64"), { useTArray: true, formatAsRGBA: false }).data;
    expect(r > g).toBe(rgb);
  });

  /** A PDF with `objects` ahead of its own, each the dictionary's other entries and the stream's bytes. */
  async function pdfAfter(objects: Array<[string, Uint8Array]>): Promise<Uint8Array> {
    const whole = await pdfOf([0, 0]);
    const ahead = objects.flatMap(([dict, data], i) => [
      Buffer.from(`${900 + i} 0 obj\n<< ${dict} /Length ${data.length} >>\nstream\n`),
      data,
      Buffer.from("\nendstream\nendobj\n"),
    ]);
    return new Uint8Array(Buffer.concat([Buffer.from("%PDF-1.5\n"), ...ahead, whole.subarray(9)]));
  }

  it("counts what each filter of a stream gives, though the last gives nothing", async () => {
    const spaces = new Uint8Array(deflateSync(Buffer.alloc(10_000_000, 0x20)));
    const stream: [string, Uint8Array] = ["/Type /ObjStm /N 0 /First 0 /Filter [/FlateDecode /ASCIIHexDecode]", spaces];
    mockImageResponse(await pdfAfter([stream, stream]), "application/pdf");
    expect(meta(await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL))).toMatchObject({ pageCount: 2 });
    mockImageResponse(await pdfAfter([stream, stream, stream, stream]), "application/pdf");
    await expect(imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL)).rejects.toThrow(/it decompresses to more than can be read/);
  });

  it("counts what a stream gave before it failed", async () => {
    const block = deflateRawSync(Buffer.alloc(10_000_000, 0x20), { finishFlush: constants.Z_SYNC_FLUSH });
    // 0x07 starts a last block of the type Flate does not have.
    const broken: [string, Uint8Array] = ["/Type /ObjStm /N 0 /First 0 /Filter /FlateDecode", Buffer.concat([Buffer.from([0x78, 0x9c]), block, Buffer.from([7])])];
    mockImageResponse(await pdfAfter([broken]), "application/pdf");
    expect(meta(await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL))).toMatchObject({ pageCount: 2 });
    mockImageResponse(await pdfAfter([broken, broken, broken, broken, broken]), "application/pdf");
    await expect(imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL)).rejects.toThrow(/it decompresses to more than can be read/);
  });

  it("stops a decoder at the budget, not after it", async () => {
    const { context } = await PDFDocument.create();
    const stream = PDFRawStream.of(context.obj({ Filter: "FlateDecode" }), new Uint8Array(deflateSync(Buffer.alloc(3 * DECODE_BUDGET))));
    const base = Object.getPrototypeOf(Object.getPrototypeOf(decodePDFRawStream(stream))) as { ensureBuffer(length: number): Uint8Array };
    const asked = vi.spyOn(base, "ensureBuffer");
    try {
      expect(() => decodedBytes(stream)).toThrow("past the decode budget");
      expect(asked).toHaveBeenCalled();
      expect(asked.mock.calls.every(([length]) => length <= DECODE_BUDGET)).toBe(true);
    } finally {
      asked.mockRestore();
    }
  });

  it("does not make an entry for every object a cross-reference stream claims", async () => {
    const pdf = await pdfAfter([["/Type /XRef /Size 3000000 /W [1 2 1]", new Uint8Array(4)]]);
    mockImageResponse(pdf, "application/pdf");
    const started = Date.now();
    expect(meta(await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL))).toMatchObject({ pageCount: 2 });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("reads an object stream with an empty block that zlib refuses, as pdf-lib does", async () => {
    const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 9 9] >>"];
    let at = 0;
    const index = objects.map((o, i) => `${i + 1} ${(at += i ? objects[i - 1].length + 1 : 0)}`).join(" ") + " ";
    const data = Buffer.concat([Buffer.from([0x78, 0x9c, 0, 0, 0, 0, 0]), deflateRawSync(index + objects.join(" ")), Buffer.alloc(4)]);
    const pdf = Buffer.concat([
      Buffer.from(`%PDF-1.5\n9 0 obj\n<< /Type /ObjStm /N 3 /First ${index.length} /Filter /FlateDecode /Length ${data.length} >>\nstream\n`),
      data,
      Buffer.from("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R /Size 10 >>\n%%EOF\n"),
    ]);
    mockImageResponse(new Uint8Array(pdf), "application/pdf");
    expect(meta(await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL))).toMatchObject({ pageCount: 1 });
  });

  it("refuses a PDF whose object streams decode to more than the budget, even split", async () => {
    const packed = deflateSync(Buffer.alloc(DECODE_BUDGET + 1_000, 0x20));
    const head = "%PDF-1.5\n1 0 obj\n<< /Type /ObjStm /N 0 /First 0 /Filter /FlateDecode /Length " + packed.length + " >>\nstream\n";
    const whole = await pdfOf([0, 0]);
    const bomb = Buffer.concat([Buffer.from(head), packed, Buffer.from("\nendstream\nendobj\n"), whole.subarray(9)]);
    mockImageResponse(new Uint8Array(bomb), "application/pdf");
    await expect(imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL)).rejects.toThrow(
      /could not be split into pages \(it decompresses to more than can be read\)/,
    );
  });

  it("does not report fonts left out when a symbolic font keeps the only program", async () => {
    const doc = await PDFDocument.create();
    const file = doc.context.register(doc.context.stream(noise(100_000, 33), { Length1: 100_000 }));
    const font = (flags: number, n: number) =>
      doc.context.register(
        doc.context.obj({
          Type: "Font",
          Subtype: "TrueType",
          BaseFont: `S${n}`,
          FontDescriptor: doc.context.register(doc.context.obj({ Type: "FontDescriptor", FontName: `S${n}`, Flags: flags, FontFile2: file })),
        }),
      );
    const page = doc.addPage([600, 800]);
    page.drawImage(await doc.embedJpg(noiseJpeg(CAP)), { x: 0, y: 0, width: 600, height: 800 });
    page.node.Resources()!.set(PDFName.of("Font"), doc.context.obj({ F1: font(32, 1), F2: font(4, 2) }));
    doc.addPage([600, 800]);
    mockImageResponse(await doc.save(), "application/pdf");
    const result = await imageReadTool({ memoryArtifactUrl: ART }, LOCAL);
    expect(meta(result)).toMatchObject({ imagesShrunk: 1 });
    expect(meta(result).fontsLeftOut).toBeUndefined();
    expect(fontPrograms(await returnedPdf(result))).toEqual([100_000, 100_000]);
  });

  it("keeps a font program that a symbolic font shares with a simple one", async () => {
    const doc = await PDFDocument.create();
    const file = doc.context.register(doc.context.stream(noise(CAP + 50_000, 31), { Length1: CAP + 50_000 }));
    const font = (flags: number, n: number) =>
      doc.context.register(
        doc.context.obj({
          Type: "Font",
          Subtype: "TrueType",
          BaseFont: `S${n}`,
          FontDescriptor: doc.context.register(doc.context.obj({ Type: "FontDescriptor", FontName: `S${n}`, Flags: flags, FontFile2: file })),
        }),
      );
    const fonts = doc.context.obj({ F1: font(32, 1), F2: font(4, 2) });
    for (let i = 0; i < 2; i++) doc.addPage([600, 800]).node.set(PDFName.of("Resources"), doc.context.obj({ Font: fonts }));
    mockImageResponse(await doc.save(), "application/pdf");
    await expect(imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL)).rejects.toThrow(
      /Page 1 of .* is \d+ KB even with its fonts left out/,
    );
  });

  it("does not re-encode a JPEG with a colour-key Mask, whose keyed colours a re-encode would move", async () => {
    const doc = await PDFDocument.create();
    const image = await doc.embedJpg(noiseJpeg(CAP + 200_000));
    const page = doc.addPage([600, 800]);
    page.drawImage(image, { x: 0, y: 0, width: 600, height: 800 });
    await image.embed();
    (doc.context.lookup(image.ref) as PDFRawStream).dict.set(PDFName.of("Mask"), doc.context.obj([0, 10, 0, 10, 0, 10]));
    doc.addPage([600, 800]);
    mockImageResponse(await doc.save(), "application/pdf");
    await expect(imageReadTool({ memoryArtifactUrl: ART }, LOCAL)).rejects.toThrow(/Page 1 of .* is \d+ KB even with its fonts left out/);
  });

  it("copies a page without the pages its links and annotations name", async () => {
    const doc = await PDFDocument.create();
    const contents = doc.addPage([600, 800]);
    for (let i = 0; i < 2; i++) {
      const page = doc.addPage([600, 800]);
      page.drawImage(await doc.embedJpg(noiseJpeg(400_000 + i)), { x: 0, y: 0, width: 600, height: 800 });
    }
    const [, chapter, appendix] = doc.getPages();
    const link = doc.context.obj({ Type: "Annot", Subtype: "Link", Rect: [0, 0, 10, 10], Dest: [chapter.ref, "Fit"] });
    const goTo = doc.context.obj({ Type: "Annot", Subtype: "Link", Rect: [0, 20, 10, 30], A: { S: "GoTo", D: [appendix.ref, "Fit"] } });
    const note = doc.context.obj({ Type: "Annot", Subtype: "Text", Rect: [0, 40, 10, 50], P: appendix.ref });
    contents.node.set(PDFName.of("Annots"), doc.context.obj([link, goTo, note]));
    mockImageResponse(await doc.save(), "application/pdf");
    const m = meta(await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1, last: 1 } }, LOCAL));
    expect(m).toMatchObject({ pageCount: 3, pages: { first: 1, last: 1 } });
    expect(m.sizeBytes).toBeLessThan(50_000);
  });

  it("refuses a page too large even with fonts left out and no JPEG to shrink", async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 800]);
    const raw = noise(CAP + 100_000, 11);
    const xobject = doc.context.register(
      doc.context.stream(raw, { Type: "XObject", Subtype: "Image", Width: 1, Height: 1, BitsPerComponent: 8, ColorSpace: "DeviceGray" }),
    );
    page.node.set(PDFName.of("Resources"), doc.context.obj({ XObject: { Im0: xobject } }));
    page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.stream("/Im0 Do")));
    doc.addPage([600, 800]);
    mockImageResponse(await doc.save(), "application/pdf");
    await expect(imageReadTool({ memoryArtifactUrl: ART }, LOCAL)).rejects.toThrow(
      /Page 1 of .* is \d+ KB even with its fonts left out and its JPEG images shrunk, too large to return \(the limit is 700 KB\)\. Open it at /,
    );
  });

  it("refuses pages.first past the last page, naming the page count", async () => {
    mockImageResponse(await pdfOf([0, 0]), "application/pdf");
    await expect(imageReadTool({ memoryArtifactUrl: ART, pages: { first: 3 } }, LOCAL)).rejects.toThrow(
      /has 2 pages; pages\.first 3 is past its last page/,
    );
  });

  it("returns what remains when pages.last is past the last page", async () => {
    mockImageResponse(await pdfOf([0, 0]), "application/pdf");
    const m = meta(await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 2, last: 9 } }, LOCAL));
    expect(m).toMatchObject({ pageCount: 2, pages: { first: 2, last: 2 } });
    expect(m.nextPage).toBeUndefined();
  });

  it.each([
    [{ first: 0 }],
    [{ first: 1.5 }],
    [{ first: 3, last: 2 }],
    [{ last: 2 }],
    [{ first: "1" }],
    [[1, 2]],
    [null],
  ])("refuses pages %j before any fetch", async (pages) => {
    await expect(
      imageReadTool({ memoryArtifactUrl: ART, pages: pages as unknown as ImageReadInput["pages"] }, LOCAL),
    ).rejects.toThrow(/pages needs first, a page number from 1/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses pages for an image that is not a PDF", async () => {
    mockImageResponse();
    await expect(imageReadTool({ imageId: "004884748_02613", pages: { first: 1 } }, LOCAL)).rejects.toThrow(
      /is image\/jpeg, not a PDF: pages is only for a PDF Memory/,
    );
  });

  it("gives up on a PDF whose junk would take too long to skip", async () => {
    // pdf-lib's own loop reads a run of whitespace in junk once per byte of it: these 30,000 spaces take it seconds.
    const junk = new Uint8Array(30_000).fill(0x20);
    junk.set(new TextEncoder().encode("%PDF-1.4\nnot an object"));
    junk.set(new TextEncoder().encode("\n%%EOF\n"), junk.length - 7);
    mockImageResponse(junk, "application/pdf");
    const started = Date.now();
    await expect(imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL)).rejects.toThrow(
      /is a PDF of 30 KB that could not be split into pages \(it holds more junk between its objects than can be skipped\)\. Open it at https:\/\/sg30p0/,
    );
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("still splits a PDF with a little junk between its objects", async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 3; i++) doc.addPage([600, 800]);
    const text = Buffer.from(await doc.save({ useObjectStreams: false })).toString("latin1");
    const at = text.indexOf("endobj") + "endobj".length;
    const junky = text.slice(0, at) + "\nstray bytes " + " ".repeat(2_000) + "more\n" + text.slice(at);
    mockImageResponse(new Uint8Array(Buffer.from(junky, "latin1")), "application/pdf");
    const m = meta(await imageReadTool({ memoryArtifactUrl: ART, pages: { first: 2 } }, LOCAL));
    expect(m).toMatchObject({ pageCount: 3, pages: { first: 2, last: 3 } });
  });

  it("refuses a PDF too large whole that cannot be split, asked with no pages", async () => {
    const junk = new Uint8Array(CAP + 50_000).fill(0x41);
    junk.set(new TextEncoder().encode("%PDF-1.4\n"));
    mockImageResponse(junk, "application/pdf");
    await expect(imageReadTool({ memoryArtifactUrl: ART }, LOCAL)).rejects.toThrow(
      /is a PDF of 750 KB that could not be split into pages \(it has no page tree\)\. Open it at https:\/\/sg30p0/,
    );
  });

  it("refuses pages on a small PDF with no page tree", async () => {
    mockImageResponse(new TextEncoder().encode("%PDF-1.4 tiny"), "application/pdf");
    await expect(imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL)).rejects.toThrow(
      /is a PDF of 1 KB that could not be split into pages \(it has no page tree\)\. Open it at /,
    );
  });

  it("names an encrypted PDF as encrypted", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([600, 800]);
    doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({ Filter: "Standard", V: 1, R: 2, O: "x", U: "y", P: -4 }));
    mockImageResponse(await doc.save({ useObjectStreams: false }), "application/pdf");
    await expect(imageReadTool({ memoryArtifactUrl: ART, pages: { first: 1 } }, LOCAL)).rejects.toThrow(
      /could not be split into pages \(it is encrypted\)\. Open it at /,
    );
  });
});

describe("imageReadTool — a Memories page URL", () => {
  it("looks the artifact up, then fetches the file it names", async () => {
    const file = "https://sg30p0.familysearch.org/service/records/storage/x/dist.jpg";
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ sourceDescriptions: [{ about: file }] }),
    });
    mockImageResponse();
    const result = await imageReadTool(
      { memoryArtifactUrl: "https://www.familysearch.org/photos/artifacts/123456" },
      LOCAL,
    );
    expect(mockFetch.mock.calls[0][0]).toMatch(/\/123456$/);
    expect(mockFetch.mock.calls[1][0]).toBe(file);
    expect(meta(result).url).toBe(file);
  });
});

// ── The pages before and after (#5219) ──────────────────────────────────────
//
// An entry can run onto the next page. A page read by imageId already names its
// place on the film; a page read by ARK is asked of FamilySearch, which answers
// the ARK's resolver URL, requested as JSON, with the stored image's `name` (its
// image id) and `apid`. The id is reported only when that `apid` is the one in
// the URL the bytes finally came from, so it is the id of the page returned.
describe("imageReadTool — the pages before and after", () => {
  const ARK_URL = "https://www.familysearch.org/ark:/61903/3:1:33S7-9R5N-9TMG";
  // Where image_read fetches ARK_URL from: familysearch.org, not www.
  const ARK_FETCH_URL = "https://familysearch.org/ark:/61903/3:1:33S7-9R5N-9TMG";
  const APID = "TH-1951-23236-50422-23";
  const STORED = `https://storage.example.test/s3/das/${APID}/dist.jpg?X-Amz-Signature=abc`;

  /** An image response that says where its bytes finally came from. */
  function mockImageFrom(finalUrl: string | undefined) {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: "OK",
      ...(finalUrl === undefined ? {} : { url: finalUrl }),
      headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "image/jpeg" : null) },
      arrayBuffer: async () => SMALL.buffer.slice(SMALL.byteOffset, SMALL.byteOffset + SMALL.byteLength),
    });
  }

  /** FamilySearch's JSON answer for an image ARK, as measured 2026-12-10. */
  function mockLookup(body: unknown, over: { status?: number; contentType?: string; raw?: string } = {}) {
    const status = over.status ?? 200;
    const text = over.raw ?? JSON.stringify(body);
    mockFetch.mockResolvedValueOnce({
      ok: status >= 200 && status < 300,
      status,
      statusText: "",
      url: ARK_URL,
      headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? (over.contentType ?? "application/json") : null) },
      json: async () => JSON.parse(text),
      text: async () => text,
    });
  }

  const node = (over: Record<string, unknown> = {}) => ({ name: "004995614_02061", apid: APID, childCount: 0, ...over });
  const header = (call: unknown[], name: string): string | null =>
    new Headers((call[1] as RequestInit).headers as HeadersInit).get(name);
  const accepts = (call: unknown[]): string => header(call, "Accept") ?? "";
  const ids = (c: Content) => {
    const { imageId, previousImageId, nextImageId } = meta(c);
    return { imageId, previousImageId, nextImageId };
  };
  const NONE = { imageId: undefined, previousImageId: undefined, nextImageId: undefined };

  it("names a page read by imageId and its neighbours, with no second request", async () => {
    mockImageResponse();

    const result = await imageReadTool({ imageId: "004995614_02061" }, LOCAL);

    expect(ids(result)).toEqual({
      imageId: "004995614_02061",
      previousImageId: "004995614_02060",
      nextImageId: "004995614_02062",
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("asks FamilySearch which image an ARK's page is, and names it and its neighbours", async () => {
    mockImageFrom(STORED);
    mockLookup(node());

    const result = await imageReadTool({ ark: "ark:/61903/3:1:33S7-9R5N-9TMG" }, LOCAL);

    expect(ids(result)).toEqual({
      imageId: "004995614_02061",
      previousImageId: "004995614_02060",
      nextImageId: "004995614_02062",
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[1][0]).toBe(ARK_FETCH_URL);
    expect(accepts(mockFetch.mock.calls[0])).toContain("image/");
    expect(accepts(mockFetch.mock.calls[1])).toBe("application/json");
    expect(header(mockFetch.mock.calls[1], "User-Agent")).toBe(BROWSER_USER_AGENT);
    expect(header(mockFetch.mock.calls[1], "Authorization")).toBe("Bearer test-token");
    // The image and its other metadata are what they were.
    expect(imageOf(result).mimeType).toBe("image/jpeg");
    expect(meta(result).url).toBe(ARK_FETCH_URL);
  });

  it("names them on a crop as on the whole page", async () => {
    mockImageFrom(STORED);
    mockLookup(node());

    const result = await imageReadTool(
      { ark: ARK_URL, crop: { left: 0, top: 0, right: 0.5, bottom: 0.5 } },
      LOCAL,
    );

    expect(ids(result).nextImageId).toBe("004995614_02062");
  });

  it("asks about the URL that served the image when the fallback did", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "text/html" : null) },
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    mockImageFrom(STORED);
    mockLookup(node());

    const result = await imageReadTool({ ark: `${ARK_URL}?i=999&cc=1951777` }, LOCAL);

    expect(mockFetch.mock.calls[2][0]).toBe(ARK_FETCH_URL);
    expect(accepts(mockFetch.mock.calls[2])).toBe("application/json");
    expect(ids(result).imageId).toBe("004995614_02061");
  });

  it("keeps an ARK's page query on the question it asks", async () => {
    mockImageFrom(STORED);
    mockLookup(node());

    await imageReadTool({ ark: `${ARK_URL}?cc=1951777` }, LOCAL);

    expect(mockFetch.mock.calls[1][0]).toBe(`${ARK_FETCH_URL}?cc=1951777`);
  });

  it("reads the id out of a dgs: URL, with no second request", async () => {
    mockImageFrom(STORED);

    const result = await imageReadTool({ ark: "https://familysearch.org/das/v2/dgs:004884748_02613/dist.jpg" }, LOCAL);

    expect(ids(result)).toEqual({
      imageId: "004884748_02613",
      previousImageId: "004884748_02612",
      nextImageId: "004884748_02614",
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a film's first image has none before it", "004995614_00001", undefined, "004995614_00002"],
    ["the sequence keeps its width", "004995614_00099", "004995614_00098", "004995614_00100"],
    ["a sequence at the top of its width grows", "004995614_99999", "004995614_99998", "004995614_100000"],
    ["a shorter sequence keeps its own width", "123_007", "123_006", "123_008"],
    ["sequence zero has none before it", "004995614_00000", undefined, "004995614_00001"],
  ])("%s", async (_label, imageId, previousImageId, nextImageId) => {
    mockImageResponse();

    const result = await imageReadTool({ imageId }, LOCAL);

    expect(ids(result)).toEqual({ imageId, previousImageId, nextImageId });
  });

  // The image is in hand before the question is asked: nothing about the
  // answer may fail the read.
  it.each([
    ["answers 404", () => mockLookup({ error: "Not Found" }, { status: 404 })],
    ["answers 400", () => mockLookup({ error: "Bad Request" }, { status: 400 })],
    ["answers 404 with a body that names an image", () => mockLookup(node(), { status: 404 })],
    ["answers 500 with a body that names an image", () => mockLookup(node(), { status: 500 })],
    ["answers a web page", () => mockLookup(null, { contentType: "text/html", raw: "<html></html>" })],
    ["answers JSON that does not parse", () => mockLookup(null, { raw: "{not json" })],
    ["answers JSON null", () => mockLookup(null)],
    ["answers a list", () => mockLookup([node()])],
    ["names no image", () => mockLookup(node({ name: undefined }))],
    ["names something that is not an image id", () => mockLookup(node({ name: "TH-1951-23236-50422-23" }))],
    ["names an image id with trailing text", () => mockLookup(node({ name: "004995614_02061 " }))],
    ["names a number", () => mockLookup(node({ name: 4995614 }))],
    ["is a folder of images", () => mockLookup(node({ childCount: 3 }))],
    ["fails on the network", () => mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"))],
    ["gives no response at all", () => mockFetch.mockResolvedValueOnce(undefined)],
  ])("returns the image without them when the lookup %s", async (_label, mockTheLookup) => {
    mockImageFrom(STORED);
    mockTheLookup();

    const result = await imageReadTool({ ark: ARK_URL }, LOCAL);

    expect(imageOf(result).mimeType).toBe("image/jpeg");
    expect(meta(result).url).toBe(ARK_FETCH_URL);
    expect(ids(result)).toEqual(NONE);
  });

  it("reports the id when the lookup omits childCount", async () => {
    mockImageFrom(STORED);
    mockLookup({ name: "004995614_02061", apid: APID });

    expect(ids(await imageReadTool({ ark: ARK_URL }, LOCAL)).imageId).toBe("004995614_02061");
  });

  // The id is only as good as the tie between the JSON and the bytes: the same
  // `apid` in both. image-read-spec.md records an ARK whose bytes once came
  // from another page than the one its JSON names.
  it.each([
    ["another page's bytes came back", `https://storage.example.test/s3/das/TH-1-18040-16514-50/dist.jpg`, node()],
    ["the apid is only part of a longer path segment", `https://storage.example.test/s3/das/${APID}9/dist.jpg`, node()],
    ["the apid is only in the query", `https://storage.example.test/s3/das/x/dist.jpg?apid=${APID}`, node()],
    ["the bytes' URL is not a URL", "not a url", node()],
    ["the JSON has no apid", STORED, node({ apid: undefined })],
    ["the JSON's apid is empty", STORED, node({ apid: "" })],
    ["the JSON's apid is a number", STORED, node({ apid: 5 })],
    ["the JSON's apid is null", STORED, node({ apid: null })],
  ])("reports no id when %s", async (_label, finalUrl, body) => {
    mockImageFrom(finalUrl);
    mockLookup(body);

    const result = await imageReadTool({ ark: ARK_URL }, LOCAL);

    expect(imageOf(result).mimeType).toBe("image/jpeg");
    expect(ids(result)).toEqual(NONE);
  });

  it.each([
    ["the bytes' URL carries a query after the file", STORED],
    ["the bytes' URL has no query", `https://storage.example.test/s3/das/${APID}/dist.jpg`],
    ["the apid is the last segment", `https://storage.example.test/s3/das/${APID}`],
  ])("reports the id when %s", async (_label, finalUrl) => {
    mockImageFrom(finalUrl);
    mockLookup(node());

    expect(ids(await imageReadTool({ ark: ARK_URL }, LOCAL)).imageId).toBe("004995614_02061");
  });

  it("asks nothing when the response does not say where its bytes came from", async () => {
    mockImageFrom(undefined);

    const result = await imageReadTool({ ark: ARK_URL }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(ids(result)).toEqual(NONE);
  });

  it("asks nothing for a /$dist URL, which is not an ARK's resolver URL", async () => {
    mockImageFrom(STORED);

    const result = await imageReadTool(
      { ark: "https://sg30p0.familysearch.org/service/records/storage/deepzoomcloud/dz/v1/3:1:3Q9M-CSNL-S98H-M/$dist" },
      LOCAL,
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(ids(result)).toEqual(NONE);
  });

  it("asks nothing of an ARK-shaped path on another host", async () => {
    mockImageFrom(STORED);

    const result = await imageReadTool(
      { ark: "https://sg30p0.familysearch.org/service/records/storage/deepzoomcloud/dz/v1/ark:/61903/3:1:3Q9M-CSNL-S98H-M/$dist" },
      LOCAL,
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(ids(result)).toEqual(NONE);
  });

  it("asks nothing for a Memory", async () => {
    mockImageFrom(STORED);

    const result = await imageReadTool(
      { memoryArtifactUrl: "https://sg30p0.familysearch.org/service/records/storage/das-mem/patron/v2/TH-1/3:1:3Q9M-CSNL-S98H-M/dist.jpg?ctx=ArtCtxPublic" },
      LOCAL,
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(ids(result)).toEqual(NONE);
  });
});

describe("imageReadTool — imageCount, pages in order", () => {
  /** A w×h JPEG of noise, which JPEG cannot squeeze: it stays large at any quality. */
  function noiseJpeg(w: number, h: number, seed = 1): Uint8Array {
    const data = Buffer.alloc(w * h * 4, 255);
    let x = seed;
    for (let i = 0; i < w * h * 4; i++) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      if (i % 4 !== 3) data[i] = x >> 23;
    }
    return new Uint8Array(jpeg.encode({ data, width: w, height: h }, 85).data);
  }

  /** Answers each image URL from `pages` (by image id), and a 404 for any other. */
  function servePages(pages: Record<string, Uint8Array>) {
    mockFetch.mockImplementation(async (url: string) => {
      const id = /dgs:(\d+_\d+)\//.exec(url)?.[1];
      const bytes = id === undefined ? undefined : pages[id];
      if (!bytes) {
        return { ok: false, status: 404, statusText: "Not Found", headers: { get: () => null }, text: async () => "" };
      }
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "image/jpeg" : null) },
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
    });
  }

  const metas = (c: Content) => c.filter((x) => x.type === "text").map((x) => JSON.parse((x as { text: string }).text));

  it("returns each page in order, its image followed by its own metadata", async () => {
    servePages({ "000000001_00009": SMALL, "000000001_00010": SMALL, "000000001_00011": SMALL });

    const result = await imageReadTool({ imageId: "000000001_00009", imageCount: 3 }, LOCAL);

    expect(result.map((c) => c.type)).toEqual(["image", "text", "image", "text", "image", "text"]);
    expect(metas(result).map((m) => [m.imageId, m.previousImageId, m.nextImageId])).toEqual([
      ["000000001_00009", "000000001_00008", "000000001_00010"],
      ["000000001_00010", "000000001_00009", "000000001_00011"],
      ["000000001_00011", "000000001_00010", "000000001_00012"],
    ]);
    expect(metas(result).map((m) => m.url)).toEqual([
      "https://familysearch.org/das/v2/dgs:000000001_00009/dist.jpg",
      "https://familysearch.org/das/v2/dgs:000000001_00010/dist.jpg",
      "https://familysearch.org/das/v2/dgs:000000001_00011/dist.jpg",
    ]);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("looks up each page's image ARK", async () => {
    servePages({ "000000001_00009": SMALL, "000000001_00010": SMALL });
    mockedLookUpFilmImageArk.mockImplementation(async (id: string) =>
      id === "000000001_00010" ? "ark:/61903/3:1:ABCD-EFGH-JKLM" : undefined,
    );

    const result = await imageReadTool({ imageId: "000000001_00009", imageCount: 2 }, LOCAL);

    expect(mockedLookUpFilmImageArk.mock.calls.map((call) => call[0]).sort()).toEqual([
      "000000001_00009",
      "000000001_00010",
    ]);
    expect(metas(result).map((m) => m.imageArk)).toEqual([undefined, "ark:/61903/3:1:ABCD-EFGH-JKLM"]);
  });

  it("holds the pages together to one read's byte cap, each to its share", async () => {
    const page = noiseJpeg(560, 560);
    const share = Math.floor(MAX_INLINE_IMAGE_BYTES / 3);
    // The page fits a single read as fetched, but not its share of three.
    expect(page.length).toBeGreaterThan(share);
    expect(page.length).toBeLessThanOrEqual(MAX_INLINE_IMAGE_BYTES);
    servePages({ "000000001_00009": page, "000000001_00010": page, "000000001_00011": page });

    const single = await imageReadTool({ imageId: "000000001_00009" }, LOCAL);
    expect(meta(single).sizeBytes).toBe(page.length);

    const result = await imageReadTool({ imageId: "000000001_00009", imageCount: 3 }, LOCAL);
    const sizes = result
      .filter((c) => c.type === "image")
      .map((c) => Buffer.from((c as { data: string }).data, "base64").length);
    expect(sizes).toHaveLength(3);
    for (const size of sizes) expect(size).toBeLessThanOrEqual(share);
    expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(MAX_INLINE_IMAGE_BYTES);
    expect(metas(result).map((m) => m.sizeBytes)).toEqual(sizes);
  }, 30_000);

  it("names a page that cannot be read in its place, and goes on to the pages after it", async () => {
    servePages({ "000000001_00009": SMALL, "000000001_00011": SMALL });

    const result = await imageReadTool({ imageId: "000000001_00009", imageCount: 3 }, LOCAL);

    expect(result.map((c) => c.type)).toEqual(["image", "text", "text", "image", "text"]);
    const [first, gap, last] = metas(result);
    expect(first.imageId).toBe("000000001_00009");
    expect(gap).toEqual({
      notRead: "000000001_00010",
      previousImageId: "000000001_00009",
      nextImageId: "000000001_00011",
      reason: expect.stringMatching(/404.*No image 000000001_00010/),
    });
    expect(last).toMatchObject({ imageId: "000000001_00011", nextImageId: "000000001_00012" });
  });

  it("gives a failed last page its nextImageId, so the read goes on past the pages asked for", async () => {
    servePages({ "000000001_00009": SMALL, "000000001_00010": SMALL });

    const result = await imageReadTool({ imageId: "000000001_00009", imageCount: 3 }, LOCAL);

    expect(result.map((c) => c.type)).toEqual(["image", "text", "image", "text", "text"]);
    const gap = metas(result)[2];
    expect(gap).toMatchObject({ notRead: "000000001_00011", nextImageId: "000000001_00012" });
  });

  it("throws the first page's error without waiting for the pages after it", async () => {
    mockFetch.mockImplementation(async (url: string) =>
      url.includes("_00009/")
        ? { ok: false, status: 404, statusText: "Not Found", headers: { get: () => null }, text: async () => "" }
        : new Promise(() => {}),
    );
    const outcome = await Promise.race([
      imageReadTool({ imageId: "000000001_00009", imageCount: 3 }, LOCAL).then(
        () => "answered",
        (e: Error) => e.message,
      ),
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 2_000)),
    ]);
    expect(outcome).toMatch(/No image 000000001_00009/);
  });

  it("refuses an imageId with no image id after it", async () => {
    await expect(
      imageReadTool({ imageId: "000000001_99999999999999999999", imageCount: 2 }, LOCAL),
    ).rejects.toThrow(/has no image id after it/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("throws the first page's error, as a single read does", async () => {
    servePages({ "000000001_00010": SMALL });
    await expect(imageReadTool({ imageId: "000000001_00009", imageCount: 2 }, LOCAL)).rejects.toThrow(
      /No image 000000001_00009/,
    );
  });

  it("with imageCount 1 answers as a read without it", async () => {
    servePages({ "000000001_00009": SMALL });
    const plain = await imageReadTool({ imageId: "000000001_00009" }, LOCAL);
    const one = await imageReadTool({ imageId: "000000001_00009", imageCount: 1 }, LOCAL);
    expect(one).toEqual(plain);
  });

  it.each([
    [0, "0"],
    [4, "4"],
    [1.5, "1.5"],
    ["2", '"2"'],
    [null, "null"],
    [Number.NaN, "NaN"],
  ] as Array<[unknown, string]>)("refuses imageCount %j without fetching, naming what it got", async (imageCount, shown) => {
    await expect(
      imageReadTool({ imageId: "000000001_00009", imageCount: imageCount as number }, LOCAL),
    ).rejects.toThrow(`imageCount needs a whole number from 1 to 3. Received ${shown}.`);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    [{ ark: "ark:/61903/3:1:33S7-9R5N-9TMG", imageCount: 2 }, /needs imageId/],
    [{ imageId: "000000001_00009", crop: { left: 0, top: 0, right: 0.5, bottom: 1 }, imageCount: 2 }, /crop, pages or offset/],
    [{ imageId: "000000001_00009", pages: { first: 1 }, imageCount: 2 }, /crop, pages or offset/],
    [{ imageId: "000000001_00009", offset: 0, imageCount: 2 }, /crop, pages or offset/],
    [{ imageId: "000000001_00009", offset: 500, imageCount: 3 }, /crop, pages or offset/],
    [{ imageId: "000000001_00009", ark: "ark:/61903/3:1:33S7-9R5N-9TMG", imageCount: 2 }, /exactly one/],
  ] as Array<[ImageReadInput, RegExp]>)("refuses %j without fetching", async (input, message) => {
    await expect(imageReadTool(input, LOCAL)).rejects.toThrow(message);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
