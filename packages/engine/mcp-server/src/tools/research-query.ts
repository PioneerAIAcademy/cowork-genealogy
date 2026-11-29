// research_query — filtered read of one research.json array section.
//
// The read-side companion project_context doesn't cover: project_context is a
// fixed, unfiltered orientation snapshot for one consumer (the record-extractor's
// fresh-context startup) and deliberately excludes assertion bodies and any
// query surface (project-context-tool-spec.md §3: "a projection, not a query
// language... rejected: jq-style path parameters"). This tool exists for a
// different, later-observed need: a skill mid-session (person-evidence,
// proof-conclusion, research-exhaustiveness) checking specific accumulated
// state — "every assertion for this persona," "every proof_summary for this
// question" — without re-reading (and, once the file is large enough,
// manually paginating through) the whole growing research.json. Evidence: a
// wilkins-marriage e2e run made 53 Read calls on research.json, including
// hand-paginated reads (offset 850/1500/2000/2500) immediately before the
// run's single longest generation gap (385s) — measured in the 2026-07-26
// batching-work verification run; see docs/specs/research-query-tool-spec.md.
//
// Deliberately NOT a generic filter (an arbitrary `{field: value}` object) —
// that is exactly the "jq-style," "open-ended context cost, un-promptable"
// shape project_context's spec already rejected. Instead, each section
// exposes a SMALL, fixed, named set of well-known filter parameters (mirrors
// record_search's structured-params-not-free-text-query design), validated
// against a per-section allow-list — supplying a filter a section doesn't
// support is a clear error, not a silent no-op.
//
// The four id keys in PLURAL_KEYS also take a list (T2.3): one call answers a
// walk of one call per id. Lists of ids, never lists of sections — one section
// per call is the 2026-10-10 ruling (research-query-tool-spec.md §3).

import { isStopGateSatisfied } from "../utils/question-stop.js";
import { readProjectJson } from "../utils/project-io.js";
import { readExternalCollections } from "../utils/external-collections-store.js";
import { placeSegments } from "../utils/place-resolver.js";
import { unregisteredDisagreements, type UnregisteredDisagreement } from "../utils/question-state.js";
import { rankForReview, type ReviewLink } from "../utils/review-ranking.js";
import { SECTIONS_NEAR_MISS } from "../utils/tool-hint-messages.js";
import { isLiveAssertion } from "../utils/assertion-liveness.js";
import { logAssertionCounter, searchHits } from "../utils/log-assertion-count.js";
import { TOOL_RESULT_CHAR_BUDGET } from "../constants.js";
import { settledBirthDisputes } from "../utils/settled-birth-disputes.js";
import { unlinkedPartyRows, type UnlinkedPartyRow } from "../utils/unlinked-parties.js";

/** The most items one page holds, and the most ids one list filter takes. A page
 *  also stops short of it when the whole answer would pass
 *  TOOL_RESULT_CHAR_BUDGET (see `pageAt`). */
const MAX_ITEMS = 50;

export const RESEARCH_QUERY_SECTIONS = [
  "questions",
  "plans",
  "log",
  "sources",
  "assertions",
  "person_evidence",
  "conflicts",
  "hypotheses",
  "timelines",
  "proof_summaries",
  "evaluations",
  "localities",
  "namesakes",
  // A researcher's rejections are project state worth reading: an agent that
  // cannot see them cannot explain why a link is refused.
  "rejected_links",
  "hit_verdicts",
  "external_collections",
] as const;

/** Served from `external-collections.json`, not `research.json`: the curated
 *  external collections `external_links_search` keeps per place. Deliberately NOT
 *  a schema section (see external-links-search-tool-spec.md, "Stored list"), so it
 *  is not in RESEARCH_QUERY_OPTIONAL_SECTIONS either. Its items are the stored rows,
 *  each carrying its own `place`. */
export const EXTERNAL_COLLECTIONS_SECTION = "external_collections";

export type ResearchQuerySection = (typeof RESEARCH_QUERY_SECTIONS)[number];

/** Sections the schema does not list as `required`, so absence is legitimate.
 *
 *  `localities` postdates most projects: 90 of the 102 committed fixtures have
 *  no `localities` key at all. Erroring on those reproduces the issue #2864
 *  failure — an agent that wrote locality findings could not read them back —
 *  on nearly every real project, so for these sections a missing key answers
 *  `count: 0` instead of throwing.
 *
 *  Narrow on purpose. A section that is PRESENT but not an array is a corrupt
 *  document and still throws, and so does a `research.json` that is not an
 *  object at all. See the guard at the read site for why that second case
 *  needs saying. */
export const RESEARCH_QUERY_OPTIONAL_SECTIONS: ReadonlySet<string> = new Set([
  "localities",
  // A project has the key only once a namesake is recorded.
  "namesakes",
  // A project that has rejected nothing has no array at all, which is the common
  // case -- asking must give an empty result, not an error.
  "rejected_links",
  // A project has the key only once a search hit is evaluated.
  "hit_verdicts",
]);

/** Array sections deliberately NOT served, and why.
 *
 *  Read by the completeness test, which requires every top-level array section
 *  of `research.schema.json` to be either queryable or listed here — so a
 *  section added later cannot be silently unreadable, which is the defect this
 *  whole card is about.
 *
 *  `project` and `researcher_profile` are absent from both lists because they
 *  are objects, not arrays, and this tool pages arrays. */
export const RESEARCH_QUERY_EXCLUDED: Readonly<Record<string, string>> = {
  warning_justifications:
    "writer-tool only; persisted by the warning gate as a side-effect of a " +
    "justified write. No tool returns it, and no agent needs it to",
};

export interface ResearchQueryInput {
  projectPath: string;
  section: ResearchQuerySection;
  /** `"review"` orders `person_evidence` by consequence rather than insertion, and
   *  returns `reviewReasons`. Opt-in because the default order is what every
   *  committed run replays against. Ignored for other sections. */
  orderBy?: "review";
  /** `questions` only: adds `searchDeclared`. Opt-in because every helper reads
   *  questions and the sentence is written for the one that concludes them. */
  forConclusion?: boolean;
  /** PLURAL_KEYS: one id, or a list of ids (a JSON-array string is accepted as one). */
  recordId?: string | string[];
  recordRole?: string;
  sourceId?: string | string[];
  questionId?: string;
  personId?: string | string[];
  assertionId?: string | string[];
  /** conflicts only: the conflict's own id. */
  conflictId?: string | string[];
  planItemId?: string;
  status?: string;
  targetId?: string;
  focus?: string;
  /** external_collections: the place and every enclosing jurisdiction. */
  place?: string;
  /** external_collections: case-insensitive substring of a row's record type. */
  recordType?: string;
  /** Pagination, not a filter: the start of the page to return, 0 or a
   *  previous page's `nextOffset`. Applies to every section; absent ⇒ 0. */
  offset?: number;
  /** assertions only: also return the ones a re-extraction retired (#3678). */
  includeSuperseded?: boolean;
}

