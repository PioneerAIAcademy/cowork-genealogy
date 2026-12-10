// Resolve + authenticated fetch for FamilySearch distribution page scans and
// Memories, for `image_read`.

import type { Principal } from "../auth/principal.js";
import { rejectedTokenMessage } from "../auth/config.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fetchWithTimeout } from "./http.js";
import { fsFetchWithTimeout } from "./fs-fetch.js";
import { toArk, arkToUrl, isDocumentImageArk, findDocumentImageArk, dgsImageId, IMAGE_ID_PATTERN, UNPREFIXED_IMAGE_ID_RE } from "./ark.js";
import { RoutineAnswer } from "../tool-result.js";

// fetchWithTimeout's budget covers headers and body together, and a full-size
// page scan at typical throughput needs more than the 30s default to finish
// streaming. The download leg measures p50 1.9s / max 8.0s, so 90s is deliberate
// headroom for the download leg.
const IMAGE_FETCH_TIMEOUT_MS = 90_000;

// `ark` accepts either an already-resolved distribution URL (the pre-#267
// input shapes, for callers that already have one) or a FamilySearch
// document-image ARK (3:1:/3:2:, e.g. fulltext_search's `id`), which has no
// other resolver in this codebase. Verified live (2026-07-07): fetching a
// 3:1:/3:2: ARK's resolver URL redirects straight to the image bytes. A 1:2:
// record ARK (e.g. record_search's `recordArk`) does not — its resolver
// returns an HTML shell, not an image — so that shape is deliberately not
// accepted here; only 3:1:/3:2: are.
const ARK_PATTERN = /^https:\/\/sg30p0\.familysearch\.org\/.+\/\$dist$/;
const DGS_URL_PATTERN =
  /^https:\/\/(www\.)?familysearch\.org\/das\/v2\/dgs:[^/]+\/dist\.jpg$/;

// A `3:1:`/`3:2:` ARK is not always self-sufficient: some are waypoints into
// a multi-image film/register, and the bare resolver redirect can land on an
// arbitrary image within that group rather than the one the caller means.
// FamilySearch's own browser viewer disambiguates with query params — e.g.
// .../ark:/61903/3:1:XXXX-XXX?lang=en&i=112&cc=1858355&groupId=1858355 — so
// when the caller passes a full URL carrying these, forward them rather than
// discarding them the way toArk()'s bare-ARK extraction otherwise would.
// Observed live (2026-08-03): the bare ARK for a multi-image entry did not
// resolve to any document at all without this context — though a later
// live check on the same ARK (2026-08-05) got a 200. FamilySearch's
// resolver behavior here isn't fully understood/may not be stable, which is
// exactly why fetchFsImageBytes retries the bare URL as a fallback (below)
// rather than assuming forwarding these params is always correct.
const IMAGE_CONTEXT_PARAMS = ["i", "cc", "groupId"] as const;

