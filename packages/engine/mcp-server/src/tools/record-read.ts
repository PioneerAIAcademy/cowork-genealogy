import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT } from "../constants.js";
import { fsFetch } from "../utils/fs-fetch.js";
import { simplifySourceDescription, toSimplifiedRecordRead, type RecordReadPlace } from "../utils/gedcomx-convert.js";
import {
  countryConsistency,
  divisionContradiction,
  gedcomxDateYears,
  repIdToStandardPlace,
  repIdToStandardPlaceAt,
} from "../utils/place-resolver.js";
import { personaFieldText, recordHasHousehold, recordIndexFields, rootFieldText, sourceLocatorOf, type PersonaIndexFields } from "../utils/record-index-fields.js";
import { birthRangesFor } from "../utils/record-extract.js";
import { toArk, arkToBareId, isDocumentImageArk, imageViewerUrl } from "../utils/ark.js";
import { extractImageContextQuery } from "../utils/fs-image-fetch.js";
import { findRequestedPersona } from "../utils/requested-persona.js";
import type { GedcomX, SimplifiedFact, SimplifiedGedcomX } from "../types/gedcomx.js";
import type { RecordSearchResult } from "../types/record-search.js";
import type {
  CompactRecordReadAnswer,
  RecordReadInput,
  FamilyCounts,
  FilmCitation,
  ParentBirthplaces,
  RecordReadResult,
} from "../types/record-read.js";
import { compactRecordReadAnswer } from "../utils/staged-compaction.js";
import { rejectedTokenMessage } from "../auth/config.js";
import { RoutineAnswer } from "../tool-result.js";

/** The record API: `personas/{id}` for a `1:1:` persona, `records/{id}` for a
 *  `1:2:` record. It sends its answer gzip-compressed. The recapi route
 *  (`sg30p0…/service/cds/recapi/records`) sends the same document uncompressed:
 *  measured 2026-12-17 on a 100-person 1900 census record (2.1 MB), recapi took
 *  12 to 120 s against 1 to 3 s here, past the read's 30 s timeout. */
