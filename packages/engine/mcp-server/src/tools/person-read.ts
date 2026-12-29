import type { Principal } from "../auth/principal.js";
import { RoutineAnswer } from "../tool-result.js";
import { dropDanglingEdges, describeDroppedEdges } from "../utils/tree-graph.js";
import {
  toSimplifiedStandardized,
  simplifySourceDescription,
} from "../utils/gedcomx-convert.js";
import { fsFetch } from "../utils/fs-fetch.js";
import { fixturePersonRead, loadTreeFixture } from "../utils/tree-fixture.js";
import {
  TREE_PERSONS_BASE,
  TREE_PERSON_ACCEPT,
  classifyTreePersonStatus,
  extractPersonId,
} from "../utils/tree-person-status.js";
import {
  fetchMemories,
  fetchPortraitId,
  filterSourceStyle,
  isStoryText,
  rankForTranscription,
  type Memory,
} from "../utils/memories.js";
import {
  fetchRelativeSources,
  fetchSourceDescriptions,
  type RelativeSourcesResult,
} from "../utils/relative-sources.js";
import { VITAL_PRIMARY_TYPES } from "../utils/merge-gedcomx.js";
import { dropMergedRelatives, mergedInto, readChangeLog, removalsFrom } from "../utils/tree-changes.js";
import { mapWithConcurrency } from "../utils/place-resolver.js";
import { recordArkOf } from "../utils/ark.js";
import { relationshipEndpoints } from "../utils/relationship-endpoints.js";
import { foldTitleText } from "../utils/title-match.js";
import type {
  GedcomX,
  GedcomXFact,
  GedcomXRelationship,
  GedcomXSourceDescription,
  GedcomXSourceReference,
  SimplifiedGedcomX,
  SimplifiedPerson,
  SimplifiedRelationship,
} from "../types/gedcomx.js";
import { fulltextSearchTool } from "./fulltext-search.js";
import type { FulltextResult } from "../types/fulltext-search.js";
import type {
  FamilyRecord,
  FamilySearch,
  RemovedFromTree,
  FSChildAndParentsRelationship,
  FSFact,
  FSPerson,
  FSRelationship,
  FSResourceRef,
  FSSourceDescription,
  FSTreeResponse,
  PersonReadResult,
  PersonReadToolInput,
  TreeFact,
  TreeName,
  TreePerson,
  TreeRelationship,
  TreeSource,
  TreeSourceRef,
} from "../types/person-read.js";
import { rejectedTokenMessage } from "../auth/config.js";

const API_BASE = TREE_PERSONS_BASE;
const ACCEPT_HEADER = TREE_PERSON_ACCEPT;
const MAX_REDIRECTS = 1;
const PARENT_CHILD_URI = "http://gedcomx.org/ParentChild";

// ─── MCP schema ───────────────────────────────────────────────────────────

export const personReadToolSchema = {
  name: "person_read",
  description:
    "Read person data from the FamilySearch Family Tree. " +
    "Returns simplified GEDCOMX (persons, relationships, sources): the person, " +
    "their parents, siblings, spouses and children, and the sources attached " +
    "to the subject (`persons[0]`) and to the relationships that name the " +
    "subject, each linked from those `sources` refs. Relatives carry only " +
    "names and birth, christening, baptism, death and burial facts, and no " +
    "sources; marriages are on the Couple relationships. A source with a " +
    "record link carries a title and link but no citation — `record_read` " +
    "returns the citation. For a non-living subject it also returns " +
    "source-style memories (scanned wills, certificates, obituaries) as a " +
    "title and links (`url`, `artifact_url`) with no text: `image_read` " +
    "(memoryArtifactUrl) shows one. " +
    "When the tree has no spouse, child or dated death for the subject, " +
    "`familySearches` may list ready `fulltext_search` queries that pair the " +
    "family surname, in every spelling its siblings used, with a sister's " +
    "married surname or the subject's given name, or a parent's plain name with the " +
    "family's last town: run each, passing its place, yearFrom, yearTo and count when given. " +
    "`familyRecords` lists records person_read already found, in the county, or the state " +
    "or province, where a sister died and the years after, that name her and another of the " +
    "family: open each with image_read before you conclude, since an estate or will there " +
    "may name the subject. " +
    "`removedFromTree` lists what was taken off the subject in Family Tree, from its " +
    "change log: relatives detached (`personIds`) and sources removed, each with its " +
    "date and the reason given. A relative removed for want of a source may still be " +
    "right: read them and look for a record that proves or disproves the link. A " +
    "removed source with a record link may be the subject's own record under another " +
    "name: read it with `record_read`. " +
    "To keep what you find about a Family Tree person, copy them into the " +
    "researcher's own tree with user_tree_copy. " +
    "Requires authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      personId: {
        type: "string",
        description: 'FamilySearch person ID (e.g., "KNDX-MKG"). Required.',
      },
      relatives: {
        type: "boolean",
        description: "Ignored: relatives are always returned.",
      },
      sourceDescriptions: {
        type: "boolean",
        description:
          "Ignored: the subject's and the relationships' attached sources are "
          + "always returned, on the relationships that name the subject; relatives' " +
          "own are not.",
      },
    },
    required: ["personId"],
  },
} as const;

// ─── Entry point ──────────────────────────────────────────────────────────

export async function personReadTool(input: PersonReadToolInput, principal: Principal): Promise<PersonReadResult> {
  // `relatives` and `sourceDescriptions` are accepted and ignored: both are
  // always read (lead rulings 2026-09-22 via #2666, and 2026-09-27). Rejecting
  // them would break a prompt already in flight that still passes them. It
  // reads and writes no project state (#4961): a stale `projectPath` is ignored.
  const { personId } = input;
  if (typeof personId !== "string" || personId.trim() === "") {
    throw new Error(
      "The person_read tool requires a non-empty personId string (e.g., \"KNDX-MKG\").",
    );
  }
  // One clock for the read and the sister reads after it, anchored at entry, so the
  // family searches can never push the call past the bridge abort.
  const deadline = Date.now() + PERSON_READ_BUDGET_MS;
  const asked = personId.trim();
  const { result: full, resolvedId } = await readPerson(
    asked,
    { relativeSources: false, subjectEdgeSourcesOnly: true, deadline },
    principal,
  );
  let answer = trimPersonReadForModel(full);
  if (resolvedId !== asked) answer = { ...answer, notes: [...(answer.notes ?? []), mergeNote(asked, resolvedId)] };
  const [{ familySearches, familyRecords }, removed] = await Promise.all([
    buildFamilySearches(full, principal, deadline),
    buildRemovedFromTree(full, principal, deadline),
  ]);
  return {
    ...answer,
    ...(familyRecords.length > 0 ? { familyRecords } : {}),
    ...(familySearches.length > 0 ? { familySearches } : {}),
    ...(removed.length > 0 ? { removedFromTree: removed } : {}),
  };
}

// ─── Removed from the tree ────────────────────────────────────────────────

/** Most removed sources looked up for a title (six at a time, on the shared deadline), and
 *  most entries returned. The lookup comes before the ranking, and a description id does
 *  not say which site the source is from, so the cap is set past any removed-source count
 *  measured (7 on KZ4N-H9V): a FamilySearch record removed long ago is not cut for newer
 *  other-site links. */
const REMOVED_SOURCE_LOOKUP_MAX = 100;
const REMOVED_MAX = 20;
/** Most listed relatives whose merge status is read (six at a time), and how many at once. */
const REMOVED_PERSON_CHECK_MAX = 40;
const REMOVED_CHECK_CONCURRENCY = 6;

/** A source as one record, whatever its description id: a FamilySearch record's canonical
 *  ARK, else its link, else its title and citation; undefined when it has none of them. */
function sourceKey(s: { title?: string; url?: string; citation?: string }): string | undefined {
  const url = s.url?.trim();
  if (url) return recordArkOf(url) ?? url;
  const text = `${s.title?.trim() ?? ""}\n${s.citation?.trim() ?? ""}`;
  return text.trim() === "" ? undefined : `text:${text}`;
}

/**
 * `person_read`'s `removedFromTree`: the relatives detached from the subject and the
 * sources removed from them, from the subject's change log, each with its date and the
 * reason given. Empty for a living subject, past a starting-tree fixture, on any failure
 * and past the deadline. A removed source whose description cannot be read is left out.
 * Never throws: the read itself has already succeeded.
 */
export async function buildRemovedFromTree(
  full: PersonReadResult,
  principal: Principal,
  deadline: number,
): Promise<RemovedFromTree[]> {
  try {
    const subject = full.persons[0];
    if (!subject || subject.living) return [];
    if (await loadTreeFixture(principal)) return [];
    const log = await readChangeLog(subject.id, principal, deadline);
    if (!log) {
      process.stderr.write(`person_read: change log not read for ${subject.id}\n`);
      return [];
    }
    const current = new Set(full.persons.map((p) => p.id));
    const found = removalsFrom(log, subject.id, current, new Set(full.sources.map((s) => s.id)));
    // A relative merged away into one the subject shows or another removal lists is a
    // duplicate tidied away. Read concurrently with the source lookups below.
    const checked = [...new Set(found.flatMap((d) => d.personIds ?? []))].slice(0, REMOVED_PERSON_CHECK_MAX);
    const survivorsRead = mapWithConcurrency(checked, REMOVED_CHECK_CONCURRENCY, (id) =>
      mergedInto(id, principal, deadline),
    );
    const lookups = [
      ...new Set(found.map((d) => d.descriptionId).filter((id): id is string => !!id)),
    ].slice(0, REMOVED_SOURCE_LOOKUP_MAX);
    const titled = new Map<string, { title: string; url?: string }>();
    const keys = new Map<string, string>();
    if (lookups.length > 0) {
      const got = await fetchSourceDescriptions(lookups, principal, deadline);
      if (got.skipped.length > 0) {
        process.stderr.write(`person_read: ${got.skipped.length} removed source(s) not read for ${subject.id}\n`);
      }
      const shaped = new Map(shapeDescriptions(got.descriptions).map((s) => [s.id, s]));
      // Keyed by the id asked for: a description can answer under another id.
      for (const asked of lookups) {
        const s = shaped.get(asked) ?? shaped.get(got.idsBy?.[asked]?.[0] ?? "");
        if (!s) continue;
        titled.set(asked, { title: s.title, ...(s.url ? { url: s.url } : {}) });
        const key = sourceKey(s);
        if (key) keys.set(asked, key);
      }
    }
    const out: RemovedFromTree[] = [];
    const statuses = await survivorsRead;
    const survivors = new Map<string, string>();
    checked.forEach((id, i) => {
      const s = statuses[i];
      if (s) survivors.set(id, s);
    });
    const drafts = dropMergedRelatives(found, survivors, current);
    // A source attached twice has two description ids: match by the record it names, on the
    // subject or on an edge, since either way the read's `sources[]` still holds it.
    const attached = new Set(full.sources.flatMap((s) => sourceKey(s) ?? []));
    const listed = new Set<string>();
    for (const { descriptionId, ...rest } of drafts) {
      if (descriptionId === undefined) out.push(rest);
      else {
        const source = titled.get(descriptionId);
        if (!source) continue;
        const key = keys.get(descriptionId);
        if (key !== undefined) {
          if (attached.has(key) || listed.has(key)) continue;
          listed.add(key);
        }
        out.push({ ...rest, source });
      }
    }
    // Relatives first, then sources that link to a FamilySearch record (`record_read`
    // reads them), then the rest; newest first within each. A stable sort.
    const rank = (r: RemovedFromTree): number =>
      r.personIds ? 0 : r.source?.url && RECORD_ARK.test(r.source.url) ? 1 : 2;
    return out.sort((a, b) => rank(a) - rank(b)).slice(0, REMOVED_MAX);
  } catch (err) {
    process.stderr.write(`person_read: change log read failed: ${String(err)}\n`);
    return [];
  }
}

