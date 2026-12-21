import type { Principal } from "../auth/principal.js";
import { BROWSER_USER_AGENT, TOOL_RESULT_CHAR_BUDGET } from "../constants.js";
import {
  toSimplified,
  standardizePlaces,
  collectFacts,
} from "../utils/gedcomx-convert.js";
import type {
  GedcomX,
  SimplifiedGedcomX,
  SimplifiedPerson,
  SimplifiedRelationship,
} from "../types/gedcomx.js";
import type {
  KinPrefix,
  KinTerm,
  RelativeTermFinding,
  RelativeTerms,
} from "../types/relative-terms.js";
import type {
  FSSearchResponse,
  FSSearchEntry,
  FSGedcomx,
  FSPerson,
  FSFact,
  FSRecordRelationship,
  RecordParent,
  RecordSearchInput,
  RecordSearchResult,
  RecordSearchEvent,
  TreeMatch,
  RecordSearchToolResponse,
  ResultsCutNote,
  PlaceField,
  OtherParentLine,
  RelativeNamedScan,
  RelativeNamedStop,
  CountryNameNote,
  SubdivisionNameNote,
  FSSearchFacet,
  RecordSearchSummaryResponse,
  SurveyCollection,
  SurveyCollectionsOmitted,
  SurveyExpansionSearch,
  SurveyRecordType,
} from "../types/record-search.js";
import {
  isFourDigitYear,
  normalizeSex,
  parseUpstreamErrorBody,
  echoQuery,
} from "../utils/search-helpers.js";
import { toArk } from "../utils/ark.js";
import { rootFieldText } from "../utils/record-index-fields.js";
import { compactStagedRecordSearch } from "../utils/staged-compaction.js";
import { fsFetch } from "../utils/fs-fetch.js";
import { readForbidden } from "../utils/fs-forbidden.js";
import { DEFAULT_RETRY_BUDGET_MS, isFetchTimeout } from "../utils/http.js";
import { isFsBudgetExhausted, monotonicNow } from "../utils/fs-budget.js";
import {
  budgetKey,
  recordSearchBudgetRefusal,
  recordSearchSlotsFreeAt,
} from "../utils/user-limits.js";
import { surnameVariantHints } from "../utils/surname-variant-hints.js";
import { exactFlagsLeftOff, searchAdvice, SEARCH_ADVICE_KEYS } from "../utils/search-advice.js";
import { treePersonsBlock, treePersonsSearchInput } from "../utils/tree-persons.js";
import { loadTreeFixture } from "../utils/tree-fixture.js";
import { personSearchTool } from "./person-search.js";
import { rejectedTokenMessage } from "../auth/config.js";
import {
  familySearchCountryName,
  familySearchSubdivisionNames,
  foldPlaceName,
  mapWithConcurrency,
  placeSearchNames,
  placeSearchParent,
} from "../utils/place-resolver.js";
import { RoutineAnswer } from "../tool-result.js";

// Re-exported so existing importers (and tests) keep resolving it here.
export { parseUpstreamErrorBody };

const FS_SEARCH_URL =
  "https://www.familysearch.org/service/search/hr/v2/personas";

// Per-attempt ceiling for the FamilySearch search fetch. FS search can be slow;
// without a timeout a stalled connection hangs until the OS/transport kills it,
// which surfaces upstream as a dead turn mid-search rather than an actionable
// error (issue #1316). A timed-out attempt is NOT retried: it outlasts
// fetchWithRetry's 10s budget (DEFAULT_RETRY_BUDGET_MS), so the loop stops after
// it, and worst-case wall time is ~25s. A network error, 429 or 5xx that
// answers quickly is still retried within that budget.
const SEARCH_TIMEOUT_MS = 25_000;

const PAGINATION_CAP = 4999;
const PERSISTENT_ID_URI = "http://gedcomx.org/Persistent";
const COLLECTION_RESOURCE_TYPE = "http://gedcomx.org/Collection";

const MARITAL_STATUS_VALUES = new Set([
  "Married",
  "Single",
  "Divorced",
  "Widowed",
]);
const RECORD_TYPE_TO_INT = {
  birth: 0,
  marriage: 1,
  death: 2,
  census: 3,
  immigration: 4,
  military: 5,
  probate: 6,
  other: 7,
} as const satisfies Record<string, number>;
type UpstreamRecordType = keyof typeof RECORD_TYPE_TO_INT;
/**
 * Plan-item record types that are not upstream record types, each mapped to the
 * upstream types its records are indexed under, so a search built straight from
 * a plan item is not refused. Measured by dev/probe-record-type-aliases.ts (a
 * recordType facet over every collection whose title names the type): land is
 * 86% other; tax 90% other and 9% census; court 54% other and 9% probate;
 * vital and church records are births, marriages and deaths; cemetery records
 * are deaths. Land leaves out military: its bounty-land files are military-typed,
 * but so are the draft cards. A list sends `f.recordType` once per type, which
 * FamilySearch ORs (the totals sum).
 */
const PLAN_RECORD_TYPE_ALIASES: Record<string, readonly UpstreamRecordType[]> = {
  land: ["other"],
  tax: ["other", "census"],
  court: ["other", "probate"],
  vital_record: ["birth", "marriage", "death"],
  church: ["birth", "marriage", "death"],
  cemetery: ["death"],
};
/** Whether `recordType` is accepted: an upstream type or a plan-item alias. Own
 *  properties only, so an inherited key such as `constructor` is refused. */
function isAcceptedRecordType(recordType: string): boolean {
  return Object.hasOwn(RECORD_TYPE_TO_INT, recordType) || Object.hasOwn(PLAN_RECORD_TYPE_ALIASES, recordType);
}
/** The upstream record types a `recordType` value sends; empty when none. */
function upstreamRecordTypes(recordType: string): readonly UpstreamRecordType[] {
  if (Object.hasOwn(RECORD_TYPE_TO_INT, recordType)) return [recordType as UpstreamRecordType];
  if (Object.hasOwn(PLAN_RECORD_TYPE_ALIASES, recordType)) return PLAN_RECORD_TYPE_ALIASES[recordType];
  return [];
}

interface EventGroup {
  prefix: string;
  apiDate: string;
  apiPlace: string;
}

const EVENT_GROUPS: EventGroup[] = [
  { prefix: "birth", apiDate: "q.birthLikeDate", apiPlace: "q.birthLikePlace" },
  { prefix: "death", apiDate: "q.deathLikeDate", apiPlace: "q.deathLikePlace" },
  {
    prefix: "marriage",
    apiDate: "q.marriageLikeDate",
    apiPlace: "q.marriageLikePlace",
  },
  {
    prefix: "residence",
    apiDate: "q.residenceDate",
    apiPlace: "q.residencePlace",
  },
  { prefix: "any", apiDate: "q.anyDate", apiPlace: "q.anyPlace" },
];

interface KinGroup {
  // Narrowed from `string` so `resolveRelativeTerms` can key a `RelativeTerms`
  // map off this without a cast (#1324).
  prefix: KinPrefix;
  apiGiven: string;
  apiSurname: string;
}

const KIN_GROUPS: KinGroup[] = [
  { prefix: "spouse", apiGiven: "q.spouseGivenName", apiSurname: "q.spouseSurname" },
  { prefix: "father", apiGiven: "q.fatherGivenName", apiSurname: "q.fatherSurname" },
  { prefix: "mother", apiGiven: "q.motherGivenName", apiSurname: "q.motherSurname" },
  { prefix: "parent", apiGiven: "q.parentGivenName", apiSurname: "q.parentSurname" },
  { prefix: "other", apiGiven: "q.otherGivenName", apiSurname: "q.otherSurname" },
];

/** Results per page when the caller doesn't say. */
export const DEFAULT_COUNT = 20;

/** `count` when the caller doesn't say: under `relativeNamed`, which drops
 * most rows of a relative search and would need many calls at 20, a full page,
 * or what is left above the depth limit so a deep resume is not refused. */
export function defaultCount(input: RecordSearchInput): number {
  if (input.count !== undefined) return input.count;
  if (input.relativeNamed !== true) return DEFAULT_COUNT;
  return Math.max(1, Math.min(100, PAGINATION_CAP - (input.offset ?? 0)));
}

export function applyAltNameAutoPair(input: RecordSearchInput): RecordSearchInput {
  const out = { ...input };
  if (out.surnameAlt && !out.givenNameAlt && out.givenName) {
    out.givenNameAlt = out.givenName;
  }
  if (out.givenNameAlt && !out.surnameAlt && out.surname) {
    out.surnameAlt = out.surname;
  }
  return out;
}

// `batchNumber` anchors on its own. The rule exists because unanchored queries
// are expensive, and a batch is the cheapest filter the API takes: a batch alone
// returns just its own extraction, not an open-ended scan. Requiring a second
// field alongside it was worse than redundant — the natural companion is
// `recordCountry`, a matching one is inert, and a MISMATCHED one silently
// returns 0, the same signal a wrong batch gives. Totals are not quoted here
// (they drift between runs); `dev/probe-batch-anchor.ts` reproduces all five
// legs and derives each verdict from its own run.
export function validateInput(input: RecordSearchInput): void {
  if (!input.surname && !input.recordCountry && !input.batchNumber) {
    throw new RoutineAnswer(
      "search needs at least one anchor: surname, recordCountry or batchNumber. Searches without an anchor are too expensive on the FamilySearch API."
    );
  }

  // Structural anchor for the rule above, not a second opinion on it.
  // A record-jurisdiction filter on a batch search is inert at best and
  // destructive at worst, and the destructive case is silent — a mismatched country returns 0,
  // which is the same signal a wrong batch gives. Five prose surfaces say not to
  // pair them; prose survives about three compactions (docs/architecture.md
  // §3.1), and the pairing is exactly what a half-remembered "every query needs
  // surname or recordCountry" produces. Rejecting costs nothing because a
  // MATCHING country changes no result — measured, see probe-batch-anchor.ts.
  if (input.batchNumber && (input.recordCountry || input.recordSubdivision)) {
    throw new Error(
      "do not combine batchNumber with recordCountry or recordSubdivision: a batch anchors on its own, and a record-jurisdiction filter that does not match the batch silently returns 0 (indistinguishable from a wrong batch). Drop them and send the batch alone; narrow with surname if needed."
    );
  }

  if (input.summary !== undefined && typeof input.summary !== "boolean") {
    throw new Error("summary must be true or false.");
  }
  if (input.summary === true && (input.count !== undefined || input.offset !== undefined)) {
    throw new Error(
      "summary answers counts, not rows, so it takes no count or offset. Drop them, " +
        "or drop summary to read the records."
    );
  }
  if (input.summary === true && input.relativeNamed === true) {
    throw new Error(
      "summary answers counts, not rows, so relativeNamed, which keeps only the rows that name " +
        "the relative, cannot be sent with it. Drop relativeNamed to survey, or drop summary to read the records."
    );
  }

  if (input.count !== undefined) {
    if (!Number.isInteger(input.count) || input.count < 1 || input.count > 100) {
      throw new Error("count must be between 1 and 100.");
    }
  }
  if (input.offset !== undefined) {
    if (!Number.isInteger(input.offset) || input.offset < 0) {
      throw new Error("offset must be non-negative.");
    }
  }
  const count = defaultCount(input);
  const offset = input.offset ?? 0;
  if (offset + count > PAGINATION_CAP) {
    throw new Error(
      "offset + count must be <= 4999 (FamilySearch search depth limit). Narrow the query instead of paging deeper."
    );
  }

  for (const group of EVENT_GROUPS) {
    const fromKey = `${group.prefix}YearFrom` as keyof RecordSearchInput;
    const toKey = `${group.prefix}YearTo` as keyof RecordSearchInput;
    const from = input[fromKey] as number | undefined;
    const to = input[toKey] as number | undefined;
    if (from !== undefined && !isFourDigitYear(from)) {
      throw new Error(
        `${String(fromKey)} must be a 4-digit year (e.g., 1809).`
      );
    }
    if (to !== undefined && !isFourDigitYear(to)) {
      throw new Error(
        `${String(toKey)} must be a 4-digit year (e.g., 1809).`
      );
    }
    if ((from === undefined) !== (to === undefined)) {
      throw new Error(
        `${group.prefix}YearFrom and ${group.prefix}YearTo must be provided together.`
      );
    }
    if (from !== undefined && to !== undefined && from > to) {
      throw new Error(
        `${group.prefix}YearFrom must be <= ${group.prefix}YearTo.`
      );
    }
  }

  // `.exact` does nothing under `m.queryRequireDefaultExceptDate` (measured live
  // 2026-12-11, issue #5343), so accepting the pair would hand back un-narrowed
  // results while the model believes it pinned a year.
  if (input.softDates === true) {
    const exact = EVENT_GROUPS
      .map((group) => `${group.prefix}YearExact`)
      .filter((key) => input[key as keyof RecordSearchInput] === true);
    if (exact.length > 0) {
      throw new Error(
        `do not combine softDates with ${exact.join(", ")}: under softDates a year only ranks, so ${exact.length > 1 ? "they narrow" : "it narrows"} nothing. Drop softDates to filter on the year, or drop ${exact.length > 1 ? "them" : "it"} to rank by it.`
      );
    }
  }

  if (input.recordSubdivision && !input.recordCountry) {
    throw new Error("recordSubdivision requires recordCountry.");
  }

  if (input.relativeNamed === true && (input.otherGivenName || input.otherSurname)) {
    throw new Error(
      "relativeNamed cannot be sent with otherGivenName or otherSurname: an other person counts as named only " +
        "when the name matches exactly, so relativeNamed would drop every spelling variant. Search the relative " +
        "as a father, mother, parent or spouse, or send the search without relativeNamed."
    );
  }
  if (input.relativeNamed === true && suppliedKinTerms(input).length === 0) {
    throw new Error(
      "relativeNamed keeps only records that name the relatives searched for, so it needs at least one: " +
        "a father's, mother's, parent's or spouse's given name or surname."
    );
  }

  if (input.sex !== undefined) {
    const normalized = normalizeSex(input.sex);
    if (!normalized) {
      throw new Error(
        "sex must be 'Male', 'Female', or 'Unknown' (case-insensitive)."
      );
    }
  }

  if (
    input.maritalStatus !== undefined &&
    !MARITAL_STATUS_VALUES.has(input.maritalStatus)
  ) {
    throw new Error(
      "maritalStatus must be exactly one of: 'Married', 'Single', 'Divorced', 'Widowed' (case-sensitive)."
    );
  }

  // Object.hasOwn, not `in`: `in` walks the prototype chain, so the
  // LLM-supplied `recordType: "constructor"` would satisfy the guard and then
  // index out `Object` at the buildSearchUrl call below, sending
  // `f.recordType=function%20Object()%20{...}` upstream instead of rejecting.
  if (
    input.recordType !== undefined &&
    !isAcceptedRecordType(input.recordType)
  ) {
    throw new Error(
      "recordType must be one of: birth, marriage, death, census, immigration, military, probate, other " +
        "(vital_record, church, cemetery, land, court or tax is also accepted)."
    );
  }
}