export function extractImageContextQuery(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "";
  }
  const params = new URLSearchParams();
  for (const key of IMAGE_CONTEXT_PARAMS) {
    const value = url.searchParams.get(key);
    if (value !== null) params.set(key, value);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export interface FsImageInput {
  imageId?: string;
  ark?: string;
  /** A FamilySearch *memory* artifact URL (the `about` of a memory
   *  sourceDescription). Unlike imageId/ark, this is already a direct bytes
   *  URL, so it is passed through rather than resolved. Host-validated below. */
  memoryArtifactUrl?: string;
}

// A memory artifact URL, as served by the memories API's `about`. Measured
// 2026-09-15 over the 221-memory / 3-person probe corpus: 221 of 221 sat on
// sg30p0.familysearch.org with a path ending `/dist.<ext>` and a `ctx` query
// param. Validated rather than trusted because it arrives as data from an
// upstream response; an unvalidated URL here would be a fetch of an
// arbitrary host driven by an external service's payload.
const MEMORY_ARTIFACT_PATTERN =
  /^https:\/\/sg30p0\.familysearch\.org\/.+\/dist\.[A-Za-z0-9]+(\?.*)?$/;

/**
 * The single host check for a memory artifact URL, shared by both legs that
 * fetch one. The image leg validated and the story leg did not, which left the
 * two reading the SAME upstream field (`sourceDescriptions[].about`) under
 * different rules. Neither leg attaches a credential, so this is defence in
 * depth rather than a live hole -- but a host check that only one caller
 * performs is one refactor away from being no check at all.
 */
export function isMemoryArtifactUrl(url: string): boolean {
  return MEMORY_ARTIFACT_PATTERN.test(url);
}

// Memory artifacts are NOT all images: the same corpus carried application/pdf
// (29 of 221), and a PDF is exactly the high-value record type here (wills,
// certificates, compiled histories); image_read returns one as the PDF.
// audio/* and video/* never reach here: memories.ts
// drops them before the artifact is ever resolved.
const MEMORY_ARTIFACT_CONTENT_TYPES = ["image/", "application/pdf"];

function isAcceptableArtifactType(contentType: string, memoryShape: boolean): boolean {
  if (contentType.startsWith("image/")) return true;
  return memoryShape && MEMORY_ARTIFACT_CONTENT_TYPES.some((t) => contentType.startsWith(t));
}

function imageIdToUrl(imageId: string): string {
  if (!IMAGE_ID_PATTERN.test(imageId)) {
    throw new Error(
      "Unrecognized imageId. Expected an Image Group Number of the form " +
        "NUMBER_NUMBER (e.g. 004884748_02613)."
    );
  }
  return `https://familysearch.org/das/v2/dgs:${imageId}/dist.jpg`;
}

function arkToImageUrl(ark: string): { url: string; fallbackUrl?: string } {
  if (ARK_PATTERN.test(ark) || DGS_URL_PATTERN.test(ark)) {
    return { url: ark };
  }
  const canonical = toArk(ark);
  if (isDocumentImageArk(canonical)) {
    const base = arkToUrl(canonical);
    const query = extractImageContextQuery(ark);
    // Only offer a fallback when we actually appended context params — if
    // there's nothing to strip, primary and fallback would be identical.
    return query ? { url: base + query, fallbackUrl: base } : { url: base };
  }
  const unprefixed = ark.trim();
  if (UNPREFIXED_IMAGE_ID_RE.test(unprefixed)) {
    return { url: arkToUrl(`ark:/61903/3:1:${unprefixed}`) };
  }
  throw new RoutineAnswer(
    "Unrecognized ark. Expected a FamilySearch document-image ARK " +
      "(ark:/61903/3:1:... or 3:2:..., a bare 3:1:.../3:2:... id, an " +
      "unprefixed XXXX-XXXX-XXXX-X id (treated as 3:1:), or a resolver URL " +
      "for one), a DeepZoomCloud ARK URL (ending in /$dist), or a DGS " +
      "distribution URL (dgs:.../dist.jpg). Pass the FamilySearch page URL or " +
      "ARK exactly as the user gave it, including its 3:1:/3:2: prefix; do not " +
      "build an imageId from a groupId or an i= index."
  );
}

/**
 * The keys a call carried, for the error that finds no image input among
 * them: an unrecognized key reads as no input at all, and naming it is what
 * shows the caller which name it got wrong.
 */
export function receivedKeys(input: object | null | undefined): string {
  const keys = Object.entries(input ?? {}).map(([key, value]) =>
    value === "" ? `${key} (empty)` : typeof value === "string" ? key : `${key} (not a string)`,
  );
  return keys.length > 0 ? `Received keys: ${keys.join(", ")}.` : "Received no keys.";
}

/**
 * Respell an `ark` whose query string or fragment would otherwise stop
 * arkToImageUrl from recognizing it. A distribution URL loses the query; a
 * bare `3:1:`/`3:2:` id or an unprefixed id becomes its canonical ARK with the
 * query kept, so its i=/cc=/groupId= are forwarded exactly as they are for the
 * canonical spelling. A spelling arkToImageUrl already reads (a canonical ARK,
 * a resolver URL) is returned unchanged, so its label and saved-image key do
 * not move.
 */
function respellArk(ark: string): string {
  const trimmed = ark.trim();
  const cut = trimmed.search(/[?#]/);
  if (cut === -1 || isDocumentImageArk(toArk(trimmed))) return ark;
  const path = trimmed.slice(0, cut);
  if (ARK_PATTERN.test(path) || DGS_URL_PATTERN.test(path)) return path;
  const query = trimmed.slice(cut);
  const canonical = toArk(path);
  if (isDocumentImageArk(canonical)) return canonical + query;
  if (UNPREFIXED_IMAGE_ID_RE.test(path)) return `ark:/61903/3:1:${path}${query}`;
  return ark;
}

/**
 * Which of `ark` and `imageArk` to read when both are given, or null when they
 * do not name the same image. `ark` when the two would fetch the same URL.
 * When they are one ARK and only one side carries i=/cc=/groupId= (that side's
 * fallback URL is the other side's URL), the side carrying them, whichever key
 * it came in on: on a multi-image waypoint ARK `i=` picks the page, so the bare
 * side could read a different image.
 */
function sameImageChoice(ark: string, imageArk: string): string | null {
  if (ark.trim() === imageArk.trim()) return ark;
  try {
    const fromArk = arkToImageUrl(respellArk(ark));
    const fromAlias = arkToImageUrl(respellArk(imageArk));
    if (fromArk.url === fromAlias.url || fromArk.fallbackUrl === fromAlias.url) return ark;
    if (fromAlias.fallbackUrl === fromArk.url) return imageArk;
    return null;
  } catch {
    return null;
  }
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

/**
 * The `ark` a caller meant, settled before the input forms are counted.
 * `imageArk` is record_read's name for a page image and the key
 * research_log_append logs an image entry under, so callers carry it forward;
 * server.ts's unknown-argument guard accepts it as an alias on image_read, and without this fold the value would be dropped and the
 * call fail as if no image had been named. When both name the same
 * image, sameImageChoice says which is read; two that do not are refused
 * rather than one being picked, and so is an `ark` that is not a string, which
 * would otherwise be dropped for `imageArk` without a word. The resulting
 * `ark` is respelled by respellArk.
 */
export function foldImageArkInput<T extends { ark?: string; imageArk?: string }>(
  given: T,
  caller: string,
): T {
  // A call with no arguments arrives as undefined; read it as no keys so the
  // no-input error can say so.
  const input = given ?? ({} as T);
  const rawArk: unknown = input.ark;
  if (rawArk !== undefined && typeof rawArk !== "string") {
    throw new Error(
      `${caller} was given an ark that is not a string (${kindOf(rawArk)}). Pass ark as a ` +
        "string: the ARK (ark:/61903/3:1:...) or page URL exactly as it was given.",
    );
  }
  let folded = input;
  const alias = input.imageArk;
  if (typeof alias === "string" && alias.trim() !== "") {
    const { imageArk: _alias, ...rest } = input;
    const ark = typeof input.ark === "string" && input.ark.trim() !== "" ? input.ark : undefined;
    const chosen = ark === undefined ? alias : sameImageChoice(ark, alias);
    if (chosen === null) {
      throw new Error(
        `${caller} was given both ark ('${ark}') and imageArk ('${alias}'), which do not ` +
          "name the same image. imageArk is another name for ark: pass only one.",
      );
    }
    folded = { ...rest, ark: chosen } as T;
  }
  return typeof folded.ark === "string" ? { ...folded, ark: respellArk(folded.ark) } : folded;
}

/**
 * Resolve an imageId/ark input to a distribution-image URL plus a human
 * label. Requires exactly one of imageId / ark. `caller` names the tool for
 * the both-missing error so each tool's message reads naturally.
 *
 * `fallbackUrl`, when present, is the same ARK resolved WITHOUT the
 * i=/cc=/groupId= context params — see fetchFsImageBytes, which retries
 * against it when the context-forwarded URL doesn't return an image (the
 * params are a best-effort disambiguation hint for multi-image ARKs, not
 * something every ARK accepts).
 */
export function resolveFsImageInput(
  input: FsImageInput,
  caller: string
): { url: string; label: string; fallbackUrl?: string; memoryShape: boolean } {
  const keys = "imageId, ark, or memoryArtifactUrl";
  const given = [input.imageId, input.ark, input.memoryArtifactUrl].filter(
    (v) => v !== undefined
  ).length;
  if (given > 1) {
    throw new Error(`Provide exactly one of ${keys}.`);
  }
  if (input.memoryArtifactUrl !== undefined) {
    if (!MEMORY_ARTIFACT_PATTERN.test(input.memoryArtifactUrl)) {
      throw new Error(
        "Unrecognized memoryArtifactUrl. Expected either a FamilySearch memory " +
          "artifact URL on sg30p0.familysearch.org ending in /dist.<ext>, or " +
          "a Memories page URL " +
          "https://www.familysearch.org/photos/artifacts/<id> or " +
          "https://www.familysearch.org/memories/<id>, where <id> is digits."
      );
    }
    return {
      url: input.memoryArtifactUrl,
      label: input.memoryArtifactUrl,
      memoryShape: true,
    };
  }
  if (input.imageId !== undefined) {
    return {
      url: imageIdToUrl(input.imageId),
      label: input.imageId,
      memoryShape: false,
    };
  }
  if (input.ark !== undefined) {
    const { url, fallbackUrl } = arkToImageUrl(input.ark);
    return { url, label: input.ark, fallbackUrl, memoryShape: false };
  }
  throw new Error(
    `${caller} requires one of ${keys}. ${receivedKeys(input)}`
  );
}

export interface FetchedFsImage {
  bytes: Uint8Array;
  /** Normalized MIME type, e.g. "image/jpeg" (charset stripped). */
  contentType: string;
  sizeBytes: number;
  /** Whichever of url/fallbackUrl actually returned the image — so callers
   *  that report the URL back (e.g. image_read's metadata.url) don't cite
   *  a URL that actually failed when the fallback is what worked. */
  resolvedUrl: string;
  /** Where the bytes finally came from, after FamilySearch's redirects: the
   *  response's own `url`. It names the stored image (`…/<apid>/dist.jpg`),
   *  which is what `lookUpImageId` checks an image id against. Undefined when
   *  the response carried none. */
  finalUrl?: string;
}

interface FetchAttempt {
  ok: boolean;
  status: number;
  statusText: string;
  contentType?: string;
  bytes?: Uint8Array;
  /** The response's own `url`, after redirects. */
  finalUrl?: string;
  /** Set only when the response was 2xx but not an image — distinguished from
   *  a plain HTTP failure so the final error message stays specific about
   *  which one happened, per the last attempt made. */
  nonImageContentType?: string;
}

async function attemptFsImageFetch(
  url: string,
  principal: Principal | null,
  memoryShape: boolean,
  /** Lower the per-attempt budget; defaults to the multi-MB scan size. */
  timeoutMs: number = IMAGE_FETCH_TIMEOUT_MS
): Promise<FetchAttempt> {
  // A memory artifact is served publicly: measured 2026-09-15, the same
  // artifact returned 200 with no headers at all, with a UA only, and
  // with bearer+UA alike. No token is requested for this shape, so a
  // caller with no FamilySearch session can still read one -- and no
  // credential is sent to a URL that arrived in a response body.
  const fetchHeaders: Record<string, string> = {
    Accept: memoryShape ? "image/*,application/pdf,*/*" : "image/*,*/*",
    "User-Agent": BROWSER_USER_AGENT,
  };
  const response = principal
    ? await fsFetchWithTimeout(principal, url, { headers: fetchHeaders }, timeoutMs)
    : await fetchWithTimeout(url, { headers: fetchHeaders }, timeoutMs);
  if (!response.ok) {
    return { ok: false, status: response.status, statusText: response.statusText };
  }
  const rawContentType = response.headers.get("content-type") ?? "image/jpeg";
  if (!isAcceptableArtifactType(rawContentType, memoryShape)) {
    return {
      ok: false,
      status: response.status,
      statusText: response.statusText,
      nonImageContentType: rawContentType,
    };
  }
  // A mid-stream abort is translated by fetchWithTimeout itself — it wraps the
  // body readers, not just the fetch — so this needs no local handling.
  const buffer = await response.arrayBuffer();
  return {
    ok: true,
    status: response.status,
    statusText: response.statusText,
    contentType: rawContentType.split(";")[0].trim(),
    bytes: new Uint8Array(buffer),
    ...(typeof response.url === "string" && response.url ? { finalUrl: response.url } : {}),
  };
}

/** Appended to a page-scan 403. Hedged, and it does not claim the session
 *  works: a 403 does not test the session, and FamilySearch's edge also answers
 *  403 to a blocked or rate-limited request (catalog-search.ts), which a later
 *  retry clears. */
export const RESTRICTED_IMAGE_GUIDANCE =
  "This image is most likely restricted for this account or location. Many " +
  "FamilySearch films can be viewed only at a FamilySearch Center or affiliate " +
  "library. This is not a sign-in problem, and reconnecting or logging in again " +
  "will not change it. If other images in the same film open, the refusal may " +
  "be temporary: try this one again later.";

/** Appended to a memory-artifact 403. The artifact is fetched with no account
 *  (see fetchFsImageBytes), so the text cannot say whose access is missing; no
 *  restricted memory has been sampled (memories.ts). */
export const RESTRICTED_MEMORY_GUIDANCE =
  "This memory's file is not publicly readable, and this tool cannot read it. " +
  "Reconnecting or logging in again will not change that.";

/**
 * Fetch the raw bytes of a FamilySearch distribution image, authenticated.
 * Reuses getValidToken(principal) + BROWSER_USER_AGENT. Throws on non-2xx or a
 * non-image content-type. Imposes no size cap — callers decide what to do
 * with the bytes (image_read shrinks them under the transport cap).
 *
 * `fallbackUrl`, when given, is retried if the primary URL doesn't return an
 * image — this is what makes the i=/cc=/groupId= forwarding in
 * resolveFsImageInput safe: those params disambiguate a multi-image ARK, but
 * an out-of-range `i=` on a single-image ARK makes FamilySearch return an
 * HTML page instead of erroring, so the caller can't tell in advance whether
 * forwarding them will help or hurt. Retrying the bare resolver URL recovers
 * the pre-forwarding behavior instead of failing a document that worked fine
 * before.
 */
export async function fetchFsImageBytes(
  url: string,
  fallbackUrl: string | undefined,
  principal: Principal,
  memoryShape = false,
  /** Lower the per-attempt budget. A probe must fit inside Cowork's 60s call
   *  abort alongside two other legs (volume-bisect-tool-spec.md §8); the default
   *  is a hang-catcher sized for a multi-MB scan, not for a probe. */
  opts: { timeoutMs?: number } = {}
): Promise<FetchedFsImage> {
  // A memory artifact needs no credential (measured), and asking for one would
  // make a public read fail for an unauthenticated caller with an auth error.
  const authedPrincipal = memoryShape ? null : principal;

  let attempt = await attemptFsImageFetch(url, authedPrincipal, memoryShape, opts.timeoutMs);
  let resolvedUrl = url;
  if (!attempt.ok && fallbackUrl) {
    const fallback = await attemptFsImageFetch(fallbackUrl, authedPrincipal, memoryShape, opts.timeoutMs);
    // A primary 401/403 says what is wrong — a rejected token, a restricted
    // image — and a failing fallback must not replace it with a 404 or an HTML
    // page whose guidance sends the agent back to record_read.
    const primaryRefused = attempt.status === 401 || attempt.status === 403;
    if (fallback.ok || !primaryRefused) {
      attempt = fallback;
      resolvedUrl = fallbackUrl;
    }
  }

  if (!attempt.ok || !attempt.bytes || attempt.contentType === undefined) {
    if (attempt.nonImageContentType !== undefined) {
      throw new Error(
        `Expected ${memoryShape ? "an image or PDF" : "an image"} response ` +
          `but got content-type: ${attempt.nonImageContentType}`
      );
    }
    // A 401 on a fetch that sent a bearer is a rejected token: restricted images
    // answer 403, and the committed runlogs hold no image 401 at all (#3905). A
    // memory artifact sends no bearer, so its 401 is not one the user can fix.
    if (attempt.status === 401 && authedPrincipal !== null) {
      throw new Error(await rejectedTokenMessage(principal));
    }
    // On a 400/404 for a URL carrying a 3:1:/3:2: document-image ARK, name the
    // likely cause. The agent's most common mistake is constructing an image
    // ARK from a record ARK by changing the type prefix — the resulting id is
    // syntactically valid but belongs to a different (or non-existent) entity.
    //
    // Deliberately only those two statuses, not the whole 4xx range: they are
    // the ones that mean the identifier itself is wrong. The rest mean the ARK
    // is real and the caller cannot have it right now — 403 is a
    // rights-restricted image (its own branch below), 429 a rate limit — and
    // re-fetching from record_read returns the same ARK, so the guidance sends the agent in a
    // circle. 403 outnumbers 400 among ark failures in the committed runlogs —
    // creszentia-haas-birth's are restricted images, and issue #2392 carved
    // that cause out explicitly. The 400s this guidance is for are
    // pedro-chaves-spouse's; the 404s are ids that resolve to nothing, which is
    // the same defect.
    //
    // Memory artifacts are excluded for the same reason: person_read's
    // artifact_url carries a 3:1: ARK (eval/fixtures/mcp/
    // person-read-flynn-family.json) that appears in neither record_read's
    // imageArk nor image_search, so naming those two would be a dead end.
    // statusText is routinely EMPTY on the very failure this targets: the
    // corpus records the live text as "FamilySearch image fetch failed: 400 "
    // with nothing after the code, so interpolating it unconditionally left a
    // stray "400 ." once a sentence was appended.
    const failed = attempt.statusText
      ? `FamilySearch image fetch failed: ${attempt.status} ${attempt.statusText}`
      : `FamilySearch image fetch failed: ${attempt.status}`;

    // Keyed on the URL's SHAPE, not only the memoryShape flag: a memory
    // artifact URL reaches this function with memoryShape false whenever it
    // arrives through `ark` rather than `memoryArtifactUrl` (it fails
    // ARK_PATTERN, so arkToImageUrl resolves its embedded 3:1: ark), and the
    // guidance would then name two tools that can never return it.
    const isMemory = memoryShape || isMemoryArtifactUrl(resolvedUrl);

    // A 403 is a restricted image, not a sign-in problem, and the bare status
    // was read as one: lucia-skora-parents' agent called login on Center-only
    // films and wrote the wrong reason into its proof, and
    // maria-stockburger-son's told the researcher to log in. Neither text may
    // match REAUTH_HITS or REAUTH_ENTRY (apps/server/proto/turn.py), which the
    // prototype counts as auth failures; turn.py's broader REAUTH reads only
    // place_search results in its kill check, so it is not a constraint here.
    if (attempt.status === 403) {
      throw new Error(
        `${failed}. ${isMemory ? RESTRICTED_MEMORY_GUIDANCE : RESTRICTED_IMAGE_GUIDANCE}`
      );
    }

    if (!isMemory && (attempt.status === 400 || attempt.status === 404)) {
      const ark = findDocumentImageArk(resolvedUrl);
      if (ark) {
        throw new Error(
          `${failed}. The ark ${ark} may not be a valid document-image ` +
            "identifier. Use record_read's imageArk field — do not construct " +
            "one from a record ark by changing the type prefix. If the ark came " +
            "from a page URL carrying i=/cc=/groupId=, pass that full URL rather " +
            "than the bare ark: some arks are waypoints into a multi-image film " +
            "and do not resolve without it. (image_search returns image ids, not " +
            "arks, and needs an imageGroupNumber from volume_search.)"
        );
      }
      // An image id is a film number and a place on the film, so a 404 on one
      // is a place the film does not have: past its last image, before its
      // first, or in a gap between two runs. Measured 2026-12-10 (#5219): one
      // past a film's end and sequence 00000 both answer 404.
      const imageId = attempt.status === 404 ? dgsImageId(resolvedUrl) : undefined;
      if (imageId) {
        const film = imageId.split("_")[0];
        throw new Error(
          `${failed}. No image ${imageId}: it may be before the first image of film ` +
            `${film}, after its last, or in a gap. image_search with imageGroupNumber ` +
            `${film} gives the film's image ids.`
        );
      }
    }
    throw new Error(failed);
  }

  return {
    bytes: attempt.bytes,
    contentType: attempt.contentType,
    resolvedUrl,
    sizeBytes: attempt.bytes.byteLength,
    ...(attempt.finalUrl ? { finalUrl: attempt.finalUrl } : {}),
  };
}

/** The lookup is one small JSON answer (0.3 to 1.2 s measured); this is a
 *  hang-catcher, kept short because the image is already in hand. */
const IMAGE_ID_LOOKUP_TIMEOUT_MS = 10_000;

/** True for a document-image ARK's resolver URL on familysearch.org, the one
 *  URL that answers a JSON request with the stored image's `name`. A `/$dist`
 *  URL and a Memory's file URL are on another host and are not asked. */
function isArkResolverUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      /^(www\.)?familysearch\.org$/.test(parsed.hostname) &&
      isDocumentImageArk(decodeURIComponent(parsed.pathname).replace(/^\//, ""))
    );
  } catch {
    return false;
  }
}

/** True when `apid` is one whole segment of the URL's path. */
function pathHasSegment(url: string, apid: string): boolean {
  try {
    return new URL(url).pathname.split("/").includes(apid);
  } catch {
    return false;
  }
}

/**
 * The image id (`004995614_02061`) of the page an image ARK's bytes came from,
 * or undefined.
 *
 * Asked for JSON, a 3:1:/3:2: ARK's resolver URL answers with the stored image's
 * `name` (its image id) and `apid`. `url` is the URL the bytes were fetched from
 * and `finalUrl` where they finally came from, which names the stored image as
 * `…/<apid>/dist.jpg`. The id is returned only when the two `apid`s are the
 * same, so it is the id of the page returned and not of another page of a
 * multi-image ARK (image-read-spec.md, "The pages before and after").
 *
 * Never throws and never fails the read: any answer it cannot use is undefined.
 */
export async function lookUpImageId(
  url: string,
  finalUrl: string | undefined,
  principal: Principal,
): Promise<string | undefined> {
  if (!finalUrl) return undefined;
  if (!isArkResolverUrl(url)) return undefined;
  try {
    const response = await fsFetchWithTimeout(
      principal,
      url,
      { headers: { Accept: "application/json", "User-Agent": BROWSER_USER_AGENT } },
      IMAGE_ID_LOOKUP_TIMEOUT_MS,
    );
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.ok || !contentType.includes("json")) {
      // An unread body holds its socket until it is collected.
      await response.text().catch(() => "");
      return undefined;
    }
    const body = (await response.json()) as { name?: unknown; apid?: unknown; childCount?: unknown } | null;
    if (body === null || typeof body !== "object") return undefined;
    const { name, apid, childCount } = body;
    if (typeof name !== "string" || !IMAGE_ID_PATTERN.test(name)) return undefined;
    // A node with children is a folder of images, not one page.
    if (typeof childCount === "number" && childCount > 0) return undefined;
    if (typeof apid !== "string" || apid === "" || !pathHasSegment(finalUrl, apid)) return undefined;
    return name;
  } catch {
    return undefined;
  }
}

/**
 * The image ids one place before and after `imageId` on its film: the sequence
 * part lowered and raised by one, at its own width. No `previousImageId` for
 * the first image. They are places on the film, not checked against it: one
 * past the film's end answers 404 (see fetchFsImageBytes).
 */
export function neighbourImageIds(imageId: string): { previousImageId?: string; nextImageId?: string } {
  if (!IMAGE_ID_PATTERN.test(imageId)) return {};
  const [film, sequence] = imageId.split("_");
  const n = Number(sequence);
  if (!Number.isSafeInteger(n)) return {};
  const at = (value: number): string => `${film}_${String(value).padStart(sequence.length, "0")}`;
  return { ...(n > 1 ? { previousImageId: at(n - 1) } : {}), nextImageId: at(n + 1) };
}
