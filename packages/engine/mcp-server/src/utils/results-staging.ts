// results-staging — the host-side payload transport for search-result sidecars
// (Option B). A search tool stages its verbatim response to results/.staging/
// and returns a small handle; research_log_append later finalizes that staged
// file into results/<log_id>.json. The big payload travels search-tool → store →
// log-append and never round-trips through the model.
//
// Specs: search-result-staging-spec.md (producer + finalize), research-log-
// editor-spec.md §5–§6 (consumer).
//
// All I/O goes through the active ProjectStore; this module owns the staging
// protocol (envelope shape, the pairing rule, the TTL) and the error wording.

import { join, resolve, dirname } from "path";
import { randomUUID } from "node:crypto";
import { getProjectStore } from "../store/project-store.js";
import { isInsideProject, assertInsideProject, projectRelativeRef, readProjectJson } from "./project-io.js";
import { arkToBareId } from "./ark.js";
import { RoutineAnswer } from "../tool-result.js";

/** The mandatory staging subdirectory. Invisible to the validator orphan check
 *  (which scans results/ non-recursively for top-level *.json). */
export const STAGING_SUBDIR = "results/.staging";

/** Un-finalized staging files older than this are pruned opportunistically. */
const STAGING_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The SEARCH-shaped staging producers: their payload is a page of results with
 * an upstream total, so the nil-search note, the unlogged-search note and
 * `research_log_append`'s retained-none warning apply to them and to nothing
 * else, and the eval mock stages their canned fixtures. Mirrored byte-for-byte as
 * `STAGING_SEARCH_TOOLS` in `eval/harness/harness/mock_mcp.py` and pinned by
 * `test_mock_mcp.py::test_staging_tool_sets_agree_across_the_two_copies`.
 */
export const STAGING_SEARCH_TOOLS = new Set([
  "record_search",
  "fulltext_search",
]);

/**
 * Every tool that stages: the search producers above plus the three acquisition
 * producers. A transcription, a record fetched by ARK and a tree person read are
 * retained as a ONE-element `results[]` envelope, so finalize needs no second
 * shape. The acquisition producers carry none of the search notes:
 * `extraction_append` logs each read it makes with that read's own staged ref,
 * and an upload as `user_provided`, and a `person_read` file is never logged:
 * `project_create` reads the person itself (`personId`, issue #3384), and a
 * staged read is evidence only — what a hand-entered fact or relationship is
 * checked against before it is cited to the FamilySearch Family Tree — so there
 * is nothing to nag about. An unfinalized acquisition file is simply TTL-pruned.
 */
export const STAGING_CAPABLE_TOOLS = new Set([
  ...STAGING_SEARCH_TOOLS,
  "image_transcribe",
  "record_read",
  "person_read",
]);

/**
 * The subset of STAGING_CAPABLE_TOOLS whose sidecar results carry a GedcomX
 * persona document, so `research_append`'s D2 / the validator's D5 can resolve
 * or auto-fill `record_persona_id`. A whitelist, not a blacklist: the next
 * staging producer added is treated as persona-less until it is listed here,
 * which fails safe rather than silently matching nothing on a `recordId` field
 * it does not carry (#2038). `record_search` and `record_read` results key on
 * `recordId`; the persona-less producer `fulltext_search` keys on `id`, as do
 * legacy `external_links_search` sidecars from before #2995. Mirrors
 * `personaReachable` in research-append.ts and `_persona_reachable` in the
 * person-evidence eval validator.
 *
 * `record_read` was MISSING here until issue #2937, and both mirrors already
 * counted it — `personaReachable` returns true on `logEntry.tool ===
 * "record_read"`, and the validator's `_persona_reachable` says the same, each
 * because the tool returns a `SimplifiedGedcomX` with a persons array. This set
 * was the only one of the three that disagreed, so adding it is a CORRECTION,
 * not a widening. The omission failed precisely and silently: `record_read`
 * stages `{ recordId, gedcomx }` (record-read.ts), but a non-persona-bearing
 * producer is matched on `r.id`, which that envelope does not carry — so every
 * `record_read` sidecar matched nothing, and any `record_persona_id` on an
 * assertion drawn from one was refused outright.
 */
export const PERSONA_BEARING_PRODUCERS = new Set(["record_search", "record_read"]);

/**
 * An accepted FamilySearch hint's log entry: the positive `person_record_matches`
 * verdict `search-hints` logs. It stages nothing, so the record behind it is read
 * by `extraction_append`, whose staged read verifies the persona ids written under
 * this entry (research_append D2) and the validator accepts them (D5).
 */
export function isAcceptedHint(logEntry: any): boolean {
  return logEntry?.tool === "person_record_matches" && logEntry?.outcome === "positive";
}

export interface StagedHandle {
  resultsRef: string;
  returnedCount: number;
}

/** The persisted staging envelope (snake_case — it is persisted project state). */
export interface StagingEnvelope {
  tool: string;
  retrieved: string;
  returned_count: number;
  payload: { results?: unknown[] };
}

/**
 * Stage a search tool's verbatim `response` to results/.staging/<uuid>.json and
 * return the handle. Returns `null` for a nil search (no results) — nothing is
 * retained. Throws on an I/O failure; the caller treats that as non-fatal
 * (results still returned, `staged: null` + a stagingError note).
 */
