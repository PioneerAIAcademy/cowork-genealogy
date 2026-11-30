// in-project — whether a FamilySearch record is already a source in the project
// (issue #4815). `record_search` and `record_read` mark a record a project source
// already cites with `inProject: "<src id>"`, so the agent reads the project's
// assertions instead of searching for, reading or extracting it again.
// `extraction_append` decides `already_extracted` with the same `citingSources`.
// `record_read` also widens by the household its own answer lists, which
// `extraction_append` has not read when it decides, so a read can mark a record
// `extraction_append` would read again; both name the same source.
//
// The mark is a fact about the project at the moment of the call. It is added
// after staging, on copies, and never reaches a `results/` sidecar, which records
// what FamilySearch returned and would go stale at the next extraction.

import { readProjectJson } from "./project-io.js";
import { personaGroups, readStagedResults } from "./results-staging.js";
import { arkToBareId } from "./ark.js";
import { detectRecordType } from "./record-extract.js";

/**
 * The ids of the existing sources that already cover any of `bareRecordIds`,
 * read off the assertions that cite them (§3.4.1). Source-reuse detection passes
 * one record's own id. `extraction_append`'s resend skip passes a wider set:
 * every persona ARK of a `record_read` sidecar that lists the requested id,
 * because a record extracted under one persona's ARK is the same record when
 * another persona's ARK asks for it.
 */
export function sourceIdsForRecordIds(research: any, bareRecordIds: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const a of Array.isArray(research?.assertions) ? research.assertions : []) {
    if (
      a &&
      typeof a.record_id === "string" &&
      typeof a.source_id === "string" &&
      bareRecordIds.has(arkToBareId(a.record_id))
    ) {
      out.add(a.source_id);
    }
  }
  return out;
}

/**
 * The project sources that cite `recordId` under any of its household's persona
 * ARKs. `groups` is `personaGroups(projectPath, research)`: a census household is
 * one record with one ARK per person, so a search for the son must find the
 * source extracted under the father's ARK. Matches assertions' `record_id`,
 * never `citation_detail.where_within`, which holds a film or page locator
 * whenever the source has one.
 */
export function projectSourcesForRecord(
  research: any,
  groups: ReadonlyMap<string, ReadonlySet<string>>,
  recordId: string,
): Set<string> {
  const bare = arkToBareId(recordId);
  return sourceIdsForRecordIds(research, groups.get(bare) ?? new Set([bare]));
}

/**
 * The log entry this record already has, which extraction cites instead of
 * logging a second one. Two kinds, the first found wins:
 *
 * - `hint`: the entry an accepted FamilySearch hint left. That is the LATEST
 *   `person_record_matches` verdict naming the record's ark, when it is
 *   positive and no assertion cites it yet; a later negative verdict rejects
 *   the hint. `search-hints` logs it with no sidecar, because the hint stages
 *   nothing, so the record is still read live and only the entry is reused.
 *   Without that the hint's own entry stays unreferenced and the router sends
 *   the record back to extraction on every pass.
 * - `read`: the latest uncited `record_read` of this record whose sidecar still
 *   holds it. The read is reused rather than repeated. A census row is reused
 *   only when it carries `indexFields`, the per-persona index data an older
 *   read did not stage. Any doubt about the sidecar falls back to a live read.
 */
