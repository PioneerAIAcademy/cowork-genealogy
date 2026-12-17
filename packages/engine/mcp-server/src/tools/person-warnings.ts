// MCP tool: person_warnings
// See `docs/specs/person-warnings-tool-spec.md`.
//
// Runs deterministic data-quality checks from the point of view of a required
// anchor person, read with their family from the FamilySearch Family Tree
// through person_read's `readPerson` (#4961). Needs auth (a Principal) and the
// network; the place lookups behind the birthplace check use the network too.

import { findAnchor } from "../utils/tree-person.js";
import type { Principal } from "../auth/principal.js";
import { readPerson } from "./person-read.js";
import { toArk } from "../utils/ark.js";
import type {
  SimplifiedFact,
  SimplifiedGedcomX,
  SimplifiedPerson,
  SimplifiedRelationship,
} from "../types/gedcomx.js";
import {
  BIRTH,
  BIRTHLIKE_FACT_TYPES,
  BIRTH_AND_EVENT_REGISTRATION,
  BURIAL,
  CHRISTENING,
  CHRISTENING_AND_BAPTISM,
  DEATH,
  DEATHLIKE_FACT_TYPES,
  MARRIAGELIKE_FACT_TYPES,
  MIGRATIONLIKE_FACT_TYPES,
  RESIDENCELIKE_FACT_TYPES,
  Mob,
  getRelativeMobs,
  normalizeGender,
} from "../utils/mob.js";
import {
  CHRISTENING_LIKE_TYPES,
  DAYS_IN_YEARS,
  birthReadExclusions,
  birthReading,
  datedFacts,
  personHasDatedBirth,
  deathReading,
  type GenerousRange,
} from "../utils/impossible-date-range.js";
import {
  earliestDayOfPersonFacts,
  earliestDayOfSelfFacts,
  earliestYearOfChildFacts,
  earliestYearOfParentFacts,
  earliestYearOfPersonFacts,
  earliestYearOfSelfFacts,
  factDaysCount,
  warningFactsOfPerson,
  factDaysDiffLatestEarliest,
  factDaysDiffLatestLatest,
  factYearsDiffEarliestEarliest,
  factYearsDiffEarliestLatest,
  getStandardDate,
  isPerfectStandardDate,
  latestDayOfPersonFacts,
  latestDayOfSelfFacts,
  latestYearOfPersonFacts,
  latestYearOfSelfFacts,
  latestYearOfFacts,
  earliestYearOfFacts,
  perfectDaysOfSelfFacts,
} from "../utils/fact-helpers.js";
import { nameSimilarity, normalizeString } from "../utils/string-similarity.js";
import {
  countryConsistency,
  divisionContradiction,
  placeSegments,
  standardPlaceToCoords,
  mapWithConcurrency,
  type PlaceCoords,
} from "../utils/place-resolver.js";
import { birthThresholdMiles, lookupWithin, type PlaceCoordsResolver } from "../utils/place-coords.js";
import { earliestIsUnbounded, earliestYear, getDayRange, latestIsUnbounded, latestYear } from "../utils/date-helpers.js";
import { haversineDistance } from "./distance.js";
import { preferredName } from "../utils/name-helpers.js";
import { getSimilarNamePairs } from "../utils/name-pairs.js";
import {
  getEarliest,
  getLatest,
  getPersonEventDayRanges,
  hasConflictingDates,
  hasOverlappingDates,
  sameYear,
} from "../utils/date-comparison.js";
import type {
  BirthplaceCheck,
  PersonWarning,
  PersonWarningsInput,
  PersonWarningsListEntry,
  PersonWarningsResult,
  WarningFact,
} from "../types/person-warnings.js";

export type {
  PersonWarningsInput,
  PersonWarning,
  PersonWarningsResult,
  WarningFact,
} from "../types/person-warnings.js";

/** A person and their family, read from FamilySearch, as a simplified tree. */
export interface PersonWarningsRead {
  tree: SimplifiedGedcomX;
  /** The id the read resolved to (a merged person's survivor). */
  resolvedId: string;
}

/** person_read's own read (#4961): the same code `person_read` and
 *  `person_ancestors` fetch a tree person with. Untrimmed, so every fact the
 *  read carries reaches the checks. */
async function readFromFamilySearch(personId: string, principal: Principal): Promise<PersonWarningsRead> {
  const { result, resolvedId } = await readPerson(
    personId,
    { relativeSources: false, subjectEdgeSourcesOnly: true },
    principal,
  );
  return { tree: result, resolvedId };
}

/** The anchor in a read tree: the resolved id, else whatever `findAnchor` makes
 *  of the id asked for. */
function anchorIn(read: PersonWarningsRead, personId: string): SimplifiedPerson {
  const persons = read.tree.persons ?? [];
  const anchor = persons.find((p) => p.id === read.resolvedId) ?? findAnchor(persons, personId);
  if (!anchor.id) throw new Error(`Person '${personId}' has no id field.`);
  return anchor;
}

export const personWarningsToolSchema = {
  name: "person_warnings",
  description:
    "Check a person for impossible or unlikely genealogical data (e.g., death " +
    "before birth, parent too young, event after death). Reads the person and " +
    "their family from the FamilySearch Family Tree; requires authentication — " +
    "call the login tool first if not logged in. May look up place " +
    "coordinates online, and skips that check when the lookup fails. personId " +
    "is the anchor person; warnings are evaluated over that person and their " +
    "one-hop relatives.",
  inputSchema: {
    type: "object" as const,
    properties: {
      personId: {
        type: ["string", "array"],
        items: { type: "string" },
        description:
          "The anchor person to check: a FamilySearch person id (e.g. KWCJ-RN4). Warnings are evaluated over this person and their one-hop relatives. A list of up to 50 ids checks each in one call and answers `results`, one entry per id: its warnings (a warning an earlier id already reported is counted in `alreadyReported`, not repeated), `birthplaceCheck`, or an `error` for an id that could not be read.",
      },
    },
    required: ["personId"],
  },
} as const;

// Returns the display name for a person:
// preferred name → first name → "Unknown (id)" fallback.
export function getPersonName(person: SimplifiedPerson): string {
  const chosen = preferredName(person.names);
  if (!chosen) return `Unknown (${person.id ?? "?"})`;
  const given = chosen.given?.trim() ?? "";
  const surname = chosen.surname?.trim() ?? "";
  const full = [given, surname].filter(Boolean).join(" ");
  return full || `Unknown (${person.id ?? "?"})`;
}

const COHERENCE = "COHERENCE";

// Java MobWarnings warning tags. These strings match warnings.java exactly so
// the TS port emits the same `issueType` identifiers a Java caller would —
// except the two `...Female45` tags below, whose cutoff we lowered from the
// port's 55 (issue #1191), and the two `...Female14` tags, which the port does
// not have at all: Java gates the lower bound on males only, so a mother's
// age-14 birth cleared every floor (issue #2007, via issue #1962).
const HAS_EVENT_BEFORE_BIRTH_365_2 = "hasEventBeforeBirth365_2";
const EARLIEST_CHILD_BIRTH_TO_BIRTH_MALE_14 = "earliestChildBirthToBirthMale14";
const EARLIEST_CHILD_BIRTH_TO_BIRTH_FEMALE_14 = "earliestChildBirthToBirthFemale14";
const HAS_EVENT_AFTER_DEATH_1 = "hasEventAfterDeath1";
const HAS_AGE_RANGE_GREATER_THAN_120 = "hasAgeRangeGreaterThan120";
const HAS_BURIAL_AFTER_DEATH_31 = "hasBurialAfterDeath31";
const EARLIEST_CHILD_BIRTH_TO_BIRTH_12 = "earliestChildBirthToBirth12";
const DEATH_RANGE_GREATER_THAN_2 = "deathRangeGreaterThan2";
const HAS_LATE_MARRIAGE_90 = "hasLateMarriage90";
const HAS_EARLY_MARRIAGE_14 = "hasEarlyMarriage14";
const LATEST_CHILD_BIRTH_TO_BIRTH_80 = "latestChildBirthToBirth80";
const TOO_MANY_CHILDREN_18 = "tooManyChildren18";
const TOO_MANY_FATHERS_2 = "tooManyFathers2";
const TOO_MANY_MOTHERS_2 = "tooManyMothers2";
const HAS_BLANK_NAME = "hasBlankName";
const LATEST_CHILD_BIRTH_TO_BIRTH_FEMALE_45 = "latestChildBirthToBirthFemale45";
const HAS_DEATH_AFTER_CHILD_BIRTH_90 = "hasDeathAfterChildBirth90";
const HAS_CHILD_DEATH_AFTER_PARENT_BIRTH_200 = "hasChildDeathAfterParentBirth200";
const MISSING_FACTS_AND_RELATIVES = "missingFactsAndRelatives";
const CHILD_BIRTH_RANGE_40 = "childBirthRange40";
const EARLIEST_CHILD_MARRIAGE_TO_BIRTH_30 = "earliestChildMarriageToBirth30";
const LATEST_CHILD_BIRTH_TO_MARRIAGE_35 = "latestChildBirthToMarriage35";
const HAS_YOUNG_SPOUSE_15 = "hasYoungSpouse15";
const HAS_CHRISTENING_BEFORE_BIRTH = "hasChristeningBeforeBirth";
const HAS_EVENT_BEFORE_CHRISTENING_365_3 = "hasEventBeforeChristening365_3";
const TOO_MANY_BIRTH_DATES_2 = "tooManyBirthDates2";
const TOO_MANY_DEATH_DATES_2 = "tooManyDeathDates2";
const HAS_BURIAL_BEFORE_DEATH = "hasBurialBeforeDeath";
const HAS_DEATH_BEFORE_CHILD_BIRTH_30_10 = "hasDeathBeforeChildBirth30_10";
const HAS_DEATH_BEFORE_CHILD_BIRTH_365_2 = "hasDeathBeforeChildBirth365_2";
const HAS_DEATH_BEFORE_CHILD_BIRTH_FEMALE_2 = "hasDeathBeforeChildBirthFemale2";
const HAS_DEATH_BEFORE_CHILD_BIRTH_FEMALE_365 = "hasDeathBeforeChildBirthFemale365";
const CHILD_MARRIAGE_TO_MARRIAGE_15 = "childMarriageToMarriage15";
const HAS_DIFF_SURNAME_MALE = "hasDiffSurnameMale";

// Relative-mob warning tags — fired when an issue exists on a parent, spouse,
// or child of the anchor (Java's `relatives*` / `maleRelatives*` /
// `femaleRelatives*` warnings, warnings.java:188-556).
const RELATIVES_DEATH_RANGE_GREATER_THAN_2 = "relativesDeathRangeGreaterThan2";
const RELATIVES_EARLIEST_CHILD_BIRTH_TO_BIRTH_12 = "relativesEarliestChildBirthToBirth12";
const RELATIVES_HAS_EVENT_BEFORE_CHRISTENING_365_3 = "relativesHasEventBeforeChristening365_3";
const MALE_RELATIVES_EARLIEST_CHILD_BIRTH_TO_BIRTH_14 = "maleRelativesEarliestChildBirthToBirth14";
const FEMALE_RELATIVES_EARLIEST_CHILD_BIRTH_TO_BIRTH_14 = "femaleRelativesEarliestChildBirthToBirth14";
const FEMALE_RELATIVES_LATEST_CHILD_BIRTH_TO_BIRTH_45 = "femaleRelativesLatestChildBirthToBirth45";
const RELATIVES_HAS_DEATH_BEFORE_CHILD_BIRTH_365_2 = "relativesHasDeathBeforeChildBirth365_2";
const RELATIVES_HAS_DEATH_BEFORE_CHILD_BIRTH_30_10 = "relativesHasDeathBeforeChildBirth30_10";
const RELATIVES_EARLIEST_CHILD_MARRIAGE_TO_BIRTH_30 = "relativesEarliestChildMarriageToBirth30";
const FEMALE_RELATIVES_HAS_DEATH_BEFORE_CHILD_BIRTH_365 = "femaleRelativesHasDeathBeforeChildBirth365";
const FEMALE_RELATIVES_HAS_DEATH_BEFORE_CHILD_BIRTH_2 = "femaleRelativesHasDeathBeforeChildBirth2";
const RELATIVES_LATEST_CHILD_BIRTH_TO_MARRIAGE_35 = "relativesLatestChildBirthToMarriage35";
const RELATIVES_LATEST_CHILD_BIRTH_TO_BIRTH_80 = "relativesLatestChildBirthToBirth80";
const RELATIVES_CHILD_MARRIAGE_TO_MARRIAGE_15 = "relativesChildMarriageToMarriage15";
const RELATIVES_HAS_DEATH_AFTER_CHILD_BIRTH_90 = "relativesHasDeathAfterChildBirth90";
const RELATIVES_HAS_AGE_RANGE_GREATER_THAN_120 = "relativesHasAgeRangeGreaterThan120";
const RELATIVES_HAS_CHILD_DEATH_AFTER_PARENT_BIRTH_200 = "relativesHasChildDeathAfterParentBirth200";
const MALE_RELATIVES_HAS_DIFF_SURNAME = "maleRelativesHasDiffSurname";

// Tier A — date-sequence on relatives (added 2026-06; mirrors self-checkers
// already wired for the focal person). Each calls an existing self-checker
// inside a relativeMobs.some(...) anyMatch loop, matching Java MobWarnings
// lines 651-674.
const RELATIVES_HAS_EVENT_AFTER_DEATH_1 = "relativesHasEventAfterDeath1";
const RELATIVES_HAS_EVENT_BEFORE_BIRTH_365_2 = "relativesHasEventBeforeBirth365_2";
const RELATIVES_HAS_EARLY_MARRIAGE_14 = "relativesHasEarlyMarriage14";
const RELATIVES_HAS_LATE_MARRIAGE_90 = "relativesHasLateMarriage90";
const RELATIVES_HAS_BURIAL_BEFORE_DEATH = "relativesHasBurialBeforeDeath";
const RELATIVES_HAS_BURIAL_AFTER_DEATH_31 = "relativesHasBurialAfterDeath31";

// Tier B — added 2026-06. Two self warnings (missingSurnames,
// missingGivenNamesWithoutExactBirthLikeDate) plus four relative warnings
// that loop existing per-mob checkers over relativeMobs. Mirrors Java
// MobWarnings calculateNonFinalWarnings (warnings.java:572-648), which
// we collapse into the same orchestrator since our tool has no separate
// merge-pass.
const MISSING_SURNAMES = "missingSurnames";
const MISSING_GIVEN_NAMES_WITHOUT_EXACT_BIRTH_LIKE_DATE = "missingGivenNamesWithoutExactBirthLikeDate";
const RELATIVES_TOO_MANY_BIRTH_DATES_2 = "relativesTooManyBirthDates2";
const RELATIVES_TOO_MANY_DEATH_DATES_2 = "relativesTooManyDeathDates2";
const RELATIVES_BIRTH_LIKE_RANGE_GREATER_THAN_8 = "relativesBirthLikeRangeGreaterThan8";
const RELATIVES_CHILD_BIRTH_RANGE_40 = "relativesChildBirthRange40";
// Note on parent-mob enrichment: `buildParentMob` now carries the parent's
// other children (siblings of the anchor on that specific parent) into the
// synthetic tree, so `childBirthLikeRange` on a parent-mob can see the
// parent's full child set. `buildSpouseMob` is intentionally NOT enriched —
// the simplified GedcomX format doesn't carry coparent info, so we can't
// tell which of the anchor's children are shared with a given spouse. Half
// vs. full-sibling disambiguation needs a separate data-model change; the
// spouse-mob variant of relativesChildBirthRange40 stays deferred.

// Tier C + D — added 2026-06. Similar-child / similar-spouse duplicate-
// record detection, close-child-event spacing, and the dissimilar-spouses
// same-marriage-year warning. All run on a single Mob via the
// getSimilarNamePairs + date-comparison infrastructure in
// utils/name-pairs.ts and utils/date-comparison.ts.
const SIMILAR_CHILDREN = "similarChildren";
const SIMILAR_CHILDREN_CONFLICTING_DATES = "similarChildrenConflictingDates";
const SIMILAR_SPOUSES = "similarSpouses";
const SIMILAR_SPOUSES_CONFLICTING_DATES = "similarSpousesConflictingDates";
const HAS_CLOSE_CHILD_BIRTHS_IGNORE_SIMILAR_CHILDREN = "hasCloseChildBirthsIgnoreSimilarChildren";
const HAS_CLOSE_CHILD_CHRISTENINGS_6_30 = "hasCloseChildChristenings6_30";
const HAS_DISSIMILAR_SPOUSES_WITH_SAME_MARRIAGE_YEAR = "hasDissimilarSpousesWithSameMarriageYear";
// Issue #4345. Gates (not in GATE_EXEMPT_TYPES): a spouse-structure claim, as `similarSpouses` and `hasDissimilarSpousesWithSameMarriageYear` are.
const HAS_INTERLEAVED_CHILDREN_IGNORE_SIMILAR_SPOUSES = "hasInterleavedChildrenIgnoreSimilarSpouses";

// person_quality parity tags — model FamilySearch's own issueTypes, not warnings.java.
const HAS_DELAYED_BURIAL_365 = "hasDelayedBurial365";
const HAS_NO_CHILDREN_CONFLICT = "hasNoChildrenConflict";
const HAS_NO_COUPLE_RELATIONSHIPS_CONFLICT = "hasNoCoupleRelationshipsConflict";
const HAS_STILLBIRTH_CONFLICT = "hasStillbirthConflict";
const DELAYED_BURIAL_DAYS = 365;

// Issue #4287: impossibilities and family-shape checks with no FamilySearch
// counterpart. Each reads dates through `utils/impossible-date-range.ts`. An
// `…Estimated` tag is its sibling's check with the birth read through the
// christening proxy: one severity per tag, so the proxy reading has its own.
const HAS_DEATH_BEFORE_BIRTH = "hasDeathBeforeBirth";
const HAS_DEATH_BEFORE_BIRTH_ESTIMATED = "hasDeathBeforeBirthEstimated";
const HAS_CHILD_BORN_BEFORE_PARENT = "hasChildBornBeforeParent";
const HAS_CHILD_BORN_BEFORE_PARENT_ESTIMATED = "hasChildBornBeforeParentEstimated";
const HAS_MARRIAGE_BEFORE_BIRTH = "hasMarriageBeforeBirth";
const HAS_MARRIAGE_BEFORE_BIRTH_ESTIMATED = "hasMarriageBeforeBirthEstimated";
const HAS_MARRIAGE_AFTER_DEATH = "hasMarriageAfterDeath";
const HAS_SPOUSE_NOT_ALIVE_TOGETHER = "hasSpouseNotAliveTogether";
const HAS_SPOUSE_NOT_ALIVE_TOGETHER_ESTIMATED = "hasSpouseNotAliveTogetherEstimated";
const HAS_COUPLE_WITH_SELF = "hasCoupleWithSelf";
const EARLIEST_CHILD_EVENT_TO_BIRTH_12 = "earliestChildEventToBirth12";
const EARLIEST_CHILD_EVENT_TO_BIRTH_12_ESTIMATED = "earliestChildEventToBirth12Estimated";
const LATEST_CHILD_BIRTH_TO_BIRTH_75 = "latestChildBirthToBirth75";
const TOO_MANY_PARENTS_3 = "tooManyParents3";
const HAS_SPOUSE_WHO_IS_ANCESTOR = "hasSpouseWhoIsAncestor";
const HAS_SPOUSE_WHO_IS_SIBLING = "hasSpouseWhoIsSibling";
const HAS_LATE_CHRISTENING_18 = "hasLateChristening18";
// Data-quality tags (lead, 2026-11-05): listed, never blocking, reported last.
const NO_GENDER_FOUND = "noGenderFound";
const NON_STANDARD_DATE = "nonStandardDate";
const NON_STANDARD_PLACE = "nonStandardPlace";

// Project rule — NOT a FamilySearch Java MobWarnings port.
const HAS_EVENT_IN_OTHER_COUNTRY = "hasEventInOtherCountry";
const HAS_PLACE_STANDARD_OTHER_COUNTRY = "hasPlaceStandardOtherCountry";
const HAS_BIRTH_FAR_FROM_PARENTS_RESIDENCE = "hasBirthFarFromParentsResidence";

// Fact types excluded from the "event in other country" check: migration-like,
// residence-like, inherently mobile/paperwork types, and the anchor facts
// themselves (birth-like and death-like — the specific types, not the full
// BIRTHLIKE/DEATHLIKE families, because only Birth/Christening/Baptism and
// Death/Burial are used as anchors in findEventInOtherCountry).
const EVENT_IN_OTHER_COUNTRY_SKIP: ReadonlySet<string> = new Set([
  ...MIGRATIONLIKE_FACT_TYPES,
  ...RESIDENCELIKE_FACT_TYPES,
  "MilitaryService", "Occupation", "Obituary", "Probate", "Will",
  "Birth", "Christening", "Baptism", "Death", "Burial",
]);

// ─── Predicate ports of Java MobWarnings ────────────────────────────────────
// These mirror the boolean predicate methods in warnings.java exactly:
// same signature shape (mob + threshold), same internal aggregation, same
// comparison operator. The Java caller pattern is preserved one level up.

/**
 * Java MobWarnings.hasEventBeforeBirth (warnings.java:918).
 *
 * Fires when the earliest fact of any type is dated more than `days` days
 * before the latest birth-like fact. Java calls this with `days = 730`
 * (2 years) under the tag `hasEventBeforeBirth365_2`.
 *
 * KNOWING DIVERGENCE FROM THE JAVA PORT — do not "restore" the Java math.
 * Java computes `latestBirthLikeDay − earliestAnyFactDay > days`, the two
 * bounds that MAXIMISE the gap, so an imprecise date fires against itself: a
 * lone Birth `Abt 1868` spans 1867..1869, both bounds come from the one
 * fact, and the tool reported a contradiction on a person with nothing else
 * recorded (issue #1962). Two approximate facts in the same year, and a
 * year-only date read as 1 January, fire the same way.
 *
 * This reads each date as generously as it allows instead: the latest
 * birth-like fact at its EARLIEST possible day, against the earliest fact at
 * its LATEST possible day. Pairing a fact with itself then gives at most 0,
 * which never exceeds `days`, so no identity check is needed. Exact dates
 * give the same answer as Java. `factDaysDiffLatestEarliest` (the
 * `hasBurialAfterDeath` fix) cannot be used: its first set is "any fact", so
 * its latest bound is the last fact recorded and the check would never fire.
 *
 * The same predicate serves the merge-mode
 * `relativesHasEventBeforeBirth365_2` mirror and the merged-mob check that
 * `calculateWarnings` runs in merge mode (a Block in `merge_warnings`).
 */
export function hasEventBeforeBirth(mob: Mob, days: number): boolean {
  // A christening that follows a dated Birth is not where the birth is read
  // from (issue #4287): 13.7% of one 1,187-person sample were christened more
  // than 2 years after the birth, so a late christening is ordinary, and one
  // 18+ years late raises `hasLateChristening18` instead. With no dated Birth
  // the christening stays in, as the birth's proxy.
  const ignore = personHasDatedBirth(mob.getPerson()) ? CHRISTENING_LIKE_TYPES : null;
  const latestBirthRead = latestDayOfSelfFacts(mob, BIRTHLIKE_FACT_TYPES, ignore, 0, "min");
  const earliestEventRead = earliestDayOfSelfFacts(mob, null, null, 0, "max");
  if (latestBirthRead === null || earliestEventRead === null) return false;
  return latestBirthRead - earliestEventRead > days;
}

/**
 * Java MobWarnings.earliestChildBirthToBirth (warnings.java:1723).
 *
 * Returns true when `earliestChildBirthYear − earliestSelfBirthYear <= cutoff`
 * for the anchor's birth-like facts and any child's birth-like facts. Used at
 * cutoff = 14 (male anchor) under tag `earliestChildBirthToBirthMale14`, and at
 * cutoff = 12 (any gender) under tag `earliestChildBirthToBirth12`
 * (gender-neutral — implemented at `earliestChildBirthToBirth` and registered
 * in the check list below).
 *
 * The child side reads each date's LATEST bound, so the check fires on a
 * certainty rather than a possibility: a child dated `Bef 1880` (1870..1880)
 * under a parent born 1860 could have been born at the parent's age 10 or 20,
 * and only the second reading refuses to call that a warning. The self side
 * stays on the earliest bound, which is the same direction — both choices
 * maximise the computed age.
 *
 * THIS REVERSES A RECORDED CALL. The 2026-06-02 meeting overrode the spec's
 * "conservative range" principle here in favour of an earliest-to-earliest
 * bound. That call was made when `person_warnings` only REPORTED, where
 * over-firing costs a glance; #2840 made the same predicate refuse writes,
 * where over-firing blocks legitimate work, and `earliestChildBirthToBirth12`
 * stands between the gate and a child born before their parent wherever the
 * birth is read from the birth-like family (`hasChildBornBeforeParent` reads
 * Birth facts only).
 * No test pinned the earliest-to-earliest reading — all five used exact years,
 * where the bounds coincide. Flagged for the lead on the PR rather than
 * decided silently.
 */
export function earliestChildBirthToBirth(mob: Mob, cutoff: number): boolean {
  const earliestChildBirth = earliestYearOfChildFacts(
    mob,
    BIRTHLIKE_FACT_TYPES,
    null,
    "latest",
  );
  const earliestBirth = earliestYearOfSelfFacts(mob, BIRTHLIKE_FACT_TYPES);
  if (earliestChildBirth === null || earliestBirth === null) return false;
  return earliestChildBirth - earliestBirth <= cutoff;
}

/**
 * Java MobWarnings.hasEventAfterDeath (warnings.java:913).
 *
 * Fires when the gap between the latest death-like fact and the latest fact
 * of any type is more than `days` days. Java calls this with `days = 365`
 * (1 year) under the tag `hasEventAfterDeath1`. The deathlike-family anchor
 * is what makes Burial, Cremation, Probate, etc. *not* trigger this on their
 * own — they raise the death-side anchor; Java relies on that family +
 * tolerance instead of a hard-coded exclusion list.
 */
export function hasEventAfterDeath(mob: Mob, days: number): boolean {
  const diff = factDaysDiffLatestLatest(
    mob,
    DEATHLIKE_FACT_TYPES,
    null,
    null,
    null,
  );
  return diff !== null && diff > days;
}

/**
 * Java MobWarnings.hasAgeRangeGreaterThan (warnings.java:825).
 *
 * Fires when `earliestDeath − latestBirth > years` over the birth-like and
 * death-like families. Java calls this with `years = 120` under the tag
 * `hasAgeRangeGreaterThan120` — i.e. an impossible lifespan.
 */
export function hasAgeRangeGreaterThan(mob: Mob, years: number): boolean {
  const latestBirth = latestYearOfSelfFacts(mob, BIRTHLIKE_FACT_TYPES);
  const earliestDeath = earliestYearOfSelfFacts(mob, DEATHLIKE_FACT_TYPES);
  if (latestBirth === null || earliestDeath === null) return false;
  return earliestDeath - latestBirth > years;
}

/**
 * Java MobWarnings.hasBurialAfterDeath (warnings.java:970).
 *
 * Detects a Burial recorded more than `days` days BEFORE the Death — so
 * despite the function name, this is a "burial before death" outlier, not a
 * "burial after death" one. Java tag: `hasBurialAfterDeath31` (days = 31).
 * Uses exact Burial and exact Death types, not the death-like family.
 *
 * KNOWING DIVERGENCE FROM THE JAVA PORT — do not "restore" the Java math.
 * Java computes `latestDeathDay − earliestBurialDay > days`, which takes the
 * two bounds that MAXIMISE the apparent gap: the earliest day the burial
 * could be against the latest day the death could be. On year-only dates
 * that is guaranteed to fire on data that is not contradictory at all —
 * Burial `1938` and Death `1938` expand to 1938-01-01 and 1938-12-31, a
 * 364-day "violation" from two identical recorded values. Every warning it
 * produced on such a person was false, and a genealogist acting on one
 * corrects a record that was right (issue #2681).
 *
 * This uses the CONSERVATIVE pairing instead — `earliestDeath − latestBurial`
 * — so the check fires only when the burial precedes the death under EVERY
 * reading the recorded dates permit. Exact dates are unaffected (both
 * pairings agree when each date has a single day), so the narrowing costs no
 * true positive that was expressed precisely; what it drops are exactly the
 * cases where the recorded precision cannot support the claim.
 */