export async function stageSearchResults<TResponse extends { results?: unknown[] }>(args: {
  projectPath: string;
  tool: string;
  // Generic, not a closed `{ results?: unknown[] }`. This function persists the
  // response verbatim (`payload: response` below) and reads only `results`, for
  // a count — the spec says it "persists exactly what it is handed and knows
  // nothing about any caller's field names" (search-result-staging-spec.md § 1).
  // A closed type contradicted that: an object literal carrying the
  // `query`/`totalMatches` keys every real caller sends failed excess-property
  // checking. Named interfaces slipped through (they are exempt from that
  // check), which is why only tests tripped it — and nothing typechecked tests.
  //
  // Two rejected alternatives: `Record<string, unknown>` demands an index
  // signature that interfaces like `FulltextSearchResponse` lack; a bare
  // `object` compiles but hides `results` from callers that legitimately read
  // the staged argument back (three external-links-search tests do).
  response: TResponse;
}): Promise<StagedHandle | null> {
  const { projectPath, tool, response } = args;
  const results = Array.isArray(response.results) ? response.results : [];
  if (results.length === 0) return null; // nil search retains nothing

  const store = getProjectStore();

  // A missing or non-directory projectPath is a staging failure (§8) — never
  // silently scaffold a bogus directory tree under a typo'd path. Throwing here
  // surfaces to the producer as `staged: null` + a stagingError note.
  const state = await store.projectDirState(projectPath);
  if (state === "missing") {
    throw new Error(`projectPath '${projectPath}' does not exist`);
  }
  if (state === "not_directory") {
    throw new Error(`projectPath '${projectPath}' is not a directory`);
  }

  // Opportunistic prune of stale staging files (best-effort; runs before the
  // fresh write so it never deletes the file we are about to create).
  await pruneStale(projectPath);

  const filename = `${randomUUID()}.json`;
  const envelope: StagingEnvelope = {
    tool,
    retrieved: new Date().toISOString(),
    returned_count: results.length,
    payload: response,
  };
  const resultsRef = `${STAGING_SUBDIR}/${filename}`;
  await store.writeJson(projectPath, resultsRef, envelope);

  return {
    resultsRef,
    returnedCount: results.length,
  };
}

/**
 * Check a staged ref without writing anything: guard the ref, read the staged
 * envelope, verify its tool matches the log entry, and recompute returned_count
 * from the payload (authoritative). `research_log_append` runs this for every
 * op before it applies any, so a bad ref in op[1] is refused before op[0] does
 * any work; `finalizeStagedResults` runs it again under the same lock.
 *
 * @throws on a traversal/outside-staging ref, a missing or invalid staged file,
 *   a tool mismatch, or a payload with no results[].
 */
export async function checkStagedResults(args: {
  projectPath: string;
  stagedResultsRef: string;
  expectedTool: string;
}): Promise<{ envelope: StagingEnvelope; returnedCount: number }> {
  const { projectPath, stagedResultsRef, expectedTool } = args;
  const store = getProjectStore();
  if (stagedResultsRef.includes("#")) throw new Error(hitSelectorRefusal(stagedResultsRef));

  // 1. Path-traversal guard, then require the ref to live under results/.staging/.
  const abs = assertInsideProject(projectPath, stagedResultsRef);
  const stagingDir = join(projectPath, STAGING_SUBDIR);
  if (!isInsideProject(stagingDir, abs)) {
    throw new Error(
      `stagedResultsRef '${stagedResultsRef}' is not inside ${STAGING_SUBDIR}/`,
    );
  }
  const ref = projectRelativeRef(projectPath, stagedResultsRef);

  // 2. Read the staged envelope. A missing file is the common case (the ref was
  //    already logged, pruned, or never staged) and gets a message saying which
  //    move fixes it; an unparseable one is a different fault.
  let envelope: StagingEnvelope;
  let text: string;
  try {
    text = await store.readText(projectPath, ref);
  } catch (e) {
    // Only an absent file gets the "logged once" advice; a store fault reading a
    // file that is there must not tell the agent to re-run a search it already has.
    if (await store.exists(projectPath, ref)) {
      throw new Error(
        `stagedResultsRef '${stagedResultsRef}' could not be read: ` +
          (e instanceof Error ? e.message : String(e)),
      );
    }
    throw new Error(
      `stagedResultsRef '${stagedResultsRef}' is not in ${STAGING_SUBDIR}/ — each staged ref can ` +
        `be logged once, so it was either already finalized by an earlier successful ` +
        `research_log_append, pruned after 24h, or never staged. If this search already has a ` +
        `log entry, do not log it again; if it has none, re-run the search, or image_transcribe ` +
        `for a page, to re-stage it.`,
    );
  }
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new Error(`stagedResultsRef '${stagedResultsRef}' is invalid JSON`);
  }

  // 3. Verify the staged tool matches the log entry's tool.
  if (envelope.tool !== expectedTool) {
    throw new Error(
      `staged file tool '${envelope.tool}' does not match log entry tool '${expectedTool}'`,
    );
  }

  // 4. Recompute returned_count from the payload (never trust the staged count).
  const payload = envelope.payload;
  if (!payload || !Array.isArray(payload.results)) {
    throw new Error("staged payload has no 'results' array");
  }
  return { envelope, returnedCount: payload.results.length };
}

/**
 * Finalize a staged file into the real sidecar results/<logId>.json: check the
 * ref (`checkStagedResults`), then write the sidecar. A host-side byte move — the
 * model never serializes the payload.
 *
 * It does NOT remove the staged file. The caller removes it with
 * `consumeStagedResults` only after its research.json commit succeeds, so a call
 * that is refused after finalizing (a later op in a batch, the query-required
 * check, the final validation) leaves the staged file for a corrected re-send.
 *
 * @throws as `checkStagedResults` does (all surfaced as log-append input errors
 *   that write nothing).
 */