const RECORDS_API = "https://www.familysearch.org/platform/records";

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
    "record_search — or a 1:2: record ARK (record_search's `recordArk`, or a " +
    "tree source's `url`), which reads the same record with no persona " +
    "preferred. A bare entity ID (e.g., \"QVS9-DHDB\") is read as a persona. " +
    "A 3:1:/3:2: document-image ARK is refused. " +
    "When the record carries a page-image source, the response includes an " +
    "`imageArk` field (a 3:1:/3:2: document-image ARK) for use with " +
    "image_read — do not construct an image ARK from " +
    "the record ARK. " +
    "A record with no `imageArk` may instead carry `imageGroupNumber`, the " +
    "film its page is on (the page within it is not " +
    "known, so it is a browse), and/or `externalImageUrl`, the page on another " +
    "site, which no image tool can read. Both are absent when `imageArk` is present. " +
    "With `imageArk`, `filmCitation` ({film, item?, image?}) says which film, item " +
    "and image the page is, for a citation only: read the page with image_read on " +
    "`imageArk`, do not browse the film. " +
    "`lineNumber` is the entry's line (entry) number on its page, when " +
    "FamilySearch indexed it: use it to find the entry on the page image. In a " +
    "household (a census) it is given only when FamilySearch indexed that person's " +
    "own line; otherwise find the person on the page by name. " +
    "`sourceLocator` ({publication?, roll?, sheet?, volume?, page?, quarter?}) is where the record sits in its " +
    "original publication, as indexed, for a citation only: a US census gives its " +
    "NARA publication (`T625`), its roll (`1031`) and its sheet (`12B`) or page; an English or Irish civil " +
    "registration index its volume (`4A`, not the top-level `volume`) and page, and the English " +
    "one often its quarter. " +
    "Absent when the record indexes none; never write one from memory. " +
    "A fact's `standard_date` can be fuller than its `date`: some collections " +
    "index only the year as written, and FamilySearch's interpreted date gives " +
    "the day and month (`date` \"1850\", `standard_date` \"12 Mar 1850\"). " +
    "A top-level `birthRanges` maps a persona id to the birth years its " +
    "stated age implies (\"Bet 1838 and 1839\"): the record's event year less " +
    "the age, less one, to the event year less the age. FamilySearch's bare " +
    "birth year is usually the age restated. A persona has an entry only when the age is a whole number of " +
    "years and the record has no full or month-and-year birth date; a bare " +
    "year outside the range is kept and gets no entry. Absent when no " +
    "persona has one. " +
    "A top-level `parentBirthplaces` maps a persona id to its father's and " +
    "mother's birthplaces as indexed ({father?, mother?}), as on the 1880 US " +
    "census; absent when the record indexes none. " +
    "A top-level `familyCounts` maps a persona id to the years married, the " +
    "number of children and the number of them living, as indexed " +
    "({yearsMarried?, children?, livingChildren?}); only for personas kept " +
    "whole, and absent when none of them has one. An index can misread a " +
    "count: check it on the page image before relying on it. " +
    "One read returns every persona on the record, so reading another persona " +
    "of the same record adds nothing, except for a names-only stub: read it by " +
    "its own ark for its facts and counts. The answer is compacted: no `sources`, " +
    "`places` or name/fact/relationship ids; `citation` and `recordUrl` (plus " +
    "`collectionTitle` when the citation lacks it) describe the source. " +
    "`volume` names the register volume the page image is in (`place`, " +
    "`dateRange`): where the register was kept, often a town " +
    "when the index gives only a province or county, not where the event " +
    "happened. " +
    "The church or office that kept the register is the author of its " +
    "catalog_search entry, found by filmNumber (`filmCitation.film`, or " +
    "`imageGroupNumber` up to its first `_`). One film can hold several " +
    "churches' registers: take the entry whose author's place and film note " +
    "fit the record, by `volume`'s place or image_search's `place` for the item. " +
    "`recordPlace`, when present, is the record's own place, closer " +
    "than any fact's: the cemetery of a burial whose fact names only the town. A " +
    "large household keeps its first 40 personas whole (the one asked for, its " +
    "relatives and the principal first), then names-only stubs, and counts the " +
    "rest in `personsOmitted`. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      recordId: {
        type: "string",
        description:
          "FamilySearch record-persona ARK like " +
          '"ark:/61903/1:1:QVS9-DHDB" (record_search\'s `recordId`), or a ' +
          '1:2: record ARK like "ark:/61903/1:2:MH6G-QW2" (record_search\'s ' +
          "`recordArk`, a tree source's `url`). A bare entity ID like " +
          '"QVS9-DHDB" is read as a persona. A 3:1:/3:2: document-image ARK is ' +
          "refused (use image_read). Required.",
      },
    },
    required: ["recordId"],
  },
} as const;

// ─── Entry point ──────────────────────────────────────────────────────────

/**
 * The `record_read` tool call: a live read of `recordId` alone, then
 * `compactRecordReadAnswer` (record-read-tool-spec.md §6). It reads and writes no
 * project state (#4961): a stale `projectPath` is never passed on.
 * In-process callers of `recordReadTool` keep the full document; the compaction
 * lives here so it cannot reach them. The return type admits the full shape too:
 * the compactor is idempotent, and the eval fixtures carry the full shape, which
 * the harness compacts as it serves them.
 */
export async function recordReadMcpTool(
  input: RecordReadInput,
  principal: Principal,
): Promise<CompactRecordReadAnswer | RecordReadResult> {
  const read = await recordReadTool({ recordId: input.recordId }, principal);
  return compactRecordReadAnswer(read, input.recordId);
}


/** A record FamilySearch answered 403 (restricted) or 404 (not found) for. */
export class RecordUnavailable extends Error {
  constructor(
    readonly status: 403 | 404,
    message: string,
  ) {
    super(message);
  }
}

/** One live read of a record: the body as FamilySearch sent it. A `1:1:`
 *  persona reads `…/records/personas/{id}`; a `1:2:` record reads `…/records/records/{id}`
 *  and only when `allowRecord` is set. A `deadline` bounds the read, its retries
 *  included. */
