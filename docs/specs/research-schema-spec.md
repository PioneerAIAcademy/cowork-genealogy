# Research Schema Specification

This document defines the complete schema for `research.json`, the GPS audit trail and working artifact for genealogy research projects. It supersedes the earlier pre-implementation draft.

**Machine-readable schema:** [`docs/specs/schemas/research.schema.json`](schemas/research.schema.json). Enum definitions live in [`docs/specs/schemas/enums.schema.json`](schemas/enums.schema.json) and are referenced via `$ref`. This prose document is normative for humans; the JSON Schema files are normative for machine validation. When the two disagree, fix the stale side and audit the other.

## 1. Overview

A genealogy research project consists of two files:

- **`tree.gedcomx.json`** — The deliverable. Contains resolved persons, relationships, facts, and source descriptions in simplified GedcomX format (defined in `docs/specs/simplified-gedcomx-spec.md`).
- **`research.json`** — The working artifact. Contains all analytical state: research questions, plans, search log, source metadata, assertions, person-to-record links, conflicts, hypotheses, timelines, and proof summaries. This is the GPS audit trail that proves the conclusions in the GedcomX file are sound.

### The two-file boundary

`research.json` references `tree.gedcomx.json` at two points:

1. **Person IDs** — `project.subject_person_ids`, `person_evidence.person_id`, `timelines.person_ids`, every person a `proof_summaries.claims[]` entry names (a relationship's ends, a fact's subject or subject pair, an identity's `person` and `same_as`, a name's `person`), `namesakes.person_id`, and `hit_verdicts.person_id` reference person IDs in `tree.gedcomx.json`.
2. **Source description IDs** — `sources.gedcomx_source_description_id` references source description IDs in `tree.gedcomx.json`.

### Bootstrap sequence

A project often starts with a question about a person who does not yet exist in `tree.gedcomx.json`. The init process creates a stub person in the GedcomX file (with whatever is known — a name, an approximate birth, a place) and sets `subject_person_ids` to that stub's ID. The stub is refined as research produces assertions and person_evidence links. `subject_person_ids` may also be null at creation and set after the first person_evidence link is established — for example, when the research objective is "identify the parents of the child in this record" and the child's identity is itself provisional.

### Top-level structure

```json
{
  "project": { },
  "researcher_profile": { },
  "questions": [ ],
  "plans": [ ],
  "log": [ ],
  "sources": [ ],
  "assertions": [ ],
  "person_evidence": [ ],
  "conflicts": [ ],
  "hypotheses": [ ],
  "timelines": [ ],
  "proof_summaries": [ ],
  "evaluations": [ ],
  "localities": [ ],
  "warning_justifications": [ ],
  "namesakes": [ ],
  "rejected_links": [ ],
  "hit_verdicts": [ ]
}
```

All arrays start empty. The file is created at project initialization.

**Twelve of these eighteen keys must be present**, even when their array is
empty: `project`, `questions`, `plans`, `log`, `sources`, `assertions`,
`person_evidence`, `conflicts`, `hypotheses`, `timelines`,
`proof_summaries`, `evaluations`. Omitting one is a validation failure, not
a shorthand for "empty". The other six are optional and may be absent
entirely:

- `researcher_profile` — seeded by `project_create` on every create, as the
  fixed house profile (`HOUSE_RESEARCHER_PROFILE`); `init-project` adds
  `subscriptions` only when the researcher volunteers site access (Section 5.1.1).
- `localities` — written by `locality-guide`; absent on projects that predate
  it (Section 5.13).
- `warning_justifications` — appended by the tree-writer tools as a side
  effect of a justified write (Section 4).
- `namesakes` — written by the `search-records` agent and its two co-writers,
  the `search-images` and `search-full-text` agents; absent until a namesake is
  recorded (Section 5.15).
- `rejected_links` — written by the `person-evidence` agent; absent on projects
  that predate it (Section 5.14).
- `hit_verdicts` — written by the `evaluate-search-results` agent alone; absent
  until a search hit is evaluated (Section 5.16).

**No other top-level key is permitted.** Every object in this file is
closed: the JSON Schema sets `additionalProperties: false` on the document
and on every nested object, so a field not named in the tables of Section 5
is rejected rather than ignored. Proposing a new field means adding it to
the schema, not just writing it.

---

## 2. Status Enums

Every controlled vocabulary in `research.json` is listed here and referenced
by the section schemas in Section 5. Skills must use these exact values: an
unlisted value in a closed enum is **rejected** at write time, not stored and
flagged. (One row below is the exception, and says so.)

