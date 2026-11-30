import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fsFetch } from "../utils/fs-fetch.js";
import { toSimplifiedRecordRead, type RecordReadPlace } from "../utils/gedcomx-convert.js";
import {
  countryConsistency,
  divisionContradiction,
  gedcomxDateYears,
  repIdToStandardPlace,
  repIdToStandardPlaceAt,
} from "../utils/place-resolver.js";
import { readStagedResults, stageSearchResults } from "../utils/results-staging.js";
import { recordIndexFields, rootFieldText } from "../utils/record-index-fields.js";
import { birthRangesFor } from "../utils/record-extract.js";
import { toArk, arkToBareId, isDocumentImageArk, imageViewerUrl } from "../utils/ark.js";
import { extractImageContextQuery } from "../utils/fs-image-fetch.js";
import { findRequestedPersona } from "../utils/requested-persona.js";
import type { GedcomX, SimplifiedFact, SimplifiedGedcomX } from "../types/gedcomx.js";
import type { RecordSearchResult } from "../types/record-search.js";
import type {
  CompactRecordReadAnswer,
  RecordReadInput,
  RecordReadResult,
  StagedRecordReadElement,
} from "../types/record-read.js";
import { compactRecordReadAnswer } from "../utils/staged-compaction.js";
import { markRecordReadInProject } from "../utils/in-project.js";
import { rejectedTokenMessage } from "../auth/config.js";

const RECAPI_BASE =
  "https://sg30p0.familysearch.org/service/cds/recapi/records/persona";

/** A read's retries: the request's own three in about a second lost three of the
 *  five records attached to a subject in a thomas-hanrahan-marriage e2e run
 *  (2026-11-16) to a network blip. Backoff from 400 ms sleeps 6 to 9 s in all
 *  (jitter included), so every attempt fits `fetchWithRetry`'s 10 s budget; a
 *  first attempt that times out spends the budget, so a read never retries past
 *  its own timeout. */
export const RECORD_READ_RETRY = { attempts: 5, baseMs: 400 } as const;

// ─── MCP schema ───────────────────────────────────────────────────────────

export const recordReadSchema = {
  name: "record_read",
  description:
    "Fetch a FamilySearch historical record by its ARK and return it as " +
    "simplified GEDCOMX. Pass a record-persona ARK " +
    '(e.g., "ark:/61903/1:1:QVS9-DHDB") — the `recordId` returned by ' +
    "record_search. A bare entity ID (e.g., \"QVS9-DHDB\") is also accepted. " +
    "Only the 1:1: persona form is accepted: a 1:2: record ARK " +
    "(record_search's `recordArk`, or a tree source's `url`) and a 3:1:/3:2: " +
    "document-image ARK are refused, not silently resolved. " +
    "When the record carries a page-image source, the response includes an " +
    "`imageArk` field (a 3:1:/3:2: document-image ARK) for use with " +
    "image_read or image_transcribe — do not construct an image ARK from " +
    "the record ARK. " +
    "A record with no `imageArk` may instead carry `imageGroupNumber`, the " +
    "film its page is on (pass it to image_search; the page within it is not " +
    "known, so it is a browse), and/or `externalImageUrl`, the page on another " +
    "site, which no image tool can read: give it to the researcher to open or " +
    "save. Both are absent when `imageArk` is present. " +
    "A top-level `birthRanges` maps a persona id to the birth years its " +
    "stated age implies (\"Bet 1838 and 1839\"): the record's event year less " +
    "the age, less one, to the event year less the age. FamilySearch's bare " +
    "birth year is usually the age restated, so state the birth from the " +
    "range. A persona has an entry only when the age is a whole number of " +
    "years and the record has no full or month-and-year birth date; a bare " +
    "year outside the range is kept and gets no entry. Absent when no " +
    "persona has one. " +
    "One read returns every persona on the record, so reading another persona " +
    "of the same record adds nothing. The answer is compacted: no `sources`, " +
    "`places` or name/fact/relationship ids; `citation` and `recordUrl` (plus " +
    "`collectionTitle` when the citation lacks it) describe the source. A " +
    "large household keeps its first 40 personas whole (the one asked for, its " +
    "relatives and the principal first), then names-only stubs, and counts the " +
    "rest in `personsOmitted`. With `projectPath` the full record is staged " +
    "(`staged.resultsRef`) for research_log_append and extraction_append; no " +
    "read returns it uncompacted. Pass the answer as merge_warnings' " +
    "`candidateGedcomx` as it is. " +
    "A record with `inProject` is already that project source: read its assertions in project_context instead of extracting it again. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      recordId: {
        type: "string",
        description:
          "FamilySearch record-persona ARK like " +
          '"ark:/61903/1:1:QVS9-DHDB" (feed record_search\'s `recordId` ' +
          'directly). A bare entity ID like "QVS9-DHDB" is also accepted. ' +
          "Must be the 1:1: persona form. Do NOT pass `recordArk` — that is " +
          "the 1:2: household/record ARK, a different entity whose id suffix " +
          "is unrelated to any persona's; it is refused with an error. A " +
          "3:1:/3:2: document-image ARK is refused too (use image_read or " +
          "image_transcribe). Required.",
      },
      resultsRef: {
        type: "string",
        description:
          "Optional. A `staged.resultsRef` handle from record_search (or a " +
          "finalized results/<log_id>.json ref) — read this record from that " +
          "sidecar host-side, WITHOUT a live FamilySearch fetch. For the person " +
          "you searched, the sidecar carries the same facts, the source citation, " +
          "and standardized places from the search stage (a live read keeps only " +
          "the record's own normalized places, never resolver-derived ones). It returns OTHER household members " +
          "(co-residents) with reduced facts — so omit this (live read) when you " +
          "need a co-resident's full facts, or for a record that was not part of a " +
          "staged search. Requires `projectPath`.",
      },
      projectPath: {
        type: "string",
        description:
          "Absolute path to the active project directory. Required when " +
          "`resultsRef` is given (the sidecar lives under the project's results/ dir). " +
          "On a live read it also stages the fetched record host-side and returns " +
          "`staged.resultsRef` — hand it to research_log_append as stagedResultsRef.",
      },
    },
    required: ["recordId"],
  },
} as const;