export async function fetchRecordBody(
  recordId: string,
  principal: Principal,
  opts: { deadline?: number; allowRecord?: boolean } = {},
): Promise<{ kind: RecordIdKind; entityId: string; body: GedcomX }> {
  const trimmed = recordId.trim();
  const { kind, id: entityId } = extractEntityId(trimmed);
  if (kind === "record" && !opts.allowRecord) {
    throw new Error(
      `"${trimmed}" is a 1:2: record ARK — the household/record entity, not a ` +
        "person. Pass the record PERSONA ARK (1:1:), record_search's `recordId`; " +
        "a 1:2: suffix is unrelated to any persona's.",
    );
  }
  const route = kind === "persona" ? "personas" : "records";
  const url = `${RECORDS_API}/${route}/${encodeURIComponent(entityId)}`;
  const left = opts.deadline === undefined ? undefined : Math.max(1, opts.deadline - Date.now());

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
    left,
    left === undefined ? RECORD_READ_RETRY : { ...RECORD_READ_RETRY, budgetMs: left },
  );

  if (res.status === 401) {
    throw new Error(await rejectedTokenMessage(principal));
  }
  if (res.status === 403) {
    throw new RecordUnavailable(403, `Record ${entityId} is restricted and cannot be viewed.`);
  }
  if (res.status === 404) {
    throw new RecordUnavailable(404, `Record ${entityId} was not found in FamilySearch historical records.`);
  }
  if (res.status === 429) {
    throw new Error(
      "FamilySearch rate limit reached and did not clear within the retry budget. " +
        "Wait a minute and try again.",
    );
  }
  if (!res.ok) {
    throw new Error(`FamilySearch record API error: ${res.status}`);
  }

  return { kind, entityId, body: (await res.json()) as GedcomX };
}

/**
 * A source description's title and citation for a record persona, from the raw
 * body's `sourceDescriptions`: the collection's title, and the persona's citation
 * (else the record's, else any), the preference `record_read`'s compaction uses.
 * The title is the ARK when the body gives none.
 */
export function recordSourceText(body: GedcomX, ark: string): { title: string; citation?: string } {
  const descs = (body.sourceDescriptions ?? []).map((d) => simplifySourceDescription(d));
  const has = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
  const bare = arkToBareId(ark);
  const persona = descs.find((d) => (d.resource_type === "Person" || d.resource_type === undefined) && has(d.url) && arkToBareId(d.url) === bare);
  const record = descs.find((d) => d.resource_type === "Record");
  const collection = descs.find((d) => d.resource_type === "Collection");
  const preference = [persona, record, ...descs];
  const citation = preference.map((d) => d?.citation).find(has);
  const title = [collection?.title, ...preference.map((d) => d?.title)].find(has) ?? ark;
  return { title, ...(citation ? { citation } : {}) };
}

/** One live record read: the raw body, the record document, its page image and
 *  the raw index fields. Shared by `recordReadTool` and `readRecordLive`. */
async function fetchRecordLive(
  recordId: string,
  principal: Principal,
): Promise<{ entityId: string; body: GedcomX; simplified: SimplifiedGedcomX; imageArk?: string; indexFields?: ReturnType<typeof recordIndexFields> }> {
  const { kind, entityId, body } = await fetchRecordBody(recordId, principal, { allowRecord: true });
  const simplified = await recordReadDocument(body);
  // A 1:2: id names no persona: its bare suffix could match an unrelated one's.
  const imageArk = extractImageArk(simplified, kind === "persona" ? entityId : undefined);
  // Off the RAW body's index fields, which carry the age `toSimplified` drops.
  const indexFields = recordIndexFields(body);
  return { entityId, body, simplified, ...(imageArk ? { imageArk } : {}), ...(indexFields ? { indexFields } : {}) };
}

/**
 * A live read of one record for an in-process caller that needs what the tool's
 * answer leaves out: the full record document and its raw `indexFields` (a
 * census's head and household order), which `toSimplified` drops. With no
 * staging (#4961) this is the only way to get them.
 */
export async function readRecordLive(
  recordId: string,
  principal: Principal,
): Promise<{ gedcomx: SimplifiedGedcomX; indexFields?: ReturnType<typeof recordIndexFields>; imageArk?: string }> {
  if (typeof recordId !== "string" || recordId.trim() === "") {
    throw new Error("readRecordLive requires a non-empty recordId string.");
  }
  const { simplified, indexFields, imageArk } = await fetchRecordLive(recordId, principal);
  return { gedcomx: simplified, ...(indexFields ? { indexFields } : {}), ...(imageArk ? { imageArk } : {}) };
}

