import { LOCAL, connectorPrincipal } from "../../src/auth/principal.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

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

import { imageTranscribeTool, MAX_OCR_INPUT_BYTES } from "../../src/tools/image-transcribe.js";
import { imageTranscribeMcpTool, imageTranscribeToolSchema } from "../../src/tools/image-transcribe-mcp.js";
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
import { fileStoreOnly } from "../helpers/store-backend.js";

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
      /image_transcribe requires one of imageId, ark or memoryArtifactUrl/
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
    ).rejects.toThrow(/exactly one of imageId, ark or memoryArtifactUrl — not imageId and ark/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("names the keys it received when none of them is an image input", async () => {
    await expect(
      transcribe(
        { imageUrl: "https://x.example/a.jpg", lookingFor: "Schreck" } as unknown as ImageTranscribeInput,
        LOCAL,
      ),
    ).rejects.toThrow(
      /image_transcribe requires one of imageId, ark or memoryArtifactUrl\. Received keys: imageUrl, lookingFor\./,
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

  beforeEach(() => {
    mockOcrAlwaysOk();
  });

  async function readTwenty() {
    for (let i = 1; i <= 20; i++) await transcribe({ imageId: img(i) }, LOCAL);
  }

  it("refuses the 21st distinct image before fetching it, naming the group, the link and the actions", async () => {
    await readTwenty();
    fetchFsImageBytesMock.mockClear();
    mockFetch.mockClear();

    const err = await imageTranscribeTool({ imageId: img(21) }, LOCAL).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toContain(GROUP);
    expect(msg).toContain("20 distinct images");
    expect(msg).toContain(`https://www.familysearch.org/search/film/${GROUP}?i=20`);
    expect(msg).toContain("Reads in other films are not affected.");
    expect(msg).not.toMatch(/research_log_append|final summary|volume_bisect/);
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("shares one count with image_read: 10 reads + 11 transcriptions, the 21st refuses", async () => {
    fileStoreOnly("a pg-bound store anchors a no-projectPath read to its project");
    // Both MCP entries pass no project (#4961), so both count per session.
    for (let i = 1; i <= 20; i++) {
      if (i % 2 === 0) await imageReadTool({ imageId: img(i) }, LOCAL);
      else await transcribe({ imageId: img(i) }, LOCAL);
    }
    fetchFsImageBytesMock.mockClear();
    await expect(imageTranscribeTool({ imageId: img(21) }, LOCAL)).rejects.toThrow(
      /Image cap reached/,
    );
    await expect(imageReadTool({ imageId: img(22) }, LOCAL)).rejects.toThrow(/Image cap reached/);
    expect(fetchFsImageBytesMock).not.toHaveBeenCalled();
  });

  it("re-reading one of the first 20 still works, and an image read by both tools counts once", async () => {
    fileStoreOnly("a pg-bound store anchors a no-projectPath read to its project");
    await imageReadTool({ imageId: img(1) }, LOCAL);
    for (let i = 1; i <= 20; i++) await transcribe({ imageId: img(i) }, LOCAL);
    const again = await transcribe({ imageId: img(7) }, LOCAL);
    expect(again.transcription).toBe("page text");
  });

  it("a failed fetch does not advance the count", async () => {
    for (let i = 1; i <= 19; i++) await transcribe({ imageId: img(i) }, LOCAL);
    fetchFsImageBytesMock.mockRejectedValueOnce(new Error("FamilySearch image fetch failed: 503"));
    await expect(imageTranscribeTool({ imageId: img(20) }, LOCAL)).rejects.toThrow(/503/);
    const r = await transcribe({ imageId: img(21) }, LOCAL);
    expect(r.transcription).toBe("page text");
  });

  it("does not carry the count to a different image group", async () => {
    await readTwenty();
    const r = await transcribe({ imageId: "999999999_00001" }, LOCAL);
    expect(r.transcription).toBe("page text");
  });

  it("with no projectPath on the file backend, counts in memory and still refuses within the process", async () => {
    for (let i = 1; i <= 20; i++) await transcribe({ imageId: img(i) }, LOCAL);
    await expect(imageTranscribeTool({ imageId: img(21) }, LOCAL)).rejects.toThrow(/Image cap reached/);
  });

  it("counts a DGS distribution URL passed as ark, which embeds its imageId", async () => {
    await readTwenty();
    const dgs = `https://familysearch.org/das/v2/dgs:${img(21)}/dist.jpg`;
    await expect(imageTranscribeTool({ ark: dgs }, LOCAL)).rejects.toThrow(/Image cap reached/);
    const again = await transcribe({ ark: `https://familysearch.org/das/v2/dgs:${img(5)}/dist.jpg` }, LOCAL);
    expect(again.transcription).toBe("page text");
  });

  it("does not count ark-only reads", async () => {
    await readTwenty();
    const r = await transcribe({ ark: "https://sg30p0.familysearch.org/service/records/storage/deepzoomcloud/dz/v1/3:1:3QS7-L9S9-ABCD/$dist" }, LOCAL);
    expect(r.transcription).toBe("page text");
  });

  it("isolates patrons under a shared-process store binding — same anchor path, different projectId (#2771)", async () => {
    // Under http.ts the bound store's projectId is the patron's identity, and
    // image_transcribe names no project (#4961), so the cap counts in memory keyed
    // by that projectId.
    const store = (projectId: string) => ({ projectId }) as unknown as ProjectStore;

    await runWithProjectStore(store("proj-A"), async () => {
      for (let i = 1; i <= 20; i++) await transcribe({ imageId: img(i) }, LOCAL);
      await expect(imageTranscribeTool({ imageId: img(21) }, LOCAL)).rejects.toThrow(
        /Image cap reached/,
      );
    });

    await runWithProjectStore(store("proj-B"), async () => {
      const rB = await transcribe({ imageId: img(21) }, LOCAL);
      expect(rB.transcription).toBe("page text");
      // Another of B's images: B's count, never A's.
      const bare = await transcribe({ imageId: img(23) }, LOCAL);
      expect(bare.transcription).toBe("page text");
    });

    await runWithProjectStore(store("proj-A"), async () => {
      await expect(imageTranscribeTool({ imageId: img(22) }, LOCAL)).rejects.toThrow(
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

// ─── issue #2048: the payload cap ───

describe("imageTranscribeTool — payload cap (#2048, spec §7)", () => {
  beforeEach(() => {
    getOpenRouterApiKeyMock.mockResolvedValue("sk-test");
    getOpenRouterModelMock.mockResolvedValue(MODEL);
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

describe("imageTranscribeMcpTool — the page inline, with no project (#4136, #4961)", () => {
  it("does not require projectPath on the MCP schema", () => {
    expect(imageTranscribeToolSchema.inputSchema).not.toHaveProperty("required");
  });

  it("declares no project input of its own (#4961)", () => {
    const props = imageTranscribeToolSchema.inputSchema.properties as Record<string, { description?: string }>;
    expect(props.projectPath).toBeUndefined();
    expect(Object.keys(props).sort()).toEqual(["ark", "imageId", "lookingFor", "memoryArtifactUrl"]);
  });

  it("never calls the store, given a stale projectPath, planItemId and file (#4961)", async () => {
    mockOpenRouterOk("Elizabeth Martin, spinster");
    const calls: string[] = [];
    const inner = unboundProjectStore("image_transcribe must not touch the project store");
    const store = new Proxy(inner, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          calls.push(String(prop));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const r = await runWithProjectStore(store, () =>
      imageTranscribeMcpTool(
        { imageId: "004884748_02613", projectPath: "/tmp/old-project", planItemId: "pli_001", file: "uploads/x.jpg" } as never,
        LOCAL,
      ),
    );
    expect(calls).toEqual([]);
    if ("ok" in r) throw new Error("unexpected no-project answer");
    expect(r.transcription).toBe("Elizabeth Martin, spinster");
    for (const key of ["staged", "logId", "imageRef", "digest", "indexReadings", "readingNote", "reusedFrom"]) {
      expect(r).not.toHaveProperty(key);
    }
  });

  it("adds no note with no project", async () => {
    mockOpenRouterOk("page");
    const r = await imageTranscribeMcpTool({ imageId: "004884748_02613" }, LOCAL);
    if ("ok" in r) throw new Error("unexpected no-project answer");
    expect(r).not.toHaveProperty("readingNote");
    expect(r).not.toHaveProperty("indexReadings");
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

  it("shapes the answer with the compactor: no metadata, no nameExpansion, and a stale projectPath changes nothing (#4961)", async () => {
    mockOpenRouterOk("Elizabeth Martin, spinster");
    mockOpenRouterOk("FOUND");
    const inline = await imageTranscribeMcpTool(
      { imageId: "004884748_02613", lookingFor: "Elizabeth Martin" },
      LOCAL,
    );
    mockOpenRouterOk("Elizabeth Martin, spinster");
    mockOpenRouterOk("FOUND");
    const stale = await imageTranscribeMcpTool(
      { imageId: "004884748_02613", lookingFor: "Elizabeth Martin", projectPath: "/tmp/old-project", planItemId: "pli_001" } as never,
      LOCAL,
    );
    if ("ok" in inline || "ok" in stale) throw new Error("unexpected no-project answer");
    expect(Object.keys(inline).sort()).toEqual(["found", "imageId", "transcription", "viewerUrl"]);
    expect(Object.keys(stale).sort()).toEqual(["found", "imageId", "transcription", "viewerUrl"]);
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

  it("cleans the OCR layout before the found check, and returns the cleaned text", async () => {
    mockOpenRouterOk("Name      \r\nAnna Weber\t\n\n\n\n==========\nPeter Weber");
    mockOpenRouterOk("FOUND");
    const r = await imageTranscribeMcpTool({ imageId: "004884748_02613", lookingFor: "Weber" }, LOCAL);
    if ("ok" in r) throw new Error("unexpected no-project answer");
    const cleaned = "Name\nAnna Weber\n\n===\nPeter Weber";
    const checkBody = JSON.parse((mockFetch.mock.calls[1] as [string, RequestInit])[1].body as string);
    expect(checkBody.messages[0].content[0].text).toContain(cleaned);
    expect(r.transcription).toBe(cleaned);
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

    await expect(imageTranscribeTool({ imageId: "004022578_00190" }, LOCAL)).rejects.toThrow(/already running 1 transcription, its limit/);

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
        { imageId: "004022578_00190", ark: "ark:/61903/3:1:ABC" },
        LOCAL,
      ),
    ).rejects.toThrow(/Provide exactly one of/);

    release();
    await held;
  });

  it("is off when unconfigured, so the tool is reached as before", async () => {
    // No cap configured: the wrapper calls straight through and the tool fails
    // on its own input, not on a slot.
    await expect(imageTranscribeTool({ imageId: "004022578_00190" }, LOCAL)).rejects.not.toThrow(/transcriptions, its limit/);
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