export async function finalizeStagedResults(args: {
  projectPath: string;
  stagedResultsRef: string;
  logId: string;
  expectedTool: string;
}): Promise<{
  resultsRef: string;
  returnedCount: number;
  /** The producing tool's own echo of its query, when the staged payload
   *  carries one (`record_search` sets it via `echoQuery`). Lets
   *  `research_log_append` fill `query` host-side so the model never
   *  re-serializes an ARK-dense object it can only get wrong. Undefined when
   *  the payload has no `query`. */
  payloadQuery?: Record<string, unknown>;
}> {
  const { projectPath, stagedResultsRef, logId, expectedTool } = args;
  const { envelope, returnedCount } = await checkStagedResults({
    projectPath,
    stagedResultsRef,
    expectedTool,
  });
  const payload = envelope.payload;

  // 5. Write the real sidecar.
  const resultsRef = `results/${logId}.json`;
  const sidecar = {
    log_id: logId,
    tool: envelope.tool,
    retrieved: envelope.retrieved,
    returned_count: returnedCount,
    payload,
  };
  await getProjectStore().writeJson(projectPath, resultsRef, sidecar);

  // The producer's echoed query, if it recorded one. Guarded on a plain object
  // so a malformed payload degrades to "no default" rather than persisting a
  // string or array into a field the schema types as an object.
  const payloadQuery = stripQueryPlumbing((payload as { query?: unknown }).query);

  return { resultsRef, returnedCount, payloadQuery };
}

/**
 * The log entry a staged ref was already finalized into, found through the
 * `staged_ref` the entry records, or undefined. A scan of the research.json the
 * caller already holds, with no sidecar reads: on a hosted store each sidecar is
 * an object fetch of a full payload, and the missing-ref path (expired refs
 * included) would pay one per logged search. Consulted only when the staged file
 * is gone, since a live staged file has not been logged. An entry written before
 * `staged_ref` existed never matches, so its re-log keeps the refusal.
 */
export async function findLoggedStagedRef(
  projectPath: string,
  stagedResultsRef: string,
  log: readonly { id?: unknown; results_ref?: unknown; staged_ref?: unknown }[],
): Promise<{ logId: string; resultsRef: string | null } | undefined> {
  let ref: string;
  try {
    ref = projectRelativeRef(projectPath, stagedResultsRef);
    if (await getProjectStore().exists(projectPath, ref)) return undefined;
  } catch {
    return undefined;
  }
  const entry = log.find((e) => e?.staged_ref === ref && typeof e.id === "string");
  if (!entry) return undefined;
  return { logId: entry.id as string, resultsRef: typeof entry.results_ref === "string" ? entry.results_ref : null };
}

/** Where a staged ref stands. `ref` is the canonical name, after near-copy correction. */
export type StagedRefLocation =
  | { state: "live"; ref: string }
  | { state: "logged"; ref: string; logId: string; tool: string | null; resultsRef: string }
  | { state: "gone"; ref: string };

/**
 * Whether a staged ref's file is live, was consumed into a log entry, or is gone.
 * A held ref outlives its file: once logged the file is removed, and only the
 * entry's `staged_ref` still leads to the page.
 *
 * Reads research.json itself, and only once the file is missing. A commit lands
 * before its staged file is consumed, so a log read after seeing the file gone
 * cannot miss an entry a concurrent call just wrote, as a caller's earlier read
 * could. Never throws: a caller sorts several refs in one loop, so an unreadable
 * research.json answers `gone` for this ref rather than ending the call.
 */
export async function locateStagedRef(projectPath: string, rawRef: string): Promise<StagedRefLocation> {
  const { ref } = await resolveStagedRef(projectPath, rawRef);
  if (await getProjectStore().exists(projectPath, ref).catch(() => false)) return { state: "live", ref };
  let log: unknown;
  try {
    log = (await readProjectJson(projectPath, "research.json"))?.log;
  } catch {
    return { state: "gone", ref };
  }
  if (!Array.isArray(log)) return { state: "gone", ref };
  const found = await findLoggedStagedRef(projectPath, ref, log);
  if (!found?.resultsRef) return { state: "gone", ref };
  const tool = log.find((e) => e?.id === found.logId)?.tool;
  return {
    state: "logged",
    ref,
    logId: found.logId,
    tool: typeof tool === "string" ? tool : null,
    resultsRef: found.resultsRef,
  };
}

/**
 * Remove staged files a committed research_log_append finalized. Called only
 * after the research.json write succeeds. Best-effort by the store's own
 * contract (an absent ref or a lost race is not an error), and deliberately NOT
 * wrapped in a try/catch: on the Postgres backend the whole call is one
 * transaction still open here, and a swallowed query error would abort it, so
 * the call would report success while its research.json write rolls back.
 */
export async function consumeStagedResults(
  projectPath: string,
  stagedResultsRefs: readonly string[],
): Promise<void> {
  const store = getProjectStore();
  for (const ref of stagedResultsRefs) {
    await store.remove(projectPath, projectRelativeRef(projectPath, ref));
  }
}

/**
 * The producer's echoed query with host plumbing removed, or undefined when the
 * value is not a plain object (a malformed payload degrades to "no query"
 * rather than persisting a string or array into an object-typed field).
 *
 * `echoQuery` copies EVERY defined input, which includes plumbing a log entry
 * must not carry: `projectPath` is an absolute host path (it landed in 11 of 24
 * entries of a real run before this filter) and `subjectId` is a tree id, not a
 * search parameter. `research.json` moves between machines, so a
 * `/private/var/folders/...` in it is meaningless anywhere else. Used for the
 * `query` default and as the ground truth `research_log_append` checks an
 * explicit `query` against; the caller's explicit `query` is never rewritten.
 */