export async function reusableLogEntry(
  projectPath: string,
  research: any,
  bareId: string,
  citedLogIds: ReadonlySet<unknown>,
): Promise<{ logId: string; resultsRef: string | null; kind: "hint" | "read" } | undefined> {
  const log: any[] = Array.isArray(research.log) ? research.log : [];
  const verdicts = log.filter(
    (e) =>
      e?.tool === "person_record_matches" &&
      typeof e?.query?.recordId === "string" &&
      arkToBareId(e.query.recordId) === bareId,
  );
  const latest = verdicts[verdicts.length - 1];
  if (latest?.outcome === "positive" && !citedLogIds.has(latest.id) && typeof latest.id === "string") {
    return { logId: latest.id, resultsRef: null, kind: "hint" };
  }
  const reads = log.filter(
    (e) =>
      e?.tool === "record_read" &&
      typeof e?.id === "string" &&
      typeof e?.results_ref === "string" &&
      typeof e?.query?.recordId === "string" &&
      arkToBareId(e.query.recordId) === bareId &&
      !citedLogIds.has(e.id),
  );
  for (const e of reads.reverse()) {
    try {
      const rows = await readStagedResults(projectPath, e.results_ref);
      const row: any = rows.find((r: any) => typeof r?.recordId === "string" && arkToBareId(r.recordId) === bareId);
      if (!row?.gedcomx) continue;
      if (detectRecordType(row.gedcomx) === "census" && !row.indexFields) continue;
      return { logId: e.id, resultsRef: e.results_ref, kind: "read" };
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * The sources that already cover the record `bare`, as `extraction_append`
 * decides `already_extracted`: the sources citing any id in `widened` (`bare`
 * and the other persona ARKs of its record), except that a record matched only
 * through another persona's ARK and owning an uncited pending entry (an
 * accepted hint, or an earlier read) counts as covered by none. Skipping it
 * would leave that entry uncited, and the router sends the record back on every
 * pass. `citedLogIds` is every assertion's `log_entry_id`.
 */
export async function citingSources(
  projectPath: string,
  research: any,
  bare: string,
  widened: ReadonlySet<string>,
  citedLogIds: ReadonlySet<unknown>,
): Promise<Set<string>> {
  const existing = sourceIdsForRecordIds(research, widened);
  if (existing.size > 0 && sourceIdsForRecordIds(research, new Set([bare])).size === 0) {
    if (await reusableLogEntry(projectPath, research, bare, citedLogIds)) return new Set();
  }
  return existing;
}

/** A record id (and, optionally, other persona ARKs of the same record) -> the
 *  project source already covering it, or undefined. */
export type ProjectSourceLookup = (recordId: string, sameRecord?: readonly string[]) => Promise<string | undefined>;

const NO_LOOKUP: ProjectSourceLookup = async () => undefined;

/**
 * How long the lookup waits for `personaGroups`, which reads every logged
 * `record_read` sidecar, before it gives up on that widening. The mark is
 * advice on a search or read that has already answered, so it must not hold the
 * call up: past the budget, a record still matches on its own id and on the
 * household the caller passes, and only matches through a logged sidecar are
 * missed. Measured 2026-11-30 over the 261 committed e2e projects: logged
 * `record_read` sidecars median 0, p90 5, max 28.
 */
export const PERSONA_GROUPS_BUDGET_MS = 3000;

async function personaGroupsWithin(
  projectPath: string,
  research: any,
  budgetMs: number,
): Promise<Map<string, Set<string>>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<Map<string, Set<string>>>((resolve) => {
    timer = setTimeout(() => resolve(new Map()), budgetMs);
  });
  const read = personaGroups(projectPath, research).catch(() => new Map<string, Set<string>>());
  try {
    return await Promise.race([read, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads research.json and the persona groups ONCE and returns a lookup for any
 * number of records. Best-effort, like staging: no project, no research.json, no
 * assertion with a `record_id`, or any read failure gives a lookup that marks
 * nothing, and never throws. The pick among several sources is the first, as
 * `extraction_append` reports it. `sameRecord` widens by persona ARKs the caller
 * already knows share the record (a `record_read` answer's household). The
 * persona groups are read within `groupsBudgetMs` (`PERSONA_GROUPS_BUDGET_MS`).
 */
export async function projectSourceLookup(
  projectPath: unknown,
  groupsBudgetMs: number = PERSONA_GROUPS_BUDGET_MS,
): Promise<ProjectSourceLookup> {
  if (typeof projectPath !== "string" || projectPath.trim() === "") return NO_LOOKUP;
  try {
    const research = await readProjectJson(projectPath, "research.json");
    const assertions: any[] = Array.isArray(research?.assertions) ? research.assertions : [];
    if (!assertions.some((a) => typeof a?.record_id === "string" && typeof a?.source_id === "string")) {
      return NO_LOOKUP;
    }
    const groups = await personaGroupsWithin(projectPath, research, groupsBudgetMs);
    const citedLogIds = new Set(assertions.map((a) => a?.log_entry_id));
    return async (recordId, sameRecord = []) => {
      if (typeof recordId !== "string" || recordId.trim() === "") return undefined;
      const bare = arkToBareId(recordId);
      const widened = new Set<string>();
      for (const id of [bare, ...sameRecord.filter((x) => typeof x === "string").map(arkToBareId)]) {
        for (const x of groups.get(id) ?? [id]) widened.add(x);
      }
      try {
        const [first] = await citingSources(projectPath, research, bare, widened, citedLogIds);
        return first;
      } catch {
        return undefined;
      }
    };
  } catch {
    return NO_LOOKUP;
  }
}

/**
 * `answer` with every row of `results` the project already cites carrying
 * `inProject: "<src id>"`. Rows and the answer are copied, never mutated, and a
 * row that matches nothing carries no key. An empty `results` reads nothing.
 * Called by `record_search` after staging and by the eval harness on a canned
 * answer, so both mark the same rows.
 */
export async function markSearchResultsInProject<A extends { results?: unknown }>(
  projectPath: unknown,
  answer: A,
): Promise<A> {
  if (!Array.isArray(answer?.results) || answer.results.length === 0) return answer;
  const lookup = await projectSourceLookup(projectPath);
  let marked = false;
  const results = await Promise.all(
    answer.results.map(async (row: any) => {
      const src = row && typeof row === "object" ? await lookup(row.recordId) : undefined;
      if (!src) return row;
      marked = true;
      return { ...row, inProject: src };
    }),
  );
  return marked ? { ...answer, results } : answer;
}

/**
 * `answer` with `inProject: "<src id>"` when the project already cites
 * `recordId` (the caller's own id), widened by the household persona ARKs the
 * answer itself lists. Copied, never mutated; no key on a miss.
 * Called by `record_read`'s MCP entry after staging and BEFORE compaction, which
 * cuts personas past the first 100, and by the eval harness on a canned answer.
 */
export async function markRecordReadInProject<A extends object>(
  projectPath: unknown,
  answer: A,
  recordId: unknown,
): Promise<A> {
  if (!answer || typeof answer !== "object" || typeof recordId !== "string") return answer;
  const persons: unknown[] = Array.isArray((answer as any).persons) ? (answer as any).persons : [];
  const household = persons.map((p: any) => p?.ark).filter((a): a is string => typeof a === "string");
  const src = await (await projectSourceLookup(projectPath))(recordId, household);
  return src ? { ...answer, inProject: src } : answer;
}
