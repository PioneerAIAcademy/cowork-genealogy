import { LOCAL, connectorPrincipal } from "../../src/auth/principal.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, mkdir, writeFile, readdir, utimes } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

// Mock the config getters (key + model) and the shared FS-image fetch. The
// real resolveFsImageInput is kept (partial mock) so input validation and
// ark/imageId resolution are exercised for real.
const getOpenRouterApiKeyMock = vi.hoisted(() => vi.fn());
const getOpenRouterModelMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/auth/config.js", () => ({
  getOpenRouterApiKey: getOpenRouterApiKeyMock,
  getOpenRouterModel: getOpenRouterModelMock,
}));

const fetchFsImageBytesMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/utils/fs-image-fetch.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/utils/fs-image-fetch.js")>();
  return { ...actual, fetchFsImageBytes: fetchFsImageBytesMock };
});

// The image-group lookup (the page's image name and its place) asks FamilySearch
// over the stubbed fetch; it is stubbed itself so it never takes an OpenRouter
// response. No name and no place by default.
const imageGroupLookupMock = vi.hoisted(() => vi.fn());
const imageNameMock = vi.hoisted(() => vi.fn());
// A rejection a vi.fn returns is always marked handled (the spy records how it
// settled), so the one test of an unhandled lookup rejection returns it from
// this plain function instead.
const lookupRejection = vi.hoisted(() => ({ next: null as Error | null }));
vi.mock("../../src/utils/image-group.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/image-group.js")>();
  return {
    ...actual,
    imageGroupLookup: (...args: Parameters<typeof actual.imageGroupLookup>) => {
      const rejection = lookupRejection.next;
      lookupRejection.next = null;
      return rejection ? Promise.reject(rejection) : imageGroupLookupMock(...args);
    },
    imageName: imageNameMock,
  };
});

// A transparent spy on runOcr (issue #3996's connector time-budget tests):
// forwards to the real implementation (so every existing test's OCR behavior
// over the stubbed OpenRouter fetch is unchanged) while recording the
// `timeoutMs` the tool actually computed and passed down.
const runOcrSpy = vi.hoisted(() => vi.fn());
vi.mock("../../src/utils/ocr.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/ocr.js")>();
  return {
    ...actual,
    runOcr: (req: Parameters<typeof actual.runOcr>[0]) => {
      runOcrSpy(req);
      return actual.runOcr(req);
    },
  };
});

import {
  imageTranscribeTool,
  MAX_OCR_INPUT_BYTES,
  sniffContentType,
} from "../../src/tools/image-transcribe.js";
import { imageTranscribeMcpTool, imageTranscribeToolSchema } from "../../src/tools/image-transcribe-mcp.js";
import { researchLogAppend } from "../../src/tools/research-log-append.js";
import {
  gcUnreferencedImages,
  sourceImageCapState,
  __clearTruncatedSourceImagesForTests,
} from "../../src/utils/image-store.js";
import {
  configureTranscriptionCap,
  withTranscriptionSlot,
  __resetTranscriptionSlotsForTests,
  OCR_TIMEOUT_MS,
} from "../../src/utils/ocr.js";
import { __clearImageBrowseMemoryForTests } from "../../src/utils/browse-budget.js";
import { compactImageTranscribeAnswer } from "../../src/utils/staged-compaction.js";
import { imageReadTool } from "../../src/tools/image-read.js";
import {
  runWithProjectStore,
  unboundProjectStore,
  type ProjectStore,
} from "../../src/store/project-store.js";
import type { ImageTranscribeInput, ImageTranscribeResult } from "../../src/types/image-transcribe.js";
import { backingStore, fileStoreOnly } from "../helpers/store-backend.js";

/** The tool's return is `ImageTranscribeResult | NoProjectResult` (#2048); every
 *  test here expects a transcription, so the no-project arm is a failure. */
async function transcribe(
  ...args: Parameters<typeof imageTranscribeTool>
): Promise<ImageTranscribeResult> {
  const r = await imageTranscribeTool(...args);
  return r;
}

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const MODEL = "google/gemini-3.7-flash";

// `finishReason` is the OpenAI-normalized top-level field; pass
// `nativeFinishReason` to also stub the provider's un-normalized field (the
// case a provider like Gemini surfaces, or a model that only sets the native
// one). Omit it to leave native_finish_reason absent.
function mockOpenRouterOk(
  content: string | null,
  finishReason: string | null = "stop",
  nativeFinishReason?: string | null
) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => ({
      choices: [
        {
          message: { content },
          finish_reason: finishReason,
          ...(nativeFinishReason !== undefined
            ? { native_finish_reason: nativeFinishReason }
            : {}),
        },
      ],
    }),
    text: async () => "",
  });
}

// Stub a raw OpenRouter body (e.g. an empty `choices` array) for edge cases the
// content/finish_reason helper cannot express.
function mockOpenRouterRaw(body: unknown) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    status: 200,
    statusText: "OK",
    json: async () => body,
    text: async () => "",
  });
}

function mockOpenRouterStatus(status: number, body = "") {
  mockFetch.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    statusText: `HTTP ${status}`,
    json: async () => ({}),
    text: async () => body,
  });
}