/** The note a merged read carries: the id asked for answers 301, the read follows it,
 *  and without this line nothing in the answer says the two ids are one person. */
export function mergeNote(asked: string, resolvedId: string): string {
  return (
    `${asked} was merged into ${resolvedId} in Family Tree. This answer is ${resolvedId}, ` +
    `the surviving person (persons[0]).`
  );
}

// ─── Family searches ──────────────────────────────────────────────────────

/** Most sisters read for a married surname, and the timeout on each read. */
const FAMILY_SEARCH_SISTER_CAP = 8;
const FAMILY_SEARCH_READ_TIMEOUT_MS = 10_000;
/** Most searches `familySearches` offers. */
const FAMILY_SEARCH_MAX = 4;

const surnameKey = (s: string): string => s.trim().toLowerCase();
const firstWord = (s: string | undefined): string => s?.trim().split(/\s+/)[0] ?? "";

/** A sister's married surname, read from her spouse in the tree, and the year and
 *  region of her dated death or burial when the tree has them. */
export interface SisterSpouse {
  sister: string;
  /** The sister's person id: one entry per husband, so a sister married twice is two. */
  sisterId?: string;
  surname: string;
  diedYear?: number;
  diedRegion?: string;
  diedCounty?: string;
}

/** Years after a sister's death that her estate search covers: a will is proved
 *  within months, an heir's own estate can follow years later. */
const SISTER_SEARCH_YEARS = 10;
/** Most narrowed sister searches `familySearches` adds after the wide ones. */
const FAMILY_DATED_SEARCH_MAX = 2;

/**
 * True when the tree has lost the subject after the start of life: no spouse, no
 * child and no dated death or burial. Only then does `person_read` look for
 * family searches, so a well-kept person costs no extra request.
 */
export function treeStopsEarly(full: PersonReadResult): boolean {
  const subject = full.persons[0];
  if (!subject || subject.living) return false;
  const married = full.relationships.some(
    (r) => r.type === "Couple" && (r.person1 === subject.id || r.person2 === subject.id),
  );
  const parent = full.relationships.some((r) => r.type === "ParentChild" && r.parent === subject.id);
  const dies = (subject.facts ?? []).some(
    (f) => (f.type === "Death" || f.type === "Burial") && (f.standard_date ?? f.date) !== undefined,
  );
  return !married && !parent && !dies;
}

const PATRONYMIC_ENDING = /s+[eo]n$/i;

/** A `fulltext_search` term: quoted when it holds more than one word, since an
 *  unquoted second word beside a `+` term filters nothing. */
const queryTerm = (s: string): string => (/\s/.test(s) ? `"${s}"` : s);

/** One `fulltext_search` term for the family surname in all its spellings. Full-text
 *  search has no fuzzy matching, so a -sen/-son surname (spelled -son once the family
 *  settled abroad) becomes a wildcard over both endings and the letters between, built
 *  from the first three letters before the ending. Any other surname, and one whose
 *  letters before the ending are fewer than three (Olsen: a wildcard needs three), is
 *  sent as the first spelling. */
export function familySurnameTerm(spellings: string[]): string {
  const forms = spellings.map((s) => s.trim()).filter(Boolean);
  if (forms.length === 0) return "";
  const stems = forms.map((s) => (PATRONYMIC_ENDING.test(s) ? s.replace(PATRONYMIC_ENDING, "") : null));
  const prefix = stems[0]?.slice(0, 3) ?? "";
  const patronymic = /^[A-Za-z]{3}$/.test(prefix) && stems.every(
    (stem) => stem !== null && stem.length >= 3 && stem.slice(0, 3).toLowerCase() === prefix.toLowerCase(),
  );
  return patronymic ? `${prefix}*s?n` : queryTerm(forms[0]);
}

/** The subject's surnames, and the other spellings of them its siblings used: a
 *  sibling's surname counts only when it shares the subject's first three letters.
 *  None when the subject has no surname. */
function familySpellings(full: PersonReadResult): { own: string[]; spellings: string[] } | null {
  const subject = full.persons[0];
  if (!subject) return null;
  const own = subject.names.map((n) => n.surname?.trim() ?? "").filter(Boolean);
  if (own.length === 0) return null;
  const ownKeys = new Set(own.map(surnameKey));
  const stem = surnameKey(own[0]).slice(0, 3);
  const { siblings } = distantRelatives(full.relationships, subject.id);
  const spellings: string[] = [];
  for (const p of full.persons) {
    if (!siblings.has(p.id)) continue;
    for (const n of p.names) {
      const s = n.surname?.trim() ?? "";
      const key = surnameKey(s);
      if (s === "" || ownKeys.has(key) || key.slice(0, 3) !== stem) continue;
      if (!spellings.some((x) => surnameKey(x) === key)) spellings.push(s);
    }
  }
  return { own, spellings };
}

/**
 * The searches `familySearches` offers, from the read and the sisters' married
 * surnames. A sibling's surname counts as another spelling of the family's only
 * when it shares the subject's first three letters; any other is a different name.
 */
export function familySearchesFor(full: PersonReadResult, sisterSpouses: SisterSpouse[]): FamilySearch[] {
  const subject = full.persons[0];
  const spelled = familySpellings(full);
  if (!subject || !spelled) return [];
  const { own, spellings } = spelled;
  const family = familySurnameTerm([...own, ...spellings]);
  const familyKeys = new Set([...own, ...spellings].map(surnameKey));

  const searches: FamilySearch[] = [];
  const dated: FamilySearch[] = [];
  const add = (keywords: string, why: string): void => {
    if (!searches.some((s) => s.keywords === keywords)) searches.push({ tool: "fulltext_search", keywords, why });
  };
  for (const m of sisterSpouses) {
    const surname = m.surname.trim();
    if (surname === "" || familyKeys.has(surnameKey(surname))) continue;
    const keywords = `+${family} +${queryTerm(surname)}`;
    const whose = m.sister ? `${m.sister}'s` : "a sister's";
    add(keywords, `the family surname with ${whose} married surname: a sibling's estate, obituary or heir list may name the subject under a later surname and place`);
    if (m.diedYear === undefined) continue;
    const place = m.diedRegion ? queryTerm(m.diedRegion) : undefined;
    if (dated.some((s) => s.keywords === keywords && s.place === place && s.yearFrom === m.diedYear)) continue;
    dated.push({
      tool: "fulltext_search",
      keywords,
      why: `the same search narrowed to ${m.diedRegion ? "where and " : ""}after ${m.sister || "the sister"} died${m.diedRegion ? ` in ${m.diedRegion}` : ""}, for when the wide one returns too many to read: her estate or obituary may name the subject`,
      ...(place ? { place } : {}),
      yearFrom: m.diedYear,
      yearTo: m.diedYear + SISTER_SEARCH_YEARS,
      count: PARENT_SEARCH_COUNT,
    });
  }
  const given = firstWord(subject.names[0]?.given);
  if (given !== "" && spellings.length > 0) {
    add(`+${family} +${queryTerm(given)}`, "the family surname in the spellings its siblings used, with the subject's given name");
  }
  const kept = [...searches.slice(0, FAMILY_SEARCH_MAX), ...dated.slice(0, FAMILY_DATED_SEARCH_MAX)];
  for (const p of parentSearches(full)) {
    if (!kept.some((s) => s.keywords === p.keywords)) kept.push(p);
  }
  return kept;
}

/** Most parent searches `familySearches` adds after the others. */
const FAMILY_PARENT_SEARCH_MAX = 2;
/** `fulltext_search` returns 5 unless told; the measured notice was 10th. */
const PARENT_SEARCH_COUNT = 20;
const PARENT_SEARCH_YEARS = 60;