export type ResearchQueryResult =
  | {
      ok: true;
      section: ResearchQuerySection;
      /** Total matches (before paging and any `offset`). On `assertions` it
       *  counts assertions, not the groups `items` holds. */
      count: number;
      /** The section's entries; on `assertions`, persona groups
       *  (`flattenAssertionGroups` restores the flat assertions). */
      items: any[];
      /** true when matches remain *beyond this page* — page with
       *  `offset: nextOffset` (or narrow the filter) rather than relying on this
       *  being everything. Never derive it from `items.length`: on
       *  `assertions` an item is a group of several matches. */
      truncated: boolean;
      /** Present only when `truncated`: the `offset` of the next page. */
      nextOffset?: number;
      /** List calls only: `{id: n}` for every requested id, zeros included,
       *  over the whole match set (identical on every page). On a contains-mode
       *  section an item naming two ids counts under both, so the values can
       *  sum above `count`. */
      countById?: Record<string, number>;
      /** `conflicts` only: linked assertions that disagree with no entry naming
       *  the pair. `count` covers registered entries, so a router reading
       *  `count: 0` as "no conflicts present" skipped conflict-resolution while
       *  these sat unregistered (ut_research_h22). */
      unregisteredDisagreements?: UnregisteredDisagreement[];
      /** Why a `person_evidence` link sits where it does in `items`, keyed by link id.
       *  Present only for that section, only for the links on this page, and only
       *  for links carrying a reason — the ordering is by consequence, and a rank
       *  with no reason is a number to distrust. Absent where nothing stands out. */
      reviewReasons?: Record<string, string[]>;
      /** `person_evidence` only: for the live links on this page, each birth
       *  place or birth date of the linked record person that a settled fact
       *  conflict set aside and that differs from the tree person's
       *  (`settledBirthDisputes`, the sentences `same_person` returns). Links
       *  sharing the same sentences share one row. A review reads its links
       *  here and never calls `same_person`, so this is where it learns a
       *  disagreement is settled. Absent when there is none. */
      settledConflicts?: SettledConflictRow[];
      /** `person_evidence` only: for the live links on this page, each two-party
       *  assertion linked to one tree person while the tree names the other
       *  party, who has no link to it (§2.7). Absent when there is none. */
      unlinkedParties?: UnlinkedPartyRow[];
      /** `questions` with `forConclusion: true` only: for each question on this page whose stop gate is
       *  satisfied, one sentence saying so, keyed by question id
       *  (`searchDeclaredNote`). Absent when none is declared. */
      searchDeclared?: Record<string, string>;
    }
  | { ok: false; errors: string[] };

/** What a satisfied stop gate means to a reader concluding the question.
 *  proof-conclusion on Haiku 5.5 read a `resolved` question with
 *  `stopped_because: "question_answered"` as "not declared exhaustive" and held
 *  `ut_proof_conclusion_002` at probable, 9 of 9 runs, naming censuses nobody
 *  had planned as the gap. */
export function searchDeclaredNote(question: unknown): string | null {
  if (!isStopGateSatisfied(question)) return null;
  const stop = (question as { search_stop?: { stopped_because?: unknown; not_reached?: unknown } }).search_stop;
  const notReached = Array.isArray(stop?.not_reached) ? stop.not_reached.length : 0;
  return (
    `research-exhaustiveness has declared this search complete (${String(stop?.stopped_because)}), ` +
    (notReached > 0 ? `naming ${notReached} source(s) as not reached. ` : "with nothing listed as not reached. ") +
    "Whether more should be searched is that declaration's decision, not a conclusion's: tier this " +
    "question as research declared exhaustive. A record you would still want searched is a suggestion " +
    "to name, not a `gap` and not a reason for a lower tier."
  );
}

export interface SettledConflictRow {
  /** The `pe_` ids on this page the sentences apply to. */
  linkIds: string[];
  notes: string[];
}

/** Whether any fact conflict is resolved or moot, the only state in which
 *  `settledBirthDisputes` can return anything: lets a project with none skip
 *  the tree read. */
function hasSettledFactConflict(research: any): boolean {
  return (Array.isArray(research?.conflicts) ? research.conflicts : []).some(
    (c: any) => c?.conflict_type === "fact" && (c?.status === "resolved" || c?.status === "moot"),
  );
}

/** Read settled birth dispute notes for every live link in `ordered`, keyed by
 *  link id. Called once outside `render` so the tree read is not repeated per
 *  binary-search probe. */
async function settledNotesByLink(
  projectPath: string,
  research: any,
  links: any[],
): Promise<Map<string, string[]>> {
  const live = links.filter(
    (pe) =>
      pe?.superseded_by == null &&
      typeof pe?.id === "string" &&
      typeof pe?.assertion_id === "string" &&
      typeof pe?.person_id === "string",
  );
  if (live.length === 0 || !hasSettledFactConflict(research)) return new Map();
  let tree: any;
  try {
    tree = await readProjectJson(projectPath, "tree.gedcomx.json");
  } catch {
    return new Map();
  }
  const result = new Map<string, string[]>();
  for (const pe of live) {
    const notes = settledBirthDisputes(research, tree, pe.assertion_id, pe.person_id);
    if (notes.length > 0) result.set(pe.id, notes);
  }
  return result;
}

/** Group pre-computed notes for a page slice into `SettledConflictRow[]`. */
function groupSettled(links: any[], notesByLink: Map<string, string[]>): SettledConflictRow[] {
  const rows = new Map<string, SettledConflictRow>();
  for (const pe of links) {
    if (typeof pe?.id !== "string") continue;
    const notes = notesByLink.get(pe.id);
    if (!notes) continue;
    const key = notes.join("\u0000");
    const row = rows.get(key) ?? { linkIds: [], notes };
    row.linkIds.push(pe.id);
    rows.set(key, row);
  }
  return [...rows.values()];
}

/** The tree `unlinkedPartyRows` reads, once outside `render` as `settledNotesByLink`
 *  reads it, so a page-size probe does not re-read it. Never throws: no links or
 *  an unreadable tree yields null, and no page carries `unlinkedParties`. */
async function unlinkedPartiesTree(projectPath: string, links: any[]): Promise<any | null> {
  if (links.length === 0) return null;
  try {
    return await readProjectJson(projectPath, "tree.gedcomx.json");
  } catch {
    return null;
  }
}

class ResearchQueryError extends Error {}

async function readJson(projectPath: string, filename: string): Promise<any> {
  try {
    return await readProjectJson(projectPath, filename);
  } catch (e) {
    throw new ResearchQueryError(e instanceof Error ? e.message : String(e));
  }
}

type FilterKey =
  | "recordId"
  | "recordRole"
  | "sourceId"
  | "questionId"
  | "personId"
  | "assertionId"
  | "conflictId"
  | "planItemId"
  | "status"
  | "targetId"
  | "focus"
  | "place"
  | "recordType";

