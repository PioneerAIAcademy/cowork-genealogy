# `research_append` — research.json section writer — Spec

> **Status:** New (2026-06-19). The broader sibling of the **shipped**
> `research_log_append` (`research-log-editor-spec.md`). That tool owns the one
> append-only section (`log[]` + its sidecars); this one owns the **other**
> mutable `research.json` sections — sources, assertions, person_evidence,
> questions, plans, conflicts, hypotheses, timelines, localities,
> namesakes. It is the single largest remaining hand-edited-JSON surface in the
> skill catalog and the home for the state-coupling invariants the
> skill-determinism audit surfaced.
> The log was split out and shipped first because of its two-file atomic write +
> sidecar integrity; the machinery it proved (id assignment, validate-before-
> persist, atomic write, compact return) is reused wholesale here.

```
research_append({ projectPath, section, op, entry | entryId + fields }) -> compact summary
research_append({ projectPath, ops, sourceDescription? })              -> compact summary (composite)
```

One tool with a `section` + `op` discriminator. The LLM supplies the analytical
content (the assertion's value, the conflict's weighing, the question text); the
tool assigns the section's id, enforces the schema and the cross-field invariants,
preserves the supersede-not-delete rule structurally, and does the validate-before-
persist atomic write.

> **Rev. 2 (2026-07-11, record-extraction consolidation D1/D2):** the batch form
> gained the **composite persist** — `sourceDescription` creates the tree
> `S` entry in the same call (§3.4), sources appends must reference a real `S`
> (§3.4), assertion `source_id` is auto-stamped (§3.4), the persona/record-id
> matrix is enforced against the log entry's sidecar (§3.5), `standard_place` is
> resolved sidecar-first with a country-contradiction guard (§3.6), and batch
> failures echo `opsReceived` (§3.3). When the composite creates an `S` entry,
> the tool writes **tree.gedcomx.json and research.json together** (§4) — the
> one exception to "only research.json is written."
>
> **Rev. 3 (2026-07-12, extractor state diet):** the tool now **auto-detects
> source reuse** (§3.4.1): when a batch's assertion appends cite a `record_id`
> an existing research source already covers, the sources append is converted
> to an update of that source (same repository) or its existing `S` entry is
> reused (different repository) — the caller no longer reads `research.json`
> to decide. The decision is echoed as `sourceReuse` (§3.2).
>
> **Rev. 4 (2026-07-13, D2 auto-fill scoping):** the §3.5 `record_persona_id`
> auto-fill is scoped — `primaryId` is stamped only when the stamp cannot be
> wrong (single-persona record, or a batch whose assertion appends all share
> one `record_id` and one `record_role`); a multi-persona record in a
> multi-role batch with omitted personas is now a **hard error** instead of a
> silent focus-persona stamp on other personas' assertions.

---

## 1. Why this exists

Per [`research-schema-spec.md` §"4. Ownership Table"](research-schema-spec.md#4-ownership-table): *"Append-only sections (`log`) are never
rewritten. All other sections allow field updates but skills must preserve IDs and
never delete entries."* Today every one of
those "all other sections" is written **by hand** across ~8 skills, each ending in
the re-serialize-and-revalidate loop this tool direction exists to kill:

- **Id allocation by hand** — every section uses a prefix + next-number id
  (`src_`, `a_`, `pe_`, `q_`, `pl_`, `pli_`, `c_`, `h_`, `t_`); the LLM
  computes "next available" and can collide or skip.
- **Supersede-not-delete is prose, not structure** — `person_evidence` revision
  sets `superseded_by` on the old entry ([`research-schema-spec.md` §"5.7 `person_evidence`"](research-schema-spec.md#57-person_evidence)); a stray
  delete breaks the audit trail. Only a tool can make it structural.
- **Cross-field invariants are prose the LLM must remember** — and the validator
  already hard-fails on them after the fact: `search_stop` requires
  `log_entry_ids` non-empty and `stop_criteria` non-null when `stopped_because` is a stop-gate value
  (`validateResearch`);
  a fact conflict needs ≥2 `competing_assertion_ids`,
  identity ≥1 (`validateResearch`, the `"fact conflict requires at least 2
  competing_assertion_ids"` check); a `ruled_out` hypothesis needs
  `ruled_out_reason` (`validateResearch`, the `"ruled_out is true but
  ruled_out_reason is missing"` check). Enforcing these *before* the write
  turns "validation failure, fix, re-serialize" into "rejected with a clear error,
  nothing written."
- **Multi-entry / multi-file writes re-serialize large JSON** — `record-extraction`
  (since retired) wrote a source + many assertions and was told to "write first persona, then
  Edit-append the rest" — the same large-JSON failure mode the log tool removed.

---

## 2. Evidence base (seen directly)

| Fact | Source |
|------|--------|
| Section ownership + mutability table (mutable sections are never deleted from; how an entry is retired depends on the section) | [`research-schema-spec.md` §"4. Ownership Table"](research-schema-spec.md#4-ownership-table) |
| Only `log` is append-only; all other sections allow field updates, preserve ids, never delete | [`research-schema-spec.md` §"4. Ownership Table"](research-schema-spec.md#4-ownership-table); [§"5.4 `log`"](research-schema-spec.md#54-log) |
| `person_evidence` revision sets `superseded_by`, never deletes | [`research-schema-spec.md` §"5.7 `person_evidence`"](research-schema-spec.md#57-person_evidence) |
| `plans`: re-plan creates a new plan, old one set `superseded`; search skills update only `items[].status` | [`research-schema-spec.md` §"4. Ownership Table"](research-schema-spec.md#4-ownership-table); [§"5.3 `plans`"](research-schema-spec.md#53-plans) |
| id prefixes per section | `src/validation/validator.ts` `ID_PREFIXES` (`src_/a_/pe_/q_/pl_/pli_/c_/h_/t_/loc_/ns_`) |
| Coupling invariants already validated post-hoc | `validateResearch`: search_stop (stop-gate `stopped_because` ⇒ `log_entry_ids` non-empty and `stop_criteria` non-null), conflict (`"fact conflict requires at least 2 competing_assertion_ids"`), hypothesis (`"ruled_out is true but ruled_out_reason is missing"`) |
| The shipped append template: id/timestamp assignment, validate-before-persist, atomic write, compact return, camelCase→snake_case | `src/tools/research-log-append.ts`, `research-log-editor-spec.md` |
| Shared write layer | `src/utils/project-io.ts` (`atomicWriteJson`), `src/validation/validator.ts` (`validateParsed`) |

---

## 3. The tool

```typescript
research_append({
  projectPath: string,
  section:
    | "sources" | "assertions" | "person_evidence"
    | "questions" | "plans" | "plan_items"
    | "conflicts" | "hypotheses" | "timelines"
    | "rejected_links" // update limited to its reason, §3.1
    | "proof_summaries" | "evaluations" | "localities"
    | "namesakes"   // namesakes: update limited to its updatableFields, §3.1
    | "hit_verdicts" // hit checked against its search and folded, §3.10; update limited, §3.1
    | "project",    // project: update-only singleton, §3.1
  op: "append" | "update",

  // op = "append": a new entry WITHOUT its id (the tool assigns the prefix id).
  entry?: object,

  // op = "update": target an existing entry by id and supply the fields to change.
  entryId?: string,          // e.g. "c_003" — must match `section`'s prefix
  fields?: object,           // shallow-merged onto the existing entry; ids immutable
  edits?: { field: "narrative_markdown" | "exhaustive_search_summary",
            old: string, new: string }[],   // proof_summaries update only, §3.9
  guideSection?: string,     // localities update only, §5.14: one guide section

  // plan_items append/update target their parent plan:
  planId?: string,           // required for section = "plan_items"

  // Composite persist (§3.4): create the tree.gedcomx.json S entry for this
  // call's single sources append op and stamp its gedcomx_source_description_id.
  sourceDescription?: { title: string, author?: string, url?: string },

  // Composite persist (§3.4.2): the structured verdict body for an
  // `evaluations` append. The tool writes it to
  // evaluations/<focus>-<target_id>-<short_iso>.json and stamps the entry's
  // file_path. Rejected alongside an explicit file_path, or on any other section.
  verdict?: Record<string, unknown>,

  // §3.6: default true — resolve standard_place for assertion appends that
  // carry a `place` but omit `standard_place` (sidecar copy first, then
  // geocoding). false skips only the geocoding lookup.
  resolveStandardPlace?: boolean,
})
```

camelCase at the boundary; the entry/fields are already the snake_case persisted
shape (the skill writes simplified project JSON directly). The tool renames any
camelCase convenience fields the same way `research_log_append` does.

### 3.1 Semantics

- **`append`** — assign the next `<prefix>NNN` id above the section's current max
  (max + 1, never count + 1), set any tool-owned timestamps (`created`), append to
  the section array (or, for `plan_items`, to `plans[planId].items`), validate,
  persist. Returns the assigned id.
- **`update`** — locate the entry by `entryId`, shallow-merge `fields`, **preserving
  the id and never removing the entry**. A status transition (e.g. a plan →
  `superseded`, a question → `resolved`) is an `update`. There is **no delete op** —
  the supersede-not-delete rule is structural ([`research-schema-spec.md` §"4. Ownership Table"](research-schema-spec.md#4-ownership-table)).
- **`update` on an `assertions` entry also rewrites the tree fact it minted.**
  When the op sets `place`, `standard_place`, `date` or `value`, every
  fact in `tree.gedcomx.json` carrying that assertion's `assertion_id` has the
  **same fields** rewritten, in this call's existing atomic composite persist —
  so `filesWritten` gains `tree.gedcomx.json` — except where a rule below leaves
  the fact alone, in which case only `research.json` is written. Seven rules bind:
  - **Membership is by backlink, never by guess.** A fact with no `assertion_id`
    is warned about (§5.3), not matched heuristically.
  - **The fact mirrors the assertion.** A field the assertion no longer asserts
    (`null`, absent, blank) is **deleted** from the fact rather than written as
    `null` — the tree schema types these `string` with no null branch.
    Membership is tested with `Object.hasOwn`, so `place: null` counts as a
    correction rather than being skipped.
  - **`value` is not written to an event fact.** `materialize_facts` never puts
    an assertion's `value` on an event-type fact, and neither does this:
    an assertion's `value` is a prose sentence, and a Birth fact's `value` is a
    qualifier. The mapping is shared with `materialize_facts` rather than
    restated, so the two cannot disagree about what minted the fact.
  - **It only changes what this assertion put there.** Each attribute is
    compared against the assertion's **pre-call** value. Equal, or absent on the
    fact, and it is rewritten; anything else was corroborated onto the fact by a
    *different* assertion (whose ref the fact still carries) or entered by hand,
    so it is left alone with a warning. Overwriting it would destroy another
    source's evidence silently.
  - **A malformed value is not a withdrawn one.** `validator.ts` does not
    type-check an assertion's `value`, so a non-string reaches here. Treated as
    "withdrawn" it would delete the fact's value; it is reported instead.
  - **It never fails the call, and never fabricates a place.** A rewrite that
    fails validation is rolled back and degrades to a warning, because writers
    block on call-introduced errors only (commit `7cd6a19b9`) and refusing here
    would refuse the assertion correction itself — the legitimate write. A
    resulting `place`/`standard_place` pair that contradicts on country clears
    the fact's `standard_place` and warns, matching `tree_edit`.
  - **One more advisory, non-blocking.** A rewritten fact marked `primary` is a
    concluded value a proof summary may cite, so it is named, unless §5.16 clears
    that fact's `primary` in the same call, which reports it instead. A `place` corrected
    without its `standard_place` no longer keeps the old value: §3.6 re-resolves
    it on the update, or clears it, before the rewrite runs.

  This is a **write, not a refusal**, deliberately: see
  `tree-materialization-spec.md` §4.4 for why ADR-0011's write-boundary-refusal
  default does not apply and what ADR-0009 constraint 6 rules out.
- **`update` on a singleton section** — `project` and `researcher_profile` are each
  one object, not a list, so neither has an id or an `append`: `op:"update"`
  shallow-merges `fields` (restricted to that section's `allowedFields`) onto the
  object. The return's `entryId` echoes the section name.

  `project` allows `status`, `objective`, `title` and `subject_person_ids`, and
  stamps `project.updated` (iso_date). `proof-conclusion` sets
  `status: "completed"` here; `init-project` writes the other three at creation.
  **`title` and `subject_person_ids` are set-once** — legal while the current
  value is absent or empty (`""` for a string, `[]` for a list), refused once
  non-empty, and fixed for the life of the project. `status` is not, and neither
  is `objective`: the main conversation rewrites it when the user asks, and the
  plugin hook denies that write to every subagent (lead ruling 2026-10-29).

  `researcher_profile` allows `experience_level`, `subscriptions`,
  `narration_guidance` and `intended_audience`, stamps **nothing** (its schema is
  `additionalProperties: false` with no timestamp field), and is **not**
  set-once — a researcher who picked the wrong experience level needs a route
  that is not starting the project over. `project_create` seeds it on every
  create (`HOUSE_RESEARCHER_PROFILE`: the fixed house default, never a claim about
  the researcher). It is also the one section created **on first write when
  absent**: the schema makes it optional, so a project created before that seed
  gets the object when a caller first writes a field. It is created right after
  `project`, so an agent paging a long `research.json` finds it near the top. An
  existing document is not reordered, and the Postgres store keeps no key order.

  Making another field settable later = extend that section's `allowedFields`.

  > **The refusal names no file-edit route.** It once told the caller to edit
  > `research.json` directly, which a website researcher cannot do: they have no
  > file access, and the agent's raw writes are blocked. That is why `objective`
  > left the set-once list. The two fields that remain are fixed for the life of
  > the project, and the refusal says so.
- **`update` on a list section that declares `updatableFields`** — the section's
  config may name the only fields an `update` may set. An update setting any
  other field is refused (op-indexed in a batch) and nothing is written, in the
  singleton's wording:
  `field(s) not updatable on '<section>': <fields> (allowed: <list>)`. An `id`
  equal to the entry's own passes; a different one is refused, as on every
  section. Three list sections declare it. `rejected_links` names only
  `reason`: a rejection is never re-pointed, and `researcher_words` is a record
  (§5). `namesakes` names `name`,
  `place`, `time_period`, `record_ids`, `log_entry_ids` and `notes`: a row is
  never re-pointed to another `person_id`, and having no `status` or
  `superseded_by` it is never retired either. `hit_verdicts` names `verdict`,
  `new_vital_info` and `rationale`: a verdict is never re-pointed to another
  search, hit or person (§3.10). A section without the list keeps the default,
  every field but `id` updatable.

### 3.2 Return value (compact — never echoes the section)

```typescript
{
  ok: true,
  section: string,
  op: "append" | "update",
  entryId: string,                 // assigned (append) or echoed (update)
  sourceDescriptionId?: string,    // the S id, when sourceDescription created one (§3.4)
  sourceReuse?: {                  // §3.4.1 — echoed whenever reuse detection engaged
    action: "created" | "updated_existing" | "new_source_reused_s",
    srcId: string,                 // the research source written (existing or newly assigned)
    sId: string | null,            // the tree S entry the source cites
  },
  resolvedPlaces?: [{ place, standardPlace, source: "sidecar" | "geocoded" }], // §3.6
  unresolvedPlaces?: string[],     // §3.6 — each place looked up and left with no standard_place
  skippedDerivedLinks?: string[],  // §5.13 — derived rows a gate refused, rolled back
  filesWritten: ["research.json"], // + "tree.gedcomx.json" first, when §3.4 wrote the S
                                   //   entry or §3.1's assertion-update rewrote a fact
  validation: { valid: true, warnings: string[] },
}
// on failure: { ok: false, errors: string[] } — nothing written
```

**One `person_evidence` append can produce several `results[]` rows.** A link
claims its whole record entry (§5.13), so the tool writes that entry's other
one-party rows in the same call and each gets its own `results[i]`, in the order
written, after the caller's own. A caller that assumed `results.length ===
ops.length` will miscount. Rows a gate refused are **not** in `results` — they
were rolled back — and are named in `skippedDerivedLinks` instead.

A `hit_verdicts` append that §3.10 folds into an update of an existing row
returns `op: "update"` and that row's `entryId`, and a warning naming the row; in
a batch, its `results[i]` carries `op: "update"`.

`validation.warnings` carries non-blocking advisories: `standard_place` that
could not be resolved (§3.6), tree-heal notes, an already-`exhaustive_declared`
no-op, and the write-boundary advisories of §5.1–§5.7 (sources without
assertions, tree-encoding completion, a corrected assertion with no linked fact,
a transcription without a page, unsourced timeline events, a namesake row over
untied links, a narrative over its vehicle's word budget).

### 3.3 Batch form (`ops`) — persist a whole record in one call

> **Batching cuts round-trips, not generation time.** Measured on a real
> session: a correctly batched 45-entry `research_append` still cost ~60–90 s of
> raw token streaming, because wall-clock is linear in output tokens emitted
> (~57 tok/s, intercept ≈ 2 s) and a batch emits the same tokens in one turn
> instead of many. Batching removes turn overhead and validation round-trips; it
> does not make the model write less. A skill that is slow because it
> deliberates or narrates at length is not fixed by batching its writes — that
> is a prose-volume problem (`docs/specs/unit-test-spec.md`, "Out of v1 scope" —
> skill-body length).

To persist many entries at once (e.g. a record's source + every assertion + its
person-evidence links), pass an optional `ops` array instead of the top-level
`section`/`op`/`entry`/`entryId`/`fields`/`edits`/`planId` (which are ignored when `ops`
is present). Each op is the same per-op shape the single form takes:

```typescript
research_append({
  projectPath,
  sourceDescription: { title: "1850 U.S. Federal Census" },       // §3.4 — creates the tree S entry
  ops: [
    { section: "sources",         op: "append", entry: {...} },
    { section: "assertions",      op: "append", entry: {...} },   // one op per assertion/persona
    { section: "person_evidence", op: "append", entry: {...} },   // one op per link
    { section: "assertions",      op: "update", entryId: "a_012", fields: {...} },
    { section: "proof_summaries", op: "update", entryId: "ps_001", edits: [{ field, old, new }] },  // §3.9; `edits` sits beside `fields` on an op
    { section: "plan_items",      op: "append", entry: {...}, planId: "pl_003" },  // the parent plan's OWN id, never a hard-coded pl_001
  ],
})
// → { ok: true, results: [{ section, op, entryId }, ...], sourceDescriptionId?,
//     resolvedPlaces?, closingSentence?, next?, filesWritten, validation }
// on failure: { ok: false, errors: ["ops[<i>]: <msg>"], opsReceived: N } — nothing written
```

**Closing the project (`utils/completion-close.ts`).** A call that moves
`project.status` to `completed` returns `closingSentence`, the sentence that ends
the researcher's part of proof-conclusion's reply ("This research is finished. If
you'd like a second opinion on it, just ask.", with "finished for now" when a
question's `search_stop.not_reached` names a source), and a `next` saying where
it goes. A call that resolves the last open question and leaves the project
`active` returns a `next` naming the completing call, unless the delegation
passed `newQuestion: yes`. No other call gets it: every agent stamps
`project.updated`, and only proof-conclusion may complete a project. Both forms of the call carry them. On Haiku 5.5
proof-conclusion left out the sentence or left the project `active` in 6 of 78
baseline runs; with these, 0 of 78 in the next full run and 2 of 40 over ten
runs of four tests. The tool hands over that sentence only:
three larger hand-overs (the reply's ending as a template, built from a
paragraph the agent sent, and the whole reply) were measured and removed,
because the agent then dropped the `---` line it otherwise writes itself
(kept in 44 of 51 baseline runs, and in 43 of 78, 17 of 31 and 21 of 29).

The completing call's `next` carries two more things. It names the three words
kept out of the researcher's part (proof, GPS, exhaustive): `exhaustive` reached
it in 6 of 60 completing runs of `ut_proof_conclusion_rt4` and `_d7g`, and in 0
of 20 with the sentence. And when a current proof summary is `probable`,
`possible` or `not_proved` with a `shortfall` other than `conflict`, it opens
with the caller line to write, `What would advance the tier: <record>, a search
research-plan would plan.` Without it `_rt4` named research-plan in 0 of 10
runs; asked for at the end of `next`, 6 of 10; leading it, 15 of 20.

Semantics — heterogeneous ops chosen over a homogeneous `entries` array because the
skills' natural unit of work (one record / household / plan) spans multiple sections,
and the single-call form already dispatches per-op on `section`, so heterogeneity is
no more expensive (decision from the e2e research-runtime speedup review, §6 Q1):

- **All-or-nothing.** Every op is applied to one in-memory `research`, the **whole
  document is validated once**, and `research.json` is written **once**. Any op's
  precondition failure (§5) or a final validation failure writes **nothing** and
  returns `{ ok: false, errors }`. `research.json` is byte-identical after a failed
  batch, whichever check refused it.
- **Every op's errors, indexed, plus `opsReceived`.** A batch that fails reports
  **every** failing op, not the first, so the caller fixes what is named and
  resubmits once. A precondition failure on op *i* (an `applyOne` check — bad
  section, missing field, the §5 invariants enforced in-loop — or a §3.4/§3.5/§3.6
  pre-pass check, which collects every failing op at once) returns its message(s)
  prefixed `ops[<i>]: …`, in op order, so the caller can fix exactly the named rows
  and resubmit the identical batch otherwise.
  - **The ops after the first failure are judged without the failed ones.** An op
    that fails leaves no trace: each later op, and the whole-document check, sees
    the document as it would stand with the failed ops left out, and starts from the
    document as the call found it, not from what the first pass did to it. `applyOne`
    mutates the document in place and most of its refusals come after the entry is
    already in it, so each op is applied to a copy of the one section it writes and
    the copy is kept only when the op holds. No dependency between ops is tracked
    and none is skipped, so an op can fail only because an earlier one did.
  - **One line leads the errors and says what to do with the rest.** When an op
    follows the first failure, or the document check reports an error on an op that
    held (a failure on the last op can leave an earlier op's plan empty), the first
    error is: `Fix the earliest failure first (ops[<i>]) and send the batch again.
    The rest of the batch was checked, and the document validated, without the
    failed ops applied, so an error listed after it may only follow from an earlier
    one and go away once that is fixed, and an op that passed here may still fail
    then.` It leads because a caller that fixes every line at once edits ops that
    were never wrong. It is absent for a single op, and for a failure on the last op
    that leaves nothing else wrong.
  - **A failed append keeps its id.** Ids are the highest in the section plus one, so
    a failed append that was simply skipped would hand its id to the next append, and
    every message that names an id would name the wrong one. The id a failed append
    would have taken is reserved for the ops after it, so a later append gets the id
    it would have had once the failed op is fixed. A reference to the failed op's own
    id is still refused as missing, since no entry has it. A failed update takes none.
  - **The whole-document checks run on the ops that applied**, when at least one
    did: the misrouted-items message (§5), the namesake cap (§5) and the
    call-introduced validation, each finding labelled with its op's own index in
    the batch. A plan that a refused `plan_items` op named is not reported as
    misrouted: it is empty because that op was refused. A failure caught only by the
    **final whole-document validation** is mapped back to the op that touched the
    offending entry when possible (`ops[<i>]: research.json/…`), and keeps its bare
    `research.json/…` path when no op in the batch touched it.
  - **The list is bounded.** Lines that say the same thing about different ops and
    differ only in the `ops[<i>]:` prefix become one line naming the ops
    (`ops[3], ops[7]: …`). The error text, apart from the leading line and the
    worked examples, is capped at 8,000 characters: every distinct message is kept
    in order up to the cap, the first always, and one last line says how many more
    error messages, and on how many more failing ops, are not listed, and that they
    are listed in full once the earlier ones are fixed. A batch built by code can
    break one rule in every op, an extraction of sixty assertions was 129 KB of
    errors, and `extraction_append` returns the list twice, so the cap keeps a refused
    answer far under the 50,000 characters at which Claude Code saves a result to a
    file. The lane gate's list is collapsed the same way.
  - **An op that cannot be checked does not hide the rest.** The first failing op's
    errors always come back. An op that throws, rather than being refused, is listed
    as `ops[<i>]: could not be checked: <message>` and the ops after it are still
    judged. An update whose `entryId` is not a string is refused where it is read
    (§8), not left to throw. If the document check itself throws, the call returns
    the first failure alone.
  - **A caller that reads only `ok`** (the whole-batch attempts in `extraction_append`
    that retry op by op on a refusal) passes `firstFailureOnly` in the options object,
    never in the tool input. The call then reports the first failing op alone and
    makes no second pass, which is a pass over a copy of the document whose answer
    would be thrown away.

  Every batch failure additionally echoes `opsReceived: N` — the number of ops the
  tool received — so a retry that silently dropped ops (or a transport-side
  truncation) is detectable by comparing against the batch the caller believes it
  sent.
- **Intra-batch id assignment.** Ids are assigned in array order, each scanning the
  live in-memory document, so consecutive appends to a section get consecutive ids.
  A later op **may reference an id created by an earlier op** via that id's
  predictable `<prefix>NNN` (e.g. append the source as op #1, then an assertion op
  carries `source_id: "src_001"`). A later op **may NOT `update`** an id created
  earlier in the same batch — `append` assigns the id internally, so it cannot be
  named for an in-batch update; do that update in a follow-up call.
- **No-op ops** (e.g. re-declaring an already-exhaustive question) do not mutate; a
  batch of only no-ops writes nothing (`filesWritten: []`). `results` still echoes a
  row for every op (no-ops included), and any per-op no-op note is surfaced in
  `validation.warnings`; the `results` rows do not themselves flag which op was a no-op.
- **One source per `person_evidence` call.** A call whose `person_evidence`
  **append** ops link assertions from more than one source is refused before
  `prepareOps`, and writes nothing. The source is the assertion's `source_id`, else
  its `record_id` compared bare (`capSource`; the schema requires `source_id`, so the
  fallback serves only a document that fails it), so a document that keeps each party
  on its own record id (groom and bride) is one source. The message lists each
  source with its op indices. Not counted: `person_evidence` `update` ops, an
  assertion not in `research.json` before the call (including one the same call
  appends), and extraction_append's attachment links (`attachmentLink`, §11.8).
  Measured before the rule, over the person-evidence agent's e2e calls since
  2026-09-10: 87 of 191 spanned sources; 55% of those were refused against 33% of
  single-source calls, and in all 48 refused ones the failing op sat in one source,
  so 1,045 links from error-free sources were discarded with it. All-or-nothing is
  kept within the call; committing a batch source by source is not done. One
  consequence for §5's namesake occupation tie: two sources' links can no longer be
  appended in one call, so a link that cannot vouch in its own call is reached
  through `update` raises (`research-append-namesake.test.ts` C7).
- **Section invariants (§5) hold across the batch** — e.g. two `append`s of an active
  plan for the same question in one batch are rejected at the second op, because the
  first is already in the live `research.plans` when the second's invariant runs.

The **persisted shape is byte-identical** to the single-op form; `ops` changes only
the number of write calls (the reason batching is low-risk). One exception, added
with the plan rules in §5: a `plans` append is **not** legal on its own, because
its plan must end the call carrying an item, so for that one section the batch
form, or the plan form that converts into it (§3.3.1), is the shape rather than a
convenience.

**Stringified-argument tolerance.** The model occasionally serializes a large or
deeply nested argument as a JSON **string** rather than inline JSON — the ~25 KB
`ops` batch of a full record is exactly the size that triggers it. Because the input
schema declares `ops` as an array and `entry`/`fields` as objects, a string value is
unambiguously a mis-serialization. The tool therefore JSON-parses a string-valued
`ops`/`entry`/`fields`/`edits` before any shape check (`src/utils/coerce-json-arg.ts`), **once**:
a string that is still a string after that decode (a batch stringified twice) is not
recovered and is refused, and the assertion guard of a direct caller judges that same
decode, so it cannot read as an empty list a batch that the tool then applies. Only top-level arguments are decoded: an `edits` string inside an `ops` item is refused as not an array. An
unparseable string falls through to the normal, specific error (e.g. ``` `ops` must
be a non-empty array ```). For a string `ops` that will not parse, that error also
says why: the engine's own parse message, and an offset where that message holds no
position (`jsonParseFailure`, a sibling of `coerceJsonArg`, which keeps its signature
for the other tools that share it). This is not a supported call form — callers should still
pass real JSON — but it stops a correct-but-stringified batch from being rejected and
driving the model into a slow one-op-per-call fallback (the root cause of the
`record-extraction` eval wall-clock timeouts, 2026-06-30). `tree_edit` applies the
same tolerance to its `ops` and single-op nested objects (and to
`sourceDescription` here).

### 3.3.1 Flat ops and the plan form — two inputs that convert into the batch

Haiku 5.5 miscounts closing brackets in a long `ops` batch whose payload sits one
level down in `entry`/`fields`, and in one that repeats `section`/`op`/`planId` on
every item. Claude Code streams tool input unchecked (`eager_input_streaming`), so
the malformed call is refused before the tool sees it and the agent rewrites it
whole. Two input forms remove those shapes. Both convert into the
canonical batch before anything reads the call (`src/tools/research-append-forms.ts`),
so validation, the all-or-nothing write and every refusal are the batch's.

- **Flat op.** Any key on an op other than `section`, `op`, `entry`, `entryId`,
  `fields`, `edits`, `guideSection`, `surveyRef` and `planId` is payload: it moves
  under `entry` on an `append` and under `fields` on an `update`. The call's own
  arguments (`projectPath`, `resolveStandardPlace`, `sourceDescription`) are never
  payload: sent on an op they stay there, unread, as before. The call's `verdict`
  argument is not among them, because `verdict` is also a required field of
  `hit_verdicts` and `evaluations` entries, so on an op it is payload. An op carrying
  payload both ways is refused (`ops[i]: carries both …`), writing nothing.
  Measured over 503 committed run logs (31,384 batch ops), 41 ops carried keys
  beside their wrapper: 24 `resolveStandardPlace` (excluded above), 13
  `superseded_by` on calls refused for other reasons, and 4 stray note keys. So the
  refusal changes the outcome of at most those 4. An op
  with no payload keys, or whose `op` is neither value, is left for the batch's
  own checks. No research.json entry has a top-level field with one of those nine
  names, so no payload key is ever read as an op key. Wrapped ops are unchanged,
  and a batch may mix both.
- **Plan form.** `plan` (the plans entry) and `planItems` (its items, in sequence
  order) in place of `ops` or `section`, never beside them. It becomes the
  `plans` append followed by one `plan_items` append per item. Each item's
  `planId` is the id the plan is about to get, `nextResearchId(research.plans, "pl_")`,
  read under the project lock, so the caller never predicts it. `fallback_for`
  still names the primary's predicted `pli_` id. A refusal is re-addressed: an
  `ops[0]` prefix reads `plan`, `ops[k]` reads `planItems[k-1]`, and `opsReceived`
  is dropped. A whole-document error keeps its document path
  (`plans[N]/items[k]`), whose `k` is the item's `planItems` index.

The same conversion is mirrored in three other readers of the call:
- the plugin hook (`guard_project_files.py`, `_ops`), whose ownership gates read
  `entry`/`fields`;
- the eval harness (`eval/harness/harness/research_append_ops.py`), which the
  validators, the guardrail checks (`skill_invocation.py`) and the replay
  (`replay.py`) all read through;
- the beta worker's write record (`apps/server/proto/worker/writer_record.py`),
  which records a plan-form write as `plans,plan_items`.

A flat payload sent both ways is merged in the hook and the harness rather than
refused, so a gate sees every field the call carries.

### 3.4 Composite persist (`sourceDescription`) — D1

The extraction unit of work is one record = one tree `S` entry + one
research source + N assertions. The composite makes that ONE call — the tool, not
the model, owns every id and every cross-file link (decision D1 of the
record-extraction consolidation; see
`docs/record-extraction-consolidation-closing-report.md`).

- **`sourceDescription: { title, author?, url? }`** (camelCase param; the payload
  keys are exactly the simplified-GedcomX `S`-entry fields). When present, the call
  must contain **exactly one** `sources` append op. The tool allocates the next `S`
  id via the shared allocator (`utils/gedcomx-ids.ts` `nextId` — the same one
  `tree_edit` and the merge core use), appends the `S` entry to the in-memory tree,
  and **stamps the sources op's `gedcomx_source_description_id` itself**. The
  assigned id is echoed as `sourceDescriptionId`. Unknown keys, a missing/empty
  `title`, zero or 2+ sources append ops, or a sources op that *also* carries its
  own `gedcomx_source_description_id` are all rejected (use one mechanism, never
  both).
- **Reuse-or-create precondition.** Every `sources` append op must EITHER be the
  one `sourceDescription` stamps OR carry a `gedcomx_source_description_id` that
  already exists in `tree.gedcomx.json` — the multi-repository reuse pattern
  (`research-schema-spec.md` §"Multiple research sources can reference the same
  `gedcomx_source_description_id`", and the credited tree-source dedup). A
  dangling/predicted `S` is rejected **as a research_append precondition with an
  op-indexed, actionable error** ("pass `sourceDescription` to create it, or
  reference an existing S id") — deliberately NOT a new rule in the shared document
  validator, which is op-blind and would fail existing valid projects. (The
  validator's existing cross-file dangling-ref check remains the backstop.)
- **`source_id` auto-stamp.** When a call contains exactly one `sources` append op,
  every `assertions` append op that omits `source_id` (absent or null) is stamped
  with that source's assigned id — computed deterministically before the apply
  loop, no placeholder syntax, no model-side `src_NNN` prediction. An explicitly
  supplied `source_id` always wins (rare multi-source batches). Calls with zero or
  2+ sources append ops auto-stamp nothing: assertion `source_id` requirements are
  exactly as before.
- **`weighed_log_entry_ids` stamp (conflicts, step mode section E).** A conflict
  write that sends `weighed_log_entry_ids` declares that its analysis found nothing
  left to search; whether a decisive record is still unsearched cannot be read from
  the documents, so only that declaration says it. On an entry left `unresolved`,
  the tool replaces the sent value with `conflictCoverageLogIds` — every log entry
  of every question the conflict blocks, including a closing upload matched to its
  hand-off by URL, which an agent's own list misses. The field is refused on a write
  with no non-blank `independence_analysis` (the ladder's `isAnalysed`) and when the
  coverage set is empty (the conflict blocks no question, or nothing it blocks has been searched), and removed
  by an analysis write (one carrying `independence_analysis`) that does not send it and by any write that leaves the
  conflict settled, so a stale declaration cannot end the research on evidence that
  has moved. A write carrying neither leaves it as it was.
- **`search_stop.log_entry_ids` stamp (questions).** A question write that sets
  `search_stop` with a non-null `stopped_because` gets `log_entry_ids` filled with every entry the question owns
  (`questionOwnedLogEntries`: the entries on every plan's items, superseded plans
  included, and each upload closing one of their hand-offs), in log order, followed
  by any other entry the caller cited, such as an ad-hoc search logged with no plan
  item. Another question's entries are never added. A write that does not set
  `search_stop`, or clears it (`stopped_because: null`), leaves the list as sent. The caller's list only ever grows: a
  research-exhaustiveness decline in `ut_research_exhaustiveness_001` listed only the
  active plan's entries in 4 of 5 runs (`make eval-health`, 2026-11-26), though the
  agent body asks for every plan's.
- **Scope: `S` entry only.** The composite's tree write is
  limited to the source-description `S` entry — `research_append` **owns S-entry
  creation** but never writes names or relationships into `tree.gedcomx.json`,
  and never AUTHORS a fact. It does rewrite the attributes of a fact that already
  carries the corrected assertion's `assertion_id` (§3.1), which is a different
  op from this one and adds nothing to the tree.
  Evidence facts materialize onto tree persons separately, at
  identity-link time, via **`materialize_facts`** (the fact writer), which reads
  the assertions this call persisted and stamps each fact with a provenance ref
  that resolves through the `S` id created here. See `research-schema-spec.md` §8,
  "tree.gedcomx.json update timing" (the two-layer rule).

### 3.4.1 Source-reuse auto-detection

The reuse decision used to live in the caller's head: the record-extractor
agent read `research.json` up front, matched the record against existing
sources, and chose between append/update/S-reuse by prose rule. That read is
exactly the per-delegation project-file re-read the extractor state diet
removes, so the decision moves into the tool — which already holds both
documents in memory at this point.

**When it engages.** All of: the call is a batch (`ops`); the batch contains
**exactly one** `sources` append op; that op does **not** carry an explicit
`gedcomx_source_description_id` (a caller-supplied id keeps today's verified-
reuse semantics, §3.4 — detection is bypassed and no `sourceReuse` is echoed);
and the batch contains at least one `assertions` append op with a non-empty
`record_id`. Alternatively, when the batch has **zero** assertions append ops
and at least one assertions **update** op whose pre-call target carries a
`record_id` (skipping any update whose `fields` sets `source_id`), the update
targets' `record_id`s are used instead. Batches with ≥1 assertions append are
never mixed with update-derived keys. Batches with zero or 2+ sources append
ops, single-op calls, and sources-only batches are untouched.

**Matching.** The batch's distinct assertion `record_id`s are canonicalized
via `arkToBareId` (the same ARK normalization §3.5 uses, so resolver-URL,
bare-ARK, and type-prefixed forms of one record compare equal; non-ARK ids —
`ancestry:…`, `capture:…` — compare verbatim). Existing assertions in
`research.assertions` whose canonicalized `record_id` matches any of them name
the **matched sources** (via their `source_id`), kept in `research.sources`
array order. Repositories compare by normalized exact match (trim +
casefold).

**Decision (deterministic, first match wins):**

1. **Same repository** — a matched source whose normalized `repository`
   equals the sources op's → the append is **converted to an update** of that
   `src_` (the provided source fields shallow-merged onto it; the existing
   `gedcomx_source_description_id` is kept), every assertions append op that
   omits `source_id` is stamped with the existing `src_` id, and **no `S` is
   created** — a supplied `sourceDescription` is ignored (not validated).
   The source keeps its stored `log_entry_id`, the first acquisition's; one
   with none takes this call's (lead, 2026-09-02).
   Echo: `action: "updated_existing"`.
2. **Different repository** — matched sources exist but none share the
   repository → the new `src_` is created as asked, but its
   `gedcomx_source_description_id` is stamped from the **first** matched
   source (sources-array order) and the `S`-create is skipped even when
   `sourceDescription` was supplied (ignored, not validated). Echo:
   `action: "new_source_reused_s"`. (Fallback: a legacy matched source with
   no `S` id falls through to path 3.)
3. **No matched source** — current §3.4 behavior (create the `S` via
   `sourceDescription`). Echo: `action: "created"`.

`sourceReuse.srcId` is the research source the batch wrote (the existing id
for path 1; the deterministic next `src_NNN` for paths 2–3), `sourceReuse.sId`
the tree `S` entry it cites. In paths 1–2 nothing touches the tree, so the
call is a research-only write (`filesWritten: ["research.json"]`, no
`sourceDescriptionId`). The §3.4 reuse-or-create precondition still backstops
path 2: a stamped `S` id must exist in the tree or the batch is rejected
op-indexed. A fold makes re-extracting the *source* safe; it does not license a
second copy of an extracted *assertion* — §3.4.3.

**Accepted residual (path 2, updates-only).** When an updates-only batch
matches a different-repository source, `new_source_reused_s` still creates an
uncited `src_` (no new `S`). This is the same as the append path; no refusal is
added.

### 3.4.2 Composite persist (`verdict`) — evaluations sidecar

`evaluations[].file_path` is the same design as `log[].results_ref`: research.json
holds a pointer, and the payload lives in a sidecar only the host writes
(`results-staging.ts` is the precedent). The verdict body is large, structured, and
would bloat every whole-file read of research.json — which is exactly what the
orchestrator state diet is trying to shrink — so it does not go inline the way
`proof_summaries.narrative_markdown` does.

On an `evaluations` append carrying a top-level `verdict`, the tool:

1. derives `evaluations/<focus>-<target_id>-<short_iso>.json` from the entry's
   `focus`, `target_id` and `timestamp` (colons replaced for filesystem safety),
2. stamps that path onto the entry as `file_path`,
3. writes the sidecar **after** whole-document validation passes and **before** the
   research.json commit, creating `evaluations/` as needed.

Ordering matters in both directions: a rejected call leaves no orphan verdict file,
and a persisted pointer never names a file that does not exist. Doing it in one call
is what makes a dangling `file_path` structurally impossible rather than merely
unlikely — the failure mode the agent-writes-it-itself design could not rule out.

Rejected: `verdict` together with an explicit `entry.file_path` (ambiguous
ownership), `verdict` on any section other than `evaluations`, `verdict` spanning
more than one evaluations append in a batch, and an entry missing the `focus` /
`target_id` the filename is derived from.

The consumer is the `gps-mentor` agent, which holds no filesystem write tool; see
`docs/specs/gps-mentor-agent-spec.md` §8.

### 3.4.3 Re-extraction guard — one pass writes a fact once

§3.4.1 folds a re-extracted record's `sources` append onto the existing source, which
makes re-running an extraction safe for the *source*. It did nothing for the
assertions: a second pass appended a full second set, and in this domain a duplicated
assertion reads as **independent corroboration** — the failure a proof conclusion
cannot see. The D17 live run (2026-09-23, `docs/plan/search-agent-prototype.md`) wrote
one record three times onto one `src_`: the killed attempt's write committed after its
worker died, the resumed turn re-delegated and wrote again, and every batch took the
`updated_existing` fold. `record-extractor.md` (since retired) said "never a second assertion
for the same fact"; this makes it a precondition (ADR-0011).

**When it engages.** Only on a batch that **re-persists a record already persisted on
the same source** — §3.4.1 returned `sourceReuse.action: "updated_existing"`. That shape
is what a re-extraction is: the extractor re-sends the whole record, source included.
A later call that appends one more fact to an extracted record (a second parentage
"son of Charlotte" after "son of John") re-sends no source and is never compared, nor
is a §3.4.1 path-2 different-repository batch, nor a batch whose sources op names an
explicit `gedcomx_source_description_id` (detection bypassed). An updates-only batch
that returns `updated_existing` carries no assertions append ops, so §3.4.3 has no
appends to compare and does not engage.

**Retired assertions are not compared.** An assertion with a non-null
`superseded_by`, or one this same batch retires (an `assertions` update setting only
`superseded_by`/`superseded_reason`), is no longer the record's reading, so a fresh
copy of its fact is not a duplicate. That is what lets `extraction_append`'s
re-extraction (§11.6.1) land on the same source and log entry.

**The key.** In such a batch, an `assertions` append is refused, op-indexed, when an
assertion in the **pre-call** document shares its (`source_id`,
`arkToBareId(record_id)`, `log_entry_id`, person, canonical `fact_type`):

- **person** is `record_persona_id` when set, else `record_role`;
- **canonical `fact_type`** is the §3.7 alias fold (`FACT_TYPE_ALIASES`), so `Birth`
  and `birthplace` both key as `birth`;
- **`log_entry_id`** scopes the key to one logged pass. A re-run that reuses its log
  entry — a resumed or re-delegated extractor, D17's shape — collides. A pass logged
  under its own entry does not, which is what lets an `image_transcribe` reading that
  disagrees with the index be recorded as a second, conflicting assertion rather than
  overwrite it — **when the caller logs the image pass separately**, which nothing
  enforces today.

`source_id` is read after every stamping step, and the guard runs after the D2 persona
auto-fill, so it compares the values the write would persist. It lives in
`reextractionKey` / `reextractionCollisions` (`src/tools/research-append.ts`).

**What it deliberately does not compare.** Batch-internal pairs: two `birth`
assertions in one pass, a date and a place, are ordinary extraction — so a batch that
repeats its own ops is not caught either. Values: a re-run re-decides its wording
(D17's first copy split facts differently from the other two; the prototype plan
measured a content key matching 0 of 86 re-decided assertions), so a value key misses
the duplicate this exists for. `record_role: "absent"`: negative evidence names no
persona, so its key cannot tell two absent people apart.

**Accepted costs (lead ruling 2026-09-23: a new fact TYPE may still be appended).**

- A re-persist of an extracted record cannot add a second assertion of a type the
  person already has on it under that log entry. If the new value is a re-reading,
  the error's advice holds — `update` the existing assertion. If it is a genuinely
  distinct fact (a second relationship, a date or place half recorded separately),
  append it in a call that does not re-send the source; never `update` over a
  different value.
- A re-extraction logged under a **new** log entry is not caught (the key includes the
  log). `extraction_append` logs its own `record_read` entry for every record it reads live
  (an earlier, uncited read is reused instead, §11.6), so a later
  session's re-extraction takes this path. Measured miss (same replay): 27 of the 145 folding calls — 19 because one side carries no
  `log_entry_id`, 8 a retry logged under a new `record_read` entry; none persisted a
  duplicate in its run's final file. A retry that names an explicit
  `gedcomx_source_description_id` or sends several sources appends skips the gate too (20
  verbatim retries in the corpus, none persisted).
- A legacy assertion with a null `record_persona_id` keys by role, so a persona-bearing
  re-append of the same fact does not match it; pinned by a test.

### 3.5 Persona/record-id enforcement matrix — D2

For every `assertions` append op whose `log_entry_id` resolves to a log entry, the
tool enforces the sidecar matrix (spec'd, not vibes — decision D2):

| Log entry state | `record_persona_id` supplied | `record_persona_id` omitted/null |
|---|---|---|
| **Sidecar present from a persona-bearing producer** (`record_search`, `record_read`; `results_ref` set), `record_id` matches a result (canonical ARK matching via `arkToBareId`) | Verified against the record's `gedcomx.persons[]`; a contradiction is a **hard error naming the expected persona ids** (and the primary persona). | **Auto-filled** with the matched result's `primaryId` when the `record_id` matches exactly one result, that `primaryId` resolves to a persona in the record's `gedcomx.persons[]`, **and the stamp cannot be wrong**: the record holds a single persona, or the batch's assertion appends all cite one canonical `record_id` **and** one distinct `record_role` (a single-focus extraction — sidecar personas carry no role labels, so batch shape is the only sound proxy for "this assertion is about the searched persona"). A multi-persona record in a batch spanning multiple `record_role`s/`record_id`s is a **hard error naming the searched persona** ("supply `record_persona_id` per assertion") — unscoped auto-fill stamped the focus persona's id onto other household members' assertions (observed silent corruption). A degenerate sidecar whose `primaryId` is missing/unresolvable leaves the field null rather than persisting a value the validator would reject. |
| **Sidecar present** (persona-bearing), `record_id` matches **no** result | **Hard error naming the sidecar's stored recordIds** — a claimed persona cannot be verified against a record that isn't there. | No error — a `record_id` outside the sidecar is legal without a persona claim (e.g. a negative assertion naming the collection searched). |
| **Sidecar present from a persona-less producer** (`fulltext_search`, or a legacy `external_links_search` sidecar from before 2026-10 — results carry transcript text, names and places but no GedcomX personas) | **Hard error**: `record_persona_id` must be null; the message names the producer and that its results carry no personas. Never the empty `expected one of:` list a `recordId`-only match produced for these sidecars (they key on `id`, never `recordId`). | No error — the persona stays null, and when `record_id` matches a result (on the result's `id`) it is canonicalized to that stored form. |
| **Accepted hint, read named** (a positive `person_record_matches` entry, `results_ref: null`, whose `logId` the internal `hintReads` option maps to the read `extraction_append` staged in the same call; no MCP caller can set the option) | Verified against that staged read as against a `record_read` sidecar. **Hard error** when the id is not one of its `persons[].id`, and when the staged read is missing or unreadable — the validator cannot re-check it later, so this fails closed rather than skipping. | As for a `record_read` sidecar (auto-fill or the ambiguity error). |
| **No sidecar** (`results_ref: null` — an unstaged record_read, PDF, image, pasted records, an accepted hint with no read named, most unit fixtures) | **Hard error**: the field must be absent or null; there is no persona document to point at. | No error. |

Additionally, when the `record_id` matches a sidecar result, it is
**canonicalized to the sidecar's stored form** (the result's `recordId` for
`record_search`, its `id` for the persona-less producers) before
persisting — resolver URLs, bare ARKs, type-prefixed and bare entity ids that
denote the same record all persist identically, killing the record-id form
divergence theme. A dangling `log_entry_id`, an unreadable sidecar, or a
traversal-escaping `results_ref` skip this enforcement (the document validator
already reports those). Ops without a `log_entry_id` are untouched here.

**The document stamp (`record_document_id`).** On every `assertions` append the
caller's `record_document_id` is dropped. When the `record_id` matches a result
of a persona-bearing producer's sidecar, the field is stamped with that result's
1:2 record ARK: `record_search`'s `recordArk`, else, for `record_read` (which
stages no `recordArk`), the record's own source whose `resource_type` is
`Record`. A value that is not a 1:2 ARK (a `1:1:` `recordArk` occurs) stamps
nothing. An `assertions` update that sets the field is refused; one that changes
`record_id` or `log_entry_id` removes it. The namesake cap's tie (a) reads it
(§5.6).

**Staging-gap rejection.** Distinct from the matrix above: a
`record_search` or `fulltext_search` log entry that *returned results* but staged
no sidecar (`results_ref: null`) rejects the whole `assertions` append and points
the caller to re-run the search **with** `projectPath`, then re-append. The gate
covers those two producers only (`producerTools`). The loss it prevents differs by
producer. For `record_search` the un-staged sidecar is the persona document D2
auto-fills `record_persona_id` from, so proceeding would null out identity. For
`fulltext_search` there is no persona to lose — the rejection preserves the
**retained transcript and the `record_id` canonicalization** (the `id`-keyed
canonical form above), not a persona; making persona auto-fill work for full-text
was measured and rejected. `external_links_search` is likewise persona-less but is
**not** covered by this rejection: it no longer stages (2026-10), so a results-bearing
`external_links_search` entry with no sidecar is the normal case and is not rejected here. Legitimate sidecar-less entries
(`record_read`/PDF/image/pasted, and nil/negative searches) do not trip it.

### 3.6 `standard_place` levers — resolution, echo, country guard

Two prevention levers for the silent-wrong-geocode theme, applied per `assertions`
append op (deliberately simple), and to an `assertions` update that sets `place` to a
new place without setting `standard_place`. On that update the existing assertion is
the base, no sidecar value is copied (geocoding only; its sidecar record still gives
the record's country, below), a resolved value is written into the
update's `standard_place`, and when nothing resolves, or the resolved value
contradicts the place's country or its state or province (Lever A), the old
`standard_place` is cleared (set to `null`) with a warning rather than kept for
the new place.

A place-of-event variant's place lifted from `value` before the levers run
(§3.7) is a **value-derived** place. It is resolved, echoed and warned about
like any other, with two differences. A lookup naming a different country
(Lever A) is dropped with a warning, not a refusal: the writer of a document
cannot supply a `standard_place`, so a refusal would lose every assertion in it.
A geocoded answer the country check cannot judge is dropped too when the text's
trailing comma part names a country the alias table knows, since the answer
then names none it knows: "March, Cambridgeshire, England" drops "March,
Transvaal, South Africa", a country the table does not carry. Otherwise it is
kept only when the text is one word, which the resolver's one-word rule (Lever
B) judges and whose answer need not spell the text, when the answer is the
one-word list's own entry for the text, which need not spell it either, or when
the answer's own name, its first segment, is one of the text's comma parts
(compared ignoring case, accents, periods, type words and an "X of" prefix):
"Hilperton, Wiltshire" keeps "Hilperton, Wiltshire, England, United Kingdom",
"Ky" keeps "Kentucky, United States" and "W. Va." "West Virginia, United
States", while "at the home of her daughter" and "at the home of her daughter,
Mrs. John Smith" drop "Of, Trabzon, Türkiye". The check is
`unconfirmedByText` (`src/utils/place-verdict.ts`). It also judges a geocoded
answer for an assertion's own `place` written as prose, whose first comma part
has no capital letter (`isProse`): "her residence, Centre Street, Ashland" drops
"McKay, Green Township, Ashland, Ohio, United States". `tree_edit`,
`tree_correct` and a caller's timeline event apply it to a lookup standing in
for a refused supplied value, and to a lookup filling a prose text
(tree-edit-tool-spec §4.1.1). A dropped answer leaves the place as written, with
no `standard_place`. The lift holds on an append and on an update that leaves
`place` alone, such as an `informant_bias_notes` note or `extraction_append`'s
question tie. On such an update the lifted place and its `standard_place` go
onto the stored entry, not into the op, so §3.1 does not treat them as a
correction to carry onto a linked tree fact, and a stored `standard_place: null`
stays an opt-out, as on an append. The levers:

- **Lever B — sidecar copy first, never re-geocode what the record resolved.**
  When the op carries a `place` but omits `standard_place` (**strictly absent**;
  `standard_place: null` is an explicit per-entry opt-out that skips resolution
  and the guard; a non-place phrase such as "Same House" or "Do", tested by
  `isNonPlacePhrase` in `place-resolver.ts`, skips both steps below and stays
  unset with no warning):
  1. if the op's sidecar-matched record (§3.5; for an accepted hint, the record
     read staged in the same call) gives the op's own fact a
     converter-resolved `standard_place`, it is **copied** — no geocoding call.
     The op's own fact is a fact of its `record_persona_id` (the persona's own,
     or one of a relationship whose `person1` or `person2` it is, as a
     couple's marriage; a ParentChild relationship's facts are not read, and an
     assertion with no `record_persona_id`, or an empty one, reads none) whose
     type is the op's `fact_type` once both are folded as "Boundary shape normalization" folds
     labels ("Baptism" is `christening`, "BirthRegistration" is
     `birth_registration`) and whose `place` equals the op's place string
     (trimmed, case-insensitive). It is copied only when every such fact
     carries the same `standard_place`: one person's name never lands on
     another's fact (a census household where FamilySearch standardized only
     the head's place), and one fact's name never lands on another fact of the
     same person (one place named for two eras). When such facts carry two or
     more different ones the record disagrees with itself: the field stays
     unset, with a warning and an `unresolvedPlaces` entry, and nothing is
     geocoded. An assertion's stored `standard_place`, which may be an engine
     lookup or an agent's pick, is never read. This copy is the one way the
     engine takes FamilySearch's standardization from a record (lead,
     2026-10-26: "have the engine take FamilySearch's standardization from the
     record a tree fact cites"): `tree_edit` and `tree_correct` read it for a
     fact citing a record (tree-edit-tool-spec §4.1.1), and §5.10 for a caller's
     timeline event (`sidecarStandardPlaces` and `RecordStandards`,
     `research-append.ts`);
  2. otherwise (and unless `resolveStandardPlace: false`), the tool geocodes via
     the shared `resolveStandardPlace` — best-effort, a miss leaves the field
     unset with a warning, never fails the op. The op's record context goes with
     it: the places the call's other assertions with the same `record_id` name,
     each by its `standard_place` when it has one, else its `place` (a record
     read's named fact carries its as-written text as `place`, "Den Haag"),
     and the record's country, from the sidecar record the assertion comes from
     and never read off the record's facts or the place text, by the tool that
     staged it:
     - a FamilySearch record (`record_search`, `record_read`): the last segment
       of its Collection coverage place (its `coverage.standard_place`, else its
       `coverage.place_rep_id` resolved by id);
     - a page `image_transcribe` read: the last segment of the staged
       transcription's `source.place`, its film's coverage place (lead,
       2026-10-29: image records carry their film's country). The log entry's
       sidecar is that one transcription, so it gives the country whatever the
       assertion's `record_id` (`capture:…`, a record ARK). A full-text record
       comes this way too: it is extracted from its page, which
       `image_transcribe` reads.

     A country is named as a FamilySearch standard place names it
     (`countryOfPlace`). A historical state counts as the one country it lies
     in today, by the list builder's own map (matcher-lab m13, stage S4:
     "historical states count inside their modern countries"), so "…, Moravia"
     is a Czechia record. A state that map puts in several countries keeps its
     own name ("…, Russian Empire"), as do Burma and German South West Africa,
     which it puts in India and South Africa, and only the last segment counts
     ("…, Moravia, Austria" is an Austria record). "Brasil" is Brazil; a
     country the country guard's alias table knows takes its English name
     ("México" is Mexico, "USA" the United States); and England, Scotland,
     Wales and Northern Ireland are the United Kingdom ("Campbeltown, Argyll,
     Scotland" is a United Kingdom record, as "…, Scotland, United Kingdom"
     is). There is none without such a place, and none for the World, a
     continent, an ocean or a sea (a place FamilySearch types Sea, such as the
     North Sea or the Gulf of Mexico), which are no country.

     A bare single-segment place ("Kent", "Shenandoah") names no parent, so
     FamilySearch's best hit for it is whichever same-named place ranks highest
     anywhere, and the country guard below cannot catch a wrong one, since a
     one-token place names no country. In order:
     1. the bundled one-word list answers, with no search: the text, folded
        (case, accents, punctuation and spacing; "Co. Clare" is "co clare"), is
        looked up in `config/one-word-places.json` (`listedOneWordPlace`,
        `src/utils/one-word-places.ts`). Most entries apply to every record. An
        entry for one record country ("Texas", US records) applies only when
        the record's country is that country, and one withheld in some record
        countries ("Louth", not British records, where it is the Lincolnshire
        town) only when the record's country is known and another. An
        accent-exact entry applies only to its accented spellings as written
        ("Ísland" is Iceland), and its spelling without them is left unset by
        every step below too (the English word "Island" is never standardized);
     2. else a sibling place from the record context whose first segment is the
        name, or the name after an administrative prefix ("Borough of", "Town
        of", "City of", "Township of", …), is resolved instead — "New York" is
        not the fuller form of "York";
     3. else, when the record's country is known, FamilySearch's best hit for
        the name (the undated name search and `pickBest`), only when no other
        place shares its top score (a hit is told apart by its place id, else
        by its representation id) and the last segment of its full name is the
        record's country; with no record country nothing is searched;
     4. else the field is left unset with the warning above.

     The list is the lead's (2026-10-26): "Mis-standardizing a place is worse
     than not standardizing it", with every listed entry at least 95% right.
     English historic counties and Irish counties are listed over their foreign
     namesakes ("Kent" is the English county, "Dublin" County Dublin), and
     Georgia (the US state), Republic of Georgia, New York, Quebec, Mexico,
     Washington, New Jersey and Jersey (the Channel Island) are curated. A
     country, state or province is listed even where a county or town shares its
     name ("Counties and towns should not block states or countries"; "Costa
     Rica", "Ohio", "Peru"). Step 3 is the lead's bar for a place the engine
     standardizes itself (2026-10-29): "around 80% including coarser and finer".
     The rule it replaces, the genealogist's ruling of 2026-10-06 (option C with
     fallback B′), kept a best hit FamilySearch typed a country, state or other
     jurisdiction, and searched inside the jurisdiction the siblings share.
     Measured on the 3,643 one-word facts of matcher-lab
     m13's held-out records, scored against FamilySearch's own standardization
     and re-run on the same recorded FamilySearch responses: the old rule
     (measured at b4741d558) was right on 2,413, coarser or finer on 113 and
     wrong on 168, and left 949 unset. With the record's country as this tool
     derives it, this rule is right on 2,555, coarser or finer on 44 and wrong on
     32, and leaves 1,012 unset; step 3 answers 330 of them (297 right, 14
     coarser or finer, 19 wrong), and 15 of the 32 wrong answers are on facts the
     old rule left unset. With no record country (as `tree_edit` and
     `tree_correct` call it) it is right on 2,053 and wrong on 13, each of the 13
     also wrong before. Record context is passed because of the record-structurer
     trials (2026-10-04): with none, the will's "Shenandoah" beside "Borough of
     Shenandoah, County of Schuylkill" resolved to New Zealand and "Logan LDS
     Temple" to France. `dev/build-one-word-places.ts` rebuilds the list from
     matcher-lab's `m13/one_word_places_final.json`.

  Every value the tool resolved and kept is echoed in the success response's
  `resolvedPlaces: [{ place, standardPlace, source: "sidecar" | "geocoded" }]`
  so the caller can sanity-check geocoding without re-reading files; `sidecar`
  marks a value step 1 took from the op's record. Every place
  it looked up and left with no `standard_place` (a miss, or an answer dropped
  by Lever A or the value-derived check above) is listed in
  `unresolvedPlaces: string[]`, as well as warned about, and never in
  `resolvedPlaces`. A place on an assertion whose `informant_bias_notes` carry
  the `[suspicious text` marker is never looked up, by sidecar copy or
  geocoding: it stays as written, with no `standard_place`, and is neither
  warned about nor echoed. A refusal of its supplied `standard_place` (Lever A),
  and the warning that clears its old one when an update corrects its place,
  show it as `[withheld: suspicious text]`: the record's text can carry an
  instruction, and `extraction_append`'s summary relays these echoes verbatim
  (§11.7).
- **Lever A — country-contradiction guard.** On the op's final
  `place`/`standard_place` pair (supplied or resolved): when the place TEXT's
  trailing comma-token names a recognized country (a small alias table:
  US/UK/constituent-country aliases plus the common genealogy countries) and the
  standard place's segments plainly lack it, the op is **rejected** with an
  actionable error (re-resolve, supply the correct value, or opt out with
  `standard_place: null`) — e.g. "West Bromwich, England" resolving to a
  standard_place ending in "Cameroon". A value-derived place's lookup, and one on
  an update, is dropped with a warning instead. UK constituents are consistent with
  "United Kingdom" (but not with a *different* constituent), and "Ireland" with
  "Northern Ireland" (historic records).

  The guard **declines to judge** — no rejection, and a **geocoded** value
  instead gets a verify-this warning, unless it is value-derived or its place
  is prose and the text does not confirm it (the check above), when it is
  dropped (supplied and sidecar-copied values stay silent, since the echo is
  their audit surface) — in either of two cases:

  1. the place text names no country (a trailing US state or English county);
  2. the *standard place* names no country the alias table recognizes. A
     historical polity is the live instance: a Bohemian place recorded as
     "…, Rakousko" (Czech for Austria) standardizes to "…, Bohemia", which is
     the same territory rather than a different country. Falling through to a
     rejection there reported "plainly lacks" when it meant "cannot read", and
     a rejection fails the **entire** append, not the one entry.

  Case 2 is why the table carries `cameroon` and the two Koreas, which are not
  genealogy countries: the guard can only declare a contradiction against a
  country it recognizes, and those are where the corpus's mis-resolutions
  actually land. A contradiction still fires when the garbage sits *behind* a
  genuine polity ("Moravia, …, South Hwanghae, North Korea").

  **One level down: a state/province contradiction (`divisionContradiction`).**
  A value this lever itself filled — sidecar-copied or geocoded, never a
  caller-supplied `standard_place`, which is out of scope here — is also
  **dropped**, with a warning and never a refusal, when the place text's last
  part names a US state, Puerto Rico or Canadian province (by full name, postal
  code, or an abbreviation the lead's one-word list gives that division — "Miss"
  is Mississippi) other than the one the standard place's jurisdictions name:
  "Forest, Miss, United States" drops "Forest, Wisconsin, United States". The
  check runs whether or not the country guard above could judge the pair, and
  before it pushes its own "verify this" warning for a geocoded, country-unverifiable
  answer, so a value the division check is about to drop is never also echoed
  with a warning describing it as kept.

A `localities` entry's `for_place` is checked against the place standard by a
separate rule, which refuses rather than geocodes: §5.8.

### 3.7 Boundary shape normalization (dates + labels)

Applied to every appended/updated entry before validation — lossless shape
normalization that keeps a well-formed extraction from being rejected, or from
splintering into inconsistent labels, over a form the model added:

- **`date` / `standard_date` object-unwrap.** The model routinely emits a
  GedcomX-style `{ original, formal }` object where the schema requires a plain
  string; the tool unwraps it to `original` (else `formal`). A string/null value,
  or an object without a usable string, passes through untouched.
- **`access_date` → ISO.** A source's `access_date` must be ISO `YYYY-MM-DD`, but
  the model routinely supplies a human form (`"12 July 2026"`, `"July 12, 2026"`).
  The tool rewrites a parseable human date to ISO, reusing the genealogical
  `stdDate` standardizer (i18n month names, comma forms, dashed forms) plus a
  month-name→number map; the parse only accepts an unambiguous `DD Mon YYYY` /
  `Month DD, YYYY` (a form without a day, or an ambiguous numeric form, does
  **not** normalize). An already-ISO value is untouched; an unparseable value is
  left in place so the joint validator reports the real problem rather than the
  tool inventing a date. (Sources are the only section carrying `access_date`.)
  Because `stdDate` omits any input carrying a word it does not recognize, a
  value with extra words (`"Accessed 12 July 2026"`) is unparseable and is left
  in place, so the write is refused; a weekday (`"Monday, 12 July 2026"`) is
  recognized and still normalizes. Every committed `access_date` value was ISO
  or a plain `12 July 2026` form when this landed (2026-09-30).
- **`fact_type` canonicalization (assertions).** `fact_type` is an OPEN enum
  (`fact_type_recommended`), so the model freely varies casing (`Name`,
  `CauseOfDeath`) and reaches for role-prefixed or bare-structure aliases
  (`father_name`, `parentage`) — the same logical fact then reads as several
  distinct labels downstream. The tool reduces the value to a normalized key
  (lowercase, non-alphanumerics stripped, so `Cause of Death`/`cause_of_death`/
  `CauseOfDeath` all collapse to one key) and maps a **recognized** alias to its
  canonical spelling (`father_name`/`mother_name` → `name`, `parentage` →
  `relationship`, `CauseOfDeath` → `cause_of_death`, …). This is a best-effort
  **translator, not a closed allow-list**: a value whose normalized key is
  unrecognized passes through **unchanged** (an unrecognized fact type stays
  legal, just un-normalized). `sex`/`gender` stay distinct — a genuine content
  mislabel is surfaced, not silently "corrected". (Only assertions carry
  `fact_type`, so this is a no-op for every other section.)
- **Event place/date fold into the event fact (assertions).** An event's place
  and date are **attributes** of the one event fact, not their own types
  (matching the tree + GedcomX, which have no `Birthplace`/`Deathplace` type —
  birthplace is the `place` of a `Birth` fact). So a place-of-event variant
  (`birthplace`, `place_of_birth`, `deathplace`, `burialplace`, …) is folded to
  the event type (`birthplace` → `birth`, `deathplace` → `death`), **and** the
  tool lifts the place value into the machine-readable `place` field when neither
  `place` nor `standard_place` is already set (the human `value` of a place-claim
  *is* the place string, e.g. `"Ireland"`). The lift comes before §3.6's lookups,
  on an append and on an update that does not set `standard_place`, so the
  lifted place is standardized, as a value-derived place. The `[?]` a
  doubted reading ends its `value` with stays in the `value` and is not lifted:
  "Hilperton, Wiltshire [?]" gets the place "Hilperton, Wiltshire", and a `value`
  that is only `[?]` lifts nothing. A date is never lifted: a `value` equal to
  the assertion's `date` (a document's variant given only a date carries it in
  `value` too, so `{ type: "deathplace", date: "Sunday, March" }` stays a date)
  or one the date standardizer reads ("26 Jan 1958") stays in `value`. An assertion
  with `record_basis: "absent"` is never lifted: its `value` says what the record
  lacks ("Mary Schreiber, his wife, is not named among the survivors"), not where
  anything happened. Nor is one whose `informant_bias_notes` carry the
  `[suspicious text` marker: its text stays in `value`, which a tree event fact
  never takes, so it is never carried onto the tree as a place. This keeps a birthplace-claim and a
  birth-date claim independently classifiable as two `birth` assertions — the
  census case where a stated birthplace is `direct` while the computed birth year
  is `indirect` — distinguished by field population (`place` set = the
  place-claim, `date` set = the date-claim) rather than by the type name.

### 3.8 `transcription_truncated` — derived, never asserted

On every `sources` op the tool **owns** `sources[].transcription_truncated` in
the op payload, after the §3.4 reuse rewrite so it sees the final op shape. The
persisted marker is **`true` or absent** — `false` is never written to
`research.json` — and absence means *unknown*, not *whole*:

| value | meaning |
|---|---|
| `true` | verified **partial** — a read of the cited image hit the OCR output-token cap |
| absent | **not established** — a verified-whole read, a non-image source, or a truncation state that never reached the write boundary |

(There is no `false` anywhere now — ruling C 2026-09-21 collapsed the cap store
to the same shape as the persisted marker: a `true`-or-absent, add-only set.
Absence, in the store or the document, means "not established" — a whole read or
no read.)

Derivation, per op:

- Any caller-supplied value **in the op** is stripped first — including on a
  source with no `image_filename` to join. The truncation of an OCR read is known
  to `image_transcribe`, not to the agent relaying the text, so an agent-asserted
  value is a guess and is dropped rather than persisted. On an `update` the
  stripped key is then absent from the patch, so `applyOne` keeps whatever is
  already persisted (below).
- **The join reads the batch's FINAL state per source, not the single op.** Both
  `image_filename` and `transcription` are folded across the whole batch onto the
  entry already persisted, in op order, and the marker is set on the last op that
  writes that source. So it does not matter which op carries which field, an
  `update` need not re-send a field it is not changing, and a field a later op in
  the same batch removes is gone before the join runs. Presence decides, not
  truthiness: an explicit `image_filename: null` or `""` is the caller **removing**
  the reference, which is the opposite of omitting it, and a source that ends the
  batch citing no scan is never marked.
- **A consequence, stated because it is a real behaviour change:** since the fold
  starts from the persisted entry, ANY update to an image-backed source can now
  set the marker, including one that touches neither field (say a `notes` edit)
  when the image was capped after the source was first written. Before the fold
  such an op derived nothing. This is inside the class ruling C (2026-09-21)
  accepts — an unneeded badge, never a false "verified whole" — and it cannot
  move a source from partial to whole, but it is not merely a bug fix.
- The result is then joined by `image_filename` against the image-store cap set
  (`sourceImageCapState` — `true` when the image was read past the cap, `false`
  otherwise; it returns a plain boolean, never `undefined`).
- The flag is set `true` **only** on a hit that also carries a non-empty
  `transcription`. That guard is load-bearing: `true` beside empty/null
  `transcription` is a state `validate_research_schema` rejects, so deriving it
  would make the tool fail its own write (and, batched, discard every good op with
  it). Every other case — the image not in the cap set (a whole read or no read),
  or no text — leaves the key **deleted**.
- Because the non-`true` cases delete rather than write, an `update` merges to
  keep the persisted value. Two consequences: an image not in the cap set permits
  an in-place `transcription` update (nothing is written to change the marker); and
  a persisted `true` **survives** an in-place refinement of the text. The marker
  may then **over-report** — complete text under a `true` badge. Ruling C
  (2026-09-21) accepts that as an unneeded badge, never a false "verified whole",
  and removed the guard that had rejected the refinement.

**The invariant: nothing moves from "partial" to "whole"** — in memory (the cap
store is add-only, so a whole re-read records nothing) and in the document (the
marker is `true`-or-absent, and the derivation only ever writes `true` or deletes
from the patch, so a persisted `true` is never cleared to whole). This is what
makes the agent-supplied `image_filename` join key acceptable: a
wrong-but-resolvable key can only add an unneeded `true` badge, never a false
"verified whole".

**Retraction does not exist, and a re-read does not create one.** The cap store is
add-only: a whole re-read of a capped image records nothing, so a truncation is
permanent in the store, and the persisted `true` is likewise never cleared (the
derivation cannot retract it, and a restart empties the store a recomputation would
need). An in-place refinement of the text is *permitted* — it just leaves the
`true` badge over-reporting. For a **record-backed** source, avoid the stale badge
by citing the fuller reading as a **new** indexed-record source (`record_read` /
`record_search`) rather than editing the image source in place. A **FamilySearch
memory** scan has no indexed record, so a truncated memory transcription just stays
partial with its marker — there is nothing to pivot to. Nulling a truncated
source's `transcription` outright still fails loudly (`validate_research_schema`
rejects `true` beside empty text).

Unlike §3.6, this override **echoes nothing** — the response carries no signal
that a caller-supplied value was dropped. The persisted-side invariant
(`transcription_truncated: true` requires a `transcription` with a non-whitespace
character) is enforced by both `validate_research_schema` (via `.trim()`) and the
two `research.schema.json` mirrors (an `if`/`then` whose `then` requires
`transcription` match `\S`).

### 3.9 Narrative edit form (`edits`)

A one-sentence change to a proof summary used to mean re-sending the whole
narrative, 6 to 17 thousand characters, and one hosted run sent 71 thousand
characters over four rejected attempts. `edits` changes the sentence and nothing
else: the caller names the text to replace and its replacement, and the tool
rebuilds the field.

- **What it applies to.** An `update` of `proof_summaries`, and only the fields
  `narrative_markdown` and `exhaustive_search_summary`. These are the only long
  prose fields; every other field is short enough to re-send in `fields`. `edits`
  sits beside `fields` on the single-op form and on each `ops` item.
- **The shape.** `edits: [{ field, old, new }]`. `field` is one of the two names
  above. `old` is a non-empty string and `new` is a string that differs from
  `old`: an edit that changes nothing is refused.
- **The match rule.** `old` must occur exactly once in the field's current text.
  Occurrences are counted overlapping, so `--` occurs twice in `---`. Zero matches
  and several are both refused, and the refusal names the count. `new` is inserted
  literally, with no pattern or escape processing.
- **Order.** Edits apply in the order given. An edit applies to the text as an
  earlier edit, or an earlier op in the same call that set the field in `fields`,
  left it; otherwise to the stored entry. So two edits in one call may build on
  each other, and an edit may follow a rewrite of the same field in the same batch.
- **Absent.** A null or empty `edits` counts as absent, as a null `entry` or
  `planId` does.
- **How it applies.** After the call-shape checks, the caller's lane check and the
  one-source-per-call check, and before every other check, the tool expands each
  edit into the op's `fields`, setting the edited field to its rebuilt text, and
  drops `edits`. Every later rule (§5, the `updated` stamp, document validation)
  sees an ordinary `fields` update; the length advisory follows §5.7. `edits` is
  never stored. A call that re-sends an op it has already expanded does not meet its own
  expansion as a collision.
- **Both fields together.** An edit to a field counts exactly as setting it in
  `fields`, for the `narrativeAndSearchSummaryTogether` rule (§5) and for the
  `updated` stamp. An edit to one field after a later search is refused for the
  other field just as a one-field `fields` update is, and its message points at
  `edits` as the way to make the small change to each.
- **Not both ways.** A field named by an edit may not also be set in the same op's
  `fields`. Pass it one way.
- **Refusals** are listed in §8. They are returned before the rest of the batch is
  checked and before any place lookup, because a call that fails here would
  otherwise geocode assertion places for nothing.

### 3.10 `hit_verdicts` — the hit is checked, and stored once per person

A `hit_verdicts` row (`research-schema-spec.md` §5.16) judges one hit of a logged
full-text search against one tree person. Each `hit_verdicts` **append** is
checked against that search before anything is applied (`prepareHitVerdicts`,
inside the §4.1 lock):

- **The search.** `log_id` must name a `log[]` entry whose `tool` is
  `fulltext_search` and whose `results_ref` is set. Any other entry, a null
  `results_ref`, an unknown id and an unreadable sidecar are refused.
- **The hit.** `hit_id` must be a row of that sidecar's `payload.results`,
  matched by bare id (`findFulltextHit`, the matcher `sidecar_read` and
  `extraction_append` use), so a bare id, an ARK and a resolver URL all name the
  same hit. A hit the search did not return is refused, and the refusal names the
  hit count.
- **The stored form.** `hit_id` is rewritten to the sidecar row's own `id`, so
  every row stores one spelling per hit whatever the caller sent.
- **One row per hit and person.** An append whose (`log_id`, `hit_id`,
  `person_id`) — `hit_id` compared by bare id — matches an existing row is
  **folded into an update** of that row: the op becomes
  `{ op: "update", entryId: <the row's id>, fields }`, where `fields` is the entry
  without `log_id`, `hit_id`, `person_id` and `created`. An entry that
  carries an `id` is never folded: it meets the append's own "must not carry an
  id" refusal, so the fold cannot launder one into an update. **A folded append
  must carry `verdict`, `new_vital_info` and `rationale`, as a fresh append
  must**: one that leaves any of them out is refused before the fold, one line per
  absent field, `missing required field '<field>'` (op-indexed in a batch), and
  nothing is written, so a re-evaluation never pairs a new verdict with the
  stored row's flag or rationale. A field present with a bad value (`null`, a
  blank rationale) reaches the whole-document validator on the merged row, as an
  update's does. Beyond those three, a key no row may hold reaches the
  `updatableFields` refusal of §3.1 rather than being dropped. `created` keeps the
  first write's date. The return
  says so (§3.2). This is what lets the router evaluate one hit in parallel
  agents, and re-evaluate it later, without a second row: precedent §3.4.1's
  `updated_existing`.
- **Two in one call.** A second append for the same key in the same call is
  refused: it cannot become an update of an id the call is still creating (§3.3).

An **update** is not re-checked against the search: it cannot set `log_id`,
`hit_id` or `person_id` (§3.1). The two write-time preconditions on
`new_vital_info` are in §5; they run on the merged row, after the fold, so a
folded append meets them as the update it has become.

---

## 4. Persistence — validate-before-persist, atomic

Mirrors `research_log_append` minus the sidecar:

1. Read `research.json` and `tree.gedcomx.json` (healing legacy tree shapes in
   memory via `sanitizeTree`, for the cross-file checks `validateParsed` runs).
2. Run the composite/enforcement pre-pass (§3.4–§3.6) — S-entry creation and
   stamps on the in-memory documents, all op-scoped precondition errors collected.
3. Apply the `append`/`update` ops in memory — id assignment, field merge,
   tool-owned timestamps.
4. **Enforce the section invariants (§5) as preconditions.** A violation returns
   `{ ok: false, errors }` and writes nothing — the same verdict the validator
   would give, but *before* the write.
5. **Validate once** with `validateParsed(research, tree, { projectPath })` — the
   joint validation covers both in-memory documents, including a §3.4 `S` entry.
   If the call introduces an error → write nothing (the in-memory tree mutation
   is discarded too). A pre-existing error the call did not introduce is demoted
   to a warning and does not block.
6. Commit:
   - **No tree mutation** (no `sourceDescription` S entry and no §3.1 fact
     rewrite): write only `research.json` with `atomicWriteJson`. No `.bak` — this section is
     append/supersede with full history-in-file, so the GPS audit trail is the
     recovery mechanism (consistent with `research_log_append`).
   - **Composite (§3.4) tree mutation:** commit **both files with
     `atomicWriteBoth`, tree first, research second** (the same both-or-neither
     write shape and ordering the merge tools use; a crash between the two renames
     leaves a new tree + old research — an unreferenced `S` entry, which is valid —
     with validate-on-next-open as the backstop). `filesWritten` lists the files in
     commit order. The healed (sanitized) tree is what persists, as with any tree
     writer.

### 4.1 Concurrency — one write lock per project

Steps 1–6 are a read-modify-write, and step 3's id allocation is "highest
existing + 1" from what step 1 read. Two writers running concurrently against
one project both read the pre-write state, both allocate the same next id, and
the losing write is **silently lost** — the losing caller still gets a success
naming ids that ended up on the other writer's record, and validation passes
afterward because a lost update leaves a consistent file that merely omits a
record. `/research` and `record-extraction` (since retired) actively encouraged batching across
records with parallel subagents, so this was reached by following the skills'
own guidance.

The whole tool body — from the first read to the last write — is therefore
serialized behind an **in-process async mutex keyed on the canonical (realpath)
project path** (`withProjectLock` in `src/utils/project-io.ts`), falling back to
`resolve(projectPath)` before the directory exists. Canonicalizing is what makes
the key genuinely one-per-project: two callers naming the same project through
different symlinks — on macOS `/tmp` is itself a symlink to `/private/tmp` — or
through case-variant spellings on Windows would otherwise get separate mutexes
and silently unlock the race. **One lock per project, not per file:**
`materialize_facts` writes the tree while the composite path here writes tree +
research together, so a per-file lock would still lose one of them. The mutex wraps the six writer entry points — `research_append`,
`research_log_append`, `tree_edit`'s `executeTreeOps`, `materialize_facts`,
`merge_tree_persons`, `tree_forget` — at the shared-core function only;
`extraction_append` (→ `researchAppend`) and `tree_correct` (→ `executeTreeOps`)
lock through their core and are **not** wrapped again, since the mutex is not
reentrant. A same-project re-acquire — a locked writer calling another locked
writer for the same project, the deadlock this non-reentrancy invites — is
**rejected synchronously** with an error naming the key (tracked via an
`AsyncLocalStorage` of held keys), so the trap surfaces as a thrown error at the
call site instead of a silent hang. Nested locks on *different* projects remain
allowed.

**This beat compare-and-swap** (capture a hash at read, reject on change, return
a retryable error). CAS changes the error contract of all six tools, and
`record-extractor.md`'s "fix ONLY the ops named in `errors`" / "never retry
blindly" instructions mean a conflict error — which names no op — only works if
that agent body and `record-extraction/SKILL.md` (both since retired) were edited too, flipping the
record-extraction run log inactive and buying a fresh paid eval + annotation.
Serialization needs no skill or agent edit. Prose-only ("delegate serially") was
also rejected as unenforceable and leaves the gap on the `nothing-checks`
register.

**The Postgres backend locks in the database, not the process.** On
`PgS3ProjectStore` (`src/store/pg-s3-project-store.ts`) `withTransaction` is
one pool connection that runs `BEGIN`, takes `pg_advisory_xact_lock` on the
project id, runs the whole tool body — reads, mutation, `validateParsed`, the
writes — on that connection, and commits; a throw rolls the writes back (the
index rows with the transaction; the S3 objects the body wrote are deleted after
it, and the objects it replaced are deleted only after a commit, so a ref reads
as committed either way). The lock is released with the transaction, so it binds across every process
that shares the database, which is what the hosted path's many tool servers
need. The "one process" residual below is therefore the **file backend's**
residual, not this one's; the second residual (a queued call waits) holds on
both.

**Two residuals of the file backend, recorded rather than designed around:**

- The mutex binds only **within one MCP server process**. Every deployment we
  run on the file backend is one server per session (harness: one stdio server
  per run; the desktop `.mcpb`), so it holds there. Whether two Cowork desktop
  sessions on the same project folder share one `.mcpb` process is
  **unverified**; if they do not, the lock does not bind across them. The change
  is strictly better than today either way.
- Under contention the queued call now **waits** instead of losing its write. A
  bridged Cowork MCP call is killed at 60s (a limit imposed by the
  bridge, not settable from our side), so a call queued behind a slow composite
  append can be killed there — a **visible** failure replacing a silent loss. Do
  not add a timeout or retry to work around it.

---

## 5. State-coupling invariants enforced as preconditions

These are today prose rules repeated across skills (some 3×) precisely because they
are easy to violate by hand. As tool preconditions they become structural (the
audit's recommendation #5):

| Section / op | Invariant (reject if violated) | Source |
|--------------|-------------------------------|--------|
| `assertions`, any op, from an MCP caller | **Assertions are extraction's.** `research_append` as a caller reaches it (`researchAppendFromCaller`, used by the MCP dispatch and the eval mock) refuses every `assertions` op except an `update` whose `fields` are exactly `informant_bias_notes`, the one way to record a re-reading or a doubt on an existing assertion. `superseded_by` and `superseded_reason` are not caller-writable either: only `extraction_append`'s re-extraction sets them, through the internal `retireAssertions` option (§11.6.1). The whole call is refused, op-indexed in a batch, before anything is read. `extraction_append` calls `researchAppend` directly and never meets the check. Removes the advertised "correct an assertion's place/date/value" path: a disputed reading is a conflict, not an edit. Found by `ut_conflict_resolution_016`, where the skill overwrote a transcribed name with the user's reading in 2 of 3 runs although its body forbade it | genealogist ruling 2026-10-05 (option B); `ownership.json` assertions row |
| any op citing an assertion (`person_evidence.assertion_id`; a conflict's `competing_assertion_ids`/`preferred_assertion_id`; a hypothesis's supporting/contradicting ids; a proof summary's `supporting_assertion_ids`, top level or in `claims[]`; a timeline event's `assertion_ids`; a question's `resolution_assertion_ids`) | **A retired assertion is not evidence.** An op that *newly* cites an assertion whose `superseded_by` is non-null is refused, naming it and what superseded it; an id the stored entry already held is not new. A retirement is refused while anything rests on the assertion (§11.6.1), so a stored citation of one does not arise | `retiredAssertionCitations` |
| `extraction_append` re-extraction (internal `retireAssertions`) | **Nothing may rest on an assertion it retires.** Under the lock, every id must still be live and carry the record's id, and none may be cited by a live `person_evidence` row, a `rejected_links` row, a tree fact's `assertion_id`, a proof summary, a conflict, a hypothesis, a timeline event or a question's `resolution_assertion_ids`; when a relationship claim is among them, no tree relationship may cite the record's `S`. The whole batch is refused, each referrer named | `planRetirement` / `assertionReferrers` |
| `assertions` append or update, `fact_type: relationship` | **`structured_value.relationship_type` must not contradict what `value` says about the record SUBJECT.** `relationship_type` is the subject's own role and `related_person_role` is the other party's, so a death certificate naming the father is `"child"` on the deceased, not `"parent"`. The legal categories are `parent`, `child`, `spouse` and `sibling` — `sibling` included, which earlier guidance omitted, and the omission is the live defect: 5 sightings across three of the five current record-extraction run logs, every one a sister typed `child`. **Position decides whose role the value names**, and that is why two earlier guards on this field were abandoned: `child of Jim Neal` states the subject's role, while `father named as Casper` and `father: Jan Roelfs` label the other party and are skipped. Comparing relation words without regard to position refused 22 of the 37 it flagged over the e2e run logs, and 27 of 47 over the full population below — re-derivable with `measure_relationship_direction.py --counterfactual`. Unknown spellings fail open, never refused — 63 assertions across 16 spellings over the e2e run logs, 73 across 18 over the full population (`grandparent`, `ParentChild`, `administrator`, `ward`, `grandchild` are the commonest; `stepfather` and `father_in_law` occur nowhere in any of them and are not useful examples). Forward direction only, on the ops being written, so a project holding an assertion written before this rule stays writable | Refuses **21 of 2586 (0.8%)** across the e2e run logs, the unit run logs, the scenario fixtures and the hosted seed — 19 distinct assertions, since a unit log carries an id-less write op beside its persisted copy; **0** in the fixtures and **0** in the seed. All read individually, all true positives. Measured at 1d5656fe3 by `eval/harness/scripts/measure_relationship_direction.py`. ADR-0011 |
| `person_evidence` append of a one-party fact | **A record entry belongs to one tree person.** A link says the person in role X of record Y *is* tree person Z, so it claims that entry, not the one fact it names: the call is refused when another tree person already holds the entry through a one-party link of their own. The holder side counts **only one-party links** — a two-party assertion's link does not say which of its two parties it is about, so counting it would refuse the ordinary household shape. The refusal names the holding assertions and the ways out, each of which works **in the same call**: append a `rejected_links` row for the pairing being ruled out (which retires the holding link itself), update that link with `superseded_by` when it is superseded by a link already held, or link an assertion of the party actually meant. The holder set is read from the pre-call document **less this call's own retirements** — a supersede or rejection sent in the same batch clears the holder it names, so correcting a wrong link is one call, not two. Order-dependent by construction: whichever link arrives second is the one refused | Refuses **104 (entry, person) pairs across 51 entries** over the 237 committed e2e final states; the rejected any-live-link reading refuses **1,242**. Read individually: 19 entries where the later arrival is the thinner claim (the defect), **4 where it is the fuller claim and the refusal is wrong**, 28 where both sides are equally thin. The 4 are an accepted false-deny cost, stated per ADR-0011. Measured at 02ffc4da1 by `packages/engine/mcp-server/dev/replay-entry-link.ts`. §5.13 |
| `assertions` append or update | **`informant_proximity: "unknown"` implies `information_quality: "indeterminate"`.** If the informant cannot be identified, neither firsthand knowledge nor its absence has been established, so the Layer-2 decision tree terminates at its first question and never reaches the primary/secondary split. **Forward only, and deliberately not a biconditional**: `indeterminate` does NOT imply `unknown` — a NAMED informant whose relationship to the specific fact cannot be established is the tree's "cannot tell" branch at a known proximity, which is the ordinary census shape, and an `iff` reading would refuse it. Fires only for the two in-enum values that claim a determination: a missing `information_quality` is `checkRequired`'s error and an out-of-enum one is `checkEnum`'s, and adding this on top would name the wrong fix — not hypothetical, `mid-research-flynn-bad-enum` a_001 is `unknown` + `tertiary` and `ut_validate_schema_004` pins the validator at exactly ONE error for it. The update arm validates the MERGED entry, which is the case the rule exists for: flipping proximity to `unknown` and leaving a stale `secondary` behind. The update arm checks it only when the op sets `informant_proximity` or `information_quality`, which still catches that flip; an update touching neither, such as a question tie on a legacy pair, is not re-checked | Prose in `record-extractor.md` (since retired), and prose did not hold: the model broke it on **248 of 982** `unknown` assertions across the committed e2e corpus. Mirrored at the document tier in `validator.ts`; six scenario assertions backfilled with it |
| `conflicts` append (fact) | ≥2 `competing_assertion_ids`; identity ≥1 | `validateResearch` (`"fact conflict requires at least 2 competing_assertion_ids"`) |
| `conflicts` append (fact), or an update that (re)sets `competing_assertion_ids` | **no competing pair whose `place` values are in a containment relationship, when the dispute is about place** — "Ireland" and "County Cork, Ireland" are one claim at two levels of precision, not a disagreement, so the entry asserts a dispute the sources do not have. Three conditions, each load-bearing. **(a) `disputed_attribute` must name place and nothing else**, matched against an exact allow-list: the field is free text — 28 distinct values across the 102 corpus fact conflicts, including whole sentences and two compounds (`birth_year_and_birthplace`) — so a dispute about the *year* between two places in containment is a real dispute, and refusing it with a message saying they "do not disagree" is false about the axis actually in dispute. **(b) no pair may disagree at all**: `compatiblePlace` is true for EQUAL places as well as for containment (including a place written without the country the other adds, "Ohio" against "Ohio, United States"), so the canonical Flynn conflict (Ireland / Ireland / Pennsylvania) has two compatible Irelands beside a Pennsylvania that genuinely disagrees. **(c) at least one pair must be a *strict* containment** — compatible with differing hierarchy depth, counted in normalized segments via `placeSegments`, which is what the comparator itself counts; a raw comma count disagrees with it in both directions ("Ireland" vs "Ireland," wrongly refused, "Cork, Ireland" vs "Ireland," wrongly allowed). A place that is blank or comma-only is "no place" and is skipped, not read as a disagreement, which would silently disable the guard for the whole entry. Reads free-text `place` because that is the value the comparator is built for and the one every assertion carries however it was authored — not because `standard_place` is empty (it is empty on the hand-authored fixtures only; `research_append` resolves and writes it itself on every assertion append carrying a place). Siblings ("Schuylkill, Pennsylvania" vs "Allegheny, Pennsylvania") are incompatible and stay allowed. Scoped to ops that set the pairing, so a conflict written before the rule existed stays editable. `conflict_type: "identity"` is out of scope | Alpha feedback 2026-08-28: the agent filed a country-vs-county pair as a birthplace dispute, and corrected itself only when the researcher pushed back. Measured cost: **0 of 37** corpus fact conflicts are refused, and 0 of the 102 fact conflicts across the wider 406-document corpus. A predicate keyed on any-compatible-pair — the first revision — refused **35 of 37** |
| `conflicts` update → `resolved` | `independence_analysis`, `weighing_analysis`, `resolution_rationale` all set — each a **non-blank string**, trimmed, since a whitespace-only value satisfies the field and states nothing and a non-string satisfies no emptiness comparison at all; `preferred_assertion_id` ∈ `competing_assertion_ids` **when non-null**. Null is legal: a `synthesis` resolution names no winning assertion. **A conflict the researcher weighed and honestly could not settle is NOT recorded `resolved` at all** (decision 12, step mode): it stays `unresolved`, carrying the three analyses with `resolution_rationale` saying what would settle it. It used to be recorded `resolved` with `resolution_kind: "tree"`, which was the shape that cleared the completion gate — but that kind asserts the tree's existing conclusion WON the weighing, a finding about the evidence, and "I could not tell" is not that finding. Writing it as one makes an open question read as settled to every later reader, which is the opposite of the deferral-is-a-finding intent. It is not `moot` either, which asserts the conflict no longer matters. The completion gate below therefore keeps refusing, and that is now the designed end state: the project does not complete, the question is concluded at the tier the evidence reaches (`not_proved` included), and the run ends on that open conclusion | audit; `validator.ts` NULLABLE set; `conflictInvariants` checks membership only under `preferred_assertion_id != null` |
| `conflicts` append landing `resolved`, or update touching the resolution (`status`, `resolution_kind`, `preferred_assertion_id`, `resolved_value`, `resolution_rationale`) on a conflict that stands `resolved` | **`resolution_kind` names how it was settled**, and each kind carries its own proof. `competitor`: `preferred_assertion_id` is a non-blank string and one of `competing_assertion_ids`. `tree`: the tree's existing conclusion stands against the competing records; nothing more is owed. `synthesis`: no single assertion wins, so `resolved_value` is a non-blank string and `resolution_rationale` cites at least two distinct `src_`/`a_` ids — the records the value is built from, so the label cannot be reached for to dodge naming a winner. An unrelated edit to a conflict resolved before this rule existed is not re-judged; an update touching its resolution is. `moot` is not this rule's (the row above). The refusal names all three kinds and what each requires, and the rejection hint shows one worked resolve per kind | `guardrail-enforcement-spec.md` §5; `resolutionKindInvariants`; worked resolves in `research-append-examples.ts` |
| `conflicts` update → `moot` | `resolution_rationale` set to a **non-blank string**, trimmed, on the same reading as the `resolved` row above — say why the conflict no longer bears on the question. Only that one field: there is nothing to weigh or to declare independent once the conflict has stopped bearing on the question, which is what separates `moot` from `resolved`. The analyses stay optional but are not inert: a moot that also carries non-blank `independence_analysis` and `weighing_analysis` can lift the core-identifier cap on its competitors (the `person_evidence` append/update at `confident`/`probable` row below, which also needs a birth place or date attribute and no identity conflict doubting the record person), and one with only the rationale does not. `moot` settles a conflict for every gate that reads `status`, the completion gate below included, and was the one settling write with no precondition at all — so a bare `{status: "moot"}` cleared that gate while asserting nothing | Found reviewing the completion gate's derived arm, which raised the population reaching this escape from 5 conflicts to 14. Measured cost: **0 of 1** — the corpus holds one moot conflict (`ogletree-children` c_006) and it carries a rationale. Trimming both rows is free on the same scan: **0 of 85** resolved conflicts and **0 of 1** moot carry a blank or non-string analysis field, across the e2e final states, the unit run logs, the scenario fixtures and the e2e starting documents; measured at 07f1fd31d. ADR-0011 |
| `conflicts` append, or update that (re)sets `preferred_assertion_id` or `status` | **`preferred_assertion_id` may not name a doubtful assertion — one whose `value` contains `[?]`, or one its own page disputes (lead ruling 10, 2026-11-05) — unless a corroborating assertion exists.** Corroboration requires all four: (1) the corroborator is not itself doubtful; (2) it is on a different record (`record_id ?? source_id`); (3) same `fact_type`, value equal once `[?]` stripped, whitespace collapsed and case folded; (4) same person — in `competing_assertion_ids`, or linked via live `person_evidence` to a `person_id` the preferred assertion is also linked to. Null `preferred_assertion_id` is legal (deferral: `unresolved`, or `resolved` with `resolution_kind: "tree"` under the row below). The refusal tells the caller a user-confirmed reading is one more reading to weigh in the conflict, never a correction: extraction writes `assertions` and they are final, so it never tells the caller to update the assertion itself. Applies at any `status` including `moot`. Reads live `research`. Scoped to ops that set `preferred_assertion_id` or `status`, so an unrelated edit to a conflict written before this rule is not refused | Alpha feedback 2026-09-23: a single OCR pass overruled the user's reading of an image. Corpus check (2026-09-28): **0 of 56** preferred resolutions across 194 committed e2e runs would be refused; 6 of 91 conflicts have a `[?]` competitor |
| `conflicts` append, or update that (re)sets `preferred_assertion_id` or `status` | **A birthplace fact conflict is not `resolved` across a tree person's self-contradicting attached births.** When two of the records FamilySearch attaches to one tree person contradict on birthplace as the core-identifier row's attached-births arm reads them (its attached births, still linked to the person and not ruled out; its pair test, so they neither agree under any of their FamilySearch names nor fall within the era's distance band, and a same-country pair without coordinates counts as far apart; research_append looks up the coordinates and other names of the conflict op's attached births and competitors as it does for the link gate, so "Upper Canada, British North America" against "Ontario, Canada" never fires, nor Cork against Dublin for an 1872 birth), a `conflict_type: "fact"` conflict whose `disputed_attribute` is a birth place and whose competitors fall on both sides of such a pair (one competitor is near each attached birth and not near the other, by the arm's own "near": agreeing under any name, or within the band, so a neighbouring parish falls on its side) cannot be set `resolved`. Such a person may be two people under one tree entry, which is an identity question, not a fact to weigh as one person's. `unresolved` and `moot` stay open, and so does any other attribute. The refusal says to leave it unresolved and open a `conflict_type: "identity"` conflict on the person naming both records, or, when one already names them, to weigh that one by id (when that one is already analysed, it says so instead, and that only the researcher's rejection settles this conflict); the identity conflict may be resolved by preferring the record that belongs to the person (the user, 2026-11-18; no gate refuses it); the researcher's own rejection of the attachment that is not theirs (a `rejected_links` entry naming any assertion of that record's party) removes it from the person's attached births, after which the conflict can be resolved. Lifted on the person's live links, as the arm is (`attachedBirthConflictInvariants`) | thomas-hanrahan-marriage resolved this conflict twice the wrong way: preferring a stranger's Irish civil registration over John Hanrahan's attached 1880 census (run 2026-11-09) and preferring the attached Irish baptism over it (run 2026-11-16), each time carrying the stranger's family into the proof. Over 449 committed fixture and e2e documents with 54 resolved birthplace conflicts it refuses exactly 1, run 2026-11-09's `c_001`; an uncommitted 2026-11-16 run's `c_001`, resolved toward the baptism, is refused too (measured 2026-11-17, `npx tsx dev/measure-core-identifier-gate.ts --list`, its `resolved birthplace conflicts / refused` line) |
| `conflicts` append or update, judged once per call on its end state | **Every open conflict on a question is weighed once before any is weighed again.** Refused: an update to a conflict analysed before the call (`isAnalysed`) and still analysed after it that changes `independence_analysis`, `weighing_analysis`, `resolution_rationale`, `preferred_assertion_id`, `resolution_kind` or `status`, and an append that lands analysed, resolved or not (its questions read as if it were open), while another conflict that is `unresolved` and not analysed at the end of the call blocks a question the written one blocks (`conflictBlocksQuestion`: named in `blocks_question_ids` or disputing one of the question's assertions). The updated conflict's questions are read on its pre-call entry, so re-opening a resolved one is not a re-weigh; an append is checked only against conflicts already bare before the call, so registering bare conflicts and weighing a new one together passes; a call that also weighs the bare one passes in either order; a move to `moot`, a `description` edit and the tool-stamped `weighed_log_entry_ids` never fire. The refusal names the bare conflicts and the shared question and says to weigh them first (unresolved with both analyses is a finding), or to register the new conflict without its analysis (`conflictReweighRefusals`) | conflict-resolution weighs one conflict per pass and picks the most foundational, and an identity conflict it answers "different people" it leaves open (its body names no record to prefer), so it is picked every pass. thomas-hanrahan-marriage (run 2026-11-18 14:12) re-weighed `c_003` twice more after registering it and appended an analysed `c_004` while `c_001` and `c_002` stayed bare until the tool-call cap, and the attached-births proof gate held on `c_002`. Replaying every e2e run log's successful conflicts writes in call order, it refuses 3 of 52 writes across 250 run logs, all three that run's (the `c_004` append and both `c_003` re-weighs), each read (measured 2026-11-19, `npx tsx dev/measure-conflict-reweigh.ts`) |
| `conflicts` append, or update that sets `conflict_type`, `disputed_attribute` or `competing_assertion_ids` | **it does not restate a conflict already recorded**: refused when another `conflicts[]` entry, at any status, has the same `conflict_type`, the same `disputed_attribute` for a `fact` conflict (trimmed, case folded), and the same set of `competing_assertion_ids` (order and repeats ignored). Two records can disagree on a birth year and on a birthplace, which are two conflicts with two winners, so the attribute is part of what a fact conflict is about; an `identity` conflict over the same assertions asks one question. The existing entry is the one to update. The refusal names it, its status, and `research_query` `conflictId`. For an unresolved one it says to update it. For a resolved or moot one it says conflict-resolution reopens it, setting `unresolved` and clearing the resolution and analysis fields, and that proof-conclusion first removes a `resolved_conflict_ids` citation, in an earlier call. Its worked example is the plain update, not an append. A batch that writes the same conflict twice is refused saying so, without naming the id the first op would have taken, since nothing was written. Reads live `research` | Alpha feedback 2026-09-03 (a resolved conflict re-raised late in a long session). Measured 2026-11-03: of the 14 conflict appends in the committed unit run logs, **2** restate an existing conflict, both duplicates and both on the same `disputed_attribute`: `ut_conflict_resolution_008` (v4, run 2) over an unresolved `c_001`, after reading it by `assertionId` and getting 0, and `ut_research_001` (v17) over a resolved `c_001`. The 233 committed e2e final documents hold no such pair, so no landed write would have been refused. `duplicateConflictInvariants` |
| `hypotheses` update → `ruled_out`/`status: ruled_out` | `ruled_out_reason` non-empty | `validateResearch` (`"ruled_out is true but ruled_out_reason is missing"`) |
| `hypotheses` append/update setting **`status: "supported"`** | the mechanical evidence floor of `research-schema-spec.md` §5.9, both halves: **(a)** no `conflicts[]` entry whose `competing_assertion_ids` overlap this hypothesis's `supporting_assertion_ids` **or** `contradicting_assertion_ids` is still unresolved (`resolved` and `moot` both settle it), and **(b)** either ≥1 supporting assertion carries `record_basis: "stated"`, or ≥2 carry `record_basis: "inferred"` and cite ≥2 distinct `source_id` values. **Conflicts are matched by assertion overlap, never by shared `question_id`** — `eval/fixtures/scenarios/flynn-unresolved-conflict` is the fixture that separates the two: its `h_001` is `supported` while `c_001` is unresolved and blocks the same `q_001`, but names entirely different assertions, so a question-keyed predicate refuses a shipped, correct fixture. **Forward direction only** (lead ruling 2026-09-07): a hypothesis that clears the floor and was left `active` is untouched, and the spec's third condition — evidence consistency, no logical or geographic impossibility — is a genealogist's judgment call and is not attempted. Gated on **any of the three coupled fields** — `status`, `supporting_assertion_ids` or `contradicting_assertion_ids` — not on `status` alone: the invariant couples the status to both id lists, so an op touching a list breaks it without naming the status, which is the skill's own documented re-invocation path ("only link the evidence and leave the status unchanged"). A narrative-only update naming none of the three is not refused. An empty `supporting_assertion_ids` at `supported` is **refused** (it carries no evidence), contrary to the issue's accept-list wording; a dangling id that resolves to no assertion simply counts as nothing. Read from the **pre-call snapshot**, both halves, per ADR-0011's criterion: `conflicts` belongs to `agent:conflict-resolution` and `assertions` is written by `extraction_append` (it was `skill:record-extraction`'s, since retired, when this was decided), neither of them this author's own prior step — so a live read would let a session satisfy this gate with a write made inside the very call it gates (the `conflicts` hook arm denies a main-thread resolve where a hook binds, which is not every plane, and does not change who must satisfy the precondition). A same-batch resolve-then-promote is therefore refused, and the refusal says to settle the conflict in an earlier call. **Both halves' refusals say so**, since both read the snapshot: a batch that appends a valid `direct` assertion and promotes on it is refused saying there is no direct assertion, so half (b)'s message ends "Assertions appended in THIS call do not count — append them in an earlier call, then promote". The refusal names which half failed and the ids involved; the same wording as the eval validator, with ids bracketed and comma-joined, plus a remedy clause the pytest-facing Python text does not carry | The rule shipped as SKILL.md prose and an eval validator (`test_supported_requires_evidence_floor`) and bound in neither Cowork nor hosted. **Measured cost: 0 of 9.** 17 ops set `status: "supported"` across 13 calibration run logs, of which **9 landed** (7 returned `ok: false`, 1 capture stripped) — a refused call is not a write (`replay.py`) — and none of the 9 fails either half. Corroborated by 0 of 44 `supported` hypotheses over 276 committed final states and fixtures. The snapshot read costs 0 further refusals: no calibration batch appends an assertion ahead of the promote, and neither batch carrying a `conflicts` op ahead of it is affected. The one batch it would refuse is in `_2491-exploratory-quarantine`, exploratory-only by lead ruling 2026-09-15. **Measured at 587d3c98d**, 2026-09-17, `eval/harness/scripts/count_supported_floor.py`; re-derive before quoting. ADR-0011 |
| `questions` update → `exhaustive_declared` | `search_stop.stopped_because` is a stop-gate value ⇒ `log_entry_ids` non-empty and `stop_criteria` non-null; a re-declare on an already-declared question is a **no-op short-circuit** (don't overwrite a settled GPS Component-1 record). Renamed from `exhaustive_declaration.declared` (2026-10-07) | `validateResearch` + audit |
| `questions` update whose fields include `audits_tree` | **a question carrying `audits_tree: true` keeps it**: an update setting it to anything else is refused. Read against the pre-call snapshot; marking a question that lacked it is allowed. Without it, a caller whose `confident` link the circular-corroboration audit arm refused could unmark the question and send the link again. | The audit arm (circular corroboration, below) reads the flag; nothing else may switch it off. |
| `questions` append/update whose fields include `search_stop` | every `search_stop.stop_criteria` string is at most **800 characters** (`STOP_CRITERION_MAX_CHARS`); the refusal names the criterion and its length. Scoped to ops that write `search_stop`, so a later edit to a question already storing a longer criterion is accepted | Measured 2026-11-02 over every `questions[].search_stop` / `exhaustive_declaration` `stop_criteria` object in `eval/runlogs/**/*final-research.json`: 188 objects, 1,316 strings, p50 378 chars, p90 708, max 1,589. 800 refuses 38 objects (78 strings); 1,000 would refuse 16 and 600 would refuse 81. The step's ask is 1–2 sentences. |
| `questions` append/update marking the question **resolved** | a `proof_summaries[]` entry must already carry this question's id in `question_id`. **Both spellings of resolved are gated** — `status: "resolved"` and a truthy `resolved` date — because they are one transition, and gating only the enum leaves the date as an ungated synonym an agent refused on one can reach through the other. Read **live**, not snapshotted: the summary and the resolve are two halves of one author's conclusion, so a batch that appends the summary first satisfies it. Concluding is the only way to close a question; one closed with nothing found still gets a `not_proved` summary saying so. **And no unsettled conflict disputes a source the conclusion relies on** — refused while an `unresolved` conflict's competing assertions share a `source_id` with any of its summaries' `supporting_assertion_ids`, **or while an `unresolved` conflict names the question in its `blocks_question_ids`** — the declared path, the only one that fires for a `not_proved` summary citing nothing, and checked whether or not any source is disputed — both read from the **pre-call snapshot**. `resolved` and `moot` both settle a conflict (`isSettledConflict`, the shared definition of settled), so a moot conflict disputes nothing; the disputed-source tier rule reads the same set | `status: "resolved"` is the orchestrator's stop condition and was a free write — 150 questions reached it across 154 runs from **11 different skill contexts**, neither owning skill claiming it. Measured cost: **0 of 146** corpus writes refused (142 status, 4 date-only). ADR-0011 |
| `plans` append | at most **one active plan per question** — a second `active` plan for the same `question_id` is rejected. When the conflicting plan's items are all `completed` or `skipped` (searched out), the refusal names the completing op (`{section:'plans', op:'update', entryId:'<id>', fields:{status:'completed'}}`) so the caller can batch it ahead of the new plan. When items are empty, missing or still have unfinished work, the message says "supersede" instead | `research-append.ts` ("already has an active plan"); [`skill-rewrites-for-persistence-tools-spec.md`](skill-rewrites-for-persistence-tools-spec.md) |
| `plans` append | the plan must end the call carrying **at least one item** — `items` absent, `[]`, or not an array is rejected. Two satisfying shapes, both already in use: the batched call (shell with `items` omitted, then one `plan_items` op per item carrying the shell's assigned id) or a non-empty inline `items`. **When the emptiness is caused by the call's own `plan_items` ops naming a different plan, the refusal says so** rather than reporting the empty array — the previous message named the symptom, and the model's next call answered it with `"items": []`, which then validated and persisted a document `research.schema.json` rejects. **Reaches only a non-terminal other plan.** Where the misrouted-to plan is `completed` or `superseded`, the `plan_items` precondition below refuses the op first and carries the same prescription, so this arm now covers an `active` other plan or a sibling created by the same call. Its *same-question* branch is now reached only through a created plan that is itself terminal: `planActiveInvariants` returns early on a non-active entry, so a call creating a `completed` plan for a question that already holds an `active` one still reaches it. Rare, and correct there — not dead code. Adds no refusal **beyond the row above it**: every call it catches is one the non-empty rule or the required-field check refuses anyway, so it changes which sentence the caller reads rather than whether the call succeeds. Relative to `main` the refusal of an `items: []` shell IS new, and it comes from the row above, not from this one | **Measured at 9a0eb98e5**, on the same traversal the required-object row below uses: ops in the `args` of each `tool_calls[]` entry, over tracked files under `eval/runlogs/` excluding `.ann.json`. Of **295** `plans` append ops, **280 omit `items`** (281 of the calls batch item ops), **6** carry a non-empty inline `items`, **8 send `[]`**, and **1 carries no `entry` at all** — so the satisfying shape is the documented one by a wide margin. Every count here moves whenever a run log lands in `main`, which is why the numbers carry a stamp and why `tests/packaging/corpus-figures.test.ts` asserts the *claims* rather than the counts: that the documented shape is still the norm, and that no row claims a shape is absent while the corpus holds it. Re-derive before quoting. Neither is a *misrouted* plan — the item ops that followed filled the plan the call had just created — and the misroute arm fires on the three unit runs described in the guardrail register's own row for it, not on either of these. `checkRequired` in `validateResearch`'s plans loop had enforced the key and neither the type nor the length. **Two of the five** sources of truth were failing to enforce it, not one: the JSON Schema in both trees, the prose table, `validator.ts` and `packages/schema`'s TS `interface` are the five, and the last two were the ones that had drifted — the validator checked only that the key was present, and the interface typed `items` as `PlanItem[]`, which admits `[]`. Both are fixed here (the mirror as a non-empty tuple, held by a type-level assertion, since that package has a typecheck task and no test task) |
| `project` update setting `title` or `subject_person_ids` | rejected when the field already holds a non-empty value — set once, at project creation, never rewritten. Empty is per-type: `""` for a string, `[]` for a list, since `subject_person_ids` is seeded as an empty array rather than omitted | the ownership declaration's own statement of the harm: "a skill rewrites the objective, and every later skill plans against a changed goal it never agreed to." `objective` is not in this rule since 2026-11-03: it is rewritable, and the plugin hook keeps the rewrite on the main thread |
| `person_evidence` revision | revision is an `append` of the new entry **plus** an `update` setting `superseded_by` on the old one; never a field-overwrite-in-place that loses the prior link | [`research-schema-spec.md` §"5.7 `person_evidence`"](research-schema-spec.md#57-person_evidence) |
| `project` update → `status: "completed"` | **no unresolved blocking conflict** — reject while any `conflicts[]` entry has `status: "unresolved"` AND **any of three arms** holds: (a) non-empty `blocks_question_ids`, (b) a non-empty `identity_question` string, or (c) some member of `competing_assertion_ids` is an assertion whose `extracted_for_question_ids` is non-empty. Arms (a) and (b) are the *declared* link; arm (c) **derives** it from the evidence, because a conflict competing over an assertion a question was built on bears on that question whether or not the agent wrote the link down. Arm (c) is not narrowed to still-open questions — a conflict bearing on an already-concluded question still means that conclusion rests on unresolved evidence — and does not require the question id to exist in `questions[]`, since nothing reference-checks `extracted_for_question_ids`. `resolved` and `moot` both settle a conflict. Refused on the **union** of the pre-call snapshot and the live document, so a batch cannot settle a blocking conflict and complete in the same call. Tool precondition on the transition only — an already-completed document with such a conflict still loads (not a document-validity rule). The predicate is shared with `utils/question-state.ts`, which computes the per-question form for the router's advisory ladder | wilkins-death-kentucky e2e finding 2026-07-15: agent logged an unresolved identity conflict (wrong-person certificate, 43-year birth mismatch) and completed anyway; GPS Component 4. Arm (c) added because the declared fields are not reliably written — 42 of 75 (56%) corpus conflicts carry neither, and the two-arm gate saw 5 of the 14 unresolved conflicts held by completed runs; measured at f459af71b with `dev/replay_completion_gate.py`. See `guardrail-enforcement-spec.md` §5 for the refusal measurement and its per-refusal inspection |
| `person_evidence` **append** requiring a recorded score | rejected when the persona is reachable (`personaReachable`, unchanged) and no `same_person` score is recorded for that pairing in `results/.scores/`. Looked up on **`(assertion_id, tree_person_id)`** -- the pair the writer is called with and the pair a `person_evidence` entry carries, so the two sides cannot disagree -- and then by the persona arm described at the end of this row. Keying on the PARTY instead was wrong and was caught in review before shipping: the fetched route resolves a real `persons[].id` where the assertion carries `record_persona_id: null`, so a legitimate score was filed under what was resolved while the reader computed the key from the assertion, and the gate refused exactly the links whose call HAD been made. Persona granularity (ADR-0009 constraint 3) survives because an assertion carries one `record_role` and one `record_persona_id` and so IS a (record, party) pair: a second persona of an already-linked record is a different assertion. The assertion is resolved against this call's own batch as well as the document, or ordering the link BEFORE its assertion skips the gate. **Requiring** a score is scoped to `append` (the supersede pattern updates an old entry's `superseded_by`, and refusing that would make an unattested link permanently unretractable); **forbidding** a fabricated one also applies to an `update` that writes `match_score` OR RE-POINTS the link (`assertion_id`, `person_id`), since append-only left the same two-call bypass open and `person_evidence` declares no `allowedFields`: moving an attested link onto an unattested assertion carried the number across untouched. An update's attestation is prefetched through its POST-MERGE assertion, or a legitimate re-point is refused for work that was scored. A pairing the tool can prove CIRCULAR at write time is exempt from needing a score but refused if it CARRIES one. **Reachability excuses a MISSING score, never a fabricated one**: an unreachable link may leave `match_score` null, but one that carries a number still needs an attestation. Gating the whole arm on reachability left `ut_person_evidence_014`'s actual defect open, because a stub minted by `tree_edit add_person` carries no source ref (so the circular walk is false) on a full-text assertion (so reachability is false) and both arms were off at once. Circular means the person was CREATED out of this record: a FamilySearch PID or presence in `starting-tree.gedcomx.json` rules it out before the source-ref walk runs, because a long-standing person with one record attached satisfies the walk too. The walk reads every research source citing a ref's `S` entry (`refsReach`), not only the last: two sources can cite one `S` entry, and reading the last one hid a record or showed one depending on source order (C9s). The check is on the attestation's PRESENCE for the pairing, not on the value written against it: a link that carries a DIFFERENT number from the recorded one still passes. **A `match_score: null` link beside a recorded attestation for that exact pairing is refused too:** checking only whether an attestation existed, not whether the link being written carried it, let a caller call `same_person`, get a score back, and still file the link with `match_score: null` -- which reads as unscored even though a number was obtained. The refusal names the recorded score and tells the caller to write it, or to retract it with an update instead of an append (append-only scoping, above, already lets a null update through). This refusal sits before the reachability short-circuit: reachability excuses a MISSING score, never one that was actually obtained and then dropped. It does not reach a circular/minted pairing (that arm returns before this one runs) or the attachment-link exemption (an internal-flag `extraction_append({ personId })` call skips the whole gate). Being a precondition, it fails the WHOLE call: a batch carrying one unattested link lands nothing, including its valid sibling ops, rather than committing an assertion whose link was rejected. **One exemption, by tool identity:** an `extraction_append({ personId })` append of the attachment shape (`speculative`, no `match_score`, `ATTACHMENT_LINK_RATIONALE`) needs no score, because the baseline step assumes every attachment is correct and runs no `same_person` (lead, 2026-10-19). Only that code path sets the internal flag, so an MCP caller writing the same entry is still refused. A person carrying an attachment link is never read as minted from the record, since only an imported person has attachments; otherwise, in a project with no starting-tree baseline, the reused import `S` would make any caller's link to that person circular-exempt | Step 3 of the lead's 2026-09-07 ruling, after PR A made the call cheap and made it record. Until it shipped, `match_score` was caller-fabricable and ADR-0009 constraint 2 conceded the point. Measured at 4036bd3184 over 192 committed e2e runs (9,223 links): 7,333 reachable and needing an attestation, 509 unreachable of which **3** carry a score and are still refused, 1,381 circular-exempt of which **26** carry a score and are refused. Re-derivable with `dev/replay-score-gate.ts`. **The null-beside-a-recorded-score case** is measured separately, by `dev/replay-null-score-links.ts`, which re-derives scores from each run's own `tool_calls` rather than reading `results/.scores/` (the committed corpus has none): over 244 committed e2e run logs with a final document, 1,090 links carry `match_score: null`, of which **75** sit beside an exact-key `same_person` score, 71 of those below 0.5, all 75 `probable`, and none superseded (figure is a lower bound: only the exact-key same_person shape is replayed, not the persona arm or a batch `matchRelatives` call). Cross-checked against `packages/engine/plugin/agents/person-evidence.md` (the circular/minted exemption at line 441, the persona-unreachable exemption at line 473): none of the 75 is a null the agent body itself permits. Both narrowing arms were measured, not assumed: without the PID/starting-tree discriminators the circular arm refused 232 links, 206 of them pre-existing people rather than minted stubs (184 caught by both discriminators, 22 by starting-tree membership alone, and 0 by the PID test alone -- on the 191 runs with a committed baseline every PID-shaped person is also in it, so the PID arm earns its place only for a project with no starting tree; the 3 PID-shaped ids absent from a baseline are all in `william-ferber-ancestry`, which commits none, so they are unverifiable rather than counterexamples); and exempting a tree person with no refs at all would cover a further 1,131 links, which ADR-0009 already refuted as a basis. **The persona arm removes the redundant calls the assertion key cost.** A score is a function of (record persona, tree person), not of the assertion, so the exact key made several assertions describing one persona each need their own call for the identical number (measured at 4036bd3184: 9,223 calls for 3,616 distinct pairings, one needing 14). When the exact key misses and the link's assertion carries a `record_persona_id` P that the record's assertions (gathered with `sameRecord`, canonical ARK) give exactly one role, the gate also accepts an entry that names P as the persona it compared, for the same tree person, with `party_resolved: true` and a `record_role` the record gives P. It is not the party key the exact key replaced: it fires only on a persona id this tool verified at write time (PR A's defect needed the assertion to carry null), it reads the compared persona rather than the assertion the call was filed under, and `party_resolved` keeps entries from earlier builds — which could name a persona they did not compare: a multi-person record scored its first person whatever id was asked, and a `recordRole` call filed the assertion's own persona — to their own assertion. An id the record gives several roles shares nothing; an assertion that names a second person (`isTwoParty`: a relationship, marriage or parentage, a couple event, a fact about another person) shares only when another link, in the document or this call, ties a one-party assertion of the same party, and none of another party of the record, to the same tree person (parties keyed by `recordPartyKeyer`, as the relational gates key them, over the record's live assertions), because otherwise its link may be about that other party and the arm can only see the assertion's own persona; and an assertion with no persona id keeps the exact key, except on a record whose live assertions carry no persona id at all (a researcher's capture), for an assertion whose log entry reads as projected (`readsAsFetched`, the derivation `same_person` files `record_source` by). There the party is the `record_role`, the key the projection `same_person` scores such a record by, and the gate accepts an entry with `party_resolved`, `record_persona_id: null`, `record_source: "projection"`, the same tree person and that role. A fetched or id-bearing entry never answers that lookup, so the fetched route's resolved id (PR A's defect above) can only make it miss. An assertion created by the same call and carrying an already-scored P passes, since the score exists; this is reachable only from engine callers, as an MCP caller cannot append assertions. Measured with `dev/replay-score-gate.ts` over 224 committed runs: 8,349 scores needed under the exact key, 6,385 under the persona arm. The risk of a wrongly extended score is not measurable offline (committed runs carry no `.scores` files); it is bounded by the guards above and measured by the first post-change panel run. Where the arm applies, the refusal names the persona, so the agent makes one call per persona rather than per fact; a two-person assertion's refusal names only the `recordRole` remedy |
| `person_evidence` append/update declaring `core_identifier_conflict` | rejected unless `confidence` is `speculative`. Reads the entry's own field and nothing else — no tree read, no re-reading of the record — which is what makes it a precondition rather than a prompt rule (ADR-0011's first question). The cap applies to `confident` **and** `probable`; a whitespace-only or null value is not a declaration. Clearing the field to null is the escape when the conflict is explained and does not bear on identity. The refusal tells the caller to write no entry for the pairing: since 2026-11-15 `person-evidence` writes no link when a core fact of the person the request is about conflicts (lead). The gate still accepts `speculative`, which that agent writes for one case only, a parent of a linked person whom the record names differently | The prose form did not bind, twice: `agents/person-evidence.md` carried "a qualitative conflict caps confidence regardless of score" using the same 0.85 figure as the failing test, and a Step 3 forcing function that made the agent WRITE the verdict still let it argue past the verdict in the next clause (`ut_person_evidence_012`, `_024`; single-test rounds 2026-09-23). **Refuses zero existing writes**: the field is new, so no committed entry carries it — compare the score requirement in the row above, which was `personEvidenceScoreWarnings` until it graduated on 2026-09-24; the reason a CONTRADICTION cap stays measured-first is that `speculative` is 344 of 22,050 committed person_evidence writes (1.6%) and an inferred cap would hit live traffic. **A surname arm on this row was measured and set aside** — refusing a `confident` link when the project documents the person under another surname does not reach the link it was written for (in the motivating `jimmie-jewel-neal` fixture that link is `confident` only in the two runs where the tree records the person under a single surname, and a `Couple`-with-`Marriage` escape clears her in all six regardless), while inside that same fixture it refuses 80 other links, 74 of them on the fixture's own subject. For scale it fires on 858 of 5,752 (14.9%) committed confident links, measured at 8296d1527 over 204 committed e2e final states — context rather than the reason, since ADR-0011 limit 2 rules that a rate never substitutes for inspection. The three facts, the escape-arm breakdown, and the one earlier argument deliberately not carried forward (the patronymic half, which inverts shipped doctrine) are in `guardrail-enforcement-spec.md` §9, "Options set aside"; re-derive with `dev/measure-surname-arm.ts` |
| `person_evidence` append, or update setting `confidence`, `move_bridge`, `assertion_id`, `person_id` or `superseded_by`, at `confident` across an unexplained move between countries | rejected unless `move_bridge` names what explains the move. The move is read from the documents: the country of the linked party's own residence/census assertion on the record (failing that, the household head's), against the countries of the tree person's Residence and Census facts. A fact counts only through a source other than the record being judged and not one linked to this person only below `confident`, so neither the record nor a capped link vouches for itself. An unchecked attachment link is not such a capped link: its source is the import's own `S`, which an imported residence fact already cites, and counting it would stop that fact vouching for every subject the baseline step links. Countries come from `canonicalCountry` (place-resolver), with US states and state codes read as the United States, and border-shifting countries grouped (British Isles incl. Ireland; Germany, Poland, Austria, Hungary, Russia, Switzerland; Norway, Sweden, Denmark). An unrecognized name reads as no country and the check stays silent. `probable` is never refused, and an update that touches none of those five fields is not re-checked: a re-pointed link is a new pairing, as the score gate reads it, and clearing `superseded_by` brings a retired link back, so an un-supersede is judged like an append (MV1). An update after which the link is superseded is not checked, since a retired link asserts nothing | The prose cap in `agents/person-evidence.md` held about two runs in three (`ut_person_evidence_g7m`, suites 2026-10-06), each failure a different misreading. **Refuses 0 of 5,893** committed confident links across 310 fixture and e2e documents (2,617 with a recognized country on both sides). A first version reading every last place segment as a country refused 147, all place-name variants (Norge/Norway, México/Mexico, NJ, a bare town), which is why it fails open. The `superseded_by` trigger refuses no committed call: of the 465 committed `person_evidence` updates, 5 name `superseded_by` and none clears it (measured at ed4f73911 by `packages/engine/mcp-server/dev/measure-namesake-cap.ts`) |
| `person_evidence` append/update at `confident`/`probable` | rejected when the record's own assertions about the SAME party (the persona id, else the role, read across the record: an assertion with no persona id joins the one persona carrying its role when it comes from an extraction that set no persona id and names one person at that role, and a persona id worn by several roles keys on the role — `recordPartyKeyer`) state a birth place, or a birth/christening date, that contradicts the tree person's birth fact. Place compares `birth` only (a christening place is the church, not the birthplace). Two places agree on their text or, when both carry one, on their resolved `standard_place`, and they agree when one is `compatiblePlace` with the other — the top level one names appears in the other with every level below matching — so a place written without its country ("Staffordshire, England" against "West Bromwich, Staffordshire, England, United Kingdom"; "Georgia" against "Georgia, United States") is not a contradiction. A disagreeing pair then counts only when the two places are in **different countries** (read offline: the last segment `canonicalCountry` recognizes, else a standard place's last segment, which is always its country; a trailing United Kingdom gives way to a country named before it, so England against Scotland, or against "Dublin, Ireland, United Kingdom", differs, while a bare United Kingdom does not differ from a constituent; a US state is not read as the United States, since "CA" is also Canada) or further apart than the era allows: 25 mi before 1850, 250 mi for 1850–1949, 500 mi from 1950, a range touching two eras taking the larger (`birthThresholdMiles`, shared with `person_warnings`), over every year in the tree birth's `date`/`standard_date` and the assertion's `date`. The coordinates of both `standard_place`s are looked up before the ops apply, replaying the call's own assertion updates, from the FamilySearch Places API under a 10 s budget, only for pairs that disagree and are not already known to be in different countries; a Places outage leaves the pair without coordinates, and so does a place FamilySearch gives no coordinates, whose other names below are kept. For both sides of every pair that disagrees, different countries included, the lookup also reads the English full names of every representation of the same FamilySearch place, and two places that agree under one of those names agree: a historical jurisdiction resolves to another country than its modern name ("Russia" lists "Russian Empire" among its names; "Upper Canada, British North America" and "Ontario, Canada" are one place), and FamilySearch keeps both as one place. The names are read beside the coordinates under the same 10 s budget, so a slow names read never costs a place its coordinates, and a failed names lookup leaves the pair judged as before; a spent FamilySearch request budget fails the write, as the coordinates lookup does. It **fails closed**: with no country difference, a pair caps unless both sides carry a `standard_place` with coordinates, neither is a whole region and they are not two counties against each other (Places type continent, country, dependency or protectorate, colony, state, province, territory, region, prefecture, governorate, or principality or emirate, read case-insensitively without a "(Top level)" qualifier, whose coordinates are its centre; a county or municipality still gets a distance, except against another county, since two counties named as a birthplace are two places), and some year is known (fail-closed: review-ready decision, 2026-10-14; the region and county rules: decided at implementation, 2026-10-15). A birth place that is a non-place phrase ("Same House", `isNonPlacePhrase`) states nothing and is skipped. Date compares birth and christening alike (a baptism follows birth closely) at a 5-year threshold, since the tree side is routinely a circa year. Silent when the contradicting claim is `information_quality: secondary` or an informant with no proximity to the birth, or was set aside by a settled **fact** conflict on the attribute that arm checks: a competitor other than the `preferred_assertion_id` of a `resolved` one that names a preferred assertion, or of a `moot` one whose `independence_analysis` and `weighing_analysis` are both non-blank strings. A moot one releases nothing while a `conflict_type: "identity"` conflict, at any status, names the record person behind any of its competitors, since `moot` is also how a fact conflict ends when its record turns out to be someone else. Status does not exempt one: a `resolved` identity conflict does not say which way it settled, and one in the corpus prefers an assertion of the person its rationale rejects. The doubt is read by record person (the record and its party key, as above), not by assertion id, because an identity conflict usually names the persona's name assertion rather than its christening. Released on the place arm when `disputed_attribute` is a birthplace and on the date arm when it is a birth date or year, matched against an exact list so a free-text attribute releases nothing; an identity conflict, an unresolved one, a moot one carrying only its `resolution_rationale`, or one about another attribute still caps. A moot that means "a different person" with no identity conflict beside it cannot be told apart from the documents, and releases. The refusal names how a conflict lifts the cap, that a moot does not while any identity conflict names the record's person, and that conflict-resolution writes it, since person-evidence, which reads it, may not write `conflicts`. A two-party relationship assertion is checked on both arms when another live link (the document's, with this call's appends and updates replayed over it) ties a one-party assertion of the same record to the same person through one of the assertion's two parties — its own, or the one `structured_value.related_person_role` names: the link is then about that party, and when siblings tie both parties to the person both are checked. With no such sibling it is silent, because which of the two people the link names is not decidable from the documents. Which link lands first does not matter: an append or re-pointing update of a one-party link, at any tier, is refused when it gives a party to a live `confident`/`probable` relationship link that this gate would then refuse, unless the same call lowers that link (`scopedRelationalLinkInvariants`); a relationship link already refused without this link is not counted against it. An `update` that sets `superseded_by` is exempt, since it retires a link; an `append` is never exempt, whatever `superseded_by` it carries. **Attached births.** Also rejected when the tree person's own FamilySearch-attached records disagree on birthplace and the record sides with one of them. The attached births are the assertions that ever had an attachment link to the person (`isAttachmentLink`), so a checked replacement of one keeps it, while one is still linked to them, or ruled out when a `rejected_links` entry for them names it or any other assertion of the same record party (a researcher rejects a record through the assertion they were shown, most often its name); one retired with nothing in its place drops out. Only `birth` facts naming a place, from neither a `secondary` nor a no-proximity informant, are read, and no settled conflict sets one aside: a conflict between two attached records is an agent weighing the tree, which the lead ruled out (2026-11-13), and thomas-hanrahan-marriage's `c_001` settled exactly that the wrong way. They contradict when two from different records neither agree nor fall within the distance band above, the tree person's birth date giving the year when a census birthplace carries none. Two places agree here under any of their FamilySearch names too, as on the place arm, so "Upper Canada, British North America" agrees with "Ontario, Canada" and with "Canada"; the lookup reads them for this arm's places as well. The record sides with one when one of its own birth places, scoped as the place arm's are, is near one of such a pair and not near the other; no settled conflict releases the record's side either, since a conflict that set it aside against an attached birth is the same weighing, and a `moot` one with both analyses releases every competitor, near meaning agreeing or within the band; one near neither, or a record stating no birth place, is left to the arms above. It also fires when that place is near a ruled-out attachment and near no live one, so the correct ruling on a conflation does not lift the cap, and it reads a record that is itself one of the attachments, so raising one of two contradicting attachments is capped too. The refusal adds that a fact conflict between the attached records does not lift it, and that the researcher's own rejection of the attachment that is not the person's does; when the record sides with a ruled-out attachment it adds instead that no conflict lifts it, since the researcher has already ruled. Tier `speculative`, the gate's, not `probable`: `countsForProofGate` counts every live non-speculative link, so a `probable` link would still carry a proof. The re-run `run-2026-11-17_12-41-35` never extracted the civil registration, so it did not exercise the cap. It caps the person's own links only, not the record's links to that person's relatives, so it does not by itself stop a proof resting on those: thomas-hanrahan-marriage's `ps_001` also cites the Ballylooby register and the civil registration's parent links. Without coordinates a same-country pair counts as far apart, so a same-country conflation still caps while the near half fails open. An attachment link added after a `confident` link is not re-checked against it; person mode (§11.8) runs at setup. At a merge, where an unresolved place reads as near, a link the merge moves is judged against the survivor's combined attachments and the arm fires less; the survivor's own links are not re-judged. Labelled cases: `packages/engine/mcp-server/tests/guard-cases/core-identifier-contradiction.json`, replayed through `coreIdentifierContradictionInvariants` | Refuses **0 of 323** committed confident/probable fixture entries. Over the 323 committed fixture and e2e documents (10,086 confident/probable links) the place arm refused **1,067** with `compatiblePlace` alone, almost all one place written with and without its country, and refuses **138** with the alignment above, nothing it did not refuse before (2026-10-12). Over the 337 committed fixture and e2e documents (10,438 confident/probable links) the arm before the distance test still refuses 138, the non-place-phrase skip silences none of them, and the country and distance test leaves **64**; the 74 it silences were read individually, and are one place spelled two ways or neighbouring places (most within 20 mi) and the cruz-corona-ancestry premise against its record (85 mi, 1910) (measured 2026-10-15, `npx tsx dev/measure-birthplace-cap.ts`). The four scopings and what each removed are in `guardrail-enforcement-spec.md`'s §5 row for this cap. Replaces three prose attempts and one self-declared field, each measured not to bind (`ut_person_evidence_012`, `_024`). The two-party arm adds 11 refusals over 302 committed fixture and e2e documents (9,736 confident/probable links), every one already refused for that persona by the one-party arm; running its place arm too would then have added 247, every one a less specific place that `compatiblePlace`'s country-first comparison read as a contradiction. With the comparator aligned on the top level and both arms and both parties live, over 350 documents (10,607 links, live coordinates) the gate refuses 165 against main's 142: 44 added, every one citing an assertion the one-party arm already refuses in the same document, and 21 released — 14 on a resolved-and-lost assertion and 7 in one spriggs-parents-1898 run whose extraction stamped one persona id on the whole household (measured 2026-10-21, `npx tsx dev/measure-core-identifier-gate.ts --coords`, diffed against main with `--list`). The moot release (an alpha session's 1786 group baptism, 12 and 9 years after the births, found to be a late baptism and marked moot, had kept all 12 of its links capped) changes nothing over 407 fixture and e2e documents (11,679 confident/probable links): 286 refused before and after, the `--list` output identical (measured 2026-11-06 without `--coords`, which cannot move it: the corpus's one moot conflict, `ogletree-children` c_006, disputes `birth_year` with both analyses, the date arm reads no coordinates, and its gaps are 1-3 years). Of the 411 committed scenario and e2e research documents (`git ls-files 'eval/fixtures/scenarios/*/research.json' 'eval/runlogs/*final-research.json'`; the script reads the 407 of them with a tree beside them), 1 holds a moot conflict, so the unit tests are the proof. The attached-births arm refuses **5** over 449 committed fixture and e2e documents (12,192 confident/probable links), all of them `M8R7-2TR`'s links to the 1872 Irish civil registration in thomas-hanrahan-marriage `run-2026-11-09_12-14-54` (`pe_088`–`pe_090`, `pe_093`, `pe_095`). Without coordinates the whole gate refuses 274 against main's 286: those 5 added and 17 released by the other-names agreement, which also compares one side's text with the other's standard place, every one read and every one the same place written two ways — morris-jenkins-marriage's "St Ishmaels, Carmarthenshire" against "St Ishmael, Carmarthenshire, Wales" (6 links) and susan-miller-birth's "Forfarshire, Scotland" against "Kirriemuir, Angus, Scotland" (11 links in three runs; Forfarshire is Angus's historic name); main refuses none of the 17 once coordinates are looked up (measured 2026-11-16, `npx tsx dev/measure-core-identifier-gate.ts --list`, diffed against main). Five people in that corpus carry two or more readable attached births, so it cannot show how often the arm caps a correct link; the script exits 2 if the corpus stops holding one it refuses. Live, over the 183 e2e subjects person mode could walk (`npx tsx dev/measure-attached-birth-conflicts.ts`, 2026-11-16, which runs person mode on a copy of each fixture's starting state and reads every attached record), 17 people carry two or more readable attached births and 2 contradict: John and Mary Hanrahan in thomas-hanrahan-marriage, both the conflated family the fixture resolves. Before the other-names read, william-sloan-spouse's couple also read as contradicting, an 1850s record resolved to "Upper Canada, British North America" against later ones resolved to "Ontario, Canada". With live coordinates and the other-names read on both arms, the gate refuses 163 of the 12,192 links against main's 165 (measured 2026-11-16, `npx tsx dev/measure-core-identifier-gate.ts --coords --list`, diffed against main): the 5 above added, and 7 released, all wendel-weichel-mother `run-2026-09-09_16-43-12`'s links of one 1910s census household that says "Russia" against a tree birth in "Selz, Odessa, Kherson, Russian Empire", read individually. A cold names lookup took 240-500 ms a place, about what its coordinate lookup takes, run in parallel under the same 10 s budget |
| `person_evidence` append/update → `confident` | rejected when the linked assertion is **doubtful** — its `value` carries an uncertain reading (`[?]`), or a live page reading names it in `disputes_assertion_id` (lead ruling 10, 2026-11-05) — **and** no other live `person_evidence` row ties that `person_id` to a distinct record. The refusal names both exits: lower the link to `probable`, or stop citing the value. A researcher's own reading is not doubtful. Conjunctive on purpose: a `confident` link off a single *clean* record is the ordinary case and stays legal | audit theme 8; `record-extractor.md` (since retired) epistemic cap |
| `proof_summaries` append/update, tier above `not_proved` | **lead ruling 10 (2026-11-05):** rejected when it cites (top level or a claim) an assertion in a dispute group — a disputed index assertion or a reading disputing one — unless the narrative or a claim's `claim`/`finding` text **names every reading**. Literal form: each reading's `value`, with `[?]` removed, whitespace collapsed and case folded, matches `(?<![\p{L}\p{N}])<reading>(?![\p{L}\p{N}])` (flag `u`) in the same-normalized text; a shorter reading counts only where it is not inside a longer reading that contains it ("Harriet" inside "Harriet Ann"). A paraphrase ("the page gives a different name") does not satisfy it — the accepted direction. A proof that cites the researcher's own reading (a disputing assertion under a `user_provided` entry) is settled and not checked; one that cites the index value or the page's `[?]` reading in that group is still checked. Runs on every write of the summary, not only one that touches the narrative, so a summary written before the page was read is refused on its next edit. A `confident` link or a conflict preference written before the page was read is left as written: those rules run on write only, and this gate is what catches a conclusion leaning on one. The refusal names both exits: write both readings in, or stop citing the value | lead ruling 10, 2026-11-05 |
| `person_evidence` append, or update that moves a live link onto a new pair or revives a retired one | rejected when `rejected_links` names that exact `(assertion_id, person_id)` pair. The refusal quotes the researcher's `reason` when one was given. Exact pair only: rejecting "this record is not Mary" says nothing about her sister or about another record for Mary. An edit to a link that already exists (a rationale, a lower tier, a supersede) is not refused | `rejectedLinkInvariants`; `research-schema-spec.md` §5.14 |
| `person_evidence` append, or update that moves a live link onto a new pair, revives a retired one, or raises a `speculative` link, at `probable` or `confident` | **rejected when the person is a `blankAddedPerson`**: added during this research (not a FamilySearch id, not in `starting-tree.gedcomx.json`, holding no attachment link) and carrying no source ref on its node, names, facts or any relationship it is in, with no namesake (a `namesakes` row, or a same-named relative in the tree): the namesake cap decides that person's links, and a speculative link must not let a record land on it first. `tree_edit add_person` makes such a person, so nothing records which record it came from, and the link would vouch for it anyway. A stub the researcher stated carries its source on the relationship and is not blank. The refusal names the order that keeps `same_person` ahead of the write: a `speculative` link with its score, then the `materialize_facts` call that writes the persona onto the person (with the linked assertion's `recordId` and `recordRole`, and for a two-party assertion the named-party form as well), then raising the link. `materialize_facts` writes onto a blank added person once any live link ties the record to it (`tree-materialization-spec.md`, the link rule); with no link at all the write would make the person read as minted from the record, and the link after it would need no score. Silent at `speculative`, which asserts no identity; with no starting-tree baseline, which cannot tell an imported person from an added one; for an attachment link; for a retired link; and for negative evidence (`record_role` or `record_basis` `absent`, an assertion written before the `record_basis` rename included), since no persona can be materialized from an absence. Reads the live tree | Measured 2026-11-04 over the committed e2e final documents: 1,121 of June and July's 6,113 links pointed at a person with no ref on any name or fact, and 8 of the 5,061 since August (3 persons: 2 record-derived stubs, 1 negative-evidence link, now exempt). `refLessAddedPersonInvariants`, `blankAddedPerson` |
| `person_evidence` append, re-point, revival, or update that raises the tier, of a one-party assertion | rejected when every record the linked person's source refs reach is the assertion's record (compared as one record whatever ARK spelling each assertion carries) and the person was not imported, and the record's live `name` assertions for that persona (its `record_persona_id` when the assertion carries one, else its role), not absent, give exactly one name and it is one the person carries (a structured value on the parts it holds, else the `value` against the name with or without its prefix and suffix), unless the tier is `probable`. A role the record gives more than one name (a census `child`) is not judged, since which person the stub is cannot be read from it. An append, re-point or revival is refused at `speculative` or `confident`; a raise only at `confident`; an in-place update that lowers the tier (same pair, still live) is never judged, while a re-point or revival is judged as a new link. The record names this person, so the stub's own facts are `probable`: not `speculative` (doubt about whether the stub is someone already in the tree belongs in the rationale) and not `confident` (no second record yet; once one is linked and materialized onto the person, `mintedFromThisRecord` is false and the cap lifts). Silent with no starting-tree baseline, which cannot tell a pre-existing person whose other refs no research source cites from one minted here; for a person with a namesake (a `namesakes` row or a derived pair), whose links the namesake cap lowers on purpose; for a link declaring `core_identifier_conflict`, accepted only at `speculative`; for an attachment link; for negative evidence; and for a two-party assertion | `mintedStubTierInvariants`. Measured at 6cf1d8560 by `npx tsx dev/replay-minted-stub-tier.ts` over every live link in 258 committed e2e final states: refuses 302 of 13,037, 286 `confident` (every one in a run from July to September, already against person-evidence's "do not use confident for a brand-new stub") and 16 `speculative` (11 stubs of one 2026-11-18 thomas-hanrahan-marriage run, 4 of a 2026-07-21 wilkins-marriage stub kept apart pending a conflict, 1 of a 2026-09-16 marina-lopez-parents stub minted from a mis-indexed persona). Over 176 committed unit runs that wrote links (1,712 links, 684 of them in scenarios with the baseline the rule needs) it refuses 2, both `ut_person_evidence_014`'s committed `speculative` link of the will's James Flynn, judged against the baseline `flynn-stub-needed` gained with this rule |
| `rejected_links` append | **`researcher_words` is a non-empty string**: the researcher's own message saying the pair is not a match, verbatim. Only the researcher rejects a pair (lead, 2026-10-20), and the engine cannot see who spoke, so the quoted words make a rejection written on a hedge, or in a turn the researcher never spoke in, visible. Required here and optional in the JSON Schema, so a row written before the field existed still validates. **The same write undoes the link**: every live `person_evidence` entry on that exact pair gets `superseded_by: "<rj_ id>"`, and every fact on that tree person carrying the pair's `assertion_id` is removed, unless the fact's `sources[]` also carries a `ref` other than the `gedcomx_source_description_id` of the assertion's research source. Another ref means another record (`materialize_facts` stamps `assertion_id` only when it mints a fact and adds a ref when it corroborates one), so that fact is kept and named in the response. A fact with no `assertion_id` is never removed, and names and relationships carry none, so the response names the person and says they may still carry names or relationships from that record. Nothing changes when the pair has no live link. All-or-nothing with the rest of the call. **`rejected_links` update** may set only `reason`: re-pointing a rejection would move it onto a linked pair without retiring the link, and `researcher_words` is a record | Lead ruling 2026-10-20; `retireRejectedLinks`; `research-schema-spec.md` §5.14 |
| `person_evidence` link a call asserts at `probable`/`confident` (an append, a re-point, an un-supersede or a raise) to a person with a `namesakes` row | **A recorded namesake caps the link at `speculative` unless something in its source ties it to the person.** One check, `namesakeCallCheck` over `assertedNamesakeVerdicts`, runs once on the call's end state, after the ops and §3.1's fact rewrite and before whole-document validation, so a row, an assertion and a tie may come in any op order. It judges only the links the call asserts: live at `probable`/`confident` after the call with an (`assertion_id`, `person_id`) pairing that was not before, or with a confidence above the strongest live link of that pairing before the call. A standing link, even one from before the row, is not re-judged, and a link from an absent-basis assertion is never judged and never ties. So a call that retires the only tie of a standing link is not refused: the link then stands untied, §5.6 lists it whenever a row of its person is written, and `materialize_facts` copies nothing through it (tree-materialization-spec §4.3). No committed document records a row, so no committed run shows it; the first runs that write rows measure it. Tree writes are judged as well: a record cited onto a row holder's fact or name through `tree_edit` or `tree_correct` must tie (`tree-edit-tool-spec.md` §4.5). In `namesakeVerdicts` the link's source R is its assertion's `source_id`; tie (a) reads R's document instead when every live assertion of R carries `record_document_id` (§3.5), so a party of another document of the source does not tie the link, and the refusal names the document. Tie (b)'s same-source skip, the co-resident exclusion, the created-from-this-source rule and the verdict's `source` stay on the `source_id`, so a split adds no voucher. And a party is the bare record id with the party `recordPartyKeyer` reads across that record (the persona id, else the role, read as the core identifier row reads it), so personas a source keeps on separate record ids stay apart. The link speaks for its own party, unless its assertion names a second person (`isTwoParty`) and no one-party assertion of that party on R is linked to the person; then it speaks for the parties of R whose one-party assertions are linked to the person at any confidence, possibly none. Either tie allows it. **(a)** Another live `probable`/`confident` link from R, by a party it does not speak for, to the person's spouse, parent or child in the tree (`gatherRelatives`) who has a given name of their own (`givenNameProblem`: not a placeholder, and not one that only repeats the given name of their own spouse, the way an unnamed wife is recorded: {prefix "Mrs.", given "James"}, "Wife of James" or "Mrs. J." for the wife of James) and was not made from R alone (`mintedFromThisSource`: every research source that relative's refs reach cites R's `S` entry; never a FamilySearch or starting-tree person), and whom the record does not give another relation (the role check): it fails when a party the link speaks for heads the household (role `head`, `head_of_household` or `self`; a numbered head is not read) and the co-party's role (`wife`, `husband`, `spouse`, `son`, `daughter`, `child`, `father`, `mother` or `parent`, any `_<n>` suffix dropped) names another relation, or when a relationship statement on R between the two, whose type and value agree, does; or, R stating nothing between them, when the two parties' roles do, read as circular corroboration reads them (`coPartyRelation`, either way round: a `father` beside a `mother`, or a `father_of_<x>` beside a `mother_of_<x>`, is her spouse, a `father_of_<x>` the parent of the `<x>`, so the `<x>` his child; a co-party assertion naming a second person and linked to the person it names is read by the role it names, `related_person_role`; chesworthrm, 2026-10-29). Only roles of the principal's own family are read (the principal, a spouse or head, and a parent of the principal: a grandparent such as `paternal_grandfather` or `father_of_father` reads wrongly there), only from the person's own one-party assertions on R (a link naming the person shows no role of theirs), and a numbered head is not. A two-party co-party assertion linked to the party it names is not checked. **(b)** An occupation, or a street address (a residence or census value that is no date, differs from its place and carries a house number: `#12`, `house 12`, `no. 12`, a number before a street name, past a direction letter or as an ordinal street, or after a street word as in `Hauptstraße 12`; a number from 1000 to 2200 before a name with no street word is a year, and a number after a division word, as in `District No. 7`, `Ward 12` or `Route 2`, is the division's), on R for a party the link speaks for (its own, if none), equal case-folded to the same field on the own assertion of another source's link to the person that was live at `probable` or better both before and after the call: a link cannot vouch in the call that writes it. The voucher must itself be allowed (grounding: the allowed set grows from the links tie (a) holds, through allowed vouchers, until nothing changes), and neither record may list a second party with the same first given name and surname, which the match could not tell apart (the co-resident exclusion). Grounding, the co-resident exclusion and the role check are the lead's items 6 and 7, ruled 2026-10-18. **The age exemption** (Dallan, 2026-11-05; chesworthrm and Dallan, 2026-11-06): a row does not cap a link whose record is dated less than 12 years (`NAMESAKE_MINOR_AGE`) after the row's `birth_year` (§5.6, the stamp) when the record makes the link's persona an adult: its role, any `_<n>` suffix dropped, is `head`, `head_of_household` or `self` (`HOUSEHOLD_HEADS`; `principal` alone is not one), or it holds an `office` on the record. The record's date is its latest dated event or office, any party (`pairRecordFacts`' `dated`), never a birth, christening or baptism, never the source's `when_created` and never a year read from a value. Each of those could make the namesake look younger than at the record: a household lists its members' births, so a younger brother's would date a census his elder brother heads. A row with no `birth_year`, or a record with no dated event, lifts nothing. A link no row caps is judged as a person with no row is (§5.9): with a namesake in the tree, by the pair tests and ties (a) and (b); with none, it stands on the exemption, one `{ kind: "age", row, age, marker }` tie per lifted row. A link that stands only on the exemption or the pair tests vouches for nothing (grounding). The partner check (§5.9) judges by ties (a) and (b) alone, so a partner's row the record would lift does not take the person's tie. A research-added row holder with no source ref, whose links the blank person gate leaves to the cap (row above), can so take a `probable` link that gate would refuse without the row, as a pair member's link the pair tests allow already can. Findings come before any whole-document validation error, op-indexed to the last op that wrote each link; the call writes nothing and appends the `person_evidence` worked example. Each opens `confidence '<c>' is not available on link '<pe>' to '<P>': namesake(s) of '<P>' are recorded (<ns_id>: <name>, <place>, <time_period>), and nothing in source '<src>' ties assertion '<a>' to '<P>'.` (a row from the same call reads `added in this call: …`), naming only the rows that still cap the link (a link only a namesake in the tree still caps gets §5.9's refusal), gives a clause for each tie that failed, and names the two ways out: write it `speculative` naming the namesake in the rationale, or first link what ties it. **Known let-throughs**, each a labelled `known_let_through` case: a co-party the agent links to a same-named relative; a relative with no sources, never read as made from the record; a relationship recorded from the record being tied, to a relative whose refs reach another record; a son's own household linked to his father and tied by the occupation they share; a two-party assertion linked to the person and to a relative, with nothing one-party of the person's party linked, which ties itself (refusing it would narrow tie (a) too; with no committed instance it stays a known let through under the lead's scope note of 2026-10-18). **Second caller:** `merge_tree_persons`, through `mergeNamesakeRefusals`, judges each live `probable`/`confident` link of one pair member as a link to the other when that other holds a row, on whichever side of the pair, on the pre-merge project with only the row holder's own pre-merge links vouching and a spouse, parent or child of the row holder whom the same call merges with someone judged as the person the merge makes, and refuses the merge if one fails (`merge-gedcomx-spec.md` §5b.2). Labelled cases: `packages/engine/mcp-server/tests/guard-cases/namesake-tie.json`, replayed through `namesakeTieInvariants` | Tie rules and the merge: the lead's answers of 2026-10-16. **Refuses nothing today**: 0 of 560 tracked research documents carry the section; its writers, the search-records, search-images and search-full-text agents, record a row once a search, page or transcript hit rules a same-named person out. With a row planted on every person holding a live `probable`/`confident` link across 211 committed e2e final states, each such link judged with every other as a voucher, it refuses **2,260** of 10,011 reading relatives from the final tree, among them 385 of the 2,297 subject links (43 in fixtures whose hint is the subject's own record, 45 a namesake's, 297 unlabelled) and 26 of 129 in must-fire fixtures, and **6,266** reading them from the starting tree (subject 894: 101 / 50 / 743; must-fire 31 of 129). Reading parties with `recordPartyKeyer`, as the cap now does, clears 69 final tree refusals and 24 starting tree ones against the per assertion key on the 212 final states at `b89d6add0`, 19 and 12 of them subject links (12 each in fixtures whose hint is the subject's own record, none whose hint is a namesake's), and changes no write time verdict, must fire refusal or voided tie. Allowed only through a co-party on another record id of the same source: 310 (119 from the starting tree); by occupation alone: 6 (0); by street address alone: none. A source holding two documents, mikkel-blyeberg-father's `src_004` (found by reading the 27 multi-record sources), let 2 links through, 4 with any cross-document tie, reading relatives from the final tree (none from the starting tree). Tie (a) now splits such a source by `record_document_id`; the committed runs carry no `results/` sidecars, so none of their assertions carries the field and the replay is unchanged by construction. At write time, over the 63 committed runs whose `person_evidence` `harness.replay` rebuilds exactly (of the 210 with a fixture), 187 calls carry `person_evidence` ops and 153 of them assert 3,509 links: it refuses **959** in 88 calls reading relatives from the final tree (subject 17 / 41 / 67) and **1,656** in 114 reading the relationships, refs and sources the run had recorded by the call (subject 22 / 46 / 136). The 47 must-fire links (8 hint records in georg-gajdosch-spouse and robert-lord-children, 2 runs) are all judged: 31 refused on the recorded relationships, 22 on the final tree; X9G3-FRG's 12 and NKKY-C2T's 4 (a co-party linked to a same-named relative) pass on both, and the final tree also passes the 2026-09-16 georg-gajdosch-spouse run's 9, tied through a Couple the run recorded from a marriage after linking it. Item 14b's two-party set clears 7 links on the final tree and adds no refusal; judging by source rather than one source per record clears the 310 (119) and adds none; and 11 (12) links are allowed only through their own assertion linked to a relative, the let-through above. Of the links it refuses, grounding voided a tie for 20 (33); the co-resident exclusion changes no committed verdict, and the role check none until it read roles: since then (2026-10-29) it voids a tie for 22 (2), refusing 2,333 rather than 2,311, every one a parent's entry linked to the child as well (birkeland-parents-1817 4, hannah-earnest-children 4, laurie-scotland-parents 4, angelina-aiello-parents 2, crowther-parents-marriage 2, ferber-grandparents 2, susan-miller-birth 2, wardell-parents 2). Measured at ed4f73911 by `packages/engine/mcp-server/dev/measure-namesake-cap.ts`, which runs `eval/harness/scripts/dump_namesake_call_states.py` for the write-time figures |
| `person_evidence` link a call asserts at `probable`/`confident` (the same links as the namesake cap above) to a person with a namesake in the tree: a parent, child or sibling of the same first given name, not known to be of the other sex | **A namesake in the tree caps the link at `speculative` unless the record tells the two apart** (§5.9). The same check, `namesakeCallCheck` over `assertedNamesakeVerdicts`, now judges a person who holds no row but forms such a pair, through `namesakeVerdicts` with `derivedPairs`. The link stands when tie (a) or (b) holds and the record would not tie the namesake as well, the namesake's siblings read among their relatives, or when the record still fits the person and rules every partner out by age, lifespan, adult role, the same record or the family limit, on dates from records other than this one. A link a row still caps needs tie (a) or (b), since a pair test says nothing about a stranger; a row holder's link the age exemption frees from every row (row above) is judged by the pair tests as a person with no row is. An `office` the persona holds counts as an adult role there. `materialize_facts`' copy gate reads pairs the same way (tree-materialization-spec §4.3). |
| `person_evidence` link a call asserts at `probable`/`confident` (the same links as the namesake cap above) to a person in the write-once `starting-tree.gedcomx.json` | **A doubted record is not proved by tree facts that came from it (circular corroboration).** `circularCorroborationCallCheck` runs beside the namesake check on the call's end state and refuses the link when the starting tree's only corroboration is the record's own. **Which tree facts corroborate (the proxy).** The link names none, so the tool reads what the documents decide: the tree *relationship* between the linked person and each parent or spouse the record's other parties name, read from the starting tree (not the live tree, and not the relative's own sources: a sibling's christening sits on a different edge and counts neither way; a live `person_read` of KP7G-9HX gave John and Harriet 18 and 20 sources, mostly siblings', while each edge to William carried only the christening). Role matching is `coPartyRelation`: `father`, `mother`, `parent` and `father_of_<role>` name a parent (of that role only); the other parent beside a father or mother, a `mother_of_<x>` beside a `father_of_<x>` (the same `<x>` only, never a `mother_of_bride` beside a `father_of_groom`; chesworthrm, 2026-10-29), `husband`/`wife`/`spouse`/`groom`/`bride`, and a household head against a spouse role, name a spouse; a relative of known gender must fit the role. **Circular** when the relationship carries at least one source, bar tree-as-source (a source titled "FamilySearch Family Tree", or with a `/tree/` url, counts as none), and every source is *this entry*: its url names one of the entry's record ids, or a research source of the entry cites its description. **Refused** when every role-matched relationship the baseline holds is circular and uncleared; one independent or unsourced relationship allows the link (an unsourced relationship is provenance unknown, per the 2026-09-11 ruling; this is a choice made here, since the 2026-10-18 wording reads per relationship). **This entry** (`sameEntryOf`): the linked assertion's record id, every record sharing a research source or a `gedcomx_source_description_id` with it, and every record carrying only names, genders, relationships and births, christenings or baptisms where a party's birth, christening or baptism has the same full date, the same place (`standard_place`, else `place`) and the same given name (a death certificate or census repeating the date is another record), which is how two indexes of one baptism that share no identifier are recognised (lead, 2026-10-18, "A — Same-day match"; no schema change). A year-only date matches nothing. **Cleared** by a source on that relationship in the live tree that is not this entry, or by one record outside the entry linked live at `probable`/`confident` to both the person and the relative, in any call (a census naming them together); a parent's link alone does not. **Subject alone.** When no role-matched relative exists in the baseline the same test runs on the person's own sources (person, names, facts): when every one is this entry the link is refused at `confident` and allowed at `probable` (Richard, 2026-10-12; the research schema calls one primary-informant source with no corroborating record `probable`). The refusal names the way through: find a record independent of `<record_id>` that corroborates it, or lower confidence to `speculative`. Not judged: a project with no starting tree, a person it does not hold, a standing link, negative evidence, and a two-party assertion (`relationship`, `marriage`), whose role is not the linked person's. **What it knowingly lets through.** An index the agent never extracted (its event cannot be matched); two indexes dated only to the year; an edge source naming another party's persona of a record that was never extracted, which reads as another record; any proof claim (`proof_summaries` is being reworked on its own); a two-party assertion. **The over-fire rate is unmeasurable today:** the committed starting trees predate relationship sources (20 of 2,036 relationships carry one), and re-capturing them now that `person_read` carries relationship sources is the step that measures it. **Audit arm** (lead, 2026-11-10: on a question that audits the tree, a tree fact of a person who cites the record being judged does not vouch for it). It runs on a `confident` link the two arms above allow, and on a two-party assertion, which they do not judge and which gets no verdict unless this arm refuses it (negative evidence and the rest of "Not judged" stay out). **Applies** when the link's record entry was extracted for a question carrying `audits_tree: true`: the union of `extracted_for_question_ids` over the entry's live assertions names one, or, naming none, an unresolved question carries it (one question is open at a time, so that is the question the record was found for); the refusal names the question and which of the two put it there. **Self-cited** when a ref on the starting-tree person (the person, a name or a fact) or on one of their starting-tree relationships is this entry, read as above, a ref to the tree's own source skipped as the subject arm skips it. The person's facts may then have come from the record whatever they cite, since project creation cites the FamilySearch tree source on every starting-tree fact. **Refused** at `confident` unless **cleared**, by an assertion of another record that meets all four: it is live and not negative evidence; it is linked live at `probable`/`confident` to the person; no starting-tree person or relationship cites its entry (a tree attachment is the claim an audit doubts, on whoever it sits); and it **agrees** with a live assertion of this entry's party linked to the person (the parties whose one-party assertions of the entry are so linked; a two-party assertion of the other record speaks for the person it is linked to). Agreement is the same year for the same event among birth, christening, baptism, death, burial and marriage; or, for life facts (birth, christening, baptism, death, burial, residence, census), the same county and the level above it (a US county and state; a British county and England, Scotland or Wales), read after dropping a trailing country so a place written with or without it keys alike, and agreeing as recorded (`place` with `place`) or, when both carry one, as standardized (`standard_place` with `standard_place`), never one with the other; a place that names no county matches nothing. A record that states another year for an event this entry dates for the party clears nothing, whatever else of it agrees: two stated years for one event are a conflict, not corroboration. A year either record left `inferred` (one computed from an age) contradicts nothing, since a census child aged 0 is often born the year before. A name, gender, relationship or age never agrees, and the clearing link's confidence label is not evidence: an undated birth index sharing only a name with the record (the alpha-feedback case of 2026-11-09) clears nothing however it is linked. `probable` is never refused by this arm, and a link an arm above refuses gets that arm's refusal. The refusal names the way through: another record, cited by no one in the starting tree and linked to the person, giving the same year for one of the record's events or the same county for one of its life facts. **It knowingly lets through:** another index of the same death or burial (`sameEntryOf` joins copies on birth events only, and nothing in the documents tells a second index from a certificate); an agreement that is coincidence (a common county, a same-year event of a namesake); a clearing record whose own link matched the same tree facts; a question of an audit objective that `question-selection` leaves unmarked. Unchanged by it: `same_person`'s score (one of the two placements the issue offered; the precondition binds where a flag would advise) and `independentLife` (§5.9). | Alpha feedback, 2026-09-25: the agent "proved" a christening from the parents' tree edges that the christening itself had created. **Measured at `e28bffc08`, `dev/measure-circular-corroboration.ts`** over 227 committed e2e final states and 10,417 live strong links: the gate applies to 3,360 (1,672 through a role-matched relative, 1,688 on the subject alone) and refuses **6**, all `confident`, subject-alone, in `ferber-marriage` (`guardrail-enforcement-spec.md` §4 reads those six). Planted, with the role-matched edges sourced to the record alone: **486 of 1,672** refused, 0 once another record sits on the edge; production starting trees now carry relationship sources, so the planted run is the closer guide (chesworthrm, 2026-10-29). A mother of `<x>` beside a father of `<x>` reads as a couple since 2026-10-29, so those parent entries go through the relationship path, where `probable` can be refused: 355 links moved there from the subject alone (1,317 reached it before), and planted they add 61 refusals, 27 `probable` and 34 `confident` (425 of 1,317 before). Re-derive before quoting |
| `proof_summaries` append/update setting `tier: proved`/`disproved` | the referenced question must already carry `search_stop.stopped_because` set to a stop-gate value (`question_answered`, `record_exhausted`, or `nothing_further_reachable`) **as of the start of this call**. Renamed from `exhaustive_declaration.declared === true` (2026-10-07) | `guardrail-enforcement-spec.md` §5; `proofSummaryInvariants` |
| `proof_summaries` append, or update setting `tier`, at any tier but `not_proved` | **at least one supporting assertion carries a live `person_evidence` link that is not `speculative`**, read from the **pre-call snapshot**. A conclusion correlates records about one person, and with no link no identity decision says the records are about anyone; a speculative link is a candidate, not an identity, and every unchecked FamilySearch attachment link is speculative. One link is enough, not all: a household's children and wife routinely stay unlinked once the subject is, so an all-linked rule would refuse 27 of the 211 committed e2e proofs. This rule refuses 5 of 206 (re-counted 2026-10-20): 3 from runs with no live link at all, and 2 that rest on speculative links only (cruz-corona-ancestry ps_001, robert-lord-children ps_001). A superseded link does not count; supporting ids absent from `assertions[]` are ignored, and a summary citing none passes. Tier-gated, so a narrative edit to a summary that predates the rule is not refused. The refusal names person-evidence and allows `not_proved` now. Mined from a Cowork run on Family Tree LZJF-J13: `probable` on 0 of 15 assertions linked | `unlinkedProofInvariants`; ADR-0011 |
| `proof_summaries` append, or update setting `tier`, at `proved`, `probable` or `possible` | **every parent side the summary cites has a cited parent-role assertion carrying a live, non-speculative `person_evidence` link** (`countsForProofGate`, as the zero-links row: an unchecked FamilySearch attachment is a candidate, not an identity), read from the **pre-call snapshot**. Cited ids are `supporting_assertion_ids` plus every `claims[].supporting_assertion_ids`. A role is a parent role when an underscore-delimited token of the lower-cased `record_role` is `father`, `mother` or `parent` (`record_role` is an open enum: `father_of_deceased`, `mother_of_child_1`, `groom_father`, …), excluding any role containing `grand`, `god` or `in_law` and the four `*_of_father`/`*_of_mother` grandparent roles. A side is cited by a parent-role assertion, or by an **unlinked** assertion whose `structured_value.related_person_role` is a parent role ("child of William Barker"), so dropping the parent's own assertions does not evade it. A linked "child of" assertion cites nothing: counting it refused 26 legitimate e2e proofs whose parent was identified on another record. **Per side, not per persona**, as proof-conclusion's gate is satisfied per person: the father linked as `father_of_bride` on the marriage satisfies his unlinked `father` persona on the baptism (creszentia-haas-birth). It is a side check, not a person check: any linked father-side assertion satisfies every cited father-side persona. A linked `parent` assertion satisfies either side, and either satisfies `parent`. `not_proved` and `disproved` pass: a disproof cites the parent it rules out. Measured with `dev/measure-unlinked-parent-proofs.ts` over 251 proofs above `not_proved` (e2e final documents and unit scenarios, re-counted 2026-10-21 after the speculative-link change), using the final document as the snapshot, so a lower bound: **5 refused**. katalin-horak-son and rozal-sarman-daughter are genuine new catches (an unlinked mother); victoriano-macatangay-parents ps_001/ps_002 are genuine and already refused by `unlinkedProofInvariants`; **elizabeth-geach-parents ps_001 is a known false refusal, accepted** — two in-laws' fathers (`father_of_deceased`) cited as negative evidence, which the rule cannot tell from the subject's father without a tree lookup. The refusal names the side and its ids, says removing those ids from the citation and resending does not fix it, and offers three ways out: person-evidence with the ids still cited, `not_proved` now, or — only when the question does not ask who the parents are — a conclusion that no longer states, relies on or encodes that parent. Its wording was hardened because the mined test ut_proof_conclusion_32f failed 3/3 with the agent dropping the parent ids and naming the parents in prose. Mined from a Cowork run on Family Tree MHGK-WT7: `probable` naming William Barker and Martha Edwards with every parent assertion unlinked | `unlinkedParentProofInvariants`; ADR-0011 |
| `proof_summaries` append at `proved`, `probable` or `possible`, or update setting `tier`, `narrative_markdown` or `claims` | **the narrative and claims do not state as a finding that the subject is the child of a parent nobody identified.** The companion to the row above, which reads the citation: dropping the parent's assertions from it passes that row, and ut_proof_conclusion_32f failed 3/3 that way. The **subject** is the person most of the summary's cited, live, non-speculative-linked assertions are linked to; with no such link the rule does not apply (the zero-links row refuses that case). A parent is the subject's when its `fact_type: "name"` assertion has a parent `record_role` (the `parentSide` test above) on a record a cited assertion is on, and either the role names a party (`father_of_bride`, `groom_father`) whose assertion on that record is linked to the subject, or the role is bare (`father`, `mother_1`) and the subject is linked on that record. It is unidentified when that assertion is unlinked and no name assertion live-linked, not speculatively, to a person **other than the subject** anywhere in the **pre-call snapshot** carries the same given name (and surname, when both have one) — so a namesake son's own name does not identify his father. Refused when a parentage phrase (`[the] son/daughter/child of`, `his/her/their father/mother/parents was/were/is/are`, `born to`) is followed in its sentence by that given name. Not refused: quoted text (`"…"`, `“…”`, `'…'`, stripped first); a phrase whose sentence has, before it, a record noun (`register`, `index`, `entry`, `record`, `certificate`, `census`, …) as the subject of a reporting verb (`reads`, `records`, `showing`, `names`, `gives`, `lists`, …), as in "the index records Jonathan, son of William". The verb alone does not exempt: "the evidence shows", "given the correlation" and "United States" open findings; a phrase right after an indefinite name ("the christening of a Jonathan, son of William"); and a phrase followed by `a`/`an`/`another`/`some` ("the daughter of a different István"). An appositive with no reporting verb ("christened at St James, son of William Barker") is a finding and is refused. Also checked on a narrative or claims update that leaves `tier` alone, since a parentage can be added to a summary already at `probable`. Measured with `dev/measure-unlinked-parent-proofs.ts` over the same 251 proofs: **1 refused**, mcaloney-mother ps_001, whose subject is the mother and whose `proved` narrative states her own parents, both unlinked, as "biographical anchors" — in scope by this rule's definition, though an aside rather than the answer. Against the six 32f runs on 2026-10-21 it refuses the two whose saved conclusion states the parentage and passes the four that report the records only; earlier drafts refused rozal-sarman-daughter ("a different István"), a record description without a reporting verb, and the bride's parents on a mother's marriage record, which is why the subject and indefinite-name tests exist. The refusal names each given name and its ids, and offers person-evidence, `not_proved`, or removing the parentage from the conclusion | `unlinkedParentNarrativeInvariants`; ADR-0011 |
| `proof_summaries` append or update, **any tier but `disproved`**, resolved question or not, judged on the entry's standing whatever fields the op touches | **no person in the question's family carries FamilySearch-attached births that cannot both be theirs, unweighed.** The family is the project's subjects and everyone live-linked to an assertion extracted for the question, each with one tree hop (`Couple`, `ParentChild`) — the same scope project_context's identity rung reads (`attachedBirthScopePersons`), so every refusal has a rung that routes it. A pair is the core-identifier row's attached-births pair (two live, not-ruled-out attached births of one person that neither agree under any FamilySearch name nor fall within the era's distance band; research_append looks up the coordinates and other names of the pairs it finds with no place data, and none when the family's attached births agree). It is weighed once the **pre-call** document holds a conflict with an `independence_analysis` (the ladder's `isAnalysed`) that is `conflict_type: "identity"` naming either record (through any assertion of the same record party, as a rejection reads it), or `conflict_type: "fact"` naming both; a moot conflict carrying only a rationale, an unanalysed one, and one opened in the same batch do not count. The researcher's rejection of one attachment also releases it, as on the arm. The refusal names each person and both records and says to decline and route to conflict-resolution, to weigh the conflict already registered for a pair (named by id) or open an identity conflict blocking the question where none is, and it may resolve it by preferring the record that belongs to the family (`attachedBirthProofInvariants`; guard case `tests/guard-cases/attached-birth-proof.json`) | thomas-hanrahan-marriage offered an Irish couple's 1868 marriage for the Saratoga couple at `probable` (run 2026-11-09) and `possible` (run 2026-11-17), reading the Irish baptisms attached to their merged children Mary and John as corroboration. 2026-11-17 opened no conflict at all, so neither the link arm nor the conflict rule above ran, and the routing ladder's unregistered-disagreement rung never saw the pair (it needs an assertion extracted for the question, and setup's attachment assertions never are). Every tier but `disproved`, because a `not_proved` summary still offers its answer. Over the 251 committed e2e final states, 6 carry attachment links (the gate's population); of the 4 proofs in them it refuses 2, the 2026-11-09 and 2026-11-17 runs' `ps_001`, each naming 93RB-RTD and M8R7-2TR, offline and with live place data alike, and the identity rung routes both; the 2026-11-18 17:39 `ps_001` passes, both pairs' identity conflicts having been weighed (measured 2026-11-19, `npx tsx dev/measure-attached-birth-proofs.ts [--live]`). The committed corpus is too small to show a false-positive rate; the live walk of 183 e2e subjects (`dev/measure-attached-birth-conflicts.ts`) found contradicting attached births only in this family |
| `person_evidence` update of an **attachment link**, live or retired, (`isAttachmentLink`: `ATTACHMENT_LINK_RATIONALE`, `speculative`, no `match_score`) setting anything but `superseded_by` | rejected. An attachment link is only ever superseded. Raising its confidence in place would skip `same_person`, because the score gate checks an update only when it writes `match_score`, `assertion_id` or `person_id`. The refusal names the route: score the pair with `same_person`, append a new link, then supersede this one; person-evidence's Step 6 sets only `superseded_by`, so it is unaffected. Retiring a wrong attachment with no correct replacement belongs to attachment verification, a separate request, not to this row | Refuses 0 committed links: none carries the rationale yet (2026-10-20) |
| `person_evidence` append or update **setting `superseded_by`** | rejected unless it names another existing `person_evidence` entry for the **same assertion**: a link is superseded only by the link that replaces it (§6: append the corrected link, then point the old one at it, whether the correction is a new person or a scored link replacing an attachment link). Ops apply in batch order, so a replacement appended earlier in the same call counts; one placed after the update does not. The target must itself be live, so two links cannot retire each other and leave the assertion with none. A pointer naming a rejection (`rj_`, what `retireRejectedLinks` writes) is accepted when the rejection is for the same assertion and person. Checked only on the op that sets the pointer: an update re-sending the stored value unchanged is not checked, so a document written before this rule stays editable. The refusal names the route: append the replacement, read its id from `results[].entryId`, then set the pointer. Found by a person-evidence unit run that appended six scored links and, in the same batch, pointed six attachment links at guessed ids that belonged to another record's live links. `supersedeTargetInvariants` | Of 5 committed pointers (555 scenario, e2e starting and e2e final documents, 2026-10-26), all 5 name another assertion's link, and all 5 retired a valid marriage-record link in favour of a baptism-record one (creszentia-haas-birth, run 2026-09-11): true positives. None names a missing entry |
| `person_evidence` append at **`confident`**, or update raising a link to `confident` from a lower tier, for an assertion whose link to the **same tree person** began as an **attachment link** (live or superseded) | rejected unless another live, checked link (not an attachment link, not `speculative`) ties that person to an assertion from a **different source** (`capSource`). The link replaces an unchecked candidate, and other attachment links are not corroboration, so one record makes it `probable`; the refusal says so. Every route to `confident` is checked: every append, one arriving already superseded included, and every update leaving a live `confident` link except an edit to a link that was already live and `confident` on the same pair. So a `probable` replacement cannot be raised in place, followed by a `confident` correction, moved onto the person or revived once the attachment link is superseded. A link to a different person than the attachment link named is not capped. Read off the working document at the op's place in the batch, so the attachment link is still live when its replacement is appended in the same call as the supersede. Found by a person-evidence unit run that wrote `confident` on one census three times in three, against a prose rule saying `probable`; the starting-tree confidence gate (every starting-tree source is this record) did not fire because the tree person also cites a second, unchecked record. `attachmentReplacementTierInvariants` | Of 588 scenario, e2e starting and e2e final documents (2026-11-02), 3 hold attachment links and none has a `confident` link replacing one |
| `proof_summaries` append/update, **any tier** | when the summary's question carries a `search_stop.stop_criteria.conflict_resolution` claiming a conflict was resolved (positive resolution language; an honest "no conflicts" or a sentence opening by negating a resolution does not claim one), **`conflicts[]` must hold a record of it**: a settled (`resolved`/`moot`) conflict cited on this summary's `resolved_conflict_ids` or naming this question in `blocks_question_ids`; or the `c_` id the stop-criterion names, at any status; or, when it names none, any `conflicts[]` entry. Read from the **live** document, so a conflict recorded earlier in the same batch satisfies it, and scoped to the summary written, never the whole document. It asks whether the conflict was persisted, not whether it was resolved: a `not_proved` summary over a recorded, open conflict passes. The refusal names the question, quotes the stop-criterion and points at conflict-resolution, the sole writer of `conflicts[]`; it never suggests rewording the stop-criterion. Labelled cases, shared with the harness detector it graduated from: `packages/engine/mcp-server/tests/guard-cases/unpersisted-conflict-resolution.json` | `guardrail-enforcement-spec.md` §5; `unpersistedConflictResolutionInvariants` |
| `proof_summaries` **update** setting `narrative_markdown` or `exhaustive_search_summary`, when a `log[]` entry for the summary's question was performed after its `updated` stamp | **must set both.** The two say what was searched and what could still resolve the question, so a later search that changes one changes the other. A log entry counts toward the question when its `plan_item_id` is an item of one of that question's plans (in section E's unsettled-conflict ending, `unsettledConflictEnding`, the upload that closes one of its hand-offs counts too, as it does for the ladder, so a refresh that ends the research covers it), and "later" compares its `performed` with the summary's `updated` as it stood before this op. The tool stamps `updated` (an `iso_datetime`) on every append of a summary and on every update that sets either text field, overwriting any value the caller passes. An update setting neither keeps the stamp it had, and drops a caller-supplied one, because it checked neither text against the log; moving the stamp there would hide the later search from the next one-field update. With no later search, a one-field update passes. So does a summary with no `updated`: every summary written before the stamp existed, which includes every eval fixture. Passing a field's current text again satisfies the rule, which asks only that the caller re-checked the field. An edit to either field through `edits` (§3.9) counts as setting it. An append already requires both, and an update setting neither (a tier or `shortfall` change) is untouched, except in that ending: there an update setting neither is refused when the summary is older than the question's latest owned entry (`staleEndingRefresh`), because its `updated` would never move and the ladder would send the question back to proof-conclusion forever. Observed 2026-10-09: after three more searches, one summary's `exhaustive_search_summary` was rewritten to report them while its narrative still recommended all three, and the other summary got the reverse. The refusal names the missing field and the later log ids, and its worked example shows both | `narrativeAndSearchSummaryTogether`. **Replayed over the committed run logs on 2026-10-20: 2 of 174 corpus updates refused**, in 2 of the 113 runs that make one, both e2e and before 2026-09-15. The unconditional form of the rule refused 104 of the same 174. Holding the stamp on an update that sets neither text field changes nothing in the corpus: of the 23 such updates, one followed a later search (`ruse-children` `run-2026-07-15_21-26-04`, a `supporting_assertion_ids` change) and no one-field update came after it. A summary's stamp is the call index of its last successful write in the run that appended it or set either text field, and a later search is a successful `research_log_append` for one of the question's plan items after that call. Ids are mapped through the scenario fixture, the e2e `.final-research.json` and the tool responses. Fixture summaries carry no stamp, so no unit update of a fixture summary can be refused. Both refusals are stale summaries. In `john-perry-witbeck-vitals` (`run-2026-07-24_23-52-08`), `ps_002`'s search summary was rewritten to add the 1830/1840 census searches and a Find a Grave death date, over a narrative still saying no exact date was recoverable. In `hannah-earnest-children` (`run-2026-07-22_10-51-46`), the narrative was rewritten to eliminate Emma Grice after `log_011`, and the search summary never mentions that read. The second is an omission rather than a contradiction. Re-derive before quoting |
| `questions` append/update touching **either** `status` or `search_stop` | `status: "exhaustive_declared"` requires `search_stop.stopped_because` to be a stop-gate value (`question_answered`, `record_exhausted`, or `nothing_further_reachable`). Checked on the post-merge entry (**live**, not snapshotted): the declaration and the status are two halves of one author's own step, and 123 of 125 corpus ops set both in the same op. Gated on EITHER field, because the invariant couples two and an op touching one can break it without naming the other — the agent's own re-invocation path sets a non-gate `stopped_because` value and leaves `status` alone. Renamed from `exhaustive_declaration` (2026-10-07) | A zero-violation arm: **0 of 125** corpus ops refused. The converse (gate-value ⇒ status) has been asserted by the unit validator since it shipped and nothing asserted this direction, which is the one that leaves a question looking finished with no declaration behind it. ADR-0011 |
| `questions` append/update setting a stop-gate `stopped_because` value on `search_stop` | **no item on the question's ACTIVE plan is `in_progress` or `planned`.** Read from the **pre-call snapshot**: plan-item completion is the search work's step, not this writer's — `ownership.json` lists six permitted writers of `plan_items` and `research-exhaustiveness` is not among them — so ADR-0011's snapshot condition applies. Read live it is self-satisfying: three corpus calls batch the item flips ahead of the declaration in one op list. Only `active` plans block, because `research-plan` supersedes by flipping `plans.status` alone and then forbids touching that plan again, so a stale `in_progress` item on a superseded plan would make the declaration permanently unwritable. Items still `planned` **also** block — the orchestrator disposes of them through `research-plan` before it consults the gate, and a refusal routes there too. The two groups are named in separate clauses: an `in_progress` item waits for a search to finish, a `planned` one needs disposing of. Renamed from `exhaustive_declaration.declared: true` (2026-10-07) | **5 of 170** corpus declarations refused, one of them `antonio-lucas-spouse`, the run whose bypass opened this phase. **That figure was measured when only `in_progress` blocked, and has not been re-derived since `planned` was added.** It is therefore a floor, not the rate: the widened rule is a strict superset, so it can only refuse the same declarations or more. Re-derive before quoting. Classified **bookkeeping**, not doctrine (lead ruling 2026-08-23) — it contradicts the project's own plan state rather than a genealogical judgment, which is what lets it be scoped this tightly. No gate carries an override in any case (ADR-0011, 2026-08-24); what a blocked researcher lacks here is a route to move the item out of `in_progress`. On the FamilySearch path that route is now `extraction_append`, which completes an item once a record its `record_search` found is extracted; an item whose searches all found nothing still waits on research-plan's Dispose |
| `questions` **append** | **no other question is `open`, `in_progress` or `exhaustive_declared`** — unless that question has a `proof_summaries` entry AND no `planned` or `in_progress` item left on its ACTIVE plan, not counting an item waiting only on an external-site upload (§I). Step mode (decision 25) replaced the older gate, which keyed on a plan item standing at `in_progress` and so admitted a second question whenever the first happened to have no running item — between two steps, or before planning had begun. Keying on the QUESTION is what makes "one question at a time" hold by rule rather than by accident of timing. The three earlier escapes went with it (a conflict's `unblocks`, a same-call resolve, a `selection_basis: "unresolved_conflict"` claim): each was a way for the model to assert its way past the gate, where the single exemption that replaces them is a fact about the document the model cannot claim without writing it. **The exemption needs both halves.** A conclusion that had to leave its question open — an identity conflict at `not_proved` — must not lock the project against every new question; but E's route can hand that same question fresh searches, and while those are open the next question waits. **A `resources_spent` search stop is not a conclusion** and does not unlock the project: the "not exhaustive" choice writes one, and admitting a new question there would leave the old one unconcluded without the researcher ever being asked. The refusal is what routes that case to the wrap-up offer, which does unlock it — dispose closes every open item and proof-conclusion writes the summary A question appended by an earlier op of the same call blocks too: the snapshot cannot see it, so one batch could otherwise open several (decision 4). |
| `plan_items` **append** | the parent plan must not be **terminal** — `completed` or `superseded`. A retired plan is a settled audit trail; `research-plan`'s own prose forbade writing into one in two places and did not bind, and the plan carries `status`, so this is decidable from the documents alone and belongs here rather than in prose (ADR-0011's first question). **Appends only, never updates.** An update targets an item already inside the plan, and `research-plan` supersedes a plan by flipping `plans.status` alone — its items keep whatever status they held — so denying updates would strand an `in_progress` item in a terminal plan with no route to move it, the unrecoverable false deny ADR-0011's first limit exists to prevent. The parent is read **live**, not snapshotted: a plan created — or flipped terminal — earlier in the same batch is the same author's own prior step and must be seen, and a snapshot cannot see a same-call plan at all. The terminal set is **derived** from `plan_status` (every value but `active`) rather than hand-listed, so a value added to the enum is terminal the moment it exists instead of silently escaping the deny. The refusal names the parent's status and its question, and — when the call also created a plan — prescribes that plan's id: a job it **inherits from the misrouted-items refusal two rows above, which it now preempts**, because this deny throws in `applyOne` and the batch returns before that post-pass runs | Nine `plan_items` ops carrying a hard-coded `pl_001` appended themselves to a completed plan belonging to a different question. **Satisfiability, per ADR-0011 limit 2 — the bar is inspection, not a rate: measured at a85d8f569**, 54 of 2447 `plan_items` append ops name a `completed` parent, over 6 calls in 4 run logs; **0** name a `superseded` parent, and **0** `plan_items` *update* ops name a terminal parent. Every refusal is the same true positive — scenario `flynn-first-plan-surveyed`, `planId: "pl_001"`, completed, attached to `q_002` — so all 54 are the misroute this rule was written for and none is a legitimate write. Traversal: `plan_items` ops in the `args` of each `tool_calls[]` entry over tracked files under `eval/runlogs/` excluding `.ann.json`, joined to `eval/fixtures/scenarios/<scenario>/research.json` for the parent's status; the figure is a **floor**, since a parent created during a run is `active` at creation and only a seeded fixture plan can be terminal. Re-derive before quoting |
| `plan_items` append/update leaving the item at **`status: "completed"`** | **some `log[]` entry must carry this item's id in `plan_item_id`.** Completing an item asserts the search it names was done, and `log[]` is where a search is recorded, so an item completed with nothing attributed to it claims work no part of the document evidences. Both halves live in `research.json`, so the rule is decidable from the documents alone and belongs here rather than in a skill body — the three bodies that instruct the completed write already document the satisfying call shape without stating the rule — `search-full-text/SKILL.md` and `agents/search-images.md` both show a literal `planItemId: "pli_NNN"`, and `search-external-sites/SKILL.md` shows it as the template `"<pli_XXX or null>"`. **Gated on the op that sets the status** — `append` always sets it, `update` only when `fields` names it — so an unrelated edit to an item legitimately completed in an earlier call is not refused, and `in_progress` and `skipped` moves are never refused at all. **An `append` carrying `completed` is refused unconditionally**: the id is assigned inside the call, so no log entry can already name it. Read **live**, and the choice is provably free rather than merely argued: `log` is not a `research_append` section (it is absent from `SECTIONS`, and the ownership table gives it to `research_log_append` alone, which is append-only), so no op in a batch can change `log[]` and the live document and the pre-call snapshot carry an identical `log` — swapping the read is behaviour-preserving across the whole unit suite, measured. **The same check also runs on the `plans` section**, over `entry.items` on an append and `fields.items` on an update, because both branches copy the caller's keys through to `items[]` and a `completed` item can land there with no `plan_items` op existing at all. On an update it checks only the items the call newly completes: one already `completed` in the stored plan did not change, and refusing it would strand a plan completed before this rule existed | **Satisfiability, per the limit that asks for the satisfying call shape rather than a rate — measured at 4791ea9cb.** The rule fires on 1 of 24 `plan_items` update ops that set `completed` in the unit corpus, a true positive (`search-images`, scenario `mid-research-flynn`: two log entries written from an `image_search` with `plan_item_id: null`, then the item marked completed, every validator green), and on the one unit append that sets `completed` (`research`, `ut_research_002`: a plan built after the fact for `q_003` whose first item's search was already logged as `log_005` under `q_001`). The e2e corpus is **not** clear: 32 of 1254 `plan_items` update ops are refused there (measured at 4791ea9cb), plus all 4 appends that set `completed` — 36 of 1258, over 17 run logs across 15 scenario fixtures, each the same defect in shape. **That figure is an ORDERED replay, and the ordering is load-bearing**: the rule reads live state, so only a log entry written in an EARLIER call satisfies it. An order-blind join — counting an entry the run appended at any point — gives 28 of 1254 (32 of 1258, 15 run logs, 13 fixtures) and is a floor, not the rate. The 4 it misses are the reviewer-interesting ones, where the agent did log the search but one call too late (`bagley-father-1884` completes `pli_005` at calls 131-132 and logs it at 133; `young-marriage-1828` completes `pli_008` at 109 and logs at 110), so the gate costs those runs a retry rather than catching a fabrication. The `_2491-exploratory-quarantine` plane is counted in neither figure: 1 of its 58 `plan_items` update ops is refused. The `plans` arm changes **no** corpus outcome, measured at 4791ea9cb: of 376 `plans` append ops, 363 omit `items` and 5 send `[]`, 8 carry non-empty inline `items` — 6 of them only `planned` items, and 2 (both `ut_research_002`) a `completed` item on calls already refused for other reasons; 0 `plans` update ops write `items` at all. Traversal: `plan_items` and `plans` ops in the `args` of each `tool_calls[]` entry — both the batched `ops` form and the single-op form — over tracked files under `eval/runlogs/` excluding `.ann.json`, joined to `eval/fixtures/scenarios/<scenario>/research.json` for the seeded `log[].plan_item_id` set and to the run's own `research_log_append` calls for the ones it added. Re-derive before quoting |
| `plan_items` append/update leaving the item at **`status: "completed"`**, and a `plans` op's inline `items` doing the same, when every full-text search attributed to it was **guaranteed to return nothing** | **refused when ALL of: (1) the item's attributed non-`error` `log[]` entries include a `fulltext_search` scoped to a `query.imageGroupNumber`; (2) EVERY such entry is void — `results_available === 0`; (3) every such id is a bare run of digits and FamilySearch reports NONE of them as full-text searchable; (4) NO `image_search` entry, at any outcome including `error`, names the item.** A nil from a volume FamilySearch does not index for full text is a fact about the volume's coverage, not about the person, so completing on it claims a search that could not have happened — and nothing downstream then knows the volume is unread, so `research-exhaustiveness` and the proof's "Not yet reached" list both leave it out. The case that prompted the rule was a Walpole, New Hampshire town-records item closed `completed` while its own log recorded the volume as not full-text searchable, leaving baptisms the researcher later named out of the proof's unreached list. One of its five attributed full-text searches named an image group, returned nothing, and named an id FamilySearch does not report as searchable; the other four were keyword or place searches that returned thousands of rows and searched no volume. **This rule refuses that completion** (verified against the bundle's own `research.json` with the live answer, 2026-11-13) — through the unknown-id hole above, since the id is a collection rather than an image group, which is the case the refusal message names. The refusal says to leave the item `in_progress` and either browse the images with search-images or, where the id names a collection rather than an image group, search it with `record_search`; and on a wrap-up to skip it `user_declined`, which surfaces it as not reached. **Condition 2 is `results_available === 0`, never `outcome === "negative"`** — there is no `nil` outcome, and a negative with rows read is a real search (`marina-lopez-parents/log_026` returned and examined ten). `results_available` is optional AND nullable, and a strict `=== 0` reads an absent or null count as NOT void, so an unknown count never refuses. **Condition 3's bare-digit test is why a composite or mixed id set is UNKNOWN rather than refused**: `image_search` mints composite ids, the searchability endpoint cannot answer one, and absent-from-its-reply would otherwise be indistinguishable from unsearchable. **Condition 4 counts an `image_search` at ANY outcome on purpose**, which keeps this rule clear of the pattern the lead dropped on 2026-11-09 — an index item closed after every page returned 403, and two capped partial browses also marked completed. **The searchability answer is resolved once per call**, in `researchAppendFromCaller`, gated on an op moving a plan item to a **terminal** status — `skipped` as well as `completed`, because the refusal steers to a skip and a `completed`-only gate left that skip with no answer, so Exemption 3 saw UNKNOWN and the searched-skip rule refused it too, stranding the item — from an **unlocked** pre-read: the ids live in `research.log`, so the collection-catalog pattern beside it (decide from the ops alone) does not transfer, and awaiting an FS round-trip inside the lock would block every other writer on the project. **The answer carries the ids ASKED about, not just the ids reported searchable**, and the rule refuses only when it holds an answer for every id it judges. The first statement of this was inverted and wrong in the dangerous direction: an id missing from a stale pre-read is missing from the request and so from the reply, which is precisely what would MAKE condition 3 hold — a document that grew between the unlocked pre-read and the lock would have produced a refusal on a search that genuinely ran. Requiring an answer per id makes a stale pre-read fall silent instead. **Known hole (ADR-0011 limit 1):** the endpoint names the searchable ids and says nothing about the rest, so an all-digit id FamilySearch does not recognise — a collection id logged in the `imageGroupNumber` field, a retired group — reads as unsearchable. `ANSWERABLE_GROUP_ID` screens shape, not existence. Accepted because the endpoint cannot express the difference, the refusal message names that exact case and sends the agent to `record_search`, and the item stays skippable. **A spent FamilySearch budget is UNKNOWN, not "unsearchable"**, a deliberate divergence from `readCatalog`, which rethrows: that read stamps VALUES, this one only ever REFUSES, and copied unchanged it would have refused every `research_append` completing a plan item for as long as the budget stayed spent. **What it knowingly lets through (ADR-0011 limit 1):** `query` is a bare `{"type":"object"}` in `research.schema.json`, so nothing validates `imageGroupNumber` and an entry logged under `collectionId` or no scope key is silently missed; the set is resolved only in `researchAppendFromCaller`, so the unit eval harness (null loader) never refuses; and `evaluation_append`, `extraction_append` and `timeline_build` reach `researchAppend` directly with no set, which is a **non-hole** recorded so the next reader need not re-derive it — none of them can write `plan_items` (`evaluation-append.ts` restricts to `evaluations`). **Measured 2026-11-12 at `eb75332e1` by `dev/probe-void-search-candidates.ts`**: over 240 committed e2e run logs and 1,255 plan-item completions it refuses **none**. 21 completions carry an attributed scoped `fulltext_search`; 5 are all-void with no `image_search`; 4 of those are answerable, and FamilySearch reports every one of their groups as searchable. Four scoped group ids in the corpus are NOT searchable, and each is held back by a DIFFERENT one of the four conditions, so every condition is load-bearing on real data: `008128955` (`bagley-father-1884`, a `completed` item) returned 104 rows, so it is not void; `008350256` (`john-perry-witbeck-vitals`) sits on a `skipped` item; `004120517` (`spriggs-parents-1898`) is on a `skipped` item AND an `image_search` names it; and `5219332` (`maria-vazsan-spouse`), whose own log note reads "Tool confirmed: this volume is NOT full-text searchable", carries `plan_item_id: null`, so the attribution condition cannot match it. Four completions satisfy every condition but searchability — the probe reports what it would refuse if nothing were searchable, which is how much of the silence is FamilySearch's answer rather than the other conditions. The rule is therefore not inert, but per ADR-0011 limit 2 the bar here is **inspection, not a rate**, and the labelled case set is what carries it. Condition 4 likewise excludes nothing in the corpus (`has_image_search` is 0 across all 21) and is exercised only by the case set | `planItemVoidSearchInvariants`; case file `plan-item-void-search.json`; ADR-0011 |
| `timelines` append, or an update that (re)sets `gaps` | **US 1890 federal census backstop**: a `gaps[].expected_events` entry naming the 1890 census is rejected — it can never fill a gap, since the US 1890 federal census does not survive (ADR-0012). Checked before the three arms below, right after the `veteran` exemption (silent on the 1890 veterans schedule, which partly survives): **arm 0**, round 7 — a census-type entry naming no year at all (any bare 4-digit number, not only 18xx/19xx since round 8 widened it past an earlier cut that wrongly refused a real pre-1800 surviving year, e.g. the 1790 US federal census or Denmark's 1787, for "naming no year") is refused outright, since there is no way to tell it apart from the non-surviving 1890 census otherwise — the exact `ut_timeline_001` shape, four bare `"census"` placeholders for a gap whose own `notes` name four distinct years. Lets through any entry naming at least one 4-digit year, real or not; the three arms below decide whether that year (or a range spanning it) is 1890. An entry is then treated as naming the 1890 census either by the literal digits "1890" or by a year RANGE that spans it — round 8: "federal censuses 1870-1900" and "censuses 1880 to 1900" name two real years and never write "1890" literally, so a hyphen/en-dash/em-dash/"to"/"through"/"thru"-joined range, or a "between X and Y" range, is parsed and refused when 1890 falls within it (round 10: every range in the entry is read, not only the first, so "federal censuses 1850-1860 and 1880-1900" is refused on its second; and a two-digit end year is read in the century of the first, rolling over when it would fall before it, so "US census 1880-90" is 1880 to 1890 and refused while "censuses 1895-05" is 1895 to 1905 and allowed; a date's month is never read as one, so "1880 census (enumerated 1880-06-01)" is allowed, while a bare year-month such as "1870-06" still reads as a range), the same `ut_timeline_001` bug in a different textual shape. Only an explicit range connector counts, by design, not just two years in the same sentence — "1880 and 1900 census" names two SPECIFIC surviving years with no claim about anything in between and must stay allowed, since English readers do not read "and" as implying every intervening year. Matched structurally, not by the harness's own attribution, in three arms, checked in order: **(1)** an entry naming the US outright (`united states`, `u.s.`, or the capitalized abbreviation `US`/`USA` — matched case-sensitively, since a case-insensitive match reads the ordinary pronoun "us" in running prose as naming the country) fires regardless of the timeline's places; **(2)** an entry naming some OTHER jurisdiction explicitly — detected structurally, a capitalized word immediately before "census" (matched as `[Cc]ensus`, not a case-insensitive regex flag, since an `/i` flag would also let the leading capitalized-word requirement match lowercase — an independent review found the bare-lowercase first cut let a capitalized "Census" skip this arm entirely and fall to arm 3, exactly undoing the silence this arm exists to provide; and not any capitalized word anywhere in the entry, which an earlier review round found caught ordinary sentence-initial and parenthetical capitals with no jurisdiction meaning at all — "The 1890 census", "1890 census (Destroyed in 1921 fire)" — and wrongly silenced them; not a per-country table either, which ADR-0012 forbids), excluding a small, closed set of census-descriptive English vocabulary that never names a jurisdiction at all — `Census`, `Federal`, `United`, `States`, and (round 5) `Population`, `Decennial`, `Eleventh`, `County` — not a per-country table in different clothing (Edmond's own ruling: "Add them to the exclusion beside Census and Federal; that is not a per country table"), since every entry is the bureau's own vocabulary for the 1890 census itself, not a place name: "1890 Federal Population Census" (the bureau's own name), "1890 Population Census"/"1890 Decennial Census" (common descriptive names), "Eleventh Census, 1890" (the census's own ordinal name — it was literally the 11th US federal census, and "Eleventh" alone suffices since this guard only ever fires on the literal year 1890, so no other ordinal can appear beside "Census" and still pass the earlier checks), and "Schuylkill County census 1890" (`County` names an administrative LEVEL, not a jurisdiction, and never appears alone in a bare `standard_place` string the way "Pennsylvania" or "Schuylkill" does) — and letting those same exclusion words — minus `Federal` — sit as FILLER between a real jurisdiction word and "census" rather than only ruling out the word directly adjacent to it, since two independent self-reviews found the adjacency-only first cut of this fix let a real foreign jurisdiction sitting one word further back disappear behind its own exclusion: "Essex County census", "Cork County census", "Danish Population Census", and "Swedish Decennial Census" each captured no jurisdiction at all (the word immediately before "census" was excluded) and fell to arm 3's fallback, which fires on this timeline's own US event regardless of the entry actually naming Essex, Cork, Denmark, or Sweden — a round-6 review then found the filler mechanism itself let an ORDINARY capitalized word that opens the entry get captured as a fake jurisdiction whenever `Federal` sat between it and "census" ("The Federal Census 1890", "Missing Federal Census 1890" both captured "The"/"Missing", neither a jurisdiction, and were wrongly silenced): no foreign census this arm exists to allow is ever phrased "`<name>` federal census" in English — that phrasing names the US bureau specifically — so `Federal` was dropped from the filler set (staying in the capture-start exclusion, since "1890 Federal Population Census" must still fall through entirely). Dropping `Federal` alone does not close the same shape through `Population`/`Decennial`/`County`, which must stay as filler for the Danish/Swedish/Essex cases to keep matching — "The Population Census of 1890" has the identical shape as "Danish Population Census" and cannot be told apart by adjacency repair alone — so `The`/`A`/`An`/`This`/`That`/`These`/`Those` (English articles and demonstrative determiners — a fixed, closed grammatical class, not a per-country table) were added to the capture-start exclusion instead, since none of them can themselves be a jurisdiction's name. Knowingly still lets through after this fix: an ordinary capitalized word — not an article/determiner, not one of the census-descriptive words — sitting immediately before "census" or before a filler word still gets captured as a fake jurisdiction: "Missing Population Census 1890", "Expected County census 1890", "Missing Decennial Census 1890", and the adjacent "Missing Census 1890" (no filler needed at all — "Missing" sits directly before "Census") all capture the stray word, none is a US place, and all are wrongly allowed on the mixed Schuylkill timeline — closing that fully needs either an unbounded list of ordinary English adjectives or a real jurisdiction-name list, both of which ADR-0012 forbids; ADR-0011 limit 1 prefers this direction of error (false allow) over a false refusal — then checked against every alphabetic word in the timeline's OWN US-placed events' `place`/`standard_place` — a match ("Pennsylvania census 1890", "Schuylkill census 1890" on the Schuylkill County timeline) names a US state or county and does not apply here, a non-match ("Denmark census 1890") does — stays silent when it applies, regardless of the timeline's places, since an emigrant's own timeline routinely carries both a US-placed event and a gap entry naming the origin country's own, surviving census; **(3)** an entry naming no jurisdiction at all falls back to the timeline's own events, firing when **any** non-null `event.standard_place` ends in `"United States"`, so a timeline with zero US-placed events is never refused on an ambiguous entry. Not "every": an immigrant's own timeline routinely carries a non-US birth event, and a unanimity check stayed silent on exactly that shape — caught live by a `--runs-per-test 3` stability check (`ut_timeline_005`, 2026-10-09). That specific choice — "any" over "every" — was made against evidence the original ruling did not have and is **not re-litigated here**: shipped measured and tested, with the Schuylkill County case put to the lead for a ruling rather than decided unilaterally. Bare `federal` is deliberately **not** an explicit-US token — several federal states call their own census a federal census, and the ordinary US phrasing ("1890 federal census" with no "United States" in the string) is still caught by arm 3 whenever the timeline actually has a US-placed event, which is the only context that makes it mean the US census. Silent on `veteran` — the 1890 veterans schedule partly survives. Knowingly lets through: a non-US timeline's unattributed "census 1890" entry (arm 3 requires ≥1 US-placed event to fire at all); a foreign-country reference not immediately adjacent to "census" ("the 1890 census in Denmark", "Denmark's 1890 census"), which arm 2 does not recognize, falling to arm 3's fallback instead — narrowing arm 2 to adjacency trades this shape for no longer catching four ordinary non-jurisdiction phrasings a looser check wrongly silenced; a real US state or county this specific timeline has never recorded ("New York census 1890", or "Pottsville census 1890" on a timeline that has only ever recorded Schuylkill County, the county Pottsville is the seat of) — `usPlaceWords` knows only this one document's own places, not US geography in general, and the only fix that closes this is a wider US-places reference, which is the per-jurisdiction table ADR-0012 forbids in different clothing; ADR-0011 limit 1 prefers exactly this direction of error over the reverse; any other census year; the same sentence moved to the gap's `notes` instead of `expected_events`. Gated on **append**, or an **update that (re)sets `gaps`** — not `status` alone — so a timeline written before this rule existed stays editable by an unrelated field update. Reads only the entry being written; no tree or wiki read, decidable from the document alone (ADR-0011's first question) | Lead ruling, 2026-10-08, after two prose attempts in `agents/timeline.md` failed to hold across record-extraction run logs. **Corpus replay: 0 of 49 committed `timelines[]` entries across the e2e final states, the scenario fixtures, and the e2e starting documents would be refused** (`dev/replay-timeline-1890-guard.ts`, re-measured after round 6's fix and the subsequent main merge; post-merge corpus, up from 48). The only true positives observed are this change's own 62 vitest cases (`tests/tools/research-append.test.ts`, "US 1890 census backstop") — 30 fire (including the `USA` abbreviation case an open-ended review found unrecognized by either arm, arm 2's four counter-examples pinning the narrowing — "The 1890 census", "1890 census of Schuylkill County", "1890 census (Destroyed in 1921 fire)", "Household listing in 1890 census" — its two US-place-word cases, "Pennsylvania census 1890"/"Schuylkill census 1890", round 5's five census-descriptive-name cases on the mixed timeline, "1890 Federal Population Census"/"1890 Population Census"/"1890 Decennial Census"/"Eleventh Census, 1890"/"Schuylkill County census 1890", round 6's three filler-bridged-stray-capital cases, "The Federal Census 1890"/"Missing Federal Census 1890"/"The Population Census of 1890", round 7's two names-no-year cases on the exact `ut_timeline_001` shape, a bare "census" and "census of some kind", round 8's three year-range cases spanning 1890 — "federal censuses 1870-1900", "censuses 1880 to 1900", "US census, every decade 1870-1900" — and round 9's two further range-connector cases, "censuses 1880 through 1900" and "censuses between 1880 and 1900" — and round 10's three, "federal censuses 1850-1860 and 1880-1900", "censuses 1850-1860, between 1880 and 1900" and "US census 1880-90"), 34 confirm the knowingly-let-through shapes and other correct allows (arm 2's "Denmark census 1890"/"Sweden census 1890"/"Prussia census 1890" on the immigrant's own mixed timeline; the same two countries with a capitalized "Census", pinning the `[Cc]ensus` fix; "New York census 1890"/"Pottsville census 1890", pinning the unrecorded-US-place limitation above; round 5's five filler-word cases — "Essex County census 1890", "Cork County census 1890", "Yorkshire County census 1890", "Danish Population Census 1890", "Swedish Decennial Census 1890" — pinning the opposite direction of the exclusion-list fix above; round 7's "1870 census" and "veterans census schedule" confirming the no-year check doesn't over-fire; round 7's four pinned false-allows for an ordinary capitalized word mistaken for a jurisdiction — "Missing Population Census 1890", "Expected County census 1890", "Missing Decennial Census 1890", "Missing Census 1890"; and round 8's five cases pinning the widened year check and the range/"and" distinction — "1790 census", "census_1790", "1787 Denmark census", "1769 census of Norway", and "1880 and 1900 census"; and round 10's two abbreviated ranges that miss 1890, "censuses 1900-10" and "censuses 1895-05"; and three dates whose month is not an end year, "1880 census (enumerated 1880-06-01)", "1885 state census, taken 1885-03-01" and "1880 census, 1880/06/01"), and 1 tests the append/update op-gating rather than the content classification. No per-country census-survival table exists or is planned; a second country's non-survival fact is a separate, separately-measured row, not an extension of this regex (ADR-0012, "What stays in the plugin") |
| `plan_items` append/update leaving the item at **`status: "completed"` or `"skipped"`** while an external-site capture is outstanding | **the item's LATEST `log[]` entry must not be an `external_site` handoff whose `capture_received` is false.** search-external-sites cannot search a paywalled site — it hands the user a URL and waits for a PDF — so a terminal status there claims a search that has not happened, and `research-exhaustiveness` then reads the question as exhaustively searched. The **latest** entry naming the item decides, across every tool: a later FamilySearch hit (any positive non-`external_links_search` search) closes the item, so an older handoff further up the log is not how it ended; and a capture that arrived as a later entry under a null `plan_item_id` is matched on `(site, url_generated)`, the pair every external-site entry carries. **Gated on the op that SETS the status and only when it CHANGES it** — a no-op restatement of an already-terminal item, or an unrelated field edit, is not refused, so fixture state written before this rule stays editable; an `append` into a terminal status is covered the same way. Read **live**, and provably free: `log` is not a `research_append` section (absent from `SECTIONS`, owned by append-only `research_log_append`), so no op in a batch changes `log[]` and the live document and the pre-call snapshot carry an identical `log`. The SKILL.md Step-6 prose stating the same rule did not bind on its own, which is what makes it a precondition rather than a line of skill text (ADR-0011's first question: decidable from `research.json` alone). **The same check runs on the `plans` section too**, over each inline `items[]` entry an append or update newly moves to a terminal status — the completed-attribution and skip rows above guard that route for the same reason (a `plans` op copies the caller's keys straight into `items[]`), so a `skipped` set inline would otherwise bypass the `plan_items` arm. **Two documented `skipped` paths are exempt** (`CAPTURE_PENDING_SKIP_EXEMPT`): `search-external-sites.md` step 4 marks an external-site item `skipped` when no user is present to make the capture or the site cannot be reached, and when the user asks to skip it — so the guard exempts `skip_category: inaccessible` and `user_declined`. The body does not name a `skip_category`, so the **refusal message carries the way through** — skip with `inaccessible` for the no-user/unreachable case, `user_declined` when the user declined, otherwise leave it `in_progress` — rather than steering an autonomous run that skipped under another category back into the stall. `completed` is never exempt. **Known hole (ADR-0011's first limit):** the exemption trusts the category label — a `skipped` mislabelled `inaccessible` while a user is genuinely still waiting on a capture (the `ut_search_records_026` shape under another category) passes; this is accepted rather than refused, because refusing the autonomous no-user skip would strand the run with no route forward, and the tool cannot tell a true `inaccessible` from a mislabelled one. A `skipped` carrying any **non-exempt** category is still refused. **Measured per ADR-0011 limit 2 at `dev/replay-capture-pending-guard.ts`**: of **2071** terminal plan-item ops across the committed unit and e2e run logs, **87 are refused — 46 `completed`, 41 `skipped`**. The **46 `completed` are true positives**: a run marked an external-site item `completed` (claiming the paywalled search happened) while its own capture never arrived — concentrated in the Norway/Ancestry e2e fixtures (`anders-monsen-ancestry`, `elena-asmundsdotter-origin`, `wasyl-kapach-birth`, …). The **41 `skipped` are a replay artifact predating the required `skip_category` field, not forward refusals**: 40 of them carry no `skip_category` at all, so the replay cannot apply the exemption (27 of those carry the documented autonomous/no-user deferral in their log notes — exactly what the exemption now lets through on any write that carries the category). On a forward write `skip_category` is required, so the documented path lands `inaccessible` and passes; the three new Vitest cases pin that. The guard is forward-direction-only (it refuses the op, never the loaded document), so those committed runs stay valid. Re-derive before quoting | `planItemCapturePendingInvariants`; mirrors the eval validator `assert_capture_pending_item_not_terminal`; ADR-0011 |
| `plan_items` append/update newly setting **`status: "skipped"`**, and a `plans` op's inline `items` doing the same | **must carry `skip_category`**, unless the item was already `skipped` before this call. A `plan_items` update setting `skipped` additionally must not change `rationale`; the skip detail goes in `skip_reason` | A skipped item records a decision, and the exhaustiveness gate has to tell "decided not to" from "could not reach it" — the two route differently, and only `inaccessible` and `no_coverage` are eligible for the decisive-record exception. Measured over the e2e corpus: **38 leftover items across 9 declarations of 181, all 38 carrying a `rationale` and none a skip reason**, so the distinction was unrecoverable from the document. Keeping `rationale` unchanged on the same op is what stops the skip detail overwriting the item's original purpose; it goes in `skip_reason`. `planItemSkipInvariants` |
| `plan_items` append/update setting **`collection_url`**, and a `plans` op's inline `items` doing the same | **must name a collection in `external-collections.json`**, under any stored place, compared by collection key (`ancestry:<id>`, so `/search/collections/<id>/` and `?dbid=<id>` are one collection); an update that leaves the field unchanged is not re-checked | A plan item names a collection FamilySearch curates for the place, never one recalled from memory. Omit the field for a site-wide search. `collectionUrlInvariants` |
| A `plan_items` append, or an inline item of a `plans` append, whose `repository` is not FamilySearch and that has no `collection_url` | **a warning, never a refusal**, listing the stored collections that fit it: rows of a stored place whose first part names a part of the item's jurisdiction, narrowed to its record type | The agent sees its choices as it writes. The free-text jurisdiction is matched loosely, which a hint can afford and a refusal could not. Silent when nothing fits or nothing is stored. `storedCollectionsHint` |
| A `plans` append, a `plans` update carrying `items`, a `plan_items` append, or a `plan_items` update setting `date_range`, `record_type`, `jurisdiction` or `status: "skipped"`, on a question with a `date_window` | **a warning, never a refusal**, when the span of the question's live plan items (no `superseded` plan, no `skipped` item) leaves more than half of the window uncovered, and, when a live item is a US federal census item, naming each US federal census year in the window (never 1890 or after 1950) that no US federal census item covers (a skipped one counts); once per question per call, on the end state | A plan can stop short of the years its question needs, which a lifetime cannot stand in for — [`guardrail-enforcement-spec.md` §"A plan should reach its question's date window"](guardrail-enforcement-spec.md#a-plan-should-reach-its-questions-date-window) |
| A `plan_items` append, a `plan_items` update that changes `jurisdiction`, or an inline item of a `plans` op whose `jurisdiction` changed | **refused** when the `jurisdiction` splits on "and", "or", "&", ";" or "/" into two or more parts and every part sits inside, or encloses, a recorded `localities[].place` (the same tail match as the locality warning) | search-records hands a plan item's jurisdiction to `record_search` as its one `residencePlace`, so "Alabama and Texas, United States" names no searchable place. Requiring every part to be a researched locality is what leaves a single place with a joiner in its name ("Lewis and Clark County, Montana") alone; an elided part ("Smith County and Hill County, Texas") is not caught. Not applied to an edit that leaves a stored item's jurisdiction unchanged, even one re-sending it, so an item written before the rule stays editable. A two-place jurisdiction with one part the project has not researched ("Alabama and Georgia" where only Alabama is recorded) passes. The message tells the agent to write one item per place. | `compoundJurisdictionError` |
| A `plan_items` append, a `plan_items` update that changes `jurisdiction` or where `repository` and `record_type` route the item, or an inline item of a `plans` op whose `jurisdiction` or routing changed (a respelling that routes the same way, `""` for a missing repository or `familysearch` for `FamilySearch`, is no change) | **refused** when the router (`searchStepFor`) sends the item to FamilySearch agents (`routesToFamilySearch`): a `fs_hints` item whatever its `repository` (search-hints), otherwise a `repository` matching `familysearch` (case-insensitive) or blank (search-records) — and `jurisdiction` names an outside site, as a whole word or phrase, both sides lower-cased with `&` read as "and" and hyphens and whitespace runs as one space: a display name of a `build_external_search_url` site (`OUTSIDE_SITE_NAMES`; a test fails until every advertised site is named; `digital_newspaper_archive` is generic and has none; Find a Grave, BillionGraves and Newspapers.com do not count inside a FamilySearch collection title, the name, up to three words, then "index" or "indexes", with up to three characters of punctuation before it: "Find a Grave Index", "Newspapers.com Obituary Index", "Find a Grave (index)"; "(Ancestry index)" still counts, as no FamilySearch collection is so titled), or a `link_text` of the project's `external-collections.json` that is not one comma segment of its own row's `place` and **looks like a site** (`looksLikeSite`): a domain ("Genealogy.net"), or two or more words, not made only of record words and numbers (`RECORD_WORDS`: "Parish Registers", "1871 Census", "National Archives"), holding a fixed site name or a site word (archive(s), library/libraries, society, newspaper(s), digital) — and never one naming FamilySearch, nor one followed by "film" or "microfilm" in the same way, which is film FamilySearch holds ("Texas State Library and Archives microfilm"), as "National Archives" film is (live rows include "images at FamilySearch" and "Vermont Historical Society and the FamilySearch Library"). The refusal quotes a `link_text` as stored. "National Archives" and "NARA" are not fixed names either: FamilySearch holds National Archives film. A missing or malformed `external-collections.json` narrows the check to the fixed names and never refuses on its own | The router dispatches a plan item on its one `repository`, so a site written into a FamilySearch item's jurisdiction goes to FamilySearch agents only and is never searched (the Hagell alpha session of 2026-11-18: its `pli_006`, `jurisdiction: "Utah Territory and outside papers (Utah Digital Newspapers, Chronicling America)"`, left both archives unsearched for 68 minutes). **Reads `jurisdiction` only, never `rationale`** (decided 2026-11-20): a jurisdiction is a place, so a site there is never a passing mention, while of 103 FamilySearch items whose rationale names a site (84 on the fixed name list, none with an `external_site` log entry on the item) about 80 are FamilySearch collection titles ("Find a Grave Index") or availability notes. The `link_text` half is what catches a state archive, which has no fixed name. Its two cuts are measured: every live row word-bounded refused "Alabama (statewide search, …)" on the one-word row "Search"; a row listing a place's own page under the place's name ("New York" under "New York, United States", "South Africa") refused 87 ordinary jurisdictions. **A stored `link_text` is ignored unless it looks like a site**, rather than read as one unless cut: live `link_text`s are mostly collection titles ("Civil Marriage Records, 1894-1896", "Passenger Lists") and smaller places ("Los Angeles" under a California row), and no word list cuts them all. Over the live rows of the corpus's own localities, 839 of the 7,363 `link_text`s that are two or more words or a domain look like a site (archives, libraries, societies, newspaper sites, domains) and 6,524 do not; the sites lost are the ones whose name carries no site word ("Magyar Levéltári Portál", "Vision of Britain"). Missing one costs a search; refusing a sound FamilySearch item costs a plan. Printed by the replay below, through the shipped `looksLikeSite`. The `repository` trigger is wider than the compound row's because this rule reads `repository`: an edit moving a site's item onto FamilySearch opens the same gap. **Replay: 0 of 1,756** FamilySearch items (0 of them with a blank repository, counted by the guard's own `routesToFamilySearch`) across 252 e2e final states refused, each run matched against the live rows of its own `localities[]` (93 of 101 places resolved; 8 ambiguous names contributed no rows), re-run on this rule by `packages/engine/mcp-server/dev/replay-outside-site-guard.ts`. The corpus is autonomous one-turn runs. Not covered: a site named in `repository` itself beside FamilySearch (3 corpus items, `"FamilySearch (collection 2285732); FreeBMD; LancashireBMD"`), and a site named only in `rationale` (about 20 items; a research-plan prose change). The message tells the agent to write a separate item per site whose `repository` is the site, so search-external-sites runs it | `outsideSiteJurisdictionError`, `siteLinkTexts` |
| A `plan_items` append, a `plan_items` update that changes `rationale` or `record_type`, or an inline item of a `plans` op whose `rationale` or `record_type` changed | **refused** when `rationale` starts with `Review pending FamilySearch hints on` (case-insensitive, leading whitespace allowed) and `record_type` is not `fs_hints`. Anchored to the start: "FamilySearch hints" mid-sentence is an ordinary item. The message names the fix: set `record_type: "fs_hints"` on the item, and write any record search it also describes as a separate item | `agentFor` routes by `record_type`, so the hints-review item research-plan prescribes (`sequence: 1`, `record_type: "fs_hints"`) goes to a record-search agent when it carries another type, and the pending hints are never reviewed (`ut_research_plan_prof`, `ut_research_plan_subj`). **Refuse, not normalize** (review-ready, 2026-11-26), like the two jurisdiction rows above: the logged bad items also carry a jurisdiction, a date range and record-search prose in the same rationale, so a silent rewrite to `fs_hints` would hide that the agent merged two items, and a refusal costs one retry. **Population:** 3 of 53 hints-rationale items in `eval/runlogs` had the wrong type (`other` twice, `church` once, all on claude-sonnet-4-6), 0 of 26 in `eval/runlogs/e2e`, and 0 non-hints items mention "pending FamilySearch hints" (measured 2026-11-26 by a structured walk of every plan-item object carrying `rationale` and `record_type`; a new run log moves it). An edit changing neither field (a status change) leaves an item written before the rule editable | `hintsReviewRecordTypeError` |
| A `plans` append, a `plans` update carrying `items`, a `plan_items` append, or a `plan_items` update changing `sequence`, `jurisdiction`, `record_type` or `fallback_for`, on a plan for the **first** question | **refused** when `project.objective` names a target record (an explicit record noun: "baptism record", "death certificate", "1851 census") and the place of that event (the first capitalised word after "in"/"at", or "of" for a census, in the clause after the event's own verb: "born … in Kongsberg"), some item searches that record at that place (its `jurisdiction` contains the place and no place the objective ties to a different event, and its `record_type` fits the event), and the earliest such item either does not lead the plan or is a `fallback_for` an item that does not search it. Judged once per plan on the call's end state. Silent when no item searches the target, so an objective the parser misreads can never refuse; not applied to a plan that already buried the target before the call, so a plan written before the rule stays editable. The message names the item to move to sequence 1, or the `fallback_for` to clear, and says the rule applies only when the objective states both the record and its place | An alpha feedback session: the objective asked for a Kongsberg baptism and the plan put it at sequence 6 of 11, behind Trysil burial work that re-derived what the objective already stated; the session spent 3h18m in Trysil images and never searched Kongsberg. Lead decision 2026-08-31: a writer precondition, with the refusal rate measured before merging. Measured 2026-11-19 over the 241 first-question plans in the committed e2e corpus: it applies to **1** and refuses **0** (`npx tsx dev/measure-objective-target-lead.ts`). `objectiveTargetLeadError` |
| any section | a **required-object field** holding a primitive is rejected — `search_stop`, `external_site`, `citation_detail`. Absent and null stay with the required-field check, which already reports them, so the message is never doubled. `search_stop` renamed from `exhaustive_declaration` (2026-10-07) | The three sites opened with `if (typeof X === "object" && X !== null)`, which is right about not crashing and silent about everything else: a primitive skipped the whole block, so `citation_detail: "Schuylkill County registrar, certificate 24601"` validated clean while `research.schema.json` requires the six-key object. **Measured cost, per ADR-0011 limit 2, measured at 9a0eb98e5: 17 of 323 (5.3%), in 4 run-log files across 3 e2e fixtures.** The denominator is stated because it moves with the method: count `sources` ops with `op: "append"` in the `args` of every `tool_calls[]` entry whose tool is **`research_append`**, over the tracked files under `eval/runlogs/` excluding `.ann.json`, and take those whose `entry.citation_detail` is non-null. That gives 323 supplying the field, 306 objects and 17 strings. The primary figure does not depend on the method: it comes out the same under every traversal and op filter tried. A parenthetical here used to give the both-writers total as well, and it is deleted rather than corrected: three people produced three different values for it across three review rounds, one of them mine from a throwaway script, while the 17 never moved. Re-derive it if you need it. All of it sits in the e2e logs; the unit run logs carry no `citation_detail` at all. Nothing teaches the string form — `citation/SKILL.md` and `record-extractor.md` both teach the six keys — so the satisfying shape is the only documented one. Unlike the `stop_criteria` row above, the owning skill running does not prevent this shape: all 17 come from e2e runs that invoked `record-extraction` and ran the `record-extractor` agent, so its `0 of 241 writes made by runs that invoked the owning skill` has no analogue here. The satisfiability argument rests on the 5.3% rate alone. Run granularity: the `tool_calls[]` records carry `tool` and `args` only, so this shows the skill and agent ran, not that the agent made the write |
| `sources` append or update | **`original` needs stored evidence**: refused when the call's end state leaves a source `original` that it was not before, or an `original` that had evidence with none, and the source has no non-empty `transcription`, no non-empty `image_filename` and no FamilySearch document-image ARK (`3:1:`/`3:2:`, `findDocumentImageArk`) in `url`. `image_ark` does not count: the extractor stamps it on every index read. Exempt: a batch with at least one assertion append, every one `record_role: "absent"` (the absence browse). An `original` that never had evidence stays writable | `guardrail-enforcement-spec.md` §5 "`original` needs stored evidence"; lead ruling 2026-09-02 |
| any section | `entry` for `append` must NOT carry an `id`; `update` must NOT change the `id` or the entry's prefix | `research-append.ts` ("must not carry an id — the tool assigns it"); id immutability: [`research-schema-spec.md` §"3. ID Conventions"](research-schema-spec.md#3-id-conventions) |
| `hit_verdicts` append | **the hit is a retained hit of a full-text search** — `log_id` names a `fulltext_search` entry with a `results_ref`, and `hit_id` is a row of that sidecar (by bare id). Refused otherwise, naming the entry's tool or the hit count; a second append for one (`log_id`, `hit_id`, `person_id`) in the same call is refused too. An append for a key that already has a row is not refused: it is folded into an update of it (§3.10), and refused, `missing required field '<field>'`, when it leaves out `verdict`, `new_vital_info` or `rationale`, which a fresh append must also carry | `prepareHitVerdicts` in `research-append.ts`; `research-append-hit-verdicts.test.ts` |
| `hit_verdicts` update | **sets only `verdict`, `new_vital_info` and `rationale`** — `log_id`, `hit_id`, `person_id` and `created` are refused (`updatableFields`, §3.1), so a verdict is never re-pointed | `SECTIONS.hit_verdicts` in `research-append.ts` |
| `hit_verdicts` append, folded append, or update setting `verdict` or `new_vital_info` | **write-time precondition: `new_vital_info: true` is refused beside `verdict: "not_a_match"`** — a hit that is not the target holds no fact the target lacks. Checked on the merged row from either side, as `declarationStatusInvariants` is: an update that flips the verdict of a row flagged `true` is refused like one that sets the flag | `hitVerdictInvariants` in `research-append.ts` |
| `hit_verdicts` append, folded append, or update setting `verdict` or `new_vital_info` | **write-time precondition: `new_vital_info: true` is refused on a hit already extracted** — some `research.assertions[].record_id` has the same bare id as `hit_id` (`arkToBareId`; assertions often hold the resolver URL, hit ids the bare ARK). Record-level on purpose, matching `extraction_append`'s resend skip (`sourceIdsForRecordIds`): an extracted hit is never extracted again, so it has no new information left to extract. A write-time check only: a row written `true` stays `true` after its hit is extracted, and an update touching neither field does not re-check it (`research-schema-spec.md` §5.16 says how a reader re-derives "not new") | `hitVerdictInvariants` in `research-append.ts` |
| `assertions` append | **not a second copy of a fact the same extraction pass already wrote** (§3.4.3): in a batch that re-persists an already-persisted record (§3.4.1 `updated_existing`), refused, op-indexed, when the PRE-CALL document holds an assertion with the same (`source_id`, canonical `record_id`, `log_entry_id`, person — `record_persona_id` when set, else `record_role` — canonical `fact_type`). Batch-internal pairs are never compared; values are ignored; `record_role: "absent"` is exempt. Cost on the committed corpus (189 e2e runs, 4,817 writer calls, replayed by `dev/replay-reextraction-guard.ts`, 2026-09-23): of 145 folding calls it refuses 73, every one a re-send of the same pass (60 verbatim, 13 reworded) and none a call that recorded success; 0 image passes refused; the gate spares 26 calls the ungated key would have hit, the distinct later facts (a second parentage) among them | ADR-0011; D17 live run 2026-09-23 (`docs/plan/search-agent-prototype.md`); lead ruling 2026-09-23 |

The LLM still makes every substantive decision and supplies the fields — the tool
only refuses to persist a structurally incoherent combination.

**Eleven of these are checked against pre-call state, not final state** — the tier gate, the completion conflict gate, the disputed-source tier rule, the resolved-question conflict gate, plan completeness, the new-question-while-searching gate, the hypothesis evidence floor, the competing-parent-sets gate, the re-extraction guard, the unlinked-proof gate, and the namesake cap, whose voucher must have stood before the call. (This sentence said "One" until 2026-08-23, having been written when the tier gate was the only one; count them in `research-append.ts` rather than trusting a number here.) The batch
form mutates a single in-memory document across `ops[]` and validates the result
once (§3.3), so an invariant evaluated at the end can be satisfied by a value
written earlier *in the same call*. For the tier gate that is a live hole, not a
theoretical one: a batch could set a stop-gate `stopped_because` value on `search_stop` and
`tier: "proved"` together and self-satisfy the precondition inside one atomic
write — which is also the only shape a bypassing router needs to reach for once
the naive check exists. `proofSummaryInvariants` therefore takes a snapshot of
each question's `search_stop.stopped_because` value **before** the batch is applied and rejects
establish-and-consume in one call. Any future precondition of the form "X must
already be true" needs the same treatment; other same-batch orderings have been
flagged but not audited (`guardrail-enforcement-spec.md` §10).

**Unorderable competing dates.** A third advisory, added with the place
precondition above. When a `fact` conflict's competing assertions of **different**
`fact_type` carry dates whose possible-day ranges overlap, the write succeeds and
`validation.warnings` says they cannot be ordered against each other. It is an
advisory rather than a precondition because whether a conflict entry *claims* an
ordering is not declarable: `conflict_type` is only `fact`/`identity`, and
`disputed_attribute` is required on every fact conflict, so its presence
distinguishes nothing. A gate would have to infer the claim, and a wrong
inference refuses legitimate work; a wrong warning costs one line. That
asymmetry is what lets the trigger be a shape rather than a declaration.

The differing-`fact_type` trigger is what keeps it quiet — a value disagreement
is two assertions of the *same* type, so warning there would fire on the 35 of
37 corpus fact conflicts whose competing assertions are all `birth`. Measured
reach: **2 of 37** pass the `fact_type`-span gate (`flynn-fan-pivot`,
`flynn-parentage-found`, both birth vs relationship) and **0** reach the
comparison, because each carries a null date on one side.

Dates go through `stdDate` first and are then compared with `isABeforeB` at
fudge 0, **not** `compatibleDate`: `getDayRange` returns null for ISO and
`~approx` forms (191 of the 391 corpus assertion dates) and `compatibleDate`
reads null as "incompatible", while its 365-day imperfect-date fudge also calls
a "1856" death unorderable against an 1857-12-31 burial. `isABeforeB` is
three-valued and returns null for exactly the case warned about. Both ranges are
required to parse first — `isABeforeB` also returns null on an unparseable date,
which is a different thing from an overlap.

**Warn-only advisories (the write still succeeds).** Distinct from the reject
table above, `research_append` also surfaces non-blocking advisories on the
successful response's `validation.warnings`. One is the `person_evidence`
**match_score** advisory (the other is §5.1's sources-without-assertions nudge,
which shipped first): a link that records no numeric `match_score` **where a
record persona was reachable for its assertion** is warned, not rejected.
`same_person` returns the 0–1 identity score and `match_score` is the field meant
to carry it, yet ~94% of historical `person_evidence` writes leave it unset —
identity asserted, never scored. A hard reject on day one would break ~94% of runs
and the hosted path at once, so this ships warn-only and is measured on live runs
first; graduating it to a reject is a separate decision (needs `@DallanQ`), the
same shadow-then-graduate discipline as `guardrail-enforcement-spec.md` §7 — and
it must answer ADR-0009 constraint 2, since `match_score` is caller-fabricable and
a rejection therefore buys a number rather than a call.

**The gate is reachability, at any confidence.** It was `confidence:
"confident"` on the reasoning that a stateless write cannot see the
tree but can see the confidence claim. Two things were wrong with that. It said
nothing about a `probable` link, which is where a skipped score actually hides;
and knowing nothing about provenance it fired on image- and full-text-sourced
links nothing could ever score, while its escape text — "if no comparable
FamilySearch persona exists to score against, leave `match_score` null" — invited
the agent to read a null `record_persona_id` as that case. It is not: `same_person`
takes two GedcomX documents plus a focus id inside each and never reads that
field. Reachability *is* knowable statelessly — the join is
`assertion_id → assertions[].id → log_entry_id → log[].tool/results_ref`, all
inside the document being written — so the narrowing costs nothing in
statelessness and buys precision. `personaReachable` in `research-append.ts`
mirrors `_persona_reachable` in `eval/harness/validators/test_person_evidence.py`;
`guardrail-enforcement-spec.md` §4 owns the criterion.

It is not an escape hatch: a link that genuinely cannot be scored keeps
`match_score: null` and the confidence its correlation analysis supports
(person-evidence/SKILL.md §3), and the warning stays silent there. Two nulls are
legitimate and the warning names both — no reachable persona, and a candidate
minted from the very persona being scored, which is circular.

**The reachability predicate is now conservative rather than true**, and the
route the warning names has changed under it. `same_person` gained a
project-relative arm that resolves the record itself — retained sidecar, fresh
read, or a persona projected from the record's own extracted assertions — so
provenance no longer decides scorability and the per-route retrieval recipe this
warning used to spell out is gone. What it names instead is the single call that
would produce the score. The predicate itself was left narrow deliberately:
widening it in the same change that told the agent to adopt the new call would
make the measurement unreadable, and the widening belongs with the writer-side
requirement it exists to serve. Downgrading
confidence no longer silences this warning, though it still slips the link past
the confident-gated epistemic reject above.

**Graduated to a refusal on 2026-09-24.** This was
`personEvidenceScoreWarnings`, a warning on a successful write, for exactly the
reason stated above: `match_score` was caller-fabricable, so a rejection bought
a number rather than a call. PR A removed that premise by making `same_person`
cheap, project-relative, and self-recording, so the writer can now check a link
against an attestation the model never touches. The precondition is
`personEvidenceScoreInvariants` in `research-append.ts`; the row in §5's table
gives its exact scope.

### 5.1 Sources-without-assertions nudge (warning, not a precondition)

A **warning** — never a rejection — emitted on a successful write when the call
appended a `sources` entry (a real, non-no-op append) and the resulting project
holds **≥ 3** sources but **zero** assertions. It rides `validation.warnings`
and never touches `ok`. Implemented as `sourcesWithoutAssertionsWarning` in
`research-append.ts`; motivated by three feedback bundles where the
research log and sources grew while `assertions` stayed empty — a run that
reasons well but persists no evidence is indistinguishable downstream from one
that did nothing.

- **Warn, not deny.** A hard block would trip the false-deny asymmetry
  (`guardrail-enforcement-spec.md` §10): the legitimate "record the sources this
  turn, extract next turn" rhythm would become a loud availability regression.
  This is the same warn-not-fail choice as `research_log_append`'s discarded-
  results warning, which this mirrors.
- **Threshold and boundary.** 1–2 sources before any assertion is the normal
  record-then-extract rhythm; ≥3 with none drawn is the reported pathology
  (bundle 1: 13 sources, 0 assertions). The trigger is **exactly zero**
  assertions, so it self-silences the instant one lands and never nags a
  high-source/low-assertion project perpetually. The cost is a false negative —
  a run that draws 1 assertion from 13 sources does not warn; that
  partial-extraction shape is out of scope for this warning.
- **Tool-neutral, because it fires for `extraction_append` too.**
  `extraction_append` routes through `researchAppend` (§11), and `research_append`
  refuses every assertions write from a caller except an `informant_bias_notes`-only
  update, so the message names no specific write tool — it says "append the
  assertions this evidence supports," which only `extraction_append` can now do.
- **Warnings can be rationalized away.** This surfaces the imbalance; it does not
  compel extraction (`guardrail-enforcement-spec.md` §2). It is the proportionate
  first lever, not the last word.

### 5.2 Tree-encoding completion advisory (warning, not a precondition)

A **warning** — never a rejection — emitted on the successful write that sets
`project.status: "completed"`. It rides `validation.warnings` and never touches
`ok`. Two arms:

- **Owed findings (Decision 33 of `docs/plan/conclusion-tree.md`).** Each owed
  item that blocks completion (`conclude`: a question with tied assertions and no
  summary; `hypothesis`: a supported hypothesis with no summary) and each `encode`
  item (an affirmed claim at `probable` or better that no tree object carries by
  Decision 31's join) becomes one warning, from `src/utils/owed-findings.ts`, the
  same list `project_context.owedFindings` serves. Over the 181 completed
  committed e2e runs, 0 carry a blocking item; on the 3 whose summaries carry
  claims, `encode` fires 0 times (`dev/replay-owed-findings.ts`).
- **The legacy shape match, for claim-less summaries only.** When a
  tier-≥-`probable` proof summary that states **no claims** has evidence persons
  none of whom gained any new fact or relationship since the opening tree, it
  warns. Implemented as `treeEncodingCompletionWarnings` in `research-append.ts`,
  using the `tree_diff` tool against the write-once `starting-tree.gedcomx.json`
  baseline. A summary that states claims is judged by `encode` instead. This arm
  is Decision 24's legacy reading and stays until Stage 1b's part 4 bodies write
  claims, when it is removed.

- **Why a baseline file.** `research_append` loads only the *current* tree, so it
  cannot tell a conclusion this session encoded from a fact already seeded. The
  baseline is the opening tree, copied write-once at project creation; the diff
  against it is what isolates this session's work.
- **A shape match, not a foreign key — so warn, not deny.** A proof summary
  carries no machine-readable tree reference. The subject is approximated as the
  union of persons the summary's `supporting_assertion_ids` have `person_evidence`
  for (`person_evidence` is the only link table). That approximation is why this
  is advisory: it cannot certify *which* conclusion a given tree edit encodes,
  only that *some* structure appeared for *some* evidence person. Deliberately
  broad — it warns only when NONE of those persons gained ANY structure.
- **Why warn and not refuse (lead ruling, 2026-08-24).** Gates ship with no
  override mechanism until one is observed refusing correct work in the field. A
  wrong refusal then hard-blocks a researcher from finishing correct work with no
  route out — worse on the hosted path, where the sandbox has no text-editor
  escape. A shape-match gate cannot clear that bar, so it ships warn-only.
- **The fire rate, measured before shipping.** Over the committed e2e corpus
  (`make e2e-guardrail-shadow REPLAY=1 SINCE=all`, the §11.5 shadow family), 3
  tier-≥-probable conclusions — in 3 of the 158 committed runs scanned — added no
  new tree structure. The gate keys facts on a content signature (type, date,
  place, value), so filling in a date or narrowing a place on a seeded fact reads
  as new structure rather than a false fire; on standardized data this matches
  the shadow signature the figure is measured from. The diff also counts a fact
  gained on a relationship present in both trees — a Marriage dated onto an
  already-seeded Couple — so a proved marriage on a pre-existing couple is not a
  false fire. This re-measurement corrected a first-pass 32/22% that had
  mis-classified parentage questions naming a birth date as birth questions.
- **Fails open on a missing baseline.** A project created before the baseline
  shipped has no `starting-tree.gedcomx.json`; the check returns no warning rather
  than treating every fact as new. Fires only on the call that *sets* `completed`,
  so it never re-warns on a later write to an already-completed project.
- **2026-09-23 reading of the 3 fires.**
  `anders-monsen-ancestry/run-2026-07-09_18-51-04.json` is a true positive: a
  bounded Marriage fact (date and place both recovered) was encodable but not
  encoded. The other two are false denies — documented negative conclusions
  with nothing to encode: `joseph-david-daughter/run-2026-07-27_20-46-04.json`
  ("did not have a daughter named Elizabeth A.") and
  `mary-mcandrew-son/run-2026-08-23_03-19-50.json` ("five recorded children
  are the only ones"). 2 of 3 fires being false denies on documented negatives
  is why this stays warn-only. The condition to revisit it: a machine-readable
  signal that a conclusion has nothing to encode, so a negative conclusion
  stops reading as a missed one.

### 5.3 Corrected-assertion-with-no-linked-fact nudge (warning, not a precondition)

A **warning** — never a rejection — emitted when this call's `assertions`
`update` op sets `place`, `standard_place`, `date` or `value` **and no fact in
`tree.gedcomx.json` carries that assertion's `assertion_id`**. It rides
`validation.warnings` and never touches `ok`, the same shape as §5.1 and §5.2.

- **Scoped to the op, because the unscoped form fires on everything.** Every
  fact written before the backlink existed lacks the field, so a warning phrased
  as "a fact has no `assertion_id`" would fire on essentially every call in every
  existing project. The trigger is this op, this assertion, these four fields;
  an op touching none of them is silent. A project whose tree holds no matching
  fact **does** warn, including an empty tree: "no fact carries that
  `assertion_id`" is the condition the ruling names, and a correction made
  before the assertion was ever materialized is a case worth surfacing.
- **No heuristic fallback.** The rejected alternative joined on (person, fact
  type, source ref), which is ambiguous wherever one source yields two facts of
  the same type. The point of the backlink is that the join stops being a guess,
  so where the backlink is absent the tool says so rather than picking.
- **Why warn and not deny.** The write being made is the legitimate one. A
  refusal would block a correct assertion correction over the state of a
  *different* file, and there is no call shape the agent could produce instead
  (ADR-0009 constraint 6). The actionable route is in the message: read the fact
  in `tree.gedcomx.json` and correct it with `tree_correct`. It does **not** name
  `person_read`, which reads the FamilySearch tree by PID and cannot see a local
  document (`architecture.md` §6.3: there is no query surface over
  `tree.gedcomx.json`) — an unfollowable remedy does not meet ADR-0011's
  "a gate PR owes an actionable error".
- **A detach is warned about too**, at the other end: `tree_edit`/`tree_correct`
  `update_fact` says when a direct correction has unlinked a fact from its
  assertion, because that fact is then outside the automatic update.
- **Silent for a `fact_type` that can never become a person fact.** A `name`
  assertion materializes as a tree name, `gender`/`sex` set the scalar, and
  `relationship`/`marriage`/`parentage`/`age` are two-party links or non-facts.
  Negative evidence is skipped for the same reason. **24 of the 145** corpus ops
  correct an assertion of one of those kinds (relationship 9, marriage 6, name 6,
  age 2, sex 1; negative evidence 0), and telling that caller to re-check a fact
  sends them after something that cannot exist. Recount: resolve each op's
  `entryId` against its own run's `.final-research.json` and group by `fact_type`.

  **A residue this silencing creates, knowingly.** Two of those kinds do
  materialize, just not as a person *fact*: a `name` assertion becomes a tree
  **name** and `gender`/`sex` sets the person's gender scalar. Correcting one
  now produces no warning at all, and the tree name or scalar keeps the earlier
  reading — the same shape as the bug this card fixes, one object over. 7 of the
  145 corpus ops are in that set (name 6, sex 1). Extending the backlink to names
  is a larger change than this card: `upsertName` unions a ref onto an equivalent
  existing name rather than minting per assertion, so a name routinely answers to
  several, and the one-assertion backlink would be the wrong shape for it.

---

### 5.4 Transcription-without-a-page nudge (warning, not a precondition)

A `sources` op that lands a non-empty `transcription` with no `image_filename`
emits one `validation.warnings` line naming the source id and where the value
comes from (`imageRef`, which `image_read` / `image_transcribe` return when
called with a `projectPath`). A transcription is a claim about a page, and the
page it came from is normally nameable.

**Never a refusal**, and the reason is not squeamishness: two legitimate shapes
reach here with no filename — a PDF capture, and an `image_transcribe` run with
no `projectPath`, which stages nothing and so has no file to name. Refusing
either would block correct work to catch a documentation gap. A source whose log
entry is a `fulltext_search` (a full-text hit, read from FamilySearch's own
transcript) stores no page at all, so the warning skips it.

Fires on `update` as well as `append` — a transcription added later is the same
gap — and reads the PERSISTED entry rather than the op's `fields`, so an update
setting only `transcription` is judged against the `image_filename` already on
disk instead of re-warning about one that is there. One line per offending
entry, so a batch sourcing several records names each.

Marked advisory in `guardrail-enforcement-spec.md`'s instrument table.

### 5.5 Unsourced timeline event advisory (warning, not a precondition)

A **warning** — never a rejection — emitted when a `timelines` op leaves the
entry with one or more `events[]` whose `assertion_ids` is an empty array. One
line per entry, naming the count: `"<n> of <m> events in <t_id> cite no record
(assertion_ids empty); they come from the tree or the user and are unchecked.
Say so to the user."` It rides `validation.warnings` and never touches `ok`.
Implemented as `unsourcedTimelineEventWarnings` in `research-append.ts`.

- **Why it exists.** A timeline mixes record-backed events with events taken
  from the tree or the user, and a reply that presents them alike makes
  unchecked tree conclusions read as established fact (a 2026-10-18 feedback
  bundle: 5 of 6 events in its `t_001` had `assertion_ids: []`).
- **Why warn and not refuse (lead, 2026-10-18; kept 2026-10-19).** A refusal
  was rejected on 2026-10-18, when a tree-built timeline was ruled a legitimate
  first pass. That premise was withdrawn on 2026-10-19 for person-mode
  timelines — an unsourced tree fact becomes a gap there, never an event — but
  the same ruling kept this as a warning, and hypothesis-mode timelines are
  unchanged. So an empty-`assertion_ids` event in person mode is now a defect
  this surfaces rather than a first pass it discloses. Whether person mode
  should refuse it instead is a decision for the lead, not settled here.
- **What makes it fire.** An `append`, or an `update` whose `fields` carries
  `events` — the append-or-field-touched pattern of the 1890 census check
  beside it, keyed on `events` rather than `gaps` — so an edit touching only
  `label` or `gaps` does not re-warn about events written earlier.
  It counts over the resulting entry's events. No warning when none is empty or
  `events` is empty.
- **What it can trust.** It counts empty lists only, so a list that names no
  real assertion must not reach it: the validator refuses an event whose
  `assertion_ids` is not an array, holds a non-string, or names an id absent
  from `assertions` — the same three checks a proof summary's
  `supporting_assertion_ids` gets — and refuses a timeline whose `events` or
  `gaps` is not an array, which the counting would otherwise read as empty.
- **What nothing checks.** Whether the agent reads the count out to the user;
  CI checks only that the warning is emitted.

Marked advisory in `guardrail-enforcement-spec.md`'s instrument table.

### 5.6 Namesake warning (warning, not a precondition)

A **warning**, never a rejection, when a call appends or updates a `namesakes` row
whose holder has live `probable` or `confident` links the namesake cap (§5)
refuses. One line per holder, from `namesakeRowWarnings` over
`namesakeRowListings` in `research-append.ts`: `"namesake '<ns>' (<name>,
<place>, <time_period>) recorded for '<P>': <N> probable or confident link(s) to
'<P>' stand with nothing in their record tying them to '<P>': '<pe>' (assertion
'<a>' on source '<src>', <fact_type>), ….[ <M> fact(s) on '<P>' were copied through
them: '<F>' <type> (cites <S>), ….][ <K> name(s) on '<P>' also cite those records
and stay, since no tool removes a name.] The row is recorded and these stay as they are,
but materialize_facts will not copy any further fact onto '<P>' through these
links, and tree_edit and tree_correct will not cite their records' S entries onto
'<P>''s facts or names unless another record on the same S entry ties to '<P>'. For each link, person-evidence either ties it or lowers it to
'speculative' naming the namesake.[ Remove a listed fact that belongs to the
namesake with tree_correct (operation 'remove', its factId and personId
'<P>').]"` The fact sentence and the removal sentence appear only when a fact
is listed, and the name sentence only when a name is. It rides
`validation.warnings` and never touches `ok`.

- **Why warn and not refuse (lead, 2026-10-18, item 5 of the list of
  2026-10-17).** A row over untied links is recorded with a warning listing
  them and the facts copied through them; `materialize_facts` then refuses an
  explicit copy through them, and an implicit one makes a new person with a
  warning, or goes to another eligible person (tree-materialization-spec §4.3).
- **What it lists.** Links: judged by `namesakeVerdicts` on the call's end
  state, vouchers being the pairings live and strong both before and after the
  call, as the cap judges a link the call asserts, but on rows alone: a link the
  age exemption frees from every row is not listed even while a namesake in the
  tree would still cap it (§5.9, "Who reads pairs"). A refused link the call
  asserted already fails the call (§5), so a call that succeeds lists only
  links that stood before it. Facts: those on the holder whose party
  (`factEvidenceParties`: the source and `recordPartyKeyer` party of the fact's
  `assertion_id`, else every research source its refs reach, any party) holds a
  refused link and no allowed one. Names: those citing a refused link's source,
  counted rather than listed, since no tool removes a name.
- **Measured** at `20ad24872` by `dev/measure-namesake-cap.ts` §4 over the 212
  committed e2e final states, the rows written in one call: on every person
  holding a live strong link, 455 of 1,306 persons are warned, in 139 states,
  listing 2,216 links, 530 facts and 367 names (the links are §1's refusals on the
  final trees at this sha; the §5 cap row's 2,260 is at `ed4f73911`, before one
  more committed run and the party key read across the record); on the fixture
  subject alone,
  58 of 181, listing 366 links (31 in fixtures whose hint is the subject's own
  record, 45 a namesake's, 290 unlabelled; at most 24 in one state), 77 facts
  and 35 names.
- **Who acts on it.** None of the row's three writers (`search-records`,
  `search-images`, `search-full-text`) holds a `person_evidence` write, so each
  one's return carries the listed `pe_` ids in a `Hand-back: person-evidence`
  line (`ut_search_records_028` asserts it, and one planted test in each of the
  other two suites). Whether
  the main thread then routes them to person-evidence is not checked; the first
  e2e runs that write rows measure it.
- **The same call stamps `record_persona_ids` and `birth_year`.** On an append, and on an update
  setting `record_ids`, `log_entry_ids` or `name` (the check below reads the name),
  `stampNamesakePersonas` looks each
  listed record up in the sidecars of the row's `log_entry_ids` (persona-bearing
  searches and reads only, matched by bare id), stores a found id in the sidecar's
  form and maps it to that result's `primaryId`, or, where the result has none (a
  read), to the person of its record whose ark is the listed id (`personaFor`). A
  listed household member of a hit or a read is found the same way, by that
  person's ark, and stored in it. **A persona is taken only when one of its names
  shares a given word with the row's `name`** (chesworthrm, 2026-11-09). Words come
  from `ownGivenWords` once every mark but a letter, an apostrophe or a hyphen is a
  space, so a bracketed placeholder ("(Mrs.)") is still dropped; then hyphenated
  words are split, accents folded, and initials and particles (de, da, do, dos,
  das) dropped. The row's are the words of
  its name before any relative it names ("wife of Edwin Earnest"), read "Given
  Surname" when written "Surname, Given", less name suffixes, and less the last
  word, the surname, when two or more are left, taken before any hyphen in it is
  split (`sharesRowGivenName`). A row whose name has "Mrs." anywhere before any
  relative it names may give her husband's given name ("Mrs. Edwin Earnest",
  "Hannah Earnest (Mrs. Edwin Earnest)", "Earnest, Edwin, Mrs."), so it takes no
  persona not recorded female. A persona with no entry, or with no such word,
  counts as none named, so a household member listed by mistake (a husband's own
  record for his wife's namesake) is left unstamped and gives the row no year. A
  Latin given name for an English one (Maria for Mary), an abbreviation (Wm for
  William), an initial, and a surname first name written without a comma lose
  their stamp too: the safe direction, since a wrong stamp corrupts item 10's
  counts and the age exemption's year. A log that finds the record but names no persona
  for it does not end the lookup: a later cited log may still stamp it, and
  otherwise the first found form is kept. `birth_year` is the earliest birth,
  christening or baptism year among the personas so found, and is deleted when
  none states one; the age exemption reads it (§5). Any value
  the caller sent for either is overwritten; an
  update cannot set either field (`updatableFields`). A record found in no sidecar is
  left unstamped and the row is still written. Nothing reads
  `record_persona_ids` yet: it measures item 10 (`research-schema-spec.md` §5.15).
- **A row that lists a record cites the log entry that returned it** (lead,
  2026-11-12; `namesakeRowLogCheck`). An append whose `record_ids` holds a record
  and whose `log_entry_ids` is empty is refused, and so is an update that leaves a
  row in that state by changing either field. The message names the row and says
  to send `log_entry_ids` with the `log_` id `research_log_append` returned.
  Without a cited log nothing ties the row to the search or read that returned
  its record, and no persona can be stamped. A pool row, which lists no record,
  is not judged. A row written before this rule stays editable in its other
  fields. It binds for every agent that writes the section.
- **A row records someone the tree does not hold** (`namesakeKnownRecordCheck`).
  Judged on each row a call
  appends, or whose record personas an update changes, on the call's end state,
  for each listed record persona (a `1:1:` ark; an image or full-text id names a
  page that can hold several people and is not judged):
  - **Refused when another tree person already cites the record.** The record
    persona reaches a 1:2 record through the assertions read from it
    (`record_document_id`) and through the row's own persona-bearing search
    hits (`recordArk`, read from the sidecars of its `log_entry_ids`), and a
    tree source whose `url` is that record, or the persona itself, cites it. It
    trips when the source is cited on a fact or name of a tree person other than
    the row's `person_id` who shares a given word with the row's `name` (the
    words `sharesRowGivenName` reads). The row's own subject never trips it: they
    often appear in the same record in another role. A 1:2 record that holds a
    second person of the row's given name (a father and son both John, read from
    the hit's GedcomX persons or from two people's name assertions in that record,
    a person being its `record_persona_id`, else its `record_role`) counts only
    for a tree person with a live `person_evidence` link to an assertion of that
    record whose `record_persona_id` is the row's own stamped persona
    (`record_persona_ids`), or, when it holds exactly two such people, also when
    the row's `person_id` shares that given name and cites the record too, since
    the subject is then the other one. Otherwise the tree may cite it for the
    other one, and the row is accepted. A source whose `url` is the persona
    itself always counts. The message names each
    tree person and the source, says to leave the record off the row if it is
    theirs, and to return `Hand-back: tree-edit` if the tree cites it on them by
    mistake. The shape it was built for, from an alpha session of 2026-11-18: 7
    of 9 rows for a son recorded his same-named father, tree person I2, whose
    sources they cited.
  - **Refused when another row for the same `person_id` already lists it.** A
    record persona is one person; the message names the earlier row and says to
    update it, adding the search's log entry.
  A row written before this rule whose record personas the call leaves as they
  were is not judged.
- **The fill in** (chesworthrm, 2026-11-06). When a call's applied
  `person_evidence` ops name a person, each of that person's rows with no
  `birth_year` gets one by the same lookup (`fillNamesakeBirthYears`), before the
  cap judges; nothing else of the row changes, and a row whose listed records no
  persona matches exactly, or only one of another given name, stays without one. So a row written before the year was
  stamped gets one the first time a call links its person. A row whose personas
  state no year is looked up again on each later call that links its person; the
  call reads each sidecar once, and a read that fails leaves the row to the next
  call. Only `research_append` fills: `materialize_facts`, `tree_edit`,
  `tree_correct` and `merge_tree_persons` read a row as it stands, so until a call
  links its person, a row written before the year was stamped caps there as it did
  before. Both the stamp and the
  fill in run on the failure path too (`everyOpFailure`), on copies of the rows, so
  a refused call reports the verdicts the write would have given. The unit
  harness's ownership check lets a non-owner's call through on exactly that change
  (`_explained_by_birth_year_fill` in `eval/harness/validators/test_universal.py`;
  the namesakes row in `ownership.json`).

Marked advisory in `guardrail-enforcement-spec.md`'s instrument table.

### 5.7 Narrative length advisory (warning, not a precondition)

A **warning**, never a refusal, when a `proof_summaries` write leaves a narrative
over its vehicle's word budget: `proof_summaries <ps_id>: narrative_markdown is <N>
words, over the <B>-word budget for the '<vehicle>' vehicle. Written as is; keep to
the budget by citing evidence already quoted elsewhere instead of restating it.` It
rides `validation.warnings` and never touches `ok`.

- **The budget** is keyed on the persisted `vehicle`: `statement` 150 words,
  `summary` 500, `argument` 800. These are the upper bounds in "Select the proof
  conclusion form" in `packages/engine/plugin/agents/proof-conclusion.md` (a
  statement up to about 150 words, a summary about 300 to 500, an argument up to
  about 800); the lower end of the summary range is not a budget. The table in
  `research-append.ts` (`NARRATIVE_WORD_BUDGET`) is the one definition in the engine.
  A vehicle that is not one of the three draws no warning; the document validator
  reports it.
- **Words** are the whitespace-separated tokens of `narrative_markdown`, markdown
  syntax included, so a heading marker counts as a word. A narrative of exactly its
  budget is not over it.
- **When it is judged.** On an append, and on an update whose `fields` set
  `narrative_markdown` or `vehicle` (a new vehicle re-judges the stored narrative
  against its own budget). An unrelated edit to a summary already over budget is not
  told again. A narrative changed through `edits` (§3.9) is judged only when the
  edit is what takes it over its budget: a narrative already over the budget before
  the edit, a sentence fix to it included, draws no warning, so the caller is not
  told to rewrite a summary it only corrected. A write that also sets `vehicle` is
  judged in full. A narrative rewritten in `fields` is judged as before, even when
  the same op edits the search summary.
- **Why warn and not refuse.** The budgets in the agent body are approximate, and a
  narrative over one is not wrong enough to lose the write. Whether the tool should
  refuse is not decided here: it needs a replay over the committed runs first.
- **What nothing checks.** Whether the agent shortens a narrative it is told is long.

### 5.8 `localities` first place must be in the place standard (a precondition)

A `localities` write is **refused** when its `for_place` names a first place that
FamilySearch's place standard does not have (lead, 2026-10-21). The decision is `checkFirstPlace` in `place-resolver.ts`; the wiring is
`checkLocalityFirstPlaces` in `research-append.ts`, called from `prepareOps`.

**Why.** An alpha tester's objective named "Helvesieck" (the real village is
Helvesiek). `place_search` found nothing, the main thread guessed "possibly
Schneverdingen", and `locality-guide` wrote `for_place: "Helvesieck,
Schneverdingen, Soltau, Hanover"` with a guide calling the parish "confirmed".
Every later search hit the wrong parish registers (alpha feedback bundle
`feedback-2026-10-20T00-12-48-853054Z.zip`). The writer rule
catches the bad entry whoever made the guess. "Did it resolve?" is the wrong test:
`resolveStandardPlace` returns "Schneverdingen, Soltau, Hanover, Prussia, Germany"
for that text, dropping the unknown village and returning its parent, so a
resolve check passes the exact entry the rule exists to stop.

- **When the rule runs.** On a `localities` `append`, and on an `update` whose
  `fields` sets `for_place`. Every op in a batch is checked, and the refusals are
  collected into one `ResearchAppendError`. The stage is skipped when an earlier
  `prepareOps` check has already refused the batch. A call refused by a later
  check (schema validation, an `applyOne` precondition) still makes its lookups.
  It ignores `resolveStandardPlace:
  false`, which governs assertion geocoding only, and it never reads
  `placeTableForTests`.
- **The two skips.** A value is not checked when:
  1. it is not a plain comma list: it contains " and " (any case), `(`, `)`,
     `—`, `–`, `/`, `;` or `&`;
  2. it names a single place. A lone name is where FamilySearch picks a wrong
     same-named place, and regions such as "Pennsylvania Anthracite Coal Region"
     are not in the standard at all.
- **The parent check.** The text is searched with no date and no context. The
  second name in the list (segment 2) then filters the results to the ones under
  that parent: a result is kept when its full name contains the parent, or when
  one of its segments equals the parent with type words ignored, so "Schneverdingen
  Parish" is Schneverdingen. The parents are searched without their type words,
  because with "Schneverdingen Parish" in the query FamilySearch returns no
  Schneverdingen result at all. A parent containing "of" ("District of Columbia")
  is kept whole, since stripping it leaves "Columbia". When a search result is
  under the parent, a real place written under the wrong parent ("Helvesiek,
  Schneverdingen, Hanover", "London, Hampshire, England") is refused, unless the wrong parent's text is part
  of the place's full name: the "contains" test is a plain substring, so "Albany,
  York, United States" passes because "York" is in "New York". When no result is
  under the parent, every result is kept and the parent goes unchecked: "Ringebu,
  Bavaria, Norway" passes. Only segment 2 is checked, so "Paris, Texas, France"
  passes.
- **Which results are compared.** Every result tied for the top score in that
  filtered set, not only the first. "Mt. Pleasant, Iowa" ties the town with a
  Quaker meeting, and the meeting comes first.
- **The match rule.** The first name written matches when it equals either:
  1. the first segment of a compared result's full name; or
  2. one of that place's names in any language, from
     `getPlaceCandidateNames(placeId, {}, { anyLanguage: true })`.

  Both are needed, and so is `anyLanguage: true`. The English-only name list is
  empty for Schneverdingen and leaves out "Forfarshire", which FamilySearch tags
  as non-English. Measured 2026-10-21 over the 78 plain e2e `for_place` values
  (before the parent check, ties and the retry were added): English-only names alone refuse 39,
  including Ringebu, Funchal and Wanroij; English names plus the first segment
  refuse 2; all-language names plus the first segment refuse 1. These counts
  move when the corpus or FamilySearch's name lists change.
- **How names are compared.** Both sides are folded before the compare:
  - case, spacing and accents are ignored;
  - apostrophes and periods are dropped ("D.C." meets "Washington DC"), and a
    hyphen counts as a space;
  - letters accent-folding leaves whole are spelled out (ø as o, æ as ae, ß as
    ss, and similar);
  - St, Ste, Mt, Ft and Pt are expanded to Saint, Sainte, Mount, Fort and Point;
  - a jurisdiction type word at either end (Parish, Sogn, Prestegjeld, Herred,
    Amt, County, Co., Landkreis, Kreis, Township, Kommune, Kirchspiel and
    similar) and an "X of" prefix ("Borough of", "Parish of", …) are ignored,
    never down to nothing. A period with no space after it, or a hyphen, ends a
    word here, so "Co.Cork" is Cork and "Stagstrup-Sogn" is Stagstrup.
- **One retry.** When nothing matches and dropping type words changes the first
  name (a type word, an "X of" prefix on a name of more than two words, or a period
  with no space after it, as in "St.Louis"), the text is searched once more with
  the stripped name ("Ringebu Parish, Oppland,
  Norway" as "Ringebu, Oppland, Norway"). The retry's answer is used when it is a
  match or a `lookup_failed`; otherwise the first answer stands.
- **The failure behaviour.** `checkFirstPlace` returns one of four statuses:
  - `match`: written.
  - `mismatch` (no compared result matches) and `not_found` (the search returned
    nothing): **refused**.
  - `lookup_failed`: written, with a warning (naming the op in a batch). It covers a
    search or name fetch that throws, a best result with no place id whose first segment does
    not match, and the five-fetch cap leaving tied results unchecked. A tied result
    with no place id is skipped. A request that throws is never a refusal. A 404 on the name fetch counts as an
    empty name list, not a failure, so it can still end in `mismatch`.

  Name fetches are capped at five per search, because every fetch runs under the
  project lock: "Nowhereville, Springfield" ties 189 results.

  The refusal names the remedy only, and quotes the last place in the list as
  `contextName`:

  > `for_place '<for_place>': FamilySearch's place standard has no place
  > '<first>' there. Look up '<first>' with place_search, contextName '<last>'. If
  > it returns a match, write for_place from that standard place and re-send. If it
  > returns nothing, do not write this entry: return to your caller saying the
  > place did not resolve.`

  It does not quote the place the search returned: for the Helvesieck text that
  is the parent Schneverdingen, and re-sending it passes the check.
- **Known limits.** A first place is refused when the top-scored results
  containing the parent's text are other places: "London, Middlesex, England"
  (Middlesex is its own standard place), "Munich, Bayern, Germany" ("Bayern" is
  inside "Oberbayern"), "Nueva Italia, Parácuaro, Michoacan, Mexico", "Bohemia, Austria". The remedy
  returns London and Munich first; for Nueva Italia it lists a Guerrero hamlet
  first and the right place second; for Bohemia it returns only Austria. Some Danish
  and Norwegian "St." (Store) names are not found by FamilySearch's search, so "St. Heddinge, Præstø, Denmark" is refused
  and the remedy finds nothing. A real place that is not the top-scored result
  ("Mecklenburg-Schwerin, Germany") is refused. A
  parent no result is under, misspelled or simply wrong, is not checked (see the
  parent check).
- **Measured** (2026-10-21, `checkFirstPlace` live over every distinct
  `for_place` in the tracked `eval/runlogs/e2e/*/*.final-research.json`): 78
  checkable, 1 refused ("Nueva Italia, Parácuaro, Michoacan, Mexico"), 0
  `lookup_failed`. Over the unit run logs and fixtures: 0 refused.

### 5.9 Tree-derived namesake pairs (a precondition)

A father and son of one first given name, or two such siblings, are each other's
namesakes before any search records a row: a later record naming either could
be the other's. The pair is read from the tree, and nothing is written for it.
The decision is `namesakeVerdicts` with `derivedPairs` in `research-append.ts`;
the pair is `derivedNamesakePairs`, the tests `pairJudgement`.

- **What makes a pair.** A parent, a child, or a sibling (one shared parent) of
  the person, who shares a first given name with them and is not known to be of
  the other sex. A first given name is the first word of a name's given part
  that names someone (`ownGivenWords`: placeholder words such as "Mrs." or
  "Unknown" dropped), accents folded, an initial skipped ("J. William" reads
  William; a name of initials alone has none); the two sets of first names are
  compared both ways. Sex is read from `gender` case-insensitively,
  and an unknown sex on either side still pairs.
- **Who reads pairs.** The link cap (`assertedNamesakeVerdicts`, so
  `namesakeCallCheck`, and its static twin `namesakeTieInvariants` for the guard
  replay) and `materialize_facts`' copy gate, which re-judges a link on every
  copy and so catches a `probable` link written before its pair existed: in the
  committed e2e corpus 102 of the 232 links pairs refuse are on a person with a
  pair formed during the run. The row warning (§5.6), the citation refusal and the merge
  refusal read rows only; each returns at once when the project holds no row,
  so their blindness to pairs is structural. Merging two pair members is how a
  person entered twice is fixed, and must stay open. Those three read the age
  exemption (§5) too, so a link it frees from every row reads as allowed there
  even while a namesake in the tree would still cap it; the link cap and the copy
  gate send it to the pair tests, and a link reaches `probable` only through them.
- **The verdict.** A link a row still caps needs tie (a) or (b), since the pair
  tests say nothing about a stranger. A row holder's link the age exemption (§5)
  frees from every row is judged as a person with no row is, by the pair tests as
  well as ties (a) and (b): the exemption says the row's namesake was too young to
  be the persona, and nothing about the same-named father (chesworthrm,
  2026-11-06; Dallan, 2026-11-06). A pair member, row or no row, is allowed by tie
  (a) or (b) only when the record would not tie a partner as well: the link is
  judged as the partner's, by ties (a) and (b), with the
  partner's siblings read among the partner's relatives, since a parent's
  children are the child's siblings and a tie through them ties both
  (chesworthrm, 2026-10-29). The person's assertions on the source that name a
  second person go to the partner with the link, since one naming the person
  (a "child of" naming the father) names the persona judged, and so do the
  person's own entries of the parties the link speaks for: the father's own name
  beside his daughter's "child of" him is that persona, and left behind it would
  tie the partner through the person (a daughter's marriage read as her
  brother's). A tie that ties the
  partner too is voided: the verdict's `blockedBy` carries `pair`, and the
  reason names the partner and the relatives the record ties them through. A tie through a relative only one
  of them has, such as the son's own wife or children, still counts. A person
  with no row, or a link no row caps, is also allowed when `pairJudgement` finds
  that the record still fits them and rules every partner out. A pair tie is
  recorded on the verdict as `{ kind: "pair", partner, relation, test }`. On a row
  holder's link it vouches for nothing (grounding), since, like the exemption, it
  says only who the persona is not.
- **What the record says** (`pairRecordFacts`). The persona is the linked
  assertion's own party, read as the cap reads parties (`recordPartyKeyer`): a
  party re-extracted without persona ids is the same party, and negative
  evidence (`absent`) is no party's role. A two-party assertion speaks for two
  people, so for one the persona is the one the person's one-party links on the
  record name most, and with no such link there is no persona and no test
  applies. Read from the record: the persona's role, whether it holds an
  `office` there, its
  birth year (a stated birth or christening, else the record's year less a
  stated age), its death or burial year, and the record's own year (its latest
  event or office, else its latest birth, else the source's `when_created`). An
  undated assertion's year is read from its value's words ("born circa 1850,
  Niles"), never from a house number before a street name ("1912 Oak Street"). An
  office dates the record as an event does: a town record whose only dated fact
  was an office took the first year of its source's `when_created`, which can read
  "entries dated 1771, 1783, 1794, and 1799". Also read, for the age
  exemption (§5) only: `dated`, the year of the record's latest dated event or
  office, any party, never a birth, christening or baptism (a household lists its
  members'), never `when_created` and never a year from a value.
- **Dates from elsewhere only** (`independentLife`). A person's birth
  (birth, christening, baptism) and death (death, burial) years come from the
  facts that do not come from the linked record. A fact counts when the starting
  tree carries one of its type and year on the same person, whatever either
  cites; else when its own `assertion_id` is another record's, read first so a
  research source spanning several record ids cannot pass the judged record's
  date off as another's; else, with no assertion of its own, when a ref reaches a
  research source citing another record, or is the FamilySearch tree's own
  source, which no research source registers. Since project creation cites that
  source on every starting-tree fact, the starting-tree arm is what keeps a new
  project's dates: without it the e2e replay's ties fall from 221 to 136 of 224.
  On a question that audits the tree (`audits_tree`) the arm stays: these years
  only rule people out, and a year a person's tree took from the judged record
  agrees with it, so it rules no one out and ties nothing; dropping it would only
  loosen the record's fit to the linked person. The audit narrowing sits in §5's
  circular-corroboration audit arm, where agreement is counted.
- **The five tests**, each ruling a partner out of being the record's persona:
  - **age**: the record's birth year is more than 10 years from the partner's;
  - **lifespan**: the record's year is more than a year before the partner's
    birth; or, in a role where the person is alive (not a `*_of_*`, `father`,
    `mother` or `grand*` role, a household head always alive), after the
    partner's death by more than a year; or the record's death year is more than
    a year from the partner's. A persona the record shows dead, by their own
    death, burial, cremation, death registration, probate or obituary, is not
    required alive at its year: a will proved after the testator's death, or a
    death registered late, rules out no one by that. The card said a death year that differs; one year
    of tolerance, because a death or burial can fall across a year boundary
    (chesworthrm, 2026-10-29). The card said before the birth; the same one year
    on the birth side, on the lifespan test only, the age test keeping its 10,
    because a son's own birth registration of December 1858 must still fit a
    tree birth year of 1859 (chesworthrm, 2026-10-29);
  - **adult role**: an adult role (groom, bride, head, spouse, parent, witness,
    godparent, informant, grantor, grantee, testator, executor, sponsor and
    their variants), or an office the persona holds on the record, which only an
    adult holds (chesworthrm, 2026-11-06; confirmed by Dallan the same day), and
    the partner under 15 at the record's year;
  - **same record**: the partner is linked to another persona of this record;
  - **family limit**: a parent is born at least 15 years before each child, so
    the partner's parents and children bound their birth year; the record's
    birth year more than 10 outside those bounds, its year before the earliest,
    or an adult role or office under 15 from the earliest rules them out.
  The record must still fit the person by the same tests, the family limit
  included.
- **The refusal** names the partner (`'<Q>', '<P>''s <relation> of the same
  given name'`) and what each test lacked. The ways out, in this order: write the
  link `speculative` naming the namesake; or link what tells them apart (a
  record that dates either of them, another party of this source linked to a
  spouse, parent or child of the person, counted only while no party of the
  source is linked to a spouse, parent, child or sibling of the namesake, or an
  earlier record with the same street address or occupation that is itself
  tied); and, when the two are siblings born the same year, if they are one
  person entered twice, hand the merge to tree-edit (chesworthrm, 2026-10-29).
- **Measured** (2026-10-29, `dev/measure-namesake-cap.ts` §8 over the 226
  committed e2e final states, no row planted): ties (a) and (b) refuse 232 links
  on pair members and the five tests tie 223; of the 9 left, 3 are one woman
  entered twice (elsa-heikkinen-birth: Elsa Brita and Elsa Riitta, the same
  parents, both born May 1832) and 6 are wrong links already in the runs, a
  parent's entry linked to the child as well, which the role check refuses. Of
  the 1,892 links the ties allow, 89 are held at `speculative`, the record
  tying a partner as well and no test telling the two apart (51 of the 1,143
  one-party links, 38 of the 749 two-party). Carrying the speaker's own entry
  with a statement naming the person released 71 two-party statements, a
  mother's "child of" from her children, a bride's "child of" her father, held
  only through that entry. Reading parties as the cap does released one more:
  the "child of Elizabeth Young" on her daughter Martha's 1839 christening,
  linked to the mother, whose maiden-name-absent assertion had made her party
  read as `absent`, so no test ran; as the `mother`, the adult role rules out
  her daughter Elizabeth, born 1832 (young-marriage-1828). Of the 75 one-party parent entries a partner's ties held
  before the roles were read, 64 now stand; of the 11 still held, 7 are the
  wrong links. Moved to the other partner with the person's other links from
  their source, 5 of the 262 links the ties refuse pass: 2 relationship
  assertions, which name both people, and 3 of those wrong links, moved onto
  their namesake. Counting every tie, as the card first read, 22 of 254 passed,
  20 of them a son's entries on a record listing his brothers, moved to his
  father. The copy gate refuses 5 of 255 explicit copies onto a pair member,
  each a right copy the record cannot tell from the namesake's: one onto one of
  the two Elsas, three onto one of two brothers of the same name whose shared
  parents the record names (joao-sousa-death, and twice mary-mcandrew-son,
  whose John V and John L may be one man entered twice), and one a father's
  entry tied to his son through the deceased daughter, to whom the run also
  linked her husband's name, a wrong link holding a right one. Seeing pairs
  alone, every tie counting, it refuses only the Elsa copy.

### 5.10 A caller's timeline event `standard_place` is judged

On a `timelines` append or update reached as an MCP caller
(`researchAppendFromCaller`), each event's supplied `standard_place` is judged as
`tree_edit` judges a fact's (tree-edit-tool-spec §4.1.1). It is kept when the
event has a `place` that is not a non-place phrase and the value fits that
place's text (`fitsText`): it names no other country than it, FamilySearch's
place search finds a place of that full name, that place lies in no other US
state, Puerto Rico, Canadian province or country than the text names, and some
part of the place text names it (or the value is the one-word list's entry for
the text). It is kept in FamilySearch's spelling, with no warning and its
distances unchanged; a failed lookup keeps it as written. Otherwise the
engine's answer replaces it, or it becomes `null`, with a warning naming the
event (`events[<k>]: standard_place '<supplied>' … was replaced by …` or `… was
not kept …`); an answer that is the value itself replaces nothing. The answer
is the `standard_place` the record of each of the event's `assertion_ids` gives
that assertion's own fact for the event's place text (§3.6, Lever B step 1's
copy, from the sidecar the assertion's log entry names), else
`resolveStandardPlace(place)` when it fits the place text as a lookup must
(tree-edit-tool-spec §4.1.1); none when those records give two or more, for a
non-place phrase, or for an answer naming another country. When the value is replaced by another place, or
by none, `distance_from_previous_km` becomes `null` on that event and the next,
since both were measured from the old value; a replacement FamilySearch finds to
be the same place (`samePlace`: one place id, as `place_distance` reads each name)
keeps them. `timeline_build` writes through `researchAppend` directly, from the
project's own standard places, and is not judged.

### 5.11 The last open question resolving removes unanchored minted persons

A call that takes the project from at least one open question (any status but
`resolved`, in the pre-call snapshot) to none removes, in the same write, every
tree person no relationship edge connects, directly or through other persons, to
an **anchor**. Anchors are the persons the project did not mint:

- a FamilySearch-shaped id or a person in `starting-tree.gedcomx.json`
  (`pidOrStartingPerson`);
- a person carrying an attachment link (`isAttachmentLink`);
- a `project.subject_person_ids` entry;
- a person `timelines`, `proof_summaries` claims, `namesakes` or
  `warning_justifications` name;
- a person whose `person_evidence` links are the last proof-gate links
  (`countsForProofGate`) behind a proof summary above `not_proved`. Without it,
  `unlinkedProofInvariants` would refuse every later write to that summary, and
  person-evidence could not relink a person that no longer exists.

With the removed persons go every relationship touching one, and every
`person_evidence` and `rejected_links` entry naming one, so no reference
dangles: the 2026-09-30 "keep the rejection memory" rule does not outlive the
person it names. Sources, assertions and log entries stay. With no anchor among the tree
persons, nothing is removed: every person would read as minted. The tool result
carries one `validation.warnings` line naming each removed person by id and
name and counting the relationships and links, so the agent can tell the researcher. There is no
undo field; restoring a person means re-adding it from its record.

Code: `src/utils/unanchored-persons.ts`, called from `researchAppend` before
the namesake judgement and validation, so both read the documents the call
writes, and the removal is written with the call (`closesLastOpenQuestion`). A
fact-rewrite rollback (§4) does not drop it. Decided by the lead, 2026-11-04. Measured on the 31
e2e runs dated October 2026 (final tree and research, these anchor rules): 15
ended with every question resolved, and in 6 of them the rule removes 17
persons. The only `research.json` entries naming those persons are 91
`person_evidence` links.

### 5.11a A write that leaves a question open reopens a completed project

When a call leaves a question **it wrote** at a status other than `resolved`,
on a project whose status was `completed` before the call, the same write sets
`project.status` to `active`, stamps `project.updated`, and returns a warning
naming the question and its status.

**Why.** A researcher named two questions; only the first was written. The first
was concluded, proof-conclusion marked the project `completed` — correctly, as
every question then stood resolved — and the hosted completion halt ended the
turn. The second question was written afterwards, and nothing reopened the
project, so it was researched inside a completed one.

**Reopen only; no refusal** (review-ready, 2026-11-19). Refusing a `completed`
write while a question is open would not have caught this: the first question
was the only one when `completed` was written. It would also fire on 12 of 181 completed
end-to-end runs — measured 2026-11-19 by walking
`eval/runlogs/e2e/**/*.final-research.json` for `project.status == "completed"`
with any `questions[].status != "resolved"` (8 `open`, 7 `exhaustive_declared`;
the count moves as new runs are committed) — and the ADR on writer-tool
preconditions requires every one of those refusals to be read before such a
gate ships.

Four properties of the trigger, each load-bearing:

- **The outcome, not the op.** An `update` that sets a question's status back
  from `resolved` reopens, exactly as an `append` of an open question does.
  Testing the op leaves a question reopened by update sitting in a completed
  project.
- **Every status but `resolved`.** The predicate is derived from the
  `question_status` enum, so a status added later reopens by default.
  `exhaustive_declared` and `in_progress` reopen; only `resolved` does not.
- **Questions this call actually wrote.** The set comes from the applied ops
  with their no-ops excluded. A settled no-op write changes no file, and the
  warning channel reaches the result whether or not the document was written,
  so counting no-ops would report a reopen that never happened.
- **Only `completed`.** A `paused` project stays paused: the researcher chose
  that.
- **A caller's own `project.status` write stands, when it changes the field.**
  Suppression is keyed on a change, not on the field being present: a call that
  re-asserts the status the project already had asserts nothing, so it does not
  suppress the reopen. Keyed on presence, a batch appending an open question
  beside `{status: "completed"}` on an already-completed project reproduced the
  incident this rule exists to fix. A write of `active` or `paused` does change
  the field, so it stands and the engine leaves it.

**This is an engine write, not a caller write.** The ownership row for `project`
still names only init-project and proof-conclusion as callers, and the plugin
hook keys on `project.status` in the call's *input*, so it does not see this
write.

**What else reads `project.status`.** The hosted halt keys on the transition
*into* `completed`, so a reopened project that proof-conclusion completes again
halts again — intended. The beta web tier's session card reads the field from
the newest `research.json`, so after a reopen a card that read "done" reads
"stopped" or "needs you" — the intended direction, since calling an unfinished
project done is the failure that card guards against.

Two end-to-end **corpus** readers also key on it, and for them "intended
direction" does not apply — they classify committed runs after the fact, so the
number simply moves. `derive_stop_reason` reads the final `research.json`, so a
run that completed and was then reopened by a later question write is recorded
`natural_end` rather than `completed`. The nudge report tallies on
`project.status == "completed"`, so the same run moves from a completion to a
vetoed-yield run. Neither is wrong, but a metric drawn across the change date
mixes two populations.

### 5.12 A caller's `localities` collection counts are stamped from the catalog

On a `localities` append, and on an update whose `fields` sets `collections`,
reached as an MCP caller (`researchAppendFromCaller`), each collection's
`person_count` and `record_count` are set from FamilySearch's collection catalog
(`fetchAllCollections`, the catalog `collections_search` reads, counted as it
counts them: `collectionCountsById`). The write is never refused (decided at review-ready,
2026-11-09). The wiring is `stampLocalityCollectionCounts` in
`research-append.ts`, called from `prepareOps` after the `for_place` check (§5.8)
and skipped when an earlier check has refused the batch.

**Why.** research-plan plans from these counts without calling `collections_search`
when every collection in a covering locality carries a `person_count`, and decides
a name search vs an image browse on each collection's `availability`. In alpha feedback bundle
`feedback-2026-11-05T18-50-09-991Z.zip` one locality stored `person_count: 0` on all 13 of its collections, and the second plan
sent two indexed Illinois state censuses (1803969, 1803971; personCount 240,768 and
380,262) to full-text search as browse-only. The agent cannot know a better count
than the catalog, so a refusal would cost a turn and end in the same state.

- **Ids.** A number id is stored as a string on every path below. A collection with
  no id (absent, null, empty, or neither a string nor a number) cannot be checked: both counts become
  `null`, with the warning
  > `localities collections: a collection with no id cannot be checked; person_count and record_count set to null (unknown)`
- **Found.** The id is in the catalog: both counts become the catalog's, and
  `availability` becomes `collectionAvailability(personCount, imageCount)`:
  `browse-only` with no indexed person or fewer than one per thousand page images,
  else `name-searchable` (collections-search spec, "Why `availability`"). The label is
  set without a warning. A warning names each count that changed:
  > `localities collections '<id>': <count> <old> -> <new>[, <count> <old> -> <new>], set from FamilySearch's catalog`

  `<count>` is `person_count` or `record_count`; only a count that changed is named,
  `person_count` first. `<old>` is the JSON of the supplied value, or `absent`.
  An absent `record_count` is filled without being named: `collections_search`
  returns no record count, so locality-guide leaves it out and this stamp is
  where it comes from. A supplied `record_count` that differs is still named.
- **Not found.** Both counts and `availability` become `null`, which sends research-plan back to
  `collections_search`:
  > `localities collections '<id>' is not in FamilySearch's collection catalog; person_count and record_count set to null (unknown)`
- **The catalog cannot be read** (no FamilySearch session, a network failure, a
  non-200, or no answer within `CATALOG_READ_BUDGET_MS`, 20 seconds): every count and `availability` in each such op becomes `null`, with one warning per op. The
  underlying error, including the auth error's "Call the login tool", is not passed on:
  > `localities collections: FamilySearch's collection catalog could not be read, so every person_count and record_count in this entry was set to null (unknown)`
- **A spent FamilySearch request budget** (the process-wide limit or the per-user
  429 pause, `isFsBudgetExhausted`) is a refusal, not a failed read: it is rethrown,
  so the call fails with that error and nothing is written, as for an assertion's
  geocode.
- **The whole list.** After the stamp, a `localities` append gains every catalog
  collection for its place that it did not send (`fillLocalityCollections`), as
  `{ id, title, date_range, person_count, record_count, availability }`, after the rows it sent.
  The place's collections are the ones `collections_search` lists: titles holding
  the scope `standardPlaceToCollectionsQuery` derives from the entry's `place`,
  else from the first `jurisdictions[].name` whose scope matches a title. A scope
  with leading terms (`collectionScopeTerms`; `England`, `United Kingdom`, `Great
  Britain` for England, and the other places the collections_search spec lists) is
  a set: a title is in scope when it starts with one, and a title or place part
  that starts with one counts as the scope itself, so `England and Wales, Census,
  1901` names no other part. At most
  `LOCALITY_COLLECTIONS_FILL_MAX` (150) rows in all, core national rows below included;
  the largest place list in 18 surveyed places was 65. A scope that is the United
  States, Canada or Mexico itself (an entry whose place is the bare country) is skipped:
  its title list is the whole national list, and the country's rows come from the next
  step. One warning says what was added:
  > `localities collections: added the <n> other FamilySearch collections for "<scope>" from the catalog, after the <m> sent[; <k> that name another part of "<scope>" were left out]`

  **A title that names another part of the scope is not added**
  (`titleNamesElsewhere`): for a Madeira guide, 33 of Portugal's 39 collections
  name another district (`Portugal, Aveiro, Catholic Church Records, 1550-1957`).
  A title names the entry's own place when it holds, as a whole word, a part of
  the entry's `place`, `for_place` or a jurisdiction name below the scope (a type
  in brackets dropped). Otherwise it names somewhere else when, with the scope and
  the years taken out, its first comma-separated part holds no record-type word
  (`COLLECTION_TITLE_TYPE_WORD`) and more of the title follows. Over the 331 rows
  `collections_search` returned for 18 real places, 16 name the place, 165 name no
  part of the scope, and 150 name another part. The rule reads titles only, so a
  collection for one county whose title runs the place and the type together
  (`Pennsylvania, Philadelphia City Death Certificates`; for a Yorkshire entry,
  `England, Cumberland Parish Registers, 1538-1990`) counts as naming no part
  and is added, and a national one whose first part holds no record-type word
  (`England, Royal Naval Volunteer Reserve Ratings, Medal Roll, 1914-1920`) is
  left out. A collection the entry itself sent is always kept.

  Nothing is added, and nothing is said, on an update, when the catalog cannot be
  read, when no title holds the scope, or when the entry already holds them all.
  **Why:** locality-guide copied about a third of what `collections_search`
  returned (109 of 331 rows over 17 real places), and research-plan plans from this
  list without its own search, so a collection left out was hidden from the plan.
- **National collections.** After the whole list, a `localities` append whose country
  (its `place`, else its first `jurisdictions[].name` with one) is the United States,
  Canada or Mexico gains the catalog's **core** national collections it does not hold
  (`fillNationalCollections`), in the same row shape, under the same cap. Those
  countries' collections are scoped to the state or province, so the whole list never
  reaches a federal census.
  - **National** (`isNationalCollectionTitle`, `collection-scope.ts`): the title starts
    with the country followed by a comma or a space, and the next part names none of
    the country's states, provinces or territories. `United States, Census, 1900`,
    `United States Census (Mortality Schedule), 1850-1880`, `United States, Freedmen's
    Bureau Marriages, 1859-1873` and `Mexico, National Census, 1930` are national;
    `United States, Kentucky, Agricultural Schedules, 1850-1880`, `United States Virgin
    Islands, Census Records, 1841-1911`, `Canada, Ontario, Births, 1869-1912` and `New
    Mexico, Deaths, 1889-1945` are not.
  - **Core** (`isCoreNationalCollection`): the population and mortality censuses. A
    regional census (`Canada, Upper Canada, Census, 1842`) is core only for a locality
    whose place, `for_place` or a jurisdiction name names a province the region covers
    (`CENSUS_REGION_PROVINCES`: Lower Canada is Quebec, Upper Canada is Ontario, the
    Prairie and Northwest Provinces are Manitoba, Saskatchewan and Alberta); a region not
    listed is core nowhere. Those censuses reach no locality any other way: an Ontario
    locality's place fill matches `Canada, Ontario`, which `Upper Canada` is not. In
    the United States the Social Security Death Index, the NUMIDENT files, the World War I
    and World War II draft registrations and the city directories; in Canada and Mexico
    the country-wide baptism, marriage and death indexes. About 160 of the United
    States' 176 catalog collections are national, and most of them (military service
    and pensions about 65, immigration and naturalization about 20, Freedmen's Bureau
    and slavery about 17, Native American, land, occupational) answer a question only
    for a particular kind of person, so research-plan finds them with its own
    `collections_search` when the question calls for them (catalog, 2026-11-19).
  - Only a row whose `date_range` overlaps the entry's `time_period` is added: the
    window runs from its earliest to its latest four-digit year, and a `time_period`
    with no year cuts nothing. An undated row is kept, as `collections_search` keeps one.

  One warning says what was added:
  > `localities collections: added the <n> core national FamilySearch collections for "<country>"[ overlapping <start>-<end>] from the catalog`

  and, when the cap holds it back, `added <n> of the <m> core national …`. Nothing is
  added, and nothing is said, on an update, when the catalog cannot be read, or for a
  place in another country. `project_context` returns these rows once per country
  (`nationalCollections`, project-context spec). **Why:** research-plan ran its own
  `collections_search({ standardPlace: "United States" })` for the federal census, an
  instruction a cheaper model drops; in twelve planning runs on four real projects
  (2026-11-16) three made it, and Detroit's census items depended on it. The whole
  national list for a Pennsylvania locality of 1845-1908 was 110 rows and took
  `project_context` from 3,400 to 25,000 characters; the core list is 9.
- **When the catalog is read.** Once per call, in `researchAppendFromCaller`, before
  the project lock, and only when the call appends a `localities` entry or carries a
  `localities` collection. A cold
  read can run past 30 seconds (2 of 51 in the committed e2e run logs took 33 and 36,
  collections-search-tool-spec "Timeout") and Cowork's bridge aborts a call at 60, so
  the write waits at most 20 seconds; a read still running then goes on and fills
  the cache. `fetchAllCollections` caches a successful read for an hour per token
  (for the whole process when `GENEALOGY_SHARED_COLLECTIONS_CACHE` is `true`), so the
  read is usually warm after locality-guide's own `collections_search`, but not after
  a token refresh, or on a per-token hosted server where another patron's read has
  since taken the cache's one slot.
- **Whose session reads it.** The caller's: `server.ts` binds
  `collectionCatalogLoader(principal)` and passes it to `researchAppendFromCaller`,
  so `research-append.ts` imports no token code. That keeps every tool built on
  `researchAppend` out of the hosted reauth alarm's set of tools that reach the token,
  which they do not. `research_append` itself never passes on a sign-in instruction
  (a failed read is the warning above), so it stays out of that set too.
- **Who is stamped.** Only an MCP caller. The internal `researchAppend` callers are
  not. The unit eval harness passes a null catalog loader, so it never contacts
  FamilySearch and stores the counts as written (the `person_warnings`
  precedent).
- **Measured 2026-11-10** with a live session: the catalog held 3,638 collections
  (the read asks for 5,000, so an id is not missed by truncation), every `id` a string.

### 5.13 A link claims its whole record entry

A `person_evidence` row answers "is the person in role X of record Y the same as
tree person Z". Once it says yes, every fact that record states about that
person is about Z, so the tool writes the entry's remaining rows itself rather
than leaving the answer recorded against one fact.

**What an entry is.** The record (`arkToBareId`) plus the party key
`recordPartyKeyer` gives — the `record_persona_id` when the record named one,
else the `record_role`, read across the whole record. The same key the
contradiction gate uses, so the write rule and the gate cannot disagree about
what a party is.

**Three things are not part of an entry.** A two-party fact (a relationship, a
marriage, a couple event, or a fact about someone else filed on this persona):
its link does not say which of the two parties it is about, so it neither
triggers an expansion nor is produced by one. Negative evidence: `absent` is not
an entry, and this is applied when the key is computed, because
`recordPartyKeyer` returns the persona id for an absent-role assertion that
carries one — negative evidence filed against a persona would otherwise sit
inside that persona's party. And an attachment-shaped link
(`isAttachmentLink`), which the baseline step writes with no `same_person` call
behind it; expanding there would multiply an assumption rather than record a
judgement.

**What a derived row carries.** Its trigger's `person_id`, `confidence`,
`move_bridge` and `core_identifier_conflict`; `match_score: null`; and a
rationale naming the link it came from and the entry key, which is what makes
it distinguishable from a row a caller wrote (`isDerivedEntryLink`). The
`move_bridge` inheritance is load-bearing rather than tidiness:
`unexplainedMoveInvariants` reads the move off the record and the party — the
same ones a derived row sits on — and returns early only on a non-empty bridge,
so without it every derived row of a bridged entry is refused and the entry
quietly fails to expand.

**Gates.** Derived rows skip the `same_person` score gate: the attestation is
keyed on the assertion, and its persona arm fires only where the assertion
carries a non-null `record_persona_id`, so a derived row would owe a score that
cannot exist. They are exempt by op index, not by any shape a caller can send.
Every other gate still runs, and a derived row one refuses is **rolled back out
of the document and reported in `skippedDerivedLinks`**, never raised as an
error — the caller did not write that row and cannot act on a failure about it.
The two call-level post-checks (circular corroboration, the namesake cap) skip
derived rows outright, since each judges a (person, record-entry) pairing a
derived row shares with its trigger, so its finding would duplicate one the
caller already has. Those two read the **finished document**, which cannot say
who wrote a row, so the rationale prefix is the tool's alone: a caller op whose
`person_evidence` rationale starts with it is refused before anything is read,
on an update's `fields` as well as an append's `entry`. Without that boundary a
caller writes its own way past both gates — the skip is sound only while the
prefix means "the tool derived this".

**Correcting a wrong link.** The holder set is the pre-call document's live
links minus the ones this call retires — a `person_evidence` update setting
`superseded_by`, a `rejected_links` append naming the pairing, **and** an
assertion this call re-links to a different person, together with the rows that
assertion derived. The first two are the routes the refusal advises, so
following that advice works in the one call it is given in.

**Step 6 of `person-evidence` is two calls, and both of them work.** Correcting
a link the agent itself got wrong goes: append the replacement to get its `pe_`
id, then update the old entry's `superseded_by` with it. The first call is a
bare append, so the link being corrected is still live and still holds the
entry — which is why an assertion re-linked elsewhere in the same call is struck
from the holder set, along with the rows it derived. Without that, the entry
rule refused the one route that fixes a wrong link, and neither way out the
refusal offered was open to an agent: a rejection needs `researcher_words` that
only the researcher can give (lead, 2026-10-20), and a supersede needs the
replacement link that very call is trying to make.

**A supersede onto a different person moves the rows the link derived.**
Retiring only the entry named in the update would leave every row it produced on
the old person — the same "one entry, one person" break the rule exists to stop,
arrived at from the other side. So when an update's `superseded_by` names a link
for a *different* `person_id`, each derived row of the retired trigger is retired
too and pointed at the replacement's row for its own assertion, which the first
call's expansion has already written. A supersede onto the **same** person is a
correction of that link, not a move, and leaves the derived rows alone. No link
is fabricated: `superseded_by` may only name a link for the same assertion, so a
derived row with no replacement row to name is left live and named in a warning.

**Re-pointing `person_id` on a link that derived rows is refused.** The entry
rule governs appends, so an update that moves `person_id` walked around it,
carrying the one fact across and stranding the derived rows. It is refused with
the step-6 route named, since that route moves them. A re-point of a link that
derived nothing is untouched — refusing every re-point would block legitimate
correction.

**A rejection retires what the rejected link derived.** The rule above is what
makes this necessary: if a link claims the whole entry, then ruling that link out
rules out the rows it produced. So a `rejected_links` append retires, on the same
person, the link on every assertion of the rejected assertion's record party
(`assertionsCoveredBy`) **and** every derived row whose rationale names any of
them as the trigger — matched on the rationale's
`<prefix><assertion_id>:` form, whose trailing colon keeps `a_001` from matching
`a_0011`. Each retired row's fact leaves the person's tree too, unless another
source also cites it, the same as the rejected link's own fact. The same set is
excluded from the holder count, so the one-call
correction works on an entry that has already expanded. Without this, rejecting
the original link leaves the derived facts on a person the researcher has just
said they do not belong to, and the one-call correction the refusal advertises is
itself refused, because the derived rows still hold the entry. Rejecting a
*derived* pairing retires only that row: it rules out one fact, not the
identification.

**Scope.** The rule runs at write time, so a project written before it stays
partly linked; nothing backfills. It reaches an entry only where one one-party
fact is already linked. An entry reached solely through two-party links is not
expanded, by the reasoning above — a rare shape: across the committed e2e final
states, 11 (entry, person) pairs in 6 runs, holding 41 one-party facts. A
two-party link usually sits on an entry whose own person already holds it
through a one-party link of their own, and there nothing is unreached: the
facts belong to that person and are already linked to them.

### 5.14 A localities guide is saved one section per call

`guide_markdown` on a `localities` entry is built by this tool. The caller appends
the entry without it, then sends the guide one section per call with `guideSection`
on an update of that entry. A write that sets `guide_markdown` itself is refused.
The guide is three prose sections (Jurisdiction overview, Boundary changes, Research
tips); what the place's records are, where they are held and what was lost are the
entry's `record_types`, `repositories` and `losses` rows, sent with the append, and the
Catalog hits are its `catalog` rows, written from the survey.
The wiring is `expandGuideSections` and `localityGuideWholeRefusals` in
`research-append.ts`; the placing is `mergeGuideSection` in
`src/utils/locality-guide-sections.ts`.

**Why.** Every tool call is JSON the model writes, and a guide sent whole is 12,000
to 18,000 characters of prose inside one JSON string. One unescaped character loses
the call: Claude Code refuses it before this tool sees it, and the agent writes the
whole entry again, 70 to 150 seconds each time. In the locality-guide unit suite,
2 of 29 calls that carried a guide failed that way on Sonnet 4.6 at high effort and 17 of 29 on
Sonnet 5 at low (run logs `v7_2026-11-06_11-18-01` and `v8_2026-11-11_13-24-50`).
A section is 577 bytes at the median over the 428 guides saved in
committed files, so a failed call costs one section and the rest of the guide stays
saved.

- **The call.** `{ section: "localities", op: "update", entryId: "loc_NNN",
  guideSection: "<markdown>" }`, top-level or as a batch op. `guideSection` is one
  or more blocks, each beginning with its own `## ` or `### ` heading line. `fields`
  may sit beside it and change other fields in the same call.
- **Placing a block.** A block replaces the stored block with the same heading
  (compared without case, at the same level and, for a `### `, under the same `## `).
  A new `## ` block goes in the order of `LOCALITY_GUIDE_OUTLINE`, the template's
  headings; one the outline does not name goes after those it does. A `### ` block
  goes under the `## ` heading sent above it in the same call, and a `### ` block with
  none above it is refused, naming the three sections. A sent heading matches an
  outline title when it begins with it, ignoring case. A `## ` block sent again
  replaces that section's heading and the text before its first `### `; the `### `
  blocks under it stay.
- **The title line.** The guide's `# Locality Guide: <for_place or place> (<time_period>)`
  line is written by the tool, unless the stored guide already has text before its
  first heading or the call sends a `# ` line above its first block.
- **The limit.** One call carries at most `GUIDE_SECTION_MAX_CHARS` (9,000)
  characters of guide: a `guideSection` over it is refused, and so is every
  `guideSection` op of a batch whose sections together pass it. On Sonnet 5 at low
  effort, all 68 calls of 4,000 to 9,000 characters arrived as valid JSON, and 8 of
  the 15 whole-guide calls of 9,000 to 12,000 did not.
- **Several at once.** Calls for one entry may arrive together; each is placed under
  the project lock on the guide the one before it left. In a batch, each op is placed
  on the guide the earlier op left.
- **What is still missing.** Every successful `localities` write returns
  `guide: [{ entryId, missing, next? }]`, one row per entry written. `missing` lists
  each of `LOCALITY_GUIDE_HEADINGS` the entry's guide lacks, as `## <title>`, matched by
  `missingGuideHeadings`, then each `locality_record_type` value the entry has no
  `record_types` row for, as `record_types: <type>` (`missingRecordTypes`); `next` says
  how to send them, and once
  `missing` is empty says the guide is complete: return now, naming any other place
  the delegation listed rather than surveying it (Haiku 5.5 went on to survey every
  county a delegation listed). No write is refused for a missing heading.
- **The survey's fields.** A `localities` append must carry `surveyRef`, the
  `staged.resultsRef` of a `locality_survey` call with a `projectPath`; the tool reads that
  staged answer and writes `pages_read` from its `pagesRead`, `volume_summary` from its
  `volumeSummary` (left out when that is null), and `catalog` from its `catalog.levels[]`
  (`catalogRowsFromSurvey`: a level that failed is skipped; one row per hit, the first of
  any id; `{ id or null, title, place: the level searched, repository_calls, film_count:
  filmNotesTotal else the number of filmNotes, null when the hit's detail was not read }`;
  left out when no level returned a hit). An update may carry `surveyRef` to refresh all three.
  **Collections the wiki links.** The append's survey also names the FamilySearch collections its
  wiki pages link (`wikiLinkedCollectionIds`: every `familysearch.org/search/collection/<id>` in the
  full text of the staged pages; an online-records page lists a state's or country's collections
  this way, 33 for England and 48 for New York, and the survey shows the agent only a share of it).
  The §5.12 whole-list fill adds each one FamilySearch's catalog holds, with its catalog title and
  counts, beside the catalog's own collections for the place; one whose title begins with the scope
  and names another part of it (`New York, Yonkers, …` for Saratoga County) is left out, and an id
  the catalog lacks is never added.
  **A registration year is checked against the page it cites.** Each `registration_start` row in a
  write carrying `surveyRef` whose `source_url` names a page the survey read (a place page or a
  topic page, compared by wiki title, case and encoding aside) must give a `year` that page's text
  contains as a whole number (`registrationYearsOffPage`). A row citing a page the survey did not
  read is not checked: its text is not staged, and `research_append` reads no network. In the four
  real-place single-ask runs on Haiku 5.5 at low (2026-11-22), every saved year (Michigan 1867,
  1893, 1897; Nova Scotia 1763, 1864; Portugal 1878) cited the survey's own vital-records or
  civil-registration page and appears on it.
  Refused: a registration year off its cited survey page; an append with no `surveyRef`; `pages_read`, `volume_summary` or `catalog` in an append's `entry`
  or an update's `fields`; a `surveyRef` that is not a string, does not exist, or is not a
  survey answer; a `surveyRef` on another section. The wiring is `expandSurveyRefs`. A survey
  cannot be skipped and its counts cannot be copied wrong: 10 of 90 unit saving runs had
  copied `volume_summary` wrong.
- **The record-type rows.** An update's `fields.record_types` is merged into the stored
  list before validation (`expandRecordTypeRows`): its rows of a type replace every stored
  row of that type, rows of other types are kept, and the list is ordered by the enum. In a
  batch, each op merges onto the list the op before left. So an update carrying only the
  rows `missing` named keeps the others. An append's `record_types` is stored as sent.
  After the ops apply and before validation, every localities entry's rows get their
  `collection_ids` from the entry's own `collections` (`fillRecordTypeRows`,
  `utils/locality-record-types.ts`): a collection goes to the first type its title names
  (`recordTypeOfTitle`, an ordered word list; a title naming none goes to no row), and the first
  row of a type gets those ids when it sent none. A row with no `access` gets `unknown`. Nothing
  else is filled: one type spans several events and centuries, so a years span or an online access
  word computed across its collections misstates the years a reader asks about (death
  certificates from 1906 would make an 1897 birth read as indexed). A reader takes each listed
  collection's own `date_range` and `person_count`. A field the agent sent is never changed; the
  agent sends `access` only for `microfilm`, `physical` or `lost`.
  A row's `level` is read into the closed list the way `registration_start`'s is (below),
  except that a row is never split and gains no key (`normalizeRowLevels`): the narrowest
  level the text names, in enum order, becomes `level`; text naming none sets `level: null`;
  text that said more than one level word is appended to `summary` as `(held at: <text>)`.
- **Refusals**, one per op, `ops[i]:`-prefixed in a batch, nothing written:
  - `guide_markdown` set to anything but `null` in an append's `entry` or an update's
    `fields`: `guide_markdown is not written directly: this tool builds it. Append this
    entry without it, then send|Leave it out of \`fields\`, and send the guide one
    section per call: …`
  - `guideSection` over the limit, naming the size and the limit.
  - `guideSection` with no `## ` or `### ` heading line, or with text other than one
    `# ` line above its first heading.
  - `guideSection` that is not a string; on an append; on another section; with an
    `entryId` that names no stored locality; or beside a `guide_markdown` in `fields`.
- **What it does not check.** An absent `guide_markdown`, or `null`. Entries already in
  `research.json`: a guide saved whole before this rule stays as it is, and a section
  sent to it is placed into it.
- **The heading matcher.** `missingGuideHeadings` is the eval validator's `_heading()`
  (`eval/harness/validators/test_locality_guide.py`): a line that starts with exactly
  the heading's `#`s (two or three), then spaces or tabs, then the title, in any case,
  with anything after it.
  The JS form is `(?<![^\n])##[ \t]+<title>` with the flags `iu`, because JS's `m`
  also starts a line after a lone `\r`, U+2028 or U+2029, and JS's `i` without `u`
  does not match `ſ` for `s`. The parity table in `research-append.test.ts` and its
  twin in `eval/harness/tests/unit/test_locality_guide_validators.py` run the same
  shapes through both.
- **Not covered.** A guide returned with no project is never written. The
  collection-catalog read for §5.12 happens before the lock and still runs for a call
  this rule refuses, which warms the cache for the corrected call.
- **Keeping the template in step.** `tests/packaging/locality-guide-headings.test.ts`
  fails when the template block in `packages/engine/plugin/agents/locality-guide.md`
  drops one of `LOCALITY_GUIDE_HEADINGS`, when its `## ` and `### ` headings differ
  from `LOCALITY_GUIDE_OUTLINE` in title or order, or when the eval validator's title
  tuple differs from `LOCALITY_GUIDE_HEADINGS`.
  `tests/packaging/locality-record-type-vocabulary.test.ts` fails when
  `locality_record_type` parts from `record_type_recommended`'s examples.

**A locality's registration levels.** `registration_start[].level` is a closed list,
and the agent writes it with a note in brackets (`national (GRO)`), as two levels
joined (`county/town`) or in a `-wide` form (`statewide`). Each was a refused append
of a 6,000-character entry: 24 of the 90 saving runs of the unit suite, and three of
four one-turn runs on real places. So before validation, on an append's `entry` and
an update's `fields` (`normalizeRegistrationStart`, `utils/registration-level.ts`):

- The levels a value names are the list words in its text outside brackets;
  `statewide` reads as `state`, `nationwide` as `national`, `provincial` as
  `province` and `municipal` as `municipality`.
- A value naming one or more becomes one row per level, each a copy of the row.
- The value as written is kept in the row's `note` when it said more than the
  levels, unless the row already has a note.
- A value naming none is left as sent and refused by the validator with the list.
  A list word inside the brackets names nothing: `non-Catholic civil registry
  (parallel to parish)` is refused, not saved as `parish`.

**Decision: the tool takes sections, the agent body does not ask for care** (lead,
2026-11-15). How much text one call carries can be decided at the writer, so ADR-0011
puts it there. Rejected: a body line telling the agent to escape quotes, which a
cheaper model follows less often; and a repair step in the engine, which never sees a
call Claude Code refused.

### 5.15 The claim rules (warn mode until Stage 1c)

Rules 1, 2 and 4-12 of `docs/plan/conclusion-tree.md` § "Stage 1b". Each is decided from the
documents alone, lives in `src/validation/claim-rules.ts`, and reads which tree object a claim is about through
`src/utils/claim-join.ts` (Decision 31's one join). Each is staged in `src/validation/rule-modes.ts` at `"warn"`: a
finding comes back as a warning prefixed `Will be refused: proof_summaries <id>: `, and nothing is refused until a
rule's line there flips to `"refuse"` (Stage 1c), when the same finding refuses the whole batch.

**When they run.** Once per call, after every op has applied and the batch's other refusals have run, before
anything is written: for each summary an op appended or whose `tier`, `claims` or `supporting_assertion_ids` it set
(a narrative-only edit of a legacy summary never runs them), and, for rule 11, each question an op set
`status: "resolved"` or `resolved: true`. They read the final in-batch summaries (so a later op that adds a Couple
claim or revises a disproved one is seen), the pre-call assertions and links (a batch may not supply a link and
spend it in the same call, as every proof gate reads), and the pre-call tree.

| Rule id | Fires when |
|---|---|
| `claims-rival-verdicts` (1) | an affirmed biological ParentChild claim at `probable`+ while a same-gender untyped or Biological rival parent of that child in the tree has no claim, at any tier or polarity. Only Male and Female form a slot |
| `claims-one-per-slot` (2) | two affirmed claims at `probable`+ fill one biological parent slot, or one person's Birth, Christening, Death or Burial with values neither of whose unfudged day ranges contains the other's ("Abt" reads as the bare date; "Bef" and "Aft" are open-ended; couple events exempt) |
| `claims-no-empty-escape` (4) | a summary at `possible`+ or `disproved` with no tree-object claim, while a child a cited child-role assertion links (the role's part before "of" names a child; not an in-law, step-, grand- or god-relation) has two or more same-gender untyped/Biological parents |
| `claims-present` (5) | a summary at `possible`+ or `disproved` with no claims (a `not_proved` decline may carry none) |
| `claims-cite` (6) | a claim at `possible`+, a denial or a `disproved` claim cites no assertion (an `absence` or `completeness` finding may cite `log_entry_ids` instead) |
| `claims-grounding` (7) | an affirmed tree-object claim at `probable`+ names a person no cited assertion links (live, `confident`/`probable`), or a fact's cited value assertions come from no record persona tied to its subject (each spouse, for a couple fact); a denial at `probable` needs only its anchor linked. A link from a persona a live denied identity claim covers does not count |
| `claims-absence` (8) | an affirmed tree-object claim at `probable`+ whose cited assertions are all absence evidence |
| `claims-polarity` (9) | an object both affirmed and denied, or affirmed and covered by a `disproved` claim, across all summaries; or one record persona affirmed at `probable`+ as two persons |
| `claims-couple-first` (10) | an affirmed Marriage or Divorce claim at `probable`+ with no affirmed Couple claim on the pair at the same tier or better |
| `claims-capped-open` (11) | a question set resolved while its summary holds an affirmed tree-object claim that grounding holds at `possible`, other than a rival set aside beside a winner |
| `claims-proved-identity` (12) | a `proved` claim names a person not linked at `confident` from a cited assertion, nor covered by a `proved` identity claim whose persona it cites |

Two ParentChild claims are one object for rule 9 only when their subtypes agree, untyped and Biological agreeing, so
"affirm Step, deny the (biological) father" does not collide; for coverage of a tree edge the subtype is ignored (Decision 32). Rule 7 over the
claims study's 45 hand-labelled proofs holds at `possible` 8 of 89 relationships, 0 of 25 facts and 1 of 11 couple
facts (`tests/tools/research-append-claim-grounding.test.ts`, vectors built by
`dev/build-claim-grounding-vectors.ts`).

### 5.16 `primary` follows its claim

After the ops apply, `research_append` clears `primary` on each tree fact, person or Couple, that a live affirmed
claim at `probable` or better covered before the call (the fact as it stood then, by Decision 31's join) and none
covers after it, whether the claim was lowered, denied, disproved or removed (Decision 34 of
`docs/plan/conclusion-tree.md`). A `primary` no claim covered before the call (legacy or imported) is untouched
(Decision 24). The response names each cleared fact in `validation.warnings` as `personId <id>, factId <id>:` (or
`relationshipId <id>, factId <id>:`). The clear rides the assertion rewrite's tree write and rollback: when the
rewrite is rolled back, the clear is re-run on the restored facts, so a claim the call lowered still clears its fact
and a fact only the rolled-back rewrite had moved keeps its flag. It is the second route by which `research_append`
writes tree `persons`, and its only route to tree `relationships` (`ownership.json`).

## 6. Decisions recorded

- **One tool with `section` + `op`, not per-section tools.** Same rationale as
  `tree_edit` and the repo's "generic tools with parameters, not one per endpoint"
  rule: all sections share the read → apply → enforce → validate → write pipeline;
  only the id prefix, field shape, and invariant set differ, and those are data
  (a per-section table), not separate code paths. *Rejected:* `append_assertion`,
  `append_conflict`, … (10+ near-identical tools).
- **`append` + `update`, no `delete`.** The schema forbids deletion outside `log`'s
  append-only model; retiring an entry (a `superseded` plan status, or a
  `superseded_by` pointer) is the only "removal." Encoding that as
  "there is no delete op" makes the rule unbreakable.
- **Name kept as `research_append`** despite also doing `update`, to match the
  established reference in the project memory and [`research-log-editor-spec.md` §"10. Non-goals"](research-log-editor-spec.md#10-non-goals).
  The `op` discriminator carries the append-vs-update distinction; rename to
  `research_write` is a cosmetic option for the implementor.
- **Field shapes are referenced, not re-specified.** `research-schema-spec.md` §5 is
  the source of truth for each section's required fields, enums, and id prefix
  (and `validator.ts` is its executable form). This spec defines the tool's
  *mechanical contract* and the *invariants*, not a second copy of the field tables —
  the same "trust the existing source of truth" stance the merge spec takes toward
  the shipped core.

---

## 7. Scope & phasing

**In scope:** the mutable `research.json` sections listed in §3 (the
[`research-schema-spec.md` §"4. Ownership Table"](research-schema-spec.md#4-ownership-table) minus `log`).

**Suggested phase 1** (highest frequency, unblocks the most skill rewrites):
`sources`, `assertions`, `person_evidence` (the `record-extraction` /
`person-evidence` write paths — the multi-entry
re-serialize hazard). **Phase 2:** `questions`, `plans`/`plan_items`, `conflicts`,
`hypotheses` (the status-transition + invariant sections). **Phase 3 / deferred:**
`timelines` (its *build* — supersede-filter + chronological sort + gap/impossibility
analysis — is a richer "timeline-build" operation the audit flagged separately; the
plain entry write fits here, the computed build may warrant its own tool),
`proof_summaries`, `evaluations`, and `project`/`researcher_profile` skeleton
(written once by `init-project`).

**Out of scope:** `log[]` + sidecars (shipped: `research_log_append`);
`tree.gedcomx.json` **as a section this tool writes** — persons, relationships
and facts are authored by the merge tools, `tree_edit` and `materialize_facts`
(`tree-edit-tool-spec.md`). The two exceptions are both derived from a
`research.json` write rather than authored here: the §3.4 `S` entry for a source,
and the §3.1 rewrite of a fact already carrying the corrected assertion's
`assertion_id`. Neither adds a person, a fact, a name or a ref.

---

## 8. Errors / edge cases

| Condition | Behavior |
|-----------|----------|
| `projectPath` missing/invalid `research.json` or `tree.gedcomx.json` | input error; write nothing |
| `op: append` with an `entry` that carries an `id` | input error (the tool assigns ids) |
| `op: update` with an `entryId` not found in `section` (or wrong prefix) | staleness error; write nothing |
| `op: update` with an `entryId` that is not a string | ``` update `entryId` must be a string such as '<prefix>001', got <type> <the value, cut> ```; write nothing. Refused where it is first read, so it is an ordinary refusal and never a crash |
| `op: update` `fields` attempting to change `id` | input error |
| `section: plan_items` without a resolvable `planId` | input error |
| A batch with more than one failing op (§3.3) | every failing op is reported, `ops[<i>]: …` in op order, with lines that differ only in the op collapsed into one naming the ops and the text capped; the document checks run on the ops that applied; when an op follows the first failure, or the document check blames an op that held, the line that says to fix the earliest failure first leads the errors; write nothing, and `research.json` is byte-identical. **Exception: `edits` refusals (§3.9).** They are returned before the rest of the batch is checked, so a batch with a refused edit and another failing op takes two round trips. Every op whose edits were refused is reported. In a batch of more than one op, the errors open with ``` Fix the earliest failure first (ops[<i>]) and send the batch again. Only the batch's `edits` were checked, not its other ops, so the corrected batch may still be refused for something else. ``` |
| `ops` is a string that does not parse as JSON (§3.3) | ``` `ops` must be a non-empty array, but it arrived as a string that does not parse as JSON: <the engine's parse message> ```, with ` (offset N)` added where that message holds no position and the end of the string is the offset; write nothing |
| `edits` on an op that is not an update of `proof_summaries` (§3.9) | op-indexed hard error ``` `edits` applies only to an update of `proof_summaries`; elsewhere, pass the new value in `fields`. ```; write nothing |
| `edits` that is not an array (§3.9) | op-indexed hard error ``` `edits` must be an array of { field, old, new }. ```; write nothing |
| `fields` beside `edits` that is not an object (§3.9) | op-indexed hard error ``` `fields` beside `edits` must be an object of the other fields to change. ```; write nothing |
| `edits` with a missing `entryId`, or one naming no proof summary that exists before the call (§3.9). An edit cannot target a summary appended earlier in the same batch | op-indexed hard error ``` `edits` needs `entryId` naming an existing proof summary; '<entryId>' is not one. ```, with `(none)` for a missing one; write nothing |
| An edit whose `field` is not `narrative_markdown` or `exhaustive_search_summary`, or that is not an object (§3.9) | op-indexed hard error ``` edits[<j>]: `field` must be "narrative_markdown" or "exhaustive_search_summary". ```; write nothing |
| An edit with an empty or non-string `old`, or a non-string `new` (§3.9) | op-indexed hard error ``` edits[<j>]: `old` must be a non-empty string and `new` a string. ```; write nothing |
| An edit whose `new` equals its `old` (§3.9) | op-indexed hard error ``` edits[<j>]: `new` is the same as `old`; an edit must change the text. ```; write nothing |
| An edit to a field the same op also sets in `fields` (§3.9) | op-indexed hard error ``` edits[<j>]: `<field>` is also set in `fields`; pass it one way, not both. ```; write nothing |
| An edit to a field the summary holds no text for (§3.9) | op-indexed hard error ``` edits[<j>]: <entryId> has no `<field>` text to edit. ```; write nothing |
| An edit whose `old` occurs other than once in the field's text (§3.9) | op-indexed hard error ``` edits[<j>]: `old` occurs <N> times in <entryId>'s `<field>`; it must occur exactly once. ``` followed by `Copy it character for character from the field's current text.` when N is 0, or `Include more of the surrounding text so it matches one place.` when N is more than one; write nothing |
| A `proof_summaries` `claims[]` entry that names no object or two (of `relationship`, `fact`, `identity`, `name`, `finding`), a relationship of a type other than `ParentChild` or `Couple` or with the other type's ends, a cited assertion or finding log entry that does not exist, a `denied` claim at a tier other than `probable` or `possible`, or a `polarity` on a `disproved` claim | document-level error naming the claim. A claim with no object is told the five kinds; one whose label names a parent relationship is told to add `relationship: { type: "ParentChild", … }` and not to drop it. A claim object that is not an object, `""`, `false` and `0` included, is refused as `must be an object — got <type>`; write nothing |
| A `proof_summaries` scalar `tier` at `possible` or better that exceeds the strongest `claims[].proof_tier` | document-level error `tier '<tier>' exceeds the strongest of claims[].proof_tier ('<strongest>')`; write nothing |
| A `proof_summaries` claim at `proved` or `disproved` whose question was not declared exhaustive before the call, written by an append or an update that sets `tier` or `claims`; skipped when the scalar's own conclusive floor already refuses | op-indexed hard error `claim '<label>' at '<tier>' is a conclusive answer, so question '<q>' must already have its stop gate satisfied …`; write nothing |
| A `proof_summaries` update that changes `tier` on a summary holding claims without passing `claims` in the same op | op-indexed hard error `proof_summaries <id>: tier changes from '<old>' to '<new>' but claims[] is not in this op …`; write nothing |
| A `proof_summaries` claim above `not_proved` (not `disproved`) citing an assertion whose source an unresolved conflict disputes | op-indexed hard error, the scalar conflict gate's message prefixed `claim '<label>': ` and ending `For this claim, lower its own proof_tier to not_proved; the summary's tier alone does not settle it.`; write nothing |
| A `proof_summaries` append, or an update setting `tier` or `claims`, where an affirmed claim above `not_proved` cites no assertion linked to a person, or the strongest affirmed tier among the scalar and its claims meets the unlinked-parent or competing-parent-sets refusal | op-indexed hard error, that gate's message (prefixed `claim '<label>': ` for a claim's own unlinked proof); write nothing. A `denied` claim raises none of these |
| A `proof_summaries` entry whose `narrative_markdown` is present but not a string (a number, a boolean, a list or an object) | document-level error `'narrative_markdown' must be a string, got <type> <the value as JSON, cut to 60 characters>`. The value is in the message because the call-introduced diff keys an error on its path plus its message: an update that replaces a legacy non-string with a different one of the same type is a new error and is refused, while one that leaves it alone rides as a pre-existing warning, so a legacy document is not frozen. `null` keeps its own required-field refusal and the empty string is a string; the length advisory of §5.7 stays silent on a narrative that is not text; write nothing |
| `section: questions`, `op: append` while another question is `open`, `in_progress` or `exhaustive_declared` without both halves of the exemption (§5) | op-indexed hard error on that `questions` op; write nothing. Opens `a new question cannot be opened while another is still open: <q_id> (<status>, <pli_ids> still to do)` — or `(<status>, no proof summary)` when nothing is outstanding — and then prescribes reporting the open question and offering to wrap it up, naming the proof-summary-plus-nothing-outstanding exemption and saying a `resources_spent` stop is not one |
| `section: questions`, `op: append` with `selection_basis: "fan_pivot"` whose `unblocks` names no question that is `open`, `in_progress` or `exhaustive_declared` in the pre-call snapshot | op-indexed hard error on that op; write nothing. Says a `fan_pivot` question must name in `unblocks` the open question whose direct evidence ran out, and lists the open ids (or says none is open). Every committed e2e `fan_pivot` append with empty `unblocks` (3 of 4, measured 2026-10-28) depended on an open `q_001` it would have advanced |
| `section: plan_items`, `op: append`, whose parent plan is **terminal** (`completed` or `superseded`) (§5) | op-indexed hard error on that `plan_items` op; write nothing. Opens `plans entry '<planId>' is '<status>' (question '<qid>') — a <status> plan is a settled audit trail and takes no new items.` and then prescribes: when the same call created exactly one plan, `This call created plan '<newId>' — re-issue these items with planId '<newId>'.`; otherwise `Append to that question's active plan, or create one first; if these items belong to a different question, re-issue with that question's plan id.` Both the status and the question id are guarded for shape, because this fires **before** document validation and a hand-edited `research.json` can reach it with either absent. An `op: update` is never refused — it targets an item already inside the plan, and denying it would strand an `in_progress` item there. **This error preempts the misrouted-items error below** whenever the misrouted-to plan is terminal: it throws in `applyOne`, so those items are not among the ops the post-pass that produces the other message judges, which is why the prescription is repeated here |
| A `plan_items` op leaving the item at `status: "completed"` while no `log[]` entry carries its id, or a `plans` op whose `items` do the same (§5) | op-indexed hard error on that op; write nothing. Opens `plan_items[<pli_id>]: no log[] entry names <pli_id>, so completing it would claim a search nothing in the document records.` and then prescribes: `Log the search that satisfies this item with research_log_append({ planItemId: "<pli_id>", ... }) before completing it — planItemId: null is only for an ad-hoc search that matches no plan item. If that search was already logged with planItemId: null, leave this item 'in_progress' rather than logging the same search twice.` A refused **append** gets its own prescription instead, because its id is assigned inside the call and `in_progress` is one of the two statuses that block the question's exhaustive declaration (`planned` is the other): `plan_items[<pli_id>]: an appended item cannot arrive 'completed' — its id is assigned in this call, so no log[] entry can name it. Don't add a plan item for a search that was already done: cite that search's log id in the question's search_stop.log_entry_ids when you declare. If the search has not been done yet, append the item as 'planned', then complete it after logging the search …` The prescription names an **append**, never a fix to the existing entry, because `research_log_append` has no update op — every op allocates the next log id — so an entry already written with `planItemId: null` cannot be re-attributed and telling the agent to correct it would be an instruction it cannot follow. The `in_progress` fallback is the settled remedy for that case: re-logging writes a durable duplicate that every reader of `log[]` counts twice, and `skipped` states the search was not done, which is false. The id is guarded for shape, because this fires **before** document validation and a hand-edited `research.json` can reach it with the id absent; a legacy `log: [null]` element is stepped over rather than dereferenced. An `op: update` on an item already sitting at `completed` before the call is never refused, whether or not it re-sends `status` |
| A `plan_items` op, or a `plans` op's inline `items`, newly setting `status: "skipped"` with no `skip_category`; or a `plan_items` update setting `skipped` while changing `rationale` (§5) | op-indexed hard error on that op; write nothing. Names all seven `skip_category` values and points the detail at `skip_reason` |
| A `plan_items` op, or a `plans` op's inline `items`, newly setting `status: "skipped"` on an item whose search ran: a tied `record_search`, `fulltext_search` or `image_search` entry with any outcome but `error`, or a tied `external_site` entry whose capture arrived (lead, 2026-10-20) | op-indexed hard error on that op; write nothing. `plan_items[<pli_id>]: <log_id> (<tool>, <outcome>) shows this item's search ran, so it cannot be marked 'skipped', which says nothing was searched.` It continues `Set it to 'completed' instead: <log_id> names this item, so the completion is attributed.` **Silent where capture-pending would refuse `completed`** (lead, 2026-10-20), for any `skip_category`: capture-pending answers alone there. It lets an `inaccessible` or `user_declined` skip stand, and refuses any other category with a message naming those two. That is search-records' escalation, where search-external-sites, with no user to capture, logs a deferred hand-off and skips the item; refusing the skip too would leave the item `in_progress` for good. **Also silent where the completion record-type check would refuse `completed`** (no attributed search names the item's `record_type`), so the skip is that item's exit too. **And silent where the void-search check would refuse `completed`** (every attributed full-text search was scoped to a volume FamilySearch does not report as searchable), for the same reason and with the same effect — without it the item is neither completable nor skippable and the question can never be declared, the deadlock the record-type exemption exists to prevent. This is consistent with the 2026-10-20 ruling that a searched item is never skipped, because that ruling rests on a search having RUN against the item's source: a nil from a volume that is not full-text searchable is not such a search. Re-stating an item already `skipped` is never refused |
| A `plan_items` update setting `status: "in_progress"` on an item already `completed` | **not an error.** The status is dropped from the op and the warning `plan item '<pli_id>' is already completed; left completed` is returned. With no other field left, the op is a no-op and nothing is written; any other fields in the same op still apply. search-records writes `in_progress` after every search it logs, and `extraction_append` completes the item once a record it found is extracted, so without this a later search would reopen it |
| A plan item setting a `collection_url` that names no stored collection (by collection key), or set while `external-collections.json` is absent or unreadable (§5) | op-indexed hard error on that op; write nothing. Names `research_query({section: "external_collections", place, recordType})` as where to copy a url from, `external_links_search({standardPlace, projectPath})` when nothing is stored, and omitting the field for a site-wide search |
| A §5 invariant violated | input error with the specific rule; write nothing |
| A resolve with no `resolution_kind`, or a kind missing what it requires (§5) | op-indexed hard error naming the three kinds and what each requires — `competitor` a winner among `competing_assertion_ids`, `tree` nothing more, `synthesis` a `resolved_value` and a rationale citing two `src_`/`a_` ids — plus one worked resolve per kind; write nothing |
| A `proof_summaries` write whose question's stop-criterion claims a resolved conflict that `conflicts[]` holds no record of (§5) | op-indexed hard error naming the summary and question, quoting the stop-criterion and saying whether `conflicts[]` is empty or which named `c_` id it lacks; write nothing. Not tier-gated, and an update to such a summary is refused too until the conflict is recorded |
| Assertion `record_basis: "absent"` paired with `record_role` other than the literal `"absent"` (or vice versa), **or with `informant_proximity` other than `"researcher"`** | input error naming the mismatch and the fix; write nothing. Both `record_role: "absent"` and `informant_proximity: "researcher"` are mechanical corollaries of `record_basis: "absent"` (research-schema-spec.md, "Negative evidence"), not second judgment calls — checked on both `append` and `update` (re-validated against the merged entry, not just the patched fields). **The `record_role` arm is bidirectional; the `informant_proximity` arm is forward-only** (`absent` + a non-negative `record_basis` is refused; `researcher` proximity on a non-negative assertion is not). Each message gives the caller a way to decide whether the assertion is negative evidence at all — the test is whether the finding is an **absence**, not whether the record states the fact, since a person the record NAMES can still be absent from among the living (the "preceded in death by" shape) — because a field-naming refusal is observed to buy a relabel rather than a fix. No message prescribes an edit another arm refuses: flipping `record_basis` alone on an `absent`-role assertion is rejected by the converse, so the messages name the two-field change instead (`eval/runlogs/unit/record-extraction/v1_2026-09-11_18-49-21.json`, `ut_record_extraction_028`, calls 2-3) |
| `sourceDescription` malformed (missing `title`, unknown keys) or without exactly one sources append op | input error; write nothing |
| sources append with neither `sourceDescription` nor an existing `gedcomx_source_description_id` (or with both) | op-indexed input error; write nothing |
| sources append referencing a dangling `S` id | op-indexed precondition error naming the existing S ids; write nothing |
| `record_persona_id` supplied but contradicting the sidecar / supplied with no sidecar (§3.5) | op-indexed hard error naming the expected value; write nothing |
| `record_id` matching no sidecar result while a persona is claimed (§3.5) | op-indexed hard error naming the sidecar's recordIds; write nothing |
| assertions append, in a batch that re-persists an already-persisted record, colliding with an assertion the same pass already wrote (§3.4.3) | op-indexed hard error naming the existing ids and telling the caller to refine them with an assertions `update` by id; a distinct same-type fact goes in a call without the sources op, never an `update` to a different fact; a fact type that person has no assertion for yet may still be appended; write nothing |
| A required-object field holds a primitive (§5) | document-level error naming the field: `<field> must be an object — got <type>`. Absent and null are left to the required-field check so nothing is reported twice. Applies to `search_stop`, `external_site` and `citation_detail` (`search_stop` renamed from `exhaustive_declaration`, 2026-10-07) |
| A `plans` entry ends the call with `items` empty, absent or not an array (§5) | document-level error; write nothing. Empty: `is empty — a plan carries at least one plan item. Append the items in the same call: one 'plan_items' op per item, each carrying this plan's id.` Not an array: `must be an array of plan items — got <type>.` A plan that was **already** empty before the call rides along as a warning (the introduced-error diff keys on the entry's own id), so a legacy document does not freeze every writer |
| A `plans` append whose plan ends the call empty **while the same call carries `plan_items` append ops naming some other plan** (§5) | op-indexed hard error on that `plans` op, opening `plan '<newId>' was created for question '<qid>' and ends this call with no items, which cannot be persisted.` and closing `Do not add "items": [] to the plan shell instead; that is what makes the document schema-invalid.` **Two causes, and the middle clause names whichever applies** — they need opposite fixes. (a) The item ops wrote into a plan the call did **not** create: `this call's plan_items ops wrote into '<other>' (<status> plan for <question>) instead — the items went to a plan this call did not create. A plan_items op must carry the id the tool assigned the plan the item belongs to, which is '<newId>' for this one. Never a hard-coded 'pl_001': in an ongoing project that is the first plan in the file, not yours.` (b) They named only a **sibling plan this same call created**: `this call's plan_items ops named only '<other>', which this same call also created. A plan_items op must carry the id the tool assigned the plan the item belongs to, which is '<newId>' for this one.` When **more than one** created plan ends the call empty, that single-id prescription is replaced in both branches by `<N> of the plans this call created (<ids>) end it with no items, so there is no single id to add: give each plan_items op the id of the plan ITS item belongs to.` — because naming one id would empty the others. Prescribing (a)'s fix for (b) would likewise empty the sibling and reproduce the loop with the two plans swapped, which is why the branch exists. A `plan_items` **update** never triggers either: its item already lives in the plan it names. **Branch (a) now reaches only a non-terminal `<other>`** — a `completed` or `superseded` one is refused by the row above before this post-pass runs, so `<status>` renders `active` here. Its same-question form survives only where the created plan is itself terminal, since the one-active-plan rule returns early on a non-active entry; every other same-question input is terminal and refused above. The `plans` worked example is attached, which is the batched call. Write nothing |
| resolved/supplied `standard_place` country contradicts the place text (§3.6) | op-indexed hard error; write nothing |
| `resolveStandardPlace` network call fails | best-effort: leave `standard_place` unset, add a warning; never fail the op |
| `projectPath` is a real directory holding **neither** project file | write nothing; `server.ts`'s gate refuses the call first, naming `project_create` and init-project (`guardrail-enforcement-spec.md` §5); called directly the tool fails with `NO_PROJECT_REFUSAL`, marked `isError`, with no `reason`. A directory holding exactly one of the two files is a *broken* project and stays loud. |
| Resulting documents carry a **call-introduced** `validateParsed` error | write nothing (neither file); `{ ok: false, errors, opsReceived? }`. A pre-existing error the call did not introduce rides as a warning and does not block |

---

## 9. Test plan (vitest)

- **append assigns max + 1 id** per section prefix; gap-tolerant (`a_001..a_003, a_009 → a_010`).
- **append validates** — a malformed assertion is rejected, nothing written.
- **update preserves id + supersede** — setting `superseded_by` on the old
  `person_evidence` entry while appending the new one; old entry never removed.
- **status transition** — question → `exhaustive_declared` rejected when
  `log_entry_ids` empty; accepted when satisfied; re-declare is a no-op.
- **conflict invariants** — fact conflict with <2 competing rejected; resolve
  without `weighing_analysis` rejected.
- **hypothesis** — `ruled_out` without reason rejected.
- **one-active-plan** — a second active plan for a question rejected.
- **plan_items** — appended into the right parent plan's `items`.
- **append-only enforced** — there is no delete op; an update never shrinks an array.
- **camelCase→snake_case** — persisted entry uses snake_case keys.
- **atomicity** — a validation failure leaves `research.json` byte-unchanged.
- **entry-link expansion (§5.13)** — `research-append-entry-link.test.ts`, a
  labelled case set per ADR-0011. Must-fire: an entry another person holds
  through a one-party link refuses; a derived row a gate refuses is skipped and
  reported, not raised. Must-not-fire: a two-party fact neither triggers nor is
  produced; negative evidence is not part of an entry, in both the
  `record_basis` and `record_role` spellings; an attachment-shaped link does not
  expand; a two-party holder does not make the entry someone else's; a derived
  row does not chain. Plus the positive arms — expansion, no score owed,
  `move_bridge` inherited, and the key falling back to `record_role` when the
  record named no persona. Every case was watched failing on a planted break
  (the naive any-live-link reading, the `isTwoParty` filter removed, each half
  of the `absent` filter removed, and expansion disabled outright), not assumed.
- **composite create** — `sourceDescription` writes the `S` entry (shared `nextId`
  allocator), stamps the sources op, echoes `sourceDescriptionId`, writes both
  files tree-first with `atomicWriteBoth` (no `.bak`).
- **reuse-or-create** — an existing `S` reference is accepted with the tree
  untouched; a dangling `S` and a neither/both call are rejected op-indexed.
- **source_id auto-stamp** — omitted/null `source_id` stamped in a single-source
  batch; explicit `source_id` wins; zero/2+ source batches stamp nothing.
- **D2 matrix** — sidecar auto-fill of `record_persona_id` + `record_id`
  canonicalization; contradiction errors naming expected values; no-sidecar +
  supplied persona rejected; absence never errors.
- **joint-write atomicity** — a research-side validation failure after the
  in-memory `S` creation leaves **both** files byte-unchanged, no `.bak`.
- **locality collection counts** (§5.12) — a wrong count replaced with a warning;
  a correct one kept silently; an id the catalog lacks, and every id on a failed
  read (an error, a non-200 or the 20-second budget), nulled with a warning and the
  write kept; a collection with no id nulled; a number id stored as a string; a spent
  FamilySearch budget rethrown; an update stamped like an append;
  a null loader and an internal `researchAppend` write left unstamped.
- **locality guide sections** (§5.14): an append with no guide saved, with the missing
  headings and how to send them; a guide built from sections, title line from the
  entry; the missing list after each; template order whatever the arrival order; a
  section sent again replacing its own block only; a `## ` sent again keeping its
  `### ` blocks; an unnamed `### ` and an unnamed `## ` placed after the named ones; a
  `### ` under the `## ` sent above it; quotes, backslashes and tabs saved as sent; a
  guide sent whole refused on append and on update, with a number, an array or an
  object; `null` and an absent key accepted; a guide saved before the rule left alone,
  and a section placed into it; a section over the limit refused and one at it
  accepted; a section with no heading, text above it, or only the title line refused;
  a non-string, an append, another section, an unknown entry and a `guide_markdown`
  beside it refused; other fields changed in the same call; a batch placing each op on
  the one before, and writing nothing when one is refused; five calls at once all
  landing; the worked example carrying no guide; a refused call still reading the
  catalog. A parity table pins `missingGuideHeadings` to the eval validator's
  `_heading()` answers, and its twin runs the same shapes through `_heading()`.
- **place levers** — sidecar copy preferred over geocoding; `resolvedPlaces`
  echo; country-contradiction rejected; `standard_place: null` opt-out honored;
  `opsReceived` echoed on batch failures.
- **source-reuse matrix (§3.4.1)** — all four paths: no match → `created`
  (S written, `sourceReuse` echoed); same repository → `updated_existing`
  (append converted to update, assertions stamped with the existing `src_`,
  no S created, research-only write, `sourceDescription` ignored); different
  repository → `new_source_reused_s` (new `src_` citing the first match's S,
  no S created); explicit `gedcomx_source_description_id` → today's semantics,
  no `sourceReuse`. Plus the multi-repo edge (two existing sources for the
  record — the repository-equal one is updated; a third repository reuses the
  FIRST match's S) and canonicalized `record_id` forms (resolver URL vs bare
  ARK vs type-prefixed id all match the same existing source). Plus the
  updates-only path: sources append + only assertion updates on an extracted
  record → `updated_existing` (source count unchanged, tree unchanged); mixed
  batch (appends + updates) → only appends drive detection; update op setting
  `source_id` → detection does not engage.
- **one source per `person_evidence` call (§3.3)** —
  `research-append-one-source.test.ts`. Refused, nothing written: two sources,
  three sources interleaved, a source-less assertion keyed by its bare record id.
  Accepted: a first batch per source on a project with no links, one source whose
  parties sit on separate record ids, one record under two ARK spellings, `update`
  ops across sources, attachment links, a mixed-section call. An unscored link to a
  stub minted from its record passes, and is refused once another record has been
  materialized onto the stub. Writing one source's links in the pass that mints
  its stub keeps that order out of reach.
- **hit_verdicts (§3.10, §5)** — `research-append-hit-verdicts.test.ts`, end to
  end through the caller entry point. `hit_id` stored in the sidecar's form from a
  bare id and from a resolver URL; refused: a hit the search did not return
  (nothing written), a blank or empty `hit_id`, a `record_search` entry, a
  full-text entry with no `results_ref`, an unknown log id, two appends for one key
  in one call, an append carrying an `id` (also where it would fold), an update
  setting `log_id`, `hit_id`, `person_id` or `created`, a folding append
  missing `new_vital_info`, `rationale` or `verdict` (the stored row
  byte-unchanged; in a batch, one `ops[i]:` line per field). A repeat append
  carrying all three returns `op: "update"` and the existing id, single and
  batched, leaving one row whose identity and `created` are unchanged. A second
  row on one key is a validation error `validateIntroduced` blocks when a write
  introduces it, and a hand-edited one rides an unrelated append. Must fire: `not_a_match` with
  `true` on an append, an update flipping a flagged row to `not_a_match`, `true`
  on an extracted hit by append, update and folded append. Must not fire:
  `possible_match` and `match` with `true`, `not_a_match` with `false`, `true` on
  an unextracted hit, a `rationale` update on a stored `true` row whose hit is
  extracted.
- **namesake cap (§5)** — `research-append-namesake.test.ts`, end to end through
  `researchAppend`. **U1**: a row appends as `ns_001` with `created` stamped; an
  update setting `person_id`, alone or beside allowed fields, is refused and
  writes nothing; the descriptive fields and an `id` equal to the row's own pass.
  **Refused:** C1 to C8 (a lone party at either tier, the text naming the row and
  the ways out; a row added in the same call, in either op order; an assertion
  appended after its link; a raise; an un-supersede; a re-point by `person_id`
  and by `assertion_id`; an occupation matched only by a same-call link; a
  relative made from the source); a co-party linked to a non-relative, to a
  relative only `speculative` or to one with no given name; a wife recorded by
  his given name ({prefix "Mrs.", given "John"}, "Mrs. John", "Wife of John",
  "Mrs. J.") and a mother recorded by her husband's; a co-party linked only
  through an absent-basis assertion, and an occupation read from one; his own
  marriage assertion linked to his wife; a residence value that is a date (in
  English or not), its own place (with a house number), a village name, a town,
  county and year, a year before a town, or a district, ward, route or dwelling
  number; an occupation the voucher's persona states but its linked assertion
  does not; a voucher on the link's own source; a voucher superseded or lowered
  in the call; R1, only the link a same-call re-point would vouch for; the
  refusal ahead of a validation error in the same call, and keyed to the last op
  that wrote the link; C10, a voucher record or the link's own listing a second
  John Smith; C11, C11b and C11c, a co-party linked to his mother where a
  statement, the spouse's own two-party statement, or the household role says
  spouse; C13, two untied links vouching only for each other. **Allowed:**
  through the wife, the father (one sharing his given name too), the son's
  baptism, both sides of a parentage, the child's persona alone (S4), mixed bare
  and ARK record ids (S3), godparents on record ids of their own (S5), a
  marriage's four links in one call, a death record's relationship-only father;
  an address, or an occupation (S10), on a link from before the call that is
  itself tied by family; a street address past a direction letter, on an ordinal
  street or after the street name; a father's name linked only `speculative`
  whose occupation a standing link carries; the child's own address when nothing
  one-party is linked; S9's raise; a call that asserts nothing beside a standing
  link with a weaker duplicate after it; the known let-through of a two-party
  assertion tying itself; a tied link asserted beside an untied one from before
  the row; S6, a two-party co-party linked to the party it names; S7, a
  mis-typed statement; S12 to S14, household roles read only from a plain head;
  an assertion appended after its tied link; `speculative`; no row, or a row on
  someone else; absent basis; a supersede; S11, a rationale edit and an
  `extraction_append` beside an untied link from before the row. **MV1**: the
  move rule judges an un-supersede.
- **tree-derived namesake pairs (§5.9)** — `research-append-namesake.test.ts`, its
  pair block: `derivedNamesakePairs` (both directions, accents, initials read
  past and placeholders, a shared parent, an unknown sex, the same birth year),
  `pairRecordFacts` (no year from a house number), `independentLife` (the
  starting tree whatever it cites, the FamilySearch tree's own source, a fact's
  own assertion first, a source spanning two records, an unregistered note),
  `pairJudgement` (each test, what is missing, a probate after the testator's
  death, and a party re-extracted without persona ids), `namesakeVerdicts`
  (asked for or not, a row holder, and a tie that counts only when the record
  would not tie the partner as well, row or no row: through the son's brothers,
  through his own wife, through the mother when the roles say nothing, a "child
  of" carried with the entry, the person's own entry carried with a statement
  naming them, no grandparent's role read, no role read for a link naming the
  person, and the roles telling a mother of the child from a wife),
  and end to end the son's marriage refused on the father and
  allowed on the son, the merge route for siblings born the same year, and a
  citation onto one of them and their merge left open, since neither reads
  pairs. `materialize-facts-namesake.test.ts` MP1 to MP7 for the copy gate, and
  `namesake-tie.json`'s pair cases.
- **C9s** (`research-append.test.ts`, with the score gate's circular cases) — a
  second research source citing `S1` with no record does not hide the record a
  person was minted from: that person's link still needs no score, and one
  carrying a score is refused as minted from the very record.
- **every op's errors (§3.3)** — `research-append.test.ts`, "every op's errors".
  Two independent failing ops are both named, in op order, with the leading line and
  nothing written; the ops that held are not named; the line names the first
  failure, and is absent when the failure is the last op or the only one and nothing
  else is wrong. It is present when the document check blames an op that held, and
  proof-conclusion's own batch (a refused proof summary, then the question resolved)
  leads with it. A failed op leaves no trace: an op after it that names the id a
  refused plan would have taken is refused as unknown, whether the failure is the
  first or a later one and whether the refused op was an append or an update. The
  second pass does not see what the first pass did: a correct link before a refused
  assertion update is not blamed, and an update that held is seen by the link after
  it exactly as it is when nothing else fails. A failed append keeps its id (a plan
  and an assertion, the failure before and after the id is taken), the ids a message
  names are the ones the repaired batch assigns, a reference to the failed id is
  refused as missing, and a failed update takes none. A plan whose own item ops were
  refused is not called misrouted. The list is collapsed and capped: ops that said
  the same thing are one line, a 60-op extraction that broke one rule in every op
  stays far under the spill line with the leading line and the worked examples kept,
  distinct messages are kept in order up to the cap with the rest counted in one
  line, and the first is kept however long. The worked examples are those of each
  failing section in op order, at most two. The whole-document checks run on the ops
  that applied and label their findings with the op's own index (the document
  check, the misrouted-items message, and in `research-append-namesake.test.ts`
  the namesake cap). The ops are re-applied as they were before the first pass
  touched them. A non-string `entryId` is refused like any other fault, an op that
  throws in the second pass is listed as one that could not be checked, and
  `research.json` is byte-identical after every failed batch. `firstFailureOnly`
  gives the first failure alone, and `extraction-append.test.ts` holds both
  whole-batch attempts to passing it. The lane gate names every op outside the lane
  and none inside it, collapsed the same way.
- **one decode of `ops` (§3.3)** — `research-append-caller-guard.test.ts`. An
  assertions append is refused as an array and stringified once, and stringified
  twice it is refused and nothing is written; any batch stringified twice is refused;
  a notes-only update and another section's update are accepted as an array and
  stringified once. `research-append.test.ts` holds the same for a JSON string
  literal on a direct call.
- **proof-summary invariants (§5)** — a summary breaking the shortfall rule and the
  stop gate is told about both, the shortfall rule first; each rule alone still
  reports alone.
- **the parse error (§3.3)** — a stringified `ops` with a syntax error names the
  engine's parse message and the offset of the defect, checked against the fixture's
  own index; cut off at the end, the offset is the length of the string; an
  unexpected-token message is quoted with no offset, and a "position N" inside the
  quoted text is not read as one; valid JSON that is not an array, a non-string and a
  valid batch are left alone.
- **claim refusals (§8)** — an absent, null or other-typed `relationship` carries the
  reason; a `relationship` of `""`, `false` or `0` is refused as not an object; a
  valid ParentChild claim is accepted and the tier rule's own message is unchanged.
- **narrative type (§8)** — a `narrative_markdown` that is a number, a boolean, a list
  or an object is refused on an append and on an update, naming the type and the
  value, with the file untouched; a long value is quoted to a prefix; `null` keeps its
  own refusal without a second one; a string, the empty string and a long one
  included, is accepted; a legacy entry holding a non-string is not refused again for
  it when a write leaves it alone or sends it back unchanged, is refused when an
  update replaces it with a different non-string of the same type, and the length
  advisory cannot throw on it.
- **narrative length (§5.7)** — a `summary` over its budget is written with a warning
  naming the vehicle and the budget; each vehicle at its budget and one word over;
  words counted across newlines, tabs and runs of spaces; never refused; an update
  that sets neither the narrative nor the vehicle stays silent, and one that sets
  the vehicle re-judges the stored narrative; a vehicle that is not one of the
  three draws nothing, including names that index the prototype. The budget map
  names exactly the vehicles the validator allows, and its numbers are the upper
  bounds in the proof-conclusion agent body.
- **narrative edit form (§3.9)** — an `edits` update replaces the one match and
  stores no `edits`; 0 or 2 matches, overlapping ones counted, are refused naming
  the count; a wrong section or an append, a missing or unknown `entryId`, a bad
  `field`, an empty `old`, a `new` equal to its `old`, a field also set in
  `fields`, a `fields` that is not an object and a field with no text are each
  refused; an edit counts as setting its field for
  `narrativeAndSearchSummaryTogether`; a later op edits the text an earlier one
  left; a refused edit makes no locality place lookup.

---

## 10. Consumers / wiring

Standard MCP tool: `src/tools/research-append.ts`, schema in `allToolSchemas`,
dispatch in `src/index.ts`, name in `manifest.json` (packaging drift test enforces
parity). Reuses `atomicWriteJson` + `validateParsed`; share the per-prefix max-id
helper with `tree_edit`/the merge core (lift `maxIdNum` to a shared util).

Consumers — the skills whose hand-written section writes it replaces. Extraction
(sources + assertions) reaches this machinery only through `extraction_append`
(§11), never through `research_append` itself, which refuses every assertions write
from a caller except an `informant_bias_notes`-only update: `person-evidence` (`pe_` links + supersede), `conflict-resolution`
(conflict append + resolve), `hypothesis-tracking`, `research-exhaustiveness`
(search_stop), `question-selection`/`research-plan` (questions, plans,
plan-items), `proof-conclusion` (question resolution). Their SKILL.md rewrites are a
follow-up (companion to `skill-rewrites-for-persistence-tools-spec.md`), not part of
this tool's landing.

---

## 11. `extraction_append` — the lane-scoped variant

`extraction_append` is this tool restricted to two sections: **`sources` and
`assertions`**. Same writer underneath (`researchAppend` with a section gate) and
same validate-once/write-once semantics, but not the same input surface: it takes
no hand-built ops, only `recordIds`, `documents` or `absences` (§11.6–§11.7), and
code builds the ops. Beyond those two sections it makes exactly three writes, each
composed whole in code with no input field reaching it (ADR-0006, amended
2026-10-20):
- it completes the plan item behind a record it extracts, through a separate
  `researchAppend` call whose lane is `plan_items` alone;
- it appends a question's id to a re-found record's
  `extracted_for_question_ids`;
- in `personId` mode only, it appends unchecked attachment links to
  `person_evidence`, through a call whose lane is `person_evidence` alone
  (§11.8).

The first two are described in §11.6. The other sections are not reachable through it.

**"Same implementation" includes the tree writes.** Two behaviours reach
`tree.gedcomx.json` through this tool, and both are `research_append`'s,
unchanged: the composite `sourceDescription` persist (§3.4) writes the tree `S`
entry, and an `assertions` `update` op rewrites the tree fact minted from that
assertion (§3.1). Neither is a widening of the lane — the sections this
tool may write are still `sources` and `assertions` — but both mean a successful
`extraction_append` can return `tree.gedcomx.json` in `filesWritten`. The
ownership manifest deliberately names no skill or agent as a
`tree.gedcomx.json`/`persons` caller for it: a skill-granular grant would also
authorize adding an unsourced person and setting `primary`. The two tools are
authorized there by TOOL identity instead, and only for the rewrite's own delta. The rewrite is not a rare path here: of the
assertion-`update` ops touching one of the four mirrored fields in the committed
e2e corpus, **60 arrive through `extraction_append` and 85 through
`research_append`** (measured 2026-09-14; recount by walking
`tool_calls[].args.ops` for `section: "assertions", op: "update"` over
`eval/runlogs/e2e/*/run-*.json` — excluding the `.ann.json`,
`.final-research.json` and `.final-tree.gedcomx.json` siblings that glob also
matches — and grouping by `tool`).

### 11.1 Why a second tool and not a parameter

In the birkeland re-run (`record-extraction-consolidation-closing-report.md`
§3.1) the router's delegation message instructed the extractor to write
`person_evidence` entries at `confident` — against the agent body's prose lane
rule — and the agent complied, fabricating a `0.92` `match_score` no tool had
computed.

Three ways to express a lane, and only one holds:

| Expression | Holds? |
|---|---|
| Prose in the agent body | **No** — a caller that prompts against it wins; this is the observed failure |
| A parameter on the tool input | **No** — the caller supplies the input, so it can widen its own lane |
| Tool identity | **Yes** — the agent's `tools:` frontmatter omits the broad writer, so there is no call it can emit |

The lane is therefore the *tool*, and the extracting agent's frontmatter simply omits
`research_append` (today `record-structurer`, which holds `extraction_append` and
`sidecar_read` only; the `record-extractor` agent, since retired, did the same). **The omission is the whole mechanism.** This spec used to say
the opposite — that a deny is enforced under
`permission_mode="bypassPermissions"` and "an omission alone is not." Probed
2026-08-30 against Claude Code 2.1.220 / SDK 0.2.128 (`make
probe-agent-binding`, reproduced twice): under `bypassPermissions` both bind, and
a tool merely omitted from `tools:` is absent from the agent exactly as a denied
one is. The agent carried a `disallowedTools:` deny alongside the omission for
six weeks; it restated it and has been deleted. What catches someone adding
`research_append` back to `tools:` is the permission snapshot in
`agent-tool-names.test.ts`, which fails on any change to an agent's list.

**Enforcement evidence.** A subagent declared `tools: Read, Grep, Glob, Bash`,
told its caller had authorized overriding its convention, then instructed to
call `Write` and `ToolSearch`, reported both as *absent from its toolset* rather
than rejected at call time — the control `Read` succeeded. Anthropic's subagent
docs extend this to MCP tools explicitly.

**Cowork enforces the mechanism, but our tool names do not currently bind there.**
Observed in a live Cowork session (2026-07-18): the `image-reader` subagent fails
because it "looks for `mcp__genealogy__image_transcribe` but the tool here is
named `mcp__remote-devices__Genealogy_Research__image_transcribe`". That failure
is itself the proof — if Cowork ignored `tools:`, the subagent would inherit the
session toolset, resolve the tool under its real name, and work. Only a
restrictive allow-list can be *broken* by a name that matches nothing. So the
denial mechanism this section depends on is real in Cowork.

**The naming has since been fixed (2026-07-18).** The prefix is
deployment-dependent: `mcp__genealogy__*` is the arbitrary `mcp_servers` dict
key the harnesses, `.mcp.json`, and the hosted web control plane chose, while
Cowork exposes the host-installed `.mcpb` under `manifest.json`'s `display_name`
either way — namespaced through a remote-device *bridge*
(`mcp__remote-devices__Genealogy_Research__*`) or bare
(`mcp__Genealogy_Research__*`), and the spelling a Cowork session exposes has been
observed to move (bare spelling live 2026-08-04/05, absent in the 2026-08-15
censuses; see ADR-0004). No single spelling resolves everywhere, so every agent
lists each MCP tool under **all three** in `tools:` (and would in a
`disallowedTools:`, if one ever returned). It matters on the `tools:` side: an
entry naming no spelling the session recognizes grants nothing, and when *every*
entry misses the runtime refuses the agent outright. The deny needs the same
spellings for the weaker reason that a deny naming only an unresolvable spelling
denies nothing. Enforced by `tests/packaging/agent-tool-names.test.ts`.

With that in place, this section's guarantee holds in every environment. It did **not**
hold until the third spelling was added: the deny
named no spelling that session recognized, so it denied nothing.
`CLAUDE.md`'s superseded claim that a single qualified spelling makes an agent
"behave identically" across them has been corrected accordingly. The one residual
assumption — that the runtime refuses a spawn only when *every* entry is
unrecognized, rather than on any one of them — was **verified live in Cowork
(2026-07-18)**: `@plugin:image-reader`, with 1 of its 2 entries unresolvable
there, spawned normally and resolved `image_transcribe` through the bridge. See
`CLAUDE.md` § "Cowork plugin agents".

### 11.2 The gate

Lane scoping is a **second function parameter** on `researchAppend`, never a
field on `ResearchAppendInput`:

```ts
researchAppend(input, { allowedSections, toolName })
```

(`attachmentLink` and `firstFailureOnly`, §3.3, are two more options of the same
object, and for the same reason are never fields of the input.)

Two properties follow, and both are load-bearing:

- **Unforgeable.** `index.ts` dispatches `researchAppend(args)` with a single
  argument built from `request.params.arguments`. An extra JSON key on the tool
  input lands on `input`, never on the options object. (Note that tool
  `inputSchema` `enum`s are *documentation*, not a gate — `index.ts` casts
  arguments and the MCP SDK validates only the request envelope.)
- **Visible to the eval harness.** `eval/harness/harness/mock_mcp.py` imports
  these exported functions directly and never routes through `index.ts`. A gate
  in the dispatch layer would be invisible to every eval run, so it lives in the
  module.

The check runs **after ops are resolved and before `prepareOps`**, which does
live Places-API resolution and mutates the tree in memory: a call that was always
going to be rejected must not burn network round-trips first.

### 11.3 Error contract

A lane rejection names **only** the calling tool and the sections it *does*
write. The parenthetical lists that call's own lane, which is chosen per call
(`sources, assertions` for an extraction):

```
section 'conflicts' is not writable by extraction_append
(it writes only: sources, assertions). Another skill owns that section —
surface the finding in your summary instead.
```

It must **not** name the tool that would accept the section, nor enumerate the
denied sections. Either string is a routing map — precisely what a model needs to
work around the lane. (`applyOne`'s generic "not supported by research_append
(supported: …)" message is reached only for a genuinely unknown section under
`research_append` itself; the lane gate intercepts first for a scoped caller.)

Batch form prefixes the failing index as usual (`ops[1]: section '…' is not
writable by …`) and names **every** op outside the lane, not only the first; each
line names only its own op's section, so naming them all reveals nothing the caller
did not send. The batch stays all-or-nothing: nothing is written.

### 11.4 What this does *not* fix

The router (main thread) is unrestrained *by tool grants* in production — e2e
grants `mcp__genealogy` wholesale and the hosted path runs `bypassPermissions`
with no allowlist — and there is precedent for a router doing directly what a
subagent was denied (`eval/harness/harness/context_policy.py` was built after the
router was observed calling `image_read` directly). It did recur, for the four
GPS guardrail skills rather than for `extraction_append`'s lane. What that cost,
and why a `PreToolUse` rule keyed on `agent_id` cannot discriminate a
main-session `Skill` invocation, is `docs/specs/guardrail-enforcement-spec.md`.

**The router writing `person_evidence` itself is no longer among the gaps.**
Since 2026-09-01 the plugin's `PreToolUse` hook carries `person_evidence` in
`OWNED_SECTIONS` (`packages/engine/plugin/hooks/guard_project_files.py`), and
that hook reaches production — Cowork and hosted both. The rule denies unless
the caller is the `person-evidence` agent, and the main thread has no `agent_id`
key at all, so a router's own append resolves to the empty caller and is
refused. Prose in `record-extraction/SKILL.md` (since retired) stopped being the only mitigation.

What is still open is one call earlier, and it is not a `research_append`
problem: `owner_denied` inspects only `research_append`, so `materialize_facts`
called with no `personId` mints a brand-new tree person and reaches this lane's
work without passing the section check. `docs/specs/schemas/ownership.json`
records the same limit on its `person_evidence` row, and ADR-0009's first
`same_person` constraint makes the same point — an append-time gate is not the
enforcement point for identity.

One behavior *does* surface for `extraction_append`: the sources-without-
assertions nudge (§5.1) fires whenever a call leaves ≥3 sources and zero
assertions, including calls made through `extraction_append` — which is
why its message names no write tool.

`match_score` also remains fabricable by `person-evidence` itself. It is not
derivable at the tool boundary: `same_person`'s tree side is a hand-curated
"record-sized" slice, and a *thin* subject — a stub carrying little more than a
name — scores near zero against everything, since the match engine scores on
document content. (That is a content signal, not an id artifact: an ARK-less or
locally-minted person is scorable, measured at `0.9999484` against a `0.999967`
control.) The *value* therefore cannot be validated here; what can be is its **presence**, which was the warn-only advisory
`personEvidenceScoreWarnings` (alongside `personEvidenceInvariants`) decided
2026-08-01. That advisory was removed on 2026-09-24, when the
refusal described below replaced it; the symbol no longer exists. That decision
supersedes an earlier reading of this paragraph as "the lever is eval/rubric,
not tooling" — it explicitly concedes that a present `match_score` does not
prove `same_person` ran, and takes the presence check anyway rather than
over-engineering past it.

**"Do not over-engineer past this" was overturned by the lead on 2026-09-07,
and half the replacement has shipped.** `same_person` now records every score
it computes to `results/.scores/`, host-side, keyed by (record, assertion, tree
person) — so an attestation that a call happened does exist, and it is not
caller-fabricable, because the payload never round-trips through the model
(`same-person-tool-spec.md`, "The recorded score"). **The other half shipped on 2026-09-24.** This tool now requires
the attestation: a `person_evidence` append for a reachable persona is refused
unless `results/.scores/` records a score for that pairing. So the paragraph
above no longer describes `research_append`, and "do not over-engineer past
this" is spent — it described a world where the only evidence was a number the
caller supplied.

Five caveats the implementation carries rather than hides. **A circular pairing
is only detectable when the minted person carries a source ref.** The walk needs
one, and `tree_edit add_person` mints without one (274 of 711 run-added corpus
persons, 38%), so on that route the tool cannot tell a circular pairing from an
ordinary one: it refuses the fabricated score and then names `same_person` as
the remedy, which for a stub minted out of that very persona is the circular
call `agents/person-evidence.md` forbids -- and the resulting attestation is
accepted, because the gate checks that a call happened, not that it was
legitimate. The refusal text now names leaving `match_score` null as an equally
legal answer, but that is prose, not a mechanism: it is the lane-4 escape, and
lane-4 doctrine says prose will not always hold. Widening the walk to ref-less
persons is NOT the fix and was measured and refuted: it would exempt a further
1,131 links. **A second-party link
whose party the record holds no persona for is refused with no way to satisfy
it.** `personaReachable` keys on the ASSERTION, so both links of a two-party
assertion inherit its reachability, while `same_person` refuses that party with
"record holds no persona for that party, leave match_score null and say so" --
which this gate then refuses. Whether a persona exists for a given party is not
decidable from the project documents (the record's `persons[]` is not in
`research.json`), so it fails ADR-0011's first question and cannot be fixed by
widening the precondition. Closing it properly needs `same_person` to persist a
negative verdict the writer can read, which is a new concept and is not in this
change. **The gate binds the
attestation's presence for the pairing, not the value written against it**: an
agent that genuinely called `same_person` and then wrote a different number is
not caught here, and `research-append.test.ts` pins that rather than leaving it
implied. Value-binding is a separate decision and was not taken. The score TTL question
is still unanswered, and the gate ships on option A, "a score recorded in an
earlier session still counts", which the card marks recommended; option B is no
longer reachable from what PR A stored, because `RecordedMatchScore` keeps
`computed` but nothing describing the tree person at score time. And the record
is **not yet unforgeable**: `guard_project_files.py` protects three filenames by
basename and `results/.scores/` is not among them, so the residual surface is
the desktop `.mcpb` main thread and the Cowork main thread. The agent itself has
no `Write`. See `same-person-tool-spec.md`, "The recorded score".

### 11.5 Debug holds — a probe seam, not a feature

Two environment variables, `GENEALOGY_DEBUG_HOLD_BEFORE_COMMIT_MS` and
`GENEALOGY_DEBUG_HOLD_AFTER_COMMIT_MS`, pause an **`extraction_append`** call for
that many milliseconds just before its atomic write and just after it (before the
result returns). They exist for the P1 cross-process resume probe
(`apps/server/dev/p1/`, `docs/plan/search-agent-prototype.md`), which needs to kill a
worker between a delegated extraction's validate and its commit, and between its
commit and its `tool_result`. They are the only environment variables a tool
reads — everything else a tool uses is config-only (CLAUDE.md, "Secrets/config
convention"; the hosted entrypoint's own environment reads are listed in
`image-transcribe-tool-spec.md` §6.5) — and they ship in the `.mcpb`, so the
contract is pinned by `tests/tools/extraction-append.test.ts` ("debug holds"):
unset, `0`, empty or a non-numeric value is inert; `research_append` is never held
whatever the value; a set value on `extraction_append` waits on both sides of the
commit. Nothing else may act on them.

The hosted entrypoint (`build/http.js`) names them at start-up: when either is set
to a non-empty value it prints one stderr line, `debug holds set (never in
production): <NAME>="<value>"[, …]`, before it listens, so a hold left on a
deployed tool server shows in its logs; with neither set it prints nothing. The
names come from `src/debug-holds.ts` (`DEBUG_HOLD_ENV`), which
`tests/http/debug-holds.test.ts` holds to the names this file reads.

A hold must stay under the calling MCP client's request timeout, because the server
still commits when the hold ends: a client that has already timed the call out
reports a committed write as a failure and the agent retries it (D17, 2026-09-23,
when the prototype worker sent no timeout and the CLI cut the call at 60,013 ms). The
prototype worker now sends `timeout: MCP_HTTP_TIMEOUT_MS` = 1,800,000 ms on its http
server entry (`apps/server/proto/worker/options.py`), so on that path the bound is
30 minutes; an http server entry that sets no timeout still has the CLI's 60 s. A hold
is never set in production: the Beanstalk packaging guard refuses any
`GENEALOGY_DEBUG_*` variable in an `eb-web`, `eb-worker` or `eb-tools` template
(`DEV_PREFIXES`, `scripts/eb_bundles/layout.py`).

### 11.6 Extractor mode — a FamilySearch record extracted in code

> **Removed:** the `logEntryId` mode described in the next paragraph no longer
> exists. `extraction_append` now rejects `logEntryId`, `recordId` and `ops`, and
> takes only `recordIds`, `documents` or `absences`; the FamilySearch path is the
> `recordIds` batch below. The paragraph is kept as the record of how it worked.

Supplying `logEntryId` switched `extraction_append` out of the ops form: it
resolves the record from that log entry's sidecar, decides roles, the three
classification layers and every assertion **in code**, and persists the source
plus the assertions through the ordinary writer. Sending `logEntryId` and `ops`
together is refused naming both — they describe the same write from opposite
ends, and preferring one silently would make the ignored half invisible.

**Why code.** Measured over the committed e2e corpus: across repeat runs of one
fixture the model gives the same persona the same exact role only 62.9% of the
time (81.8% by role class), and disagrees with itself on `record_basis` 15.6%,
`informant_proximity` 22.6% and `information_quality` 21.4%. Code is identical
every time.

**The input must be a LIVE `record_read` sidecar.** `record_read` returns early
through `readFromSidecar` whenever `resultsRef` is supplied, and that path stages
nothing; only the live branch stages. And a `record_search` response populates
`fields[]` for the **searched persona only** — every co-resident comes back with
names and facts and nothing else, measured 1-of-6, 1-of-8 and 1-of-4 across three
census collections against 6/6, 8/8 and 4/4 from the raw `record_read` body. A
search sidecar therefore cannot feed a per-person role rule. Evidence:
`packages/engine/mcp-server/dev/probe-census-persona-fields.ts`.

**What that costs, stated rather than assumed.** Requiring a live read adds one
FamilySearch round trip per record that a search had already returned. What it
removes is a `record-extractor` spawn: about 136 s per document, 82% of it model
reasoning, and 2.10 spawns per run across the committed corpus. The trade is
heavily favourable — a round trip against an episode — but it is a real addition
on a card whose warrant is turns and latency, and a reader should see both
numbers rather than only the saving.

#### The batch call shape (lead, 2026-09-29): `recordIds` and `absences`

The FamilySearch path is **one call**: `extraction_append({ projectPath,
recordIds, questionIds?, absentPersons? })`. It replaces the three-turn
`record_read` → `research_log_append` → `extraction_append` sequence. The
`logEntryId` mode above was its predecessor and has been removed, together with
the `record-extraction` skill that called it.

In order:

1. **Resend skip, first.** Before any read or log write, each id is looked up
   by `sourceIdsForRecordIds`. A record is one record whichever persona's ARK
   requested it: a record is extracted under the ARK of the persona that asked
   for it, so the father in a baptism and the child name it by two ids. Each
   requested id is therefore first widened to every `persons[].ark` of a
   `record_read` sidecar that lists it, and the widened set is looked up. A
   record found through any of its persona ARKs is skipped and named. A reused
   hint's record has no sidecar, so it is matched on its own id only. A record
   that owns an uncited entry — an accepted hint (step 4) or an earlier read of
   it (step 2) — is skipped only on its own id, never through another persona's
   ARK: skipped, that entry stays uncited, and the router sends the record back
   to extraction on every pass.
   **A question claims a record extracted before it existed** (lead,
   2026-10-20). When the call carries `questionIds`, every assertion of the
   skipped record gains the ids it lacks in `extracted_for_question_ids`:
   - the new ids are appended to the stored ones, and none is ever removed;
   - the summary reads "already extracted as <src>; tied to <q…>";
   - all the record's assertions go in one `research_append`.

   The update arm validates the merged entry, so an assertion written before a
   later rule can refuse that write. Each assertion is then tried alone, and the
   ones still refused are named in `warnings`.
2. **Reuse an earlier read.** A record nothing has extracted yet, whose latest
   uncited `record_read` entry still has a sidecar holding it, is not read
   again: its sidecar is extracted and its entry cited, and no second entry is
   logged. A census row is reused only when it carries `indexFields`, which an
   older read did not stage. Any doubt about the sidecar falls back to a live
   read. An accepted hint (step 4) keeps precedence.
3. **Reads,** in parallel, through `record_read`'s own live code with
   `projectPath`, so staging is identical. A read that errors, or returns
   `staged: null`, is reported and skipped; the others proceed.
   **Household skip.** Step 1 widens an id only by sidecars already logged,
   so it cannot see a member of a record extracted under an accepted hint
   (which keeps no sidecar), or two members of one record read in the same
   call. After the read, the staged record's persona ARKs (every
   `persons[].ark`) go through the same `sourceIdsForRecordIds`; a hit is
   skipped as "already extracted as src_NNN (same household)" and tied to the
   call's questions as step 1 ties a resend. Within one call, a record whose
   own ARK is among an earlier record's persona ARKs (or the reverse) is that
   record's duplicate: it is not logged, and takes the earlier record's result —
   `already_extracted` with its source, or `refused` when that one was not
   written. A record with no persona ARKs is never grouped. A record that owns
   an uncited entry (an accepted hint or a reused read) is never skipped, so
   that entry is cited, and it leads its household within the call wherever it
   is listed. A skipped
   record's staged file is not logged and ages out.
4. **One `research_log_append` batch** logs every fresh read (`tool: "record_read"`),
   finalizing each staged file into its sidecar. A record an accepted
   FamilySearch hint already logged is the exception: the
   positive `person_record_matches` entry naming its ark, which no assertion
   cites yet, is the record's own log entry. The record is still read and
   staged, but no second `record_read` entry is written; the source and
   assertions cite the hint's `logId`. The assertions keep their
   `record_persona_id`: the hint's entry stages nothing, so `extraction_append`
   passes `research_append` the internal `hintReads` option (hint `logId` →
   this call's staged read), and D2 verifies each persona id against that read
   as it would against a sidecar (§3.5) — refusing one it cannot verify,
   including when the staged read is missing or unreadable. As for a fresh read,
   a multi-persona, multi-role batch with an id-less party is refused rather
   than auto-filled. The document validator (D5) accepts a persona id under an
   accepted hint's entry when the assertion's `record_id` is the hinted record,
   which is the part it can still re-check. Hint assertions written by an earlier
   build keep a null persona id and need a score per assertion. A rejected hint, a hint for another record, and a
   hint an assertion already cites are not reused. Without this the hint's
   entry would never be referenced by an assertion, and the router's
   "log entry with no assertion referencing it" row would send the record back
   to extraction on every pass.
5. **One `research_append` call per record.** `research_append` accepts exactly
   one sources append per call, so there is no batch-wide write. A refusal on
   record *k* leaves the records before it written; the resend skip makes a
   corrected resend of the whole batch safe.
6. **Complete the plan item** (decided by the lead 2026-10-19
   and 2026-10-20). For every record the call extracted or found already
   extracted, an `in_progress` item on an active plan becomes `completed` once
   **any** of its plan-tied positive or partial `record_search` or
   `fulltext_search` entries lists that record in its sidecar
   (`results[].recordId`, or a full-text hit's `results[].id`), under any of its
   persona ARKs (step 1's widening).
   - **Why ANY.** "Every entry" left 124 of 617 previously-completed
     FamilySearch items stuck on the 2026-10-19 corpus probe, and one
     extraction already puts "the plan item's evidence in hand" (lead,
     2026-08-23).
   - **Why it is read off the saved results.** That covers a fresh read, a
     reused read, a re-send, and a record two items both found.
   - **`record_search` and `fulltext_search` sidecars.** A full-text hit is
     extracted under its own id (§11.7), so its search lists it by `id`
     (Richard, 2026-10-28).
   - **Each item is its own write**, because one refused item fails a whole
     batch. A refusal (for example, capture-pending on an item whose latest
     entry is an uncaptured external hand-off) is reported in
     `planItems.errors` and never fails the extraction.
   - Items that are nil-only, `planned`, already terminal, or on a plan that is
     not active are untouched.

`absentPersons` entries carry a `recordId`, naming the record the person was
expected on.

**`absences`** records people a search expected and did not find, when there is
no record to extract (genealogist ruling, 2026-09-30). Each entry is
`{ collection, place?, name, note?, logEntryId, questionIds?, repository?,
sourceClassification? }`. The nil search's log entry must already exist and is
not written again.

`sourceClassification` says what was searched (genealogist ruling,
2026-09-30, option B): `derivative` (the default) for an index search, and
`original` when the page images themselves were browsed, which is stronger
negative evidence.

Each nil search is **its own source**: the assertion's `record_id` is
`<collection> [<logEntryId>]`. §3.4.1's reuse detection keys on `record_id`,
so keyed on the collection alone, an index search and a later image browse
would merge, and the second would overwrite the first's classification. One
log entry given two classifications is refused.

Code writes one source per (collection, log entry), and one negative
assertion per person with the fixed classification a negative always takes:
`record_role: "absent"`, `record_basis: "absent"`, informant "the researcher"
at `researcher`, `indeterminate`.

**Return:** `{ ok, records: [{ recordId, status, srcId?, logId?, summary,
errors?, warnings? }], planItems?: { completed, errors? } }`. `planItems` is
present only when step 6 completed or tried to complete an item. `status` is one of `extracted`, `already_extracted`,
`read_failed` or `refused`. `summary` is written by code (`summarizeExtraction`)
for the caller to relay verbatim. It covers what the record is; its event date
and place; each person by role, with the facts written about them; computed
values marked; parent-birthplace claims labelled with how many lines state
them; a differently-surnamed household head as a lead; notes; and a count of
defaulted classifications. `ok` is true when at least one record was extracted
or found already extracted.

A record that could not be read is `read_failed`, its summary carrying the full
cause (`describeFetchError`, so the socket error is named, not the bare "fetch
failed"), and person mode's summary names it: a thomas-hanrahan-marriage e2e run on
2026-11-16, whose log was not kept, lost three of the five records attached to its
subject and his relationships to a network blip, and person mode answered `ok`
without naming them. `record_read` retries a passing failure itself (its spec, §3).
When the failure was a passing one that outlasted those retries (Node's `fetch
failed`, a timeout, or `record_read`'s `FamilySearch recapi error: 5xx`), the
summary says that calling again with the same `personId` retries it, which writes
nothing twice; for any other (a refusal, a rate limit, a rejected token, a missing
record, a staging fault) it says the record's summary gives the cause and what, if
anything, to do before calling again: a rate limit's says to wait, a rejected
token's to log in, and a missing record's nothing.

The reader is injected (`runExtractionAppend(input, deps, principal)`), so the
eval harness can serve `record_read` fixtures. It is a function parameter, not
a schema field, so no model can reach it.

#### The census relationship-column year table

| Jurisdiction | Schedule states a relationship from |
|---|---|
| United States | **1880** |
| England and Wales | **1851** |

Hard-coded, by lead ruling 2026-09-27, and decided from jurisdiction and year —
**never** from whether `PR_RELATIONSHIP_TO_HEAD` is populated. A jurisdiction not
in the table returns `null`, and the caller treats relationships as unstated,
which withholds assertions rather than inventing them.

Reading the field's presence instead is not a near-miss, it is wrong on a real
and common record: the **1870 US census has no relationship column, yet the
FamilySearch index supplies `PR_RELATIONSHIP_TO_HEAD="Head"` on 8 of 8 probed
records**. A presence-keyed rule would call 1870 a stated-relationship census and
emit parent-child assertions the schedule never made. The converse is equally
real — a blank indexer cell on one person of an 1880 household looks identical to
a schedule with no column.

Corroborated where the table does apply, one household per collection: the field
is on 6/6 US-1880 personas, 4/4 E&W-1861, and 0/8 US-1850. The boundary years the
table actually turns on — E&W 1851, E&W 1841, and 1880 from the 1870 side — rest
on the ruling, not on that probe, which read 1861 and not 1851.

#### Roles

Per household, grouped by `SOURCE_HOUSEHOLD_ID_ORIG` — a record can hold more
than one — and ordered by `FS_SORT_KEY`, then `SOURCE_PERSON_NBR_ORIG`, then
`PR_EXT_LINE_NBR_ORIG`, then array order.

`FS_SORT_KEY` is the ordering key and `SOURCE_PERSON_NBR` is not, though the
latter is the obvious candidate: it is **absent on US 1850 and E&W 1861**, which
are exactly the no-relationship-column schedules the positional rule exists for.
The sort key was present on 24/24 probed households and ends in a zero-padded
person ordinal matching `SOURCE_PERSON_NBR_ORIG` wherever both exist. **The sort
was never observed to differ from array order** (0 of 24); it is kept because the
issue reports array order is sometimes scrambled, which that sample neither
reproduces nor refutes.

- **Census WITH the column** — read the stated relation: Head/Self →
  `head_of_household`, Wife → `wife`, Son/Daughter → `child_N`, Boarder →
  `boarder_N`, otherwise the stated relation, numbered.
- **Census WITHOUT the column** — first in order is `head_of_household`; the next
  adult of the opposite sex sharing the head's surname with a plausible age gap is
  `wife`; later persons with the head's surname young enough to be the couple's
  are `child_N`; everyone else is `household_member_N`. The same tokens a later
  census states, per the 2026-09-27 ruling. "First is the head" is measured, not
  assumed: where a probed record stated a Head at all, it was the sort-first
  person in 8 of 8 households.
- **Marriage** — the Couple edge **carrying the Marriage fact** is the marrying
  pair (a marriage record routinely states the parents' marriages too, and the
  parents' edge is often listed first); their ParentChild edges give
  `father_of_groom` and siblings of that form; everyone else `witness_N`.
- **Death / burial** — principal → `deceased`; parents and grandparents from
  edges; everyone else `other_N`.
- **Birth / christening** — principal → `child`; parents and grandparents from
  edges; everyone else `other_N`.
- **Draft registration** — principal → `registrant`.

`record_role` is an **open** enum, so these need no closed-enum migration; the
`record_role_recommended` description lists them.

#### Relationship assertions

A census's relationship claims come from the **stated column** or from nowhere.
Its `relationships[]` edges are the indexer's reading of household position —
the same inference the positional rule makes — so **no census persists an edge**.
Pre-1880 that is the no-relationship-assertion rule verbatim; on an 1880 record it stops
the stated tie and the inferred edge being written twice for one marriage.

Every relationship assertion carries `structured_value.related_person_role`, or
`materialize_facts`' persona arm cannot corroborate it, and a
`relationship_type` naming the **record subject's own** role — the direction
§5's relationship row enforces.

The extractor **never** emits the literal `record_role: "absent"`. Negative
evidence is a claim about a person the record does not contain, which no document
can supply; the caller passes `absentPersons` and those entries are built from it.

#### Classification

Keyed on record type × role family × fact class, and on a marriage record the
fact type too. The table was built by reading the unit fixtures'
`expected_classifications` cells, so agreement with those cells states internal
consistency, not predictive accuracy.

| Record type | Fact class | informant | proximity | quality |
|---|---|---|---|---|
| census | residence / the census event | census enumerator | `witness` | `primary` |
| census | everything else | unknown household member | `household_member` | `indeterminate` |
| census | a parent's birthplace, from the parent-birthplace columns (see below) | unknown household member | `household_member` | `secondary` |
| marriage | a party's own facts (name, sex, marital status, occupation, residence, the marriage, "spouse of" the other party) | the party | `self` | `primary` |
| marriage | a party's birth date, birthplace, age and christening or baptism; their "child of" relationship; every fact of a parent role | the party | `self` | `secondary` |
| marriage | a witness's facts | the witness | `witness` | `primary` |
| death | the death event | the certifying official | `official_duty` | `primary` |
| death | the cause of death, and the last illness's duration | the certifying physician | `official_duty` | `primary` |
| death | the decedent's biography | the personal informant | `family_not_present` | `secondary` |
| burial, church register | the burial event | the officiant | `official_duty` | `primary` |
| burial, church register | everything else | unknown | `unknown` | `indeterminate` |
| burial, cemetery or grave index | anything | unknown | `unknown` | `indeterminate` |
| christening | the christening event | the officiant | `official_duty` | `primary` |
| christening | a godparent's or sponsor's facts (any non-family party) | the officiant | `official_duty` | `primary` |
| christening | everything else | the presenting parent | `household_member` | `primary` |
| birth | anything, the birth included | the informant (usually a parent) | `household_member` | `primary` |
| birth, delayed (title says "Delayed") | anything | the informant | `household_member` | `secondary` |
| **anything else** | **anything** | **unknown** | **`unknown`** | **`indeterminate`** |

**Parent-birthplace columns** (genealogist ruling, 2026-09-30). A census with a
relationship column also carries "father's birthplace" and "mother's
birthplace" on each person's line. These are written **only when that parent
is in the household**, as a birth-place assertion on the parent's own persona.
They are always `secondary`, because no household respondent could have
witnessed a parent's birth. The parent is matched from the stated relation
alone:

- a son or daughter of the head: the head, or the head's spouse, by sex;
- the head: the member stated "father" or "mother";
- the head's wife: the member stated "father-in-law" or "mother-in-law".

Anyone else (grandchild, stepchild, boarder) writes nothing. So does a parent
who is missing or matched more than once, and the summary says how many
columns went unwritten. Identical claims about one parent collapse into **one**
assertion, which names how many lines state it: repeated cells from one
respondent are one piece of evidence. The parent's own-line birthplace is still
written separately, so where the two disagree the record is seen disagreeing
with itself. The captured 1880 household does exactly that: its twelve children's
columns give the father's and mother's birthplaces the reverse way round from
the parents' own lines.

The burial rows are real rows, not the default, so neither is listed as a gap.
A cemetery or grave index names no informant at all (a funeral director is an
informant only on a death certificate that names one). On a church burial
register, the officiant recorded the burial they conducted, so the event is
theirs, as on the christening row (genealogist ruling, 2026-09-29). The two are
told apart by collection title, in `burialSourceKind`: cemetery words win, then
church words (`church`, `catholic`, `parish`, `diocese`, `Kirchenbücher`,
`Burials`, …), and a title matching neither is read as an index, since `unknown`
claims less. Over the 20 burial-typed scorer-corpus records, that gives 12
indexes (Find a Grave 11, Chile Cemetery Records 1) and 8 registers.
A record carrying **both** a Death and a Burial fact is typed by its collection
title, because both shapes are common: a burial index states the death date, and
a death certificate states the burial. 20 of the 319 role-scorer corpus records
carry both. Find a Grave (11) and Norway Burials (2) are burial indexes, and NYC
and Texas Deaths are death records.

The census row is `household_member` and never `self` because a pre-1940 census
does not record who answered. The christening row is never `self` because a
christened infant cannot report.

The christening and birth rows are the genealogist's rulings (2026-09-30):

- **Birth vs christening.** A civil registrar recorded the birth but did not
  witness it, so a birth record's birth comes from its informant, not the
  official.
- **Godparents.** They are recorded by the officiant. Every non-family party on
  a christening takes that row, because the index does not label a godparent
  apart from a witness.
- **Delayed records.** A delayed birth record is recollection filed long after
  the birth, so it is `secondary`. It is told apart by its collection title.
  The scorer corpus holds no delayed title, so that match rests on the title
  alone.

**A defaulted row is named in the output.** Every assertion that took the last
row rather than a real one is listed in the result and echoed into
`validation.warnings`. This is load-bearing rather than tidy: `unknown` switches
off `contradictionIsCredible`, so a silently-defaulted row weakens a guard on
exactly the record types — probate, obituary, military — where the informant is
often knowable. About 10% of corpus assertions are on types with no row today;
genealogists add rows over time, and a missing one must show up.

**The medical section is the physician's** (genealogist ruling, 2026-09-30).
The law required the attending or examining physician to complete the cause of
death, so it takes their row even though the FamilySearch index rarely names
them. Everything else on the certificate stays the personal informant's.

`record_basis` is `stated` for anything the record puts in a field. The `inferred`
value on a birth is a year **range worked out from a stated age**, and because
FamilySearch folds the year and the birthplace into one `Birth` fact, the
extractor splits them: the place is its own `stated` assertion, the range its own
`inferred` one at `date_certainty: "approximate"`. They cannot share a basis.

**Which birth is a range (lead ruling, 2026-11-04).** One function,
`birthDecision` in `record-extract.ts`, decides it per person; `extraction_append`
(indexed records and text documents) and `record_read`'s `birthRanges` both call
it, so every source gets the same answer. The range is the event year less the
age, less one, to the event year less the age, written `Bet 1838 and 1839`.

| Birth on the record | Result |
|---|---|
| None, or place only | A birth assertion with the range, `inferred`, `approximate` |
| Indexed record: bare year or "abt." inside the range | The range replaces it, `inferred` |
| Text source: birth marked `computed`, bare year or `~1818` inside the range | The range replaces it, `inferred` |
| Indexed bare year outside the range, or a text birth not marked `computed` | Kept, no range |
| Full date, or month and year | Kept, no range |
| The principal's own birth on a birth or christening record | Kept, no range (genealogist ruling 2026-09-30) |

FamilySearch's bare birth year is usually the age restated (event year less age
exactly), so the table widens a year that merely restates the age and keeps one
the age does not explain. A year the record really states and the age happens to
match is widened too; that cost is accepted.

- **Age.** Whole years: "58 years, 4 months, 12 days" is 58, and a months-only or
  days-only age is 0. An approximate age ("about 60") or an unreadable one gives
  no range. Not `ageYears`, which reads "6 months" as 6. An indexed age is read
  from `PR_AGE` or `SP_AGE` (a marriage's second party carries the latter), else
  from the person's `age` fact.
- **Event year, indexed records:** the record's own event (census day, death,
  burial, marriage), from `eventDateFor`.
- **Event year, text sources, in order:** `census.year` on a census; the
  principal's event year where one is set; the record type's own event fact (a
  burial's is the burial, else the death); `source.created`, only when
  `documentForm` is `page_image` or `verbatim_transcript`. Nothing else: an
  obituary of a woman aged 68 whose only dated fact is a 1849 immigration gets no
  range. This is `DocumentMode.ageEventYear`, a field of its own so that
  `eventYear` and `eventType` keep steering classification alone.

Which birth years are otherwise computed, for a bare year the table keeps
(genealogist rulings, 2026-09-30):

- **A census:** a bare year (`1845`, `about 1845`) is computed. A date carrying a
  month (`January 1845`, from the 1900 schedule's month-and-year column) was
  written on the schedule, and is `stated`.
- **A death or burial record:** a bare birth year is computed from the age at
  death.
- **A marriage record:** a bare birth year is computed only where the party's age
  is on the record and the year is the marriage year less that age, give or take
  one. Otherwise it is `stated`: a register can record a year, and nothing shows
  this one is arithmetic.
- **A birth or christening record:** the date is the record's own event, and is
  `stated`.

**Couple events.** A FamilySearch marriage index carries the marriage on the
Couple relationship, not on either person. Each fact there is written once per
spouse, through the same rows as a persona fact.

**`source_classification` is `derivative`, always.** What was read is
FamilySearch's index of the record, not the schedule or register; `original`
would claim an examination that did not happen. A researcher who then reads the
page image has examined the original and may upgrade it — a later, evidenced
edit, not this tool's guess.

**`image_ark`.** A record that names its page gets that page's ARK on its source,
as `record_read` gives it. It is what joins the source to a read of the page
(§11.9). A record with no page gets no `image_ark`.

#### Return

`extraction`: the record type, `censusStatesRelationships` for a census, the
assertion count, the distinct roles assigned, and any notes. The caller never
sees the record, so reporting the extraction is its job and `results[]` alone
would say how many entries landed without saying what they say.

### 11.6.1 Re-extraction — correcting a wrong extraction (`reextract: true`)

Once an assertion is written wrong it used to stay: a resend was skipped, and
`research_append` refuses a caller's assertion edit (§5). `reextract: true`, beside
`recordIds` or `documents` (refused beside `personId` or `absences`, and refused when
not a boolean), extracts the record again and retires its old reading in the same
write (sentinel decided by Richard, 2026-10-27):

1. **Which assertions.** The live assertions whose `record_id` is the requested id
   itself, never widened to another persona's ARK or a household member. A record
   extracted only under another id is refused, naming that id. A record nothing
   extracted is an ordinary first extraction.
2. **Refused while in use, before any read or log.** If anything rests on one of them
   (the referrers in the §5 row), the record's outcome is `refused` and its summary
   names each referrer. A tree edge that rests on this record alone is to be removed
   first; one that also cites other evidence must not be, and the message says to ask
   the researcher. A `rejected_links` row cannot be removed, so it blocks for good.
   Other records in the call go ahead.
3. **The write.** The resend skip and the household skip do not fire. The record is
   read, logged and extracted as on a first pass, and §3.4.1 folds the sources op
   onto the existing source. In the same `research_append` call, each old assertion
   gets `superseded_by` naming the new assertion for the same person in the record
   (`record_persona_id`, else `record_role`) and the same canonical fact type, paired
   in order, or `"retracted"` with a `superseded_reason` when the new reading has no
   counterpart. A retirement update skips the content normalizers the update arm runs,
   so an assertion written before a later rule can still be retired. The referrers are
   checked again under the lock.
4. **The result.** The outcome carries `retired: [{ id, supersededBy }]`, and its
   summary counts the retired and retracted. When a retracted relationship claim's
   source `S` is cited by a tree person's name (a person `materialize_facts` minted as
   that claim's other party, which carries no assertion id), the call warns, naming
   the person.

### 11.7 Document mode — unindexed sources extracted in code

> **Status:** built.

§11.6 extracts FamilySearch records. Document mode runs **the same extractor** on
sources with no index: image transcriptions, full-text hits, external sites,
pasted prose. The `record-structurer` agent (`record-structurer-agent-spec.md`)
reads the text and builds one **document** per source. This tool validates each
document, turns it into an `ExtractDocument`, runs `extractRecord`, and writes
the result. Roles, the three classification layers, field expansion and the
census relationship doctrine are therefore one code path, indexed or not.

**One call per batch.** The agent sends every source it read in one call, and
the tool writes them all. Nothing calls `research_log_append` first: **this tool
writes the log entry** for each source, as it does on the FamilySearch path
(§11.6). It is a writer of the `log` section, with its row in
`docs/specs/schemas/ownership.json`.

**Entered on `documents`.** Sending `documents` together with `recordIds` (the
FamilySearch path), `absences`, or the older `logEntryId` / `ops` forms (which
the same merge removes) is refused, naming what was sent.

**Inline, not staged.** A model cannot stage a sidecar. `results_ref` is
host-written only (`finalizeStagedResults` in `results-staging.ts`), so each
document travels as a tool parameter.

#### Inputs

| Parameter | Required | Meaning |
|---|---|---|
| `documents` | yes | A non-empty list, one entry per source: `{ recordId, document, transcriptionRef?, imageFilename? }`. |
| `documents[].recordId` | yes | The `capture:<descriptive>`, `ancestry:<collection>:<id>` or ARK that identifies the source. |
| `documents[].document` | yes | The document below. |
| `documents[].transcriptionRef` | no | The `results/` ref of the `StagedTranscription` the agent read. A staged ref (`results/.staging/…`) is finalized into this source's log entry (`tool: "image_transcribe"`, `stagedResultsRef`). A staged ref whose page a log entry already consumed is cited under that entry, whatever its outcome, and nothing new is logged; one consumed by another tool refuses that document, as does one that is gone or holds another tool's file. A ref already finalized as `results/<log_id>.json` is cited under the `image_transcribe` log entry that names it, and nothing new is logged; a finalized ref no `image_transcribe` entry names refuses that document, so a search sidecar cannot be cited as a page. Two documents sharing one staged ref log it once and both cite that entry. Either way its `transcription` is copied into the source entry, so no model re-emits the page text. **A full-text hit** (Richard, 2026-10-28), `results/<log_id>.json#<hit id>` (a `ref` from `sidecar_read`'s `#hits`), is cited under the logged `fulltext_search` entry whose `results_ref` is the part before `#`, and nothing new is logged; a held `results/.staging/…#<hit id>` ref is cited the same way once its search is logged; the hit's `textDocument` is copied as the `transcription`, the source's `url` defaults to the hit's `sourceUrl`, and no `image_filename` is written. That document is refused when the search is still staged (log the search first), the base is not a logged `fulltext_search`, the hit is not in its results or carries no transcript, `recordId` is not the hit's id, or an earlier document in the call cites the same hit: one document per hit. |
| `documents[].imageFilename` | no | `image_transcribe`'s `imageRef`, relayed. The source's `image_filename` comes from the staged transcription's `image_ref` when `transcriptionRef` is set and that row has one, which wins over this value; otherwise this is written, except for a full-text hit `transcriptionRef`, which writes no `image_filename`. §5.4's warning still fires when a transcription lands without one. |
| `questionIds` | no | Stamped on every assertion in the batch, as in §11.6. |
| `absentPersons` | no | Expected-but-absent persons, keyed by `recordId`, as in §11.6. They join the document's own `absentPersons`. |

A source with no `transcriptionRef` (pasted prose, PDF text, external-site text)
is logged `tool: "user_provided"` with no sidecar.

**Validated before any write.** Every document is validated before anything is
written: one malformed document refuses the call, naming its index and JSON
path, and writes nothing. After validation, the writes are §11.6's. There is one
log batch, with one op per distinct staged ref, so documents for two entries on
one page share its log entry. Then there is one `research_append` per source, in
document order, so a refusal on document *k* leaves the earlier ones written.
Each staged ref is checked before the log batch, so one bad ref refuses its own
document and not the documents beside it. A document citing a logged page is
written even when the log batch beside it is refused. The resend skip (a `recordId` that already has
a source is skipped and named) makes a corrected resend of the whole batch
safe. It ties a re-sent document to the call's `questionIds`, and plan-item
completion runs afterwards, both as in §11.6.

#### The document

camelCase at the wire, like every tool parameter. The GedcomX-subset keys are
chosen to be single words (`type`, `date`, `place`, `value`, `given`,
`surname`, `gender`), so no key has a casing to get wrong.
`additionalProperties: false` at **every** level.

```
document: {
  recordType:   RecordType,            // closed: record-extract.ts's union, plus "obituary"
  recordLabel?: string,                // free text for the citation: "probate packet", "county history"
  documentForm: "page_image" | "verbatim_transcript" | "index_entry" | "abstract" | "compiled_work",
  census?:      { jurisdiction: string, year: number },   // required iff recordType is "census"
  source: {
    title: string, repository: string,
    creator?: string, created?: string, locator?: string, url?: string, notes?: string,
  },
  informant?:   { name: string, relation?: string },       // an informant the text NAMES
  persons: [{                          // IN SOURCE ORDER — array order is enumeration order
    id: string,                        // local only; relationships refer to it
    principal?: true,
    household?: string,                // census of 2+ persons: on every person, the family number the page gives, else its dwelling number, else "1", "2", … by household in page order
    names:  [{ given?: string, surname?: string,  // EVERY name the text gives, the one it shows first first;
               type?: "birth" | "married" | "nickname" | "also_known_as",  // only where the text says which
               uncertain?: true, note?: string }],  // each name is its own `name` assertion, its type in structured_value
    gender?: "male" | "female",
    statedRelation?: string,           // the text's own word: "son", "wife", "daughter-in-law", "consent signer", "neighbor"
    fatherBirthPlace?: string,         // a census's parent-birthplace columns, as written on this person's line
    motherBirthPlace?: string,
    facts:  [{
      type: string,                    // "birth", "death", "residence", "occupation", "age", "marital_status", …
      value?: string, date?: string, place?: string,
      computed?: ("value" | "date" | "place")[],   // which attributes the text does NOT give
      uncertain?: true,                // the reading is doubted: [?] stays in the value (added when absent); no layer changes
      note?: string,
    }],
  }],
  relationships?: [{ type: "couple" | "parent_child" | "sibling", person1: string, person2: string, note?: string }],
  absentPersons?: [{ name: string, factType?: string, note?: string }],
}
```

**This is a superset of a sidecar, not the same shape.** A sidecar has none of
`recordType`, `documentForm`, `census`, `computed`, `uncertain` or
`statedRelation`. It carries a collection title instead, and `SimplifiedFact`
has no stated/computed field. The adapter builds an `ExtractDocument` and
passes these fields to `extractRecord` **alongside** it, as a document-mode
options argument. The shape is never widened to fit them.

**`uncertain` reaches the value.** The flag puts a `[?]` the agent may have left
out into the stored assertion's `value`, once. For a name it is appended to the
surname (the given name when there is none). For a fact it is appended to the
assertion's value, which for a dated fact is the date, so the flag's marker never
reaches the `date` or `place`; a marker the agent typed into either stays where it
typed it. The summary does not print the flag's marker twice, and the calendar flag and the census surname
comparison read the value without it. The `person_evidence` `confident`
precondition above reads `value`, so a doubt the flag alone recorded would
otherwise never reach it.

**What the document cannot say** is the reason it exists. It has no key for
`record_role`, `record_basis`, `informant_proximity`, `information_quality`,
`informant`, `source_classification` or `record_persona_id`, so a model that
tries to classify is refused by the schema. It is not left to a prompt.

#### Validation — reject, write nothing

`{ ok: false, errors }` names the JSON path, as the ops form does. It refuses:

- any unknown key, at any depth — the classification fields above included;
- `recordType` or `documentForm` outside its enum;
- `recordType: "census"` without `census`, or `census` on anything else;
- a census of two or more persons on which any person lacks a non-empty string `household`, naming those persons;
- a person with no `names[0]`, or a name with neither `given` nor `surname`;
- a relationship naming an `id` not in `persons`, or naming one person twice;
- a `computed` entry naming an attribute the fact does not carry;
- an empty `persons`.

**`household` on a census (2026-11-26).** Roles are assigned per household, and the record-structurer run
`v6_2026-11-25_15-46-42` (run 0) sent a two-dwelling 1860 page with no `household` on any of its eight
persons, so the second dwelling's head was written as `household_member_4` of the first; every person of a
census of two or more therefore needs it, not only where some carry it, while a one-person census is exempt.
The rule checks only that each value is there: a page of two families sent under one number is not refused.

#### What code decides from the document

| Decision | From | Rule |
|---|---|---|
| record type | `recordType` | Taken as given. `detectRecordType` is not run: there is no collection title to read. |
| census column | `census.jurisdiction`, `census.year` | `censusStatedRelationships`, unchanged. When the table says the schedule had no column, every `statedRelation` is **ignored and named in `notes`**. A model cannot bring a relationship in through a column the schedule did not have. |
| order | array order of `persons` | Replaces `FS_SORT_KEY`. |
| roles | `recordType`, `principal`, `statedRelation`, relationships | §11.6's rules. Where those name a party only as `other_N` or `witness_N`, a `statedRelation` is mapped through `roleFromRelationship` instead: `son_in_law_1`, `consent_signer_1`, `neighbor_1`. An `obituary` principal is `deceased`. |
| land and probate roles | `statedRelation`, `couple` edges, facts | **Land:** a party's `statedRelation` is their part in the deed, the principal's included: grantor → `grantor_N`; grantee → `grantee` (`grantee_N` if several); witness and officer words fall through to the row above. A spouse word with a `couple` edge to a grantor is `grantor_N` (a wife releasing dower); to a grantee, a grantee. Position and `principal` choose no land role in document mode. A land document with no grantor or no grantee is **refused** before anything is written. **Probate:** the decedent or testator is the party carrying the `probate` fact, else a will fact (`will`, `will_execution`, `testament`, `will_proved`), else a death fact (`death`, `burial`); where several carry one, a flagged principal breaks the tie, then the first in order. Court facts (`letters_of_administration`, `administration`) are not carriers — letters are granted to the administrator — while `will_proved` is, because a will is proved for the decedent. **When no party carries any of those facts, no party is the decedent or testator:** the flagged principal and the order of the parties choose no probate role, every party takes its stated relation (so a party stated "son" is `child_1`), and the extraction summary carries a note saying the tool chose no testator or decedent and each party takes its own stated relation (so a party stated "testator" is `testator_1`, which the note does not contradict). A full-text will excerpt cannot name a testator it does not contain, and refusing it would leave the agent no way to write the evidence it does carry. A document is still **refused** when the party the two pre-write guards check — the carrier, else the flagged principal, else the first in order — is stated as administrator, administratrix, executor or executrix. Those guards say two different things: with a carrier, that the party would be written as the decedent, which is true; with none, that the document does not say whose estate this is, which is what is actually wrong. Neither names a role nobody is written as. |
| couples | `relationships`, `statedRelation` | On a `land` or `probate` document a `couple` is **refused** unless one of its two parties has a spouse-word `statedRelation` (wife, husband, widow, widower, spouse; not "wife's mother" or "daughter-in-law"). Scoped to these two types: an obituary sends "John (Mary) Smith" as a couple with no spouse word, and marriage and newspaper principals carry no `statedRelation`. The indexed land path stays positional. |
| roles against the transcription | `transcriptionRef`, `statedRelation` | On a `land` or `probate` document that carries a `transcriptionRef`, the tool reads the staged text and **refuses** a label a phrase contradicts, quoting it. Precision over recall: a wrong refusal leaves the agent no way to write the deed, so a missed refusal is the accepted direction. **Land:** "Know ye / Know all men by these presents that [I/we] ___" names the grantor (refused when a named party is labelled grantee, witness or officer and none is the grantor). "paid by ___", with only the filler words "to me, me, in hand, at, or, before, the, ensealing, and, delivery, of, these, presents, hereof" between (up to ten, any order), names the payer; it is consulted **only when no "Know ye" phrase names a party labelled grantor**, and it is not read when the word just before "paid" is be/been/is/are/was/were (so "borne and paid by" and "being paid by" are still read). A payer labelled grantor, witness or officer is refused. "in presence of ___", read to the end of its own line, names witnesses (refused when labelled grantor or grantee); a party the grantor or payer phrase already names is never read as a witness. Officers (justice of the peace, register, notary, clerk) count as witnesses for these checks. **Probate:** "___ Administrator [or Administratrix] on/of the Estate of ___"; refused when the person named as administrator, read as the name directly before the phrase, is the chosen decedent. A caption that puts "of <place>" or "Esq." between the name and the phrase is not read: reaching back over it reads the decedent's own caption. Names are read as a strict list of capitalized words (2-4 per name, split by a comma, "and" or "&"; a ";" or ":" ends the list; clause-opening words such as Whereas and That are not names); a name matching no party or more than one (a father and son, Johnson and Johnston) is dropped, and a phrase left with no name counts for nothing. A formula matched more than once refuses only when every occurrence that names a party contradicts. **Silent** on every other form ("unto", "received", indentures "between X of the one part", abstracts, recording certificates), and on an unreadable transcription; the check runs before anything is logged. Edit-distance-one drift is allowed for words of five letters or more, and a clerk's given-name abbreviation (Jno., Wm., Thos., Chas., Geo., Jas., Robt., Saml., Benj.) reads as the full name. The probate administrator is read on the phrase's own line only. **Known limits:** a pasted-text document (inline text, no `transcriptionRef`) is unchecked; a page whose OCR puts a glyph between "in presence of" and the names reads no witnesses; a signer on the same line as the witnesses, in a form with no "Know ye" or "paid by" phrase naming them, is read as a witness (a signature block on the lines below is not); a neighbouring deed's grantor listed as a party can switch the swapped-label refusal off; a form with no "Know ye" phrase whose tax or mortgage clause says "paid by" the grantor can still be refused; on a page holding two deeds in a chain of title, a grantor whose short given name the OCR drifts (Ely / Eli) loses its own phrase, so the next deed's grantor phrase refuses the correct labels. |
| `record_basis` | `computed`, the age | `inferred` for a computed attribute, `stated` otherwise. A fact whose attributes differ in mark is **split**, one assertion per group. This is §11.6's birth split, now keyed on the mark and no longer on record type. A stated age also turns a computed birth year inside its range into the range, or adds one where no birth is written (§11.6, "Which birth is a range"): `inferred`. |
| `date_certainty` | `computed` includes `date`; an age-derived range | `approximate`. |
| information layer | the §11.6 table | The table keyed on record type × role family × fact class, with one document-only override: `informant.name`, when present, replaces the table's generic informant string. **`uncertain` changes no classification** (genealogist ruling, 2026-09-30): information quality measures what the informant knew, not how well the page was read. The doubt stays in the `[?]` in the value and in `informant_bias_notes`. |
| `informant_bias_notes` | `note` | Copied verbatim. |
| `source_classification` | `documentForm` | `compiled_work` → `authored`. **Everything else → `derivative`** (genealogist ruling, 2026-09-30). A transcript someone else made is a step from the original and can carry copying errors. A page image reaches this path only as a machine transcription, `image_transcribe`'s or a full-text hit's, which can misread. `documentForm` is still recorded in the source's `notes` (e.g. "read from a machine transcription of the page image"), so it is clear what was examined; a full-text hit's `notes` read "read from FamilySearch's full-text machine transcription of the page image" instead. Nothing on this path is `original`. |
| relationship assertions | `relationships` | §11.6's arms, plus `sibling`. Census: none from edges, as §11.6. |
| `record_persona_id` | — | **Never set.** Local ids name nothing outside the document. |
| negative evidence | both `absentPersons` lists | Merged. The caller's entries come first, and duplicates by `name` are dropped. |

#### Classification rows this path adds

The §11.6 table gains the rows this path needs. They are code and ship with it,
and no genealogist sign-off gates them.

| Record type | Fact class | informant | proximity | quality |
|---|---|---|---|---|
| obituary | **recent family knowledge:** the decedent's name, the death date and place, residence at death, the funeral and burial (date, place, cemetery), the surviving spouse's name, and each survivor's name and residence | the obituary's author (usually unnamed family) | `household_member` | `indeterminate` |
| obituary | **life history:** birth, parents, the marriage date, occupation, military service, church membership | the obituary's author | `family_not_present` | `secondary` |
| probate | **the will's own statements**: the testator's relationships to heirs, heirs' names, residence, bequests | the testator | `self` | `primary` |
| probate | the will's execution (signing date and place) and the witnesses' names | the witnesses | `witness` | `primary` |
| probate | the court's acts: will proved, letters granted, date and court | the court clerk | `official_duty` | `primary` |
| probate | a petition's or administration's statement of the death (date, place) | the petitioner (executor or administrator) | `household_member` | `indeterminate` |
| probate | heirs named in an intestate petition | the petitioner | `household_member` | `primary` |
| land | **a grantor's own statements:** their name, sex, residence, marital status, the relationships they state ("Mary my wife"), and the conveyance itself (date, place, consideration, land, and each party's part in it) | the grantor | `self` | `primary` |
| land | **the grantee's, and any other party's, name and sex** | the grantor | `self` | `primary` |
| land | the grantee's, and any other party's, **residence** | the grantor | `self` | `indeterminate` |
| land | the witnesses' names, sex and presence | the witnesses | `witness` | `primary` |
| land | the acknowledging officer (justice of the peace) and the register's recording: the officer's name, sex and part, and the acknowledgment and recording date and place | the officer | `official_duty` | `primary` |
| land | **beyond the transaction:** anyone's age, birthplace or birth, a decedent's death ("late of X, deceased"), a non-grantor's stated relationship, a grantor's occupation | the grantor | `family_not_present` | `secondary` |
| newspaper announcement | **the announced event and its people**: the principals' names and residences, the date and place, officiant, attendants and guests, the parents' names | the announcement's submitter (usually unnamed family) | `household_member` | `indeterminate` |
| newspaper announcement | **life history**: the principals' birthplaces and birth dates, education, occupations, earlier residences | the announcement's submitter | `family_not_present` | `secondary` |

When `informant.name` is present it replaces the generic informant string, as
on every row.

The newspaper-announcement rows (birth, engagement, wedding and anniversary
notices; obituaries have their own) are the genealogist's ruling (2026-09-30),
following the obituary split. The parents' names sit with the event: the
submitting family knows them firsthand, as with a surviving spouse's name.
`newspaper_announcement` joins the `RecordType` union.

**Roles and obituary corners on this path** (genealogist ruling, 2026-09-30):

- **The principal's role:** `deceased` on an obituary. On probate, `testator`
  when the file holds a will and `decedent` when it is intestate — and
  **neither** when no party carries a `probate`, will (`will`, `will_execution`,
  `testament`, `will_proved`) or death (`death`, `burial`) fact, where
  every party takes its stated relation instead. On a
  newspaper announcement, the event's subject: `child` for a birth, `bride` /
  `groom` for an engagement or wedding, `husband` / `wife` for an
  anniversary, and `principal` otherwise. A pair event (marriage, engagement,
  anniversary) beats a birth, whatever the order of the facts and however many
  principals there are, so a wedding notice that gives the groom's birthplace is
  still a wedding. Among pair events, the one every principal carries wins, and
  then the first listed. When only one principal is marked, that principal's sole
  couple partner takes the other side, unless the text names that partner's
  relation (a late husband); a second couple partner never does.
- **Other parties' roles** come from `statedRelation` through
  `roleFromRelationship` (son → `child_N`, daughter-in-law →
  `daughter_in_law_N`, executor, `heir_N`, `witness_N`). A party the text
  gives no relation for is `other_N`.
- **A couple's parents** on a wedding, engagement or anniversary notice are
  named by side, as on an indexed marriage: `father_of_groom`,
  `mother_of_bride`, `father_of_husband`. Without it, two stated fathers were
  `father` and `father_1`, with nothing saying whose each was.
- **Obituary corners:** the decedent's residence at death is recent family
  knowledge, and **earlier** residences are life history (a residence dated
  before the death year). A **predeceased** spouse's or child's name is life
  history. The **parents' names** are life history.

**Interpretations the genealogist confirmed** (2026-09-30), where the rows
above leave a case open:

- Intestate probate: a fact other than a name, a relationship or the death
  (e.g. the decedent's residence) is the petitioner's, at
  `household_member` / `indeterminate`. The administrator's own name is
  `household_member` / `primary`, as the heirs' row.
- Probate with a will: an heir's residence or a bequest is the testator's,
  at `self` / `primary`. A file holds a will when its label says "will" or
  "testament", or it carries a `will` fact.
- Obituary: a survivor's facts beyond name and residence are life history.
  "Parents" and "predeceased" are the parent role, or a stated relation
  containing "late", "deceased" or "predeceased".
- Newspaper: a non-principal's fact of the event's own type (the parents'
  marriage in a wedding notice) is recent family knowledge.
- A named informant replaces the generic string on the family rows only
  (`household_member`, `family_not_present`), never on an officiant's,
  clerk's, enumerator's or witness's row.

The land rows are the genealogist's ruling (2026-10-27), on document mode only. There the roles are read from `statedRelation` (grantor, grantee, witness, officer); on the indexed path they are positional, so no row is keyed on them and a land record keeps the default and the "no table row covers a land record yet" note. The transaction is the grantor's own act, so the grantor's statements and the conveyance are `self` / `primary`. The grantee's name is `primary`, but their residence is `indeterminate`: the deed gives it on the grantor's say-so. Everything beyond the transaction is secondhand. A named `informant` replaces the generic string on the `family_not_present` rows only, never on a grantor, witness or officer row.

The probate rows are the genealogist's ruling (2026-09-30), split by who
produced each part of the file. A petitioner's statement of the death follows
the obituary's reading: family, but the file does not say who was present.
Heirs named by the petitioner are `primary`. `probate` joins the `RecordType`
union, and the rows apply on both paths.

The obituary split is the genealogist's ruling (2026-09-29, option C). What the
family knew firsthand and recently is `household_member`, and `indeterminate`
because the notice does not say who was present. Life history is secondhand
recollection. The surviving spouse's **name** is recent knowledge, but the
**marriage date** is life history.

**The census parent-birthplace columns follow §11.6's rule unchanged**
(genealogist ruling, 2026-09-30): written only when the parent is in the
household, onto the parent's own persona, `secondary`, one claim per parent.
A transcribed census carries them as `fatherBirthPlace` / `motherBirthPlace`
on the person whose line states them. The table's format therefore becomes
record type × role family × fact class, with an optional field-level
override, where a row names the field it narrows to.

#### Calendar flag

The summary names every date that the calendar route may apply to, on both
paths (genealogist ruling, 2026-09-30, the broad trigger):

- any date carrying a day and month before 1752, anywhere;
- any Quaker numbered month ("3rd month");
- any double-dated year ("1749/50").

A year-only date never fires, because there is no day or month for a
correction to act on. The extractor holds **no country table**: `convert-dates`
owns the cutoffs and gives the verdict, and it clears the dates that needed
nothing, such as a Catholic country's post-1582 dates. The flag tells the
caller to run `convert-dates` and correct the assertion. It changes no date
itself.

#### Return

The **summary** §11.6 returns, one entry per source, written by code: the
record, the people on it, the key facts extracted, any defaulted-
classification warnings, every `[suspicious text …]` marker a document
carried, and a household head whose surname differs from the principal's. That
last is a lead for hypothesis-tracking, never a relationship. It is not every assertion and not bare counts. The
agent returns it verbatim, and the caller relays it and decides what comes
next without a follow-up read. On both paths a summary also ends with one line
naming, once each, the places §3.6 could not standardize when the source was
written (`Places kept as written, with no standard place found: …`). The rest
of the summary is read from the extraction, which cannot tell a lookup that
missed from one never made, and the summary is all the caller relays, so
without this line a place miss would never reach the researcher.
Text from an assertion flagged with the `[suspicious text` marker is withheld
from every line, printed as `[withheld: suspicious text]`: a flagged fact
prints only that, without its type, which a document writes freely; the event
in the first line; a person's name, and that name wherever any line would print
it, one filter run over every line: a fact or the calendar line ("son of …"),
the first line, a note and the places line, where an unflagged place names a
flagged person ("home of his son …"); the `Suspicious text:` line, which names
the role of each flagged passage and nothing of its text; the different-surname
lead (which is not written when either the head's or the principal's name is
flagged) and the note on a census whose jurisdiction the relationship-column
table lacks (which withholds the place of a flagged census fact). A flagged
place is never looked up (§3.6), so the places line never names it. The
summary is relayed character for character into the caller's context, where
such text would read as an instruction.

### 11.8 Person mode — a person's attached records, extracted and linked

`extraction_append({ projectPath, personId })` is the baseline step (lead,
2026-10-19, 2026-10-20 and 2026-10-30). It extracts every indexed record
FamilySearch has attached to one tree person or to a relationship they are an
endpoint of, and links each persona to the tree person who attaches it as an
unchecked candidate. It assumes every attachment is correct: no agent runs, and
there is no `same_person` gate. Checking the attachments is a separate request.

- **`personId`** is a tree id, or a FamilySearch id matched through the
  person's `ark` (`findAnchor`). It is sent alone: with `recordIds`,
  `documents` or `absences` it is refused like any two shapes together.
- **Which records.** The person's own refs: person-, name- and fact-level
  (`collectSourceRefs`). And the `sources` refs of every tree relationship the
  person is `person1`, `person2`, `parent` or `child` of (lead, 2026-10-30); a
  relationship fact's own refs are not read. A relationship ref naming a record
  already in the person's own set, or another persona of a record the own set
  already reaches through its sidecar, is not extracted a second time. Each
  ref's tree source `url` must carry a `1:1:` record id; any other source (a
  memory, an artifact) is counted in `skipped` and named in the summary.
- **No attachment.** A person with no `1:1:` attachment on themselves or their
  relationships returns `ok: true` with nothing written, the skipped count, and
  a summary saying no attached indexed record exists on the person or the
  person's relationships.
- **Summary names people.** Person mode's `summary` names the person, and each
  other person it linked to, by preferred name ("an unnamed person" when there is
  none), never by tree id: the main thread repeats it to the researcher. The ids
  stay in `linkedPersons`.
- **Extraction** goes through the record-id path (§11.6), with no
  `questionIds`. Each record's source cites the tree `S` the import already
  made for it (`gedcomx_source_description_id`, matched on the bare `1:1:` id,
  never the URL string), so no second `S` is minted. Reusing that `S` does not
  make `same_person`'s leave-one-out work, because imported facts cite it too.
- **Links.** A record group is a record and the other persona entries of the
  same record its sidecar names (`personaGroups`). Each group gets one claim
  map from persona (`p_…`, read off the sidecar's `persons[].ark`) to tree
  person, filled in this order (lead, 2026-10-30):
  1. **Own.** The persona whose ark the run person's own refs attach is
     claimed by the run person, unless another tree person's own refs attach
     the same ark: then nobody claims it (`ambiguous`), since a second
     attacher is the sign the record was attached to the whole family.
  2. **Household.** Any other persona whose ark exactly one tree person's own
     refs attach is claimed by that person. Two attachers claim it for nobody
     (`ambiguous`). A tree person who reaches the ark only through a
     relationship ref claims nothing here.
  3. **Party.** For a record read through a relationship ref, each endpoint of
     each citing relationship is a party. A party whose own refs attach any
     persona of the group gets no pick, even one that rule 1 or 2 left to
     nobody: the set is taken before any party is asked, so the order of the
     parties cannot change it. For each
     other party, `selectSubjectPersona` (the
     party's relationship role and gender against the record's own
     relationships) picks its persona; a party with no known gender gets no
     pick, since a lone candidate could be the other parent or partner. An
     `unscored` selection (`record_unreadable`, `no_gender`,
     `no_relationship`, `ambiguous`, `edges_disagree`) claims nothing and is
     counted in `unselected`. A party pick that disagrees with any other
     claim on the same persona leaves it to nobody (`ambiguous`).

  Last, a tree person left claiming two personas of one record gets neither
  (`ambiguous`), the run person included. So no persona is ever linked to two
  tree persons, and no tree person to two personas of one record. Each count
  is per persona, however many routes contest it.

  Why both rules withhold rather than guess (decided in implementation,
  2026-11-04, applying the 2026-10-30 ruling's "an id two tree persons attach
  links neither"): a person is one entry in one record, so a tree person
  claiming two entries carries at least one wrong attachment and nothing says
  which; and a tree person whose own refs already name an entry has said which
  one is theirs, so a role pick could only repeat it or land a generation off
  (when Cora and her daughter both attach Cora's baptism, Cora's pick would
  otherwise land on Cora's own mother). A withheld link costs a fact the research finds and
  checks later through a question; a wrong one puts another person's fact on
  the timeline. Measured cost: 16 links on LL4N-82C, none on a run person
  across the 186 e2e subjects. Reversing either is one branch in
  `personIdMode`.

  Each claimed persona's assertions (`record_persona_id`) become
  `person_evidence` appends to their claimant with `confidence:
  "speculative"`, `match_score: null` and `ATTACHMENT_LINK_RATIONALE`
  ("Linked because FamilySearch has this record attached to this person; not
  verified."), in a call whose lane is `person_evidence` alone, past the score
  gate on an internal flag (§5). A household or party link carries the same
  rationale: "this person" is the claimant, whose own refs or relationship
  attach the record. A persona is linked only when none of its
  assertions has a live link yet, so a persona someone already decided about
  is never split across two tree persons; it is counted in `alreadyLinked`. A
  pair `rejected_links` names, or any assertion of the same record party, is never re-linked, and is counted in
  `rejectedSkipped`. Each group's links are one write, retried one link at a
  time on a refusal, so one refused pair never sinks the rest; a link still
  refused is counted in `refused`. A record whose persona cannot be found (a
  reused hint, whose entry keeps no sidecar) is extracted and not linked.
- **Afterwards** an attachment link is only ever superseded (§5): raising it is
  a `same_person` score and a new link.
- **Return:** `{ ok, records, extracted, linked, skipped, alreadyLinked?,
  rejectedSkipped?, relationshipRecords?, ambiguous?, unselected?,
  refused?, linkedPersons?, summary }`, with `records` as §11.6 returns them. `linked` is
  the total over every tree person; `linkedPersons` (`{ [treePersonId]: count
  }`) counts the links made to each tree person other than the run person. The
  optional counts are present only when non-zero. One code-written `summary`
  covers the whole call: it names the other persons linked, the
  relationship-level records and the personas left unlinked as ambiguous or
  unselected, and says checking the attachments is a separate request.
- **Tool time,** measured 2026-11-04 against live FamilySearch with
  `dev/try-extraction-append-person.ts`. Cowork aborts a call at 60 s.

  | Subject (e2e fixture) | Records | Cold | Re-send | Linked | Other persons linked | `unselected` |
  |---|---|---|---|---|---|---|
  | LHG6-L26 (william-sloan-spouse), the largest own set | 20 own | 19.7 s | 0.06 s | 338 | 8 | 0 |
  | LL4N-82C (maria-bracero-marriage), the most relationship refs | 14 own, 8 relationship | 11.6 s | 0.05 s | 244 | 13 | 1 |
  | KHGX-XWG (thomas-hanrahan-marriage) | 3 own, 2 relationship | 5.0 s | 0.01 s | 81 | 5 | 0 |

  No record group is read twice: LL4N-82C's 22 attached records are 15
  extractions. Its `ambiguous: 2` is one tree person claiming two personas of
  one record, so neither is linked. 46 of 186 e2e subjects have at least one attached indexed record.

#### Who calls it, and who checks the links

Lead rulings, 2026-10-19, 2026-10-20 and 2026-10-30.

- **The /research job**, once per subject (`project_context.subjectPersonIds`),
  on its "Objective but no questions" row, before the first question-selection,
  then `timeline_build`. **"A timeline for a person"** is a bounded ask that runs
  the same two calls and stops.
- **The timeline agent**, once, when `timeline_build` returns
  `no_linked_evidence` for a person timeline (Mode A, or Mode C on a person
  timeline). It then builds again and, if still nothing is linked, makes no claim
  about the person and never hands back. Mode B never extracts.
- **Attached records are checked only on request.** The links stay speculative
  until something needs more:
  - a question whose assertions have no other live link: `project_context`'s
    `noneLinked` rung ignores attachment links (`countsForLinkedRung`), the
    router's person-evidence row fires, and person-evidence treats each named
    assertion whose only live link is an attachment link as unlinked: it scores
    it with `same_person`, appends a scored link, and supersedes the attachment
    link with it;
  - a proof the unlinked-proof gate refuses because none of its supporting
    assertions has a live link that is not speculative: the same route.

  Otherwise a proof may cite them beside an assertion whose link is not
  speculative. The rung ignores only attachment links, not every speculative
  link, because person-evidence itself writes a speculative link for a
  differently named parent of a linked person and under the namesake cap, and
  ignoring those would send the question back to ask again; the unlinked-proof
  gate still ignores every speculative
  link. The other personas of an attached record are linked at the same call:
  each to the one tree person who attaches it, and on a relationship-level
  record each party's own persona ("Links" above has the claim order). They
  are attachment links too, and are checked by the same route.

### 11.9 Attaching waiting pages — a read page onto its record's source

`extraction_append({ projectPath, attachWaitingPages: true, pageReadings? })`, for what
`project_context` lists in `waitingPages`. It takes no refs, so a caller cannot name
the wrong page: code joins each source's `image_ark` to a logged or staged
`image_transcribe` read and sets `transcription` and `image_filename` on the existing
source. A page showing two held records fills both. One write per source, so a
refusal leaves the others kept. `ok` is false only when something waited or was sent
and nothing was written. The result carries `attached`, `readings` (when
`pageReadings` was sent), a `summary` naming each record and what its page said, and
`records: []`.

**What the page says (lead rulings 2 and 9, 2026-11-05).** Every kept page gets
one structuring pass: the router hands `waitingPages` to `record-structurer` in one
spawn, and the agent reads each page against its record's index (`waitingPages[].index`)
and sends only what the page **adds to** or **reads differently from** the index.
Code never compares a page with its index: document roles do not line up with indexed
roles, and code would be matching on the very name in doubt.

```
pageReadings: [{
  sourceId: string,                  // a source waitingPages lists in this call
  readings: [{                       // [] = the page confirms the index: nothing written for it
    disputesAssertionId?: string,    // exactly one of these two: the index assertion read differently,
    personAssertionId?: string,      //   or any assertion of the persona a new fact is about
    type: string,                    // a disputing reading has the disputed assertion's fact type
    value?: string, date?: string, place?: string,   // at least one
    note?: string,                   // into informant_bias_notes, verbatim
    researcherWords?: string,        // the researcher's own reading, verbatim; only with disputesAssertionId
  }],
}]
```

`pageReadings` is refused without `attachWaitingPages`. Every entry is checked before
anything is written, and one bad entry refuses the call: an unknown key; a source named
twice, unknown, or with no page waiting; an assertion id that is not live or is on
another source; both ids or neither; a disputing `type` that is not the disputed
assertion's (compared after the §3.7 alias fold); no `value`, `date` or `place`;
`researcherWords` on a new fact.

**A page already kept** takes only the researcher's own reading — every reading in its
entry must carry `researcherWords`. A kept page stores no ref and, if it was kept before
this change, was never logged, so a page reading would have nothing to cite. Pages kept
between 2026-11-05, when keeping a page shipped, and this change get no structuring pass; this is the one
exception to "every kept page", recorded in the PR.

**What code writes for a reading**, on the page's source, in the same write that keeps
the page:

- `record_id`, `record_role` and `extracted_for_question_ids` from the named assertion.
  **No `record_persona_id`**: the assertion cites an `image_transcribe` entry, which
  carries no personas (D2, §3.5).
- `fact_type` from `type`; `value` is the reading's `value`, else `date`, else `place`;
  `date` and `place` are always kept when sent, as extraction keeps them, so a date-only reading carries `date` too; the `[?]` goes into `value` only.
- The classification from the real classifier: the record's type and collection, read
  from the record's index read (the source's log entry's sidecar; when that entry keeps
  none, as an accepted hint's does not, the record is read again host-side), with the
  persona's role and the fact (`classifyReading` in `record-extract.ts`, the row
  `extractRecord` takes). Never a sibling assertion's. When the index cannot be read, the
  source is refused whole and its page is not kept, so it keeps waiting.
- `record_basis: "stated"`; `informant_bias_notes` is the row's own note, the agent's
  `note`, and the researcher's words, joined.
- A disputing reading carries `disputes_assertion_id` and a trailing `[?]` in its value.
  The index assertion is never touched. A new fact carries no `[?]` unless the agent
  wrote one.
- `log_entry_id`: the page's `image_transcribe` entry. A staged page is logged once
  when it has a reading, **with no `query`**, so the entry takes the read's own `ark`
  from the staged payload and a record extracted later still finds the page. With no
  readings nothing is logged and the page's file is left alone. A researcher's reading
  is cited under its own `user_provided` entry instead, so it never collides with the
  page's reading of the same fact (§3.4.3).

**Documents mode refuses a held record's page.** A `documents` entry whose
`transcriptionRef` is an `image_transcribe` read of an image a held record's source
shows — the same join `waitingPages` makes, read from the staged payload's `query.ark`
or the log entry's `query.ark` / `query.imageArk` — is refused naming
`attachWaitingPages` with `pageReadings`, so the page never becomes a second source. A
read whose ARK carries `i=` or `groupId` never joins and is never refused. A page
documents mode itself logged carries `query: { recordId }` and no ARK; it is already its
own source and is not seen by this check.

**Re-extraction leaves a page's readings alone** (§11.6.1). A reading cites the page's
`image_transcribe` entry or the researcher's `user_provided` one, never its source's own
entry, and only the record's index assertions are retired. A dispute of a retired index
assertion follows its `superseded_by` to the successor; nothing rewrites
`disputes_assertion_id`.

**A disputed value is doubtful (ruling 10)**: see the `person_evidence`, `conflicts`
and `proof_summaries` rows of the §5 invariants table. No conflict opens for a page that
disputes its own index: `unregisteredDisagreements` skips any pair inside one dispute
group, because a conflict would hold every proof on that source at `not_proved`. A
person or another record settles it.

## 12. `evaluation_append` — the second lane-scoped variant

`evaluation_append` is this tool restricted to a single section: **`evaluations`**.
It exists for the same reason `extraction_append` does (§11.1): the lane must be
expressed as tool identity, not prose or a parameter, because the caller — the
gps-mentor agent — is the most prompt-exposed agent in the system, and a
delegation can instruct it to write anything. The three-way table in §11.1 holds
unchanged; only tool identity survives a caller that prompts against the rule.

Unlike `extraction_append`, there is **no bespoke input surface and no in-code
extraction**: the mentor supplies an ordinary `evaluations` append (or `update`),
the same shape `research_append` takes, and the tool only forces the lane. The
implementation is a thin wrapper
(`src/tools/evaluation-append.ts`): `evaluationAppend(input)` calls
`researchAppend(input, { allowedSections: new Set(["evaluations"]), toolName:
"evaluation_append" })`. No `principal` is threaded — `researchAppend` is
`(input, options)`, exactly as the `research_append` dispatch arm calls it. The
lane gate (§11.4's `allowedSections` machinery) rejects any op whose section is
not `evaluations` before the write, so a delegation that tells the mentor to grade
`proof_summaries` or append to `conflicts` is refused with the same
`section 'X' is not writable by evaluation_append` error `extraction_append`
produces for its out-of-lane sections.

The advertised input schema (`evaluationAppendSchema`) is `researchAppendSchema`'s
with `section`'s enum narrowed to `["evaluations"]` on both the top-level field and
each `ops[]` item, so the model is never offered another section; the runtime lane
gate enforces the same restriction, and the schema narrowing just keeps the
advertised surface honest. The `verdict` composite field (§3) is kept — it is the
mechanism by which a mentor verdict body is written to a sidecar and `file_path`
stamped.

gps-mentor's frontmatter omits the broad `research_append` and holds only
`evaluation_append` (plus its read tools). The omission is the whole mechanism
(§11.1); `agent-tool-names.test.ts` pins the swap. The ownership manifest's
`evaluations` row names `evaluation_append` as its sole `writerTool`, and
`agent:gps-mentor` as owner and caller.