export function stripQueryPlumbing(raw: unknown): Record<string, unknown> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  // `planItemId` and `note` are record_search's nil-log inputs (issue #4527),
  // not filters: they address and annotate the log entry the tool writes.
  const { projectPath: _p, subjectId: _s, planItemId: _pli, note: _n, ...rest } = raw as Record<string, unknown>;
  return rest;
}

/**
 * Read a staged handle's producing tool, its plumbing-stripped echoed query, its
 * row count and the producer's `totalMatches` (undefined when absent or not a
 * non-negative integer), without consuming it. Only a handle under `results/.staging/` is read, by the
 * same resolved-path test `finalizeStagedResults` applies; anything else, a
 * missing file or invalid JSON returns undefined, because a bad ref is
 * finalize's error to report.
 */
export async function readStagedEnvelopeQuery(
  projectPath: string,
  stagedResultsRef: string,
): Promise<
  | {
      tool: string;
      query: Record<string, unknown> | undefined;
      returnedCount: number;
      totalMatches: number | undefined;
    }
  | undefined
> {
  try {
    const abs = assertInsideProject(projectPath, stagedResultsRef);
    if (!isInsideProject(join(projectPath, STAGING_SUBDIR), abs)) return undefined;
    const envelope = JSON.parse(
      await getProjectStore().readText(projectPath, projectRelativeRef(projectPath, stagedResultsRef)),
    );
    if (typeof envelope?.tool !== "string") return undefined;
    const results = envelope.payload?.results;
    const total = envelope.payload?.totalMatches;
    // `returned` is the rows the agent was shown. It equals `results.length`
    // except under a record_search place expansion with a named subject, which
    // stages the whole merged pool for ranking and shows one page (issue #4067).
    const shown = envelope.payload?.returned;
    return {
      tool: envelope.tool,
      query: stripQueryPlumbing(envelope.payload?.query),
      returnedCount: Number.isInteger(shown) && shown >= 0
        ? shown
        : Array.isArray(results) ? results.length : 0,
      totalMatches: Number.isInteger(total) && total >= 0 ? total : undefined,
    };
  } catch {
    return undefined;
  }
}

/**
 * Emitted when this project holds staged search responses with no `research.json`
 * log entry behind them (issue #2056). `{n}` is substituted host-side.
 *
 * Mirrored byte-for-byte in `eval/harness/harness/mock_mcp.py` — grep
 * UNLOGGED_SEARCHES_NOTE to find both copies when editing either.
 */
export const UNLOGGED_SEARCHES_NOTE =
  "{n} earlier staged search(es) have no log entry: {refs}. Log each now: " +
  "`research_log_append` with that ref as `stagedResultsRef`. An unlogged staged " +
  "search is deleted 24h after it ran.";

/** How many refs the note names before it summarises the remainder. */
const UNLOGGED_REFS_SHOWN = 5;

/**
 * Render the `{refs}` slot. Mirrored in `mock_mcp.py` — a trivial join, unlike the
 * pairing rule, which the harness calls out of the compiled build rather than
 * restating.
 */
export function formatUnloggedRefs(refs: string[]): string {
  const shown = refs.slice(0, UNLOGGED_REFS_SHOWN).join(", ");
  const rest = refs.length - UNLOGGED_REFS_SHOWN;
  return rest > 0 ? `${shown}, and ${rest} more` : shown;
}

/**
 * Emitted on a nil `fulltext_search` against an `imageGroupNumber` FamilySearch
 * reports as not full-text searchable. The zero was guaranteed before the query
 * ran, so it says nothing about the person (issue #1988).
 */
export const NOT_FULLTEXT_SEARCHABLE_NOTE =
  "This image group is not full-text searchable, so this nil was guaranteed " +
  "before the query ran: it is a fact about the volume, not about the person. " +
  "Do not record it as a negative finding. Browse the images instead — " +
  "image_search / image_read — or search a different group.";

/**
 * Emitted on a `projectPath`-carrying search that returned nothing. A nil search
 * stages no file, so the note above can never see it — this is the only signal for
 * the case a reasonably exhaustive search is most obliged to record.
 *
 * The wording is load-bearing and was corrected in review. `negative` records what
 * the search RETURNED, never that the record is absent: `search-records/SKILL.md`
 * says so at `:223`, `:72` and `:593`, and this note reaches an agent that by
 * construction has not read any of them. The nils behind the motivating case were
 * an index-coverage gap (`:593`), which is exactly the reading the earlier "a nil
 * result is evidence" phrasing invited.
 *
 * Mirrored byte-for-byte in `eval/harness/harness/mock_mcp.py` — grep
 * NIL_SEARCH_NEEDS_LOG_NOTE to find both copies when editing either.
 */
export const NIL_SEARCH_NEEDS_LOG_NOTE =
  "Nothing returned, and nothing staged. A nil search is a finding and must be " +
  "recorded: log it with `research_log_append`, `outcome: \"negative\"` — which " +
  "records what the search returned, not that the record is absent — the exact " +
  "parameters used, and no `stagedResultsRef`.";