export async function recordReadTool(
  input: RecordReadInput,
  principal: Principal,
): Promise<RecordReadResult> {
  const { recordId } = input;
  if (typeof recordId !== "string" || recordId.trim() === "") {
    throw new Error(
      'The record_read tool requires a non-empty recordId string ' +
        '(e.g., "QVS9-DHDB", "ark:/61903/1:1:QVS9-DHDB" or "ark:/61903/1:2:MH6G-QW2").',
    );
  }

  const { body, simplified, imageArk, indexFields } = await fetchRecordLive(recordId, principal);
  const viewerUrl = imageArk
    ? imageViewerUrl({ ark: imageArk }, extractImageContextQuery)
    : undefined;
  const birthRanges = birthRangesFor(simplified, indexFields);
  const parentBirthplaces = parentBirthplacesOf(indexFields);
  const familyCounts = familyCountsOf(indexFields);
  // The first two only without a page image: with `imageArk` the page itself
  // is readable. With it, the film goes out only as `filmCitation`, whose
  // description says it is for a citation, not a film to browse.
  const imageGroupNumber = imageArk ? undefined : rootFieldText(body, "FS_DIGITAL_FILM_NBR");
  const externalImageUrl = imageArk ? undefined : extractExternalImageUrl(simplified);
  const filmCitation = imageArk ? filmCitationOf(body, pageImageCount(simplified)) : undefined;
  const requestedPersonaId = findRequestedPersona(simplified, recordId)?.id;
  // Where the entry sits: its line on the page. The persona's own line first;
  // else the root line, except in a household, where the root line is one line
  // for the whole record, not each persona's.
  const lineNumber = (
    personaFieldText(body, requestedPersonaId, "SOURCE_LINE_NBR_ORIG")?.trim() ||
    (recordHasHousehold(body) ? undefined : rootFieldText(body, "SOURCE_LINE_NBR_ORIG")?.trim())
  ) || undefined;
  // What a citation names beside the film: publication, roll, sheet, volume, page, quarter.
  const sourceLocator = sourceLocatorOf(body, requestedPersonaId);
  const withImageArk: RecordReadResult = {
    ...simplified,
    ...(lineNumber ? { lineNumber } : {}),
    ...(sourceLocator ? { sourceLocator } : {}),
    ...(imageArk ? { imageArk } : {}),
    ...(viewerUrl ? { viewerUrl } : {}),
    ...(imageGroupNumber ? { imageGroupNumber } : {}),
    ...(externalImageUrl ? { externalImageUrl } : {}),
    ...(filmCitation ? { filmCitation } : {}),
    ...(birthRanges ? { birthRanges } : {}),
    ...(parentBirthplaces ? { parentBirthplaces } : {}),
    ...(familyCounts ? { familyCounts } : {}),
  };

  return withImageArk;
}

// ─── Helpers ──────────────────────────────────────────────────────────────

/** Persona id → its father's and mother's birthplaces as indexed, from the
 *  raw record's per-persona fields. Undefined when no persona has either. */