/** One filter's match rule: `field` (or the first-matching of `fields`) on
 *  each item, compared by `mode` — `exact` equality, or `contains` /
 *  `contains-any` when the item's field is an array (e.g. an assertion's
 *  `extracted_for_question_ids`, a hypothesis's `supporting_assertion_ids`).
 *  `plan-question` is a cross-section filter: the item's `field` must be one of
 *  the item ids of the plans whose `question_id` is the value — it lets one
 *  `log` call replace the walk of one `planItemId` call per plan item (T2.1).
 *  `question-conflict` is the other cross-section filter: a conflict matches
 *  when its `blocks_question_ids` names the question, or when one of its
 *  `competing_assertion_ids` is an assertion whose `extracted_for_question_ids`
 *  names it — the link the completion gate derives (`question-state.ts`). */
interface FilterRule {
  field?: string;
  fields?: string[];
  mode:
    | "exact"
    | "contains"
    | "contains-any"
    | "place-or-enclosing"
    | "contains-substring-ci"
    | "plan-question"
    | "plan-item"
    | "question-conflict";
}

/** Per-section allow-list of supported filter keys — the whole point of not
 *  being a generic `{field: value}` query: only these named, documented
 *  parameters are accepted, and only on the sections where they mean
 *  something. Supplying `recordId` against `section: "proof_summaries"` is a
 *  clear error, not a silently-ignored no-op. */
// Exported for the schema-field guard in tests/tools/research-query.test.ts:
// a rule naming a field its section does not have matches nothing, ever.
export const SECTION_FILTERS: Record<ResearchQuerySection, Partial<Record<FilterKey, FilterRule>>> = {
  questions: {
    questionId: { field: "id", mode: "exact" },
    status: { field: "status", mode: "exact" },
  },
  plans: {
    questionId: { field: "question_id", mode: "exact" },
    // The plan holding that item: a delegation carries a `pli_` id, and with no
    // filter for it the agent sent it as `questionId` and was refused
    // (ut_search_external_sites_ulr, 8 of 10 runs on Haiku).
    planItemId: { field: "items", mode: "plan-item" },
    status: { field: "status", mode: "exact" },
  },
  log: {
    planItemId: { field: "plan_item_id", mode: "exact" },
    questionId: { field: "plan_item_id", mode: "plan-question" },
  },
  sources: {
    sourceId: { field: "id", mode: "exact" },
  },
  assertions: {
    // `id`, not `assertion_id` — an assertion object has no `assertion_id`
    // key (that is person_evidence's POINTER to one, below). A rule on
    // `assertion_id` here is accepted by the tool and matches nothing, ever.
    //
    // NOTE the overload this creates. On every OTHER section `assertionId`
    // means "entries REFERENCING this assertion"; here alone it means "the
    // assertion itself". The allow-list throw used to be what separated them:
    // a model that meant `person_evidence` and slipped the section got a loud
    // error and self-corrected (observed in hypothesis-tracking's
    // v1_2026-09-18_15-42-44 run). It now gets a plausible `count: 1` holding
    // the assertion body — no `person_id`, no `confidence` — which reads as
    // "already linked" to person-evidence's "an empty result IS the answer"
    // idiom. Recorded in the spec's §3; there is no cheap guard for it.
    assertionId: { field: "id", mode: "exact" },
    recordId: { field: "record_id", mode: "exact" },
    recordRole: { field: "record_role", mode: "exact" },
    sourceId: { field: "source_id", mode: "exact" },
    questionId: { field: "extracted_for_question_ids", mode: "contains" },
  },
  person_evidence: {
    personId: { field: "person_id", mode: "exact" },
    assertionId: { field: "assertion_id", mode: "exact" },
  },
  conflicts: {
    conflictId: { field: "id", mode: "exact" },
    assertionId: { field: "competing_assertion_ids", mode: "contains" },
    // Any status. A resolved conflict has emptied `blocks_question_ids`, and a
    // caller asking what was settled for a question needs it still:
    // ut_search_external_sites_013 filtered by questionId, got 0, and searched
    // on the birthplace the resolved conflict had rejected.
    questionId: { fields: ["blocks_question_ids", "competing_assertion_ids"], mode: "question-conflict" },
    status: { field: "status", mode: "exact" },
  },
  hypotheses: {
    questionId: { field: "related_question_ids", mode: "contains" },
    assertionId: {
      fields: ["supporting_assertion_ids", "contradicting_assertion_ids"],
      mode: "contains-any",
    },
    status: { field: "status", mode: "exact" },
  },
  timelines: {
    personId: { field: "person_ids", mode: "contains" },
  },
  proof_summaries: {
    questionId: { field: "question_id", mode: "exact" },
    assertionId: { field: "supporting_assertion_ids", mode: "contains" },
  },
  // `targetId` + `focus` serve the gps-mentor agent's existing-verdict skip:
  // "is there already a verdict for this focus + target?". Note what these two
  // filters deliberately do NOT cover — the agent also needs `superseded_by:
  // null`, and `superseded_by` is `string | null`, which `matches()` cannot
  // express (it compares against a `string` value). Narrowing to focus+target
  // is what the tool can honestly do; picking the un-superseded entry out of
  // the (small) result stays the caller's step, and gps-mentor.md says so.
  evaluations: {
    targetId: { field: "target_id", mode: "exact" },
    focus: { field: "focus", mode: "exact" },
  },
  // No filters, deliberately. No existing filter key maps onto a locality
  // field, and there is one entry per place-jurisdiction, so the whole section
  // fits inside a single 50-item page. The empty object routes to the
  // "(this section takes no filters)" branch below.
  // No filters: a rejection is looked up by the pair, which the writer tool does
  // for itself, and a researcher reading them wants all of them.
  rejected_links: {},
  localities: {},
  namesakes: {
    personId: { field: "person_id", mode: "exact" },
  },
  hit_verdicts: {
    personId: { field: "person_id", mode: "exact" },
  },
  external_collections: {
    place: { field: "place", mode: "place-or-enclosing" },
    recordType: { field: "record_types", mode: "contains-substring-ci" },
  },
};

const FILTER_KEYS: FilterKey[] = [
  "recordId",
  "recordRole",
  "sourceId",
  "questionId",
  "personId",
  "assertionId",
  "conflictId",
  "planItemId",
  "status",
  "targetId",
  "focus",
  "place",
  "recordType",
];

/** The id keys that take a list as well as one id. Each keeps its per-section
 *  rule; a list matches an item when ANY of its ids would. */
export const PLURAL_KEYS: readonly FilterKey[] = ["personId", "assertionId", "sourceId", "recordId", "conflictId"];

/** The id prefix each id filter takes. A known id of another kind matched
 *  nothing and read as "none exists": on `conflicts`, `assertionId: "c_001"`
 *  returned 0, and ut_conflict_resolution_008 (v4, run 2) appended a duplicate
 *  of c_001. */
const ID_PREFIX: Partial<Record<FilterKey, string>> = {
  assertionId: "a",
  conflictId: "c",
  questionId: "q",
  sourceId: "src",
  planItemId: "pli",
};

