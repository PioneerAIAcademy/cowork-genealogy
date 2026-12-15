import type { Principal } from "../auth/principal.js";
import { RoutineAnswer } from "../tool-result.js";
import { fsFetch } from "../utils/fs-fetch.js";
import { getValidToken } from "../auth/refresh.js";
import { parseUpstreamErrorBody } from "../utils/search-helpers.js";
import { mapWithConcurrency } from "../utils/place-resolver.js";
import { collectionCoverage, fetchAllCollections } from "./collections-search.js";
import { personRecordMatches } from "./match-by-id.js";
import {
  addAncestry,
  addDescendancy,
  detectGaps,
  placeLevel,
  selectGaps,
  emptyModel,
} from "../utils/tree-gap-detect.js";
import type { FSCurrentUserResponse } from "../types/person-ancestors.js";
import type { FSCollectionEntry } from "../types/collection.js";
import type {
  FSGapResponse,
  TreeGap,
  TreeGapType,
  TreeGapsInput,
  TreeGapsResult,
} from "../types/tree-gaps.js";
import { rejectedTokenMessage } from "../auth/config.js";
import { isFsBudgetExhausted } from "../utils/fs-budget.js";
import { withQuestions } from "../utils/tree-gap-question.js";
import { FAMILY_TREE, withSessionTree } from "../utils/session-tree.js";
import { refuseUserTreePerson } from "../utils/user-tree-write.js";

const API = "https://api.familysearch.org/platform";
const ACCEPT = "application/x-fs-v1+json";

// Measured by dev/probe-descendancy.ts: ancestry caps at 8, descendancy at 4.
const MAX_ANCESTOR_GENERATIONS = 8;
const MAX_DESCENDANT_GENERATIONS = 4;
// Couples within this many generations of the root are always read.
const NEAR_TIER_DEPTH = 4;
const DEFAULT_ANCESTOR_GENERATIONS = 8;
const DEFAULT_DESCENDANT_GENERATIONS = 4;
const DEFAULT_MAX_HOLES = 20;
const MAX_MAX_HOLES = 50;

// Cowork cuts every MCP call at 60s. Stay well inside it, and cap the fan-out.
const TIME_BUDGET_MS = 40_000;
const CATALOG_WAIT_MS = 15_000;
// Nothing may run past this: the whole call must return inside Cowork's 60 s.
const DEADLINE_MS = 50_000;
const MIN_READ_MS = 2_000;
const MAX_DESCENDANCY_READS = 60;
const CONCURRENCY = 6;
// The match API's per-call maximum; a person with more pending hints is counted up to it.
const MAX_HINTS_PER_PERSON = 50;

// Record-type facets (collections searchMetadata.typeFacet) that could hold the
// record each hole needs.
const TYPE_FACETS: Record<TreeGapType, readonly string[]> = {
  missing_parents: ["VITAL", "CHURCH_RECORD"],
  no_children: ["VITAL", "CHURCH_RECORD", "CENSUS"],
  child_gap: ["VITAL", "CHURCH_RECORD", "CENSUS"],
  early_last_child: ["VITAL", "CHURCH_RECORD", "CENSUS"],
  missing_surname: ["VITAL", "CHURCH_RECORD"],
  no_birth_info: ["VITAL", "CHURCH_RECORD", "CENSUS"],
  no_spouse: ["VITAL", "CHURCH_RECORD"],
  no_death_date: ["VITAL", "CHURCH_RECORD", "CENSUS", "NEWSPAPER"],
};

// ─── MCP schema ─────────────────────────────────────────────────────────────