/**
 * How many staged search responses in this project have no log entry behind them
 * (issue #2056). Advisory only — the callers surface it as a model-facing note and
 * refuse nothing.
 *
 * **A leftover staged file is a candidate, not proof.** `research_log_append` only
 * WARNS when a staging-capable tool logs `results_available > 0` with no
 * `stagedResultsRef` (research-log-append.ts), so `finalizeStagedResults` never runs
 * for that entry and its staged file survives the full TTL though the search was
 * logged. Measured over the committed corpus, that is ~10% of non-nil staging-capable
 * entries — high enough that a raw file count is a nag, not a signal.
 *
 * So each staged file consumes at most one *unattached* log entry of the same tool
 * whose `performed` is at or after the file's `retrieved`; only unpaired files count.
 * Count subtraction is wrong here and was the first design: the unattached population
 * also contains searches that ran with no `projectPath` at all, which stage nothing,
 * so subtracting the whole set silently zeroes a real backlog.
 *
 * **Returns the unpaired handles, not a count.** The backlog exists precisely
 * because the session lost track of its refs, so a note that says "pass the
 * `staged.resultsRef` that search returned" asks for something the agent no longer
 * has. Its cheapest escape then is to log WITHOUT the ref and hand-transcribe
 * `query` — a 20%-failure-rate transcription (`research-log-append.ts`), and an
 * entry of exactly the shape the pairing below tolerates, so the count would drop
 * to zero while the raw response was lost for good. Handing back the refs makes the
 * obligation satisfiable from the store, and `research_log_append` then fills
 * `query` from the staged payload verbatim.
 *
 * **Scoped to the caller's tool.** Only files `tool` staged are listed, so a
 * search-records agent is never told to log a search a parallel
 * search-full-text agent made, and the reverse.
 *
 * Never throws, and returns an empty array on any failure — a missing project,
 * unreadable research.json, corrupt envelope. This runs inside a successful search;
 * a project-state read that cannot complete must not turn that search into an error
 * (same reasoning as record-search.ts's silent tree read).
 */
export interface UnloggedStagedSearch {
  /** Project-relative ref, ready to pass back as `stagedResultsRef`. */
  ref: string;
  tool: string;
  /** ISO timestamp from the staged envelope. */
  retrieved: string;
}

export async function unloggedStagedSearches(
  projectPath: string,
  tool: string,
): Promise<UnloggedStagedSearch[]> {
  // An explicit `projectPath: null` reaches here: all three callers gate on
  // `!== undefined`, and `join(null, …)` is a raw TypeError, which would turn an
  // already-successful search into a failure — the one thing the docstring above
  // promises cannot happen. Guarded here rather than at the three call sites so a
  // fourth caller inherits it. `""` is folded in for the same reason
  // `stageSearchResults` treats a bogus path as a staging failure rather than
  // scaffolding one.
  if (typeof projectPath !== "string" || projectPath === "") return [];

  const store = getProjectStore();

  // The TTL cutoff is `pruneStale`'s, but do NOT read it as "about to be deleted":
  // `pruneStale` is called from one place — inside `stageSearchResults`, AFTER its
  // nil early-return — so a stale file survives any number of nil searches and is
  // swept only by the next search that actually stages. The cutoff is here because
  // a file past the TTL is past the window in which finalizing it is guaranteed to
  // work, not because deletion is imminent.
  const names = await freshStagingEntries(projectPath);
  if (names.length === 0) return []; // no staging dir yet — nothing staged, nothing owed

  const staged: { ref: string; tool: string; retrieved: number; iso: string }[] = [];
  for (const entry of names) {
    const ref = entry.ref;
    try {
      const envelope = JSON.parse(await store.readText(projectPath, ref)) as StagingEnvelope;
      // Only a search producer's file can be owed a log entry. An acquisition read
      // is logged with its own ref by what uses it (`extraction_append` for the
      // reads it extracts); no caller logs a `person_read` file; and a legacy
      // `external_links_search` file (that tool stopped staging in #2995) can no
      // longer pair. A nag on any of these four would be wrong.
      if (typeof envelope.tool === "string" && !STAGING_SEARCH_TOOLS.has(envelope.tool)) continue;
      if (envelope.tool !== tool) continue;
      const parsed = Date.parse(envelope.retrieved);
      const fallback = Number.isNaN(parsed);
      staged.push({
        ref,
        tool,
        // mtime is the fallback for an envelope whose `retrieved` is missing or
        // unparseable: it is the same clock, one write later.
        retrieved: fallback ? entry.mtimeMs : parsed,
        iso: fallback ? new Date(entry.mtimeMs).toISOString() : envelope.retrieved,
      });
    } catch {
      continue; // unreadable or corrupt: not counted, never fatal
    }
  }
  if (staged.length === 0) return [];

  let research: unknown;
  try {
    research = await readProjectJson(projectPath, "research.json");
  } catch {
    return [];
  }
  const log = (research as { log?: unknown })?.log;
  const unattached = (Array.isArray(log) ? log : [])
    .filter(
      (e): e is { tool: string; performed: string } =>
        !!e &&
        typeof e === "object" &&
        STAGING_CAPABLE_TOOLS.has((e as { tool?: unknown }).tool as string) &&
        typeof (e as { results_available?: unknown }).results_available === "number" &&
        ((e as { results_available: number }).results_available as number) > 0 &&
        !(e as { results_ref?: unknown }).results_ref,
    )
    .map((e) => ({ tool: e.tool, performed: Date.parse(e.performed) }))
    .filter((e) => !Number.isNaN(e.performed))
    .sort((a, b) => a.performed - b.performed);

  // Oldest file first against oldest eligible entry, so one late entry cannot
  // absorb the pairing an earlier file had a better claim to.
  staged.sort((a, b) => a.retrieved - b.retrieved);
  const consumed = new Array<boolean>(unattached.length).fill(false);
  const unpaired: UnloggedStagedSearch[] = [];
  for (const file of staged) {
    const i = unattached.findIndex(
      (e, idx) => !consumed[idx] && e.tool === file.tool && e.performed >= file.retrieved,
    );
    if (i === -1) unpaired.push({ ref: file.ref, tool: file.tool, retrieved: file.iso });
    else consumed[i] = true;
  }
  return unpaired;
}