export function buildSearchUrl(input: RecordSearchInput): string {
  const params: string[] = [];
  const add = (key: string, value: string | number | boolean): void => {
    params.push(`${key}=${encodeURIComponent(String(value))}`);
  };

  if (input.surname) add("q.surname", input.surname);
  if (input.givenName) add("q.givenName", input.givenName);
  if (input.surnameAlt) add("q.surname.1", input.surnameAlt);
  if (input.givenNameAlt) add("q.givenName.1", input.givenNameAlt);

  if (input.sex) {
    const normalized = normalizeSex(input.sex);
    if (normalized) add("q.sex", normalized);
  }

  if (input.surnameExact) {
    add("q.surname.exact", "on");
    if (input.surnameAlt) add("q.surname.exact.1", "on");
  }
  if (input.givenNameExact) {
    add("q.givenName.exact", "on");
    if (input.givenNameAlt) add("q.givenName.exact.1", "on");
  }

  for (const group of EVENT_GROUPS) {
    const fromKey = `${group.prefix}YearFrom` as keyof RecordSearchInput;
    const toKey = `${group.prefix}YearTo` as keyof RecordSearchInput;
    const exactKey = `${group.prefix}YearExact` as keyof RecordSearchInput;
    const placeKey = `${group.prefix}Place` as keyof RecordSearchInput;
    const placeExactKey = `${group.prefix}PlaceExact` as keyof RecordSearchInput;

    const from = input[fromKey] as number | undefined;
    const to = input[toKey] as number | undefined;
    if (from !== undefined && to !== undefined) {
      add(`${group.apiDate}.from`, from);
      add(`${group.apiDate}.to`, to);
    }
    if (input[exactKey]) add(`${group.apiDate}.exact`, "on");

    const place = input[placeKey] as string | undefined;
    if (place) add(group.apiPlace, place);
    if (input[placeExactKey]) add(`${group.apiPlace}.exact`, "on");
  }

  for (const group of KIN_GROUPS) {
    const givenKey = `${group.prefix}GivenName` as keyof RecordSearchInput;
    const surnameKey = `${group.prefix}Surname` as keyof RecordSearchInput;
    const givenExactKey = `${group.prefix}GivenNameExact` as keyof RecordSearchInput;
    const surnameExactKey = `${group.prefix}SurnameExact` as keyof RecordSearchInput;

    const given = input[givenKey] as string | undefined;
    const surname = input[surnameKey] as string | undefined;
    if (given) add(group.apiGiven, given);
    if (surname) add(group.apiSurname, surname);
    if (input[givenExactKey]) add(`${group.apiGiven}.exact`, "on");
    if (input[surnameExactKey]) add(`${group.apiSurname}.exact`, "on");
  }

  if (input.collectionId !== undefined) add("f.collectionId", input.collectionId);
  if (input.imageGroupNumber) add("q.filmNumber", input.imageGroupNumber);
  // Verified live 2026-08-11: `q.batchNumber=M01048-5` returns several thousand
  // records, a nonsense batch returns 0 rather than being ignored, and it
  // combines with a surname to search within one batch. Totals are not quoted:
  // no committed probe section produces them, so a figure here would trace to
  // nothing. The parameter existed upstream all along; the tool simply
  // never exposed it, so the parish-enumeration strategy the collection-quirks
  // reference documents was unexecutable from this skill.
  if (input.batchNumber) add("q.batchNumber", input.batchNumber);
  if (input.recordCountry) add("q.recordCountry", input.recordCountry);
  // `f.`, not `q.`: verified live 2026-10-14 (probe section G), the `q.` form
  // returns 0 for every hyphenated subdivision (`Aust-Agder`, `Sør-Trøndelag`)
  // while the `f.` facet filter honours them, and the two agree on every other
  // value measured (totals and page-1 ids), including a nonexistent one, which
  // still returns 0.
  if (input.recordSubdivision && input.recordCountry) {
    add(
      "f.recordSubcountry",
      `${input.recordCountry},${input.recordSubdivision}`
    );
  }
  // hasOwn again, not just a truthiness check: buildSearchUrl is exported and
  // reachable without validateInput, so the emit site keeps the invariant on
  // its own rather than trusting the caller to have validated first.
  for (const type of input.recordType ? upstreamRecordTypes(input.recordType) : []) {
    add("f.recordType", RECORD_TYPE_TO_INT[type]);
  }
  if (input.maritalStatus) add("f.maritalStatus", input.maritalStatus);
  if (input.isPrincipal !== undefined) add("q.isPrincipal", input.isPrincipal);

  add("count", input.summary ? 0 : defaultCount(input));
  add("offset", input.summary ? 0 : input.offset ?? 0);

  // Never both: `m.queryRequireDefaultExceptDate` keeps every term but the dates
  // required, and the dates only rank (issue #5343).
  add(input.softDates ? "m.queryRequireDefaultExceptDate" : "m.queryRequireDefault", "on");
  add("m.defaultFacets", "off");
  // A survey asks for no rows and for the collection and record-type counts.
  // `m.defaultFacets=off` leaves these two facets on (probe section M).
  if (input.summary) {
    add("c.collectionId", "on");
    add("c.recordType", "on");
  }

  return `${FS_SEARCH_URL}?${params.join("&")}`;
}

/**
 * How confidently the persona was identified inside the entry.
 *
 * `ark` is a positive identification: the entry's own id matched a persistent
 * identifier on that person. `principal` is a fallback guess, and #1093's live
 * probe showed why it cannot be trusted to anchor relatives — when the search
 * matched the father himself, resolving relatives against the principal returns
 * the searched person and "makes a silent record look like a contradicting
 * one." `resolveRelativeTerms` refuses to answer on a `principal` anchor.
 */
export type PersonaAnchor = "ark" | "principal";

export function findRepresentedPerson(
  entry: FSSearchEntry,
): { person: FSPerson; anchor: PersonaAnchor } | null {
  const persons = entry.content?.gedcomx?.persons ?? [];
  if (persons.length === 0) return null;

  const entryId = entry.id;
  if (entryId) {
    for (const p of persons) {
      const arks = p.identifiers?.[PERSISTENT_ID_URI] ?? [];
      if (arks.some((url) => url.endsWith(entryId))) {
        return { person: p, anchor: "ark" };
      }
    }
  }

  const principal = persons.find((p) => p.principal === true);
  return principal ? { person: principal, anchor: "principal" } : null;
}

/** Which relative terms the caller supplied a NAME for, and the names (#1324).
 *
 * The `*Exact` booleans deliberately do not count: `fatherGivenNameExact` with
 * no `fatherGivenName` sends no `q.fatherGivenName` at all, so no father
 * constraint was applied and there is nothing to report on.
 */
export function suppliedKinTerms(input: RecordSearchInput): KinTerm[] {
  const out: KinTerm[] = [];
  const record = input as unknown as Record<string, unknown>;
  for (const group of KIN_GROUPS) {
    const given = record[`${group.prefix}GivenName`];
    const surname = record[`${group.prefix}Surname`];
    if (!given && !surname) continue;
    out.push({
      prefix: group.prefix,
      ...(typeof given === "string" ? { given } : {}),
      ...(typeof surname === "string" ? { surname } : {}),
    });
  }
  return out;
}

/** `present` with a name when one can be built, without when it cannot.
 *
 * `simplifyName` writes `given`/`surname` and no `fullText`, so the
 * `display?.name` path `mapEntry` uses for its own `personName` is unavailable
 * here and the parts must be joined. 7 of 83 real parents carry no `surname`,
 * so the join tolerates a missing half; if it yields nothing we still report
 * `present`, because presence is established by the relationship, not the name.
 */
function presentWithName(person: SimplifiedPerson): RelativeTermFinding {
  const name = [person.names?.[0]?.given, person.names?.[0]?.surname]
    .filter(Boolean)
    .join(" ");
  return name ? { status: "present", name } : { status: "present" };
}

/**
 * `father` / `mother` / `parent` against the persona's ParentChild rows.
 *
 * Three ordered branches, and the order is the whole safety property:
 *
 *   1. `present` — a parent of the asked-for sex is on the record.
 *   2. `unknown` — some parent's sex could not be established (absent `gender`,
 *      the literal `"Unknown"`, or an endpoint id naming nobody in `persons[]`).
 *   3. `absent`  — every parent was established and none is that sex, or there
 *      are no parent rows at all.
 *
 * Indeterminacy is checked BEFORE absence so "we could not establish the sex"
 * can never become a denial. But absence is still reachable: a record naming
 * only the mother genuinely IS evidence that no father was indexed, and that is
 * the signal #1324 exists to surface. 20 of the 384 surveyed results sit in that
 * cell, so collapsing this to a single "not provably Male → unknown" predicate
 * would quietly destroy the feature's main output on exactly the records that
 * carry the most information.
 */
function resolveParentTerm(
  relationships: SimplifiedRelationship[],
  persons: Map<string, SimplifiedPerson>,
  primaryId: string,
  prefix: "father" | "mother" | "parent",
): RelativeTermFinding {
  const wantedSex =
    prefix === "father" ? "Male" : prefix === "mother" ? "Female" : undefined;

  const candidates: SimplifiedPerson[] = [];
  let unresolvableEndpoint = false;

  for (const rel of relationships) {
    if (rel.type !== "ParentChild" || rel.child !== primaryId) continue;
    if (rel.parent === undefined) {
      unresolvableEndpoint = true;
      continue;
    }
    const parent = persons.get(rel.parent);
    if (!parent) {
      unresolvableEndpoint = true;
      continue;
    }
    candidates.push(parent);
  }

  // `parent` is sex-agnostic — it mirrors `q.parentGivenName`, which is what a
  // caller uses precisely when they do not know the sex. The sex gate must not
  // leak into it.
  if (wantedSex === undefined) {
    if (candidates.length > 0) return presentWithName(candidates[0]);
    return unresolvableEndpoint ? { status: "unknown" } : { status: "absent" };
  }

  const match = candidates.find((p) => p.gender === wantedSex);
  if (match) return presentWithName(match);

  const anyUnprovableSex = candidates.some(
    (p) => p.gender !== "Male" && p.gender !== "Female",
  );
  if (unresolvableEndpoint || anyUnprovableSex) return { status: "unknown" };

  return { status: "absent" };
}

/** `spouse` against the persona's Couple rows.
 *
 * Reports the endpoint that is NOT the persona. A Couple row is symmetric and
 * the persona may be either `person1` or `person2`, so reading a fixed side
 * would report the searched person as their own spouse on half the records.
 * When both endpoints are the persona, or the other endpoint names nobody in
 * `persons[]`, the answer is `unknown` rather than `absent`.
 */
function resolveSpouseTerm(
  relationships: SimplifiedRelationship[],
  persons: Map<string, SimplifiedPerson>,
  primaryId: string,
): RelativeTermFinding {
  let unresolvableEndpoint = false;

  for (const rel of relationships) {
    if (rel.type !== "Couple") continue;
    const { person1, person2 } = rel;
    if (person1 !== primaryId && person2 !== primaryId) continue;

    const otherId = person1 === primaryId ? person2 : person1;
    if (otherId === undefined || otherId === primaryId) {
      unresolvableEndpoint = true;
      continue;
    }
    const spouse = persons.get(otherId);
    if (!spouse) {
      unresolvableEndpoint = true;
      continue;
    }
    // First in document order. `name` is one name, not a list; a caller needing
    // the full picture reads the record.
    return presentWithName(spouse);
  }

  return unresolvableEndpoint ? { status: "unknown" } : { status: "absent" };
}