/** The research.json id prefixes, each with its kind, as research_append mints them. */
const ID_KIND: Record<string, string> = {
  a: "an assertion",
  c: "a conflict",
  q: "a question",
  src: "a source",
  pli: "a plan item",
  pl: "a plan",
  pe: "a person_evidence",
  rj: "a rejected_links",
  h: "a hypothesis",
  t: "a timeline",
  ps: "a proof summary",
  ev: "an evaluation",
  loc: "a locality",
  ns: "a namesake",
  log: "a log entry",
};

function without(item: any, key: string): any {
  if (!item || typeof item !== "object" || !(key in item)) return item;
  const { [key]: _dropped, ...rest } = item;
  return rest;
}

/** A skipped item written before `skip_category` existed: its skip reason is in
 *  `rationale`, the only place it was written. */
function isOldShapeSkip(item: any): boolean {
  return item?.status === "skipped" && (item.skip_category === undefined || item.skip_category === null);
}

/** A plan that is not active (superseded or completed) with no `rationale` on
 *  its items, but for an old-shape skip. Every item of the active plan keeps
 *  it: research-plan lists each item of that plan with its rationale. A plan
 *  with no `status` counts as active, as in `question-state.ts`. */
function withoutInactiveRationale(plan: any): any {
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.items)) return plan;
  if (plan.status === undefined || plan.status === "active") return plan;
  return {
    ...plan,
    items: plan.items.map((item: any) => (isOldShapeSkip(item) ? item : without(item, "rationale"))),
  };
}

/** The keys every fact of one persona repeats, hoisted onto an assertions group.
 *  Exactly these five: `informant` and `informant_proximity` vary within a
 *  persona, and `record_document_id` is on too few assertions to pay. */
const HOISTED_KEYS = ["record_id", "record_persona_id", "record_role", "source_id", "log_entry_id"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The hoisted keys `a` carries, in fixed order; an absent key stays absent. */
function assertionHead(a: Record<string, unknown>): Record<string, unknown> {
  const head: Record<string, unknown> = {};
  for (const key of HOISTED_KEYS) if (Object.hasOwn(a, key)) head[key] = a[key];
  return head;
}

/** True when two assertions share all five hoisted keys, absent ≠ `null`. */
function sameHead(a: unknown, b: unknown): boolean {
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  return HOISTED_KEYS.every((key) =>
    Object.hasOwn(a, key) === Object.hasOwn(b, key) &&
    (!Object.hasOwn(a, key) || JSON.stringify(a[key]) === JSON.stringify(b[key])),
  );
}

/** `a` without the hoisted keys, and without `extracted_for_question_ids` when
 *  it is exactly `[questionId]` (every hit of a questionId read contains it,
 *  so its absence there is lossless). */
function assertionFact(a: Record<string, unknown>, questionId: string | undefined): Record<string, unknown> {
  const fact: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(a)) {
    if ((HOISTED_KEYS as readonly string[]).includes(key)) continue;
    if (
      key === "extracted_for_question_ids" && questionId !== undefined &&
      Array.isArray(value) && value.length === 1 && value[0] === questionId
    ) continue;
    fact[key] = value;
  }
  return fact;
}

/** An assertions page as groups: each maximal run of consecutive assertions
 *  sharing the five hoisted keys becomes `{ ...head, facts: [...] }`. Order is
 *  kept, so `flattenAssertionGroups` restores the page exactly. A non-object
 *  entry passes through on its own. */
function groupAssertions(items: unknown[], questionId: string | undefined): unknown[] {
  const out: unknown[] = [];
  let open: { facts: unknown[] } | undefined;
  items.forEach((a, i) => {
    if (!isPlainObject(a)) {
      out.push(a);
      open = undefined;
      return;
    }
    if (open && sameHead(items[i - 1], a)) {
      open.facts.push(assertionFact(a, questionId));
      return;
    }
    open = { ...assertionHead(a), facts: [assertionFact(a, questionId)] };
    out.push(open);
  });
  return out;
}

/** The inverse of the grouped `assertions` answer: one flat assertion per
 *  fact, the group's hoisted keys restored, and `extracted_for_question_ids:
 *  [questionId]` restored on a questionId read. An entry with no `facts` list
 *  passes through unchanged, so a flat answer flattens to itself. */
export function flattenAssertionGroups(items: unknown[], questionId?: string): unknown[] {
  return items.flatMap((group) => {
    if (!isPlainObject(group) || !Array.isArray(group.facts)) return [group];
    const head = assertionHead(group);
    return group.facts.map((fact) => {
      const a: Record<string, unknown> = { ...head, ...(fact as Record<string, unknown>) };
      if (questionId !== undefined && !Object.hasOwn(a, "extracted_for_question_ids")) {
        a.extracted_for_question_ids = [questionId];
      }
      return a;
    });
  });
}

/** The page's items as the tool returns them. A log entry's `staged_ref` is
 *  research_log_append's own bookkeeping, read from research.json directly; it
 *  gains `assertion_count` (issue #1157) where its tool can yield one.
 *  Assertions come back grouped by persona (`groupAssertions`). */
function projectItems(
  section: ResearchQuerySection,
  items: any[],
  questionId: string | undefined,
  count: (entry: any) => number | undefined,
): any[] {
  if (section === "plans") return items.map(withoutInactiveRationale);
  if (section === "log") {
    return items.map((entry) => {
      const served = without(entry, "staged_ref");
      const n = count(entry);
      return n === undefined || !served || typeof served !== "object" ? served : { ...served, assertion_count: n };
    });
  }
  if (section === "assertions") return groupAssertions(items, questionId);
  return items;
}

/** The first value that is a research.json id of another kind than `key` takes. */
function wrongKindOfId(key: FilterKey, values: string[]): { value: string; prefix: string } | undefined {
  const expected = ID_PREFIX[key];
  if (!expected) return undefined;
  for (const value of values) {
    const prefix = /^([a-z]+)_\d+$/.exec(value)?.[1];
    if (prefix && prefix !== expected && Object.hasOwn(ID_KIND, prefix)) return { value, prefix };
  }
  return undefined;
}

/** One filter's value as the ids to match, and whether the caller sent a list.
 *  Never coerces: a non-string, an empty or mixed list, or a malformed
 *  JSON-array string is an error, because each used to answer a silent
 *  `count: 0`. */