export function parentBirthplacesOf(
  indexFields: Record<string, PersonaIndexFields> | undefined,
): Record<string, ParentBirthplaces> | undefined {
  const out: Record<string, ParentBirthplaces> = {};
  for (const [id, f] of Object.entries(indexFields ?? {})) {
    const father = f.fatherBirthPlace?.trim();
    const mother = f.motherBirthPlace?.trim();
    if (!father && !mother) continue;
    out[id] = { ...(father ? { father } : {}), ...(mother ? { mother } : {}) };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Persona id → its years married, children and living children as indexed,
 *  from the raw record's per-persona fields. Undefined when no persona has
 *  any. */
export function familyCountsOf(
  indexFields: Record<string, PersonaIndexFields> | undefined,
): Record<string, FamilyCounts> | undefined {
  const out: Record<string, FamilyCounts> = {};
  for (const [id, f] of Object.entries(indexFields ?? {})) {
    const yearsMarried = f.yearsMarried?.trim();
    const children = f.childCount?.trim();
    const livingChildren = f.livingChildCount?.trim();
    if (!yearsMarried && !children && !livingChildren) continue;
    out[id] = {
      ...(yearsMarried ? { yearsMarried } : {}),
      ...(children ? { children } : {}),
      ...(livingChildren ? { livingChildren } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The film, item and image a record's page is, from the raw record's root
 *  `FS_DIGITAL_FILM_NBR` (`004518800`, or `004518800_004_M9S4-498` on a film
 *  split into items) and `FS_IMAGE_NBR` (`43`). Undefined when the film
 *  number is missing or not digits; an item or image that is not a positive
 *  whole number is left out. The image only when `pageImages` is 1: the root
 *  number is the record's, and with several page images `imageArk` may be a
 *  co-resident's later scan. */
export function filmCitationOf(body: object, pageImages: number): FilmCitation | undefined {
  const [film, item] = (rootFieldText(body, "FS_DIGITAL_FILM_NBR") ?? "").trim().split("_");
  if (!film || !/^\d+$/.test(film)) return undefined;
  const positive = (text: string | undefined): number | undefined =>
    text !== undefined && /^\d+$/.test(text.trim()) && Number(text) > 0 ? Number(text) : undefined;
  const itemNumber = positive(item);
  const image = pageImages === 1 ? positive(rootFieldText(body, "FS_IMAGE_NBR")) : undefined;
  return {
    film,
    ...(itemNumber !== undefined ? { item: itemNumber } : {}),
    ...(image !== undefined ? { image } : {}),
  };
}

/** How many different page images a record's sources name. */
function pageImageCount(doc: SimplifiedGedcomX): number {
  return new Set((doc.sources ?? []).map(pageImageArk).filter((ark) => ark !== undefined)).size;
}

/** A source's page-image ark with its image-context params, or undefined when
 *  it is not a page-image source (see `extractImageArk`). */
function pageImageArk(sd: NonNullable<SimplifiedGedcomX["sources"]>[number]): string | undefined {
  if (!sd.url) return undefined;
  if (sd.resource_type !== undefined && !sd.resource_type.startsWith("DigitalArtifact")) {
    return undefined;
  }
  const ark = toArk(sd.url);
  if (!isDocumentImageArk(ark)) return undefined;
  return ark + extractImageContextQuery(sd.url);
}

// Find the first page-image source whose url is a 3:1:/3:2: document-image ARK
// and return it. This surfaces the page-image ark as a named field so the agent
// does not have to derive one from the record ark.
//
// `resource_type` is a NEGATIVE filter, not a requirement. A live read carries
// it (`DigitalArtifact`, or FamilySearch's own `DigitalArtifact#FamilySearch`
// variant), but simplifySourceDescription sets it only when the upstream source
// carries `resourceType`, so a source without one is still tried. A source that
// names some other type is skipped.
//
// The url is returned with its image-context params (i=/cc=/groupId=) intact
// when it has any — 22 of the 538 document-image source urls in the corpus do.
// Those disambiguate a waypoint ark into a multi-image film, and dropping them
// can resolve to a neighbouring page with no error at all. image_read accepts the full URL and falls back to the bare ark.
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

  if (personId) {
    const person = findRequestedPersona(doc, personId);
    for (const ref of person?.sources ?? []) {
      if (!ref.ref) continue;
      const sd = sources.find((cand) => cand.id === ref.ref);
      const ark = sd && pageImageArk(sd);
      if (ark) return ark;
    }
  }

  for (const sd of sources) {
    const ark = pageImageArk(sd);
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

/**
 * record_read's document from a raw record-API body (persona or record route): the
 * record-read conversion, each fact's FamilySearch standard named by its place
 * id, and each coverage place named by its id. A live read returns exactly this
 * (the response adds `imageArk` / `viewerUrl`), so a caller holding a saved raw body reproduces record_read's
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
 * Northamptonshire. Measurement and rationale: the record-read sidecar scope doc
 * (deleted from main; see docs/old-server.md);
 * re-measure with dev/probe-record-read-places.ts.
 *
 * Naming by id is not that: it looks up the place FamilySearch itself chose. A
 * record-API read never sends `normalized` (0 of the 28); its standard is an
 * `Interpreted` value of the place's `Place` field (gedcomx-convert-spec.md,
 * "Places on facts"), whose text is in the record's language ("Piauí, Brasil").
 * The engine compares standard places as English text (materialize_facts'
 * factsEquivalent, the old research writer's standardPlaceCountry), so each is replaced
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
 * fact's place text (countryConsistency, which makes the old research writer refuse the
 * record; divisionContradiction, a US state, Puerto Rico or Canadian province
 * other than the one the text ends with). The fact's own text is the Place
 * field's `Original` value, else `place.original`. A fact whose Place field has
 * no `Original` value has no text of its own: its `place.original` is
 * FamilySearch's own `Interpreted` text, which names FamilySearch's choice by
 * construction, so the text check cannot catch a wrong choice there. Such facts
 * are still named; all 12 in the 40-record sample are named right.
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

/** What a record_read id names: one persona (`1:1:`, or a bare id) or a whole
 *  record (`1:2:`). */
export type RecordIdKind = "persona" | "record";

// Normalise the caller-supplied record ID to its bare entity ID AND its kind,
// refusing any ARK that is neither a persona (`1:1:`) nor a record (`1:2:`).
//
//   "ark:/61903/1:1:QVS9-DHDB"                          → persona QVS9-DHDB
//   "https://www.familysearch.org/ark:/61903/1:1:QVS9-DHDB" → persona QVS9-DHDB
//   "QVS9-DHDB"                                         → persona QVS9-DHDB
//   "ark:/61903/1:2:MH6G-QW2"                           → record  MH6G-QW2
//   "ark:/61903/3:1:3Q9M-CSNL-S98H-M"                   → throws
//
// Why the kind travels with the id: FamilySearch ARK types are independent id
// spaces, so `1:1:M8GR-TJY` and `1:2:M8GR-TJY` are different entities that
// merely share a suffix. Discarding the type segment once meant a `1:2:` record
// ARK was looked up in the persona namespace and the lookup SUCCEEDED against
// the wrong entity — a real person, real census, wrong continent, returned as a
// clean success with no error and no warning.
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
// So a `1:2:` id is read on the record route (`…/records/records/{id}`), never
// the persona one. Measured 2026-12-14 on `1:2:MH6G-QW2`: the record route's
// document is identical to a persona read of the same record (#5332). A caller
// that builds a `1:1:` ARK from `id` must check `kind` first.
export function extractEntityId(recordId: string): { kind: RecordIdKind; id: string } {
  const trimmed = recordId.trim();
  // toArk first, so a resolver URL and a bare `1:2:X` are inspected as ARKs
  // rather than slipping through a check anchored on a literal "ark:/" prefix.
  const typed = toArk(trimmed).match(/^ark:\/61903\/(\d:\d):(.+)$/);

  if (!typed) {
    // A scheme-prefixed id ("legacy-nfs:MMVZ-Z9T", "capture:…", "ancestry:…")
    // names a source outside FamilySearch's record id spaces. Fetching it as a
    // bare id can return an unrelated persona that shares the suffix.
    if (trimmed.includes(":")) {
      throw new Error(
        `"${trimmed}" names a source that is not a FamilySearch record persona ` +
          "(a scheme-prefixed id, such as a tree source, capture or another " +
          "site's record). record_read takes a record-persona ARK " +
          '("ark:/61903/1:1:QVS9-DHDB") — the `recordId` returned by ' +
          "record_search — a 1:2: record ARK, or a bare entity ID.",
      );
    }
    // Not an ARK at all — a bare entity id, which the schema documents as a persona.
    return { kind: "persona", id: trimmed };
  }

  const [, arkType, entityId] = typed;
  if (arkType === "1:1") return { kind: "persona", id: entityId };
  if (arkType === "1:2") return { kind: "record", id: entityId };

  if (arkType === "3:1" || arkType === "3:2") {
    throw new Error(
      `"${trimmed}" is a ${arkType}: document-image ARK, not a record. ` +
        "record_read returns indexed record data and cannot read an image. Use " +
        "image_read to read the image.",
    );
  }

  throw new Error(
    `"${trimmed}" is a ${arkType}: ARK, which record_read does not accept. ` +
      'Pass a record-persona ARK ("ark:/61903/1:1:QVS9-DHDB") — the `recordId` ' +
      "returned by record_search — a 1:2: record ARK, or a bare entity ID.",
  );
}

/** The bare id of a persona, for a caller that builds a `1:1:` ARK from it.
 *  Throws on a `1:2:` record ARK, whose suffix is not a persona's (#2061). */
export function personaEntityId(recordId: string): string {
  const { kind, id } = extractEntityId(recordId);
  if (kind !== "persona") {
    throw new Error(`"${recordId.trim()}" is a 1:2: record ARK, not a persona; pass a 1:1: persona ARK.`);
  }
  return id;
}

// Re-export input type for index.ts wiring.
export type { RecordReadInput };
