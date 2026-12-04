import type { Principal } from "../auth/principal.js";
import { getOpenRouterApiKey, getOpenRouterModel } from "../auth/config.js";
import { memoryPageId, resolveMemoryArtifactUrl } from "../utils/memories.js";
import {
  resolveFsImageInput,
  fetchFsImageBytes,
  extractImageContextQuery,
  foldImageArkInput,
  receivedKeys,
} from "../utils/fs-image-fetch.js";
import { imageViewerUrl } from "../utils/ark.js";
import { expandLookingFor, formsOnPage } from "../utils/name-variants.js";
import {
  runOcr,
  runFoundCheck,
  buildOcrPrompt,
  OCR_TIMEOUT_MS,
  OCR_MAX_TOKENS,
  MAX_OCR_INPUT_BYTES,
  withTranscriptionSlot,
} from "../utils/ocr.js";
import { checkImageBrowseCap, recordImageBrowse } from "../utils/browse-budget.js";
import { connectorUserId } from "../utils/user-limits.js";
import { monotonicNow } from "../utils/fs-budget.js";
import { normalizeTranscription } from "../utils/staged-compaction.js";
import type {
  ImageTranscribeInput,
  ImageTranscribeResult,
  OpenRouterChatResponse,
} from "../types/image-transcribe.js";

// Re-exported so existing importers (tests, dev/probe-ocr-finish-reason.ts) keep
// their import path after the extraction to src/utils/ (issue #2183).
export { OCR_MAX_TOKENS, MAX_OCR_INPUT_BYTES };

// Connector time budget (self-hosted beta E5, issue #3996). Claude's per-call
// timeout was measured at 230s (issue #3529 item 4, 2026-11-08); 180s leaves
// room for the trip both ways and the staging write. The deadline starts when
// the tool is entered (`enteredAt` below), so the Memories lookup, the fetch
// and the OCR all spend from it. Applies only to a connector-surface caller
// (`connectorUserId(principal) !== undefined`); LOCAL and the worker keep
// today's unbudgeted behavior (the 90s fetch + its fallback, the full 180s
// `OCR_TIMEOUT_MS`).
const CONNECTOR_TRANSCRIBE_BUDGET_MS = 180_000;

// Well under the budget: the download leg measures p50 1.9s / max 8.0s
// (fs-image-fetch.ts's IMAGE_FETCH_TIMEOUT_MS comment). One attempt only for a
// connector caller — no fallback-URL retry — so this is also the whole fetch
// leg's worst case, not a per-attempt figure multiplied by two.
const CONNECTOR_FETCH_TIMEOUT_MS = 30_000;

// Reserved off the OCR budget for what runs after the OCR returns and before
// the call ends.
const CONNECTOR_STAGING_MARGIN_MS = 5_000;

/** Whichever is tighter wins: `capMs`, or what `remainingMs` leaves after
 *  `marginMs` — floored to a whole millisecond at least 1, never zero or
 *  negative. `remainingMs` comes from `monotonicNow()` (`performance.now()`),
 *  which is fractional, unlike `Date.now()`; passing a non-integer through to
 *  `fetchWithTimeout`/`AbortSignal.timeout` throws `ERR_OUT_OF_RANGE` (Node
 *  requires an integer there), so this is the one place that must round.
 *  Shared by the connector fetch-leg and OCR-leg clamps below; `marginMs`
 *  defaults to 0 for the fetch leg, which reserves nothing past it. */
function clampToBudget(remainingMs: number, capMs: number, marginMs = 0): number {
  return Math.max(1, Math.floor(Math.min(capMs, remainingMs - marginMs)));
}

/** Exactly one input form, checked HERE: `resolveFsImageInput` is shared with
 *  image_read and knows only the three FamilySearch shapes.
 *
 *  Pure and idempotent, so it runs in the exported wrapper (before a slot is
 *  taken, so a malformed call is told what conflicts rather than that the
 *  server is busy) and again in the body, which stays safe to call directly. */