const parts = (place: string | undefined): string[] =>
  (place ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const yearOf = (f: TreeFact): number | undefined => {
  const m = (f.standard_date ?? f.date)?.match(/\b(\d{4})\b/);
  return m ? Number(m[1]) : undefined;
};
/** A standardized place's country, with a trailing "United Kingdom" dropped for its
 *  constituent country. */
const countryOf = (std: string[]): string | undefined => {
  const p = std.at(-1) === "United Kingdom" && std.length > 1 ? std.slice(0, -1) : std;
  return p.at(-1);
};
/** The level below the country (a province, state or county), or the country when
 *  that is all the place has; "United Kingdom" dropped as in `countryOf`. */
export const regionOf = (std: string[]): string | undefined => {
  const p = std.at(-1) === "United Kingdom" && std.length > 1 ? std.slice(0, -1) : std;
  return p.length > 1 ? p.at(-2) : p.at(-1);
};

/** The county of a standardized place: the part below the state or province in a
 *  place of four parts or more (Perth, Lanark, Ontario, Canada: Lanark), and in a
 *  United Kingdom place the part below the constituent country (Kilbirnie, Ayrshire,
 *  Scotland, United Kingdom: Ayrshire). None for a shorter place. */
export const countyOf = (std: string[]): string | undefined => {
  const uk = std.at(-1) === "United Kingdom" && std.length > 1;
  const p = uk ? std.slice(0, -1) : std;
  if (uk) return p.length >= 3 ? p.at(-2) : undefined;
  return p.length >= 4 ? p.at(-3) : undefined;
};

/** The year, region and county of a person's first dated Death, else Burial: the
 *  region and county only from a standardized place. */
export function diedWhereAndWhen(
  p: TreePerson | undefined,
): { diedYear?: number; diedRegion?: string; diedCounty?: string } {
  const facts = p?.facts ?? [];
  const f =
    facts.find((x) => x.type === "Death" && yearOf(x) !== undefined) ??
    facts.find((x) => x.type === "Burial" && yearOf(x) !== undefined);
  if (!f) return {};
  const std = parts(f.standard_place);
  const region = regionOf(std);
  const county = countyOf(std);
  return { diedYear: yearOf(f), ...(region ? { diedRegion: region } : {}), ...(county ? { diedCounty: county } : {}) };
}
/** The town a notice names: the first part of a place, or for a standardized place of
 *  more than four parts (a district inside a city), the fourth part from the end. */
const townOf = (f: TreeFact): string | undefined => {
  const std = parts(f.standard_place);
  if (std.length > 4) return std[std.length - 4];
  return std[0] ?? parts(f.place)[0];
};
const PATRONYMIC_SURNAME = /(s+[eo]n|dat+er|dot+er|dóttir|dr\.?)$/i;

/**
 * One search per parent: the parent's first given name with the subject's surname, the
 * town of the latest dated Residence among the parents and the subject, and the
 * subject's birth country when both places are standardized and it differs. A death
 * notice, obituary or estate file far from home names the parents this way, not as the
 * tree's full names. The mother comes first: a notice often shortens a man's given
 * name (Wm., Jas.), so the father's search misses more often. A father whose surname
 * is not the subject's gets no search (a stepfather, or a child who took the mother's
 * name), and a patronymic family none: the subject's surname and a differing father's
 * both patronymic, so a Wilson with a stepfather Brown keeps the mother's search.
 */
export function parentSearches(full: PersonReadResult): FamilySearch[] {
  const subject = full.persons[0];
  if (!subject) return [];
  const surname = subject.names[0]?.surname?.trim() ?? "";
  if (surname === "") return [];
  const parentIds = new Set(
    full.relationships
      .filter((r) => r.type === "ParentChild" && r.child === subject.id && r.parent)
      .map((r) => r.parent as string),
  );
  const all = full.persons.filter((p) => parentIds.has(p.id));
  const otherSurname = (p: TreePerson): boolean => {
    const s = p.names[0]?.surname?.trim();
    return p.gender === "Male" && !!s && surnameKey(s) !== surnameKey(surname);
  };
  const patronymicWord = (name: string): boolean =>
    name.split(/\s+/).some((w) => PATRONYMIC_SURNAME.test(w));
  if (
    PATRONYMIC_SURNAME.test(surname) &&
    all.some((p) => otherSurname(p) && patronymicWord(p.names[0]?.surname ?? ""))
  ) return [];
  const fathers = all.filter((p) => p.gender === "Male" && !otherSurname(p));
  const mothers = all.filter((p) => p.gender !== "Male");
  const parents = [...mothers.slice(0, 1), ...fathers.slice(0, 1), ...mothers.slice(1), ...fathers.slice(1)];
  if (parents.length === 0) return [];

  let town: TreeFact | undefined;
  let townYear = -Infinity;
  for (const p of [...all, subject]) {
    for (const f of p.facts ?? []) {
      if (f.type !== "Residence") continue;
      const y = yearOf(f);
      if (y !== undefined && townOf(f) && y > townYear) {
        townYear = y;
        town = f;
      }
    }
  }
  const townName = town ? townOf(town) : undefined;
  if (!town || !townName) return [];
  const terms = [`+${queryTerm(townName)}`];
  const birth = (subject.facts ?? []).find(
    (f) => (f.type === "Birth" || f.type === "Christening") && parts(f.standard_place).length > 0,
  );
  const born = birth ? countryOf(parts(birth.standard_place)) : undefined;
  const townCountry = countryOf(parts(town.standard_place));
  if (born && townCountry && born !== townCountry) terms.push(`+${queryTerm(born)}`);

  const years = (subject.facts ?? []).map(yearOf).filter((y): y is number => y !== undefined);
  const last = years.length > 0 ? Math.max(...years) : undefined;

  const out: FamilySearch[] = [];
  for (const p of parents) {
    const given = firstWord(p.names[0]?.given);
    if (given === "") continue;
    const keywords = [`+"${given} ${surname}"`, ...terms].join(" ");
    if (out.some((s) => s.keywords === keywords)) continue;
    out.push({
      tool: "fulltext_search",
      keywords,
      why: `a parent's plain name with the family's last town${terms.length > 1 ? " and the subject's birth country" : ""}: a death notice, obituary or estate file far from home may name the parents this way; it often shortens a man's given name (Wm., Jas.), so run the mother's search even when the father's finds nothing`,
      ...(last !== undefined ? { yearFrom: last + 1, yearTo: last + PARENT_SEARCH_YEARS } : {}),
      count: PARENT_SEARCH_COUNT,
    });
  }
  return out.slice(0, FAMILY_PARENT_SEARCH_MAX);
}

/** Each sister's married surname, from one read of her with relatives. A failed read
 *  yields none, never an error: the subject's answer stands without it. */
export async function readSisterSpouses(
  full: PersonReadResult,
  principal: Principal,
  deadline: number,
): Promise<SisterSpouse[]> {
  const subject = full.persons[0];
  if (!subject) return [];
  const { siblings } = distantRelatives(full.relationships, subject.id);
  const sisterIds = full.persons
    .filter((p) => siblings.has(p.id) && p.gender === "Female")
    .map((p) => p.id)
    .slice(0, FAMILY_SEARCH_SISTER_CAP);
  const found = await mapWithConcurrency(sisterIds, SIBLING_FANOUT_CONCURRENCY, async (id) => {
    const left = deadline - Date.now();
    if (left <= 0) return [];
    try {
      const res = await fsFetch(principal, buildUrl(id, true, false), {
        headers: { Accept: ACCEPT_HEADER, "Accept-Language": "en" },
        redirect: "manual",
      }, Math.min(FAMILY_SEARCH_READ_TIMEOUT_MS, left));
      let body: FSTreeResponse;
      if (res.status === 301) {
        const merged = await followMergedParent(principal, res, deadline);
        if (!merged) return [];
        body = merged.body;
        id = merged.resolvedId;
      } else if (res.status === 200) {
        body = (await res.json()) as FSTreeResponse;
      } else {
        return [];
      }
      const read = await convertResponse(body, id);
      const spouseIds = read.relationships
        .filter((r) => r.type === "Couple" && (r.person1 === id || r.person2 === id))
        .map((r) => (r.person1 === id ? r.person2 : r.person1));
      const self = read.persons.find((p) => p.id === id);
      const sister = firstWord(self?.names[0]?.given);
      const died = diedWhereAndWhen(self);
      return read.persons
        .filter((p) => spouseIds.includes(p.id))
        .map((p) => ({ sister, sisterId: id, surname: p.names[0]?.surname?.trim() ?? "", ...died }))
        .filter((m) => m.surname !== "");
    } catch {
      return [];
    }
  });
  return found.flat();
}

/** Most sister searches `person_read` runs itself, the timeout on each, and the most
 *  records it keeps from each. */
const SISTER_RECORD_SEARCH_MAX = 2;
const SISTER_RECORD_SEARCH_TIMEOUT_MS = 15_000;
const SISTER_RECORDS_KEPT = 5;

const nameTokens = (s: string): string[] => foldTitleText(s).split(/[^a-z]+/).filter(Boolean);

/** True when a record's name holds this given name and every word of this surname. */
const nameIs = (name: string[], given: string, surname: string): boolean => {
  const g = nameTokens(given)[0];
  const s = nameTokens(surname);
  return g !== undefined && s.length > 0 && name.includes(g) && s.every((t) => name.includes(t));
};

/**
 * The family's names among a record's names, the sister's first: empty unless the
 * record names the sister (her given name with her married or the family's surname)
 * and another of the family (a parent, sibling or the subject in the tree, with one
 * of their own surnames or the family's, or another sister under her married surname).
 * Any spelling the family's wildcard term takes (`Eng*s?n`: Engelson, Engelsen) counts
 * as the family's surname, and ø, æ and the like are read as o, ae and so on.
 */
export function familyNamesIn(
  names: string[],
  full: PersonReadResult,
  sister: SisterSpouse,
  familySurnames: string[],
  familyTerm = "",
  sisters: SisterSpouse[] = [],
): string[] {
  const wild = /^([a-z]{3})\*s\?n$/i.exec(familyTerm);
  const spelled = wild ? new RegExp(`^${wild[1].toLowerCase()}[a-z]*s[a-z]n$`) : undefined;
  const isNamed = (t: string[], given: string, surnames: string[]): boolean => {
    if (surnames.some((s) => nameIs(t, given, s))) return true;
    const g = nameTokens(given)[0];
    return spelled !== undefined && g !== undefined && t.includes(g) && t.some((w) => spelled.test(w));
  };
  const sisterNames = names.filter((n) => isNamed(nameTokens(n), sister.sister, [sister.surname, ...familySurnames]));
  if (sisterNames.length === 0) return [];
  const others = names.filter((n) => {
    if (sisterNames.includes(n)) return false;
    const t = nameTokens(n);
    return (
      full.persons.some((p) =>
        p.names.some((pn) => {
          const given = firstWord(pn.given);
          const surnames = [pn.surname?.trim() ?? "", ...familySurnames].filter(Boolean);
          return given !== "" && isNamed(t, given, surnames);
        }),
      ) ||
      sisters.some(
        (m) =>
          m !== sister &&
          (m.sisterId === undefined || m.sisterId !== sister.sisterId) &&
          m.sister !== "" &&
          isNamed(t, m.sister, [m.surname]),
      )
    );
  });
  return others.length > 0 ? [...sisterNames, ...others] : [];
}

/**
 * Runs the sister search for each sister with a given name whose death has a year and
 * a standardized place, in the county and region where she died (the region alone when
 * the tree gives no county) and the years after, and keeps the records that name a
 * sister the search ran for and another of the family. Sisters with the same married
 * surname and place share one search. A failed or late search yields none.
 */
export async function findSisterRecords(
  full: PersonReadResult,
  sisterSpouses: SisterSpouse[],
  principal: Principal,
  deadline: number,
): Promise<FamilyRecord[]> {
  const spelled = familySpellings(full);
  if (!spelled) return [];
  const familySurnames = [...spelled.own, ...spelled.spellings];
  const familyKeys = new Set(familySurnames.map(surnameKey));
  const family = familySurnameTerm(familySurnames);
  const planned = sisterSpouses
    .filter((m) => m.sister !== "" && m.diedYear !== undefined && (m.diedCounty || m.diedRegion) && m.surname.trim() !== "" && !familyKeys.has(surnameKey(m.surname)))
    .map((m) => {
      const where = [...new Set([m.diedCounty, m.diedRegion].filter((x): x is string => Boolean(x)))];
      const place = where.map((x) => `+${queryTerm(x)}`).join(" ");
      const yearFrom = m.diedYear as number;
      return {
        sister: m,
        search: { keywords: `+${family} +${queryTerm(m.surname.trim())}`, place, yearFrom, yearTo: yearFrom + SISTER_SEARCH_YEARS },
      };
    });
  // Sisters who married men of one surname and died in one place share a search, and a
  // record naming any of them counts.
  const sameSearch = (a: (typeof planned)[number], b: (typeof planned)[number]): boolean =>
    a.search.keywords === b.search.keywords && a.search.place === b.search.place;
  const runs = planned
    .filter((r, i) => planned.findIndex((x) => sameSearch(x, r)) === i)
    .map((r) => ({ search: r.search, sisters: planned.filter((x) => sameSearch(x, r)).map((x) => x.sister) }))
    .slice(0, SISTER_RECORD_SEARCH_MAX);
  const found = await Promise.all(runs.map(async ({ sisters, search }) => {
    const left = deadline - Date.now();
    if (left <= 0) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        fulltextSearchTool({ ...search, count: PARENT_SEARCH_COUNT }, principal),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), Math.min(SISTER_RECORD_SEARCH_TIMEOUT_MS, left));
        }),
      ]);
      if (!res) return [];
      return res.results
        .map((r: FulltextResult) => ({
          r,
          familyNames:
            sisters
              .map((m) => familyNamesIn(r.names ?? [], full, m, familySurnames, family, sisterSpouses))
              .find((n) => n.length > 0) ?? [],
        }))
        .filter(({ familyNames }) => familyNames.length > 0)
        .slice(0, SISTER_RECORDS_KEPT)
        .map(({ r, familyNames }): FamilyRecord => ({
          id: r.id,
          ...(r.title ? { title: r.title } : {}),
          ...(r.recordDate ? { recordDate: r.recordDate } : {}),
          familyNames,
          ...search,
        }));
    } catch {
      return [];
    } finally {
      if (timer) clearTimeout(timer);
    }
  }));
  return found.flat();
}

/** `person_read`'s `familySearches` and `familyRecords`: empty unless the tree stops
 *  early, and never read past a starting-tree fixture, which hides the answer. A
 *  narrowed sister search is no longer offered once `person_read`'s own search for
 *  that sister, from the same year in her county and region or her region alone,
 *  found records. */
async function buildFamilySearches(
  full: PersonReadResult,
  principal: Principal,
  deadline: number,
): Promise<{ familySearches: FamilySearch[]; familyRecords: FamilyRecord[] }> {
  const none = { familySearches: [], familyRecords: [] };
  if (!treeStopsEarly(full)) return none;
  if (await loadTreeFixture(principal)) return none;
  const sisterSpouses = await readSisterSpouses(full, principal, deadline);
  const familyRecords = await findSisterRecords(full, sisterSpouses, principal, deadline);
  const familySearches = familySearchesFor(full, sisterSpouses).filter(
    (s) =>
      !(
        s.place !== undefined &&
        familyRecords.some((r) => r.keywords === s.keywords && r.yearFrom === s.yearFrom && r.place.endsWith(`+${s.place}`))
      ),
  );
  return { familySearches, familyRecords };
}

