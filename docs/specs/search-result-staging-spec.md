# Search-result staging — producer side of Option B — Spec

> **Status:** New (2026-06-19). Implements the producer half of
> `research-log-editor-spec.md` §5 Option B: search tools persist their own raw
> payload host-side and return a **handle**, so `research_log_append` can retain it
> without the LLM ever re-serializing the payload. Pairs 1:1 with that spec — read
> it first.

When a search tool is given the project directory, it writes its verbatim response
to a staging file in the project's `results/.staging/` area and returns a small
`staged` handle alongside the normal model-facing results. `research_log_append`
later finalizes that staged file into `results/<log_id>.json`. The big payload
travels host-side (search tool → disk → log-append); the model carries only the
handle.

---

## 1. Why this exists

The sidecar payload is the verbatim response of `record_search` / `fulltext_search`
— produced on the host, where the search ran. ("Verbatim" is the *transport's*
contract: `stageSearchResults` persists exactly what it is handed and knows nothing
about any caller's field names. A caller may withhold a field by handing over a
copy — `record_search` does this for `rankingSkipped`, which is a model-facing
instruction about how to call the tool rather than part of the record of what the
search returned. See `record-search-tool-spec-v2.md` § `rankingSkipped`.) Today the LLM has to re-emit that
whole payload to persist it (`research-log-protocol.md` tells it to "write in
~40-result chunks" because a single `Write` stalls past ~50 results). That
re-serialization is the exact failure the read/write-tool direction exists to kill,
and it's the only thing standing between `research_log_append` and a clean
no-big-write design. Letting the producer stage its own payload removes it: the
payload originates on the host and never needs to round-trip through the model just
to be retained.

This is the symmetric analog of the merge tools reading the tree off disk rather
than taking it as an argument.

---

## 2. Scope

The sidecar-producing search tools: **`record_search`** and **`fulltext_search`**
— the tools whose payloads become `results/` sidecars per
`research-log-protocol.md`. The staging logic is a shared util so adding a
producer is a one-line opt-in.

**`external_links_search` no longer stages (2026-10).** It was added as a
third producer in 2026-07 and removed again: its durable copy is the place's
full list in `external-collections.json`, and a staged sidecar the caller never
logged set off the unlogged-search note. Its old `results/<log_id>.json`
sidecars stay readable and finalizable; nothing migrates them, and
`unloggedStagedSearches` skips any staged file whose `tool` is no longer in
`STAGING_SEARCH_TOOLS`.

**Two acquisition producers joined them:** **`image_transcribe`**
and **`record_read`** (a live read given a `projectPath`). Acquisition has the same problem
search had — a page transcription or an ARK-fetched record crossed the conversation as text and
was retained nowhere until extraction wrote `sources[].transcription` — and ADR-0002's seam rule
("whatever a step acquires, the host fetches and stages") puts it in this channel. They stage a
**single document**, so the envelope is a **one-element `results[]`** (§5) rather than a second
shape: `returned_count` is 1 and finalize recomputes it as usual. The engine exports the two sets
separately — `STAGING_SEARCH_TOOLS` (the two above) and `STAGING_CAPABLE_TOOLS` (every producer)
— and the eval mock's search notes mirror the SEARCH set (`eval/CLAUDE.md`, "Eval vs production parity").
**Every nag stays on the search set:** the nil-search note, the unlogged-search note (the reader
skips an acquisition file) and `research_log_append`'s retained-none warning (§6). An acquisition
file is finalized by the extraction that uses it: `extraction_append` logs each `record_read` and
each `image_transcribe` page it extracts with that read's own `stagedResultsRef`, and a document
it has no staged page for as `user_provided`, so a nag on a file not yet logged would tell the model to log a
read the extraction logs itself. An `image_transcribe` entry logged without its staged ref is
refused (§6.1). An acquisition file that is never finalized is removed by the TTL prune like any
other.

**`locality_survey`** (given a `projectPath`) stages its whole answer as a one-element
`results`, so a `localities` write can read `pagesRead` and `volumeSummary` from it
(`surveyRef`; `locality-survey-tool-spec.md` §6). It is in neither tool set: no search
notes fire on it, and it is not a log sidecar.

**A third acquisition producer, `person_read`** (given a `projectPath`), stages the tree read
it returns. It is in `STAGING_CAPABLE_TOOLS` only, never `STAGING_SEARCH_TOOLS`,
so none of the search notes fire on it. Its file is not a log sidecar: no shipped flow
finalizes it with `research_log_append`, and nothing builds a tree from it any more:
`project_create` reads the person itself (`personId`; `project-create-tool-spec.md` §4).
A staged read is evidence only: `project_create` checks a hand-entered fact or
relationship against every staged `person_read` before citing it to the FamilySearch
Family Tree. It is never consumed, and is TTL-pruned. The eval mock
stages a canned `person_read` through the tool's own compiled `stagePersonRead`, so the envelope
has one definition.

`image_transcribe` follows the inline-strip rule below (since 2026-10-16): once staged it drops
`transcription` and returns `staged`, `digest` and `found`, and its readers use `sidecar_read`.
person_read's memories leg calls the function in-process, below the MCP boundary where the strip
is applied, and keeps the text (`image-transcribe-tool-spec.md` §5.5).

For the search tools staging is **purely additive and back-compatible**: no
`projectPath` → nothing is staged and no `staged` handle is returned. What the
inline copy carries is each tool's own contract (below). `image_transcribe` is the
exception: it requires `projectPath` and refuses a call without one.

**Inline-payload strip (overflow protection).** Once a producer has staged its
full payload, it drops the heavy per-result field from the *inline* copy so a
broad search can't overflow the model's token cap — the bulk lives in the
sidecar, which `record_read` and `rank_search_matches` read host-side, and
`sidecar_read` serves one full-text hit's `textDocument` from it
(`results/<file>#<hit id>`). Each
producer strips its own heavy field. `record_search` compacts every answer,
staged or not: it drops `gedcomx` (and the rest of `compactStagedRecordSearch`'s
cuts), so an un-staged answer keeps no `gedcomx` anywhere and `record_read` gives
one record's document (`record-search-tool-spec-v2.md`, the `gedcomx` row).
`fulltext_search` also compacts every answer, staged or not: it drops
`textDocument` (the AI-transcribed page), caps and counts its entity lists and
cuts them further while the page is over a character budget
(`fulltext-search-tool-spec.md`, "Answer compaction"). An un-staged full-text
answer therefore keeps no transcript anywhere.

Out of scope: `research_log_append` itself (its spec), the other search tools
(image/volume/collections/person — they don't write `results/` sidecars today), and
any validator rule change.

---

## 3. Evidence base (seen directly)

| Fact | Source |
|------|--------|
| `record_search` returns `{ query, totalMatches, returned, offset, hasMore, results[] }`; each result has `recordId`, `primaryId`, `gedcomx` | `src/tools/record-search.ts`, the `out: RecordSearchToolResponse` return (`totalMatches: data.results`) |
| `fulltext_search` returns `{ query, totalResults, returned, offset, hasMore, results[] }` | `src/tools/fulltext-search.ts`, the `out: FulltextSearchResponse` return (`totalResults: data.results`) |
| For both, `returned === results.length` — i.e. the sidecar `returned_count` invariant — **except** a `record_search` place expansion with a `subjectId`: it stages the whole merged pool for ranking and shows one page, so `payload.returned` is the page shown and `results.length` the pool. `returned_count` stays the row count of the file; `resultsExamined` is filled from `payload.returned` (see §4, the handle) | record-search.ts, fulltext-search.ts |
| No search tool takes a `projectPath` or writes to the project folder today | `grep writeFile\|mkdir src/tools` → none |
| `validateSidecars` orphan check reads `results/` **non-recursively** and flags only top-level `*.json` not referenced by a log entry | `validateSidecars`, the `"orphan sidecar — no log entry references it"` check |
| Existing path-traversal guard pattern for project-relative refs | `validateSidecars`, the `isInsideProject` guard (`"escapes the project directory"`) |

The orphan-check fact is load-bearing: staging files placed in the
`results/.staging/` **subdirectory** are invisible to that check (it neither
recurses nor matches a directory name against `.json`), so they never read as
orphan sidecars.

---

## 4. The change

Add one optional input to each producer; everything else is unchanged.

```typescript
record_search({ /* …all existing params… */, projectPath?: string })
fulltext_search({ /* …all existing params… */, projectPath?: string })
```

Behavior:

- **No `projectPath`** → no staging, no `staged` field; the answer carries what the
  tool's own contract says (§2, inline-payload strip: `record_search` compacts every
  answer).
- **`projectPath` present and `results.length > 0`** → after building the normal
  response, stage it (§5) and add a `staged` handle to the returned object:

  ```typescript
  // returned object = the existing response PLUS:
  staged: { resultsRef: string, returnedCount: number } | null
  //   resultsRef e.g. "results/.staging/<token>.json"
  ```

  The model still receives the full `results[]` for triage — staging changes only
  the *persistence* path, not the *read* path. The model passes `staged.resultsRef`
  to `research_log_append` as `stagedResultsRef`.
- **`projectPath` present but `results.length === 0`** (nil search) → no staging,
  `staged: null`. Nil searches retain nothing (`research-schema-spec.md` §5.4.1).

A shared util — e.g. `src/utils/results-staging.ts` `stageSearchResults({
projectPath, tool, response })` — owns the write, the token, and pruning (§7), so
both producers call one code path.

> Adding `projectPath` to a search tool is the same project-folder access pattern
> `validate_research_schema` already uses (read) and the merge / log tools will use
> (read+write) — not a new architectural seam.

---

## 5. The staging file

- **Location:** `results/.staging/<token>.json` under `projectPath`. The
  `.staging/` subdirectory is mandatory — it is what keeps the orphan check (§3)
  from flagging un-finalized files. `<token>` is a `crypto.randomUUID()`.
- **Shape:** the sidecar envelope minus the not-yet-known `log_id`:

  ```typescript
  { tool: string, retrieved: string /* ISO 8601 + tz, search time */,
    returned_count: number, payload: object /* the verbatim response */ }
  ```

  `payload` is the producer's response object (the one with `results[]`); the
  producer knows `tool`, the `retrieved` timestamp (more accurate than log time),
  and `returned_count` (it counted). snake_case keys — this file *is* persisted
  project state.

The handle returned to the model is just `{ resultsRef, returnedCount }` (enough
for narration like "retained 12 results"; under a `record_search` place expansion
`returnedCount` is the page shown, not the larger pool staged for ranking, and
`research_log_append` fills an omitted `resultsExamined` from the staged
`payload.returned`, falling back to `results.length`); the payload itself is not echoed back as
part of `staged`.

**Single-document producers** use the same envelope with a one-element
`results[]`:

- `image_transcribe` — `payload: { query: { imageId | ark | memoryArtifactUrl | file, lookingFor? },
  results: [ { id, source, content_type, size_bytes, model, transcription, truncated?, found?, image_ref? } ] }`,
  where `id` is the FamilySearch identifier or `capture:<basename>` for an uploaded file (the
  extraction id convention, as `record-structurer` uses it), and `source` is the query's input
  plus, for an `imageId` or `ark`, `place`: the image group's coverage place
  (`image-transcribe-tool-spec.md` §5.5.1). The tool also returns a `digest` beside the handle.
- `record_read` — `payload: { query: { recordId }, results: [ { recordId, gedcomx, indexFields? } ] }`:
  `record_search`'s element shape plus one field, so `record_read({ recordId, resultsRef })` still
  reads it back unchanged.

  `indexFields` maps each persona's `gedcomx.persons[].id` to the per-person index values the raw
  FamilySearch body carries in `fields[]` and `toSimplified` drops — `relationshipToHead`,
  `sortKey`, `personNbr`, `lineNbr`, `householdId`, `age`, `fatherBirthPlace`, `motherBirthPlace`,
  each optional — plus `censusPlace`, the `place.original` of the persona's first census fact,
  which the census relationship-column decision reads because `record_read` may give that fact
  an as-written `place` and an English `standard_place` that name the jurisdiction differently.
  It is omitted entirely when no persona carries any, so a record type with no index data stages
  what it always did.

  **Only `record_read` stages it, and that asymmetry is the point.** A `record_search` response
  populates `fields[]` for the searched persona alone; every co-resident arrives with names and
  facts and nothing else. Code that assigns a role per household therefore cannot be fed from a
  search sidecar, which is why the record extractor takes a `record_read` sidecar. Evidence:
  `packages/engine/mcp-server/dev/probe-census-persona-fields.ts`.
- `person_read` — `payload: { query: { personId, relatives, sourceDescriptions }, results: [ { personId, gedcomx } ] }`,
  where the element `personId` is the post-redirect id and `gedcomx` is the whole response minus
  `staged`/`stagingError` (`person-read-tool-spec.md`, "Staging the read").

---

## 6. Finalize handshake with `research_log_append`

### 6.0 Near-copy resolution (`resolveStagedRef`)

Every consumer of a staged ref — `research_log_append` (each op) and the read-only
`readStagedResults` behind `record_read` and
`rank_search_matches` — first maps a mis-copied ref onto the one staged file it
names, then runs its own checks on that canonical ref.

- An existing ref is used unchanged.
- A ref whose directory is absent (a bare `<uuid>` or `<uuid>.json`) or `.staging/`
  is read as `results/.staging/<name>`.
- Otherwise the ref's name is compared with every `results/.staging/*.json` name: a
  name within **3 edits**, or a name the ref is a prefix of when the ref has **at
  least 8 characters**, is a candidate.
- **Exactly one candidate** is used. Zero or several, a ref naming any other
  directory, or a ref containing `..`, is left unchanged and refused by the
  consumer's own check as before — the resolver never guesses.
- A ref containing `#` is never corrected: it carries a full-text hit selector
  (`results/<file>#<hit id>`), which only `sidecar_read` and `extraction_append`'s
  `transcriptionRef` read. `readStagedResults` and
  `checkStagedResults` refuse it, naming the ref without the selector.
- A writing consumer reports each correction in `validation.warnings`
  (`<field> '<given>' matched no staged file; used '<canonical>', ...`); the
  read-only `readStagedResults` reads through without persisting anything.

A staged name is a random v4 UUID, so two staged files within 3 edits of each other
do not occur in practice; the single-candidate rule still refuses that case.

When the log editor is called with `stagedResultsRef`, it (host-side):

1. Resolves `stagedResultsRef` and **rejects anything not inside
   `projectPath/results/.staging/`** (path-traversal guard, mirroring
   `validateSidecars`'s `isInsideProject` guard).
2. Reads the staged file. Verifies its `tool` matches the log entry's `tool`.
3. **Recomputes `returned_count` from `payload.results.length`** — authoritative,
   per `research-log-editor-spec.md` §4 ("never trusted from the caller"); the
   staged file's count is advisory.
4. Wraps it as the full sidecar `{ log_id, tool, retrieved, returned_count,
   payload }` and writes `results/<log_id>.json`. The log entry, not the sidecar,
   records the staged file's project-relative path as `staged_ref`, so a later
   re-send of the same ref (after a context compaction) is answered with that
   entry's id instead of a refusal, from `research.json` alone
   (`research-log-editor-spec.md`, "A staged ref that was already logged").
5. **After `research.json` commits**, removes the staged file
   (`consumeStagedResults`). Never before: finalize itself only writes, so a call
   refused after finalizing — a later op in a batch, the `query`-required check, or
   the final validation — leaves every staged file for the corrected re-send.

Steps 1–3 run for every op **before any op is applied** (`checkStagedResults`), so a
bad ref in op[1] is refused before op[0] writes a sidecar, and a batch naming one
staged ref in two ops is refused up front: with removal deferred, both ops would
otherwise finalize it into two sidecars.

The removal is best-effort by the store's own contract (an absent ref is not an
error) and is **not** wrapped in a catch: on the Postgres backend the whole call is
one transaction still open at step 5, and a swallowed query error would abort it,
so the call would report success while its `research.json` write rolled back.

This is a host-side byte move — **the model never serializes the payload.** (This
refines the log-editor spec §6's "rename the staged file" wording: it is a wrap +
write, then a remove after the commit, because `log_id` and the authoritative
`returned_count` are injected at finalize, not a pure rename.)

If `stagedResultsRef` is absent (Option A fallback, or a nil/external-site search),
the log editor behaves exactly as its own spec describes.

**The staged `query` (`payloadQuery`).** `record_search` and `fulltext_search`
stage their whole response, which carries `query: echoQuery(input)`: every
argument the call sent, `undefined` dropped and `null` kept. No other producer
stages an echo of its arguments — `image_transcribe` and `record_read` stage an identifier they build
themselves (`person_read` likewise builds its own `{ personId, relatives,
sourceDescriptions }`, and drops `projectPath`). Finalize returns that `query` with host plumbing removed
(`projectPath`, an absolute host path meaningless on another machine, and
`subjectId`, a tree id) as `payloadQuery`, or nothing when the payload's `query`
is not a plain object. The log editor uses it two ways, and both read the same
stripped value (`stripQueryPlumbing`):

- **Default.** When the caller omits `query`, the entry's `query` is
  `payloadQuery`, so the model never re-serializes an ARK-dense object it can
  only get wrong.
- **Ground truth.** When the caller supplies `query`, it is kept as sent, never
  rewritten, but refused if it names a filter `payloadQuery` does not carry at
  all (`research-log-editor-spec.md` §8.3). That check reads the staged file
  before any op is finalized (`readStagedEnvelopeQuery`, read-only), so the
  refusal is reported before any op writes a sidecar.

The eval mock echoes the call's arguments into `query` for these two tools
rather than serving a fixture's recorded query, so the unit harness stages the
same ground truth production does.

### 6.1 An image entry with no staged page

`research_log_append` refuses two image-tool entries that no image call can stand
behind. Both refusals run for every op before any op is applied, right after the
already-logged check and before the required-fields check, so a mislabelled entry is
not first asked to fill fields it is about to lose. A batch with one is refused whole
and writes nothing. The tool name is compared trimmed, lower-cased, with hyphens read
as underscores and any `mcp__` or `mcp__<server>__` prefix dropped, so the qualified name
a model sees in its own tool list is caught too; the entry is never rewritten.

- **`image_transcribe` with no `stagedResultsRef`** (absent, `null`, or the string
  `"null"`). `image_transcribe` stages the page it reads whenever it runs in a
  project (§2), so a genuine entry carries the ref that call returned. One without it
  is a reading no image tool made (the researcher's own, or the main thread's look at
  an upload with `Read`, as a tester's `log_113` was), a summary of several
  pages, or a call made without `projectPath`. **Exempt:** an entry logged
  `outcome: "error"` whose `resultsExamined` is `0`: a call that failed (a 403, a
  timeout, the image cap) read and staged nothing, so no ref can exist, and the entry
  records a real attempt. An `error` entry that claims a page was examined is refused,
  and one with no `resultsExamined` is asked for it by the required-fields check.
- **`image_read` whose `query` names a `file`** (as an object, or a JSON string of
  one), whatever the outcome. `image_read` takes no `file`, so such an entry is always
  a mislabelled upload.

**Why `image_read` is otherwise unchecked.** It stages nothing, and nothing it writes
can prove a call happened. It saves the scan to `images/`, which `image_transcribe`
does too, and adds a line to `results/image-browse.jsonl` (`recordImageBrowse`), which
is best-effort, records only the first tool to read an image, and is keyed by DGS image
id; `dgsImageId()` returns `undefined` for a `3:1` ARK, so a check against it would
refuse every genuine ARK-based `image_read`. Refusing every `image_read` entry was
rejected: a genuine one is a real tool call and is legitimate to log.

**The refusal names the remedy.** A reading no image tool made is logged as
`tool: "user_provided"`. A page `image_transcribe` read is logged with the
`staged.resultsRef` that call returned, and when it returned none (no `projectPath`,
or a staging failure, `staged: null` with a `stagingError`), by calling it again with
`projectPath`. For an entry whose `query` lists or spans several pages and names no
`file`, it adds that a browse across several pages, or one the image cap stopped, is
logged as `tool: "image_search"`, as search-images logs one. A `query` lists or spans
several pages when one of its page keys (`imageIds`, `imageIdsExamined`, `pagesRead`,
`imageRange`, `imagesExamined`, `imagesAttempted`, `pagesAttempted`) names two or more
distinct page ids: a list of them (JSON text read as one), text whose comma- or
semicolon-separated parts are all page ids, or a whole value that is a range `lo-hi`
(hyphen or en dash) of two DGS-style ids whose `hi` has no `_` or shares `lo`'s prefix,
with `lo`'s last part below `hi`'s (`650-712`, `004433380_00033-00047`). A page id is
shaped like a FamilySearch one: a number, a DGS-style id (`00033`, `004433380_00033`),
or an ARK-style id of letter-digit groups joined by hyphens with a digit in it,
optionally after `ark:/61903/` and `3:1:`. Ids are compared after dropping those
prefixes, upper-casing and reading each DGS part as a number, so one page in two
spellings is one page. Words, file names, upload paths and prose are never page ids.
The rule counts page ids on purpose: reading loose text, or guessing from which keys
are absent, offered `image_search` to single readings and uploads (an ARK with a hyphen
in it, one page beside its group id, two upload paths, prose with a comma in it). The
hint is a message aid over model-written text, so a reading it cannot see as page ids
simply gets no hint. Its cost: a summary
naming only its image group, or describing its pages in prose or as a space-separated
run, gets no such hint. The text never suggests
`image_read`, and offers `image_search` only to a browse: neither checks that a call
stands behind the entry, so naming one to a single-page reading or an upload would
teach the model to log the same reading under it. (`image_search` is checked for one
thing only: a browse logged `negative` after reading 0 of a non-empty volume is refused,
`research-log-editor-spec.md` §8.) One page in a group, or one page however many were claimed, is not a
browse: a page count never decides it. A failed call that claims a page examined is also
told the failed-call shape, and one whose tool was named in a variant spelling is told
to name it `image_transcribe`, since the staged file's tool is compared exactly.

**A correction to a logged page.** A re-send of a staged ref already logged that
differs in `tool`, `planItemId` or `outcome` is refused with the log's append-only
advice. Its usual form, a new entry without the `stagedResultsRef`, is the entry this
rule refuses when that entry would be `image_transcribe`, so when the logged entry and
the correction are both `image_transcribe` the advice is to call `image_transcribe` again
with `projectPath` and log the correction with the new ref. The cost of that advice,
accepted: one more OCR call, even for a correction of `planItemId` alone (the image cap
still admits a page already read). A re-send under a variant spelling of the logged tool
(the comparison above) is the same entry, and returns it.

**What it lets through.** A reading logged as a failed call (`outcome: "error"`,
`resultsExamined: 0`): the entry then claims no reading. An `image_read` naming an upload
under any key but `file`. A tool name other than the two, or the two spelled some other
way than the variants above. A staged ref of another page passed with that page's
`query` rewritten: the staged file's tool is checked, not which page it holds.

**Write-time only.** `validate_research_schema` does not check this. Committed
fixtures carry entries the rule would now refuse (five `image_transcribe` entries
with no `results_ref`, by a walk of `log[]` across `eval/**/research.json`), and a
validator rule would red them. What the rule refuses in the committed runs, and the
script that measures it: `guardrail-enforcement-spec.md` §4.

---

## 7. Lifecycle & cleanup

- **Cross-turn survival.** The staged file is on disk, so a search in one turn and
  the `research_log_append` in a later turn work without any in-memory cache — the
  reason Option B beats a token cache (§5 of the log-editor spec, Option C).
- **A successful log consumes it; a refused one never does.** `research_log_append`
  removes the staged file only after its `research.json` write commits (§6 step 5).
  Every refusal — whatever stage it comes from — leaves the file, so a corrected
  re-send finds it. A missing ref that a log entry records as its `staged_ref` was
  already logged, and is answered with that entry (`research-log-editor-spec.md`,
  "A staged ref that was already logged"). Any other missing ref, pruned or never
  staged, gets a message saying each staged ref can be logged once, and whether to
  re-run the search (`image_transcribe`, for a page) or leave it.
- **A reader that does not consume.** `extraction_append`'s `attachWaitingPages` reads
  a staged page and leaves the file, so a second record on that page can still find
  it (`research-append-tool-spec.md` §11.9).
- **Un-finalized staging files** (the LLM searched but never logged, or the turn
  died) are pruned opportunistically: on each `stageSearchResults` write, delete
  `results/.staging/*.json` older than a TTL (24h, by `mtime`). Safe unconditionally
  — nothing in the project ever references a staging file, and the orphan check
  ignores the subdir. No reaper or background job needed.
- **TTL vs. long sessions.** The 24h prune can delete a staged file before a slow
  multi-turn session logs it (search early, `research_log_append` >24h later). That
  is not corruption: the stale `stagedResultsRef` simply fails the finalize guard
  (§6 steps 1–2), and `research_log_append` writes nothing and returns a clear error
  that names the re-run.
  The **skill** recovers by re-running the search (cheap — it re-stages); the
  consuming skills should document that fallback. Raising the TTL trades disk for
  fewer misses; 24h fits genealogy research cadence and is the v1 default.
- **The un-finalized set is also a signal, not only garbage.** `stageSearchResults`
  prunes it; `unloggedStagedSearches(projectPath, tool)` *reads* the calling tool's search
  files, never another tool's, and both staging search tools surface what it returns as an
  advisory note (contract in
  `record-search-tool-spec-v2.md`). What makes it a signal rather than a file count is
  the pairing rule: `research_log_append` only WARNS when a staging search tool logs
  `results_available > 0` with no `stagedResultsRef` (§6), so that entry's staged file
  survives the full TTL although its search WAS logged — measured at 126 of 1242
  non-nil staging-capable entries across the committed corpus. Each staged file
  therefore consumes at most one such entry (same `tool`, entry `performed` at or
  after the file's `retrieved`), and only unpaired files count. Subtracting the two
  populations is incorrect: the unattached set also holds searches made with no
  `projectPath`, which stage nothing, so subtraction zeroes a real backlog. It returns the unpaired
  HANDLES (ref, tool, `retrieved`), not a count: the backlog exists because the
  session lost its refs, and a note that cannot be acted on is cleared fastest by a
  lossy log entry — one with `results_available > 0` and no `results_ref`, which is
  exactly what the pairing tolerates. The reader never throws and returns an empty
  array on any failure — it runs inside a successful search, and
  a project-state read that cannot complete must not turn that search into an error.
- **A nil search is invisible to it.** Nothing is staged (§4), so the backlog count
  cannot see the case a reasonably exhaustive search is most obliged to log. That half
  is covered by a separate args-only note on the search tools, not by this mechanism.
- **Read-only consumers.** Besides `research_log_append` (which finalizes), two
  tools read the sidecar without consuming it: `rank_search_matches` (scores every
  staged result against the tree subject) and `record_read` in **sidecar mode**
  (`record_read({ recordId, resultsRef, projectPath })` returns one record's
  gedcomx from the staged/finalized sidecar — no live FS fetch — returning the
  search stage's standardized places as-is (a live read uses `recordReadDocument`,
  keeping only the record's own standardized places, named by their place ids,
  never resolver-derived ones);
  used by search-records to avoid re-fetching a record it already searched;
  `extraction_append` does not use it — it always reads the record live). Both share
  the dual-location read helper `readStagedResults` (staged handle OR finalized
  `results/<log_id>.json`) and never unlink, so a staged handle can still be
  finalized afterward.

---

## 8. Back-compat & errors

| Condition | Behavior |
|-----------|----------|
| `projectPath` omitted | no `staged` field; nothing is written |
| Staging write fails (dir unwritable, disk error) | **the search still succeeds** — return the normal results with `staged: null` and a `stagingError` note. Retention falls back to the protocol's "results could not be retained" path; never fail a successful search over a retention problem |
| Nil results with `projectPath` | `staged: null`, no file written |
| `projectPath` does not exist / is not a directory | treat as a staging failure (above): results returned, `staged: null`, note |
| Stale/garbage staged file at finalize | handled by `research_log_append` (§6 steps 1–2): traversal-guarded, `tool`-checked; a missing/invalid staged file is a clear log-append error that writes nothing |

The model-facing response gaining an optional additive field is a safe, non-breaking
output change.

---

## 9. Test plan (vitest)

- **No projectPath → nothing staged** — no `results/.staging/` created and no
  `staged` key; what the answer carries is each tool's own contract (§2,
  inline-payload strip).
- **Stage on hit** — with `projectPath`, a staged file appears at
  `results/.staging/<uuid>.json` with `{ tool, retrieved, returned_count, payload }`;
  `returned_count === payload.results.length`; response carries
  `staged.resultsRef`.
- **Nil → no stage** — zero results yields `staged: null` and no file.
- **Orphan-check immunity** — a project with an un-finalized staged file still
  passes `validate_research_schema` (no orphan-sidecar error), proving the subdir is
  invisible to the top-level scan.
- **Finalize round-trip** — `record_search(projectPath) → research_log_append(
  stagedResultsRef)` produces a valid `results/<log_id>.json` whose `log_id` matches
  the entry and filename, `returned_count` matches, and the `.staging/` file is gone.
- **Traversal guard** — a `stagedResultsRef` pointing outside `results/.staging/` is
  rejected by `research_log_append`; nothing written.
- **TTL prune** — a staging file older than the TTL is removed on the next
  `stageSearchResults`; a fresh one is kept.
- **Staging failure is non-fatal** — an unwritable `results/` yields results +
  `staged: null` + note, not a tool error.
- **An image entry with no staged page (§6.1)**: `research-log-append.test.ts`,
  "an image-tool entry with no image call behind it". An unstaged
  `image_transcribe` entry is refused, singly, in a batch, with the ref `null` or
  `"null"`, under a qualified or variant tool name, and before a missing required
  field is asked for; its message names `user_provided` and neither unchecked tool. A
  table of `query` shapes pins which entries are told `image_search` (two or more
  distinct page ids in a list or separated by commas or semicolons, a rising range of
  page numbers or DGS ids) and which are not (one page, alone, in a group, listed twice
  or in two spellings, however many were claimed; an id with a hyphen in it; words,
  file names, prose and upload paths; a group alone; a null or empty key). A failed call (`error`, 0 examined) passes, and beside an unstaged op in one
  batch still leaves that op refused; an `error` entry with a page examined does not
  pass. An `image_read` naming a `file` is refused, singly and in a batch, and one
  keyed by its ARK passes. A correction to a logged page is told to read it again
  (also when the re-send omits `tool`), and the new read logs; a re-send under a
  variant of its own tool name returns the logged entry; one as `user_provided`, or
  claiming `image_transcribe` for a `record_read` file, gets the ordinary advice.

---

## 10. Non-goals

- Not `research_log_append` (own spec) — this spec only defines the staging file it
  consumes and the finalize handshake.
- Not the other search tools — extensible via the shared util but not wired here.
- No validator change — the `.staging/` subdir is already invisible to the orphan
  check; a regression test pins that.
- Does not alter the model-facing `results[]` shape or ranking.

---

## 11. Consumers / cross-refs

- `research-log-editor-spec.md` §5 (Option B), §6 (finalize) — the consumer.
- `search-records` / `search-full-text` skills — pass `projectPath` on the search
  call, then hand `staged.resultsRef` to `research_log_append`; their
  `research-log-protocol.md` references lose the sidecar-writing + chunking
  guidance entirely.
- `validate-project-refactor-spec.md` — unaffected; the staged file is not a sidecar
  until finalized, and the orphan check already ignores the subdir.
- `image-transcribe-tool-spec.md` §5.4/§5.5, `record_read` and `person-read-tool-spec.md` — the three acquisition producers. **Ownership boundary:** this spec and those tools own the writer, the envelope
  and finalize. *Reading a staged transcription's full text back* is the consumer's design —
  the caller hands `staged.resultsRef` to `record-structurer`, which reads the text through a
  paged reader. `sidecar_read` is
  that paged reader: it serves a transcription's `transcription`, and one full-text hit's
  `textDocument` through `results/<file>#<hit id>` (`#hits` lists the hits), and refuses
  every other `results/` sidecar (its spec §7), so no reader was added here.