export function hasBurialAfterDeath(mob: Mob, days: number): boolean {
  const diff = factDaysDiffLatestEarliest(mob, BURIAL, null, DEATH, null);
  return diff !== null && diff > days;
}

/**
 * Java MobWarnings.deathRangeGreaterThan (warnings.java:816).
 *
 * Returns true when the span of death-like dates is greater than `years`.
 * = latestDeathLikeYear − earliestDeathLikeYear > years. Java calls this with
 * years = 2 under the tag `deathRangeGreaterThan2` — multiple conflicting
 * death records spanning >2 years suggest unreconciled sources.
 */
export function deathRangeGreaterThan(mob: Mob, years: number): boolean {
  const span = factYearsDiffEarliestLatest(
    mob,
    DEATHLIKE_FACT_TYPES,
    null,
    DEATHLIKE_FACT_TYPES,
    null,
  );
  return span !== null && span > years;
}

/**
 * Java MobWarnings.hasLateMarriage (warnings.java:874).
 *
 * Returns true when the latest marriage-like year is more than `years` years
 * after the latest birth-like year. Java calls this with years = 90 under
 * the tag `hasLateMarriage90` — married after age 90 is biologically
 * unusual.
 */
export function hasLateMarriage(mob: Mob, years: number): boolean {
  const latestBirth = latestYearOfSelfFacts(mob, BIRTHLIKE_FACT_TYPES);
  // The marriage is read from the anchor's facts AND its Couple edges. A
  // Marriage lives on the edge, so a person-only read saw 96 of the corpus's
  // 675 marriage-like facts and missed 579 — the warning could fire only on a
  // tree where a couple event had been mis-materialized onto the person.
  const latestMarriage = latestYearOfFacts(
    mob.factsWithCoupleFacts(),
    MARRIAGELIKE_FACT_TYPES,
  );
  if (latestBirth === null || latestMarriage === null) return false;
  return latestMarriage - latestBirth > years;
}

/**
 * Java MobWarnings.hasEarlyMarriage (warnings.java:845).
 *
 * Returns true when the earliest marriage-like year is less than `years`
 * after the earliest birth-like year. Java calls this with years = 14 under
 * the tag `hasEarlyMarriage14` — married before age 14 is unusual.
 */
export function hasEarlyMarriage(mob: Mob, years: number): boolean {
  // Not factYearsDiffEarliestEarliest: that reads both sides from the anchor's
  // own facts, and the marriage side lives on the Couple edge (see
  // hasLateMarriage).
  const earliestBirth = earliestYearOfSelfFacts(mob, BIRTHLIKE_FACT_TYPES);
  const earliestMarriage = earliestYearOfFacts(
    mob.factsWithCoupleFacts(),
    MARRIAGELIKE_FACT_TYPES,
  );
  if (earliestBirth === null || earliestMarriage === null) return false;
  const age = earliestMarriage - earliestBirth;
  return age < years;
}

/**
 * The latest year a person's birth is read from: their birth-like facts, less
 * the christening-like ones when they have a Birth with a latest day
 * (`birthReadExclusions`; an open-ended `Aft 1800` Birth leaves the christening
 * as the only latest bound, so it stays).
 *
 * KNOWING DIVERGENCE FROM THE JAVA PORT — do not "restore" the Java math.
 * Java takes the latest year across every child's whole birth-like family, so a
 * child born 1818 and baptised 1850 reads as born 1850. That stretched one
 * family's children to "40 or more years" and raised `childBirthRange40` three
 * times on a tester's family (issue #4937), and the same read inflates every
 * check that takes a child's latest birth. It is the rule `hasEventBeforeBirth`
 * applies to the person's own birth (issue #4287), applied per child: a child's
 * christening is set aside only when THAT child has a dated Birth, so a child
 * known only from a baptism still counts, by the baptism. The similar-person
 * reads compare two persons, so there both must have a Birth and the christening
 * must not fall within the other's Birth (`pairBirthReadExclusions`). Every read
 * of a child's latest birth goes
 * through here or `birthReadExclusions`
 * (`latestChildBirthToBirth`, `childBirthLikeRange`,
 * `latestChildBirthToMarriage`, `latestBiologicalChildBirthToBirth`,
 * `childWithLatestBirthRead`, `childMarriageToMarriage`, and the similar-person
 * reads in `utils/date-comparison.ts`). Reads of an EARLIEST birth are
 * unchanged: a christening after the birth cannot move the earliest year.
 */
function latestBirthReadYear(person: SimplifiedPerson): number | null {
  return latestYearOfPersonFacts(person, BIRTHLIKE_FACT_TYPES, birthReadExclusions(person));
}

/** The latest `latestBirthReadYear` across the anchor's children, or null. */
function latestChildBirthReadYear(mob: Mob): number | null {
  let latest: number | null = null;
  for (const child of mob.getChildren()) {
    const y = latestBirthReadYear(child);
    if (y !== null && (latest === null || y > latest)) latest = y;
  }
  return latest;
}

/**
 * Java MobWarnings.latestChildBirthToBirth (warnings.java:1734).
 *
 * Returns true when the gap (latestChildBirthYear − latestBirthYear) is
 * greater than or equal to `cutoff`. Java calls this with cutoff = 80
 * under the tag `latestChildBirthToBirth80` — a child born 80+ years
 * after the parent's birth is biologically implausible. The child's birth is
 * read by `latestBirthReadYear` (a knowing divergence, see there).
 */
export function latestChildBirthToBirth(mob: Mob, cutoff: number): boolean {
  const latestChildBirth = latestChildBirthReadYear(mob);
  const latestBirth = latestYearOfSelfFacts(mob, BIRTHLIKE_FACT_TYPES);
  if (latestChildBirth === null || latestBirth === null) return false;
  return latestChildBirth - latestBirth >= cutoff;
}

/**
 * Java MobWarnings.tooManyChildren (warnings.java:1883).
 *
 * Returns true when the anchor has at least `cutoff` children. Java calls
 * this with cutoff = 18 under the tag `tooManyChildren18` — possible in
 * real life but rare enough to flag.
 */
export function tooManyChildren(mob: Mob, cutoff: number): boolean {
  return mob.getChildren().length >= cutoff;
}

/** `parent_subtype` values that are NOT a claim of biological parentage.
 *  The recommended enum is `Biological | Adoptive | Step | Foster | Guardian`
 *  (`simplified-gedcomx-spec.md`); an ABSENT subtype is biological, which is
 *  FamilySearch's own data-model default, so only these four are excluded.
 *
 *  Held lowercase and matched through `isNonBiologicalSubtype`, because
 *  `parent_subtype_recommended` is an OPEN enum — nothing rejects a tree
 *  carrying `adoptive` or the upstream GedcomX `AdoptiveParent`, whose
 *  `Parent` suffix the simplified format drops and restores on round-trip.
 *  Matched as an exact string, all three of those counted as biological. */
const NON_BIOLOGICAL_PARENT_SUBTYPES: ReadonlySet<string> = new Set([
  "adoptive",
  "step",
  "foster",
  "guardian",
]);

/** True when a `parent_subtype` denies biological parentage, tolerating case
 *  and the upstream `…Parent` suffix. An unrecognized value counts as
 *  biological: it may mean anything, and assuming otherwise would silently
 *  drop a real second-father from the count. */
export function isNonBiologicalSubtype(sub: unknown): boolean {
  if (typeof sub !== "string") return false;
  const normalized = sub.trim().replace(/parent$/i, "").toLowerCase();
  return NON_BIOLOGICAL_PARENT_SUBTYPES.has(normalized);
}

/** Ids of the anchor's parents by a relationship that claims biological
 *  parentage — every ParentChild edge except the four subtypes above — leaving
 *  out a parent whose edge reads set aside or ruled out from claims (Decision 26,
 *  `mob.setAsideParentIds`). */
function biologicalParentIds(mob: Mob): Set<string> {
  const out = new Set<string>();
  for (const r of mob.tree.relationships ?? []) {
    if (r.type !== "ParentChild" || r.child !== mob.anchorId) continue;
    if (isNonBiologicalSubtype((r as { subtype?: string }).subtype)) continue;
    if (r.parent && mob.setAsideParentIds.has(r.parent)) continue;
    if (r.parent) out.add(r.parent);
  }
  return out;
}

/**
 * Java MobWarnings.tooManyFathers (warnings.java:2178). Returns true when
 * the anchor has at least 2 male parents — each person has at most one
 * biological father, so 2+ is a structural problem. Tag: `tooManyFathers2`.
 *
 * Counts only parents whose edge CLAIMS biological parentage. An adoptive or
 * step father beside a biological one is the ordinary way an adoption is
 * recorded, not a structural problem, and the warning's own message says
 * "biological father". #2840 made this tag refuse tree writes rather than
 * merely report, so counting an Adoptive edge here blocks the write that
 * records the adoption. No instance exists in the committed corpus — of its 2266
 * ParentChild edges, 839 are `Biological` and 1427 carry no subtype, with none
 * of the other four — so this changes no measured refusal; it is the shape,
 * not a rate.
 */
export function tooManyFathers(mob: Mob): boolean {
  const biological = biologicalParentIds(mob);
  return mob.getFathers().filter((p) => p.id && biological.has(p.id)).length >= 2;
}

/**
 * Java MobWarnings.tooManyMothers (warnings.java:2182). Mirror of
 * tooManyFathers for the female-parent side, including the subtype rule.
 * Tag: `tooManyMothers2`.
 */
export function tooManyMothers(mob: Mob): boolean {
  const biological = biologicalParentIds(mob);
  return mob.getMothers().filter((p) => p.id && biological.has(p.id)).length >= 2;
}

/**
 * Java MobWarnings.hasBlankName (warnings.java:1767).
 *
 * Returns true when any of the anchor's given or surname strings is the
 * empty string. Tag: `hasBlankName`.
 */
export function hasBlankName(mob: Mob): boolean {
  for (const name of mob.getPerson().names ?? []) {
    if (name.given === "") return true;
    if (name.surname === "") return true;
  }
  return false;
}

/**
 * Java MobWarnings.hasDeathMoreThanNYearsAfterEarliestChildBirth
 * (warnings.java:902). Returns true when earliestDeathYear − earliestChild-
 * BirthYear > years. Java calls this at years = 90 under the tag
 * `hasDeathAfterChildBirth90` — implausibly long lifespan post-parenthood.
 */
export function hasDeathMoreThanNYearsAfterEarliestChildBirth(
  mob: Mob,
  years: number,
): boolean {
  const earliestDeath = earliestYearOfSelfFacts(mob, DEATHLIKE_FACT_TYPES);
  const earliestChildBirth = earliestYearOfChildFacts(mob, BIRTHLIKE_FACT_TYPES);
  if (earliestDeath === null || earliestChildBirth === null) return false;
  return earliestDeath - earliestChildBirth > years;
}

/**
 * Java MobWarnings.hasDeathMoreThanNYearsAfterEarliestParentBirth
 * (warnings.java:891). Returns true when earliestDeathYear − earliestParent-
 * BirthYear > years. Java calls this at years = 200 under the tag
 * `hasChildDeathAfterParentBirth200` — implausible across generations.
 */
export function hasDeathMoreThanNYearsAfterEarliestParentBirth(
  mob: Mob,
  years: number,
): boolean {
  const earliestParentBirth = earliestYearOfParentFacts(
    mob,
    BIRTHLIKE_FACT_TYPES,
  );
  const earliestDeath = earliestYearOfSelfFacts(mob, DEATHLIKE_FACT_TYPES);
  if (earliestParentBirth === null || earliestDeath === null) return false;
  return earliestDeath - earliestParentBirth > years;
}

/**
 * Java MobWarnings.missingFactsAndRelatives (warnings.java:1930).
 *
 * Returns true when the anchor has no facts (other than GenderChange) AND
 * has no relatives. A truly empty stub record. Tag: `missingFactsAndRelatives`.
 */
export function missingFactsAndRelatives(mob: Mob): boolean {
  const hasNonGenderChangeFact = (mob.getPerson().facts ?? []).some(
    (f) => f.type !== "GenderChange",
  );
  if (hasNonGenderChangeFact) return false;
  const hasRelatives =
    mob.getParents().length > 0 ||
    mob.getSpouses().length > 0 ||
    mob.getChildren().length > 0;
  return !hasRelatives;
}

/**
 * Java MobWarnings.childBirthLikeRange (warnings.java:1745).
 *
 * Returns true when the span between earliest and latest birth-like dates
 * across all children is `>= cutoff` years. Java calls this at cutoff = 40
 * under the tag `childBirthRange40` — a 40+ year span between earliest and
 * latest child births is implausible for a single mother.
 *
 * The latest side reads each child through `latestBirthReadYear`, which sets
 * aside a christening that follows that child's dated Birth (KNOWING
 * DIVERGENCE FROM THE JAVA PORT, issue #4937; see that function). The earliest
 * side keeps Java's read: a late christening cannot move it, and one dated
 * BEFORE the child's Birth is `hasChristeningBeforeBirth`'s question.
 */
export function childBirthLikeRange(mob: Mob, cutoff: number): boolean {
  const earliest = earliestYearOfChildFacts(mob, BIRTHLIKE_FACT_TYPES);
  const latest = latestChildBirthReadYear(mob);
  if (earliest === null || latest === null) return false;
  return latest - earliest >= cutoff;
}

/**
 * Java MobWarnings.earliestChildMarriageToBirth (warnings.java:880).
 *
 * Returns true when (earliestChildMarriageYear − earliestSelfBirthYear) is
 * less than `years` — i.e. a child of this person married before this
 * person reached age `years`. Java calls this at years = 30 under the tag
 * `earliestChildMarriageToBirth30` — implies the anchor had a child at < 14
 * or so. Note: despite the helper being named `childMarriageToBirthDayGap`
 * in Java, the computation is year-level.
 */
export function earliestChildMarriageToBirth(mob: Mob, years: number): boolean {
  const earliestChildMarriage = earliestYearOfChildFacts(
    mob,
    MARRIAGELIKE_FACT_TYPES,
  );
  const earliestBirth = earliestYearOfSelfFacts(mob, BIRTHLIKE_FACT_TYPES);
  if (earliestChildMarriage === null || earliestBirth === null) return false;
  return earliestChildMarriage - earliestBirth < years;
}

/**
 * Java MobWarnings.latestChildBirthToMarriage (warnings.java:1712).
 *
 * Returns true when (latestChildBirthYear − latestSelfMarriageYear) is
 * `>= cutoff`. Java calls this at cutoff = 35 under the tag
 * `latestChildBirthToMarriage35` — a child born 35+ years after the
 * anchor's latest marriage suggests a record error or wrong relationship.
 * The child's birth is read by `latestBirthReadYear` (a knowing divergence).
 */
export function latestChildBirthToMarriage(mob: Mob, cutoff: number): boolean {
  const latestChildBirth = latestChildBirthReadYear(mob);
  const latestMarriage = latestYearOfSelfFacts(mob, MARRIAGELIKE_FACT_TYPES);
  if (latestChildBirth === null || latestMarriage === null) return false;
  return latestChildBirth - latestMarriage >= cutoff;
}

/**
 * Java MobWarnings.hasYoungSpouse (warnings.java:1771).
 *
 * Returns true when any spouse died before `cutoff` years of age. Java
 * iterates the spouses and uses `factYearsDiffEarliestLatest(spouse,
 * BIRTHLIKE_FACT_TYPES, DEATHLIKE_FACT_TYPES)` — a spouse-level lifespan
 * computation. Tag: `hasYoungSpouse15` (cutoff = 15). Suggests an early-
 * childhood marriage record that warrants scrutiny.
 */
export function hasYoungSpouse(mob: Mob, cutoff: number): boolean {
  for (const spouse of mob.getSpouses()) {
    const earliestBirth = earliestYearOfPersonFacts(
      spouse,
      BIRTHLIKE_FACT_TYPES,
    );
    const latestDeath = latestYearOfPersonFacts(spouse, DEATHLIKE_FACT_TYPES);
    if (earliestBirth === null || latestDeath === null) continue;
    if (latestDeath - earliestBirth < cutoff) return true;
  }
  return false;
}

/**
 * Java MobWarnings.hasChristeningBeforeBirth (warnings.java:924).
 *
 * Returns true when the latest Christening day is strictly before the
 * earliest Birth day. Java passes `imperfectDateFudgeDays = 365` so that
 * year-only Christening / Birth dates get a year of slack on each side
 * before the comparison fires. Tag: `hasChristeningBeforeBirth`. Uses exact
 * `Christening` and exact `Birth` (not the broader birth-like family).
 */
export function hasChristeningBeforeBirth(mob: Mob): boolean {
  const fudge = 365;
  const latestChristeningDay = latestDayOfSelfFacts(mob, CHRISTENING, null, fudge);
  const earliestBirthDay = earliestDayOfSelfFacts(mob, BIRTH, null, fudge);
  if (latestChristeningDay === null || earliestBirthDay === null) return false;
  return latestChristeningDay < earliestBirthDay;
}

/**
 * Java MobWarnings.hasEventBeforeChristening (warnings.java:930).
 *
 * Returns true when any event (not Birth or EventRegistration) happens
 * more than `days` days before the latest Christening / Baptism, with a
 * 365-day imperfect-date fudge. Java calls this at days = 365 * 3 (3
 * years) under the tag `hasEventBeforeChristening365_3` — an event >3
 * years before a christening is implausible.
 *
 * KNOWING DIVERGENCE FROM THE JAVA PORT, the same one as
 * `hasEventBeforeBirth`. The event set includes the christening itself, so
 * Java's pairing (latest christening at its latest day, earliest event at its
 * earliest day) fires a lone `Abt 1868` or `Bet 1860 and 1868` christening
 * against itself, the 365-day fudge pushing `Abt` over the line. This reads
 * the latest christening at its EARLIEST possible day and the earliest event
 * at its LATEST, fudge included, so a fact paired with itself gives at most 0.
 * Exact dates take no fudge and give Java's answer.
 */
export function hasEventBeforeChristening(mob: Mob, days: number): boolean {
  // With a dated Birth on or before every christening, an event before the
  // christening is a question about the birth, which `hasEventBeforeBirth`
  // asks; a late christening alone is not a contradiction (issue #4287). A
  // christening before the birth is `hasChristeningBeforeBirth`'s.
  if (christeningsFollowBirth(mob)) return false;
  const fudge = 365;
  const latestChristeningRead = latestDayOfSelfFacts(mob, CHRISTENING_AND_BAPTISM, null, fudge, "min");
  const earliestEventRead = earliestDayOfSelfFacts(mob, null, BIRTH_AND_EVENT_REGISTRATION, fudge, "max");
  if (latestChristeningRead === null || earliestEventRead === null) return false;
  return latestChristeningRead - earliestEventRead > days;
}

/**
 * Java MobWarnings.tooManyBirthDates (warnings.java:1909).
 *
 * Returns true when there are `cutoff` or more distinct perfect-DMY Birth
 * dates spaced more than 30 days apart. Tag: `tooManyBirthDates2` at
 * cutoff = 2. A person can have only one birth; multiple distinct ones
 * means unreconciled conflicting records.
 */
export function tooManyBirthDates(mob: Mob, cutoff: number): boolean {
  return factDaysCount(mob, "Birth", 30) >= cutoff;
}

/**
 * Java MobWarnings.tooManyDeathDates (warnings.java:1926).
 *
 * Returns true when there are `cutoff` or more distinct perfect-DMY Death
 * dates spaced more than `maxDays` apart. Tag: `tooManyDeathDates2` at
 * (maxDays = 14, cutoff = 2). Java's comment: "Sometimes the burial is
 * recorded as a death event. Give them maxDays to bury the person."
 */
export function tooManyDeathDates(
  mob: Mob,
  maxDays: number,
  cutoff: number,
): boolean {
  return factDaysCount(mob, "Death", maxDays) >= cutoff;
}

/**
 * Java MobWarnings.hasBurialBeforeDeath (warnings.java:935) — a full port of
 * Java's two-branch `hasPriorDate` (warnings.java:940) with dates1 = BURIAL,
 * dates2 = DEATH. Returns true when every recorded burial precedes every
 * recorded death:
 *   - Branch 1 (both Burial and Death have ≥1 perfect-DMY date): compare at
 *     the day level — earliest perfect Death day > latest perfect Burial day.
 *   - Branch 2 (else — at least one side has no perfect date): fall back to a
 *     YEAR-level comparison over ALL dates — earliest Death year > latest
 *     Burial year. (The earlier port implemented only branch 1, silently
 *     missing every year-only burial-before-death conflict.)
 */
export function hasBurialBeforeDeath(mob: Mob): boolean {
  const burialDays = perfectDaysOfSelfFacts(mob, BURIAL);
  const deathDays = perfectDaysOfSelfFacts(mob, DEATH);
  if (burialDays.length > 0 && deathDays.length > 0) {
    return Math.min(...deathDays) > Math.max(...burialDays);
  }
  const earliestDeathYear = earliestYearOfSelfFacts(mob, DEATH);
  const latestBurialYear = latestYearOfSelfFacts(mob, BURIAL);
  return (
    earliestDeathYear !== null &&
    latestBurialYear !== null &&
    earliestDeathYear > latestBurialYear
  );
}

/**
 * Java MobWarnings.birthLikeRangeGreaterThan / maxBirthLikeRange
 * (warnings.java around line 1190). Returns true when the span across all
 * birth-like facts (Birth + Christening + Baptism + EventRegistration) is
 * greater than `years`. Used at years=8 under the tag
 * `relativesBirthLikeRangeGreaterThan8` — when applied to a relative whose
 * birth-like facts span > 8 years, suggests two records were merged on one
 * relative identity.
 */
export function birthLikeRangeGreaterThan(mob: Mob, years: number): boolean {
  const range = factYearsDiffEarliestLatest(
    mob,
    BIRTHLIKE_FACT_TYPES,
    null,
    BIRTHLIKE_FACT_TYPES,
    null,
  );
  return range !== null && range > years;
}

/**
 * Java MobWarnings.missingSurnames (warnings.java:1941). Returns true when
 * the person has no non-empty surname across any of their name entries.
 *
 * Intentional divergence from Java: Java is `surnameStream().findAny().isEmpty()`,
 * and that stream emits a blank `""` for an empty surname *part* (proven by
 * `hasBlankName` matching `""` on the same stream), so Java treats a present-
 * but-empty surname as NOT missing and lets `hasBlankName` flag it instead. We
 * treat a blank `surname: ""` as missing. This only differs on a literal empty-
 * string surname part, which the GedcomX converter never emits (it omits empty
 * parts) — so the two are observationally identical on real data — and "blank =
 * missing" is the more sensible reading for the simplified model. Tag:
 * `missingSurnames`.
 */
export function missingSurnames(mob: Mob): boolean {
  const names = mob.getPerson().names ?? [];
  return !names.some((n) => n.surname !== undefined && n.surname !== "");
}

/**
 * Java MobWarnings.missingGivenNames (warnings.java:1937). Returns true
 * when the person has no non-empty given name across any of their name
 * entries. Tag: paired with `missingGivenNamesWithoutExactBirthLikeDate`
 * (gated on AND with !hasExactBirthLikeDates).
 *
 * Same intentional divergence as `missingSurnames` above: a literal blank
 * `given: ""` is treated as missing here, whereas Java's `givenNameStream()`
 * emits `""` and treats it as present. Only differs on an empty-string given
 * part the converter never emits.
 */
export function missingGivenNames(mob: Mob): boolean {
  const names = mob.getPerson().names ?? [];
  return !names.some((n) => n.given !== undefined && n.given !== "");
}

/**
 * Java MobWarnings.hasExactBirthLikeDates (warnings.java around line 1900).
 * Returns true when any of the person's birth-like facts (Birth, Christening,
 * Baptism, EventRegistration) has a perfect-DMY date. Used to gate
 * `missingGivenNamesWithoutExactBirthLikeDate` — a record missing the given
 * name is much more suspicious when there is no exact birth date to
 * disambiguate it from same-surname relatives.
 */
export function hasExactBirthLikeDates(mob: Mob): boolean {
  return perfectDaysOfSelfFacts(mob, BIRTHLIKE_FACT_TYPES).length > 0;
}

/**
 * Java MobWarnings.hasDeathBeforeChildBirth (warnings.java:1010).
 *
 * Returns true when the anchor's latest Death day was more than `days`
 * before any child's earliest Birth day. Uses exact Death and exact
 * Birth (not the broader families) — paired with the family variant
 * hasDeathBeforeChildBirthLike below. Java compares the earliest child only,
 * so one child born in time hides every posthumous one; this checks each
 * child (`childrenBornAfterDeath`, issue #4224).
 *
 * Java call sites: at days = 300 for `hasDeathBeforeChildBirth30_10` (male,
 * ~10 months — biologically impossible for a male) and at days = 2 for
 * `hasDeathBeforeChildBirthFemale2` (female, 2 days — mothers can give
 * birth and die same day, but 2+ days before makes it physically
 * impossible).
 */
export function __hasDeathBeforeChildBirthForTests(mob: Mob, days: number): boolean {
  return childrenBornAfterDeath(mob, days, DEATH, BIRTH).length > 0;
}

/**
 * Every child whose earliest `birthTypes` day is more than `days` after the
 * anchor's latest `deathTypes` day. The per-child form of the two predicates
 * above and below: the emitters report one warning per child returned, because
 * the write gate keys on the child's facts — one warning naming the earliest
 * offender let a second posthumous child land unseen (issue #4224).
 */
function childrenBornAfterDeath(
  mob: Mob,
  days: number,
  deathTypes: ReadonlySet<string>,
  birthTypes: ReadonlySet<string>,
): SimplifiedPerson[] {
  const latestDeath = latestDayOfSelfFacts(mob, deathTypes);
  if (latestDeath === null) return [];
  return mob.getChildren().filter((child) => {
    const birth = earliestDayOfPersonFacts(child, birthTypes);
    return birth !== null && birth - latestDeath > days;
  });
}

/**
 * Java MobWarnings.hasDeathBeforeChildBirthLike (warnings.java:999).
 *
 * Family-level analog of hasDeathBeforeChildBirth: uses
 * DEATHLIKE_FACT_TYPES for the anchor's death side and
 * BIRTHLIKE_FACT_TYPES for the children's birth side. Java call sites:
 * at days = 365 * 2 for `hasDeathBeforeChildBirth365_2` (male, 2-year
 * tolerance) and at days = 365 for `hasDeathBeforeChildBirthFemale365`
 * (female).
 */
export function __hasDeathBeforeChildBirthLikeForTests(mob: Mob, days: number): boolean {
  return (
    childrenBornAfterDeath(mob, days, DEATHLIKE_FACT_TYPES, BIRTHLIKE_FACT_TYPES)
      .length > 0
  );
}

/**
 * Java MobWarnings.childMarriageToMarriage (warnings.java:1656).
 *
 * Returns true when any child married within `cutoff` years of the anchor's
 * earliest marriage. Children born more than 1 year BEFORE the anchor's
 * earliest marriage are skipped (they're presumed to be from a prior
 * relationship, so this anchor's marriage year doesn't apply to them).
 *
 * Java call site: cutoff = 15 under the tag `childMarriageToMarriage15`. The
 * intent: if a child marries within 15 years of the parent's first marriage,
 * the parent must have had that child very young — biologically possible but
 * worth flagging.
 *
 * The skip reads the child's latest birth without a christening that follows
 * the child's dated Birth (`birthReadExclusions`, issue #4937): baptised after
 * the parent's marriage, a child born years before it is still from a prior
 * relationship, and Java's read let that baptism keep the child in.
 */
export function childMarriageToMarriage(mob: Mob, cutoff: number): boolean {
  return childMarriedWithin(mob, cutoff) !== undefined;
}

/** The earliest-married child `childMarriageToMarriage` keys on, a skipped
 *  prior-union child left out, or undefined when it does not fire. The check and
 *  the warning that names a child read this one loop, so they cannot disagree. */