/**
 * The model-facing answer: the full read minus what no reader of `person_read` uses.
 * Pure; `project_create` never calls it, so the starting tree keeps everything.
 *
 * - every person but `persons[0]` (the subject) loses its `sources` refs, and keeps only
 *   `id`, `gender`, `living`, `names` and its vital facts (`VITAL_PRIMARY_TYPES` plus
 *   Baptism): a relative is a lead for a search, not a profile;
 * - a relationship that does not name the subject loses its `sources` refs, so a source
 *   cited only there is dropped with them (issue #4420);
 * - a source no remaining ref points at, and that is not a memory (`artifact_url`), is dropped;
 *   a memory keeps its title and links and loses its `text`, `image_ref` and `notes`;
 * - `citation` goes from every source whose `url` carries a record-persona ARK
 *   (`record_read` returns it); a source with no `1:1:` ARK keeps its own, the only
 *   description of it an agent has;
 * - `id` goes from every fact and name; `place` goes from a fact equal to its
 *   `standard_place`; `date` goes from a fact that has a `standard_date`;
 * - `ark` goes from every person, `living` when false, and `preferred` and `type` from
 *   `names[0]`; the "Dropped N relationship(s)" note goes;
 * - an answer still over `MODEL_ANSWER_BUDGET` characters loses the facts of the subject's
 *   children and siblings, and then the siblings.
 * Person ids, source ids and `url`s stay.
 */
export function trimPersonReadForModel(result: PersonReadResult): PersonReadResult {
  const subjectId = result.persons[0]?.id;
  const trimFact = (f: TreeFact): TreeFact => {
    const { id: _id, ...rest } = f;
    if (rest.place !== undefined && rest.place === rest.standard_place) delete rest.place;
    if (rest.date !== undefined && rest.standard_date !== undefined) delete rest.date;
    return rest;
  };
  const trimName = (n: TreeName, i: number): TreeName => {
    const { id: _id, ...rest } = n;
    if (i === 0) {
      delete rest.preferred;
      delete rest.type;
    }
    return rest;
  };
  const persons = result.persons.map((p, i) => {
    const { sources: _sources, ...rest } = p;
    const kept: TreePerson = i === 0 ? { ...p } : rest;
    delete kept.ark;
    if (!p.living) delete kept.living;
    kept.names = p.names.map(trimName);
    delete kept.facts;
    const facts = (i === 0 ? p.facts : p.facts?.filter((f) => RELATIVE_FACT_TYPES.has(f.type)))
      ?.map(trimFact);
    if (facts && facts.length > 0) kept.facts = facts;
    return kept;
  });
  const relationships = result.relationships.map((r) => {
    const { sources: _sources, ...rest } = r;
    const names = subjectId !== undefined && relationshipEndpoints(r).includes(subjectId);
    const base: TreeRelationship = names ? { ...r } : rest;
    if (r.facts) base.facts = r.facts.map(trimFact);
    return base;
  });
  const notes = (result.notes ?? []).filter((n) => !n.startsWith("Dropped "));
  const { notes: _notes, ...restResult } = result;
  const answer = (people: TreePerson[], rels: TreeRelationship[]): PersonReadResult => {
    const pointedAt = new Set<string>();
    for (const holder of [...people, ...rels]) {
      for (const { ref } of holder.sources ?? []) pointedAt.add(ref);
    }
    const sources = result.sources
      .filter((s) => pointedAt.has(s.id) || s.artifact_url !== undefined)
      .map((s) => {
        // A memory is a title and links: its text, its retained scan and its
        // "not transcribed" note belong to project_create's read.
        const { text: _text, image_ref: _imageRef, ...rest } = s;
        if (s.artifact_url !== undefined) delete rest.notes;
        if (s.url === undefined || !RECORD_ARK.test(s.url)) return rest;
        const { citation: _citation, ...bare } = rest;
        return bare;
      });
    return {
      ...restResult,
      persons: people,
      relationships: rels,
      sources,
      ...(notes.length > 0 ? { notes } : {}),
    };
  };
  const full = answer(persons, relationships);
  if (subjectId === undefined || JSON.stringify(full).length <= MODEL_ANSWER_BUDGET) return full;

  // Over budget: the subject's children and siblings are the least useful relatives.
  const { children, siblings } = distantRelatives(relationships, subjectId);
  const lean = persons.map((p) => {
    if (!children.has(p.id) && !siblings.has(p.id)) return p;
    const { facts: _facts, ...rest } = p;
    return rest;
  });
  const leaner = answer(lean, relationships);
  if (JSON.stringify(leaner).length <= MODEL_ANSWER_BUDGET) return leaner;
  return answer(
    lean.filter((p) => !siblings.has(p.id)),
    relationships.filter((r) => !relationshipEndpoints(r).some((id) => siblings.has(id))),
  );
}

/** The characters past which `trimPersonReadForModel` sheds children's and siblings'
 *  facts, then the siblings. Claude Code saves a larger MCP answer to a file and shows
 *  the agent a short error instead (issue #4380); this leaves room under its ~50k. */
export const MODEL_ANSWER_BUDGET = 40_000;

/** The facts `person_read` keeps on a relative: the vitals, which a search lead needs. */
const RELATIVE_FACT_TYPES: ReadonlySet<string> = new Set([...VITAL_PRIMARY_TYPES, "Baptism"]);

/** The subject's children, and its siblings: every other child of the subject's parents. */
function distantRelatives(
  relationships: TreeRelationship[],
  subjectId: string,
): { children: Set<string>; siblings: Set<string> } {
  const children = new Set<string>();
  const parents = new Set<string>();
  for (const r of relationships) {
    if (r.type !== "ParentChild" || r.parent === undefined || r.child === undefined) continue;
    if (r.parent === subjectId) children.add(r.child);
    if (r.child === subjectId) parents.add(r.parent);
  }
  const siblings = new Set<string>();
  for (const r of relationships) {
    if (r.type !== "ParentChild" || r.parent === undefined || r.child === undefined) continue;
    if (parents.has(r.parent) && r.child !== subjectId && !children.has(r.child)) siblings.add(r.child);
  }
  return { children, siblings };
}

const RECORD_ARK = /1:1:/;

/** What a memory is, for a caller that classifies it: a `story` carries its own
 *  words, a `document` is a scan (an image or a PDF). */
export type MemoryKind = "story" | "document";

/** `readPerson`'s answer: the read exactly as `person_read` returns it, the id
 *  it resolved to (a merged person's survivor), and each kept memory's kind. */
export interface PersonReadOutcome {
  result: PersonReadResult;
  resolvedId: string;
  /** Memory id -> kind, for every memory merged into `result.sources`. Never
   *  part of `person_read`'s response, which carries no memory discriminator
   *  (lead, 2026-08-21); it exists for `project_create`, which classifies the
   *  memory sources it writes. */
  memoryKinds: Record<string, MemoryKind>;
  /** The relatives (FamilySearch PIDs) whose attached sources could not be read, so
   *  `project_create` can name them and read them later. Empty when none were skipped. */
  relativeSourcesSkipped?: string[];
  /** The FamilySearch body the result was converted from, siblings merged in. The
   *  converter drops what `user_tree_read` reads from it: each source reference's
   *  `tags`, `tree-person-references`, and the relationships' ids. Absent for a
   *  living person (no body) and a tree fixture. */
  raw?: FSTreeResponse;
}

/**
 * The whole FamilySearch read behind `person_read`: the tree read, the subject
 * first, the relatives' and the edges' sources, and the memories as title and
 * links. Everything but staging. Shared so `project_create` reads a
 * person through the same code rather than calling another tool.
 *
 * `opts.deadline` is the read's wall-clock budget; it defaults to
 * `PERSON_READ_BUDGET_MS` from now, the budget `person_read` has always used.
 */
export async function readPerson(
  personId: string,
  opts: {
    deadline?: number;
    relativeSources?: boolean;
    /** `true`: read only the descriptions cited on edges that name the subject. */
    subjectEdgeSourcesOnly?: boolean;
    /** `false`: read no memories (`user_tree_read`). */
    memories?: boolean;
    /** Where a person who is not found was looked for, in the not-found and
     *  deleted answers. Defaults to "the FamilySearch Family Tree". */
    treeName?: string;
    /** `true`: read FamilySearch even when the run has a `treeFixture`
     *  (`user_tree_read`, whose people are in the run's own user tree). */
    liveOnly?: boolean;
  },
  principal: Principal,
): Promise<PersonReadOutcome> {
  const relativeSources = opts.relativeSources !== false;
  // Anchored HERE, before the tree read, so the read and the memories paging
  // are spent inside the same budget the 60s bridge abort measures.
  const deadline = opts.deadline ?? Date.now() + PERSON_READ_BUDGET_MS;
  const pid = personId.trim();
  const fixture = opts.liveOnly === true ? null : await loadTreeFixture(principal);
  if (fixture) return fixturePersonRead(fixture, pid);
  const { result, resolvedId, raw } = await fetchAndConvert(
    principal,
    pid,
    0,
    deadline,
    opts.treeName ?? "the FamilySearch Family Tree",
  );

  // The subject is `persons[0]`, GUARANTEED rather than inherited from whatever order
  // FamilySearch sent. Downstream has to be able to say which entries are the subject's
  // own -- `source-evaluation` audits the subject's sources and must not audit a
  // relative's -- and after a 301 the caller's `personId` names nobody in the response,
  // so the id it asked for cannot be the discriminator. Tests already pinned
  // `persons[0]` as the subject for the plain read, the merged read and the living stub;
  // this makes that a property of the tool instead of a habit of the upstream.
  const subjectAt = result.persons.findIndex((p) => p.id === resolvedId);
  if (subjectAt > 0) {
    const [subject] = result.persons.splice(subjectAt, 1);
    result.persons.unshift(subject);
  }

  // Memories are coupled to sources (lead, 2026-09-27: "coupled everywhere"),
  // and sources are always read, so memories ride every read of a non-living
  // subject.
  //
  // SUBJECT ONLY, never relatives. With Half 1's parent fan-out a per-relative
  // memories fetch would be unbounded -- the 63-child subject in feedback issue
  // #1795 is the case that makes it unaffordable. This is what acceptance 7
  // forbids; it does NOT forbid paging the subject's own memories.
  //
  // A living person (204) has no memories to fetch and no sources array to
  // merge into.
  // `resolvedId`, never `pid`: for a merged person they differ, and comparing
  // the pre-redirect id against the post-redirect person made this gate false
  // for every merged subject -- no memories, no note, no error, indistinguishable
  // from a person who simply has none.
  // Issue #1689 Half 3: the relatives' own attached sources. STARTED BEFORE the
  // memories merge is awaited, so the two reads overlap. They share one deadline; a
  // relative the deadline cuts off is skipped and the response carries a note saying so
  // instead of their sources.
  const relativeIds = relativeSources ? relativesWithRefs(result, resolvedId) : [];
  const relativesPending: Promise<RelativeSourcesResult> =
    relativeIds.length > 0
      ? // The `.catch` is load-bearing, not defensive. This promise is created BEFORE
        // `mergeMemories` is awaited, so between those two points it is unhandled: a
        // rejection ends the PROCESS — the stdio session, or the shared HTTP server —
        // rather than failing one read. Reproduced with a single `null` in a relative's
        // `sourceDescriptions` (exit 1). Routing it to the normal skip path keeps the
        // subject's own sources and loses only the enrichment.
        fetchRelativeSources(relativeIds, principal, deadline).catch(() => ({
          descriptions: [],
          skipped: relativeIds,
        }))
      : Promise.resolve({ descriptions: [], skipped: [] });

  // Issue #3229: the descriptions behind the refs on the EDGES, which the body does not
  // hold either. Started beside `relativesPending` for the same reason, on the same
  // deadline, and with the same load-bearing `.catch`.
  const edgeDescriptionIds = unresolvedEdgeRefs(
    result,
    opts.subjectEdgeSourcesOnly ? resolvedId : undefined,
  );
  const edgeDescriptionsPending: Promise<RelativeSourcesResult> =
    edgeDescriptionIds.length > 0
      ? fetchSourceDescriptions(edgeDescriptionIds, principal, deadline).catch(() => ({
          descriptions: [],
          skipped: edgeDescriptionIds,
        }))
      : Promise.resolve({ descriptions: [], skipped: [] });

  let memoryKinds: Record<string, MemoryKind> = {};
  if (opts.memories !== false && result.persons.some((p) => p.id === resolvedId && !p.living)) {
    ({ sources: result.sources, kinds: memoryKinds } = await mergeMemories(
      resolvedId,
      result.sources,
      principal,
    ));
  }

  // MUST be applied BEFORE `keepResolvableSourceRefs`: that function drops every
  // person-level and relationship-level ref whose target is not already in `sources[]`,
  // so merging after it would fetch every description and throw them away, all tests
  // still green.
  const relativesFetched = await relativesPending;
  let relativeSourcesSkipped = relativesFetched.skipped;
  try {
    result.sources = applyRelativeSources(
      result,
      relativesFetched,
      resolvedId,
      relativeIds.length,
    );
  } catch (err) {
    relativeSourcesSkipped = relativeIds;
    process.stderr.write(
      `person_read: relative sources failed for ${resolvedId}, ` +
        `returning tree sources only: ${String(err)}\n`,
    );
  }
  try {
    result.sources = applyEdgeDescriptions(
      result,
      await edgeDescriptionsPending,
      edgeDescriptionIds.length,
    );
  } catch (err) {
    process.stderr.write(
      `person_read: relationship sources failed for ${resolvedId}, ` +
        `returning tree sources only: ${String(err)}\n`,
    );
  }

  keepResolvableSourceRefs(result);
  return { result, resolvedId, memoryKinds, relativeSourcesSkipped, ...(raw ? { raw } : {}) };
}