beforeEach(() => {
  // The image cap's in-process count is module-level and survives across it()
  // blocks; a vi mock reset does not clear it, so reset it explicitly or the cap
  // tests become order-dependent.
  __clearImageBrowseMemoryForTests();
  __clearTruncatedSourceImagesForTests();
  mockFetch.mockReset();
  getOpenRouterApiKeyMock.mockReset();
  getOpenRouterModelMock.mockReset();
  fetchFsImageBytesMock.mockReset();
  runOcrSpy.mockReset();
  getOpenRouterApiKeyMock.mockResolvedValue("test-key");
  getOpenRouterModelMock.mockResolvedValue(MODEL);
  fetchFsImageBytesMock.mockResolvedValue({
    bytes: new Uint8Array([1, 2, 3]),
    contentType: "image/jpeg",
    sizeBytes: 3,
  });
  imageGroupLookupMock.mockReset();
  imageGroupLookupMock.mockResolvedValue({ imageId: null, place: null });
  imageNameMock.mockReset();
  imageNameMock.mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("imageTranscribeTool — request + happy path", () => {
  it("POSTs the image to OpenRouter with the OCR prompt, model, temperature 0, and data_collection deny", async () => {
    mockOpenRouterOk("Johann Schreck, b. 1801, Bayern");

    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");

    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-key");

    const body = JSON.parse(init.body as string);
    expect(body.model).toBe(MODEL);
    expect(body.temperature).toBe(0);
    expect(body.provider).toEqual({ data_collection: "deny" });

    const parts = body.messages[0].content as Array<{
      type: string;
      image_url?: { url: string };
    }>;
    const imagePart = parts.find((p) => p.type === "image_url");
    expect(imagePart?.image_url?.url).toMatch(/^data:image\/jpeg;base64,/);

    expect(result.transcription).toBe("Johann Schreck, b. 1801, Bayern");
    expect(result.viewerUrl).toBe(
      "https://www.familysearch.org/search/film/004884748?i=2612"
    );
    expect(result.metadata).toEqual({
      imageId: "004884748_02613",
      contentType: "image/jpeg",
      model: MODEL,
      sizeBytes: 3,
    });
    expect(result.found).toBeUndefined();
  });

  it("saves the scan under images/ and returns imageRef when projectPath is given", async () => {
    mockOpenRouterOk("Johann Schreck");
    const dir = await mkdtemp(join(tmpdir(), "imgt-"));
    try {
      const result = await transcribe({
        imageId: "004884748_02613",
        projectPath: dir,
      }, LOCAL);
      expect(result.imageRef).toBe("images/004884748_02613.jpg");
      const saved = await readFile(join(dir, "images", "004884748_02613.jpg"));
      expect(saved.length).toBe(3); // the 3 mocked fetch bytes
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("transcribes a PDF memory artifact but REFUSES to retain it", async () => {
    // person_read's caller already refuses this (person-read.ts, `retain`), but
    // this tool is reachable straight from the LLM -- projectPath is on its own
    // schema and application/pdf is newly accepted for memoryShape -- and it is
    // exactly the call a budget-skipped memory's note invites. Retaining would
    // write PDF bytes to images/<key>.jpg: unreadable to the viewer, and
    // mis-swept by a GC that globs *.jpg. The TEXT is still the point, so it
    // must still come back.
    fetchFsImageBytesMock.mockResolvedValue({
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), // %PDF
      contentType: "application/pdf",
      sizeBytes: 4,
      resolvedUrl: "https://sg30p0.familysearch.org/x/dist.pdf",
    });
    mockOpenRouterOk("Last will and testament of Almon Clegg");
    const dir = await mkdtemp(join(tmpdir(), "imgt-pdf-"));
    try {
      const result = await transcribe({
        memoryArtifactUrl: "https://sg30p0.familysearch.org/x/dist.pdf",
        projectPath: dir,
      }, LOCAL);
      expect(result.transcription).toContain("Last will and testament");
      expect(result.imageRef).toBeUndefined();
      await expect(readFile(join(dir, "images", "x.jpg"))).rejects.toThrow();
      // The text is still staged, with no scan for extraction_append to cite.
      const envelope = JSON.parse(await readFile(join(dir, result.staged!.resultsRef), "utf8"));
      expect(envelope.payload.results[0].transcription).toContain("Last will and testament");
      expect(envelope.payload.results[0]).not.toHaveProperty("image_ref");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("omits imageRef when projectPath is not given", async () => {
    mockOpenRouterOk("Johann Schreck");
    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);
    expect(result.imageRef).toBeUndefined();
  });

  it("reports ark (not imageId) in metadata for ark input", async () => {
    mockOpenRouterOk("some text");
    const result = await transcribe({
      ark: "ark:/61903/3:1:3Q9M-CSNL-S98H-M",
    }, LOCAL);
    expect(result.metadata.ark).toBe("ark:/61903/3:1:3Q9M-CSNL-S98H-M");
    expect(result.metadata.imageId).toBeUndefined();
  });
});

describe("imageTranscribeTool — ark URL query-param forwarding", () => {
  // Wiring test: the URL-computation logic itself (forwarding i=/cc=/
  // groupId=, dropping irrelevant params, offering a fallback) is covered
  // directly against resolveFsImageInput in
  // tests/utils/fs-image-fetch.test.ts. fetchFsImageBytes is mocked here
  // (not `fetch`), so the retry-on-non-image-response logic itself isn't
  // observable at this level — this only confirms imageTranscribeTool
  // destructures fallbackUrl from resolveFsImageInput and threads it through
  // as fetchFsImageBytes's second argument, the same way image-read.ts does.
  it("passes both the resolved URL and its fallback through to fetchFsImageBytes", async () => {
    mockOpenRouterOk("some text");
    const url =
      "https://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X?lang=en&i=112&cc=1858355&groupId=1858355";

    const result = await transcribe({ ark: url }, LOCAL);

    expect(fetchFsImageBytesMock.mock.calls[0]).toEqual([
      "https://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X?i=112&cc=1858355&groupId=1858355",
      "https://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X",
      LOCAL,
      // memoryShape — false for an ark, so the artifact content-type widening
      // and the no-token path stay off for every pre-existing caller.
      false,
      // opts — empty for a LOCAL/non-connector caller (#3996): the connector
      // time budget never applies here.
      {},
    ]);
    expect(result.viewerUrl).toBe(
      "https://www.familysearch.org/ark:/61903/3:1:9392-9ZVZ-X?i=112&cc=1858355&groupId=1858355",
    );
  });

  it("fetches an unprefixed XXXX-XXXX-XXXX-X id as its 3:1: resolver URL", async () => {
    mockOpenRouterOk("some text");

    await transcribe({ ark: "3QS7-89Q6-89S6-Y" }, LOCAL);

    expect(fetchFsImageBytesMock.mock.calls[0]).toEqual([
      "https://www.familysearch.org/ark:/61903/3:1:3QS7-89Q6-89S6-Y",
      undefined,
      LOCAL,
      false,
      {},
    ]);
  });
});

describe("imageTranscribeTool — lookingFor (second text-only call, issue #3718)", () => {
  it("keeps lookingFor OUT of the OCR prompt and derives found from a second, text-only call", async () => {
    mockOpenRouterOk("Row 1: Anna\nRow 2: Schreck family"); // the OCR read
    mockOpenRouterOk("FOUND"); // the found check
    const result = await transcribe({
      imageId: "004884748_02613",
      lookingFor: "Schreck",
    }, LOCAL);
    expect(result.found).toBe("FOUND");
    expect(result.transcription).toBe("Row 1: Anna\nRow 2: Schreck family");

    expect(mockFetch).toHaveBeenCalledTimes(2);
    // First call: the OCR read — image attached, NO caller content in the
    // prompt (a hinted name primes the read to return it in rows the page does
    // not have — measured 5/5 primed vs 0/5 unprimed, spec §5.3.1).
    const ocrBody = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    const ocrParts = ocrBody.messages[0].content as Array<{ type: string; text?: string }>;
    expect(ocrParts.some((p) => p.type === "image_url")).toBe(true);
    expect(ocrParts[0].text).not.toContain("Schreck");
    expect(ocrParts[0].text).not.toContain("FOUND");
    // Second call: text-only — the key and the transcription, no image part.
    const checkBody = JSON.parse((mockFetch.mock.calls[1] as [string, RequestInit])[1].body as string);
    const checkParts = checkBody.messages[0].content as Array<{ type: string; text?: string }>;
    expect(checkParts.some((p) => p.type === "image_url")).toBe(false);
    expect(checkParts[0].text).toContain('"Schreck"');
    expect(checkParts[0].text).toContain("Row 2: Schreck family");
    expect(checkBody.model).toBe(MODEL);
    expect(checkBody.temperature).toBe(0);
    expect(checkBody.provider).toEqual({ data_collection: "deny" });
  });

  it("sets found=NOT FOUND from the second call's marker", async () => {
    mockOpenRouterOk("Row 1: Anna\nRow 2: Weber");
    mockOpenRouterOk("NOT FOUND");
    const result = await transcribe({
      imageId: "004884748_02613",
      lookingFor: "Schreck",
    }, LOCAL);
    expect(result.found).toBe("NOT FOUND");
  });

  it("runs the found check on what is left of the caller's budget, never a fresh one", async () => {
    mockOpenRouterOk("Row 1: Anna\nRow 2: Schreck family");
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      statusText: "Too Many Requests",
      headers: new Headers({ "retry-after": "6" }),
      json: async () => ({}),
      text: async () => "",
    });
    mockOpenRouterOk("FOUND");
    const result = await transcribe(
      { imageId: "004884748_02613", lookingFor: "Schreck" },
      LOCAL,
      { ocrTimeoutMs: 5_000 },
    );
    expect(result.found).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  }, 15_000);

  it("does not spoof found from the check reply's body text — only its final-line marker counts", async () => {
    mockOpenRouterOk("Entry: infant found abandoned, no surname given.");
    mockOpenRouterOk("An infant was found abandoned, but the page names no Schreck anywhere.");
    const result = await transcribe({
      imageId: "004884748_02613",
      lookingFor: "Schreck",
    }, LOCAL);
    expect(result.found).toBeUndefined();
  });

  it("omits found — transcription intact — when the second call fails", async () => {
    mockOpenRouterOk("Row 1: Anna\nRow 2: Schreck family");
    mockOpenRouterStatus(500, "upstream error");
    const result = await transcribe({
      imageId: "004884748_02613",
      lookingFor: "Schreck",
    }, LOCAL);
    expect(result.found).toBeUndefined();
    expect(result.transcription).toBe("Row 1: Anna\nRow 2: Schreck family");
  });

  it("makes no second call when lookingFor is absent", async () => {
    mockOpenRouterOk("Row 1: Anna");
    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);
    expect(result.found).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("imageTranscribeTool — output-cap truncation (#1974, spec §6.2)", () => {
  it("flags a finish_reason=length read as truncated with a tool-voiced notice", async () => {
    mockOpenRouterOk("Row 1: Anna\nRow 2: partway down the pag", "length");
    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);
    expect(result.truncated).toBe(true);
    expect(result.truncationNotice).toMatch(/INCOMPLETE/i);
    // The transcription stays verbatim — the notice is a sibling field, never
    // spliced into the OCR text (would re-create the #1975 prose/OCR blend).
    expect(result.transcription).toBe("Row 1: Anna\nRow 2: partway down the pag");
    expect(result.transcription).not.toMatch(/INCOMPLETE/i);
  });

  it("does not flag a finish_reason=stop read as truncated", async () => {
    mockOpenRouterOk("Row 1: Anna\nRow 2: Schreck family");
    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);
    expect(result.truncated).toBeUndefined();
    expect(result.truncationNotice).toBeUndefined();
  });

  it("skips the found check on a truncated read — a half-read page is never a clean NOT FOUND", async () => {
    mockOpenRouterOk("Row 1: Weber\nRow 2: Braun", "length");
    const result = await transcribe({
      imageId: "004884748_02613",
      lookingFor: "Schreck",
    }, LOCAL);
    expect(result.truncated).toBe(true);
    expect(result.found).toBeUndefined();
    // The second call is not merely ignored — it is never made.
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("sends an explicit max_tokens so the cap is ours and reproducible", async () => {
    mockOpenRouterOk("Row 1: Anna");
    await transcribe({ imageId: "004884748_02613" }, LOCAL);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.max_tokens).toBe(16000);
  });

  it("catches a cap that a provider surfaces only under native_finish_reason (MAX_TOKENS)", async () => {
    // Top-level finish_reason is "stop"; the cap shows up as the provider's
    // native "MAX_TOKENS". Detection must still flag it.
    mockOpenRouterOk("Row 1: Anna\nRow 2: cut off", "stop", "MAX_TOKENS");
    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);
    expect(result.truncated).toBe(true);
    expect(result.truncationNotice).toMatch(/INCOMPLETE/i);
  });

  it("catches a native_finish_reason=length even when top-level is stop", async () => {
    mockOpenRouterOk("Row 1: Anna\nRow 2: cut off", "stop", "length");
    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);
    expect(result.truncated).toBe(true);
  });

  it("matches cap markers case-insensitively across both fields (lowercase max_tokens, top-level MAX_TOKENS)", async () => {
    // A model reachable via the openRouterModel override may spell the marker
    // differently or set it on the top-level field. Both must still be caught.
    mockOpenRouterOk("Row 1: Anna\nRow 2: cut", "stop", "max_tokens");
    const lower = await transcribe({ imageId: "004884748_02613" }, LOCAL);
    expect(lower.truncated).toBe(true);

    mockOpenRouterOk("Row 1: Anna\nRow 2: cut", "MAX_TOKENS");
    const topCap = await transcribe({ imageId: "004884748_02613" }, LOCAL);
    expect(topCap.truncated).toBe(true);
  });

  it("does not flag when neither field marks a cap, even with a native stop reason present", async () => {
    mockOpenRouterOk("Row 1: Anna\nRow 2: Schreck family", "stop", "STOP");
    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);
    expect(result.truncated).toBeUndefined();
  });

  it("does not flag a finish_reason=null read as truncated (@yinkid28)", async () => {
    // The type allows string | null; OpenRouter can send null. null !== any
    // marker, so this must read as a complete, non-truncated success.
    mockOpenRouterOk("Row 1: Anna\nRow 2: Schreck family", null);
    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);
    expect(result.truncated).toBeUndefined();
    expect(result.found).toBeUndefined();
  });

  it("withholds found from the staged element too on a truncated read, and the digest never carries it (@yinkid28)", async () => {
    // The NOT-FOUND suppression is the harm case, but the withhold must reach
    // every surface a caller triages on — the staged element, not only the
    // top-level field. The digest carries no markers at all.
    mockOpenRouterOk("Row 1: Schreck family", "length");
    const dir = await mkdtemp(join(tmpdir(), "imgt-trunc-found-"));
    try {
      const result = await transcribe({
        imageId: "004884748_02613",
        lookingFor: "Schreck",
        projectPath: dir,
      }, LOCAL);
      expect(result.truncated).toBe(true);
      expect(result.found).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(result.digest).not.toHaveProperty("found");
      expect(result.digest).not.toHaveProperty("truncated");
      const envelope = JSON.parse(await readFile(join(dir, result.staged!.resultsRef), "utf8"));
      expect(envelope.payload.results[0]).not.toHaveProperty("found");
      expect(envelope.payload.results[0].truncated).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("throws an empty-cap-aware error when a cap binds with no content, never shipping truncated beside empty text (spec §5.6/§6.2)", async () => {
    // A reasoning-capable model can spend the whole budget before emitting
    // content: finish_reason "length" with empty content. This must throw (a
    // zero-content read has nothing to return) but name the cap so the caller
    // learns a budget bound, not an unreadable scan.
    mockOpenRouterOk("", "length", "MAX_TOKENS");
    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/output-token limit/i);
  });

  it("still throws the plain empty error when content is empty and no cap fired", async () => {
    mockOpenRouterOk("", "stop");
    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/empty transcription/i);
  });

  it("throws the empty error on an empty choices array (@yinkid28)", async () => {
    mockOpenRouterRaw({ choices: [] });
    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/empty transcription/i);
  });

  it("truncationNotice pins the safety meaning: remainder UNREAD/not-blank and no absence inference (not just the keyword)", async () => {
    mockOpenRouterOk("Row 1: Anna\nRow 2: cut off", "length");
    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);
    const notice = result.truncationNotice ?? "";
    // Required claims.
    expect(notice).toMatch(/unread/i);
    expect(notice).toMatch(/not\s+blank/i);
    expect(notice).toMatch(/not\s+treat\s+any\s+target\s+as\s+absent/i);
    // Forbid the LICENSING construction, not a keyword (@clack391): this fails a
    // notice that appends "it is safe to record a negative finding" while still
    // passing a STRICTER one ("do not record a negative finding from it").
    expect(notice).not.toMatch(
      /\b(safe|safely|okay|fine|acceptable|permissible)\b[^.]{0,40}\b(record|treat|assume|conclude)\b/i
    );
  });

  it("does not crash on a non-string finish_reason — a complete read survives (@yinkid28 W5)", async () => {
    // finish_reason arrives via an unchecked cast; a number/object must not
    // throw in marksCap and misfile a successful read as an error.
    for (const bad of [0, true, {}, ["length"]] as unknown[]) {
      mockOpenRouterRaw({
        choices: [{ message: { content: "Row 1: Anna" }, finish_reason: bad }],
      });
      const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);
      expect(result.truncated).toBeUndefined();
      expect(result.transcription).toBe("Row 1: Anna");
    }
  });
});