function childMarriedWithin(mob: Mob, cutoff: number): SimplifiedPerson | undefined {
  const earliestMarriage = earliestYearOfSelfFacts(mob, MARRIAGELIKE_FACT_TYPES);
  if (earliestMarriage === null) return undefined;
  const earliestMarriageDay = earliestDayOfSelfFacts(mob, MARRIAGELIKE_FACT_TYPES);
  let best: SimplifiedPerson | undefined;
  let bestMarriage = Infinity;
  for (const child of mob.getChildren()) {
    const latestChildBirthDay = latestDayOfPersonFacts(
      child,
      BIRTHLIKE_FACT_TYPES,
      birthReadExclusions(child),
    );
    if (
      latestChildBirthDay !== null &&
      earliestMarriageDay !== null &&
      earliestMarriageDay - latestChildBirthDay > 365
    ) {
      continue;
    }
    const earliestChildMarriage = earliestYearOfPersonFacts(child, MARRIAGELIKE_FACT_TYPES);
    if (
      earliestChildMarriage !== null &&
      earliestChildMarriage - earliestMarriage <= cutoff &&
      (best === undefined || earliestChildMarriage < bestMarriage)
    ) {
      best = child;
      bestMarriage = earliestChildMarriage;
    }
  }
  return best;
}

/**
 * A GedcomX `MarriedName`. Compared case-insensitively: the converter emits the
 * URI-stripped `MarriedName`, but a hand-authored tree.gedcomx.json is only
 * held to an OPEN enum (`gedcomx_name_type_recommended`), so casing is not
 * guaranteed.
 */
function isMarriedName(type: string | undefined): boolean {
  return typeof type === "string" && type.toLowerCase() === "marriedname";
}

/**
 * Java MobWarnings.hasDiffSurname (warnings.java:741).
 *
 * Returns true when the anchor has at least one surname that doesn't match
 * any of their OTHER surnames (using `nameSimilarity > 0.5`). Said another
 * way: for some surname S, every OTHER surname scores similarity ≤ 0.5
 * against S — S is an outlier worth flagging.
 *
 * INTENTIONAL divergence from Java (reviewed, kept): Java's inner loop
 * iterates the same surname list both times WITHOUT skipping the
 * self-comparison, so `surname1 == surname2` trivially scores 1.0, `foundSame`
 * is always true, and `foundDiff && !foundSame` can never hold — i.e. Java's
 * hasDiffSurname is effectively dead code and never fires. We add the
 * `i === j` self-skip so the check actually does what its name (and its
 * `hasDiffSurnameMale` / `maleRelativesHasDiffSurname` call sites) implies:
 * flag a male anchor/relative whose surnames disagree (a conflated-identity
 * signal). Reverting to Java's no-skip would re-disable a useful check, so we
 * deliberately keep the fix rather than mirror the dead-code behavior. (Java's
 * `diffSurnameCount` Integer variant, warnings.java:760, is not ported — the
 * boolean is the only consumer.)
 *
 * SECOND intentional divergence: `MarriedName` names are excluded. A married
 * surname is *expected* to differ from the birth surname, so it is evidence of
 * a marriage rather than of a conflated identity — counting it made the check
 * fire on every person who recorded one. Excluded before the outlier scan, so
 * a married surname neither becomes the outlier itself nor casts a same/diff
 * vote for the surnames that remain. Other legitimately-different types
 * (`AlsoKnownAs`, `Nickname`) are NOT excluded — see #2002.
 *
 * Java call sites: `hasDiffSurnameMale` (gated on Male) and
 * `maleRelativesHasDiffSurname` (any male relative).
 */
export function hasDiffSurname(mob: Mob): boolean {
  const surnames = (mob.getPerson().names ?? [])
    .filter((n) => !isMarriedName(n.type))
    .map((n) => n.surname)
    .filter((s): s is string => typeof s === "string" && s.length > 0);
  for (let i = 0; i < surnames.length; i++) {
    let foundSame = false;
    let foundDiff = false;
    for (let j = 0; j < surnames.length; j++) {
      if (i === j) continue; // deviation from Java — see doc comment above
      if (nameSimilarity(surnames[i], surnames[j]) > 0.5) {
        foundSame = true;
      } else {
        foundDiff = true;
      }
    }
    if (foundDiff && !foundSame) return true;
  }
  return false;
}

// ─── person_quality parity predicates ───────────────────────────────────────
// Not a warnings.java port — FamilySearch publishes no Java source for these.

const NO_CHILDREN: ReadonlySet<string> = new Set(["NoChildren"]);
const COUPLE_NEVER_HAD_CHILDREN: ReadonlySet<string> = new Set(["CoupleNeverHadChildren"]);
const NO_COUPLE_RELATIONSHIPS: ReadonlySet<string> = new Set(["NoCoupleRelationships"]);
const STILLBIRTH: ReadonlySet<string> = new Set(["Stillbirth"]);
const BIRTHLIKE_OR_STILLBIRTH: ReadonlySet<string> = new Set([
  ...BIRTHLIKE_FACT_TYPES,
  ...STILLBIRTH,
]);

/**
 * True when the anchor has a fact of one of `types`, whether or not it
 * carries an `id`. `warningFactsOfPerson` (via `selfFactIds`) skips facts
 * with no id — that filter exists for attribution, not for deciding whether
 * the fact exists, so presence must not be decided through it.
 */
function hasSelfFactOfType(mob: Mob, types: ReadonlySet<string>): boolean {
  return mob.getFacts().some((f) => f.type !== undefined && types.has(f.type));
}

/** True when the relationship has a fact of one of `types` — `CoupleNeverHadChildren`
 *  lives on the Couple relationship, not on either person. */
function hasRelationshipFactOfType(
  rel: SimplifiedRelationship,
  types: ReadonlySet<string>,
): boolean {
  return (rel.facts ?? []).some((f) => f.type !== undefined && types.has(f.type));
}

/**
 * True when a ParentChild edge counts toward "this couple/person has a
 * child" for the No Children checks. Read at the spec's most-generous
 * interpretation: a couple (or person) marked as never having children can
 * still have raised an adopted, step, or foster child, so only a biological
 * or unspecified link contradicts the marker. `subtype` comes from
 * `gedcomx-convert.ts`'s `uriToSubtype`: undefined (a `BiologicalParent`
 * marker, or none), `"Adoptive"`, `"Step"`, `"Foster"`, or `"Guardian"`. A
 * tree fixture or a claim may still carry `"Biological"`, read the same as none.
 */
function isQualifyingParentChildEdge(rel: SimplifiedRelationship): boolean {
  return (
    rel.type === "ParentChild" &&
    (rel.subtype === undefined || rel.subtype === "Biological")
  );
}

/**
 * Every parent id → the set of that parent's qualifying children, built in
 * one pass over `relationships` so a marked-couple loop can look up a
 * shared child in O(1) instead of rescanning relationships per couple.
 */
function qualifyingChildrenByParent(mob: Mob): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const r of mob.tree.relationships ?? []) {
    if (!isQualifyingParentChildEdge(r) || r.parent === undefined || r.child === undefined) {
      continue;
    }
    let children = map.get(r.parent);
    if (!children) {
      children = new Set();
      map.set(r.parent, children);
    }
    children.add(r.child);
  }
  return map;
}

/** The qualifying parent ids of `childId`, in one pass over `relationships`. */
function qualifyingParentsOf(mob: Mob, childId: string): Set<string> {
  const out = new Set<string>();
  for (const r of mob.tree.relationships ?? []) {
    if (!isQualifyingParentChildEdge(r) || r.parent === undefined || r.child !== childId) {
      continue;
    }
    out.add(r.parent);
  }
  return out;
}

/**
 * A child qualifying under BOTH p1 and p2 (a shared child of the couple)
 * that also resolves to an actual person. Keeps scanning past a shared
 * child id that is missing from `persons[]` (a dangling reference) instead
 * of giving up on the first structurally-shared id.
 */
function coupleSharedChild(
  personIds: ReadonlySet<string>,
  childrenByParent: Map<string, Set<string>>,
  p1: string,
  p2: string,
): string | undefined {
  const c1 = childrenByParent.get(p1);
  const c2 = childrenByParent.get(p2);
  if (!c1 || !c2) return undefined;
  const [smaller, larger] = c1.size <= c2.size ? [c1, c2] : [c2, c1];
  for (const childId of smaller) {
    if (larger.has(childId) && personIds.has(childId)) return childId;
  }
  return undefined;
}

/**
 * FamilySearch `person_quality` DELAYED_BURIAL. True when the earliest
 * possible Burial day is more than `days` days after the latest possible
 * Death day — exact Burial and exact Death types, and the conservative
 * `factDaysDiffLatestEarliest` pairing `hasBurialAfterDeath` uses, with the
 * two sets swapped. `imperfectDateFudgeDays` is left at 0 (the helper's
 * default): that pairing already takes the smallest gap the recorded dates
 * permit, so a year-only pair fires only when even that reading clears the
 * threshold. Null on either side → false. Using the *earliest* Burial means
 * an original burial plus a later reinterment does not fire.
 */
export function hasDelayedBurial(mob: Mob, days: number): boolean {
  const diff = factDaysDiffLatestEarliest(mob, DEATH, null, BURIAL, null);
  return diff !== null && diff > days;
}

interface NoChildrenConflictHit {
  view: "self" | "couple" | "parents";
  facts: WarningFact[];
  relatedPersonId?: string;
}

/**
 * The three FamilySearch views of NO_CHILDREN_CONFLICT: (a) the anchor's own
 * `NoChildren` fact contradicted by the anchor's own qualifying children;
 * (b) a `CoupleNeverHadChildren` fact on a Couple relationship the anchor
 * belongs to, contradicted by a qualifying child of both partners; (c) the
 * same couple fact on the anchor's OWN parents, contradicted by the anchor
 * itself being their qualifying child. Internal — the emitter re-uses this
 * to say which view fired; the exported predicate below only asks whether
 * any of the three did.
 */
function findNoChildrenConflict(mob: Mob): NoChildrenConflictHit | null {
  const childrenByParent = qualifyingChildrenByParent(mob);
  const personIds = new Set(
    mob
      .getAllPersons()
      .map((p) => p.id)
      .filter((id): id is string => id !== undefined),
  );
  const anchorChild = [...(childrenByParent.get(mob.anchorId) ?? [])].find((id) =>
    personIds.has(id),
  );
  if (anchorChild !== undefined && hasSelfFactOfType(mob, NO_CHILDREN)) {
    return {
      view: "self",
      facts: selfFactIds(mob, NO_CHILDREN),
      relatedPersonId: anchorChild,
    };
  }
  const anchorParents = qualifyingParentsOf(mob, mob.anchorId);
  for (const r of mob.tree.relationships ?? []) {
    if (r.type !== "Couple" || r.person1 === undefined || r.person2 === undefined) {
      continue;
    }
    if (!hasRelationshipFactOfType(r, COUPLE_NEVER_HAD_CHILDREN)) continue;
    const facts = warningFactsOfPerson(r, COUPLE_NEVER_HAD_CHILDREN);
    if (r.person1 === mob.anchorId || r.person2 === mob.anchorId) {
      const childId = coupleSharedChild(personIds, childrenByParent, r.person1, r.person2);
      if (childId) return { view: "couple", facts, relatedPersonId: childId };
    }
    if (anchorParents.has(r.person1) && anchorParents.has(r.person2)) {
      return { view: "parents", facts, relatedPersonId: r.person1 };
    }
  }
  return null;
}

export function __hasNoChildrenConflictForTests(mob: Mob): boolean {
  return findNoChildrenConflict(mob) !== null;
}

/**
 * FamilySearch `person_quality` NO_COUPLE_RELATIONSHIPS_CONFLICT. True when
 * the anchor has a `NoCoupleRelationships` fact and also has a spouse.
 */
export function hasNoCoupleRelationshipsConflict(mob: Mob): boolean {
  return hasSelfFactOfType(mob, NO_COUPLE_RELATIONSHIPS) && mob.getSpouses().length > 0;
}

interface StillbirthConflictHit {
  branch: "spouse" | "child" | "age";
  facts: WarningFact[];
  relatedPersonId?: string;
}

/**
 * The three ways a `Stillbirth` fact can conflict with an adult-life event:
 * (a) a spouse, or a marriage-like fact on the anchor; (b) a child — ANY
 * child, unfiltered by subtype, unlike the No Children checks above; (c)
 * living to at least age 1 under the most generous reading — the smallest
 * possible gap between the latest possible birth-like-or-Stillbirth day and
 * the earliest possible Death day is still >= 365 days. Internal, for the
 * same reason as `findNoChildrenConflict` above.
 */
function findStillbirthConflict(mob: Mob): StillbirthConflictHit | null {
  if (!hasSelfFactOfType(mob, STILLBIRTH)) return null;
  const spouse = mob.getSpouses().at(0);
  if (spouse || mob.marriageLikeFacts().length > 0) {
    return {
      branch: "spouse",
      facts: selfFactIds(mob, MARRIAGELIKE_FACT_TYPES),
      relatedPersonId: spouse?.id,
    };
  }
  const child = mob.getChildren().at(0);
  if (child) {
    return { branch: "child", facts: [], relatedPersonId: child.id };
  }
  const age = factDaysDiffLatestEarliest(mob, BIRTHLIKE_OR_STILLBIRTH, null, DEATH, null);
  if (age !== null && age >= 365) {
    return { branch: "age", facts: selfFactIds(mob, BIRTHLIKE_OR_STILLBIRTH, DEATH) };
  }
  return null;
}

export function __hasStillbirthConflictForTests(mob: Mob): boolean {
  return findStillbirthConflict(mob) !== null;
}

// ─── fact attribution helpers ───────────────────────────────────────────────
// Pure reads used only AFTER a predicate fires, to attach the specific facts a
// check examined (PersonWarning.facts) and — for relationship warnings — the
// contributing relative (relatedPersonId). They never change firing behavior.

/** Ids of the anchor's own facts in the given families (union, order-stable). */
function selfFactIds(
  mob: Mob,
  ...families: Array<ReadonlySet<string> | null>
): WarningFact[] {
  return unionFactIds(
    ...families.map((fam) => warningFactsOfPerson(mob.getPerson(), fam)),
  );
}

/**
 * Merge several fact lists, dropping duplicates while preserving first-seen
 * order. Deduped **by `id`**: entries are objects now, so reference identity
 * would keep two copies of the same fact reached from two families (a Death
 * fact is in both the death-like and burial-like sets, for instance).
 *
 * Exported for its own test — it is the one place in this rename where the
 * collection semantics change rather than the key name.
 */
export function unionFactIds(...lists: WarningFact[][]): WarningFact[] {
  const out: WarningFact[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const fact of list) {
      if (seen.has(fact.id)) continue;
      seen.add(fact.id);
      out.push(fact);
    }
  }
  return out;
}

/** Child with the earliest fact year in `types` (the one an earliest-* check keyed on). */
/** Child with the earliest fact year in `types`.
 *
 *  `bound` selects which end of each fact's date range is read before taking
 *  the minimum. A check that fires on a CERTAINTY must pass `"latest"`, or it
 *  names the child with the earliest *possible* date rather than the one that
 *  actually tripped it — which is how an age-14 message came to read "at most
 *  -10". Defaults to `"earliest"` so the checks that genuinely want the
 *  earliest-possible child are unchanged. */
function childWithEarliestYear(
  mob: Mob,
  types: ReadonlySet<string>,
  bound: "earliest" | "latest" = "earliest",
): SimplifiedPerson | undefined {
  let best: SimplifiedPerson | undefined;
  let bestYear: number | null = null;
  for (const c of mob.getChildren()) {
    const y = earliestYearOfPersonFacts(c, types, null, bound);
    if (y === null) continue;
    if (bestYear === null || y < bestYear) {
      bestYear = y;
      best = c;
    }
  }
  return best;
}

/** Child with the latest `latestBirthReadYear` (the one a latest-birth check
 *  keyed on), so a warning names the child that tripped it and not a sibling
 *  whose christening came later. */
function childWithLatestBirthRead(mob: Mob): SimplifiedPerson | undefined {
  let best: SimplifiedPerson | undefined;
  let bestYear: number | null = null;
  for (const c of mob.getChildren()) {
    const y = latestBirthReadYear(c);
    if (y === null) continue;
    if (bestYear === null || y > bestYear) {
      bestYear = y;
      best = c;
    }
  }
  return best;
}

/** Parent with the earliest fact year in `types`. */
function parentWithEarliestYear(
  mob: Mob,
  types: ReadonlySet<string>,
): SimplifiedPerson | undefined {
  let best: SimplifiedPerson | undefined;
  let bestYear: number | null = null;
  for (const p of mob.getParents()) {
    const y = earliestYearOfPersonFacts(p, types);
    if (y === null) continue;
    if (bestYear === null || y < bestYear) {
      bestYear = y;
      best = p;
    }
  }
  return best;
}

/**
 * facts (the matched relative's own facts in the given families) +
 * relatedPersonId (the relative's anchor id) for a relative-mob warning.
 */
function relativeMobContribution(
  rel: Mob,
  ...families: Array<ReadonlySet<string> | null>
): { facts: WarningFact[]; relatedPersonId: string } {
  return {
    facts: unionFactIds(
      ...families.map((fam) => warningFactsOfPerson(rel.getPerson(), fam)),
    ),
    relatedPersonId: rel.anchorId,
  };
}

/** facts + relatedPersonId contribution from a single relative (may be undefined). */
function relativeContribution(
  relative: SimplifiedPerson | undefined,
  types: ReadonlySet<string>,
  antiTypes: ReadonlySet<string> | null = null,
): { facts: WarningFact[]; relatedPersonId?: string } {
  if (!relative) return { facts: [] };
  const contribution: { facts: WarningFact[]; relatedPersonId?: string } = {
    facts: warningFactsOfPerson(relative, types, antiTypes),
  };
  if (relative.id !== undefined) contribution.relatedPersonId = relative.id;
  return contribution;
}

/** The facts `latestBirthReadYear` reads for `child`: what a latest-birth warning
 *  cites. A christening the check set aside is not cited, since the citation is
 *  what the researcher acts on and the gate keys a warning on its fact ids. */
function latestBirthReadContribution(
  child: SimplifiedPerson | undefined,
): { facts: WarningFact[]; relatedPersonId?: string } {
  return relativeContribution(child, BIRTHLIKE_FACT_TYPES, child ? birthReadExclusions(child) : null);
}

// ─── Warning emitters (predicate + tag → PersonWarning) ─────────────────────
// One per check, mirroring the if-block pattern in Java's
// calculateFinalWarnings (warnings.java:78–570). Each returns null when the
// predicate doesn't fire; a single PersonWarning when it does. The TS
// PersonWarning carries the Java tag in `issueType` plus a human-readable
// `message` for our UI (Java doesn't carry messages, only tags).

function checkHasEventBeforeBirth(mob: Mob): PersonWarning | null {
  if (!hasEventBeforeBirth(mob, 365 * 2)) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_EVENT_BEFORE_BIRTH_365_2,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    // Trigger spans "any event" (earliest self fact) vs the latest birth-like
    // fact — so the examined set is every self fact.
    facts: selfFactIds(mob, null),
    message:
      "An event is dated more than 2 years before this person's latest birth-like fact.",
  };
}

function checkEarliestChildBirthToBirthMale14(
  mob: Mob,
): PersonWarning | null {
  if (mob.getGender() !== "Male") return null;
  if (!earliestChildBirthToBirth(mob, 14)) return null;

  // The LATEST bound on both, matching the predicate that fired: reading the
  // child at its earliest possible date makes the age in this message the
  // smallest one consistent with the data rather than the one that tripped it.
  const earliestChildBirth = earliestYearOfChildFacts(
    mob,
    BIRTHLIKE_FACT_TYPES,
    null,
    "latest",
  );
  const earliestBirth = earliestYearOfSelfFacts(mob, BIRTHLIKE_FACT_TYPES);
  // Non-null here because the predicate would have returned false otherwise.
  const ageAtEarliestChildBirth = earliestChildBirth! - earliestBirth!;

  const child = childWithEarliestYear(mob, BIRTHLIKE_FACT_TYPES, "latest");
  const childC = relativeContribution(child, BIRTHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: EARLIEST_CHILD_BIRTH_TO_BIRTH_MALE_14,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(selfFactIds(mob, BIRTHLIKE_FACT_TYPES), childC.facts),
    ...(childC.relatedPersonId
      ? { relatedPersonId: childC.relatedPersonId }
      : {}),
    message: `Earliest child was born when this person was at most ${ageAtEarliestChildBirth}, which is normally before fatherhood age (14).`,
  };
}

/** The female lower bound (issue #2007). Gender gate copied from
 *  `checkLatestChildBirthToBirthFemale45`; the predicate and the age arithmetic are
 *  the male check's, because that is the check sharing `earliestChildBirthToBirth`.
 *  `checkLatestChildBirthToBirthFemale45` computes a LATEST-child age, which is the
 *  wrong arithmetic here. Double-firing with `earliestChildBirthToBirth12` is by
 *  design — the family already does it for the male pair. */
function checkEarliestChildBirthToBirthFemale14(
  mob: Mob,
): PersonWarning | null {
  if (mob.getGender() !== "Female") return null;
  if (!earliestChildBirthToBirth(mob, 14)) return null;

  // The LATEST bound on both, matching the predicate that fired: reading the
  // child at its earliest possible date makes the age in this message the
  // smallest one consistent with the data rather than the one that tripped it.
  const earliestChildBirth = earliestYearOfChildFacts(
    mob,
    BIRTHLIKE_FACT_TYPES,
    null,
    "latest",
  );
  const earliestBirth = earliestYearOfSelfFacts(mob, BIRTHLIKE_FACT_TYPES);
  // Non-null here because the predicate would have returned false otherwise.
  const ageAtEarliestChildBirth = earliestChildBirth! - earliestBirth!;

  const child = childWithEarliestYear(mob, BIRTHLIKE_FACT_TYPES, "latest");
  const childC = relativeContribution(child, BIRTHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: EARLIEST_CHILD_BIRTH_TO_BIRTH_FEMALE_14,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(selfFactIds(mob, BIRTHLIKE_FACT_TYPES), childC.facts),
    ...(childC.relatedPersonId
      ? { relatedPersonId: childC.relatedPersonId }
      : {}),
    message: `Earliest child was born when this person was at most ${ageAtEarliestChildBirth}, which is normally before motherhood age (14).`,
  };
}

function checkHasEventAfterDeath(mob: Mob): PersonWarning | null {
  if (!hasEventAfterDeath(mob, 365)) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_EVENT_AFTER_DEATH_1,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    // Trigger spans the latest death-like fact vs the latest self fact of any
    // type — the examined set is every self fact.
    facts: selfFactIds(mob, null),
    message:
      "An event is dated more than 1 year after this person's latest death-like fact.",
  };
}

function checkHasAgeRangeGreaterThan120(mob: Mob): PersonWarning | null {
  if (!hasAgeRangeGreaterThan(mob, 120)) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_AGE_RANGE_GREATER_THAN_120,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: selfFactIds(mob, BIRTHLIKE_FACT_TYPES, DEATHLIKE_FACT_TYPES),
    message:
      "This person's lifespan is greater than 120 years, which is implausible.",
  };
}

function checkHasBurialAfterDeath31(mob: Mob): PersonWarning | null {
  if (!hasBurialAfterDeath(mob, 31)) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_BURIAL_AFTER_DEATH_31,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: selfFactIds(mob, BURIAL, DEATH),
    message:
      "The latest possible Burial is more than 31 days before the earliest possible Death, which is unusual.",
  };
}

/**
 * Every child CERTAINLY born by the anchor's age `cutoff` — each child read at
 * the minimum of its birth-like facts' LATEST years, the anchor at its
 * earliest. Same two bounds `earliestChildBirthToBirth` uses, applied per
 * child instead of collapsed to the earliest one.
 *
 * Exists because a single warning per parent cannot say WHICH child is
 * impossible, and the write gate subtracts on a key that includes the child.
 * With one warning keyed on whichever child happened to sort first, adding a
 * second impossible child changed the key and read as introduced, while adding
 * one whose key the parent already carried read as pre-existing and LANDED.
 * Both were measured; the second is a real shape in the corpus
 * (`elisabetha-sugecz-parents`: a mother born 1810 with children born 1816,
 * 1820 and 1821).
 */
function childrenBornByAnchorAge(mob: Mob, cutoff: number): SimplifiedPerson[] {
  const selfBirth = earliestYearOfSelfFacts(mob, BIRTHLIKE_FACT_TYPES);
  if (selfBirth === null) return [];
  return mob.getChildren().filter((child) => {
    const y = earliestYearOfPersonFacts(
      child,
      BIRTHLIKE_FACT_TYPES,
      null,
      "latest",
    );
    return y !== null && y - selfBirth <= cutoff;
  });
}

/** One warning per impossible child, not one per parent — see
 *  `childrenBornByAnchorAge`. */
function checkEarliestChildBirthToBirth12(mob: Mob): PersonWarning[] {
  return childrenBornByAnchorAge(mob, 12).map((child) => {
    const childC = relativeContribution(child, BIRTHLIKE_FACT_TYPES);
    return {
      scoreType: COHERENCE,
      issueType: EARLIEST_CHILD_BIRTH_TO_BIRTH_12,
      severity: "implausible" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: unionFactIds(selfFactIds(mob, BIRTHLIKE_FACT_TYPES), childC.facts),
      ...(childC.relatedPersonId
        ? { relatedPersonId: childC.relatedPersonId }
        : {}),
      message:
        "This person appears to have had a child at age 12 or younger, which is normally before childbearing years.",
    };
  });
}

function checkDeathRangeGreaterThan2(mob: Mob): PersonWarning | null {
  if (!deathRangeGreaterThan(mob, 2)) return null;
  return {
    scoreType: COHERENCE,
    issueType: DEATH_RANGE_GREATER_THAN_2,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: selfFactIds(mob, DEATHLIKE_FACT_TYPES),
    message:
      "This person's death-like dates span more than 2 years — likely unreconciled conflicting records.",
  };
}

function checkHasLateMarriage90(mob: Mob): PersonWarning | null {
  if (!hasLateMarriage(mob, 90)) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_LATE_MARRIAGE_90,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    // The marriage that fired this is on the Couple edge, so cite it too.
    // These tags refuse writes, and a refusal hands the agent this list: being
    // told "married more than 90 years after birth" while shown only a birth
    // leaves nothing to check. Citing it changes the warning id, which is built
    // from the fact ids — the same way a person-level marriage already behaves.
    facts: unionFactIds(
      selfFactIds(mob, BIRTHLIKE_FACT_TYPES, MARRIAGELIKE_FACT_TYPES),
      warningFactsOfPerson({ facts: mob.coupleFacts() }, MARRIAGELIKE_FACT_TYPES),
    ),
    message:
      "This person appears to have married more than 90 years after their birth, which is biologically unusual.",
  };
}

function checkHasEarlyMarriage14(mob: Mob): PersonWarning | null {
  if (!hasEarlyMarriage(mob, 14)) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_EARLY_MARRIAGE_14,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    // The marriage that fired this is on the Couple edge, so cite it too.
    // These tags refuse writes, and a refusal hands the agent this list: being
    // told "married before age 14" while shown only a birth leaves nothing to
    // check. Citing it changes the warning id, which is built from the fact
    // ids — the same way a person-level marriage already behaves.
    facts: unionFactIds(
      selfFactIds(mob, BIRTHLIKE_FACT_TYPES, MARRIAGELIKE_FACT_TYPES),
      warningFactsOfPerson({ facts: mob.coupleFacts() }, MARRIAGELIKE_FACT_TYPES),
    ),
    message:
      "This person appears to have married before age 14, which is unusual.",
  };
}

function checkLatestChildBirthToBirth80(mob: Mob): PersonWarning | null {
  if (!latestChildBirthToBirth(mob, 80)) return null;
  const child = childWithLatestBirthRead(mob);
  const childC = latestBirthReadContribution(child);
  return {
    scoreType: COHERENCE,
    issueType: LATEST_CHILD_BIRTH_TO_BIRTH_80,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(selfFactIds(mob, BIRTHLIKE_FACT_TYPES), childC.facts),
    ...(childC.relatedPersonId
      ? { relatedPersonId: childC.relatedPersonId }
      : {}),
    message:
      "A child of this person was born 80 or more years after this person's birth, which is implausible.",
  };
}