/** One staged file of a tool, as `listStagedEnvelopes` returns it. */
export interface StagedEnvelopeEntry {
  /** Project-relative ref, `results/.staging/<name>.json`. */
  ref: string;
  /** The envelope's `retrieved`, or the file's mtime when that does not parse. */
  retrievedMs: number;
  envelope: StagingEnvelope;
}

/**
 * Every staged file `tool` wrote that is still inside the TTL, newest first.
 *
 * Each file passes the same guard a consumer applies (`checkStagedResults`), so
 * a file staged by another tool, unparseable, holding no `results`, or
 * unreadable is left out: to a caller asking "what does a staged read hold",
 * a file it cannot read holds nothing. One timestamp per file drives both the
 * TTL and the order, so the two never disagree; it is `retrieved` first, as in
 * `unloggedStagedSearches`, because a store's own clock is not the writer's
 * (Postgres stamps a row, the file store keeps the OS mtime). Ties go by name,
 * so the order is deterministic. Never throws: a missing staging directory is
 * an empty list.
 */
export async function listStagedEnvelopes(
  projectPath: string,
  tool: string,
): Promise<StagedEnvelopeEntry[]> {
  if (typeof projectPath !== "string" || projectPath === "") return [];
  const cutoff = Date.now() - STAGING_TTL_MS;
  // A file is written just after the `retrieved` it carries, so one already
  // past the cutoff by its write time is past it by `retrieved` too, and is
  // never opened. The rest are read together.
  const read = await Promise.all(
    (await freshStagingEntries(projectPath)).map(async ({ ref, mtimeMs }) => {
      try {
        const { envelope } = await checkStagedResults({ projectPath, stagedResultsRef: ref, expectedTool: tool });
        const parsed = Date.parse(envelope.retrieved);
        return { ref, retrievedMs: Number.isNaN(parsed) ? mtimeMs : parsed, envelope };
      } catch {
        return undefined;
      }
    }),
  );
  return read
    .filter((e): e is StagedEnvelopeEntry => e !== undefined && e.retrievedMs >= cutoff)
    .sort((a, b) => b.retrievedMs - a.retrievedMs || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

/** The staging folder's `.json` files still inside the TTL by their write time,
 *  as project-relative refs. Empty when there is no staging folder. */
async function freshStagingEntries(projectPath: string): Promise<{ ref: string; mtimeMs: number }[]> {
  let entries: { name: string; mtimeMs: number }[];
  try {
    entries = await getProjectStore().list(projectPath, STAGING_SUBDIR);
  } catch {
    return [];
  }
  const cutoff = Date.now() - STAGING_TTL_MS;
  return entries
    .filter((e) => e.name.endsWith(".json") && e.mtimeMs >= cutoff)
    .map((e) => ({ ref: `${STAGING_SUBDIR}/${e.name}`, mtimeMs: e.mtimeMs }));
}

/** How far a mis-copied staged name may drift and still name one file. */
const STAGED_REF_MAX_EDITS = 3;
/** The shortest truncated name accepted as a prefix of one staged file. */
const STAGED_REF_MIN_PREFIX = 8;

function editDistance(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > cap) return cap + 1;
    prev = cur;
  }
  return prev[b.length];
}

/**
 * Map a staged ref the model mis-copied onto the one staged file it names.
 *
 * A staged ref is `results/.staging/<uuid>.json`, 58 characters the model has to
 * copy. Across the committed corpus 11 of 3,636 ref-carrying calls were refused
 * for a damaged copy of a ref that existed in the same run: a 1-2 character
 * slip, the `results/.staging/` prefix dropped, or the name cut short. Each cost
 * a retry. A random UUID makes two staged files within a few characters of each
 * other practically impossible, so a near-copy names exactly one file.
 *
 * Returns the ref unchanged when it exists, when it points outside
 * `results/.staging/`, or when zero or several staged files are near it — the
 * caller's own check then refuses it as before. Otherwise returns the one file's
 * ref and `correctedFrom`. A writing caller reports the correction in its
 * warnings; the read-only `readStagedResults` reads through without reporting it
 * (search-result-staging-spec.md §6.0).
 */
export async function resolveStagedRef(
  projectPath: string,
  rawRef: string,
): Promise<{ ref: string; correctedFrom?: string }> {
  const ref = rawRef.trim();
  const store = getProjectStore();
  // A '#' carries a hit selector, not a copy slip: `<uuid>#1` is two edits from
  // `<uuid>`, and correcting it would read the whole file as if it were the hit.
  if (ref === "" || ref.includes("..") || ref.includes("#") || (await store.exists(projectPath, ref).catch(() => false))) {
    return { ref };
  }
  const slash = ref.lastIndexOf("/");
  const dir = slash === -1 ? "" : ref.slice(0, slash);
  if (dir !== "" && dir !== STAGING_SUBDIR && dir !== ".staging") return { ref };
  const stem = ref.slice(slash + 1).replace(/\.json$/, "");
  if (stem === "") return { ref };

  let entries;
  try {
    entries = await store.list(projectPath, STAGING_SUBDIR);
  } catch {
    return { ref };
  }
  const near = entries
    .filter((e) => e.name.endsWith(".json"))
    .map((e) => e.name.slice(0, -".json".length))
    .filter(
      (name) =>
        name === stem ||
        (stem.length >= STAGED_REF_MIN_PREFIX && name.startsWith(stem)) ||
        editDistance(stem, name, STAGED_REF_MAX_EDITS) <= STAGED_REF_MAX_EDITS,
    );
  if (near.length !== 1) return { ref };
  return { ref: `${STAGING_SUBDIR}/${near[0]}.json`, correctedFrom: ref };
}