/**
 * The read's wall-clock budget, sized under the Cowork device bridge's 60s abort on
 * every MCP call (docs/architecture.md, "Other environment differences that bite").
 * Anchored at `readPerson` ENTRY, so the tree read, the sibling fan-out, the
 * relatives' sources and the memories paging are all spent inside it.
 */
export const PERSON_READ_BUDGET_MS = 40_000;

/**
 * Fetch, filter and merge this person's memories into the tree sources.
 *
 * FAIL-SOFT BY CONTRACT. A memories outage must never fail the read: project
 * creation would be blocked entirely by a subsystem the caller did not ask
 * about. Any throw here returns the tree sources untouched, logged to stderr.
 * Recorded in the spec's error table as a deliberate silent degradation.
 */
async function mergeMemories(
  pid: string,
  treeSources: TreeSource[],
  principal: Principal,
): Promise<{ sources: TreeSource[]; kinds: Record<string, MemoryKind> }> {
  try {
    // allSettled, NOT all. Both of these go through fetchWithRetry, which
    // retries a transient failure on a JITTERED TIMER under a 10s budget.
    // Promise.all rejects the instant the memories leg fails and abandons the
    // portrait leg mid-retry -- still running, no longer awaited, firing its
    // next attempt after person_read has already returned. Measured: that
    // escaped fetch made an unrelated test in person-read.test.ts fail 4 runs
    // in 10 by consuming the response its own retry was queued to get.
    // allSettled also stops a portrait failure from discarding every memory:
    // the portrait id only suppresses the profile photo, so losing it costs
    // one unwanted row, where the old shape lost the whole merge.
    const [memoriesResult, portraitResult] = await Promise.allSettled([
      fetchMemories(pid, principal),
      fetchPortraitId(pid, principal),
    ]);
    if (memoriesResult.status === "rejected") throw memoriesResult.reason;
    const portraitId =
      portraitResult.status === "fulfilled" ? portraitResult.value : null;
    const kept = rankForTranscription(
      filterSourceStyle(memoriesResult.value, portraitId),
    );
    // No dedupe against tree sources: the two id spaces are DISJOINT, measured
    // (tree `SD_PERSON_KWCJ-RN4` vs memory `3475`, 0 overlap on both persons
    // sampled). An id-keyed dedupe could never fire, so it is not written.
    const memorySources = kept.map(toTreeSource);
    const kinds: Record<string, MemoryKind> = {};
    for (const m of kept) kinds[m.id] = isStoryText(m) ? "story" : "document";
    return { sources: [...treeSources, ...memorySources], kinds };
  } catch (err) {
    process.stderr.write(
      `person_read: memories fetch failed for ${pid}, returning tree sources only: ${String(err)}\n`,
    );
    return { sources: treeSources, kinds: {} };
  }
}

/**
 * Fetch the relatives' attached sources and fold them into `sources[]`.
 *
 * Only relatives are fetched: the subject's own sources are already in the tree-read
 * body and resolve from it (17/17 and 24/24, probe 2026-09-30).
 *
 * Ordinary entries, no discriminator, no new top-level key (lead, 2026-08-27).
 * Shaped by `mergeDescriptions`, which the edges' descriptions go through too.
 */
function applyRelativeSources(
  result: PersonReadResult,
  fetched: RelativeSourcesResult,
  subjectId: string,
  relativeCount: number,
): TreeSource[] {
  if (fetched.skipped.length > 0) {
    process.stderr.write(
      `person_read: relative sources unread for ${fetched.skipped.length} of ` +
        `${relativeCount} relative(s) of ${subjectId}: ${fetched.skipped.join(", ")}\n`,
    );
    // AND in the response. stderr alone leaves the agent seeing relatives with no
    // attached sources — indistinguishable from relatives that genuinely have none,
    // which is the #1948 blind spot this whole half exists to close. Measured: when the
    // tree read and fan-out run slow the relatives phase can start with almost no budget
    // left, and 11 of 12 relatives were skipped in 3 of 10 runs on one subject.
    //
    // `notes[]` is where this belongs and no ruling is being reopened: the spec already
    // says it is "present only when something was silently dropped or the person asked
    // for was merged into another", and the lead
    // required budget expiry to be visible for memories (Half 2, acceptance 11). An
    // earlier comment here claimed there was "nowhere to report a shortfall"; that was
    // wrong.
    result.notes = [
      ...(result.notes ?? []),
      `${fetched.skipped.length} of ${relativeCount} relatives' attached sources could ` +
        `not be read, so their sources are missing from this response.`,
    ];
  }
  return mergeDescriptions(result.sources, fetched.descriptions);
}

/**
 * Fold the descriptions behind the edges' refs into `sources[]` (issue #3229), the way a
 * relative's are: ordinary entries, shaped through `mergeDescriptions`.
 *
 * A description that could not be read leaves its ref to be pruned, so it is counted in
 * `notes[]` and named on stderr, as a skipped relative is: an edge missing a source it
 * holds in FamilySearch must not look like an edge that has none.
 */
function applyEdgeDescriptions(
  result: PersonReadResult,
  fetched: RelativeSourcesResult,
  describedCount: number,
): TreeSource[] {
  if (fetched.skipped.length > 0) {
    process.stderr.write(
      `person_read: relationship source descriptions unread for ${fetched.skipped.length} of ` +
        `${describedCount}: ${fetched.skipped.join(", ")}\n`,
    );
    result.notes = [
      ...(result.notes ?? []),
      `${fetched.skipped.length} of ${describedCount} source descriptions cited by ` +
        `relationships could not be read, so those sources are missing from this response's ` +
        `relationships.`,
    ];
  }
  return mergeDescriptions(result.sources, fetched.descriptions);
}

/**
 * Shape fetched descriptions and add the ones `sources` does not hold. The one place a
 * fetched description becomes a `sources[]` entry, for the relatives' read and the edges'
 * alike.
 *
 * SHAPED THROUGH `shapeSources`, never `simplifySourceDescription` alone. The simplified
 * form carries `resource_type` and `coverage` — not allowed tree-source fields — may omit
 * `title`, and skips the `SD_*` metadata filter. `project_create` validates without
 * sanitizing, so one stray key refuses the whole project: shaping these the short way
 * produced 180 validation errors on a real subject.
 */
function mergeDescriptions(
  sources: TreeSource[],
  descriptions: GedcomXSourceDescription[],
): TreeSource[] {
  if (descriptions.length === 0) return sources;

  const have = new Set(sources.map((s) => s.id));
  const shaped = shapeDescriptions(descriptions);
  // A source attached to BOTH the subject and a relative is the common case for a
  // marriage record, and the subject's copy is already in `sources[]`.
  const added = shaped.filter((d) => !have.has(d.id));
  return added.length > 0 ? [...sources, ...added] : sources;
}

/** Fetched descriptions as `sources[]` entries: the one shaping `mergeDescriptions` and
 *  `project_create`'s `fillRelativeSources` share. `SD_*` metadata entries are dropped. */
export function shapeDescriptions(descriptions: GedcomXSourceDescription[]): TreeSource[] {
  return shapeSources(
    descriptions.map((d) => simplifySourceDescription(d)),
    descriptions as FSSourceDescription[],
  );
}

/**
 * The description ids the edges cite that `sources[]` does not hold, each once.
 *
 * An edge's ref names its description by `descriptionId`, and the tree-read body does not
 * carry it (`dev/probe-relationship-sources.ts`), so each is read by id. Not worth a read:
 * an `SD_*` id, which `shapeSources` filters out so the ref could never resolve, and the
 * empty ref `toTreeSourceRef` writes for an upstream ref that names no description.
 */
function unresolvedEdgeRefs(result: PersonReadResult, subjectId?: string): string[] {
  const have = new Set(result.sources.map((s) => s.id));
  const ids = new Set<string>();
  for (const rel of result.relationships) {
    if (subjectId !== undefined && !relationshipEndpoints(rel).includes(subjectId)) continue;
    for (const { ref } of rel.sources ?? []) {
      if (ref !== "" && !have.has(ref) && !isMetadataSource(ref)) ids.add(ref);
    }
  }
  return [...ids];
}

/**
 * Which relatives are worth a call: only those carrying a ref. A tree whose relatives
 * have nothing attached must not pay a request each to discover that.
 *
 * NOT gated on `living`, deliberately. Review raised it; the ref-presence filter is the
 * real gate, and a living relative that DOES carry a ref carries a real description —
 * skipping it would lose data rather than save a call. Nothing measured says living
 * relatives carry refs at all, so this stays as it is rather than adding a filter on a
 * guess. If a measurement ever shows otherwise, this is the line to change.
 */
function relativesWithRefs(result: PersonReadResult, subjectId: string): string[] {
  return result.persons
    .filter((p) => p.id !== subjectId && (p.sources?.length ?? 0) > 0)
    .map((p) => p.id);
}

/** A memory as an ordinary source row. No discriminator field and no new
 *  top-level key: the response stays exactly {persons, relationships, sources}
 *  so no downstream reader has to branch on memory-vs-source (lead, 2026-08-21). */