function checkTooManyChildren18(mob: Mob): PersonWarning | null {
  if (!tooManyChildren(mob, 18)) return null;
  return {
    scoreType: COHERENCE,
    issueType: TOO_MANY_CHILDREN_18,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    message:
      "This person has 18 or more children recorded — possible in real life but rare enough to verify.",
  };
}

function checkTooManyFathers2(mob: Mob): PersonWarning | null {
  if (!tooManyFathers(mob)) return null;
  return {
    scoreType: COHERENCE,
    issueType: TOO_MANY_FATHERS_2,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    message:
      "This person has 2 or more male parents recorded — each person should have at most one biological father.",
  };
}

function checkTooManyMothers2(mob: Mob): PersonWarning | null {
  if (!tooManyMothers(mob)) return null;
  return {
    scoreType: COHERENCE,
    issueType: TOO_MANY_MOTHERS_2,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    message:
      "This person has 2 or more female parents recorded — each person should have at most one biological mother.",
  };
}

function checkHasBlankName(mob: Mob): PersonWarning | null {
  if (!hasBlankName(mob)) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_BLANK_NAME,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    message:
      "This person has a blank given name or surname, which suggests an incomplete record.",
  };
}

function checkLatestChildBirthToBirthFemale45(
  mob: Mob,
): PersonWarning | null {
  if (mob.getGender() !== "Female") return null;
  if (!latestChildBirthToBirth(mob, 45)) return null;
  const child = childWithLatestBirthRead(mob);
  const childC = latestBirthReadContribution(child);
  return {
    scoreType: COHERENCE,
    issueType: LATEST_CHILD_BIRTH_TO_BIRTH_FEMALE_45,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(selfFactIds(mob, BIRTHLIKE_FACT_TYPES), childC.facts),
    ...(childC.relatedPersonId
      ? { relatedPersonId: childC.relatedPersonId }
      : {}),
    message:
      "This person (female) had a child 45 or more years after her own birth, which is biologically unusual.",
  };
}

function checkHasDeathAfterChildBirth90(mob: Mob): PersonWarning | null {
  if (!hasDeathMoreThanNYearsAfterEarliestChildBirth(mob, 90)) return null;
  const child = childWithEarliestYear(mob, BIRTHLIKE_FACT_TYPES);
  const childC = relativeContribution(child, BIRTHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: HAS_DEATH_AFTER_CHILD_BIRTH_90,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(selfFactIds(mob, DEATHLIKE_FACT_TYPES), childC.facts),
    ...(childC.relatedPersonId
      ? { relatedPersonId: childC.relatedPersonId }
      : {}),
    message:
      "This person died more than 90 years after their earliest child's birth, an implausibly long post-parenthood lifespan.",
  };
}

function checkHasChildDeathAfterParentBirth200(
  mob: Mob,
): PersonWarning | null {
  if (!hasDeathMoreThanNYearsAfterEarliestParentBirth(mob, 200)) return null;
  const parent = parentWithEarliestYear(mob, BIRTHLIKE_FACT_TYPES);
  const parentC = relativeContribution(parent, BIRTHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: HAS_CHILD_DEATH_AFTER_PARENT_BIRTH_200,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(selfFactIds(mob, DEATHLIKE_FACT_TYPES), parentC.facts),
    ...(parentC.relatedPersonId
      ? { relatedPersonId: parentC.relatedPersonId }
      : {}),
    message:
      "This person died more than 200 years after a parent's birth, which is biologically impossible.",
  };
}

function checkMissingFactsAndRelatives(mob: Mob): PersonWarning | null {
  if (!missingFactsAndRelatives(mob)) return null;
  return {
    scoreType: COHERENCE,
    issueType: MISSING_FACTS_AND_RELATIVES,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    message:
      "This person has no facts (other than GenderChange) and no relatives — likely an unfinished stub record.",
  };
}

function checkChildBirthRange40(mob: Mob): PersonWarning | null {
  if (!childBirthLikeRange(mob, 40)) return null;
  // The span is between two children (earliest + latest birth) — attach both
  // contributing children's birth-like facts. Two relatives, so relatedPersonId
  // is left unset.
  const earliest = childWithEarliestYear(mob, BIRTHLIKE_FACT_TYPES);
  const latest = childWithLatestBirthRead(mob);
  return {
    scoreType: COHERENCE,
    issueType: CHILD_BIRTH_RANGE_40,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      relativeContribution(earliest, BIRTHLIKE_FACT_TYPES).facts,
      latestBirthReadContribution(latest).facts,
    ),
    message:
      "The span between this person's earliest and latest child births is 40 or more years, which is implausible for a single parent.",
  };
}

function checkEarliestChildMarriageToBirth30(
  mob: Mob,
): PersonWarning | null {
  if (!earliestChildMarriageToBirth(mob, 30)) return null;
  const child = childWithEarliestYear(mob, MARRIAGELIKE_FACT_TYPES);
  const childC = relativeContribution(child, MARRIAGELIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: EARLIEST_CHILD_MARRIAGE_TO_BIRTH_30,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(selfFactIds(mob, BIRTHLIKE_FACT_TYPES), childC.facts),
    ...(childC.relatedPersonId
      ? { relatedPersonId: childC.relatedPersonId }
      : {}),
    message:
      "A child of this person married before this person reached age 30, which suggests an unusually young parenthood.",
  };
}

function checkLatestChildBirthToMarriage35(
  mob: Mob,
): PersonWarning | null {
  if (!latestChildBirthToMarriage(mob, 35)) return null;
  const child = childWithLatestBirthRead(mob);
  const childC = latestBirthReadContribution(child);
  return {
    scoreType: COHERENCE,
    issueType: LATEST_CHILD_BIRTH_TO_MARRIAGE_35,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      selfFactIds(mob, MARRIAGELIKE_FACT_TYPES),
      childC.facts,
    ),
    ...(childC.relatedPersonId
      ? { relatedPersonId: childC.relatedPersonId }
      : {}),
    message:
      "A child was born 35 or more years after this person's latest marriage — suggests a record error or wrong relationship.",
  };
}

function checkHasYoungSpouse15(mob: Mob): PersonWarning | null {
  if (!hasYoungSpouse(mob, 15)) return null;
  // Re-find the specific spouse the predicate keyed on (same lifespan test),
  // so we can attach its facts and id.
  let spouse: SimplifiedPerson | undefined;
  for (const s of mob.getSpouses()) {
    const earliestBirth = earliestYearOfPersonFacts(s, BIRTHLIKE_FACT_TYPES);
    const latestDeath = latestYearOfPersonFacts(s, DEATHLIKE_FACT_TYPES);
    if (earliestBirth === null || latestDeath === null) continue;
    if (latestDeath - earliestBirth < 15) {
      spouse = s;
      break;
    }
  }
  const spouseC = spouse
    ? {
        facts: unionFactIds(
          warningFactsOfPerson(spouse, BIRTHLIKE_FACT_TYPES),
          warningFactsOfPerson(spouse, DEATHLIKE_FACT_TYPES),
        ),
        relatedPersonId: spouse.id,
      }
    : { facts: [] as WarningFact[], relatedPersonId: undefined };
  return {
    scoreType: COHERENCE,
    issueType: HAS_YOUNG_SPOUSE_15,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: spouseC.facts,
    ...(spouseC.relatedPersonId
      ? { relatedPersonId: spouseC.relatedPersonId }
      : {}),
    message:
      "A spouse of this person died before age 15, suggesting an early-childhood marriage record that warrants scrutiny.",
  };
}

function checkHasChristeningBeforeBirth(mob: Mob): PersonWarning | null {
  if (!hasChristeningBeforeBirth(mob)) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_CHRISTENING_BEFORE_BIRTH,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: selfFactIds(mob, CHRISTENING, BIRTH),
    message:
      "This person's Christening is dated before their Birth — a date impossibility.",
  };
}

function checkHasEventBeforeChristening365_3(
  mob: Mob,
): PersonWarning | null {
  if (!hasEventBeforeChristening(mob, 365 * 3)) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_EVENT_BEFORE_CHRISTENING_365_3,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    // Christening/Baptism (the late anchor) + every earlier event the check
    // considers (any self fact except Birth / EventRegistration).
    facts: unionFactIds(
      warningFactsOfPerson(mob.getPerson(), CHRISTENING_AND_BAPTISM),
      warningFactsOfPerson(mob.getPerson(), null, BIRTH_AND_EVENT_REGISTRATION),
    ),
    message:
      "An event is dated more than 3 years before this person's Christening / Baptism, which is implausible.",
  };
}

function checkTooManyBirthDates2(mob: Mob): PersonWarning | null {
  if (!tooManyBirthDates(mob, 2)) return null;
  return {
    scoreType: COHERENCE,
    issueType: TOO_MANY_BIRTH_DATES_2,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: selfFactIds(mob, BIRTH),
    message:
      "This person has 2 or more distinct Birth dates more than 30 days apart — unreconciled conflicting records.",
  };
}

function checkTooManyDeathDates2(mob: Mob): PersonWarning | null {
  if (!tooManyDeathDates(mob, 14, 2)) return null;
  return {
    scoreType: COHERENCE,
    issueType: TOO_MANY_DEATH_DATES_2,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: selfFactIds(mob, DEATH),
    message:
      "This person has 2 or more distinct Death dates more than 14 days apart — unreconciled conflicting records.",
  };
}

function checkHasBurialBeforeDeath(mob: Mob): PersonWarning | null {
  if (!hasBurialBeforeDeath(mob)) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_BURIAL_BEFORE_DEATH,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: selfFactIds(mob, BURIAL, DEATH),
    message:
      "This person's Burial is dated before their Death — a date impossibility.",
  };
}

// The four self emitters below report one warning per posthumous child, not
// one per parent — see `childrenBornAfterDeath`.
function checkHasDeathBeforeChildBirth30_10(mob: Mob): PersonWarning[] {
  if (mob.getGender() !== "Male") return [];
  return childrenBornAfterDeath(mob, 300, DEATH, BIRTH).map((child) => {
    const childC = relativeContribution(child, BIRTH);
    return {
      scoreType: COHERENCE,
      issueType: HAS_DEATH_BEFORE_CHILD_BIRTH_30_10,
      severity: "contradiction" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: unionFactIds(selfFactIds(mob, DEATH), childC.facts),
      ...(childC.relatedPersonId
        ? { relatedPersonId: childC.relatedPersonId }
        : {}),
      message:
        "This person (male) died more than 300 days before a child's recorded Birth, which is biologically impossible.",
    };
  });
}

function checkHasDeathBeforeChildBirth365_2(mob: Mob): PersonWarning[] {
  if (mob.getGender() !== "Male") return [];
  return childrenBornAfterDeath(
    mob, 365 * 2, DEATHLIKE_FACT_TYPES, BIRTHLIKE_FACT_TYPES,
  ).map((child) => {
    const childC = relativeContribution(child, BIRTHLIKE_FACT_TYPES);
    return {
      scoreType: COHERENCE,
      issueType: HAS_DEATH_BEFORE_CHILD_BIRTH_365_2,
      severity: "contradiction" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: unionFactIds(selfFactIds(mob, DEATHLIKE_FACT_TYPES), childC.facts),
      ...(childC.relatedPersonId
        ? { relatedPersonId: childC.relatedPersonId }
        : {}),
      message:
        "This person (male) died more than 2 years before a child's earliest birth-like fact, which is implausible.",
    };
  });
}

function checkHasDeathBeforeChildBirthFemale2(mob: Mob): PersonWarning[] {
  if (mob.getGender() !== "Female") return [];
  return childrenBornAfterDeath(mob, 2, DEATH, BIRTH).map((child) => {
    const childC = relativeContribution(child, BIRTH);
    return {
      scoreType: COHERENCE,
      issueType: HAS_DEATH_BEFORE_CHILD_BIRTH_FEMALE_2,
      severity: "contradiction" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: unionFactIds(selfFactIds(mob, DEATH), childC.facts),
      ...(childC.relatedPersonId
        ? { relatedPersonId: childC.relatedPersonId }
        : {}),
      message:
        "This person (female) died more than 2 days before a child's recorded Birth — physically impossible.",
    };
  });
}

function checkHasDeathBeforeChildBirthFemale365(mob: Mob): PersonWarning[] {
  if (mob.getGender() !== "Female") return [];
  return childrenBornAfterDeath(
    mob, 365, DEATHLIKE_FACT_TYPES, BIRTHLIKE_FACT_TYPES,
  ).map((child) => {
    const childC = relativeContribution(child, BIRTHLIKE_FACT_TYPES);
    return {
      scoreType: COHERENCE,
      issueType: HAS_DEATH_BEFORE_CHILD_BIRTH_FEMALE_365,
      severity: "contradiction" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: unionFactIds(selfFactIds(mob, DEATHLIKE_FACT_TYPES), childC.facts),
      ...(childC.relatedPersonId
        ? { relatedPersonId: childC.relatedPersonId }
        : {}),
      message:
        "This person (female) died more than 1 year before a child's earliest birth-like fact, which is implausible.",
    };
  });
}

// ─── Self emitters that needed new predicates (childMarriage*, hasDiffSurname*) ──

function checkChildMarriageToMarriage15(mob: Mob): PersonWarning | null {
  const child = childMarriedWithin(mob, 15);
  if (!child) return null;
  const childC = relativeContribution(child, MARRIAGELIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: CHILD_MARRIAGE_TO_MARRIAGE_15,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      selfFactIds(mob, MARRIAGELIKE_FACT_TYPES),
      childC.facts,
    ),
    ...(childC.relatedPersonId
      ? { relatedPersonId: childC.relatedPersonId }
      : {}),
    message:
      "A child of this person married within 15 years of this person's earliest marriage, suggesting this person had that child very young.",
  };
}

function checkHasDiffSurnameMale(mob: Mob): PersonWarning | null {
  // Java gates this on Male anchor (warnings.java:544).
  if (mob.getGender() !== "Male") return null;
  if (!hasDiffSurname(mob)) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_DIFF_SURNAME_MALE,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    message:
      "This person (male) has at least one surname that doesn't match the others, suggesting conflated identities.",
  };
}

// ─── Self emitters for the four FamilySearch person_quality checks ─────────
// Each reads only the anchor's own facts and one-hop relationships — no
// relatives* variant.

function checkHasDelayedBurial365(mob: Mob): PersonWarning | null {
  if (!hasDelayedBurial(mob, DELAYED_BURIAL_DAYS)) return null;
  const earliestBurial = earliestDayOfSelfFacts(mob, BURIAL);
  const latestBurial = latestDayOfSelfFacts(mob, BURIAL);
  const earliestDeath = earliestDayOfSelfFacts(mob, DEATH);
  const latestDeath = latestDayOfSelfFacts(mob, DEATH);
  // Non-null here because the predicate would have returned false otherwise.
  // A day count is only meaningful when both sides resolve to a single exact
  // day — a range (e.g. "Bef 1870", or any year-only/month-year date) is
  // capped by getDayRange, and stating a count derived from that cap would
  // read as more precise than the data supports.
  const exact = earliestBurial === latestBurial && earliestDeath === latestDeath;
  const message = exact
    ? `The burial date is ${earliestBurial! - latestDeath!} days after the death date, more than the ${DELAYED_BURIAL_DAYS}-day threshold — burial usually happens within days of death.`
    : `The burial is dated more than ${DELAYED_BURIAL_DAYS} days after the death date — burial usually happens within days of death.`;
  return {
    scoreType: COHERENCE,
    issueType: HAS_DELAYED_BURIAL_365,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: selfFactIds(mob, BURIAL, DEATH),
    message,
  };
}

function checkHasNoChildrenConflict(mob: Mob): PersonWarning | null {
  const hit = findNoChildrenConflict(mob);
  if (!hit) return null;
  const message =
    hit.view === "self"
      ? 'This person has children but has a fact listed as "No Children."'
      : hit.view === "couple"
        ? 'This person and a spouse have a child together, but have a fact listed as "No Children."'
        : 'This person was born to a couple who have a fact listed as "No Children."';
  return {
    scoreType: COHERENCE,
    issueType: HAS_NO_CHILDREN_CONFLICT,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: hit.facts,
    ...(hit.relatedPersonId ? { relatedPersonId: hit.relatedPersonId } : {}),
    message,
  };
}

function checkHasNoCoupleRelationshipsConflict(mob: Mob): PersonWarning | null {
  if (!hasNoCoupleRelationshipsConflict(mob)) return null;
  const spouse = mob.getSpouses().at(0);
  return {
    scoreType: COHERENCE,
    issueType: HAS_NO_COUPLE_RELATIONSHIPS_CONFLICT,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: selfFactIds(mob, NO_COUPLE_RELATIONSHIPS),
    ...(spouse?.id ? { relatedPersonId: spouse.id } : {}),
    message:
      'This person has one or more couple relationships but has a fact listed as "No Couple Relationships."',
  };
}

function checkHasStillbirthConflict(mob: Mob): PersonWarning | null {
  const hit = findStillbirthConflict(mob);
  if (!hit) return null;
  const message =
    hit.branch === "spouse"
      ? "This person is marked as stillborn but has a spouse or marriage recorded."
      : hit.branch === "child"
        ? "This person is marked as stillborn but has a child recorded."
        : "This person is marked as stillborn but lived to at least age 1.";
  return {
    scoreType: COHERENCE,
    issueType: HAS_STILLBIRTH_CONFLICT,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(selfFactIds(mob, STILLBIRTH), hit.facts),
    ...(hit.relatedPersonId ? { relatedPersonId: hit.relatedPersonId } : {}),
    message,
  };
}

// ─── Relative-mob emitters ─────────────────────────────────────────────────
// Java parity for warnings.java:188-556 — the `relatives*` / `maleRelatives*`
// / `femaleRelatives*` checks. Two emission shapes:
//
//   - anyMatch flavor — emit ONE warning anchored on `mob.anchorId` when
//     at least one relative's predicate fires (e.g. `anyMatch(... > 2)`).
//   - per-relative flavor — emit a separate warning per failing relative,
//     each anchored on the relative's id (Java does this for the three
//     per-relative `for` loops in calculateFinalWarnings).
//
// The orchestrator builds the relative-mob list once via `getRelativeMobs`
// and passes it (plus male/female sub-filters) to each emitter.

function checkRelativesDeathRangeGreaterThan2(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => deathRangeGreaterThan(r, 2));
  if (!rel) return null;
  const c = relativeMobContribution(rel, DEATHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_DEATH_RANGE_GREATER_THAN_2,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: c.facts,
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person has a death-date range greater than 2 years, suggesting unreconciled death records.",
  };
}

function checkRelativesEarliestChildBirthToBirth12(
  relativeMobs: Mob[],
): PersonWarning[] {
  const out: PersonWarning[] = [];
  for (const rel of relativeMobs) {
    // One per impossible child of this relative, matching the self form.
    for (const child of childrenBornByAnchorAge(rel, 12)) {
    const childC = relativeContribution(child, BIRTHLIKE_FACT_TYPES);
    out.push({
      scoreType: COHERENCE,
      issueType: RELATIVES_EARLIEST_CHILD_BIRTH_TO_BIRTH_12,
      severity: "implausible",
      personId: rel.anchorId,
      personName: getPersonName(rel.getPerson()),
      facts: unionFactIds(
        warningFactsOfPerson(rel.getPerson(), BIRTHLIKE_FACT_TYPES),
        childC.facts,
      ),
      ...(childC.relatedPersonId
        ? { relatedPersonId: childC.relatedPersonId }
        : {}),
      message:
        "This person had a child before age 12, which is biologically implausible.",
    });
    }
  }
  return out;
}

function checkRelativesHasEventBeforeChristening365_3(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => hasEventBeforeChristening(r, 365 * 3));
  if (!rel) return null;
  const c = relativeMobContribution(
    rel,
    CHRISTENING_AND_BAPTISM,
    null,
  );
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_HAS_EVENT_BEFORE_CHRISTENING_365_3,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: c.facts,
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person has an event dated more than 3 years before their christening, which is implausible.",
  };
}

function checkMaleRelativesEarliestChildBirthToBirth14(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const males = relativeMobs.filter((r) => r.getGender() === "Male");
  const rel = males.find((r) => earliestChildBirthToBirth(r, 14));
  if (!rel) return null;
  const child = childWithEarliestYear(rel, BIRTHLIKE_FACT_TYPES, "latest");
  const c = relativeMobContribution(rel, BIRTHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: MALE_RELATIVES_EARLIEST_CHILD_BIRTH_TO_BIRTH_14,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      c.facts,
      relativeContribution(child, BIRTHLIKE_FACT_TYPES).facts,
    ),
    relatedPersonId: c.relatedPersonId,
    message:
      "A male relative of this person had a child before age 14, which is normally before fatherhood age.",
  };
}

/** The relative-mob twin of `checkEarliestChildBirthToBirthFemale14` (issue #2007).
 *  Every check in this family has a twin and a missing one is silent, so this is
 *  wired in `calculateWarnings`'s relative block beside the male mirror. */
function checkFemaleRelativesEarliestChildBirthToBirth14(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const females = relativeMobs.filter((r) => r.getGender() === "Female");
  const rel = females.find((r) => earliestChildBirthToBirth(r, 14));
  if (!rel) return null;
  const child = childWithEarliestYear(rel, BIRTHLIKE_FACT_TYPES, "latest");
  const c = relativeMobContribution(rel, BIRTHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: FEMALE_RELATIVES_EARLIEST_CHILD_BIRTH_TO_BIRTH_14,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      c.facts,
      relativeContribution(child, BIRTHLIKE_FACT_TYPES).facts,
    ),
    relatedPersonId: c.relatedPersonId,
    message:
      "A female relative of this person had a child before age 14, which is normally before motherhood age.",
  };
}

function checkFemaleRelativesLatestChildBirthToBirth45(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const females = relativeMobs.filter((r) => r.getGender() === "Female");
  const rel = females.find((r) => latestChildBirthToBirth(r, 45));
  if (!rel) return null;
  const child = childWithLatestBirthRead(rel);
  const c = relativeMobContribution(rel, BIRTHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: FEMALE_RELATIVES_LATEST_CHILD_BIRTH_TO_BIRTH_45,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      c.facts,
      latestBirthReadContribution(child).facts,
    ),
    relatedPersonId: c.relatedPersonId,
    message:
      "A female relative of this person had a child after age 45, which is biologically unusual.",
  };
}

// ─── Tier A — relative date-sequence emitters ────────────────────────────────
// Each uses the anyMatch pattern: if any relative trips the existing
// self-checker, emit one warning anchored on the focal person (mob.anchorId).
// Mirrors Java MobWarnings lines 651-674.

function checkRelativesHasEventAfterDeath1(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => hasEventAfterDeath(r, 365));
  if (!rel) return null;
  const c = relativeMobContribution(rel, null);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_HAS_EVENT_AFTER_DEATH_1,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: c.facts,
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person has an event dated more than 1 year after their death.",
  };
}

function checkRelativesHasEventBeforeBirth365_2(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => hasEventBeforeBirth(r, 365 * 2));
  if (!rel) return null;
  const c = relativeMobContribution(rel, null);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_HAS_EVENT_BEFORE_BIRTH_365_2,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: c.facts,
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person has an event dated more than 2 years before their birth.",
  };
}

function checkRelativesHasEarlyMarriage14(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => hasEarlyMarriage(r, 14));
  if (!rel) return null;
  const c = relativeMobContribution(
    rel,
    BIRTHLIKE_FACT_TYPES,
    MARRIAGELIKE_FACT_TYPES,
  );
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_HAS_EARLY_MARRIAGE_14,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: c.facts,
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person appears to have married before age 14.",
  };
}

function checkRelativesHasLateMarriage90(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => hasLateMarriage(r, 90));
  if (!rel) return null;
  const c = relativeMobContribution(
    rel,
    BIRTHLIKE_FACT_TYPES,
    MARRIAGELIKE_FACT_TYPES,
  );
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_HAS_LATE_MARRIAGE_90,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: c.facts,
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person appears to have married more than 90 years after their birth.",
  };
}

function checkRelativesHasBurialBeforeDeath(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => hasBurialBeforeDeath(r));
  if (!rel) return null;
  const c = relativeMobContribution(rel, BURIAL, DEATH);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_HAS_BURIAL_BEFORE_DEATH,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: c.facts,
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person has a Burial dated before their Death — a date impossibility.",
  };
}

function checkRelativesHasBurialAfterDeath31(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => hasBurialAfterDeath(r, 31));
  if (!rel) return null;
  const c = relativeMobContribution(rel, BURIAL, DEATH);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_HAS_BURIAL_AFTER_DEATH_31,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: c.facts,
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative's latest possible Burial is more than 31 days before their earliest possible Death.",
  };
}

// ─── Tier B — self emitters ──────────────────────────────────────────────────

function checkMissingSurnames(mob: Mob): PersonWarning | null {
  if (!missingSurnames(mob)) return null;
  return {
    scoreType: COHERENCE,
    issueType: MISSING_SURNAMES,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    message:
      "This person has no recorded surname, which makes it hard to distinguish from same-given-name individuals.",
  };
}

function checkMissingGivenNamesWithoutExactBirthLikeDate(
  mob: Mob,
): PersonWarning | null {
  if (!missingGivenNames(mob)) return null;
  if (hasExactBirthLikeDates(mob)) return null;
  return {
    scoreType: COHERENCE,
    issueType: MISSING_GIVEN_NAMES_WITHOUT_EXACT_BIRTH_LIKE_DATE,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    message:
      "This person has no recorded given name AND no exact birth-like date — the record is too sparse to identify reliably.",
  };
}

// ─── Tier B — relative emitters ──────────────────────────────────────────────

function checkRelativesTooManyBirthDates2(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => tooManyBirthDates(r, 2));
  if (!rel) return null;
  const c = relativeMobContribution(rel, BIRTH);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_TOO_MANY_BIRTH_DATES_2,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: c.facts,
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person has 2 or more distinct Birth dates more than 30 days apart — unreconciled records.",
  };
}

function checkRelativesTooManyDeathDates2(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => tooManyDeathDates(r, 14, 2));
  if (!rel) return null;
  const c = relativeMobContribution(rel, DEATH);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_TOO_MANY_DEATH_DATES_2,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: c.facts,
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person has 2 or more distinct Death dates more than 14 days apart — unreconciled records.",
  };
}

function checkRelativesBirthLikeRangeGreaterThan8(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => birthLikeRangeGreaterThan(r, 8));
  if (!rel) return null;
  const c = relativeMobContribution(rel, BIRTHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_BIRTH_LIKE_RANGE_GREATER_THAN_8,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: c.facts,
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person has birth-like fact dates spanning more than 8 years — suggests two records merged on one identity.",
  };
}

function checkRelativesChildBirthRange40(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  // Java emits a SINGLE aggregate warning via `anyMatch`, anchored on the
  // focal/merged mob (warnings.java:612-617) — not one warning per relative.
  const rel = relativeMobs.find((r) => childBirthLikeRange(r, 40));
  if (!rel) return null;
  const earliest = childWithEarliestYear(rel, BIRTHLIKE_FACT_TYPES);
  const latest = childWithLatestBirthRead(rel);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_CHILD_BIRTH_RANGE_40,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      relativeContribution(earliest, BIRTHLIKE_FACT_TYPES).facts,
      latestBirthReadContribution(latest).facts,
    ),
    relatedPersonId: rel.anchorId,
    message:
      "A relative of this person has children whose births span 40 or more years, which is implausible for a single parent.",
  };
}

// ─── Tier C + D helpers — similar-pair detection on children / spouses ──────

const MAX_CHILDREN_TO_COMPARE = 40;

function compatibleGenders(p1: SimplifiedPerson, p2: SimplifiedPerson): boolean {
  const g1 = p1.gender;
  const g2 = p2.gender;
  if (g1 === undefined || g2 === undefined) return true;
  if (g1 === "Unknown" || g2 === "Unknown") return true;
  return g1 === g2;
}

function findPerson(persons: readonly SimplifiedPerson[], id: string): SimplifiedPerson | undefined {
  return persons.find((p) => p.id === id);
}

/**
 * Java parity for `hasSimilarChildren(mob)` (warnings.java:1033). Uses the
 * v1 simplification of `getSimilarPairs`: name-similarity + gender match +
 * neither overlapping nor conflicting dates. Skips the detailed birth-
 * overlap heuristics of the full Java implementation; can over-flag
 * compared to Java but does not under-flag.
 */
