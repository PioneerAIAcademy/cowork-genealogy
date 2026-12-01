// Which plan items are due for a search. One definition, read by `nextStep`
// (question-state.ts) and by the delegations project_context writes for it
// (search-delegations.ts), so the step the router is told to take and the
// spawns it is handed name the same items.

import { isToolLoggedRead } from "./tool-logged-read.js";

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** An item's own log entries, without the page reads the tool logged itself. */
function ownEntries(log: unknown, itemId: unknown): any[] {
  return arr(log).filter((e) => e?.plan_item_id === itemId && !isToolLoggedRead(e));
}

/** An `in_progress` item whose search has run: it owns a log entry, and the
 *  latest is not an `error` (an errored search is due again). search-records
 *  leaves an item `in_progress` after it searches, whatever it found, so such an
 *  item is waiting on extraction or disposal, not on its search. Handing it out
 *  again re-ran the same searches (thomas-hanrahan-marriage, 2026-11-30: three
 *  of four searched items handed out again were searched again). A
 *  `fs_hints` item is never counted: search-hints finishes it. */
export function isSearched(item: any, log: unknown): boolean {
  if (item?.status !== "in_progress" || item?.record_type === "fs_hints") return false;
  const own = ownEntries(log, item?.id);
  return own.length > 0 && own[own.length - 1]?.outcome !== "error";
}

/** Skip categories saying the source could not be evaluated at all
 *  (research-schema-spec.md, `skip_category`). */
const UNEVALUATED = new Set(["inaccessible", "no_coverage"]);

/** A fallback item runs only after its primary has run and found nothing, or
 *  could not be run: the primary is closed, or searched, and every entry it owns
 *  that is not an `error` is `negative`; or it was skipped as `inaccessible` or
 *  `no_coverage`, or completed with only `error` entries. A primary skipped for
 *  any other reason, with nothing searched, holds its fallback back. */
export function fallbackDue(item: any, items: any[], log: unknown): boolean {
  const primaryId = typeof item?.fallback_for === "string" && item.fallback_for.trim() !== "" ? item.fallback_for : null;
  if (!primaryId) return true;
  const primary = items.find((i) => i?.id === primaryId);
  if (primary?.status === "planned") return false;
  if (primary?.status === "in_progress" && !isSearched(primary, log)) return false;
  if (primary?.status === "skipped" && UNEVALUATED.has(primary?.skip_category)) return true;
  const entries = ownEntries(log, primaryId);
  const ran = entries.filter((e) => e?.outcome !== "error");
  if (primary?.status === "completed" && entries.length > 0 && ran.length === 0) return true;
  return ran.length > 0 && ran.every((e) => e?.outcome === "negative");
}

/** An open item still due for a search: `planned`, or `in_progress` and not yet
 *  searched, and not a fallback whose primary has not come back empty. `items`
 *  is the whole plan, so a fallback can find its primary. */
export function isSearchDue(item: any, items: any[], log: unknown): boolean {
  if (item?.status !== "planned" && item?.status !== "in_progress") return false;
  if (isSearched(item, log)) return false;
  return fallbackDue(item, items, log);
}