function toTreeSource(m: Memory): TreeSource {
  return {
    id: m.id,
    // Never empty: a tree source with an empty title fails the write
    // downstream. `Memory.title` already falls back to filename, then to
    // "FamilySearch memory <id>".
    title: m.title,
    ...(m.url !== undefined ? { url: m.url } : {}),
    // `url` is the human /memories/<id> page; the artifact lives at a different
    // host entirely, and `image_read(memoryArtifactUrl)` takes this value.
    // Response-only, exactly like `text` and `notes`:
    // `TREE_SOURCE_FIELDS` does not list it, so it cannot reach the tree write.
    ...(m.artifactUrl !== undefined ? { artifact_url: m.artifactUrl } : {}),
  };
}

/**
 * Returns the converted person AND the id it actually resolved to.
 *
 * A merged person answers 301 and this function recurses on the new id, so for
 * a merged subject the result's persons carry the POST-redirect id while the
 * caller still holds the one it passed. Every later step keyed on the subject
 * -- the memories gate, and the memories fetch itself -- has to use the
 * resolved id or it silently addresses a person who is not in the response.
 */
async function fetchAndConvert(
  principal: Principal,
  pid: string,
  redirectsFollowed: number,
  /** Shared with the memories phase; the fan-out is bounded by it too. */
  deadline: number,
  treeName: string,
): Promise<{ result: PersonReadResult; resolvedId: string; raw?: FSTreeResponse }> {
  const url = buildUrl(pid, true, true);
  const res = await fsFetch(principal, url, {
    headers: {
      Accept: ACCEPT_HEADER,
      "Accept-Language": "en",
    },
    redirect: "manual",
  });

  const outcome = classifyTreePersonStatus(res);

  // 204: living person, no body — return a stub.
  if (outcome === "living") {
    return { result: livingPersonStub(pid), resolvedId: pid };
  }

  // 301: merged. Follow the Location header to the new ID (capped).
  if (outcome === "merged") {
    if (redirectsFollowed >= MAX_REDIRECTS) {
      throw new Error(
        `FamilySearch tree API error: redirect loop while resolving ${pid}.`,
      );
    }
    const location = res.headers.get("location");
    const newId = location ? extractPersonId(location) : null;
    if (!newId) {
      throw new Error(
        `FamilySearch tree API error: 301 redirect missing Location header for ${pid}.`,
      );
    }
    return fetchAndConvert(principal, newId, redirectsFollowed + 1, deadline, treeName);
  }

  if (outcome === "unauthorized") {
    throw new Error(await rejectedTokenMessage(principal));
  }
  if (outcome === "restricted") {
    throw new Error(`Person ${pid} is restricted and cannot be viewed.`);
  }
  if (outcome === "not_found") {
    throw new RoutineAnswer(`Person ${pid} not found in ${treeName}.`);
  }
  if (outcome === "deleted") {
    throw new RoutineAnswer(`Person ${pid} has been deleted from ${treeName}.`);
  }
  if (outcome === "rate_limited") {
    throw new Error(
      "FamilySearch rate limit reached. Wait a moment and try again.",
    );
  }
  if (outcome === "error") {
    throw new Error(`FamilySearch tree API error: ${res.status}`);
  }

  const body = (await res.json()) as FSTreeResponse;
  // Siblings are a SECOND hop: FamilySearch gives a person's parents but not
  // their brothers and sisters, so they are reachable only by reading each
  // parent. Merged into the RAW body, before conversion, deliberately -- the
  // subtype on a parent-child link is extracted from CAPRs, place
  // standardization runs once inside toSimplifiedStandardized, and `living` is
  // read back off the raw persons. Merging after conversion would lose all
  // three and mean re-implementing the shape functions by hand.
  const merged = await mergeSiblings(principal, pid, body, deadline);
  return {
    result: await convertResponse(merged, pid),
    resolvedId: pid,
    raw: merged,
  };
}

// ─── Sibling fan-out ──────────────────────────────────────────────────────

/**
 * In-flight parent reads. A person can have more than two parents -- measured
 * across the 95 committed e2e trees, 438 children have 2, but 4 have 3 and 3
 * have 4 (biological plus adoptive, or an unmerged duplicate). So this is a
 * concurrency ceiling over N, not a two-element assumption.
 */
const SIBLING_FANOUT_CONCURRENCY = 4;

/** Ceiling on one parent read. The effective timeout is the lesser of this and
 *  what is left of the shared deadline, so a slow fan-out cannot push the call
 *  past the 60s bridge abort that would discard the subject as well.
 *
 *  NOT DRIVEN BY A TEST, and said plainly rather than left to be discovered:
 *  no suite here can observe it. The narrowing shows up only as an earlier
 *  AbortSignal inside `fetchWithRetry`, which the `fetch` mock cannot see, and
 *  the `left <= 0` branch is close to unreachable anyway because the subject's
 *  own read is itself capped at 30s plus a 10s retry budget. A fake-timer test
 *  for it was written and deleted: it passed for reasons unrelated to the bound.
 *  What justifies keeping the code is that the unbounded form could add a whole
 *  second fetch wave on a path with a 60s abort that discards everything, and
 *  bounding it is strictly safer than not. */
const PARENT_READ_TIMEOUT_MS = 30_000;

/** The subject's own parents, from the subject's CAPRs, RESTRICTED to those the
 *  subject's read actually returned a person record for. `resourceId` is the
 *  production spelling on a CAPR ref -- `synthesizeParentChild` reads only that
 *  one, and this must agree with it or the two disagree about who a parent is.
 *
 *  The person-record check is not an optimisation. FamilySearch names a parent
 *  in a CAPR without returning their person record (see `dropDanglingEdges`
 *  below -- relationship arrays reach one hop further than `persons[]`), and
 *  fanning out to such a parent is worse than useless: `pruneCaprs` then drops
 *  every edge from that parent for want of the parent endpoint, while the
 *  children it contributed STAY in `persons[]`. `dropDanglingEdges` filters
 *  relationships and never removes a person, so the result was real
 *  half-siblings, carrying real FamilySearch arks, written into the user's tree
 *  with no stated relation to anybody. `validate_research_schema` has no
 *  persons->edges rule, so nothing downstream caught it either. Skipping the
 *  parent costs one request we cannot use and keeps the tree connected. */
function parentIdsOf(body: FSTreeResponse, pid: string): string[] {
  const returned = new Set(
    (body.persons ?? []).map((p) => p.id).filter((id): id is string => Boolean(id)),
  );
  const out = new Set<string>();
  for (const capr of body.childAndParentsRelationships ?? []) {
    if (capr.child?.resourceId !== pid) continue;
    for (const ref of [capr.parent1, capr.parent2]) {
      if (ref?.resourceId && returned.has(ref.resourceId)) out.add(ref.resourceId);
    }
  }
  return [...out];
}

/** `parent|child` keys already emitted by the subject's own CAPRs, so the
 *  fan-out cannot contribute a second copy of an edge the subject read has. */
function edgeKeysOf(body: FSTreeResponse): string[] {
  const out: string[] = [];
  for (const capr of body.childAndParentsRelationships ?? []) {
    const childId = capr.child?.resourceId;
    if (!childId) continue;
    for (const ref of [capr.parent1, capr.parent2]) {
      if (ref?.resourceId) out.push(`${ref.resourceId}|${childId}`);
    }
  }
  return out;
}

/** Does this CAPR make `childId` a child of `parentId`? */
function isChildOf(
  capr: FSChildAndParentsRelationship,
  parentId: string,
): boolean {
  return (
    capr.parent1?.resourceId === parentId || capr.parent2?.resourceId === parentId
  );
}

/** Follow a merged parent's 301 to the surviving id, capped like the subject's
 *  own redirect chain, and on the fan-out's clock: with nothing left it yields
 *  no siblings, as the first parent read does. Returns null rather than
 *  throwing on any dead end: the fan-out is an enrichment and must never cost
 *  the caller their subject. */
async function followMergedParent(
  principal: Principal,
  res: Response,
  deadline: number,
  followed = 0,
): Promise<ParentRead | null> {
  if (followed >= MAX_REDIRECTS) return null;
  const location = res.headers.get("location");
  const newId = location ? extractPersonId(location) : null;
  if (!newId) return null;
  const left = deadline - Date.now();
  if (left <= 0) return null;
  const next = await fsFetch(principal, buildUrl(newId, true, false), {
    headers: {
      Accept: ACCEPT_HEADER,
      "Accept-Language": "en",
    },
    redirect: "manual",
  }, Math.min(PARENT_READ_TIMEOUT_MS, left));
  if (next.status === 301) return followMergedParent(principal, next, deadline, followed + 1);
  if (next.status !== 200) return null;
  return { body: (await next.json()) as FSTreeResponse, resolvedId: newId };
}

/** A parent's read plus the id it actually resolved to. They differ only for a
 *  merged parent, and that difference has to be carried: the merged body's
 *  CAPRs name the SURVIVING id, while `known` -- and therefore every edge that
 *  can survive `pruneCaprs` -- is keyed on the id the subject's own read used.
 *  Matching on one and emitting the other is what makes a merged parent's
 *  siblings arrive linked instead of orphaned. */
interface ParentRead {
  body: FSTreeResponse;
  resolvedId: string;
}

/** Rewrite a CAPR's parent endpoints from the surviving id back to the id the
 *  subject's read used. A no-op when they are the same, which is every
 *  unmerged parent. */
function remapParentRefs(
  capr: FSChildAndParentsRelationship,
  from: string,
  to: string,
): FSChildAndParentsRelationship {
  if (from === to) return capr;
  const fix = (ref: typeof capr.parent1) =>
    ref?.resourceId === from ? { ...ref, resourceId: to } : ref;
  return { ...capr, parent1: fix(capr.parent1), parent2: fix(capr.parent2) };
}

/**
 * Read each parent and merge in the subject's siblings.
 *
 * What a parent's read returns that nobody asked for: the subject's
 * grandparents, the parent's other spouses, non-spouse co-parents, the
 * subject's own other parent, and the grandparents' Couple. Rather than
 * enumerate those exclusions -- the card lists three of the five -- this keeps
 * exactly one category: persons who are CHILDREN of that parent. Everything
 * else drops out in one move.
 *
 * NOTHING HERE THROWS. A parent that 403s, 404s, 410s, 429s, times out, or
 * comes back as a 204 living stub simply yields no siblings from that parent;
 * the subject's own read still succeeds. A sibling fan-out is an enrichment and
 * must never cost the caller the person they actually asked for.
 */