function hasSimilarChildren(
  mob: Mob,
): readonly [SimplifiedPerson, SimplifiedPerson] | null {
  const children = mob.getChildren().slice(0, MAX_CHILDREN_TO_COMPARE);
  if (children.length < 2) return null;
  const pairs = getSimilarNamePairs(children, children, [], true);
  for (const [id1, id2] of pairs) {
    const c1 = findPerson(children, id1);
    const c2 = findPerson(children, id2);
    if (!c1 || !c2) continue;
    if (!compatibleGenders(c1, c2)) continue;
    if (hasOverlappingDates(c1, c2)) continue;
    if (hasConflictingDates(c1, c2)) continue;
    return [c1, c2];
  }
  return null;
}

/**
 * Java parity for `hasSimilarChildrenConflictingDates(mob)` (warnings.java:1151).
 * Same name-similarity + gender check, but only fires when the dates DO
 * overlap — that suggests the two records are not actually duplicates but
 * carry conflicting source-disagreement.
 */
function hasSimilarChildrenConflictingDates(
  mob: Mob,
): readonly [SimplifiedPerson, SimplifiedPerson] | null {
  const children = mob.getChildren().slice(0, MAX_CHILDREN_TO_COMPARE);
  if (children.length < 2) return null;
  const pairs = getSimilarNamePairs(children, children, [], true);
  for (const [id1, id2] of pairs) {
    const c1 = findPerson(children, id1);
    const c2 = findPerson(children, id2);
    if (!c1 || !c2) continue;
    if (!compatibleGenders(c1, c2)) continue;
    if (hasOverlappingDates(c1, c2)) return [c1, c2];
  }
  return null;
}

function focalSpouseNoiseNames(mob: Mob): string[] {
  // When the focal is Male, his surname becomes "noise" so two distinct
  // wives who both share his surname don't count as similar on that
  // signal alone. Java applies this when bestGuessGender == Male.
  const person = mob.getPerson();
  if (person.gender !== "Male") return [];
  const surnames = (person.names ?? [])
    .map((n) => n.surname ?? "")
    .filter((s) => s.length > 0)
    .map((s) => normalizeString(s));
  return surnames;
}

/**
 * Java parity for `hasSimilarSpousesWithoutConflictingDates` →
 * `hasSimilarSpouses(mob, false)` (warnings.java:2061,2065) → emits
 * `similarSpouses`. Fires when a similar spouse pair does **not** have
 * conflicting dates. Java's spouse path keys ONLY on `hasConflictingDates` —
 * `hasOverlappingDates` is the children-path predicate (warnings.java:2072),
 * so it must not gate the spouse path.
 */
function hasSimilarSpouses(
  mob: Mob,
): readonly [SimplifiedPerson, SimplifiedPerson] | null {
  const spouses = mob.getSpouses();
  if (spouses.length < 2) return null;
  const noise = focalSpouseNoiseNames(mob);
  const pairs = getSimilarNamePairs(spouses, spouses, noise, false);
  for (const [id1, id2] of pairs) {
    const s1 = findPerson(spouses, id1);
    const s2 = findPerson(spouses, id2);
    if (!s1 || !s2) continue;
    if (hasConflictingDates(s1, s2)) continue;
    return [s1, s2];
  }
  return null;
}

/**
 * Java parity for `hasSimilarSpousesWithConflictingDates` →
 * `hasSimilarSpouses(mob, true)` (warnings.java:2057,2065) → emits
 * `similarSpousesConflictingDates`. Fires when a similar spouse pair **does**
 * have conflicting dates. Keys on `hasConflictingDates`, matching Java (the
 * earlier port used `hasOverlappingDates`, copied from the children path).
 */
function hasSimilarSpousesConflictingDates(
  mob: Mob,
): readonly [SimplifiedPerson, SimplifiedPerson] | null {
  const spouses = mob.getSpouses();
  if (spouses.length < 2) return null;
  const noise = focalSpouseNoiseNames(mob);
  const pairs = getSimilarNamePairs(spouses, spouses, noise, false);
  for (const [id1, id2] of pairs) {
    const s1 = findPerson(spouses, id1);
    const s2 = findPerson(spouses, id2);
    if (!s1 || !s2) continue;
    if (hasConflictingDates(s1, s2)) return [s1, s2];
  }
  return null;
}

/**
 * Java parity for `hasClosePersonFactDates` (warnings.java:1423). Given a
 * list of persons and a fact-type filter, returns true when any pair of
 * persons has earliest-perfect-DMY dates differing by a value strictly
 * between `minDays` and `maxDays`, AND the similarity predicate matches
 * (`compareSimilar=false` → only consider non-similar pairs;
 * `compareSimilar=true` → only consider similar pairs).
 */
function hasClosePersonFactDates(
  persons: readonly SimplifiedPerson[],
  factTypes: ReadonlySet<string>,
  minDays: number,
  maxDays: number,
  compareSimilar: boolean,
  compareGivenOnly: boolean,
): readonly [SimplifiedPerson, SimplifiedPerson] | null {
  if (persons.length < 2) return null;
  const similarPairs = getSimilarNamePairs(persons, persons, [], compareGivenOnly);
  const similarKeys = new Set(
    similarPairs.map(([a, b]) => `${a}|${b}`),
  );

  const dayByPersonId = new Map<string, number>();
  for (const p of persons) {
    if (!p.id) continue;
    const days = getPersonEventDayRanges(p, factTypes, null, true, 0);
    const earliest = getEarliest(days);
    if (earliest !== null) dayByPersonId.set(p.id, earliest);
  }

  const ids = Array.from(dayByPersonId.keys());
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const id1 = ids[i];
      const id2 = ids[j];
      const [a, b] = id1 < id2 ? [id1, id2] : [id2, id1];
      const isSimilar = similarKeys.has(`${a}|${b}`);
      if (compareSimilar !== isSimilar) continue;
      const diff = Math.abs(dayByPersonId.get(id1)! - dayByPersonId.get(id2)!);
      if (diff > minDays && diff < maxDays) {
        const p1 = findPerson(persons, id1);
        const p2 = findPerson(persons, id2);
        if (p1 && p2) return [p1, p2];
      }
    }
  }
  return null;
}

const CHRISTENING_AND_BAPTISM_TYPES: ReadonlySet<string> = new Set([
  "Christening",
  "Baptism",
]);
const BIRTH_ONLY_TYPES: ReadonlySet<string> = new Set(["Birth"]);
const MARRIAGE_TYPES: ReadonlySet<string> = new Set([
  "Marriage",
  "MarriageLicense",
  "MarriageBanns",
  "Engagement",
]);

/**
 * Java parity for `hasCloseChildBirthsIgnoreSimilar(mob)` (warnings.java:1021).
 * `minDays=2, maxDays=8*30` → fires when two NON-similar children's exact
 * Birth dates are 2 to 240 days apart (suspicious sibling spacing).
 */
function hasCloseChildBirthsIgnoreSimilar(
  mob: Mob,
): readonly [SimplifiedPerson, SimplifiedPerson] | null {
  const children = mob.getChildren().slice(0, MAX_CHILDREN_TO_COMPARE);
  return hasClosePersonFactDates(children, BIRTH_ONLY_TYPES, 2, 8 * 30, false, true);
}

/**
 * Java parity for `hasCloseChildChristenings(mob, 2, 6*30, null)` (warnings.java:1470).
 * `minDays=2, maxDays=6*30=180` → fires when two SIMILAR children's
 * Christening or Baptism dates are within that window (suggests duplicate
 * records of the same event).
 */
function hasCloseChildChristenings6_30(
  mob: Mob,
): readonly [SimplifiedPerson, SimplifiedPerson] | null {
  const children = mob.getChildren().slice(0, MAX_CHILDREN_TO_COMPARE);
  return hasClosePersonFactDates(children, CHRISTENING_AND_BAPTISM_TYPES, 2, 6 * 30, true, true);
}

function getEarliestMarriageYearOfPerson(person: SimplifiedPerson): number | null {
  // Use the perfect+imperfect path; we only need a year, so passing
  // onlyPerfect=false and converting via getDayRange would over-engineer.
  // Just read years from the facts directly.
  let earliest: number | null = null;
  for (const f of person.facts ?? []) {
    if (f.type === undefined) continue;
    if (!MARRIAGE_TYPES.has(f.type)) continue;
    const std = f.standard_date ?? f.date;
    if (!std) continue;
    // Extract the first 4-digit year token from the standardized date.
    const m = std.match(/\b(\d{4})\b/);
    if (m) {
      const year = parseInt(m[1], 10);
      if (earliest === null || year < earliest) earliest = year;
    }
  }
  return earliest;
}

/**
 * Java parity for `hasDissimilarSpouseSameMarriageYear(mob)` (warnings.java:1784).
 * Fires when two of the focal's spouses share a marriage year but their
 * names are dissimilar — a strong signal that two different spouses got
 * merged under one identity.
 */
function hasDissimilarSpousesWithSameMarriageYear(
  mob: Mob,
): readonly [SimplifiedPerson, SimplifiedPerson] | null {
  const spouses = mob.getSpouses();
  if (spouses.length < 2) return null;
  const noise = focalSpouseNoiseNames(mob);
  const similarPairs = getSimilarNamePairs(spouses, spouses, noise, false);
  const similarKeys = new Set(similarPairs.map(([a, b]) => `${a}|${b}`));

  // For each unordered pair, check same marriage year + not similar names.
  for (let i = 0; i < spouses.length; i++) {
    for (let j = i + 1; j < spouses.length; j++) {
      const s1 = spouses[i];
      const s2 = spouses[j];
      const y1 = getEarliestMarriageYearOfPerson(s1);
      const y2 = getEarliestMarriageYearOfPerson(s2);
      if (y1 === null || y2 === null) continue;
      if (y1 !== y2) continue;
      if (!s1.id || !s2.id) continue;
      const [a, b] = s1.id < s2.id ? [s1.id, s2.id] : [s2.id, s1.id];
      if (similarKeys.has(`${a}|${b}`)) continue;
      return [s1, s2];
    }
  }
  return null;
}

// ─── Tier C + D — emitters ───────────────────────────────────────────────────

function checkSimilarChildren(mob: Mob): PersonWarning | null {
  const pair = hasSimilarChildren(mob);
  if (!pair) return null;
  return {
    scoreType: COHERENCE,
    issueType: SIMILAR_CHILDREN,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      warningFactsOfPerson(pair[0], BIRTHLIKE_FACT_TYPES),
      warningFactsOfPerson(pair[1], BIRTHLIKE_FACT_TYPES),
    ),
    message:
      "Two of this person's children look like the same individual recorded twice (similar names, same gender, dates compatible).",
  };
}

function checkSimilarChildrenConflictingDates(mob: Mob): PersonWarning | null {
  const pair = hasSimilarChildrenConflictingDates(mob);
  if (!pair) return null;
  return {
    scoreType: COHERENCE,
    issueType: SIMILAR_CHILDREN_CONFLICTING_DATES,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      warningFactsOfPerson(pair[0], BIRTHLIKE_FACT_TYPES),
      warningFactsOfPerson(pair[1], BIRTHLIKE_FACT_TYPES),
    ),
    message:
      "Two of this person's children have similar names but conflicting dates — likely the same child recorded twice with divergent source data.",
  };
}

function checkSimilarSpouses(mob: Mob): PersonWarning | null {
  const pair = hasSimilarSpouses(mob);
  if (!pair) return null;
  return {
    scoreType: COHERENCE,
    issueType: SIMILAR_SPOUSES,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      warningFactsOfPerson(pair[0], BIRTHLIKE_FACT_TYPES),
      warningFactsOfPerson(pair[1], BIRTHLIKE_FACT_TYPES),
    ),
    message:
      "Two of this person's spouses look like the same individual recorded twice (similar names, dates compatible).",
  };
}

function checkSimilarSpousesConflictingDates(mob: Mob): PersonWarning | null {
  const pair = hasSimilarSpousesConflictingDates(mob);
  if (!pair) return null;
  return {
    scoreType: COHERENCE,
    issueType: SIMILAR_SPOUSES_CONFLICTING_DATES,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      warningFactsOfPerson(pair[0], BIRTHLIKE_FACT_TYPES),
      warningFactsOfPerson(pair[1], BIRTHLIKE_FACT_TYPES),
    ),
    message:
      "Two of this person's spouses have similar names but conflicting dates — likely the same spouse recorded twice with divergent source data.",
  };
}

function checkHasCloseChildBirthsIgnoreSimilarChildren(mob: Mob): PersonWarning | null {
  const pair = hasCloseChildBirthsIgnoreSimilar(mob);
  if (!pair) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_CLOSE_CHILD_BIRTHS_IGNORE_SIMILAR_CHILDREN,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      warningFactsOfPerson(pair[0], BIRTH),
      warningFactsOfPerson(pair[1], BIRTH),
    ),
    message:
      "Two of this person's children have Birth dates suspiciously close together — possible duplicate sibling records.",
  };
}

function checkHasCloseChildChristenings6_30(mob: Mob): PersonWarning | null {
  const pair = hasCloseChildChristenings6_30(mob);
  if (!pair) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_CLOSE_CHILD_CHRISTENINGS_6_30,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      warningFactsOfPerson(pair[0], CHRISTENING_AND_BAPTISM_TYPES),
      warningFactsOfPerson(pair[1], CHRISTENING_AND_BAPTISM_TYPES),
    ),
    message:
      "Two of this person's children have Christening/Baptism dates within 6 months of each other AND similar names — possible duplicate event records.",
  };
}

function checkHasDissimilarSpousesWithSameMarriageYear(mob: Mob): PersonWarning | null {
  const pair = hasDissimilarSpousesWithSameMarriageYear(mob);
  if (!pair) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_DISSIMILAR_SPOUSES_WITH_SAME_MARRIAGE_YEAR,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      warningFactsOfPerson(pair[0], MARRIAGELIKE_FACT_TYPES),
      warningFactsOfPerson(pair[1], MARRIAGELIKE_FACT_TYPES),
    ),
    message:
      "Two of this person's spouses share a marriage year but have dissimilar names — suggests two different spouses were merged under one identity.",
  };
}

// ─── Interleaved children by two spouses (issue #4345) ──────────────────────

interface DatedChild {
  person: SimplifiedPerson;
  /** The union of the child's Birth facts, read generously (`birthReading`). */
  range: GenerousRange;
  /** The child's first dated Birth fact, the one a warning cites. */
  fact: SimplifiedFact;
}

function childId(c: DatedChild): string {
  return c.person.id ?? "";
}

/**
 * The anchor's children by their one other parent, read from Birth facts only
 * (a birth estimated from a christening is not read). A child is listed under S
 * only when its qualifying parents are the anchor and exactly S; with no second
 * parent, or two, it is listed under no one. Only a spouse's list is ever read.
 */
function datedChildrenBySpouse(mob: Mob): Map<string, DatedChild[]> {
  const out = new Map<string, DatedChild[]>();
  for (const child of mob.getChildren()) {
    if (child.id === undefined) continue;
    const parents = qualifyingParentsOf(mob, child.id);
    if (!parents.delete(mob.anchorId) || parents.size !== 1) continue;
    const [coparentId] = parents;
    const birth = birthReading(child);
    if (birth === null || birth.estimated) continue;
    const list = out.get(coparentId) ?? [];
    list.push({ person: child, range: birth.range, fact: birth.facts[0] });
    out.set(coparentId, list);
  }
  return out;
}

interface Interleaving {
  before: DatedChild;
  inside: DatedChild;
  after: DatedChild;
}

function bornFirst(a: DatedChild, b: DatedChild): boolean {
  return a.range.min < b.range.min || (a.range.min === b.range.min && childId(a) < childId(b));
}

/**
 * The earliest-born child of `inner` that some child of `outer` is born before
 * and another after, on every reading of the dates. `before` and `after` are its
 * nearest such siblings: the outer child whose birth ends last before it, and
 * the one whose birth begins first after it. Nearest, so that adding or removing
 * an outer child elsewhere in the family keeps the warning's facts, and its id.
 */
function interleaving(outer: readonly DatedChild[], inner: readonly DatedChild[]): Interleaving | null {
  let best: Interleaving | null = null;
  for (const x of inner) {
    let before: DatedChild | null = null;
    let after: DatedChild | null = null;
    for (const c of outer) {
      if (c.range.max < x.range.min) {
        if (before === null || c.range.max > before.range.max || (c.range.max === before.range.max && childId(c) < childId(before))) before = c;
      } else if (x.range.max < c.range.min) {
        if (after === null || c.range.min < after.range.min || (c.range.min === after.range.min && childId(c) < childId(after))) after = c;
      }
    }
    if (before === null || after === null) continue;
    if (best === null || bornFirst(x, best.inside)) best = { before, inside: x, after };
  }
  return best;
}

interface InterleavedChildrenHit extends Interleaving {
  /** The spouse whose children span the other's child. */
  outerSpouse: SimplifiedPerson;
  /** The spouse whose child is born inside that span. */
  innerSpouse: SimplifiedPerson;
}

function spousePairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Spouse pairs whose children interleave: a child of one born between two
 * children of the other. One hit per unordered pair; when the children
 * interleave both ways, the one whose inside child is born first. The pair
 * `similarSpouses` or `similarSpousesConflictingDates` reports is skipped: one
 * spouse recorded twice is theirs to report.
 */
function interleavedChildren(mob: Mob): InterleavedChildrenHit[] {
  const spouses = otherSpouses(mob);
  if (spouses.length < 2) return [];
  const bySpouse = datedChildrenBySpouse(mob);
  const reported = new Set(
    [hasSimilarSpouses(mob), hasSimilarSpousesConflictingDates(mob)].flatMap((pair) =>
      pair && pair[0].id && pair[1].id ? [spousePairKey(pair[0].id, pair[1].id)] : [],
    ),
  );
  const out: InterleavedChildrenHit[] = [];
  for (let i = 0; i < spouses.length; i++) {
    for (let j = i + 1; j < spouses.length; j++) {
      const s1 = spouses[i];
      const s2 = spouses[j];
      const id1 = s1.id as string;
      const id2 = s2.id as string;
      if (reported.has(spousePairKey(id1, id2))) continue;
      const k1 = bySpouse.get(id1) ?? [];
      const k2 = bySpouse.get(id2) ?? [];
      const inTwo = interleaving(k1, k2);
      const inOne = interleaving(k2, k1);
      if (inTwo && (inOne === null || bornFirst(inTwo.inside, inOne.inside))) {
        out.push({ ...inTwo, outerSpouse: s1, innerSpouse: s2 });
      } else if (inOne) {
        out.push({ ...inOne, outerSpouse: s2, innerSpouse: s1 });
      }
    }
  }
  return out;
}

function checkInterleavedChildren(mob: Mob): PersonWarning[] {
  return interleavedChildren(mob).map((h) => ({
    scoreType: COHERENCE,
    issueType: HAS_INTERLEAVED_CHILDREN_IGNORE_SIMILAR_SPOUSES,
    severity: "implausible" as const,
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: toWarningFacts([h.inside.fact, h.before.fact, h.after.fact]),
    relatedPersonId: h.innerSpouse.id,
    message:
      `${getPersonName(h.inside.person)}, this person's child with ${getPersonName(h.innerSpouse)}, ` +
      `was born between ${getPersonName(h.before.person)} and ${getPersonName(h.after.person)}, ` +
      `their children with ${getPersonName(h.outerSpouse)}, on every reading of the Birth dates. ` +
      "Usually one spouse recorded twice in a pair neither similar-spouse warning reports (a nickname, a maiden " +
      "and a married surname, a distant spelling, or a similar-named pair after the first of its kind), two " +
      "people merged into one, a spouse attached to the wrong person, or a spouse's child by an earlier partner " +
      "linked as this person's own (a Step link); a plural marriage can also explain it.",
  }));
}


function checkRelativesHasDeathBeforeChildBirth365_2(
  relativeMobs: Mob[],
): PersonWarning[] {
  const out: PersonWarning[] = [];
  for (const rel of relativeMobs) {
    for (const child of childrenBornAfterDeath(
      rel, 365 * 2, DEATHLIKE_FACT_TYPES, BIRTHLIKE_FACT_TYPES,
    )) {
      const childC = relativeContribution(child, BIRTHLIKE_FACT_TYPES);
      out.push({
        scoreType: COHERENCE,
        issueType: RELATIVES_HAS_DEATH_BEFORE_CHILD_BIRTH_365_2,
        severity: "implausible",
        personId: rel.anchorId,
        personName: getPersonName(rel.getPerson()),
        facts: unionFactIds(
          warningFactsOfPerson(rel.getPerson(), DEATHLIKE_FACT_TYPES),
          childC.facts,
        ),
        ...(childC.relatedPersonId
          ? { relatedPersonId: childC.relatedPersonId }
          : {}),
        message:
          "This person's death-like fact is dated more than 2 years before a child's earliest birth-like fact.",
      });
    }
  }
  return out;
}

function checkRelativesHasDeathBeforeChildBirth30_10(
  relativeMobs: Mob[],
): PersonWarning[] {
  const out: PersonWarning[] = [];
  for (const rel of relativeMobs) {
    for (const child of childrenBornAfterDeath(rel, 30 * 10, DEATH, BIRTH)) {
      const childC = relativeContribution(child, BIRTH);
      out.push({
        scoreType: COHERENCE,
        issueType: RELATIVES_HAS_DEATH_BEFORE_CHILD_BIRTH_30_10,
        severity: "implausible",
        personId: rel.anchorId,
        personName: getPersonName(rel.getPerson()),
        facts: unionFactIds(
          warningFactsOfPerson(rel.getPerson(), DEATH),
          childC.facts,
        ),
        ...(childC.relatedPersonId
          ? { relatedPersonId: childC.relatedPersonId }
          : {}),
        message:
          "This person's exact Death day is more than 300 days before a child's exact Birth day.",
      });
    }
  }
  return out;
}

function checkRelativesEarliestChildMarriageToBirth30(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => earliestChildMarriageToBirth(r, 30));
  if (!rel) return null;
  const child = childWithEarliestYear(rel, MARRIAGELIKE_FACT_TYPES);
  const c = relativeMobContribution(rel, BIRTHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_EARLIEST_CHILD_MARRIAGE_TO_BIRTH_30,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      c.facts,
      relativeContribution(child, MARRIAGELIKE_FACT_TYPES).facts,
    ),
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person had a child marry before the relative reached age 30, implying very young parenthood.",
  };
}

/** The anchor, when it is a child born more than `days` after a female
 *  relative's death — one entry per such relative. Only the anchor, never a
 *  sibling: these two tags key on the ANCHOR as `personId`, and a relative mob
 *  with children is a parent mob (anchor plus siblings), so a per-sibling form
 *  would mint a new key whenever an in-time child is linked to a mother who
 *  already has a posthumous one, and the write gate would refuse a write that
 *  introduced nothing. The posthumous sibling is reported by the mother's self
 *  form and by that sibling's own anchor (issue #4224). */
function femaleRelativesDeadBeforeAnchorBirth(
  mob: Mob,
  relativeMobs: Mob[],
  days: number,
  deathTypes: ReadonlySet<string>,
  birthTypes: ReadonlySet<string>,
): Array<{ rel: Mob; child: SimplifiedPerson }> {
  const out: Array<{ rel: Mob; child: SimplifiedPerson }> = [];
  for (const rel of relativeMobs) {
    if (rel.getGender() !== "Female") continue;
    for (const child of childrenBornAfterDeath(rel, days, deathTypes, birthTypes)) {
      if (child.id === mob.anchorId) out.push({ rel, child });
    }
  }
  return out;
}

function checkFemaleRelativesHasDeathBeforeChildBirth365(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning[] {
  return femaleRelativesDeadBeforeAnchorBirth(
    mob, relativeMobs, 365, DEATHLIKE_FACT_TYPES, BIRTHLIKE_FACT_TYPES,
  ).map(({ rel, child }) => {
    const c = relativeMobContribution(rel, DEATHLIKE_FACT_TYPES);
    return {
      scoreType: COHERENCE,
      issueType: FEMALE_RELATIVES_HAS_DEATH_BEFORE_CHILD_BIRTH_365,
      severity: "implausible" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: unionFactIds(
        c.facts,
        relativeContribution(child, BIRTHLIKE_FACT_TYPES).facts,
      ),
      relatedPersonId: c.relatedPersonId,
      message:
        "A female relative of this person has a death-like fact more than 1 year before a child's earliest birth-like fact.",
    };
  });
}

function checkFemaleRelativesHasDeathBeforeChildBirth2(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning[] {
  return femaleRelativesDeadBeforeAnchorBirth(
    mob, relativeMobs, 2, DEATH, BIRTH,
  ).map(({ rel, child }) => {
    const c = relativeMobContribution(rel, DEATH);
    return {
      scoreType: COHERENCE,
      issueType: FEMALE_RELATIVES_HAS_DEATH_BEFORE_CHILD_BIRTH_2,
      severity: "implausible" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: unionFactIds(
        c.facts,
        relativeContribution(child, BIRTH).facts,
      ),
      relatedPersonId: c.relatedPersonId,
      message:
        "A female relative of this person has an exact Death day more than 2 days before a child's exact Birth day, which is biologically impossible.",
    };
  });
}

function checkRelativesLatestChildBirthToMarriage35(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => latestChildBirthToMarriage(r, 35));
  if (!rel) return null;
  const child = childWithLatestBirthRead(rel);
  const c = relativeMobContribution(rel, MARRIAGELIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_LATEST_CHILD_BIRTH_TO_MARRIAGE_35,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      c.facts,
      latestBirthReadContribution(child).facts,
    ),
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person had a child born 35+ years after their latest marriage, suggesting a record error.",
  };
}

function checkRelativesLatestChildBirthToBirth80(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => latestChildBirthToBirth(r, 80));
  if (!rel) return null;
  const child = childWithLatestBirthRead(rel);
  const c = relativeMobContribution(rel, BIRTHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_LATEST_CHILD_BIRTH_TO_BIRTH_80,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      c.facts,
      latestBirthReadContribution(child).facts,
    ),
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person had a child born 80+ years after their own birth, which is biologically implausible.",
  };
}

function checkRelativesChildMarriageToMarriage15(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => childMarriageToMarriage(r, 15));
  if (!rel) return null;
  const child = childMarriedWithin(rel, 15);
  const c = relativeMobContribution(rel, MARRIAGELIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_CHILD_MARRIAGE_TO_MARRIAGE_15,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      c.facts,
      relativeContribution(child, MARRIAGELIKE_FACT_TYPES).facts,
    ),
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person has a child who married within 15 years of the relative's earliest marriage.",
  };
}

function checkRelativesHasDeathAfterChildBirth90(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) =>
    hasDeathMoreThanNYearsAfterEarliestChildBirth(r, 90),
  );
  if (!rel) return null;
  const child = childWithEarliestYear(rel, BIRTHLIKE_FACT_TYPES);
  const c = relativeMobContribution(rel, DEATHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_HAS_DEATH_AFTER_CHILD_BIRTH_90,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      c.facts,
      relativeContribution(child, BIRTHLIKE_FACT_TYPES).facts,
    ),
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person died more than 90 years after their earliest child's birth, which is implausible.",
  };
}

function checkRelativesHasAgeRangeGreaterThan120(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) => hasAgeRangeGreaterThan(r, 120));
  if (!rel) return null;
  const c = relativeMobContribution(rel, BIRTHLIKE_FACT_TYPES, DEATHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_HAS_AGE_RANGE_GREATER_THAN_120,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: c.facts,
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person has a lifespan greater than 120 years, which is implausible.",
  };
}

function checkRelativesHasChildDeathAfterParentBirth200(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const rel = relativeMobs.find((r) =>
    hasDeathMoreThanNYearsAfterEarliestParentBirth(r, 200),
  );
  if (!rel) return null;
  const parent = parentWithEarliestYear(rel, BIRTHLIKE_FACT_TYPES);
  const c = relativeMobContribution(rel, DEATHLIKE_FACT_TYPES);
  return {
    scoreType: COHERENCE,
    issueType: RELATIVES_HAS_CHILD_DEATH_AFTER_PARENT_BIRTH_200,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      c.facts,
      relativeContribution(parent, BIRTHLIKE_FACT_TYPES).facts,
    ),
    relatedPersonId: c.relatedPersonId,
    message:
      "A relative of this person died more than 200 years after their earliest parent's birth, which is implausible.",
  };
}