// ─── Entry point ──────────────────────────────────────────────────────────

/**
 * The `record_read` tool call: `recordReadTool`, then `compactRecordReadAnswer`
 * (record-read-tool-spec.md §6). extraction_append and same_person call
 * `recordReadTool` directly and keep the full document; the compaction lives
 * here so it cannot reach them. The return type admits the full shape too: the
 * compactor is idempotent, and the eval fixtures carry the full shape, which the
 * harness compacts as it serves them.
 */
export async function recordReadMcpTool(
  input: RecordReadInput,
  principal: Principal,
): Promise<CompactRecordReadAnswer | RecordReadResult> {
  // Issue #4815: marked after staging, so no sidecar carries it, and before
  // compaction, which cuts personas the household match needs.
  const marked = await markRecordReadInProject(input.projectPath, await recordReadTool(input, principal), input.recordId);
  return compactRecordReadAnswer(marked, input.recordId);
}


export async function recordReadTool(
  input: RecordReadInput,
  principal: Principal,
): Promise<RecordReadResult> {
  const { recordId, resultsRef, projectPath } = input;
  if (typeof recordId !== "string" || recordId.trim() === "") {
    throw new Error(
      'The record_read tool requires a non-empty recordId string ' +
        '(e.g., "QVS9-DHDB" or "ark:/61903/1:1:QVS9-DHDB").',
    );
  }

  // Sidecar mode: resolve the record from a staged/finalized search sidecar
  // instead of a live FS fetch (no network round-trip). The staged gedcomx
  // carries the same persons, facts, and relationships as a live read (verified),
  // and it already carries standardized places from the search stage
  // (record_search runs standardizePlaces) — so we return it as-is and do NOT
  // re-standardize here. A live read (omit `resultsRef`) additionally guarantees
  // the authoritative source citation.
  if (resultsRef !== undefined) {
    return await readFromSidecar(recordId.trim(), resultsRef, projectPath);
  }

  const entityId = extractEntityId(recordId.trim());

  // TODO: implement fetch + convert logic
  // 1. Build URL: `${RECAPI_BASE}/${encodeURIComponent(entityId)}.json`
  // 2. Fetch with Bearer token and BROWSER_USER_AGENT
  // 3. Handle 401, 403, 404, 429, and generic errors
  // 4. Parse response body as GedcomX and call recordReadDocument(body)
  // 5. Return the simplified result

  const url = `${RECAPI_BASE}/${encodeURIComponent(entityId)}.json`;

  const res = await fsFetch(
    principal,
    url,
    {
      headers: {
        Accept: "application/json",
        "Accept-Language": "en",
        "User-Agent": BROWSER_USER_AGENT,
      },
    },
    undefined,
    RECORD_READ_RETRY,
  );

  if (res.status === 401) {
    throw new Error(await rejectedTokenMessage(principal));
  }
  if (res.status === 403) {
    throw new Error(
      `Record ${entityId} is restricted and cannot be viewed.`,
    );
  }
  if (res.status === 404) {
    throw new Error(
      `Record ${entityId} was not found in FamilySearch historical records.`,
    );
  }
  if (res.status === 429) {
    throw new Error(
      "FamilySearch rate limit reached and did not clear within the retry budget. " +
        "Wait a minute and try again.",
    );
  }
  if (!res.ok) {
    throw new Error(`FamilySearch recapi error: ${res.status}`);
  }

  const body = (await res.json()) as GedcomX;
  const simplified = await recordReadDocument(body);

  const imageArk = extractImageArk(simplified, entityId);
  // `imageArk` rides on the RESPONSE only — what gets staged below is the
  // record document itself, and readFromSidecar re-extracts the ark from that
  // on the way back out, so the two paths cannot disagree.
  const viewerUrl = imageArk
    ? imageViewerUrl({ ark: imageArk }, extractImageContextQuery)
    : undefined;
  // Off the RAW body's index fields, which carry the age `toSimplified` drops.
  const indexFields = recordIndexFields(body);
  const birthRanges = birthRangesFor(simplified, indexFields);
  // Only without a page image, and only here on the live read (never staged,
  // so never on a sidecar read): with `imageArk` the page itself is readable,
  // and a film number beside it invites a browse of the whole film.
  const imageGroupNumber = imageArk ? undefined : rootFieldText(body, "FS_DIGITAL_FILM_NBR");
  const externalImageUrl = imageArk ? undefined : extractExternalImageUrl(simplified);
  const withImageArk: RecordReadResult = {
    ...simplified,
    ...(imageArk ? { imageArk } : {}),
    ...(viewerUrl ? { viewerUrl } : {}),
    ...(imageGroupNumber ? { imageGroupNumber } : {}),
    ...(externalImageUrl ? { externalImageUrl } : {}),
    ...(birthRanges ? { birthRanges } : {}),
  };

  // Stage the fetched record when the caller named the project (issue #2048 /
  // #2489): until now a record fetched by ARK was retained nowhere, so its full
  // text crossed the conversation and was lost. The element carries the same
  // `{ recordId, gedcomx }` shape record_search stages, so `readFromSidecar`
  // above reads it back unchanged and `research_log_append` finalizes it with
  // `tool: "record_read"`. Best-effort: a staging failure never fails the read.
  if (typeof projectPath === "string" && projectPath.trim() !== "") {
    let staged: RecordReadResult["staged"];
    let stagingError: string | undefined;
    try {
      staged = await stageSearchResults({
        projectPath,
        tool: "record_read",
        response: {
          query: { recordId: recordId.trim() },
          // `indexFields` rides beside `gedcomx`, not inside it. `toSimplified`
          // drops the raw `fields[]`, and that is where a census keeps which
          // person is the head and what order the household was enumerated in —
          // the two things the code extractor's role rule needs. Putting them on
          // a persona instead would be a tree-schema change (CLAUDE.md) for data
          // no tree person should carry. Omitted entirely when no persona has
          // any, so a record type with no index fields stages what it always did.
          results: [
            {
              recordId: `ark:/61903/1:1:${entityId}`,
              gedcomx: simplified,
              ...(indexFields ? { indexFields } : {}),
            },
          ],
        },
      });
    } catch (error) {
      staged = null;
      stagingError = error instanceof Error ? error.message : String(error);
    }
    return {
      ...withImageArk,
      staged,
      ...(stagingError !== undefined ? { stagingError } : {}),
    };
  }

  return withImageArk;
}