/** Case- and punctuation-insensitive comparison of one name part. */
function namePartMatches(queried: string | undefined, found: string | undefined): boolean {
  if (!queried) return true; // caller did not constrain this half
  if (!found) return false;
  const norm = (s: string) => s.toLowerCase().replace(/[.,'`-]/g, "").trim();
  return norm(queried) === norm(found);
}

/**
 * `other` — a co-occurring person of unspecified relationship.
 *
 * Unlike the other four prefixes there is no relationship role to resolve
 * against, so the only available question is whether any co-person's NAME
 * answers the query. That makes its status vocabulary genuinely narrower, and
 * pretending otherwise is what makes this field dangerous:
 *
 * - `present` — a co-person's name matches. A real positive, and `name` says who.
 * - `unknown` — co-people exist, none matches by name. NOT `absent`: we compare
 *   names exactly (bar case and punctuation) while FamilySearch matched fuzzily,
 *   so a `Wm.`-vs-`William` miss here means "we could not confirm it", never
 *   "the person is not on this record".
 * - `absent` — the record carries no co-person at all. Rare: all 384 surveyed
 *   real results are multi-person, since search entries carry the whole
 *   household. Kept because a one-person entry is legal, not because it is common.
 *
 * The `absent` that IS reachable for father/mother/spouse rests on the record
 * positively naming someone else in that role. No such evidence exists here, so
 * no such denial is offered.
 */
function resolveOtherTerm(
  persons: Map<string, SimplifiedPerson>,
  primaryId: string,
  term: KinTerm,
): RelativeTermFinding {
  let coPersonCount = 0;
  for (const [id, person] of persons) {
    if (id === primaryId) continue;
    coPersonCount += 1;
    const name = person.names?.[0];
    if (
      namePartMatches(term.given, name?.given) &&
      namePartMatches(term.surname, name?.surname)
    ) {
      return presentWithName(person);
    }
  }
  return coPersonCount === 0 ? { status: "absent" } : { status: "unknown" };
}

/**
 * Per-result answer to "is the relative I anchored on actually on this record?"
 *
 * Pure — no I/O — and reads the SIMPLIFIED doc `mapEntry` has already built, so
 * every case is unit-testable without a fetch mock.
 *
 * Returns `undefined` when the caller supplied no relative name, so the field is
 * omitted rather than emitted empty.
 */
export function resolveRelativeTerms(
  gedcomx: SimplifiedGedcomX | undefined,
  primaryId: string | undefined,
  terms: readonly KinTerm[],
  anchor: PersonaAnchor,
): RelativeTerms | undefined {
  if (terms.length === 0) return undefined;

  const allUnknown = (): RelativeTerms =>
    Object.fromEntries(
      terms.map((t) => [t.prefix, { status: "unknown" as const }]),
    ) as RelativeTerms;

  // Anchor is a guess — see `PersonaAnchor`.
  if (anchor !== "ark") return allUnknown();
  // The persona could not be identified inside the graph at all.
  if (!primaryId) return allUnknown();

  const persons = new Map<string, SimplifiedPerson>();
  for (const p of gedcomx?.persons ?? []) {
    if (p.id) persons.set(p.id, p);
  }

  // No graph to read. An empty array is NOT the same as "resolves cleanly and
  // yields nobody": we cannot tell "no father recorded" from "relationships not
  // returned for this entry", so all three shapes are `unknown`. `other` is
  // exempt — it reads `persons[]`, not the relationship graph, so a missing
  // graph does not blind it.
  const relationships = gedcomx?.relationships ?? [];
  const graphUnusable = relationships.length === 0;

  const out: RelativeTerms = {};
  for (const term of terms) {
    if (term.prefix === "other") {
      out.other = resolveOtherTerm(persons, primaryId, term);
    } else if (graphUnusable) {
      out[term.prefix] = { status: "unknown" };
    } else if (term.prefix === "spouse") {
      out.spouse = resolveSpouseTerm(relationships, persons, primaryId);
    } else {
      out[term.prefix] = resolveParentTerm(
        relationships,
        persons,
        primaryId,
        term.prefix,
      );
    }
  }
  return out;
}

export function extractEvent(fact: FSFact): RecordSearchEvent | null {
  const date = fact.date?.original;
  const place = fact.place?.original;
  const value = fact.value;
  if (!date && !place && !value) return null;

  const segments = fact.type.split("/");
  const type = segments[segments.length - 1] || fact.type;

  const event: RecordSearchEvent = { type };
  if (date) event.date = date;
  if (place) event.place = place;
  if (value) event.value = value;
  return event;
}

function lastPathSegment(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const segments = value.split("/");
  return segments[segments.length - 1] || undefined;
}

// Hints carry tree-person ARKs like "ark:/61903/4:1:GQWZ-GPX". The bare
// tree-person ID (what /platform/tree/persons/{id} expects) is the suffix
// after the last colon.
function parseTreePersonId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const lastSlashSegment = value.split("/").pop() ?? "";
  const segments = lastSlashSegment.split(":");
  return segments[segments.length - 1] || undefined;
}

function endsWithBirth(type: string): boolean {
  return type.endsWith("/Birth");
}
function endsWithDeath(type: string): boolean {
  return type.endsWith("/Death");
}

function pickFactOriginal(
  facts: FSFact[],
  predicate: (type: string) => boolean,
  field: "date" | "place"
): string | undefined {
  for (const fact of facts) {
    if (!predicate(fact.type)) continue;
    if (field === "date" && fact.date?.original) return fact.date.original;
    if (field === "place" && fact.place?.original) return fact.place.original;
  }
  return undefined;
}

/**
 * The extraction batch a record came out of, read off the gedcomx ROOT's
 * `fields[]`. Feed it back as `batchNumber` to enumerate the rest of the batch
 * (#1592). Why it matches on `labelId` alone and reads the root only:
 * `rootFieldText`.
 */
function extractBatchNumber(
  gedcomx: FSGedcomx | undefined,
): string | undefined {
  return rootFieldText(gedcomx, "FS_UDE_BATCH_NBR");
}

/**
 * Appends to `events` the facts of every Couple relationship the persona is an
 * endpoint of (#3695). Many marriage records hang the Marriage on the Couple,
 * not on either spouse, so reading the persona's own facts alone leaves the hit
 * with no marriage at all.
 *
 * A Couple fact whose `type` and `date` match an event already present is the
 * same fact copied onto the persona: it is not appended, but fills in the
 * `place` or `value` the kept copy lacks. Matching on type alone would hide a
 * second, different marriage. An undated fact matches only an identical undated
 * event, so two undated marriages at different places both survive.
 */
function appendCoupleEvents(
  events: RecordSearchEvent[],
  gedcomx: FSGedcomx | undefined,
  personId: string | undefined,
): void {
  if (!personId) return;
  const keyOf = (e: RecordSearchEvent) =>
    e.date !== undefined
      ? JSON.stringify([e.type, e.date])
      : JSON.stringify([e.type, null, e.place ?? null, e.value ?? null]);
  // Every copy per key: FamilySearch repeats identical person events, and
  // filling only one would stop compaction's exact-duplicate removal
  // collapsing them.
  const seen = new Map<string, RecordSearchEvent[]>();
  for (const e of events) seen.set(keyOf(e), [...(seen.get(keyOf(e)) ?? []), e]);
  const isSelf = (ref: { resource?: string } | undefined) =>
    ref?.resource?.replace(/^#/, "") === personId;
  for (const rel of gedcomx?.relationships ?? []) {
    if (!rel.type?.endsWith("/Couple")) continue;
    if (!isSelf(rel.person1) && !isSelf(rel.person2)) continue;
    for (const fact of rel.facts ?? []) {
      const event = extractEvent(fact);
      if (!event) continue;
      const key = keyOf(event);
      const kept = seen.get(key);
      if (kept) {
        for (const k of kept) {
          if (k.place === undefined && event.place !== undefined) k.place = event.place;
          if (k.value === undefined && event.value !== undefined) k.value = event.value;
        }
        continue;
      }
      seen.set(key, [event]);
      events.push(event);
    }
  }
}

function personaName(p: FSPerson): string | undefined {
  return p.display?.name ?? p.names?.[0]?.nameForms?.[0]?.fullText;
}

function personaBirthDate(p: FSPerson): string | undefined {
  return p.display?.birthDate ?? pickFactOriginal(p.facts ?? [], endsWithBirth, "date");
}

function personaBirthPlace(p: FSPerson): string | undefined {
  return p.display?.birthPlace ?? pickFactOriginal(p.facts ?? [], endsWithBirth, "place");
}

function endpointId(ref: { resource?: string } | undefined): string | undefined {
  return ref?.resource?.replace(/^#/, "") || undefined;
}

export interface RelativePersonaContext {
  principalName?: string;
  principalBirthDate?: string;
  principalBirthPlace?: string;
  spouseName?: string;
}

function principalContext(principal: FSPerson | undefined): RelativePersonaContext {
  const out: RelativePersonaContext = {};
  if (!principal) return out;
  const name = personaName(principal);
  const birthDate = personaBirthDate(principal);
  const birthPlace = personaBirthPlace(principal);
  if (name) out.principalName = name;
  if (birthDate) out.principalBirthDate = birthDate;
  if (birthPlace) out.principalBirthPlace = birthPlace;
  return out;
}

/** The persona's child whose event the record is, when the persona holds none
 *  of the record's main event and exactly one other persona does, and that
 *  persona is the persona's child on the record; otherwise none. */
function childHoldingMainEvent(
  persons: FSPerson[],
  relationships: FSRecordRelationship[],
  persona: FSPerson,
): FSPerson | undefined {
  const holdsMainEvent = (p: FSPerson) => (p.facts ?? []).some((f) => f.primary === true);
  if (!persona.id || holdsMainEvent(persona)) return undefined;
  const holders = persons.filter((p) => p !== persona && holdsMainEvent(p));
  const holder = holders.length === 1 ? holders[0]! : undefined;
  if (!holder?.id) return undefined;
  const isChild = relationships.some(
    (rel) =>
      rel.type?.endsWith("/ParentChild") &&
      endpointId(rel.person1) === persona.id &&
      endpointId(rel.person2) === holder.id,
  );
  return isChild ? holder : undefined;
}

/**
 * Who a record is about, for a persona that is a relative on it rather than its
 * principal, so a hit can be screened without opening the record.
 *
 * The principal is the record's only principal other than the persona, or,
 * when it has several (a marriage's bride and groom), the only one tied to the
 * persona by a relationship; otherwise no principal is reported. Some marriage
 * indexes flag only the groom, so for the bride's parent, who is not tied to
 * him, the bride is reported in his place. The spouse is
 * the other endpoint of the persona's first Couple row. Each field is read off
 * the record as written and omitted when the record does not give it. Nothing
 * is reported on a `principal` anchor.
 *
 * Some indexes flag a child's parents as principals beside the child, and only
 * the child holds the record's main event. A principal persona that holds none
 * of it gets the principal fields of the one other persona that does, when that
 * persona is its child on the record, and no spouse; any other principal
 * persona gets nothing.
 */
export function resolveRelativePersonaContext(
  gedcomx: FSGedcomx | undefined,
  persona: FSPerson,
  anchor: PersonaAnchor,
): RelativePersonaContext {
  if (anchor !== "ark") return {};
  const persons = gedcomx?.persons ?? [];
  const relationships = gedcomx?.relationships ?? [];
  if (persona.principal === true || persona.display?.role === "Principal") {
    return principalContext(childHoldingMainEvent(persons, relationships, persona));
  }
  const byId = new Map<string, FSPerson>();
  for (const p of persons) if (p.id) byId.set(p.id, p);

  const linkedToPersona = (other: FSPerson): boolean =>
    !!persona.id &&
    !!other.id &&
    relationships.some((rel) => {
      const ends = [endpointId(rel.person1), endpointId(rel.person2)];
      return ends.includes(persona.id) && ends.includes(other.id);
    });

  // The persona's own child whom the record couples with `other`.
  const childMarriedTo = (other: FSPerson): FSPerson | undefined => {
    if (!persona.id || !other.id) return undefined;
    const pairs = (type: string) =>
      relationships
        .filter((rel) => rel.type?.endsWith(type))
        .map((rel) => [endpointId(rel.person1), endpointId(rel.person2)]);
    const childIds = pairs("/ParentChild")
      .filter(([parent]) => parent === persona.id)
      .map(([, child]) => child);
    const childId = pairs("/Couple")
      .filter((ends) => ends.includes(other.id))
      .flat()
      .find((id) => id !== other.id && childIds.includes(id));
    return childId ? byId.get(childId) : undefined;
  };

  const principals = persons.filter((p) => p.principal === true && p !== persona);
  const linked = principals.filter(linkedToPersona);
  let principal: FSPerson | undefined;
  if (linked.length === 1) principal = linked[0];
  else if (principals.length === 1) principal = childMarriedTo(principals[0]!) ?? principals[0];

  let spouse: FSPerson | undefined;
  if (persona.id) {
    for (const rel of relationships) {
      if (!rel.type?.endsWith("/Couple")) continue;
      const a = endpointId(rel.person1);
      const b = endpointId(rel.person2);
      if (a !== persona.id && b !== persona.id) continue;
      const otherId = a === persona.id ? b : a;
      const other = otherId && otherId !== persona.id ? byId.get(otherId) : undefined;
      if (other) {
        spouse = other;
        break;
      }
    }
  }

  const out = principalContext(principal);
  const spouseName = spouse && personaName(spouse);
  if (spouseName) out.spouseName = spouseName;
  return out;
}

export function mapEntry(
  entry: FSSearchEntry,
  terms: readonly KinTerm[] = [],
): RecordSearchResult | null {
  const represented = findRepresentedPerson(entry);
  if (!represented) return null;
  const { person, anchor } = represented;
  if (!entry.id) return null;

  const facts = person.facts ?? [];
  const display = person.display;

  const personName = personaName(person);

  let sex: string | undefined;
  if (display?.gender) {
    sex = display.gender;
  } else if (person.gender?.type) {
    sex = lastPathSegment(person.gender.type);
  }

  const birthDate = personaBirthDate(person);
  const birthPlace = personaBirthPlace(person);
  const deathDate =
    display?.deathDate ?? pickFactOriginal(facts, endsWithDeath, "date");
  const deathPlace =
    display?.deathPlace ?? pickFactOriginal(facts, endsWithDeath, "place");

  const events: RecordSearchEvent[] = [];
  for (const fact of facts) {
    if (endsWithBirth(fact.type) || endsWithDeath(fact.type)) continue;
    const event = extractEvent(fact);
    if (event) events.push(event);
  }
  appendCoupleEvents(events, entry.content?.gedcomx, person.id);

  // Canonical 1:1: record-persona ARK. Prefer the persona's Persistent ARK
  // (the URL FamilySearch returns); fall back to constructing one from
  // entry.id (always a 1:1: persona in this search).
  const personaArkUrl = person.identifiers?.[PERSISTENT_ID_URI]?.[0];
  const recordId = personaArkUrl
    ? toArk(personaArkUrl)
    : /^\d:\d:/.test(entry.id)
      ? toArk(entry.id)
      : `ark:/61903/1:1:${entry.id}`;

  const sourceDescriptions = entry.content?.gedcomx?.sourceDescriptions ?? [];
  const collectionSd = sourceDescriptions.find(
    (sd) => sd.resourceType === COLLECTION_RESOURCE_TYPE
  );
  let collectionId: string | undefined;
  let collectionTitle: string | undefined;
  let collectionUrl: string | undefined;
  if (collectionSd) {
    collectionUrl = collectionSd.about;
    collectionTitle = collectionSd.titles?.[0]?.value;
    if (collectionUrl) {
      const match = collectionUrl.match(/\/collections\/([^/?#]+)/);
      if (match) collectionId = match[1];
    }
  }

  const recordSd = sourceDescriptions.find(
    (sd) => sd !== collectionSd && (sd.titles?.length || sd.identifiers)
  );
  const recordTitle = recordSd?.titles?.[0]?.value;
  const recordSourceArkUrl = recordSd?.identifiers?.[PERSISTENT_ID_URI]?.[0];

  const treeMatches: TreeMatch[] = (entry.hints ?? [])
    .map((hint) => {
      const id = parseTreePersonId(hint.id);
      if (!id) return null;
      return { treePersonId: id, stars: hint.stars ?? 0 };
    })
    .filter((m): m is TreeMatch => m !== null)
    .sort((a, b) => b.stars - a.stars);

  const result: RecordSearchResult = {
    recordId,
    events,
    treeMatches,
  };
  if (personName) result.personName = personName;
  if (entry.score !== undefined) result.score = entry.score;
  if (entry.confidence !== undefined) result.confidence = entry.confidence;
  if (sex) result.sex = sex;
  if (birthDate) result.birthDate = birthDate;
  if (birthPlace) result.birthPlace = birthPlace;
  if (deathDate) result.deathDate = deathDate;
  if (deathPlace) result.deathPlace = deathPlace;
  if (collectionId) result.collectionId = collectionId;
  if (collectionTitle) result.collectionTitle = collectionTitle;
  if (collectionUrl) result.collectionUrl = collectionUrl;
  if (recordTitle) result.recordTitle = recordTitle;
  if (recordSourceArkUrl) result.recordArk = toArk(recordSourceArkUrl);

  // Carry the simplified GedcomX so the staged file holds the real record,
  // not a hand-rebuilt approximation (rank_search_matches and record_read read
  // it there; the slim block drops it from the answer). The FS search
  // payload is full GedcomX at runtime; FSGedcomx is just a narrower
  // declaration of the fields mapEntry reads, hence the cast.
  const rawGedcomx = entry.content?.gedcomx;
  if (rawGedcomx) {
    result.gedcomx = toSimplified(rawGedcomx as unknown as GedcomX);
  }
  if (person.id) result.primaryId = person.id;

  // Read off the RAW gedcomx, not `result.gedcomx`: `toSimplified` does not
  // carry the root `fields[]` into the simplified document, and — like
  // `relativeTerms` below — this has to be resolved before the slim block
  // deletes `result.gedcomx` anyway.
  const batchNumber = extractBatchNumber(rawGedcomx);
  if (batchNumber) result.batchNumber = batchNumber;

  if (display?.role) result.role = display.role;

  const context = resolveRelativePersonaContext(entry.content?.gedcomx, person, anchor);
  if (context.principalName) result.principalName = context.principalName;
  if (context.principalBirthDate) result.principalBirthDate = context.principalBirthDate;
  if (context.principalBirthPlace) result.principalBirthPlace = context.principalBirthPlace;
  if (context.spouseName) result.spouseName = context.spouseName;

  // Resolved HERE, before the slim block deletes `result.gedcomx`, so the
  // finding survives into both the inline response and the staged sidecar
  // (#1324). Resolving it downstream of the slim would be resolving against
  // nothing.
  const relativeTerms = resolveRelativeTerms(
    result.gedcomx,
    result.primaryId,
    terms,
    anchor,
  );
  if (relativeTerms) result.relativeTerms = relativeTerms;

  const parents = resolveRecordParents(result.gedcomx, result.primaryId, terms, anchor);
  if (parents) result.parents = parents;

  return result;
}

/**
 * Every parent the record names for the represented persona (#4922), so the
 * children of one couple can be told from another's on a parent-anchored search.
 * Data from the record only: it never says which parent was the one searched on.
 *
 * Emitted only when the caller searched on `father*`, `mother*` or `parent*`.
 * Omitted under the same conditions in which `resolveRelativeTerms` answers
 * `unknown`: a `principal` anchor, no persona id, or no relationship graph.
 */
export function resolveRecordParents(
  gedcomx: SimplifiedGedcomX | undefined,
  primaryId: string | undefined,
  terms: readonly KinTerm[],
  anchor: PersonaAnchor,
): RecordParent[] | undefined {
  if (!terms.some((t) => t.prefix === "father" || t.prefix === "mother" || t.prefix === "parent")) {
    return undefined;
  }
  if (anchor !== "ark" || !primaryId) return undefined;
  const relationships = gedcomx?.relationships ?? [];
  if (relationships.length === 0) return undefined;

  const persons = new Map<string, SimplifiedPerson>();
  for (const p of gedcomx?.persons ?? []) {
    if (p.id) persons.set(p.id, p);
  }
  const out: RecordParent[] = [];
  for (const rel of relationships) {
    if (rel.type !== "ParentChild" || rel.child !== primaryId || rel.parent === undefined) continue;
    const parent = persons.get(rel.parent);
    if (!parent) continue;
    const name = [parent.names?.[0]?.given, parent.names?.[0]?.surname].filter(Boolean).join(" ");
    out.push({
      ...(name ? { name } : {}),
      ...(parent.gender ? { sex: parent.gender } : {}),
    });
  }
  return out;
}

/** A 401 from the search: the session is not accepted. Marked so a place
 *  expansion fails the call on it from any name, not just the typed one. */
class SearchSessionRejected extends Error {}

/** The retry options for one search request: a retry span that never
 *  outlasts `timeoutMs`, so a wait for the user's record-search budget comes
 *  out of the request's time rather than on top of it, and a further name of
 *  an expansion keeps its deadline (#4707). For the default 25 s timeout it is
 *  the ordinary 10 s budget. */
export function searchRetryOptions(timeoutMs: number): { budgetMs: number } {
  return { budgetMs: Math.min(timeoutMs, DEFAULT_RETRY_BUDGET_MS) };
}

/** One upstream search request, with every error mapped to the message the
 *  agent reads. Shared by the single search, each search of a place expansion
 *  (issue #4067) and the subdivision check. A page with rows that comes back
 *  from another `index` than the URL's own `offset` is refused (#5330); the
 *  offset is read from the URL, which `buildSearchUrl` always writes, so no
 *  caller can pass a different one. */
async function fetchSearchPage(
  url: string,
  principal: Principal,
  timeoutMs: number = SEARCH_TIMEOUT_MS,
): Promise<FSSearchResponse> {
  // #1316 / #2054: fsFetch wraps fetchWithRetry with automatic retry
  // of transient failures (429/5xx, network errors, timeouts) and handles
  // Authorization internally. On a 401 under LOCAL it re-reads tokens.json once.
  let response: Response;
  try {
    response = await fsFetch(
      principal,
      url,
      {
        headers: {
          Accept: "application/json",
          "Accept-Language": "en",
          "User-Agent": BROWSER_USER_AGENT,
        },
      },
      timeoutMs,
      searchRetryOptions(timeoutMs),
    );
  } catch (err) {
    // A local refusal (the shared budget, this user's 429 pause, or the
    // user's record-search budget) is not a
    // network failure: rethrown marked, so the agent reads "try again in about
    // N seconds" rather than a transient error that was never retried.
    if (isFsBudgetExhausted(err)) throw err;
    if (isFetchTimeout(err)) {
      // A timeout at least as long as the retry budget leaves no time for a
      // second attempt, so saying "after retries" here was false (#4707).
      const notRetried = timeoutMs >= DEFAULT_RETRY_BUDGET_MS ? " and was not retried" : "";
      throw new Error(
        `FamilySearch record search timed out after ${Math.round(timeoutMs / 1000)}s` +
          `${notRetried}. This is a transient failure, NOT an empty result — ` +
          `coverage is unknown.`
      );
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `FamilySearch record search did not complete after retries ` +
        `(network or transient error): ${detail}. This is a transient ` +
        `failure, NOT an empty result — coverage is unknown.`
    );
  }

  if (!response.ok) {
    if (response.status === 401) {
      throw new SearchSessionRejected(await rejectedTokenMessage(principal, "FamilySearch session not accepted; call the login tool to re-authenticate."));
    }
    if (response.status === 403) {
      // Only the firewall's own `errorCode: "15"` body is a firewall block; its
      // cause is not shown, so the message names none. Any other 403 is
      // FamilySearch refusing this search. Both carry the body tail, which is
      // how they are diagnosed from a feedback bundle (#4707).
      const forbidden = await readForbidden(response);
      if (forbidden.firewall) {
        throw new Error(
          "FamilySearch's firewall blocked the request (403). This is NOT an empty " +
            `result — coverage is unknown. (status 403; body: ${forbidden.snippet})`
        );
      }
      throw new Error(
        "FamilySearch refused this record search (403). This is NOT an empty " +
          "result — coverage is unknown. The same search may be answered if " +
          `tried again later. (status 403; body: ${forbidden.snippet})`
      );
    }
    if (response.status === 400) {
      let detail: string | null = null;
      try {
        const body = await response.json();
        detail = parseUpstreamErrorBody(body);
      } catch {
        detail = null;
      }
      if (detail) {
        throw new Error(`FamilySearch search rejected the query: ${detail}.`);
      }
      throw new Error(
        `FamilySearch search rejected the query (400 ${response.statusText}).`
      );
    }
    if (response.status === 429) {
      throw new Error(
        "FamilySearch rate limit reached and did not clear within the retry budget. " +
          "Wait a minute and try again.",
      );
    }
    if (response.status >= 500) {
      throw new Error(
        `FamilySearch record search did not complete after retries ` +
          `(FamilySearch search API error: ${response.status} ${response.statusText}). ` +
          `This is a transient failure, NOT an empty result — coverage is unknown.`
      );
    }
    throw new Error(
      `FamilySearch search API error: ${response.status} ${response.statusText}`
    );
  }

  const data = (await response.json()) as FSSearchResponse;
  const requestedOffset = Number(new URL(url).searchParams.get("offset") ?? 0);
  // Over its per-user record-search limit, FamilySearch answers a deep offset
  // with page one: status 200, `index` 0 and page one's rows (#5330). A missing
  // `index` or an empty page is not that.
  if (typeof data.index === "number" && data.index !== requestedOffset && (data.entries?.length ?? 0) > 0) {
    throw new OffsetMovedError(
      `FamilySearch returned ${data.index === 0 ? "the first page (index 0)" : `the page at index ${data.index}`} ` +
        `instead of offset ${requestedOffset}, which it does while this account is over its ` +
        "record-search limit. Try again in a minute. " +
        "This is a transient failure, NOT an empty result — coverage is unknown.",
    );
  }
  return data;
}

/** FamilySearch answered a page with the rows of another offset. */
export class OffsetMovedError extends Error {}

/** Internal options, never on the MCP schema. */
export interface RecordSearchOptions {
  /** Search every name the typed place has had and merge (issue #4067).
   *  Default true. Scripts that measure FamilySearch's own place matching pass
   *  false, since the union would hide the very difference they measure. */
  expandPlaces?: boolean;
}

const PLACE_FIELDS: readonly PlaceField[] = EVENT_GROUPS.map((g) => `${g.prefix}Place` as PlaceField);
/** Most searches one call fans out to (the product over its place fields).
 *  Sized with MAX_EXPANSION_REQUESTS so one call cannot spend most of the
 *  user's record-search minute (`user-limits.ts`, issue #4707). */
const MAX_PLACE_SEARCHES = 8;
/** Most upstream requests an expansion may make; a deeper page is refused. */
const MAX_EXPANSION_REQUESTS = 8;
/** A further name's search not started by this many ms after the fan-out began
 *  is not run (reported as an error), so the call stays inside Cowork's 60s
 *  abort. The typed search always runs. */
const EXPANSION_DEADLINE_MS = 30_000;
/** Below this much time left, a further name's next request is not started. */
const MIN_REQUEST_MS = 3_000;
/** Largest page FamilySearch serves, and the tool's own `count` maximum. */
const UPSTREAM_PAGE_MAX = 100;
const EXPANSION_CONCURRENCY = 3;

const PLACE_EXPANSION_NOTE =
  "The place was searched under every name FamilySearch has for it and the records merged without duplicates, because an index finds a record only under the name it standardized the place to; totalMatches is the largest single search's total, and each search's own is listed here.";
const PLACE_EXPANSION_PARENT_NOTE =
  " The search marked parentJurisdiction ran on the place's parent jurisdiction, because an exact search of a place misses records indexed only to its parent; its rows come from anywhere in that parent, not only the typed place, so read its count and rows apart from the others.";

type PlaceCombo = Partial<Record<PlaceField, string>>;

/**
 * The searches one call fans out to: every combination of the names each place
 * field expands to (`placeSearchNames`), typed text first. Null when no field
 * expands. Over `MAX_PLACE_SEARCHES`, the longest list loses names from its end,
 * where `placeSearchNames` puts the least-proven ones.
 */
async function planPlaceSearches(
  input: RecordSearchInput,
): Promise<{ combos: PlaceCombo[]; truncated: boolean; parents: PlaceCombo } | null> {
  const parents: PlaceCombo = {};
  const lists: Array<[PlaceField, string[]]> = await Promise.all(
    PLACE_FIELDS.filter((field) => input[field]).map(async (field): Promise<[PlaceField, string[]]> => {
      const place = input[field] as string;
      const exact = input[`${field}Exact` as keyof RecordSearchInput] === true;
      const names = (await placeSearchNames(place, exact)) ?? [place];
      if (exact && names.length > 1) {
        const parent = await placeSearchParent(place);
        if (parent) parents[field] = parent;
      }
      return [field, names];
    }),
  );
  if (!lists.some(([, names]) => names.length > 1)) return null;

  let truncated = false;
  const size = () => lists.reduce((n, [, names]) => n * names.length, 1);
  while (size() > MAX_PLACE_SEARCHES) {
    const longest = lists.reduce((a, b) => (b[1].length > a[1].length ? b : a));
    longest[1] = longest[1].slice(0, -1);
    truncated = true;
  }

  let combos: PlaceCombo[] = [{}];
  for (const [field, names] of lists) {
    combos = combos.flatMap((combo) => names.map((name) => ({ ...combo, [field]: name })));
  }
  return { combos, truncated, parents };
}

/** Whether a search ran any place field under that field's parent jurisdiction. */
function isParentSearch(places: PlaceCombo, parents: PlaceCombo): boolean {
  return (Object.keys(parents) as PlaceField[]).some((field) => places[field] === parents[field]);
}

interface ExpandedSearch {
  places: PlaceCombo;
  entries: FSSearchEntry[];
  totalMatches: number;
  /** FamilySearch holds rows past the depth read. */
  more: boolean;
  error?: string;
}

/** One search of an expansion, read from offset 0 to `depth` in pages of at
 *  most `UPSTREAM_PAGE_MAX`, stopping when FamilySearch has no more. */
async function readExpandedSearch(
  input: RecordSearchInput,
  places: PlaceCombo,
  depth: number,
  principal: Principal,
  deadline?: number,
): Promise<ExpandedSearch> {
  const entries: FSSearchEntry[] = [];
  let totalMatches = 0;
  let more = false;
  for (let offset = 0; offset < depth; ) {
    const count = Math.min(UPSTREAM_PAGE_MAX, depth - offset);
    // A further name gets only the time left before the deadline, checked
    // before every request and given as that request's timeout, so a slow
    // FamilySearch cannot carry the fan-out past it.
    let timeoutMs = SEARCH_TIMEOUT_MS;
    if (deadline !== undefined) {
      const left = deadline - Date.now();
      if (left < MIN_REQUEST_MS) {
        const error = "not searched: the time limit for this call ran out";
        if (entries.length === 0) return { places, entries, totalMatches: 0, more: false, error };
        return { places, entries, totalMatches, more: true, error: `${error} after ${entries.length} rows` };
      }
      timeoutMs = Math.min(SEARCH_TIMEOUT_MS, left);
    }
    const data = await fetchSearchPage(buildSearchUrl({ ...input, ...places, offset, count }), principal, timeoutMs);
    const page = data.entries ?? [];
    entries.push(...page);
    totalMatches = data.results ?? 0;
    more = data.links?.next?.href != null;
    offset += count;
    if (!more || page.length < count) break;
  }
  return { places, entries, totalMatches, more: more && entries.length >= depth };
}

/** Round-robin by each search's own rank, typed search first in every round,
 *  keeping the first copy of each record. Interleaving over a deeper read only
 *  appends, so pages taken from it never skip or repeat a record. */
function interleaveEntries(searches: ExpandedSearch[]): FSSearchEntry[] {
  const out: FSSearchEntry[] = [];
  const seen = new Set<string>();
  const depth = Math.max(0, ...searches.map((s) => s.entries.length));
  for (let rank = 0; rank < depth; rank++) {
    for (const search of searches) {
      const entry = search.entries[rank];
      if (!entry) continue;
      const key = entry.id ?? `#${out.length}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
    }
  }
  return out;
}

/** Most pages one `relativeNamed` call reads to fill its page (issue #5160):
 *  500 rows, at most 5 of the user's record-search minute (`user-limits.ts`). */
export const RELATIVE_NAMED_MAX_PAGES = 5;

/** For a `relativeNamed` block: the pool offset of each row kept, in order,
 *  and the block rebuilt for an answer that stops at another offset. Kept off
 *  the block itself so it is never serialized; read by `fitRecordSearchAnswer`
 *  when the answer is cut, since the kept rows are not consecutive in the pool. */
const relativeNamedResume = new WeakMap<
  RelativeNamedScan,
  { positions: number[]; terms: readonly KinTerm[]; cut: (nextOffset: number) => RelativeNamedScan }
>();

/** Most record IDs one `otherParents` line carries. */
export const OTHER_PARENT_RECORDS = 3;

/** `scan` with `otherParents` built from `rows`, the kept rows shown, before
 *  its note. Only a search naming exactly one parent has an other parent:
 *  each row's named parents other than the one `relativeTerms` matched, whose
 *  name `parents` builds the same way. */
function withOtherParents(
  scan: RelativeNamedScan,
  rows: readonly RecordSearchResult[],
  terms: readonly KinTerm[],
): RelativeNamedScan {
  const parentTerms = terms.filter((t) => t.prefix === "father" || t.prefix === "mother" || t.prefix === "parent");
  if (parentTerms.length !== 1) return scan;
  const prefix = parentTerms[0]!.prefix;
  const lines = new Map<string | null, OtherParentLine>();
  for (const row of rows) {
    const matched = row.relativeTerms?.[prefix]?.name;
    const others = (row.parents ?? [])
      .filter((p) => p.name && p.name !== matched)
      .map((p) => p.name!);
    const name = others.length > 0 ? others.join(" / ") : null;
    const line = lines.get(name) ?? { name, count: 0, records: [] };
    line.count++;
    if (line.records.length < OTHER_PARENT_RECORDS) line.records.push(row.recordId);
    lines.set(name, line);
  }
  const { note, ...rest } = scan;
  return { ...rest, otherParents: [...lines.values()].sort((a, b) => b.count - a.count), note };
}

type RelativeNamedVerdict = "kept" | "absent" | "unknown";

/** The block for an answer cut short at `nextOffset`: its counts cover only
 *  the rows read before it, `verdicts` holding one per row read from `start`,
 *  so it reports the rows shown rather than every row the call kept. */
function relativeNamedCut(
  start: number,
  verdicts: readonly RelativeNamedVerdict[],
  nextOffset: number,
  stoppedBy: RelativeNamedStop,
  note: (counts: Omit<RelativeNamedScan, "note">) => string,
): RelativeNamedScan {
  const read = verdicts.slice(0, nextOffset - start);
  const counts = {
    scanned: read.length,
    kept: read.filter((v) => v === "kept").length,
    droppedAbsent: read.filter((v) => v === "absent").length,
    droppedUnknown: read.filter((v) => v === "unknown").length,
    nextOffset,
    poolExhausted: false,
    stoppedBy,
  };
  return { ...counts, note: note(counts) };
}

/** Whether a row names every relative the search named: `kept` when each is
 *  `present`, `absent` when any is provably not on the record, else `unknown`. */
function relativeNamedVerdict(
  row: RecordSearchResult | null,
  terms: readonly KinTerm[],
): RelativeNamedVerdict {
  if (row === null) return "unknown";
  const statuses = terms.map((t) => row.relativeTerms?.[t.prefix]?.status);
  if (statuses.includes("absent")) return "absent";
  return statuses.every((s) => s === "present") ? "kept" : "unknown";
}

/** `placeFields`: under a place expansion, the place fields to replace when
 *  the next page would be refused as too deep. */
function relativeNamedNote(
  stop: RelativeNamedStop,
  scan: Omit<RelativeNamedScan, "note">,
  placeFields?: readonly string[],
): string {
  const resume = `send the same search with offset ${scan.nextOffset} and relativeNamed`;
  const tally =
    `Read ${scan.scanned} rows of FamilySearch's pool and kept the ${scan.kept} that name every relative searched for ` +
    `(dropped ${scan.droppedAbsent} that name none, and ${scan.droppedUnknown} whose record could not show it). ` +
    "Spelling variants are kept, as in any search. totalMatches is the whole pool, not the rows kept.";
  switch (stop) {
    case "count":
      return `${tally} The page is full; for more, ${resume}.`;
    case "end":
      return `${tally} That is the end of the pool: no other record in it names every relative searched for.`;
    case "depthLimit":
      return `${tally} FamilySearch serves no row past offset ${PAGINATION_CAP}; narrow the search to read the rest.`;
    case "pageLimit":
      return `${tally} That is the most one call reads (${RELATIVE_NAMED_MAX_PAGES} pages); to read on, ${resume}.`;
    case "throttled":
      return (
        `${tally} Stopped: FamilySearch sent back rows it had already sent, which it does while this account ` +
        `is over its record-search limit. The rows past offset ${scan.nextOffset} are unread, NOT empty; ` +
        `in about a minute, ${resume}.`
      );
    case "budget":
      return (
        `${tally} Stopped: this account's record-search budget ran out. The rows past offset ` +
        `${scan.nextOffset} are unread, NOT empty; in about a minute, ${resume}.`
      );
    case "placeExpansion": {
      const head = `${tally} The place was searched under several names, so only this page's rows were filtered, with no further reading`;
      if (scan.poolExhausted) return `${head}. That is the end of the pool.`;
      if (placeFields === undefined) return `${head}; for the next page, ${resume}.`;
      return (
        `${head}. The next page is too deep to search every name of the place, so that call would be refused. ` +
        `To read the rest, send the search from offset 0 with relativeNamed and with recordCountry, and ` +
        `recordSubdivision for a state or province, in place of ${placeFields.join(" and ")}: ` +
        `that is searched under one name and reads up to ${RELATIVE_NAMED_MAX_PAGES} pages a call.`
      );
    }
  }
}

/**
 * Reads the pool from `offset` in pages of `UPSTREAM_PAGE_MAX` and keeps only
 * the rows that name every relative searched for, until `count` are kept, the
 * pool ends, or `RELATIVE_NAMED_MAX_PAGES` pages are read. FamilySearch cannot
 * do this itself: a relative's name is matched as "must not contradict", so a
 * record that names no such relative is kept, and `q.<field>.require=on`
 * changes nothing (`dev/probe-record-search-require-relative.ts`). The request
 * is the ordinary one, so fuzzy name matching is unchanged.
 *
 * A page that repeats rows already read, or comes back from another offset,
 * stops the scan as throttled (issue #5330), so no row is counted twice and no
 * row past the stop is reported as read.
 */
async function scanForNamedRelatives(
  input: RecordSearchInput,
  terms: readonly KinTerm[],
  principal: Principal,
): Promise<{ entries: FSSearchEntry[]; totalMatches: number; scan: RelativeNamedScan }> {
  const want = defaultCount(input);
  const kept: FSSearchEntry[] = [];
  const positions: number[] = [];
  const seen = new Set<string>();
  const start = input.offset ?? 0;
  let at = start;
  const verdicts: RelativeNamedVerdict[] = [];
  let scanned = 0;
  let droppedAbsent = 0;
  let droppedUnknown = 0;
  let totalMatches = 0;
  let poolExhausted = false;
  let stop: RelativeNamedStop = "pageLimit";

  pages: for (let page = 0; page < RELATIVE_NAMED_MAX_PAGES; page++) {
    const size = Math.min(UPSTREAM_PAGE_MAX, PAGINATION_CAP - at);
    if (size <= 0) {
      stop = "depthLimit";
      break;
    }
    let data: FSSearchResponse;
    try {
      data = await fetchSearchPage(buildSearchUrl({ ...input, offset: at, count: size }), principal);
    } catch (err) {
      // The first page fails the call as any search does; a later one returns
      // what was read, since those rows were paid for.
      if (page > 0 && isFsBudgetExhausted(err)) {
        stop = "budget";
        break;
      }
      // A page from another offset fails the first page, as any search does,
      // and ends the scan on a later one with what was read.
      if (page > 0 && err instanceof OffsetMovedError) {
        stop = "throttled";
        break;
      }
      throw err;
    }
    const rows = data.entries ?? [];
    if (rows.some((e) => e.id !== undefined && seen.has(e.id))) {
      stop = "throttled";
      break;
    }
    totalMatches = data.results ?? 0;
    for (let i = 0; i < rows.length; i++) {
      const entry = rows[i]!;
      if (entry.id !== undefined) seen.add(entry.id);
      scanned++;
      const verdict = relativeNamedVerdict(mapEntry(entry, terms), terms);
      verdicts.push(verdict);
      if (verdict === "kept") {
        kept.push(entry);
        positions.push(at + i);
      } else if (verdict === "absent") droppedAbsent++;
      else droppedUnknown++;
      if (kept.length === want) {
        at += i + 1;
        poolExhausted = i + 1 === rows.length && data.links?.next?.href == null;
        stop = "count";
        break pages;
      }
    }
    at += rows.length;
    if (data.links?.next?.href == null || rows.length < size) {
      poolExhausted = true;
      stop = "end";
      break;
    }
  }

  const counts = {
    scanned,
    kept: kept.length,
    droppedAbsent,
    droppedUnknown,
    nextOffset: at,
    poolExhausted,
    stoppedBy: stop,
  };
  const scan = { ...counts, note: relativeNamedNote(stop, counts) };
  // Cut short, the answer stops before its last kept row, so the pool is not
  // read to its end there and the stop's own advice no longer applies.
  const cutStop: RelativeNamedStop = stop === "end" || stop === "depthLimit" ? "count" : stop;
  relativeNamedResume.set(scan, {
    positions,
    terms,
    cut: (nextOffset) => relativeNamedCut(start, verdicts, nextOffset, cutStop, (c) => relativeNamedNote(cutStop, c)),
  });
  return { entries: kept, totalMatches, scan };
}

/**
 * A search that found nothing under a `recordCountry` FamilySearch's index does
 * not use: the index files records under FamilySearch's own name for a country,
 * and any other name matches nothing, so the 0 says nothing about the records.
 * When the country goes by another name there ("Czech Republic" is "Czechia"),
 * the search runs again under that name; `countryName` says so either way.
 * A 0 under a `recordSubdivision` then goes to `retrySubdivision`.
 */
export async function recordSearchTool(
  input: RecordSearchInput,
  principal: Principal,
  opts: RecordSearchOptions = {},
): Promise<RecordSearchToolResponse> {
  if (input.summary === true) {
    throw new Error("record_search's summary is answered by recordSearchSummaryTool.");
  }
  // Started before the record search and awaited after it, so a death search
  // waits for the slower of the two, not both in turn.
  const treeLookup = treePersonsFor(input, principal);
  const answer = await withIndexNameRetries(
    input,
    principal,
    (searched) => searchOnce(searched, principal, opts),
    (answer, key, note) => withKeyBeforeResults(answer, key, note as never),
    false,
  );
  const block = await treeLookup;
  return fitRecordSearchAnswer(block ? withKeyBeforeResults(answer, "treePersons", block) : answer);
}

/**
 * The `treePersons` block when the search is for a named person's death or
 * burial and the tree holds anyone for it (`utils/tree-persons.ts`), else
 * undefined. The tree search is one `person_search` call; when it fails, there
 * is no block. Never past a starting-tree fixture: live Family Tree still holds
 * the answer the fixture hides. Never rejects, so it may run unawaited while the
 * record search does.
 */
async function treePersonsFor(
  input: RecordSearchInput,
  principal: Principal,
): Promise<ReturnType<typeof treePersonsBlock>> {
  try {
    const treeInput = treePersonsSearchInput(input as unknown as Record<string, unknown>);
    if (!treeInput) return undefined;
    if (await loadTreeFixture(principal)) return undefined;
    return treePersonsBlock(await personSearchTool(treeInput, principal));
  } catch {
    return undefined;
  }
}

/**
 * `answer` cut to the first rows that keep it at or under `budget` characters,
 * as the server serializes it (`JSON.stringify`, compact). A larger answer
 * reaches Claude as a short preview, with none of its rows (a 100-row page,
 * measured 2026-12-14: 56,443 characters). The rows left out are the end of the page,
 * so `resultsCut.nextOffset` asks for them; `hasMore` is then true. At least
 * one row is kept, so paging by `nextOffset` always moves on, and a page of
 * one row is left as it is.
 */
export function fitRecordSearchAnswer(
  answer: RecordSearchToolResponse,
  budget: number = TOOL_RESULT_CHAR_BUDGET,
): RecordSearchToolResponse {
  const rows = answer.results;
  if (rows.length <= 1 || JSON.stringify(answer).length <= budget) return answer;
  const cutTo = (kept: number): RecordSearchToolResponse => {
    const shown = rows.slice(0, kept);
    const used = new Set(shown.map((r) => r.collectionId));
    const collections = answer.collections
      ? Object.fromEntries(Object.entries(answer.collections).filter(([id]) => used.has(id)))
      : undefined;
    // A `relativeNamed` page's rows are spread over the pool: resume just past
    // the last one shown, and say so in its own block too.
    const scan = answer.relativeNamed;
    const resume = scan ? relativeNamedResume.get(scan) : undefined;
    const nextOffset = resume ? resume.positions[kept - 1]! + 1 : answer.offset + kept;
    const note: ResultsCutNote = {
      shown: kept,
      of: rows.length,
      nextOffset,
      note:
        `Only the first ${kept} of this page's ${rows.length} rows fit in one answer. ` +
        `Send the same search with offset ${nextOffset}${scan ? " and relativeNamed" : ""} for the rest, or a smaller count.`,
    };
    const cut = withKeyBeforeResults(
      {
        ...answer,
        returned: kept,
        hasMore: true,
        ...(scan && resume
          ? { relativeNamed: withOtherParents(resume.cut(nextOffset), shown, resume.terms) }
          : {}),
        results: shown,
      },
      "resultsCut",
      note,
    );
    if (collections) cut.collections = collections;
    return cut;
  };
  // Compact JSON serializes each row on its own, so dropping a row shortens the
  // answer by that row's length and its comma: drop from the end by that count,
  // then check the whole, since the note and the collections change too.
  const lengths = rows.map((r) => JSON.stringify(r).length + 1);
  let kept = rows.length;
  let over = JSON.stringify(cutTo(kept)).length - budget;
  while (over > 0 && kept > 1) {
    while (over > 0 && kept > 1) over -= lengths[--kept]!;
    over = JSON.stringify(cutTo(kept)).length - budget;
  }
  return cutTo(kept);
}

/** What the retries under the index's own names read and annotate: a search's
 *  answer or a survey's. */
interface IndexNameAnswer {
  totalMatches: number;
  countryName?: CountryNameNote;
  subdivisionName?: SubdivisionNameNote;
}

type AddIndexNameNote<T> = (
  answer: T,
  key: "countryName" | "subdivisionName",
  note: CountryNameNote | SubdivisionNameNote,
) => T;

/**
 * `once(input)`, and on a 0 the retries under the names FamilySearch's index
 * uses: the country rename (`countryNameRetry`), then `retrySubdivision`.
 * Shared by the search and the survey; `addNote` places a note where that
 * answer keeps its notes, and `countOnlyChecks` makes the subdivision checks
 * count-only, so a survey stays free.
 */
async function withIndexNameRetries<T extends IndexNameAnswer>(
  input: RecordSearchInput,
  principal: Principal,
  once: (input: RecordSearchInput) => Promise<T>,
  addNote: AddIndexNameNote<T>,
  countOnlyChecks: boolean,
): Promise<T> {
  const started = monotonicNow();
  const answer = await once(input);
  const country = await countryNameRetry(input, answer.totalMatches);
  const retry = (searched: RecordSearchInput, found: T) =>
    retrySubdivision(searched, found, principal, once, addNote, countOnlyChecks, started);
  if (country === null) return retry(input, answer);
  if (country.searchAs === undefined) return addNote(answer, "countryName", country.note);
  const searched = { ...input, recordCountry: country.searchAs };
  return retry(searched, addNote(await once(searched), "countryName", country.note));
}

/** No subdivision check, and no rerun under another name, starts this long
 *  after the call began, so the call stays inside Cowork's 60 s abort. */
const SUBDIVISION_DEADLINE_MS = 15_000;
/** One subdivision check's timeout. */
const SUBDIVISION_CHECK_TIMEOUT_MS = 8_000;

/**
 * A search that found nothing under a `recordSubdivision` FamilySearch's index
 * has no records at all under. The index files a subdivision's records under its
 * own subdivision names, which need not be the place list's: any other name
 * matches nothing, so the 0 says nothing about the records. When the country
 * and subdivision alone find nothing, the country's places whose names begin
 * with the subdivision's are checked the same way, and the whole search runs
 * again under the first that has records; `subdivisionName` says so, or that
 * the 0 says nothing. A subdivision with records, a failed check of it, or a
 * spent budget before that check adds nothing. A `countryName` note on
 * `answer` is kept.
 */
async function retrySubdivision<T extends IndexNameAnswer>(
  input: RecordSearchInput,
  answer: T,
  principal: Principal,
  once: (input: RecordSearchInput) => Promise<T>,
  addNote: AddIndexNameNote<T>,
  countOnlyChecks: boolean,
  started: number,
): Promise<T> {
  const country = input.recordCountry;
  const asked = input.recordSubdivision;
  if (answer.totalMatches !== 0 || !country || !asked) return answer;
  const inTime = () => monotonicNow() - started < SUBDIVISION_DEADLINE_MS;
  if (!inTime()) return answer;
  try {
    if ((await subdivisionHasRecords(country, asked, principal, countOnlyChecks)) !== false) return answer;
  } catch (err) {
    if (isFsBudgetExhausted(err)) return answer;
    throw err;
  }
  const noRecords = `FamilySearch's index has no records at all under the subdivision "${asked}" in ${country}`;
  const saysNothing = (more: string) =>
    addNote(answer, "subdivisionName", {
      asked,
      note: `${noRecords}, so this 0 says nothing about the records. ${more}`,
    });
  const dropIt = "Search again without recordSubdivision, and narrow with a place field instead.";
  if (!inTime()) return saysNothing(dropIt);
  let found: string | undefined;
  try {
    for (const name of (await familySearchSubdivisionNames(asked, country)) ?? []) {
      if (!inTime()) return saysNothing(dropIt);
      if ((await subdivisionHasRecords(country, name, principal, countOnlyChecks)) === true) {
        found = name;
        break;
      }
    }
  } catch (err) {
    if (isFsBudgetExhausted(err)) return saysNothing(dropIt);
    throw err;
  }
  if (found === undefined) return saysNothing(dropIt);
  const tryFound = `It has records under "${found}"; search again with recordSubdivision "${found}".`;
  if (!inTime()) return saysNothing(tryFound);
  let retried: T;
  try {
    retried = await once({ ...input, recordSubdivision: found });
  } catch (err) {
    if (isFsBudgetExhausted(err)) return saysNothing(tryFound);
    throw err;
  }
  if (answer.countryName) retried = addNote(retried, "countryName", answer.countryName);
  return addNote(retried, "subdivisionName", {
    asked,
    searchedAs: found,
    note:
      `${noRecords}, and it has records under "${found}", a place directly under ${country} ` +
      `whose name begins with "${asked}", so this is the search under "${found}". Read each ` +
      `record's own place, which may say only "${asked}" for a record the index files under ` +
      `"${found}": the index's subdivision need not match it.`,
  });
}

/** Folded `country|subdivision` pairs the index was found to have records
 *  under. A fact about the index, so kept for the life of the process; a pair
 *  found to have none is asked again. */
const subdivisionsWithRecords = new Set<string>();

export function __clearSubdivisionChecksForTests(): void {
  subdivisionsWithRecords.clear();
}

/** Whether the index has any record under `subdivision` of `country`: one
 *  request for the pair alone, none when it was found to have records before.
 *  `countOnly` sends it as a survey, which costs nothing against the limit.
 *  Null when it failed; a spent FamilySearch budget and a rejected session are
 *  rethrown. */
async function subdivisionHasRecords(
  country: string,
  subdivision: string,
  principal: Principal,
  countOnly = false,
): Promise<boolean | null> {
  const key = `${foldPlaceName(country)}|${foldPlaceName(subdivision)}`;
  if (subdivisionsWithRecords.has(key)) return true;
  try {
    const url = buildSearchUrl(
      countOnly
        ? { recordCountry: country, recordSubdivision: subdivision, summary: true }
        : { recordCountry: country, recordSubdivision: subdivision, count: 1 },
    );
    const page = await fetchSearchPage(url, principal, SUBDIVISION_CHECK_TIMEOUT_MS);
    const has = (page.results ?? 0) > 0;
    if (has) subdivisionsWithRecords.add(key);
    return has;
  } catch (err) {
    if (isFsBudgetExhausted(err) || err instanceof SearchSessionRejected) throw err;
    return null;
  }
}

/** When a search under `recordCountry` found nothing: the name to search it
 *  under instead, if the country goes by another name in FamilySearch's index,
 *  and the `countryName` note either way. Null when there is nothing to say. */
async function countryNameRetry(
  input: RecordSearchInput,
  totalMatches: number,
): Promise<{ searchAs?: string; note: CountryNameNote } | null> {
  if (totalMatches !== 0 || !input.recordCountry) return null;
  const country = await familySearchCountryName(input.recordCountry);
  if (country?.kind === "renamed") {
    return {
      searchAs: country.name,
      note: {
        asked: input.recordCountry,
        searchedAs: country.name,
        note:
          `FamilySearch's index files this country's records under "${country.name}", ` +
          `and "${input.recordCountry}" matched none, so this is the search under ` +
          `"${country.name}". Send recordCountry "${country.name}" from now on.`,
      },
    };
  }
  if (country?.kind === "unknown") {
    return {
      note: {
        asked: input.recordCountry,
        note:
          `No place in FamilySearch's place list goes by "${input.recordCountry}", ` +
          "and recordCountry matches only FamilySearch's own country names, so this 0 " +
          "says nothing about the records. Look the country up with place_search and " +
          "send its own name, the first part of its standardPlace.",
      },
    };
  }
  return null;
}

/** The input as it is sent: the exact flags `exactFlagsLeftOff` drops, `sex`
 *  normalized, and the alternate name paired. */
function normalizeSearchInput(input: RecordSearchInput): RecordSearchInput {
  const normalizedInput: RecordSearchInput = { ...input };
  // A parent's exact given name drops the child whose record adds a middle name
  // or initial, and an exact surname the child whose record spells it another
  // way; `exactRelativeName` says which were left off.
  for (const flag of exactFlagsLeftOff(input as unknown as Record<string, unknown>)) {
    delete normalizedInput[flag as keyof RecordSearchInput];
  }
  if (normalizedInput.sex) {
    normalizedInput.sex = normalizeSex(normalizedInput.sex) ?? normalizedInput.sex;
  }
  return applyAltNameAutoPair(normalizedInput);
}

const SURVEY_EXPANSION_NOTE =
  "The place was surveyed under every name FamilySearch has for it, because an index finds a record only under the name it standardized the place to. Each name's counts are listed apart and not added up, since one record can match more than one name; totalMatches is the largest single name's total.";
const SURVEY_EXPANSION_PARENT_NOTE =
  " The survey marked parentJurisdiction ran on the place's parent jurisdiction, so its counts cover all of that parent, not only the typed place.";

const INT_TO_RECORD_TYPE: ReadonlyMap<string, string> = new Map(
  Object.entries(RECORD_TYPE_TO_INT).map(([name, n]) => [String(n), name]),
);

/** The buckets of the facet group whose `params` holds `facet`. */
function facetBuckets(data: FSSearchResponse, facet: string): FSSearchFacet[] {
  const group = (data.facets ?? []).find((g) => (g.params ?? "").split("&").includes(facet));
  return group?.facets ?? [];
}

/** A survey's counts from a count-only answer, largest first. A collection
 *  bucket's `displayName` is the collection's title; a record type's is
 *  FamilySearch's number for it, named here as `recordType` names it. */
export function shapeSurvey(
  data: FSSearchResponse,
): { totalMatches: number; collections: SurveyCollection[]; recordTypes: SurveyRecordType[] } {
  const totalMatches = data.results ?? 0;
  if (totalMatches > 0 && !Array.isArray(data.facets)) {
    throw new Error(
      "FamilySearch answered the survey with a total but without its counts per collection " +
        "and record type. This is a transient failure: try again, or search without summary."
    );
  }
  const filterValue = (bucket: FSSearchFacet, key: string): string | null =>
    new URLSearchParams(bucket.params ?? "").get(key);
  const largestFirst = (a: { count: number }, b: { count: number }): number => b.count - a.count;
  const collections = facetBuckets(data, "c.collectionId=on")
    .flatMap((b): SurveyCollection[] => {
      const id = filterValue(b, "f.collectionId");
      return id && typeof b.count === "number" ? [{ collectionId: id, title: b.displayName ?? "", count: b.count }] : [];
    })
    .sort(largestFirst);
  const recordTypes = facetBuckets(data, "c.recordType=on")
    .flatMap((b): SurveyRecordType[] => {
      const n = filterValue(b, "f.recordType");
      return n !== null && typeof b.count === "number"
        ? [{ recordType: INT_TO_RECORD_TYPE.get(n) ?? n, count: b.count }]
        : [];
    })
    .sort(largestFirst);
  return { totalMatches, collections, recordTypes };
}

/** `record_search` as the server calls it: a survey for `summary: true`, a
 *  search otherwise. */
export async function recordSearchAnswer(
  input: RecordSearchInput,
  principal: Principal,
): Promise<RecordSearchToolResponse | RecordSearchSummaryResponse> {
  return input.summary === true ? recordSearchSummaryTool(input, principal) : recordSearchTool(input, principal);
}

/**
 * `record_search` with `summary: true`: the total and the counts per collection
 * and record type, with no rows. A count-only search is outside FamilySearch's
 * per-user record-search limit (probe section M), and `recordSearchCost` charges
 * it 0. A place that expands is surveyed under each name apart, never summed.
 */
export async function recordSearchSummaryTool(
  input: RecordSearchInput,
  principal: Principal,
  opts: RecordSearchOptions = {},
): Promise<RecordSearchSummaryResponse> {
  return fitSurvey(
    await withIndexNameRetries(
      input,
      principal,
      (searched) => surveyOnce(searched, principal, opts),
      withSurveyNote,
      true,
    ),
  );
}

/** `answer` with `note` under `key`, the notes kept together after
 *  `totalMatches`, `countryName` first. */
function withSurveyNote(
  answer: RecordSearchSummaryResponse,
  key: "countryName" | "subdivisionName",
  note: CountryNameNote | SubdivisionNameNote,
): RecordSearchSummaryResponse {
  const { query, totalMatches, countryName, subdivisionName, ...rest } = { ...answer, [key]: note };
  return {
    query,
    totalMatches,
    ...(countryName ? { countryName } : {}),
    ...(subdivisionName ? { subdivisionName } : {}),
    ...rest,
  };
}

const SURVEY_OMITTED_NOTE =
  "Only the largest collections fit in one answer; collectionsOmitted counts the collections left out and the records they hold. Narrow the survey (recordCountry, a place, a year range) to list them.";

/**
 * `answer` kept at or under `budget` characters, as the server serializes it,
 * by leaving out the smallest collections, always from the survey listing the
 * most. A broad survey lists thousands (a common surname with no country,
 * 2026-12-14: 2,727 collections). What each survey left out is counted in its
 * `collectionsOmitted`, and `note` says how to list it.
 */
export function fitSurvey(
  answer: RecordSearchSummaryResponse,
  budget: number = TOOL_RESULT_CHAR_BUDGET,
): RecordSearchSummaryResponse {
  if (JSON.stringify(answer).length <= budget) return answer;
  const surveys: Array<{ collections?: SurveyCollection[] }> = answer.placeExpansion
    ? answer.placeExpansion.searches
    : [answer];
  const kept = surveys.map((s) => [...(s.collections ?? [])]);
  const omitted: SurveyCollection[][] = surveys.map(() => []);
  const build = (): RecordSearchSummaryResponse => {
    const withOmitted = <T extends { collections?: SurveyCollection[] }>(s: T, i: number): T => {
      if (omitted[i]!.length === 0) return s;
      const left: SurveyCollectionsOmitted = {
        collections: omitted[i]!.length,
        records: omitted[i]!.reduce((n, c) => n + c.count, 0),
      };
      const { collections: _all, ...rest } = s;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) {
        out[k] = v;
        if (k === "totalMatches") Object.assign(out, { collections: kept[i], collectionsOmitted: left });
      }
      return out as T;
    };
    const top = answer.placeExpansion
      ? { ...answer, placeExpansion: { ...answer.placeExpansion, searches: answer.placeExpansion.searches.map(withOmitted) } }
      : withOmitted(answer, 0);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(top)) {
      out[k] = v;
      if (k === "totalMatches") out.note = SURVEY_OMITTED_NOTE;
    }
    return out as unknown as RecordSearchSummaryResponse;
  };
  // Dropping one collection shortens the answer by about its own length: drop
  // by that, from the longest list, then measure the whole again.
  const length = (c: SurveyCollection): number => JSON.stringify(c).length + 1;
  let over = JSON.stringify(build()).length - budget;
  while (over > 0 && kept.some((k) => k.length > 0)) {
    while (over > 0 && kept.some((k) => k.length > 0)) {
      const i = kept.reduce((best, k, j) => (k.length > kept[best]!.length ? j : best), 0);
      const dropped = kept[i]!.pop()!;
      omitted[i]!.unshift(dropped);
      over -= length(dropped);
    }
    over = JSON.stringify(build()).length - budget;
  }
  return build();
}

async function surveyOnce(
  input: RecordSearchInput,
  principal: Principal,
  opts: RecordSearchOptions,
): Promise<RecordSearchSummaryResponse> {
  validateInput({ ...input, summary: true });
  const paired = { ...normalizeSearchInput(input), summary: true };
  const query = echoQuery(input);
  const plan = opts.expandPlaces === false ? null : await planPlaceSearches(paired);
  if (plan === null) {
    return { query, ...shapeSurvey(await fetchSearchPage(buildSearchUrl(paired), principal)) };
  }
  // One request a name, each costing 0; the cap on names still holds.
  if (plan.combos.length > MAX_EXPANSION_REQUESTS) {
    throw new Error(`The place has more than ${MAX_EXPANSION_REQUESTS} names to survey.`);
  }
  const started = Date.now();
  let failed = false;
  const searches = await mapWithConcurrency(
    plan.combos,
    EXPANSION_CONCURRENCY,
    async (places, index): Promise<SurveyExpansionSearch> => {
      const parent = isParentSearch(places, plan.parents) ? { parentJurisdiction: true as const } : {};
      const notRun = (error: string): SurveyExpansionSearch =>
        ({ places, totalMatches: 0, collections: [], recordTypes: [], ...parent, error });
      if (failed) return notRun("not searched: the call failed");
      let timeoutMs = SEARCH_TIMEOUT_MS;
      if (index > 0) {
        const left = started + EXPANSION_DEADLINE_MS - Date.now();
        if (left < MIN_REQUEST_MS) return notRun("not searched: the time limit for this call ran out");
        timeoutMs = Math.min(SEARCH_TIMEOUT_MS, left);
      }
      try {
        const data = await fetchSearchPage(buildSearchUrl({ ...paired, ...places }), principal, timeoutMs);
        return { places, ...shapeSurvey(data), ...parent };
      } catch (err) {
        // As in a search: the typed name's failure, the budget's refusal or a
        // rejected session fails the call; a further name's is reported.
        if (index === 0 || isFsBudgetExhausted(err) || err instanceof SearchSessionRejected) {
          failed = true;
          throw err;
        }
        return notRun(err instanceof Error ? err.message : String(err));
      }
    },
  );
  const totalMatches = Math.max(0, ...searches.map((s) => s.totalMatches));
  const unsearched = searches.filter((s) => s.error !== undefined);
  if (totalMatches === 0 && unsearched.length > 0) {
    throw new Error(
      "FamilySearch record search did not complete for every name of the place " +
        `(${unsearched.map((s) => Object.values(s.places).join(" / ")).join("; ")}: ` +
        `${unsearched[0]!.error}). The names that were surveyed found nothing. ` +
        "This is a transient failure, NOT an empty result — coverage is unknown.",
    );
  }
  return {
    query,
    totalMatches,
    placeExpansion: {
      searches,
      ...(plan.truncated ? { truncated: true as const } : {}),
      note: searches.some((s) => s.parentJurisdiction)
        ? SURVEY_EXPANSION_NOTE + SURVEY_EXPANSION_PARENT_NOTE
        : SURVEY_EXPANSION_NOTE,
    },
  };
}

async function searchOnce(
  input: RecordSearchInput,
  principal: Principal,
  opts: RecordSearchOptions,
): Promise<RecordSearchToolResponse> {
  validateInput(input);

  const paired = normalizeSearchInput(input);

  const count = defaultCount(paired);
  const offset = paired.offset ?? 0;

  // Issue #4067: search every name the typed place has had and merge them.
  // `count` and `offset` then page the one merged list, never the searches.
  const plan = opts.expandPlaces === false ? null : await planPlaceSearches(paired);
  const depth = offset + count;
  const requestsPerSearch = Math.ceil(depth / UPSTREAM_PAGE_MAX);
  // Refused, not narrowed to the typed place: switching orderings mid-paging
  // would silently skip every record between the two.
  if (plan !== null && plan.combos.length * requestsPerSearch > MAX_EXPANSION_REQUESTS) {
    const tooDeep =
      `This page is too deep to search every name of the place: ${plan.combos.length} names, ` +
      `each read from the start to offset + count = ${depth}, would take more than ` +
      `${MAX_EXPANSION_REQUESTS} requests.`;
    // A search confined to one year (a census year) cannot be narrowed by year.
    const oneYear = EVENT_GROUPS.some((g) => {
      const from = paired[`${g.prefix}YearFrom` as keyof RecordSearchInput];
      return from !== undefined && from === paired[`${g.prefix}YearTo` as keyof RecordSearchInput];
    });
    if (oneYear) throw new Error(tooDeep);
    throw new Error(
      `${tooDeep} Narrow the query (a surname, a year range, a collectionId) so the records fit ` +
        "in fewer pages, rather than paging deeper.",
    );
  }

  // An expansion that will not fit the user's record-search budget is refused
  // here, once, before it sends anything: refused partway, it would have spent
  // the requests it sent and return nothing. This only looks; each request
  // still takes its own slot (and may wait for it) when it is sent. A deep page
  // never occurs here (an expansion has at least two searches, so each reads at
  // most MAX_EXPANSION_REQUESTS / 2 pages and never reaches offset 1000),
  // so every request costs 1.
  if (plan !== null) {
    const cost = plan.combos.length * requestsPerSearch;
    const now = monotonicNow();
    const freeAt = recordSearchSlotsFreeAt(budgetKey(principal), cost);
    if (freeAt - now > DEFAULT_RETRY_BUDGET_MS) throw recordSearchBudgetRefusal(freeAt - now);
  }

  let entries: FSSearchEntry[];
  let totalMatches: number;
  let responseOffset: number;
  let hasMore: boolean;
  let placeExpansion: RecordSearchToolResponse["placeExpansion"];
  let expandedPool = false;
  let searchesHaveMore = false;
  let relativeScan: RelativeNamedScan | undefined;
  // Not point-free: `.map(mapEntry)` would pass the array index as `terms`.
  const kinTerms = suppliedKinTerms(input);
  if (plan === null && paired.relativeNamed === true) {
    const scanned = await scanForNamedRelatives(paired, kinTerms, principal);
    entries = scanned.entries;
    totalMatches = scanned.totalMatches;
    responseOffset = offset;
    hasMore = !scanned.scan.poolExhausted;
    relativeScan = scanned.scan;
  } else if (plan === null) {
    const data = await fetchSearchPage(buildSearchUrl(paired), principal);
    entries = data.entries ?? [];
    totalMatches = data.results ?? 0;
    responseOffset = data.index ?? input.offset ?? 0;
    hasMore = data.links?.next?.href != null;
  } else {
    const started = Date.now();
    let failed = false;
    const notRun = (places: PlaceCombo, error: string): ExpandedSearch =>
      ({ places, entries: [], totalMatches: 0, more: false, error });
    const settled = await mapWithConcurrency(
      plan.combos,
      EXPANSION_CONCURRENCY,
      async (places, index): Promise<ExpandedSearch> => {
        // Once the call has failed nothing will read the rest; past the deadline
        // a further name is not worth Cowork's 60s abort.
        if (failed) return notRun(places, "not searched: the call failed");
        if (index > 0 && Date.now() - started > EXPANSION_DEADLINE_MS) {
          return notRun(places, "not searched: the time limit for this call ran out");
        }
        try {
          return await readExpandedSearch(
            paired, places, depth, principal,
            index === 0 ? undefined : started + EXPANSION_DEADLINE_MS,
          );
        } catch (err) {
          // The typed search (index 0) fails the call exactly as today; a further
          // name's failure is reported and the merge goes on, unless it is the
          // shared FS budget refusing or the session rejected, which must reach
          // the agent as themselves.
          if (index === 0 || isFsBudgetExhausted(err) || err instanceof SearchSessionRejected) {
            failed = true;
            throw err;
          }
          return notRun(places, err instanceof Error ? err.message : String(err));
        }
      },
    );
    entries = interleaveEntries(settled);
    totalMatches = Math.max(0, ...settled.map((s) => s.totalMatches));
    // A name that was not searched could hold the record: no total of 0 may
    // stand for "found nothing" then, or the log would take a false negative.
    const unsearched = settled.filter((s) => s.error !== undefined);
    if (totalMatches === 0 && unsearched.length > 0) {
      throw new Error(
        "FamilySearch record search did not complete for every name of the place " +
          `(${unsearched.map((s) => Object.values(s.places).join(" / ")).join("; ")}: ` +
          `${unsearched[0]!.error}). The names that were searched found nothing. ` +
          "This is a transient failure, NOT an empty result — coverage is unknown.",
      );
    }
    responseOffset = offset;
    searchesHaveMore = settled.some((s) => s.more);
    hasMore = searchesHaveMore;
    expandedPool = true;
    const searches = settled.map((s) => ({
      places: s.places,
      totalMatches: s.totalMatches,
      returned: s.entries.length,
      ...(isParentSearch(s.places, plan.parents) ? { parentJurisdiction: true as const } : {}),
      ...(s.error !== undefined ? { error: s.error } : {}),
    }));
    placeExpansion = {
      searches,
      mergedCount: entries.length,
      ...(plan.truncated ? { truncated: true } : {}),
      note: searches.some((s) => s.parentJurisdiction) ? PLACE_EXPANSION_NOTE + PLACE_EXPANSION_PARENT_NOTE : PLACE_EXPANSION_NOTE,
    };
  }
  const results = entries
    .map((entry) => mapEntry(entry, kinTerms))
    .filter((r): r is RecordSearchResult => r !== null);
  // Under an expansion, the merged rows past the page decide `hasMore` (after
  // mapping, which can drop rows).
  if (expandedPool) hasMore = searchesHaveMore || results.length > depth;

  // Standardize places across the whole response in one pass (dedup spans all
  // entries; the resolver caches identical strings). Best-effort — never throws.
  // Under an expansion only the page is shown, and the standardizer resolves a
  // capped number of distinct places, so it must not spend them on merged rows
  // nobody sees.
  let shownRows = expandedPool ? results.slice(offset, offset + count) : results;
  // Under an expansion `relativeNamed` filters this page's rows only: reading
  // further would multiply requests past MAX_EXPANSION_REQUESTS.
  if (expandedPool && paired.relativeNamed === true) {
    const verdicts = shownRows.map((row) => relativeNamedVerdict(row, kinTerms));
    const positions = verdicts.flatMap((v, i) => (v === "kept" ? [offset + i] : []));
    const counts = {
      scanned: shownRows.length,
      kept: verdicts.filter((v) => v === "kept").length,
      droppedAbsent: verdicts.filter((v) => v === "absent").length,
      droppedUnknown: verdicts.filter((v) => v === "unknown").length,
      nextOffset: offset + shownRows.length,
      poolExhausted: !hasMore && results.length <= offset + count,
      stoppedBy: "placeExpansion" as const,
    };
    // The next page's call is refused when its depth needs more requests than
    // an expansion may make; the note then says how to read on instead.
    const refusedAt = (next: number) =>
      plan!.combos.length * Math.ceil((next + count) / UPSTREAM_PAGE_MAX) > MAX_EXPANSION_REQUESTS
        ? PLACE_FIELDS.filter((f) => paired[f])
        : undefined;
    relativeScan = { ...counts, note: relativeNamedNote("placeExpansion", counts, refusedAt(counts.nextOffset)) };
    relativeNamedResume.set(relativeScan, {
      positions,
      terms: kinTerms,
      cut: (nextOffset) =>
        relativeNamedCut(offset, verdicts, nextOffset, "placeExpansion", (c) =>
          relativeNamedNote("placeExpansion", c, refusedAt(nextOffset)),
        ),
    });
    shownRows = shownRows.filter((_, i) => verdicts[i] === "kept");
  }
  await standardizePlaces(
    shownRows.flatMap((r) => (r.gedcomx ? collectFacts(r.gedcomx) : [])),
  );

  const out: RecordSearchToolResponse = {
    query: echoQuery(input),
    totalMatches,
    paginationCappedAt: PAGINATION_CAP,
    returned: relativeScan !== undefined
      ? shownRows.length
      : expandedPool ? Math.min(count, Math.max(0, results.length - offset)) : results.length,
    offset: responseOffset,
    hasMore,
    ...(placeExpansion !== undefined ? { placeExpansion } : {}),
    results: shownRows,
  };

  // Slim every answer so a broad search can't overflow the model's context: a
  // 100-result page is over Claude Code's ~50k cutoff with `gedcomx` (issue
  // #4386). What is dropped and why is documented on `compactStagedRecordSearch`.
  compactStagedRecordSearch(out);

  // `surnameVariantHints` stays the last key ahead of `results`, which a size
  // bound drops first.
  const surnameHints = surnameVariantHints(input, out);
  let answer = out;
  const advice = searchAdvice(input as unknown as Record<string, unknown>, out);
  for (const key of SEARCH_ADVICE_KEYS) {
    if (advice[key]) answer = withKeyBeforeResults(answer, key, advice[key]);
  }
  if (surnameHints) answer = withKeyBeforeResults(answer, "surnameVariantHints", surnameHints);
  if (relativeScan !== undefined) {
    const resume = relativeNamedResume.get(relativeScan)!;
    const block = withOtherParents(relativeScan, answer.results, kinTerms);
    relativeNamedResume.set(block, resume);
    answer = withKeyBeforeResults(answer, "relativeNamed", block);
  }
  return answer;
}

/** `out` with `key` inserted immediately before `results`, every other key in
 *  its original order. */
function withKeyBeforeResults<K extends keyof RecordSearchToolResponse>(
  out: RecordSearchToolResponse,
  key: K,
  value: RecordSearchToolResponse[K],
): RecordSearchToolResponse {
  const reordered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(out)) {
    if (k === "results") reordered[key] = value;
    reordered[k] = v;
  }
  return reordered as unknown as RecordSearchToolResponse;
}

export const recordSearchToolSchema = {
  name: "record_search",
  description:
    "Search FamilySearch's historical record index for a specific person. " +
    "Requires at least one anchor: surname, recordCountry or batchNumber. Other fields " +
    "narrow ranking. Returns ranked person matches with key facts, " +
    "persistent URLs, source-record details, and Family-Tree-person match " +
    "suggestions. A result whose `role` is not Principal also gives the record's " +
    "`principalName`, `principalBirthDate`, `principalBirthPlace` and the persona's " +
    "`spouseName` when the record names them, and a Principal result holding none of " +
    "the record's main event gives the first three for its child who holds it: " +
    "use them to screen whose record it is without opening it. " +
    "Requires authentication — call the login tool first if " +
    "not logged in. " +
    "EXACT-MATCH TOGGLES: without an `*Exact` flag a name field also matches " +
    "fuzzy spellings, and it keeps records where that field is EMPTY — for " +
    "`givenName` and for a father's, mother's, parent's or spouse's name " +
    "(`other` not measured), but NOT for `surname`, where an unqualified " +
    "value drops surname-empty records outright. Setting a flag " +
    "excludes what its own field admits, so it only ever narrows and can drop " +
    "the target. Years and places differ — see `birthYearExact` and " +
    "`birthPlaceExact`. " +
    "EVENT FAMILIES: a `birth*` parameter matches birth, christening, baptism " +
    "and naming; `death*` matches death, burial and cremation; `marriage*` " +
    "matches marriage, engagement, licence and banns; `residence*` matches " +
    "census, directory, tax and land residence; `any*` matches every event " +
    "type. A typed date+place pair must match the SAME event. " +
    "DATES: only the YEAR is matched, and this tool takes years only — every " +
    "`*YearFrom` must be sent with its `*YearTo`, and a range is INCLUSIVE on " +
    "both ends. An unqualified range also matches by ESTIMATE OVERLAP: a record " +
    "carrying no date of its own gets an estimated range from the dated people " +
    "on it, and comes back whenever that overlaps yours. To exclude those, send " +
    "the range AND the matching `*YearExact` — it is a boolean that narrows a " +
    "range to indexed dates inside it, not a year of its own, so to pin a single " +
    "year send `*YearFrom` = `*YearTo` together with `*YearExact: true`. " +
    "With `softDates: true` no year range filters; it only ranks. " +
    "PLACES: pass the full hierarchical standardized string when you have one " +
    "(`'Lehi, Utah County, Utah, United States'`); a non-standardized string " +
    "falls back to brittle string matching. Unqualified, a place field also " +
    "matches places ABOVE the one given, and measurably far wider than the " +
    "nominal three jurisdiction levels: a county scope barely discriminates at " +
    "all, and the WRONG county returned a total within about a tenth of a " +
    "percent of the right one. Whether an `*Exact` " +
    "place still descends to CHILD localities is NOT established.",
  // The `*Exact` descriptions below state only what is specific to each
  // parameter; the rule they share lives in the tool-level description above and
  // is deliberately not repeated per parameter. They cover the effect on the
  // result SET and on ranking — `.exact` removes records and reorders the ones it
  // keeps — rather than restating the mechanism. Measured live against
  // /service/search/hr/v2/personas 2026-08-04 (issue #1093), re-done over
  // COMPLETE result sets on 2026-08-10/11: `.exact` REMOVES records and
  // REORDERS the ones it keeps. On the two enumerable `surname` marriage pools
  // (Brazil/Bochenek 521 -> 81, England/Pocklington 469 -> 423) the exact set
  // held 0 records absent from the fuzzy set, so it is a strict SUBSET and
  // cannot surface a record a fuzzy search buried — but 54 shared records moved
  // in the second pool, the largest by 34 positions, and 6 of those crossed
  // rows carrying a different relevance score, against a same-query noise floor
  // of 0. Count inflation is a separate totals-only argument: Zsigmondy
  // (108,848 -> 634, 172x), Mingazzini (40,908 -> 1,796, 23x), Geach
  // (roughly 18.5 million -> about 23,200, 799x). No displacement diff was run for places; what
  // was measured there is one target's rank — a county-scoped marriage search
  // measured about 35,500 fuzzy vs 2 exact with the target ranked first in both, and
  // the WRONG county returned the same total as the right one to within 0.1%
  // (about 35,500 each). `surnameExact` is additionally harmful: on a
  // record indexed `Neill`, surname `Neal` + surnameExact returns 0 where fuzzy
  // returns the record. A relative anchor NARROWS: holding a query constant,
  // adding `fatherGivenName` moved 948 -> 886. The 947 -> 1,478 "widening" in
  // issue #1088 was a confounded comparison — the marriage-year range was
  // dropped in the same call. Full figures and method:
  // docs/specs/record-search-tool-spec-v2.md.
  inputSchema: {
    type: "object",
    properties: {
      surname: { type: "string", description: "Family name of the searched person. Strongest anchor for genealogy queries. At least one of `surname`, `recordCountry` or `batchNumber` must be supplied. Send a particle surname as written, spaces and all (`van der Linde`). Quotes are stripped server-side, and spacing, case and the particle itself carry no signal — `vanderlinde`, `Van Der Linde` and `Linde` all return the identical set. The one form that differs is the INVERTED `Linde, van der` (how Dutch and Belgian indexes often alphabetise)." },
      givenName: { type: "string", description: "Given (first) name of the searched person." },
      surnameAlt: { type: "string", description: "Alternate family name (e.g., a woman's maiden name when also searching by married surname). Triggers a UNION search — results match either `surname` OR `surnameAlt`. The tool auto-fills `givenNameAlt = givenName` if only this side is supplied." },
      givenNameAlt: { type: "string", description: "Alternate given name. UNION with `givenName`. The tool auto-fills `surnameAlt = surname` if only this side is supplied." },
      sex: { type: "string", enum: ["Male", "Female", "Unknown"], description: "Sex of the searched person. Case-insensitive on input — `'male'` is normalized to `'Male'`." },
      surnameExact: { type: "boolean", description: "Restrict the surname to its exact spelling. Narrows the set and reorders what it keeps; it never surfaces a record the fuzzy search buried. Fuzzy is what bridges an index misspelling, so this can drop the target. Applies to `surnameAlt`." },
      givenNameExact: { type: "boolean", description: "Restrict the given name to its exact spelling. Excludes period diminutives (`Betty` for `Elizabeth`) — pass a variant as its own `givenName`. On initials it pins the order, dropping the `W J` that `J W` reaches. Applies to `givenNameAlt`." },

      birthYearFrom: { type: "number", description: "Lower bound of the birth-year range. 4-digit year (e.g., 1850). Must be paired with `birthYearTo`." },
      birthYearTo: { type: "number", description: "Upper bound of the birth-year range. 4-digit year (e.g., 1859). Must be paired with `birthYearFrom`." },
      birthYearExact: { type: "boolean", description: "With `true`, only records whose indexed date is inside the range survive. Unqualified, a range also admits records whose estimated date range overlaps it. Records with no indexed date at all are reached by neither." },
      birthPlace: { type: "string", description: "Birth place name (e.g., `'Kentucky'`, `'Hardin, Kentucky, United States'`)." },
      birthPlaceExact: { type: "boolean", description: "FamilySearch stops widening the place to parent jurisdictions (expansion, not fuzz). Large effect on the count. The tool still searches the parent once more, marked `parentJurisdiction` in `placeExpansion`." },

      deathYearFrom: { type: "number", description: "Lower bound of the death-year range. 4-digit year (e.g., 1900). Must be paired with `deathYearTo`." },
      deathYearTo: { type: "number", description: "Upper bound of the death-year range. 4-digit year (e.g., 1920). Must be paired with `deathYearFrom`." },
      deathYearExact: { type: "boolean", description: "As `birthYearExact`, for the death-year range." },
      deathPlace: { type: "string", description: "Death place name." },
      deathPlaceExact: { type: "boolean", description: "As `birthPlaceExact`, for the death place." },

      marriageYearFrom: { type: "number", description: "Lower bound of the marriage-year range. 4-digit year (e.g., 1830). Must be paired with `marriageYearTo`. A record with no marriage date still matches when its other dates leave a marriage in the range possible: a census, burial or obituary naming the spouse. For marriage records only, add recordType \"marriage\", and isPrincipal true for the person's own." },
      marriageYearTo: { type: "number", description: "Upper bound of the marriage-year range. 4-digit year (e.g., 1840). Must be paired with `marriageYearFrom`." },
      marriageYearExact: { type: "boolean", description: "As `birthYearExact`, for the marriage-year range." },
      marriagePlace: { type: "string", description: "Marriage place name." },
      marriagePlaceExact: { type: "boolean", description: "As `birthPlaceExact`, for the marriage place." },

      residenceYearFrom: { type: "number", description: "Lower bound of the residence-year range (typically census-style anchor). 4-digit year (e.g., 1860). Must be paired with `residenceYearTo`." },
      residenceYearTo: { type: "number", description: "Upper bound of the residence-year range. 4-digit year (e.g., 1870). Must be paired with `residenceYearFrom`." },
      residenceYearExact: { type: "boolean", description: "For the residence-year range. Behaves like `birthYearExact`. How much `.exact` narrows depends on the collection — nothing where every row is already dated, a meaningful share where many are dated only through others." },
      residencePlace: { type: "string", description: "Residence place name." },
      residencePlaceExact: { type: "boolean", description: "As `birthPlaceExact`, for the residence place." },

      anyYearFrom: { type: "number", description: "Lower bound of an any-event year range. 4-digit year (e.g., 1850). Use when the event type is unknown or doesn't matter. Must be paired with `anyYearTo`." },
      anyYearTo: { type: "number", description: "Upper bound of an any-event year range. 4-digit year (e.g., 1880). Must be paired with `anyYearFrom`." },
      anyYearExact: { type: "boolean", description: "As `birthYearExact`, for the any-event year range (never measured on this family)." },
      anyPlace: { type: "string", description: "Place name for an event of any type." },
      anyPlaceExact: { type: "boolean", description: "As `birthPlaceExact`, for the any-event place." },

      spouseGivenName: { type: "string", description: "Spouse's given name (a person mentioned alongside the searched person as their spouse on the record). A record that names no spouse at all is kept too, since silence is not a contradiction — read `relativeTerms.spouse` on each result to see which." },
      spouseSurname: { type: "string", description: "Spouse's family name. A record that names no spouse at all is kept too, since silence is not a contradiction — read `relativeTerms.spouse` on each result to see which." },
      spouseGivenNameExact: { type: "boolean", description: "Require the spouse's given name to be present and match exactly. Drops a middle name or initial (`Mary A.` for `Mary`). Enumerated on two marriage populations." },
      spouseSurnameExact: { type: "boolean", description: "Require the spouse's family name to be present and match exactly. Drops spellings the fuzzy search keeps (a misspelling, or a patronymic indexed another way), so this can drop the target. Leave unset while looking." },
      fatherGivenName: { type: "string", description: "Father's given name (a person mentioned on the record as the searched person's father). A record that names no father at all is kept too, since silence is not a contradiction — read `relativeTerms.father` on each result to see which." },
      fatherSurname: { type: "string", description: "Father's family name. A record that names no father at all is kept too, since silence is not a contradiction — read `relativeTerms.father` on each result to see which." },
      fatherGivenNameExact: { type: "boolean", description: "Require the father's given name to be present and match exactly. Drops a middle name or initial (`Mary A.` for `Mary`); not sent when no child is named." },
      fatherSurnameExact: { type: "boolean", description: "Require the father's family name to be present and match exactly. Drops spellings the fuzzy search keeps, so it can drop the target; not sent when no child is named." },
      motherGivenName: { type: "string", description: "Mother's given name (a person mentioned on the record as the searched person's mother). A record that names no mother at all is kept too, since silence is not a contradiction — read `relativeTerms.mother` on each result to see which." },
      motherSurname: { type: "string", description: "Mother's family name. A record that names no mother at all is kept too, since silence is not a contradiction — read `relativeTerms.mother` on each result to see which." },
      motherGivenNameExact: { type: "boolean", description: "Require the mother's given name to be present and match exactly. Drops a middle name or initial (`Mary A.` for `Mary`); not sent when no child is named. The keep is enumerated on two populations, the drop on one." },
      motherSurnameExact: { type: "boolean", description: "Require the mother's family name to be present and match exactly. Drops spellings the fuzzy search keeps, so it can drop the target; not sent when no child is named." },
      parentGivenName: { type: "string", description: "A parent's given name when the parent's sex is unknown. Use instead of `fatherGivenName` / `motherGivenName` when you don't know which parent. A record that names no parent at all is kept too, since silence is not a contradiction — read `relativeTerms.parent` on each result to see which." },
      parentSurname: { type: "string", description: "A parent's family name when the parent's sex is unknown. A record that names no parent at all is kept too, since silence is not a contradiction — read `relativeTerms.parent` on each result to see which." },
      parentGivenNameExact: { type: "boolean", description: "Require the parent's given name to be present and match exactly. Drops a middle name or initial (`Mary A.` for `Mary`); not sent when no child is named. Enumerated on two populations." },
      parentSurnameExact: { type: "boolean", description: "Require the parent's family name to be present and match exactly. Drops spellings the fuzzy search keeps, so it can drop the target; not sent when no child is named." },
      otherGivenName: { type: "string", description: "Given name of a person who appears on the record alongside the searched person, of unknown relationship (use when you know two names co-occur but not how they relate). `relativeTerms.other` reports whether a co-person on the record carries this name: `present` (one does), `unknown` (co-people exist, none matches — names are compared exactly, so a spelling variant lands here), `absent` (the record names nobody else)." },
      otherSurname: { type: "string", description: "Family name of a person who appears on the record alongside the searched person, of unknown relationship. `relativeTerms.other` reports whether a co-person on the record carries this name: `present` (one does), `unknown` (co-people exist, none matches — names are compared exactly, so a spelling variant lands here), `absent` (the record names nobody else)." },
      otherGivenNameExact: { type: "boolean", description: "Require the co-occurring given name to be present and match exactly. Not measured." },
      otherSurnameExact: { type: "boolean", description: "Require the co-occurring family name to be present and match exactly. Drops every other spelling of it that the fuzzy search keeps, so this can drop the target." },
      relativeNamed: { type: "boolean", description: "Keep only records naming every relative searched for, spelling variants kept. Reads up to 5 pages to fill `count` (default 100 here); resume at `relativeNamed.nextOffset`. For a relative search too big to read." },

      collectionId: { type: "string", description: "A single FamilySearch collection ID — the `id` string returned by the `collections_search` tool (e.g., `\"1743384\"`). Note: this is a different ID system from the `place_search` tool's IDs — pass a place *name* to `collections_search`, not a place ID." },
      batchNumber: { type: "string", description: "IGI batch number (e.g., `\"M01048-5\"`), the extraction batch behind a legacy parish register. OBTAIN ONE from the `batchNumber` field on a previous result (search the collection by name, then scan the hits for one that carries it — most records carry none, and a hit without one says nothing about the collection). A very strong filter and the canonical way to enumerate one parish: send it ALONE and it returns that batch's records, and adding a name searches within the batch. It anchors by itself — adding `recordCountry` or `recordSubdivision` is REJECTED by the tool, because a country that does not match the batch silently returns 0 (a batch number carries no country information, so there is nothing to guess it from). A nonexistent batch returns 0 rather than being ignored. Paging stops at `offset + count = 4999`, so a batch bigger than that cannot be walked end to end. Shape varies: a batch may lead with a digit or with a letter, and may carry a trailing `-digit`. Attested live: `B01883-5`, `M01048-5`, and the all-numeric `8317102`. Always pass it as a quoted string, keeping any leading zeros; pass it exactly as the source gives it, do not reject or reformat one on shape, and treat no shape rule here as exhaustive." },
      imageGroupNumber: { type: "string", description: "Filter to a specific digitized volume by image group number (e.g., `'004010852'`). Also accepts split DGS format (e.g., `'004010852_001_M9QY-X6Y'`)." },
      recordCountry: { type: "string", description: "Country where the record was created, as FamilySearch names it (e.g., `'United States'`, `'England'`, `'Czechia'`): another name of a country matches nothing, and a search that finds nothing under one is run again under FamilySearch's name (`countryName`). Acts as an anchor — at least one of `surname`, `recordCountry` or `batchNumber` must be supplied. Combining it (or `recordSubdivision`) with `batchNumber` is REJECTED (the batch anchors on its own): a country that does not match the batch silently returns 0, which is indistinguishable from a wrong batch." },
      recordSubdivision: { type: "string", description: "State, province, or first-level subdivision within the country (e.g., `'Alabama'`). Requires `recordCountry` to be supplied alongside it. FamilySearch's index may file a subdivision under another name: a search that finds nothing under one the index has no records for is run again under the country's first-level place whose name begins with it (`subdivisionName`). Both this and `recordCountry` are ALREADY STRICT — a nonexistent country or subdivision returns 0 rather than being ignored, so no `*Exact` qualifier exists for either and none is needed." },
      recordType: { type: "string", enum: ["birth", "marriage", "death", "census", "immigration", "military", "probate", "other", "vital_record", "church", "cemetery", "land", "court", "tax"], description: "Type of record. Mapped to the upstream's integer recordType encoding by the tool. The last six types search where their records are indexed: land 'other'; tax 'other'+census; court 'other'+probate; vital_record and church birth+marriage+death; cemetery death." },
      maritalStatus: { type: "string", enum: ["Married", "Single", "Divorced", "Widowed"], description: "Marital status of the searched person. Case-sensitive — must be supplied with the exact capitalization shown. Many records leave this field unfilled, so filtering on it excludes records where the field is blank." },
      softDates: { type: "boolean", description: "With `true`, every year range only ranks and no longer filters: an impossible range returns the same total as the right one. Names and places stay required, and a relative's name still drops records naming a different relative. Rejected with any `*YearExact`, which does nothing under it. Use it for an uncertain or derived year, or when a search with a year found nothing." },
      isPrincipal: { type: "boolean", description: "Filter by the searched person's role in the record. `true` returns only records where the matched person is the principal subject (e.g., the deceased on a death certificate, the bride/groom on a marriage). `false` returns only records where the matched person is mentioned but is not the principal (e.g., as a parent, witness, sibling). Records ABOUT a person (their own birth/marriage/death) take `true` — a heavy filter, which is the point: it drops incidental mentions. Finding a relative THROUGH a person you already know is `false`. Each result now carries a `role` field (\"Principal\", \"Father\", \"Mother\", \"Spouse\", \"Other\") naming the matched person's relationship to the record. `record_read` carries `principal` (boolean) but not the role string; for the string, use the search result's `role`. Omit to return both." },

      summary: { type: "boolean", description: "Survey instead of search: return only `totalMatches` and the counts per collection (`collectionId`, title) and per `recordType`, with no rows. It does not count against FamilySearch's search limit. Survey first when you do not know which collection holds the records, then search one with `collectionId`. Takes no `count` or `offset`." },
      count: { type: "number", description: "Number of results per page. Max 100. Default 20." },
      offset: { type: "number", description: "Pagination offset. Default 0. The combined value `offset + count` must be at most 4999 (FamilySearch's hard search-depth limit)." },
    },
  },
};