function checkMaleRelativesHasDiffSurname(
  mob: Mob,
  relativeMobs: Mob[],
): PersonWarning | null {
  const males = relativeMobs.filter((r) => r.getGender() === "Male");
  const rel = males.find((r) => hasDiffSurname(r));
  if (!rel) return null;
  return {
    scoreType: COHERENCE,
    issueType: MALE_RELATIVES_HAS_DIFF_SURNAME,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    // Name-conclusion warning (not an event fact) — no facts; the relative
    // it fired on is still surfaced via relatedPersonId.
    relatedPersonId: rel.anchorId,
    message:
      "A male relative of this person has surnames that don't match each other, suggesting conflated identities.",
  };
}

// ─── Project rule: event in a country inconsistent with birth and death ───────

/** True when the candidate's country bidirectionally contradicts every anchor. */
function isDifferentFromAllAnchors(
  candidatePlace: string,
  anchorPlaces: string[],
): boolean {
  if (anchorPlaces.length === 0) return false;
  for (const anchor of anchorPlaces) {
    if (
      countryConsistency(candidatePlace, anchor) !== "contradiction" ||
      countryConsistency(anchor, candidatePlace) !== "contradiction"
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Project rule (not a FamilySearch Java port).
 *
 * Returns the first fact whose standard_place country bidirectionally
 * contradicts every birth and death anchor country, or null.
 *
 * Requires birth-like and death-like anchors that agree with each other.
 */
function findEventInOtherCountry(mob: Mob): {
  fact: SimplifiedFact;
  factCountry: string;
  anchorCountry: string;
} | null {
  const person = mob.getPerson();

  // 1. Gather anchor standard_places.
  const birthAnchors: string[] = [];
  const deathAnchors: string[] = [];
  for (const f of person.facts ?? []) {
    if (!f.standard_place) continue;
    if (f.type === "Birth" || f.type === "Christening" || f.type === "Baptism") {
      birthAnchors.push(f.standard_place);
    } else if (f.type === "Death" || f.type === "Burial") {
      deathAnchors.push(f.standard_place);
    }
  }
  if (birthAnchors.length === 0 || deathAnchors.length === 0) return null;

  // 2. Verify anchors agree: if any birth-death pair is bidirectionally
  //    contradicted, the person is an emigrant and we cannot determine a
  //    "home country".
  for (const b of birthAnchors) {
    for (const d of deathAnchors) {
      if (
        countryConsistency(b, d) === "contradiction" &&
        countryConsistency(d, b) === "contradiction"
      ) {
        return null;
      }
    }
  }

  const allAnchors = [...birthAnchors, ...deathAnchors];

  // 3. Scan person facts.
  for (const f of person.facts ?? []) {
    if (!f.standard_place || !f.type) continue;
    if (EVENT_IN_OTHER_COUNTRY_SKIP.has(f.type)) continue;
    if (isDifferentFromAllAnchors(f.standard_place, allAnchors)) {
      const segs = placeSegments(f.standard_place);
      return {
        fact: f,
        factCountry: segs[segs.length - 1],
        anchorCountry: placeSegments(birthAnchors[0]).slice(-1)[0],
      };
    }
  }

  // 4. Scan Couple-relationship facts.
  for (const rel of mob.tree.relationships ?? []) {
    if (rel.type !== "Couple") continue;
    if (rel.person1 !== mob.anchorId && rel.person2 !== mob.anchorId) continue;
    for (const f of rel.facts ?? []) {
      if (!f.standard_place || !f.type) continue;
      if (EVENT_IN_OTHER_COUNTRY_SKIP.has(f.type)) continue;
      if (isDifferentFromAllAnchors(f.standard_place, allAnchors)) {
        const segs = placeSegments(f.standard_place);
        return {
          fact: f,
          factCountry: segs[segs.length - 1],
          anchorCountry: placeSegments(birthAnchors[0]).slice(-1)[0],
        };
      }
    }
  }

  return null;
}

export function __hasEventInOtherCountryForTests(mob: Mob): boolean {
  return findEventInOtherCountry(mob) !== null;
}

function checkHasEventInOtherCountry(mob: Mob): PersonWarning | null {
  const result = findEventInOtherCountry(mob);
  if (!result) return null;

  const { fact, factCountry, anchorCountry } = result;
  const factType = fact.type ?? "event";

  const birthFacts = warningFactsOfPerson(
    mob.getPerson(),
    new Set(["Birth", "Christening", "Baptism"]),
  );
  const deathFacts = warningFactsOfPerson(
    mob.getPerson(),
    new Set(["Death", "Burial"]),
  );
  const oddFacts: WarningFact[] = [];
  if (fact.id) {
    oddFacts.push({
      id: fact.id,
      type: fact.type ?? "",
      date: fact.date ?? fact.standard_date ?? null,
    });
  }

  return {
    scoreType: COHERENCE,
    issueType: HAS_EVENT_IN_OTHER_COUNTRY,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(birthFacts, deathFacts, oddFacts),
    message:
      `A ${factType} is placed in ${factCountry}, but this person was born and died in ${anchorCountry}.`,
  };
}

// ─── Project rule: a fact's place text names a country its standard_place contradicts ──

/**
 * Project rule (not a FamilySearch Java port).
 *
 * Returns the first fact whose `place` text names a country, or a US state,
 * Puerto Rico or Canadian province, that its own `standard_place` contradicts
 * (`countryConsistency`, then `divisionContradiction`) — a mis-standardisation
 * on a single fact, as distinct from `hasEventInOtherCountry`, which compares
 * one fact against the birth/death anchors. Scans person facts first, then the
 * anchor's Couple-relationship facts (the order findEventInOtherCountry steps
 * 3-4 use). Skips any fact missing either `place` or `standard_place`: both are
 * optional, and both checks are self-checks that need both halves present.
 */
function placeStandardMismatch(f: SimplifiedFact): "country" | "state" | null {
  if (!f.place || !f.standard_place) return null;
  if (countryConsistency(f.place, f.standard_place) === "contradiction") return "country";
  return divisionContradiction(f.place, f.standard_place) ? "state" : null;
}

function findPlaceStandardOtherCountry(mob: Mob): { fact: SimplifiedFact; kind: "country" | "state" } | null {
  for (const f of mob.getPerson().facts ?? []) {
    const kind = placeStandardMismatch(f);
    if (kind) return { fact: f, kind };
  }
  for (const rel of mob.tree.relationships ?? []) {
    if (rel.type !== "Couple") continue;
    if (rel.person1 !== mob.anchorId && rel.person2 !== mob.anchorId) continue;
    for (const f of rel.facts ?? []) {
      const kind = placeStandardMismatch(f);
      if (kind) return { fact: f, kind };
    }
  }
  return null;
}

function checkHasPlaceStandardOtherCountry(mob: Mob): PersonWarning | null {
  const found = findPlaceStandardOtherCountry(mob);
  if (!found) return null;
  const { fact, kind } = found;

  const facts: WarningFact[] = fact.id
    ? [{ id: fact.id, type: fact.type ?? "", date: fact.date ?? fact.standard_date ?? null }]
    : [];

  return {
    scoreType: COHERENCE,
    issueType: HAS_PLACE_STANDARD_OTHER_COUNTRY,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts,
    message:
      `The place is written as "${fact.place}" but standardized to "${fact.standard_place}", a different ${kind === "country" ? "country" : "state or province"}. One of them is wrong, usually the standardized place; check it on FamilySearch.`,
  };
}

// ─── Merge-mode predicates, checks, and the non-final bucket ─────────────────
// Ported from warnings.java's calculateNonFinalWarnings (:572) plus the
// target-vs-candidate-separate checks in calculateWarnings (:143/:159/:181/
// :237/:528). These run only when comparing two distinct mobs during a merge
// dry-run (merge_warnings). Single-anchor person_warnings passes
// target === candidate === merged, so the census/marriage-guarded checks
// self-suppress (a mob trivially shares its own census + marriage dates).
// See the match-merge workflow spec's §7 (deleted from main; see docs/old-server.md).

// ─── Issue #4287: impossible dates and family shapes ────────────────────────
// Each check fires only when the dates cannot be right on any reading of them
// (`utils/impossible-date-range.ts`). Biological links only: step, adoptive,
// foster and guardian edges skip the parent checks (`isNonBiologicalSubtype`).

/** True when there is a dated Birth and every dated christening-like fact
 *  can fall on or after it. False when there is no christening to compare. */
function christeningsFollowBirth(mob: Mob): boolean {
  const births = datedFacts(mob.getFacts(), new Set(["Birth"]));
  const chrs = datedFacts(mob.getFacts(), CHRISTENING_LIKE_TYPES);
  if (births.length === 0 || chrs.length === 0) return false;
  const birthMin = Math.min(...births.map((b) => b.range.min));
  return chrs.every((c) => c.range.max >= birthMin);
}

/** Facts as `PersonWarning.facts` entries; facts with no id are skipped. */
function toWarningFacts(facts: readonly SimplifiedFact[]): WarningFact[] {
  const out: WarningFact[] = [];
  const seen = new Set<string>();
  for (const f of facts) {
    if (f.id === undefined || seen.has(f.id)) continue;
    seen.add(f.id);
    out.push({ id: f.id, type: f.type ?? "", date: f.date ?? f.standard_date ?? null });
  }
  return out;
}

/** Biological parents of any person, by id, through a child→parents index
 *  built once per tree. */
function parentIndex(mob: Mob): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const r of mob.tree.relationships ?? []) {
    if (r.type !== "ParentChild" || !r.parent || !r.child) continue;
    if (isNonBiologicalSubtype(r.subtype)) continue;
    const list = index.get(r.child) ?? [];
    if (!list.includes(r.parent)) list.push(r.parent);
    index.set(r.child, list);
  }
  return index;
}

/** Biological children of the anchor. */
function biologicalChildren(mob: Mob): SimplifiedPerson[] {
  const ids = new Set<string>();
  for (const r of mob.tree.relationships ?? []) {
    if (r.type !== "ParentChild" || r.parent !== mob.anchorId || !r.child) continue;
    if (isNonBiologicalSubtype(r.subtype)) continue;
    ids.add(r.child);
  }
  return mob.getChildren().filter((c) => c.id !== undefined && ids.has(c.id));
}

/** The anchor's spouses, less the anchor itself: `getSpouses()` returns the
 *  anchor for a Couple with the same person at both ends. Not a subtype
 *  filter — a Couple has no biological meaning. */
function otherSpouses(mob: Mob): SimplifiedPerson[] {
  return mob.getSpouses().filter((s) => s.id !== undefined && s.id !== mob.anchorId);
}

const ANCESTOR_WALK_GENERATIONS = 10;

/** Biological ancestors of `id`, up to 10 generations, loop-safe. */
function ancestorsOf(id: string, index: Map<string, string[]>): Set<string> {
  const out = new Set<string>();
  let frontier = [id];
  for (let g = 0; g < ANCESTOR_WALK_GENERATIONS && frontier.length > 0; g++) {
    const next: string[] = [];
    for (const child of frontier) {
      for (const p of index.get(child) ?? []) {
        if (out.has(p) || p === id) continue;
        out.add(p);
        next.push(p);
      }
    }
    frontier = next;
  }
  return out;
}

const ESTIMATED_NOTE =
  " The birth is estimated as up to 2 years before the christening, because no Birth is recorded.";

/** A death that ends before the birth begins. */
export function deathBeforeBirth(mob: Mob): { estimated: boolean; facts: WarningFact[] } | null {
  const person = mob.getPerson();
  const birth = birthReading(person);
  const death = deathReading(person);
  if (birth === null || death === null) return null;
  if (!(death.upper < birth.range.min)) return null;
  return { estimated: birth.estimated, facts: toWarningFacts([...birth.facts, ...death.facts]) };
}

function checkHasDeathBeforeBirth(mob: Mob): PersonWarning | null {
  const hit = deathBeforeBirth(mob);
  if (!hit || hit.estimated) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_DEATH_BEFORE_BIRTH,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: hit.facts,
    message: "This person's death is dated before their birth on every reading of the dates.",
  };
}

function checkHasDeathBeforeBirthEstimated(mob: Mob): PersonWarning | null {
  const hit = deathBeforeBirth(mob);
  if (!hit || !hit.estimated) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_DEATH_BEFORE_BIRTH_ESTIMATED,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: hit.facts,
    message:
      "This person's death is dated before their estimated birth." +
      ESTIMATED_NOTE,
  };
}

interface ChildBeforeParentHit {
  child: SimplifiedPerson;
  estimated: boolean;
  facts: WarningFact[];
}

/** Biological children whose birth ends before the parent's begins. */
export function childrenBornBeforeParent(mob: Mob): ChildBeforeParentHit[] {
  const parentBirth = birthReading(mob.getPerson());
  if (parentBirth === null) return [];
  const out: ChildBeforeParentHit[] = [];
  for (const child of biologicalChildren(mob)) {
    const childBirth = birthReading(child);
    if (childBirth === null) continue;
    if (!(childBirth.range.max < parentBirth.range.min)) continue;
    out.push({
      child,
      estimated: parentBirth.estimated || childBirth.estimated,
      facts: toWarningFacts([...parentBirth.facts, ...childBirth.facts]),
    });
  }
  return out;
}

function checkHasChildBornBeforeParent(mob: Mob): PersonWarning[] {
  return childrenBornBeforeParent(mob)
    .filter((h) => !h.estimated)
    .map((h) => ({
      scoreType: COHERENCE,
      issueType: HAS_CHILD_BORN_BEFORE_PARENT,
      severity: "contradiction" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: h.facts,
      relatedPersonId: h.child.id,
      message: `${getPersonName(h.child)} is recorded as this person's child but was born before them.`,
    }));
}

function checkHasChildBornBeforeParentEstimated(mob: Mob): PersonWarning[] {
  return childrenBornBeforeParent(mob)
    .filter((h) => h.estimated)
    .map((h) => ({
      scoreType: COHERENCE,
      issueType: HAS_CHILD_BORN_BEFORE_PARENT_ESTIMATED,
      severity: "implausible" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: h.facts,
      relatedPersonId: h.child.id,
      message:
        `${getPersonName(h.child)} is recorded as this person's child but was born before them, ` +
        "with at least one birth estimated as up to 2 years before a christening because no Birth is recorded.",
    }));
}

/** Marriage-like facts on the anchor's Couple edges, dated before the birth. */
export function marriageBeforeBirth(mob: Mob): { estimated: boolean; facts: WarningFact[] } | null {
  const birth = birthReading(mob.getPerson());
  if (birth === null) return null;
  const early = datedFacts(mob.coupleFacts(), MARRIAGELIKE_FACT_TYPES)
    .filter((m) => m.range.max < birth.range.min)
    .map((m) => m.fact);
  if (early.length === 0) return null;
  return { estimated: birth.estimated, facts: toWarningFacts([...birth.facts, ...early]) };
}

function checkHasMarriageBeforeBirth(mob: Mob): PersonWarning | null {
  const hit = marriageBeforeBirth(mob);
  if (!hit || hit.estimated) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_MARRIAGE_BEFORE_BIRTH,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: hit.facts,
    message: "A marriage of this person's is dated before their birth on every reading of the dates.",
  };
}

function checkHasMarriageBeforeBirthEstimated(mob: Mob): PersonWarning | null {
  const hit = marriageBeforeBirth(mob);
  if (!hit || !hit.estimated) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_MARRIAGE_BEFORE_BIRTH_ESTIMATED,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: hit.facts,
    message:
      "A marriage of this person's is dated before their estimated birth." +
      ESTIMATED_NOTE,
  };
}

/** Marriage types that cannot postdate a death. A registration, notice or
 *  settlement can be dated after the event it records. */
const MARRIAGE_EVENT_TYPES: ReadonlySet<string> = new Set(
  [...MARRIAGELIKE_FACT_TYPES].filter(
    (t) => t !== "MarriageRegistration" && t !== "MarriageNotice" && t !== "MarriageSettlement",
  ),
);

/** Couple marriage facts that begin after the anchor's death has ended. */
export function marriageAfterDeath(mob: Mob): WarningFact[] | null {
  const death = deathReading(mob.getPerson());
  if (death === null) return null;
  const late = datedFacts(mob.coupleFacts(), MARRIAGE_EVENT_TYPES)
    .filter((m) => m.range.min > death.upper)
    .map((m) => m.fact);
  if (late.length === 0) return null;
  return toWarningFacts([...death.facts, ...late]);
}

function checkHasMarriageAfterDeath(mob: Mob): PersonWarning | null {
  const facts = marriageAfterDeath(mob);
  if (!facts) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_MARRIAGE_AFTER_DEATH,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts,
    message: "A marriage of this person's is dated after their death on every reading of the dates.",
  };
}

interface NotAliveTogetherHit {
  spouse: SimplifiedPerson;
  estimated: boolean;
  facts: WarningFact[];
}

/** Spouses one of whom died before the other was born. Both directions are
 *  read from either anchor, so the two anchors cite the same facts. */
export function spousesNotAliveTogether(mob: Mob): NotAliveTogetherHit[] {
  const self = mob.getPerson();
  const out: NotAliveTogetherHit[] = [];
  for (const spouse of otherSpouses(mob)) {
    const pairs: Array<[SimplifiedPerson, SimplifiedPerson]> = [
      [self, spouse],
      [spouse, self],
    ];
    let estimated = false;
    let fired = false;
    const facts: SimplifiedFact[] = [];
    for (const [dead, born] of pairs) {
      const death = deathReading(dead);
      const birth = birthReading(born);
      if (death === null || birth === null) continue;
      if (!(death.upper < birth.range.min)) continue;
      fired = true;
      estimated = estimated || birth.estimated;
      facts.push(...death.facts, ...birth.facts);
    }
    if (fired) out.push({ spouse, estimated, facts: toWarningFacts(facts) });
  }
  return out;
}

function checkHasSpouseNotAliveTogether(mob: Mob): PersonWarning[] {
  return spousesNotAliveTogether(mob)
    .filter((h) => !h.estimated)
    .map((h) => ({
      scoreType: COHERENCE,
      issueType: HAS_SPOUSE_NOT_ALIVE_TOGETHER,
      severity: "contradiction" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: h.facts,
      relatedPersonId: h.spouse.id,
      message: `This person and their spouse ${getPersonName(h.spouse)} were never alive at the same time: one died before the other was born.`,
    }));
}

function checkHasSpouseNotAliveTogetherEstimated(mob: Mob): PersonWarning[] {
  return spousesNotAliveTogether(mob)
    .filter((h) => h.estimated)
    .map((h) => ({
      scoreType: COHERENCE,
      issueType: HAS_SPOUSE_NOT_ALIVE_TOGETHER_ESTIMATED,
      severity: "implausible" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: h.facts,
      relatedPersonId: h.spouse.id,
      message:
        `This person and their spouse ${getPersonName(h.spouse)} appear never to have been alive at the same time.` +
        ESTIMATED_NOTE,
    }));
}

/** A Couple with the anchor at both ends. The old tree editor refuses one and a merge
 *  drops one, so this fires only on a tree that already holds one. */
function checkHasCoupleWithSelf(mob: Mob): PersonWarning | null {
  const selfCouples = (mob.tree.relationships ?? []).filter(
    (r) => r.type === "Couple" && r.person1 === mob.anchorId && r.person2 === mob.anchorId,
  );
  if (selfCouples.length === 0) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_COUPLE_WITH_SELF,
    severity: "contradiction",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: toWarningFacts(selfCouples.flatMap((r) => r.facts ?? [])),
    message: "This person is recorded as married to themselves.",
  };
}

interface ChildEventHit {
  child: SimplifiedPerson;
  estimated: boolean;
  facts: WarningFact[];
}

/** Biological children with no dated birth-like fact whose earliest event
 *  (read as late as it allows) falls before the parent turned 12. A child with
 *  a birth-like fact is `earliestChildBirthToBirth12`'s. */
export function childEventsBeforeParent12(mob: Mob): ChildEventHit[] {
  const parentBirth = birthReading(mob.getPerson());
  if (parentBirth === null) return [];
  const cutoff = parentBirth.range.min + DAYS_IN_YEARS(12);
  const out: ChildEventHit[] = [];
  for (const child of biologicalChildren(mob)) {
    const facts = child.facts ?? [];
    if (datedFacts(facts, BIRTHLIKE_FACT_TYPES).length > 0) continue;
    const events = datedFacts(facts, null);
    if (events.length === 0) continue;
    const earliest = events.reduce((a, b) => (b.range.max < a.range.max ? b : a));
    if (!(earliest.range.max < cutoff)) continue;
    out.push({
      child,
      estimated: parentBirth.estimated,
      facts: toWarningFacts([...parentBirth.facts, earliest.fact]),
    });
  }
  return out;
}

function checkEarliestChildEventToBirth12(mob: Mob): PersonWarning[] {
  return childEventsBeforeParent12(mob)
    .filter((h) => !h.estimated)
    .map((h) => ({
      scoreType: COHERENCE,
      issueType: EARLIEST_CHILD_EVENT_TO_BIRTH_12,
      severity: "implausible" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: h.facts,
      relatedPersonId: h.child.id,
      message: `An event of this person's child ${getPersonName(h.child)} is dated before this person turned 12.`,
    }));
}

function checkEarliestChildEventToBirth12Estimated(mob: Mob): PersonWarning[] {
  return childEventsBeforeParent12(mob)
    .filter((h) => h.estimated)
    .map((h) => ({
      scoreType: COHERENCE,
      issueType: EARLIEST_CHILD_EVENT_TO_BIRTH_12_ESTIMATED,
      severity: "implausible" as const,
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: h.facts,
      relatedPersonId: h.child.id,
      message:
        `An event of this person's child ${getPersonName(h.child)} is dated before this person turned 12.` +
        ESTIMATED_NOTE,
    }));
}

/** A biological child born when the parent was 75 to 79, at year level, the
 *  way `latestChildBirthToBirth80` reads, the child's birth through
 *  `latestBirthReadYear`. From 80 that tag takes over. */
export function latestBiologicalChildBirthToBirth(mob: Mob): { gap: number; child: SimplifiedPerson } | null {
  const selfBirth = latestYearOfSelfFacts(mob, BIRTHLIKE_FACT_TYPES);
  if (selfBirth === null) return null;
  let best: { gap: number; child: SimplifiedPerson } | null = null;
  for (const child of biologicalChildren(mob)) {
    const y = latestBirthReadYear(child);
    if (y === null) continue;
    const gap = y - selfBirth;
    if (best === null || gap > best.gap) best = { gap, child };
  }
  return best;
}

function checkLatestChildBirthToBirth75(mob: Mob): PersonWarning | null {
  const hit = latestBiologicalChildBirthToBirth(mob);
  if (!hit || hit.gap < 75 || hit.gap >= 80) return null;
  return {
    scoreType: COHERENCE,
    issueType: LATEST_CHILD_BIRTH_TO_BIRTH_75,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: unionFactIds(
      selfFactIds(mob, BIRTHLIKE_FACT_TYPES),
      warningFactsOfPerson(hit.child, BIRTHLIKE_FACT_TYPES, birthReadExclusions(hit.child)),
    ),
    relatedPersonId: hit.child.id,
    message: `This person was about ${hit.gap} at the birth of their child ${getPersonName(hit.child)}.`,
  };
}

/** Three or more biological parents, at least one with no sex recorded — the
 *  case `tooManyFathers2` and `tooManyMothers2` cannot count. */
function checkTooManyParents3(mob: Mob): PersonWarning | null {
  const bio = biologicalParentIds(mob);
  const parents = mob.getParents().filter((p) => p.id !== undefined && bio.has(p.id));
  if (parents.length < 3) return null;
  if (!parents.some((p) => normalizeGender(p.gender) === "Unknown")) return null;
  return {
    scoreType: COHERENCE,
    issueType: TOO_MANY_PARENTS_3,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: [],
    message: `This person has ${parents.length} biological parents recorded; a person has two.`,
  };
}

function checkHasSpouseWhoIsAncestor(mob: Mob): PersonWarning[] {
  const index = parentIndex(mob);
  const mine = ancestorsOf(mob.anchorId, index);
  const out: PersonWarning[] = [];
  for (const spouse of otherSpouses(mob)) {
    const id = spouse.id!;
    const theirs = ancestorsOf(id, index);
    if (!mine.has(id) && !theirs.has(mob.anchorId)) continue;
    out.push({
      scoreType: COHERENCE,
      issueType: HAS_SPOUSE_WHO_IS_ANCESTOR,
      severity: "contradiction",
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: [],
      relatedPersonId: id,
      message: mine.has(id)
        ? `This person's spouse ${getPersonName(spouse)} is also recorded as their ancestor.`
        : `This person's spouse ${getPersonName(spouse)} is also recorded as their descendant.`,
    });
  }
  return out;
}

function checkHasSpouseWhoIsSibling(mob: Mob): PersonWarning[] {
  const index = parentIndex(mob);
  const mine = new Set(index.get(mob.anchorId) ?? []);
  const out: PersonWarning[] = [];
  for (const spouse of otherSpouses(mob)) {
    const shared = (index.get(spouse.id!) ?? []).filter((p) => mine.has(p));
    if (shared.length === 0) continue;
    out.push({
      scoreType: COHERENCE,
      issueType: HAS_SPOUSE_WHO_IS_SIBLING,
      severity: "contradiction",
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: [],
      relatedPersonId: spouse.id,
      message:
        `This person and their spouse ${getPersonName(spouse)} are recorded as children of the same parent. ` +
        "One cause is a step or adoptive link recorded as biological.",
    });
  }
  return out;
}

/** Christening-like facts 18 or more years after the latest possible birth. */
export function lateChristenings(mob: Mob): WarningFact[] | null {
  const births = datedFacts(mob.getFacts(), new Set(["Birth"]));
  if (births.length === 0) return null;
  const birthMax = Math.max(...births.map((b) => b.range.max));
  const late = datedFacts(mob.getFacts(), CHRISTENING_LIKE_TYPES).filter(
    (c) => c.range.min - birthMax >= DAYS_IN_YEARS(18),
  );
  if (late.length === 0) return null;
  return toWarningFacts([...births.map((b) => b.fact), ...late.map((c) => c.fact)]);
}

function checkHasLateChristening18(mob: Mob): PersonWarning | null {
  const facts = lateChristenings(mob);
  if (!facts) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_LATE_CHRISTENING_18,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts,
    message:
      "A christening or baptism is dated 18 or more years after this person's birth: an adult baptism, or another date filed as a christening.",
  };
}

function checkNoGenderFound(mob: Mob): PersonWarning | null {
  if (normalizeGender(mob.getPerson().gender) !== "Unknown") return null;
  return {
    scoreType: COHERENCE,
    issueType: NO_GENDER_FOUND,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: [],
    message: "No sex is recorded for this person.",
  };
}

function checkNonStandardDate(mob: Mob): PersonWarning | null {
  const bad = mob.getFacts().filter((f) => {
    if (typeof f.date !== "string" || f.date.trim() === "") return false;
    const std = getStandardDate(f);
    return std === null || getDayRange(std) === null;
  });
  if (bad.length === 0) return null;
  return {
    scoreType: COHERENCE,
    issueType: NON_STANDARD_DATE,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: toWarningFacts(bad),
    message: "A date on this person has no standard form, so no date check can read it.",
  };
}

function checkNonStandardPlace(mob: Mob): PersonWarning | null {
  const bad = mob.getFacts().filter(
    (f) => typeof f.place === "string" && f.place.trim() !== "" && !f.standard_place,
  );
  if (bad.length === 0) return null;
  return {
    scoreType: COHERENCE,
    issueType: NON_STANDARD_PLACE,
    severity: "implausible",
    personId: mob.anchorId,
    personName: getPersonName(mob.getPerson()),
    facts: toWarningFacts(bad),
    message: "A place on this person is not linked to a standard place.",
  };
}

/** The three data-quality tags, which the check-warnings report and every
 *  other caller read after the rest (lead, 2026-11-05). */
