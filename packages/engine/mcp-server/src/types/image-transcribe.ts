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
  /** A project-relative POSIX path to an uploaded image or PDF inside the
   *  project folder (`uploads/<name>` is where the hosted upload endpoint puts
   *  them). Requires `projectPath`. Read through the ProjectStore, sniffed by
   *  magic bytes, fetched with NO FamilySearch token (issue #2048). */
  file?: string;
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
  /** Absolute project-folder path. When it names a project, the page is
   *  staged under it and the fetched JPEG saved under images/<key>.jpg, its
   *  project-relative path returned as `imageRef` (§8.5). Absent, or a folder
   *  that is not a project, the MCP call returns the text inline and saves
   *  nothing (issue #4136); a `file` input needs a project. */
  projectPath?: string;
  /** The `pli_` plan item this read executes; the tool's own log entry for the
   *  read is filed under it (issue #4721). Absent or null for an ad-hoc read. */
  planItemId?: string | null;
}

/**
 * What `image_transcribe` returns across the MCP boundary, shaped by
 * `compactImageTranscribeAnswer`. In a project (issue #2490) the page is staged
 * and `transcription` is dropped, so it is present only when `staged` is null.
 * With no project (issue #4136) nothing is staged and `transcription` is always
 * present, cut at `INLINE_TRANSCRIPTION_MAX_CHARS`. person_read's in-process
 * call gets `ImageTranscribeResult`.
 */
export interface ImageTranscribeToolResponse {
  /** Faithful full-page OCR. Never doctored: its layout is cleaned losslessly
   *  (`normalizeTranscription`), and a truncation is signalled by the sibling
   *  `truncated`/`truncationNotice` fields, not by splicing prose into this
   *  text. Across the MCP boundary, present with no project, or in a project
   *  only when staging failed; inline, it is cut at
   *  `INLINE_TRANSCRIPTION_MAX_CHARS` and `truncationNotice` says so. */
  transcription?: string;
  /** The FamilySearch image read, as `<film>_<image number>` ("004971593_00933"),
   *  so the page before or after it is that image number minus or plus 1. An
   *  `imageId` input is returned as given; an `ark` read in a project gives the
   *  name its resolver answers, absent when that lookup gives none. Never present
   *  for a `file` or a memory (issue #4677). */
  imageId?: string;
  /** FamilySearch viewer URL for the image that was transcribed. Present for
   *  imageId and ark inputs; absent for file and memoryArtifactUrl (issue #2854). */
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
  /** Project-relative path of the saved scan (images/<key>.jpg), present only
   *  when projectPath was supplied and the save succeeded (§8.5). */
  imageRef?: string;
  /**
   * The staging handle (search-result-staging-spec.md), present iff
   * `projectPath` was given: the transcription is retained host-side as a
   * one-element `results[]` envelope under results/.staging/ and
   * `research_log_append({ stagedResultsRef })` finalizes it into the log
   * entry's sidecar. `null` when staging failed (see `stagingError`).
   */
  staged?: { resultsRef: string; returnedCount: number } | null;
  /** Why `staged` is null — staging is best-effort and never fails the read. */
  stagingError?: string;
  /**
   * What a caller triages on without the full text (issue #2489), built by
   * `transcriptionDigest`: the id the staged element carries, the staged
   * transcription's length, and a bounded excerpt of its opening words.
   * Present iff `projectPath` was given.
   */
  digest?: {
    id: string;
    chars: number;
    excerpt: string;
  };
  /** Present across the MCP boundary only when a Memories *page* URL was
   *  resolved: the artifact URL it resolved to, so a later read can pass it
   *  directly and skip the lookup. */
  metadata?: {
    memoryArtifactUrl?: string;
  };
  /** In a project, the indexed names of every held record whose source's
   *  `image_ark` is the page read (`attachIndexReadings`, issue #4578); a reading
   *  of the page (`isPageReading`: it disputes the index, or adds a fact the index
   *  lacks) is left out. Absent when no held source
   *  names that page, and for a `file`. */
  indexReadings?: IndexReading[];
  /** In a project, always: the transcription is one machine reading, to be
   *  shown beside the index, never over it (issue #4578). */
  readingNote?: string;
  /** Present when the page was not read again: the project already held a
   *  complete reading of it, logged under this entry, and that text is what this
   *  answer stages. `found` is still checked afresh against `lookingFor`. */
  reusedFrom?: string;
  /** The log entry the tool wrote for this read (issue #4721), present when a
   *  staged read was logged. */
  logId?: string;
  /** Why the tool's own log write was refused; the read still answers. */
  logRefused?: string[];
}

/** One indexed name of a held record on the page read. */
export interface IndexReading {
  sourceId: string;
  recordId: string;
  role: string;
  /** The name as the index gives it; a given name the index left blank is
   *  simply absent from it. */
  name: string;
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
    /** The project-relative ref that was read, for a `file` input. */
    file?: string;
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

/** The element `image_transcribe` stages (snake_case: persisted project state). */
export interface StagedTranscription {
  /** The imageId / ark / memory URL, or `capture:<basename>` for a `file`. */
  id: string;
  /** The input read, and for an imageId or ark its FamilySearch image group's
   *  coverage place ("Trumbull, Ohio, United States"): the place every coverage
   *  of the film shares, absent when the lookup failed or found none.
   *  research_append takes the record's country from it. */
  source: { imageId?: string; ark?: string; memoryArtifactUrl?: string; file?: string; place?: string };
  content_type: string;
  size_bytes: number;
  model: string;
  transcription: string;
  truncated?: true;
  found?: "FOUND" | "NOT FOUND";
  /** The scan this text was read from, as `images/<key>.jpg`; absent whenever
   *  no scan was retained (a failed save, non-image content such as a PDF, or a
   *  `file` input). `extraction_append` cites it as the source's `image_filename`. */
  image_ref?: string;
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