function assertOneImageForm(input: ImageTranscribeInput): void {
  const forms = (["imageId", "ark", "memoryArtifactUrl"] as const).filter(
    (k) => typeof input[k] === "string" && input[k] !== "",
  );
  if (forms.length === 0) {
    throw new Error(
      `image_transcribe requires one of imageId, ark or memoryArtifactUrl. ${receivedKeys(input)}`,
    );
  }
  if (forms.length > 1) {
    throw new Error(
      `Provide exactly one of imageId, ark or memoryArtifactUrl — not ${forms.join(" and ")}.`,
    );
  }
}

/**
 * OCR a FamilySearch page scan via a hosted VLM (OpenRouter, default
 * Gemini Flash) and return the transcription as text. The image bytes go
 * host-side → OpenRouter and never cross the MCP transport, so there is no
 * size cap (unlike image_read). See docs/specs/image-transcribe-tool-spec.md.
 *
 * Holds one transcription slot for the whole call (`GENEALOGY_MAX_TRANSCRIPTIONS`,
 * self-hosted beta E4). A thin wrapper rather than a `try`/`finally` around the
 * body: the slot then covers EVERY caller of this function — `person_read`'s
 * memories phase included, which calls it directly rather than through the MCP
 * wrapper — with no re-indent of the 320-line body and no edit at the line
 * issue #3996 also works on. Off unless configured, in which case
 * `withTranscriptionSlot` calls straight through.
 *
 * INPUT SHAPE IS VALIDATED FIRST, before the slot: a caller who passes two
 * conflicting identifiers should be told which ones conflict, not that the
 * server is busy — otherwise it retries the same malformed call forever.
 */
/** Internal only, never on the MCP schema. `budgetMs` is a whole-call budget
 *  from entry, as the connector's: the fetch makes one attempt clamped to what
 *  is left, and the OCR gets the rest, so both stop at the caller's deadline
 *  (source_screen's image reads). */
export interface TranscribeOptions {
  ocrTimeoutMs?: number;
  budgetMs?: number;
}

export async function imageTranscribeTool(
  input: ImageTranscribeInput,
  principal: Principal,
  opts: TranscribeOptions = {},
): Promise<ImageTranscribeResult> {
  // Fold BEFORE validating: `imageArk` becomes `ark` here, and checking the
  // unfolded input would read a valid imageArk call as "no image input".
  // Folding is idempotent, so the body's own fold is still correct for a
  // direct call to the inner function.
  const folded = foldImageArkInput(input, "image_transcribe");
  assertOneImageForm(folded);
  return withTranscriptionSlot(() => imageTranscribeToolInner(folded, principal, opts));
}