const DATA_QUALITY_TAGS: ReadonlySet<string> = new Set([
  NO_GENDER_FOUND,
  NON_STANDARD_DATE,
  NON_STANDARD_PLACE,
]);

/** Move the data-quality warnings to the end, keeping both groups' order. */
export function dataQualityLast(warnings: PersonWarning[]): PersonWarning[] {
  return [
    ...warnings.filter((w) => !DATA_QUALITY_TAGS.has(w.issueType)),
    ...warnings.filter((w) => DATA_QUALITY_TAGS.has(w.issueType)),
  ];
}

// Merge-mode warning tags (match warnings.java string tags exactly).
const HAS_SAME_CENSUS = "hasSameCensus";
const HAS_EVENTS_OUTSIDE_LIFESPAN_FAR = "hasEventsOutsideLifespanFar";
const HAS_EVENTS_OUTSIDE_LIFESPAN_NEAR = "hasEventsOutsideLifespanNear";
const BIRTH_LIKE_RANGE_GREATER_THAN_8 = "birthLikeRangeGreaterThan8";
const BIRTH_RANGE_GREATER_THAN_3 = "birthRangeGreaterThan3";

// Every `issueType` tag the tool can emit, in check order. The drift lint
// (tests/packaging/person-warnings-spec-drift.test.ts) is the source of truth
// that this array (a) equals the tags actually emitted at `issueType:` sites and
// (b) equals the § Tag Catalogue in docs/specs/person-warnings-tool-spec.md.
// Adding a check means adding its tag here and a catalogue row, or the lint fails.
export const ALL_WARNING_TAGS = [
  HAS_EVENT_BEFORE_BIRTH_365_2,
  EARLIEST_CHILD_BIRTH_TO_BIRTH_MALE_14,
  EARLIEST_CHILD_BIRTH_TO_BIRTH_FEMALE_14,
  HAS_EVENT_AFTER_DEATH_1,
  HAS_AGE_RANGE_GREATER_THAN_120,
  HAS_BURIAL_AFTER_DEATH_31,
  EARLIEST_CHILD_BIRTH_TO_BIRTH_12,
  DEATH_RANGE_GREATER_THAN_2,
  HAS_LATE_MARRIAGE_90,
  HAS_EARLY_MARRIAGE_14,
  LATEST_CHILD_BIRTH_TO_BIRTH_80,
  TOO_MANY_CHILDREN_18,
  TOO_MANY_FATHERS_2,
  TOO_MANY_MOTHERS_2,
  HAS_BLANK_NAME,
  LATEST_CHILD_BIRTH_TO_BIRTH_FEMALE_45,
  HAS_DEATH_AFTER_CHILD_BIRTH_90,
  HAS_CHILD_DEATH_AFTER_PARENT_BIRTH_200,
  MISSING_FACTS_AND_RELATIVES,
  CHILD_BIRTH_RANGE_40,
  EARLIEST_CHILD_MARRIAGE_TO_BIRTH_30,
  LATEST_CHILD_BIRTH_TO_MARRIAGE_35,
  HAS_YOUNG_SPOUSE_15,
  HAS_CHRISTENING_BEFORE_BIRTH,
  HAS_EVENT_BEFORE_CHRISTENING_365_3,
  TOO_MANY_BIRTH_DATES_2,
  TOO_MANY_DEATH_DATES_2,
  HAS_BURIAL_BEFORE_DEATH,
  HAS_DEATH_BEFORE_CHILD_BIRTH_30_10,
  HAS_DEATH_BEFORE_CHILD_BIRTH_365_2,
  HAS_DEATH_BEFORE_CHILD_BIRTH_FEMALE_2,
  HAS_DEATH_BEFORE_CHILD_BIRTH_FEMALE_365,
  CHILD_MARRIAGE_TO_MARRIAGE_15,
  HAS_DIFF_SURNAME_MALE,
  RELATIVES_DEATH_RANGE_GREATER_THAN_2,
  RELATIVES_EARLIEST_CHILD_BIRTH_TO_BIRTH_12,
  RELATIVES_HAS_EVENT_BEFORE_CHRISTENING_365_3,
  MALE_RELATIVES_EARLIEST_CHILD_BIRTH_TO_BIRTH_14,
  FEMALE_RELATIVES_EARLIEST_CHILD_BIRTH_TO_BIRTH_14,
  FEMALE_RELATIVES_LATEST_CHILD_BIRTH_TO_BIRTH_45,
  RELATIVES_HAS_EVENT_AFTER_DEATH_1,
  RELATIVES_HAS_EVENT_BEFORE_BIRTH_365_2,
  RELATIVES_HAS_EARLY_MARRIAGE_14,
  RELATIVES_HAS_LATE_MARRIAGE_90,
  RELATIVES_HAS_BURIAL_BEFORE_DEATH,
  RELATIVES_HAS_BURIAL_AFTER_DEATH_31,
  MISSING_SURNAMES,
  MISSING_GIVEN_NAMES_WITHOUT_EXACT_BIRTH_LIKE_DATE,
  RELATIVES_TOO_MANY_BIRTH_DATES_2,
  RELATIVES_TOO_MANY_DEATH_DATES_2,
  RELATIVES_BIRTH_LIKE_RANGE_GREATER_THAN_8,
  RELATIVES_CHILD_BIRTH_RANGE_40,
  SIMILAR_CHILDREN,
  SIMILAR_CHILDREN_CONFLICTING_DATES,
  SIMILAR_SPOUSES,
  SIMILAR_SPOUSES_CONFLICTING_DATES,
  HAS_CLOSE_CHILD_BIRTHS_IGNORE_SIMILAR_CHILDREN,
  HAS_CLOSE_CHILD_CHRISTENINGS_6_30,
  HAS_DISSIMILAR_SPOUSES_WITH_SAME_MARRIAGE_YEAR,
  HAS_INTERLEAVED_CHILDREN_IGNORE_SIMILAR_SPOUSES,
  RELATIVES_HAS_DEATH_BEFORE_CHILD_BIRTH_365_2,
  RELATIVES_HAS_DEATH_BEFORE_CHILD_BIRTH_30_10,
  RELATIVES_EARLIEST_CHILD_MARRIAGE_TO_BIRTH_30,
  FEMALE_RELATIVES_HAS_DEATH_BEFORE_CHILD_BIRTH_365,
  FEMALE_RELATIVES_HAS_DEATH_BEFORE_CHILD_BIRTH_2,
  RELATIVES_LATEST_CHILD_BIRTH_TO_MARRIAGE_35,
  RELATIVES_LATEST_CHILD_BIRTH_TO_BIRTH_80,
  RELATIVES_CHILD_MARRIAGE_TO_MARRIAGE_15,
  RELATIVES_HAS_DEATH_AFTER_CHILD_BIRTH_90,
  RELATIVES_HAS_AGE_RANGE_GREATER_THAN_120,
  RELATIVES_HAS_CHILD_DEATH_AFTER_PARENT_BIRTH_200,
  MALE_RELATIVES_HAS_DIFF_SURNAME,
  HAS_EVENT_IN_OTHER_COUNTRY,
  HAS_PLACE_STANDARD_OTHER_COUNTRY,
  HAS_BIRTH_FAR_FROM_PARENTS_RESIDENCE,
  HAS_SAME_CENSUS,
  HAS_EVENTS_OUTSIDE_LIFESPAN_FAR,
  HAS_EVENTS_OUTSIDE_LIFESPAN_NEAR,
  BIRTH_LIKE_RANGE_GREATER_THAN_8,
  BIRTH_RANGE_GREATER_THAN_3,
  HAS_DELAYED_BURIAL_365,
  HAS_NO_CHILDREN_CONFLICT,
  HAS_NO_COUPLE_RELATIONSHIPS_CONFLICT,
  HAS_STILLBIRTH_CONFLICT,
  HAS_DEATH_BEFORE_BIRTH,
  HAS_DEATH_BEFORE_BIRTH_ESTIMATED,
  HAS_CHILD_BORN_BEFORE_PARENT,
  HAS_CHILD_BORN_BEFORE_PARENT_ESTIMATED,
  HAS_MARRIAGE_BEFORE_BIRTH,
  HAS_MARRIAGE_BEFORE_BIRTH_ESTIMATED,
  HAS_MARRIAGE_AFTER_DEATH,
  HAS_SPOUSE_NOT_ALIVE_TOGETHER,
  HAS_SPOUSE_NOT_ALIVE_TOGETHER_ESTIMATED,
  HAS_COUPLE_WITH_SELF,
  EARLIEST_CHILD_EVENT_TO_BIRTH_12,
  EARLIEST_CHILD_EVENT_TO_BIRTH_12_ESTIMATED,
  LATEST_CHILD_BIRTH_TO_BIRTH_75,
  TOO_MANY_PARENTS_3,
  HAS_SPOUSE_WHO_IS_ANCESTOR,
  HAS_SPOUSE_WHO_IS_SIBLING,
  HAS_LATE_CHRISTENING_18,
  NO_GENDER_FOUND,
  NON_STANDARD_DATE,
  NON_STANDARD_PLACE,
] as const;

/**
 * Java MobWarnings.birthRangeGreaterThan (warnings.java:780). True when the
 * span between the earliest and latest exact (full-DMY) Birth date exceeds
 * `years`. Java includes imperfect (year-only) births with a conservative
 * ±365 narrowing; we instead use **perfect Birth dates only** (≥2 required, as
 * Java requires ≥2 birth dates) — a documented divergence that keeps the check
 * conservative (no false positive from a year-only span) at the cost of not
 * firing on two imperfect births. Guarded by `!hasSameMarriageDate` at the call
 * site (warnings.java:528).
 */
export function birthRangeGreaterThan(mob: Mob, years: number): boolean {
  const days = perfectDaysOfSelfFacts(mob, BIRTH);
  if (days.length < 2) return false;
  return Math.max(...days) - Math.min(...days) > years * 365 + 5;
}

/**
 * Java MobWarnings.hasSameMarriageDate (warnings.java:832). True when the two
 * mobs share any marriage-like fact with the same standardized date. In this
 * simplified model marriage facts live on the person (`marriageLikeFacts`),
 * and `standard_date` is the analog of Java's `MDate.getFormal()`. Used only
 * as a guard: a shared marriage date means birth-range divergence between the
 * two records is expected (they are the same couple), so the birth-range
 * warnings are suppressed (warnings.java:181, :528). Like Java
 * (`getSelfEventDates(..., onlyPerfect=true)`), only **perfect** (full-DMY)
 * marriage dates count — a year-only shared marriage is not a match.
 */
export function hasSameMarriageDate(mob1: Mob, mob2: Mob): boolean {
  const dates1 = new Set<string>();
  for (const f of mob1.marriageLikeFacts()) {
    if (f.standard_date !== undefined && isPerfectStandardDate(f.standard_date)) {
      dates1.add(f.standard_date);
    }
  }
  if (dates1.size === 0) return false;
  for (const f of mob2.marriageLikeFacts()) {
    if (
      f.standard_date !== undefined &&
      isPerfectStandardDate(f.standard_date) &&
      dates1.has(f.standard_date)
    ) {
      return true;
    }
  }
  return false;
}

// One year of slop for the "generous" (imperfect-date) interpretation of the
// lifespan window — mirrors the ±365 convention warnings.java uses for
// imperfect dates elsewhere.
const LIFESPAN_FUDGE_DAYS = 365;
const BIRTH_DEATH_FACT_TYPES: ReadonlySet<string> = new Set([
  ...BIRTHLIKE_FACT_TYPES,
  ...DEATHLIKE_FACT_TYPES,
]);

/**
 * A2 — defined in the match-merge workflow spec (M2/A2; deleted from main; see docs/old-server.md), NOT ported
 * (we lack the FS `EventsOutsideLifespan` source). Returns the worst severity
 * of any non-birth/death event of one mob falling outside the OTHER mob's
 * [earliest-birth, latest-death] window, checked in both directions:
 *
 *   - "far":  outside even under the generous (range + ±365 fudge)
 *             interpretation — a temporal impossibility (spec §10 → error).
 *   - "near": outside only under the strict (exact-point) interpretation —
 *             improbable but possibly a date-precision artifact (§10 → warning).
 *   - "none": inside under the strict interpretation, or no testable data.
 *
 * Catches the self-consistent-but-different-person case the merged-mob
 * after-death / before-birth checks miss: the union of two birth/death sets
 * widens the merged lifespan and heals the contradiction, so it must be
 * checked pre-merge, mob against mob. An open bound (missing birth or death)
 * cannot flag on that side.
 */
export function hasEventsOutsideLifespan(
  target: Mob,
  candidate: Mob,
): "none" | "near" | "far" {
  // This is a two-mob, pre-merge comparison by construction. In single-anchor
  // final mode personWarningsTool passes the same Mob as target and candidate;
  // there is no second record to compare against, and self-inconsistency (an
  // event past the person's own death, etc.) is already covered by
  // hasEventAfterDeath / hasEventBeforeBirth. Short-circuit so single-anchor
  // person_warnings output is unchanged. (Documented divergence from
  // warnings.java, which would run it on the same mob — this helper is defined,
  // not ported; see plan M2/A2.)
  if (target === candidate) return "none";
  let worst: "none" | "near" | "far" = "none";
  for (const [eventsMob, windowMob] of [
    [target, candidate],
    [candidate, target],
  ] as const) {
    const sev = eventsOutsideOneWindow(eventsMob, windowMob);
    if (sev === "far") return "far";
    if (sev === "near") worst = "near";
  }
  return worst;
}

function eventsOutsideOneWindow(
  eventsMob: Mob,
  windowMob: Mob,
): "none" | "near" | "far" {
  const win = windowMob.getPerson();
  const ev = eventsMob.getPerson();

  // Non-birth/death dated events of the events-mob, under both interpretations.
  const evGen = getPersonEventDayRanges(
    ev,
    null,
    BIRTH_DEATH_FACT_TYPES,
    false,
    LIFESPAN_FUDGE_DAYS,
  );
  if (evGen.length === 0) return "none";
  const evStrict = getPersonEventDayRanges(ev, null, BIRTH_DEATH_FACT_TYPES, true, 0);

  // Window bounds: earliest birth-like / latest death-like of the window-mob.
  const loGen = getEarliest(
    getPersonEventDayRanges(win, BIRTHLIKE_FACT_TYPES, null, false, LIFESPAN_FUDGE_DAYS),
  );
  const hiGen = getLatest(
    getPersonEventDayRanges(win, DEATHLIKE_FACT_TYPES, null, false, LIFESPAN_FUDGE_DAYS),
  );
  const loStrict = getEarliest(
    getPersonEventDayRanges(win, BIRTHLIKE_FACT_TYPES, null, true, 0),
  );
  const hiStrict = getLatest(
    getPersonEventDayRanges(win, DEATHLIKE_FACT_TYPES, null, true, 0),
  );

  // FAR — outside even generously: the event's most-favorable day is still
  // beyond the window's most-forgiving bound.
  const evGenMin = getEarliest(evGen);
  const evGenMax = getLatest(evGen);
  if (
    (loGen !== null && evGenMax !== null && evGenMax < loGen) ||
    (hiGen !== null && evGenMin !== null && evGenMin > hiGen)
  ) {
    return "far";
  }

  // NEAR — outside only strictly (exact event points vs the tight window).
  const evStrictMin = getEarliest(evStrict);
  const evStrictMax = getLatest(evStrict);
  if (
    (loStrict !== null && evStrictMax !== null && evStrictMax < loStrict) ||
    (hiStrict !== null && evStrictMin !== null && evStrictMin > hiStrict)
  ) {
    return "near";
  }
  return "none";
}

interface CensusSource {
  title: string;
  url?: string;
}

/**
 * Census sources (title and url) associated with a mob's anchor person. They
 * live in the top-level `SimplifiedGedcomX.sources[]`, reached via the ref→id
 * join from the anchor's person/fact/name source references. With
 * `fallbackToAll`, an anchor carrying no source references (a single-record
 * candidate document) reads every source in its document; without it, such an
 * anchor has no census sources. Returns only census-ish titles (containing
 * "Census"). Empty when there are no sources.
 */
function getCensusSources(mob: Mob, fallbackToAll: boolean): CensusSource[] {
  const sources = mob.tree.sources ?? [];
  if (sources.length === 0) return [];
  const person = mob.getPerson();
  const refIds = new Set<string>();
  for (const r of person.sources ?? []) {
    if (r.ref !== undefined) refIds.add(r.ref);
  }
  for (const f of person.facts ?? []) {
    for (const r of f.sources ?? []) if (r.ref !== undefined) refIds.add(r.ref);
  }
  for (const n of person.names ?? []) {
    for (const r of n.sources ?? []) if (r.ref !== undefined) refIds.add(r.ref);
  }

  const pickAll = fallbackToAll && refIds.size === 0;
  const out: CensusSource[] = [];
  for (const s of sources) {
    if (s.title === undefined || !s.title.includes("Census")) continue;
    if (pickAll || (s.id !== undefined && refIds.has(s.id))) {
      out.push(s.url !== undefined ? { title: s.title, url: s.url } : { title: s.title });
    }
  }
  return out;
}

/**
 * The census collection a source title names, normalized for comparison: the
 * first double-quoted run when the title has one (`Henry Gaetjen, "United
 * States Census, 1940"`, `Entry for …, "United States, Census, 1900"`), else
 * the whole title; lowercased, whitespace collapsed, trailing `,`/`.` dropped,
 * and `, Census` folded to ` Census` (FamilySearch spells `United States,
 * Census, 1900` and `United States Census, 1900` for one collection).
 */
function censusCollectionKey(title: string): string {
  const quoted = /["“]([^"”]+)["”]/.exec(title);
  return (quoted ? quoted[1] : title)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/,\s*census\b/g, " census")
    .replace(/[\s,.]+$/, "")
    .trim();
}

const RECORD_ARK_PREFIX = "ark:/61903/1:2:";

/**
 * Java MobWarnings.hasSameCensus (warnings.java:724). Two personas that cite
 * the same census collection cannot be the same person — a census enumerates
 * each person once, so the same census appearing on both sides of a merge
 * means the pairing conflated two distinct enumerated individuals. The
 * strongest census bad-merge signal.
 *
 * Matches on the normalized collection name (`censusCollectionKey`), so a
 * per-person title, an `Entry for …` title and a bare collection title of one
 * census match each other. Before comparing, drops every target census source
 * whose url, as a canonical ark, is the paired candidate persona's ark or a
 * record (`1:2:`) ark among the candidate's census source urls: that source is
 * this very record, not a second enumeration. A target source with no url is
 * never dropped; the target's ark is read from `url` only, never `citation`.
 * The target reads only the sources its person, facts and names reference —
 * an unsourced tree person never fires; the candidate falls back to every
 * source in its document when its persona references none.
 *
 * Accepted gaps (issue #4503 ruling; measured by `dev/replay-same-census.ts`):
 * (a) a wrong pairing inside one household fires, and a tree source carrying
 * another household member's persona ark falsely fires; (b) a persona beyond
 * record_read's persona cap carries no ark, so its tree source is not skipped;
 * (c) a source with a non-FamilySearch url is compared by title only, and a
 * title with no quoted collection (`Household of …, United States Census,
 * 1820`) or a variant spelling (`Minnesota, State Census`) does not match;
 * (d) a tree source on the record's `1:2:` ark is skipped whoever it is paired
 * with, so a wrong pairing there stays silent.
 *
 * Documented divergences from Java: (1) Java concatenates titles into one
 * string split on `MobMergeUtil.TITLE_DELIMITER`; our simplified model stores
 * one title per source, so we compare per source (no delimiter split).
 * (2) Non-English census titles are not handled (warnings.java TODOs this too)
 * — v1 keys on the English "Census" substring. Degrades to false (no warning,
 * never throws) when either side lacks a usable title.
 */
export function hasSameCensus(target: Mob, candidate: Mob): boolean {
  const candidateSources = getCensusSources(candidate, true);
  if (candidateSources.length === 0) return false;
  const sameRecord = new Set<string>();
  const personaArk = candidate.getPerson().ark;
  if (personaArk) sameRecord.add(toArk(personaArk));
  for (const s of candidateSources) {
    if (s.url === undefined) continue;
    const ark = toArk(s.url);
    if (ark.startsWith(RECORD_ARK_PREFIX)) sameRecord.add(ark);
  }
  const targetKeys = getCensusSources(target, false)
    .filter((s) => s.url === undefined || !sameRecord.has(toArk(s.url)))
    .map((s) => censusCollectionKey(s.title));
  if (targetKeys.length === 0) return false;
  const candidateKeys = new Set(candidateSources.map((s) => censusCollectionKey(s.title)));
  return targetKeys.some((k) => candidateKeys.has(k));
}

// ─── Merge-mode check wrappers ───────────────────────────────────────────────

function checkHasSameCensus(target: Mob, candidate: Mob): PersonWarning | null {
  if (!hasSameCensus(target, candidate)) return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_SAME_CENSUS,
    severity: "contradiction",
    personId: target.anchorId,
    personName: getPersonName(target.getPerson()),
    relatedPersonId: candidate.anchorId,
    mobRole: "candidate",
    message:
      "Both records being merged cite the same census collection. A census enumerates each person once, so they are almost certainly two different people — revisit the match.",
  };
}

function checkHasEventsOutsideLifespanFar(
  target: Mob,
  candidate: Mob,
  merged: Mob,
): PersonWarning | null {
  if (hasEventsOutsideLifespan(target, candidate) !== "far") return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_EVENTS_OUTSIDE_LIFESPAN_FAR,
    severity: "contradiction",
    personId: merged.anchorId,
    personName: getPersonName(merged.getPerson()),
    message:
      "Merging these records places an event far outside the other record's lifespan (before its birth or after its death) — a temporal impossibility.",
  };
}

function checkHasEventsOutsideLifespanNear(
  target: Mob,
  candidate: Mob,
  merged: Mob,
): PersonWarning | null {
  if (hasEventsOutsideLifespan(target, candidate) !== "near") return null;
  return {
    scoreType: COHERENCE,
    issueType: HAS_EVENTS_OUTSIDE_LIFESPAN_NEAR,
    severity: "implausible",
    personId: merged.anchorId,
    personName: getPersonName(merged.getPerson()),
    message:
      "Merging these records places an event slightly outside the other record's lifespan; this may be a date-precision artifact but is worth checking.",
  };
}

function checkBirthLikeRangeGreaterThan8(
  target: Mob,
  candidate: Mob,
  merged: Mob,
): PersonWarning | null {
  // This flags birth-range DIVERGENCE BETWEEN TWO RECORDS being merged. In
  // single-anchor mode (target === candidate) there is no second record, and
  // the !hasSameMarriageDate guard would NOT suppress a no-marriage person — so
  // short-circuit to keep single-anchor person_warnings output unchanged
  // (same pattern as hasEventsOutsideLifespan; documented divergence from
  // warnings.java, which runs it on the same mob).
  if (target === candidate) return null;
  if (!birthLikeRangeGreaterThan(merged, 8)) return null;
  if (hasSameMarriageDate(target, candidate)) return null;
  return {
    scoreType: COHERENCE,
    issueType: BIRTH_LIKE_RANGE_GREATER_THAN_8,
    severity: "implausible",
    personId: merged.anchorId,
    personName: getPersonName(merged.getPerson()),
    facts: warningFactsOfPerson(merged.getPerson(), BIRTHLIKE_FACT_TYPES),
    message:
      "The merged record's birth-like facts span more than 8 years, with no shared marriage date to corroborate the match — the two records may be different people.",
  };
}

function checkBirthRangeGreaterThan3(
  target: Mob,
  candidate: Mob,
  merged: Mob,
): PersonWarning | null {
  // Two-record divergence check — silent in single-anchor mode (see
  // checkBirthLikeRangeGreaterThan8 for the rationale).
  if (target === candidate) return null;
  if (!birthRangeGreaterThan(merged, 3)) return null;
  if (hasSameMarriageDate(target, candidate)) return null;
  return {
    scoreType: COHERENCE,
    issueType: BIRTH_RANGE_GREATER_THAN_3,
    severity: "implausible",
    personId: merged.anchorId,
    personName: getPersonName(merged.getPerson()),
    facts: warningFactsOfPerson(merged.getPerson(), BIRTH),
    message:
      "The merged record's Birth facts span more than 3 years, with no shared marriage date to corroborate the match — the two records may be different people.",
  };
}

function checkMissingFactsAndRelativesEither(
  target: Mob,
  candidate: Mob,
  merged: Mob,
): PersonWarning | null {
  // Single-anchor mode (target === candidate): defer to the original single-mob
  // check + wording — there is no "merge" to frame the message around.
  if (target === candidate) return checkMissingFactsAndRelatives(merged);
  if (
    !missingFactsAndRelatives(target) &&
    !missingFactsAndRelatives(candidate)
  ) {
    return null;
  }
  return {
    scoreType: COHERENCE,
    issueType: MISSING_FACTS_AND_RELATIVES,
    severity: "implausible",
    personId: merged.anchorId,
    personName: getPersonName(merged.getPerson()),
    message:
      "One side of this merge has no facts (other than GenderChange) and no relatives — likely an unfinished stub record.",
  };
}

/**
 * Merge-only checks — warnings.java `calculateNonFinalWarnings` (:572). Run
 * only when `!isFinalWarnings` (i.e. during a merge dry-run). `hasSameCensus`
 * first (the strongest census bad-merge signal); then the 13 checks
 * warnings.java gates on `!isFinalWarnings`, in source order. Each reuses the
 * existing self / relative check wrapper, anchored on the merged survivor and
 * its relatives.
 */
function calculateNonFinalWarnings(
  target: Mob,
  candidate: Mob,
  merged: Mob,
  relativeMobs: Mob[],
): PersonWarning[] {
  const warnings: PersonWarning[] = [];

  const sameCensus = checkHasSameCensus(target, candidate);
  if (sameCensus) warnings.push(sameCensus);

  const missingSurnamesW = checkMissingSurnames(merged);
  if (missingSurnamesW) warnings.push(missingSurnamesW);

  const missingGivenW = checkMissingGivenNamesWithoutExactBirthLikeDate(merged);
  if (missingGivenW) warnings.push(missingGivenW);

  const relBirthLikeRange = checkRelativesBirthLikeRangeGreaterThan8(
    merged,
    relativeMobs,
  );
  if (relBirthLikeRange) warnings.push(relBirthLikeRange);

  const relChildRange = checkRelativesChildBirthRange40(merged, relativeMobs);
  if (relChildRange) warnings.push(relChildRange);

  const relEarlyMarriage = checkRelativesHasEarlyMarriage14(merged, relativeMobs);
  if (relEarlyMarriage) warnings.push(relEarlyMarriage);

  const relTooManyBirth = checkRelativesTooManyBirthDates2(merged, relativeMobs);
  if (relTooManyBirth) warnings.push(relTooManyBirth);

  const relTooManyDeath = checkRelativesTooManyDeathDates2(merged, relativeMobs);
  if (relTooManyDeath) warnings.push(relTooManyDeath);

  const relBurialAfterDeath = checkRelativesHasBurialAfterDeath31(
    merged,
    relativeMobs,
  );
  if (relBurialAfterDeath) warnings.push(relBurialAfterDeath);

  const relLateMarriage = checkRelativesHasLateMarriage90(merged, relativeMobs);
  if (relLateMarriage) warnings.push(relLateMarriage);

  const relEventBeforeBirth = checkRelativesHasEventBeforeBirth365_2(
    merged,
    relativeMobs,
  );
  if (relEventBeforeBirth) warnings.push(relEventBeforeBirth);

  const relEventAfterDeath = checkRelativesHasEventAfterDeath1(
    merged,
    relativeMobs,
  );
  if (relEventAfterDeath) warnings.push(relEventAfterDeath);

  const relBurialBeforeDeath = checkRelativesHasBurialBeforeDeath(
    merged,
    relativeMobs,
  );
  if (relBurialBeforeDeath) warnings.push(relBurialBeforeDeath);

  const closeChristenings = checkHasCloseChildChristenings6_30(merged);
  if (closeChristenings) warnings.push(closeChristenings);

  return warnings;
}