export const treeGapsToolSchema = {
  name: "tree_gaps",
  description:
    "Survey a FamilySearch tree for holes FamilySearch may have records for, " +
    "before any research project exists. Reads the person's ancestors " +
    "(default 8 generations), the person's own descendants (default 4 " +
    "generations down) and each direct-line couple's household (the " +
    "direct line's siblings), and returns the HOLES it computed, not the " +
    "tree: parents " +
    "missing before the end of a line, a couple with no children, a gap of " +
    "more than 4 years between births, a last child born when the mother " +
    "was under 34 though she lived past 40, a deceased adult with no " +
    "spouse, a wife with no surname, a deceased person with no birth date " +
    "or place, a deceased person with no death date. Each hole gives the " +
    "person's ID, name, life years, the year range and place to search, " +
    "`question`: one research question for the hole (a single fact, the " +
    "person named, scoped by its place and years), and " +
    "`coverage`: catalog collections that could hold the record, census " +
    "years inside the window, and how specific the place is, and " +
    "`pendingHints`: how many of FamilySearch's pending record hints for " +
    "the person are about the event the hole is missing; holes with such a " +
    "hint come first, then the rest nearest the root first. Living " +
    "people never carry a " +
    "hole. If personId is omitted it uses the logged-in user. Reads only; writes nothing. Requires " +
    "authentication — call the login tool first if not logged in.",
  inputSchema: {
    type: "object",
    properties: {
      personId: {
        type: "string",
        description:
          'FamilySearch tree-person ID of the root (e.g. "LZJW-C31"). Omit to ' +
          "use the logged-in user's own tree person. Omit ONLY for " +
          "self-requests.",
      },
      ancestorGenerations: {
        type: "integer",
        description: "Generations of ancestors to read. Integer 1-8. Defaults to 8.",
      },
      descendantGenerations: {
        type: "integer",
        description:
          "Generations of the root's descendants to read. Integer 0-4. Defaults to 4.",
      },
      maxHoles: {
        type: "integer",
        description:
          "Stop reading and return once this many holes (excluding missing " +
          "death dates) are found. Integer 1-50. Defaults to 20.",
      },
    },
  },
} as const;

// ─── Entry point ────────────────────────────────────────────────────────────