/** The warning a caller reports when `resolveStagedRef` corrected a ref. */
export function stagedRefCorrectionWarning(field: string, from: string, to: string): string {
  return (
    `${field} '${from}' matched no staged file; used '${to}', the only staged file it is a ` +
    `near-copy of. Copy staged refs exactly.`
  );
}

async function pruneStale(projectPath: string): Promise<void> {
  const store = getProjectStore();
  let entries;
  try {
    entries = await store.list(projectPath, STAGING_SUBDIR);
  } catch {
    return;
  }
  const cutoff = Date.now() - STAGING_TTL_MS;
  await Promise.all(
    entries
      .filter((e) => e.name.endsWith(".json"))
      .map(async (e) => {
        if (e.mtimeMs < cutoff) await store.remove(projectPath, `${STAGING_SUBDIR}/${e.name}`);
      }),
  );
}

/** A per-call reader of sidecar envelopes, cached by ref so a call reads each
 *  file once: null when the ref is outside the project or unreadable. */
export function sidecarReader(projectPath: string): (ref: string) => Promise<Record<string, any> | null> {
  const cache = new Map<string, Promise<Record<string, any> | null>>();
  const read = async (ref: string): Promise<Record<string, any> | null> => {
    if (!isInsideProject(projectPath, ref)) return null;
    try {
      return JSON.parse(await getProjectStore().readText(projectPath, ref));
    } catch {
      return null;
    }
  };
  return (ref) => {
    if (!cache.has(ref)) cache.set(ref, read(ref));
    return cache.get(ref)!;
  };
}

/**
 * Read a staged/finalized sidecar's `payload.results` array (read-only — NEVER
 * unlinks, so a staged handle can still be finalized afterward). Accepts EITHER
 * a staged handle under `results/.staging/` OR a finalized top-level
 * `results/<log_id>.json` sidecar — both envelope shapes expose `payload.results`.
 * Shared by `rank_search_matches` and `record_read`'s sidecar mode; callers cast
 * the elements to their own result type.
 */
export async function readStagedResults(
  projectPath: string,
  rawRef: string,
): Promise<unknown[]> {
  if (rawRef.includes("#")) throw new Error(hitSelectorRefusal(rawRef));
  // Read-only, so a near-copy is read through to the one staged file it names
  // (resolveStagedRef) with nothing persisted under the mis-copied name.
  const { ref: stagedResultsRef } = await resolveStagedRef(projectPath, rawRef);
  const abs = assertInsideProject(projectPath, stagedResultsRef);
  const stagingDir = join(projectPath, STAGING_SUBDIR);
  const resultsDir = resolve(projectPath, "results");
  const underStaging = isInsideProject(stagingDir, abs);
  const topLevelSidecar = dirname(abs) === resultsDir && abs.endsWith(".json");
  if (!underStaging && !topLevelSidecar) {
    throw new Error(
      `stagedResultsRef '${stagedResultsRef}' must be a staged handle under ` +
        `${STAGING_SUBDIR}/ or a finalized results/<log_id>.json sidecar.`,
    );
  }
  let text: string;
  try {
    text = await getProjectStore().readText(projectPath, projectRelativeRef(projectPath, stagedResultsRef));
  } catch (e) {
    // Only a clean miss is an answer about the ref; any other read failure is a fault.
    if ((e as { code?: unknown })?.code === "ENOENT") {
      throw new RoutineAnswer(`stagedResultsRef '${stagedResultsRef}' does not exist.`);
    }
    throw new Error(
      `stagedResultsRef '${stagedResultsRef}' could not be read (${e instanceof Error ? e.message : String(e)}).`,
    );
  }
  let envelope: { payload?: { results?: unknown[] } };
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new Error(`stagedResultsRef '${stagedResultsRef}' is invalid JSON.`);
  }
  const results = envelope?.payload?.results;
  if (!Array.isArray(results)) {
    throw new Error(
      `stagedResultsRef '${stagedResultsRef}' envelope has no payload.results array.`,
    );
  }
  return results;
}

// ─── full-text hit refs (issue #3522) ────────────────────────────────────────

/** The fragment that asks `sidecar_read` for a full-text sidecar's hit list. */
export const HIT_INDEX_FRAGMENT = "hits";

/**
 * Split a `results/<file>#<hit>` ref into its file and its hit selector. Only a
 * `results/` ref carries one: a `results/` filename never holds a `#` (staged
 * names are UUIDs, finalized ones `log_NNN.json`), while an upload's may. The
 * split is at the first `#`, so an ARK or a resolver URL in the selector keeps
 * its `/`, `:` and any later `#`.
 */
export function splitHitRef(ref: string): { base: string; hit?: string } {
  const i = ref.indexOf("#");
  if (i === -1 || !ref.startsWith("results/")) return { base: ref };
  return { base: ref.slice(0, i), hit: ref.slice(i + 1) };
}

/** The refusal every reader but `sidecar_read` gives a ref carrying a hit selector. */
export function hitSelectorRefusal(ref: string): string {
  const { base } = splitHitRef(ref);
  return (
    `'${ref}' carries a '#…' hit selector, which only sidecar_read (one full-text hit's ` +
    `transcript) and extraction_append's transcriptionRef read. Pass '${base}' here.`
  );
}

/** A results/ envelope read whole: what wrote it, its log entry, and its rows. */
export interface ResultsEnvelope {
  ref: string;
  tool: string | null;
  /** The finalized sidecar's `log_id`; null for a staged file. */
  logId: string | null;
  results: unknown[];
}