// ─── Orchestrator — calculateWarnings(target, candidate, merged, isFinal) ────
// Faithful port of Java's calculateWarnings(targetMob, candidateMob,
// mergedMob, isFinalWarnings, warningSaver, returnOnAnyWarning)
// (warnings.java:129):
//   - Takes target, candidate, and merged mobs. Single-anchor callers pass the
//     same Mob three times with isFinalWarnings=true (warnings.java:118), which
//     is what personWarningsTool below does; the merge-mode merge_warnings tool
//     passes the three distinct mobs with isFinalWarnings=false.
//   - When !isFinalWarnings it additionally runs calculateNonFinalWarnings
//     (the merge-only bucket above), exactly as warnings.java:136.
//   - `returnOnAnyWarning` is dropped: we always run every check and return
//     every warning, no early-exit optimization.

export function calculateWarnings(
  targetMob: Mob,
  candidateMob: Mob,
  mergedMob: Mob,
  isFinalWarnings: boolean,
): PersonWarning[] {
  const warnings: PersonWarning[] = [];

  // Relative-mob list is built once from the survivor and threaded through the
  // relative checks (warnings.java:130). Needed by both the merge-only bucket
  // and the always-run relative checks below.
  const relativeMobs = getRelativeMobs(mergedMob);

  // Merge-only checks — gated on !isFinalWarnings, exactly as warnings.java:136
  // gates calculateNonFinalWarnings. Single-anchor person_warnings passes
  // isFinalWarnings=true, so these never fire there.
  if (!isFinalWarnings) {
    warnings.push(
      ...calculateNonFinalWarnings(
        targetMob,
        candidateMob,
        mergedMob,
        relativeMobs,
      ),
    );
  }

  // Always-run checks that compare target vs candidate separately
  // (warnings.java:143/:159/:181/:237/:528). In single-anchor mode
  // target === candidate === merged, so the marriage-guarded birth-range
  // checks self-suppress and the lifespan/missing-facts checks reduce to the
  // single-mob form.
  const missingEither = checkMissingFactsAndRelativesEither(
    targetMob,
    candidateMob,
    mergedMob,
  );
  if (missingEither) warnings.push(missingEither);

  const lifespanFar = checkHasEventsOutsideLifespanFar(
    targetMob,
    candidateMob,
    mergedMob,
  );
  if (lifespanFar) warnings.push(lifespanFar);

  const lifespanNear = checkHasEventsOutsideLifespanNear(
    targetMob,
    candidateMob,
    mergedMob,
  );
  if (lifespanNear) warnings.push(lifespanNear);

  const birthLikeRange8 = checkBirthLikeRangeGreaterThan8(
    targetMob,
    candidateMob,
    mergedMob,
  );
  if (birthLikeRange8) warnings.push(birthLikeRange8);

  const birthRange3 = checkBirthRangeGreaterThan3(
    targetMob,
    candidateMob,
    mergedMob,
  );
  if (birthRange3) warnings.push(birthRange3);

  // Final-warnings checks (audit Parts 1 + 2) — always run, in either mode.
  const w1 = checkHasEventBeforeBirth(mergedMob);
  if (w1) warnings.push(w1);

  const w2 = checkEarliestChildBirthToBirthMale14(mergedMob);
  if (w2) warnings.push(w2);

  const w2f = checkEarliestChildBirthToBirthFemale14(mergedMob);
  if (w2f) warnings.push(w2f);

  const w3 = checkHasEventAfterDeath(mergedMob);
  if (w3) warnings.push(w3);

  const lifespan = checkHasAgeRangeGreaterThan120(mergedMob);
  if (lifespan) warnings.push(lifespan);

  const burial = checkHasBurialAfterDeath31(mergedMob);
  if (burial) warnings.push(burial);

  const delayedBurial = checkHasDelayedBurial365(mergedMob);
  if (delayedBurial) warnings.push(delayedBurial);

  const noChildrenConflict = checkHasNoChildrenConflict(mergedMob);
  if (noChildrenConflict) warnings.push(noChildrenConflict);

  const noCoupleRelationshipsConflict = checkHasNoCoupleRelationshipsConflict(mergedMob);
  if (noCoupleRelationshipsConflict) warnings.push(noCoupleRelationshipsConflict);

  const stillbirthConflict = checkHasStillbirthConflict(mergedMob);
  if (stillbirthConflict) warnings.push(stillbirthConflict);

  // One per impossible child, so this is an array rather than a nullable.
  warnings.push(...checkEarliestChildBirthToBirth12(mergedMob));

  const deathRange = checkDeathRangeGreaterThan2(mergedMob);
  if (deathRange) warnings.push(deathRange);

  const lateMarriage = checkHasLateMarriage90(mergedMob);
  if (lateMarriage) warnings.push(lateMarriage);

  const earlyMarriage = checkHasEarlyMarriage14(mergedMob);
  if (earlyMarriage) warnings.push(earlyMarriage);

  const lateChild = checkLatestChildBirthToBirth80(mergedMob);
  if (lateChild) warnings.push(lateChild);

  const manyChildren = checkTooManyChildren18(mergedMob);
  if (manyChildren) warnings.push(manyChildren);

  const manyFathers = checkTooManyFathers2(mergedMob);
  if (manyFathers) warnings.push(manyFathers);

  const manyMothers = checkTooManyMothers2(mergedMob);
  if (manyMothers) warnings.push(manyMothers);

  const blankName = checkHasBlankName(mergedMob);
  if (blankName) warnings.push(blankName);

  const female45 = checkLatestChildBirthToBirthFemale45(mergedMob);
  if (female45) warnings.push(female45);

  const deathAfterChild = checkHasDeathAfterChildBirth90(mergedMob);
  if (deathAfterChild) warnings.push(deathAfterChild);

  const deathAfterParent = checkHasChildDeathAfterParentBirth200(mergedMob);
  if (deathAfterParent) warnings.push(deathAfterParent);

  const childRange = checkChildBirthRange40(mergedMob);
  if (childRange) warnings.push(childRange);

  const earlyChildMarriage = checkEarliestChildMarriageToBirth30(mergedMob);
  if (earlyChildMarriage) warnings.push(earlyChildMarriage);

  const lateChildBirth = checkLatestChildBirthToMarriage35(mergedMob);
  if (lateChildBirth) warnings.push(lateChildBirth);

  const youngSpouse = checkHasYoungSpouse15(mergedMob);
  if (youngSpouse) warnings.push(youngSpouse);

  const christeningBeforeBirth = checkHasChristeningBeforeBirth(mergedMob);
  if (christeningBeforeBirth) warnings.push(christeningBeforeBirth);

  const eventBeforeChristening = checkHasEventBeforeChristening365_3(mergedMob);
  if (eventBeforeChristening) warnings.push(eventBeforeChristening);

  const manyBirthDates = checkTooManyBirthDates2(mergedMob);
  if (manyBirthDates) warnings.push(manyBirthDates);

  const manyDeathDates = checkTooManyDeathDates2(mergedMob);
  if (manyDeathDates) warnings.push(manyDeathDates);

  const burialBeforeDeath = checkHasBurialBeforeDeath(mergedMob);
  if (burialBeforeDeath) warnings.push(burialBeforeDeath);

  // One per posthumous child, so these are arrays rather than nullables.
  warnings.push(...checkHasDeathBeforeChildBirth30_10(mergedMob));
  warnings.push(...checkHasDeathBeforeChildBirth365_2(mergedMob));
  warnings.push(...checkHasDeathBeforeChildBirthFemale2(mergedMob));
  warnings.push(...checkHasDeathBeforeChildBirthFemale365(mergedMob));

  const childMarriage15 = checkChildMarriageToMarriage15(mergedMob);
  if (childMarriage15) warnings.push(childMarriage15);

  const diffSurnameMale = checkHasDiffSurnameMale(mergedMob);
  if (diffSurnameMale) warnings.push(diffSurnameMale);

  // ─── Relative-mob checks (warnings.java:188-556) ────────────────────────
  // relativeMobs is built once at the top of this function and threaded
  // through; the helpers internally re-derive male/female sub-lists where
  // Java does.
  const relDeathRange = checkRelativesDeathRangeGreaterThan2(mergedMob, relativeMobs);
  if (relDeathRange) warnings.push(relDeathRange);

  warnings.push(...checkRelativesEarliestChildBirthToBirth12(relativeMobs));

  const relEventBeforeChristening = checkRelativesHasEventBeforeChristening365_3(
    mergedMob,
    relativeMobs,
  );
  if (relEventBeforeChristening) warnings.push(relEventBeforeChristening);

  const femaleRelChild14 = checkFemaleRelativesEarliestChildBirthToBirth14(
    mergedMob,
    relativeMobs,
  );
  if (femaleRelChild14) warnings.push(femaleRelChild14);

  const maleRelChild14 = checkMaleRelativesEarliestChildBirthToBirth14(
    mergedMob,
    relativeMobs,
  );
  if (maleRelChild14) warnings.push(maleRelChild14);

  const femRelChild45 = checkFemaleRelativesLatestChildBirthToBirth45(
    mergedMob,
    relativeMobs,
  );
  if (femRelChild45) warnings.push(femRelChild45);

  warnings.push(...checkRelativesHasDeathBeforeChildBirth365_2(relativeMobs));
  warnings.push(...checkRelativesHasDeathBeforeChildBirth30_10(relativeMobs));

  const relEarlyChildMarriage = checkRelativesEarliestChildMarriageToBirth30(
    mergedMob,
    relativeMobs,
  );
  if (relEarlyChildMarriage) warnings.push(relEarlyChildMarriage);

  warnings.push(
    ...checkFemaleRelativesHasDeathBeforeChildBirth365(mergedMob, relativeMobs),
  );
  warnings.push(
    ...checkFemaleRelativesHasDeathBeforeChildBirth2(mergedMob, relativeMobs),
  );

  const relLateChildMarriage = checkRelativesLatestChildBirthToMarriage35(
    mergedMob,
    relativeMobs,
  );
  if (relLateChildMarriage) warnings.push(relLateChildMarriage);

  const relLateChildBirth = checkRelativesLatestChildBirthToBirth80(
    mergedMob,
    relativeMobs,
  );
  if (relLateChildBirth) warnings.push(relLateChildBirth);

  const relChildMarriage = checkRelativesChildMarriageToMarriage15(
    mergedMob,
    relativeMobs,
  );
  if (relChildMarriage) warnings.push(relChildMarriage);

  const relDeathAfterChild = checkRelativesHasDeathAfterChildBirth90(
    mergedMob,
    relativeMobs,
  );
  if (relDeathAfterChild) warnings.push(relDeathAfterChild);

  const relAge120 = checkRelativesHasAgeRangeGreaterThan120(
    mergedMob,
    relativeMobs,
  );
  if (relAge120) warnings.push(relAge120);

  const relChildDeath200 = checkRelativesHasChildDeathAfterParentBirth200(
    mergedMob,
    relativeMobs,
  );
  if (relChildDeath200) warnings.push(relChildDeath200);

  const maleRelDiffSurname = checkMaleRelativesHasDiffSurname(
    mergedMob,
    relativeMobs,
  );
  if (maleRelDiffSurname) warnings.push(maleRelDiffSurname);

  // Tier A (date-sequence on relatives) and Tier B (missingSurnames,
  // missingGivenNamesWithoutExactBirthLikeDate, relativesTooMany*,
  // relativesBirthLikeRangeGreaterThan8, relativesChildBirthRange40) are
  // merge-only — warnings.java gates them on !isFinalWarnings, so they now
  // live in calculateNonFinalWarnings above and no longer run in final mode.

  // Tier C — similar-child / similar-spouse duplicate detection.
  const simChildren = checkSimilarChildren(mergedMob);
  if (simChildren) warnings.push(simChildren);

  const simChildrenConflict = checkSimilarChildrenConflictingDates(mergedMob);
  if (simChildrenConflict) warnings.push(simChildrenConflict);

  const simSpouses = checkSimilarSpouses(mergedMob);
  if (simSpouses) warnings.push(simSpouses);

  const simSpousesConflict = checkSimilarSpousesConflictingDates(mergedMob);
  if (simSpousesConflict) warnings.push(simSpousesConflict);

  // Tier C — close child events.
  const closeBirths = checkHasCloseChildBirthsIgnoreSimilarChildren(mergedMob);
  if (closeBirths) warnings.push(closeBirths);

  // hasCloseChildChristenings6_30 is merge-only (warnings.java:675) — moved to
  // calculateNonFinalWarnings.

  // Tier D — dissimilar spouses same marriage year.
  const dissimilarSpouses = checkHasDissimilarSpousesWithSameMarriageYear(mergedMob);
  if (dissimilarSpouses) warnings.push(dissimilarSpouses);

  // Issue #4345: one per interleaving spouse pair.
  warnings.push(...checkInterleavedChildren(mergedMob));

  // Project rule: event in a country inconsistent with birth and death.
  const eventInOtherCountry = checkHasEventInOtherCountry(mergedMob);
  if (eventInOtherCountry) warnings.push(eventInOtherCountry);

  // Project rule: a fact's place text names a country its standard_place contradicts.
  const placeStandardOtherCountry = checkHasPlaceStandardOtherCountry(mergedMob);
  if (placeStandardOtherCountry) warnings.push(placeStandardOtherCountry);

  // Issue #4287. The per-child and per-spouse checks return arrays.
  for (const w of [
    checkHasDeathBeforeBirth(mergedMob),
    checkHasDeathBeforeBirthEstimated(mergedMob),
    checkHasMarriageBeforeBirth(mergedMob),
    checkHasMarriageBeforeBirthEstimated(mergedMob),
    checkHasMarriageAfterDeath(mergedMob),
    checkHasCoupleWithSelf(mergedMob),
    checkLatestChildBirthToBirth75(mergedMob),
    checkTooManyParents3(mergedMob),
    checkHasLateChristening18(mergedMob),
  ]) {
    if (w) warnings.push(w);
  }
  warnings.push(...checkHasChildBornBeforeParent(mergedMob));
  warnings.push(...checkHasChildBornBeforeParentEstimated(mergedMob));
  warnings.push(...checkHasSpouseNotAliveTogether(mergedMob));
  warnings.push(...checkHasSpouseNotAliveTogetherEstimated(mergedMob));
  warnings.push(...checkEarliestChildEventToBirth12(mergedMob));
  warnings.push(...checkEarliestChildEventToBirth12Estimated(mergedMob));
  warnings.push(...checkHasSpouseWhoIsAncestor(mergedMob));
  warnings.push(...checkHasSpouseWhoIsSibling(mergedMob));

  // Data-quality tags last (lead, 2026-11-05); the tool re-sorts after it
  // appends hasBirthFarFromParentsResidence.
  for (const w of [checkNoGenderFound(mergedMob), checkNonStandardDate(mergedMob), checkNonStandardPlace(mergedMob)]) {
    if (w) warnings.push(w);
  }

  return warnings;
}

// ─── Birthplace far from the parents' residence (project rule) ──────────────
// Issue #1962 item 3; thresholds ruled by the lead 2026-08-31, look-up-at-check-
// time 2026-09-27. Emitted only by the person_warnings tool: it needs place
// coordinates, a network lookup, and calculateWarnings stays synchronous and
// offline for the write gate and merge_warnings.

export interface PersonWarningsOptions {
  /** Coordinates for a standard place name; null when unknown. Default: Places lookup. */
  placeCoords?: PlaceCoordsResolver;
  /** Cap on the whole lookup step; past it the check is skipped. */
  lookupBudgetMs?: number;
  /** How the person and family are read. Default: FamilySearch, through
   *  person_read's code. A function parameter, so no model can reach it. */
  readPerson?: (personId: string, principal: Principal) => Promise<PersonWarningsRead>;
  /** The read budget (LIST_READ_BUDGET_MS unless a test sets one): the list
   *  form's one budget for all its reads, and the single call's cap on its read. */
  listReadBudgetMs?: number;
}

export const PLACE_LOOKUP_BUDGET_MS = 30_000;
const BIRTH_RESIDENCE_WINDOW_YEARS = 20;
const BIRTH_ANCHOR_TYPES = ["Birth", "Christening", "Baptism"] as const;

interface DatedPlaceFact {
  fact: SimplifiedFact;
  place: string;
  minYear: number;
  maxYear: number;
}

export interface BirthResidencePair {
  birth: DatedPlaceFact;
  parent: SimplifiedPerson;
  residence: DatedPlaceFact;
  thresholdMiles: number;
}

/** Year bounds of a standard date, or null when absent or open-ended (Bef/Aft). */
function boundedYears(fact: SimplifiedFact): { minYear: number; maxYear: number } | null {
  const std = getStandardDate(fact);
  if (!std || earliestIsUnbounded(std) || latestIsUnbounded(std)) return null;
  const minYear = earliestYear(std);
  const maxYear = latestYear(std);
  return minYear === null || maxYear === null ? null : { minYear, maxYear };
}

/**
 * The anchor's birth place paired with each parent residence dated within 20
 * years of the birth under every reading. Pure: no lookups. Empty when the birth
 * has no placed anchor or no bounded date, or when no residence qualifies.
 */
export function birthResidencePairs(mob: Mob): BirthResidencePair[] {
  const facts = mob.getPerson().facts ?? [];
  const placed = (type: string) => facts.find((f) => f.type === type && f.standard_place);
  const anchorFact = BIRTH_ANCHOR_TYPES.map(placed).find((f) => f !== undefined);
  if (!anchorFact?.standard_place) return [];
  const years =
    boundedYears(anchorFact) ??
    facts
      .filter((f) => f.type !== undefined && BIRTHLIKE_FACT_TYPES.has(f.type))
      .map(boundedYears)
      .filter((y): y is { minYear: number; maxYear: number } => y !== null)
      .sort((a, b) => a.minYear - b.minYear)[0];
  if (!years) return [];
  const birth: DatedPlaceFact = { fact: anchorFact, place: anchorFact.standard_place, ...years };
  const thresholdMiles = birthThresholdMiles(years.minYear, years.maxYear);

  const pairs: BirthResidencePair[] = [];
  for (const parent of mob.getParents()) {
    for (const fact of parent.facts ?? []) {
      if (!fact.type || !RESIDENCELIKE_FACT_TYPES.has(fact.type) || !fact.standard_place) continue;
      const r = boundedYears(fact);
      if (!r) continue;
      if (r.maxYear - birth.minYear > BIRTH_RESIDENCE_WINDOW_YEARS) continue;
      if (birth.maxYear - r.minYear > BIRTH_RESIDENCE_WINDOW_YEARS) continue;
      pairs.push({ birth, parent, residence: { fact, place: fact.standard_place, ...r }, thresholdMiles });
    }
  }
  return pairs;
}

/** The first pair farther apart than its era allows, as a warning; pairs with an unknown place are skipped. */
export function checkBirthFarFromParentsResidence(
  mob: Mob,
  pairs: BirthResidencePair[],
  coords: Map<string, PlaceCoords | null>,
): PersonWarning | null {
  for (const pair of pairs) {
    const a = coords.get(pair.birth.place);
    const b = coords.get(pair.residence.place);
    if (!a || !b) continue;
    const { miles } = haversineDistance(a.latitude, a.longitude, b.latitude, b.longitude);
    if (miles <= pair.thresholdMiles) continue;
    const factOf = (f: SimplifiedFact): WarningFact[] =>
      f.id ? [{ id: f.id, type: f.type ?? "", date: f.date ?? f.standard_date ?? null }] : [];
    const warning: PersonWarning = {
      scoreType: COHERENCE,
      issueType: HAS_BIRTH_FAR_FROM_PARENTS_RESIDENCE,
      severity: "implausible",
      personId: mob.anchorId,
      personName: getPersonName(mob.getPerson()),
      facts: [...factOf(pair.birth.fact), ...factOf(pair.residence.fact)],
      message:
        `${pair.birth.fact.type} in ${pair.birth.place} is ${miles} miles from ` +
        `${getPersonName(pair.parent)}'s ${pair.residence.fact.type} in ${pair.residence.place} ` +
        `(${pair.residence.fact.standard_date ?? pair.residence.fact.date}), more than the ` +
        `${pair.thresholdMiles}-mile limit for a birth in that era.`,
    };
    if (pair.parent.id) warning.relatedPersonId = pair.parent.id;
    return warning;
  }
  return null;
}

// ─── MCP tool entry point ───────────────────────────────────────────────────
// Single-person mode: read tree.gedcomx.json, build a Mob anchored on the
// requested person, then call calculateWarnings with `isFinalWarnings=true`.

/** The most anchors one list call checks. */
export const MAX_PERSONS = 50;

/** `personId` as the ids to check, and whether the caller sent a list. A list, or
 *  a string holding a JSON array, is a list call; any other string is one id.
 *  Never coerces: an empty, mixed or oversized list is an error, as in
 *  research_query's `filterValues`. */
export function personIdsOf(value: unknown): { ids: string[]; isList: boolean } {
  let list: unknown = value;
  if (typeof value === "string") {
    if (!value.trim().startsWith("[")) return { ids: [value], isList: false };
    try {
      list = JSON.parse(value);
    } catch {
      throw new Error(
        `personId starts with '[' but is not a JSON array (got ${JSON.stringify(value)}). ` +
          `Send one id as a string, or a list such as ["I1","I2"].`,
      );
    }
  }
  if (!Array.isArray(list)) {
    throw new Error(`personId must be a string or a list of strings (got ${JSON.stringify(value)}).`);
  }
  if (list.length === 0) throw new Error("personId is an empty list. Send at least one id.");
  if (!list.every((v) => typeof v === "string" && v.length > 0)) {
    throw new Error(`personId must list non-empty id strings (got ${JSON.stringify(list)}).`);
  }
  const ids = [...new Set(list as string[])];
  if (ids.length > MAX_PERSONS) {
    throw new Error(`personId lists ${ids.length} ids; the limit is ${MAX_PERSONS} per call. Split the list.`);
  }
  return { ids, isList: true };
}

/** One PROBLEM's identity across overlapping relative circles. The same problem
 *  reaches a list call twice under different tags: anchored on the son, a
 *  father's too-early parenthood is `relativesEarliestChildBirthToBirth12`;
 *  anchored on the father it is `earliestChildBirthToBirth12`, and the 14-year
 *  pair even swaps `personId` and `relatedPersonId`
 *  (`maleRelativesEarliestChildBirthToBirth14` vs `earliestChildBirthToBirthMale14`).
 *  So the key is the tag with its relatives prefix and gender word dropped, the
 *  two people in either order, and the facts -- all three must match. It is not
 *  `warningId` (validation/introduced-warnings.ts), which keys the write gate on
 *  the exact tag. */
export function problemKey(w: PersonWarning): string {
  const kind = w.issueType
    .replace(/^(male|female)?relatives/i, "")
    .replace(/(male|female)(?=\d)/i, "")
    .toLowerCase();
  const people = [w.personId, w.relatedPersonId ?? ""].sort().join("+");
  const factIds = (w.facts ?? []).map((f) => f.id).sort();
  return `${kind}|${people}|${factIds.join(",")}`;
}

export async function personWarningsTool(
  input: PersonWarningsInput,
  principal: Principal,
  opts: PersonWarningsOptions = {},
): Promise<PersonWarningsResult> {
  if (!input?.personId || (typeof input.personId !== "string" && !Array.isArray(input.personId))) {
    throw new Error("personId is required");
  }
  const { ids, isList } = personIdsOf(input.personId);
  const read = opts.readPerson ?? readFromFamilySearch;

  if (isList) return listWarnings(ids, principal, read, opts);

  // The read is capped like each of the list form's reads, so the read and the
  // place lookups below (PLACE_LOOKUP_BUDGET_MS) stay inside the 60 s per-call cap.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(LIST_READ_TIMED_OUT)), opts.listReadBudgetMs ?? LIST_READ_BUDGET_MS);
  });
  const fetched = await Promise.race([read(ids[0], principal), timedOut]).finally(() => clearTimeout(timer));
  const anchor = anchorIn(fetched, ids[0]);
  const tree = fetched.tree;

  // Single-anchor / final mode: target === candidate === merged, isFinal=true
  // (warnings.java:118 getWarnings(mob, mob, mob, true)). The merge-only bucket
  // and the marriage-guarded checks self-suppress in this configuration.
  const mob = new Mob(tree, anchor.id!);
  const warnings = calculateWarnings(mob, mob, mob, /* isFinalWarnings */ true);

  const pairs = birthResidencePairs(mob);
  if (pairs.length > 0) {
    const coords = await lookupWithin(
      pairs.flatMap((p) => [p.birth.place, p.residence.place]),
      opts.placeCoords ?? ((name) => standardPlaceToCoords(name)),
      opts.lookupBudgetMs ?? PLACE_LOOKUP_BUDGET_MS,
    );
    const far = checkBirthFarFromParentsResidence(mob, pairs, coords);
    if (far) warnings.push(far);
  }
  const ordered = dataQualityLast(warnings);
  return { warningCount: ordered.length, warnings: ordered };
}


/** Most FamilySearch reads a list call has in flight at once. */
export const LIST_READ_CONCURRENCY = 5;
/** One budget for all of a list call's reads, so the reads and the place lookups
 *  after them (PLACE_LOOKUP_BUDGET_MS) stay inside the 60 s per-call cap. */
export const LIST_READ_BUDGET_MS = 25_000;
/** An id the list call's read budget ran out before. */
export const LIST_READ_TIMED_OUT = "not read: the time limit for this call ran out before this person was read";

/**
 * A list call: every anchor read from FamilySearch and checked, in request
 * order. The protections a list needs (person-warnings-tool-spec.md, "List
 * form"): an id that cannot be read answers its own `error` and never sinks the
 * batch; the reads run a few at a time inside ONE budget, and an id the budget
 * ran out before answers its own `error`; every anchor's place lookups share ONE
 * budget, and an anchor whose check could not complete says `not_checked` rather
 * than going silent; a warning an earlier anchor already reported is counted, not
 * repeated; and the single-id call is untouched.
 */
async function listWarnings(
  ids: string[],
  principal: Principal,
  read: (personId: string, principal: Principal) => Promise<PersonWarningsRead>,
  opts: PersonWarningsOptions,
): Promise<PersonWarningsResult> {
  type Anchor = { personId: string; mob?: Mob; warnings?: PersonWarning[]; pairs?: BirthResidencePair[]; error?: string };
  const deadline = Date.now() + (opts.listReadBudgetMs ?? LIST_READ_BUDGET_MS);
  const anchors: Anchor[] = await mapWithConcurrency(ids, LIST_READ_CONCURRENCY, async (personId): Promise<Anchor> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { personId, error: LIST_READ_TIMED_OUT };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(LIST_READ_TIMED_OUT)), remaining);
    });
    try {
      const fetched = await Promise.race([read(personId, principal), timedOut]);
      const anchor = anchorIn(fetched, personId);
      const mob = new Mob(fetched.tree, anchor.id!);
      return {
        personId,
        mob,
        warnings: calculateWarnings(mob, mob, mob, /* isFinalWarnings */ true),
        pairs: birthResidencePairs(mob),
      };
    } catch (err) {
      return { personId, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  });

  const places = anchors.flatMap((a) => (a.pairs ?? []).flatMap((p) => [p.birth.place, p.residence.place]));
  const coords = places.length
    ? await lookupWithin(
        places,
        opts.placeCoords ?? ((name) => standardPlaceToCoords(name)),
        opts.lookupBudgetMs ?? PLACE_LOOKUP_BUDGET_MS,
      )
    : new Map();

  const seen = new Set<string>();
  const results: PersonWarningsListEntry[] = [];
  for (const a of anchors) {
    if (a.error !== undefined || !a.mob || !a.warnings) {
      results.push({ personId: a.personId, error: a.error });
      continue;
    }
    let all = [...a.warnings];
    let birthplaceCheck: BirthplaceCheck = "not_applicable";
    if (a.pairs && a.pairs.length > 0) {
      const far = checkBirthFarFromParentsResidence(a.mob, a.pairs, coords);
      if (far) all.push(far);
      const unresolved = a.pairs.some((p) => !coords.get(p.birth.place) || !coords.get(p.residence.place));
      birthplaceCheck = far || !unresolved ? "checked" : "not_checked";
    }
    all = dataQualityLast(all);
    const fresh = all.filter((w) => {
      const key = problemKey(w);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    results.push({
      personId: a.personId,
      warningCount: fresh.length,
      warnings: fresh,
      alreadyReported: all.length - fresh.length,
      birthplaceCheck,
    });
  }
  return { warningCount: seen.size, results };
}