function filterValues(key: FilterKey, value: unknown): { values: string[]; isList: boolean } {
  const plural = PLURAL_KEYS.includes(key);
  let list: unknown = value;
  if (typeof value === "string") {
    if (!value.trim().startsWith("[")) return { values: [value], isList: false };
    try {
      list = JSON.parse(value);
    } catch {
      list = undefined;
    }
    if (!Array.isArray(list) && !plural) return { values: [value], isList: false };
    if (!Array.isArray(list)) {
      throw new ResearchQueryError(
        `'${key}' starts with '[' but is not a JSON array (got ${JSON.stringify(value)}). ` +
          `Send one id as a string, or a list of ids such as ["a_001","a_002"].`,
      );
    }
  }
  if (!Array.isArray(list)) {
    throw new ResearchQueryError(
      `'${key}' must be a string${plural ? " or a list of strings" : ""} (got ${JSON.stringify(value)}).`,
    );
  }
  if (!plural) {
    throw new ResearchQueryError(
      `'${key}' must be a string; only ${PLURAL_KEYS.join(", ")} take a list.`,
    );
  }
  if (list.length === 0) {
    throw new ResearchQueryError(`'${key}' is an empty list. Send at least one id.`);
  }
  if (!list.every((v) => typeof v === "string" && v.length > 0)) {
    throw new ResearchQueryError(
      `'${key}' must list non-empty id strings (got ${JSON.stringify(list)}).`,
    );
  }
  const ids = [...new Set(list as string[])];
  if (ids.length > MAX_ITEMS) {
    throw new ResearchQueryError(
      `'${key}' lists ${ids.length} ids; the limit is ${MAX_ITEMS} per call. Split the list.`,
    );
  }
  return { values: ids, isList: true };
}

/** "Venango, Pennsylvania, United States" -> itself, "Pennsylvania, United States",
 *  "United States": a county's lookup also reaches its state's rows. */
function placeAndEnclosing(place: string): string[] {
  const parts = placeSegments(place);
  return parts.map((_, i) => parts.slice(i).join(", "));
}

/** True when `item` matches ANY of `values`. Only PLURAL_KEYS reach here with
 *  more than one value, and they use the exact and contains modes; the other
 *  modes are single-valued and read `values[0]`. */
function matches(item: any, rule: FilterRule, values: string[], scope?: Set<string>): boolean {
  const fields = rule.fields ?? (rule.field ? [rule.field] : []);
  const value = values[0];
  if (rule.mode === "plan-question") {
    const id = item?.[fields[0]];
    return typeof id === "string" && scope !== undefined && scope.has(id);
  }
  if (rule.mode === "plan-item") {
    const items = item?.[fields[0]];
    return Array.isArray(items) && items.some((i) => i?.id === value);
  }
  if (rule.mode === "question-conflict") {
    const blocks = item?.[fields[0]];
    if (Array.isArray(blocks) && blocks.includes(value)) return true;
    const competing = item?.[fields[1]];
    return Array.isArray(competing) && scope !== undefined && competing.some((id) => scope.has(id));
  }
  if (rule.mode === "exact") {
    return Boolean(item) && values.includes(item[fields[0]]);
  }
  if (rule.mode === "place-or-enclosing") {
    return typeof item?.[fields[0]] === "string" && placeAndEnclosing(value).includes(item[fields[0]]);
  }
  if (rule.mode === "contains-substring-ci") {
    const arr = item?.[fields[0]];
    const needle = value.toLowerCase();
    return Array.isArray(arr) && arr.some((v) => typeof v === "string" && v.toLowerCase().includes(needle));
  }
  if (rule.mode === "contains") {
    const arr = item?.[fields[0]];
    return Array.isArray(arr) && values.some((v) => arr.includes(v));
  }
  // contains-any
  return fields.some((f) => {
    const arr = item?.[f];
    return Array.isArray(arr) && values.some((v) => arr.includes(v));
  });
}

/** The unregistered disagreements a `conflicts` read is asking about: the
 *  question's own assertions under `questionId` (project_context's scope),
 *  otherwise every assertion; narrowed to those naming any of `assertionIds`. */
export function disagreementsInScope(
  research: any,
  input: ResearchQueryInput,
  assertionIds: string[] | undefined,
): UnregisteredDisagreement[] {
  const assertions = Array.isArray(research?.assertions) ? research.assertions : [];
  const scope = new Set<string>(
    assertions
      .filter(
        (a: any) =>
          input.questionId === undefined ||
          (Array.isArray(a?.extracted_for_question_ids) &&
            a.extracted_for_question_ids.includes(input.questionId)),
      )
      .map((a: any) => a?.id)
      .filter((id: unknown): id is string => typeof id === "string"),
  );
  const found = unregisteredDisagreements(research, scope);
  return assertionIds === undefined
    ? found
    : found.filter((d) => assertionIds.some((id) => d.assertionIds.includes(id)));
}

type OkPage = Extract<ResearchQueryResult, { ok: true }>;

/** The whole answer for items `[start, end)` of the matches, as returned. */
type RenderPage = (start: number, end: number) => OkPage;

function fitsBudget(page: OkPage): boolean {
  return JSON.stringify(page).length <= TOOL_RESULT_CHAR_BUDGET;
}

/** Where the page starting at `start` ends: the most items, up to MAX_ITEMS,
 *  whose whole answer fits TOOL_RESULT_CHAR_BUDGET, and never fewer than one.
 *  The window end is tried first: below it the answer only grows with each
 *  item, so the search is sound there, while at the last match dropping
 *  `truncated`/`nextOffset` can make a longer page the smaller one. */
function pageEnd(start: number, count: number, render: RenderPage): number {
  const last = Math.min(start + MAX_ITEMS, count);
  if (fitsBudget(render(start, last))) return last;
  let best = start + 1;
  let lo = start + 2;
  let hi = last - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fitsBudget(render(start, mid))) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/** The page of `count` matches at `offset`. Pages are cut greedily from 0, so
 *  an `offset` is either a page start or refused naming the one at or below
 *  it: a caller stepping by 50 after a short page would otherwise skip items.
 *  Past the end is an empty page only when every page but the last is full,
 *  so no step-by-50 caller can have stepped over a short one. */
function pageAt(count: number, offset: number, render: RenderPage): OkPage {
  let start = 0;
  let allFull = true;
  while (start < count) {
    const end = pageEnd(start, count, render);
    if (offset === start) return render(start, end);
    if (offset < end) throw new ResearchQueryError(notAPageStart(offset, start));
    if (end < count && end - start < MAX_ITEMS) allFull = false;
    if (end >= count && !allFull) throw new ResearchQueryError(notAPageStart(offset, start));
    start = end;
  }
  return render(offset, offset);
}

function notAPageStart(offset: number, start: number): string {
  return (
    `offset ${offset} is not where a page of this answer starts; pages hold up to ${MAX_ITEMS} items ` +
    `and stop short when the answer would pass ${TOOL_RESULT_CHAR_BUDGET} characters. The page ` +
    `at or below it starts at offset ${start}: call again with offset: ${start}. That page may ` +
    `hold items you already have; match them by id rather than counting them twice. While ` +
    `truncated is true, page with offset: nextOffset.`
  );
}