/** Why `readResultsEnvelope` could not read a ref. */
export class ResultsEnvelopeError extends Error {
  constructor(
    readonly kind: "not_a_results_file" | "missing" | "invalid",
    message: string,
  ) {
    super(message);
  }
}

/**
 * Read a staged (`results/.staging/<uuid>.json`) or finalized
 * (`results/<log_id>.json`) envelope whole, with no near-copy correction: the
 * caller holds an exact ref (a hit ref is handed out ready-made, never typed).
 * Read-only.
 */
export async function readResultsEnvelope(projectPath: string, ref: string): Promise<ResultsEnvelope> {
  let abs: string;
  try {
    abs = assertInsideProject(projectPath, ref);
  } catch (e) {
    throw new ResultsEnvelopeError("not_a_results_file", e instanceof Error ? e.message : String(e));
  }
  const underStaging = isInsideProject(join(projectPath, STAGING_SUBDIR), abs);
  const topLevelSidecar = dirname(abs) === resolve(projectPath, "results") && abs.endsWith(".json");
  if (!underStaging && !topLevelSidecar) {
    throw new ResultsEnvelopeError(
      "not_a_results_file",
      `'${ref}' is neither a staged handle under ${STAGING_SUBDIR}/ nor a finalized results/<log_id>.json sidecar.`,
    );
  }
  let text: string;
  try {
    text = await getProjectStore().readText(projectPath, projectRelativeRef(projectPath, ref));
  } catch (e: any) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
      throw new ResultsEnvelopeError("missing", `'${ref}' does not exist in this project.`);
    }
    // `results/.staging` itself, or a path no file can have: a ref problem, not an unreadable file.
    if (e?.code === "EISDIR" || e?.code === "ENAMETOOLONG") {
      throw new ResultsEnvelopeError("not_a_results_file", `'${ref}' names a directory or an impossible path, not a results file.`);
    }
    throw e;
  }
  let envelope: { tool?: unknown; log_id?: unknown; payload?: { results?: unknown } };
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new ResultsEnvelopeError("invalid", `'${ref}' is invalid JSON.`);
  }
  const results = envelope?.payload?.results;
  if (!Array.isArray(results)) {
    throw new ResultsEnvelopeError("invalid", `'${ref}' has no payload.results array.`);
  }
  return {
    ref,
    tool: typeof envelope.tool === "string" ? envelope.tool : null,
    logId: !underStaging && typeof envelope.log_id === "string" ? envelope.log_id : null,
    results,
  };
}

/** A full-text hit row, as `fulltext_search` stages it. */
export interface FulltextHitRow {
  id: string;
  title?: string;
  recordDate?: string;
  recordPlace?: string;
  sourceUrl?: string;
  textDocument?: string;
}

/**
 * Find the hit a selector names in a full-text envelope's rows, by bare id: the
 * selector and the stored id may each be a bare id, an ARK or a resolver URL.
 * Returns its row and 1-based position, or null.
 */
export function findFulltextHit(
  results: unknown[],
  selector: string,
): { row: FulltextHitRow; hitIndex: number } | null {
  const want = arkToBareId(selector);
  const i = results.findIndex(
    (r) => typeof (r as { id?: unknown })?.id === "string" && arkToBareId((r as { id: string }).id) === want,
  );
  return i === -1 ? null : { row: results[i] as FulltextHitRow, hitIndex: i + 1 };
}

// ─── record ids a sidecar names ──────────────────────────────────────────────

/**
 * The bare record ids a search's sidecar lists: each row's `id` for a
 * `fulltext_search`, its `recordId` otherwise. An unreadable sidecar lists
 * nothing. Shared by extraction_append's plan-item completion and
 * research_query's `assertion_count`.
 */
export async function sidecarHitIds(projectPath: string, ref: string, tool: string): Promise<Set<string>> {
  const ids = new Set<string>();
  const key = tool === "fulltext_search" ? "id" : "recordId";
  try {
    for (const r of (await readStagedResults(projectPath, ref)) as any[]) {
      if (typeof r?.[key] === "string") ids.add(arkToBareId(r[key]));
    }
  } catch {
    // An unreadable sidecar lists nothing.
  }
  return ids;
}

/**
 * Bare record id -> every persona ARK (bare) of the `record_read` sidecar that
 * lists it, itself included. A record is extracted under the ARK of the persona
 * that requested it, so the father in a baptism and the child name the same
 * record by two ids; widening by the sidecar's `persons[].ark` makes them one.
 * An unreadable sidecar adds nothing.
 */
export async function personaGroups(projectPath: string, research: any): Promise<Map<string, Set<string>>> {
  const groups = new Map<string, Set<string>>();
  const log: any[] = Array.isArray(research?.log) ? research.log : [];
  for (const e of log) {
    if (e?.tool !== "record_read" || typeof e?.results_ref !== "string") continue;
    let rows: any[];
    try {
      rows = (await readStagedResults(projectPath, e.results_ref)) as any[];
    } catch {
      continue;
    }
    for (const row of rows) {
      const ids = new Set<string>();
      if (typeof row?.recordId === "string") ids.add(arkToBareId(row.recordId));
      for (const person of Array.isArray(row?.gedcomx?.persons) ? row.gedcomx.persons : []) {
        if (typeof person?.ark === "string") ids.add(arkToBareId(person.ark));
      }
      if (ids.size < 2) continue;
      const merged = new Set<string>(ids);
      for (const id of ids) for (const x of groups.get(id) ?? []) merged.add(x);
      for (const id of merged) groups.set(id, merged);
    }
  }
  return groups;
}