async function mergeSiblings(
  principal: Principal,
  pid: string,
  body: FSTreeResponse,
  deadline: number,
): Promise<FSTreeResponse> {
  const parentIds = parentIdsOf(body, pid);
  // No parents => ZERO extra calls. This is what keeps the isolated-person
  // path at exactly one request.
  if (parentIds.length === 0) return body;

  const parentBodies = await mapWithConcurrency(
    parentIds,
    SIBLING_FANOUT_CONCURRENCY,
    async (parentId) => {
      const left = deadline - Date.now();
      // Nothing left on the shared clock: this parent yields no siblings, the
      // same outcome a 403 or a timeout gives. Better than starting a read that
      // can only push the whole call past the 60s bridge abort, which discards
      // the subject too.
      if (left <= 0) return null;
      try {
        const res = await fsFetch(principal, buildUrl(parentId, true, false), {
          headers: {
            Accept: ACCEPT_HEADER,
            "Accept-Language": "en",
          },
          redirect: "manual",
        }, Math.min(PARENT_READ_TIMEOUT_MS, left));
        // 301 = merged, which is routine and not an error. The subject's own
        // read follows it (`fetchAndConvert`); a parent read that treated it as
        // "no siblings" lost every sibling behind a merge, silently.
        if (res.status === 301) return await followMergedParent(principal, res, deadline);
        // Anything else that is not a 200 with a body means "no siblings from
        // this parent" -- including 204, which is a living person with no body
        // at all and would throw on .json().
        if (res.status !== 200) return null;
        return {
          body: (await res.json()) as FSTreeResponse,
          resolvedId: parentId,
        };
      } catch {
        return null;
      }
    },
  );

  const persons = [...(body.persons ?? [])];
  const known = new Set(
    persons.map((p) => p.id).filter((id): id is string => Boolean(id)),
  );
  const candidateCaprs: FSChildAndParentsRelationship[] = [];

  parentIds.forEach((parentId, i) => {
    const parentRead = parentBodies[i];
    if (!parentRead) return;
    const { body: parentBody, resolvedId } = parentRead;
    const personById = new Map(
      (parentBody.persons ?? [])
        .filter((p) => p.id)
        .map((p) => [p.id as string, p]),
    );
    for (const capr of parentBody.childAndParentsRelationships ?? []) {
      const childId = capr.child?.resourceId;
      if (!childId || childId === pid) continue;
      if (!isChildOf(capr, resolvedId)) continue;
      const person = personById.get(childId);
      // A CAPR can name a child whose person record the response did not
      // include -- relationships reach one hop further than persons[]. Adding
      // the edge without the person is exactly the dangling endpoint that
      // fails the whole project_create write.
      if (!person) continue;
      if (!known.has(childId)) {
        persons.push(person);
        known.add(childId);
      }
      candidateCaprs.push(remapParentRefs(capr, resolvedId, parentId));
    }
  });

  // Refs a parent's read holds for a relationship the subject's read holds without them.
  const refs = parentSourceRefs(parentBodies);
  return {
    ...body,
    persons,
    relationships: fillSourceRefs(body.relationships ?? [], refs),
    childAndParentsRelationships: [
      ...fillSourceRefs(body.childAndParentsRelationships ?? [], refs),
      ...pruneCaprs(candidateCaprs, known, edgeKeysOf(body)),
    ],
  };
}

/** The source refs each parent's read holds, by relationship id; the first read to hold
 *  any for an id wins. */
function parentSourceRefs(
  parentBodies: Array<ParentRead | null>,
): Map<string, GedcomXSourceReference[]> {
  const out = new Map<string, GedcomXSourceReference[]>();
  for (const read of parentBodies) {
    if (!read) continue;
    for (const rel of [
      ...(read.body.relationships ?? []),
      ...(read.body.childAndParentsRelationships ?? []),
    ]) {
      if (rel?.id && Array.isArray(rel.sources) && rel.sources.length > 0 && !out.has(rel.id)) {
        out.set(rel.id, rel.sources);
      }
    }
  }
  return out;
}

/**
 * `rels`, with the refs `refs` holds for any relationship that has none. Matched by
 * relationship id ONLY: nothing the subject's read does not already hold is added here,
 * so the fan-out's "children of that parent only" rule is untouched.
 *
 * WHY THIS EXISTS. A person read carries a relationship's refs only when the relationship
 * names that person (`dev/probe-relationship-sources.ts`), so one naming a parent and not
 * the subject (the parents' Couple, a sibling's child-and-parents relationship) comes back
 * from the subject's read WITHOUT them, and the parent's read is the only one that has
 * them. The Couple is never merged from a parent's read at all. A sibling CAPR is, but the
 * subject's read already holds it by id, so `pruneCaprs` drops the parent's copy as already
 * emitted, refs and all. A CAPR the subject's read lacks still arrives whole through
 * `pruneCaprs`.
 */
function fillSourceRefs<T extends { id?: string; sources?: GedcomXSourceReference[] }>(
  rels: T[],
  refs: Map<string, GedcomXSourceReference[]>,
): T[] {
  return rels.map((rel) => {
    const found = rel.id ? refs.get(rel.id) : undefined;
    return found && !(rel.sources && rel.sources.length > 0) ? { ...rel, sources: found } : rel;
  });
}

/**
 * Keep only the parent endpoints that made it into `persons`, and drop a CAPR
 * that has none left.
 *
 * `synthesizeParentChild` expands one CAPR into one edge PER PARENT, so an
 * unpruned CAPR naming a co-parent we did not import emits an edge whose parent
 * is not in `persons[]`. No schema can see that: a reference inside the
 * document is checked by nothing downstream.
 *
 * This pass is not the only guard against it. `dropDanglingEdges` runs over
 * the CONVERTED output and drops any edge with an endpoint outside `persons[]`,
 * so deleting the `known.has` tests below fails no test in the suite -- it is
 * masked. What this pass still buys is narrower and worth keeping: it prunes on
 * the RAW body, so the dangling edge is never synthesised in the first place,
 * and it is what makes the `persons[]` contributed by the fan-out match the
 * edges that will survive. Do not mistake "no test fails when I delete it" for
 * "it does nothing" -- the backstop is what the tests are seeing.
 *
 * A half-sibling therefore arrives linked to the shared parent only. That is
 * the truth of what was imported, not a loss.
 */
function pruneCaprs(
  caprs: FSChildAndParentsRelationship[],
  known: Set<string>,
  alreadyEmitted: Iterable<string> = [],
): FSChildAndParentsRelationship[] {
  const seen = new Set<string>(alreadyEmitted);
  const out: FSChildAndParentsRelationship[] = [];
  for (const capr of caprs) {
    const childId = capr.child?.resourceId;
    if (!childId || !known.has(childId)) continue;
    const parent1 = capr.parent1?.resourceId;
    const parent2 = capr.parent2?.resourceId;
    const keep1 = parent1 !== undefined && known.has(parent1);
    const keep2 = parent2 !== undefined && known.has(parent2);
    if (!keep1 && !keep2) continue;
    // Dedup per PARENT-CHILD PAIR, not per CAPR. `synthesizeParentChild`
    // expands one CAPR into one edge PER PARENT, so a CAPR-shaped key is the
    // wrong granularity: a sibling carrying two CAPRs that name the same parent
    // -- {DAD, MUM} and {DAD} alone, which is what a biological plus an
    // adoptive record looks like -- has two distinct CAPR keys and emitted
    // DAD->SIB twice. Measured before this fix:
    //   ["DAD-001->SIB-100", "MUM-002->SIB-100", "DAD-001->SIB-100"]
    const emit1 = keep1 && !seen.has(`${parent1}|${childId}`);
    const emit2 = keep2 && !seen.has(`${parent2}|${childId}`);
    if (!emit1 && !emit2) continue;
    if (emit1) seen.add(`${parent1}|${childId}`);
    if (emit2) seen.add(`${parent2}|${childId}`);
    out.push({
      ...capr,
      ...(emit1 ? {} : { parent1: undefined, parent1Facts: undefined }),
      ...(emit2 ? {} : { parent2: undefined, parent2Facts: undefined }),
    });
  }
  return out;
}

// ─── URL + helpers ────────────────────────────────────────────────────────

function buildUrl(
  pid: string,
  relatives: boolean,
  sourceDescriptions: boolean,
): string {
  const params: string[] = [];
  if (relatives) params.push("relatives=true");
  if (sourceDescriptions) params.push("sourceDescriptions=true");
  const qs = params.length > 0 ? `?${params.join("&")}` : "";
  return `${API_BASE}/${encodeURIComponent(pid)}${qs}`;
}

function livingPersonStub(pid: string): PersonReadResult {
  return {
    persons: [
      {
        id: pid,
        gender: "Unknown",
        living: true,
        names: [{ given: "", surname: "" }],
      },
    ],
    relationships: [],
    sources: [],
  };
}

// ─── Conversion: FS-extended GEDCOMX → simplified → tree-spec shape ──────

async function convertResponse(
  body: FSTreeResponse,
  /** The POST-redirect subject id, so a dropped edge can be recognised as the
   *  subject's own parentage rather than a distant relative's. */
  pid: string,
): Promise<PersonReadResult> {
  // Pre-process relationships:
  //
  // FamilySearch returns the same parent-child links in two places —
  // bare ParentChild entries in `relationships[]` (no subtype facts)
  // and grouped CAPR entries in `childAndParentsRelationships[]` (with
  // parent1Facts/parent2Facts that carry the subtype). To keep subtype
  // info, drop the bare ParentChild entries and replace them with
  // synthetic ParentChild entries built from CAPRs. Couple entries
  // pass through unchanged so Pascal handles marriage facts.
  const fsRelationships = body.relationships ?? [];
  const coupleEntries = fsRelationships.filter(
    (r) => !isParentChildType(r.type),
  );
  // FS couple refs are `resourceId`-only; `toSimplified` reads `resource`.
  // Normalize before conversion so couple participants aren't dropped.
  const normalizedCouples = coupleEntries.map(normalizeCoupleRelationship);
  const synthesizedRelationships = synthesizeParentChild(
    body.childAndParentsRelationships ?? [],
  );
  const gedcomxInput: GedcomX = {
    persons: body.persons,
    relationships: [...normalizedCouples, ...synthesizedRelationships],
    sourceDescriptions: body.sourceDescriptions,
  };

  const simplified = await toSimplifiedStandardized(gedcomxInput);

  // Post-process: shape the simplified output into the tree-spec types
  // (add `living` from raw, narrow names, filter SD_* metadata sources).
  // Fact-level URI cleanup and value preservation now happen inside
  // toSimplified, so the converter's facts flow straight through.
  const persons = shapePersons(simplified.persons ?? [], body.persons ?? []);
  const personIds = new Set(
    persons.map((p) => p.id).filter((id): id is string => Boolean(id)),
  );
  const shaped = shapeRelationships(simplified.relationships ?? []);
  const kept = dropDanglingEdges(shaped, personIds);
  return {
    persons: dropStrandedPersons(persons, kept, pid),
    relationships: kept,
    sources: shapeSources(simplified.sources ?? [], body.sourceDescriptions ?? []),
    ...droppedEdgeNotes(shaped, kept, pid),
  };
}

/**
 * Drop a person left attached to nothing once endpoint closure has run.
 *
 * `dropDanglingEdges` filters relationships and never removes a person, so when
 * the dropped edge was a person's ONLY edge, that person stays in `persons[]`
 * with no stated relation to anybody. `parentIdsOf` already stops the fan-out
 * producing this, but the fan-out is not the only source: the same shape
 * arrives from the SUBJECT'S own read, where nothing filters it.
 *
 * `validate_research_schema` will not catch it -- it checks edges against
 * persons and has no persons-to-edges rule (the only `orphan` rule in the repo
 * is for `results/` sidecars) -- so a stranded person reaches the user's tree
 * silently. On the merge base the same input emitted the edge and
 * `project_create` refused the whole write, loudly; the drop is what strands
 * them, so the drop owns the cleanup.
 *
 * Unevidenced rather than observed: across all 95 tracked unstripped e2e trees
 * the count of persons named by no relationship is zero, and `author.py` runs
 * the identical drop-edges-keep-persons step on real captured data without ever
 * stranding one. This closes the guarantee rather than fixing a sighting.
 *
 * The SUBJECT is never dropped: a genuinely isolated person is a valid read and
 * returning nothing for them would be the worse bug.
 */
function dropStrandedPersons(
  persons: TreePerson[],
  relationships: TreeRelationship[],
  pid: string,
): TreePerson[] {
  const linked = new Set<string>();
  for (const r of relationships) {
    for (const endpoint of relationshipEndpoints(r)) linked.add(endpoint);
  }
  return persons.filter((p) => !p.id || p.id === pid || linked.has(p.id));
}