export async function researchQuery(input: ResearchQueryInput): Promise<ResearchQueryResult> {
  const { projectPath, section } = input;

  try {
    if (!RESEARCH_QUERY_SECTIONS.includes(section)) {
      // JSON.stringify keeps a string visibly quoted (so a JSON-encoded '"log"'
      // reads as a string, not an enum member) and renders undefined as
      // `undefined` rather than a bare, misleading value. Detect the plural
      // near-miss key too: `sections` is the mistake the model actually makes,
      // and the bare `section 'undefined'` message gave it no way to learn the
      // parameter is singular.
      // `plan_items` is research_append's section name for a plan's items; the
      // read side keeps them under `plans`, and a model that writes with one name
      // queries with it too.
      const near =
        (section as string) === "plan_items"
          ? " Plan items live under section 'plans'."
          : section === undefined &&
              (input as unknown as Record<string, unknown>).sections !== undefined
            ? ` ${SECTIONS_NEAR_MISS}`
            : "";
      throw new ResearchQueryError(
        `section ${JSON.stringify(section)} is not one of: ${RESEARCH_QUERY_SECTIONS.join(", ")}.` +
          `${near} Send one section name as a string.`,
      );
    }

    // offset is pagination, not a filter — validated here (not via FILTER_KEYS).
    // Reject rather than coerce: a stringified "50" (which the model has sent)
    // fails Number.isInteger and is a loud error, not a silent wrong page. Thrown
    // as a ResearchQueryError so the catch returns the tool's { ok:false } shape
    // (a plain Error would escape to index.ts as a different { error } shape).
    if (input.offset !== undefined && (!Number.isInteger(input.offset) || input.offset < 0)) {
      // JSON.stringify renders NaN and Infinity as `null`, which would make the
      // message name a value the caller never sent; Number.isFinite picks those
      // off. Everything else keeps JSON.stringify so a string "50" stays quoted.
      const got =
        typeof input.offset === "number" && !Number.isFinite(input.offset)
          ? String(input.offset)
          : JSON.stringify(input.offset);
      throw new ResearchQueryError(
        `offset must be a non-negative whole number (got ${got}). ` +
          `Send it as a number, not a string.`,
      );
    }

    if (input.includeSuperseded !== undefined && typeof input.includeSuperseded !== "boolean") {
      throw new ResearchQueryError("includeSuperseded must be true or false.");
    }

    const allowed = SECTION_FILTERS[section];
    const activeFilters: { key: FilterKey; rule: FilterRule; values: string[] }[] = [];
    let listFilter: { key: FilterKey; rule: FilterRule; values: string[] } | undefined;
    for (const key of FILTER_KEYS) {
      const value: unknown = input[key];
      if (value === undefined) continue;
      const rule = allowed[key];
      if (!rule) {
        const supported = Object.keys(allowed);
        throw new ResearchQueryError(
          `'${key}' is not a supported filter for section '${section}'` +
            (supported.length > 0 ? ` (supported: ${supported.join(", ")})` : " (this section takes no filters)"),
        );
      }
      const { values, isList } = filterValues(key, value);
      const filter = { key, rule, values };
      if (isList) {
        if (listFilter) {
          throw new ResearchQueryError(
            `only one filter may be a list per call (got lists on '${listFilter.key}' and '${key}').`,
          );
        }
        listFilter = filter;
      }
      activeFilters.push(filter);
    }

    for (const { key, values } of activeFilters) {
      const wrong = wrongKindOfId(key, values);
      if (!wrong) continue;
      const better = (Object.keys(ID_PREFIX) as FilterKey[]).find((k) => ID_PREFIX[k] === wrong.prefix && allowed[k]);
      throw new ResearchQueryError(
        `'${wrong.value}' is ${ID_KIND[wrong.prefix]} id, but ${key} takes ${ID_PREFIX[key]}_ ids` +
          (better ? `. To filter by it on '${section}', pass ${better} '${wrong.value}'.` : "."),
      );
    }

    if (section === EXTERNAL_COLLECTIONS_SECTION) {
      let doc;
      try {
        doc = await readExternalCollections(projectPath);
      } catch (e) {
        throw new ResearchQueryError(e instanceof Error ? e.message : String(e));
      }
      // Place-key then row-key order, sorted here rather than read from the file:
      // a jsonb-backed store does not keep the written key order.
      const rows = doc
        ? Object.keys(doc.places)
            .sort()
            .flatMap((place) =>
              (Array.isArray(doc.places[place]?.rows) ? [...doc.places[place].rows] : []).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
            )
        : [];
      const hits = rows.filter((item) => activeFilters.every(({ rule, values }) => matches(item, rule, values)));
      return pageAt(hits.length, input.offset ?? 0, (start, end) => ({
        ok: true,
        section,
        count: hits.length,
        items: hits.slice(start, end),
        truncated: end < hits.length,
        ...(end < hits.length ? { nextOffset: end } : {}),
      }));
    }

    const research = await readJson(projectPath, "research.json");

    const arr = research?.[section];
    if (!Array.isArray(arr)) {
      // An optional section that is simply ABSENT from a real document is an
      // empty result, not an error — see RESEARCH_QUERY_OPTIONAL_SECTIONS.
      //
      // All three conditions are load-bearing. `research?.[section]` is
      // `undefined` for `null`, `[]`, `"x"` and `42` as well as for a missing
      // key, because `readProjectJson` throws only on invalid JSON and hands
      // back whatever else parsed. Keying the empty result on `undefined`
      // alone would answer a confident `count: 0` on a file that is not a
      // research document at all — the issue #2864 failure inverted. So the
      // document must be a non-null, non-array object, and the section must be
      // genuinely absent from it.
      //
      // `in` rather than `Object.hasOwn` walks the prototype chain, which errs
      // toward the throw here: a collision would refuse rather than silently
      // answer empty. No section name collides with an Object.prototype key.
      const isDocument =
        typeof research === "object" && research !== null && !Array.isArray(research);
      if (RESEARCH_QUERY_OPTIONAL_SECTIONS.has(section) && isDocument && !(section in research)) {
        return { ok: true, section, count: 0, items: [], truncated: false };
      }
      throw new ResearchQueryError(`research.json '${section}' is missing or not an array`);
    }

    // A `plan-question` filter reads `plans` once to learn which plan items
    // belong to the question. `plans` is a required section, so its absence is
    // a corrupt document — an error, never a confident empty answer.
    const planItemsFor = new Map<string, Set<string>>();
    for (const { rule, values } of activeFilters) {
      const value = values[0];
      if (rule.mode !== "plan-question" || planItemsFor.has(value)) continue;
      const plans = research?.plans;
      if (!Array.isArray(plans)) {
        throw new ResearchQueryError("research.json 'plans' is missing or not an array");
      }
      const ids = new Set<string>();
      for (const plan of plans) {
        if (plan?.question_id !== value || !Array.isArray(plan?.items)) continue;
        for (const planItem of plan.items) {
          if (typeof planItem?.id === "string") ids.add(planItem.id);
        }
      }
      planItemsFor.set(value, ids);
    }

    // A `question-conflict` filter reads `assertions` once for the question's
    // own assertion ids. A required section, so its absence is an error too.
    const assertionsFor = new Map<string, Set<string>>();
    for (const { rule, values } of activeFilters) {
      const value = values[0];
      if (rule.mode !== "question-conflict" || assertionsFor.has(value)) continue;
      const assertions = research?.assertions;
      if (!Array.isArray(assertions)) {
        throw new ResearchQueryError("research.json 'assertions' is missing or not an array");
      }
      const ids = new Set<string>();
      for (const a of assertions) {
        if (typeof a?.id === "string" && Array.isArray(a?.extracted_for_question_ids) && a.extracted_for_question_ids.includes(value)) {
          ids.add(a.id);
        }
      }
      assertionsFor.set(value, ids);
    }

    // A retired assertion is history, not evidence: shown only on request.
    const showRetired = section !== "assertions" || input.includeSuperseded === true;
    const filtered = arr.filter((item) => (showRetired || isLiveAssertion(item)) &&
      activeFilters.every(({ rule, values }) =>
        matches(item, rule, values, rule.mode === "question-conflict" ? assertionsFor.get(values[0]) : planItemsFor.get(values[0])),
      ),
    );

    // OPT-IN ordering by consequence. The captured run
    // wrote 311 links and its own narration said they "should be reviewed for
    // cleanup" -- a review nobody can do, because one page of 50 insertion-ordered
    // links is not where the wrong ones are. Ranking decides which links a reviewer
    // sees first, and with paging that is the whole difference between a usable
    // review and a list.
    //
    // Opt-in, not the default, and that is not timidity: `research_query`'s order is
    // what every committed run replays against, so reordering by default rewrote the
    // recorded truth of 9 replay groups (`test_the_real_engine_collapses_plural_walks`
    // caught it). A caller asking for a review asks for review order.
    //
    // Reasons ride alongside rather than on the items: the item shape is a schema
    // contract, and a rank with no reason is a number to distrust.
    let ordered = filtered;
    let ranked: ReturnType<typeof rankForReview> | undefined;
    if (input.orderBy === "review" && section === "person_evidence" && filtered.length > 0) {
      ranked = rankForReview(filtered as ReviewLink[]);
      ordered = ranked.map((r) => r.link);
    }

    // Per id over the whole match set, so a page answers "0 means none" for
    // every id it was asked about, not only for the ids its items carry.
    const countById = listFilter
      ? Object.fromEntries(
          listFilter.values.map((id) => [id, ordered.filter((item) => matches(item, listFilter.rule, [id])).length]),
        )
      : undefined;
    // Over the whole set too, and computed before paging: every page carries
    // it, so every page's size counts it.
    let unregistered: UnregisteredDisagreement[] | undefined;
    if (section === "conflicts" && (input.status === undefined || input.status === "unresolved")) {
      // A conflictId read is scoped to that conflict's own competing assertions.
      const assertionIds =
        activeFilters.find((f) => f.key === "assertionId")?.values ??
        (activeFilters.some((f) => f.key === "conflictId")
          ? ordered.flatMap((c: any) => (Array.isArray(c?.competing_assertion_ids) ? c.competing_assertion_ids : []))
          : undefined);
      unregistered = disagreementsInScope(research, input, assertionIds);
    }

    const settledNotes =
      section === "person_evidence"
        ? await settledNotesByLink(projectPath, research, ordered)
        : undefined;
    const unlinkedTree =
      section === "person_evidence" ? await unlinkedPartiesTree(projectPath, ordered) : null;

    const questionId = activeFilters.find((f) => f.key === "questionId")?.values[0];
    const assertionCount =
      section === "log"
        ? logAssertionCounter(research, await searchHits(projectPath, research, ordered))
        : () => undefined;
    return pageAt(ordered.length, input.offset ?? 0, (start, end) => {
      const page: OkPage = {
        ok: true as const,
        section,
        count: ordered.length,
        items: projectItems(section, ordered.slice(start, end), questionId, assertionCount),
        truncated: end < ordered.length,
      };
      if (page.truncated) page.nextOffset = end;
      if (section === "questions" && input.forConclusion === true) {
        const declared = Object.fromEntries(
          ordered
            .slice(start, end)
            .map((q: any) => [q?.id, searchDeclaredNote(q)] as const)
            .filter((row): row is readonly [string, string] => typeof row[0] === "string" && row[1] !== null),
        );
        if (Object.keys(declared).length > 0) page.searchDeclared = declared;
      }
      // Reasons for the links on this page only.
      const reviewReasons = Object.fromEntries(
        (ranked ?? [])
          .slice(start, end)
          .filter((r) => r.reasons.length > 0)
          .map((r) => [r.id, r.reasons]),
      );
      if (Object.keys(reviewReasons).length > 0) page.reviewReasons = reviewReasons;
      if (settledNotes) {
        const rows = groupSettled(ordered.slice(start, end), settledNotes);
        if (rows.length > 0) page.settledConflicts = rows;
      }
      if (unlinkedTree) {
        const unlinked = unlinkedPartyRows(research, unlinkedTree, ordered.slice(start, end));
        if (unlinked.length > 0) page.unlinkedParties = unlinked;
      }
      if (countById) page.countById = countById;
      if (unregistered) page.unregisteredDisagreements = unregistered;
      return page;
    });
  } catch (e) {
    if (e instanceof ResearchQueryError) return { ok: false, errors: [e.message] };
    throw e;
  }
}