async function imageTranscribeToolInner(
  input: ImageTranscribeInput,
  principal: Principal,
  /**
   * Internal only — not on the MCP schema, so no caller across the tool
   * boundary can set it. person_read's memories phase runs every OCR under one
   * ~40s wall-clock budget; without a cap here a single call would keep its own
   * 180s hang-catcher and go on running after the phase had already given up on
   * it, burning an OpenRouter call nothing will read. Capping the underlying
   * fetch aborts it for real rather than abandoning the promise.
   */
  opts: TranscribeOptions = {},
): Promise<ImageTranscribeResult> {
  // The connector time budget (#3996) starts HERE, at entry — before the
  // Memories lookup, the fetch and the OCR all have a chance to spend from it.
  // monotonicNow() (utils/fs-budget.ts), not Date.now(): a wall-clock step
  // (an NTP correction, a host suspend/resume) must never hand a connector
  // call MORE time than the budget actually allows.
  const enteredAt = monotonicNow();
  const isConnector = connectorUserId(principal) !== undefined;
  const budgetMs = Math.min(isConnector ? CONNECTOR_TRANSCRIBE_BUDGET_MS : Infinity, opts.budgetMs ?? Infinity);
  const budgeted = Number.isFinite(budgetMs);
  const remainingBudgetMs = (): number => budgetMs - (monotonicNow() - enteredAt);

  input = foldImageArkInput(input, "image_transcribe");
  assertOneImageForm(input);

  let pageId: string | null = null;
  let resolvedMemoryUrl = "";

  // A Memories *page* URL carries no path to the bytes, so it is resolved to
  // the direct artifact URL first. resolveFsImageInput stays synchronous, and
  // its MEMORY_ARTIFACT_PATTERN check then runs on the RESOLVED url — that is
  // the host check, unchanged.
  //
  // This resolution lives HERE, not in resolveFsImageInput, on purpose.
  // `ImageReadInput extends FsImageInput`, so a direct image_read call can
  // carry memoryArtifactUrl (server.ts refuses it over MCP) — lifting the resolve into the
  // shared resolver would quietly give image_read page-URL support, against
  // the image_transcribe-only ruling (lead, 2026-09-29; placement confirmed
  // 2026-09-30). image_read would also mostly pay the lookup and then refuse
  // the bytes on its 700 KB inline cap. One caller, so it stays in the tool
  // until there is a second.
  pageId = input.memoryArtifactUrl !== undefined ? memoryPageId(input.memoryArtifactUrl) : null;
  if (pageId !== null) resolvedMemoryUrl = await resolveMemoryArtifactUrl(pageId, principal);
  const forFetch =
    pageId !== null ? { ...input, memoryArtifactUrl: resolvedMemoryUrl } : input;

  const resolved = resolveFsImageInput(forFetch, "image_transcribe");

  // The hard image cap (§5.8): refuse before the fetch and the OCR.
  const browse = await checkImageBrowseCap(input, undefined, "image_transcribe", principal);

  // Resolve credentials/config before FETCHING the image: a missing key should
  // fail fast and never leave a fetched scan unused. It sits below the input
  // resolve on purpose — hoisting it above made a malformed ark report a
  // missing OpenRouter key instead of its own shape error. The Memories lookup
  // above is the one call a keyless page-URL request can still waste, and it
  // is small; the image fetch, which is not, is still behind this.
  const apiKey = await getOpenRouterApiKey(principal);
  const model = await getOpenRouterModel(principal);

  // One download attempt for a connector caller — no fallback-URL retry —
  // with a per-attempt timeout well under the connector budget (#3996).
  // clampToBudget floors at 1ms: a memoryArtifactUrl fetch hands this value
  // straight to AbortSignal.timeout() (fetchFsImageBytes sends no principal
  // for that shape), which throws on a negative number rather than failing
  // cleanly, if the Memories lookup above already spent the whole budget.
  const fetched = await fetchFsImageBytes(
    resolved.url,
    budgeted ? undefined : resolved.fallbackUrl,
    principal,
    resolved.memoryShape,
    budgeted
      ? { timeoutMs: clampToBudget(remainingBudgetMs(), isConnector ? CONNECTOR_FETCH_TIMEOUT_MS : Infinity) }
      : {},
  );
  await recordImageBrowse(browse);
  const { bytes, contentType, sizeBytes } = fetched;

  // Expand recognized given names in lookingFor with historical diminutives
  // (issue #607). The model reads this as natural language, so all forms
  // (including scribal abbreviations with periods) are included. It feeds ONLY
  // the text-only found check below — never the OCR prompt, where a hinted name
  // primes the read to return it in rows the page does not have (issue #3718).
  const lookingForExpansion = input.lookingFor
    ? expandLookingFor(input.lookingFor)
    : null;
  const expandedLookingFor = lookingForExpansion?.expanded ?? input.lookingFor;

  // One budget spans the OCR read AND the found check: the second call runs on
  // what the first leaves, so lookingFor never widens this leg's worst case.
  // Reuses clampToBudget for the same cap-at-OCR_TIMEOUT_MS shape the
  // connector clamps below use; `opts.ocrTimeoutMs` is always a whole
  // millisecond value, so clampToBudget's floor is a no-op here.
  const nominalOcrBudgetMs = clampToBudget(opts.ocrTimeoutMs ?? OCR_TIMEOUT_MS, OCR_TIMEOUT_MS);
  // For a connector caller, additionally clamp to what the overall 180s budget
  // has left (minus a fixed margin for what runs after the OCR returns) — whichever cap is tighter wins, so person_read's own ~40s
  // memories-phase budget (`opts.ocrTimeoutMs`) still applies even here.
  // runOcr/runFoundCheck stay principal-free (#3996); this is computed here,
  // not passed down.
  const ocrBudgetMs = budgeted
    ? clampToBudget(remainingBudgetMs(), nominalOcrBudgetMs, isConnector ? CONNECTOR_STAGING_MARGIN_MS : 0)
    : nominalOcrBudgetMs;
  const ocrStartedAt = Date.now();

  // The transport, the size refusal, the single transport retry, the status
  // triage and the truncation detection all live in utils/ocr.ts (issue #2183)
  // so volume_bisect can probe a page without pasting them.
  const ocr = await runOcr({
    bytes,
    contentType,
    sizeBytes,
    prompt: buildOcrPrompt(),
    apiKey,
    model,
    timeoutMs: ocrBudgetMs,
    maxTokens: OCR_MAX_TOKENS,
  });
  const transcription = normalizeTranscription(ocr.text);
  const truncated = ocr.truncated;
  const truncationNotice = ocr.truncationNotice;

  // `found` comes from a SECOND, text-only call over the transcription — the
  // OCR prompt carries no lookingFor (issue #3718). Skipped on a truncated
  // read: a target may sit below the cut, so a half-read page must never yield
  // a clean NOT FOUND negative (#1974). Best-effort — any failure omits `found`
  // (the transcription is the primary payload).
  const key = input.lookingFor?.trim();
  let found: "FOUND" | "NOT FOUND" | undefined;
  if (key && !truncated) {
    try {
      found = await runFoundCheck({
        transcription,
        lookingFor: expandedLookingFor ?? key,
        apiKey,
        model,
        timeoutMs: Math.max(1, ocrBudgetMs - (Date.now() - ocrStartedAt)),
      });
    } catch {
      found = undefined;
    }
  }
  // Name the forms that let a FOUND page match, so a caller never reads
  // "Elizabeth" on a FOUND page for "Eliza" as a different person (#4587).
  const matchedForms =
    found === "FOUND" && lookingForExpansion
      ? formsOnPage(lookingForExpansion.byWrittenName, transcription)
      : null;

  const viewerUrl = imageViewerUrl(
    { imageId: input.imageId, ark: input.ark },
    extractImageContextQuery,
  );

  return {
    transcription,
    // The page's image name, so the page before or after it can be read by that
    // name's image number minus or plus 1 (issue #4677).
    ...(input.imageId !== undefined ? { imageId: input.imageId } : {}),
    ...(viewerUrl ? { viewerUrl } : {}),
    ...(truncated ? { truncated: true as const, truncationNotice } : {}),
    ...(found ? { found } : {}),
    ...(matchedForms ? { matchedForms } : {}),
    ...(lookingForExpansion && input.lookingFor
      ? {
          nameExpansion: {
            original: input.lookingFor,
            expanded: lookingForExpansion.expanded,
            expansions: lookingForExpansion.expansions,
          },
        }
      : {}),
    metadata: {
      ...(input.imageId !== undefined ? { imageId: input.imageId } : {}),
      ...(input.ark !== undefined ? { ark: input.ark } : {}),
      // The artifact url a Memories PAGE url resolved to. Returned so the caller
      // can pass it directly next time: person_read's spec tells readers
      // artifact_url "saves the lookup", and without this the one caller that
      // just performed the lookup is the only one that cannot benefit from it.
      ...(pageId !== null ? { memoryArtifactUrl: resolvedMemoryUrl } : {}),
      contentType,
      model,
      sizeBytes,
    },
  };
}