// ─── Helpers ──────────────────────────────────────────────────────────────

// Find the first page-image source whose url is a 3:1:/3:2: document-image ARK
// and return it. This surfaces the page-image ark as a named field so the agent
// does not have to derive one from the record ark.
//
// `resource_type` is a NEGATIVE filter, not a requirement. A live read carries
// it (`DigitalArtifact`, or FamilySearch's own `DigitalArtifact#FamilySearch`
// variant), but a record_search-staged source does not: simplifySourceDescription
// sets it only when the upstream response carries `resourceType`, and a search
// response does not — every staged `sd_da1` is a bare `{ id, url }`. Requiring
// an exact match therefore returned undefined on the SIDECAR path, which is the
// path the motivating run used for all 8 of its record_read calls. A source that
// names some other type is still skipped.
//
// The url is returned with its image-context params (i=/cc=/groupId=) intact
// when it has any — 22 of the 538 document-image source urls in the corpus do.
// Those disambiguate a waypoint ark into a multi-image film, and dropping them
// can resolve to a neighbouring page with no error at all. image_read and
// image_transcribe both accept the full URL and fall back to the bare ark.
//
// `personId`, when given, is the persona the caller asked for. A record can
// carry several page-image sources — the corpus holds sd_da2/sd_da3/sd_da4 and
// one sd_da8 — and in a household spanning two scans the co-resident's entry is
// not on the first one. Returning document-order "first" would hand that caller
// a scan its person is not on, and nothing errors: the agent OCRs the wrong page
// and writes assertions from it. So the persona's OWN source refs are tried
// first, in its order, and document order is only the fallback for a record
// whose persons carry no refs.
export function extractImageArk(
  doc: SimplifiedGedcomX,
  personId?: string,
): string | undefined {
  const sources = doc.sources ?? [];

  const arkFrom = (sd: (typeof sources)[number]): string | undefined => {
    if (!sd.url) return undefined;
    if (
      sd.resource_type !== undefined &&
      !sd.resource_type.startsWith("DigitalArtifact")
    ) {
      return undefined;
    }
    const ark = toArk(sd.url);
    if (!isDocumentImageArk(ark)) return undefined;
    return ark + extractImageContextQuery(sd.url);
  };

  if (personId) {
    const person = findRequestedPersona(doc, personId);
    for (const ref of person?.sources ?? []) {
      if (!ref.ref) continue;
      const sd = sources.find((cand) => cand.id === ref.ref);
      const ark = sd && arkFrom(sd);
      if (ark) return ark;
    }
  }

  for (const sd of sources) {
    const ark = arkFrom(sd);
    if (ark) return ark;
  }
  return undefined;
}

