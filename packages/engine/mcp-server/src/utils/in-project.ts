// in-project — whether a FamilySearch record is already a source in the project
// (issue #4815). `extraction_append` decides `already_extracted` with
// `citingSources`.

import { readStagedResults } from "./results-staging.js";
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