// ─── MCP schema ──────────────────────────────────────────────────────────────

export const researchQuerySchema = {
  name: "research_query",
  description:
    "Filtered read of one research.json array section — check specific accumulated " +
    "research state (which assertions exist for a persona, which proof_summary covers " +
    "a question, which person_evidence links a person has, ...) without reading (or " +
    "paginating through) the whole growing research.json. Read-only; writes nothing.\n" +
    "\n" +
    "Pick `section` and, optionally, the well-known filter fields that section " +
    "supports (below) — passing a filter a section doesn't support is an error, not " +
    "a silent no-op. Omit all filters to get the whole section, a page at a time: " +
    "a page holds up to 50 items and stops short when the answer would pass 40,000 " +
    "characters. Check `truncated`, then either narrow the filter or page with " +
    "`offset: nextOffset`.\n" +
    "\n" +
    "Supported filters per section: `questions` (questionId, status), `plans` " +
    "(questionId, planItemId — the plan holding that item, status), `log` (planItemId, questionId — every entry for any plan item " +
    "of that question's plans), `sources` (sourceId), `assertions` " +
    "(recordId, recordRole, sourceId, questionId — matches " +
    "extracted_for_question_ids, assertionId — matches the assertion's own id), " +
    "`person_evidence` (personId, assertionId — pass `orderBy: \"review\"` to order by " +
    "consequence and get `reviewReasons`), `rejected_links` (no filters; the pairs a " +
    "researcher ruled out, so a later step does not re-propose them), " +
    "`conflicts` (conflictId — the conflict's own id, assertionId — matches " +
    "competing_assertion_ids, questionId — matches blocks_question_ids or a competing " +
    "assertion of that question, at any status; status), " +
    "`hypotheses` (questionId — matches " +
    "related_question_ids, assertionId — matches supporting/contradicting_assertion_ids, " +
    "status), `timelines` (personId — matches person_ids), `proof_summaries` " +
    "(questionId, assertionId — matches supporting_assertion_ids), `evaluations` " +
    "(targetId, focus), `localities` (no filters), `namesakes` (personId — the tree person a " +
    "recorded namesake is not), `hit_verdicts` (personId — the verdict's target person), " +
    "`external_collections` (place — also " +
    "its enclosing places, recordType). Note for `evaluations`: there is no filter for " +
    "`superseded_by` — narrow with targetId/focus, then pick the entry whose " +
    "`superseded_by` is null yourself.\n" +
    "\n" +
    "`personId`, `assertionId`, `sourceId`, `recordId` and `conflictId` also take a list (≤50 ids): one call " +
    "returns items matching any, plus `countById` per id.\n" +
    "\n" +
    "Returns `{ section, count, items, truncated, nextOffset? }` — `count` is the total " +
    "match count before paging and any `offset`; `truncated` is true when matches remain " +
    "beyond the returned page. While `truncated` is true, call again with " +
    "`offset: nextOffset`. An `offset` that is not where a page starts is refused, naming " +
    "the one to use. `items` is camelCase-untouched (the " +
    "section's native snake_case fields, verbatim) since this is a read " +
    "projection, not a persisted document, with two omissions, and `assertions` " +
    "come back grouped by persona (below). An item of a plan " +
    "that is not active (superseded or completed) carries no `rationale`, except " +
    "a skipped item with no `skip_category`, whose `rationale` holds its skip " +
    "reason for research-exhaustiveness; every item of the active plan keeps its " +
    "`rationale`, which research-plan lists. A `log` entry carries no `staged_ref`, " +
    "and gains `assertion_count`: the live assertions extracted under it or from a " +
    "record it read or, for a search, found. A `positive` entry at 0 found something " +
    "nothing was extracted from. Absent for a tool that cannot return a record (wiki, " +
    "Wikipedia, listings, checks) and for a page `image_transcribe` logged itself.\n" +
    "\n" +
    "`assertions` items are grouped by persona: each run of consecutive assertions " +
    "sharing `record_id`, `record_persona_id`, `record_role`, `source_id` and " +
    "`log_entry_id` is one `{ <those keys>, facts: [...] }`, and each fact holds " +
    "every other field of one assertion (its `id` included). A key absent from the " +
    "group is absent from its assertions, not null. On a `questionId` read a fact " +
    "omits `extracted_for_question_ids` when it is exactly `[questionId]`. `count`, " +
    "`offset`, `nextOffset` and `countById` count assertions (facts), never groups; " +
    "a persona split across pages repeats its keys on the next page.\n" +
    "\n" +
    "`conflicts` also returns `unregisteredDisagreements` — `[{personId, fact, " +
    "assertionIds}]`, linked assertions that disagree on a birth or death place or " +
    "year with no conflicts entry naming them. These are evidence conflicts present " +
    "but not yet registered: `count: 0` does not mean the evidence agrees. Scoped to " +
    "the question's own assertions under `questionId`, narrowed by `assertionId` or to a " +
    "`conflictId` conflict's competing assertions, " +
    "omitted under a `status` other than 'unresolved'.",
  inputSchema: {
    type: "object" as const,
    properties: {
      projectPath: {
        type: "string",
        description: "Absolute path to the project directory holding research.json.",
      },
      section: {
        type: "string",
        enum: [...RESEARCH_QUERY_SECTIONS],
        description:
          "Which research.json array section to query. `external_collections`: the curated " +
          "collections external_links_search stored per place.",
      },
      recordId: { type: ["string", "array"], items: { type: "string" }, description: "assertions: matches record_id." },
      recordRole: { type: "string", description: "assertions: matches record_role." },
      sourceId: {
        type: ["string", "array"],
        items: { type: "string" },
        description: "sources: matches id. assertions: matches source_id.",
      },
      questionId: {
        type: "string",
        description:
          "questions/plans/proof_summaries: matches question_id (or id, for questions itself). " +
          "assertions: matches extracted_for_question_ids (contains). hypotheses: matches " +
          "related_question_ids (contains). conflicts: matches blocks_question_ids (contains), or " +
          "a competing_assertion_ids entry whose extracted_for_question_ids contains it. " +
          "log: entries whose plan_item_id is an item of a plan for this question.",
      },
      personId: {
        type: ["string", "array"],
        items: { type: "string" },
        description:
          "person_evidence: matches person_id. timelines: matches person_ids (contains). " +
          "namesakes: matches person_id. hit_verdicts: matches person_id.",
      },
      assertionId: {
        type: ["string", "array"],
        items: { type: "string" },
        description:
          "assertions: matches id. person_evidence: matches assertion_id. " +
          "proof_summaries: matches " +
          "supporting_assertion_ids (contains). conflicts: matches competing_assertion_ids " +
          "(contains). hypotheses: matches supporting_assertion_ids OR " +
          "contradicting_assertion_ids (contains either).",
      },
      conflictId: {
        type: ["string", "array"],
        items: { type: "string" },
        description: "conflicts: matches the conflict's own id (c_NNN).",
      },
      planItemId: { type: "string", description: "log: matches plan_item_id. plans: the plan holding that item." },
      status: {
        type: "string",
        description: "questions/plans/conflicts/hypotheses: matches status.",
      },
      targetId: {
        type: "string",
        description: "evaluations: matches target_id (the q_/ps_ id the verdict is about).",
      },
      focus: {
        type: "string",
        description: "evaluations: matches focus (e.g. 'proof-critique', 'on-demand').",
      },
      place: {
        type: "string",
        description: "external_collections: a standard place; also matches its enclosing places.",
      },
      recordType: {
        type: "string",
        description: "external_collections: record-type substring, case-insensitive.",
      },
      orderBy: {
        type: "string",
        enum: ["review"],
        description:
          "person_evidence only (not a filter): \"review\" orders the links by consequence " +
          "and adds `reviewReasons` for the links on the page. Omit for stored order.",
      },
      forConclusion: {
        type: "boolean",
        description:
          "questions only, for proof-conclusion: true adds `searchDeclared`, one sentence per question " +
          "whose search research-exhaustiveness has declared complete.",
      },
      offset: {
        type: "number",
        description:
          "Pagination (not a filter): where the page starts. Default 0. When " +
          "`truncated` is true, call again with the response's `nextOffset` here. A " +
          "page holds up to 50 items, fewer when the answer would pass 40,000 " +
          "characters, so do not step by 50: a value that is not a page start is " +
          "refused. Must be a non-negative whole number.",
      },
      includeSuperseded: {
        type: "boolean",
        description:
          "assertions only (not a filter): true also returns assertions a re-extraction retired " +
          "(non-null `superseded_by`). Omitted, they are left out: they are not evidence.",
      },
    },
    required: ["projectPath", "section"],
  },
};