/**
 * A `notes[]` entry when endpoint closure dropped something, and nothing at all
 * when it did not.
 *
 * Counts and types only, per the ruling -- ids would name persons the caller
 * never asked about and cannot look up, since the whole reason the edge went is
 * that its far endpoint is not in `persons[]`.
 *
 * The subject's own parentage is called out separately because it is the case
 * that actually costs the caller something: a dropped edge to a distant
 * relative loses a hint, while a dropped edge to the SUBJECT'S parent loses the
 * answer to what they asked. Before endpoint closure this surfaced as
 * `project_create` refusing the entire write -- loud, and impossible to miss.
 */
function droppedEdgeNotes(
  shaped: TreeRelationship[],
  kept: TreeRelationship[],
  pid: string,
): { notes?: string[] } {
  if (shaped.length === kept.length) return {};
  const keptSet = new Set(kept);
  const dropped = shaped.filter((r) => !keptSet.has(r));
  // The count-and-type sentence is shared with person_ancestors (tree-graph.ts,
  // issue #2747) so the two tools cannot drift into two wordings of one fact.
  // The subject-parentage sentence below stays local: only a tool with a
  // requested person can say it.
  const shared = describeDroppedEdges(shaped, kept);
  const notes = shared ? [shared] : [];
  const ownParentage = dropped.filter(
    (r) => r.type === "ParentChild" && r.child === pid,
  ).length;
  if (ownParentage > 0) {
    notes.push(
      `${ownParentage} of those is a parent of the requested person: this ` +
        `person has a parent in FamilySearch whose record was not returned, ` +
        `so the parentage is NOT represented in relationships[].`,
    );
  }
  return { notes };
}

function isParentChildType(type: string | undefined): boolean {
  if (!type) return false;
  return type === PARENT_CHILD_URI || type.endsWith("/ParentChild");
}

// FS person refs come as either `resource` ("#KNDX-MKG" or an absolute
// URL) or `resourceId` (bare ID). `toSimplified` only reads `resource`,
// so coerce `resourceId` into a `#`-prefixed fragment ref.
function normalizeRef(
  ref: FSResourceRef | undefined,
): { resource: string } | undefined {
  if (!ref) return undefined;
  if (typeof ref.resource === "string" && ref.resource !== "") {
    return { resource: ref.resource };
  }
  if (typeof ref.resourceId === "string" && ref.resourceId !== "") {
    return { resource: `#${ref.resourceId}` };
  }
  return undefined;
}

function normalizeCoupleRelationship(r: FSRelationship): GedcomXRelationship {
  const out: GedcomXRelationship = {};
  if (r.id !== undefined) out.id = r.id;
  if (r.type !== undefined) out.type = r.type;
  const p1 = normalizeRef(r.person1);
  const p2 = normalizeRef(r.person2);
  if (p1) out.person1 = p1;
  if (p2) out.person2 = p2;
  if (r.facts) out.facts = r.facts as GedcomXFact[];
  if (r.sources) out.sources = r.sources;
  return out;
}

function synthesizeParentChild(
  caprs: FSChildAndParentsRelationship[],
): GedcomXRelationship[] {
  const out: GedcomXRelationship[] = [];
  for (const capr of caprs) {
    const childId = capr.child?.resourceId;
    if (!childId) continue;
    const parents: Array<{
      ref: { resourceId?: string };
      facts: FSFact[] | undefined;
    }> = [
      { ref: capr.parent1 ?? {}, facts: capr.parent1Facts },
      { ref: capr.parent2 ?? {}, facts: capr.parent2Facts },
    ];
    for (const { ref, facts } of parents) {
      const parentId = ref.resourceId;
      if (!parentId) continue;
      out.push({
        type: PARENT_CHILD_URI,
        person1: { resource: `#${parentId}` },
        person2: { resource: `#${childId}` },
        facts: facts as GedcomXFact[] | undefined,
        // BOTH parent edges: the sources are on the relationship, which is the pair.
        sources: capr.sources,
      });
    }
  }
  return out;
}

// ─── Shape persons ───────────────────────────────────────────────────────

function shapePersons(
  simplifiedPersons: SimplifiedPerson[],
  rawPersons: FSPerson[],
): TreePerson[] {
  const rawById = new Map<string, FSPerson>();
  for (const p of rawPersons) {
    if (p.id) rawById.set(p.id, p);
  }
  const out: TreePerson[] = [];
  for (const sp of simplifiedPersons) {
    const id = sp.id;
    if (!id) continue;
    const raw = rawById.get(id);
    // The converter already orders names preferred-first (#1318), so mapping
    // in place preserves the first-position convention. `names` is required
    // with minItems 1, so a person FS returned without any name still gets the
    // empty placeholder the living-person stub uses.
    const names = (sp.names ?? []).map((n) => ({
      ...(n.id ? { id: n.id } : {}),
      given: n.given ?? "",
      surname: n.surname ?? "",
      ...(n.preferred === true ? { preferred: true as const } : {}),
      ...(n.type ? { type: n.type } : {}),
      ...(n.prefix ? { prefix: n.prefix } : {}),
      ...(n.suffix ? { suffix: n.suffix } : {}),
    }));
    out.push({
      id,
      ...(sp.ark ? { ark: sp.ark } : {}),
      gender: sp.gender ?? "Unknown",
      living: raw?.living === true,
      names: names.length > 0 ? names : [{ given: "", surname: "" }],
      ...(sp.facts && sp.facts.length > 0
        ? { facts: sp.facts.filter((f): f is TreeFact => typeof f.type === "string") }
        : {}),
      // Unfiltered here: which refs resolve is only known once `sources[]` is
      // final, so `keepResolvableSourceRefs` prunes them after the merge.
      ...(sp.sources && sp.sources.length > 0 ? { sources: sp.sources.map(toTreeSourceRef) } : {}),
    });
  }
  return out;
}

/** `{ref, page?, quality?}` -- the tree ref shape. The converter already dropped
 *  FamilySearch's tags and attribution; this only drops undefined keys. */
function toTreeSourceRef(r: { ref?: string; page?: string; quality?: number }): TreeSourceRef {
  return {
    ref: r.ref ?? "",
    ...(r.page !== undefined ? { page: r.page } : {}),
    ...(r.quality !== undefined ? { quality: r.quality } : {}),
  };
}

/**
 * Drop every person-level and relationship-level source ref whose `ref` is not an id in
 * this result's own `sources[]`, and the key when none survive. Run once `sources[]` is
 * final (after the memories merge) and before staging, so the staged copy agrees.
 *
 * A dangling ref would make `project_create` refuse the whole tree. Measured
 * live (2026-09-30): the subject's refs are `#<id>` fragments that all resolve
 * (17/17 on LVJK-9TQ, 24/24 on KNDX-MKG), while relatives' refs are mostly full
 * URLs to descriptions FamilySearch does not return in this body (0/102 and
 * 2/79 resolve), and a `SD_*` target is filtered out of `sources[]`. Carrying
 * relatives' own sources is what the relatives-sources phase above now does: it fetches
 * those descriptions BEFORE this runs, so they resolve here instead of being dropped.
 * The ref itself is rewritten earlier still, at conversion time — `simplifySourceRef`
 * prefers `descriptionId` over the full-URL `description` (`gedcomx-convert.ts`), which
 * is what makes a relative's ref comparable to a description id at all. Run this after
 * the merge, never before.
 *
 * An edge's refs go through the same pass, not a second one: their descriptions are
 * fetched by id before this runs, and a ref whose description could not be read is
 * pruned here, leaving the edge and its other refs.
 */
function keepResolvableSourceRefs(result: PersonReadResult): void {
  const ids = new Set(result.sources.map((s) => s.id));
  for (const holder of [...result.persons, ...result.relationships]) {
    if (!holder.sources) continue;
    const kept = holder.sources.filter((r) => ids.has(r.ref));
    if (kept.length > 0) holder.sources = kept;
    else delete holder.sources;
  }
}

// ─── Shape relationships ─────────────────────────────────────────────────

function shapeRelationships(
  simplifiedRelationships: SimplifiedRelationship[],
): TreeRelationship[] {
  const out: TreeRelationship[] = [];
  // Refs are unfiltered here, as on persons: `keepResolvableSourceRefs` prunes them once
  // `sources[]` is final. Relationship `notes` are not carried: FamilySearch never sends
  // them in a person read (each relationship read links them), so carrying them would
  // cost a read per edge, and this change is sources only.
  for (const sr of simplifiedRelationships) {
    if (sr.type === "ParentChild") {
      if (!sr.parent || !sr.child) continue;
      out.push({
        type: "ParentChild",
        parent: extractPersonRef(sr.parent),
        child: extractPersonRef(sr.child),
        ...(sr.subtype ? { subtype: sr.subtype } : {}),
        ...(sr.sources && sr.sources.length > 0
          ? { sources: sr.sources.map(toTreeSourceRef) }
          : {}),
      });
    } else if (sr.type === "Couple") {
      if (!sr.person1 || !sr.person2) continue;
      const rel: TreeRelationship = {
        type: "Couple",
        person1: extractPersonRef(sr.person1),
        person2: extractPersonRef(sr.person2),
      };
      if (sr.facts && sr.facts.length > 0) {
        rel.facts = sr.facts.filter((f): f is TreeFact => typeof f.type === "string");
      }
      if (sr.sources && sr.sources.length > 0) {
        rel.sources = sr.sources.map(toTreeSourceRef);
      }
      out.push(rel);
    }
  }
  return out;
}

// Person refs from FS can be a bare ID ("KNDX-MKG"), a fragment ref
// ("#KNDX-MKG" — handled by Pascal's stripFragment), or an absolute
// URL when the person isn't in this response
// ("https://api.familysearch.org/platform/tree/persons/9Q79-VMQ").
// The spec requires bare IDs; strip the URL prefix to get there.
function extractPersonRef(ref: string): string {
  const slashIdx = ref.lastIndexOf("/");
  return slashIdx >= 0 ? ref.slice(slashIdx + 1) : ref;
}

// ─── Shape sources ───────────────────────────────────────────────────────

/** FamilySearch's own `SD_*` entries (any case) are metadata, not sources. */
function isMetadataSource(id: string): boolean {
  return id.toUpperCase().startsWith("SD_");
}

function shapeSources(
  simplifiedSources: SimplifiedGedcomX["sources"] = [],
  rawSources: FSSourceDescription[],
): TreeSource[] {
  const rawById = new Map<string, FSSourceDescription>();
  for (const sd of rawSources) {
    if (sd.id) rawById.set(sd.id, sd);
  }
  const out: TreeSource[] = [];
  for (const s of simplifiedSources) {
    const id = s.id;
    if (!id) continue;
    // Skip FS metadata entries.
    if (isMetadataSource(id)) continue;
    const raw = rawById.get(id);
    const notes = collectNotes(raw?.notes);
    out.push({
      id,
      title: s.title ?? "",
      ...(s.citation !== undefined ? { citation: s.citation } : {}),
      ...(s.url !== undefined ? { url: s.url } : {}),
      ...(notes.length > 0 ? { notes } : {}),
    });
  }
  return out;
}

function collectNotes(
  rawNotes: Array<{ value?: string }> | undefined,
): string[] {
  if (!Array.isArray(rawNotes)) return [];
  const out: string[] = [];
  for (const n of rawNotes) {
    if (typeof n?.value === "string" && n.value !== "") {
      out.push(n.value);
    }
  }
  return out;
}

// Re-export tool input type for index.ts wiring.
export type { PersonReadToolInput };
