export interface ImageTranscribeInput {
  imageId?: string;
  ark?: string;
  /** Another name for `ark`: record_read returns a page image under it.
   *  Folded into `ark` before the input forms are counted. */
  imageArk?: string;
  /** A FamilySearch memory artifact URL, as carried by a person_read source
   *  that came from the memories API. Already a direct bytes URL, so it is
   *  used as-is rather than resolved, and it is fetched WITHOUT a token. */
  memoryArtifactUrl?: string;
  /**
   * Optional search key — who/what to locate on the page. On a complete read it
   * sets a FOUND / NOT FOUND pointer (`found`), decided by a second, text-only
   * call over the transcription — the OCR prompt never carries it (a hinted
   * name primed the read to return it in rows the page does not have, issue
   * #3718). The pointer is withheld on a truncated read (a half-read page
   * cannot support a clean NOT FOUND). It never shortens or slants the full
   * transcription, and any assertion in it is ignored.
   */
  lookingFor?: string;
}

/**
 * What `image_transcribe` returns across the MCP boundary, shaped by
 * `compactImageTranscribeAnswer`: `transcription` is always present, cut at
 * `INLINE_TRANSCRIPTION_MAX_CHARS`; nothing is staged or saved (#4961).
 * person_read's in-process call gets `ImageTranscribeResult`.
 */
export interface ImageTranscribeToolResponse {
  /** Faithful full-page OCR. Never doctored: its layout is cleaned losslessly
   *  (`normalizeTranscription`), and a truncation is signalled by the sibling
   *  `truncated`/`truncationNotice` fields, not by splicing prose into this
   *  text. Across the MCP boundary it is cut at
   *  `INLINE_TRANSCRIPTION_MAX_CHARS` and `truncationNotice` says so. */
  transcription?: string;
  /** The FamilySearch image read, as `<film>_<image number>` ("004971593_00933"),
   *  so the page before or after it is that image number minus or plus 1. An
   *  `imageId` input is returned as given; absent for an `ark` or a memory
   *  (issue #4677). */
  imageId?: string;
  /** FamilySearch viewer URL for the image that was transcribed. Present for
   *  imageId and ark inputs; absent for memoryArtifactUrl (issue #2854). */
  viewerUrl?: string;
  /** True only when the OCR hit its output-token cap (finish_reason or
   *  native_finish_reason marks it — see §6.2 for the exact match): the
   *  transcription above is PARTIAL and the rest of the page is unread, not
   *  empty. Absent on a complete read. */
  truncated?: true;
  /** Tool-voiced, human-readable sentences the caller can surface without
   *  improvising. Present when `truncated`, and when the inline `transcription`
   *  was cut for delivery; that cut sets no `truncated`. */
  truncationNotice?: string;
  /** Present only when `lookingFor` was provided — decided by a second,
   *  text-only call over the transcription (`runFoundCheck`), never by the OCR
   *  read itself. Suppressed on a truncated read — a half-read page must never
   *  surface a clean NOT FOUND — and omitted when the second call fails or its
   *  reply carries no parseable marker. */
  found?: "FOUND" | "NOT FOUND";
  /** Present only with `found: "FOUND"`: for each given name in `lookingFor`,
   *  its other forms (diminutives, short and formal forms) that appear on the
   *  page, keyed by the name as written — `{ Eliza: ["Elizabeth"] }`. */
  matchedForms?: Record<string, string[]>;
  /** Present across the MCP boundary only when a Memories *page* URL was
   *  resolved: the artifact URL it resolved to, so a later read can pass it
   *  directly and skip the lookup. */
  metadata?: {
    memoryArtifactUrl?: string;
  };
}

/** `imageTranscribeTool`'s own return, which always carries the text. */
export interface ImageTranscribeResult extends ImageTranscribeToolResponse {
  transcription: string;
  /** Present when `lookingFor` contained a recognized given name and expansion
   *  fired. `expanded` is the rewritten `lookingFor` the found check saw — the
   *  OCR prompt carries no names (issue #3718). Not in the MCP answer. */
  nameExpansion?: {
    original: string;
    expanded: string;
    expansions: Record<string, string[]>;
  };
  metadata: {
    imageId?: string;
    ark?: string;
    /** The artifact URL a Memories *page* URL resolved to, so a later read can
     *  pass it directly and skip the lookup. Absent when a direct artifact URL
     *  was supplied — there was nothing to resolve. */
    memoryArtifactUrl?: string;
    /** The content type sent to the OCR model (`image/jpeg`, `application/pdf`, …). */
    contentType: string;
    /** The OpenRouter model slug actually used. */
    model: string;
    /** Raw input size in bytes (sent to OCR as-is; no pre-processing). */
    sizeBytes: number;
  };
}

/** The subset of OpenRouter's chat-completions response we read. */
export interface OpenRouterChatResponse {
  choices?: Array<{
    message?: { content?: string | null };
    /** OpenAI-compatible stop reason. "length" marks an output-token-cap
     *  truncation — measured (probe: dev/probe-ocr-finish-reason.ts). "stop" is
     *  the non-cap value from the OpenAI contract; the probe captured no
     *  complete-page read, so that half is inferred, not measured. */
    finish_reason?: string | null;
    /** The provider's own un-normalized stop reason. The shipped default
     *  (Gemini) DOES normalize — it reports `finish_reason: "length"` and
     *  `native_finish_reason: "MAX_TOKENS"` together (probe:
     *  dev/probe-ocr-finish-reason.ts). We read this field as insurance for a
     *  model (reachable via the openRouterModel override) that does not
     *  normalize, or spells the cap differently. */
    native_finish_reason?: string | null;
  }>;
  error?: { message?: string; code?: number };
}