| Enum name | Values | Used by |
|-----------|--------|---------|
| `question_status` | `open`, `in_progress`, `exhaustive_declared`, `resolved` | questions |
| `plan_status` | `active`, `completed`, `superseded` | plans |
| `plan_item_status` | `planned`, `in_progress`, `completed`, `skipped` | plan items |
| `skip_category` | `answered`, `inaccessible`, `no_coverage`, `fallback_not_triggered`, `out_of_scope`, `premise_invalidated`, `user_declined` | plan items, on a `skipped` item |
| `log_outcome` | `positive`, `negative`, `partial`, `error` | log |
| `external_site` | `ancestry`, `myheritage`, `findmypast`, `familysearch_web`, `findagrave`, `newspapers`, `chronicling_america`, `digital_newspaper_archive`, `archives_gov`, `archive_org`, `billiongraves`, `digitalarkivet`, `antenati`, `library_archives_canada`, `american_ancestors`, `italian_genealogy`, `archion`, `matricula`, `openarch`, `blm_glo` | log entries' `external_site.site` — the sites supported by the generate-click-capture-analyze workflow (Section 5.4) |
| `source_classification` | `original`, `derivative`, `authored` | sources |
| `information_quality` | `primary`, `secondary`, `indeterminate` | assertions |
| `record_basis` | `stated`, `inferred`, `absent` | assertions |
| `conflict_type` | `fact`, `identity` | conflicts |
| `conflict_status` | `unresolved`, `resolved`, `moot` | conflicts |
| `resolution_kind` | `competitor`, `tree`, `synthesis` | conflicts — how a `resolved` conflict was settled |
| `hypothesis_status` | `active`, `supported`, `ruled_out` | hypotheses |
| `proof_tier` | `proved`, `probable`, `possible`, `not_proved`, `disproved` | proof_summaries |
| `proof_shortfall` | `ceiling`, `gap`, `conflict`, `none` | proof_summaries |
| `claim_polarity` | `affirmed`, `denied` | proof_summaries claims |
| `finding_type` | `absence`, `completeness`, `record_content`, `rejected_candidate` | proof_summaries finding claims |
| `proof_vehicle` | `statement`, `summary`, `argument` | proof_summaries |
| `person_evidence_confidence` | `confident`, `probable`, `speculative` | person_evidence |
| `project_status` | `active`, `paused`, `completed` | project |
| `priority` | `high`, `medium`, `low` | questions |
| `selection_basis` | `timeline_gap`, `unresolved_conflict`, `fan_pivot`, `hypothesis_test`, `objective_decomposition`, `new_evidence`, `record_found_incidentally`, `user_directed` | questions |
| `question_kind` | `enumerative`, `targeted` | questions |
| `informant_proximity` | `self`, `witness`, `household_member`, `family_not_present`, `researcher`, `official_duty`, `unknown` | assertions |
| `date_certainty` | `exact`, `approximate`, `estimated`, `calculated`, `before`, `after`, `between` | assertions |
| `date_certainty_timeline` | `exact`, `approximate`, `estimated`, `calculated` | timeline events (subset of date_certainty — directional qualifiers like before/after don't apply to timeline positioning) |
| `severity` | `high`, `medium`, `low` | timeline gaps (Section 5.10) |
| `experience_level` | `novice`, `intermediate`, `experienced`, `professional` | researcher_profile (Section 5.1.1) |
| `subscription` | `Ancestry`, `MyHeritage`, `FindMyPast`, `Newspapers.com`, `GenealogyBank`, `FindAGrave-Plus`, `FamilySearch-Partner`, `LibraryAccess`, `other`, `none` | researcher_profile (the `subscriptions` array's items). Note the mixed casing: these are mostly site brand names, not the lowercase_with_underscores used elsewhere. The last two are access *routes* rather than sites — see Section 5.1.1 |
| `evaluation_focus` | `pre-exhaustiveness`, `conclusion-readiness`, `proof-critique`, `on-demand` | evaluations (Section 5.12). Note the hyphens — this is the one enum in the file that does not use underscores |
| `evaluation_target_type` | `question`, `proof_summary`, `project` | evaluations |
| `evaluation_verdict` | `looks_solid`, `consider_addressing`, `address_first`, `refused` | evaluations |
| `locality_page_section` | `home`, `getting_started`, `online_records`, `research_tips` | localities' `pages_read[].section` (Section 5.13) — the four FamilySearch Research Wiki place-page sections. `validate_research_schema` checks it at every `pages_read[]` item — the one place it descends into a locality's nested objects; the items' required and stray keys are still not deep-checked at the writer |
| `collection_availability` | `name-searchable`, `browse-only` | localities' optional `collections[].availability` (Section 5.13): `browse-only` when the collection has no indexed person or fewer than one per thousand page images. Set by `research_append` from the catalog; research-plan copies it. Checked at every collection that carries it |
| `locality_page_outcome` | `unreachable` | localities' optional `pages_read[].outcome` (Section 5.13) — set beside `found: false` when the wiki server failed (5xx or no connection) after a retry, so the page may exist; absent when `found: false` means a real 404. Checked at every `pages_read[]` item that carries it |
| `registration_event` | `birth`, `marriage`, `death` | localities' optional `registration_start[].event` (Section 5.13) — which vital event the entry dates |
| `registration_level` | `town`, `municipality`, `parish`, `district`, `county`, `state`, `province`, `national` | localities' optional `registration_start[].level` (Section 5.13) — the jurisdiction level at which registration of that event began. `municipality`, `district` and `province` are for places whose registering unit is one: a Dutch municipality, a registration district, a Canadian province. A place can carry an early town series and a later statewide one, so one event can have two entries. Also a `record_types[]` row's optional `level`: where its records are held |
| `locality_record_type` | `census`, `vital_record`, `probate`, `land`, `church`, `military`, `newspaper`, `cemetery`, `tax`, `immigration`, `court`, `other` | localities' `record_types[].type` (Section 5.13). Exactly `record_type_recommended`'s examples, closed, so a guide carries one row or more for each; a test keeps the two lists equal |
| `locality_access` | `indexed`, `fulltext`, `browse`, `microfilm`, `physical`, `lost`, `unknown` | localities' `record_types[].access` (Section 5.13) — how the records can be reached: name-indexed, full-text searchable only, digitized images with no index, on film only, at the holding repository only, destroyed, or not settled by any tool result |
| `stopped_because` | `question_answered`, `record_exhausted`, `nothing_further_reachable`, `resources_spent`, `blocked_by_conflict` | questions' `search_stop.stopped_because` (Section 5.2). The first three are stop-gate values that permit `status: "exhaustive_declared"` and the two CONCLUSIVE tiers, `proved` and `disproved`; `probable`, `possible` and `not_proved` are writable on a non-gate stop too, which is what lets the "not exhaustive" choice offer concluding at all; the last two (`resources_spent`, `blocked_by_conflict`) keep status `in_progress`. Null on a newly created question (no stop decision yet). Replaces `exhaustive_declaration.declared` (2026-10-07) |
| `stopped_because_gate` | `question_answered`, `record_exhausted`, `nothing_further_reachable` | Strict subset of `stopped_because`; the gate condition in `search_stop.allOf` that permits `status: "exhaustive_declared"`. Not directly written by skills — expressed as a separate `$def` so the JSON Schema conditional can `$ref` it rather than use an inline enum (ADR-0008 policy: no inline enums in `research.schema.json`) |
| `stopped_because_non_gate` | `resources_spent`, `blocked_by_conflict` | The two non-gate values of `stopped_because` that keep status `in_progress`. Complement of `stopped_because_gate` within `stopped_because`; the non-gate `if` condition in `search_stop.allOf` that sets `stop_criteria: null`. Not directly written by skills — expressed as a separate `$def` so the JSON Schema conditional can `$ref` it rather than use an inline enum |
| `not_reached_kind` | `nil_search`, `browse_only`, `over_transport_cap`, `paywalled`, `handed_to_user`, `privacy_sealed`, `skipped_plan_item`, `wiki_named_untouched`, `deferred` | questions' `search_stop.not_reached[].kind` (Section 5.2). What kind of source could not be reached — built only from things the agent already produces. Added 2026-10-07 |
| `hit_verdict` | `match`, `possible_match`, `not_a_match` | hit_verdicts (Section 5.16) — whether a full-text search hit is about the row's target person |

**Where these live in the machine-readable schemas.** All of them are defined in
`enums.schema.json` and `$ref`'d from `research.schema.json` — none is declared
inline in the research schema (`stopped_because`, `stopped_because_gate`, `stopped_because_non_gate`, and `not_reached_kind`, the last four rows above, were
added 2026-10-07), and `enum-drift.test.ts` fails on any inline `enum` array
that reappears there. Removing or renaming any closed-enum value additionally requires
a repo-wide grep for the old value — the drift lint checks the full value *list*,
which catches an addition, but a renamed or dropped value can leave a stale
single-value mention in prose that no lint sees. The blast radius of a
closed-enum change is in CLAUDE.md's schema-change site list.

> **`no_evidence` was considered and rejected as a value of this enum
> (2026-06-21, under the field's previous name — see the retired-identifier
> registry in `enums.schema.json`; renamed to `record_basis` 2026-09-18, and
> the decision below is unchanged, only the field's name is).** The model reaches for it when a record simply does not speak
> to the question, and the instinct is GPS-correct — but a *scalar*
> `record_basis` cannot represent "no evidence" honestly, and a bare enum add
> buys that honesty at the cost of new exclusion logic in four consumers, none
> of it validator-caught, plus an under-specified value. The retry loop it was
> meant to fix was closed instead by a lower-blast-radius prose pin:
> state the valid values inline, plus "there is no `no_evidence`" and keep the
> best-effort stated-vs-inferred value. If the honesty is ever judged worth it, do it
> deliberately, not as a quick fix: settle the scalar-vs-structural mismatch
> first, define the structural convention + eval invariant + re-classification
> trigger, then land all ~6 definition sites, both skills, and the eval
> rubrics/goldens **in one PR**. This is also the worked example of a
> closed-enum change's blast radius — see CLAUDE.md's schema-change site list.

> **`skip_category`: why seven values, and why `user_declined` is not
> `out_of_scope`.** The gate already draws a hard line between a source that was
> *pursued and could not be had*, which is not an outstanding gap, and one that
> was simply *not searched*, which blocks a declaration. Before this field the
> only record of that distinction was free text in `rationale` — a required
> field that means why the item was **planned** — so the gate had to re-infer it
> from prose on every read, and the model was observed writing the skip reason
> there for want of anywhere else.
>
> Only `inaccessible` and `no_coverage` describe a source that could not be
> evaluated. The other five are decisions taken while the source was reachable,
> and none of them earns the pursued-and-unavailable exception.
>
> `premise_invalidated` is the odd one and the most useful: it is not really a
> skip verdict but the signal that the **plan** needs revising rather than this
> item dropping. Treat a run that writes it as evidence about the plan, not
> about the item.
>
> **`user_declined` is deliberately not folded into `out_of_scope`** (lead,
> 2026-09-27). They would be easy to merge — both mean "we are
> not doing this one" — but `out_of_scope` is the agent's own judgement and
> `user_declined` is the user overriding it. Merging them makes steer compliance
> unmeasurable: there would be no way to ask afterwards how often the agent
> dropped an item because it was told to. A user's decline is also **terminal** —
> the agent stops rather than completing the work first.
>
> Both fields are optional, so every plan item written before they existed still
> validates, and `validate_research_schema` guards the enum check accordingly.
> What stops `skipped` becoming a way to satisfy the gate without searching is
> not the schema but the writer: `research_append` refuses a `plan_items` update
> that sets `status: "skipped"` without a `skip_category` (see Section 5.3).

The following are **open enums** — recommended values that skills should prefer, but new values may be added when existing values don't fit. Document new values in the assertion/plan/timeline entry's notes.

| Enum name | Recommended values | Used by |
|-----------|-------------------|---------|
| `fact_type` | `name`, `sex`, `race`, `age`, `birth`, `christening`, `marriage`, `death`, `cause_of_death`, `duration_of_illness`, `burial`, `residence`, `occupation`, `immigration`, `emigration`, `military_service`, `religion`, `relationship`, `property`, `education`, `other` | assertions |
| `record_type` | `census`, `vital_record`, `probate`, `land`, `church`, `military`, `newspaper`, `cemetery`, `tax`, `immigration`, `court`, `other` | plan items |
| `event_type` | `birth`, `baptism`, `marriage`, `death`, `burial`, `residence`, `census`, `military`, `immigration`, `emigration`, `land_transaction`, `probate`, `other` | timeline events |
| `record_role` | See naming convention below | assertions |
| `repository` | `FamilySearch`, `Ancestry`, `MyHeritage`, `FindMyPast`, `NARA`, `state_archives`, `county_courthouse`, `other` | plan items, sources. Use the same spelling between plans and sources so searches can match plan items to their resulting sources. |

**`record_role` naming convention:** Use lowercase_with_underscores. Numbered roles use the pattern `{role}_{n}` (e.g., `child_1`, `child_2`, `heir_1`). Standard roles: `head_of_household`, `wife`, `child_{n}`, `deceased`, `informant`, `father_of_bride`, `mother_of_bride`, `father_of_groom`, `mother_of_groom`, `grantee`, `grantor`, `testator`, `heir_{n}`, `witness_{n}`, `godparent_{n}`, `absent` (for negative evidence — a person expected but not found in the record). **Enforced:** `record_basis: "absent"` requires exactly `absent` here (validator, both schema trees, and `research_append`); the converse, `absent` reserved for negative evidence, is enforced **by `research_append` only** (see "Negative evidence" below).

---

## 3. ID Conventions

All IDs are strings with a prefix indicating the section. IDs are immutable
once created and never reused, except an hv_ id: merge_tree_persons removes a
collapsed person's agreeing hit_verdicts row, and nothing references an hv_ id.
**The prefixes are enforced, not advisory** —
every id field and every field that references one is validated against its
prefix, so an assertion id of `assert_001` or a `plan_item_id` holding a `q_`
value is rejected at write time.

**Ids are unique within their section.** Two entries in one section may not
share an id, and plan-item ids are one pool across every plan, since
`log[].plan_item_id` resolves against all of them. The validator refuses a
write that introduces a duplicate. A project that already carried one keeps
accepting writes (an error present before the call is demoted to a warning),
but `validate_research_schema` reports it, and the agent cannot repair it:
`research_append` never changes an entry's `id`.

| Prefix | Section | Example |
|--------|---------|---------|
| `rp_` | project | `rp_001` |
| `q_` | questions | `q_001` |
| `pl_` | plans | `pl_001` |
| `pli_` | plan items | `pli_001` |
| `log_` | log | `log_001` |
| `src_` | sources | `src_001` |
| `a_` | assertions | `a_001` |
| `pe_` | person_evidence | `pe_001` |
| `c_` | conflicts | `c_001` |
| `h_` | hypotheses | `h_001` |
| `t_` | timelines | `t_001` |
| `ps_` | proof_summaries | `ps_001` |
| `ev_` | evaluations | `ev_001` |
| `loc_` | localities | `loc_001` |
| `ns_` | namesakes | `ns_001` |
| `rj_` | rejected_links | `rj_001` |
| `hv_` | hit_verdicts | `hv_001` |

The digits after the prefix are a convention, not a constraint — `q_flynn-1850`
is as valid as `q_002` — with one exception: an `ev_` id must be the prefix
followed by digits only (`ev_001`, `ev_17`).

GedcomX IDs (person IDs like `I1`, source description IDs like `S1`) use their own conventions from `tree.gedcomx.json` and are referenced as foreign keys.

### Date and timestamp formats

Two distinct formats appear in this file, and the distinction is enforced.

| Format | Fields | Shape |
|--------|--------|-------|
| **Date** | `project.created`, `project.updated`, `questions[].created`, `questions[].resolved`, `plans[].created`, `sources[].access_date`, `person_evidence[].created`, `localities[].created`, `localities[].updated`, `namesakes[].created`, `hit_verdicts[].created` | `YYYY-MM-DD` exactly — `2026-05-01`. No time part, no month- or year-only form. Enforced by both validators |
| **Timestamp** | `log[].performed`, `timelines[].generated`, `evaluations[].timestamp`, `proof_summaries[].updated` | ISO 8601 date-time **with an explicit timezone** — `2026-05-01T10:15:00Z` or `2026-05-01T10:15:00+01:00` |

Write the colon form with a `Z` or a numeric offset and both validators accept
it. Two footnotes for anyone reading a file rather than writing one:

- For `log[].performed`, `timelines[].generated` and `proof_summaries[].updated`
  the time part may also use
  dashes instead of colons (`2026-05-01T10-15-00Z`), with optional fractional
  seconds after either a dot or a dash. That tolerance exists so a timestamp can
  double as a filename on filesystems that disallow colons. Nothing in the
  corpus writes that form today.
- `evaluations[].timestamp` is the one timestamp the two gates disagree on. The
  JSON Schema types it as a plain `date-time` rather than the pattern above, and
  `validate_research_schema` only checks that it parses as a date at all — so a
  naive local time with no offset slips through there while an equivalent value
  in `performed` does not. Section 5.12 requires UTC; treat that as the rule.

These formats govern the *bookkeeping* fields above. They do **not** govern
`assertions[].date` or `timelines[].events[].date`, which hold genealogical
dates as encountered in records and are deliberately free-form — see
Sections 5.6 and 5.10, and `simplified-gedcomx-spec.md` Section 4.5 for the
date patterns the standardizer recognizes. One writer is stricter: `timeline_build`
writes event dates year-first (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`, `~` for an
approximate date, `YYYY-YYYY` for a range) and keeps the record's own wording in
the event's `description` (`timeline-build-tool-spec.md`).

---

## 4. Ownership Table

Each skill writes to its own section and reads from others. Skills must never write across section boundaries.

**The writer sets below are a rendering of each row's `callers` in
`docs/specs/schemas/ownership.json`, which is the machine-readable declaration
the checks read.** This table adds what the manifest does not carry — who *reads*
each section, and how an entry is retired. When the two disagree, the manifest is
right and this table is stale: it was, on four rows, until the manifest was
promoted out of a pytest validator.

`callers` is the field that says **who may write**, so it is the one rendered
here. The manifest carries two more caller fields and neither appears in these
tables, because neither widens permission: `hookCallers` names the agent the
plugin `PreToolUse` hook permits on a row claiming the `hook` plane, and
`agentCallers` records the non-owner agents that write the row — both are
described under "Who actually writes a row" below.

| Section | Written by | Read by | Mutation rule |
|---------|-----------|---------|---------------|
| `project` | init-project (objective, title, subject_person_ids, verify_request — at creation), the main conversation (objective, when the user asks), proof-conclusion (status, updated); `research_append` (status `completed` → `active`, by tool identity, when a write leaves a question unresolved) | all | Mutable (status, updated, objective). Any skill may refresh `updated` alone — it is a per-session activity ping. `objective` is rewritable by the main thread only — the plugin hook denies it to every subagent. `title` and `subject_person_ids` are **set-once**: `research_append` refuses to rewrite one that already holds a value, because every later step plans against them, so they are fixed for the life of the project |
| `researcher_profile` | init-project (at creation, fixed values); any caller may correct a field later | the main thread (research, forget-and-rederive) reads `narration_guidance`; the plugin agents carry a fixed Narration line and do not | Mutable, deliberately **not** set-once — a researcher who picked the wrong experience level needs a route that is not starting over. Written through `research_append` as a singleton section. Optional: the object is created on its first real write, and an agent must never fabricate one, since a wrong profile is indistinguishable downstream from a real one while an absent one has a working fallback everywhere |
| `questions` | question-selection (new questions); research-exhaustiveness (`status` up through `exhaustive_declared`, `search_stop`); proof-conclusion (`status` → `resolved`, `resolved` date, `resolution_assertion_ids` on the question being concluded) | research-plan, all downstream | Mutable; never delete. **A question is never retired** — `question_status` has no supersede value, so `status` only advances through the transitions in the Written-by column. An overtaken question stays as it is. A `resolved` write is additionally refused by `research_append` unless a proof summary already references the question. Two further `research_append` preconditions guard the exhaustiveness pair: `status: "exhaustive_declared"` requires `search_stop.stopped_because` to be a stop-gate value (`question_answered`, `record_exhausted`, or `nothing_further_reachable`) — checked from either side, on the post-merge entry — and a gate-value `stopped_because` is refused while an item on the question's **active** plan is `in_progress` **or `planned`** (checked against the pre-call snapshot, since plan-item completion is the search work's step — a superseded or completed plan's items never block, or a re-planned question could never be declared) |
| `plans` | research-plan; search-records, search-external-sites, search-full-text, search-images, search-hints (`items[].status`); `extraction_append` (`items[].status`, `in_progress` → `completed` only, by tool identity) | log, question-selection | Mutable; old plans set to `superseded`, never deleted. research-plan owns plan and item structure; the search skills update only an item's `status` after executing it (search-hints sets the status of its `fs_hints` review item) |
| `log` | search-records, search-full-text, search-external-sites, search-images, search-hints (one entry per hint it accepts or rejects, or per verdict the researcher states), survey-surname; `extraction_append` (its own `record_read` entry per record it reads live; an earlier uncited read is cited instead) | question-selection, all | **Append-only; entries never modified or deleted.** No single skill owns the section — `research_log_append` owns entry structure and id allocation, and takes no `section` argument |
| `sources` | `extraction_append` (by tool identity), citation (the plugin hook denies a `research_append` to the section to every other caller) | all | Mutable (citation can be refined); never delete. citation refines and never creates — see §8 "Source ownership" |
| `assertions` | `extraction_append` (by tool identity) | timeline, conflict-resolution, proof-conclusion, question-selection | Classifications are set in code at extraction and not refined afterward; `research_append` refuses every assertions write except an update setting only `informant_bias_notes`. A wrong extraction is corrected only by `extraction_append`'s re-extraction, which retires the old assertions with `superseded_by` (§5.6). Never delete. convert-dates was listed here and never could write: its only tool is `convert_calendar` and it holds no writer tool |
| `person_evidence` | person-evidence; `extraction_append` (attachment links, by tool identity) | all downstream | Mutable (confidence, rationale); never delete, use superseded_by. The one removal is `research_append`'s unanchored-person sweep, which takes out the links naming a minted person it removes (`research-append-tool-spec.md` §5.11). An attachment link (`speculative`, no `match_score`, `ATTACHMENT_LINK_RATIONALE`) is only ever superseded |
| `conflicts` | conflict-resolution | question-selection, proof-conclusion | Mutable (status, analysis, preferred_assertion_id) |
| `hypotheses` | the hypothesis-tracking agent | question-selection, proof-conclusion | Mutable (status, assertion lists, ruled_out fields) |
| `timelines` | timeline; `timeline_build` (person timelines, by tool identity) | question-selection, conflict-resolution | Regeneratable; replaced wholesale when regenerated. `timeline_build` writes only a person's own timeline (no `hypothesis_id`) and updates it in place on a rerun |
| `proof_summaries` | proof-conclusion | (terminal) | Mutable (tier, narrative can be revised) |
| `evaluations` | **the gps-mentor agent** | proof-conclusion, question-selection | Retire an entry by pointing `superseded_by` at its replacement; never delete. The owner is an agent, and the harness ownership check keys on the calling *skill's* name, so this row is not enforced there; the plugin hook routes the section to the gps-mentor agent instead, denying every other caller including the main thread |
| `localities` | locality-guide | research-plan (+ the Research Viewer) | Mutable; never delete — a re-survey of the same place refreshes the existing `loc_` entry in place (there is no status field to supersede). Optional section — absent on projects that predate it. `search-records` does NOT read it (research-plan pre-translates the fact into `plan_item.rationale`) |
| `warning_justifications` | (none — writer-tool only) | none: no tool returns it (`research_query` excludes it, `project_context` omits it) | Append-only; written by `tree_edit`, `tree_correct`, `merge_tree_persons`, `materialize_facts` as a side-effect of a justified write. Each entry carries `warning_id`, `justification`, `person_ids`, `tool`, `recorded_at`. |
| `namesakes` | search-records (the owner: the plugin hook routes the section to it), with search-images and search-full-text as co-writers; `research_append` stamps `record_persona_ids` and `birth_year`, and fills in `birth_year` on a row of a person a call links | `research_append` (the namesake cap and its §5.6 warning), `merge_tree_persons`, `materialize_facts` (the copy gate), `tree_edit` and `tree_correct` (the citation check) | Mutable (`name`, `place`, `time_period`, `record_ids`, `log_entry_ids`, `notes`); never delete. A row is never retired, and `research_append` refuses an update that sets `person_id`, `record_persona_ids` or `birth_year` (Section 5.15). Optional section — absent until a namesake is recorded |
| `rejected_links` | person-evidence | any caller via `research_query` | Immutable except `reason`, which may be filled in later; `research_append` refuses an update that sets any other field (Section 5.14). Never delete — the whole point is that the record outlives the session that made it. The one removal is `research_append`'s unanchored-person sweep, which takes out the entries naming a minted person it removes (`research-append-tool-spec.md` §5.11). Optional section — absent on projects that predate it. Sole owner: ruling a candidate link out is `person-evidence`'s judgement and no other skill produces it. **No skill body reads this section**: the re-link refusal is a `research_append` precondition, not a rule anyone has to remember (ADR-0011). It is queryable so an agent can *explain* a refusal, not so it can enforce one |
| `hit_verdicts` | the evaluate-search-results agent (sole writer: the plugin hook routes the section to it); `research_append` rewrites `hit_id` to the stored form and folds a repeat append into an update | any caller via `research_query`; `merge_tree_persons` | Mutable (`verdict`, `new_vital_info`, `rationale`); never deleted, except that `merge_tree_persons` removes a collapsed person's row that agrees with its survivor's on the same hit. A row is never retired, and `research_append` refuses an update that sets any other field (Section 5.16). Optional section — absent until a hit is evaluated |

`research_append` also accepts a `plan_items` pseudo-section, which addresses
`plans[].items[]` rather than a top-level property of this file. It carries the
same writers as `plans`, and the manifest gives it its own row so the tool's
vocabulary leaves no hole.

**General rule:** Append-only sections (`log`) are never rewritten. All other sections
allow field updates but skills must preserve IDs and never delete entries. This lets you
reconstruct project history from the file alone.

**How an entry is retired depends on the section, and most sections have no supersede
mechanism at all** — so do not reach for one generically. There are exactly three:

| Mechanism | Where it exists | How |
|---|---|---|
| A `superseded` status value | `plans` **only** — it is the one status enum that defines one (see the enum table above) | Set `status: "superseded"` on the old plan |
| A `superseded_by` pointer | `person_evidence`, `evaluations`, `assertions` | Point the old entry's `superseded_by` at the new entry's id. An assertion with no replacement takes the literal `"retracted"` and a `superseded_reason`; only `extraction_append`'s re-extraction retires one (§5.6) |
| None | `questions`, `conflicts`, `hypotheses`, `sources`, `localities`, `proof_summaries`, `namesakes`, `hit_verdicts` | Update the entry in place. `conflicts` and `hypotheses` reach a terminal state through their own status values (`resolved`/`moot`, `ruled_out`); the rest simply stay current |

Writing a status value the section's enum does not define is rejected by
`validate_research_schema`, so an instruction to "supersede with status" on a section in
the third row is not a style preference — it is a write that cannot succeed. Skill prose
has told an agent to do exactly that: `question-selection` carried three instructions to
retire a question with `superseded` / `answered`, values `question_status` has never
defined, and every such write was rejected on validation.

### Who actually writes a row — `callers`, `hookCallers`, `agentCallers`

The manifest's checks all used to run one way: every name a row lists must
resolve to something that ships. Nothing ran the other way, so a writer that
existed in the plugin and was missing from the manifest was invisible. The
`record-extractor` agent (since retired) held `research_log_append` under all three server
spellings and called it a dozen times across the committed e2e corpus while
appearing in no row — for as long as that was true, no check could see it.

`ownership-manifest.test.ts` now runs both directions. The second one reads each
agent's `tools:` and each skill's `allowed-tools:` frontmatter — parsed as YAML,
with a string value split on commas and whitespace — and requires the manifest to
name every holder of a writer tool on every row that tool reaches for it. An
agent with no `tools:` key inherits every tool, so it is read as holding every
writer. Its writer-tool vocabulary comes from the engine, never from the
manifest's own `writerTools` — a guard that took both sides from the manifest
would compare it to itself and pass green. It is `OK_FALSE_IS_FAILURE` in
`src/tool-result.ts` minus `NOT_A_DOCUMENT_WRITER`, and a second test requires
that list to equal the tools whose code writes a document: every tool module
that reaches an `atomicWriteJson` / `atomicWriteBoth` use through its value
imports, read from each module's TypeScript syntax tree (so comments, strings and
type-only imports never count).
A third fails any `ProjectStore` write made outside `src/store/` and the named
non-document write sites, so no document write can bypass those two functions.

**The check is per row.** For each (holder, writer tool), the rows the manifest
names the holder on must equal the rows the tool reaches:

- A tool a row's `toolAuthorized` names is authorized there by tool identity,
  for every caller, so the row names no holder for it: `merge_tree_persons` on
  the research.json rows it repoints ids in, and `research_append` /
  `extraction_append` on tree `persons`, which they reach only through the
  assertion-backlink fact rewrite and, for `research_append`, the `primary`
  clear (Decision 34); and `research_append` on tree `relationships`, which it
  reaches only through that clear, on a Couple fact. The unit plane reads the same field
  (`harness/ownership.py:writer_tool_sets`) and still requires the delta to be
  that tool's own write. Widening `callers` instead would grant the section by
  any path, which is why these writers are not callers.
- Every other writer tool but `research_append` writes the sections it writes
  whoever calls it, so it reaches every row whose `writerTools` lists it.
- An agent's `research_append` reaches the rows the plugin hook leaves it: its
  `AGENT_WRITABLE_SECTIONS` lane, minus any section `OWNED_SECTIONS` routes to
  another agent, and a tree row only through the one section that writes it —
  tree `persons` via an `assertions` update, tree `sources` via a `sources`
  append — plus the `primary` clear on tree `persons` and `relationships`,
  which tool identity authorizes and no section routes. That tool and that map are the manifest's `hookRouting`, the one
  copy both the packaging guard and `make e2e-writer-attribution` read, and
  `plugin-hooks.test.ts` pins the tool to the one the hook gates. Every agent
  granted `research_append` must have a lane (`plugin-hooks.test.ts`, which
  reads an agent with no `tools:` key as holding it), so this is always
  decidable.
- A skill's `research_append` is confined by nothing static — the op names the
  section, and the hook does not lane the main thread. For that pair the check
  asks only that some row names the skill; which sections it writes is enforced
  at run time by the unit plane, against exactly these `callers` rows.

**What a row lists for a holder differs by field.** `callers` is a permission,
so a name there counts for every writer tool on its row. `hookCallers` is the
hook's permission, and the hook routes `research_append` alone, so a name there
counts for that tool only — a hook row that also lists `merge_tree_persons` does
not list its agent for it. An `agentCallers` entry is
`{"agent": …, "tools": […]}` and counts only for the tools it names: the writer
tools that agent reaches the row with. `person-evidence` on tree `persons` is
paired with `materialize_facts` and `tree_edit` alone, so the six other tree
writers that row lists do not make it count as listed for them: grant it a new tree writer and the
guard reds until the manifest names that tool for it on every row it reaches. A
second test fails an entry that names no tool, a tool its row does not list, or
one the agent is no longer granted.

**The skill half reads the declared grant.** `allowed-tools:` is a grant, not a
restriction, so a skill body calling a tool it never declared is invisible to any
frontmatter read. `test_tool_allowlist` (`eval/harness/validators/test_universal.py`)
is what sees that call, and it is advisory in the unit tier.

Three fields make up the listed set, and which one a writer goes in is a single
rule with no exceptions:

| Field | Holds | Read by |
|---|---|---|
| `callers` | who **may** write the row: every permitted skill, the row's own owner when that owner is an agent, and an agent that owns a unit suite (`agent:citation`) | the unit plane (`harness/ownership.py`'s `writer_sets`), the writer tables above, the actual-writer direction (`ownership-manifest.test.ts`), `plugin-hooks.test.ts`, and `make e2e-writer-attribution` |
| `hookCallers` | the agent the plugin `PreToolUse` hook permits, on a row claiming the `hook` plane | `plugin-hooks.test.ts`, which pins it against the hook's hardcoded map; the actual-writer direction; `make e2e-writer-attribution` |
| `agentCallers` | the non-owner **agents** that write the row, each paired with the writer tools it reaches the row with | the actual-writer direction, `plugin-hooks.test.ts` (against the hook's lanes), and `make e2e-writer-attribution` — never as a permission |

A fourth field, `toolAuthorized`, names no caller: it lists the writer tools a
row authorizes by tool identity, for whoever calls them. The unit plane reads it
(`writer_tool_sets`, then checks the delta is the tool's own write), and the
actual-writer direction and `make e2e-writer-attribution` read it to skip that
(holder, tool) pair on that row.

A non-owner agent goes in `callers` only when it owns a unit suite. The unit
plane keys on the suite subject's frontmatter `name` and has no view of which
*other* agent made a call, so the one agent it can attribute a write to is the
suite's own subject: `agent:citation` on `sources`, whose suite
is `eval/tests/unit/citation/`. `writer_sets(..., subject=)` resolves it there,
and `test_a_unit_plane_agent_caller_is_a_suite_subject` keeps the exception one
name wide. Every other non-owner agent goes in `agentCallers` or
`hookCallers`. The owner is the other exception — `gps-mentor` on
`evaluations` — because a row must list its own owner among its callers.

When a thin-skill pair converts to direct delegation (the skill directory is
deleted, the agent becomes the direct entry point), ownership rows are updated
per-field rather than a simple prefix swap. For the `person_evidence`
research.json row the `callers` entry (`skill:person-evidence`) is dropped and
`hookCallers` gets `agent:person-evidence` — signalling that the agent
authorizes only via `research_append`, not all writerTools. For tree.gedcomx.json
rows (`persons`, `relationships`) the `callers` entry is dropped and a new
`unitCallers` field carries `agent:person-evidence` — unit-plane authorization
only; `listed_writers` (e2e attribution) does not read `unitCallers`, so e2e
enforcement is unaffected. `writer_sets` reads all three fields (`callers`,
`hookCallers`, `unitCallers`) and resolves an `agent:X` entry to `X` when `X`
is the suite subject. `agent:person-evidence` on `person_evidence`, `persons`,
and `relationships` is the first instance of this pattern.

**`agentCallers` records who wrote; it does not widen who may.** Nothing reads
it as a permission grant: `writer_sets` reads `callers`, `hookCallers`, and
`unitCallers` — not `agentCallers`. That is what makes the field free: you can
name an agent in `agentCallers` for attribution without authorizing it at the
unit plane, because the loader never reaches that field.

Two alternatives were weighed when this landed (lead ruling 2026-09-18). A
blocking guard with a waiver table was rejected because it would put the known
gaps in the one place future drift could also hide. Dropping the `unit` plane
from the five rows that name agent writers was rejected because it would remove
the only enforcement plane over `tree.gedcomx.json` as a side effect of adding a
lint.

The observed counterpart is `make e2e-writer-attribution`, which reads what the
committed corpus records a subagent actually calling. It is weaker — a writer
that never fired is invisible to it — and it catches one thing the static side
structurally cannot: a delegation to an `agent_type` that is not a shipped unit
at all. `general-purpose`, the stand-in the model falls back to when a bare-name
delegation fails to resolve, is neither a skill nor an agent and can never be
listed in any row, so the report classifies it as its own finding rather than as
a manifest gap.

### Ownership for `tree.gedcomx.json`

Three sections (`persons`, `relationships`, `sources`) carry overlapping writer sets:

| Section | Written by | Read by | Mutation rule |
|---------|-----------|---------|---------------|
| `persons` | init-project, tree-edit, proof-conclusion, person-evidence, forget-and-rederive | (terminal — the deliverable) | Mutable; preserve IDs |
| `relationships` | init-project, tree-edit, proof-conclusion, person-evidence, forget-and-rederive | (terminal) | Mutable; preserve IDs |
| `sources` | init-project, tree-edit, proof-conclusion, `extraction_append`, forget-and-rederive (removal only) | (terminal) | Mutable; preserve IDs. **The person-evidence skill is not a writer here**: `materialize_facts` attaches a source *ref* to a person or a fact, it does not mint a source description. The person-evidence *agent* holds `tree_edit`, whose `add_source` does, so the manifest records it in this row's `agentCallers` |

`init-project` writes the initial stub persons at project creation;
`tree-edit` applies user-directed changes; `proof-conclusion` lands the
*conclusion* on the tree — marking the concluded value `primary`, which any
writer may set only on a fact a live affirmed claim at `probable` or better
covers (Decision 34), and writing the concluded relationship (see Section 8 "tree.gedcomx.json
update timing" and [`simplified-gedcomx-spec.md`](simplified-gedcomx-spec.md) §1).
`person-evidence` **owns the household skeleton**: it mints a `person`
when a newly discovered persona matches no one in the tree — with its
first sourced evidence facts, via `materialize_facts` create-or-enrich,
never a name-only stub — and writes the parent-child / spouse edges via
`add_relationship` (see Section 8). Extraction (`extraction_append`) is
**assertion-only**: it writes `sources` (the GedcomX `S` entry that
mirrors each `src_` it appends to `research.json`) plus the assertions,
and is **not a writer of `persons` or `relationships`**. The validator
still admits, by tool identity, two derived tree deltas: an assertion
update that rewrites `place`/`standard_place`/`date`/`value` on a fact
already carrying that assertion's `assertion_id`
(`tree-materialization-spec.md` §4.4), and `research_append`'s `primary`
clear (Decision 34 of `docs/plan/conclusion-tree.md`), which removes `primary`
from a person or Couple fact whose covering claim the same call lowered or
removed; nothing else. Nothing reaches
it today: `research_append` refuses every assertions write except an
update setting only `informant_bias_notes` (genealogist ruling
2026-10-05, option B), and `extraction_append` makes one update only, which
appends a question id to `extracted_for_question_ids` and touches no fact
attribute. There is
currently no path to correct an assertion's value; a disputed reading
goes in a conflict.
`forget-and-rederive` is the fifth writer of `persons` and `relationships` and
the only **subtractive** one: `tree_forget` removes a slice of the tree so it can
be re-derived from records as a practice run. It mints nothing. In `sources` it
only removes: the `source` selector removes a description the researcher names,
with every citation of it. The harness's
`test_tree_ownership_table` universal validator enforces this ownership, reading
the same `docs/specs/schemas/ownership.json` as the research.json half — and only
inside a paid per-skill eval run, which is the whole of this rule's enforcement
today. Nothing checks it in Cowork or on the hosted path.

---

## 5. Section Schemas

### 5.1 `project`

Single object (not an array).

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Project ID (`rp_` prefix) |
| `objective` | string | yes | The overarching research goal |
| `subject_person_ids` | string[] or null | no | GedcomX person IDs of the research subjects. Null at creation if no GedcomX person exists yet; set after the first person_evidence link. Array supports multi-subject projects (tracing a couple, resolving which of several same-name candidates is the target). |
| `status` | `project_status` | yes | Current status |
| `created` | string | yes | ISO 8601 date |
| `updated` | string | yes | ISO 8601 date |
| `title` | string | no | Agent-written concise session name (3-6 words), like a Claude chat title — summarizes the objective for the session list. Absent on legacy projects, where the control plane derives one from `objective`. |
| `verify_request` | string | no | The researcher's own words, from the message that started the project, asking to verify a particular relationship, fact or source of the subject or saying one is wrong ("verify his parents"). Written by `project_create`'s `verifyRequest` at creation, never afterwards. While the project has no question, `project_context`'s `nextStep` quotes it, so the first question's turn removes it as a clean slate (`tree_forget` with `cleanSlate`) before choosing the question. Absent when the opening message asked for nothing in particular to be verified. |

### 5.1.1 `researcher_profile`

Optional single object. Captures per-project context about the
researcher. `experience_level` and `narration_guidance` are written once by
`init-project` as fixed values (`novice` and the house-style string, lead
ruling 2026-09-18) in the same non-blocking opening turn that asks the
project's research objective; nothing about the researcher is asked.
`intended_audience` and `subscriptions` are not written by it (see their rows
below). Read
by the main thread (research, forget-and-rederive), which adapts its narration
density to `narration_guidance` and restyles each returned agent summary in it
(the plugin agents carry a fixed Narration line and do not read it).
`search-external-sites` reads `subscriptions`
only to flag a site the researcher has named but has no access to on
file. All fields optional — absence falls back to default narration. To update mid-project, edit this section
directly.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `experience_level` | string | no | One of `novice`, `intermediate`, `experienced`, `professional`. Always `novice` at creation; a later user setting owns changes. |
| `subscriptions` | string[] | no | How the researcher can reach pay-walled sites. Enum: `Ancestry`, `MyHeritage`, `FindMyPast`, `Newspapers.com`, `GenealogyBank`, `FindAGrave-Plus`, `FamilySearch-Partner`, `LibraryAccess`, `other`, `none`. **No longer written by `init-project`** — the question was dropped 2026-08-31 rather than the field, because removing the field would be a five-site schema change and buys nothing. Access is now assumed available for every site, and the field records it only when a researcher volunteers it unprompted; absent is the normal state, and `["none"]` is not written as a default because it asserts the researcher said they have nothing. Any value written is still normalized to the enum exactly. |
| `narration_guidance` | string | no | The house-style instruction text, fixed at creation. The main thread reads and follows it directly; its one source is the engine constant `HOUSE_RESEARCHER_PROFILE`. |
| `intended_audience` | string | no | Free text naming who the finished write-ups are for (e.g. "my cousins, none of them researchers"; "submission to NGSQ"). Read by `gps-mentor`'s narrative-craft checks (`gps-mentor-agent-spec.md` §6.4) so audience calibration is judged against a stated audience instead of inferred from the prose. **Not** written by `init-project` — the opening turn asks only the research objective (stored in `project.objective`) and nothing about the researcher. Set this by hand when it matters, and when it is absent the mentor infers the audience and says which one it assumed. |

### 5.2 `questions`

Array of question objects.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Question ID (`q_` prefix) |
| `question` | string | yes | The specific research question |
| `rationale` | string | yes | Why this question matters to the objective |
| `selection_basis` | `selection_basis` | yes | Why this question was chosen |
| `question_kind` | `question_kind` | no | `enumerative` when the question asks for every member of a set of people ("Who were the children of X?"), which carries `research-plan`'s breadth obligation (birth, marriage, death, census and probate, or a `skipped` item saying why one is absent); `targeted` otherwise, where a narrow plan stays legitimate. Set by `question-selection` at creation. Absent on questions written before the field existed |
| `audits_tree` | boolean | no | `true` when the question tests whether the tree's own attributions (its people, relationships, facts or attached records) are right: every question written for an objective that asks that, and any question verifying a premise the tree holds. Kept separate from `question_kind` because an audit of a set ("which of his attributed children are his") is also `enumerative` (lead, 2026-11-13). Read by `research_append`'s circular-corroboration gate, whose audit arm refuses a `confident` link to a starting-tree person who already cites the linked record unless another record corroborates it (`research-append-tool-spec.md` §5). Set by `question-selection` at creation; absent means not an audit |
| `priority` | `priority` | yes | Question priority |
| `status` | `question_status` | yes | Current status |
| `depends_on` | string[] | yes | Question IDs this question depends on (may be empty; each ID must reference an existing question) |
| `unblocks` | string[] | yes | Question IDs this question unblocks (may be empty; each ID must reference an existing question) |
| `created` | string | yes | ISO 8601 date |
| `resolved` | string or null | yes | ISO 8601 date when resolved, or null |
| `resolution_assertion_ids` | string[] | yes | Assertion IDs that resolved this question (may be empty) |
| `search_stop` | object | yes | See below |
| `date_window` | string | no | `"YYYY-YYYY"`, start not after end: the years whose records could answer this question, written by question-selection. The JSON Schema pattern checks the shape; only `validate_research_schema` checks the order. `research_append` warns when the question's plans leave more than half of it unsearched (`guardrail-enforcement-spec.md` §"A plan should reach its question's date window"). Absent on questions written before 2026-10-28, which are never judged |

**`search_stop`** — Why searching stopped on this question and what could not be reached. The GPS requires an explicit claim that research is reasonably exhaustive, with references to the log entries and a 7-Point Stop Criteria assessment. Renamed from `exhaustive_declaration` (2026-10-07); legacy documents with `exhaustive_declaration.declared === true` are read via the `isStopGateSatisfied` helper.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `stopped_because` | `stopped_because` or null | yes | Why searching stopped; null on a newly created question. The three stop-gate values permit `status: "exhaustive_declared"` and the two CONCLUSIVE tiers, `proved` and `disproved`; `probable`, `possible` and `not_proved` are writable on a non-gate stop too, which is what lets the "not exhaustive" choice offer concluding at all; the two non-gate values keep `in_progress` |
| `justification` | string or null | no | Prose explaining why the search stopped |
| `log_entry_ids` | string[] | yes | Log entry IDs supporting the stop claim (required non-empty when `stopped_because` is a gate value). On a write that sets `search_stop` with a non-null `stopped_because`, `research_append` fills it with every entry the question owns, on every plan's items and the uploads closing their hand-offs (`questionOwnedLogEntries`, the set `weighed_log_entry_ids` uses), followed by any other entry the caller cited |
| `stop_criteria` | object or null | yes | Null when `stopped_because` is null or a non-gate value; required object when `stopped_because` is a gate value. Always present as a key (null, not omitted) for consistency. See below |
| `not_reached` | object[] | yes | Sources that could not be reached, each with `kind`, `description`, `log_entry_id` and `wiki_title` (both nullable). May be empty. See below |

**`stop_criteria`** — Structured assessment against the GPS 7-Point Stop Criteria. Each field is a brief assessment (1-2 sentences), at most 800 characters: `research_append` refuses a longer one on any op that writes `search_stop` (over 188 committed `stop_criteria` objects, measured 2026-11-02, it refuses 38, p90 708 — `research-append-tool-spec.md`).

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `goal_alignment` | string | yes | Have the results provided a convincing answer to the research question? |
| `repository_breadth` | string | yes | Have all potentially relevant repositories and informants been addressed? For identity and relationship questions, also consider whether FAN (Family, Associates, Neighbors) research has been attempted when direct evidence is insufficient. |
| `original_substitution` | string | yes | Has derivative information been replaced by original records wherever possible? |
| `independent_verification` | string | yes | Have at least two independent sources been used to verify the data? |
| `evidence_class` | string | yes | Does the evidence include at least one original record with primary information? |
| `conflict_resolution` | string | yes | Have all discrepancies been resolved through reasoning? |
| `overturn_risk` | string | yes | What is the likelihood that new evidence would overturn this conclusion? |

**`not_reached` entries** — Each entry records a source that could not be accessed during the search. Built only from things the agent already produces — never from an uncited claim about what might exist offline. A `wiki_named_untouched` entry repeats a claim made by a wiki page the project read, and names that page in `wiki_title`.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `kind` | `not_reached_kind` | yes | What type of barrier prevented access |
| `description` | string | yes | Brief description of what could not be reached |
| `log_entry_id` | string or null | yes | Log entry that corroborates the barrier; null when no direct search produced it |
| `wiki_title` | string or null | yes | FamilySearch Research Wiki page title; non-null when `kind` is `wiki_named_untouched`; null otherwise |

**Where `handed_to_user` entries come from (lead, 2026-10-16).** research-exhaustiveness builds them from the research log, not from `project_context.awaitingUser`. A hand-off is an `external_site` log entry on the question's plan items with `outcome: "partial"` and `capture_received: false`. It stays an entry unless a *later* entry in `log[]` on the same question's plan items with the same `url_generated` has `capture_received: true`. Those are the entries `research_query` returns for the question, and where a capture for the hand-off is logged. A later entry without a capture, such as a `negative` the agent wrote because it had no subscription, does not close it, and `log_entry_id` names the original hand-off, not the closer. Why: `closesHandOff` (`project-context.ts`) closes a row on any later non-`partial` entry, including one the agent wrote itself, so in an October 2026 alpha session `awaitingUser` dropped an agent-closed Ancestry civil-register hand-off, and the user was told the record was unreachable without being given the link again. Considered and not chosen:
- Widening `awaitingUser`: a "no access" reply would stop closing a row, so the user would be shown links they cannot open as still waiting on them.
- A new `project_context` field: a tool-contract change for data the log already holds.
- A `research_append` precondition refusing a `search_stop` that omits an uncaptured hand-off: engine work for 1 agent-closed hand-off in 209 committed e2e runs. This is the escalation if an e2e run shows the agent missing entries.

`paywalled` is for a paywalled hit that was never handed to the user. `wiki_named_untouched` entries come from the `guide_markdown` of a locality the project already holds. `wiki_title` is the page title from `pages_read[].url` (the segment after `/wiki/`), never the `pages_read[].section` enum, which the validator would also accept.

`deferred` is the one kind that names a source the agent **chose** not to reach rather than one it could not, which is why this field reads "not reached" and not "unreachable". Step mode's "not exhaustive" choice (decision 21) writes one entry per source this question never planned, so the declaration states what it is leaving instead of omitting it, and the researcher being offered the choice can see what searching on would cover. The film, image or URL goes in `description`, which a `deferred` entry must carry non-blank (validator and schema both): "Search more" plans from these entries, and one with no description names nothing to plan.

### 5.3 `plans`

Array of plan objects. When a plan fails and is re-planned for the same question, a new plan is created and the old one is set to `superseded`.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Plan ID (`pl_` prefix) |
| `question_id` | string | yes | The question this plan addresses (`q_` reference) |
| `status` | `plan_status` | yes | Current status |
| `created` | string | yes | ISO 8601 date |
| `items` | object[] | yes | At least one plan item (see below). Enforced by the validator, so a plan cannot be created empty and filled later: the item writes belong in the same `research_append` call as the shell. `packages/schema`'s TypeScript mirror types this as a non-empty tuple for the same reason |

**Plan items:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Plan item ID (`pli_` prefix) |
| `sequence` | number | yes | 1-based execution order |
| `record_type` | string | yes | Type of record to search: `census`, `vital_record`, `probate`, `land`, `church`, `military`, `newspaper`, `cemetery`, `tax`, `immigration`, `court`, `other` |
| `jurisdiction` | string | yes | Human-readable place description (e.g., "Schuylkill County, Pennsylvania") |
| `date_range` | string | yes | Target date range (e.g., "1840", "1830-1850") |
| `repository` | `repository` | yes | Where to search (see open enums in Section 2) |
| `rationale` | string | yes | Why this record set for this question |
| `fallback_for` | string or null | yes | `pli_` ID of the plan item this is a fallback for — an item of the same plan — or null. `validate_research_schema` rejects any other value, so every writer does. |
| `status` | `plan_item_status` | yes | Current status. An `in_progress` item on an active plan is set to `completed` by `extraction_append` once **any** of its plan-tied positive or partial `record_search` or `fulltext_search` entries lists, in its sidecar, a record or full-text hit that now has an assertion (lead, 2026-10-19; `fulltext_search` added by Richard, 2026-10-28). The rule is ANY, not every: "every entry" left 124 of 617 previously-completed FamilySearch items stuck on the 2026-10-19 corpus probe, and one extraction already puts the item's evidence in hand (lead, 2026-08-23). Once `completed`, a later `in_progress` write leaves it `completed`. An item whose searches all found nothing is disposed of by research-plan |
| `skip_category` | `skip_category` | no | Why a `skipped` item was skipped, as something the exhaustiveness gate can read; `status` alone cannot tell these apart. Two of the seven — `inaccessible` and `no_coverage` — say the source could not be evaluated at all; the other five are decisions taken with the source reachable. That split is the line the gate's pursued-and-unavailable exception turns on. See the discussion below |
| `skip_reason` | string | no | One line on why this item was skipped. Distinct from `rationale`, which is why the item was *planned* — without this field that prose lands in `rationale` and corrupts a required one |
| `collection_url` | string | no | The curated collection an external-repository item targets: the `url` of a row in `external-collections.json`, which `research_append` checks on write. The executing search uses it as its base URL; absent means a site-wide search |

### 5.4 `log`

Array of log entry objects. **Append-only — entries are never modified or deleted.** This is the core GPS audit trail. Every tool call that searches for records must produce a log entry, including searches that return no results.

Reference-lookup entries (`tool` is `wikipedia_search`, `wiki_search`, `wiki_read`, `historical_context`, or one of the report-only agents' tools `source_evaluation`, `check_warnings`, `translation`, `convert_dates`, `validate_schema`) record a looked-up article, wiki guidance, overview or report rather than a record search: the reference text itself is carried in `notes` (a report entry carries the agent's full reply) (historical-context's per-lookup entries carry `notes: null`, its overview being in its one `historical_context` entry), and `outcome` / `results_examined` hold stand-in values (`positive` and the pages read; a `wiki_search` that returned nothing, or a `wikipedia_search` that answered not-found, is `negative` with `results_examined: 0` and `notes` null — skipping the entry would leave no trace that the topic was tried, so the next session repeats the lookup; any other `wikipedia_search` error is a failed lookup, not an answer, and is not logged). These entries hold no evidence to persist, so `research_log_append`'s logging-without-persistence nudge does not count them; its pre-1880 census hedge still applies to their `notes`.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Log entry ID (`log_` prefix) |
| `plan_item_id` | string or null | yes | `pli_` reference, or null for ad-hoc searches. `validate_research_schema` enforces the `^pli_` prefix here (matching the JSON Schema and the sibling reference fields); a non-`pli_` value such as a question id is invalid. |
| `performed` | string | yes | ISO 8601 datetime with timezone |
| `tool` | string | yes | The MCP tool or method used (e.g., `record_search`, `fulltext_search`, `person_read`, `image_search`, `external_site`) |
| `query` | object | yes | Freeform object capturing the search parameters used. For `record_search` it is the call's own echo of its inputs, so a plan-item `recordType` is recorded as sent, not as the upstream types it searched: `land` searched `other`; `tax` `other` and `census`; `court` `other` and `probate`; `vital_record` and `church` `birth`, `marriage` and `death`; `cemetery` `death` (record-search-tool-spec-v2.md) |
| `outcome` | `log_outcome` | yes | Result of the search |
| `results_examined` | number | yes | Number of results examined (0 for negative). For a staged `record_search` with no caller value, the rows returned; the caller sends fewer only when fewer were triaged |
| `results_ref` | string or null | no | Relative path to the sidecar file holding this search's raw results (e.g. `results/log_005.json`). Null for nil searches and for entries whose payload could not be faithfully retained. See 5.4.1 |
| `results_available` | number or null | no | Total hits reported upstream by the tool (e.g. `fulltext_search` `totalResults`). Distinct from `results_examined`; null when the tool reports no total |
| `staged_ref` | string | no | The `results/.staging/` file the entry's sidecar was finalized from, written by `research_log_append`. Lets a re-sent, already-logged staged ref be answered with this entry from `research.json` alone, with no sidecar read. Absent on entries written before it existed, whose re-log keeps the refusal |
| `written_by` | string | no | The tool that wrote this entry itself rather than an agent logging it by hand — `"record_search"` on a nil search's entry, `"image_transcribe"` on every page that tool read in a project (`image-transcribe-tool-spec.md` §5.5.1). Lets `research_log_append` tell a tool-written nil from an agent's hand-logged repeat of the same query, so the repeat is logged as the fresh search it is, and answer a hand-log of a page the tool already logged with that entry. A `"image_transcribe"` entry is a read, not an extraction candidate. Absent on every hand-logged entry |
| `notes` | string or null | no | Free text observations, including the one-line human summary of what the search returned |
| `external_site` | object or null | yes | External site details when `tool` is `external_site`, otherwise null. See below |

**`external_site`** — Present only when the search was conducted via the generate-click-capture-analyze workflow.

Not every site here is commercial. `chronicling_america`, `digital_newspaper_archive` and `library_archives_canada` are **free to search**, and are in this workflow for a different reason: all three sit behind bot protection (Cloudflare) that blocks automated fetch from the host as firmly as from the sandbox, so the agent cannot retrieve them itself and the user's browser supplies the access. (`library_archives_canada` was reclassified on 2026-09-15: its collection-search host answers 403 with a Cloudflare challenge.) `openarch` (Open Archieven, the Dutch archives aggregator) sits with that group for a blunter reason: no challenge — HTTP 200 with full content and no `cf-mitigated` header, measured 2026-10-22 — but it TCP-drops some source networks outright, so an automated fetch from an affected range fails with no page at all. `findagrave`, `archives_gov`, `archive_org`, `billiongraves`, `digitalarkivet`, `antenati`, `american_ancestors` (subscription may still gate full results), `italian_genealogy` and `blm_glo` (the BLM General Land Office land-patent records — federal land in the 30 public-land states) are also free to search, with no fetch barrier at all — they are in this workflow only because it never fetches any site directly, not because of bot protection. `archion` (German Protestant church books, whose scans need a paid pass) and `matricula` (Catholic church books, free) are *browse* sites: `url_generated` is the parish page, and the user pages parish → register → volume → image. Do not read `external_site` as "paywalled" — read it as "the agent could not fetch this directly".

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `site` | string | yes | `ancestry`, `myheritage`, `findmypast`, `findagrave`, `newspapers`, `familysearch_web`, `chronicling_america`, `digital_newspaper_archive`, `archives_gov`, `archive_org`, `billiongraves`, `digitalarkivet`, `antenati`, `library_archives_canada`, `american_ancestors`, `italian_genealogy`, `archion`, `matricula`, `openarch`, or `blm_glo`. `digital_newspaper_archive` is the bucket for state and regional free archives (Utah Digital Newspapers, California Digital Newspaper Collection, …) — which one is identified by `url_generated`, not by a per-state enum value. `ancestry` and `findmypast` also cover their UK-locale domains (`ancestry.co.uk`, `findmypast.co.uk`) via a `locale` argument on the tool, not a separate enum value |
| `url_generated` | string | yes | The search URL presented to the user |
| `capture_received` | boolean | yes | Whether the results reached the agent. A capture need not be a file: page content already present in the conversation is a capture that arrived without one, and is recorded `true` with `capture_filename` null |
| `capture_filename` | string or null | no | Filename of the returned capture; null when the capture arrived as conversation content rather than a file. For a project upload it is the upload's name — the original, never its `<name>.txt` text layer, even when the agent read the layer |

### 5.4.1 Sidecar result files

The raw results a search returned are not stored inline in `research.json` — that file is read by every skill at startup and must stay lean. Instead each search log entry's full payload is written to a **sidecar file** in a `results/` directory in the project folder, referenced by the log entry's `results_ref`.

Sidecar file `results/<log_id>.json`:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `log_id` | string | yes | The `log_` id of the owning log entry; must match the filename |
| `tool` | string | yes | The tool that produced the payload (e.g. `record_search`, `fulltext_search`) |
| `retrieved` | string | yes | ISO 8601 datetime the search was run |
| `returned_count` | number | yes | Number of results in `payload` — the integrity check: it must equal the actual length of the payload's results array |
| `payload` | object | yes | The verbatim MCP tool response, loosely typed |

A search that returns zero results writes **no** sidecar (`results_ref` is null); the log entry's `outcome` and counts already record the nil. The `results/` directory is a third persisted location of project state, alongside `research.json` and `tree.gedcomx.json`.

### 5.5 `sources`

Array of source objects. Sources in `research.json` carry analytical metadata (classification, structured citation detail). The source descriptions themselves also appear in `tree.gedcomx.json` in simplified GedcomX format.

**1:many relationship with GedcomX:** Multiple research sources can reference the same `gedcomx_source_description_id`. This is the expected pattern when the same underlying record is accessed through different repositories — e.g., the 1850 census via FamilySearch (original image, `source_classification: "original"`) and via Ancestry (derivative index, `source_classification: "derivative"`). They are different sources of the same record, per GPS practice. The GedcomX source description represents the underlying record; the research sources represent distinct access paths with distinct classifications.

**One record acquired twice is one source.** A record is often found first as an index entry and read again later from the register image; the second extraction refines the existing source in place rather than adding a new one (`extraction_append` reports this as `sourceReuse.action: "updated_existing"`). The source keeps the `log_entry_id` of the first acquisition — it answers "when did we first acquire this record?" — while each assertion's `log_entry_id` names the research act that produced that particular claim, so the two legitimately differ and neither is stale. Whether we examined the original is answered by `source_classification` together with `transcription`/`image_filename` (or an image ARK in `url`), never by comparing the two log ids. Do not reconcile them.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Source ID (`src_` prefix) |
| `gedcomx_source_description_id` | string | yes | Foreign key to `tree.gedcomx.json` `sources[].id` |
| `citation` | string | yes | Formatted citation per Evidence Explained |
| `citation_detail` | object | yes | Structured citation breakdown. See below |
| `source_classification` | `source_classification` | yes | Original, Derivative, or Authored — classified at the source level. `original` needs stored evidence: a `transcription`, an `image_filename`, or a FamilySearch image ARK in `url` (`research_append` refuses it otherwise; `guardrail-enforcement-spec.md` §5) |
| `repository` | string | yes | Where this source is held |
| `access_date` | string | yes | ISO 8601 date when the source was accessed |
| `url` | string or null | no | URL to the digital source |
| `url_archived` | string or null | no | Web archive URL |
| `notes` | string or null | no | Quality observations and provenance chain concerns. Use this field to flag risks introduced by the access path — e.g., microfilm quality issues, OCR errors in the digitization, known indexing problems for this collection, or the number of derivative steps between the agent's access and the true original (e.g., "accessed as digital image of microfilm of original census page — two derivative steps from the original"). GPS guardrail: every step from creation to digitization can introduce error. |
| `transcription` | string or null | no | Verbatim transcription of a page-scan record, when it was read with `image_transcribe` (host-side OCR, staged and copied here by `extraction_append`). **Also the destination for a FamilySearch memory's text** — either a story's own words or OCR of a scan the `person_read` memories filter kept, both arriving as that source's `text`. The field is named `transcription` on both routes even though **a story told by a family member is not a transcription of anything**; it is the researcher's own words being recorded, so treat it as source text rather than as a verbatim reading of a document. The transcription is the model's product and is retained here rather than in a results sidecar. May be partial — see `transcription_truncated`: a capped read persists a *partial* transcription here, indistinguishable from a whole one without the marker, so a missing marker means the partiality was **not established**, not that the text is verified whole. Null for records that are not image-sourced. **Not for an untranscribed memory** — such a memory gets no `sources` entry at all: it stays in `tree.gedcomx.json` with its title and URL, which is the lead, and a `sources` entry would assert it was examined. `person_read` still returns it with a note saying the budget did not reach it, and it can be transcribed later with `image_transcribe`'s `memoryArtifactUrl`. |
| `transcription_truncated` | `true` (or absent) | no | **`true` or absent — `false` is never persisted.** `true` = `transcription` is **partial** (`image_transcribe` capped the read at its output-token limit, §6.2, and the text below the cut was not read); **absent** = **not established** — a verified-whole read, a non-image source, or a capped read whose truncation state never reached the write boundary. A whole read is recorded nowhere — the in-process cap store (§8.6) is add-only, holding only capped reads — so the persisted marker never moves an image from "partial" to "whole", and an in-place refinement that replaces a partial transcription with fuller text keeps the `true`, which may then **over-report** (accepted as an unneeded badge, never a false "verified whole"). Absence therefore means *unknown*, **not** whole — a consumer must not read a missing marker as a complete transcription. **Derived, not asserted:** `research_append` sets this at the write boundary from the tool's own record of the read, joined on the cited `image_filename` — the agent that relays the transcription never sees the `truncated` flag, so it cannot be trusted to set it (`image-transcribe-tool-spec.md` §8.6). On a `true`, a consumer must treat the transcription as incomplete rather than authoritative-negative: a missing detail may be the cap, not the record. Re-reading the same image is not a reliable remedy — the cap bounds output tokens and the OCR prompt varies with `lookingFor`, so a second read may land capped or uncapped, and in practice does not clear a recorded `true` — for a record-backed source the remedy is to pivot to the indexed record (`record_read` / `record_search`) rather than re-read. A **FamilySearch memory** scan (the `transcription` row above notes memories also land in this field) has *no* indexed record, so a truncated memory transcription simply stays partial and the marker flags it correctly — there is nothing to pivot to. |
| `image_ark` | string | no | The ARK of the page an indexed record sits on, as `record_read` gives it, with any `i=` or `groupId=` that selects the image. Written by `extraction_append` for a FamilySearch record that has one; never on a document source, and absent on sources written before the field existed. It joins a source to a read of its page (`research-append-tool-spec.md` §11.9). |
| `image_filename` | string or null | no | Project-relative path (`images/<key>.jpg`) of the saved page scan, when `image_transcribe` persisted it (a `projectPath` was supplied) — or when `person_read` retained a memory scan, which needs its own `projectPath` for the same reason and returns the ref as that source's `image_ref`. Lets the viewer show the scan beside its `transcription`. Only retained-source images survive: a best-effort TTL sweep in `research_append` GCs `images/*.jpg` that no source's `image_filename` cites (§8.5). Null when the source is not image-backed or the image was not persisted. |
| `log_entry_id` | string or null | no | `log_` reference to the search that found this source — the source→search half of the provenance chain (assertions carry the same field). Null for sources created outside the search workflow (e.g., manual record analysis). |

**`citation_detail`** — Enforces the Who/What/When/Where/Where-within framework from Evidence Explained.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `who` | string | yes | Creator, agency, or informant |
| `what` | string | yes | Title or description of the record |
| `when_created` | string | yes | Date the record was created |
| `when_accessed` | string | yes | Date of digital access |
| `where` | string | yes | Repository (physical or digital) |
| `where_within` | string | yes | Page, entry, image number, microfilm roll, certificate number |

### 5.6 `assertions`

Array of assertion objects. Each assertion is an atomic claim extracted from a record. **Assertions attach to `record_id` + `record_role`, not to a person.** Person attachment happens separately in `person_evidence`.

**Extraction policy:** Extract all facts that are relevant to any open research question, plus identifying facts (name, age, birthplace) for every person in the record who might be the subject or a FAN associate. Do not extract every field from every household member — e.g., the occupation or school attendance of an unrelated neighbor is not useful unless a question specifically targets it. The `extracted_for_question_ids` field tracks relevance; assertions extracted opportunistically (bearing on questions not yet asked) use an empty array and will be linked to questions later.

**Negative evidence (the "dog not barking"):** When the absence of information is itself a finding — e.g., "Patrick is absent from the 1870 census where he should appear" — this is an analytical inference drawn from a negative log entry. It is recorded as an assertion with `record_basis: "absent"`. The `record_id` references the record that was searched (e.g., the 1870 census for Schuylkill County), `record_role` is `"absent"`, `informant_proximity` is `"researcher"`, and `value` describes the expected-but-missing information. The `source_id` references the source that was searched. This distinguishes a negative log entry (just "nil results") from a negative assertion (the analytical conclusion that the absence is meaningful).

**What `record_basis` is not.** It is not the GPS evidence layer. Under the
Genealogical Proof Standard, evidence is *direct*, *indirect* or *negative*
**relative to the research question being asked** — a stated age is direct
evidence of age and indirect evidence of a birth year, from the same field of
the same record. `record_basis` is decided once, at extraction, with no question
attached, so it cannot carry that judgment and never did; it records only what
the record mechanically did with the value. The 2026-09-18 rename (registry in
`enums.schema.json`) removed a name that promised the GPS judgment. The consequence is
worth stating plainly: **this project persists no field holding the GPS evidence
classification.** Where that judgment is needed — choosing a proof vehicle,
weighing a conclusion — it is made in the narrative, per question, by
`proof-conclusion`.

**Two fields follow mechanically from `record_basis: "absent"`, and both are enforced.** `record_role` is the literal `"absent"`, *and* `informant_proximity` is `"researcher"` — the absence is the researcher's own conclusion; no record informant reported one, whatever the record type, so the `witness`/`household_member` proximities never apply to a negative. Neither is a second judgment call, so the validator, both JSON Schema trees and `research_append` reject the pairing rather than coercing it. Two corollaries worth stating because both are observed mistakes: a fact the record **states** is `stated`, not `absent` (a groom recorded as "single" is a stated marital status, not an absence); and a blank field on a person who **is** present is silence, producing no assertion at all. `informant` is deliberately left unconstrained — it is free text.

The rule is enforced in the forward direction only. `record_role: "absent"` paired with a `record_basis` other than `"absent"` is rejected by `research_append` but not by the validator or the schema, because every `absent` assertion in the corpus is already negative and the converse is an unexercised branch; a writer-tool precondition may be stricter than the integrity tier.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Assertion ID (`a_` prefix) |
| `source_id` | string | yes | `src_` reference to the source this was extracted from |
| `record_id` | string | yes | The record identifier (e.g., FamilySearch record ARK, Ancestry record ID, or a descriptive ID for captures) |
| `record_role` | string | yes | The role of the person within the record (e.g., `head_of_household`, `wife`, `husband`, `child_1`, `household_member_1`, `boarder_1`, `servant_1`, `deceased`, `bride`, `groom`, `father_of_bride`, `father`, `mother`, `grandfather`, `grandmother`, `grantee`, `grantor`, `registrant`, `testator`, `heir_1`, `witness_1`, `godparent_1`, `other_1`, `informant`). An OPEN enum (`^[a-z][a-z0-9_]*$`), so this list recommends rather than restricts; `enums.schema.json`'s `record_role_recommended` carries the same vocabulary. A census with no relationship column gets the SAME tokens a later census states — `head_of_household`, `wife`, `child_N`, else `household_member_N` — assigned positionally; they are labels and produce no relationship assertion. **Enforced:** `record_basis: "absent"` requires exactly `absent` (validator, both schema trees, and `research_append`); the converse is enforced by `research_append` only. See "Negative evidence" below |
| `record_persona_id` | string or null | no | The GedcomX person `id`, within this assertion's log-entry sidecar payload, that this assertion's persona corresponds to. Lets `same_person` receive the right focus person. `research_append` enforces it from the log entry's sidecar (D2 matrix, research-append spec §3.5): auto-filled with the matched result's `primaryId` for the focus role, verified when supplied. Null for FTS-, image- and PDF-sourced assertions; supplying a value there is a hard error — `fulltext_search` does stage a sidecar (as `external_links_search` did before 2026-10), but its results carry no GedcomX personas, and image/PDF stage none at all. **`record_read` DOES resolve a persona**: it stages a one-element sidecar carrying the record's GedcomX, so it is a persona-bearing producer and a value is expected rather than refused. It was absent from `PERSONA_BEARING_PRODUCERS` until the code extractor shipped, which made every `record_read` sidecar match on a field its envelope does not carry, so any persona id on an assertion drawn from one was rejected. **An accepted hint's entry** (a positive `person_record_matches` verdict) stages nothing, yet its assertions carry the id: `extraction_append` reads the record in the same call and `research_append` verifies the id against that read (research-append spec §3.5), and the document validator (D5) checks only that the assertion's `record_id` is the hinted record. A null value records that no sidecar was retained; it does **not** mean the pair cannot be scored. A non-null value also lets one `same_person` score answer for every single-person fact of that persona (research-append spec §5, the persona arm). `same_person`'s explicit arm takes two GedcomX documents and a focus id inside each and never reads this field, and its project-relative arm resolves the record itself — retained sidecar, fresh read, or a persona projected from the record's own assertions — so how the assertion was retrieved does not decide scorability either. The field is still the fastest way to name the right persona when it is set. |
| `record_document_id` | string or null | no | Tool-stamped, never the caller's: the 1:2 record ARK of the document the assertion was read from, so two documents held under one source stay apart. `research_append` stamps it on append from the log entry's sidecar (research-append spec §3.5) and drops a caller's value; an update cannot set it, and an update that changes `record_id` or `log_entry_id` removes it. Absent when the sidecar names no 1:2 document. Read only by the namesake cap's tie (a), which splits a source by document when every live assertion of the source carries one (research-append spec §5.6). |
| `fact_type` | string | yes | The type of fact: `name`, `sex`, `race`, `age`, `birth`, `christening`, `marriage`, `death`, `cause_of_death`, `duration_of_illness`, `burial`, `residence`, `occupation`, `immigration`, `emigration`, `military_service`, `religion`, `relationship`, `property`, `education`, `other`. An event's **place and date are attributes** of the event fact (`place`/`date` fields), not their own types — a birthplace is `birth` with `place` set, a place of death is `death` with `place` set (no `birthplace`/`deathplace` type; matches the tree + GedcomX). When place and date share one classification they ride one assertion; when they differ (census: stated birthplace `stated`, computed birth year `inferred`) they are two assertions of the same `fact_type`, distinguished by which of `place`/`date` is set. The MCP writer folds a stray `birthplace`/`deathplace` variant into the event type and lifts its place into `place` (research-append spec §3.7). |
| `value` | string | yes | The extracted value (human-readable) |
| `structured_value` | object or null | no | Machine-readable structured form of the value. Shape depends on `fact_type`. See below |
| `date` | string or null | no | Date of the event/fact |
| `date_certainty` | string or null | no | `exact`, `approximate`, `estimated`, `calculated`, `before`, `after`, or `between` |
| `place` | string or null | no | Place description (as recorded) |
| `standard_place` | string or null | no | Standardized place name (the `standardPlace` from `place_search`) for `place`. On assertion appends `research_append` resolves an omitted value itself — sidecar copy first, else geocoding, with a country-contradiction guard (research-append spec §3.6); null if unresolvable or `place` is null; supply `null` explicitly to opt out. |
| `information_quality` | `information_quality` | yes | Primary, Secondary, or Indeterminate — classified at the assertion level |
| `informant` | string | yes | Who provided this specific information (e.g., "census enumerator", "attending physician", "son-in-law James Brown", "unknown household member") |
| `informant_proximity` | string | yes | `self`, `witness`, `household_member`, `family_not_present`, `researcher`, `official_duty`, or `unknown` — `researcher` when the value is the researcher's own conclusion (negative evidence, structure-inferred relationships): no record informant exists. `unknown` means a record informant exists but cannot be identified. **Enforced for negative evidence:** `record_basis: "absent"` requires exactly `researcher` here (see "Negative evidence" above). **Also enforced: `unknown` requires `information_quality: "indeterminate"`** — if the informant cannot be identified, neither firsthand knowledge nor its absence has been established, so the classification stops there. Forward only: `indeterminate` at a KNOWN proximity is the ordinary census shape and stays legal. Refused by `research_append` on append, and on an update that sets `informant_proximity` or `information_quality` (the merged entry is checked, so a flip to `unknown` over a stale `secondary` is caught, while a question tie on a legacy pair is not re-checked), and reported by the document validator |
| `informant_bias_notes` | string or null | no | Notes on potential bias (e.g., "may have misreported age for military eligibility") |
| `record_basis` | `record_basis` | yes | `stated`, `inferred`, or `absent` — what the record mechanically did with this value, NOT the GPS direct/indirect/negative evidence judgment (see "What `record_basis` is not" below). **`absent` constrains two sibling fields:** it requires `record_role: "absent"` (a different field with the same value — the PERSON was not in the record) and `informant_proximity: "researcher"`. See "Negative evidence" below |
| `log_entry_id` | string or null | no | `log_` reference to the search that produced this assertion — the assertion→search half of the provenance chain (sources carry the same field). Null for assertions created outside the search workflow (e.g., from manual record analysis). |
| `extracted_for_question_ids` | string[] | yes | Question IDs this assertion bears on (may be empty; many assertions are extracted opportunistically) |
| `superseded_by` | string or null | no | Set only by `extraction_append({ reextract: true })`. **Any non-null value means the assertion is retired**: it is history, not evidence. Either the `a_` id of the assertion that replaced it, or the literal `"retracted"` when the re-extraction wrote no counterpart (an invented relationship, say). Absent or null means live |
| `superseded_reason` | string or null | no | Why the assertion was retired. Required, non-empty, when `superseded_by` is `"retracted"` |
| `disputes_assertion_id` | string | no | Tool-stamped, never the caller's: the `a_` id of the index assertion, on the **same source**, that this page reading disputes. Written only by `extraction_append`'s `attachWaitingPages` mode with `pageReadings` (research-append spec §11.9); `research_append` refuses a caller's value. A disputed index value counts as doubtful, like a `[?]` reading (research-append spec §5). The target may be retired: a dispute follows the target's `superseded_by` to its successor |

**`structured_value`** — Optional machine-readable form of `value` that enables programmatic comparison (timeline construction, conflict detection) without parsing prose. The freeform `value` stays for human readability. See Section 5.6.1 for recommended shapes by fact_type.

**Retiring an assertion (re-extraction).** An assertion is never edited and never deleted. When a record was extracted wrongly, `extraction_append` is called again for it with `reextract: true`. That writes fresh assertions under the same source and, in the same write, retires every live assertion of that record id: each points `superseded_by` at its counterpart in the new reading, matched on the person in the record (`record_persona_id`, else `record_role`) and the fact type, or is `"retracted"` with a `superseded_reason` when the new reading has none (decided, Richard, 2026-10-27). A household sibling's assertions are never touched: the retirement reaches only the id the call names. The re-extraction is refused, naming each one, while anything still rests on an old assertion: a live `person_evidence` link, a `rejected_links` row, a tree fact's `assertion_id`, a proof summary (top level or a claim), a conflict, a hypothesis, a timeline event, a question's `resolution_assertion_ids`, or a tree relationship whose sources cite the record when a relationship claim is among them. A rejection is permanent, so a record carrying one cannot be re-extracted: voiding a researcher's ruling silently is worse than a record that needs a researcher. Once retired, an assertion is skipped by every derivation (`isLiveAssertion`), left out of `research_query` unless `includeSuperseded` is set, and refused as a citation by every writer: `research_append`, `tree_edit add_relationship`, `materialize_facts`' named-party arm, and `same_person`.

### 5.6.1 `structured_value` Shapes

Recommended shapes by `fact_type`. The shape is not strictly enforced — it is guidance for consistency. Skill writers adding new fact types should document the shape here.

| `fact_type` | Shape | Example |
|-------------|-------|---------|
| `name` | `{ "given", "surname", "type"? }` — `type` is `birth`, `married`, `nickname` or `also_known_as`, written only by `extraction_append`'s documents path where the text says which; `materialize_facts` mints it as `BirthName`/`MarriedName`/`Nickname`/`AlsoKnownAs`, and any other value, or none, mints no type | `{ "given": "Grace", "surname": "Whitaker", "type": "birth" }` |
| `birth`, `death`, `burial` | `{ "year", "place" }` | `{ "year": 1845, "place": "Ireland" }` — `year` as number for comparison |
| `residence` | `{ "place" }` | `{ "place": "Schuylkill County, Pennsylvania" }` |
| `marriage` | `{ "spouse_given", "spouse_surname", "place" }` | `{ "spouse_given": "Mary", "spouse_surname": "Kelly" }` |
| `relationship` | `{ "relationship_type", "related_person_role" }` | `{ "relationship_type": "son", "related_person_role": "head_of_household" }` |
| `occupation` | `{ "occupation" }` | `{ "occupation": "coal miner" }` |
| `immigration` | `{ "year", "origin", "destination", "port" }` | `{ "year": 1848, "origin": "Ireland", "destination": "Philadelphia" }` |

**Direction, for `relationship`:** `relationship_type` is the record **subject's own** role; `related_person_role` is the **other party's**. The row above reads that way and so does every consumer: a census child enumerated under a head of household is `{ "relationship_type": "son", "related_person_role": "head_of_household" }`, and a death certificate naming the father is `"child"` on the deceased, never `"parent"`. The legal categories are `parent`, `child`, `spouse` and `sibling` — `sibling` included, which earlier guidance omitted, so a brother or sister is `sibling` and never `child`. Enforced at the write boundary by `research_append` and over the corpus by `test_relationship_type_agrees_with_its_value`; the refusal rate is recorded in `guardrail-enforcement-spec.md` §4.

**It is a per-ASSERTION role, not the persona's record role.** `record_role`
is what the persona is in the *record* — one value per persona.
`relationship_type` is what they are in *this one relationship*, and a persona
carries several. The census example above makes the two look identical because
there they coincide; a baptism separates them. A man recorded as
`record_role: "father"` carries one assertion typed `parent` (of the baptised
child) and another typed `spouse` (of the mother), both correct, and neither
equal to his record role.

Measured over `eval/**/*final-research.json`, `fact_type: relationship`, and
emitted by `measure_relationship_direction.py --axes` so it is re-derivable
rather than pasted, measured at 1d5656fe3: requiring the two to agree refuses **62 of 281**
comparable assertions, of which **60 are correct data**; and **59 of 1149**
personas carrying a relationship assertion carry more than one category. So no guard may require `relationship_type` to match
`record_role`, and two earlier attempts to build one were abandoned without the
reason being written down. That is what this paragraph exists to prevent a third
time.

**Why the enforcement compares `value`'s prose, which is a choice.**
`related_person_role` also names the other party and is present on 98.3% of
relationship assertions, so a `(record_role x related_person_role)` composition
rule is constructible. It was not chosen because that vocabulary is open — 60+
spellings in the corpus — so it needs a role table somebody maintains, and
because the field carries the persona's own role on 14 of 1844 assertions
(`tree-materialization-spec.md`, the 2026-09-07 rejection). Comparing the prose
needs no table and checks against the layer a human reads. Two further
candidates do not reach: `record_persona_id` plus the sidecar GedcomX is null
for full-text-, image- and PDF-sourced assertions (and unstaged `record_read`), and the tree
does not exist at extraction time. Revisit with a measurement of both, not with
an assumption that one is impossible.

Do not confuse this field with the closed `relationship_type` enum in `enums.schema.json`, which is the simplified-GedcomX **tree** relationship type (`ParentChild` / `Couple`) and has no `sibling` member at all — siblings are carried there by shared `ParentChild` edges.

**Authority:** `structured_value` is derived from `value`, `date`, and `place` — not the other way around. If they disagree, the human-readable fields (`value`, `date`, `place`) govern. This follows the same authority pattern as `narrative_markdown` vs. structured fields in proof summaries.

**`_inferred` suffix convention:** Use the `_inferred` suffix on `relationship_type` (e.g., `child_inferred`) when the relationship is deduced from household position rather than explicitly stated in the record — the 1790–1870 censuses, which have no relationship column (introduced in 1880). This convention is specific to `relationship_type`; other fact types handle uncertainty through the assertion's `record_basis` (`inferred`) and `informant_bias_notes` rather than through the structured value itself.

**Who may write one — not extraction (2026-08-15).** A deduced household link is a *hypothesis*, and record extraction does not form hypotheses: on a pre-1880 census it extracts each person's stated facts and their co-residence and writes **no** parent-child or spousal assertion, in any form. The suffix therefore belongs to the downstream correlation skills that weigh evidence across records. Nothing in this schema requires an `_inferred` relationship to exist for a pre-1880 record, and extraction (`extraction_append`) writes none. The distinction is worth stating explicitly because "never assert a relationship without evidence" admits two readings — omit the link, or assert it labelled `inferred` — and a prompt carrying both produced either output unpredictably across runs of the same record.

### 5.7 `person_evidence`

Array of person-evidence link objects. **This section bridges assertions (attached to records/roles) to persons (in GedcomX).** It is the identity-resolution step — evaluating whether the person in role X of record Y is the same as GedcomX person Z.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Person-evidence ID (`pe_` prefix) |
| `assertion_id` | string | yes | `a_` reference to the assertion being linked |
| `person_id` | string | yes | GedcomX person ID in `tree.gedcomx.json` |
| `confidence` | `person_evidence_confidence` | yes | How certain we are that this record's role IS the tree person (identity certainty). This is NOT a measure of the source's informant quality (`information_quality`/`informant_proximity`); those fields classify source reliability and belong on the assertion. A single primary-informant source with no corroborating record is `probable` on this scale, not `confident`. |
| `rationale` | string | yes | Why this assertion's record_role is believed to be this person |
| `core_identifier_conflict` | string or null | no | The core identifier this link contradicts, stated by person-evidence at the moment it writes the link (e.g. "record gives birthplace Germany; tree attests Ireland across three censuses"). Null or absent means none was found. A non-empty value caps `confidence` at `speculative` — enforced by `research_append`, not by prose |
| `move_bridge` | string or null | no | What explains a move outside the person's attested residence cluster: the sentence quoted from the destination's `{Jurisdiction}_Emigration_and_Immigration` page that names arrivals from the person's prior country, or the record id that documents the move. Null or absent means nothing bridges it. When the linked record's residence lies in a different country from every Residence fact the tree attests for the person, a `confident` link without it is refused by `research_append`; `probable` is unaffected |
| `match_score` | number or null | no | Match score (0.0-1.0) from the `same_person` tool for this `(assertion_id, person_id)` pairing. `research_append` REFUSES an append that leaves this null where a record persona is reachable, so null is no longer a free default: it is correct where nothing can be scored (an image-, external-site- or PDF-sourced assertion, a full-text hit, a search that retained no sidecar) and it is REQUIRED where the tree person was minted out of the very record being cited, since scoring a persona against a person created from it only confirms itself |
| `created` | string | yes | ISO 8601 date |
| `superseded_by` | string or null | no | `pe_` ID if this linking was revised, or the `rj_` ID of the rejection that retired it (Section 5.14). An `rj_` value must name an existing `rejected_links` entry |

**Cardinality:** One assertion can have multiple person_evidence entries linking it to different persons. This is the expected pattern for assertions that imply relationships — e.g., a_004 ("Listed in household of Thomas Flynn, position consistent with child") is evidence for both I1 (Patrick, the child) and I2 (Thomas, the head). Create one `pe_` entry per person the assertion bears on **when the assertion names two people** — a relationship, a marriage, a couple event, or a fact about someone else filed on this persona. A fact about one person (name, sex, birth, death, residence, occupation) gets ONE entry, to the person whose record entry it is; linking it to a relative as well asserts something false about that relative.

**A row can be tool-derived.** A link says the person in role X of record Y *is* tree person Z, so it claims that whole record entry, not the one fact it names. `research_append` therefore writes the entry's other one-party rows itself when a one-party fact is linked, each carrying the trigger's confidence, no `match_score`, and a rationale naming the link it came from. A two-party fact never triggers that and is never produced by it, because its link does not say which of its two parties it is about; negative evidence (`record_basis: "absent"`) is not part of an entry; and an entry belongs to one tree person, so a one-party link is refused when another person already holds the entry through a one-party link of their own. Because the rule runs at write time, a project written before it stays partly linked. Contract: `research-append-tool-spec.md` §5.13.

Writers: the `person-evidence` skill writes links, `research_append` derives the rows above, and `extraction_append` in `personId` mode writes unscored attachment links (`speculative`, no score, a fixed rationale) when a FamilySearch attachment is taken as given.

When a link is revised (e.g., the assertion is re-linked to a different person), the old entry gets `superseded_by` set to the new entry's ID. The old entry is never deleted; the only removal of a link is `research_append`'s unanchored-person sweep, with the minted person it names (`research-append-tool-spec.md` §5.11).

**Circular-corroboration invariant.** A tree fact that was added because of a record cannot confirm that record. A link to a starting-tree person at `probable` or `confident` is refused when the only thing the starting tree offers to corroborate it is the record's own: every source on the person's tree relationship to each parent or spouse the record names is that record or a copy of it (`research-append-tool-spec.md` §5, circular corroboration). Where the record names no such relative the baseline holds, the same test runs on the person's own sources and refuses `confident` only, because a single primary-informant source with no corroborating record is `probable`. A source that is the FamilySearch tree itself counts as no source, and a relationship or person with no source is provenance unknown and stays allowed. A copy is another extracted record sharing a research source or source description, or, on a record carrying no other kind of fact, a party's birth, christening or baptism with the same full date, place and given name. A refusal clears when the relationship gains a source that is another record, or when one record outside the entry is linked at `probable` or `confident` to both the person and the relative. Not covered: proof claims (`proof_summaries`), two indexes of one entry the agent never extracted or dated to the year only, and a two-party assertion.

### 5.8 `conflicts`

Array of conflict objects. Conflicts are both fact-level (three different birthplaces) and identity-level (is this census record our subject?).

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Conflict ID (`c_` prefix) |
| `conflict_type` | `conflict_type` | yes | `fact` or `identity` |
| `description` | string | yes | Human-readable description of the conflict |
| `disputed_attribute` | string or null | conditional | Required when `conflict_type` is `fact`. The specific attribute in dispute (e.g., `birthplace`, `birth_year`, `death_date`, `surname_spelling`). This is finer-grained than the assertion-level `fact_type` — a `birth` fact can have sub-conflicts on year vs. place, so the conflict names the specific attribute. |
| `identity_question` | string or null | conditional | Required when `conflict_type` is `identity`. The identity question (e.g., "Is the Patrick Flynn in Thomas Flynn's 1850 household our subject?") |
| `competing_assertion_ids` | string[] | yes | `a_` references. At least 2 for `fact` conflicts (two assertions disagree). At least 1 for `identity` conflicts (a single assertion whose person linkage is uncertain). |
| `independence_analysis` | string or null | no | Analysis of whether the competing sources are independent |
| `weighing_analysis` | string or null | no | Application of the preponderance hierarchy |
| `weighed_log_entry_ids` | string[] | no | `log_` references, present only on an `unresolved` conflict whose last analysis found nothing left to search. conflict-resolution declares that by sending the field on the analysis write (any value); `research_append` replaces the value with the coverage set the ladder reads (`conflictCoverageLogIds`: every log entry of every question the conflict blocks, closing uploads matched to their hand-offs by URL included). It is refused on a write with no non-blank `independence_analysis` and when no question the conflict blocks has a log entry, and cleared by an analysis write (one carrying `independence_analysis`) that does not send it and by a write that settles the conflict. Mirrors `search_stop.log_entry_ids`. Absent on conflicts analysed before the field existed |
| `preferred_assertion_id` | string or null | no | `a_` reference to the favored assertion. Required, and one of `competing_assertion_ids`, when `resolution_kind` is `competitor` |
| `resolution_rationale` | string or null | no | Why the conflict was settled as it was. When `resolution_kind` is `synthesis` it cites at least two distinct `src_`/`a_` ids — the records the value is built from |
| `resolution_kind` | `resolution_kind` or null | no | How a `resolved` conflict was settled: `competitor` (one competing assertion wins, named in `preferred_assertion_id`), `tree` (the tree's existing conclusion stands against the competing records), or `synthesis` (no single assertion wins; the value is built from several). Required on a resolve by `research_append` (research-append-tool-spec.md §5); absent on conflicts resolved before it existed |
| `resolved_value` | string or null | no | The value a `synthesis` resolution settles on, which no competing assertion states (e.g. "about 1844"). Required when `resolution_kind` is `synthesis` |
| `status` | `conflict_status` | yes | Current status |
| `blocks_question_ids` | string[] | yes | Question IDs blocked by this unresolved conflict (may be empty) |

`independence_analysis` and `weighing_analysis` are kept as separate fields because source independence is a distinct analytical step from evidence weighing per the GPS.

`weighed_log_entry_ids` exists because nothing in the documents tells *new evidence to weigh* from *evidence already weighed*: conflict-resolution fills both analysis fields on every pass, and conflicts carry no timestamp. Without it a question whose conflict cannot be settled loops — the same evidence is re-weighed and the run never reaches a conclusion. The set it records is the same coverage set `search_stop.log_entry_ids` uses: the entries on the question's plans' items, plus the closing entries that answer a hand-off.

`resolution_kind` exists because a resolved conflict's winner is not always one of the competing assertions. A genealogist's reading of the eleven committed conflicts resolved without a winner found two where the tree's pre-existing value stood, five where the winning value was built from several records, three where a competitor did win but was not named, and one that was not resolved at all. Before the field, the schema could record only the first shape, so a resolve naming no winner said nothing about which of the others it was. Both new fields are optional in the schema and nullable, so a conflict resolved before they existed stays valid; the writer tool requires the kind on each new resolve.

**Uncertain-preference invariant.** `preferred_assertion_id` may not name an assertion whose `value` contains `[?]` (the structural doubt marker) unless a corroborating assertion exists. Corroboration requires all four conditions: (1) the corroborator's own `value` carries no `[?]`; (2) it is on a different record, compared as `record_id ?? source_id`; (3) it has the same `fact_type` and its `value` equals the preferred value once `[?]` is removed, whitespace is collapsed and case is folded; (4) it is tied to the same person — it is in the conflict's `competing_assertion_ids`, or a live `person_evidence` row (no `superseded_by`) links it to a `person_id` that a live row also links the preferred assertion to. A null `preferred_assertion_id` (deferral) is always legal.

### 5.9 `hypotheses`

Array of hypothesis objects.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Hypothesis ID (`h_` prefix) |
| `claim` | string | yes | The hypothesis being tested |
| `status` | `hypothesis_status` | yes | Current status |
| `supporting_assertion_ids` | string[] | yes | `a_` references (may be empty) |
| `contradicting_assertion_ids` | string[] | yes | `a_` references (may be empty) |
| `ruled_out` | boolean | yes | Whether this hypothesis has been eliminated |
| `ruled_out_reason` | string or null | conditional | Required when `ruled_out` is true |
| `notes` | string or null | no | Additional context |
| `related_question_ids` | string[] | yes | Question IDs this hypothesis relates to (may be empty) |

FAN findings are regular assertions about the subject's associates. There is no separate `fan_evidence_ids` field — hypothesis support links to FAN assertions via `supporting_assertion_ids`.

**Status transitions:** A hypothesis moves to `supported` when every `conflicts[]` entry whose `competing_assertion_ids` overlap its `supporting_assertion_ids` or `contradicting_assertion_ids` is `resolved` or `moot`, and either at least one supporting assertion carries `record_basis: "stated"` or at least two carry `record_basis: "inferred"` and cite at least two distinct `source_id` values. It moves to `ruled_out` when evidence affirmatively refutes the claim, exhaustive elimination logic excludes the candidate, or a chronological impossibility makes the hypothesis untenable. A hypothesis at `active` has supporting or contradicting evidence accumulating but has not yet crossed either threshold. **The two mechanical halves of the `supported` transition — (a) no overlapping conflict left unresolved, (b) the one-stated-or-two-inferred-sources floor — are refused at the `research_append` write boundary** (`hypothesisSupportedInvariants`; lead ruling 2026-09-07), in the forward direction only: a hypothesis set to `supported` that fails either half is rejected, one left `active` that clears the floor is never touched. Both halves read the pre-call snapshot, so settling the conflict in the same call does not clear the gate. The third condition — evidence consistency, no logical or geographic impossibility — is a judgment call and is **not** enforced there. **The floor is a mechanical proxy, and since 2026-09-18 its wording says so.** The GPS rule it descends from is about *evidence*: a claim resting only on indirect evidence needs corroboration from independent sources. What the floor actually tests is `record_basis`, which is question-independent — so a single `stated` assertion can clear it while being, for the question at hand, indirect evidence (a stated age clearing a floor about a birth year). That gap predates the rename and is unchanged by it; what changed is that the rule can no longer borrow the GPS's authority by reusing its word. Narrowing the floor to be question-relative was considered and not taken: extraction has no question in hand. See `guardrail-enforcement-spec.md` §5.

**Why the indirect route exists.** Until 2026-08-31 `supported` required direct
evidence, so a proof argument resting entirely on correlated indirect
evidence — the standard form for a relationship no record states — could
never be promoted; observed live in the `stribling-father-1821` debug run,
where the agent assembled a guardianship bond, the mother's remarriage, a
prior marriage and four equal co-heir shares, reasoned about them correctly,
and held the hypothesis at `active`. Merely
documenting `proof-conclusion`'s assertions-only route was rejected as
insufficient; relaxing the gate to "a correlated set that survived
conflict-resolution" was rejected as unassertable. The rule above reads only
schema-required fields, which is what makes it checkable. An indirect
argument resting on one rich source still fails the two-source floor and
concludes through the assertions route rather than by promotion.

### 5.10 `timelines`

Array of timeline objects. Timelines are keyed by a unique ID with a human-readable label, **not by person ID**. This supports building candidate timelines to test whether records cohere into one life.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Timeline ID (`t_` prefix) |
| `label` | string | yes | Human-readable label (e.g., "John Smith assuming Augusta = Rockingham", "Thomas Smith candidate father") |
| `hypothesis_id` | string or null | no | `h_` reference if this timeline tests a specific hypothesis |
| `person_ids` | string[] | yes | GedcomX person IDs this timeline aggregates (may be multiple for merge-testing) |
| `generated` | string | yes | ISO 8601 datetime when this timeline was last generated |
| `events` | object[] | yes | Timeline events (see below) |
| `gaps` | object[] | yes | Identified gaps (may be empty, see below) |

**Timeline events:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `date` | string | yes | Date of the event |
| `date_certainty` | string | yes | `exact`, `approximate`, `estimated`, or `calculated` |
| `event_type` | string | yes | `birth`, `baptism`, `marriage`, `death`, `burial`, `residence`, `census`, `military`, `immigration`, `emigration`, `land_transaction`, `probate`, `other` |
| `place` | string or null | no | Place description |
| `standard_place` | string or null | no | Standardized place name for `place`: one of FamilySearch's standard places (a `place_search` result), kept from a caller only on the terms research-append spec §5.10 gives, else the engine's answer. Null if unresolvable or `place` is null. |
| `description` | string | yes | Human-readable event description |
| `assertion_ids` | string[] | yes | `a_` references backing this event |
| `distance_from_previous_km` | number or null | no | Great-circle distance in km from the previous event's place, between the two `standard_place` names (`place_distance`, or the same haversine computation inside `timeline_build`). Null for the first event, or when either event lacks a resolved `standard_place`. |
| `conflict_ids` | string[] or null | no | `c_` references to the conflicts this event relates to: an open conflict it is part of, or a resolved one whose preferred assertion it carries. Provides bidirectional traceability between timeline events and conflict entries. |
| `conflict_note` | string or null | no | Brief note about how this event relates to the conflicts (e.g., "contradicts birth year in c_002"). |

**Timeline gaps:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `start` | string | yes | Date the gap opens, copied verbatim from the bounding event or expected record. Free-form (matches `timeline_event.date`), not restricted to ISO `YYYY-MM-DD` — a bare year like `"1850"` is valid when the boundary is only known to the year (e.g. a missing census). Downstream consumers (`person-warnings`) standardize it. |
| `end` | string | yes | Date the gap closes, same format rules as `start`. |
| `expected_events` | string[] | yes | Event types expected in this gap |
| `severity` | string | yes | `high`, `medium`, or `low` |
| `notes` | string or null | no | Explanation of why this gap matters to the research question or what it might reveal (e.g., "Missing marriage record could reveal parents' names"). |

Timelines have **no** `impossibilities` field. Detecting a single
person's logical impossibilities — an event after death, an impossible
age — is the check-warnings agent's job, done deterministically via
`person_warnings`; the timeline skill surfaces such a contradiction in
its chat reply and recommends a data-integrity check rather than
persisting it. (Geographic/travel infeasibility, which depends on
arranging events across sources, is the timeline skill's own coherence
signal and is likewise reported in the reply, not persisted.)

### 5.11 `proof_summaries`

Array of proof summary objects. Each proof summary is a self-contained GPS conclusion for a specific research question.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Proof summary ID (`ps_` prefix) |
| `question_id` | string | yes | `q_` reference to the question being concluded |
| `tier` | `proof_tier` | yes | Confidence tier |
| `vehicle` | `proof_vehicle` | yes | Proof vehicle |
| `supporting_assertion_ids` | string[] | yes | `a_` references forming the body of evidence |
| `resolved_conflict_ids` | string[] | yes | `c_` references to the conflicts this conclusion **accounts for** (may be empty) — it does not settle them; per `ownership.json` only `conflict-resolution` writes `conflicts[]`. Each ID must reference an existing `conflicts[]` entry whose `status` is `resolved` or `moot` — enforced by `validator.ts`. Same pair as the hypothesis transition in § Status transitions above, but stricter in effect: an `unresolved` conflict cannot be cited here at all. `proof-conclusion` is the only skill permitted to write this field. **Re-opening a cited conflict is order-dependent, on the hook plane.** Two separate calls must remove the citation first and re-open the conflict second: re-opening while the citation stands is refused by `validator.ts`, and `conflict-resolution` cannot remove the citation itself because `ownership.json` bars it from writing `proof_summaries`. A SINGLE call carrying both edits validates — `research_append` checks the end state — so what forbids the combined form is the plugin's `PreToolUse` hook, which routes `research_append` by caller and denies a batch op-by-op. That hook ships in the plugin zip (`package-plugin.mjs`'s `INCLUDE`) and **not** in the desktop `.mcpb`, so on a `.mcpb` install the combined call is the one-step route |
| `exhaustive_search_summary` | string | yes | Brief summary of search scope, referencing log entries |
| `shortfall` | `proof_shortfall` | yes | Why this conclusion is not at a higher tier — **remediability, orthogonal to the confidence `tier` carries**, and it never changes the tier. `none` only on a **conclusive** tier — `proved` or `disproved`, both final answers with nothing holding them back (`not_proved` is a non-answer, not a negative answer, so it always carries one of the other three); `conflict` when an unresolved `conflicts[]` entry names this summary's `question_id` in its `blocks_question_ids`; `ceiling` when the reachable record is exhausted so no further search would raise the tier (reachable = retrievable by an MCP tool or constructible as a subscription-site handoff — never the offline world); `gap` when a reachable source remains unsearched. `ceiling` and `gap` are not interchangeable: `ceiling` asserts the search is finished, so anything `exhaustive_search_summary` still names as outstanding makes it `gap`. **Not a writer-tool precondition:** tying `shortfall: "conflict"` to a matching open conflict is a cross-object join, which the write boundary cannot do — it is a rubric dimension |
| `narrative_markdown` | string | yes | Self-contained GPS conclusion narrative |
| `updated` | `iso_datetime` | no | Tool-owned: `research_append` stamps it on every append of the entry and on every update that sets `narrative_markdown` or `exhaustive_search_summary`, overwriting any value the caller passed. An update setting neither keeps the existing stamp. `research_append` compares it against `log[].performed` to decide whether a summary is stale: when the question's log has an entry performed after it, an update must rewrite `narrative_markdown` and `exhaustive_search_summary` together. Absent on summaries written before the field existed, and such a summary is never treated as stale |
| `claims` | `proof_claim[]` | no | Optional per-claim tier breakdown — see below |

**Timing:** Proof summaries may be written for questions at any status. A summary for an `in_progress` question represents a preliminary conclusion; its tier should reflect the incomplete state of research (typically `probable` or `possible`, not `proved`). Writing preliminary conclusions is encouraged — it forces the skill to articulate the current state of evidence and identify what's missing.

The `narrative_markdown` is the authoritative GPS conclusion — the written proof per GPS Step 5. The structured fields (`tier`, `vehicle`, `supporting_assertion_ids`, `resolved_conflict_ids`) are metadata about it, not replacements for it. If the narrative and the structured fields disagree, the narrative governs; the skill should update the structured fields to match. The narrative must be readable as a standalone document without reference to the rest of the JSON. It includes inline citations, the evidence summary, conflict resolution rationale, and the confidence tier declaration. It cannot include images (it lives inside a JSON string field); image references should be described by citation.

**`claims` — per-claim tier breakdown.** A question like "who were the
parents of X" can resolve into two claims (paternity, maternity) whose evidence
strength differs — the scalar `tier` can only speak for one of them. `claims`
is optional and additive: `tier` keeps its current meaning (the conclusion as a
whole) and stays required; a proof summary with no `claims` behaves exactly as
it always has. When present, each entry is a `proof_claim`:

| Field | Type | Required | Description |
|-------|------|----------|--------------|
| `claim` | string | yes | Free-text label (e.g. `"paternity"`, `"maternity"`). Must be unique within one proof_summary's `claims[]` — the eval validator looks a claim up by this label and the viewer keys its rendered list by it, so a duplicate silently shadows the earlier entry in both. The validator rejects a repeat |
| `proof_tier` | `proof_tier` | yes | This claim's own confidence tier — same enum and rules as the scalar `tier`, applied to only the evidence bearing on this claim |
| `supporting_assertion_ids` | string[] | yes | `a_` references grounding this claim specifically |
| `shortfall` | `proof_shortfall` | no | Why this claim is not at a higher tier, from the scalar's enum. The write boundary checks only the enum, not its agreement with the claim's tier |
| `polarity` | `claim_polarity` | no | `affirmed` (the default when absent) or `denied`: a grounded "probably not", at `probable` or `possible` only. A `disproved` claim carries no polarity |
| `relationship` | `proof_claim_relationship` | one of five | A tree edge: `{ type: "ParentChild", parent, child, subtype? }` or `{ type: "Couple", person1, person2 }` |
| `fact` | `proof_claim_fact` | one of five | `{ subject, fact_type, date?, place?, value? }`; `subject` is a tree person id, or a `{ person1, person2 }` pair for a couple event. A range is one `date` value |
| `identity` | `proof_claim_identity` | one of five | A record party is a tree person, `{ record_id, party, person }` (`party` is the record_persona_id, else the record_role), or two tree persons are one, `{ person, same_as }` |
| `name` | `proof_claim_name` | one of five | `{ person, given?, surname? }` |
| `finding` | `proof_claim_finding` | one of five | A conclusion that is no tree object: `{ finding_type, statement, log_entry_ids? }`, each log id an entry that exists |

A claim names **exactly one** of `relationship`, `fact`, `identity`, `name` and
`finding`; the validator refuses none or two. Every person a claim names is
checked against `tree.gedcomx.json persons[].id` by the walker
(`person-id-refs.ts`) that drives `merge_tree_persons`'s remap, so a dangling id
is caught and a merged-away id is repointed to its survivor. A `same_as` claim
on the merged pair therefore names the survivor twice; that is the record of the
identity decision the merge rested on, and the validator accepts it. Each cited
assertion must exist. `project_context.claimKinds` lists the kinds the running
engine accepts.

**The scalar `tier` may not exceed the strongest claim**, when it stands at
`possible` or better (see §7 for why). **The tree-encoding gate reads per claim**: an owed `encode`
item is an affirmed claim at `probable` or better that no tree object carries, so a
claim at `possible` stays off the tree even though the scalar, backed by a stronger
claim, may already read `probable`. A legacy summary with no claims raises only the
advisory `claims` item. Splitting a question into
separate paternity/maternity questions remains available, but only when the
two parents need genuinely different research plans (different jurisdictions,
different record sets) — not merely different evidence strength, which
`claims` now covers without forcing a split.

**Display labels — what the researcher reads.** Stored values never change; the viewer
maps them to these labels (`statusLabelMap` in `packages/viewer-ui/src/components/shared/StatusBadge.tsx`,
keyed on the value). A value with no row renders with underscores as spaces. No
viewer label, badge or heading says "proof", "proved", "GPS" or "exhaustive" (lead
ruling 2026-09-14). Agent-written text the viewer shows verbatim
(`narrative_markdown`, `exhaustive_search_summary`, question text) and the chat
are outside this table. **A proof summary is a *finding* below `proved`,
`disproved` included, and a *conclusion* at `proved`**. "Conclusion" is reserved
to the top tier, and the section is titled Findings.

| stored value | shown |
|---|---|
| `proved` / `probable` / `possible` / `not_proved` / `disproved` | well established / likely / tentative / not established / ruled out |
| `probable` as a `person_evidence_confidence` | likely (the map is keyed on the value) |
| `original` / `derivative` / `authored` (`source_classification`) | Record image / Index or transcript / Compiled work |
| `exhaustive_declared` (question status), and a stop-gate `search_stop.stopped_because` | all reachable searched |
| `ceiling` / `gap` / `conflict` (`shortfall`) | limit of online records / evidence missing / conflicting evidence |
| `none` (`shortfall`) | no badge |
| `proof_summaries` (section) | Findings |

### 5.12 `evaluations`

Array of evaluation pointer records — a lightweight index of mentor reviews performed in the project. The full verdict content lives in `evaluations/<file>.json` on the filesystem; the entry here is a pointer, not a duplicate. Written exclusively by the `gps-mentor` plugin agent (see `docs/specs/gps-mentor-agent-spec.md`); never edited by any other skill.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Evaluation ID (`ev_` prefix). Immutable once created |
| `focus` | `evaluation_focus` | yes | Which rubric was applied: `pre-exhaustiveness`, `conclusion-readiness`, `proof-critique`, or `on-demand` |
| `target_id` | string | yes | The `q_` ID, `ps_` ID, or literal `"project"` evaluated |
| `target_type` | `evaluation_target_type` | yes | Resolved type of `target_id`: `question`, `proof_summary`, or `project` |
| `verdict` | `evaluation_verdict` | yes | Result of the evaluation: `looks_solid`, `consider_addressing`, `address_first`, or `refused` |
| `file_path` | string | yes | Path to the JSON verdict file, relative to the project folder (e.g. `evaluations/pre-exhaustiveness-q_001-2026-06-02T14-30-00.json`); the body is read back with `sidecar_read({ projectPath, ref })`, `ref` being this string as stored |
| `timestamp` | string | yes | UTC ISO 8601 timestamp of when the evaluation was written |
| `superseded_by` | string or null | yes | `ev_` ID of a later evaluation for the same `focus` + `target_id` combination, or null when this entry is the latest |

**Append-only ownership.** The `gps-mentor` agent is the sole writer of this array. Entries are never deleted. When a re-evaluation runs for the same `focus` + `target_id`, the prior entry's `superseded_by` field is updated to point at the new entry's `id`, and the new entry is appended with `superseded_by: null`. This preserves the full audit trail without overwriting history. No other skill should mutate `evaluations`, and `gps-mentor` itself never modifies any other section of `research.json`.

**Filename convention.** The agent writes verdict files to `evaluations/<focus>-<target_id>-<short_iso>.json` where `<short_iso>` is the UTC timestamp in `YYYY-MM-DDTHH-MM-SS` format (colons replaced with hyphens for filesystem safety).

### 5.13 `localities`

Array of place/locale research records — the durable knowledge base for "how to find
records in a place." Written exclusively by the `locality-guide` agent (which reads
the FamilySearch Research Wiki place pages plus `place_search_all` /
`collections_search`), and read by `research-plan` (to stage searches) and the
Research Viewer. `search-records` does **not** read this section — `research-plan`
pre-translates the one relevant fact into the plan item's `rationale` (see §4).

**Optional section** (not in `required`): absent on projects that predate it; new
projects seed `localities: []`. One entry per place-jurisdiction the project
researches; it accumulates across the project's questions (reused, not per-question).

`for_place` is checked at write time: `research_append` refuses an entry whose
first place FamilySearch's place standard does not have (`research-append-tool-spec.md` §5.8).
`guide_markdown` is built by `research_append` from the sections a caller sends one
per call; a write that sets the field itself to anything but `null` is refused
(`research-append-tool-spec.md` §5.14).

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | `loc_` prefix |
| `place` | string | yes | Standardized jurisdiction the guide covers (usually country or US-state / Canadian-province — the wiki corpus granularity) |
| `for_place` | string or null | no | The specific place of interest that prompted it, when narrower than `place` |
| `time_period` | string or null | no | Era the guide was scoped to |
| `jurisdictions` | array | no | Border/name succession from `place_search_all`: `{ name, date_range? }` |
| `collections` | array | no | Record sets covering the place: the ones locality-guide copied from `collections_search`, then every other FamilySearch collection for the place, added by `research_append` on the append (research-append-tool-spec, "The whole list"): `{ id, title, date_range?, person_count?, record_count?, availability? }`. `person_count` is `collections_search`'s `personCount`; `record_count` is the collection's indexed record count, which `collections_search` does not return (integer or null for both). `research_append` stamps them from FamilySearch's collection catalog, and sets them null when the id is not in the catalog or the catalog could not be read (research-append-tool-spec §5.12); `availability` (the `collection_availability` enum, or null when the counts are null) is `browse-only` when the collection has no indexed person or fewer than one per thousand page images, else `name-searchable`; research-plan decides a name search vs an image browse on it |
| `quirks` | string[] | no | Short, actionable gotchas (e.g. "indexed only at county level") |
| `guide_markdown` | string or null | no | The distilled research guide (from the wiki place pages) — what the viewer renders |
| `pages_read` | array | yes | Provenance: which wiki sections were fetched — `{ section, url?, found, outcome? }`, `section` ∈ `home` / `getting_started` / `online_records` / `research_tips` (the `locality_page_section` enum). `outcome: "unreachable"` (the `locality_page_outcome` enum) marks a `found: false` caused by a wiki outage rather than a missing page. Makes read-coverage checkable |
| `registration_start` | array | no | When civil registration began, from the `{Jurisdiction}_Vital_Records` page: `{ event, level, year, source_url, note? }`, one per event and level (the `registration_event` / `registration_level` enums). `note` is the level as the agent wrote it, kept when it said more than the level (`national (GRO)`). Saved so research-exhaustiveness need not re-read that page |
| `volume_summary` | object | no | `volume_search`'s `summary` for the place and period, copied: `{ start_year?, end_year?, total_volumes, complete, by_record_type: [{ group, volumes, browse_only, fulltext_only }], untyped: { volumes, browse_only, fulltext_only } }`. Counts, never a volume list. A volume counts in every record-type group it reaches, so buckets can sum past `total_volumes`; of the unindexed volumes, `fulltext_only` are full-text searchable and `browse_only` are not, and both are null when the full-text check failed. `complete: false` means the tool hit its cap |
| `record_types` | array | no | One row or more per `locality_record_type` value: `{ type, years?, level?, held_at?, access, collection_ids?, summary, source_url? }` — `years` a string such as `"1867-1930"`, `level` the `registration_level` enum (`research_append` reads a free-text level into it, the narrowest it names, and appends the text to `summary`), `access` the `locality_access` enum, `summary` one non-empty line. An update's rows replace the stored rows of their types and keep the rest (research-append-tool-spec §5.14) |
| `repositories` | array | no | Archives and libraries holding the place's records: `{ name, holds?, access?, url? }` |
| `losses` | array | no | Record sets destroyed or missing: `{ record_set, years?, source_url }`; `source_url` is required, so a loss is never written without the page that states it |
| `catalog` | array | no | Written by `research_append` from the staged `locality_survey` answer (`surveyRef`), never by hand: one row per FamilySearch Catalog hit, `{ id, title, place, repository_calls, film_count }`. `id` is the hit's id or null; `place` the level searched (the parent when the survey climbed); `film_count` the hit's reel count, null when its detail was not read |
| `source` | string | yes | Always `"locality-guide"` |
| `created` | string | yes | Tool-stamped ISO 8601 date |
| `updated` | string | no | Tool-stamped ISO 8601 date; absent until the entry is first refreshed |

**Applied facts live in `plan_item.rationale`.** `localities` is the knowledge base;
the per-search decision (e.g. "search Oppland, not Ringebu — see `loc_001`") is
written as free text in the plan item that uses it. The section shipped with
`locality-guide` persisting into it, `research-plan` invoking and reading it, and
a viewer Localities tab; `search-records` deliberately stays general (see the
consumer table above).

### 5.14 `rejected_links`

Array of person-links the researcher ruled out. Written exclusively by the
`person-evidence` skill.

**Nothing reads it in order to obey it.** Whether a pair was rejected is decidable
from `research.json` alone, so per ADR-0011 the rule lives in `research_append`,
which refuses to re-link the exact pair — a precondition binds everywhere, where a
line in a skill body is a rule the model may not follow. The refusal names the
researcher's own reason when they gave one, since a refusal they cannot trace back
to their decision reads as a broken tool. It refuses that pair and no more:
rejecting "this record is not Mary" says nothing about her sister, nor about a
different record for Mary.

The section is exposed through `research_query` so an agent can **explain** a
refusal, not so it can enforce one. The person-evidence agent body names it only to
write a rejection; no body reads it to decide whether to link.

**Its own section rather than a fourth `person_evidence.confidence` value.** That
field says how sure we are a link **is** a match; a rejection is the opposite
claim, not a weaker version of it. Folding the two would make "we checked and it
is not him" indistinguishable from "we have not checked."

**Kept, never deleted.** A rejection that disappears buys nothing: the next pass
re-opens the same pair and spends the search again. Deleting is also how a
disagreement gets erased rather than answered. The one exception is
`research_append`'s unanchored-person sweep, which removes a rejection along with
the minted person it names (`research-append-tool-spec.md` §5.11).

**Only the researcher creates a rejection** (lead, 2026-10-20). A rejection is the
researcher's statement that a record is not this person. The person-evidence agent
writes one only when the researcher clearly says the pair is not a match; when they
are unsure, it neither links nor rejects. In an autonomous or wrap-up turn a weak
match is simply left unlinked. The engine cannot see who spoke, so each row
carries the researcher's exact words in `researcher_words`: a hedge read as a no,
or a rejection written in a turn the researcher never spoke in, is then visible in
the viewer and in feedback triage. That makes a slip visible, not impossible.

`researcher_words` is its own field, not `reason` made required and verbatim:
`reason` is optional on purpose (below) and mutable, so it cannot hold a record.
`research_append` requires `researcher_words` on every append; the JSON Schema
leaves it optional, because a whole-document validation would otherwise fail every
write to a project that already holds a row written before the field existed.

**The researcher speaks to the `research` orchestrator, not to person-evidence**
(Richard, 2026-10-27). The hedge-to-no misread happens in the relay, so when
`research` delegates a "not him" it passes the researcher's message verbatim, and
person-evidence copies those words into `researcher_words` rather than the
delegation's paraphrase of them.

**A rejection undoes the link.** When `research_append` appends a rejection for a
pair with a live `person_evidence` link, the same write sets that link's
`superseded_by` to the rejection's `rj_` id and removes the tree facts on that
person carrying the link's `assertion_id`. A fact whose `sources[]` also cites a
ref other than the assertion's own source description holds another record's
evidence; it is kept and named in the response. Names and relationships carry no
`assertion_id`, so they are never removed, and the response says the person may
still carry them. The write is all-or-nothing with the rest of the call. The full
contract is in `research-append-tool-spec.md`.

**A merge cannot bring a rejected pair back.** `merge_tree_persons` refuses a
merge that would leave a live link on a rejected pair, whether it moves the link
or the rejection onto the survivor, and no justification overrides it
(`merge-gedcomx-spec.md`, step 5a).

**Immutable except `reason`.** An update that re-pointed a rejection could move it
onto a linked pair without retiring that link, and one that rewrote
`researcher_words` would erase the record of what was said. There is no way to
retract a rejection: a researcher who changes their mind starts a new project.

**Optional section** (not in `required`): absent on projects that predate it.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | `rj_` prefix, `^rj_[0-9]+$` |
| `assertion_id` | string | yes | `^a_[0-9]+$` — the assertion proposing the link |
| `person_id` | string | yes | The tree person the assertion was proposed against |
| `reason` | string or null | no | Why it was rejected. Optional on purpose: **a rejection is never a demand for the right answer.** Requiring a reason would push a researcher who simply knows it is wrong into inventing a justification, and a fabricated reason is worse than none |
| `researcher_words` | string | no in the schema; required by `research_append` on append | The researcher's own message saying the pair is not a match, verbatim — never a paraphrase. Non-empty |
| `created` | string | yes | Tool-stamped ISO 8601 date |

### 5.15 `namesakes`

Array of namesake rows. A row records a different person who shares a tree
person's name, place and time, keyed by the `person_id` of the tree person the
namesake is **not**, so that a `probable` or `confident` `person_evidence` link
to that person needs something in its record that ties the record to them.
A **pool row** records instead a pool of people of the name, one of whom may be
the subject, who cannot all be one person and of whom none is yet tied to the
subject or ruled out. Its `record_ids` is empty, since listing a candidate who
may be the subject would mark that record as not theirs, and its `notes` start
`pool:` and name each candidate's record. The cap reads only that a row exists and
its `birth_year`, and a pool row lists no record to stamp a year from, so it caps
the person's untied links the same way.
**Optional section** (not in `required`): absent until a namesake is recorded.
The `search-records` agent records a row when a search turns up such a person and
it concludes he is not the subject, or a pool row, in its own `research_append`
call after the search is logged; the `search-images` and `search-full-text`
agents record a row for a same-named person a page or a transcript hit rules
out. The plugin hook routes the whole section to `search-records` and lets those
two write it too. No
committed document carries the section yet (0 of 560 tracked research documents,
measured by `packages/engine/mcp-server/dev/measure-namesake-cap.ts` §0).

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | `ns_` prefix |
| `person_id` | string | yes | GedcomX person ID of the tree person whose links the row caps: the person the namesake is **not**, or, on a pool row, the person one of the pool may be. An update cannot change it (see below) |
| `name` | string | yes | The namesake's name. Non-empty |
| `place` | string | yes | Where the namesake is recorded. Non-empty |
| `time_period` | string or null | no | When, as free text (e.g. "born about 1873") |
| `record_ids` | string[] | yes | The ids of the namesake's own records: a record id in the form assertions carry in `record_id`, a page's image id exactly as `image_transcribe` was given it (or its `ark`), or a full-text hit's `id`. Empty on a pool row |
| `log_entry_ids` | string[] | no | `log_` references to the searches that found the namesake; each must name an existing log entry |
| `record_persona_ids` | object | no | Tool-stamped, never the caller's: each listed record found in a sidecar of the row's `log_entry_ids`, mapped to the persona that search or read result names: its `primaryId`, or, where it has none, the person of its record whose ark is the listed id, a household member of a hit or read included, and only a persona one of whose names shares a given word with the row's `name`. A record found in none, or whose persona fails that check, has no key |
| `birth_year` | integer | no | Tool-stamped, never the caller's: the earliest birth, christening or baptism year among the personas that lookup finds, each sharing a given word with the row's `name`, absent when none states one. Stamped with `record_persona_ids`, and filled in on a row without one when a call links its person. The namesake cap's age exemption reads it (see below) |
| `notes` | string or null | no | Free text |
| `created` | string | yes | Tool-stamped ISO 8601 date |

**A row is never retired, and no update re-points it.** It has no status and no
`superseded_by`, and `research_append` lets an update set only `name`, `place`,
`time_period`, `record_ids`, `log_entry_ids` and `notes` (the section's
`updatableFields`); an update setting any other field, `person_id` included, is
refused. A row the agent could switch off would rebuild the self-declared flag
the ruling below rejected.

**`record_persona_ids` measures item 10; nothing reads it yet** (chesworthrm,
2026-10-24). Refusing a link from a record the row lists cannot key on
the record id alone, since a household record gives every member one id, so
`research_append` stamps the namesake's own persona per listed record, the way it
fills an assertion's `record_persona_id`: on an append, and on an update that
sets `record_ids`, `log_entry_ids` or `name`, overwriting whatever the caller sent. Each
listed id found in the sidecar of a persona-bearing search or read the row cites,
as a result or as a person of a result's record, is stored in that sidecar's form,
as an assertion's is. Only a persona sharing a given word with the row's `name` is
stamped (chesworthrm, 2026-11-09), since a household member listed by mistake
would otherwise count as the namesake; a Latin or abbreviated form, an initial, or a
surname first name written without a comma loses its stamp too, the safe direction,
and §7 says so beside its figures. A record found in no sidecar is left
unstamped and the row is still written: unlike an assertion, whose persona is
lost for good when its search staged no sidecar, a missing stamp costs a count,
not an identity: a row with no persona has no `birth_year`, so it caps every link as a row always did. The first runs that write rows count, with
`dev/measure-namesake-cap.ts` §7, how many listed records were stamped, how many
were not though their row cites such a search, and what a persona-keyed refusal
would refuse and spare; item 10 is decided on those counts. A run whose engine
cannot stamp a read (chesworthrm, 2026-11-05), stamps without the given name check
(2026-11-09), or whose engine commit is not in the clone, is left out and named
rather than counted as zeros. "Would refuse" counts
a strong link whose assertion's persona is any persona the row stamped, from any
record id, a household member's included; "spare" counts links to another persona
of a record the row stamped, the record found as the cap finds a link's (its
source, split by `record_document_id`), so a household member's record id reaches
it as it reaches "would refuse". Together they are what a rule keyed on those
records would refuse; a persona-keyed rule refuses the first and spares the
second. Ids no persona
search can stamp, a page's image id (which every entry on that page shares) and
a full-text hit's id, are counted on a line of their own, outside the stamped
share, so a refusal never keys on an image id alone.

**`birth_year` is what the age exemption reads** (Dallan, 2026-11-05; chesworthrm,
2026-11-06). A row does not cap a link whose record is dated less than 12 years
after it, when the record makes the persona an adult (`research-append-tool-spec.md`
§5). The year comes from the persona the same lookup finds, one of the row's
given name, never from
`time_period`'s free text, and the earliest of several, which errs toward the cap.
The stamp writes it with `record_persona_ids`; the fill in writes it alone, on each
row without one of a person a call's `person_evidence` ops name, so a row written
before the field existed gets one the first time its person is linked. A row
listing only image ids or full-text hit ids (search-images, search-full-text), a
pool row, and a row whose records no sidecar holds get no year and cap as before.
Dallan's "use the tree person's date when a row can point to one" is deferred
(chesworthrm, 2026-11-06): no field points a row at a tree person.

**Why a section keyed on the tree person** (lead, 2026-10-13). The cap looks a
row up by the link's `person_id`. A list on the question was rejected: questions
carry no subject person id, so a namesake found under one question would not
protect the same person's links under another. Stub persons were rejected: they
pollute the user's tree, and telling a namesake from a same-named father or son
would need a marker field on the tree. A self-declared flag on the link was
rejected: the agent's own failure is believing it has ruled namesakes out, so it
would not set it.

**`person_id` is walked like every other tree reference.** `iteratePersonIdRefs`
yields it, so the validator reports a row keyed on a person not in the tree,
`merge_tree_persons` re-keys a row onto the merge survivor (counted in
`researchRefsUpdated.namesakes`), and `tree_forget` is refused when it would
orphan a row (`tree-forget-tool-spec.md` §4).

What a row does to a link, the ties that allow one and the refusal, is specified
in `research-append-tool-spec.md` §5, the namesake cap row. A row written over
links the cap refuses is recorded with a warning listing them (§5.6 there), and
`materialize_facts` copies nothing onto the row holder through such a link
(`tree-materialization-spec.md` §4.3), nor do `tree_edit` and `tree_correct` cite
one onto their facts and names (`tree-edit-tool-spec.md` §4.5).

### 5.16 `hit_verdicts`

Array of verdicts on full-text search hits. A row records whether one hit of a
logged `fulltext_search` is about one tree person, and whether it holds a vital
fact that person lacks. **Optional section** (not in `required`): absent until a
hit is evaluated. The `evaluate-search-results` agent writes it, one
`research_append` call per hit; the plugin hook routes the whole section to that
agent (lead, 2026-10-18: verdicts live in their own section, written through
`research_append`).

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | `hv_` prefix |
| `log_id` | string | yes | The `fulltext_search` log entry whose retained results (`results_ref`) hold the hit. `research_append` refuses any other log entry |
| `hit_id` | string | yes | The hit's id. `research_append` refuses a hit not in that search's results and stores the id in the sidecar's form, whichever spelling the caller sent |
| `person_id` | string | yes | GedcomX person ID of the tree person the hit was judged against |
| `verdict` | string (`hit_verdict`) | yes | `match`, `possible_match` or `not_a_match` |
| `new_vital_info` | boolean | yes | The hit dates or places a birth, death or marriage the target lacks, or names a spouse, parent or child the target's relationships do not. As of the evaluation (below) |
| `rationale` | string | yes | The facts that decided the verdict and the flag. Non-blank |
| `created` | string | yes | Tool-stamped ISO 8601 date |

**One row per hit and person.** An append for a (`log_id`, `hit_id`,
`person_id`) that already has a row updates that row instead
(`research-append-tool-spec.md` §3.10), so parallel evaluations of one hit leave
one row; such an append must carry `verdict`, `new_vital_info` and `rationale`,
like any append. The same hit judged against another person is a second row.
`hit_id` is compared by bare id. The validator reports a second row on one key
(`hit verdict 'hv_002' judges the same hit of log_001 against the same person as
'hv_001'`), which only a hand edit can make; through `validateIntroduced` it
blocks only the write that introduces it, so a duplicate already on disk rides
an unrelated write as a pre-existing error.

**A row is never retired, and no update re-points it.** It has no status and no
`superseded_by`, and `research_append` lets an update set only `verdict`,
`new_vital_info` and `rationale` (the section's `updatableFields`). The one
removal is a merge's: when `merge_tree_persons` collapses a person who has a
verdict on a hit its survivor also has one on, the collapsed person's row is
removed if the two give the same `verdict` and `new_vital_info` (the survivor's
row stands, with its id and rationale), and the merge is refused, naming both
rows, if they differ (`merge-gedcomx-spec.md` §5b.2 step 3).

**`new_vital_info` is as of the evaluation; a later extraction does not clear
it.** `research_append` refuses `true` beside `not_a_match`, since a hit that is
not the target holds no fact the target lacks, and refuses `true` on a hit already
extracted. Both are write-time preconditions: they refuse a write, and are not true
of every stored row. A row written `true` stays `true` after its hit is extracted.
A reader treats a hit as not new once some `research.assertions[].record_id` has
the same bare id as the row's `hit_id` (the part after the last `:` of either ARK
form, a URL or `ark:/…`), the test the write-time precondition uses.

**What a row does not carry.** No record target: a hit is judged against a tree
person only, and a historical-record target will not be added (lead,
2026-11-02), so the person field is plain `person_id`. No fact
list: the rationale names the facts. No hit index: the sidecar gives it from
`hit_id`.

**`person_id` is walked like every other tree reference.**
`iteratePersonIdRefs` yields it, so the validator reports a row keyed on a person
not in the tree, `merge_tree_persons` re-keys a row onto the merge survivor
(counted in `researchRefsUpdated.hit_verdicts`; a row folded into the
survivor's, above, is not), and `tree_forget` is refused when
it would orphan a row (`tree-forget-tool-spec.md` §4).

---

## 6. Cross-Reference Map

```
project
  └─ subject_person_ids ─────────────────────────► tree.gedcomx.json persons[].id

questions
  ├─ depends_on / unblocks ──────────────────────► questions[].id
  └─ resolution_assertion_ids ───────────────────► assertions[].id

plans
  └─ question_id ────────────────────────────────► questions[].id

log
  └─ plan_item_id ───────────────────────────────► plans[].items[].id

sources
  ├─ gedcomx_source_description_id ──────────────► tree.gedcomx.json sources[].id
  └─ log_entry_id ───────────────────────────────► log[].id

assertions
  ├─ source_id ──────────────────────────────────► sources[].id
  ├─ log_entry_id ───────────────────────────────► log[].id
  ├─ extracted_for_question_ids ─────────────────► questions[].id
  └─ superseded_by ──────────────────────────────► assertions[].id, or "retracted"

person_evidence
  ├─ assertion_id ───────────────────────────────► assertions[].id
  ├─ person_id ──────────────────────────────────► tree.gedcomx.json persons[].id
  └─ superseded_by ──────────────────────────────► person_evidence[].id or rejected_links[].id

conflicts
  ├─ competing_assertion_ids ────────────────────► assertions[].id
  ├─ preferred_assertion_id ─────────────────────► assertions[].id
  └─ blocks_question_ids ───────────────────────► questions[].id

hypotheses
  ├─ supporting_assertion_ids ───────────────────► assertions[].id
  ├─ contradicting_assertion_ids ────────────────► assertions[].id
  └─ related_question_ids ──────────────────────► questions[].id

timelines
  ├─ hypothesis_id ──────────────────────────────► hypotheses[].id
  ├─ person_ids ─────────────────────────────────► tree.gedcomx.json persons[].id
  └─ events[].assertion_ids ─────────────────────► assertions[].id

proof_summaries
  ├─ question_id ────────────────────────────────► questions[].id
  ├─ supporting_assertion_ids ───────────────────► assertions[].id
  ├─ resolved_conflict_ids (status resolved|moot) ► conflicts[].id
  ├─ claims[].supporting_assertion_ids ─────────► assertions[].id
  └─ every person a claim names ────────────────► tree.gedcomx.json persons[].id

evaluations
  ├─ target_id (when target_type == "question") ─► questions[].id
  ├─ target_id (when target_type == "proof_summary") ► proof_summaries[].id
  └─ superseded_by ──────────────────────────────► evaluations[].id

namesakes
  ├─ person_id ──────────────────────────────────► tree.gedcomx.json persons[].id
  └─ log_entry_ids ──────────────────────────────► log[].id
rejected_links
  ├─ assertion_id ───────────────────────────────► assertions[].id
  └─ person_id ──────────────────────────────────► tree.gedcomx.json persons[].id
hit_verdicts
  ├─ log_id ─────────────────────────────────────► log[].id (a fulltext_search entry)
  ├─ hit_id ─────────────────────────────────────► that entry's sidecar payload.results[].id
  └─ person_id ───────────────────────────► tree.gedcomx.json persons[].id
```

---

## 7. Design Decisions

**Why assertions attach to `record_id` + `record_role`, not to a person.** Most genealogy research is about deciding whether two records refer to the same person. If assertions are attached to a person ID before that decision is made, you either force premature identity decisions or corrupt data when persons get merged. Assertions attach to the record and the role within it (the "persona" in GedcomX terms). Person attachment is a separate, revisable step in `person_evidence`.

**Why timelines are keyed by ID and label, not by person ID.** Timeline construction is itself an identity-resolution exercise. You build a candidate timeline to test whether records cohere into one life. Keying by person ID forces you to decide identity before testing it. A labeled timeline like "John Smith assuming Augusta = Rockingham" can aggregate multiple GedcomX person IDs that might merge.

**Why `independence_analysis` and `weighing_analysis` are separate fields.** Source independence is a distinct analytical step in the GPS. Two derivative indexes of the same original record are not independent sources — determining this requires analysis separate from weighing the evidence. Keeping them separate forces the conflict-resolution agent to actually perform both steps rather than folding independence into general weighing prose.

**Why `log` is append-only but other sections are mutable.** The log is the primary audit trail for "reasonably exhaustive" claims. If log entries could be edited or deleted, the exhaustive search declaration would be unfalsifiable. Other sections allow updates (refining a citation, revising a classification, resolving a conflict) because analytical conclusions legitimately evolve. But no section allows deletion — a `person_evidence` revision sets `superseded_by` on the old entry, and a re-plan sets the old plan's `status` to `superseded`.

**Why `source_classification` is on sources but `information_quality` is on assertions.** A single original source can contain both primary and secondary information. A death certificate is an original source; the death date reported by the attending physician is primary information, but the birth date reported by a son-in-law is secondary information. Classifying the source at the source level and the information at the assertion level prevents the common error of labeling an entire source as "primary."

**Why there is no `schema_version` field.** Schema migration is not a goal during the build-out phase. If the schema changes, old project files break, and that is acceptable. Adding a version field creates a maintenance burden (migration logic in every skill) for a benefit (graceful migration) that isn't needed yet.

**Why `fan_evidence_ids` was removed from hypotheses.** FAN (Family, Associates, Neighbors) findings are regular assertions about persons associated with the research subject. A witness pattern on land deeds, a neighbor correlation in census records — these are assertions like any other. The hypothesis links to them via `supporting_assertion_ids`. A separate `fan_evidence_ids` field would reference an entity type that was never defined.

**Why `independence_analysis` is per-conflict, not per-source-pair.** Independence depends on context. Two sources may be independent for one fact but not another — e.g., two census records with different enumerators are independent as sources, but if the same household member answered both times, their assertions about birth facts may share a single informant and are not fully independent for those facts. The skill writer must assess independence in the context of the specific conflict, not globally.

**Why the scalar `tier` may not exceed the strongest claim, and need not equal it.** The scalar answers the question as a whole, and three things read it: the orchestrator's routing table, its completion gate and the tree-write invariant tests, all keyed on "tier ≥ probable". A scalar above every claim would claim more than any one conclusion behind it supports, so the validator refuses one at `possible` or better that exceeds the strongest of `claims[].proof_tier` (`PROOF_TIER_RANK` in `validator.ts`). It used to have to *equal* the strongest claim, which forced "proved as bookkeeping" headlines: a question answered at `probable` overall had to read `proved` because one claim was. The scalar no longer decides what reaches the tree — each claim does, at its own tier — so a weaker headline is safe. Two `research_append` rules ship with the bound: a tier change on a summary holding claims re-states the claims in the same op, so a downgrade cannot leave a claim standing on evidence the summary no longer vouches for; and a `proved` or `disproved` claim meets the scalar's conclusive floor (the question declared exhaustive before the call) on its own, or the bound would accept a lone `disproved` claim under a `not_proved` scalar. The conflict gate runs per claim, over each claim's cited assertions, for the same reason, and the identity and parentage gates (an unlinked proof, an unlinked parent, competing parent sets) read the strongest affirmed tier among the scalar and its claims, also when an update sends only `claims`. A `denied` claim is a grounded "probably not" and raises no gate. All of it is decidable from the document alone, which is why it lives at the write boundary rather than only in `proof-conclusion.md`.

---

## 8. Operational Guidance

### File I/O

Skills read the entire `research.json` file at the start and write the entire file at the end. There is no partial/section-level I/O. This is the expected pattern in Cowork, where skills operate on project files atomically. For projects that grow large (hundreds of assertions, dozens of log entries), this remains acceptable — the file is structured JSON, not a database, and Cowork's file operations handle files of this size without issue.

### Manual edits to `tree.gedcomx.json`

Users may manually edit `tree.gedcomx.json` — adding a person, correcting a fact, merging duplicates. When this happens, foreign key references in `research.json` (person IDs in `person_evidence` and `timelines`, source description IDs in `sources`) may become stale. Skills should treat broken foreign keys as warnings, not errors: log the broken reference, continue operating, and surface the discrepancy to the user. The `tree.gedcomx.json` file is the source of truth for resolved persons; `research.json` is the source of truth for the research process. Manual edits to the GedcomX file are legitimate and expected — they represent the user exercising judgment that the research pipeline has not yet automated.

### `tree.gedcomx.json` update timing

`tree.gedcomx.json` is maintained under a **two-layer rule** — evidence and conclusion are distinct layers, written at different times by different owners.

**Layer 1 — evidence, materialized at identity-link time.** When person-evidence links a persona to a tree person, the evidence facts and names that persona asserts materialize onto the person via `materialize_facts`. Each materialized fact and name carries **provenance** — a non-null source reference back to the record it came from. This happens as soon as the identity link is made, **independent of any proof summary**. The tree therefore accumulates evidence facts as research proceeds, not only once a conclusion is reached; conflicting values of the same fact type **coexist as separate sourced facts** rather than being withheld until the conflict is resolved.

**Layer 2 — conclusion, governed by `primary`/`preferred`.** Which materialized fact is the *concluded* value is expressed by the `primary`/`preferred` flags. `primary` follows a claim (Decision 34 of `docs/plan/conclusion-tree.md`): any writer sets it only on a fact a live affirmed claim at `probable` or better covers (the tree writers warn until Stage 1c), and a merge never sets it; its strength lives in the proof summary (`tier`, and each claim's `proof_tier` when claims are present). Materialization never sets `primary`/`preferred`; it only adds sourced evidence. When a proof summary concludes a value, proof-conclusion marks the matching evidence fact `primary` (or, for a synthesized conclusion that matches no single record, adds a `primary` fact carrying multiple source refs). If the summary is later revised so no live claim at `probable` or better covers the fact any more, `research_append` clears `primary` in the same write; the underlying evidence facts stay in the tree as evidence.

The worked example (§9) shows the evidence layer: the GedcomX birthplace "Ireland" is a materialized evidence fact sourced to the records that assert it, and the ParentChild relationship R1 records the parentage evidence. Their *concluded* status — that "Ireland" is the primary birthplace and R1 the concluded parentage — is carried by ps_001's two `probable` claims, which the birthplace fact's `primary` flag follows (Decision 34), not by the facts' mere presence in the file. Were ps_001's birth claim lowered below `probable` or removed, R1 and the birthplace evidence would remain, but `research_append` would clear the birthplace's `primary` flag in the same write. F3's `primary` predates any claim and is left alone (Decision 24).

**Two further evidence-layer writes during active research:**
- **Source descriptions (`S` entries)** are created by `extraction_append` — via `research_append`'s composite `sourceDescription` (see `research-append-tool-spec.md` §3.4) — because `research.json` sources need `gedcomx_source_description_id` references to point at. An `S` entry means "this source was consulted," not "this source's conclusions are finalized."
- **Person stubs** are minted when a newly discovered person doesn't yet exist in the GedcomX file — by person-evidence, increasingly via `materialize_facts`' create-or-enrich (the stub arrives *with* its first evidence facts and their provenance). Stubs carry minimal data and gain evidence facts as research progresses.

### Source ownership: extraction vs. citation

Both `extraction_append` and `citation` write to the `sources` section. The protocol: `extraction_append` creates the source entry with a working citation (best-effort from available metadata) and sets `source_classification`. The `citation` agent later refines the same entry — updating `citation` and `citation_detail` fields to Evidence Explained standards. This is an in-place update to the existing `src_` entry, not a new entry. The `citation` agent never creates new source entries; it only refines entries created by `extraction_append`.

---

## 9. Worked Example

Research objective: Identify the parents of Patrick Flynn, born ~1845 in Pennsylvania, died 1908. The example shows two questions (q_001, q_002). q_002 unblocks q_001 — locating Patrick in the 1850 census is a prerequisite for identifying his parents.

> **Whose output this is.** The example is the state of a project part-way through, not the output of any one skill. In particular `a_004` (1850) and `a_010` (1860) are `child_inferred` relationship assertions on pre-1880 censuses: per §5.6.1 those are written by the downstream correlation skills that weigh evidence across records, **never** by extraction (`extraction_append`), which writes none. Read them as already-correlated state, not as an extraction result.

### `tree.gedcomx.json` (simplified GedcomX, abbreviated)

```json
{
  "persons": [
    {
      "id": "I1",
      "gender": "Male",
      "names": [
        {
          "id": "N1",
          "preferred": true,
          "given": "Patrick",
          "surname": "Flynn",
          "type": "BirthName"
        }
      ],
      "facts": [
        {
          "id": "F1",
          "type": "Birth",
          "primary": true,
          "date": "~1845",
          "place": "Ireland",
          "sources": [{ "ref": "S1", "page": "1850 Census, Schuylkill Co., dwelling 84" }]
        },
        {
          "id": "F2",
          "type": "Death",
          "date": "1908-03-12",
          "place": "Schuylkill County, Pennsylvania",
          "sources": [{ "ref": "S3", "page": "Death cert. no. 4521" }]
        }
      ]
    },
    {
      "id": "I2",
      "gender": "Male",
      "names": [
        {
          "id": "N2",
          "preferred": true,
          "given": "Thomas",
          "surname": "Flynn",
          "type": "BirthName"
        }
      ],
      "facts": [
        {
          "id": "F3",
          "type": "Birth",
          "primary": true,
          "date": "~1818",
          "place": "Ireland"
        }
      ]
    }
  ],
  "relationships": [
    {
      "id": "R1",
      "type": "ParentChild",
      "parent": "I2",
      "child": "I1",
      "sources": [
        { "ref": "S1", "page": "1850 Census, Schuylkill Co., dwelling 84", "quality": 2 },
        { "ref": "S2", "page": "1860 Census, Schuylkill Co., dwelling 112", "quality": 2 },
        { "ref": "S3", "page": "Death cert. no. 4521", "quality": 2 }
      ]
    }
  ],
  "sources": [
    { "id": "S1", "title": "1850 U.S. Federal Census", "author": "U.S. Census Bureau" },
    { "id": "S2", "title": "1860 U.S. Federal Census", "author": "U.S. Census Bureau" },
    { "id": "S3", "title": "Pennsylvania Death Certificates", "author": "Pennsylvania Dept. of Health" },
    { "id": "S4", "title": "Schuylkill County Probate Records", "author": "Schuylkill County Register of Wills" }
  ]
}
```

### `research.json`

```json
{
  "project": {
    "id": "rp_001",
    "objective": "Identify the parents of Patrick Flynn, born ca. 1845 in Pennsylvania, died 1908 in Schuylkill County, PA",
    "subject_person_ids": ["I1"],
    "status": "active",
    "created": "2026-05-01",
    "updated": "2026-05-04"
  },

  "questions": [
    {
      "id": "q_001",
      "question": "Who were the parents of Patrick Flynn (b. ~1845, PA, d. 1908)?",
      "rationale": "This is the primary research objective.",
      "selection_basis": "objective_decomposition",
      "priority": "high",
      "status": "in_progress",
      "depends_on": [],
      "unblocks": [],
      "created": "2026-05-01",
      "resolved": null,
      "resolution_assertion_ids": [],
      "search_stop": {
        "stopped_because": null,
        "justification": null,
        "log_entry_ids": [],
        "stop_criteria": null,
        "not_reached": []
      }
    },
    {
      "id": "q_002",
      "question": "Where was Patrick Flynn in the 1850 census?",
      "rationale": "The 1850 census is the earliest enumeration where Patrick would appear by name (age ~5). Locating him in a household identifies candidate parents.",
      "selection_basis": "objective_decomposition",
      "priority": "high",
      "status": "resolved",
      "depends_on": [],
      "unblocks": ["q_001"],
      "created": "2026-05-01",
      "resolved": "2026-05-02",
      "resolution_assertion_ids": ["a_001", "a_002", "a_003"],
      "search_stop": {
        "stopped_because": "question_answered",
        "justification": "Searched 1850 census for Schuylkill County on FamilySearch (indexed and browse), Ancestry (indexed), and MyHeritage (indexed). All three returned the same household. No other Patrick Flynn of matching age found in the county.",
        "log_entry_ids": ["log_001", "log_002", "log_003"],
        "stop_criteria": {
          "goal_alignment": "Yes — Patrick Flynn located in a specific 1850 household, answering the question.",
          "repository_breadth": "Three major repositories searched (FamilySearch, Ancestry, MyHeritage). No additional known indexes of the 1850 Schuylkill County census exist.",
          "original_substitution": "FamilySearch provides the original census image; Ancestry index is derivative but confirmed consistent.",
          "independent_verification": "FamilySearch (original) and Ancestry (derivative) both return the same household. Two access paths, one underlying original.",
          "evidence_class": "Yes — FamilySearch provides original census image with indeterminate-quality information.",
          "conflict_resolution": "No conflicts on the 1850 census placement question.",
          "overturn_risk": "Low — all three repositories agree, and no competing Patrick Flynn of matching age exists in the county."
        },
        "not_reached": []
      }
    }
  ],

  "plans": [
    {
      "id": "pl_001",
      "question_id": "q_002",
      "status": "completed",
      "created": "2026-05-01",
      "items": [
        {
          "id": "pli_001",
          "sequence": 1,
          "record_type": "census",
          "jurisdiction": "Schuylkill County, Pennsylvania",
          "date_range": "1850",
          "repository": "FamilySearch",
          "rationale": "1850 census fully indexed on FamilySearch. Free access, start here.",
          "fallback_for": null,
          "status": "completed"
        },
        {
          "id": "pli_002",
          "sequence": 2,
          "record_type": "census",
          "jurisdiction": "Schuylkill County, Pennsylvania",
          "date_range": "1850",
          "repository": "Ancestry",
          "rationale": "Ancestry has independent indexing; cross-check for transcription errors.",
          "fallback_for": null,
          "status": "completed"
        },
        {
          "id": "pli_003",
          "sequence": 3,
          "record_type": "census",
          "jurisdiction": "Schuylkill County, Pennsylvania",
          "date_range": "1850",
          "repository": "MyHeritage",
          "rationale": "Third independent index for coverage confirmation.",
          "fallback_for": null,
          "status": "completed"
        }
      ]
    },
    {
      "id": "pl_002",
      "question_id": "q_001",
      "status": "active",
      "created": "2026-05-02",
      "items": [
        {
          "id": "pli_004",
          "sequence": 1,
          "record_type": "census",
          "jurisdiction": "Schuylkill County, Pennsylvania",
          "date_range": "1860",
          "repository": "FamilySearch",
          "rationale": "Confirm Patrick still in Thomas Flynn household in 1860. Strengthens parent-child identification.",
          "fallback_for": null,
          "status": "completed"
        },
        {
          "id": "pli_005",
          "sequence": 2,
          "record_type": "vital_record",
          "jurisdiction": "Schuylkill County, Pennsylvania",
          "date_range": "1908",
          "repository": "FamilySearch",
          "rationale": "Death certificate may name parents directly.",
          "fallback_for": null,
          "status": "completed"
        },
        {
          "id": "pli_006",
          "sequence": 3,
          "record_type": "probate",
          "jurisdiction": "Schuylkill County, Pennsylvania",
          "date_range": "1870-1890",
          "repository": "FamilySearch",
          "rationale": "Thomas Flynn probate/will may name Patrick as son.",
          "fallback_for": null,
          "status": "in_progress"
        }
      ]
    }
  ],

  "log": [
    {
      "id": "log_001",
      "plan_item_id": "pli_001",
      "performed": "2026-05-01T10:15:00Z",
      "tool": "record_search",
      "query": { "surname": "Flynn", "given": "Patrick", "birth_year": 1845, "birth_place": "Pennsylvania", "collection": "1850 Census" },
      "outcome": "positive",
      "results_examined": 8,
      "notes": "Found Patrick Flynn age 5 in household of Thomas Flynn, dwelling 84, Schuylkill Co. Three other Flynn results examined — ages and locations don't match.",
      "external_site": null
    },
    {
      "id": "log_002",
      "plan_item_id": "pli_002",
      "performed": "2026-05-01T11:30:00Z",
      "tool": "external_site",
      "query": { "surname": "Flynn", "given": "Patrick", "birth_year": 1845, "birth_place": "Pennsylvania" },
      "outcome": "positive",
      "results_examined": 12,
      "notes": "Ancestry index confirms same household. Transcription matches FamilySearch except Ancestry reads dwelling as 84, FamilySearch as 84 — consistent.",
      "external_site": {
        "site": "ancestry",
        "url_generated": "https://www.ancestry.com/search/collections/8054/?name=Patrick_Flynn&birth=1845&birthplace=Pennsylvania",
        "capture_received": true,
        "capture_filename": "ancestry-1850-flynn-results.pdf"
      }
    },
    {
      "id": "log_003",
      "plan_item_id": "pli_003",
      "performed": "2026-05-01T14:00:00Z",
      "tool": "external_site",
      "query": { "surname": "Flynn", "given": "Patrick", "birth_year": 1845, "birth_place": "Pennsylvania" },
      "outcome": "negative",
      "results_examined": 0,
      "notes": "MyHeritage returned no results for Patrick Flynn in 1850 Schuylkill County. Site may not have this collection indexed. Searched broader Pennsylvania — still no match.",
      "external_site": {
        "site": "myheritage",
        "url_generated": "https://www.myheritage.com/research?action=query&first=Patrick&last=Flynn&birth_year=1845&birth_place=Pennsylvania",
        "capture_received": true,
        "capture_filename": "myheritage-1850-flynn-nil.pdf"
      }
    },
    {
      "id": "log_004",
      "plan_item_id": "pli_004",
      "performed": "2026-05-02T09:00:00Z",
      "tool": "record_search",
      "query": { "surname": "Flynn", "given": "Patrick", "birth_year": 1845, "birth_place": "Pennsylvania", "collection": "1860 Census" },
      "outcome": "positive",
      "results_examined": 5,
      "notes": "Patrick Flynn age 15 in household of Thomas Flynn, Schuylkill Co. Consistent with 1850 placement.",
      "external_site": null
    },
    {
      "id": "log_005",
      "plan_item_id": "pli_005",
      "performed": "2026-05-03T10:00:00Z",
      "tool": "record_search",
      "query": { "surname": "Flynn", "given": "Patrick", "death_year": 1908, "death_place": "Schuylkill County, Pennsylvania" },
      "outcome": "positive",
      "results_examined": 2,
      "notes": "Death certificate found. Names Thomas Flynn as father. Informant was son-in-law James Brown.",
      "external_site": null
    }
  ],

  "sources": [
    {
      "id": "src_001",
      "gedcomx_source_description_id": "S1",
      "citation": "1850 U.S. Census, Schuylkill County, Pennsylvania, population schedule, dwelling 84, family 91, Thomas Flynn household; NARA microfilm publication M432, roll 810; digital image, FamilySearch.org, accessed 1 May 2026.",
      "citation_detail": {
        "who": "U.S. Census Bureau",
        "what": "1850 U.S. Federal Census, population schedule",
        "when_created": "1850",
        "when_accessed": "2026-05-01",
        "where": "FamilySearch.org (NARA microfilm M432, roll 810)",
        "where_within": "Schuylkill County, dwelling 84, family 91"
      },
      "source_classification": "original",
      "repository": "FamilySearch",
      "access_date": "2026-05-01",
      "url": "https://www.familysearch.org/ark:/61903/1:1:MXYZ",
      "url_archived": null,
      "notes": "Image quality good. Enumerator handwriting clear.",
      "log_entry_id": "log_001"
    },
    {
      "id": "src_002",
      "gedcomx_source_description_id": "S1",
      "citation": "1850 U.S. Census, Schuylkill County, Pennsylvania, population schedule, dwelling 84, Thomas Flynn household; digital image, Ancestry.com, accessed 1 May 2026.",
      "citation_detail": {
        "who": "U.S. Census Bureau",
        "what": "1850 U.S. Federal Census, population schedule (Ancestry index)",
        "when_created": "1850",
        "when_accessed": "2026-05-01",
        "where": "Ancestry.com",
        "where_within": "Schuylkill County, dwelling 84"
      },
      "source_classification": "derivative",
      "repository": "Ancestry",
      "access_date": "2026-05-01",
      "url": null,
      "url_archived": null,
      "notes": "Ancestry's index of the same original census. Transcription consistent with FamilySearch.",
      "log_entry_id": "log_002"
    },
    {
      "id": "src_003",
      "gedcomx_source_description_id": "S2",
      "citation": "1860 U.S. Census, Schuylkill County, Pennsylvania, population schedule, dwelling 112, family 119, Thomas Flynn household; NARA microfilm publication M653, roll 1141; digital image, FamilySearch.org, accessed 2 May 2026.",
      "citation_detail": {
        "who": "U.S. Census Bureau",
        "what": "1860 U.S. Federal Census, population schedule",
        "when_created": "1860",
        "when_accessed": "2026-05-02",
        "where": "FamilySearch.org (NARA microfilm M653, roll 1141)",
        "where_within": "Schuylkill County, dwelling 112, family 119"
      },
      "source_classification": "original",
      "repository": "FamilySearch",
      "access_date": "2026-05-02",
      "url": "https://www.familysearch.org/ark:/61903/1:1:MABC",
      "url_archived": null,
      "notes": null,
      "log_entry_id": "log_004"
    },
    {
      "id": "src_004",
      "gedcomx_source_description_id": "S3",
      "citation": "Pennsylvania Department of Health, death certificate no. 4521 (1908), Patrick Flynn; Pennsylvania State Archives, Harrisburg; digital image, FamilySearch.org, accessed 3 May 2026.",
      "citation_detail": {
        "who": "Pennsylvania Department of Health; informant: James Brown (son-in-law)",
        "what": "Death certificate no. 4521",
        "when_created": "1908-03-14",
        "when_accessed": "2026-05-03",
        "where": "FamilySearch.org (Pennsylvania State Archives, Harrisburg)",
        "where_within": "Certificate no. 4521"
      },
      "source_classification": "original",
      "repository": "FamilySearch",
      "access_date": "2026-05-03",
      "url": "https://www.familysearch.org/ark:/61903/1:1:MDEF",
      "url_archived": null,
      "notes": "Informant is son-in-law James Brown. Primary for death facts, secondary for birth facts.",
      "log_entry_id": "log_005"
    }
  ],

  "assertions": [
    {
      "id": "a_001",
      "source_id": "src_001",
      "record_id": "ark:/61903/1:1:MXYZ",
      "record_role": "child_1",
      "fact_type": "name",
      "value": "Patrick Flynn",
      "structured_value": { "given": "Patrick", "surname": "Flynn" },
      "date": null,
      "date_certainty": null,
      "place": null,
      "information_quality": "indeterminate",
      "informant": "Unknown household member reporting to census enumerator",
      "informant_proximity": "household_member",
      "informant_bias_notes": "Census enumerator is the recorder, not the informant. Everything on this line came from whoever answered the door, so proximity is 'household_member'; which member is unrecorded, and the 1850 census names no informant.",
      "record_basis": "stated",
      "log_entry_id": "log_001",
      "extracted_for_question_ids": ["q_002"]
    },
    {
      "id": "a_002",
      "source_id": "src_001",
      "record_id": "ark:/61903/1:1:MXYZ",
      "record_role": "child_1",
      "fact_type": "birth",
      "value": "age 5",
      "structured_value": { "year": 1845, "place": "Ireland" },
      "date": "~1845",
      "date_certainty": "estimated",
      "place": "Ireland",
      "information_quality": "indeterminate",
      "informant": "Unknown household member (likely Thomas Flynn or wife)",
      "informant_proximity": "household_member",
      "informant_bias_notes": "Age and birthplace require active reporting by a household member — someone had to tell the enumerator these facts. Proximity is 'household_member' rather than 'unknown' because these facts could only come from someone in the household.",
      "record_basis": "inferred",
      "log_entry_id": "log_001",
      "extracted_for_question_ids": ["q_002"]
    },
    {
      "id": "a_003",
      "source_id": "src_001",
      "record_id": "ark:/61903/1:1:MXYZ",
      "record_role": "child_1",
      "fact_type": "residence",
      "value": "Schuylkill County, Pennsylvania",
      "date": "1850",
      "date_certainty": "exact",
      "place": "Schuylkill County, Pennsylvania",
      "information_quality": "primary",
      "informant": "Census enumerator (witness to residence by visiting the dwelling)",
      "informant_proximity": "witness",
      "informant_bias_notes": "For residence facts specifically, the enumerator is a direct witness — they physically visited the dwelling and recorded who lived there. This distinguishes residence from other census facts where the household member is the true informant.",
      "record_basis": "stated",
      "log_entry_id": "log_001",
      "extracted_for_question_ids": ["q_002"]
    },
    {
      "id": "a_004",
      "source_id": "src_001",
      "record_id": "ark:/61903/1:1:MXYZ",
      "record_role": "child_1",
      "fact_type": "relationship",
      "value": "Listed in household of Thomas Flynn (head), position consistent with child",
      "structured_value": { "relationship_type": "child_inferred", "related_person_role": "head_of_household" },
      "date": "1850",
      "date_certainty": "exact",
      "place": "Schuylkill County, Pennsylvania",
      "information_quality": "indeterminate",
      "informant": "Inferred from household structure — no explicit informant for relationships in 1850 census",
      "informant_proximity": "researcher",
      "informant_bias_notes": "1850 census does not state relationships; this assertion is inferred from household position and shared surname, not directly reported by any informant. The relationship is indirect evidence constructed by the researcher, not information provided by a census informant.",
      "record_basis": "inferred",
      "log_entry_id": "log_001",
      "extracted_for_question_ids": ["q_001"]
    },
    {
      "id": "a_005",
      "source_id": "src_001",
      "record_id": "ark:/61903/1:1:MXYZ",
      "record_role": "head_of_household",
      "fact_type": "name",
      "value": "Thomas Flynn",
      "date": null,
      "date_certainty": null,
      "place": null,
      "information_quality": "indeterminate",
      "informant": "Unknown household member (likely Thomas Flynn himself) reporting to census enumerator",
      "informant_proximity": "household_member",
      "informant_bias_notes": "Census enumerator is the recorder, not the informant. As head of household, Thomas likely provided his own name, but the 1850 census does not identify the informant.",
      "record_basis": "inferred",
      "log_entry_id": "log_001",
      "extracted_for_question_ids": ["q_001"]
    },
    {
      "id": "a_006",
      "source_id": "src_002",
      "record_id": "ancestry:8054:patrick-flynn-1850",
      "record_role": "child_1",
      "fact_type": "name",
      "value": "Patrick Flynn",
      "date": null,
      "date_certainty": null,
      "place": null,
      "information_quality": "indeterminate",
      "informant": "Ancestry transcriber (derivative of census enumerator)",
      "informant_proximity": "unknown",
      "informant_bias_notes": "Derivative index — transcription errors possible",
      "record_basis": "stated",
      "log_entry_id": "log_002",
      "extracted_for_question_ids": ["q_002"]
    },
    {
      "id": "a_007",
      "source_id": "src_002",
      "record_id": "ancestry:8054:patrick-flynn-1850",
      "record_role": "child_1",
      "fact_type": "birth",
      "value": "age 5",
      "date": "~1845",
      "date_certainty": "estimated",
      "place": "Ireland",
      "information_quality": "indeterminate",
      "informant": "Ancestry transcriber (derivative)",
      "informant_proximity": "unknown",
      "informant_bias_notes": null,
      "record_basis": "inferred",
      "log_entry_id": "log_002",
      "extracted_for_question_ids": ["q_002"]
    },
    {
      "id": "a_008",
      "source_id": "src_003",
      "record_id": "ark:/61903/1:1:MABC",
      "record_role": "child_2",
      "fact_type": "name",
      "value": "Patrick Flynn",
      "date": null,
      "date_certainty": null,
      "place": null,
      "information_quality": "indeterminate",
      "informant": "Unknown household member reporting to census enumerator",
      "informant_proximity": "household_member",
      "informant_bias_notes": "Census enumerator is the recorder, not the informant. Proximity is 'household_member' (same reasoning as a_001).",
      "record_basis": "stated",
      "log_entry_id": "log_004",
      "extracted_for_question_ids": ["q_001"]
    },
    {
      "id": "a_009",
      "source_id": "src_003",
      "record_id": "ark:/61903/1:1:MABC",
      "record_role": "child_2",
      "fact_type": "birth",
      "value": "age 15",
      "date": "~1845",
      "date_certainty": "estimated",
      "place": "Ireland",
      "information_quality": "indeterminate",
      "informant": "Unknown household member (likely Thomas Flynn or wife)",
      "informant_proximity": "household_member",
      "informant_bias_notes": "Age and birthplace require active reporting by a household member (same reasoning as a_002).",
      "record_basis": "inferred",
      "log_entry_id": "log_004",
      "extracted_for_question_ids": ["q_001"]
    },
    {
      "id": "a_010",
      "source_id": "src_003",
      "record_id": "ark:/61903/1:1:MABC",
      "record_role": "child_2",
      "fact_type": "relationship",
      "value": "Listed in household of Thomas Flynn (head), position and age consistent with son",
      "structured_value": { "relationship_type": "child_inferred", "related_person_role": "head_of_household" },
      "date": "1860",
      "date_certainty": "exact",
      "place": "Schuylkill County, Pennsylvania",
      "information_quality": "indeterminate",
      "informant": "Inferred from household structure — no explicit informant for relationships in 1860 census",
      "informant_proximity": "researcher",
      "informant_bias_notes": "1860 census does not state relationships; like the 1850 census, this assertion is inferred from household position, age, and shared surname, so the researcher is the source of the claim rather than any record informant. The relationship column was not introduced until the 1880 census.",
      "record_basis": "inferred",
      "log_entry_id": "log_004",
      "extracted_for_question_ids": ["q_001"]
    },
    {
      "id": "a_011",
      "source_id": "src_004",
      "record_id": "ark:/61903/1:1:MDEF",
      "record_role": "deceased",
      "fact_type": "death",
      "value": "Died 12 March 1908",
      "date": "1908-03-12",
      "date_certainty": "exact",
      "place": "Schuylkill County, Pennsylvania",
      "information_quality": "primary",
      "informant": "Attending physician (signature on certificate)",
      "informant_proximity": "official_duty",
      "informant_bias_notes": null,
      "record_basis": "stated",
      "log_entry_id": "log_005",
      "extracted_for_question_ids": []
    },
    {
      "id": "a_012",
      "source_id": "src_004",
      "record_id": "ark:/61903/1:1:MDEF",
      "record_role": "deceased",
      "fact_type": "birth",
      "value": "Born 1845, Pennsylvania",
      "structured_value": { "year": 1845, "place": "Pennsylvania" },
      "date": "1845",
      "date_certainty": "approximate",
      "place": "Pennsylvania",
      "information_quality": "secondary",
      "informant": "James Brown (son-in-law)",
      "informant_proximity": "family_not_present",
      "informant_bias_notes": "Son-in-law reporting birth facts decades after the event. Note: death cert says Pennsylvania, but census records say Ireland. Son-in-law may not have known Patrick was born in Ireland.",
      "record_basis": "inferred",
      "log_entry_id": "log_005",
      "extracted_for_question_ids": ["q_001"]
    },
    {
      "id": "a_013",
      "source_id": "src_004",
      "record_id": "ark:/61903/1:1:MDEF",
      "record_role": "deceased",
      "fact_type": "relationship",
      "value": "Father: Thomas Flynn",
      "structured_value": { "relationship_type": "child", "related_person_role": "father_of_deceased" },
      "date": null,
      "date_certainty": null,
      "place": null,
      "information_quality": "secondary",
      "informant": "James Brown (son-in-law)",
      "informant_proximity": "family_not_present",
      "informant_bias_notes": "Secondary information — son-in-law reporting what he was told about father-in-law's parentage",
      "record_basis": "inferred",
      "log_entry_id": "log_005",
      "extracted_for_question_ids": ["q_001"]
    }
  ],

  "person_evidence": [
    {
      "id": "pe_001",
      "assertion_id": "a_001",
      "person_id": "I1",
      "confidence": "confident",
      "rationale": "Name matches (Patrick Flynn), age consistent with ~1845 birth, located in Schuylkill County where subject is known to have lived. Only Patrick Flynn of this age in the county in 1850.",
      "match_score": null,
      "created": "2026-05-01",
      "superseded_by": null
    },
    {
      "id": "pe_002",
      "assertion_id": "a_004",
      "person_id": "I1",
      "confidence": "probable",
      "rationale": "Same record as pe_001, same person. Household position and shared surname with head Thomas Flynn suggest parent-child relationship, but 1850 census does not state relationships explicitly.",
      "match_score": null,
      "created": "2026-05-01",
      "superseded_by": null
    },
    {
      "id": "pe_006",
      "assertion_id": "a_004",
      "person_id": "I2",
      "confidence": "probable",
      "rationale": "Same assertion as pe_002 but linked to Thomas Flynn (I2). The relationship assertion ('position consistent with child') equally bears on the head of household. Thomas Flynn is the other party in the implied parent-child relationship.",
      "match_score": null,
      "created": "2026-05-01",
      "superseded_by": null
    },
    {
      "id": "pe_003",
      "assertion_id": "a_005",
      "person_id": "I2",
      "confidence": "probable",
      "rationale": "Thomas Flynn, head of household where Patrick was found. Age (~32 in 1850, born ~1818) is consistent with being Patrick's father. Name matches candidate father.",
      "match_score": 0.82,
      "created": "2026-05-01",
      "superseded_by": null
    },
    {
      "id": "pe_004",
      "assertion_id": "a_010",
      "person_id": "I1",
      "confidence": "confident",
      "rationale": "Patrick Flynn age 15 in Thomas Flynn household, 1860 census. Same county, age consistent with 1850 enumeration. Relationship inferred from household position and shared surname (1860 census does not state relationships explicitly).",
      "match_score": null,
      "created": "2026-05-02",
      "superseded_by": null
    },
    {
      "id": "pe_005",
      "assertion_id": "a_013",
      "person_id": "I1",
      "confidence": "confident",
      "rationale": "Death certificate for Patrick Flynn, d. 1908, Schuylkill County. Names match, death location matches known residence. Names Thomas Flynn as father.",
      "match_score": null,
      "created": "2026-05-03",
      "superseded_by": null
    }
  ],

  "conflicts": [
    {
      "id": "c_001",
      "conflict_type": "fact",
      "description": "Patrick Flynn's birthplace: Ireland (1850 and 1860 censuses) vs. Pennsylvania (1908 death certificate)",
      "disputed_attribute": "birthplace",
      "identity_question": null,
      "competing_assertion_ids": ["a_002", "a_009", "a_012"],
      "independence_analysis": "The two census records (1850, 1860) are independent original sources with different enumerators. The death certificate is a third independent original source. However, the census informants are likely the same household member (Thomas Flynn or wife), so the two census assertions may share a single informant — potentially not fully independent for this fact.",
      "weighing_analysis": "The census records are contemporary recordings made near the time of Patrick's birth, while the death certificate was created 63 years later. The census informant was likely a household member with firsthand knowledge (primary or indeterminate), while the death certificate informant (son-in-law) is clearly secondary for birth facts. Two contemporary sources outweigh one later recollection by a secondary informant.",
      "preferred_assertion_id": "a_002",
      "resolution_rationale": "Ireland is accepted as the birthplace. The 1908 death certificate birthplace of 'Pennsylvania' is rejected as a likely error by the son-in-law informant, who may have confused Patrick's place of residence with his place of birth, or may not have known Patrick was born in Ireland before immigrating as a young child.",
      "status": "resolved",
      "blocks_question_ids": []
    }
  ],

  "hypotheses": [
    {
      "id": "h_001",
      "claim": "Patrick Flynn's father was Thomas Flynn of Schuylkill County, Pennsylvania",
      "status": "supported",
      "supporting_assertion_ids": ["a_004", "a_010", "a_013"],
      "contradicting_assertion_ids": [],
      "ruled_out": false,
      "ruled_out_reason": null,
      "notes": "Three independent pieces of evidence: 1850 census co-enumeration (indirect), 1860 census co-enumeration (indirect — relationship inferred from household position), death certificate naming Thomas as father (direct, secondary informant). Awaiting probate records for additional confirmation.",
      "related_question_ids": ["q_001"]
    }
  ],

  "timelines": [
    {
      "id": "t_001",
      "label": "Patrick Flynn — assuming Thomas Flynn parentage",
      "hypothesis_id": "h_001",
      "person_ids": ["I1"],
      "generated": "2026-05-03T12:00:00Z",
      "events": [
        {
          "date": "~1845",
          "date_certainty": "estimated",
          "event_type": "birth",
          "place": "Ireland",
          "description": "Born in Ireland, estimated from census ages",
          "assertion_ids": ["a_002", "a_009"]
        },
        {
          "date": "1850",
          "date_certainty": "exact",
          "event_type": "census",
          "place": "Schuylkill County, Pennsylvania",
          "description": "Enumerated age 5 in Thomas Flynn household, dwelling 84",
          "assertion_ids": ["a_003", "a_004"]
        },
        {
          "date": "1860",
          "date_certainty": "exact",
          "event_type": "census",
          "place": "Schuylkill County, Pennsylvania",
          "description": "Enumerated age 15 in Thomas Flynn household, dwelling 112",
          "assertion_ids": ["a_008", "a_009", "a_010"]
        },
        {
          "date": "1908-03-12",
          "date_certainty": "exact",
          "event_type": "death",
          "place": "Schuylkill County, Pennsylvania",
          "description": "Died, death certificate names Thomas Flynn as father",
          "assertion_ids": ["a_011", "a_013"]
        }
      ],
      "gaps": [
        {
          "start": "1860-01-01",
          "end": "1908-03-12",
          "expected_events": ["marriage", "1870_census", "1880_census", "1900_census", "residence", "occupation"],
          "severity": "high"
        }
      ]
    }
  ],

  "proof_summaries": [
    {
      "id": "ps_001",
      "question_id": "q_001",
      "tier": "probable",
      "vehicle": "summary",
      "supporting_assertion_ids": ["a_004", "a_010", "a_013"],
      "claims": [
        {
          "claim": "Thomas Flynn is Patrick's father",
          "proof_tier": "probable",
          "supporting_assertion_ids": ["a_004", "a_010", "a_013"],
          "relationship": { "type": "ParentChild", "parent": "I2", "child": "I1" }
        },
        {
          "claim": "Patrick was born about 1845 in Ireland",
          "proof_tier": "probable",
          "supporting_assertion_ids": ["a_002", "a_009"],
          "fact": { "subject": "I1", "fact_type": "Birth", "date": "~1845", "place": "Ireland" }
        }
      ],
      "resolved_conflict_ids": ["c_001"],
      "exhaustive_search_summary": "Searched 1850 census (FamilySearch, Ancestry, MyHeritage — log_001, log_002, log_003), 1860 census (FamilySearch — log_004), and death certificate (FamilySearch — log_005). Probate search in progress. 1870, 1880, and 1900 censuses not yet searched.",
      "narrative_markdown": "## Parentage of Patrick Flynn (ca. 1845–1908)\n\nPatrick Flynn is **Probably** the son of Thomas Flynn of Schuylkill County, Pennsylvania.\n\n### Evidence Summary\n\nThree independent lines of evidence support this conclusion:\n\n1. **1850 U.S. Census** (Original Source). Patrick Flynn, age 5, born Ireland, appears in the household of Thomas Flynn, age 32, born Ireland, in Schuylkill County, Pennsylvania (dwelling 84, family 91). The 1850 census does not state relationships, but Patrick's position in the household and shared surname are consistent with a parent-child relationship. The informant is indeterminate but likely a household member. This constitutes indirect evidence of parentage.\n\n2. **1860 U.S. Census** (Original Source). Patrick Flynn, age 15, born Ireland, appears in the household of Thomas Flynn in Schuylkill County (dwelling 112, family 119). Like the 1850 census, the 1860 census does not state relationships explicitly (the relationship column was not introduced until 1880). Patrick's position in the household, shared surname, and age consistent with the 1850 enumeration support a parent-child relationship. This constitutes indirect evidence of parentage.\n\n3. **1908 Death Certificate** (Original Source). Patrick Flynn's death certificate (no. 4521, Pennsylvania Department of Health) names \"Thomas Flynn\" as his father. The informant was James Brown, identified as Patrick's son-in-law. As a son-in-law reporting his father-in-law's parentage, Brown is a secondary informant for this fact — he was not a witness to Patrick's birth and is reporting what he was told. Nevertheless, this is direct evidence naming the father.\n\n### Conflict Resolution\n\nA birthplace conflict exists: the 1850 and 1860 censuses list Patrick's birthplace as Ireland, while the 1908 death certificate states Pennsylvania. The two census records are contemporary recordings with informants likely present in the household, while the death certificate was created 63 years after Patrick's birth by a son-in-law with no firsthand knowledge of the event. Per the GPS preponderance hierarchy, contemporary recordings by closer informants outweigh later recollections by secondary informants. Ireland is accepted as the birthplace; the death certificate entry is attributed to informant error.\n\n### Assessment\n\nThe conclusion is rated **Probable** rather than **Proved** because: (a) both census sources (1850 and 1860) provide only indirect evidence of parentage (relationships not stated — the relationship column was not introduced until 1880), (b) the death certificate informant is secondary, and (c) research is not yet exhaustive — the 1870, 1880, and 1900 censuses have not been searched, and Thomas Flynn's probate records have not been located. If Thomas Flynn's will names Patrick as a son, or if additional census records confirm the relationship, the conclusion would advance to **Proved**.\n\n### Citations\n\n1. 1850 U.S. Census, Schuylkill County, Pennsylvania, population schedule, dwelling 84, family 91, Thomas Flynn household; NARA microfilm publication M432, roll 810; digital image, FamilySearch.org, accessed 1 May 2026.\n2. 1860 U.S. Census, Schuylkill County, Pennsylvania, population schedule, dwelling 112, family 119, Thomas Flynn household; NARA microfilm publication M653, roll 1141; digital image, FamilySearch.org, accessed 2 May 2026.\n3. Pennsylvania Department of Health, death certificate no. 4521 (1908), Patrick Flynn; Pennsylvania State Archives, Harrisburg; digital image, FamilySearch.org, accessed 3 May 2026."
    }
  ],

  "evaluations": [
    {
      "id": "ev_001",
      "focus": "proof-critique",
      "target_id": "ps_001",
      "target_type": "proof_summary",
      "verdict": "consider_addressing",
      "file_path": "evaluations/proof-critique-ps_001-2026-05-04T09-15-00.json",
      "timestamp": "2026-05-04T09:15:00Z",
      "superseded_by": null
    }
  ]
}
```

### Notes on the example

- **`evaluations` holds a pointer, not the review.** `ev_001` records that
  `gps-mentor` critiqued proof summary ps_001 and returned
  `consider_addressing`. The mentor's actual reasoning lives in the file named
  by `file_path`, not in `research.json`. See Section 5.12.
- **`researcher_profile`, `localities`, `warning_justifications`,
  `namesakes`, `rejected_links` and `hit_verdicts` are absent.** All six are
  optional (Section 1); a project that has done no locality research, has
  justified no warning, has recorded no namesake, has rejected no link and has
  evaluated no search hit legitimately has none of them. The other twelve keys are all present. On a younger
  project several of them would be present but empty, which is required;
  omitting them is not.
- **The tree above and this file are consistent by design.** `subject_person_ids`
  names `I1`; `sources[].gedcomx_source_description_id` values (`S1`–`S3`) name
  source descriptions in the tree; `person_evidence[].person_id` values name
  tree persons. Those three are the only links between the files (Section 1).

---

## 10. Changes from Draft Schema

This section documents what changed from the earlier pre-implementation draft and why.

| Change | Rationale |
|--------|-----------|
| `subject_person_id` removed from assertions | Assertions attach to `record_id` + `record_role` to prevent premature identity decisions |
| `person_evidence` section added | Handles the record-to-person linking as a separate, revisable step |
| `exhaustive_declaration` added to questions | GPS requires an explicit "reasonably exhaustive" claim with log references |
| `citation_detail` added to sources | Enforces Evidence Explained's Who/What/When/Where/Where-within structure |
| `external_site` added to log entries | Tracks the generate-click-capture-analyze workflow for commercial sites |
| `conflict_type` and `identity_question` added to conflicts | Supports identity-level conflicts, not just fact-level |
| `resolution_rationale` added to conflicts | Captures why the preferred assertion was chosen |
| `resolution_kind` and `resolved_value` added to conflicts | A winner is not always a competing assertion: the tree's value can stand, or the value can be built from several records |
| Timelines keyed by `t_` ID with label, not person ID | Timeline construction is itself identity resolution; labels support hypothesis testing |
| `hypothesis_id` and `person_ids` added to timelines | Connects timelines to the hypotheses they test |
| `fan_evidence_ids` removed from hypotheses | FAN findings are regular assertions; no special entity needed |
| `related_question_ids` added to hypotheses | Connects hypotheses to the questions they help answer |
| `exhaustive_search_summary` added to proof summaries | Ties conclusions back to search scope for GPS compliance |
| `superseded_by` added to person_evidence | Tracks revision history for identity links without deletion |
| `date_certainty` added to assertions | GPS-quality date handling |
| `jurisdiction_place_id` replaced with `jurisdiction` string | Place IDs vary across APIs; plans should be human-readable |
| `schema_version` not added | Migration not a goal during build-out; acceptable breakage |
| Status enums consolidated | Defined once, referenced everywhere, prevents drift |
| `structured_value` added to assertions | Machine-readable form for programmatic comparison (timeline construction, conflict detection) |
| `log_entry_id` added to assertions | Bidirectional provenance chain: assertion → log and log → assertion |
| `subject_person_id` → `subject_person_ids` (array, nullable) | Supports multi-subject projects and deferred identity resolution |
| `stop_criteria` added to `exhaustive_declaration` | Structured 7-Point Stop Criteria assessment per GPS Step 1 |
| `conflicts.fact_type` renamed to `disputed_attribute` | Avoids naming collision with assertions.fact_type; finer-grained (birthplace vs birth) |