describe("imageTranscribeTool — records the truncation cap at the call site (#2457)", () => {
  // Pins the cross-tool link the feature rests on: image_transcribe must record
  // the cap against the persisted image so research_append can derive
  // transcription_truncated. Every other test of this feature calls
  // recordImageReadCap directly; this one drives it through the tool, so deleting
  // or inverting the call at image-transcribe.ts fails here rather than nowhere.
  it("a capped read that persists an image records the cap under its imageRef", async () => {
    mockOpenRouterOk("Row 1: Anna\nRow 2: partway down the pag", "length");
    const dir = await mkdtemp(join(tmpdir(), "imgt-cap-"));
    try {
      const result = await transcribe({
        imageId: "004884748_02613",
        projectPath: dir,
      }, LOCAL);
      expect(result.truncated).toBe(true);
      expect(result.imageRef).toBe("images/004884748_02613.jpg");
      // The join research_append performs at the write boundary must now hit.
      expect(sourceImageCapState(dir, result.imageRef!)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an uncapped read records nothing — the image is absent from the add-only cap set (#2457 rulings, C 2026-09-21)", async () => {
    mockOpenRouterOk("Row 1: Anna\nRow 2: Schreck family");
    const dir = await mkdtemp(join(tmpdir(), "imgt-nocap-"));
    try {
      const result = await transcribe({
        imageId: "004884748_02613",
        projectPath: dir,
      }, LOCAL);
      expect(result.truncated).toBeUndefined();
      expect(result.imageRef).toBe("images/004884748_02613.jpg");
      // Add-only: a whole read adds nothing, so the image is not in the set and
      // sourceImageCapState reads false; the derivation persists no marker.
      expect(sourceImageCapState(dir, result.imageRef!)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("is sticky-true through the tool: a capped read then a narrower uncapped read of the same image stays partial (#2457 B1 ruling 2026-09-19)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "imgt-sticky-"));
    try {
      // Read 1: capped.
      mockOpenRouterOk("Row 1: Anna\nRow 2: partway down the pag", "length");
      const r1 = await transcribe({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
      expect(r1.truncated).toBe(true);
      expect(sourceImageCapState(dir, r1.imageRef!)).toBe(true);
      // Read 2: same image, uncapped this time (the provider is not
      // deterministic) — being add-only it records nothing, so it cannot clear
      // read 1's partial. The lookingFor adds the text-only found check.
      mockOpenRouterOk("Anna");
      mockOpenRouterOk("FOUND");
      const r2 = await transcribe({ imageId: "004884748_02613", lookingFor: "Anna", projectPath: dir }, LOCAL);
      expect(r2.truncated).toBeUndefined();
      expect(sourceImageCapState(dir, r2.imageRef!)).toBe(true); // sticky — still partial
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("imageTranscribeTool — key / auth errors", () => {
  it("throws the no-key error and calls neither fetch when no key", async () => {
    getOpenRouterApiKeyMock.mockRejectedValueOnce(
      new Error(
        "No OpenRouter API key is configured. Tell the user to add their key to config.json."
      )
    );
    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/No OpenRouter API key/);
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("maps a 401 to a re-configure instruction", async () => {
    mockOpenRouterStatus(401);
    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/rejected \(401\)/);
  });

  it("sends the 401 to where the key is set, never to the chat", async () => {
    mockOpenRouterStatus(401);
    const message = await transcribe({
      imageId: "004884748_02613",
    }, LOCAL).then(
      () => "",
      (e: unknown) => (e instanceof Error ? e.message : String(e))
    );
    // The rejected key is replaced in the extension's settings or config.json,
    // so the instruction must name both and must not route a fresh key through
    // a tool call.
    expect(message).toContain("Desktop app → Extensions → Genealogy Research → Configure");
    expect(message).toContain("~/.familysearch-mcp/config.json");
    expect(message).not.toMatch(/configure_openrouter/i);
    expect(message).not.toMatch(/\b(?:ask|paste|send|share|enter)\b/i);
  });

  it("maps a 402 to an out-of-credits message", async () => {
    mockOpenRouterStatus(402);
    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/out of credits \(402\)/);
  });
});

describe("imageTranscribeTool — OpenRouter failures", () => {
  it("throws a clean error on a non-2xx response", async () => {
    mockOpenRouterStatus(500, "upstream boom");
    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/OpenRouter OCR failed: 500/);
  });

  it("throws a friendly error when OpenRouter is unreachable", async () => {
    mockFetch.mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/Could not reach OpenRouter/);
  });

  // #1594: one bounded retry on a TRANSPORT failure. On the run that motivated
  // it, two consecutive losses led the agent to declare the OCR route
  // "network-unreachable in this environment", abandon images for the rest of
  // the run, and conclude from an indexed namesake instead.
  it("retries a transport failure once and returns the retry's transcription", async () => {
    mockFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
    mockOpenRouterOk("Anno 1762, Henckelstorp");

    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);

    expect(result.transcription).toBe("Anno 1762, Henckelstorp");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("retries at most once, and says so when the retry also fails", async () => {
    mockFetch.mockRejectedValue(new TypeError("fetch failed"));
    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/Could not reach OpenRouter \(2 attempts\)/);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  // The budget objection that kept a retry out until now: a timeout has already
  // spent OCR_TIMEOUT_MS, so re-attempting doubles the worst case. A transport
  // failure never reached OpenRouter and costs nothing. Only the latter retries.
  it("does NOT retry a timeout — that would double the worst-case budget", async () => {
    const timeout = new Error("The operation was aborted due to timeout");
    timeout.name = "TimeoutError";
    mockFetch.mockRejectedValue(timeout);

    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/timed out after 180000ms/);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  // #1594: Node's `fetch failed` hides the socket code on `error.cause`; the
  // bare `.message` classifies nothing. The thrown message must carry the code.
  it("surfaces the socket-level cause code hidden on error.cause (#1594)", async () => {
    const cause = Object.assign(new Error("read ECONNRESET"), {
      code: "ECONNRESET",
    });
    const fetchFailed = Object.assign(new TypeError("fetch failed"), { cause });
    // Both attempts: the code must survive the retry into the final message, or
    // the classification this carries is lost exactly when it is needed.
    mockFetch.mockRejectedValue(fetchFailed);
    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/Could not reach OpenRouter.*ECONNRESET/s);
  });

  // A DNS failure arrives as an AggregateError whose member carries the code.
  it("flattens an AggregateError cause to surface ENOTFOUND (#1594)", async () => {
    const member = Object.assign(new Error("getaddrinfo ENOTFOUND openrouter.ai"), {
      code: "ENOTFOUND",
    });
    const cause = new AggregateError([member], "");
    const fetchFailed = Object.assign(new TypeError("fetch failed"), { cause });
    mockFetch.mockRejectedValue(fetchFailed);
    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/Could not reach OpenRouter.*ENOTFOUND/s);
  });

  it("throws rather than fabricate on empty OCR content", async () => {
    mockOpenRouterOk("   ");
    await expect(
      transcribe({ imageId: "004884748_02613" }, LOCAL)
    ).rejects.toThrow(/empty transcription/i);
  });
});

describe("imageTranscribeTool — input validation", () => {
  it("rejects when neither imageId nor ark is given (before any fetch)", async () => {
    await expect(transcribe({}, LOCAL)).rejects.toThrow(
      /image_transcribe requires one of imageId, ark, memoryArtifactUrl, or file/
    );
    expect(getOpenRouterApiKeyMock).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects when both imageId and ark are given", async () => {
    await expect(
      transcribe({
        imageId: "004884748_02613",
        ark: "ark:/61903/3:1:3Q9M-CSNL-S98H-M",
      }, LOCAL)
    ).rejects.toThrow(/exactly one of imageId, ark, memoryArtifactUrl, or file — not imageId and ark/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("names the keys it received when none of them is an image input", async () => {
    await expect(
      transcribe(
        { imageUrl: "https://x.example/a.jpg", lookingFor: "Schreck" } as unknown as ImageTranscribeInput,
        LOCAL,
      ),
    ).rejects.toThrow(
      /image_transcribe requires one of imageId, ark, memoryArtifactUrl, or file \(.*\)\. Received keys: imageUrl, lookingFor\./,
    );
    await expect(transcribe({ imageArk: "" }, LOCAL)).rejects.toThrow(/Received keys: imageArk \(empty\)\./);
    await expect(transcribe(undefined as unknown as ImageTranscribeInput, LOCAL)).rejects.toThrow(
      /Received no keys\./,
    );
    expect(getOpenRouterApiKeyMock).not.toHaveBeenCalled();
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled();
  });
});

describe("imageTranscribeTool — imageArk (record_read's field) and query strings", () => {
  const ARK = "ark:/61903/3:1:3Q9M-CSNL-S98H-M";

  it("transcribes imageArk as ark, and reports it back as ark", async () => {
    mockOpenRouterOk("Johann Schreck");

    const result = await transcribe({ imageArk: ARK }, LOCAL);

    expect(fetchFsImageBytesMock).toHaveBeenCalledTimes(1);
    expect(fetchFsImageBytesMock.mock.calls[0][0]).toBe(`https://www.familysearch.org/${ARK}`);
    expect(result.transcription).toBe("Johann Schreck");
    expect(result.metadata.ark).toBe(ARK);
    expect(result.viewerUrl).toBe(`https://www.familysearch.org/${ARK}`);
  });

  it("reads record_read's ?cc= imageArk as it reads the same value under ark", async () => {
    mockOpenRouterOk("page");
    await transcribe({ imageArk: "ark:/61903/3:1:3Q9M-C9PT-V9Q2-2?cc=2363041" }, LOCAL);

    const [url, fallbackUrl] = fetchFsImageBytesMock.mock.calls[0];
    expect(url).toBe("https://www.familysearch.org/ark:/61903/3:1:3Q9M-C9PT-V9Q2-2?cc=2363041");
    expect(fallbackUrl).toBe("https://www.familysearch.org/ark:/61903/3:1:3Q9M-C9PT-V9Q2-2");
  });

  it("refuses ark and imageArk that name different images, before the key lookup or any fetch", async () => {
    await expect(
      transcribe({ ark: ARK, imageArk: "ark:/61903/3:1:3Q9M-C9PT-V9Q2-2" }, LOCAL),
    ).rejects.toThrow(/image_transcribe was given both ark .*, which do not name the same image/);
    expect(getOpenRouterApiKeyMock).not.toHaveBeenCalled();
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled();
  });

  it("reads the side carrying i= when ark and imageArk are one ARK, one of them bare", async () => {
    mockOpenRouterOk("page");
    await transcribe({ ark: ARK, imageArk: `${ARK}?i=4` }, LOCAL);

    const [url, fallbackUrl] = fetchFsImageBytesMock.mock.calls[0];
    expect(url).toBe(`https://www.familysearch.org/${ARK}?i=4`);
    expect(fallbackUrl).toBe(`https://www.familysearch.org/${ARK}`);
  });

  it("refuses an ark that is not a string, before the key lookup or any fetch", async () => {
    await expect(
      transcribe({ ark: 123, imageArk: ARK } as unknown as ImageTranscribeInput, LOCAL),
    ).rejects.toThrow(/image_transcribe was given an ark that is not a string \(a number\)/);
    expect(getOpenRouterApiKeyMock).not.toHaveBeenCalled();
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled();
  });

  it("counts imageArk as the ark form when checking for exactly one input", async () => {
    await expect(
      transcribe({ imageId: "004884748_02613", imageArk: ARK }, LOCAL),
    ).rejects.toThrow(/not imageId and ark/);
  });

  it("strips the query string from a DGS distribution URL and links the film viewer", async () => {
    mockOpenRouterOk("page");

    const result = await transcribe(
      { ark: "https://familysearch.org/das/v2/dgs:004884748_02613/dist.jpg?cc=2363041" },
      LOCAL,
    );

    expect(fetchFsImageBytesMock.mock.calls[0][0]).toBe(
      "https://familysearch.org/das/v2/dgs:004884748_02613/dist.jpg",
    );
    expect(result.viewerUrl).toBe("https://www.familysearch.org/search/film/004884748?i=2612");
  });
});

describe("imageTranscribeTool — hard image cap (#3010, spec §5.8)", () => {
  const GROUP = "004261111";
  const img = (seq: number) => `${GROUP}_${String(seq).padStart(5, "0")}`;
  let project: string;

  // A persistent OK OCR response: each transcribe consumes one fetch, and these
  // tests make many calls where the exact text does not matter.
  function mockOcrAlwaysOk(content = "page text") {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ choices: [{ message: { content } }] }),
      text: async () => "",
    });
  }

  beforeEach(async () => {
    project = await mkdtemp(join(tmpdir(), "imgt-cap-"));
    await writeFile(join(project, "research.json"), "{}");
    mockOcrAlwaysOk();
  });

  afterEach(async () => {
    await rm(project, { recursive: true, force: true });
  });

  async function readTwenty(projectPath: string) {
    for (let i = 1; i <= 20; i++) await transcribe({ imageId: img(i), projectPath }, LOCAL);
  }

  it("refuses the 21st distinct image before fetching it, naming the group, the link and the actions", async () => {
    await readTwenty(project);
    fetchFsImageBytesMock.mockClear();
    mockFetch.mockClear();

    const err = await imageTranscribeTool({ imageId: img(21), projectPath: project }, LOCAL).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toContain(GROUP);
    expect(msg).toContain("20 distinct images");
    expect(msg).toContain(`https://www.familysearch.org/search/film/${GROUP}?i=20`);
    expect(msg).toContain("partial");
    expect(msg).toContain("research_log_append");
    expect(msg).toContain("final summary");
    expect(msg).toContain("run volume_bisect first if you hold it, then read the narrowed range");
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("shares one count with image_read: 10 reads + 11 transcriptions, the 21st refuses", async () => {
    for (let i = 1; i <= 20; i++) {
      if (i % 2 === 0) await imageReadTool({ imageId: img(i), projectPath: project }, LOCAL);
      else await transcribe({ imageId: img(i), projectPath: project }, LOCAL);
    }
    fetchFsImageBytesMock.mockClear();
    await expect(imageTranscribeTool({ imageId: img(21), projectPath: project }, LOCAL)).rejects.toThrow(
      /Image cap reached/,
    );
    await expect(imageReadTool({ imageId: img(22), projectPath: project }, LOCAL)).rejects.toThrow(/Image cap reached/);
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled();
  });

  it("re-reading one of the first 20 still works, and an image read by both tools counts once", async () => {
    await imageReadTool({ imageId: img(1), projectPath: project }, LOCAL);
    await readTwenty(project);
    const again = await transcribe({ imageId: img(7), projectPath: project }, LOCAL);
    expect(again.transcription).toBe("page text");
  });

  it("still refuses after a restart: the count is read back from the project's log", async () => {
    await readTwenty(project);
    __clearImageBrowseMemoryForTests();
    await expect(imageTranscribeTool({ imageId: img(21), projectPath: project }, LOCAL)).rejects.toThrow(
      /Image cap reached/,
    );
    const log = await readFile(join(project, "results", "image-browse.jsonl"), "utf-8");
    const lines = log.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(20);
    expect(lines[0]).toMatchObject({ image_group: GROUP, image_id: img(1), tool: "image_transcribe" });
  });

  it("a re-read writes no second log line", async () => {
    await readTwenty(project);
    await transcribe({ imageId: img(3), projectPath: project }, LOCAL);
    const log = await readFile(join(project, "results", "image-browse.jsonl"), "utf-8");
    expect(log.trim().split("\n")).toHaveLength(20);
  });

  it("a failed log write never fails the read, and the in-process count still refuses", async () => {
    const real = backingStore();
    const failingAppend = Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
      appendText: async () => {
        throw new Error("S3 down");
      },
    }) as ProjectStore;
    await runWithProjectStore(failingAppend, async () => {
      await readTwenty(project);
      await expect(imageTranscribeTool({ imageId: img(21), projectPath: project }, LOCAL)).rejects.toThrow(
        /Image cap reached/,
      );
    });
    await expect(readFile(join(project, "results", "image-browse.jsonl"), "utf-8")).rejects.toThrow();
  });

  it("a failed fetch does not advance the count", async () => {
    for (let i = 1; i <= 19; i++) await transcribe({ imageId: img(i), projectPath: project }, LOCAL);
    fetchFsImageBytesMock.mockRejectedValueOnce(new Error("FamilySearch image fetch failed: 503"));
    await expect(imageTranscribeTool({ imageId: img(20), projectPath: project }, LOCAL)).rejects.toThrow(/503/);
    const r = await transcribe({ imageId: img(21), projectPath: project }, LOCAL);
    expect(r.transcription).toBe("page text");
  });

  it("the same group under a different projectPath starts fresh", async () => {
    await readTwenty(project);
    const other = await mkdtemp(join(tmpdir(), "imgt-cap-other-"));
    try {
      await writeFile(join(other, "research.json"), "{}");
      const r = await transcribe({ imageId: img(21), projectPath: other }, LOCAL);
      expect(r.transcription).toBe("page text");
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("does not carry the count to a different image group", async () => {
    await readTwenty(project);
    const r = await transcribe({ imageId: "999999999_00001", projectPath: project }, LOCAL);
    expect(r.transcription).toBe("page text");
  });

  it("an unreadable log line is skipped, and a non-project folder counts in memory without writing the log", async () => {
    await mkdir(join(project, "results"), { recursive: true });
    await writeFile(join(project, "results", "image-browse.jsonl"), "{not json\n");
    await readTwenty(project);
    await expect(imageTranscribeTool({ imageId: img(21), projectPath: project }, LOCAL)).rejects.toThrow(
      /Image cap reached/,
    );

    const notProject = await mkdtemp(join(tmpdir(), "imgt-cap-noproj-"));
    try {
      await readTwenty(notProject);
      await expect(imageTranscribeTool({ imageId: img(21), projectPath: notProject }, LOCAL)).rejects.toThrow(
        /Image cap reached/,
      );
      // results/.staging may exist (image_transcribe stages its text); the cap's log must not.
      expect(await readdir(join(notProject, "results")).catch(() => [])).not.toContain("image-browse.jsonl");
    } finally {
      await rm(notProject, { recursive: true, force: true });
    }
  });

  it("with no projectPath on the file backend, counts in memory and still refuses within the process", async () => {
    for (let i = 1; i <= 20; i++) await transcribe({ imageId: img(i) }, LOCAL);
    await expect(imageTranscribeTool({ imageId: img(21) }, LOCAL)).rejects.toThrow(/Image cap reached/);
  });

  it("a read without projectPath does not get a second 20 on the file backend, in either order", async () => {
    await readTwenty(project);
    await expect(imageTranscribeTool({ imageId: img(21) }, LOCAL)).rejects.toThrow(/Image cap reached/);

    __clearImageBrowseMemoryForTests();
    const fresh = await mkdtemp(join(tmpdir(), "imgt-cap-fresh-"));
    try {
      await writeFile(join(fresh, "research.json"), "{}");
      for (let i = 1; i <= 20; i++) await transcribe({ imageId: img(i) }, LOCAL);
      await expect(imageTranscribeTool({ imageId: img(21), projectPath: fresh }, LOCAL)).rejects.toThrow(
        /Image cap reached/,
      );
    } finally {
      await rm(fresh, { recursive: true, force: true });
    }
  });

  it("counts a DGS distribution URL passed as ark, which embeds its imageId", async () => {
    await readTwenty(project);
    const dgs = `https://familysearch.org/das/v2/dgs:${img(21)}/dist.jpg`;
    await expect(imageTranscribeTool({ ark: dgs, projectPath: project }, LOCAL)).rejects.toThrow(/Image cap reached/);
    const again = await transcribe({ ark: `https://familysearch.org/das/v2/dgs:${img(5)}/dist.jpg`, projectPath: project }, LOCAL);
    expect(again.transcription).toBe("page text");
  });

  it("does not count ark-only reads", async () => {
    await readTwenty(project);
    const r = await transcribe({ ark: "https://sg30p0.familysearch.org/service/records/storage/deepzoomcloud/dz/v1/3:1:3QS7-L9S9-ABCD/$dist", projectPath: project }, LOCAL);
    expect(r.transcription).toBe("page text");
  });

  it("isolates patrons under a shared-process store binding — same anchor path, different projectId (#2771)", async () => {
    // Under http.ts every request presents the SAME anchor projectPath (`/project`);
    // the bound store's projectId is the real identity. This method-less store
    // cannot classify, so the cap counts in memory keyed by projectId.
    const store = (projectId: string) => ({ projectId }) as unknown as ProjectStore;

    await runWithProjectStore(store("proj-A"), async () => {
      for (let i = 1; i <= 20; i++) await transcribe({ imageId: img(i), projectPath: "/project" }, LOCAL);
      await expect(imageTranscribeTool({ imageId: img(21), projectPath: "/project" }, LOCAL)).rejects.toThrow(
        /Image cap reached/,
      );
    });

    await runWithProjectStore(store("proj-B"), async () => {
      const rB = await transcribe({ imageId: img(21), projectPath: "/project" }, LOCAL);
      expect(rB.transcription).toBe("page text");
      // A bare call (no projectPath) under B must not see A's reads either: the
      // no-path union is for the file backend only, never across bound projects.
      const bare = await transcribe({ imageId: img(23) }, LOCAL);
      expect(bare.transcription).toBe("page text");
    });

    await runWithProjectStore(store("proj-A"), async () => {
      await expect(imageTranscribeTool({ imageId: img(22), projectPath: "/project" }, LOCAL)).rejects.toThrow(
        /Image cap reached/,
      );
    });

    // A header-less request binds a store with no projectId. Its bare call pools
    // the unbound counts, but never a bound patron's — A's 20 stay A's.
    const unbound = {} as unknown as ProjectStore;
    await runWithProjectStore(unbound, async () => {
      const r = await transcribe({ imageId: img(24) }, LOCAL);
      expect(r.transcription).toBe("page text");
    });
  });
});

describe("imageTranscribeTool — given-name expansion in lookingFor (issue #607)", () => {
  it("expands a recognized given name in the found-check prompt, never the OCR prompt", async () => {
    mockOpenRouterOk("Betty Martin, christened 1 November 1812");
    mockOpenRouterOk("FOUND");

    await transcribe({
      imageId: "004884748_02613",
      lookingFor: "Elizabeth Martin",
    }, LOCAL);

    // The OCR prompt carries no caller content at all (issue #3718).
    const ocrBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    const ocrPrompt: string = ocrBody.messages[0].content[0].text;
    expect(ocrPrompt).not.toContain("also known as");
    expect(ocrPrompt).not.toContain("Elizabeth");
    expect(ocrPrompt).not.toContain("Betty");
    // The found check gets the variant forms.
    const checkBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    const checkPrompt: string = checkBody.messages[0].content[0].text;
    expect(checkPrompt).toContain("also known as");
    expect(checkPrompt).toContain("Betty");
    expect(checkPrompt).toContain("Bess");
  });

  it("does not expand when lookingFor has no recognized given name", async () => {
    mockOpenRouterOk("Patrick Flynn, witness");
    mockOpenRouterOk("FOUND");

    await transcribe({
      imageId: "004884748_02613",
      lookingFor: "Patrick Flynn",
    }, LOCAL);

    const checkBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    const checkPrompt: string = checkBody.messages[0].content[0].text;
    // No expansion — bare name only, in the found check.
    expect(checkPrompt).not.toContain("also known as");
    expect(checkPrompt).toContain('"Patrick Flynn"');
  });

  it("FOUND/NOT FOUND parsing still works on an expanded found check", async () => {
    mockOpenRouterOk("Betty Martin, christened 1812");
    mockOpenRouterOk("FOUND");

    const result = await transcribe({
      imageId: "004884748_02613",
      lookingFor: "Elizabeth Martin",
    }, LOCAL);

    expect(result.found).toBe("FOUND");
  });

  it("names the forms of a sought name the page carries on a FOUND (#4587)", async () => {
    mockOpenRouterOk(
      "LEE  BRN 29 SEP 1821 ELIZABETH  D  JAMES LEE AND MARIA  06132-2\n" +
      "LEE  BRN 30 JUL 1822 ELIZA      D  JOHN LEE AND ELIZABETH 05476-7",
    );
    mockOpenRouterOk("FOUND");
    const result = await transcribe(
      { imageId: "009113284_00716", lookingFor: "Lee, Eliza, father James Lee" },
      LOCAL,
    );
    expect(result.found).toBe("FOUND");
    expect(result.matchedForms).toEqual({ Eliza: ["Elizabeth"] });
    // It survives the MCP answer's compaction.
    expect(compactImageTranscribeAnswer({ ...result }).matchedForms).toEqual({ Eliza: ["Elizabeth"] });
  });

  it("gives no matchedForms on NOT FOUND, or when no other form is on the page", async () => {
    mockOpenRouterOk("ELIZABETH, daughter of JAMES LEE");
    mockOpenRouterOk("NOT FOUND");
    const notFound = await transcribe({ imageId: "009113284_00716", lookingFor: "Eliza Lee" }, LOCAL);
    expect(notFound.matchedForms).toBeUndefined();

    mockOpenRouterOk("ELIZA, daughter of JOHN LEE");
    mockOpenRouterOk("FOUND");
    const sameForm = await transcribe({ imageId: "009113284_00716", lookingFor: "Eliza Lee" }, LOCAL);
    expect(sameForm.matchedForms).toBeUndefined();
  });

  it("leaves the prompt unchanged when lookingFor is absent", async () => {
    mockOpenRouterOk("Johann Schreck, b. 1801, Bayern");

    await transcribe({ imageId: "004884748_02613" }, LOCAL);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    const prompt: string = body.messages[0].content[0].text;
    expect(prompt).not.toContain("also known as");
    expect(prompt).not.toContain("FOUND or NOT FOUND");
  });

  it("includes nameExpansion in response when expansion fires", async () => {
    mockOpenRouterOk("Betty Martin, christened 1 November 1812");
    mockOpenRouterOk("FOUND");

    const result = await transcribe({
      imageId: "004884748_02613",
      lookingFor: "Elizabeth Martin",
    }, LOCAL);

    expect(result.nameExpansion).toBeDefined();
    expect(result.nameExpansion!.original).toBe("Elizabeth Martin");
    expect(result.nameExpansion!.expanded).toContain("also known as");
    expect(result.nameExpansion!.expansions).toHaveProperty("Elizabeth");
  });

  it("omits nameExpansion when no recognized given name", async () => {
    mockOpenRouterOk("Patrick Flynn, witness");
    mockOpenRouterOk("FOUND");

    const result = await transcribe({
      imageId: "004884748_02613",
      lookingFor: "Patrick Flynn",
    }, LOCAL);

    expect(result.nameExpansion).toBeUndefined();
  });

  it("omits nameExpansion when lookingFor is absent", async () => {
    mockOpenRouterOk("Johann Schreck, b. 1801, Bayern");

    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);

    expect(result.nameExpansion).toBeUndefined();
  });
});

/**
 * Memory artifacts — issue #1689 acceptance 12.
 *
 * The retry route for a memory the person_read budget skipped, the filter
 * missed, or the OCR failed on.
 */
describe("imageTranscribeTool — memory artifacts", () => {
  const ARTIFACT =
    "https://sg30p0.familysearch.org/ark:/61903/3:1:ABCD/v2/12345/dist.jpg?ctx=x";

  it("accepts a memory artifact URL and returns its text", async () => {
    mockOpenRouterOk("Last Will and Testament of Almon G. Clegg");
    const result = await transcribe({ memoryArtifactUrl: ARTIFACT }, LOCAL);
    expect(result.transcription).toBe("Last Will and Testament of Almon G. Clegg");
    // passed through untouched, and flagged as the memory shape so the fetcher
    // skips the token and accepts a PDF
    expect(fetchFsImageBytesMock.mock.calls[0]).toEqual([
      ARTIFACT,
      undefined,
      LOCAL,
      true,
      {},
    ]);
  });

  it("transcribes a memory PDF", async () => {
    fetchFsImageBytesMock.mockResolvedValue({
      bytes: new Uint8Array([1, 2, 3]),
      contentType: "application/pdf",
      sizeBytes: 3,
      resolvedUrl: ARTIFACT,
    });
    mockOpenRouterOk("Things I learned From My Father");
    const result = await transcribe(
      { memoryArtifactUrl: ARTIFACT.replace("dist.jpg", "dist.pdf") },
      LOCAL,
    );
    expect(result.transcription).toBe("Things I learned From My Father");
    // the data URL must carry the PDF media type, not a hardcoded image one
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.messages[0].content[1].image_url.url).toMatch(
      /^data:application\/pdf;base64,/,
    );
  });

  it("refuses an artifact URL on another host before any fetch", async () => {
    await expect(
      imageTranscribeTool(
        { memoryArtifactUrl: "https://evil.example.com/v2/1/dist.jpg" },
        LOCAL,
      ),
    ).rejects.toThrow(/Unrecognized memoryArtifactUrl/);
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled();
  });
});

// ─── issue #2048: uploaded files, the payload cap, and the staging channel ───

/** A directory that classifies as a project (both files), with `uploads/`. */
// A research.json the tool's own log write (#4721) accepts.
const EMPTY_RESEARCH = JSON.stringify({
  project: { id: "rp_001", objective: "Test", status: "active", created: "2026-01-01", updated: "2026-01-01" },
  questions: [], plans: [], log: [], sources: [], assertions: [], person_evidence: [], conflicts: [],
  hypotheses: [], timelines: [], proof_summaries: [], evaluations: [],
});

async function makeProject(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "imgt-file-"));
  await writeFile(join(dir, "research.json"), EMPTY_RESEARCH);
  await writeFile(join(dir, "tree.gedcomx.json"), "{}");
  await mkdir(join(dir, "uploads"));
  return dir;
}
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");

function sentDataUrl(): string {
  const body = JSON.parse(mockFetch.mock.calls[0][1].body);
  return body.messages[0].content.find((p: any) => p.type === "image_url").image_url.url;
}

describe("imageTranscribeTool — `file` input (#2048)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await makeProject();
    getOpenRouterApiKeyMock.mockResolvedValue("sk-test");
    getOpenRouterModelMock.mockResolvedValue(MODEL);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("transcribes an uploaded JPEG by project-relative `file` with no FamilySearch fetch and no token", async () => {
    await writeFile(join(dir, "uploads", "ancestry-scan.jpg"), JPEG);
    mockOpenRouterOk("Mays, David Albert — father: William");
    const result = await transcribe({ file: "uploads/ancestry-scan.jpg", projectPath: dir }, LOCAL);

    expect(result.transcription).toBe("Mays, David Albert — father: William");
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled(); // the FS leg (and its getValidToken) never runs
    expect(sentDataUrl()).toBe(`data:image/jpeg;base64,${JPEG.toString("base64")}`);
    expect(result.metadata).toEqual({
      file: "uploads/ancestry-scan.jpg",
      contentType: "image/jpeg",
      model: MODEL,
      sizeBytes: JPEG.length,
    });
    // Already retained at its own path — no copy under images/, no imageRef.
    expect(result.imageRef).toBeUndefined();
    // No FamilySearch viewer URL for uploaded files (issue #2854).
    expect(result.viewerUrl).toBeUndefined();
    await expect(readdir(join(dir, "images"))).rejects.toThrow();
  });

  it("sends an uploaded PDF as application/pdf — the type is the file's bytes, not its name", async () => {
    await writeFile(join(dir, "uploads", "record.jpg"), PDF); // misnamed on purpose
    mockOpenRouterOk("Last will and testament of John Mays");
    const result = await transcribe({ file: "uploads/record.jpg", projectPath: dir }, LOCAL);
    expect(sentDataUrl().startsWith("data:application/pdf;base64,")).toBe(true);
    expect(result.metadata.contentType).toBe("application/pdf");
  });

  it("reads PNG too, and refuses a file that is neither an image nor a PDF without calling OpenRouter", async () => {
    await writeFile(join(dir, "uploads", "chart.png"), PNG);
    mockOpenRouterOk("a chart");
    expect((await transcribe({ file: "uploads/chart.png", projectPath: dir }, LOCAL)).metadata.contentType).toBe("image/png");

    mockFetch.mockReset();
    await writeFile(join(dir, "uploads", "notes.txt"), "just some notes");
    await expect(transcribe({ file: "uploads/notes.txt", projectPath: dir }, LOCAL)).rejects.toThrow(
      /not an image or a PDF \(by its content, not its name\).*sidecar_read/,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("names a missing file, and rejects a directory", async () => {
    fileStoreOnly("a ref naming a directory has no Postgres meaning: refs name rows");
    await expect(transcribe({ file: "uploads/nope.jpg", projectPath: dir }, LOCAL)).rejects.toThrow(
      /'uploads\/nope.jpg' was not found under the project folder/,
    );
    await expect(transcribe({ file: "uploads", projectPath: dir }, LOCAL)).rejects.toThrow(/is a directory/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["/etc/passwd", /absolute path/],
    ["C:/scans/x.jpg", /absolute path/],
    ["uploads\\x.jpg", /backslash/],
    ["uploads/../research.json", /'\.' or '\.\.' segment/],
    ["uploads//x.jpg", /segment/],
    ["", /requires one of imageId, ark, memoryArtifactUrl, or file/], // empty = not provided
  ])("rejects the ref shape %s before any I/O", async (file, pattern) => {
    await expect(transcribe({ file, projectPath: dir }, LOCAL)).rejects.toThrow(pattern);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects a ref that escapes the project through a symlink (the store's containment guard)", async () => {
    fileStoreOnly("a symlink has no Postgres meaning");
    const outside = await mkdtemp(join(tmpdir(), "imgt-outside-"));
    try {
      await writeFile(join(outside, "secret.jpg"), JPEG);
      const { symlink } = await import("fs/promises");
      // A directory junction, not a file symlink: Windows creates one without Developer Mode.
      await symlink(outside, join(dir, "uploads", "link"), "junction");
      await expect(transcribe({ file: "uploads/link/secret.jpg", projectPath: dir }, LOCAL)).rejects.toThrow(
        /escapes the project directory/,
      );
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("requires projectPath with `file`, using the shared loud messages", async () => {
    await expect(transcribe({ file: "uploads/x.jpg" }, LOCAL)).rejects.toThrow(/projectPath is required/);
    await expect(
      transcribe({ file: "uploads/x.jpg", projectPath: join(dir, "no-such-folder") }, LOCAL),
    ).rejects.toThrow(/projectPath does not exist/);
  });

  it("is refused for a folder holding neither project file", async () => {
    const plain = await mkdtemp(join(tmpdir(), "imgt-plain-"));
    try {
      await expect(imageTranscribeTool({ file: "uploads/x.jpg", projectPath: plain }, LOCAL)).rejects.toThrow(/^No project:/);
      expect(getOpenRouterApiKeyMock).not.toHaveBeenCalled();
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it("rejects two input forms, `file` included", async () => {
    await expect(
      transcribe({ file: "uploads/x.jpg", imageId: "004884748_02613", projectPath: dir }, LOCAL),
    ).rejects.toThrow(/exactly one of imageId, ark, memoryArtifactUrl, or file — not imageId and file/);
  });
});

describe("imageTranscribeTool — payload cap (#2048, spec §7)", () => {
  beforeEach(() => {
    getOpenRouterApiKeyMock.mockResolvedValue("sk-test");
    getOpenRouterModelMock.mockResolvedValue(MODEL);
  });

  it("refuses an uploaded file over MAX_OCR_INPUT_BYTES before calling OpenRouter, naming the remedy", async () => {
    const dir = await makeProject();
    try {
      const big = Buffer.alloc(MAX_OCR_INPUT_BYTES + 1, 0x00);
      JPEG.copy(big, 0);
      await writeFile(join(dir, "uploads", "huge.jpg"), big);
      await expect(transcribe({ file: "uploads/huge.jpg", projectPath: dir }, LOCAL)).rejects.toThrow(
        /14\.0 MiB, over the 14 MiB.*not sent.*lower quality/,
      );
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("applies the same cap to a FamilySearch scan (wiring — nothing in the corpus is that large)", async () => {
    fetchFsImageBytesMock.mockResolvedValueOnce({
      bytes: new Uint8Array([1, 2, 3]),
      contentType: "image/jpeg",
      sizeBytes: 15 * 1024 * 1024,
    });
    await expect(transcribe({ imageId: "004884748_02613" }, LOCAL)).rejects.toThrow(/over the 14 MiB/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("MAX_OCR_INPUT_BYTES base64-encodes under the documented 20 MB request limit", () => {
    expect(Math.ceil((MAX_OCR_INPUT_BYTES / 3) * 4)).toBeLessThan(20_000_000);
    expect(MAX_OCR_INPUT_BYTES).toBe(14 * 1024 * 1024);
  });
});

describe("sniffContentType", () => {
  it.each([
    [JPEG, "image/jpeg"],
    [PNG, "image/png"],
    [Buffer.from("GIF89a......"), "image/gif"],
    [Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]), "image/webp"],
    [PDF, "application/pdf"],
    [Buffer.from("plain text"), null],
    [Buffer.alloc(0), null],
  ])("classifies %o as %s", (bytes, expected) => {
    expect(sniffContentType(new Uint8Array(bytes))).toBe(expected);
  });
});

describe("imageTranscribeTool — staging producer (#2489 via #2048)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await makeProject();
    getOpenRouterApiKeyMock.mockResolvedValue("sk-test");
    getOpenRouterModelMock.mockResolvedValue(MODEL);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("stages the transcription and returns a non-null staged.resultsRef with a one-element results[]", async () => {
    await writeFile(join(dir, "uploads", "obit.jpg"), JPEG);
    mockOpenRouterOk("Obituary text");
    mockOpenRouterOk("FOUND"); // the text-only found check (issue #3718)
    const result = await transcribe(
      { file: "uploads/obit.jpg", projectPath: dir, lookingFor: "Mays" },
      LOCAL,
    );

    expect(result.staged).not.toBeNull();
    expect(result.staged!.resultsRef).toMatch(/^results\/\.staging\/[0-9a-f-]+\.json$/);
    expect(result.staged!.returnedCount).toBe(1);
    expect(result.stagingError).toBeUndefined();

    const envelope = JSON.parse(await readFile(join(dir, result.staged!.resultsRef), "utf8"));
    expect(envelope.tool).toBe("image_transcribe");
    expect(envelope.returned_count).toBe(1);
    expect(envelope.payload.query).toEqual({ file: "uploads/obit.jpg", lookingFor: "Mays" });
    expect(envelope.payload.results).toHaveLength(1);
    // The staged element carries the second call's verdict — the transcription
    // itself no longer ends in a FOUND/NOT FOUND line.
    expect(envelope.payload.results[0]).toMatchObject({
      id: "capture:obit",
      source: { file: "uploads/obit.jpg" },
      content_type: "image/jpeg",
      size_bytes: JPEG.length,
      model: MODEL,
      transcription: "Obituary text",
      found: "FOUND",
    });
    // A `file` input is never copied under images/, so there is no scan to cite.
    expect(envelope.payload.results[0]).not.toHaveProperty("image_ref");

    expect(result.digest).toEqual({
      id: "capture:obit",
      chars: "Obituary text".length,
      excerpt: "Obituary text",
    });
    expect(result.found).toBe("FOUND");
  });

  it("stages a FamilySearch read too, keyed by its imageId, alongside the retained scan", async () => {
    mockOpenRouterOk("Johann Schreck");
    const result = await transcribe({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
    expect(result.staged).not.toBeNull();
    expect(result.imageRef).toBe("images/004884748_02613.jpg");
    const envelope = JSON.parse(await readFile(join(dir, result.staged!.resultsRef), "utf8"));
    expect(envelope.payload.results[0]).toMatchObject({
      id: "004884748_02613",
      source: { imageId: "004884748_02613" },
      image_ref: "images/004884748_02613.jpg",
    });
    expect(envelope.payload.results[0].image_ref).toBe(result.imageRef);
    expect(result.digest?.id).toBe("004884748_02613");
  });

  it("bounds the digest excerpt; the truncation marker rides the top level and the staged element", async () => {
    await writeFile(join(dir, "uploads", "long.jpg"), JPEG);
    const long = "x".repeat(1_000);
    mockOpenRouterOk(long, "length");
    const result = await transcribe({ file: "uploads/long.jpg", projectPath: dir }, LOCAL);
    expect(result.digest).toEqual({ id: "capture:long", chars: 1_000, excerpt: "x".repeat(300) });
    expect(result.truncated).toBe(true);
    const envelope = JSON.parse(await readFile(join(dir, result.staged!.resultsRef), "utf8"));
    expect(envelope.payload.results[0].truncated).toBe(true);
  });

  it("does not stage or digest without projectPath", async () => {
    mockOpenRouterOk("Johann Schreck");
    const result = await transcribe({ imageId: "004884748_02613" }, LOCAL);
    expect(result.staged).toBeUndefined();
    expect(result.digest).toBeUndefined();
    expect(imageGroupLookupMock, "no staged page, so no place to look up").not.toHaveBeenCalled();
  });

  it("saves a FamilySearch page's image-group place on the staged source, and keeps it out of the query", async () => {
    imageGroupLookupMock.mockResolvedValue({ imageId: null, place: "Trumbull, Ohio, United States" });
    mockOpenRouterOk("Deed of sale");
    mockOpenRouterOk("NOT FOUND"); // the found check for lookingFor
    const result = await transcribe({ imageId: "004884748_02613", projectPath: dir, lookingFor: "Mays" }, LOCAL);
    expect(imageGroupLookupMock).toHaveBeenCalledWith({ imageId: "004884748_02613", ark: undefined }, LOCAL);
    const envelope = JSON.parse(await readFile(join(dir, result.staged!.resultsRef), "utf8"));
    expect(envelope.payload.results[0].source).toEqual({
      imageId: "004884748_02613",
      place: "Trumbull, Ohio, United States",
    });
    expect(envelope.payload.query).toEqual({ imageId: "004884748_02613", lookingFor: "Mays" });
  });

  it("looks up an ark's image-group place by the ark it read", async () => {
    imageGroupLookupMock.mockResolvedValue({ imageId: null, place: "Trumbull, Ohio, United States" });
    mockOpenRouterOk("Deed of sale");
    const result = await transcribe(
      { imageArk: "https://www.familysearch.org/ark:/61903/3:1:3QSQ-G9WJ-M3P?i=4&cc=1", projectPath: dir },
      LOCAL,
    );
    expect(imageGroupLookupMock).toHaveBeenCalledWith(
      { imageId: undefined, ark: "https://www.familysearch.org/ark:/61903/3:1:3QSQ-G9WJ-M3P?i=4&cc=1" },
      LOCAL,
    );
    const envelope = JSON.parse(await readFile(join(dir, result.staged!.resultsRef), "utf8"));
    expect(envelope.payload.results[0].source.place).toBe("Trumbull, Ohio, United States");
  });

  it("looks the place up beside the page fetch and the OCR, waiting for it only to stage the page", async () => {
    // The lookup settles when the OCR request goes out, or after a second.
    let settledBy: string | undefined;
    let release: (by: string) => void = () => {};
    imageGroupLookupMock.mockImplementation(
      () =>
        new Promise<{ imageId: null; place: string }>((resolve) => {
          const timer = setTimeout(() => release("the timer"), 1_000);
          release = (by) => {
            clearTimeout(timer);
            settledBy ??= by;
            resolve({ imageId: null, place: "Trumbull, Ohio, United States" });
          };
        }),
    );
    mockFetch.mockImplementationOnce(async () => {
      release("the OCR request");
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ choices: [{ message: { content: "Deed of sale" }, finish_reason: "stop" }] }),
        text: async () => "",
      };
    });
    const result = await transcribe({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
    expect(settledBy).toBe("the OCR request");
    const envelope = JSON.parse(await readFile(join(dir, result.staged!.resultsRef), "utf8"));
    expect(envelope.payload.results[0].source.place).toBe("Trumbull, Ohio, United States");
  });

  it("stages no place when the lookup finds none", async () => {
    mockOpenRouterOk("Deed of sale");
    const result = await transcribe({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
    expect(imageGroupLookupMock).toHaveBeenCalledTimes(1);
    const envelope = JSON.parse(await readFile(join(dir, result.staged!.resultsRef), "utf8"));
    expect(envelope.payload.results[0].source).toEqual({ imageId: "004884748_02613" });
  });

  it("looks up no place for an uploaded file or a memory", async () => {
    imageGroupLookupMock.mockResolvedValue({ imageId: null, place: "Trumbull, Ohio, United States" });
    await writeFile(join(dir, "uploads", "scan.jpg"), JPEG);
    mockOpenRouterOk("an upload");
    const upload = await transcribe({ file: "uploads/scan.jpg", projectPath: dir }, LOCAL);
    mockOpenRouterOk("a memory");
    const memory = await transcribe(
      { memoryArtifactUrl: "https://sg30p0.familysearch.org/ark:/61903/3:1:ABCD/v2/12345/dist.jpg?ctx=x", projectPath: dir },
      LOCAL,
    );
    expect(imageGroupLookupMock).not.toHaveBeenCalled();
    for (const r of [upload, memory]) {
      const envelope = JSON.parse(await readFile(join(dir, r.staged!.resultsRef), "utf8"));
      expect(envelope.payload.results[0].source).not.toHaveProperty("place");
    }
  });

  it("a staging failure is non-fatal: the text still returns, with staged: null and the reason", async () => {
    await writeFile(join(dir, "uploads", "scan.jpg"), JPEG);
    await writeFile(join(dir, "results"), "not a directory"); // results/.staging cannot be created
    mockOpenRouterOk("still read");
    const result = await transcribe({ file: "uploads/scan.jpg", projectPath: dir }, LOCAL);
    expect(result.transcription).toBe("still read");
    expect(result.staged).toBeNull();
    expect(result.stagingError).toMatch(/ENOTDIR|not a directory|EEXIST/i);
    expect(result.digest?.id).toBe("capture:scan");
  });
});

describe("imageTranscribeMcpTool — returns a ref in a project (#2490), the page without one (#4136)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await makeProject();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("does not require projectPath on the MCP schema", () => {
    expect(imageTranscribeToolSchema.inputSchema).not.toHaveProperty("required");
  });

  it("drops the inline transcription once staged; the staged file keeps it", async () => {
    const page = "Johann Schreck";
    mockOpenRouterOk(page);
    mockOpenRouterOk("FOUND"); // the text-only found check
    const r = await imageTranscribeMcpTool(
      { imageId: "004884748_02613", projectPath: dir, lookingFor: "Schreck" },
      LOCAL,
    );
    if ("ok" in r) throw new Error("unexpected no-project answer");
    expect(r).not.toHaveProperty("transcription");
    expect(r.found).toBe("FOUND");
    expect(r.digest).toMatchObject({ id: "004884748_02613", chars: page.length });
    const envelope = JSON.parse(await readFile(join(dir, `results/${r.logId}.json`), "utf8"));
    expect(envelope.payload.results[0].transcription).toBe(page);
  });

  it("puts the held record's indexed names beside the reading, with the note (#4578)", async () => {
    const ARK = "ark:/61903/3:1:S3HT-DTXQ-WTP";
    await writeFile(join(dir, "research.json"), JSON.stringify({
      sources: [{ id: "src_001", image_ark: `${ARK}?cc=1325221` }, { id: "src_002" }],
      assertions: [
        { id: "a_001", source_id: "src_001", record_id: "ark:/61903/1:1:MMF1-WWF",
          record_role: "head_of_household", fact_type: "name", value: "Tyler" },
        { id: "a_002", source_id: "src_001", fact_type: "sex", value: "Female" },
        { id: "a_003", source_id: "src_002", fact_type: "name", value: "Ann Tone Lightfoot" },
      ],
    }));
    mockOpenRouterOk("23 | Tyler Anthony | Head");
    const r = await imageTranscribeMcpTool({ ark: ARK, projectPath: dir }, LOCAL);
    if ("ok" in r) throw new Error("unexpected no-project answer");
    expect(r.indexReadings).toEqual([
      { sourceId: "src_001", recordId: "ark:/61903/1:1:MMF1-WWF", role: "head_of_household", name: "Tyler" },
    ]);
    expect(r.readingNote).toMatch(/one machine reading/);
  });

  it("joins on the imageArk alias when ark is blank, as the read folds it", async () => {
    const ARK = "ark:/61903/3:1:S3HT-DTXQ-WTP";
    await writeFile(join(dir, "research.json"), JSON.stringify({
      sources: [{ id: "src_001", image_ark: ARK }],
      assertions: [{ id: "a_001", source_id: "src_001", record_id: "r", record_role: "head", fact_type: "name", value: "Tyler" }],
    }));
    mockOpenRouterOk("23 | Tyler Anthony");
    const r = await imageTranscribeMcpTool({ ark: " ", imageArk: ARK, projectPath: dir }, LOCAL);
    if ("ok" in r) throw new Error("unexpected no-project answer");
    expect(r.indexReadings?.map((x) => x.name)).toEqual(["Tyler"]);
  });

  it("gives a page no held source names the note alone", async () => {
    mockOpenRouterOk("page");
    const r = await imageTranscribeMcpTool({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
    if ("ok" in r) throw new Error("unexpected no-project answer");
    expect(r.readingNote).toMatch(/one machine reading/);
    expect(r).not.toHaveProperty("indexReadings");
  });

  it("adds no note with no project", async () => {
    mockOpenRouterOk("page");
    const r = await imageTranscribeMcpTool({ imageId: "004884748_02613" }, LOCAL);
    if ("ok" in r) throw new Error("unexpected no-project answer");
    expect(r).not.toHaveProperty("readingNote");
    expect(r).not.toHaveProperty("indexReadings");
  });

  it("keeps the text inline when staging failed, since it is then the only copy", async () => {
    await writeFile(join(dir, "results"), "not a directory");
    mockOpenRouterOk("still read");
    const r = await imageTranscribeMcpTool({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
    if ("ok" in r) throw new Error("unexpected no-project answer");
    expect(r.staged).toBeNull();
    expect(r.stagingError).toBeTruthy();
    expect(r.transcription).toBe("still read");
  });

  it("refuses a `file` on a folder that is not a project", async () => {
    const empty = await mkdtemp(join(tmpdir(), "imgt-noproj-file-"));
    try {
      await expect(imageTranscribeMcpTool({ file: "uploads/scan.jpg", projectPath: empty }, LOCAL)).rejects.toThrow(/^No project:/);
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it("caps no-project reads at 20 distinct images of one group, refusing the 21st before its fetch", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ choices: [{ message: { content: "page text" } }] }),
      text: async () => "",
    });
    const img = (seq: number) => `004261111_${String(seq).padStart(5, "0")}`;
    for (let i = 1; i <= 20; i++) await imageTranscribeMcpTool({ imageId: img(i) }, LOCAL);
    fetchFsImageBytesMock.mockClear();
    await expect(imageTranscribeMcpTool({ imageId: img(21) }, LOCAL)).rejects.toThrow(/Image cap reached/);
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled();
  });

  it("leaves the shared function's text alone, which person_read's memories leg reads", async () => {
    mockOpenRouterOk("Memory text");
    const r = await transcribe({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
    expect(r.staged).not.toBeNull();
    expect(r.transcription).toBe("Memory text");
  });

  it("shapes the staged and the no-project answer with the one compactor: no metadata, no nameExpansion", async () => {
    mockOpenRouterOk("Elizabeth Martin, spinster");
    mockOpenRouterOk("FOUND");
    const staged = await imageTranscribeMcpTool(
      { imageId: "004884748_02613", projectPath: dir, lookingFor: "Elizabeth Martin" },
      LOCAL,
    );
    mockOpenRouterOk("Elizabeth Martin, spinster");
    mockOpenRouterOk("FOUND");
    const inline = await imageTranscribeMcpTool(
      { imageId: "004884748_02613", lookingFor: "Elizabeth Martin" },
      LOCAL,
    );
    if ("ok" in staged || "ok" in inline) throw new Error("unexpected no-project answer");
    expect(Object.keys(staged).sort()).toEqual(["digest", "found", "imageId", "imageRef", "logId", "readingNote", "staged", "viewerUrl"]);
    expect(Object.keys(inline).sort()).toEqual(["found", "imageId", "transcription", "viewerUrl"]);
    expect(staged.imageId).toBe("004884748_02613");
    expect(inline.imageId).toBe("004884748_02613");
  });

  it("cuts a no-project page over the bound at a line boundary, saying so, keeping found and setting no truncated", async () => {
    const rows: string[] = [];
    for (let i = 1; rows.join("\n").length < 40_000; i++) {
      rows.push(`Row ${i}:  Weber, Anna Maria    farmer's daughter    Alsweiler    3 Jan 1853`);
    }
    const page = rows.join("\n");
    mockOpenRouterOk(page);
    mockOpenRouterOk("FOUND");
    const r = await imageTranscribeMcpTool({ imageId: "004884748_02613", lookingFor: "Weber" }, LOCAL);
    if ("ok" in r) throw new Error("unexpected no-project answer");
    // The found check read the whole page, not the part returned.
    const checkBody = JSON.parse((mockFetch.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(checkBody.messages[0].content[0].text).toContain(rows[rows.length - 1]);
    expect(page.startsWith(r.transcription!)).toBe(true);
    expect(r.transcription!.length).toBeLessThan(page.length);
    expect(r.found).toBe("FOUND");
    expect(r).not.toHaveProperty("truncated");
    expect(r.truncationNotice).toMatch(/^Only the first [\d,]+ of the page's [\d,]+ characters are shown here/);
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(37_000);
  });

  it("returns a no-project page under the bound whole, with no notice", async () => {
    mockOpenRouterOk("Moses Dustin, Captain");
    const r = await imageTranscribeMcpTool({ imageId: "004884748_02613" }, LOCAL);
    if ("ok" in r) throw new Error("unexpected no-project answer");
    expect(r.transcription).toBe("Moses Dustin, Captain");
    expect(r).not.toHaveProperty("truncationNotice");
  });

  it("cleans the OCR layout before the found check and staging, and digests the cleaned text", async () => {
    mockOpenRouterOk("Name      \r\nAnna Weber\t\n\n\n\n==========\nPeter Weber");
    mockOpenRouterOk("FOUND");
    const r = await imageTranscribeMcpTool(
      { imageId: "004884748_02613", projectPath: dir, lookingFor: "Weber" },
      LOCAL,
    );
    if ("ok" in r) throw new Error("unexpected no-project answer");
    const cleaned = "Name\nAnna Weber\n\n===\nPeter Weber";
    const checkBody = JSON.parse((mockFetch.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(checkBody.messages[0].content[0].text).toContain(cleaned);
    const envelope = JSON.parse(await readFile(join(dir, `results/${r.logId}.json`), "utf8"));
    expect(envelope.payload.results[0].transcription).toBe(cleaned);
    expect(r.digest).toEqual({ id: "004884748_02613", chars: cleaned.length, excerpt: "Name\nAnna Weber\nPeter Weber" });
  });
});

describe("imageTranscribeTool — a Memories PAGE url (#2987)", () => {
  const PAGE = "https://www.familysearch.org/photos/artifacts/117201348";
  const ABOUT =
    "https://sg30p0.familysearch.org/service/records/storage/dascloud/patron/v2/TH-7768-103723-9979-62/dist.jpg?ctx=ArtCtxPublic";

  /** The Memories lookup is a plain `fetch`, so it lands on the same global
   *  stub as the OpenRouter call — first call is the lookup, second the OCR. */
  function mockLookupThenOcr(text: string): void {
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ sourceDescriptions: [{ about: ABOUT }] }), { status: 200 }),
    );
    mockOpenRouterOk(text);
  }

  it("7. resolves the page url, fetches the RESOLVED url, and records both", async () => {
    mockLookupThenOcr("1468 Anthony Amend with Mary Hales");

    const result = await transcribe({ memoryArtifactUrl: PAGE }, LOCAL);

    // Fetched the resolved artifact url, with memoryShape preserved.
    const [url, , , memoryShape] = fetchFsImageBytesMock.mock.calls[0];
    expect(url).toBe(ABOUT);
    expect(memoryShape, "memoryShape must survive so the PDF path still works").toBe(true);
    expect(result.transcription).toContain("1468");
  });

  it("7b. a page-url read and a direct-url read key the same scan", async () => {
    // `label` is deliberately the RESOLVED url: it feeds imageKey, so reading
    // one artifact by page url and by direct url must not retain the scan
    // twice. Asserted through the arguments, since imageRef needs a project.
    mockLookupThenOcr("text");
    await transcribe({ memoryArtifactUrl: PAGE }, LOCAL);
    const viaPage = fetchFsImageBytesMock.mock.calls[0][0];

    fetchFsImageBytesMock.mockClear();
    mockFetch.mockReset();
    mockOpenRouterOk("text");
    await transcribe({ memoryArtifactUrl: ABOUT }, LOCAL);
    const viaDirect = fetchFsImageBytesMock.mock.calls[0][0];

    expect(viaPage).toBe(viaDirect);
  });

  it("8. refuses a url that merely contains a FamilySearch page url, before any fetch", async () => {
    mockFetch.mockReset();
    await expect(
      imageTranscribeTool({ memoryArtifactUrl: `https://evil.example.com/r?u=${PAGE}` }, LOCAL),
      // The ONE message this path produces. An alternation over both candidate
      // messages passed whichever fired, which is exactly what hid the fact
      // that the other one is unreachable from here.
    ).rejects.toThrow(/Unrecognized memoryArtifactUrl/);
    expect(mockFetch, "a rejected host must never be looked up").not.toHaveBeenCalled();
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled();
  });

  it("9. surfaces the resolver's own actionable error, not the generic one", async () => {
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(new Response("", { status: 404 }));
    await expect(imageTranscribeTool({ memoryArtifactUrl: PAGE }, LOCAL)).rejects.toThrow(
      /Memories lookup failed \(404\)/,
    );
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled();
  });

  it("7c. stages the PAGE url as the source, keyed by the RESOLVED url", async () => {
    // The two §3 value choices, asserted on the persisted staging envelope —
    // the only place they are observable. `source` records what the agent
    // passed, so research_log_append cites the url the researcher will
    // recognise; `id` is the resolved artifact url, so a page-url read and a
    // direct-url read of one artifact dedupe to the same retained scan.
    const dir = await makeProject();
    try {
      mockLookupThenOcr("1468 Anthony Amend with Mary Hales");
      const result = await transcribe({ memoryArtifactUrl: PAGE, projectPath: dir }, LOCAL);

      expect(result.staged).not.toBeNull();
      const envelope = JSON.parse(
        await readFile(join(dir, result.staged!.resultsRef), "utf8"),
      );
      const staged = envelope.payload.results[0];
      expect(staged.source.memoryArtifactUrl, "staging records what the agent passed").toBe(PAGE);
      expect(staged.id, "the scan is keyed by the resolved artifact url").toBe(ABOUT);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns the resolved artifact url so a second read skips the lookup", async () => {
    // person_read's spec tells readers artifact_url "saves the lookup". Without
    // this the one caller that just performed the lookup is the only one who
    // cannot benefit from it, and a re-read repeats the round trip.
    mockLookupThenOcr("text");
    const result = await transcribe({ memoryArtifactUrl: PAGE }, LOCAL);
    expect(result.metadata.memoryArtifactUrl).toBe(ABOUT);
  });

  it("does not invent a memoryArtifactUrl for a direct artifact url", async () => {
    mockFetch.mockReset();
    mockOpenRouterOk("direct");
    const result = await transcribe({ memoryArtifactUrl: ABOUT }, LOCAL);
    expect(result.metadata.memoryArtifactUrl).toBeUndefined();
  });

  it("leaves a DIRECT artifact url alone — no lookup at all", async () => {
    mockFetch.mockReset();
    mockOpenRouterOk("direct");
    await transcribe({ memoryArtifactUrl: ABOUT }, LOCAL);
    expect(fetchFsImageBytesMock.mock.calls[0][0]).toBe(ABOUT);
    // Only the OCR call; the resolver was never entered.
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

// The process-wide transcription cap (self-hosted beta E4) binds HERE, on the
// exported tool function, not on its MCP wrapper -- person_read calls this
// function directly (person-read.ts), so a cap on the wrapper would leave that
// path uncapped. Refused before any fixture work, so this needs no image.
describe("the transcription cap binds to image_transcribe", () => {
  afterEach(() => {
    __resetTranscriptionSlotsForTests();
  });

  it("refuses when every slot is held, before touching the image", async () => {
    configureTranscriptionCap({ max: 1 });
    let release!: () => void;
    const held = withTranscriptionSlot(() => new Promise<void>((r) => (release = r)));

    await expect(imageTranscribeTool({ imageId: "004022578_00190", projectPath: "/nope" }, LOCAL)).rejects.toThrow(/already running 1 transcription, its limit/);

    release();
    await held;
  });

  it("reports conflicting inputs even when every slot is held", async () => {
    // Finding 6: a caller passing two identifiers should be told which ones
    // conflict, not that the server is busy.
    configureTranscriptionCap({ max: 1 });
    let release!: () => void;
    const held = withTranscriptionSlot(() => new Promise<void>((r) => (release = r)));

    await expect(
      imageTranscribeTool(
        { imageId: "004022578_00190", ark: "ark:/61903/3:1:ABC", projectPath: "/nope" },
        LOCAL,
      ),
    ).rejects.toThrow(/Provide exactly one of/);

    release();
    await held;
  });

  it("is off when unconfigured, so the tool is reached as before", async () => {
    // No cap configured: the wrapper calls straight through and the tool fails
    // on its own input, not on a slot.
    await expect(imageTranscribeTool({ imageId: "004022578_00190", projectPath: "/nope" }, LOCAL)).rejects.not.toThrow(/transcriptions, its limit/);
  });
});

describe("imageTranscribeTool — connector time budget (self-hosted beta E5, #3996)", () => {
  // Carries i=/cc=, so resolveFsImageInput gives it a fallbackUrl — the thing
  // a connector caller must NOT be offered a second attempt against.
  const ARK = "ark:/61903/3:1:3Q9M-C9PT-V9Q2-2?cc=2363041";
  const connector = () => connectorPrincipal({ accessToken: "tok", userId: "user-a" });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("makes one fetch attempt with no fallback, at a timeout well under the 180s budget", async () => {
    mockOpenRouterOk("page");
    await transcribe({ ark: ARK }, connector());

    expect(fetchFsImageBytesMock).toHaveBeenCalledTimes(1);
    const [, fallbackUrl, , , opts] = fetchFsImageBytesMock.mock.calls[0];
    expect(fallbackUrl).toBeUndefined();
    expect(opts.timeoutMs).toBeGreaterThan(0);
    expect(opts.timeoutMs).toBeLessThanOrEqual(30_000);
  });

  it("keeps the fallback retry and the default (unbudgeted) fetch timeout for a LOCAL caller", async () => {
    mockOpenRouterOk("page");
    await transcribe({ ark: ARK }, LOCAL);

    const [, fallbackUrl, , , opts] = fetchFsImageBytesMock.mock.calls[0];
    expect(fallbackUrl).toBe("https://www.familysearch.org/ark:/61903/3:1:3Q9M-C9PT-V9Q2-2");
    expect(opts).toEqual({});
  });

  it("clamps the OCR budget to what the overall 180s budget has left, minus the staging margin", async () => {
    // monotonicNow() (performance.now()), not Date — the connector budget is
    // computed from it (utils/fs-budget.ts's monotonic-clock convention), so
    // only `performance` needs faking; advancing it is what "elapsed time"
    // means to the code under test.
    vi.useFakeTimers({ toFake: ["performance"] });
    // The fetch "takes" 150s of the 180s budget.
    fetchFsImageBytesMock.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(150_000);
      return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/jpeg", sizeBytes: 3 };
    });
    mockOpenRouterOk("page");

    await transcribe({ ark: ARK }, connector());

    expect(runOcrSpy).toHaveBeenCalledTimes(1);
    const req = runOcrSpy.mock.calls[0][0];
    // 180s budget - 150s elapsed - 5s staging margin = 25s, well under the full
    // 180s OCR_TIMEOUT_MS a LOCAL caller would get.
    expect(req.timeoutMs).toBeGreaterThan(0);
    expect(req.timeoutMs).toBeLessThan(26_000);
  });

  it("gives a LOCAL caller the full OCR_TIMEOUT_MS regardless of elapsed time", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    fetchFsImageBytesMock.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(150_000);
      return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/jpeg", sizeBytes: 3 };
    });
    mockOpenRouterOk("page");

    await transcribe({ ark: ARK }, LOCAL);

    const req = runOcrSpy.mock.calls[0][0];
    expect(req.timeoutMs).toBe(OCR_TIMEOUT_MS);
  });

  it("still honors person_read's own tighter ocrTimeoutMs under a connector principal", async () => {
    mockOpenRouterOk("page");
    await imageTranscribeTool({ ark: ARK }, connector(), { ocrTimeoutMs: 5_000 });

    const req = runOcrSpy.mock.calls[0][0];
    expect(req.timeoutMs).toBe(5_000);
  });

  it("a caller's budgetMs bounds a LOCAL call's fetch and OCR together, one fetch attempt", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    fetchFsImageBytesMock.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(4_000);
      return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/jpeg", sizeBytes: 3 };
    });
    mockOpenRouterOk("page");
    await imageTranscribeTool({ ark: ARK }, LOCAL, { budgetMs: 10_000 });

    const [, fallbackUrl, , , opts] = fetchFsImageBytesMock.mock.calls[0];
    expect(fallbackUrl).toBeUndefined();
    expect(opts.timeoutMs).toBeGreaterThan(0);
    expect(opts.timeoutMs).toBeLessThanOrEqual(10_000);
    const req = runOcrSpy.mock.calls[0][0];
    expect(req.timeoutMs).toBeGreaterThan(0);
    expect(req.timeoutMs).toBeLessThanOrEqual(6_000);
  });
});

describe("imageTranscribeMcpTool — logs its own read (#4721)", () => {
  let dir: string;
  const research = () => ({
    project: { id: "rp_001", objective: "Test", status: "active", created: "2026-01-01", updated: "2026-01-01" },
    questions: [], plans: [], log: [], sources: [], assertions: [], person_evidence: [], conflicts: [],
    hypotheses: [], timelines: [], proof_summaries: [], evaluations: [],
  });
  const log = async () => JSON.parse(await readFile(join(dir, "research.json"), "utf8")).log as any[];
  beforeEach(async () => {
    dir = await makeProject();
    await writeFile(join(dir, "research.json"), JSON.stringify(research()));
    await writeFile(join(dir, "tree.gedcomx.json"), JSON.stringify({ persons: [], relationships: [], sources: [] }));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("a read with projectPath and no follow-up call leaves exactly one entry, under its plan item", async () => {
    mockOpenRouterOk("Mary E. daughter of Benjamin F. & Mary L.");
    const r = await imageTranscribeMcpTool(
      { ark: "ark:/61903/3:1:S3HY-6WS9-MSB", projectPath: dir, planItemId: "pli_004" },
      LOCAL,
    );
    const entries = await log();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: r.logId,
      tool: "image_transcribe",
      written_by: "image_transcribe",
      plan_item_id: "pli_004",
      outcome: "positive",
      results_examined: 1,
      staged_ref: r.staged!.resultsRef,
      results_ref: `results/${r.logId}.json`,
      query: { ark: "ark:/61903/3:1:S3HY-6WS9-MSB" },
    });
    expect(r).not.toHaveProperty("logRefused");
  });

  it("files an ad-hoc read under no plan item", async () => {
    mockOpenRouterOk("page");
    await imageTranscribeMcpTool({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
    expect((await log())[0].plan_item_id).toBeNull();
  });

  it.each([
    ["FOUND", "positive"],
    ["NOT FOUND", "negative"],
    ["no marker", "partial"],
  ])("a found check answering %s logs %s", async (reply, outcome) => {
    mockOpenRouterOk("Johann Schreck");
    mockOpenRouterOk(reply);
    await imageTranscribeMcpTool({ imageId: "004884748_02613", projectPath: dir, lookingFor: "Schreck" }, LOCAL);
    expect((await log())[0].outcome).toBe(outcome);
  });

  it("logs a truncated read partial", async () => {
    mockOpenRouterOk("half a page", "length");
    await imageTranscribeMcpTool({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
    expect((await log())[0].outcome).toBe("partial");
  });

  it("a read with no projectPath writes nothing", async () => {
    mockOpenRouterOk("page");
    const r = await imageTranscribeMcpTool({ imageId: "004884748_02613" }, LOCAL);
    expect(r).not.toHaveProperty("logId");
    expect(await log()).toEqual([]);
  });

  it("the shared function person_read and source_screen call writes nothing", async () => {
    mockOpenRouterOk("page");
    await imageTranscribeTool({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
    expect(await log()).toEqual([]);
  });

  it("a read whose staging failed writes nothing", async () => {
    await rm(join(dir, "results"), { recursive: true, force: true });
    await writeFile(join(dir, "results"), "not a directory");
    mockOpenRouterOk("still read");
    const r = await imageTranscribeMcpTool({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
    expect(r.staged).toBeNull();
    expect(await log()).toEqual([]);
  });

  it("an agent's hand-log of that page afterwards returns the tool's entry and writes no second one", async () => {
    mockOpenRouterOk("page");
    const r = await imageTranscribeMcpTool({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
    const again = await researchLogAppend({
      projectPath: dir, tool: "image_transcribe", stagedResultsRef: r.staged!.resultsRef,
      planItemId: "pli_009", outcome: "negative", resultsExamined: 1,
    });
    expect(again.ok).toBe(true);
    expect((again as any).alreadyLogged).toBe(true);
    expect((again as any).logId).toBe(r.logId);
    expect(await log()).toHaveLength(1);
  });

  it("a refused plan item still leaves the page logged, under no plan item", async () => {
    await writeFile(join(dir, "research.json"), JSON.stringify({
      ...research(),
      questions: [{ id: "q_001", status: "open" }],
      plans: [
        { id: "pl_001", question_id: "q_001", status: "superseded", items: [{ id: "pli_001", sequence: 1, status: "planned" }] },
      ],
    }));
    mockOpenRouterOk("page");
    const r = await imageTranscribeMcpTool(
      { imageId: "004884748_02613", projectPath: dir, planItemId: "pli_001" },
      LOCAL,
    );
    const entries = await log();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: r.logId, plan_item_id: null, written_by: "image_transcribe" });
    expect(r.logRefused?.join(" ")).toMatch(/superseded/);
  });

  it("a malformed plan item still leaves the page logged", async () => {
    mockOpenRouterOk("page");
    const r = await imageTranscribeMcpTool(
      { imageId: "004884748_02613", projectPath: dir, planItemId: "item-4" },
      LOCAL,
    );
    expect((await log()).map((e) => e.plan_item_id)).toEqual([null]);
    expect(r.logId).toBeTruthy();
    expect(r.logRefused?.length).toBeGreaterThan(0);
  });

  it("reports a refused write and still answers the read", async () => {
    await writeFile(join(dir, "research.json"), "{}");
    mockOpenRouterOk("page");
    const r = await imageTranscribeMcpTool({ imageId: "004884748_02613", projectPath: dir }, LOCAL);
    expect(r.staged).toBeTruthy();
    expect(r.logRefused?.length).toBeGreaterThan(0);
    expect(r).not.toHaveProperty("logId");
  });
});

describe("imageTranscribeMcpTool — a page the project already read is not read again", () => {
  let dir: string;
  const IMAGE = "004884748_02613";
  const log = async () => JSON.parse(await readFile(join(dir, "research.json"), "utf8")).log as any[];
  const stored = async (logId: string) =>
    JSON.parse(await readFile(join(dir, "results", `${logId}.json`), "utf8")).payload.results[0];
  beforeEach(async () => {
    dir = await makeProject();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("returns the stored reading: one fetch, one OCR, and the found check run afresh", async () => {
    mockOpenRouterOk("Johann Schreck, farmer");
    mockOpenRouterOk("FOUND");
    const first = await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir, lookingFor: "Schreck" }, LOCAL);
    mockOpenRouterOk("NOT FOUND");
    const second = await imageTranscribeMcpTool(
      { imageId: IMAGE, projectPath: dir, lookingFor: "Miller", planItemId: "pli_004" },
      LOCAL,
    );

    expect(fetchFsImageBytesMock).toHaveBeenCalledTimes(1);
    expect(runOcrSpy).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveProperty("reusedFrom");
    expect(second.reusedFrom).toBe(first.logId);
    expect(second.found).toBe("NOT FOUND");
    expect(second.imageRef).toBe(first.imageRef);
    expect(second.digest).toEqual(first.digest);

    const entries = await log();
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({ id: second.logId, plan_item_id: "pli_004", outcome: "negative" });
    const [a, b] = [await stored(first.logId!), await stored(second.logId!)];
    expect(b.transcription).toBe(a.transcription);
    expect(b).toMatchObject({ id: IMAGE, found: "NOT FOUND", model: a.model, size_bytes: a.size_bytes });
  });

  it("asks no model anything when nothing is looked for, and needs no key", async () => {
    mockOpenRouterOk("a whole page");
    await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    getOpenRouterApiKeyMock.mockRejectedValue(new Error("no key"));
    const second = await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    expect(second.reusedFrom).toBeTruthy();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the place the first read looked up, without asking again", async () => {
    imageGroupLookupMock.mockResolvedValue({ imageId: null, place: "Trumbull, Ohio, United States" });
    mockOpenRouterOk("a whole page");
    await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    const second = await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    expect(imageGroupLookupMock).toHaveBeenCalledTimes(1);
    expect((await stored(second.logId!)).source.place).toBe("Trumbull, Ohio, United States");
  });

  it("reads a different image", async () => {
    mockOpenRouterOk("page one");
    await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    mockOpenRouterOk("page two");
    const other = await imageTranscribeMcpTool({ imageId: "004884748_02614", projectPath: dir }, LOCAL);
    expect(other).not.toHaveProperty("reusedFrom");
    expect(fetchFsImageBytesMock).toHaveBeenCalledTimes(2);
  });

  it("reads the same page under another spelling, since only the identifier as given is matched", async () => {
    mockOpenRouterOk("page");
    await imageTranscribeMcpTool({ ark: "ark:/61903/3:1:S3HY-6WS9-MSB", projectPath: dir }, LOCAL);
    mockOpenRouterOk("page");
    const other = await imageTranscribeMcpTool(
      { ark: "https://www.familysearch.org/ark:/61903/3:1:S3HY-6WS9-MSB?i=4&cc=1727033", projectPath: dir },
      LOCAL,
    );
    expect(other).not.toHaveProperty("reusedFrom");
    expect(fetchFsImageBytesMock).toHaveBeenCalledTimes(2);
  });

  it("reads a truncated page again", async () => {
    mockOpenRouterOk("half a page", "length");
    await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    mockOpenRouterOk("the whole page");
    const second = await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    expect(second).not.toHaveProperty("reusedFrom");
    expect(runOcrSpy).toHaveBeenCalledTimes(2);
  });

  it("reads again when the retained scan is gone, so imageRef never names a missing file", async () => {
    mockOpenRouterOk("page");
    const first = await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    await rm(join(dir, first.imageRef!));
    mockOpenRouterOk("page");
    const second = await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    expect(second).not.toHaveProperty("reusedFrom");
    expect(fetchFsImageBytesMock).toHaveBeenCalledTimes(2);
    expect(second.imageRef).toBe(first.imageRef);
  });

  it("rewrites the scan it hands back, so the image cleanup counts its age from the reuse", async () => {
    fileStoreOnly("the scan is aged with utimes, which only the file store reads");
    mockOpenRouterOk("page");
    const first = await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    const dayAgo = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    await utimes(join(dir, first.imageRef!), dayAgo, dayAgo);

    const second = await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    expect(second.reusedFrom).toBe(first.logId);
    await gcUnreferencedImages(dir, new Set());
    expect((await readdir(join(dir, "images"))).map((f) => `images/${f}`)).toEqual([second.imageRef]);
  });

  it("does not reuse a read the tool never logged", async () => {
    mockOpenRouterOk("page");
    await imageTranscribeTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    mockOpenRouterOk("page");
    const second = await imageTranscribeMcpTool({ imageId: IMAGE, projectPath: dir }, LOCAL);
    expect(second).not.toHaveProperty("reusedFrom");
    expect(runOcrSpy).toHaveBeenCalledTimes(2);
  });

  it("reuses an upload's reading until the file is replaced", async () => {
    await writeFile(join(dir, "uploads", "will.jpg"), JPEG);
    mockOpenRouterOk("the will");
    await imageTranscribeMcpTool({ file: "uploads/will.jpg", projectPath: dir }, LOCAL);
    const again = await imageTranscribeMcpTool({ file: "uploads/will.jpg", projectPath: dir }, LOCAL);
    expect(again.reusedFrom).toBeTruthy();
    expect(runOcrSpy).toHaveBeenCalledTimes(1);

    await writeFile(join(dir, "uploads", "will.jpg"), Buffer.concat([JPEG, Buffer.from([0, 0, 0])]));
    mockOpenRouterOk("another will");
    const replaced = await imageTranscribeMcpTool({ file: "uploads/will.jpg", projectPath: dir }, LOCAL);
    expect(replaced).not.toHaveProperty("reusedFrom");
    expect(runOcrSpy).toHaveBeenCalledTimes(2);
  });
});

// Issue #4677: the answer names the page read, at the top level, so the page
// before or after it can be read by that name plus or minus 1. `metadata` never
// crosses the MCP boundary (`compactImageTranscribeAnswer`), so it cannot carry it.
describe("imageTranscribeMcpTool — names the page read (#4677)", () => {
  let dir: string;
  const ARK = "ark:/61903/3:1:33SQ-GRNT-CQ2";
  beforeEach(async () => {
    dir = await makeProject();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("returns an ark read's image name at the top level, from the one lookup", async () => {
    imageGroupLookupMock.mockResolvedValue({ imageId: "004971593_00933", place: "Kentucky, United States" });
    mockOpenRouterOk("Sheet 15A");
    const answer = await imageTranscribeMcpTool({ ark: ARK, projectPath: dir }, LOCAL);
    expect(answer.imageId).toBe("004971593_00933");
    expect(answer).not.toHaveProperty("metadata");
    expect(imageGroupLookupMock).toHaveBeenCalledTimes(1);
    expect(imageNameMock).not.toHaveBeenCalled();
  });

  it("returns an imageId read's own id, whatever the lookup gives", async () => {
    mockOpenRouterOk("Sheet 15B");
    const answer = await imageTranscribeMcpTool({ imageId: "004971593_00934", projectPath: dir }, LOCAL);
    expect(answer.imageId).toBe("004971593_00934");
  });

  it("gives no imageId when the ark's lookup names no image, and still stages the place", async () => {
    imageGroupLookupMock.mockResolvedValue({ imageId: null, place: "Kentucky, United States" });
    mockOpenRouterOk("Sheet 15A");
    const answer = await imageTranscribeMcpTool({ ark: ARK, projectPath: dir }, LOCAL);
    expect(answer).not.toHaveProperty("imageId");
    expect(answer.staged).toBeTruthy();
  });

  it("names the page on a reused read, asking for the name alone", async () => {
    imageGroupLookupMock.mockResolvedValue({ imageId: "004971593_00933", place: "Kentucky, United States" });
    imageNameMock.mockResolvedValue("004971593_00933");
    mockOpenRouterOk("Sheet 15A");
    await imageTranscribeMcpTool({ ark: ARK, projectPath: dir }, LOCAL);
    const again = await imageTranscribeMcpTool({ ark: ARK, projectPath: dir }, LOCAL);
    expect(again.reusedFrom).toBeTruthy();
    expect(again.imageId).toBe("004971593_00933");
    expect(imageGroupLookupMock).toHaveBeenCalledTimes(1);
    expect(imageNameMock).toHaveBeenCalledWith({ ark: ARK }, LOCAL);
  });

  it("still answers a reused read when its name lookup throws, a spent budget included", async () => {
    mockOpenRouterOk("Sheet 15A");
    await imageTranscribeMcpTool({ ark: ARK, projectPath: dir }, LOCAL);
    imageNameMock.mockRejectedValue(new Error("FamilySearch request budget spent"));
    const again = await imageTranscribeMcpTool({ ark: ARK, projectPath: dir }, LOCAL);
    expect(again.reusedFrom).toBeTruthy();
    expect(again).not.toHaveProperty("imageId");
  });

  it("names no page for an uploaded file, and looks nothing up", async () => {
    await writeFile(join(dir, "uploads", "scan.jpg"), JPEG);
    mockOpenRouterOk("an upload");
    const upload = await imageTranscribeMcpTool({ file: "uploads/scan.jpg", projectPath: dir }, LOCAL);
    expect(upload).not.toHaveProperty("imageId");
    expect(imageGroupLookupMock).not.toHaveBeenCalled();
    expect(imageNameMock).not.toHaveBeenCalled();
  });
});

describe("imageTranscribeTool — a lookup that rejects while the page fetch fails", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await makeProject();
  });
  afterEach(async () => {
    lookupRejection.next = null;
    await rm(dir, { recursive: true, force: true });
  });

  it("reports the fetch error and leaves no rejection unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      lookupRejection.next = new Error("FamilySearch request budget spent");
      fetchFsImageBytesMock.mockRejectedValue(new Error("Image not found (404)"));
      await expect(
        transcribe({ imageId: "004971593_01200", projectPath: dir }, LOCAL),
      ).rejects.toThrow("Image not found (404)");
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
