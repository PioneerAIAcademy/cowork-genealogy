import { LOCAL, connectorPrincipal } from "../../src/auth/principal.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import jpeg from "jpeg-js";

vi.mock("../../src/auth/refresh.js", () => ({
  getValidToken: vi.fn(),
}));

import { imageReadTool, type ImageReadInput } from "../../src/tools/image-read.js";
import { getValidToken } from "../../src/auth/refresh.js";
import { BROWSER_USER_AGENT } from "../../src/constants.js";

const mockedGetValidToken = vi.mocked(getValidToken);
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