function intInRange(
  value: number | undefined,
  name: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

// Time left for one read: half is the per-attempt timeout and half the retry
// budget, so a retry started late still ends before the deadline. Null when too
// little is left to try.
export function readWindow(
  elapsedMs: number,
): { timeoutMs: number; budgetMs: number } | null {
  const remaining = DEADLINE_MS - elapsedMs;
  if (remaining < MIN_READ_MS) return null;
  const half = Math.floor(remaining / 2);
  return { timeoutMs: half, budgetMs: half };
}

export function catalogWaitMs(elapsedMs: number): number {
  return Math.max(0, Math.min(CATALOG_WAIT_MS, DEADLINE_MS - elapsedMs));
}

const TIME_LIMIT_MESSAGE = "The time limit was reached before FamilySearch answered.";

// The window for a read starting now; throws when too little time is left.
function windowNow(started: number): { timeoutMs: number; budgetMs: number } {
  const window = readWindow(Date.now() - started);
  if (!window) throw new Error(TIME_LIMIT_MESSAGE);
  return window;
}

async function readJson(
  principal: Principal,
  path: string,
  what: string,
  started: number,
): Promise<FSGapResponse | null> {
  const window = windowNow(started);
  const res = await fsFetch(
    principal,
    `${API}${path}`,
    { headers: { Accept: ACCEPT } },
    window.timeoutMs,
    { budgetMs: window.budgetMs },
  );
  if (res.status === 204) return null;
  if (res.status === 401) {
    throw new Error(await rejectedTokenMessage(principal));
  }
  if (res.status === 403) throw new Error(`${what} is restricted and cannot be viewed.`);
  if (res.status === 404) throw new RoutineAnswer(`${what} not found in the FamilySearch Family Tree.`);
  if (res.status === 410) throw new RoutineAnswer(`${what} has been deleted from the FamilySearch Family Tree.`);
  if (res.status === 429) {
    throw new Error("FamilySearch rate limit reached. Wait a moment and try again.");
  }
  if (res.status === 400) {
    let detail: string | null = null;
    try {
      detail = parseUpstreamErrorBody(await res.json());
    } catch {
      detail = null;
    }
    throw new Error(`FamilySearch request rejected: ${detail ?? "HTTP 400"}.`);
  }
  if (!res.ok) throw new Error(`FamilySearch tree API error: ${res.status}.`);
  return (await res.json()) as FSGapResponse;
}

async function currentUserPersonId(principal: Principal): Promise<string> {
  const window = readWindow(0);
  const res = await fsFetch(
    principal,
    `${API}/users/current`,
    { headers: { Accept: ACCEPT } },
    window?.timeoutMs,
    { budgetMs: window?.budgetMs },
  );
  if (res.status === 401) {
    throw new Error(await rejectedTokenMessage(principal));
  }
  if (!res.ok) {
    throw new Error(`FamilySearch could not read your current user: HTTP ${res.status}.`);
  }
  const body = (await res.json()) as FSCurrentUserResponse;
  const id = body.users?.[0]?.personId;
  if (typeof id !== "string" || id.trim() === "") {
    throw new Error(
      "Could not determine your FamilySearch tree person (your account may " +
        "not be linked to one). Pass a personId explicitly.",
    );
  }
  return id.trim();
}

/** Catalog for coverage scoring; null when it is slow or unavailable. */
async function loadCatalog(principal: Principal): Promise<FSCollectionEntry[] | null> {
  try {
    const token = await getValidToken(principal);
    const data = await fetchAllCollections(token, principal);
    return data.entries ?? [];
  } catch (err) {
    if (isFsBudgetExhausted(err)) throw err;
    return null;
  }
}

function score(gaps: TreeGap[], catalog: FSCollectionEntry[]): void {
  for (const g of gaps) {
    if (!g.place || !g.yearRange) continue;
    const c = collectionCoverage(
      catalog,
      g.place,
      g.yearRange.start,
      g.yearRange.end,
      TYPE_FACETS[g.type],
    );
    const level = placeLevel(g.place);
    g.coverage = { ...c, placeLevel: level };
  }
}

// What a pending hint must be about to count for a hole: the event the hole is
// missing. A broad record-type facet cannot say it (VITAL covers births,
// marriages and deaths alike), so the event is read from the match's collection
// title ("Pennsylvania, Births and Christenings, 1700-1900"). A title that names
// no event ("Vital Records") counts toward `total` only. A census names the whole
// household, so it is the only record a hint on a spouse can bring to a hole about
// the couple's children.
export type HintEvent = "birth" | "marriage" | "death" | "census";

const HINT_EVENTS: Record<TreeGapType, readonly HintEvent[]> = {
  missing_parents: ["birth"],
  no_birth_info: ["birth"],
  no_spouse: ["marriage"],
  missing_surname: ["marriage"],
  no_death_date: ["death"],
  no_children: ["census"],
  child_gap: ["census"],
  early_last_child: ["census"],
};

const EVENT_WORDS: [HintEvent, RegExp][] = [
  ["birth", /birth|christening|baptis/i],
  ["marriage", /marriage|wedding|banns/i],
  ["death", /death|burial|grave|cemeter|obituar|funeral|mortuar/i],
  ["census", /census/i],
];

export function hintEvents(title: string): HintEvent[] {
  return EVENT_WORDS.filter(([, re]) => re.test(title)).map(([event]) => event);
}

// The years a collection title names ("United States Census, 1930", "Ohio Census
// Index, 1900-1950"), as one span; null when it names none.
export function hintYears(title: string): { start: number; end: number } | null {
  const years = (title.match(/\b(?:1[5-9]|20)\d\d\b/g) ?? []).map(Number);
  return years.length === 0 ? null : { start: Math.min(...years), end: Math.max(...years) };
}

// A census counts for a hole only if it was taken in the hole's window: a spouse's
// own childhood census says nothing about the couple's children. A title with no
// year, or a hole with no window, cannot be judged and is not excluded.
function censusInWindow(g: TreeGap, years: { start: number; end: number } | null): boolean {
  if (!years || !g.yearRange) return true;
  return years.start <= g.yearRange.end && years.end >= g.yearRange.start;
}

type PersonHints = { ark: string; events: HintEvent[]; years: { start: number; end: number } | null }[];

// People on the selected holes, each read once however many holes name them.
function hintPeople(gaps: TreeGap[]): string[] {
  const people = new Set<string>();
  for (const g of gaps) {
    for (const id of [g.personId, g.spouseId]) if (id && id !== "UNKNOWN") people.add(id);
  }
  return [...people];
}

// Pending matches per person, six at a time. Each read gets what is left of the
// deadline as its own timeout and retry budget, so none outlives the response; a
// person not started by the time budget, or with under 2 s left, is not in the map.
async function readHints(
  people: string[],
  principal: Principal,
  started: number,
): Promise<Map<string, PersonHints>> {
  const hints = new Map<string, PersonHints>();
  await mapWithConcurrency(people, CONCURRENCY, async (id) => {
    const elapsed = Date.now() - started;
    const window = elapsed > TIME_BUDGET_MS ? null : readWindow(elapsed);
    if (!window) return;
    try {
      const res = await personRecordMatches(
        { id, status: ["pending"], minConfidence: 4, count: MAX_HINTS_PER_PERSON },
        principal,
        window,
      );
      hints.set(
        id,
        res.matches.map((m) => ({ ark: m.ark, events: hintEvents(m.title), years: hintYears(m.title) })),
      );
    } catch (err) {
      if (isFsBudgetExhausted(err)) throw err;
      // Unread: counted with the people skipped for time by scoreHints.
    }
  });
  return hints;
}

function hasFittingHint(g: TreeGap): boolean {
  return (g.pendingHints?.fitting ?? 0) > 0;
}

// A hole's count pools its person and, on a couple-level hole, the spouse, each
// match once. If any person on the hole is unread the count is null, never a
// partial number the agent would rank on. Returns how many people were unread.
function scoreHints(gaps: TreeGap[], people: string[], hints: Map<string, PersonHints>): number {
  for (const g of gaps) {
    const ids = [g.personId, g.spouseId].filter((id): id is string => !!id && id !== "UNKNOWN");
    const reads = ids.map((id) => hints.get(id));
    if (reads.length === 0 || reads.some((r) => !r)) continue;
    const seen = new Map<string, PersonHints[number]>();
    for (const r of reads) for (const h of r!) seen.set(h.ark, h);
    g.pendingHints = {
      fitting: [...seen.values()].filter((h) =>
        h.events.some(
          (e) => HINT_EVENTS[g.type].includes(e) && (e !== "census" || censusInWindow(g, h.years)),
        ),
      ).length,
      total: seen.size,
    };
  }
  return people.filter((id) => !hints.has(id)).length;
}

export async function treeGapsTool(
  input: TreeGapsInput,
  principal: Principal,
): Promise<TreeGapsResult> {
  const ancestorGenerations = intInRange(
    input.ancestorGenerations,
    "ancestorGenerations",
    1,
    MAX_ANCESTOR_GENERATIONS,
    DEFAULT_ANCESTOR_GENERATIONS,
  );
  const descendantGenerations = intInRange(
    input.descendantGenerations,
    "descendantGenerations",
    0,
    MAX_DESCENDANT_GENERATIONS,
    DEFAULT_DESCENDANT_GENERATIONS,
  );
  const maxHoles = intInRange(input.maxHoles, "maxHoles", 1, MAX_MAX_HOLES, DEFAULT_MAX_HOLES);

  const started = Date.now();
  const provided = typeof input.personId === "string" ? input.personId.trim() : "";
  const rootId = provided !== "" ? provided : await currentUserPersonId(principal);

  // A saved person's reads come back without facts, and every hole would be
  // false: refuse the id before anything else is sent, the catalog read included.
  if (provided !== "") {
    await refuseUserTreePerson(principal, "tree_gaps", rootId, Date.now() + windowNow(started).timeoutMs);
  }

  const catalogPromise = loadCatalog(principal);
  const model = emptyModel(ancestorGenerations);
  const notes: string[] = [];

  // Facts come back only for the selected tree's people, so the ancestry read
  // and every descendancy wave run with Family Tree selected, under one lock.
  // `started` is before the lock: a wait for it counts against DEADLINE_MS, and
  // the wait itself ends when too little would be left for a read.
  const scan = await withSessionTree(
    principal,
    FAMILY_TREE,
    async () => {
      const ancestry = await readJson(
        principal,
        `/tree/ancestry?person=${encodeURIComponent(rootId)}&generations=${ancestorGenerations}&personDetails=true`,
        `Person ${rootId}`,
        started,
      );
      addAncestry(model, ancestry?.persons ?? []);
      const rootPerson = model.people.get(model.ancestors.get(1) ?? rootId);
      if (!rootPerson) {
        throw new RoutineAnswer(`Person ${rootId} not found in the FamilySearch Family Tree.`);
      }

      // Waves, nearest the root first, so a stop early keeps the closest holes.
      const waves: { depth: number; ids: string[] }[] = [];
      if (descendantGenerations > 0) waves.push({ depth: 0, ids: [rootPerson.id] });
      // Every direct-line couple is read once, one level down: its household is the
      // children (the direct line's siblings) and the spouses. The father is the
      // anchor, or the mother when there is no father. Four-level reads from far
      // ancestors are heavy enough that FamilySearch answers 503, so none is made.
      const byDepth = new Map<number, string[]>();
      for (const [n, id] of model.ancestors) {
        if (n < 2 || (n % 2 === 1 && model.ancestors.has(n - 1))) continue;
        const d = Math.floor(Math.log2(n));
        byDepth.set(d, [...(byDepth.get(d) ?? []), id]);
      }
      for (const d of [...byDepth.keys()].sort((a, b) => a - b)) {
        waves.push({ depth: d, ids: byDepth.get(d)! });
      }

      let reads = 0;
      let failedReads = 0;
      let stopReason: TreeGapsResult["scanned"]["stopReason"] = null;
      const target = (): number =>
        detectGaps(model).filter((g) => g.type !== "no_death_date").length;

      for (const wave of waves) {
        if (stopReason) break;
        // The near tier (the root's descendants and every couple within 4
        // generations) always runs: its holes outrank anything a far couple adds,
        // and a pedigree edge alone can already hold maxHoles holes. Only the far
        // couples are skipped once maxHoles are in hand.
        if (wave.depth > NEAR_TIER_DEPTH && target() >= maxHoles) {
          stopReason = "maxHoles";
          break;
        }
        const levels = wave.depth === 0 ? descendantGenerations : 1;
        const room = MAX_DESCENDANCY_READS - reads;
        if (room <= 0) {
          stopReason = "readCap";
          break;
        }
        const ids = wave.ids.slice(0, room);
        if (ids.length < wave.ids.length) stopReason = "readCap";
        const bodies = await mapWithConcurrency(ids, CONCURRENCY, async (id) => {
          if (Date.now() - started > TIME_BUDGET_MS) return "timeout" as const;
          try {
            return await readJson(
              principal,
              `/tree/descendancy?person=${encodeURIComponent(id)}&generations=${levels}&personDetails=true`,
              `Person ${id}`,
              started,
            );
          } catch (e) {
            if (wave.depth === 0) throw e;
            failedReads += 1;
            return null;
          }
        });
        for (const body of bodies) {
          if (body === "timeout") {
            stopReason = "timeBudget";
            continue;
          }
          reads += 1;
          if (body) addDescendancy(model, body.persons ?? [], wave.depth, levels);
        }
      }
      return { rootPerson, reads, failedReads, stopReason };
    },
    { window: () => windowNow(started), waitUntil: started + DEADLINE_MS - MIN_READ_MS },
  );
  const { rootPerson, reads, failedReads, stopReason } = scan;

  const gaps = selectGaps(detectGaps(model), maxHoles);
  // Started now, not after the catalog wait: the people are known and the reads
  // do not need the catalog.
  const people = hintPeople(gaps);
  const hintReads = readHints(people, principal, started);

  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const catalog = await Promise.race([
    catalogPromise,
    new Promise<null>((r) => {
      waitTimer = setTimeout(() => r(null), catalogWaitMs(Date.now() - started));
    }),
  ]);
  clearTimeout(waitTimer);
  if (catalog) {
    score(gaps, catalog);
  } else {
    notes.push("Collection coverage was unavailable; `coverage` is null on every hole.");
  }
  const unreadHints = scoreHints(gaps, people, await hintReads);
  // A hole with a fitting pending hint comes first; the order within each group,
  // nearest the root first, is kept (Array.prototype.sort is stable).
  gaps.sort((a, b) => Number(hasFittingHint(b)) - Number(hasFittingHint(a)));
  if (unreadHints > 0) {
    notes.push(
      `Pending hints were not read for ${unreadHints} person${unreadHints === 1 ? "" : "s"} ` +
        "(a read failed, or time ran out); `pendingHints` is null on their holes.",
    );
  }
  if (failedReads > 0) {
    notes.push(
      `${failedReads} descendancy read${failedReads === 1 ? "" : "s"} failed and ` +
        "were skipped; holes in those lines may be missing.",
    );
  }
  if (stopReason === "readCap") {
    notes.push("The read cap was reached; holes further from the root may be missing.");
  } else if (stopReason === "timeBudget") {
    notes.push("The time budget was reached; holes further from the root may be missing.");
  }

  return {
    root: { name: rootPerson.name },
    gaps: withQuestions(gaps),
    scanned: {
      ancestorGenerations,
      descendantGenerations,
      persons: model.people.size,
      descendancyReads: reads,
      stoppedEarly: stopReason !== null,
      stopReason,
    },
    notes,
  };
}

export type { TreeGapsInput };