// The url of the first `DigitalArtifact*` source hosted off familysearch.org:
// the record's page image on another site (a Church History Database page for
// the Utah pioneer overland records, feedback #4619). No image tool can fetch
// it; it is for the researcher to open. Unlike extractImageArk, `resource_type`
// is REQUIRED here: this runs on a live read only, where every source carries
// it, and it keeps the Person/Record/Collection urls out.
export function extractExternalImageUrl(doc: SimplifiedGedcomX): string | undefined {
  for (const sd of doc.sources ?? []) {
    if (!sd.url || !sd.resource_type?.startsWith("DigitalArtifact")) continue;
    let parsed: URL;
    try {
      parsed = new URL(sd.url);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const host = parsed.hostname.toLowerCase();
    if (host === "familysearch.org" || host.endsWith(".familysearch.org")) continue;
    return sd.url;
  }
  return undefined;
}

// Resolve one record's gedcomx from a staged/finalized search sidecar by id,
// returning it as-is. The staged search result already carries standardized
// places from the search stage; this path does not re-standardize (and a live
// record_read never runs the name resolver either — see recordReadDocument).
async function readFromSidecar(
  recordId: string,
  resultsRef: string,
  projectPath: string | undefined,
): Promise<RecordReadResult> {
  if (typeof projectPath !== "string" || projectPath.trim() === "") {
    throw new Error(
      "record_read with `resultsRef` also requires `projectPath` — the sidecar " +
        "lives under the project's results/ directory.",
    );
  }
  // Validate the CALLER's id before reading the sidecar, so a 1:2:/3:1: ARK is
  // refused on this path too rather than only on the live one.
  const wanted = extractEntityId(recordId);
  // `StagedRecordReadElement`, not `RecordSearchResult`: this path reads back
  // BOTH shapes — a `record_search` sidecar and a `record_read` one — and only
  // the former is a search result. The two differ by `indexFields`, which a
  // record_read sidecar carries and a search sidecar does not, and typing the
  // read-back as the search shape left that field unrepresented on the one path
  // that reads it.
  const results = (await readStagedResults(
    projectPath,
    resultsRef,
  )) as StagedRecordReadElement[];
  // Reduce each STAGED id with the lenient arkToBareId, not the validating
  // extractEntityId above. These values are stored data, not caller input: a
  // record_search sidecar carries 1:1: personas, but if one ever did not, a
  // throw inside this predicate would fail the whole read with an error naming
  // a record the caller never asked for. Collapsing the type segment is safe
  // *here* specifically because the comparison is within a single sidecar,
  // where two entities sharing an id suffix cannot both be present — the same
  // reasoning that makes arkToBareId correct for the record_id → sidecar join
  // in validator.ts.
  const match = results.find(
    (r) => typeof r?.recordId === "string" && arkToBareId(r.recordId) === wanted,
  );
  if (!match || !match.gedcomx) {
    throw new Error(
      `record '${recordId}' was not found in staged results '${resultsRef}'. ` +
        "Do a live read (omit `resultsRef`) instead, or verify the ref/id.",
    );
  }
  // Return the staged record as-is. Its standard_place values are a mixture set
  // at search time: FS-normalized where the search response supplied a
  // `normalized` value (via toSimplified), resolver-derived where it did not (via
  // record_search's standardizePlaces, whose filter fills only facts that lack a
  // standard_place). We do NOT re-run standardizePlaces here — that same filter
  // skips every fact that already has a standard_place, so a re-run cannot change
  // any value already set; it could only retry the few that resolved to null or
  // hit the soft cap, spending FS round-trips on the one path whose purpose is to
  // avoid them. A live record_read (omit resultsRef) does not resolver-standardize
  // at all: it keeps only the places FamilySearch standardized on the record,
  // named by their ids — never resolving an ambiguous place NAME and mis-placing
  // it (see recordReadDocument for the observed mis-resolutions).
  // The staged source DOES carry the page-image ark, as a bare `{ id, url }`
  // with no resource_type (a search response does not set `resourceType`), so
  // extractImageArk must not require that label — see its comment. This is the
  // path the motivating run used for all 8 of its record_read calls.
  const staged = match.gedcomx as SimplifiedGedcomX;
  const imageArk = extractImageArk(staged, wanted);
  const viewerUrl = imageArk
    ? imageViewerUrl({ ark: imageArk }, extractImageContextQuery)
    : undefined;
  const birthRanges = birthRangesFor(staged, match.indexFields);
  return {
    ...staged,
    ...(imageArk ? { imageArk } : {}),
    ...(viewerUrl ? { viewerUrl } : {}),
    ...(birthRanges ? { birthRanges } : {}),
  };
}

/**
 * record_read's document from a raw recapi persona body: the record-read
 * conversion, each fact's FamilySearch standard named by its place id, and each
 * coverage place named by its id. A live read returns and stages exactly this
 * (the response adds `imageArk` / `viewerUrl`; the staged element adds
 * `indexFields`), so a caller holding a saved raw body reproduces record_read's
 * output with it.
 *
 * Never toSimplifiedStandardized: that resolves any free-text place NAME the
 * record left unstandardized, and the resolver mis-places ambiguous names. Ruled
 * to stay this way on a live re-probe (issue #1908 Phase 2, Option 4, decided
 * 2026-09-12). Do not flip it on the two cross-country examples that motivated
 * the original rule (observed 2026-07-08: "Southampton, NY" -> "Southampton,
 * England"; "Rochdale, England" -> "Rochdale, South Africa") — neither was among
 * the re-probe's 28 observations, but the run surfaced an intra-country
 * mis-resolution that countryConsistency cannot detect: "Eye Town" -> "Eye,
 * Suffolk", where the same record's fully-qualified fact reads
 * Northamptonshire. Measurement and rationale: docs/record-read-sidecar-scope.md;
 * re-measure with dev/probe-record-read-places.ts.
 *
 * Naming by id is not that: it looks up the place FamilySearch itself chose. A
 * recapi record never sends `normalized` (0 of the 28); its standard is an
 * `Interpreted` value of the place's `Place` field (gedcomx-convert-spec.md,
 * "Places on facts"), whose text is in the record's language ("Piauí, Brasil").
 * The engine compares standard places as English text (materialize_facts'
 * factsEquivalent, research_append's standardPlaceCountry), so each is replaced
 * by repIdToStandardPlaceAt's English name for that place at the fact's date:
 * the one name every representation of the place valid at that date shares. The
 * id's own name can belong to another era ("Olne, Prince-Bishopric of Liège,
 * Holy Roman Empire" for an 1874 death). The date is FamilySearch's formal date
 * for the fact, which it sends whatever language the date is written in, else
 * the date as stdDate reads it. Any doubt leaves the fact as toSimplified gives
 * it — `place.original`, no standard_place: a fact whose own text names none of
 * the place's names in any language, only its first part naming a settlement
 * (Q2W9-1GVF's "Llanbadarn-Tref-Eglwys, Cardiganshire, Wales", given the town
 * of Aberayron), a date neither can read, no such name, two names, a failed
 * lookup, a place renamed since the name the fact's text gives it ("Bela Vista"
 * in 1980, when that place was Echaporã), or a name that contradicts the
 * fact's place text (countryConsistency, which makes research_append refuse the
 * record; divisionContradiction, a US state, Puerto Rico or Canadian province
 * other than the one the text ends with). The fact's own text is the Place
 * field's `Original` value, else `place.original`. A fact whose Place field has
 * no `Original` value has no text of its own: its `place.original` is
 * FamilySearch's own `Interpreted` text, which names FamilySearch's choice by
 * construction, so the text check cannot catch a wrong choice there. Such facts
 * are still named; all 12 in the 40-record sample are named right. Records
 * reached via the search sidecar already carry the search stage's standardized
 * place.
 *
 * A coverage place is named by its id's own name, whatever its dates: coverage
 * describes the volume the record sits in, which often spans eras, not the
 * record's event, and nothing copies it into an assertion or the tree.
 */
export async function recordReadDocument(body: GedcomX): Promise<SimplifiedGedcomX> {
  const { doc, placeIds } = toSimplifiedRecordRead(body);
  await nameFactPlaces(placeIds);
  await resolveCoveragePlaces(doc, body);
  return doc;
}

async function nameFactPlaces(placeIds: Map<SimplifiedFact, RecordReadPlace>): Promise<void> {
  for (const [fact, { placeId, original, formal }] of placeIds) {
    const years = gedcomxDateYears({ original: fact.date, formal });
    const name = years === null ? null : await repIdToStandardPlaceAt(placeId, years, fact.place ?? "");
    const text = fact.place ?? "";
    if (name && countryConsistency(text, name) !== "contradiction" && !divisionContradiction(text, name)) {
      fact.standard_place = name;
    } else {
      delete fact.standard_place;
      if (original !== undefined) fact.place = original;
    }
  }
}

/** The place description id a place reference resolves to: a
 *  `…/places/description/<id>` URL, or a `#…` reference to the `places[]` entry
 *  that cites one. Undefined for any other: an older record cites an authorities
 *  place id (`…/authorities/v1/place/1927095`, Finland), and read as a
 *  representation id that number is another place (Mingary, South Australia). */
function descriptionId(ref: unknown, body: GedcomX): string | undefined {
  let url = ref;
  if (typeof ref === "string" && ref.startsWith("#")) {
    const id = ref.slice(1);
    const entry = (Array.isArray(body.places) ? body.places : []).find(
      (place) => place?.id === id || place?.place?.resourceId === id,
    );
    url = entry?.identifiers?.["http://gedcomx.org/Primary"]?.[0] ?? entry?.place?.resource;
  }
  return typeof url === "string" ? /\/places\/description\/(\d+)$/.exec(url)?.[1] : undefined;
}

/** Names each coverage place whose reference resolves to a place description by
 *  that id's own name (see recordReadDocument). */
async function resolveCoveragePlaces(doc: SimplifiedGedcomX, body: GedcomX): Promise<void> {
  // toSimplified keeps every source description, in order.
  const raw = Array.isArray(body.sourceDescriptions) ? body.sourceDescriptions : [];
  for (const [i, sd] of (doc.sources ?? []).entries()) {
    const coverage = sd.coverage;
    if (!coverage?.place_rep_id) continue;
    if (descriptionId(raw[i]?.coverage?.[0]?.spatial?.description, body) !== coverage.place_rep_id) continue;
    const name = await repIdToStandardPlace(coverage.place_rep_id);
    if (name) coverage.standard_place = name;
  }
}

// Normalise the caller-supplied record ID to a bare entity ID, refusing any ARK
// that is not a record *persona* (`1:1:`).
//
//   "ark:/61903/1:1:QVS9-DHDB"                          → "QVS9-DHDB"
//   "https://www.familysearch.org/ark:/61903/1:1:QVS9-DHDB" → "QVS9-DHDB"
//   "QVS9-DHDB"                                         → "QVS9-DHDB"
//   "ark:/61903/1:2:HSJG-CLNF"                          → throws
//   "ark:/61903/3:1:3Q9M-CSNL-S98H-M"                   → throws
//
// Why this validates instead of just splitting on the last colon: FamilySearch
// ARK types are independent id spaces, so `1:1:M8GR-TJY` and `1:2:M8GR-TJY` are
// different entities that merely share a suffix. Discarding the type segment
// meant a `1:2:` record ARK was looked up in the persona namespace and the
// lookup SUCCEEDED against the wrong entity — a real person, real census, wrong
// continent, returned as a clean success with no error and no warning.
//
// Reproduced in this repo, no live call needed:
// `eval/runlogs/e2e/mary-mcandrew-son/run-2026-08-05_20-48-08.json` passes
// `ark:/61903/1:2:M8GR-TJY` (a 1920 Detroit household) and gets back persona
// `ark:/61903/1:1:M8GR-TJY` — Isaac Tremble, 1880 census, District 124,
// Richmond, Georgia, with a wife, a couple relationship and a full citation.
// Different person, decade, state and collection. That same response also shows
// the collision is structural rather than a one-off: the returned persona's own
// record ARK is `1:2:M413-54G`, so a persona's `1:1:` suffix and its record's
// `1:2:` suffix are unrelated id spaces (#2061).
//
// Rejecting is the whole fix. Widening record_read to accept `1:2:` and resolve
// it correctly is deliberately out of scope — there is no
// `…/recapi/records/record/{id}` fetcher in this codebase and nobody has probed
// for one.
//
// The returned value stays a BARE id for every accepted shape. readFromSidecar
// compares this against a staged record's own id, so returning a type-prefixed
// value here would make every sidecar read miss and silently downgrade to a live
// fetch — the round-trip the sidecar exists to avoid.
export function extractEntityId(recordId: string): string {
  const trimmed = recordId.trim();
  // toArk first, so a resolver URL and a bare `1:2:X` are inspected as ARKs
  // rather than slipping through a check anchored on a literal "ark:/" prefix.
  const typed = toArk(trimmed).match(/^ark:\/61903\/(\d:\d):(.+)$/);

  if (!typed) {
    // A scheme-prefixed id ("legacy-nfs:MMVZ-Z9T", "capture:…", "ancestry:…")
    // names a source outside FamilySearch's record-persona id space. Fetching it
    // as a bare id can return an unrelated persona that shares the suffix.
    if (trimmed.includes(":")) {
      throw new Error(
        `"${trimmed}" names a source that is not a FamilySearch record persona ` +
          "(a scheme-prefixed id, such as a tree source, capture or another " +
          "site's record). record_read takes a record-persona ARK " +
          '("ark:/61903/1:1:QVS9-DHDB") — the `recordId` returned by ' +
          "record_search — or its bare entity ID.",
      );
    }
    // Not an ARK at all — a bare entity id, which the schema documents as valid.
    return trimmed;
  }

  const [, arkType, entityId] = typed;
  if (arkType === "1:1") return entityId;

  if (arkType === "1:2") {
    throw new Error(
      `"${trimmed}" is a 1:2: record ARK — the household/record entity, not a ` +
        "person. record_read takes the record PERSONA ARK (1:1:). A 1:2: ARK " +
        "reaches this tool as record_search's `recordArk` or as a tree source's " +
        "`url`; its id suffix is unrelated to any persona's, so it cannot be " +
        "converted here. Pass the `recordId` from the same record_search result " +
        "instead — for the household as a whole, the individual personas are its " +
        "`persons` entries.",
    );
  }

  if (arkType === "3:1" || arkType === "3:2") {
    throw new Error(
      `"${trimmed}" is a ${arkType}: document-image ARK, not a record persona. ` +
        "record_read returns indexed record data and cannot read an image. Use " +
        "image_read to fetch the image, or image_transcribe to OCR it.",
    );
  }

  throw new Error(
    `"${trimmed}" is a ${arkType}: ARK, which record_read does not accept. ` +
      'Pass a record-persona ARK ("ark:/61903/1:1:QVS9-DHDB") — the `recordId` ' +
      "returned by record_search — or a bare entity ID.",
  );
}

// Re-export input type for index.ts wiring.
export type { RecordReadInput };
